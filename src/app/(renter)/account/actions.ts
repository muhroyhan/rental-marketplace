"use server";

import { revalidatePath } from "next/cache";
import { db } from "@/db/client";
import { requireSession } from "@/lib/session";
import { toActionResult, type ActionResult } from "@/lib/action-result";
import { ValidationError } from "@/lib/errors";
import * as identityService from "@/modules/identity/service";
import {
  requestPhoneOtpSchema,
  verifyPhoneOtpSchema,
  submitIdentificationSchema,
  addressSchema,
  bankInfoSchema,
  type RequestPhoneOtpInput,
  type VerifyPhoneOtpInput,
  type SubmitIdentificationInput,
  type AddressInput,
  type BankInfoInput,
} from "./schemas";

/**
 * No real email/WhatsApp channel is wired in M1 (`NotificationChannel` is `LogChannel`
 * only) — the token/OTP is handed back to the page so it can be shown on-screen, the way
 * the existing `/dev/simulator` pattern surfaces state that would otherwise arrive via a
 * provider webhook.
 */
export async function requestEmailVerificationAction(): Promise<ActionResult<{ token: string }>> {
  return toActionResult(async () => {
    const session = await requireSession();
    const row = await identityService.requestEmailVerification(db, session.user.id);
    return { token: row.token };
  });
}

export async function verifyEmailAction(token: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    await requireSession();
    if (!token) throw new ValidationError("Token verifikasi wajib diisi");
    await identityService.verifyEmail(db, token);
    revalidatePath("/account");
  });
}

export async function requestPhoneOtpAction(
  input: RequestPhoneOtpInput,
): Promise<ActionResult<{ otpCode: string }>> {
  return toActionResult(async () => {
    const session = await requireSession();
    const parsed = requestPhoneOtpSchema.safeParse(input);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Input tidak valid");

    const row = await identityService.requestPhoneOtp(db, session.user.id, parsed.data.phone);
    return { otpCode: row.otpCode };
  });
}

export async function verifyPhoneOtpAction(input: VerifyPhoneOtpInput): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    const session = await requireSession();
    const parsed = verifyPhoneOtpSchema.safeParse(input);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Input tidak valid");

    await identityService.verifyPhoneOtp(db, session.user.id, parsed.data.otpCode);
    revalidatePath("/account");
  });
}

export async function submitIdentificationAction(
  input: SubmitIdentificationInput,
): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    const session = await requireSession();
    const parsed = submitIdentificationSchema.safeParse(input);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Input tidak valid");

    await identityService.submitIdentification(db, session.user.id, parsed.data);
    revalidatePath("/account");
    revalidatePath("/account/verify-identity");
  });
}

export async function createAddressAction(input: AddressInput): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    const session = await requireSession();
    const parsed = addressSchema.safeParse(input);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Input tidak valid");

    await identityService.createUserAddress(db, { ...parsed.data, userId: session.user.id });
    revalidatePath("/account/addresses");
  });
}

export async function deleteAddressAction(addressId: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    const session = await requireSession();
    if (!addressId) throw new ValidationError("addressId wajib diisi");
    await identityService.deleteUserAddress(db, addressId, session.user.id);
    revalidatePath("/account/addresses");
  });
}

/**
 * Payout destinations (audit U1.1). `userId` comes from the session, never the payload —
 * same rule as `createAddressAction`, and the reason `bankInfoSchema` does not have a
 * `userId` field to smuggle one in through.
 */
export async function createBankInfoAction(input: BankInfoInput): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    const session = await requireSession();
    const parsed = bankInfoSchema.safeParse(input);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Input tidak valid");

    await identityService.createUserBankInfo(db, { ...parsed.data, userId: session.user.id });
    revalidatePath("/account/bank-accounts");
  });
}

export async function deleteBankInfoAction(bankInfoId: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    const session = await requireSession();
    if (!bankInfoId) throw new ValidationError("bankInfoId wajib diisi");
    await identityService.deleteUserBankInfo(db, bankInfoId, session.user.id);
    revalidatePath("/account/bank-accounts");
  });
}
