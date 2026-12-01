import { accessConfig, createAccessHandler } from "../shared/prolificAccess";

export default (request: Request) =>
  createAccessHandler(accessConfig(), fetch, undefined, (failure) => {
    console.warn(
      JSON.stringify({ event: "prolific_access_lookup_failed", ...failure }),
    );
  })(request);
