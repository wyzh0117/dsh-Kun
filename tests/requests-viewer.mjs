// Installed only with the isolated Web test. The browser sees the unmodified
// response of the Host's route policy for a synthetic read-only Peer.
export const name = 'kun-requests-viewer'
export const inject = ['connection']

export function apply(ctx) {
  ctx.effect(() => ctx.connection.fetch.register({
    path: '/api/kun-test-viewer', methods: ['POST'], requestBody: 'buffered',
    async fetch(request) {
      const { action, revision } = await request.json()
      if (!['snapshot', 'identities', 'changes'].includes(action)) return new Response(null, { status: 400 })
      const viewer = ctx.connection.createPeer({
        principal: { kind: 'share-viewer', shareId: 'kun-test',
          actor: { providerId: 'test', tenantId: 'test', subjectId: 'reader' } },
        interactions: 'none',
      })
      try {
        const route = ctx.connection.createSharedFetchHandler('/api')
        return await route.fetch(new Request(new URL('/api/kun', request.url), {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action, revision }),
        }), viewer)
      } finally {
        await viewer.dispose()
      }
    },
  }))
}
