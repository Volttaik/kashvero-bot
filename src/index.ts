import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  generateWAMessageFromContent,
  makeCacheableSignalKeyStore,
  prepareWAMessageMedia,
  proto,
  useMultiFileAuthState,
  type WAMessage,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import sharp from 'sharp';
import { KashveroApi, type BotControlCommand, type BotMessageLogInput, type BotPresenceState } from './api.js';
import { loadConfig } from './config.js';
import { BotHandler, listFallback, type BotReply, type BotReplyImage, type BotReplyList } from './handler.js';
import { normalizePhone } from './parser.js';

const config = loadConfig();
const logger = pino({ level: config.logLevel });

const api = new KashveroApi({ baseUrl: config.apiUrl, apiKey: config.apiKey });
const handler = new BotHandler(api, { logger });

type BotSocket = ReturnType<typeof makeWASocket>;
type MsgContent = NonNullable<WAMessage['message']>;
type ConnectionMode = 'auto' | 'qr' | 'pairing';

type BotSession = {
  gen: number;
  sock: BotSocket;
  mode: ConnectionMode;
  pairingPhone: string | null;
  pairing: boolean;
  intentionalClose: boolean;
};

let activeSession: BotSession | null = null;
let socketGeneration = 0;
let starting = false;
let reconnectAttempt = 0;
let reconnectTimer: NodeJS.Timeout | undefined;
let heartbeatTimer: NodeJS.Timeout | undefined;
let commandTimer: NodeJS.Timeout | undefined;
let commandBusy = false;

const presence: BotPresenceState = {
  status: 'starting',
  phone: null,
  pushName: null,
  qr: null,
  qrUpdatedAt: null,
  pairingCode: null,
  pairingPhone: null,
  lastError: null,
  connectedAt: null,
};

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function unwrapMessage(message: MsgContent): MsgContent {
  return (
    message.ephemeralMessage?.message ??
    message.viewOnceMessage?.message ??
    message.viewOnceMessageV2?.message ??
    message.viewOnceMessageV2Extension?.message ??
    message.documentWithCaptionMessage?.message ??
    message
  );
}

/** Reads the sender's phone number from a direct chat, even when WhatsApp uses a LID chat id. */
function senderPhone(msg: WAMessage): string | null {
  const key = msg.key as {
    remoteJid?: string;
    remoteJidAlt?: string;
    senderPn?: string;
    participantAlt?: string;
    participantPn?: string;
  };
  const candidates = [key.remoteJidAlt, key.senderPn, key.participantAlt, key.participantPn, key.remoteJid].filter(
    (value): value is string => typeof value === 'string' && value.length > 0,
  );
  const phoneJid = candidates.find((jid) => jid.endsWith('@s.whatsapp.net') || jid.endsWith('@c.us'));
  if (!phoneJid) return null;
  const digits = phoneJid.split('@')[0].split(':')[0];
  return normalizePhone(digits);
}

function phoneFromUser(user: { id?: string } | undefined): string | null {
  const id = user?.id;
  if (!id) return null;
  return normalizePhone(id.split('@')[0].split(':')[0]);
}

function isDirectChat(jid: string | null | undefined): jid is string {
  if (!jid) return false;
  if (jid === 'status@broadcast') return false;
  if (jid.endsWith('@g.us') || jid.endsWith('@newsletter') || jid.endsWith('@broadcast')) return false;
  return jid.endsWith('@s.whatsapp.net') || jid.endsWith('@c.us') || jid.endsWith('@lid');
}

function splitMessage(text: string, max = 3800): string[] {
  if (text.length <= max) return [text];
  const parts: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < max * 0.5) cut = rest.lastIndexOf(' ', max);
    if (cut <= 0) cut = max;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

// ---- Console heartbeat and message log ----

let heartbeatBusy = false;
let heartbeatQueued = false;
let lastHeartbeatErrorAt = 0;
let lastLogErrorAt = 0;

