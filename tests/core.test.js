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
import { matchQuickReplyRule, processIncomingMessage } from '../src/replyEngine.js';
import { handleSelfChatCommand } from '../src/commands.js';
import { MessageScheduler } from '../src/scheduler.js';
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
