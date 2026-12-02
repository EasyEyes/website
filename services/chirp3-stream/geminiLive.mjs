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
  #committedRevision = 0;
  #acceptedRevision = 0;
  #audioEndAt;
  #generationDrainUntil;
  #emptyDrainUntil;

  constructor(
    openSocket,
    {
      setupMs = 4500,
      signalledDrainMs = 800,
      quietDrainMs = 3000,
      now = () => performance.now(),
    },
  ) {
    super({ objectMode: true, autoDestroy: false });
    this.#openSocket = openSocket;
    this.#options = { setupMs, signalledDrainMs, quietDrainMs, now };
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
      const committed = content.inputTranscription;
      const text =
        typeof committed?.text === "string" ? committed.text.trim() : "";
      const activeInterim = interim !== text ? interim : "";
      if (text) {
        this.#pendingInterim = !!activeInterim;
        this.#committedRevision++;
        this.#emptyDrainUntil = undefined;
        this.#emitTranscript(text, true, activeInterim);
      } else if (activeInterim) {
        this.#pendingInterim = true;
        this.#emitTranscript(activeInterim, false);
      }
      if (!this.#flushSent) return;
      const now = this.#options.now();
      if (
        (content.generationComplete === true &&
          this.#generationDrainUntil === undefined) ||
        (text && this.#generationDrainUntil !== undefined)
      )
        this.#generationDrainUntil = now + this.#options.signalledDrainMs;
      if (
        !this.#committedRevision &&
        this.#emptyDrainUntil === undefined &&
        committed?.finished === true &&
        typeof committed.text === "string" &&
        !text
      )
        this.#emptyDrainUntil = now + this.#options.signalledDrainMs;
      this.#scheduleCompletion();
    } catch {
      this.#fail();
    }
  }

  #emitTranscript(transcript, isFinal, interimText) {
    this.emit("data", {
      results: [{ alternatives: [{ transcript }], isFinal }],
      ...(interimText && { interimText }),
    });
  }

  // The client uses the RSVP scorer. A decision only applies to the exact
  // revision it saw, and never bypasses flushing audio or an active interim.
  acceptSettledRevision(revision) {
    if (revision !== this.#committedRevision || revision <= 0) return;
    this.#acceptedRevision = revision;
    this.#scheduleCompletion();
  }

  _final(callback) {
    this.#flushSent = true;
    this.#audioEndAt = this.#options.now();
    this.#send({ realtimeInput: { audioStreamEnd: true } }, (error) => {
      if (error) return callback(error);
      this.#flushWritten = true;
      callback();
      this.emit("audioFlushed");
      this.#scheduleCompletion();
    });
  }

  #scheduleCompletion() {
    if (!this.#flushWritten || this.destroyed) return;
    clearTimeout(this.#drainTimer);
    this.#drainTimer = undefined;
    if (
      this.#pendingInterim ||
      (!this.#committedRevision && this.#emptyDrainUntil === undefined)
    )
      return;
    if (
      this.#acceptedRevision &&
      this.#acceptedRevision === this.#committedRevision
    ) {
      this.#complete();
      return;
    }
    const deadline =
      this.#emptyDrainUntil !== undefined
        ? Math.max(this.#emptyDrainUntil, this.#generationDrainUntil ?? 0)
        : this.#generationDrainUntil ??
          this.#audioEndAt + this.#options.quietDrainMs;
    const remaining = deadline - this.#options.now();
    if (remaining <= 0) this.#complete();
    else
      this.#drainTimer = setTimeout(
        () => this.#scheduleCompletion(),
        Math.ceil(remaining),
      );
  }

  #complete() {
    this.emit("status", { code: 0 });
    this.emit("end");
    this.destroy();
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
