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
