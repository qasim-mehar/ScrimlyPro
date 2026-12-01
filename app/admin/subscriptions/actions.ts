"use server";

import { revalidatePath } from "next/cache";

import { requireAdmin } from "@/lib/admin/require-admin";
import {
  continueSubscription,
  grantSubscription,
  InvalidDurationInputError,
  InvalidPlanInputError,
  InvalidQuotaInputError,
  resumeSubscription,
  revokeSubscription,
  SubscriptionUserMissingError,
} from "@/lib/admin/subscriptions";
import { LapsedSubscriptionError } from "@/lib/subscriptions/renewal";
import {
  defaultGrantDurationDays,
  GRANT_DURATION_MAX_DAYS,
  GRANT_DURATION_MIN_DAYS,
  OCR_QUOTA_MAX,
  OCR_QUOTA_MIN,
  SUBSCRIPTION_PLANS,
} from "@/lib/subscriptions/entitlement";
import type { SubscriptionPlan } from "@/lib/db/schema";

/**
 * S2 subscription admin actions (D9). EVERY action re-gates with requireAdmin
 * (REAL identity, 404 for non-admins) — the page guard alone is never
 * trusted. All writes + audit rows happen in lib/admin/subscriptions.ts
 * (service-role client, perimeter-confined).
 */

export type SubscriptionActionState =
  | { kind: "idle" }
  | { kind: "ok"; message: string }
  | { kind: "error"; message: string };

export const initialState: SubscriptionActionState = { kind: "idle" };

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Server-side quota validation (bounds law D6) — mirrors the client input. */
function parseQuota(raw: FormDataEntryValue | null): number | null {
  const trimmed = String(raw ?? "").trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  if (!Number.isInteger(value) || value < OCR_QUOTA_MIN || value > OCR_QUOTA_MAX) {
    return null;
  }
  return value;
}

/** Note is optional, bounded (same 500-char discipline as admin reasons). */
function parseNote(raw: FormDataEntryValue | null): string | null {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return null;
  return trimmed.slice(0, 500);
}

function quotaIssue(): SubscriptionActionState {
  return {
    kind: "error",
    message: `OCR quota must be a whole number between ${OCR_QUOTA_MIN} and ${OCR_QUOTA_MAX.toLocaleString()}.`,
  };
}

/** S2: plan is chosen on a grant; defaults to monthly for older callers. */
function parsePlan(raw: FormDataEntryValue | null): SubscriptionPlan | null {
  const value = String(raw ?? "").trim();
  if (!value) return "monthly";
  return SUBSCRIPTION_PLANS.includes(value as SubscriptionPlan)
    ? (value as SubscriptionPlan)
    : null;
}

/**
 * S2: grant term is 7d / 30d / custom days. Missing → the plan's default.
 * Custom reads `customDays`; out-of-bounds or non-integer → null.
 */
function parseDurationDays(
  formData: FormData,
  plan: SubscriptionPlan,
): number | null {
  const value = String(formData.get("duration") ?? "").trim();
  if (!value) return defaultGrantDurationDays(plan);
  if (value === "7" || value === "30") return Number(value);
  if (value !== "custom") return null;

  const rawDays = String(formData.get("customDays") ?? "").trim();
  if (!/^\d+$/.test(rawDays)) return null;
  const days = Number(rawDays);
  if (
    !Number.isInteger(days) ||
    days < GRANT_DURATION_MIN_DAYS ||
    days > GRANT_DURATION_MAX_DAYS
  ) {
    return null;
  }
  return days;
}

function durationIssue(): SubscriptionActionState {
  return {
    kind: "error",
    message: `Duration must be 7 days, 30 days, or a whole number between ${GRANT_DURATION_MIN_DAYS} and ${GRANT_DURATION_MAX_DAYS.toLocaleString()} days.`,
  };
}

/** Contact details are optional, trimmed and bounded (admin perimeter only). */
function parseContact(
  raw: FormDataEntryValue | null,
  maxLength: number,
): string | null {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return null;
  return trimmed.slice(0, maxLength);
}

function planLabel(plan: SubscriptionPlan): string {
  switch (plan) {
    case "monthly":
      return "Monthly";
    case "weekly":
      return "Weekly";
    case "trial-weekly":
      return "Weekly trial";
  }
}

