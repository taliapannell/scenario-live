// =============================================================================
// Nova system prompt — browser loader : prompts/nova-prompt.js
// -----------------------------------------------------------------------------
// Loads the canonical prompt text with Vite's ?raw import so the prompt lives in
// a plain markdown file anyone can edit without touching logic, and exposes
// buildSystemPrompt(preSession) for nova-chat.js.
//
// Vite-only (?raw). Node scripts should read the .md with fs and call
// renderSystemPrompt() from ./build-system-prompt.js instead.
// =============================================================================

import promptTemplate from './nova-system-prompt.md?raw'
import {
  renderSystemPrompt,
  extractDefaultScene,
} from './build-system-prompt.js'

export { VALID_TOPICS, DEFAULT_TOPIC, normaliseTopic } from './build-system-prompt.js'

// The raw prompt text, before the pre-session brief is injected.
export const SYSTEM_PROMPT_TEMPLATE = promptTemplate

// The fallback scene Nova returns when no entity was detected.
export const DEFAULT_SCENE = extractDefaultScene(promptTemplate)

// Builds Nova's system prompt, injecting client context when a brief is loaded.
export function buildSystemPrompt(preSession) {
  return renderSystemPrompt(promptTemplate, preSession)
}
