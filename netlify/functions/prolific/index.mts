import nodeFetch, { Response as UpstreamResponse } from "node-fetch";
import { nativeHandler, type FunctionRequest } from "../shared/nativeHandler";

import { accessConfig, createAccessHandler } from "../shared/prolificAccess";

import {
  prolificOperation,
  withProlificLogging,
} from "../shared/prolificLogging";

const UPSTREAM_TIMEOUT_MS = 25_000;

export const prolificUpstreamFetch = async (
  url: string,
  options: Record<string, any> = {},
  fetchImpl: typeof nodeFetch = nodeFetch,
) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    const response = await fetchImpl(url, {
      ...options,
      signal: controller.signal,
    });
    const body = await response.arrayBuffer();
    return new UpstreamResponse(body, {
      status: response.status,
      headers: response.headers,
    });
  } finally {
    clearTimeout(timer);
  }
};

export const responseWrapper = (statusCode, body, upstreamHeaders?) => {
  const retryAfter = upstreamHeaders?.get?.("Retry-After");
  return {
    statusCode,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      ...(retryAfter
        ? {
            "Retry-After": retryAfter,
            "Access-Control-Expose-Headers": "Retry-After",
          }
        : {}),
    },
    body: JSON.stringify(body),
  };
};

const readLookupBody = async (response: UpstreamResponse) => {
  try {
    return await response.json();
  } catch (error) {
    if (response.ok) throw error;
    return { error: `Prolific lookup failed (HTTP ${response.status}).` };
  }
};

