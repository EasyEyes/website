import assert from "node:assert/strict";
import test, { mock } from "node:test";

import {
  prolificHandler,
  prolificUpstreamFetch,
  responseWrapper,
} from "../functions/prolific/index.mts";
import type { FunctionRequest } from "../functions/shared/nativeHandler";

const projectStudiesRequest: FunctionRequest = {
  httpMethod: "GET",
  path: "/.netlify/functions/prolific/projects/project-123/studies/",
  headers: { authorization: "Token example" },
  body: null,
  queryStringParameters: {},
};

test("Prolific proxy uses the project study list endpoint without pagination parameters", async () => {
  const upstream = mock.fn(async (_url: string) =>
    Response.json({
      results: [{ id: "study-123", internal_name: "ColorRsvp17" }],
    }),
  );

  const result = await prolificHandler(projectStudiesRequest, upstream as any);

  assert.equal(upstream.mock.callCount(), 1);
  assert.equal(
    upstream.mock.calls[0].arguments[0],
    "https://api.prolific.com/api/v1/projects/project-123/studies/",
  );
  assert.equal(result.statusCode, 200);
  assert.deepEqual(JSON.parse(result.body), {
    results: [{ id: "study-123", internal_name: "ColorRsvp17" }],
  });
});

test("Prolific proxy preserves project lookup errors and retry guidance", async () => {
  const error = { error: { status: 429, detail: "Rate limited" } };
  const upstream = async () =>
    Response.json(error, { status: 429, headers: { "Retry-After": "7" } });

  const result = await prolificHandler(projectStudiesRequest, upstream as any);

  assert.equal(result.statusCode, 429);
  assert.equal(result.headers["Retry-After"], "7");
  assert.deepEqual(JSON.parse(result.body), error);
});

test("Prolific proxy requests the full study submission list and preserves errors", async () => {
  const upstream = mock.fn(async (_url: string) =>
    Response.json({ error: { status: 503 } }, { status: 503 }),
  );
  const result = await prolificHandler(
    {
      ...projectStudiesRequest,
      path: "/.netlify/functions/prolific/studies/prior/submissions/",
    },
    upstream as any,
  );
  assert.equal(
    upstream.mock.calls[0].arguments[0],
    "https://api.prolific.com/api/v1/studies/prior/submissions/",
  );
  assert.equal(result.statusCode, 503);
});

test("Prolific proxy exposes Retry-After to the browser", () => {
  const headers = new Headers({ "Retry-After": "7" });
  const result = responseWrapper(429, { error: "slow down" }, headers);
  assert.equal(result.statusCode, 429);
  assert.equal(result.headers["Retry-After"], "7");
  assert.equal(result.headers["Access-Control-Expose-Headers"], "Retry-After");
  assert.deepEqual(JSON.parse(result.body), { error: "slow down" });
});

test("Prolific upstream requests abort after 25 seconds", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const stalled = mock.fn(
    (_url: string, options: any) =>
      new Promise((_resolve, reject) => {
        options.signal.addEventListener("abort", () =>
          reject(new DOMException("The operation was aborted", "AbortError")),
        );
      }),
  );

  try {
    const promise = prolificUpstreamFetch(
      "https://api.prolific.com/api/v1/users/me/",
      {},
      stalled as any,
    );
    const rejection = assert.rejects(promise, /aborted/i);
    const signal = stalled.mock.calls[0].arguments[1].signal;
    mock.timers.tick(24_999);
    assert.equal(signal.aborted, false);
    mock.timers.tick(1);
    await rejection;
  } finally {
    mock.timers.reset();
  }
});

test("workspace metadata follows the selected project", async () => {
  for (const [endpoint, query] of [
    ["filter-sets", "workspace_id"],
    ["participant-groups", "workspace_id"],
  ]) {
    const upstream = mock.fn(async (url: string) =>
      url.endsWith("/projects/project-123/")
        ? Response.json({ id: "project-123", workspace: "selected-workspace" })
        : Response.json({ results: [] }),
    );
    const result = await prolificHandler(
      {
        ...projectStudiesRequest,
        path: `/.netlify/functions/prolific/${endpoint}/`,
        queryStringParameters: { project_id: "project-123" },
      },
      upstream as any,
    );
    assert.equal(result.statusCode, 200);
    assert.deepEqual(
      upstream.mock.calls.map(({ arguments: [url] }) => url),
      [
        "https://api.prolific.com/api/v1/projects/project-123/",
        `https://api.prolific.com/api/v1/${endpoint}/?${encodeURIComponent(
          query,
        )}=selected-workspace`,
      ],
    );
  }
});

