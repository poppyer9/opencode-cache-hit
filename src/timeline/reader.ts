import { readFile } from "node:fs/promises"
import { compareAssistantMessages } from "../stats.ts"
import type { AssistantMessage } from "../types.ts"
import { pushDedupedRecord } from "./dedupe.ts"
import type { LlmCallRecord } from "./types.ts"
import { compareTimelineLogsForPurge, listTimelineLogFiles } from "./writer.ts"

export type TimelineFirstPartEntry = {
  messageId: string
  startTime: number
  source: "sdk" | "tui"
}

export type TimelineSessionReadResult = {
  messages: AssistantMessage[]
  firstPartTimes: TimelineFirstPartEntry[]
}

const finiteOrZero = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) ? value : 0

function messageIdFromRecord(record: LlmCallRecord): string | undefined {
  if (typeof record.messageKey !== "string" || record.messageKey.length === 0) return undefined
  const prefix = `${record.sessionId}:`
  return record.messageKey.startsWith(prefix)
    ? record.messageKey.slice(prefix.length) || undefined
    : record.messageKey
}

/** Map a persisted timeline JSONL row back into the plugin's internal `AssistantMessage` contract. */
export function recordToAssistantMessage(record: LlmCallRecord): AssistantMessage | null {
  if (typeof record.sessionId !== "string" || record.sessionId.length === 0) return null
  const created = Date.parse(record.created)
  if (!Number.isFinite(created)) return null

  let completed: number | undefined
  if (typeof record.completedAt === "string") {
    const parsed = Date.parse(record.completedAt)
    if (Number.isFinite(parsed)) completed = parsed
  } else if (
    record.isComplete &&
    typeof record.durationMs === "number" &&
    Number.isFinite(record.durationMs) &&
    record.durationMs >= 0
  ) {
    completed = created + record.durationMs
  }

  const id = messageIdFromRecord(record)
  return {
    ...(id ? { id, messageID: id } : {}),
    role: "assistant",
    sessionID: record.sessionId,
    ...(record.modelId ? { modelID: record.modelId } : {}),
    ...(record.providerId ? { providerID: record.providerId } : {}),
    ...(record.skippedForMetrics ? { summary: true } : {}),
    ...(record.finish ? { finish: record.finish } : {}),
    cost: finiteOrZero(record.cost),
    time: completed !== undefined ? { created, completed } : { created },
    tokens: {
      input: finiteOrZero(record.input),
      output: finiteOrZero(record.output),
      reasoning: finiteOrZero(record.reasoning),
      cache: {
        read: finiteOrZero(record.cacheRead),
        write: finiteOrZero(record.cacheWrite),
      },
    },
  }
}

/**
 * Scan `timeline-*.jsonl*` logs in `logsDir` for `sessionId` in chronological order,
 * collapsing duplicate `messageKey` lines and restoring `AssistantMessage`s + TTFTs.
 */
export async function readTimelineSessionMessages(opts: {
  logsDir: string
  sessionId: string
}): Promise<TimelineSessionReadResult> {
  const { logsDir, sessionId } = opts
  if (!logsDir || !sessionId) return { messages: [], firstPartTimes: [] }

  const files = await listTimelineLogFiles(logsDir)
  if (files.length === 0) return { messages: [], firstPartTimes: [] }

  // Read oldest day / highest rotation first so newest records overwrite stale ones cleanly.
  files.sort((a, b) => {
    const byLog = compareTimelineLogsForPurge(a.path, b.path)
    if (byLog !== 0) return byLog
    return a.mtimeMs - b.mtimeMs
  })

  const quotedSessionId = JSON.stringify(sessionId)
  const records: LlmCallRecord[] = []
  const indexByKey = new Map<string, number>()

  for (const file of files) {
    let text: string
    try {
      text = await readFile(file.path, "utf8")
    } catch {
      continue
    }
    for (const line of text.split("\n")) {
      const trimmed = line.trim()
      if (!trimmed || !trimmed.includes(quotedSessionId)) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(trimmed)
      } catch {
        continue
      }
      if (!parsed || typeof parsed !== "object") continue
      const rec = parsed as LlmCallRecord
      if (rec.sessionId !== sessionId) continue
      pushDedupedRecord(records, indexByKey, rec)
    }
  }

  const pairs: Array<{ msg: AssistantMessage; rec: LlmCallRecord }> = []
  for (const rec of records) {
    const msg = recordToAssistantMessage(rec)
    if (msg) pairs.push({ msg, rec })
  }
  pairs.sort((a, b) => compareAssistantMessages(a.msg, b.msg))

  const messages: AssistantMessage[] = []
  const firstPartTimes: TimelineFirstPartEntry[] = []
  for (const { msg, rec } of pairs) {
    messages.push(msg)
    const msgId = msg.id ?? msg.messageID
    const created = msg.time?.created
    if (
      msgId &&
      typeof created === "number" &&
      typeof rec.ttftMs === "number" &&
      Number.isFinite(rec.ttftMs) &&
      rec.ttftMs > 0
    ) {
      firstPartTimes.push({
        messageId: msgId,
        startTime: created + rec.ttftMs,
        source: rec.ttftSource === "tui" ? "tui" : "sdk",
      })
    }
  }
  return { messages, firstPartTimes }
}