async function pushHeartbeat(): Promise<void> {
  if (heartbeatBusy) {
    heartbeatQueued = true;
    return;
  }
  heartbeatBusy = true;
  try {
    await api.heartbeat({ ...presence });
  } catch (error) {
    const now = Date.now();
    if (now - lastHeartbeatErrorAt > 60_000) {
      lastHeartbeatErrorAt = now;
      logger.warn({ err: errorText(error) }, 'Could not send bot state to the KashVero console. Retrying…');
    }
  } finally {
    heartbeatBusy = false;
    if (heartbeatQueued) {
      heartbeatQueued = false;
      void pushHeartbeat();
    }
  }
}

function updatePresence(patch: Partial<BotPresenceState>): void {
  Object.assign(presence, patch);
  if (presence.status !== 'qr') {
    presence.qr = null;
    presence.qrUpdatedAt = null;
  }
  if (presence.status !== 'pairing') {
    presence.pairingCode = null;
    presence.pairingPhone = null;
  }
  void pushHeartbeat();
}

function logMessage(input: BotMessageLogInput): void {
  void api.logMessage(input).catch((error) => {
    const now = Date.now();
    if (now - lastLogErrorAt > 60_000) {
      lastLogErrorAt = now;
      logger.warn({ err: errorText(error) }, 'Could not save a message in the bot console log.');
    }
  });
}

// ---- Sending WhatsApp text ----

async function sendRawText(sock: BotSocket, jid: string, text: string): Promise<void> {
  for (const part of splitMessage(text)) {
    if (part) await sock.sendMessage(jid, { text: part });
  }
}

async function sendLoggedText(sock: BotSocket, jid: string, phone: string, text: string, kind = 'reply'): Promise<void> {
  await sendRawText(sock, jid, text);
  logMessage({ direction: 'out', phone, kind, body: text });
}

const LOGO_CANDIDATES = [
  path.resolve(process.cwd(), 'assets', 'kashvero-logo.png'),
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'kashvero-logo.png'),
];
let logoCache: Buffer | null | undefined;

async function loadBotLogo(): Promise<Buffer | null> {
  if (logoCache !== undefined) return logoCache;
  for (const candidate of LOGO_CANDIDATES) {
    try {
      logoCache = await fs.readFile(candidate);
      return logoCache;
    } catch {
      // Try the next location.
    }
  }
  logoCache = null;
  return null;
}

/** Sends a product image URL (or data URL) as a WhatsApp photo. */
async function imageSource(url: string): Promise<Buffer | { url: string }> {
  if (url.startsWith('data:')) {
    const base64 = url.split(',')[1] ?? '';
    return Buffer.from(base64, 'base64');
  }
  return { url };
}

async function sendLoggedImage(
  sock: BotSocket,
  jid: string,
  phone: string,
  image: Buffer | { url: string },
  caption: string,
  kind = 'image',
): Promise<void> {
  await sock.sendMessage(jid, { image, caption: caption || undefined });
  logMessage({ direction: 'out', phone, kind, body: caption ? `[Photo] ${caption}` : '[Photo]' });
}

