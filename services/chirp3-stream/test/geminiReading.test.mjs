import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { issueChirp3Ticket } from "../../../netlify/functions/shared/chirp3Ticket.ts";
import { createPageTranscriber, createReadingServer } from "../geminiReading.mjs";

const origin = "https://run.pavlovia.org";
const secret = "reading-test-secret-with-at-least-32-characters";
const audience = "https://reading.run.app/v1/gemini/reading";
const MiB = 1024 * 1024;
const issue = (target = audience) =>
  issueChirp3Ticket(
    { origin, session: "a".repeat(64), audience: target },
    secret,
  );

async function startRelay(t, transcribePage) {
  const server = createReadingServer({
    publicUrl: audience,
    ticketSecret: secret,
    transcribePage,
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = "http://127.0.0.1:" + server.address().port;
  const endpoint = base + "/v1/gemini/reading";
  const post = (ticket, body = wav(), language = "fa-IR") =>
    fetch(endpoint, {
      method: "POST",
      headers: {
        origin,
        "Content-Type": "audio/wav",
        "X-Speech-Ticket": ticket,
        "Content-Language": language,
      },
      body,
    });
  return { base, endpoint, post };
}

function wav(bytes = 44 + 9600) {
  const b = Buffer.alloc(bytes);
  b.write("RIFF");
  b.writeUInt32LE(b.length - 8, 4);
  b.write("WAVEfmt ", 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(48000, 24);
  b.writeUInt32LE(96000, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write("data", 36);
  b.writeUInt32LE(b.length - 44, 40);
  return b;
}

test("the 30 MiB limit includes the header and rejects one extra PCM16 sample", async (t) => {
  const sizes = [];
  const { post } = await startRelay(t, async (audio) => {
    sizes.push(audio.length);
    return { candidates: [] };
  });
  const limit = 30 * MiB;
  assert.equal((await post(issue(), wav(limit))).status, 200);
  assert.equal((await post(issue(), wav(limit + 2))).status, 413);
  assert.deepEqual(sizes, [limit]);
});

for (const [bytes, timeoutMs] of [
  [MiB, 35000],
  [MiB + 2, 40000],
  [30 * MiB, 180000],
]) {
  test(`reading relay: ${bytes} WAV bytes time out at ${timeoutMs} ms`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const aborted = [];
    const { post } = await startRelay(t, async (_, signal) => {
      t.mock.timers.tick(timeoutMs - 1);
      aborted.push(signal.aborted);
      t.mock.timers.tick(1);
      aborted.push(signal.aborted);
      return { candidates: [] };
    });
    assert.equal((await post(issue(), wav(bytes))).status, 504);
    assert.deepEqual(aborted, [false, true]);
  });
}

test("reading capacity is per server and a slot reopens after completion", async (t) => {
  const release = Promise.withResolvers();
  let calls = 0;
  const first = await startRelay(t, async () => {
    if (++calls <= 2) await release.promise;
    return { candidates: [] };
  });
  const second = await startRelay(t, async () => ({ candidates: [] }));
  const uploads = Array.from({ length: 3 }, () => first.post(issue()));
  try {
    assert.equal((await Promise.race(uploads)).status, 429);
    assert.equal((await second.post(issue())).status, 200);
  } finally {
    release.resolve();
  }
  const statuses = (await Promise.all(uploads)).map((res) => res.status);
  assert.deepEqual(statuses.sort(), [200, 200, 429]);
  assert.equal((await first.post(issue())).status, 200);
});

test("reading relay: CORS, scoped tickets, WAV, provider request and redacted errors", async (t) => {
  let calls = 0;
  let limited;
  const reply = {
    candidates: [
      {
        finishReason: "STOP",
        content: {
          parts: [
            {
              audioTranscription: {
                words: [{ word: "test", startOffset: "0s", endOffset: "0.1s" }],
              },
            },
          ],
        },
      },
    ],
  };
  const auth = {
    getRequestHeaders: async () =>
      new Headers({ Authorization: "Bearer mock" }),
  };
  const page = createPageTranscriber(
    "test-project",
    "eu",
    auth,
    async (url, options) => {
      calls++;
      assert.equal(
        url,
        "https://aiplatform.eu.rep.googleapis.com/v1beta1/projects/test-project/locations/eu/publishers/google/models/gemini-transcribe-1:generateContent",
      );
      const payload = JSON.parse(options.body);
      assert.deepEqual(payload.generationConfig.audioTranscriptionConfig, {
        mode: "VERBATIM",
        languageCodes: ["fa-IR"],
        wordTimestamp: true,
      });
      assert.equal(
        payload.contents[0].parts[0].inlineData.data,
        wav().toString("base64"),
      );
      if (limited) return limited;
      return calls === 1
        ? Response.json(reply)
        : new Response("private provider error", { status: 503 });
    },
  );
  const { base, endpoint, post } = await startRelay(t, page);
  assert.equal(await (await fetch(base + "/health")).text(), "ok");
  for (const path of ["/v1/stream", "/v1/gemini/stream"])
    assert.equal((await fetch(base + path)).status, 404);
  const cors = await fetch(endpoint, {
    method: "OPTIONS",
    headers: { origin },
  });
  assert.equal(cors.status, 204);
  assert.equal(cors.headers.get("cache-control"), "no-store");
  assert.equal(cors.headers.get("access-control-allow-origin"), origin);
  assert.match(
    cors.headers.get("access-control-allow-headers"),
    /X-Speech-Ticket/i,
  );
  assert.equal(
    (await post(issue("wss://relay.run.app/v1/gemini/stream"))).status,
    403,
  );
  assert.equal((await post(issue(), Buffer.alloc(46))).status, 400);
  assert.equal((await post(issue(), wav(), "invalid tag")).status, 400);
  assert.equal((await post(issue(), wav(), "")).status, 400);
  assert.equal(calls, 0);
  const token = issue();
  const ok = await post(token);
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), reply);
  assert.equal((await post(token)).status, 403);
  assert.equal(calls, 1);
  const failed = await post(issue());
  assert.equal(failed.status, 502);
  assert.equal(await failed.text(), "");
  for (const after of ["3", "Wed, 21 Oct 2037 07:28:00 GMT", "private"]) {
    limited = new Response("private rate limit error", {
      status: 429,
      headers: { "Retry-After": after, "X-Internal": "private" },
    });
    const ticket = issue();
    const rejected = await post(ticket);
    assert.equal(rejected.status, 429);
    assert.equal(await rejected.text(), "");
    assert.equal(rejected.headers.get("X-Internal"), null);
    if (after === "private") assert.equal(rejected.headers.get("Retry-After"), null);
    else {
      assert.equal(rejected.headers.get("Retry-After"), after);
      assert.equal(rejected.headers.get("Access-Control-Expose-Headers"), "Retry-After");
    }
    assert.equal((await post(ticket)).status, 403);
  }
});
