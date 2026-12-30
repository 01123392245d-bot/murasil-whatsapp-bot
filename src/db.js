import fs from 'node:fs';
import path from 'node:path';
import initSqlJs from 'sql.js';
import { config } from './config.js';
import { emitEvent } from './events.js';

let SQL = null;
let db = null;
let dbPath = config.dbPath;
let persistTimer = null;

const DEFAULT_SETTINGS = {
  bot_paused: false,
  timezone: config.timezone,
  default_country_code: config.defaultCountryCode,
  commands_enabled: true,
  welcome_enabled: true,
  welcome_mode: 'daily', // 'first_time' | 'daily' | 'cooldown'
  welcome_cooldown_hours: 24,
  welcome_scope: 'private', // 'private' | 'group' | 'both'
  welcome_message:
    'أهلًا بيك! شكرًا لتواصلك معنا 🙏\nاكتب "المواعيد" أو "السعر" أو "العنوان" للرد السريع، وهنرد عليك في أقرب وقت.',
  welcome_media_path: '',
  welcome_media_type: '',
  welcome_media_name: '',
  welcome_media_mime: '',
  quick_replies_enabled: true,
  global_cooldown_seconds: 8,
  reply_delay_minutes: 4, // انتظار رد صاحب الرقم أولًا قبل الرد التلقائي (0 = فوري)
  reply_delay_seconds: 240, // نفس التأخير بالثواني لدقة أعلى (0..7200 = فوري إلى 120 دقيقة)
  reply_gap_min_seconds: 10, // أقل فاصل عشوائي بالثواني بين رد محادثة والتي تليها
  reply_gap_max_seconds: 25, // أقصى فاصل عشوائي بالثواني بين رد محادثة والتي تليها
  delay_applies_to: 'all', // 'all' | 'ai_only'
  skip_personal_requests: true,
  skip_keywords: [
    'كلمني',
    'اتصل بيا',
    'اتصل بي',
    'رن عليا',
    'ضروري',
    'عاجل',
    'طوارئ',
    'هات معاك',
    'اشتري معاك',
    'ابعتلي الفلوس',
    'حولي',
    'فودافون كاش',
    'انستا باي',
    'instapay',
    'عدي عليا',
    'مستنيك',
    'موضوع خاص',
    'بيني وبينك',
    'عاوزك شخصيا',
    'قابلني',
  ],
  ignore_groups_for_auto_reply: true,
  ignored_jids: [],
  ai_enabled: config.aiDefaults.enabled,
  ai_provider: config.aiDefaults.provider, // 'auto' | 'groq' | 'openrouter' | 'gemini' | 'openai'
  ai_fallback_order: config.aiDefaults.fallbackOrder,
  ai_fallback_only: true, // true = يستخدم الذكاء الاصطناعي فقط لو مفيش رد سريع طابق
  ai_scope: 'private',
  ai_cooldown_seconds: 15,
  ai_max_history: 6,
  ai_system_prompt:
    'أنت مساعد ذكي ودود ترد باللهجة المصرية المهذبة والواضحة على رسائل واتساب. اجعل الرد مختصرًا ومفيدًا ولا تخترع أسعارًا أو مواعيد غير مذكورة في التعليمات.',
  groq_api_key: config.aiDefaults.groqApiKey,
  groq_model: config.aiDefaults.groqModel,
  openrouter_api_key: config.aiDefaults.openrouterApiKey,
  openrouter_model: config.aiDefaults.openrouterModel,
  gemini_api_key: config.aiDefaults.geminiApiKey,
  gemini_model: config.aiDefaults.geminiModel,
  openai_api_key: config.aiDefaults.openaiApiKey,
  openai_base_url: config.aiDefaults.openaiBaseUrl,
  openai_model: config.aiDefaults.openaiModel,
};

function nowIso() {
  return new Date().toISOString();
}

export function getDefaultSettings() {
  return structuredClone(DEFAULT_SETTINGS);
}

function ensureDir(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
}

