// Run with: node --experimental-vm-modules extension/tests/indexed-pagination-regression.mjs
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
import vm from 'node:vm';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
let idb;
try {
    idb = process.env.TOFU_TEST_DEPS ? require(resolve(process.env.TOFU_TEST_DEPS, 'fake-indexeddb')) : require('fake-indexeddb');
} catch (error) {
    throw new Error('Missing IndexedDB test dependency. Run: npm install --prefix extension/tests --ignore-scripts', {cause: error});
}

const copy = value => JSON.parse(JSON.stringify(value));

function makeDomNode(html = '') {
    const attrs = {};
    const classes = new Set();
    const children = [];
    const fields = {};
    const node = {
        html,
        attrs,
        classes,
        children,
        fields,
        find(selector) {
            if (!fields[selector]) {
                fields[selector] = makeDomNode(selector);
            }
            return fields[selector];
        },
        text(value) {
            if (value === undefined) return this._text || '';
            this._text = String(value);
            return this;
        },
        attr(name, value) {
            if (value === undefined) return attrs[name];
            attrs[name] = value;
            return this;
        },
        click() { return this; },
        off() { return this; },
        on() { return this; },
        parent() { return this; },
        parents() { return this; },
        data() { return this; },
        removeClass(name) { classes.delete(name); return this; },
        addClass(name) { classes.add(name); return this; },
        appendTo(container) { container.items.push(this); return this; },
    };
    return node;
}

const context = vm.createContext({
    console, URL, Blob, TextEncoder, TextDecoder, Event, EventTarget,
    setTimeout, clearTimeout, queueMicrotask, structuredClone,
    indexedDB: new idb.IDBFactory(),
    IDBKeyRange: idb.IDBKeyRange,
    navigator: {userAgent: 'Chrome'},
    location: {search: '?501'},
    document: {querySelector: () => null},
    $: html => makeDomNode(html),
});
context.self = context;

const modules = new Map();
function loadModule(filename, transform = null) {
    if (modules.has(filename)) return modules.get(filename);
    let code = readFileSync(filename, 'utf8');
    if (transform) code = transform(code);
    const mod = new vm.SourceTextModule(code, {context, identifier: filename});
    modules.set(filename, mod);
    return mod;
}

const dexieMod = loadModule(resolve(root, 'vendor/dexie.js'));
const idbIoMod = loadModule(resolve(root, 'vendor/IDBExportImport.js'));
const fflateMod = loadModule(resolve(root, 'vendor/fflate.js'));
const storageMod = loadModule(resolve(root, 'storage.js'));
const exporterMod = loadModule(resolve(root, 'exporter.js'));
const unusedMod = new vm.SyntheticModule(['default'], function () { this.setExport('default', {}); }, {context});
const explorerMod = loadModule(resolve(root, 'explorer.js'), code =>
    code.split('\nlet tab = TabPanel.render();')[0] + '\nexport {Note, Interest};'
);

const linkMap = (specifier, referring) => {
    const resolved = resolve(dirname(referring.identifier), specifier);
    if (resolved === resolve(root, 'vendor/dexie.js')) return dexieMod;
    if (resolved === resolve(root, 'vendor/IDBExportImport.js')) return idbIoMod;
    if (resolved === resolve(root, 'vendor/fflate.js')) return fflateMod;
    if (resolved === resolve(root, 'storage.js')) return storageMod;
    if (resolved === resolve(root, 'exporter.js')) return exporterMod;
    return unusedMod;
};

await storageMod.link(linkMap);
await storageMod.evaluate();
await explorerMod.link(linkMap);
await explorerMod.evaluate();

const Dexie = dexieMod.namespace.default;
const fflate = fflateMod.namespace;
const Storage = storageMod.namespace.default;
const {Note, Interest} = explorerMod.namespace;

let cases = 0;
async function check(name, fn) {
    await fn();
    cases++;
    console.log(`indexed-pagination ${cases}: ${name}`);
}

function expectedNoteOrder(rows) {
    return [...rows].sort((a, b) => {
        const cmp = String(b.note?.create_time || '').localeCompare(String(a.note?.create_time || ''));
        return cmp !== 0 ? cmp : (Number(b.id) - Number(a.id));
    }).map(r => r.note.title);
}

