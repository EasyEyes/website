import assert from "node:assert/strict";
import { test } from "node:test";
import { createAccessHandler } from "../functions/shared/prolificAccess";
import { createAccessDelivery } from "../functions/shared/prolificAccessDelivery";

const details = {
  projectId: "project <a>",
  workspaceId: "workspace",
  requesterId: "scientist-id",
  requesterEmail: "scientist@example.com",
  ownerEmail: "owner@example.com",
};

test("A6–A7: each submission sends directly to Mailtrap and reports an uncertain receipt", async () => {
  const delivered: Array<Record<string, unknown>> = [];
  const fetchStub = async (url: string, init: RequestInit) => {
    assert.equal(init.redirect, "error");
    assert.equal(url, "https://send.api.mailtrap.io/api/send");
    assert.equal(
      new Headers(init.headers).get("authorization"),
      "Bearer mail-key",
    );
    delivered.push(JSON.parse(String(init.body)));
    throw new Error("connection lost after acceptance");
  };
  const config = { mailtrapToken: "mail-key", sender: "access@example.com" };
  const prolific = async (url: string) => {
    const path = new URL(url).pathname;
    if (path === "/api/v1/users/me/") {
      return Response.json({
        id: details.requesterId,
        email: details.requesterEmail,
      });
    }
    if (path.startsWith("/api/v1/projects/")) {
      return Response.json({
        id: details.projectId,
        workspace: details.workspaceId,
        owner: "owner",
      });
    }
    assert.equal(path, "/api/v1/workspaces/workspace/");
    return Response.json({
      id: details.workspaceId,
      owner: "owner",
      users: [{ id: "owner", email: details.ownerEmail }],
    });
  };
  const createEndpoint = () =>
    createAccessHandler(
      {
        workspaceId: details.workspaceId,
        ownerEmail: details.ownerEmail,
        ownerToken: "owner-secret",
      },
      prolific,
      createAccessDelivery(config, fetchStub),
    );
  const send = createEndpoint();
  const otherInstance = createEndpoint();
  const request = (note: string) =>
    new Request("https://compiler.example/prolific-access-request", {
      method: "POST",
      headers: { authorization: "Token scientist" },
      body: JSON.stringify({ projectId: details.projectId, note }),
    });
  const results = await Promise.all([
    send(request("<script>& request")),
    otherInstance(request("different note")),
  ]);
  for (const result of results) {
    assert.deepEqual(await result.json(), { status: "delivery_unconfirmed" });
  }
  assert.deepEqual(await (await otherInstance(request("retry"))).json(), {
    status: "delivery_unconfirmed",
  });
  assert.equal(delivered.length, 3);
  const body = delivered[0] as {
    html: string;
    text: string;
    to: unknown;
    from: unknown;
  };
  assert.match(body.html, /&lt;script&gt;&amp; request/);
  assert.match(body.text, /<script>& request/);
  assert.match(body.html, /project &lt;a&gt;/);
  assert.match(body.text, /_prolific1ProjectID: project <a>/);
  const invitationInstructions =
    "To grant access, open Prolific, select the EasyEyes workspace, then use Team to manage the invitation.";
  assert.ok(body.html.includes(`<p>${invitationInstructions}</p>`));
  assert.ok(body.text.split("\n\n").includes(invitationInstructions));
  const teamUrl = `https://app.prolific.com/researcher/workspaces/${details.workspaceId}/team`;
  assert.ok(body.html.includes(`<a href="${teamUrl}">Open Prolific</a>`));
  assert.ok(body.text.endsWith(teamUrl));
  assert.deepEqual(body.to, [{ email: details.ownerEmail }]);
  assert.deepEqual(body.from, {
    name: "EasyEyes",
    email: "access@example.com",
  });
});

test("A7: a clear rejection permits a fresh send", async () => {
  let calls = 0;
  const deliver = createAccessDelivery(
    { mailtrapToken: "mail-key", sender: "access@example.com" },
    async () => {
      calls += 1;
      return calls === 1
        ? new Response(null, { status: 429 })
        : Response.json({ success: true, message_ids: ["mail-id"] });
    },
  );
  await assert.rejects(deliver(details, "first"), { status: 503 });
  assert.equal(await deliver(details, "retry"), "accepted");
  assert.equal(calls, 2);
});
