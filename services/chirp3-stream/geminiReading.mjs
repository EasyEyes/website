import { createServer } from "node:http";
import {
  corsHeaders,
  isAllowedOrigin,
} from "../../netlify/functions/shared/cors.ts";
import {
  geminiReadingUrl,
  verifyChirp3Ticket,
} from "../../netlify/functions/shared/chirp3Ticket.ts";

const MiB = 1024 * 1024;
// Match Threshold's GEMINI_WAV_BYTES, including the WAV header.
const maxBytes = 30 * MiB;

class ReadingRateLimit extends Error {
  constructor(response) {
    super("Page transcription rate limited.");
    const after = response.headers.get("retry-after")?.trim();
    if (
      after &&
      (/^\d+$/.test(after) ||
        (Number.isFinite(Date.parse(after)) &&
          new Date(after).toUTCString() === after))
    )
      this.retryAfter = after;
  }
}

// Accept only the fixed mono PCM16 layout emitted by preparePageCapture.
function validPage(wav) {
  const hz = wav.readUInt32LE(24);
  return (
    wav.toString("latin1", 0, 4) === "RIFF" &&
    wav.readUInt32LE(4) === wav.length - 8 &&
    wav.toString("latin1", 8, 16) === "WAVEfmt " &&
    wav.readUInt32LE(16) === 16 &&
    wav.readUInt16LE(20) === 1 &&
    wav.readUInt16LE(22) === 1 &&
    hz >= 8000 &&
    hz <= 192000 &&
    wav.readUInt32LE(28) === hz * 2 &&
    wav.readUInt16LE(32) === 2 &&
    wav.readUInt16LE(34) === 16 &&
    wav.toString("latin1", 36, 40) === "data" &&
    wav.readUInt32LE(40) === wav.length - 44
  );
}

export function createPageTranscriber(project, location, auth, send = fetch) {
  const base = `https://aiplatform.${location}.rep.googleapis.com`;
  const endpoint = `${base}/v1beta1/projects/${project}/locations/${location}/publishers/google/models/gemini-transcribe-1:generateContent`;
  return async (wav, signal, language) => {
    const headers = new Headers(await auth.getRequestHeaders(base));
    headers.set("Content-Type", "application/json");
    headers.set("x-goog-user-project", project);
    const response = await send(endpoint, {
      method: "POST",
      headers,
      signal,
      redirect: "error",
      body: JSON.stringify({
        contents: [
          {
            role: "user",
            parts: [
              {
                inlineData: {
                  mimeType: "audio/wav",
                  data: wav.toString("base64"),
                },
              },
            ],
          },
        ],
        generationConfig: {
          audioTranscriptionConfig: {
            mode: "VERBATIM",
            languageCodes: [language],
            wordTimestamp: true,
          },
        },
      }),
    });
    if (response.status === 429) throw new ReadingRateLimit(response);
    if (!response.ok) throw new Error("Page transcription failed.");
    const { candidates } = await response.json();
    return { candidates };
  };
}

export function createReadingServer({
  publicUrl,
  ticketSecret,
  transcribePage,
}) {
  const audience = geminiReadingUrl(publicUrl);
  if (typeof ticketSecret !== "string" || ticketSecret.length < 32)
    throw new Error("Set GEMINI_READING_TICKET_SECRET to at least 32 characters.");
  const used = new Map();
  let active = 0;
  return createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    if (req.url === "/health") return res.end("ok");
    if (req.url !== "/v1/gemini/reading") {
      res.writeHead(404);
      return res.end("Not found");
    }
    const { origin } = req.headers;
    const finish = (status, data) => {
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(data);
    };
    if (!isAllowedOrigin(origin)) return finish(403);
    for (const [name, value] of Object.entries(
      corsHeaders(origin, "Content-Type, Content-Language, X-Speech-Ticket"),
    ))
      res.setHeader(name, value);
    if (req.method === "OPTIONS") return finish(204);
    if (req.method !== "POST") return finish(405);
    if (req.headers["content-type"] !== "audio/wav") return finish(415);
    let language;
    try {
      const tag = req.headers["content-language"];
      if (!tag || tag.length > 64) return finish(400);
      language = new Intl.Locale(tag).baseName;
    } catch {
      return finish(400);
    }
    const length = Number(req.headers["content-length"]);
    if (length > maxBytes) return finish(413);
    if (!Number.isInteger(length) || length <= 44 || length % 2)
      return finish(400);
    if (active >= 2) return finish(429);
    try {
      const claims = verifyChirp3Ticket(
        req.headers["x-speech-ticket"],
        ticketSecret,
        audience,
        origin,
      );
      const now = Math.floor(Date.now() / 1000);
      for (const [id, expiry] of used) if (expiry <= now) used.delete(id);
      if (used.has(claims.id)) return finish(403);
      used.set(claims.id, claims.expiresAt);
    } catch {
      return finish(403);
    }
    active++;
    const controller = new AbortController();
    // Cover both the incoming WAV and transcription. The 30 MiB cap limits this to 180 s.
    const timeoutMs = 30000 + 5000 * Math.ceil(length / MiB);
    const timer = setTimeout(() => {
      controller.abort();
      finish(504);
      if (!req.complete) req.destroy();
    }, timeoutMs);
    res.once("close", () => controller.abort());
    try {
      const wav = Buffer.alloc(length);
      let offset = 0;
      for await (const chunk of req) {
        offset += chunk.copy(wav, offset);
      }
      if (offset !== length || !validPage(wav)) return finish(400);
      if (controller.signal.aborted) return;
      const result = await transcribePage(wav, controller.signal, language);
      finish(200, JSON.stringify(result));
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof ReadingRateLimit) {
        if (error.retryAfter) {
          res.setHeader("Retry-After", error.retryAfter);
          res.setHeader("Access-Control-Expose-Headers", "Retry-After");
        }
        return finish(429);
      }
      finish(502);
    } finally {
      active--;
      clearTimeout(timer);
    }
  });
}
