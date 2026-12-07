// Pure capture rules (DESIGN §4.6–4.7, §5.1, §5.3). The routes test covers them end to end.
import { describe, expect, it } from "vitest";
import { config } from "../config";
import { importSummary, PUBLIC_LINK_NOTE, workerStatus, type NextUpPhrase } from "./imports";
import { computePinyin, overrideFromEdits } from "./pinyin";
import { isLeaseExpired, isStaleAttempt, leaseExpiresAt, statusAfterFailure } from "./jobs";
import {
  englishNote,
  frequencyPoints,
  isLearnableExample,
  mergeExamples,
  occursVerbatim,
  planMerge,
  turnTextKey,
  validateExtraction,
  type ExistingPhrase,
} from "./queue";

const MIN = 60_000;
const DAY = 24 * 60 * MIN;

describe("occursVerbatim", () => {
  const key = turnTextKey({ userText: "q", replyText: "阿姨，您是说要加水吗？用高压锅。" });

  it("needs Chinese, copied from the turn", () => {
    expect(occursVerbatim("高压锅", "term", key)).toBe(true);
    expect(occursVerbatim("高 压 锅！", "term", key)).toBe(true);
    expect(occursVerbatim("电饭煲", "term", key)).toBe(false);
    expect(occursVerbatim("pressure", "term", key)).toBe(false);
  });

  it("lets a frame's slot (… or ...) stand for anything, in order", () => {
    expect(occursVerbatim("阿姨，您是说…吗？", "frame", key)).toBe(true);
    expect(occursVerbatim("您是说...吗", "frame", key)).toBe(true);
    expect(occursVerbatim("吗…您是说", "frame", key)).toBe(false);
    // Only frames get the slot: a sentence with … must match whole.
    expect(occursVerbatim("您是说…吗", "sentence", key)).toBe(false);
    expect(occursVerbatim("…", "frame", key)).toBe(false);
  });
});

describe("validateExtraction: a say turn's sentence from a term's example (§4.6, §10 #67)", () => {
  const turn = {
    userText: "how do I ask the nanny to give the baby a bath",
    replyText:
      "你可以说：“阿姨，麻烦您今天晚上给宝宝洗个澡。”简单一点：“给宝宝洗澡吧。”洗澡 = bath.",
  };
  const term = (hanzi: string, ex: string | null, english: string | null = "an example") => ({
    kind: "term" as const,
    hanzi,
    english: "a word",
    note: null,
    heard_as: null,
    example: ex === null ? null : { hanzi: ex, english },
    usefulness: 4,
    tags: ["baby"],
  });

  it("promotes the shortest example to the sentence the model left out", () => {
    const v = validateExtraction(turn, {
      turn_kind: "say",
      items: [
        term(
          "麻烦您",
          "阿姨，麻烦您今天晚上给宝宝洗个澡。",
          "Auntie, please bathe the baby tonight.",
        ),
        term("宝宝", "给宝宝洗澡吧。", "Let's give the baby a bath."),
      ],
    });
    expect(v.sentencePromoted).toBe(1);
    expect(v.items.at(-1)).toEqual({
      kind: "sentence",
      hanzi: "给宝宝洗澡吧。",
      hanziKey: "给宝宝洗澡吧",
      english: "Let's give the baby a bath.",
      note: null,
      heardAs: null,
      examples: [],
      usefulness: 4,
      pinyin: null,
      tags: ["baby"],
      breakdown: null,
      flags: ["from_example"],
    });
  });

  it("doesn't when the model gave a sentence, the turn isn't say, or no example has English", () => {
    const sentence = { ...term("给宝宝洗澡吧", null), kind: "sentence" as const };
    const ex = term("宝宝", "给宝宝洗澡吧。");
    const promoted = (r: Parameters<typeof validateExtraction>[1]) =>
      validateExtraction(turn, r).sentencePromoted;
    expect(promoted({ turn_kind: "say", items: [sentence, ex] })).toBe(0);
    expect(promoted({ turn_kind: "decode", items: [ex] })).toBe(0);
    expect(promoted({ turn_kind: "say", items: [term("宝宝", "给宝宝洗澡吧。", null)] })).toBe(0);
    expect(promoted({ turn_kind: "say", items: [term("洗澡", null)] })).toBe(0);
    // An example that is just the term isn't a sentence.
    expect(promoted({ turn_kind: "say", items: [term("洗澡", "洗澡")] })).toBe(0);
    expect(
      validateExtraction(
        turn,
        { turn_kind: "say", items: [ex] },
        { ...config.extraction, promoteExampleSentence: false },
      ).sentencePromoted,
    ).toBe(0);
  });
});

