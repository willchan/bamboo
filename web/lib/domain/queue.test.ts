import { describe, expect, it } from "vitest";
import { config } from "../config";
import { parseFrequencies } from "./frequency";
import {
  baseScore,
  effectiveScore,
  frequencyPoints,
  isLong,
  orderQueue,
  planMerge,
  planReextract,
  recheckedUsage,
  rescored,
  type ReextractPhrase,
  type ScoreInput,
  type ValidItem,
} from "./queue";

// A stand-in word list, so the weights are tested apart from the bundled data: 宝宝 is common
// (Zipf 4.5), 泡打粉 at the pivot (3.5), 围兜 rare (2.0); anything else is unknown (1.5).
const FREQ = parseFrequencies("45\t宝宝 洗澡\n35\t泡打粉 高压锅\n20\t围兜");

const base: ScoreInput = {
  kind: "term",
  turnKind: null,
  heardAs: null,
  askedCount: 1,
  usefulness: null,
  tags: [],
  hanziKey: "泡打粉",
};
const score = (o: Partial<ScoreInput>) => baseScore({ ...base, ...o }, config.rank, FREQ);

describe("baseScore", () => {
  it("weights the kind", () => {
    expect(score({})).toBe(1);
    // Frames are retired (H2b, §10 #77): no kind weight.
    expect(score({ kind: "frame" })).toBe(0);
    // A say turn's sentence is what Will asked for (§10 #66).
    expect(score({ kind: "sentence" })).toBe(2);
  });

  it("weights the source turn", () => {
    expect(score({ turnKind: "decode" })).toBe(3);
    expect(score({ turnKind: "say" })).toBe(2);
    expect(score({ turnKind: "errand" })).toBe(-2);
    expect(score({ turnKind: "other" })).toBe(0);
  });

  it("adds heard_as, asking again and usefulness", () => {
    expect(score({ heardAs: "podafen" })).toBe(2);
    expect(score({ askedCount: 3 })).toBe(7);
    expect(score({ usefulness: 5 })).toBe(4);
    expect(score({ usefulness: 1 })).toBe(-2);
    expect(score({ usefulness: 3 })).toBe(1);
  });

  it("adds how common the phrase's words are, clamped", () => {
    expect(score({ hanziKey: "宝宝" })).toBe(1 + 1.5 * 1);
    expect(score({ hanziKey: "围兜" })).toBe(1 - 1.5 * 1.5);
    // Unknown (Zipf 1.5): 2 below the pivot, the clamp.
    expect(score({ hanziKey: "拍嗝" })).toBe(1 - 1.5 * 2);
    // Tags no longer score by themselves …
    expect(score({ tags: ["household", "food"] })).toBe(1);
    // … but baby, feeding and toddler words aren't penalized for rarity.
    expect(score({ hanziKey: "拍嗝", tags: ["baby"] })).toBe(1);
    expect(score({ hanziKey: "宝宝", tags: ["baby"] })).toBe(2.5);
  });

  it("penalizes length only past the long threshold (20 key characters)", () => {
    // 16, all common: a typical short sentence from Gemini isn't penalized (§10 #66).
    const short = "宝宝".repeat(7) + "洗澡";
    expect(score({ hanziKey: short, kind: "sentence" })).toBeCloseTo(2 + 1.5);
    const long = "宝宝".repeat(11) + "洗澡"; // 24
    expect(score({ hanziKey: long, kind: "sentence" })).toBeCloseTo(2 + 1.5 - 0.2 * 4);
    expect(config.rank.lengthFreeChars).toBe(config.phrase.longChars);
  });

  it("combines everything (DESIGN §4.6 formula)", () => {
    const p: ScoreInput = {
      kind: "sentence",
      turnKind: "decode",
      heardAs: "gaoyaguo",
      askedCount: 2,
      usefulness: 4,
      tags: ["food"],
      hanziKey: "高压锅",
    };
    expect(baseScore(p, config.rank, FREQ)).toBe(2 + 2 + 1 + 3 + 1.5 + 0);
  });

  it("uses the weights it is given", () => {
    const rank = { ...config.rank, heardAs: 10 };
    expect(baseScore({ ...base, heardAs: "x" }, rank, FREQ)).toBe(11);
  });

  it("scores with the bundled word list by default", () => {
    // 不要 is everyday Mandarin (Zipf 5.7): the clamp's full +2.
    expect(frequencyPoints({ kind: "term", tags: [], hanziKey: "不要" })).toBe(3);
    expect(baseScore({ ...base, hanziKey: "不要" })).toBe(4);
  });

  it("gives no frequency points without hanzi", () => {
    expect(frequencyPoints({ kind: "term", tags: [], hanziKey: "abc" }, config.rank, FREQ)).toBe(0);
  });
});

