import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { Duplex } from "node:stream";
import WebSocket from "ws";
import {
  issueChirp3Ticket,
  verifyChirp3Ticket,
  chirp3StreamUrl,
} from "../../../netlify/functions/shared/chirp3Ticket.ts";
import { createChirp3Server } from "../server.mjs";
import { buildRecognitionRequest } from "../config.mjs";
import { buildGeminiSetup, createGeminiStreamFactory } from "../geminiLive.mjs";
import { EventEmitter } from "node:events";

const secret = "test-secret-with-at-least-32-characters";
const audience = "ws://localhost:8080/v1/stream";
const origin = "https://run.pavlovia.org";
const claims = { audience, origin, session: "a".repeat(64) };
const configuration = {
  type: "start",
  protocolVersion: 1,
  utteranceId: "trial-1",
  languageCode: "en-US",
  keyterms: ["cat", "dog", "fish"],
  useKeyterms: true,
};

class FakeGoogle extends Duplex {
  requests = [];
  constructor() {
    super({ objectMode: true });
  }
  _read() {}
  _write(message, _encoding, done) {
    this.requests.push(message);
    done();
  }
  _final(done) {
    done();
  }
  result(text, isFinal = true) {
    this.push({ results: [{ isFinal, alternatives: [{ transcript: text }] }] });
  }
  complete() {
    this.push(null);
    this.emit("status", { code: 0 });
  }
}

class SlowGoogle extends FakeGoogle {
  releaseConfig;
  _write(message, encoding, done) {
    if (message.streamingConfig) {
      this.requests.push(message);
      this.releaseConfig = done;
      return;
    }
    super._write(message, encoding, done);
  }
}

