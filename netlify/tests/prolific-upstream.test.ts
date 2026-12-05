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
        ? Response.json({ workspace: "selected-workspace" })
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
        `https://api.prolific.com/api/v1/${endpoint}/?${query}=selected-workspace`,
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

// The live API rejects filter[workspace_id] with error 140003 (missing scope).
test("participant groups use the recognized workspace scope with and without a selected project", async () => {
  const groups = { results: [{ id: "group-123", name: "testGroup" }] };
  for (const projectId of [undefined, "project-123"]) {
    const upstream = async (url: string) => {
      const request = new URL(url);
      if (request.pathname === "/api/v1/projects/project-123/") {
        return Response.json({ workspace: "selected-workspace" });
      }
      if (request.pathname === "/api/v1/workspaces/") {
        return Response.json({ results: [{ id: "account-workspace" }] });
      }
      assert.equal(request.pathname, "/api/v1/participant-groups/");
      const expectedWorkspace = projectId
        ? "selected-workspace"
        : "account-workspace";
      return request.searchParams.get("workspace_id") === expectedWorkspace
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
