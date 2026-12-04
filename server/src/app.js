import { randomUUID } from "node:crypto";
import express from "express";
import { rateLimit } from "express-rate-limit";
import multer from "multer";
import { APIError, APIUserAbortError, toFile } from "openai";
import { AGENTS, agentIdFor } from "./agents.js";
import { inspectUpload, uniquePath } from "./uploads.js";
import { addTranscribeRoute } from "./transcribe.js";

export const MAX_MESSAGE_CHARS = 8000;
const SESSION_ID_RE = /^sess_[A-Za-z0-9_-]{1,200}$/;
const APP_TAG = "peaci-hub";
const MB = 1024 * 1024;
const DEFAULT_FILE_PROMPT = "Please review the attached file.";
// Libraries the agent can use inside the sandbox to read uploaded documents.
// Hosted sandboxes pause after a few idle minutes; a short tool-using turn restores them with their files.
const WAKE_PROMPT = "Housekeeping step before the user shares another file: run `ls /workspace/input` in the shell, then reply only with the word ready.";
const SANDBOX_PACKAGES = { python: ["pypdf", "python-docx", "openpyxl", "pandas"] };
// Reply languages the chat page offers. The browser sends the code; the server writes the instruction.
export const LANGUAGES = Object.freeze({ en: "English", fr: "French", ms: "Bahasa Malaysia" });

// Prefix each turn with the site's language setting so saved agents answer in the chosen language.
export function withLanguage(text, lang) {
  if (!lang) return text;
  return `[Site language setting, not written by the user: reply in ${LANGUAGES[lang]}.]\n\n${text}`;
}

class HttpError extends Error {
  constructor(status, code, message, upstream) {
    super(message);
    this.status = status;
    this.code = code;
    this.upstream = upstream;
  }
}

// Non-sensitive OpenAI error fields that help the MarketEdge team diagnose a failure.
const upstreamInfo = (err) => ({ status: err.status, code: err.code ?? null, param: err.param ?? null });

export function parseOrigins(value) {
  return (value || "")
    .split(",")
    .map((o) => o.trim().replace(/\/+$/, ""))
    .filter(Boolean);
}

export function validateAsk(body, { hasFile = false } = {}) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(400, "invalid_body", "Send a JSON object with agent and message.");
  }
  const { agent, message, sessionId, lang } = body;
  if (typeof agent !== "string" || !agent) {
    throw new HttpError(400, "missing_agent", "Choose an agent.");
  }
  const agentId = agentIdFor(agent);
  if (!agentId) {
    throw new HttpError(400, "unknown_agent", `Unknown agent "${agent.slice(0, 60)}".`);
  }
  if (message !== undefined && typeof message !== "string") {
    throw new HttpError(400, "missing_message", "Type a message before sending.");
  }
  const text = (message || "").trim();
  if (!text && !hasFile) {
    throw new HttpError(400, "missing_message", "Type a message before sending.");
  }
  if (text.length > MAX_MESSAGE_CHARS) {
    throw new HttpError(
      413,
      "message_too_long",
      `Your message is ${text.length} characters. Keep it under ${MAX_MESSAGE_CHARS}, or split it into parts.`
    );
  }
  if (sessionId !== undefined && sessionId !== null && sessionId !== "") {
    if (typeof sessionId !== "string" || !SESSION_ID_RE.test(sessionId)) {
      throw new HttpError(400, "invalid_session", "That conversation ID is not valid. Start a new conversation.");
    }
  }
  if (lang !== undefined && lang !== null && lang !== "") {
    if (typeof lang !== "string" || !Object.hasOwn(LANGUAGES, lang)) {
      throw new HttpError(400, "invalid_lang", "That language is not available. Choose English, French or Bahasa Malaysia.");
    }
  }
  return { agent, agentId, message: text, sessionId: sessionId || null, lang: lang || null };
}

function uploadError(code, limits) {
  const messages = {
    file_type_not_allowed: [415, "That file type is not supported. Attach a PDF, Word (.docx), Excel (.xlsx), TXT, CSV, PNG, JPG, GIF or WEBP file."],
    file_empty: [400, "The attached file is empty."],
    file_too_large: [413, `The file is too large. Documents can be up to ${limits.maxMb} MB and images up to ${limits.maxImageMb} MB.`],
    file_content_mismatch: [415, "The file's contents do not match its type, or it contains macros. Save it again as a plain PDF, DOCX, XLSX, TXT, CSV or image and retry."],
    too_many_files: [400, "Attach one file at a time."]
  };
  const [status, message] = messages[code] || [400, "The file could not be accepted."];
  return new HttpError(status, code, message);
}

