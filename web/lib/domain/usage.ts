// A term's usage (extract_turn.v9, DESIGN §4.6 step 3b, §5.5.4, §10 #120): how the word changes
// in use (下雨 → 下大雨, 吃完 → 吃不完, 跟他结婚). Gemini tags a term with up to two of
// `USAGE_TAGS` and labels its examples; the engine keeps a tag only when an example shows it, and
// the card back shows each kept tag as a chip that opens the tag's one static rule note.
import {
  EXAMPLE_LABELS,
  USAGE_TAGS,
  hanziKey,
  sharedConfig,
  type ExampleLabel,
  type UsageTag,
} from "@bamboo/shared";
import type { PhraseUsageJson } from "@bamboo/db";
import { config } from "../config";

export type UsageConfig = {
  maxSplitGap: number;
  complementMarkers: readonly string[];
  adjectiveMarkers: readonly string[];
  prepositions: readonly string[];
  softeners: readonly string[];
};

const chars = (s: string) => Array.from(s);

/**
 * Gemini's split point (`下|雨`) as the number of key characters before it, or null when it isn't
 * the term with one `|` strictly inside.
 */
export function parseSplit(termKey: string, split: string | null | undefined): number | null {
  if (!split) return null;
  const halves = split.split("|");
  if (halves.length !== 2) return null;
  const [a, b] = halves.map((h) => hanziKey(h));
  if (!a || !b || a + b !== termKey) return null;
  return chars(a).length;
}