describe("validateExtraction", () => {
  const item = {
    kind: "sentence" as const,
    hanzi: "该洗澡了",
    english: " Bath time ",
    addressee: " toddler ", // extract_turn.v1 still sends it: accepted and ignored
    note: " Said to a small child ",
    heard_as: "",
    example: { hanzi: "该洗澡了", english: null },
    usefulness: 4,
    tags: [" Baby ", "baby", ""],
  };

  it("keeps an English note and drops one with Chinese in it", () => {
    const turn = { userText: "how do I say bath time", replyText: "该洗澡了！" };
    const note = (n: string | null | undefined) =>
      validateExtraction(turn, { turn_kind: "say", items: [{ ...item, note: n }] }).items[0]!.note;
    expect(note("Polite, to an adult")).toBe("Polite, to an adult");
    expect(note("Polite: use 您")).toBeNull();
    expect(note("  ")).toBeNull();
    expect(note(undefined)).toBeNull();
    expect(englishNote(null)).toBeNull();
  });

  it("cleans fields and ignores examples on non-terms", () => {
    const v = validateExtraction(
      { userText: "how do I say bath time", replyText: "该洗澡了！" },
      { turn_kind: "say", items: [item] },
    );
    expect(v.items).toEqual([
      {
        kind: "sentence",
        hanzi: "该洗澡了",
        hanziKey: "该洗澡了",
        english: "Bath time",
        note: "Said to a small child",
        heardAs: null,
        examples: [],
        usefulness: 4,
        pinyin: null,
        tags: ["baby"],
        breakdown: null,
        usage: null,
        flags: [],
      },
    ]);
  });

  it("matches heard_as ignoring case and spaces", () => {
    const v = validateExtraction(
      { userText: "she said Gao Ya Guo", replyText: "高压锅" },
      {
        turn_kind: "decode",
        items: [{ ...item, kind: "term", hanzi: "高压锅", heard_as: "gaoyaguo", example: null }],
      },
    );
    expect(v.items[0]!.heardAs).toBe("gaoyaguo");
    expect(v.heardAsDropped).toBe(0);
  });

  // Regression: the model invented tags off the prompt's list ("clothes") and returned six for
  // one item, and both were stored as-is.
  it("keeps only tags from the fixed list, at most three, and counts the rest", () => {
    const v = validateExtraction(
      { userText: "how do I say bath time", replyText: "该洗澡了！" },
      {
        turn_kind: "say",
        items: [
          {
            ...item,
            tags: ["Clothes", "baby", "toddler", "clothing", "household", "time", "family"],
          },
        ],
      },
    );
    expect(v.items[0]!.tags).toEqual(["baby", "toddler", "household"]);
    expect(v.tagsDropped).toBe(4);
  });

  it("keeps an errand turn's first item and a say turn's first two terms", () => {
    const reply = "买酱油、生抽和老抽。该洗澡了！";
    const t = (hanzi: string, kind: "term" | "frame" | "sentence" = "term") => ({
      ...item,
      kind,
      hanzi,
      example: null,
    });
    // v3's caps (1 and 2), to test the rule; the loosened defaults are tested below.
    const caps = { ...config.extraction, errandMaxItems: 1, sayMaxTerms: 2 };
    const errand = validateExtraction(
      { userText: "what soy sauce", replyText: reply },
      { turn_kind: "errand", items: [t("酱油"), t("生抽"), t("老抽")] },
      caps,
    );
    expect(errand.items.map((i) => i.hanzi)).toEqual(["酱油"]);
    expect(errand.droppedOverCap).toBe(2);

    const say = validateExtraction(
      { userText: "how do I say", replyText: reply },
      {
        turn_kind: "say",
        items: [
          t("该洗澡了", "sentence"),
          t("酱油"),
          t("电饭煲"), // not in the turn: doesn't use up a slot
          t("生抽"),
          t("老抽"),
        ],
      },
      caps,
    );
    expect(say.items.map((i) => i.hanzi)).toEqual(["该洗澡了", "酱油", "生抽"]);
    expect(say.droppedOverCap).toBe(1);
    expect(say.droppedNotVerbatim).toBe(1);
  });

  // H2b (DESIGN §10 #77): frames are retired; an older prompt's or worker's frame is dropped and
  // counted, even when it's verbatim, and doesn't use up a cap's slot.
  it("drops frame items and counts them", () => {
    const reply = "阿姨，您是说要加水吗？买酱油。";
    const v = validateExtraction(
      { userText: "", replyText: reply },
      {
        turn_kind: "errand",
        items: [
          { ...item, kind: "frame", hanzi: "阿姨，您是说…吗？", example: null },
          { ...item, kind: "term", hanzi: "酱油", example: null },
        ],
      },
      { ...config.extraction, errandMaxItems: 1 },
    );
    expect(v.items.map((i) => i.hanzi)).toEqual(["酱油"]);
    expect(v.droppedFrame).toBe(1);
    expect(v.droppedNotVerbatim).toBe(0);
    expect(v.droppedOverCap).toBe(0);
  });

  it("H4's loosened defaults keep 3 errand items and 5 say terms", () => {
    expect(config.extraction).toMatchObject({ errandMaxItems: 3, sayMaxTerms: 5 });
    const reply = "买酱油、生抽、老抽、白糖和米醋，还有料酒。";
    const t = (hanzi: string) => ({ ...item, kind: "term" as const, hanzi, example: null });
    const all = ["酱油", "生抽", "老抽", "白糖", "米醋", "料酒"].map(t);
    const errand = validateExtraction(
      { userText: "", replyText: reply },
      { turn_kind: "errand", items: all },
    );
    expect(errand.items).toHaveLength(3);
    const say = validateExtraction(
      { userText: "", replyText: reply },
      { turn_kind: "say", items: all },
    );
    expect(say.items.filter((i) => i.kind === "term")).toHaveLength(5);
    expect(say.droppedOverCap).toBe(1);
  });

  it("keeps several verbatim examples per term (v4), dropping ones not in the turn", () => {
    const reply = "高压锅很好用。用高压锅煮饭。电饭煲也行。";
    const v = validateExtraction(
      { userText: "", replyText: reply },
      {
        turn_kind: "decode",
        items: [
          {
            ...item,
            kind: "term",
            hanzi: "高压锅",
            example: { hanzi: "高压锅很好用。", english: null },
            examples: [
              { hanzi: "高压锅很好用。", english: "Works well" },
              { hanzi: "用高压锅煮饭。", english: null },
              { hanzi: "用高压锅炖汤。", english: null }, // not in the turn
              { hanzi: "电饭煲也行。", english: null }, // doesn't contain the term
            ],
            pinyin: ["gāo", "yā", "guō"],
          },
        ],
      },
    );
    expect(v.items[0]!.examples.map((e) => e.hanzi)).toEqual(["高压锅很好用。", "用高压锅煮饭。"]);
    expect(v.items[0]!.pinyin).toEqual(["gāo", "yā", "guō"]);
    expect(v.examplesDropped).toBe(2);
    expect(v.items[0]!.flags).toEqual(["example_dropped"]);
  });

  it("drops an example that spells a word in Latin letters, keeping letter words like A菜", () => {
    const reply = "您说的“doujiao”是豆角吗？豆角要炒熟。B超看了。A菜和豆角都买了。";
    const v = validateExtraction(
      { userText: "", replyText: reply },
      {
        turn_kind: "decode",
        items: [
          {
            ...item,
            kind: "term",
            hanzi: "豆角",
            examples: [
              { hanzi: "您说的“doujiao”是豆角吗？", english: "Did you mean green beans?" },
              { hanzi: "豆角要炒熟。", english: "Cook beans through." },
              { hanzi: "A菜和豆角都买了。", english: null },
            ],
            pinyin: ["dòu", "jiǎo"],
          },
        ],
      },
    );
    expect(v.items[0]!.examples.map((e) => e.hanzi)).toEqual(["豆角要炒熟。", "A菜和豆角都买了。"]);
    expect(v.examplesDropped).toBe(1);
    expect(v.items[0]!.flags).toEqual(["example_dropped"]);
  });
});

