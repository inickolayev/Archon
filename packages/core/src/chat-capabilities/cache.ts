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

export class CapabilityCache<T> {
  private readonly entries = new Map<string, Cached<T>>();
  private readonly loading = new Map<string, Promise<Cached<T>>>();

  constructor(
    private readonly ttlMs: number,
    private readonly now: () => number = Date.now
  ) {}

  /** The entry for `key`, loaded when absent, stale or `refresh`; one load per key at a time. */
  get(key: string, load: () => Promise<T>, refresh = false): Promise<Cached<T>> {
    const inFlight = this.loading.get(key);
    if (inFlight !== undefined) return inFlight;
    const entry = this.entries.get(key);
    if (!refresh && entry !== undefined && this.now() - entry.checkedAt <= this.ttlMs) {
      return Promise.resolve(entry);
    }
    const started = load()
      .then(value => {
        const fresh = { value, checkedAt: this.now() };
        this.entries.set(key, fresh);
        return fresh;
      })
      .finally(() => {
        this.loading.delete(key);
      });
    this.loading.set(key, started);
    return started;
  }

  put(key: string, value: T): void {
    this.entries.set(key, { value, checkedAt: this.now() });
  }

  clear(): void {
    this.entries.clear();
    this.loading.clear();
  }
}
