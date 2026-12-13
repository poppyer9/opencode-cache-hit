import type { AssistantMessage, TuiApi } from "./types.ts"
import { hasMessageUsage, isCompletedTokenlessReplay } from "./stats.ts"

export { hasMessageUsage, isCompletedTokenlessReplay }

/** Requested history size; the API has no total-count field, so keep it well above the TUI mirror cap. */
export const SESSION_MESSAGE_LIMIT = 10_000

/** TUI state mirror caps at 100 most recent messages; at that size the history may be incomplete. */
export const TUI_MIRROR_LIMIT = 100

export function mergeHistoryMessage(
  messages: readonly AssistantMessage[],
  update: AssistantMessage,
): AssistantMessage[] {
  const id = update.id ?? update.messageID
  const next = [...messages]
  const index = id ? next.findIndex((message) => (message.id ?? message.messageID) === id) : -1
  if (index >= 0) next[index] = update
  else next.push(update)
  next.sort((a, b) => (a.time?.created ?? 0) - (b.time?.created ?? 0))
  return next
}

function hasUnmatchedCachedUsage(
  loaded: readonly AssistantMessage[],
  cached: readonly AssistantMessage[],
): boolean {
  const loadedIds = new Set<string>()
  for (const msg of loaded) {
    const id = msg.id ?? msg.messageID
    if (id) loadedIds.add(id)
  }
  for (const msg of cached) {
    if (!hasMessageUsage([msg])) continue
    const id = msg.id ?? msg.messageID
    if (!id || !loadedIds.has(id)) return true
  }
  return false
}

/**
 * Prefer freshly loaded server messages whenever they carry real usage; if the
 * server returns empty or tokenless replay rows (e.g. ACP history replay),
 * keep the sticky/rehydrated usage messages, and merge both when a server list
 * mixes tokenless replay rows with newer live turns.
 */
export function resolveStickyHistory(
  loaded: readonly AssistantMessage[],
  cached: readonly AssistantMessage[] | undefined,
): AssistantMessage[] {
  const hasCachedUsage = Boolean(cached?.length && hasMessageUsage(cached))
  if (hasMessageUsage(loaded)) {
    if (
      hasCachedUsage &&
      loaded.some(isCompletedTokenlessReplay) &&
      hasUnmatchedCachedUsage(loaded, cached!)
    ) {
      let merged = [...cached!]
      for (const msg of loaded) {
        if (!isCompletedTokenlessReplay(msg)) {
          merged = mergeHistoryMessage(merged, msg)
        }
      }
      return merged
    }
    return [...loaded]
  }
  if (hasCachedUsage) return [...cached!]
  return [...loaded]
}

export type SessionMessageLoadStatus = "complete" | "capped" | "unavailable"

export type SessionMessageLoadResult = {
  messages: AssistantMessage[]
  status: SessionMessageLoadStatus
  source: "direct" | "mirror"
  reason?: "missing-client" | "request-failed"
}

/** A mirror below its cap covers the whole session; only a full mirror may be truncated. */
function fallbackResult(
  fallback: readonly AssistantMessage[],
  reason: "missing-client" | "request-failed",
): SessionMessageLoadResult {
  const messages = [...fallback]
  if (messages.length < TUI_MIRROR_LIMIT) {
    return { messages, status: "complete", source: "mirror" }
  }
  return { messages, status: "unavailable", source: "mirror", reason }
}

/**
 * Load full session history through the version-neutral client contract; the
 * response is already typed (`SessionMessagesPage`), so only failure and
 * mirror-cap fallbacks remain here.
 */
export async function loadSessionMessages(opts: {
  client: Pick<TuiApi["client"]["session"], "messages">
  sessionId: string
  fallback: readonly AssistantMessage[]
  limit?: number
}): Promise<SessionMessageLoadResult> {
  const request = opts.client.messages
  if (!request) {
    return fallbackResult(opts.fallback, "missing-client")
  }
  try {
    const page = await request(opts.sessionId, opts.limit ?? SESSION_MESSAGE_LIMIT)
    return { messages: page.messages, status: page.complete ? "complete" : "capped", source: "direct" }
  } catch {
    return fallbackResult(opts.fallback, "request-failed")
  }
}
