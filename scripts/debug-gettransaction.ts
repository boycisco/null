import 'dotenv/config';
import { Web3JsSolanaRpc } from '../src/solana/rpc-web3js.js';
import { transformParsedTransaction } from '../src/solana/transform.js';
import { extractSplTransfers } from '../src/solana/transfers.js';

const SIGNATURE =
  '63LEi5bJ13u1Nh8waGusMxtjJcFEqni51gcTbHEE8T9owNNgnaPaQ5bygN7KtzVyXG86BjhWK5intLSTJ4AuP8sf';
const DEVNET_URL = 'https://api.devnet.solana.com';

async function main(): Promise<void> {
  console.log('=== Debug: Web3JsSolanaRpc.getTransaction ===');
  console.log(`Signature: ${SIGNATURE}`);
  console.log(`RPC: ${DEVNET_URL}`);
  console.log('');

  // ---- Test 1: raw fetch to confirm the tx exists ----
  console.log('[1] Direct raw RPC call:');
  const res = await fetch(DEVNET_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'getTransaction',
      params: [
        SIGNATURE,
        {
          encoding: 'jsonParsed',
          commitment: 'finalized',
          maxSupportedTransactionVersion: 0,
        },
      ],
    }),
  });
  const json = (await res.json()) as { result?: unknown };
  console.log(`    HTTP ${res.status}, result is ${json.result === null ? 'null' : 'present'}`);
  console.log('');

  // ---- Test 2: Kit's getTransaction ----
  console.log('[2] Web3JsSolanaRpc.getTransaction (finalized):');
  const rpc = new Web3JsSolanaRpc({
    cluster: 'devnet',
    endpoint: DEVNET_URL,
  });

  let kitResult: unknown;
  try {
    kitResult = await rpc.getTransaction({
      signature: SIGNATURE,
      commitment: 'finalized',
    });
    if (kitResult === null) {
      console.log('    RETURNED: null');
    } else {
      console.log('    RETURNED: ParsedTransaction (non-null)');
      console.log(`    slot=${(kitResult as { slot: number }).slot}`);
    }
  } catch (err) {
    console.log('    THREW:');
    console.log(`    ${err instanceof Error ? err.message : String(err)}`);
    if (err instanceof Error && err.stack) {
      const stackLines = err.stack.split('\n').slice(0, 6);
      for (const line of stackLines) console.log(`    ${line}`);
    }
  }
  console.log('');

  // ---- Test 3: try confirmed commitment ----
  console.log('[3] Web3JsSolanaRpc.getTransaction (confirmed):');
  try {
    const confirmed = await rpc.getTransaction({
      signature: SIGNATURE,
      commitment: 'confirmed',
    });
    console.log(`    RETURNED: ${confirmed === null ? 'null' : 'present'}`);
  } catch (err) {
    console.log(`    THREW: ${err instanceof Error ? err.message : String(err)}`);
  }
  console.log('');

  // ---- Test 4: transform the raw response with our code ----
  if (json.result) {
    console.log('[4] transformParsedTransaction on the raw response:');
    try {
      const tx = transformParsedTransaction(json.result, SIGNATURE);
      console.log(`    OK: slot=${tx.slot}, transfers=${extractSplTransfers(tx).length}`);
      console.log(`    accountKeys=${tx.accountKeys.length}`);
      console.log(`    postTokenBalances=${tx.postTokenBalances.length}`);
    } catch (err) {
      console.log(`    THREW: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

main().catch((err) => {
  console.error('Fatal:', err);
  process.exit(1);
});