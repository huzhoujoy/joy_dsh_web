import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

// Set DSBOT_PKG to an isolated 0.4.12 package with the repository patch applied.
const pkg = process.env.DSBOT_PKG
const host = async name => import(pathToFileURL(path.join(pkg, 'src/host', name + '.js')))
const [store, roster, ledger, groups, channel, privacy] = pkg
  ? await Promise.all(['store', 'roster', 'ledger', 'groups', 'channel', 'privacy'].map(host))
  : []
const readOnlyProbeHome = process.argv[2] === '--read-only-probe' ? process.argv[3] : undefined
const bridgeTest = (name, run) => {
  if (readOnlyProbeHome === undefined) test(name, { skip: pkg ? false : 'requires isolated patched DSBOT_PKG' }, run)
}
const spec = {
  taskId: 't_bridge', name: 'Bridge test', memberIds: ['bot-a', 'bot-b'], adminId: 'bot-a', notice: 'Task notice',
}
const code = value => ({ code: 'mini-board/' + value })
const inputFor = (groupId, text = '@Alpha start') => ({
  taskId: spec.taskId, groupId, requestId: 'mini-board:' + spec.taskId + ':' + groupId, text,
})

function homeFor(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mini-board-host-test-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const bots = {
    'bot-a': { id: 'bot-a', name: 'Alpha', sessionId: 'alpha-main' },
    'bot-b': { id: 'bot-b', name: 'Beta', sessionId: 'beta-main' },
    'bot-private': { id: 'bot-private', name: 'Private', sessionId: 'private-main', private: true },
  }
  fs.writeFileSync(path.join(home, 'state.json'), JSON.stringify({ version: 1, bots, workspaceId: 'ws-test' }))
  return home
}