function promptWithFile(text, path, upload) {
  const intro =
    upload.kind === "image"
      ? `The user attached an image. It is shown below and saved at ${path}.`
      : `The user attached a file, saved at ${path} (${upload.ext.toUpperCase()}). Open and read it from there before you answer.`;
  return `${intro}\n\n${text || DEFAULT_FILE_PROMPT}`;
}

function buildInput(text, upload, buffer) {
  if (upload?.kind !== "image") return text;
  return [
    {
      role: "user",
      content: [
        { type: "input_text", text },
        { type: "input_image", image_url: `data:${upload.mime};base64,${buffer.toString("base64")}` }
      ]
    }
  ];
}

function mapError(err) {
  if (err instanceof HttpError) return err;
  if (err?.name === "AgentTurnResultError") {
    if (err.reason === "requires_action") {
      return new HttpError(502, "agent_needs_action", "The agent asked for an action this site cannot perform. Start a new conversation or rephrase.");
    }
    return new HttpError(502, "agent_turn_failed", "The agent could not finish its answer. Please try again.");
  }
  if (err instanceof APIUserAbortError || err?.name === "AbortError" || err?.name === "TimeoutError") {
    return new HttpError(504, "agent_timeout", "The agent took too long to answer. Please try again with a shorter question or a smaller file.");
  }
  if (err instanceof APIError) {
    const status = err.status;
    if (status === 401 || status === 403) {
      return new HttpError(502, "upstream_auth", "The agent service is not configured correctly. Please tell the MarketEdge team.");
    }
    if (status === 404) {
      return new HttpError(502, "upstream_not_found", "This agent or conversation could not be found. Start a new conversation, and tell the MarketEdge team if it keeps happening.");
    }
    if (status === 429) {
      return new HttpError(503, "upstream_busy", "The agent service is busy. Wait a minute and try again.");
    }
    if (status === 400 || status === 409 || status === 422) {
      return new HttpError(502, "upstream_rejected", "The agent service could not accept this request. Start a new conversation and try again.");
    }
    return new HttpError(502, "upstream_error", "The agent service had a problem. Please try again shortly.");
  }
  return new HttpError(500, "server_error", "Something went wrong on our side. Please try again.");
}

