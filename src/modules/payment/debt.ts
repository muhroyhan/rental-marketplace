import { and, eq } from "drizzle-orm";
import type { Tx } from "@/db/executor";
import { debtClaim } from "@/db/schema/payment";
import type { Rupiah } from "@/lib/money";
import { renterSpendableBalance } from "@/modules/ledger/service";

/**
 * Keep `debt_claim` in step with the balance it materialises (review P2.1).
 *
 * ## The invariant this restores
 *
 * `an outstanding debt_claim` ⟹ `renterSpendableBalance < 0`, and while outstanding its
 * `amount` equals exactly what the balance is short by. `planFunding` already documents that
 * it relies on this; nothing enforced it.
 *
 * A `debt_claim` is the MATERIALISATION of an already-negative balance — the row exists so
 * checkout has something to lock (review E1), not because it is a second store of value. The
 * raw `renter_balance` account already nets the debt out. So once a credit pushes the balance
 * back up, the debt is ALREADY paid in the ledger and the row is stale. `openOrGrowDebtClaim`
 * only ever grows; nothing shrank it.
 *
 * Left stale, the next checkout bills `capturedTotal + debtAmount` against a balance that has
 * already absorbed the debt. That is not merely double-billing: `balancePortion` then exceeds
 * the order's own value, `gatewayLeg` goes negative, and `captureEntriesForLeg` splits every
 * obligation by a negative weight — over-crediting the vendor and losing the gateway's cash
 * from the books entirely, all with the sum-zero trigger satisfied.
 *
 * ## What it does NOT do
 *
 * No ledger entries. There is nothing to move — the balance is already correct, which is the
 * whole point. This only reconciles the row that describes it. Calling it after a credit that
 * did not clear anything is a cheap no-op.
 *
 * `attached` claims are left alone: they belong to a checkout already in flight whose
 * `balancePortion` was frozen from the balance as it stood, and that checkout's capture path
 * settles them. Same reasoning `openOrGrowDebtClaim` uses for skipping them.
 */
export async function settleDebtFromBalance(tx: Tx, userId: string): Promise<Rupiah> {
  const [claim] = await tx
    .select()
    .from(debtClaim)
    .where(and(eq(debtClaim.userId, userId), eq(debtClaim.state, "outstanding")));
  if (!claim) return 0n;

  const spendable = await renterSpendableBalance(tx, userId);
  const stillOwed = spendable < 0n ? -spendable : 0n;
  // The claim can only shrink here. A NEW late fee grows it through `openOrGrowDebtClaim`,
  // which is the only path allowed to raise it.
  const target = stillOwed < claim.amount ? stillOwed : claim.amount;
  if (target === claim.amount) return 0n;

  const cleared = claim.amount - target;

  if (target === 0n) {
    await tx
      .update(debtClaim)
      .set({ state: "settled", settledAt: new Date() })
      .where(and(eq(debtClaim.id, claim.id), eq(debtClaim.state, "outstanding")));
  } else {
    await tx
      .update(debtClaim)
      .set({ amount: target })
      .where(and(eq(debtClaim.id, claim.id), eq(debtClaim.state, "outstanding")));
  }

  return cleared;
}
