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

const sessionId = n => `session-11111111-1111-4111-8111-${String(n).padStart(12, '0')}`

function rosterWithSegments() {
  return {
    bots: { bot: { sessionId: sessionId(99), segments: [1, 2, 3, 4].map(n => ({ sessionId: sessionId(n), endedAt: n })) } },
    rooms: {
      room: {
        sessions: { view: sessionId(20) },
        segments: {
          view: [11, 12, 13, 14].map(n => ({ sessionId: sessionId(n), endedAt: n })),
          otherView: [21, 22].map(n => ({ sessionId: sessionId(n), endedAt: n })),
        },
      },
    },
    agents: {},
  }
}

test('each Room view and single chat keeps only its newest Segments protected', () => {
  const ids = protectedSessionIds(rosterWithSegments(), 2)
  assert.ok(ids.has(sessionId(13)) && ids.has(sessionId(14)))
  assert.ok(!ids.has(sessionId(11)) && !ids.has(sessionId(12)))
  assert.ok(ids.has(sessionId(21)) && ids.has(sessionId(22)))
  assert.ok(ids.has(sessionId(3)) && ids.has(sessionId(4)))
  assert.ok(!ids.has(sessionId(1)) && !ids.has(sessionId(2)))
  // The live pointer of every view stays protected regardless of the retention window.
  assert.ok(ids.has(sessionId(20)))
})

test('a zero retention window leaves only live pointers protected', () => {
  const ids = protectedSessionIds(rosterWithSegments())
  for (const n of [11, 12, 13, 14, 21, 22, 3, 4, 2]) assert.ok(!ids.has(sessionId(n)), sessionId(n))
  assert.ok(ids.has(sessionId(20)))
})

test('the retention window keeps that many Segments out of the archive scan', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-session-maintenance-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const roster = join(root, 'state.json')
  await writeFile(roster, JSON.stringify(rosterWithSegments()))
  const now = Date.now()
  const old = now - 6 * 86_400_000
  const snapshots = []
  for (const n of [11, 12, 13, 14]) {
    const path = join(root, sessionId(n))
    await writeFile(path, 'history')
    await utimes(path, new Date(old), new Date(old))
    snapshots.push({ header: { id: sessionId(n), cwd: '/bot', createdAt: old }, location: { kind: 'jsonl', path } })
  }
  const archived = []
  const ctx = {
    sessionPersistence: { list: async () => snapshots },
    sessions: { get: () => undefined },
    workspaceRegistry: { archivedSessionIds: archived, pinnedSessionIds: [], archiveSession: async id => archived.push(id) },
  }
  const base = { botStatePath: roster, botWorkspace: '/bot', archiveAfterDays: 5, intervalMs: 86_400_000 }
  const signal = new AbortController().signal
  assert.deepEqual(await archiveIdleSessions(ctx, { ...base, keepRecentPerScope: 2 }, signal, now), { archived: 2, deferred: 0 })
  assert.deepEqual(archived, [sessionId(11), sessionId(12)])
})

test('an invalid retention window is rejected when the plugin starts', async () => {
  const plugin = await import('../src/index.mjs')
  assert.throws(() => plugin.apply({ effect: () => {} }, { botStatePath: '/tmp/x', botWorkspace: '/bot', archiveAfterDays: 5, intervalMs: 1, keepRecentPerScope: 1.5 }), /Invalid keepRecentPerScope/)
})

test('a total cap keeps the newest Scopes and drops the older candidates first', () => {
  const state = {
    bots: {},
    rooms: {
      busy: { segments: { view: [5, 4, 3, 2, 1].map(n => ({ sessionId: sessionId(n), endedAt: n })) } },
      quiet: { segments: { view: [9, 8, 7].map(n => ({ sessionId: sessionId(n), endedAt: n })) } },
    },
    agents: {},
  }
  // Window of 3 per scope would protect 6; a cap of 4 must keep the 4 newest overall.
  const ids = protectedSessionIds(state, 3, 4)
  for (const n of [9, 8, 7, 5]) assert.ok(ids.has(sessionId(n)), sessionId(n))
  for (const n of [4, 3, 2, 1]) assert.ok(!ids.has(sessionId(n)), sessionId(n))
  // Without a cap the same window protects everything it covers.
  assert.equal(protectedSessionIds(state, 3, 0).size, 6)
})

test('an invalid total cap is rejected when the plugin starts', async () => {
  const plugin = await import('../src/index.mjs')
  assert.throws(() => plugin.apply({ effect: () => {} }, { botStatePath: '/tmp/x', botWorkspace: '/bot', archiveAfterDays: 5, intervalMs: 1, keepRecentTotalCap: -3 }), /Invalid keepRecentTotalCap/)
})
