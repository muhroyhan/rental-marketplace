/** Pure eligibility check: a user is fully-verified once email, phone, and KYC have all cleared. */
export function isEligibleForFullyVerified(input: {
  emailVerified: boolean;
  phoneVerified: boolean;
  kycStatus: "pending" | "in_review" | "verified" | "rejected" | null;
}): boolean {
  return input.emailVerified && input.phoneVerified && input.kycStatus === "verified";
}

export function generateOtpCode(): string {
  return String(Math.floor(100000 + Math.random() * 900000));
}

export function generateVerificationToken(): string {
  return crypto.randomUUID();
}
