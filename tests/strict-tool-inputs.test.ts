import { env, exports } from 'cloudflare:workers'
import { http, HttpResponse } from 'msw'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DOCS_TOOL } from '../src/tools/docs-search'
import { API_BASE, cfAccountsSuccess, cfSuccess } from './helpers/cloudflare-api'
import { clearKv } from './helpers/kv'
import { MCP_URL, modernMcpRequest, parseMcpResult, toolText } from './helpers/mcp'
import { server } from './setup/msw'

/**
 * `execute`, `search` and `docs` take only the arguments they list: an unknown
 * key is refused by the SDK (codemode) or the direct tools' check
 * (`?codemode=false`) before anything runs, and `tools/list` says so with
 * `additionalProperties: false`.
 */

const ACCOUNT_ID = '00000000000000000000000000000001'
const API_TOKEN = 'cfat_strict-tool-inputs'
const DIRECT_URL = `${MCP_URL}?codemode=false`

/** Paths of every outbound request MSW saw. */
let outbound: string[] = []
const recordRequest = ({ request }: { request: Request }) => {
  outbound.push(new URL(request.url).pathname)
}

/** A stand-in for the AI binding, which tests don't have, counting docs searches. */
function stubDocsSearch() {
  const search = vi.fn().mockResolvedValue({
    object: 'vector_store.search_results.page',
    search_query: 'workers kv',
    data: [],
    has_more: false,
    next_page: null
  })
  const autorag = vi.fn(() => ({ search }))
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Only autorag().search is used by the docs tool.
  ;(env as { AI?: unknown }).AI = { autorag } as unknown as Ai
  return search
}

beforeEach(() => {
  outbound = []
  server.events.on('request:start', recordRequest)
  server.use(
    http.get(`${API_BASE}/accounts`, () =>
      HttpResponse.json(cfAccountsSuccess([{ id: ACCOUNT_ID, name: 'Strict Inputs' }]))
    )
  )
})

afterEach(async () => {
  server.events.removeListener('request:start', recordRequest)
  vi.restoreAllMocks()
  delete (env as { AI?: unknown }).AI
  await clearKv(env.OAUTH_KV)
})

async function call(name: string, args: Record<string, unknown>, url = MCP_URL) {
  const res = await exports.default.fetch(
    modernMcpRequest(API_TOKEN, 'tools/call', { name, arguments: args }, { url })
  )
  return parseMcpResult(res)
}

async function listedInputSchemas(url: string) {
  const res = await exports.default.fetch(modernMcpRequest(API_TOKEN, 'tools/list', {}, { url }))
  const body = (await parseMcpResult(res)) as {
    result?: { tools?: Array<{ name: string; inputSchema: Record<string, unknown> }> }
  }
  return new Map((body.result?.tools ?? []).map((tool) => [tool.name, tool.inputSchema]))
}

describe('strict inputs: tools/list', () => {
  it('lists execute, search and docs with additionalProperties: false for codemode', async () => {
    const schemas = await listedInputSchemas(MCP_URL)
    for (const name of ['execute', 'search', 'docs']) {
      expect(schemas.get(name), name).toMatchObject({
        type: 'object',
        additionalProperties: false
      })
    }
  })

  it('lists docs with additionalProperties: false in the direct tools', async () => {
    const schemas = await listedInputSchemas(DIRECT_URL)
    expect(schemas.get('docs')).toEqual(DOCS_TOOL.inputSchema)
    expect(DOCS_TOOL.inputSchema).toMatchObject({ additionalProperties: false })
  })

  it('lists the same docs input schema in both tool modes', async () => {
    const [codeMode, direct] = await Promise.all([
      listedInputSchemas(MCP_URL),
      listedInputSchemas(DIRECT_URL)
    ])
    expect(direct.get('docs')).toEqual(codeMode.get('docs'))
  })
})

describe('strict inputs: an unknown key is refused before anything runs', () => {
  it('execute: no sandbox is loaded and no API request is sent', async () => {
    const load = vi.spyOn(env.LOADER, 'get')
    const code = `async () => cloudflare.request({ method: "GET", path: "/accounts/${ACCOUNT_ID}/tokens/verify" })`

    const result = await call('execute', { code, bogus: 1 })

    expect(result.error).toBeUndefined()
    expect(result.result?.isError).toBe(true)
    expect(toolText(result)).toBe(
      'Input validation error: Invalid arguments for tool execute: Unrecognized key: "bogus"'
    )
    expect(load).not.toHaveBeenCalled()
    expect(outbound.filter((path) => path !== '/client/v4/accounts')).toEqual([])
  })

  it('search: the forge tools service is not asked to search', async () => {
    const search = vi
      .spyOn(env.FORGE_TOOLS, 'search')
      .mockRejectedValue(new Error('search must not run'))

    const result = await call('search', { code: 'async () => 1', bogus: 1 })

    expect(result.result?.isError).toBe(true)
    expect(toolText(result)).toBe(
      'Input validation error: Invalid arguments for tool search: Unrecognized key: "bogus"'
    )
    expect(search).not.toHaveBeenCalled()
    expect(outbound.filter((path) => path !== '/client/v4/accounts')).toEqual([])
  })

  it('docs (codemode): AI Search is not asked', async () => {
    const search = stubDocsSearch()

    const result = await call('docs', { query: 'kv', bogus: 1 })

    expect(result.result?.isError).toBe(true)
    expect(toolText(result)).toBe(
      'Input validation error: Invalid arguments for tool docs: Unrecognized key: "bogus"'
    )
    expect(search).not.toHaveBeenCalled()
    expect(outbound.filter((path) => path !== '/client/v4/accounts')).toEqual([])
  })

  it('docs (direct tools): AI Search is not asked', async () => {
    const search = stubDocsSearch()

    const result = await call('docs', { query: 'kv', bogus: 1 }, DIRECT_URL)

    expect(result.result?.isError).toBe(true)
    expect(toolText(result)).toContain('Invalid arguments for tool docs')
    expect(toolText(result)).toContain('Unrecognized key: \\"bogus\\"')
    expect(search).not.toHaveBeenCalled()
    expect(outbound.filter((path) => path !== '/client/v4/accounts')).toEqual([])
  })
})

describe('strict inputs: valid calls still run', () => {
  it('execute runs code with every listed argument', async () => {
    let verified = false
    server.use(
      http.get(`${API_BASE}/accounts/${ACCOUNT_ID}/tokens/verify`, () => {
        verified = true
        return HttpResponse.json(cfSuccess({ id: 'token-1', status: 'active' }))
      })
    )
    const code = `async () => cloudflare.request({ method: "GET", path: "/accounts/${ACCOUNT_ID}/tokens/verify" })`

    const result = await call('execute', { code, account_id: ACCOUNT_ID, truncate: false })

    expect(result.result?.isError, toolText(result)).toBeFalsy()
    expect(toolText(result)).toContain('token-1')
    expect(verified).toBe(true)
  })

  it('search runs code with every listed argument', async () => {
    // Runs in the real forge tools service's sandbox.
    const result = await call('search', { code: 'async () => 42', truncate: true })

    expect(result.result?.isError, toolText(result)).toBeFalsy()
    expect(toolText(result)).toBe('42')
  })

  it.each([
    ['codemode', MCP_URL],
    ['direct tools', DIRECT_URL]
  ])('docs searches with a query (%s)', async (_label, url) => {
    const search = stubDocsSearch()

    const result = await call('docs', { query: 'workers kv' }, url)

    expect(result.result?.isError, toolText(result)).toBeFalsy()
    expect(search).toHaveBeenCalledWith({ query: 'workers kv' })
  })
})
