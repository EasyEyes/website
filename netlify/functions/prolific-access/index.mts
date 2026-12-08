import { accessConfig, createAccessHandler } from "../shared/prolificAccess";
import { withProlificLogging } from "../shared/prolificLogging";

export default withProlificLogging("prolific-access", (request, log) =>
  createAccessHandler(
    accessConfig(),
    fetch,
    undefined,
    (failure) => log("warn", "prolific_access_lookup_failed", failure),
    (outcome) => log("info", "access_outcome", { outcome }),
  )(request),
);
