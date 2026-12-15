import { NextRequest, NextResponse } from "next/server";
import { supplementOftTokens } from "@/lib/oft-catalog";
import { getOftCatalog } from "@/lib/oft-catalog-server";
import { fetchLayerZeroJson } from "@/lib/layerzero";
import { getCcipCatalog } from "@/lib/ccip-api";
import { ccipDestinationTokens, mergeBridgeTokens } from "@/lib/ccip";
import { mergeCctpTokens } from "@/lib/cctp-bridge";

import { getWormholeCatalog, mergeWormholeTokens } from "@/lib/wormhole-catalog";

export async function GET(request: NextRequest) {
  try {
    const search = new URL(request.url).searchParams.toString();
    const path = `/tokens${search ? `?${search}` : ""}`;
    const params = new URL(request.url).searchParams;
    const fromChain = params.get("transferrableFromChainKey");
    const fromToken = params.get("transferrableFromTokenAddress");
    if (Boolean(fromChain) !== Boolean(fromToken)) return NextResponse.json({ error: "Source chain and token must be provided together." }, { status: 400 });
    const [base, ccip, wormhole, ofts] = await Promise.allSettled([
      fetchLayerZeroJson(path, { signal: AbortSignal.timeout(8000) }), getCcipCatalog(), getWormholeCatalog(), getOftCatalog(),
    ]);
    const baseOk = base.status === "fulfilled" && base.value.response.ok && Array.isArray(base.value.data?.tokens);
    const layerZero = supplementOftTokens(
      baseOk && base.status === "fulfilled" ? base.value.data.tokens : [],
      ofts.status === "fulfilled" ? ofts.value : {}, fromChain, fromToken,
    );
    if (!baseOk && !layerZero.length && ccip.status === "rejected" && wormhole.status === "rejected" && !mergeCctpTokens([], fromChain, fromToken).length) throw new Error("Token catalogs are temporarily unavailable.");
    const ccipTokens = ccip.status === "fulfilled"
      ? fromChain && fromToken ? ccipDestinationTokens(ccip.value, fromChain, fromToken) : ccip.value.tokens
      : [];
    let tokens = mergeCctpTokens(mergeBridgeTokens(layerZero, ccipTokens), fromChain, fromToken);
    const warnings = [...(!baseOk ? ["Some token routes are temporarily unavailable."] : []), ...(ccip.status === "rejected" ? ["CCIP token routes are temporarily unavailable."] : [])];
    if (ccip.status === "fulfilled") warnings.push(...(ccip.value.warnings ?? []));
    if (wormhole.status === "fulfilled") {
      tokens = mergeWormholeTokens(tokens, wormhole.value, fromChain, fromToken);
      warnings.push(...wormhole.value.warnings);
    } else warnings.push("Wormhole token routes are temporarily unavailable.");
    return NextResponse.json({ tokens, warnings });
  } catch (error) {
    return NextResponse.json(
      {
        error: error instanceof Error ? error.message : "Failed to fetch tokens.",
      },
      { status: 500 },
    );
  }
}
