import { createFirstPartTimeTracker, earliestPartStart, STREAM_PART_TYPES, type FirstPartTimeTracker } from "./first-part-time.ts"
import { createItlTracker } from "./itl-tracker.ts"
import { isToolSummaryEnabled, type PluginConfig } from "./plugin-config.ts"
import { loadPluginConfig } from "./load-config.ts"
import { hasMessageUsage, mergeHistoryMessage } from "./session-messages.ts"
import { createTimelineCollector } from "./timeline/collector.ts"
import { createToolTimingTracker } from "./tool-timing.ts"
import type { AssistantMessage, TuiApi } from "./types.ts"

const MAX_STICKY_SESSIONS = 100

function recordStickyMessage(store: Map<string, AssistantMessage[]>, sid: string, msg: AssistantMessage) {
  if (!sid || msg.role !== "assistant" || !hasMessageUsage([msg])) return
  const existing = store.get(sid) ?? []
  const next = mergeHistoryMessage(existing, msg)
  store.delete(sid)
  store.set(sid, next)
  while (store.size > MAX_STICKY_SESSIONS) {
    const oldest = store.keys().next().value
    if (oldest === undefined) break
    store.delete(oldest)
  }
}

export type PluginRuntime = {
  readonly stickyStore: Map<string, AssistantMessage[]>
  readonly firstPartTracker: FirstPartTimeTracker
  seedTtftFromParts: (msg: AssistantMessage) => void
  setActiveSession: (rootId: string, childIds: readonly string[]) => void
  setConfig: (config: PluginConfig) => void
  onFirstPart: (cb: () => void) => () => void
  dispose: () => void
}

/**
 * Plugin-lifetime event capture bound to a `TuiApi` instance.
 *
 * Lives across session switches and sidebar unmount/remount (e.g. navigating to
 * the Home / new-session screen) so background turns are never dropped from
 * timeline JSONL or sticky live usage.
 */
export function createPluginRuntime(api: TuiApi): PluginRuntime {
  let config: PluginConfig = loadPluginConfig()
  let activeRootId = ""
  let activeChildIds: readonly string[] = []
  const firstPartListeners = new Set<() => void>()
  const stickyStore = new Map<string, AssistantMessage[]>()

  const firstPartTracker = createFirstPartTimeTracker()
  const toolTiming = createToolTimingTracker({
    isSummaryEnabled: (tool) => isToolSummaryEnabled(config.timeline.toolSummary, tool),
  })
  const itlTracker = createItlTracker()
  const timeline = createTimelineCollector({
    getConfig: () => config.timeline,
    getRootSessionId: () => activeRootId,
    getChildIds: () => activeChildIds,
    getParentId: (sid) => api.state.session.get?.(sid)?.parentID,
    firstPartTime: firstPartTracker,
    toolTiming,
    itlTracker,
    getDynamicPricing: () => config.dynamicPricing,
    getProviders: () => api.state.provider,
  })

  const notifyFirstPart = () => {
    for (const cb of firstPartListeners) cb()
  }

  const recordPart = (
    messageID: string,
    partType: string,
    startTime: number,
    source: "sdk" | "tui",
  ): boolean => {
    const first = firstPartTracker.handlePart(messageID, partType, startTime, source)
    if (first) notifyFirstPart()
    return first
  }

  const seedTtftFromParts = (msg: AssistantMessage) => {
    const msgID = msg.id ?? msg.messageID
    const created = msg.time?.created
    if (!msgID || typeof created !== "number" || firstPartTracker.get().has(msgID)) return
    const start = earliestPartStart(api.state.part(msgID), created)
    if (start !== undefined) {
      recordPart(msgID, "text", start, "sdk")
    }
  }

  const unsubMessage = api.event.on("message", (event) => {
    const msg = event.info
    const sid = msg.sessionID
    if (msg.role === "assistant") {
      seedTtftFromParts(msg)
    }
    if (!sid) return
    if (msg.role === "assistant") {
      recordStickyMessage(stickyStore, sid, msg)
    }
    timeline.handleMessage(sid, msg)
  })

  const unsubPart = api.event.on("part", (event) => {
    const part = event.part
    if (STREAM_PART_TYPES.has(part.type) && typeof part.time?.start === "number") {
      recordPart(part.messageID, part.type, part.time.start, "sdk")
    }
    // Pure-tool-call responses (no text/reasoning parts) still capture TTFT on V1 pending state.
    if (part.type === "tool" && !part.time?.start && part.state?.status === "pending") {
      recordPart(part.messageID, "tool", Date.now(), "tui")
    }
    if (part.type === "tool") {
      toolTiming.handleToolPart(part.messageID, part)
    }
  })

  const unsubDelta = api.event.on("delta", (event) => {
    recordPart(event.messageID, event.field, Date.now(), "tui")
    itlTracker.trackChunk(event.messageID)
  })

  return {
    stickyStore,
    firstPartTracker,
    seedTtftFromParts,
    setActiveSession: (rootId, childIds) => {
      if (rootId !== activeRootId) timeline.resetForRootChange()
      activeRootId = rootId
      activeChildIds = childIds
    },
    setConfig: (next) => {
      config = next
    },
    onFirstPart: (cb) => {
      firstPartListeners.add(cb)
      return () => firstPartListeners.delete(cb)
    },
    dispose: () => {
      unsubMessage()
      unsubPart()
      unsubDelta()
      firstPartListeners.clear()
      firstPartTracker.dispose()
      toolTiming.dispose()
      itlTracker.reset()
      timeline.dispose()
    },
  }
}
