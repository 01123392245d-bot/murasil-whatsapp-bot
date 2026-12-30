const state = {
  view: 'overview',
  whatsapp: { status: 'disconnected', qrDataUrl: null, user: null, lastError: null },
  stats: {},
  settings: {},
  schedules: [],
  quickReplies: [],
  contacts: [],
  logs: [],
  activity: [],
  scheduleFilter: 'all',
  logTab: 'messages',
  logSourceFilter: 'all',
  contactsSearch: '',
  eventSource: null,
  authRequired: false,
  maxUploadMb: 50,
  draftMedia: {
    quickSend: null,
    sched: null,
    reply: null,
    welcome: null,
  },
  aiCooldowns: {},
  aiFallbackOrder: ['groq', 'openrouter', 'gemini'],
  aiKnowledge: [],
  pendingQuestions: [],
  coachHistory: [],
};

const AI_PROVIDER_LABELS = {
  groq: 'Groq',
  openrouter: 'OpenRouter',
  gemini: 'Google Gemini',
  openai: 'OpenAI / مخصص',
};

function mediaFromRecord(rec) {
  if (!rec?.media_path) return null;
  return {
    media_path: rec.media_path,
    media_type: rec.media_type || 'image',
    media_name: rec.media_name || rec.media_path,
    media_mime: rec.media_mime || '',
    media_url: `/api/media/${encodeURIComponent(rec.media_path)}`,
  };
}

function emptyMediaPayload() {
  return { media_path: null, media_type: null, media_name: null, media_mime: null };
}

function mediaPayloadFromDraft(draft) {
  if (!draft?.media_path) return emptyMediaPayload();
  return {
    media_path: draft.media_path,
    media_type: draft.media_type || 'image',
    media_name: draft.media_name || draft.media_path,
    media_mime: draft.media_mime || '',
  };
}

async function uploadMediaFile(file) {
  if (!file) return null;
  const maxBytes = (state.maxUploadMb || 50) * 1024 * 1024;
  if (file.size > maxBytes) {
    throw new Error(`حجم الملف أكبر من الحد المسموح (${state.maxUploadMb || 50} ميجابايت).`);
  }
  const fd = new FormData();
  fd.append('file', file);
  const res = await fetch('/api/media/upload', { method: 'POST', body: fd });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && data.authRequired) {
    showLoginOverlay();
    throw new Error(data.error || 'مطلوب تسجيل الدخول');
  }
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

function renderMediaPreviewBox(containerId, media, onRemove) {
  const box = $(containerId);
  if (!box) return;
  if (!media?.media_path) {
    box.classList.add('hidden');
    box.innerHTML = '';
    return;
  }
  const url = media.media_url || `/api/media/${encodeURIComponent(media.media_path)}`;
  const isVideo = media.media_type === 'video';
  const thumb = isVideo
    ? `<video src="${escapeHtml(url)}" muted playsinline></video>`
    : `<img src="${escapeHtml(url)}" alt="${escapeHtml(media.media_name || 'صورة مرفقة')}" />`;
  box.innerHTML = `
    ${thumb}
    <div class="media-preview-info">
      <div class="media-preview-name">${escapeHtml(media.media_name || media.media_path)}</div>
      <span class="badge badge-info" style="width:fit-content">${isVideo ? '🎬 فيديو' : '🖼️ صورة'}</span>
    </div>
    <button type="button" class="btn btn-danger-ghost btn-sm" data-remove-media="true">إزالة</button>`;
  box.classList.remove('hidden');
  box.querySelector('[data-remove-media]')?.addEventListener('click', onRemove);
}

function renderCardMedia(item) {
  if (!item?.media_path) return '';
  const url = `/api/media/${encodeURIComponent(item.media_path)}`;
  if (item.media_type === 'video') {
    return `<div class="card-media"><video src="${escapeHtml(url)}" controls preload="metadata"></video></div>`;
  }
  return `<div class="card-media"><img src="${escapeHtml(url)}" alt="${escapeHtml(item.media_name || 'صورة')}" loading="lazy" /></div>`;
}

const VIEW_META = {
  overview: {
    title: 'نظرة عامة',
    subtitle: 'متابعة حالة الاتصال والرسائل المجدولة والردود التلقائية لحظيًا',
  },
  schedules: {
    title: 'الرسائل المجدولة',
    subtitle: 'جدولة رسائل لمرة واحدة أو متكررة يوميًا وأسبوعيًا وشهريًا لأي رقم أو جروب',
  },
  replies: {
    title: 'الردود السريعة',
    subtitle: 'قواعد الرد التلقائي بالكلمات المفتاحية مع محاكي اختبار فوري',
  },
  automation: {
    title: 'الترحيب والذكاء الاصطناعي',
    subtitle: 'ضبط رسالة الترحيب وقواعد الحماية ومزود الذكاء الاصطناعي',
  },
  coach: {
    title: 'تدريب الذكاء الاصطناعي',
    subtitle: 'كلّمه وعلّمه إزاي يجاوب، راجع الأسئلة المعلّقة، وسجّل له المعلومات مباشرة',
  },
  commands: {
    title: 'أوامر واتساب وجهات الاتصال',
    subtitle: 'تحكم في البوت من محادثة «نفسك» أو اختر أي جروب للجدولة المباشرة',
  },
  logs: {
    title: 'السجلات',
    subtitle: 'تتبع كل الرسائل الصادرة والواردة وحالة النظام المباشرة',
  },
};

const COMMANDS = [
  { cmd: '!مساعدة', desc: 'عرض كل أوامر التحكم في البوت' },
  { cmd: '!حالة', desc: 'حالة الاتصال وعدد المهام المجدولة والردود' },
  { cmd: '!مجدول', desc: 'عرض الرسائل المجدولة القادمة' },
  { cmd: '!جدولة 01012345678 | بعد 30 د | صباح الخير', desc: 'جدولة رسالة بعد مدة محددة' },
  { cmd: '!جدولة 01012345678 | 2026-12-28 09:00 | رسالة', desc: 'جدولة رسالة بتاريخ ووقت محدد' },
  { cmd: '!جدولة يومي | 01012345678 | 09:00 | تذكير يومي', desc: 'جدولة رسالة متكررة كل يوم' },
  { cmd: '!حذف_مجدول 3', desc: 'حذف رسالة مجدولة برقمها' },
  { cmd: '!ردود', desc: 'عرض قائمة الردود السريعة' },
  { cmd: '!اضف_رد السعر | الأسعار تبدأ من 250 جنيه', desc: 'إضافة رد سريع جديد فورًا' },
  { cmd: '!حذف_رد 2', desc: 'حذف رد سريع برقمه' },
  { cmd: '!جروبات', desc: 'عرض الجروبات ومعرفاتها (JID)' },
  { cmd: '!ايقاف', desc: 'إيقاف الرد التلقائي مؤقتًا' },
  { cmd: '!تشغيل', desc: 'إعادة تشغيل الرد التلقائي' },
  { cmd: '!ترحيب تشغيل', desc: 'تشغيل رسالة الترحيب (أو !ترحيب ايقاف)' },
  { cmd: '!ذكاء تشغيل', desc: 'تشغيل الرد الذكي (أو !ذكاء ايقاف)' },
];

const SOURCE_LABELS = {
  schedule: 'مجدولة',
  quick_reply: 'رد سريع',
  welcome: 'ترحيب',
  ai: 'ذكاء اصطناعي',
  incoming: 'واردة',
  manual: 'يدوية',
  command: 'أمر بوت',
};

const MATCH_LABELS = {
  contains: 'يحتوي على',
  exact: 'مطابقة تامة',
  starts_with: 'يبدأ بـ',
  regex: 'Regex',
};

const SCOPE_LABELS = {
  private: 'خاص فقط',
  group: 'جروبات فقط',
  both: 'الخاص والجروبات',
};

const SCHEDULE_TYPE_LABELS = {
  once: 'مرة واحدة',
  daily: 'يوميًا',
  weekly: 'أسبوعيًا',
  monthly: 'شهريًا',
  cron: 'Cron مخصص',
};

const DAY_NAMES = {
  0: 'الأحد',
  1: 'الاثنين',
  2: 'الثلاثاء',
  3: 'الأربعاء',
  4: 'الخميس',
  5: 'الجمعة',
  6: 'السبت',
};

const $ = (id) => document.getElementById(id);

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function toast(message, type = 'info') {
  const container = $('toast-container');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, 3600);
}

