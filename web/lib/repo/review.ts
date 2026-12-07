// Rounds and grading: loads the scheduling state, calls the pure round logic (domain/session.ts)
// and FSRS (domain/fsrs.ts), and writes cards, review logs, rounds and events.
import { breakdownView, type BreakdownView } from "../domain/breakdown";
import { labelText, usageChips, type UsageChipView } from "../domain/usage";
import {
  card,
  event,
  phrase,
  reviewLog,
  round,
  type Card,
  type Db,
  type Phrase,
  type PinyinPairs,
  type ReviewUndo,
} from "@bamboo/db";
import { and, count, desc, eq, gte, inArray, isNull, sql } from "drizzle-orm";
import type { BatchItem, BatchResponse } from "drizzle-orm/batch";
import { alias } from "drizzle-orm/sqlite-core";
import { dayStart, nextDayStart } from "../domain/day";
import {
  formatInterval,
  GRADES,
  previewIntervals,
  reviewCard,
  type FsrsColumns,
  type Grade,
} from "../domain/fsrs";
import {
  buildRound,
  isFirstSight,
  practiceDue,
  practiceRound,
  siblingsToBury,
  todayStatus,
  workload,
  type RoundState,
  type SchedCard,
  type TodayStatus,
  type Workload,
} from "../domain/session";
import { eventRow, newId, runBatch } from "./db";
import { clipUrls, neuralEnabled, phraseSpeech } from "./tts";
import { orderQueue } from "../domain/queue";
import { dropPhrase, listQueue, queuedPhrasesQuery } from "./phrases";

export interface Clock {
  now: number;
  timeZone: string;
}

const dayOpts = (c: Clock) => ({ timeZone: c.timeZone });

export const fsrsColumns = (c: Card): FsrsColumns => ({
  due: c.due,
  stability: c.stability,
  stabilityFast: c.stabilityFast,
  difficulty: c.difficulty,
  scheduledDays: c.scheduledDays,
  learningSteps: c.learningSteps,
  reps: c.reps,
  lapses: c.lapses,
  state: c.state,
  scheduleStatus: c.scheduleStatus,
  lastReview: c.lastReview,
});

const schedCard = (c: Card): SchedCard => ({
  id: c.id,
  phraseId: c.phraseId,
  type: c.type,
  state: c.state,
  due: c.due,
  buriedUntil: c.buriedUntil,
  lastReview: c.lastReview,
  lapses: c.lapses,
});

/** A phrase's cards in the order they should be introduced: oldest first, Listen before Say. */
const cardOrder = (a: Card, b: Card) =>
  a.createdAt - b.createdAt || (a.type === b.type ? 0 : a.type === "listen" ? -1 : 1);

interface LoadedState {
  state: RoundState;
  dayStart: number;
  dayEnd: number;
  finishedRoundToday: boolean;
}

/** The reads behind `LoadedState`, independent of each other, for one libSQL batch. */
function roundStateQueries(db: Db, start: number) {
  return [
    db
      .select({ card, status: phrase.status })
      .from(card)
      .innerJoin(phrase, eq(card.phraseId, phrase.id))
      .where(and(inArray(phrase.status, ["active", "queued"]), isNull(card.suspendedAt)))
      .orderBy(card.createdAt, card.id),
    queuedPhrasesQuery(db),
    db
      .select({ n: count() })
      .from(reviewLog)
      .where(and(gte(reviewLog.reviewedAt, start), eq(reviewLog.stateBefore, 0))),
    // Practice rounds don't meet the daily goal (§4.4).
    db
      .select({ n: count() })
      .from(round)
      .where(and(gte(round.finishedAt, start), eq(round.practice, false))),
    db
      .selectDistinct({ cardId: reviewLog.cardId })
      .from(reviewLog)
      .where(gte(reviewLog.reviewedAt, start)),
  ] as const;
}

type RoundStateRows = BatchResponse<ReturnType<typeof roundStateQueries>>;