function expectedPodcastOrder(rows) {
    return rows
        .filter(r => r.type === 'podcast' && (r.status === 'mark' || r.interest?.subscribed))
        .sort((a, b) => {
            const tA = String(a.interest?.subscribe_time || a.interest?.create_time || '');
            const tB = String(b.interest?.subscribe_time || b.interest?.create_time || '');
            const cmp = tB.localeCompare(tA);
            return cmp !== 0 ? cmp : (Number(b.id) - Number(a.id));
        })
        .map(r => r.interest.subject.title);
}

async function runNoteLoad(userId, page, pageSize, knownTotal) {
    const container = {items: []};
    const panel = new Note(container, page, pageSize);
    panel.userId = userId;
    const total = await panel.load(knownTotal);
    return {total, titles: container.items.map(item => item.find('.title').text())};
}

async function runPodcastLoad(userId, page, pageSize, knownTotal) {
    const container = {items: [], querySelector: () => ({querySelector: () => ({classList: {add() {}, remove() {}}})})};
    const panel = new Interest(container, page, pageSize);
    panel.container = container;
    panel.userId = userId;
    panel.type = 'podcast';
    panel.status = 'mark';
    const total = await panel.load(knownTotal);
    return {total, titles: container.items.map(item => item.find('.title').text())};
}

await check('Note.load() preserves exact sort parity, ties, missing timestamps, and pagination', async () => {
    const userId = 501;
    const storage = new Storage(userId);
    await storage.local.open();
    const rows = [
        {id: 10, version: 1, note: {title: 'note-mid-10', url: 'https://example.com/10', create_time: '2025-05-01 10:00:00', comments_count: 1, read_count: 2, abstract: 'a'}},
        {id: 25, version: 1, note: {title: 'note-mid-25', url: 'https://example.com/25', create_time: '2025-05-01 10:00:00', comments_count: 1, read_count: 2, abstract: 'b'}},
        {id: 3, version: 1, note: {title: 'note-newest', url: 'https://example.com/3', create_time: '2026-01-15 08:30:00', comments_count: 0, read_count: 5, abstract: 'c'}},
        {id: 7, version: 1, note: {title: 'note-missing-7', url: 'https://example.com/7', create_time: '', comments_count: 0, read_count: 0, abstract: 'd'}},
        {id: 12, version: 1, note: {title: 'note-null-12', url: 'https://example.com/12', create_time: null, comments_count: 0, read_count: 0, abstract: 'e'}},
        {id: 2, version: 1, note: {title: 'note-undef-2', url: 'https://example.com/2', comments_count: 0, read_count: 0, abstract: 'f'}},
        {id: 18, version: 1, note: {title: 'note-old', url: 'https://example.com/18', create_time: '2024-12-31 23:59:59', comments_count: 0, read_count: 0, abstract: 'g'}},
    ];
    await storage.local.note.bulkPut(rows);
    await storage.local.table('version').put({table: 'note', version: 1});
    storage.local.close();

    const expected = expectedNoteOrder(rows);
    const page1 = await runNoteLoad(userId, 1, 3);
    const page2 = await runNoteLoad(userId, 2, 3, page1.total);
    const page3 = await runNoteLoad(userId, 3, 3, page1.total);
    assert.equal(page1.total, rows.length);
    assert.deepEqual(copy([...page1.titles, ...page2.titles, ...page3.titles]), expected);
    assert.deepEqual(copy(page1.titles), ['note-newest', 'note-mid-25', 'note-mid-10']);
    assert.deepEqual(copy(page2.titles), ['note-old', 'note-null-12', 'note-missing-7']);
    assert.deepEqual(copy(page3.titles), ['note-undef-2']);

    // Verify note updating hook refreshes sortTime on both put() and dotted update().
    const storageUpdate = new Storage(userId);
    await storageUpdate.local.open();
    await storageUpdate.local.note.put({
        id: 18, version: 2,
        note: {title: 'note-old', url: 'https://example.com/18', create_time: '2026-06-01 00:00:00', comments_count: 0, read_count: 0, abstract: 'g'},
    });
    assert.equal((await storageUpdate.local.note.get(18)).sortTime, '2026-06-01 00:00:00');
    await storageUpdate.local.note.update(2, {'note.create_time': '2026-07-01 00:00:00'});
    assert.equal((await storageUpdate.local.note.get(2)).sortTime, '2026-07-01 00:00:00');
    storageUpdate.local.close();

    const updatedPage1 = await runNoteLoad(userId, 1, 3);
    assert.deepEqual(copy(updatedPage1.titles), ['note-undef-2', 'note-old', 'note-newest']);
});

