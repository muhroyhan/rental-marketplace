import type { GuideEntry } from "../types";

export const identityEntries: GuideEntry[] = [
  {
    id: "identity.last-admin-guard",
    routeGroups: ["admin"],
    pages: ["/admin/users"],
    anchor: "admin.set-role-section",
    relatedArchPage: "/how-it-works#identity.last-admin-guard",
    title: "Kenapa menurunkan peran admin terakhir tidak bisa dilakukan, bahkan oleh sesama admin?",
    shortCaption:
      "Sebelum sebuah peran admin diturunkan atau di-ban, sistem mengunci SEMUA baris admin lebih dulu — bukan cuma menghitung sisa admin — supaya dua admin tidak bisa saling menurunkan satu sama lain di saat bersamaan.",
    technicalDetail:
      "assertNotLastAdmin mengambil lock di SEMUA baris admin (SELECT ... ORDER BY id FOR UPDATE), bukan hanya baris yang akan bertahan. Ini sengaja: dua percobaan bersamaan yang menargetkan DUA admin berbeda akan mengunci baris yang berbeda pula kalau hanya baris survivor yang dikunci — masing-masing melihat yang lain sebagai 'admin yang masih ada' dan keduanya lolos, persis race check-then-write yang tidak bisa ditutup oleh COUNT(*) biasa. ORDER BY id memastikan urutan pengambilan lock selalu sama, sehingga dua transaksi yang bertabrakan saling menunggu alih-alih deadlock. Yang menentukan 'admin' bukan kolom role saja, tapi role DIKURANGI siapa pun yang sedang di-ban aktif — dibaca ULANG setelah lock diambil, supaya transaksi kedua bisa melihat ban yang baru saja dibuat transaksi pertama.",
    citations: [
      {
        path: "src/modules/identity/service.ts",
        lines: "151-186",
        note: "assertNotLastAdmin — FOR UPDATE atas semua baris admin + urutan lock",
      },
    ],
    tags: ["admin", "concurrency"],
  },
  {
    id: "identity.ban-session-revocation",
    routeGroups: ["admin"],
    pages: ["/admin/users"],
    anchor: "admin.ban-section",
    relatedArchPage: "/how-it-works#identity.ban-session-revocation",
    title: "Kenapa mem-ban seseorang harus memutus sesi mereka secara eksplisit?",
    shortCaption:
      "Ban ini bukan cuma menandai baris di database — dalam transaksi yang sama, semua sesi login pengguna itu langsung dihapus, jadi aksesnya benar-benar putus saat itu juga, bukan menunggu request berikutnya ditolak.",
    technicalDetail:
      "banUser menyatukan penjaga (assertNotLastAdmin), penulisan ban, penghapusan sesi, DAN baris audit log ke dalam satu transaksi. Baris audit dulu ditulis sebagai statement kedua yang terpisah di pool koneksi — kalau crash terjadi di antara keduanya, hasilnya ban tanpa jejak pertanggungjawaban sama sekali, padahal itu satu-satunya catatan yang tidak boleh jadi opsional. requireSession memang sudah menolak sesi yang dibanned di request berikutnya, tapi menghapus baris sesinya langsung memutus akses dari sumbernya, bukan bergantung sepenuhnya pada gerbang itu. unbanUser sebaliknya tidak menyentuh sesi sama sekali — ban punya sesi untuk dicabut, tapi ban yang dicabut tidak punya apa pun untuk 'dipulihkan'; penggunanya cukup login lagi. Baris ban sendiri tidak pernah dihapus, hanya diberi liftedAt, supaya jejak siapa-kapan-kenapa tetap ada setelah dicabut.",
    citations: [
      {
        path: "src/modules/identity/service.ts",
        lines: "243-273",
        note: "banUser — satu transaksi untuk guard, ban, sapuan sesi, dan audit log",
      },
      {
        path: "src/modules/identity/service.ts",
        lines: "275-302",
        note: "unbanUser — liftedAt, bukan hapus baris, dan kenapa tak perlu sapuan sesi",
      },
    ],
    tags: ["admin", "security"],
  },
];
