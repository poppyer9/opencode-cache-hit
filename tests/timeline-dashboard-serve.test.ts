import { afterAll, describe, expect, test } from "bun:test"
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createDashboardFetch, genHTML, parseArgs } from "../scripts/timeline-dashboard.ts"
import type { CostDisplayEmbed } from "../src/format-cost.ts"

const dirs: string[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "cache-hit-serve-"))
  dirs.push(dir)
  return dir
}

afterAll(async () => {
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })))
})

function rec(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schema: 1,
    recordedAt: "2026-01-01T10:00:00.000+08:00",
    sessionId: "ses_a",
    rootSessionId: "ses_root",
    scope: "main",
    messageKey: "ses_a:msg_1",
    modelId: "m1",
    created: "2026-01-01T10:00:00.000+08:00",
    isComplete: true,
    input: 100,
    output: 20,
    reasoning: 0,
    cacheRead: 80,
    cacheWrite: 0,
    cost: 0.05,
    hitPercent: 44.4,
    skippedForHit: false,
    ...over,
  })
}

describe("parseArgs (--serve)", () => {
  test("defaults to static mode with predictable localhost host/port", () => {
    const parsed = parseArgs([])
    expect(parsed.serve).toBe(false)
    expect(parsed.host).toBe("127.0.0.1")
    expect(parsed.port).toBe(8787)
    expect(parsed.open).toBe(false)
    expect(parsed.patterns).toEqual([])
  })

  test("parses --serve, --port, --host, --open, and positional patterns", () => {
    const parsed = parseArgs(["--serve", "--port", "9090", "--host", "0.0.0.0", "--open", "logs/*.jsonl"])
    expect(parsed.serve).toBe(true)
    expect(parsed.port).toBe(9090)
    expect(parsed.host).toBe("0.0.0.0")
    expect(parsed.open).toBe(true)
    expect(parsed.patterns).toEqual(["logs/*.jsonl"])
  })

  test("allows --port 0 for OS-assigned ephemeral port", () => {
    const parsed = parseArgs(["--serve", "--port", "0"])
    expect(parsed.port).toBe(0)
  })

  test("rejects invalid --port values", () => {
    expect(() => parseArgs(["--serve", "--port", "abc"])).toThrow(/port/i)
    expect(() => parseArgs(["--serve", "--port", "-1"])).toThrow(/port/i)
    expect(() => parseArgs(["--serve", "--port", "70000"])).toThrow(/port/i)
  })
})

describe("createDashboardFetch (HTTP seam)", () => {
  test("GET / serves live HTML and GET /api/data returns records with ETag + 304 when unchanged", async () => {
    const dir = await tempDir()
    const file = join(dir, "timeline-2026-01-01.jsonl")
    await writeFile(file, rec({ messageKey: "ses_a:m1", input: 111 }) + "\n")

    const handler = createDashboardFetch({ patterns: [join(dir, "*.jsonl")] })

    const htmlRes = await handler(new Request("http://127.0.0.1:8787/"))
    expect(htmlRes.status).toBe(200)
    expect(htmlRes.headers.get("content-type")).toContain("text/html")
    const html = await htmlRes.text()
    expect(html).toContain("var LIVE_MODE = true")
    expect(html).toContain('id="btnRefresh"')
    expect(html).toContain('id="autoRefresh"')

    const dataRes1 = await handler(new Request("http://127.0.0.1:8787/api/data"))
    expect(dataRes1.status).toBe(200)
    expect(dataRes1.headers.get("content-type")).toContain("application/json")
    const etag1 = dataRes1.headers.get("etag")
    expect(etag1).toBeTruthy()
    const body1 = (await dataRes1.json()) as { records: Array<{ input: number }>; cost: unknown; updatedAt: string }
    expect(body1.records).toHaveLength(1)
    expect(body1.records[0].input).toBe(111)
    expect(body1.cost).toBeTruthy()
    expect(typeof body1.updatedAt).toBe("string")

    // Unchanged files -> 304 Not Modified
    const dataRes304 = await handler(
      new Request("http://127.0.0.1:8787/api/data", {
        headers: { "If-None-Match": etag1! },
      }),
    )
    expect(dataRes304.status).toBe(304)
    expect(dataRes304.headers.get("etag")).toBe(etag1)

    // Appending a new record invalidates ETag and returns updated data
    await appendFile(file, rec({ messageKey: "ses_a:m2", input: 222, created: "2026-01-01T10:01:00.000+08:00" }) + "\n")
    const dataRes2 = await handler(
      new Request("http://127.0.0.1:8787/api/data", {
        headers: { "If-None-Match": etag1! },
      }),
    )
    expect(dataRes2.status).toBe(200)
    expect(dataRes2.headers.get("etag")).not.toBe(etag1)
    const body2 = (await dataRes2.json()) as { records: Array<{ input: number }> }
    expect(body2.records.map((r) => r.input)).toEqual([111, 222])
  })

  test("starts and serves empty records cleanly when no log files exist yet", async () => {
    const dir = await tempDir()
    const handler = createDashboardFetch({ patterns: [join(dir, "*.jsonl")] })

    const res = await handler(new Request("http://127.0.0.1:8787/api/data"))
    expect(res.status).toBe(200)
    const body = (await res.json()) as { records: unknown[] }
    expect(body.records).toEqual([])
  })

  test("returns 404 for unknown routes", async () => {
    const dir = await tempDir()
    const handler = createDashboardFetch({ patterns: [join(dir, "*.jsonl")] })
    const res = await handler(new Request("http://127.0.0.1:8787/nope"))
    expect(res.status).toBe(404)
  })
})

const DEFAULT_COST: CostDisplayEmbed = {
  currency: "CNY",
  costUnit: "USD",
  rate: 6.77,
  symbol: "¥",
  decimals: 3,
  minDisplay: 0.01,
  chartLabel: "Cost (¥)",
  costNote: "JSONL cost is USD; displayed as CNY @ 6.77",
}

