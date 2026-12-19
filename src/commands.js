import { statSync } from "node:fs"
import path from "node:path"
import { MessageFlags, SlashCommandBuilder } from "discord.js"
import { expandHome } from "./config.js"
import { truncate } from "./format.js"

export const commandData = [
  new SlashCommandBuilder()
    .setName("new")
    .setDescription("Create a new OpenCode session and bind it here")
    .addStringOption((o) =>
      o
        .setName("directory")
        .setDescription("Project directory: absolute, ~/..., or relative to DEFAULT_DIRECTORY")
        .setRequired(false),
    )
    .addStringOption((o) => o.setName("title").setDescription("Optional session title").setRequired(false))
    .addBooleanOption((o) =>
      o
        .setName("direct")
        .setDescription("Reply directly in this channel instead of creating a thread")
        .setRequired(false),
    ),
  new SlashCommandBuilder()
    .setName("attach")
    .setDescription("Bind a new thread or this channel to an existing OpenCode session")
    .addStringOption((o) =>
      o
        .setName("session_id")
        .setDescription("Session ID (see /sessions)")
        .setRequired(true)
        .setAutocomplete(false),
    )
    .addBooleanOption((o) =>
      o
        .setName("direct")
        .setDescription("Reply directly in this channel instead of creating a thread")
        .setRequired(false),
    ),
  new SlashCommandBuilder().setName("sessions").setDescription("List recent OpenCode sessions"),
  new SlashCommandBuilder().setName("status").setDescription("Show the OpenCode session bound to this channel"),
  new SlashCommandBuilder().setName("abort").setDescription("Interrupt the agent in the bound session"),
  new SlashCommandBuilder().setName("detach").setDescription("Unbind this channel from its OpenCode session"),
  new SlashCommandBuilder()
    .setName("voice")
    .setDescription("Turn spoken replies on or off for this channel")
    .addStringOption((o) =>
      o
        .setName("mode")
        .setDescription("on or off (omit to check the current state)")
        .setRequired(false)
        .addChoices({ name: "on", value: "on" }, { name: "off", value: "off" }),
    ),
].map((command) => command.toJSON())

function isInside(root, target) {
  const rel = path.relative(root, target)
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))
}

export function resolveNewDirectory(input, config) {
  let dir = (input ?? "").trim()
  if (!dir) dir = config.defaultDirectory
  if (dir === "~" || dir.startsWith("~/")) dir = expandHome(dir)
  else if (!path.isAbsolute(dir)) dir = path.resolve(config.defaultDirectory, dir)
  dir = path.resolve(dir)

  if (config.allowedRoots && !config.allowedRoots.some((root) => isInside(root, dir))) {
    return { error: `Directory is outside ALLOWED_DIRECTORIES: \`${dir}\`` }
  }
  let stat
  try {
    stat = statSync(dir)
  } catch {
    return { error: `Directory does not exist: \`${dir}\`` }
  }
  if (!stat.isDirectory()) return { error: `Not a directory: \`${dir}\`` }
  return { directory: dir }
}

function threadName(name, fallback) {
  const cleaned = String(name ?? "")
    .replace(/\s+/g, " ")
    .trim()
  return truncate(cleaned || fallback, 100)
}

/**
 * Bind `channelId` to `session`. Creates a new thread when called from a
 * regular channel; binds the current thread/channel when thread creation is
 * not possible.
 */
async function bindToThread(channel, session, bridge, { direct = false } = {}) {
  if (channel.isThread() || direct) {
    bridge.store.bind(channel.id, session)
    return { channelId: channel.id, createdThread: false, direct }
  }
  if (typeof channel.threads?.create === "function") {
    try {
      const thread = await channel.threads.create({
        name: threadName(session.title, `OpenCode ${session.id.slice(0, 12)}`),
        autoArchiveDuration: 1440,
        reason: `OpenCode session ${session.id}`,
      })
      bridge.store.bind(thread.id, session)
      return { channelId: thread.id, createdThread: true, direct }
    } catch (err) {
      bridge.logger.warn("[commands] could not create thread, binding channel instead:", err?.message ?? err)
    }
  }
  bridge.store.bind(channel.id, session)
  return { channelId: channel.id, createdThread: false, direct }
}

function boundMention(interaction, targetChannelId) {
  return targetChannelId === interaction.channelId ? "this channel" : `<#${targetChannelId}>`
}

