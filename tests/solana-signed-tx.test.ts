import { describe, expect, it } from 'vitest';
import { ed25519 } from '@noble/curves/ed25519.js';
import bs58 from 'bs58';
import {
  address,
  compileTransaction,
  createTransactionMessage,
  getTransactionDecoder,
  getTransactionEncoder,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Transaction,
} from '@solana/kit';
import {
  decodeSignedTransaction,
  verifySignedTransaction,
} from '../src/solana/signed-tx.js';
import { NoopSolanaRpc } from '../src/solana/rpc-stub.js';
import { FixtureSolanaRpc } from '../src/solana/rpc-fixture.js';

const FIXED_BLOCKHASH = '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi';

/**
 * Build a valid single-signer signed transaction from a deterministic
 * ed25519 key. Mirrors what a customer's wallet produces, so tests
 * exercise the exact decode path.
 *
 * Steps:
 *   1. Build an unsigned message with Kit's pipe helpers.
 *   2. Compile it to a Transaction (messageBytes + empty signatures).
 *   3. Sign the message bytes directly with @noble/curves.
 *   4. Attach the signature and encode to base64.
 */
function makeSignedTx(args: { seed: number }): {
  signedBase64: string;
  feePayer: string;
  signature: string;
  unsignedTx: Transaction;
} {
  const priv = new Uint8Array(32).fill(args.seed);
  const pub = ed25519.getPublicKey(priv);
  const feePayer = bs58.encode(pub);

  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(address(feePayer), m),
    (m) =>
      setTransactionMessageLifetimeUsingBlockhash(
        {
          blockhash: FIXED_BLOCKHASH as never,
          lastValidBlockHeight: 250_000_500n,
        },
        m,
      ),
  );

  const unsignedTx = compileTransaction(message);
  const messageBytes = new Uint8Array(unsignedTx.messageBytes);
  const sig = ed25519.sign(messageBytes, priv);
  const signature = bs58.encode(sig);

  // SignaturesMap is branded; runtime shape is Record<string, Uint8Array>.
  const signedTx = {
    ...unsignedTx,
    signatures: { [feePayer]: sig },
  } as unknown as Transaction;

  const wireBytes = getTransactionEncoder().encode(signedTx);
  const signedBase64 = Buffer.from(wireBytes).toString('base64');

  return { signedBase64, feePayer, signature, unsignedTx };
}

describe('decodeSignedTransaction', () => {
  it('decodes a valid single-signer signed transaction', () => {
    const { signedBase64, feePayer, signature } = makeSignedTx({ seed: 1 });
    const decoded = decodeSignedTransaction(signedBase64);
    expect(decoded.feePayer).toBe(feePayer);
    expect(decoded.signature).toBe(signature);
    expect(decoded.messageBytes.length).toBeGreaterThan(0);
  });

  it('rejects empty input', () => {
    expect(() => decodeSignedTransaction('')).toThrow(/non-empty/);
  });

  it('rejects malformed base64 / garbage bytes', () => {
    const garbage = Buffer.from([0xff, 0xfe, 0xfd, 0x00]).toString('base64');
    expect(() => decodeSignedTransaction(garbage)).toThrow();
  });

  it('rejects an unsigned wire transaction', () => {
    const { unsignedTx } = makeSignedTx({ seed: 2 });
    // The Kit encoder refuses to produce a zero-signature transaction, which
    // is why we can't build one that way. A malicious client still could, so
    // we exercise the decoder directly on hand-crafted wire bytes.
    //
    // Wire format: [compact-u16 sig_count][signatures...][message bytes].
    // For zero signatures: 1 byte (0x00) followed by the message bytes.
    const msgBytes = new Uint8Array(unsignedTx.messageBytes);
    const wireBytes = new Uint8Array(1 + msgBytes.length);
    wireBytes[0] = 0x00;
    wireBytes.set(msgBytes, 1);

    const unsignedBase64 = Buffer.from(wireBytes).toString('base64');
    expect(() => decodeSignedTransaction(unsignedBase64)).toThrow(
      /malformed transaction|expected exactly 1 signer/,
    );
  });
});

