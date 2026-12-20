import fs from 'node:fs/promises';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState,
  type WAMessage,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import sharp from 'sharp';
import { KashveroApi } from './api.js';
import { loadConfig, type BotConfig } from './config.js';
import { BotHandler } from './handler.js';
import { normalizePhone } from './parser.js';

const config = loadConfig();
const logger = pino({ level: config.logLevel });

const api = new KashveroApi({ baseUrl: config.apiUrl, apiKey: config.apiKey });
const handler = new BotHandler(api, { logger });

type MsgContent = NonNullable<WAMessage['message']>;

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

async function sendText(
  sock: Awaited<ReturnType<typeof openSocket>>,
  jid: string,
  text: string,
): Promise<void> {
  for (const part of splitMessage(text)) {
    if (part) await sock.sendMessage(jid, { text: part });
  }
}

/** Resizes a WhatsApp photo and turns it into a JPEG data URL that fits the website API. */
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

async function processMessage(
  sock: Awaited<ReturnType<typeof openSocket>>,
  msg: WAMessage,
): Promise<void> {
  if (!msg.message || msg.key.fromMe) return;
  const jid = msg.key.remoteJid;
  if (!isDirectChat(jid)) return;
  if (isDuplicate(msg.key.id)) return;

  const phone = senderPhone(msg);
  if (!phone) {
    logger.warn({ jid }, 'Could not read sender phone number from this chat. Skipping message.');
    return;
  }

  const message = unwrapMessage(msg.message);
  const image = message.imageMessage;
  if (image) {
    try {
      const buffer = await downloadMediaMessage(
        msg,
        'buffer',
        {},
        { logger, reuploadRequest: async (m) => sock.updateMediaMessage(m) },
      );
      const dataUrl = await photoDataUrl(buffer, config.photoMaxSize);
      const reply = await handler.handleImage({ phone, photo: dataUrl, caption: image.caption ?? '' });
      if (reply) await sendText(sock, jid, reply);
    } catch (error) {
      logger.error({ err: errorText(error) }, 'Could not handle image message');
      await sendText(sock, jid, '⚠️ I could not read that photo. Please send it again as a normal photo.');
    }
    return;
  }

  const text = message.conversation ?? message.extendedTextMessage?.text ?? '';
  if (!text.trim()) {
    if (message.documentMessage) await sendText(sock, jid, 'Send product photos as photos, not files. Then I can add them to your Space.');
    return;
  }
  const reply = await handler.handleText(phone, text);
  if (reply) await sendText(sock, jid, reply);
}

let reconnectAttempt = 0;
let reconnectTimer: NodeJS.Timeout | undefined;
let starting = false;

async function openSocket() {
  await fs.mkdir(config.authDir, { recursive: true });
  const { state, saveCreds } = await useMultiFileAuthState(config.authDir);
  const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }));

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
  });

  if (config.pairingNumber && !state.creds.registered) {
    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(config.pairingNumber!);
        console.log(`\nKashVero bot pairing code: ${code}`);
        console.log('Open WhatsApp → Linked devices → Link with phone number, then enter this code.\n');
      } catch (error) {
        logger.error({ err: errorText(error) }, 'Could not request pairing code');
      }
    }, 2500);
  }

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update;
    if (qr) {
      console.log('\nScan this QR code with WhatsApp → Linked devices → Link a device:\n');
      qrcode.generate(qr, { small: true });
    }
    if (connection === 'open') {
      reconnectAttempt = 0;
      logger.info(
        { apiUrl: config.apiUrl, botNumber: config.botNumber ?? undefined },
        'KashVero bot is connected to WhatsApp. Send a connection ID from the dashboard to link an account.',
      );
    }
    if (connection === 'close') {
      const statusCode = (
        lastDisconnect?.error as { output?: { statusCode?: number } } | undefined
      )?.output?.statusCode;
      if (statusCode === DisconnectReason.loggedOut) {
        logger.error('WhatsApp logged this device out. Run the bot again and scan the new QR code.');
        process.exit(1);
      }
      if (statusCode === DisconnectReason.connectionReplaced) {
        logger.error('Another WhatsApp session replaced this bot connection. Stop the other session and start the bot again.');
        process.exit(1);
      }
      reconnectAttempt += 1;
      const delay = Math.min(30_000, 3_000 * reconnectAttempt);
      logger.warn({ statusCode, attempt: reconnectAttempt, delay }, 'WhatsApp connection closed. Reconnecting…');
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(() => {
        if (!starting) void start();
      }, delay);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    for (const msg of messages) {
      try {
        await processMessage(sock, msg);
      } catch (error) {
        logger.error({ err: errorText(error) }, 'Message handler failed');
        if (isDirectChat(msg.key.remoteJid)) {
          await sendText(sock, msg.key.remoteJid, '⚠️ Something went wrong. Please try again in a moment.').catch(() => {});
        }
      }
    }
  });

  return sock;
}

async function start(): Promise<void> {
  if (starting) return;
  starting = true;
  try {
    await openSocket();
  } catch (error) {
    starting = false;
    reconnectAttempt += 1;
    const delay = Math.min(30_000, 3_000 * reconnectAttempt);
    logger.error({ err: errorText(error), delay }, 'Could not start Baileys socket. Retrying…');
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => {
      void start();
    }, delay);
    return;
  }
  starting = false;
}

function printStartup(): void {
  console.log(`\nKashVero WhatsApp bot`);
  console.log(`Website API: ${config.apiUrl}`);
  console.log(`Bot key: configured (${config.apiKey.length} characters)`);
  console.log(`Auth folder: ${config.authDir}`);
  console.log(`Log level: ${config.logLevel}`);
  console.log(
    config.pairingNumber
      ? `Pairing mode: ${config.pairingNumber}\n`
      : 'QR mode: a QR code will appear below on first run.\n',
  );
}

printStartup();
void start();

process.on('SIGINT', () => {
  logger.info('Bot stopped');
  process.exit(0);
});
process.on('SIGTERM', () => {
  logger.info('Bot stopped');
  process.exit(0);
});
