#!/usr/bin/env bash
set -euo pipefail

echo "============================================"
echo "  تجهيز مُراسِل بوت للعمل على الموبايل (Termux)"
echo "============================================"

if ! command -v pkg >/dev/null 2>&1; then
  echo "⚠️ السكربت ده مخصص لتطبيق Termux على أندرويد."
  echo "   لو على كمبيوتر أو سيرفر Linux استخدم: npm install && npm start"
  exit 1
fi

echo "1) تحديث حزم Termux وتثبيت Node.js..."
pkg update -y
pkg install -y nodejs-lts git termux-api

echo "2) تثبيت مكتبات المشروع (بدون حزم C++ ثقيلة)..."
npm install --omit=dev --no-audit --no-fund

if [ ! -f .env ]; then
  cp .env.example .env
  echo "3) تم إنشاء ملف .env من .env.example"
fi

mkdir -p data/uploads data/auth_info

echo ""
echo "✅ التجهيز خلص بنجاح!"
echo ""
echo "خطوات التشغيل:"
echo "  1. شغّل البوت بالأمر: bash scripts/start-mobile.sh"
echo "  2. افتح المتصفح على الموبايل على: http://127.0.0.1:3000"
echo "  3. في حالة الربط اختار: «الربط برقم الهاتف (كود 8 حروف)» بدل QR"
echo "  4. مهم جدًا: افتح إعدادات الموبايل > التطبيقات > Termux > البطارية > «غير مقيد / Unrestricted»"
echo "     عشان النظام ما يقفلش البوت في الخلفية!"
echo ""