function formatDate(iso, tz = state.settings.timezone || 'Africa/Cairo') {
  if (!iso) return '—';
  try {
    return new Intl.DateTimeFormat('ar-EG', {
      timeZone: tz,
      year: 'numeric',
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

function toLocalDateTimeInput(iso) {
  const d = iso ? new Date(iso) : new Date(Date.now() + 3600_000);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

async function api(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && data.authRequired) {
    showLoginOverlay();
    throw new Error(data.error || 'مطلوب تسجيل الدخول');
  }
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

// ==========================================
// Theme & Navigation
// ==========================================
function initTheme() {
  const saved = localStorage.getItem('murasil_theme') || 'light';
  applyTheme(saved);
  $('theme-toggle-btn').addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    applyTheme(next);
  });
}

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  localStorage.setItem('murasil_theme', theme);
  $('theme-toggle-btn').textContent = theme === 'dark' ? 'الوضع الفاتح' : 'الوضع الليلي';
}

function setView(viewName) {
  if (!VIEW_META[viewName]) return;
  state.view = viewName;
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === viewName);
  });
  document.querySelectorAll('.view').forEach((sec) => {
    sec.classList.toggle('active', sec.id === `view-${viewName}`);
  });
  $('page-title').textContent = VIEW_META[viewName].title;
  $('page-subtitle').textContent = VIEW_META[viewName].subtitle;
  closeSidebar();
}

function openSidebar() {
  $('sidebar').classList.add('open');
  $('sidebar-backdrop').classList.remove('hidden');
}

function closeSidebar() {
  $('sidebar').classList.remove('open');
  $('sidebar-backdrop').classList.add('hidden');
}

// ==========================================
// Auth
// ==========================================
function showLoginOverlay() {
  $('login-overlay').classList.remove('hidden');
}

function hideLoginOverlay() {
  $('login-overlay').classList.add('hidden');
  $('login-error').classList.add('hidden');
}

// ==========================================
// Rendering
// ==========================================
function renderConnection() {
  const wa = state.whatsapp || {};
  const badge = $('conn-badge');
  const dot = $('sidebar-conn-dot');
  const chipText = $('sidebar-conn-text');
  const detail = $('conn-detail');
  const qrBox = $('qr-container');
  const pairingPanel = $('pairing-panel');
  const pairingCodeBox = $('pairing-code-box');
  const connectedPanel = $('connected-panel');
  const errEl = $('conn-error');

  qrBox.classList.add('hidden');
  connectedPanel.classList.add('hidden');
  errEl.classList.add('hidden');

  if (wa.status === 'connected') {
    pairingPanel.classList.add('hidden');
    pairingCodeBox.classList.add('hidden');
    badge.className = 'badge badge-success';
    badge.textContent = 'متصل';
    dot.className = 'status-dot online';
    chipText.textContent = 'واتساب متصل';
    const pendingCount = Number(wa.pendingAutoRepliesCount || 0);
    detail.textContent =
      pendingCount > 0
        ? `البوت جاهز — ${pendingCount} محادثة بانتظار ردّك قبل الرد التلقائي`
        : 'البوت جاهز لإرسال الرسائل والصور والفيديوهات تلقائيًا';
    connectedPanel.classList.remove('hidden');
    const name = wa.user?.name || 'حساب واتساب متصل';
    $('account-name').textContent = name;
    $('account-phone').textContent = wa.user?.phone ? `+${wa.user.phone}` : wa.user?.id || '';
    $('account-avatar').textContent = name.trim()[0] || 'و';
  } else {
    pairingPanel.classList.remove('hidden');
    if (wa.pairingCode) {
      $('pairing-code-value').textContent = wa.pairingCode;
      pairingCodeBox.classList.remove('hidden');
    } else {
      pairingCodeBox.classList.add('hidden');
    }

    if (wa.status === 'pairing' && wa.pairingCode) {
      badge.className = 'badge badge-warn';
      badge.textContent = 'في انتظار إدخال الكود';
      dot.className = 'status-dot pending';
      chipText.textContent = 'أدخل كود الربط';
      detail.textContent = 'انسخ كود الربط وأدخله في واتساب ← الأجهزة المرتبطة ← الربط برقم الهاتف';
    } else if (wa.status === 'qr') {
      badge.className = 'badge badge-warn';
      badge.textContent = 'في انتظار الربط';
      dot.className = 'status-dot pending';
      chipText.textContent = 'QR أو كود هاتف';
      detail.textContent = 'امسح رمز QR من موبايل تاني، أو استخدم «الربط برقم الهاتف» لو على نفس الموبايل';
      if (wa.qrDataUrl) {
        $('qr-image').src = wa.qrDataUrl;
        qrBox.classList.remove('hidden');
      }
    } else if (wa.status === 'connecting') {
      badge.className = 'badge badge-info';
      badge.textContent = 'جارٍ الاتصال...';
      dot.className = 'status-dot pending';
      chipText.textContent = 'جارٍ الاتصال...';
      detail.textContent = 'يتم تجهيز الاتصال مع خوادم واتساب...';
    } else if (wa.status === 'logged_out') {
      badge.className = 'badge badge-danger';
      badge.textContent = 'تم تسجيل الخروج';
      dot.className = 'status-dot offline';
      chipText.textContent = 'محتاج إعادة ربط';
      detail.textContent = 'الجلسة اتقفلت من الموبايل. اطلب كود ربط جديد أو امسح QR.';
    } else {
      badge.className = 'badge badge-neutral';
      badge.textContent = 'غير متصل';
      dot.className = 'status-dot offline';
      chipText.textContent = 'غير متصل';
      detail.textContent = 'اضغط «طلب كود الربط» برقمك أو «إعادة الاتصال» لبدء ربط واتساب.';
    }
  }

  if (wa.lastError) {
    errEl.textContent = wa.lastError;
    errEl.classList.remove('hidden');
  }
}

function renderStats() {
  const s = state.stats || {};
  $('stat-pending').textContent = s.pendingSchedules ?? 0;
  $('stat-total-schedules').textContent = `من إجمالي ${s.totalSchedules ?? 0} مهمة`;
  $('stat-sent-scheduled').textContent = s.sentScheduled ?? 0;
  $('stat-active-replies').textContent = s.activeQuickReplies ?? 0;
  $('stat-reply-hits').textContent = `إجمالي الاستخدام: ${s.totalQuickReplyHits ?? 0}`;
  $('stat-sent-auto').textContent = s.sentAutoReplies ?? 0;
  $('stat-contacts-summary').textContent = `${s.contactsCount ?? 0} جهة · ${s.groupsCount ?? 0} جروب`;
  $('nav-schedules-count').textContent = s.pendingSchedules ?? 0;
  $('nav-replies-count').textContent = s.activeQuickReplies ?? 0;
  const pqCount = s.pendingQuestionsCount ?? state.pendingQuestions.length ?? 0;
  if ($('nav-coach-count')) $('nav-coach-count').textContent = pqCount;
  if ($('pending-questions-badge')) $('pending-questions-badge').textContent = pqCount;

  const paused = Boolean(state.settings?.bot_paused);
  const btn = $('global-bot-toggle');
  $('global-bot-toggle-label').textContent = paused ? '⏸ الرد التلقائي: متوقف' : '● الرد التلقائي: شغال';
  btn.classList.toggle('btn-danger-ghost', paused);
  btn.classList.toggle('btn-outline', !paused);
}

function describeScheduleRepeat(item) {
  if (item.schedule_type === 'once') return 'مرة واحدة';
  if (item.schedule_type === 'daily') return `يوميًا الساعة ${item.time_of_day || ''}`;
  if (item.schedule_type === 'weekly') {
    const names = String(item.days_of_week || '')
      .split(',')
      .filter((d) => d !== '')
      .map((d) => DAY_NAMES[d] || d)
      .join('، ');
    return `أسبوعيًا (${names}) ${item.time_of_day || ''}`;
  }
  if (item.schedule_type === 'monthly') return `شهريًا يوم ${item.day_of_month || 1} — ${item.time_of_day || ''}`;
  return `Cron: ${item.cron_expression || ''}`;
}

function scheduleBadge(item) {
  if (item.status === 'sent') return '<span class="badge badge-success">تم الإرسال</span>';
  if (item.status === 'failed') return '<span class="badge badge-danger">فشل الإرسال</span>';
  if (!item.is_active || item.status === 'paused') return '<span class="badge badge-neutral">موقوفة</span>';
  return '<span class="badge badge-info">قادمة</span>';
}

function renderOverviewLists() {
  const upcoming = state.schedules.filter((s) => s.status === 'pending' && s.is_active).slice(0, 4);
  const upEl = $('overview-schedules');
  if (!upcoming.length) {
    upEl.innerHTML = '<div class="muted">مفيش رسائل مجدولة قادمة حاليًا. اضغط «+ جدولة رسالة» للبدء.</div>';
  } else {
    upEl.innerHTML = upcoming
      .map(
        (s) => `
      <div class="compact-row">
        <div class="compact-row-main">
          <div class="compact-row-title">${escapeHtml(s.title || s.target_name || s.target_jid)}</div>
          <div class="compact-row-sub">${escapeHtml(s.message)}</div>
        </div>
        <div class="badge badge-info">${escapeHtml(formatDate(s.next_run_at || s.run_at, s.timezone))}</div>
      </div>`,
      )
      .join('');
  }

  const recentLogs = state.logs.slice(0, 5);
  const logEl = $('overview-logs');
  if (!recentLogs.length) {
    logEl.innerHTML = '<div class="muted">لسه مفيش رسائل مسجلة.</div>';
  } else {
    logEl.innerHTML = recentLogs
      .map(
        (l) => `
      <div class="compact-row">
        <div class="compact-row-main">
          <div class="compact-row-title">${escapeHtml(l.chat_name || l.chat_jid)} <span class="muted">(${escapeHtml(SOURCE_LABELS[l.source] || l.source)})</span></div>
          <div class="compact-row-sub">${escapeHtml(l.body)}</div>
        </div>
        <span class="badge ${l.status === 'failed' ? 'badge-danger' : l.direction === 'in' ? 'badge-neutral' : 'badge-success'}">${escapeHtml(l.direction === 'in' ? 'وارد' : l.status === 'failed' ? 'فشل' : 'أُرسلت')}</span>
      </div>`,
      )
      .join('');
  }
}

