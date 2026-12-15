// =============================================================================
// Nova — Claude on Bedrock + Text-to-Speech (TTS)  : nova-chat.js
// -----------------------------------------------------------------------------
// This module is the "brain + voice" wiring for Nova. It:
//   1. Builds a small DEBUG text input (NOT the final client UI — a dev tool).
//   2. Sends the typed message to Claude on Amazon Bedrock (InvokeModel).
//   3. Parses 6 structured XML tags out of Claude's reply and calls
//      onEntity({ entity, scenePrompt, audioPrompt, scentPrompt, notes }) so the scene,
//      audio, and whiteboard can respond to what the visitor mentioned.
//   4. Speaks the reply with Amazon Polly (Web Speech fallback), and toggles onSpeaking(true/
//      false) so the avatar's particles/bloom react while she talks.
//
// It exposes ONE function, initNovaChat({ onEntity, onSpeaking, onWord }), which main.js
// calls and wires to the scene/audio/whiteboard handlers and the novaActive flag.
//
// ⚠️ SECURITY NOTE (read this): the AWS credentials below (VITE_AWS_ACCESS_KEY_ID
// / VITE_AWS_SECRET_ACCESS_KEY) are bundled into the browser, so anyone who opens
// the page can read them. That is acceptable ONLY for a locked-down kiosk PC like
// the Maker's Lab installation, and the IAM user (scenario-live-dev) should be
// scoped to nothing but bedrock:InvokeModel. For anything public, the call must go
// through a tiny backend proxy (the `nova/` folder) so the credentials stay
// server-side. See the README note we should add later.
// =============================================================================

import {
  BedrockRuntimeClient,
  InvokeModelCommand,
} from "@aws-sdk/client-bedrock-runtime";
import { resetSession, onEntityDetected, sessionState } from "../shared/session-state.js";
import { onEnvironmentUpdate } from "../shared/environment-bridge.js";
import { extractStructuredResponse } from "./nova-parser.js";
// Nova's persona, tone rules, tag contract and guardrails live in
// prompts/nova-system-prompt.md — edit the prompt there, not in this file.
import { buildSystemPrompt } from "./prompts/nova-prompt.js";
import { makeDreamContinuation, selectScriptedResponse, selectStallLine } from "./scripted-responses.js";
import { retryOnceWithTimeout } from "./resilient-request.js";
import { synthesizeSpeech, warmUpPolly } from "./tts/polly.js";
import { NOVA_VOICE } from "./app-config.js";
import {
  shouldApplyConversationSceneShift,
} from "./nova-parser.js";
// -----------------------------------------------------------------------------
// CONFIG
// -----------------------------------------------------------------------------
const AWS_REGION = import.meta.env.VITE_AWS_REGION;
const AWS_ACCESS_KEY_ID = import.meta.env.VITE_AWS_ACCESS_KEY_ID;
const AWS_SECRET_ACCESS_KEY = import.meta.env.VITE_AWS_SECRET_ACCESS_KEY;
const AWS_SESSION_TOKEN = import.meta.env.VITE_AWS_SESSION_TOKEN;

// Where the pre-session brief lives. Must match the mock-server port.
const PRE_SESSION_URL = "http://localhost:3001/api/pre-session";

// Bedrock model ID for Claude Sonnet 4.6 via the GLOBAL inference endpoint —
// dynamic cross-region routing, no pricing premium, max availability. The
// "global." prefix IS the cross-region inference profile, so it avoids the
// "on-demand throughput isn't supported / use an inference profile"
// ValidationException that the older bare Sonnet 4 ID hit in us-east-2. For
// guaranteed data residency, swap "global." for a regional prefix ("us.") —
// note regional endpoints carry a ~10% premium.
const NOVA_MODEL = "global.anthropic.claude-sonnet-4-6";

// On Bedrock, anthropic_version is a fixed string in the request BODY — it is
// NOT the public API's "2023-06-01" date, and there is no model field in the
// body (the model is selected via modelId on the command instead).
const ANTHROPIC_VERSION = "bedrock-2023-05-31";

// Credentials are pre-assumed role credentials for scenario-live-bedrock-role,
// obtained via `aws sts assume-role` and stored in .env. Refresh every ~1 hour.
const bedrock = new BedrockRuntimeClient({
  region: AWS_REGION,
  maxAttempts: 1,
  credentials: {
    accessKeyId: AWS_ACCESS_KEY_ID,
    secretAccessKey: AWS_SECRET_ACCESS_KEY,
    ...(AWS_SESSION_TOKEN ? { sessionToken: AWS_SESSION_TOKEN } : {}),
  },
});

