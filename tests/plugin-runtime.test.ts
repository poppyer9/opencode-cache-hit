import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createPluginRuntime } from "../src/plugin-runtime.ts"
import { getStickyHistory } from "../src/session-messages.ts"
import { DEFAULT_PLUGIN_CONFIG } from "../src/plugin-config.ts"
import type { LlmCallRecord } from "../src/timeline/types.ts"
import { appendTimelineRecord, timelineDailyLogPath } from "../src/timeline/writer.ts"
import type { AssistantMessage, TuiApi, TuiEvent } from "../src/types.ts"

function createMockApi(): TuiApi & { emit: (event: TuiEvent) => void } {
  const listeners = new Map<TuiEvent["type"], Set<(event: never) => void>>()
  return {
    state: {
      path: { directory: process.cwd() },
      provider: [],
      session: {
        messages: () => [],
        get: () => undefined,
      },
      part: () => undefined,
    },
    client: {
      session: {
        list: async () => [],
      },
    },
    event: {
      on: (type, fn) => {
        const set = listeners.get(type) ?? new Set()
        set.add(fn as (event: never) => void)
        listeners.set(type, set)
        return () => set.delete(fn as (event: never) => void)
      },
    },
    emit: (event) => {
      for (const fn of listeners.get(event.type) ?? []) {
        fn(event as never)
      }
    },
  }
}

const sampleTimelineRow: LlmCallRecord = {
  schema: 1,
  recordedAt: "2026-12-12T10:00:05.000-08:00",
  sessionId: "ses_1",
  rootSessionId: "ses_1",
  scope: "main",
  messageKey: "ses_1:msg_disk_1",
  modelId: "gemini-4-neon",
  providerId: "acp",
  created: "2026-12-12T10:00:00.000-08:00",
  completedAt: "2026-12-12T10:00:05.000-08:00",
  durationMs: 5000,
  isComplete: true,
  input: 100,
  output: 200,
  reasoning: 0,
  cacheRead: 900,
  cacheWrite: 0,
  cost: 0.25,
  hitPercent: 90,
  skippedForHit: false,
  skippedForMetrics: false,
  ttftMs: 800,
  ttftSource: "sdk",
  finish: "stop",
}

describe("createPluginRuntime.rehydrateSession", () => {
  let dir = ""

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cache-hit-runtime-"))
  })

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  test("does nothing when timeline is disabled", async () => {
    await appendTimelineRecord(timelineDailyLogPath(dir, "2026-12-12"), sampleTimelineRow)
    const api = createMockApi()
    const runtime = createPluginRuntime(api)
    runtime.setConfig({
      ...DEFAULT_PLUGIN_CONFIG,
      timeline: { ...DEFAULT_PLUGIN_CONFIG.timeline, enabled: false, dir },
    })

    const hydrated = await runtime.rehydrateSession("ses_1")
    expect(hydrated).toBe(false)
    expect(runtime.stickyStore.get("ses_1")).toBeUndefined()
    runtime.dispose()
  })

  test("rehydrates stickyStore and firstPartTracker from timeline and preserves newer live messages", async () => {
    await appendTimelineRecord(timelineDailyLogPath(dir, "2026-12-12"), sampleTimelineRow)
    const api = createMockApi()
    const runtime = createPluginRuntime(api)
    runtime.setConfig({
      ...DEFAULT_PLUGIN_CONFIG,
      timeline: { ...DEFAULT_PLUGIN_CONFIG.timeline, enabled: true, dir },
    })

    // Simulate an in-flight live turn in stickyStore (incomplete so timeline.handleMessage does not flush it to disk).
    const liveMsg: AssistantMessage = {
      id: "msg_live_2",
      messageID: "msg_live_2",
      role: "assistant",
      sessionID: "ses_1",
      modelID: "gemini-4-neon",
      providerID: "acp",
      cost: 0.5,
      time: { created: Date.parse("2026-12-12T10:01:00.000-08:00") },
      tokens: { input: 50, output: 100, reasoning: 0, cache: { read: 950, write: 0 } },
    }
    api.emit({ type: "message", info: liveMsg })

    const hydrated = await runtime.rehydrateSession("ses_1")
    expect(hydrated).toBe(true)
    expect(getStickyHistory(runtime.stickyStore, "ses_1")?.map((m) => m.id)).toEqual(["msg_disk_1", "msg_live_2"])
    expect(runtime.firstPartTracker.get().get("msg_disk_1")).toBe(
      Date.parse("2026-12-12T10:00:00.000-08:00") + 800,
    )

    // Subsequent calls for the same session/dir do not re-scan disk even if a new file appears.
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      timelineDailyLogPath(dir, "2026-12-13"),
      JSON.stringify({ ...sampleTimelineRow, messageKey: "ses_1:msg_disk_late" }) + "\n",
    )
    expect(await runtime.rehydrateSession("ses_1")).toBe(false)
    expect(getStickyHistory(runtime.stickyStore, "ses_1")?.map((m) => m.id)).toEqual(["msg_disk_1", "msg_live_2"])

    // Visiting >100 other sessions evicts ses_1 from stickyStore and must also allow rehydration on return.
    for (let i = 0; i < 105; i++) {
      api.emit({
        type: "message",
        info: {
          ...liveMsg,
          id: `msg_evict_${i}`,
          messageID: `msg_evict_${i}`,
          sessionID: `ses_other_${i}`,
        },
      })
    }
    expect(runtime.stickyStore.get("ses_1")).toBeUndefined()
    expect(await runtime.rehydrateSession("ses_1")).toBe(true)
    expect(getStickyHistory(runtime.stickyStore, "ses_1")?.map((m) => m.id)).toEqual(["msg_disk_1", "msg_disk_late"])

    runtime.dispose()
  })
})
