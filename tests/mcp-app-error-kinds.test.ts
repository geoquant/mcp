/**
 * Why each MCP App error fails, as the `tool_call` metric records it (AX-262): every error path of
 * `apiReader` and of the three Apps' own checks, with the kind `toolErrorOf` reads from the result.
 * The kinds follow `execute` and the direct tools for the same failure. An App error left as
 * `other` must be listed in OTHER_WITH_REASON.
 */
import { env } from 'cloudflare:workers'
import { http, HttpResponse } from 'msw'
import { z } from 'zod'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CallToolResult } from '@modelcontextprotocol/server'
import type { Connection } from '../src/api-permissions'
import { DIRECT_CONNECTION } from '../src/api-permissions'
import type { AuthProps } from '../src/auth/types'
import { d1StudioApp } from '../src/d1-studio/tool'
import { dnsRecordsApp } from '../src/dns-records/tool'
import { setSpecArtifacts } from '../src/isolate-cache'
import {
  ApiReadError,
  apiReader,
  readErrorOf,
  UNSUPPORTED_READ_ERROR
} from '../src/mcp-apps/api-read'
import type { AppContext, McpApp } from '../src/mcp-apps/define'
import { ScopeChallenge, WWW_AUTHENTICATE_META_KEY } from '../src/scope-challenge'
import { toolErrorOf } from '../src/tool-errors'
import type { ToolError } from '../src/tool-errors'
import { DIAGRAM_ERRORS } from '../src/worker-diagram/contract'
import { workerDiagramApp } from '../src/worker-diagram/tool'
import { API_BASE, cfError, cfSuccess } from './helpers/cloudflare-api'
import { clearKv } from './helpers/kv'
import { clearSpec } from './helpers/spec'
import { server } from './setup/msw'
// @ts-expect-error -- Vite's `?raw` import: the file's text.
import dnsToolSource from '../src/dns-records/tool.ts?raw'
// @ts-expect-error -- Vite's `?raw` import: the file's text.
import dnsReadSource from '../src/dns-records/read.ts?raw'
// @ts-expect-error -- Vite's `?raw` import: the file's text.
import d1ToolSource from '../src/d1-studio/tool.ts?raw'
// @ts-expect-error -- Vite's `?raw` import: the file's text.
import d1ReadSource from '../src/d1-studio/read.ts?raw'
// @ts-expect-error -- Vite's `?raw` import: the file's text.
import diagramToolSource from '../src/worker-diagram/tool.ts?raw'
// @ts-expect-error -- Vite's `?raw` import: the file's text.
import diagramCollectSource from '../src/worker-diagram/collect.ts?raw'
// @ts-expect-error -- Vite's `?raw` import: the file's text.
import apiReadSource from '../src/mcp-apps/api-read.ts?raw'
// @ts-expect-error -- Vite's `?raw` import: the file's text.
import defineSource from '../src/mcp-apps/define.ts?raw'

const ACCOUNT = '023e105f4ecef8ad9ca31a8372d0c353'
const OTHER_ACCOUNT = '9a7806061c88ada191ed06f989cc3dac'
const ZONE_ID = '0da42c8d2132a9ddaf714f9e7c920711'
const ZONE = 'example.com'
const DB = 'f4b2c1d0-0000-4000-8000-000000000001'
const DATABASE = `${API_BASE}/accounts/${ACCOUNT}/d1/database/${DB}`
const SCRIPT = 'synthetic-worker'
const SETTINGS = `${API_BASE}/accounts/${ACCOUNT}/workers/scripts/${SCRIPT}/settings`
const OAUTH_MINIMAL: Connection = { kind: 'oauth', scopes: [] }

const accountToken: AuthProps = {
  type: 'account_token',
  accessToken: 'app-error-kinds-token',
  account: { id: ACCOUNT, name: 'Example Co' }
}
const userToken = (accounts: Array<{ id: string; name: string }>, accountCount?: number) =>
  ({
    type: 'user_token',
    accessToken: 'app-error-kinds-token',
    user: { id: 'user-1', email: 'user@example.com' },
    accounts,
    ...(accountCount !== undefined && { accountCount })
  }) satisfies AuthProps
const TWO_ACCOUNTS = userToken([
  { id: ACCOUNT, name: 'Example Co' },
  { id: OTHER_ACCOUNT, name: 'Example Staging' }
])

/** An OAuth connection's challenge, which steps up to the scope a refused read names. */
class SteppingUp extends ScopeChallenge {
  override require(scope: string): string {
    return `Bearer error="insufficient_scope", scope="${scope}"`
  }
}

