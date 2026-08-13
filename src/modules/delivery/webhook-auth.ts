import { timingSafeEqual } from "node:crypto";
import { UnauthorizedError } from "@/lib/errors";
import { env } from "@/env";

/**
 * The header the courier presents its shared secret in.
 *
 * Biteship's webhook payload carries no signature of its own (the same gap that forced
 * `handleDeliveryWebhook` to synthesise its idempotency key), so what is verified here is
 * a shared token we configure on their dashboard, not an HMAC over the body. If a Biteship
 * sandbox key is ever provisioned, confirm this header name against their live docs before
 * trusting it — the mechanism is right either way, the spelling is the part that can drift.
 */
export const COURIER_WEBHOOK_TOKEN_HEADER = "x-courier-webhook-token";

/**
 * Guard for `/api/webhooks/courier`, gated on a secret that is OPTIONAL by design.
 *
 * `api/webhooks/payment` verifies nothing and says why: only `MockGateway` exists, so
 * there is no shared secret to check against. The courier side is not in that position —
 * Biteship is a real provider with a real sandbox — but this project runs on the mock
 * driver in every environment (`BITESHIP_API_KEY` unset, plan §2's "sandbox kalau gratis").
 *
 * So the rule matches how the project already treats every third-party credential: absent
 * secret means the mock world, and the endpoint behaves exactly like the payment webhook.
 * Present secret means a real integration, and it is enforced. What is deliberately NOT
 * offered is a middle setting where a configured secret can be skipped — the moment a
 * deployment has one, a request without it is refused.
 *
 * `expectedToken` is a defaulted parameter rather than read straight from `env` inside the
 * body, the same shape as `assertSimulatorEnabled(nodeEnv = env.NODE_ENV)`: it makes both
 * arms testable without stubbing the module-level env parse.
 */
export function assertCourierWebhookAuthorized(
  request: Request,
  expectedToken: string | undefined = env.BITESHIP_WEBHOOK_TOKEN,
): void {
  if (!expectedToken) return;

  const presented = request.headers.get(COURIER_WEBHOOK_TOKEN_HEADER);
  if (!presented || !constantTimeEquals(presented, expectedToken)) {
    throw new UnauthorizedError("Token webhook kurir tidak valid");
  }
}

/**
 * Length is compared first because `timingSafeEqual` THROWS on mismatched lengths rather
 * than returning false. That leaks length either way; what it must not leak is how many
 * leading bytes of a correct-length guess were right, which is the comparison that follows.
 */
function constantTimeEquals(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}
