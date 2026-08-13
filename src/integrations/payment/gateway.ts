/**
 * Payment gateway behind an interface (plan §2). Midtrans Snap is the production driver;
 * Fase 5 ships the mock so the whole checkout path is testable without a sandbox account.
 */
export type ChargeRequest = {
  /**
   * `payment_intent.id`. Stable across every retry and it outlives the cart, which a
   * cart-derived key does not — the cart is already `converted` by the time the gateway
   * is called (review C3).
   */
  idempotencyKey: string;
  orderId: string;
  amount: bigint;
};

export type ChargeResult = { reference: string };

/**
 * A timeout is NOT a failure — the charge may still succeed at the provider seconds
 * later. Callers must leave the intent recoverable rather than deciding either way
 * (review C1).
 */
export class GatewayTimeoutError extends Error {
  constructor(message = "Gateway timeout: hasil tidak diketahui") {
    super(message);
    this.name = "GatewayTimeoutError";
  }
}

export class GatewayRejectedError extends Error {
  constructor(message = "Gateway menolak pembayaran") {
    super(message);
    this.name = "GatewayRejectedError";
  }
}

export interface PaymentGateway {
  createCharge(request: ChargeRequest): Promise<ChargeResult>;
}

/** Records calls and replays a scripted outcome — enough to drive C1/C5 in tests. */
export class MockGateway implements PaymentGateway {
  readonly calls: ChargeRequest[] = [];
  private behaviour: "succeed" | "timeout" | "reject" = "succeed";

  setBehaviour(behaviour: "succeed" | "timeout" | "reject"): void {
    this.behaviour = behaviour;
  }

  async createCharge(request: ChargeRequest): Promise<ChargeResult> {
    this.calls.push(request);
    if (this.behaviour === "timeout") throw new GatewayTimeoutError();
    if (this.behaviour === "reject") throw new GatewayRejectedError();
    return { reference: `mock-${request.idempotencyKey}` };
  }

  /** Charges seen for one idempotency key — proves retries do not double-charge. */
  callsFor(idempotencyKey: string): ChargeRequest[] {
    return this.calls.filter((call) => call.idempotencyKey === idempotencyKey);
  }
}

/** No Midtrans adapter exists yet — always mock in M1 (mirrors `delivery.service.getDefaultProvider`). */
export function getDefaultGateway(): PaymentGateway {
  return new MockGateway();
}
