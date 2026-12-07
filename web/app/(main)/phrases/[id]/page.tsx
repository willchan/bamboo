import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { dropPhraseAction, restorePhraseAction } from "@/app/actions";
import { PhraseAudio } from "@/components/phrase-audio";
import { PhraseForm } from "@/components/phrase-form";
import { Ruby } from "@/components/ruby";
import { requireUser } from "@/lib/auth/current";
import { roundReturnPath } from "@/lib/phrase-form";
import { getDb } from "@/lib/repo/db";
import { getPhrase } from "@/lib/repo/phrases";
import { clipUrls, neuralEnabled, phraseSpeech } from "@/lib/repo/tts";
import { timed } from "@/lib/timing";

export const metadata: Metadata = { title: "Edit phrase" };

const STATUS_TEXT = {
  queued: "Up next",
  active: "Learning",
  dropped: "Dropped",
  expired: "Expired",
} as const;

export default async function EditPhrasePage({ params, searchParams }: PageProps<"/phrases/[id]">) {
  return timed("page /phrases/[id]", async () => {
    await requireUser();
    const { id } = await params;
    const { saved, round } = await searchParams;
    // Opened from a round's ⋯ menu: ← and saving go back to it (DESIGN §6 *Review*).
    const back = roundReturnPath(round);
    const roundId = back ? (round as string) : null;
    const p = await getPhrase(getDb(), id);
    if (!p) notFound();

    const enabled = p.cards.filter((c) => c.suspendedAt === null).map((c) => c.type);
    const gone = p.status === "dropped" || p.status === "expired";
    // The same displayed pinyin and clips as the card back, so it sounds like review (§6.1).
    const speech = phraseSpeech(p);
    const clips = clipUrls(p.id, speech, neuralEnabled());

    return (
      <main className="flex flex-col gap-4">
        <header className="flex items-center gap-3">
          <Link
            href={back ?? "/phrases"}
            className="text-sm text-muted"
            aria-label={back ? "Back to the round" : "Back to phrases"}
          >
            ←
          </Link>
          <h1 className="text-2xl font-semibold">Edit phrase</h1>
          <span className="ml-auto rounded-full bg-card px-3 py-1 text-xs text-muted">
            {STATUS_TEXT[p.status]}
            {p.pinned && p.status === "queued" ? " · pinned" : ""}
          </span>
        </header>

        {saved ? (
          <p role="status" className="rounded-xl bg-primary/10 p-3 text-sm" data-testid="saved">
            Saved.
            {saved === "override-dropped"
              ? " The Chinese changed, so your pinyin edits were dropped: check the new pinyin."
              : ""}
            {back ? (
              <>
                {" "}
                <Link href={back} className="underline underline-offset-4">
                  Back to the round
                </Link>
              </>
            ) : null}
          </p>
        ) : null}

        <div className="rounded-2xl bg-card p-4 text-center">
          <Ruby pairs={speech.pinyin} className="justify-center text-3xl" />
          <p className="mt-2 text-muted">{p.english}</p>
          <PhraseAudio
            hanzi={p.hanzi}
            clip={clips.phrase}
            examples={speech.examples.map((e, i) => ({
              hanzi: e.hanzi,
              clip: clips.examples[i] ?? null,
            }))}
          />
        </div>

        {gone ? (
          <form action={restorePhraseAction}>
            <input type="hidden" name="id" value={p.id} />
            <button type="submit" className="h-12 w-full rounded-2xl border border-border">
              Restore
            </button>
          </form>
        ) : null}

        <PhraseForm
          round={roundId}
          key={`${p.id}:${p.updatedAt}`}
          values={{
            id: p.id,
            kind: p.kind,
            hanzi: p.hanzi,
            english: p.english,
            heardAs: p.heardAs,
            note: p.note,
            tags: p.tags,
            examples: p.examples,
            cardTypes: enabled,
            pinyin: p.pinyin,
            pinyinOverride: p.pinyinOverride,
          }}
        />

        {gone ? null : (
          <form action={dropPhraseAction} className="pt-2">
            <input type="hidden" name="id" value={p.id} />
            {roundId ? <input type="hidden" name="round" value={roundId} /> : null}
            <button type="submit" className="h-12 w-full rounded-2xl text-danger">
              Drop this phrase
            </button>
          </form>
        )}
      </main>
    );
  });
}
