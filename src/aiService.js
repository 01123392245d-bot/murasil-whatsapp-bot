import { getAllSettings } from './db.js';
import { recordActivity } from './logger.js';

export const AI_SKIP_TOKEN = '[SKIP]';

export const VALID_AI_PROVIDERS = ['groq', 'openrouter', 'gemini', 'openai'];

export const AI_PROVIDER_LABELS = {
  groq: 'Groq',
  openrouter: 'OpenRouter',
  gemini: 'Gemini',
  openai: 'OpenAI / مخصص',
};

const GROQ_BASE_URL = 'https://api.groq.com/openai/v1';
const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';

// تتبع مؤقت للمزودين اللي خلصت كوتتهم أو حصل فيهم خطأ عشان ما نضيعش وقت في كل رسالة
const providerCooldowns = new Map();

const PERSONAL_REQUEST_GUARD = [
  'قاعدة أمان إلزامية: لو رسالة الشخص فيها طلب أو أمر مباشر أو تكليف شخصي لصاحب الرقم نفسه (مثل: هات معاك حاجة، اشتري، ابعتلي أو حولي فلوس، اتصل بيا أو كلمني، تعالى، قابلني، خلّص شغل، موضوع شخصي/عائلي/حساس/طارئ، أو أي رسالة مينفعش يرد عليها غير صاحب الرقم بنفسه)،',
  `اكتب الكلمة التالية فقط حرفيًا وبدون أي حرف أو علامة أخرى: ${AI_SKIP_TOKEN}`,
].join(' ');

export function isAiSkipResponse(text) {
  const cleaned = String(text || '').trim();
  return cleaned === AI_SKIP_TOKEN || cleaned.toUpperCase().includes(AI_SKIP_TOKEN);
}

export function normalizeFallbackOrder(order) {
  const list = Array.isArray(order)
    ? order
    : String(order || '')
        .split(/[,،\s]+/)
        .filter(Boolean);
  const seen = new Set();
  const result = [];
  for (const item of list) {
    const clean = String(item || '').trim().toLowerCase();
    if (VALID_AI_PROVIDERS.includes(clean) && !seen.has(clean)) {
      seen.add(clean);
      result.push(clean);
    }
  }
  for (const def of ['groq', 'openrouter', 'gemini']) {
    if (!seen.has(def)) {
      seen.add(def);
      result.push(def);
    }
  }
  return result;
}

function getProviderKey(provider, settings) {
  if (provider === 'groq') return String(settings.groq_api_key || '').trim();
  if (provider === 'openrouter') return String(settings.openrouter_api_key || '').trim();
  if (provider === 'openai') return String(settings.openai_api_key || '').trim();
  return String(settings.gemini_api_key || '').trim();
}

export function getCandidateAiProviders(settings = getAllSettings(), forceProvider = null) {
  if (forceProvider && VALID_AI_PROVIDERS.includes(forceProvider)) {
    return [forceProvider];
  }
  const mode = String(settings.ai_provider || 'auto').toLowerCase();
  if (VALID_AI_PROVIDERS.includes(mode)) {
    return [mode];
  }
  const order = normalizeFallbackOrder(settings.ai_fallback_order);
  if (!order.includes('openai') && getProviderKey('openai', settings)) {
    order.push('openai');
  }
  return order.filter((p) => Boolean(getProviderKey(p, settings)));
}

export function getConfiguredAiProviders(settings = getAllSettings()) {
  const mode = String(settings.ai_provider || 'auto').toLowerCase();
  if (VALID_AI_PROVIDERS.includes(mode)) {
    return getProviderKey(mode, settings) ? [mode] : [];
  }
  return getCandidateAiProviders(settings);
}

export function isAiConfigured(settings = getAllSettings()) {
  if (!settings.ai_enabled) return false;
  return getConfiguredAiProviders(settings).length > 0;
}

export function resetAiProviderCooldowns(provider = null) {
  if (provider) {
    providerCooldowns.delete(provider);
    return;
  }
  providerCooldowns.clear();
}

export function getAiProviderCooldowns() {
  const now = Date.now();
  const out = {};
  for (const [provider, info] of providerCooldowns.entries()) {
    if (info.until <= now) {
      providerCooldowns.delete(provider);
      continue;
    }
    out[provider] = {
      until: new Date(info.until).toISOString(),
      remainingSeconds: Math.ceil((info.until - now) / 1000),
      reason: info.reason,
    };
  }
  return out;
}

