import { z } from "zod";

export const requestPhoneOtpSchema = z.object({ phone: z.string().min(8, "Nomor telepon tidak valid") });
export type RequestPhoneOtpInput = z.infer<typeof requestPhoneOtpSchema>;

export const verifyPhoneOtpSchema = z.object({ otpCode: z.string().length(6, "Kode OTP harus 6 digit") });
export type VerifyPhoneOtpInput = z.infer<typeof verifyPhoneOtpSchema>;

export const submitIdentificationSchema = z.object({
  type: z.enum(["ktp", "passport"]),
  number: z.string().min(1, "Nomor identitas wajib diisi"),
  fullName: z.string().min(1, "Nama lengkap wajib diisi"),
  documentUrl: z.string().url("URL dokumen tidak valid"),
});
export type SubmitIdentificationInput = z.infer<typeof submitIdentificationSchema>;

export const addressSchema = z.object({
  label: z.string().min(1, "Label wajib diisi"),
  fullAddress: z.string().min(1, "Alamat wajib diisi"),
  city: z.string().min(1, "Kota wajib diisi"),
  province: z.string().min(1, "Provinsi wajib diisi"),
  postalCode: z.string().min(1, "Kode pos wajib diisi"),
  isDefault: z.boolean().optional(),
});
export type AddressInput = z.infer<typeof addressSchema>;

export const bankInfoSchema = z.object({
  bankName: z.string().min(1, "Nama bank wajib diisi"),
  /**
   * Digits only. Indonesian account numbers vary by bank (10–16 is the usual span), so the
   * bound is deliberately loose — rejecting a valid account is worse here than accepting an
   * odd-looking one, since a wrong number surfaces as a failed payout the user can see and
   * fix, while a rejected form leaves them unable to withdraw at all.
   */
  accountNumber: z
    .string()
    .min(6, "Nomor rekening terlalu pendek")
    .max(24, "Nomor rekening terlalu panjang")
    .regex(/^\d+$/, "Nomor rekening hanya boleh berisi angka"),
  accountHolderName: z.string().min(1, "Nama pemilik rekening wajib diisi"),
});
export type BankInfoInput = z.infer<typeof bankInfoSchema>;