/** Where `needle` occurs in `hay` (both as character arrays), at or after `from`; -1 if not. */
function indexOfChars(hay: string[], needle: string[], from = 0): number {
  outer: for (let i = from; i + needle.length <= hay.length; i++) {
    for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

/**
 * Where a separable term occurs split apart in an example: its first half, then 1 to `maxGap`
 * characters, then its second half (下大雨, 洗个澡). Null when it doesn't.
 */
function splitAt(
  ex: string[],
  term: string[],
  split: number,
  maxGap: number,
): { start: number } | null {
  const a = term.slice(0, split);
  const b = term.slice(split);
  for (let i = indexOfChars(ex, a); i >= 0; i = indexOfChars(ex, a, i + 1)) {
    const after = i + a.length;
    for (let gap = 1; gap <= maxGap; gap++) {
      if (indexOfChars(ex, b, after + gap) === after + gap) return { start: i };
    }
  }
  return null;
}

/**
 * Where the term starts in an example's key: as written, or, for a separable term with a valid
 * split point, split apart (下…雨). -1 when it isn't there.
 */
export function termStart(
  exKey: string,
  termKey: string,
  split: number | null,
  cfg: Pick<UsageConfig, "maxSplitGap"> = config.usage,
): number {
  const ex = chars(exKey);
  const term = chars(termKey);
  const at = indexOfChars(ex, term);
  if (at >= 0 || split === null) return at;
  return splitAt(ex, term, split, cfg.maxSplitGap)?.start ?? -1;
}

/** Whether an example contains the term, as written or (separable) split apart (§4.6 step 3). */
export const containsTerm = (
  exKey: string,
  termKey: string,
  split: number | null,
  cfg: Pick<UsageConfig, "maxSplitGap"> = config.usage,
): boolean => termStart(exKey, termKey, split, cfg) >= 0;

/** Whether one example (its key) shows the tag (§4.6 step 3b). */
export function showsUsage(
  tag: UsageTag,
  termKey: string,
  split: number | null,
  exKey: string,
  cfg: UsageConfig = config.usage,
): boolean {
  const ex = chars(exKey);
  const term = chars(termKey);
  const has = (s: string, from = 0) => indexOfChars(ex, chars(s), from) >= 0;
  switch (tag) {
    case "separable":
      return split !== null && splitAt(ex, term, split, cfg.maxSplitGap) !== null;
    case "complement":
      // 得 or 不 between two of the term's characters: 吃完 → 吃得完, 吃不完.
      for (let s = 1; s < term.length; s++)
        for (const m of cfg.complementMarkers)
          if (has([...term.slice(0, s), m, ...term.slice(s)].join(""))) return true;
      return false;
    case "adjective":
      return cfg.adjectiveMarkers.some((m) => has(m));
    case "needs-preposition": {
      const at = termStart(exKey, termKey, split, cfg);
      return at > 0 && cfg.prepositions.some((p) => ex.slice(0, at).includes(p));
    }
    case "soften": {
      const at = termStart(exKey, termKey, split, cfg);
      if (at >= 0 && cfg.softeners.some((s) => has(s, at))) return true;
      const v = term[0]!;
      // 看看, 休息休息, 散散步, 看一看.
      return has(termKey + termKey) || has(v + termKey) || has(`${v}一${v}`);
    }
  }
}

const KNOWN_TAGS: ReadonlySet<string> = new Set(USAGE_TAGS);
const KNOWN_LABELS: ReadonlySet<string> = new Set(EXAMPLE_LABELS);

/** An example's label if it's on the fixed list (`EXAMPLE_LABELS`), else null. */
export function cleanLabel(raw: string | null | undefined): ExampleLabel | null {
  const l = raw?.trim().toLowerCase();
  return l && KNOWN_LABELS.has(l) ? (l as ExampleLabel) : null;
}

/**
 * A term's usage tags kept by its examples (§4.6 step 3b): known tags, at most `maxUsageTags`,
 * each shown by at least one example; `separable` also needs a valid split point. Null when none
 * is left. `dropped` counts the tags removed.
 */
export function checkUsage(
  termKey: string,
  rawTags: readonly string[] | null | undefined,
  split: number | null,
  exampleKeys: readonly string[],
  cfg: UsageConfig = config.usage,
  max: number = sharedConfig.extraction.maxUsageTags,
): { usage: PhraseUsageJson | null; dropped: number } {
  const unique = [...new Set((rawTags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean))];
  const tags = unique
    .filter((t): t is UsageTag => KNOWN_TAGS.has(t))
    .filter((t) => exampleKeys.some((k) => showsUsage(t, termKey, split, k, cfg)))
    .slice(0, max);
  const usage = tags.length ? { tags, split: tags.includes("separable") ? split : null } : null;
  return { usage, dropped: unique.length - tags.length };
}

// --- The card back (§5.5.4, §6) --------------------------------------------------------------

/** Each tag's chip and its one static rule note: the same text on every card with the tag. */
export const USAGE_NOTES: Record<UsageTag, { chip: string; title: string; note: string }> = {
  separable: {
    chip: "离合词",
    title: "Splits apart",
    note: "A verb + its object in one word. Other words go between the halves: 下大雨 (heavy rain), 洗个澡, 帮个忙. For “it happened”, 了 goes at the end: 下雨了. 了 in the middle needs more after it: 下了一场雨. It takes no object of its own: 跟他见面, not 见面他.",
  },
  complement: {
    chip: "补语",
    title: "Can / can't",
    note: "A verb + its result. Put 得 inside for “can”, 不 for “can't”: 吃得完 / 吃不完, 看得见 / 看不见. Done is 吃完了; not done yet is 没吃完.",
  },
  adjective: {
    chip: "形容词",
    title: "Adjective",
    note: "Used as the verb, without 是: 天冷了, 很好吃 (not 是冷). Compare with 比: 今天比昨天冷. Stronger: 太冷了, 冷得很. Not: 不冷.",
  },
  "needs-preposition": {
    chip: "跟/给",
    title: "Person first",
    note: "The person goes before the verb, with 跟, 给, 向 or 对: 跟他结婚, 给妈妈打电话, 对孩子好. Never after the verb (not 结婚他).",
  },
  soften: {
    chip: "一下",
    title: "Softer",
    note: "Double the verb, or add 一下, to make it light and casual: 看看, 尝一尝, 等一下. Done: 看了看.",
  },
};

/** How a label reads on the card. */
export const LABEL_TEXT: Record<ExampleLabel, string> = {
  past: "past",
  not: "not",
  stronger: "stronger",
  split: "split",
  question: "question",
  measure: "measure word",
  "can/can't": "can / can't",
  "with-person": "with someone",
  compare: "compare",
  gentler: "gentler",
  "how-long": "how long",
};

/** A stored label as the card shows it; null when it's missing or off the list. */
export function labelText(raw: string | null | undefined): string | null {
  const l = cleanLabel(raw);
  return l ? LABEL_TEXT[l] : null;
}

export interface UsageChipView {
  tag: UsageTag;
  /** "离合词 · 下…雨", "补语". */
  chip: string;
  title: string;
  note: string;
}

/** The card back's chips for a term's stored usage, in tag order. */
export function usageChips(
  termHanzi: string,
  usage: PhraseUsageJson | null | undefined,
): UsageChipView[] {
  if (!usage) return [];
  const key = chars(hanziKey(termHanzi));
  return usage.tags
    .filter((t): t is UsageTag => KNOWN_TAGS.has(t))
    .map((tag) => {
      const n = USAGE_NOTES[tag];
      const split = tag === "separable" ? usage.split : null;
      const chip =
        split !== null && split > 0 && split < key.length
          ? `${n.chip} · ${key.slice(0, split).join("")}…${key.slice(split).join("")}`
          : n.chip;
      return { tag, chip, title: n.title, note: n.note };
    });
}
