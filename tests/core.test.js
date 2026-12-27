import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  normalizePhoneDigits,
  normalizeTargetJid,
  zonedDateTimeToUtc,
  buildCronExpression,
  computeNextRunIso,
  validateSchedulePayload,
  validateQuickReplyPayload,
} from '../src/validation.js';
import { config } from '../src/config.js';
import { resolveSafeMediaPath } from '../src/media.js';
import {
  initDatabase,
  closeDatabase,
  createQuickReply,
  listQuickReplies,
  createScheduledMessage,
  listScheduledMessages,
  setSettings,
  getPublicSettings,
  getDashboardStats,
} from '../src/db.js';
import { matchQuickReplyRule, matchPersonalRequestKeyword, processIncomingMessage } from '../src/replyEngine.js';
import {
  isAiSkipResponse,
  generateAiReplyDetailed,
  resetAiProviderCooldowns,
  getAiProviderCooldowns,
  getConfiguredAiProviders,
} from '../src/aiService.js';
import { handleSelfChatCommand } from '../src/commands.js';
import { MessageScheduler } from '../src/scheduler.js';
import { WhatsAppService } from '../src/whatsapp.js';
import { createServer } from '../src/server.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'murasil-test-'));
const tmpDb = path.join(tmpDir, 'test.sqlite');
config.uploadsDir = path.join(tmpDir, 'uploads');

before(async () => {
  await initDatabase(tmpDb);
});

