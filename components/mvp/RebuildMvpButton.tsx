"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

import { rebuildMvpAction } from "@/app/sessions/[id]/mvp/actions";
import { buttonStyles, compactButtonStyles } from "@/components/app/ui";

/**
 * Explicit "rebuild from current results" for a stale locked Top 5 —
 * the destructive sibling of UnlockButton. Two-step confirm, and the
 * copy says plainly that manual edits are discarded: this clears the
 * locked entries so the editor re-opens from the fresh aggregate draft.
 * Plain Unlock (which preserves entries) stays a separate action.
 */
export function RebuildMvpButton({ sessionId }: { sessionId: string }) {
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onRebuild() {
    setBusy(true);
    setError(null);
    try {
      await rebuildMvpAction(sessionId);
      router.refresh();
    } catch {
      setError("Rebuild failed. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  if (!confirming) {
    return (
      <div className="flex flex-col items-start gap-1">
        <button
          type="button"
          onClick={() => {
            setError(null);
            setConfirming(true);
          }}
          className={buttonStyles.secondary}
        >
          Rebuild from current results
        </button>
        {error ? (
          <p role="alert" className="text-[13px] font-medium text-dash-danger-ink">
            {error}
          </p>
        ) : null}
      </div>
    );
  }

  return (
    <div className="flex flex-col items-start gap-2 rounded-[12px] border border-dash-line bg-dash-surface p-3">
      <p className="text-left text-[13px] font-medium leading-5 text-dash-ink2">
        Rebuild from current results? This unlocks the list and discards
        your manual edits — the editor will open from the fresh draft
        built from current results. Continue?
      </p>
      <div className="flex gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            void onRebuild();
          }}
          className={compactButtonStyles.primary}
        >
          {busy ? "Rebuilding…" : "Confirm rebuild"}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => setConfirming(false)}
          className={compactButtonStyles.quiet}
        >
          Cancel
        </button>
      </div>
      {error ? (
        <p role="alert" className="text-[13px] font-medium text-dash-danger-ink">
          {error}
        </p>
      ) : null}
    </div>
  );
}
