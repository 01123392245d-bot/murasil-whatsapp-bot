import cron from 'node-cron';
import {
  listScheduledMessages,
  getScheduledMessage,
  markScheduleResult,
  addMessageLog,
} from './db.js';
import { computeNextRunIso, isValidTimezone } from './validation.js';
import { config } from './config.js';
import { recordActivity } from './logger.js';

export class MessageScheduler {
  constructor({ sendMessage, isConnected }) {
    this.sendMessage = sendMessage;
    this.isConnected = isConnected;
    this.timers = new Map(); // id -> Timeout
    this.cronTasks = new Map(); // id -> node-cron Task
    this.inFlight = new Set(); // يمنع التنفيذ المزدوج لنفس الجدولة
    this.sweepInterval = null;
    this.running = false;
  }

  start() {
    this.running = true;
    this.reloadAll();
    // فحص دوري كل 20 ثانية لالتقاط أي رسائل فات موعدها أثناء انقطاع الاتصال أو تعديل الوقت
    this.sweepInterval = setInterval(() => {
      this.sweepDueJobs().catch((err) => {
        recordActivity('error', 'scheduler', `خطأ أثناء فحص المهام المجدولة: ${err.message}`);
      });
    }, 20_000);
    recordActivity('info', 'scheduler', 'تم تشغيل محرك جدولة الرسائل');
  }

  stop() {
    this.running = false;
    if (this.sweepInterval) {
      clearInterval(this.sweepInterval);
      this.sweepInterval = null;
    }
    this.clearAllHandles();
  }

  clearAllHandles() {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    for (const task of this.cronTasks.values()) {
      try {
        task.destroy();
      } catch {
        // ignore
      }
    }
    this.cronTasks.clear();
  }

  reloadAll() {
    this.clearAllHandles();
    if (!this.running) return;
    const items = listScheduledMessages();
    let activeCount = 0;
    for (const item of items) {
      if (item.is_active && item.status !== 'sent') {
        this.registerJob(item);
        activeCount += 1;
      }
    }
    recordActivity('info', 'scheduler', `تم تحميل ${activeCount} رسالة مجدولة نشطة`);
  }

  syncJob(id) {
    this.cancelJob(id);
    if (!this.running) return;
    const item = getScheduledMessage(id);
    if (item && item.is_active && item.status !== 'sent') {
      this.registerJob(item);
    }
  }

  cancelJob(id) {
    const numId = Number(id);
    if (this.timers.has(numId)) {
      clearTimeout(this.timers.get(numId));
      this.timers.delete(numId);
    }
    if (this.cronTasks.has(numId)) {
      try {
        this.cronTasks.get(numId).destroy();
      } catch {
        // ignore
      }
      this.cronTasks.delete(numId);
    }
  }

  registerJob(item) {
    const id = Number(item.id);
    this.cancelJob(id);

    if (item.schedule_type === 'once') {
      const targetIso = item.next_run_at || item.run_at;
      if (!targetIso) return;
      const delay = new Date(targetIso).getTime() - Date.now();
      // أقصى delay آمن لـ setTimeout هو ~24.8 يوم
      const MAX_TIMEOUT = 2_147_000_000;
      if (delay <= 0) {
        // لو وقتها فات أثناء توقف السيرفر هيبعتها في أقرب اتصال عبر sweepDueJobs
        return;
      }
      if (delay <= MAX_TIMEOUT) {
        const timer = setTimeout(() => {
          this.timers.delete(id);
          this.executeJob(id, { reason: 'scheduled' });
        }, delay);
        this.timers.set(id, timer);
      }
      return;
    }

    if (item.cron_expression && cron.validate(item.cron_expression)) {
      const tz = isValidTimezone(item.timezone) ? item.timezone : config.timezone;
      const task = cron.createTask(
        item.cron_expression,
        () => {
          this.executeJob(id, { reason: 'cron' });
        },
        { timezone: tz },
      );
      task.start();
      this.cronTasks.set(id, task);
    }
  }

  async sweepDueJobs() {
    if (!this.running || !this.isConnected()) return;
    const now = Date.now();
    const items = listScheduledMessages();
    for (const item of items) {
      if (!item.is_active || item.status !== 'pending') continue;
      if (item.schedule_type !== 'once') continue;
      const dueAt = item.next_run_at || item.run_at;
      if (!dueAt) continue;
      if (new Date(dueAt).getTime() <= now) {
        await this.executeJob(item.id, { reason: 'due_sweep' });
      }
    }
  }

  async executeJob(id, { reason = 'scheduled', manual = false } = {}) {
    const numId = Number(id);
    if (this.inFlight.has(numId)) return { ok: false, error: 'الرسالة قيد الإرسال بالفعل' };
    const item = getScheduledMessage(numId);
    if (!item) return { ok: false, error: 'الرسالة غير موجودة' };
    if (!manual && !item.is_active) return { ok: false, error: 'الرسالة متوقفة' };

    if (!this.isConnected()) {
      const errMsg = 'واتساب غير متصل حاليًا';
      if (manual) {
        return { ok: false, error: errMsg };
      }
      // للرسالة الواحدة نتركها pending عشان تتبعت أول ما يرجع الاتصال
      recordActivity('warn', 'scheduler', `تأجيل الرسالة #${numId} (${item.target_name || item.target_jid}) لأن واتساب غير متصل`);
      return { ok: false, error: errMsg };
    }

    this.inFlight.add(numId);
    const media = item.media_path
      ? {
          path: item.media_path,
          type: item.media_type || 'image',
          name: item.media_name || item.media_path,
          mime: item.media_mime || '',
        }
      : null;
    try {
      await this.sendMessage(item.target_jid, item.message, {
        source: 'schedule',
        chatName: item.target_name || '',
        media,
      });

      const isOnce = item.schedule_type === 'once';
      const nextRunAt = isOnce
        ? null
        : computeNextRunIso({
            schedule_type: item.schedule_type,
            cron_expression: item.cron_expression,
            timezone: item.timezone,
          });

      markScheduleResult(numId, {
        success: true,
        error: null,
        nextRunAt,
        completed: isOnce && !manual,
      });

      if (isOnce && !manual) this.cancelJob(numId);
      recordActivity('info', 'scheduler', `تم إرسال الرسالة المجدولة #${numId} إلى ${item.target_name || item.target_jid} (${reason})`);
      return { ok: true };
    } catch (err) {
      const errMsg = err?.message || 'فشل إرسال الرسالة';
      const isOnce = item.schedule_type === 'once';
      const nextRunAt = isOnce
        ? item.next_run_at
        : computeNextRunIso({
            schedule_type: item.schedule_type,
            cron_expression: item.cron_expression,
            timezone: item.timezone,
          });
      if (!manual) {
        markScheduleResult(numId, {
          success: false,
          error: errMsg,
          nextRunAt,
          completed: false,
        });
      }
      addMessageLog({
        direction: 'out',
        source: 'schedule',
        chatJid: item.target_jid,
        chatName: item.target_name || '',
        body: item.message || (media?.type === 'video' ? '[فيديو]' : media ? '[صورة]' : ''),
        mediaType: media?.type || null,
        mediaName: media?.name || null,
        status: 'failed',
        error: errMsg,
      });
      recordActivity('error', 'scheduler', `فشل إرسال الرسالة المجدولة #${numId}: ${errMsg}`);
      return { ok: false, error: errMsg };
    } finally {
      this.inFlight.delete(numId);
    }
  }
}