function clipText(text: string, max: number): string {
  const clean = text.trim();
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

type InteractiveButton = { name: string; buttonParamsJson: string };

function buildInteractiveButtons(reply: { list?: BotReplyList; buttons?: { id: string; label: string }[] }): InteractiveButton[] {
  const buttons: InteractiveButton[] = [];
  if (reply.list) {
    buttons.push({
      name: 'single_select',
      buttonParamsJson: JSON.stringify({
        title: clipText(reply.list.title || reply.list.buttonText, 24),
        sections: reply.list.sections.map((section) => ({
          title: clipText(section.title, 24),
          rows: section.rows.map((row) => ({
            id: row.id.slice(0, 200),
            title: clipText(row.title, 24),
            description: clipText(row.description ?? '', 72),
          })),
        })),
      }),
    });
  }
  for (const button of (reply.buttons ?? []).slice(0, 3)) {
    buttons.push({
      name: 'quick_reply',
      buttonParamsJson: JSON.stringify({ display_text: clipText(button.label, 20), id: button.id }),
    });
  }
  return buttons;
}

/**
 * Sends a native WhatsApp interactive menu with the KashVero logo as its header.
 * Returns false when the message could not be sent, so the caller can use plain text.
 */
async function sendInteractiveReply(
  sock: BotSocket,
  jid: string,
  phone: string,
  reply: { text?: string; logo?: boolean; list?: BotReplyList; buttons?: { id: string; label: string }[] },
): Promise<boolean> {
  const buttons = buildInteractiveButtons(reply);
  if (!buttons.length) return false;
  const body = (reply.text ?? '').trim() || 'KashVero Assistant';

  let header = proto.Message.InteractiveMessage.Header.create({ title: '', subtitle: '', hasMediaAttachment: false });
  if (reply.logo) {
    const logo = await loadBotLogo();
    if (logo) {
      try {
        const media = await prepareWAMessageMedia({ image: logo }, { upload: sock.waUploadToServer });
        const imageMessage = (media as { imageMessage?: proto.Message.IImageMessage | null } | undefined)?.imageMessage;
        if (imageMessage) {
          header = proto.Message.InteractiveMessage.Header.create({ title: '', subtitle: '', hasMediaAttachment: true, imageMessage });
        }
      } catch (error) {
        logger.warn({ err: errorText(error) }, 'Could not add the KashVero logo to the menu');
      }
    }
  }

  const content = {
    viewOnceMessage: {
      message: {
        messageContextInfo: { deviceListMetadata: {}, deviceListMetadataVersion: 2 },
        interactiveMessage: proto.Message.InteractiveMessage.create({
          header,
          body: proto.Message.InteractiveMessage.Body.create({ text: body }),
          footer: proto.Message.InteractiveMessage.Footer.create({ text: 'KashVero Assistant' }),
          nativeFlowMessage: proto.Message.InteractiveMessage.NativeFlowMessage.create({ buttons }),
        }),
      },
    },
  };
  const msg = generateWAMessageFromContent(jid, content as unknown as Parameters<typeof generateWAMessageFromContent>[1], {
    userJid: sock.user?.id ?? jid,
  });
  await sock.relayMessage(jid, msg.message!, msg.key.id ? { messageId: msg.key.id } : {});
  logMessage({ direction: 'out', phone, kind: 'reply', body: `${body}\n[Interactive menu]` });
  return true;
}

function interactiveFallbackText(reply: { text?: string; list?: BotReplyList; buttons?: { id: string; label: string }[] }): string {
  const parts: string[] = [];
  const text = (reply.text ?? '').trim();
  if (text) parts.push(text);
  if (reply.list) parts.push(listFallback(reply.list));
  if (reply.buttons?.length) {
    parts.push(reply.buttons.map((button) => `• ${button.label} → ${button.id}`).join('\n'));
  }
  return parts.join('\n\n');
}

async function sendReply(sock: BotSocket, jid: string, phone: string, reply: BotReply): Promise<void> {
  if (typeof reply === 'string') {
    await sendLoggedText(sock, jid, phone, reply);
    return;
  }

  const text = (reply.text ?? '').trim();
  let textSent = false;

  // Menus go out as WhatsApp interactive lists with the logo on top, like a native bot menu.
  if (reply.list || reply.buttons) {
    try {
      if (await sendInteractiveReply(sock, jid, phone, reply)) textSent = true;
    } catch (error) {
      logger.warn({ err: errorText(error) }, 'Interactive menu failed. Sending plain text instead.');
    }
  }

  if (reply.logo && !textSent) {
    const logo = await loadBotLogo();
    if (logo) {
      try {
        // WhatsApp captions are limited, so long menus go in a second message after the logo.
        if (text && text.length <= 900) {
          await sendLoggedImage(sock, jid, phone, logo, text, 'reply');
          textSent = true;
        } else {
          await sendLoggedImage(sock, jid, phone, logo, 'KashVero', 'reply');
        }
      } catch (error) {
        logger.warn({ err: errorText(error) }, 'Could not send the KashVero logo image');
      }
    }
  }

  if (!textSent) {
    const fallback = interactiveFallbackText(reply);
    if (fallback) await sendLoggedText(sock, jid, phone, fallback);
  }

  for (const item of reply.images ?? []) {
    try {
      await sendProductImage(sock, jid, phone, item);
    } catch (error) {
      logger.warn({ err: errorText(error) }, 'Could not send a product image');
      const label = item.caption?.split(' — ')[0] || 'a product';
      await sendLoggedText(sock, jid, phone, `⚠️ Could not send the photo for ${label}.`, 'error');
    }
  }
}

async function sendProductImage(sock: BotSocket, jid: string, phone: string, item: BotReplyImage): Promise<void> {
  await sendLoggedImage(sock, jid, phone, await imageSource(item.url), item.caption ?? '');
}

/** Resizes a WhatsApp photo and turns it into a JPEG data URL for the website (which stores it in R2). */
async function photoDataUrl(buffer: Buffer, maxSize: number): Promise<string> {
  const jpeg = await sharp(buffer)
    .rotate()
    .resize({ width: maxSize, height: maxSize, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 82 })
    .toBuffer();
  if (jpeg.length > 1_800_000) throw new Error('Compressed photo is still too large');
  return `data:image/jpeg;base64,${jpeg.toString('base64')}`;
}

const seenMessages = new Map<string, number>();

function isDuplicate(id: string | null | undefined): boolean {
  if (!id) return false;
  const now = Date.now();
  if (seenMessages.size > 800) {
    for (const [key, at] of seenMessages) if (now - at > 10 * 60 * 1000) seenMessages.delete(key);
  }
  if (seenMessages.has(id)) return true;
  seenMessages.set(id, now);
  return false;
}

type InteractiveBits = {
  conversation?: string | null;
  extendedTextMessage?: { text?: string | null } | null;
  interactiveResponseMessage?: {
    body?: { text?: string | null } | null;
    nativeFlowResponseMessage?: { paramsJson?: string | null; name?: string | null } | null;
  } | null;
  listResponseMessage?: { title?: string | null; singleSelectReply?: { selectedRowId?: string | null } | null } | null;
  buttonsResponseMessage?: { selectedButtonId?: string | null; selectedDisplayText?: string | null } | null;
  templateButtonReplyMessage?: { selectedId?: string | null; selectedDisplayText?: string | null } | null;
};

/** Reads normal text, button taps and list picks into one command string. */
function messageText(message: MsgContent): string {
  const m = message as unknown as InteractiveBits;
  const interactive = m.interactiveResponseMessage;
  if (interactive) {
    const raw = interactive.nativeFlowResponseMessage?.paramsJson;
    if (raw) {
      try {
        const data = JSON.parse(raw) as { id?: unknown; selectedId?: unknown; selected_id?: unknown; list_reply_id?: unknown };
        const id = data.id ?? data.selectedId ?? data.selected_id ?? data.list_reply_id;
        if (typeof id === 'string' && id.trim()) return id;
      } catch {
        // The response was not JSON. Fall through to the body text.
      }
    }
    return interactive.body?.text ?? '';
  }
  const list = m.listResponseMessage;
  if (list) return list.singleSelectReply?.selectedRowId ?? list.title ?? '';
  const button = m.buttonsResponseMessage;
  if (button) return button.selectedButtonId ?? button.selectedDisplayText ?? '';
  const template = m.templateButtonReplyMessage;
  if (template) return template.selectedId ?? template.selectedDisplayText ?? '';
  return m.conversation ?? m.extendedTextMessage?.text ?? '';
}

async function processMessage(sock: BotSocket, msg: WAMessage): Promise<void> {
  if (!msg.message || msg.key.fromMe) return;
  const jid = msg.key.remoteJid;
  if (!isDirectChat(jid)) return;
  if (isDuplicate(msg.key.id)) return;

  const phone = senderPhone(msg);
  if (!phone) {
    logger.warn({ jid }, 'Could not read sender phone number from this chat. Skipping message.');
    return;
  }
  const senderName = msg.pushName || null;
  const message = unwrapMessage(msg.message);
  const image = message.imageMessage;
  if (image) {
    const caption = image.caption ?? '';
    logMessage({
      direction: 'in',
      phone,
      name: senderName,
      kind: 'image',
      body: caption ? `[Photo] ${caption}` : '[Photo]',
    });
    try {
      const buffer = await downloadMediaMessage(
        msg,
        'buffer',
        {},
        { logger, reuploadRequest: async (m) => sock.updateMediaMessage(m) },
      );
      const dataUrl = await photoDataUrl(buffer, config.photoMaxSize);
      const reply = await handler.handleImage({ phone, photo: dataUrl, caption });
      if (reply) await sendReply(sock, jid, phone, reply);
    } catch (error) {
      logger.error({ err: errorText(error) }, 'Could not handle image message');
      await sendLoggedText(sock, jid, phone, '⚠️ I could not read that photo. Please send it again as a normal photo.', 'error');
    }
    return;
  }

  const text = messageText(message);
  if (!text.trim()) {
    if (message.documentMessage) {
      await sendLoggedText(
        sock,
        jid,
        phone,
        'Send product photos as photos, not files. Then I can add them to your Space.',
        'error',
      );
    }
    return;
  }
  logMessage({ direction: 'in', phone, name: senderName, kind: 'text', body: text });
  const reply = await handler.handleText(phone, text);
  if (reply) await sendReply(sock, jid, phone, reply);
}

// ---- Session management ----

function clearReconnectTimer(): void {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
  }
}

