#!/bin/sh
# 启动 DSH web 的入口包装：自动加载本地「广播收件箱」(broadcast inbox) 环境变量。
#
# 背景：ds-bot 的收件箱只有在 DSH_BROADCAST_ENABLED=1 等 6 个变量齐备时才会安装模块，
# 否则 install() 直接 early-return —— 不报错、端口 18328 不监听、前端面板静默消失。
# 这些变量放在 ~/.config/dsh-broadcast/host.env（0700/0600，含双凭据 SHA-256）。
# 以前只有 check_dsh_web.sh 会 source 它，裸 `pnpm run start:web` 重启就会丢面板。
#
# 行为：
# - 文件存在 → set -a 导出后启动；变量缺失/损坏不影响启动（宿主自身会打 warn）。
# - 文件不存在 → 原样启动，等同于旧行为。
# - 显式设置 DSH_BROADCAST_ENV_FILE 可覆盖路径；设置为空串可禁用本加载逻辑。
set -e

HOST_ENV="${DSH_BROADCAST_ENV_FILE-$HOME/.config/dsh-broadcast/host.env}"

if [ -n "$HOST_ENV" ] && [ -f "$HOST_ENV" ]; then
  set -a
  # shellcheck disable=SC1090
  . "$HOST_ENV"
  set +a
fi

exec node \
  --heapsnapshot-near-heap-limit=1 \
  --report-on-fatalerror \
  --import tsx/esm \
  apps/cli/src/bin.ts web "$@"