function renderSchedules() {
  const filter = state.scheduleFilter;
  const list = state.schedules.filter((s) => {
    if (filter === 'pending') return s.is_active && s.status === 'pending';
    if (filter === 'recurring') return s.schedule_type !== 'once';
    if (filter === 'sent') return s.status === 'sent';
    return true;
  });

  const el = $('schedules-list');
  if (!list.length) {
    el.innerHTML = '<div class="empty-state">مفيش رسائل مجدولة في التصنيف ده. ابدأ بإضافة أول رسالة مجدولة!</div>';
    return;
  }

  el.innerHTML = list
    .map(
      (s) => `
    <article class="item-card ${s.is_active ? '' : 'inactive'}">
      <div class="item-card-head">
        <div>
          <div class="item-title">${escapeHtml(s.title || s.target_name || s.target_jid)}</div>
          <div class="mono muted">${escapeHtml(s.target_jid)}</div>
        </div>
        ${scheduleBadge(s)}
      </div>
      ${renderCardMedia(s)}
      ${s.message ? `<div class="item-body">${escapeHtml(s.message)}</div>` : ''}
      <div class="item-meta">
        <span>🔁 ${escapeHtml(describeScheduleRepeat(s))}</span>
        <span>⏰ القادم: ${escapeHtml(formatDate(s.next_run_at || s.run_at, s.timezone))}</span>
        <span>✓ أُرسلت: ${s.run_count || 0}</span>
      </div>
      ${s.last_error ? `<div class="form-error">${escapeHtml(s.last_error)}</div>` : ''}
      <div class="item-actions">
        <button class="btn btn-outline btn-sm" type="button" data-action="send-now" data-id="${s.id}">إرسال الآن</button>
        <button class="btn btn-ghost btn-sm" type="button" data-action="toggle-sched" data-id="${s.id}">${s.is_active ? 'إيقاف' : 'تفعيل'}</button>
        <button class="btn btn-ghost btn-sm" type="button" data-action="edit-sched" data-id="${s.id}">تعديل</button>
        <button class="btn btn-danger-ghost btn-sm" type="button" data-action="delete-sched" data-id="${s.id}">حذف</button>
      </div>
    </article>`,
    )
    .join('');
}

function renderReplies() {
  const el = $('replies-list');
  if (!state.quickReplies.length) {
    el.innerHTML = '<div class="empty-state">مفيش ردود سريعة لسه. أضف أول قاعدة للرد التلقائي!</div>';
    return;
  }

  el.innerHTML = state.quickReplies
    .map(
      (r) => `
    <article class="item-card ${r.is_active ? '' : 'inactive'}">
      <div class="item-card-head">
        <div>
          <div class="item-title">${escapeHtml(r.trigger_text)}</div>
          <div class="muted">${escapeHtml(MATCH_LABELS[r.match_type] || r.match_type)} · ${escapeHtml(SCOPE_LABELS[r.scope] || r.scope)}</div>
        </div>
        <span class="badge ${r.is_active ? 'badge-success' : 'badge-neutral'}">${r.is_active ? 'مفعل' : 'معطل'}</span>
      </div>
      ${renderCardMedia(r)}
      ${r.reply_text ? `<div class="item-body">${escapeHtml(r.reply_text)}</div>` : ''}
      <div class="item-meta">
        <span>الأولوية: ${r.priority}</span>
        <span>تهدئة: ${r.cooldown_seconds} ث</span>
        <span>مرات الاستخدام: ${r.hit_count || 0}</span>
      </div>
      <div class="item-actions">
        <button class="btn btn-ghost btn-sm" type="button" data-action="toggle-reply" data-id="${r.id}">${r.is_active ? 'تعطيل' : 'تفعيل'}</button>
        <button class="btn btn-ghost btn-sm" type="button" data-action="edit-reply" data-id="${r.id}">تعديل</button>
        <button class="btn btn-danger-ghost btn-sm" type="button" data-action="delete-reply" data-id="${r.id}">حذف</button>
      </div>
    </article>`,
    )
    .join('');
}

function renderWelcomeMediaPreview() {
  renderMediaPreviewBox('welcome-media-preview', state.draftMedia.welcome, () => {
    state.draftMedia.welcome = null;
    $('welcome-media-file').value = '';
    renderWelcomeMediaPreview();
  });
}

function renderSettingsForm() {
  const s = state.settings || {};
  $('set-welcome-enabled').checked = Boolean(s.welcome_enabled);
  $('set-welcome-mode').value = s.welcome_mode || 'daily';
  $('set-welcome-hours').value = s.welcome_cooldown_hours ?? 24;
  $('set-welcome-scope').value = s.welcome_scope || 'private';
  $('set-welcome-message').value = s.welcome_message || '';
  $('welcome-hours-wrap').classList.toggle('hidden', $('set-welcome-mode').value !== 'cooldown');
  state.draftMedia.welcome = s.welcome_media_path
    ? {
        media_path: s.welcome_media_path,
        media_type: s.welcome_media_type || 'image',
        media_name: s.welcome_media_name || s.welcome_media_path,
        media_mime: s.welcome_media_mime || '',
        media_url: `/api/media/${encodeURIComponent(s.welcome_media_path)}`,
      }
    : null;
  renderWelcomeMediaPreview();

  $('set-timezone').value = s.timezone || 'Africa/Cairo';
  $('set-country-code').value = s.default_country_code || '20';
  $('set-global-cooldown').value = s.global_cooldown_seconds ?? 8;
  const delaySecs =
    s.reply_delay_seconds !== undefined && s.reply_delay_seconds !== null
      ? Number(s.reply_delay_seconds) || 0
      : Math.round((Number(s.reply_delay_minutes ?? 4) || 0) * 60);
  if (delaySecs > 0 && delaySecs % 60 === 0) {
    $('set-reply-delay-unit').value = 'minutes';
    $('set-reply-delay-value').value = delaySecs / 60;
  } else {
    $('set-reply-delay-unit').value = 'seconds';
    $('set-reply-delay-value').value = delaySecs;
  }
  $('set-gap-min').value = s.reply_gap_min_seconds ?? 10;
  $('set-gap-max').value = s.reply_gap_max_seconds ?? 25;
  $('set-delay-applies-to').value = s.delay_applies_to === 'ai_only' ? 'ai_only' : 'all';
  $('set-skip-personal').checked = Boolean(s.skip_personal_requests);
  $('set-skip-keywords').value = Array.isArray(s.skip_keywords) ? s.skip_keywords.join('، ') : '';
  $('set-qr-enabled').checked = Boolean(s.quick_replies_enabled);
  $('set-ignore-groups').checked = Boolean(s.ignore_groups_for_auto_reply);
  $('set-commands-enabled').checked = Boolean(s.commands_enabled);
  $('set-ignored-jids').value = Array.isArray(s.ignored_jids) ? s.ignored_jids.join('\n') : '';

  $('set-ai-enabled').checked = Boolean(s.ai_enabled);
  $('set-ai-provider').value = ['auto', 'groq', 'openrouter', 'gemini', 'openai'].includes(s.ai_provider)
    ? s.ai_provider
    : 'auto';
  $('set-ai-scope').value = s.ai_scope || 'private';
  $('set-ai-cooldown').value = s.ai_cooldown_seconds ?? 15;
  $('set-ai-history').value = s.ai_max_history ?? 6;
  $('set-ai-fallback').checked = Boolean(s.ai_fallback_only);
  $('set-ai-prompt').value = s.ai_system_prompt || '';
  state.aiFallbackOrder = normalizeUiFallbackOrder(s.ai_fallback_order);

  $('set-groq-model').value = s.groq_model || 'openai/gpt-oss-120b';
  $('set-openrouter-model').value = s.openrouter_model || 'openrouter/free';
  $('set-gemini-model').value = s.gemini_model || 'gemini-3.5-flash-lite';
  $('set-openai-url').value = s.openai_base_url || 'https://api.openai.com/v1';
  $('set-openai-model').value = s.openai_model || 'gpt-4o-mini';

  $('set-groq-key').value = '';
  $('set-openrouter-key').value = '';
  $('set-gemini-key').value = '';
  $('set-openai-key').value = '';

  $('groq-key-status').textContent = s.has_groq_key ? '(مفتاح محفوظ ✓)' : '(غير مُضاف)';
  $('openrouter-key-status').textContent = s.has_openrouter_key ? '(مفتاح محفوظ ✓)' : '(غير مُضاف)';
  $('gemini-key-status').textContent = s.has_gemini_key ? '(مفتاح محفوظ ✓)' : '(غير مُضاف)';
  $('openai-key-status').textContent = s.has_openai_key ? '(مفتاح محفوظ ✓)' : '(غير مُضاف)';
  if (s.has_openai_key || s.ai_provider === 'openai') {
    $('openai-custom-details').open = true;
  }
  renderAiChain();
  updateAiProviderVisibility();
}

