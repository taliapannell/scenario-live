// ringOrb.js: "ring" look for the Nova orb (the reference-loop video orb).
// Three exclusive states with smoothed weights that sum to 1 (weights come from orb.js):
//   Idle           = halo breathes 70-130% over 4.5 s, orb +/-1%, interior liquid drifts sideways
//   Voice-reactive = halo swells with the voice, rim dims up to 10%, orb grows up to 4%,
//                    interior drift wider and up to 2.2x faster (uSpeak x uLow)
//   Thinking       = the reference loop plays; no breath, voice or slide effects (uThink)
// The main light sits in a wedge that drifts less than the liquid (LIGHT_FLOOR).
// Leaving Thinking, the loop plays on to the held frame; isSettling() is true until it parks.

import ringVert from './shader/ring.vert?raw';
import ringFrag from './shader/ring.frag?raw';

// ---- Tuning (everything you will want to touch lives here) ----
const VIDEO_URL = '/nova_orb_loop_415.mp4'; // served from public/ (file name kept; the clip is now 404 frames)
const FRAME_W = 1800, FRAME_H = 1440;       // pixels, from ffprobe
const ORB_CX = 898.5, ORB_CY = 717.8, ORB_R = 506.6;
const ORB_WORLD_R = 0.826;
const PLANE_HALF_R = 1.6;  // plane half-size in orb radii
const BLACK_IN    = 0.006;
const MASK_START  = 1.18;
const MASK_END    = 1.32;
const BRIGHT      = 1.0;

// Haze zone (the dot-grid haze is baked into the footage). GUESS: adjust if the breath touches the rim.
const HAZE_FROM   = 1.06;  // orb radii: haze gain starts blending in
const HAZE_TO     = 1.16;  // orb radii: haze gain fully on

// Idle
const IDLE_PERIOD   = 4.5;   // seconds per breath
const HAZE_IDLE_MIN = 0.70;  // haze at exhale
const HAZE_IDLE_MAX = 1.30;  // haze at inhale
const IDLE_SCALE    = 0.01;  // orb +/-1% with the breath

// Voice-reactive (storyboard panel B)
const RIM_SPEAK   = 0.04;    // orb growth at full voice (storyboard +4%; handoff suggested 1-2%)
const HAZE_SPEAK  = 0.50;    // haze +50% at full voice
const GAIN_DIM    = 0.10;    // rim/band dims 10% at full voice
const HALO_REST   = 0.10;    // purple glow at rest
const HALO_SPEAK  = 0.50;    // purple glow at full voice

// Interior slide (liquid/bubbles drift sideways; hairline, strip and halo stay put)
const SLIDE_IN        = 0.88;  // orb radii: full slide inside this (reaches the pockets in the band)
const SLIDE_OUT       = 0.97;  // orb radii: no slide past this (hairline at 1.0 stays still)
const SLIDE_IDLE_DEG  = 8.0;   // peak drift at idle (tune on the Looking Glass; 2.6 was the original plan)
const SLIDE_SPEAK_DEG = 12.0;  // peak drift at full voice
const SLIDE_SPEED_MAX = 2.2;   // drift speed multiplier at full voice
const SLIDE_P1 = 14, SLIDE_P2 = 19; // seconds: two slow waves so it never looks like a plain back-and-forth

// Light wedge (the main light drifts less). Angles in degrees, counter-clockwise from 3 o'clock.
const LIGHT_DEG   = 40;   // centre of the big streak (upper right)
const LIGHT_HALF  = 45;   // half-width of the reduced wedge
const LIGHT_SOFT  = 25;   // soft edge back to full slide
const LIGHT_FLOOR = 0.4;  // 0 = light frozen, 1 = light drifts like the liquid
const SPIN_DEG_PER_S  = 18;   // slow spin while speaking, counter-clockwise (thinking loop's light is about 104)
const SPIN_HOME_LAMBDA = 1.5; // 1/s: how fast the spin eases to a whole turn after speaking

const HOLD_S      = 5.0;     // the held frame used for Idle / Voice
const HOLD_WINDOW = 0.25;    // s: how late after HOLD_S we still catch the stop when leaving Thinking
const RATE_LAMBDA = 4.0;     // 1/s: how fast the loop eases to a stop when Thinking ends (and back to speed when it starts)
const RATE_MIN    = 0.1;     // slowest playback rate before the loop pauses
const SPEAK_RATE  = 0.2;     // loop playback speed while speaking (1 = thinking speed)

