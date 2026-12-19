import { env, exports } from 'cloudflare:workers'
import { http, HttpResponse } from 'msw'
import { McpServer } from '@modelcontextprotocol/server'
import type { ServerContext } from '@modelcontextprotocol/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CODE_MODE_INSTRUCTIONS,
  DIRECT_TOOLS_INSTRUCTIONS,
  READ_ONLY_CODE_MODE_INSTRUCTIONS
} from '../src/constants'
import { hasWriteOperation, readOnlyRefusal } from '../src/read-only'
import { createServer, directRequestContext } from '../src/server'
import { toolErrorOf } from '../src/tool-errors'
import { EXECUTE_TOOL_DESCRIPTION, READ_ONLY_EXECUTE_TOOL_DESCRIPTION } from '../src/tools/execute'
import { API_BASE, cfSuccess, mockIdentityProbe } from './helpers/cloudflare-api'
import { clearKv } from './helpers/kv'
import {
  MCP_HOST,
  MCP_URL,
  mcpToolCallRequest,
  mcpToolListRequest,
  modernMcpRequest,
  parseMcpResult,
  toolText
} from './helpers/mcp'
import type { McpToolResult } from './helpers/mcp'
import { clearSpec, seedSpec } from './helpers/spec'
import { server } from './setup/msw'

const ACCOUNT_ID = '00000000000000000000000000000001'
const TOKEN = 'cfat_test-token-read-only'
const READ_ONLY_URL = `${MCP_URL}?read_only=true`

/** Words that describe changing resources, which nothing a read-only connection lists says. */
const WRITE_WORDS =
  /\b(writ\w*|creat\w*|updat\w*|delet\w*|modif\w*|chang\w*|upload\w*|deploy(?!ed)\w*|PUT|PATCH|DELETE|subscription\w*)\b/i

/** Every request below the API base that the identity probe didn't answer, as `METHOD /path?query`. */
let sent: Array<string> = []

beforeEach(() => {
  sent = []
  // Registered before the identity probe, which server.use puts in front of it.
  server.use(
    http.all(`${API_BASE}/*`, ({ request }) => {
      const url = new URL(request.url)
      sent.push(
        `${request.method} ${url.pathname.slice(new URL(API_BASE).pathname.length)}${url.search}`
      )
      return HttpResponse.json(cfSuccess({ sent: true }))
    })
  )
  mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Read-only Test Account' }] })
})

afterEach(async () => {
  await clearKv(env.OAUTH_KV)
  await clearSpec()
})

async function execute(code: string, url = READ_ONLY_URL): Promise<McpToolResult> {
  return parseMcpResult(
    await exports.default.fetch(new Request(url, mcpToolCallRequest(TOKEN, 'execute', { code })))
  )
}

type ListedTool = {
  name: string
  description?: string
  annotations?: Record<string, unknown>
  inputSchema?: unknown
}

async function listTools(url: string, options: { modern?: boolean; mcpApps?: boolean } = {}) {
  const request = options.modern
    ? modernMcpRequest(TOKEN, 'tools/list', {}, { url, mcpApps: options.mcpApps })
    : new Request(url, mcpToolListRequest(TOKEN))
  const response = await exports.default.fetch(request)
  const body = await response.text()
  const parsed = JSON.parse(body) as { result: { tools: Array<ListedTool> } }
  return { tools: parsed.result.tools, body }
}

