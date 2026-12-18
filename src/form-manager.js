import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  ModalBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js"
import { randomBytes } from "node:crypto"
import { formatAnswer, truncate } from "./format.js"

const CUSTOM_VALUE = "__custom__"

function formKey(form) {
  return `${form.sessionID}:${form.id}`
}

function coerceValue(field, raw) {
  if (field.type === "number" || field.type === "integer") {
    const n = Number(raw.trim())
    if (!Number.isFinite(n)) return { error: "Please enter a valid number." }
    if (field.type === "integer" && !Number.isInteger(n)) return { error: "Please enter a whole number." }
    if (typeof field.minimum === "number" && n < field.minimum) return { error: `Must be at least ${field.minimum}.` }
    if (typeof field.maximum === "number" && n > field.maximum) return { error: `Must be at most ${field.maximum}.` }
    return { value: n }
  }
  if (typeof field.minLength === "number" && raw.length < field.minLength) {
    return { error: `Must be at least ${field.minLength} characters.` }
  }
  if (typeof field.maxLength === "number" && raw.length > field.maxLength) {
    return { error: `Must be at most ${field.maxLength} characters.` }
  }
  if (field.pattern) {
    try {
      if (!new RegExp(field.pattern).test(raw)) return { error: "Answer does not match the required format." }
    } catch {
      // Ignore an invalid pattern from the form definition.
    }
  }
  return { value: raw }
}

function headerText(form) {
  return `📝 **${truncate(form.title || "OpenCode is asking a question", 300)}**\nAnswer every item below to continue the session, or cancel the request.`
}

/**
 * Renders OpenCode forms (including the agent's `question` tool) as Discord
 * messages with selects, buttons and modals, then submits the collected answers
 * through `session.form.reply`.
 */
export class FormManager {
  constructor({ bridge }) {
    this.bridge = bridge
    this.logger = bridge.logger
    /** @type {Map<string, any>} formKey -> state */
    this.forms = new Map()
    /** @type {Map<string, { formKey: string, fieldKey: string, kind: string }>} */
    this.controls = new Map()
  }

