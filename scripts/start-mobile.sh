#!/usr/bin/env bash
set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$APP_DIR"

# منع أندرويد من تنويم المعالج وإيقاف الجدولة أثناء قفل الشاشة
if command -v termux-wake-lock >/dev/null 2>&1; then
  termux-wake-lock || true
  echo "🔒 تم تفعيل termux-wake-lock عشان البوت يفضل شغال في الخلفية."
fi

cleanup() {
  echo ""
  echo "🛑 جارٍ إيقاف مُراسِل بوت..."
  if command -v termux-wake-unlock >/dev/null 2>&1; then
    termux-wake-unlock || true
  fi
  exit 0
}
trap cleanup INT TERM

export HOST="${HOST:-127.0.0.1}"
export PORT="${PORT:-3000}"
export TZ="${TZ:-Africa/Cairo}"
export NODE_ENV="${NODE_ENV:-production}"

echo "============================================"
echo "  🚀 تشغيل مُراسِل بوت على الموبايل"
echo "  لوحة التحكم: http://127.0.0.1:${PORT}"
echo "  للربط بدون كاميرا ثانية: استخدم «كود ربط الهاتف» من لوحة التحكم"
echo "  لإيقاف البوت: اضغط Ctrl + C"
echo "============================================"

# حلقة إعادة تشغيل تلقائية بسيطة بدون الحاجة لـ PM2
while true; do
  node src/index.js
  EXIT_CODE=$?
  if [ "$EXIT_CODE" -eq 0 ]; then
    break
  fi
  echo "⚠️ البوت توقف (code $EXIT_CODE) — إعادة التشغيل تلقائيًا خلال 5 ثوانٍ..."
  sleep 5
done

cleanup
