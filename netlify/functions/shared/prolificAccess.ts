type AccessConfig = {
  workspaceId?: string;
  ownerToken?: string;
  ownerEmail?: string;
};

export type AccessDetails = {
  projectId: string;
  workspaceId: string;
  requesterEmail: string;
  ownerEmail: string;
};

type UpstreamFetch = (url: string, init: RequestInit) => Promise<Response>;
type Deliver = (
  details: AccessDetails,
  note: string,
) => Promise<void | "accepted" | "delivery_unconfirmed">;

type AccessFailure = {
  stage: string;
  reason: string;
  status: number;
  upstreamStatus?: number;
};

export class AccessError extends Error {
  constructor(readonly status: number) {
    super("Prolific access request failed");
  }
}

const id = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length <= 256 &&
  value.trim() === value &&
  value !== "." &&
  value !== ".." &&
  /^[^/\\\u0000-\u001f\u007f]+$/u.test(value);

const email = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length <= 254 &&
  /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/u.test(value);

const sameEmail = (left: string, right: string) =>
  left.toLowerCase() === right.toLowerCase();

async function readInput(request: Request) {
  const reader = request.body?.getReader();
  if (!reader) throw new AccessError(400);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let body = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 8192) {
        await reader.cancel();
        throw new AccessError(400);
      }
      body += decoder.decode(value, { stream: true });
    }
    const data = JSON.parse(body + decoder.decode());
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new AccessError(400);
    }
    return data;
  } catch {
    throw new AccessError(400);
  }
}

