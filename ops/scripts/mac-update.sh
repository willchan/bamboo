#!/usr/bin/env bash
# `make mac-update` (DESIGN §8.3): run as the account that owns the worker, in its checkout.
# git pull --ff-only, pnpm install --frozen-lockfile, then `make worker-install` again, which
# reloads the LaunchAgent if its plist changed and otherwise restarts the worker
# (launchctl kickstart -k) when the pull brought new commits, when an earlier run pulled but
# didn't restart it (HEAD ≠ ~/.config/bamboo/worker.commit, the commit it was last started on),
# or when KICKSTART=1. worker.env is never touched.
# Then `make agent-install` (agent/install.sh), which ends with `make agent-check`.
set -euo pipefail
# shellcheck source=ops/scripts/lib.sh
. "$(dirname "$0")/lib.sh"

need git pnpm
cd "$ROOT"
before="$(git rev-parse HEAD)"
run git pull --ff-only
after="$(git rev-parse HEAD)"
run pnpm install --frozen-lockfile

started="$(cat "$STAMP" 2>/dev/null || true)"
if [ "$before" != "$after" ]; then
  info "updated ${before:0:12} → ${after:0:12}"
  kick=1
else
  note "already up to date at ${after:0:12}"
  kick=0
fi
if [ "${KICKSTART:-0}" = 1 ]; then
  kick=1
  note "KICKSTART=1: restarting the worker"
elif [ "$kick" = 0 ] && [ "$started" != "$after" ]; then
  kick=1
  if [ -n "$started" ]; then started="${started:0:12}"; else started="an unrecorded commit"; fi
  info "restart pending: the worker was last started on $started, HEAD is ${after:0:12}"
fi
# Run the (possibly just-updated) install scripts in fresh processes. agent-install keeps the
# OpenClaw side in step with the checkout (the skills dir, the #bamboo pin, the automations) and
# changes nothing when it already is; its agent-check flags a SKILL.md the agent hasn't copied. AGENT_INSTALL overrides its path (tests).
SKIP_PNPM_INSTALL=1 KICKSTART="$kick" "$ROOT/ops/scripts/worker-install.sh"
SKIP_PNPM_INSTALL=1 DRY_RUN="$DRY_RUN" "${AGENT_INSTALL:-$ROOT/agent/install.sh}"
