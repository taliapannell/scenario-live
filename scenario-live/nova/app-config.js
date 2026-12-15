const DEFAULT_SCENE_PROMPT = `Futuristic Maker's Lab in New York City. Industrial loft space with exposed brick and cool graffiti murals. 3D printers actively building objects on workbenches. Robots moving purposefully between workstations. Holographic displays floating mid-air. Chemistry glassware glowing on shelves. Purple ambient lighting. Cinematic depth, immersive atmosphere.`;
const DEFAULT_AUDIO_FILE = "makerslab-default.mp3";
const DEFAULT_SCENT_SLOT = "slot_6";

// Nova's voice (Amazon Polly). Swap voiceId/engine here to change her voice.
// provider: "polly" or "webspeech" (browser voice, no AWS call). VITE_NOVA_TTS overrides it.
// If Polly fails or takes longer than timeoutMs, Nova falls back to the browser voice.
const NOVA_VOICE = {
  provider: (import.meta.env?.VITE_NOVA_TTS || "polly").trim().toLowerCase(),
  engine: "generative",
  voiceId: "Danielle",
  languageCode: "en-US",
  timeoutMs: 5000, // milliseconds before falling back to the browser voice
};

export { DEFAULT_SCENE_PROMPT, DEFAULT_AUDIO_FILE, DEFAULT_SCENT_SLOT, NOVA_VOICE };
