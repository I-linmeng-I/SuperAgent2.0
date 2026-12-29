import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHarnessClientByKind } from '../../src/harness/factory.js'

const { providers } = JSON.parse(await readFile('data/config.json', 'utf8'))
const provider = providers.TeamRouter
assert.equal(new URL(provider.baseUrl).origin, 'https://api.teamorouter.com')
const model = 'deepseek-flash'
const inference = { defaultProvider: 'TeamRouter', providers: [{ ...provider, name: 'TeamRouter' }], models: [{ id: model, provider: 'TeamRouter' }] }
const baseDirectory = await mkdtemp(join(tmpdir(), 'sa-dsh-'))
const client = createHarnessClientByKind('dsh', { baseDirectory, mode: 'empty' })
const spec = { model, workingDirectory: baseDirectory, availableTools: [], systemMessage: { content: 'Return only the requested value.' } }
const file = join(baseDirectory, 'proof.txt')
try {
  const session = await client.createSession(spec, inference)
  const first = randomUUID()
  const second = randomUUID()
  for (const code of [first, second]) {
    const result = await session.send(`Remember ${code}. Reply OK only.`, { timeoutMs: 60000 })
    assert.equal(result.text?.trim(), 'OK')
    console.log('tokens', result.contextUsage?.tokens)
    assert.ok(result.contextUsage && result.contextUsage.tokens > 0)
  }
  const { points } = await session.listRewindPoints()
  assert.equal(points.length, 2)
  const target = points.find(point => point.userMessage.includes(second))!.eventId
  await writeFile(file, second)
  assert.equal((await session.rewind(target, 'conversation-and-files')).outcome, 'file-change-tracking-disabled')
  const result = await session.rewind(target)
  assert.equal(result.outcome, 'success', result.error)
  await session.disconnect()
  const resumed = await client.resumeSession(session.sessionId, spec, inference)
  assert.equal((await resumed.listRewindPoints()).points.length, 1)
  const recalled = await resumed.send('List every UUID I asked you to remember.', { timeoutMs: 60000 })
  assert.ok(recalled.text?.includes(first) && !recalled.text.includes(second))
  assert.equal(await readFile(file, 'utf8'), second)
  console.log('PASS: rewind, resume, file unchanged')
} finally {
  assert.deepEqual(await client.stop(), [])
  await rm(baseDirectory, { recursive: true, force: true })
}