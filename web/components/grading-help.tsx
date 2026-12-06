"use client";

import { useEffect } from "react";

/** The "How to grade" sheet's copy (PRD › Review). Kept short: it's read mid-round. */
export const GRADING_HELP = {
  title: "How to grade",
  rule: "Would I have been understood (Say), or have understood (Listen), in the moment?",
  grades: [
    { label: "Again", text: "couldn't produce it, or got it wrong. Comes back soon." },
    { label: "Hard", text: "right, but slow or a struggle. Still a pass: days away." },
    { label: "Good", text: "right, normally." },
    { label: "Easy", text: "instant, no thought." },
  ],
  tricky: [
    "A tone slip that changes the word → Again; one you caught yourself → Hard.",
    "Knew the phrase but not how to use it in a sentence → grade the phrase only.",
    "Missed a word you'd need to be understood → Again.",
    "Listen: got the meaning but not every syllable → Good or Hard.",
  ],
  footer: "Unsure between Hard and Again? Pick Again.",
} as const;

const TITLE_ID = "grading-help-title";

/** Bottom sheet explaining the four grades. Opening it grades or reveals nothing. */
export function GradingHelp({ onClose }: { onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-30 flex items-end justify-center">
      <button
        type="button"
        aria-label="Close"
        tabIndex={-1}
        data-testid="grading-help-backdrop"
        className="absolute inset-0 cursor-default bg-black/50"
        onClick={onClose}
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={TITLE_ID}
        className="relative max-h-[90dvh] w-full max-w-md overflow-y-auto rounded-t-3xl border border-border bg-card px-5 pt-5 pb-8 text-foreground shadow-lg"
      >
        <div className="flex items-start justify-between gap-3">
          <h2 id={TITLE_ID} className="text-lg font-semibold">
            {GRADING_HELP.title}
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="-mt-1 -mr-2 rounded-md px-2 py-1 text-lg leading-none text-muted"
            aria-label="Close how to grade"
          >
            ✕
          </button>
        </div>
        <p className="mt-2 text-sm">{GRADING_HELP.rule}</p>
        <dl className="mt-4 space-y-2 text-sm">
          {GRADING_HELP.grades.map((g) => (
            <div key={g.label}>
              <dt className="inline font-semibold">{g.label}: </dt>
              <dd className="inline">{g.text}</dd>
            </div>
          ))}
        </dl>
        <ul className="mt-4 list-disc space-y-1 pl-5 text-sm text-muted">
          {GRADING_HELP.tricky.map((t) => (
            <li key={t}>{t}</li>
          ))}
        </ul>
        <p className="mt-4 text-sm font-semibold">{GRADING_HELP.footer}</p>
      </div>
    </div>
  );
}
