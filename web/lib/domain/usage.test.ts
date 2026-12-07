// A term's usage tags and example labels (extract_turn.v9, DESIGN §4.6 step 3b, §10 #120).
import { describe, expect, it } from "vitest";
import {
  checkUsage,
  cleanLabel,
  containsTerm,
  labelText,
  parseSplit,
  showsUsage,
  usageChips,
  USAGE_NOTES,
} from "./usage";

describe("parseSplit", () => {
  it("is the number of characters before the bar, when the halves rebuild the term", () => {
    expect(parseSplit("下雨", "下|雨")).toBe(1);
    expect(parseSplit("睡午觉", "睡|午觉")).toBe(1);
    expect(parseSplit("帮忙", "帮|忙")).toBe(1);
  });
  it("is null for anything else", () => {
    expect(parseSplit("下雨", null)).toBeNull();
    expect(parseSplit("下雨", "下雨")).toBeNull();
    expect(parseSplit("下雨", "|下雨")).toBeNull();
    expect(parseSplit("下雨", "下|雪")).toBeNull();
    expect(parseSplit("洗澡", "洗|个|澡")).toBeNull();
  });
});

describe("containsTerm", () => {
  it("accepts the term as written, and a separable term split apart", () => {
    expect(containsTerm("外面下雨了", "下雨", null)).toBe(true);
    expect(containsTerm("今天下大雨", "下雨", null)).toBe(false);
    expect(containsTerm("今天下大雨", "下雨", 1)).toBe(true);
    expect(containsTerm("昨天下了一场雨", "下雨", 1)).toBe(true);
  });
  it("needs 1 to maxSplitGap characters between the halves, in order", () => {
    expect(containsTerm("下了一场很大的雨", "下雨", 1)).toBe(false);
    expect(containsTerm("雨下得很大", "下雨", 1)).toBe(false);
    expect(containsTerm("洗个澡吧", "洗澡", 1, { maxSplitGap: 1 })).toBe(true);
  });
});

describe("showsUsage", () => {
  it("separable: an example with the term split apart", () => {
    expect(showsUsage("separable", "下雨", 1, "今天下大雨")).toBe(true);
    expect(showsUsage("separable", "下雨", 1, "外面下雨了")).toBe(false);
    expect(showsUsage("separable", "下雨", null, "今天下大雨")).toBe(false);
  });
  it("complement: 得 or 不 inside the term", () => {
    expect(showsUsage("complement", "吃完", null, "我吃不完")).toBe(true);
    expect(showsUsage("complement", "吃完", null, "你吃得完吗")).toBe(true);
    expect(showsUsage("complement", "吃完", null, "吃完了")).toBe(false);
    expect(showsUsage("complement", "看见", null, "不看见")).toBe(false);
  });
  it("adjective: an example with 比 or 得", () => {
    expect(showsUsage("adjective", "冷", null, "今天比昨天冷")).toBe(true);
    expect(showsUsage("adjective", "冷", null, "冷得很")).toBe(true);
    expect(showsUsage("adjective", "冷", null, "天冷了")).toBe(false);
  });
  it("needs-preposition: 跟, 给, 向 or 对 before the verb", () => {
    expect(showsUsage("needs-preposition", "结婚", null, "她跟他结婚了")).toBe(true);
    expect(showsUsage("needs-preposition", "打电话", null, "给妈妈打电话")).toBe(true);
    expect(showsUsage("needs-preposition", "结婚", null, "结婚以后跟他住")).toBe(false);
    // Split apart still counts (跟他见了面).
    expect(showsUsage("needs-preposition", "见面", 1, "跟他见了面")).toBe(true);
  });
  it("soften: 一下 after the verb, or the verb doubled", () => {
    expect(showsUsage("soften", "等", null, "等一下")).toBe(true);
    expect(showsUsage("soften", "看", null, "你看看")).toBe(true);
    expect(showsUsage("soften", "看", null, "看一看")).toBe(true);
    expect(showsUsage("soften", "休息", null, "休息休息吧")).toBe(true);
    expect(showsUsage("soften", "散步", null, "去散散步")).toBe(true);
    expect(showsUsage("soften", "等", null, "一下就等好了")).toBe(false);
    expect(showsUsage("soften", "等", null, "等他")).toBe(false);
  });
});

describe("checkUsage", () => {
  const ex = ["外面下雨了", "今天下大雨"];
  it("keeps a tag an example shows, with the split for separable", () => {
    expect(checkUsage("下雨", ["separable"], 1, ex)).toEqual({
      usage: { tags: ["separable"], split: 1 },
      dropped: 0,
    });
  });
  it("drops tags no example shows, off-list tags and tags past the cap", () => {
    expect(checkUsage("下雨", ["separable", "soften", "idiom"], 1, ex)).toEqual({
      usage: { tags: ["separable"], split: 1 },
      dropped: 2,
    });
    expect(checkUsage("下雨", ["separable"], null, ex)).toEqual({ usage: null, dropped: 1 });
    expect(checkUsage("下雨", ["separable"], 1, ["外面下雨了"]).usage).toBeNull();
    expect(checkUsage("下雨", [], 1, ex)).toEqual({ usage: null, dropped: 0 });
  });
  it("keeps split only with separable", () => {
    expect(checkUsage("等", ["soften"], null, ["等一下"]).usage).toEqual({
      tags: ["soften"],
      split: null,
    });
  });
});

describe("labels", () => {
  it("are kept only from the fixed list, and read as the card shows them", () => {
    expect(cleanLabel("past")).toBe("past");
    expect(cleanLabel("Can/Can't")).toBe("can/can't");
    expect(cleanLabel("future")).toBeNull();
    expect(cleanLabel(null)).toBeNull();
    expect(labelText("how-long")).toBe("how long");
    expect(labelText("nope")).toBeNull();
  });
});

describe("usageChips", () => {
  it("shows the split on a separable chip, and the same note on every card", () => {
    const [chip] = usageChips("下雨", { tags: ["separable"], split: 1 });
    expect(chip).toMatchObject({ chip: "离合词 · 下…雨", note: USAGE_NOTES.separable.note });
    expect(usageChips("洗澡", { tags: ["separable"], split: 1 })[0]!.note).toBe(chip!.note);
    expect(usageChips("等", { tags: ["soften"], split: null })[0]!.chip).toBe("一下");
  });
  it("is empty without usage, and skips unknown tags", () => {
    expect(usageChips("尿布", null)).toEqual([]);
    expect(usageChips("尿布", { tags: ["idiom"], split: null })).toEqual([]);
  });
});