describe("rescored", () => {
  it("returns only phrases whose stored score is out of date", () => {
    const fresh = { ...base, id: "a", baseScore: 1 };
    const stale = { ...base, id: "b", hanziKey: "宝宝", baseScore: 9 };
    expect(rescored([fresh, stale], config.rank, FREQ)).toEqual([{ id: "b", baseScore: 2.5 }]);
  });
});

describe("isLong", () => {
  it("flags keys over 20 characters", () => {
    expect(isLong("一".repeat(20))).toBe(false);
    expect(isLong("一".repeat(21))).toBe(true);
  });
});

const WEEK = 7 * 24 * 3600 * 1000;
const NOW = new Date("2026-06-01T12:00:00Z").getTime();

describe("effectiveScore", () => {
  it("decays 0.25 per week since last asked", () => {
    expect(effectiveScore({ baseScore: 4, lastAskedAt: NOW }, NOW)).toBe(4);
    expect(effectiveScore({ baseScore: 4, lastAskedAt: NOW - 2 * WEEK }, NOW)).toBe(3.5);
    expect(effectiveScore({ baseScore: 4, lastAskedAt: NOW - WEEK / 2 }, NOW)).toBe(3.88);
    // A future timestamp never boosts.
    expect(effectiveScore({ baseScore: 4, lastAskedAt: NOW + WEEK }, NOW)).toBe(4);
  });
});

describe("orderQueue", () => {
  const entry = (id: string, o: Partial<Parameters<typeof orderQueue>[0][number]> = {}) => ({
    id,
    pinned: false,
    pinnedAt: null,
    baseScore: 1,
    lastAskedAt: NOW,
    createdAt: NOW,
    ...o,
  });

  it("puts pinned first, newest pin first", () => {
    const order = orderQueue(
      [
        entry("high", { baseScore: 9 }),
        entry("pinOld", { pinned: true, pinnedAt: NOW - 1000, baseScore: 0 }),
        entry("pinNew", { pinned: true, pinnedAt: NOW, baseScore: -5 }),
      ],
      NOW,
    );
    expect(order.map((e) => e.id)).toEqual(["pinNew", "pinOld", "high"]);
    expect(order.map((e) => e.rank)).toEqual([1, 2, 3]);
  });

  // H2b (DESIGN §10 #79): freshest first, whatever the score.
  it("then puts the most recently asked first, above a higher score", () => {
    const order = orderQueue(
      [
        entry("oldHigh", { baseScore: 9, lastAskedAt: NOW - 12 * WEEK }),
        entry("fresh", { baseScore: -3 }),
        entry("mid", { baseScore: 4, lastAskedAt: NOW - 4 * WEEK }),
        entry("pin", { pinned: true, pinnedAt: NOW - WEEK, lastAskedAt: NOW - 20 * WEEK }),
      ],
      NOW,
    );
    expect(order.map((e) => e.id)).toEqual(["pin", "fresh", "mid", "oldHigh"]);
  });

  it("breaks a tie in freshness by effective score", () => {
    const order = orderQueue(
      [
        entry("low", { baseScore: 1, createdAt: NOW }),
        entry("high", { baseScore: 4, createdAt: NOW - 10 }),
        entry("mid", { baseScore: 2.5 }),
      ],
      NOW,
    );
    expect(order.map((e) => [e.id, e.effectiveScore])).toEqual([
      ["high", 4],
      ["mid", 2.5],
      ["low", 1],
    ]);
  });

  it("breaks ties by newest", () => {
    const order = orderQueue(
      [entry("older", { createdAt: NOW - 10 }), entry("newer", { createdAt: NOW })],
      NOW,
    );
    expect(order.map((e) => e.id)).toEqual(["newer", "older"]);
  });

  it("orders pins with a missing pin time last among pins", () => {
    const order = orderQueue(
      [entry("a", { pinned: true, pinnedAt: null }), entry("b", { pinned: true, pinnedAt: 5 })],
      NOW,
    );
    expect(order.map((e) => e.id)).toEqual(["b", "a"]);
  });
});

