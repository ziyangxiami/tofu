// Offline migration verification: no request leaves this process.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {resolve, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
import {webcrypto} from 'node:crypto';
import vm from 'node:vm';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const clone = value => JSON.parse(JSON.stringify(value));
const durable = new Map();
const localSetPayloads = [];
let sessionSetCalls = 0;
let failJournal = false;
const chrome = {storage: {
    local: {
        async get(key) {
            if (key === null) return Object.fromEntries([...durable].map(([name, value]) => [name, clone(value)]));
            return {[key]: durable.has(key) ? clone(durable.get(key)) : undefined};
        },
        async set(values) {
            if (failJournal) throw new Error('journal unavailable');
            localSetPayloads.push(clone(values));
            for (const [key, value] of Object.entries(values)) durable.set(key, clone(value));
        },
    },
    session: {
        async get() { return {}; },
        async set() { sessionSetCalls++; },
    },
}};
class CustomEvent extends Event { constructor(type, options = {}) { super(type); this.detail = options.detail; } }
const context = vm.createContext({chrome, URL, URLSearchParams, FormData, Blob, EventTarget, Event, CustomEvent,
    console: {log() {}, debug() {}, info() {}, warning() {}, warn() {}, error() {}}, setTimeout, clearTimeout});
const modules = new Map();
function synthetic(name, exports) {
    const module = new vm.SyntheticModule(Object.keys(exports), function () {
        for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
    }, {context, identifier: resolve(root, name)});
    modules.set(resolve(root, name), module);
}
const tableRows = new Map();
const versions = new Map();
const indexedVersionTables = new Set(['following', 'blacklist', 'note']);
function compareKeys(a, b) {
    if (a === b) return 0;
    return a < b ? -1 : 1;
}
function collection(items) {
    return {
        count: async () => items.length,
        filter: predicate => collection(items.filter(predicate)),
        offset: offset => collection(items.slice(offset)),
        limit: limit => collection(items.slice(0, limit)),
        toArray: async () => clone(items),
    };
}
function table(name) {
    const rows = () => [...(tableRows.get(name) || [])].sort((a, b) => compareKeys(a.id, b.id));
    return {
        schema: {
            primKey: {keyPath: 'id'},
            idxByName: indexedVersionTables.has(name) ? {version: {name: 'version'}} : {},
        },
        filter: predicate => collection(rows().filter(predicate)),
        where(field) {
            return {
                equals: value => collection(rows().filter(row => row[field] === value)),
                above: value => collection(rows().filter(row => compareKeys(row[field], value) > 0)),
            };
        },
        get: async key => versions.has(key) ? {table: key, version: versions.get(key)} : undefined,
    };
}
const db = {name: 'tofu[10]', table, open: async () => {}, close() {}};
const sourceAccount = {userId: 10, username: 'Source'};
const session = {userId: 20, username: 'Destination', cookies: {ck: 'private-test-token'}, userInfo: {id: 20}};
class FakeStorage {
    constructor() {
        this._local = this.local = db;
        this.global = {open: async () => {}, close() {}, account: {get: async () => sourceAccount}};
    }
}
class FakeJob {
    constructor() { this.tasks = []; }
    addTask(task) { this.tasks.push(task); }
    async checkin() { return clone(session); }
    toJSON() { return {tasks: this.tasks.map(task => task.toJSON())}; }
}
synthetic('storage.js', {default: FakeStorage});
synthetic('services/Job.js', {default: FakeJob});
synthetic('services/diagnostics.js', {recordDiagnostic: async () => {}, newDiagnosticRunId: () => 'migration-test'});
function create(name) {
    const filename = resolve(root, name);
    if (modules.has(filename)) return modules.get(filename);
    const module = new vm.SourceTextModule(readFileSync(filename, 'utf8'), {context, identifier: filename});
    modules.set(filename, module);
    for (const specifier of module.dependencySpecifiers) create(resolve(dirname(filename), specifier));
    return module;
}
const serviceModule = create('service.js');
const deserializer = create('services/task_deserialize.js');
await serviceModule.link((specifier, referencing) => modules.get(resolve(dirname(referencing.identifier), specifier)));
await serviceModule.evaluate();
await deserializer.link((specifier, referencing) => modules.get(resolve(dirname(referencing.identifier), specifier)));
await deserializer.evaluate();
const Service = serviceModule.namespace.default;
const Task = modules.get(resolve(root, 'services/Task.js')).namespace.default;
const Draft = modules.get(resolve(root, 'vendor/draft.js')).namespace.default;
const service = new Service();
service.saveState = async () => {};
service.start = async () => {};
const logger = {info() {}, error() {}, warning() {}, debug() {}};
let cases = 0;
async function check(name, run) {
    durable.clear(); localSetPayloads.length = 0; sessionSetCalls = 0; failJournal = false; tableRows.clear(); versions.clear();
    await run(); cases++; console.log(`ok ${cases} - ${name}`);
}
const fixtures = {
    follow: {table: 'following', row: {id: 1, user: {id: 99}}},
    blacklist: {table: 'blacklist', row: {id: 1, user: {id: 99}}},
    interest: {table: 'interest', row: {id: 1, type: 'book', subject: 30, status: 'done', interest: {comment: 'Original'}}},
    note: {table: 'note', row: {id: 1, note: {title: 'Note', fulltext: '<p>Original text</p>'}}},
    review: {table: 'review', row: {id: 1, subject: 30, review: {title: 'Review', fulltext: `<p>${'Original text '.repeat(15)}</p>`}}},
    annotation: {table: 'annotation', row: {id: 1, subject: 30, annotation: {fulltext: '<p>Original annotation text</p>'}}},
};
async function migration(name, fetch, {checkpoint, version = 2} = {}) {
    const fixture = fixtures[name];
    const Type = modules.get(resolve(root, `tasks/migrate/${name}.js`)).namespace.default;
    versions.set(fixture.table, version);
    tableRows.set(fixture.table, [{...clone(fixture.row), version}, {...clone(fixture.row), id: 9, version: 1}]);
    const task = new Type();
    task.init(fetch, logger, 77, clone(session), db, {id: 20}, false);
    task.checkpoint = checkpoint || {kind: 'migration-v1', sourceUserId: 10, destinationUserId: 20, sourceVersion: 2, receipts: {}};
    task.saveCheckpoint = async () => {};
    return task;
}
const ok = result => ({status: 200, json: async () => clone(result)});
await check('Draft converts real worker parser text, formatting, links, and images', async () => {
    const html = Task.parseHTML('<p>Hello <strong>world</strong><a href="https://example.org/">link</a><img src="https://img.doubanio.com/a.jpg" alt="Caption"></p><span>tail</span><script>privateScript()</script>');
    const draft = new Draft().feed(html.querySelector('body'));
    assert(draft.count() > 10);
    const content = draft.toArray();
    assert(content.blocks.map(row => row.text).join('').includes('Hello worldlink'));
    assert(!content.blocks.map(row => row.text).join('').includes('privateScript'));
    assert(content.blocks.some(row => row.inlineStyleRanges.some(range => range.style === 'BOLD')));
    assert(Object.values(content.entityMap).some(entity => entity.type === 'LINK' && entity.data.url === 'https://example.org/'));
    assert(Object.values(content.entityMap).some(entity => entity.type === 'IMAGE' && entity.data.src === 'https://img.doubanio.com/a.jpg'));
});
for (const name of Object.keys(fixtures)) {
    await check(`${name}: published snapshot only; pending precedes request; confirmed rows never replay`, async () => {
        let requests = 0;
        const prefix = `migrationReceipts:10:20:${fixtures[name].table}:2:`;
        const task = await migration(name, async url => {
            requests++;
            const entries = [...durable.entries()].filter(([key]) => key.startsWith(prefix));
            assert.equal(entries.length, 1, 'per-item receipt key must be written before remote request');
            assert.equal(entries[0][1], 'pending');
            if (url.includes('/annotation/write')) return {status: 200, text: async () => '<form id="review-editor-form"><input name="nid" value="501"></form>'};
            return ok(name === 'note' ? {id: 501} : {r: 0, result: true});
        });
        await task.run();
        assert.equal(task.total, 1, 'old snapshot rows must not be migrated');
        assert.equal(task.completion, 1);
        const entries = [...durable.entries()].filter(([key]) => key.startsWith(prefix));
        assert.equal(entries.length, 1);
        assert.equal(entries[0][1], 'confirmed');
        assert.deepEqual(JSON.parse(JSON.stringify(task.toJSON().checkpoint.receipts)), {});
        const sent = requests;
        const fresh = await migration(name, async () => { throw new Error('confirmed receipt must prevent replay'); });
        await fresh.run();
        assert.equal(fresh.completion, 1);
        assert.equal(requests, sent);
    });
}
await check('network ambiguity survives new jobs and never repeats a write', async () => {
    let requests = 0;
    const task = await migration('follow', async () => { requests++; throw new Error('connection lost'); });
    await assert.rejects(() => task.run(), /connection lost/);
    const restored = deserializer.namespace.taskFromJSON(JSON.parse(JSON.stringify(task)), null, logger, db);
    restored.init(async () => { requests++; return ok({result: true}); }, logger, 77, clone(session), db, {}, false);
    restored.saveCheckpoint = async () => {};
    await assert.rejects(() => restored.run(), /尚未确认/);
    const fresh = await migration('follow', async () => { requests++; return ok({result: true}); });
    await assert.rejects(() => fresh.run(), /尚未确认/);
    assert.equal(requests, 1);
});
await check('a newer backup version cannot bypass an older pending migration', async () => {
    let requests = 0;
    const first = await migration('follow', async () => { requests++; throw new Error('connection lost'); });
    await assert.rejects(() => first.run(), /connection lost/);
    const newer = await migration('follow', async () => { requests++; return ok({result: true}); }, {
        version: 3,
        checkpoint: {kind: 'migration-v1', sourceUserId: 10, destinationUserId: 20, sourceVersion: 3, receipts: {}},
    });
    await assert.rejects(() => newer.run(), /尚未确认/);
    assert.equal(requests, 1);
    assert(![...durable.keys()].some(key => key.startsWith('migrationReceipts:10:20:following:3')));
});
await check('confirmed receipts remain version scoped and unrelated pending writes do not block', async () => {
    let requests = 0;
    const send = async () => { requests++; return ok({result: true}); };
    await (await migration('follow', send)).run();
    durable.set('migrationReceipts:10:21:following:2', {99: 'pending'});
    durable.set('migrationReceipts:10:20:blacklist:2', {99: 'pending'});
    durable.set('migrationReceipts:10:21:following:2:99', 'pending');
    durable.set('migrationReceipts:10:20:blacklist:2:99', 'pending');
    const newer = await migration('follow', send, {
        version: 3,
        checkpoint: {kind: 'migration-v1', sourceUserId: 10, destinationUserId: 20, sourceVersion: 3, receipts: {}},
    });
    await newer.run();
    assert.equal(requests, 2);
    assert.equal(newer.completion, 1);
});
for (const response of [ok({}), ok({result: false}), ok({r: 0, error: 'rejected'}),
    ok({result: true, code: 403}), ok({r: 0, result: false}),
    {status: 403}, {status: 200, json: async () => { throw new Error('HTML'); }}]) {
    await check('unconfirmed or failed API result cannot report success or replay', async () => {
        const task = await migration('follow', async () => response);
        await assert.rejects(() => task.run());
        assert.equal(task.completion, 0);
        assert.equal(durable.size, 1);
        assert([...durable.values()].every(value => value === 'pending'));
    });
}
await check('journal persistence failure sends no write', async () => {
    let sent = 0;
    const task = await migration('follow', async () => { sent++; return ok({result: true}); });
    failJournal = true;
    await assert.rejects(() => task.run(), /journal unavailable/);
    assert.equal(sent, 0);
});
await check('source version and destination identity must match preview', async () => {
    let sent = 0;
    const task = await migration('follow', async () => { sent++; return ok({result: true}); });
    task.session.userId = 21;
    await assert.rejects(() => task.run(), /账号与确认时不一致/);
    task.session.userId = 20;
    versions.set('following', 3);
    await assert.rejects(() => task.run(), /版本已改变/);
    assert.equal(sent, 0);
});
await check('preview shows concrete source, destination, counts; registration preserves binding', async () => {
    for (const [name, fixture] of Object.entries(fixtures)) await migration(name, async () => {});
    const tasks = Object.keys(fixtures).map(name => ({name: `migrate/${name}`}));
    const plan = await service.previewMigration(10, tasks);
    assert.equal(plan.sourceUserId, 10);
    assert.equal(plan.destinationUserId, 20);
    assert.equal(plan.selections.length, 6);
    assert(plan.selections.every(item => item.count === 1));
    assert(!JSON.stringify(plan).includes('private-test-token'));
    const result = await service.createJob(null, 10, tasks, false, plan);
    assert.equal(result.tasks.length, 6);
    for (const task of result.tasks) {
        assert.equal(task.checkpoint.destinationUserId, 20);
        assert.equal(task.checkpoint.sourceVersion, 2);
    }
});
await check('missing preview, mixed/offline migrations and duplicate selections rejected before queue', async () => {
    const before = service._jobQueue.length;
    await assert.rejects(() => service.createJob(null, 10, [{name: 'migrate/follow'}]), /预览/);
    await assert.rejects(() => service.createJob(null, 10, [{name: 'migrate/follow'}, {name: 'note'}]), /不能/);
    await assert.rejects(() => service.createJob(null, 10, [{name: 'migrate/follow'}], true), /不能/);
    await assert.rejects(() => service.createJob(null, null, [{name: 'note'}, {name: 'NOTE'}]), /重复/);
    assert.equal(service._jobQueue.length, before);
});
await check('interest migration supports podcast listened and subscribed rows via ilmen endpoint', async () => {
    const Type = modules.get(resolve(root, 'tasks/migrate/interest.js')).namespace.default;
    const calls = [];
    versions.set('interest', 2);
    tableRows.set('interest', [
        {id: 1, type: 'podcast', subject: 36692767, status: 'done', version: 2, interest: {rating: {value: 5}, comment: '好听'}},
        {id: 2, type: 'podcast', subject: 36729578, status: 'mark', version: 2, interest: {subscribed: true, comment: ''}},
    ]);
    const task = new Type();
    task.init(async (url, opts) => {
        calls.push({url, body: opts?.body});
        return ok({r: 0, result: true});
    }, logger, 78, clone(session), db, {id: 20}, false);
    task.checkpoint = {kind: 'migration-v1', sourceUserId: 10, destinationUserId: 20, sourceVersion: 2, receipts: {}};
    task.saveCheckpoint = async () => {};
    await task.run();
    assert.equal(task.completion, 2);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, 'https://www.douban.com/j/ilmen/thing/36692767/interest');
    assert.equal(calls[1].url, 'https://www.douban.com/j/ilmen/thing/36729578/interest');
    assert.equal(durable.get('migrationReceipts:10:20:interest:2:podcast:36692767'), 'confirmed');
    assert.equal(durable.get('migrationReceipts:10:20:interest:2:podcast:36729578'), 'confirmed');
});
await check('legacy map-shaped journals remain compatible for confirmed skip, pending block, and corruption checks', async () => {
    durable.set('migrationReceipts:10:20:following:2', {99: 'confirmed'});
    const skipped = await migration('follow', async () => { throw new Error('legacy confirmed must skip replay'); });
    await skipped.run();
    assert.equal(skipped.completion, 1);

    durable.clear();
    durable.set('migrationReceipts:10:20:following:2', {99: 'pending'});
    const blockedSame = await migration('follow', async () => { throw new Error('legacy pending must block'); });
    await assert.rejects(() => blockedSame.run(), /尚未确认/);
    const blockedNewer = await migration('follow', async () => { throw new Error('legacy pending must block newer'); }, {
        version: 3,
        checkpoint: {kind: 'migration-v1', sourceUserId: 10, destinationUserId: 20, sourceVersion: 3, receipts: {}},
    });
    await assert.rejects(() => blockedNewer.run(), /尚未确认/);

    durable.clear();
    durable.set('migrationReceipts:10:20:following:2', {99: 'bogus'});
    const corruptLegacy = await migration('follow', async () => ok({result: true}));
    await assert.rejects(() => corruptLegacy.run(), /回执损坏/);

    durable.clear();
    durable.set('migrationReceipts:10:20:following:2:99', 'bogus');
    const corruptPerItem = await migration('follow', async () => ok({result: true}));
    await assert.rejects(() => corruptPerItem.run(), /回执损坏/);
});
await check('writeOnce uses constant-size local storage payloads and zero per-item session writes', async () => {
    const Type = modules.get(resolve(root, 'tasks/migrate/follow.js')).namespace.default;
    const count = 40;
    versions.set('following', 2);
    tableRows.set('following', Array.from({length: count}, (_, i) => ({id: i + 1, version: 2, user: {id: 1000 + i}})));
    const task = new Type();
    task.init(async () => ok({r: 0, result: true}), logger, 79, clone(session), db, {id: 20}, false);
    task.checkpoint = {kind: 'migration-v1', sourceUserId: 10, destinationUserId: 20, sourceVersion: 2, receipts: {}};
    let saveCheckpointCalls = 0;
    task.saveCheckpoint = async () => {
        saveCheckpointCalls++;
        await chrome.storage.session.set({serviceState: task.toJSON()});
    };
    await task.run();
    assert.equal(task.completion, count);
    assert.equal(saveCheckpointCalls, 0, 'writeOnce must not trigger per-item saveCheckpoint calls');
    assert.equal(sessionSetCalls, 0, 'writeOnce must not trigger per-item chrome.storage.session.set calls');
    assert.equal(localSetPayloads.length, count * 2);
    const payloadSizes = localSetPayloads.map(payload => Buffer.byteLength(JSON.stringify(payload), 'utf8'));
    assert(localSetPayloads.every(payload => Object.keys(payload).length === 1), 'each local.set must write a single receipt key');
    assert(Math.max(...payloadSizes) <= 100, `expected constant-size local payload, got max ${Math.max(...payloadSizes)} bytes`);
    assert.deepEqual(JSON.parse(JSON.stringify(task.toJSON().checkpoint.receipts)), {});
});
await check('confirm persistence failure reverts in-memory receipt to pending and leaves local pending', async () => {
    let sent = 0;
    const task = await migration('follow', async () => {
        sent++;
        failJournal = true;
        return ok({r: 0, result: true});
    });
    await assert.rejects(() => task.run(), /journal unavailable/);
    assert.equal(sent, 1);
    assert.equal(task._receipts['99'], 'pending');
    assert.equal(durable.get('migrationReceipts:10:20:following:2:99'), 'pending');
    failJournal = false;
    const retry = await migration('follow', async () => { sent++; return ok({r: 0, result: true}); });
    await assert.rejects(() => retry.run(), /尚未确认/);
    assert.equal(sent, 1);
});
await check('fake-indexeddb: multi-page keyset paging, ordering, checkpoint resume, and count parity', async () => {
    const require = createRequire(import.meta.url);
    let idb;
    try {
        idb = process.env.TOFU_TEST_DEPS ? require(resolve(process.env.TOFU_TEST_DEPS, 'fake-indexeddb')) : require('fake-indexeddb');
    } catch (error) {
        throw new Error('Missing IndexedDB test dependency. Run: npm install --prefix extension/tests --ignore-scripts', {cause: error});
    }
    const idbContext = vm.createContext({
        chrome, URL, URLSearchParams, FormData, Blob, TextEncoder, TextDecoder, EventTarget, Event, CustomEvent, Request,
        crypto: webcrypto,
        console: {log() {}, debug() {}, info() {}, warning() {}, warn() {}, error() {}},
        setTimeout, clearTimeout, queueMicrotask, structuredClone,
        indexedDB: new idb.IDBFactory(), IDBKeyRange: idb.IDBKeyRange,
    });
    idbContext.self = idbContext;
    const idbModules = new Map();
    function syntheticIdb(name, exports) {
        const mod = new vm.SyntheticModule(Object.keys(exports), function () {
            for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
        }, {context: idbContext, identifier: resolve(root, name)});
        idbModules.set(resolve(root, name), mod);
    }
    syntheticIdb('services/Job.js', {default: FakeJob});
    syntheticIdb('services/diagnostics.js', {recordDiagnostic: async () => {}, newDiagnosticRunId: () => 'migration-idb-test'});
    function createIdb(name) {
        const filename = resolve(root, name);
        if (idbModules.has(filename)) return idbModules.get(filename);
        const mod = new vm.SourceTextModule(readFileSync(filename, 'utf8'), {context: idbContext, identifier: filename});
        idbModules.set(filename, mod);
        for (const specifier of mod.dependencySpecifiers) createIdb(resolve(dirname(filename), specifier));
        return mod;
    }
    const idbServiceMod = createIdb('service.js');
    await idbServiceMod.link((specifier, referencing) => idbModules.get(resolve(dirname(referencing.identifier), specifier)));
    await idbServiceMod.evaluate();
    const IdbService = idbServiceMod.namespace.default;
    const IdbStorage = idbModules.get(resolve(root, 'storage.js')).namespace.default;
    const {countVersionRows} = idbModules.get(resolve(root, 'tasks/migrate/MigrationTask.js')).namespace;
    const IdbMigrateFollow = idbModules.get(resolve(root, 'tasks/migrate/follow.js')).namespace.default;
    const IdbMigrateReview = idbModules.get(resolve(root, 'tasks/migrate/review.js')).namespace.default;
    const IdbMigrateNote = idbModules.get(resolve(root, 'tasks/migrate/note.js')).namespace.default;

    const storage = new IdbStorage(10);
    await storage.global.open();
    await storage.global.account.put({userId: 10, username: 'Source'});
    await storage.local.open();
    const localDb = storage.local;

    // Seed all 6 migration tables with >100 matching rows on following & review, plus mixed stale versions
    const followRows = [];
    for (let i = 1; i <= 260; i++) {
        followRows.push({id: i, version: i % 5 === 0 ? 1 : 2, user: {id: 1000 + i}});
    }
    await localDb.following.bulkPut(followRows);
    await localDb.blacklist.bulkPut([
        {id: 1, version: 2, user: {id: 2001}},
        {id: 2, version: 1, user: {id: 2002}},
        {id: 3, version: 2, user: {id: 2003}},
    ]);
    // Include falsy/zero and string keys on note (manual primary key) to exercise hasLastKey
    await localDb.note.bulkPut([
        {id: 0, version: 2, note: {title: 'Zero', fulltext: '<p>Zero note text</p>'}},
        {id: 1, version: 1, note: {title: 'Old', fulltext: '<p>Old note text</p>'}},
        {id: 'a-key', version: 2, note: {title: 'Str', fulltext: '<p>String key note</p>'}},
    ]);
    const reviewRows = [];
    for (let i = 1; i <= 230; i++) {
        reviewRows.push({
            id: i, type: 'book', subject: 3000 + i, version: i % 4 === 0 ? 1 : 2,
            review: {title: `Review ${i}`, fulltext: `<p>${'Original text '.repeat(15)}</p>`},
        });
    }
    await localDb.review.bulkPut(reviewRows);
    await localDb.interest.bulkPut([
        {id: 1, type: 'book', subject: 4001, status: 'done', version: 2, interest: {comment: 'A'}},
        {id: 2, type: 'book', subject: 4002, status: 'done', version: 1, interest: {comment: 'B'}},
    ]);
    await localDb.annotation.bulkPut([
        {id: 1, subject: 5001, version: 2, annotation: {fulltext: '<p>Annotation 1</p>'}},
        {id: 2, subject: 5002, version: 2, annotation: {fulltext: '<p>Annotation 2</p>'}},
        {id: 3, subject: 5003, version: 1, annotation: {fulltext: '<p>Old annotation</p>'}},
    ]);
    for (const tableName of ['following', 'blacklist', 'note', 'review', 'interest', 'annotation']) {
        await localDb.table('version').put({table: tableName, version: 2});
    }

    // 1. Count parity across indexed (following, blacklist, note) and fallback (review, interest, annotation) tables
    const expectedCounts = {};
    for (const tableName of ['following', 'blacklist', 'note', 'review', 'interest', 'annotation']) {
        const tbl = localDb.table(tableName);
        const indexedCount = await countVersionRows(tbl, 2);
        const filterCount = await tbl.filter(row => row.version === 2).count();
        assert.equal(indexedCount, filterCount, `count parity mismatch for ${tableName}`);
        expectedCounts[tableName] = filterCount;
    }
    assert.equal(expectedCounts.following, 208);
    assert.equal(expectedCounts.review, 173);
    assert.equal(expectedCounts.note, 2);

    // Verify Service.previewMigration() returns exact counts via real Storage + fake-indexeddb
    const idbService = new IdbService();
    const previewPlan = await idbService.previewMigration(10, Object.keys(fixtures).map(name => ({name: `migrate/${name}`})));
    for (const sel of previewPlan.selections) {
        assert.equal(sel.count, expectedCounts[sel.table], `previewMigration count mismatch for ${sel.table}`);
    }

    // 2. Multi-page keyset iteration & ordering on indexed table (following: 208 rows across 3 pages)
    const expectedFollowIds = followRows.filter(row => row.version === 2).map(row => row.id);
    const seenFollowIds = [];
    const followTask = new IdbMigrateFollow();
    followTask.init(async (_url, opts) => {
        const uid = Number(opts.body.get('people'));
        seenFollowIds.push(uid - 1000);
        return ok({result: true});
    }, logger, 90, clone(session), localDb, {id: 20}, false);
    followTask.checkpoint = {kind: 'migration-v1', sourceUserId: 10, destinationUserId: 20, sourceVersion: 2, receipts: {}};
    followTask.saveCheckpoint = async () => {};
    await followTask.run();
    assert.equal(followTask.total, 208);
    assert.equal(followTask.completion, 208);
    assert.deepEqual(seenFollowIds, expectedFollowIds);

    // 3. Checkpoint resume across pages on unindexed fallback table (review: 173 rows across 2 pages)
    const expectedReviewIds = reviewRows.filter(row => row.version === 2).map(row => row.id);
    const preConfirmed = Object.fromEntries(expectedReviewIds.slice(0, 125).map(id => [String(id), 'confirmed']));
    const resumedReviewIds = [];
    const reviewTask = new IdbMigrateReview();
    reviewTask.init(async () => ok({r: 0, result: true}), logger, 91, clone(session), localDb, {id: 20}, false);
    reviewTask.checkpoint = {kind: 'migration-v1', sourceUserId: 10, destinationUserId: 20, sourceVersion: 2, receipts: {...preConfirmed}};
    reviewTask.saveCheckpoint = async () => {};
    const origWriteOnce = reviewTask.writeOnce.bind(reviewTask);
    reviewTask.writeOnce = async (key, op, isSuccess) => {
        const wasConfirmed = reviewTask.checkpoint.receipts[String(key)] === 'confirmed';
        await origWriteOnce(key, op, isSuccess);
        if (!wasConfirmed) resumedReviewIds.push(Number(key));
    };
    await reviewTask.run();
    assert.equal(reviewTask.total, 173);
    assert.equal(reviewTask.completion, 173);
    assert.deepEqual(resumedReviewIds, expectedReviewIds.slice(125));

    // 4. Falsy (0) and string primary keys are never skipped (note)
    const noteTask = new IdbMigrateNote();
    noteTask.init(async () => ok({id: 501}), logger, 92, clone(session), localDb, {id: 20}, false);
    noteTask.checkpoint = {kind: 'migration-v1', sourceUserId: 10, destinationUserId: 20, sourceVersion: 2, receipts: {}};
    noteTask.saveCheckpoint = async () => {};
    const yieldedNoteIds = [];
    for await (const row of noteTask.rows()) yieldedNoteIds.push(row.id);
    assert.deepEqual(clone(yieldedNoteIds), [0, 'a-key']);

    // 5. Mid-migration row deletion throws TaskError instead of silently truncating
    const deletingTask = new IdbMigrateFollow();
    deletingTask.init(async () => ok({result: true}), logger, 93, clone(session), localDb, {id: 20}, false);
    deletingTask.checkpoint = {kind: 'migration-v1', sourceUserId: 10, destinationUserId: 20, sourceVersion: 2, receipts: {}};
    deletingTask.saveCheckpoint = async () => {};
    await assert.rejects(async () => {
        let count = 0;
        for await (const _row of deletingTask.rows()) {
            count++;
            if (count === 100) await localDb.following.where('id').above(150).delete();
        }
    }, /来源备份内容发生变化/);

    storage.global.close();
    localDb.close();
});
console.log(`migration regression: ${cases} cases passed; no live writes`);
