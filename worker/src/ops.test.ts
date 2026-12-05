// The Mac-side Makefile targets (ops/scripts/*.sh) run for real against a temp HOME, with
// `launchctl`, `pnpm` and `git` replaced by stubs that record their calls. Nothing here touches
// the real launchd, ~/.config or the repo's git state.
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..", "..");
const SCRIPTS = join(ROOT, "ops", "scripts");
const EXAMPLE = readFileSync(join(ROOT, "ops", "worker.env.example"), "utf8");
const TOKEN = "test-token-not-real";

// launchctl's state is per domain: $state/loaded-gui-501 means loaded in gui/501. A file
// $state/refuse-gui-501 makes bootstrap there fail as it does over ssh with no login session.
const STUB = (name: string) => `#!/usr/bin/env bash
echo "${name} $*" >> "$STUB_LOG"
state="$STUB_STATE"
dom() { d="\${1%/com.bamboo.worker}"; echo "\${d//\\//-}"; }
case "${name} $1" in
  "launchctl print") [ -f "$state/loaded-$(dom "$2")" ] ;;
  "launchctl bootstrap")
    if [ -f "$state/refuse-$(dom "$2")" ]; then
      echo "Bootstrap failed: 125: Domain does not support specified action" >&2
      exit 5
    fi
    touch "$state/loaded-$(dom "$2")" ;;
  "launchctl bootout") rm -f "$state/loaded-$(dom "$2")" ;;
  "git rev-parse") cat "$state/head" ;;
  "git pull") echo bbbbbbbbbbbbbbbb > "$state/head" ;;
esac
`;

let home: string;
let state: string;
let stubLog: string;
let env: NodeJS.ProcessEnv;

const mode = (p: string) => statSync(p).mode & 0o777;
const envFile = () => join(home, ".config", "bamboo", "worker.env");
const plist = () => join(home, "Library", "LaunchAgents", "com.bamboo.worker.plist");
const UID = execFileSync("id", ["-u"], { encoding: "utf8" }).trim();
const stamp = () => join(home, ".config", "bamboo", "worker.commit");
// The calls that change something (read-only `launchctl print` and `git rev-parse` left out).
const calls = () =>
  (existsSync(stubLog) ? readFileSync(stubLog, "utf8").trim().split("\n") : []).filter(
    (c) => !c.startsWith("git rev-parse") && !c.startsWith("launchctl print"),
  );

function sh(script: string, extra: NodeJS.ProcessEnv = {}) {
  const r = spawnSync("bash", [join(SCRIPTS, script)], {
    env: { ...env, ...extra },
    encoding: "utf8",
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

function setToken() {
  writeFileSync(
    envFile(),
    readFileSync(envFile(), "utf8").replace(/^WORKER_API_TOKEN=$/mu, `WORKER_API_TOKEN=${TOKEN}`),
  );
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "bamboo-home-"));
  state = join(home, ".stub-state");
  const bin = join(home, ".stub-bin");
  mkdirSync(state);
  mkdirSync(bin);
  stubLog = join(home, ".stub-log");
  writeFileSync(join(state, "head"), "aaaaaaaaaaaaaaaa\n");
  for (const name of ["launchctl", "pnpm", "git", "agent-install"]) {
    writeFileSync(join(bin, name), STUB(name));
    chmodSync(join(bin, name), 0o755);
  }
  env = {
    HOME: home,
    PATH: `${bin}:${process.env.PATH}`,
    STUB_LOG: stubLog,
    STUB_STATE: state,
    AGENT_INSTALL: join(bin, "agent-install"),
    NO_COLOR: "1",
  };
});

