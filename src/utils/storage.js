/**
 * Safe localStorage wrapper and bounded TTL cache.
 */

export function readStorage(key, fallback = null) {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function writeStorage(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

export function createTtlCache(storageKey, { ttlMs, maxEntries = 250 }) {
  function loadMap() {
    const data = readStorage(storageKey, {});
    return data && typeof data === 'object' ? data : {};
  }

  function saveMap(map) {
    const keys = Object.keys(map);
    if (keys.length > maxEntries) {
      keys
        .sort((a, b) => (map[a]?.ts || 0) - (map[b]?.ts || 0))
        .slice(0, keys.length - maxEntries)
        .forEach((k) => delete map[k]);
    }
    writeStorage(storageKey, map);
  }

  return {
    get(key) {
      const map = loadMap();
      const entry = map[key];
      if (!entry) return undefined;
      if (Date.now() - entry.ts > ttlMs) {
        delete map[key];
        saveMap(map);
        return undefined;
      }
      return entry.val;
    },
    set(key, val) {
      const map = loadMap();
      map[key] = { val, ts: Date.now() };
      saveMap(map);
    },
    clear() {
      try {
        localStorage.removeItem(storageKey);
      } catch {
        // ignore
      }
    },
  };
}
