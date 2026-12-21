#!/bin/sh
# restart-web.sh — DSH web 统一启停 / 重启封装。
#
# 职责边界：广播 env 加载、auth bundle 守卫、启动参数透传都在
# scripts/start-web.sh；本脚本只负责进程定位、优雅停止 + 超时兜底强杀、
# 端口占用诊断、健康检查、PID 文件与日志管理，兼容冷启动 / 正常重启 /
# 残留孤儿清理 / 端口被占等场景。
#
# 用法：
#   restart-web.sh [start|stop|restart|status] [--force] [--port N] [-- 额外参数]
#   默认动作 restart；默认端口 8328。--port / DSH_WEB_PORT 仅用于定位进程与
#   健康检查；实际监听端口沿用 start-web.sh / 宿主配置，不随此参数改端口。
#
# 示例：
#   restart-web.sh              # 重启（先优雅停旧实例，再拉起并健康检查）
#   restart-web.sh status       # 查看运行状态
#   restart-web.sh stop         # 停止
#   restart-web.sh start        # 仅在未运行时拉起，不重启
#   restart-web.sh --force      # 端口被非本仓库进程占用时也接管
set -u

export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:${PATH:-}"

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$SCRIPT_DIR/.." && pwd -P)

PORT="${DSH_WEB_PORT:-8328}"
ACTION="restart"
FORCE=0
EXTRA_ARGS=""

# ---------- 参数解析 ----------
while [ $# -gt 0 ]; do
  case "$1" in
    start|stop|restart|status) ACTION="$1" ;;
    --force) FORCE=1 ;;
    --port)
      if [ $# -lt 2 ] || [ -z "$2" ]; then
        echo "--port 缺少端口号" >&2
        exit 2
      fi
      PORT="$2"; shift ;;
    --port=*) PORT="${1#--port=}" ;;
    --) shift; EXTRA_ARGS="$*"; break ;;
    -h|--help)
      sed -n '2,16p' "$0"; exit 0 ;;
    *) echo "未知参数: $1" >&2; exit 2 ;;
  esac
  shift
done

case "$PORT" in
  ''|*[!0-9]*)
    echo "非法端口号: ${PORT}" >&2
    exit 2
    ;;
esac

DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
RUN_DIR="$DSH_HOME/run"
LOG_DIR="$DSH_HOME/logs"
PID_FILE="$RUN_DIR/web.pid"
STOP_TIMEOUT=10    # SIGTERM 后等待退出秒数，超时 SIGKILL
HEALTH_TIMEOUT=30  # 拉起后健康检查最长秒数

# web 主进程命令行特征（子代理 control.ts / MCP 子进程不含此串，不会被误杀）。
WEB_CMD_PAT='apps/cli/src/bin.ts web'

log() { printf '[restart-web] %s\n' "$*"; }

