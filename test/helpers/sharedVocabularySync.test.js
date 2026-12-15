const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { SharedVocabularySync } = require("../../src/helpers/sharedVocabularySync");

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-shared-vocab-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeMockDb(initialWords = []) {
  let words = [...initialWords];
  const applyCalls = [];
  const fold = (w) => w.normalize("NFC").trim().toLowerCase();

  return {
    getDictionary: () => [...words],
    applyDictionaryChanges: ({ add = [], remove = [] } = {}) => {
      applyCalls.push({ add: [...add], remove: [...remove] });
      const removeKeys = new Set(remove.map(fold));
      let removed = 0;
      words = words.filter((w) => {
        if (removeKeys.has(fold(w))) {
          removed += 1;
          return false;
        }
        return true;
      });
      const existingKeys = new Set(words.map(fold));
      let added = 0;
      for (const word of add) {
        const key = fold(word);
        if (!existingKeys.has(key)) {
          existingKeys.add(key);
          words.push(word);
          added += 1;
        }
      }
      return { success: true, added, removed };
    },
    getApplyCalls: () => applyCalls,
  };
}

function makeFakeServer({ entries = [], deleted = [], failGetStatus = 0, failPutStatus = 0 } = {}) {
  const sources = new Map();
  if (entries.length > 0) {
    sources.set("seed", [...entries]);
  }
  const tombstones = new Map(deleted.map((term) => [term.toLowerCase(), term]));
  const requests = [];
  let nextGetStatus = failGetStatus;
  let nextPutStatus = failPutStatus;

  const snapshot = () => {
    const deduped = new Map();
    for (const list of sources.values()) {
      for (const entry of list) {
        const key = entry.term.toLowerCase();
        if (tombstones.has(key)) continue;
        if (!deduped.has(key)) {
          deduped.set(key, { term: entry.term, heard: entry.heard || "" });
        }
      }
    }
    return {
      entries: Array.from(deduped.values()).sort((a, b) => a.term.localeCompare(b.term)),
      deleted: Array.from(tombstones.values()).sort((a, b) => a.localeCompare(b)),
    };
  };

  const fetchImpl = async (url, init = {}) => {
    const method = (init.method || "GET").toUpperCase();
    const parsedBody = init.body ? JSON.parse(init.body) : undefined;
    requests.push({ url, method, headers: init.headers || {}, body: parsedBody });

    if (method === "GET" && url.endsWith("/vocabulary")) {
      if (nextGetStatus) {
        const status = nextGetStatus;
        if (typeof nextGetStatus === "object") nextGetStatus = 0;
        return {
          ok: false,
          status: typeof status === "number" ? status : status.code,
          json: async () => ({}),
        };
      }
      const data = snapshot();
      return { ok: true, status: 200, json: async () => data };
    }

    if (method === "PUT" && url.includes("/vocabulary/")) {
      if (nextPutStatus) {
        const status = nextPutStatus;
        return { ok: false, status, json: async () => ({}) };
      }
      const source = url.split("/vocabulary/")[1];
      for (const term of parsedBody.deleted || []) {
        const key = term.toLowerCase();
        if (!tombstones.has(key)) tombstones.set(key, term);
      }
      for (const term of parsedBody.restored || []) {
        tombstones.delete(term.toLowerCase());
      }
      const kept = (parsedBody.entries || []).filter(
        (entry) => !tombstones.has(entry.term.toLowerCase())
      );
      sources.set(source, kept);
      return { ok: true, status: 200, json: async () => ({ entries: kept.length }) };
    }

    return { ok: false, status: 404, json: async () => ({}) };
  };

  return {
    fetchImpl,
    requests,
    snapshot,
    setFailGetStatus: (status) => {
      nextGetStatus = status;
    },
    setFailPutStatus: (status) => {
      nextPutStatus = status;
    },
  };
}

function makeSilentLogger() {
  const debugCalls = [];
  return {
    debug: (message, meta) => debugCalls.push({ message, meta }),
    debugCalls,
  };
}