// The package's real store, roster, channel, groups and ledger are installed.
// The Session controller boundary records engine admission to the real group ledger.
// State and ledger assertions use their actual filesystem persistence.
async function startHost(home) {
  const services = new Map()
  const disposers = []
  const created = []
  const archived = []
  const prompts = []
  const statePath = path.join(home, 'state.json')
  const disk = () => JSON.parse(fs.readFileSync(statePath, 'utf8'))
  const harness = { created, archived, prompts, disk, promptMode: 'ledger' }
  const rt = {
    home, statePath, config: {}, defaults: { mainName: 'Alpha', mainRole: 'Lead' }, teamTools: [], roomProgress: new Map(), roomInbox: new Map(),
    warn() {}, phoneServe() {}, ensureCapabilities: async () => {},
    archiveGroupMemory: async () => {},
    resolveAgent: async id => ({ session: { id } }), selectRoomSession: async () => {},
    teamFolder: () => path.join(home, 'workspace'),
    ctx: {
      on() {}, get() {},
      provide: (key, service) => services.set(key, service),
      effect: fn => disposers.push(fn()),
      connection: { fetch: { register: () => () => {} } },
      sessionTitle: { rename: async () => {} },
      workspaceRegistry: {
        get: () => ({ id: 'ws-test', root: path.join(home, 'workspace') }),
        archiveSession: async id => { archived.push(id) },
      },
      sessionController: {
        create: async () => {
          const sessionId = randomUUID()
          created.push(sessionId)
          return { sessionId }
        },
        prompt: async ({ sessionId, requestId, content }) => {
          prompts.push({ sessionId, requestId, content })
          const room = Object.values(rt.state.rooms).find(r => rt.sessionOfRoom(r) === sessionId)
          assert.ok(room)
          assert.equal(rt.takeOwnerComposerPrompt(sessionId, requestId), false)
          assert.equal(disk().miniBoardRooms['task:' + spec.taskId].firstMessage.requestId, requestId)
          if (harness.promptMode === 'no-ledger') return
          if (harness.promptMode === 'inbox-only') {
            const pending = { id: requestId, source: { kind: 'user', rpcId: requestId } }
            rt.ctx.get = key => key === 'agents'
              ? new Map([[sessionId, { inbox: { nextTurn: [pending] } }]])
              : undefined
            rt.confirmSessionFlushed = async () => true
            return
          }
          const book = 'group-' + room.id
          const native = harness.promptMode !== 'ledger'
          if (harness.promptMode === 'unpersisted') {
            // Evidence that can NEVER become persisted: it exists in the room ledger's
            // in-memory view only (never appended to the real write queue / disk).
            const row = {
              seq: rt.ledger.lastSeq(book) + 1, who: 'User', rpcId: requestId,
              text: content[0].text, time: Date.now(),
              session: true, messageId: 'first-inbox-id', eventSeq: 10, eventSession: sessionId,
            }
            harness.neverPersist(book, row)
            assert.equal(rt.ledger.isPersisted(book, row), false)
            harness.pendingLedgerWrite = Promise.resolve()
            return
          }
          const row = rt.ledger.append(book, {
            seq: rt.ledger.lastSeq(book) + 1, who: 'User', rpcId: requestId,
            text: content[0].text, time: Date.now(),
            ...(native ? { session: true, messageId: 'first-inbox-id', eventSeq: 10, eventSession: sessionId } : {}),
          })
          await rt.ledger.flush(book)
          if (harness.promptMode === 'lost-response') throw new Error('controller response lost')
        },
      },
    },
  }
  store.install(rt)
  await rt.load()
  roster.install(rt)
  privacy.install(rt)
  ledger.install(rt)
  // Harness-only view: books registered here have evidence that lives ONLY in memory
  // and is never written by the real ledger write queue, so isPersisted stays false
  // for the entire confirmation window. All other books use the real ledger untouched.
  const neverPersistedBooks = new Map()
  const realLedger = rt.ledger
  rt.ledger = {
    ...realLedger,
    open(book) { return neverPersistedBooks.get(book) ?? realLedger.open(book) },
    records(book) { return neverPersistedBooks.get(book)?.records ?? realLedger.records(book) },
    hasBook(book) { return neverPersistedBooks.has(book) || realLedger.hasBook(book) },
    isPersisted(book, record) { return neverPersistedBooks.has(book) ? false : realLedger.isPersisted(book, record) },
  }
  harness.neverPersist = (book, row) => {
    neverPersistedBooks.set(book, { records: [row], bySeq: new Map([[row.seq, row]]) })
  }
  groups.install(rt)
  channel.install(rt)
  await rt.load()
  harness.rt = rt
  harness.bridge = services.get('dsBotRoster')
  harness.close = async () => {
    for (const dispose of disposers.reverse()) if (typeof dispose === 'function') await dispose()
    disposers.length = 0
  }
  return harness
}

async function open(t, home = homeFor(t)) {
  const h = await startHost(home)
  t.after(() => h.close())
  return h
}

bridgeTest('concurrent ensure and host restart retain exactly one real room and its announcement', async t => {
  const home = homeFor(t)
  const h = await open(t, home)
  const results = await Promise.all(Array.from({ length: 6 }, () => h.bridge.ensureMiniBoardRoom(spec)))
  const [{ room }] = results
  assert.equal(results.filter(result => result.status === 'created').length, 1)
  assert.ok(results.every(result => result.room.id === room.id))
  assert.deepEqual(h.created, [room.id])
  assert.equal(h.disk().rooms[room.id].notice, spec.notice)
  assert.equal(h.disk().miniBoardRooms['task:' + spec.taskId].groupId, room.id)
  await h.close()
  const next = await open(t, home)
  assert.deepEqual(await next.bridge.ensureMiniBoardRoom(spec), { status: 'existing', room })
  assert.deepEqual(next.created, [])
  assert.equal(Object.keys(next.disk().rooms).length, 1)
})

