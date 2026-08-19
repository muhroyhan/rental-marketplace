import type { GuideEntry } from "../types";

export const cartEntries: GuideEntry[] = [
  {
    id: "cart.toctou-gap",
    routeGroups: ["renter"],
    pages: ["/items"],
    anchor: "item.qty",
    title: "Kenapa 'stok tersedia' bisa berubah tepat saat checkout?",
    shortCaption:
      "Menambahkan barang ke keranjang hanya mengecek ketersediaan sesaat — sistem sengaja belum mengunci stoknya, jadi dua orang bisa saja melihat unit yang sama tersedia.",
    technicalDetail:
      "addCartLine mengecek getAvailableQty sebelum menyisipkan baris keranjang, tapi TIDAK memesan (reserve) stok itu. Ini artinya dua keranjang bisa sah-sah saja melihat unit yang sama sebagai tersedia, dan hanya salah satu yang menang saat checkout. Ini bukan bug — pengecekan di sini murni untuk feedback UI yang cepat; jaminan sesungguhnya baru terjadi di checkout, lewat proses reservasi yang dijelaskan pada entry lain.",
    citations: [
      { path: "src/modules/cart/service.ts", lines: "227-390", note: "addCartLine — komentar eksplisit soal celah TOCTOU ini" },
    ],
    relatedArchPage: "/how-it-works#cart.toctou-gap",
    tags: ["cart", "concurrency"],
  },
  {
    id: "cart.advisory-lock",
    routeGroups: ["renter"],
    pages: ["/cart", "/items"],
    anchor: "cart.add-to-cart",
    title: "Kenapa nambah keranjang butuh 'kunci' database?",
    shortCaption:
      "Setiap kali kamu menambah barang ke keranjang, sistem mengunci sesi keranjangmu sebentar agar tidak bentrok dengan proses checkout yang mungkin berjalan bersamaan.",
    technicalDetail:
      "addCartLine dan checkout sama-sama mengambil pg_advisory_xact_lock(hashtext('cart'), hashtext(renterId)) sebagai pernyataan pertama di dalam transaksinya. Lock ini di-scope per renter (bukan global), jadi renter lain tetap bisa mengubah keranjang mereka secara paralel. Tanpa lock ini, sebuah addCartLine bisa menyisip di antara checkout membaca baris keranjang dan meng-UPDATE status-nya jadi 'converted' — barisnya tidak akan pernah ikut order manapun tapi tetap memakan stok.",
    citations: [
      { path: "src/modules/cart/service.ts", lines: "282", note: "advisory lock di addCartLine" },
      { path: "src/modules/order/service.ts", lines: "60-68", note: "lock yang sama di checkout, bagian dari urutan lock tetap" },
    ],
    relatedArchPage: "/how-it-works#cart.advisory-lock",
    tags: ["cart", "concurrency"],
  },
  {
    id: "cart.delivery-group-combining",
    routeGroups: ["renter"],
    pages: ["/items", "/cart"],
    anchor: "item.address",
    title: "Kenapa beberapa item bisa dikirim dalam satu paket?",
    shortCaption:
      "Item dari toko, tujuan, kurir, dan periode sewa yang sama otomatis digabung jadi satu pengiriman — supaya kamu tidak bayar ongkir berkali-kali untuk barang yang sebetulnya bisa diantar sekaligus.",
    technicalDetail:
      "canCombineDelivery/canJoinGroup mengevaluasi penggabungan ini SAAT barang ditambahkan ke keranjang, bukan ditunda sampai checkout. Baris yang cocok (toko + alamat tujuan + kurir + periode PERSIS sama) digabung ke satu deliveryGroup dengan satu ongkir. Kalau gagal digabung, semua alasan penolakan dikembalikan sekaligus (mis. different_store, exceeds_fleet_capacity) — bukan cuma alasan pertama yang ditemukan — supaya UI bisa menjelaskan dengan lengkap kenapa dua item tidak digabung.",
    citations: [
      { path: "src/modules/cart/policy.ts", note: "canCombineDelivery / canJoinGroup" },
    ],
    relatedArchPage: "/how-it-works#cart.delivery-group-combining",
    tags: ["cart", "delivery"],
  },
  {
    id: "cart.delivery-fee-splitting",
    routeGroups: ["renter"],
    pages: ["/cart"],
    anchor: "cart.delivery-group",
    title: "Bagaimana ongkir dibagi ke tiap item dalam satu pengiriman?",
    shortCaption:
      "Kalau beberapa item digabung dalam satu pengiriman, ongkirnya dibagi rata ke tiap item tanpa ada sisa rupiah yang hilang karena pembulatan.",
    technicalDetail:
      "listCartLines membagi deliveryGroup.deliveryFee ke tiap baris anggotanya memakai splitRupiah — sebuah alokasi 'largest remainder' yang memastikan totalnya tetap pas ke rupiah, bukan sekadar dibagi rata lalu dibulatkan (yang bisa kehilangan atau melebihkan beberapa rupiah). Pembagian ini penting karena nilainya nanti dibekukan jadi baris order permanen saat checkout.",
    citations: [
      { path: "src/modules/cart/service.ts", lines: "162-173", note: "listCartLines — pembagian ongkir pakai splitRupiah" },
    ],
    relatedArchPage: "/how-it-works#cart.delivery-fee-splitting",
    tags: ["cart", "delivery", "money"],
  },
  {
    id: "cart.promo-snapshot",
    routeGroups: ["renter"],
    pages: ["/cart"],
    anchor: "cart.promo-banner",
    title: "Kenapa promo yang tidak valid tidak langsung hilang?",
    shortCaption:
      "Kalau promo yang kamu pakai jadi tidak berlaku (misalnya kuota habis), sistem tetap menunjukkannya di keranjang beserta alasannya — bukan diam-diam menghapusnya.",
    technicalDetail:
      "applyPromoToCart menyimpan promoDiscountSnapshot langsung di baris cart, dan revalidateCartPromo dijalankan ulang setelah tiap mutasi keranjang (tambah, hapus, ubah jumlah). Jika promo jadi invalid, promoInvalidReason diisi tapi baris promo TETAP menempel di cart — desain ini sengaja, supaya UI bisa menjelaskan 'kenapa' alih-alih membuat diskon lenyap tanpa penjelasan.",
    citations: [
      { path: "src/modules/cart/service.ts", lines: "486-589", note: "applyPromoToCart / revalidateCartPromo" },
    ],
    relatedArchPage: "/how-it-works#cart.promo-snapshot",
    tags: ["cart", "promo"],
  },
];
