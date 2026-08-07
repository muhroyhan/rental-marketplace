/** Money is always an integer amount of Rupiah, stored/passed as bigint. No floats, no decimals. */
export type Rupiah = bigint;

export function rupiah(amount: number | bigint): Rupiah {
  if (typeof amount === "number" && !Number.isInteger(amount)) {
    throw new Error(`Rupiah amount must be an integer, got ${amount}`);
  }
  return BigInt(amount);
}

export function addRupiah(...amounts: Rupiah[]): Rupiah {
  return amounts.reduce((sum, a) => sum + a, 0n);
}

export function subtractRupiah(a: Rupiah, b: Rupiah): Rupiah {
  return a - b;
}

/** Rounds to nearest integer Rupiah, half away from zero (matches manual's `round()` usage for fees). */
export function roundRupiah(amount: number): Rupiah {
  return BigInt(Math.round(amount));
}

export function multiplyRupiah(amount: Rupiah, factor: number): Rupiah {
  return roundRupiah(Number(amount) * factor);
}

export function isNegative(amount: Rupiah): boolean {
  return amount < 0n;
}

export function formatRupiah(amount: Rupiah): string {
  return new Intl.NumberFormat("id-ID", {
    style: "currency",
    currency: "IDR",
    maximumFractionDigits: 0,
  }).format(Number(amount));
}