export function createAccessHandler(
  config: AccessConfig,
  upstream: UpstreamFetch = fetch,
  deliver?: Deliver,
  reportFailure?: (failure: AccessFailure) => void,
  reportOutcome?: (outcome: string) => void,
) {
  const response = (status: string, code = 200) => {
    reportOutcome?.(status);
    return Response.json(
      { status },
      { status: code, headers: { "Cache-Control": "no-store" } },
    );
  };
  return async (request: Request) => {
    if (request.method !== "POST") return response("invalid_request", 405);
    let stage = "request";
    let reason = "validation_failed";
    let upstreamStatus: number | undefined;
    try {
      const input = await readInput(request);
      const { projectId, note = "" } = input;
      const identityOnly = !deliver && Object.keys(input).length === 0;
      if (
        (!identityOnly && !id(projectId)) ||
        Object.keys(input).some(
          (key) => key !== "projectId" && !(deliver && key === "note"),
        ) ||
        typeof note !== "string" ||
        note.length > 1000
      )
        throw new AccessError(400);

      const { workspaceId, ownerToken, ownerEmail } = config;
      const scientist = request.headers.get("authorization");
      if (!scientist || !/^Token [^\s,]+$/u.test(scientist))
        throw new ScientistAuthenticationError();
      const owner = `Token ${ownerToken}`;
      const lookup = async (
        step: string,
        path: string,
        authorization: string,
      ) => {
        stage = step;
        reason = "upstream_request_failed";
        upstreamStatus = undefined;
        const result = await upstream(
          `https://api.prolific.com/api/v1/${path}`,
          {
            headers: { authorization, accept: "application/json" },
            redirect: "error",
            signal: AbortSignal.timeout(2500),
          },
        );
        if (!result.ok) {
          reason = "upstream_status";
          upstreamStatus = result.status;
          throw new AccessError(
            [401, 403, 404, 429].includes(result.status) ? result.status : 503,
          );
        }
        reason = "invalid_upstream_json";
        const data = await result.json();
        reason = "validation_failed";
        return data;
      };

      const requester = await lookup(
        "scientist_identity",
        "users/me/",
        scientist,
      ).catch((error) => {
        if (error instanceof AccessError && [401, 403].includes(error.status)) {
          throw new ScientistAuthenticationError();
        }
        throw error;
      });
      if (!id(requester?.id) || !email(requester?.email))
        throw new AccessError(503);

      if (identityOnly) return response("authenticated");

      const projectPath = `projects/${encodeURIComponent(projectId)}/`;
      const visible = await lookup(
        "scientist_project_lookup",
        projectPath,
        scientist,
      ).catch((error) => {
        if (error instanceof AccessError && [403, 404].includes(error.status))
          return null;
        throw error;
      });
      if (visible && (visible.id !== projectId || !id(visible.workspace)))
        throw new AccessError(503);

      const managed = id(workspaceId) && Boolean(ownerToken);
      const useOwner =
        managed && (!visible || visible.workspace === workspaceId);
      const project = useOwner
        ? await lookup("owner_project_lookup", projectPath, owner)
        : visible;
      const exactWorkspace = project?.workspace;
      if (
        project?.id !== projectId ||
        !id(exactWorkspace) ||
        (useOwner && exactWorkspace !== workspaceId) ||
        (visible && exactWorkspace !== visible.workspace)
      )
        throw new AccessError(503);

      const workspace = await lookup(
        "workspace_lookup",
        `workspaces/${encodeURIComponent(exactWorkspace)}/`,
        useOwner ? owner : scientist,
      );
      stage = "workspace_roster";
      const users = workspace?.users;
      if (
        workspace?.id !== exactWorkspace ||
        !id(workspace.owner) ||
        !Array.isArray(users) ||
        users.some((user) => !id(user?.id) || !email(user?.email)) ||
        new Set(users.map((user) => user.id)).size !== users.length ||
        new Set(users.map((user) => user.email.toLowerCase())).size !==
          users.length
      )
        throw new AccessError(503);
      const workspaceOwner = users.find((user) => user.id === workspace.owner);
      if (!workspaceOwner) throw new AccessError(503);
      stage = "scientist_membership";
      const member = users.find((user) =>
        sameEmail(user.email, requester.email),
      );
      // Public visibility can be broader than the right to create a draft.
      if (
        member?.id === requester.id &&
        (visible?.type === "PRIVATE" || visible?.owner === requester.id)
      )
        return response("member");
      if (member || users.some((user) => user.id === requester.id))
        throw new AccessError(503);

      stage = "project_owner";
      const requestable =
        useOwner &&
        email(ownerEmail) &&
        sameEmail(workspaceOwner.email, ownerEmail) &&
        project.owner === workspaceOwner.id;
      if (!requestable) return response("nonmember", deliver ? 409 : 200);

      const contact = {
        projectId,
        requesterEmail: requester.email,
        ownerEmail: workspaceOwner.email,
      };
      if (deliver) {
        stage = "delivery";
        reason = "delivery_failed";
        const outcome = await deliver(
          { ...contact, workspaceId: exactWorkspace },
          note.trim(),
        );
        return response(outcome ?? "accepted");
      }
      reportOutcome?.("nonmember");
      return Response.json(
        { status: "nonmember", ...contact },
        {
          headers: { "Cache-Control": "no-store" },
        },
      );
    } catch (error) {
      const status = error instanceof AccessError ? error.status : 503;
      if (status === 400) return response("invalid_request", 400);
      // Only a rejected scientist credential should trigger token recovery.
      if (status === 401 && error instanceof ScientistAuthenticationError) {
        return response("invalid_token", 401);
      }
      const responseStatus = status === 429 ? 429 : 503;
      reportFailure?.({
        stage,
        reason:
          error instanceof Error && error.name === "TimeoutError"
            ? "upstream_timeout"
            : reason,
        status: responseStatus,
        ...(upstreamStatus === undefined ? {} : { upstreamStatus }),
      });
      return response("unavailable", responseStatus);
    }
  };
}

class ScientistAuthenticationError extends AccessError {
  constructor() {
    super(401);
  }
}

export const accessConfig = () => ({
  workspaceId: process.env.PROLIFIC_ACCESS_WORKSPACE_ID,
  ownerToken: process.env.PROLIFIC_ACCESS_OWNER_TOKEN,
  ownerEmail: process.env.PROLIFIC_ACCESS_OWNER_EMAIL,
});
