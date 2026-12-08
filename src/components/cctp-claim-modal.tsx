import { useEffect, useRef, useState, type FormEvent } from "react";
import { type Hex } from "viem";
import { ProtocolIcon } from "@/components/asset-icon";
import { CCTP_STATE_LABELS } from "@/lib/cctp-evm";
import type { ExecutionHistoryItem } from "@/lib/execution-history";

const fieldClass = "mt-1.5 w-full rounded-xl border border-white/15 bg-black px-3 py-2.5 text-sm text-white disabled:opacity-60";
const buttonClass = "rounded-full border border-white/15 px-3 py-2 text-xs font-medium hover:bg-white/10 disabled:opacity-45";
const primaryClass = "rounded-full bg-white px-3.5 py-2 text-xs font-semibold text-black hover:bg-white/90 disabled:opacity-45";

function readBurnHash(value: string): Hex {
  const input = value.trim();
  const hash = /^https:\/\/[^/]+\/tx\/(0x[\da-f]{64})(?:[/?#].*)?$/i.exec(input)?.[1] ?? input;
  if (!/^0x[\da-f]{64}$/i.test(hash)) throw new Error("Enter a source transaction hash or an explorer transaction link.");
  return hash.toLowerCase() as Hex;
}

type ClaimAction = "check" | "claim" | "renew";

export function CctpClaimModal({ networks, initialDomain, history, walletConnected, onLookup, onAction, onConnect, onClose }: {
  networks: readonly { domain: number; name: string }[];
  initialDomain?: number;
  history: readonly ExecutionHistoryItem[];
  walletConnected: boolean;
  onLookup: (domain: number, hash: Hex, createdAt: number) => Promise<string>;
  onAction: (id: string, action: ClaimAction) => Promise<void>;
  onConnect: () => void;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const busy = useRef(false);
  const [domain, setDomain] = useState(initialDomain !== undefined && networks.some(network => network.domain === initialDomain) ? String(initialDomain) : "");
  const [transaction, setTransaction] = useState("");
  const [historyId, setHistoryId] = useState<string>();
  const [pending, setPending] = useState<ClaimAction>();
  const [error, setError] = useState<string>();
  const item = history.find(entry => entry.id === historyId);
  const transfer = item?.cctp;

  useEffect(() => { dialog.current?.showModal(); }, []);

  async function run(action: ClaimAction, task: () => Promise<void>) {
    if (busy.current) return;
    busy.current = true;
    setPending(action);
    setError(undefined);
    try {
      await task();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not check this CCTP transfer.");
    } finally {
      busy.current = false;
      setPending(undefined);
    }
  }

  function lookup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const createdAt = Date.now();
    void run("check", async () => {
      const hash = readBurnHash(transaction);
      setHistoryId(await onLookup(Number(domain), hash, createdAt));
    });
  }

  return (
    <dialog ref={dialog} aria-labelledby="cctp-claim-title" onClose={onClose}
      onCancel={event => { if (busy.current) event.preventDefault(); }}
      className="fixed inset-0 m-auto max-h-[90dvh] w-[calc(100%_-_2rem)] max-w-lg overflow-y-auto rounded-[1.6rem] border border-white/12 bg-[var(--overlay-surface)] p-5 text-white shadow-2xl backdrop:bg-black/80">
      <div className="flex items-center justify-between gap-3">
        <h2 id="cctp-claim-title" className="flex items-center gap-2 text-lg font-medium">
          <ProtocolIcon provider="cctp" /> Claim CCTP USDC
        </h2>
        <button type="button" disabled={Boolean(pending)} onClick={() => dialog.current?.close()} className={buttonClass}>Close</button>
      </div>
      <p className="mt-2 text-sm text-white/65">Look up a direct CCTP V2 USDC transfer between EVM mainnets.</p>
      <form className="mt-4 space-y-3" onSubmit={lookup}>
        <label className="block text-sm text-white/75">
          Source network
          <select value={domain} required disabled={Boolean(pending)} className={fieldClass} onChange={event => {
            setDomain(event.target.value);
            setHistoryId(undefined);
            setError(undefined);
          }}>
            <option value="">Select a network</option>
            {networks.map(network => <option key={network.domain} value={network.domain}>{network.name}</option>)}
          </select>
        </label>
        <label className="block text-sm text-white/75">
          Source transaction
          <input required value={transaction} maxLength={512} spellCheck={false} autoComplete="off" disabled={Boolean(pending)}
            placeholder="Burn transaction hash or explorer link" className={`${fieldClass} font-mono`} onChange={event => {
              setTransaction(event.target.value);
              setHistoryId(undefined);
              setError(undefined);
            }} />
        </label>
        <button type="submit" disabled={Boolean(pending) || !domain || !transaction.trim()} className={buttonClass}>
          {pending === "check" ? "Checking…" : "Check transfer"}
        </button>
      </form>

      {item && transfer ? (
        <div className="mt-4 rounded-xl border border-white/12 bg-white/[0.04] p-4">
          <p className="text-sm font-semibold">{item.srcChainName} → {item.dstChainName}</p>
          <p className="mt-1 text-sm text-white/75" role="status">{CCTP_STATE_LABELS[transfer.state]}</p>
          <dl className="mt-3 space-y-2 text-xs text-white/75">
            <div className="flex justify-between gap-3"><dt>USDC burned</dt><dd>{item.srcAmount} USDC</dd></div>
            <div><dt>Recipient</dt><dd className="mt-1 break-all font-mono">{transfer.recipient}</dd></div>
            {transfer.claimHash ? <div><dt>Claim transaction</dt><dd className="mt-1 break-all font-mono">{transfer.claimHash}</dd></div> : null}
          </dl>
          {transfer.state === "ready" ? (
            <>
              <p className="mt-3 text-xs text-white/65">The connected wallet pays gas on {item.dstChainName}. USDC goes to the recipient shown above.</p>
              <div className="mt-3 flex flex-wrap gap-2">
                {walletConnected ? (
                  <button type="button" disabled={Boolean(pending)} className={primaryClass} onClick={() => void run("claim", () => onAction(item.id, "claim"))}>
                    {pending === "claim" ? "Submitting…" : "Claim USDC"}
                  </button>
                ) : <button type="button" disabled={Boolean(pending)} className={primaryClass} onClick={onConnect}>Connect EVM wallet</button>}
                <button type="button" disabled={Boolean(pending)} className={buttonClass} onClick={() => void run("renew", () => onAction(item.id, "renew"))}>
                  {pending === "renew" ? "Refreshing…" : "Refresh proof"}
                </button>
              </div>
            </>
          ) : null}
        </div>
      ) : null}
      {error || item?.error ? <p role="alert" className="mt-3 break-words text-sm text-red-300">{error || item?.error}</p> : null}
    </dialog>
  );
}
