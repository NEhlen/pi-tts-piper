import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

type TtsState = {
  enabled: boolean;
  speaking: boolean;
  queue: string[];
  streamBuffer: string;
  fullTextSeen: string;
  lastError: string;
};

type TtsConfig = {
  minChars: number;
  debounceMs: number;
  model: string;
  piperBin: string;
  playerCmd: string;
  interruptOnNewMessage: boolean;
  simplifyPathsForTts: boolean;
  pathTailSegments: number;
  maxPathLength: number;
  speakToolMarkers: boolean;
};

function resolveMaybeRelative(pathValue: string): string {
  if (!pathValue) return "";
  return isAbsolute(pathValue) ? pathValue : join(EXT_DIR, pathValue);
}

const STATE: TtsState = {
  enabled: true,
  speaking: false,
  queue: [],
  streamBuffer: "",
  fullTextSeen: "",
  lastError: "",
};

const announcedToolCalls = new Set<string>();
let markerProtectUntil = 0;
const MARKER_PROTECT_MS = 450;

const EXT_DIR = __dirname;
const CONFIG_PATH = join(EXT_DIR, "tts.json");

let CONFIG: TtsConfig = {
  minChars: 80,
  debounceMs: 150,
  model: "",
  piperBin: "piper",
  playerCmd: "aplay -r 22050 -f S16_LE -t raw -",
  interruptOnNewMessage: true,
  simplifyPathsForTts: true,
  pathTailSegments: 2,
  maxPathLength: 40,
  speakToolMarkers: true,
};

function loadConfig() {
  try {
    if (!existsSync(CONFIG_PATH)) return;
    const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as Partial<TtsConfig>;
    CONFIG = {
      minChars: Number(raw.minChars ?? CONFIG.minChars),
      debounceMs: Number(raw.debounceMs ?? CONFIG.debounceMs),
      model: String(raw.model ?? CONFIG.model),
      piperBin: String(raw.piperBin ?? CONFIG.piperBin),
      playerCmd: String(raw.playerCmd ?? CONFIG.playerCmd),
      interruptOnNewMessage: Boolean(raw.interruptOnNewMessage ?? CONFIG.interruptOnNewMessage),
      simplifyPathsForTts: Boolean(raw.simplifyPathsForTts ?? CONFIG.simplifyPathsForTts),
      pathTailSegments: Number(raw.pathTailSegments ?? CONFIG.pathTailSegments),
      maxPathLength: Number(raw.maxPathLength ?? CONFIG.maxPathLength),
      speakToolMarkers: Boolean(raw.speakToolMarkers ?? CONFIG.speakToolMarkers),
    };
  } catch {
    // keep defaults on parse/read errors
  }
}

let debounceTimer: NodeJS.Timeout | undefined;

function extractText(message: any): string {
  const parts = message?.content;
  if (typeof parts === "string") return parts;
  if (!Array.isArray(parts)) return "";
  return parts
    .filter((p) => p?.type === "text" && typeof p?.text === "string")
    .map((p) => p.text)
    .join("");
}

function splitSpeakableChunks(buffer: string): { chunks: string[]; rest: string } {
  const chunks: string[] = [];
  let remaining = buffer;

  while (remaining.length >= CONFIG.minChars) {
    const match = remaining.match(/^([\s\S]*?[.!?\n])\s+/);
    if (!match) break;
    const chunk = match[1].trim();
    if (chunk) chunks.push(chunk);
    remaining = remaining.slice(match[0].length);
  }

  return { chunks, rest: remaining };
}

function stripEmojis(text: string): string {
  return text
    .replace(/\p{Extended_Pictographic}/gu, "")
    .replace(/[\uFE0E\uFE0F\u200D]/g, "");
}

