import assert from "node:assert/strict";
import { test } from "node:test";
import { createAccessHandler } from "../functions/shared/prolificAccess";

const config = {
  workspaceId: "workspace",
  ownerToken: "owner-secret",
  ownerEmail: "owner@example.com",
};

function fixture(
  {
    member = false,
    missingRoster = false,
    workspace = "workspace",
    identityStatus = 200,
  } = {},
  deliver?: Parameters<typeof createAccessHandler>[2],
  reportFailure?: Parameters<typeof createAccessHandler>[3],
) {
  const upstream = async (input: string, init: RequestInit) => {
    const route = new URL(input).pathname;
    const auth = new Headers(init.headers).get("authorization");
    if (route === "/api/v1/users/me/") {
      assert.equal(auth, "Token scientist");
      return Response.json(
        { id: "researcher", email: "Scientist@example.com" },
        { status: identityStatus },
      );
    }
    if (route === "/api/v1/projects/project%20a/") {
      if (auth === "Token scientist" && !member)
        return new Response(null, { status: 404 });
      assert.ok(["Token scientist", "Token owner-secret"].includes(auth ?? ""));
      return Response.json({
        id: "project a",
        workspace,
        owner: "owner",
        type: "PRIVATE",
      });
    }
    assert.equal(auth, "Token owner-secret");
    assert.equal(route, "/api/v1/workspaces/workspace/");
    return Response.json({
      id: "workspace",
      owner: "owner",
      users: missingRoster
        ? undefined
        : [
            { id: "owner", email: "owner@example.com" },
            ...(member
              ? [{ id: "researcher", email: "scientist@example.com" }]
              : []),
          ],
    });
  };
  return createAccessHandler(config, upstream, deliver, reportFailure);
}

