"use client";
// The Edit phrase page's speaker buttons (DESIGN §6 *Audio*): the phrase, slowed, and each shown
// example, through the same `say()` as review — the stored neural clip, else Web Speech.
import { say } from "@/lib/audio";

export interface PhraseAudioProps {
  hanzi: string;
  clip: string | null;
  examples: { hanzi: string; clip: string | null }[];
}

const pill = "h-11 rounded-full border border-border px-4 whitespace-nowrap";

export function PhraseAudio({ hanzi, clip, examples }: PhraseAudioProps) {
  return (
    <div className="mt-3 flex flex-col items-center gap-2">
      <div className="flex justify-center gap-3">
        <button
          type="button"
          onClick={() => void say(hanzi, { clip })}
          className={pill}
          aria-label="Listen"
        >
          🔊 Listen
        </button>
        <button
          type="button"
          onClick={() => void say(hanzi, { clip, slow: true })}
          className={pill}
          aria-label="Slow"
        >
          🐢 Slow
        </button>
      </div>
      {examples.length > 0 ? (
        <ul className="flex w-full flex-col gap-1 pt-1">
          {examples.map((e, i) => (
            <li key={i}>
              <button
                type="button"
                onClick={() => void say(e.hanzi, { clip: e.clip })}
                className="flex min-h-11 w-full items-center gap-2 rounded-xl px-2 text-left"
                aria-label={`Play example ${i + 1}`}
              >
                <span aria-hidden>🔊</span>
                <span className="truncate">{e.hanzi}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
