const fs = require("fs");
const path = require("path");
const debugLogger = require("./debugLogger");

const DEFAULT_SYNC_INTERVAL_MS = 30_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 12_000;
const DEFAULT_SCHEDULE_DELAY_MS = 150;
const SOURCE_NAME = "openwhispr-mac";
const STATE_FILENAME = "shared-vocabulary-sync.json";
const MAX_ENTRIES = 1000;
const MAX_TERM_LENGTH = 80;

function getDefaultFetch() {
  try {
    const { net } = require("electron");
    if (net && typeof net.fetch === "function") {
      return (url, init = {}) => net.fetch(url, { ...init, useSessionCookies: false });
    }
  } catch {
    // Outside Electron (e.g. Node unit tests)
  }
  return (url, init) => globalThis.fetch(url, init);
}

function normalizeBaseUrl(rawUrl) {
  if (typeof rawUrl !== "string") return "";
  const trimmed = rawUrl.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return "";
    }
    return trimmed;
  } catch {
    return "";
  }
}

function normalizeTerm(raw) {
  if (typeof raw !== "string") return "";
  if (/[\r\n\0]/.test(raw)) return "";
  const collapsed = raw.trim().replace(/\s+/g, " ");
  if (!collapsed || collapsed.length > MAX_TERM_LENGTH) return "";
  return collapsed;
}

function foldTerm(term) {
  return String(term).normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase();
}

function dedupeNormalizedTerms(words, limit = MAX_ENTRIES) {
  const seen = new Set();
  const result = [];
  for (const raw of Array.isArray(words) ? words : []) {
    const term = normalizeTerm(raw);
    if (!term) continue;
    const key = foldTerm(term);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(term);
    if (result.length >= limit) break;
  }
  return result;
}

function defaultState() {
  return {
    version: 1,
    baseUrl: "",
    snapshotBaseUrl: "",
    hasSynced: false,
    lastSyncedWords: [],
    pendingDeletes: [],
    pendingRestores: [],
  };
}

function sanitizeStringArray(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((item) => typeof item === "string" && item.trim().length > 0);
}

function statesEqual(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  if (
    a.version !== b.version ||
    a.baseUrl !== b.baseUrl ||
    a.snapshotBaseUrl !== b.snapshotBaseUrl ||
    a.hasSynced !== b.hasSynced
  ) {
    return false;
  }
  for (const field of ["lastSyncedWords", "pendingDeletes", "pendingRestores"]) {
    const left = a[field] || [];
    const right = b[field] || [];
    if (left.length !== right.length) return false;
    for (let i = 0; i < left.length; i += 1) {
      if (left[i] !== right[i]) return false;
    }
  }
  return true;
}

class SharedVocabularySync {
  constructor({
    userDataDir,
    databaseManager,
    environmentManager,
    onDictionaryUpdated,
    fetchImpl,
    logger = debugLogger,
    syncIntervalMs = DEFAULT_SYNC_INTERVAL_MS,
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  } = {}) {
    this.userDataDir = userDataDir;
    this.statePath = userDataDir ? path.join(userDataDir, STATE_FILENAME) : "";
    this.databaseManager = databaseManager;
    this.environmentManager = environmentManager;
    this.onDictionaryUpdated = onDictionaryUpdated;
    this.fetchImpl = fetchImpl || getDefaultFetch();
    this.logger = logger || debugLogger;
    this.syncIntervalMs = syncIntervalMs;
    this.requestTimeoutMs = requestTimeoutMs;

    this._state = null;
    this._intervalTimer = null;
    this._debounceTimer = null;
    this._inFlightPromise = null;
    this._rerunRequested = false;
    this._stopped = false;
    this._unsupportedLoggedUrl = null;
    this._hasSucceededOnce = false;
    this._configGeneration = 0;
  }

