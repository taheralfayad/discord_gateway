import os from "node:os"
import path from "node:path"

function parseList(value) {
  return (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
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
  const streamThrottleMs = Number(env.STREAM_THROTTLE_MS || 1200)
  const textChunkLimit = Math.min(Math.max(Number(env.TEXT_CHUNK_LIMIT || 1900), 500), 2000)

  return {
    discordToken: env.DISCORD_TOKEN,
    discordGuildId: env.DISCORD_GUILD_ID || null,
    allowedUsers: new Set(allowedUsers),
    allowedGuilds: new Set(parseList(env.ALLOWED_GUILDS)),
    notifyChannelId: env.NOTIFY_CHANNEL_ID || null,
    defaultDirectory: path.resolve(expandHome(env.DEFAULT_DIRECTORY || process.cwd())),
    allowedRoots: allowedRoots.length > 0 ? allowedRoots : null,
    stateFile: path.resolve(env.STATE_FILE || "data/state.json"),
    opencodeUrl: env.OPENCODE_URL || null,
    opencodeToken: env.OPENCODE_TOKEN || null,
    streamThrottleMs: Number.isFinite(streamThrottleMs) ? streamThrottleMs : 1200,
    textChunkLimit: Number.isFinite(textChunkLimit) ? textChunkLimit : 1900,
  }
}