function normalizeUiFallbackOrder(order) {
  const base = Array.isArray(order) ? order : [];
  const allowed = ['groq', 'openrouter', 'gemini', 'openai'];
  const out = [];
  for (const p of base) {
    if (allowed.includes(p) && !out.includes(p)) out.push(p);
  }
  for (const p of ['groq', 'openrouter', 'gemini']) {
    if (!out.includes(p)) out.push(p);
  }
  return out;
}

function renderAiChain() {
  const el = $('ai-chain-list');
  if (!el) return;
  const s = state.settings || {};
  const hasKeyMap = {
    groq: Boolean(s.has_groq_key),
    openrouter: Boolean(s.has_openrouter_key),
    gemini: Boolean(s.has_gemini_key),
    openai: Boolean(s.has_openai_key),
  };
  const order = state.aiFallbackOrder.filter((p) => p !== 'openai' || hasKeyMap.openai);
  const cooldowns = state.aiCooldowns || {};

  el.innerHTML = order
    .map((p, idx) => {
      const cd = cooldowns[p];
      let badgeHtml = hasKeyMap[p]
        ? '<span class="badge badge-success">مفعل ✓</span>'
        : '<span class="badge badge-neutral">غير مُضاف</span>';
      if (cd && cd.remainingSeconds > 0) {
        badgeHtml = `<span class="badge badge-warn">في انتظار مؤقت (${escapeHtml(cd.reason || `${cd.remainingSeconds}ث`)})</span>`;
      }
      return `
      <div class="ai-chain-item">
        <div class="ai-chain-info">
          <span class="ai-chain-step">${idx + 1}</span>
          <strong>${escapeHtml(AI_PROVIDER_LABELS[p] || p)}</strong>
          ${badgeHtml}
        </div>
        <div class="ai-chain-actions">
          <button type="button" class="btn btn-ghost btn-sm" data-move-chain="up" data-provider="${escapeHtml(p)}" ${idx === 0 ? 'disabled' : ''} title="تقديم">↑</button>
          <button type="button" class="btn btn-ghost btn-sm" data-move-chain="down" data-provider="${escapeHtml(p)}" ${idx === order.length - 1 ? 'disabled' : ''} title="تأخير">↓</button>
        </div>
      </div>`;
    })
    .join('');
}

function updateAiProviderVisibility() {
  const provider = $('set-ai-provider').value;
  const isAuto = provider === 'auto';
  $('ai-chain-wrap').classList.toggle('hidden', !isAuto);
  $('groq-fields').classList.toggle('hidden', !isAuto && provider !== 'groq');
  $('openrouter-fields').classList.toggle('hidden', !isAuto && provider !== 'openrouter');
  $('gemini-fields').classList.toggle('hidden', !isAuto && provider !== 'gemini');
  $('openai-custom-details').classList.toggle('hidden', !isAuto && provider !== 'openai');
  if (provider === 'openai') {
    $('openai-custom-details').open = true;
  }
}

function formatCommandHtml(cmd) {
  const escaped = escapeHtml(cmd);
  // عزل الأرقام والتواريخ والأوقات داخل أوامر عربية بحيث تظل مقروءة دون انقلاب الترتيب
  return escaped.replace(/(\d{4}-\d{2}-\d{2}(?:\s+\d{2}:\d{2})?|\d{2}:\d{2}|\d{8,15})/g, '<bdi class="ltr">$1</bdi>');
}

function renderCommands() {
  $('commands-cheatsheet').innerHTML = COMMANDS.map(
    (c) => `
    <div class="command-row" data-copy="${escapeHtml(c.cmd)}" title="اضغط لنسخ الأمر">
      <div>
        <div class="cmd-code" dir="rtl">&#x2067;&rlm;${formatCommandHtml(c.cmd)}&#x2069;</div>
        <div class="muted">${escapeHtml(c.desc)}</div>
      </div>
      <span class="badge badge-neutral">نسخ</span>
    </div>`,
  ).join('');
}

function renderContacts() {
  const datalist = $('contacts-datalist');
  datalist.innerHTML = state.contacts
    .map((c) => {
      const label = `${c.is_group ? '[جروب] ' : ''}${c.name || c.phone || c.jid}`;
      return `<option value="${escapeHtml(c.jid)}" label="${escapeHtml(label)}"></option>`;
    })
    .join('');

  const q = state.contactsSearch.trim().toLowerCase();
  const filtered = state.contacts.filter((c) => {
    if (!q) return true;
    return (
      String(c.name || '').toLowerCase().includes(q) ||
      String(c.phone || '').toLowerCase().includes(q) ||
      String(c.jid || '').toLowerCase().includes(q)
    );
  });

  const el = $('contacts-list');
  if (!filtered.length) {
    el.innerHTML = '<div class="muted">لسه مفيش جهات اتصال أو جروبات متزامنة. اربط واتساب واضغط «تحديث الجروبات».</div>';
    return;
  }

  el.innerHTML = filtered
    .map(
      (c) => `
    <div class="compact-row">
      <div class="compact-row-main">
        <div class="compact-row-title">${c.is_group ? '👥 ' : '👤 '}${escapeHtml(c.name || c.phone || c.jid)}</div>
        <div class="compact-row-sub mono">${escapeHtml(c.jid)}</div>
      </div>
      <div class="button-row">
        <button class="btn btn-outline btn-sm" type="button" data-action="schedule-for" data-jid="${escapeHtml(c.jid)}" data-name="${escapeHtml(c.name || '')}">جدولة</button>
      </div>
    </div>`,
    )
    .join('');
}

function renderLogs() {
  const container = $('logs-container');
  $('log-source-filters').classList.toggle('hidden', state.logTab !== 'messages');

  if (state.logTab === 'activity') {
    if (!state.activity.length) {
      container.innerHTML = '<div class="muted">مفيش سجلات نظام حاليًا.</div>';
      return;
    }
    container.innerHTML = `
      <table class="logs-table">
        <thead>
          <tr><th>الوقت</th><th>المستوى</th><th>القسم</th><th>التفاصيل</th></tr>
        </thead>
        <tbody>
          ${state.activity
            .map(
              (a) => `
            <tr>
              <td class="mono">${escapeHtml(formatDate(a.timestamp))}</td>
              <td><span class="badge ${a.level === 'error' ? 'badge-danger' : a.level === 'warn' ? 'badge-warn' : 'badge-info'}">${escapeHtml(a.level)}</span></td>
              <td>${escapeHtml(a.category)}</td>
              <td class="log-body-cell">${escapeHtml(a.message)}</td>
            </tr>`,
            )
            .join('')}
        </tbody>
      </table>`;
    return;
  }

  const filtered = state.logs.filter((l) => state.logSourceFilter === 'all' || l.source === state.logSourceFilter);
  if (!filtered.length) {
    container.innerHTML = '<div class="muted">مفيش رسائل مطابقة للتصفية الحالية.</div>';
    return;
  }

  container.innerHTML = `
    <table class="logs-table">
      <thead>
        <tr><th>الوقت</th><th>النوع</th><th>المحادثة</th><th>الرسالة</th><th>الحالة</th></tr>
      </thead>
      <tbody>
        ${filtered
          .map(
            (l) => `
          <tr>
            <td class="mono">${escapeHtml(formatDate(l.created_at))}</td>
            <td><span class="badge ${l.direction === 'in' ? 'badge-neutral' : 'badge-info'}">${escapeHtml(SOURCE_LABELS[l.source] || l.source)}</span></td>
            <td><div>${escapeHtml(l.chat_name || l.chat_jid)}</div><div class="mono muted">${escapeHtml(l.chat_jid)}</div></td>
            <td class="log-body-cell">${l.media_type ? `<span class="badge badge-info">${l.media_type === 'video' ? '🎬 فيديو' : '🖼️ صورة'}</span> ` : ''}${escapeHtml(l.body)}${l.error ? `<div class="form-error">${escapeHtml(l.error)}</div>` : ''}</td>
            <td><span class="badge ${l.status === 'failed' ? 'badge-danger' : l.direction === 'in' ? 'badge-neutral' : 'badge-success'}">${escapeHtml(l.status === 'failed' ? 'فشل' : l.direction === 'in' ? 'واردة' : 'أُرسلت')}</span></td>
          </tr>`,
          )
          .join('')}
      </tbody>
    </table>`;
}

function renderAll() {
  renderConnection();
  renderStats();
  renderOverviewLists();
  renderSchedules();
  renderReplies();
  renderContacts();
  renderLogs();
}

