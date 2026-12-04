import { randomUUID } from "node:crypto";
import { rateLimit } from "express-rate-limit";
import multer from "multer";
import { APIError, APIUserAbortError, toFile } from "openai";
import { agentIdFor } from "./agents.js";

export const TRANSCRIBE_LANGS = Object.freeze(["en", "fr", "ms"]);
const MB = 1024 * 1024;

const startsWith = (b, sig, at = 0) => b.length >= at + sig.length && sig.every((v, i) => b[at + i] === v);
const ascii = (s) => [...s].map((c) => c.charCodeAt(0));

// Each allowed container, the file extension OpenAI expects, and a check of the file's first bytes.
const AUDIO_TYPES = {
  "audio/webm": { ext: "webm", check: (b) => startsWith(b, [0x1a, 0x45, 0xdf, 0xa3]) },
  "audio/ogg": { ext: "ogg", check: (b) => startsWith(b, ascii("OggS")) },
  "audio/mp4": { ext: "m4a", check: (b) => startsWith(b, ascii("ftyp"), 4) },
  "audio/mpeg": {
    ext: "mp3",
    check: (b) => startsWith(b, ascii("ID3")) || (b.length > 1 && b[0] === 0xff && (b[1] & 0xe0) === 0xe0)
  },
  "audio/wav": { ext: "wav", check: (b) => startsWith(b, ascii("RIFF")) && startsWith(b, ascii("WAVE"), 8) }
};
const ALIASES = { "audio/x-wav": "audio/wav", "audio/wave": "audio/wav", "audio/x-m4a": "audio/mp4", "audio/mp3": "audio/mpeg" };

export function audioTypeOf(mimetype) {
  const base = String(mimetype || "").split(";")[0].trim().toLowerCase();
  const type = ALIASES[base] || base;
  return Object.hasOwn(AUDIO_TYPES, type) ? type : null;
}

class TranscribeError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function upstreamError(err) {
  if (err instanceof APIUserAbortError || err?.name === "AbortError" || err?.name === "TimeoutError") {
    return new TranscribeError(504, "transcribe_timeout", "Transcription took too long. Try a shorter recording.");
  }
  if (err instanceof APIError) {
    if (err.status === 401 || err.status === 403) {
      return new TranscribeError(502, "upstream_auth", "The transcription service is not configured correctly. Please tell the MarketEdge team.");
    }
    if (err.status === 429) {
      return new TranscribeError(503, "upstream_busy", "The transcription service is busy. Wait a minute and try again.");
    }
    if (err.status === 400 || err.status === 413 || err.status === 415) {
      return new TranscribeError(502, "upstream_rejected", "The recording could not be transcribed. Try recording again.");
    }
    return new TranscribeError(502, "upstream_error", "The transcription service had a problem. Please try again shortly.");
  }
  return new TranscribeError(500, "server_error", "Something went wrong on our side. Please try again.");
}

/** Adds POST /api/peaci/transcribe. Call after the /api/peaci CORS middleware is registered. */
export function addTranscribeRoute(app, {
  client,
  model = "gpt-4o-mini-transcribe",
  maxAudioMb = 10,
  perMinute = 6,
  perDay = 100,
  timeoutMs = 60_000,
  logger = console
}) {
  const send = (res, err) => res.status(err.status).json({ error: { code: err.code, message: err.message } });
  const limited = (message) => (_req, res) => send(res, new TranscribeError(429, "rate_limited", message));
  const minuteLimit = rateLimit({
    windowMs: 60_000,
    limit: perMinute,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: limited("You are recording too often. Wait a minute and try again.")
  });
  const dayLimit = rateLimit({
    windowMs: 24 * 60 * 60_000,
    limit: perDay,
    standardHeaders: false,
    legacyHeaders: false,
    handler: limited("You have reached today's voice input limit. Please type your message or try again tomorrow.")
  });

  // Memory storage only: recordings are never written to disk and are dropped after each request.
  const parseAudio = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: maxAudioMb * MB, files: 1, fields: 4, fieldSize: 1024, parts: 5 }
  }).single("audio");

  app.post("/api/peaci/transcribe", minuteLimit, dayLimit, (req, res) => {
    if (!req.is("multipart/form-data")) {
      return send(res, new TranscribeError(400, "missing_audio", "Send the recording as multipart/form-data in an audio field."));
    }
    parseAudio(req, res, async (parseErr) => {
      const requestId = randomUUID();
      try {
        if (parseErr) {
          if (parseErr.code === "LIMIT_FILE_SIZE") {
            throw new TranscribeError(413, "audio_too_large", `The recording is too large. The limit is ${maxAudioMb} MB, about two minutes of speech.`);
          }
          throw new TranscribeError(400, "invalid_upload", "The recording could not be read. Try recording again.");
        }
        const { agent, lang } = req.body || {};
        if (typeof agent !== "string" || !agentIdFor(agent)) {
          throw new TranscribeError(400, "unknown_agent", "Unknown agent.");
        }
        if (typeof lang !== "string" || !TRANSCRIBE_LANGS.includes(lang)) {
          throw new TranscribeError(400, "invalid_lang", "That language is not available. Choose English, French or Bahasa Malaysia.");
        }
        const audio = req.file;
        if (!audio?.buffer?.length) {
          throw new TranscribeError(400, "missing_audio", "No recording was received. Try recording again.");
        }
        const type = audioTypeOf(audio.mimetype);
        if (!type) {
          throw new TranscribeError(415, "audio_type_not_allowed", "That audio format is not supported. Use WebM, OGG, MP4, MP3 or WAV.");
        }
        if (!AUDIO_TYPES[type].check(audio.buffer)) {
          throw new TranscribeError(415, "audio_content_mismatch", "The recording's contents do not match its format. Try recording again.");
        }

        let result;
        try {
          result = await client.audio.transcriptions.create(
            {
              file: await toFile(audio.buffer, `recording.${AUDIO_TYPES[type].ext}`, { type }),
              model,
              language: lang
            },
            { signal: AbortSignal.timeout(timeoutMs) }
          );
        } catch (err) {
          // Log only codes and status, never audio or transcript text.
          logger.error(`[${requestId}] transcribe upstream failure:`, err?.status ?? err?.name ?? "", err?.request_id ?? "");
          throw upstreamError(err);
        }
        const text = (typeof result === "string" ? result : result?.text || "").trim();
        res.json({ text });
      } catch (err) {
        if (!(err instanceof TranscribeError)) logger.error(`[${requestId}] transcribe server error:`, err?.name ?? "");
        send(res, err instanceof TranscribeError ? err : upstreamError(err));
      } finally {
        if (req.file) req.file.buffer = null;
      }
    });
  });
}