test("pushes local dictionary on startup using persisted baseUrl and sends Bearer auth", async (t) => {
  const userDataDir = makeTempDir(t);
  const statePath = path.join(userDataDir, "shared-vocabulary-sync.json");
  fs.writeFileSync(
    statePath,
    JSON.stringify({
      version: 1,
      baseUrl: "https://t3-server.taila446f.ts.net:8443/shared-stt/v1///",
      snapshotBaseUrl: "",
      hasSynced: false,
      lastSyncedWords: [],
      pendingDeletes: [],
      pendingRestores: [],
    }),
    { mode: 0o600 }
  );

  const db = makeMockDb(["OpenWhispr", "Kubernetes"]);
  const server = makeFakeServer();
  const logger = makeSilentLogger();
  const sync = new SharedVocabularySync({
    userDataDir,
    databaseManager: db,
    environmentManager: { getCustomTranscriptionKey: () => "secret-token-123" },
    fetchImpl: server.fetchImpl,
    logger,
  });

  const result = await sync.syncNow();
  assert.equal(result.ok, true);
  assert.equal(result.pushed, 2);
  assert.equal(server.requests.length, 2);
  assert.equal(
    server.requests[0].url,
    "https://t3-server.taila446f.ts.net:8443/shared-stt/v1/vocabulary"
  );
  assert.equal(server.requests[0].headers.Authorization, "Bearer secret-token-123");
  assert.equal(
    server.requests[1].url,
    "https://t3-server.taila446f.ts.net:8443/shared-stt/v1/vocabulary/openwhispr-mac"
  );
  assert.deepEqual(server.requests[1].body, {
    entries: [{ term: "OpenWhispr" }, { term: "Kubernetes" }],
    deleted: [],
    restored: [],
  });

  const mode = fs.statSync(statePath).mode & 0o777;
  assert.equal(mode, 0o600);
});

test("pulls missing server entries, ignores heard, broadcasts update, and second cycle is a no-op", async (t) => {
  const userDataDir = makeTempDir(t);
  const db = makeMockDb(["OpenWhispr"]);
  const server = makeFakeServer({
    entries: [
      { term: "openwhispr", heard: "open whisper" },
      { term: "Anthropic", heard: "and tropic" },
      { term: "FastAPI", heard: "fast api" },
    ],
  });
  const broadcasts = [];
  const sync = new SharedVocabularySync({
    userDataDir,
    databaseManager: db,
    environmentManager: { getCustomTranscriptionKey: () => "k1" },
    onDictionaryUpdated: (words) => broadcasts.push(words),
    fetchImpl: server.fetchImpl,
    logger: makeSilentLogger(),
  });
  sync.configure({ baseUrl: "https://stt.chhotu.online/v1/" });
  // Cancel scheduled timer so we control sync calls explicitly
  sync.stop();
  sync._stopped = false;

  const first = await sync.syncNow();
  assert.equal(first.ok, true);
  assert.equal(first.changed, true);
  assert.deepEqual(db.getDictionary(), ["OpenWhispr", "Anthropic", "FastAPI"]);
  assert.equal(broadcasts.length, 1);
  assert.deepEqual(broadcasts[0], ["OpenWhispr", "Anthropic", "FastAPI"]);

  // Deterministic no-op second cycle
  const applyCountBefore = db.getApplyCalls().length;
  const second = await sync.syncNow();
  assert.equal(second.ok, true);
  assert.equal(second.changed, false);
  assert.equal(second.deleted, 0);
  assert.equal(second.restored, 0);
  assert.equal(db.getApplyCalls().length, applyCountBefore);
  assert.equal(broadcasts.length, 1);
});

