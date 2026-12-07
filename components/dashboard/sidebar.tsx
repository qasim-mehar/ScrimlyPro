import Link from "next/link";

import {
  AlertIcon,
  FolderIcon,
  GridIcon,
  LogoMark,
  PanelIcon,
} from "@/components/dashboard/icons";

/**
 * Floating dashboard sidebar. Live links only — Dashboard, Sessions (the
 * every-session list at /sessions) and Attention. There are deliberately no
 * placeholder items: a nav entry exists only where a working page exists.
 */

export type NavCounts = {
  /** Total sessions in the active org (active + completed) — matches the
   *  /sessions list total. */
  sessions: number;
  attention: number;
};

function CountBadge({ n }: { n: number }) {
  if (n <= 0) return null;
  return (
    <span className="rounded-full bg-dash-bg px-2 py-0.5 text-xs font-semibold text-dash-ink3">
      {n}
    </span>
  );
}

function NavItem({
  icon,
  label,
  href,
  count,
  active,
}: {
  icon: React.ReactNode;
  label: string;
  href: string;
  count?: number;
  active?: boolean;
}) {
  if (active) {
    return (
      <span
        aria-current="page"
        className="flex min-h-[40px] items-center gap-3 rounded-dash-sm bg-dash-ink px-3 py-2 text-sm font-medium text-white"
      >
        {icon}
        <span className="flex-1 truncate">{label}</span>
        {count !== undefined && (
          <span className="rounded-full bg-white/10 px-2 py-0.5 text-xs font-semibold text-white/80">
            {count}
          </span>
        )}
      </span>
    );
  }
  return (
    <Link
      href={href}
      className="flex min-h-[40px] items-center gap-3 rounded-dash-sm px-3 py-2 text-sm font-medium text-dash-ink2 hover:bg-dash-subtle"
    >
      {icon}
      <span className="flex-1 truncate">{label}</span>
      {count !== undefined && <CountBadge n={count} />}
    </Link>
  );
}

export function Sidebar({
  counts,
  className,
  orgParam,
}: {
  counts: NavCounts;
  /** Layout hook: "hidden lg:flex" on the page keeps it off small screens
   *  (the SidebarDrawer mounts its own copy). */
  className?: string;
  /** Active-org context from the dashboard URL (?org=) — links keep it so
   *  the Sessions list and this badge always scope to the same org. */
  orgParam?: string;
}) {
  const sessionsHref = orgParam ? `/sessions?org=${orgParam}` : "/sessions";
  const attentionHref = orgParam
    ? `/dashboard?org=${orgParam}#attention`
    : "/dashboard#attention";
  return (
    <aside
      className={`sticky top-6 flex h-[calc(100dvh-48px)] w-[264px] shrink-0 flex-col rounded-dash-lg bg-dash-surface p-5 ${className ?? ""}`}
    >
      <div className="flex items-center justify-between">
        <span className="flex items-center gap-3">
          <span className="flex size-10 items-center justify-center rounded-dash-sm bg-dash-ink text-white">
            <LogoMark />
          </span>
          <span className="text-lg font-bold">ScrimlyPro</span>
        </span>
        <span aria-hidden="true" className="text-dash-ink3">
          <PanelIcon />
        </span>
      </div>

      {/* S1/D10 one-user-one-org: the org switcher is GONE from member
          navigation. Tenancy stays anchored to the automatic Personal org
          (ensurePersonalOrg on the dashboard / /sessions/new); /orgs/** is
          a platform-admin-only surface now. */}

      <nav aria-label="Dashboard" className="mt-5 flex-1 overflow-y-auto">
        <NavItem
          icon={<GridIcon />}
          label="Dashboard"
          href="/dashboard"
          active
        />
        <NavItem
          icon={<FolderIcon />}
          label="Sessions"
          href={sessionsHref}
          count={counts.sessions}
        />
        <NavItem
          icon={<AlertIcon />}
          label="Attention"
          href={attentionHref}
          count={counts.attention}
        />
      </nav>
    </aside>
  );
}
