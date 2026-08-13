"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field, FieldLabel, FieldDescription } from "@/components/ui/field";

export function PaymentSimulatorForm() {
  const [paymentIntentId, setPaymentIntentId] = useState("");
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<string | null>(null);

  async function onSubmit(event: React.FormEvent) {
    event.preventDefault();
    setPending(true);
    setResult(null);
    try {
      const response = await fetch("/dev/payment-simulator/trigger", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paymentIntentId: paymentIntentId.trim() }),
      });
      const body = await response.json();
      setResult(`${response.status} ${JSON.stringify(body, null, 2)}`);
    } catch (error) {
      setResult(String(error));
    } finally {
      setPending(false);
    }
  }

  return (
    <form onSubmit={onSubmit} className="flex flex-col gap-4">
      <Field>
        <FieldLabel htmlFor="paymentIntentId">Payment intent ID</FieldLabel>
        <Input
          id="paymentIntentId"
          value={paymentIntentId}
          onChange={(event) => setPaymentIntentId(event.target.value)}
          placeholder="uuid dari halaman pembayaran"
        />
        <FieldDescription>
          Mengirim webhook &quot;payment succeeded&quot; palsu untuk intent ini.
        </FieldDescription>
      </Field>
      <Button type="submit" disabled={pending || paymentIntentId.trim() === ""} className="w-fit">
        {pending ? "Mengirim..." : "Simulasikan pembayaran berhasil"}
      </Button>
      {result && (
        <pre className="overflow-x-auto rounded-lg border border-border bg-muted p-3 text-xs">
          {result}
        </pre>
      )}
    </form>
  );
}
