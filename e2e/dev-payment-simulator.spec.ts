import { test, expect } from "./fixtures";

const TIER = { minDurationHours: 24, pricePerUnit: 100_000n };
const PERIOD = {
  start: new Date("2030-03-10T03:00:00.000Z"),
  end: new Date("2030-03-12T03:00:00.000Z"),
};

test.describe.configure({ mode: "serial" });

test.describe("Task 7 — Dev payment simulator seam", () => {
  test("DEV-001 — validate blank/unknown/terminal input and drive a real payment page update", async ({ e2e }) => {
    const renter = await e2e.persona("renterReady");

    // Blank ID disables the trigger — no request is ever sent.
    await renter.page.goto("/dev/payment-simulator");
    await expect(renter.page.getByRole("heading", { name: "Payment Simulator" })).toBeVisible();
    const trigger = renter.page.getByRole("button", { name: "Simulasikan pembayaran berhasil", exact: true });
    await expect(trigger).toBeDisabled();

    // Unknown intent ID — an observable 400/error result, not a silent no-op or a crash.
    await renter.page.getByLabel("Payment intent ID").fill("00000000-0000-0000-0000-000000000000");
    await expect(trigger).toBeEnabled();
    await trigger.click();
    await expect(renter.page.locator("pre")).toContainText("400");
    await expect(renter.page.locator("pre")).toContainText("paymentIntent");

    // A terminal (already-succeeded) intent is idempotent — repeated trigger reports the
    // same captured outcome again rather than erroring or double-processing.
    const terminalItemId = await e2e.fixtures.createItem({ name: "Dev Simulator Terminal Camera", rentalPriceTier: TIER });
    const terminalSeeded = await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId: terminalItemId, period: PERIOD });
    const terminalCheckout = await e2e.fixtures.checkoutCartForUser({ cartId: terminalSeeded.cartId, renterId: renter.userId });
    const terminalIntent = await e2e.fixtures.getPaymentIntentForOrder(terminalCheckout.orderId);
    await e2e.fixtures.payOrderCheckout({ paymentIntentId: terminalIntent.id });

    await renter.page.getByLabel("Payment intent ID").fill(terminalIntent.id);
    await trigger.click();
    await expect(renter.page.locator("pre")).toContainText("200");
    await expect(renter.page.locator("pre")).toContainText("captured");
    // No regression: the order line stays payable-once, never double-charged/duplicated.
    const stillIntent = await e2e.fixtures.getPaymentIntentForOrder(terminalCheckout.orderId);
    expect(stillIntent.id).toBe(terminalIntent.id);
    expect(stillIntent.state).toBe("succeeded");

    // Valid, still-pending intent — the SAME mock webhook path CHECKOUT-003 exercises,
    // confirmed here by driving it from the simulator page and checking the renter's own
    // payment page (a second tab/page in the same session) picks up the transition.
    const itemId = await e2e.fixtures.createItem({ name: "Dev Simulator Success Camera", rentalPriceTier: TIER });
    const seeded = await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId, period: PERIOD });
    const checkout = await e2e.fixtures.checkoutCartForUser({ cartId: seeded.cartId, renterId: renter.userId });
    const intent = await e2e.fixtures.getPaymentIntentForOrder(checkout.orderId);

    const paymentPage = await renter.context.newPage();
    try {
      await paymentPage.goto(`/checkout/${checkout.orderId}/payment`);
      await expect(paymentPage.getByText("Menunggu pembayaran", { exact: true })).toBeVisible();

      await renter.page.getByLabel("Payment intent ID").fill(intent.id);
      await trigger.click();
      await expect(renter.page.locator("pre")).toContainText("200");
      await expect(renter.page.locator("pre")).toContainText("captured");

      await expect(paymentPage).toHaveURL(new RegExp(`/orders/${checkout.orderId}$`), { timeout: 12_000 });
      await expect(paymentPage.locator("[data-sonner-toast]").filter({ hasText: "Pembayaran diterima." })).toBeVisible();
    } finally {
      await paymentPage.close();
    }
  });
});
