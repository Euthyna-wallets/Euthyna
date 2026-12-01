/**
 * Node 25 and later define a global `localStorage` of their own, empty unless Node is started
 * with `--localstorage-file`; it then shadows the browser's that a jsdom test expects. Each test
 * file gets the jsdom window's storage when there is one, else a storage in memory.
 */
class MemoryStorage implements Storage {
  private readonly items = new Map<string, string>();
  get length() {
    return this.items.size;
  }
  clear() {
    this.items.clear();
  }
  getItem(key: string) {
    return this.items.get(key) ?? null;
  }
  key(index: number) {
    return [...this.items.keys()][index] ?? null;
  }
  removeItem(key: string) {
    this.items.delete(key);
  }
  setItem(key: string, value: string) {
    this.items.set(key, String(value));
  }
}

for (const name of ["localStorage", "sessionStorage"] as const) {
  let usable = false;
  try {
    usable = typeof globalThis[name]?.getItem === "function";
  } catch {
    usable = false;
  }
  if (!usable) {
    const fromJsdom = (globalThis as { jsdom?: { window: Window } }).jsdom?.window[name];
    Object.defineProperty(globalThis, name, { configurable: true, value: fromJsdom ?? new MemoryStorage() });
  }
}
