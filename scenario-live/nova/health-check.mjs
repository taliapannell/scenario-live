import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { BedrockRuntimeClient, InvokeModelCommand } from "@aws-sdk/client-bedrock-runtime";
import { DEFAULT_SCENE_PROMPT } from "./app-config.js";

const TIMEOUT_MS = 15_000;
const failures = [];

try {
  const contents = await readFile(new URL("./.env", import.meta.url), "utf8");
  for (const line of contents.split(/\r?\n/)) {
    const match = line.match(/^\s*(VITE_[A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!match || process.env[match[1]]) continue;
    process.env[match[1]] = match[2].replace(/^(['"])(.*)\1$/, "$2");
  }
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}

function report(name, message, passed) {
  console.log(`${passed ? "PASS" : "FAIL"} ${name}: ${message}`);
  if (!passed) failures.push(name);
}

async function check(name, run) {
  try {
    report(name, await run(), true);
  } catch (error) {
    report(name, error.message || "check failed", false);
  }
}

async function fetchWithTimeout(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function getWiredInterface() {
  if (process.platform !== "darwin") {
    throw new Error("this check currently requires macOS and networksetup");
  }
  const ports = execFileSync("networksetup", ["-listallhardwareports"], { encoding: "utf8" });
  const ethernetBlocks = ports.split(/(?=Hardware Port:)/)
    .filter((block) => /Hardware Port:\s*[^;\n]*(?:ethernet|lan)/i.test(block));
  for (const block of ethernetBlocks) {
    const device = block.match(/^\s*Device:\s*(\S+)/m)?.[1];
    if (!device) continue;
    const info = execFileSync("ifconfig", [device], { encoding: "utf8" });
    const hasAddress = /^\s*inet\s+(?!127\.)\d+\.\d+\.\d+\.\d+/m.test(info);
    if (hasAddress && (/status:\s*active/i.test(info) || /<[^>]*\bRUNNING\b/i.test(info))) {
      return `${device} is linked and has an IPv4 address`;
    }
  }
  throw new Error("no active wired Ethernet/LAN interface with IPv4 was found");
}

function roomNames(value, names = []) {
  if (Array.isArray(value)) {
    value.forEach((item) => roomNames(item, names));
  } else if (value && typeof value === "object") {
    if (typeof value.roomName === "string") names.push(value.roomName);
    Object.values(value).forEach((item) => roomNames(item, names));
  }
  return names;
}

await check("Wired network", async () => getWiredInterface());

await check("AWS Bedrock", async () => {
  const accessKeyId = process.env.VITE_AWS_ACCESS_KEY_ID;
  const secretAccessKey = process.env.VITE_AWS_SECRET_ACCESS_KEY;
  if (!accessKeyId || !secretAccessKey) {
    throw new Error("AWS credentials are missing; refresh credentials and restart Vite");
  }
  const client = new BedrockRuntimeClient({
    region: process.env.VITE_AWS_REGION || "us-east-1",
    maxAttempts: 1,
    credentials: {
      accessKeyId,
      secretAccessKey,
      ...(process.env.VITE_AWS_SESSION_TOKEN
        ? { sessionToken: process.env.VITE_AWS_SESSION_TOKEN }
        : {}),
    },
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await client.send(new InvokeModelCommand({
      modelId: "global.anthropic.claude-sonnet-4-6",
      contentType: "application/json",
      accept: "application/json",
      body: JSON.stringify({
        anthropic_version: "bedrock-2023-05-31",
        max_tokens: 5,
        messages: [{ role: "user", content: "Reply READY only." }],
      }),
    }), { abortSignal: controller.signal });
    const result = JSON.parse(new TextDecoder().decode(response.body));
    if (!Array.isArray(result.content) || !result.content.some((block) => block.type === "text")) {
      throw new Error("Bedrock responded, but the response format was unexpected");
    }
    return "credentials, network, model access, and response format are OK";
  } catch (error) {
    if (controller.signal.aborted) throw new Error("no Bedrock response within 15 seconds");
    throw new Error(`${error.name || "Bedrock error"}; refresh credentials or check model access`);
  } finally {
    clearTimeout(timer);
    client.destroy();
  }
});

await check("MadMapper / StreamDiffusion", async () => {
  const endpoint = (process.env.VITE_STREAM_DIFFUSION_URL || "").trim();
  if (!endpoint) throw new Error("VITE_STREAM_DIFFUSION_URL is not configured");
  const response = await fetchWithTimeout(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: DEFAULT_SCENE_PROMPT }),
  });
  if (!response.ok) throw new Error(`scene endpoint returned HTTP ${response.status}`);
  return "accepted the default Maker's Lab scene";
});

await check("Sonos", async () => {
  const endpoint = (process.env.VITE_SONOS_URL || "http://localhost:5005").replace(/\/+$/, "");
  const room = (process.env.VITE_SONOS_ROOM || "Immersive Experience Room").trim();
  const response = await fetchWithTimeout(`${endpoint}/zones`);
  if (!response.ok) throw new Error(`Sonos API returned HTTP ${response.status}`);
  const names = roomNames(await response.json());
  if (!names.includes(room)) throw new Error(`room "${room}" was not found in Sonos zones`);
  return `API reachable and "${room}" is listed`;
});

await check("Scent relay / Olorama", async () => {
  const endpoint = (process.env.VITE_SCENT_URL || "").replace(/\/+$/, "");
  if (!endpoint) throw new Error("VITE_SCENT_URL is not configured; set it to http://localhost:5011");
  const response = await fetchWithTimeout(`${endpoint}/scent`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ slot: "slot_6" }),
  });
  if (!response.ok) throw new Error(`scent relay returned HTTP ${response.status}`);
  return "relay accepted a brief default-scent test; UDP has no device acknowledgement";
});

console.log(`\nHealth check: ${failures.length ? `${failures.length} check(s) failed` : "all checks passed"}.`);
if (failures.length) process.exitCode = 1;
