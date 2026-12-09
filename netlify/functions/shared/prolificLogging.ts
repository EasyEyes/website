import { randomUUID } from "node:crypto";

type LogFields = Record<string, string | number | boolean | undefined>;
type Log = (
  level: "info" | "warn" | "error",
  event: string,
  fields?: LogFields,
) => void;

const operations = new Set([
  "users",
  "studies",
  "projects",
  "submissions",
  "export",
  "filter-sets",
  "participant-groups",
  "workspaces",
]);

export const prolificOperation = (path: string) => {
  const segments = new Set(path.split("/"));
  return (
    [...operations].filter((operation) => segments.has(operation)).join("/") ||
    "unknown"
  );
};

export function withProlificLogging(
  name: string,
  handler: (request: Request, log: Log) => Promise<Response>,
) {
  return async (request: Request, context?: { requestId?: string }) => {
    const requestId = context?.requestId ?? randomUUID();
    const started = performance.now();
    const log: Log = (level, event, fields) => {
      console[level](
        JSON.stringify({ function: name, requestId, event, ...fields }),
      );
    };

    const url = new URL(request.url);
    log("info", "request", {
      method: [
        "GET",
        "HEAD",
        "POST",
        "PUT",
        "PATCH",
        "DELETE",
        "OPTIONS",
      ].includes(request.method)
        ? request.method
        : "OTHER",
      operation: name === "prolific" ? prolificOperation(url.pathname) : name,
      hasAuthorization: request.headers.has("authorization"),
      hasBody: request.body !== null,
      hasQuery: Boolean(url.search),
      hasProjectScope: url.searchParams.has("project_id"),
    });

    try {
      const response = await handler(request, log);
      log(
        response.status >= 500
          ? "error"
          : response.status >= 400
          ? "warn"
          : "info",
        "response",
        {
          status: response.status,
          durationMs: Math.round(performance.now() - started),
        },
      );
      return response;
    } catch (error) {
      log("error", "handler_failed", {
        durationMs: Math.round(performance.now() - started),
      });
      throw error;
    }
  };
}
