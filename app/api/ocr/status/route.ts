import { withTenantRoute } from "@/lib/auth/route-guard";
import { noStore } from "@/lib/http";
import { getOcrQueue } from "@/lib/gemini/queue";

/**
 * GET /api/ocr/status?jobId=... — Phase B's job status endpoint (B7).
 *
 * withTenantRoute supplies the whole guard stack: same-origin → verified
 * identity (401) → kill switch → per-user rate limit. Ownership is checked
 * INSIDE the queue: a foreign or unknown jobId is indistinguishable
 * ({state:"lost"}, 404), so no job existence leaks to another tenant. A lost
 * job (in-memory registry gone after a restart) tells the UI to re-upload.
 *
 * No-store on every response: positions and ingest results are tenant data.
 */
export const GET = withTenantRoute(async (request, { user }) => {
  // The house same-origin guard only rejects unsafe methods; status is a GET,
  // so enforce the same-origin property here when an Origin header is present.
  const origin = request.headers.get("origin");
  if (origin) {
    let sameHost = false;
    try {
      sameHost = new URL(origin).host === new URL(request.url).host;
    } catch {
      sameHost = false;
    }
    if (!sameHost) return noStore({ error: "forbidden" }, { status: 403 });
  }

  const jobId = new URL(request.url).searchParams.get("jobId");
  if (!jobId) return noStore({ state: "lost" }, { status: 404 });

  const status = getOcrQueue().status(jobId, user.id);
  if (status.state === "lost") {
    return noStore({ state: "lost" }, { status: 404 });
  }
  return noStore(status);
});
