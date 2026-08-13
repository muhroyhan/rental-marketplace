/**
 * Payout behind an interface (plan §2: Midtrans Payouts in production, mock in dev).
 *
 * Shaped after `DeliveryProvider`, NOT after `PaymentGateway` (review P1.5). `PaymentGateway`
 * has only `createCharge` and no way to ask how a call ended — acceptable for money coming
 * IN, because a webhook always follows and money stuck in flight harms nobody. A payout is
 * the opposite: a request left hanging holds someone else's money, and this is the one
 * operation the platform cannot reverse on its own. So the interface carries a status query,
 * and `reconcile-withdrawals` uses it.
 */
export type PayoutRequest = {
  /**
   * `withdrawal_request.id` — created and COMMITTED before this call (review P1.2), so every
   * retry of the same payout carries the same key and the provider can collapse them.
   */
  idempotencyKey: string;
  amount: bigint;
  bankName: string;
  accountNumber: string;
  accountHolderName: string;
};

export type PayoutResult = { reference: string };

/**
 * What the provider says happened.
 *
 * Four values, and the split between the last two is the point (review Q2.1). `pending` means
 * "still working on it"; `unknown` means "I have no record of this reference at all". Neither
 * is a failure, and collapsing `unknown` into `failed` is how a stateless driver ends up
 * reversing healthy payouts: the mock's status map is per-instance, `getDefaultPayoutProvider`
 * hands out a FRESH instance, so every reference the hourly reconcile job asked about came
 * back `failed` and the funds bounced. Only a provider that positively asserts a failure may
 * unwind money.
 */
export type PayoutStatus = "pending" | "paid" | "failed" | "unknown";

/**
 * A timeout is NOT a failure — the transfer may still complete seconds later. The caller
 * must leave the request `processing` and let reconciliation decide (review P1.4), exactly
 * as `GatewayTimeoutError` forces on the charge side.
 */
export class PayoutTimeoutError extends Error {
  constructor(message = "Payout timeout: hasil tidak diketahui") {
    super(message);
    this.name = "PayoutTimeoutError";
  }
}

/** The provider refused outright — a definite "no money moved". */
export class PayoutRejectedError extends Error {
  constructor(message = "Payout ditolak provider") {
    super(message);
    this.name = "PayoutRejectedError";
  }
}

export interface PayoutProvider {
  readonly name: "midtrans" | "mock";
  createPayout(request: PayoutRequest): Promise<PayoutResult>;
  getPayoutStatus(reference: string): Promise<PayoutStatus>;
}

/**
 * Deterministic fake. Collapses repeat calls on `idempotencyKey` the way a real provider
 * does — which is what makes "same key twice = one disbursement" testable at all.
 */
export class MockPayoutProvider implements PayoutProvider {
  readonly name = "mock" as const;

  readonly calls: PayoutRequest[] = [];
  private readonly byKey = new Map<string, string>();
  private readonly statuses = new Map<string, PayoutStatus>();
  private behaviour: "succeed" | "timeout" | "reject" = "succeed";

  setBehaviour(behaviour: "succeed" | "timeout" | "reject"): void {
    this.behaviour = behaviour;
  }

  async createPayout(request: PayoutRequest): Promise<PayoutResult> {
    this.calls.push(request);

    if (this.behaviour === "reject") throw new PayoutRejectedError();
    if (this.behaviour === "timeout") {
      /**
       * The honest simulation of a timeout: the provider DID accept it, we just never heard.
       * Recording it here is what lets a test prove reconciliation finds the truth later
       * instead of the request hanging forever.
       */
      const reference = this.byKey.get(request.idempotencyKey) ?? `mock-payout-${request.idempotencyKey}`;
      this.byKey.set(request.idempotencyKey, reference);
      this.statuses.set(reference, "pending");
      throw new PayoutTimeoutError();
    }

    // Idempotent: the same key never disburses twice.
    const existing = this.byKey.get(request.idempotencyKey);
    if (existing) return { reference: existing };

    const reference = `mock-payout-${request.idempotencyKey}`;
    this.byKey.set(request.idempotencyKey, reference);
    this.statuses.set(reference, "pending");
    return { reference };
  }

  /**
   * A reference this instance never issued is `unknown`, NOT `failed` (Q2.1). The map lives in
   * process memory, so a reference created by another instance — or by this one before a
   * restart — is genuinely unknown to it. Claiming "failed" there was a lie that reconciliation
   * believed.
   */
  async getPayoutStatus(reference: string): Promise<PayoutStatus> {
    return this.statuses.get(reference) ?? "unknown";
  }

  /** Test hook: what the provider will report next time it is asked. */
  setStatus(reference: string, status: PayoutStatus): void {
    this.statuses.set(reference, status);
  }

  /** How many DISTINCT disbursements this key produced — the double-payout assertion. */
  disbursementsFor(idempotencyKey: string): number {
    return this.byKey.has(idempotencyKey) ? 1 : 0;
  }

  callsFor(idempotencyKey: string): PayoutRequest[] {
    return this.calls.filter((c) => c.idempotencyKey === idempotencyKey);
  }
}

/** No Midtrans Payouts adapter yet — always mock in M2 (mirrors `getDefaultGateway`). */
export function getDefaultPayoutProvider(): PayoutProvider {
  return new MockPayoutProvider();
}
