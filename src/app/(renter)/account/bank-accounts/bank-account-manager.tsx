"use client";

import { useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent } from "@/components/ui/card";
import { Field, FieldLabel, FieldError, FieldGroup } from "@/components/ui/field";
import { createBankInfoAction, deleteBankInfoAction } from "../actions";
import { bankInfoSchema, type BankInfoInput } from "../schemas";

type BankAccount = {
  id: string;
  bankName: string;
  accountNumber: string;
  accountHolderName: string;
};

/**
 * Mirrors `address-manager.tsx` deliberately — same list-then-form layout, same
 * `ActionResult` handling, same `router.refresh()` after a mutation. Two screens that do
 * the same job should not have two different ideas of how it looks or behaves.
 *
 * The account number is shown in full rather than masked. This is the user's own payout
 * destination, and the thing they most need to do on this page is check they typed it
 * correctly — masking would make the page's whole purpose unserviceable.
 */
export function BankAccountManager({ accounts }: { accounts: BankAccount[] }) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const form = useForm<BankInfoInput>({
    resolver: zodResolver(bankInfoSchema),
    defaultValues: { bankName: "", accountNumber: "", accountHolderName: "" },
  });

  async function onSubmit(values: BankInfoInput) {
    setPending(true);
    const result = await createBankInfoAction(values);
    setPending(false);
    if (!result.ok) {
      toast.error(result.error.message);
      return;
    }
    form.reset();
    toast.success("Rekening berhasil ditambahkan.");
    router.refresh();
  }

  async function onDelete(id: string) {
    setPending(true);
    const result = await deleteBankInfoAction(id);
    setPending(false);
    if (!result.ok) {
      // Includes the "still referenced by a withdrawal" case, which is a real explanation
      // rather than a failure — surfaced as-is instead of a generic message.
      toast.error(result.error.message);
      return;
    }
    toast.success("Rekening dihapus.");
    router.refresh();
  }

  return (
    <div className="flex flex-col gap-6">
      {accounts.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          Belum ada rekening tersimpan. Tambahkan satu untuk bisa menarik saldo.
        </p>
      ) : (
        <div className="flex flex-col gap-3">
          {accounts.map((account) => (
            <Card key={account.id}>
              <CardContent className="flex items-start justify-between gap-4 py-4 text-sm">
                <div>
                  <div className="font-medium">{account.bankName}</div>
                  <p className="text-muted-foreground">
                    {account.accountNumber} · a.n. {account.accountHolderName}
                  </p>
                </div>
                <Button variant="ghost" size="sm" disabled={pending} onClick={() => onDelete(account.id)}>
                  Hapus
                </Button>
              </CardContent>
            </Card>
          ))}
        </div>
      )}

      <Card>
        <CardContent className="py-6">
          <form onSubmit={form.handleSubmit(onSubmit)} noValidate>
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="bankName">Nama bank</FieldLabel>
                <Input id="bankName" placeholder="BCA, Mandiri, BNI, dst." {...form.register("bankName")} />
                <FieldError errors={[form.formState.errors.bankName]} />
              </Field>

              <Field>
                <FieldLabel htmlFor="accountNumber">Nomor rekening</FieldLabel>
                <Input id="accountNumber" inputMode="numeric" {...form.register("accountNumber")} />
                <FieldError errors={[form.formState.errors.accountNumber]} />
              </Field>

              <Field>
                <FieldLabel htmlFor="accountHolderName">Nama pemilik rekening</FieldLabel>
                <Input id="accountHolderName" {...form.register("accountHolderName")} />
                <FieldError errors={[form.formState.errors.accountHolderName]} />
              </Field>

              <Button type="submit" disabled={pending} className="w-fit">
                {pending ? "Menyimpan..." : "Tambah rekening"}
              </Button>
            </FieldGroup>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
