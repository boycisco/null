import type {
  ParsedInnerInstruction,
  ParsedInstruction,
  ParsedInstructionData,
  ParsedTransaction,
  TokenBalance,
} from './types.js';

/**
 * Convert the raw `getParsedTransaction` JSON-RPC response into our own
 * `ParsedTransaction`. Accepts `unknown` so:
 *   - We never import web3.js types into verification logic.
 *   - If web3.js v3 changes its parsed shape, only this function needs
 *     adjustment — every downstream consumer sees `ParsedTransaction`.
 *
 * Validates structure aggressively. On any mismatch it throws with a
 * message identifying the missing field. Callers should not swallow these
 * exceptions: a malformed RPC response is a system fault, not a payment
 * state we can interpret.
 */
export function transformParsedTransaction(
  raw: unknown,
  signature: string,
): ParsedTransaction {
  if (!raw || typeof raw !== 'object') {
    throw new Error('invalid transaction response: not an object');
  }
  const r = raw as Record<string, unknown>;

  const slot = r.slot;
  if (typeof slot !== 'number') {
    throw new Error('invalid transaction response: missing slot');
  }

  const blockTime =
    r.blockTime === null
      ? null
      : typeof r.blockTime === 'number'
        ? r.blockTime
        : null;

  const tx = r.transaction;
  if (!tx || typeof tx !== 'object') {
    throw new Error('invalid transaction response: missing transaction');
  }
  const txObj = tx as Record<string, unknown>;

  const sigs = txObj.signatures;
  if (!Array.isArray(sigs) || typeof sigs[0] !== 'string') {
    throw new Error('invalid transaction response: missing signatures');
  }

  const msg = txObj.message;
  if (!msg || typeof msg !== 'object') {
    throw new Error('invalid transaction response: missing message');
  }
  const msgObj = msg as Record<string, unknown>;
  const rawInstructions = msgObj.instructions;
  if (!Array.isArray(rawInstructions)) {
    throw new Error('invalid transaction response: missing instructions');
  }

  const meta = r.meta;
  if (!meta || typeof meta !== 'object') {
    throw new Error('invalid transaction response: missing meta');
  }
  const metaObj = meta as Record<string, unknown>;

  const err = 'err' in metaObj ? metaObj.err : null;
  if (err !== null && err !== undefined && typeof err !== 'object') {
    throw new Error('invalid transaction response: malformed err');
  }

  const instructions = rawInstructions.map((i) => transformInstruction(i));

  const innerInstructions: ParsedInnerInstruction[] = [];
  const rawInner = metaObj.innerInstructions;
  if (Array.isArray(rawInner)) {
    for (const group of rawInner) {
      if (!group || typeof group !== 'object') continue;
      const g = group as Record<string, unknown>;
      const outerIndex = typeof g.index === 'number' ? g.index : 0;
      const inner = g.instructions;
      if (!Array.isArray(inner)) continue;
      inner.forEach((inst, innerIndex) => {
        const t = transformInstruction(inst);
        innerInstructions.push({ ...t, outerIndex, innerIndex });
      });
    }
  }

  const accountKeys = extractAccountKeys(msgObj, metaObj);
  const preTokenBalances = extractTokenBalances(metaObj.preTokenBalances);
  const postTokenBalances = extractTokenBalances(metaObj.postTokenBalances);

  return {
    signature,
    slot,
    blockTime,
    err: (err ?? null) as unknown | null,
    instructions,
    innerInstructions,
    accountKeys,
    preTokenBalances,
    postTokenBalances,
  };
}

/**
 * Flattened account keys in index order. Handles:
 *   - `accountKeys: string[]` (older RPC shape)
 *   - `accountKeys: { pubkey, signer?, writable? }[]` (jsonParsed shape)
 *   - v0 address lookup tables (`meta.loadedAddresses.{writable,readonly}`)
 *     which are appended AFTER `accountKeys` per Solana's index mapping.
 *
 * Token balance `accountIndex` values index into this flattened list.
 */
function extractAccountKeys(
  msg: Record<string, unknown>,
  meta: Record<string, unknown>,
): string[] {
  const keys: string[] = [];

  const rawKeys = msg.accountKeys;
  if (Array.isArray(rawKeys)) {
    for (const k of rawKeys) {
      if (typeof k === 'string') {
        keys.push(k);
        continue;
      }
      if (k && typeof k === 'object') {
        const obj = k as Record<string, unknown>;
        if (typeof obj.pubkey === 'string') keys.push(obj.pubkey);
      }
    }
  }

  const loaded = meta.loadedAddresses;
  if (loaded && typeof loaded === 'object') {
    const loadedObj = loaded as Record<string, unknown>;
    for (const group of [loadedObj.writable, loadedObj.readonly]) {
      if (Array.isArray(group)) {
        for (const a of group) {
          if (typeof a === 'string') keys.push(a);
        }
      }
    }
  }

  return keys;
}

function extractTokenBalances(raw: unknown): TokenBalance[] {
  if (!Array.isArray(raw)) return [];
  const out: TokenBalance[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const e = entry as Record<string, unknown>;
    if (typeof e.accountIndex !== 'number') continue;
    if (typeof e.mint !== 'string') continue;

    const owner = typeof e.owner === 'string' ? e.owner : null;

    let amount = '0';
    let decimals = 0;
    const ui = e.uiTokenAmount;
    if (ui && typeof ui === 'object') {
      const u = ui as Record<string, unknown>;
      if (typeof u.amount === 'string') amount = u.amount;
      if (typeof u.decimals === 'number') decimals = u.decimals;
    }

    out.push({
      accountIndex: e.accountIndex,
      mint: e.mint,
      owner,
      amount,
      decimals,
    });
  }
  return out;
}

function transformInstruction(raw: unknown): ParsedInstruction {
  if (!raw || typeof raw !== 'object') {
    throw new Error('invalid instruction: not an object');
  }
  const i = raw as Record<string, unknown>;

  const programId = i.programId;
  if (typeof programId !== 'string') {
    throw new Error('invalid instruction: missing programId');
  }

  const accounts = Array.isArray(i.accounts)
    ? i.accounts.filter((a): a is string => typeof a === 'string')
    : [];
  const data = typeof i.data === 'string' ? i.data : '';
  const program = typeof i.program === 'string' ? i.program : undefined;

  let parsed: ParsedInstructionData | undefined;
  if (i.parsed && typeof i.parsed === 'object') {
    const p = i.parsed as Record<string, unknown>;
    if (typeof p.type === 'string' && p.info && typeof p.info === 'object') {
      parsed = {
        type: p.type,
        info: p.info as Record<string, unknown>,
      };
    }
  }

  const out: ParsedInstruction = { programId, accounts, data };
  if (program !== undefined) out.program = program;
  if (parsed !== undefined) out.parsed = parsed;
  return out;
}