// Loopback fixture for DSH's OpenAI-compatible model adapter. Prompts and responses are synthetic.
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'

const model = 'kun-request-fixture'

export function text(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map(part => part.text ?? '').join('\n')
  return ''
}

export function next(body) {
  const messages = body.messages ?? []
  const user = messages.findLastIndex(message => message.role === 'user' && text(message.content).includes('KUN_FIXTURE_'))
  const prompt = text(messages[user]?.content)
  const tools = new Map((body.tools ?? []).map(tool => [tool.function?.name, tool.function]))
  if (messages.slice(user + 1).some(message => message.role === 'tool')) {
    return { content: 'KUN fixture finished.' }
  }
  if (prompt.includes('KUN_FIXTURE_APPROVAL')) {
    const tool = tools.get('bash')
    const modes = tool?.parameters?.properties?.sandbox_permissions?.enum ?? []
    const mode = modes.find(item => /escalat|outside|unrestricted|danger/i.test(item))
    if (mode) return call('bash', {
      command: "printf '%s\\n' 'KUN_FIXTURE_APPROVED'",
      description: 'Print a synthetic fixture marker',
      sandbox_permissions: mode,
      justification: 'Allow the isolated fixture to exercise DSH approval for printf.',
    })
  }
  if (prompt.includes('KUN_FIXTURE_QUESTION') && tools.has('ask_user_question')) {
    return call('ask_user_question', { questions: [{
      id: 'fixture-question',
      question: 'Which fixture source should be kept?',
      options: [{ label: 'Official fixture only' }, { label: 'Include synthetic mirror' }],
    }] })
  }
  if (prompt.includes('KUN_FIXTURE_PLAN') && tools.has('exit_plan_mode')) {
    return call('exit_plan_mode', { plan: '# Fixture plan\n\nReview a synthetic file, then print a local marker.' })
  }
  if (prompt.includes('KUN_FIXTURE_')) {
    return { content: 'KUN fixture could not find the requested native tool. Offered: ' + [...tools.keys()].join(', ') }
  }
  return { content: 'KUN fixture received the message.' }
}

export function call(name, args) {
  return { tool_calls: [{ id: `call_${randomUUID().replaceAll('-', '')}`, type: 'function',
    function: { name, arguments: JSON.stringify(args) } }] }
}

export function fixture(reply = next) {
  return createServer(async (request, response) => {
  if (request.method === 'GET' && request.url === '/v1/models') {
    response.setHeader('Content-Type', 'application/json')
    response.end(JSON.stringify({ object: 'list', data: [{ id: model, object: 'model', owned_by: 'fixture' }] }))
    return
  }
  if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
    response.writeHead(404).end()
    return
  }
  try {
    // HTTP chunks can split a UTF-8 code point inside an exact title or
    // tool result. Decode as one stream, never as independent Buffers.
    request.setEncoding('utf8')
    let raw = ''
    for await (const part of request) {
      raw += part
      if (raw.length > 8_000_000) {
        response.writeHead(413).end()
        return
      }
    }
    const body = JSON.parse(raw)
    const payload = await reply(body)
    if (payload.fixtureHttpError) {
      response.writeHead(payload.fixtureHttpError,{'Content-Type':'application/json'})
      response.end(JSON.stringify({error:{message:'synthetic access denied',type:'permission_error'}}))
      return
    }
    const id = 'chatcmpl-fixture'
    const created = Math.floor(Date.now() / 1000)
    const finish = payload.tool_calls ? 'tool_calls' : 'stop'
    const usage = { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 }
    const json = { id, created, model: body.model ?? model }
    if (!body.stream) {
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify({ ...json, object: 'chat.completion', usage,
        choices: [{ index: 0, message: { role: 'assistant', ...payload }, finish_reason: finish }] }))
      return
    }
    response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
    const chunk = (delta, reason, final) => {
      const value = { ...json, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: reason }],
        ...(final ? { usage } : {}) }
      response.write(`data: ${JSON.stringify(value)}\n\n`)
    }
    chunk({ role: 'assistant' }, null)
    chunk(payload.tool_calls
      ? { tool_calls: payload.tool_calls.map((tool, index) => ({ index, ...tool })) }
      : payload, null)
    chunk({}, finish, true)
    response.end('data: [DONE]\n\n')
  } catch {
    if (response.headersSent) response.end()
    else response.writeHead(400).end()
  }
  })
}
if (import.meta.main) {
  const server = fixture()
  server.listen(Number(process.argv[2] ?? 0), '127.0.0.1', () => {
    console.log(`http://127.0.0.1:${server.address().port}/v1`)
  })
}
