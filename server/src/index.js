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

const allowedOrigins = parseOrigins(env.ALLOWED_ORIGINS || "https://marketedgeglobal.github.io");

const app = createApp({
  client: new OpenAI({ apiKey: env.OPENAI_API_KEY, maxRetries: 1 }),
  allowedOrigins,
  perMinute: int(env.RATE_LIMIT_PER_MINUTE, 10),
  perDay: int(env.RATE_LIMIT_PER_DAY, 150),
  spendLimitCents: int(env.SESSION_SPEND_LIMIT_CENTS, 200),
  turnTimeoutMs: int(env.TURN_TIMEOUT_MS, 120_000)
});

const port = int(env.PORT, 10000);
app.listen(port, () => {
  console.log(`PEACI agents proxy on port ${port}. Allowed origins: ${allowedOrigins.join(", ")}`);
});
