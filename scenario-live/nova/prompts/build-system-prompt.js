// =============================================================================
// Nova system prompt — renderer : prompts/build-system-prompt.js
// -----------------------------------------------------------------------------
// Pure, environment-agnostic helpers for turning the canonical prompt text
// (prompts/nova-system-prompt.md) into the string sent as Bedrock's `system`
// parameter. No Vite, no DOM, no AWS — so the browser app and the node test
// scripts can both use it against the SAME prompt file.
//
//   browser  → prompts/nova-prompt.js  (imports the .md with Vite's ?raw)
//   node     → readFileSync(.../nova-system-prompt.md, 'utf8')
//
// Keep prompt WORDING in the .md. Keep prompt PLUMBING here.
// =============================================================================

// The four values the <topic> tag is allowed to return. These map 1:1 to
// TOPIC_COLORS in main.js — adding one here means adding a colour there.
export const VALID_TOPICS = ['sustainability', 'operations', 'innovation', 'default']
export const DEFAULT_TOPIC = 'default'

// Placeholder in the .md that the pre-session brief is injected into.
const CLIENT_CONTEXT_TOKEN = '{{CLIENT_CONTEXT}}'

// Builds the client-briefing paragraph from the pre-session form data
// (clientName / industry / contextNotes), or the no-brief fallback.
export function buildClientContext(preSession) {
  if (!preSession) {
    return 'No client briefing has been provided for this session. Respond to whoever walks in openly and adapt as the conversation develops.'
  }

  return `You have been briefed on today's client before this session began.
Client name: ${preSession.clientName}
Industry: ${preSession.industry}
Additional context: ${preSession.contextNotes || 'None provided'}

Use this information naturally. Do not announce that you were briefed — let it shape how you speak, what examples you reach for, and how you frame ideas. If the client mentions their company or industry, engage with it specifically rather than generically.`
}

// Renders the final system prompt: the .md with {{CLIENT_CONTEXT}} replaced.
export function renderSystemPrompt(template, preSession) {
  return template.replace(CLIENT_CONTEXT_TOKEN, buildClientContext(preSession)).trim()
}

// Pulls the verbatim fallback scene out of the prompt text so tests can assert
// against it without a second copy drifting out of sync with the .md.
export function extractDefaultScene(template) {
  const match = template.match(/return exactly: "([^"]+)"/)
  return match ? match[1] : ''
}

// Normalises whatever the model put in <topic> to a value main.js can use.
// Anything unrecognised (empty, misspelled, two values) falls back to 'default'.
export function normaliseTopic(raw) {
  const value = (raw || '').trim().toLowerCase()
  return VALID_TOPICS.includes(value) ? value : DEFAULT_TOPIC
}
