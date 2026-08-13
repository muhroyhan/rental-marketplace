import { and, eq, sql } from "drizzle-orm";
import type { Executor, Tx } from "@/db/executor";
import {
  ledgerAccount,
  ledgerEntry,
  ledgerTransaction,
  type ledgerAccountKindEnum,
  type ledgerTransactionKindEnum,
} from "@/db/schema/ledger";
import type { Rupiah } from "@/lib/money";
import { ValidationError } from "@/lib/errors";

export type AccountKind = (typeof ledgerAccountKindEnum)["enumValues"][number];
export type TransactionKind = (typeof ledgerTransactionKindEnum)["enumValues"][number];

/**
 * ## Sign convention
 *
 * Every `ledger_transaction` sums to exactly zero (plan §7.2, enforced by the deferred
 * constraint trigger). To make that arithmetic work with a single signed column:
 *
 * - `platform_cash` is an ASSET — **positive means cash we actually hold**. It moves only
 *   when money crosses the system boundary: in from the gateway, out on a withdrawal.
 * - Every obligation/revenue account is stored **negative for what we owe or earned**:
 *   `renter_balance`, `renter_balance_reserved`, `vendor_pending`, `vendor_available`,
 *   `deposit_held`, `courier_payable`, `platform_revenue`.
 * - `promo_expense` is a cost, so it accumulates **positive** like an asset does.
 *
 * A consequence worth stating plainly, because it is easy to get backwards: spending a
 * renter's existing balance does NOT increase `platform_cash`. That money was already
 * ours to hold; what changes is who we owe it to. So for a split payment,
 * `platform_cash` only ever receives the GATEWAY portion. See `assertOrderFullyCaptured`
 * for the invariant that actually pins the total.
 *
 * `accountBalance` returns the raw signed sum. Use `renterSpendableBalance` when you want
 * the number a human would recognise.
 */
export type EntryInput = {
  kind: AccountKind;
  /** userId / storeId / orderLineId for scoped accounts; omit for singletons. */
  scopeId?: string | null;
  amount: Rupiah;
};

export async function getOrCreateAccount(
  tx: Tx,
  kind: AccountKind,
  scopeId?: string | null,
): Promise<string> {
  const scope = scopeId ?? null;

  const existing = await tx
    .select({ id: ledgerAccount.id })
    .from(ledgerAccount)
    .where(
      and(
        eq(ledgerAccount.kind, kind),
        scope === null ? sql`${ledgerAccount.scopeId} IS NULL` : eq(ledgerAccount.scopeId, scope),
      ),
    );
  if (existing.length > 0) return existing[0].id;

  const [created] = await tx
    .insert(ledgerAccount)
    .values({ kind, scopeId: scope })
    .onConflictDoNothing()
    .returning({ id: ledgerAccount.id });
  if (created) return created.id;

  // Lost an insert race — the unique index means the winner's row is there now.
  const [row] = await tx
    .select({ id: ledgerAccount.id })
    .from(ledgerAccount)
    .where(
      and(
        eq(ledgerAccount.kind, kind),
        scope === null ? sql`${ledgerAccount.scopeId} IS NULL` : eq(ledgerAccount.scopeId, scope),
      ),
    );
  return row.id;
}

/**
 * Post one balanced ledger transaction. Zero-amount entries are dropped — they carry no
 * information and only make the audit trail noisier.
 *
 * The sum-zero check here is a fast, readable failure; the database's deferred constraint
 * trigger is the real guarantee and still runs at COMMIT.
 */
export async function postLedgerTransaction(
  tx: Tx,
  input: {
    kind: TransactionKind;
    entries: readonly EntryInput[];
    orderId?: string | null;
    orderLineId?: string | null;
    description?: string;
    /**
     * Set by scheduled jobs so a re-run collides on the UNIQUE index instead of moving
     * money twice (review C2/F1). Interactive paths leave it unset — they are already
     * guarded by the state machine, and NULLs do not collide under a UNIQUE index.
     */
    idempotencyKey?: string;
  },
): Promise<string | null> {
  const entries = input.entries.filter((entry) => entry.amount !== 0n);
  if (entries.length === 0) return null;

  const total = entries.reduce((sum, entry) => sum + entry.amount, 0n);
  if (total !== 0n) {
    throw new ValidationError(
      `Ledger transaction '${input.kind}' tidak balance: SUM(amount) = ${total}`,
    );
  }

  const [transaction] = await tx
    .insert(ledgerTransaction)
    .values({
      kind: input.kind,
      orderId: input.orderId ?? null,
      orderLineId: input.orderLineId ?? null,
      description: input.description,
      idempotencyKey: input.idempotencyKey ?? null,
    })
    .returning({ id: ledgerTransaction.id });

  for (const entry of entries) {
    const accountId = await getOrCreateAccount(tx, entry.kind, entry.scopeId);
    await tx.insert(ledgerEntry).values({
      ledgerTransactionId: transaction.id,
      accountId,
      amount: entry.amount,
    });
  }

  return transaction.id;
}