const handlers = {
  async new(interaction, ctx) {
    const { oc, bridge, config } = ctx
    const existing = bridge.store.sessionForChannel(interaction.channelId)
    if (existing) {
      return `This channel is already bound to \`${existing.id}\`. Use \`/detach\` first.`
    }

    const directoryInput = interaction.options.getString("directory")
    const titleInput = interaction.options.getString("title")?.trim() || undefined
    const resolved = resolveNewDirectory(directoryInput, config)
    if (resolved.error) return resolved.error

    const session = await oc.session.create({
      title: titleInput,
      location: { directory: resolved.directory },
    })
    const bound = {
      id: session.id,
      directory: resolved.directory,
      title: session.title ?? titleInput ?? null,
    }
    const channel = await bridge.getChannel(interaction.channelId)
    if (!channel) return "Could not access this Discord channel."

    const direct = interaction.options.getBoolean("direct") ?? false
    const { channelId, createdThread } = await bindToThread(channel, bound, bridge, { direct })
    const where = boundMention(interaction, channelId)
    const note = createdThread
      ? ""
      : direct
        ? " (bound this channel directly as requested)"
        : " (bound this channel directly; give me Manage Threads to create a thread per session)"
    return `✅ Created session \`${session.id}\` in \`${resolved.directory}\`.\nBound to ${where}.${note}\nSend a message there to talk to the agent.`
  },

  async attach(interaction, ctx) {
    const { oc, bridge } = ctx
    const sessionId = interaction.options.getString("session_id", true).trim()
    const existing = bridge.store.sessionForChannel(interaction.channelId)
    if (existing) {
      return `This channel is already bound to \`${existing.id}\`. Use \`/detach\` first.`
    }

    const session = await oc.session.get({ sessionID: sessionId })
    const bound = {
      id: session.id,
      directory: session.location?.directory ?? null,
      title: session.title ?? null,
    }
    const channel = await bridge.getChannel(interaction.channelId)
    if (!channel) return "Could not access this Discord channel."

    const direct = interaction.options.getBoolean("direct") ?? false
    const { channelId, createdThread } = await bindToThread(channel, bound, bridge, { direct })
    const where = boundMention(interaction, channelId)
    const note = createdThread
      ? ""
      : direct
        ? " (bound this channel directly as requested)"
        : " (bound this channel directly)"
    return `✅ Bound ${where} to session \`${session.id}\`${bound.title ? ` — ${truncate(bound.title, 100)}` : ""}.${note}\nSend a message there to continue the session.`
  },

  async sessions(interaction, ctx) {
    const { oc } = ctx
    const response = await oc.session.list({ limit: 15, order: "desc" })
    const sessions = response?.data ?? []
    if (sessions.length === 0) return "No OpenCode sessions found."

    const lines = ["Recent OpenCode sessions:", ""]
    for (const s of sessions) {
      const title = truncate(String(s.title ?? "(untitled)").replaceAll("`", "'"), 80)
      const dir = truncate(String(s.location?.directory ?? "?").replaceAll("`", "'"), 100)
      const updated = s.time?.updated ? ` — <t:${Math.floor(s.time.updated / 1000)}:R>` : ""
      lines.push(`• \`${s.id}\` — ${title} — \`${dir}\`${updated}`)
    }
    return truncate(lines.join("\n"), 2000)
  },

  async status(interaction, ctx) {
    const { oc, bridge } = ctx
    const bound = bridge.store.sessionForChannel(interaction.channelId)
    if (!bound) return "No OpenCode session is bound to this channel. Use `/new` or `/attach`."

    const [permissions, forms] = await Promise.all([
      oc.permission.list({ sessionID: bound.id }).catch(() => null),
      oc.session.form.list({ sessionID: bound.id }).catch(() => null),
    ])
    const lines = [
      `**Session** \`${bound.id}\``,
      `Title: ${bound.title ? truncate(bound.title, 200) : "(untitled)"}`,
      `Directory: \`${bound.directory ?? "unknown"}\``,
    ]
    if (permissions) lines.push(`Pending permission requests: ${permissions.length}`)
    if (forms) lines.push(`Pending forms/questions: ${forms.length}`)
    return truncate(lines.join("\n"), 2000)
  },

  async abort(interaction, ctx) {
    const { oc, bridge } = ctx
    const bound = bridge.store.sessionForChannel(interaction.channelId)
    if (!bound) return "No OpenCode session is bound to this channel."
    const result = await oc.session.interrupt({ sessionID: bound.id })
    return result?.interrupted ? `⏹️ Interrupt requested for \`${bound.id}\`.` : "Nothing is currently running in this session."
  },

  async detach(interaction, ctx) {
    const { bridge } = ctx
    const removed = bridge.store.unbindChannel(interaction.channelId)
    if (!removed) return "This channel is not bound to a session."
    return `🔓 Unbound this channel from session \`${removed}\`. The session itself still exists; use \`/attach ${removed}\` to reconnect.`
  },

  async voice(interaction, ctx) {
    const { bridge, config } = ctx
    const bound = bridge.store.sessionForChannel(interaction.channelId)
    if (!bound) return "No OpenCode session is bound to this channel. Use `/new` or `/attach`."
    if (!config.ttsEnabled) {
      return "Spoken replies are disabled in the gateway config (set TTS_ENABLED=1 and restart)."
    }
    const mode = interaction.options.getString("mode")?.toLowerCase()
    if (mode === "on" || mode === "off") {
      bridge.store.setVoiceReply(interaction.channelId, mode === "on")
    }
    const enabled = bridge.store.voiceReplyEnabled(interaction.channelId, true)
    return enabled
      ? "🔊 Spoken replies are **on** for this channel. Use `/voice mode:off` to turn them off."
      : "🔇 Spoken replies are **off** for this channel. Use `/voice mode:on` to turn them on."
  },
}

export async function handleCommand(interaction, ctx) {
  const { bridge, logger } = ctx
  if (!interaction.guildId || !bridge.isAllowedGuild(interaction.guildId)) {
    return interaction
      .reply({ content: "This bot is not enabled in this server.", flags: MessageFlags.Ephemeral })
      .catch(() => {})
  }
  if (!bridge.isAllowedUser(interaction.user.id)) {
    return interaction
      .reply({ content: "You are not authorized to control this agent.", flags: MessageFlags.Ephemeral })
      .catch(() => {})
  }

  const handler = handlers[interaction.commandName]
  if (!handler) return

  await interaction.deferReply({ flags: MessageFlags.Ephemeral })
  try {
    const output = await handler(interaction, ctx)
    await interaction.editReply({ content: truncate(output, 2000) })
  } catch (err) {
    logger.error(`[commands] /${interaction.commandName} failed`, err)
    await interaction
      .editReply({ content: truncate(`⚠️ ${err?.message ?? err}`, 2000) })
      .catch(() => {})
  }
}