function context(
  props: AuthProps = accountToken,
  connection: Connection = DIRECT_CONNECTION
): AppContext {
  return {
    props,
    connection,
    scopeChallenge:
      connection.kind === 'oauth' ? new SteppingUp(undefined) : new ScopeChallenge(undefined)
  }
}

const ctx = (signal = new AbortController().signal) => ({ mcpReq: { signal } }) as never

const refused = () =>
  HttpResponse.json(cfError([{ code: 10000, message: 'Authentication error' }]), { status: 403 })
const failed = (status: number) => () =>
  HttpResponse.json(cfError([{ code: 1000, message: 'Unavailable' }]), {
    status,
    // Longer than a retry waits, so the 429 is the answer.
    ...(status === 429 && { headers: { 'retry-after': '60' } })
  })
const notFound = (code: number) => () =>
  HttpResponse.json(cfError([{ code, message: 'Not found' }]), { status: 404 })

/**
 * App errors left `other`, each with why no kind fits. A test fails when another path is `other`.
 */
const OTHER_WITH_REASON: Record<string, string> = {
  'workers_diagram: cancelled':
    'The client cancelled the call: nothing failed, and the client that cancelled it reads no result. No kind fits, and a new one would count calls nobody sees.'
}

interface Case {
  /** `<tool>: <error path>`, as the PR's before/after table names it. */
  readonly path: string
  readonly app: McpApp
  readonly args: Record<string, unknown>
  readonly context?: AppContext
  readonly setup?: () => void
  readonly signal?: () => AbortSignal
  /** The tool error's text starts with this, to prove the case reached the path it names. */
  readonly text: string
  readonly expected: ToolError
}

/** The zone lookups, records and mail reads dns_records sends, answered as the case sets them up. */
function zones(answer: (query: URLSearchParams) => Response) {
  server.use(
    http.get(`${API_BASE}/zones`, ({ request }) => answer(new URL(request.url).searchParams))
  )
}
const zoneFound = () =>
  zones(() => HttpResponse.json(cfSuccess([{ id: ZONE_ID, name: ZONE, account: { id: ACCOUNT } }])))
const records = (answer: () => Response) =>
  server.use(http.get(`${API_BASE}/zones/${ZONE_ID}/dns_records`, answer))

