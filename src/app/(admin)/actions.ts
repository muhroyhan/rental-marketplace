"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/db/client";
import { requireRole } from "@/lib/session";
import { toActionResult, type ActionResult } from "@/lib/action-result";
import { ValidationError } from "@/lib/errors";
import * as identityService from "@/modules/identity/service";
import * as catalogService from "@/modules/catalog/service";
import { findUserByEmail } from "@/modules/identity/queries";

const reviewKycSchema = z.object({
  kycRequestId: z.string().min(1),
  approve: z.boolean(),
  note: z.string().optional(),
});
export type ReviewKycInput = z.infer<typeof reviewKycSchema>;

export async function reviewKycAction(input: ReviewKycInput): Promise<ActionResult<{ status: string }>> {
  return toActionResult(async () => {
    const session = await requireRole("admin");
    const parsed = reviewKycSchema.safeParse(input);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Input tidak valid");

    const status = await identityService.adminReviewKyc(db, parsed.data.kycRequestId, session.user.id, {
      approve: parsed.data.approve,
      note: parsed.data.note,
    });

    revalidatePath("/admin/kyc");
    revalidatePath("/admin/audit-log");
    return { status };
  });
}

export async function unpublishItemAction(itemId: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    const session = await requireRole("admin");
    if (!itemId) throw new ValidationError("itemId wajib diisi");

    await catalogService.unpublishItem(db, itemId, session.user.id);
    revalidatePath("/admin/items");
    revalidatePath("/admin/audit-log");
  });
}

const banUserSchema = z.object({
  email: z.string().email("Email tidak valid"),
  reason: z.string().min(1, "Alasan wajib diisi"),
});
export type BanUserInput = z.infer<typeof banUserSchema>;

export async function banUserAction(input: BanUserInput): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    const session = await requireRole("admin");
    const parsed = banUserSchema.safeParse(input);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Input tidak valid");

    const target = await findUserByEmail(db, parsed.data.email);
    if (!target) throw new ValidationError(`Tidak ditemukan pengguna dengan email: ${parsed.data.email}`);

    await identityService.banUser(db, target.id, session.user.id, parsed.data.reason);
    revalidatePath("/admin/users");
    revalidatePath("/admin/audit-log");
  });
}

const unbanUserSchema = z.object({
  email: z.string().email("Email tidak valid"),
});
export type UnbanUserInput = z.infer<typeof unbanUserSchema>;

export async function unbanUserAction(input: UnbanUserInput): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    const session = await requireRole("admin");
    const parsed = unbanUserSchema.safeParse(input);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Input tidak valid");

    const target = await findUserByEmail(db, parsed.data.email);
    if (!target) throw new ValidationError(`Tidak ditemukan pengguna dengan email: ${parsed.data.email}`);

    await identityService.unbanUser(db, target.id, session.user.id);
    revalidatePath("/admin/users");
    revalidatePath("/admin/audit-log");
  });
}

const setUserRoleSchema = z.object({
  email: z.string().email("Email tidak valid"),
  role: z.enum(["user", "admin"]),
});
export type SetUserRoleInput = z.infer<typeof setUserRoleSchema>;

/**
 * Review Q3.1 — there was no role-change path at all: `user.role` was only ever read, so the
 * only way to mint an admin was a bare `UPDATE` in psql, leaving no audit trail and no
 * last-admin check. The service does both inside one transaction.
 */
export async function setUserRoleAction(input: SetUserRoleInput): Promise<ActionResult<{ role: string }>> {
  return toActionResult(async () => {
    const session = await requireRole("admin");
    const parsed = setUserRoleSchema.safeParse(input);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Input tidak valid");

    const target = await findUserByEmail(db, parsed.data.email);
    if (!target) throw new ValidationError(`Tidak ditemukan pengguna dengan email: ${parsed.data.email}`);

    const updated = await identityService.setUserRole(db, {
      targetUserId: target.id,
      adminId: session.user.id,
      role: parsed.data.role,
    });

    revalidatePath("/admin/users");
    revalidatePath("/admin/audit-log");
    return { role: updated.role };
  });
}
