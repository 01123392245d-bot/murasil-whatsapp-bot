import fs from 'node:fs';
import QRCode from 'qrcode';
import qrcodeTerminal from 'qrcode-terminal';
import {
  makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  Browsers,
  jidNormalizedUser,
  areJidsSameUser,
  isJidGroup,
  isJidBroadcast,
  isJidStatusBroadcast,
  isJidNewsletter,
  isJidBot,
  isJidMetaAI,
} from '@whiskeysockets/baileys';
import { config } from './config.js';
import { baileysLogger, recordActivity } from './logger.js';
import { emitEvent } from './events.js';
import { upsertContact, addMessageLog, getContact, getAllSettings, addPendingQuestion } from './db.js';
import { processIncomingMessage, matchPersonalRequestKeyword } from './replyEngine.js';
import { handleSelfChatCommand } from './commands.js';
import { normalizePhoneDigits } from './validation.js';
import { resolveSafeMediaPath, inferMimeFromFilename } from './media.js';

function extractMessageText(message) {
  if (!message) return '';
  if (message.conversation) return message.conversation;
  if (message.extendedTextMessage?.text) return message.extendedTextMessage.text;
  if (message.imageMessage?.caption) return message.imageMessage.caption;
  if (message.videoMessage?.caption) return message.videoMessage.caption;
  if (message.documentMessage?.caption) return message.documentMessage.caption;
  if (message.buttonsResponseMessage?.selectedDisplayText) return message.buttonsResponseMessage.selectedDisplayText;
  if (message.listResponseMessage?.title) return message.listResponseMessage.title;
  if (message.ephemeralMessage?.message) return extractMessageText(message.ephemeralMessage.message);
  if (message.viewOnceMessage?.message) return extractMessageText(message.viewOnceMessage.message);
  if (message.viewOnceMessageV2?.message) return extractMessageText(message.viewOnceMessageV2.message);
  return '';
}

function formatPairingCode(code = '') {
  const clean = String(code).replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
  if (clean.length === 8) return `${clean.slice(0, 4)}-${clean.slice(4)}`;
  return clean;
}

