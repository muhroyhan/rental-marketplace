import Link from "next/link";
import type { Metadata } from "next";
import { SignInForm } from "./sign-in-form";

export const metadata: Metadata = {
  title: "Masuk — RentHub",
  robots: { index: false, follow: false },
};

export default function SignInPage() {
  return (
    <div className="flex flex-col gap-6">
      <div className="space-y-1 text-center">
        <h1 className="font-heading text-2xl font-semibold">Masuk ke RentHub</h1>
      </div>
      <SignInForm />
      <p className="text-center text-sm text-muted-foreground">
        Belum punya akun?{" "}
        <Link href="/sign-up" className="text-primary underline underline-offset-4">
          Daftar
        </Link>
      </p>
    </div>
  );
}
