#!/bin/sh
# Move idle DSH session directories out of the live listing root.
#
# DSH's session list enumerates every project directory under the sessions root
# and reads each session's log header, so an ever-growing corpus slows every
# list request. Sessions that no client will reopen can be relocated to an
# archive root instead of deleted: the list stops seeing them, and moving them
# back restores them.
#
# Usage:
#   sh scripts/archive-sessions.sh --older-than 5 --dry-run
#   sh scripts/archive-sessions.sh --older-than 5 --apply
#
# Only the bot workspace is archived by default: those are machine-generated
# rooms and subagent runs nobody reopens. Project directories you drive yourself
# (a repo you chat from) hold sessions you do reopen, so they stay live unless
# you name them explicitly with --project.
#
# Environment:
#   DSH_SESSIONS_ROOT   live sessions root (default ~/.dsh/sessions)
#   DSH_ARCHIVE_ROOT    archive destination (default ~/.dsh/session-archive)
#   DSH_ARCHIVE_LOG     log file (default ~/.dsh/logs/archive-sessions.log)
#   DSH_ARCHIVE_PROJECTS  comma-separated project directory names to consider
#                         (default --Users-mavis-.dsh-bot-workspace--)
set -eu

DAYS=5
MODE=dry-run
PROJECTS=${DSH_ARCHIVE_PROJECTS:-}
while [ $# -gt 0 ]; do
  case "$1" in
    --older-than) DAYS=$2; shift 2 ;;
    --older-than=*) DAYS=${1#*=}; shift ;;
    --apply) MODE=apply; shift ;;
    --dry-run) MODE=dry-run; shift ;;
    --project) PROJECTS="${PROJECTS:+$PROJECTS,}$2"; shift 2 ;;
    --project=*) PROJECTS="${PROJECTS:+$PROJECTS,}${1#*=}"; shift ;;
    -h|--help) sed -n '2,26p' "$0"; exit 0 ;;
    *) echo "archive-sessions: unknown argument $1" >&2; exit 2 ;;
  esac
done
# Default target: the bot workspace only (see Usage above).
[ -n "$PROJECTS" ] || PROJECTS='--Users-mavis-.dsh-bot-workspace--'

case "$DAYS" in
  ''|*[!0-9]*) echo "archive-sessions: --older-than needs a whole number of days" >&2; exit 2 ;;
esac

SESSIONS_ROOT=${DSH_SESSIONS_ROOT:-$HOME/.dsh/sessions}
ARCHIVE_ROOT=${DSH_ARCHIVE_ROOT:-$HOME/.dsh/session-archive}
LOG=${DSH_ARCHIVE_LOG:-$HOME/.dsh/logs/archive-sessions.log}

mkdir -p "$HOME/.dsh/logs"
say() {
  printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" | tee -a "$LOG"
}

if [ ! -d "$SESSIONS_ROOT" ]; then
  say "archive-sessions: no sessions root at $SESSIONS_ROOT, nothing to do"
  exit 0
fi

# The stamp names the cutoff; a session whose log file is older is idle.
STAMP=$(date -v-"$DAYS"d '+%Y-%m-%d %H:%M:%S' 2>/dev/null || date -d "$DAYS days ago" '+%Y-%m-%d %H:%M:%S')
MONTH=$(date '+%Y-%m')

moved=0
bytes=0
say "archive-sessions: mode=$MODE older-than=${DAYS}d cutoff=\"$STAMP\" root=$SESSIONS_ROOT"

# Bot rooms, roster entries, and scheduled tasks name session ids. Moving one of
# those would leave a dangling reference the UI can only report as a failed
# history load, so referenced ids stay live regardless of age.
REFERENCED=$(mktemp -t dsh-archive-refs)
trap 'rm -f "$REFERENCED"' EXIT
for source in "$HOME/.dsh/bot/state.json" "$HOME/.dsh/storages/schedule.json"; do
  [ -f "$source" ] || continue
  grep -o 'session-[0-9a-f][0-9a-f-]*' "$source" >> "$REFERENCED" 2>/dev/null || true
done
sort -u -o "$REFERENCED" "$REFERENCED" 2>/dev/null || true

is_referenced() {
  [ -s "$REFERENCED" ] || return 1
  grep -qx "$1" "$REFERENCED"
}

# Project directories are the immediate children; session directories sit under
# them and hold the generation log whose mtime is the last write.
for project in "$SESSIONS_ROOT"/*/; do
  [ -d "$project" ] || continue
  name=$(basename "$project")
  case "$name" in .*) continue ;; esac
  # Allowlisted project directories only; your own chats never move uninvited.
  case ",$PROJECTS," in
    *",$name,"*) ;;
    *) continue ;;
  esac
  for dir in "$project"*/; do
    [ -d "$dir" ] || continue
    case "$(basename "$dir")" in session-*) ;; *) continue ;; esac
    # Newest artifact decides idleness; a session with no log is left alone.
    newest=''
    for artifact in "$dir"*.jsonl "$dir"*.jsonl.zstd; do
      [ -e "$artifact" ] || continue
      if [ -z "$newest" ] || [ "$artifact" -nt "$newest" ]; then newest=$artifact; fi
    done
    [ -n "$newest" ] || continue
    if [ -n "$(find "$newest" -prune -newermt "$STAMP" -print 2>/dev/null)" ]; then
      continue
    fi
    if is_referenced "$(basename "$dir")"; then
      say "skip $(basename "$dir"): still referenced by a bot or scheduled task"
      continue
    fi
    size=$(du -sk "$dir" 2>/dev/null | awk '{print $1}')
    size=${size:-0}
    dest="$ARCHIVE_ROOT/$MONTH/$name"
    if [ "$MODE" = apply ]; then
      mkdir -p "$dest"
      mv "$dir" "$dest/"
      say "archived $(basename "$dir") from $name (${size}KB) -> $dest"
    else
      say "would archive $(basename "$dir") from $name (${size}KB)"
    fi
    moved=$((moved + 1))
    bytes=$((bytes + size))
  done
done

say "archive-sessions: $MODE done, sessions=$moved, reclaimed=$((bytes / 1024))MB"