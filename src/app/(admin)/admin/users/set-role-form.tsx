"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { setUserRoleAction } from "../../actions";

/**
 * Promotion is the dangerous direction for the platform, demotion for the person clicking —
 * so both confirm, and the copy names the actual consequence rather than saying "are you sure".
 * The last-admin guard lives in the service, not here: a form cannot be the thing that keeps
 * the platform reachable.
 */
export function SetRoleForm() {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<"user" | "admin">("admin");
  const [pending, setPending] = useState(false);

  async function submit() {
    if (email.trim() === "") {
      toast.error("Email wajib diisi");
      return;
    }
    const message =
      role === "admin"
        ? `Jadikan ${email} admin? Mereka akan bisa memutus dispute dan mencairkan penarikan.`
        : `Cabut akses admin dari ${email}?`;
    if (!confirm(message)) return;

    setPending(true);
    const result = await setUserRoleAction({ email, role });
    setPending(false);
    if (!result.ok) {
      toast.error(result.error.message);
      return;
    }
    toast.success(`Peran diubah menjadi ${result.value.role}.`);
    setEmail("");
    router.refresh();
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <label htmlFor="role-email" className="text-sm font-medium">
          Email pengguna
        </label>
        <Input
          id="role-email"
          type="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder="orang@contoh.com"
        />
      </div>

      <div className="flex flex-col gap-1">
        <label htmlFor="role-select" className="text-sm font-medium">
          Peran baru
        </label>
        <select
          id="role-select"
          value={role}
          onChange={(e) => setRole(e.target.value as "user" | "admin")}
          className="h-9 w-fit rounded-lg border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring"
        >
          <option value="admin">admin</option>
          <option value="user">user</option>
        </select>
      </div>

      <Button type="button" disabled={pending} onClick={submit} className="w-fit">
        {pending ? "Memproses..." : "Ubah peran"}
      </Button>
    </div>
  );
}
