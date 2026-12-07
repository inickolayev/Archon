import { describe, expect, test } from 'bun:test';
import { CapabilityCache, capabilityKey } from './cache';

function counter(): { load: () => Promise<number>; calls: () => number } {
  let calls = 0;
  return {
    load: async () => {
      calls += 1;
      return calls;
    },
    calls: () => calls,
  };
}

describe('CapabilityCache', () => {
  test('a second read within the time to live does not call the provider', async () => {
    let now = 1_000;
    const cache = new CapabilityCache<number>(5 * 60_000, () => now);
    const source = counter();
    const first = await cache.get('k', source.load);
    now += 4 * 60_000;
    const second = await cache.get('k', source.load);
    expect(source.calls()).toBe(1);
    expect(second).toEqual(first);
    expect(second.checkedAt).toBe(1_000);
  });

  test('a read after the time to live calls the provider again', async () => {
    let now = 0;
    const cache = new CapabilityCache<number>(5 * 60_000, () => now);
    const source = counter();
    await cache.get('k', source.load);
    now += 5 * 60_000 + 1;
    const again = await cache.get('k', source.load);
    expect(source.calls()).toBe(2);
    expect(again.value).toBe(2);
  });

  test('refresh calls the provider even when the entry is fresh', async () => {
    const cache = new CapabilityCache<number>(60_000, () => 0);
    const source = counter();
    await cache.get('k', source.load);
    const refreshed = await cache.get('k', source.load, true);
    expect(source.calls()).toBe(2);
    expect(refreshed.value).toBe(2);
  });

  test('concurrent reads share one initialization', async () => {
    const cache = new CapabilityCache<number>(60_000, () => 0);
    const gate = Promise.withResolvers<number>();
    let calls = 0;
    const load = (): Promise<number> => {
      calls += 1;
      return gate.promise;
    };
    const reads = [cache.get('k', load), cache.get('k', load), cache.get('k', load, true)];
    gate.resolve(7);
    const values = await Promise.all(reads);
    expect(calls).toBe(1);
    expect(values.map(v => v.value)).toEqual([7, 7, 7]);
  });

  test('a failed initialization is remembered for 30 s, then asked again', async () => {
    let now = 0;
    const cache = new CapabilityCache<number>(60_000, () => now);
    let calls = 0;
    const failing = (): Promise<number> => {
      calls += 1;
      return Promise.reject(new Error('mcp server did not start'));
    };
    await expect(cache.get('k', failing)).rejects.toThrow('mcp server did not start');
    now = 29_000;
    // A broken MCP server must not cost every `/word` message a new CLI start.
    await expect(cache.get('k', failing)).rejects.toThrow('mcp server did not start');
    expect(calls).toBe(1);
    now = 30_001;
    const source = counter();
    expect((await cache.get('k', source.load)).value).toBe(1);
  });

  test('a refresh is honoured at most once per 30 s per key', async () => {
    let now = 0;
    const cache = new CapabilityCache<number>(5 * 60_000, () => now);
    const source = counter();
    await cache.get('k', source.load);
    await cache.get('k', source.load, true);
    now = 10_000;
    const again = await cache.get('k', source.load, true);
    expect(source.calls()).toBe(2);
    expect(again.value).toBe(2);
    now = 40_001;
    expect((await cache.get('k', source.load, true)).value).toBe(3);
    // Another key has its own allowance.
    expect((await cache.get('other', source.load, true)).value).toBe(4);
  });

  test('at most two sessions are probed at once; the rest wait their turn', async () => {
    const cache = new CapabilityCache<number>(60_000, () => 0);
    const gates = [0, 1, 2].map(() => Promise.withResolvers<number>());
    const started: number[] = [];
    const reads = gates.map((gate, i) =>
      cache.get(`k${String(i)}`, () => {
        started.push(i);
        return gate.promise;
      })
    );
    await Promise.resolve();
    expect(started).toEqual([0, 1]);
    gates[0]?.resolve(10);
    await reads[0];
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(started).toEqual([0, 1, 2]);
    gates[1]?.resolve(11);
    gates[2]?.resolve(12);
    expect((await Promise.all(reads)).map(r => r.value)).toEqual([10, 11, 12]);
  });

  test('expired entries are dropped and the size is bounded', async () => {
    let now = 0;
    const cache = new CapabilityCache<number>(60_000, () => now, { maxEntries: 3 });
    for (const key of ['a', 'b', 'c']) await cache.get(key, counter().load);
    expect(cache.size()).toBe(3);
    now = 1;
    await cache.get('d', counter().load);
    // The oldest goes when the bound is reached.
    expect(cache.size()).toBe(3);
    now = 60_002;
    cache.put('e', 5);
    // Every entry older than the time to live is gone.
    expect(cache.size()).toBe(1);
  });

  test('what a live turn reported replaces the cached entry and its time', async () => {
    let now = 0;
    const cache = new CapabilityCache<number>(60_000, () => now);
    const source = counter();
    await cache.get('k', source.load);
    now = 30_000;
    cache.put('k', 42);
    const read = await cache.get('k', source.load);
    expect(read).toEqual({ value: 42, checkedAt: 30_000 });
    expect(source.calls()).toBe(1);
  });

  test('entries are kept apart by working directory, user and provider', () => {
    const keys = new Set([
      capabilityKey({ cwd: '/a', userId: 'u1', provider: 'claude' }),
      capabilityKey({ cwd: '/b', userId: 'u1', provider: 'claude' }),
      capabilityKey({ cwd: '/a', userId: 'u2', provider: 'claude' }),
      capabilityKey({ cwd: '/a', userId: undefined, provider: 'claude' }),
      capabilityKey({ cwd: '/a', userId: 'u1', provider: 'codex' }),
    ]);
    expect(keys.size).toBe(5);
  });
});