function scheduleReconnect(mode: ConnectionMode, pairingPhone: string | null): void {
  if (activeSession || reconnectTimer) return;
  reconnectAttempt += 1;
  const delay = Math.min(30_000, 3_000 * reconnectAttempt);
  logger.warn({ statusCode: undefined, attempt: reconnectAttempt, delay }, 'WhatsApp connection closed. Reconnecting…');
  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;
    if (!activeSession) void autoStart(mode, pairingPhone);
  }, delay);
}

async function clearAuthDir(): Promise<void> {
  await fs.rm(config.authDir, { recursive: true, force: true });
  await fs.mkdir(config.authDir, { recursive: true });
}

function detachSession(session: BotSession): void {
  try {
    session.sock.ev.removeAllListeners('connection.update');
    session.sock.ev.removeAllListeners('messages.upsert');
    session.sock.ev.removeAllListeners('creds.update');
  } catch {
    // Listeners may already be gone.
  }
}

/** Closes the current socket without logging out of WhatsApp. */
async function stopActiveSession(intentional = true): Promise<void> {
  const old = activeSession;
  activeSession = null;
  if (!old) return;
  old.intentionalClose = intentional;
  old.pairing = false;
  detachSession(old);
  try {
    old.sock.end(undefined);
  } catch {
    // The socket is already closed.
  }
}

