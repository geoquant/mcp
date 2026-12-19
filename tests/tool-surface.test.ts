import { env, exports } from 'cloudflare:workers'
import { http, HttpResponse } from 'msw'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { operation, tools as generatedTools } from '../src/generated/forge-mcp'
import { API_BASE, cfAccountsSuccess, cfSuccess } from './helpers/cloudflare-api'
import {
  MCP_URL,
  type McpToolResult,
  mcpToolCallRequest,
  mcpToolListRequest,
  modernMcpRequest,
  parseMcpResult,
  toolText
} from './helpers/mcp'
import { type JsonSchema, acceptsArguments, minimalArguments } from './helpers/schema-arguments'
import { server } from './setup/msw'

/**
 * Every tool every surface lists, called through the real worker.
 *
 * For each surface (codemode over 2025-era JSON-RPC, codemode 2026-07-28
 * without and with MCP Apps, and the direct tools at `?codemode=false`) this
 * pulls `tools/list` and:
 *
 * - fails on a listed tool without a row in {@link COVERAGE} (a generated
 *   direct tool is covered by its forge group), and on a row no surface lists;
 * - calls each codemode and App tool end to end, and one tool of every forge
 *   group of the direct tools, with the Cloudflare API served by MSW;
 * - calls every tool, all ~3,000 direct tools included, with an unknown
 *   argument, which must be refused before any request or sandbox run, and
 *   checks the listed input schema says so (`additionalProperties: false`),
 *   except for the tools in the allowlists below;
 * - prints the numbers of each surface's listing and holds codemode's
 *   listing to a byte budget.
 *
 * Run `npx vitest run tests/tool-surface.test.ts --silent=false --reporter=verbose`
 * to see the numbers table.
 */

/**
 * codemode tools whose input is a non-strict `z.object`: they list no
 * `additionalProperties: false` and accept (and drop) an unknown argument.
 * Ticket AX-258 makes them strict and empties this set. Until then the test
 * asserts today's behaviour, so once a tool here is strict the test fails
 * until its name is removed.
 */
const NON_STRICT_INPUT_ALLOWLIST: ReadonlySet<string> = new Set(['docs', 'execute', 'search'])

/**
 * MCP App tools whose input accepts an unknown argument. `d1_studio`'s input
 * (`D1StudioInputSchema` in src/d1-studio/contract.ts, and its `steps` items)
 * is a non-strict `z.object`: codemode lists it without
 * `additionalProperties: false`, while the direct tools' listing, built with
 * `z.toJSONSchema`, says `additionalProperties: false`, and on both an unknown
 * argument is dropped and the call goes ahead. It has no ticket yet; the pull
 * request that added this test flags it. The test asserts today's behaviour on
 * each surface, so once the input is strict it fails until the name is removed.
 */
const LENIENT_APP_INPUT_ALLOWLIST: ReadonlySet<string> = new Set(['d1_studio'])

/**
 * The most bytes each codemode surface's `tools/list` response may take, with
 * `submit_feedback` configured (the largest listing). Set a few percent above
 * the size measured when the budget was last changed. A change that grows the
 * listing past it fails here: shrink the change, or, when the growth is
 * wanted, set the budget to the new size the failure prints plus ~3%, rounded
 * up to a thousand bytes, in the same pull request. Lower it whenever the
 * listing shrinks for good, so the headroom stays small.
 *
 * Measured when set: 80,805, 84,916 and 104,703 bytes (8, 8 and 11 tools).
 */
const CODE_MODE_2025_TOOLS_LIST_BYTE_BUDGET = 84_000
const CODE_MODE_2026_TOOLS_LIST_BYTE_BUDGET = 88_000
const CODE_MODE_2026_APPS_TOOLS_LIST_BYTE_BUDGET = 108_000

/** The argument no tool declares, sent to every tool. */
const UNKNOWN_ARGUMENT = 'unexpected_argument'