const request = (body: object = { projectId: "project a" }) =>
  new Request("https://compiler.example/.netlify/functions/prolific-access", {
    method: "POST",
    headers: {
      authorization: "Token scientist",
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });

test("A1–A4: returns only the access information needed by the Compiler", async () => {
  assert.deepEqual(await (await fixture({ member: true })(request())).json(), {
    status: "member",
  });
  const nonmember = await fixture()(request());
  assert.equal(nonmember.headers.get("cache-control"), "no-store");
  assert.deepEqual(await nonmember.json(), {
    status: "nonmember",
    projectId: "project a",
    requesterEmail: "Scientist@example.com",
    ownerEmail: "owner@example.com",
  });
  assert.deepEqual(
    await (await fixture({ workspace: "other" })(request())).json(),
    { status: "unavailable" },
  );
  assert.equal((await fixture({ missingRoster: true })(request())).status, 503);
  assert.equal((await fixture({ identityStatus: 401 })(request())).status, 401);
  assert.equal((await fixture({ identityStatus: 429 })(request())).status, 429);
});

test("A9: rejects client-supplied contact fields and unsafe path segments", async () => {
  assert.equal(
    (
      await fixture()(
        request({ projectId: "project a", ownerEmail: "forged@example.com" }),
      )
    ).status,
    400,
  );
  assert.equal((await fixture()(request({ projectId: ".." }))).status, 400);
});

test("A6–A9: submission revalidates access and passes only verified contacts to delivery", async () => {
  const delivered: unknown[] = [];
  const deliver = async (details: unknown, note: string) => {
    delivered.push({ details, note });
  };
  const send = fixture({}, deliver);
  assert.deepEqual(await (await send(request())).json(), {
    status: "accepted",
  });
  assert.deepEqual(
    await (
      await send(request({ projectId: "project a", note: " Please add me. " }))
    ).json(),
    { status: "accepted" },
  );
  assert.deepEqual(
    delivered,
    ["", "Please add me."].map((note) => ({
      details: {
        projectId: "project a",
        workspaceId: "workspace",
        requesterEmail: "Scientist@example.com",
        ownerEmail: "owner@example.com",
      },
      note,
    })),
  );
  assert.deepEqual(
    await (await fixture({ member: true }, deliver)(request())).json(),
    { status: "member" },
  );
  assert.equal(
    (await fixture({ workspace: "other" }, deliver)(request())).status,
    503,
  );
  assert.equal(
    (await fixture({ identityStatus: 401 }, deliver)(request())).status,
    401,
  );
  assert.equal(
    (await send(request({ projectId: "project a", note: "a".repeat(1001) })))
      .status,
    400,
  );
  assert.equal(
    (
      await send(
        request({
          projectId: "project a",
          requesterEmail: "forged@example.com",
        }),
      )
    ).status,
    400,
  );
  assert.equal(delivered.length, 2);
});

test("A3: returns unavailable for upstream timeouts", async () => {
  const timedOut = createAccessHandler(config, async (_url, options) => {
    assert.ok(options.signal instanceof AbortSignal);
    assert.equal(options.redirect, "error");
    throw new DOMException("timed out", "TimeoutError");
  });
  assert.equal((await timedOut(request())).status, 503);
});

test("U10: an outside project can be verified with scientist-side workspace evidence", async () => {
  const outside = createAccessHandler(config, async (url, options) => {
    assert.equal(
      new Headers(options.headers).get("authorization"),
      "Token scientist",
    );
    if (url.endsWith("users/me/"))
      return Response.json({
        id: "researcher",
        email: "scientist@example.com",
      });
    if (url.includes("projects/"))
      return Response.json({
        id: "project a",
        workspace: "other",
        owner: "researcher",
        type: "PRIVATE",
      });
    return Response.json({
      id: "other",
      owner: "researcher",
      users: [{ id: "researcher", email: "scientist@example.com" }],
    });
  });
  assert.deepEqual(await (await outside(request())).json(), {
    status: "member",
  });
});

test("lookup diagnostics identify invalid roster data without exposing request details", async () => {
  const diagnostics: unknown[] = [];
  const result = await fixture({ missingRoster: true }, undefined, (entry) =>
    diagnostics.push(entry),
  )(request());
  assert.equal(result.status, 503);
  assert.deepEqual(await result.json(), { status: "unavailable" });
  assert.deepEqual(diagnostics, [
    { stage: "workspace_roster", reason: "validation_failed", status: 503 },
  ]);
});

test("lookup diagnostics retain upstream status without logging upstream content", async () => {
  const diagnostics: unknown[] = [];
  const lookup = createAccessHandler(
    config,
    async () =>
      Response.json({ error: "private upstream details" }, { status: 502 }),
    undefined,
    (entry) => diagnostics.push(entry),
  );
  assert.equal((await lookup(request())).status, 503);
  assert.deepEqual(diagnostics, [
    {
      stage: "scientist_identity",
      reason: "upstream_status",
      status: 503,
      upstreamStatus: 502,
    },
  ]);
});

test("A9: ambiguous rosters and owner mismatches never authorize mail", async () => {
  for (const patch of [
    { users: [] },
    {
      users: [
        { id: "owner", email: "owner@example.com" },
        { id: "researcher", email: "different@example.com" },
      ],
    },
    {
      users: [
        { id: "owner", email: "owner@example.com" },
        { id: "other", email: "Scientist@example.com" },
      ],
    },
    {
      users: [
        { id: "owner", email: "owner@example.com" },
        { id: "owner", email: "duplicate@example.com" },
      ],
    },
    {
      users: [
        { id: "owner", email: "owner@example.com" },
        { id: "other", email: "OWNER@example.com" },
      ],
    },
  ]) {
    let sends = 0;
    const handler = createAccessHandler(
      config,
      async (url) => {
        if (url.endsWith("users/me/"))
          return Response.json({
            id: "researcher",
            email: "Scientist@example.com",
          });
        if (url.includes("projects/"))
          return Response.json({
            id: "project a",
            workspace: "workspace",
            owner: "owner",
          });
        return Response.json({ id: "workspace", owner: "owner", ...patch });
      },
      async () => {
        sends++;
      },
    );
    const result = await handler(request());
    assert.equal(result.status, 503);
    assert.deepEqual(await result.json(), { status: "unavailable" });
    assert.equal(sends, 0);
  }
});

test("U10: disabled and partial configuration cannot grant access", async () => {
  const noFetch = async () => {
    throw new Error("must not fetch");
  };
  assert.deepEqual(
    await (await createAccessHandler({}, noFetch)(request())).json(),
    { status: "unavailable" },
  );
  const partial = await createAccessHandler(
    { workspaceId: "workspace" },
    noFetch,
  )(request());
  assert.equal(partial.status, 503);
  assert.deepEqual(await partial.json(), { status: "unavailable" });
});

test("A9: inaccessible projects and wrong project owners cannot send mail", async () => {
  for (const inaccessible of [true, false]) {
    let sends = 0;
    const handler = createAccessHandler(
      config,
      async (url) => {
        if (url.endsWith("users/me/"))
          return Response.json({
            id: "researcher",
            email: "Scientist@example.com",
          });
        if (url.includes("projects/"))
          return inaccessible
            ? new Response(null, { status: 404 })
            : Response.json({
                id: "project a",
                workspace: "workspace",
                owner: "another-owner",
              });
        return Response.json({
          id: "workspace",
          owner: "owner",
          users: [{ id: "owner", email: "owner@example.com" }],
        });
      },
      async () => {
        sends++;
      },
    );
    const result = await handler(request());
    assert.equal(result.status, inaccessible ? 503 : 409);
    assert.deepEqual(await result.json(), {
      status: inaccessible ? "unavailable" : "nonmember",
    });
    assert.equal(sends, 0);
  }
});

test("U10: workspace membership cannot authorize a project the scientist cannot read", async () => {
  const handler = createAccessHandler(config, async (url, options) => {
    const auth = new Headers(options.headers).get("authorization");
    if (url.endsWith("users/me/"))
      return Response.json({
        id: "researcher",
        email: "Scientist@example.com",
      });
    if (url.includes("projects/"))
      return auth === "Token scientist"
        ? new Response(null, { status: 404 })
        : Response.json({
            id: "project a",
            workspace: "workspace",
            owner: "owner",
          });
    return Response.json({
      id: "workspace",
      owner: "owner",
      users: [
        { id: "owner", email: "owner@example.com" },
        { id: "researcher", email: "Scientist@example.com" },
      ],
    });
  });
  assert.equal((await handler(request())).status, 503);
});
