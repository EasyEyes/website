import { AccessError, type AccessDetails } from "./prolificAccess";

type DeliveryConfig = {
  mailtrapToken?: string;
  sender?: string;
};

const escapeHtml = (text: string) =>
  text.replace(
    /[&<>"']/g,
    (symbol) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[symbol]!,
  );

function mailBody(sender: string, details: AccessDetails, note: string) {
  const { projectId, workspaceId, requesterEmail, ownerEmail } = details;
  const prolificUrl = `https://app.prolific.com/researcher/workspaces/${encodeURIComponent(
    workspaceId,
  )}/team`;
  const lines = [
    `${requesterEmail} requested access to the EasyEyes Prolific workspace.`,
    `_prolific1ProjectID: ${projectId}`,
    `Access request recipient: ${ownerEmail}`,
    ...(note ? [`Note: ${note}`] : []),
    "To grant access, open Prolific, select the EasyEyes workspace, then use Team to manage the invitation.",
  ];
  return JSON.stringify({
    from: { name: "EasyEyes", email: sender },
    to: [{ email: ownerEmail }],
    category: "prolific_workspace_access",
    subject: "EasyEyes Prolific workspace access request",
    text: [...lines, prolificUrl].join("\n\n"),
    html:
      lines
        .map((line) => `<p>${escapeHtml(line).replace(/\r?\n/g, "<br>")}</p>`)
        .join("") + `<p><a href="${prolificUrl}">Open Prolific</a></p>`,
  });
}

export function createAccessDelivery(
  config: DeliveryConfig,
  upstream: (url: string, init: RequestInit) => Promise<Response> = fetch,
  reportFailure?: (reason: string, upstreamStatus?: number) => void,
) {
  return async (details: AccessDetails, note: string) => {
    const { mailtrapToken, sender } = config;
    if (!mailtrapToken || !sender) {
      reportFailure?.("missing_configuration");
      throw new AccessError(503);
    }

    let accepted: Response;
    try {
      accepted = await upstream("https://send.api.mailtrap.io/api/send", {
        method: "POST",
        headers: {
          authorization: `Bearer ${mailtrapToken}`,
          "content-type": "application/json",
        },
        redirect: "error",
        signal: AbortSignal.timeout(4000),
        body: mailBody(sender, details, note),
      });
    } catch (error) {
      reportFailure?.(
        error instanceof Error && error.name === "TimeoutError"
          ? "upstream_timeout"
          : "upstream_request_failed",
      );
      return "delivery_unconfirmed";
    }

    if (!accepted.ok) reportFailure?.("upstream_status", accepted.status);
    if ([400, 401, 403, 422, 429].includes(accepted.status)) {
      throw new AccessError(503);
    }
    if (!accepted.ok) return "delivery_unconfirmed";

    const receipt = await accepted.json().catch(() => null);
    if (
      receipt?.success !== true ||
      !Array.isArray(receipt.message_ids) ||
      typeof receipt.message_ids[0] !== "string" ||
      !receipt.message_ids[0]
    ) {
      reportFailure?.("invalid_receipt", accepted.status);
      return "delivery_unconfirmed";
    }

    return "accepted";
  };
}
