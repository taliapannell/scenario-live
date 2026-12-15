// novaOrb.js: the Nova ring orb as a module for the Nova display app (SL-13).
// Adds the orb to an existing three.js scene and updates itself every frame
// (it hooks the orb mesh's onBeforeRender), so main.js needs no per-frame call.
//
//   const orb = createNovaOrb({ THREE, scene, onFail });
//   orb.setListening(bool)  push-to-talk held
//   orb.setThinking(bool)   waiting on Nova's reply (clears listening and speaking)
//   orb.setSpeaking(bool)   Nova is talking
//   orb.setWord(len)        optional: one call per spoken word (len = characters). While speaking, the
//                           pulse follows the words. If it is never called, the synthetic pulse is used.
import { createRingOrb } from './ringOrb.js';

// ---- Placement (main.js camera: z 6.2, fov 50; the standalone page used z 3.2, fov 40) ----
const ORB_SCALE = 2.48; // keeps the orb about 71% of the viewport height, as in the approved look
const ORB_Y = 0.5;      // the main.js camera looks at y = 0.5

// ---- Synthetic speaking pulse (rates in radians per second) ----
const VOICE_SYL_RATE = 7.0; // fast syllable-like pulse
const VOICE_ENV_RATE = 1.7; // slow phrase envelope
const VOICE_LOW_BASE = 0.2; // low-band level between syllables
const VOICE_LOW_GAIN = 0.5; // how far the low band rises on a syllable
const STATE_LAMBDA = 2.5;   // state smoothing (exponential damping: no bounce)

// ---- Word-driven speaking pulse (fed by the voice's word events) ----
const WORD_DECAY      = 2.0; // 1/s: how fast a word's kick fades (lower = smoother swell)
const WORD_LOW_BASE   = 0.25; // low-band level in a pause
const WORD_LOW_GAIN   = 0.35; // how far the low band rises on a word
const WORD_FALLBACK_S = 1.0; // s: no word event this long after speech starts, use the synthetic pulse

const damp = (cur, target, lambda, dt) => cur + (target - cur) * (1 - Math.exp(-lambda * dt));

function syntheticVoice(ts) {
  const syl = Math.max(0, Math.sin(ts * VOICE_SYL_RATE)) * (0.6 + 0.4 * Math.sin(ts * VOICE_ENV_RATE));
  return { low: VOICE_LOW_BASE + VOICE_LOW_GAIN * syl, high: syl };
}

export function createNovaOrb({ THREE, scene, onFail }) {
  const uniforms = {
    uTime:   { value: 0 },
    uSpeak:  { value: 0 },
    uThink:  { value: 0 },
    uListen: { value: 0 },
    uLow:    { value: 0 },
    uHigh:   { value: 0 },
  };

  const ring = createRingOrb({ THREE, scene, uniforms, onFail });
  ring.mesh.scale.setScalar(ORB_SCALE);
  ring.mesh.position.set(0, ORB_Y, 0);
  ring.setVisible(true);

  const state = { speaking: false, listening: false, thinking: false };
  let speak = 0, think = 0, listen = 0, low = 0, high = 0;
  let targetLow = 0, targetHigh = 0;
  let lastT = null, synthOn = false, synthT0 = 0;
  let wordApi = false, wordSeen = false, lastWordT = -1e9, wordKick = 0;

  // Pulse from word events: each word kicks the level up, then it fades, so pauses read as rest
  function wordVoice(t) {
    const env = wordKick * Math.exp(-WORD_DECAY * Math.max(0, t - lastWordT));
    return { low: WORD_LOW_BASE + WORD_LOW_GAIN * env, high: env };
  }

  function update() {
    const t = performance.now() / 1000;
    if (lastT === null) lastT = t;
    const dt = Math.min(t - lastT, 0.05);
    lastT = t;

    // Thinking (or the loop still settling to its held frame) wins over voice
    const thinkingNow = state.thinking || ring.isSettling();

    // Speaking pulse: runs while speaking; waits out Thinking so each utterance opens from rest
    if (state.speaking && !thinkingNow) {
      if (!synthOn) { synthOn = true; synthT0 = t; }
      const useWords = wordApi && (wordSeen || (t - synthT0) < WORD_FALLBACK_S);
      const v = useWords ? wordVoice(t) : syntheticVoice(t - synthT0);
      targetLow = v.low; targetHigh = v.high;
    } else if (synthOn) {
      synthOn = false;
      targetLow = 0; targetHigh = 0; // let the levels release instead of freezing
    }

    think  = damp(think,  thinkingNow ? 1 : 0, STATE_LAMBDA, dt);
    speak  = damp(speak,  (!thinkingNow && state.speaking) ? 1 : 0, STATE_LAMBDA, dt);
    listen = damp(listen, (!thinkingNow && state.listening && !state.speaking) ? 1 : 0, STATE_LAMBDA, dt);
    low    = damp(low,  targetLow,  targetLow  > low  ? 8 : 4, dt);
    high   = damp(high, targetHigh, targetHigh > high ? 18 : 6, dt);

    uniforms.uTime.value   = t;
    uniforms.uSpeak.value  = speak;
    uniforms.uThink.value  = think;
    uniforms.uListen.value = listen;
    uniforms.uLow.value    = low;
    uniforms.uHigh.value   = high;
  }

  // Update the shared uniforms right before the ring mesh draws, then run its own update
  const ringBefore = ring.mesh.onBeforeRender;
  ring.mesh.onBeforeRender = function (...args) { update(); ringBefore.apply(this, args); };

  return {
    setListening(on) { state.listening = !!on; },
    setSpeaking(on) {
      on = !!on;
      if (on && !state.speaking) { wordSeen = false; wordKick = 0; lastWordT = -1e9; } // new utterance
      state.speaking = on;
    },
    setWord(len) {
      wordApi = true;
      wordSeen = true;
      const n = Number.isFinite(len) && len > 0 ? len : 5; // some voices give no word length
      wordKick = 0.8 + 0.2 * Math.min(1, Math.max(0, (n - 2) / 8));
      lastWordT = performance.now() / 1000;
    },
    setThinking(on) {
      on = !!on;
      if (on === state.thinking) return; // calling park() again on an idle loop would re-seek the video
      state.thinking = on;
      if (on) { state.speaking = false; state.listening = false; targetLow = 0; targetHigh = 0; }
      ring.setThinking(on);
    },
    ring,
  };
}