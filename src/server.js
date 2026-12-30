import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import multer from 'multer';
import { config } from './config.js';
import { bus } from './events.js';
import { getRecentActivity, recordActivity } from './logger.js';
import {
  getDashboardStats,
  getPublicSettings,
  getAllSettings,
  setSettings,
  listScheduledMessages,
  getScheduledMessage,
  createScheduledMessage,
  updateScheduledMessage,
  deleteScheduledMessage,
  listQuickReplies,
  getQuickReply,
  createQuickReply,
  updateQuickReply,
  deleteQuickReply,
  listContacts,
  listMessageLogs,
  countMediaReferences,
  listAiKnowledge,
  createAiKnowledge,
  deleteAiKnowledge,
  listPendingQuestions,
  answerPendingQuestion,
  dismissPendingQuestion,
} from './db.js';
import {
  validateSchedulePayload,
  validateQuickReplyPayload,
  computeNextRunIso,
  isValidTimezone,
  normalizeTargetJid,
} from './validation.js';
import {
  createUploadMiddleware,
  buildMediaMetadata,
  resolveSafeMediaPath,
  normalizeMediaFields,
  inferMimeFromFilename,
  deleteMediaFileIfUnused,
} from './media.js';
import { processIncomingMessage } from './replyEngine.js';
import {
  generateAiReplyDetailed,
  VALID_AI_PROVIDERS,
  normalizeFallbackOrder,
  resetAiProviderCooldowns,
  getAiProviderCooldowns,
} from './aiService.js';

const AUTH_COOKIE_NAME = 'murasil_auth';

