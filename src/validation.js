import cron from 'node-cron';
import { config } from './config.js';
import { normalizeMediaFields } from './media.js';

/**
 * تحويل رقم هاتف إلى أرقام فقط مع كود الدولة (مثال: 01012345678 -> 201012345678)
 */
export function normalizePhoneDigits(raw, defaultCountryCode = config.defaultCountryCode) {
  let digits = String(raw || '').replace(/\D/g, '');
  if (!digits) {
    throw new Error('رقم الهاتف غير صالح.');
  }
  if (digits.startsWith('00')) {
    digits = digits.slice(2);
  }
  if (digits.startsWith('0')) {
    digits = `${defaultCountryCode}${digits.slice(1)}`;
  } else if (digits.length === 10 && defaultCountryCode === '20' && /^1[0125]/.test(digits)) {
    digits = `20${digits}`;
  }
  if (digits.length < 8 || digits.length > 16) {
    throw new Error('طول رقم الهاتف غير صحيح (اكتبه بكود الدولة أو بصيغة محلية مثل 01012345678).');
  }
  return digits;
}

/**
 * تحويل رقم هاتف أو JID إلى صيغة واتساب صالحة
 * يدعم الأرقام المصرية المحلية مثل 01012345678 أو الدولية مثل +201012345678 أو الجروبات @g.us
 */
export function normalizeTargetJid(raw, defaultCountryCode = config.defaultCountryCode) {
  const value = String(raw || '').trim();
  if (!value) {
    throw new Error('من فضلك أدخل رقم الهاتف أو اختر محادثة/جروب.');
  }

  // إذا كان JID جاهزًا بالفعل
  if (value.includes('@')) {
    const lower = value.toLowerCase();
    if (lower.endsWith('@g.us') || lower.endsWith('@s.whatsapp.net') || lower.endsWith('@lid')) {
      return value;
    }
    throw new Error('صيغة معرف المحادثة (JID) غير مدعومة.');
  }

  const digits = normalizePhoneDigits(value, defaultCountryCode);
  return `${digits}@s.whatsapp.net`;
}

export function formatTargetDisplay(jid, name = '') {
  if (name && name.trim()) return name.trim();
  const value = String(jid || '');
  if (value.endsWith('@g.us')) return `جروب (${value.split('@')[0].slice(-6)})`;
  if (value.endsWith('@s.whatsapp.net')) return `+${value.split('@')[0]}`;
  if (value.endsWith('@lid')) return `مستخدم (${value.split('@')[0].slice(-6)})`;
  return value;
}

export function isValidTimezone(tz) {
  if (!tz || typeof tz !== 'string') return false;
  try {
    Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function parseTimeOfDay(timeStr) {
  const m = String(timeStr || '').trim().match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
  if (!m) return null;
  return { hour: Number(m[1]), minute: Number(m[2]) };
}

/**
 * تحويل موعد محلي (YYYY-MM-DDTHH:mm) في منطقة زمنية معينة إلى Date (UTC)
 */
export function zonedDateTimeToUtc(localStr, timezone = config.timezone) {
  const raw = String(localStr || '').trim();
  if (!raw) return null;

  // إذا كان يحتوي بالفعل على Z أو offset زمني
  if (/[zZ]$/.test(raw) || /[+-]\d{2}:\d{2}$/.test(raw)) {
    const d = new Date(raw);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return null;

  const [, year, month, day, hour, minute, second = '0'] = m;
  const targetAsUtc = Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second),
  );

  const tz = isValidTimezone(timezone) ? timezone : 'UTC';
  const offset1 = getTimezoneOffsetMs(new Date(targetAsUtc), tz);
  const candidate = new Date(targetAsUtc - offset1);
  // إعادة حساب الإزاحة للتأكد من الدقة عند حدود التوقيت الصيفي
  const offset2 = getTimezoneOffsetMs(candidate, tz);
  return new Date(targetAsUtc - offset2);
}

export function getTimezoneOffsetMs(date, timezone) {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const parts = Object.fromEntries(dtf.formatToParts(date).map((p) => [p.type, p.value]));
  const hour = parts.hour === '24' ? 0 : Number(parts.hour);
  const asUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    hour,
    Number(parts.minute),
    Number(parts.second),
  );
  return asUtc - date.getTime();
}

export function getLocalDayKey(date = new Date(), timezone = config.timezone) {
  const tz = isValidTimezone(timezone) ? timezone : 'UTC';
  const dtf = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return dtf.format(date); // YYYY-MM-DD
}

/**
 * بناء تعبير cron للجدولة اليومية أو الأسبوعية أو الشهرية أو المخصصة
 */
