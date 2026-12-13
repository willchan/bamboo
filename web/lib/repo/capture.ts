// Capture persistence (DESIGN §2.2–2.3, §3.2, §4.5–4.7, §5.3): imports and their turns, the
// extract_turn job queue, applying extraction results to the phrase queue, notifications and the
// daily cron. Rules live in lib/domain; this layer loads, calls them and writes the results.
import { pruneClips } from "./tts";
import {
  card,
  event,
  imports,
  job,
  phrase,
  pinyinJob,
  reviewLog,
  turn,
  type Db,
  type Import,
  type ImportKind,
  type Job,
  type Phrase,
} from "@bamboo/db";
import {
  ExtractTurnResult,
  normalizeText,
  sharedConfig,
  turnKey,
  type ClaimedJob,
  type ExtractTurnInput,
  type JobType,
  type Heartbeat,
  type ImportRequest,
  type Notification,
  type TutorTurnRequest,
} from "@bamboo/shared";
import { and, asc, count, desc, eq, inArray, lt, max, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { config } from "../config";
import { importSummary, workerStatus, type WorkerStatus } from "../domain/imports";
import { isLeaseExpired, isStaleAttempt, leaseExpiresAt, statusAfterFailure } from "../domain/jobs";
import { initialCardTypes } from "../domain/phrase";
import { mergedPinyin } from "../domain/pinyin";
import {
  planMerge,
  planReextract,
  rescored,
  validateExtraction,
  writesExamples,
  type ReextractPhrase,
  type ValidItem,
} from "../domain/queue";
import { askedAgainCards } from "../domain/session";
import { reviewCard } from "../domain/fsrs";
import { eventRow, newId, runBatch } from "./db";
import { countUnpicked, listQueue, phraseRows } from "./phrases";
import { fsrsColumns } from "./review";
import { claimPinyinJob, completePinyinJob, pinyinFollowUps, sweepPinyinLeases } from "./pinyin";

const OPEN_JOB = ["queued", "leased"] as const;
/** SQLite caps bound variables per statement; stay well under it. */
const IN_CHUNK = 500;

function chunks<T>(xs: readonly T[], size = IN_CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += size) out.push(xs.slice(i, i + size));
  return out;
}

async function existingKeys(db: Db, keys: readonly string[]): Promise<Set<string>> {
  const found = new Set<string>();
  for (const part of chunks([...new Set(keys)])) {
    const rows = await db.select({ k: turn.turnKey }).from(turn).where(inArray(turn.turnKey, part));
    for (const r of rows) found.add(r.k);
  }
  return found;
}

// --- Imports ---------------------------------------------------------------------------------

/** `POST /api/imports/known`: the keys with no turn yet, in request order, deduplicated. */
export async function unknownKeys(db: Db, keys: readonly string[]): Promise<string[]> {
  const found = await existingKeys(db, keys);
  return [...new Set(keys)].filter((k) => !found.has(k));
}

export type ReceiveResult =
  | { ok: true; importId: string; turnsNew: number; turnsAdded: number }
  | { ok: false; error: "not_found" | "import_closed" | "conflict" };

type ParsedImport = Omit<ImportRequest, "more" | "turns"> & {
  more: boolean;
  turns: { user_text: string; reply_text: string; position: number }[];
};

const isUniqueViolation = (e: unknown) =>
  /UNIQUE constraint failed/i.test(String((e as { cause?: unknown })?.cause ?? e)) ||
  /UNIQUE constraint failed/i.test(String(e));

/**
 * `POST /api/imports` (and the paste box). Creates the import on the first call, or appends a
 * chunk to `import_id` (or to the import its idempotency key already created). The engine
 * recomputes every turn key (§4.5), stores only turns it has never seen, and queues one
 * `extract_turn` job per new turn, all in one transaction.
 */
export async function receiveImport(
  db: Db,
  req: ParsedImport,
  idempotencyKey: string | null,
  now: number,
): Promise<ReceiveResult> {
  let existing: Import | undefined;
  if (req.import_id) {
    existing = await db.query.imports.findFirst({ where: eq(imports.id, req.import_id) });
    if (!existing) return { ok: false, error: "not_found" };
  } else if (idempotencyKey) {
    existing = await db.query.imports.findFirst({
      where: eq(imports.idempotencyKey, idempotencyKey),
    });
  }
  const importId = existing?.id ?? newId();
  const kind: ImportKind = existing?.kind ?? req.kind;
  const title = existing ? existing.conversationTitle : (req.conversation_title ?? null);

  // Recompute keys; within one call the first turn with a key wins.
  const byKey = new Map<string, ParsedImport["turns"][number]>();
  for (const t of req.turns) {
    const k = turnKey(t, kind);
    if (!byKey.has(k)) byKey.set(k, t);
  }
  const known = await existingKeys(db, [...byKey.keys()]);
  const fresh = [...byKey].filter(([k]) => !known.has(k));
  if (existing?.uploadedAt != null && fresh.length > 0)
    return { ok: false, error: "import_closed" };

  const writes: BatchItem<"sqlite">[] = [];
  if (!existing) {
    writes.push(
      db.insert(imports).values({
        id: importId,
        kind,
        origin: req.origin,
        sourceRef: req.source_ref ?? null,
        conversationTitle: title,
        discordChannelId: req.discord_channel_id ?? null,
        discordMessageId: req.discord_message_id ?? null,
        idempotencyKey,
        turnsTotal: req.turns_total,
        status: "extracting",
        // A tutor turn's answer is already in #bamboo: no summary reply (PLAN H5 Notes).
        notifiedAt: kind === "tutor" ? now : null,
        createdAt: now,
      }),
    );
  }
  const turnRows = fresh.map(([k, t]) => ({
    id: newId(),
    importId,
    turnKey: k,
    userText: normalizeText(t.user_text),
    replyText: normalizeText(t.reply_text).slice(0, config.imports.replyMaxChars),
    position: t.position,
    createdAt: now,
  }));
  if (turnRows.length) {
    writes.push(db.insert(turn).values(turnRows));
    writes.push(
      db.insert(job).values(
        turnRows.map((t) => ({
          id: newId(),
          type: "extract_turn" as const,
          status: "queued" as const,
          importId,
          input: {
            turn_id: t.id,
            conversation_title: title,
            user_text: t.userText,
            reply_text: t.replyText,
          } satisfies ExtractTurnInput,
          createdAt: now,
        })),
      ),
    );
  }
  writes.push(
    db
      .update(imports)
      .set({
        turnsNew: sql`${imports.turnsNew} + ${turnRows.length}`,
        ...(req.more || existing?.uploadedAt != null ? {} : { uploadedAt: now }),
      })
      .where(eq(imports.id, importId)),
  );
  try {
    await runBatch(db, writes);
  } catch (e) {
    if (isUniqueViolation(e)) return { ok: false, error: "conflict" };
    throw e;
  }
  if (!req.more) await maybeFinishImport(db, importId, now);
  const row = await db.query.imports.findFirst({ where: eq(imports.id, importId) });
  return { ok: true, importId, turnsNew: row?.turnsNew ?? 0, turnsAdded: turnRows.length };
}