// ==========================================
// Modals
// ==========================================
function updateScheduleTypeFields() {
  const type = $('sched-type').value;
  $('sched-once-wrap').classList.toggle('hidden', type !== 'once');
  $('sched-time-wrap').classList.toggle('hidden', !['daily', 'weekly', 'monthly'].includes(type));
  $('sched-days-wrap').classList.toggle('hidden', type !== 'weekly');
  $('sched-dom-wrap').classList.toggle('hidden', type !== 'monthly');
  $('sched-cron-wrap').classList.toggle('hidden', type !== 'cron');
}

function renderSchedMediaPreview() {
  renderMediaPreviewBox('sched-media-preview', state.draftMedia.sched, () => {
    state.draftMedia.sched = null;
    $('sched-media-file').value = '';
    renderSchedMediaPreview();
  });
}

function renderReplyMediaPreview() {
  renderMediaPreviewBox('reply-media-preview', state.draftMedia.reply, () => {
    state.draftMedia.reply = null;
    $('reply-media-file').value = '';
    renderReplyMediaPreview();
  });
}

function renderQuickSendMediaPreview() {
  renderMediaPreviewBox('quick-send-preview', state.draftMedia.quickSend, () => {
    state.draftMedia.quickSend = null;
    $('quick-send-file').value = '';
    renderQuickSendMediaPreview();
  });
}

function openScheduleModal(item = null, preset = null) {
  $('sched-error').classList.add('hidden');
  $('schedule-modal-title').textContent = item ? `تعديل الرسالة المجدولة #${item.id}` : 'إضافة رسالة مجدولة';
  $('sched-id').value = item?.id || '';
  $('sched-title').value = item?.title || '';
  $('sched-target').value = item?.target_jid || preset?.jid || '';
  $('sched-target-name').value = item?.target_name || preset?.name || '';
  $('sched-type').value = item?.schedule_type || 'once';
  $('sched-run-at').value = toLocalDateTimeInput(item?.run_at || null);
  $('sched-time').value = item?.time_of_day || '09:00';
  $('sched-dom').value = item?.day_of_month || 1;
  $('sched-cron').value = item?.cron_expression || '0 9 * * *';
  $('sched-message').value = item?.message || '';
  $('sched-active').checked = item ? Boolean(item.is_active) : true;
  $('sched-media-file').value = '';
  state.draftMedia.sched = mediaFromRecord(item);
  renderSchedMediaPreview();

  const selectedDays = new Set(String(item?.days_of_week || '6,0,1,2,3').split(',').filter(Boolean));
  document.querySelectorAll('#sched-days-wrap input[type="checkbox"]').forEach((cb) => {
    cb.checked = selectedDays.has(cb.value);
  });

  updateScheduleTypeFields();
  $('schedule-modal').classList.remove('hidden');
}

function openReplyModal(item = null) {
  $('reply-error').classList.add('hidden');
  $('reply-modal-title').textContent = item ? `تعديل الرد السريع #${item.id}` : 'إضافة رد سريع';
  $('reply-id').value = item?.id || '';
  $('reply-trigger').value = item?.trigger_text || '';
  $('reply-match').value = item?.match_type || 'contains';
  $('reply-scope').value = item?.scope || 'private';
  $('reply-priority').value = item?.priority ?? 10;
  $('reply-cooldown').value = item?.cooldown_seconds ?? 30;
  $('reply-text').value = item?.reply_text || '';
  $('reply-active').checked = item ? Boolean(item.is_active) : true;
  $('reply-media-file').value = '';
  state.draftMedia.reply = mediaFromRecord(item);
  renderReplyMediaPreview();
  $('reply-modal').classList.remove('hidden');
}

function closeModal(id) {
  $(id)?.classList.add('hidden');
}

// ==========================================
// Real-time SSE & Data Loading
// ==========================================
function connectEvents() {
  if (state.eventSource) {
    state.eventSource.close();
  }
  const es = new EventSource('/api/events');
  state.eventSource = es;

  es.onmessage = (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      if (msg.type === 'whatsapp') {
        state.whatsapp = msg.payload;
        renderConnection();
      } else if (msg.type === 'stats') {
        state.stats = msg.payload;
        renderStats();
      } else if (msg.type === 'settings') {
        state.settings = msg.payload;
        renderStats();
        renderSettingsForm();
      } else if (msg.type === 'schedules') {
        state.schedules = msg.payload;
        renderSchedules();
        renderOverviewLists();
      } else if (msg.type === 'quickReplies') {
        state.quickReplies = msg.payload;
        renderReplies();
      } else if (msg.type === 'messageLog') {
        state.logs.unshift(msg.payload);
        if (state.logs.length > 200) state.logs.length = 200;
        renderOverviewLists();
        if (state.view === 'logs' && state.logTab === 'messages') renderLogs();
      } else if (msg.type === 'log') {
        state.activity.unshift(msg.payload);
        if (state.activity.length > 200) state.activity.length = 200;
        if (state.view === 'logs' && state.logTab === 'activity') renderLogs();
      } else if (msg.type === 'contacts') {
        api('/api/contacts').then((list) => {
          state.contacts = list;
          renderContacts();
        }).catch(() => {});
      }
    } catch {
      // ignore malformed event
    }
  };
}

async function loadOverview() {
  const data = await api('/api/overview');
  state.whatsapp = data.whatsapp;
  state.stats = data.stats;
  state.settings = data.settings;
  state.schedules = data.schedules;
  state.quickReplies = data.quickReplies;
  state.contacts = data.contacts;
  state.logs = data.logs;
  state.activity = data.activity;
  state.aiCooldowns = data.aiCooldowns || {};
  state.aiKnowledge = Array.isArray(data.aiKnowledge) ? data.aiKnowledge : [];
  state.pendingQuestions = Array.isArray(data.pendingQuestions) ? data.pendingQuestions : [];
  if (data.maxUploadMb) {
    state.maxUploadMb = data.maxUploadMb;
    if ($('max-upload-label')) $('max-upload-label').textContent = data.maxUploadMb;
  }
  $('security-warning').classList.toggle('hidden', !data.exposedWarning);
  renderSettingsForm();
  renderCoach();
  renderAll();
  connectEvents();
}