function setCooldown(provider, status, errText, retryAfterHeader) {
  const msg = String(errText || '').toLowerCase();
  let durationMs = 60_000;
  let reason = status ? `HTTP ${status}` : 'error';

  const retrySec = Number.parseFloat(String(retryAfterHeader || ''));
  if (Number.isFinite(retrySec) && retrySec > 0 && retrySec <= 86_400) {
    durationMs = Math.ceil(retrySec * 1000);
    reason = `حد مؤقت (${Math.ceil(retrySec)} ث)`;
  } else if (status === 429 || /rate[_\s-]?limit|resource_exhausted|quota|insufficient_quota|limit reached/.test(msg)) {
    const isDailyOrQuota = /daily|per day|rpd|quota|insufficient_quota|billing|credit|exceeded your current/.test(msg);
    durationMs = isDailyOrQuota ? 30 * 60_000 : 90_000;
    reason = isDailyOrQuota ? 'انتهت الكوتا مؤقتًا' : 'حد الطلبات في الدقيقة (429)';
  } else if (status === 401 || status === 403) {
    durationMs = 5 * 60_000;
    reason = 'مفتاح API غير صالح أو مرفوض';
  } else if (status === 404) {
    durationMs = 5 * 60_000;
    reason = 'اسم الموديل غير متاح';
  } else if (status >= 500) {
    durationMs = 60_000;
    reason = `عطل مؤقت في المزود (HTTP ${status})`;
  } else {
    durationMs = 45_000;
    reason = 'تعذر الاتصال بالمزود';
  }

  providerCooldowns.set(provider, { until: Date.now() + durationMs, reason });
}

function buildSystemPrompt(settings, force) {
  const basePrompt = String(settings.ai_system_prompt || '').trim();
  const shouldGuard = !force && Boolean(settings.skip_personal_requests);
  return shouldGuard ? [basePrompt, PERSONAL_REQUEST_GUARD].filter(Boolean).join('\n\n') : basePrompt;
}

async function callGemini({ userMessage, history, settings, systemPrompt }) {
  const apiKey = getProviderKey('gemini', settings);
  if (!apiKey) {
    const err = new Error('مفتاح Gemini API غير مُضاف في الإعدادات.');
    err.status = 401;
    throw err;
  }
  const model = String(settings.gemini_model || 'gemini-3.5-flash-lite').trim() || 'gemini-3.5-flash-lite';
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const contents = [
    ...history.map((h) => ({
      role: h.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: String(h.content || '') }],
    })),
    { role: 'user', parts: [{ text: String(userMessage || '') }] },
  ];

  const body = {
    contents,
    generationConfig: {
      temperature: 0.6,
      maxOutputTokens: 800,
    },
  };
  if (systemPrompt) {
    body.systemInstruction = { parts: [{ text: systemPrompt }] };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      const err = new Error(`Gemini HTTP ${res.status}: ${errText.slice(0, 180)}`);
      err.status = res.status;
      err.rawBody = errText;
      err.retryAfter = res.headers?.get?.('retry-after') || '';
      throw err;
    }
    const data = await res.json();
    const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('').trim();
    if (!text) {
      const err = new Error('Gemini رجّع رد فارغ.');
      err.status = 502;
      throw err;
    }
    return { text, provider: 'gemini', model };
  } finally {
    clearTimeout(timeout);
  }
}