describe('verifySignedTransaction', () => {
  it('passes when fee payer matches and signature is valid', () => {
    const { signedBase64, feePayer } = makeSignedTx({ seed: 3 });
    const verified = verifySignedTransaction({
      signedTransactionBase64: signedBase64,
      expectedFeePayer: feePayer,
    });
    expect(verified.feePayer).toBe(feePayer);
  });

  it('rejects when expected fee payer is different', () => {
    const { signedBase64 } = makeSignedTx({ seed: 4 });
    const wrongKey = ed25519.getPublicKey(new Uint8Array(32).fill(99));
    const wrongPayer = bs58.encode(wrongKey);
    expect(() =>
      verifySignedTransaction({
        signedTransactionBase64: signedBase64,
        expectedFeePayer: wrongPayer,
      }),
    ).toThrow(/fee payer mismatch/);
  });

  it('rejects a tampered signature', () => {
    const { signedBase64, feePayer } = makeSignedTx({ seed: 5 });
    const decoder = getTransactionDecoder();
    const decoded = decoder.decode(
      new Uint8Array(Buffer.from(signedBase64, 'base64')),
    );
    const origSig = (
      decoded.signatures as unknown as Record<string, Uint8Array>
    )[feePayer]!;
    const badSig = new Uint8Array(origSig);
    badSig[0] = (badSig[0] ?? 0) ^ 0xff;

    const tampered = {
      ...decoded,
      signatures: { [feePayer]: badSig },
    } as unknown as Transaction;

    const wireBytes = getTransactionEncoder().encode(tampered);
    const tamperedBase64 = Buffer.from(wireBytes).toString('base64');

    expect(() =>
      verifySignedTransaction({
        signedTransactionBase64: tamperedBase64,
        expectedFeePayer: feePayer,
      }),
    ).toThrow(/invalid Ed25519/);
  });

  it('ed25519 rejects a signature produced over different bytes', () => {
    // Pure ed25519 test — simulates a hypothetical message substitution.
    const priv = new Uint8Array(32).fill(6);
    const pub = ed25519.getPublicKey(priv);
    const messageA = new Uint8Array([1, 2, 3, 4, 5]);
    const messageB = new Uint8Array([1, 2, 3, 4, 6]);
    const sig = ed25519.sign(messageA, priv);
    expect(ed25519.verify(sig, messageA, pub)).toBe(true);
    expect(ed25519.verify(sig, messageB, pub)).toBe(false);
  });
});

describe('FixtureSolanaRpc.sendRawTransaction', () => {
  it('records the base64 payload', async () => {
    const { signedBase64 } = makeSignedTx({ seed: 7 });
    const rpc = new FixtureSolanaRpc({
      blockhash: FIXED_BLOCKHASH,
      lastValidBlockHeight: 250_000_500,
    });
    const result = await rpc.sendRawTransaction({
      signedTransactionBase64: signedBase64,
    });
    expect(result.signature).toBe('fixture_signature');
    expect(rpc.sentTransactions).toHaveLength(1);
    expect(rpc.sentTransactions[0]).toBe(signedBase64);
  });

  it('throws when broadcastError is configured', async () => {
    const rpc = new FixtureSolanaRpc({
      blockhash: FIXED_BLOCKHASH,
      lastValidBlockHeight: 250_000_500,
    });
    rpc.broadcastError = new Error('simulated broadcast failure');
    await expect(
      rpc.sendRawTransaction({ signedTransactionBase64: 'anything' }),
    ).rejects.toThrow(/simulated broadcast failure/);
    expect(rpc.sentTransactions).toHaveLength(0);
  });
});

describe('NoopSolanaRpc.sendRawTransaction', () => {
  it('always throws (default is disabled)', async () => {
    const rpc = new NoopSolanaRpc();
    await expect(
      rpc.sendRawTransaction({ signedTransactionBase64: 'anything' }),
    ).rejects.toThrow(/live submission disabled/);
  });
});