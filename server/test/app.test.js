import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app.js";
import { APIError } from "openai";
import { AGENTS } from "../src/agents.js";

const ORIGIN = "https://marketedgeglobal.github.io";

function fakeClient({ session, failCreate = false, envFileFailures = 0 } = {}) {
  const calls = { create: [], stream: [], upload: [], deleted: [], envFiles: [], transcribe: [] };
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
    audio: {
      transcriptions: {
        async create(body, options) {
          calls.transcribe.push({ body, options });
          return { text: " Bonjour à tous. " };
        }
      }
    },
    files: {
      async create(body) {
        calls.upload.push(body);
        return { id: "file_123" };
      },
      async delete(id) {
        calls.deleted.push(id);
      }
    },
    beta: {
      agents: {
        environments: {
          files: {
            async create(envId, body) {
              calls.envFiles.push({ envId, body });
              if (envFileFailures-- > 0) throw APIError.generate(404, { error: { code: "not_found_error" } }, "gone", new Headers());
              return {};
            }
          }
        },
        sessions: {
          async create(body) {
            calls.create.push(body);
            if (failCreate) throw new Error("boom");
            return result("sess_new");
          },
          async retrieve(id) {
            return { id, status: "idle", environment: { type: "none" }, metadata: { app: "peaci-hub", agent: "peaci-coach" }, ...session };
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
  const askFile = (fields, file) => {
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) form.append(k, v);
    if (file) form.append("file", new Blob([file.data]), file.name);
    return fetch(`${base}/api/peaci/ask`, { method: "POST", headers: { Origin: ORIGIN }, body: form });
  };
  const ask = (body, origin = ORIGIN) =>
    fetch(`${base}/api/peaci/ask`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(origin ? { Origin: origin } : {}) },
      body: typeof body === "string" ? body : JSON.stringify(body)
    });
  try {
    await fn(ask, base, askFile);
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
      environment: "none",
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

const PDF = { name: "Field report.pdf", data: Buffer.from("%PDF-1.7\nfake pdf body") };
const PNG = { name: "map.png", data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]) };
const zip = (...names) => Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from(names.join(" "))]);

test("uploads a file and starts a hosted session with it under /workspace/input", async () => {
  const client = fakeClient();
  await withServer({ client }, async (_ask, _base, askFile) => {
    const res = await askFile({ agent: "survey-spreadsheet-analyser", message: "Summarise this." }, PDF);
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.sessionId, "sess_new");
    assert.equal(json.environment, "openai_hosted");
    assert.equal(client.calls.upload[0].purpose, "user_data");
    const [body] = client.calls.create;
    assert.equal(body.agent_id, AGENTS["survey-spreadsheet-analyser"]);
    assert.equal(body.environment.type, "openai_hosted");
    assert.deepEqual(body.environment.network, { access: "disabled" });
    assert.deepEqual(body.environment.files, [
      { type: "file_id", file_id: "file_123", path: "/workspace/input/Field report.pdf" }
    ]);
    assert.match(body.input, /\/workspace\/input\/Field report\.pdf[\s\S]*Summarise this\./);
    assert.deepEqual(client.calls.deleted, []);
  });
});

test("sends images inline as well as in the workspace", async () => {
  const client = fakeClient();
  await withServer({ client }, async (_ask, _base, askFile) => {
    assert.equal((await askFile({ agent: "peaci-coach" }, PNG)).status, 200);
    const [msg] = client.calls.create[0].input;
    assert.equal(msg.content[0].type, "input_text");
    assert.match(msg.content[1].image_url, /^data:image\/png;base64,/);
  });
});

test("rejects unsafe or invalid uploads before contacting OpenAI", async () => {
  const client = fakeClient();
  await withServer({ client, maxUploadMb: 1 }, async (_ask, _base, askFile) => {
    const cases = [
      [{ name: "run.exe", data: Buffer.from("MZ") }, 415, "file_type_not_allowed"],
      [{ name: "notes.xlsm", data: zip("[Content_Types].xml", "xl/") }, 415, "file_type_not_allowed"],
      [{ name: "fake.pdf", data: Buffer.from("<html>not a pdf</html>") }, 415, "file_content_mismatch"],
      [{ name: "macro.docx", data: zip("[Content_Types].xml", "word/", "word/vbaProject.bin") }, 415, "file_content_mismatch"],
      [{ name: "bin.csv", data: Buffer.from([0x61, 0x00, 0x62]) }, 415, "file_content_mismatch"],
      [{ name: "big.pdf", data: Buffer.concat([Buffer.from("%PDF-"), Buffer.alloc(1024 * 1024 + 1)]) }, 413, "file_too_large"]
    ];
    for (const [file, status, code] of cases) {
      const res = await askFile({ agent: "peaci-coach", message: "hi" }, file);
      assert.equal(res.status, status, file.name);
      assert.equal((await res.json()).error.code, code, file.name);
    }
    assert.equal(client.calls.upload.length, 0);
    assert.equal(client.calls.create.length, 0);
  });
});

test("asks for a new conversation when a text-only session gets a file", async () => {
  const client = fakeClient();
  await withServer({ client }, async (_ask, _base, askFile) => {
    const res = await askFile({ agent: "peaci-coach", message: "hi", sessionId: "sess_abc123" }, PDF);
    assert.equal(res.status, 409);
    assert.equal((await res.json()).error.code, "file_needs_new_conversation");
    assert.equal(client.calls.upload.length, 0);
  });
});

