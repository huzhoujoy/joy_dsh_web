/**
 * 本地调试旁路（local debug bypass）。
 *
 * 仅在以下三个条件**同时**满足时才放行，任一不满足即 fail-closed 不放行：
 *
 *   1. 显式环境变量开关打开：`DSH_AUTH_BYPASS=1`（true/on/yes 亦可）；
 *   2. 当前运行在隔离 profile：`DSH_HOME` 解析规范化后不等于默认 `~/.dsh`；
 *   3. WebServer 监听在回环地址（127/8、`::1`、IPv4-mapped 回环或 `localhost`）。
 *
 * 三条件在插件**启动期**一次性核验（绑定地址属于配置，逐请求无法被代理改写），
 * 逐请求复用这个结论。刻意**不**依据工作目录、cwd、`/tmp` 路径或任何其它路径特征
 * 自动免除鉴权；也**不**在本模块内改动 connection 层 peer 判定。放行只发生在插件自身
 * 闸门与认证策略判定内，供 webui-auth 复用现有 owner peer 流程。
 */

import { resolve as resolvePath, join as joinPath } from 'node:path'
import { homedir } from 'node:os'
import { realpathSync } from 'node:fs'
import { isIP } from 'node:net'

const BYPASS_ENV = 'DSH_AUTH_BYPASS'
const ON_VALUES = new Set(['1', 'true', 'on', 'yes'])
const DSH_HOME_DIR_NAME = '.dsh'

/** 展开宿主支持的 `~` / `~/` / `~\` 前缀到指定家目录（对齐宿主 home-paths 规则）。 */
function expandHomePath(p, home) {
  if (p === '~') return home
  if (p.startsWith('~/') || p.startsWith('~\\')) return joinPath(home, p.slice(2))
  return p
}

function defaultHomeDir(env) {
  const home = env.HOME || env.USERPROFILE || homedir()
  return resolvePath(expandHomePath(joinPath(home, DSH_HOME_DIR_NAME), home))
}

/**
 * 取路径真实路径（解符号链接 / 别名）；路径不存在或不可达返回 null，
 * 调用方按 fail-closed 不放行。
 */
function realPath(p) {
  try { return realpathSync(p) } catch { return null }
}

/** 显式开关是否打开。 */
export function switchOn(env) {
  const value = env[BYPASS_ENV]
  return typeof value === 'string' && ON_VALUES.has(value.trim().toLowerCase())
}

/**
 * 是否运行在隔离 profile。两侧路径先展开 `~`、规范化为绝对路径，再按
 * **真实路径**（解符号链接 / 目录别名）比较：指向同一 inode 即视为默认目录，
 * 不得仅凭拼写不同判为隔离；任一側不可解析（缺失 / 不可达）fail-closed 不放行。
 */
export function isolatedHome(env) {
  const raw = env.DSH_HOME
  if (typeof raw !== 'string' || raw.trim() === '') return false
  const home = env.HOME || env.USERPROFILE || homedir()
  const configured = resolvePath(expandHomePath(raw.trim(), home))
  const fallback = defaultHomeDir(env)
  const configuredReal = realPath(configured)
  const fallbackReal = realPath(fallback)
  if (configuredReal == null || fallbackReal == null) return false
  return configuredReal !== fallbackReal
}

/** 四段 IPv4 是否合法且属于 127/8 回环。 */
function ipv4Loopback(addr) {
  const parts = addr.split('.')
  if (parts.length !== 4) return false
  return parts[0] === '127' && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255)
}

/**
 * 绑定地址是否为回环 authority。严格区分 IP 字面量与主机名：
 * 认 127/8、`::1`、IPv4-mapped 回环，以及主机名 `localhost`；
 * 通配地址（0.0.0.0/::）、局域网/公网地址、伪装成 IP 的域名、非法段一律判 false。
 */
export function isLoopbackBindHost(host) {
  if (typeof host !== 'string' || host.trim() === '') return false
  const h = host.trim().toLowerCase()
  if (h === 'localhost') return true
  const kind = isIP(h)
  if (kind === 4) return h.split('.')[0] === '127'
  if (kind === 6) {
    if (h === '::1') return true
    const mapped = h.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
    if (mapped) return ipv4Loopback(mapped[1])
    return false
  }
  return false
}

/**
 * 联合条件是否全部满足。启动期调用一次，结果由插件逐请求复用。
 *
 * @param {object} input
 * @param {NodeJS.ProcessEnv} [input.env] - 环境变量；默认取 process.env
 * @param {string|undefined} [input.host] - WebServer 绑定地址（webServer.host）
 * @returns {boolean}
 */
export function evaluateBypass({ env, host } = {}) {
  const vars = env || process.env
  return switchOn(vars) && isolatedHome(vars) && isLoopbackBindHost(host)
}

export { BYPASS_ENV }
