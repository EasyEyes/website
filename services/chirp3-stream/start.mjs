import { v2 } from "@google-cloud/speech";
import { GoogleAuth } from "google-auth-library";
import { WebSocket } from "ws";
import { createChirp3Server } from "./server.mjs";
import { createGoogleStreamFactory } from "./googleStream.mjs";
import { createGeminiStreamFactory } from "./geminiLive.mjs";
import { createPageTranscriber } from "./geminiReading.mjs";

const location = process.env.CHIRP3_LOCATION;
if (!["eu", "us"].includes(location))
  throw new Error("Set CHIRP3_LOCATION to eu or us.");
const client = new v2.SpeechClient({
  apiEndpoint: `${location}-speech.googleapis.com`,
});
await client.initialize();
const project = process.env.GOOGLE_CLOUD_PROJECT;
const geminiLocation = process.env.GEMINI_LIVE_LOCATION;
const geminiUrl = process.env.GEMINI_LIVE_RELAY_URL;
const geminiSecret = process.env.GEMINI_LIVE_TICKET_SECRET;
let gemini;
if (geminiLocation || geminiUrl || geminiSecret) {
  if (!["eu", "us"].includes(geminiLocation))
    throw new Error("Set GEMINI_LIVE_LOCATION to eu or us.");
  const host = `aiplatform.${geminiLocation}.rep.googleapis.com`;
  const auth = new GoogleAuth({
    projectId: project,
    scopes: ["https://www.googleapis.com/auth/cloud-platform"],
  });
  gemini = {
    location: geminiLocation,
    publicUrl: geminiUrl,
    ticketSecret: geminiSecret,
    transcribePage: process.env.READING_GEMINI_ENABLED === "true"
      ? createPageTranscriber(project,geminiLocation,auth)
      : undefined,
    createStream: createGeminiStreamFactory(async () => {
      const headers = await auth.getRequestHeaders(`https://${host}`);
      headers.set("x-goog-user-project", project);
      return new WebSocket(
        `wss://${host}/ws/google.cloud.aiplatform.v1beta1.LlmBidiService/BidiGenerateContent`,
        { headers: Object.fromEntries(headers), handshakeTimeout: 4500 },
      );
    }),
  };
}
const service = createChirp3Server({
  project,
  location,
  publicUrl: process.env.CHIRP3_RELAY_URL,
  ticketSecret: process.env.CHIRP3_TICKET_SECRET,
  maxConnections: Number(process.env.CHIRP3_MAX_CONNECTIONS ?? 80),
  createStream: createGoogleStreamFactory(client),
  gemini,
});
const port = Number(process.env.PORT ?? 8080);
service.server.listen(port, "0.0.0.0");
const stop = async () => {
  await service.close();
  await client.close();
};
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
