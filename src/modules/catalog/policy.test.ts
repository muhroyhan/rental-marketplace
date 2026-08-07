import { describe, it, expect } from "vitest";
import { canPublishItem } from "./policy";

describe("canPublishItem", () => {
  it("rejects when store is inactive, no image, and no price tier", () => {
    const result = canPublishItem({ storeIsActive: false, imageCount: 0, rentalPriceTierCount: 0 });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reasons).toHaveLength(3);
  });

  it("allows publish once all 3 guards pass", () => {
    const result = canPublishItem({ storeIsActive: true, imageCount: 1, rentalPriceTierCount: 1 });
    expect(result).toEqual({ ok: true });
  });
});