describe("planReextract", () => {
  const NOW = 1_000_000;
  const phrase = (o: Partial<ReextractPhrase>): ReextractPhrase => ({
    id: "p",
    status: "queued",
    kind: "term",
    hanzi: "泡打粉",
    hanziKey: "泡打粉",
    english: "baking soda",
    note: "old note",
    introducedAt: null,
    askedCount: 1,
    lastAskedImportId: "i1",
    heardAs: null,
    examples: [],
    usefulness: 5,
    turnKind: "say",
    tags: [],
    flags: [],
    pinned: false,
    sourceTurnId: "t1",
    ...o,
  });
  const item = (o: Partial<ValidItem>): ValidItem => ({
    kind: "term",
    hanzi: "泡打粉",
    hanziKey: "泡打粉",
    english: "baking powder",
    note: null,
    heardAs: null,
    examples: [],
    pinyin: null,
    usefulness: 3,
    tags: ["cooking"],
    breakdown: null,
    flags: [],
    ...o,
  });
  const plan = (items: ValidItem[], phrases: ReextractPhrase[]) =>
    planReextract(
      "t1",
      { turnKind: "errand", items },
      new Map(phrases.map((p) => [p.hanziKey, p])),
      phrases.filter((p) => p.sourceTurnId === "t1"),
      NOW,
    );

  it("§10 #120: a re-run with examples brings its usage; without, the stored one stays", () => {
    const stored = { tags: ["separable"], split: 1 };
    const p = phrase({
      hanzi: "下雨",
      hanziKey: "下雨",
      examples: [{ hanzi: "今天下大雨", english: null, turn_id: "t1" }],
      usage: stored,
    });
    const it0 = { hanzi: "下雨", hanziKey: "下雨" };
    const none = plan([item({ ...it0, examples: [], usage: null })], [p]);
    expect(none.merges[0]!.patch.usage).toEqual(stored);
    const plain = plan(
      [item({ ...it0, examples: [{ hanzi: "外面下雨了", english: null }], usage: null })],
      [p],
    );
    expect(plain.merges[0]!.patch.usage).toBeNull();
  });

  it("creates items with no phrase yet", () => {
    const out = plan([item({})], []);
    expect(out).toEqual({ create: [item({})], merges: [], dropped: [], reported: [] });
  });

  it("revives an expired phrase it picks again, and refreshes the ratings of its own turn", () => {
    const out = plan([item({})], [phrase({ status: "expired" })]);
    expect(out.merges).toHaveLength(1);
    expect(out.merges[0]).toMatchObject({
      id: "p",
      revived: true,
      patch: { status: "queued", usefulness: 3, turnKind: "errand", tags: ["cooking"] },
    });
    // Not "asked again": the patch never touches asked_count or last_asked_*.
    expect(Object.keys(out.merges[0]!.patch)).not.toContain("askedCount");
    expect(Object.keys(out.merges[0]!.patch)).not.toContain("lastAskedAt");
  });

  it("brings an expired, once-introduced phrase back to active", () => {
    const out = plan([item({})], [phrase({ status: "expired", introducedAt: 5 })]);
    expect(out.merges[0]!.patch.status).toBe("active");
  });

  it("leaves a dropped phrase dropped, and an active one's ratings alone", () => {
    const dropped = plan([item({})], [phrase({ status: "dropped" })]).merges[0]!;
    expect(dropped).toMatchObject({ revived: false, patch: { status: "dropped" } });
    const active = plan(
      [item({ examples: [{ hanzi: "放泡打粉。", english: null }] })],
      [phrase({ status: "active", introducedAt: 5 })],
    ).merges[0]!;
    expect(active.patch).toMatchObject({ status: "active", usefulness: 5, turnKind: "say" });
    expect(active.patch.examples).toEqual([{ hanzi: "放泡打粉。", english: null, turn_id: "t1" }]);
  });

  it("keeps another turn's ratings on a phrase it picks again", () => {
    const out = plan([item({})], [phrase({ sourceTurnId: "t0", heardAs: "podafen" })]);
    expect(out.merges[0]!.patch).toMatchObject({
      status: "queued",
      usefulness: 5,
      turnKind: "say",
      tags: [],
      heardAs: "podafen",
    });
  });

  it("drops this turn's plain queued phrases it no longer picks, and reports the rest", () => {
    const out = plan(
      [item({})],
      [
        phrase({}),
        phrase({ id: "frag", hanziKey: "连" }),
        phrase({ id: "pin", hanziKey: "粉", pinned: true }),
        phrase({ id: "twice", hanziKey: "面粉", askedCount: 2 }),
        phrase({ id: "learning", hanziKey: "面", status: "active", introducedAt: 5 }),
        phrase({ id: "learning2", hanziKey: "面条", status: "active", askedCount: 3 }),
        phrase({ id: "gone", hanziKey: "放", status: "expired" }),
        phrase({ id: "removed", hanziKey: "放下", status: "dropped", pinned: true }),
        phrase({ id: "other", hanziKey: "糖", sourceTurnId: "t0" }),
        phrase({ id: "otherActive", hanziKey: "盐", sourceTurnId: "t0", status: "active" }),
      ],
    );
    expect(out.dropped).toEqual(["frag"]);
    expect(out.reported).toEqual(["pin", "twice", "learning", "learning2"]);
  });

  it.each(["queued", "active", "dropped", "expired"] as const)(
    "refreshes English, note and breakdown on a %s phrase it picks",
    (status) => {
      const breakdown = {
        parts: [
          { hanzi: "泡打", gloss: "puff" },
          { hanzi: "粉", gloss: "powder" },
        ],
        meaning: "baking powder",
      };
      const p = phrase({
        status,
        introducedAt: status === "queued" ? null : 5,
        breakdown: null,
      });
      const m = plan([item({ note: "for baking", breakdown, pinyin: ["pào", "dǎ", "fěn"] })], [p])
        .merges[0]!;
      expect(m.patch).toMatchObject({
        english: "baking powder",
        note: "for baking",
        breakdown,
        unpickedAt: null,
      });
      expect(m.gemini).toEqual(["pào", "dǎ", "fěn"]);
      // A dropped phrase stays dropped; an expired one comes back (it had been introduced).
      expect(m.patch.status).toBe(status === "expired" ? "active" : status);
      // Never the hanzi, the cards or their FSRS state: the patch has no such columns.
      for (const k of ["hanzi", "hanziKey", "kind", "askedCount", "lastAskedAt", "introducedAt"]) {
        expect(Object.keys(m.patch)).not.toContain(k);
      }
    },
  );

  it("keeps the old breakdown when the new one is missing or doesn't fit the phrase's hanzi", () => {
    const old = { parts: [{ hanzi: "泡打粉", gloss: "baking powder" }], meaning: "baking powder" };
    const p = phrase({ breakdown: old });
    expect(plan([item({})], [p]).merges[0]!.patch.breakdown).toEqual(old);
    const wrong = { parts: [{ hanzi: "泡", gloss: "bubble" }], meaning: "x" };
    expect(plan([item({ breakdown: wrong })], [p]).merges[0]!.patch.breakdown).toEqual(old);
    expect(plan([item({})], [phrase({})]).merges[0]!.patch.breakdown).toBeNull();
  });

  it("passes Gemini's reading to the pinyin merge, or leaves the pinyin alone without one", () => {
    // No reading (Ollama, a promoted sentence): the pinyin is left as it is.
    expect(plan([item({})], [phrase({})]).merges[0]!.gemini).toBeNull();
    // Same key, different punctuation: the reading still lines up.
    const s = phrase({ kind: "sentence", hanzi: "加水吗？", hanziKey: "加水吗" });
    const m = plan(
      [
        item({
          kind: "sentence",
          hanzi: "加水吗",
          hanziKey: "加水吗",
          pinyin: ["jiā", "shuǐ", "ma"],
        }),
      ],
      [s],
    ).merges[0]!;
    expect(m.gemini).toEqual(["jiā", "shuǐ", "ma"]);
  });
});

