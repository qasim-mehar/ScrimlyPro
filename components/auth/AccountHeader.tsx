"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import clsx from "clsx";

import { PlusIcon, GridIcon } from "@/components/dashboard/icons";
import { AccountMenu } from "@/components/app/AccountMenu";
import { getSupabaseBrowserClient } from "@/lib/supabase/browser";

/**
 * Light app header for the task surfaces (/sessions, /orgs).
 *
 * UI ONLY: the email is a display hint, primarily the server-verified
 * `initialEmail` prop from the root layout (getAuthedUser); the browser
 * session fetch below is only a fallback/refresh for when the server did
 * not supply one, never the sole source. Every page/action re-checks auth
 * on the server regardless. The header deliberately returns null outside
 * the app surfaces so the landing page, both dashboards, login and the
 * public share/invite pages keep their own chrome untouched.
 *
 * The one-user-one-org doctrine (S1/D10) makes /orgs/** a platform-admin-only
 * surface, so members get only Dashboard here. The routes stay for admins.
 * Sign-out lives ONLY in the profile menu (AccountMenu, mounted below) —
 * this header deliberately renders no standalone sign-out button, so the
 * profile menu is reachable on every session surface too.
 */
const NAV = [
  { href: "/dashboard", label: "Dashboard", icon: GridIcon },
] as const;

export function AccountHeader({
  initialEmail = null,
}: {
  /** Server-known signed-in email (root layout); null when anonymous. */
  initialEmail?: string | null;
}) {
  const pathname = usePathname();
  // Client-side fallback email (browser session), used ONLY when the
  // server supplied none. Server truth always wins (derived below).
  const [fetchedEmail, setFetchedEmail] = useState<string | null>(null);
  const [prevInitialEmail, setPrevInitialEmail] =
    useState<string | null>(initialEmail);

  // Follow server truth when the layout re-renders with a new identity
  // (login, refresh, sign-out): render-phase adjustment (React's
  // sanctioned pattern — re-renders before paint, so no stale frame)
  // drops the client fallback whenever the server prop changes,
  // including back to null, so a signed-out user never keeps a stale
  // email from either source.
  if (prevInitialEmail !== initialEmail) {
    setPrevInitialEmail(initialEmail);
    setFetchedEmail(null);
  }

  const email = initialEmail ?? fetchedEmail;

  const isAppRoute =
    pathname.startsWith("/sessions") || pathname.startsWith("/orgs");

  // Fallback only: when the server supplied no email, refresh from the
  // browser session if one exists. A server-known email is never cleared
  // by a slow/empty client fetch.
  useEffect(() => {
    if (!isAppRoute || initialEmail || fetchedEmail) return;
    let cancelled = false;
    const supabase = getSupabaseBrowserClient();
    supabase.auth
      .getSession()
      .then(({ data }) => {
        if (!cancelled) setFetchedEmail(data.session?.user.email ?? null);
      })
      .catch(() => {
        // Display hint only — a failed client fetch changes nothing.
      });
    return () => {
      cancelled = true;
    };
  }, [isAppRoute, initialEmail, fetchedEmail]);

  // App surfaces only — the landing page, both dashboards, the auth pages and
  // the public share/invite pages keep their own chrome untouched.
  if (!isAppRoute) return null;

  const hideNewScrim = pathname === "/sessions/new";

  return (
    <header className="sticky top-0 z-30 border-b border-dash-line bg-dash-bg">
      <div className="mx-auto flex h-16 max-w-[1240px] items-center gap-3 px-4 sm:px-6">
        <Link
          href="/dashboard"
          className="flex min-h-11 shrink-0 items-center gap-2.5 rounded-dash-sm"
          aria-label="ScrimlyPro dashboard"
        >
          <span className="flex size-9 items-center justify-center rounded-[10px] bg-dash-ink text-white">
            <svg
              width="18"
              height="18"
              viewBox="0 0 24 24"
              fill="currentColor"
              aria-hidden="true"
            >
              <rect x="3" y="3" width="8" height="8" rx="2.5" />
              <rect x="13" y="3" width="8" height="8" rx="4" />
              <rect x="3" y="13" width="8" height="8" rx="4" />
              <rect x="13" y="13" width="8" height="8" rx="2.5" />
            </svg>
          </span>
          <span className="text-[17px] font-bold tracking-[-0.02em] text-dash-ink">
            ScrimlyPro
          </span>
        </Link>

        <nav
          aria-label="App"
          className="ml-2 hidden items-center gap-1 md:flex"
        >
          {NAV.map((item) => {
            const active = pathname === item.href;
            return (
              <Link
                key={item.href}
                href={item.href}
                aria-current={active ? "page" : undefined}
                className={clsx(
                  "inline-flex min-h-10 items-center rounded-full px-3.5 text-sm font-medium transition-colors",
                  active
                    ? "bg-dash-surface text-dash-ink"
                    : "text-dash-ink2 hover:bg-dash-surface hover:text-dash-ink",
                )}
              >
                {item.label}
              </Link>
            );
          })}
        </nav>

        <div className="ml-auto flex items-center gap-1.5">
          <nav
            aria-label="App"
            className="flex items-center gap-1 md:hidden"
          >
            {NAV.map((item) => {
              const Icon = item.icon;
              const active = pathname === item.href;
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  aria-label={item.label}
                  aria-current={active ? "page" : undefined}
                  className={clsx(
                    "flex size-10 items-center justify-center rounded-full transition-colors",
                    active
                      ? "bg-dash-surface text-dash-ink"
                      : "text-dash-ink2 hover:bg-dash-surface hover:text-dash-ink",
                  )}
                >
                  <Icon width="18" height="18" />
                </Link>
              );
            })}
          </nav>

          {hideNewScrim ? null : (
            <>
              <Link
                href="/sessions/new"
                aria-label="New scrim"
                className="hidden min-h-10 items-center gap-1.5 rounded-full bg-dash-ink px-4 text-sm font-semibold text-white transition-colors hover:bg-black sm:flex"
              >
                <PlusIcon width="16" height="16" />
                New scrim
              </Link>
              <Link
                href="/sessions/new"
                aria-label="New scrim"
                className="flex size-10 items-center justify-center rounded-full bg-dash-ink text-white transition-colors hover:bg-black sm:hidden"
              >
                <PlusIcon width="18" height="18" />
              </Link>
            </>
          )}

          {email ? (
            <span className="mx-1 hidden max-w-[190px] truncate text-[13px] text-dash-ink3 lg:inline">
              {email}
            </span>
          ) : null}

          <AccountMenu email={email} />

        </div>
      </div>
    </header>
  );
}