// ==========================================
// Event Listeners
// ==========================================
function bindEvents() {
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => setView(btn.dataset.view));
  });
  document.querySelectorAll('[data-goto]').forEach((btn) => {
    btn.addEventListener('click', () => setView(btn.dataset.goto));
  });
  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
  });
  document.querySelectorAll('.modal').forEach((modal) => {
    modal.addEventListener('click', (e) => {
      if (e.target === modal) modal.classList.add('hidden');
    });
  });

  $('sidebar-open-btn').addEventListener('click', openSidebar);
  $('sidebar-close-btn').addEventListener('click', closeSidebar);
  $('sidebar-backdrop').addEventListener('click', closeSidebar);

  // Login
  $('login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ password: $('login-password').value }),
      });
      hideLoginOverlay();
      $('logout-btn').classList.remove('hidden');
      await loadOverview();
    } catch (err) {
      $('login-error').textContent = err.message;
      $('login-error').classList.remove('hidden');
    }
  });

  $('logout-btn').addEventListener('click', async () => {
    await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
    state.eventSource?.close();
    showLoginOverlay();
  });

  // Topbar actions
  $('global-bot-toggle').addEventListener('click', async () => {
    try {
      const next = !state.settings.bot_paused;
      const updated = await api('/api/settings', {
        method: 'PUT',
        body: JSON.stringify({ bot_paused: next }),
      });
      state.settings = updated;
      renderStats();
      toast(next ? 'تم إيقاف الردود التلقائية مؤقتًا' : 'تم تشغيل الردود التلقائية', next ? 'info' : 'success');
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  $('quick-new-schedule-btn').addEventListener('click', () => openScheduleModal());
  $('new-schedule-btn').addEventListener('click', () => openScheduleModal());
  $('new-reply-btn').addEventListener('click', () => openReplyModal());

  // WhatsApp Controls
  $('wa-reconnect-btn').addEventListener('click', async () => {
    try {
      await api('/api/whatsapp/reconnect', { method: 'POST' });
      toast('جارٍ إعادة الاتصال بواتساب...', 'info');
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  const syncGroupsHandler = async () => {
    try {
      const res = await api('/api/whatsapp/sync-groups', { method: 'POST' });
      state.contacts = res.contacts;
      renderContacts();
      toast(`تمت مزامنة ${res.count} جروب بنجاح`, 'success');
    } catch (err) {
      toast(err.message, 'error');
    }
  };
  $('wa-sync-groups-btn').addEventListener('click', syncGroupsHandler);
  $('contacts-sync-btn').addEventListener('click', syncGroupsHandler);

  $('wa-reset-btn').addEventListener('click', async () => {
    if (!confirm('متأكد إنك عاوز تمسح الجلسة الحالية وتربط رقم واتساب جديد؟')) return;
    try {
      await api('/api/whatsapp/reset-session', { method: 'POST' });
      toast('تم مسح الجلسة — امسح QR أو اطلب كود ربط الهاتف', 'info');
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  // Phone Pairing Code (ideal for running on the same mobile phone)
  $('pairing-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const phone = $('pairing-phone-input').value.trim();
    if (!phone) {
      toast('اكتب رقم واتساب بتاعك الأول (مثال: 01012345678)', 'error');
      return;
    }
    const btn = $('pairing-request-btn');
    btn.disabled = true;
    btn.textContent = 'جارٍ الطلب...';
    try {
      const res = await api('/api/whatsapp/pairing-code', {
        method: 'POST',
        body: JSON.stringify({ phone }),
      });
      state.whatsapp = res.state || state.whatsapp;
      renderConnection();
      toast(`تم توليد كود الربط: ${res.formattedCode}`, 'success');
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = 'طلب كود الربط';
    }
  });

  $('pairing-copy-btn').addEventListener('click', async () => {
    const code = $('pairing-code-value').textContent.trim();
    if (!code || code === '----') return;
    try {
      await navigator.clipboard.writeText(code.replace(/-/g, ''));
      toast('تم نسخ كود الربط (بدون شرطة) — الصقه في واتساب فورًا', 'success');
    } catch {
      toast(`الكود: ${code} — انسخه يدويًا`, 'info');
    }
  });

  // Shared media upload binding helper
  const bindMediaUpload = (inputId, draftKey, renderFn) => {
    $(inputId).addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        toast('جارٍ رفع الملف...', 'info');
        const uploaded = await uploadMediaFile(file);
        state.draftMedia[draftKey] = uploaded;
        renderFn();
        toast(`تم إرفاق ${uploaded.media_type === 'video' ? 'الفيديو' : 'الصورة'} بنجاح`, 'success');
      } catch (err) {
        e.target.value = '';
        toast(err.message, 'error');
      }
    });
  };
  bindMediaUpload('quick-send-file', 'quickSend', renderQuickSendMediaPreview);
  bindMediaUpload('sched-media-file', 'sched', renderSchedMediaPreview);
  bindMediaUpload('reply-media-file', 'reply', renderReplyMediaPreview);
  bindMediaUpload('welcome-media-file', 'welcome', renderWelcomeMediaPreview);

  // Quick test send
  $('quick-send-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const message = $('quick-send-message').value.trim();
    const media = state.draftMedia.quickSend;
    if (!message && !media?.media_path) {
      toast('اكتب نص الرسالة أو أرفق صورة/فيديو أولًا', 'error');
      return;
    }
    try {
      await api('/api/whatsapp/send-test', {
        method: 'POST',
        body: JSON.stringify({
          target: $('quick-send-target').value,
          message,
          ...mediaPayloadFromDraft(media),
          cleanup_media: Boolean(media?.media_path),
        }),
      });
      $('quick-send-message').value = '';
      $('quick-send-file').value = '';
      state.draftMedia.quickSend = null;
      renderQuickSendMediaPreview();
      toast('تم إرسال الرسالة التجريبية بنجاح', 'success');
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  // Schedule filters & form
  $('schedule-filters').addEventListener('click', (e) => {
    const btn = e.target.closest('.pill');
    if (!btn) return;
    state.scheduleFilter = btn.dataset.filter;
    document.querySelectorAll('#schedule-filters .pill').forEach((p) => p.classList.toggle('active', p === btn));
    renderSchedules();
  });

  $('sched-type').addEventListener('change', updateScheduleTypeFields);

  $('schedule-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('sched-error').classList.add('hidden');
    const id = $('sched-id').value;
    const days = [...document.querySelectorAll('#sched-days-wrap input:checked')].map((el) => Number(el.value));
    const payload = {
      title: $('sched-title').value.trim(),
      target: $('sched-target').value.trim(),
      target_name: $('sched-target-name').value.trim(),
      schedule_type: $('sched-type').value,
      run_at: $('sched-run-at').value,
      time_of_day: $('sched-time').value,
      days_of_week: days,
      day_of_month: Number($('sched-dom').value) || 1,
      cron_expression: $('sched-cron').value.trim(),
      message: $('sched-message').value.trim(),
      ...mediaPayloadFromDraft(state.draftMedia.sched),
      is_active: $('sched-active').checked,
    };

    try {
      if (id) {
        await api(`/api/schedules/${id}`, { method: 'PUT', body: JSON.stringify(payload) });
        toast('تم تحديث الرسالة المجدولة', 'success');
      } else {
        await api('/api/schedules', { method: 'POST', body: JSON.stringify(payload) });
        toast('تمت إضافة الرسالة المجدولة بنجاح', 'success');
      }
      closeModal('schedule-modal');
    } catch (err) {
      $('sched-error').textContent = err.message;
      $('sched-error').classList.remove('hidden');
    }
  });

  $('schedules-list').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-action]');
    if (!btn) return;
    const id = Number(btn.dataset.id);
    const item = state.schedules.find((s) => Number(s.id) === id);
    if (!item) return;

    try {
      if (btn.dataset.action === 'edit-sched') {
        openScheduleModal(item);
      } else if (btn.dataset.action === 'toggle-sched') {
        await api(`/api/schedules/${id}/toggle`, { method: 'PATCH', body: JSON.stringify({ is_active: !item.is_active }) });
        toast(item.is_active ? 'تم إيقاف الجدولة مؤقتًا' : 'تم تفعيل الجدولة', 'info');
      } else if (btn.dataset.action === 'send-now') {
        await api(`/api/schedules/${id}/send-now`, { method: 'POST' });
        toast('تم إرسال الرسالة فورًا', 'success');
      } else if (btn.dataset.action === 'delete-sched') {
        if (!confirm('متأكد من حذف الرسالة المجدولة؟')) return;
        await api(`/api/schedules/${id}`, { method: 'DELETE' });
        toast('تم حذف الرسالة المجدولة', 'info');
      }
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  // Quick Replies form & actions
  $('reply-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('reply-error').classList.add('hidden');
    const id = $('reply-id').value;
    const payload = {
      trigger_text: $('reply-trigger').value.trim(),
      match_type: $('reply-match').value,
      scope: $('reply-scope').value,
      priority: Number($('reply-priority').value) || 0,
      cooldown_seconds: Number($('reply-cooldown').value) || 0,
      reply_text: $('reply-text').value.trim(),
      ...mediaPayloadFromDraft(state.draftMedia.reply),
      is_active: $('reply-active').checked,
    };

    try {
      if (id) {
        await api(`/api/quick-replies/${id}`, { method: 'PUT', body: JSON.stringify(payload) });
        toast('تم تعديل الرد السريع', 'success');
      } else {
        await api('/api/quick-replies', { method: 'POST', body: JSON.stringify(payload) });
        toast('تمت إضافة الرد السريع', 'success');
      }
      closeModal('reply-modal');
    } catch (err) {
      $('reply-error').textContent = err.message;
      $('reply-error').classList.remove('hidden');
    }
  });

  $('replies-list').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-action]');
    if (!btn) return;
    const id = Number(btn.dataset.id);
    const item = state.quickReplies.find((r) => Number(r.id) === id);
    if (!item) return;

    try {
      if (btn.dataset.action === 'edit-reply') {
        openReplyModal(item);
      } else if (btn.dataset.action === 'toggle-reply') {
        await api(`/api/quick-replies/${id}/toggle`, { method: 'PATCH', body: JSON.stringify({ is_active: !item.is_active }) });
        toast(item.is_active ? 'تم تعطيل الرد السريع' : 'تم تفعيل الرد السريع', 'info');
      } else if (btn.dataset.action === 'delete-reply') {
        if (!confirm('متأكد من حذف هذا الرد السريع؟')) return;
        await api(`/api/quick-replies/${id}`, { method: 'DELETE' });
        toast('تم حذف الرد السريع', 'info');
      }
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  // Reply Simulator
  $('simulator-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const out = $('simulator-result');
    out.classList.remove('hidden');
    out.innerHTML = 'جارٍ الاختبار...';
    try {
      const res = await api('/api/quick-replies/simulate', {
        method: 'POST',
        body: JSON.stringify({
          sender_name: $('sim-name').value.trim(),
          text: $('sim-text').value.trim(),
          is_group: $('sim-group').checked,
        }),
      });
      if (!res.actions || !res.actions.length) {
        if (res.reason === 'personal_request') {
          const kw = res.matchedSkipKeyword ? ` (الكلمة: <code>${escapeHtml(res.matchedSkipKeyword)}</code>)` : '';
          out.innerHTML = `<span class="badge badge-warn">تم التخطي — طلب/أمر شخصي</span><div style="margin-top:6px">البوت مش هيرد على الرسالة دي لأنها فيها طلب أو أمر موجه لك شخصيًا${kw}.</div>`;
        } else if (res.reason === 'ai_skipped_personal') {
          out.innerHTML = `<span class="badge badge-warn">تم التخطي — بالذكاء الاصطناعي</span><div style="margin-top:6px">الذكاء الاصطناعي اعتبر الرسالة أمرًا أو طلبًا شخصيًا موجهًا لك فاختار عدم الرد.</div>`;
        } else {
          out.innerHTML = `<div>مفيش قاعدة مطابقة للرسالة دي (السبب: <code>${escapeHtml(res.reason)}</code>).</div>`;
        }
        return;
      }
      out.innerHTML = res.actions
        .map((a) => {
          const mediaHtml = a.media?.path
            ? a.media.type === 'video'
              ? `<video class="sim-media" src="/api/media/${encodeURIComponent(a.media.path)}" controls></video>`
              : `<img class="sim-media" src="/api/media/${encodeURIComponent(a.media.path)}" alt="مرفق الرد" />`
            : '';
          return `
        <div>
          <span class="badge badge-success">${escapeHtml(SOURCE_LABELS[a.source] || a.source)}</span>
          ${mediaHtml}
          ${a.text ? `<div class="sim-bubble" style="margin-top:6px">${escapeHtml(a.text)}</div>` : ''}
        </div>`;
        })
        .join('');
    } catch (err) {
      out.innerHTML = `<div class="form-error">${escapeHtml(err.message)}</div>`;
    }
  });

  // Settings form
  $('set-welcome-mode').addEventListener('change', () => {
    $('welcome-hours-wrap').classList.toggle('hidden', $('set-welcome-mode').value !== 'cooldown');
  });
  $('set-ai-provider').addEventListener('change', updateAiProviderVisibility);

  $('settings-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const wMedia = state.draftMedia.welcome;
    const payload = {
      welcome_enabled: $('set-welcome-enabled').checked,
      welcome_mode: $('set-welcome-mode').value,
      welcome_cooldown_hours: Number($('set-welcome-hours').value) || 24,
      welcome_scope: $('set-welcome-scope').value,
      welcome_message: $('set-welcome-message').value,
      welcome_media_path: wMedia?.media_path || '',
      welcome_media_type: wMedia?.media_type || '',
      welcome_media_name: wMedia?.media_name || '',
      welcome_media_mime: wMedia?.media_mime || '',
      timezone: $('set-timezone').value,
      default_country_code: $('set-country-code').value.trim(),
      global_cooldown_seconds: Number($('set-global-cooldown').value) || 0,
      reply_delay_seconds: (() => {
        const raw = Number($('set-reply-delay-value').value);
        const unit = $('set-reply-delay-unit').value;
        if (!Number.isFinite(raw) || raw < 0) return 240;
        const secs = unit === 'minutes' ? Math.round(raw * 60) : Math.round(raw);
        return Math.max(0, Math.min(7200, secs));
      })(),
      reply_gap_min_seconds: Math.max(0, Math.min(300, Number($('set-gap-min').value) || 0)),
      reply_gap_max_seconds: Math.max(0, Math.min(300, Number($('set-gap-max').value) || 0)),
      delay_applies_to: $('set-delay-applies-to').value,
      skip_personal_requests: $('set-skip-personal').checked,
      skip_keywords: $('set-skip-keywords').value,
      quick_replies_enabled: $('set-qr-enabled').checked,
      ignore_groups_for_auto_reply: $('set-ignore-groups').checked,
      commands_enabled: $('set-commands-enabled').checked,
      ignored_jids: $('set-ignored-jids').value,
      ai_enabled: $('set-ai-enabled').checked,
      ai_provider: $('set-ai-provider').value,
      ai_fallback_order: state.aiFallbackOrder,
      ai_scope: $('set-ai-scope').value,
      ai_cooldown_seconds: Number($('set-ai-cooldown').value) || 0,
      ai_max_history: Number($('set-ai-history').value) || 0,
      ai_fallback_only: $('set-ai-fallback').checked,
      ai_system_prompt: $('set-ai-prompt').value,
      groq_model: $('set-groq-model').value.trim(),
      openrouter_model: $('set-openrouter-model').value.trim(),
      gemini_model: $('set-gemini-model').value.trim(),
      openai_base_url: $('set-openai-url').value.trim(),
      openai_model: $('set-openai-model').value.trim(),
    };
    const grKey = $('set-groq-key').value.trim();
    const orKey = $('set-openrouter-key').value.trim();
    const gKey = $('set-gemini-key').value.trim();
    const oKey = $('set-openai-key').value.trim();
    if (grKey) payload.groq_api_key = grKey;
    if (orKey) payload.openrouter_api_key = orKey;
    if (gKey) payload.gemini_api_key = gKey;
    if (oKey) payload.openai_api_key = oKey;

    try {
      state.settings = await api('/api/settings', { method: 'PUT', body: JSON.stringify(payload) });
      state.aiCooldowns = {};
      renderSettingsForm();
      renderStats();
      toast('تم حفظ كل الإعدادات بنجاح', 'success');
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  async function runAiTest(provider = null) {
    const out = $('ai-test-result');
    out.classList.remove('hidden');
    out.textContent = provider
      ? `جارٍ تجربة ${AI_PROVIDER_LABELS[provider] || provider}...`
      : 'جارٍ تجربة سلسلة الذكاء الاصطناعي التلقائية...';
    try {
      const res = await api('/api/ai/test', {
        method: 'POST',
        body: JSON.stringify({
          message: 'أهلاً، ممكن تقولي تفاصيل الخدمة والمواعيد؟',
          ...(provider ? { provider } : {}),
        }),
      });
      if (res.aiCooldowns) {
        state.aiCooldowns = res.aiCooldowns;
        renderAiChain();
      }
      const provLabel = AI_PROVIDER_LABELS[res.provider] || res.provider || 'AI';
      const failedAttempts = (res.attempts || []).filter((a) => a.status !== 'ok');
      const fallbackNote = failedAttempts.length
        ? `<div class="muted" style="margin-top:4px">تم التحويل تلقائيًا بعد تعذر: ${failedAttempts.map((a) => escapeHtml(AI_PROVIDER_LABELS[a.provider] || a.provider)).join('، ')}</div>`
        : '';
      out.innerHTML = `<span class="badge badge-success">رد عبر ${escapeHtml(provLabel)} (${escapeHtml(res.model || '')})</span>${fallbackNote}<div class="sim-bubble" style="margin-top:6px">${escapeHtml(res.reply || '(رد فارغ)')}</div>`;
    } catch (err) {
      out.innerHTML = `<div class="form-error">${escapeHtml(err.message)}</div>`;
    }
  }

  $('test-ai-btn').addEventListener('click', () => runAiTest(null));

  $('settings-form').addEventListener('click', async (e) => {
    const moveBtn = e.target.closest('button[data-move-chain]');
    if (moveBtn) {
      const provider = moveBtn.dataset.provider;
      const dir = moveBtn.dataset.moveChain;
      const idx = state.aiFallbackOrder.indexOf(provider);
      const target = dir === 'up' ? idx - 1 : idx + 1;
      if (idx >= 0 && target >= 0 && target < state.aiFallbackOrder.length) {
        const copy = [...state.aiFallbackOrder];
        [copy[idx], copy[target]] = [copy[target], copy[idx]];
        state.aiFallbackOrder = copy;
        renderAiChain();
      }
      return;
    }

    const testBtn = e.target.closest('button[data-test-provider]');
    if (testBtn) {
      await runAiTest(testBtn.dataset.testProvider);
      return;
    }

    const clearBtn = e.target.closest('button[data-clear-provider]');
    if (clearBtn) {
      const provider = clearBtn.dataset.clearProvider;
      const label = AI_PROVIDER_LABELS[provider] || provider;
      if (!confirm(`متأكد من مسح مفتاح ${label} المحفوظ؟`)) return;
      try {
        const body = { [`clear_${provider}_key`]: true };
        state.settings = await api('/api/settings', { method: 'PUT', body: JSON.stringify(body) });
        delete state.aiCooldowns[provider];
        renderSettingsForm();
        toast(`تم مسح مفتاح ${label}`, 'info');
      } catch (err) {
        toast(err.message, 'error');
      }
    }
  });

  // Commands & Contacts
  $('commands-cheatsheet').addEventListener('click', async (e) => {
    const row = e.target.closest('.command-row');
    if (!row) return;
    try {
      await navigator.clipboard.writeText(row.dataset.copy);
      toast(`تم نسخ: ${row.dataset.copy}`, 'success');
    } catch {
      toast('تعذر النسخ التلقائي — انسخه يدويًا', 'info');
    }
  });

  $('contacts-search').addEventListener('input', (e) => {
    state.contactsSearch = e.target.value;
    renderContacts();
  });

  $('contacts-list').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-action="schedule-for"]');
    if (!btn) return;
    openScheduleModal(null, { jid: btn.dataset.jid, name: btn.dataset.name });
  });

  // Logs tabs & filters
  $('log-tabs').addEventListener('click', (e) => {
    const btn = e.target.closest('.pill');
    if (!btn) return;
    state.logTab = btn.dataset.logtab;
    document.querySelectorAll('#log-tabs .pill').forEach((p) => p.classList.toggle('active', p === btn));
    renderLogs();
  });

  $('log-source-filters').addEventListener('click', (e) => {
    const btn = e.target.closest('.pill');
    if (!btn) return;
    state.logSourceFilter = btn.dataset.source;
    document.querySelectorAll('#log-source-filters .pill').forEach((p) => p.classList.toggle('active', p === btn));
    renderLogs();
  });

  // Delay quick presets
  $('delay-presets')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-delay-sec]');
    if (!btn) return;
    const secs = Number(btn.dataset.delaySec) || 0;
    if (secs > 0 && secs % 60 === 0) {
      $('set-reply-delay-unit').value = 'minutes';
      $('set-reply-delay-value').value = secs / 60;
    } else {
      $('set-reply-delay-unit').value = 'seconds';
      $('set-reply-delay-value').value = secs;
    }
    toast(`تم ضبط التأخير على ${btn.textContent.trim()} — اضغط «حفظ كل الإعدادات»`, 'info');
  });

  // AI Coach chat
  $('coach-clear-chat-btn')?.addEventListener('click', () => {
    state.coachHistory = [];
    $('coach-chat-log').innerHTML =
      '<div class="coach-msg coach-bot">أهلًا يا باشا! قولي تفاصيل شغلك أو أي سؤال ممكن ييجي على واتساب وإزاي عاوزني أرد عليه، وأنا هحفظه وأتعلمه فورًا.</div>';
  });

  $('coach-mic-btn')?.addEventListener('click', () => {
    startArabicVoiceInput($('coach-chat-input'), $('coach-mic-btn'));
  });

  $('kb-mic-btn')?.addEventListener('click', () => {
    startArabicVoiceInput($('kb-answer'), $('kb-mic-btn'));
  });

  $('coach-chat-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = $('coach-chat-input');
    const msg = input.value.trim();
    if (!msg) return;
    input.value = '';
    appendCoachMessage('user', msg);
    const sendBtn = $('coach-send-btn');
    sendBtn.disabled = true;
    try {
      const res = await api('/api/ai/coach', {
        method: 'POST',
        body: JSON.stringify({ message: msg, history: state.coachHistory }),
      });
      state.coachHistory.push({ role: 'user', content: msg });
      state.coachHistory.push({ role: 'assistant', content: res.reply || '' });
      if (state.coachHistory.length > 16) state.coachHistory = state.coachHistory.slice(-16);
      appendCoachMessage('bot', res.reply || 'تمام، تم التحديث.');
      if (Array.isArray(res.saved) && res.saved.length > 0) {
        state.aiKnowledge = [...res.saved, ...state.aiKnowledge];
        renderCoach();
        toast(`اتحفظت ${res.saved.length} معلومة جديدة في ذاكرة البوت ✓`, 'success');
      }
    } catch (err) {
      appendCoachMessage('bot', `حصل خطأ: ${err.message}`);
    } finally {
      sendBtn.disabled = false;
    }
  });

  // Knowledge base direct form
  $('knowledge-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const question = $('kb-question').value.trim();
    const answer = $('kb-answer').value.trim();
    if (!answer) return;
    try {
      const created = await api('/api/ai/knowledge', {
        method: 'POST',
        body: JSON.stringify({ question, answer }),
      });
      state.aiKnowledge.unshift(created);
      $('kb-question').value = '';
      $('kb-answer').value = '';
      renderCoach();
      toast('تم حفظ المعلومة وتعلّمها فورًا ✓', 'success');
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  // Knowledge base delete
  $('knowledge-list')?.addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-del-kb]');
    if (!btn) return;
    const id = Number(btn.dataset.delKb);
    try {
      await api(`/api/ai/knowledge/${id}`, { method: 'DELETE' });
      state.aiKnowledge = state.aiKnowledge.filter((k) => Number(k.id) !== id);
      renderCoach();
      toast('تم حذف المعلومة', 'info');
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  // Pending questions answer / dismiss
  $('pending-questions-list')?.addEventListener('click', async (e) => {
    const ansBtn = e.target.closest('button[data-answer-pq]');
    if (ansBtn) {
      const id = Number(ansBtn.dataset.answerPq);
      const input = $(`pq-ans-${id}`);
      const answer = input?.value?.trim() || '';
      if (!answer) {
        toast('اكتب الإجابة الأول قبل الحفظ', 'error');
        return;
      }
      try {
        const res = await api(`/api/ai/pending-questions/${id}/answer`, {
          method: 'POST',
          body: JSON.stringify({ answer }),
        });
        state.pendingQuestions = state.pendingQuestions.filter((q) => Number(q.id) !== id);
        if (res.knowledge) state.aiKnowledge.unshift(res.knowledge);
        renderCoach();
        renderStats();
        toast('البوت حفظ الإجابة وهيرد بيها تلقائيًا بعد كده ✓', 'success');
      } catch (err) {
        toast(err.message, 'error');
      }
      return;
    }
    const disBtn = e.target.closest('button[data-dismiss-pq]');
    if (disBtn) {
      const id = Number(disBtn.dataset.dismissPq);
      try {
        await api(`/api/ai/pending-questions/${id}/dismiss`, { method: 'POST' });
        state.pendingQuestions = state.pendingQuestions.filter((q) => Number(q.id) !== id);
        renderCoach();
        renderStats();
        toast('تم تجاهل السؤال', 'info');
      } catch (err) {
        toast(err.message, 'error');
      }
    }
  });
}

function appendCoachMessage(role, text) {
  const log = $('coach-chat-log');
  if (!log) return;
  const div = document.createElement('div');
  div.className = `coach-msg ${role === 'user' ? 'coach-user' : 'coach-bot'}`;
  div.textContent = text;
  log.appendChild(div);
  log.scrollTop = log.scrollHeight;
}

function startArabicVoiceInput(targetInput, btn) {
  const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRec) {
    toast('الإملاء الصوتي غير مدعوم في المتصفح ده — استخدم مايك الكيبورد في موبايلك.', 'info');
    return;
  }
  const rec = new SpeechRec();
  rec.lang = 'ar-EG';
  rec.interimResults = false;
  rec.maxAlternatives = 1;
  const origLabel = btn.textContent;
  btn.textContent = '🔴 جارٍ الاستماع...';
  btn.disabled = true;
  rec.onresult = (event) => {
    const transcript = event.results?.[0]?.[0]?.transcript || '';
    if (transcript) {
      targetInput.value = targetInput.value ? `${targetInput.value} ${transcript}` : transcript;
      targetInput.focus();
    }
  };
  rec.onerror = () => {
    toast('تعذر سماع الصوت — جرّب تاني أو استخدم مايك الكيبورد.', 'error');
  };
  rec.onend = () => {
    btn.textContent = origLabel;
    btn.disabled = false;
  };
  rec.start();
}