function toLoadedState(
  [cards, queued, [introduced], [finished], reviewed]: RoundStateRows,
  clock: Clock,
): LoadedState {
  const queue = orderQueue(queued, clock.now);
  const byPhrase = new Map<string, Card[]>();
  for (const r of cards) {
    if (r.status !== "queued") continue;
    byPhrase.set(r.card.phraseId, [...(byPhrase.get(r.card.phraseId) ?? []), r.card]);
  }
  return {
    state: {
      activeCards: cards.filter((r) => r.status === "active").map((r) => schedCard(r.card)),
      queue: queue.map((p) => ({
        phraseId: p.id,
        cards: (byPhrase.get(p.id) ?? []).sort(cardOrder).map(schedCard),
      })),
      introducedToday: introduced?.n ?? 0,
      reviewedToday: new Set(reviewed.map((r) => r.cardId)),
    },
    dayStart: dayStart(clock.now, dayOpts(clock)),
    dayEnd: nextDayStart(clock.now, dayOpts(clock)),
    finishedRoundToday: (finished?.n ?? 0) > 0,
  };
}

/** Everything a round is built from, in one round trip (DESIGN §8.5). */
export async function loadRoundState(db: Db, clock: Clock): Promise<LoadedState> {
  const rows = await db.batch(roundStateQueries(db, dayStart(clock.now, dayOpts(clock))));
  return toLoadedState(rows, clock);
}

export interface Today {
  status: TodayStatus;
  queueSize: number;
  /** "Learn N more" (§4.4): N, or 0 when it isn't offered. */
  learnMore: number;
  /** "19 of 30 new today". */
  newToday: Workload["newToday"];
  /** Keep going (§4.4): a backlog and room under today's target; the round's end goes on. */
  keepGoing: boolean;
  /** Practice (§4.4): cards a Practice round would hold; 0 while an ordinary round has cards. */
  practice: number;
}

export async function getToday(db: Db, clock: Clock): Promise<Today> {
  return todayFrom(await loadRoundState(db, clock), clock);
}

function todayFrom(loaded: LoadedState, clock: Clock): Today {
  const w = workload(clock.now, loaded.state, { dayEnd: loaded.dayEnd });
  return {
    status: todayStatus(loaded.finishedRoundToday, w),
    queueSize: loaded.state.queue.length,
    learnMore: w.learnMore,
    newToday: w.newToday,
    keepGoing: w.keepGoing,
    practice: w.practice,
  };
}

/**
 * Build a round now and record it. Null when there's nothing to review. `learnMore` asks for
 * extra new cards beyond today's cap; the engine grants them only once the cap is used up (§4.4).
 * `keepGoing` asks for new cards first; granted only while `Workload.keepGoing` holds.
 * `practice` asks for a Practice round; granted only while an ordinary round would be empty, so
 * a stale button gives an ordinary round when something is due.
 */
export async function startRound(
  db: Db,
  clock: Clock,
  opts: { learnMore?: boolean; keepGoing?: boolean; practice?: boolean } = {},
): Promise<string | null> {
  const loaded = await loadRoundState(db, clock);
  const base = { dayEnd: loaded.dayEnd };
  const w = workload(clock.now, loaded.state, base);
  const practice = opts.practice === true && w.practice > 0;
  const keepGoing = opts.keepGoing === true && w.keepGoing;
  const slots = practice
    ? practiceRound(clock.now, loaded.state, base)
    : buildRound(clock.now, loaded.state, {
        ...base,
        learnMore: opts.learnMore ?? false,
        keepGoing,
      });
  if (slots.length === 0) return null;
  const id = newId();
  await db
    .insert(round)
    .values({ id, startedAt: clock.now, practice, cardIds: slots.map((s) => s.cardId) });
  return id;
}

export interface ExampleView {
  hanzi: string;
  english: string | null;
  pinyin: PinyinPairs;
  /** How its label reads on the card ("past", "can / can't"); null when it has none (§10 #120). */
  label: string | null;
  /** Its neural clip (DESIGN §6.1); null while neural TTS is off. */
  audioUrl: string | null;
}

