"use client";

import { useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field, FieldLabel, FieldError, FieldGroup } from "@/components/ui/field";
import { banUserAction, type BanUserInput } from "../../actions";

const schema = z.object({
  email: z.string().email("Email tidak valid"),
  reason: z.string().min(1, "Alasan wajib diisi"),
});

export function BanUserForm() {
  const [pending, setPending] = useState(false);
  const form = useForm<BanUserInput>({ resolver: zodResolver(schema), defaultValues: { email: "", reason: "" } });

  async function onSubmit(values: BanUserInput) {
    setPending(true);
    const result = await banUserAction(values);
    setPending(false);
    if (!result.ok) {
      toast.error(result.error.message);
      return;
    }
    toast.success("Pengguna diban.");
    form.reset();
  }

  return (
    <form onSubmit={form.handleSubmit(onSubmit)} noValidate>
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="email">Email pengguna</FieldLabel>
          <Input id="email" type="email" {...form.register("email")} />
          <FieldError errors={[form.formState.errors.email]} />
        </Field>
        <Field>
          <FieldLabel htmlFor="reason">Alasan</FieldLabel>
          <Input id="reason" {...form.register("reason")} />
          <FieldError errors={[form.formState.errors.reason]} />
        </Field>
        <Button type="submit" variant="destructive" disabled={pending} className="w-fit">
          {pending ? "Memproses..." : "Ban pengguna"}
        </Button>
      </FieldGroup>
    </form>
  );
}
