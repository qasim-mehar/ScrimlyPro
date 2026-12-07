import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { OcrFailurePanel } from "@/components/matches/UploadPanel";

const noop = () => {};

function render(overrides: {
  code: string;
  message?: string;
  queueLength: number;
  hasUnreadable?: boolean;
}): string {
  return renderToStaticMarkup(
    h(OcrFailurePanel, {
      error: { code: overrides.code, message: overrides.message ?? "" },
      queueLength: overrides.queueLength,
      hasUnreadable: overrides.hasUnreadable ?? false,
      busy: false,
      busyLabel: "",
      preparing: false,
      onRetry: noop,
      onRemoveUnreadable: noop,
      onBack: noop,
    }),
  );
}

describe("OcrFailurePanel (SSR initial states)", () => {
  it("renders plain-language copy with the queue still visible", () => {
    const html = render({ code: "STATUS_FAILED", queueLength: 2 });
    expect(html).toContain("We couldn&#x27;t check on your scan");
    expect(html).toContain("Your files are still in the queue below.");
    expect(html).toContain("Retry with the same files");
    expect(html).toContain("Back to the queue");
  });

  it("does not claim queued files after a reload emptied the queue", () => {
    const html = render({ code: "NETWORK", queueLength: 0 });
    expect(html).toContain("aren&#x27;t in the queue anymore");
    expect(html).not.toContain("still in the queue below");
    // Retry is meaningless with no files; Back to the queue stays.
    expect(html).not.toContain("Retry with the same files");
    expect(html).toContain("Back to the queue");
  });

  it("offers removing unreadable files after a decode failure", () => {
    const html = render({
      code: "PREP_FAILED",
      queueLength: 1,
      hasUnreadable: true,
    });
    expect(html).toContain("Remove unreadable screenshots");
    expect(html).toContain("Retry with the same files");
  });

  it("main parse button is gated on a resumable ticket (source-pin: no duplicate upload)", () => {
    const src = readFileSync(
      join(process.cwd(), "components/matches/UploadPanel.tsx"),
      "utf8",
    );
    // The button's disabled expression and handleParse's guard both key on
    // the live-ticket state — a fresh POST must never orphan a running scan.
    // The gate derives from the STORED TICKET (readStoredJob), not from the
    // transient `error` state: "Back to the queue" / adding files clears the
    // error but must not re-enable an upload over a live 202 ticket.
    expect(src).toContain("hasLiveTicket");
    expect(src).toContain("readStoredJob() !== null");
    // handleParse's guard is unconditional (not frames-gated): the
    // retryWithSameFiles(snapshot) path must not POST over a live ticket.
    expect(src).toContain("if (hasLiveTicket) return;");
    const buttonBlock = src.slice(src.indexOf("Read ${activeFiles.length"));
    expect(buttonBlock.length).toBeGreaterThan(0);
    expect(src).toMatch(/disabled=\{[^}]*hasLiveTicket/);
  });

  it("never headlines the raw error code", () => {
    for (const code of ["STATUS_FAILED", "JOB_LOST", "SOME_NEW_CODE"]) {
      const html = render({ code, queueLength: 1 });
      expect(html).not.toContain(`>${code}<`);
    }
  });
});
