import { periodsOverlap, type Period } from "./period";

export type ReservationState = "hold" | "confirmed" | "released" | "blocked";

/** Minimal structural shape — deliberately not the Drizzle row, so this file stays pure. */
export type ReservationLike = {
  slotIndex: number;
  state: ReservationState;
  period: Period;
  /** Only meaningful for `hold`. */
  expiresAt?: Date | null;
};

/**
 * Does this reservation still occupy its slot?
 *
 * An expired hold does NOT (review A8). The DB exclusion constraint cannot make this
 * call — its WHERE clause must be immutable, so it cannot reference `now()` — which is
 * why an expired hold keeps blocking at the DB level until something releases it. The
 * service compensates by releasing expired holds for the item it is about to touch,
 * turning the 10-minute cron into a safety net instead of the critical path.
 */
export function occupiesSlot(reservation: ReservationLike, now: Date): boolean {
  switch (reservation.state) {
    case "confirmed":
    case "blocked":
      return true;
    case "hold":
      return reservation.expiresAt == null || reservation.expiresAt.getTime() > now.getTime();
    case "released":
      return false;
  }
}

export function isExpiredHold(reservation: ReservationLike, now: Date): boolean {
  return (
    reservation.state === "hold" &&
    reservation.expiresAt != null &&
    reservation.expiresAt.getTime() <= now.getTime()
  );
}

/**
 * Slots free for `period`, ascending.
 *
 * `item.outstanding_quantity` is deliberately absent: a period-less counter cannot map
 * onto a specific slot, so unavailable units are `blocked` reservations instead
 * (review A11).
 */
export function computeFreeSlots(input: {
  quantity: number;
  reservations: readonly ReservationLike[];
  period: Period;
  now: Date;
}): number[] {
  const taken = new Set<number>();
  for (const reservation of input.reservations) {
    if (!occupiesSlot(reservation, input.now)) continue;
    if (!periodsOverlap(reservation.period, input.period)) continue;
    taken.add(reservation.slotIndex);
  }

  const free: number[] = [];
  for (let slot = 0; slot < input.quantity; slot++) {
    if (!taken.has(slot)) free.push(slot);
  }
  return free;
}

export function availableQty(input: {
  quantity: number;
  reservations: readonly ReservationLike[];
  period: Period;
  now: Date;
}): number {
  return computeFreeSlots(input).length;
}

/**
 * Pick `qty` slots, lowest first.
 *
 * Determinism is load-bearing, not cosmetic: combine-delivery checkouts insert several
 * reservations in one transaction, and two concurrent checkouts touching the same items
 * in opposite orders deadlock (review A9). A total order over (itemId, slotIndex) makes
 * every transaction acquire its GiST locks in the same sequence.
 */
export function allocateSlots(freeSlots: readonly number[], qty: number): number[] | null {
  if (qty <= 0) return null;
  if (freeSlots.length < qty) return null;
  return [...freeSlots].sort((a, b) => a - b).slice(0, qty);
}

/**
 * A reservation request, before slots are assigned.
 *
 * `cartLineId` rides along on the request rather than in a separate map keyed by `itemId`:
 * a cart may legitimately hold two lines for the SAME item over different periods, and an
 * itemId-keyed map silently maps both reservations to one line (review F2).
 */
export type SlotRequest = { itemId: string; qty: number; period: Period; cartLineId?: string };

/** Total order for insert sequencing — see `allocateSlots` for why (review A9). */
export function sortRequestsDeterministically(requests: readonly SlotRequest[]): SlotRequest[] {
  return [...requests].sort(
    (a, b) =>
      a.itemId.localeCompare(b.itemId) || a.period.start.getTime() - b.period.start.getTime(),
  );
}

// ---------------------------------------------------------------------------
// Error classification & retry (review A5 + A9 + B1)
// ---------------------------------------------------------------------------

export type DbErrorAction = "retry" | "conflict" | "rethrow";

