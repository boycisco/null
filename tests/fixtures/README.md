# Test fixtures

## `solana-transactions.ts`

Deterministic, hand-crafted `ParsedTransaction`-shape fixtures used by
`tests/solana-rpc.test.ts`, `tests/solana-verify.test.ts`, and
`tests/reconcile.test.ts`. No real chain data. No network. Constructed
to exercise every code path in `transformParsedTransaction` and
`verifyPayment` — happy path, adversarial destination, wrong mint,
insufficient amount, failed tx, inner instructions, empty transfers.

## `real-mainnet-usdc-tx.json`

**Provenance:** real finalized mainnet Solana transaction, fetched by
`scripts/tv009-fetch.ts` and saved verbatim. Committed to the repo so
`tests/tv009.test.ts` runs with zero network I/O.

**Properties of the captured transaction:**
- Exactly one SPL transfer in the entire transaction
- That transfer is USDC (`EPjFWdd5...`)
- `meta.err === null` (successful on-chain)
- Finalized at `commitment: 'finalized'`
- Destination owner resolvable from `postTokenBalances`

**Regenerating:** if the fixture ever needs to be refreshed:

```bash
pnpm tv009:fetch
```

The script scans up to 1000 recent USDC mint signatures looking for one
that matches the properties above. Public mainnet RPC works; a paid
endpoint (`TV009_RPC_URL`) is faster and less rate-limited. The specific
signature the test was written against may differ if regenerated — the
tests derive all expected values from the fixture itself, so regeneration
does not break them.

Do not hand-edit this file. Its exact shape is the contract that
`transformParsedTransaction` was validated against.