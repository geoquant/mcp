import { Validator, type Schema } from '@cfworker/json-schema'
import { expect } from 'vitest'
import { MCP_APPS } from '../../src/mcp-apps/registry'

/**
 * A JSON Schema with every local `#/$defs/<name>` reference replaced by the
 * definition it names, and the root `$defs` dropped: the schema as it would
 * list with nothing reused. A `$ref` beside other keywords keeps them over the
 * definition's. Any other reference, or one that reaches itself, throws, since
 * an App's output schema has neither.
 */
export function inlineJsonSchemaRefs(schema: unknown): unknown {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return schema
  }
  const defs = (schema as { $defs?: Record<string, unknown> }).$defs ?? {}
  const inline = (node: unknown, seen: ReadonlyArray<string>): unknown => {
    if (Array.isArray(node)) {
      return node.map((item) => inline(item, seen))
    }
    if (!node || typeof node !== 'object') {
      return node
    }
    const { $ref, ...rest } = node as Record<string, unknown>
    const own = Object.fromEntries(
      Object.entries(rest).map(([key, value]) => [key, inline(value, seen)])
    )
    if ($ref === undefined) {
      return own
    }
    const name = typeof $ref === 'string' ? /^#\/\$defs\/([^/]+)$/.exec($ref)?.[1] : undefined
    if (name === undefined || !(name in defs)) {
      throw new Error(`Unresolvable $ref ${JSON.stringify($ref)}`)
    }
    if (seen.includes(name)) {
      throw new Error(`Recursive $ref ${$ref}`)
    }
    const target = inline(defs[name], [...seen, name]) as Record<string, unknown>
    return { ...target, ...own }
  }
  const { $defs: _defs, ...root } = schema as Record<string, unknown>
  return inline(root, [])
}

const validators = new Map<string, Validator>()

/**
 * Every error the App's listed `outputSchema` (the one `tools/list` sends, in
 * both tool listings alike) reports for `value`, as Claude reports them, with each
 * `$ref` resolved. `additionalProperties: false` counts, so a key the schema
 * doesn't list is an error.
 */
export function listedOutputSchemaErrors(toolName: string, value: unknown): string[] {
  let validator = validators.get(toolName)
  if (!validator) {
    const app = MCP_APPS.find((candidate) => candidate.tool.name === toolName)
    if (!app?.tool.outputSchema) {
      throw new Error(`No MCP App ${toolName} with an outputSchema`)
    }
    validator = new Validator(app.tool.outputSchema as Schema, '2020-12', false)
    validators.set(toolName, validator)
  }
  return validator.validate(value).errors.map((e) => `${e.instanceLocation} ${e.error}`)
}

/** Assert that a result's `structuredContent`, when it has one, is valid against the App's listed `outputSchema`. */
export function expectListedOutputSchemaAccepts(
  toolName: string,
  result: { readonly structuredContent?: unknown } | undefined
): void {
  if (result?.structuredContent === undefined) {
    return
  }
  expect(listedOutputSchemaErrors(toolName, result.structuredContent)).toEqual([])
}
