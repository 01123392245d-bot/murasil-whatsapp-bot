import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import multer from 'multer';
import { config } from './config.js';

const MIME_TO_EXT = new Map([
  ['image/jpeg', '.jpg'],
  ['image/jpg', '.jpg'],
  ['image/png', '.png'],
  ['image/webp', '.webp'],
  ['image/gif', '.gif'],
  ['video/mp4', '.mp4'],
  ['video/quicktime', '.mov'],
  ['video/webm', '.webm'],
  ['video/3gpp', '.3gp'],
  ['video/x-m4v', '.m4v'],
  ['video/m4v', '.m4v'],
]);

const EXT_TO_MIME = new Map([
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.png', 'image/png'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
  ['.mp4', 'video/mp4'],
  ['.mov', 'video/quicktime'],
  ['.webm', 'video/webm'],
  ['.3gp', 'video/3gpp'],
  ['.m4v', 'video/mp4'],
]);

const SAFE_FILENAME_RE = /^[a-zA-Z0-9._-]+$/;

export function ensureUploadsDir() {
  fs.mkdirSync(config.uploadsDir, { recursive: true });
  return config.uploadsDir;
}

export function getMediaTypeFromMime(mime = '') {
  const clean = String(mime || '').toLowerCase();
  if (clean.startsWith('image/')) return 'image';
  if (clean.startsWith('video/')) return 'video';
  return null;
}

export function inferMimeFromFilename(filename = '') {
  const ext = path.extname(String(filename || '')).toLowerCase();
  return EXT_TO_MIME.get(ext) || null;
}

export function resolveSafeMediaPath(filename) {
  const raw = String(filename || '').trim();
  if (!raw || raw.includes('/') || raw.includes('\\') || raw.includes('..') || !SAFE_FILENAME_RE.test(raw)) {
    throw new Error('اسم ملف الوسائط غير صالح.');
  }
  const baseDir = path.resolve(ensureUploadsDir());
  const fullPath = path.resolve(baseDir, raw);
  if (!fullPath.startsWith(`${baseDir}${path.sep}`)) {
    throw new Error('مسار ملف الوسائط غير مسموح.');
  }
  return fullPath;
}

export function createUploadMiddleware() {
  ensureUploadsDir();
  const maxBytes = config.maxUploadMb * 1024 * 1024;

  const storage = multer.diskStorage({
    destination: (_req, _file, cb) => {
      try {
        cb(null, ensureUploadsDir());
      } catch (err) {
        cb(err);
      }
    },
    filename: (_req, file, cb) => {
      const mime = String(file.mimetype || '').toLowerCase();
      const origExt = path.extname(file.originalname || '').toLowerCase();
      const ext = MIME_TO_EXT.get(mime) || (EXT_TO_MIME.has(origExt) ? origExt : '');
      if (!ext) {
        return cb(new Error('نوع الملف غير مدعوم. ارفع صورة (JPG, PNG, WEBP, GIF) أو فيديو (MP4, MOV, WEBM, 3GP).'));
      }
      cb(null, `${Date.now()}-${crypto.randomUUID()}${ext}`);
    },
  });

  return multer({
    storage,
    limits: {
      fileSize: maxBytes,
      files: 1,
    },
    fileFilter: (_req, file, cb) => {
      const mime = String(file.mimetype || '').toLowerCase();
      const origExt = path.extname(file.originalname || '').toLowerCase();
      if (MIME_TO_EXT.has(mime) || EXT_TO_MIME.has(origExt)) {
        return cb(null, true);
      }
      return cb(new Error('يُسمح فقط برفع الصور والفيديوهات (JPG, PNG, WEBP, GIF, MP4, MOV, WEBM, 3GP).'));
    },
  });
}

export function buildMediaMetadata(file) {
  const mime = MIME_TO_EXT.has(String(file.mimetype || '').toLowerCase())
    ? String(file.mimetype).toLowerCase()
    : inferMimeFromFilename(file.filename) || 'application/octet-stream';
  const type = getMediaTypeFromMime(mime);
  if (!type) {
    throw new Error('نوع ملف الوسائط غير مدعوم.');
  }
  const originalName = path.basename(String(file.originalname || file.filename)).slice(0, 140);
  return {
    media_path: file.filename,
    media_type: type,
    media_name: originalName,
    media_mime: mime,
    media_url: `/api/media/${encodeURIComponent(file.filename)}`,
    size: file.size || 0,
  };
}

export function normalizeMediaFields(payload = {}) {
  const rawPath = String(payload.media_path || '').trim();
  if (!rawPath) {
    return {
      media_path: null,
      media_type: null,
      media_name: null,
      media_mime: null,
    };
  }
  // التحقق من أمان اسم الملف ووجوده داخل مجلد الرفع
  resolveSafeMediaPath(rawPath);
  const mime = String(payload.media_mime || '').trim().toLowerCase() || inferMimeFromFilename(rawPath) || '';
  const type = payload.media_type === 'image' || payload.media_type === 'video'
    ? payload.media_type
    : getMediaTypeFromMime(mime);
  if (!type) {
    throw new Error('نوع المرفق لازم يكون صورة (image) أو فيديو (video).');
  }
  return {
    media_path: rawPath,
    media_type: type,
    media_name: String(payload.media_name || rawPath).trim().slice(0, 140),
    media_mime: mime || (type === 'video' ? 'video/mp4' : 'image/jpeg'),
  };
}

export function deleteMediaFileIfUnused(filename, countRefsFn) {
  if (!filename) return false;
  try {
    const refs = Number(countRefsFn ? countRefsFn(filename) : 0);
    if (refs > 0) return false;
    const fullPath = resolveSafeMediaPath(filename);
    if (fs.existsSync(fullPath)) {
      fs.unlinkSync(fullPath);
      return true;
    }
  } catch {
    // ignore cleanup failures
  }
  return false;
}
