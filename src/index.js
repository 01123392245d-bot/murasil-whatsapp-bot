import { config } from './config.js';
import { initDatabase, closeDatabase } from './db.js';
import { WhatsAppService } from './whatsapp.js';
import { MessageScheduler } from './scheduler.js';
import { createServer } from './server.js';
import { recordActivity } from './logger.js';

async function main() {
  await initDatabase(config.dbPath);

  const whatsapp = new WhatsAppService();
  const scheduler = new MessageScheduler({
    sendMessage: (jid, text, opts) => whatsapp.sendMessage(jid, text, opts),
    isConnected: () => whatsapp.isConnected(),
  });
  whatsapp.attachScheduler(scheduler);

  const app = createServer({ whatsapp, scheduler });
  const server = app.listen(config.port, config.host, () => {
    const displayHost = config.host === '0.0.0.0' ? 'localhost' : config.host;
    recordActivity('info', 'system', `لوحة تحكم البوت تعمل الآن على http://${displayHost}:${config.port}`);
    if (config.host === '0.0.0.0' && !config.dashboardPassword) {
      recordActivity(
        'warn',
        'security',
        'تنبيه أمني: الواجهة تعمل على 0.0.0.0 بدون DASHBOARD_PASSWORD — يُنصح بشدة بتعيين كلمة مرور في .env قبل النشر على سيرفر عام.',
      );
    }
  });

  scheduler.start();

  // بدء الاتصال بواتساب في الخلفية حتى لا يعطل فتح لوحة التحكم
  const skipWa = String(process.env.SKIP_WHATSAPP || '').toLowerCase() === 'true';
  if (!skipWa) {
    whatsapp.connect().catch((err) => {
      recordActivity('error', 'whatsapp', `فشل بدء الاتصال بواتساب: ${err.message}`);
    });
  } else {
    recordActivity('info', 'whatsapp', 'تم تخطي الاتصال التلقائي بواتساب (SKIP_WHATSAPP=true)');
  }

  let closing = false;
  const shutdown = async (signal) => {
    if (closing) return;
    closing = true;
    recordActivity('info', 'system', `جارٍ إيقاف البوت بأمان (${signal})...`);
    scheduler.stop();
    await whatsapp.shutdown();
    server.close(() => {
      closeDatabase();
      process.exit(0);
    });
    setTimeout(() => {
      closeDatabase();
      process.exit(1);
    }, 5000).unref();
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
