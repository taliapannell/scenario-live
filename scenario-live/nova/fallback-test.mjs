import assert from "node:assert/strict";
import {
  SCRIPTED_RESPONSE_TOPICS,
  makeDreamContinuation,
  selectScriptedResponse,
} from "./scripted-responses.js";
import { retryOnceWithTimeout } from "./resilient-request.js";
import { extractStructuredResponse } from "./nova-parser.js";
import { matchScentScene } from "./sensory/scent.js";

const expectedTopics = ["sustainability", "operations", "innovation", "ratatouille", "default"];
assert.deepEqual(SCRIPTED_RESPONSE_TOPICS, expectedTopics);

const topicExamples = {
  sustainability: "We are considering sustainability.",
  operations: "How can we improve operations?",
  innovation: "Let's explore innovation.",
  ratatouille: "Tell me about ratatouille.",
  default: "Hello there.",
};

for (const topic of expectedTopics) {
  for (let index = 0; index < 2; index++) {
    const scripted = selectScriptedResponse(topicExamples[topic]);
    const parsed = extractStructuredResponse(scripted.response);
    assert.equal(scripted.topic, topic);
    assert.equal(parsed.topic, topic === "ratatouille" ? "innovation" : topic);
    assert.ok(parsed.spoken.length > 0);
    assert.ok(parsed.scenePrompt.length > 0);
    assert.ok(parsed.scentPrompt.length > 0);
    assert.ok(parsed.spoken.endsWith("?"));
  }
}

const fallbackToDefaults = extractStructuredResponse(`
  <reply>That is worth exploring. What would you like to know?</reply>
  <topic>unrecognized-topic</topic>
  <scent>unrecognized-scent</scent>
  <scene_prompt>a calm Maker's Lab with open worktables</scene_prompt>
`);
assert.equal(fallbackToDefaults.topic, "default");
assert.equal(matchScentScene(fallbackToDefaults.scentPrompt), "slot_6");
const missingTags = extractStructuredResponse("<reply>Hello. What interests you?</reply>");
assert.equal(missingTags.topic, "default");
assert.equal(missingTags.scentPrompt, "");
assert.equal(matchScentScene(missingTags.scentPrompt), "slot_6");

const dreamContinuation = extractStructuredResponse(makeDreamContinuation("a calm dream garden"));
assert.equal(dreamContinuation.mode, "dream");
assert.equal(dreamContinuation.dreamEdit, true);
assert.equal(dreamContinuation.scenePrompt.includes("calm dream garden"), true);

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
  const response = attempts === 1 ? "<reply>" : "<reply>Ready. What next?</reply>";
  const parsed = extractStructuredResponse(response);
  if (!parsed.spoken) throw new Error("Malformed response");
  return parsed.spoken;
}, { timeoutMs: 100 });
assert.equal(malformedRetry, "Ready. What next?");
assert.equal(attempts, 2);

console.log("Fallback library, defaults, Dream Mode continuation, timeout, retry, and malformed-response checks passed.");
