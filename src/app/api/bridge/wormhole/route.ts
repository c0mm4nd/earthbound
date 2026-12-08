import { NextResponse } from "next/server";
import { assertWormholeTransfer } from "@/lib/wormhole-record";

export async function POST(request: Request) {
  try {
    const { action, transfer, payer } = await request.json();
    assertWormholeTransfer(transfer);
    const { checkWormholeTransfer, prepareWormholeTransfer } = await import("@/lib/wormhole-service");
    if (action === "check") return NextResponse.json(await checkWormholeTransfer(transfer));
    if (action === "send" || action === "claim") return NextResponse.json(await prepareWormholeTransfer(transfer, action, payer));
    return NextResponse.json({ error: "Unknown Wormhole action." }, { status: 400 });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Wormhole service unavailable." }, { status: 422 });
  }
}
