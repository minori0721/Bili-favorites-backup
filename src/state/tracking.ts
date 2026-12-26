export function trackValue<T extends object>(value: T, mark: () => void, cache = new WeakMap<object, object>()): T {
  if (!value || typeof value !== "object") return value;
  const cached = cache.get(value);
  if (cached) return cached as T;
  const proxy = new Proxy(value, {
    get: (target, property, receiver) => {
      const child = Reflect.get(target, property, receiver);
      return child && typeof child === "object" ? trackValue(child, mark, cache) : child;
    },
    set: (target, property, next, receiver) => {
      const changed = Reflect.get(target, property, receiver) !== next;
      const result = Reflect.set(target, property, next, receiver);
      if (changed) mark();
      return result;
    },
    deleteProperty: (target, property) => {
      const existed = Reflect.has(target, property);
      const result = Reflect.deleteProperty(target, property);
      if (existed) mark();
      return result;
    },
  });
  cache.set(value, proxy);
  return proxy as T;
}

export function trackRecordMap<T extends object>(
  input: Record<string, T>,
  markKey: (key: string) => void
): Record<string, T> {
  const values = new Map<string, T>();
  for (const [key, value] of Object.entries(input || {})) {
    values.set(key, trackValue(value, () => markKey(key)));
  }
  return new Proxy(input || {}, {
    get: (target, property, receiver) => {
      if (typeof property === "string" && values.has(property)) return values.get(property);
      return Reflect.get(target, property, receiver);
    },
    set: (target, property, next, receiver) => {
      if (typeof property === "string" && next && typeof next === "object") {
        const tracked = trackValue(next, () => markKey(property));
        values.set(property, tracked);
        Reflect.set(target, property, tracked, receiver);
        markKey(property);
        return true;
      }
      const result = Reflect.set(target, property, next, receiver);
      if (typeof property === "string") markKey(property);
      return result;
    },
    deleteProperty: (target, property) => {
      if (typeof property === "string") {
        values.delete(property);
        markKey(property);
      }
      return Reflect.deleteProperty(target, property);
    },
    ownKeys: (target) => Reflect.ownKeys(target),
    getOwnPropertyDescriptor: (target, property) => Reflect.getOwnPropertyDescriptor(target, property),
  });
}

export function trackLazyRecordMap<T extends object>(
  kind: "videos" | "relations",
  cache: Map<string, T>,
  deletes: Set<string>,
  listKeys: () => string[],
  load: (key: string) => T | undefined,
  markKey: (key: string) => void,
  dirtyKeys: () => ReadonlySet<string>,
  onFullEnumeration?: (kind: "videos" | "relations") => void
): Record<string, T> {
  const trim = () => {
    // Dirty entries stay pinned until commit. Deletions are dirty but not cached.
    const dirty = dirtyKeys();
    const pinned = dirty.size - deletes.size;
    let remaining = cache.size;
    while (cache.size > Math.max(256, pinned) && remaining-- > 0) {
      const oldest = cache.keys().next().value as string | undefined;
      if (!oldest) return;
      if (dirty.has(oldest)) {
        const value = cache.get(oldest)!;
        cache.delete(oldest);
        cache.set(oldest, value);
        continue;
      }
      cache.delete(oldest);
    }
  };
  const tracked = (key: string, value: T) => {
    let proxy: T;
    proxy = trackValue(value, () => {
      deletes.delete(key);
      cache.set(key, proxy);
      markKey(key);
    });
    return proxy;
  };
  return new Proxy({} as Record<string, T>, {
    get: (_target, property) => {
      if (typeof property !== "string" || property === "__proto__") return undefined;
      if (deletes.has(property)) return undefined;
      const cached = cache.get(property);
      if (cached) {
        cache.delete(property);
        cache.set(property, cached);
        return cached;
      }
      const value = load(property);
      if (!value) return undefined;
      const valueProxy = tracked(property, value);
      cache.set(property, valueProxy);
      trim();
      return valueProxy;
    },
    set: (_target, property, value) => {
      if (typeof property !== "string" || !value || typeof value !== "object") return false;
      deletes.delete(property);
      cache.set(property, tracked(property, value));
      markKey(property);
      trim();
      return true;
    },
    deleteProperty: (_target, property) => {
      if (typeof property !== "string") return false;
      cache.delete(property);
      deletes.add(property);
      markKey(property);
      return true;
    },
    ownKeys: () => {
      onFullEnumeration?.(kind);
      return [...new Set([...listKeys().filter((key) => !deletes.has(key)), ...cache.keys()])];
    },
    getOwnPropertyDescriptor: (_target, property) => {
      if (typeof property !== "string" || deletes.has(property)) return undefined;
      return { enumerable: true, configurable: true };
    },
  });
}
