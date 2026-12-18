/** Truncate a string to at most `max` characters, appending an ellipsis when cut. */
export function truncate(text, max = 2000) {
  const value = String(text ?? "")
  if (value.length <= max) return value
  if (max <= 1) return value.slice(0, max)
  return value.slice(0, max - 1) + "…"
}

/**
 * Split text into Discord-sized chunks. Tries to break on newlines or spaces
 * before falling back to a hard cut, and never drops characters.
 */
export function splitChunks(text, limit = 1900) {
  const value = String(text ?? "")
  if (value.length === 0) return []
  const chunks = []
  let rest = value
  while (rest.length > limit) {
    let cut = rest.lastIndexOf("\n", limit)
    if (cut < limit * 0.5) cut = rest.lastIndexOf(" ", limit)
    if (cut < limit * 0.5) cut = limit
    chunks.push(rest.slice(0, cut))
    rest = rest.slice(cut)
  }
  chunks.push(rest)
  return chunks
}

/** Compact JSON preview of a tool input for Discord display. */
export function previewInput(input, max = 300) {
  let text
  try {
    text = JSON.stringify(input, null, 2)
  } catch {
    text = String(input)
  }
  if (text === undefined) text = String(input ?? "")
  return truncate(text.replaceAll("```", "'''"), max)
}

/** Render a form answer value as readable Discord text. */
export function formatAnswer(value) {
  if (Array.isArray(value)) return truncate(value.join(", "), 300)
  if (typeof value === "boolean") return value ? "Yes" : "No"
  return truncate(String(value ?? ""), 300)
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