await check('Interest.load() podcast/mark preserves sort parity, sparse index, and subscribed transitions', async () => {
    const userId = 502;
    const storage = new Storage(userId);
    await storage.local.open();
    const rows = [
        {id: 1, subject: 1001, version: 1, type: 'podcast', status: 'mark', interest: {subscribe_time: '2025-06-01 12:00:00', create_time: '2025-01-01 00:00:00', subject: {title: 'pod-mark-sub'}}},
        {id: 2, subject: 1002, version: 1, type: 'podcast', status: 'done', interest: {subscribed: true, subscribe_time: '2025-06-01 12:00:00', create_time: '2025-02-01 00:00:00', subject: {title: 'pod-done-sub-tie'}}},
        {id: 3, subject: 1003, version: 1, type: 'podcast', status: 'done', interest: {subscribed: false, subscribe_time: '2026-01-01 00:00:00', create_time: '2026-01-01 00:00:00', subject: {title: 'pod-done-unsub'}}},
        {id: 4, subject: 1004, version: 1, type: 'podcast', status: 'mark', interest: {create_time: '2025-07-10 09:00:00', subject: {title: 'pod-mark-fallback'}}},
        {id: 5, subject: 1005, version: 1, type: 'podcast', status: 'done', interest: {subscribed: true, subject: {title: 'pod-done-missing-time'}}},
        {id: 6, subject: 1006, version: 1, type: 'movie', status: 'mark', interest: {create_time: '2026-09-01 00:00:00', subject: {title: 'movie-mark'}}},
    ];
    await storage.local.interest.bulkPut(rows);
    await storage.local.table('version').put({table: 'interest', version: 1});

    // Sparse index check: unsubscribed podcast and non-podcast must not carry podcast index fields.
    const unsubRow = copy(await storage.local.interest.get(3));
    const movieRow = copy(await storage.local.interest.get(6));
    assert.equal('podcastSub' in unsubRow, false);
    assert.equal('podcastSortTime' in unsubRow, false);
    assert.equal('podcastSub' in movieRow, false);
    assert.equal('podcastSortTime' in movieRow, false);
    storage.local.close();

    const expected = expectedPodcastOrder(rows);
    const p1 = await runPodcastLoad(userId, 1, 2);
    const p2 = await runPodcastLoad(userId, 2, 2, p1.total);
    assert.equal(p1.total, 4);
    assert.deepEqual(copy([...p1.titles, ...p2.titles]), expected);
    assert.deepEqual(copy(p1.titles), ['pod-mark-fallback', 'pod-done-sub-tie']);
    assert.deepEqual(copy(p2.titles), ['pod-mark-sub', 'pod-done-missing-time']);

    // Transition podcast/done subscribed: true -> false via put() and verify removal.
    const storage2 = new Storage(userId);
    await storage2.local.open();
    await storage2.local.interest.put({
        id: 2, subject: 1002, version: 2, type: 'podcast', status: 'done',
        interest: {subscribed: false, subscribe_time: '2025-06-01 12:00:00', create_time: '2025-02-01 00:00:00', subject: {title: 'pod-done-sub-tie'}},
    });
    const cleared = copy(await storage2.local.interest.get(2));
    assert.equal('podcastSub' in cleared, false, 'put() with subscribed:false must clear podcastSub');
    assert.equal('podcastSortTime' in cleared, false, 'put() with subscribed:false must clear podcastSortTime');

    // Transition podcast/done subscribed: false -> true via update() and verify addition.
    await storage2.local.interest.update(3, {'interest.subscribed': true});
    const added = copy(await storage2.local.interest.get(3));
    assert.equal(added.podcastSub, 1);
    assert.equal(added.podcastSortTime, '2026-01-01 00:00:00');

    // Transition podcast/done subscribed: true -> false via update() and verify removal.
    await storage2.local.interest.update(5, {'interest.subscribed': false});
    const clearedViaUpdate = copy(await storage2.local.interest.get(5));
    assert.equal('podcastSub' in clearedViaUpdate, false);
    assert.equal('podcastSortTime' in clearedViaUpdate, false);
    storage2.local.close();

    const afterTransitions = await runPodcastLoad(userId, 1, 10);
    assert.equal(afterTransitions.total, 3);
    assert.deepEqual(copy(afterTransitions.titles), ['pod-done-unsub', 'pod-mark-fallback', 'pod-mark-sub']);
});