/** The PWA paste box: one Gemini answer, as a text import from the web. */
export function importPastedText(db: Db, text: string, now: number): Promise<ReceiveResult> {
  return receiveImport(
    db,
    {
      kind: "text",
      origin: "web",
      turns_total: 1,
      turns: [{ user_text: "", reply_text: text, position: 0 }],
      more: false,
    },
    null,
    now,
  );
}

/**
 * `POST /api/turns` (H5, DESIGN §5.5.1): one question asked in #bamboo and the tutor's answer, as
 * a `tutor` import with one turn and its extract job. Idempotent on the question's Discord
 * message id (`tutor:<id>`). It's marked notified at once: the answer is the only reply.
 */
export async function receiveTutorTurn(
  db: Db,
  req: Omit<TutorTurnRequest, "user_text" | "reply_text"> & {
    user_text: string;
    reply_text: string;
  },
  now: number,
): Promise<ReceiveResult> {
  return receiveImport(
    db,
    {
      kind: "tutor",
      origin: "discord",
      source_ref: req.prompt_version,
      conversation_title: null,
      discord_channel_id: req.discord_channel_id ?? null,
      discord_message_id: req.discord_message_id,
      turns_total: 1,
      turns: [{ user_text: req.user_text, reply_text: req.reply_text, position: 0 }],
      more: false,
    },
    `tutor:${req.discord_message_id}`,
    now,
  );
}

/**
 * Close an import once its last chunk is in and no job is open: `done`, the summary, and
 * `import_finished`. An import with nothing new needs no Discord reply (the skill already said
 * "Nothing new"), so it's marked notified too. Idempotent.
 */
export async function maybeFinishImport(db: Db, importId: string, now: number): Promise<boolean> {
  const imp = await db.query.imports.findFirst({ where: eq(imports.id, importId) });
  if (!imp || imp.status !== "extracting" || imp.uploadedAt === null) return false;
  const counts = await db
    .select({ status: job.status, n: count() })
    .from(job)
    .where(eq(job.importId, importId))
    .groupBy(job.status);
  const n = (s: Job["status"]) => counts.find((c) => c.status === s)?.n ?? 0;
  if (OPEN_JOB.some((s) => n(s) > 0)) return false;

  const jobsFailed = n("failed");
  const nextUp = (await listQueue(db, now))
    .filter((p) => p.lastAskedImportId === importId)
    .slice(0, config.imports.nextUpCount)
    .map((p) => ({
      hanzi: p.hanzi,
      english: p.english,
      pinyin: p.pinyin,
      pinyinOverride: p.pinyinOverride,
    }));
  const summary = importSummary({
    kind: imp.kind,
    turnsNew: imp.turnsNew,
    phrasesNew: imp.phrasesNew,
    phrasesAgain: imp.phrasesAgain,
    jobsFailed,
    nextUp,
  });
  const res = await db.batch([
    db
      .update(imports)
      .set({
        status: "done",
        jobsFailed,
        summary,
        finishedAt: now,
        ...(imp.turnsNew === 0 && imp.notifiedAt === null ? { notifiedAt: now } : {}),
      })
      .where(and(eq(imports.id, importId), eq(imports.status, "extracting"))),
    db.insert(event).values(
      eventRow(
        "import_finished",
        {
          import_id: importId,
          kind: imp.kind,
          turns_total: imp.turnsTotal,
          turns_new: imp.turnsNew,
          jobs_failed: jobsFailed,
          phrases_new: imp.phrasesNew,
          phrases_again: imp.phrasesAgain,
        },
        now,
      ),
    ),
  ]);
  return res[0].rowsAffected > 0;
}

/** `GET /api/agent/notifications`: finished Discord imports not yet replied to. */
export async function pendingNotifications(db: Db): Promise<Notification[]> {
  const rows = await db
    .select()
    .from(imports)
    .where(
      and(
        eq(imports.status, "done"),
        sql`${imports.discordMessageId} is not null`,
        sql`${imports.notifiedAt} is null`,
      ),
    )
    .orderBy(asc(imports.finishedAt));
  return rows.map((r) => ({
    import_id: r.id,
    kind: r.kind,
    discord_channel_id: r.discordChannelId,
    discord_message_id: r.discordMessageId!,
    summary: r.summary ?? "",
  }));
}

