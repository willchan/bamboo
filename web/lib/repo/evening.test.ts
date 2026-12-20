// Will's report: with only a few cards, several rounds in one evening, one card (a decode phrase
// with a "heard as") kept coming first. Learning cards come from Again since §10 #102. This replays that evening against
// the real scheduler and records what happens (DESIGN §4.4, §10 #57).
import { card, createTestDb, phrase, type Db } from "@bamboo/db";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it } from "vitest";
import { State } from "../domain/fsrs";
import { PhraseInput } from "../domain/phrase";
import { createManualPhrase } from "./phrases";
import { finishRound, getRound, getToday, gradeCard, startRound, type Clock } from "./review";

const T0 = new Date("2026-06-02T03:00:00Z").getTime(); // 20:00 PDT
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const clock = (now: number): Clock => ({ now, timeZone: "America/Los_Angeles" });

let db: Db;
beforeEach(async () => {
  db = await createTestDb();
});
afterEach(() => db.$client.close());

/** A queued (not pinned) phrase with the given score, as extraction would leave it. */
async function queued(hanzi: string, english: string, baseScore: number, decode = false) {
  const r = await createManualPhrase(
    db,
    PhraseInput.parse({
      kind: "term",
      hanzi,
      english,
      heardAs: decode ? "synthetic heard-as" : undefined,
      cardTypes: [decode ? "listen" : "say"],
    }),
    T0 - DAY,
  );
  if (!r.ok) throw new Error(r.error);
  await db
    .update(phrase)
    .set({ pinned: false, pinnedAt: null, baseScore, turnKind: decode ? "decode" : "say" })
    .where(eq(phrase.id, r.id));
}

/** One round started at `now`, every card given `grade` ~10 s apart. Its order, by English. */
async function roundAll(now: number, grade: 1 | 3): Promise<string[] | null> {
  const id = await startRound(db, clock(now));
  if (!id) return null;
  const cards = (await getRound(db, id, clock(now)))!.cards;
  for (const [k, c] of cards.entries()) {
    await gradeCard(
      db,
      { roundId: id, cardId: c.cardId, grade, source: "session", durationMs: 5000 },
      clock(now + (k + 1) * 10_000),
    );
  }
  await finishRound(db, id, clock(now + (cards.length + 1) * 10_000));
  return cards.map((c) => c.english);
}

it("replays an evening of rounds a few minutes apart", async () => {
  // Decode + heard-as ranks highest (term 1 + decode 3 + heard-as 2).
  await queued("泡打粉", "decode", 6, true);
  await queued("喝水", "water", 4);
  await queued("吃饭", "eat", 3);

  // Round 1: three new cards (newPerDay), in queue order, so the decode phrase leads. All Again
  // (the server sees the grades; the in-round re-insert is the client's): the 1-minute step.
  expect(await roundAll(T0, 1)).toEqual(["decode", "water", "eat"]);
  for (const c of await db.select().from(card)) {
    expect(c.state).toBe(State.Learning);
    expect(c.due - T0).toBeLessThan(2 * MIN);
  }
  // Today offers another round right away: 1 m is inside the 20 m learn-ahead.
  expect((await getToday(db, clock(T0 + 2 * MIN))).status).toMatchObject({
    kind: "done",
    another: { due: 3 },
  });

  // Round 2, minutes later: the same three cards, now learning cards. Ordered by due alone, the
  // decode card (graded first in round 1) would lead again; the per-round order mixes them.
  const second = await roundAll(T0 + 5 * MIN, 3);
  expect([...second!].sort()).toEqual(["decode", "eat", "water"]);
  // (At this start time the seeded order happens to put another card first.)
  expect(second![0]).not.toBe("decode");

  // Good on the learning step graduates: next due in days (FSRS-7, 0.85 retention).
  for (const c of await db.select().from(card)) {
    expect(c.state).toBe(State.Review);
    expect(c.due - T0).toBeGreaterThan(DAY);
  }
  // Nothing more tonight: no third round, so no card can lead it.
  expect(await roundAll(T0 + 15 * MIN, 3)).toBeNull();
  expect((await getToday(db, clock(T0 + 15 * MIN))).status).toEqual({
    kind: "done",
    another: null,
  });
});

it("a new card rated Good is done for the evening (one showing, §10 #102)", async () => {
  await queued("喝水", "water", 4);
  expect(await roundAll(T0, 3)).toEqual(["water"]);
  const [c] = await db.select().from(card);
  expect(c!.state).toBe(State.Review);
  expect(c!.due - T0).toBeGreaterThan(7 * DAY);
  expect(await roundAll(T0 + 2 * MIN, 3)).toBeNull();
});

it("a card forgotten at a round's end doesn't lead the next round (§10 #127)", async () => {
  // Rounds back to back: twelve new phrases, the first round's last card forgotten (Again: the
  // 1-minute step, due ~1 minute after the round ends), the next round started at once.
  for (let i = 0; i < 12; i++) await queued(`词${i}`, `word ${i}`, 20 - i);
  const id = await startRound(db, clock(T0));
  const cards = (await getRound(db, id!, clock(T0)))!.cards;
  expect(cards).toHaveLength(10);
  for (const [k, c] of cards.entries()) {
    await gradeCard(
      db,
      {
        roundId: id!,
        cardId: c.cardId,
        grade: k === cards.length - 1 ? 1 : 3,
        source: "session",
        durationMs: 5000,
      },
      clock(T0 + (k + 1) * 10_000),
    );
  }
  await finishRound(db, id!, clock(T0 + 110_000));
  const forgotten = cards.at(-1)!.english;

  // Before §10 #127 it was the next round's first card, seconds later. Now its step (~45 s left,
  // 3 cards' worth) doesn't fit behind the two new cards left, so it waits.
  const next = await roundAll(T0 + 115_000, 3);
  expect(next).toEqual(["word 10", "word 11"]);
  // With nothing else left tonight, it's shown on its own.
  expect(await roundAll(T0 + 3 * MIN, 3)).toEqual([forgotten]);
});
