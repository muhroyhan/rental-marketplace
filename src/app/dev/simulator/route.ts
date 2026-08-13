import { NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/db/client";
import { assertSimulatorEnabled, simulateShipmentStatus } from "@/modules/delivery/simulator";
import { AppError } from "@/lib/errors";

/**
 * Plan §12: "halaman /dev/simulator (hanya non-produksi) untuk simulasi callback gateway
 * & status driver." Parsing + auth + call service only (plan §3) — the actual guard and
 * write path live in `modules/delivery/simulator.ts`, unit-tested without a server.
 */
const bodySchema = z.object({
  shipmentId: z.string().min(1),
  toStatus: z.enum([
    "requested",
    "picked_up",
    "in_transit",
    "on_hold",
    "delivered",
    "failed",
    "cancelled",
    "returning",
    "returned",
    "disposed",
  ]),
});

export async function POST(request: Request) {
  try {
    assertSimulatorEnabled();
  } catch (error) {
    if (error instanceof AppError) {
      return NextResponse.json({ error: error.message }, { status: 403 });
    }
    throw error;
  }

  const parsed = bodySchema.safeParse(await request.json());
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 });
  }

  try {
    const result = await simulateShipmentStatus(db, parsed.data);
    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof AppError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    throw error;
  }
}