// Keep replies short — they're spoken aloud, so 2–4 sentences feels natural.
const MAX_TOKENS = 1024;
const BEDROCK_TIMEOUT_MS = 60_000;

// Fetches the current pre-session brief from the mock server.
// Returns null if no brief has been submitted or the fetch fails.
async function fetchPreSessionData() {
  try {
    const res = await fetch(PRE_SESSION_URL);
    if (!res.ok) return null;
    const json = await res.json();
    return json.data ?? null;
  } catch {
    return null;
  }
}

// -----------------------------------------------------------------------------
// CONVERSATION STATE
// -----------------------------------------------------------------------------
// The Claude API is stateless — we resend the full history each turn so Nova
// remembers the conversation. (System prompt is sent separately, not in here.)
const messages = [];
let conversationEpoch = 0;
let turnQueue = Promise.resolve();

// Callbacks wired by initNovaChat — stored at module scope so sendToNova can
// reach them without being inside buildDebugUI's closure.
let _onEntity = null;
let _onSpeaking = null;
let _onWord = null;

// Gate: Bedrock calls are blocked until enableBedrock() is called.
// Opened on first hold-to-talk press (IDLE → ACTIVE transition).
let bedrockEnabled = false;
let fallbackOverride = false;
let sessionFallbackLatched = false;
let sessionFallbackReason = "";
let fallbackStatusElement = null;
let activeDreamScenePrompt = null;

export function enableBedrock()  { bedrockEnabled = true; }
export function disableBedrock() { bedrockEnabled = false; }
export function setFallbackOverride(enabled) {
  fallbackOverride = Boolean(enabled);
  console.info(`[nova-fallback] ${new Date().toISOString()} operator override ${fallbackOverride ? "ON" : "OFF"}`);
  updateFallbackStatus();
}

export function resetMessages() {
  messages.length = 0;
  conversationEpoch++;
  fallbackOverride = false;
  sessionFallbackLatched = false;
  sessionFallbackReason = "";
  activeDreamScenePrompt = null;
  updateFallbackStatus();
}

// Returns recent conversation as a readable string for context-aware scene generation
export function getCurrentConversationContext() {
  return messages.slice(-10).map(m =>
    `${m.role === 'user' ? 'Visitor' : 'Nova'}: ${m.content}`
  ).join('\n')
}

// Called by main.js to wire scene-shift notifications without a circular import
let _onSceneShift = null
export function setSceneShiftCallback(fn) { _onSceneShift = fn }

// Expose for dev-console use (so devs can test without pressing the button).
if (typeof window !== 'undefined') {
  window.enableBedrock = () => { bedrockEnabled = true; console.log('[nova] Bedrock enabled.'); };
}

function isFallbackActive() {
  return fallbackOverride || sessionFallbackLatched;
}

function updateFallbackStatus() {
  if (!fallbackStatusElement) return;
  const state = fallbackOverride
    ? "FORCED FALLBACK"
    : sessionFallbackLatched
      ? "FALLBACK UNTIL SESSION RESET"
      : "LIVE (AUTO)";
  fallbackStatusElement.textContent = `Mode: ${state}`;
}

// -----------------------------------------------------------------------------
// TTS OUTPUT ROUTING (setSinkId)
// -----------------------------------------------------------------------------
// IMPORTANT: The Web Speech API (speechSynthesis) used below CANNOT be routed
// to a chosen speaker — setSinkId only exists on media elements. So we keep a
// hidden <audio> element here and route IT to the dedicated speaker. Polly's MP3
// plays through it (see speakWithPolly). Only the Web Speech fallback can't be
// routed and uses the system default output.
let routedAudioEl = null;
let dedicatedSinkId = null;
let appendNovaLogMessage = null;
let currentNovaStreamingText = "";

function logChatMessage(who, text) {
  if (!appendNovaLogMessage || !text) return;
  appendNovaLogMessage(who, text);
}

function syncNovaStreamingLog(text) {
  const normalized = (text || "").replace(/\s+/g, " ").trim();
  if (!normalized) return;
  if (currentNovaStreamingText === normalized) return;
  currentNovaStreamingText = normalized;
  logChatMessage("Nova", normalized);
}

