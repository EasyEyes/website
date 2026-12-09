import { accessConfig, createAccessHandler } from "../shared/prolificAccess";
import { createAccessDelivery } from "../shared/prolificAccessDelivery";
import { withProlificLogging } from "../shared/prolificLogging";

export default withProlificLogging("prolific-access-request", (request, log) =>
  createAccessHandler(
    accessConfig(),
    fetch,
    createAccessDelivery(
      {
        mailtrapToken: process.env.MAILTRAP_TOKEN,
        sender: process.env.EMAIL_FROM || "noreply@easyeyes.app",
      },
      fetch,
      (reason, upstreamStatus) =>
        log("warn", "access_delivery_failed", { reason, upstreamStatus }),
    ),
    (failure) =>
      log(
        failure.status >= 500 ? "error" : "warn",
        "prolific_access_lookup_failed",
        failure,
      ),
    (outcome) =>
      log(
        outcome === "delivery_unconfirmed" ? "warn" : "info",
        "access_outcome",
        {
          outcome,
        },
      ),
  )(request),
);
