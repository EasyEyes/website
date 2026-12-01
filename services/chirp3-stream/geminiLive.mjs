import { Writable } from "node:stream";
import { validateSpeechStart } from "./config.mjs";

export const GEMINI_LIVE_MODEL = "gemini-3.5-transcribe-live";

const relayErrorCode = (code) =>
  code === 429 || code === 8
    ? 8
    : [401, 403, 7, 16].includes(code)
    ? 7
    : undefined;

export function buildGeminiSetup(project, location, message) {
  validateSpeechStart(message);
  return {
    model: `projects/${project}/locations/${location}/publishers/google/models/${GEMINI_LIVE_MODEL}`,
    generationConfig: { responseModalities: ["TEXT"] },
    inputAudioTranscription: {
      mode: "VERBATIM",
      languageCodes: [message.languageCode],
      ...(message.useKeyterms && message.keyterms.length
        ? { customVocabulary: [...new Set(message.keyterms)] }
        : {}),
    },
    realtimeInputConfig: {
      automaticActivityDetection: {
        startOfSpeechSensitivity: "START_SENSITIVITY_HIGH",
        endOfSpeechSensitivity: "END_SENSITIVITY_LOW",
        silenceDurationMs: 1000,
      },
    },
  };
}

export function createGeminiStreamFactory(openSocket, options = {}) {
  return () => new GeminiLiveStream(openSocket, options);
}

// Match the relay's recognition-stream interface without exposing Gemini's
// protocol to the client or treating a provider segment as a trial boundary.
class GeminiLiveStream extends Writable {
  #openSocket;
  #options;
  #socket;
  #setupCallback;
  #setupTimer;
  #drainTimer;
  #flushSent = false;
  #flushWritten = false;
  #pendingInterim = false;
  #sawCommittedText = false;
  #sawCompletion = false;

  constructor(
    openSocket,
    { setupMs = 4500, signalledDrainMs = 800, quietDrainMs = 3000 },
  ) {
    super({ objectMode: true, autoDestroy: false });
    this.#openSocket = openSocket;
    this.#options = { setupMs, signalledDrainMs, quietDrainMs };
  }

  _write(message, _encoding, callback) {
    if (message.audio) {
      this.#send(
        {
          realtimeInput: {
            audio: {
              mimeType: "audio/pcm;rate=16000",
              data: message.audio.toString("base64"),
            },
          },
        },
        callback,
      );
      return;
    }
    this.#setupCallback = callback;
    this.#setupTimer = setTimeout(() => this.#fail(), this.#options.setupMs);
    void this.#connect(message);
  }

  async #connect(setup) {
    try {
      const ws = await this.#openSocket();
      ws.on("error", () => this.#fail());
      if (this.destroyed) {
        ws.terminate();
        return;
      }
      this.#socket = ws;
      ws.once("close", () => this.#fail());
      ws.once("unexpected-response", (_request, response) => {
        response.resume();
        this.#fail(relayErrorCode(response.statusCode));
      });
      ws.on("message", (data) => this.#receive(data));
      const sendSetup = () =>
        this.#send({ setup }, (error) => {
          if (error) this.#fail();
        });
      if (ws.readyState === 1) sendSetup();
      else ws.once("open", sendSetup);
    } catch (error) {
      this.#fail(relayErrorCode(error?.code));
    }
  }

  #send(message, callback) {
    if (this.#socket?.readyState !== 1) {
      callback(new Error("Gemini Live is not connected."));
      return;
    }
    try {
      this.#socket.send(JSON.stringify(message), (error) =>
        callback(
          error ? new Error("Gemini Live could not send data.") : undefined,
        ),
      );
    } catch {
      callback(new Error("Gemini Live could not send data."));
    }
  }

  #receive(data) {
    if (this.destroyed) return;
    try {
      const message = JSON.parse(data.toString());
      if (message.error) {
        this.#fail(relayErrorCode(message.error.code));
        return;
      }
      if (message.setupComplete && this.#setupCallback) {
        clearTimeout(this.#setupTimer);
        const callback = this.#setupCallback;
        this.#setupCallback = undefined;
        callback();
      }
      const content = message.serverContent;
      if (!content || this.#setupCallback) return;
      if (
        content.interrupted ||
        /PROHIBITED|SAFETY|REJECTED|BLOCKLIST/.test(
          content.turnCompleteReason ?? "",
        )
      ) {
        this.#fail();
        return;
      }

      const interimValue = content.interimInputTranscription?.text;
      const interim =
        typeof interimValue === "string" ? interimValue.trim() : "";
      if (interim) {
        this.#pendingInterim = true;
        this.#sawCompletion = false;
        this.#emitTranscript(interim, false);
      }
      const committed = content.inputTranscription;
      const text =
        typeof committed?.text === "string" ? committed.text.trim() : "";
      if (text) {
        this.#pendingInterim = false;
        this.#sawCommittedText = true;
        this.#emitTranscript(text, true);
      }
      if (
        this.#flushSent &&
        (committed?.finished === true ||
          content.generationComplete === true ||
          content.turnComplete === true ||
          content.interactionStatus === "IDLE")
      )
        this.#sawCompletion = true;
      if (
        text ||
        interim ||
        committed?.finished === true ||
        this.#sawCompletion
      )
        this.#scheduleCompletion();
    } catch {
      this.#fail();
    }
  }

  #emitTranscript(transcript, isFinal) {
    this.emit("data", {
      results: [{ alternatives: [{ transcript }], isFinal }],
    });
  }

  _final(callback) {
    this.#flushSent = true;
    this.#send({ realtimeInput: { audioStreamEnd: true } }, (error) => {
      if (error) return callback(error);
      this.#flushWritten = true;
      this.#scheduleCompletion();
      callback();
    });
  }

  #scheduleCompletion() {
    clearTimeout(this.#drainTimer);
    if (
      !this.#flushWritten ||
      this.#pendingInterim ||
      (!this.#sawCommittedText && !this.#sawCompletion)
    )
      return;
    // With no explicit end signal, keep draining only when Gemini already
    // committed text. An unexplained empty stream must time out, not score zero.
    const wait = this.#sawCompletion
      ? this.#options.signalledDrainMs
      : this.#options.quietDrainMs;
    this.#drainTimer = setTimeout(() => {
      this.emit("status", { code: 0 });
      this.emit("end");
      this.destroy();
    }, wait);
  }

  #fail(code) {
    if (!this.destroyed)
      this.destroy(Object.assign(new Error("Gemini Live failed."), { code }));
  }

  _destroy(error, callback) {
    clearTimeout(this.#setupTimer);
    clearTimeout(this.#drainTimer);
    const setupCallback = this.#setupCallback;
    this.#setupCallback = undefined;
    this.#socket?.terminate();
    this.#socket = undefined;
    setupCallback?.(error ?? new Error("Gemini Live closed before setup."));
    callback(error);
  }
}
