export class BoundedCache<K, V> {
  private readonly entries = new Map<K, V>();

  constructor(private readonly maxEntries: number) {}

  get(key: K): V | undefined {
    const value = this.entries.get(key);
    if (value !== undefined) this.markAsMostRecentlyUsed(key, value);
    return value;
  }

  set(key: K, value: V): void {
    this.markAsMostRecentlyUsed(key, value);
    if (this.entries.size > this.maxEntries) this.evictLeastRecentlyUsed();
  }

  get size(): number {
    return this.entries.size;
  }

  private markAsMostRecentlyUsed(key: K, value: V): void {
    this.entries.delete(key);
    this.entries.set(key, value);
  }

  private evictLeastRecentlyUsed(): void {
    const oldestKey = this.entries.keys().next().value as K;
    this.entries.delete(oldestKey);
  }
}
