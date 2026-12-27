import {
  getAllSettings,
  listQuickReplies,
  getContact,
  touchContactSeen,
  markContactWelcomed,
  markContactAutoReplied,
  getCooldownTimestamp,
  setCooldownTimestamp,
  incrementQuickReplyHit,
  getAiHistory,
  appendAiHistory,
} from './db.js';
import { getLocalDayKey } from './validation.js';
import { isAiConfigured, safeGenerateAiReplyDetailed, isAiSkipResponse } from './aiService.js';

function scopeAllows(scope, isGroup) {
  if (scope === 'both') return true;
  if (scope === 'group') return isGroup;
  return !isGroup; // default 'private'
}

function normalizeArabicText(text) {
  return String(text || '')
    .trim()
    .toLowerCase()
    // توحيد الهمزات والتاء المربوطة لتحسين دقة مطابقة الكلمات العربية
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/[\u064B-\u0652]/g, '') // إزالة التشكيل
    .replace(/\s+/g, ' ');
}

export function matchPersonalRequestKeyword(text, keywords = []) {
  const normalized = normalizeArabicText(text);
  if (!normalized || !Array.isArray(keywords) || keywords.length === 0) return null;
  for (const rawKw of keywords) {
    const kw = normalizeArabicText(rawKw);
    if (!kw) continue;
    if (normalized.includes(kw)) return rawKw;
  }
  return null;
}

export function matchQuickReplyRule(text, rules, { isGroup = false } = {}) {
  const raw = String(text || '').trim();
  const normalized = normalizeArabicText(raw);
  if (!raw) return null;

  for (const rule of rules) {
    if (!rule.is_active) continue;
    if (!scopeAllows(rule.scope || 'private', isGroup)) continue;

    const triggers = String(rule.trigger_text || '')
      .split(/[,،|]/)
      .map((t) => t.trim())
      .filter(Boolean);

    for (const trig of triggers) {
      const normTrig = normalizeArabicText(trig);
      if (!normTrig) continue;
      // السماح بمطابقة الكلمات العربية مع أو بدون "ال" التعريف (مثل: الدليفري ↔ دليفري، السعر ↔ سعر)
      const candidates = [normTrig];
      if (normTrig.startsWith('ال') && normTrig.length >= 5) {
        candidates.push(normTrig.slice(2));
      }
      if (rule.match_type === 'exact') {
        const normExact = normalized.startsWith('ال') && normalized.length >= 5 ? normalized.slice(2) : normalized;
        if (candidates.includes(normalized) || candidates.includes(normExact)) return rule;
      } else if (rule.match_type === 'starts_with') {
        if (candidates.some((c) => normalized.startsWith(c))) return rule;
      } else if (rule.match_type === 'regex') {
        try {
          if (new RegExp(trig, 'i').test(raw)) return rule;
        } catch {
          // تجاهل Regex غير صالح
        }
      } else {
        // contains
        if (candidates.some((c) => normalized.includes(c))) return rule;
      }
    }
  }
  return null;
}

function shouldSendWelcome(contact, settings, nowMs) {
  const hasContent = Boolean(settings.welcome_message?.trim() || settings.welcome_media_path?.trim());
  if (!settings.welcome_enabled || !hasContent) return false;
  if (settings.welcome_mode === 'first_time') {
    return !contact?.last_welcome_at;
  }
  if (settings.welcome_mode === 'daily') {
    const todayKey = getLocalDayKey(new Date(nowMs), settings.timezone);
    return contact?.last_welcome_day !== todayKey;
  }
  // cooldown
  const cooldownMs = Math.max(1, Number(settings.welcome_cooldown_hours || 24)) * 3600_000;
  const last = contact?.last_welcome_at ? new Date(contact.last_welcome_at).getTime() : 0;
  return nowMs - last >= cooldownMs;
}

function buildMediaObject(path, type, name, mime) {
  if (!path) return null;
  return { path, type: type || 'image', name: name || path, mime: mime || '' };
}

function applyTemplateVars(template, { senderName = '', isGroup = false }) {
  return String(template || '')
    .replaceAll('{الاسم}', senderName || (isGroup ? 'الجميع' : 'صديقي'))
    .replaceAll('{name}', senderName || (isGroup ? 'there' : 'friend'));
}

/**
 * محرك معالجة الرسائل الواردة:
 * - يتحقق من الإيقاف المؤقت والقائمة المستثناة وتجاهل الجروبات وتخطي الطلبات/الأوامر الشخصية
 * - يدعم mode: 'all' | 'non_ai_only' | 'ai_only'
 */
