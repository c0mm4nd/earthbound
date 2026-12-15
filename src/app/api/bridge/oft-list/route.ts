import { NextRequest, NextResponse } from "next/server";
import { searchOfts } from "@/lib/oft-catalog";
import { getOftCatalog } from "@/lib/oft-catalog-server";

export async function GET(request: NextRequest) {
  // Filtering upstream by the underlying token can omit the OFT adapter.
  const catalog = await getOftCatalog();
  return NextResponse.json(searchOfts(catalog, new URL(request.url).searchParams));
}
