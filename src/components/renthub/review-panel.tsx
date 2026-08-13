"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent } from "@/components/ui/card";
import { REVIEW_WINDOW_DAYS, RATING_MAX, RATING_MIN } from "@/modules/dispute/policy";
import { createReviewAction, createUserReviewAction } from "@/components/renthub/review-actions";

const RATINGS = Array.from({ length: RATING_MAX - RATING_MIN + 1 }, (_, i) => RATING_MIN + i);

function RatingInput({
  label,
  value,
  onChange,
}: {
  label: string;
  value: number;
  onChange: (value: number) => void;
}) {
  return (
    <label className="flex items-center justify-between gap-2 text-xs">
      <span className="text-muted-foreground">{label}</span>
      <span className="flex gap-1">
        {RATINGS.map((star) => (
          <button
            key={star}
            type="button"
            aria-label={`${label}: ${star}`}
            onClick={() => onChange(star)}
            className={star <= value ? "text-base text-foreground" : "text-base text-muted-foreground/40"}
          >
            ★
          </button>
        ))}
      </span>
    </label>
  );
}

/** `settledAt` came back `null` or the window has already closed — mirrors `assertReviewable`. */
function withinReviewWindow(settledAt: string | null): boolean {
  if (!settledAt) return false;
  const deadline = new Date(settledAt).getTime() + REVIEW_WINDOW_DAYS * 24 * 60 * 60 * 1000;
  return Date.now() <= deadline;
}

export type SerializedReview = {
  accuracy: number;
  function: number;
  communication: number;
  comment: string | null;
};

/**
 * Renter rates the item + store (audit U1.5, the renter direction).
 *
 * `status`/`settledAt` mirrored here only decide whether to SHOW the form — `createReview`
 * re-checks `status === 'completed'`, the window, and one-per-line itself, so a stale mirror
 * here produces a refused submit, never a wrong write.
 */
export function ItemReviewPanel({
  orderLineId,
  orderId,
  status,
  settledAt,
  existingReview,
  onChanged,
}: {
  orderLineId: string;
  orderId?: string;
  status: string;
  settledAt: string | null;
  existingReview: SerializedReview | null;
  /**
   * The renter's order page keeps its own TanStack Query cache seeded via `initialData`, so
   * `router.refresh()` alone re-renders the SERVER component tree but never reaches an
   * already-mounted query's cached data. `CancelLineDialog` already gets this right via
   * `onCancelled`; this is the same wiring for review submission. Optional and additive —
   * `RenterReviewPanel` (the vendor page's mirror) has no such cache and needs no change.
   */
  onChanged?: () => void;
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [showForm, setShowForm] = useState(false);
  const [accuracy, setAccuracy] = useState(5);
  const [fn, setFn] = useState(5);
  const [communication, setCommunication] = useState(5);
  const [comment, setComment] = useState("");

  const canReview = status === "completed" && existingReview === null && withinReviewWindow(settledAt);
  if (!canReview && existingReview === null) return null;

  async function onSubmit() {
    setPending(true);
    const result = await createReviewAction({
      orderLineId,
      orderId,
      accuracy,
      function: fn,
      communication,
      comment: comment.trim() || undefined,
    });
    setPending(false);
    if (!result.ok) {
      toast.error(result.error.message);
      return;
    }
    setShowForm(false);
    toast.success("Terima kasih atas ulasannya.");
    router.refresh();
    onChanged?.();
  }

  return (
    <div className="flex flex-col gap-2 border-t border-border pt-3">
      <h3 className="text-xs font-medium text-muted-foreground">Ulasan Anda</h3>

      {existingReview ? (
        <Card>
          <CardContent className="flex flex-col gap-1 py-3 text-xs">
            <span>Ketepatan: {"★".repeat(existingReview.accuracy)}</span>
            <span>Fungsi: {"★".repeat(existingReview.function)}</span>
            <span>Komunikasi: {"★".repeat(existingReview.communication)}</span>
            {existingReview.comment && <p className="text-muted-foreground">{existingReview.comment}</p>}
          </CardContent>
        </Card>
      ) : showForm ? (
        <div className="flex flex-col gap-2">
          <RatingInput label="Ketepatan sesuai deskripsi" value={accuracy} onChange={setAccuracy} />
          <RatingInput label="Fungsi barang" value={fn} onChange={setFn} />
          <RatingInput label="Komunikasi toko" value={communication} onChange={setCommunication} />
          <Input
            placeholder="Komentar (opsional)"
            value={comment}
            onChange={(event) => setComment(event.target.value)}
          />
          <div className="flex gap-2">
            <Button size="sm" disabled={pending} onClick={onSubmit}>
              {pending ? "Mengirim..." : "Kirim ulasan"}
            </Button>
            <Button size="sm" variant="ghost" disabled={pending} onClick={() => setShowForm(false)}>
              Batal
            </Button>
          </div>
        </div>
      ) : (
        <Button size="sm" variant="outline" className="w-fit" onClick={() => setShowForm(true)}>
          Beri ulasan
        </Button>
      )}
    </div>
  );
}

export type SerializedUserReview = { rating: number; comment: string | null };

/** Vendor rates the renter (audit U1.5, the mirror direction — `reviewed_user`). */
export function RenterReviewPanel({
  orderLineId,
  status,
  settledAt,
  existingReview,
}: {
  orderLineId: string;
  status: string;
  settledAt: string | null;
  existingReview: SerializedUserReview | null;
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [showForm, setShowForm] = useState(false);
  const [rating, setRating] = useState(5);
  const [comment, setComment] = useState("");

  const canReview = status === "completed" && existingReview === null && withinReviewWindow(settledAt);
  if (!canReview && existingReview === null) return null;

  async function onSubmit() {
    setPending(true);
    const result = await createUserReviewAction({
      orderLineId,
      rating,
      comment: comment.trim() || undefined,
    });
    setPending(false);
    if (!result.ok) {
      toast.error(result.error.message);
      return;
    }
    setShowForm(false);
    toast.success("Penilaian tersimpan.");
    router.refresh();
  }

  return (
    <div className="flex flex-col gap-2 border-t border-border pt-3">
      <h3 className="text-xs font-medium text-muted-foreground">Nilai penyewa</h3>

      {existingReview ? (
        <Card>
          <CardContent className="flex flex-col gap-1 py-3 text-xs">
            <span>{"★".repeat(existingReview.rating)}</span>
            {existingReview.comment && <p className="text-muted-foreground">{existingReview.comment}</p>}
          </CardContent>
        </Card>
      ) : showForm ? (
        <div className="flex flex-col gap-2">
          <RatingInput label="Penilaian" value={rating} onChange={setRating} />
          <Input
            placeholder="Komentar (opsional)"
            value={comment}
            onChange={(event) => setComment(event.target.value)}
          />
          <div className="flex gap-2">
            <Button size="sm" disabled={pending} onClick={onSubmit}>
              {pending ? "Mengirim..." : "Kirim penilaian"}
            </Button>
            <Button size="sm" variant="ghost" disabled={pending} onClick={() => setShowForm(false)}>
              Batal
            </Button>
          </div>
        </div>
      ) : (
        <Button size="sm" variant="outline" className="w-fit" onClick={() => setShowForm(true)}>
          Nilai penyewa
        </Button>
      )}
    </div>
  );
}
