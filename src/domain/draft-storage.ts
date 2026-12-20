import type { CompiledBrief } from "./verifier";

export const STORAGE_DRAFTS_KEY = "briefready:drafts:v1";
export const STORAGE_DRAFT_ITEM_PREFIX = "briefready:draft:v2:";
const STORAGE_DRAFT_DEL_PREFIX = "briefready:draft:del:v2:";
const STORAGE_DRAFTS_CLEAR_PREFIX = "briefready:drafts:clear:v2:";
const MAX_SAVED_DRAFTS = 8;

export interface DraftSaveContext {
  seenClearIds: string[];
  seenDeleteIds: string[];
}

export interface SavedDraft {
  id: string;
  title: string;
  updatedAt: string;
  updatedAtMs: number;
  rawText: string;
  brief: CompiledBrief;
  selectedQuestionIds?: string[];
  seenClearIds?: string[];
  seenDeleteIds?: string[];
}

let inTabQueue: Promise<unknown> = Promise.resolve();
let lastMonotonicMs = 0;

function nextMonotonicNow(): number {
  const now = Date.now();
  lastMonotonicMs = now > lastMonotonicMs ? now : lastMonotonicMs + 1;
  return lastMonotonicMs;
}

function makeUniqueToken(): string {
  const now = nextMonotonicNow();
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${now}-${crypto.randomUUID()}`;
  }
  return `${now}-${Math.random().toString(36).slice(2, 10)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Deterministic non-PII 64-bit dual-FNV-1a key hash for a draft's rawText so
 * each distinct draft is grouped under an independent key namespace.
 */
export function draftHashForText(rawText: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < rawText.length; i += 1) {
    const code = rawText.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= code + ((i + 1) & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}-${rawText.length}`;
}

export function isDraftStorageKey(key: string | null): boolean {
  if (key === null) return true;
  return (
    key === STORAGE_DRAFTS_KEY ||
    key.startsWith(STORAGE_DRAFT_ITEM_PREFIX) ||
    key.startsWith(STORAGE_DRAFT_DEL_PREFIX) ||
    key.startsWith(STORAGE_DRAFTS_CLEAR_PREFIX)
  );
}

function resolveStorage(storageOverride?: Storage): Storage | undefined {
  if (storageOverride) return storageOverride;
  if (typeof localStorage !== "undefined") return localStorage;
  return undefined;
}

function listStorageKeysWithPrefix(storage: Storage, prefix: string): string[] {
  const keys: string[] = [];
  for (let i = 0; i < storage.length; i += 1) {
    const key = storage.key(i);
    if (key && key.startsWith(prefix)) {
      keys.push(key);
    }
  }
  return keys;
}

function listActiveClearIds(storage: Storage): string[] {
  return listStorageKeysWithPrefix(storage, STORAGE_DRAFTS_CLEAR_PREFIX).map(
    (key) => key.slice(STORAGE_DRAFTS_CLEAR_PREFIX.length)
  );
}

function listActiveDeleteIdsForHash(
  storage: Storage,
  draftHash: string
): string[] {
  const prefix = `${STORAGE_DRAFT_DEL_PREFIX}${draftHash}:`;
  return listStorageKeysWithPrefix(storage, prefix).map((key) =>
    key.slice(prefix.length)
  );
}

function isSavedDraftRecord(value: unknown): value is SavedDraft {
  if (!value || typeof value !== "object") return false;
  const rec = value as Record<string, unknown>;
  return (
    typeof rec.id === "string" &&
    typeof rec.title === "string" &&
    typeof rec.rawText === "string" &&
    typeof rec.updatedAt === "string" &&
    Boolean(rec.brief && typeof rec.brief === "object")
  );
}

function compareDraftRecency(a: SavedDraft, b: SavedDraft): number {
  const diff = (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0);
  if (diff !== 0) return diff;
  return b.id.localeCompare(a.id);
}

function isEntryValidAgainstFrontiers(
  entry: SavedDraft,
  activeClearIds: string[],
  activeDeleteIds: string[]
): boolean {
  if (activeClearIds.length > 0) {
    const seenClears = new Set(
      Array.isArray(entry.seenClearIds) ? entry.seenClearIds : []
    );
    for (const clearId of activeClearIds) {
      if (!seenClears.has(clearId)) {
        return false;
      }
    }
  }

  if (activeDeleteIds.length > 0) {
    const seenDeletes = new Set(
      Array.isArray(entry.seenDeleteIds) ? entry.seenDeleteIds : []
    );
    for (const delId of activeDeleteIds) {
      if (!seenDeletes.has(delId)) {
        return false;
      }
    }
  }

  return true;
}

export function captureDraftContext(
  rawText: string,
  storageOverride?: Storage
): DraftSaveContext {
  const storage = resolveStorage(storageOverride);
  if (!storage) {
    return { seenClearIds: [], seenDeleteIds: [] };
  }
  const hash = draftHashForText(rawText);
  return {
    seenClearIds: listActiveClearIds(storage),
    seenDeleteIds: listActiveDeleteIdsForHash(storage, hash),
  };
}

/**
 * Coordinates every draft storage operation. Serializes in-tab calls via a
 * promise queue and uses Web Locks API when available. Even if Web Locks is
 * unavailable or rejects, all mutations remain causally safe across tabs
 * because every save, delete, and clear writes its own unique key and
 * readDraftsSnapshot enforces the active clear and deletion frontiers.
 */
export function runWithDraftStorageLock<T>(
  fn: () => T | Promise<T>,
  storageOverride?: Storage
): Promise<T> {
  const execute = async (): Promise<T> => {
    if (
      !storageOverride &&
      typeof navigator !== "undefined" &&
      "locks" in navigator &&
      typeof navigator.locks?.request === "function"
    ) {
      let callbackEntered = false;
      try {
        return await navigator.locks.request(STORAGE_DRAFTS_KEY, async () => {
          callbackEntered = true;
          return await fn();
        });
      } catch (err) {
        if (callbackEntered) {
          throw err;
        }
        return await fn();
      }
    }

    return await fn();
  };

  const next = inTabQueue.then(execute, execute);
  inTabQueue = next.catch(() => undefined);
  return next;
}

interface IndexedDraftCandidate {
  draft: SavedDraft;
  source: "v2" | "legacy";
  key?: string;
}

function collectValidDraftCandidates(storage: Storage): {
  activeClearIds: string[];
  candidatesByText: Map<string, IndexedDraftCandidate>;
  allV2Keys: string[];
} {
  const activeClearIds = listActiveClearIds(storage);
  const deleteIdsCache = new Map<string, string[]>();
  const getDeleteIds = (hash: string): string[] => {
    let cached = deleteIdsCache.get(hash);
    if (!cached) {
      cached = listActiveDeleteIdsForHash(storage, hash);
      deleteIdsCache.set(hash, cached);
    }
    return cached;
  };

  const candidatesByText = new Map<string, IndexedDraftCandidate>();

  // 1. Only import legacy v1 drafts when NO v2 clear marker exists, so an
  //    older tab writing legacy storage can never resurrect cleared drafts.
  if (activeClearIds.length === 0) {
    try {
      const legacyRaw = storage.getItem(STORAGE_DRAFTS_KEY);
      if (legacyRaw) {
        const parsed = JSON.parse(legacyRaw);
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (!isSavedDraftRecord(item)) continue;
            const hash = draftHashForText(item.rawText);
            if (getDeleteIds(hash).length > 0) continue;
            const existing = candidatesByText.get(item.rawText);
            if (!existing || compareDraftRecency(item, existing.draft) < 0) {
              candidatesByText.set(item.rawText, {
                draft: item,
                source: "legacy",
              });
            }
          }
        }
      }
    } catch {
      // Ignore malformed legacy payload
    }
  }

  // 2. Read independent v2 per-revision keys and filter strictly by active
  //    clear and deletion frontiers.
  const allV2Keys = listStorageKeysWithPrefix(storage, STORAGE_DRAFT_ITEM_PREFIX);
  for (const key of allV2Keys) {
    try {
      const raw = storage.getItem(key);
      if (!raw) continue;
      const parsed = JSON.parse(raw);
      if (!isSavedDraftRecord(parsed)) continue;
      const hash = draftHashForText(parsed.rawText);
      if (!isEntryValidAgainstFrontiers(parsed, activeClearIds, getDeleteIds(hash))) {
        continue;
      }
      const existing = candidatesByText.get(parsed.rawText);
      if (
        !existing ||
        existing.source === "legacy" ||
        compareDraftRecency(parsed, existing.draft) < 0
      ) {
        candidatesByText.set(parsed.rawText, {
          draft: parsed,
          source: "v2",
          key,
        });
      }
    } catch {
      // Ignore individual corrupted entry
    }
  }

  return { activeClearIds, candidatesByText, allV2Keys };
}

export function readDraftsSnapshot(storageOverride?: Storage): SavedDraft[] {
  const storage = resolveStorage(storageOverride);
  if (!storage) return [];

  try {
    const { candidatesByText } = collectValidDraftCandidates(storage);
    return Array.from(candidatesByText.values())
      .map((c) => c.draft)
      .sort(compareDraftRecency)
      .slice(0, MAX_SAVED_DRAFTS);
  } catch {
    return [];
  }
}

export function createSavedDraftEntry(
  text: string,
  brief: CompiledBrief,
  selectedIds?: Set<string>,
  storageOverride?: Storage,
  contextOverride?: DraftSaveContext
): SavedDraft {
  const now = nextMonotonicNow();
  const context = contextOverride ?? captureDraftContext(text, storageOverride);
  return {
    id: makeUniqueToken(),
    title: brief.projectTitle,
    updatedAt: new Date(now).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
    }),
    updatedAtMs: now,
    rawText: text,
    brief,
    selectedQuestionIds: selectedIds ? Array.from(selectedIds) : undefined,
    seenClearIds: [...context.seenClearIds],
    seenDeleteIds: [...context.seenDeleteIds],
  };
}

/**
 * Removes matching records from legacy single-key storage. Never removes the
 * legacy key if writing the filtered array fails, preserving unrelated drafts.
 */
function pruneLegacyDraftByPredicate(
  storage: Storage,
  shouldRemove: (draft: SavedDraft) => boolean
): void {
  const legacyRaw = storage.getItem(STORAGE_DRAFTS_KEY);
  if (!legacyRaw) return;

  let parsed: unknown;
  try {
    parsed = JSON.parse(legacyRaw);
  } catch {
    storage.removeItem(STORAGE_DRAFTS_KEY);
    return;
  }

  if (!Array.isArray(parsed)) {
    storage.removeItem(STORAGE_DRAFTS_KEY);
    return;
  }

  const remaining = parsed.filter(
    (item) => isSavedDraftRecord(item) && !shouldRemove(item)
  );
  if (remaining.length === 0) {
    storage.removeItem(STORAGE_DRAFTS_KEY);
  } else if (remaining.length !== parsed.length) {
    storage.setItem(STORAGE_DRAFTS_KEY, JSON.stringify(remaining));
  }
}

export function saveDraftCoordinated(
  entry: SavedDraft,
  storageOverride?: Storage
): Promise<SavedDraft[]> {
  return runWithDraftStorageLock(() => {
    const storage = resolveStorage(storageOverride);
    if (!storage) {
      throw new Error("Browser storage is unavailable.");
    }

    const hash = draftHashForText(entry.rawText);
    const activeClearIds = listActiveClearIds(storage);
    const activeDeleteIds = listActiveDeleteIdsForHash(storage, hash);

    // Reject stale saves captured before a clear or deletion of this draft
    if (!isEntryValidAgainstFrontiers(entry, activeClearIds, activeDeleteIds)) {
      return readDraftsSnapshot(storage);
    }

    // Write to a unique per-revision key so concurrent saves (even for the
    // same rawText) never overwrite each other's contents.
    const revisionKey = `${STORAGE_DRAFT_ITEM_PREFIX}${hash}:${entry.id}`;
    storage.setItem(
      revisionKey,
      JSON.stringify({
        ...entry,
        seenClearIds: Array.isArray(entry.seenClearIds)
          ? entry.seenClearIds
          : [],
        seenDeleteIds: Array.isArray(entry.seenDeleteIds)
          ? entry.seenDeleteIds
          : [],
      })
    );

    // Re-check frontiers right after writing to immediately clean up if a
    // concurrent clear or delete landed mid-save without Web Locks.
    const postWriteClearIds = listActiveClearIds(storage);
    const postWriteDeleteIds = listActiveDeleteIdsForHash(storage, hash);
    if (
      !isEntryValidAgainstFrontiers(entry, postWriteClearIds, postWriteDeleteIds)
    ) {
      try {
        storage.removeItem(revisionKey);
      } catch {
        // Frontier filter in readDraftsSnapshot still guarantees invisibility
      }
      return readDraftsSnapshot(storage);
    }

    // Enforce the combined MAX_SAVED_DRAFTS limit across BOTH v2 and legacy
    // records, cleaning up superseded revisions and excess entries (including
    // revisionKey if it ranks beyond the 8 newest drafts).
    const { candidatesByText, allV2Keys } = collectValidDraftCandidates(storage);
    const topCandidates = Array.from(candidatesByText.values())
      .sort((a, b) => compareDraftRecency(a.draft, b.draft))
      .slice(0, MAX_SAVED_DRAFTS);

    const keptV2Keys = new Set<string>();
    const keptLegacyTexts = new Set<string>();
    for (const candidate of topCandidates) {
      if (candidate.source === "v2" && candidate.key) {
        keptV2Keys.add(candidate.key);
      } else if (candidate.source === "legacy") {
        keptLegacyTexts.add(candidate.draft.rawText);
      }
    }

    for (const key of allV2Keys) {
      if (!keptV2Keys.has(key)) {
        try {
          storage.removeItem(key);
        } catch {
          // Best-effort cleanup of superseded or excess revisions
        }
      }
    }

    try {
      pruneLegacyDraftByPredicate(
        storage,
        (d) => !keptLegacyTexts.has(d.rawText)
      );
    } catch {
      // Never destroy unrelated legacy drafts if filtered write fails
    }

    return topCandidates.map((c) => c.draft);
  }, storageOverride);
}

export function deleteDraftCoordinated(
  draftId: string,
  storageOverride?: Storage,
  draftRawText?: string
): Promise<SavedDraft[]> {
  return runWithDraftStorageLock(() => {
    const storage = resolveStorage(storageOverride);
    if (!storage) {
      throw new Error("Browser storage is unavailable.");
    }

    const targetHashes = new Set<string>();
    const targetTexts = new Set<string>();
    if (typeof draftRawText === "string" && draftRawText.length > 0) {
      targetTexts.add(draftRawText);
      targetHashes.add(draftHashForText(draftRawText));
    }

    const v2Keys = listStorageKeysWithPrefix(storage, STORAGE_DRAFT_ITEM_PREFIX);
    for (const key of v2Keys) {
      try {
        const raw = storage.getItem(key);
        if (!raw) continue;
        const parsed = JSON.parse(raw);
        if (
          isSavedDraftRecord(parsed) &&
          (parsed.id === draftId || targetTexts.has(parsed.rawText))
        ) {
          targetTexts.add(parsed.rawText);
          targetHashes.add(draftHashForText(parsed.rawText));
        }
      } catch {
        // Ignore corrupted entry
      }
    }

    // Check legacy storage for matching IDs so their hashes get tombstoned too
    try {
      const legacyRaw = storage.getItem(STORAGE_DRAFTS_KEY);
      if (legacyRaw) {
        const parsed = JSON.parse(legacyRaw);
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (
              isSavedDraftRecord(item) &&
              (item.id === draftId || targetTexts.has(item.rawText))
            ) {
              targetTexts.add(item.rawText);
              targetHashes.add(draftHashForText(item.rawText));
            }
          }
        }
      }
    } catch {
      // Ignore malformed legacy payload
    }

    // 1. Write and verify unique deletion markers BEFORE removing draft keys
    const priorDeleteKeysToPrune: string[] = [];
    const newDeleteIdsByHash = new Map<string, string>();
    for (const hash of targetHashes) {
      const delPrefix = `${STORAGE_DRAFT_DEL_PREFIX}${hash}:`;
      priorDeleteKeysToPrune.push(...listStorageKeysWithPrefix(storage, delPrefix));
      const delId = makeUniqueToken();
      const newDelKey = `${delPrefix}${delId}`;
      storage.setItem(newDelKey, "1");
      if (storage.getItem(newDelKey) !== "1") {
        throw new Error("Failed to persist draft deletion marker.");
      }
      newDeleteIdsByHash.set(hash, delId);
    }

    // 2. Remove ALL pre-delete v2 revision keys for matching rawText (even if
    //    another tab updated the same rawText with a new id) or matching draftId
    for (const key of listStorageKeysWithPrefix(storage, STORAGE_DRAFT_ITEM_PREFIX)) {
      let shouldDelete = false;
      try {
        const raw = storage.getItem(key);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (
            isSavedDraftRecord(parsed) &&
            (parsed.id === draftId || targetTexts.has(parsed.rawText))
          ) {
            const hash = draftHashForText(parsed.rawText);
            const newDelId = newDeleteIdsByHash.get(hash);
            const isPostDelete =
              Boolean(newDelId) &&
              Array.isArray(parsed.seenDeleteIds) &&
              parsed.seenDeleteIds.includes(newDelId as string);
            if (!isPostDelete) {
              shouldDelete = true;
            }
          }
        }
      } catch {
        // Leave unrelated corrupted keys untouched
      }
      if (shouldDelete) {
        storage.removeItem(key);
        if (storage.getItem(key) !== null) {
          throw new Error("Failed to remove deleted draft from browser storage.");
        }
      }
    }

    // 3. Prune matching entries from legacy storage
    pruneLegacyDraftByPredicate(
      storage,
      (d) => d.id === draftId || targetTexts.has(d.rawText)
    );

    // 4. Prune superseded prior deletion markers for these hashes (keeping the
    //    brand-new marker and any concurrent markers intact)
    for (const oldDelKey of priorDeleteKeysToPrune) {
      try {
        storage.removeItem(oldDelKey);
      } catch {
        // Non-fatal marker compaction
      }
    }

    return readDraftsSnapshot(storage);
  }, storageOverride);
}

export function clearDraftsCoordinated(
  options?: {
    extraKeysToRemove?: string[];
  },
  storageOverride?: Storage
): Promise<void> {
  return runWithDraftStorageLock(() => {
    const storage = resolveStorage(storageOverride);
    if (!storage) {
      throw new Error("Browser storage is unavailable.");
    }

    // Capture prior clear markers before writing the new unique marker so
    // concurrent clears never delete each other's new markers.
    const priorClearKeys = listStorageKeysWithPrefix(
      storage,
      STORAGE_DRAFTS_CLEAR_PREFIX
    );

    // 1. Write and verify a unique clear marker BEFORE removing any keys
    const newClearId = makeUniqueToken();
    const newClearKey = `${STORAGE_DRAFTS_CLEAR_PREFIX}${newClearId}`;
    storage.setItem(newClearKey, "1");
    if (storage.getItem(newClearKey) !== "1") {
      throw new Error("Failed to persist draft clear marker.");
    }

    // 2. Remove all pre-clear v2 draft keys, deletion markers, legacy array,
    //    and requested extra keys
    const draftItemKeys = listStorageKeysWithPrefix(
      storage,
      STORAGE_DRAFT_ITEM_PREFIX
    );
    const deletionKeys = listStorageKeysWithPrefix(
      storage,
      STORAGE_DRAFT_DEL_PREFIX
    );

    for (const key of draftItemKeys) {
      let isPostClear = false;
      try {
        const raw = storage.getItem(key);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (
            isSavedDraftRecord(parsed) &&
            Array.isArray(parsed.seenClearIds) &&
            parsed.seenClearIds.includes(newClearId)
          ) {
            isPostClear = true;
          }
        }
      } catch {
        // Remove malformed draft key
      }
      if (!isPostClear) {
        storage.removeItem(key);
      }
    }

    for (const key of deletionKeys) {
      storage.removeItem(key);
    }
    storage.removeItem(STORAGE_DRAFTS_KEY);

    if (options?.extraKeysToRemove) {
      for (const key of options.extraKeysToRemove) {
        storage.removeItem(key);
      }
    }

    // 3. Verify no pre-clear draft entries or requested extra keys remain
    for (const key of listStorageKeysWithPrefix(storage, STORAGE_DRAFT_ITEM_PREFIX)) {
      let isPostClear = false;
      try {
        const raw = storage.getItem(key);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (
            isSavedDraftRecord(parsed) &&
            Array.isArray(parsed.seenClearIds) &&
            parsed.seenClearIds.includes(newClearId)
          ) {
            isPostClear = true;
          }
        }
      } catch {
        // Still a remaining malformed draft key
      }
      if (!isPostClear) {
        throw new Error("Failed to remove all saved drafts from browser storage.");
      }
    }
    if (storage.getItem(STORAGE_DRAFTS_KEY) !== null) {
      throw new Error("Failed to remove legacy drafts from browser storage.");
    }
    if (options?.extraKeysToRemove) {
      for (const key of options.extraKeysToRemove) {
        if (storage.getItem(key) !== null) {
          throw new Error(`Failed to remove browser storage key: ${key}`);
        }
      }
    }

    // 4. Compact prior clear markers now that the new marker is verified
    for (const oldClearKey of priorClearKeys) {
      try {
        storage.removeItem(oldClearKey);
      } catch {
        // Non-fatal marker compaction
      }
    }
  }, storageOverride);
}
