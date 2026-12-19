import { truncate } from "./format.js"

function isBotMentioned(message, botId) {
  if (!botId) return false
  if (message.mentions?.users?.has(botId)) return true
  if (message.mentions?.repliedUser?.id === botId) return true
  const content = message.content ?? ""
  return content.includes(`<@${botId}>`) || content.includes(`<@!${botId}>`)
}

/**
 * Decide whether an eligible message in a bound thread should trigger oppee.
 *
 * Policies:
 * - all:     respond to every eligible message (legacy behavior)
 * - mention: respond only to @mentions or replies to oppee
 * - smart:   mentions/replies always pass; other messages are judged in a
 *            short-lived OpenCode session using recent thread context.
 */
export class ReplyGate {
  constructor({ oc, config, logger = console }) {
    this.oc = oc
    this.config = config
    this.logger = logger
  }

  async shouldReply(message, botUser, { text } = {}) {
    if (this.config.replyMode === "all") return true

    if (await this.#isDirectlyAddressed(message, botUser?.id)) return true
    if (this.config.replyMode === "mention") return false
    if (!this.oc?.session?.create || !this.oc?.session?.generate) {
      return this.config.replyGateFailOpen
    }

    return this.#askGateSession(message, botUser, text)
  }

  async #isDirectlyAddressed(message, botId) {
    if (isBotMentioned(message, botId)) return true
    const referencedId = message.reference?.messageId
    if (!referencedId) return false
    try {
      const referenced = await message.channel.messages.fetch(referencedId)
      return referenced?.author?.id === botId
    } catch {
      return false
    }
  }

  async #buildContext(message, botId, latestText) {
    const limit = this.config.replyGateContextMessages
    let messages = []
    try {
      const fetched = await message.channel.messages.fetch({ limit })
      messages = [...fetched.values()].sort((a, b) => a.createdTimestamp - b.createdTimestamp)
    } catch (err) {
      this.logger.warn("[reply-gate] could not fetch thread context:", err?.message ?? err)
    }
    if (!messages.some((m) => m.id === message.id)) messages.push(message)

    const botName = message.client?.user?.username ?? "oppee"
    return messages
      .slice(-limit)
      .map((m) => {
        const who =
          m.author.id === botId
            ? botName
            : m.author.bot
              ? `bot(${m.author.username})`
              : m.author.username
        const raw = m.id === message.id ? latestText : m.cleanContent ?? m.content ?? ""
        const body = raw.replace(/\s+/g, " ").trim()
        return `${who}: ${body ? truncate(body, 400) : "[attachment]"}`
      })
      .join("\n")
  }

  async #askGateSession(message, botUser, text) {
    const botId = botUser?.id
    const botName = botUser?.username ?? "oppee"
    const latestText = text ?? message.cleanContent ?? message.content ?? ""
    const context = await this.#buildContext(message, botId, latestText)
    const prompt = `You are the reply gate for a Discord thread where the AI agent "${botName}" participates.
Decide whether the newest message should trigger ${botName} to reply.

Guidelines:
- YES if the newest message is addressed to ${botName}, asks ${botName} a question, follows up on ${botName}'s work, requests an action or information, or otherwise clearly expects ${botName}'s response.
- NO for side conversations between humans, acknowledgements ("ok", "lol", "thanks"), jokes or remarks not aimed at ${botName}, messages meant for another participant, or anything where ${botName} replying would be intrusive.
- Use the conversation context to resolve who is being addressed.
- Reply with only YES or NO.

Conversation (oldest to newest):
${context}

Should ${botName} reply to the newest message?`

    const signal = AbortSignal.timeout(this.config.replyGateTimeoutMs)
    let sessionID = null
    try {
      const created = await this.oc.session.create(
        {
          title: "oppee reply gate",
          model: this.config.replyGateModel,
        },
        { signal },
      )
      sessionID = created?.id ?? created?.data?.id
      if (!sessionID) throw new Error("gate session creation returned no session ID")

      const response = await this.oc.session.generate({ sessionID, prompt }, { signal })
      const answer = String(response?.text ?? response?.data?.text ?? "").trim()
      const match = answer.match(/^(yes|no)\b/i)
      if (!match) {
        this.logger.warn(
          `[reply-gate] ambiguous classifier response for ${message.id}: ${JSON.stringify(answer.slice(0, 80))}`,
        )
        return this.config.replyGateFailOpen
      }
      const decision = match[1].toLowerCase() === "yes"
      if (!decision) {
        this.logger.log(`[reply-gate] skipped message ${message.id} in ${message.channelId}`)
      }
      return decision
    } catch (err) {
      this.logger.warn("[reply-gate] classifier failed:", err?.message ?? err)
      return this.config.replyGateFailOpen
    } finally {
      if (sessionID) {
        try {
          await this.oc.session.remove({ sessionID })
        } catch (err) {
          this.logger.warn("[reply-gate] could not remove gate session:", err?.message ?? err)
        }
      }
    }
  }
}