async function openSocket(mode: ConnectionMode, pairingPhoneRaw: string | null = null): Promise<BotSession> {
  if (starting) throw new Error('The bot is already starting another WhatsApp session. Wait a moment.');
  starting = true;
  try {
    clearReconnectTimer();
    await stopActiveSession();
    await fs.mkdir(config.authDir, { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(config.authDir);
    const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }));

    const registered = Boolean(state.creds.registered);
    const requestedPairing =
      pairingPhoneRaw ??
      (mode === 'auto' && config.pairingNumber ? config.pairingNumber : null);
    const pairingDigits = !registered && requestedPairing ? normalizePhone(requestedPairing)?.replace('+', '') ?? null : null;
    const pairingNormalized = pairingDigits ? normalizePhone(pairingDigits) : null;

    const gen = ++socketGeneration;
    const sock = makeWASocket({
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, logger),
      },
      logger,
      ...(version ? { version } : {}),
      browser: Browsers.ubuntu('Chrome'),
      markOnlineOnConnect: true,
      syncFullHistory: false,
      generateHighQualityLinkPreview: false,
      printQRInTerminal: false,
    });

    const session: BotSession = {
      gen,
      sock,
      mode: pairingDigits ? 'pairing' : mode,
      pairingPhone: pairingDigits,
      pairing: Boolean(pairingDigits),
      intentionalClose: false,
    };
    activeSession = session;

    if (pairingDigits) {
      updatePresence({
        status: 'pairing',
        phone: null,
        pushName: null,
        qr: null,
        qrUpdatedAt: null,
        pairingCode: null,
        pairingPhone: pairingNormalized,
        lastError: null,
        connectedAt: null,
      });
      setTimeout(async () => {
        if (activeSession !== session) return;
        try {
          const code = await sock.requestPairingCode(pairingDigits);
          if (activeSession !== session) return;
          updatePresence({ status: 'pairing', pairingCode: code, pairingPhone: pairingNormalized, lastError: null });
          logger.info({ phone: pairingNormalized }, 'Pairing code ready. Open WhatsApp → Linked devices → Link with phone number.');
          console.log(`\nKashVero bot pairing code for ${pairingNormalized}: ${code}`);
          console.log('Open WhatsApp → Linked devices → Link with phone number, then enter this code.\n');
        } catch (error) {
          if (activeSession !== session) return;
          logger.error({ err: errorText(error) }, 'Could not request a pairing code');
          session.intentionalClose = true;
          detachSession(session);
          try {
            sock.end(undefined);
          } catch {
            // Already closed.
          }
          if (activeSession === session) activeSession = null;
          updatePresence({
            status: 'error',
            pairingCode: null,
            pairingPhone: null,
            lastError: `Could not get a pairing code: ${errorText(error)}`,
          });
        }
      }, 1800);
    } else if (registered) {
      updatePresence({
        status: 'connecting',
        qr: null,
        qrUpdatedAt: null,
        pairingCode: null,
        pairingPhone: null,
        lastError: null,
      });
    } else {
      updatePresence({
        status: 'starting',
        qr: null,
        qrUpdatedAt: null,
        pairingCode: null,
        pairingPhone: null,
        lastError: null,
        connectedAt: null,
      });
    }

    sock.ev.on('creds.update', () => {
      if (activeSession === session) void saveCreds();
    });

    sock.ev.on('connection.update', (update) => {
      if (activeSession !== session) return;
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        if (session.pairing) return;
        updatePresence({
          status: 'qr',
          qr,
          qrUpdatedAt: new Date().toISOString(),
          pairingCode: null,
          pairingPhone: null,
          lastError: null,
        });
        console.log('\nScan this QR code with WhatsApp → Linked devices → Link a device:\n');
        qrcode.generate(qr, { small: true });
      }

      if (connection === 'open') {
        reconnectAttempt = 0;
        clearReconnectTimer();
        session.mode = 'auto';
        session.pairing = false;
        session.pairingPhone = null;
        const phone = phoneFromUser(sock.user) ?? presence.phone;
        const pushName = sock.user?.name ?? presence.pushName;
        updatePresence({
          status: 'connected',
          phone,
          pushName,
          qr: null,
          qrUpdatedAt: null,
          pairingCode: null,
          pairingPhone: null,
          lastError: null,
          connectedAt: new Date().toISOString(),
        });
        logger.info(
          { apiUrl: config.apiUrl, botNumber: phone ?? config.botNumber ?? undefined },
          'KashVero bot is connected to WhatsApp. Send a connection ID from the dashboard to link an account.',
        );
      }

      if (connection === 'close') {
        if (session.intentionalClose) {
          if (activeSession === session) activeSession = null;
          return;
        }
        if (activeSession === session) activeSession = null;

        const statusCode = (
          lastDisconnect?.error as { output?: { statusCode?: number } } | undefined
        )?.output?.statusCode;

        if (statusCode === DisconnectReason.loggedOut) {
          void clearAuthDir().catch(() => {});
          updatePresence({
            status: 'logged_out',
            phone: null,
            pushName: null,
            qr: null,
            qrUpdatedAt: null,
            pairingCode: null,
            pairingPhone: null,
            connectedAt: null,
            lastError: 'WhatsApp logged this device out. Connect again with a QR code or phone number.',
          });
          logger.warn('WhatsApp logged this device out. Connect again from the bot console.');
          return;
        }

        if (statusCode === DisconnectReason.connectionReplaced) {
          updatePresence({
            status: 'error',
            pushName: null,
            connectedAt: null,
            lastError: 'Another WhatsApp session replaced this bot. Restart or reconnect the bot.',
          });
          logger.error('Another WhatsApp session replaced this bot connection. Reconnect from the bot console.');
          return;
        }

        updatePresence({
          status: 'connecting',
          pushName: null,
          connectedAt: null,
          qr: null,
          qrUpdatedAt: null,
          pairingCode: null,
          pairingPhone: null,
          lastError: null,
        });
        scheduleReconnect(session.mode, session.pairingPhone);
      }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (activeSession !== session || type !== 'notify') return;
      for (const msg of messages) {
        try {
          await processMessage(sock, msg);
        } catch (error) {
          logger.error({ err: errorText(error) }, 'Message handler failed');
          if (isDirectChat(msg.key.remoteJid)) {
            const phone = senderPhone(msg);
            await sendRawText(sock, msg.key.remoteJid, '⚠️ Something went wrong. Please try again in a moment.').catch(() => {});
            if (phone) logMessage({ direction: 'out', phone, kind: 'error', body: '⚠️ Something went wrong. Please try again in a moment.' });
          }
        }
      }
    });

    return session;
  } finally {
    starting = false;
  }
}

