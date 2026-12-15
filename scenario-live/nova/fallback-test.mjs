import assert from "node:assert/strict";
import {
  SCRIPTED_RESPONSE_TOPICS,
  makeDreamContinuation,
  selectScriptedResponse,
} from "./scripted-responses.js";
import { retryOnceWithTimeout } from "./resilient-request.js";
import { extractStructuredResponse } from "./nova-parser.js";
import { matchScentScene } from "./sensory/scent.js";
import { configureEnvironmentBridge, onEnvironmentUpdate } from "../shared/environment-bridge.js";
import { configureSceneHandlers, onEntityDetected, sessionState } from "../shared/session-state.js";

const expectedTopics = ["sustainability", "operations", "innovation", "ratatouille", "default"];
assert.deepEqual(SCRIPTED_RESPONSE_TOPICS, expectedTopics);

const examples = {
  sustainability: "We are considering sustainability.",
  operations: "How can we improve operations?",
  innovation: "Let's explore innovation.",
  ratatouille: "Tell me about ratatouille.",
  default: "Hello there.",
};

for (const topic of expectedTopics) {
  for (let index = 0; index < 2; index++) {
    const scripted = selectScriptedResponse(examples[topic]);
    const parsed = extractStructuredResponse(scripted.response);
    assert.equal(scripted.topic, topic);
    assert.equal(parsed.topic, topic === "ratatouille" ? "innovation" : topic);
    assert.ok(parsed.spoken.length > 0);
    assert.ok(parsed.scenePrompt.length > 0);
    assert.ok(parsed.scentPrompt.length > 0);
    assert.ok(parsed.spoken.endsWith("?"));
  }
}

const malformed = extractStructuredResponse(`
  <reply>That is worth exploring. What would you like to know?</reply>
  <topic>unrecognized-topic</topic>
  <scent>unrecognized-scent</scent>
  <scene_prompt>a calm Maker's Lab with open worktables</scene_prompt>
`);
assert.equal(malformed.topic, "default");
assert.equal(matchScentScene(malformed.scentPrompt), "slot_6");
const missing = extractStructuredResponse("<reply>Hello. What interests you?</reply>");
assert.equal(missing.topic, "default");
assert.equal(missing.scentPrompt, "");
assert.equal(matchScentScene(missing.scentPrompt), "slot_6");

const dreamContinuation = extractStructuredResponse(makeDreamContinuation("a calm dream garden"));
assert.equal(dreamContinuation.mode, "dream");
assert.equal(dreamContinuation.scenePrompt.includes("calm dream garden"), true);

const environmentCalls = [];
const scentCalls = [];
configureEnvironmentBridge({
  updateStreamDiffusion: (prompt) => environmentCalls.push(["scene", prompt]),
  updateSonos: (prompt) => environmentCalls.push(["audio", prompt]),
});
configureSceneHandlers({
  releaseScent: (scent, entity) => scentCalls.push([scent, entity]),
});
sessionState.shiftCount = 0;
sessionState.entityLocked = false;
const scriptedEnvironment = extractStructuredResponse(selectScriptedResponse("sustainability").response);
await onEnvironmentUpdate({ ...scriptedEnvironment, responseArrivedAt: performance.now() });
onEntityDetected(scriptedEnvironment.entity, "keyword", scriptedEnvironment.scenePrompt, scriptedEnvironment.audioPrompt, scriptedEnvironment.scentPrompt);
assert.deepEqual(environmentCalls.map(([kind]) => kind), ["scene", "audio"]);
assert.equal(scentCalls.length, 1);
assert.equal(sessionState.shiftCount, 1);

const shiftsBeforeDream = sessionState.shiftCount;
await onEnvironmentUpdate({ ...dreamContinuation, responseArrivedAt: performance.now() });
assert.equal(sessionState.shiftCount, shiftsBeforeDream);

environmentCalls.length = 0;
sessionState.shiftCount = 0;
for (let index = 0; index < 3; index++) {
  await onEnvironmentUpdate({
    scenePrompt: `scene ${index}`,
    audioPrompt: "default",
    mode: "conversation",
  });
}
assert.equal(sessionState.shiftCount, sessionState.maxShifts);
assert.equal(environmentCalls.length, sessionState.maxShifts * 2);

sessionState.entityLocked = false;
sessionState.currentEntity = null;
scentCalls.length = 0;
onEntityDetected("Accenture", "company", "company scene", "default", "wood");
onEntityDetected("Google", "company", "other scene", "default", "cool air");
assert.equal(sessionState.currentEntity, "Accenture");
assert.equal(scentCalls.length, 1);

let attempts = 0;
const timedRetry = await retryOnceWithTimeout((signal) => {
  attempts += 1;
  if (attempts === 2) return Promise.resolve("recovered");
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve("too late"), 100);
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    }, { once: true });
  });
}, { timeoutMs: 10 });
assert.equal(timedRetry, "recovered");
assert.equal(attempts, 2);

for (const errorName of ["AccessDeniedException", "ThrottlingException"]) {
  attempts = 0;
  await assert.rejects(
    retryOnceWithTimeout(async () => {
      attempts += 1;
      throw new Error(errorName);
    }, { timeoutMs: 100 }),
    new RegExp(errorName),
  );
  assert.equal(attempts, 2);
}

attempts = 0;
const malformedRetry = await retryOnceWithTimeout(async () => {
  attempts += 1;
  const parsed = extractStructuredResponse(
    attempts === 1 ? "<reply>" : "<reply>Ready. What next?</reply>",
  );
  if (!parsed.spoken) throw new Error("Malformed response");
  return parsed.spoken;
}, { timeoutMs: 100 });
assert.equal(malformedRetry, "Ready. What next?");
assert.equal(attempts, 2);

console.log("Fallback library, defaults, Dream Mode continuation, timeout, retry, and malformed-response checks passed.");
