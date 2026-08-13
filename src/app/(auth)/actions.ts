"use server";

import { headers } from "next/headers";
import { APIError } from "better-auth";
import { auth } from "@/lib/auth";
import { type ActionResult } from "@/lib/action-result";
import { ok, err } from "@/lib/result";
import { signUpSchema, signInSchema, type SignUpInput, type SignInInput } from "./schemas";

function mapAuthError(error: unknown): { code: string; message: string } {
  if (error instanceof APIError) {
    return { code: (error.body?.code as string) ?? "AUTH_ERROR", message: error.message };
  }
  console.error(error);
  return { code: "INTERNAL_ERROR", message: "Terjadi kesalahan, silakan coba lagi" };
}

/**
 * Calls Better Auth's own sign-up directly — `identity.service.signUp` is NOT called here
 * (UI plan §2.1). Better Auth writes the `user` row itself, including `phone` via
 * `additionalFields` configured in `src/lib/auth.ts`; `role` defaults to `"user"` there too —
 * "vendor" is not a signup choice, it's a capability gained later by creating a store
 * (docs/decisions/docs-decisions-migrasi-model-vendor-kapabilitas.md).
 */
export async function signUpAction(input: SignUpInput): Promise<ActionResult<{ redirectTo: string }>> {
  const parsed = signUpSchema.safeParse(input);
  if (!parsed.success) {
    return err({ code: "VALIDATION_ERROR", message: parsed.error.issues[0]?.message ?? "Input tidak valid" });
  }

  try {
    await auth.api.signUpEmail({
      body: {
        name: parsed.data.name,
        email: parsed.data.email,
        password: parsed.data.password,
        phone: parsed.data.phone,
      },
      headers: await headers(),
    });

    return ok({ redirectTo: "/" });
  } catch (error) {
    return err(mapAuthError(error));
  }
}

export async function signInAction(input: SignInInput): Promise<ActionResult<{ redirectTo: string }>> {
  const parsed = signInSchema.safeParse(input);
  if (!parsed.success) {
    return err({ code: "VALIDATION_ERROR", message: parsed.error.issues[0]?.message ?? "Input tidak valid" });
  }

  try {
    await auth.api.signInEmail({
      body: { email: parsed.data.email, password: parsed.data.password },
      headers: await headers(),
    });

    return ok({ redirectTo: "/" });
  } catch (error) {
    return err(mapAuthError(error));
  }
}
