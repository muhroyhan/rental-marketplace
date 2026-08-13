import "server-only";
import { db } from "@/db/client";
import { listUserBankInfo } from "@/modules/identity/queries";
import {
  blockingDebt,
  listWithdrawalHistory,
  listWithdrawals,
  reservedBalance,
  withdrawableBalance,
  type WithdrawalScope,
} from "@/modules/withdrawal/service";
import type {
  BankOption,
  SerializedWithdrawal,
} from "@/components/renthub/withdrawal-manager";

/**
 * Everything `/account/withdrawals` and `/vendor/withdrawals` render, assembled once
 * (audit U1.8/U1.16).
 *
 * Bank details come from `listUserBankInfo` for the SAME user rather than a second joined
 * query: `withdrawal_request.bank_info_id` is `onDelete: "restrict"`, so an account any
 * withdrawal references still exists and the map is always complete.
 *
 * `server-only` for the same reason the order-detail loader has it — an accidental client
 * import becomes a build error instead of bundling the Postgres driver.
 */
export async function loadWithdrawalView(input: {
  scope: WithdrawalScope;
  scopeId: string;
  userId: string;
}): Promise<{
  availableBalance: string;
  reservedBalance: string;
  bankAccounts: BankOption[];
  withdrawals: SerializedWithdrawal[];
  hasBlockingDebt: boolean;
}> {
  const [available, reserved, accounts, rows, debt] = await Promise.all([
    withdrawableBalance(db, input.scope, input.scopeId),
    reservedBalance(db, input.scope, input.scopeId),
    listUserBankInfo(db, input.userId),
    listWithdrawals(db, { scope: input.scope, scopeId: input.scopeId }),
    blockingDebt(db, input.userId),
  ]);

  const bankById = new Map(accounts.map((account) => [account.id, account]));

  const withdrawals: SerializedWithdrawal[] = await Promise.all(
    rows
      // Newest first — `listWithdrawals` orders oldest-first for the ops queue's benefit,
      // but a person looking at their own history wants the most recent one at the top.
      .slice()
      .reverse()
      .map(async (row) => {
        const bank = bankById.get(row.bankInfoId);
        const history = await listWithdrawalHistory(db, row.id);

        return {
          id: row.id,
          state: row.state,
          amount: row.amount.toString(),
          bankName: bank?.bankName ?? "—",
          accountNumber: bank?.accountNumber ?? "—",
          accountHolderName: bank?.accountHolderName ?? "—",
          providerReference: row.providerReference,
          failureReason: row.failureReason,
          dispatchedAt: row.dispatchedAt?.toISOString() ?? null,
          settledAt: row.settledAt?.toISOString() ?? null,
          createdAt: row.createdAt.toISOString(),
          history: history.map((entry) => ({
            id: entry.id,
            fromState: entry.fromState,
            toState: entry.toState,
            reason: entry.reason,
            createdAt: entry.createdAt.toISOString(),
          })),
        };
      }),
  );

  return {
    availableBalance: available.toString(),
    reservedBalance: reserved.toString(),
    bankAccounts: accounts.map((account) => ({
      id: account.id,
      label: `${account.bankName} · ${account.accountNumber} (${account.accountHolderName})`,
    })),
    withdrawals,
    hasBlockingDebt: debt !== null,
  };
}
