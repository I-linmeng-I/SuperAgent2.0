const { createServer } = require('node:net')

exports.inject = ['agents', 'commands']
exports.apply = async ctx => {
  const { SA_DSH_PIPE: pipe, SA_DSH_SESSION: id, SA_DSH_TOKEN: token } = process.env
  if (!pipe || !id || !token) throw new Error('Missing DSH session binding')
  delete process.env.SA_DSH_TOKEN
  const server = createServer(socket => {
    socket.on('error', () => socket.destroy())
    socket.setTimeout(15000, () => socket.destroy())
    socket.setEncoding('utf8')
    let input = ''
    socket.on('data', async chunk => {
      input += chunk
      if (input.length > 512) return socket.destroy()
      if (!input.endsWith('\n')) return
      socket.pause()
      try {
        const request = JSON.parse(input)
        if (request.token !== token) return socket.destroy()
        const agent = ctx.agents.get(id)
        if (!agent || !ctx.commands.list(agent).some(command => command.name === 'redo')) {
          throw new Error('DSH: dsh-redo unavailable')
        }
        const nodes = [...agent.session.surface.nodes]
        const points = []
        for (const seq of nodes.slice(1)) {
          const event = agent.session.eventAt(seq)
          if (event?.type !== 'user/message' || event.data.source.kind !== 'user') continue
          points.push({ eventId: String(seq), timestamp: new Date(event.time).toISOString(),
            userMessage: event.data.content.filter(block => block.type === 'text').map(block => block.text).join('') })
        }
        if (request.target === undefined) return socket.end(JSON.stringify({ points }))
        if (!points.some(point => point.eventId === request.target)) throw new Error('Invalid DSH rewind point')
        const execution = await ctx.commands.execute(agent, `/redo ${request.target}`, [], AbortSignal.timeout(12000))
        if (execution?.result.kind !== 'success') throw new Error(execution?.result.text || 'DSH rewind failed')
        socket.end(JSON.stringify({ eventsRemoved: nodes.length - nodes.indexOf(Number(request.target)) }))
      } catch (error) {
        socket.end(JSON.stringify({ error: error.message }))
      }
    })
  })
  ctx.effect(() => { server.close() })
  await new Promise((resolve, reject) => server.once('error', reject).listen(pipe, resolve))
}