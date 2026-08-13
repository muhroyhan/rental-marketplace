import type { db as Db } from "./client";

/** The root connection pool handle. Opens a real transaction when asked. */
export type Database = typeof Db;

/** A handle inside an open transaction. `tx.transaction()` on this is a SAVEPOINT. */
export type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];

/**
 * Anything that can run a query — the pool or an open transaction.
 *
 * Fase 5 needs checkout to hold reservations, promo quota, the order rows and the ledger
 * in ONE transaction, which is impossible while every service insists on opening its own
 * (review A1). Two hard Postgres limits make nesting a non-answer:
 *
 *  - `SET TRANSACTION ISOLATION LEVEL` is rejected once a transaction has run any query,
 *    so a SERIALIZABLE unit nested inside another transaction silently loses the isolation
 *    level it depends on.
 *  - After `40001` the transaction is dead outright; `ROLLBACK TO SAVEPOINT` is refused
 *    with `25P01`. Retry therefore only works at the OUTERMOST boundary, never nested.
 *
 * So each service exposes two entry points: `doX(tx, …)` does pure DB work and assumes the
 * caller owns the transaction, and `x(db, …)` is the thin wrapper that opens one for
 * standalone callers. Read-only helpers take `Executor` and work under either.
 */
export type Executor = Database | Tx;
