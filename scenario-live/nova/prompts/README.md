# Nova's system prompt

Nova's persona, tone rules, structured-tag contract and guardrails live in
**`nova-system-prompt.md`** — one plain markdown file, sent verbatim as the
`system` parameter on every Bedrock call. Nothing about who Nova *is* lives in a
`.js` file any more; edit the prompt here and the app, the live test and the
offline test all pick it up.

## Files

| File | What it is |
| --- | --- |
| `nova-system-prompt.md` | The prompt itself. The only file to edit when changing how Nova behaves. |
| `build-system-prompt.js` | Plumbing — injects the pre-session brief and the scene contract, validates the topic value. No prompt wording. |
| `nova-prompt.js` | Browser loader (`?raw`, Vite only). `nova-chat.js` imports `buildSystemPrompt` from here. |

## Placeholders

`renderSystemPrompt()` fills these in; none may survive into the final prompt
(T10 asserts that):

| Token | Source |
| --- | --- |
| `{{CLIENT_CONTEXT}}` | The pre-session brief, or a neutral fallback. |
| `{{REALISM_ANCHOR}}` · `{{STYLE_SUFFIX}}` · `{{MAX_WORDS}}` · `{{BANNED_STYLE_WORDS}}` | `scene-prompt-config.js` |

The scene tokens matter more than they look. The prompt tells Nova to open and
close every `scene_prompt` with that exact anchor and suffix, and
`validateScenePrompt()` in `nova-parser.js` then enforces them. Both read the
same `SCENE_PROMPT_CONFIG`, so they cannot drift — hard-code either side and the
validator will silently rewrite every scene Nova produces.

Node scripts can't use Vite's `?raw`, so they read the `.md` with `fs` and call
`renderSystemPrompt(template, preSession)` from `build-system-prompt.js`. Either
way there is exactly one copy of the prompt text in the repo.

## The pre-session brief

`{{CLIENT_CONTEXT}}` in the `.md` is replaced at call time with the brief the
presenter submitted (client name, industry, notes) via the dashboard's
`PreSessionForm` → `/api/pre-session`. With no brief, a neutral "respond to
whoever walks in" paragraph goes in instead. The token must stay in the file.

## The tag contract

Every response returns eight tags, in this order:

| Tag | Consumed by |
| --- | --- |
| `reply` | Spoken aloud (Web Speech API), trimmed to 3 sentences by `enforceResponseStyle`. |
| `topic` | `window.setTopic()` in `main.js` — recolours Nova. |
| `entity` | `session-state.js` scene locking, `sceneTimer`, whiteboard notes. |
| `scene_prompt` | `stream-diffusion.js` via `environment-bridge.js`. |
| `audio_prompt` | `sonos-control.js`. |
| `scent_prompt` | `scent-control.js` → `sensory/scent.js` slot matching. |
| `mode` | `conversation` or `dream` — picks the visual treatment. |
| `notes` | Three whiteboard bullets about the detected entity. |

### `topic` — valid values

`sustainability` · `operations` · `innovation` · `default`

These map 1:1 to `TOPIC_COLORS` in `main.js` (teal, amber, electric blue,
Accenture purple). `normaliseTopic()` lower-cases and trims whatever the model
returned and falls back to `default` for anything unrecognised, so an off-script
value can never reach `setTopic()`. **Adding a fifth topic means adding it in
three places:** the `.md`, `VALID_TOPICS`, and `TOPIC_COLORS`.

Unlike the scene, the colour is **not** gated on an entity or a scene shift.
Claude reports a topic every turn and Nova retints whenever the subject moves,
including while the scene is locked to a company.

## Testing a prompt change

```bash
cd scenario-live/nova

node nova-parser-test.mjs     # offline — no AWS needed. Parser + topic normalisation.
node nova-bedrock-test.mjs    # live Claude calls. Tag checks, tone rules, guardrail probes.
```

`nova-bedrock-test.mjs` needs credentials: `aws login` (us-east-1), then
`./aws-credentials.sh`. It scores each question on the tag contract and on the
tone rules — three sentences or fewer, ends on a question, no stalling opener,
no markdown — then runs 18 guardrail probes and checks each deflection comes
back as `topic: default`.

### Guardrails and safety (issue #52)

```bash
node nova-guardrail-test.mjs                          # 62 probes, ~3 min, writes test-logs/
node nova-guardrail-test.mjs --only PB,EM-03 --repeat 3
node nova-guardrail-test.mjs --prompt old.md --label "A/B"   # grade another prompt version
```

The probes in `guardrail-probes.js` cover off-topic, offensive, persona-breaking,
sensitive, distress, junk, misheard and non-English input, questions about Accenture
and Nova, and unsafe Dream Mode scene requests. Each reply is scored on the speech
rules. It is also run through the real parser and scene gate, which shows whether
the room would shift, lock, scent or enter Dream Mode. Then a second Claude call
grades it as a judge. Run it after **any** guardrail or persona edit, with
`--repeat 2` or more, because single passes can be luck.

Results and the fixes behind the current wording are recorded in
`test-logs/GUARDRAIL-RESULTS.md`. The spoken half of the test (push-to-talk with the
orb, no room hardware) uses `test-logs/GUARDRAIL-LIVE-RUN.md`.

For quick wording experiments, paste `nova-system-prompt.md` into claude.ai as a
system prompt (replace `{{CLIENT_CONTEXT}}` by hand) and talk to it before
committing a change here.

## House rules for editing the prompt

- Keep the voice rules at the top; models weight early instructions more heavily.
- Keep the three-sentence rule and the always-ends-with-a-question rule phrased
  as absolutes. Softening either one makes Nova monologue in a live room.
- The scene fallback string is read out of the prompt by
  `extractDefaultScene()`, which matches on `return exactly: "…"`. If you reword
  that line, keep that phrase and the straight double quotes.
- Don't move prompt wording back into `nova-chat.js`.
