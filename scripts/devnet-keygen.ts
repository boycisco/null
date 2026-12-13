import { randomBytes } from 'node:crypto';
import { ed25519 } from '@noble/curves/ed25519.js';
import bs58 from 'bs58';

/**
 * Generate a fresh Solana keypair for devnet testing.
 *
 * Outputs:
 *   Address       — fund this from a devnet faucet
 *   SecretKey     — save to .env as DEVNET_CUSTOMER_KEYPAIR (base58, 32 bytes)
 *   FullKeypair   — 64-byte form (priv || pub), for tools that need it
 *
 * Never commit the secret key. Never use this keypair on mainnet.
 * Its only purpose is paying devnet transaction fees during smoke tests.
 */

const priv = new Uint8Array(randomBytes(32));
const pub = ed25519.getPublicKey(priv);
const full = new Uint8Array(64);
full.set(priv, 0);
full.set(pub, 32);

console.log('');
console.log('  Address:      ', bs58.encode(pub));
console.log('  SecretKey:    ', bs58.encode(priv));
console.log('  FullKeypair:  ', bs58.encode(full));
console.log('');
console.log('Save the SecretKey to .env as:');
console.log(`  DEVNET_CUSTOMER_KEYPAIR=${bs58.encode(priv)}`);
console.log('');
console.log('Then fund the address from one of:');
console.log('  https://faucet.solana.com/');
console.log('  https://faucet.quicknode.com/solana/devnet');
console.log('');