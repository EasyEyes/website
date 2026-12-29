import { GoogleAuth } from "google-auth-library";
import { createPageTranscriber, createReadingServer } from "./geminiReading.mjs";

const project = process.env.GOOGLE_CLOUD_PROJECT;
const location = process.env.GEMINI_READING_LOCATION;
if (!/^[a-z][a-z0-9-]{4,61}[a-z0-9]$/.test(project ?? ""))
  throw new Error("Set GOOGLE_CLOUD_PROJECT to the project ID.");
if (!["eu", "us"].includes(location))
  throw new Error("Set GEMINI_READING_LOCATION to eu or us.");

const auth = new GoogleAuth({
  projectId: project,
  scopes: ["https://www.googleapis.com/auth/cloud-platform"],
});
const server = createReadingServer({
  publicUrl: process.env.GEMINI_READING_RELAY_URL,
  ticketSecret: process.env.GEMINI_READING_TICKET_SECRET,
  transcribePage: createPageTranscriber(project, location, auth),
});
server.listen(Number(process.env.PORT ?? 8080), "0.0.0.0");
process.once("SIGTERM", () => server.close());
process.once("SIGINT", () => server.close());