test("two-Mac sync propagates local add, local delete tombstone, and re-add restore", async (t) => {
  const dirA = makeTempDir(t);
  const dirB = makeTempDir(t);
  const dbA = makeMockDb(["Alpha", "Beta"]);
  const dbB = makeMockDb(["Alpha", "Beta"]);
  const server = makeFakeServer();
  const broadcastsA = [];
  const broadcastsB = [];

  const makeClient = (dir, db, broadcasts) => {
    const client = new SharedVocabularySync({
      userDataDir: dir,
      databaseManager: db,
      environmentManager: { getCustomTranscriptionKey: () => "shared-key" },
      onDictionaryUpdated: (words) => broadcasts.push(words),
      fetchImpl: server.fetchImpl,
      logger: makeSilentLogger(),
    });
    client.configure({ baseUrl: "https://stt.chhotu.online/v1" });
    client.stop();
    client._stopped = false;
    return client;
  };

  const clientA = makeClient(dirA, dbA, broadcastsA);
  const clientB = makeClient(dirB, dbB, broadcastsB);

  await clientA.syncNow();
  await clientB.syncNow();

  // Local edit on A: add Gamma
  dbA.applyDictionaryChanges({ add: ["Gamma"] });
  await clientA.syncNow();
  await clientB.syncNow();
  assert.deepEqual(dbB.getDictionary(), ["Alpha", "Beta", "Gamma"]);
  assert.equal(broadcastsB.length, 1);

  // Local delete on A: remove Beta -> sends tombstone, removes from B
  dbA.applyDictionaryChanges({ remove: ["Beta"] });
  const delRes = await clientA.syncNow();
  assert.equal(delRes.deleted, 1);
  assert.deepEqual(server.snapshot().deleted, ["Beta"]);

  const pullDelRes = await clientB.syncNow();
  assert.equal(pullDelRes.changed, true);
  assert.deepEqual(dbB.getDictionary(), ["Alpha", "Gamma"]);
  assert.equal(broadcastsB.length, 2);

  // Re-add Beta on A -> sends restored instead of deleting locally, propagates to B
  dbA.applyDictionaryChanges({ add: ["Beta"] });
  const restoreRes = await clientA.syncNow();
  assert.equal(restoreRes.restored, 1);
  assert.deepEqual(dbA.getDictionary(), ["Alpha", "Gamma", "Beta"]);
  assert.deepEqual(server.snapshot().deleted, []);

  await clientB.syncNow();
  assert.deepEqual(dbB.getDictionary(), ["Alpha", "Gamma", "Beta"]);
});

test("server tombstone removes pre-existing word on initial sync without resurrecting it", async (t) => {
  const userDataDir = makeTempDir(t);
  const db = makeMockDb(["Alpha", "TombstonedWord"]);
  const server = makeFakeServer({
    entries: [{ term: "Alpha" }],
    deleted: ["TombstonedWord"],
  });
  const sync = new SharedVocabularySync({
    userDataDir,
    databaseManager: db,
    environmentManager: { getCustomTranscriptionKey: () => "k1" },
    fetchImpl: server.fetchImpl,
    logger: makeSilentLogger(),
  });
  sync.configure({ baseUrl: "https://stt.chhotu.online/v1" });
  sync.stop();
  sync._stopped = false;

  const res = await sync.syncNow();
  assert.equal(res.ok, true);
  assert.equal(res.restored, 0);
  assert.deepEqual(db.getDictionary(), ["Alpha"]);
  assert.deepEqual(server.snapshot().deleted, ["TombstonedWord"]);
});

test("failed PUT preserves deletion and retries on next cycle even when pull mutated DB", async (t) => {
  const userDataDir = makeTempDir(t);
  const db = makeMockDb(["Alpha", "Beta"]);
  const server = makeFakeServer();
  const sync = new SharedVocabularySync({
    userDataDir,
    databaseManager: db,
    environmentManager: { getCustomTranscriptionKey: () => "k1" },
    fetchImpl: server.fetchImpl,
    logger: makeSilentLogger(),
  });
  sync.configure({ baseUrl: "https://stt.chhotu.online/v1" });
  sync.stop();
  sync._stopped = false;

  await sync.syncNow();

  // Delete Alpha locally while another client added Delta on server, and PUT fails with 500
  db.applyDictionaryChanges({ remove: ["Alpha"] });
  server.requests.length = 0;
  await server.fetchImpl("https://stt.chhotu.online/v1/vocabulary/other", {
    method: "PUT",
    body: JSON.stringify({ entries: [{ term: "Alpha" }, { term: "Beta" }, { term: "Delta" }] }),
  });
  server.setFailPutStatus(500);

  const failedRes = await sync.syncNow();
  assert.equal(failedRes.ok, false);
  assert.equal(failedRes.status, 500);
  // Delta was pulled, Alpha was NOT resurrected locally
  assert.deepEqual(db.getDictionary(), ["Beta", "Delta"]);

  // Next cycle succeeds and still pushes deleted: ["Alpha"]
  server.setFailPutStatus(0);
  server.requests.length = 0;
  const retryRes = await sync.syncNow();
  assert.equal(retryRes.ok, true);
  assert.equal(retryRes.deleted, 1);
  const putReq = server.requests.find((r) => r.method === "PUT");
  assert.deepEqual(putReq.body.deleted, ["Alpha"]);
  assert.deepEqual(server.snapshot().deleted, ["Alpha"]);
});

