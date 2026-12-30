// Opt-in event adapter for an isolated DSH Web host. This file is excluded from the package.
export const name = 'kun-source-fixture'
export const inject = ['kunSources', 'connection']

export function apply(ctx) {
  const primary = ctx.kunSources.register({ id: 'fixture-primary', title: 'Fixture primary', health: '正常' })
  const mirror = ctx.kunSources.register({ id: 'fixture-mirror', title: 'Fixture mirror', health: '异常', errors: ['Synthetic delivery issue'] })
  ctx.effect(() => () => { primary.dispose(); mirror.dispose() })
  ctx.effect(() => ctx.connection.fetch.register({
    path: '/api/kun-test-source', methods: ['POST'], requestBody: 'buffered',
    async fetch(request) {
      try {
        const { channel, event } = await request.json()
        if (channel === 'viewer-check') {
          // Exercise the installed Host's exact-route policy without opening a share.
          const viewer = ctx.connection.createPeer({
            principal: { kind:'share-viewer', shareId:'kun-test', actor:{providerId:'test',tenantId:'test',subjectId:'reader'} },
            interactions:'none',
          })
          const status = {}
          try {
            const handler = ctx.connection.createSharedFetchHandler('/api')
            for (const action of ['snapshot','items','artifact','memory','send']) {
              const reply = await handler.fetch(new Request(new URL('/api/kun',request.url), {
                method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({action}),
              }), viewer)
              status[action] = reply.status
              await reply.body?.cancel()
            }
          } finally { await viewer.dispose() }
          return Response.json({result:{status,disposed:viewer.signal.aborted}})
        }
        if (channel === 'unapproved') ctx.kunSources.register({ id: 'fixture-unapproved', title: 'Unapproved', health: '正常' })
        const result = (channel === 'mirror' ? mirror : primary).publish(event)
        return Response.json({ result }, { headers: { 'Cache-Control': 'no-store' } })
      } catch (error) {
        return Response.json({ error: String(error.message) }, { status: 400 })
      }
    },
  }))
}
