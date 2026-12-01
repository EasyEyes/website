import { accessConfig, createAccessHandler } from "../shared/prolificAccess";

export default (request: Request) =>
  createAccessHandler(accessConfig())(request);