test("failed GET leaves local data and state untouched", async (t) => {
  const userDataDir = makeTempDir(t);
  const db = makeMockDb(["Alpha"]);
  const server = makeFakeServer({ failGetStatus: 503 });
  const sync = new SharedVocabularySync({
    userDataDir,
    databaseManager: db,
    environmentManager: { getCustomTranscriptionKey: () => "k1" },
    fetchImpl: server.fetchImpl,
    logger: makeSilentLogger(),
  });
  sync.configure({ baseUrl: "https://stt.chhotu.online/v1" });
  sync.stop();
  sync._stopped = false;

  const res = await sync.syncNow();
  assert.equal(res.ok, false);
  assert.equal(res.status, 503);
  assert.deepEqual(db.getDictionary(), ["Alpha"]);
});

test("404/405 unsupported logs once per baseUrl without spamming", async (t) => {
  const userDataDir = makeTempDir(t);
  const db = makeMockDb(["Alpha"]);
  const server = makeFakeServer({ failGetStatus: 404 });
  const logger = makeSilentLogger();
  const sync = new SharedVocabularySync({
    userDataDir,
    databaseManager: db,
    environmentManager: { getCustomTranscriptionKey: () => "k1" },
    fetchImpl: server.fetchImpl,
    logger,
  });
  sync.configure({ baseUrl: "https://other.example/v1" });
  sync.stop();
  sync._stopped = false;

  await sync.syncNow();
  await sync.syncNow();
  await sync.syncNow();

  const unsupportedLogs = logger.debugCalls.filter((c) =>
    c.message.includes("endpoint unsupported")
  );
  assert.equal(unsupportedLogs.length, 1);
});

test("skips sync when baseUrl is empty/invalid or custom transcription key is missing", async (t) => {
  const userDataDir = makeTempDir(t);
  const db = makeMockDb(["Alpha"]);
  const server = makeFakeServer();

  let key = "";
  const sync = new SharedVocabularySync({
    userDataDir,
    databaseManager: db,
    environmentManager: { getCustomTranscriptionKey: () => key },
    fetchImpl: server.fetchImpl,
    logger: makeSilentLogger(),
  });

  // No baseUrl, no key
  let res = await sync.syncNow();
  assert.equal(res.skipped, true);
  assert.equal(server.requests.length, 0);

  // Invalid URL scheme
  sync.configure({ baseUrl: "ftp://stt.chhotu.online/v1" });
  key = "k1";
  res = await sync.syncNow();
  assert.equal(res.skipped, true);
  assert.equal(server.requests.length, 0);

  // Valid URL, empty key
  sync.configure({ baseUrl: "https://stt.chhotu.online/v1" });
  sync.stop();
  sync._stopped = false;
  key = "";
  res = await sync.syncNow();
  assert.equal(res.skipped, true);
  assert.equal(server.requests.length, 0);
});

