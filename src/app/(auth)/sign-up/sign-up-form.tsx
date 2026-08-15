"use client";

import { useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field, FieldLabel, FieldError, FieldGroup } from "@/components/ui/field";
import { signUpSchema, type SignUpInput } from "../schemas";
import { signUpAction } from "../actions";

export function SignUpForm() {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const form = useForm<SignUpInput>({
    resolver: zodResolver(signUpSchema),
    defaultValues: { name: "", email: "", password: "", phone: "" },
  });

  async function onSubmit(values: SignUpInput) {
    setPending(true);
    const result = await signUpAction(values);
    setPending(false);
    if (!result.ok) {
      toast.error(result.error.message);
      return;
    }
    router.push(result.value.redirectTo);
    router.refresh();
  }

  return (
    <form onSubmit={form.handleSubmit(onSubmit)} noValidate>
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="name">Nama lengkap</FieldLabel>
          <Input id="name" autoComplete="name" {...form.register("name")} />
          <FieldError errors={[form.formState.errors.name]} />
        </Field>

        <Field>
          <FieldLabel htmlFor="email">Email</FieldLabel>
          <Input id="email" type="email" autoComplete="email" {...form.register("email")} />
          <FieldError errors={[form.formState.errors.email]} />
        </Field>

        <Field>
          <FieldLabel htmlFor="password">Password</FieldLabel>
          <Input id="password" type="password" autoComplete="new-password" {...form.register("password")} />
          <FieldError errors={[form.formState.errors.password]} />
        </Field>

        <Field>
          <FieldLabel htmlFor="phone">Nomor telepon (opsional)</FieldLabel>
          <Input id="phone" type="tel" autoComplete="tel" {...form.register("phone")} />
          <FieldError errors={[form.formState.errors.phone]} />
        </Field>

        <Button type="submit" disabled={pending} size="lg" className="w-full">
          {pending ? "Mendaftar..." : "Daftar"}
        </Button>
      </FieldGroup>
    </form>
  );
}
