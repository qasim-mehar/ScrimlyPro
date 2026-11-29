/**
 * One UTC-date formatter for every admin surface (QA m3): bare
 * `toLocaleDateString()` renders server-local dates, so on a non-UTC VM the
 * same expiry could show different days in different widgets. All admin
 * date chips render UTC days — matching the stored instants and the member
 * PlanCard's pinned timeZone.
 */
export function formatUtcDate(
  iso: string | Date | null | undefined,
): string {
  if (!iso) return "—";
  const d = iso instanceof Date ? iso : new Date(iso);
  const ms = d.getTime();
  return Number.isNaN(ms) ? "—" : d.toISOString().slice(0, 10);
}