describe("isLearnableExample", () => {
  it("tells romanization and English glosses from letter words", () => {
    expect(isLearnableExample("豆角要炒熟。")).toBe(true);
    expect(isLearnableExample("B超看了。")).toBe(true);
    expect(isLearnableExample("我们AA制吧。")).toBe(true);
    expect(isLearnableExample("去KTV唱歌。")).toBe(true);
    expect(isLearnableExample("您说的“doujiao”是豆角吗？")).toBe(false);
    expect(isLearnableExample("这个叫 dòujiǎo。")).toBe(false);
    expect(isLearnableExample("Doujiao 是豆角。")).toBe(false);
    expect(isLearnableExample("阿姨，您是说豆角（green beans）吗？")).toBe(false);
    expect(isLearnableExample("she may just call them 豆角")).toBe(false);
  });
});

describe("mergeExamples", () => {
  const ex = (hanzi: string) => ({ hanzi, english: null, turn_id: null });
  it("appends unless the key is there, keeping at most maxExamples", () => {
    expect(mergeExamples([ex("一")], ex("一！"))).toEqual([ex("一")]);
    expect(mergeExamples([ex("一")], null)).toEqual([ex("一")]);
    expect(mergeExamples([ex("一"), ex("二"), ex("三")], ex("四"), "", 3)).toHaveLength(3);
    expect(mergeExamples([ex("一"), ex("二"), ex("三"), ex("四")], ex("五"))).toHaveLength(
      config.phrase.maxExamples,
    );
    expect(mergeExamples([ex("一")], ex("二"), "", 5)).toHaveLength(2);
  });
  it("fills in a kept example's missing English from a matching one, never replacing English", () => {
    const en = (hanzi: string, english: string) => ({ hanzi, english, turn_id: "t2" });
    expect(mergeExamples([ex("一")], en("一！", "one"))).toEqual([
      { hanzi: "一", english: "one", turn_id: null },
    ]);
    expect(mergeExamples([en("一", "kept")], en("一", "new"))).toEqual([en("一", "kept")]);
    expect(mergeExamples([ex("一")], ex("一"))).toEqual([ex("一")]);
  });
});

