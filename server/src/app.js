import { randomUUID } from "node:crypto";
import express from "express";
import { rateLimit } from "express-rate-limit";
import { APIError, APIUserAbortError } from "openai";
import { AGENTS, agentIdFor } from "./agents.js";

export const MAX_MESSAGE_CHARS = 8000;
const SESSION_ID_RE = /^sess_[A-Za-z0-9_-]{1,200}$/;
const APP_TAG = "peaci-hub";

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function parseOrigins(value) {
  return (value || "")
    .split(",")
    .map((o) => o.trim().replace(/\/+$/, ""))
    .filter(Boolean);
}

export function validateAsk(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(400, "invalid_body", "Send a JSON object with agent and message.");
  }
  const { agent, message, sessionId } = body;
  if (typeof agent !== "string" || !agent) {
    throw new HttpError(400, "missing_agent", "Choose an agent.");
  }
  const agentId = agentIdFor(agent);
  if (!agentId) {
    throw new HttpError(400, "unknown_agent", `Unknown agent "${agent.slice(0, 60)}".`);
  }
  if (typeof message !== "string" || !message.trim()) {
    throw new HttpError(400, "missing_message", "Type a message before sending.");
  }
  const text = message.trim();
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
  return { agent, agentId, message: text, sessionId: sessionId || null };
}

function mapError(err) {
  if (err instanceof HttpError) return err;
  if (err?.name === "AgentTurnResultError") {
    if (err.reason === "requires_action") {
      return new HttpError(502, "agent_needs_action", "The agent asked for an action this site cannot perform. Start a new conversation or rephrase.");
    }
    return new HttpError(502, "agent_turn_failed", "The agent could not finish its answer. Please try again.");
  }
  if (err instanceof APIUserAbortError || err?.name === "AbortError") {
    return new HttpError(504, "agent_timeout", "The agent took too long to answer. Please try again with a shorter question.");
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
  spendLimitCents = null,
  turnTimeoutMs = 120_000,
  trustProxy = 1,
  logger = console
} = {}) {
  if (!client) throw new Error("createApp needs an OpenAI client.");
  const origins = new Set(allowedOrigins);
  const activeSessions = new Set();
  const app = express();

  app.disable("x-powered-by");
  app.set("trust proxy", trustProxy);

  app.get("/healthz", (_req, res) => res.json({ ok: true, agents: Object.keys(AGENTS).length }));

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

  app.use("/api/peaci", cors);
  app.post(
    "/api/peaci/ask",
    minuteLimit,
    dayLimit,
    express.json({ limit: "48kb", strict: true }),
    async (req, res) => {
      const requestId = randomUUID();
      let locked = null;
      const signal = AbortSignal.timeout(turnTimeoutMs);
      try {
        const { agent, agentId, message, sessionId } = validateAsk(req.body);
        let result;

        if (!sessionId) {
          const body = {
            agent_id: agentId,
            environment: { type: "none" },
            input: message,
            metadata: { app: APP_TAG, agent },
            stream: true
          };
          if (spendLimitCents) body.spend_control = { limit: spendLimitCents };
          const stream = await client.beta.agents.sessions.create(body, { signal });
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

          const stream = client.beta.agents.sessions.stream(
            sessionId,
            { input: message, idempotencyKey: requestId },
            { signal }
          );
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
          reply: reply || "The agent did not return any text. Try rephrasing your question."
        });
      } catch (err) {
        const mapped = mapError(err);
        if (mapped.status >= 500) {
          logger.error(
            `[${requestId}] ${mapped.code}:`,
            err?.status ?? "",
            err?.request_id ?? err?.requestID ?? "",
            err?.message ?? err
          );
        }
        res.status(mapped.status).json({ error: { code: mapped.code, message: mapped.message, requestId } });
      } finally {
        if (locked) activeSessions.delete(locked);
      }
    }
  );

  app.use("/api/peaci", (req, res) =>
    res.status(404).json({ error: { code: "not_found", message: "Use POST /api/peaci/ask." } })
  );

  // Malformed or oversized JSON bodies.
  app.use((err, _req, res, _next) => {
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
