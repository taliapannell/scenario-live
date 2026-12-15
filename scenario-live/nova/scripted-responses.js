const responses = {
  sustainability: [
    `<mode>conversation</mode>
<reply>That is a thoughtful sustainability challenge. We can look at how emerging technology helps teams measure impact and make better decisions; where would you like to start?</reply>
<entity>sustainability</entity>
<topic>sustainability</topic>
<scene_prompt>Restored wetland beside a modern research pavilion, native grasses, calm water, soft morning light, wide angle, open center</scene_prompt>
<audio_prompt>sustainability</audio_prompt>
<scent>Rain-dampened earth and fresh leaves</scent>
<notes>scripted sustainability reply</notes>`,
    `<mode>conversation</mode>
<reply>Sustainable change often starts with understanding a system end to end. What part of your organization would you most like to make more resilient?</reply>
<entity>sustainability</entity>
<topic>sustainability</topic>
<scene_prompt>Green energy research campus with rooftop gardens, timber walkways, solar panels, clear daylight, wide angle, open center</scene_prompt>
<audio_prompt>sustainability</audio_prompt>
<scent>Fresh leaves and rain-washed stone</scent>
<notes>scripted sustainability reply</notes>`,
  ],
  operations: [
    `<mode>conversation</mode>
<reply>Operations connect the decisions people make with the experience customers receive. Which process would you most like to make simpler or more dependable?</reply>
<entity>operations</entity>
<topic>operations</topic>
<scene_prompt>Modern operations center with orderly workstations, large data displays, warm wood details, balanced daylight, wide angle, open center</scene_prompt>
<audio_prompt>operations</audio_prompt>
<scent>Quiet office air, paper, and warm wood</scent>
<notes>scripted operations reply</notes>`,
    `<mode>conversation</mode>
<reply>There is real potential in making complex operations easier to see and improve. Where do delays or handoffs create the most friction today?</reply>
<entity>operations</entity>
<topic>operations</topic>
<scene_prompt>Efficient logistics hub with clearly marked lanes, clean loading bays, daylight through high windows, wide angle, open center</scene_prompt>
<audio_prompt>operations</audio_prompt>
<scent>Cool air and clean paper</scent>
<notes>scripted operations reply</notes>`,
  ],
  innovation: [
    `<mode>conversation</mode>
<reply>Innovation is most exciting when a bold idea becomes something people can experience. What possibility would you be curious to explore first?</reply>
<entity>innovation</entity>
<topic>innovation</topic>
<scene_prompt>Contemporary innovation lab with glass partitions, prototypes on oak tables, soft blue light, wide angle, open center</scene_prompt>
<audio_prompt>innovation</audio_prompt>
<scent>Cool air and warm electronics</scent>
<notes>scripted innovation reply</notes>`,
    `<mode>conversation</mode>
<reply>New technology can open up surprising ways to solve familiar problems. Is there a customer or colleague experience you would love to reimagine?</reply>
<entity>innovation</entity>
<topic>innovation</topic>
<scene_prompt>Immersive technology studio with holographic displays, collaborative worktables, polished concrete, gentle daylight, wide angle, open center</scene_prompt>
<audio_prompt>innovation</audio_prompt>
<scent>Ozone and cool air</scent>
<notes>scripted innovation reply</notes>`,
  ],
  ratatouille: [
    `<mode>conversation</mode>
<reply>Ratatouille is a lovely example of humble ingredients becoming something memorable through care and creativity. What part of the dish brings back the strongest memory for you?</reply>
<entity>innovation</entity>
<topic>innovation</topic>
<scene_prompt>Sunlit French kitchen with a pan of ratatouille, fresh herbs, terracotta tiles, warm morning light, wide angle, open center</scene_prompt>
<audio_prompt>default</audio_prompt>
<scent>Fresh basil, warm tomatoes, and garden earth</scent>
<notes>scripted ratatouille demo reply</notes>`,
    `<mode>conversation</mode>
<reply>A great dish can bring people together through a simple, thoughtful idea. If you could add one new ingredient or twist, what would you choose?</reply>
<entity>innovation</entity>
<topic>innovation</topic>
<scene_prompt>Rustic French kitchen garden with ripe tomatoes, eggplant, zucchini, basil, a welcoming stone table, soft afternoon light, wide angle, open center</scene_prompt>
<audio_prompt>default</audio_prompt>
<scent>Fresh basil, thyme, warm tomatoes, and garden earth</scent>
<notes>scripted ratatouille demo reply</notes>`,
  ],
  default: [
    `<mode>conversation</mode>
<reply>Welcome to the Maker's Lab, where we bring emerging ideas to life through hands-on experiences. What would you like to discover together?</reply>
<entity>default</entity>
<topic>default</topic>
<scene_prompt>Futuristic Maker's Lab with exposed brick, oak worktables, soft daylight, open center</scene_prompt>
<audio_prompt>default</audio_prompt>
<scent>Fresh air, wood, and warm earth</scent>
<notes>scripted default reply</notes>`,
    `<mode>conversation</mode>
<reply>There is a lot to explore here, from creative technology to new ways of working. What has caught your attention so far?</reply>
<entity>default</entity>
<topic>default</topic>
<scene_prompt>Bright creative technology studio with prototypes, collaborative tables, exposed brick, gentle daylight, wide angle, open center</scene_prompt>
<audio_prompt>default</audio_prompt>
<scent>Fresh air and warm wood</scent>
<notes>scripted default reply</notes>`,
  ],
};

const stallLines = [
  "Give me just a moment while I gather my thoughts.",
  "One moment, please. I am lining up the next part of our conversation.",
  "Let me take a brief moment to bring the room into focus.",
];

const selectors = {
  sustainability: /\b(sustainab|climate|renewable|environment|green energy)\w*/i,
  operations: /\b(operations?|workflow|supply chain|logistics|process|efficien\w*)\b/i,
  innovation: /\b(innovation|innovate|emerging technolog\w*|prototype|future)\b/i,
  ratatouille: /\bratatouille\b/i,
};

const cursor = Object.fromEntries(Object.keys(responses).map((topic) => [topic, 0]));
let stallCursor = 0;

export function selectScriptedResponse(text = "") {
  const topic = selectors.ratatouille.test(text)
    ? "ratatouille"
    : ["sustainability", "operations", "innovation"].find((key) => selectors[key].test(text)) ?? "default";
  const index = cursor[topic]++ % responses[topic].length;
  return { topic, response: responses[topic][index] };
}

export function selectStallLine() {
  const line = stallLines[stallCursor % stallLines.length];
  stallCursor += 1;
  return line;
}

export function makeDreamContinuation(scenePrompt) {
  const safeScenePrompt = String(scenePrompt)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  return `<mode>dream</mode>
<reply>Let's keep shaping this imagined scene together; what detail should we add?</reply>
<entity></entity>
<topic>default</topic>
<scene_prompt>${safeScenePrompt}</scene_prompt>
<audio_prompt>default</audio_prompt>
<scent>Fresh air</scent>
<notes>scripted continuation of the current dream</notes>`;
}

export const SCRIPTED_RESPONSE_TOPICS = Object.keys(responses);
