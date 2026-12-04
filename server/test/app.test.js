import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app.js";
import { AGENTS } from "../src/agents.js";

const ORIGIN = "https://marketedgeglobal.github.io";

function fakeClient({ session } = {}) {
  const calls = { create: [], stream: [] };
  const result = (id) => ({
    withResultCollection() {
      return this;
    },
    async finalResult() {
      return { session_id: id, output_text: " Hello from the agent. " };
    },
    controller: { abort() {} },
    abort() {}
  });
  return {
    calls,
    beta: {
      agents: {
        sessions: {
          async create(body) {
            calls.create.push(body);
            return result("sess_new");
          },
          async retrieve(id) {
            return { id, status: "idle", metadata: { app: "peaci-hub", agent: "peaci-coach" }, ...session };
          },
          stream(id, params) {
            calls.stream.push({ id, params });
            return result(id);
          }
        }
      }
    }
  };
}

async function withServer(options, fn) {
  const app = createApp({ allowedOrigins: [ORIGIN], logger: { error() {} }, ...options });
  const server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const ask = (body, origin = ORIGIN) =>
    fetch(`${base}/api/peaci/ask`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(origin ? { Origin: origin } : {}) },
      body: typeof body === "string" ? body : JSON.stringify(body)
    });
  try {
    await fn(ask, base);
  } finally {
    server.close();
  }
}

test("starts a new session with the allowlisted agent ID and no environment", async () => {
  const client = fakeClient();
  await withServer({ client, spendLimitCents: 200 }, async (ask) => {
    const res = await ask({ agent: "zm-charcoal-chair", message: "  What drives charcoal prices? " });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("access-control-allow-origin"), ORIGIN);
    assert.deepEqual(await res.json(), {
      agent: "zm-charcoal-chair",
      sessionId: "sess_new",
      reply: "Hello from the agent."
    });
    const [body] = client.calls.create;
    assert.equal(body.agent_id, AGENTS["zm-charcoal-chair"]);
    assert.deepEqual(body.environment, { type: "none" });
    assert.equal(body.input, "What drives charcoal prices?");
    assert.deepEqual(body.spend_control, { limit: 200 });
  });
});

test("continues an existing session that belongs to the same agent", async () => {
  const client = fakeClient();
  await withServer({ client }, async (ask) => {
    const res = await ask({ agent: "peaci-coach", message: "And next?", sessionId: "sess_abc123" });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).sessionId, "sess_abc123");
    assert.deepEqual(client.calls.stream[0].params.input, "And next?");
    assert.equal(client.calls.create.length, 0);
  });
});

test("refuses to continue a session created for another agent", async () => {
  const client = fakeClient();
  await withServer({ client }, async (ask) => {
    const res = await ask({ agent: "strategy-stress-test", message: "Hi", sessionId: "sess_abc123" });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error.code, "session_mismatch");
    assert.equal(client.calls.stream.length, 0);
  });
});

test("rejects invalid input with clear errors", async () => {
  await withServer({ client: fakeClient() }, async (ask) => {
    const cases = [
      [{ agent: "agent_6b13097dafb08191a4c787771e8f1a1f", message: "hi" }, 400, "unknown_agent"],
      [{ agent: "peaci-coach", message: "   " }, 400, "missing_message"],
      [{ agent: "peaci-coach", message: "x".repeat(8001) }, 413, "message_too_long"],
      [{ agent: "peaci-coach", message: "hi", sessionId: "../etc" }, 400, "invalid_session"],
      ["{not json", 400, "invalid_json"]
    ];
    for (const [body, status, code] of cases) {
      const res = await ask(body);
      assert.equal(res.status, status, code);
      assert.equal((await res.json()).error.code, code);
    }
  });
});

test("blocks disallowed or missing origins", async () => {
  const client = fakeClient();
  await withServer({ client }, async (ask) => {
    assert.equal((await ask({ agent: "peaci-coach", message: "hi" }, "https://evil.example")).status, 403);
    assert.equal((await ask({ agent: "peaci-coach", message: "hi" }, null)).status, 403);
    assert.equal(client.calls.create.length, 0);
  });
});

test("answers CORS preflight for allowed origins", async () => {
  await withServer({ client: fakeClient() }, async (_ask, base) => {
    const res = await fetch(`${base}/api/peaci/ask`, {
      method: "OPTIONS",
      headers: { Origin: ORIGIN, "Access-Control-Request-Method": "POST" }
    });
    assert.equal(res.status, 204);
    assert.equal(res.headers.get("access-control-allow-origin"), ORIGIN);
  });
});

test("rate limits each client", async () => {
  await withServer({ client: fakeClient(), perMinute: 2 }, async (ask) => {
    const body = { agent: "peaci-coach", message: "hi" };
    assert.equal((await ask(body)).status, 200);
    assert.equal((await ask(body)).status, 200);
    const res = await ask(body);
    assert.equal(res.status, 429);
    assert.equal((await res.json()).error.code, "rate_limited");
  });
});
