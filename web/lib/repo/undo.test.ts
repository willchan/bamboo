// Undo (DESIGN §4.4): the round's latest grade can be taken back and the card graded again.
import { card, createTestDb, event, phrase, reviewLog, round, type Db } from "@bamboo/db";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PhraseInput, type PhraseInputRaw } from "../domain/phrase";
import { createManualPhrase } from "./phrases";
import {
  finishRound,
  getRound,
  getToday,
  gradeCard,
  startRound,
  undoGrade,
  type Clock,
} from "./review";

const T0 = new Date("2026-06-02T03:00:00Z").getTime(); // 20:00 PDT
const MIN = 60_000;
const clock = (now = T0): Clock => ({ now, timeZone: "America/Los_Angeles" });

let db: Db;
beforeEach(async () => {
  db = await createTestDb();
});
afterEach(() => db.$client.close());

async function add(o: Partial<PhraseInputRaw> = {}, now = T0) {
  const r = await createManualPhrase(
    db,
    PhraseInput.parse({
      kind: "term",
      hanzi: "泡打粉",
      english: "baking powder",
      cardTypes: ["say"],
      ...o,
    }),
    now,
  );
  if (!r.ok) throw new Error(r.error);
  return r.id;
}

const eventTypes = async () => (await db.select().from(event)).map((e) => e.type).sort();

describe("undoGrade", () => {
  it("puts back everything a first-sight grade changed, and the card can be graded again", async () => {
    const id = await add({ cardTypes: ["say", "listen"] });
    const cardsBefore = await db.select().from(card).orderBy(card.id);
    const phraseBefore = (await db.select().from(phrase).where(eq(phrase.id, id)))[0]!;
    const eventsBefore = await eventTypes();
    const roundId = (await startRound(db, clock()))!;
    const [shown] = (await getRound(db, roundId, clock()))!.cards;

    await gradeCard(
      db,
      {
        roundId,
        cardId: shown!.cardId,
        grade: 4,
        source: "already_know",
        durationMs: 900,
        reviewId: "r1",
      },
      clock(T0 + MIN),
    );
    expect((await db.select().from(phrase))[0]!.status).toBe("active");

    expect(await undoGrade(db, { roundId, reviewId: "r1" }, clock(T0 + 2 * MIN))).toBe("undone");

    expect(await db.select().from(card).orderBy(card.id)).toEqual(cardsBefore);
    expect((await db.select().from(phrase).where(eq(phrase.id, id)))[0]).toEqual(phraseBefore);
    expect(await db.select().from(reviewLog)).toHaveLength(0);
    expect((await db.select().from(round))[0]!.cards).toBe(0);
    // The grade's own events are gone (Stats counts phrase_introduced); the undo is logged.
    expect(await eventTypes()).toEqual([...eventsBefore, "review_undone"].sort());
    // The round shows the card again, and today's new count is back where it was.
    expect((await getRound(db, roundId, clock(T0 + 2 * MIN)))!.cards.map((c) => c.cardId)).toEqual([
      shown!.cardId,
    ]);
    expect((await getToday(db, clock(T0 + 2 * MIN))).newToday.introduced).toBe(0);

    // Graded again: introduced once, not twice.
    await gradeCard(
      db,
      {
        roundId,
        cardId: shown!.cardId,
        grade: 3,
        source: "session",
        durationMs: 1,
        reviewId: "r2",
      },
      clock(T0 + 3 * MIN),
    );
    expect(await db.select().from(event).where(eq(event.type, "phrase_introduced"))).toHaveLength(
      1,
    );
    expect((await db.select().from(reviewLog)).map((l) => l.rating)).toEqual([3]);
  });

  it("only takes back the round's latest grade, and a resend after it is gone is harmless", async () => {
    await add();
    await add({ hanzi: "高压锅", english: "pressure cooker" }, T0 + 1);
    const roundId = (await startRound(db, clock()))!;
    const [a, b] = (await getRound(db, roundId, clock()))!.cards;
    const g = (cardId: string, reviewId: string, at: number) =>
      gradeCard(
        db,
        { roundId, cardId, grade: 1, source: "session", durationMs: 1, reviewId },
        clock(at),
      );
    await g(a!.cardId, "ra", T0 + MIN);
    await g(b!.cardId, "rb", T0 + 2 * MIN);

    expect(await undoGrade(db, { roundId, reviewId: "ra" }, clock(T0 + 3 * MIN))).toBe("refused");
    expect(await undoGrade(db, { roundId, reviewId: "rb" }, clock(T0 + 3 * MIN))).toBe("undone");
    expect(await undoGrade(db, { roundId, reviewId: "rb" }, clock(T0 + 3 * MIN))).toBe("gone");
    expect((await db.select().from(reviewLog)).map((l) => l.id)).toEqual(["ra"]);
  });

  it("reopens the round when the undone grade finished it", async () => {
    await add();
    const roundId = (await startRound(db, clock()))!;
    const [c] = (await getRound(db, roundId, clock()))!.cards;
    await gradeCard(
      db,
      { roundId, cardId: c!.cardId, grade: 3, source: "session", durationMs: 1, reviewId: "r1" },
      clock(T0 + MIN),
    );
    await finishRound(db, roundId, clock(T0 + 2 * MIN));
    expect((await getToday(db, clock(T0 + 2 * MIN))).status.kind).toBe("done");

    expect(await undoGrade(db, { roundId, reviewId: "r1" }, clock(T0 + 3 * MIN))).toBe("undone");
    const view = (await getRound(db, roundId, clock(T0 + 3 * MIN)))!;
    expect(view.finished).toBe(false);
    expect(view.cards.map((x) => x.cardId)).toEqual([c!.cardId]);
    expect(await db.select().from(event).where(eq(event.type, "round_finished"))).toHaveLength(0);
    expect((await getToday(db, clock(T0 + 3 * MIN))).status.kind).toBe("start");
  });
});
