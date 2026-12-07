"use client";

import clsx from "clsx";
import { useEffect, useRef } from "react";

import { DiamondIcon } from "@/components/dashboard/icons";
import {
  AESTHETICS,
  isPremiumFreeAesthetic,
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
 *  selectable option. Every graphic is free for everyone; the premium subset
 *  renders first (see selectableAestheticIds) and is diamond-marked with
 *  "premium design, free for everyone" wording for assistive tech. */
export function AestheticChips({
  variant,
  activeId,
  onSelect,
}: {
  variant: GraphicVariant;
  activeId: AestheticId;
  onSelect: (id: AestheticId) => void;
}) {
  const ids = selectableAestheticIds(variant);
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
      {ids.some((id) => isPremiumFreeAesthetic(id, variant)) ? (
        <p className="flex w-full items-center gap-1.5 text-[11px] font-medium text-dash-ink3">
          <DiamondIcon width="12" height="12" aria-hidden="true" />
          Premium design — free for everyone
        </p>
      ) : null}
      {ids.map((id) => {
        const active = id === activeId;
        const premium = isPremiumFreeAesthetic(id, variant);
        const name = AESTHETICS[id]!.name;
        return (
          <button
            key={id}
            type="button"
            aria-pressed={active}
            aria-label={
              premium ? `${name} — premium design, free for everyone` : undefined
            }
            title={premium ? "Premium design, free for everyone" : undefined}
            onClick={() => {
              cancelPendingPrefetch();
              onSelect(id);
            }}
            onMouseEnter={() => scheduleHoverPrefetch(id)}
            onMouseLeave={() => cancelPendingPrefetch()}
            onFocus={() => prefetchOnFocus(id)}
            className={clsx(
              "flex min-h-9 items-center gap-1.5 rounded-full px-3.5 text-xs font-semibold transition-colors",
              active
                ? "bg-dash-ink text-white"
                : "bg-dash-bg text-dash-ink2 hover:bg-dash-line/60 hover:text-dash-ink",
            )}
          >
            {premium ? (
              <DiamondIcon width="13" height="13" aria-hidden="true" />
            ) : null}
            {name}
            {premium ? (
              <span className="sr-only"> — premium design, free for everyone</span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}