/** Everything the review screen needs for one card. */
export interface ReviewCardView {
  cardId: string;
  phraseId: string;
  type: Card["type"];
  kind: Phrase["kind"];
  firstSight: boolean;
  english: string;
  heardAs: string | null;
  hanzi: string;
  pinyin: PinyinPairs;
  /** The phrase's neural clip (DESIGN §6.1); null while neural TTS is off (Web Speech). */
  audioUrl: string | null;
  examples: ExampleView[];
  note: string | null;
  /** The card back's breakdown with each part's pinyin (DESIGN §5.5.4); null when there's none. */
  breakdown: BreakdownView | null;
  /** A term's usage chips, each with its rule note (§5.5.4, §10 #120); empty when untagged. */
  usage: UsageChipView[];
  /** Grade → label of the next interval ("10m", "4d"). */
  intervals: Record<Grade, string>;
  /**
   * Grade → ms until the card would be due again. The client decides an in-round re-insert
   * (§4.4) from this at once, without waiting for the grade to be saved.
   */
  dueInMsByGrade: Record<Grade, number>;
}

export type IntervalPreview = Pick<ReviewCardView, "intervals" | "dueInMsByGrade">;

async function intervalPreview(c: Card, now: number): Promise<IntervalPreview> {
  const ms = await previewIntervals(c.id, fsrsColumns(c), now);
  return {
    intervals: Object.fromEntries(GRADES.map((g) => [g, formatInterval(ms[g])])) as Record<
      Grade,
      string
    >,
    dueInMsByGrade: ms,
  };
}

/**
 * A Practice card's grade labels (§4.4): Again brings it back tomorrow, the rest change nothing.
 * Nothing comes back inside the round, so every `dueInMs` is at least the time to tomorrow.
 */
function practicePreview(c: Card, now: number, dayEnd: number): IntervalPreview {
  const dueIn = (g: Grade) => (practiceDue(g, c.due, dayEnd) ?? c.due) - now;
  return {
    intervals: { 1: "tomorrow", 2: "no change", 3: "no change", 4: "no change" },
    dueInMsByGrade: { 1: dueIn(1), 2: dueIn(2), 3: dueIn(3), 4: dueIn(4) },
  };
}

async function cardView(
  c: Card,
  p: Phrase,
  now: number,
  neural: boolean,
  practiceDayEnd: number | null = null,
): Promise<ReviewCardView> {
  const speech = phraseSpeech(p);
  const { pinyin } = speech;
  const clips = clipUrls(p.id, speech, neural);
  return {
    cardId: c.id,
    phraseId: p.id,
    type: c.type,
    kind: p.kind,
    firstSight: isFirstSight(c),
    english: p.english,
    heardAs: p.heardAs,
    hanzi: p.hanzi,
    pinyin,
    audioUrl: clips.phrase,
    examples: speech.examples.map((e, i) => ({
      ...e,
      label: labelText(e.label),
      audioUrl: clips.examples[i] ?? null,
    })),
    note: p.note,
    breakdown: breakdownView(p.breakdown, pinyin),
    usage: p.kind === "term" ? usageChips(p.hanzi, p.usage) : [],
    ...(practiceDayEnd === null
      ? await intervalPreview(c, now)
      : practicePreview(c, now, practiceDayEnd)),
  };
}

export interface RoundView {
  id: string;
  finished: boolean;
  /** A Practice round (§4.4): grades don't reschedule, except Again → tomorrow. */
  practice: boolean;
  total: number;
  /** Cards not yet reviewed in this round, in round order. */
  cards: ReviewCardView[];
}

