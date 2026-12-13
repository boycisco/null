import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { config } from '../src/config.js';
import {
  createMerchant,
  getMerchant,
  listMerchants,
  updateMerchant,
} from '../src/merchants/service.js';
import {
  attachSettlementWallet,
  getPrimarySettlementWallet,
  listSettlementWallets,
} from '../src/merchants/settlement.js';
import type { SolanaRpc } from '../src/solana/rpc.js';
import { NoopSolanaRpc } from '../src/solana/rpc-stub.js';

const testSql = postgres(config.DATABASE_URL, { max: 1, onnotice: () => {} });
const stubRpc: SolanaRpc = new NoopSolanaRpc();

const WALLET_A = 'So11111111111111111111111111111111111111112';
const WALLET_B = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

async function cleanState(): Promise<void> {
  await testSql`DELETE FROM merchant_wallets`;
  await testSql`DELETE FROM merchants`;
  await testSql`DELETE FROM users`;
}

async function makeUser(address = WALLET_A): Promise<string> {
  const [u] = await testSql<[{ id: string }]>`INSERT INTO users DEFAULT VALUES RETURNING id`;
  if (!u) throw new Error('failed to create test user');
  await testSql`INSERT INTO user_wallets (user_id, network, address, verified_at, is_primary) VALUES (${u.id}, 'mainnet-beta', ${address}, NOW(), true)`;
  return u.id;
}

/** Test double: reports a caller-configured account-existence result. */
class FakeRpc extends NoopSolanaRpc {
  constructor(private readonly result: boolean | null) {
    super();
  }
  override async getAccountExists(_address: string): Promise<boolean | null> {
    return this.result;
  }
}

function fakeRpc(result: boolean | null): SolanaRpc {
  return new FakeRpc(result);
}

beforeAll(cleanState);
afterEach(cleanState);
afterAll(async () => {
  await testSql.end();
});

describe('merchants.service - create', () => {
  it('creates a merchant with slug derived from name', async () => {
    const userId = await makeUser();
    const m = await createMerchant({ userId, name: 'Acme Corp!' });
    expect(m.name).toBe('Acme Corp!');
    expect(m.slug).toBe('acme-corp');
    expect(m.status).toBe('pending');
  });

  it('uses explicit slug when supplied', async () => {
    const userId = await makeUser();
    const m = await createMerchant({ userId, name: 'Acme Corp', slug: 'my-shop' });
    expect(m.slug).toBe('my-shop');
  });

  it('appends a suffix on slug collision', async () => {
    const userId = await makeUser();
    const a = await createMerchant({ userId, name: 'Acme', slug: 'shared' });
    const b = await createMerchant({ userId, name: 'Acme 2', slug: 'shared' });
    expect(a.slug).toBe('shared');
    expect(b.slug).toMatch(/^shared-[0-9a-f]+$/);
  });

  it('rejects empty name', async () => {
    const userId = await makeUser();
    await expect(createMerchant({ userId, name: '   ' })).rejects.toThrow(/name is required/);
  });
});

describe('merchants.service - read/update', () => {
  it('only returns merchants belonging to the requesting user', async () => {
    const userA = await makeUser();
    const userB = await makeUser(WALLET_B);
    const mA = await createMerchant({ userId: userA, name: 'Shop A' });
    await createMerchant({ userId: userB, name: 'Shop B' });
    await expect(getMerchant({ userId: userB, merchantId: mA.id })).rejects.toThrow(/not found/);
    const list = await listMerchants(userA);
    expect(list).toHaveLength(1);
    expect(list[0]!.id).toBe(mA.id);
  });

  it('updates name and default currency', async () => {
    const userId = await makeUser();
    const m = await createMerchant({ userId, name: 'Old' });
    const updated = await updateMerchant({
      userId,
      merchantId: m.id,
      name: 'New Name',
      defaultCurrency: null,
    });
    expect(updated.name).toBe('New Name');
  });
});

