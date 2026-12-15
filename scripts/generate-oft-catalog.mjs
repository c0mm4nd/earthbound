// Run with Node 24. Input is public deployment metadata only.
import { writeFile } from "node:fs/promises";
import { mergeOftCatalogs, networkOfts } from "../src/lib/oft-catalog.ts";

async function read(path) {
  const response = await fetch("https://metadata.layerzero-api.com/v1/metadata" + path, { signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error(`Metadata HTTP ${response.status}`);
  return response.json();
}
const [list, networks] = await Promise.all([read("/experiment/ofts/list"), read("")]);
const registry = networkOfts(networks);
const catalog = mergeOftCatalogs(list, registry);
if (!Object.keys(mergeOftCatalogs(list)).length || !Object.keys(registry).length)
  throw new Error("Refusing to replace the snapshot with an empty catalog.");
const lines = Object.keys(catalog).sort().map(symbol => `  ${JSON.stringify(symbol)}: ${JSON.stringify(catalog[symbol])}`);
await writeFile(new URL("../src/lib/oft-deployments.generated.json", import.meta.url), "{\n" + lines.join(",\n") + "\n}\n");
console.log("OFT snapshot:", lines.length, "symbols,", Object.values(catalog).flat().length, "entries");
