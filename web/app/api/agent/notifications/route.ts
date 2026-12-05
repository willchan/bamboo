// GET /api/agent/notifications (agent): finished Discord imports with a ready summary, and
// engine alerts (neural TTS health, checked here: DESIGN §6.1, §10 #118).
import type { NotificationsResponse } from "@bamboo/shared";
import { checkBearer } from "@/lib/api/http";
import { householdTimeZone } from "@/lib/config";
import { checkTtsHealth, pendingAlerts } from "@/lib/repo/alerts";
import { pendingNotifications } from "@/lib/repo/capture";
import { getDb } from "@/lib/repo/db";
import { timedRoute } from "@/lib/timing";

export const GET = timedRoute(
  "GET /api/agent/notifications",
  async (req: Request): Promise<Response> => {
    const denied = checkBearer(req, "agent");
    if (denied) return denied;
    const db = getDb();
    await checkTtsHealth(db, Date.now(), householdTimeZone());
    const [notifications, alerts] = await Promise.all([
      pendingNotifications(db),
      pendingAlerts(db),
    ]);
    return Response.json({ notifications, alerts } satisfies NotificationsResponse);
  },
);
