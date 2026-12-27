FROM node:22-slim

WORKDIR /app

# نسخ ملفات الحزم أولًا للاستفادة من كاش Docker
COPY package*.json ./
RUN npm ci --omit=dev

# نسخ كود المشروع والواجهة
COPY src ./src
COPY public ./public

# إنشاء مجلد البيانات وحفظ الجلسة وقاعدة البيانات
RUN mkdir -p /app/data && chown -R node:node /app/data /app

USER node

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3000
ENV TZ=Africa/Cairo
ENV DATA_DIR=/app/data

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "src/index.js"]
