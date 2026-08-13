"use client";

import { useState } from "react";
import { useForm, Controller } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Field, FieldLabel, FieldError, FieldGroup, FieldDescription } from "@/components/ui/field";
import { submitIdentificationAction } from "../actions";
import { submitIdentificationSchema, type SubmitIdentificationInput } from "../schemas";

export function VerifyIdentityForm() {
  const [pending, setPending] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const form = useForm<SubmitIdentificationInput>({
    resolver: zodResolver(submitIdentificationSchema),
    defaultValues: { type: "ktp", number: "", fullName: "", documentUrl: "" },
  });

  async function onSubmit(values: SubmitIdentificationInput) {
    setPending(true);
    const result = await submitIdentificationAction(values);
    setPending(false);
    if (!result.ok) {
      toast.error(result.error.message);
      return;
    }
    setSubmitted(true);
    toast.success("Identitas berhasil diajukan, menunggu review admin.");
  }

  if (submitted) {
    return <p className="text-sm text-muted-foreground">Identitas berhasil diajukan, menunggu review admin.</p>;
  }

  return (
    <form onSubmit={form.handleSubmit(onSubmit)} noValidate>
      <FieldGroup>
        <Field>
          <FieldLabel>Jenis dokumen</FieldLabel>
          <Controller
            control={form.control}
            name="type"
            render={({ field }) => (
              <RadioGroup value={field.value} onValueChange={field.onChange} className="grid-cols-2">
                <Label className="rounded-lg border border-input px-3 py-2">
                  <RadioGroupItem value="ktp" /> KTP
                </Label>
                <Label className="rounded-lg border border-input px-3 py-2">
                  <RadioGroupItem value="passport" /> Paspor
                </Label>
              </RadioGroup>
            )}
          />
        </Field>

        <Field>
          <FieldLabel htmlFor="number">Nomor identitas</FieldLabel>
          <Input id="number" {...form.register("number")} />
          <FieldError errors={[form.formState.errors.number]} />
        </Field>

        <Field>
          <FieldLabel htmlFor="fullName">Nama lengkap sesuai dokumen</FieldLabel>
          <Input id="fullName" {...form.register("fullName")} />
          <FieldError errors={[form.formState.errors.fullName]} />
        </Field>

        <Field>
          <FieldLabel htmlFor="documentUrl">URL foto/scan dokumen</FieldLabel>
          <Input id="documentUrl" type="url" placeholder="https://..." {...form.register("documentUrl")} />
          <FieldDescription>
            Belum ada penyimpanan file di M1 — tempel link gambar yang sudah dihosting.
          </FieldDescription>
          <FieldError errors={[form.formState.errors.documentUrl]} />
        </Field>

        <Button type="submit" disabled={pending} className="w-fit">
          {pending ? "Mengirim..." : "Ajukan verifikasi"}
        </Button>
      </FieldGroup>
    </form>
  );
}