export function createApp({
  client,
  allowedOrigins = [],
  perMinute = 10,
  perDay = 150,
  uploadsPerDay = 30,
  spendLimitCents = null,
  turnTimeoutMs = 120_000,
  fileTurnTimeoutMs = 300_000,
  maxUploadMb = 20,
  maxImageMb = 10,
  fileRetentionSeconds = 86_400,
  transcribe = {},
  trustProxy = 1,
  logger = console
} = {}) {
  if (!client) throw new Error("createApp needs an OpenAI client.");
  const origins = new Set(allowedOrigins);
  const activeSessions = new Set();
  const limits = { maxBytes: maxUploadMb * MB, maxImageBytes: maxImageMb * MB, maxMb: maxUploadMb, maxImageMb };
  const app = express();

  app.disable("x-powered-by");
  app.set("trust proxy", trustProxy);

  app.get("/healthz", (_req, res) => res.json({ ok: true, agents: Object.keys(AGENTS).length, uploads: true }));

  const cors = (req, res, next) => {
    const origin = req.get("origin");
    res.vary("Origin");
    if (!origin || !origins.has(origin)) {
      return res.status(403).json({ error: { code: "origin_not_allowed", message: "This site is not allowed to use the PEACI agents." } });
    }
    res.set("Access-Control-Allow-Origin", origin);
    res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.set("Access-Control-Allow-Headers", "Content-Type");
    res.set("Access-Control-Max-Age", "600");
    if (req.method === "OPTIONS") return res.sendStatus(204);
    next();
  };

  const limitHandler = (message) => (_req, res) =>
    res.status(429).json({ error: { code: "rate_limited", message } });
  const minuteLimit = rateLimit({
    windowMs: 60_000,
    limit: perMinute,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: limitHandler("You are sending messages too quickly. Wait a minute and try again.")
  });
  const dayLimit = rateLimit({
    windowMs: 24 * 60 * 60_000,
    limit: perDay,
    standardHeaders: false,
    legacyHeaders: false,
    handler: limitHandler("You have reached today's message limit. Please try again tomorrow.")
  });
  const uploadDayLimit = rateLimit({
    windowMs: 24 * 60 * 60_000,
    limit: uploadsPerDay,
    standardHeaders: false,
    legacyHeaders: false,
    skip: (req) => !req.is("multipart/form-data"),
    handler: limitHandler("You have reached today's file upload limit. Please try again tomorrow.")
  });

  // Memory storage only: uploads never touch the Render filesystem and are dropped after each request.
  const multipart = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: limits.maxBytes, files: 1, fields: 6, fieldSize: 64 * 1024, parts: 7 }
  }).single("file");
  const parseBody = (req, res, next) => {
    if (req.is("multipart/form-data")) {
      return multipart(req, res, (err) => {
        if (!err) return next();
        if (err.code === "LIMIT_FILE_SIZE") return next(uploadError("file_too_large", limits));
        if (err.code === "LIMIT_FILE_COUNT" || err.code === "LIMIT_UNEXPECTED_FILE") return next(uploadError("too_many_files", limits));
        return next(new HttpError(400, "invalid_upload", "The upload could not be read. Try attaching the file again."));
      });
    }
    return express.json({ limit: "48kb", strict: true })(req, res, next);
  };

  async function uploadToOpenAI(file, upload, signal) {
    return client.files.create(
      {
        file: await toFile(file.buffer, upload.name, { type: upload.mime }),
        purpose: "user_data",
        expires_after: { anchor: "created_at", seconds: fileRetentionSeconds }
      },
      { signal }
    );
  }

  const deleteQuietly = (fileId) =>
    client.files.delete(fileId).catch((err) => logger.error(`Could not delete OpenAI file ${fileId}:`, err?.message ?? err));

  app.use("/api/peaci", cors);
  addTranscribeRoute(app, { client, logger, ...transcribe });
  app.post("/api/peaci/ask", minuteLimit, dayLimit, uploadDayLimit, parseBody, async (req, res) => {
    const requestId = randomUUID();
    let locked = null;
    let uploadedFileId = null;
    let fileAttached = false;
    let signal = null;
    try {
      const file = req.file || null;
      const { agent, agentId, message, sessionId, lang } = validateAsk(req.body, { hasFile: Boolean(file) });
      let upload = null;
      if (file) {
        const checked = inspectUpload(file, limits);
        if (typeof checked === "string") throw uploadError(checked, limits);
        upload = checked;
      }
      signal = AbortSignal.timeout(upload ? fileTurnTimeoutMs : turnTimeoutMs);
      let result;
      let environment = "none";

      if (!sessionId) {
        const body = {
          agent_id: agentId,
          environment: { type: "none" },
          input: withLanguage(message, lang),
          metadata: { app: APP_TAG, agent },
          stream: true
        };
        if (upload) {
          const stored = await uploadToOpenAI(file, upload, signal);
          uploadedFileId = stored.id;
          const path = uniquePath(upload.name, false);
          body.environment = {
            type: "openai_hosted",
            network: { access: "disabled" },
            packages: SANDBOX_PACKAGES,
            files: [{ type: "file_id", file_id: stored.id, path }]
          };
          body.input = buildInput(withLanguage(promptWithFile(message, path, upload), lang), upload, file.buffer);
          environment = "openai_hosted";
        }
        if (spendLimitCents) body.spend_control = { limit: spendLimitCents };
        const stream = await client.beta.agents.sessions.create(body, { signal });
        fileAttached = Boolean(upload);
        try {
          result = await stream.withResultCollection().finalResult();
        } finally {
          stream.controller?.abort();
        }
      } else {
        if (activeSessions.has(sessionId)) {
          throw new HttpError(409, "session_busy", "The agent is still answering your last message. Wait for it to finish.");
        }
        activeSessions.add(sessionId);
        locked = sessionId;

        let session;
        try {
          session = await client.beta.agents.sessions.retrieve(sessionId, { signal });
        } catch (err) {
          if (err instanceof APIError && (err.status === 404 || err.status === 400)) {
            throw new HttpError(404, "session_not_found", "This conversation has expired. Start a new conversation.");
          }
          throw err;
        }
        if (session.metadata?.app !== APP_TAG || session.metadata?.agent !== agent) {
          throw new HttpError(403, "session_mismatch", "This conversation belongs to a different agent. Start a new conversation.");
        }
        if (session.status === "in_progress") {
          throw new HttpError(409, "session_busy", "The agent is still answering your last message. Wait for it to finish.");
        }
        if (session.status === "budget_reached") {
          throw new HttpError(410, "session_budget", "This conversation has reached its length limit. Start a new conversation.");
        }
        if (session.status !== "idle") {
          throw new HttpError(410, "session_closed", "This conversation can't continue. Start a new conversation.");
        }
        environment = session.environment?.type === "openai_hosted" ? "openai_hosted" : "none";

        let input = withLanguage(message, lang);
        if (upload) {
          if (environment !== "openai_hosted" || !session.environment?.id) {
            throw new HttpError(409, "file_needs_new_conversation", "Files can only be added to a conversation that started with a file. Start a new conversation to share this file.");
          }
          const stored = await uploadToOpenAI(file, upload, signal);
          uploadedFileId = stored.id;
          const path = uniquePath(upload.name, true);
          const addFile = (envId) =>
            client.beta.agents.environments.files.create(envId, { type: "file_id", file_id: stored.id, path }, { signal });
          try {
            try {
              await addFile(session.environment.id);
            } catch (err) {
              if (!(err instanceof APIError && err.status === 404)) throw err;
              const wake = client.beta.agents.sessions.stream(sessionId, { input: WAKE_PROMPT }, { signal });
              try {
                await wake.withResultCollection().finalResult();
              } finally {
                wake.abort();
              }
              const refreshed = await client.beta.agents.sessions.retrieve(sessionId, { signal });
              await addFile(refreshed.environment?.id || session.environment.id);
            }
          } catch (err) {
            if (err instanceof APIError && [400, 404, 409, 410].includes(err.status)) {
              logger.error(`[${requestId}] environment file upload rejected:`, err.status, err.code, err.param, err.message);
              throw new HttpError(409, "file_needs_new_conversation", "This conversation's workspace has closed, so the file can't be added. Start a new conversation to share this file.", upstreamInfo(err));
            }
            throw err;
          }
          fileAttached = true;
          input = buildInput(withLanguage(promptWithFile(message, path, upload), lang), upload, file.buffer);
        }

        const stream = client.beta.agents.sessions.stream(sessionId, { input, idempotencyKey: requestId }, { signal });
        try {
          result = await stream.withResultCollection().finalResult();
        } finally {
          stream.abort();
        }
      }

      const reply = (result.output_text || "").trim();
      res.json({
        agent,
        sessionId: result.session_id || sessionId,
        environment,
        reply: reply || "The agent did not return any text. Try rephrasing your question."
      });
    } catch (err) {
      // An uploaded file that never reached a session is not needed.
      if (uploadedFileId && !fileAttached) deleteQuietly(uploadedFileId);
      const mapped = signal?.aborted && !(err instanceof HttpError)
        ? new HttpError(504, "agent_timeout", "The agent took too long to answer. Please try again with a shorter question or a smaller file.")
        : mapError(err);
      if (mapped.status >= 500) {
        logger.error(
          `[${requestId}] ${mapped.code}:`,
          err?.status ?? "",
          err?.request_id ?? err?.requestID ?? "",
          err?.message ?? err
        );
      }
      res.status(mapped.status).json({ error: { code: mapped.code, message: mapped.message, requestId, ...(mapped.upstream ? { upstream: mapped.upstream } : {}) } });
    } finally {
      if (locked) activeSessions.delete(locked);
      if (req.file) req.file.buffer = null;
    }
  });

  app.use("/api/peaci", (req, res) =>
    res.status(404).json({ error: { code: "not_found", message: "Use POST /api/peaci/ask." } })
  );

  app.use((err, _req, res, _next) => {
    if (err instanceof HttpError) {
      return res.status(err.status).json({ error: { code: err.code, message: err.message } });
    }
    if (err?.type === "entity.too.large") {
      return res.status(413).json({ error: { code: "body_too_large", message: "Your message is too long. Split it into parts." } });
    }
    if (err?.type === "entity.parse.failed") {
      return res.status(400).json({ error: { code: "invalid_json", message: "The request was not valid JSON." } });
    }
    logger.error("Unhandled error:", err);
    res.status(500).json({ error: { code: "server_error", message: "Something went wrong on our side. Please try again." } });
  });

  return app;
}
