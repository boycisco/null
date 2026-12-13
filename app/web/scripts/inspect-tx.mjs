#!/usr/bin/env node
// app/web/scripts/inspect-tx.mjs
// Decode a base64 VersionedTransaction for human review before signing.
// Usage: node app/web/scripts/inspect-tx.mjs "<base64>"

import { Connection, VersionedTransaction } from '@solana/web3.js';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));

const PROGRAM_IDS = {
  '11111111111111111111111111111111': 'System',
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA': 'SPL Token',
  'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb': 'Token-2022',
  'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL': 'Associated Token',
  'ComputeBudget111111111111111111111111111111': 'ComputeBudget',
  'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4': 'Jupiter v6',
  'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr': 'Memo',
};

let rpcUrl = process.env.SOLANA_RPC_URL;
if (!rpcUrl) {
  try {
    const env = readFileSync(resolve(__dirname, '../../../.env'), 'utf8');
    rpcUrl = (env.match(/^SOLANA_RPC_URL=(.+)$/m) || [])[1];
  } catch {}
}

const b64 = process.argv[2];
if (!b64 || b64 === '<base64>') {
  console.error('Usage: node app/web/scripts/inspect-tx.mjs "<base64>"');
  process.exit(1);
}

const tx = VersionedTransaction.deserialize(Buffer.from(b64, 'base64'));
const msg = tx.message;
const h = msg.header;
const numSigners = h.numRequiredSignatures;
const staticKeys = msg.staticAccountKeys;
const numStatic = staticKeys.length;

const altKeys = [];
const altWritable = [];
if (msg.addressTableLookups && msg.addressTableLookups.length) {
  if (!rpcUrl) {
    console.error('ERROR: tx uses ALTs but no SOLANA_RPC_URL found');
    process.exit(1);
  }
  const conn = new Connection(rpcUrl, 'confirmed');
  for (const lookup of msg.addressTableLookups) {
    const res = await conn.getAddressLookupTable(lookup.accountKey);
    if (!res.value) { console.error(`ALT not found: ${lookup.accountKey.toBase58()}`); process.exit(1); }
    for (const i of lookup.writableIndexes) { altKeys.push(res.value.addresses[i]); altWritable.push(true); }
    for (const i of lookup.readonlyIndexes) { altKeys.push(res.value.addresses[i]); altWritable.push(false); }
  }
}

const keyAt = (i) => (i < numStatic ? staticKeys[i] : altKeys[i - numStatic]);
const isWritable = (i) => {
  if (i >= numStatic) return altWritable[i - numStatic];
  if (i < numSigners) return i < (numSigners - h.numReadonlySignedAccounts);
  return (i - numSigners) >= h.numReadonlyUnsignedAccounts;
};

console.log('=== Transaction Summary ===');
console.log(`Fee payer: ${staticKeys[0].toBase58()}`);
console.log(`Signers (${numSigners}):`);
for (let i = 0; i < numSigners; i++) {
  console.log(`  [${i}] ${staticKeys[i].toBase58()}  (${isWritable(i) ? 'writable' : 'readonly'})${i === 0 ? '  (fee payer)' : ''}`);
}
console.log(`Recent blockhash: ${msg.recentBlockhash}`);
console.log(`ALT lookups: ${msg.addressTableLookups?.length || 0} (+${altKeys.length} accounts)\n`);

console.log(`=== Instructions (${msg.compiledInstructions.length}) ===`);
const programsCalled = new Set();

for (let i = 0; i < msg.compiledInstructions.length; i++) {
  const ix = msg.compiledInstructions[i];
  const programId = keyAt(ix.programIdIndex).toBase58();
  const programName = PROGRAM_IDS[programId] || '*** UNKNOWN ***';
  programsCalled.add(programId);

  console.log(`\n[${i}] ${programName}  (${programId})`);
  ix.accountKeyIndexes.forEach((kIdx, j) => {
    console.log(`    [${j}] ${isWritable(kIdx) ? 'W' : 'R'}${kIdx < numSigners ? 'S' : ' '} ${keyAt(kIdx).toBase58()}`);
  });
  const data = Buffer.from(ix.data);
  console.log(`    data (${data.length}B): ${data.toString('hex')}`);

  if (programId === '11111111111111111111111111111111' && data.length >= 12 && data.readUInt32LE(0) === 2) {
    const lamports = data.readBigUInt64LE(4);
    console.log(`    >> System Transfer: ${lamports} lamports (${Number(lamports) / 1e9} SOL)`);
  }
  if ((programId === 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' || programId === 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb') && data.length >= 9) {
    if (data[0] === 3) console.log(`    >> Token Transfer: ${data.readBigUInt64LE(1)} raw`);
    else if (data[0] === 12 && data.length >= 10) {
      const amount = data.readBigUInt64LE(1);
      const dec = data[9];
      console.log(`    >> Token TransferChecked: ${amount} raw, decimals=${dec} (${Number(amount) / 10 ** dec})`);
    }
  }
  if (programId === 'ComputeBudget111111111111111111111111111111') {
    if (data[0] === 2 && data.length >= 5) console.log(`    >> SetComputeUnitLimit: ${data.readUInt32LE(1)} CUs`);
    if (data[0] === 3 && data.length >= 9) console.log(`    >> SetComputeUnitPrice: ${data.readBigUInt64LE(1)} µLamports/CU`);
  }
}

console.log('\n=== Programs called ===');
programsCalled.forEach(p => console.log(`  - ${PROGRAM_IDS[p] || '*** ' + p}`));