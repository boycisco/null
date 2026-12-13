import 'dotenv/config';

const RPC_URL = 'https://api.devnet.solana.com';
const USDC_MINT = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';

const customer = process.env.DEVNET_CUSTOMER_ADDRESS;
if (!customer) {
  console.error('DEVNET_CUSTOMER_ADDRESS missing in .env');
  process.exit(1);
}

async function rpc(method: string, params: unknown[]): Promise<unknown> {
  const res = await fetch(RPC_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const body = (await res.json()) as { result?: unknown; error?: { message: string } };
  if (body.error) throw new Error(`${method}: ${body.error.message}`);
  return body.result;
}

async function main(): Promise<void> {
  console.log(`Devnet wallet: ${customer}`);
  console.log(`Devnet RPC:    ${RPC_URL}`);
  console.log('');

  const solResult = (await rpc('getBalance', [customer])) as { value: number };
  const solLamports = solResult.value;
  const solAmount = solLamports / 1_000_000_000;
  console.log(`SOL balance:  ${solAmount.toFixed(9)} SOL (${solLamports} lamports)`);

  const tokenResult = (await rpc('getTokenAccountsByOwner', [
    customer,
    { mint: USDC_MINT },
    { encoding: 'jsonParsed' },
  ])) as { value: Array<{ account: { data: { parsed?: { info?: { tokenAmount?: { amount?: string } } } } } }> };
  let usdcRaw = 0n;
  for (const acc of tokenResult.value) {
    const amt = acc.account.data.parsed?.info?.tokenAmount?.amount;
    if (amt) usdcRaw += BigInt(amt);
  }
  const usdcAmount = Number(usdcRaw) / 1_000_000;
  console.log(`USDC balance: ${usdcAmount.toFixed(6)} USDC (${usdcRaw.toString()} raw)`);
  console.log('');

  console.log('── A.1 readiness ──');
  console.log('  No funds needed. Fails at preflight.  ✅ READY');
  console.log('');

  const a2UsdcOk = usdcAmount >= 1.0;
  const a2SolOk = solAmount >= 0.003;
  console.log('── A.2 readiness (real USDC transfer) ──');
  console.log(`  Needs ≥1.000000 USDC →  ${a2UsdcOk ? '✅ READY' : `❌ NEED MORE (have ${usdcAmount.toFixed(6)})`}`);
  console.log(`  Needs ≥0.003 SOL     →  ${a2SolOk ? '✅ READY' : `❌ NEED MORE (have ${solAmount.toFixed(9)})`}`);
  console.log(`  Overall: ${a2UsdcOk && a2SolOk ? '✅ RUNNABLE' : '⏭  SKIP'}`);
  console.log('');

  const a3SolOk = solAmount >= 0.020;
  console.log('── A.3 readiness (Jupiter SOL→USDC swap) ──');
  console.log(`  Needs ≥0.020 SOL  →  ${a3SolOk ? '✅ READY' : `❌ NEED MORE (have ${solAmount.toFixed(9)})`}`);
  console.log(`  Overall: ${a3SolOk ? '✅ RUNNABLE' : '⏭  SKIP'}`);
}

void main();