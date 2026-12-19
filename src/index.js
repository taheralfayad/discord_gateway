import { Client, Events, GatewayIntentBits, MessageFlags } from "discord.js"
import { OpenCode } from "@opencode/client"
import { Service } from "@opencode/client/service"
import { Bridge } from "./bridge.js"
import { commandData, handleCommand } from "./commands.js"
import { loadConfig } from "./config.js"
import { truncate } from "./format.js"
import { ReplyGate } from "./reply-gate.js"
import { Store } from "./store.js"
import { pickAudioAttachment, transcribeAttachment } from "./voice.js"

const logger = console

async function replyEphemeral(interaction, content) {
  const payload = { content: truncate(content, 2000), flags: MessageFlags.Ephemeral }
  try {
    if (interaction.replied || interaction.deferred) await interaction.followUp(payload)
    else await interaction.reply(payload)
  } catch {
    // Interaction may have expired.
  }
}

const messageQueues = new Map()

/** Serialize message handling per Discord channel so voice notes keep their order. */
async function runQueued(channelId, task) {
  const previous = messageQueues.get(channelId) ?? Promise.resolve()
  const current = previous.then(task, task)
  const settled = current.catch(() => {})
  messageQueues.set(channelId, settled)
  try {
    return await current
  } finally {
    if (messageQueues.get(channelId) === settled) messageQueues.delete(channelId)
  }
}

async function createOpenCodeClient(config) {
  if (config.opencodeUrl) {
    const headers = config.opencodePassword
      ? {
          authorization: `Basic ${Buffer.from(`opencode:${config.opencodePassword}`).toString("base64")}`,
        }
      : config.opencodeToken
        ? { authorization: `Bearer ${config.opencodeToken}` }
        : undefined
    logger.log(`[opencode] using explicit server ${config.opencodeUrl}`)
    return OpenCode.make({ baseUrl: config.opencodeUrl, headers })
  }
  const endpoint = await Service.ensure()
  logger.log(`[opencode] using local service ${endpoint.url}`)
  return OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })
}

async function registerCommands(client, config, logger) {
  if (config.discordGuildId) {
    try {
      await client.application.commands.set(commandData, config.discordGuildId)
      logger.log(`[discord] registered slash commands in guild ${config.discordGuildId}`)
      return
    } catch (err) {
      logger.warn(`[discord] guild slash command registration failed: ${err?.message ?? err}`)
      if (err?.code === 50001) {
        logger.warn(
          "[discord] Missing Access usually means the bot was invited without the `applications.commands` scope, " +
            "or DISCORD_GUILD_ID is not a server the bot is in. Re-invite it with scopes `bot` and `applications.commands`.",
        )
      }
      logger.warn("[discord] falling back to global slash commands...")
    }
  }
  try {
    await client.application.commands.set(commandData)
    logger.log("[discord] registered global slash commands (can take up to an hour to appear)")
  } catch (err) {
    logger.error("[discord] global slash command registration failed:", err)
  }
}

async function main() {
  const config = loadConfig()
  const store = new Store(config.stateFile)
  const oc = await createOpenCodeClient(config)

  await oc.server
    .info()
    .then(() => logger.log("[opencode] server is reachable"))
    .catch((err) => logger.warn("[opencode] server info check failed:", err?.message ?? err))

  const discord = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
  })
  const bridge = new Bridge({ oc, discord, config, store, logger })
  const replyGate = new ReplyGate({ oc, config, logger })
  const ctx = { oc, bridge, config, store, logger }

  discord.on(Events.Error, (err) => logger.error("[discord] client error:", err?.message ?? err))
  discord.on(Events.Warn, (msg) => logger.warn("[discord] warning:", msg))

  discord.on(Events.InteractionCreate, async (interaction) => {
    try {
      if (interaction.isChatInputCommand()) {
        await handleCommand(interaction, ctx)
        return
      }

      if (!bridge.isAllowedUser(interaction.user.id)) {
        await replyEphemeral(interaction, "You are not authorized to control this agent.")
        return
      }
      if (interaction.guildId && !bridge.isAllowedGuild(interaction.guildId)) {
        await replyEphemeral(interaction, "This bot is not enabled in this server.")
        return
      }

      if (interaction.isButton() || interaction.isStringSelectMenu() || interaction.isModalSubmit()) {
        if (interaction.customId.startsWith("perm:")) {
          await bridge.handlePermissionInteraction(interaction)
        } else if (interaction.customId.startsWith("form:")) {
          await bridge.forms.handleInteraction(interaction)
        }
      }
    } catch (err) {
      logger.error("[discord] interaction handler failed:", err)
      await replyEphemeral(interaction, `⚠️ ${err?.message ?? err}`)
    }
  })

  discord.on(Events.MessageCreate, async (message) => {
    try {
      if (!message.inGuild() || message.system) return
      const authorId = message.author.id
      if (authorId === discord.user?.id) return
      const allowedAuthor = message.author.bot
        ? bridge.isAllowedBot(authorId)
        : bridge.isAllowedUser(authorId)
      if (!allowedAuthor || !bridge.isAllowedGuild(message.guildId)) return

      const bound = store.sessionForChannel(message.channelId)
      if (!bound) return
      const text = message.content?.trim()
      const audio = config.voiceEnabled ? pickAudioAttachment(message, config.voiceMaxBytes) : null
      if (!text && !audio) return

      await runQueued(message.channelId, async () => {
        if (text) {
          if (!(await replyGate.shouldReply(message, discord.user, { text }))) return
          await message.react("👀").catch(() => {})
          await oc.session.prompt({ sessionID: bound.id, text })
          return
        }
        try {
          const transcript = await transcribeAttachment({ url: audio.url, config })
          if (!transcript) {
            await message.reply("🎤 Couldn't hear anything in that voice note.").catch(() => {})
            return
          }
          if (!(await replyGate.shouldReply(message, discord.user, { text: transcript }))) return
          await message.react("👀").catch(() => {})
          await message.reply(truncate(`🎤 heard: ${transcript}`, 2000)).catch(() => {})
          await oc.session.prompt({ sessionID: bound.id, text: transcript })
        } catch (err) {
          logger.error("[voice] transcription failed:", err?.message ?? err)
          await message
            .reply(truncate(`⚠️ Could not transcribe that voice note: ${err?.message ?? err}`, 2000))
            .catch(() => {})
        }
      })
    } catch (err) {
      logger.error("[discord] message handler failed:", err)
      await message.reply(truncate(`⚠️ ${err?.message ?? err}`, 2000)).catch(() => {})
    }
  })

  discord.once(Events.ClientReady, async (client) => {
    logger.log(`[discord] logged in as ${client.user.tag}`)
    await registerCommands(client, config, logger)
    bridge.start()
  })

  const shutdown = async (signal) => {
    logger.log(`[shutdown] received ${signal}`)
    bridge.stop()
    try {
      await discord.destroy()
    } catch {
      // Ignore shutdown errors.
    }
    try {
      store.save()
    } catch {
      // Ignore shutdown errors.
    }
    process.exit(0)
  }
  process.on("SIGINT", () => void shutdown("SIGINT"))
  process.on("SIGTERM", () => void shutdown("SIGTERM"))
  process.on("unhandledRejection", (reason) => logger.error("[unhandledRejection]", reason))

  await discord.login(config.discordToken)
}

main().catch((err) => {
  logger.error("[fatal]", err)
  process.exit(1)
})