test("normalizes whitespace, filters invalid control/long terms, and caps at 1000 entries", async (t) => {
  const userDataDir = makeTempDir(t);
  const manyWords = ["  spaced   term  ", "bad\nword", "bad\x00null", "x".repeat(81)];
  for (let i = 0; i < 1005; i += 1) {
    manyWords.push(`term-${i}`);
  }
  const db = makeMockDb(manyWords);
  const server = makeFakeServer();
  const sync = new SharedVocabularySync({
    userDataDir,
    databaseManager: db,
    environmentManager: { getCustomTranscriptionKey: () => "k1" },
    fetchImpl: server.fetchImpl,
    logger: makeSilentLogger(),
  });
  sync.configure({ baseUrl: "https://stt.chhotu.online/v1" });
  sync.stop();
  sync._stopped = false;

  const res = await sync.syncNow();
  assert.equal(res.ok, true);
  assert.equal(res.pushed, 1000);
  const putReq = server.requests.find((r) => r.method === "PUT");
  assert.equal(putReq.body.entries.length, 1000);
  assert.equal(putReq.body.entries[0].term, "spaced term");
});

test("coalesces concurrent syncNow calls and re-runs once when requested in-flight", async (t) => {
  const userDataDir = makeTempDir(t);
  const db = makeMockDb(["Alpha"]);
  let getCount = 0;
  let releaseFirstGet;
  const firstGetGate = new Promise((resolve) => {
    releaseFirstGet = resolve;
  });

  const server = makeFakeServer();
  const gatedFetch = async (url, init = {}) => {
    if ((init.method || "GET").toUpperCase() === "GET") {
      getCount += 1;
      if (getCount === 1) {
        await firstGetGate;
      }
    }
    return server.fetchImpl(url, init);
  };

  const sync = new SharedVocabularySync({
    userDataDir,
    databaseManager: db,
    environmentManager: { getCustomTranscriptionKey: () => "k1" },
    fetchImpl: gatedFetch,
    logger: makeSilentLogger(),
  });
  sync.configure({ baseUrl: "https://stt.chhotu.online/v1" });
  sync.stop();
  sync._stopped = false;

  const p1 = sync.syncNow();
  // Wait a microtask so p1 enters GET, then mutate local DB and call syncNow() again
  await Promise.resolve();
  db.applyDictionaryChanges({ add: ["Beta"] });
  const p2 = sync.syncNow();
  assert.equal(p1, p2);

  releaseFirstGet();
  await p1;

  assert.equal(getCount, 2);
  assert.deepEqual(
    server.snapshot().entries.map((e) => e.term),
    ["Alpha", "Beta"]
  );
});

test("switching baseUrl resets prior snapshot state without resurrecting target tombstones", async (t) => {
  const userDataDir = makeTempDir(t);
  const db = makeMockDb(["Alpha", "Beta"]);
  const server1 = makeFakeServer();
  const server2 = makeFakeServer({ entries: [{ term: "Alpha" }], deleted: ["Beta"] });

  let activeServer = server1;
  const sync = new SharedVocabularySync({
    userDataDir,
    databaseManager: db,
    environmentManager: { getCustomTranscriptionKey: () => "k1" },
    fetchImpl: (url, init) => activeServer.fetchImpl(url, init),
    logger: makeSilentLogger(),
  });
  sync.configure({ baseUrl: "https://server-one.example/v1" });
  sync.stop();
  sync._stopped = false;
  await sync.syncNow();

  // Switch to a different server where "Beta" is already tombstoned
  activeServer = server2;
  sync.configure({ baseUrl: "https://server-two.example/v1" });
  sync.stop();
  sync._stopped = false;
  const res = await sync.syncNow();

  assert.equal(res.ok, true);
  assert.equal(res.restored, 0);
  assert.deepEqual(db.getDictionary(), ["Alpha"]);
  assert.deepEqual(server2.snapshot().deleted, ["Beta"]);
});