describe.skipIf(process.platform === "win32")("make worker-install", () => {
  it("first run: creates worker.env (600) from the example, and doesn't load without a token", () => {
    const r = sh("worker-install.sh");
    expect(r.code).toBe(0);
    expect(readFileSync(envFile(), "utf8")).toBe(EXAMPLE);
    expect(mode(envFile())).toBe(0o600);
    expect(mode(join(home, ".config", "bamboo"))).toBe(0o700);
    expect(r.out).toContain("not loading com.bamboo.worker: WORKER_API_TOKEN is empty");
    expect(calls()).toEqual(["pnpm install --frozen-lockfile"]);
    expect(existsSync(plist())).toBe(false);
  });

  it("with a token: renders the plist and bootstraps it; never overwrites or prints worker.env", () => {
    sh("worker-install.sh");
    setToken();
    chmodSync(envFile(), 0o644);
    const before = readFileSync(envFile(), "utf8");
    const r = sh("worker-install.sh", { SKIP_PNPM_INSTALL: "1" });
    expect(r.code).toBe(0);
    expect(r.out).toContain("kept");
    expect(r.out).not.toContain(TOKEN);
    expect(readFileSync(envFile(), "utf8")).toBe(before);
    expect(mode(envFile())).toBe(0o600);

    const p = readFileSync(plist(), "utf8");
    expect(p).not.toMatch(/@[A-Z_]+@/u);
    expect(p).toContain(`<string>${ROOT}/worker</string>`);
    expect(p).toContain(`<string>${envFile()}</string>`);
    expect(p).toContain(`<string>${home}/Library/Logs/bamboo/worker.log</string>`);
    expect(p).toContain(
      `<string>${execFileSync("bash", ["-c", "command -v node"], { env, encoding: "utf8" }).trim()}</string>`,
    );
    expect(p).not.toContain(TOKEN);
    expect(calls().at(-1)).toBe(`launchctl bootstrap gui/${UID} ${plist()}`);
    expect(r.out).toContain(`launchd domain: gui/${UID} (default)`);
    expect(readFileSync(stamp(), "utf8").trim()).toBe("aaaaaaaaaaaaaaaa");
  });

  it("is idempotent: an unchanged, loaded worker is kept; KICKSTART=1 restarts it", () => {
    sh("worker-install.sh");
    setToken();
    sh("worker-install.sh");
    const n = calls().length;
    const again = sh("worker-install.sh");
    expect(again.out).toContain("kept com.bamboo.worker (installed, loaded)");
    expect(
      calls()
        .slice(n)
        .filter((c) => !c.startsWith("launchctl print")),
    ).toEqual(["pnpm install --frozen-lockfile"]);
    const kick = sh("worker-install.sh", { KICKSTART: "1", SKIP_PNPM_INSTALL: "1" });
    expect(kick.code).toBe(0);
    expect(calls().at(-1)).toMatch(/^launchctl kickstart -k gui\/\d+\/com\.bamboo\.worker$/u);
  });

  it("reloads (bootout, then bootstrap) when the installed plist differs", () => {
    sh("worker-install.sh");
    setToken();
    sh("worker-install.sh");
    writeFileSync(plist(), "stale");
    const n = calls().length;
    sh("worker-install.sh", { SKIP_PNPM_INSTALL: "1" });
    const changes = calls()
      .slice(n)
      .filter((c) => !c.startsWith("launchctl print"))
      .map((c) => c.split(" ").slice(0, 2).join(" "));
    expect(changes).toEqual(["launchctl bootout", "launchctl bootstrap"]);
    expect(readFileSync(plist(), "utf8")).toContain("com.bamboo.worker");
  });

  it("uses the domain the worker is already loaded in (user/<uid>) to restart it", () => {
    sh("worker-install.sh");
    setToken();
    sh("worker-install.sh", { LAUNCHD_DOMAIN: `user/${UID}` });
    const kick = sh("worker-install.sh", { KICKSTART: "1", SKIP_PNPM_INSTALL: "1" });
    expect(kick.code).toBe(0);
    expect(kick.out).toContain(`launchd domain: user/${UID} (loaded there)`);
    expect(calls().at(-1)).toBe(`launchctl kickstart -k user/${UID}/com.bamboo.worker`);
    expect(calls().some((c) => c.startsWith(`launchctl bootstrap gui/`))).toBe(false);
  });

  it("falls back to user/<uid> when gui/<uid> refuses bootstrap (ssh, no login session)", () => {
    sh("worker-install.sh");
    setToken();
    writeFileSync(join(state, `refuse-gui-${UID}`), "");
    const r = sh("worker-install.sh", { SKIP_PNPM_INSTALL: "1" });
    expect(r.code).toBe(0);
    expect(r.out).toContain(`trying user/${UID}`);
    expect(r.out).toContain(`loaded com.bamboo.worker in user/${UID}`);
    expect(calls().slice(-2)).toEqual([
      `launchctl bootstrap gui/${UID} ${plist()}`,
      `launchctl bootstrap user/${UID} ${plist()}`,
    ]);
    expect(existsSync(join(state, `loaded-user-${UID}`))).toBe(true);
  });

  it("LAUNCHD_DOMAIN set: no fallback when that domain refuses", () => {
    sh("worker-install.sh");
    setToken();
    writeFileSync(join(state, `refuse-gui-${UID}`), "");
    const r = sh("worker-install.sh", { SKIP_PNPM_INSTALL: "1", LAUNCHD_DOMAIN: `gui/${UID}` });
    expect(r.code).toBe(1);
    expect(calls().some((c) => c.startsWith("launchctl bootstrap user/"))).toBe(false);
  });

  it("DRY_RUN=1 changes nothing", () => {
    const r = sh("worker-install.sh", { DRY_RUN: "1" });
    expect(r.code).toBe(0);
    expect(r.out).toContain("[dry-run] would create");
    expect(r.out).toContain("[dry-run] pnpm install --frozen-lockfile");
    expect(existsSync(join(home, ".config"))).toBe(false);
    expect(existsSync(join(home, "Library"))).toBe(false);
    expect(calls().filter((c) => !c.startsWith("launchctl print"))).toEqual([]);
  });
});

