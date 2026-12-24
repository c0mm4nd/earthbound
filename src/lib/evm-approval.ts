import { BaseError, ExecutionRevertedError, decodeFunctionData, encodeFunctionData, erc20Abi, isAddress, maxUint256, zeroAddress, type Address, type Hex } from "viem";
import type { QuoteUserStep, TransactionUserStep } from "./bridge-types";

type Payload = { to?: string; data?: Hex; value?: string | bigint };
type ReadAllowance = (token: Address, spender: Address) => Promise<bigint>;
const approvalData = (spender: Address, amount: bigint) =>
  encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [spender, amount] });

export function isApprovalData(data?: Hex) {
  return data?.slice(0, 10).toLowerCase() === "0x095ea7b3";
}

export function decodeApproval(tx: Payload) {
  if (!tx.data || !isApprovalData(tx.data)) return;
  if (!tx.to || !isAddress(tx.to) || tx.to === zeroAddress || tx.data.length !== 138 || BigInt(tx.value ?? 0) !== BigInt(0)) throw new Error("Invalid token approval transaction.");
  const decoded = decodeFunctionData({ abi: erc20Abi, data: tx.data.toLowerCase() as Hex });
  if (decoded.functionName !== "approve") throw new Error("Invalid token approval.");
  const [spender, amount] = decoded.args;
  if (spender === zeroAddress || approvalData(spender, amount) !== tx.data.toLowerCase()) throw new Error("Invalid approval spender or amount.");
  return { token: tx.to, spender, amount };
}

// Run after chain and signer validation, before the first API-provided step.
// Never pass a provider's revoke through to the wallet. Only collapse a reset
// immediately followed by an approval for the same token and spender.
export async function normalizeApiApprovals(steps: QuoteUserStep[], token: string, amount: bigint, allowance: ReadAllowance) {
  const approvals = steps.map(step => step.type === "TRANSACTION" ? decodeApproval((step as TransactionUserStep).transaction.encoded) : undefined);
  const result: QuoteUserStep[] = [];
  for (const [index, step] of steps.entries()) {
    const approval = approvals[index];
    if (!approval) { result.push(step); continue; }
    if (approval.token.toLowerCase() !== token.toLowerCase() || amount <= BigInt(0) || amount === maxUint256) {
      throw new Error("API approval does not match the source asset or amount.");
    }
    if (approval.amount === BigInt(0)) {
      const next = approvals[index + 1];
      if (!next?.amount || next.spender !== approval.spender || next.token.toLowerCase() !== token.toLowerCase()) {
        throw new Error("Unexpected token revocation in the API transaction plan.");
      }
      continue;
    }
    if (index === steps.length - 1) throw new Error("Missing transfer after token approval.");
    const required = approval.amount < amount ? approval.amount : amount;
    if (await allowance(approval.token, approval.spender) >= required) continue;
    const tx = step as TransactionUserStep;
    result.push({ ...tx, description: "Approve transfer amount", transaction: { ...tx.transaction, encoded: {
      ...tx.transaction.encoded, data: approvalData(approval.spender, required), gasLimit: undefined,
    } } });
  }
  return result;
}

function requiresReset(chainId: number, token: Address, error: unknown) {
  if (!(error instanceof BaseError)) return false;
  const revert = error.walk(cause => cause instanceof ExecutionRevertedError);
  if (!(revert instanceof ExecutionRevertedError)) return false;
  // Mainnet USDT reverts without a reason on nonzero-to-nonzero approve.
  if (chainId === 1 && token.toLowerCase() === "0xdac17f958d2ee523a2206206994597c13d831ec7" &&
      /^Execution reverted (?:for an unknown reason|with reason: 0x)\.$/.test(revert.shortMessage)) return true;
  return /approve from non-zero to non-zero allowance|allowance must be (?:set to )?zero first/i.test(revert.shortMessage);
}

// The only place a zero approval can be submitted. Errors from transport,
// wallet prompts, receipts, and unrelated reverts never trigger a reset.
export async function simulateApproval(chainId: number, tx: Payload, deps: {
  simulate(data: Hex): Promise<Hex | undefined>;
  allowance: ReadAllowance;
  resetAndWait(data: Hex): Promise<void>;
}) {
  const approval = decodeApproval(tx);
  if (!approval || !tx.data || !approval.amount || approval.amount === maxUint256) throw new Error("Expected a limited, nonzero approval.");
  const { token, spender, amount } = approval;
  const check = async (data: Hex) => {
    const result = await deps.simulate(data);
    // Legacy tokens such as USDT do not return a bool.
    if (result && result !== "0x" && !/^0x0{63}1$/.test(result)) throw new Error("Token approval simulation did not return true.");
  };
  try {
    await check(tx.data);
    return;
  } catch (error) {
    if (!requiresReset(chainId, token, error)) throw error;
    const current = await deps.allowance(token, spender);
    if (current <= BigInt(0) || current >= amount) throw error;
  }
  const reset = approvalData(spender, BigInt(0));
  await check(reset);
  await deps.resetAndWait(reset);
  if (await deps.allowance(token, spender) !== BigInt(0)) throw new Error("Token allowance did not reset. Check the transaction.");
  await check(tx.data);
}
