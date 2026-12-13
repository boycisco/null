import { afterEach, describe, expect, it } from 'vitest';
import { WorkerSingletonLock } from '../src/workers/singleton-lock.js';

describe('AUD-008: worker singleton advisory lock', () => {
  let lock1: WorkerSingletonLock | null = null;
  let lock2: WorkerSingletonLock | null = null;

  afterEach(async () => {
    if (lock1) {
      await lock1.release().catch(() => {});
      lock1 = null;
    }
    if (lock2) {
      await lock2.release().catch(() => {});
      lock2 = null;
    }
  });

  it('first acquirer wins; second is rejected while held', async () => {
    lock1 = new WorkerSingletonLock();
    lock2 = new WorkerSingletonLock();

    expect(await lock1.acquire()).toBe(true);
    expect(await lock2.acquire()).toBe(false);
  });

  it('release allows a new holder', async () => {
    lock1 = new WorkerSingletonLock();
    expect(await lock1.acquire()).toBe(true);
    await lock1.release();

    lock2 = new WorkerSingletonLock();
    expect(await lock2.acquire()).toBe(true);
  });

  it('release is idempotent', async () => {
    lock1 = new WorkerSingletonLock();
    expect(await lock1.acquire()).toBe(true);
    await lock1.release();
    await lock1.release(); // must not throw
    // Still usable afterward
    lock2 = new WorkerSingletonLock();
    expect(await lock2.acquire()).toBe(true);
  });

  it('re-acquire on the same instance is a no-op once held', async () => {
    lock1 = new WorkerSingletonLock();
    expect(await lock1.acquire()).toBe(true);
    expect(await lock1.acquire()).toBe(true); // already held
  });
});