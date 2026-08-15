import Link from "next/link";
import type { Metadata } from "next";
import { SignUpForm } from "./sign-up-form";

export const metadata: Metadata = {
  title: "Daftar Akun — RentHub",
  robots: { index: false, follow: false },
};

export default function SignUpPage() {
  return (
    <div className="flex flex-col gap-6">
      <div className="space-y-1 text-center">
        <h1 className="font-heading text-2xl font-semibold">Buat akun RentHub</h1>
        <p className="text-sm text-muted-foreground">Sewa atau tawarkan barang dalam hitungan menit.</p>
      </div>
      <SignUpForm />
      <p className="text-center text-sm text-muted-foreground">
        Sudah punya akun?{" "}
        <Link href="/sign-in" className="text-primary underline underline-offset-4">
          Masuk
        </Link>
      </p>
    </div>
  );
}
