// Send a save kept from before a reload (lib/client/pending-saves.ts). A grade resent with its
// reviewId isn't counted twice; Not useful on a card already dropped is a no-op, and so is an
// Undo whose grade is already gone.
import { gradeAction, notUsefulAction, undoGradeAction } from "@/app/actions";
import type { PendingSave } from "./pending-saves";

export async function sendPendingSave(p: PendingSave): Promise<void> {
  if (p.kind === "notUseful") {
    await notUsefulAction(p.cardId);
    return;
  }
  if (p.kind === "undo") {
    await undoGradeAction({ roundId: p.roundId, reviewId: p.reviewId });
    return;
  }
  await gradeAction({
    roundId: p.roundId,
    cardId: p.cardId,
    grade: p.grade,
    alreadyKnow: p.alreadyKnow,
    durationMs: p.durationMs,
    reviewId: p.id,
  });
}
