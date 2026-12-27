#!/data/data/com.termux/files/usr/bin/sh
# انسخ هذا الملف إلى: ~/.termux/boot/murasil-bot.sh
# (يتطلب تطبيق Termux:Boot من F-Droid لتشغيل البوت تلقائيًا بعد إعادة تشغيل الموبايل)

APP_DIR="$HOME/whatsapp-bot"

termux-wake-lock
mkdir -p "$APP_DIR/data/logs"
cd "$APP_DIR" || exit 1
nohup bash "$APP_DIR/scripts/start-mobile.sh" >> "$APP_DIR/data/logs/mobile.log" 2>&1 &