bridgeTest('invalid members, admin and notice fail before creating a Session', async t => {
  const h = await open(t)
  for (const change of [
    { memberIds: ['bot-a', 'bot-a'] }, { memberIds: ['bot-a', 'missing'] },
    { memberIds: ['bot-a', 'bot-private'] }, { adminId: 'bot-private' },
    { notice: 'x'.repeat(2001) }, { name: ' ' }, { taskId: 'invalid:key' },
  ]) {
    await assert.rejects(h.bridge.ensureMiniBoardRoom({ ...spec, ...change }), code('invalid'))
  }
  assert.deepEqual(h.created, [])
})

bridgeTest('changed room spec, wrong binding, and changed first message are rejected', async t => {
  const h = await open(t)
  const { room } = await h.bridge.ensureMiniBoardRoom(spec)
  await assert.rejects(h.bridge.ensureMiniBoardRoom({ ...spec, name: 'Other' }), code('conflict'))
  await assert.rejects(h.bridge.sendMiniBoardFirstMessage(inputFor('other-room')), code('conflict'))
  await assert.rejects(h.bridge.sendMiniBoardFirstMessage({ ...inputFor(room.id), requestId: 'other' }), code('invalid'))
  await h.bridge.sendMiniBoardFirstMessage(inputFor(room.id))
  await assert.rejects(h.bridge.sendMiniBoardFirstMessage(inputFor(room.id, 'changed')), code('conflict'))
  assert.equal(h.prompts.length, 1)
})

bridgeTest('failure before publication leaves no room or binding; retry creates once', async t => {
  const h = await open(t)
  const save = h.rt.save.bind(h.rt)
  h.rt.save = options => options?.requireDurable && options.stage
    ? save({ ...options, beforeCommit() { throw Object.assign(new Error('disk write fault'), { code: 'ENOSPC' }) } })
    : save(options)
  await assert.rejects(h.bridge.ensureMiniBoardRoom(spec), error => error.code === 'mini-board/unconfirmed'
    && error.cause?.code === 'ENOSPC')
  assert.deepEqual(h.disk().miniBoardRooms ?? {}, {})
  assert.deepEqual(h.disk().rooms ?? {}, {})
  assert.deepEqual(h.archived, h.created)
  h.rt.save = save
  assert.equal((await h.bridge.ensureMiniBoardRoom(spec)).status, 'created')
  assert.equal(Object.keys(h.disk().rooms).length, 1)
})

bridgeTest('published durability failure and later initialization failure recover the original room', async t => {
  const h = await open(t)
  const save = h.rt.save.bind(h.rt)
  h.rt.save = async options => {
    const result = await save(options)
    if (options?.requireDurable && options.stage) {
      throw Object.assign(new Error('injected post-publication failure'), { code: 'EDURABILITY', published: true })
    }
    return result
  }
  await assert.rejects(h.bridge.ensureMiniBoardRoom(spec), error => error.code === 'mini-board/unconfirmed'
    && error.cause?.published === true)
  const id = h.disk().miniBoardRooms['task:' + spec.taskId].groupId
  h.rt.save = save
  h.rt.selectRoomSession = async () => { throw new Error('Session initialization failed') }
  await assert.rejects(h.bridge.ensureMiniBoardRoom(spec), code('unconfirmed'))
  h.rt.selectRoomSession = async () => {}
  assert.equal((await h.bridge.ensureMiniBoardRoom(spec)).room.id, id)
  assert.deepEqual(h.created, [id])
  assert.deepEqual(h.archived, [])
})