/** The round with the cards still to do (so a reload resumes where Will left off). */
export async function getRound(
  db: Db,
  roundId: string,
  clock: Clock,
  opts: { neural?: boolean } = {},
): Promise<RoundView | null> {
  const neural = opts.neural ?? neuralEnabled();
  // One round trip: the round, what's been graded in it, and its cards (via json_each).
  const [[r], done, rows] = await db.batch([
    db.select().from(round).where(eq(round.id, roundId)),
    db.select({ cardId: reviewLog.cardId }).from(reviewLog).where(eq(reviewLog.roundId, roundId)),
    db
      .select({ card, phrase })
      .from(card)
      .innerJoin(phrase, eq(card.phraseId, phrase.id))
      .where(
        inArray(
          card.id,
          sql`(select j.value from ${round}, json_each(${round.cardIds}) as j where ${round.id} = ${roundId})`,
        ),
      ),
  ]);
  if (!r) return null;
  const doneIds = new Set(done.map((d) => d.cardId));
  const todo = r.cardIds.filter((id) => !doneIds.has(id));
  const live = new Map(
    rows
      .filter((x) => x.card.suspendedAt === null && x.phrase.status !== "dropped")
      .map((x) => [x.card.id, x]),
  );
  const practiceDayEnd = r.practice ? nextDayStart(clock.now, dayOpts(clock)) : null;
  const cards = await Promise.all(
    todo.flatMap((id) => {
      const x = live.get(id);
      return x ? [cardView(x.card, x.phrase, clock.now, neural, practiceDayEnd)] : [];
    }),
  );
  return {
    id: r.id,
    finished: r.finishedAt !== null,
    practice: r.practice,
    total: r.cardIds.length,
    cards,
  };
}

export interface GradeInput {
  roundId: string | null;
  cardId: string;
  grade: Grade;
  source: "session" | "already_know";
  durationMs: number | null;
  /**
   * The client's id for this grade, stored as the review log's id: a retried grade whose first
   * attempt was saved is answered without grading the card twice.
   */
  reviewId?: string;
}

/** The saved grade; `intervals`/`dueInMsByGrade` are fresh, in case the card comes back. */
export interface GradeResult extends IntervalPreview {
  /** How long until the card is due again. */
  dueInMs: number;
}

/**
 * Grade a card. Writes the card's new FSRS state and the review log, buries its siblings until
 * tomorrow, and introduces the phrase (queued → active) the first time one of its cards is seen.
 */
export async function gradeCard(
  db: Db,
  input: GradeInput,
  clock: Clock,
): Promise<GradeResult | null> {
  const now = clock.now;
  const target = alias(card, "target");
  // One round trip: the card with all its siblings and the phrase, whether this grade was
  // already saved (a retry from the client after a lost response), and whether it's Practice.
  const [rows, saved, inRound] = await db.batch([
    db
      .select({ card, phrase })
      .from(card)
      .innerJoin(phrase, eq(card.phraseId, phrase.id))
      .where(
        inArray(
          card.phraseId,
          db.select({ id: target.phraseId }).from(target).where(eq(target.id, input.cardId)),
        ),
      ),
    db
      .select({ id: reviewLog.id })
      .from(reviewLog)
      .where(eq(reviewLog.id, input.reviewId ?? "")),
    db
      .select({ practice: round.practice })
      .from(round)
      .where(eq(round.id, input.roundId ?? "")),
  ]);
  const row = rows.find((r) => r.card.id === input.cardId);
  if (!row || row.phrase.status === "dropped") return null;
  const { card: c, phrase: p } = row;
  const dayEnd = nextDayStart(now, dayOpts(clock));
  const practice = inRound[0]?.practice === true;
  if (saved.length > 0) {
    const preview = practice ? practicePreview(c, now, dayEnd) : await intervalPreview(c, now);
    return { dueInMs: c.due - now, ...preview };
  }
  if (practice) return gradePractice(db, c, input, now, dayEnd);
  const outcome = await reviewCard(c.id, fsrsColumns(c), input.grade, now);

  const siblings = rows.map((r) => r.card);
  const bury = siblingsToBury(siblings.map(schedCard), c.id);
  const introduces = p.status === "queued" || p.status === "expired";

  const events = [
    eventRow("review", { card_type: c.type, rating: input.grade, source: input.source }, now),
  ];
  if (input.source === "already_know") {
    events.push(eventRow("already_know", { phrase_id: p.id }, now));
  }
  const writes: BatchItem<"sqlite">[] = [
    db.update(card).set(outcome.next).where(eq(card.id, c.id)),
  ];
  if (bury.length)
    writes.push(db.update(card).set({ buriedUntil: dayEnd }).where(inArray(card.id, bury)));
  if (input.roundId) {
    writes.push(
      db
        .update(round)
        .set({ cards: sql`${round.cards} + 1` })
        .where(eq(round.id, input.roundId)),
    );
  }
  if (introduces) {
    const queue = await listQueue(db, now);
    const ranked = queue.find((q) => q.id === p.id);
    writes.push(
      db
        .update(phrase)
        .set({ status: "active", introducedAt: p.introducedAt ?? now, updatedAt: now })
        .where(eq(phrase.id, p.id)),
    );
    events.push(
      eventRow(
        "phrase_introduced",
        {
          phrase_id: p.id,
          rank: ranked?.rank ?? null,
          effective_score: ranked?.effectiveScore ?? null,
          usefulness: p.usefulness,
          kind: p.kind,
        },
        now,
      ),
    );
  }
  const undo: ReviewUndo = {
    card: fsrsColumns(c),
    siblings: siblings
      .filter((s) => bury.includes(s.id))
      .map((s) => ({ id: s.id, buriedUntil: s.buriedUntil })),
    phrase: introduces
      ? { status: p.status, introducedAt: p.introducedAt, updatedAt: p.updatedAt }
      : null,
    eventIds: events.map((e) => e.id),
  };
  writes.push(
    db.insert(reviewLog).values({
      id: input.reviewId ?? newId(),
      cardId: c.id,
      rating: input.grade,
      source: input.source,
      stateBefore: c.state,
      roundId: input.roundId,
      reviewedAt: now,
      durationMs: input.durationMs,
      fsrsLog: outcome.log,
      undo,
    }),
    db.insert(event).values(events),
  );
  await runBatch(db, writes);

  const next = { ...c, ...outcome.next };
  return { dueInMs: outcome.next.due - now, ...(await intervalPreview(next, now)) };
}

