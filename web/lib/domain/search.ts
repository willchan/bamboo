import type { PinyinPairs } from "@bamboo/db";
import { hanziKey, neutralTone } from "@bamboo/shared";

/**
 * Phrase search (DESIGN §6): hanzi, English, what-you-heard and pinyin. Pinyin matches without
 * tones or spaces, so `cheng`, `cheng4`, `chèng` all find 秤 and `nihao` finds 你好.
 */
export function pinyinSearchKey(s: string): string {
  return neutralTone(s.toLowerCase())
    .replace(/[üv]/g, "u")
    .replace(/[^a-z]/g, "");
}

export type Searchable = {
  hanziKey: string;
  english: string;
  heardAs: string | null;
  pinyin: PinyinPairs;
};

/** A query prepared once for many phrases. Empty query matches everything. */
export function phraseMatcher(query: string): (p: Searchable) => boolean {
  const q = query.trim().toLowerCase();
  if (!q) return () => true;
  const qHanzi = hanziKey(q);
  const qPinyin = pinyinSearchKey(q);
  return (p) =>
    (qHanzi !== "" && p.hanziKey.includes(qHanzi)) ||
    p.english.toLowerCase().includes(q) ||
    (p.heardAs ?? "").toLowerCase().includes(q) ||
    (qPinyin !== "" &&
      pinyinSearchKey(p.pinyin.map(([, s]) => s ?? "").join("")).includes(qPinyin));
}
