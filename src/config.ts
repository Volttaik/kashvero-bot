import 'dotenv/config';
import path from 'node:path';
import { normalizePhone } from './parser.js';

export type BotConfig = {
  apiUrl: string;
  apiKey: string;
  authDir: string;
  logLevel: string;
  pairingNumber?: string;
  photoMaxSize: number;
  botNumber?: string;
  heartbeatMs: number;
  commandPollMs: number;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): BotConfig {
  const apiUrl = (env.KASHERVO_API_URL ?? '').trim().replace(/\/+$/, '');
  if (!apiUrl) throw new Error('KASHERVO_API_URL is not set. Copy .env.example to .env and set your KashVero URL.');
  try {
    const parsed = new URL(apiUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('bad protocol');
  } catch {
    throw new Error('KASHERVO_API_URL must be a full URL, for example http://localhost:3000 or https://your-app.example');
  }

  const apiKey = (env.KASHERVO_BOT_API_KEY || env.KASHERVO_WHATSAPP_API_KEY || '').trim();
  if (!apiKey) {
    throw new Error('KASHERVO_BOT_API_KEY is not set. Use the same value as KASHERVO_WHATSAPP_API_KEY on the KashVero website.');
  }

  const rawPairing = (env.BOT_PAIRING_NUMBER ?? '').trim();
  let pairingNumber: string | undefined;
  if (rawPairing) {
    const normalized = normalizePhone(rawPairing);
    if (!normalized) throw new Error('BOT_PAIRING_NUMBER must be a valid phone number in international format, e.g. 2348012345678.');
    pairingNumber = normalized.replace('+', '');
  }

  const maxSizeRaw = Number(env.PHOTO_MAX_SIZE ?? 960);
  const photoMaxSize = Number.isFinite(maxSizeRaw) ? Math.max(320, Math.min(1600, Math.round(maxSizeRaw))) : 960;

  const rawBotNumber = (env.KASHERVO_WHATSAPP_NUMBER ?? '').trim();
  const botNumber = rawBotNumber ? normalizePhone(rawBotNumber) ?? undefined : undefined;

  const heartbeatRaw = Number(env.BOT_HEARTBEAT_MS ?? 4000);
  const heartbeatMs = Number.isFinite(heartbeatRaw) ? Math.max(1000, Math.min(20_000, Math.round(heartbeatRaw))) : 4000;
  const pollRaw = Number(env.BOT_COMMAND_POLL_MS ?? 2000);
  const commandPollMs = Number.isFinite(pollRaw) ? Math.max(1000, Math.min(15_000, Math.round(pollRaw))) : 2000;

  return {
    apiUrl,
    apiKey,
    authDir: path.resolve(process.cwd(), (env.AUTH_DIR ?? './data/auth').trim() || './data/auth'),
    logLevel: (env.LOG_LEVEL ?? 'info').trim() || 'info',
    pairingNumber,
    photoMaxSize,
    botNumber,
    heartbeatMs,
    commandPollMs,
  };
}
