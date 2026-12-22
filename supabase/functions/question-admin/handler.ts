interface Dependencies {
  origins: string[]
  keys: string[]
  identify(token: string): Promise<string | undefined>
  execute(actor: string, op: string, payload: object): Promise<unknown>
}

export async function handleAdmin(request: Request, deps: Dependencies) {
  const origin = request.headers.get('origin')
  if (!origin || !deps.origins.includes(origin)) return new Response(null, { status: 403 })
  const headers = {
    'Access-Control-Allow-Origin': origin,
    Vary: 'Origin',
    'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Cache-Control': 'no-store',
  }
  const fail = (status: number, error = 'DENIED') => Response.json({ error }, { status, headers })
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers })
  const token = request.headers.get('authorization')?.match(/^Bearer (\S+)$/i)?.[1]
  if (request.method !== 'POST' || !token || !deps.keys.includes(request.headers.get('apikey') ?? ''))
    return fail(401)
  try {
    const actor = await deps.identify(token)
    if (!actor) return fail(401)
    const reader = request.body?.getReader()
    if (!reader || !request.headers.get('content-type')?.startsWith('application/json'))
      return fail(400, 'INVALID')
    const decoder = new TextDecoder()
    let body = '',
      size = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.length
      if (size > 440000) {
        await reader.cancel()
        return fail(413, 'INVALID')
      }
      body += decoder.decode(value, { stream: true })
    }
    const { op, payload } = JSON.parse(body + decoder.decode())
    if (typeof op !== 'string' || !payload || typeof payload !== 'object' || Array.isArray(payload))
      return fail(400, 'INVALID')
    return Response.json({ data: await deps.execute(actor, op, payload) }, { headers })
  } catch (e) {
    const code = e instanceof Error ? e.message : ''
    if (code === 'DENIED') return fail(403)
    if (['STALE', 'INVALID', 'DUPLICATE'].includes(code)) return fail(409, code)
    return fail(500, 'UNAVAILABLE')
  }
}