/** `POST /api/imports/{id}/notified`. Idempotent; false for an unknown import. */
export async function markNotified(db: Db, importId: string, now: number): Promise<boolean> {
  const imp = await db.query.imports.findFirst({ where: eq(imports.id, importId) });
  if (!imp) return false;
  if (imp.notifiedAt === null) {
    await db.update(imports).set({ notifiedAt: now }).where(eq(imports.id, importId));
  }
  return true;
}

// --- Jobs ------------------------------------------------------------------------------------

/**
 * Requeue (or fail, after the last attempt) every lease that ran out. Called by claim and by the
 * daily cron.
 */
export async function sweepExpiredLeases(
  db: Db,
  now: number,
): Promise<{ requeued: number; failed: number }> {
  const leased = await db
    .select()
    .from(job)
    .where(and(eq(job.status, "leased"), lt(job.leaseExpiresAt, now + 1)));
  const out = { requeued: 0, failed: 0 };
  const touched = new Set<string>();
  for (const j of leased.filter((x) => isLeaseExpired(x, now))) {
    const next = statusAfterFailure(j.attempt);
    await runBatch(db, failWrites(db, j, next, "lease expired", now));
    out[next === "failed" ? "failed" : "requeued"] += 1;
    if (next === "failed") touched.add(j.importId);
  }
  for (const id of touched) await maybeFinishImport(db, id, now);
  await sweepPinyinLeases(db, now);
  return out;
}

function failWrites(
  db: Db,
  j: Job,
  next: "queued" | "failed",
  error: string,
  now: number,
  meta: { model?: string | null; promptVersion?: string | null } = {},
): BatchItem<"sqlite">[] {
  const writes: BatchItem<"sqlite">[] = [
    db
      .update(job)
      .set({
        status: next,
        error,
        leaseExpiresAt: null,
        finishedAt: next === "failed" ? now : null,
        ...(meta.model !== undefined ? { model: meta.model } : {}),
        ...(meta.promptVersion !== undefined ? { promptVersion: meta.promptVersion } : {}),
      })
      .where(and(eq(job.id, j.id), eq(job.attempt, j.attempt), eq(job.status, "leased"))),
  ];
  if (next === "failed" && !j.reextract) {
    writes.push(
      db
        .update(imports)
        .set({ jobsFailed: sql`${imports.jobsFailed} + 1` })
        .where(eq(imports.id, j.importId)),
    );
  }
  return writes;
}

/**
 * `POST /api/jobs/claim`: lease the oldest queued job (attempt + 1) of the types the worker asked
 * for, or null when idle. Order: ordinary extract_turn jobs, then `pinyin` jobs (small, H4), then
 * re-runs (§4.6.1), so a new import is never stuck behind a backlog. Without `types` (an older
 * worker) only extract_turn jobs are offered. `reextractOnly` (H7's backfill worker) skips the
 * ordinary jobs: only pinyin jobs and re-runs. Only it takes the example-pinyin backfill's pinyin
 * jobs (§10 #107).
 */
export async function claimJob(
  db: Db,
  now: number,
  types: readonly JobType[] = ["extract_turn"],
  opts: { reextractOnly?: boolean } = {},
): Promise<ClaimedJob | null> {
  // The worker polls all day and nearly every claim is empty: one indexed call says whether
  // anything is queued or a lease has run out, and the rest is skipped when not (§10 #110).
  if (!(await hasClaimableWork(db, now))) return null;
  await sweepExpiredLeases(db, now);
  if (types.includes("extract_turn") && !opts.reextractOnly) {
    const ordinary = await claimExtractJob(db, now, false);
    if (ordinary) return ordinary;
  }
  if (types.includes("pinyin")) {
    const p = await claimPinyinJob(db, now, { backfill: opts.reextractOnly });
    if (p) return p;
  }
  return types.includes("extract_turn") ? claimExtractJob(db, now, true) : null;
}

/**
 * Is any job (either table) queued, or leased with a lease that has run out? One round trip.
 * Deliberately wider than what this worker may claim (types, `reextractOnly`): a false positive
 * only costs the full path.
 */
async function hasClaimableWork(db: Db, now: number): Promise<boolean> {
  const rows = await db.all(sql`select 1 as x where
    exists (select 1 from ${job} where ${job.status} = 'queued')
    or exists (select 1 from ${job} where ${job.status} = 'leased' and ${job.leaseExpiresAt} < ${now + 1})
    or exists (select 1 from ${pinyinJob} where ${pinyinJob.status} = 'queued')
    or exists (select 1 from ${pinyinJob} where ${pinyinJob.status} = 'leased' and ${pinyinJob.leaseExpiresAt} < ${now + 1})`);
  return rows.length > 0;
}

async function claimExtractJob(
  db: Db,
  now: number,
  reextract: boolean,
): Promise<ClaimedJob | null> {
  for (let tries = 0; tries < 3; tries++) {
    const next = await db
      .select()
      .from(job)
      .where(and(eq(job.status, "queued"), eq(job.reextract, reextract)))
      .orderBy(asc(job.createdAt), asc(job.id))
      .limit(1)
      .get();
    if (!next) return null;
    const lease = leaseExpiresAt(now);
    const res = await db
      .update(job)
      .set({ status: "leased", attempt: next.attempt + 1, leaseExpiresAt: lease })
      .where(and(eq(job.id, next.id), eq(job.status, "queued")));
    if (res.rowsAffected === 0) continue; // someone else got it
    return {
      job_id: next.id,
      type: "extract_turn",
      attempt: next.attempt + 1,
      lease_expires_at: lease,
      input: next.input as ExtractTurnInput,
    };
  }
  return null;
}