test("multi-space local term does not get duplicated after first sync and second sync is a no-op", async (t) => {
  const userDataDir = makeTempDir(t);
  const db = makeMockDb(["spaced   term"]);
  const server = makeFakeServer();
  const broadcasts = [];
  const sync = new SharedVocabularySync({
    userDataDir,
    databaseManager: db,
    environmentManager: { getCustomTranscriptionKey: () => "k1" },
    onDictionaryUpdated: (words) => broadcasts.push(words),
    fetchImpl: server.fetchImpl,
    logger: makeSilentLogger(),
  });
  sync.configure({ baseUrl: "https://stt.chhotu.online/v1" });
  sync.stop();
  sync._stopped = false;

  const first = await sync.syncNow();
  assert.equal(first.ok, true);
  assert.equal(first.changed, false);
  assert.equal(first.pushed, 1);
  assert.deepEqual(
    server.snapshot().entries.map((e) => e.term),
    ["spaced term"]
  );
  assert.deepEqual(db.getDictionary(), ["spaced   term"]);

  const applyCountBefore = db.getApplyCalls().length;
  const second = await sync.syncNow();
  assert.equal(second.ok, true);
  assert.equal(second.changed, false);
  assert.equal(second.deleted, 0);
  assert.equal(second.restored, 0);
  assert.equal(db.getApplyCalls().length, applyCountBefore);
  assert.deepEqual(db.getDictionary(), ["spaced   term"]);
  assert.equal(broadcasts.length, 0);
});

test("clearing baseUrl while GET is in flight aborts cleanly without mutating DB or reverting persisted state", async (t) => {
  const userDataDir = makeTempDir(t);
  const statePath = path.join(userDataDir, "shared-vocabulary-sync.json");
  const db = makeMockDb(["Alpha"]);
  const server = makeFakeServer({ entries: [{ term: "ServerOneOnly" }] });
  const broadcasts = [];

  let markGetStarted;
  const getStarted = new Promise((resolve) => {
    markGetStarted = resolve;
  });
  let releaseGet;
  const getGate = new Promise((resolve) => {
    releaseGet = resolve;
  });

  const gatedFetch = async (url, init = {}) => {
    if ((init.method || "GET").toUpperCase() === "GET") {
      markGetStarted();
      await getGate;
    }
    return server.fetchImpl(url, init);
  };

  const sync = new SharedVocabularySync({
    userDataDir,
    databaseManager: db,
    environmentManager: { getCustomTranscriptionKey: () => "k1" },
    onDictionaryUpdated: (words) => broadcasts.push(words),
    fetchImpl: gatedFetch,
    logger: makeSilentLogger(),
  });
  sync.configure({ baseUrl: "https://server-one.example/v1" });
  sync.stop();
  sync._stopped = false;

  const p1 = sync.syncNow();
  await getStarted;

  sync.configure({ baseUrl: "" });
  releaseGet();

  const res = await p1;
  assert.equal(res.ok, false);
  assert.equal(res.skipped, true);
  assert.equal(res.reason, "config_changed");
  assert.deepEqual(db.getDictionary(), ["Alpha"]);
  assert.equal(db.getApplyCalls().length, 0);
  assert.equal(broadcasts.length, 0);
  assert.equal(sync._hasSucceededOnce, false);
  assert.equal(server.requests.filter((r) => r.method === "PUT").length, 0);

  const persisted = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(persisted.baseUrl, "");
  assert.equal(persisted.hasSynced, false);
});

test("changing baseUrl while GET or GET json is in flight aborts stale cycle and syncs new baseUrl", async (t) => {
  const userDataDir = makeTempDir(t);
  const statePath = path.join(userDataDir, "shared-vocabulary-sync.json");
  const db = makeMockDb(["Alpha"]);
  const server1 = makeFakeServer({ entries: [{ term: "FromServerOne" }] });
  const server2 = makeFakeServer({ entries: [{ term: "FromServerTwo" }] });
  const broadcasts = [];

  let markJsonStarted;
  const jsonStarted = new Promise((resolve) => {
    markJsonStarted = resolve;
  });
  let releaseJson;
  const jsonGate = new Promise((resolve) => {
    releaseJson = resolve;
  });

  const routedFetch = async (url, init = {}) => {
    if (url.startsWith("https://server-one.example/v1")) {
      const resp = await server1.fetchImpl(url, init);
      if ((init.method || "GET").toUpperCase() === "GET") {
        return {
          ...resp,
          json: async () => {
            markJsonStarted();
            await jsonGate;
            return resp.json();
          },
        };
      }
      return resp;
    }
    return server2.fetchImpl(url, init);
  };

  const sync = new SharedVocabularySync({
    userDataDir,
    databaseManager: db,
    environmentManager: { getCustomTranscriptionKey: () => "k1" },
    onDictionaryUpdated: (words) => broadcasts.push(words),
    fetchImpl: routedFetch,
    logger: makeSilentLogger(),
  });
  sync.configure({ baseUrl: "https://server-one.example/v1" });
  sync.stop();
  sync._stopped = false;

  const p1 = sync.syncNow();
  await jsonStarted;

  sync.configure({ baseUrl: "https://server-two.example/v1" });
  releaseJson();

  const res = await p1;
  assert.equal(res.ok, true);
  assert.deepEqual(db.getDictionary(), ["Alpha", "FromServerTwo"]);
  assert.equal(broadcasts.length, 1);
  assert.deepEqual(broadcasts[0], ["Alpha", "FromServerTwo"]);
  assert.equal(server1.requests.filter((r) => r.method === "PUT").length, 0);
  assert.deepEqual(
    server2.snapshot().entries.map((e) => e.term),
    ["Alpha", "FromServerTwo"]
  );

  const persisted = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(persisted.baseUrl, "https://server-two.example/v1");
  assert.equal(persisted.snapshotBaseUrl, "https://server-two.example/v1");
  assert.equal(persisted.hasSynced, true);
});