bridgeTest('first message survives a lost response and replay after a Session part switch and host restart', async t => {
  const home = homeFor(t)
  const h = await open(t, home)
  const { room } = await h.bridge.ensureMiniBoardRoom(spec)
  const input = inputFor(room.id)
  h.promptMode = 'lost-response'
  await assert.rejects(h.bridge.sendMiniBoardFirstMessage(input), code('unconfirmed'))
  assert.equal(h.prompts.length, 1)
  h.rt.state.rooms[room.id].sessionId = 'new-room-part'
  await h.rt.save({ required: true })
  await h.close()
  const next = await open(t, home)
  assert.equal(next.rt.sessionOfRoom(next.rt.state.rooms[room.id]), 'new-room-part')
  assert.deepEqual(await next.bridge.sendMiniBoardFirstMessage(input), {
    status: 'confirmed', groupId: room.id, requestId: input.requestId, replayed: true,
  })
  assert.deepEqual(next.prompts, [])
  const records = next.rt.ledger.open('group-' + room.id).records
  const matches = records.filter(record => record.rpcId === input.requestId)
  assert.equal(matches.length, 1)
  assert.equal(matches[0].session, true)
  assert.equal(matches[0].eventSession, room.id)
  assert.equal(matches[0].messageId, 'first-inbox-id')
  assert.equal(next.rt.ledger.isPersisted('group-' + room.id, matches[0]), true)
})

bridgeTest('first message confirmation requires a durable record in the bound room', async t => {
  const h = await open(t)
  const { room } = await h.bridge.ensureMiniBoardRoom(spec)
  const input = inputFor(room.id)
  h.promptMode = 'no-ledger'
  const elsewhere = 'group-other'
  h.rt.ledger.append(elsewhere, { seq: 1, rpcId: input.requestId, text: input.text, time: Date.now() })
  await h.rt.ledger.flush(elsewhere)
  await assert.rejects(h.bridge.sendMiniBoardFirstMessage(input), code('unconfirmed'))
  assert.equal(h.prompts.length, 1)
})

bridgeTest('persisted cancellation by target sequence takes priority over a persisted handover', async t => {
  const h = await open(t)
  const { room } = await h.bridge.ensureMiniBoardRoom(spec)
  const input = inputFor(room.id)
  const confirmed = await h.bridge.sendMiniBoardFirstMessage(input)
  assert.equal(confirmed.replayed, false)
  const book = 'group-' + room.id
  h.rt.ledger.append(book, { event: 'dispatched', all: true, cancelled: true, targetSeq: 1 })
  await h.rt.ledger.flush(book)
  await assert.rejects(h.bridge.sendMiniBoardFirstMessage(input), code('cancelled'))
  assert.equal(h.prompts.length, 1)
})

for (const promptMode of ['unpersisted', 'inbox-only']) {
  bridgeTest(`first message remains unconfirmed for ${promptMode} evidence`, async t => {
    const h = await open(t)
    const { room } = await h.bridge.ensureMiniBoardRoom(spec)
    h.promptMode = promptMode
    try {
      await assert.rejects(h.bridge.sendMiniBoardFirstMessage(inputFor(room.id)), code('unconfirmed'))
    } finally {
      await h.pendingLedgerWrite
    }
    assert.equal(h.prompts.length, 1)
  })
}

for (const [identity, fields] of [
  ['messageId', () => ({ messageId: 'first-inbox-id' })],
  ['targetSeq', () => ({ targetSeq: 1 })],
  ['Session event', roomId => ({ eventSeq: 10, eventSession: roomId })],
]) {
  bridgeTest(`native first message cancellation matches by ${identity}`, async t => {
    const h = await open(t)
    const { room } = await h.bridge.ensureMiniBoardRoom(spec)
    const input = inputFor(room.id)
    h.promptMode = 'native'
    assert.equal((await h.bridge.sendMiniBoardFirstMessage(input)).replayed, false)
    const book = 'group-' + room.id
    h.rt.ledger.append(book, { seq: 2, who: 'User', text: 'unrelated', time: Date.now() })
    h.rt.ledger.append(book, { event: 'dispatched', all: true, cancelled: true, targetSeq: 10 })
    await h.rt.ledger.flush(book)
    assert.equal((await h.bridge.sendMiniBoardFirstMessage(input)).replayed, true,
      'ledger targetSeq must not match a numeric Session eventSeq')
    h.rt.ledger.append(book, { event: 'dispatched', all: true, cancelled: true, ...fields(room.id) })
    await h.rt.ledger.flush(book)
    await assert.rejects(h.bridge.sendMiniBoardFirstMessage(input), code('cancelled'))
    assert.equal(h.prompts.length, 1)
  })
}