type FakeOpt = { value: string; textContent: string }
type FakeEl = {
  id: string
  value: string
  checked: boolean
  disabled: boolean
  hidden: boolean
  textContent: string
  title: string
  innerHTML: string
  style: Record<string, string>
  dataset: Record<string, string>
  attrs: Record<string, string>
  classes: Set<string>
  classList: {
    add: (c: string) => void
    remove: (c: string) => void
    toggle: (c: string, force?: boolean) => boolean
    contains: (c: string) => boolean
  }
  children: FakeOpt[]
  options: FakeOpt[]
  setAttribute: (k: string, v: string) => void
  getAttribute: (k: string) => string | null
  appendChild: (child: FakeOpt) => FakeOpt
  addEventListener: (type: string, fn: (e?: unknown) => void) => void
  dispatch: (type: string, extra?: Record<string, unknown>) => void
  getContext: () => null
}

function makeFakeDom() {
  const byId = new Map<string, FakeEl>()
  const makeEl = (id: string, initialValue = ""): FakeEl => {
    const listeners = new Map<string, Array<(e?: unknown) => void>>()
    const children: FakeOpt[] = []
    const attrs: Record<string, string> = {}
    const classes = new Set<string>()
    const el: FakeEl = {
      id,
      value: initialValue,
      checked: true,
      disabled: false,
      hidden: false,
      textContent: "",
      title: "",
      innerHTML: "",
      style: {},
      dataset: {},
      attrs,
      classes,
      classList: {
        add(c: string) { classes.add(c) },
        remove(c: string) { classes.delete(c) },
        toggle(c: string, force?: boolean) {
          const on = force !== undefined ? force : !classes.has(c)
          if (on) classes.add(c)
          else classes.delete(c)
          return on
        },
        contains(c: string) { return classes.has(c) },
      },
      children,
      options: children,
      setAttribute(k: string, v: string) { attrs[k] = v },
      getAttribute(k: string) { return k in attrs ? attrs[k] : null },
      appendChild(child: FakeOpt) {
        children.push(child)
        return child
      },
      addEventListener(type: string, fn: (e?: unknown) => void) {
        const list = listeners.get(type) ?? []
        list.push(fn)
        listeners.set(type, list)
      },
      dispatch(type: string, extra?: Record<string, unknown>) {
        if (el.disabled && type === "click") return
        for (const fn of listeners.get(type) ?? []) fn({ target: el, ...extra })
      },
      getContext() {
        return null
      },
    }
    byId.set(id, el)
    return el
  }

  for (const id of [
    "subtitle",
    "costNote",
    "summaryGrid",
    "heatmapGrid",
    "heatmapMeta",
    "heatmapLegend",
    "hmMetricTokens",
    "hmMetricCalls",
    "hmMetricCost",
    "hmMetricHit",
    "modelMixMeta",
    "modelMixRows",
    "thSessionCost",
    "sessionBody",
    "detailBody",
    "filterDateFrom",
    "filterDateTo",
    "presetAll",
    "presetToday",
    "dayPrev",
    "dayNext",
    "presetLastN",
    "presetLastNWrap",
    "filterSearch",
    "filterSearchClear",
    "filterReset",
    "toggleStack",
    "btnRefresh",
    "liveStatus",
  ]) {
    makeEl(id)
  }
  makeEl("filterLastDays", "7")
  for (const id of ["filterSession", "filterScope", "filterProducer", "filterProvider", "filterModel"]) {
    const el = makeEl(id, "all")
    el.appendChild({ value: "all", textContent: "All" })
  }
  makeEl("pageSize", "50")
  makeEl("autoRefresh", "0")

  const document = {
    getElementById(id: string) {
      return byId.get(id) ?? null
    },
    querySelectorAll() {
      return []
    },
    createElement(tag: string) {
      return { tag, value: "", textContent: "", className: "", style: {} }
    },
    body: {
      appendChild() {},
    },
  }
  return { document, byId }
}

function localDay(offset: number) {
  const d = new Date()
  d.setHours(12, 0, 0, 0)
  d.setDate(d.getDate() + offset)
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function runDashboard(html: string) {
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/)
  expect(scriptMatch).toBeTruthy()
  const { document, byId } = makeFakeDom()
  const runner = new Function("document", "fetch", "setInterval", "clearInterval", "setTimeout", "clearTimeout", scriptMatch![1])
  runner(document, async () => ({ ok: true, status: 304, headers: { get: () => null }, json: async () => ({}) }), () => 1, () => {}, setTimeout, clearTimeout)
  return byId
}