  _ensureStateLoaded() {
    if (this._state) return this._state;
    if (!this.statePath) {
      this._state = defaultState();
      return this._state;
    }
    try {
      const raw = fs.readFileSync(this.statePath, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        this._state = {
          version: 1,
          baseUrl: normalizeBaseUrl(parsed.baseUrl || ""),
          snapshotBaseUrl: normalizeBaseUrl(parsed.snapshotBaseUrl || ""),
          hasSynced: parsed.hasSynced === true,
          lastSyncedWords: sanitizeStringArray(parsed.lastSyncedWords),
          pendingDeletes: sanitizeStringArray(parsed.pendingDeletes),
          pendingRestores: sanitizeStringArray(parsed.pendingRestores),
        };
        return this._state;
      }
    } catch (error) {
      if (error?.code !== "ENOENT") {
        this.logger.debug?.(
          "Failed to read shared vocabulary sync state; starting fresh",
          { error: error?.message },
          "dictionary"
        );
      }
    }
    this._state = defaultState();
    return this._state;
  }

  _saveState(nextState) {
    this._state = nextState;
    if (!this.statePath) return;
    const dir = path.dirname(this.statePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${this.statePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(nextState), { encoding: "utf8", mode: 0o600 });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, this.statePath);
  }

  _getApiKey() {
    try {
      const key = this.environmentManager?.getCustomTranscriptionKey?.();
      return typeof key === "string" ? key.trim() : "";
    } catch {
      return "";
    }
  }

  isConfigured() {
    const state = this._ensureStateLoaded();
    return Boolean(state.baseUrl && this._getApiKey());
  }

  _isConfigStale(expectedGeneration, expectedBaseUrl) {
    const currentBaseUrl = normalizeBaseUrl(this._state?.baseUrl || "");
    return this._configGeneration !== expectedGeneration || currentBaseUrl !== expectedBaseUrl;
  }

  configure({ baseUrl } = {}) {
    const state = this._ensureStateLoaded();
    const nextBaseUrl = normalizeBaseUrl(baseUrl || "");
    const baseChanged = state.baseUrl !== nextBaseUrl;
    const snapshotReset = Boolean(
      nextBaseUrl && state.snapshotBaseUrl && state.snapshotBaseUrl !== nextBaseUrl
    );

    const nextState = { ...state, baseUrl: nextBaseUrl };
    if (snapshotReset) {
      nextState.snapshotBaseUrl = nextBaseUrl;
      nextState.hasSynced = false;
      nextState.lastSyncedWords = [];
      nextState.pendingDeletes = [];
      nextState.pendingRestores = [];
      this._hasSucceededOnce = false;
    }

    if (baseChanged || snapshotReset) {
      this._configGeneration += 1;
      this._unsupportedLoggedUrl = null;
      if (!nextBaseUrl) {
        this._hasSucceededOnce = false;
      }
      const shouldPersist =
        Boolean(nextBaseUrl) || (this.statePath && fs.existsSync(this.statePath));
      if (shouldPersist) {
        try {
          this._saveState(nextState);
        } catch (error) {
          this.logger.debug?.(
            "Failed to persist shared vocabulary sync config",
            { error: error?.message },
            "dictionary"
          );
        }
      } else {
        this._state = nextState;
      }
    }

    if (!nextBaseUrl) {
      if (this._debounceTimer) {
        clearTimeout(this._debounceTimer);
        this._debounceTimer = null;
      }
      this._rerunRequested = false;
      return;
    }

    if ((baseChanged || snapshotReset || !this._hasSucceededOnce) && this._getApiKey()) {
      if (this._inFlightPromise) {
        if (this._debounceTimer) {
          clearTimeout(this._debounceTimer);
          this._debounceTimer = null;
        }
        this._rerunRequested = true;
      } else {
        this.scheduleSync(0);
      }
    }
  }

  start() {
    this._stopped = false;
    this._ensureStateLoaded();
    if (!this._intervalTimer && this.syncIntervalMs > 0) {
      this._intervalTimer = setInterval(() => {
        void this.syncNow();
      }, this.syncIntervalMs);
      this._intervalTimer.unref?.();
    }
    if (this.isConfigured()) {
      void this.syncNow();
    }
  }

  stop() {
    this._stopped = true;
    if (this._intervalTimer) {
      clearInterval(this._intervalTimer);
      this._intervalTimer = null;
    }
    if (this._debounceTimer) {
      clearTimeout(this._debounceTimer);
      this._debounceTimer = null;
    }
  }

