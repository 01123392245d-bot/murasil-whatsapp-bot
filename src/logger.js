import pino from 'pino';
import { config } from './config.js';
import { emitEvent } from './events.js';

const MAX_LOG_BUFFER = 200;
const logBuffer = [];

export const logger = pino({
  level: config.logLevel,
  base: undefined,
  timestamp: pino.stdTimeFunctions.isoTime,
});

// لوجر هادئ لمكتبة Baileys لتجنب إغراق الطرفية بالتفاصيل التقنية
export const baileysLogger = pino({
  level: 'silent',
});

export function recordActivity(level, category, message, meta = null) {
  const entry = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    level,
    category,
    message,
    meta,
    timestamp: new Date().toISOString(),
  };

  logBuffer.unshift(entry);
  if (logBuffer.length > MAX_LOG_BUFFER) {
    logBuffer.length = MAX_LOG_BUFFER;
  }

  emitEvent('log', entry);

  const logObj = meta ? { category, meta } : { category };
  if (level === 'error') {
    logger.error(logObj, message);
  } else if (level === 'warn') {
    logger.warn(logObj, message);
  } else if (level === 'debug') {
    logger.debug(logObj, message);
  } else {
    logger.info(logObj, message);
  }

  return entry;
}

export function getRecentActivity(limit = 80) {
  return logBuffer.slice(0, Math.max(1, Math.min(limit, MAX_LOG_BUFFER)));
}
