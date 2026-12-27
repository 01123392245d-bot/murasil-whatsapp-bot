import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

dotenv.config({ quiet: true });

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

function intFromEnv(name, fallback, min = 0) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= min ? parsed : fallback;
}

export const config = {
  rootDir: ROOT_DIR,
  port: intFromEnv('PORT', 3000, 1),
  host: (process.env.HOST || '127.0.0.1').trim(),
  dashboardPassword: process.env.DASHBOARD_PASSWORD || '',
  timezone: (process.env.TZ || 'Africa/Cairo').trim(),
  defaultCountryCode: (process.env.DEFAULT_COUNTRY_CODE || '20').replace(/\D/g, '') || '20',
  dataDir: path.resolve(ROOT_DIR, process.env.DATA_DIR || './data'),
  logLevel: (process.env.LOG_LEVEL || 'info').trim(),
  maxUploadMb: intFromEnv('MAX_UPLOAD_MB', 50, 1),
  pairingPhone: (process.env.WA_PAIRING_PHONE || '').trim(),
  sendDelayMinMs: intFromEnv('SEND_DELAY_MIN_MS', 2000, 300),
  sendDelayMaxMs: intFromEnv('SEND_DELAY_MAX_MS', 4500, 500),
  aiDefaults: {
    enabled: String(process.env.AI_ENABLED || '').toLowerCase() === 'true',
    provider: ['auto', 'groq', 'openrouter', 'gemini', 'openai'].includes(String(process.env.AI_PROVIDER || '').toLowerCase())
      ? String(process.env.AI_PROVIDER).toLowerCase()
      : 'auto',
    fallbackOrder: process.env.AI_FALLBACK_ORDER
      ? String(process.env.AI_FALLBACK_ORDER)
          .split(',')
          .map((s) => s.trim().toLowerCase())
          .filter((s) => ['groq', 'openrouter', 'gemini', 'openai'].includes(s))
      : ['groq', 'openrouter', 'gemini'],
    groqApiKey: process.env.GROQ_API_KEY || '',
    groqModel: process.env.GROQ_MODEL || 'openai/gpt-oss-120b',
    openrouterApiKey: process.env.OPENROUTER_API_KEY || '',
    openrouterModel: process.env.OPENROUTER_MODEL || 'openrouter/free',
    geminiApiKey: process.env.GEMINI_API_KEY || '',
    geminiModel: process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
    openaiApiKey: process.env.OPENAI_API_KEY || '',
    openaiBaseUrl: (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, ''),
    openaiModel: process.env.OPENAI_MODEL || 'gpt-4o-mini',
  },
};

config.dbPath = path.join(config.dataDir, 'bot.sqlite');
config.authDir = path.join(config.dataDir, 'auth_info');
config.uploadsDir = path.join(config.dataDir, 'uploads');
if (config.sendDelayMaxMs < config.sendDelayMinMs) {
  config.sendDelayMaxMs = config.sendDelayMinMs;
}