# 进程 cwd 是否位于本仓库根目录（或其子目录）下；按路径边界比较防止前缀碰撞。
pid_in_root() {
  pid="$1"
  cwd=$(lsof -nP -a -p "$pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -1)
  [ -n "$cwd" ] || return 1
  cwd_real=$(cd "$cwd" 2>/dev/null && pwd -P) || return 1
  case "$cwd_real" in
    "$ROOT"|"$ROOT"/*) return 0 ;;
    *) return 1 ;;
  esac
}

# 命令行是否属于本仓库 web 主进程（-ww 禁止 ps 截断，避免长命令误判）。
# 仅认可 node 直接跑本仓 bin.ts web；排除 sh/bash 包装与他仓实例（防止跨仓误杀）。
is_web_pid() {
  pid="$1"
  [ -n "$pid" ] || return 1
  cmd=$(ps -ww -o command= -p "$pid" 2>/dev/null) || return 1
  case "$cmd" in
    *sh*start-web.sh*|*bash*start-web.sh*) return 1 ;;
    *"$ROOT/$WEB_CMD_PAT"*) return 0 ;;
    *"/$WEB_CMD_PAT"*) return 1 ;;
    *"$WEB_CMD_PAT"*) pid_in_root "$pid" ;;
    *) return 1 ;;
  esac
}

# 端口监听者 PID（取第一个）。
port_listener() {
  lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t 2>/dev/null | head -1
}

# 收集所有可能的 web 候选：PID 文件 + pgrep 匹配 + 端口监听者（不去重由调用方处理）。
collect_pids() {
  pids=""
  if [ -f "$PID_FILE" ]; then
    pf=$(cat "$PID_FILE" 2>/dev/null)
    [ -n "$pf" ] && pids="$pf"
  fi
  for p in $(pgrep -f "$WEB_CMD_PAT" 2>/dev/null); do
    case " $pids " in *" $p "*) : ;; *) pids="$pids $p" ;; esac
  done
  for p in $(lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t 2>/dev/null); do
    case " $pids " in *" $p "*) : ;; *) pids="$pids $p" ;; esac
  done
  echo "$pids"
}

http_code() {
  curl -s -o /dev/null -w '%{http_code}' --max-time 2 "http://127.0.0.1:$PORT/" 2>/dev/null
}

stop_web() {
  pids=""
  for p in $(collect_pids); do
    if is_web_pid "$p"; then pids="$pids $p"; fi
  done

  if [ -z "$pids" ]; then
    log "无运行中的 web 实例（端口 ${PORT} 空闲）"
    rm -f "$PID_FILE"
    return 0
  fi

  log "停止 web 实例 PID:$(echo $pids)"
  for p in $pids; do kill "$p" 2>/dev/null || true; done

  # 优雅等待退出
  waited=0
  while [ "$waited" -lt "$STOP_TIMEOUT" ]; do
    alive=0
    for p in $pids; do kill -0 "$p" 2>/dev/null && alive=1; done
    [ "$alive" -eq 0 ] && break
    sleep 1; waited=$((waited + 1))
  done

  # 超时兜底强杀
  for p in $pids; do
    if kill -0 "$p" 2>/dev/null; then
      log "PID $p 未在 ${STOP_TIMEOUT}s 内退出，强制 SIGKILL"
      kill -9 "$p" 2>/dev/null || true
    fi
  done

  # 兜底：端口仍被残留 web 进程占用则清掉
  sleep 1
  for p in $(lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t 2>/dev/null); do
    if is_web_pid "$p"; then
      log "清理残留监听 PID $p"
      kill -9 "$p" 2>/dev/null || true
    fi
  done

  rm -f "$PID_FILE"
  log "已停止"
}

start_web() {
  listener=$(port_listener)
  if [ -n "$listener" ]; then
    if is_web_pid "$listener"; then
      log "web 已在运行（PID ${listener}），无需重复拉起"
      echo "$listener" > "$PID_FILE"
      return 0
    fi
    if [ "$FORCE" -ne 1 ]; then
      log "端口 ${PORT} 被非本仓库进程 PID ${listener} 占用，拒绝拉起（--force 可接管）" >&2
      ps -ww -o command= -p "$listener" >&2 2>/dev/null
      return 1
    fi
    log "--force：接管并终止占用端口的 PID $listener"
    kill -9 "$listener" 2>/dev/null || true
    sleep 1
  fi

  mkdir -p "$RUN_DIR" "$LOG_DIR"
  logfile="$LOG_DIR/web-$(date +%Y%m%d-%H%M%S).log"
  log "启动 web（端口 ${PORT}，日志 ${logfile}）"

  cd "$ROOT" || { log "无法进入仓库根目录 ${ROOT}" >&2; return 1; }
  # shellcheck disable=SC2086
  nohup sh "$SCRIPT_DIR/start-web.sh" -- --no-open $EXTRA_ARGS >> "$logfile" 2>&1 &

  # 健康轮询：端口监听且返回非 5xx 有效 HTTP 响应才视为就绪（000/空串/5xx 继续等待）。
  waited=0
  last_code=""
  while [ "$waited" -lt "$HEALTH_TIMEOUT" ]; do
    sleep 1; waited=$((waited + 1))
    listener=$(port_listener)
    [ -z "$listener" ] && continue
    code=$(http_code)
    last_code="$code"
    case "$code" in
      000|"") continue ;;
      5[0-9][0-9]) continue ;;
      *)
        echo "$listener" > "$PID_FILE"
        log "就绪：PID ${listener}，HTTP ${code}（日志 ${logfile}）"
        return 0
        ;;
    esac
  done

  if [ -n "$last_code" ]; then
    log "健康检查 ${HEALTH_TIMEOUT}s 超时（最后 HTTP ${last_code}），详见 ${logfile}" >&2
  else
    log "健康检查 ${HEALTH_TIMEOUT}s 超时，详见 ${logfile}" >&2
  fi
  return 1
}

status_web() {
  listener=$(port_listener)
  pids=""
  for p in $(collect_pids); do is_web_pid "$p" && pids="$pids $p"; done

  if [ -n "$listener" ]; then
    code=$(http_code)
    echo "端口 ${PORT}: 监听中 PID ${listener}，HTTP ${code}"
  else
    echo "端口 ${PORT}: 空闲"
  fi
  [ -n "$pids" ] && echo "web 进程:${pids}"
  [ -f "$PID_FILE" ] && echo "PID 文件: ${PID_FILE} -> $(cat "$PID_FILE" 2>/dev/null)"

  if [ -n "$listener" ]; then
    echo "状态: running"
    return 0
  fi
  echo "状态: stopped"
  return 1
}

case "$ACTION" in
  start) start_web ;;
  stop) stop_web ;;
  restart) stop_web; start_web ;;
  status) status_web ;;
esac
