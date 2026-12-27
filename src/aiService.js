import { getAllSettings } from './db.js';
import { recordActivity } from './logger.js';

export const AI_SKIP_TOKEN = '[SKIP]';

const PERSONAL_REQUEST_GUARD = [
  'قاعدة أمان إلزامية: لو رسالة الشخص فيها طلب أو أمر مباشر أو تكليف شخصي لصاحب الرقم نفسه (مثل: هات معاك حاجة، اشتري، ابعتلي أو حولي فلوس، اتصل بيا أو كلمني، تعالى، قابلني، خلّص شغل، موضوع شخصي/عائلي/حساس/طارئ، أو أي رسالة مينفعش يرد عليها غير صاحب الرقم بنفسه)،',
  `اكتب الكلمة التالية فقط حرفيًا وبدون أي حرف أو علامة أخرى: ${AI_SKIP_TOKEN}`,
].join(' ');

export function isAiSkipResponse(text) {
  const cleaned = String(text || '').trim();
  return cleaned === AI_SKIP_TOKEN || cleaned.toUpperCase().includes(AI_SKIP_TOKEN);
}

export function isAiConfigured(settings = getAllSettings()) {
  if (!settings.ai_enabled) return false;
  if (settings.ai_provider === 'openai') {
    return Boolean(settings.openai_api_key && String(settings.openai_api_key).trim());
  }
  return Boolean(settings.gemini_api_key && String(settings.gemini_api_key).trim());
}

/**
 * استدعاء مزود الذكاء الاصطناعي (Gemini أو OpenAI-compatible) باستخدام fetch المدمج في Node 22
 */
export async function generateAiReply({ userMessage, history = [], settings = getAllSettings(), force = false }) {
  if (!force && !settings.ai_enabled) return null;

  const provider = settings.ai_provider === 'openai' ? 'openai' : 'gemini';
  const basePrompt = String(settings.ai_system_prompt || '').trim();
  const shouldGuard = !force && Boolean(settings.skip_personal_requests);
  const systemPrompt = shouldGuard
    ? [basePrompt, PERSONAL_REQUEST_GUARD].filter(Boolean).join('\n\n')
    : basePrompt;

  if (provider === 'gemini') {
    const apiKey = String(settings.gemini_api_key || '').trim();
    if (!apiKey) {
      throw new Error('مفتاح Gemini API غير مُضاف في الإعدادات.');
    }
    const model = String(settings.gemini_model || 'gemini-2.5-flash').trim();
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
        maxOutputTokens: 350,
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
        throw new Error(`Gemini API HTTP ${res.status}: ${errText.slice(0, 180)}`);
      }
      const data = await res.json();
      const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('').trim();
      return text || null;
    } finally {
      clearTimeout(timeout);
    }
  }

  // OpenAI-compatible provider (OpenAI / Groq / OpenRouter / DeepSeek / Ollama...)
  const apiKey = String(settings.openai_api_key || '').trim();
  if (!apiKey) {
    throw new Error('مفتاح OpenAI API غير مُضاف في الإعدادات.');
  }
  const baseUrl = String(settings.openai_base_url || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const model = String(settings.openai_model || 'gpt-4o-mini').trim();
  const messages = [];
  if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });
  for (const h of history) {
    messages.push({
      role: h.role === 'assistant' ? 'assistant' : 'user',
      content: String(h.content || ''),
    });
  }
  messages.push({ role: 'user', content: String(userMessage || '') });

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages,
        temperature: 0.6,
        max_tokens: 350,
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`AI API HTTP ${res.status}: ${errText.slice(0, 180)}`);
    }
    const data = await res.json();
    const text = data?.choices?.[0]?.message?.content?.trim();
    return text || null;
  } finally {
    clearTimeout(timeout);
  }
}

export async function safeGenerateAiReply(args) {
  try {
    return await generateAiReply(args);
  } catch (err) {
    recordActivity('warn', 'ai', `تعذر توليد رد ذكي: ${err.message}`);
    return null;
  }
}
