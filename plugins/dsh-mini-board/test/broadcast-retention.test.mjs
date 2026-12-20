import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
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
  return { dir, store: openBroadcastStore(dir) }
}

// 直连 SQLite 断言行存在性，不依赖 history() 对空正文行的过滤，
// 以证明到期归档是被物理删除（整行不存在），而非清空正文留空壳。
function rowCount(dir, id) {
  const db = new DatabaseSync(path.join(dir, 'broadcasts.sqlite'))
  const n = db.prepare('SELECT COUNT(*) n FROM broadcasts WHERE id = ?').get(id).n
  db.close()
  return n
}

retentionTest('parseArchiveDays：仅十进制正整数透传，其余非法值回退 7 天', () => {
  assert.equal(parseArchiveDays(undefined), 7)
  assert.equal(parseArchiveDays(null), 7)
  assert.equal(parseArchiveDays(true), 7)
  assert.equal(parseArchiveDays(false), 7)
  assert.equal(parseArchiveDays([14]), 7)
  assert.equal(parseArchiveDays({}), 7)
  assert.equal(parseArchiveDays('14'), 14)
  assert.equal(parseArchiveDays(' 7 '), 7)
  assert.equal(parseArchiveDays(14), 14)
  assert.equal(parseArchiveDays(0), 7)
  assert.equal(parseArchiveDays(-3), 7)
  assert.equal(parseArchiveDays(3.5), 7)
  assert.equal(parseArchiveDays('abc'), 7)
  assert.equal(parseArchiveDays(1e308), 7)
  assert.equal(parseArchiveDays('1e3'), 7)
  assert.equal(parseArchiveDays(Number.MAX_SAFE_INTEGER), 7)
})

retentionTest('默认 7 天：边界内归档与未归档条目整行保留，到期归档整行物理删除', async t => {
  const { dir, store } = makeStore(t)
  const now = Date.now()
  const a = store.receive('homworkV2', body('eA'), now).id        // 刚归档 -> 保留
  const b = store.receive('homworkV2', body('eB'), now).id        // 归档 8 天 -> 删
  const c = store.receive('homworkV2', body('eC'), now).id        // 未归档未读 -> 保留
  const d = store.receive('homworkV2Us', body('eD'), now).id       // 归档 7 天零 1ms -> 删
  const g = store.receive('homworkV2Us', body('eG'), now).id       // 恰好 7 天(=阈值) -> 删
  const h = store.receive('homworkV2Us', body('eH'), now).id       // 阈值内 1ms -> 保留
  const f = store.receive('homworkV2', body('eF'), now).id         // 未归档已读 -> 保留

  store.archive(a, now)
  store.archive(b, now - 8 * DAY)
  store.archive(d, now - 7 * DAY - 1)
  store.archive(g, now - 7 * DAY)
  store.archive(h, now - 7 * DAY + 1)
  store.read(f, now)
  // c 保持未归档

  store.cleanup(now)
  store.close()

  assert.equal(rowCount(dir, a), 1, '刚归档行应保留')
  assert.equal(rowCount(dir, b), 0, '归档 8 天行应物理删除')
  assert.equal(rowCount(dir, d), 0, '归档 7 天零 1 毫秒行应物理删除')
  assert.equal(rowCount(dir, g), 0, '恰好到期(=阈值)归档行应物理删除')
  assert.equal(rowCount(dir, h), 1, '阈值内 1 毫秒归档行应保留')
  assert.equal(rowCount(dir, c), 1, '未归档未读行应保留')
  assert.equal(rowCount(dir, f), 1, '未归档已读行应保留')
})

retentionTest('自定义保留天数：14 天内归档保留，超出 14 天归档物理删除', async t => {
  const { dir, store } = makeStore(t)
  const now = Date.now()
  const keep = store.receive('homworkV2', body('eE'), now).id
  const drop = store.receive('homworkV2', body('eX'), now).id
  store.archive(keep, now - 8 * DAY)
  store.archive(drop, now - 15 * DAY)

  store.cleanup(now, 14)
  store.close()

  assert.equal(rowCount(dir, keep), 1, '14 天保留期内 8 天归档应保留')
  assert.equal(rowCount(dir, drop), 0, '超出 14 天归档应物理删除')
})