/**
 * A Practice grade (§4.4, §10 #113): logged with `source: 'practice'` (Stats' retention and any
 * FSRS fitting leave these out), the card's FSRS state untouched; Again only moves its due date
 * to tomorrow if that's sooner. No sibling burying: nothing about the card's schedule changed.
 */
async function gradePractice(
  db: Db,
  c: Card,
  input: GradeInput,
  now: number,
  dayEnd: number,
): Promise<GradeResult> {
  const due = practiceDue(input.grade, c.due, dayEnd);
  const review = eventRow(
    "review",
    { card_type: c.type, rating: input.grade, source: "practice" },
    now,
  );
  const writes: BatchItem<"sqlite">[] = [
    db.insert(reviewLog).values({
      id: input.reviewId ?? newId(),
      cardId: c.id,
      rating: input.grade,
      source: "practice",
      stateBefore: c.state,
      roundId: input.roundId,
      reviewedAt: now,
      durationMs: input.durationMs,
      fsrsLog: { due: c.due, ...(due === null ? {} : { moved_to: due }) },
      undo: { card: fsrsColumns(c), siblings: [], phrase: null, eventIds: [review.id] },
    }),
    db.insert(event).values(review),
  ];
  if (due !== null) writes.push(db.update(card).set({ due }).where(eq(card.id, c.id)));
  if (input.roundId) {
    writes.push(
      db
        .update(round)
        .set({ cards: sql`${round.cards} + 1` })
        .where(eq(round.id, input.roundId)),
    );
  }
  await runBatch(db, writes);
  const next = { ...c, due: due ?? c.due };
  return { dueInMs: next.due - now, ...practicePreview(next, now, dayEnd) };
}

export type UndoResult = "undone" | "gone" | "refused";

/**
 * Undo (DESIGN §4.4): take back the round's latest grade, so Will can grade that card again. Puts
 * back what the grade changed (the card's schedule, its siblings' burial, the phrase's status if
 * the grade introduced it), deletes its review log and events, and takes it off the round's count.
 * Only the round's latest grade, and only one saved with its snapshot. If that grade finished the
 * round, the round is reopened. A resend after the grade is already gone is "gone" (a no-op).
 */