export async function grantSubscriptionAction(
  _prev: SubscriptionActionState,
  formData: FormData,
): Promise<SubscriptionActionState> {
  const admin = await requireAdmin();
  const userId = String(formData.get("userId") ?? "");
  if (!UUID_RE.test(userId)) {
    return { kind: "error", message: "Unknown user." };
  }
  const plan = parsePlan(formData.get("plan"));
  if (!plan) {
    return { kind: "error", message: "Choose a valid plan." };
  }
  const durationDays = parseDurationDays(formData, plan);
  if (durationDays === null) return durationIssue();
  const quota = parseQuota(formData.get("quota"));
  if (quota === null) return quotaIssue();

  try {
    const result = await grantSubscription({
      adminUserId: admin.id,
      userId,
      quotaInput: quota,
      plan,
      durationDays,
      contactName: parseContact(formData.get("contactName"), 120),
      contactPhone: parseContact(formData.get("contactPhone"), 40),
      note: parseNote(formData.get("note")),
      now: new Date(),
    });
    revalidatePath("/admin/subscriptions");
    revalidatePath("/admin");
    revalidatePath("/admin/tenants");
    return {
      kind: "ok",
      message: `${planLabel(result.plan)} subscription granted · ${durationDays} days · active until ${new Date(result.expiresAt).toLocaleDateString()} · ${result.ocrQuota.toLocaleString()} scans.`,
    };
  } catch (error) {
    if (error instanceof InvalidPlanInputError) {
      return { kind: "error", message: "Choose a valid plan." };
    }
    if (error instanceof InvalidDurationInputError) return durationIssue();
    if (error instanceof InvalidQuotaInputError) return quotaIssue();
    if (error instanceof SubscriptionUserMissingError) {
      return { kind: "error", message: "That user no longer exists." };
    }
    console.error("grantSubscriptionAction failed:", error);
    return { kind: "error", message: "Could not grant the subscription. Please try again." };
  }
}

export async function continueSubscriptionAction(
  _prev: SubscriptionActionState,
  formData: FormData,
): Promise<SubscriptionActionState> {
  const admin = await requireAdmin();
  const userId = String(formData.get("userId") ?? "");
  const quota = parseQuota(formData.get("quota"));
  if (!UUID_RE.test(userId)) {
    return { kind: "error", message: "Unknown user." };
  }
  if (quota === null) return quotaIssue();

  try {
    const result = await continueSubscription({
      adminUserId: admin.id,
      userId,
      quotaInput: quota,
      note: parseNote(formData.get("note")),
      now: new Date(),
    });
    revalidatePath("/admin/subscriptions");
    revalidatePath("/admin");
    revalidatePath("/admin/tenants");
    const carried = result.carriedUnusedCalls;
    return {
      kind: "ok",
      message: `Renewed until ${new Date(result.expiresAt).toLocaleDateString()} · ${result.ocrQuota.toLocaleString()} scans${carried > 0 ? ` (includes ${carried.toLocaleString()} carried over)` : ""}.`,
    };
  } catch (error) {
    if (error instanceof InvalidQuotaInputError) return quotaIssue();
    if (error instanceof LapsedSubscriptionError) {
      // Race guard (QA m1): the row expired between render and submit.
      return {
        kind: "error",
        message: "That subscription already expired — use Resume instead.",
      };
    }
    console.error("continueSubscriptionAction failed:", error);
    return { kind: "error", message: "Could not continue the subscription. Please try again." };
  }
}

export async function resumeSubscriptionAction(
  _prev: SubscriptionActionState,
  formData: FormData,
): Promise<SubscriptionActionState> {
  const admin = await requireAdmin();
  const userId = String(formData.get("userId") ?? "");
  const quota = parseQuota(formData.get("quota"));
  if (!UUID_RE.test(userId)) {
    return { kind: "error", message: "Unknown user." };
  }
  if (quota === null) return quotaIssue();

  try {
    const result = await resumeSubscription({
      adminUserId: admin.id,
      userId,
      quotaInput: quota,
      note: parseNote(formData.get("note")),
      now: new Date(),
    });
    revalidatePath("/admin/subscriptions");
    revalidatePath("/admin");
    revalidatePath("/admin/tenants");
    const bits: string[] = [
      `Active until ${new Date(result.expiresAt).toLocaleDateString()}`,
      `${result.ocrQuota.toLocaleString()} scans`,
    ];
    if (result.carriedUnusedCalls > 0) {
      bits.push(`${result.carriedUnusedCalls.toLocaleString()} unused scans restored`);
    }
    if (result.restoredDays > 0) {
      bits.push(`${result.restoredDays} day${result.restoredDays === 1 ? "" : "s"} restored`);
    }
    return { kind: "ok", message: `Subscription resumed · ${bits.join(" · ")}.` };
  } catch (error) {
    if (error instanceof InvalidQuotaInputError) return quotaIssue();
    console.error("resumeSubscriptionAction failed:", error);
    return { kind: "error", message: "Could not resume the subscription. Please try again." };
  }
}

export async function revokeSubscriptionAction(
  _prev: SubscriptionActionState,
  formData: FormData,
): Promise<SubscriptionActionState> {
  const admin = await requireAdmin();
  const userId = String(formData.get("userId") ?? "");
  if (!UUID_RE.test(userId)) {
    return { kind: "error", message: "Unknown user." };
  }

  try {
    const result = await revokeSubscription({
      adminUserId: admin.id,
      userId,
      note: parseNote(formData.get("note")),
      now: new Date(),
    });
    revalidatePath("/admin/subscriptions");
    revalidatePath("/admin");
    revalidatePath("/admin/tenants");
    return {
      kind: "ok",
      message: `Subscription revoked · ${result.carriedUnusedCalls.toLocaleString()} unused scans and ${result.restoredDays} day${result.restoredDays === 1 ? "" : "s"} frozen for a future resume.`,
    };
  } catch (error) {
    console.error("revokeSubscriptionAction failed:", error);
    return { kind: "error", message: "Could not revoke the subscription. Please try again." };
  }
}
