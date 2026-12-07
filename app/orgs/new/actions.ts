"use server";

import { redirect } from "next/navigation";

import { requireUser } from "@/lib/auth/action-guard";
import { isPlatformAdmin } from "@/lib/auth/platform-role";
import { withUserDb } from "@/lib/db/user";
import { createOrg } from "@/lib/orgs/orgs";

export type CreateOrgState = { message: string | null };

/**
 * Create an org (verified user becomes the owner; default quota row minted
 * in the same tx) and land on the members page.
 *
 * S1/D10 one-user-one-org: org creation is PLATFORM-ADMIN-ONLY server-side.
 * Members get a plain refusal — the member-facing create-org UI is gone, so
 * this path is only reachable by hand-crafted POSTs, and the refusal is the
 * same for every member (no probing surface). The lib function stays
 * available to admin flows; RLS is unchanged.
 */
export async function createOrgAction(
  _prev: CreateOrgState,
  formData: FormData,
): Promise<CreateOrgState> {
  const name = String(formData.get("name") ?? "").trim();
  if (name.length < 1 || name.length > 80) {
    return { message: "Name must be 1–80 characters." };
  }

  const user = await requireUser();
  if (!(await isPlatformAdmin(user.id))) {
    return { message: "Organization management is handled by the platform team." };
  }
  let orgId: string;
  try {
    orgId = await withUserDb({ sub: user.id }, (userDb) =>
      createOrg(userDb, name, user.id),
    );
  } catch (error) {
    console.error("createOrgAction failed:", error);
    return { message: "Could not create the organization. Please try again." };
  }
  redirect(`/orgs/${orgId}`);
}