// Try to find the dedicated speaker by its label (from VITE_NOVA_SPEAKER) and
// route the <audio> element to it via setSinkId(). Enumerating devices with
// labels requires microphone permission to have been granted at least once.
async function setupDedicatedSpeaker() {
  routedAudioEl = new Audio();
  routedAudioEl.autoplay = true;

  const wantLabel = (import.meta.env.VITE_NOVA_SPEAKER || "").trim().toLowerCase();
  if (!wantLabel) return; // no preference — use system default

  // setSinkId is not supported in every browser (Chrome/Edge: yes; Safari: no).
  if (typeof routedAudioEl.setSinkId !== "function") {
    console.warn("setSinkId not supported in this browser — using default output.");
    return;
  }

  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const speaker = devices.find(
      (d) => d.kind === "audiooutput" && d.label.toLowerCase().includes(wantLabel)
    );
    if (speaker) {
      await routedAudioEl.setSinkId(speaker.deviceId);
      dedicatedSinkId = speaker.deviceId;
      console.log(`Nova voice routed to "${speaker.label}".`);
    } else {
      console.warn(`No audio output matching "${wantLabel}" — using default.`);
    }
  } catch (err) {
    console.warn("Could not route to dedicated speaker:", err);
  }
}

// -----------------------------------------------------------------------------
// Web Speech API voice — used when Polly is off or fails
// -----------------------------------------------------------------------------
// Picks a pleasant English voice once the browser has loaded its voice list.
let novaVoice = null;
let currentUtterance = null;
function pickVoice() {
  const voices = window.speechSynthesis.getVoices();
  if (!voices.length) return;
  // Prefer a natural-sounding English voice; fall back to the first English one.
  novaVoice =
    voices.find((v) => /en/i.test(v.lang) && /(female|samantha|google|zira|aria)/i.test(v.name)) ||
    voices.find((v) => /en/i.test(v.lang)) ||
    voices[0];
}
if ("speechSynthesis" in window) {
  pickVoice();
  // Voices often load asynchronously, so re-pick when they become available.
  window.speechSynthesis.onvoiceschanged = pickVoice;
}

// -----------------------------------------------------------------------------
// TTS — Amazon Polly (Danielle) first, Web Speech API as the fallback
// -----------------------------------------------------------------------------
// speechToken changes whenever new speech starts or Nova is interrupted, so a
// Polly request that finishes late can tell it's stale and stay quiet.
let speechToken = 0;
let wordTimers = [];
let currentAudioUrl = null;
let cancelClip = null; // ends the Polly clip that's playing, so its sentence loop stops

// Reply arrived → audio started, for every spoken line. Kept on window.voiceTimings.
// With Polly, synthMs is the wait for the FIRST sentence's audio (the rest load while it plays).
const voiceTimings = [];
if (typeof window !== "undefined") window.voiceTimings = voiceTimings;

function logVoiceTiming(provider, startedAt, synthDoneAt, text, sentences = 1) {
  const timing = {
    at: new Date().toISOString(),
    provider,
    totalMs: Math.round(performance.now() - startedAt),
    synthMs: synthDoneAt == null ? null : Math.round(synthDoneAt - startedAt),
    chars: text.length,
    sentences,
  };
  voiceTimings.push(timing);
  if (voiceTimings.length > 50) voiceTimings.shift();
  console.info(
    `[voice-timing] reply→audio ${timing.totalMs}ms via ${provider}` +
    (timing.synthMs == null ? "" : ` (Polly first sentence ${timing.synthMs}ms)`) +
    ` — ${timing.chars} chars, ${sentences} sentence${sentences === 1 ? "" : "s"}`
  );
}

// Stops whatever Nova is saying (Polly audio or browser voice) without reporting.
function stopSpeech() {
  speechToken++;
  wordTimers.forEach(clearTimeout);
  wordTimers = [];
  if ("speechSynthesis" in window) window.speechSynthesis.cancel();
  currentUtterance = null;
  if (routedAudioEl) {
    routedAudioEl.onplaying = routedAudioEl.onended = routedAudioEl.onerror = null;
    routedAudioEl.pause();
  }
  if (currentAudioUrl) {
    URL.revokeObjectURL(currentAudioUrl);
    currentAudioUrl = null;
  }
  cancelClip?.();
  cancelClip = null;
}