async function autoStart(mode: ConnectionMode = 'auto', pairingPhone: string | null = null): Promise<void> {
  try {
    await openSocket(mode, pairingPhone);
  } catch (error) {
    logger.error({ err: errorText(error) }, 'Could not start Baileys socket. Retrying…');
    updatePresence({ status: 'error', lastError: `Could not start WhatsApp: ${errorText(error)}` });
    scheduleReconnect(mode, pairingPhone);
  }
}

// ---- Bot console commands ----

async function doLogout(): Promise<string> {
  clearReconnectTimer();
  const session = activeSession;
  activeSession = null;
  if (session) {
    session.intentionalClose = true;
    session.pairing = false;
    detachSession(session);
    try {
      await session.sock.logout();
    } catch (error) {
      logger.warn({ err: errorText(error) }, 'WhatsApp logout request failed. Clearing the local login anyway.');
    }
    try {
      session.sock.end(undefined);
    } catch {
      // Already closed.
    }
  }
  await clearAuthDir();
  updatePresence({
    status: 'disconnected',
    phone: null,
    pushName: null,
    qr: null,
    qrUpdatedAt: null,
    pairingCode: null,
    pairingPhone: null,
    lastError: null,
    connectedAt: null,
  });
  return 'Logged out of WhatsApp. Connect with a QR code or phone number to start again.';
}