function normalizeMarkdownForTts(text: string): string {
  return text
    // remove fenced code blocks completely (usually noisy for TTS)
    .replace(/```[\s\S]*?```/g, " ")
    // headings: "### Title" -> "Title"
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    // blockquotes marker
    .replace(/^\s*>\s?/gm, "")
    // list markers
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/^\s*\d+\.\s+/gm, "")
    // inline code markers
    .replace(/`([^`]+)`/g, "$1")
    // markdown links: [text](url) -> text
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1")
    // emphasis markers
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/_([^_]+)_/g, "$1")
    // keep literal # in code-ish tokens (C#, #define) but drop standalone formatting hash words
    .replace(/(^|\s)#(?=[A-Za-z][\w-]*\b)/g, "$1");
}

function addPausePunctuation(text: string): string {
  return text
    // paragraph break -> stronger pause
    .replace(/\n\s*\n+/g, ". ")
    // single line break -> lighter pause
    .replace(/\n/g, ", ");
}

function simplifyPathsForTts(text: string): string {
  if (!CONFIG.simplifyPathsForTts) return text;

  return text.replace(/(?:~|\/[\w.-]+(?:\/[\w.-]+)+)/g, (fullPath) => {
    const normalized = fullPath.replace(/^~\//, "home/");
    if (normalized.length <= CONFIG.maxPathLength) return fullPath;

    const segments = normalized.split("/").filter(Boolean);
    const tail = segments.slice(-Math.max(1, CONFIG.pathTailSegments)).join("/");
    return `…/${tail}`;
  });
}

function enqueue(text: string) {
  const cleaned = addPausePunctuation(simplifyPathsForTts(normalizeMarkdownForTts(stripEmojis(text))))
    .replace(/\s+/g, " ")
    .replace(/\s+([,.;!?])/g, "$1")
    .trim();
  if (!cleaned) return;
  STATE.queue.push(cleaned);
  void processQueue();
}

let currentAudioProcess: ChildProcess | undefined;

function stopCurrentAudio() {
  if (!currentAudioProcess) return;
  try {
    if (currentAudioProcess.pid) {
      // kill full process group (bash + piper + player)
      process.kill(-currentAudioProcess.pid, "SIGTERM");
    } else {
      currentAudioProcess.kill("SIGTERM");
    }
  } catch {
    // ignore
  }
  currentAudioProcess = undefined;
}

function runShell(command: string, stdinText: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("bash", ["-lc", command], {
      stdio: ["pipe", "ignore", "pipe"],
      detached: true,
    });
    currentAudioProcess = child;

    let err = "";
    child.stderr.on("data", (d) => (err += String(d)));
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (currentAudioProcess === child) currentAudioProcess = undefined;
      if (signal === "SIGTERM") resolve();
      else if (code === 0) resolve();
      else reject(new Error(err || `TTS command failed (${code})`));
    });

    child.stdin.write(stdinText);
    child.stdin.end();
  });
}

async function speakWithPiper(text: string): Promise<void> {
  const modelPath = resolveMaybeRelative(CONFIG.model);
  const modelFlag = modelPath ? `--model ${JSON.stringify(modelPath)}` : "";
  const cmd = `${CONFIG.piperBin} ${modelFlag} --output-raw | ${CONFIG.playerCmd}`.trim();
  await runShell(cmd, text + "\n");
}

async function processQueue() {
  if (STATE.speaking || !STATE.enabled) return;
  const next = STATE.queue.shift();
  if (!next) return;

  STATE.speaking = true;
  try {
    await speakWithPiper(next);
    STATE.lastError = "";
  } catch (error) {
    STATE.lastError = error instanceof Error ? error.message : String(error);
  } finally {
    STATE.speaking = false;
    if (STATE.queue.length > 0) void processQueue();
  }
}

function flushStreamingBuffer(forceAll = false) {
  if (!STATE.streamBuffer.trim()) return;

  if (forceAll) {
    enqueue(STATE.streamBuffer);
    STATE.streamBuffer = "";
    return;
  }

  const { chunks, rest } = splitSpeakableChunks(STATE.streamBuffer);
  for (const c of chunks) enqueue(c);
  STATE.streamBuffer = rest;
}

function enqueuePriority(text: string) {
  const cleaned = addPausePunctuation(simplifyPathsForTts(normalizeMarkdownForTts(stripEmojis(text))))
    .replace(/\s+/g, " ")
    .replace(/\s+([,.;!?])/g, "$1")
    .trim();
  if (!cleaned) return;
  STATE.queue.unshift(cleaned);
  void processQueue();
}

function maybeSpeakToolMarker(toolCallId: string, toolName: string) {
  if (announcedToolCalls.has(toolCallId)) return;
  announcedToolCalls.add(toolCallId);
  markerProtectUntil = Date.now() + MARKER_PROTECT_MS;
  enqueuePriority(`Using tool ${toolName}.`);
}

export default function (pi: ExtensionAPI) {
  loadConfig();

  pi.registerCommand("tts", {
    description: "TTS control: /tts on | /tts off | /tts status | /tts reload | /tts test | /tts marker <name>",
    handler: async (args, ctx) => {
      const raw = (args || "").trim();
      const arg = raw.toLowerCase();
      if (arg === "on") STATE.enabled = true;
      else if (arg === "off") STATE.enabled = false;
      else if (arg === "reload") loadConfig();
      else if (arg === "test") enqueue("This is a TTS test from Pi.");
      else if (arg.startsWith("marker")) {
        const name = raw.slice("marker".length).trim() || "test";
        enqueuePriority(`Using tool ${name}.`);
      }

      if (arg === "off") {
        STATE.queue = [];
        STATE.streamBuffer = "";
        stopCurrentAudio();
      }

      if (arg === "status") {
        ctx.ui.notify(
          `TTS ${STATE.enabled ? "on" : "off"} | model=${resolveMaybeRelative(CONFIG.model) || "(default)"} | minChars=${CONFIG.minChars} | debounceMs=${CONFIG.debounceMs} | interruptOnNewMessage=${CONFIG.interruptOnNewMessage ? "yes" : "no"} | simplifyPathsForTts=${CONFIG.simplifyPathsForTts ? "yes" : "no"} | pathTailSegments=${CONFIG.pathTailSegments} | maxPathLength=${CONFIG.maxPathLength} | speakToolMarkers=${CONFIG.speakToolMarkers ? "yes" : "no"} | queue=${STATE.queue.length} | error=${STATE.lastError || "none"}`,
          "info",
        );
        return;
      }

      ctx.ui.notify(`TTS ${STATE.enabled ? "on" : "off"}`, "info");
    },
  });

  pi.registerTool({
    name: "tts_toggle",
    label: "TTS Toggle",
    description: "Enable or disable text-to-speech",
    parameters: Type.Object({ enabled: Type.Boolean() }),
    async execute(_toolCallId, params) {
      STATE.enabled = params.enabled;
      if (!STATE.enabled) {
        STATE.queue = [];
        STATE.streamBuffer = "";
        stopCurrentAudio();
      }
      return {
        content: [{ type: "text", text: `TTS ${STATE.enabled ? "enabled" : "disabled"}.` }],
      };
    },
  });

  pi.on("tool_call", async (event) => {
    if (!STATE.enabled || !CONFIG.speakToolMarkers) return;
    maybeSpeakToolMarker(event.toolCallId, event.toolName);
  });

  pi.on("tool_execution_start", async (event) => {
    if (!STATE.enabled || !CONFIG.speakToolMarkers) return;
    maybeSpeakToolMarker(event.toolCallId, event.toolName);
  });

  pi.on("tool_execution_end", async (event) => {
    announcedToolCalls.delete(event.toolCallId);
  });

  pi.on("message_start", async (event) => {
    if (event.message.role !== "assistant") return;
    if (CONFIG.interruptOnNewMessage && Date.now() > markerProtectUntil) {
      STATE.queue = [];
      stopCurrentAudio();
    }
    STATE.streamBuffer = "";
    STATE.fullTextSeen = "";
    if (debounceTimer) clearTimeout(debounceTimer);
  });

  pi.on("message_update", async (event) => {
    if (!STATE.enabled) return;
    if (event.message.role !== "assistant") return;

    const full = extractText(event.message);
    if (!full) return;

    let delta = "";
    if (full.startsWith(STATE.fullTextSeen)) {
      delta = full.slice(STATE.fullTextSeen.length);
    } else {
      delta = full;
      STATE.streamBuffer = "";
    }

    STATE.fullTextSeen = full;
    STATE.streamBuffer += delta;

    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => flushStreamingBuffer(false), CONFIG.debounceMs);
  });

  pi.on("message_end", async (event) => {
    if (!STATE.enabled) return;
    if (event.message.role !== "assistant") return;
    if (debounceTimer) clearTimeout(debounceTimer);
    flushStreamingBuffer(true);
  });
}