test("changing or clearing baseUrl while PUT is in flight aborts stale finalization and keeps new config", async (t) => {
  // Part A: change baseUrl while PUT is in flight -> old PUT does not overwrite state, new baseUrl syncs
  {
    const userDataDir = makeTempDir(t);
    const statePath = path.join(userDataDir, "shared-vocabulary-sync.json");
    const db = makeMockDb(["Alpha"]);
    const server1 = makeFakeServer({ entries: [{ term: "FromServerOne" }] });
    const server2 = makeFakeServer({ entries: [{ term: "FromServerTwo" }] });

    let markPutStarted;
    const putStarted = new Promise((resolve) => {
      markPutStarted = resolve;
    });
    let releasePut;
    const putGate = new Promise((resolve) => {
      releasePut = resolve;
    });

    const routedFetch = async (url, init = {}) => {
      if (url.startsWith("https://server-one.example/v1")) {
        if ((init.method || "GET").toUpperCase() === "PUT") {
          markPutStarted();
          await putGate;
        }
        return server1.fetchImpl(url, init);
      }
      return server2.fetchImpl(url, init);
    };

    const sync = new SharedVocabularySync({
      userDataDir,
      databaseManager: db,
      environmentManager: { getCustomTranscriptionKey: () => "k1" },
      fetchImpl: routedFetch,
      logger: makeSilentLogger(),
    });
    sync.configure({ baseUrl: "https://server-one.example/v1" });
    sync.stop();
    sync._stopped = false;

    const p1 = sync.syncNow();
    await putStarted;

    sync.configure({ baseUrl: "https://server-two.example/v1" });
    assert.equal(sync._hasSucceededOnce, false);
    releasePut();

    const res = await p1;
    assert.equal(res.ok, true);
    assert.equal(sync._hasSucceededOnce, true);
    assert.deepEqual(
      server2.snapshot().entries.map((e) => e.term),
      ["Alpha", "FromServerOne", "FromServerTwo"]
    );

    const persisted = JSON.parse(fs.readFileSync(statePath, "utf8"));
    assert.equal(persisted.baseUrl, "https://server-two.example/v1");
    assert.equal(persisted.snapshotBaseUrl, "https://server-two.example/v1");
  }

  // Part B: clear baseUrl while PUT is in flight -> old PUT does not set _hasSucceededOnce or revert disk config
  {
    const userDataDir = makeTempDir(t);
    const statePath = path.join(userDataDir, "shared-vocabulary-sync.json");
    const db = makeMockDb(["Alpha"]);
    const server1 = makeFakeServer();

    let markPutStarted;
    const putStarted = new Promise((resolve) => {
      markPutStarted = resolve;
    });
    let releasePut;
    const putGate = new Promise((resolve) => {
      releasePut = resolve;
    });

    const gatedFetch = async (url, init = {}) => {
      if ((init.method || "GET").toUpperCase() === "PUT") {
        markPutStarted();
        await putGate;
      }
      return server1.fetchImpl(url, init);
    };

    const sync = new SharedVocabularySync({
      userDataDir,
      databaseManager: db,
      environmentManager: { getCustomTranscriptionKey: () => "k1" },
      fetchImpl: gatedFetch,
      logger: makeSilentLogger(),
    });
    sync.configure({ baseUrl: "https://server-one.example/v1" });
    sync.stop();
    sync._stopped = false;

    const p1 = sync.syncNow();
    await putStarted;

    sync.configure({ baseUrl: "" });
    releasePut();

    const res = await p1;
    assert.equal(res.ok, false);
    assert.equal(res.skipped, true);
    assert.equal(res.reason, "config_changed");
    assert.equal(sync._hasSucceededOnce, false);

    const persisted = JSON.parse(fs.readFileSync(statePath, "utf8"));
    assert.equal(persisted.baseUrl, "");
  }
});

