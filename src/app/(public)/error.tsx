"use client";

import { Button } from "@/components/ui/button";

/** `error` is intentionally not rendered — an internal message is not useful to a renter. */
export default function PublicError({ reset }: { reset: () => void }) {
  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col items-center gap-4 px-4 py-24 text-center">
      <h1 className="text-xl font-semibold">Terjadi kesalahan</h1>
      <p className="text-sm text-muted-foreground">Halaman ini gagal dimuat. Silakan coba lagi.</p>
      <Button onClick={reset}>Coba lagi</Button>
    </div>
  );
}