describe('merchants.settlement - attach', () => {
  it('attaches first wallet as primary with verified timestamp', async () => {
    const userId = await makeUser();
    const m = await createMerchant({ userId, name: 'Shop' });
    const r = await attachSettlementWallet({
      userId,
      merchantId: m.id,
      address: WALLET_A,
      network: 'mainnet-beta',
      rpc: stubRpc,
    });
    expect(r.wallet.isPrimary).toBe(true);
    expect(r.wallet.verifiedAt).not.toBeNull();
    expect(r.usdcAtaStatus).toBe('unknown');
    expect(r.usdcAta.length).toBeGreaterThan(0);
  });

  it('reports usdcAtaStatus=exists and no warning when RPC says the ATA exists', async () => {
    const userId = await makeUser();
    const m = await createMerchant({ userId, name: 'Shop' });
    const r = await attachSettlementWallet({
      userId,
      merchantId: m.id,
      address: WALLET_A,
      network: 'mainnet-beta',
      rpc: fakeRpc(true),
    });
    expect(r.usdcAtaStatus).toBe('exists');
    expect(r.warning).toBeUndefined();
  });

  it('reports usdcAtaStatus=missing with a warning when RPC says the ATA is absent', async () => {
    const userId = await makeUser();
    const m = await createMerchant({ userId, name: 'Shop' });
    const r = await attachSettlementWallet({
      userId,
      merchantId: m.id,
      address: WALLET_A,
      network: 'mainnet-beta',
      rpc: fakeRpc(false),
    });
    expect(r.usdcAtaStatus).toBe('missing');
    expect(r.warning).toMatch(/USDC ATA does not exist/);
  });

  it('rejects when the user has not verified this wallet', async () => {
    const owner = await makeUser();
    const outsider = await makeUser(WALLET_B);
    const m = await createMerchant({ userId: owner, name: 'Shop' });
    await expect(
      attachSettlementWallet({
        userId: outsider,
        merchantId: m.id,
        address: WALLET_A,
        network: 'mainnet-beta',
        rpc: stubRpc,
      }),
    ).rejects.toThrow(/not found/);
  });

  it('rejects when user owns the merchant but has no verified wallet at that address', async () => {
    const userId = await makeUser();
    const m = await createMerchant({ userId, name: 'Shop' });
    await expect(
      attachSettlementWallet({
        userId,
        merchantId: m.id,
        address: '11111111111111111111111111111112',
        network: 'mainnet-beta',
        rpc: stubRpc,
      }),
    ).rejects.toThrow(/verified via the identity flow/);
  });

  it('rejects duplicate wallet attachment', async () => {
    const userId = await makeUser();
    const m1 = await createMerchant({ userId, name: 'Shop 1' });
    const m2 = await createMerchant({ userId, name: 'Shop 2' });
    await attachSettlementWallet({
      userId,
      merchantId: m1.id,
      address: WALLET_A,
      network: 'mainnet-beta',
      rpc: stubRpc,
    });
    await expect(
      attachSettlementWallet({
        userId,
        merchantId: m2.id,
        address: WALLET_A,
        network: 'mainnet-beta',
        rpc: stubRpc,
      }),
    ).rejects.toThrow(/already attached/);
  });

  it('rejects invalid wallet address', async () => {
    const userId = await makeUser();
    const m = await createMerchant({ userId, name: 'Shop' });
    await expect(
      attachSettlementWallet({
        userId,
        merchantId: m.id,
        address: 'not-an-address',
        network: 'mainnet-beta',
        rpc: stubRpc,
      }),
    ).rejects.toThrow(/invalid Solana/);
  });
});

describe('merchants.settlement - primary management', () => {
  it('setAsPrimary demotes the previous primary wallet', async () => {
    const userId = await makeUser();
    await testSql`INSERT INTO user_wallets (user_id, network, address, verified_at, is_primary) VALUES (${userId}, 'mainnet-beta', ${WALLET_B}, NOW(), false)`;
    const m = await createMerchant({ userId, name: 'Shop' });

    const first = await attachSettlementWallet({
      userId,
      merchantId: m.id,
      address: WALLET_A,
      network: 'mainnet-beta',
      rpc: stubRpc,
    });
    expect(first.wallet.isPrimary).toBe(true);

    const second = await attachSettlementWallet({
      userId,
      merchantId: m.id,
      address: WALLET_B,
      network: 'mainnet-beta',
      setAsPrimary: true,
      rpc: stubRpc,
    });
    expect(second.wallet.isPrimary).toBe(true);

    const wallets = await listSettlementWallets({ userId, merchantId: m.id });
    const primaries = wallets.filter((w) => w.isPrimary);
    expect(primaries).toHaveLength(1);
    expect(primaries[0]!.address).toBe(WALLET_B);
  });

  it('getPrimarySettlementWallet returns the designated wallet', async () => {
    const userId = await makeUser();
    const m = await createMerchant({ userId, name: 'Shop' });
    await attachSettlementWallet({
      userId,
      merchantId: m.id,
      address: WALLET_A,
      network: 'mainnet-beta',
      rpc: stubRpc,
    });
    const primary = await getPrimarySettlementWallet({ merchantId: m.id });
    expect(primary.address).toBe(WALLET_A);
  });

  it('getPrimarySettlementWallet throws when no wallet attached', async () => {
    const userId = await makeUser();
    const m = await createMerchant({ userId, name: 'Shop' });
    await expect(getPrimarySettlementWallet({ merchantId: m.id })).rejects.toThrow(/no primary/);
  });
});