const ACCOUNT_ID = '023e105f4ecef8ad9ca31a8372d0c353'
const ZONE_ID = '0000000000000000000000000000000f'
const ZONE = 'example.com'
const DATABASE_ID = 'f4b2c1d0-0000-4000-8000-000000000001'
const TOKEN = 'cfat_tool-surface-test'
const FEEDBACK_URL = 'https://feedback.example.com/v1/feedback'
const DIRECT_URL = `${MCP_URL}?codemode=false`
const API_PATH = new URL(API_BASE).pathname

type SurfaceName = 'codemode 2025' | 'codemode 2026' | 'codemode 2026 + Apps' | 'direct'

interface Surface {
  readonly name: SurfaceName
  readonly codemode: boolean
  readonly budget?: { readonly name: string; readonly bytes: number }
  list(): Request
  call(name: string, args: Record<string, unknown>, id: number): Request
}

const SURFACES: ReadonlyArray<Surface> = [
  {
    name: 'codemode 2025',
    codemode: true,
    budget: {
      name: 'CODE_MODE_2025_TOOLS_LIST_BYTE_BUDGET',
      bytes: CODE_MODE_2025_TOOLS_LIST_BYTE_BUDGET
    },
    list: () => mcpToolListRequest(TOKEN),
    call: (name, args, id) => mcpToolCallRequest(TOKEN, name, args, id)
  },
  {
    name: 'codemode 2026',
    codemode: true,
    budget: {
      name: 'CODE_MODE_2026_TOOLS_LIST_BYTE_BUDGET',
      bytes: CODE_MODE_2026_TOOLS_LIST_BYTE_BUDGET
    },
    list: () => modernMcpRequest(TOKEN, 'tools/list'),
    call: (name, args, id) =>
      modernMcpRequest(TOKEN, 'tools/call', { name, arguments: args }, { id })
  },
  {
    name: 'codemode 2026 + Apps',
    codemode: true,
    budget: {
      name: 'CODE_MODE_2026_APPS_TOOLS_LIST_BYTE_BUDGET',
      bytes: CODE_MODE_2026_APPS_TOOLS_LIST_BYTE_BUDGET
    },
    list: () => modernMcpRequest(TOKEN, 'tools/list', {}, { mcpApps: true }),
    call: (name, args, id) =>
      modernMcpRequest(TOKEN, 'tools/call', { name, arguments: args }, { id, mcpApps: true })
  },
  {
    name: 'direct',
    codemode: false,
    list: () => new Request(DIRECT_URL, mcpToolListRequest(TOKEN)),
    call: (name, args, id) => new Request(DIRECT_URL, mcpToolCallRequest(TOKEN, name, args, id))
  }
]

/** A request MSW answered, as `METHOD /path` (below the API base for the Cloudflare API). */
type Sent = string

/** How a hand-written tool is called end to end, on every surface that lists it. */
interface CoverageRow {
  /** Arguments the tool accepts and serves. */
  readonly arguments: Readonly<Record<string, unknown>>
  /** Every request the call sends, in any order, or `'some'` for a collector whose reads vary. */
  readonly sends: ReadonlyArray<Sent> | 'some'
  /** Whether the call runs code in a sandbox (Worker Loader, or the forge tools service's search). */
  readonly sandbox: boolean
  /** What the result's text must contain. */
  readonly answers: string | RegExp
}

const DATABASE_PATH = `/accounts/${ACCOUNT_ID}/d1/database/${DATABASE_ID}`
const RECORDS_PATH = `/zones/${ZONE_ID}/dns_records`

/**
 * Every hand-written tool any surface lists, with its end-to-end call. A new
 * tool fails the test until it has a row here. Generated direct tools are
 * covered by their forge group instead (see the direct tools' describe).
 */