export async function processIncomingMessage({
  chatJid,
  senderName = '',
  text = '',
  isGroup = false,
  dryRun = false,
  mode = 'all',
  skipQuickReplyCheck = false,
}) {
  const settings = getAllSettings();
  const actions = [];
  const nowMs = Date.now();

  if (!text || !String(text).trim()) return { actions, reason: 'empty' };
  if (settings.bot_paused && !dryRun) return { actions, reason: 'paused' };

  const ignored = Array.isArray(settings.ignored_jids) ? settings.ignored_jids : [];
  if (ignored.includes(chatJid)) return { actions, reason: 'ignored_chat' };

  if (isGroup && settings.ignore_groups_for_auto_reply && !dryRun) {
    // لا يتم الرد في الجروبات إلا إذا سمح المستخدم صراحة بإلغاء هذا الخيار
    return { actions, reason: 'groups_disabled' };
  }

  // فلتر ذكي لتخطي الطلبات/الأوامر الشخصية الموجهة لصاحب الرقم نفسه
  if (settings.skip_personal_requests) {
    const matchedSkip = matchPersonalRequestKeyword(text, settings.skip_keywords);
    if (matchedSkip) {
      return { actions, reason: 'personal_request', matchedSkipKeyword: matchedSkip };
    }
  }

  const contact = dryRun ? null : getContact(chatJid);
  if (!dryRun && mode !== 'ai_only') {
    touchContactSeen(chatJid, { isGroup, name: senderName });
  }

  // التحقق من فترة التهدئة العامة للمحادثة لمنع الإزعاج
  if (!dryRun && mode !== 'ai_only') {
    const globalCooldownMs = Math.max(0, Number(settings.global_cooldown_seconds || 0)) * 1000;
    const lastGlobal = contact?.last_auto_reply_at ? new Date(contact.last_auto_reply_at).getTime() : 0;
    if (globalCooldownMs > 0 && nowMs - lastGlobal < globalCooldownMs) {
      return { actions, reason: 'global_cooldown' };
    }
  }

  // 1) مطابقة الردود السريعة بالكلمات المفتاحية
  let matchedRule = null;
  if (settings.quick_replies_enabled && !skipQuickReplyCheck) {
    const rules = listQuickReplies();
    matchedRule = matchQuickReplyRule(text, rules, { isGroup });
    if (matchedRule && mode !== 'ai_only') {
      const ruleCooldownMs = Math.max(0, Number(matchedRule.cooldown_seconds || 0)) * 1000;
      const lastRuleTs = dryRun ? 0 : getCooldownTimestamp(chatJid, `qr:${matchedRule.id}`);
      if (dryRun || ruleCooldownMs === 0 || nowMs - lastRuleTs >= ruleCooldownMs) {
        const replyText = applyTemplateVars(matchedRule.reply_text, { senderName, isGroup });
        const media = buildMediaObject(
          matchedRule.media_path,
          matchedRule.media_type,
          matchedRule.media_name,
          matchedRule.media_mime,
        );
        actions.push({
          source: 'quick_reply',
          ruleId: matchedRule.id,
          trigger: matchedRule.trigger_text,
          text: replyText,
          media,
        });
        if (!dryRun) {
          incrementQuickReplyHit(matchedRule.id);
          setCooldownTimestamp(chatJid, `qr:${matchedRule.id}`);
        }
      }
    }
  }

  // 2) الرد الترحيبي (يُضاف أولًا إذا لم يسبق الترحيب به)
  if (mode !== 'ai_only') {
    const welcomeAllowedScope = scopeAllows(settings.welcome_scope || 'private', isGroup);
    if (welcomeAllowedScope && (dryRun ? settings.welcome_enabled : shouldSendWelcome(contact, settings, nowMs))) {
      const shouldAddInDryRun = dryRun && settings.welcome_enabled && !matchedRule;
      if (!dryRun || shouldAddInDryRun) {
        const welcomeText = applyTemplateVars(settings.welcome_message, { senderName, isGroup });
        const welcomeMedia = buildMediaObject(
          settings.welcome_media_path,
          settings.welcome_media_type,
          settings.welcome_media_name,
          settings.welcome_media_mime,
        );
        if (welcomeText.trim() || welcomeMedia) {
          actions.unshift({
            source: 'welcome',
            text: welcomeText,
            media: welcomeMedia,
          });
          if (!dryRun) {
            markContactWelcomed(chatJid, getLocalDayKey(new Date(nowMs), settings.timezone));
          }
        }
      }
    }
  }

  // 3) الرد الذكي بالذكاء الاصطناعي (اختياري)
  let aiSkippedPersonal = false;
  const aiAllowedScope = scopeAllows(settings.ai_scope || 'private', isGroup);
  const canTryAi =
    mode !== 'non_ai_only' &&
    isAiConfigured(settings) &&
    aiAllowedScope &&
    (!settings.ai_fallback_only || !matchedRule);

  if (canTryAi) {
    const aiCooldownMs = Math.max(0, Number(settings.ai_cooldown_seconds || 0)) * 1000;
    const lastAiTs = dryRun ? 0 : getCooldownTimestamp(chatJid, 'ai');
    if (dryRun || aiCooldownMs === 0 || nowMs - lastAiTs >= aiCooldownMs) {
      const history = dryRun ? [] : getAiHistory(chatJid, settings.ai_max_history);
      const aiRes = await safeGenerateAiReplyDetailed({
        userMessage: text,
        history,
        settings,
        force: false,
      });
      const aiText = aiRes?.text || null;
      if (aiText && settings.skip_personal_requests && isAiSkipResponse(aiText)) {
        aiSkippedPersonal = true;
      } else if (aiText) {
        actions.push({
          source: 'ai',
          provider: aiRes.provider,
          model: aiRes.model,
          text: aiText,
        });
        if (!dryRun) {
          appendAiHistory(chatJid, 'user', text);
          appendAiHistory(chatJid, 'assistant', aiText);
          setCooldownTimestamp(chatJid, 'ai');
        }
      }
    }
  }

  if (actions.length > 0 && !dryRun) {
    markContactAutoReplied(chatJid);
  }

  return {
    actions,
    matchedQuickReply: Boolean(matchedRule),
    reason: actions.length ? 'matched' : aiSkippedPersonal ? 'ai_skipped_personal' : 'no_match',
  };
}
