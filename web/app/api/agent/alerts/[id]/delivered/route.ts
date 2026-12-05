// POST /api/agent/alerts/{id}/delivered (agent): `replies` took the alert (DESIGN §3.2, §10 #118).
import { apiError, checkBearer } from "@/lib/api/http";
import { markAlertDelivered } from "@/lib/repo/alerts";
import { getDb } from "@/lib/repo/db";
import { timedRoute } from "@/lib/timing";

export const POST = timedRoute(
  "POST /api/agent/alerts/{id}/delivered",
  async (req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> => {
    const denied = checkBearer(req, "agent");
    if (denied) return denied;
    const { id } = await ctx.params;
    const ok = await markAlertDelivered(getDb(), id, Date.now());
    return ok ? new Response(null, { status: 204 }) : apiError(404, "not_found");
  },
);