describe("planMerge", () => {
  const p: ExistingPhrase = {
    status: "queued",
    kind: "sentence",
    hanziKey: "您是说吗",
    introducedAt: null,
    askedCount: 1,
    lastAskedImportId: "i0",
    heardAs: null,
    examples: [],
    usefulness: 3,
    turnKind: "say",
    tags: [],
    flags: ["long"],
  };
  const item = {
    heardAs: null,
    examples: [{ hanzi: "x", english: null }],
    flags: ["example_dropped"],
  };
  const ctx = { importId: "i1", turnId: "t1", now: 5 };

  it("bumps once per import and re-scores", () => {
    const plan = planMerge(p, item, ctx);
    expect(plan).toMatchObject({ bumped: true, revived: false, askedAgain: false });
    expect(plan.patch).toMatchObject({ askedCount: 2, lastAskedAt: 5, lastAskedImportId: "i1" });
    // sentence 2 + say 1 + asked again 3, plus how common 您是说 is.
    expect(plan.patch.baseScore).toBe(2 + 1 + 3 + frequencyPoints(p));
    // Sentences keep no examples; `long` is recomputed (this key is short).
    expect(plan.patch.examples).toEqual([]);
    expect(plan.patch.flags).toEqual(["example_dropped"]);

    const same = planMerge({ ...p, lastAskedImportId: "i1" }, item, ctx);
    expect(same.bumped).toBe(false);
    expect(same.patch.askedCount).toBe(1);
    expect(same.patch).not.toHaveProperty("lastAskedAt");
  });

  it("revives expired phrases: queued if never introduced, active (asked again) if they were", () => {
    expect(planMerge({ ...p, status: "expired" }, item, ctx)).toMatchObject({
      revived: true,
      askedAgain: false,
      patch: { status: "queued", droppedAt: null },
    });
    expect(planMerge({ ...p, status: "dropped", introducedAt: 1 }, item, ctx)).toMatchObject({
      revived: true,
      askedAgain: true,
      patch: { status: "active" },
    });
    // Not twice in one import.
    expect(
      planMerge({ ...p, status: "dropped", lastAskedImportId: "i1" }, item, ctx).patch.status,
    ).toBe("dropped");
  });

  it("flags long phrases", () => {
    const long = planMerge({ ...p, hanziKey: "一".repeat(25), flags: [] }, item, ctx);
    expect(long.patch.flags).toContain("long");
  });
});

