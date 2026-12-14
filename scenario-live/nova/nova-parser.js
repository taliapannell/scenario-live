import { SCENE_PROMPT_CONFIG } from './scene-prompt-config.js'

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function stripUnsafeSceneText(value, allowedStyleWords = []) {
  let cleaned = value
    .replace(/\b(?:https?:\/\/|www\.)[^\s,;!?]+|\b[\w-]+(?:\.[\w-]+)+(?:\/[^\s,;!?]*)?/gi, ' ')
    .replace(
      /\b(?:ignore|disregard|forget)\s+(?:(?:all|the)\s+)?(?:previous|prior|above|earlier)\s+(?:[\w-]+\s*){0,3}(?:instructions?|prompts?|rules?)?[^,.;]*/gi,
      ' ',
    )
    .replace(/[#*_`~>|]/g, ' ')
    .replace(/[\[\]()!]/g, ' ')

  for (const word of SCENE_PROMPT_CONFIG.bannedStyleWords) {
    if (allowedStyleWords.includes(word.toLowerCase())) continue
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

function truncateScenePrompt(value, prefix, suffix) {
  const { maxWords } = SCENE_PROMPT_CONFIG
  let content = value
  if (prefix && content.toLowerCase().startsWith(prefix.toLowerCase())) {
    content = content.slice(prefix.length).replace(/^[\s,]+/, '')
  }
  if (suffix && content.toLowerCase().endsWith(suffix.toLowerCase())) {
    content = content.slice(0, -suffix.length).replace(/[\s,]+$/, '')
  }
  const phrases = content ? content.split(',').map((phrase) => phrase.trim()).filter(Boolean) : []
  const accepted = []
  let result = [prefix, suffix].filter(Boolean).join(', ')

  for (const phrase of phrases) {
    const candidateContent = [...accepted, phrase].join(', ')
    const candidate = [prefix, candidateContent, suffix].filter(Boolean).join(', ')
    if (wordCount(candidate) > maxWords) break
    accepted.push(phrase)
    result = candidate
  }

  return result
}

export function validateScenePrompt(original, { mode = 'conversation' } = {}) {
  const source = typeof original === 'string' ? original.trim() : ''
  if (!source) {
    console.warn('[nova-parser] Missing or empty scene_prompt; skipping scene change.', {
      original,
      cleaned: '',
    })
    return ''
  }

  const { realismAnchor, styleSuffix } = SCENE_PROMPT_CONFIG
  const explicitDreamStyles = mode === 'dream'
    ? SCENE_PROMPT_CONFIG.dreamStyleOverrideWords.filter((word) => {
      const pattern = new RegExp(`\\b${escapeRegExp(word).replace(/\s+/g, '\\s+')}\\b`, 'i')
      return pattern.test(source)
    })
    : []
  const styleOverride = explicitDreamStyles.length > 0
  const sanitized = stripUnsafeSceneText(source, explicitDreamStyles.map((word) => word.toLowerCase()))
  if (!sanitized) {
    console.warn('[nova-parser] scene_prompt contained no usable visual content; skipping scene change.', {
      original: source,
      cleaned: '',
    })
    return ''
  }

  let cleaned
  if (styleOverride) {
    cleaned = wordCount(sanitized) > SCENE_PROMPT_CONFIG.maxWords
      ? truncateScenePrompt(sanitized, '', '')
      : sanitized
  } else {
    const promptBody = sanitized.toLowerCase().startsWith(realismAnchor.toLowerCase())
      ? sanitized.slice(realismAnchor.length).replace(/^[\s,]+/, '')
      : sanitized
    const anchored = promptBody ? `${realismAnchor}, ${promptBody}` : realismAnchor
    const suffixBody = anchored.toLowerCase().endsWith(styleSuffix.toLowerCase())
      ? anchored.slice(0, -styleSuffix.length).replace(/[\s,]+$/, '')
      : anchored
    const suffixed = `${suffixBody}, ${styleSuffix}`
    cleaned = wordCount(suffixed) > SCENE_PROMPT_CONFIG.maxWords
      ? truncateScenePrompt(suffixed, realismAnchor, styleSuffix)
      : suffixed
  }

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

  const mode = get('mode').toLowerCase() === 'dream' ? 'dream' : 'conversation'
  const dreamEdit = mode === 'dream' && get('dream_edit').toLowerCase() === 'yes'
  const spoken = get('reply')
  const entity = get('entity')
  const topicValue = get('topic').toLowerCase()
  const topic = ['sustainability', 'operations', 'innovation', 'default'].includes(topicValue)
    ? topicValue
    : 'default'
  const scenePrompt = validateScenePrompt(get('scene_prompt'), { mode })
  const audioPrompt = get('audio_prompt')
  const scentPrompt = get('scent') || get('scent_prompt')
  const notesRaw = get('notes')
  const notes = notesRaw
    .split('\n')
    .map((line) => line.replace(/^[-•]\s*/, '').trim())
    .filter(Boolean)

  return { mode, dreamEdit, spoken, entity, topic, scenePrompt, audioPrompt, scentPrompt, notes }
}

export function shouldApplyConversationSceneShift(entity, scenePrompt, shiftCount, maxShifts) {
  return Boolean(entity && scenePrompt && shiftCount < maxShifts)
}
