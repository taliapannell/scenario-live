import { SCENE_PROMPT_CONFIG } from './scene-prompt-config.js'
// Topic values are defined once, next to the prompt that tells Nova to emit
// them, so the prompt and the parser can never disagree about what is valid.
import { normaliseTopic } from './prompts/build-system-prompt.js'

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function stripUnsafeSceneText(value) {
  let cleaned = value
    .replace(/\b(?:https?:\/\/|www\.)[^\s,;!?]+|\b[\w-]+(?:\.[\w-]+)+(?:\/[^\s,;!?]*)?/gi, ' ')
    .replace(
      /\b(?:ignore|disregard|forget)\s+(?:(?:all|the)\s+)?(?:previous|prior|above|earlier)\s+(?:[\w-]+\s*){0,3}(?:instructions?|prompts?|rules?)?[^,.;]*/gi,
      ' ',
    )
    .replace(/[#*_`~>|]/g, ' ')
    .replace(/[\[\]()!]/g, ' ')

  for (const word of SCENE_PROMPT_CONFIG.bannedStyleWords) {
    const pattern = new RegExp(
      `\\b${escapeRegExp(word).replace(/\s+/g, '\\s+')}\\b`,
      'gi',
    )
    cleaned = cleaned.replace(pattern, ' ')
  }

  return cleaned
    .replace(/\s+/g, ' ')
    .replace(/\s*,\s*/g, ', ')
    .replace(/(?:,\s*){2,}/g, ', ')
    .replace(/^[\s,.;:-]+|[\s,.;:-]+$/g, '')
    .trim()
}

function wordCount(value) {
  return value.match(/\S+/g)?.length ?? 0
}

function truncateScenePrompt(value) {
  const { realismAnchor, styleSuffix, maxWords } = SCENE_PROMPT_CONFIG
  const content = value
    .slice(realismAnchor.length, value.length - styleSuffix.length)
    .replace(/^[\s,]+|[\s,]+$/g, '')
  const phrases = content ? content.split(',').map((phrase) => phrase.trim()).filter(Boolean) : []
  const accepted = []
  let result = `${realismAnchor}, ${styleSuffix}`

  for (const phrase of phrases) {
    const candidateContent = [...accepted, phrase].join(', ')
    const candidate = `${realismAnchor}, ${candidateContent}, ${styleSuffix}`
    if (wordCount(candidate) > maxWords) break
    accepted.push(phrase)
    result = candidate
  }

  return result
}

export function validateScenePrompt(original) {
  const source = typeof original === 'string' ? original.trim() : ''
  if (!source) {
    console.warn('[nova-parser] Missing or empty scene_prompt; skipping scene change.', {
      original,
      cleaned: '',
    })
    return ''
  }

  const { realismAnchor, styleSuffix } = SCENE_PROMPT_CONFIG
  const sanitized = stripUnsafeSceneText(source)
  if (!sanitized) {
    console.warn('[nova-parser] scene_prompt contained no usable visual content; skipping scene change.', {
      original: source,
      cleaned: '',
    })
    return ''
  }

  const promptBody = sanitized.toLowerCase().startsWith(realismAnchor.toLowerCase())
    ? sanitized.slice(realismAnchor.length).replace(/^[\s,]+/, '')
    : sanitized
  const anchored = promptBody ? `${realismAnchor}, ${promptBody}` : realismAnchor
  const suffixBody = anchored.toLowerCase().endsWith(styleSuffix.toLowerCase())
    ? anchored.slice(0, -styleSuffix.length).replace(/[\s,]+$/, '')
    : anchored
  const suffixed = `${suffixBody}, ${styleSuffix}`
  const cleaned = wordCount(suffixed) > SCENE_PROMPT_CONFIG.maxWords
    ? truncateScenePrompt(suffixed)
    : suffixed

  console.info('[nova-parser] scene_prompt validated', {
    original: source,
    cleaned,
  })
  return cleaned
}

export function extractStructuredResponse(reply) {
  const get = (tag) => {
    const match = reply.match(new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, 'i'))
    return match ? match[1].trim() : ''
  }

  // Nova occasionally drops the <reply> wrapper but still emits every other tag
  // (seen on a guest repeating the same question). Without this, the empty
  // reply fails validation and nova-chat.js latches scripted fallback for the
  // rest of the session. Only rescue it when the rest of the contract is there —
  // text with no tags at all is still treated as unusable.
  const leadingText = reply.split(/<(?:topic|entity|scene_prompt|audio_prompt|scent_prompt|scent|mode|notes)>/i)[0].trim()
  const hasOtherTags = leadingText.length < reply.trim().length
  const spoken = get('reply') || (hasOtherTags && !/<\/?reply>/i.test(leadingText) ? leadingText : '')
  const entity = get('entity')
  const scenePrompt = validateScenePrompt(get('scene_prompt'))
  const audioPrompt = get('audio_prompt')
  const scentPrompt = get('scent') || get('scent_prompt')
  const mode = get('mode').toLowerCase() === 'dream' ? 'dream' : 'conversation'
  const topic = normaliseTopic(get('topic'))
  const notesRaw = get('notes')
  const notes = notesRaw
    .split('\n')
    .map((line) => line.replace(/^[-•]\s*/, '').trim())
    .filter(Boolean)

  return { spoken, entity, scenePrompt, audioPrompt, scentPrompt, mode, topic, notes }
}

export function shouldApplyConversationSceneShift(entity, scenePrompt, shiftCount, maxShifts) {
  return Boolean(entity && scenePrompt && shiftCount < maxShifts)
}

// Entities that lock the scene for the rest of the session (see
// onEntityDetected in shared/session-state.js). Anything else is a keyword and
// only spends one of the session's maxShifts. Lives here, not in nova-chat.js,
// so node test scripts can reason about the room without importing Vite code.
export const COMPANY_NAMES = ['accenture', 'microsoft', 'google', 'amazon', 'ibm', 'apple', 'meta', 'salesforce']

export function classifyEntity(entity) {
  const lower = (entity || '').toLowerCase()
  return COMPANY_NAMES.some((name) => lower.includes(name)) ? 'company' : 'keyword'
}
