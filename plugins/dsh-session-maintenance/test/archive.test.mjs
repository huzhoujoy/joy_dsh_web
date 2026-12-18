import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { archiveIdleSessions, protectedSessionIds } from '../src/index.mjs'

test('only unowned idle Bot Sessions enter the native archive', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-session-maintenance-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const ids = Array.from({ length: 6 }, (_, i) => `session-00000000-0000-4000-8000-00000000000${i}`)
  const [idle, owned, pinned, live, recent, classic] = ids
  const roster = join(root, 'state.json')
  await writeFile(roster, JSON.stringify({ bots: { bot: { sessionId: owned, segments: [{ sessionId: idle }] } }, rooms: {}, agents: {} }))
  const now = Date.now()
  const old = now - 6 * 86_400_000
  const snapshots = []
  for (const id of ids) {
    const path = join(root, id)
    await writeFile(path, 'history')
    await utimes(path, new Date(old), new Date(id === recent ? now : old))
    snapshots.push({ header: { id, cwd: id === classic ? '/classic' : '/bot', createdAt: old }, location: { kind: 'jsonl', path } })
  }
  const archived = []
  const ctx = {
    sessionPersistence: { list: async () => snapshots },
    sessions: { get: id => id === live ? {} : undefined },
    workspaceRegistry: {
      archivedSessionIds: archived, pinnedSessionIds: [pinned],
      archiveSession: async id => archived.push(id),
    },
  }
  const config = { botStatePath: roster, botWorkspace: '/bot', archiveAfterDays: 5, intervalMs: 86_400_000 }
  const signal = new AbortController().signal
  assert.deepEqual(await archiveIdleSessions(ctx, config, signal, now), { archived: 1, deferred: 0 })
  assert.deepEqual(archived, [idle])
  assert.deepEqual(await archiveIdleSessions(ctx, config, signal, now), { archived: 0, deferred: 0 })
  assert.throws(() => protectedSessionIds({}), /Invalid DS Bot roster/)
})
