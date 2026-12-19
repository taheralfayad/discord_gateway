import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags } from "discord.js"
import { rm } from "node:fs/promises"
import { FormManager } from "./form-manager.js"
import { previewInput, sleep, splitChunks, truncate } from "./format.js"
import { cleanForSpeech, synthesizeSpeech } from "./voice.js"

const EVENT_TYPES = [
  "session.text.delta",
  "session.text.ended",
  "session.tool.input.started",
  "session.tool.called",
  "session.tool.success",
  "session.tool.failed",
  "session.execution.failed",
  "permission.asked",
  "permission.replied",
  "form.created",
  "form.replied",
  "form.cancelled",
]

/**
 * Translates OpenCode server events into Discord messages and turns Discord
 * interactions back into OpenCode API calls.
 */
export class Bridge {
  constructor({ oc, discord, config, store, logger = console }) {
    this.oc = oc
    this.discord = discord
    this.config = config
    this.store = store
    this.logger = logger

    this.stopped = false
    /** `${sessionID}:${assistantMessageID}:${ordinal}` -> stream state */
    this.streams = new Map()
    /** toolCallID -> tool name */
    this.toolNames = new Map()
    /** `${sessionID}:${toolCallID}` -> Discord message */
    this.toolMessages = new Map()
    /** requestID -> { message, sessionID } */
    this.permissionMessages = new Map()
    /** channelID -> pending TTS chain */
    this.ttsQueues = new Map()

    this.forms = new FormManager({ bridge: this })
  }

  isAllowedUser(userId) {
    return this.config.allowedUsers.has(userId)
  }

  isAllowedBot(botId) {
    return this.config.allowedBots.has(botId)
  }

  isAllowedGuild(guildId) {
    if (this.config.allowedGuilds.size === 0) return true
    return Boolean(guildId) && this.config.allowedGuilds.has(guildId)
  }

  async getChannel(channelId) {
    if (!channelId) return null
    const channel = await this.discord.channels.fetch(channelId).catch(() => null)
    if (!channel || typeof channel.send !== "function") return null
    return channel
  }

  async channelForSession(sessionId) {
    const channelId = this.store.channelForSession(sessionId) ?? this.config.notifyChannelId
    return this.getChannel(channelId)
  }

  stop() {
    this.stopped = true
  }

  // ---------------------------------------------------------------------------
  // Event stream
  // ---------------------------------------------------------------------------

  async start() {
    this.#loop().catch((err) => this.logger.error("[opencode] event loop crashed", err))
  }

