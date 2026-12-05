// Engine → OpenClaw command automations (DESIGN §5.1), with the AGENT token.
import { z } from "zod";
import { sharedConfig } from "../config";
import { IMPORT_KINDS } from "../turns";

/** One finished Discord import waiting for its reply. */
export const Notification = z.object({
  import_id: z.string(),
  kind: z.enum(IMPORT_KINDS),
  discord_channel_id: z.string().nullable(),
  discord_message_id: z.string(),
  /** Ready to post as is (it includes the public-link reminder for link imports). */
  summary: z.string(),
});
export type Notification = z.infer<typeof Notification>;

/**
 * An engine alert for `#bamboo` (DESIGN §6.1, §10 #118), e.g. neural TTS broken or back. `text`
 * is ready to post and counts only.
 */
export const EngineAlert = z.object({
  alert_id: z.string(),
  kind: z.string(),
  text: z.string(),
});
export type EngineAlert = z.infer<typeof EngineAlert>;

/**
 * `GET /api/agent/notifications`. Post each `summary` as a reply to its message, then
 * `POST /api/imports/{import_id}/notified` (→ 204; idempotent). Each alert: first
 * `POST /api/agent/alerts/{alert_id}/delivered` (→ 204; idempotent), then post its `text` to the
 * channel. `alerts` defaults to `[]` so tools work against an engine that doesn't send it.
 */
export const NotificationsResponse = z.object({
  notifications: z.array(Notification),
  alerts: z.array(EngineAlert).default([]),
});
export type NotificationsResponse = z.infer<typeof NotificationsResponse>;

/** `GET /api/agent/nudge` (M6): the reminder text, or null for nothing to send. */
export const NudgeResponse = z.object({ text: z.string().nullable() });
export type NudgeResponse = z.infer<typeof NudgeResponse>;

/**
 * `POST /api/agent/reextract` (H6, DESIGN §3.2, §5.5.6): queue re-runs (§4.6.1) from the Mac, for
 * H7's backfill. `all` also takes turns already on the newest prompt that no re-run has read with
 * it; `limit` takes at most that many, oldest first; `named` takes only turns the name filter
 * acted on. Each turn is one job, claimed after ordinary
 * jobs. Running it again while they're open queues nothing more.
 */
export const ReextractRequest = z
  .object({
    all: z.boolean().default(false),
    limit: z.number().int().min(1).max(sharedConfig.reextract.maxLimit).optional(),
    /**
     * Only turns whose latest extraction had the name filter drop or rewrite something, on any
     * prompt: re-read them after a name-filter fix (§10 #104). Ignores `all`.
     */
    named: z.boolean().default(false),
  })
  .strict();
export type ReextractRequest = z.infer<typeof ReextractRequest>;

/** How many turns were queued, and how many re-runs are now open in all. */
export const ReextractResponse = z.object({
  queued: z.number().int(),
  open: z.number().int(),
});
export type ReextractResponse = z.infer<typeof ReextractResponse>;

/**
 * `POST /api/agent/example-pinyin` (§10 #107): queue `pinyin` jobs (marked `backfill`) for
 * current terms whose examples have no stored pinyin yet, oldest first, at most `limit`. Phrases
 * with an open pinyin job are skipped. Only the backfill run on the paid key claims them.
 */
export const ExamplePinyinRequest = z
  .object({ limit: z.number().int().min(1).max(sharedConfig.reextract.maxLimit).optional() })
  .strict();
export type ExamplePinyinRequest = z.infer<typeof ExamplePinyinRequest>;

export const ExamplePinyinResponse = z.object({
  queued: z.number().int().min(0),
  /** Phrases still missing example pinyin with no open job, after this call. */
  remaining: z.number().int().min(0),
});
export type ExamplePinyinResponse = z.infer<typeof ExamplePinyinResponse>;

/** `GET /api/agent/backfill?since=<ms>` (H7, DESIGN §5.5.6): counts only, never text. */
export const BackfillQuery = z.object({
  /** Re-run results finished at or after this time (ms since the epoch) are summed. */
  since: z.coerce.number().int().min(0).default(0),
});
export type BackfillQuery = z.infer<typeof BackfillQuery>;

const count = z.number().int().min(0);

/**
 * The backfill's counts (H7). `turns` describes every stored turn now; `run` sums the re-run
 * `extraction` events, `pinyin_disagreement` events and finished `pinyin` jobs since `since`;
 * `review` is for the before/after check (cards and history must survive).
 */
export const BackfillReport = z.object({
  since: count,
  newest_prompt: z.string().nullable(),
  turns: z.object({
    stored: count,
    /** Turns whose latest finished job ran on `newest_prompt`. */
    on_newest_prompt: count,
    /** Of those, read by a re-run (what a full backfill finishes). */
    reread_on_newest_prompt: count,
    /** Turns a full run (`{all: true}`) would queue now. */
    remaining: count,
    /** Turns with no finished job at all (every job failed): Retry failed first. */
    no_finished_job: count,
    /** Turns whose latest finished job ran on the Ollama fallback; `{all: true}` re-runs them. */
    latest_on_fallback: count,
    open_reextract: count,
    /** `reply_text` exactly at the import cap (`replyMaxChars`): likely cut. */
    reply_at_cap: count,
    reply_max_chars: count,
  }),
  run: z.object({
    turns: count,
    /** Re-run jobs that failed for good (every attempt used). */
    failed: count,
    /** Items Gemini returned, per turn, in finish order. */
    items_per_turn: z.array(count),
    items: count,
    /** Items stored: `items` minus whole-item drops, plus `sentence_promoted` (§4.6). */
    kept: count,
    /** A say turn's sentence added from a term's example: why `kept` can exceed `items`. */
    sentence_promoted: count,
    dropped: z.record(z.string(), count),
    phrases_created: count,
    phrases_refreshed: count,
    phrases_dropped: count,
    phrases_reported: count,
    pinyin_jobs_queued: count,
    pinyin_misaligned: count,
    pinyin_disagreements: count,
    pinyin_jobs_done: count,
    pinyin_jobs_failed: count,
    referee_calls: count,
    /** Re-run turns by the model that read them (Gemini's or the Ollama fallback's). */
    models: z.record(z.string(), count),
  }),
  phrases_reported_open: count,
  /**
   * §10 #107: current terms with an example that has no settled pinyin (none stored, or a dispute
   * still pending), those of them `POST /api/agent/example-pinyin` would queue now (no open
   * pinyin job), and the open backfill jobs. Optional: an older engine doesn't send it.
   */
  example_pinyin: z
    .object({ phrases_missing: count, queueable: count, open_backfill_jobs: count })
    .optional(),
  review: z.object({ review_log_rows: count, reviewed_cards: count }),
});
export type BackfillReport = z.infer<typeof BackfillReport>;