const COVERAGE: Readonly<Record<string, CoverageRow>> = {
  docs: {
    arguments: { query: 'workers kv binding' },
    sends: [],
    sandbox: false,
    answers: 'https://developers.cloudflare.com/kv/'
  },
  search: {
    arguments: {
      code: `async () => spec.paths['/accounts/{account_id}/d1/database'].get.summary`
    },
    sends: [],
    sandbox: true,
    answers: 'List D1 Databases'
  },
  execute: {
    arguments: {
      code: `async () => cloudflare.request({ method: 'GET', path: '/accounts/${ACCOUNT_ID}/d1/database' })`
    },
    sends: [`GET /accounts/${ACCOUNT_ID}/d1/database`],
    sandbox: true,
    answers: 'partner_scheduling'
  },
  whoami: { arguments: {}, sends: [], sandbox: false, answers: `account:${ACCOUNT_ID}` },
  submit_feedback: {
    arguments: { message: 'the docs search returned nothing', type: 'bug', impact: 'friction' },
    sends: [`POST ${FEEDBACK_URL}`],
    sandbox: false,
    answers: 'submission'
  },
  workers_diagram: {
    arguments: { account_id: ACCOUNT_ID, script_name: 'diagram-target' },
    sends: 'some',
    sandbox: false,
    answers: 'diagram-target'
  },
  d1_studio: {
    arguments: { database_id: DATABASE_ID, sql: 'SELECT 1 AS answer' },
    sends: [`GET ${DATABASE_PATH}`, `POST ${DATABASE_PATH}/raw`, `POST ${DATABASE_PATH}/raw`],
    sandbox: false,
    answers: 'answer'
  },
  dns_records: {
    arguments: { zone: ZONE },
    sends: [
      `GET /zones?name=${ZONE}&per_page=50&account.id=${ACCOUNT_ID}`,
      `GET ${RECORDS_PATH}?per_page=200`
    ],
    sandbox: false,
    answers: `shop.${ZONE}`
  },
  // The Apps' own tools, listed app-only to a client that declares MCP Apps.
  d1_raw: {
    arguments: { path: { database_id: DATABASE_ID }, body: { sql: 'SELECT 1 AS answer' } },
    sends: [`POST ${DATABASE_PATH}/raw`],
    sandbox: false,
    answers: 'answer'
  },
  dns_records_list: {
    arguments: { path: { zone_id: ZONE_ID }, query: { per_page: 20 } },
    sends: [`GET ${RECORDS_PATH}?per_page=20`],
    sandbox: false,
    answers: `shop.${ZONE}`
  },
  dns_records_export: {
    arguments: { path: { zone_id: ZONE_ID } },
    sends: [`GET ${RECORDS_PATH}/export`],
    sandbox: false,
    answers: `;; Domain: ${ZONE}.`
  }
}

const GENERATED_NAMES: ReadonlySet<string> = new Set(generatedTools.map((tool) => tool.name))
const GENERATED_BY_NAME = new Map(generatedTools.map((tool) => [tool.name, tool]))

/** A generated tool's forge group: its name without the method, `''` for the root group. */
function forgeGroup(name: string): string {
  const cut = name.lastIndexOf('_')
  return cut === -1 ? '' : name.slice(0, cut)
}

/** The `METHOD /path` a generated tool sends, any value in each path parameter. */
function requestPattern(name: string): RegExp {
  const { method, path } = operation(GENERATED_BY_NAME.get(name)!)
  const escaped = path.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\{[^}]+\}/g, '[^/?]+')
  return new RegExp(`^${method.toUpperCase()} ${escaped}(\\?|$)`)
}

// -- The Cloudflare API, the feedback API and the docs, as MSW and a fake AI binding serve them.

let sent: Sent[] = []

function describeRequest(request: { readonly method: string; readonly url: string }): Sent {
  const url = new URL(request.url)
  if (url.origin !== new URL(API_BASE).origin) {
    return `${request.method} ${url.origin}${url.pathname}`
  }
  return `${request.method} ${url.pathname.slice(API_PATH.length)}${url.search}`
}

function json(result: unknown, resultInfo?: unknown): Response {
  return HttpResponse.json({
    ...cfSuccess(result),
    ...(resultInfo ? { result_info: resultInfo } : {})
  })
}

