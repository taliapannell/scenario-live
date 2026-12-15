const TOPICS = ["sustainability", "operations", "innovation", "default"];

export function extractStructuredResponse(reply) {
  const get = (tag) => {
    const match = reply.match(new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, "i"));
    return match ? match[1].trim() : "";
  };

  const topicValue = get("topic").toLowerCase();
  const notes = get("notes")
    .split("\n")
    .map((line) => line.replace(/^[-•]\s*/, "").trim())
    .filter(Boolean);

  return {
    spoken: get("reply"),
    entity: get("entity"),
    scenePrompt: get("scene_prompt"),
    audioPrompt: get("audio_prompt"),
    scentPrompt: get("scent") || get("scent_prompt"),
    mode: get("mode").toLowerCase() === "dream" ? "dream" : "conversation",
    topic: TOPICS.includes(topicValue) ? topicValue : "default",
    notes,
  };
}
