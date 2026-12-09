import assert from "node:assert/strict";
import test from "node:test";
import lookup from "../functions/prolific-access/index.mts";
import submit from "../functions/prolific-access-request/index.mts";

test("native access handlers validate identity and deliver through Mailtrap without a store", async () => {
  const names = [
    "PROLIFIC_ACCESS_WORKSPACE_ID",
    "PROLIFIC_ACCESS_OWNER_TOKEN",
    "EasyEyes_OWNER_EMAIL",
    "MAILTRAP_TOKEN",
    "EMAIL_FROM",
  ];
  const previous = names.map((name) => process.env[name]);
  const previousFetch = globalThis.fetch;
  let sends = 0;
  let member = false;
  const request = () =>
    new Request("https://easyeyes.app/.netlify/functions/prolific-access", {
      method: "POST",
      headers: {
        authorization: "Token scientist",
        "content-type": "application/json",
      },
      body: JSON.stringify({ projectId: "project" }),
    });
  try {
    for (const name of names) delete process.env[name];
    Object.assign(process.env, {
      PROLIFIC_ACCESS_WORKSPACE_ID: "workspace",
      PROLIFIC_ACCESS_OWNER_TOKEN: "owner-token",
      EasyEyes_OWNER_EMAIL: "access-recipient@example.com",
      MAILTRAP_TOKEN: "mailtrap-token",
      EMAIL_FROM: "sender@example.com",
    });
    globalThis.fetch = (async (url, init) => {
      const auth = new Headers(init?.headers).get("authorization");
      if (url === "https://send.api.mailtrap.io/api/send") {
        sends++;
        assert.equal(auth, "Bearer mailtrap-token");
        const message = JSON.parse(init!.body as string);
        assert.deepEqual(message.to, [{ email: "access-recipient@example.com" }]);
        assert.ok(message.text.includes("scientist@example.com"));
        assert.ok(message.html.includes("/workspaces/workspace/team"));
        return Response.json({ success: true, message_ids: ["receipt"] });
      }
      if (String(url).endsWith("users/me/")) {
        assert.equal(auth, "Token scientist");
        return Response.json({
          id: "scientist",
          email: "scientist@example.com",
        });
      }
      if (
        String(url).endsWith("projects/project/") &&
        auth === "Token scientist" &&
        !member
      )
        return new Response(null, { status: 404 });
      if (String(url).endsWith("projects/project/"))
        return Response.json({
          id: "project",
          workspace: "workspace",
          owner: "project-owner",
          type: "PRIVATE",
        });
      assert.equal(
        url,
        "https://api.prolific.com/api/v1/workspaces/workspace/",
      );
      return Response.json({
        id: "workspace",
        owner: "owner",
        users: [
          { id: "owner", email: "workspace-owner@example.com" },
          ...(member
            ? [{ id: "scientist", email: "scientist@example.com" }]
            : []),
        ],
      });
    }) as typeof fetch;
    const nonmember = await lookup(request());
    assert.equal(nonmember.headers.get("cache-control"), "no-store");
    assert.deepEqual(await nonmember.json(), {
      status: "nonmember",
      projectId: "project",
      requesterEmail: "scientist@example.com",
      ownerEmail: "access-recipient@example.com",
    });
    assert.equal(sends, 0);
    assert.deepEqual(await (await submit(request())).json(), {
      status: "accepted",
    });
    assert.equal(sends, 1);
    member = true;
    assert.deepEqual(await (await submit(request())).json(), {
      status: "member",
    });
    assert.equal(sends, 1);
  } finally {
    globalThis.fetch = previousFetch;
    names.forEach((name, index) => {
      if (previous[index] === undefined) delete process.env[name];
      else process.env[name] = previous[index];
    });
  }
});