function renderCoach() {
  const pqList = $('pending-questions-list');
  const kbList = $('knowledge-list');
  if ($('nav-coach-count')) $('nav-coach-count').textContent = state.pendingQuestions.length;
  if ($('pending-questions-badge')) $('pending-questions-badge').textContent = state.pendingQuestions.length;

  if (pqList) {
    if (!state.pendingQuestions.length) {
      pqList.innerHTML = '<div class="muted">مفيش أسئلة معلّقة دلوقتي — أول ما حد يسأل سؤال جديد البوت معرفوش هيظهرلك هنا.</div>';
    } else {
      pqList.innerHTML = state.pendingQuestions
        .map(
          (q) => `
        <div class="coach-item">
          <div class="coach-item-head">
            <strong>${escapeHtml(q.question)}</strong>
            <span class="badge badge-neutral">${escapeHtml(q.sender_name || q.chat_jid || 'محادثة')}</span>
          </div>
          <div class="coach-answer-row">
            <input type="text" id="pq-ans-${q.id}" placeholder="اكتب الإجابة عشان البوت يتعلمها..." />
            <button type="button" class="btn btn-primary btn-sm" data-answer-pq="${q.id}">حفظ وتعلّم</button>
            <button type="button" class="btn btn-ghost btn-sm" data-dismiss-pq="${q.id}">تجاهل</button>
          </div>
        </div>`,
        )
        .join('');
    }
  }

  if (kbList) {
    if (!state.aiKnowledge.length) {
      kbList.innerHTML = '<div class="muted">لسه مفيش معلومات محفوظة — اكتب معلومة فوق أو كلّم المدرّب في الشات.</div>';
    } else {
      kbList.innerHTML = state.aiKnowledge
        .map(
          (k) => `
        <div class="coach-item">
          <div class="coach-item-head">
            <div>
              <strong>${escapeHtml(k.question)}</strong>
              <div class="muted" style="margin-top:4px">${escapeHtml(k.answer)}</div>
            </div>
            <button type="button" class="btn btn-danger-ghost btn-sm" data-del-kb="${k.id}">حذف</button>
          </div>
        </div>`,
        )
        .join('');
    }
  }
}

async function init() {
  initTheme();
  renderCommands();
  bindEvents();

  try {
    const auth = await api('/api/auth/status');
    state.authRequired = auth.authRequired;
    if (auth.authRequired && !auth.authenticated) {
      showLoginOverlay();
      return;
    }
    if (auth.authRequired) {
      $('logout-btn').classList.remove('hidden');
    }
    await loadOverview();
  } catch (err) {
    toast(`تعذر تحميل بيانات البوت: ${err.message}`, 'error');
  }
}

init();
