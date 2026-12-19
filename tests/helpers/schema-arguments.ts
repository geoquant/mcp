import { Validator } from '@cfworker/json-schema'
import type { Schema } from '@cfworker/json-schema'

/**
 * The smallest arguments a JSON Schema accepts, for calling a tool from its
 * listed `inputSchema` alone: each required property, the first enum value,
 * a `oneOf` branch the value matches alone, a string that meets its format,
 * pattern and length. Not a general generator: it covers what the generated
 * direct tools' input schemas use. `acceptsArguments` checks the result with
 * a JSON Schema 2020-12 validator, so a caller can tell arguments the helper
 * got wrong from a tool that refuses good ones.
 */

/** A JSON Schema as `tools/list` sends it. */
export type JsonSchema = { readonly [key: string]: unknown }

const STRING_CANDIDATES: ReadonlyArray<string> = [
  'a',
  '023e105f4ecef8ad9ca31a8372d0c353',
  '00000000-0000-4000-8000-000000000000',
  'example.com',
  '1',
  'A',
  'a1',
  'a-1',
  '192.0.2.1',
  '192.0.2.0/24',
  '2001:db8::1',
  'user@example.com',
  'https://example.com',
  '2026-01-01',
  '2026-01-01T00:00:00Z',
  '00:00',
  'aa:bb:cc:dd:ee:ff',
  '+15555550100'
]

const FORMAT_STRINGS: Readonly<Record<string, string>> = {
  uuid: '00000000-0000-4000-8000-000000000000',
  'date-time': '2026-01-01T00:00:00Z',
  date: '2026-01-01',
  time: '00:00:00Z',
  email: 'user@example.com',
  uri: 'https://example.com',
  url: 'https://example.com',
  hostname: 'example.com',
  ipv4: '192.0.2.1',
  ipv6: '2001:db8::1'
}

const MAX_DEPTH = 16

