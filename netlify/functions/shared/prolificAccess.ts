type AccessConfig = {
  workspaceId?: string;
  ownerToken?: string;
  ownerEmail?: string;
  rosterVerified: boolean;
};

export type AccessDetails = {
  projectId: string;
  requesterEmail: string;
  ownerEmail: string;
};

type UpstreamFetch = (url: string, init: RequestInit) => Promise<Response>;
type Deliver = (
  details: AccessDetails,
  note: string,
) => Promise<void | "accepted" | "delivery_unconfirmed">;

export class AccessError extends Error {
  constructor(readonly status: number) {
    super("Prolific access request failed");
  }
}

const response = (status: string, code = 200) =>
  Response.json(
    { status },
    { status: code, headers: { "Cache-Control": "no-store" } },
  );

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
) {
  return async (request: Request) => {
    if (request.method !== "POST") return response("invalid_request", 405);
    try {
      const input = await readInput(request);
      const { projectId, note = "" } = input;
      if (
        !id(projectId) ||
        Object.keys(input).some(
          (key) => key !== "projectId" && !(deliver && key === "note"),
        ) ||
        typeof note !== "string" ||
        note.length > 1000
      )
        throw new AccessError(400);

      const { workspaceId, ownerToken, ownerEmail, rosterVerified } = config;
      if (!workspaceId && !ownerToken && !ownerEmail && !deliver)
        return response("disabled");
      if (!id(workspaceId) || !ownerToken || !email(ownerEmail))
        throw new AccessError(503);
      const scientist = request.headers.get("authorization");
      if (!scientist || !/^Token [^\s,]+$/u.test(scientist))
        throw new ScientistAuthenticationError();
      const owner = `Token ${ownerToken}`;
      const lookup = async (path: string, authorization: string) => {
        const result = await upstream(
          `https://api.prolific.com/api/v1/${path}`,
          {
            headers: { authorization, accept: "application/json" },
            redirect: "error",
            signal: AbortSignal.timeout(2500),
          },
        );
        if (!result.ok) {
          throw new AccessError(
            [401, 403, 404, 429].includes(result.status) ? result.status : 503,
          );
        }
        return result.json();
      };

      const requester = await lookup("users/me/", scientist).catch((error) => {
        if (error instanceof AccessError && [401, 403].includes(error.status)) {
          throw new ScientistAuthenticationError();
        }
        throw error;
      });
      if (!id(requester?.id) || !email(requester?.email))
        throw new AccessError(503);

      const projectPath = `projects/${encodeURIComponent(projectId)}/`;
      const project = await lookup(projectPath, owner).catch((error) => {
        if (
          error instanceof AccessError &&
          [401, 403, 404].includes(error.status)
        ) {
          return null;
        }
        throw error;
      });
      if (project && (project.id !== projectId || !id(project.workspace))) {
        throw new AccessError(503);
      }
      if (project?.workspace !== workspaceId) {
        // Only expose an outside-workspace result for a scientist-visible project.
        const visible = await lookup(projectPath, scientist);
        if (
          visible?.id !== projectId ||
          !id(visible.workspace) ||
          visible.workspace === workspaceId ||
          (project && visible.workspace !== project.workspace)
        )
          throw new AccessError(503);
        return response("outside", deliver ? 409 : 200);
      }

      const workspace = await lookup(
        `workspaces/${encodeURIComponent(workspaceId)}/`,
        owner,
      );
      const users = workspace?.users;
      if (
        workspace?.id !== workspaceId ||
        !id(workspace.owner) ||
        !Array.isArray(users) ||
        users.some((user) => !id(user?.id) || !email(user?.email)) ||
        new Set(users.map((user) => user.id)).size !== users.length ||
        new Set(users.map((user) => user.email.toLowerCase())).size !==
          users.length
      )
        throw new AccessError(503);
      const workspaceOwner = users.find((user) => user.id === workspace.owner);
      if (!workspaceOwner || !sameEmail(workspaceOwner.email, ownerEmail)) {
        throw new AccessError(503);
      }
      const member = users.find((user) =>
        sameEmail(user.email, requester.email),
      );
      if (!rosterVerified) throw new AccessError(503);
      if (member?.id === requester.id) return response("member");
      if (member || users.some((user) => user.id === requester.id)) {
        throw new AccessError(503);
      }
      if (project.owner !== workspaceOwner.id) throw new AccessError(503);

      const contact = {
        projectId,
        requesterEmail: requester.email,
        ownerEmail: workspaceOwner.email,
      };
      if (deliver) {
        const outcome = await deliver(contact, note.trim());
        return response(outcome ?? "accepted");
      }
      return Response.json(
        { status: "nonmember", ...contact },
        {
          headers: { "Cache-Control": "no-store" },
        },
      );
    } catch (error) {
      const status = error instanceof AccessError ? error.status : 503;
      if (status === 400) return response("invalid_request", 400);
      if (status === 429) return response("unavailable", 429);
      // Only a rejected scientist credential should trigger token recovery.
      if (status === 401 && error instanceof ScientistAuthenticationError) {
        return response("invalid_token", 401);
      }
      return response("unavailable", 503);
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
  rosterVerified: process.env.PROLIFIC_ACCESS_ROSTER_VERIFIED === "true",
});