export const prolificHandler = async (
  event: FunctionRequest,
  fetch = prolificUpstreamFetch,
  checkAccess = createAccessHandler(accessConfig()),
) => {
  let statusCode, data, upstreamHeaders;

  if (event.httpMethod === "OPTIONS") {
    return responseWrapper(200, {});
  }

  // 'users/me/' or 'studies/' or 'projects/id/studies'
  const task = event.path.replace("/.netlify/functions/prolific/", "");

  if (task.includes("users")) {
    // ! user
    try {
      const response = await fetch(`https://api.prolific.com/api/v1/${task}`, {
        method: "GET",
        headers: {
          ...event.headers,
          host: "api.prolific.com",
          "Access-Control-Allow-Origin": "*",
        },
        redirect: "follow",
      });

      data = await response.json();
      statusCode = 200;
    } catch (error) {
      data = {
        error: error.message,
      };
      statusCode = 500;
    }

    return responseWrapper(statusCode, data);
  } else if (
    task.includes("studies") &&
    task.endsWith("studies/") &&
    !task.includes("projects")
  ) {
    // ! study
    // Compiler requests include the exact project. Other proxy clients keep
    // their existing Prolific-token authorization.
    const projectId = event.queryStringParameters?.project_id;
    if (projectId !== undefined) {
      let payload: { project?: string } | null;
      try {
        payload = JSON.parse(event.body ?? "");
      } catch {
        return responseWrapper(400, {
          error: "Invalid Prolific study settings",
        });
      }
      if (
        event.httpMethod !== "POST" ||
        !projectId ||
        payload?.project !== projectId
      )
        return responseWrapper(400, { error: "Invalid Prolific project" });
      const decision = await checkAccess(
        new Request("https://api.prolific.com/", {
          method: "POST",
          headers: { authorization: event.headers.authorization ?? "" },
          body: JSON.stringify({ projectId }),
        }),
      );
      const { status } = await decision.json();
      if (status !== "member")
        return responseWrapper(
          status === "invalid_token" ? 401 : status === "nonmember" ? 403 : 424,
          {
            error: "Prolific project access could not be confirmed.",
          },
        );
    }
    try {
      const response = await fetch(`https://api.prolific.com/api/v1/${task}`, {
        method: "POST",
        body: event.body,
        headers: {
          ...event.headers,
          host: "api.prolific.com",
          "Access-Control-Allow-Origin": "*",
        },
        // redirect: "follow",
      });

      data = await response.json();
      // Preserve Prolific's validation/authentication status as well as its body.
      statusCode = response.status;
    } catch (error) {
      data = {
        error: error.message,
      };
      statusCode = 500;
    }

    return responseWrapper(statusCode, data);
  } else if (task.includes("submissions")) {
    // ! study submissions
    try {
      const response = await fetch(`https://api.prolific.com/api/v1/${task}`, {
        method: "GET",
        headers: {
          ...event.headers,
          host: "api.prolific.com",
          "Access-Control-Allow-Origin": "*",
        },
      });

      data = await readLookupBody(response);
      statusCode = response.status;
      upstreamHeaders = response.headers;
    } catch (error) {
      data = {
        error: error.message,
      };
      statusCode = 500;
    }

    return responseWrapper(statusCode, data, upstreamHeaders);
  } else if (task.includes("export")) {
    // ! download participants demographics
    try {
      const response = await fetch(`https://api.prolific.com/api/v1/${task}`, {
        method: "GET",
        headers: {
          ...event.headers,
          host: "api.prolific.com",
          "Access-Control-Allow-Origin": "*",
        },
      });

      data = await response.text();
      statusCode = 200;
    } catch (error) {
      data = {
        error: error.message,
      };
      statusCode = 500;
    }

    return responseWrapper(statusCode, data);
  } else if (task.includes("filter-sets")) {
    const authToken = event.headers.authorization;
    if (!authToken) {
      return responseWrapper(401, { error: "Authorization token missing" });
    }

    try {
      const projectId = event.queryStringParameters.project_id;
      const scopePath = projectId
        ? `projects/${encodeURIComponent(projectId)}/`
        : "workspaces/";
      const options = {
        method: "GET",
        headers: {
          Authorization: authToken,
          "Content-Type": "application/json",
        },
      };
      const scopeResponse = await fetch(
        `https://api.prolific.com/api/v1/${scopePath}`,
        options,
      );
      const scope = await readLookupBody(scopeResponse);
      if (!scopeResponse.ok) {
        return responseWrapper(
          scopeResponse.status,
          scope,
          scopeResponse.headers,
        );
      }

      const workspaceId = projectId
        ? scope?.workspace
        : scope?.results?.[0]?.id || scope?.[0]?.id;
      if (!workspaceId) {
        return responseWrapper(404, {
          error: projectId
            ? "No workspace found for the selected project"
            : "No workspace found for this account",
        });
      }

      const isFilterSet = task.includes("filter-sets");
      const endpoint = isFilterSet ? "filter-sets" : "participant-groups";
      const query = new URLSearchParams({
        workspace_id: workspaceId,
      });
      const response = await fetch(
        `https://api.prolific.com/api/v1/${endpoint}/?${query}`,
        options,
      );
      return responseWrapper(
        response.status,
        await readLookupBody(response),
        response.headers,
      );
    } catch (error) {
      return responseWrapper(500, { error: error.message });
    }
  } else if (task.includes("participant-groups")) {
    // Scientist-authenticated metadata only. Explicit projects never use fallback.
    let stage = "project";
    const failure = (status, headers?) =>
      responseWrapper(
        status,
        {
          error: `Prolific participant-group verification failed (HTTP ${status}).`,
          stage,
          status,
        },
        headers,
      );
    try {
      const authToken = event.headers.authorization;
      if (!authToken) return failure(401);
      const options = {
        method: "GET",
        headers: {
          Authorization: authToken,
          "Content-Type": "application/json",
        },
        redirect: "error",
      };
      const projectId = event.queryStringParameters?.project_id;
      stage = projectId ? "project" : "workspace";
      const scopeResponse = await fetch(
        projectId
          ? `https://api.prolific.com/api/v1/projects/${encodeURIComponent(
              projectId,
            )}/`
          : "https://api.prolific.com/api/v1/workspaces/",
        options,
      );
      if (!scopeResponse.ok)
        return failure(scopeResponse.status, scopeResponse.headers);
      const scope = await scopeResponse.json();
      if (projectId && scope?.id !== projectId) return failure(502);
      const workspaceId = projectId
        ? typeof scope.workspace === "string"
          ? scope.workspace
          : scope.workspace?.id
        : scope.results?.[0]?.id || scope[0]?.id;
      if (typeof workspaceId !== "string" || !workspaceId.trim())
        return failure(502);

      stage = "groups";
      let url = `https://api.prolific.com/api/v1/participant-groups/?workspace_id=${encodeURIComponent(
        workspaceId,
      )}`;
      const results = [];
      let expectedCount: number | undefined;
      const visited = new Set<string>();
      while (url) {
        if (visited.has(url) || visited.size >= 50) return failure(502);
        visited.add(url);
        const response = await fetch(url, options);
        if (!response.ok) return failure(response.status, response.headers);
        const page = await response.json();
        if (!Array.isArray(page?.results)) return failure(502);
        if (page.count !== undefined) {
          if (
            !Number.isInteger(page.count) ||
            page.count < 0 ||
            (expectedCount !== undefined && page.count !== expectedCount)
          )
            return failure(502);
          expectedCount = page.count;
        }
        results.push(...page.results);
        if (page.next == null || page.next === "") break;
        if (typeof page.next !== "string") return failure(502);
        const next = new URL(page.next, url);
        if (
          next.origin !== "https://api.prolific.com" ||
          next.pathname !== "/api/v1/participant-groups/" ||
          next.searchParams.get("workspace_id") !== workspaceId ||
          next.username ||
          next.password
        )
          return failure(502);
        url = next.href;
      }
      if (expectedCount !== undefined && expectedCount !== results.length)
        return failure(502);
      return responseWrapper(200, { results });
    } catch {
      // Never log request objects, credentials, rosters, or raw upstream bodies.
      return failure(502);
    }
  } else if (task.includes("projects") && task.includes("studies")) {
    // The project studies endpoint lists all studies when pagination is omitted.
    try {
      const response = await fetch(`https://api.prolific.com/api/v1/${task}`, {
        method: "GET",
        headers: {
          ...event.headers,
          host: "api.prolific.com",
          "Access-Control-Allow-Origin": "*",
        },
      });
      data = await readLookupBody(response);
      statusCode = response.status;
      upstreamHeaders = response.headers;
    } catch (error) {
      data = {
        error: error.message,
      };
      statusCode = 500;
    }

    return responseWrapper(statusCode, data, upstreamHeaders);
  } else if (task.includes("studies")) {
    // ! retrive study
    try {
      const response = await fetch(`https://api.prolific.com/api/v1/${task}`, {
        method: "GET",
        headers: {
          ...event.headers,
          host: "api.prolific.com",
          "Access-Control-Allow-Origin": "*",
        },
      });

      data = await response.json();
      statusCode = 200;
    } catch (error) {
      data = {
        error: error.message,
      };
      statusCode = 500;
    }

    return responseWrapper(statusCode, data);
  }

  return responseWrapper(404, { error: "Endpoint not found" });
};

export default withProlificLogging("prolific", (request, log) => {
  const upstream: typeof prolificUpstreamFetch = async (url, options) => {
    const operation = prolificOperation(new URL(url).pathname);
    const started = performance.now();
    try {
      const response = await prolificUpstreamFetch(url, options);
      log(response.ok ? "info" : "warn", "upstream_response", {
        operation,
        status: response.status,
        durationMs: Math.round(performance.now() - started),
      });
      return response;
    } catch (error) {
      log("error", "upstream_failed", {
        operation,
        reason:
          error instanceof Error && error.name === "AbortError"
            ? "upstream_timeout"
            : "upstream_request_failed",
        durationMs: Math.round(performance.now() - started),
      });
      throw error;
    }
  };
  const checkAccess = createAccessHandler(
    accessConfig(),
    fetch,
    undefined,
    (failure) => log("warn", "prolific_access_lookup_failed", failure),
    (outcome) => log("info", "access_outcome", { outcome }),
  );
  return nativeHandler((event) =>
    prolificHandler(event, upstream, checkAccess),
  )(request);
});
