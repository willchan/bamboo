import { describe, expect, it } from "vitest";
import { phraseMatcher, pinyinSearchKey } from "./search";

const p = (
  hanzi: string,
  pinyin: [string, string | null][],
  english = "",
  heardAs: string | null = null,
) => ({
  hanziKey: hanzi,
  english,
  heardAs,
  pinyin,
});
const cheng = p("秤", [["秤", "chèng"]], "scale");
const nihao = p(
  "你好",
  [
    ["你", "nǐ"],
    ["好", "hǎo"],
  ],
  "hello",
);
const lv = p("绿", [["绿", "lǜ"]], "green");

describe("phraseMatcher (DESIGN §6)", () => {
  it("matches pinyin without tones: the 秤 bug", () => {
    expect(phraseMatcher("Cheng")(cheng)).toBe(true);
    expect(phraseMatcher("cheng4")(cheng)).toBe(true);
    expect(phraseMatcher("chèng")(cheng)).toBe(true);
    expect(phraseMatcher("chen")(cheng)).toBe(true);
  });
  it("matches across syllables, with or without spaces", () => {
    expect(phraseMatcher("nihao")(nihao)).toBe(true);
    expect(phraseMatcher("ni hao")(nihao)).toBe(true);
    expect(phraseMatcher("ni3hao3")(nihao)).toBe(true);
    expect(phraseMatcher("nǐ hǎo")(nihao)).toBe(true);
  });
  it("matches ü as u or v", () => {
    expect(phraseMatcher("lv")(lv)).toBe(true);
    expect(phraseMatcher("lu")(lv)).toBe(true);
  });
  it("still matches hanzi, English and heard-as; misses otherwise", () => {
    expect(phraseMatcher("好")(nihao)).toBe(true);
    expect(phraseMatcher("SCALE")(cheng)).toBe(true);
    expect(phraseMatcher("podafen")(p("秤", [["秤", "chèng"]], "scale", "podafen"))).toBe(true);
    expect(phraseMatcher("hao ni")(nihao)).toBe(false);
    expect(phraseMatcher("zzz")(cheng)).toBe(false);
    expect(phraseMatcher("  ")(cheng)).toBe(true);
  });
  it("pinyinSearchKey strips tones, digits, spaces", () => {
    expect(pinyinSearchKey("Nǐ hǎo, lǜ3")).toBe("nihaolu");
  });
});