export interface CompleteBody {
  job_id: string;
  attempt: number;
  status: "done" | "failed" | "released";
  result?: unknown;
  error?: string;
  model?: string | null;
  prompt_version?: string | null;
  latency_ms?: number | null;
  repaired?: boolean | null;
  dropped_name?: number | null;
  trimmed_over_cap?: number | null;
}

export type CompleteResult =
  | { ok: true; jobStatus: "queued" | "done" | "failed" }
  | { ok: false; error: "not_found" | "stale_attempt" }
  | {
      ok: false;
      error: "invalid_result";
      jobStatus: "queued" | "failed";
      issues: { path: string; message: string }[];
    };

/**
 * `POST /api/jobs/complete`. A failure (or a result that fails the contract) uses up the attempt:
 * back to `queued`, or `failed` after `maxAttempts`. A valid result is applied in one
 * transaction: the turn's kind, the phrase queue (§4.6), the job and the import's counters.
 */
export async function completeJob(
  db: Db,
  body: CompleteBody,
  now: number,
): Promise<CompleteResult> {
  const j = await db.query.job.findFirst({ where: eq(job.id, body.job_id) });
  if (!j) {
    const pj = await db.query.pinyinJob.findFirst({ where: eq(pinyinJob.id, body.job_id) });
    return pj ? completePinyinJob(db, pj, body, now) : { ok: false, error: "not_found" };
  }
  if (isStaleAttempt(j, body.attempt)) return { ok: false, error: "stale_attempt" };
  const meta = { model: body.model ?? null, promptVersion: body.prompt_version ?? null };

  if (body.status === "released") {
    // Gemini was unavailable, not wrong: queued again with the attempt handed back (§10 #116, #124).
    await runBatch(db, [
      db
        .update(job)
        .set({
          status: "queued",
          attempt: j.attempt - 1,
          error: body.error ?? "released",
          leaseExpiresAt: null,
          ...(meta.model !== undefined ? { model: meta.model } : {}),
          ...(meta.promptVersion !== undefined ? { promptVersion: meta.promptVersion } : {}),
        })
        .where(and(eq(job.id, j.id), eq(job.attempt, j.attempt), eq(job.status, "leased"))),
    ]);
    return { ok: true, jobStatus: "queued" };
  }
  if (body.status === "failed") {
    const next = statusAfterFailure(j.attempt);
    await runBatch(db, failWrites(db, j, next, body.error ?? "failed", now, meta));
    await maybeFinishImport(db, j.importId, now);
    return { ok: true, jobStatus: next };
  }

  const parsed = ExtractTurnResult.safeParse(body.result);
  if (!parsed.success) {
    const next = statusAfterFailure(j.attempt);
    const issues = parsed.error.issues.map((i) => ({
      path: i.path.join("."),
      message: i.message,
    }));
    await runBatch(db, failWrites(db, j, next, "invalid_result", now, meta));
    await maybeFinishImport(db, j.importId, now);
    return { ok: false, error: "invalid_result", jobStatus: next, issues };
  }

  const input = j.input as ExtractTurnInput;
  const t = await db.query.turn.findFirst({ where: eq(turn.id, input.turn_id) });
  if (!t) return { ok: false, error: "not_found" };
  // extract_turn.v7 writes examples on Gemini; the Ollama fallback's must still be copied (§10 #103).
  const opts = { writtenExamples: writesExamples(meta.model) };
  const applied = j.reextract
    ? await applyReextraction(db, t, parsed.data, now, opts)
    : await applyExtraction(db, { turn: t, importId: j.importId }, parsed.data, now, opts);

  const writes: BatchItem<"sqlite">[] = [
    ...applied.writes,
    db.update(turn).set({ kind: parsed.data.turn_kind, extractedAt: now }).where(eq(turn.id, t.id)),
    db
      .update(job)
      .set({
        status: "done",
        result: parsed.data,
        model: meta.model,
        promptVersion: meta.promptVersion,
        error: null,
        leaseExpiresAt: null,
        finishedAt: now,
      })
      .where(and(eq(job.id, j.id), eq(job.attempt, j.attempt), eq(job.status, "leased"))),
    ...(j.reextract
      ? []
      : [
          db
            .update(imports)
            .set({
              phrasesNew: sql`${imports.phrasesNew} + ${applied.phrasesNew}`,
              phrasesAgain: sql`${imports.phrasesAgain} + ${applied.phrasesAgain}`,
            })
            .where(eq(imports.id, j.importId)),
        ]),
    db.insert(event).values(
      eventRow(
        "extraction",
        {
          turn_id: t.id,
          job_id: j.id,
          reextract: j.reextract,
          model: meta.model,
          prompt_version: meta.promptVersion,
          latency_ms: body.latency_ms ?? null,
          repaired: body.repaired ?? null,
          turn_kind: parsed.data.turn_kind,
          items: parsed.data.items.length,
          kept: applied.validation.items.length,
          dropped_not_verbatim: applied.validation.droppedNotVerbatim,
          dropped_duplicate: applied.validation.droppedDuplicate,
          dropped_frame: applied.validation.droppedFrame,
          examples_dropped: applied.validation.examplesDropped,
          heard_as_dropped: applied.validation.heardAsDropped,
          dropped_over_cap: applied.validation.droppedOverCap,
          tags_dropped: applied.validation.tagsDropped,
          sentence_promoted: applied.validation.sentencePromoted,
          breakdowns_dropped: applied.validation.breakdownsDropped,
          usage_dropped: applied.validation.usageDropped,
          labels_dropped: applied.validation.labelsDropped,
          dropped_name: body.dropped_name ?? 0,
          trimmed_over_cap: body.trimmed_over_cap ?? 0,
          pinyin_jobs: applied.pinyinJobs,
          pinyin_misaligned: applied.pinyinMisaligned,
          // H6: what a re-run did to the queue, for H7's counts (§5.5.6).
          ...(applied.rerun
            ? {
                phrases_created: applied.rerun.created,
                phrases_refreshed: applied.rerun.refreshed,
                phrases_dropped: applied.rerun.dropped,
                phrases_reported: applied.rerun.reported,
              }
            : {}),
        },
        now,
      ),
    ),
  ];
  await runBatch(db, writes);
  await maybeFinishImport(db, j.importId, now);
  return { ok: true, jobStatus: "done" };
}

