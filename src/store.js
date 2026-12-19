import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import path from "node:path"

/**
 * Small JSON-backed mapping between Discord channels and OpenCode sessions.
 *
 * shape:
 *   channels: { [channelId]: sessionId }
 *   sessions: { [sessionId]: { channelID, directory, title } }
 *   voice: { [channelId]: boolean } — per-channel spoken-reply toggle
 */
export class Store {
  constructor(file) {
    this.file = file
    this.data = { channels: {}, sessions: {}, voice: {} }
    this.#load()
  }

  #load() {
    if (!existsSync(this.file)) return
    try {
      const parsed = JSON.parse(readFileSync(this.file, "utf8"))
      this.data.channels = parsed.channels ?? {}
      this.data.sessions = parsed.sessions ?? {}
      this.data.voice = parsed.voice ?? {}
    } catch (err) {
      throw new Error(`Could not read state file ${this.file}: ${err.message}`)
    }
  }

  save() {
    mkdirSync(path.dirname(this.file), { recursive: true })
    const tmp = `${this.file}.tmp`
    writeFileSync(tmp, JSON.stringify(this.data, null, 2))
    renameSync(tmp, this.file)
  }

  bind(channelId, session) {
    const id = session.id
    this.data.channels[channelId] = id
    this.data.sessions[id] = {
      channelID: channelId,
      directory: session.directory ?? null,
      title: session.title ?? null,
    }
    this.save()
  }

  unbindChannel(channelId) {
    const sessionId = this.data.channels[channelId] ?? null
    delete this.data.channels[channelId]
    if (sessionId) delete this.data.sessions[sessionId]
    this.save()
    return sessionId
  }

  channelForSession(sessionId) {
    return this.data.sessions[sessionId]?.channelID ?? null
  }

  sessionForChannel(channelId) {
    const sessionId = this.data.channels[channelId]
    if (!sessionId) return null
    const s = this.data.sessions[sessionId] ?? {}
    return { id: sessionId, channelID: channelId, directory: s.directory ?? null, title: s.title ?? null }
  }

  getSession(sessionId) {
    const s = this.data.sessions[sessionId]
    return s ? { id: sessionId, ...s } : null
  }

  sessions() {
    return Object.entries(this.data.sessions).map(([id, s]) => ({ id, ...s }))
  }

  updateSession(sessionId, patch) {
    const current = this.data.sessions[sessionId]
    if (!current) return
    this.data.sessions[sessionId] = { ...current, ...patch }
    this.save()
  }

  voiceReplyEnabled(channelId, fallback = true) {
    const value = this.data.voice?.[channelId]
    return typeof value === "boolean" ? value : fallback
  }

  setVoiceReply(channelId, enabled) {
    this.data.voice ??= {}
    this.data.voice[channelId] = Boolean(enabled)
    this.save()
  }
}
