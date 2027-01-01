#!/usr/bin/env bash
# Runs a command inside one of a fixed number of shared lock slots on the CI host (GATE_LOCK_DIR sets the lock directory) and restores the caller's umask for the command.
set -euo pipefail

LOCK_DIR="${GATE_LOCK_DIR:-/srv/trackxai-gate-locks}"
DEFAULT_SLOTS=3

if [ "$#" -eq 0 ]; then
  echo "gate-slot: usage: gate-slot.sh <command> [args...]" >&2
  exit 2
fi
if [ -L "$LOCK_DIR" ]; then
  echo "gate-slot: lock directory $LOCK_DIR must not be a symlink" >&2
  exit 2
fi
if [ ! -d "$LOCK_DIR" ]; then
  echo "gate-slot: lock directory $LOCK_DIR does not exist; create it on the CI host" >&2
  exit 2
fi
if [ ! -w "$LOCK_DIR" ]; then
  echo "gate-slot: $(id -un) cannot write $LOCK_DIR; it must be writable by all CI container UIDs" >&2
  exit 2
fi

SLOTS="$DEFAULT_SLOTS"
if [ -L "$LOCK_DIR/slots" ]; then
  echo "gate-slot: $LOCK_DIR/slots must not be a symlink" >&2
  exit 2
fi
if [ -r "$LOCK_DIR/slots" ]; then
  SLOTS="$(tr -dc '0-9' < "$LOCK_DIR/slots")"
fi
if ! [ "${SLOTS:-0}" -ge 1 ] 2>/dev/null; then
  echo "gate-slot: $LOCK_DIR/slots must hold a positive integer" >&2
  exit 2
fi

CALLER_UMASK="$(umask)"
umask 000

SLOT=""
WAITED=0
while [ -z "$SLOT" ]; do
  for i in $(seq 1 "$SLOTS"); do
    lock_file="$LOCK_DIR/slot-$i.lock"
    if [ -L "$lock_file" ]; then
      echo "gate-slot: lock file $lock_file must not be a symlink" >&2
      exit 2
    fi
    exec 9>>"$lock_file"
    if flock -n 9; then
      SLOT="$i"
      break
    fi
    exec 9>&-
  done
  if [ -z "$SLOT" ]; then
    [ "$WAITED" -eq 1 ] || echo "==> gate-slot: all $SLOTS slots busy, waiting"
    WAITED=1
    sleep 2
  fi
done
echo "==> gate slot $SLOT of $SLOTS ($LOCK_DIR)"

export GATE_TIMING_LOCK="$LOCK_DIR/perf.lock"
# SECURITY: umask 000 is only for the shared lock files; the command gets the caller's umask so its files are not world-writable.
umask "$CALLER_UMASK"

"$@" 9>&-