describe.skipIf(process.platform === "win32")("make mac-update / worker-logs", () => {
  it("mac-update pulls, installs, and restarts the worker only when HEAD moved", () => {
    sh("worker-install.sh");
    setToken();
    sh("worker-install.sh");
    const n = calls().length;
    const r = sh("mac-update.sh");
    expect(r.code).toBe(0);
    expect(r.out).toContain("updated aaaaaaaaaaaa → bbbbbbbbbbbb");
    const did = calls()
      .slice(n)
      .filter((c) => !c.startsWith("launchctl print") && !c.startsWith("git rev-parse"));
    expect(did[0]).toBe("git pull --ff-only");
    expect(did[1]).toBe("pnpm install --frozen-lockfile");
    expect(did[2]).toMatch(/^launchctl kickstart -k /u);
    // Then agent-install, so the OpenClaw side (pin, automations, agent-check) follows the pull.
    expect(did[3]).toBe("agent-install");
    expect(did).toHaveLength(4);

    const m = calls().length;
    const again = sh("mac-update.sh");
    expect(again.out).toContain("already up to date");
    expect(
      calls()
        .slice(m)
        .some((c) => c.startsWith("launchctl kickstart")),
    ).toBe(false);
  });

  it("mac-update finishes a restart an earlier run pulled but didn't do", () => {
    sh("worker-install.sh");
    setToken();
    sh("worker-install.sh"); // worker started on aaaa
    // An earlier mac-update pulled bbbb, then worker-install failed before restarting.
    writeFileSync(join(state, "head"), "bbbbbbbbbbbbbbbb\n");
    const n = calls().length;
    const r = sh("mac-update.sh");
    expect(r.code).toBe(0);
    expect(r.out).toContain("already up to date");
    expect(r.out).toContain("restart pending: the worker was last started on aaaaaaaaaaaa");
    expect(
      calls()
        .slice(n)
        .some((c) => c.startsWith("launchctl kickstart -k")),
    ).toBe(true);
    expect(readFileSync(stamp(), "utf8").trim()).toBe("bbbbbbbbbbbbbbbb");

    const m = calls().length;
    sh("mac-update.sh");
    expect(
      calls()
        .slice(m)
        .some((c) => c.startsWith("launchctl kickstart")),
    ).toBe(false);
    const forced = sh("mac-update.sh", { KICKSTART: "1" });
    expect(forced.out).toContain("KICKSTART=1");
    expect(calls().filter((c) => c.startsWith("launchctl kickstart"))).toHaveLength(2);
  });

  it("worker-logs shows the state and the last heartbeat", () => {
    sh("worker-install.sh");
    setToken();
    sh("worker-install.sh");
    writeFileSync(
      join(home, "Library", "Logs", "bamboo", "worker.log"),
      "2026-11-06T04:00:00Z heartbeat ok (ollama_ok=true)\n2026-11-06T04:01:00Z job j1 attempt 1: done\n",
    );
    const r = sh("worker-logs.sh", { FOLLOW: "0" });
    expect(r.code).toBe(0);
    expect(r.out).toContain("com.bamboo.worker: loaded");
    expect(r.out).toContain("last heartbeat: 2026-11-06T04:00:00Z heartbeat ok (ollama_ok=true)");
    expect(r.out).toContain("job j1 attempt 1: done");
  });
});
