/** Snapshots are dense arrays, plain objects and primitives from the daemon's JSON protocol. */
function equalJson(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
  if (Array.isArray(left)) {
    return Array.isArray(right) && left.length === right.length &&
      left.every((value, index) => equalJson(value, right[index]));
  }
  if (Array.isArray(right)) return false;
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length &&
    keys.every((key) => Object.hasOwn(b, key) && equalJson(a[key], b[key]));
}

export function retainSnapshot<T>(previous: T, next: T): T {
  return equalJson(previous, next) ? previous : next;
}

export function retainCollections(previous: DaemonCollection[], next: DaemonCollection[]): DaemonCollection[] {
  if (previous === next) return previous;
  let byId: Map<string, DaemonCollection> | undefined;
  let rows: DaemonCollection[] | undefined;
  for (let i = 0; i < next.length; i++) {
    let existing: DaemonCollection | undefined = previous[i];
    if (existing?.id !== next[i].id) {
      byId ??= new Map(previous.map((collection) => [collection.id, collection]));
      existing = byId.get(next[i].id);
    }
    const row = existing ? retainSnapshot(existing, next[i]) : next[i];
    if (!rows && row !== previous[i]) rows = previous.slice(0, i);
    rows?.push(row);
  }
  return rows ?? (previous.length === next.length ? previous : previous.slice(0, next.length));
}
