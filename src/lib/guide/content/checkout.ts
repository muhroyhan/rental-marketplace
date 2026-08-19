import type { GuideEntry } from "../types";

export const checkoutEntries: GuideEntry[] = [
  {
    id: "checkout.pricing-freeze",
    routeGroups: ["renter"],
    pages: ["/checkout"],
    anchor: "checkout.lines",
    title: "Kenapa angka pesanan tidak ikut berubah kalau promonya nanti kedaluwarsa?",
    shortCaption:
      "Begitu pesanan dibuat, semua angka di sini dibekukan ke pesanan itu — perubahan harga atau promo yang terjadi setelahnya tidak bisa mengubah tagihan yang sudah tercatat.",
    technicalDetail:
      "freezePricingSnapshot mengembalikan objek yang di-Object.freeze dan ditulis ke tiap order_line: harga satuan, jumlah unit tagihan, subtotal, biaya layanan, deposit, ongkir, komisi vendor, dan diskon promo. Tarif sewa dibekukan supaya reschedule menghitung ulang di tier harga yang berlaku saat pesanan dibuat, bukan tier hari ini. Diskonnya dibekukan dengan alasan yang lebih kuat lagi: ledger sudah mencatat rupiah persis yang dibayar renter saat checkout, sementara job auto-update-promo-status bisa membuat promo kedaluwarsa selagi pesanan menunggu konfirmasi vendor sampai 24 jam. Kalau diskon dihitung ulang setelah itu, isi pesanan dan isi ledger akan berbeda tanpa cara rekonsiliasi. Setelah checkout, diskon adalah angka mati, bukan referensi hidup. Pola yang sama dipakai untuk refundAnchorAt: jam mulai yang dibooking pertama kali disimpan sekali dan tidak pernah bergeser, jadi reschedule tidak bisa dipakai untuk menaikkan tier refund pembatalan.",
    citations: [
      {
        path: "src/modules/pricing/policy.ts",
        lines: "141-195",
        note: "freezePricingSnapshot + alasan kenapa diskon wajib beku",
      },
      {
        path: "src/modules/order/service.ts",
        lines: "200-202",
        note: "refundAnchorAt dikunci ke periode awal",
      },
    ],
    relatedArchPage: "/how-it-works#checkout.pricing-freeze",
    tags: ["checkout", "pricing", "promo"],
  },
  {
    id: "checkout.promo-row-lock",
    routeGroups: ["renter"],
    pages: ["/checkout"],
    anchor: "checkout.totals",
    title: "Bagaimana kuota promo dijaga saat banyak orang menukar kode yang sama?",
    shortCaption:
      "Kuota promo dihitung sambil baris promonya dikunci di database, jadi dua orang yang menukar jatah terakhir di saat bersamaan tidak bisa dua-duanya berhasil.",
    technicalDetail:
      "doReservePromoUsage mengambil baris promo_code dengan SELECT ... FOR UPDATE lebih dulu, baru menghitung total pemakaian dan pemakaian per user — semuanya di transaksi yang sama. Karena hitungannya terjadi di bawah lock yang sama, kuota yang dinilai adalah kuota yang sedang dipegang, bukan salinan yang dibaca sebelum lock diambil. Yang juga penting adalah URUTANNYA: lock promo ini sengaja diambil SEBELUM satu pun reservasi disisipkan. Lock baris promo dan lock GiST milik reservasi adalah dua kelas lock yang berbeda, dan dua checkout yang mengambilnya dengan urutan berlawanan akan saling menunggu selamanya. Urutan global yang tetap — promo dulu, lalu reservasi terurut item_id — mencegah deadlock secara desain, bukan menyerahkannya ke loop retry untuk dibereskan belakangan.",
    citations: [
      {
        path: "src/modules/promo/service.ts",
        lines: "135-179",
        note: "SELECT ... FOR UPDATE lalu hitung kuota di transaksi yang sama",
      },
      { path: "src/modules/order/service.ts", lines: "104-124", note: "promo dipanggil sebagai langkah 1 checkout" },
    ],
    relatedArchPage: "/how-it-works#checkout.promo-row-lock",
    tags: ["checkout", "promo", "concurrency"],
  },
  {
    id: "checkout.idempotency",
    routeGroups: ["renter"],
    pages: ["/checkout"],
    anchor: "checkout.payment",
    title: "Apa yang terjadi kalau tombol pesan tertekan dua kali, atau koneksi putus?",
    shortCaption:
      "Satu keranjang hanya bisa berubah jadi pesanan satu kali. Percobaan kedua ditolak database, bukan sekadar ditahan tombolnya di layar.",
    technicalDetail:
      "Ada dua lapis, dan keduanya bekerja untuk hal yang berbeda. Lapis pertama melindungi tombol ini: di dalam transaksi checkout, status cart diubah jadi 'converted' lewat UPDATE bersyarat WHERE status = 'active'. Percobaan kedua mengenai nol baris dan langsung gagal jadi ConflictError — jadi pesanan ganda mustahil terlepas dari berapa kali tombolnya ditekan. Lapis kedua hanya berlaku di REST API publik POST /api/v1/checkout, yang mewajibkan header Idempotency-Key. Tugas kunci itu BUKAN mencegah pesanan ganda (lapis pertama sudah menutup itu, dan sudah diuji berbarengan maupun berurutan), melainkan menyelamatkan klien yang request pertamanya sebenarnya sukses tapi responsnya hilang di jalan: tanpa kunci, ia hanya menerima 409 tanpa cara apa pun untuk tahu orderId dan paymentIntentId hasil panggilannya sendiri. Kunci diklaim lewat INSERT ke unique index, bukan baca-lalu-tulis, sehingga dua retry bersamaan diadu oleh constraint database dan yang kalah (23505) menempuh jalur replay respons asli. Perlu dicatat: halaman web ini memakai Server Action placeOrderAction, jadi ia tidak mengirim Idempotency-Key sama sekali — ia bersandar sepenuhnya pada lapis pertama.",
    citations: [
      { path: "src/modules/order/service.ts", lines: "135-143", note: "cart guard: UPDATE bersyarat + cek rowcount" },
      { path: "src/lib/api/idempotency.ts", lines: "10-23", note: "kenapa klaim kunci berupa INSERT, bukan read" },
      {
        path: "src/app/api/v1/checkout/route.ts",
        lines: "19-33",
        note: "kenapa Idempotency-Key wajib di endpoint ini saja",
      },
      { path: "src/app/(renter)/checkout/actions.ts", lines: "32-44", note: "jalur web: Server Action, tanpa kunci" },
    ],
    relatedArchPage: "/how-it-works#checkout.idempotency",
    tags: ["checkout", "idempotency", "concurrency"],
  },
  {
    id: "checkout.serializable-lock-order",
    routeGroups: ["renter"],
    pages: ["/checkout"],
    anchor: "checkout.submit",
    title: "Bagaimana checkout menghindari deadlock saat dua orang berebut barang yang sama?",
    shortCaption:
      "Menekan tombol ini menjalankan satu transaksi database bertingkat isolasi tertinggi dengan urutan penguncian yang selalu sama, supaya dua checkout yang bertabrakan tidak saling mengunci selamanya.",
    technicalDetail:
      "withSerializableRetry membungkus seluruh checkout dalam SATU transaksi SERIALIZABLE terluar yang mencakup reservasi, kuota promo, baris pesanan, penahanan saldo, dan pembuatan payment intent. Di dalamnya urutan lock selalu tetap: baris promo_code (FOR UPDATE) dulu, lalu reservasi disisipkan terurut berdasarkan item_id, baru sisanya. Urutan global yang tetap inilah yang membuat deadlock tidak mungkin terjadi secara desain. Kalau Postgres tetap melaporkan kegagalan serialisasi (40001) atau deadlock (40P01), transaksi diulang maksimal 3 kali dengan backoff eksponensial ber-jitter penuh — jitternya wajib, bukan hiasan, karena backoff deterministik membuat transaksi yang bersaing bangun berbarengan dan bertabrakan lagi dalam irama yang sama. Sebaliknya pelanggaran constraint (23P01 exclusion, 23505 unique) TIDAK pernah diulang: periodenya memang sudah diambil, mengulang hanya membakar jatah percobaan. Satu hal sengaja ditinggal di luar transaksi: panggilan ke payment gateway. Karena isi transaksi dieksekusi ulang tiap retry, panggilan gateway di dalamnya akan mencetak token bayar kedua yang bisa ikut dibayar renter, sementara ledger hanya tahu satu.",
    citations: [
      {
        path: "src/modules/availability/service.ts",
        lines: "25-75",
        note: "withSerializableRetry + aturan 'tidak ada panggilan eksternal di dalam'",
      },
      { path: "src/modules/order/service.ts", lines: "56-75", note: "urutan lock checkout yang terdokumentasi" },
      {
        path: "src/modules/availability/policy.ts",
        lines: "164-197",
        note: "classifyDbError + backoff full-jitter",
      },
    ],
    relatedArchPage: "/how-it-works#checkout.serializable-lock-order",
    tags: ["checkout", "concurrency", "transaction"],
  },
];
