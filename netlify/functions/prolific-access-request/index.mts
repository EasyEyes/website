import { accessConfig, createAccessHandler } from "../shared/prolificAccess";
import { createAccessDelivery } from "../shared/prolificAccessDelivery";

export default (request: Request) =>
  createAccessHandler(
    accessConfig(),
    fetch,
    createAccessDelivery({
      mailtrapToken: process.env.MAILTRAP_TOKEN,
      sender: process.env.EMAIL_FROM || "noreply@easyeyes.app",
    }),
  )(request);