/**
 * §4.6 on one result: validate, then create `queued` phrases (with cards, §4.8) or merge into
 * existing ones (asked again, revival). Returns the writes; doesn't run them.
 */
async function applyExtraction(
  db: Db,
  ctx: { turn: typeof turn.$inferSelect; importId: string },
  result: ExtractTurnResult,
  now: number,
  opts: { writtenExamples: boolean },
) {
  const validation = validateExtraction(
    { userText: ctx.turn.userText, replyText: ctx.turn.replyText },
    result,
    config.extraction,
    opts,
  );
  const writes: BatchItem<"sqlite">[] = [];
  let phrasesNew = 0;
  let phrasesAgain = 0;
  const keys = validation.items.map((i) => i.hanziKey);
  const existing = new Map<string, Phrase>();
  if (keys.length) {
    const rows = await db.select().from(phrase).where(inArray(phrase.hanziKey, keys));
    for (const p of rows) existing.set(p.hanziKey, p);
  }

  const py = { pinyinJobs: 0, pinyinMisaligned: 0 };
  for (const item of validation.items) {
    const p = existing.get(item.hanziKey);
    if (!p) {
      const rows = newImportedPhrase(db, item, result.turn_kind, ctx.turn.id, now, py);
      writes.push(
        db.insert(phrase).values({ ...rows.phrase, lastAskedImportId: ctx.importId }),
        db.insert(card).values(rows.cards),
        ...rows.followUps,
      );
      phrasesNew += 1;
      continue;
    }

    const plan = planMerge(p, item, { importId: ctx.importId, turnId: ctx.turn.id, now });
    writes.push(db.update(phrase).set(plan.patch).where(eq(phrase.id, p.id)));
    // The examples this turn added get their pinyin settled too (§10 #107); the phrase's stays.
    const follow = pinyinFollowUps(
      db,
      { id: p.id, hanzi: p.hanzi, examples: plan.patch.examples },
      null,
      null,
      now,
      {
        fresh: item.examples
          .map((e) => e.hanzi)
          .filter((h) => !p.examples.some((e) => e.hanzi === h)),
        exampleGemini: readingsOf(item.exampleReadings),
      },
    );
    writes.push(...follow.writes);
    if (follow.queued) py.pinyinJobs += 1;
    if (plan.bumped) {
      writes.push(
        db
          .insert(event)
          .values(
            eventRow(
              "asked_again",
              { phrase_id: p.id, status: p.status, import_id: ctx.importId },
              now,
            ),
          ),
      );
      if (plan.revived && plan.patch.status === "queued") phrasesNew += 1;
      else phrasesAgain += 1;
    }
    if (plan.revived) {
      writes.push(db.insert(event).values(eventRow("phrase_revived", { phrase_id: p.id }, now)));
    }
    if (plan.askedAgain) {
      const cards = await db.select().from(card).where(eq(card.phraseId, p.id));
      const again = askedAgainCards({ status: plan.patch.status }, cards, false);
      for (const c of cards.filter((x) => again.includes(x.id))) {
        const outcome = await reviewCard(c.id, fsrsColumns(c), 1, now);
        writes.push(
          db.update(card).set(outcome.next).where(eq(card.id, c.id)),
          db.insert(reviewLog).values({
            id: newId(),
            cardId: c.id,
            rating: 1,
            source: "asked_again",
            stateBefore: c.state,
            roundId: null,
            reviewedAt: now,
            durationMs: null,
            fsrsLog: outcome.log,
          }),
          db
            .insert(event)
            .values(
              eventRow("review", { card_type: c.type, rating: 1, source: "asked_again" }, now),
            ),
        );
      }
    }
  }
  return { writes, validation, phrasesNew, phrasesAgain, ...py, rerun: null };
}

const readingsOf = (r: Record<string, string[]> | undefined) => new Map(Object.entries(r ?? {}));

/**
 * The rows for a phrase an extraction creates: the phrase (its pinyin merged with Gemini's,
 * §5.5.3b), its cards, and the merge's follow-ups (a `pinyin_disagreement` event, a `pinyin` job).
 * The follow-ups go after the phrase insert in the same batch.
 */
function newImportedPhrase(
  db: Db,
  item: ValidItem,
  turnKind: ExtractTurnResult["turn_kind"],
  turnId: string,
  now: number,
  counts: { pinyinJobs: number; pinyinMisaligned: number },
) {
  const merged = mergedPinyin(item.hanzi, item.pinyin);
  const rows = phraseRows(
    {
      status: "queued",
      kind: item.kind,
      hanzi: item.hanzi,
      english: item.english,
      note: item.note,
      heardAs: item.heardAs,
      examples: item.examples.map((e) => ({ ...e, turn_id: turnId })),
      tags: item.tags,
      usefulness: item.usefulness,
      turnKind,
      source: "import",
      sourceTurnId: turnId,
      flags: item.flags,
      breakdown: item.breakdown,
      usage: item.usage ?? null,
      pinyin: merged.pinyin,
      pinyinSources: merged.pinyinSources,
    },
    initialCardTypes(item.kind, turnKind),
    now,
  );
  const follow = pinyinFollowUps(
    db,
    { id: rows.phrase.id, hanzi: item.hanzi, examples: rows.phrase.examples ?? [] },
    merged,
    item.pinyin,
    now,
    { exampleGemini: readingsOf(item.exampleReadings) },
  );
  if (follow.queued) counts.pinyinJobs += 1;
  if (merged.misaligned) counts.pinyinMisaligned += 1;
  return { ...rows, followUps: follow.writes };
}

