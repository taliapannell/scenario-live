// =============================================================================
// Nova's voice — Amazon Polly text-to-speech : tts/polly.js
// -----------------------------------------------------------------------------
// Turns Nova's spoken reply into MP3 audio. Runs in the browser next to the
// Bedrock call and uses the same AWS credentials from .env (VITE_AWS_*), so no
// new keys. The role needs the polly:SynthesizeSpeech permission.
// Voice and engine come from NOVA_VOICE in app-config.js.
// =============================================================================

import { PollyClient, SynthesizeSpeechCommand } from "@aws-sdk/client-polly";
import { NOVA_VOICE } from "../app-config.js";

const env = import.meta.env;

const REGION = env.VITE_AWS_REGION || "us-east-1";

const polly = new PollyClient({
  region: REGION,
  maxAttempts: 1, // a slow voice falls back to the browser voice instead of retrying
  credentials: {
    accessKeyId: env.VITE_AWS_ACCESS_KEY_ID,
    secretAccessKey: env.VITE_AWS_SECRET_ACCESS_KEY,
    ...(env.VITE_AWS_SESSION_TOKEN ? { sessionToken: env.VITE_AWS_SESSION_TOKEN } : {}),
  },
});

// True when the request never got an answer from AWS (e.g. Chrome's
// ERR_SOCKET_NOT_CONNECTED on a stale connection), so retrying is safe.
function isNetworkError(err) {
  return err?.$metadata?.httpStatusCode == null &&
    (err?.name === "TypeError" || /fetch|network|socket/i.test(err?.message || ""));
}

// Opens (or refreshes) the browser's connection to Polly before Nova's reply is
// ready. An idle connection can go stale, and the first request on it fails
// (ERR_SOCKET_NOT_CONNECTED). This throwaway, unsigned request takes that hit
// instead of the real audio requests, and saves the connection setup time.
// The response is ignored; no credentials are sent.
let lastWarmUp = 0;
export function warmUpPolly() {
  const now = Date.now();
  if (now - lastWarmUp < 2000) return;
  lastWarmUp = now;
  fetch(`https://polly.${REGION}.amazonaws.com/`, { mode: "no-cors", cache: "no-store" }).catch(() => {});
}

const RETRY_DELAYS_MS = [150, 300]; // pauses before retry 1 and 2

// Returns the MP3 audio for `text` as a Blob. Rejects if Polly fails or takes
// longer than NOVA_VOICE.timeoutMs. A dropped connection is retried up to twice,
// after a short pause, inside the same time limit.
export async function synthesizeSpeech(text, { timeoutMs = NOVA_VOICE.timeoutMs } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    for (let attempt = 1; ; attempt++) {
      try {
        const res = await polly.send(
          new SynthesizeSpeechCommand({
            Engine: NOVA_VOICE.engine,
            VoiceId: NOVA_VOICE.voiceId,
            LanguageCode: NOVA_VOICE.languageCode,
            OutputFormat: "mp3",
            Text: text,
          }),
          { abortSignal: controller.signal }
        );
        const bytes = await res.AudioStream.transformToByteArray();
        if (!bytes?.length) throw new Error("Polly returned no audio");
        return new Blob([bytes], { type: "audio/mpeg" });
      } catch (err) {
        if (controller.signal.aborted || attempt > RETRY_DELAYS_MS.length || !isNetworkError(err)) throw err;
        console.warn(`[nova-voice] Polly connection dropped — retry ${attempt} of ${RETRY_DELAYS_MS.length}:`, err.message);
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS_MS[attempt - 1]));
      }
    }
  } catch (err) {
    if (controller.signal.aborted) throw new Error(`Polly timed out after ${timeoutMs} ms`);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}