// Listening (push-to-talk held): the idle breath, deeper and brighter, no voice pulse
const HAZE_LISTEN_MIN  = 0.90;  // haze at exhale (idle 0.70)
const HAZE_LISTEN_MAX  = 1.70;  // haze at inhale (idle 1.30)
const HALO_LISTEN      = 0.22;  // purple glow base (idle 0.10; full voice peaks near 0.6)
const LISTEN_SCALE     = 0.025; // orb +/-2.5% with the breath (idle +/-1%)
const LISTEN_LEVEL     = 0.5;   // glow depth, like half a voice level
const LISTEN_SLIDE_DEG = 10.0;  // peak interior drift (idle 8, voice 12)
const LISTEN_SPEED     = 1.4;   // drift speed multiplier (voice max 2.2)
const clamp01 = (x) => Math.min(1, Math.max(0, x));
const DEG = Math.PI / 180;

export function createRingOrb({ THREE, scene, uniforms, onFail }) {
  if (!uniforms) console.warn('[ringOrb] orb.js did not pass `uniforms`; states will read as 0. Check the createRingOrb({ THREE, scene, uniforms, ... }) line in orb.js');
  const shared = (name) => (uniforms && uniforms[name] ? uniforms[name].value : 0);

  const video = document.createElement('video');
  video.src = VIDEO_URL;
  video.muted = true;
  video.loop = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.crossOrigin = 'anonymous';

  const tex = new THREE.VideoTexture(video);
  tex.colorSpace = THREE.NoColorSpace;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;

  const u = {
    uMap:        { value: tex },
    uSizePx:     { value: new THREE.Vector2(FRAME_W, FRAME_H) },
    uCenterPx:   { value: new THREE.Vector2(ORB_CX, ORB_CY) },
    uOrbPx:      { value: ORB_R },
    uPlaneR:     { value: PLANE_HALF_R * 2 },
    uBlackIn:    { value: BLACK_IN },
    uMaskStart:  { value: MASK_START },
    uMaskEnd:    { value: MASK_END },
    uBright:     { value: BRIGHT },
    uScale:      { value: 1 },
    uHalo:       { value: HALO_REST },
    uLevel:      { value: 0 },
    uGain:       { value: 1 },
    uHazeGain:   { value: 1 },
    uHazeFrom:   { value: HAZE_FROM },
    uHazeTo:     { value: HAZE_TO },
    uSlide:      { value: 0 },
    uSlideIn:    { value: SLIDE_IN },
    uSlideOut:   { value: SLIDE_OUT },
    uLightAng:   { value: LIGHT_DEG * DEG },
    uLightHalf:  { value: LIGHT_HALF * DEG },
    uLightSoft:  { value: LIGHT_SOFT * DEG },
    uLightFloor: { value: LIGHT_FLOOR },
    uDebug:      { value: 0 },
    uSpin:       { value: 0 },
    uSpinIn:     { value: 0.95 },
    uSpinOut:    { value: 0.985 },
    uHaloColor:  { value: new THREE.Vector3(0.356, 0, 1) },
  };

  const size = PLANE_HALF_R * 2 * ORB_WORLD_R;
  const mesh = new THREE.Mesh(
    new THREE.PlaneGeometry(size, size),
    new THREE.ShaderMaterial({
      uniforms: u,
      vertexShader: ringVert,
      fragmentShader: ringFrag,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      depthTest: false,
      side: THREE.FrontSide,
    })
  );
  mesh.visible = false;
  scene.add(mesh);


  // A parked (paused) video does not always refresh its texture, so push a few refreshes after every seek.
  let refreshFrames = 0;
  video.addEventListener('seeked',     () => { refreshFrames = 12; });
  video.addEventListener('loadeddata', () => { refreshFrames = 12; });

  let wanted = false;    // ring look is the active look
  let thinking = false;  // Thinking requested
  let stopping = false;  // Thinking ended: play on to HOLD_S, then pause
  let rate = 1;          // current loop playback speed (eased)

  // Slide phases are ACCUMULATED (phase += speed * dt), so speed changes never make the drift jump
  let p1 = 0, p2 = 1.7, lastT = null;
  let spinAngle = 0;

  mesh.onBeforeRender = () => {
    const t     = shared('uTime');
    const think = clamp01(shared('uThink'));
    const speak = clamp01(shared('uSpeak'));
    const low   = clamp01(shared('uLow'));
      const listen = clamp01(shared('uListen'));
    const idle  = Math.max(0, 1 - speak - think - listen);

    const dt = lastT === null ? 0 : Math.min(Math.max(t - lastT, 0), 0.1);
    lastT = t;

    // Idle breath clock (0 = exhale, 1 = inhale)
    const b = 0.5 - 0.5 * Math.cos(((t % IDLE_PERIOD) / IDLE_PERIOD) * Math.PI * 2);
    const hazeIdle = HAZE_IDLE_MIN + (HAZE_IDLE_MAX - HAZE_IDLE_MIN) * b;

    // Each uniform = idle value * idle weight + voice value * speak weight + thinking value * think weight
    u.uHazeGain.value = idle * hazeIdle
                      + speak * (1 + HAZE_SPEAK * low)
                      + think * 1;
    u.uScale.value    = idle * (1 + IDLE_SCALE * (2 * b - 1))
                      + speak * (1 + RIM_SPEAK * low)
                      + think * 1;
    u.uHalo.value     = idle * HALO_REST * hazeIdle
                      + speak * (HALO_REST + HALO_SPEAK * (0.3 + 0.7 * low))
                      + think * HALO_REST;
    u.uGain.value     = idle * 1
                      + speak * (1 - GAIN_DIM * low)
                      + think * 1;
    u.uLevel.value    = speak * low;

    // Listening: same breath clock b, so entering or leaving never jumps
      const hazeListen = HAZE_LISTEN_MIN + (HAZE_LISTEN_MAX - HAZE_LISTEN_MIN) * b;
      u.uHazeGain.value += listen * hazeListen;
      u.uScale.value    += listen * (1 + LISTEN_SCALE * (2 * b - 1));
      u.uHalo.value     += listen * HALO_LISTEN * hazeListen;
      u.uGain.value     += listen;
      u.uLevel.value    += listen * LISTEN_LEVEL;
      // Interior slide: two slow waves, faster and wider with the voice, none in Thinking
    const speedMul = 1 + (SLIDE_SPEED_MAX - 1) * speak * low + (LISTEN_SPEED - 1) * listen;
    p1 = (p1 + dt * speedMul * (2 * Math.PI / SLIDE_P1)) % (2 * Math.PI * 1000);
    p2 = (p2 + dt * speedMul * (2 * Math.PI / SLIDE_P2)) % (2 * Math.PI * 1000);
    const ampDeg = idle * SLIDE_IDLE_DEG
                 + speak * (SLIDE_IDLE_DEG + (SLIDE_SPEAK_DEG - SLIDE_IDLE_DEG) * low);
    const wave = 0.6 * Math.sin(p1) + 0.4 * Math.sin(p2); // peak is at most 1
    u.uSlide.value = (ampDeg + listen * LISTEN_SLIDE_DEG) * wave * DEG;
    // Rigid spin while speaking; when speaking fades, ease to the nearest whole turn so the light returns home
    spinAngle += SPIN_DEG_PER_S * DEG * speak * dt;
    const spinHome = Math.round(spinAngle / (2 * Math.PI)) * 2 * Math.PI;
    spinAngle += (spinHome - spinAngle) * (1 - Math.exp(-SPIN_HOME_LAMBDA * (1 - speak) * dt));
    spinAngle %= 2 * Math.PI * 100;
    u.uSpin.value = spinAngle;

    // Loop speed eases toward full speed while Thinking and toward a stop when it ends (no waiting for a held frame)
    if (!video.paused) {
      const target = thinking ? 1 : (speak > 0.05 ? SPEAK_RATE : 0);
      rate += (target - rate) * (1 - Math.exp(-RATE_LAMBDA * dt));
      const r = Math.max(RATE_MIN, rate);
      if (Math.abs(video.playbackRate - r) > 0.01) video.playbackRate = r;
      if (target === 0 && rate < RATE_MIN * 1.2) {
        video.pause();
        refreshFrames = 12;
        console.log('[ringOrb] thinking off, stopped at', video.currentTime.toFixed(2), 's');
      }
    }

    if (wanted && !thinking && speak > 0.05 && video.paused) {
      rate = RATE_MIN; video.playbackRate = RATE_MIN;
      video.play().catch(err => console.warn('[ringOrb] play blocked:', err));
    }
    if (refreshFrames > 0 && video.readyState >= 2) { tex.needsUpdate = true; refreshFrames--; }
  };

  function park() {
    video.pause();
    stopping = false;
    const go = () => {
      video.currentTime = HOLD_S;
      console.log('[ringOrb] parked at', HOLD_S, 's | readyState', video.readyState, '| size', video.videoWidth + 'x' + video.videoHeight);
    };
    if (video.readyState >= 1) go();
    else video.addEventListener('loadedmetadata', go, { once: true });
  }

  function play() {
    stopping = false;
    if (video.paused) { rate = RATE_MIN; video.playbackRate = RATE_MIN; }
    video.play().catch(err => console.warn('[ringOrb] play blocked:', err));
  }

  video.addEventListener('error', () => {
    const e = video.error;
    console.warn('[ringOrb] could not load', VIDEO_URL, '| code', e && e.code, e && e.message, '| falling back to glass look');
    if (wanted && onFail) onFail();
  });

  return {
    mesh,
    video,
    uniforms: u,
    setVisible(on) {
      wanted = !!on;
      mesh.visible = wanted;
      if (!wanted) { stopping = false; video.pause(); return; }
      if (thinking) play(); else park();
    },
    setThinking(on) {
      thinking = !!on;
      console.log('[ringOrb] thinking', thinking ? 'on' : 'off');
      if (!wanted) return;
      if (thinking) play();
    },
    // True while Thinking has ended but the loop is still playing on to the held frame
    isSettling() { return stopping; },
    park,
    seek(seconds) { video.currentTime = seconds; },
  };
}