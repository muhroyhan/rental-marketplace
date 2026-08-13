"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { signOut } from "@/lib/auth-client";

/**
 * `signOut` (Better Auth's client helper) had no UI caller anywhere in the app before this —
 * every authenticated layout's nav gets this same control (Task 7 sweep finding).
 */
export function SignOutButton({ className }: { className?: string }) {
  const router = useRouter();
  const [pending, setPending] = useState(false);

  async function handleSignOut() {
    setPending(true);
    const { error } = await signOut();
    setPending(false);
    if (error) {
      toast.error("Gagal keluar. Coba lagi.");
      return;
    }
    router.push("/sign-in");
    router.refresh();
  }

  return (
    <button type="button" onClick={handleSignOut} disabled={pending} className={className ?? "hover:underline"}>
      {pending ? "Keluar..." : "Keluar"}
    </button>
  );
}
