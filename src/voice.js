import { execFile } from "node:child_process"
import { mkdir, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)

const AUDIO_EXTENSIONS = [".ogg", ".oga", ".opus", ".mp3", ".wav", ".m4a", ".webm", ".flac"]

/** True when the attachment looks like audio we can transcribe. */
export function isAudioAttachment(attachment) {
  const type = String(attachment?.contentType ?? "").toLowerCase()
  if (type.startsWith("audio/")) return true
  const name = String(attachment?.name ?? "").toLowerCase()
  return AUDIO_EXTENSIONS.some((ext) => name.endsWith(ext))
}

/** First audio attachment that fits the configured size limit, or null. */
export function pickAudioAttachment(message, maxBytes) {
  if (!message?.attachments?.size) return null
  for (const attachment of message.attachments.values()) {
    if (!isAudioAttachment(attachment)) continue
    if (typeof attachment.size === "number" && attachment.size > maxBytes) continue
    return attachment
  }
  return null
}

/** Strip markdown, code and emoji so a TTS engine reads something natural. */
export function cleanForSpeech(text) {
  return String(text ?? "")
    .replace(/```[\s\S]*?```/g, " Code block omitted. ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, " link ")
    .replace(/[*_~#>|]/g, " ")
    .replace(/\p{Extended_Pictographic}/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
}

async function downloadToFile(url, dest, maxBytes) {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`download failed with HTTP ${response.status}`)
  const declared = Number(response.headers.get("content-length") ?? 0)
  if (declared && declared > maxBytes) {
    throw new Error(`file is larger than the ${Math.round(maxBytes / 1024 / 1024)} MB limit`)
  }
  const chunks = []
  let total = 0
  for await (const chunk of response.body) {
    total += chunk.length
    if (total > maxBytes) throw new Error(`file is larger than the ${Math.round(maxBytes / 1024 / 1024)} MB limit`)
    chunks.push(chunk)
  }
  await writeFile(dest, Buffer.concat(chunks))
}

async function audioDurationSeconds(file) {
  const { stdout } = await execFileAsync(
    "ffprobe",
    ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file],
    { timeout: 30_000 },
  )
  const value = Number.parseFloat(String(stdout).trim())
  return Number.isFinite(value) ? value : null
}

function tempPaths(config, suffix) {
  const dir = config.voiceTempDir || path.join(os.tmpdir(), "opencode", "voice")
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}${suffix}`
  return { dir, file: path.join(dir, id) }
}

/**
 * Download a Discord audio attachment, transcode it and run speech-to-text.
 * Returns the transcript ("" when nothing intelligible was heard).
 */
export async function transcribeAttachment({ url, config }) {
  if (!config.whisperModel) throw new Error("WHISPER_MODEL is not configured")
  const source = tempPaths(config, ".audio")
  const wav = tempPaths(config, ".wav")
  await mkdir(source.dir, { recursive: true })
  try {
    await downloadToFile(url, source.file, config.voiceMaxBytes)
    const duration = await audioDurationSeconds(source.file)
    if (duration !== null && duration > config.voiceMaxSeconds) {
      throw new Error(`audio is longer than the ${config.voiceMaxSeconds}s limit`)
    }
    await execFileAsync(
      "ffmpeg",
      ["-y", "-hide_banner", "-loglevel", "error", "-i", source.file, "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", wav.file],
      { timeout: 120_000, maxBuffer: 1 << 20 },
    )
    const args = [
      "-m",
      config.whisperModel,
      "-f",
      wav.file,
      "-nt",
      "-np",
      "-t",
      String(config.whisperThreads),
    ]
    if (config.voiceLanguage && config.voiceLanguage !== "auto") args.push("-l", config.voiceLanguage)
    const { stdout } = await execFileAsync(config.whisperBin, args, {
      timeout: config.voiceTimeoutMs,
      maxBuffer: 8 << 20,
    })
    const text = String(stdout).replace(/\s+/g, " ").trim()
    if (!text || /^\[[^\]]*\]$/.test(text)) return ""
    return text
  } finally {
    await Promise.allSettled([rm(source.file, { force: true }), rm(wav.file, { force: true })])
  }
}

/**
 * Render text to a Discord-friendly OGG/Opus file. Returns the path; the
 * caller is responsible for deleting it after upload.
 */
export async function synthesizeSpeech({ text, config }) {
  if (!config.piperModel) throw new Error("PIPER_MODEL is not configured")
  const spoken = cleanForSpeech(text).slice(0, config.ttsMaxChars)
  if (spoken.length < 2) return null

  const wav = tempPaths(config, ".wav")
  const txt = tempPaths(config, ".txt")
  const ogg = tempPaths(config, ".ogg")
  await mkdir(wav.dir, { recursive: true })
  try {
    await writeFile(txt.file, `${spoken}\n`)
    await execFileAsync(config.piperBin, ["-m", config.piperModel, "-i", txt.file, "-f", wav.file], {
      timeout: 120_000,
      maxBuffer: 1 << 20,
    })
    await execFileAsync(
      "ffmpeg",
      ["-y", "-hide_banner", "-loglevel", "error", "-i", wav.file, "-c:a", "libopus", "-b:a", "48k", "-ar", "48000", "-ac", "1", ogg.file],
      { timeout: 120_000, maxBuffer: 1 << 20 },
    )
    return ogg.file
  } catch (err) {
    await rm(ogg.file, { force: true }).catch(() => {})
    throw err
  } finally {
    await Promise.allSettled([rm(wav.file, { force: true }), rm(txt.file, { force: true })])
  }
}
