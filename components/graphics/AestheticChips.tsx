"use client";

import clsx from "clsx";
import { useEffect, useRef, useState } from "react";

import { WHATSAPP_URL } from "@/lib/contact";
import {
  AESTHETICS,
  selectableAestheticIds,
  type AestheticId,
  type GraphicVariant,
} from "@/lib/graphics";

/** Shared across previews on the same page: hovering one chip warms the art
 *  for every other preview that offers the same skin. */
const prefetchedSrcs = new Set<string>();

// A passing hover (skimming across the chip row) is not intent: hold the
// hover prefetch until the pointer has dwelled on a chip this long.
const HOVER_PREFETCH_DWELL_MS = 200;

/** Shared aesthetic switch for every graphic preview. Only templates with real
 *  art for the given variant are offered — gradient fallbacks are never a
 *  selectable option.
 *  S1/D8: `lockedIds` (server-computed) renders those chips dimmed with a PRO
 *  badge; they are aria-disabled and clicking shows the upgrade hint instead
 *  of selecting. Default behavior is unchanged (admin + dev surfaces pass
 *  nothing). */
export function AestheticChips({
  variant,
  activeId,
  onSelect,
  lockedIds,
}: {
  variant: GraphicVariant;
  activeId: AestheticId;
  onSelect: (id: AestheticId) => void;
  /** Skins the viewer may not select (visible but locked). */
  lockedIds?: AestheticId[];
}) {
  const ids = selectableAestheticIds(variant);
  const locked = new Set(lockedIds ?? []);
  // Transient upgrade hint (cleared on any successful interaction).
  const [hintShown, setHintShown] = useState(false);
  const pendingPrefetchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Hover/focus is a strong intent signal: warm the art cache before the click
  // so switching aesthetics usually has nothing left to download.
  // `prefetchedSrcs.add()` stays in here (fire time) — never at schedule
  // time — so a cancelled hover can be re-hovered later.
  function prefetch(id: AestheticId): void {
    if (id === activeId) return;
    const background = AESTHETICS[id]?.backgrounds[variant];
    if (!background || background.type !== "image") return;
    if (prefetchedSrcs.has(background.src)) return;
    prefetchedSrcs.add(background.src);
    const image = new Image();
    image.src = background.src;
  }

  function cancelPendingPrefetch(): void {
    if (pendingPrefetchTimer.current !== null) {
      clearTimeout(pendingPrefetchTimer.current);
      pendingPrefetchTimer.current = null;
    }
  }

  function scheduleHoverPrefetch(id: AestheticId): void {
    cancelPendingPrefetch();
    pendingPrefetchTimer.current = setTimeout(() => {
      pendingPrefetchTimer.current = null;
      prefetch(id);
    }, HOVER_PREFETCH_DWELL_MS);
  }

  function prefetchOnFocus(id: AestheticId): void {
    cancelPendingPrefetch();
    prefetch(id);
  }

  // A pending dwell must not fire (or leak) after the chips unmount.
  useEffect(() => {
    return () => {
      if (pendingPrefetchTimer.current !== null) {
        clearTimeout(pendingPrefetchTimer.current);
        pendingPrefetchTimer.current = null;
      }
    };
  }, []);

  return (
    <div
      role="group"
      aria-label={`Graphic aesthetic — ${variant}`}
      className="flex flex-wrap gap-1.5"
    >
      {ids.map((id) => {
        const active = id === activeId;
        const isLocked = locked.has(id);
        if (isLocked) {
          return (
            <button
              key={id}
              type="button"
              aria-disabled="true"
              aria-label={`${AESTHETICS[id]!.name} — Pro aesthetic`}
              onClick={() => {
                cancelPendingPrefetch();
                // Never selects: the hint IS the outcome (R8 — no dead end).
                setHintShown(true);
              }}
              onMouseEnter={() => scheduleHoverPrefetch(id)}
              onMouseLeave={() => cancelPendingPrefetch()}
              className={clsx(
                "flex min-h-9 items-center gap-1.5 rounded-full px-3.5 text-xs font-semibold opacity-45",
                active
                  ? "bg-dash-ink text-white"
                  : "bg-dash-bg text-dash-ink2 hover:bg-dash-line/60 hover:text-dash-ink",
                "cursor-not-allowed",
              )}
            >
              {AESTHETICS[id]!.name}
              <span
                aria-hidden="true"
                className="rounded-full bg-dash-ink px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wide text-white"
              >
                Pro
              </span>
            </button>
          );
        }
        return (
          <button
            key={id}
            type="button"
            onClick={() => {
              cancelPendingPrefetch();
              setHintShown(false);
              onSelect(id);
            }}
            onMouseEnter={() => scheduleHoverPrefetch(id)}
            onMouseLeave={() => cancelPendingPrefetch()}
            onFocus={() => prefetchOnFocus(id)}
            aria-pressed={active}
            className={clsx(
              "min-h-9 rounded-full px-3.5 text-xs font-semibold transition-colors",
              active
                ? "bg-dash-ink text-white"
                : "bg-dash-bg text-dash-ink2 hover:bg-dash-line/60 hover:text-dash-ink",
            )}
          >
            {AESTHETICS[id]!.name}
          </button>
        );
      })}
      {hintShown ? (
        <p role="status" className="w-full text-[12px] font-medium text-dash-ink3">
          That aesthetic is a Pro feature. Free plan graphics stay available.{" "}
          <a
            href={WHATSAPP_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="font-semibold text-dash-ink2 underline decoration-dash-line underline-offset-2 hover:text-dash-ink"
          >
            Upgrade on WhatsApp
          </a>
        </p>
      ) : null}
    </div>
  );
}
