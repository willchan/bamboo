// Neural TTS health (DESIGN §6.1, §10 #118). Decides from recent `tts_synth` events whether
// neural audio is broken (the PWA is silently on Web Speech) or has recovered, so the engine can
// alert once per outage and once on recovery. Pure: the repo loads the events and the state.
import { config } from "../config";

export type TtsHealthConfig = typeof config.audio.neural.health;
export type TtsHealthState = "ok" | "broken";

/** One `tts_synth` event: when, whether Azure answered with audio, and its status if not. */
export interface Synth {
  at: number;
  ok: boolean;
  status?: number | null;
}

export type TtsTransition =
  | {
      to: "broken";
      /** Failures since the last ok (or since the window starts). */
      failures: number;
      /** The first of those failures. */
      since: number;
      /** Failures by HTTP status (`"0"`: no answer). */
      statuses: Record<string, number>;
    }
  | { to: "ok"; /** Failures read before the ok. */ failures: number };

/**
 * `events` are the synths since the current state began (oldest first). From `ok`: broken on
 * any auth status after the last ok, or on `consecutiveFailures` other non-transient failures
 * since it. From `broken`: recovered on any ok. Otherwise null.
 */
export function ttsHealthTransition(
  state: TtsHealthState,
  events: readonly Synth[],
  cfg: TtsHealthConfig = config.audio.neural.health,
): TtsTransition | null {
  if (state === "broken") {
    const i = events.findIndex((e) => e.ok);
    return i < 0 ? null : { to: "ok", failures: i };
  }
  const lastOk = events.findLastIndex((e) => e.ok);
  const fails = events.slice(lastOk + 1);
  if (fails.length === 0) return null;
  const has = (list: readonly number[], s: number | null | undefined) => list.includes(s ?? 0);
  const auth = fails.some((e) => has(cfg.authStatuses, e.status));
  const hard = fails.filter((e) => !has(cfg.transientStatuses, e.status)).length;
  if (!auth && hard < cfg.consecutiveFailures) return null;
  const statuses: Record<string, number> = {};
  for (const e of fails) {
    const k = String(e.status ?? 0);
    statuses[k] = (statuses[k] ?? 0) + 1;
  }
  return { to: "broken", failures: fails.length, since: fails[0]!.at, statuses };
}

/** The Discord message: counts only, never a key or a card's text. */
export function ttsAlertText(t: TtsTransition, timeZone: string): string {
  if (t.to === "ok")
    return `🔊 Neural voice is back: Azure is answering again (${t.failures} failed requests before). Cards play the pinned readings again.`;
  const when = new Date(t.since).toLocaleString("en-US", {
    timeZone,
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
  const byStatus = Object.entries(t.statuses)
    .sort((a, b) => b[1] - a[1])
    .map(([s, n]) => (s === "0" ? `no answer ×${n}` : `HTTP ${s} ×${n}`))
    .join(", ");
  return (
    `🔇 Neural voice is failing: ${t.failures} Azure requests failed since ${when} (${byStatus}), with none succeeding. ` +
    `Cards fall back to the device voice, which can misread polyphones. ` +
    `A 401/403 means AZURE_SPEECH_KEY or AZURE_SPEECH_REGION in Vercel is wrong.`
  );
}
