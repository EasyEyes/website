import assert from "node:assert/strict";
import test from "node:test";
import proxy from "../functions/prolific/index.mts";
import lookup from "../functions/prolific-access/index.mts";
import submit from "../functions/prolific-access-request/index.mts";

test("Prolific entry points correlate requests and responses without logging private data", async (t) => {
  const info = t.mock.method(console, "info", () => {});
  const warn = t.mock.method(console, "warn", () => {});
  const makeRequest = (path: string, method: string) =>
    new Request(
      `https://easyeyes.app/.netlify/functions/${path}?private=secret-query`,
      {
        method,
        headers: { authorization: "Token secret-token" },
        ...(method === "POST" ? { body: "private-body@example.com" } : {}),
      },
    );
  const responses = await Promise.all([
    proxy(makeRequest("prolific/secret-path", "GET")),
    lookup(makeRequest("prolific-access", "POST")),
    submit(makeRequest("prolific-access-request", "POST")),
  ]);
  assert.deepEqual(
    responses.map(({ status }) => status),
    [404, 400, 400],
  );

  const entries = [...info.mock.calls, ...warn.mock.calls].map(
    ({ arguments: [line] }) => {
      assert.doesNotMatch(String(line), /secret-|private-body/);
      return JSON.parse(String(line));
    },
  );
  for (const [name, status] of [
    ["prolific", 404],
    ["prolific-access", 400],
    ["prolific-access-request", 400],
  ]) {
    const input = entries.find(
      (entry) => entry.function === name && entry.event === "request",
    );
    const output = entries.find(
      (entry) => entry.function === name && entry.event === "response",
    );
    assert.ok(input?.requestId);
    assert.equal(input.hasAuthorization, true);
    assert.equal(output?.requestId, input.requestId);
    assert.equal(output?.status, status);
  }
  assert.equal(new Set(entries.map(({ requestId }) => requestId)).size, 3);
});

test("access logs report successful outcomes and upstream failures without provider data", async (t) => {
  const info = t.mock.method(console, "info", () => {});
  const warn = t.mock.method(console, "warn", () => {});
  const error = t.mock.method(console, "error", () => {});
  const request = () =>
    new Request("https://easyeyes.app/.netlify/functions/prolific-access", {
      method: "POST",
      headers: { authorization: "Token private-token" },
      body: "{}",
    });
  const upstream = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ id: "private-user", email: "private-user@example.com" }),
  );

  const success = await lookup(request(), { requestId: "success" });
  assert.deepEqual(await success.json(), { status: "authenticated" });

  upstream.mock.mockImplementation(async () => {
    throw new DOMException("private-upstream-message", "TimeoutError");
  });
  const failure = await lookup(request(), { requestId: "failure" });
  assert.equal(failure.status, 503);
  assert.deepEqual(await failure.json(), { status: "unavailable" });

  const entries = [
    ...info.mock.calls,
    ...warn.mock.calls,
    ...error.mock.calls,
  ].map(({ arguments: [line] }) => {
    assert.doesNotMatch(String(line), /private-/);
    return JSON.parse(String(line));
  });
  assert.ok(
    entries.some(
      ({ requestId, event, outcome }) =>
        requestId === "success" &&
        event === "access_outcome" &&
        outcome === "authenticated",
    ),
  );
  assert.ok(
    error.mock.calls
      .map(({ arguments: [line] }) => JSON.parse(String(line)))
      .some(
        ({ requestId, event, stage, reason }) =>
          requestId === "failure" &&
          event === "prolific_access_lookup_failed" &&
          stage === "scientist_identity" &&
          reason === "upstream_timeout",
      ),
  );
  assert.ok(
    entries.some(
      ({ requestId, event, status }) =>
        requestId === "failure" && event === "response" && status === 503,
    ),
  );
});
