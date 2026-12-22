/**
 * Minimal fallback for `defineTool` when @deepseek-ai/dsh-tools is not
 * resolvable (bare checkout tests, or a Host that exposes `ctx.tools` without
 * making the package visible). The real DSH helper remains preferred; this
 * only converts the same authoring spec to a raw JSON Schema and keeps the
 * execution callback.
 */

const ANNOTATIONS = ['description', 'title', 'default', 'examples']

function valueSchema(spec) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new TypeError('tool parameter must be a schema object')
  }
  if (spec.type === 'json') {
    const node = {}
    for (const key of ANNOTATIONS) if (spec[key] !== undefined) node[key] = spec[key]
    return node
  }
  const node = {}
  for (const key of ANNOTATIONS) if (spec[key] !== undefined) node[key] = spec[key]
  if (spec.type === 'array') {
    node.type = 'array'
    if (spec.items !== undefined) node.items = valueSchema(spec.items)
    return node
  }
  if (spec.type === 'object') {
    node.type = 'object'
    node.additionalProperties = spec.additionalProperties === true
    if (spec.properties !== undefined) {
      const nested = parameterSchema(spec.properties)
      node.properties = nested.properties
      if (nested.required !== undefined) node.required = nested.required
    }
    return node
  }
  if (!['string', 'number', 'integer', 'boolean', 'null'].includes(spec.type)) {
    throw new TypeError(`unsupported tool parameter type: ${String(spec.type)}`)
  }
  node.type = spec.type
  if (Array.isArray(spec.enum)) node.enum = [...spec.enum]
  return node
}

function parameterSchema(properties) {
  const compiled = {}
  const required = []
  for (const [name, spec] of Object.entries(properties || {})) {
    compiled[name] = valueSchema(spec)
    if (spec?.required === true) required.push(name)
  }
  return {
    type: 'object',
    properties: compiled,
    ...(required.length > 0 ? { required } : {}),
  }
}

export function defineToolFallback(options) {
  return {
    name: options.name,
    description: options.description,
    parameters: parameterSchema(options.parameters),
    output: {
      schema: options.output.schema,
      render: options.output.render,
    },
    async execute(args, exec) {
      return options.execute(args, exec)
    },
  }
}
