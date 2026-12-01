import Link from "next/link";

import {
  AlertIcon,
  CameraIcon,
  ChartIcon,
  FolderIcon,
  GridIcon,
  LinkIcon,
  ListIcon,
  LogoMark,
  PanelIcon,
  SettingsIcon,
  SparklesIcon,
  TrophyIcon,
  UsersIcon,
} from "@/components/dashboard/icons";

/**
 * Floating dashboard sidebar (M5 §4.4). Live links only where the route
 * exists (pre-flight inspection #1); everything else renders disabled with
 * a "Soon" tooltip — no invented pages.
 */

export type NavCounts = {
  sessions: number;
  matches: number;
  drafts: number;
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

function SoonItem({
  icon,
  label,
  count,
}: {
  icon: React.ReactNode;
  label: string;
  count?: number;
}) {
  return (
    <span
      aria-disabled="true"
      title="Soon"
      className="flex min-h-[40px] cursor-default items-center gap-3 rounded-dash-sm px-3 py-2 text-sm font-medium text-dash-ink3"
    >
      {icon}
      <span className="flex-1 truncate">{label}</span>
      {count !== undefined && <CountBadge n={count} />}
      <span className="sr-only">(coming soon)</span>
    </span>
  );
}

function GroupHeader({ children }: { children: React.ReactNode }) {
  return (
    <p className="px-3 pb-1 pt-4 text-[11px] font-semibold uppercase tracking-[0.05em] text-dash-ink3">
      {children}
    </p>
  );
}

export function Sidebar({
  counts,
  readsLeft,
  aiLocked = false,
  className,
}: {
  counts: NavCounts;
  /** S1 entitlement-based reads left (allowance − period usage); null for
   *  unlimited (admin) or when AI is locked — the superseded org-quota
   *  number is no longer displayed (QA M2). */
  readsLeft: number | null;
  /** S2/D8: a free-tier (no active subscription) viewer's AI is off — the
   *  card says so instead of advertising a count. */
  aiLocked?: boolean;
  /** Layout hook: "hidden lg:flex" on the page keeps it off small screens
   *  (the SidebarDrawer mounts its own copy). */
  className?: string;
}) {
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

        <GroupHeader>Scrim</GroupHeader>
        {/* No sessions index route exists (inspection #1) — disabled "Soon". */}
        <SoonItem icon={<FolderIcon />} label="Sessions" count={counts.sessions} />
        <SoonItem icon={<ListIcon />} label="Matches" count={counts.matches} />
        <SoonItem icon={<TrophyIcon />} label="Standings" />
        <SoonItem icon={<CameraIcon />} label="Screenshots" count={counts.drafts} />
        <SoonItem icon={<LinkIcon />} label="Share links" />

        <GroupHeader>Workspace</GroupHeader>
        <NavItem
          icon={<AlertIcon />}
          label="Attention"
          href="/dashboard#attention"
          count={counts.attention}
        />
        <SoonItem icon={<SparklesIcon />} label="AI reader" />
        <SoonItem icon={<UsersIcon />} label="Team" />
        <SoonItem icon={<ChartIcon />} label="Reports" />
        <SoonItem icon={<SettingsIcon />} label="Settings" />
      </nav>

      {/* Scrimly AI card — quota subtitle from the real per-user month
          meter vs this org's limit (lib/dashboard/queries.ts). Not a
          settings toggle: no AI-reader page exists, so the switch visual
          announces "Soon" and the pill links nothing. */}
      <div className="mt-4 rounded-dash bg-dash-lime p-4">
        <div className="flex items-center justify-between gap-2">
          <span className="flex items-center gap-2 text-sm font-bold text-dash-ink">
            <span className="flex size-8 items-center justify-center rounded-full bg-dash-ink text-white">
              <SparklesIcon width="16" height="16" />
            </span>
            Scrimly AI
          </span>
          <span
            aria-hidden="true"
            title="AI reader — Soon"
            className="flex h-6 w-10 items-center rounded-full bg-dash-ink px-0.5"
          >
            <span className="ml-auto size-5 rounded-full bg-white" />
          </span>
        </div>
        <p className="mt-1.5 text-[13px] font-medium text-dash-lime-ink">
          {aiLocked
            ? "AI scanning is a Pro feature"
            : `On${readsLeft !== null ? ` · ${readsLeft} reads left` : ""}`}
        </p>
      </div>
    </aside>
  );
}
