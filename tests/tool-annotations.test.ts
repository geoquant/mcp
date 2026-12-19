import { env, exports } from 'cloudflare:workers'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DOCS_TOOL } from '../src/tools/docs-search'
import { WHOAMI_TOOL } from '../src/tools/whoami'
import { mockIdentityProbe } from './helpers/cloudflare-api'
import { clearKv } from './helpers/kv'
import { MCP_URL, mcpToolListRequest, modernMcpRequest, parseMcpResult } from './helpers/mcp'
import { clearSpec, seedSpec } from './helpers/spec'

/**
 * Pins the annotations of every tool codemode lists, on each surface a client
 * can get: 2025-era, 2026-07-28 without MCP Apps, and 2026-07-28 declaring them.
 * A new tool, a removed one or a changed hint fails here until this table is
 * updated, so a change to what hosts are told about a tool is always deliberate.
 */

const TOKEN = 'tool-annotations-token'
const FEEDBACK_URL = 'https://feedback.example.com/v1/feedback'

type Annotations = {
  readOnlyHint?: boolean
  destructiveHint?: boolean
  idempotentHint?: boolean
  openWorldHint?: boolean
}
type ListedTool = { name: string; annotations?: Annotations & { title?: string } }

const READ_ONLY_LOCAL = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false
}
const READ_ONLY_API = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true
}

/** Every tool codemode lists to a client that doesn't declare MCP Apps. */
const CODE_MODE: Record<string, Annotations> = {
  docs: READ_ONLY_LOCAL,
  search: READ_ONLY_LOCAL,
  execute: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  whoami: READ_ONLY_LOCAL,
  submit_feedback: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  workers_diagram: READ_ONLY_API,
  d1_studio: READ_ONLY_API,
  dns_records: READ_ONLY_API
}

/** Codemode with MCP Apps adds the generated tools the views call, listed app-only. */
const CODE_MODE_WITH_APPS: Record<string, Annotations> = {
  ...CODE_MODE,
  d1_raw: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true
  },
  dns_records_list: READ_ONLY_API,
  dns_records_export: READ_ONLY_API
}

/** The hints only, without `title`, keyed by tool name. */
function hintsByName(tools: Array<ListedTool>): Record<string, Annotations> {
  return Object.fromEntries(
    tools.map(({ name, annotations }) => {
      const { title: _title, ...hints } = annotations ?? {}
      return [name, hints]
    })
  )
}

async function listTools(request: Request): Promise<Array<ListedTool>> {
  const parsed = (await parseMcpResult(await exports.default.fetch(request))) as {
    result: { tools: Array<ListedTool> }
  }
  return parsed.result.tools
}

beforeEach(async () => {
  Object.assign(env, { FEEDBACK_URL })
  await seedSpec({})
  mockIdentityProbe({ accounts: [{ id: '00000000000000000000000000000001', name: 'Acc' }] })
})

afterEach(async () => {
  Object.assign(env, { FEEDBACK_URL: undefined })
  await clearSpec()
  await clearKv(env.OAUTH_KV)
})

describe('codemode tool annotations', () => {
  it('pins every tool listed to a 2025-era client', async () => {
    expect(hintsByName(await listTools(mcpToolListRequest(TOKEN)))).toEqual(CODE_MODE)
  })

  it('pins every tool listed to a 2026-07-28 client without MCP Apps', async () => {
    const tools = await listTools(modernMcpRequest(TOKEN, 'tools/list'))
    expect(hintsByName(tools)).toEqual(CODE_MODE)
    // Everything but execute and submit_feedback only reads.
    expect(tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name)).toEqual([
      'docs',
      'search',
      'whoami',
      'workers_diagram',
      'd1_studio',
      'dns_records'
    ])
  })

  it('pins every tool listed to a 2026-07-28 client that declares MCP Apps', async () => {
    const tools = await listTools(modernMcpRequest(TOKEN, 'tools/list', {}, { mcpApps: true }))
    expect(hintsByName(tools)).toEqual(CODE_MODE_WITH_APPS)
  })
})

describe('direct tools (?codemode=false) annotations', () => {
  it('lists docs and whoami with the same hints as codemode', async () => {
    const tools = await listTools(
      modernMcpRequest(TOKEN, 'tools/list', {}, { url: `${MCP_URL}?codemode=false` })
    )
    const hints = hintsByName(tools.filter((t) => t.name === 'docs' || t.name === 'whoami'))
    expect(hints).toEqual({ docs: CODE_MODE.docs, whoami: CODE_MODE.whoami })
  }, 60_000)

  it('keeps the static docs and whoami definitions in step with the registered tools', () => {
    expect(DOCS_TOOL.annotations).toEqual({ title: 'Cloudflare Docs Search', ...CODE_MODE.docs })
    expect(WHOAMI_TOOL.annotations).toEqual({
      title: 'Current Cloudflare Identity',
      ...CODE_MODE.whoami
    })
  })
})