await check('v4-to-v5 schema upgrade backfills existing note and interest rows', async () => {
    const userId = 503;
    const dbName = `tofu[${userId}]`;
    const v4 = new Dexie(dbName);
    v4.version(1).stores({
        status: 'id', following: '++id, version', follower: '++id, version', blacklist: '++id, version',
        review: 'id, type, [type+version]', note: 'id, version',
        interest: 'id, &subject, [type+status], [type+status+version]',
        album: 'id, version', photo: 'id, album, [album+version]',
        doulist: 'id, type, [type+version]', doulistItem: 'id, doulist, [doulist+version]',
        doumail: 'id, contact', doumailContact: 'id, rank', version: 'table, version',
    });
    v4.version(2).stores({files: '++id, &url'});
    v4.version(3).stores({annotation: 'id, subject, [subject+version]'});
    v4.version(4).stores({board: 'id'});
    await v4.open();
    await v4.note.bulkPut([
        {id: 1, version: 1, note: {title: 'legacy-old', url: 'https://example.com/1', create_time: '2023-01-01 00:00:00', comments_count: 0, read_count: 0, abstract: ''}},
        {id: 2, version: 1, note: {title: 'legacy-new', url: 'https://example.com/2', create_time: '2024-06-01 00:00:00', comments_count: 0, read_count: 0, abstract: ''}},
        {id: 3, version: 1, note: {title: 'legacy-empty', url: 'https://example.com/3', comments_count: 0, read_count: 0, abstract: ''}},
    ]);
    await v4.interest.bulkPut([
        {id: 11, subject: 2011, version: 1, type: 'podcast', status: 'mark', interest: {create_time: '2024-01-01', subject: {title: 'v4-mark'}}},
        {id: 12, subject: 2012, version: 1, type: 'podcast', status: 'done', interest: {subscribed: true, subscribe_time: '2024-05-01', subject: {title: 'v4-done-sub'}}},
        {id: 13, subject: 2013, version: 1, type: 'podcast', status: 'done', interest: {subscribed: false, create_time: '2025-01-01', subject: {title: 'v4-done-unsub'}}},
    ]);
    await v4.table('version').bulkPut([{table: 'note', version: 1}, {table: 'interest', version: 1}]);
    v4.close();

    // Opening via Storage upgrades v4 -> v5 and backfills derived fields.
    const storage = new Storage(userId);
    await storage.local.open();
    assert.equal(storage.local.verno, 5);
    assert.equal((await storage.local.note.get(2)).sortTime, '2024-06-01 00:00:00');
    assert.equal((await storage.local.note.get(3)).sortTime, '');
    assert.equal((await storage.local.interest.get(12)).podcastSub, 1);
    assert.equal((await storage.local.interest.get(12)).podcastSortTime, '2024-05-01');
    assert.equal('podcastSub' in copy(await storage.local.interest.get(13)), false);
    storage.local.close();

    const notes = await runNoteLoad(userId, 1, 10);
    assert.equal(notes.total, 3);
    assert.deepEqual(copy(notes.titles), ['legacy-new', 'legacy-old', 'legacy-empty']);

    const pods = await runPodcastLoad(userId, 1, 10);
    assert.equal(pods.total, 2);
    assert.deepEqual(copy(pods.titles), ['v4-done-sub', 'v4-mark']);
});

