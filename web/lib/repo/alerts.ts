// Engine alerts for Discord (DESIGN §6.1, §10 #118): neural TTS health, checked when
// `bamboo-tools replies` polls `GET /api/agent/notifications`, and delivered like imports'
// replies. The decision is pure (domain/tts-health.ts); this loads its inputs and keeps state.
import { alert, event, type Db } from "@bamboo/db";
import type { EngineAlert } from "@bamboo/shared";
import { and, asc, desc, eq, gt, inArray, isNull } from "drizzle-orm";
import { config } from "../config";
import {
  ttsAlertText,
  ttsHealthTransition,
  type Synth,
  type TtsHealthState,
  type TtsTransition,
} from "../domain/tts-health";
import { newId } from "./db";

const TTS_KINDS = ["tts_broken", "tts_recovered"] as const;
const HOUR = 60 * 60 * 1000;

export interface TtsHealth {
  /** After `transition`, if there is one. */
  state: TtsHealthState;
  /** While broken: the first failure of the outage. */
  brokenSince: number | null;
  /** What a check at `now` would record; null for no change. */
  transition: TtsTransition | null;
}

const num = (v: unknown) => (typeof v === "number" ? v : null);

/** Read-only: the current TTS health, and the change a check would record now. */
export async function ttsHealth(db: Db, now: number): Promise<TtsHealth> {
  const cfg = config.audio.neural.health;
  const [last] = await db
    .select()
    .from(alert)
    .where(inArray(alert.kind, [...TTS_KINDS]))
    .orderBy(desc(alert.createdAt), desc(alert.id))
    .limit(1);
  const state: TtsHealthState = last?.kind === "tts_broken" ? "broken" : "ok";
  const from = Math.max(last?.createdAt ?? 0, now - cfg.lookbackHours * HOUR);
  const rows = await db
    .select({ at: event.at, data: event.data })
    .from(event)
    .where(and(eq(event.type, "tts_synth"), gt(event.at, from)))
    .orderBy(desc(event.at), desc(event.id))
    .limit(cfg.maxEvents);
  const synths: Synth[] = rows
    .reverse()
    .map((r) => ({ at: r.at, ok: r.data.ok === true, status: num(r.data.status) }));
  const transition = ttsHealthTransition(state, synths, cfg);
  const brokenSince = (() => {
    if (transition) return transition.to === "broken" ? transition.since : null;
    return state === "broken" ? (num(last?.data.since) ?? last!.createdAt) : null;
  })();
  return { state: transition?.to ?? state, brokenSince, transition };
}

/** Check TTS health and record a change as an alert to deliver. Returns the new alert, if any. */
export async function checkTtsHealth(
  db: Db,
  now: number,
  timeZone: string,
): Promise<string | null> {
  const { transition } = await ttsHealth(db, now);
  if (!transition) return null;
  const id = newId();
  await db.insert(alert).values({
    id,
    kind: transition.to === "broken" ? "tts_broken" : "tts_recovered",
    text: ttsAlertText(transition, timeZone),
    data: { ...transition },
    createdAt: now,
  });
  return id;
}

/** Alerts not yet taken by `bamboo-tools replies`, oldest first. */
export async function pendingAlerts(db: Db): Promise<EngineAlert[]> {
  const rows = await db
    .select()
    .from(alert)
    .where(isNull(alert.notifiedAt))
    .orderBy(asc(alert.createdAt), asc(alert.id));
  return rows.map((r) => ({ alert_id: r.id, kind: r.kind, text: r.text }));
}

/** `POST /api/agent/alerts/{id}/delivered`. Idempotent; false for an unknown alert. */
export async function markAlertDelivered(db: Db, id: string, now: number): Promise<boolean> {
  const [row] = await db
    .select({ notifiedAt: alert.notifiedAt })
    .from(alert)
    .where(eq(alert.id, id));
  if (!row) return false;
  if (row.notifiedAt === null)
    await db.update(alert).set({ notifiedAt: now }).where(eq(alert.id, id));
  return true;
}