  async #loop() {
    while (!this.stopped) {
      try {
        this.logger.log("[opencode] subscribing to events")
        for await (const event of this.oc.event.subscribe({ types: EVENT_TYPES })) {
          if (this.stopped) break
          try {
            await this.handleEvent(event)
          } catch (err) {
            this.logger.error("[opencode] event handler failed", event?.type, err)
          }
        }
      } catch (err) {
        if (!this.stopped) this.logger.error("[opencode] event stream error:", err?.message ?? err)
      }
      if (this.stopped) break
      await sleep(2000)
    }
  }

  async handleEvent(event) {
    const data = event.data
    switch (event.type) {
      case "server.connected":
        await this.resyncPending()
        break
      case "session.text.delta":
        this.#onTextDelta(data)
        break
      case "session.text.ended":
        await this.#onTextEnded(data)
        break
      case "session.tool.input.started":
        this.toolNames.set(data.id, data.name)
        break
      case "session.tool.called":
        await this.#onToolCalled(data)
        break
      case "session.tool.success":
      case "session.tool.failed":
        await this.#onToolFinished(event.type, data)
        break
      case "session.execution.failed":
        await this.#onExecutionFailed(data)
        break
      case "permission.asked":
        await this.#onPermissionAsked(data)
        break
      case "permission.replied":
        await this.#finalizePermission(data.requestID, data.reply, null)
        break
      case "form.created":
        await this.forms.onCreated(data.form)
        break
      case "form.replied":
        await this.forms.onReplied(data)
        break
      case "form.cancelled":
        await this.forms.onCancelled(data)
        break
      default:
        break
    }
  }

  /** Re-read pending permissions and forms after a (re)connect. */
  async resyncPending() {
    for (const session of this.store.sessions()) {
      let pendingPermissions = []
      try {
        pendingPermissions = await this.oc.permission.list({ sessionID: session.id })
      } catch (err) {
        this.logger.warn(`[resync] permissions for ${session.id}: ${err?.message ?? err}`)
      }
      const pendingIds = new Set(pendingPermissions.map((p) => p.id))
      for (const p of pendingPermissions) await this.#onPermissionAsked(p)
      for (const [requestId, posted] of [...this.permissionMessages]) {
        if (posted.sessionID === session.id && !pendingIds.has(requestId)) {
          await this.#finalizePermission(requestId, "resolved while disconnected", null)
        }
      }

      let pendingForms = []
      try {
        pendingForms = await this.oc.session.form.list({ sessionID: session.id })
      } catch (err) {
        this.logger.warn(`[resync] forms for ${session.id}: ${err?.message ?? err}`)
      }
      for (const form of pendingForms) await this.forms.onCreated(form)
      await this.forms.onResync(session.id, pendingForms)
    }
  }

  // ---------------------------------------------------------------------------
  // Assistant text streaming
  // ---------------------------------------------------------------------------

  #streamKey(data) {
    return `${data.sessionID}:${data.assistantMessageID}:${data.ordinal}`
  }

  #onTextDelta(data) {
    const channelId = this.store.channelForSession(data.sessionID)
    if (!channelId) return
    const key = this.#streamKey(data)
    let stream = this.streams.get(key)
    if (!stream) {
      stream = {
        channelId,
        text: "",
        messages: [],
        ended: false,
        timer: null,
        flushing: false,
        dirty: false,
      }
      this.streams.set(key, stream)
    }
    stream.text += data.delta
    stream.dirty = true
    if (!stream.timer && !stream.ended) {
      stream.timer = setTimeout(() => {
        stream.timer = null
        this.#flushStream(stream).catch((err) => this.logger.warn("[stream] flush failed", err?.message ?? err))
      }, this.config.streamThrottleMs)
    }
  }

  async #onTextEnded(data) {
    const key = this.#streamKey(data)
    const channelId = this.store.channelForSession(data.sessionID)
    const stream = this.streams.get(key) ?? {
      channelId,
      text: "",
      messages: [],
      ended: false,
      timer: null,
      flushing: false,
      dirty: false,
    }
    this.streams.delete(key)
    if (stream.timer) {
      clearTimeout(stream.timer)
      stream.timer = null
    }
    if (!stream.channelId) return
    if (typeof data.text === "string") stream.text = data.text
    stream.ended = true
    stream.dirty = true
    await this.#flushStream(stream)
    this.#queueSpeech(stream.channelId, data.text ?? stream.text)
  }

  // ---------------------------------------------------------------------------
  // Spoken replies (text-to-speech)
  // ---------------------------------------------------------------------------

  #queueSpeech(channelId, text) {
    if (!this.config.ttsEnabled) return
    if (!this.store.voiceReplyEnabled(channelId, true)) return
    if (!cleanForSpeech(text)) return
    const previous = this.ttsQueues.get(channelId) ?? Promise.resolve()
    const current = previous
      .then(() => this.#speak(channelId, text))
      .catch((err) => this.logger.warn("[tts] spoken reply failed:", err?.message ?? err))
    this.ttsQueues.set(channelId, current)
    current.finally(() => {
      if (this.ttsQueues.get(channelId) === current) this.ttsQueues.delete(channelId)
    })
  }

  async #speak(channelId, text) {
    const file = await synthesizeSpeech({ text, config: this.config })
    if (!file) return
    try {
      const channel = await this.getChannel(channelId)
      if (!channel) return
      await channel.send({ files: [{ attachment: file, name: "reply.ogg" }] })
    } finally {
      await rm(file, { force: true }).catch(() => {})
    }
  }

  async #flushStream(stream) {
    if (stream.flushing) {
      stream.dirty = true
      return
    }
    stream.flushing = true
    stream.dirty = true
    try {
      while (stream.dirty) {
        stream.dirty = false
        const chunks = splitChunks(stream.text, this.config.textChunkLimit)
        if (chunks.length === 0) continue
        const channel = await this.getChannel(stream.channelId)
        if (!channel) return
        for (let i = 0; i < chunks.length; i++) {
          const existing = stream.messages[i]
          if (existing) {
            if (existing.content !== chunks[i]) {
              await existing.edit(chunks[i]).catch((err) => {
                if (!stream.dirty) stream.dirty = true
                this.logger.warn("[stream] edit failed:", err?.message ?? err)
              })
            }
          } else {
            const message = await channel.send(chunks[i]).catch((err) => {
              this.logger.warn("[stream] send failed:", err?.message ?? err)
              return null
            })
            if (!message) return
            stream.messages[i] = message
          }
        }
      }
    } finally {
      stream.flushing = false
    }
  }

  // ---------------------------------------------------------------------------
  // Tool activity
  // ---------------------------------------------------------------------------

  async #onToolCalled(data) {
    const channelId = this.store.channelForSession(data.sessionID)
    const channel = await this.getChannel(channelId)
    if (!channel) return
    const name = this.toolNames.get(data.id) ?? "tool"
    const input = previewInput(data.input, 300)
    const content = truncate(`🔧 **${name}**\n\`\`\`json\n${input}\n\`\`\``, 2000)
    const message = await channel.send(content).catch((err) => {
      this.logger.warn("[tools] could not post tool call:", err?.message ?? err)
      return null
    })
    if (message) this.toolMessages.set(`${data.sessionID}:${data.id}`, message)
  }

  async #onToolFinished(type, data) {
    const key = `${data.sessionID}:${data.id}`
    const name = this.toolNames.get(data.id) ?? "tool"
    this.toolNames.delete(data.id)
    const message = this.toolMessages.get(key)
    this.toolMessages.delete(key)

    if (!message) {
      const channelId = this.store.channelForSession(data.sessionID)
      const channel = await this.getChannel(channelId)
      if (!channel) return
      const mark = type === "session.tool.success" ? "✅" : "❌"
      await channel.send(`🔧 **${name}** ${mark}`).catch(() => {})
      return
    }

    const suffix =
      type === "session.tool.success" ? "✅ done" : `❌ ${truncate(data.error?.message ?? "failed", 500)}`
    await message
      .edit({ content: truncate(`${message.content}\n${suffix}`, 2000) })
      .catch((err) => this.logger.warn("[tools] could not update tool message:", err?.message ?? err))
  }

  async #onExecutionFailed(data) {
    const channel = await this.getChannel(this.store.channelForSession(data.sessionID))
    if (!channel) return
    const err = data.error ?? {}
    await channel
      .send(truncate(`❌ **Session execution failed**\n${err.message ?? "Unknown error"}`, 2000))
      .catch(() => {})
  }

  // ---------------------------------------------------------------------------
  // Permissions
  // ---------------------------------------------------------------------------

  async #onPermissionAsked(request) {
    if (this.permissionMessages.has(request.id)) return
    const channel = await this.channelForSession(request.sessionID)
    if (!channel) {
      this.logger.warn(`[permission] no Discord channel for session ${request.sessionID}`)
      return
    }
    const session = this.store.getSession(request.sessionID)
    const lines = ["🔐 **Permission request**", `Action: \`${request.action}\``]
    if (Array.isArray(request.resources) && request.resources.length > 0) {
      lines.push("Resources:")
      for (const resource of request.resources) {
        lines.push(`• \`${truncate(String(resource).replaceAll("`", "'"), 500)}\``)
      }
    }
    if (request.message) lines.push(`Message: ${truncate(request.message, 500)}`)
    lines.push(`Session: \`${request.sessionID}\`${session?.title ? ` — ${truncate(session.title, 100)}` : ""}`)

    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`perm:${request.sessionID}:${request.id}:once`)
        .setLabel("Allow once")
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId(`perm:${request.sessionID}:${request.id}:always`)
        .setLabel("Allow always")
        .setStyle(ButtonStyle.Primary),
      new ButtonBuilder()
        .setCustomId(`perm:${request.sessionID}:${request.id}:reject`)
        .setLabel("Reject")
        .setStyle(ButtonStyle.Danger),
    )

    const message = await channel
      .send({ content: truncate(lines.join("\n"), 2000), components: [row] })
      .catch((err) => {
        this.logger.warn("[permission] could not post request:", err?.message ?? err)
        return null
      })
    if (message) this.permissionMessages.set(request.id, { message, sessionID: request.sessionID })
  }

  async #finalizePermission(requestId, reply, userId) {
    const posted = this.permissionMessages.get(requestId)
    if (!posted) return
    // Remove first so racing callers (button handler + permission.replied event) edit once.
    this.permissionMessages.delete(requestId)
    const who = userId ? ` by <@${userId}>` : ""
    const updated = truncate(`${posted.message.content}\n\n→ **${reply}**${who}`, 2000)
    await posted.message
      .edit({ content: updated, components: [] })
      .catch((err) => this.logger.warn("[permission] could not update message:", err?.message ?? err))
  }

  async handlePermissionInteraction(interaction) {
    const [, sessionID, requestID, decision] = interaction.customId.split(":")
    if (!sessionID || !requestID || !["once", "always", "reject"].includes(decision)) return
    await interaction.deferUpdate()
    try {
      await this.oc.permission.reply({ sessionID, requestID, decision })
      await this.#finalizePermission(requestID, decision, interaction.user.id)
    } catch (err) {
      await interaction
        .followUp({
          content: truncate(`Could not send decision: ${err?.message ?? err}`, 2000),
          flags: MessageFlags.Ephemeral,
        })
        .catch(() => {})
    }
  }
}