function parseCookies(header = '') {
  const out = {};
  for (const part of String(header).split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(val);
  }
  return out;
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function asyncHandler(fn) {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

export function createServer({ whatsapp, scheduler }) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));

  const password = config.dashboardPassword;
  const authSessions = new Set();
  const upload = createUploadMiddleware();

  function isAuthenticated(req) {
    if (!password) return true;
    const authHeader = req.headers.authorization || '';
    if (authHeader.startsWith('Bearer ') && safeEqual(authHeader.slice(7).trim(), password)) {
      return true;
    }
    const cookies = parseCookies(req.headers.cookie || '');
    if (cookies[AUTH_COOKIE_NAME] && authSessions.has(cookies[AUTH_COOKIE_NAME])) {
      return true;
    }
    return false;
  }

  function requireAuth(req, res, next) {
    if (isAuthenticated(req)) return next();
    return res.status(401).json({ error: 'مطلوب تسجيل الدخول أولًا.', authRequired: true });
  }

  // Healthcheck عام بدون كلمة مرور (لأجل Docker / VPS)
  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      whatsappStatus: whatsapp.status,
      timestamp: new Date().toISOString(),
    });
  });

  // حالة الحماية بكلمة مرور
  app.get('/api/auth/status', (req, res) => {
    res.json({
      authRequired: Boolean(password),
      authenticated: isAuthenticated(req),
    });
  });

  app.post('/api/auth/login', (req, res) => {
    if (!password) {
      return res.json({ ok: true, authenticated: true });
    }
    const candidate = String(req.body?.password || '');
    if (!safeEqual(candidate, password)) {
      return res.status(401).json({ error: 'كلمة المرور غير صحيحة.' });
    }
    const token = crypto.randomBytes(24).toString('hex');
    authSessions.add(token);
    res.setHeader(
      'Set-Cookie',
      `${AUTH_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800`,
    );
    return res.json({ ok: true, authenticated: true });
  });

  app.post('/api/auth/logout', (req, res) => {
    const cookies = parseCookies(req.headers.cookie || '');
    if (cookies[AUTH_COOKIE_NAME]) authSessions.delete(cookies[AUTH_COOKIE_NAME]);
    res.setHeader('Set-Cookie', `${AUTH_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
    res.json({ ok: true });
  });

  // كل مسارات /api/* التالية محمية إذا تم تعيين DASHBOARD_PASSWORD
  app.use('/api', requireAuth);

  // الحالة الشاملة الأولية للوحة التحكم
  app.get('/api/overview', (_req, res) => {
    res.json({
      whatsapp: whatsapp.getState(),
      stats: getDashboardStats(),
      settings: getPublicSettings(),
      schedules: listScheduledMessages(),
      quickReplies: listQuickReplies(),
      contacts: listContacts(),
      logs: listMessageLogs(60),
      activity: getRecentActivity(60),
      aiCooldowns: getAiProviderCooldowns(),
      aiKnowledge: listAiKnowledge(),
      pendingQuestions: listPendingQuestions('pending', 60),
      maxUploadMb: config.maxUploadMb,
      exposedWarning: config.host === '0.0.0.0' && !config.dashboardPassword,
    });
  });

  // بث مباشر عبر SSE لتحديث الواجهة لحظيًا
  app.get('/api/events', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const send = (event) => {
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    };

    send({ type: 'whatsapp', payload: whatsapp.getState(), timestamp: new Date().toISOString() });
    send({ type: 'stats', payload: getDashboardStats(), timestamp: new Date().toISOString() });

    const onEvent = (event) => {
      send(event);
      if (['schedules', 'quickReplies', 'messageLog'].includes(event.type)) {
        send({ type: 'stats', payload: getDashboardStats(), timestamp: new Date().toISOString() });
      }
    };

    bus.on('sse', onEvent);
    const keepAlive = setInterval(() => {
      res.write(': ping\n\n');
    }, 25_000);

    req.on('close', () => {
      clearInterval(keepAlive);
      bus.off('sse', onEvent);
    });
  });

  // ==========================================
  // Media Uploads (Images & Videos)
  // ==========================================
  app.post('/api/media/upload', (req, res, next) => {
    upload.single('file')(req, res, (err) => {
      if (err) return next(err);
      if (!req.file) {
        return res.status(400).json({ error: 'اختار صورة أو فيديو أولًا.' });
      }
      try {
        const meta = buildMediaMetadata(req.file);
        recordActivity('info', 'media', `تم رفع ملف ${meta.media_type === 'video' ? 'فيديو' : 'صورة'}: ${meta.media_name}`);
        return res.status(201).json(meta);
      } catch (metaErr) {
        try {
          fs.unlinkSync(req.file.path);
        } catch {
          // ignore
        }
        return next(metaErr);
      }
    });
  });

  app.get('/api/media/:filename', (req, res) => {
    try {
      const fullPath = resolveSafeMediaPath(req.params.filename);
      if (!fs.existsSync(fullPath)) {
        return res.status(404).json({ error: 'الملف غير موجود.' });
      }
      const mime = inferMimeFromFilename(req.params.filename);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, max-age=3600');
      if (mime) res.type(mime);
      return res.sendFile(fullPath);
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
  });

  app.delete('/api/media/:filename', (req, res) => {
    const deleted = deleteMediaFileIfUnused(req.params.filename, countMediaReferences);
    res.json({ ok: true, deleted });
  });

  // ==========================================
  // WhatsApp Controls
  // ==========================================
  app.post(
    '/api/whatsapp/reconnect',
    asyncHandler(async (_req, res) => {
      await whatsapp.connect();
      res.json({ ok: true, state: whatsapp.getState() });
    }),
  );

  app.post(
    '/api/whatsapp/pairing-code',
    asyncHandler(async (req, res) => {
      const phone = String(req.body?.phone || '').trim();
      if (!phone) return res.status(400).json({ error: 'من فضلك اكتب رقم هاتفك مع أو بدون كود الدولة.' });
      const result = await whatsapp.requestPairingCode(phone);
      res.json({ ok: true, ...result, state: whatsapp.getState() });
    }),
  );

  app.post(
    '/api/whatsapp/reset-session',
    asyncHandler(async (_req, res) => {
      await whatsapp.resetSessionAndReconnect();
      res.json({ ok: true, state: whatsapp.getState() });
    }),
  );

  app.post(
    '/api/whatsapp/sync-groups',
    asyncHandler(async (_req, res) => {
      if (!whatsapp.isConnected()) {
        return res.status(400).json({ error: 'واتساب غير متصل حاليًا.' });
      }
      const groups = await whatsapp.syncGroups();
      res.json({ ok: true, count: groups.length, contacts: listContacts() });
    }),
  );

  app.post(
    '/api/whatsapp/send-test',
    asyncHandler(async (req, res) => {
      const settings = getAllSettings();
      const targetJid = normalizeTargetJid(req.body?.target || req.body?.target_jid, settings.default_country_code);
      const message = String(req.body?.message || '').trim();
      const mediaFields = normalizeMediaFields(req.body || {});
      if (!message && !mediaFields.media_path) {
        return res.status(400).json({ error: 'اكتب نص الرسالة أو أرفق صورة/فيديو.' });
      }
      const media = mediaFields.media_path
        ? {
            path: mediaFields.media_path,
            type: mediaFields.media_type,
            name: mediaFields.media_name,
            mime: mediaFields.media_mime,
          }
        : null;
      await whatsapp.sendMessage(targetJid, message, {
        source: 'manual',
        chatName: req.body?.target_name || '',
        media,
      });
      if (req.body?.cleanup_media && mediaFields.media_path) {
        deleteMediaFileIfUnused(mediaFields.media_path, countMediaReferences);
      }
      res.json({ ok: true, targetJid });
    }),
  );

  // ==========================================
  // Scheduled Messages CRUD
  // ==========================================
  app.get('/api/schedules', (_req, res) => {
    res.json(listScheduledMessages());
  });

  app.post('/api/schedules', (req, res) => {
    const settings = getAllSettings();
    const data = validateSchedulePayload(req.body || {}, {
      defaultTimezone: settings.timezone,
      defaultCountryCode: settings.default_country_code,
    });
    const created = createScheduledMessage(data);
    scheduler.syncJob(created.id);
    recordActivity('info', 'scheduler', `إضافة رسالة مجدولة #${created.id} إلى ${created.target_name || created.target_jid}`);
    res.status(201).json(created);
  });

  app.put('/api/schedules/:id', (req, res) => {
    const existing = getScheduledMessage(req.params.id);
    if (!existing) return res.status(404).json({ error: 'الرسالة المجدولة غير موجودة.' });
    const oldMediaPath = existing.media_path;
    const settings = getAllSettings();
    const merged = {
      ...existing,
      ...req.body,
      allowPast: req.body?.is_active === false,
    };
    const data = validateSchedulePayload(merged, {
      defaultTimezone: settings.timezone,
      defaultCountryCode: settings.default_country_code,
    });
    const updated = updateScheduledMessage(existing.id, {
      ...data,
      status: data.is_active ? 'pending' : 'paused',
    });
    if (oldMediaPath && oldMediaPath !== updated.media_path) {
      deleteMediaFileIfUnused(oldMediaPath, countMediaReferences);
    }
    scheduler.syncJob(updated.id);
    res.json(updated);
  });

  app.patch('/api/schedules/:id/toggle', (req, res) => {
    const existing = getScheduledMessage(req.params.id);
    if (!existing) return res.status(404).json({ error: 'الرسالة المجدولة غير موجودة.' });
    const nextActive = req.body?.is_active !== undefined ? Boolean(req.body.is_active) : !existing.is_active;
    const nextRunAt = nextActive
      ? computeNextRunIso({
          schedule_type: existing.schedule_type,
          run_at: existing.run_at,
          cron_expression: existing.cron_expression,
          timezone: existing.timezone,
        })
      : existing.next_run_at;
    const updated = updateScheduledMessage(existing.id, {
      is_active: nextActive ? 1 : 0,
      status: nextActive ? 'pending' : 'paused',
      next_run_at: nextRunAt,
    });
    scheduler.syncJob(updated.id);
    res.json(updated);
  });

  app.post(
    '/api/schedules/:id/send-now',
    asyncHandler(async (req, res) => {
      const result = await scheduler.executeJob(req.params.id, { reason: 'manual', manual: true });
      if (!result.ok) return res.status(400).json({ error: result.error });
      res.json({ ok: true, schedule: getScheduledMessage(req.params.id) });
    }),
  );

  app.delete('/api/schedules/:id', (req, res) => {
    const existing = getScheduledMessage(req.params.id);
    if (!existing) return res.status(404).json({ error: 'الرسالة المجدولة غير موجودة.' });
    const ok = deleteScheduledMessage(req.params.id);
    if (!ok) return res.status(404).json({ error: 'الرسالة المجدولة غير موجودة.' });
    scheduler.cancelJob(req.params.id);
    if (existing.media_path) {
      deleteMediaFileIfUnused(existing.media_path, countMediaReferences);
    }
    res.json({ ok: true });
  });

  // ==========================================
  // Quick Replies CRUD
  // ==========================================
  app.get('/api/quick-replies', (_req, res) => {
    res.json(listQuickReplies());
  });

  app.post('/api/quick-replies', (req, res) => {
    const data = validateQuickReplyPayload(req.body || {});
    const created = createQuickReply(data);
    recordActivity('info', 'replies', `إضافة رد سريع للكلمة "${created.trigger_text}"`);
    res.status(201).json(created);
  });

  app.put('/api/quick-replies/:id', (req, res) => {
    const existing = getQuickReply(req.params.id);
    if (!existing) return res.status(404).json({ error: 'الرد السريع غير موجود.' });
    const oldMediaPath = existing.media_path;
    const data = validateQuickReplyPayload({ ...existing, ...req.body });
    const updated = updateQuickReply(existing.id, data);
    if (oldMediaPath && oldMediaPath !== updated.media_path) {
      deleteMediaFileIfUnused(oldMediaPath, countMediaReferences);
    }
    res.json(updated);
  });

  app.patch('/api/quick-replies/:id/toggle', (req, res) => {
    const existing = getQuickReply(req.params.id);
    if (!existing) return res.status(404).json({ error: 'الرد السريع غير موجود.' });
    const nextActive = req.body?.is_active !== undefined ? Boolean(req.body.is_active) : !existing.is_active;
    const updated = updateQuickReply(existing.id, { is_active: nextActive ? 1 : 0 });
    res.json(updated);
  });

  app.delete('/api/quick-replies/:id', (req, res) => {
    const existing = getQuickReply(req.params.id);
    if (!existing) return res.status(404).json({ error: 'الرد السريع غير موجود.' });
    const ok = deleteQuickReply(req.params.id);
    if (!ok) return res.status(404).json({ error: 'الرد السريع غير موجود.' });
    if (existing.media_path) {
      deleteMediaFileIfUnused(existing.media_path, countMediaReferences);
    }
    res.json({ ok: true });
  });

  // محاكي اختبار الردود بدون إرسال فعلي لواتساب
  app.post(
    '/api/quick-replies/simulate',
    asyncHandler(async (req, res) => {
      const text = String(req.body?.text || '').trim();
      if (!text) return res.status(400).json({ error: 'اكتب رسالة لتجربة الرد.' });
      const result = await processIncomingMessage({
        chatJid: 'simulator@s.whatsapp.net',
        senderName: String(req.body?.sender_name || 'أحمد'),
        text,
        isGroup: Boolean(req.body?.is_group),
        dryRun: true,
      });
      res.json(result);
    }),
  );

  // ==========================================
  // Settings & AI test
  // ==========================================
  app.get('/api/settings', (_req, res) => {
    res.json(getPublicSettings());
  });

  app.put('/api/settings', (req, res) => {
    const body = req.body || {};
    const prevWelcomeMedia = getAllSettings().welcome_media_path || '';
    const patch = {};
    const boolKeys = [
      'bot_paused',
      'commands_enabled',
      'welcome_enabled',
      'quick_replies_enabled',
      'ignore_groups_for_auto_reply',
      'skip_personal_requests',
      'ai_enabled',
      'ai_fallback_only',
    ];
    for (const k of boolKeys) {
      if (body[k] !== undefined) patch[k] = Boolean(body[k]);
    }
    if (body.timezone !== undefined) {
      if (!isValidTimezone(body.timezone)) return res.status(400).json({ error: 'المنطقة الزمنية غير صالحة.' });
      patch.timezone = body.timezone;
    }
    if (body.default_country_code !== undefined) {
      patch.default_country_code = String(body.default_country_code).replace(/\D/g, '') || '20';
    }
    if (body.welcome_mode && ['first_time', 'daily', 'cooldown'].includes(body.welcome_mode)) {
      patch.welcome_mode = body.welcome_mode;
    }
    if (body.welcome_cooldown_hours !== undefined) {
      patch.welcome_cooldown_hours = Math.max(1, Math.min(720, Number(body.welcome_cooldown_hours) || 24));
    }
    if (body.welcome_scope && ['private', 'group', 'both'].includes(body.welcome_scope)) {
      patch.welcome_scope = body.welcome_scope;
    }
    if (body.welcome_message !== undefined) {
      patch.welcome_message = String(body.welcome_message).slice(0, 4096);
    }
    if (body.welcome_media_path !== undefined) {
      const m = normalizeMediaFields({
        media_path: body.welcome_media_path,
        media_type: body.welcome_media_type,
        media_name: body.welcome_media_name,
        media_mime: body.welcome_media_mime,
      });
      patch.welcome_media_path = m.media_path || '';
      patch.welcome_media_type = m.media_type || '';
      patch.welcome_media_name = m.media_name || '';
      patch.welcome_media_mime = m.media_mime || '';
    }
    if (body.global_cooldown_seconds !== undefined) {
      patch.global_cooldown_seconds = Math.max(0, Math.min(3600, Number(body.global_cooldown_seconds) || 0));
    }
    if (body.reply_delay_seconds !== undefined) {
      const secs = Number(body.reply_delay_seconds);
      const clamped = Number.isFinite(secs) ? Math.max(0, Math.min(7200, Math.round(secs))) : 240;
      patch.reply_delay_seconds = clamped;
      patch.reply_delay_minutes = Math.round((clamped / 60) * 100) / 100;
    } else if (body.reply_delay_minutes !== undefined) {
      const mins = Number(body.reply_delay_minutes);
      const clampedMins = Number.isFinite(mins) ? Math.max(0, Math.min(120, Math.round(mins * 10) / 10)) : 4;
      patch.reply_delay_minutes = clampedMins;
      patch.reply_delay_seconds = Math.round(clampedMins * 60);
    }
    if (body.reply_gap_min_seconds !== undefined) {
      const v = Number(body.reply_gap_min_seconds);
      patch.reply_gap_min_seconds = Number.isFinite(v) ? Math.max(0, Math.min(300, Math.round(v))) : 10;
    }
    if (body.reply_gap_max_seconds !== undefined) {
      const v = Number(body.reply_gap_max_seconds);
      patch.reply_gap_max_seconds = Number.isFinite(v) ? Math.max(0, Math.min(300, Math.round(v))) : 25;
    }
    if (patch.reply_gap_min_seconds !== undefined && patch.reply_gap_max_seconds !== undefined && patch.reply_gap_max_seconds < patch.reply_gap_min_seconds) {
      patch.reply_gap_max_seconds = patch.reply_gap_min_seconds;
    }
    if (body.delay_applies_to && ['all', 'ai_only'].includes(body.delay_applies_to)) {
      patch.delay_applies_to = body.delay_applies_to;
    }
    if (body.skip_keywords !== undefined) {
      patch.skip_keywords = Array.isArray(body.skip_keywords)
        ? body.skip_keywords.map((v) => String(v).trim()).filter(Boolean).slice(0, 100)
        : String(body.skip_keywords)
            .split(/[,،\n]/)
            .map((v) => v.trim())
            .filter(Boolean)
            .slice(0, 100);
    }
    if (body.ignored_jids !== undefined) {
      patch.ignored_jids = Array.isArray(body.ignored_jids)
        ? body.ignored_jids.map((v) => String(v).trim()).filter(Boolean)
        : String(body.ignored_jids)
            .split(/[\n,]/)
            .map((v) => v.trim())
            .filter(Boolean);
    }
    if (body.ai_provider && ['auto', ...VALID_AI_PROVIDERS].includes(body.ai_provider)) {
      patch.ai_provider = body.ai_provider;
    }
    if (body.ai_fallback_order !== undefined) {
      patch.ai_fallback_order = normalizeFallbackOrder(body.ai_fallback_order);
    }
    if (body.ai_scope && ['private', 'group', 'both'].includes(body.ai_scope)) {
      patch.ai_scope = body.ai_scope;
    }
    if (body.ai_cooldown_seconds !== undefined) {
      patch.ai_cooldown_seconds = Math.max(0, Math.min(3600, Number(body.ai_cooldown_seconds) || 0));
    }
    if (body.ai_max_history !== undefined) {
      patch.ai_max_history = Math.max(0, Math.min(20, Number(body.ai_max_history) || 0));
    }
    if (body.ai_system_prompt !== undefined) {
      patch.ai_system_prompt = String(body.ai_system_prompt).slice(0, 4000);
    }
    if (body.groq_model !== undefined) patch.groq_model = String(body.groq_model).trim() || 'openai/gpt-oss-120b';
    if (body.openrouter_model !== undefined) patch.openrouter_model = String(body.openrouter_model).trim() || 'openrouter/free';
    if (body.gemini_model !== undefined) patch.gemini_model = String(body.gemini_model).trim() || 'gemini-3.5-flash-lite';
    if (body.openai_model !== undefined) patch.openai_model = String(body.openai_model).trim() || 'gpt-4o-mini';
    if (body.openai_base_url !== undefined) {
      const cleaned = String(body.openai_base_url).trim().replace(/\/+$/, '');
      if (cleaned && !/^https?:\/\//i.test(cleaned)) {
        return res.status(400).json({ error: 'رابط OpenAI Base URL يجب أن يبدأ بـ http:// أو https://' });
      }
      patch.openai_base_url = cleaned || 'https://api.openai.com/v1';
    }
    // مفاتيح API تُحدَّث فقط لو أُرسل نص غير فارغ أو طُلب مسحها صراحة
    if (typeof body.groq_api_key === 'string' && body.groq_api_key.trim()) {
      patch.groq_api_key = body.groq_api_key.trim();
      resetAiProviderCooldowns('groq');
    } else if (body.clear_groq_key) {
      patch.groq_api_key = '';
      resetAiProviderCooldowns('groq');
    }
    if (typeof body.openrouter_api_key === 'string' && body.openrouter_api_key.trim()) {
      patch.openrouter_api_key = body.openrouter_api_key.trim();
      resetAiProviderCooldowns('openrouter');
    } else if (body.clear_openrouter_key) {
      patch.openrouter_api_key = '';
      resetAiProviderCooldowns('openrouter');
    }
    if (typeof body.gemini_api_key === 'string' && body.gemini_api_key.trim()) {
      patch.gemini_api_key = body.gemini_api_key.trim();
      resetAiProviderCooldowns('gemini');
    } else if (body.clear_gemini_key) {
      patch.gemini_api_key = '';
      resetAiProviderCooldowns('gemini');
    }
    if (typeof body.openai_api_key === 'string' && body.openai_api_key.trim()) {
      patch.openai_api_key = body.openai_api_key.trim();
      resetAiProviderCooldowns('openai');
    } else if (body.clear_openai_key) {
      patch.openai_api_key = '';
      resetAiProviderCooldowns('openai');
    }
    if (body.groq_model !== undefined || body.openrouter_model !== undefined || body.gemini_model !== undefined || body.openai_model !== undefined) {
      resetAiProviderCooldowns();
    }

    const updated = setSettings(patch);
    if (prevWelcomeMedia && prevWelcomeMedia !== (updated.welcome_media_path || '')) {
      deleteMediaFileIfUnused(prevWelcomeMedia, countMediaReferences);
    }
    recordActivity('info', 'settings', 'تم حفظ الإعدادات بنجاح');
    res.json(updated);
  });

  app.post(
    '/api/ai/test',
    asyncHandler(async (req, res) => {
      const settings = getAllSettings();
      const prompt = String(req.body?.message || 'أهلاً، ممكن تقولي مواعيد الشغل؟').trim();
      const rawProv = String(req.body?.provider || '').trim().toLowerCase();
      const forceProvider = VALID_AI_PROVIDERS.includes(rawProv) ? rawProv : null;
      const result = await generateAiReplyDetailed({
        userMessage: prompt,
        history: [],
        settings,
        force: true,
        forceProvider,
      });
      res.json({
        ok: true,
        reply: result?.text || '',
        provider: result?.provider || '',
        model: result?.model || '',
        attempts: result?.attempts || [],
        aiCooldowns: getAiProviderCooldowns(),
      });
    }),
  );

  // قاعدة معرفة الذكاء الاصطناعي والأسئلة المعلّقة (مدرّب البوت)
  app.get('/api/ai/knowledge', (_req, res) => {
    res.json(listAiKnowledge());
  });

  app.post('/api/ai/knowledge', (req, res) => {
    const question = String(req.body?.question || '').trim();
    const answer = String(req.body?.answer || '').trim();
    if (!answer) {
      return res.status(400).json({ error: 'اكتب الإجابة أو المعلومة أولًا.' });
    }
    const created = createAiKnowledge({ question: question || 'معلومة عامة', answer, source: 'manual' });
    recordActivity('info', 'ai', `تمت إضافة معلومة جديدة لمدرّب الذكاء الاصطناعي: ${created.question.slice(0, 60)}`);
    res.status(201).json(created);
  });

  app.delete('/api/ai/knowledge/:id', (req, res) => {
    deleteAiKnowledge(req.params.id);
    res.json({ ok: true });
  });

  app.get('/api/ai/pending-questions', (req, res) => {
    const status = String(req.query?.status || 'pending');
    res.json(listPendingQuestions(status, 60));
  });

  app.post('/api/ai/pending-questions/:id/answer', (req, res) => {
    const answer = String(req.body?.answer || '').trim();
    if (!answer) {
      return res.status(400).json({ error: 'اكتب الإجابة أولًا عشان البوت يتعلمها.' });
    }
    const result = answerPendingQuestion(req.params.id, answer);
    if (!result) return res.status(404).json({ error: 'السؤال غير موجود.' });
    recordActivity('info', 'ai', `تعلّم البوت إجابة سؤال معلّق: ${result.pendingQuestion.question.slice(0, 60)}`);
    res.json(result);
  });

  app.post('/api/ai/pending-questions/:id/dismiss', (req, res) => {
    dismissPendingQuestion(req.params.id);
    res.json({ ok: true });
  });

  app.post(
    '/api/ai/coach',
    asyncHandler(async (req, res) => {
      const message = String(req.body?.message || '').trim();
      if (!message) {
        return res.status(400).json({ error: 'اكتب رسالتك للمدرّب أولًا.' });
      }
      const history = Array.isArray(req.body?.history) ? req.body.history : [];
      const result = await chatWithAiCoach({ message, history, settings: getAllSettings() });
      res.json({ ok: true, ...result });
    }),
  );

  // ==========================================
  // Contacts & Logs
  // ==========================================
  app.get('/api/contacts', (_req, res) => {
    res.json(listContacts());
  });

  app.get('/api/logs', (req, res) => {
    res.json({
      messages: listMessageLogs(Number(req.query.limit) || 100),
      activity: getRecentActivity(Number(req.query.limit) || 100),
    });
  });

  // الملفات الثابتة للوحة التحكم
  const publicDir = path.join(config.rootDir, 'public');
  app.use(express.static(publicDir));

  // Express 5 wildcard fallback for SPA
  app.use((req, res, next) => {
    if (req.path.startsWith('/api/')) {
      return res.status(404).json({ error: 'المسار غير موجود.' });
    }
    return res.sendFile(path.join(publicDir, 'index.html'));
  });

  // معالج أخطاء موحد
  app.use((err, _req, res, _next) => {
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({ error: `حجم الملف أكبر من الحد المسموح (${config.maxUploadMb} ميجابايت).` });
      }
      return res.status(400).json({ error: `خطأ في رفع الملف: ${err.message}` });
    }
    const msg = err?.message || 'حدث خطأ غير متوقع.';
    const status = /مطلوب|غير صحيح|غير صالح|غير مدعوم|طويل|الماضي|يومًا|بين 1 و|يُسمح فقط|أرفق|مسموح|متصل بالفعل|مسجلة بالفعل/.test(msg) ? 400 : 500;
    if (status === 500) {
      recordActivity('error', 'api', `خطأ خادم: ${msg}`);
    }
    res.status(status).json({ error: msg });
  });

  return app;
}