bridgeTest('superseded native row cannot confirm the first message', async t => {
  const h = await open(t)
  const { room } = await h.bridge.ensureMiniBoardRoom(spec)
  const book = 'group-' + room.id
  const input = inputFor(room.id)
  h.promptMode = 'lost-response'
  await assert.rejects(h.bridge.sendMiniBoardFirstMessage(input), code('unconfirmed'))
  h.rt.ledger.append(book, { event: 'supersede', targetSeq: 1 })
  await h.rt.ledger.flush(book)
  h.promptMode = 'no-ledger'
  await assert.rejects(h.bridge.sendMiniBoardFirstMessage(input), code('unconfirmed'))
})

bridgeTest('read-only second host and a lost write lease cannot create or send', async t => {
  const home = homeFor(t)
  const h = await open(t, home)
  const { room } = await h.bridge.ensureMiniBoardRoom(spec)
  await promisify(execFile)(process.execPath, [fileURLToPath(import.meta.url), '--read-only-probe', home], { timeout: 10000 })
  const save = h.rt.save.bind(h.rt)
  let late = false
  const assertLease = h.rt.assertTeamWriteLease.bind(h.rt)
  h.rt.assertTeamWriteLease = (...args) => {
    if (late) throw Object.assign(new Error('fenced lease'), { code: 'ELOCKLOST' })
    return assertLease(...args)
  }
  h.rt.save = async options => {
    const result = await save(options)
    if (options?.requireDurable) late = true
    return result
  }
  await assert.rejects(h.bridge.sendMiniBoardFirstMessage(inputFor(room.id)), error => error.code === 'mini-board/unavailable'
    && error.cause?.code === 'ELOCKLOST')
  assert.deepEqual(h.prompts, [])
})

bridgeTest('existing t_ecebf9be room methods work and deletion retains the task binding', async t => {
  const h = await open(t)
  // No turns, queued members, or work are present in this isolated host.
  h.rt.isRoomMemberActive = () => false
  const { room } = await h.bridge.ensureMiniBoardRoom(spec)
  assert.equal((await h.bridge.getRoomState(room.id)).status, 'present')
  assert.equal((await h.bridge.moveRoomToSection(room.id, 'done')).status, 'moved')
  assert.equal((await h.bridge.getRoomState(room.id)).room.sectionName, 'done')
  assert.equal((await h.bridge.deleteRoomIfIdle(room.id)).status, 'deleted')
  assert.equal((await h.bridge.getRoomState(room.id)).status, 'missing')
  assert.equal(h.disk().miniBoardRooms['task:' + spec.taskId].groupId, room.id)
  await assert.rejects(h.bridge.ensureMiniBoardRoom(spec), code('room-gone'))
  await assert.rejects(h.bridge.sendMiniBoardFirstMessage(inputFor(room.id)), code('room-gone'))
})


if (readOnlyProbeHome !== undefined) {
  const h = await startHost(readOnlyProbeHome)
  try {
    const { groupId } = h.disk().miniBoardRooms['task:' + spec.taskId]
    assert.notEqual(h.rt.readOnly(), undefined)
    await assert.rejects(h.bridge.ensureMiniBoardRoom({ ...spec, taskId: 't_another', name: 'Another' }), code('unavailable'))
    await assert.rejects(h.bridge.sendMiniBoardFirstMessage(inputFor(groupId)), code('unavailable'))
    assert.deepEqual(h.created, [])
    assert.deepEqual(h.prompts, [])
  } finally {
    await h.close()
  }
}
