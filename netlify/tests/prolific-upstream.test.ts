import assert from "node:assert/strict";
import test, { mock } from "node:test";

import {
  prolificUpstreamFetch,
  prolificHandler,
  responseWrapper,
} from "../functions/prolific/index.mts";

test("Prolific proxy exposes Retry-After to the browser", () => {
  const headers = new Headers({ "Retry-After": "7" });
  const result = responseWrapper(429, { error: "slow down" }, headers);
  assert.equal(result.statusCode, 429);
  assert.equal(result.headers["Retry-After"], "7");
  assert.equal(result.headers["Access-Control-Expose-Headers"], "Retry-After");
  assert.deepEqual(JSON.parse(result.body), { error: "slow down" });
});

test("Prolific upstream requests abort after 15 seconds", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const stalled = (_url: string, options: any) =>
    new Promise((_resolve, reject) => {
      options.signal.addEventListener("abort", () =>
        reject(new DOMException("The operation was aborted", "AbortError")),
      );
    });

  try {
    const promise = prolificUpstreamFetch(
      "https://api.prolific.com/api/v1/users/me/",
      {},
      stalled as any,
    );
    const rejection = assert.rejects(promise, /aborted/i);
    mock.timers.tick(15_000);
    await rejection;
  } finally {
    mock.timers.reset();
  }
});

const groupRequest = (projectId?: string) => ({
  httpMethod: "GET",
  path: "/.netlify/functions/prolific/participant-groups/",
  headers: { authorization: "Token fixture-scientist" },
  queryStringParameters: projectId ? { project_id: projectId } : {},
});

test("participant groups use the selected project's workspace and flat scope", async () => {
  const urls: string[] = [];
  const upstream = async (url: string, options: any) => {
    urls.push(url);
    assert.equal(options.headers.Authorization, "Token fixture-scientist");
    if (url === "https://api.prolific.com/api/v1/projects/opaque-project/")
      return Response.json({
        id: "opaque-project",
        workspace: "selected-workspace",
      });
    if (url === "https://api.prolific.com/api/v1/workspaces/")
      return Response.json({ results: [{ id: "other-workspace" }] });
    assert.equal(
      url,
      "https://api.prolific.com/api/v1/participant-groups/?workspace_id=selected-workspace",
    );
    return Response.json({ results: [{ id: "group-1", name: "testGroup" }] });
  };
  const result = await prolificHandler(
    groupRequest("opaque-project"),
    upstream as any,
  );
  assert.equal(result.statusCode, 200);
  assert.deepEqual(JSON.parse(result.body), {
    results: [{ id: "group-1", name: "testGroup" }],
  });
  assert.equal(urls.length, 2);
});

test("participant groups preserve the account workspace fallback", async () => {
  const urls: string[] = [];
  const result = await prolificHandler(groupRequest(), (async (url: string) => {
    urls.push(url);
    return url.endsWith("/workspaces/")
      ? Response.json([{ id: "account-workspace" }])
      : Response.json({ results: [] });
  }) as any);
  assert.equal(result.statusCode, 200);
  assert.deepEqual(urls, [
    "https://api.prolific.com/api/v1/workspaces/",
    "https://api.prolific.com/api/v1/participant-groups/?workspace_id=account-workspace",
  ]);
});

test("inaccessible selected projects never fall back to another workspace", async () => {
  let calls = 0;
  const result = await prolificHandler(
    groupRequest("private-project"),
    (async () => {
      calls++;
      return Response.json(
        { detail: "fixture private project" },
        { status: 404 },
      );
    }) as any,
  );
  assert.equal(result.statusCode, 404);
  assert.equal(calls, 1);
  assert.equal(JSON.parse(result.body).stage, "project");
});

test("group query rejection retains safe stage, status and Retry-After without raw data", async () => {
  const result = await prolificHandler(groupRequest(), (async (url: string) =>
    url.endsWith("/workspaces/")
      ? Response.json({ results: [{ id: "workspace" }] })
      : Response.json(
          { sensitive: "never forward raw provider data" },
          { status: 400, headers: { "Retry-After": "5" } },
        )) as any);
  assert.equal(result.statusCode, 400);
  assert.equal(JSON.parse(result.body).stage, "groups");
  assert.equal(result.headers["Retry-After"], "5");
  assert.doesNotMatch(result.body, /sensitive|never forward/);
});

test("group pagination collects all scoped pages and rejects incomplete or unsafe data", async () => {
  for (const mode of [
    "complete",
    "malformed",
    "foreign",
    "loop",
    "scope-change",
  ]) {
    let groupCalls = 0;
    const result = await prolificHandler(groupRequest(), (async (
      url: string,
    ) => {
      if (url.endsWith("/workspaces/"))
        return Response.json({ results: [{ id: "workspace" }] });
      groupCalls++;
      if (mode === "malformed") return Response.json({ next: null });
      if (mode === "foreign")
        return Response.json({
          results: [],
          next: "https://example.com/roster",
        });
      if (mode === "scope-change")
        return Response.json({
          results: [],
          next: "?workspace_id=other&offset=1",
        });
      if (mode === "loop") return Response.json({ results: [], next: url });
      return Response.json({
        results: [{ id: `group-${groupCalls}`, name: `Group ${groupCalls}` }],
        next: groupCalls === 1 ? "?workspace_id=workspace&offset=1" : null,
      });
    }) as any);
    assert.equal(result.statusCode, mode === "complete" ? 200 : 502, mode);
    assert.equal(groupCalls, mode === "complete" ? 2 : 1, mode);
    if (mode === "complete")
      assert.equal(JSON.parse(result.body).results.length, 2);
  }
});

test("project lookup failures preserve safe status without parsing provider bodies", async () => {
  for (const status of [400, 401, 403, 404, 429, 500]) {
    const result = await prolificHandler(
      groupRequest("project"),
      (async () =>
        new Response("private provider content", {
          status,
          headers: { "Retry-After": "9" },
        })) as any,
    );
    assert.equal(result.statusCode, status);
    assert.equal(JSON.parse(result.body).stage, "project");
    assert.equal(result.headers["Retry-After"], "9");
    assert.doesNotMatch(result.body, /private provider/);
  }
});

test("incomplete group totals cannot become successful empty rosters", async () => {
  const result = await prolificHandler(groupRequest(), (async (url: string) =>
    url.endsWith("/workspaces/")
      ? Response.json({ results: [{ id: "workspace" }] })
      : Response.json({ results: [], count: 2, next: null })) as any);
  assert.equal(result.statusCode, 502);
});

test("selected-project metadata must identify the requested project", async () => {
  let calls = 0;
  const result = await prolificHandler(
    groupRequest("expected-project"),
    (async () => {
      calls++;
      return calls === 1
        ? Response.json({ id: "different-project", workspace: "workspace" })
        : Response.json({ results: [] });
    }) as any,
  );
  assert.equal(result.statusCode, 502);
  assert.equal(calls, 1);
  assert.equal(JSON.parse(result.body).stage, "project");
});