export const SQLSTATE = {
  SERIALIZATION_FAILURE: "40001",
  DEADLOCK_DETECTED: "40P01",
  EXCLUSION_VIOLATION: "23P01",
  UNIQUE_VIOLATION: "23505",
  /** A row is still referenced elsewhere — e.g. deleting a category a live item still points at. */
  FOREIGN_KEY_VIOLATION: "23503",
} as const;

/**
 * Read the SQLSTATE, walking the `cause` chain.
 *
 * Drizzle rethrows driver failures wrapped in its own `Error` ("Failed query: ...") and
 * hangs the original `PostgresError` off `.cause`, so reading `error.code` on the top
 * frame finds nothing and every conflict would be misclassified as `rethrow` — i.e. a
 * raw 500, exactly the failure A5 set out to prevent.
 */
/** SQLSTATE is always exactly five alphanumerics, e.g. `23505`, `40001`, `40P01`. */
const SQLSTATE_PATTERN = /^[0-9A-Z]{5}$/;

export function sqlStateOf(error: unknown): string | undefined {
  let current: unknown = error;

  for (let depth = 0; depth < 8 && typeof current === "object" && current !== null; depth++) {
    const code = (current as { code?: unknown }).code;
    /**
     * Only a real SQLSTATE ends the walk. `AppError` also carries a `code` — `"CONFLICT"`,
     * `"NOT_FOUND"` — and accepting any string here meant an `AppError` wrapping a
     * Postgres error shadowed it, so a caller checking for `23505` on a `ConflictError`
     * never saw it and the idempotency-key collision escaped as a hard failure.
     */
    if (typeof code === "string" && SQLSTATE_PATTERN.test(code)) return code;
    current = (current as { cause?: unknown }).cause;
  }

  return undefined;
}

/**
 * The plan only designed for `40001`, which leaves two real cases mishandled:
 *
 * - `40P01` (deadlock) escapes as a raw 500 even though it is perfectly retryable —
 *   combine delivery makes it reachable whenever two checkouts touch the same items in
 *   crossing order.
 * - `23P01` (exclusion violation) is what a reschedule/checkout collision actually
 *   raises. It must NOT be retried: the period is genuinely taken, so retrying just
 *   burns the budget and fails again. It maps to a user-facing ConflictError.
 */
export function classifyDbError(error: unknown): DbErrorAction {
  switch (sqlStateOf(error)) {
    case SQLSTATE.SERIALIZATION_FAILURE:
    case SQLSTATE.DEADLOCK_DETECTED:
      return "retry";
    case SQLSTATE.EXCLUSION_VIOLATION:
    case SQLSTATE.UNIQUE_VIOLATION:
      return "conflict";
    default:
      return "rethrow";
  }
}

export const RETRY_POLICY = {
  /** Attempts total, not retries-after-the-first. */
  maxAttempts: 3,
  baseDelayMs: 40,
  maxDelayMs: 500,
} as const;

/**
 * Full jitter: `random(0, min(cap, base * 2^attempt))`.
 *
 * Jitter is required, not a nicety — deterministic backoff makes competing transactions
 * wake together and collide again in lockstep (review B1).
 */
export function computeRetryDelayMs(
  attempt: number,
  random: () => number = Math.random,
  policy: { baseDelayMs: number; maxDelayMs: number } = RETRY_POLICY,
): number {
  const ceiling = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** Math.max(0, attempt));
  return Math.floor(random() * ceiling);
}

/**
 * Why a checkout failed after the retry budget ran out.
 *
 * `sold_out` and `lost_race` need different UI: one is a dead end and must not offer a
 * retry button, the other should (review B3 — the copy itself is deferred, but the
 * distinction is cheap to compute here and callers need it).
 */
export function classifyExhaustion(remainingQty: number): "sold_out" | "lost_race" {
  return remainingQty <= 0 ? "sold_out" : "lost_race";
}
