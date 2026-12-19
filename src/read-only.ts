/**
 * Read-only connections (`/mcp?read_only=true`, codemode only): which requests
 * `execute` may send through `GlobalOutbound`, and why the others are not sent.
 *
 * It is an allowlist, checked before credentials are chosen: GET and HEAD, and
 * a POST to the GraphQL Analytics API (`/graphql`, matched exactly, below the
 * API base). Every other method is refused, whatever its case, and so is any
 * request that names another method (`X-HTTP-Method-Override`, `_method`)
 * or asks to upgrade the connection (a WebSocket, whose messages pass unseen).
 * The GraphQL Analytics API has no mutations, but a GraphQL request whose
 * document holds a `mutation` or `subscription` operation, or that holds no
 * readable document, is refused anyway, so that never rests on Cloudflare's
 * schema alone. POST endpoints that only read (D1's `/query` with a `SELECT`,
 * the asset upload `check-missing`) are refused too: their method is all this
 * checks.
 */
import { GRAPHQL_REQUEST } from './api-permissions'

/** Methods a read-only connection sends anywhere below the API base. */
const READ_METHODS = new Set(['GET', 'HEAD'])

/** Headers some servers read as the request's real method. */
const METHOD_OVERRIDE_HEADERS = ['x-http-method-override', 'x-http-method', 'x-method-override']

/** The query parameter some frameworks read as the request's real method. */
const METHOD_OVERRIDE_PARAM = '_method'

/** How to get a connection that can make changes, for every read-only refusal. */
const WRITABLE_CONNECTION =
  'For a connection that can make changes, reconnect to this MCP server with its URL without ?read_only=true.'

/** The message for a request a read-only connection does not send. */
export function readOnlyRefusalMessage(method: string, why: string): string {
  return `Not sent: this connection is read-only (?read_only=true), so execute sends only GET and HEAD requests and GraphQL Analytics queries (POST /graphql). This ${method} request ${why}. ${WRITABLE_CONNECTION}`
}

/**
 * Why a read-only connection does not send this request, or `undefined` to send it.
 *
 * @param request - The request `execute` code sent.
 * @param path - Its path below the API base, as `apiPathOf` gives it (not decoded).
 */
export async function readOnlyRefusal(request: Request, path: string): Promise<string | undefined> {
  const method = request.method.toUpperCase()
  const override = METHOD_OVERRIDE_HEADERS.find((name) => request.headers.has(name))
  if (override) {
    return readOnlyRefusalMessage(method, `names another method in ${override}`)
  }
  // A WebSocket opens with a GET, and its messages are never seen here.
  if (request.headers.has('upgrade')) {
    return readOnlyRefusalMessage(method, 'asks to upgrade the connection (a WebSocket)')
  }
  const { searchParams } = new URL(request.url)
  if ([...searchParams.keys()].some((key) => key.toLowerCase() === METHOD_OVERRIDE_PARAM)) {
    return readOnlyRefusalMessage(method, `names another method in ${METHOD_OVERRIDE_PARAM}`)
  }
  if (path === GRAPHQL_REQUEST.path && (method === GRAPHQL_REQUEST.method || method === 'GET')) {
    const documents = method === 'GET' ? searchParams.getAll('query') : await bodyDocuments(request)
    if (documents === undefined) {
      return readOnlyRefusalMessage(method, 'holds no GraphQL query this server can read')
    }
    return documents.some(hasWriteOperation)
      ? readOnlyRefusalMessage(method, 'holds a GraphQL mutation or subscription')
      : undefined
  }
  return READ_METHODS.has(method)
    ? undefined
    : readOnlyRefusalMessage(method, 'can change resources')
}

/**
 * The GraphQL documents a POST body holds: `{ query }`, a batch of them, or
 * the document itself (`application/graphql`). `undefined` when an operation
 * has no document, such as a persisted query sent by its hash.
 */
async function bodyDocuments(request: Request): Promise<Array<string> | undefined> {
  const text = await request.clone().text()
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return [text]
  }
  const operations: Array<unknown> = Array.isArray(parsed) ? parsed : [parsed]
  const documents: Array<string> = []
  for (const operation of operations) {
    if (
      typeof operation !== 'object' ||
      operation === null ||
      !('query' in operation) ||
      typeof operation.query !== 'string'
    ) {
      return undefined
    }
    documents.push(operation.query)
  }
  return documents.length > 0 ? documents : undefined
}

const NAME_START = /[_A-Za-z]/
const NAME_PART = /[_0-9A-Za-z]/

/**
 * Whether a GraphQL document names a `mutation` or `subscription` where an
 * operation's type goes: any name outside every `{…}` selection and `(…)`
 * argument list, skipping strings and comments. An operation or fragment
 * named `mutation` is refused too, which errs on the safe side.
 */
export function hasWriteOperation(document: string): boolean {
  let depth = 0
  for (let i = 0; i < document.length; i++) {
    const char = document[i]
    if (char === '#') {
      while (i < document.length && document[i] !== '\n' && document[i] !== '\r') {
        i++
      }
    } else if (document.startsWith('"""', i)) {
      const end = blockStringEnd(document, i + 3)
      i = end === -1 ? document.length : end + 2
    } else if (char === '"') {
      i++
      while (i < document.length && document[i] !== '"') {
        i += document[i] === '\\' ? 2 : 1
      }
    } else if (char === '{' || char === '(') {
      depth++
    } else if (char === '}' || char === ')') {
      depth = Math.max(0, depth - 1)
    } else if (NAME_START.test(char)) {
      let end = i + 1
      while (end < document.length && NAME_PART.test(document[end])) {
        end++
      }
      const name = document.slice(i, end)
      if (depth === 0 && (name === 'mutation' || name === 'subscription')) {
        return true
      }
      i = end - 1
    }
  }
  return false
}

/** Where a block string's closing `"""` starts, skipping escaped `\"""`, or -1. */
function blockStringEnd(document: string, from: number): number {
  for (let i = from; i < document.length; i++) {
    if (document[i] === '\\' && document.startsWith('"""', i + 1)) {
      i += 3
    } else if (document.startsWith('"""', i)) {
      return i
    }
  }
  return -1
}
