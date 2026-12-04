interface CacheEntry {
  body: string;
  headers: Record<string, string>;
  status: number;
  expiresAt: number;
  etag: string;
  lastModified: string;
  tag?: string;
}

const MAX_ENTRIES = 1000;
const CLEANUP_INTERVAL = 5 * 60 * 1000;

/** Bounded LRU for completed HTTP responses in a single runtime namespace. */
export class MemoryResponseCache {
  private readonly entries = new Map<string, CacheEntry>();
  private lastCleanup = Date.now();

  get(key: string): CacheEntry | undefined {
    const now = Date.now();
    if (now - this.lastCleanup >= CLEANUP_INTERVAL) {
      this.lastCleanup = now;
      const expireBefore = Date.now();
      for (const [key, entry] of this.entries) {
        if (expireBefore > entry.expiresAt) this.entries.delete(key);
      }
    }

    const entry = this.entries.get(key);
    if (!entry) return undefined;

    if (Date.now() > entry.expiresAt) {
      this.entries.delete(key);
      return undefined;
    }

    // Move to end (most recently used).
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  set(key: string, entry: CacheEntry): void {
    while (this.entries.size >= MAX_ENTRIES) {
      const firstKey = this.entries.keys().next().value;
      if (firstKey) {
        this.entries.delete(firstKey);
      }
    }
    this.entries.set(key, entry);
  }
}

export function createMemoryResponseCacheRegistry(): (
  namespace: object,
) => MemoryResponseCache {
  const cachesByNamespace = new WeakMap<object, MemoryResponseCache>();
  return (namespace) => {
    const existing = cachesByNamespace.get(namespace);
    if (existing) return existing;

    const cache = new MemoryResponseCache();
    cachesByNamespace.set(namespace, cache);
    return cache;
  };
}