export function interruptNovaSpeech(onSpeaking) {
  stopSpeech();
  currentNovaStreamingText = "";
  onSpeaking && onSpeaking(false);
}

// speak(): say `text` aloud. onStart/onEnd let the caller flip novaActive so
// the avatar reacts while she's talking; onWord(len) pulses the orb per word.
function speak(text, opts = {}) {
  stopSpeech();
  currentNovaStreamingText = ""; // each reply gets its own log line
  if (!text) {
    opts.onStart?.();
    opts.onEnd?.();
    return;
  }
  const token = speechToken;
  const startedAt = performance.now();

  if (NOVA_VOICE.provider !== "polly") {
    speakWithBrowserVoice(text, opts, token, startedAt);
    return;
  }
  speakWithPolly(text, opts, token, startedAt).catch((err) => {
    if (token !== speechToken) return; // interrupted or replaced while Polly was working
    console.error("[nova-voice] Polly failed — using the browser voice instead:", err);
    speakWithBrowserVoice(text, opts, token, startedAt);
  });
}

// Splits a reply into sentences, keeping each one's position in the full text.
// Only splits where the punctuation is followed by a space or the end, so "3.5"
// stays whole.
function splitSentences(text) {
  return [...text.matchAll(/\S[\s\S]*?(?:[.!?]+["')\]]*(?=\s|$)|$)/g)]
    .map((m) => ({ text: m[0].trim(), start: m.index, end: m.index + m[0].length }))
    .filter((s) => s.text);
}

// Speaks the reply one sentence at a time. Every sentence goes to Polly at once,
// so Nova starts talking as soon as the FIRST sentence's audio is back and the
// rest are usually ready by the time she reaches them.
// If the first sentence fails, this rejects and speak() uses the browser voice
// for the whole line. If a later one fails, the browser voice finishes the rest.
async function speakWithPolly(text, { onStart, onEnd, onWord } = {}, token, startedAt) {
  const sentences = splitSentences(text);
  const clips = sentences.map((s) => synthesizeSpeech(s.text));
  clips.forEach((clip) => clip.catch(() => {})); // failures are handled in the loop below

  let started = false;
  for (let i = 0; i < sentences.length; i++) {
    const sentence = sentences[i];
    let blob;
    try {
      blob = await clips[i];
    } catch (err) {
      if (!started) throw err;
      if (token !== speechToken) return;
      console.error("[nova-voice] Polly failed mid-reply — browser voice finishes the line:", err);
      speakWithBrowserVoice(text.slice(sentence.start), { onEnd, onWord }, token, null, {
        shownBefore: text.slice(0, sentence.start),
      });
      return;
    }
    if (token !== speechToken) return;

    const synthDoneAt = performance.now();
    const played = await playClip(blob, token, () => {
      if (!started) {
        started = true;
        logVoiceTiming("polly", startedAt, synthDoneAt, text, sentences.length);
        onStart && onStart();
      }
    }, (durationSec) => scheduleWords(text, sentence.start, sentence.end, durationSec, onWord, token));
    if (token !== speechToken) return;
    if (!played && !started) throw new Error("Polly audio could not be played");
  }

  if (token !== speechToken) return;
  syncNovaStreamingLog(text);
  currentNovaStreamingText = "";
  onEnd && onEnd();
}

// Plays one MP3 clip on Nova's routed speaker. Resolves true when it finishes,
// false if it couldn't start. An error after it started counts as finished, so
// the next sentence still plays. Interrupting (stopSpeech) resolves it too.
function playClip(blob, token, onPlaying, onDuration) {
  if (!routedAudioEl) routedAudioEl = new Audio();
  const audio = routedAudioEl;
  const audioUrl = URL.createObjectURL(blob);
  currentAudioUrl = audioUrl;

  return new Promise((resolve) => {
    let playing = false;
    const done = (ok) => {
      audio.onplaying = audio.onended = audio.onerror = null;
      wordTimers.forEach(clearTimeout);
      wordTimers = [];
      if (currentAudioUrl === audioUrl) currentAudioUrl = null;
      URL.revokeObjectURL(audioUrl);
      if (cancelClip === cancel) cancelClip = null;
      resolve(ok);
    };
    const cancel = () => done(playing);
    cancelClip = cancel;

    audio.onplaying = () => {
      if (playing || token !== speechToken) return;
      playing = true;
      onPlaying();
      onDuration(audio.duration);
    };
    audio.onended = () => done(true);
    audio.onerror = () => done(playing);
    audio.src = audioUrl;
    audio.play().catch(() => done(playing));
  });
}

// MP3 playback has no word events, so spread the sentence's words over the clip's
// length (weighted by word length) to drive the orb pulses and the streaming log.
// from/to mark the sentence inside the full reply, so the log line keeps growing.
function scheduleWords(text, from, to, durationSec, onWord, token) {
  const words = [...text.slice(from, to).matchAll(/\S+/g)];
  if (!words.length) return;
  const totalChars = words.reduce((sum, [w]) => sum + w.length + 1, 0);
  const durationMs = Number.isFinite(durationSec) && durationSec > 0
    ? durationSec * 1000
    : totalChars * 65; // rough speaking rate if the duration isn't known yet
  let charsBefore = 0;
  for (const match of words) {
    const at = (charsBefore / totalChars) * durationMs;
    const shownUpTo = from + match.index + match[0].length;
    const wordLength = match[0].replace(/[^\p{L}\p{N}]/gu, "").length;
    wordTimers.push(setTimeout(() => {
      if (token !== speechToken) return;
      syncNovaStreamingLog(text.slice(0, shownUpTo));
      if (wordLength > 0) onWord?.(wordLength);
    }, at));
    charsBefore += match[0].length + 1;
  }
}

// shownBefore: text Polly already spoke, when this finishes a reply Polly started.
// startedAt null skips the timing log (the line already started).
function speakWithBrowserVoice(text, { onStart, onEnd, onWord } = {}, token, startedAt, { shownBefore = "" } = {}) {
  if (!("speechSynthesis" in window)) {
    // No TTS available — still show the line and fire the callbacks so the visual state is sane.
    syncNovaStreamingLog(shownBefore + text);
    currentNovaStreamingText = "";
    onStart && onStart();
    onEnd && onEnd();
    return;
  }
  const utterance = new SpeechSynthesisUtterance(text);
  currentUtterance = utterance;
  if (novaVoice) utterance.voice = novaVoice;
  utterance.rate = 1.0;
  utterance.pitch = 1.05; // a touch brighter — Nova's voice
  utterance.onboundary = (event) => {
    if (currentUtterance !== utterance) return;
    syncNovaStreamingLog(shownBefore + text.slice(0, event.charIndex + (event.charLength || 0)));
    const boundaryText = event.charLength
      ? text.slice(event.charIndex, event.charIndex + event.charLength)
      : text.slice(event.charIndex).match(/^\S+/)?.[0] || "";
    const wordLength = boundaryText.replace(/[^\p{L}\p{N}]/gu, "").length;
    if (wordLength > 0) onWord?.(wordLength);
  };
  utterance.onstart = () => {
    if (startedAt != null) logVoiceTiming("webspeech", startedAt, null, text);
    onStart && onStart();
  };
  // A cancelled utterance still fires onend/onerror. Only the current one may report
  // "done" — otherwise cutting off a reply would mark Nova as not speaking mid-sentence
  // of the next one. (interruptNovaSpeech reports "done" itself.)
  const finish = () => {
    if (currentUtterance !== utterance || token !== speechToken) return;
    currentUtterance = null;
    syncNovaStreamingLog(shownBefore + text); // full line, even if the voice sent no boundary events
    currentNovaStreamingText = "";
    onEnd && onEnd();
  };
  utterance.onend = finish;
  utterance.onerror = finish; // never leave her "stuck speaking"
  window.speechSynthesis.speak(utterance);
}

// -----------------------------------------------------------------------------
// BEDROCK CLAUDE CALL
// -----------------------------------------------------------------------------
// Sends the running conversation to Claude on Bedrock via InvokeModel. The body
// is the standard Anthropic Messages shape MINUS the "model" field (Bedrock
// takes the model in modelId) and PLUS anthropic_version. The response `body` is
// a Uint8Array we decode and JSON.parse — same content[] shape as the public API.
// Exported so sceneTimer can call Claude for auto-shift generation.
// Pass customMessages to use a one-off message list; omit to use the live conversation.
export async function callClaude(customMessages, { onRetry, validateResponse } = {}) {
  if (isFallbackActive()) {
    throw new Error("Bedrock is disabled while scripted fallback is active");
  }
  const preSession = await fetchPreSessionData();
  const systemPrompt = buildSystemPrompt(preSession);

  const command = new InvokeModelCommand({
    modelId: NOVA_MODEL,
    contentType: "application/json",
    accept: "application/json",
    body: JSON.stringify({
      anthropic_version: ANTHROPIC_VERSION,
      max_tokens: MAX_TOKENS,
      system: systemPrompt,
      messages: customMessages ?? messages,
    }),
  });

  return retryOnceWithTimeout(async (signal) => {
    const response = await bedrock.send(command, { abortSignal: signal });
    const data = JSON.parse(new TextDecoder().decode(response.body));
    if (!Array.isArray(data.content)) {
      throw new Error("Bedrock response did not contain a content array");
    }
    const text = data.content
      .filter((block) => block.type === "text" && typeof block.text === "string")
      .map((block) => block.text)
      .join("");
    if (!text.trim()) throw new Error("Bedrock response did not contain text");
    validateResponse?.(text);
    return text;
  }, {
    timeoutMs: BEDROCK_TIMEOUT_MS,
    onRetry: async (error) => {
      console.warn(`[nova-chat] Bedrock attempt 1 failed; retrying once: ${error.message}`);
      await onRetry?.(error);
    },
  });
}

// Trims Nova's spoken reply to 3 sentences max and warns when the model drifts.
//
// The closing question is the part the room depends on — it's what hands the
// turn back to the visitor — so when a reply runs long we drop from the MIDDLE
// and keep it. Slicing the first 3 sentences off a 4-sentence reply would throw
// the question away and leave Nova trailing off into silence.
function enforceResponseStyle(response) {
  const sentences = response
    .split(/(?<=[.!?])\s+/)
    .map(s => s.trim())
    .filter(s => s.length > 0)

  let trimmed = response
  if (sentences.length > 3) {
    const last = sentences[sentences.length - 1]
    trimmed = last.endsWith('?')
      ? [...sentences.slice(0, 2), last].join(' ') // keep the opening + the question
      : sentences.slice(0, 3).join(' ')            // no question to save — plain trim
    console.warn('[nova-chat] Nova response exceeded 3 sentences — trimming:', response)
  }

  if (!trimmed.trim().endsWith('?')) {
    console.warn('[nova-chat] Nova response did not end with a question:', trimmed)
  }

  return trimmed
}

// =============================================================================
// sendToNova — public entry point for sending a visitor message
// =============================================================================
// Called by hold-to-talk (via transcript) and by the debug panel (via text input).
// force: true bypasses the bedrockEnabled gate — used only by the debug panel.
// Returns the spoken reply text, or null if gated/empty.
// =============================================================================
const COMPANY_NAMES = ['accenture', 'microsoft', 'google', 'amazon', 'ibm', 'apple', 'meta', 'salesforce'];

function firstMentionedCompany() {
  for (const message of messages) {
    if (message.role !== "user") continue;
    const company = COMPANY_NAMES.find((name) =>
      new RegExp(`\\b${name}\\b`, "i").test(message.content)
    );
    if (company) return company[0].toUpperCase() + company.slice(1);
  }
  return null;
}

function logFallback(reason, event) {
  console.warn(`[nova-fallback] ${new Date().toISOString()} ${event}; reason: ${reason}`);
}

export async function sendToNova(text, { force = false } = {}) {
  if (!bedrockEnabled && !force) return null;
  const trimmed = text?.trim();
  if (!trimmed) return null;

  const epoch = conversationEpoch;
  const turn = turnQueue.then(() => epoch === conversationEpoch ? runTurn(trimmed, epoch) : null);
  turnQueue = turn.catch(() => {});
  return turn;
}

async function runTurn(trimmed, epoch) {
  messages.push({ role: 'user', content: trimmed });

  try {
    let reply;
    let parsed;
    let fallbackReason = "";

    // Freshen the Polly connection while Claude writes the reply (see warmUpPolly).
    if (NOVA_VOICE.provider === "polly") warmUpPolly();

    if (isFallbackActive()) {
      fallbackReason = fallbackOverride ? "operator override" : sessionFallbackReason;
    } else {
      try {
        reply = await callClaude(undefined, {
          onRetry: () => {
            if (epoch !== conversationEpoch) return;
            speak(selectStallLine(), {
              onStart: () => _onSpeaking?.(true),
              onEnd: () => _onSpeaking?.(false),
            });
          },
          validateResponse: (responseText) => {
            parsed = extractStructuredResponse(responseText);
            if (!parsed.spoken) throw new Error("Bedrock response is missing a usable <reply> tag");
          },
        });
        if (isFallbackActive()) {
          fallbackReason = fallbackOverride ? "operator override" : sessionFallbackReason;
        }
      } catch (error) {
        if (epoch !== conversationEpoch) return null;
        sessionFallbackLatched = true;
        sessionFallbackReason = error.message || "Bedrock request failed after retry";
        fallbackReason = sessionFallbackReason;
        logFallback(fallbackReason, "automatic switch to scripted replies");
        updateFallbackStatus();
      }
    }

    if (fallbackReason) {
      const scripted = selectScriptedResponse(trimmed);
      reply = activeDreamScenePrompt && scripted.topic === "default"
        ? makeDreamContinuation(activeDreamScenePrompt)
        : scripted.response;
      parsed = extractStructuredResponse(reply);
      if (!parsed.spoken) throw new Error(`Scripted ${scripted.topic} response is missing <reply>`);
      if (!sessionState.entityLocked) {
        parsed.entity = firstMentionedCompany() || parsed.entity;
      }
      logFallback(fallbackReason, `scripted ${scripted.topic} response`);
    }

    if (epoch !== conversationEpoch) return null;
    const responseArrivedAt = performance.now();
    messages.push({ role: 'assistant', content: reply });

    const { spoken: rawSpoken, entity, scenePrompt, audioPrompt, scentPrompt, mode, notes, topic } = parsed;
    const spoken = enforceResponseStyle(rawSpoken);

    activeDreamScenePrompt = mode === "dream" && scenePrompt ? scenePrompt : null;
    const shouldUpdateEnvironment = mode === "dream"
      || (!sessionState.entityLocked && shouldApplyConversationSceneShift(
        entity,
        scenePrompt,
        sessionState.shiftCount,
        sessionState.maxShifts,
      ));
    if (shouldUpdateEnvironment && !(fallbackReason && sessionState.entityLocked)) {
      void onEnvironmentUpdate({ scenePrompt, audioPrompt, mode, responseArrivedAt });
      _onSceneShift?.(scenePrompt);
    }

    // Nova's colour tracks the CONVERSATION, so it is deliberately not gated on
    // an entity or a scene shift the way the environment is: Claude reports a
    // topic on every reply, and she should retint whenever the subject moves,
    // even when the scene is locked to a company. normaliseTopic() in the parser
    // already guarantees one of the four values main.js has a colour for.
    if (typeof window.setTopic === 'function') window.setTopic(topic);

    if (entity && shouldUpdateEnvironment && mode !== "dream") {
      const entityType = COMPANY_NAMES.some(n => entity.toLowerCase().includes(n)) ? 'company' : 'keyword';
      onEntityDetected(entity, entityType, scenePrompt, audioPrompt, scentPrompt);
      _onEntity?.({ entity, scenePrompt, audioPrompt, scentPrompt, notes });
    }

    speak(spoken, {
      onStart:  () => _onSpeaking?.(true),
      onEnd:    () => _onSpeaking?.(false),
      onWord:   (len) => _onWord?.(len),
    });

    return spoken;
  } catch (err) {
    if (epoch !== conversationEpoch) return null;
    console.error('[nova-chat] Could not produce a response:', err);
    throw err;
  }
}

// =============================================================================
// PUBLIC ENTRY POINT
// =============================================================================
// onEntity({ entity, scenePrompt, audioPrompt, scentPrompt, notes }) → called when Nova
//   detects a company/keyword; wires to scene, audio, and whiteboard handlers.
// onSpeaking(isSpeaking) → called true when Nova starts talking, false when done.
// =============================================================================
export function initNovaChat({ onEntity, onSpeaking, onWord }) {
  _onEntity = onEntity;
  _onSpeaking = onSpeaking;
  _onWord = onWord;
  buildDebugUI();
  // Set up speaker routing in the background (no-op without VITE_NOVA_SPEAKER).
  setupDedicatedSpeaker();
}

// --- The debug input panel ---------------------------------------------------
// Dev-only text input that bypasses the bedrockEnabled gate (force: true).
// Use window.enableBedrock() in the console if you want the gate respected.
function buildDebugUI() {
  const panel = document.createElement("div");
  panel.id = "nova-debug";
  panel.innerHTML = `
    <div id="nova-log" style="font:12px/1.4 monospace; color:#d9c7ff; max-height:160px;
         overflow:auto; margin-bottom:8px; white-space:pre-wrap;"></div>
    <div style="display:flex; align-items:center; gap:8px; margin-bottom:8px; color:#f5d8ff; font:12px sans-serif;">
      <span id="nova-fallback-status">Mode: LIVE (AUTO)</span>
      <button id="nova-fallback-on" style="padding:5px 8px; border:0; border-radius:5px;
        background:#6b3b91; color:#fff; cursor:pointer;">Fallback ON</button>
      <button id="nova-fallback-off" style="padding:5px 8px; border:0; border-radius:5px;
        background:#3a2d58; color:#fff; cursor:pointer;">Fallback OFF</button>
    </div>
    <div style="display:flex; gap:6px;">
      <input id="nova-input" type="text" placeholder="Say something to Nova… (debug)"
        style="flex:1; padding:8px; border-radius:6px; border:1px solid #6a4aa0;
        background:#160a28; color:#fff; font:13px sans-serif; outline:none;" />
      <button id="nova-send" style="padding:8px 14px; border:0; border-radius:6px;
        background:#a100ff; color:#fff; font:13px sans-serif; cursor:pointer;">Send</button>
      <button id="nova-interrupt" style="padding:8px 12px; border:0; border-radius:6px;
        background:#3a2d58; color:#f5d8ff; font:13px sans-serif; cursor:pointer;">Interrupt</button>
    </div>`;
  Object.assign(panel.style, {
    position: "fixed", left: "16px", bottom: "16px", width: "360px", zIndex: "1000",
    background: "rgba(10,0,22,0.82)", padding: "12px", borderRadius: "10px",
    border: "1px solid #4a2d7a", backdropFilter: "blur(6px)",
  });
  document.body.appendChild(panel);

  const input   = panel.querySelector("#nova-input");
  const sendBtn = panel.querySelector("#nova-send");
  const interruptBtn = panel.querySelector("#nova-interrupt");
  const log = panel.querySelector("#nova-log");
  fallbackStatusElement = panel.querySelector("#nova-fallback-status");
  const fallbackOnBtn = panel.querySelector("#nova-fallback-on");
  const fallbackOffBtn = panel.querySelector("#nova-fallback-off");
  updateFallbackStatus();

  const print = (who, text) => {
    if (!text) return;
    const lines = (log.textContent || "").split("\n").filter(Boolean);
    const line = `${who}: ${text}`;
    const lastNovaLineIndex = [...lines].map((entry, index) => [entry, index]).filter(([entry]) => entry.startsWith("Nova: ")).at(-1)?.[1];

    if (typeof lastNovaLineIndex === "number") {
      lines[lastNovaLineIndex] = line;
    } else {
      lines.push(line);
    }

    log.textContent = lines.join("\n");
    log.scrollTop = log.scrollHeight;
  };
  appendNovaLogMessage = print;

  if (!AWS_ACCESS_KEY_ID || !AWS_SECRET_ACCESS_KEY) {
    print("system", "⚠️  No AWS credentials in .env — run the refresh command and restart Vite.");
  }

  async function send() {
    const text = input.value.trim();
    if (!text) return;
    input.value = "";
    sendBtn.disabled = true;
    print("you", text);

    try {
      const spoken = await sendToNova(text, { force: true });
      if (!spoken) print("system", "(no spoken response returned)");
    } catch (err) {
      print("system", "Error: " + err.message);
      console.error(err);
    } finally {
      sendBtn.disabled = false;
      input.focus();
    }
  }

  sendBtn.addEventListener("click", send);
  interruptBtn.addEventListener("click", () => {
    interruptNovaSpeech(_onSpeaking);
    print("system", "⏹ Nova interrupted.");
    input.focus();
  });
  fallbackOnBtn.addEventListener("click", () => setFallbackOverride(true));
  fallbackOffBtn.addEventListener("click", () => setFallbackOverride(false));
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") send();
  });
}

function handleEndOfSession() {
  // Reset the session state when the session ends.
  resetSession();
  console.log("Session state has been reset.");
}

export { handleEndOfSession };