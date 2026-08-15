import { Badge } from "@/components/ui/badge";
import type { OrderLineStatus } from "@/modules/order/policy";

const LABEL: Record<OrderLineStatus, string> = {
  awaitingPayment: "Menunggu pembayaran",
  pendingVerification: "Menunggu verifikasi",
  awaitingConfirmation: "Menunggu konfirmasi toko",
  awaitingReschedulePayment: "Menunggu pembayaran jadwal ulang",
  waitingForDelivery: "Menunggu pengiriman",
  waitingForPickup: "Menunggu diambil",
  outForDelivery: "Dalam pengiriman",
  renting: "Sedang disewa",
  returned: "Sudah dikembalikan",
  completed: "Selesai",
  disputed: "Dalam sengketa",
  cancelled: "Dibatalkan",
  declined: "Ditolak toko",
};

const VARIANT: Record<
  OrderLineStatus,
  "default" | "secondary" | "outline" | "destructive" | "success" | "warning"
> = {
  awaitingPayment: "warning",
  pendingVerification: "warning",
  awaitingConfirmation: "secondary",
  awaitingReschedulePayment: "warning",
  waitingForDelivery: "secondary",
  waitingForPickup: "secondary",
  outForDelivery: "secondary",
  renting: "default",
  returned: "success",
  completed: "success",
  disputed: "destructive",
  cancelled: "destructive",
  declined: "destructive",
};

export function OrderStatusBadge({ status }: { status: OrderLineStatus }) {
  return <Badge variant={VARIANT[status]}>{LABEL[status]}</Badge>;
}

export { LABEL as ORDER_STATUS_LABEL };