describe("usage after a merge or re-run (§10 #120)", () => {
  const split = (hanzi: string) => ({ hanzi, english: null, turn_id: null });
  const base = {
    status: "queued" as const,
    kind: "term" as const,
    hanziKey: "下雨",
    introducedAt: null,
    askedCount: 1,
    lastAskedImportId: "i1",
    heardAs: null,
    usefulness: 3,
    turnKind: "say" as const,
    tags: [],
    flags: [],
  };

  it("recheckedUsage keeps only tags the examples still show", () => {
    const u = { tags: ["separable"], split: 1 };
    expect(recheckedUsage("下雨", [u], [split("今天下大雨")])).toEqual(u);
    expect(recheckedUsage("下雨", [u], [split("外面下雨了")])).toBeNull();
    expect(recheckedUsage("下雨", [null, u], [split("今天下大雨")])).toEqual(u);
    expect(recheckedUsage("下雨", [null], [split("今天下大雨")])).toBeNull();
  });

  it("planMerge: a later import's tag joins the stored one, checked on the merged examples", () => {
    const p = {
      ...base,
      examples: [split("外面下雨了")],
      usage: null,
    };
    const plan = planMerge(
      p,
      {
        heardAs: null,
        flags: [],
        examples: [{ hanzi: "今天下大雨", english: null }],
        usage: { tags: ["separable"], split: 1 },
      },
      { importId: "i2", turnId: "t2", now: 1 },
    );
    expect(plan.patch.usage).toEqual({ tags: ["separable"], split: 1 });
    expect(plan.patch.examples).toHaveLength(2);
  });
});
