import type { GuideEntry } from "../types";

export const withdrawalEntries: GuideEntry[] = [
  {
    id: "withdrawal.balance-check-write",
    routeGroups: ["vendor"],
    pages: ["/vendor/withdrawals"],
    anchor: "withdrawal.request-button",
    relatedArchPage: "/how-it-works#withdrawal.balance-check-write",
    title: "Kenapa mengajukan penarikan harus jadi satu transaksi database, bukan cek saldo lalu tulis?",
    shortCaption:
      "Saldo Anda dipotong di dalam transaksi yang sama dengan pengecekannya — memisahkan keduanya terbukti membuat dua pengajuan bisa lolos sekaligus dari saldo yang sama.",
    technicalDetail:
      "Saldo yang bisa ditarik adalah SUM(ledger_entry.amount) — sebuah agregat tanpa satu baris pun yang bisa dikunci. Dua permintaan yang hanya MEMBACA saldo itu lalu menulis ke tempat lain tidak menghasilkan rw-antidependency apa pun, sehingga SERIALIZABLE (SSI) tidak melihat konflik dan mengizinkan keduanya lolos — dibuktikan langsung: dua transaksi SERIALIZABLE yang sama-sama mengecek saldo yang cuma cukup untuk satu penarikan, keduanya berhasil. Begitu transaksi yang sama JUGA menulis ledger yang ia baca, SSI membatalkan yang kalah dengan 40001 dan retry-nya membaca ulang saldo yang sudah mengecil. Karena itu proses penarikan sengaja jadi TIGA langkah yang tidak bisa disatukan jadi dua: transaksi pertama mengecek DAN memotong saldo sekaligus (baru setelah itu commit); panggilan ke payment gateway terjadi DI LUAR transaksi manapun, karena withSerializableRetry mengulang closure-nya dari awal saat 40001 — panggilan gateway di dalamnya akan mencairkan dana dua kali untuk satu permintaan yang sama.",
    citations: [
      {
        path: "src/modules/withdrawal/service.ts",
        lines: "23-46",
        note: "doc comment tiga langkah + bukti rw-antidependency lewat write, bukan read",
      },
    ],
    tags: ["withdrawal", "concurrency", "money"],
  },
  {
    id: "withdrawal.admin-actor-provenance",
    routeGroups: ["admin"],
    pages: ["/admin/withdrawals"],
    anchor: "withdrawal.settle-actions",
    relatedArchPage: "/how-it-works#withdrawal.admin-actor-provenance",
    title: "Kenapa sistem perlu membuktikan Anda benar-benar admin sebelum tombol ini bekerja?",
    shortCaption:
      "Menekan tombol ini memicu pengecekan ulang bahwa akun Anda benar-benar berperan admin saat ini — bukan sekadar id pengguna yang pernah tercatat sebagai admin.",
    technicalDetail:
      "Sebelumnya adminId ditulis langsung ke withdrawal_history.actor_id dan audit_log hanya dengan pengecekan foreign key — FK itu cuma membuktikan id itu milik SEORANG pengguna, bukan bahwa pengguna itu admin SAAT INI (perannya bisa saja sudah diturunkan). assertActorMaySettle sekarang memverifikasi ulang lewat assertIsAdmin sebelum tombol 'Tandai lunas' atau 'Tandai gagal' boleh memindahkan uang keluar dari platform. WithdrawalActor sengaja jadi discriminated union ({kind:'system'|'job'} vs {kind:'admin', adminId}) alih-alih adminId opsional, supaya transisi otomatis oleh sistem/job dan transisi oleh manusia tidak pernah tertukar di riwayatnya.",
    citations: [
      {
        path: "src/modules/withdrawal/service.ts",
        lines: "322-353",
        note: "WithdrawalActor union + assertActorMaySettle",
      },
    ],
    tags: ["withdrawal", "admin", "security"],
  },
  {
    id: "withdrawal.mock-provider-trap",
    routeGroups: ["admin"],
    pages: ["/admin/withdrawals"],
    // No `anchor`, deliberately: this explains a background job (`reconcile-withdrawals`),
    // not an on-page action — inventing UI copy just to hang a callout on would say something
    // no control on this page actually does. The G3 "behind the scenes" panel is the right
    // (and only) surface for it; see that panel's own "Tanpa penanda di halaman ini" state.
    relatedArchPage: "/how-it-works#withdrawal.mock-provider-trap",
    title: "Kenapa penarikan yang 'diam' selama berjam-jam tidak otomatis ditandai gagal?",
    shortCaption:
      "Job rekonsiliasi jalan tiap jam untuk penarikan yang tidak ada kabar dari provider — tapi 'tidak tahu statusnya' dan 'gagal' sengaja diperlakukan berbeda, supaya penarikan yang sehat tidak dibalik sendiri oleh sistem.",
    technicalDetail:
      "reconcileWithdrawals menutup permintaan yang tidak ada kabarnya sama sekali — webhook hilang atau timeout yang tak pernah selesai — karena tanpa job ini dana vendor bisa beku tanpa batas waktu tanpa alarm apa pun. Satu penjaga di dalamnya lahir dari insiden nyata: getDefaultPayoutProvider() mengembalikan mock in-memory dengan status map kosong, sehingga penarikan yang sebenarnya sehat (processing) pernah kembali sebagai 'failed' pada run per-jam berikutnya dan dananya dibalik. pending dan unknown keduanya sengaja dibiarkan APA ADANYA, bukan jawaban gagal yang perlu dibereskan. trustMockFailures adalah kunci kedua di pintu yang sama: mock tidak punya otoritas membatalkan uang sungguhan, jadi verdict 'failed'-nya diabaikan kecuali pemanggil secara eksplisit mengizinkannya — hanya test yang memang menguji jalur gagal-dari-provider yang melakukan itu; cron produksi jalan dengan default false.",
    citations: [
      {
        path: "src/modules/withdrawal/service.ts",
        lines: "551-572",
        note: "reconcileWithdrawals — insiden mock provider + trustMockFailures",
      },
    ],
    tags: ["withdrawal", "admin", "reliability"],
  },
];
