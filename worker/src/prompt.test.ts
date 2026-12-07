import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXAMPLE_LABELS, PHRASE_TAGS, USAGE_TAGS, sharedConfig } from "@bamboo/shared";
import { describe, expect, it } from "vitest";
import { fill, loadPrompt, parsePrompt, repairMessage, replyForModel, userMessage } from "./prompt";
import { fixtureTurns } from "./test-fakes";

const FILE = (n: string) =>
  `<!-- note ${n} -->\n<!-- system -->\nS${n}\n<!-- user -->\nU {{user_text}}\n<!-- repair -->\nR {{errors}}\n`;

describe("prompt files", () => {
  it("the shipped prompt loads as extract_turn.v9 with all three parts", () => {
    const p = loadPrompt();
    expect(p.version).toBe("extract_turn.v9");
    expect(p.system).toContain("turn_kind");
    expect(p.user).toContain("{{user_text}}");
    expect(p.user).toContain("{{reply_text}}");
    expect(p.user).toContain("{{conversation_title}}");
    expect(p.repair).toContain("{{errors}}");
    // The comment header is not part of the system message.
    expect(p.system).not.toContain("Never edit a released version");
  });

  it("every Gemini prompt carries the privacy rules (DESIGN §5.5.8)", () => {
    const v4 = loadPrompt().system;
    expect(v4).toMatch(/Never put a person's name in a card/u);
    for (const role of ["宝宝", "孩子", "阿姨", "月嫂", "妈妈"]) expect(v4).toContain(role);
    expect(v4).toMatch(/No personal health specifics/u);
    expect(v4).toContain("胀气");
    // H3: a breakdown's glosses and note are English only.
    expect(v4).toMatch(/English only\*\*: never quote Chinese/u);
    expect(v4).not.toMatch(/frame/iu);
    // v7: examples are written, short, and as many as the kind of word needs (§10 #103); every
    // example has English; items are still copied exactly.
    expect(v4).toMatch(/\*\*Write them yourself\*\*/u);
    // v9: one or two for an untagged word, up to four for a tagged one (§10 #120).
    expect(v4).toMatch(/\*\*one or two\*\* for a word with no `usage` tag/u);
    expect(v4).toMatch(/for a tagged word, \*\*up to four\*\*/u);
    expect(v4).toMatch(/Never two that reword each other/u);
    expect(v4).toMatch(/short English translation as `english`/u);
    expect(v4).toMatch(/Never write an item that is not in the turn/u);
    // v8: each example has its own reading (§10 #107).
    expect(v4).toMatch(/Each example has its own `pinyin`/u);
    for (const name of ["pinyin_reading", "pinyin_referee"]) {
      const p = loadPrompt(name);
      expect(p.version).toBe(`${name}.v2`);
      expect(p.user).toContain("{{context}}");
      expect(p.system).toMatch(/Never a person's name/u);
      expect(p.user).toContain("{{hanzi}}");
    }
    expect(loadPrompt("pinyin_referee").user).toContain("{{disputes}}");
  });

  it("v9 lists exactly the contract's usage tags and example labels (§10 #120)", () => {
    const sys = loadPrompt().system;
    for (const t of USAGE_TAGS) expect(sys).toContain(`- \`${t}\`:`);
    const line = /thing it shows, from: ([^.]+)\./u.exec(sys);
    expect(line?.[1]?.split(/,\s*/u)).toEqual([...EXAMPLE_LABELS]);
    // The motivating problem is stated in the prompt.
    expect(sys).toContain("下雨了 (not 下了雨)");
  });

  it("lists exactly the engine's tags", () => {
    const line = /`tags`:[\s\S]*?list, never any other word: ([^.]+)\./u.exec(loadPrompt().system);
    expect(line?.[1]?.split(/,\s*/u)).toEqual([...PHRASE_TAGS]);
  });

  it("the highest version wins (numerically)", () => {
    const dir = mkdtempSync(join(tmpdir(), "bamboo-prompts-"));
    for (const n of ["1", "2", "10"]) writeFileSync(join(dir, `extract_turn.v${n}.md`), FILE(n));
    writeFileSync(join(dir, "extract_turn.v3.md.bak"), FILE("bak"));
    writeFileSync(join(dir, "other.v99.md"), FILE("99"));
    const p = loadPrompt("extract_turn", dir);
    expect(p.version).toBe("extract_turn.v10");
    expect(p.system).toBe("S10");
    expect(() => loadPrompt("missing", dir)).toThrow(/no missing\.v<N>\.md/u);
  });

  it("refuses a file without a part", () => {
    expect(() => parsePrompt("x.v1", "<!-- system -->\nS\n<!-- user -->\nU\n")).toThrow(/repair/u);
  });
});

describe("messages", () => {
  const p = loadPrompt();

  it("fills placeholders once, leaving braces in the turn alone", () => {
    expect(fill("{{a}} {{b}} {{c}}", { a: "{{b}}", b: "x" })).toBe("{{b}} x {{c}}");
  });

  it("renders the turn, with stand-ins for a missing title or prompt", () => {
    const paste = fixtureTurns.find((t) => t.turn_id === "fx-paste-1")!;
    const m = userMessage(p, paste);
    expect(m).toContain("Conversation title: (none)");
    expect(m).toContain("not available");
    expect(m).toContain("今天外面太冷了");
    expect(m).not.toMatch(/\{\{\w+\}\}/u);
    expect(repairMessage(p, "- items.0: bad")).toContain("- items.0: bad");
  });

  it("cuts a very long reply for the model (by characters, not UTF-16 units)", () => {
    const max = sharedConfig.worker.maxReplyCharsForModel;
    expect(replyForModel("好".repeat(max))).toBe("好".repeat(max));
    const cut = replyForModel("𠀀".repeat(max + 5));
    expect([...cut.split("\n")[0]!]).toHaveLength(max);
    expect(cut).toMatch(/reply cut here/u);
  });
});
