"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { reviewKycAction } from "../../actions";

type KycRow = {
  id: string;
  userName: string;
  userEmail: string;
  identificationType: "ktp" | "passport";
  identificationNumber: string;
  documentUrls: string[];
  createdAtLabel: string;
};

export function KycQueue({ requests }: { requests: KycRow[] }) {
  const router = useRouter();
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [pendingId, setPendingId] = useState<string | null>(null);

  async function review(kycRequestId: string, approve: boolean) {
    setPendingId(kycRequestId);
    const result = await reviewKycAction({ kycRequestId, approve, note: notes[kycRequestId] });
    setPendingId(null);
    if (!result.ok) {
      toast.error(result.error.message);
      return;
    }
    toast.success(approve ? "KYC disetujui." : "KYC ditolak.");
    router.refresh();
  }

  return (
    <div className="flex flex-col gap-3">
      {requests.map((request) => (
        <Card key={request.id}>
          <CardContent className="flex flex-col gap-3 py-4">
            <div className="flex items-center justify-between">
              <div>
                <p className="font-medium">{request.userName}</p>
                <p className="text-sm text-muted-foreground">{request.userEmail}</p>
              </div>
              <span className="text-xs text-muted-foreground">{request.createdAtLabel}</span>
            </div>
            <p className="text-sm">
              {request.identificationType.toUpperCase()} · {request.identificationNumber}
            </p>
            <div className="flex flex-col gap-1">
              {request.documentUrls.map((url) => (
                <a key={url} href={url} target="_blank" rel="noreferrer" className="text-sm text-primary hover:underline">
                  {url}
                </a>
              ))}
            </div>
            <Textarea
              placeholder="Catatan (opsional)"
              rows={2}
              value={notes[request.id] ?? ""}
              onChange={(e) => setNotes((prev) => ({ ...prev, [request.id]: e.target.value }))}
            />
            <div className="flex gap-2">
              <Button disabled={pendingId === request.id} onClick={() => review(request.id, true)}>
                Setujui
              </Button>
              <Button
                variant="outline"
                disabled={pendingId === request.id}
                onClick={() => review(request.id, false)}
              >
                Tolak
              </Button>
            </div>
          </CardContent>
        </Card>
      ))}
    </div>
  );
}