const RECORD = {
  id: '372e67954025e0ba6aaa6d586b9e0b59',
  type: 'A',
  name: `shop.${ZONE}`,
  content: '192.0.2.1',
  proxied: true,
  ttl: 1,
  comment: null,
  tags: [],
  created_on: '2026-01-01T00:00:00Z',
  modified_on: '2026-01-01T00:00:00Z'
}

/** Cloudflare's answer to `request`: what each covered tool reads, and an empty success for any other. */
function cloudflareAnswer(request: { readonly method: string; readonly url: string }): Response {
  const url = new URL(request.url)
  const path = url.pathname.slice(API_PATH.length)
  const page = { page: 1, per_page: 20, count: 1, total_count: 1, total_pages: 1 }
  if (request.method === 'POST' && url.href === FEEDBACK_URL) {
    return HttpResponse.json({ status: 'accepted', submission_id: 'sub-1' }, { status: 202 })
  }
  if (path === '/accounts') {
    return HttpResponse.json(cfAccountsSuccess([{ id: ACCOUNT_ID, name: 'Surface tests' }]))
  }
  if (path === `/accounts/${ACCOUNT_ID}/d1/database`) {
    return json([{ uuid: DATABASE_ID, name: 'partner_scheduling' }], page)
  }
  if (path === DATABASE_PATH) {
    return json({ uuid: DATABASE_ID, name: 'partner_scheduling' })
  }
  if (path === `${DATABASE_PATH}/raw`) {
    return json([
      {
        results: { columns: ['answer'], rows: [[1]] },
        meta: { duration: 1, rows_read: 1 },
        success: true
      }
    ])
  }
  if (path === '/zones') {
    return json(
      [{ id: ZONE_ID, name: ZONE, account: { id: ACCOUNT_ID, name: 'Surface tests' } }],
      page
    )
  }
  if (path === RECORDS_PATH) {
    return json([RECORD], page)
  }
  if (path === `${RECORDS_PATH}/export`) {
    return new HttpResponse(`;; Domain: ${ZONE}.\nshop.${ZONE}.\t1\tIN\tA\t192.0.2.1\n`, {
      headers: { 'content-type': 'text/plain' }
    })
  }
  // The Worker diagram's reads, for a Worker with no bindings, routes, schedules or callers.
  if (path.endsWith('/settings')) return json({ bindings: [], tail_consumers: [] })
  if (path.endsWith('/deployments')) {
    return json(
      {
        deployments: [
          {
            id: '10000000-0000-4000-8000-000000000001',
            created_on: '2026-11-10T00:00:00.000Z',
            source: 'api',
            strategy: 'percentage',
            versions: [{ version_id: '20000000-0000-4000-8000-000000000001', percentage: 100 }]
          }
        ]
      },
      { page: 1, per_page: 1, count: 1, total_count: 1, total_pages: 1 }
    )
  }
  if (path.includes('/versions/')) {
    return json({
      id: '20000000-0000-4000-8000-000000000001',
      number: 1,
      created_on: '2026-11-10T00:00:00.000Z',
      bindings: [],
      urls: []
    })
  }
  if (path.endsWith('/workers/subdomain')) return json({ subdomain: 'synthetic-account' })
  if (path.endsWith('/subdomain')) return json({ enabled: false, previews_enabled: false })
  if (path.endsWith('/schedules')) return json({ schedules: [] })
  if (path === `/accounts/${ACCOUNT_ID}`) return json({ id: ACCOUNT_ID })
  return json([], { page: 1, total_pages: 1, total_count: 0 })
}

/** The docs' AI Search, which is a binding, not a fetch MSW could answer. */
const FAKE_AI = {
  autorag: () => ({
    search: async () => ({
      object: 'vector_store.search_results.page',
      search_query: 'workers kv binding',
      data: [
        {
          file_id: 'file-1',
          filename: 'kv/index.md',
          score: 0.9,
          attributes: {},
          content: [{ id: 'chunk-1', type: 'text', text: 'Bind a KV namespace to your Worker.' }]
        }
      ],
      has_more: false,
      next_page: null
    })
  })
}

