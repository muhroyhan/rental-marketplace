import type { Metadata } from "next";
import Link from "next/link";
import { requireRole } from "@/lib/session";
import { GuideAnchor } from "@/components/guide/guide-anchor";
import { BanUserForm } from "./ban-user-form";
import { UnbanUserForm } from "./unban-user-form";
import { SetRoleForm } from "./set-role-form";

export const metadata: Metadata = {
  title: "Pengguna — Admin RentHub",
  robots: { index: false, follow: false },
};

export default async function AdminUsersPage() {
  await requireRole("admin");

  return (
    <div className="flex max-w-md flex-col gap-8">
      <div className="flex flex-col gap-4">
        <h1 className="text-2xl font-semibold">Pengguna</h1>
        <p className="text-sm text-muted-foreground">
          Dicari berdasarkan email — lihat{" "}
          <Link href="/admin/audit-log" className="text-primary hover:underline">
            Audit Log
          </Link>{" "}
          untuk riwayat.
        </p>
      </div>

      <section className="flex flex-col gap-3 border-t border-border pt-6">
        <h2 className="text-base font-semibold">Ubah peran</h2>
        <GuideAnchor id="identity.last-admin-guard">
          <p className="text-sm text-muted-foreground">
            Admin terakhir tidak bisa diturunkan — platform harus selalu punya satu admin yang bisa masuk.
          </p>
        </GuideAnchor>
        <SetRoleForm />
      </section>

      <section className="flex flex-col gap-3 border-t border-border pt-6">
        <h2 className="text-base font-semibold">Ban pengguna</h2>
        <GuideAnchor id="identity.ban-session-revocation">
          <p className="text-sm text-muted-foreground">
            Ban langsung memutus sesi aktif pengguna dan menolak setiap aksi berikutnya.
          </p>
        </GuideAnchor>
        <BanUserForm />
      </section>

      <section className="flex flex-col gap-3 border-t border-border pt-6">
        <h2 className="text-base font-semibold">Cabut ban</h2>
        <p className="text-sm text-muted-foreground">
          Pengguna bisa masuk dan menggunakan akunnya lagi setelah bannya dicabut.
        </p>
        <UnbanUserForm />
      </section>
    </div>
  );
}
