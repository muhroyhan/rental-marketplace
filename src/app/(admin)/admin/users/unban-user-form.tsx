"use client";

import { useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldLabel, FieldError, FieldGroup } from "@/components/ui/field";
import { unbanUserAction, type UnbanUserInput } from "../../actions";

const schema = z.object({
  email: z.string().email("Email tidak valid"),
});

export function UnbanUserForm() {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const form = useForm<UnbanUserInput>({ resolver: zodResolver(schema), defaultValues: { email: "" } });
  const email = form.watch("email");

  async function openConfirm() {
    const valid = await form.trigger();
    if (valid) setOpen(true);
  }

  async function onConfirm() {
    setPending(true);
    try {
      const result = await unbanUserAction({ email });
      if (!result.ok) {
        toast.error(result.error.message);
        return;
      }
      toast.success("Ban pengguna dicabut.");
      form.reset();
      setOpen(false);
    } catch {
      toast.error("Gagal menghubungi server. Coba lagi.");
    } finally {
      setPending(false);
    }
  }

  return (
    <>
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="unban-email">Email pengguna</FieldLabel>
          <Input id="unban-email" type="email" {...form.register("email")} />
          <FieldError errors={[form.formState.errors.email]} />
        </Field>
        <Button type="button" variant="outline" className="w-fit" onClick={openConfirm}>
          Cabut ban
        </Button>
      </FieldGroup>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Cabut ban untuk {email}?</DialogTitle>
            <DialogDescription>
              Pengguna akan bisa masuk dan menggunakan akunnya kembali.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button disabled={pending} onClick={onConfirm}>
              {pending ? "Memproses..." : "Ya, cabut ban"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
