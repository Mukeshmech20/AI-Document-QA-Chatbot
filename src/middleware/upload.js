import multer from 'multer';

/** Multipart parsing: one in-memory file per request, size-limited. Originals are never written to disk. */
export const uploadMiddleware = env => multer({
  defParamCharset: 'utf8', storage: multer.memoryStorage(),
  limits: { fileSize: (+env.MAX_FILE_MB || 10) * 1e6, files: 1 }
});