/**
 * §4.6.1: a re-run's result replaces what the old prompt made of the turn (`planReextract`). New
 * phrases are dated to the turn, when Will asked; nothing counts as asked again, and the import's
 * counters and Discord reply are left alone.
 */
async function applyReextraction(
  db: Db,
  t: typeof turn.$inferSelect,
  result: ExtractTurnResult,
  now: number,
  opts: { writtenExamples: boolean },
) {
  const validation = validateExtraction(
    { userText: t.userText, replyText: t.replyText },
    result,
    config.extraction,
    opts,
  );
  const keys = validation.items.map((i) => i.hanziKey);
  const [byKey, fromTurn] = await Promise.all([
    keys.length ? db.select().from(phrase).where(inArray(phrase.hanziKey, keys)) : [],
    db.select().from(phrase).where(eq(phrase.sourceTurnId, t.id)),
  ]);
  const existing = new Map<string, ReextractPhrase>(byKey.map((p) => [p.hanziKey, p]));
  const plan = planReextract(t.id, validation, existing, fromTurn, now);

  const writes: BatchItem<"sqlite">[] = [];
  const py = { pinyinJobs: 0, pinyinMisaligned: 0 };
  for (const item of plan.create) {
    const rows = newImportedPhrase(db, item, result.turn_kind, t.id, now, py);
    writes.push(
      db
        .insert(phrase)
        .values({ ...rows.phrase, lastAskedAt: t.createdAt, lastAskedImportId: t.importId }),
      db.insert(card).values(rows.cards),
      ...rows.followUps,
    );
  }
  const byId = new Map(byKey.map((p) => [p.id, p]));
  for (const m of plan.merges) {
    // Pinyin through the merge (§5.5.3b): Gemini's new reading against the dictionary's, with a
    // pinyin job for real disputes. Will's override is its own column and stays.
    const p = byId.get(m.id)!;
    const merged = m.gemini ? mergedPinyin(p.hanzi, m.gemini) : null;
    writes.push(
      db
        .update(phrase)
        .set({
          ...m.patch,
          ...(merged ? { pinyin: merged.pinyin, pinyinSources: merged.pinyinSources } : {}),
          ...(m.revived ? { droppedAt: null } : {}),
        })
        .where(eq(phrase.id, m.id)),
    );
    // The examples a re-run brings get their own merge's follow-ups (§10 #107).
    const follow = pinyinFollowUps(
      db,
      { id: p.id, hanzi: p.hanzi, examples: m.patch.examples },
      merged,
      m.gemini,
      now,
      { fresh: m.freshExamples, exampleGemini: readingsOf(m.exampleReadings) },
    );
    writes.push(...follow.writes);
    if (follow.queued) py.pinyinJobs += 1;
    if (merged?.misaligned) py.pinyinMisaligned += 1;
    if (m.revived) {
      writes.push(
        db
          .insert(event)
          .values(eventRow("phrase_revived", { phrase_id: m.id, reextract: true }, now)),
      );
    }
  }
  if (plan.dropped.length) {
    // Plain queued phrases it no longer picks are dropped, not expired (§5.5.6). Will can
    // restore them from Phrases, and asking about one again brings it back.
    writes.push(
      db
        .update(phrase)
        .set({ status: "dropped", droppedAt: now, updatedAt: now })
        .where(
          and(
            inArray(phrase.id, plan.dropped),
            eq(phrase.status, "queued"),
            eq(phrase.pinned, false),
          ),
        ),
      ...plan.dropped.map((id) =>
        db
          .insert(event)
          .values(
            eventRow("phrase_superseded", { phrase_id: id, turn_id: t.id, to: "dropped" }, now),
          ),
      ),
    );
  }
  if (plan.reported.length) {
    writes.push(
      db.update(phrase).set({ unpickedAt: now }).where(inArray(phrase.id, plan.reported)),
      ...plan.reported.map((id) =>
        db.insert(event).values(eventRow("phrase_unpicked", { phrase_id: id, turn_id: t.id }, now)),
      ),
    );
  }
  return {
    writes,
    validation,
    phrasesNew: 0,
    phrasesAgain: 0,
    ...py,
    rerun: {
      created: plan.create.length,
      refreshed: plan.merges.length,
      dropped: plan.dropped.length,
      reported: plan.reported.length,
    },
  };
}

/** Which turns a re-run picks (§4.6.1, §5.5.6). */
export interface ReextractScope {
  /**
   * H6: also turns already read with the newest prompt, unless a re-run already read them with it
   * (so H7's full run after its dry run doesn't redo the dry run's turns). Default: only turns
   * read with an older prompt.
   */
  all?: boolean;
  /** H6: at most this many turns, oldest first (H7's dry run). Default: every one. */
  limit?: number;
  /**
   * Only turns whose latest finished extraction had the worker's name filter drop or rewrite
   * something (`dropped_name` > 0), on any prompt, for a re-read after a name-filter fix
   * (§10 #104). `all` is ignored.
   */
  named?: boolean;
}

/**
 * Turns to re-run, oldest first: those whose latest extraction used an older prompt than the
 * newest one the worker has reported (the prompt of the most recently finished job), with no job
 * open and their import done (§4.6.1). With `all`, also those on the newest prompt that no re-run
 * has read with it yet, or whose latest result came from the Ollama fallback (H7: every turn ends
 * up read by Gemini). A turn whose every job failed isn't here: Retry failed covers it.
 */
