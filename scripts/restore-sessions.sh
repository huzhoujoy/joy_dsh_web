#!/bin/sh
# Move archived session directories back into the live listing root.
#
# The inverse of scripts/archive-sessions.sh: a session directory keeps its
# identity (and its log) while parked, so restoring returns it to the list with
# history intact.
#
# Usage:
#   sh scripts/restore-sessions.sh --dry-run
#   sh scripts/restore-sessions.sh --apply
#   sh scripts/restore-sessions.sh --apply --project=--Users-mavis-.dsh-bot-workspace--
#
# Environment:
#   DSH_SESSIONS_ROOT   live sessions root (default ~/.dsh/sessions)
#   DSH_ARCHIVE_ROOT    archive root (default ~/.dsh/session-archive)
#   DSH_ARCHIVE_LOG     log file (default ~/.dsh/logs/archive-sessions.log)
set -eu

MODE=dry-run
ONLY=''
while [ $# -gt 0 ]; do
  case "$1" in
    --apply) MODE=apply; shift ;;
    --dry-run) MODE=dry-run; shift ;;
    --project) ONLY=$2; shift 2 ;;
    --project=*) ONLY=${1#*=}; shift ;;
    -h|--help) sed -n '2,16p' "$0"; exit 0 ;;
    *) echo "restore-sessions: unknown argument $1" >&2; exit 2 ;;
  esac
done

SESSIONS_ROOT=${DSH_SESSIONS_ROOT:-$HOME/.dsh/sessions}
ARCHIVE_ROOT=${DSH_ARCHIVE_ROOT:-$HOME/.dsh/session-archive}
LOG=${DSH_ARCHIVE_LOG:-$HOME/.dsh/logs/archive-sessions.log}

say() {
  printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" | tee -a "$LOG"
}

[ -d "$ARCHIVE_ROOT" ] || { say "restore-sessions: no archive at $ARCHIVE_ROOT"; exit 0; }

moved=0
say "restore-sessions: mode=$MODE archive=$ARCHIVE_ROOT"
# Archive layout: <year-month>/<project directory name>/session-*
for bucket in "$ARCHIVE_ROOT"/*/; do
  [ -d "$bucket" ] || continue
  for project in "$bucket"*/; do
    [ -d "$project" ] || continue
    name=$(basename "$project")
    if [ -n "$ONLY" ] && [ "$name" != "$ONLY" ]; then continue; fi
    dest="$SESSIONS_ROOT/$name"
    for dir in "$project"session-*/; do
      [ -d "$dir" ] || continue
      id=$(basename "$dir")
      if [ -e "$dest/$id" ]; then
        say "skip $id: already live in $name"
        continue
      fi
      if [ "$MODE" = apply ]; then
        mkdir -p "$dest"
        mv "$dir" "$dest/"
        say "restored $id -> $name"
      else
        say "would restore $id -> $name"
      fi
      moved=$((moved + 1))
    done
    if [ "$MODE" = apply ]; then
      rmdir "$project" 2>/dev/null || true
    fi
  done
  if [ "$MODE" = apply ]; then
    rmdir "$bucket" 2>/dev/null || true
  fi
done
say "restore-sessions: $MODE done, sessions=$moved"