export async function undoGrade(
  db: Db,
  input: { roundId: string; reviewId: string },
  clock: Clock,
): Promise<UndoResult> {
  const [[r], [latest]] = await db.batch([
    db.select().from(round).where(eq(round.id, input.roundId)),
    db
      .select()
      .from(reviewLog)
      .where(eq(reviewLog.roundId, input.roundId))
      .orderBy(desc(reviewLog.reviewedAt), desc(sql`rowid`))
      .limit(1),
  ]);
  if (!r) return "refused";
  if (!latest || latest.id !== input.reviewId) {
    const [still] = await db
      .select({ id: reviewLog.id })
      .from(reviewLog)
      .where(eq(reviewLog.id, input.reviewId));
    return still ? "refused" : "gone";
  }
  const undo = latest.undo;
  if (!undo) return "refused";
  const writes: BatchItem<"sqlite">[] = [];
  if (r.finishedAt !== null) {
    // The round's last card: grading it finished the round, so undoing it reopens the round.
    writes.push(
      db.update(round).set({ finishedAt: null }).where(eq(round.id, r.id)),
      db.delete(event).where(and(eq(event.type, "round_finished"), eq(event.at, r.finishedAt))),
    );
  }
  writes.push(
    db.update(card).set(undo.card).where(eq(card.id, latest.cardId)),
    ...undo.siblings.map((s) =>
      db.update(card).set({ buriedUntil: s.buriedUntil }).where(eq(card.id, s.id)),
    ),
    db.delete(reviewLog).where(eq(reviewLog.id, latest.id)),
    db
      .update(round)
      .set({ cards: sql`max(${round.cards} - 1, 0)` })
      .where(eq(round.id, input.roundId)),
    db
      .insert(event)
      .values(
        eventRow(
          "review_undone",
          { rating: latest.rating, source: latest.source, ms: clock.now - latest.reviewedAt },
          clock.now,
        ),
      ),
  );
  if (undo.eventIds.length) writes.push(db.delete(event).where(inArray(event.id, undo.eventIds)));
  if (undo.phrase) {
    // Only if nothing else moved the phrase on since (an edit, a drop): those keep their effect.
    const [c] = await db
      .select({ phraseId: card.phraseId })
      .from(card)
      .where(eq(card.id, latest.cardId));
    if (c) {
      writes.push(
        db
          .update(phrase)
          .set(undo.phrase)
          .where(and(eq(phrase.id, c.phraseId), eq(phrase.status, "active"))),
      );
    }
  }
  await runBatch(db, writes);
  return "undone";
}

/** Not useful (first sight only): the phrase is dropped and the drop teaches the ranking. */
export async function markNotUseful(db: Db, cardId: string, clock: Clock): Promise<boolean> {
  const c = await db.query.card.findFirst({ where: eq(card.id, cardId) });
  if (!c) return false;
  // On first sight it's the ranking signal Stats measures; later (the review ⋯ menu) it's a plain
  // drop, logged apart so it doesn't count as a first sight (DESIGN §4.4).
  return dropPhrase(db, c.phraseId, clock.now, isFirstSight(c) ? "not_useful" : "review");
}

/** Close the round (idempotent) and say what's next. */
export async function finishRound(db: Db, roundId: string, clock: Clock): Promise<Today | null> {
  // Read the round and Today's state together; finishing changes only "finished a round today".
  const [[r], ...rest] = await db.batch([
    db.select().from(round).where(eq(round.id, roundId)),
    ...roundStateQueries(db, dayStart(clock.now, dayOpts(clock))),
  ]);
  if (!r) return null;
  const loaded = toLoadedState(rest, clock);
  if (r.finishedAt === null) {
    await runBatch(db, [
      db.update(round).set({ finishedAt: clock.now }).where(eq(round.id, roundId)),
      db.insert(event).values(
        eventRow(
          "round_finished",
          {
            cards: r.cards,
            ms: clock.now - r.startedAt,
            ...(r.practice ? { practice: true } : {}),
          },
          clock.now,
        ),
      ),
    ]);
    if (!r.practice) loaded.finishedRoundToday = true;
  }
  return todayFrom(loaded, clock);
}
