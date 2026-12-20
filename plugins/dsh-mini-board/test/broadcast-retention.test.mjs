import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

// 归档保留期回归：依赖隔离打完补丁的 ds-bot 树（DSBOT_PKG），未设置时跳过，
// 与 host-bridge-crazy.test.mjs 同一隔离约定；不打真实 ~/.dsh 存储。
const pkg = process.env.DSBOT_PKG
const DAY = 86_400_000

const mod = pkg ? await import(pathToFileURL(path.join(pkg, 'src/host', 'broadcast-inbox.js'))) : null
const { openBroadcastStore, parseArchiveDays } = mod ?? {}

const retentionTest = (name, run) => {
  test(name, { skip: pkg ? false : 'requires isolated patched DSBOT_PKG' }, run)
}

function body(eventId) {
  return { event_id: eventId, title: '标题 ' + eventId, markdown: '正文 ' + eventId, occurred_at: '2026-12-20T01:00:00Z' }
}

function makeStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mini-bcast-retention-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return openBroadcastStore(dir)
}

retentionTest('parseArchiveDays：正整数透传，非法/缺失回退 7 天', () => {
  assert.equal(parseArchiveDays(undefined), 7)
  assert.equal(parseArchiveDays('14'), 14)
  assert.equal(parseArchiveDays('7'), 7)
  assert.equal(parseArchiveDays(0), 7)
  assert.equal(parseArchiveDays(-3), 7)
  assert.equal(parseArchiveDays(3.5), 7)
  assert.equal(parseArchiveDays('abc'), 7)
})

retentionTest('默认 7 天：刚归档保留，超 7 天物理删除，未归档保留', async t => {
  const store = makeStore(t)
  const now = Date.now()
  const a = store.receive('homworkV2', body('eA'), now).id
  const b = store.receive('homworkV2', body('eB'), now).id
  const c = store.receive('homworkV2', body('eC'), now).id
  const d = store.receive('homworkV2Us', body('eD'), now).id

  store.archive(a, now)
  store.archive(b, now - 8 * DAY)
  store.archive(d, now - 7 * DAY - 1)
  // c 保持未归档

  store.cleanup(now)

  const archived = store.history(true).rows.map(r => r.id)
  const active = store.history(false).rows.map(r => r.id)
  assert.ok(archived.includes(a), '刚归档条目应保留')
  assert.ok(!archived.includes(b), '归档 8 天应已物理删除')
  assert.ok(!archived.includes(d), '归档 7 天零 1 毫秒应已物理删除')
  assert.deepEqual(active, [c], '未归档条目应保留且仅一条')
  store.close()
})

retentionTest('自定义保留天数：14 天时 8 天归档条目仍保留', async t => {
  const store = makeStore(t)
  const now = Date.now()
  const e = store.receive('homworkV2', body('eE'), now).id
  store.archive(e, now - 8 * DAY)

  store.cleanup(now, 14)

  const archived = store.history(true).rows.map(r => r.id)
  assert.ok(archived.includes(e), '14 天保留期内 8 天归档应保留')
  store.close()
})
