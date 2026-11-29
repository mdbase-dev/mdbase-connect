import { t } from "@lingui/core/macro";
import { i18n } from "@mdbase-dev/ui/i18n";
export interface StoredAuthorizationReview {
  collectionId?: string;
  collectionConfirmed?: boolean;
  operations?: string[];
  fileActions?: string[];
  peoplePermissions?: string[];
  reviewing?: boolean;
}

// A single compatible collection is not an ambiguous choice: open on the review,
// which names the collection before anything can be allowed. Several collections
// always require an explicit choice.
export function initialAuthorizationSelection(
  compatibleCollectionIds: readonly string[],
  savedReview: StoredAuthorizationReview | null
): { collectionId: string; reviewing: boolean } {
  if (savedReview?.collectionConfirmed === true
    && savedReview.collectionId
    && compatibleCollectionIds.includes(savedReview.collectionId)) {
    return {
      collectionId: savedReview.collectionId,
      reviewing: savedReview.reviewing === true
    };
  }
  if (compatibleCollectionIds.length === 1) {
    return { collectionId: compatibleCollectionIds[0], reviewing: true };
  }
  return { collectionId: "", reviewing: false };
}

interface CollectionLocationChoice {
  id: string;
  display_name: string;
  connector_name: string;
}

function disambiguatedCollectionLocations(
  collections: CollectionLocationChoice[]
): Map<string, string> {
  const groups = new Map<string, CollectionLocationChoice[]>();
  for (const collection of collections) {
    const key = `${collection.display_name}\u0000${collection.connector_name}`.normalize("NFKC").toLocaleLowerCase();
    const group = groups.get(key);
    if (group) group.push(collection);
    else groups.set(key, [collection]);
  }

  const labels = new Map<string, string>();
  for (const group of groups.values()) {
    if (group.length === 1) {
      const [collection] = group;
      labels.set(collection.id, collection.connector_name);
      continue;
    }

    const ownersByLength = new Map<number, Map<string, string | null>>();
    for (const collection of group) {
      labels.set(collection.id, t(i18n)`${collection.connector_name} · ID …${uniqueIdSuffix(collection.id, group, ownersByLength)}`);
    }
  }
  return labels;
}

function uniqueIdSuffix(id: string, group: CollectionLocationChoice[], ownersByLength: Map<number, Map<string, string | null>>): string {
  for (let length = 8; length < id.length; length++) {
    let owners = ownersByLength.get(length);
    if (!owners) {
      owners = new Map();
      for (const candidate of group) {
        const suffix = candidate.id.slice(-length);
        const owner = owners.get(suffix);
        if (owner === undefined) owners.set(suffix, candidate.id);
        else if (owner !== candidate.id) owners.set(suffix, null);
      }
      ownersByLength.set(length, owners);
    }
    const suffix = id.slice(-length);
    if (owners.get(suffix) === id) return suffix;
  }
  return id;
}

function storageKey(requestId: string): string {
  return `mdbase:authorization-review:${requestId}`;
}

export function storedAuthorizationReview(requestId: string): StoredAuthorizationReview | null {
  try {
    const stored = sessionStorage.getItem(storageKey(requestId));
    if (!stored) return null;
    const value = JSON.parse(stored) as StoredAuthorizationReview;
    return value && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

export function saveAuthorizationReview(requestId: string, value: StoredAuthorizationReview): void {
  try {
    sessionStorage.setItem(storageKey(requestId), JSON.stringify(value));
  } catch {
    // Authorization still works when browser storage is unavailable.
  }
}

function clearAuthorizationReview(requestId: string): void {
  try {
    sessionStorage.removeItem(storageKey(requestId));
  } catch {
    // Nothing else is required when browser storage is unavailable.
  }
}

export { clearAuthorizationReview, disambiguatedCollectionLocations };