async function harness(
  t,
  { makeStream = () => new FakeGoogle(), path = "/v1/stream", ...options } = {},
) {
  const streams = [];
  const service = createChirp3Server({
    project: "test-project",
    location: "eu",
    publicUrl: audience,
    ticketSecret: secret,
    createStream: () => {
      const stream = makeStream();
      streams.push(stream);
      return stream;
    },
    ...options,
  });
  service.server.listen(0, "127.0.0.1");
  await once(service.server, "listening");
  t.after(async () => {
    await service.close();
  });
  const ws = new WebSocket(
    `ws://127.0.0.1:${service.server.address().port}${path}`,
    { origin },
  );
  await once(ws, "open");
  const messages = [];
  ws.on("message", (data) => {
    messages.push(JSON.parse(data.toString()));
  });
  const until = async (condition) => {
    const deadline = Date.now() + 3000;
    while (!condition()) {
      if (Date.now() > deadline)
        throw new Error(`Missing response: ${JSON.stringify(messages)}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  const wait = async (predicate) => {
    await until(() => messages.some(predicate));
    return messages.find(predicate);
  };
  const start = (overrides = {}) =>
    ws.send(
      JSON.stringify({
        ...configuration,
        token: issueChirp3Ticket(claims, secret),
        ...overrides,
      }),
    );
  const sendAudio = (data = Buffer.alloc(3200)) => ws.send(data);
  const finish = (settledRevision) =>
    ws.send(
      JSON.stringify({
        type: "finish",
        utteranceId: "trial-1",
        settledRevision,
      }),
    );
  return {
    ws,
    streams,
    messages,
    wait,
    until,
    start,
    service,
    sendAudio,
    finish,
  };
}

const geminiPath = "/v1/gemini/stream";
const geminiUrl = `ws://localhost:8080${geminiPath}`;
const geminiSecret = "separate-gemini-secret-with-32-characters";

class FakeGemini extends EventEmitter {
  readyState = 1;
  sent = [];
  holdFlush = false;
  releaseFlush;
  send(data, done) {
    const message = JSON.parse(data);
    this.sent.push(message);
    if (this.holdFlush && message.realtimeInput?.audioStreamEnd)
      this.releaseFlush = done;
    else done();
  }
  receive(message) {
    this.emit("message", Buffer.from(JSON.stringify(message)));
  }
  terminate() {
    this.readyState = 3;
    this.emit("close");
  }
}

async function geminiHarness(t, options = {}) {
  const sockets = [];
  const h = await harness(t, {
    path: geminiPath,
    finalizationMs: 400,
    gemini: {
      location: "us",
      publicUrl: geminiUrl,
      ticketSecret: geminiSecret,
      createStream: createGeminiStreamFactory(
        async () => {
          const ws = new FakeGemini();
          sockets.push(ws);
          return ws;
        },
        { signalledDrainMs: 10, quietDrainMs: 40, ...options },
      ),
    },
  });
  const start = (supportsSettledCompletion = true) =>
    h.start({
      token: issueChirp3Ticket(
        { ...claims, audience: geminiUrl },
        geminiSecret,
      ),
      ...(supportsSettledCompletion && { settledCompletion: true }),
    });
  const setup = async (supportsSettledCompletion = true) => {
    start(supportsSettledCompletion);
    await h.wait(({ type }) => type === "ready");
    h.sendAudio();
    await h.until(() => sockets[0]?.sent.length === 1);
    sockets[0].receive({ setupComplete: {} });
    return sockets[0];
  };
  return { ...h, startGemini: start, setup, upstream: sockets };
}

test("Gemini uses the trial locale and optional vocabulary without enabling session resumption", () => {
  const setup = buildGeminiSetup("test-project", "us", configuration);
  assert.equal(
    setup.model,
    "projects/test-project/locations/us/publishers/google/models/gemini-3.5-transcribe-live",
  );
  assert.deepEqual(setup.inputAudioTranscription, {
    mode: "VERBATIM",
    languageCodes: ["en-US"],
    customVocabulary: ["cat", "dog", "fish"],
  });
  assert.equal("sessionResumption" in setup, false);
  assert.equal(
    "customVocabulary" in
      buildGeminiSetup("test-project", "us", {
        ...configuration,
        useKeyterms: false,
      }).inputAudioTranscription,
    false,
  );
});

test("Gemini waits for setup, flushes all PCM in order, and drains late committed segments", async (t) => {
  const h = await geminiHarness(t);
  h.startGemini();
  const ready = await h.wait(({ type }) => type === "ready");
  assert.equal(ready.provider, "gemini-live");
  assert.equal(h.upstream.length, 0);
  h.sendAudio(Buffer.from([1, 0, 2, 0]));
  h.sendAudio(Buffer.from([3, 0]));
  h.finish();
  await h.until(() => h.upstream[0]?.sent.length === 1);
  const upstream = h.upstream[0];
  assert.ok(upstream.sent[0].setup);
  upstream.receive({ setupComplete: {} });
  await h.until(() => upstream.sent.length === 4);
  assert.deepEqual(
    upstream.sent
      .slice(1)
      .map(({ realtimeInput }) =>
        realtimeInput.audio
          ? [...Buffer.from(realtimeInput.audio.data, "base64")]
          : realtimeInput,
      ),
    [[1, 0, 2, 0], [3, 0], { audioStreamEnd: true }],
  );
  upstream.receive({
    serverContent: { inputTranscription: { text: "cat dog" } },
  });
  await h.wait(({ type }) => type === "segment");
  assert.equal(
    h.messages.some(({ type }) => type === "complete"),
    false,
  );
  upstream.receive({
    serverContent: { interimInputTranscription: { text: "fish" } },
  });
  await h.wait(({ type }) => type === "partial");
  upstream.receive({
    serverContent: { inputTranscription: { text: "fish", finished: true } },
  });
  await h.wait(({ type }) => type === "complete");
  assert.deepEqual(
    h.messages.filter(({ type }) => type === "segment").map(({ text }) => text),
    ["cat dog", "fish"],
  );
  assert.equal(h.streams.length, 0);
});

test("Gemini rejects Chirp tickets before opening an upstream stream", async (t) => {
  const h = await geminiHarness(t);
  h.start();
  assert.equal(
    (await h.wait(({ type }) => type === "error")).code,
    "authenticationFailure",
  );
  assert.equal(h.upstream.length, 0);
});

test("an unresolved Gemini interim is forwarded without becoming a committed answer", async (t) => {
  const h = await geminiHarness(t);
  const upstream = await h.setup();
  upstream.receive({
    serverContent: { interimInputTranscription: { text: "ca" } },
  });
  await h.wait(({ type }) => type === "partial");
  h.finish();
  await h.wait(({ type }) => type === "audioFlushed");
  assert.equal(
    h.messages.some(({ type }) =>
      ["segment", "complete", "error"].includes(type),
    ),
    false,
  );
});

test("an explicitly acknowledged empty Gemini response can complete", async (t) => {
  const h = await geminiHarness(t);
  const upstream = await h.setup();
  h.finish();
  await h.until(() =>
    upstream.sent.some(({ realtimeInput }) => realtimeInput?.audioStreamEnd),
  );
  upstream.receive({
    serverContent: { inputTranscription: { finished: true, text: "" } },
  });
  await h.wait(({ type }) => type === "complete");
  assert.deepEqual(
    h.messages.map(({ type }) => type),
    ["ready", "audioFlushed", "complete"],
  );
  assert.equal(
    h.messages.some(({ type }) => type === "segment"),
    false,
  );
});

test("Gemini fast completion still waits for the upstream flush write", async (t) => {
  const h = await geminiHarness(t, {
    quietDrainMs: 2000,
    signalledDrainMs: 2000,
  });
  const upstream = await h.setup();
  upstream.holdFlush = true;
  upstream.receive({
    serverContent: { inputTranscription: { text: "cat dog fish" } },
  });
  await h.wait(({ type }) => type === "segment");
  assert.equal(h.messages[0].settledCompletion, true);
  h.sendAudio(Buffer.from([4, 0]));
  h.finish(1);
  await h.until(() => upstream.releaseFlush);
  assert.deepEqual(
    upstream.sent.slice(-2).map(({ realtimeInput }) => realtimeInput),
    [
      { audio: { mimeType: "audio/pcm;rate=16000", data: "BAA=" } },
      { audioStreamEnd: true },
    ],
  );
  assert.equal(
    h.messages.some(({ type }) => type === "complete"),
    false,
  );
  upstream.releaseFlush();
  await h.wait(({ type }) => type === "complete");
  assert.deepEqual(
    h.messages.slice(-2).map(({ type }) => type),
    ["audioFlushed", "complete"],
  );
  assert.equal(h.messages.filter(({ type }) => type === "complete").length, 1);
});

test("Gemini can fast-complete after the flush only for the current settled revision", async (t) => {
  const h = await geminiHarness(t, {
    quietDrainMs: 2000,
    signalledDrainMs: 2000,
  });
  const upstream = await h.setup();
  h.finish();
  await h.until(() =>
    upstream.sent.some(({ realtimeInput }) => realtimeInput?.audioStreamEnd),
  );
  const receive = (serverContent) => upstream.receive({ serverContent });
  const accept = (settledRevision) =>
    h.ws.send(
      JSON.stringify({
        type: "acceptSettled",
        utteranceId: configuration.utteranceId,
        settledRevision,
      }),
    );
  receive({
    inputTranscription: { text: "cat" },
    interimInputTranscription: { text: "don't" },
  });
  assert.equal(
    (await h.wait(({ type }) => type === "segment")).interimText,
    "don't",
  );
  accept(1);
  receive({ inputTranscription: { text: "don't know" } });
  await h.wait(({ text }) => text === "don't know");
  accept(1);
  assert.equal(
    h.messages.some(({ type }) => type === "complete"),
    false,
  );
  accept(2);
  await h.wait(({ type }) => type === "complete");
});

test("a Gemini speech-state signal alone does not reject an empty result", async (t) => {
  const h = await geminiHarness(t);
  const upstream = await h.setup();
  h.finish();
  await h.until(() =>
    upstream.sent.some(({ realtimeInput }) => realtimeInput?.audioStreamEnd),
  );
  upstream.receive({ serverContent: { speechState: "SPEECH" } });
  upstream.receive({
    serverContent: { inputTranscription: { finished: true, text: "" } },
  });
  await h.wait(({ type }) => type === "complete");
});

test("a Gemini error after an earlier committed word still fails the trial", async (t) => {
  const h = await geminiHarness(t, { quietDrainMs: 2000 });
  const upstream = await h.setup();
  upstream.receive({
    serverContent: { inputTranscription: { text: "cat" } },
  });
  await h.wait(({ type }) => type === "segment");
  h.finish();
  await h.wait(({ type }) => type === "audioFlushed");
  upstream.receive({ error: { code: 8 } });
  assert.equal(
    (await h.wait(({ type }) => type === "error")).code,
    "quotaExceeded",
  );
  assert.equal(
    h.messages.some(({ type }) => type === "complete"),
    false,
  );
});

test("a failed Gemini flush does not acknowledge audio delivery", async (t) => {
  const h = await geminiHarness(t);
  const upstream = await h.setup();
  upstream.holdFlush = true;
  h.finish();
  await h.until(() => upstream.releaseFlush);
  upstream.releaseFlush(new Error("send failed"));
  await h.wait(({ type }) => type === "error");
  assert.equal(
    h.messages.some(
      ({ type }) => type === "audioFlushed" || type === "complete",
    ),
    false,
  );
});

test("an older Gemini client gets only the original segment, partial and completion messages", async (t) => {
  const h = await geminiHarness(t);
  const upstream = await h.setup(false);
  assert.equal(h.messages[0].settledCompletion, undefined);
  upstream.receive({
    serverContent: {
      inputTranscription: { text: "cat" },
      interimInputTranscription: { text: "do" },
    },
  });
  await h.wait(({ type }) => type === "partial");
  upstream.receive({ serverContent: { inputTranscription: { text: "dog" } } });
  h.finish();
  await h.wait(({ type }) => type === "complete");
  assert.deepEqual(
    h.messages.slice(1).map(({ type }) => type),
    ["segment", "partial", "segment", "complete"],
  );
  assert.equal(h.messages[1].interimText, undefined);
});

const geminiDrain = async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const upstream = new FakeGemini();
  const stream = createGeminiStreamFactory(async () => upstream, {
    now: () => Date.now(),
  })();
  const segments = [];
  stream.on("data", ({ results }) => {
    if (results[0].isFinal)
      segments.push(results[0].alternatives[0].transcript);
  });
  let ends = 0;
  stream.on("end", () => ends++);
  t.after(() => stream.destroy());
  stream.write({ model: "gemini" });
  await Promise.resolve();
  upstream.receive({ setupComplete: {} });
  stream.write({ audio: Buffer.from([1, 0]) });
  return {
    finish: () => stream.end(),
    receive: (serverContent) => upstream.receive({ serverContent }),
    tick: (ms) => t.mock.timers.tick(ms),
    segments,
    ends: () => ends,
  };
};

test("only the first post-flush generationComplete starts the 800 ms window", async (t) => {
  const g = await geminiDrain(t);
  g.receive({
    inputTranscription: { text: "cat dog" },
    generationComplete: true,
  });
  g.finish();
  g.receive({ turnComplete: true, interactionStatus: "IDLE" });
  g.tick(1000);
  assert.equal(g.ends(), 0);
  g.receive({ generationComplete: true });
  g.tick(600);
  g.receive({ generationComplete: true });
  g.tick(199);
  assert.equal(g.ends(), 0);
  g.tick(1);
  assert.equal(g.ends(), 1);
});

test("new final text extends the Gemini drain and unresolved interim blocks it", async (t) => {
  const g = await geminiDrain(t);
  g.receive({ inputTranscription: { text: "cat dog" } });
  g.finish();
  g.receive({ generationComplete: true });
  g.tick(799);
  g.receive({ interimInputTranscription: { text: "fi" } });
  g.tick(1000);
  assert.equal(g.ends(), 0);
  g.receive({ inputTranscription: { text: "fish" } });
  g.tick(799);
  assert.equal(g.ends(), 0);
  g.tick(1);
  assert.equal(g.ends(), 1);
  assert.deepEqual(g.segments, ["cat dog", "fish"]);
});

test("settled incomplete Gemini responses without a fresh generationComplete use the 3 s fallback", async (t) => {
  const g = await geminiDrain(t);
  g.finish();
  g.tick(2300);
  g.receive({ inputTranscription: { text: "cat dog" } });
  g.tick(699);
  assert.equal(g.ends(), 0);
  g.tick(1);
  assert.equal(g.ends(), 1);
  assert.deepEqual(g.segments, ["cat dog"]);
});

test("Gemini turn metadata and an empty segment before finish do not end capture", async (t) => {
  const g = await geminiDrain(t);
  g.receive({ inputTranscription: { finished: true, text: "" } });
  g.finish();
  g.receive({
    generationComplete: true,
    turnComplete: true,
    interactionStatus: "IDLE",
    interrupted: true,
  });
  g.tick(5000);
  assert.equal(g.ends(), 0);
  assert.deepEqual(g.segments, []);
});

test("tickets bind origin and relay audience, expire, and reject tampering", () => {
  const token = issueChirp3Ticket(claims, secret, 100000);
  assert.equal(
    verifyChirp3Ticket(token, secret, audience, origin, 101000).session,
    claims.session,
  );
  assert.throws(() =>
    verifyChirp3Ticket(token, secret, audience, origin, 160000),
  );
  assert.throws(() =>
    verifyChirp3Ticket(token, secret, audience, "https://evil.invalid", 101000),
  );
  assert.throws(() =>
    verifyChirp3Ticket(token, secret, audience + "other", origin, 101000),
  );
  const [payload, signature] = token.split(".");
  assert.throws(() =>
    verifyChirp3Ticket(
      payload + "a." + signature,
      secret,
      audience,
      origin,
      101000,
    ),
  );
  assert.throws(() => issueChirp3Ticket(claims, "short"));
  assert.throws(() =>
    chirp3StreamUrl("wss://example.run.app/v1/stream?token=secret"),
  );
});

test("recognition uses mono 16k PCM, the condition language, and only the current targets", () => {
  const request = buildRecognitionRequest("test-project", "eu", configuration);
  assert.equal(
    request.recognizer,
    "projects/test-project/locations/eu/recognizers/_",
  );
  assert.equal(request.streamingConfig.config.model, "chirp_3");
  assert.deepEqual(request.streamingConfig.config.languageCodes, ["en-US"]);
  assert.deepEqual(request.streamingConfig.config.explicitDecodingConfig, {
    encoding: "LINEAR16",
    sampleRateHertz: 16000,
    audioChannelCount: 1,
  });
  assert.deepEqual(
    request.streamingConfig.config.adaptation.phraseSets[0].inlinePhraseSet
      .phrases,
    [{ value: "cat" }, { value: "dog" }, { value: "fish" }],
  );
  assert.equal(
    buildRecognitionRequest("test-project", "eu", {
      ...configuration,
      useKeyterms: false,
    }).streamingConfig.config.adaptation,
    undefined,
  );
  assert.throws(() =>
    buildRecognitionRequest("test-project", "eu", {
      ...configuration,
      languageCode: "",
    }),
  );
});

test("streams audio immediately and retains segments until an explicit successful finish", async (t) => {
  const h = await harness(t);
  h.start();
  await h.wait((m) => m.type === "ready");
  assert.equal(h.streams.length, 0);
  h.ws.send(Buffer.from([1, 0, 2, 0]));
  await h.until(() => h.streams[0]?.requests.length === 2);
  assert.deepEqual(h.streams[0].requests[1], {
    audio: Buffer.from([1, 0, 2, 0]),
  });
  h.streams[0].result("cat");
  await h.wait((m) => m.type === "segment");
  assert.equal(
    h.messages.some((m) => m.type === "complete"),
    false,
  );
  h.ws.send(JSON.stringify({ type: "finish", utteranceId: "trial-1" }));
  await new Promise((resolve) => setTimeout(resolve, 10));
  h.streams[0].result("dog fish");
  h.streams[0].complete();
  await h.wait((m) => m.type === "complete");
  assert.deepEqual(
    h.messages.filter((m) => m.type === "segment").map((m) => m.text),
    ["cat", "dog fish"],
  );
});

test("ready sockets can wait for audio without allocating a Google stream", async (t) => {
  const h = await harness(t);
  h.start();
  await h.wait((m) => m.type === "ready");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(h.streams.length, 0);
  const closed = once(h.ws, "close");
  h.ws.close();
  await closed;
  assert.equal(h.streams.length, 0);
});

test("preserves the first audio chunks and finish while the provider is opening", async (t) => {
  const h = await harness(t, { makeStream: () => new SlowGoogle() });
  h.start();
  await h.wait((m) => m.type === "ready");
  const chunks = [Buffer.from([1, 0]), Buffer.from([2, 0]), Buffer.alloc(2)];
  const order = [];
  for (const audio of chunks) h.sendAudio(audio);
  h.finish();
  await h.until(() => h.streams[0]?.releaseConfig);
  const stream = h.streams[0];
  assert.equal(stream.requests.length, 1);
  assert.ok(stream.requests[0].streamingConfig);
  stream.once("finish", () => order.push("finish"));
  stream.releaseConfig();
  await h.until(() => order.length === 1);
  assert.deepEqual(
    stream.requests.slice(1),
    chunks.map((audio) => ({ audio })),
  );
  assert.equal(h.streams.length, 1);
  stream.complete();
  await h.wait((m) => m.type === "complete");
});

test("bounds queued audio when the provider cannot accept the initial config", async (t) => {
  const h = await harness(t, { makeStream: () => new SlowGoogle() });
  h.start();
  await h.wait((m) => m.type === "ready");
  for (let i = 0; i < 17; i++) h.sendAudio(Buffer.from([1, 0]));
  assert.equal(
    (await h.wait((m) => m.type === "error")).code,
    "providerUnavailable",
  );
  assert.equal(h.streams.length, 1);
  assert.equal(h.streams[0].requests.length, 1);
  assert.equal(h.streams[0].destroyed, true);
  assert.equal(
    h.messages.some((m) => m.type === "complete"),
    false,
  );
});

test("rejects finish without audio without starting a Google stream", async (t) => {
  const h = await harness(t);
  h.start();
  await h.wait((m) => m.type === "ready");
  h.finish();
  assert.equal((await h.wait((m) => m.type === "error")).code, "invalidAudio");
  assert.equal(h.streams.length, 0);
});

test("a provider startup error after ready fails the trial without reconnecting", async (t) => {
  let attempts = 0;
  const h = await harness(t, {
    makeStream: () => {
      attempts++;
      throw new Error("private startup detail");
    },
  });
  h.start();
  await h.wait((m) => m.type === "ready");
  assert.equal(attempts, 0);
  h.sendAudio();
  h.sendAudio();
  assert.equal(
    (await h.wait((m) => m.type === "error")).code,
    "providerUnavailable",
  );
  assert.equal(attempts, 1);
  assert.equal(
    h.messages.some((m) => m.type === "complete"),
    false,
  );
  assert.doesNotMatch(JSON.stringify(h.messages), /private startup detail/);
});

test("a successful Google stream with no recognized words acknowledges an empty response", async (t) => {
  const h = await harness(t);
  h.start();
  await h.wait((m) => m.type === "ready");
  h.ws.send(Buffer.alloc(3200));
  h.ws.send(JSON.stringify({ type: "finish", utteranceId: "trial-1" }));
  await new Promise((resolve) => setTimeout(resolve, 10));
  h.streams[0].complete();
  await h.wait((m) => m.type === "complete");
  assert.equal(
    h.messages.some((m) => m.type === "segment"),
    false,
  );
});

test("failed Google stream never acknowledges a participant response", async (t) => {
  const h = await harness(t);
  h.start();
  await h.wait((m) => m.type === "ready");
  h.sendAudio();
  await h.until(() => h.streams[0]);
  h.streams[0].destroy(
    Object.assign(new Error("private upstream detail"), { code: 8 }),
  );
  assert.equal((await h.wait((m) => m.type === "error")).code, "quotaExceeded");
  assert.equal(
    h.messages.some((m) => m.type === "complete"),
    false,
  );
  assert.equal(
    JSON.stringify(h.messages).includes("private upstream detail"),
    false,
  );
});

test("bad credentials cannot allocate a Google stream", async (t) => {
  const h = await harness(t);
  h.start({ token: "invalid" });
  assert.equal(
    (await h.wait((m) => m.type === "error")).code,
    "authenticationFailure",
  );
  assert.equal(h.streams.length, 0);
});

test("client disconnect destroys its Google stream", async (t) => {
  const h = await harness(t);
  h.start();
  await h.wait((m) => m.type === "ready");
  h.sendAudio();
  await h.until(() => h.streams[0]);
  h.ws.close();
  await once(h.ws, "close");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(h.streams[0].destroyed, true);
});

test("missing provider completion times out without fabricating an empty response", async (t) => {
  const h = await harness(t, { finalizationMs: 30 });
  h.start();
  await h.wait((m) => m.type === "ready");
  h.ws.send(Buffer.alloc(3200));
  h.ws.send(JSON.stringify({ type: "finish", utteranceId: "trial-1" }));
  await h.wait((m) => m.type === "error");
  assert.equal(
    h.messages.some((m) => m.type === "complete"),
    false,
  );
});

test("audio flood is rejected before Google can buffer it", async (t) => {
  const h = await harness(t);
  h.start();
  await h.wait((m) => m.type === "ready");
  for (let i = 0; i < 5; i++) h.ws.send(Buffer.alloc(24000));
  await h.wait((m) => m.type === "error");
  assert.equal(
    h.messages.some((m) => m.type === "complete"),
    false,
  );
});

test("a provider stream ending before finish is a technical failure, even with final words", async (t) => {
  const h = await harness(t);
  h.start();
  await h.wait((m) => m.type === "ready");
  h.sendAudio();
  await h.until(() => h.streams[0]);
  h.streams[0].result("cat dog fish");
  h.streams[0].complete();
  await h.wait((m) => m.type === "error");
  assert.equal(
    h.messages.some((m) => m.type === "complete"),
    false,
  );
});

test("a ticket cannot be replayed on another connection in the same process", async (t) => {
  const h = await harness(t);
  const token = issueChirp3Ticket(claims, secret);
  h.start({ token });
  await h.wait((m) => m.type === "ready");
  const second = new WebSocket(
    `ws://127.0.0.1:${h.service.server.address().port}/v1/stream`,
    { origin },
  );
  await once(second, "open");
  const reply = once(second, "message");
  second.send(JSON.stringify({ ...configuration, token }));
  assert.equal(
    JSON.parse((await reply)[0].toString()).code,
    "authenticationFailure",
  );
  assert.equal(h.streams.length, 0);
});

test("connections keep target hints isolated from other trials", async (t) => {
  const h = await harness(t);
  h.start();
  await h.wait((m) => m.type === "ready");
  const second = new WebSocket(
    `ws://127.0.0.1:${h.service.server.address().port}/v1/stream`,
    { origin },
  );
  await once(second, "open");
  const ready = once(second, "message");
  second.send(
    JSON.stringify({
      ...configuration,
      utteranceId: "trial-2",
      keyterms: ["red", "blue"],
      token: issueChirp3Ticket(claims, secret),
    }),
  );
  assert.equal(JSON.parse((await ready)[0].toString()).utteranceId, "trial-2");
  assert.equal(h.streams.length, 0);
  h.sendAudio();
  await h.until(() => h.streams[0]?.requests.length === 2);
  second.send(Buffer.alloc(3200));
  await h.until(() => h.streams[1]?.requests.length === 2);
  const hints = (stream) =>
    stream.requests[0].streamingConfig.config.adaptation.phraseSets[0].inlinePhraseSet.phrases.map(
      (phrase) => phrase.value,
    );
  assert.deepEqual(hints(h.streams[0]), ["cat", "dog", "fish"]);
  assert.deepEqual(hints(h.streams[1]), ["red", "blue"]);
  second.close();
});

test("unknown origins cannot allocate a connection or Google stream", async (t) => {
  const h = await harness(t);
  const untrusted = new WebSocket(
    `ws://127.0.0.1:${h.service.server.address().port}/v1/stream`,
    { origin: "https://untrusted.invalid" },
  );
  const rejected = await once(untrusted, "error");
  assert.match(rejected[0].message, /403/);
  assert.equal(h.streams.length, 0);
});
