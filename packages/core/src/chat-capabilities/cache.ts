/**
 * What a session offers, kept for a few minutes per (working directory, user, provider).
 * Reading it costs a CLI start and an MCP connect for every server, so a probe is shared
 * by everyone who asks while it runs, and a live turn's own report replaces the entry.
 */
export interface Cached<T> {
  value: T;
  /** Epoch milliseconds when the session reported it. */
  checkedAt: number;
}

export function capabilityKey(target: {
  cwd: string;
  userId: string | undefined;
  provider: string;
}): string {
  return JSON.stringify([target.provider, target.userId ?? null, target.cwd]);
}

/** How long a failed read is answered from memory: a broken MCP server fails fast. */
export const FAILURE_TTL_MS = 30_000;
/** A `refresh` asks the session again at most this often per key. */
export const REFRESH_INTERVAL_MS = 30_000;

export interface CapabilityCacheLimits {
  /** Sessions probed at once; each is a CLI process plus every MCP server. */
  maxConcurrent?: number;
  /** Entries kept; the oldest goes first. */
  maxEntries?: number;
}

export class CapabilityCache<T> {
  private readonly entries = new Map<string, Cached<T>>();
  private readonly loading = new Map<string, Promise<Cached<T>>>();
  private readonly failures = new Map<string, { error: unknown; at: number }>();
  private readonly refreshedAt = new Map<string, number>();
  private readonly waiting: (() => void)[] = [];
  private active = 0;
  private readonly maxConcurrent: number;
  private readonly maxEntries: number;

  constructor(
    private readonly ttlMs: number,
    private readonly now: () => number = Date.now,
    limits: CapabilityCacheLimits = {}
  ) {
    this.maxConcurrent = limits.maxConcurrent ?? 2;
    this.maxEntries = limits.maxEntries ?? 500;
  }

  /**
   * The entry for `key`, loaded when absent, stale or `refresh`; one load per key at a time,
   * at most `maxConcurrent` loads at all. A refresh is honoured once per REFRESH_INTERVAL_MS
   * per key; a failed load is remembered for FAILURE_TTL_MS and answered with the same error.
   */
  get(key: string, load: () => Promise<T>, refresh = false): Promise<Cached<T>> {
    this.prune();
    const inFlight = this.loading.get(key);
    if (inFlight !== undefined) return inFlight;
    const entry = this.entries.get(key);
    const honoured = refresh && this.mayRefresh(key);
    if (!honoured && entry !== undefined && this.now() - entry.checkedAt <= this.ttlMs) {
      return Promise.resolve(entry);
    }
    const failed = this.failures.get(key);
    if (!honoured && failed !== undefined && this.now() - failed.at < FAILURE_TTL_MS) {
      return Promise.reject(failed.error);
    }
    if (honoured) this.refreshedAt.set(key, this.now());
    const started = this.slot()
      .then(load)
      .then(value => {
        const fresh = { value, checkedAt: this.now() };
        this.store(key, fresh);
        this.failures.delete(key);
        return fresh;
      })
      .catch((error: unknown) => {
        this.failures.set(key, { error, at: this.now() });
        throw error;
      })
      .finally(() => {
        this.loading.delete(key);
        this.release();
      });
    this.loading.set(key, started);
    return started;
  }

  put(key: string, value: T): void {
    this.prune();
    this.store(key, { value, checkedAt: this.now() });
    this.failures.delete(key);
  }

  size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
    this.loading.clear();
    this.failures.clear();
    this.refreshedAt.clear();
    // Forget the slots too: a probe still running when the cache is cleared releases nothing.
    this.active = 0;
    this.waiting.length = 0;
  }

  private mayRefresh(key: string): boolean {
    const last = this.refreshedAt.get(key);
    return last === undefined || this.now() - last >= REFRESH_INTERVAL_MS;
  }

  /** Resolves when a probe may start; the caller releases it when the probe settles. */
  private slot(): Promise<void> {
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      return Promise.resolve();
    }
    return new Promise(resolve => {
      this.waiting.push(() => {
        this.active += 1;
        resolve();
      });
    });
  }

  private release(): void {
    this.active = Math.max(0, this.active - 1);
    this.waiting.shift()?.();
  }

  private store(key: string, entry: Cached<T>): void {
    this.entries.delete(key);
    this.entries.set(key, entry);
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  private prune(): void {
    const now = this.now();
    for (const [key, entry] of this.entries) {
      if (now - entry.checkedAt > this.ttlMs) this.entries.delete(key);
    }
    for (const [key, failure] of this.failures) {
      if (now - failure.at >= FAILURE_TTL_MS) this.failures.delete(key);
    }
    for (const [key, at] of this.refreshedAt) {
      if (now - at >= REFRESH_INTERVAL_MS) this.refreshedAt.delete(key);
    }
  }
}