async function instructionsOf(url: string): Promise<{ initialize: string; discover: string }> {
  const initialize = (await parseMcpResult(
    await exports.default.fetch(
      new Request(url, {
        method: 'POST',
        headers: {
          Host: MCP_HOST,
          Authorization: `Bearer ${TOKEN}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream'
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'read-only-test', version: '1.0.0' }
          }
        })
      })
    )
  )) as { result: { instructions: string } }
  const discover = (await parseMcpResult(
    await exports.default.fetch(modernMcpRequest(TOKEN, 'server/discover', {}, { url }))
  )) as { result: { instructions: string } }
  return { initialize: initialize.result.instructions, discover: discover.result.instructions }
}

describe('readOnlyRefusal', () => {
  const request = (method: string, path: string, init: RequestInit = {}) =>
    new Request(`${API_BASE}${path}`, { method, ...init })

  it.each(['GET', 'HEAD', 'get', 'head'])('sends %s', async (method) => {
    expect(await readOnlyRefusal(request(method, '/zones'), '/zones')).toBeUndefined()
  })

  it.each([
    'POST',
    'PUT',
    'PATCH',
    'DELETE',
    'post',
    'Post',
    'patch',
    'Patch',
    'OPTIONS',
    'PROPFIND',
    'MKCOL'
  ])('refuses %s', async (method) => {
    expect(await readOnlyRefusal(request(method, '/zones'), '/zones')).toMatch(
      /^Not sent: this connection is read-only/
    )
  })

  it('says how to get a connection that can make changes', async () => {
    expect(await readOnlyRefusal(request('DELETE', '/zones/x'), '/zones/x')).toContain(
      'reconnect to this MCP server with its URL without ?read_only=true'
    )
  })

  it.each([
    ['X-HTTP-Method-Override', 'DELETE'],
    ['x-http-method', 'PUT'],
    ['X-Method-Override', 'PATCH']
  ])('refuses a GET that names another method in %s', async (header, value) => {
    expect(
      await readOnlyRefusal(request('GET', '/zones', { headers: { [header]: value } }), '/zones')
    ).toMatch(/names another method/)
  })

  it.each(['_method=DELETE', '_METHOD=put', 'a=1&_Method=PATCH'])(
    'refuses a GET with %s',
    async (query) => {
      expect(await readOnlyRefusal(request('GET', `/zones?${query}`), '/zones')).toMatch(
        /names another method in _method/
      )
    }
  )

  it('refuses a GET that asks to upgrade to a WebSocket, whose messages it never sees', async () => {
    expect(
      await readOnlyRefusal(
        request('GET', '/zones', { headers: { Upgrade: 'websocket' } }),
        '/zones'
      )
    ).toMatch(/upgrade the connection/)
  })

  const graphql = (body: string, init: RequestInit = {}) =>
    request('POST', '/graphql', { body, headers: { 'Content-Type': 'application/json' }, ...init })

  it('sends a GraphQL Analytics query', async () => {
    const body = JSON.stringify({
      query: '{ viewer { zones { httpRequests1dGroups(limit: 1) { sum { requests } } } } }'
    })
    expect(await readOnlyRefusal(graphql(body), '/graphql')).toBeUndefined()
  })

  it.each([
    ['a trailing slash', '/graphql/'],
    ['another product’s graphql', `/accounts/${ACCOUNT_ID}/graphql`],
    ['a percent-encoded path', '/%67raphql'],
    ['a doubled slash', '//graphql'],
    ['a different case', '/GraphQL']
  ])(
    'refuses a POST to %s: only /graphql below the API base is the Analytics API',
    async (_, path) => {
      const body = JSON.stringify({ query: '{ viewer { __typename } }' })
      expect(await readOnlyRefusal(graphql(body), path)).toMatch(/can change resources/)
    }
  )

  it.each([
    ['a mutation', { query: 'mutation { purge }' }],
    ['a named mutation', { query: 'mutation Purge($id: ID!) { purge(id: $id) }' }],
    ['a subscription', { query: 'subscription { events }' }],
    ['a mutation after a comment', { query: '# { not a selection\nmutation { x }' }],
    ['a mutation after a query', { query: 'query A { viewer { a } } mutation B { b }' }],
    ['a batch with a mutation', [{ query: '{ viewer { a } }' }, { query: 'mutation { b }' }]],
    ['a mutation after a block string', { query: '"""desc { ( """ mutation { x }' }]
  ])('refuses a GraphQL POST holding %s', async (_, payload) => {
    expect(await readOnlyRefusal(graphql(JSON.stringify(payload)), '/graphql')).toMatch(
      /holds a GraphQL mutation or subscription/
    )
  })

  it('refuses an application/graphql body holding a mutation', async () => {
    const refused = await readOnlyRefusal(
      graphql('mutation { x }', { headers: { 'Content-Type': 'application/graphql' } }),
      '/graphql'
    )
    expect(refused).toMatch(/holds a GraphQL mutation/)
  })

  it.each([
    ['no query', { variables: {} }],
    ['a persisted query hash', { extensions: { persistedQuery: { sha256Hash: 'abc' } } }],
    ['an empty batch', []]
  ])('refuses a GraphQL POST with %s, which it cannot read', async (_, payload) => {
    expect(await readOnlyRefusal(graphql(JSON.stringify(payload)), '/graphql')).toMatch(
      /holds no GraphQL query this server can read/
    )
  })

  it('refuses a GraphQL GET whose query is a mutation, and sends one that reads', async () => {
    const mutation = new URLSearchParams({ query: 'mutation { x }' })
    expect(await readOnlyRefusal(request('GET', `/graphql?${mutation}`), '/graphql')).toMatch(
      /mutation/
    )
    const query = new URLSearchParams({ query: '{ viewer { a } }' })
    expect(await readOnlyRefusal(request('GET', `/graphql?${query}`), '/graphql')).toBeUndefined()
  })
})

describe('hasWriteOperation', () => {
  it.each([
    '{ viewer { a } }',
    'query { viewer { a } }',
    'query Q($zone: string) { viewer { zones(filter: { zoneTag: $zone }) { a } } }',
    // The words in a selection, an argument, a string or a comment are not operations.
    '{ viewer { mutation subscription } }',
    '{ viewer { a(filter: "mutation { x }") } }',
    '{ viewer { a(filter: """ mutation \\""" { x } """) } }',
    '# mutation { x }\n{ viewer { a } }',
    'query Q { ...F } fragment F on Viewer { a }'
  ])('reads %s as a query', (document) => {
    expect(hasWriteOperation(document)).toBe(false)
  })

  it.each([
    'mutation { x }',
    'mutation{x}',
    '  \n mutation M { x }',
    'subscription S { x }',
    '{ a } mutation { b }',
    '{ a(b: "\\"") } mutation { c }'
  ])('finds the write in %s', (document) => {
    expect(hasWriteOperation(document)).toBe(true)
  })
})

describe('execute on a read-only connection', () => {
  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])(
    'refuses a %s through cloudflare.request() without sending anything',
    async (method) => {
      const result = await execute(
        `async () => cloudflare.request({ method: "${method}", path: "/accounts/${ACCOUNT_ID}/workers/scripts/x", body: { a: 1 } })`
      )

      expect(result.result?.isError).toBe(true)
      expect(toolText(result)).toContain(`Cloudflare API request not sent: ${method} /accounts/`)
      expect(toolText(result)).toContain('this connection is read-only')
      expect(toolText(result)).toContain('without ?read_only=true')
      expect(sent).toEqual([])
    }
  )

  it.each([
    ['lower-case post', 'post'],
    ['mixed-case Post', 'Post'],
    ['lower-case patch, which fetch does not normalise', 'patch'],
    ['OPTIONS', 'OPTIONS'],
    ['an unknown method', 'PROPFIND']
  ])('refuses %s sent with fetch() without sending anything', async (_, method) => {
    const result = await execute(`async () => {
      const response = await fetch("${API_BASE}/zones", { method: "${method}", body: ${
        method === 'OPTIONS' || method === 'PROPFIND' ? 'undefined' : '"{}"'
      } });
      return { status: response.status, notSent: response.headers.get("X-Cloudflare-MCP-Not-Sent"), kind: response.headers.get("X-Cloudflare-MCP-Error-Kind") };
    }`)

    expect(JSON.parse(toolText(result))).toEqual({
      status: 403,
      notSent: '1',
      kind: 'policy_refused'
    })
    expect(sent).toEqual([])
  })

  it.each(['TRACE', 'CONNECT', 'TRACK'])('cannot send %s at all', async (method) => {
    const result = await execute(`async () => {
      try {
        const response = await fetch("${API_BASE}/zones", { method: "${method}" });
        return { status: response.status };
      } catch (error) {
        return { threw: true };
      }
    }`)

    const outcome = JSON.parse(toolText(result)) as { status?: number; threw?: boolean }
    expect(outcome.threw === true || outcome.status === 403).toBe(true)
    expect(sent).toEqual([])
  })

  it.each([
    [
      'an X-HTTP-Method-Override header',
      `{ method: "GET", path: "/zones", headers: { "X-HTTP-Method-Override": "DELETE" } }`
    ],
    [
      'an X-HTTP-Method header',
      `{ method: "GET", path: "/zones", headers: { "X-HTTP-Method": "DELETE" } }`
    ],
    [
      'a _method query parameter',
      `{ method: "GET", path: "/zones", query: { _method: "DELETE" } }`
    ],
    [
      'an override on a GraphQL POST',
      `{ method: "POST", path: "/graphql", headers: { "X-HTTP-Method-Override": "PUT" }, body: { query: "{ viewer { a } }" } }`
    ]
  ])('refuses a request with %s', async (_, options) => {
    const result = await execute(`async () => cloudflare.request(${options})`)

    expect(result.result?.isError).toBe(true)
    expect(toolText(result)).toMatch(/names another method/)
    expect(sent).toEqual([])
  })

  it.each([
    '/pages/assets/check-missing',
    '/pages/assets/upload',
    '/pages/assets/upsert-hashes',
    `/accounts/${ACCOUNT_ID}/workers/assets/upload`
  ])('refuses the asset upload POST %s, even with an upload JWT', async (path) => {
    // A well-formed, unexpired JWT: without read-only, this would be sent with it.
    const jwt = [
      btoa(JSON.stringify({ alg: 'HS256' })),
      btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })),
      'c2ln'
    ]
      .join('.')
      .replaceAll('=', '')
    const result = await execute(
      `async () => cloudflare.request({ method: "POST", path: "${path}", headers: { Authorization: "Bearer ${jwt}" }, body: { hashes: ["a"] } })`
    )

    expect(result.result?.isError).toBe(true)
    expect(toolText(result)).toContain('this connection is read-only')
    expect(sent).toEqual([])
  })

  it('refuses a WebSocket upgrade without sending it', async () => {
    const result = await execute(`async () => {
      const response = await fetch("${API_BASE}/zones", { headers: { Upgrade: "websocket" } });
      return { status: response.status, kind: response.headers.get("X-Cloudflare-MCP-Error-Kind") };
    }`)

    expect(JSON.parse(toolText(result))).toEqual({ status: 403, kind: 'policy_refused' })
    expect(sent).toEqual([])
  })

  it('refuses a subscription before asking anyone to confirm it', async () => {
    const result = await execute(
      `async () => cloudflare.request({ method: "POST", path: "/accounts/${ACCOUNT_ID}/subscriptions", body: { rate_plan: { id: "r2_paid" } } })`
    )

    expect(toolText(result)).toContain('this connection is read-only')
    expect(result.result?._meta).toBeUndefined()
    expect(sent).toEqual([])
  })

  it('refuses a GraphQL mutation without sending it', async () => {
    const result = await execute(
      `async () => cloudflare.request({ method: "POST", path: "/graphql", body: { query: "mutation { purge }" } })`
    )

    expect(toolText(result)).toMatch(/holds a GraphQL mutation or subscription/)
    expect(sent).toEqual([])
  })

  it('sends GET and HEAD requests', async () => {
    const result = await execute(`async () => {
      const zones = await cloudflare.request({ method: "GET", path: "/zones" });
      const head = await fetch("${API_BASE}/zones", { method: "HEAD" });
      return { zones: zones.result, head: head.status };
    }`)

    expect(JSON.parse(toolText(result))).toEqual({ zones: { sent: true }, head: 200 })
    expect(sent).toEqual(['GET /zones', 'HEAD /zones'])
  })

  it('sends a GraphQL Analytics query with the session’s credentials', async () => {
    let authorization: string | null = null
    server.use(
      http.post(`${API_BASE}/graphql`, ({ request }) => {
        authorization = request.headers.get('Authorization')
        return HttpResponse.json({ data: { viewer: { zones: [] } } })
      })
    )
    const result = await execute(
      `async () => cloudflare.request({ method: "POST", path: "/graphql", body: { query: "{ viewer { zones { __typename } } }" } })`
    )

    expect(JSON.parse(toolText(result))).toEqual({ data: { viewer: { zones: [] } } })
    expect(authorization).toBe(`Bearer ${TOKEN}`)
  })

  it('does not follow a redirect from a GraphQL POST', async () => {
    let followed = false
    server.use(
      http.post(
        `${API_BASE}/graphql`,
        () =>
          new HttpResponse(null, { status: 307, headers: { Location: `${API_BASE}/elsewhere` } })
      ),
      http.post(`${API_BASE}/elsewhere`, () => {
        followed = true
        return HttpResponse.json({ data: {} })
      })
    )
    const result = await execute(`async () => {
      const response = await fetch("${API_BASE}/graphql", { method: "POST", body: JSON.stringify({ query: "{ viewer { a } }" }) });
      return { status: response.status, location: response.headers.get("Location") };
    }`)

    expect(JSON.parse(toolText(result))).toEqual({ status: 307, location: null })
    expect(followed).toBe(false)
  })

  it('records the refusal as policy_refused, and the connection as read-only', async () => {
    const writeSpy = vi.spyOn(env.MCP_METRICS, 'writeDataPoint')
    writeSpy.mockClear()
    await execute(`async () => cloudflare.request({ method: "DELETE", path: "/zones/x" })`)

    const call = writeSpy.mock.calls
      .map(([point]) => point)
      .find((point) => point?.indexes?.[0] === 'tool_call')
    expect(call?.blobs?.[3]).toBe('execute')
    expect(call?.blobs?.[10]).toBe('policy_refused')
    expect(call?.blobs?.[11]).toBe('read_only')
    expect(call?.doubles?.[1]).toBe(0)
  })

  it('records a successful call with blob11 empty before blob12', async () => {
    const writeSpy = vi.spyOn(env.MCP_METRICS, 'writeDataPoint')
    writeSpy.mockClear()
    await execute(`async () => cloudflare.request({ method: "GET", path: "/zones" })`)

    const call = writeSpy.mock.calls
      .map(([point]) => point)
      .find((point) => point?.indexes?.[0] === 'tool_call')
    expect(call?.blobs?.slice(8)).toEqual(['codemode', 'direct', null, 'read_only'])
  })
})

describe('execute refusal kind', () => {
  it('tags the read-only refusal policy_refused for toolErrorOf', async () => {
    // The handler createServer registers for execute, metrics wrapper included.
    const registered = vi.spyOn(McpServer.prototype, 'registerTool')
    createServer(
      { type: 'account_token', accessToken: TOKEN, account: { id: ACCOUNT_ID, name: 'Acc' } },
      {},
      { ...directRequestContext(), readOnly: true }
    )
    const handler = registered.mock.calls.find(([name]) => name === 'execute')?.[2] as unknown as (
      args: unknown,
      ctx: unknown
    ) => Promise<unknown>

    const result = await handler(
      { code: `async () => cloudflare.request({ method: "PATCH", path: "/zones/x", body: {} })` },
      { mcpReq: {} } as unknown as ServerContext
    )

    expect(toolErrorOf(result)).toEqual({ kind: 'policy_refused' })
    expect(sent).toEqual([])
  })
})

describe('the default connection', () => {
  it.each([
    MCP_URL,
    `${MCP_URL}?read_only=false`,
    `${MCP_URL}?read_only=1`,
    `${MCP_URL}?read_only=TRUE`
  ])('still sends writes at %s', async (url) => {
    const result = await execute(
      `async () => cloudflare.request({ method: "DELETE", path: "/zones/x" })`,
      url
    )

    expect(JSON.parse(toolText(result))).toEqual(cfSuccess({ sent: true }))
    expect(sent).toEqual(['DELETE /zones/x'])
  })

  it.each([`${MCP_URL}?read_only=false`, `${MCP_URL}?read_only=1`, `${MCP_URL}?read_only=TRUE`])(
    'lists exactly what no parameter lists at %s',
    async (url) => {
      await seedSpec({})
      expect((await listTools(url, { modern: true })).body).toBe(
        (await listTools(MCP_URL, { modern: true })).body
      )
    }
  )

  it('lists execute as it always has', async () => {
    await seedSpec({})
    const execute = (await listTools(MCP_URL)).tools.find((tool) => tool.name === 'execute')
    expect(execute?.description).toBe(EXECUTE_TOOL_DESCRIPTION)
    expect(execute?.annotations).toEqual({
      title: 'Cloudflare API Code Executor',
      readOnlyHint: false,
      openWorldHint: true,
      destructiveHint: true
    })
  })

  it('keeps its instructions', async () => {
    expect(await instructionsOf(MCP_URL)).toEqual({
      initialize: CODE_MODE_INSTRUCTIONS,
      discover: CODE_MODE_INSTRUCTIONS
    })
  })
})

describe('the read-only listing', () => {
  beforeEach(() => seedSpec({}))

  it.each([
    ['2025-era', { modern: false }],
    ['2026-07-28', { modern: true }],
    ['2026-07-28 with MCP Apps', { modern: true, mcpApps: true }]
  ])('lists execute as read-only (%s)', async (_, options) => {
    const { tools } = await listTools(READ_ONLY_URL, options)
    const { tools: defaults } = await listTools(MCP_URL, options)
    const execute = tools.find((tool) => tool.name === 'execute')

    expect(execute?.annotations).toEqual({
      title: 'Cloudflare API Code Executor',
      readOnlyHint: true,
      openWorldHint: true,
      destructiveHint: false
    })
    expect(execute?.description).toBe(READ_ONLY_EXECUTE_TOOL_DESCRIPTION)
    // Only execute differs: every other tool is listed as on the default connection.
    expect(tools.map((tool) => tool.name)).toEqual(defaults.map((tool) => tool.name))
    expect(tools.filter((tool) => tool.name !== 'execute')).toEqual(
      defaults.filter((tool) => tool.name !== 'execute')
    )
    expect(execute?.inputSchema).toEqual(
      defaults.find((tool) => tool.name === 'execute')?.inputSchema
    )
  })

  it('describes execute without any write wording or the Worker upload example', () => {
    expect(READ_ONLY_EXECUTE_TOOL_DESCRIPTION).not.toMatch(WRITE_WORDS)
    expect(READ_ONLY_EXECUTE_TOOL_DESCRIPTION).not.toContain('FormData')
    expect(READ_ONLY_EXECUTE_TOOL_DESCRIPTION).not.toContain('upload JWT')
    expect(READ_ONLY_EXECUTE_TOOL_DESCRIPTION).not.toContain('my-worker')
    expect(READ_ONLY_EXECUTE_TOOL_DESCRIPTION).toContain('This connection is read-only')
    expect(READ_ONLY_EXECUTE_TOOL_DESCRIPTION).toContain('POST /graphql')
    expect(READ_ONLY_EXECUTE_TOOL_DESCRIPTION).toContain(
      'GET /accounts lists the available accounts'
    )
  })

  it('sends read-only instructions in initialize and server/discover, with no write wording', async () => {
    expect(await instructionsOf(READ_ONLY_URL)).toEqual({
      initialize: READ_ONLY_CODE_MODE_INSTRUCTIONS,
      discover: READ_ONLY_CODE_MODE_INSTRUCTIONS
    })
    expect(READ_ONLY_CODE_MODE_INSTRUCTIONS).not.toMatch(WRITE_WORDS)
    expect(READ_ONLY_CODE_MODE_INSTRUCTIONS).toContain('read-only')
  })

  it('keeps tools/list and server/discover private to the client', async () => {
    for (const method of ['tools/list', 'server/discover']) {
      const response = await exports.default.fetch(
        modernMcpRequest(TOKEN, method, {}, { url: READ_ONLY_URL })
      )
      const { result } = (await parseMcpResult(response)) as unknown as {
        result: { cacheScope?: string }
      }
      expect(result.cacheScope).toBe('private')
    }
  })
})

describe('?read_only=true with the direct tools (?codemode=false)', () => {
  it('is ignored: the same tools and instructions as ?codemode=false', async () => {
    await seedSpec({})
    const direct = `${MCP_URL}?codemode=false`
    const both = `${MCP_URL}?codemode=false&read_only=true`

    expect((await listTools(both, { modern: true })).body).toBe(
      (await listTools(direct, { modern: true })).body
    )
    expect((await listTools(both)).body).toBe((await listTools(direct)).body)
    expect(await instructionsOf(both)).toEqual({
      initialize: DIRECT_TOOLS_INSTRUCTIONS,
      discover: DIRECT_TOOLS_INSTRUCTIONS
    })
  })
})

describe('an App’s view on a read-only connection', () => {
  const ACCOUNT = '023e105f4ecef8ad9ca31a8372d0c353'
  const DB = 'f4b2c1d0-0000-4000-8000-000000000001'
  const DATABASE = `${API_BASE}/accounts/${ACCOUNT}/d1/database/${DB}`
  let sql: Array<string> = []

  beforeEach(async () => {
    sql = []
    await seedSpec({
      '/accounts/{account_id}/d1/database/{database_id}/raw': {
        post: { 'x-api-token-group': ['D1 Read', 'D1 Write'] }
      }
    })
    server.use(
      http.get(DATABASE, () => HttpResponse.json(cfSuccess({ uuid: DB, name: 'db' }))),
      http.post(`${DATABASE}/raw`, async ({ request }) => {
        sql.push(((await request.json()) as { sql: string }).sql)
        return HttpResponse.json(
          cfSuccess([{ results: { columns: ['n'], rows: [[1]] }, meta: {}, success: true }])
        )
      })
    )
  })

  const d1Raw = async (statement: string) =>
    (
      (await parseMcpResult(
        await exports.default.fetch(
          modernMcpRequest(
            TOKEN,
            'tools/call',
            {
              name: 'd1_raw',
              arguments: {
                path: { account_id: ACCOUNT, database_id: DB },
                body: { sql: statement }
              }
            },
            { mcpApps: true, url: READ_ONLY_URL }
          )
        )
      )) as McpToolResult
    ).result

  it('still refuses d1_raw writes before anything reaches D1', async () => {
    const result = await d1Raw('DELETE FROM t')

    expect(result?.isError).toBe(true)
    expect(sql).toEqual([])
  })

  it('still runs the view’s one read', async () => {
    const result = await d1Raw('SELECT 1 AS n')

    expect(result?.isError).toBeUndefined()
    expect(sql).toEqual(['SELECT 1 AS n'])
  })
})