after(() => {
  closeDatabase();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('normalizeTargetJid handles Egyptian local, international, and group JIDs', () => {
  assert.equal(normalizeTargetJid('01012345678', '20'), '201012345678@s.whatsapp.net');
  assert.equal(normalizeTargetJid('+20 111 222 3333', '20'), '201112223333@s.whatsapp.net');
  assert.equal(normalizeTargetJid('00966501234567', '20'), '966501234567@s.whatsapp.net');
  assert.equal(normalizeTargetJid('120363012345678901@g.us', '20'), '120363012345678901@g.us');
  assert.throws(() => normalizeTargetJid('abc'));
});

test('zonedDateTimeToUtc converts Africa/Cairo winter time correctly (UTC+2)', () => {
  const dt = zonedDateTimeToUtc('2026-12-28T09:00', 'Africa/Cairo');
  assert.equal(dt.toISOString(), '2026-12-28T07:00:00.000Z');
});

test('buildCronExpression and computeNextRunIso produce valid future timestamps', () => {
  assert.equal(buildCronExpression({ schedule_type: 'daily', time_of_day: '09:30' }), '30 9 * * *');
  assert.equal(
    buildCronExpression({ schedule_type: 'weekly', time_of_day: '14:15', days_of_week: [6, 1, 3] }),
    '15 14 * * 1,3,6',
  );
  const next = computeNextRunIso({
    schedule_type: 'daily',
    cron_expression: '0 9 * * *',
    timezone: 'Africa/Cairo',
  });
  assert.ok(next && new Date(next).getTime() > Date.now());
});

test('Arabic normalization matches quick replies accurately regardless of hamza/taa marbuta', () => {
  const rules = [
    { id: 1, trigger_text: 'إسعار, السعر', match_type: 'contains', scope: 'private', is_active: 1, reply_text: '500 جنيه' },
    { id: 2, trigger_text: 'المواعيد', match_type: 'contains', scope: 'group', is_active: 1, reply_text: '10 ص - 10 م' },
  ];
  assert.equal(matchQuickReplyRule('لو سمحت اسعار الباقات ايه', rules, { isGroup: false })?.id, 1);
  assert.equal(matchQuickReplyRule('المواعيد امتى', rules, { isGroup: false }), null);
  assert.equal(matchQuickReplyRule('المواعيد امتى', rules, { isGroup: true })?.id, 2);
});

test('replyEngine sends welcome + quick reply on first message and respects cooldown', async () => {
  setSettings({
    welcome_enabled: true,
    welcome_mode: 'daily',
    welcome_message: 'أهلًا يا {الاسم}',
    quick_replies_enabled: true,
    global_cooldown_seconds: 60,
    ignore_groups_for_auto_reply: true,
    ai_enabled: false,
  });

  createQuickReply(
    validateQuickReplyPayload({
      trigger_text: 'العنوان, مكانكم',
      match_type: 'contains',
      reply_text: 'مدينة نصر - القاهرة',
      scope: 'private',
      cooldown_seconds: 30,
      priority: 50,
      is_active: true,
    }),
  );

  const first = await processIncomingMessage({
    chatJid: '201000000001@s.whatsapp.net',
    senderName: 'كريم',
    text: 'ممكن أعرف مكانكم فين؟',
    isGroup: false,
  });
  assert.equal(first.actions.length, 2);
  assert.equal(first.actions[0].source, 'welcome');
  assert.equal(first.actions[0].text, 'أهلًا يا كريم');
  assert.equal(first.actions[1].source, 'quick_reply');
  assert.equal(first.actions[1].text, 'مدينة نصر - القاهرة');

  // رسالة فورية بعدها يجب أن تتوقف بسبب فترة التهدئة العامة
  const second = await processIncomingMessage({
    chatJid: '201000000001@s.whatsapp.net',
    senderName: 'كريم',
    text: 'مكانكم فين؟',
    isGroup: false,
  });
  assert.equal(second.actions.length, 0);
  assert.equal(second.reason, 'global_cooldown');
});

test('public settings mask API keys cleanly', () => {
  setSettings({ gemini_api_key: 'secret-test-key-123' });
  const pub = getPublicSettings();
  assert.equal(pub.has_gemini_key, true);
  assert.equal(pub.gemini_api_key, '');
});

test('WhatsApp self-chat commands schedule, list, add reply, and toggle bot', async () => {
  const created = [];
  const fakeScheduler = {
    syncJob: (id) => created.push(id),
    cancelJob: () => {},
  };

  const schedReply = await handleSelfChatCommand('!جدولة 01012345678 | بعد 15 د | رسالة تذكير', {
    scheduler: fakeScheduler,
  });
  assert.match(schedReply, /تمت الجدولة بنجاح/);
  assert.equal(created.length, 1);

  const listReply = await handleSelfChatCommand('!مجدول');
  assert.match(listReply, /رسالة تذكير/);

  const addReply = await handleSelfChatCommand('!اضف_رد الدليفري | متاح توصيل لكل المحافظات');
  assert.match(addReply, /تم إضافة الرد السريع/);
  assert.ok(listQuickReplies().some((r) => r.trigger_text === 'الدليفري'));

  const pauseReply = await handleSelfChatCommand('!ايقاف');
  assert.match(pauseReply, /إيقاف/);
  const resumeReply = await handleSelfChatCommand('!تشغيل');
  assert.match(resumeReply, /تشغيل/);
});

test('MessageScheduler executes due one-time jobs and marks them sent', async () => {
  const sent = [];
  const scheduler = new MessageScheduler({
    isConnected: () => true,
    sendMessage: async (jid, text) => {
      sent.push({ jid, text });
    },
  });

  const payload = validateSchedulePayload({
    title: 'اختبار إرسال فوري',
    target: '01234567890',
    schedule_type: 'once',
    run_at: new Date(Date.now() - 5000).toISOString(),
    message: 'مرحبًا من الاختبار',
    allowPast: true,
    is_active: true,
  });
  const item = createScheduledMessage(payload);

  scheduler.running = true;
  await scheduler.sweepDueJobs();
  scheduler.stop();

  assert.equal(sent.length, 1);
  assert.equal(sent[0].jid, '201234567890@s.whatsapp.net');
  const updated = listScheduledMessages().find((s) => s.id === item.id);
  assert.equal(updated.status, 'sent');
  assert.equal(updated.run_count, 1);
});

test('Express REST API serves health, overview, schedules CRUD, and reply simulator', async () => {
  const fakeWa = {
    status: 'disconnected',
    getState: () => ({ status: 'disconnected', qrDataUrl: null, user: null, lastError: null, reconnectAttempts: 0 }),
    isConnected: () => false,
    connect: async () => {},
    resetSessionAndReconnect: async () => {},
    syncGroups: async () => [],
    sendMessage: async () => {},
  };
  const fakeScheduler = {
    syncJob: () => {},
    cancelJob: () => {},
    executeJob: async () => ({ ok: false, error: 'واتساب غير متصل' }),
  };

  const app = createServer({ whatsapp: fakeWa, scheduler: fakeScheduler });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  try {
    const health = await fetch(`${base}/api/health`).then((r) => r.json());
    assert.equal(health.ok, true);

    const overview = await fetch(`${base}/api/overview`).then((r) => r.json());
    assert.ok(overview.stats.totalSchedules >= 1);
    assert.equal(overview.settings.gemini_api_key, '');

    const sim = await fetch(`${base}/api/quick-replies/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'عندكم دليفري؟', sender_name: 'منى' }),
    }).then((r) => r.json());
    assert.ok(sim.actions.some((a) => a.source === 'quick_reply' && a.text.includes('توصيل')));

    const createRes = await fetch(`${base}/api/schedules`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'API Test',
        target: '01512345678',
        schedule_type: 'daily',
        time_of_day: '10:00',
        message: 'صباح الخير',
      }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.target_jid, '201512345678@s.whatsapp.net');

    const delRes = await fetch(`${base}/api/schedules/${created.id}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);

    // SPA fallback returns index.html
    const html = await fetch(`${base}/unknown-route`).then((r) => r.text());
    assert.match(html, /مُراسِل بوت/);

    assert.ok(getDashboardStats().totalQuickReplies >= 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('normalizePhoneDigits and resolveSafeMediaPath enforce valid phone and safe upload paths', () => {
  assert.equal(normalizePhoneDigits('01012345678', '20'), '201012345678');
  assert.equal(normalizePhoneDigits('+20 12 3456 7890', '20'), '201234567890');
  assert.throws(() => resolveSafeMediaPath('../secret.env'));
  assert.throws(() => resolveSafeMediaPath('sub/file.jpg'));
  assert.ok(resolveSafeMediaPath('12345-test.jpg').startsWith(path.resolve(config.uploadsDir)));
});

test('Media uploads (image & video), pairing code API, media-only schedules/replies, and orphan cleanup work end to end', async () => {
  const sent = [];
  const fakeWa = {
    status: 'disconnected',
    getState: () => ({ status: 'pairing', qrDataUrl: null, pairingCode: 'ABCD-EFGH', pairingPhone: '201012345678', user: null, lastError: null, reconnectAttempts: 0 }),
    isConnected: () => true,
    connect: async () => {},
    resetSessionAndReconnect: async () => {},
    syncGroups: async () => [],
    requestPairingCode: async (phone) => ({ code: 'ABCDEFGH', formattedCode: 'ABCD-EFGH', phone: normalizePhoneDigits(phone, '20') }),
    sendMessage: async (jid, text, opts) => {
      sent.push({ jid, text, media: opts?.media || null });
    },
  };
  const scheduler = new MessageScheduler({
    isConnected: () => true,
    sendMessage: (jid, text, opts) => fakeWa.sendMessage(jid, text, opts),
  });
  scheduler.running = true;

  const app = createServer({ whatsapp: fakeWa, scheduler });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1) Pairing Code endpoint
    const pairRes = await fetch(`${base}/api/whatsapp/pairing-code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '01012345678' }),
    }).then((r) => r.json());
    assert.equal(pairRes.ok, true);
    assert.equal(pairRes.formattedCode, 'ABCD-EFGH');
    assert.equal(pairRes.phone, '201012345678');

    // 2) Reject non-image/video file uploads
    const badFd = new FormData();
    badFd.append('file', new Blob(['hello'], { type: 'text/plain' }), 'bad.txt');
    const badRes = await fetch(`${base}/api/media/upload`, { method: 'POST', body: badFd });
    assert.equal(badRes.status, 400);

    // 3) Upload a valid PNG image
    const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);
    const imgFd = new FormData();
    imgFd.append('file', new Blob([pngBytes], { type: 'image/png' }), 'offer.png');
    const imgRes = await fetch(`${base}/api/media/upload`, { method: 'POST', body: imgFd });
    assert.equal(imgRes.status, 201);
    const imgMeta = await imgRes.json();
    assert.equal(imgMeta.media_type, 'image');
    assert.ok(fs.existsSync(resolveSafeMediaPath(imgMeta.media_path)));

    // Serve uploaded image with nosniff
    const getImg = await fetch(`${base}${imgMeta.media_url}`);
    assert.equal(getImg.status, 200);
    assert.equal(getImg.headers.get('x-content-type-options'), 'nosniff');

    // 4) Upload a valid MP4 video and create media-only scheduled message
    const vidFd = new FormData();
    vidFd.append('file', new Blob([Buffer.from('00000018ftypmp42', 'utf8')], { type: 'video/mp4' }), 'promo.mp4');
    const vidRes = await fetch(`${base}/api/media/upload`, { method: 'POST', body: vidFd });
    assert.equal(vidRes.status, 201);
    const vidMeta = await vidRes.json();
    assert.equal(vidMeta.media_type, 'video');

    const schedRes = await fetch(`${base}/api/schedules`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'فيديو ترويجي',
        target: '01099887766',
        schedule_type: 'once',
        run_at: new Date(Date.now() + 60_000).toISOString(),
        message: '',
        media_path: vidMeta.media_path,
        media_type: vidMeta.media_type,
        media_name: vidMeta.media_name,
        media_mime: vidMeta.media_mime,
      }),
    });
    assert.equal(schedRes.status, 201);
    const createdSched = await schedRes.json();
    assert.equal(createdSched.media_type, 'video');

    // Send now executes with media object intact
    const sendNowRes = await fetch(`${base}/api/schedules/${createdSched.id}/send-now`, { method: 'POST' });
    assert.equal(sendNowRes.status, 200);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].media?.path, vidMeta.media_path);
    assert.equal(sent[0].media?.type, 'video');

    // Deleting schedule cleans up unreferenced video file
    await fetch(`${base}/api/schedules/${createdSched.id}`, { method: 'DELETE' });
    assert.equal(fs.existsSync(resolveSafeMediaPath(vidMeta.media_path)), false);

    // 5) Media-only quick reply works in simulator and returns media metadata
    const qrRes = await fetch(`${base}/api/quick-replies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        trigger_text: 'كتالوج',
        match_type: 'contains',
        reply_text: '',
        media_path: imgMeta.media_path,
        media_type: imgMeta.media_type,
        media_name: imgMeta.media_name,
        media_mime: imgMeta.media_mime,
        is_active: true,
      }),
    });
    assert.equal(qrRes.status, 201);
    const createdQr = await qrRes.json();

    const sim = await fetch(`${base}/api/quick-replies/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'ممكن الكتالوج؟', sender_name: 'سارة' }),
    }).then((r) => r.json());
    assert.ok(sim.actions.some((a) => a.source === 'quick_reply' && a.media?.path === imgMeta.media_path));

    // Delete quick reply cleans up image file
    await fetch(`${base}/api/quick-replies/${createdQr.id}`, { method: 'DELETE' });
    assert.equal(fs.existsSync(resolveSafeMediaPath(imgMeta.media_path)), false);
  } finally {
    scheduler.stop();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('personal request skip filter and AI [SKIP] sentinel suppress auto-replies properly', async () => {
  const pubDefaults = getPublicSettings();
  assert.equal(pubDefaults.reply_delay_minutes, 4);
  assert.equal(pubDefaults.delay_applies_to, 'all');
  assert.equal(pubDefaults.skip_personal_requests, true);
  assert.ok(Array.isArray(pubDefaults.skip_keywords) && pubDefaults.skip_keywords.length >= 10);

  assert.equal(matchPersonalRequestKeyword('كلمني ضروري لما تفضى', pubDefaults.skip_keywords), 'كلمني');
  assert.equal(matchPersonalRequestKeyword('هات معاك عيش وانت راجع', pubDefaults.skip_keywords), 'هات معاك');
  assert.equal(matchPersonalRequestKeyword('ممكن تحولى المبلغ؟', pubDefaults.skip_keywords), 'حولي');
  assert.equal(matchPersonalRequestKeyword('السعر كام لو سمحت؟', pubDefaults.skip_keywords), null);

  assert.equal(isAiSkipResponse('[SKIP]'), true);
  assert.equal(isAiSkipResponse('  [skip]  '), true);
  assert.equal(isAiSkipResponse('السعر 500 جنيه'), false);

  setSettings({
    welcome_enabled: true,
    quick_replies_enabled: true,
    skip_personal_requests: true,
    global_cooldown_seconds: 0,
  });

  // Even when a quick reply keyword ('العنوان') appears alongside a personal request ('كلمني'), skip everything
  const skipped = await processIncomingMessage({
    chatJid: '201000000099@s.whatsapp.net',
    senderName: 'أحمد',
    text: 'ابعتلي العنوان وكلمني ضروري',
    isGroup: false,
  });
  assert.equal(skipped.actions.length, 0);
  assert.equal(skipped.reason, 'personal_request');
  assert.ok(skipped.matchedSkipKeyword);

  // mode: 'ai_only' does not return quick reply or welcome actions
  const aiOnlyRes = await processIncomingMessage({
    chatJid: '201000000098@s.whatsapp.net',
    senderName: 'أحمد',
    text: 'مكانكم فين؟',
    isGroup: false,
    mode: 'ai_only',
    skipQuickReplyCheck: true,
  });
  assert.equal(aiOnlyRes.actions.length, 0);

  // !حالة displays delay and personal-request skip state
  const statusText = await handleSelfChatCommand('!حالة');
  assert.match(statusText, /انتظار ردّك الأول: 4 د/);
  assert.match(statusText, /تخطي الطلبات الشخصية: ✅ مفعل/);
});

test('WhatsAppService delays auto-replies, bundles consecutive messages, and cancels on human reply or personal request', async () => {
  const sent = [];
  const wa = new WhatsAppService();
  wa.isConnected = () => true;
  wa.user = { id: '201099999999@s.whatsapp.net', phone: '201099999999' };
  wa.sendMessage = async (jid, text, opts) => {
    sent.push({ jid, text, source: opts?.source });
  };

  setSettings({
    welcome_enabled: false,
    quick_replies_enabled: true,
    skip_personal_requests: true,
    global_cooldown_seconds: 0,
    reply_delay_minutes: 1,
    delay_applies_to: 'all',
  });

  try {
    // 1) Queue two consecutive texts and verify only one bundled timer exists
    wa._queueDelayedAutoReply({
      chatJid: '1234567890@lid',
      altJid: '201011111111@s.whatsapp.net',
      senderName: 'محمود',
      isGroup: false,
      text: 'سلام عليكم',
      msg: { key: { remoteJid: '1234567890@lid', fromMe: false } },
      delayMs: 80,
      mode: 'all',
      skipQuickReplyCheck: false,
    });
    wa._queueDelayedAutoReply({
      chatJid: '1234567890@lid',
      altJid: '201011111111@s.whatsapp.net',
      senderName: 'محمود',
      isGroup: false,
      text: 'مكانكم فين؟',
      msg: { key: { remoteJid: '1234567890@lid', fromMe: false } },
      delayMs: 80,
      mode: 'all',
      skipQuickReplyCheck: false,
    });
    assert.equal(wa.getState().pendingAutoRepliesCount, 1);

    // Wait for timer to fire -> bundled text matches 'مكانكم' quick reply
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(wa.getState().pendingAutoRepliesCount, 0);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].source, 'quick_reply');

    // 2) Queue message then simulate owner sending a non-text voice note via remoteJidAlt
    wa._queueDelayedAutoReply({
      chatJid: '9876543210@lid',
      altJid: '201022222222@s.whatsapp.net',
      senderName: 'سيف',
      isGroup: false,
      text: 'مكانكم فين؟',
      msg: { key: { remoteJid: '9876543210@lid', fromMe: false } },
      delayMs: 120,
      mode: 'all',
      skipQuickReplyCheck: false,
    });
    assert.equal(wa.getState().pendingAutoRepliesCount, 1);

    await wa._handleIncomingMessage({
      key: { id: 'owner-voice-1', remoteJid: '201022222222@s.whatsapp.net', fromMe: true },
      message: { audioMessage: { ptt: true } },
    });
    assert.equal(wa.getState().pendingAutoRepliesCount, 0);

    await new Promise((r) => setTimeout(r, 160));
    assert.equal(sent.length, 1); // no second auto-reply sent

    // 3) Queue message then follow-up incoming personal request cancels pending timer
    wa._queueDelayedAutoReply({
      chatJid: '201033333333@s.whatsapp.net',
      altJid: '',
      senderName: 'علي',
      isGroup: false,
      text: 'مكانكم فين؟',
      msg: { key: { remoteJid: '201033333333@s.whatsapp.net', fromMe: false } },
      delayMs: 120,
      mode: 'all',
      skipQuickReplyCheck: false,
    });
    assert.equal(wa.getState().pendingAutoRepliesCount, 1);

    await wa._handleIncomingMessage({
      key: { id: 'incoming-personal-1', remoteJid: '201033333333@s.whatsapp.net', fromMe: false },
      pushName: 'علي',
      message: { conversation: 'كلمني ضروري' },
    });
    assert.equal(wa.getState().pendingAutoRepliesCount, 0);

    await new Promise((r) => setTimeout(r, 160));
    assert.equal(sent.length, 1);
  } finally {
    await wa.shutdown();
  }
});

test('PUT /api/settings persists delay and skip settings and simulator reports personal_request', async () => {
  const fakeWa = {
    status: 'connected',
    getState: () => ({ status: 'connected', pendingAutoRepliesCount: 2 }),
    isConnected: () => true,
    connect: async () => {},
    resetSessionAndReconnect: async () => {},
    syncGroups: async () => [],
    sendMessage: async () => {},
  };
  const fakeScheduler = {
    syncJob: () => {},
    cancelJob: () => {},
    executeJob: async () => ({ ok: true }),
  };

  const app = createServer({ whatsapp: fakeWa, scheduler: fakeScheduler });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const saved = await fetch(`${base}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        reply_delay_minutes: 3.5,
        delay_applies_to: 'ai_only',
        skip_personal_requests: true,
        skip_keywords: 'كلمني، هاتلي، عاجل\nضروري',
      }),
    }).then((r) => r.json());
    assert.equal(saved.reply_delay_minutes, 3.5);
    assert.equal(saved.delay_applies_to, 'ai_only');
    assert.equal(saved.skip_personal_requests, true);
    assert.deepEqual(saved.skip_keywords, ['كلمني', 'هاتلي', 'عاجل', 'ضروري']);

    const simSkip = await fetch(`${base}/api/quick-replies/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'هاتلي معاك مية', sender_name: 'حسن' }),
    }).then((r) => r.json());
    assert.equal(simSkip.actions.length, 0);
    assert.equal(simSkip.reason, 'personal_request');
    assert.equal(simSkip.matchedSkipKeyword, 'هاتلي');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('AI fallback chain tries Groq -> OpenRouter -> Gemini, cools down exhausted providers, and masks all keys', async () => {
  const realFetch = globalThis.fetch;
  resetAiProviderCooldowns();

  setSettings({
    ai_enabled: true,
    ai_provider: 'auto',
    ai_fallback_order: ['groq', 'openrouter', 'gemini'],
    groq_api_key: 'gsk_test_1',
    groq_model: 'openai/gpt-oss-120b',
    openrouter_api_key: 'sk-or-test-1',
    openrouter_model: 'openrouter/free',
    gemini_api_key: 'AIza-test-1',
    gemini_model: 'gemini-2.5-flash',
    openai_api_key: '',
  });

  const pub = getPublicSettings();
  assert.equal(pub.has_groq_key, true);
  assert.equal(pub.has_openrouter_key, true);
  assert.equal(pub.has_gemini_key, true);
  assert.equal(pub.groq_api_key, '');
  assert.equal(pub.openrouter_api_key, '');
  assert.equal(pub.gemini_api_key, '');
  assert.deepEqual(getConfiguredAiProviders(), ['groq', 'openrouter', 'gemini']);

  const statusText = await handleSelfChatCommand('!حالة');
  assert.match(statusText, /Groq → OpenRouter → Gemini/);

  const calls = [];
  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    const body = opts?.body ? JSON.parse(opts.body) : {};
    calls.push({ url: u, body });

    if (u.includes('api.groq.com')) {
      assert.equal(body.reasoning_effort, 'low');
      return new Response('Daily request limit reached', { status: 429 });
    }
    if (u.includes('openrouter.ai')) {
      // Simulate empty content (e.g., reasoning-only response) -> should fall back to Gemini
      return new Response(JSON.stringify({ choices: [{ message: { content: '' } }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (u.includes('generativelanguage.googleapis.com')) {
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'أهلًا بيك من Gemini!' }] } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return realFetch(url, opts);
  };

  try {
    const first = await generateAiReplyDetailed({ userMessage: 'ازيك؟', force: true });
    assert.equal(first.provider, 'gemini');
    assert.equal(first.text, 'أهلًا بيك من Gemini!');
    assert.equal(first.attempts.length, 3);
    assert.equal(first.attempts[0].provider, 'groq');
    assert.equal(first.attempts[0].status, 'error');
    assert.equal(first.attempts[1].provider, 'openrouter');
    assert.equal(first.attempts[1].status, 'error');
    assert.equal(first.attempts[2].provider, 'gemini');
    assert.equal(first.attempts[2].status, 'ok');

    const cooldowns = getAiProviderCooldowns();
    assert.ok(cooldowns.groq);
    assert.ok(cooldowns.openrouter);
    assert.equal(cooldowns.gemini, undefined);

    // Next call must skip cooled-down Groq & OpenRouter and hit Gemini directly
    calls.length = 0;
    const second = await generateAiReplyDetailed({ userMessage: 'سؤال تاني', force: true });
    assert.equal(second.provider, 'gemini');
    assert.equal(calls.length, 1);
    assert.ok(calls[0].url.includes('generativelanguage.googleapis.com'));

    // After resetting cooldowns, all providers are retried in order again
    resetAiProviderCooldowns();
    assert.deepEqual(getAiProviderCooldowns(), {});

    // Test REST endpoints (/api/settings & /api/ai/test)
    globalThis.fetch = realFetch;
    const fakeWa = { getState: () => ({ status: 'disconnected' }), isConnected: () => false };
    const fakeScheduler = { syncJob: () => {}, cancelJob: () => {}, executeJob: async () => ({ ok: false }) };
    const app = createServer({ whatsapp: fakeWa, scheduler: fakeScheduler });
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;

    try {
      const updated = await realFetch(`${base}/api/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ai_provider: 'auto',
          ai_fallback_order: ['openrouter', 'groq', 'gemini'],
          groq_api_key: 'gsk_api_saved',
          openrouter_api_key: 'sk_or_api_saved',
          groq_model: 'openai/gpt-oss-20b',
        }),
      }).then((r) => r.json());
      assert.deepEqual(updated.ai_fallback_order, ['openrouter', 'groq', 'gemini']);
      assert.equal(updated.groq_model, 'openai/gpt-oss-20b');
      assert.equal(updated.has_groq_key, true);
      assert.equal(updated.groq_api_key, '');
      assert.equal(updated.has_openrouter_key, true);
      assert.equal(updated.openrouter_api_key, '');

      const overview = await realFetch(`${base}/api/overview`).then((r) => r.json());
      assert.deepEqual(overview.aiCooldowns, {});
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    globalThis.fetch = realFetch;
    resetAiProviderCooldowns();
  }
});


