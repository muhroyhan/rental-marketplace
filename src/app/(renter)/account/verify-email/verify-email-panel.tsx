"use client";

import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { requestEmailVerificationAction, verifyEmailAction } from "../actions";

export function VerifyEmailPanel({ email, verified }: { email: string; verified: boolean }) {
  const [pending, setPending] = useState(false);
  const [token, setToken] = useState<string | null>(null);
  const [done, setDone] = useState(verified);

  async function handleRequest() {
    setPending(true);
    const result = await requestEmailVerificationAction();
    setPending(false);
    if (!result.ok) {
      toast.error(result.error.message);
      return;
    }
    setToken(result.value.token);
  }

  async function handleConfirm() {
    if (!token) return;
    setPending(true);
    const result = await verifyEmailAction(token);
    setPending(false);
    if (!result.ok) {
      toast.error(result.error.message);
      return;
    }
    setDone(true);
    toast.success("Email berhasil diverifikasi.");
  }

  if (done) {
    return (
      <Card>
        <CardContent className="py-6 text-sm">
          Email <strong>{email}</strong> sudah terverifikasi.
        </CardContent>
      </Card>
    );
  }

  return (
    <Card>
      <CardContent className="flex flex-col gap-4 py-6 text-sm">
        <p>
          Kirim link verifikasi untuk <strong>{email}</strong>.
        </p>
        <Button onClick={handleRequest} disabled={pending} className="w-fit">
          {pending ? "Mengirim..." : "Kirim link verifikasi"}
        </Button>
        {token && (
          <div className="flex flex-col gap-2 rounded-lg border border-dashed border-border p-3 text-xs text-muted-foreground">
            <p>
              Belum ada penyedia email nyata di M1 — ini mensimulasikan link yang seharusnya dikirim
              lewat email.
            </p>
            <Button variant="outline" size="sm" className="w-fit" onClick={handleConfirm} disabled={pending}>
              {pending ? "Memverifikasi..." : "Klik untuk verifikasi"}
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
