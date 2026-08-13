"use client";

import { useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent } from "@/components/ui/card";
import { Field, FieldLabel, FieldError, FieldGroup } from "@/components/ui/field";
import { requestPhoneOtpAction, verifyPhoneOtpAction } from "../actions";
import { requestPhoneOtpSchema, verifyPhoneOtpSchema, type RequestPhoneOtpInput, type VerifyPhoneOtpInput } from "../schemas";

export function VerifyPhonePanel({ phone, verified }: { phone: string | null; verified: boolean }) {
  const [pending, setPending] = useState(false);
  const [devOtp, setDevOtp] = useState<string | null>(null);
  const [otpRequestedFor, setOtpRequestedFor] = useState<string | null>(null);
  const [done, setDone] = useState(verified);

  const requestForm = useForm<RequestPhoneOtpInput>({
    resolver: zodResolver(requestPhoneOtpSchema),
    defaultValues: { phone: phone ?? "" },
  });
  const otpForm = useForm<VerifyPhoneOtpInput>({
    resolver: zodResolver(verifyPhoneOtpSchema),
    defaultValues: { otpCode: "" },
  });

  async function onRequestOtp(values: RequestPhoneOtpInput) {
    setPending(true);
    const result = await requestPhoneOtpAction(values);
    setPending(false);
    if (!result.ok) {
      toast.error(result.error.message);
      return;
    }
    setOtpRequestedFor(values.phone);
    setDevOtp(result.value.otpCode);
  }

  async function onVerifyOtp(values: VerifyPhoneOtpInput) {
    setPending(true);
    const result = await verifyPhoneOtpAction(values);
    setPending(false);
    if (!result.ok) {
      toast.error(result.error.message);
      return;
    }
    setDone(true);
    toast.success("Nomor telepon berhasil diverifikasi.");
  }

  if (done) {
    return (
      <Card>
        <CardContent className="py-6 text-sm">
          Nomor telepon <strong>{phone}</strong> sudah terverifikasi.
        </CardContent>
      </Card>
    );
  }

  return (
    <Card>
      <CardContent className="flex flex-col gap-6 py-6">
        <form onSubmit={requestForm.handleSubmit(onRequestOtp)} noValidate>
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="phone">Nomor telepon</FieldLabel>
              <Input id="phone" type="tel" autoComplete="tel" {...requestForm.register("phone")} />
              <FieldError errors={[requestForm.formState.errors.phone]} />
            </Field>
            <Button type="submit" disabled={pending} className="w-fit">
              {pending ? "Mengirim..." : "Kirim kode OTP"}
            </Button>
          </FieldGroup>
        </form>

        {otpRequestedFor && (
          <>
            {devOtp && (
              <p className="rounded-lg border border-dashed border-border p-3 text-xs text-muted-foreground">
                Belum ada kanal WhatsApp/SMS nyata di M1 — kode OTP untuk {otpRequestedFor}:{" "}
                <strong className="font-mono text-foreground">{devOtp}</strong>
              </p>
            )}
            <form onSubmit={otpForm.handleSubmit(onVerifyOtp)} noValidate>
              <FieldGroup>
                <Field>
                  <FieldLabel htmlFor="otpCode">Kode OTP (6 digit)</FieldLabel>
                  <Input id="otpCode" inputMode="numeric" maxLength={6} {...otpForm.register("otpCode")} />
                  <FieldError errors={[otpForm.formState.errors.otpCode]} />
                </Field>
                <Button type="submit" disabled={pending} className="w-fit">
                  {pending ? "Memverifikasi..." : "Verifikasi"}
                </Button>
              </FieldGroup>
            </form>
          </>
        )}
      </CardContent>
    </Card>
  );
}