test("the upstream deadline continues after headers arrive", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  let signal: AbortSignal;
  const fetchHeaders = async (_url: string, options: any) => {
    signal = options.signal;
    return {
      arrayBuffer: () =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () =>
            reject(new Error("body aborted")),
          );
        }),
    };
  };
  try {
    const pending = prolificUpstreamFetch(
      "https://api.prolific.com/api/v1/studies/",
      {},
      fetchHeaders as any,
    );
    const rejection = assert.rejects(pending, /body aborted/);
    await Promise.resolve();
    mock.timers.tick(25_000);
    await rejection;
    assert.equal(signal!.aborted, true);
  } finally {
    mock.timers.reset();
  }
});

test("non-JSON lookup errors preserve status and Retry-After", async () => {
  for (const path of [
    projectStudiesRequest.path,
    "/.netlify/functions/prolific/studies/prior/submissions/",
    "/.netlify/functions/prolific/filter-sets/",
    "/.netlify/functions/prolific/participant-groups/",
  ]) {
    const upstream = async () =>
      new Response("Too many requests", {
        status: 429,
        headers: { "Retry-After": "30" },
      });
    const result = await prolificHandler(
      { ...projectStudiesRequest, path },
      upstream as any,
    );
    assert.equal(result.statusCode, 429, path);
    assert.equal(result.headers["Retry-After"], "30", path);
    assert.match(JSON.parse(result.body).error, /HTTP 429/, path);
  }
});

// Fixture for the reported scope rejection; this is not live provider evidence.
test("participant groups use the recognized workspace scope with and without a selected project", async () => {
  const groups = { results: [{ id: "group-123", name: "testGroup" }] };
  for (const projectId of [undefined, "project-123"]) {
    const upstream = async (url: string) => {
      const request = new URL(url);
      if (request.pathname === "/api/v1/projects/project-123/") {
        return Response.json({
          id: "project-123",
          workspace: "selected-workspace",
        });
      }
      if (request.pathname === "/api/v1/workspaces/") {
        return Response.json({ results: [{ id: "account-workspace" }] });
      }
      assert.equal(request.pathname, "/api/v1/participant-groups/");
      const expectedWorkspace = projectId
        ? "selected-workspace"
        : "account-workspace";
      return request.searchParams.get("workspace_id") ===
        expectedWorkspace
        ? Response.json(groups)
        : Response.json(
            {
              error: {
                status: 400,
                error_code: 140003,
                detail: [
                  "You must provide a project, workspace or organisation id as a query parameter.",
                ],
              },
            },
            { status: 400 },
          );
    };
    const result = await prolificHandler(
      {
        ...projectStudiesRequest,
        path: "/.netlify/functions/prolific/participant-groups/",
        queryStringParameters: projectId ? { project_id: projectId } : {},
      },
      upstream as any,
    );
    assert.equal(result.statusCode, 200);
    assert.deepEqual(JSON.parse(result.body), groups);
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
        next:
          groupCalls === 1
            ? "?workspace_id=workspace&offset=1"
            : null,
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

test("U10: a scoped draft must match the verified project before the proxy can write", async () => {
  const request = {
    ...projectStudiesRequest,
    httpMethod: "POST",
    path: "/.netlify/functions/prolific/studies/",
    queryStringParameters: { project_id: "project-123" },
    body: JSON.stringify({ project: "project-123" }),
  };
  const upstream = mock.fn(async () =>
    Response.json({ id: "draft-123", status: "UNPUBLISHED" }),
  );
  const denied = async () => Response.json({ status: "nonmember" });
  const verified = async (input: Request) => {
    assert.equal(input.headers.get("authorization"), "Token example");
    assert.deepEqual(await input.json(), { projectId: "project-123" });
    return Response.json({ status: "member" });
  };

  assert.equal(
    (await prolificHandler(request, upstream as any, denied)).statusCode,
    403,
  );
  assert.equal(
    (
      await prolificHandler(
        {
          ...request,
          body: JSON.stringify({ project: "other" }),
        },
        upstream as any,
        verified,
      )
    ).statusCode,
    400,
  );
  assert.equal(upstream.mock.callCount(), 0);
  assert.equal(
    (await prolificHandler(request, upstream as any, verified)).statusCode,
    200,
  );
  assert.equal(upstream.mock.callCount(), 1);
});