export async function staleTurnIds(db: Db, scope: ReextractScope = {}): Promise<string[]> {
  const res = await db.$client.execute({
    sql: `
    with latest as (
      select prompt_version v from job
      where status = 'done' and prompt_version is not null
      order by finished_at desc, id desc limit 1
    ),
    last as (
      select id jid, json_extract(input, '$.turn_id') tid, prompt_version v, reextract, model,
        row_number() over (
          partition by json_extract(input, '$.turn_id') order by finished_at desc, id desc
        ) rn
      from job where status = 'done'
    )
    select last.tid from last
    join turn on turn.id = last.tid
    join import on import.id = turn.import_id and import.status = 'done'
    where last.rn = 1
      and exists (select 1 from latest)
      and (
        case when ? = 1 then exists (
          select 1 from event
          where event.type = 'extraction'
            and json_extract(event.data, '$.job_id') = last.jid
            and coalesce(json_extract(event.data, '$.dropped_name'), 0) > 0
        )
        else (
          last.v is not (select v from latest)
          or (? = 1 and (last.reextract = 0 or coalesce(last.model, '') not like ? || '%'))
        ) end
      )
      and last.tid not in (
        select json_extract(input, '$.turn_id') from job where status in ('queued', 'leased')
      )
    order by turn.created_at, turn.position
    limit ?`,
    args: [
      scope.named ? 1 : 0,
      scope.all ? 1 : 0,
      sharedConfig.reextract.geminiModelPrefix,
      scope.limit ?? -1,
    ],
  });
  return res.rows.map((r) => String(r.tid));
}

/**
 * Imports › Re-run, or `POST /api/agent/reextract` (H6): one re-extraction job (`reextract`) per
 * turn in scope (§4.6.1). Each job is one turn, so the worker sends one turn per Gemini request
 * through its rate limiter. Returns how many were queued; running it again while they're open
 * queues nothing more.
 */
export async function queueReextraction(
  db: Db,
  now: number,
  scope: ReextractScope = {},
): Promise<number> {
  const ids = await staleTurnIds(db, scope);
  if (ids.length === 0) return 0;
  const writes: BatchItem<"sqlite">[] = [];
  for (const part of chunks(ids, 100)) {
    const rows = await db
      .select({ turn, title: imports.conversationTitle })
      .from(turn)
      .innerJoin(imports, eq(imports.id, turn.importId))
      .where(inArray(turn.id, part));
    const byId = new Map(rows.map((r) => [r.turn.id, r]));
    writes.push(
      db.insert(job).values(
        part.map((id) => {
          const r = byId.get(id)!;
          return {
            id: newId(),
            type: "extract_turn" as const,
            status: "queued" as const,
            importId: r.turn.importId,
            reextract: true,
            input: {
              turn_id: r.turn.id,
              conversation_title: r.title,
              user_text: r.turn.userText,
              reply_text: r.turn.replyText,
            } satisfies ExtractTurnInput,
            createdAt: now,
          };
        }),
      ),
    );
  }
  writes.push(
    db.insert(event).values(
      eventRow(
        "reextract_queued",
        {
          turns: ids.length,
          all: !!scope.all,
          limit: scope.limit ?? null,
          ...(scope.named ? { named: true } : {}),
        },
        now,
      ),
    ),
  );
  await runBatch(db, writes);
  return ids.length;
}

/**
 * Imports › Retry failed: requeue failed jobs with `attempt` reset, and reopen their imports. An
 * import already replied to in Discord isn't replied to again.
 */
export async function retryFailedJobs(db: Db, importId?: string): Promise<number> {
  const failed = await db
    .select({ id: job.id, importId: job.importId, reextract: job.reextract })
    .from(job)
    .where(and(eq(job.status, "failed"), importId ? eq(job.importId, importId) : undefined));
  if (failed.length === 0) return 0;
  // A failed re-run (§4.6.1) never counted on its import, so its import stays closed.
  const importIds = [...new Set(failed.filter((f) => !f.reextract).map((f) => f.importId))];
  const writes: BatchItem<"sqlite">[] = [];
  for (const part of chunks(failed.map((f) => f.id))) {
    writes.push(
      db
        .update(job)
        .set({ status: "queued", attempt: 0, error: null, finishedAt: null, leaseExpiresAt: null })
        .where(inArray(job.id, part)),
    );
  }
  if (importIds.length) {
    writes.push(
      db
        .update(imports)
        .set({ status: "extracting", jobsFailed: 0, finishedAt: null, summary: null })
        .where(inArray(imports.id, importIds)),
    );
  }
  await runBatch(db, writes);
  return failed.length;
}

// --- Worker, cron, pages ---------------------------------------------------------------------

export async function recordHeartbeat(db: Db, hb: Heartbeat, now: number): Promise<void> {
  await db.insert(event).values(eventRow("worker_heartbeat", { ...hb }, now));
}

export async function getWorkerStatus(db: Db, now: number): Promise<WorkerStatus> {
  const [[open], [beat]] = await Promise.all([
    db
      .select({ n: count() })
      .from(job)
      .where(inArray(job.status, [...OPEN_JOB])),
    db
      .select({ at: max(event.at) })
      .from(event)
      .where(eq(event.type, "worker_heartbeat")),
  ]);
  return workerStatus(open?.n ?? 0, beat?.at ?? null, now);
}

const DAY = 24 * 60 * 60 * 1000;

/**
 * The daily backfill of §4.6's sentence rule: a say turn whose latest result has no sentence gets
 * the one `validateExtraction` now promotes from a term's example, if no phrase has that key yet.
 * Results stored before the rule existed get it without re-running the model; once created (or
 * dropped by Will), a phrase isn't touched again, so this is a no-op on later runs. Dated to the
 * turn, like a re-run (§4.6.1).
 */