export function buildCronExpression(input) {
  const type = input.schedule_type;
  if (type === 'once') return null;

  if (type === 'cron') {
    const expr = String(input.cron_expression || '').trim();
    if (!cron.validate(expr)) {
      throw new Error('تعبير الجدولة (Cron) غير صحيح. مثال صحيح: 0 9 * * *');
    }
    return expr;
  }

  const time = parseTimeOfDay(input.time_of_day);
  if (!time) {
    throw new Error('من فضلك أدخل وقتًا صحيحًا بصيغة HH:MM (مثال: 09:30).');
  }

  if (type === 'daily') {
    return `${time.minute} ${time.hour} * * *`;
  }

  if (type === 'weekly') {
    let days = input.days_of_week;
    if (typeof days === 'string') {
      days = days.split(',').map((s) => s.trim()).filter(Boolean).map(Number);
    }
    if (!Array.isArray(days) || days.length === 0) {
      throw new Error('اختر يومًا واحدًا على الأقل للتكرار الأسبوعي.');
    }
    const cleanDays = [...new Set(days.map((d) => Number(d)).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort();
    if (cleanDays.length === 0) {
      throw new Error('أيام الأسبوع غير صحيحة (0=الأحد إلى 6=السبت).');
    }
    return `${time.minute} ${time.hour} * * ${cleanDays.join(',')}`;
  }

  if (type === 'monthly') {
    const dom = Number(input.day_of_month);
    if (!Number.isInteger(dom) || dom < 1 || dom > 31) {
      throw new Error('يوم الشهر لازم يكون بين 1 و 31.');
    }
    return `${time.minute} ${time.hour} ${dom} * *`;
  }

  throw new Error('نوع الجدولة غير مدعوم.');
}

export function computeNextRunIso({ schedule_type, run_at, cron_expression, timezone = config.timezone }) {
  if (schedule_type === 'once') {
    if (!run_at) return null;
    const d = new Date(run_at);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (!cron_expression || !cron.validate(cron_expression)) return null;
  const tz = isValidTimezone(timezone) ? timezone : config.timezone;
  const task = cron.createTask(cron_expression, () => {}, { timezone: tz });
  try {
    const runs = task.getNextRuns(1);
    return runs && runs[0] ? runs[0].toISOString() : null;
  } finally {
    task.destroy();
  }
}

export function validateSchedulePayload(payload, { defaultTimezone = config.timezone, defaultCountryCode = config.defaultCountryCode } = {}) {
  const target_jid = normalizeTargetJid(payload.target_jid || payload.target, defaultCountryCode);
  const target_name = String(payload.target_name || '').trim().slice(0, 120);
  const media = normalizeMediaFields(payload);
  const message = String(payload.message || '').trim();
  if (!message && !media.media_path) {
    throw new Error('اكتب نص الرسالة أو أرفق صورة/فيديو.');
  }
  if (message.length > 4096) throw new Error('نص الرسالة طويل جدًا (الحد الأقصى 4096 حرف).');

  const schedule_type = String(payload.schedule_type || 'once').trim();
  if (!['once', 'daily', 'weekly', 'monthly', 'cron'].includes(schedule_type)) {
    throw new Error('نوع الجدولة غير صحيح.');
  }

  const timezone = isValidTimezone(payload.timezone) ? payload.timezone : defaultTimezone;
  const title = String(payload.title || '').trim().slice(0, 120);
  const is_active = payload.is_active === undefined ? 1 : payload.is_active ? 1 : 0;

  let run_at = null;
  let cron_expression = null;
  let days_of_week = null;
  let time_of_day = null;
  let day_of_month = null;

  if (schedule_type === 'once') {
    const dt = zonedDateTimeToUtc(payload.run_at, timezone);
    if (!dt) throw new Error('من فضلك اختر تاريخًا ووقتًا صحيحين للإرسال.');
    if (dt.getTime() < Date.now() - 60_000 && !payload.allowPast) {
      throw new Error('الموعد المختار في الماضي، اختر وقتًا في المستقبل.');
    }
    run_at = dt.toISOString();
  } else {
    cron_expression = buildCronExpression(payload);
    if (payload.time_of_day) time_of_day = String(payload.time_of_day).trim();
    if (schedule_type === 'weekly') {
      const rawDays = typeof payload.days_of_week === 'string'
        ? payload.days_of_week.split(',').map((s) => s.trim()).filter(Boolean).map(Number)
        : Array.isArray(payload.days_of_week) ? payload.days_of_week.map(Number) : [];
      days_of_week = [...new Set(rawDays.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort().join(',');
    }
    if (schedule_type === 'monthly') {
      day_of_month = Number(payload.day_of_month);
    }
  }

  const next_run_at = is_active
    ? computeNextRunIso({ schedule_type, run_at, cron_expression, timezone })
    : null;

  return {
    title,
    target_jid,
    target_name,
    message,
    ...media,
    schedule_type,
    run_at,
    cron_expression,
    time_of_day,
    days_of_week,
    day_of_month,
    timezone,
    is_active,
    next_run_at,
  };
}

export function validateQuickReplyPayload(payload) {
  const trigger_text = String(payload.trigger_text || '').trim();
  const media = normalizeMediaFields(payload);
  const reply_text = String(payload.reply_text || '').trim();
  if (!trigger_text) throw new Error('الكلمة المفتاحية مطلوبة.');
  if (!reply_text && !media.media_path) {
    throw new Error('اكتب نص الرد السريع أو أرفق صورة/فيديو.');
  }
  if (trigger_text.length > 300) throw new Error('الكلمة المفتاحية طويلة جدًا.');
  if (reply_text.length > 4096) throw new Error('نص الرد طويل جدًا.');

  const match_type = String(payload.match_type || 'contains').trim();
  if (!['exact', 'contains', 'starts_with', 'regex'].includes(match_type)) {
    throw new Error('نوع المطابقة غير صحيح.');
  }

  if (match_type === 'regex') {
    try {
      new RegExp(trigger_text, 'i');
    } catch {
      throw new Error('تعبير Regex غير صحيح.');
    }
  }

  const scope = String(payload.scope || 'private').trim();
  if (!['private', 'group', 'both'].includes(scope)) {
    throw new Error('نطاق الرد غير صحيح.');
  }

  const cooldown_seconds = Math.max(0, Math.min(86400, Number.parseInt(payload.cooldown_seconds ?? 30, 10) || 0));
  const priority = Math.max(0, Math.min(1000, Number.parseInt(payload.priority ?? 10, 10) || 0));
  const is_active = payload.is_active === undefined ? 1 : payload.is_active ? 1 : 0;

  return {
    trigger_text,
    match_type,
    reply_text,
    ...media,
    scope,
    cooldown_seconds,
    priority,
    is_active,
  };
}
