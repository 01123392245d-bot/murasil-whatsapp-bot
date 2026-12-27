import {
  getAllSettings,
  setSettings,
  listScheduledMessages,
  createScheduledMessage,
  deleteScheduledMessage,
  listQuickReplies,
  createQuickReply,
  deleteQuickReply,
  listContacts,
} from './db.js';
import { validateSchedulePayload, validateQuickReplyPayload } from './validation.js';
import { isAiConfigured, getConfiguredAiProviders, AI_PROVIDER_LABELS } from './aiService.js';

function formatLocalDateTime(iso, timezone) {
  if (!iso) return '—';
  try {
    return new Intl.DateTimeFormat('ar-EG', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

/**
 * تحليل صيغة نسبية بسيطة مثل: "بعد 10 د" أو "بعد 2 س" أو "بعد 1 ي"
 */
function parseRelativeTime(input) {
  const s = String(input || '').trim();
  const m = s.match(/^(?:بعد\s+)?(\d+)\s*(د|دقيقة|دقائق|دقايق|س|ساعة|ساعات|ي|يوم|ايام|أيام|m|min|h|hr|d)$/i);
  if (!m) return null;
  const amount = Number(m[1]);
  const unit = m[2].toLowerCase();
  if (!Number.isFinite(amount) || amount <= 0) return null;
  let ms = 0;
  if (['د', 'دقيقة', 'دقائق', 'دقايق', 'm', 'min'].includes(unit)) ms = amount * 60_000;
  else if (['س', 'ساعة', 'ساعات', 'h', 'hr'].includes(unit)) ms = amount * 3600_000;
  else ms = amount * 86400_000;
  return new Date(Date.now() + ms).toISOString();
}

export async function handleSelfChatCommand(rawText, { scheduler } = {}) {
  const text = String(rawText || '').trim();
  if (!text.startsWith('!') && !text.startsWith('/')) return null;

  const settings = getAllSettings();
  if (!settings.commands_enabled) return null;

  const body = text.slice(1).trim();
  const firstSpace = body.search(/\s/);
  const cmd = (firstSpace === -1 ? body : body.slice(0, firstSpace)).toLowerCase();
  const argsText = firstSpace === -1 ? '' : body.slice(firstSpace + 1).trim();

  try {
    if (['مساعدة', 'مساعده', 'اوامر', 'أوامر', 'help'].includes(cmd)) {
      return [
        '🤖 *أوامر التحكم في البوت (من محادثة نفسك):*',
        '',
        '• `!حالة` — عرض حالة البوت والإحصائيات',
        '• `!مجدول` — عرض الرسائل المجدولة القادمة',
        '• `!جدولة الرقم | الوقت | الرسالة`',
        '  مثال: `!جدولة 01012345678 | بعد 30 د | صباح الخير`',
        '  أو: `!جدولة 01012345678 | 2026-12-28 09:00 | رسالة`',
        '  أو يوميًا: `!جدولة يومي | 01012345678 | 09:00 | تذكير`',
        '• `!حذف_مجدول رقم_المهمة` — حذف جدولة',
        '• `!ردود` — عرض الردود السريعة',
        '• `!اضف_رد الكلمة | نص الرد` — إضافة رد سريع',
        '• `!حذف_رد رقم_الرد` — حذف رد سريع',
        '• `!جروبات` — عرض الجروبات ومعرفاتها (JID)',
        '• `!ايقاف` / `!تشغيل` — إيقاف أو تشغيل الرد التلقائي',
        '• `!ترحيب تشغيل` أو `!ترحيب ايقاف`',
        '• `!ذكاء تشغيل` أو `!ذكاء ايقاف`',
      ].join('\n');
    }

    if (['حالة', 'حاله', 'status'].includes(cmd)) {
      const pending = listScheduledMessages().filter((s) => s.is_active && s.status === 'pending').length;
      const activeReplies = listQuickReplies().filter((r) => r.is_active).length;
      const chain = getConfiguredAiProviders(settings).map((p) => AI_PROVIDER_LABELS[p] || p).join(' → ');
      return [
        '📊 *حالة البوت الآن:*',
        `• الرد التلقائي: ${settings.bot_paused ? '⏸ متوقف مؤقتًا' : '✅ شغال'}`,
        `• رسائل مجدولة قادمة: ${pending}`,
        `• ردود سريعة مفعلة: ${activeReplies}`,
        `• رسالة الترحيب: ${settings.welcome_enabled ? '✅ مفعلة' : '❌ متوقفة'}`,
        `• الذكاء الاصطناعي: ${isAiConfigured(settings) ? `✅ مفعل (${chain})` : '⚪ غير مفعل'}`,
        `• انتظار ردّك الأول: ${Number(settings.reply_delay_minutes || 0) > 0 ? `${settings.reply_delay_minutes} د` : 'فوري'}`,
        `• تخطي الطلبات الشخصية: ${settings.skip_personal_requests ? '✅ مفعل' : '❌ متوقف'}`,
        `• المنطقة الزمنية: ${settings.timezone}`,
      ].join('\n');
    }

    if (['ايقاف', 'إيقاف', 'وقف', 'pause'].includes(cmd)) {
      setSettings({ bot_paused: true });
      return '⏸ تم إيقاف الردود التلقائية مؤقتًا. (الرسائل المجدولة لسه شغالة، واكتب `!تشغيل` لإعادة التشغيل).';
    }

    if (['تشغيل', 'resume', 'start'].includes(cmd)) {
      setSettings({ bot_paused: false });
      return '✅ تم تشغيل الردود التلقائية مرة تانية.';
    }

    if (['ترحيب', 'welcome'].includes(cmd)) {
      if (['تشغيل', 'on', 'enable'].includes(argsText.toLowerCase())) {
        setSettings({ welcome_enabled: true });
        return '✅ تم تفعيل رسالة الترحيب التلقائية.';
      }
      if (['ايقاف', 'إيقاف', 'off', 'disable'].includes(argsText.toLowerCase())) {
        setSettings({ welcome_enabled: false });
        return '⏸ تم إيقاف رسالة الترحيب التلقائية.';
      }
      return `حالة الترحيب: ${settings.welcome_enabled ? 'مفعل ✅' : 'متوقف ❌'}\nاكتب: \`!ترحيب تشغيل\` أو \`!ترحيب ايقاف\``;
    }

    if (['ذكاء', 'ai'].includes(cmd)) {
      if (['تشغيل', 'on', 'enable'].includes(argsText.toLowerCase())) {
        setSettings({ ai_enabled: true });
        const fresh = getAllSettings();
        const chain = getConfiguredAiProviders(fresh).map((p) => AI_PROVIDER_LABELS[p] || p).join(' → ');
        return isAiConfigured(fresh)
          ? `✅ تم تفعيل الرد الذكي (${chain}).`
          : '⚠️ تم تفعيل الإعداد، لكن لازم تضيف مفتاح API واحد على الأقل (Groq أو OpenRouter أو Gemini) من لوحة التحكم.';
      }
      if (['ايقاف', 'إيقاف', 'off', 'disable'].includes(argsText.toLowerCase())) {
        setSettings({ ai_enabled: false });
        return '⏸ تم إيقاف الرد الذكي.';
      }
      const chain = getConfiguredAiProviders(settings).map((p) => AI_PROVIDER_LABELS[p] || p).join(' → ');
      return `حالة الذكاء الاصطناعي: ${isAiConfigured(settings) ? `مفعل ✅ (${chain})` : 'غير مفعل ⚪'}`;
    }

    if (['مجدول', 'المجدول', 'schedules'].includes(cmd)) {
      const items = listScheduledMessages().filter((s) => s.status !== 'sent').slice(0, 12);
      if (!items.length) return '📭 مفيش رسائل مجدولة حاليًا.';
      const lines = items.map(
        (s) =>
          `#${s.id} [${s.is_active ? 'نشط' : 'موقوف'}] ${s.target_name || s.target_jid}\n   ⏰ ${formatLocalDateTime(s.next_run_at || s.run_at, s.timezone)} (${s.schedule_type})\n   💬 ${s.message.slice(0, 60)}${s.message.length > 60 ? '...' : ''}`,
      );
      return `🗓 *الرسائل المجدولة:*\n\n${lines.join('\n\n')}`;
    }

    if (['جدولة', 'جدوله', 'schedule'].includes(cmd)) {
      const parts = argsText.split('|').map((p) => p.trim());
      if (parts.length < 3) {
        return '⚠️ الصيغة الصحيحة:\n`!جدولة الرقم | الوقت | الرسالة`\nأو يوميًا:\n`!جدولة يومي | الرقم | HH:MM | الرسالة`\nمثال: `!جدولة 01012345678 | بعد 15 د | السلام عليكم`';
      }

      let payload;
      if (['يومي', 'daily'].includes(parts[0].toLowerCase())) {
        if (parts.length < 4) {
          return '⚠️ للجدولة اليومية: `!جدولة يومي | الرقم | 09:00 | الرسالة`';
        }
        payload = {
          target: parts[1],
          schedule_type: 'daily',
          time_of_day: parts[2],
          message: parts.slice(3).join(' | '),
        };
      } else {
        const relativeIso = parseRelativeTime(parts[1]);
        payload = {
          target: parts[0],
          schedule_type: 'once',
          run_at: relativeIso || parts[1],
          message: parts.slice(2).join(' | '),
        };
      }

      const validated = validateSchedulePayload(payload, {
        defaultTimezone: settings.timezone,
        defaultCountryCode: settings.default_country_code,
      });
      const created = createScheduledMessage(validated);
      scheduler?.syncJob(created.id);
      return `✅ تمت الجدولة بنجاح (#${created.id})\n👤 إلى: ${created.target_jid}\n⏰ الموعد القادم: ${formatLocalDateTime(created.next_run_at, created.timezone)}`;
    }

    if (['حذف_مجدول', 'del_sched'].includes(cmd)) {
      const id = Number(argsText);
      if (!Number.isInteger(id) || id <= 0) return '⚠️ اكتب رقم الرسالة المجدولة، مثال: `!حذف_مجدول 3`';
      const ok = deleteScheduledMessage(id);
      if (!ok) return `❌ مش لاقي رسالة مجدولة رقم #${id}`;
      scheduler?.cancelJob(id);
      return `🗑 تم حذف الرسالة المجدولة #${id}`;
    }

    if (['ردود', 'الردود', 'replies'].includes(cmd)) {
      const items = listQuickReplies().slice(0, 20);
      if (!items.length) return '📭 مفيش ردود سريعة حاليًا.';
      const lines = items.map(
        (r) => `#${r.id} [${r.is_active ? 'مفعل' : 'معطل'}] *${r.trigger_text}* (${r.match_type})\n   ↩ ${r.reply_text.slice(0, 60)}${r.reply_text.length > 60 ? '...' : ''}`,
      );
      return `⚡ *الردود السريعة:*\n\n${lines.join('\n\n')}`;
    }

    if (['اضف_رد', 'أضف_رد', 'add_reply'].includes(cmd)) {
      const parts = argsText.split('|').map((p) => p.trim());
      if (parts.length < 2) {
        return '⚠️ الصيغة: `!اضف_رد الكلمة | نص الرد`\nمثال: `!اضف_رد السعر | الأسعار تبدأ من 250 جنيه`';
      }
      const validated = validateQuickReplyPayload({
        trigger_text: parts[0],
        reply_text: parts.slice(1).join(' | '),
        match_type: 'contains',
        scope: 'private',
        is_active: true,
      });
      const created = createQuickReply(validated);
      return `✅ تم إضافة الرد السريع (#${created.id})\n🔑 الكلمة: *${created.trigger_text}*\n💬 الرد: ${created.reply_text}`;
    }

    if (['حذف_رد', 'del_reply'].includes(cmd)) {
      const id = Number(argsText);
      if (!Number.isInteger(id) || id <= 0) return '⚠️ اكتب رقم الرد السريع، مثال: `!حذف_رد 2`';
      const ok = deleteQuickReply(id);
      return ok ? `🗑 تم حذف الرد السريع #${id}` : `❌ مش لاقي رد سريع رقم #${id}`;
    }

    if (['جروبات', 'الجروبات', 'groups'].includes(cmd)) {
      const groups = listContacts().filter((c) => c.is_group).slice(0, 20);
      if (!groups.length) return '📭 مفيش جروبات متزامنة لسه. جرب تحديث الجروبات من لوحة التحكم.';
      const lines = groups.map((g) => `• *${g.name || 'جروب بدون اسم'}*\n  \`${g.jid}\``);
      return `👥 *الجروبات المتاحة:*\n\n${lines.join('\n')}`;
    }

    return `مش فاهم الأمر \`${text}\`. اكتب \`!مساعدة\` لعرض كل الأوامر المتاحة.`;
  } catch (err) {
    return `❌ حصل خطأ: ${err.message}`;
  }
}