test("default Electron net.fetch passes useSessionCookies: false", async (t) => {
  const electronPath = require.resolve("electron");
  const prevExports = require.cache[electronPath]?.exports;
  const calls = [];
  require.cache[electronPath].exports = {
    net: {
      fetch: async (url, init) => {
        calls.push({ url, init });
        if ((init?.method || "GET") === "GET") {
          return { ok: true, status: 200, json: async () => ({ entries: [], deleted: [] }) };
        }
        return { ok: true, status: 200, json: async () => ({ entries: 0 }) };
      },
    },
  };
  t.after(() => {
    require.cache[electronPath].exports = prevExports;
  });

  const userDataDir = makeTempDir(t);
  const db = makeMockDb(["Alpha"]);
  const sync = new SharedVocabularySync({
    userDataDir,
    databaseManager: db,
    environmentManager: { getCustomTranscriptionKey: () => "k1" },
    logger: makeSilentLogger(),
  });
  sync.configure({ baseUrl: "https://stt.chhotu.online/v1" });
  sync.stop();
  sync._stopped = false;

  const res = await sync.syncNow();
  assert.equal(res.ok, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].init.useSessionCookies, false);
  assert.equal(calls[1].init.useSessionCookies, false);
});

test("changing baseUrl while scheduled GET fetch is in flight aborts stale cycle and syncs new baseUrl", async (t) => {
  const userDataDir = makeTempDir(t);
  const statePath = path.join(userDataDir, "shared-vocabulary-sync.json");
  const db = makeMockDb(["Alpha"]);
  const server1 = makeFakeServer({ entries: [{ term: "FromServerOne" }] });
  const server2 = makeFakeServer({ entries: [{ term: "FromServerTwo" }] });

  let markGetStarted;
  const getStarted = new Promise((resolve) => {
    markGetStarted = resolve;
  });
  let releaseGet;
  const getGate = new Promise((resolve) => {
    releaseGet = resolve;
  });

  const routedFetch = async (url, init = {}) => {
    if (url.startsWith("https://server-one.example/v1")) {
      if ((init.method || "GET").toUpperCase() === "GET") {
        markGetStarted();
        await getGate;
      }
      return server1.fetchImpl(url, init);
    }
    return server2.fetchImpl(url, init);
  };

  const sync = new SharedVocabularySync({
    userDataDir,
    databaseManager: db,
    environmentManager: { getCustomTranscriptionKey: () => "k1" },
    fetchImpl: routedFetch,
    logger: makeSilentLogger(),
  });
  t.after(() => sync.stop());

  sync.configure({ baseUrl: "https://server-one.example/v1" });
  await getStarted;

  sync.configure({ baseUrl: "https://server-two.example/v1" });
  releaseGet();

  const res = await sync._inFlightPromise;
  assert.equal(res.ok, true);
  assert.deepEqual(db.getDictionary(), ["Alpha", "FromServerTwo"]);
  assert.equal(server1.requests.filter((r) => r.method === "PUT").length, 0);
  assert.deepEqual(
    server2.snapshot().entries.map((e) => e.term),
    ["Alpha", "FromServerTwo"]
  );

  const persisted = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(persisted.baseUrl, "https://server-two.example/v1");
  assert.equal(persisted.snapshotBaseUrl, "https://server-two.example/v1");
});
