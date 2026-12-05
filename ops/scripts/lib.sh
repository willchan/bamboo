#!/usr/bin/env bash
# Shared helpers for ops/scripts (PandaBase's scripts/ops/lib.sh pattern). Source it; don't run it.
# Everything runs as the account that owns the worker: on the Mac mini, openclaw-agent, from its
# own Bamboo checkout. Overridable for tests and dry runs:
#   DRY_RUN=1           print the commands that change something instead of running them
#   BAMBOO_CONFIG_DIR   default ~/.config/bamboo (worker.env lives here)
#   LAUNCH_AGENTS_DIR   default ~/Library/LaunchAgents
#   LOG_DIR             default ~/Library/Logs/bamboo
#   LAUNCHD_DOMAIN      default: the domain the worker is loaded in (gui/<uid>, then user/<uid>),
#                       else gui/<uid>, which exists only while this account is logged in at the
#                       Mac (automatic login or Fast User Switching), as for the gateway's agents
#   WORKER_STAMP        default ~/.config/bamboo/worker.commit: the commit the worker was last
#                       (re)started on, so mac-update can finish a restart an earlier run missed
# shellcheck disable=SC2034  # ROOT etc. are used by the scripts that source this file

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DRY_RUN="${DRY_RUN:-0}"
CONFIG_DIR="${BAMBOO_CONFIG_DIR:-$HOME/.config/bamboo}"
ENV_FILE="$CONFIG_DIR/worker.env"
AGENTS_DIR="${LAUNCH_AGENTS_DIR:-$HOME/Library/LaunchAgents}"
LOG_DIR="${LOG_DIR:-$HOME/Library/Logs/bamboo}"
LABEL="com.bamboo.worker"
PLIST="$AGENTS_DIR/$LABEL.plist"
STAMP="${WORKER_STAMP:-$CONFIG_DIR/worker.commit}"
UID_="$(id -u)"

if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
  C_BAD=$'\033[31m' C_WARN=$'\033[33m' C_DIM=$'\033[2m' C_OFF=$'\033[0m'
else
  C_BAD='' C_WARN='' C_DIM='' C_OFF=''
fi

info() { printf '%s\n' "$*"; }
note() { printf '%s%s%s\n' "$C_DIM" "$*" "$C_OFF"; }
warn() { printf '%s⚠ %s%s\n' "$C_WARN" "$*" "$C_OFF" >&2; }
die() {
  printf '%s✗ %s%s\n' "$C_BAD" "$*" "$C_OFF" >&2
  exit 1
}

# Run a command, or only print it when DRY_RUN=1.
run() {
  if [ "$DRY_RUN" = 1 ]; then
    printf '%s[dry-run]%s' "$C_DIM" "$C_OFF"
    printf ' %q' "$@"
    printf '\n'
  else
    "$@"
  fi
}

need() {
  local bin
  for bin in "$@"; do
    command -v "$bin" >/dev/null 2>&1 || die "missing '$bin' (DESIGN §8.3 prerequisites)"
  done
}

# True if KEY has a non-empty value in an env file. Never prints the value.
env_has() {
  local key="$1" file="$2"
  [ -f "$file" ] || return 1
  awk -v k="$key" '
    index($0, k "=") == 1 { v = substr($0, length(k) + 2) }
    END { gsub(/^[ \t"'\'']+|[ \t"'\'']+$/, "", v); exit (v == "") }
  ' "$file"
}

# True if the worker's LaunchAgent is loaded in $DOMAIN.
loaded() {
  launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1
}

# Pick $DOMAIN: LAUNCHD_DOMAIN if set; else the domain the worker is loaded in (gui/<uid>, then
# user/<uid>); else gui/<uid>. DOMAIN_FROM says why.
DOMAIN_FROM=""
if [ -n "${LAUNCHD_DOMAIN:-}" ]; then
  DOMAIN="$LAUNCHD_DOMAIN" DOMAIN_FROM="LAUNCHD_DOMAIN"
else
  DOMAIN="gui/$UID_" DOMAIN_FROM="default"
  if command -v launchctl >/dev/null 2>&1; then
    for d in "gui/$UID_" "user/$UID_"; do
      if launchctl print "$d/$LABEL" >/dev/null 2>&1; then
        DOMAIN="$d" DOMAIN_FROM="loaded there"
        break
      fi
    done
  fi
fi

# launchctl bootstrap $DOMAIN $PLIST. launchd answers "125: Domain does not support specified
# action" when gui/<uid> doesn't exist: this account isn't logged in at the Mac, so none of its
# LaunchAgents (OpenClaw's gateway included) run. There is no fallback: launchd refuses this
# account's bootstraps into user/<uid> too ("5: Input/output error", 2026-12-05).
bootstrap_worker() {
  local out
  if [ "$DRY_RUN" = 1 ]; then
    run launchctl bootstrap "$DOMAIN" "$PLIST"
    return
  fi
  if out="$(launchctl bootstrap "$DOMAIN" "$PLIST" 2>&1)"; then
    [ -z "$out" ] || printf '%s\n' "$out"
    return 0
  fi
  printf '%s\n' "$out" >&2
  if [ "$DOMAIN" = "gui/$UID_" ] && printf '%s' "$out" | grep -Eqi '125|domain does not support'; then
    die "$DOMAIN doesn't exist: $(id -un) isn't logged in at the Mac, so none of its LaunchAgents (OpenClaw's gateway included) are running. Log $(id -un) in (automatic login, or Fast User Switching), then run 'make mac-update' again; launchd starts the worker itself at login."
  fi
  return 1
}

# Record HEAD as the commit the worker now runs (mac-update compares it after a pull).
stamp_worker() {
  local head
  [ "$DRY_RUN" = 1 ] && return 0
  head="$(cd "$ROOT" && git rev-parse HEAD 2>/dev/null)" || return 0
  printf '%s\n' "$head" >"$STAMP"
}
