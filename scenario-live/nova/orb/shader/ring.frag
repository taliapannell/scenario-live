// Ring look (reference-loop video orb): reference frame + black crush + circular mask + scale
// + purple glow + rim gain + haze gain + interior slide (pockets drift sideways; hairline/halo stay put)
// + light wedge (the main light drifts less than the liquid; uLightFloor sets how much it keeps).
// Raw in, raw out: no colour-space conversion anywhere in this look.
uniform sampler2D uMap;
uniform vec2  uSizePx;     // video size in pixels
uniform vec2  uCenterPx;   // orb centre in video pixels (y down)
uniform float uOrbPx;      // orb radius in video pixels
uniform float uPlaneR;     // plane width in orb radii
uniform float uBlackIn;    // black crush (raw video values)
uniform float uMaskStart;  // mask fade start, in orb radii
uniform float uMaskEnd;    // mask fade end, in orb radii
uniform float uBright;
uniform float uScale;      // whole-orb scale (idle breath + voice)
uniform float uHalo;       // purple glow strength
uniform float uLevel;      // voice level 0..1 (makes the glow deeper)
uniform float uGain;       // rim/band/interior gain (dims with the voice)
uniform float uHazeGain;   // gain of the baked dot-grid haze outside the rim
uniform float uHazeFrom;   // haze zone start, in orb radii
uniform float uHazeTo;     // haze zone fully on, in orb radii
uniform float uSlide;      // interior slide angle, radians (0 in Thinking)
uniform float uSlideIn;    // full slide inside this radius (orb radii)
uniform float uSlideOut;   // no slide past this radius (orb radii)
uniform float uLightAng;   // light direction, radians, counter-clockwise from 3 o'clock
uniform float uLightHalf;  // half-width of the reduced wedge, radians
uniform float uLightSoft;  // soft edge of the wedge, radians
uniform float uLightFloor; // share of the drift the light keeps: 0 = frozen, 1 = same as the liquid
uniform float uDebug;      // dev only: 1 = tint the sliding zone green
uniform float uSpin;       // rigid spin angle of the band and light, radians (counter-clockwise)
uniform float uSpinIn;     // full spin inside this radius (orb radii)
uniform float uSpinOut;    // no spin past this radius (orb radii; the hairline stays put)
uniform vec3  uHaloColor;  // raw sRGB glow colour

varying vec2 vUv;

const float PI = 3.14159265;

void main() {
  // Position on the plane, in orb radii (centre of the orb = 0,0, y up)
  vec2  rv  = (vUv - 0.5) * uPlaneR;
  // Scaling the orb = sampling the video at a shrunk position. q is the radius in the orb's own units.
  vec2  src = rv / uScale;
  float q   = length(src);

  // Slide weight by radius: full inside uSlideIn, zero by uSlideOut
  float sw = 1.0 - smoothstep(uSlideIn, uSlideOut, q);

  // Light wedge: reduced slide near the light's direction (down to uLightFloor), soft edge back to full
  float ang = atan(src.y, src.x);
  float d   = abs(mod(ang - uLightAng + PI, 2.0 * PI) - PI);   // angular distance to the light, 0..PI
  sw *= mix(uLightFloor, 1.0, smoothstep(uLightHalf, uLightHalf + uLightSoft, d));

  // Rotate the sampling position by the weighted slide angle
  float sp = 1.0 - smoothstep(uSpinIn, uSpinOut, q);
  float a  = uSlide * sw - uSpin * sp;
  float ca = cos(a), sa = sin(a);
  vec2  ss = vec2(ca * src.x - sa * src.y, sa * src.x + ca * src.y);

  // Where that point lives in the video frame (pixels, y down), then as a texture coordinate
  vec2 px  = uCenterPx + vec2(ss.x, -ss.y) * uOrbPx;
  vec2 tuv = vec2(px.x / uSizePx.x, 1.0 - px.y / uSizePx.y);

  vec3 c = texture2D(uMap, tuv).rgb;

  // Black crush: the file's near-black floor becomes true black
  c = max(c - vec3(uBlackIn), vec3(0.0)) / (1.0 - uBlackIn);

  // Circular mask: removes the frame's tinted background, soft past the rim
  float m = 1.0 - smoothstep(uMaskStart, uMaskEnd, q);

  // Rim zone uses uGain, haze zone uses uHazeGain, soft blend between them
  float hz = smoothstep(uHazeFrom, uHazeTo, q);
  c *= m * uBright * mix(uGain, uHazeGain, hz);

  // Purple glow hugging the rim: deeper with the voice, fades out before the screen edge
  float w    = 0.07 + 0.10 * uLevel;
  float edge = 1.0 - smoothstep(1.28, 1.40, length(rv));
  float h    = exp(-max(q - 1.0, 0.0) / w) * step(1.0, q) * uHalo * edge;
  c += uHaloColor * h;

  // Dev only: show where the slide acts (brighter green = more drift)
  c += vec3(0.0, 0.12, 0.0) * sw * uDebug;

  gl_FragColor = vec4(c, 1.0);
}