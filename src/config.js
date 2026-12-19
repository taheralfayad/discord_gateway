import os from "node:os"
import path from "node:path"

function parseList(value) {
  return (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
}

function parseBool(value, fallback = false) {
  if (value === undefined || value === null || value === "") return fallback
  return /^(1|true|yes|on)$/i.test(String(value).trim())
}

function positiveNumber(value, fallback) {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

function parseReplyMode(value) {
  const mode = String(value ?? "all").trim().toLowerCase()
  if (!["all", "mention", "smart"].includes(mode)) {
    throw new Error("REPLY_MODE must be one of: all, mention, smart")
  }
  return mode
}

function parseModel(value, fallback = "opencode/deepseek-v4.1-flash-free") {
  const raw = String(value || fallback).trim()
  const slash = raw.indexOf("/")
  if (slash <= 0 || slash === raw.length - 1) {
    return { providerID: "opencode", id: raw }
  }
  return { providerID: raw.slice(0, slash), id: raw.slice(slash + 1) }
}

export function expandHome(value) {
  if (value === "~") return os.homedir()
  if (value.startsWith("~/")) return path.join(os.homedir(), value.slice(1))
  return value
}

export function loadConfig(env = process.env) {
  if (!env.DISCORD_TOKEN) {
    throw new Error("Missing required environment variable: DISCORD_TOKEN")
  }

  const allowedUsers = parseList(env.ALLOWED_USERS)
  if (allowedUsers.length === 0) {
    throw new Error(
      "ALLOWED_USERS must contain at least one Discord user ID. This allowlist is mandatory: anyone able to approve permissions can run commands as your host user.",
    )
  }

  const allowedRoots = parseList(env.ALLOWED_DIRECTORIES).map((p) => path.resolve(expandHome(p)))
  const allowedBots = parseList(env.ALLOWED_BOTS)
  const streamThrottleMs = Number(env.STREAM_THROTTLE_MS || 1200)
  const textChunkLimit = Math.min(Math.max(Number(env.TEXT_CHUNK_LIMIT || 1900), 500), 2000)
  const replyMode = parseReplyMode(env.REPLY_MODE)
  const replyGateModel = parseModel(env.REPLY_GATE_MODEL)
  const replyGateContextMessages = Math.min(
    Math.max(Math.floor(Number(env.REPLY_GATE_CONTEXT_MESSAGES || 12)), 2),
    25,
  )

  const voiceEnabled = parseBool(env.VOICE_ENABLED, false)
  const ttsEnabled = parseBool(env.TTS_ENABLED, false)
  const whisperModel = env.WHISPER_MODEL ? path.resolve(expandHome(env.WHISPER_MODEL)) : null
  const piperModel = env.PIPER_MODEL ? path.resolve(expandHome(env.PIPER_MODEL)) : null

  if (voiceEnabled && !whisperModel) {
    throw new Error("VOICE_ENABLED requires WHISPER_MODEL (path to a whisper.cpp ggml model)")
  }
  if (ttsEnabled && !piperModel) {
    throw new Error("TTS_ENABLED requires PIPER_MODEL (path to a piper .onnx voice)")
  }

  return {
    discordToken: env.DISCORD_TOKEN,
    discordGuildId: env.DISCORD_GUILD_ID || null,
    allowedUsers: new Set(allowedUsers),
    allowedBots: new Set(allowedBots),
    allowedGuilds: new Set(parseList(env.ALLOWED_GUILDS)),
    notifyChannelId: env.NOTIFY_CHANNEL_ID || null,
    defaultDirectory: path.resolve(expandHome(env.DEFAULT_DIRECTORY || process.cwd())),
    allowedRoots: allowedRoots.length > 0 ? allowedRoots : null,
    stateFile: path.resolve(env.STATE_FILE || "data/state.json"),
    opencodeUrl: env.OPENCODE_URL || null,
    opencodeToken: env.OPENCODE_TOKEN || null,
    opencodePassword: env.OPENCODE_PASSWORD || null,
    streamThrottleMs: Number.isFinite(streamThrottleMs) ? streamThrottleMs : 1200,
    textChunkLimit: Number.isFinite(textChunkLimit) ? textChunkLimit : 1900,

    replyMode,
    replyGateModel,
    replyGateTimeoutMs: positiveNumber(env.REPLY_GATE_TIMEOUT_MS, 15_000),
    replyGateContextMessages: Number.isFinite(replyGateContextMessages) ? replyGateContextMessages : 12,
    replyGateFailOpen: parseBool(env.REPLY_GATE_FAIL_OPEN, false),

    voiceEnabled,
    whisperBin: expandHome(env.WHISPER_BIN || "whisper-cli"),
    whisperModel,
    whisperThreads: positiveNumber(env.WHISPER_THREADS, 8),
    voiceLanguage: env.VOICE_LANGUAGE || "en",
    voiceMaxBytes: positiveNumber(env.VOICE_MAX_BYTES, 25 * 1024 * 1024),
    voiceMaxSeconds: positiveNumber(env.VOICE_MAX_SECONDS, 300),
    voiceTimeoutMs: positiveNumber(env.VOICE_TIMEOUT_MS, 180_000),
    voiceTempDir: path.resolve(expandHome(env.VOICE_TEMP_DIR || path.join(os.tmpdir(), "opencode", "voice"))),

    ttsEnabled,
    piperBin: expandHome(env.PIPER_BIN || "piper"),
    piperModel,
    ttsMaxChars: positiveNumber(env.TTS_MAX_CHARS, 1200),
  }
}
