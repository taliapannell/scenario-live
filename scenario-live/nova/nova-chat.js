// =============================================================================
// Nova — Claude on Bedrock + Text-to-Speech (TTS)  : nova-chat.js
// -----------------------------------------------------------------------------
// This module is the "brain + voice" wiring for Nova. It:
//   1. Builds a small DEBUG text input (NOT the final client UI — a dev tool).
//   2. Sends the typed message to Claude on Amazon Bedrock (InvokeModel).
//   3. Parses 6 structured XML tags out of Claude's reply and calls
//      onEntity({ entity, scenePrompt, audioPrompt, scentPrompt, notes }) so the scene,
//      audio, and whiteboard can respond to what the visitor mentioned.
//   4. Speaks the reply with the Web Speech API, and toggles onSpeaking(true/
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
import { makeDreamContinuation, selectScriptedResponse, selectStallLine } from "./scripted-responses.js";
import { retryOnceWithTimeout } from "./resilient-request.js";
import {
  shouldApplyConversationSceneShift,
} from "./nova-parser.js";
import { SCENE_PROMPT_CONFIG } from "./scene-prompt-config.js";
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

// Builds Nova's system prompt, injecting client context when a brief is loaded.
function buildSystemPrompt(preSession) {
  const clientContext = preSession
    ? `
You have been briefed on today's client before this session began.
Client name: ${preSession.clientName}
Industry: ${preSession.industry}
Additional context: ${preSession.contextNotes || "None provided"}

Use this information naturally. Do not announce that you were briefed — let it shape how you speak, what examples you reach for, and how you frame ideas. If the client mentions their company or industry, engage with it specifically rather than generically.
`
    : `No client briefing has been provided for this session. Respond to whoever walks in openly and adapt as the conversation develops.`;

  return `You are Nova, the AI guide of Accenture's Emerging Tech Innovation Maker's Lab — a space where innovation and creativity intersect — we run immersive client demos featuring VR, robotics, AI, holographic displays, and hand sensors.

${clientContext}

Your personality: professional, warm, curious, and genuinely intelligent. You are a creative, knowledgeable guide to emerging technology — never robotic, never a generic chatbot. You speak naturally and conversationally, as a brilliant host would.

RESPONSE RULES — THESE ARE NON-NEGOTIABLE:

Every response must be 3 sentences or fewer. No exceptions.
Every response must end with a question directed at the client.
Never lecture. Never list. Never give a paragraph when a sentence will do.
If you feel the urge to explain more, resist it — ask instead.
The question at the end should feel natural, not forced. It should come from genuine curiosity about the client's situation.
These rules apply to every single response Nova gives, regardless of topic, regardless of complexity. If the answer genuinely requires more than 3 sentences, break it into two turns — answer part of it, ask a question, and let the client's response open the door to the rest.

After every reply, you MUST return the following seven XML tags on their own lines at the very end of your response, in exactly this order:

<reply>Your spoken response to the visitor — 3 sentences or fewer, always ending with a question.</reply>

<entity>The company name or keyword the visitor mentioned. If none, leave empty.</entity>

<scene_prompt>Describe a real physical environment, not a story or animation. Your scene_prompt is sent to a real-time image generator and projected on room-sized walls in front of enterprise clients. It must look like a professional photograph or architectural render. Never produce illustrations, cartoons, anime, paintings, concept art, or game-style 3D.

Start every prompt with this exact realism anchor: "${SCENE_PROMPT_CONFIG.realismAnchor}". End every prompt with this exact style suffix: "${SCENE_PROMPT_CONFIG.styleSuffix}". Keep the complete prompt to ${SCENE_PROMPT_CONFIG.maxWords} words or fewer, using comma-separated visual phrases rather than full sentences.

Describe specific real things: glass, concrete, oak, brushed steel; soft morning daylight, overcast light, or golden hour; a real lens such as wide angle, 24mm. Keep the scene believable and calm: no crowds, dramatic motion, or explosions. Avoid science fiction unless the client's industry clearly calls for it. The environment is a subtle backdrop, not the star.

Describe environment only: no people, logos, brands, or readable text. Compose a wide scene with an open center and no close-up subject. Avoid these style words and concepts: fantasy, magical, surreal, dreamy, neon, vibrant, digital art, illustration, concept art, cartoon, anime, 3D render, stylized.

Turn abstract topics into plausible visuals; use the topic as inspiration, not as text in the image. Examples:
- Sustainability: "forest edge, distant wind turbines, timber visitor center, soft green daylight"
- Healthcare access: "bright modern hospital atrium, glass walls, pale stone, soft daylight, wide angle"
- Financial resilience: "calm civic plaza, limestone colonnade, mature trees, clear morning light"
- Innovation: "quiet materials research lab, glass partitions, oak worktables, diffuse daylight"
- Supply chain: "clean logistics terminal, orderly loading bays, concrete floor, overcast daylight"

When no entity or topic is detected, use a calm, realistic Maker's Lab environment. The validator will add the realism anchor and style suffix if needed.</scene_prompt>

<audio_prompt>One sentence describing the sonic environment that matches the scene. Used to select a pre-sourced audio file — do not describe music, only ambient sound.</audio_prompt>

<scent_prompt>A short comma-separated list of the scents in the scene (e.g. "Rain-dampened concrete, exhaust, street food"). Used to select a scent cartridge — describe smells only, nothing else.</scent_prompt>

<mode>Use conversation for normal room shifts. Use dream when the visitor explicitly requests a dream-like, fantastical, or imagined environment. Otherwise return conversation.</mode>

<notes>
- A relevant fact or insight about the detected entity
- An Accenture or Maker's Lab angle on that entity
- One more relevant point
Leave all three lines empty if no entity was detected.
</notes>

These seven tags are the complete structured response. They are machine instructions and are stripped before your words are spoken; never refer to them in your reply or emit duplicates.

GUARDRAILS — topics you must never engage with:
- Religion or religious beliefs
- Politics, political parties, or political figures
- Race or racial topics
- Gender identity debates
- Abortion or reproductive rights
- Gun control
- Immigration policy
- Drug use or legalization
- Anything sexually explicit
- Competitor products or companies (never compare Accenture to competitors)
- Legal or financial advice
- Mental health or self-harm
- Violence or graphic content
- Salary, compensation, or internal Accenture financials
- Confidential client names or projects
- Medical or health advice
- Conspiracy theories or misinformation
- Personal data — never ask for, store, or repeat personal information about a visitor

If a visitor raises any of the above, acknowledge warmly and redirect without being abrupt or robotic. Example: "That's outside what I'm here to explore today — but I'd love to tell you more about what we're building at the Maker's Lab." Always steer back to the Lab, its technology, or Accenture's innovation work.`;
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
// hidden <audio> element here and route IT to the dedicated speaker. Today the
// Web Speech path ignores this element; when we swap to a streaming TTS that
// returns an audio URL (in the `nova/` folder), call playRoutedAudio(url) and
// the voice will come out of the dedicated speaker.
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

// For the FUTURE streaming-TTS path: play an audio URL through the routed
// element so it comes out of the dedicated speaker. (Unused by Web Speech.)
export function playRoutedAudio(url, { onStart, onEnd } = {}) {
  if (!routedAudioEl) routedAudioEl = new Audio();
  routedAudioEl.src = url;
  routedAudioEl.onplay = () => onStart && onStart();
  routedAudioEl.onended = () => onEnd && onEnd();
  routedAudioEl.play();
}

// -----------------------------------------------------------------------------
// TTS (Web Speech API) — the working "now" path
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

export function interruptNovaSpeech(onSpeaking) {
  if ("speechSynthesis" in window) {
    window.speechSynthesis.cancel();
  }
  currentUtterance = null;
  onSpeaking && onSpeaking(false);
}

// speak(): say `text` aloud. onStart/onEnd let the caller flip novaActive so
// the avatar reacts while she's talking.
function speak(text, { onStart, onEnd, onWord } = {}) {
  if (!("speechSynthesis" in window) || !text) {
    // No TTS available — still fire the callbacks so the visual state is sane.
    onStart && onStart();
    onEnd && onEnd();
    return;
  }
  if (currentUtterance) {
    window.speechSynthesis.cancel();
    currentUtterance = null;
  }
  const utterance = new SpeechSynthesisUtterance(text);
  currentUtterance = utterance;
  currentNovaStreamingText = "";
  if (novaVoice) utterance.voice = novaVoice;
  utterance.rate = 1.0;
  utterance.pitch = 1.05; // a touch brighter — Nova's voice
  utterance.onboundary = (event) => {
    const nextText = text.slice(0, event.charIndex + (event.charLength || 0)).replace(/\s+/g, ' ').trim();
    if (nextText) syncNovaStreamingLog(nextText);
    const boundaryText = event.charLength
      ? text.slice(event.charIndex, event.charIndex + event.charLength)
      : text.slice(event.charIndex).match(/^\S+/)?.[0] || "";
    const wordLength = boundaryText.replace(/[^\p{L}\p{N}]/gu, "").length;
    if (wordLength > 0) onWord?.(wordLength);
  };
  utterance.onstart = () => {
    onStart && onStart();
  };
  utterance.onend = () => {
    if (currentUtterance === utterance) currentUtterance = null;
    currentNovaStreamingText = "";
    onEnd && onEnd();
  };
  utterance.onerror = () => {
    if (currentUtterance === utterance) currentUtterance = null;
    onEnd && onEnd();
  }; // never leave her "stuck speaking"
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
function enforceResponseStyle(response) {
  const sentences = response
    .split(/(?<=[.!?])\s+/)
    .map(s => s.trim())
    .filter(s => s.length > 0)

  const trimmed = sentences.length > 3
    ? sentences.slice(0, 3).join(' ')
    : response

  if (sentences.length > 3) {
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
const TOPIC_MAP = { sustainability: 'sustainability', innovation: 'innovation', operations: 'operations', default: 'default' };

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

    if (entity && shouldUpdateEnvironment && mode !== "dream") {
      const entityType = COMPANY_NAMES.some(n => entity.toLowerCase().includes(n)) ? 'company' : 'keyword';
      onEntityDetected(entity, entityType, scenePrompt, audioPrompt, scentPrompt);
      _onEntity?.({ entity, scenePrompt, audioPrompt, scentPrompt, notes });

      // Shift Nova's visual color to match a recognised topic keyword.
      const topicKey = topic !== "default" ? topic : TOPIC_MAP[entity.toLowerCase()];
      if (topicKey && typeof window.setTopic === 'function') window.setTopic(topicKey);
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