  scheduleSync(delayMs = DEFAULT_SCHEDULE_DELAY_MS) {
    if (this._stopped) return;
    if (this._debounceTimer) {
      clearTimeout(this._debounceTimer);
      this._debounceTimer = null;
    }
    if (!this.isConfigured()) return;
    const waitMs = Math.max(0, delayMs);
    this._debounceTimer = setTimeout(() => {
      this._debounceTimer = null;
      if (!this._stopped) {
        void this.syncNow();
      }
    }, waitMs);
    this._debounceTimer.unref?.();
  }

  syncNow() {
    if (this._stopped) {
      return Promise.resolve({ ok: false, skipped: true, reason: "stopped" });
    }
    if (this._inFlightPromise) {
      this._rerunRequested = true;
      return this._inFlightPromise;
    }
    this._inFlightPromise = (async () => {
      let lastResult = { ok: false, skipped: true };
      try {
        do {
          this._rerunRequested = false;
          lastResult = await this._runSyncCycle();
        } while (this._rerunRequested && !this._stopped);
        return lastResult;
      } finally {
        this._inFlightPromise = null;
      }
    })();
    return this._inFlightPromise;
  }

  async _fetchJson(url, options) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    timer.unref?.();
    try {
      return await this.fetchImpl(url, {
        ...options,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  _logHttpFailure(op, status, baseUrl) {
    if (status === 404 || status === 405) {
      if (this._unsupportedLoggedUrl !== baseUrl) {
        this._unsupportedLoggedUrl = baseUrl;
        this.logger.debug?.(
          "Shared vocabulary endpoint unsupported",
          { op, status, baseUrl },
          "dictionary"
        );
      }
      return;
    }
    this.logger.debug?.(`Shared vocabulary ${op} failed`, { status }, "dictionary");
  }

  async _runSyncCycle() {
    const state = this._ensureStateLoaded();
    const baseUrl = normalizeBaseUrl(state.baseUrl);
    const configGeneration = this._configGeneration;
    const apiKey = this._getApiKey();
    if (!baseUrl || !apiKey) {
      return { ok: true, skipped: true, reason: "unconfigured" };
    }

    let localRawWords;
    try {
      localRawWords = this.databaseManager.getDictionary();
    } catch (error) {
      this.logger.debug?.(
        "Shared vocabulary sync skipped; dictionary unavailable",
        { error: error?.message },
        "dictionary"
      );
      return { ok: false, skipped: true, reason: "db_unavailable" };
    }

    const localByFold = new Map();
    const localNormalizedByFold = new Map();
    for (const raw of Array.isArray(localRawWords) ? localRawWords : []) {
      if (typeof raw !== "string") continue;
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const key = foldTerm(trimmed);
      if (!localByFold.has(key)) {
        localByFold.set(key, trimmed);
      }
      const norm = normalizeTerm(trimmed);
      if (norm && !localNormalizedByFold.has(key)) {
        localNormalizedByFold.set(key, norm);
      }
    }

    const hasPriorSnapshot = state.hasSynced === true && state.snapshotBaseUrl === baseUrl;
    const prevByFold = new Map();
    if (hasPriorSnapshot) {
      for (const word of state.lastSyncedWords) {
        const key = foldTerm(word);
        if (key && !prevByFold.has(key)) prevByFold.set(key, word);
      }
    }

    const locallyRemovedByFold = new Map();
    const locallyAddedByFold = new Map();
    if (hasPriorSnapshot) {
      for (const [key, prevWord] of prevByFold) {
        if (!localByFold.has(key)) {
          locallyRemovedByFold.set(key, prevWord);
        }
      }
      for (const [key, localWord] of localByFold) {
        if (!prevByFold.has(key)) {
          locallyAddedByFold.set(key, localWord);
        }
      }
    }

    const authHeaders = { Authorization: `Bearer ${apiKey}` };

    let getResponse;
    try {
      getResponse = await this._fetchJson(`${baseUrl}/vocabulary`, {
        method: "GET",
        headers: { ...authHeaders, Accept: "application/json" },
        cache: "no-store",
      });
    } catch (error) {
      if (this._isConfigStale(configGeneration, baseUrl)) {
        return { ok: false, skipped: true, reason: "config_changed" };
      }
      this.logger.debug?.(
        "Shared vocabulary GET request error",
        { error: error?.message },
        "dictionary"
      );
      return { ok: false, error: error?.message || "network_error" };
    }

    if (this._isConfigStale(configGeneration, baseUrl)) {
      return { ok: false, skipped: true, reason: "config_changed" };
    }

    if (!getResponse?.ok) {
      this._logHttpFailure("GET", getResponse?.status ?? 0, baseUrl);
      return { ok: false, status: getResponse?.status ?? 0 };
    }

    let serverData;
    try {
      serverData = await getResponse.json();
    } catch (error) {
      if (this._isConfigStale(configGeneration, baseUrl)) {
        return { ok: false, skipped: true, reason: "config_changed" };
      }
      this.logger.debug?.(
        "Shared vocabulary GET returned invalid JSON",
        { error: error?.message },
        "dictionary"
      );
      return { ok: false, error: "invalid_json" };
    }

    if (this._isConfigStale(configGeneration, baseUrl)) {
      return { ok: false, skipped: true, reason: "config_changed" };
    }

    if (!serverData || typeof serverData !== "object" || !Array.isArray(serverData.entries)) {
      this.logger.debug?.("Shared vocabulary GET returned unexpected shape", {}, "dictionary");
      return { ok: false, error: "invalid_payload" };
    }

    const serverDeletedByFold = new Map();
    for (const raw of Array.isArray(serverData.deleted) ? serverData.deleted : []) {
      const term = normalizeTerm(raw);
      if (!term) continue;
      const key = foldTerm(term);
      if (!serverDeletedByFold.has(key)) serverDeletedByFold.set(key, term);
    }

    const serverEntriesByFold = new Map();
    for (const entry of serverData.entries) {
      const term = normalizeTerm(entry?.term);
      if (!term) continue;
      const key = foldTerm(term);
      if (serverDeletedByFold.has(key)) continue;
      if (!serverEntriesByFold.has(key)) serverEntriesByFold.set(key, term);
    }

    const effectiveDeletesByFold = new Map();
    if (hasPriorSnapshot) {
      for (const word of state.pendingDeletes) {
        const term = normalizeTerm(word);
        if (!term) continue;
        const key = foldTerm(term);
        if (!localByFold.has(key) && !effectiveDeletesByFold.has(key)) {
          effectiveDeletesByFold.set(key, term);
        }
      }
      for (const [key, word] of locallyRemovedByFold) {
        const term = normalizeTerm(word);
        if (term && !effectiveDeletesByFold.has(key)) {
          effectiveDeletesByFold.set(key, term);
        }
      }
    }

    const effectiveRestoresByFold = new Map();
    if (hasPriorSnapshot) {
      for (const word of state.pendingRestores) {
        const key = foldTerm(word);
        if (
          serverDeletedByFold.has(key) &&
          !effectiveDeletesByFold.has(key) &&
          localNormalizedByFold.has(key)
        ) {
          effectiveRestoresByFold.set(key, localNormalizedByFold.get(key));
        }
      }
      for (const [key] of locallyAddedByFold) {
        if (serverDeletedByFold.has(key) && localNormalizedByFold.has(key)) {
          effectiveRestoresByFold.set(key, localNormalizedByFold.get(key));
        }
      }
    }

    const toRemoveLocally = [];
    for (const [key, localWord] of localByFold) {
      if (serverDeletedByFold.has(key) && !effectiveRestoresByFold.has(key)) {
        toRemoveLocally.push(localWord);
      }
    }

    const toAddLocally = [];
    for (const [key, serverTerm] of serverEntriesByFold) {
      if (!localByFold.has(key) && !effectiveDeletesByFold.has(key)) {
        toAddLocally.push(serverTerm);
      }
    }

    if (this._isConfigStale(configGeneration, baseUrl)) {
      return { ok: false, skipped: true, reason: "config_changed" };
    }

    let didMutateDb = false;
    if (toAddLocally.length > 0 || toRemoveLocally.length > 0) {
      try {
        const applyResult = this.databaseManager.applyDictionaryChanges(
          { add: toAddLocally, remove: toRemoveLocally },
          "manual"
        );
        if (applyResult?.success === false) {
          return { ok: false, error: "db_apply_failed" };
        }
        didMutateDb =
          (applyResult?.added ?? toAddLocally.length) > 0 ||
          (applyResult?.removed ?? toRemoveLocally.length) > 0;
      } catch (error) {
        this.logger.debug?.(
          "Shared vocabulary failed to apply local changes",
          { error: error?.message },
          "dictionary"
        );
        return { ok: false, error: "db_apply_error" };
      }
    }

    const removeFoldSet = new Set(toRemoveLocally.map(foldTerm));
    const nextSnapshotByFold = new Map();
    for (const [key, word] of localByFold) {
      if (!removeFoldSet.has(key)) {
        nextSnapshotByFold.set(key, word);
      }
    }
    for (const word of toAddLocally) {
      const key = foldTerm(word);
      if (!nextSnapshotByFold.has(key)) {
        nextSnapshotByFold.set(key, word);
      }
    }
    const nextSnapshotWords = Array.from(nextSnapshotByFold.values());

    const putEntries = dedupeNormalizedTerms(nextSnapshotWords).map((term) => ({ term }));
    const putDeleted = dedupeNormalizedTerms(Array.from(effectiveDeletesByFold.values()));
    const putRestored = dedupeNormalizedTerms(Array.from(effectiveRestoresByFold.values()));

    if (didMutateDb) {
      try {
        const updatedWords = this.databaseManager.getDictionary();
        this.onDictionaryUpdated?.(updatedWords);
      } catch (error) {
        this.logger.debug?.(
          "Failed to broadcast updated shared vocabulary",
          { error: error?.message },
          "dictionary"
        );
      }

      if (this._isConfigStale(configGeneration, baseUrl)) {
        return { ok: false, skipped: true, reason: "config_changed" };
      }

      // Record pulled DB mutations and pending outbound tombstones/restores
      // before PUT so a subsequent PUT failure won't misclassify pulled rows.
      const prePutState = {
        version: 1,
        baseUrl,
        snapshotBaseUrl: baseUrl,
        hasSynced: true,
        lastSyncedWords: nextSnapshotWords,
        pendingDeletes: putDeleted,
        pendingRestores: putRestored,
      };
      try {
        this._saveState(prePutState);
      } catch (error) {
        this.logger.debug?.(
          "Failed to persist intermediate shared vocabulary state",
          { error: error?.message },
          "dictionary"
        );
      }
    }

    if (this._isConfigStale(configGeneration, baseUrl)) {
      return { ok: false, skipped: true, reason: "config_changed" };
    }

    let putResponse;
    try {
      putResponse = await this._fetchJson(`${baseUrl}/vocabulary/${SOURCE_NAME}`, {
        method: "PUT",
        headers: {
          ...authHeaders,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          entries: putEntries,
          deleted: putDeleted,
          restored: putRestored,
        }),
      });
    } catch (error) {
      if (this._isConfigStale(configGeneration, baseUrl)) {
        return { ok: false, skipped: true, reason: "config_changed" };
      }
      this.logger.debug?.(
        "Shared vocabulary PUT request error",
        { error: error?.message },
        "dictionary"
      );
      return { ok: false, error: error?.message || "network_error", changed: didMutateDb };
    }

    if (this._isConfigStale(configGeneration, baseUrl)) {
      return { ok: false, skipped: true, reason: "config_changed" };
    }

    if (!putResponse?.ok) {
      this._logHttpFailure("PUT", putResponse?.status ?? 0, baseUrl);
      return { ok: false, status: putResponse?.status ?? 0, changed: didMutateDb };
    }

    this._unsupportedLoggedUrl = null;
    this._hasSucceededOnce = true;

    const finalState = {
      version: 1,
      baseUrl,
      snapshotBaseUrl: baseUrl,
      hasSynced: true,
      lastSyncedWords: nextSnapshotWords,
      pendingDeletes: [],
      pendingRestores: [],
    };
    if (!statesEqual(this._state, finalState)) {
      try {
        this._saveState(finalState);
      } catch (error) {
        this.logger.debug?.(
          "Failed to persist shared vocabulary sync state",
          { error: error?.message },
          "dictionary"
        );
      }
    }

    return {
      ok: true,
      changed: didMutateDb,
      pushed: putEntries.length,
      deleted: putDeleted.length,
      restored: putRestored.length,
    };
  }
}

module.exports = {
  SharedVocabularySync,
  normalizeBaseUrl,
  normalizeTerm,
  foldTerm,
  dedupeNormalizedTerms,
};