function isSchema(value: unknown): value is JsonSchema {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function resolve(schema: JsonSchema, root: JsonSchema): JsonSchema {
  const ref = schema.$ref
  if (typeof ref !== 'string' || !ref.startsWith('#/')) {
    return schema
  }
  let target: unknown = root
  for (const part of ref.slice(2).split('/')) {
    target = isSchema(target) ? target[part.replaceAll('~1', '/').replaceAll('~0', '~')] : undefined
  }
  const { $ref: _ref, ...siblings } = schema
  return isSchema(target) ? { ...resolve(target, root), ...siblings } : siblings
}

/** `allOf` folded into one schema: properties and required merged, any other keyword the last wins. */
function flatten(schema: JsonSchema, root: JsonSchema): JsonSchema {
  const resolved = resolve(schema, root)
  if (!Array.isArray(resolved.allOf)) {
    return resolved
  }
  const { allOf, ...own } = resolved
  const parts = [...allOf.filter(isSchema).map((part) => flatten(part, root)), own]
  return parts.reduce<JsonSchema>(
    (merged, part) => ({
      ...merged,
      ...part,
      properties: {
        ...(isSchema(merged.properties) ? merged.properties : {}),
        ...(isSchema(part.properties) ? part.properties : {})
      },
      required: [
        ...(Array.isArray(merged.required) ? merged.required : []),
        ...(Array.isArray(part.required) ? part.required : [])
      ]
    }),
    {}
  )
}

function safeRegExp(pattern: string): RegExp | undefined {
  for (const flags of ['u', '']) {
    try {
      return new RegExp(pattern, flags)
    } catch {
      // Try again without the `u` flag, then give up on the pattern.
    }
  }
  return undefined
}

function stringCandidates(schema: JsonSchema): ReadonlyArray<string> {
  const minLength = typeof schema.minLength === 'number' ? schema.minLength : 0
  const maxLength = typeof schema.maxLength === 'number' ? schema.maxLength : Infinity
  const pattern = typeof schema.pattern === 'string' ? safeRegExp(schema.pattern) : undefined
  const format = typeof schema.format === 'string' ? FORMAT_STRINGS[schema.format] : undefined
  const base = format ? [format, ...STRING_CANDIDATES] : STRING_CANDIDATES
  const all = [...base, ...base.map((value) => value.padEnd(minLength, value.at(-1) ?? 'a'))]
  const fits = all.filter(
    (value) =>
      value.length >= minLength && value.length <= maxLength && (!pattern || pattern.test(value))
  )
  return fits.length > 0 ? [...new Set(fits)] : ['a'.repeat(Math.max(minLength, 1))]
}

function minimalNumber(schema: JsonSchema, integer: boolean): number {
  const min =
    typeof schema.minimum === 'number'
      ? schema.minimum
      : typeof schema.exclusiveMinimum === 'number'
        ? schema.exclusiveMinimum + (integer ? 1 : 0.5)
        : 1
  const max = typeof schema.maximum === 'number' ? schema.maximum : Infinity
  const step = typeof schema.multipleOf === 'number' ? schema.multipleOf : undefined
  const value = integer ? Math.ceil(min) : min
  return Math.min(step ? Math.ceil(value / step) * step : value, max)
}

function validates(value: unknown, schema: JsonSchema, root: JsonSchema): boolean {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- A listed input schema is a JSON Schema object.
  const withDefs = { ...schema, $defs: root.$defs } as Schema
  return new Validator(withDefs, '2020-12', true).validate(value).valid
}

/** Values `schema` may accept, best first; the first is the helper's pick. */
function candidates(schema: JsonSchema, root: JsonSchema, depth: number): ReadonlyArray<unknown> {
  if (depth > MAX_DEPTH) {
    return [{}]
  }
  const flat = flatten(schema, root)
  if ('const' in flat) {
    return [flat.const]
  }
  if (Array.isArray(flat.enum) && flat.enum.length > 0) {
    return flat.enum.filter((value) => value !== null)
  }
  if (Array.isArray(flat.oneOf)) {
    const branches = flat.oneOf.filter(isSchema)
    // A value exactly one branch accepts: oneOf refuses one that several do.
    for (const branch of branches) {
      for (const value of candidates(branch, root, depth + 1)) {
        if (branches.filter((each) => validates(value, each, root)).length === 1) {
          return [value]
        }
      }
    }
    return branches.length > 0 ? candidates(branches[0]!, root, depth + 1) : [{}]
  }
  if (Array.isArray(flat.anyOf)) {
    const branches = flat.anyOf.filter(isSchema)
    const branch = branches.find((each) => flatten(each, root).type !== 'null') ?? branches[0]
    return branch ? candidates(branch, root, depth + 1) : [{}]
  }
  const type = Array.isArray(flat.type) ? flat.type.find((each) => each !== 'null') : flat.type
  switch (type) {
    case 'string':
      return stringCandidates(flat)
    case 'integer':
      return [minimalNumber(flat, true)]
    case 'number':
      return [minimalNumber(flat, false)]
    case 'boolean':
      return [false, true]
    case 'null':
      return [null]
    case 'array': {
      const count = typeof flat.minItems === 'number' ? flat.minItems : 0
      const items = isSchema(flat.items) ? flat.items : {}
      return [Array.from({ length: count }, () => minimalArguments(items, root, depth + 1))]
    }
    case undefined:
      // No type and no properties: any value, and a path parameter needs a string.
      if (!isSchema(flat.properties) && !Array.isArray(flat.required)) {
        return ['a']
      }
      return candidates({ ...flat, type: 'object' }, root, depth)
    default: {
      const properties = isSchema(flat.properties) ? flat.properties : {}
      const required = Array.isArray(flat.required) ? flat.required : []
      const out: Record<string, unknown> = {}
      for (const name of new Set(required)) {
        if (typeof name === 'string') {
          const property = properties[name]
          out[name] = minimalArguments(isSchema(property) ? property : {}, root, depth + 1)
        }
      }
      return [out]
    }
  }
}

/** The smallest value `schema` accepts, with every `$ref` resolved against `root`. */
export function minimalArguments(
  schema: JsonSchema,
  root: JsonSchema = schema,
  depth = 0
): unknown {
  return candidates(schema, root, depth)[0]
}

/** Whether `schema` accepts `value`, by JSON Schema 2020-12. */
export function acceptsArguments(schema: JsonSchema, value: unknown): boolean {
  return validates(value, schema, schema)
}