async function callOpenAiCompatible({ provider, userMessage, history, settings, systemPrompt }) {
  const apiKey = getProviderKey(provider, settings);
  const label = AI_PROVIDER_LABELS[provider] || provider;
  if (!apiKey) {
    const err = new Error(`مفتاح ${label} API غير مُضاف في الإعدادات.`);
    err.status = 401;
    throw err;
  }

  let baseUrl;
  let model;
  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${apiKey}`,
  };

  if (provider === 'groq') {
    baseUrl = GROQ_BASE_URL;
    model = String(settings.groq_model || 'openai/gpt-oss-120b').trim() || 'openai/gpt-oss-120b';
  } else if (provider === 'openrouter') {
    baseUrl = OPENROUTER_BASE_URL;
    model = String(settings.openrouter_model || 'openrouter/free').trim() || 'openrouter/free';
    headers['X-Title'] = 'Murasil WhatsApp Bot';
  } else {
    baseUrl = String(settings.openai_base_url || 'https://api.openai.com/v1').replace(/\/+$/, '');
    model = String(settings.openai_model || 'gpt-4o-mini').trim() || 'gpt-4o-mini';
  }

  const messages = [];
  if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });
  for (const h of history) {
    messages.push({
      role: h.role === 'assistant' ? 'assistant' : 'user',
      content: String(h.content || ''),
    });
  }
  messages.push({ role: 'user', content: String(userMessage || '') });

  const payload = {
    model,
    messages,
    temperature: 0.6,
    max_tokens: 800,
  };
  // موديلات gpt-oss على Groq تدعم reasoning_effort لتسريع الرد ومنع استهلاك كل التوكنز في التفكير الداخلي
  if (provider === 'groq' && /^openai\/gpt-oss-/i.test(model)) {
    payload.reasoning_effort = 'low';
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      const err = new Error(`${label} HTTP ${res.status}: ${errText.slice(0, 180)}`);
      err.status = res.status;
      err.rawBody = errText;
      err.retryAfter = res.headers?.get?.('retry-after') || '';
      throw err;
    }
    const data = await res.json();
    const text = data?.choices?.[0]?.message?.content?.trim();
    if (!text) {
      const err = new Error(`${label} رجّع رد فارغ.`);
      err.status = 502;
      throw err;
    }
    return { text, provider, model };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * استدعاء سلسلة مزودي الذكاء الاصطناعي بالترتيب (افتراضيًا: Groq -> OpenRouter -> Gemini)
 * مع تخطي مؤقت للمزود الذي انتهت كوتته أو فشل، ويرجع تفاصيل المزود الذي نجح.
 */
export async function generateAiReplyDetailed({
  userMessage,
  history = [],
  settings = getAllSettings(),
  force = false,
  forceProvider = null,
}) {
  if (!force && !settings.ai_enabled) return null;

  const candidates = getCandidateAiProviders(settings, forceProvider);
  if (!candidates.length) {
    throw new Error('مفيش أي مفتاح API مُضاف (Groq أو OpenRouter أو Gemini). ضيف مفتاح واحد على الأقل في الإعدادات.');
  }

  const systemPrompt = buildSystemPrompt(settings, force);
  const now = Date.now();
  const activeCandidates = forceProvider
    ? candidates
    : candidates.filter((p) => {
        const cd = providerCooldowns.get(p);
        return !cd || cd.until <= now;
      });

  // لو كل المزودين في فترة انتظار مؤقتة، نجربهم كلهم بالترتيب كمحاولة أخيرة بدل ما نسكت
  const runList = activeCandidates.length ? activeCandidates : candidates;
  const skippedByCooldown = candidates.filter((p) => !runList.includes(p));
  const attempts = skippedByCooldown.map((p) => ({
    provider: p,
    status: 'cooldown',
    error: providerCooldowns.get(p)?.reason || 'في فترة انتظار مؤقتة',
  }));

  let lastError = null;
  for (let i = 0; i < runList.length; i++) {
    const provider = runList[i];
    try {
      const res =
        provider === 'gemini'
          ? await callGemini({ userMessage, history, settings, systemPrompt })
          : await callOpenAiCompatible({ provider, userMessage, history, settings, systemPrompt });

      // لو المزود نجح، نشيل أي cooldown قديم له
      providerCooldowns.delete(provider);
      attempts.push({ provider, model: res.model, status: 'ok' });

      if (attempts.some((a) => a.status !== 'ok')) {
        const label = AI_PROVIDER_LABELS[provider] || provider;
        recordActivity('info', 'ai', `تم التحويل التلقائي والرد بنجاح عبر ${label} (${res.model})`);
      }
      return { ...res, attempts };
    } catch (err) {
      lastError = err;
      setCooldown(provider, err.status || 0, err.rawBody || err.message, err.retryAfter);
      attempts.push({
        provider,
        status: 'error',
        error: err.message,
      });
      const next = runList[i + 1];
      if (next) {
        const curLabel = AI_PROVIDER_LABELS[provider] || provider;
        const nextLabel = AI_PROVIDER_LABELS[next] || next;
        recordActivity('warn', 'ai', `تعذر الرد عبر ${curLabel} (${err.message.slice(0, 100)}) — جاري التحويل تلقائيًا إلى ${nextLabel}`);
      }
    }
  }

  const summary = attempts.map((a) => `${AI_PROVIDER_LABELS[a.provider] || a.provider}: ${a.error}`).join(' | ');
  throw new Error(summary || lastError?.message || 'فشل كل مزودي الذكاء الاصطناعي.');
}

export async function generateAiReply(args) {
  const res = await generateAiReplyDetailed(args);
  return res?.text || null;
}

export async function safeGenerateAiReplyDetailed(args) {
  try {
    return await generateAiReplyDetailed(args);
  } catch (err) {
    recordActivity('warn', 'ai', `تعذر توليد رد ذكي من جميع المزودين: ${err.message}`);
    return null;
  }
}

export async function safeGenerateAiReply(args) {
  const res = await safeGenerateAiReplyDetailed(args);
  return res?.text || null;
}