export function persistDbNow() {
  if (!db) return;
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  ensureDir(dbPath);
  const data = db.export();
  const tmpPath = `${dbPath}.tmp`;
  fs.writeFileSync(tmpPath, Buffer.from(data));
  fs.renameSync(tmpPath, dbPath);
}

function schedulePersist() {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    try {
      persistDbNow();
    } catch (err) {
      console.error('Failed to persist SQLite DB:', err);
    }
  }, 50);
}

function queryAll(sql, params = []) {
  const stmt = db.prepare(sql);
  try {
    stmt.bind(params);
    const rows = [];
    while (stmt.step()) {
      rows.push(stmt.getAsObject());
    }
    return rows;
  } finally {
    stmt.free();
  }
}

function queryOne(sql, params = []) {
  const rows = queryAll(sql, params);
  return rows[0] || null;
}

function runSql(sql, params = [], { immediatePersist = false } = {}) {
  db.run(sql, params);
  const changes = db.getRowsModified();
  const row = queryOne('SELECT last_insert_rowid() AS id');
  if (immediatePersist) {
    persistDbNow();
  } else {
    schedulePersist();
  }
  return { changes, lastInsertRowid: row ? Number(row.id) : 0 };
}

function createSchema() {
  db.run(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS scheduled_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL DEFAULT '',
      target_jid TEXT NOT NULL,
      target_name TEXT NOT NULL DEFAULT '',
      message TEXT NOT NULL,
      media_path TEXT,
      media_type TEXT,
      media_name TEXT,
      media_mime TEXT,
      schedule_type TEXT NOT NULL DEFAULT 'once',
      run_at TEXT,
      cron_expression TEXT,
      time_of_day TEXT,
      days_of_week TEXT,
      day_of_month INTEGER,
      timezone TEXT NOT NULL DEFAULT 'Africa/Cairo',
      is_active INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'pending',
      next_run_at TEXT,
      last_run_at TEXT,
      run_count INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS quick_replies (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      trigger_text TEXT NOT NULL,
      match_type TEXT NOT NULL DEFAULT 'contains',
      reply_text TEXT NOT NULL,
      media_path TEXT,
      media_type TEXT,
      media_name TEXT,
      media_mime TEXT,
      scope TEXT NOT NULL DEFAULT 'private',
      cooldown_seconds INTEGER NOT NULL DEFAULT 30,
      priority INTEGER NOT NULL DEFAULT 10,
      is_active INTEGER NOT NULL DEFAULT 1,
      hit_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS contacts (
      jid TEXT PRIMARY KEY,
      name TEXT NOT NULL DEFAULT '',
      is_group INTEGER NOT NULL DEFAULT 0,
      phone TEXT NOT NULL DEFAULT '',
      last_seen_at TEXT,
      last_welcome_at TEXT,
      last_welcome_day TEXT,
      last_auto_reply_at TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS message_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      direction TEXT NOT NULL,
      source TEXT NOT NULL,
      chat_jid TEXT NOT NULL,
      chat_name TEXT NOT NULL DEFAULT '',
      body TEXT NOT NULL,
      media_type TEXT,
      media_name TEXT,
      status TEXT NOT NULL DEFAULT 'sent',
      error TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS reply_cooldowns (
      chat_jid TEXT NOT NULL,
      rule_key TEXT NOT NULL,
      last_sent_at TEXT NOT NULL,
      PRIMARY KEY (chat_jid, rule_key)
    );

    CREATE TABLE IF NOT EXISTS ai_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_jid TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_ai_history_chat ON ai_history(chat_jid, id);
    CREATE INDEX IF NOT EXISTS idx_logs_created ON message_logs(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_schedules_status ON scheduled_messages(is_active, status);

    CREATE TABLE IF NOT EXISTS ai_knowledge (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      question TEXT NOT NULL,
      answer TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'manual',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS pending_questions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_jid TEXT NOT NULL,
      sender_name TEXT NOT NULL DEFAULT '',
      question TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT 'unanswered',
      status TEXT NOT NULL DEFAULT 'pending',
      answer TEXT,
      created_at TEXT NOT NULL,
      answered_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_pending_questions_status ON pending_questions(status, id DESC);
  `);

  // ترقية آمنة لقواعد البيانات القديمة بدون فقدان البيانات
  const ensureColumn = (table, col, def) => {
    const cols = queryAll(`PRAGMA table_info(${table})`);
    if (!cols.some((c) => c.name === col)) {
      db.run(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
    }
  };
  for (const col of ['media_path', 'media_type', 'media_name', 'media_mime']) {
    ensureColumn('scheduled_messages', col, 'TEXT');
    ensureColumn('quick_replies', col, 'TEXT');
  }
  ensureColumn('message_logs', 'media_type', 'TEXT');
  ensureColumn('message_logs', 'media_name', 'TEXT');
}

function seedDefaults() {
  const ts = nowIso();
  for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
    const existing = queryOne('SELECT key FROM settings WHERE key = ?', [key]);
    if (!existing) {
      db.run('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)', [
        key,
        JSON.stringify(value),
        ts,
      ]);
    }
  }

  // إضافة أمثلة جاهزة معطلة افتراضيًا عشان ما تبعتش بيانات وهمية لأي حد قبل التعديل
  const qrCount = queryOne('SELECT COUNT(*) AS count FROM quick_replies');
  if (qrCount && Number(qrCount.count) === 0) {
    const examples = [
      {
        trigger_text: 'السعر',
        match_type: 'contains',
        reply_text: 'أهلًا بيك! الأسعار بتبدأ من (...) — اكتب تفاصيل طلبك وهنبعتلك عرض السعر فورًا.',
        scope: 'private',
        cooldown_seconds: 60,
        priority: 30,
        is_active: 0,
      },
      {
        trigger_text: 'المواعيد',
        match_type: 'contains',
        reply_text: 'مواعيد العمل يوميًا من 10 صباحًا حتى 10 مساءً ما عدا الجمعة.',
        scope: 'private',
        cooldown_seconds: 60,
        priority: 20,
        is_active: 0,
      },
      {
        trigger_text: 'العنوان',
        match_type: 'contains',
        reply_text: 'عنواننا: (اكتب عنوانك أو رابط خرائط جوجل هنا).',
        scope: 'private',
        cooldown_seconds: 60,
        priority: 10,
        is_active: 0,
      },
    ];
    for (const ex of examples) {
      db.run(
        `INSERT INTO quick_replies
         (trigger_text, match_type, reply_text, scope, cooldown_seconds, priority, is_active, hit_count, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
        [ex.trigger_text, ex.match_type, ex.reply_text, ex.scope, ex.cooldown_seconds, ex.priority, ex.is_active, ts, ts],
      );
    }
  }
}

export async function initDatabase(customPath = config.dbPath) {
  dbPath = customPath;
  if (!SQL) {
    SQL = await initSqlJs();
  }
  if (db) {
    db.close();
    db = null;
  }

  ensureDir(dbPath);
  if (fs.existsSync(dbPath)) {
    const fileBuf = fs.readFileSync(dbPath);
    db = new SQL.Database(fileBuf);
  } else {
    db = new SQL.Database();
  }

  createSchema();
  seedDefaults();
  persistDbNow();
  return db;
}

export function closeDatabase() {
  if (!db) return;
  persistDbNow();
  db.close();
  db = null;
}

// ==========================================
// Settings
// ==========================================
export function getAllSettings() {
  const rows = queryAll('SELECT key, value FROM settings');
  const result = getDefaultSettings();
  for (const row of rows) {
    try {
      result[row.key] = JSON.parse(row.value);
    } catch {
      result[row.key] = row.value;
    }
  }
  return result;
}

export function getSetting(key, fallback = undefined) {
  const row = queryOne('SELECT value FROM settings WHERE key = ?', [key]);
  if (!row) return fallback !== undefined ? fallback : DEFAULT_SETTINGS[key];
  try {
    return JSON.parse(row.value);
  } catch {
    return row.value;
  }
}

export function setSettings(patch) {
  const ts = nowIso();
  const allowed = new Set(Object.keys(DEFAULT_SETTINGS));
  for (const [key, value] of Object.entries(patch)) {
    if (!allowed.has(key)) continue;
    db.run(
      `INSERT INTO settings (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      [key, JSON.stringify(value), ts],
    );
  }
  persistDbNow();
  const safe = getPublicSettings();
  emitEvent('settings', safe);
  return safe;
}

export function getPublicSettings() {
  const s = getAllSettings();
  return {
    ...s,
    has_groq_key: Boolean(s.groq_api_key && String(s.groq_api_key).trim()),
    has_openrouter_key: Boolean(s.openrouter_api_key && String(s.openrouter_api_key).trim()),
    has_gemini_key: Boolean(s.gemini_api_key && String(s.gemini_api_key).trim()),
    has_openai_key: Boolean(s.openai_api_key && String(s.openai_api_key).trim()),
    groq_api_key: '',
    openrouter_api_key: '',
    gemini_api_key: '',
    openai_api_key: '',
  };
}

// ==========================================
// Scheduled Messages
// ==========================================
export function listScheduledMessages() {
  return queryAll(
    `SELECT * FROM scheduled_messages
     ORDER BY
       CASE status WHEN 'pending' THEN 0 WHEN 'failed' THEN 1 WHEN 'paused' THEN 2 ELSE 3 END,
       CASE WHEN next_run_at IS NULL THEN 1 ELSE 0 END,
       next_run_at ASC,
       id DESC`,
  );
}

export function getScheduledMessage(id) {
  return queryOne('SELECT * FROM scheduled_messages WHERE id = ?', [Number(id)]);
}

export function createScheduledMessage(data) {
  const ts = nowIso();
  const status = data.is_active ? 'pending' : 'paused';
  const res = runSql(
    `INSERT INTO scheduled_messages
     (title, target_jid, target_name, message, media_path, media_type, media_name, media_mime, schedule_type, run_at, cron_expression, time_of_day, days_of_week, day_of_month, timezone, is_active, status, next_run_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      data.title || '',
      data.target_jid,
      data.target_name || '',
      data.message || '',
      data.media_path || null,
      data.media_type || null,
      data.media_name || null,
      data.media_mime || null,
      data.schedule_type,
      data.run_at || null,
      data.cron_expression || null,
      data.time_of_day || null,
      data.days_of_week || null,
      data.day_of_month ?? null,
      data.timezone || config.timezone,
      data.is_active ? 1 : 0,
      status,
      data.next_run_at || null,
      ts,
      ts,
    ],
    { immediatePersist: true },
  );
  const created = getScheduledMessage(res.lastInsertRowid);
  emitEvent('schedules', listScheduledMessages());
  return created;
}

export function updateScheduledMessage(id, data) {
  const existing = getScheduledMessage(id);
  if (!existing) return null;
  const ts = nowIso();
  const nextStatus = data.status ?? (data.is_active ? 'pending' : 'paused');
  runSql(
    `UPDATE scheduled_messages SET
      title = ?,
      target_jid = ?,
      target_name = ?,
      message = ?,
      media_path = ?,
      media_type = ?,
      media_name = ?,
      media_mime = ?,
      schedule_type = ?,
      run_at = ?,
      cron_expression = ?,
      time_of_day = ?,
      days_of_week = ?,
      day_of_month = ?,
      timezone = ?,
      is_active = ?,
      status = ?,
      next_run_at = ?,
      last_error = NULL,
      updated_at = ?
     WHERE id = ?`,
    [
      data.title ?? existing.title,
      data.target_jid ?? existing.target_jid,
      data.target_name ?? existing.target_name,
      data.message ?? existing.message,
      data.media_path !== undefined ? data.media_path : existing.media_path,
      data.media_type !== undefined ? data.media_type : existing.media_type,
      data.media_name !== undefined ? data.media_name : existing.media_name,
      data.media_mime !== undefined ? data.media_mime : existing.media_mime,
      data.schedule_type ?? existing.schedule_type,
      data.run_at !== undefined ? data.run_at : existing.run_at,
      data.cron_expression !== undefined ? data.cron_expression : existing.cron_expression,
      data.time_of_day !== undefined ? data.time_of_day : existing.time_of_day,
      data.days_of_week !== undefined ? data.days_of_week : existing.days_of_week,
      data.day_of_month !== undefined ? data.day_of_month : existing.day_of_month,
      data.timezone ?? existing.timezone,
      data.is_active !== undefined ? (data.is_active ? 1 : 0) : existing.is_active,
      nextStatus,
      data.next_run_at !== undefined ? data.next_run_at : existing.next_run_at,
      ts,
      Number(id),
    ],
    { immediatePersist: true },
  );
  const updated = getScheduledMessage(id);
  emitEvent('schedules', listScheduledMessages());
  return updated;
}

export function markScheduleResult(id, { success, error = null, nextRunAt = null, completed = false }) {
  const ts = nowIso();
  const status = completed ? 'sent' : success ? 'pending' : 'failed';
  const isActive = completed ? 0 : undefined;
  if (isActive !== undefined) {
    runSql(
      `UPDATE scheduled_messages SET
        last_run_at = ?,
        run_count = run_count + ?,
        status = ?,
        is_active = ?,
        next_run_at = ?,
        last_error = ?,
        updated_at = ?
       WHERE id = ?`,
      [ts, success ? 1 : 0, status, isActive, nextRunAt, error, ts, Number(id)],
      { immediatePersist: true },
    );
  } else {
    runSql(
      `UPDATE scheduled_messages SET
        last_run_at = ?,
        run_count = run_count + ?,
        status = ?,
        next_run_at = ?,
        last_error = ?,
        updated_at = ?
       WHERE id = ?`,
      [ts, success ? 1 : 0, status, nextRunAt, error, ts, Number(id)],
      { immediatePersist: true },
    );
  }
  emitEvent('schedules', listScheduledMessages());
  return getScheduledMessage(id);
}

export function deleteScheduledMessage(id) {
  const res = runSql('DELETE FROM scheduled_messages WHERE id = ?', [Number(id)], { immediatePersist: true });
  if (res.changes > 0) emitEvent('schedules', listScheduledMessages());
  return res.changes > 0;
}

// ==========================================
// Quick Replies
// ==========================================
export function listQuickReplies() {
  return queryAll('SELECT * FROM quick_replies ORDER BY priority DESC, id DESC');
}

export function getQuickReply(id) {
  return queryOne('SELECT * FROM quick_replies WHERE id = ?', [Number(id)]);
}

export function createQuickReply(data) {
  const ts = nowIso();
  const res = runSql(
    `INSERT INTO quick_replies
     (trigger_text, match_type, reply_text, media_path, media_type, media_name, media_mime, scope, cooldown_seconds, priority, is_active, hit_count, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
    [
      data.trigger_text,
      data.match_type,
      data.reply_text || '',
      data.media_path || null,
      data.media_type || null,
      data.media_name || null,
      data.media_mime || null,
      data.scope,
      data.cooldown_seconds,
      data.priority,
      data.is_active ? 1 : 0,
      ts,
      ts,
    ],
    { immediatePersist: true },
  );
  const created = getQuickReply(res.lastInsertRowid);
  emitEvent('quickReplies', listQuickReplies());
  return created;
}

export function updateQuickReply(id, data) {
  const existing = getQuickReply(id);
  if (!existing) return null;
  const ts = nowIso();
  runSql(
    `UPDATE quick_replies SET
      trigger_text = ?,
      match_type = ?,
      reply_text = ?,
      media_path = ?,
      media_type = ?,
      media_name = ?,
      media_mime = ?,
      scope = ?,
      cooldown_seconds = ?,
      priority = ?,
      is_active = ?,
      updated_at = ?
     WHERE id = ?`,
    [
      data.trigger_text ?? existing.trigger_text,
      data.match_type ?? existing.match_type,
      data.reply_text ?? existing.reply_text,
      data.media_path !== undefined ? data.media_path : existing.media_path,
      data.media_type !== undefined ? data.media_type : existing.media_type,
      data.media_name !== undefined ? data.media_name : existing.media_name,
      data.media_mime !== undefined ? data.media_mime : existing.media_mime,
      data.scope ?? existing.scope,
      data.cooldown_seconds ?? existing.cooldown_seconds,
      data.priority ?? existing.priority,
      data.is_active !== undefined ? (data.is_active ? 1 : 0) : existing.is_active,
      ts,
      Number(id),
    ],
    { immediatePersist: true },
  );
  const updated = getQuickReply(id);
  emitEvent('quickReplies', listQuickReplies());
  return updated;
}

export function incrementQuickReplyHit(id) {
  runSql('UPDATE quick_replies SET hit_count = hit_count + 1, updated_at = ? WHERE id = ?', [nowIso(), Number(id)]);
  emitEvent('quickReplies', listQuickReplies());
}

export function deleteQuickReply(id) {
  const res = runSql('DELETE FROM quick_replies WHERE id = ?', [Number(id)], { immediatePersist: true });
  if (res.changes > 0) emitEvent('quickReplies', listQuickReplies());
  return res.changes > 0;
}

// ==========================================
// Contacts & Groups Cache
// ==========================================
export function upsertContact({ jid, name = '', isGroup = false, phone = '' }) {
  if (!jid) return;
  const ts = nowIso();
  const cleanPhone = phone || (jid.endsWith('@s.whatsapp.net') ? jid.split('@')[0] : '');
  db.run(
    `INSERT INTO contacts (jid, name, is_group, phone, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(jid) DO UPDATE SET
       name = CASE WHEN excluded.name != '' THEN excluded.name ELSE contacts.name END,
       is_group = excluded.is_group,
       phone = CASE WHEN excluded.phone != '' THEN excluded.phone ELSE contacts.phone END,
       updated_at = excluded.updated_at`,
    [jid, name || '', isGroup ? 1 : 0, cleanPhone, ts],
  );
  schedulePersist();
}

export function getContact(jid) {
  return queryOne('SELECT * FROM contacts WHERE jid = ?', [jid]);
}

export function listContacts() {
  return queryAll('SELECT * FROM contacts ORDER BY is_group DESC, CASE WHEN name != "" THEN 0 ELSE 1 END, name ASC, updated_at DESC LIMIT 500');
}

export function touchContactSeen(jid, { isGroup = false, name = '' } = {}) {
  const existing = getContact(jid);
  const ts = nowIso();
  if (!existing) {
    upsertContact({ jid, name, isGroup });
  } else if (name && !existing.name) {
    upsertContact({ jid, name, isGroup });
  }
  runSql('UPDATE contacts SET last_seen_at = ?, updated_at = ? WHERE jid = ?', [ts, ts, jid]);
}

export function markContactWelcomed(jid, dayKey) {
  const ts = nowIso();
  runSql('UPDATE contacts SET last_welcome_at = ?, last_welcome_day = ?, updated_at = ? WHERE jid = ?', [ts, dayKey, ts, jid]);
}

export function markContactAutoReplied(jid) {
  runSql('UPDATE contacts SET last_auto_reply_at = ?, updated_at = ? WHERE jid = ?', [nowIso(), nowIso(), jid]);
}

// ==========================================
// Cooldowns
// ==========================================
export function getCooldownTimestamp(chatJid, ruleKey) {
  const row = queryOne('SELECT last_sent_at FROM reply_cooldowns WHERE chat_jid = ? AND rule_key = ?', [chatJid, ruleKey]);
  return row ? new Date(row.last_sent_at).getTime() : 0;
}

export function setCooldownTimestamp(chatJid, ruleKey) {
  runSql(
    `INSERT INTO reply_cooldowns (chat_jid, rule_key, last_sent_at)
     VALUES (?, ?, ?)
     ON CONFLICT(chat_jid, rule_key) DO UPDATE SET last_sent_at = excluded.last_sent_at`,
    [chatJid, ruleKey, nowIso()],
  );
}

// ==========================================
// AI Conversation History
// ==========================================
export function getAiHistory(chatJid, limit = 6) {
  const safeLimit = Math.max(0, Math.min(20, Number(limit) || 0));
  if (safeLimit === 0) return [];
  const rows = queryAll(
    `SELECT role, content FROM ai_history WHERE chat_jid = ? ORDER BY id DESC LIMIT ?`,
    [chatJid, safeLimit],
  );
  return rows.reverse();
}

export function appendAiHistory(chatJid, role, content, maxKeep = 20) {
  runSql('INSERT INTO ai_history (chat_jid, role, content, created_at) VALUES (?, ?, ?, ?)', [
    chatJid,
    role,
    String(content).slice(0, 2000),
    nowIso(),
  ]);
  // تقليم المحادثة لتجنب تضخم قاعدة البيانات
  db.run(
    `DELETE FROM ai_history
     WHERE chat_jid = ? AND id NOT IN (
       SELECT id FROM ai_history WHERE chat_jid = ? ORDER BY id DESC LIMIT ?
     )`,
    [chatJid, chatJid, maxKeep],
  );
  schedulePersist();
}

// ==========================================
// Message Logs & Stats
// ==========================================
export function countMediaReferences(mediaPath) {
  if (!mediaPath) return 0;
  const s = queryOne('SELECT COUNT(*) AS count FROM scheduled_messages WHERE media_path = ?', [mediaPath]);
  const q = queryOne('SELECT COUNT(*) AS count FROM quick_replies WHERE media_path = ?', [mediaPath]);
  const w = getSetting('welcome_media_path', '') === mediaPath ? 1 : 0;
  return Number(s?.count || 0) + Number(q?.count || 0) + w;
}

export function addMessageLog({
  direction,
  source,
  chatJid,
  chatName = '',
  body,
  mediaType = null,
  mediaName = null,
  status = 'sent',
  error = null,
}) {
  const res = runSql(
    `INSERT INTO message_logs (direction, source, chat_jid, chat_name, body, media_type, media_name, status, error, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      direction,
      source,
      chatJid,
      chatName || '',
      String(body || '').slice(0, 2000),
      mediaType || null,
      mediaName || null,
      status,
      error,
      nowIso(),
    ],
  );
  const entry = queryOne('SELECT * FROM message_logs WHERE id = ?', [res.lastInsertRowid]);
  emitEvent('messageLog', entry);
  return entry;
}

export function listMessageLogs(limit = 80) {
  return queryAll('SELECT * FROM message_logs ORDER BY id DESC LIMIT ?', [Math.max(1, Math.min(300, Number(limit) || 80))]);
}

export function getDashboardStats() {
  const pendingSchedules = queryOne("SELECT COUNT(*) AS count FROM scheduled_messages WHERE is_active = 1 AND status = 'pending'");
  const totalSchedules = queryOne('SELECT COUNT(*) AS count FROM scheduled_messages');
  const activeQuickReplies = queryOne('SELECT COUNT(*) AS count FROM quick_replies WHERE is_active = 1');
  const totalQuickReplies = queryOne('SELECT COUNT(*) AS count FROM quick_replies');
  const sentScheduled = queryOne("SELECT COUNT(*) AS count FROM message_logs WHERE direction = 'out' AND source = 'schedule' AND status = 'sent'");
  const sentAutoReplies = queryOne("SELECT COUNT(*) AS count FROM message_logs WHERE direction = 'out' AND source IN ('quick_reply', 'welcome', 'ai') AND status = 'sent'");
  const failedSent = queryOne("SELECT COUNT(*) AS count FROM message_logs WHERE direction = 'out' AND status = 'failed'");
  const contactsCount = queryOne('SELECT COUNT(*) AS count FROM contacts WHERE is_group = 0');
  const groupsCount = queryOne('SELECT COUNT(*) AS count FROM contacts WHERE is_group = 1');
  const totalHits = queryOne('SELECT COALESCE(SUM(hit_count), 0) AS total FROM quick_replies');
  const pendingQuestionsCount = queryOne("SELECT COUNT(*) AS count FROM pending_questions WHERE status = 'pending'");
  const aiKnowledgeCount = queryOne('SELECT COUNT(*) AS count FROM ai_knowledge');

  return {
    pendingSchedules: Number(pendingSchedules?.count || 0),
    totalSchedules: Number(totalSchedules?.count || 0),
    activeQuickReplies: Number(activeQuickReplies?.count || 0),
    totalQuickReplies: Number(totalQuickReplies?.count || 0),
    sentScheduled: Number(sentScheduled?.count || 0),
    sentAutoReplies: Number(sentAutoReplies?.count || 0),
    failedSent: Number(failedSent?.count || 0),
    contactsCount: Number(contactsCount?.count || 0),
    groupsCount: Number(groupsCount?.count || 0),
    totalQuickReplyHits: Number(totalHits?.total || 0),
    pendingQuestionsCount: Number(pendingQuestionsCount?.count || 0),
    aiKnowledgeCount: Number(aiKnowledgeCount?.count || 0),
  };
}

// ==========================================
// AI Knowledge Base & Pending Questions (AI Coach)
// ==========================================
export function listAiKnowledge() {
  return queryAll('SELECT * FROM ai_knowledge ORDER BY id DESC LIMIT 200');
}

export function createAiKnowledge({ question, answer, source = 'manual' }) {
  const q = String(question || '').trim().slice(0, 600);
  const a = String(answer || '').trim().slice(0, 2000);
  if (!a) return null;
  const ts = nowIso();
  const res = runSql(
    `INSERT INTO ai_knowledge (question, answer, source, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)`,
    [q || 'معلومة عامة', a, String(source || 'manual').slice(0, 32), ts, ts],
  );
  const row = queryOne('SELECT * FROM ai_knowledge WHERE id = ?', [res.lastInsertRowid]);
  emitEvent('stats', getDashboardStats());
  return row;
}

export function deleteAiKnowledge(id) {
  db.run('DELETE FROM ai_knowledge WHERE id = ?', [Number(id)]);
  persistDbNow();
  emitEvent('stats', getDashboardStats());
}

export function listPendingQuestions(status = 'pending', limit = 60) {
  const lim = Math.max(1, Math.min(200, Number(limit) || 60));
  if (status === 'all') {
    return queryAll('SELECT * FROM pending_questions ORDER BY id DESC LIMIT ?', [lim]);
  }
  return queryAll('SELECT * FROM pending_questions WHERE status = ? ORDER BY id DESC LIMIT ?', [status, lim]);
}

export function addPendingQuestion({ chatJid, senderName = '', question, reason = 'unanswered' }) {
  const q = String(question || '').trim().slice(0, 1000);
  if (!q || q.length < 2) return null;
  const existing = queryOne(
    "SELECT * FROM pending_questions WHERE status = 'pending' AND LOWER(TRIM(question)) = LOWER(TRIM(?)) LIMIT 1",
    [q],
  );
  if (existing) return existing;
  const res = runSql(
    `INSERT INTO pending_questions (chat_jid, sender_name, question, reason, status, created_at)
     VALUES (?, ?, ?, ?, 'pending', ?)`,
    [String(chatJid || ''), String(senderName || '').slice(0, 120), q, String(reason || 'unanswered').slice(0, 64), nowIso()],
  );
  const row = queryOne('SELECT * FROM pending_questions WHERE id = ?', [res.lastInsertRowid]);
  emitEvent('pendingQuestion', row);
  emitEvent('stats', getDashboardStats());
  return row;
}

export function answerPendingQuestion(id, answerText) {
  const row = queryOne('SELECT * FROM pending_questions WHERE id = ?', [Number(id)]);
  if (!row) return null;
  const a = String(answerText || '').trim().slice(0, 2000);
  if (!a) return null;
  const ts = nowIso();
  db.run("UPDATE pending_questions SET status = 'answered', answer = ?, answered_at = ? WHERE id = ?", [a, ts, Number(id)]);
  persistDbNow();
  const learned = createAiKnowledge({ question: row.question, answer: a, source: 'pending_question' });
  const updated = queryOne('SELECT * FROM pending_questions WHERE id = ?', [Number(id)]);
  emitEvent('stats', getDashboardStats());
  return { pendingQuestion: updated, knowledge: learned };
}

export function dismissPendingQuestion(id) {
  db.run("UPDATE pending_questions SET status = 'dismissed' WHERE id = ?", [Number(id)]);
  persistDbNow();
  emitEvent('stats', getDashboardStats());
}