await check('Storage.restore() accepts v5 and v6 archives, backfills indexes, and rejects unsupported versions', async () => {
    const vmU8 = vm.runInContext('Uint8Array', context);
    const zipEntries = entries => new Promise((resolveZip, rejectZip) => {
        const input = Object.fromEntries(Object.entries(entries).map(([k, v]) => [k, new vmU8(fflate.strToU8(JSON.stringify(v)))]));
        fflate.zip(input, (err, data) => err ? rejectZip(err) : resolveZip(data));
    });

    const storage = new Storage();

    // Version 5 archive (no sortTime / podcastSub / podcastSortTime in rows).
    const v5Zip = await zipEntries({
        'database.json': {global: {version: 2}, local: {version: 5, files: ['tofu[601]']}},
        'tofu.json': {account: [{userId: 601, username: 'v5user'}], job: [{id: 1, userId: 601, created: 1000}]},
        'tofu[601].json': {
            note: [
                {id: 1, version: 1, note: {title: 'v5-old', url: 'https://example.com/1', create_time: '2024-01-01', comments_count: 0, read_count: 0, abstract: ''}},
                {id: 2, version: 1, note: {title: 'v5-new', url: 'https://example.com/2', create_time: '2025-01-01', comments_count: 0, read_count: 0, abstract: ''}},
            ],
            interest: [
                {id: 10, subject: 3010, version: 1, type: 'podcast', status: 'mark', interest: {subscribe_time: '2025-03-01', subject: {title: 'v5-pod-mark'}}},
                {id: 11, subject: 3011, version: 1, type: 'podcast', status: 'done', interest: {subscribed: true, create_time: '2025-04-01', subject: {title: 'v5-pod-done-sub'}}},
                {id: 12, subject: 3012, version: 1, type: 'podcast', status: 'done', interest: {subscribed: false, create_time: '2026-01-01', subject: {title: 'v5-pod-done-unsub'}}},
            ],
            version: [{table: 'note', version: 1}, {table: 'interest', version: 1}],
        },
    });
    const v5Result = await storage.restore(v5Zip, () => {});
    assert.equal(v5Result.successes.length, 1);
    assert.equal(v5Result.failures.length, 0);

    const restoredNotes = await runNoteLoad(601, 1, 10);
    assert.equal(restoredNotes.total, 2);
    assert.deepEqual(copy(restoredNotes.titles), ['v5-new', 'v5-old']);

    const restoredPods = await runPodcastLoad(601, 1, 10);
    assert.equal(restoredPods.total, 2);
    assert.deepEqual(copy(restoredPods.titles), ['v5-pod-done-sub', 'v5-pod-mark']);

    // Version 6 archive also succeeds.
    const v6Zip = await zipEntries({
        'database.json': {global: {version: 2}, local: {version: 6, files: ['tofu[602]']}},
        'tofu.json': {account: [{userId: 602, username: 'v6user'}], job: []},
        'tofu[602].json': {
            note: [{id: 1, version: 1, note: {title: 'v6-note', url: 'https://example.com/1', create_time: '2026-02-01', comments_count: 0, read_count: 0, abstract: ''}}],
            version: [{table: 'note', version: 1}],
        },
    });
    const v6Result = await storage.restore(v6Zip, () => {});
    assert.equal(v6Result.successes.length, 1);
    assert.equal(v6Result.failures.length, 0);
    assert.deepEqual(copy((await runNoteLoad(602, 1, 10)).titles), ['v6-note']);

    // Unsupported versions (4 and 7) must be rejected.
    for (const badVersion of [4, 7]) {
        const badZip = await zipEntries({
            'database.json': {global: {version: 2}, local: {version: badVersion, files: []}},
            'tofu.json': {account: [], job: []},
        });
        await assert.rejects(() => storage.restore(badZip, () => {}), /数据库版本不一致/);
    }
});

console.log(`Indexed pagination regression passed (${cases} checks).`);