const dnsCases: Array<Case> = [
  {
    path: 'dns_records: arguments the input schema refuses',
    app: dnsRecordsApp,
    args: { zone: 7 },
    text: 'Invalid arguments for tool dns_records',
    expected: { kind: 'invalid_arguments' }
  },
  {
    path: 'dns_records: mail with a filter',
    app: dnsRecordsApp,
    args: { zone: ZONE, mail: true, type: 'A' },
    text: 'mail reads the zone’s MX',
    expected: { kind: 'invalid_arguments' }
  },
  {
    path: 'dns_records: zone is not a domain name or zone ID',
    app: dnsRecordsApp,
    args: { zone: 'localhost' },
    text: '"localhost" is not a domain name or zone ID',
    expected: { kind: 'invalid_arguments' }
  },
  {
    path: 'dns_records: no zone with that name (Cloudflare answered an empty list)',
    app: dnsRecordsApp,
    args: { zone: `shop.${ZONE}` },
    setup: () => zones(() => HttpResponse.json(cfSuccess([]))),
    text: `No zone named shop.${ZONE}`,
    expected: { kind: 'invalid_arguments' }
  },
  {
    path: 'dns_records: zone name in several accounts',
    app: dnsRecordsApp,
    args: { zone: ZONE },
    context: context(TWO_ACCOUNTS),
    setup: () =>
      zones(() =>
        HttpResponse.json(
          cfSuccess([
            { id: ZONE_ID, name: ZONE, account: { id: ACCOUNT } },
            { id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', name: ZONE, account: { id: OTHER_ACCOUNT } }
          ])
        )
      ),
    text: `${ZONE} is a zone in 2 accounts`,
    expected: { kind: 'needs_account' }
  },
  {
    path: 'dns_records: zone ID not found (Cloudflare 404)',
    app: dnsRecordsApp,
    args: { zone: ZONE_ID },
    setup: () => server.use(http.get(`${API_BASE}/zones/${ZONE_ID}`, notFound(1001))),
    text: `No zone with ID ${ZONE_ID}`,
    expected: { kind: 'api_4xx', status: 404 }
  },
  {
    path: 'dns_records: zone ID in another account than account_id',
    app: dnsRecordsApp,
    args: { zone: ZONE_ID, account_id: OTHER_ACCOUNT },
    setup: () =>
      server.use(
        http.get(`${API_BASE}/zones/${ZONE_ID}`, () =>
          HttpResponse.json(cfSuccess({ id: ZONE_ID, name: ZONE, account: { id: ACCOUNT } }))
        )
      ),
    text: `Zone ${ZONE} (${ZONE_ID}) is in account ${ACCOUNT}, not ${OTHER_ACCOUNT}`,
    expected: { kind: 'invalid_arguments' }
  },
  {
    path: 'dns_records: zone lookup refused, step-up (OAuth missing scope)',
    app: dnsRecordsApp,
    args: { zone: ZONE },
    context: context(accountToken, OAUTH_MINIMAL),
    setup: () => zones(refused),
    text: 'Cloudflare API error: GET /zones returned HTTP 403',
    expected: { kind: 'refused_missing_scope', status: 403 }
  },
  {
    path: 'dns_records: zone list emptied by permission (OAuth)',
    app: dnsRecordsApp,
    args: { zone: ZONE },
    context: context(accountToken, OAUTH_MINIMAL),
    setup: () => zones(() => HttpResponse.json(cfSuccess([]))),
    text: 'Cloudflare API error: GET /zones returned HTTP 403',
    expected: { kind: 'refused_missing_scope', status: 403 }
  },
  {
    path: 'dns_records: zone lookup refused (API token)',
    app: dnsRecordsApp,
    args: { zone: ZONE },
    setup: () => zones(refused),
    text: 'Cloudflare API error: GET /zones returned HTTP 403',
    expected: { kind: 'refused_other', status: 403 }
  },
  {
    path: 'dns_records: zone lookup failed before Cloudflare answered',
    app: dnsRecordsApp,
    args: { zone: ZONE },
    setup: () => zones(() => HttpResponse.error()),
    text: 'Cloudflare API error: GET /zones failed before Cloudflare answered',
    expected: { kind: 'internal' }
  },
  {
    path: 'dns_records: record name that is not a name',
    app: dnsRecordsApp,
    args: { zone: ZONE, name: 'shop/evil' },
    setup: zoneFound,
    text: '"shop/evil" is not a record name',
    expected: { kind: 'invalid_arguments' }
  },
  {
    path: 'dns_records: records read rate limited',
    app: dnsRecordsApp,
    args: { zone: ZONE },
    setup: () => {
      zoneFound()
      records(failed(429))
    },
    text: `Cloudflare API error: GET /zones/${ZONE_ID}/dns_records returned HTTP 429`,
    expected: { kind: 'rate_limited', status: 429 }
  },
  {
    path: 'dns_records: records read 5xx',
    app: dnsRecordsApp,
    args: { zone: ZONE },
    setup: () => {
      zoneFound()
      records(failed(503))
    },
    text: `Cloudflare API error: GET /zones/${ZONE_ID}/dns_records returned HTTP 503`,
    expected: { kind: 'api_5xx', status: 503 }
  },
  {
    path: 'dns_records: records read refused (API token)',
    app: dnsRecordsApp,
    args: { zone: ZONE },
    setup: () => {
      zoneFound()
      records(refused)
    },
    text: `Cloudflare API error: GET /zones/${ZONE_ID}/dns_records returned HTTP 403`,
    expected: { kind: 'refused_other', status: 403 }
  },
  {
    path: 'dns_records: records answer it cannot read (not a list, or over 1 MB)',
    app: dnsRecordsApp,
    args: { zone: ZONE },
    setup: () => {
      zoneFound()
      records(() => HttpResponse.json(cfSuccess({ not: 'a list' })))
    },
    text: 'Cloudflare returned DNS records this tool cannot read',
    expected: { kind: 'api_other' }
  },
  {
    path: 'dns_records: mail read refused',
    app: dnsRecordsApp,
    args: { zone: ZONE, mail: true },
    setup: () => {
      zoneFound()
      records(refused)
    },
    text: `Cloudflare API error: GET /zones/${ZONE_ID}/dns_records returned HTTP 403`,
    expected: { kind: 'refused_other', status: 403 }
  },
  {
    path: 'dns_records: every mail read failed',
    app: dnsRecordsApp,
    args: { zone: ZONE, mail: true },
    setup: () => {
      zoneFound()
      records(failed(503))
    },
    text: `Cloudflare API error: GET /zones/${ZONE_ID}/dns_records returned HTTP 503`,
    expected: { kind: 'api_5xx', status: 503 }
  }
]

function d1(answer: { database?: () => Response; raw?: () => Response } = {}) {
  server.use(
    http.get(
      DATABASE,
      answer.database ?? (() => HttpResponse.json(cfSuccess({ uuid: DB, name: 'bench' })))
    ),
    http.post(
      `${DATABASE}/raw`,
      answer.raw ??
        (() =>
          HttpResponse.json(
            cfSuccess([{ results: { columns: ['name'], rows: [] }, meta: {}, success: true }])
          ))
    )
  )
}

const d1Cases: Array<Case> = [
  {
    path: 'd1_studio: arguments the input schema refuses',
    app: d1StudioApp,
    args: { database_id: DB, sql: '' },
    text: 'Invalid arguments for tool d1_studio',
    expected: { kind: 'invalid_arguments' }
  },
  {
    path: 'd1_studio: no account and several in the session',
    app: d1StudioApp,
    args: { database_id: DB },
    context: context(TWO_ACCOUNTS),
    text: 'No account selected',
    expected: { kind: 'needs_account' }
  },
  {
    path: 'd1_studio: a write refused before anything is sent',
    app: d1StudioApp,
    args: { database_id: DB, sql: 'DELETE FROM users' },
    text: 'sql is not a read (DELETE)',
    expected: { kind: 'policy_refused' }
  },
  {
    path: 'd1_studio: several statements refused before anything is sent',
    app: d1StudioApp,
    args: { database_id: DB, sql: 'SELECT 1; SELECT 2' },
    text: 'sql has more than one statement',
    expected: { kind: 'policy_refused' }
  },
  {
    path: 'd1_studio: an empty query (only a comment)',
    app: d1StudioApp,
    args: { database_id: DB, sql: '-- nothing' },
    text: 'sql is empty.',
    expected: { kind: 'invalid_arguments' }
  },
  {
    path: 'd1_studio: an empty step and a write: the write decides',
    app: d1StudioApp,
    args: {
      database_id: DB,
      steps: [{ title: 'Nothing', sql: '-- nothing' }],
      sql: 'DROP TABLE users'
    },
    text: 'Step 1 (Nothing) is empty.',
    expected: { kind: 'policy_refused' }
  },
  {
    path: 'd1_studio: database not found (Cloudflare 404)',
    app: d1StudioApp,
    args: { database_id: DB },
    setup: () => d1({ database: notFound(7404) }),
    text: `Cloudflare API error: GET /accounts/${ACCOUNT}/d1/database/${DB} returned HTTP 404`,
    expected: { kind: 'api_4xx', status: 404 }
  },
  {
    path: 'd1_studio: database read refused, step-up (OAuth missing scope)',
    app: d1StudioApp,
    args: { database_id: DB },
    context: context(accountToken, OAUTH_MINIMAL),
    setup: () => d1({ database: refused }),
    text: `Cloudflare API error: GET /accounts/${ACCOUNT}/d1/database/${DB} returned HTTP 403`,
    expected: { kind: 'refused_missing_scope', status: 403 }
  },
  {
    path: 'd1_studio: SQL read refused (API token)',
    app: d1StudioApp,
    args: { database_id: DB },
    setup: () => d1({ raw: refused }),
    text: `Cloudflare API error: POST /accounts/${ACCOUNT}/d1/database/${DB}/raw returned HTTP 403`,
    expected: { kind: 'refused_other', status: 403 }
  },
  {
    path: 'd1_studio: SQL read rate limited',
    app: d1StudioApp,
    args: { database_id: DB },
    setup: () => d1({ raw: failed(429) }),
    text: `Cloudflare API error: POST /accounts/${ACCOUNT}/d1/database/${DB}/raw returned HTTP 429`,
    expected: { kind: 'rate_limited', status: 429 }
  },
  {
    path: 'd1_studio: D1 outage (5xx), not a SQL error card',
    app: d1StudioApp,
    args: { database_id: DB },
    setup: () => d1({ raw: failed(503) }),
    text: `Cloudflare API error: POST /accounts/${ACCOUNT}/d1/database/${DB}/raw returned HTTP 503`,
    expected: { kind: 'api_5xx', status: 503 }
  },
  {
    path: 'd1_studio: database answer it cannot read',
    app: d1StudioApp,
    args: { database_id: DB },
    setup: () => d1({ database: () => HttpResponse.json(cfSuccess({ no: 'name' })) }),
    text: 'Cloudflare returned an unsupported D1 response.',
    expected: { kind: 'api_other' }
  }
]

/** A Worker-settings probe or read, answered for any account. */
const settings = (answer: () => Response) =>
  server.use(http.get(`${API_BASE}/accounts/:account/workers/scripts/:name/settings`, answer))

const diagramCases: Array<Case> = [
  {
    path: 'workers_diagram: arguments the input schema refuses',
    app: workerDiagramApp,
    args: { script_name: 7 },
    text: 'Invalid arguments for tool workers_diagram',
    expected: { kind: 'invalid_arguments' }
  },
  {
    path: 'workers_diagram: sign-in reads no account',
    app: workerDiagramApp,
    args: { script_name: SCRIPT },
    context: context(userToken([])),
    text: DIAGRAM_ERRORS.noAccounts,
    expected: { kind: 'needs_account' }
  },
  {
    path: 'workers_diagram: sign-in reads too many accounts to search',
    app: workerDiagramApp,
    args: { script_name: SCRIPT },
    context: context(userToken([], 250)),
    text: DIAGRAM_ERRORS.tooManyAccounts,
    expected: { kind: 'needs_account' }
  },
  {
    path: 'workers_diagram: Worker name in several accounts',
    app: workerDiagramApp,
    args: { script_name: SCRIPT },
    context: context(TWO_ACCOUNTS),
    setup: () => settings(() => HttpResponse.json(cfSuccess({ bindings: [] }))),
    text: 'More than one account has a Worker with that name',
    expected: { kind: 'needs_account' }
  },
  {
    path: 'workers_diagram: Worker in none of the accounts (every probe 404)',
    app: workerDiagramApp,
    args: { script_name: SCRIPT },
    context: context(TWO_ACCOUNTS),
    setup: () => {
      settings(notFound(10007))
      server.use(
        http.get(`${API_BASE}/accounts/:account/workers/scripts`, () =>
          HttpResponse.json(cfSuccess([]))
        )
      )
    },
    text: 'No Worker with that name was found',
    expected: { kind: 'api_4xx', status: 404 }
  },
  {
    path: 'workers_diagram: account probe refused, step-up (OAuth missing scope)',
    app: workerDiagramApp,
    args: { script_name: SCRIPT },
    context: context(TWO_ACCOUNTS, OAUTH_MINIMAL),
    setup: () => settings(refused),
    text: 'Cloudflare API error: GET /accounts/',
    expected: { kind: 'refused_missing_scope', status: 403 }
  },
  {
    path: 'workers_diagram: account probe refused (API token)',
    app: workerDiagramApp,
    args: { script_name: SCRIPT },
    context: context(TWO_ACCOUNTS),
    setup: () => settings(refused),
    text: DIAGRAM_ERRORS.rootDenied,
    expected: { kind: 'refused_other', status: 403 }
  },
  {
    path: 'workers_diagram: account probe rate limited',
    app: workerDiagramApp,
    args: { script_name: SCRIPT },
    context: context(TWO_ACCOUNTS),
    setup: () => settings(failed(429)),
    text: 'Cloudflare API error: GET /accounts/',
    expected: { kind: 'rate_limited', status: 429 }
  },
  {
    path: 'workers_diagram: account probe failed (5xx)',
    app: workerDiagramApp,
    args: { script_name: SCRIPT },
    context: context(TWO_ACCOUNTS),
    setup: () => settings(failed(503)),
    text: DIAGRAM_ERRORS.rootFailed,
    expected: { kind: 'api_5xx', status: 503 }
  },
  {
    path: 'workers_diagram: account probe answer it cannot read',
    app: workerDiagramApp,
    args: { script_name: SCRIPT },
    context: context(TWO_ACCOUNTS),
    setup: () => settings(() => new HttpResponse('not json')),
    text: DIAGRAM_ERRORS.rootFailed,
    expected: { kind: 'api_other' }
  },
  {
    path: 'workers_diagram: account token passed another account_id',
    app: workerDiagramApp,
    args: { script_name: SCRIPT, account_id: OTHER_ACCOUNT },
    text: DIAGRAM_ERRORS.accountMismatch,
    expected: { kind: 'invalid_arguments' }
  },
  {
    path: 'workers_diagram: no Worker by that name in the account (settings 404)',
    app: workerDiagramApp,
    args: { script_name: SCRIPT, account_id: ACCOUNT },
    setup: () => {
      server.use(http.get(SETTINGS, notFound(10007)))
      server.use(
        http.get(`${API_BASE}/accounts/${ACCOUNT}/workers/scripts`, () =>
          HttpResponse.json(cfSuccess([]))
        )
      )
    },
    text: `No Worker named "${SCRIPT}" in account ${ACCOUNT}.`,
    expected: { kind: 'api_4xx', status: 404 }
  },
  {
    path: 'workers_diagram: Worker with no versions (settings 404, code 10222)',
    app: workerDiagramApp,
    args: { script_name: SCRIPT, account_id: ACCOUNT },
    setup: () => server.use(http.get(SETTINGS, notFound(10222))),
    text: `Worker "${SCRIPT}" exists in account ${ACCOUNT} but has no versions yet`,
    expected: { kind: 'api_4xx', status: 404 }
  },
  {
    path: 'workers_diagram: account_id the sign-in is not connected to',
    app: workerDiagramApp,
    args: { script_name: SCRIPT, account_id: OTHER_ACCOUNT },
    context: context(userToken([{ id: ACCOUNT, name: 'Example Co' }])),
    setup: () => server.use(http.get(`${API_BASE}/accounts/${OTHER_ACCOUNT}`, refused)),
    text: `Account ${OTHER_ACCOUNT} isn’t one this sign-in can read.`,
    expected: { kind: 'refused_other', status: 403 }
  },
  {
    path: 'workers_diagram: settings refused (API token)',
    app: workerDiagramApp,
    args: { script_name: SCRIPT, account_id: ACCOUNT },
    setup: () => server.use(http.get(SETTINGS, refused)),
    text: DIAGRAM_ERRORS.rootDenied,
    expected: { kind: 'refused_other', status: 403 }
  },
  {
    path: 'workers_diagram: settings refused, step-up (OAuth missing scope)',
    app: workerDiagramApp,
    args: { script_name: SCRIPT, account_id: ACCOUNT },
    context: context(accountToken, OAUTH_MINIMAL),
    setup: () => server.use(http.get(SETTINGS, refused)),
    text: `Cloudflare API error: GET /accounts/${ACCOUNT}/workers/scripts/${SCRIPT}/settings returned HTTP 403`,
    expected: { kind: 'refused_missing_scope', status: 403 }
  },
  {
    path: 'workers_diagram: settings rate limited',
    app: workerDiagramApp,
    args: { script_name: SCRIPT, account_id: ACCOUNT },
    setup: () => server.use(http.get(SETTINGS, failed(429))),
    text: `Cloudflare API error: GET /accounts/${ACCOUNT}/workers/scripts/${SCRIPT}/settings returned HTTP 429`,
    expected: { kind: 'rate_limited', status: 429 }
  },
  {
    path: 'workers_diagram: settings failed (5xx)',
    app: workerDiagramApp,
    args: { script_name: SCRIPT, account_id: ACCOUNT },
    setup: () => server.use(http.get(SETTINGS, failed(503))),
    text: DIAGRAM_ERRORS.rootFailed,
    expected: { kind: 'api_5xx', status: 503 }
  },
  {
    path: 'workers_diagram: settings answer it cannot read',
    app: workerDiagramApp,
    args: { script_name: SCRIPT, account_id: ACCOUNT },
    setup: () =>
      server.use(http.get(SETTINGS, () => HttpResponse.json(cfSuccess({ bindings: 'none' })))),
    text: DIAGRAM_ERRORS.rootFailed,
    expected: { kind: 'api_other' }
  },
  {
    path: 'workers_diagram: settings read failed before Cloudflare answered',
    app: workerDiagramApp,
    args: { script_name: SCRIPT, account_id: ACCOUNT },
    setup: () => server.use(http.get(SETTINGS, () => HttpResponse.error())),
    text: DIAGRAM_ERRORS.rootFailed,
    expected: { kind: 'internal' }
  },
  {
    path: 'workers_diagram: cancelled',
    app: workerDiagramApp,
    args: { script_name: SCRIPT, account_id: ACCOUNT },
    signal: () => AbortSignal.abort(),
    text: DIAGRAM_ERRORS.cancelled,
    expected: { kind: 'other' }
  }
]

const CASES = [...dnsCases, ...d1Cases, ...diagramCases]

beforeEach(() => {
  // The bundled permissions.json, as production reviews a refused read against it.
  setSpecArtifacts()
})

afterEach(async () => {
  vi.restoreAllMocks()
  await clearSpec()
  await clearKv(env.OAUTH_KV)
})

const textOf = (result: CallToolResult) =>
  result.content.find((block) => block.type === 'text')?.text ?? ''

describe('each App error path is classified', () => {
  it.each(CASES.map((c) => [c.path, c] as const))('%s', async (_, c) => {
    c.setup?.()
    const result = await c.app.call(c.args, c.context ?? context(), ctx(c.signal?.()))

    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain(c.text)
    expect(toolErrorOf(result)).toEqual(c.expected)
    // A step-up keeps its challenge: tagging changes nothing the client gets.
    if (c.expected.kind === 'refused_missing_scope') {
      expect(result._meta?.[WWW_AUTHENTICATE_META_KEY]).toHaveLength(1)
    }
  })

  it('leaves no App error path as other unless it is listed with a reason', () => {
    const other = CASES.filter((c) => c.expected.kind === 'other').map((c) => c.path)
    expect(other).toEqual(Object.keys(OTHER_WITH_REASON))
  })

  it('classifies the Worker diagram’s deadline before its settings answered as internal', async () => {
    const now = Date.now()
    let clock = now
    vi.spyOn(Date, 'now').mockImplementation(() => clock)
    server.use(
      http.get(SETTINGS, () => {
        clock = now + 45_001
        return HttpResponse.json(cfSuccess({ bindings: [] }))
      })
    )
    const result = await workerDiagramApp.call(
      { script_name: SCRIPT, account_id: ACCOUNT },
      context(),
      ctx()
    )
    expect(textOf(result)).toBe(DIAGRAM_ERRORS.rootFailed)
    expect(toolErrorOf(result)).toEqual({ kind: 'internal' })
  })

  it('keeps D1’s own SQL error an answer, not a tool error', async () => {
    d1({
      raw: () =>
        HttpResponse.json(cfError([{ code: 7500, message: 'no such table: nope: SQLITE_ERROR' }]), {
          status: 400
        })
    })
    const result = await d1StudioApp.call(
      { database_id: DB, sql: 'SELECT * FROM nope' },
      context(),
      ctx()
    )
    expect(result.isError).toBeUndefined()
    expect(toolErrorOf(result)).toBeUndefined()
  })

  it('changes nothing the client sees: the tag is not on the result', async () => {
    const result = await dnsRecordsApp.call({ zone: 'localhost' }, context(), ctx())
    expect(Object.keys(result).sort()).toEqual(['content', 'isError'])
    expect(JSON.parse(JSON.stringify(result))).toEqual({
      isError: true,
      content: [{ type: 'text', text: textOf(result) }]
    })
  })
})

describe('apiReader error kinds', () => {
  const signal = new AbortController().signal
  const path = `/accounts/${ACCOUNT}/workers/scripts`
  const read = async (
    answer: () => Response,
    connection: Connection = DIRECT_CONNECTION
  ): Promise<unknown> => {
    server.use(http.get(`${API_BASE}${path}`, answer))
    return apiReader(context(accountToken, connection), signal, 'test')
      .get(path, z.object({ result: z.array(z.unknown()) }))
      .catch((error: unknown) => error)
  }

  it.each([
    [
      'a refusal a scope would let through (step-up)',
      refused,
      OAUTH_MINIMAL,
      'refused_missing_scope',
      403
    ],
    ['a refusal of an API token', refused, DIRECT_CONNECTION, 'refused_other', 403],
    [
      'a list emptied by permission',
      () => HttpResponse.json(cfSuccess([])),
      OAUTH_MINIMAL,
      'refused_missing_scope',
      403
    ],
    ['a 404', notFound(10007), DIRECT_CONNECTION, 'api_4xx', 404],
    ['a 429 it would wait too long for', failed(429), DIRECT_CONNECTION, 'rate_limited', 429],
    ['a 5xx', failed(502), DIRECT_CONNECTION, 'api_5xx', 502],
    [
      'an error body over the read limit',
      () => new HttpResponse('x'.repeat(1024 * 1024 + 1), { status: 500 }),
      DIRECT_CONNECTION,
      'api_5xx',
      500
    ]
  ] as const)('tags %s', async (_, answer, connection, kind, status) => {
    const error = await read(answer, connection)
    expect(error).toBeInstanceOf(ApiReadError)
    expect(toolErrorOf((error as ApiReadError).result)).toEqual({ kind, status })
    expect((error as ApiReadError).error).toEqual({ kind, status })
    expect(readErrorOf(error)).toEqual({ kind, status })
  })

  it('tags a read that failed before Cloudflare answered as internal, with no status', async () => {
    const error = await read(() => HttpResponse.error())
    expect((error as ApiReadError).status).toBe(0)
    expect(toolErrorOf((error as ApiReadError).result)).toEqual({ kind: 'internal' })
  })

  it.each([
    ['over the read limit', () => HttpResponse.text('x'.repeat(1024 * 1024 + 1))],
    ['not JSON', () => new HttpResponse('ok')],
    ['not the shape the App reads', () => HttpResponse.json(cfSuccess({ not: 'a list' }))]
  ])('calls an answer %s api_other', async (_, answer) => {
    const error = await read(answer)
    expect(error).not.toBeInstanceOf(ApiReadError)
    expect(readErrorOf(error)).toEqual(UNSUPPORTED_READ_ERROR)
    expect(UNSUPPORTED_READ_ERROR).toEqual({ kind: 'api_other' })
  })

  it('leaves an error no read raised unclassified, for the caller to rethrow', () => {
    expect(readErrorOf(new TypeError('a bug'))).toBeUndefined()
  })

  describe('postRead', () => {
    const raw = `/accounts/${ACCOUNT}/d1/database/${DB}/raw`
    const reader = (connection: Connection = DIRECT_CONNECTION) =>
      apiReader(
        {
          ...context(accountToken, connection),
          readPosts: [
            {
              template: '/accounts/{account_id}/d1/database/{database_id}/raw',
              answers: [400],
              askFor: ['D1 Read']
            }
          ]
        },
        signal,
        'test'
      )

    it.each([
      [
        'a refusal a scope would let through (step-up)',
        refused,
        OAUTH_MINIMAL,
        'refused_missing_scope',
        403
      ],
      ['a 429', failed(429), DIRECT_CONNECTION, 'rate_limited', 429],
      ['a 5xx', failed(503), DIRECT_CONNECTION, 'api_5xx', 503],
      ['a 404', notFound(7404), DIRECT_CONNECTION, 'api_4xx', 404]
    ] as const)('tags %s', async (_, answer, connection, kind, status) => {
      server.use(http.post(`${API_BASE}${raw}`, answer))
      const error = await reader(connection)
        .postRead(raw, { sql: 'SELECT 1' })
        .catch((e: unknown) => e)
      expect(toolErrorOf((error as ApiReadError).result)).toEqual({ kind, status })
    })

    it('returns a status the App declared as its answer, with no error', async () => {
      server.use(
        http.post(`${API_BASE}${raw}`, () =>
          HttpResponse.json(cfError([{ code: 7500, message: 'syntax error' }]), { status: 400 })
        )
      )
      await expect(reader().postRead(raw, { sql: 'SELECT' })).resolves.toMatchObject({
        status: 400
      })
    })
  })

  describe('graphql', () => {
    const graphql = async (
      answer: () => Response,
      connection: Connection = OAUTH_MINIMAL
    ): Promise<ApiReadError> => {
      server.use(http.post(`${API_BASE}/graphql`, answer))
      const error: unknown = await apiReader(context(accountToken, connection), signal, 'test')
        .graphql('{ viewer { ok } }', {}, 'account', z.unknown())
        .then(
          () => undefined,
          (e: unknown) => e
        )
      expect(error).toBeInstanceOf(ApiReadError)
      return error as ApiReadError
    }

    it('tags a refusal Cloudflare sent as a 200 as the 403 it reports, by the scope decision', async () => {
      const denied = () =>
        HttpResponse.json({ data: null, errors: [{ message: 'authorization denied' }] })
      expect(toolErrorOf((await graphql(denied)).result)).toEqual({
        kind: 'refused_missing_scope',
        status: 403
      })
      expect(toolErrorOf((await graphql(denied, DIRECT_CONNECTION)).result)).toEqual({
        kind: 'refused_other',
        status: 403
      })
    })

    it('tags a query or quota error by its status, as execute does', async () => {
      const quota = () =>
        HttpResponse.json({ data: null, errors: [{ message: 'time range too wide' }] })
      expect(toolErrorOf((await graphql(quota)).result)).toEqual({
        kind: 'api_other',
        status: 200
      })
      const down = () => HttpResponse.json({ data: null, errors: [] }, { status: 502 })
      expect(toolErrorOf((await graphql(down)).result)).toEqual({ kind: 'api_5xx', status: 502 })
    })

    it('tags partial data as failed, by its status', async () => {
      const partial = () =>
        HttpResponse.json({ data: { viewer: {} }, errors: [{ message: 'one alias timed out' }] })
      expect(toolErrorOf((await graphql(partial)).result)).toEqual({
        kind: 'api_other',
        status: 200
      })
    })
  })
})

/** The App sources that build error results, read as text. */
const APP_SOURCES: Record<string, string> = {
  'src/dns-records/tool.ts': dnsToolSource,
  'src/dns-records/read.ts': dnsReadSource,
  'src/d1-studio/tool.ts': d1ToolSource,
  'src/d1-studio/read.ts': d1ReadSource,
  'src/worker-diagram/tool.ts': diagramToolSource,
  'src/worker-diagram/collect.ts': diagramCollectSource,
  'src/mcp-apps/api-read.ts': apiReadSource,
  'src/mcp-apps/define.ts': defineSource
}

describe('the App sources', () => {
  it('name the kind other only for the errors listed with a reason', () => {
    const others = Object.entries(APP_SOURCES).flatMap(([file, source]) =>
      [...source.matchAll(/kind: 'other'/g)].map(() => file)
    )
    // CANCELLED_ERROR in collect.ts: 'workers_diagram: cancelled' above. ApiReadError's
    // getter falls back to it only for a result that isn't an error, which never happens.
    expect(others.sort()).toEqual(['src/mcp-apps/api-read.ts', 'src/worker-diagram/collect.ts'])
  })
})
