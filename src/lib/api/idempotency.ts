import "server-only";
import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { db } from "@/db/client";
import { apiIdempotency } from "@/db/schema/api";
import { ConflictError, ValidationError } from "@/lib/errors";
import { sqlStateOf, SQLSTATE } from "@/modules/availability/policy";
import type { ApiActor } from "./actor";

/**
 * Replay the response of a request the client already made but never heard back about.
 *
 * See `db/schema/api.ts` for why this exists: NOT to stop duplicate orders — the cart guard
 * already does, and it was probed — but so a timed-out retry can recover its own `orderId`
 * instead of receiving an unusable 409.
 *
 * ## Claiming the key is an INSERT, not a read
 *
 * A read-then-write would let two concurrent retries both miss the row and both execute. The
 * claim is an insert against a UNIQUE index, so the loser gets `23505` and takes the replay
 * path — the same reasoning as the reservation and withdrawal guards elsewhere in this
 * project.
 */
export type IdempotentOutcome = { status: number; body: unknown };

function hashBody(body: unknown): string {
  return createHash("sha256").update(JSON.stringify(body ?? null)).digest("hex");
}

export function requireIdempotencyKey(req: Request): string {
  const key = req.headers.get("idempotency-key")?.trim();
  if (!key) {
    throw new ValidationError(
      "Header Idempotency-Key wajib diisi untuk endpoint ini — kirim ulang dengan kunci yang sama jika request sebelumnya timeout",
    );
  }
  if (key.length > 200) throw new ValidationError("Idempotency-Key terlalu panjang (maks 200 karakter)");
  return key;
}

export async function withIdempotency(
  input: { actor: ApiActor; key: string; endpoint: string; body: unknown },
  run: () => Promise<IdempotentOutcome>,
): Promise<IdempotentOutcome> {
  const requestHash = hashBody(input.body);

  try {
    await db.insert(apiIdempotency).values({
      userId: input.actor.userId,
      key: input.key,
      endpoint: input.endpoint,
      requestHash,
      state: "in_progress",
    });
  } catch (error) {
    if (sqlStateOf(error) !== SQLSTATE.UNIQUE_VIOLATION) throw error;
    return replayExisting(input, requestHash);
  }

  try {
    const outcome = await run();
    await db
      .update(apiIdempotency)
      .set({
        state: "completed",
        responseStatus: outcome.status,
        responseBody: outcome.body as object,
        completedAt: new Date(),
      })
      .where(and(eq(apiIdempotency.userId, input.actor.userId), eq(apiIdempotency.key, input.key)));
    return outcome;
  } catch (error) {
    /**
     * A failed attempt releases the key. Keeping it would pin the client to a permanent
     * failure: a retry of a request that failed on a transient conflict could never succeed,
     * because the key would replay the error forever.
     */
    await db
      .delete(apiIdempotency)
      .where(and(eq(apiIdempotency.userId, input.actor.userId), eq(apiIdempotency.key, input.key)));
    throw error;
  }
}

async function replayExisting(
  input: { actor: ApiActor; key: string; endpoint: string },
  requestHash: string,
): Promise<IdempotentOutcome> {
  const [existing] = await db
    .select()
    .from(apiIdempotency)
    .where(and(eq(apiIdempotency.userId, input.actor.userId), eq(apiIdempotency.key, input.key)));

  if (!existing) {
    // The row was deleted between the failed insert and this read — the original attempt
    // errored and released the key. Telling the client to retry is honest; silently
    // re-running here would execute outside the claim we just lost.
    throw new ConflictError("Request sebelumnya gagal, silakan kirim ulang");
  }

  if (existing.endpoint !== input.endpoint || existing.requestHash !== requestHash) {
    throw new ConflictError(
      "Idempotency-Key ini sudah dipakai untuk request yang berbeda — gunakan kunci baru",
    );
  }

  if (existing.state === "in_progress") {
    throw new ConflictError("Request dengan Idempotency-Key ini sedang diproses, coba lagi sebentar");
  }

  return { status: existing.responseStatus ?? 200, body: existing.responseBody };
}
