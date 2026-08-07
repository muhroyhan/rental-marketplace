/**
 * Publish guard — the plan mandates "publish guard (3 aturan manual)" without listing the 3 rules
 * verbatim, so per the plan's own §8 convention (undocumented manual detail -> explicit assumption),
 * we define the minimum viable set here: a store must be active, an item needs at least one image,
 * and at least one rental price tier so renters always see a computable price.
 */
export function canPublishItem(input: {
  storeIsActive: boolean;
  imageCount: number;
  rentalPriceTierCount: number;
}): { ok: true } | { ok: false; reasons: string[] } {
  const reasons: string[] = [];
  if (!input.storeIsActive) reasons.push("Store must be active");
  if (input.imageCount < 1) reasons.push("Item needs at least one image");
  if (input.rentalPriceTierCount < 1) reasons.push("Item needs at least one rental price tier");

  return reasons.length === 0 ? { ok: true } : { ok: false, reasons };
}