/** Raw signed sum for an account. See the sign convention above before interpreting it. */
export async function accountBalance(
  executor: Executor,
  kind: AccountKind,
  scopeId?: string | null,
): Promise<Rupiah> {
  const scope = scopeId ?? null;

  const [row] = await executor
    .select({ total: sql<string>`COALESCE(SUM(${ledgerEntry.amount}), 0)::text` })
    .from(ledgerEntry)
    .innerJoin(ledgerAccount, eq(ledgerEntry.accountId, ledgerAccount.id))
    .where(
      and(
        eq(ledgerAccount.kind, kind),
        scope === null ? sql`${ledgerAccount.scopeId} IS NULL` : eq(ledgerAccount.scopeId, scope),
      ),
    );

  return BigInt(row?.total ?? "0");
}

/** What the renter would recognise as their balance: positive means they have money. */
export async function renterSpendableBalance(
  executor: Executor,
  userId: string,
): Promise<Rupiah> {
  return -(await accountBalance(executor, "renter_balance", userId));
}

/** Balance currently earmarked for an in-flight checkout (review C1). Positive. */
export async function renterReservedBalance(
  executor: Executor,
  userId: string,
): Promise<Rupiah> {
  return -(await accountBalance(executor, "renter_balance_reserved", userId));
}

/** Cash actually received from the gateway for one order. */
export async function platformCashForOrder(
  executor: Executor,
  orderId: string,
): Promise<Rupiah> {
  const [row] = await executor
    .select({ total: sql<string>`COALESCE(SUM(${ledgerEntry.amount}), 0)::text` })
    .from(ledgerEntry)
    .innerJoin(ledgerAccount, eq(ledgerEntry.accountId, ledgerAccount.id))
    .innerJoin(ledgerTransaction, eq(ledgerEntry.ledgerTransactionId, ledgerTransaction.id))
    .where(and(eq(ledgerTransaction.orderId, orderId), eq(ledgerAccount.kind, "platform_cash")));

  return BigInt(row?.total ?? "0");
}

/**
 * Total funding recorded against an order across ALL `payment_capture` transactions.
 *
 * Split payment means capture is decomposed per funding source (review B2), so this
 * deliberately sums every capture rather than reading one row. It measures funding by the
 * money coming IN — `platform_cash` for the gateway leg, `renter_balance_reserved` being
 * released for the balance leg — so the two legs add up to what the renter was charged.
 */
export async function capturedForOrder(executor: Executor, orderId: string): Promise<Rupiah> {
  const [row] = await executor
    .select({ total: sql<string>`COALESCE(SUM(${ledgerEntry.amount}), 0)::text` })
    .from(ledgerEntry)
    .innerJoin(ledgerAccount, eq(ledgerEntry.accountId, ledgerAccount.id))
    .innerJoin(ledgerTransaction, eq(ledgerEntry.ledgerTransactionId, ledgerTransaction.id))
    .where(
      and(
        eq(ledgerTransaction.orderId, orderId),
        eq(ledgerTransaction.kind, "payment_capture"),
        sql`${ledgerAccount.kind} IN ('platform_cash', 'renter_balance_reserved')`,
      ),
    );

  return BigInt(row?.total ?? "0");
}

export class LedgerInvariantError extends ValidationError {
  constructor(message: string) {
    super(message);
  }
}

/**
 * The Fase 5 ledger DoD, stated so it can actually fail (review B1).
 *
 * "Ledger balance nol" alone is vacuous — an order with no entries satisfies it. The two
 * checks that mean something:
 *
 *  1. Every transaction sums to zero. Already guaranteed by the deferred constraint
 *     trigger; re-checked here so a violation names the order rather than surfacing as a
 *     raw `23514` at COMMIT.
 *  2. Total captured funding equals the frozen `capturedTotal` — the invariant that had no
 *     enforcer before. Note this is NOT "platform_cash == capturedTotal": with split
 *     payment `platform_cash` only receives the gateway leg.
 */
export async function assertOrderFullyCaptured(
  executor: Executor,
  orderId: string,
  expectedCapturedTotal: Rupiah,
): Promise<void> {
  const unbalanced = await executor
    .select({
      transactionId: ledgerEntry.ledgerTransactionId,
      total: sql<string>`SUM(${ledgerEntry.amount})::text`,
    })
    .from(ledgerEntry)
    .innerJoin(ledgerTransaction, eq(ledgerEntry.ledgerTransactionId, ledgerTransaction.id))
    .where(eq(ledgerTransaction.orderId, orderId))
    .groupBy(ledgerEntry.ledgerTransactionId)
    .having(sql`SUM(${ledgerEntry.amount}) <> 0`);

  if (unbalanced.length > 0) {
    throw new LedgerInvariantError(
      `Order ${orderId} punya ${unbalanced.length} ledger transaction yang tidak balance`,
    );
  }

  const captured = await capturedForOrder(executor, orderId);
  if (captured !== expectedCapturedTotal) {
    throw new LedgerInvariantError(
      `Order ${orderId}: total capture ${captured} != capturedTotal ${expectedCapturedTotal}`,
    );
  }
}

/** Zero ledger rows for an order — the correct state while it is still `awaitingPayment`. */
export async function countLedgerTransactionsForOrder(
  executor: Executor,
  orderId: string,
): Promise<number> {
  const [row] = await executor
    .select({ total: sql<number>`count(*)::int` })
    .from(ledgerTransaction)
    .where(eq(ledgerTransaction.orderId, orderId));
  return row?.total ?? 0;
}
