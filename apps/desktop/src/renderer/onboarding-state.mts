export const POST_PAIRING_KEY = "mdbase:post-pairing";

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export function markPairingCompleted(storage: StorageLike): void {
  storage.setItem(POST_PAIRING_KEY, "completed");
}

export function consumePairingCompleted(storage: StorageLike): boolean {
  if (storage.getItem(POST_PAIRING_KEY) !== "completed") return false;
  storage.removeItem(POST_PAIRING_KEY);
  return true;
}
