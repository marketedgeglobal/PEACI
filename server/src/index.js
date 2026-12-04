import OpenAI from "openai";
import { createApp, parseOrigins } from "./app.js";

const env = process.env;
if (!env.OPENAI_API_KEY) {
  console.error("OPENAI_API_KEY is not set. Add it in the Render dashboard under Environment.");
  process.exit(1);
}

const int = (value, fallback) => {
  const n = Number.parseInt(value ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

const allowedOrigins = parseOrigins(env.ALLOWED_ORIGINS || "https://marketedgeglobal.github.io,https://www.marketedgeglobal.com,https://marketedgeglobal.com");

const app = createApp({
  client: new OpenAI({ apiKey: env.OPENAI_API_KEY, maxRetries: 1 }),
  allowedOrigins,
  perMinute: int(env.RATE_LIMIT_PER_MINUTE, 10),
  perDay: int(env.RATE_LIMIT_PER_DAY, 150),
  spendLimitCents: int(env.SESSION_SPEND_LIMIT_CENTS, 200),
  turnTimeoutMs: int(env.TURN_TIMEOUT_MS, 120_000),
  fileTurnTimeoutMs: int(env.FILE_TURN_TIMEOUT_MS, 300_000),
  uploadsPerDay: int(env.UPLOADS_PER_DAY, 30),
  maxUploadMb: Math.min(int(env.MAX_UPLOAD_MB, 20), 50),
  maxImageMb: Math.min(int(env.MAX_IMAGE_MB, 10), 20),
  fileRetentionSeconds: Math.min(Math.max(int(env.FILE_RETENTION_SECONDS, 86_400), 3600), 2_592_000),
  transcribe: {
    model: env.TRANSCRIBE_MODEL || "gpt-4o-mini-transcribe",
    maxAudioMb: Math.min(int(env.MAX_AUDIO_MB, 10), 25),
    perMinute: int(env.TRANSCRIBE_PER_MINUTE, 6),
    perDay: int(env.TRANSCRIBE_PER_DAY, 100)
  }
});

const port = int(env.PORT, 10000);
app.listen(port, () => {
  console.log(`PEACI agents proxy on port ${port}. Allowed origins: ${allowedOrigins.join(", ")}`);
});