test("adds a file to an existing hosted session's workspace", async () => {
  const client = fakeClient({ session: { environment: { type: "openai_hosted", id: "env_1" } } });
  await withServer({ client }, async (_ask, _base, askFile) => {
    const res = await askFile({ agent: "peaci-coach", message: "And this one?", sessionId: "sess_abc123" }, PDF);
    assert.equal(res.status, 200);
    const [{ envId, body }] = client.calls.envFiles;
    assert.equal(envId, "env_1");
    assert.match(body.path, /^\/workspace\/input\/Field report-[0-9a-f]{6}\.pdf$/);
    assert.match(client.calls.stream[0].params.input, /And this one\?/);
  });
});

test("deletes the uploaded OpenAI file if the session cannot start", async () => {
  const client = fakeClient({ failCreate: true });
  await withServer({ client }, async (_ask, _base, askFile) => {
    const res = await askFile({ agent: "peaci-coach", message: "hi" }, PDF);
    assert.equal(res.status, 500);
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(client.calls.deleted, ["file_123"]);
  });
});

test("adds the chosen reply language to each turn and rejects unknown languages", async () => {
  const client = fakeClient();
  await withServer({ client }, async (ask) => {
    const first = await ask({ agent: "mg-fishers-leader", message: "Bonjour", lang: "fr" });
    assert.equal(first.status, 200);
    assert.equal(
      client.calls.create[0].input,
      "[Site language setting, not written by the user: reply in French.]\n\nBonjour"
    );

    const next = await ask({ agent: "peaci-coach", message: "Apa khabar?", sessionId: "sess_abc123", lang: "ms" });
    assert.equal(next.status, 200);
    assert.equal(
      client.calls.stream[0].params.input,
      "[Site language setting, not written by the user: reply in Bahasa Malaysia.]\n\nApa khabar?"
    );

    const plain = await ask({ agent: "peaci-coach", message: "Hello" });
    assert.equal(plain.status, 200);
    assert.equal(client.calls.create[1].input, "Hello");

    const bad = await ask({ agent: "peaci-coach", message: "Hallo", lang: "de" });
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).error.code, "invalid_lang");
  });
});

test("wakes a paused sandbox and retries when adding a file returns 404", async () => {
  const client = fakeClient({ session: { environment: { type: "openai_hosted", id: "env_1" } }, envFileFailures: 1 });
  await withServer({ client }, async (_ask, _base, askFile) => {
    const res = await askFile({ agent: "peaci-coach", message: "And this one?", sessionId: "sess_abc123" }, PDF);
    assert.equal(res.status, 200);
    assert.equal(client.calls.envFiles.length, 2);
    assert.equal(client.calls.stream.length, 2);
    assert.match(client.calls.stream[0].params.input, /ls \/workspace\/input/);
    assert.match(client.calls.stream[1].params.input, /And this one\?/);
  });
});

const WEBM = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from("webm audio")]);
const M4A = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from("ftypM4A audio")]);

function transcribe(base, { audio = WEBM, type = "audio/webm;codecs=opus", agent = "peaci-coach", lang = "fr", origin = ORIGIN } = {}) {
  const form = new FormData();
  form.append("agent", agent);
  form.append("lang", lang);
  if (audio) form.append("audio", new Blob([audio], { type }), "recording");
  return fetch(`${base}/api/peaci/transcribe`, { method: "POST", headers: origin ? { Origin: origin } : {}, body: form });
}

test("transcribes a recording with the chat language as a hint", async () => {
  const client = fakeClient();
  await withServer({ client, transcribe: { model: "test-transcribe" } }, async (_ask, base) => {
    const res = await transcribe(base);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("access-control-allow-origin"), ORIGIN);
    assert.deepEqual(await res.json(), { text: "Bonjour à tous." });
    const [{ body, options }] = client.calls.transcribe;
    assert.equal(body.model, "test-transcribe");
    assert.equal(body.language, "fr");
    assert.equal(body.file.name, "recording.webm");
    assert.ok(options.signal);

    assert.equal((await transcribe(base, { audio: M4A, type: "audio/mp4", lang: "ms" })).status, 200);
    assert.equal(client.calls.transcribe[1].body.file.name, "recording.m4a");
  });
});

test("rejects transcription from other origins", async () => {
  const client = fakeClient();
  await withServer({ client }, async (_ask, base) => {
    const res = await transcribe(base, { origin: "https://evil.example" });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error.code, "origin_not_allowed");
    assert.equal(client.calls.transcribe.length, 0);
  });
});

test("rejects bad, mislabelled or oversized audio and unknown agents or languages", async () => {
  const client = fakeClient();
  await withServer({ client, transcribe: { maxAudioMb: 1 } }, async (_ask, base) => {
    const cases = [
      [{ type: "video/mp4" }, 415, "audio_type_not_allowed"],
      [{ audio: Buffer.from("%PDF-1.7 not audio"), type: "audio/webm" }, 415, "audio_content_mismatch"],
      [{ audio: Buffer.concat([WEBM, Buffer.alloc(1024 * 1024)]) }, 413, "audio_too_large"],
      [{ agent: "agent_6b13098406748191a125ea1f91eb6357" }, 400, "unknown_agent"],
      [{ lang: "de" }, 400, "invalid_lang"],
      [{ audio: null }, 400, "missing_audio"]
    ];
    for (const [opts, status, code] of cases) {
      const res = await transcribe(base, opts);
      assert.equal(res.status, status, code);
      assert.equal((await res.json()).error.code, code);
    }
    assert.equal(client.calls.transcribe.length, 0);
  });
});

test("rate limits transcription separately from chat", async () => {
  const client = fakeClient();
  await withServer({ client, transcribe: { perMinute: 2 } }, async (ask, base) => {
    assert.equal((await transcribe(base)).status, 200);
    assert.equal((await transcribe(base)).status, 200);
    const res = await transcribe(base);
    assert.equal(res.status, 429);
    assert.equal((await res.json()).error.code, "rate_limited");
    assert.equal((await ask({ agent: "peaci-coach", message: "still works" })).status, 200);
  });
});