async function startQrLogin(): Promise<string> {
  if (activeSession && presence.status === 'connected') {
    throw new Error('The bot is already connected. Log out first to connect another number.');
  }
  clearReconnectTimer();
  await stopActiveSession();
  await clearAuthDir();
  updatePresence({
    status: 'starting',
    phone: null,
    pushName: null,
    qr: null,
    qrUpdatedAt: null,
    pairingCode: null,
    pairingPhone: null,
    lastError: null,
    connectedAt: null,
  });
  await openSocket('qr');
  return 'QR login started. The QR code appears in the console and refreshes automatically.';
}

async function startPairingLogin(rawPhone: string): Promise<string> {
  if (activeSession && presence.status === 'connected') {
    throw new Error('The bot is already connected. Log out first to connect another number.');
  }
  const normalized = normalizePhone(rawPhone);
  if (!normalized) throw new Error('Enter a valid phone number in international format, for example 2348012345678.');
  clearReconnectTimer();
  await stopActiveSession();
  await clearAuthDir();
  updatePresence({
    status: 'pairing',
    phone: null,
    pushName: null,
    qr: null,
    qrUpdatedAt: null,
    pairingCode: null,
    pairingPhone: normalized,
    lastError: null,
    connectedAt: null,
  });
  await openSocket('pairing', normalized);
  return `Pairing requested for ${normalized}. The code will appear in the console in a moment.`;
}