  #newControl(state, fieldKey, kind) {
    const id = randomBytes(5).toString("hex")
    this.controls.set(id, { formKey: state.key, fieldKey, kind })
    state.controlIds.add(id)
    return id
  }

  #findField(state, fieldKey) {
    return (state.form.fields ?? []).find((f) => f.key === fieldKey)
  }

  #isVisible(state, field) {
    if (field.hidden) return false
    if (!Array.isArray(field.when) || field.when.length === 0) return true
    return field.when.every((cond) => {
      const actual = state.answers[cond.key]
      if (actual === undefined) return false
      return cond.op === "neq" ? actual !== cond.value : actual === cond.value
    })
  }

  #skipButton(state, fieldKey) {
    const cid = this.#newControl(state, fieldKey, "skip")
    return new ButtonBuilder().setCustomId(`form:skip:${cid}`).setLabel("Skip").setStyle(ButtonStyle.Secondary)
  }

  #buildModal(controlId, field) {
    const modal = new ModalBuilder()
      .setCustomId(`form:modal:${controlId}`)
      .setTitle(truncate(field.title || field.key || "Answer", 45) || "Answer")
    const input = new TextInputBuilder()
      .setCustomId("value")
      .setLabel(truncate(field.title || field.key || "Answer", 45) || "Answer")
      .setStyle(TextInputStyle.Paragraph)
      .setRequired(field.required === true)
      .setMaxLength(4000)
    if (field.placeholder) input.setPlaceholder(truncate(field.placeholder, 100))
    if (field.default !== undefined && field.default !== null && typeof field.default !== "object") {
      input.setValue(truncate(String(field.default), 4000))
    }
    modal.addComponents(new ActionRowBuilder().addComponents(input))
    return modal
  }

  async #stale(interaction) {
    const payload = { content: "This form is no longer active.", flags: MessageFlags.Ephemeral }
    try {
      if (interaction.isModalSubmit() || (!interaction.replied && !interaction.deferred)) {
        await interaction.reply(payload)
      } else {
        await interaction.followUp(payload)
      }
    } catch {
      // Interaction may already be acknowledged.
    }
  }

  async onCreated(form) {
    if (!form?.id || !form?.sessionID) return
    const key = formKey(form)
    if (this.forms.has(key)) return

    const channel = await this.bridge.channelForSession(form.sessionID)
    if (!channel) {
      this.logger.warn(`[forms] no Discord channel for form ${form.id} in session ${form.sessionID}`)
      return
    }

    const state = {
      key,
      form,
      channelID: channel.id,
      header: null,
      headerComponents: [],
      headerContent: headerText(form),
      fields: new Map(),
      answers: {},
      controlIds: new Set(),
      submitting: false,
      settled: false,
    }
    this.forms.set(key, state)

    try {
      const cancelId = this.#newControl(state, null, "cancel")
      state.headerComponents = [
        new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId(`form:cancel:${cancelId}`).setLabel("Cancel").setStyle(ButtonStyle.Secondary),
        ),
      ]
      state.header = await channel.send({
        content: truncate(state.headerContent, 2000),
        components: state.headerComponents,
      })

      for (const field of form.fields ?? []) {
        if (this.#isVisible(state, field)) await this.#sendFieldControl(state, field)
      }
      await this.#maybeSubmit(state)
    } catch (err) {
      this.logger.error("[forms] failed to render form", err)
    }
  }

  async #sendFieldControl(state, field) {
    if (state.fields.has(field.key)) return
    const channel = await this.bridge.getChannel(state.channelID)
    if (!channel) return

    const title = field.title || field.key
    const lines = [`**${truncate(title, 300)}**${field.required ? " *(required)*" : ""}`]
    if (field.description) lines.push(truncate(field.description, 500))
    if (field.default !== undefined && field.default !== null) {
      const dflt = Array.isArray(field.default) ? field.default.join(", ") : field.default
      lines.push(`Default: \`${truncate(String(dflt), 200)}\``)
    }

    const components = []
    let infoOnly = false
    const options = Array.isArray(field.options) ? field.options : []

    if (field.type === "external") {
      lines.push(field.url ? `Open: ${field.url}` : "")
      infoOnly = true
    } else if (field.type === "boolean") {
      const yesId = this.#newControl(state, field.key, "bool")
      const noId = this.#newControl(state, field.key, "bool")
      const buttons = [
        new ButtonBuilder().setCustomId(`form:bool:${yesId}:true`).setLabel("Yes").setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(`form:bool:${noId}:false`).setLabel("No").setStyle(ButtonStyle.Secondary),
      ]
      if (!field.required) buttons.push(this.#skipButton(state, field.key))
      components.push(new ActionRowBuilder().addComponents(buttons))
    } else if (options.length > 0 && (field.type === "string" || field.type === "multiselect")) {
      if (options.length > 25) lines.push("*(showing the first 25 options)*")
      const shown = options.slice(0, 25)
      const selectOptions = shown.map((o, i) => ({
        label: truncate(o.label ?? o.value, 100) || String(i + 1),
        value: String(i),
        ...(o.description ? { description: truncate(o.description, 100) } : {}),
      }))
      if (field.type === "string" && field.custom === true) {
        selectOptions.push({ label: "Other (type your own)", value: CUSTOM_VALUE })
      }

      const kind = field.type === "multiselect" ? "multiselect" : "select"
      const cid = this.#newControl(state, field.key, kind)
      const select = new StringSelectMenuBuilder()
        .setCustomId(`form:pick:${cid}`)
        .setPlaceholder(truncate(`Choose: ${title}`, 150))
        .addOptions(selectOptions)
      if (kind === "multiselect") {
        const min = Math.max(0, Math.min(field.minItems ?? (field.required ? 1 : 0), selectOptions.length))
        const max = Math.max(min, Math.min(field.maxItems ?? selectOptions.length, selectOptions.length))
        select.setMinValues(min).setMaxValues(max)
      }
      components.push(new ActionRowBuilder().addComponents(select))
      if (!field.required) components.push(new ActionRowBuilder().addComponents(this.#skipButton(state, field.key)))
    } else {
      const openId = this.#newControl(state, field.key, "open")
      const buttons = [
        new ButtonBuilder().setCustomId(`form:open:${openId}`).setLabel("Answer").setStyle(ButtonStyle.Primary),
      ]
      if (!field.required) buttons.push(this.#skipButton(state, field.key))
      components.push(new ActionRowBuilder().addComponents(buttons))
    }

    const content = truncate(lines.filter(Boolean).join("\n"), 2000)
    const message = await channel.send({ content, components })
    state.fields.set(field.key, {
      message,
      promptContent: content,
      resolved: infoOnly,
      skipped: infoOnly,
      value: undefined,
    })
  }

  async #resolveField(state, fieldKey, { value, skipped }) {
    if (state.settled) return
    const field = this.#findField(state, fieldKey)
    const fs = state.fields.get(fieldKey)
    if (!field || !fs) return

    fs.resolved = true
    fs.skipped = Boolean(skipped)
    fs.value = value
    if (skipped) delete state.answers[fieldKey]
    else state.answers[fieldKey] = value

    const title = truncate(field.title || fieldKey, 300)
    const status = skipped ? `⏭️ **${title}** — skipped` : `✅ **${title}**: ${formatAnswer(value)}`
    await fs.message
      .edit({ content: truncate(`${fs.promptContent}\n\n${status}`, 2000), components: [] })
      .catch((err) => this.logger.warn("[forms] could not update field message", err?.message ?? err))

    // Newly visible conditional fields need their controls.
    for (const f of state.form.fields ?? []) {
      if (!this.#isVisible(state, f)) continue
      if (!state.fields.has(f.key)) await this.#sendFieldControl(state, f)
    }
    await this.#maybeSubmit(state)
  }

  async #maybeSubmit(state) {
    if (state.submitting || state.settled) return
    const visible = (state.form.fields ?? []).filter((f) => this.#isVisible(state, f))
    const pending = visible.filter((f) => !state.fields.get(f.key)?.resolved)
    if (pending.length > 0) return

    const answer = {}
    for (const f of visible) {
      const fs = state.fields.get(f.key)
      if (fs && !fs.skipped && fs.value !== undefined) answer[f.key] = fs.value
    }

    state.submitting = true
    try {
      await this.bridge.oc.session.form.reply({
        sessionID: state.form.sessionID,
        formID: state.form.id,
        answer,
      })
      await this.#finalize(state, "✅ Answers submitted.")
    } catch (err) {
      state.submitting = false
      this.logger.error("[forms] submit failed", err)
      await state.header
        ?.edit({
          content: truncate(`${state.headerContent}\n\n⚠️ Could not submit: ${err?.message ?? err}`, 2000),
          components: state.headerComponents,
        })
        .catch(() => {})
    }
  }

  async #finalize(state, status) {
    if (state.settled) return
    state.settled = true
    this.forms.delete(state.key)
    for (const cid of state.controlIds) this.controls.delete(cid)
    state.controlIds.clear()

    await state.header
      ?.edit({ content: truncate(`${state.headerContent}\n\n${status}`, 2000), components: [] })
      .catch((err) => this.logger.warn("[forms] could not update header", err?.message ?? err))

    for (const fs of state.fields.values()) {
      if (fs.resolved || !fs.message) continue
      fs.resolved = true
      await fs.message
        .edit({ content: truncate(`${fs.promptContent}\n\n— closed`, 2000), components: [] })
        .catch(() => {})
    }
  }

  async onReplied(data) {
    const state = this.forms.get(`${data.sessionID}:${data.id}`)
    if (state) await this.#finalize(state, "✅ Answers submitted.")
  }

  async onCancelled(data) {
    const state = this.forms.get(`${data.sessionID}:${data.id}`)
    if (state) await this.#finalize(state, "🚫 Cancelled.")
  }

  /** Close forms that disappeared from the server's pending list while we were disconnected. */
  async onResync(sessionID, pendingForms) {
    const pending = new Set((pendingForms ?? []).map((f) => f.id))
    for (const state of [...this.forms.values()]) {
      if (state.form.sessionID !== sessionID || state.settled) continue
      if (!pending.has(state.form.id)) await this.#finalize(state, "✅ Closed while disconnected.")
    }
  }

  async handleInteraction(interaction) {
    const [, action, controlId, extra] = interaction.customId.split(":")
    const control = this.controls.get(controlId)
    if (!control) return this.#stale(interaction)
    const state = this.forms.get(control.formKey)
    if (!state || state.settled) return this.#stale(interaction)
    const field = control.fieldKey ? this.#findField(state, control.fieldKey) : null
    if (control.fieldKey && !field) return this.#stale(interaction)

    if (action === "cancel") {
      await interaction.deferUpdate()
      try {
        await this.bridge.oc.session.form.cancel({ sessionID: state.form.sessionID, formID: state.form.id })
        await this.#finalize(state, "🚫 Cancelled.")
      } catch (err) {
        await interaction
          .followUp({ content: `Could not cancel: ${err?.message ?? err}`, flags: MessageFlags.Ephemeral })
          .catch(() => {})
      }
      return
    }

    if (action === "skip") {
      await interaction.deferUpdate()
      await this.#resolveField(state, control.fieldKey, { skipped: true })
      return
    }

    if (action === "bool") {
      await interaction.deferUpdate()
      await this.#resolveField(state, control.fieldKey, { value: extra === "true" })
      return
    }

    if (action === "open") {
      await interaction.showModal(this.#buildModal(controlId, field))
      return
    }

    if (action === "modal") {
      const raw = interaction.fields.getTextInputValue("value") ?? ""
      if (raw.trim() === "") {
        if (field.required) {
          await interaction.reply({ content: "This field is required.", flags: MessageFlags.Ephemeral })
          return
        }
        await interaction.deferReply({ flags: MessageFlags.Ephemeral })
        await this.#resolveField(state, control.fieldKey, { skipped: true })
        await interaction.deleteReply().catch(() => {})
        return
      }
      const coerced = coerceValue(field, raw)
      if (coerced.error) {
        await interaction.reply({ content: coerced.error, flags: MessageFlags.Ephemeral })
        return
      }
      await interaction.deferReply({ flags: MessageFlags.Ephemeral })
      await this.#resolveField(state, control.fieldKey, { value: coerced.value })
      await interaction.deleteReply().catch(() => {})
      return
    }

    if (action === "pick") {
      const options = Array.isArray(field.options) ? field.options : []
      const rawValues = interaction.values ?? []
      const picked = []
      let wantsCustom = false
      for (const v of rawValues) {
        if (v === CUSTOM_VALUE) {
          wantsCustom = true
          continue
        }
        const idx = Number(v)
        const opt = Number.isInteger(idx) ? options[idx] : undefined
        if (opt) picked.push(opt.value)
      }

      if (wantsCustom && (control.kind === "select" || picked.length === 0)) {
        await interaction.showModal(this.#buildModal(controlId, field))
        return
      }

      await interaction.deferUpdate()
      if (picked.length === 0) {
        await interaction
          .followUp({ content: "Pick at least one option.", flags: MessageFlags.Ephemeral })
          .catch(() => {})
        return
      }
      const value = control.kind === "multiselect" ? picked : picked[0]
      await this.#resolveField(state, control.fieldKey, { value })
      return
    }

    return this.#stale(interaction)
  }
}