// -- Sandbox runs: `execute`'s Worker Loader and `search`'s, behind the forge tools service.

let sandboxRuns: string[] = []
const realLoader = env.LOADER
const realForgeTools = env.FORGE_TOOLS

const countingLoader: WorkerLoader = {
  get: (...args: Parameters<WorkerLoader['get']>) => {
    sandboxRuns.push('LOADER.get')
    return realLoader.get(...args)
  },
  load: (...args: Parameters<WorkerLoader['load']>) => {
    sandboxRuns.push('LOADER.load')
    return realLoader.load(...args)
  }
}

const countingForgeTools = new Proxy(realForgeTools, {
  get(target, key) {
    if (key === 'search') {
      return (code: string) => {
        sandboxRuns.push('FORGE_TOOLS.search')
        return target.search(code)
      }
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- An RPC stub's other members, read through as they are.
    return (target as unknown as Record<PropertyKey, unknown>)[key]
  }
})

// -- The listings.

interface ListedTool {
  readonly name: string
  readonly description?: string
  readonly inputSchema: JsonSchema
  readonly annotations?: {
    readonly readOnlyHint?: boolean
    readonly destructiveHint?: boolean
    readonly idempotentHint?: boolean
  }
}

interface Listing {
  readonly surface: Surface
  readonly bytes: number
  readonly tools: ReadonlyArray<ListedTool>
}

const listings = new Map<SurfaceName, Listing>()

function listingOf(surface: Surface): Listing {
  const listing = listings.get(surface.name)
  if (!listing) throw new Error(`${surface.name} was not listed`)
  return listing
}

async function call(surface: Surface, name: string, args: Record<string, unknown>, id = 1) {
  return parseMcpResult(await exports.default.fetch(surface.call(name, args, id)))
}

/** Whether a listed input schema says it refuses unknown arguments. */
function listedStrict(tool: ListedTool): boolean {
  return tool.inputSchema.additionalProperties === false
}

/** Object schemas below the root of `schema` that list properties without `additionalProperties: false`. */
function nestedNonStrictObjects(schema: unknown, root = true): number {
  if (Array.isArray(schema)) {
    return schema.reduce<number>((sum, each) => sum + nestedNonStrictObjects(each, false), 0)
  }
  if (typeof schema !== 'object' || schema === null) {
    return 0
  }
  const record = schema as JsonSchema
  const own =
    !root && typeof record.properties === 'object' && record.additionalProperties !== false ? 1 : 0
  return Object.entries(record).reduce(
    (sum, [key, value]) =>
      sum +
      (key === 'properties' ? propertiesNonStrict(value) : nestedNonStrictObjects(value, false)),
    own
  )
}

function propertiesNonStrict(properties: unknown): number {
  if (typeof properties !== 'object' || properties === null) return 0
  return Object.values(properties).reduce<number>(
    (sum, each) => sum + nestedNonStrictObjects(each, false),
    0
  )
}

beforeAll(async () => {
  Object.assign(env, {
    FEEDBACK_URL,
    AI: FAKE_AI,
    LOADER: countingLoader,
    FORGE_TOOLS: countingForgeTools
  })
  server.use(http.all('*', ({ request }) => cloudflareAnswer(request)))
  for (const surface of SURFACES) {
    const response = await exports.default.fetch(surface.list())
    const body = await response.text()
    const parsed = JSON.parse(body) as { result?: { tools?: ListedTool[] } }
    listings.set(surface.name, {
      surface,
      bytes: new TextEncoder().encode(body).byteLength,
      tools: parsed.result?.tools ?? []
    })
  }
})

afterAll(() => {
  Object.assign(env, {
    FEEDBACK_URL: undefined,
    AI: undefined,
    LOADER: realLoader,
    FORGE_TOOLS: realForgeTools
  })
})

beforeEach(() => {
  sent = []
  sandboxRuns = []
  server.use(
    http.all('*', ({ request }) => {
      sent.push(describeRequest(request))
      return cloudflareAnswer(request)
    })
  )
})

describe('coverage', () => {
  it('lists tools on every surface', () => {
    for (const surface of SURFACES) {
      expect(listingOf(surface).tools.length, surface.name).toBeGreaterThan(0)
    }
  })

  it.each(SURFACES.map((surface) => [surface.name, surface] as const))(
    '%s: every listed tool has a row in COVERAGE (or, for the direct tools, is generated)',
    (_, surface) => {
      const uncovered = listingOf(surface)
        .tools.map((tool) => tool.name)
        .filter((name) => !(name in COVERAGE) && (surface.codemode || !GENERATED_NAMES.has(name)))
      expect(uncovered, 'add a COVERAGE row, with its end-to-end call, for each').toEqual([])
    }
  )

  it('every COVERAGE row names a tool some surface lists', () => {
    const listed = new Set(
      SURFACES.flatMap((surface) => listingOf(surface).tools.map((tool) => tool.name))
    )
    const stale = Object.keys(COVERAGE).filter((name) => !listed.has(name))
    expect(stale, 'remove the COVERAGE row of each tool no surface lists').toEqual([])
  })
})

describe.each(SURFACES.map((surface) => [surface.name, surface] as const))('%s', (_, surface) => {
  const rows = () => listingOf(surface).tools.filter((tool) => tool.name in COVERAGE)

  it('calls each hand-written tool end to end', async () => {
    for (const tool of rows()) {
      const row = COVERAGE[tool.name]!
      sent = []
      sandboxRuns = []
      const result = await call(surface, tool.name, { ...row.arguments })
      const text = toolText(result)
      expect(result.error, tool.name).toBeUndefined()
      expect(result.result?.isError, `${tool.name}: ${text}`).toBeFalsy()
      if (typeof row.answers === 'string') {
        expect(text, tool.name).toContain(row.answers)
      } else {
        expect(text, tool.name).toMatch(row.answers)
      }
      if (row.sends === 'some') {
        expect(sent.length, tool.name).toBeGreaterThan(0)
      } else {
        expect([...sent].sort(), tool.name).toEqual([...row.sends].sort())
      }
      expect(sandboxRuns.length > 0, `${tool.name} sandbox runs`).toBe(row.sandbox)
    }
  })

  it('refuses an unknown argument to each hand-written tool before sending anything', async () => {
    for (const tool of rows()) {
      const row = COVERAGE[tool.name]!
      sent = []
      sandboxRuns = []
      const result = await call(surface, tool.name, {
        ...row.arguments,
        [UNKNOWN_ARGUMENT]: true
      })
      const text = toolText(result)
      if (NON_STRICT_INPUT_ALLOWLIST.has(tool.name)) {
        // Today's behaviour: listed without additionalProperties: false, and the unknown argument dropped.
        expect(
          listedStrict(tool),
          `${tool.name} is strict now: remove it from NON_STRICT_INPUT_ALLOWLIST`
        ).toBe(false)
        expect(
          result.result?.isError,
          `${tool.name} refuses an unknown argument now: remove it from NON_STRICT_INPUT_ALLOWLIST (${text})`
        ).toBeFalsy()
      } else if (LENIENT_APP_INPUT_ALLOWLIST.has(tool.name)) {
        // Today's behaviour: the direct tools' listing says strict, codemode's doesn't, and both accept.
        expect(
          listedStrict(tool),
          `${tool.name} lists another strictness now: remove it from LENIENT_APP_INPUT_ALLOWLIST`
        ).toBe(!surface.codemode)
        expect(
          result.result?.isError,
          `${tool.name} refuses an unknown argument now: remove it from LENIENT_APP_INPUT_ALLOWLIST (${text})`
        ).toBeFalsy()
        expect(sent.length, `${tool.name} sends its reads`).toBeGreaterThan(0)
      } else {
        expect(listedStrict(tool), `${tool.name} lists additionalProperties: false`).toBe(true)
        expect(result.result?.isError, `${tool.name} refuses ${UNKNOWN_ARGUMENT}`).toBe(true)
        expect(sent, `${tool.name} sent nothing`).toEqual([])
        expect(sandboxRuns, `${tool.name} ran no sandbox`).toEqual([])
      }
    }
  })

  it('lists additionalProperties: false on every input schema outside the allowlists', () => {
    const nonStrict = listingOf(surface)
      .tools.filter(
        (tool) =>
          !listedStrict(tool) &&
          !NON_STRICT_INPUT_ALLOWLIST.has(tool.name) &&
          !LENIENT_APP_INPUT_ALLOWLIST.has(tool.name)
      )
      .map((tool) => tool.name)
    expect(nonStrict).toEqual([])
  })
})

describe('direct tools (?codemode=false)', () => {
  const direct = SURFACES.find((surface) => surface.name === 'direct')!
  const generated = () => listingOf(direct).tools.filter((tool) => GENERATED_NAMES.has(tool.name))
  const CHUNK = 50

  it('lists every generated tool', () => {
    expect(generated().map((tool) => tool.name)).toEqual(generatedTools.map((tool) => tool.name))
  })

  it('calls one tool of every forge group end to end', async () => {
    const groups = new Map<string, ListedTool[]>()
    for (const tool of generated()) {
      const group = forgeGroup(tool.name)
      groups.set(group, [...(groups.get(group) ?? []), tool])
    }
    // Reads first: they are the calls least likely to be refused by a policy (spending, models).
    const rank = (tool: ListedTool) =>
      operation(GENERATED_BY_NAME.get(tool.name)!).method.toUpperCase() === 'GET' ? 0 : 1
    const candidates = [...groups].map(
      ([group, tools]) =>
        [
          group,
          [...tools]
            .sort((a, b) => rank(a) - rank(b))
            .filter((tool) =>
              acceptsArguments(tool.inputSchema, minimalArguments(tool.inputSchema))
            )
        ] as const
    )
    const failed: string[] = []
    for (let start = 0; start < candidates.length; start += CHUNK) {
      sent = []
      const chunk = candidates.slice(start, start + CHUNK)
      const called = await Promise.all(
        chunk.map(async ([group, tools], index) => {
          for (const tool of tools) {
            const args = minimalArguments(tool.inputSchema) as Record<string, unknown>
            const result = await call(direct, tool.name, args, start + index)
            if (!result.error && !result.result?.isError) {
              return tool
            }
          }
          failed.push(`${group || '(root)'}: ${tools.length} candidates`)
          return undefined
        })
      )
      // Each successful call sent its own method and path, once: match calls to requests one to one
      // (`/tokens/{token_id}` also matches `/tokens/permission_groups`, so a greedy pick can go wrong).
      const claimants = called.filter((tool): tool is ListedTool => tool !== undefined)
      const matches = claimants.map((tool) => {
        const pattern = requestPattern(tool.name)
        return sent.flatMap((each, index) => (pattern.test(each) ? [index] : []))
      })
      const claimedBy = new Map<number, number>()
      const claim = (caller: number, seen: Set<number>): boolean =>
        matches[caller]!.some((request) => {
          if (seen.has(request)) return false
          seen.add(request)
          const holder = claimedBy.get(request)
          if (holder === undefined || claim(holder, seen)) {
            claimedBy.set(request, caller)
            return true
          }
          return false
        })
      const unmatched = claimants.filter((_, caller) => !claim(caller, new Set()))
      expect(
        unmatched.map((tool) => tool.name),
        `calls without their request; sent: ${sent.join(', ')}`
      ).toEqual([])
      const unclaimed = sent.filter((_, index) => !claimedBy.has(index))
      expect(unclaimed, 'requests no call claims').toEqual([])
    }
    expect(failed, 'forge groups with no tool called successfully').toEqual([])
    expect(candidates.length).toBeGreaterThan(1000)
    // oxlint-disable-next-line no-console -- Part of this file's report.
    console.log(`${candidates.length} forge groups, one generated tool of each called end to end`)
  }, 120_000)

  it('refuses an unknown argument to every generated tool before sending anything', async () => {
    const tools = generated()
    const unnamed: string[] = []
    const accepted: string[] = []
    let attributable = 0
    for (let start = 0; start < tools.length; start += CHUNK) {
      await Promise.all(
        tools.slice(start, start + CHUNK).map(async (tool, index) => {
          const args = minimalArguments(tool.inputSchema) as Record<string, unknown>
          // With otherwise valid arguments, the unknown one is the only reason to refuse.
          const valid = acceptsArguments(tool.inputSchema, args)
          const result = await call(
            direct,
            tool.name,
            { ...args, [UNKNOWN_ARGUMENT]: true },
            start + index
          )
          if (!result.result?.isError) {
            accepted.push(tool.name)
          } else if (valid) {
            attributable++
            if (!toolText(result).includes(`"${UNKNOWN_ARGUMENT}"`)) unnamed.push(tool.name)
          }
        })
      )
    }
    expect(accepted, 'generated tools that accepted an unknown argument').toEqual([])
    expect(unnamed, 'refusals that do not name the unknown argument').toEqual([])
    expect(sent, 'requests sent for an unknown argument').toEqual([])
    expect(sandboxRuns, 'sandbox runs for an unknown argument').toEqual([])
    // A few tools' arguments are beyond the schema helper (nested oneOf); most are not.
    expect(attributable).toBeGreaterThan(tools.length * 0.98)
    // oxlint-disable-next-line no-console -- Part of this file's report.
    console.log(
      `${tools.length} generated tools refused ${UNKNOWN_ARGUMENT}; ${attributable} with otherwise valid arguments named it`
    )
  }, 120_000)
})

describe('numbers', () => {
  it('prints the numbers table of each surface', () => {
    const rows = SURFACES.map((surface) => {
      const { tools, bytes } = listingOf(surface)
      const descriptions = tools.map((tool) => (tool.description ?? '').length)
      return {
        surface: surface.name,
        tools: tools.length,
        bytes,
        tokens: Math.round(bytes / 4),
        'description avg': Math.round(descriptions.reduce((a, b) => a + b, 0) / tools.length),
        'description max': Math.max(...descriptions),
        readOnlyHint: tools.filter((tool) => tool.annotations?.readOnlyHint === true).length,
        destructiveHint: tools.filter((tool) => tool.annotations?.destructiveHint === true).length,
        'idempotentHint set': tools.filter(
          (tool) => typeof tool.annotations?.idempotentHint === 'boolean'
        ).length,
        'non-strict input': tools.filter((tool) => !listedStrict(tool)).length,
        'nested non-strict': tools.filter((tool) => nestedNonStrictObjects(tool.inputSchema) > 0)
          .length
      }
    })
    const header = Object.keys(rows[0]!)
    const table = [header, ...rows.map((row) => Object.values(row).map(String))]
    const widths = header.map((_, column) => Math.max(...table.map((line) => line[column]!.length)))
    const lines = table.map((line) =>
      line
        .map((cell, column) =>
          column === 0 ? cell.padEnd(widths[column]!) : cell.padStart(widths[column]!)
        )
        .join(' | ')
    )
    // oxlint-disable-next-line no-console -- The table is this test's report.
    console.log(
      [
        'tools/list per surface (bytes: the whole response; tokens: bytes / 4; nested non-strict: tools with an object below the root that lists properties without additionalProperties: false, reported only)',
        ...lines
      ].join('\n')
    )
    expect(rows).toHaveLength(SURFACES.length)
  })

  it.each(
    SURFACES.filter((surface) => surface.budget).map((surface) => [surface.name, surface] as const)
  )('%s: tools/list stays within its byte budget', (_, surface) => {
    const { bytes } = listingOf(surface)
    const budget = surface.budget!
    expect(
      bytes,
      `${surface.name} tools/list is ${bytes} bytes, over ${budget.name} (${budget.bytes}); see its comment`
    ).toBeLessThanOrEqual(budget.bytes)
  })
})
