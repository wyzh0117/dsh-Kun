import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'

type Schema = Record<string,unknown>

// DSH 0.4 PTC renders the *whole* SDK argument as unknown if a single
// keyword falls outside its JSON Schema subset. Preserve bounds in the
// generated documentation and in the actual handlers. Native callers still
// get the original schema, including its machine-readable bounds.
export function sdkParameters(schema:Schema):Schema {
  const {minimum,maximum,minItems,...copy}=schema
  const limits=[
    minimum!==undefined && '最小值 '+minimum,
    maximum!==undefined && '最大值 '+maximum,
    minItems!==undefined && '至少 '+minItems+' 项',
  ].filter(Boolean)
  if (limits.length) copy.description=[copy.description,...limits].filter(Boolean).join(' ')
  if (schema.type==='object' && schema.properties)
    copy.properties=Object.fromEntries(Object.entries(schema.properties as Record<string,Schema>)
      .map(([name,parameter])=>[name,sdkParameters(parameter)]))
  if (schema.type==='array' && schema.items) copy.items=sdkParameters(schema.items as Schema)
  return copy
}

export function bindingParameters(scope:Context,agent:Agent,schema:Schema) {
  return scope.tools.get?.('run_code',agent) ? sdkParameters(schema) : schema
}