describe("genHTML (static vs live refresh behavior)", () => {
  test("static HTML omits live toolbar and sets LIVE_MODE = false", () => {
    const html = genHTML([JSON.parse(rec())], DEFAULT_COST)
    expect(html).toContain("var LIVE_MODE = false")
    expect(html).not.toContain('id="liveBar"')
    expect(html).not.toContain('id="btnRefresh"')
    expect(html).not.toContain('id="autoRefresh"')
  })

  test("model mix ranks models by total-token share and shows percentages", () => {
    const rows = [
      JSON.parse(rec({ messageKey: "a", modelId: "alpha", input: 300, output: 0, cacheRead: 100, cacheWrite: 0 })),
      JSON.parse(rec({ messageKey: "b", modelId: "beta", input: 100, output: 0, cacheRead: 0, cacheWrite: 0 })),
    ]
    const html = genHTML(rows, DEFAULT_COST, { live: true })
    expect(html).toContain('id="modelMixRows"')
    expect(html).toContain("Model Mix")

    const byId = runDashboard(html)
    expect(byId.get("summaryGrid")!.innerHTML).not.toContain(">Models<")

    const mix = byId.get("modelMixRows")!.innerHTML
    expect(byId.get("modelMixMeta")!.textContent).toBe("2 models \u00b7 500 tokens")
    expect(mix).toContain("width:max(2px,80.0%)")
    expect(mix).toContain("80.0%")
    expect(mix).toContain("20.0%")
    expect(mix.indexOf("alpha")).toBeLessThan(mix.indexOf("beta"))

    // README claim: the panel follows filters.
    byId.get("filterModel")!.value = "beta"
    ;(byId.get("filterModel")!.dispatch as (t: string) => void)("change")
    const filtered = byId.get("modelMixRows")!.innerHTML
    expect(filtered).toContain("beta")
    expect(filtered).not.toContain("alpha")
    expect(filtered).toContain("100.0%")
  })

  test("model mix shows <0.1% for tiny token shares", () => {
    const rows = [
      JSON.parse(rec({ messageKey: "a", modelId: "big", input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 })),
      JSON.parse(rec({ messageKey: "b", modelId: "tiny", input: 1, output: 0, cacheRead: 0, cacheWrite: 0 })),
    ]
    const byId = runDashboard(genHTML(rows, DEFAULT_COST, { live: true }))
    expect(byId.get("modelMixRows")!.innerHTML).toContain("<0.1%")
  })

  test("model mix shows an empty state when no rows match", () => {
    const byId = runDashboard(genHTML([], DEFAULT_COST, { live: true }))
    expect(byId.get("modelMixRows")!.innerHTML).toContain("No model data for the current filters.")
  })

  test("provider filter sits before model, acts as an independent AND filter, and handles missing providerId", async () => {
    const rows = [
      JSON.parse(rec({ messageKey: "k1", providerId: "acp", modelId: "shared-model", input: 100 })),
      JSON.parse(rec({ messageKey: "k2", providerId: "opencode", modelId: "shared-model", input: 200 })),
      JSON.parse(rec({ messageKey: "k3", modelId: "legacy-model", input: 300 })),
    ]
    const html = genHTML(rows, DEFAULT_COST, { live: true })
    expect(html).toContain('id="filterProvider"')
    expect(html.indexOf('id="filterProvider"')).toBeLessThan(html.indexOf('id="filterModel"'))
    expect(html).toContain('"providerId"')

    const byId = runDashboard(html)
    const provSel = byId.get("filterProvider")!
    const modelSel = byId.get("filterModel")!
    expect(provSel.children.map((o) => o.value)).toEqual(["all", "acp", "opencode", "unknown"])
    expect(modelSel.children.map((o) => o.value)).toEqual(["all", "legacy-model", "shared-model"])

    // Filtering by provider does not narrow the model dropdown options (independent AND filters).
    provSel.value = "acp"
    provSel.dispatch("change")
    expect(modelSel.children.map((o) => o.value)).toEqual(["all", "legacy-model", "shared-model"])
    expect(byId.get("detailBody")!.innerHTML).toContain("k1")
    expect(byId.get("detailBody")!.innerHTML).not.toContain("k2")
    expect(byId.get("detailBody")!.innerHTML).not.toContain("k3")

    // Combining provider + incompatible model yields 0 matching rows (true AND).
    modelSel.value = "legacy-model"
    modelSel.dispatch("change")
    expect(byId.get("modelMixRows")!.innerHTML).toContain("No model data for the current filters.")

    // Reset restores all selects, and search matches providerId.
    byId.get("filterReset")!.dispatch("click")
    expect(provSel.value).toBe("all")
    expect(modelSel.value).toBe("all")

    byId.get("filterSearch")!.value = "opencode"
    byId.get("filterSearch")!.dispatch("input")
    await Bun.sleep(230)
    expect(byId.get("detailBody")!.innerHTML).toContain("k2")
    expect(byId.get("detailBody")!.innerHTML).not.toContain("k1")

    // Search also matches normalized "unknown" when providerId is absent.
    byId.get("filterSearch")!.value = "unknown"
    byId.get("filterSearch")!.dispatch("input")
    await Bun.sleep(230)
    expect(byId.get("detailBody")!.innerHTML).toContain("k3")
    expect(byId.get("detailBody")!.innerHTML).not.toContain("k1")
  })

  test("time presets support All, Today, and custom Last N days with manual date override", () => {
    const today = localDay(0)
    const twoDaysAgo = localDay(-2)
    const tenDaysAgo = localDay(-10)
    const rows = [
      JSON.parse(rec({ messageKey: "old", created: `${tenDaysAgo}T10:00:00.000+00:00` })),
      JSON.parse(rec({ messageKey: "mid", created: `${twoDaysAgo}T10:00:00.000+00:00` })),
      JSON.parse(rec({ messageKey: "now", created: `${today}T10:00:00.000+00:00` })),
    ]
    const html = genHTML(rows, DEFAULT_COST)
    expect(html).toContain('id="presetAll"')
    expect(html).toContain('id="presetToday"')
    expect(html).toContain('id="presetLastN"')
    expect(html).toContain('id="filterLastDays"')

    const byId = runDashboard(html)
    // Default is All (full date range)
    expect(byId.get("presetAll")!.getAttribute("aria-pressed")).toBe("true")
    expect(byId.get("filterDateFrom")!.value).toBe(tenDaysAgo)
    expect(byId.get("filterDateTo")!.value).toBe(today)

    // Today filters to today's date only
    byId.get("presetToday")!.dispatch("click")
    expect(byId.get("presetToday")!.getAttribute("aria-pressed")).toBe("true")
    expect(byId.get("presetAll")!.getAttribute("aria-pressed")).toBe("false")
    expect(byId.get("filterDateFrom")!.value).toBe(today)
    expect(byId.get("filterDateTo")!.value).toBe(today)
    expect(byId.get("detailBody")!.innerHTML).toContain("now")
    expect(byId.get("detailBody")!.innerHTML).not.toContain("mid")
    expect(byId.get("detailBody")!.innerHTML).not.toContain("old")

    // Focusing or clicking the Last-N numeric input (or its "days" label) activates Last N days
    byId.get("filterLastDays")!.dispatch("focus")
    expect(byId.get("presetLastN")!.getAttribute("aria-pressed")).toBe("true")
    expect(byId.get("presetToday")!.getAttribute("aria-pressed")).toBe("false")
    byId.get("presetAll")!.dispatch("click")
    expect(byId.get("presetAll")!.getAttribute("aria-pressed")).toBe("true")
    byId.get("filterLastDays")!.dispatch("click")
    expect(byId.get("presetLastN")!.getAttribute("aria-pressed")).toBe("true")

    // Last N days with N=3 includes today, yesterday, twoDaysAgo (excludes tenDaysAgo)
    byId.get("filterLastDays")!.value = "3"
    byId.get("filterLastDays")!.dispatch("input")
    expect(byId.get("presetLastN")!.getAttribute("aria-pressed")).toBe("true")
    expect(byId.get("filterDateFrom")!.value).toBe(twoDaysAgo)
    expect(byId.get("filterDateTo")!.value).toBe(today)
    expect(byId.get("detailBody")!.innerHTML).toContain("now")
    expect(byId.get("detailBody")!.innerHTML).toContain("mid")
    expect(byId.get("detailBody")!.innerHTML).not.toContain("old")

    // Manual date edit clears active preset highlight
    byId.get("filterDateFrom")!.value = tenDaysAgo
    byId.get("filterDateFrom")!.dispatch("change")
    expect(byId.get("presetLastN")!.getAttribute("aria-pressed")).toBe("false")
    expect(byId.get("presetAll")!.getAttribute("aria-pressed")).toBe("false")
    expect(byId.get("detailBody")!.innerHTML).toContain("old")

    // Reset restores All preset and full date range
    byId.get("filterReset")!.dispatch("click")
    expect(byId.get("presetAll")!.getAttribute("aria-pressed")).toBe("true")
    expect(byId.get("filterDateFrom")!.value).toBe(tenDaysAgo)
    expect(byId.get("filterDateTo")!.value).toBe(today)
  })

  test("filter panel separates time+reset, facets, and full-width search row with inline clear and active count", () => {
    const rows = [
      JSON.parse(rec({ messageKey: "alpha_key", providerId: "acp", modelId: "m1" })),
      JSON.parse(rec({ messageKey: "beta_key", providerId: "opencode", modelId: "m2" })),
    ]
    const html = genHTML(rows, DEFAULT_COST)
    expect(html).toContain('class="filter-panel"')
    expect(html).toContain('class="fp-time-row"')
    expect(html).toContain('class="fp-facets"')
    expect(html).toContain('class="fp-search-row"')
    expect(html).toContain('class="table-controls"')
    expect(html.indexOf('id="summaryGrid"')).toBeLessThan(html.indexOf('class="filter-panel"'))
    expect(html.indexOf('class="filter-panel"')).toBeLessThan(html.indexOf('class="model-mix"'))
    expect(html.indexOf('id="filterReset"')).toBeLessThan(html.indexOf('class="fp-facets"'))
    expect(html.indexOf('class="fp-facets"')).toBeLessThan(html.indexOf('class="fp-search-row"'))

    const byId = runDashboard(html)
    const resetBtn = byId.get("filterReset")!
    const clearBtn = byId.get("filterSearchClear")!
    const searchEl = byId.get("filterSearch")!

    expect(resetBtn.textContent).toBe("Reset")
    expect(resetBtn.getAttribute("data-active")).toBe("false")
    expect(clearBtn.hidden).toBe(true)

    byId.get("filterProvider")!.value = "acp"
    byId.get("filterProvider")!.dispatch("change")
    expect(resetBtn.textContent).toBe("Reset (1)")
    expect(resetBtn.getAttribute("data-active")).toBe("true")

    searchEl.value = "alpha"
    searchEl.dispatch("input")
    expect(clearBtn.hidden).toBe(false)
    expect(resetBtn.textContent).toBe("Reset (2)")

    // Inline clear clears search immediately and restores rows
    clearBtn.dispatch("click")
    expect(searchEl.value).toBe("")
    expect(clearBtn.hidden).toBe(true)
    expect(resetBtn.textContent).toBe("Reset (1)")

    // Escape key in search also clears search
    searchEl.value = "beta"
    searchEl.dispatch("input")
    expect(clearBtn.hidden).toBe(false)
    searchEl.dispatch("keydown", { key: "Escape" })
    expect(searchEl.value).toBe("")
    expect(clearBtn.hidden).toBe(true)

    resetBtn.dispatch("click")
    expect(resetBtn.textContent).toBe("Reset")
    expect(resetBtn.getAttribute("data-active")).toBe("false")
  })

  test("live refresh rebuilds filters without duplicating options, preserves user filters, and only extends pinned date range", async () => {
    const initial = [JSON.parse(rec({ messageKey: "m1", rootSessionId: "ses_1", modelId: "m1", created: "2026-01-01T10:00:00.000+08:00" }))]
    const html = genHTML(initial, DEFAULT_COST, { live: true })
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/)
    expect(scriptMatch).toBeTruthy()

    const { document, byId } = makeFakeDom()
    const calls: Array<{ url: string; ifNoneMatch: string | null }> = []
    let nextResponses: Array<{ status: number; etag?: string; body?: unknown }> = [
      {
        status: 200,
        etag: '"v2"',
        body: {
          records: [
            ...initial,
            JSON.parse(rec({ messageKey: "m2", rootSessionId: "ses_2", modelId: "m2", created: "2026-01-02T10:00:00.000+08:00" })),
          ],
          cost: DEFAULT_COST,
          updatedAt: "2026-01-02T10:00:05.000Z",
        },
      },
      { status: 304, etag: '"v2"' },
      {
        status: 200,
        etag: '"v3"',
        body: {
          records: [
            ...initial,
            JSON.parse(rec({ messageKey: "m2", rootSessionId: "ses_2", modelId: "m2", created: "2026-01-02T10:00:00.000+08:00" })),
            JSON.parse(rec({ messageKey: "m3", rootSessionId: "ses_2", modelId: "m2", created: "2026-01-03T10:00:00.000+08:00" })),
          ],
          cost: DEFAULT_COST,
          updatedAt: "2026-01-03T10:00:05.000Z",
        },
      },
    ]

    const fakeFetch = async (url: string, init?: { headers?: Record<string, string> }) => {
      calls.push({ url, ifNoneMatch: init?.headers?.["If-None-Match"] ?? null })
      const next = nextResponses.shift()!
      return {
        ok: next.status >= 200 && next.status < 300,
        status: next.status,
        headers: { get: (k: string) => (k.toLowerCase() === "etag" ? (next.etag ?? null) : null) },
        json: async () => next.body,
      }
    }

    const runner = new Function("document", "fetch", "setInterval", "clearInterval", "setTimeout", "clearTimeout", scriptMatch![1])
    runner(document, fakeFetch, () => 1, () => {}, () => 1, () => {})

    // Initial state: 1 session, date range pinned to 2026-01-01..2026-01-01, status shows initial timestamp (not "Live")
    expect(byId.get("liveStatus")!.textContent).toMatch(/^Last updated: \d{2}:\d{2}:\d{2}$/)
    expect(byId.get("modelMixRows")!.innerHTML).toContain("100.0%")
    expect(byId.get("filterDateFrom")!.value).toBe("2026-01-01")
    expect(byId.get("filterDateTo")!.value).toBe("2026-01-01")
    const selSession = byId.get("filterSession")!
    selSession.value = "ses_1"

    // Trigger manual refresh #1 (200 with new day 2026-01-02 + ses_2)
    ;(byId.get("btnRefresh")!.dispatch as (t: string) => void)("click")
    await Bun.sleep(10)

    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe("/api/data")
    expect(byId.get("liveStatus")!.textContent).toMatch(/^Last updated: \d{2}:\d{2}:\d{2}$/)
    // No duplicate options: All + ses_1 + ses_2 = 3
    expect((selSession.children as Array<{ value: string }>).map((o) => o.value)).toEqual(["all", "ses_1", "ses_2"])
    // Selected session preserved
    expect(selSession.value).toBe("ses_1")
    // Pinned dateTo extended to 2026-01-02
    expect(byId.get("filterDateTo")!.value).toBe("2026-01-02")

    // Trigger manual refresh #2 (304 Not Modified) -> sends If-None-Match and keeps consistent "Last updated:" label
    ;(byId.get("btnRefresh")!.dispatch as (t: string) => void)("click")
    await Bun.sleep(10)
    expect(calls[1].ifNoneMatch).toBe('"v2"')
    expect(byId.get("liveStatus")!.textContent).toMatch(/^Last updated: \d{2}:\d{2}:\d{2}$/)

    // User manually narrows filterDateTo to 2026-01-01, then refresh #3 brings 2026-01-03
    byId.get("filterDateTo")!.value = "2026-01-01"
    ;(byId.get("btnRefresh")!.dispatch as (t: string) => void)("click")
    await Bun.sleep(10)
    expect(byId.get("filterDateTo")!.value).toBe("2026-01-01")
  })

  test("live refresh preserves provider filter and keeps Today / Last N days presets anchored", async () => {
    const today = localDay(0)
    const twoDaysAgo = localDay(-2)
    const initial = [
      JSON.parse(rec({ messageKey: "k_old", providerId: "acp", created: "2026-01-01T10:00:00.000+00:00" })),
      JSON.parse(rec({ messageKey: "k_today", providerId: "acp", created: `${today}T10:00:00.000+00:00` })),
    ]
    const html = genHTML(initial, DEFAULT_COST, { live: true })
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/)
    expect(scriptMatch).toBeTruthy()

    const { document, byId } = makeFakeDom()
    const payloads = [
      {
        records: [
          ...initial,
          JSON.parse(rec({ messageKey: "k_other", providerId: "opencode", created: `${today}T11:00:00.000+00:00` })),
          JSON.parse(rec({ messageKey: "k_mid", providerId: "acp", created: `${twoDaysAgo}T10:00:00.000+00:00` })),
        ],
        cost: DEFAULT_COST,
        updatedAt: `${today}T11:05:00.000Z`,
      },
      {
        records: [
          ...initial,
          JSON.parse(rec({ messageKey: "k_other", providerId: "opencode", created: `${today}T11:00:00.000+00:00` })),
          JSON.parse(rec({ messageKey: "k_mid", providerId: "acp", created: `${twoDaysAgo}T10:00:00.000+00:00` })),
        ],
        cost: DEFAULT_COST,
        updatedAt: `${today}T11:06:00.000Z`,
      },
    ]
    const fakeFetch = async () => ({
      ok: true,
      status: 200,
      headers: { get: () => `"${payloads.length}"` },
      json: async () => payloads.shift(),
    })

    const runner = new Function("document", "fetch", "setInterval", "clearInterval", "setTimeout", "clearTimeout", scriptMatch![1])
    runner(document, fakeFetch, () => 1, () => {}, setTimeout, clearTimeout)

    byId.get("filterProvider")!.value = "acp"
    byId.get("presetToday")!.dispatch("click")
    expect(byId.get("filterDateFrom")!.value).toBe(today)
    expect(byId.get("filterDateTo")!.value).toBe(today)

    // Refresh #1 keeps Today preset and filterProvider = acp
    byId.get("btnRefresh")!.dispatch("click")
    await Bun.sleep(10)
    expect(byId.get("filterProvider")!.value).toBe("acp")
    expect(byId.get("presetToday")!.getAttribute("aria-pressed")).toBe("true")
    expect(byId.get("filterDateFrom")!.value).toBe(today)
    expect(byId.get("filterDateTo")!.value).toBe(today)
    expect(byId.get("detailBody")!.innerHTML).toContain("k_today")
    expect(byId.get("detailBody")!.innerHTML).not.toContain("k_other")
    expect(byId.get("detailBody")!.innerHTML).not.toContain("k_mid")

    // Switch to Last 3 days and refresh #2 -> keeps Last 3 days anchored
    byId.get("filterLastDays")!.value = "3"
    byId.get("filterLastDays")!.dispatch("input")
    byId.get("btnRefresh")!.dispatch("click")
    await Bun.sleep(10)
    expect(byId.get("presetLastN")!.getAttribute("aria-pressed")).toBe("true")
    expect(byId.get("filterDateFrom")!.value).toBe(twoDaysAgo)
    expect(byId.get("filterDateTo")!.value).toBe(today)
    expect(byId.get("detailBody")!.innerHTML).toContain("k_mid")
    expect(byId.get("detailBody")!.innerHTML).not.toContain("k_old")
  })

  test("day stepper (< Today >) steps calendar days, respects bounds, and stays pinned across live refresh", async () => {
    const today = localDay(0)
    const yesterday = localDay(-1)
    const twoDaysAgo = localDay(-2)
    const rows = [
      JSON.parse(rec({ messageKey: "d2", created: `${twoDaysAgo}T10:00:00.000+00:00` })),
      JSON.parse(rec({ messageKey: "d1", created: `${yesterday}T10:00:00.000+00:00` })),
      JSON.parse(rec({ messageKey: "d0", created: `${today}T10:00:00.000+00:00` })),
    ]
    const html = genHTML(rows, DEFAULT_COST, { live: true })
    expect(html).toContain('class="fp-day-nav"')
    expect(html).toContain('id="dayPrev"')
    expect(html).toContain('id="dayNext"')
    // Day stepper sits between range presets and date inputs
    expect(html.indexOf('class="fp-presets"')).toBeLessThan(html.indexOf('class="fp-day-nav"'))
    expect(html.indexOf('class="fp-day-nav"')).toBeLessThan(html.indexOf('class="fp-dates"'))

    const byId = runDashboard(html)
    const dayPrev = byId.get("dayPrev")!
    const dayNext = byId.get("dayNext")!
    const presetToday = byId.get("presetToday")!

    // Default All ends at today -> > is disabled, < jumps to yesterday
    expect(dayNext.disabled).toBe(true)
    expect(dayNext.title).toBe("Already at latest day")
    expect(dayPrev.disabled).toBe(false)
    expect(dayPrev.title).toBe(`Previous day (${yesterday})`)

    dayPrev.dispatch("click")
    expect(byId.get("filterDateFrom")!.value).toBe(yesterday)
    expect(byId.get("filterDateTo")!.value).toBe(yesterday)
    expect(presetToday.getAttribute("aria-pressed")).toBe("false")
    expect(presetToday.classList.contains("active")).toBe(false)
    expect(byId.get("filterReset")!.textContent).toBe("Reset (1)")
    expect(dayNext.disabled).toBe(false)
    expect(dayNext.title).toBe(`Next day (${today})`)
    expect(dayPrev.disabled).toBe(false)
    expect(byId.get("detailBody")!.innerHTML).toContain("d1")
    expect(byId.get("detailBody")!.innerHTML).not.toContain("d0")
    expect(byId.get("detailBody")!.innerHTML).not.toContain("d2")

    // Step < to earliest day -> < disables at fullMinDate
    dayPrev.dispatch("click")
    expect(byId.get("filterDateFrom")!.value).toBe(twoDaysAgo)
    expect(byId.get("filterDateTo")!.value).toBe(twoDaysAgo)
    expect(dayPrev.disabled).toBe(true)
    expect(dayPrev.title).toBe("No earlier dates")
    expect(dayNext.disabled).toBe(false)
    expect(byId.get("detailBody")!.innerHTML).toContain("d2")

    // Step > back to yesterday, then > to today -> Today becomes active and > disables
    dayNext.dispatch("click")
    expect(byId.get("filterDateFrom")!.value).toBe(yesterday)
    expect(byId.get("filterDateTo")!.value).toBe(yesterday)
    expect(presetToday.getAttribute("aria-pressed")).toBe("false")

    dayNext.dispatch("click")
    expect(byId.get("filterDateFrom")!.value).toBe(today)
    expect(byId.get("filterDateTo")!.value).toBe(today)
    expect(presetToday.getAttribute("aria-pressed")).toBe("true")
    expect(presetToday.classList.contains("active")).toBe(true)
    expect(dayNext.disabled).toBe(true)
    expect(byId.get("detailBody")!.innerHTML).toContain("d0")

    // From All/Last N, Today snaps to today and < steps to yesterday
    byId.get("presetAll")!.dispatch("click")
    expect(dayNext.disabled).toBe(true)
    dayPrev.dispatch("click")
    expect(byId.get("filterDateFrom")!.value).toBe(yesterday)
    presetToday.dispatch("click")
    expect(byId.get("filterDateFrom")!.value).toBe(today)
    expect(presetToday.getAttribute("aria-pressed")).toBe("true")
  })

  test("day stepper anchors to To on historical static exports and stays pinned when live data adds a new day", async () => {
    const today = localDay(0)
    const yesterday = localDay(-1)
    const twoDaysAgo = localDay(-2)

    // Historical export (All = 2026-01-01..2026-01-05): first < lands on To (2026-01-05)
    const pastRows = [
      JSON.parse(rec({ messageKey: "p1", created: "2026-01-01T10:00:00.000+00:00" })),
      JSON.parse(rec({ messageKey: "p5", created: "2026-01-05T10:00:00.000+00:00" })),
    ]
    const pastById = runDashboard(genHTML(pastRows, DEFAULT_COST))
    pastById.get("dayPrev")!.dispatch("click")
    expect(pastById.get("filterDateFrom")!.value).toBe("2026-01-05")
    expect(pastById.get("filterDateTo")!.value).toBe("2026-01-05")
    pastById.get("dayPrev")!.dispatch("click")
    expect(pastById.get("filterDateFrom")!.value).toBe("2026-01-04")
    pastById.get("dayNext")!.dispatch("click")
    expect(pastById.get("filterDateFrom")!.value).toBe("2026-01-05")

    // Empty dataset disables both < and >
    const emptyById = runDashboard(genHTML([], DEFAULT_COST))
    expect(emptyById.get("dayPrev")!.disabled).toBe(true)
    expect(emptyById.get("dayPrev")!.title).toBe("No earlier dates")
    expect(emptyById.get("dayNext")!.disabled).toBe(true)
    expect(emptyById.get("dayNext")!.title).toBe("Already at latest day")

    // Live refresh: user pins yesterday when yesterday === fullMaxDate, then today arrives
    const initial = [
      JSON.parse(rec({ messageKey: "k_prev", created: `${twoDaysAgo}T10:00:00.000+00:00` })),
      JSON.parse(rec({ messageKey: "k_yest", created: `${yesterday}T10:00:00.000+00:00` })),
    ]
    const liveHtml = genHTML(initial, DEFAULT_COST, { live: true })
    const scriptMatch = liveHtml.match(/<script>([\s\S]*?)<\/script>/)
    expect(scriptMatch).toBeTruthy()
    const { document, byId } = makeFakeDom()
    const fakeFetch = async () => ({
      ok: true,
      status: 200,
      headers: { get: () => '"v2"' },
      json: async () => ({
        records: [
          ...initial,
          JSON.parse(rec({ messageKey: "k_today", created: `${today}T10:00:00.000+00:00` })),
        ],
        cost: DEFAULT_COST,
        updatedAt: `${today}T10:05:00.000Z`,
      }),
    })
    const runner = new Function("document", "fetch", "setInterval", "clearInterval", "setTimeout", "clearTimeout", scriptMatch![1])
    runner(document, fakeFetch, () => 1, () => {}, () => 1, () => {})

    byId.get("dayPrev")!.dispatch("click")
    expect(byId.get("filterDateFrom")!.value).toBe(yesterday)
    expect(byId.get("filterDateTo")!.value).toBe(yesterday)
    expect(byId.get("dayNext")!.disabled).toBe(false)

    byId.get("btnRefresh")!.dispatch("click")
    await Bun.sleep(10)
    expect(byId.get("filterDateFrom")!.value).toBe(yesterday)
    expect(byId.get("filterDateTo")!.value).toBe(yesterday)
    expect(byId.get("detailBody")!.innerHTML).toContain("k_yest")
    expect(byId.get("detailBody")!.innerHTML).not.toContain("k_today")
  })

  test("calendar heatmap sits between filter panel and model mix, switches metrics, filters on day click, and survives live refresh", async () => {
    const today = localDay(0)
    const yesterday = localDay(-1)
    const twoDaysAgo = localDay(-2)
    const rows = [
      // twoDaysAgo: 1 call, high tokens (1000), low cost (0.01), low hit (20%)
      JSON.parse(rec({ messageKey: "h_t2", providerId: "acp", created: `${twoDaysAgo}T10:00:00.000+00:00`, input: 800, output: 0, cacheRead: 200, cacheWrite: 0, cost: 0.01, hitPercent: 20 })),
      // yesterday: 2 calls, medium tokens (300 total), highest cost (0.50), high hit (95%)
      JSON.parse(rec({ messageKey: "h_y1", providerId: "acp", created: `${yesterday}T10:00:00.000+00:00`, input: 10, output: 10, cacheRead: 130, cacheWrite: 0, cost: 0.25, hitPercent: 95 })),
      JSON.parse(rec({ messageKey: "h_y2", providerId: "opencode", created: `${yesterday}T11:00:00.000+00:00`, input: 10, output: 10, cacheRead: 130, cacheWrite: 0, cost: 0.25, hitPercent: 95 })),
      // today: 1 call, small tokens (100), skippedForHit=true (no plottable hit)
      JSON.parse(rec({ messageKey: "h_d0", providerId: "acp", created: `${today}T10:00:00.000+00:00`, input: 100, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0.02, hitPercent: null, skippedForHit: true })),
    ]
    const html = genHTML(rows, DEFAULT_COST, { live: true })

    // Placement: summaryGrid -> filter-panel -> activity-heatmap -> model-mix
    expect(html).toContain('class="activity-heatmap"')
    expect(html.indexOf('class="filter-panel"')).toBeLessThan(html.indexOf('class="activity-heatmap"'))
    expect(html.indexOf('class="activity-heatmap"')).toBeLessThan(html.indexOf('class="model-mix"'))

    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/)
    expect(scriptMatch).toBeTruthy()
    const { document, byId } = makeFakeDom()
    const fakeFetch = async () => ({
      ok: true,
      status: 200,
      headers: { get: () => '"v2"' },
      json: async () => ({
        records: [
          ...rows,
          JSON.parse(rec({ messageKey: "h_y3", providerId: "acp", created: `${yesterday}T12:00:00.000+00:00`, input: 1500, output: 0, cacheRead: 500, cacheWrite: 0, cost: 0.80, hitPercent: 25 })),
        ],
        cost: DEFAULT_COST,
        updatedAt: `${today}T12:05:00.000Z`,
      }),
    })
    const runner = new Function("document", "fetch", "setInterval", "clearInterval", "setTimeout", "clearTimeout", scriptMatch![1])
    runner(document, fakeFetch, () => 1, () => {}, () => 1, () => {})

    const grid = byId.get("heatmapGrid")!
    const meta = byId.get("heatmapMeta")!
    const legend = byId.get("heatmapLegend")!

    // Default metric = tokens: twoDaysAgo (1000) is level 4, today (100) is level 1
    expect(byId.get("hmMetricTokens")!.getAttribute("aria-pressed")).toBe("true")
    expect(grid.innerHTML).toContain(`data-date="${twoDaysAgo}" data-level="4"`)
    expect(grid.innerHTML).toContain(`data-date="${today}" data-level="1"`)
    expect(meta.textContent).toContain("3 active days")
    expect(meta.textContent).toContain("4 calls")
    expect(legend.innerHTML).toContain("Less")
    expect(legend.innerHTML).toContain("More")

    // Switch metric to calls: yesterday (2 calls) is level 4, others (1 call) are level 1
    byId.get("hmMetricCalls")!.dispatch("click")
    expect(byId.get("hmMetricCalls")!.getAttribute("aria-pressed")).toBe("true")
    expect(byId.get("hmMetricTokens")!.getAttribute("aria-pressed")).toBe("false")
    expect(grid.innerHTML).toContain(`data-date="${yesterday}" data-level="4"`)
    expect(grid.innerHTML).toContain(`data-date="${twoDaysAgo}" data-level="1"`)

    // Switch metric to cost: yesterday (0.50) is level 4, twoDaysAgo (0.01) is level 1
    byId.get("hmMetricCost")!.dispatch("click")
    expect(grid.innerHTML).toContain(`data-date="${yesterday}" data-level="4"`)
    expect(grid.innerHTML).toContain(`data-date="${twoDaysAgo}" data-level="1"`)

    // Switch metric to hit: yesterday (95%) -> level 4, twoDaysAgo (20%) -> level 1, today (skipped) -> level 0
    byId.get("hmMetricHit")!.dispatch("click")
    expect(grid.innerHTML).toContain('data-mode="hit"')
    expect(grid.innerHTML).toContain(`data-date="${yesterday}" data-level="4"`)
    expect(grid.innerHTML).toContain(`data-date="${twoDaysAgo}" data-level="1"`)
    expect(grid.innerHTML).toContain(`data-date="${today}" data-level="0"`)
    expect(legend.innerHTML).toContain("&gt;90%")

    // Facet filter narrows heatmap data (acp excludes opencode's yesterday call)
    byId.get("hmMetricCalls")!.dispatch("click")
    byId.get("filterProvider")!.value = "acp"
    byId.get("filterProvider")!.dispatch("change")
    expect(meta.textContent).toContain("3 calls")
    // All 3 days now have 1 acp call -> equal positive values get level 4
    expect(grid.innerHTML).toContain(`data-date="${yesterday}" data-level="4"`)
    expect(grid.innerHTML).toContain(`data-date="${twoDaysAgo}" data-level="4"`)
    byId.get("filterProvider")!.value = "all"
    byId.get("filterProvider")!.dispatch("change")

    // Clicking a day cell selects that single day, dims others, and clicking again restores All
    const clickCell = (dateStr: string) => {
      const target = {
        getAttribute: (k: string) => (k === "data-date" ? dateStr : null),
        closest: (sel: string) => (sel === ".hm-cell" ? target : null),
      }
      grid.dispatch("click", { target })
    }
    clickCell(yesterday)
    expect(byId.get("filterDateFrom")!.value).toBe(yesterday)
    expect(byId.get("filterDateTo")!.value).toBe(yesterday)
    expect(byId.get("filterReset")!.textContent).toBe("Reset (1)")
    expect(grid.innerHTML).toContain(`data-date="${yesterday}"`)
    expect(grid.innerHTML).toMatch(new RegExp(`class="hm-cell hm-selected"[^>]*data-date="${yesterday}"`))
    expect(grid.innerHTML).toMatch(new RegExp(`class="hm-cell hm-dim"[^>]*data-date="${twoDaysAgo}"`))
    expect(byId.get("detailBody")!.innerHTML).toContain("h_y1")
    expect(byId.get("detailBody")!.innerHTML).not.toContain("h_t2")

    // Live refresh preserves metric mode (calls) and pinned day (yesterday), while updating yesterday's data
    byId.get("btnRefresh")!.dispatch("click")
    await Bun.sleep(10)
    expect(byId.get("hmMetricCalls")!.getAttribute("aria-pressed")).toBe("true")
    expect(byId.get("filterDateFrom")!.value).toBe(yesterday)
    expect(meta.textContent).toContain("5 calls")
    expect(byId.get("detailBody")!.innerHTML).toContain("h_y3")

    // Clicking the already-selected day toggles back to All
    clickCell(yesterday)
    expect(byId.get("presetAll")!.getAttribute("aria-pressed")).toBe("true")
    expect(byId.get("filterDateFrom")!.value).toBe(twoDaysAgo)
    expect(byId.get("filterDateTo")!.value).toBe(today)

    // Empty dataset renders 0 active days cleanly
    const emptyById = runDashboard(genHTML([], DEFAULT_COST))
    expect(emptyById.get("heatmapMeta")!.textContent).toContain("0 active days")

    // Max-tied days still receive level 4, and month label spans never overflow column 54
    const fourDaysAgo = localDay(-4)
    const threeDaysAgo = localDay(-3)
    const tieRows = [
      JSON.parse(rec({ messageKey: "t_low", created: `${fourDaysAgo}T10:00:00.000+00:00`, input: 10, output: 0, cacheRead: 0, cacheWrite: 0 })),
      JSON.parse(rec({ messageKey: "t_m1", created: `${threeDaysAgo}T10:00:00.000+00:00`, input: 1000, output: 0, cacheRead: 0, cacheWrite: 0 })),
      JSON.parse(rec({ messageKey: "t_m2", created: `${twoDaysAgo}T10:00:00.000+00:00`, input: 1000, output: 0, cacheRead: 0, cacheWrite: 0 })),
      JSON.parse(rec({ messageKey: "t_m3", created: `${yesterday}T10:00:00.000+00:00`, input: 1000, output: 0, cacheRead: 0, cacheWrite: 0 })),
      JSON.parse(rec({ messageKey: "t_m4", created: `${today}T10:00:00.000+00:00`, input: 1000, output: 0, cacheRead: 0, cacheWrite: 0 })),
    ]
    const tieById = runDashboard(genHTML(tieRows, DEFAULT_COST))
    const tieGrid = tieById.get("heatmapGrid")!.innerHTML
    expect(tieGrid).toContain(`data-date="${fourDaysAgo}" data-level="1"`)
    expect(tieGrid).toContain(`data-date="${threeDaysAgo}" data-level="4"`)
    expect(tieGrid).toContain(`data-date="${today}" data-level="4"`)
    for (const m of tieGrid.matchAll(/grid-column:(\d+) \/ span (\d+)/g)) {
      expect(Number(m[1]) + Number(m[2]) - 1).toBeLessThanOrEqual(54)
    }
  })
})