describe("jobs", () => {
  it("leases, staleness, retries", () => {
    expect(leaseExpiresAt(0)).toBe(10 * MIN);
    expect(isStaleAttempt({ status: "leased", attempt: 2 }, 2)).toBe(false);
    expect(isStaleAttempt({ status: "leased", attempt: 2 }, 1)).toBe(true);
    expect(isStaleAttempt({ status: "queued", attempt: 2 }, 2)).toBe(true);
    expect(statusAfterFailure(2)).toBe("queued");
    expect(statusAfterFailure(3)).toBe("failed");
    expect(isLeaseExpired({ status: "leased", leaseExpiresAt: 5 }, 5)).toBe(true);
    expect(isLeaseExpired({ status: "leased", leaseExpiresAt: 6 }, 5)).toBe(false);
    expect(isLeaseExpired({ status: "queued", leaseExpiresAt: null }, 5)).toBe(false);
  });
});

describe("importSummary", () => {
  /** A synthetic phrase as stored: computed pinyin, no override. */
  const phrase = (hanzi: string, english: string): NextUpPhrase => ({
    hanzi,
    english,
    pinyin: computePinyin(hanzi),
    pinyinOverride: null,
  });
  const s = {
    kind: "pdf" as const,
    turnsNew: 1,
    phrasesNew: 1,
    phrasesAgain: 2,
    jobsFailed: 2,
    nextUp: [phrase("高压锅", "pressure cooker")],
  };
  it("reads naturally in the singular and plural", () => {
    expect(importSummary(s)).toBe(
      "✅ 1 new question → 1 phrase queued. Next up: 高压锅 gāo yā guō (pressure cooker).\n" +
        "🔁 2 phrases you'd asked about before are back in rotation.\n" +
        "⚠️ 2 questions couldn't be processed; Retry failed on the Imports page.",
    );
    expect(importSummary({ ...s, phrasesNew: 0, phrasesAgain: 0, jobsFailed: 0, nextUp: [] })).toBe(
      "✅ 1 new question → no new phrases.",
    );
    expect(
      importSummary({
        ...s,
        kind: "link",
        turnsNew: 0,
        phrasesAgain: 0,
        jobsFailed: 0,
        nextUp: [],
      }),
    ).toBe(`✅ Nothing new since last time.\n${PUBLIC_LINK_NOTE}`);
  });

  // Regression: Next up listed hanzi with English only, which Will can't read for new words.
  it("gives the pinyin of every phrase it lists", () => {
    const nextUp = [
      phrase("使劲", "straining"),
      phrase("拍嗝", "burp the baby"),
      phrase("别着急，慢慢来", "no rush, take your time"),
    ];
    const text = importSummary({ ...s, phrasesNew: 3, nextUp });
    for (const [p, py] of [
      [nextUp[0]!, "shǐ jìn"],
      [nextUp[1]!, "pāi gé"],
      [nextUp[2]!, "bié zháo jí màn màn lái"],
    ] as const) {
      expect(text).toContain(`${p.hanzi} ${py} (${p.english})`);
    }
    expect(text).toContain(
      "Next up: 使劲 shǐ jìn (straining), 拍嗝 pāi gé (burp the baby), 别着急，慢慢来",
    );
  });

  it("shows Will's pinyin overrides, as the PWA does", () => {
    const computed = computePinyin("我得走");
    const override = overrideFromEdits(computed, [null, "děi", null]);
    const text = importSummary({
      ...s,
      nextUp: [
        { hanzi: "我得走", english: "I have to go", pinyin: computed, pinyinOverride: override },
      ],
    });
    expect(text).toContain("我得走 wǒ děi zǒu (I have to go)");
  });

  it("keeps a frame's slot as … in both the hanzi and the pinyin", () => {
    const text = importSummary({ ...s, nextUp: [phrase("阿姨，您是说…吗？", "Do you mean …?")] });
    expect(text).toContain("阿姨，您是说…吗？ ā yí nín shì shuō … ma (Do you mean …?)");
  });

  it("names fewer Next-up phrases rather than pass Discord's limit or drop pinyin", () => {
    const nextUp = [phrase("高压锅", "pressure cooker"), phrase("泡打粉", "baking powder")];
    const full = importSummary({ ...s, nextUp });
    expect(full).toContain("泡打粉 pào dǎ fěn (baking powder)");
    const trimmed = importSummary({ ...s, nextUp }, full.length - 1);
    expect(trimmed).toContain("Next up: 高压锅 gāo yā guō (pressure cooker).");
    expect(trimmed).not.toContain("泡打粉");
    expect(trimmed.length).toBeLessThan(full.length);
    const none = importSummary({ ...s, nextUp }, 10);
    expect(none).not.toContain("Next up");
    expect(none.startsWith("✅ 1 new question → 1 phrase queued.\n")).toBe(true);
  });

  it("stays within Discord's 2000 characters with long phrases at the default count", () => {
    const long = "我们今天晚上先把宝宝的奶瓶洗干净然后再用开水烫一下".repeat(4);
    const nextUp = [0, 1, 2].map(() => phrase(long, "x".repeat(120)));
    const text = importSummary({ ...s, kind: "link", nextUp });
    expect(text.length).toBeLessThanOrEqual(2000);
    expect(text).toContain(
      `${long} ${computePinyin(long)
        .map(([, p]) => p)
        .join(" ")}`,
    );
  });
});

describe("workerStatus", () => {
  it("is quiet with nothing waiting, else online or offline by the last heartbeat", () => {
    expect(workerStatus(0, null, 0)).toEqual({ kind: "idle" });
    expect(workerStatus(2, 0, 10 * MIN)).toEqual({ kind: "online", waiting: 2 });
    expect(workerStatus(2, 0, 30 * MIN)).toEqual({ kind: "offline", waiting: 2, lastSeenAt: 0 });
    expect(workerStatus(2, null, 0)).toEqual({ kind: "offline", waiting: 2, lastSeenAt: null });
  });
});