export async function promoteMissingSentences(db: Db, now: number): Promise<number> {
  const res = await db.$client.execute(`
    with last as (
      select json_extract(input, '$.turn_id') tid, result,
        row_number() over (
          partition by json_extract(input, '$.turn_id') order by finished_at desc, id desc
        ) rn
      from job where status = 'done' and result is not null
    )
    select last.tid, last.result from last
    join turn on turn.id = last.tid
    where last.rn = 1 and turn.kind = 'say'
      and not exists (
        select 1 from json_each(json_extract(last.result, '$.items')) i
        where json_extract(i.value, '$.kind') = 'sentence'
      )`);
  if (res.rows.length === 0) return 0;
  const results = new Map(res.rows.map((r) => [String(r.tid), String(r.result)]));
  const turns = (
    await Promise.all(
      chunks([...results.keys()]).map((part) =>
        db.select().from(turn).where(inArray(turn.id, part)),
      ),
    )
  ).flat();
  const promoted: { t: (typeof turns)[number]; item: ValidItem }[] = [];
  for (const t of turns) {
    const parsed = ExtractTurnResult.safeParse(JSON.parse(results.get(t.id)!));
    if (!parsed.success) continue;
    const v = validateExtraction({ userText: t.userText, replyText: t.replyText }, parsed.data);
    const item = v.items.find((i) => i.flags.includes("from_example"));
    if (item) promoted.push({ t, item });
  }
  const keys = [...new Set(promoted.map((p) => p.item.hanziKey))];
  const taken = new Set<string>();
  for (const part of chunks(keys)) {
    const rows = await db
      .select({ k: phrase.hanziKey })
      .from(phrase)
      .where(inArray(phrase.hanziKey, part));
    for (const r of rows) taken.add(r.k);
  }
  const writes: BatchItem<"sqlite">[] = [];
  for (const { t, item } of promoted) {
    if (taken.has(item.hanziKey)) continue;
    taken.add(item.hanziKey);
    const rows = phraseRows(
      {
        status: "queued",
        kind: item.kind,
        hanzi: item.hanzi,
        english: item.english,
        tags: item.tags,
        usefulness: item.usefulness,
        turnKind: "say",
        source: "import",
        sourceTurnId: t.id,
        flags: item.flags,
      },
      initialCardTypes(item.kind, "say"),
      now,
    );
    writes.push(
      db
        .insert(phrase)
        .values({ ...rows.phrase, lastAskedAt: t.createdAt, lastAskedImportId: t.importId }),
      db.insert(card).values(rows.cards),
    );
  }
  if (writes.length) await runBatch(db, writes);
  return writes.length / 2;
}

/**
 * `GET /api/cron/daily`: give old say turns their sentence (`promoteMissingSentences`), re-score
 * the queue with the current weights and word list (§4.7), requeue expired leases, prune events
 * older than `config.events.retainDays`. It expires nothing: unseen phrases stay queued until
 * they're learned (§10 #79).
 */
export async function runDaily(db: Db, now: number) {
  const leases = await sweepExpiredLeases(db, now);
  // Before the re-score, so the new sentences are scored with the rest.
  const promoted = await promoteMissingSentences(db, now);
  const queued = await db.select().from(phrase).where(eq(phrase.status, "queued"));
  const scores = rescored(queued);
  // The score is stored without touching `updated_at`: nothing about the phrase changed.
  const writes: BatchItem<"sqlite">[] = scores.map((r) =>
    db.update(phrase).set({ baseScore: r.baseScore }).where(eq(phrase.id, r.id)),
  );
  await runBatch(db, writes);
  const pruned = await db.delete(event).where(lt(event.at, now - config.events.retainDays * DAY));
  const clipsPruned = await pruneClips(db, now);
  return {
    leases_requeued: leases.requeued,
    leases_failed: leases.failed,
    sentences_promoted: promoted,
    phrases_rescored: scores.length,
    events_pruned: pruned.rowsAffected,
    clips_pruned: clipsPruned,
  };
}

export interface FailedJobRow {
  id: string;
  importId: string;
  error: string | null;
  attempt: number;
  prompt: string;
}

/** Re-runs queued or leased (§4.6.1). */
export async function openReextractions(db: Db): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(job)
    .where(and(eq(job.reextract, true), inArray(job.status, [...OPEN_JOB])));
  return row?.n ?? 0;
}

/** The Imports page: recent imports and the failed jobs (with the start of their prompt). */
export async function getImportsPage(db: Db) {
  const [recent, failed, stale, reextracting, unpicked] = await Promise.all([
    db.select().from(imports).orderBy(desc(imports.createdAt)).limit(config.imports.recentCount),
    db
      .select({ job, userText: turn.userText, replyText: turn.replyText })
      .from(job)
      .innerJoin(turn, sql`${turn.id} = json_extract(${job.input}, '$.turn_id')`)
      .where(eq(job.status, "failed"))
      .orderBy(desc(job.finishedAt)),
    staleTurnIds(db),
    openReextractions(db),
    countUnpicked(db),
  ]);
  const failedJobs: FailedJobRow[] = failed.map((f) => ({
    id: f.job.id,
    importId: f.job.importId,
    error: f.job.error,
    attempt: f.job.attempt,
    prompt: (f.userText || f.replyText).slice(0, 80),
  }));
  return {
    recent,
    failedJobs,
    /** Turns read with an older prompt (§4.6.1), and re-runs still open. */
    staleTurns: stale.length,
    reextracting,
    /** H6: current phrases a re-run no longer picks (Phrases › No longer picked, §5.5.6). */
    unpicked,
  };
}
