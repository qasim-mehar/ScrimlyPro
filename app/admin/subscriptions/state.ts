/**
 * Neutral client/server state contract for /admin/subscriptions actions.
 * Lives outside `actions.ts` because Next.js forbids non-async runtime
 * value exports from server-action modules.
 */
export type SubscriptionActionState =
  | { kind: "idle" }
  | { kind: "ok"; message: string }
  | { kind: "error"; message: string };

export const initialState: SubscriptionActionState = { kind: "idle" };