async function restartBot(): Promise<string> {
  clearReconnectTimer();
  if (activeSession && presence.status === 'connected') {
    throw new Error('The bot is connected. Log out first if you want to link a different number.');
  }
  await stopActiveSession();
  updatePresence({
    status: 'connecting',
    qr: null,
    qrUpdatedAt: null,
    pairingCode: null,
    pairingPhone: null,
    lastError: null,
  });
  await openSocket('auto');
  return 'Bot socket restarted.';
}

async function sendAdminMessage(to: string, text: string): Promise<string> {
  if (!activeSession || presence.status !== 'connected') {
    throw new Error('The bot is not connected to WhatsApp yet. Connect it first.');
  }
  const normalized = normalizePhone(to);
  if (!normalized) throw new Error('Enter a valid phone number for the recipient.');
  const body = text.trim();
  if (!body) throw new Error('Write a message first.');
  if (body.length > 2000) throw new Error('Keep the message under 2,000 characters.');
  const jid = `${normalized.replace('+', '')}@s.whatsapp.net`;
  await sendRawText(activeSession.sock, jid, body);
  logMessage({ direction: 'out', phone: normalized, kind: 'manual', body });
  return `Message sent to ${normalized}.`;
}

async function executeCommand(command: BotControlCommand): Promise<string> {
  switch (command.type) {
    case 'connect_qr':
      return startQrLogin();
    case 'connect_pairing':
      return startPairingLogin(command.payload.phone ?? '');
    case 'logout':
      return doLogout();
    case 'restart':
      return restartBot();
    case 'send_message':
      return sendAdminMessage(command.payload.to ?? '', command.payload.text ?? '');
    default:
      throw new Error('Unknown command');
  }
}

let lastCommandErrorAt = 0;

async function pollCommand(): Promise<void> {
  if (commandBusy) return;
  commandBusy = true;
  try {
    const command = await api.nextCommand();
    if (!command) return;
    logger.info({ type: command.type, id: command.id }, 'Running bot console command');
    let ok = true;
    let result: string;
    try {
      result = await executeCommand(command);
    } catch (error) {
      ok = false;
      result = errorText(error);
      updatePresence({ lastError: result });
      logger.warn({ type: command.type, err: result }, 'Bot console command failed');
    }
    await api.completeCommand(command.id, ok, result).catch((error) => {
      const now = Date.now();
      if (now - lastCommandErrorAt > 60_000) {
        lastCommandErrorAt = now;
        logger.warn({ err: errorText(error) }, 'Could not acknowledge a bot console command.');
      }
    });
    await pushHeartbeat();
  } catch (error) {
    const now = Date.now();
    if (now - lastCommandErrorAt > 60_000) {
      lastCommandErrorAt = now;
      logger.warn({ err: errorText(error) }, 'Could not check the KashVero bot console for commands.');
    }
  } finally {
    commandBusy = false;
  }
}

function printStartup(): void {
  console.log('\nKashVero WhatsApp bot');
  console.log(`Website API: ${config.apiUrl}`);
  console.log(`Bot key: configured (${config.apiKey.length} characters)`);
  console.log(`Auth folder: ${config.authDir}`);
  console.log(`Log level: ${config.logLevel}`);
  console.log(`Console: ${config.apiUrl}/bot`);
  console.log('The bot console can start QR login or phone pairing, log out, and send manual messages.\n');
}

async function main(): Promise<void> {
  printStartup();
  heartbeatTimer = setInterval(() => void pushHeartbeat(), config.heartbeatMs);
  updatePresence({ status: 'starting', lastError: null });
  await autoStart('auto');
  commandTimer = setInterval(() => void pollCommand(), config.commandPollMs);
  void pollCommand();
}

void main();

process.on('SIGINT', () => {
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  if (commandTimer) clearInterval(commandTimer);
  clearReconnectTimer();
  logger.info('Bot stopped');
  process.exit(0);
});
process.on('SIGTERM', () => {
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  if (commandTimer) clearInterval(commandTimer);
  clearReconnectTimer();
  logger.info('Bot stopped');
  process.exit(0);
});