function randomDelayMs() {
  const min = config.sendDelayMinMs;
  const max = config.sendDelayMaxMs;
  return Math.floor(min + Math.random() * Math.max(0, max - min));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class WhatsAppService {
  constructor() {
    this.sock = null;
    this.status = 'disconnected'; // disconnected | connecting | qr | pairing | connected | logged_out
    this.qrDataUrl = null;
    this.pairingCode = null;
    this.pairingPhone = null;
    this.pairingAutoRequested = false;
    this.user = null;
    this.meLid = null;
    this.lastError = null;
    this.reconnectAttempts = 0;
    this.reconnectTimer = null;
    this.shuttingDown = false;
    this.scheduler = null;
    this._readyResolvers = [];

    // حفظ IDs الرسائل التي أرسلها البوت لمنع أي loop
    this.botSentIds = new Set();

    // طابور الردود المؤجلة بانتظار رد صاحب الرقم أولًا (chatJid -> entry)
    this.pendingAutoReplies = new Map();
    // طابور إرسال متسلسل واحد تلو الآخر بفاصل عشوائي بين المحادثات
    this.autoReplyQueue = [];
    this.autoReplyQueueRunning = false;

    // طابور إرسال تسلسلي لتقليل خطر الحظر وتفادي الاندفاع المتزامن
    this.sendQueue = Promise.resolve();
    this.lastSentAt = 0;
  }

  attachScheduler(scheduler) {
    this.scheduler = scheduler;
  }

  getState() {
    return {
      status: this.status,
      qrDataUrl: this.qrDataUrl,
      pairingCode: this.pairingCode,
      pairingPhone: this.pairingPhone,
      user: this.user,
      lastError: this.lastError,
      reconnectAttempts: this.reconnectAttempts,
      pendingAutoRepliesCount: this.pendingAutoReplies.size + this.autoReplyQueue.length,
      autoReplyQueueCount: this.autoReplyQueue.length,
    };
  }

  isConnected() {
    return this.status === 'connected' && Boolean(this.sock);
  }

  _setState(patch) {
    Object.assign(this, patch);
    emitEvent('whatsapp', this.getState());
  }

  _notifyReadyForPairing() {
    if (!this._readyResolvers.length) return;
    const resolvers = this._readyResolvers.splice(0);
    for (const r of resolvers) r();
  }

  _waitUntilReadyForPairing(timeoutMs = 15_000) {
    if (this.sock && (this.status === 'qr' || this.status === 'pairing' || this.status === 'connecting')) {
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._readyResolvers = this._readyResolvers.filter((fn) => fn !== onReady);
        reject(new Error('انتهت مهلة تجهيز الاتصال بواتساب. حاول مرة تانية.'));
      }, timeoutMs);
      const onReady = () => {
        clearTimeout(timer);
        resolve();
      };
      this._readyResolvers.push(onReady);
    });
  }

  async requestPairingCode(rawPhone) {
    if (this.isConnected()) {
      throw new Error('واتساب متصل بالفعل.');
    }
    const settings = getAllSettings();
    const digits = normalizePhoneDigits(rawPhone, settings.default_country_code || config.defaultCountryCode);

    if (!this.sock || this.status === 'disconnected' || this.status === 'logged_out') {
      await this.connect();
    }
    await this._waitUntilReadyForPairing(15_000);
    // انتظار لحظي لضمان جاهزية Socket بعد فتح الاتصال الأولي
    await sleep(1200);

    if (!this.sock) {
      throw new Error('تعذر تهيئة جلسة واتساب لطلب كود الربط.');
    }
    if (this.sock.authState?.creds?.registered) {
      throw new Error('الجلسة مسجلة بالفعل — اضغط "مسح الجلسة وربط رقم جديد" لو عاوز تربط رقم تاني.');
    }

    const rawCode = await this.sock.requestPairingCode(digits);
    const formattedCode = formatPairingCode(rawCode);
    this._setState({
      status: 'pairing',
      pairingCode: formattedCode,
      pairingPhone: digits,
      lastError: null,
    });
    recordActivity('info', 'whatsapp', `تم توليد كود ربط الهاتف للرقم +${digits}: ${formattedCode}`);
    console.log('\n========================================');
    console.log(`🔑 كود ربط واتساب للرقم +${digits}:  ${formattedCode}`);
    console.log('افتح واتساب > الأجهزة المرتبطة > ربط جهاز > الربط باستخدام رقم الهاتف');
    console.log('========================================\n');

    return {
      code: rawCode,
      formattedCode,
      phone: digits,
    };
  }

  _rememberSentId(id) {
    if (!id) return;
    this.botSentIds.add(id);
    if (this.botSentIds.size > 600) {
      const first = this.botSentIds.values().next().value;
      this.botSentIds.delete(first);
    }
  }

  _isSelfChat(msg) {
    if (!this.user?.id) return false;
    const remoteJid = msg.key?.remoteJid || '';
    const remoteJidAlt = msg.key?.remoteJidAlt || '';
    const meId = jidNormalizedUser(this.user.id);
    if (remoteJid && areJidsSameUser(remoteJid, meId)) return true;
    if (remoteJidAlt && areJidsSameUser(remoteJidAlt, meId)) return true;
    if (this.meLid && remoteJid && areJidsSameUser(remoteJid, this.meLid)) return true;
    return false;
  }

  async connect() {
    if (this.shuttingDown) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    fs.mkdirSync(config.authDir, { recursive: true });
    this._setState({ status: 'connecting', lastError: null, qrDataUrl: null, pairingCode: null });

    let version;
    try {
      const latest = await fetchLatestBaileysVersion();
      version = latest.version;
    } catch {
      recordActivity('warn', 'whatsapp', 'تعذر جلب أحدث إصدار لبروتوكول واتساب، سيتم استخدام الإصدار المدمج');
    }

    const { state, saveCreds } = await useMultiFileAuthState(config.authDir);

    const sock = makeWASocket({
      version,
      logger: baileysLogger,
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, baileysLogger),
      },
      // استخدام هوية متصفح قياسية لضمان قبول كود الربط (Pairing Code) من واتساب
      browser: Browsers.ubuntu('Chrome'),
      markOnlineOnConnect: false,
      syncFullHistory: false,
      shouldIgnoreJid: (jid) =>
        isJidBroadcast(jid) || isJidStatusBroadcast(jid) || isJidNewsletter(jid) || isJidMetaAI(jid),
    });

    this.sock = sock;
    this._notifyReadyForPairing();

    sock.ev.on('creds.update', async () => {
      try {
        await saveCreds();
      } catch (err) {
        recordActivity('error', 'whatsapp', `فشل حفظ جلسة واتساب: ${err.message}`);
      }
    });

    sock.ev.on('connection.update', async (update) => {
      if (this.sock !== sock) return;
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        this._notifyReadyForPairing();
        // لو المستخدم ضابط رقم ربط مسبقًا في .env (مثلاً من Termux) اطلب كود الربط تلقائيًا مرة واحدة
        if (config.pairingPhone && !state.creds.registered && !this.pairingAutoRequested && !this.pairingCode) {
          this.pairingAutoRequested = true;
          this.requestPairingCode(config.pairingPhone).catch((err) => {
            recordActivity('warn', 'whatsapp', `تعذر طلب كود الربط التلقائي: ${err.message}`);
          });
        }
        try {
          const qrDataUrl = await QRCode.toDataURL(qr, { width: 320, margin: 2 });
          const nextStatus = this.pairingCode ? 'pairing' : 'qr';
          this._setState({ status: nextStatus, qrDataUrl, lastError: null });
          if (!this.pairingCode) {
            recordActivity('info', 'whatsapp', 'تم توليد رمز QR جديد — امسحه أو استخدم كود ربط الهاتف للموبايل');
            console.log('\n📱 امسح رمز QR التالي من واتساب (أو افتح لوحة التحكم واستخدم "الربط برقم الهاتف" لو بتشغله على نفس الموبايل):\n');
            qrcodeTerminal.generate(qr, { small: true });
          }
        } catch (err) {
          recordActivity('error', 'whatsapp', `فشل رسم رمز QR: ${err.message}`);
        }
      }

      if (connection === 'open') {
        this.reconnectAttempts = 0;
        this.pairingAutoRequested = false;
        const rawUser = sock.user || null;
        this.meLid = rawUser?.lid ? jidNormalizedUser(rawUser.lid) : null;
        const normalizedId = rawUser?.id ? jidNormalizedUser(rawUser.id) : '';
        this._setState({
          status: 'connected',
          qrDataUrl: null,
          pairingCode: null,
          pairingPhone: null,
          lastError: null,
          user: rawUser
            ? {
                id: normalizedId,
                name: rawUser.name || rawUser.verifiedName || '',
                phone: normalizedId.split('@')[0] || '',
              }
            : null,
        });
        recordActivity('info', 'whatsapp', `تم الاتصال بواتساب بنجاح (${normalizedId.split('@')[0] || 'متصل'})`);

        // مزامنة الجروبات في الخلفية لاختيارها من لوحة التحكم
        this.syncGroups().catch(() => {});
        // تنفيذ أي رسائل مجدولة فات موعدها أثناء الانقطاع
        this.scheduler?.sweepDueJobs().catch(() => {});
      }

      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const errorMsg = lastDisconnect?.error?.message || 'انقطع الاتصال';
        this.sock = null;

        if (this.shuttingDown) {
          this._setState({ status: 'disconnected', qrDataUrl: null, pairingCode: null });
          return;
        }

        if (statusCode === DisconnectReason.loggedOut || statusCode === DisconnectReason.forbidden) {
          this._setState({
            status: 'logged_out',
            qrDataUrl: null,
            pairingCode: null,
            pairingPhone: null,
            user: null,
            lastError: 'تم تسجيل الخروج من الجلسة. اضغط "إعادة ربط" وامسح QR أو اطلب كود ربط جديد.',
          });
          recordActivity('warn', 'whatsapp', 'تم تسجيل الخروج من واتساب (Logged Out)');
          return;
        }

        // إعادة الاتصال التدريجي (Backoff) مع سرعة أكبر عند restartRequired
        const isRestartRequired = statusCode === DisconnectReason.restartRequired;
        const delayMs = isRestartRequired
          ? 1000
          : Math.min(30_000, 2000 * Math.pow(1.6, Math.min(this.reconnectAttempts, 6)));
        this.reconnectAttempts += 1;

        this._setState({
          status: 'connecting',
          qrDataUrl: null,
          lastError: `${errorMsg} — إعادة المحاولة خلال ${Math.round(delayMs / 1000)} ثانية`,
        });
        recordActivity('warn', 'whatsapp', `انقطع الاتصال (${statusCode || 'unknown'}) — إعادة المحاولة بعد ${Math.round(delayMs / 1000)} ثانية`);

        this.reconnectTimer = setTimeout(() => {
          this.connect().catch((err) => {
            recordActivity('error', 'whatsapp', `فشلت إعادة الاتصال: ${err.message}`);
          });
        }, delayMs);
      }
    });

    sock.ev.on('contacts.upsert', (contacts) => {
      for (const c of contacts || []) {
        if (!c.id || isJidBroadcast(c.id) || isJidStatusBroadcast(c.id) || isJidNewsletter(c.id)) continue;
        upsertContact({
          jid: c.id,
          name: c.notify || c.name || c.verifiedName || '',
          isGroup: Boolean(isJidGroup(c.id)),
          phone: c.phoneNumber || (c.id.endsWith('@s.whatsapp.net') ? c.id.split('@')[0] : ''),
        });
      }
    });

    sock.ev.on('contacts.update', (updates) => {
      for (const c of updates || []) {
        if (!c.id || isJidBroadcast(c.id) || isJidStatusBroadcast(c.id) || isJidNewsletter(c.id)) continue;
        if (c.notify || c.name) {
          upsertContact({
            jid: c.id,
            name: c.notify || c.name || '',
            isGroup: Boolean(isJidGroup(c.id)),
          });
        }
      }
    });

    sock.ev.on('groups.upsert', (groups) => {
      for (const g of groups || []) {
        if (!g.id) continue;
        upsertContact({ jid: g.id, name: g.subject || 'جروب', isGroup: true });
      }
    });

    sock.ev.on('groups.update', (updates) => {
      for (const g of updates || []) {
        if (!g.id || !g.subject) continue;
        upsertContact({ jid: g.id, name: g.subject, isGroup: true });
      }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify' || !Array.isArray(messages)) return;
      for (const msg of messages) {
        try {
          await this._handleIncomingMessage(msg);
        } catch (err) {
          recordActivity('error', 'whatsapp', `خطأ في معالجة رسالة واردة: ${err.message}`);
        }
      }
    });
  }

  async _handleIncomingMessage(msg) {
    if (!msg?.message || !msg.key?.remoteJid) return;
    if (this.botSentIds.has(msg.key.id)) return;

    const remoteJid = msg.key.remoteJid;
    const remoteJidAlt = msg.key.remoteJidAlt || '';
    if (
      isJidStatusBroadcast(remoteJid) ||
      isJidBroadcast(remoteJid) ||
      isJidNewsletter(remoteJid) ||
      isJidMetaAI(remoteJid) ||
      isJidBot(remoteJid)
    ) {
      return;
    }

    const text = extractMessageText(msg.message).trim();
    const isGroup = Boolean(isJidGroup(remoteJid));
    const senderName = msg.pushName || getContact(remoteJid)?.name || '';

    // 1) رسالة من المستخدم نفسه (بشري وليس البوت)
    if (msg.key.fromMe) {
      // لو المستخدم ردّ يدويًا (حتى بصورة أو فويس)، الغِ أي رد تلقائي مؤجل لنفس المحادثة فورًا
      if (!this._isSelfChat(msg)) {
        this._cancelPendingAutoReply([remoteJid, remoteJidAlt], 'تم إلغاء الرد المؤجل لأنك ردّيت بنفسك');
      }
      if (text && this._isSelfChat(msg) && (text.startsWith('!') || text.startsWith('/'))) {
        const reply = await handleSelfChatCommand(text, { scheduler: this.scheduler });
        if (reply) {
          await this.sendMessage(remoteJid, reply, { source: 'command', chatName: 'أوامر البوت', skipDelay: true });
        }
      }
      return;
    }

    if (!text) return;

    // حفظ جهة الاتصال عند استقبال رسالة
    if (!isGroup) {
      const phone = remoteJidAlt.endsWith('@s.whatsapp.net')
        ? remoteJidAlt.split('@')[0]
        : remoteJid.endsWith('@s.whatsapp.net')
          ? remoteJid.split('@')[0]
          : '';
      upsertContact({ jid: remoteJid, name: senderName, isGroup: false, phone });
    }

    // تسجيل الرسالة الواردة
    addMessageLog({
      direction: 'in',
      source: 'incoming',
      chatJid: remoteJid,
      chatName: senderName || '',
      body: text,
      status: 'received',
    });

    // 2) التحقق من إعداد تأخير الرد التلقائي (انتظار ردّ صاحب الرقم أولًا)
    const settings = getAllSettings();
    if (settings.bot_paused) return;
    const ignored = Array.isArray(settings.ignored_jids) ? settings.ignored_jids : [];
    if (ignored.includes(remoteJid)) return;
    if (isGroup && settings.ignore_groups_for_auto_reply) return;

    if (settings.skip_personal_requests) {
      const matchedSkip = matchPersonalRequestKeyword(text, settings.skip_keywords);
      if (matchedSkip) {
        this._cancelPendingAutoReply([remoteJid, remoteJidAlt], `تم إلغاء الرد المؤجل (طلب/أمر شخصي: ${matchedSkip})`);
        if (!isGroup) {
          addPendingQuestion({ chatJid: remoteJid, senderName, question: text, reason: `personal_request:${matchedSkip}` });
        }
        recordActivity('info', 'replies', `تم تخطي الرد على ${senderName || remoteJid} (طلب/أمر شخصي: ${matchedSkip})`);
        return;
      }
    }

    const delaySeconds =
      settings.reply_delay_seconds !== undefined && settings.reply_delay_seconds !== null
        ? Math.max(0, Number(settings.reply_delay_seconds) || 0)
        : Math.max(0, Number(settings.reply_delay_minutes || 0) * 60);
    const delayMs = Math.round(delaySeconds * 1000);
    const delayAppliesTo = settings.delay_applies_to === 'ai_only' ? 'ai_only' : 'all';

    if (delayMs > 0) {
      if (delayAppliesTo === 'ai_only') {
        const immediate = await processIncomingMessage({
          chatJid: remoteJid,
          senderName,
          text,
          isGroup,
          dryRun: false,
          mode: 'non_ai_only',
        });
        if (immediate.reason === 'personal_request') {
          this._cancelPendingAutoReply([remoteJid, remoteJidAlt], `تم إلغاء الرد المؤجل (طلب/أمر شخصي: ${immediate.matchedSkipKeyword})`);
          recordActivity('info', 'replies', `تم تخطي الرد على ${senderName || remoteJid} (طلب/أمر شخصي: ${immediate.matchedSkipKeyword})`);
          return;
        }
        await this._sendActions(remoteJid, senderName, immediate.actions, msg);
        // لو طابق رد سريع والـ AI مقتصر على fallback، لا داعي للانتظار ونلغي أي رد ذكاء مؤجل قديم
        if (immediate.matchedQuickReply && settings.ai_fallback_only) {
          this._cancelPendingAutoReply([remoteJid, remoteJidAlt]);
          return;
        }
        this._queueDelayedAutoReply({
          chatJid: remoteJid,
          altJid: remoteJidAlt,
          senderName,
          isGroup,
          text,
          msg,
          delayMs,
          mode: 'ai_only',
          skipQuickReplyCheck: true,
        });
        return;
      }

      // delay_applies_to === 'all': ننتظر المدة كاملة لكل الردود التلقائية
      this._queueDelayedAutoReply({
        chatJid: remoteJid,
        altJid: remoteJidAlt,
        senderName,
        isGroup,
        text,
        msg,
        delayMs,
        mode: 'all',
        skipQuickReplyCheck: false,
      });
      return;
    }

    // 3) الرد الفوري عندما reply_delay_minutes = 0
    const result = await processIncomingMessage({
      chatJid: remoteJid,
      senderName,
      text,
      isGroup,
      dryRun: false,
      mode: 'all',
    });
    if (result.reason === 'personal_request' || result.reason === 'ai_skipped_personal') {
      recordActivity(
        'info',
        'replies',
        `تم تخطي الرد على ${senderName || remoteJid} (طلب/أمر شخصي${result.matchedSkipKeyword ? `: ${result.matchedSkipKeyword}` : ''})`,
      );
      return;
    }
    await this._sendActions(remoteJid, senderName, result.actions, msg);
  }

  async _sendActions(remoteJid, senderName, actions = [], msg = undefined) {
    for (const action of actions) {
      await this.sendMessage(remoteJid, action.text, {
        source: action.source,
        chatName: senderName || '',
        media: action.media || null,
        quoted: action.source === 'quick_reply' || action.source === 'ai' ? msg : undefined,
      });
    }
  }

  _queueDelayedAutoReply({ chatJid, altJid, senderName, isGroup, text, msg, delayMs, mode, skipQuickReplyCheck }) {
    const existing = this.pendingAutoReplies.get(chatJid);
    if (existing) {
      existing.texts.push(text);
      if (existing.texts.length > 5) existing.texts.shift();
      existing.lastMsg = msg;
      existing.senderName = senderName || existing.senderName;
      if (altJid) existing.altJid = altJid;
      return;
    }

    const entry = {
      chatJid,
      altJid: altJid || '',
      senderName,
      isGroup,
      texts: [text],
      lastMsg: msg,
      mode,
      skipQuickReplyCheck: Boolean(skipQuickReplyCheck),
      timer: null,
    };

    entry.timer = setTimeout(() => {
      this.pendingAutoReplies.delete(chatJid);
      if (this.shuttingDown || !this.isConnected()) {
        emitEvent('whatsapp', this.getState());
        return;
      }
      this.autoReplyQueue.push(entry);
      emitEvent('whatsapp', this.getState());
      this._drainAutoReplyQueue();
    }, delayMs);

    this.pendingAutoReplies.set(chatJid, entry);
    emitEvent('whatsapp', this.getState());
    const delayLabel =
      delayMs >= 60_000
        ? `${Math.round((delayMs / 60_000) * 10) / 10} د`
        : `${Math.round(delayMs / 1000)} ث`;
    recordActivity('info', 'replies', `تم تأجيل الرد على ${senderName || chatJid} لمدة ${delayLabel} بانتظار ردّك أولًا`);
  }

  _getRandomGapMs(settings) {
    const minSec = Math.max(0, Number(settings.reply_gap_min_seconds ?? 10) || 0);
    const maxSec = Math.max(minSec, Number(settings.reply_gap_max_seconds ?? 25) || minSec);
    if (maxSec <= 0) return 0;
    const pickedSec = minSec + Math.random() * (maxSec - minSec);
    return Math.round(pickedSec * 1000);
  }

  async _drainAutoReplyQueue() {
    if (this.autoReplyQueueRunning) return;
    this.autoReplyQueueRunning = true;
    try {
      while (this.autoReplyQueue.length > 0 && !this.shuttingDown && this.isConnected()) {
        const entry = this.autoReplyQueue.shift();
        emitEvent('whatsapp', this.getState());
        try {
          const bundledText = entry.texts.join('\n');
          const result = await processIncomingMessage({
            chatJid: entry.chatJid,
            senderName: entry.senderName,
            text: bundledText,
            isGroup: entry.isGroup,
            dryRun: false,
            mode: entry.mode,
            skipQuickReplyCheck: entry.skipQuickReplyCheck,
          });
          if (result.reason === 'personal_request' || result.reason === 'ai_skipped_personal') {
            if (!entry.isGroup) {
              addPendingQuestion({
                chatJid: entry.chatJid,
                senderName: entry.senderName,
                question: bundledText,
                reason: result.reason,
              });
            }
            recordActivity(
              'info',
              'replies',
              `تم تخطي الرد المؤجل على ${entry.senderName || entry.chatJid} (طلب/أمر شخصي${result.matchedSkipKeyword ? `: ${result.matchedSkipKeyword}` : ''})`,
            );
          } else if (result.actions.length === 0 && !entry.isGroup && result.reason === 'no_match') {
            addPendingQuestion({
              chatJid: entry.chatJid,
              senderName: entry.senderName,
              question: bundledText,
              reason: 'no_match',
            });
          } else if (result.actions.length > 0) {
            await this._sendActions(entry.chatJid, entry.senderName, result.actions, entry.lastMsg);
          }
        } catch (err) {
          recordActivity('error', 'whatsapp', `خطأ أثناء إرسال رد تلقائي مؤجل: ${err.message}`);
        }

        // لو فيه محادثات تانية في الطابور، نستنى فاصل عشوائي مختلف قبل ما نرد على اللي بعدها
        if (this.autoReplyQueue.length > 0 && !this.shuttingDown && this.isConnected()) {
          const settings = getAllSettings();
          const gapMs = this._getRandomGapMs(settings);
          if (gapMs > 0) {
            recordActivity(
              'info',
              'replies',
              `فاصل بشري عشوائي ${Math.round(gapMs / 1000)} ث قبل الرد على المحادثة التالية (${this.autoReplyQueue.length} في الانتظار)`,
            );
            await sleep(gapMs);
          }
        }
      }
    } finally {
      this.autoReplyQueueRunning = false;
      emitEvent('whatsapp', this.getState());
    }
  }

  _cancelPendingAutoReply(jids = [], logReason = '') {
    const candidates = new Set(jids.filter(Boolean));
    let cancelled = false;
    for (const [key, entry] of this.pendingAutoReplies.entries()) {
      const matches =
        candidates.has(key) ||
        (entry.altJid && candidates.has(entry.altJid)) ||
        [...candidates].some((c) => areJidsSameUser(c, key) || (entry.altJid && areJidsSameUser(c, entry.altJid)));
      if (matches) {
        clearTimeout(entry.timer);
        this.pendingAutoReplies.delete(key);
        cancelled = true;
        if (logReason) {
          recordActivity('info', 'replies', `${logReason} (${entry.senderName || key})`);
        }
      }
    }
    const beforeLen = this.autoReplyQueue.length;
    if (beforeLen > 0) {
      this.autoReplyQueue = this.autoReplyQueue.filter((entry) => {
        const matches =
          candidates.has(entry.chatJid) ||
          (entry.altJid && candidates.has(entry.altJid)) ||
          [...candidates].some(
            (c) => areJidsSameUser(c, entry.chatJid) || (entry.altJid && areJidsSameUser(c, entry.altJid)),
          );
        if (matches && logReason) {
          recordActivity('info', 'replies', `${logReason} (${entry.senderName || entry.chatJid})`);
        }
        return !matches;
      });
      if (this.autoReplyQueue.length !== beforeLen) cancelled = true;
    }
    if (cancelled) emitEvent('whatsapp', this.getState());
    return cancelled;
  }

  _clearAllPendingAutoReplies() {
    for (const entry of this.pendingAutoReplies.values()) {
      clearTimeout(entry.timer);
    }
    this.pendingAutoReplies.clear();
    this.autoReplyQueue = [];
  }

  async syncGroups() {
    if (!this.isConnected()) return [];
    const groupsObj = await this.sock.groupFetchAllParticipating();
    const list = Object.values(groupsObj || {});
    for (const g of list) {
      if (!g.id) continue;
      upsertContact({ jid: g.id, name: g.subject || 'جروب', isGroup: true });
    }
    recordActivity('info', 'whatsapp', `تمت مزامنة ${list.length} جروب بنجاح`);
    emitEvent('contacts', { count: list.length });
    return list;
  }

  /**
   * إرسال رسالة نصية أو صورة أو فيديو عبر طابور متسلسل مع تأخير عشوائي لطيف
   */
  sendMessage(targetJid, text = '', { source = 'manual', chatName = '', quoted = undefined, skipDelay = false, media = null } = {}) {
    return new Promise((resolve, reject) => {
      this.sendQueue = this.sendQueue
        .then(async () => {
          if (!this.isConnected()) {
            throw new Error('واتساب غير متصل حاليًا. اربط الحساب أولًا من QR أو كود الهاتف.');
          }

          if (!skipDelay && this.lastSentAt > 0) {
            const elapsed = Date.now() - this.lastSentAt;
            const targetDelay = randomDelayMs();
            if (elapsed < targetDelay) {
              await sleep(targetDelay - elapsed);
            }
          }

          const caption = String(text || '').trim();
          let content;
          let mediaType = null;
          let mediaName = null;

          if (media?.path) {
            const absPath = resolveSafeMediaPath(media.path);
            if (!fs.existsSync(absPath)) {
              throw new Error('ملف الصورة/الفيديو المرفق غير موجود على الجهاز.');
            }
            const mime = media.mime || inferMimeFromFilename(media.path) || undefined;
            mediaType = media.type === 'video' ? 'video' : 'image';
            mediaName = media.name || media.path;
            if (mediaType === 'video') {
              content = {
                video: { url: absPath },
                caption: caption || undefined,
                mimetype: mime || 'video/mp4',
              };
            } else {
              content = {
                image: { url: absPath },
                caption: caption || undefined,
                mimetype: mime || 'image/jpeg',
              };
            }
          } else {
            content = { text: caption };
          }

          const options = quoted ? { quoted } : undefined;
          const result = await this.sock.sendMessage(targetJid, content, options);
          this._rememberSentId(result?.key?.id);
          this.lastSentAt = Date.now();

          addMessageLog({
            direction: 'out',
            source,
            chatJid: targetJid,
            chatName: chatName || getContact(targetJid)?.name || '',
            body: caption || (mediaType === 'video' ? '[فيديو]' : mediaType === 'image' ? '[صورة]' : ''),
            mediaType,
            mediaName,
            status: 'sent',
          });
          resolve(result);
        })
        .catch((err) => {
          // scheduler يسجل فشل الجدولة بنفسه لتجنب التكرار
          if (source !== 'schedule') {
            addMessageLog({
              direction: 'out',
              source,
              chatJid: targetJid,
              chatName: chatName || getContact(targetJid)?.name || '',
              body: String(text || '').trim() || (media?.type === 'video' ? '[فيديو]' : media ? '[صورة]' : ''),
              mediaType: media?.type || null,
              mediaName: media?.name || null,
              status: 'failed',
              error: err?.message || 'فشل الإرسال',
            });
          }
          reject(err);
        });
    });
  }

  async resetSessionAndReconnect() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const oldSock = this.sock;
    this.sock = null;
    if (oldSock) {
      try {
        await oldSock.logout();
      } catch {
        // تجاهل الخطأ لو كانت الجلسة منتهية بالفعل
      }
      try {
        oldSock.end(undefined);
      } catch {
        // ignore
      }
    }
    fs.rmSync(config.authDir, { recursive: true, force: true });
    this._clearAllPendingAutoReplies();
    this.reconnectAttempts = 0;
    this.pairingAutoRequested = false;
    this.pairingCode = null;
    this.pairingPhone = null;
    this.user = null;
    this.meLid = null;
    this.qrDataUrl = null;
    recordActivity('info', 'whatsapp', 'تم مسح الجلسة القديمة وتجهيز ربط جديد');
    await this.connect();
  }

  async shutdown() {
    this.shuttingDown = true;
    this._clearAllPendingAutoReplies();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const oldSock = this.sock;
    this.sock = null;
    if (oldSock) {
      try {
        oldSock.end(undefined);
      } catch {
        // ignore
      }
    }
    this._setState({ status: 'disconnected', qrDataUrl: null, pairingCode: null });
  }
}
