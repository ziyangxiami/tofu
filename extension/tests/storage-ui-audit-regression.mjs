// Run with: node --experimental-vm-modules extension/tests/storage-ui-audit-regression.mjs
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import vm from 'node:vm';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const source = name => readFileSync(resolve(root, name), 'utf8');
const context = vm.createContext({console, EventTarget, Event});
const importer = new vm.SourceTextModule(source('vendor/IDBExportImport.js'), {context});
await importer.link(() => { throw new Error('unexpected import'); });
await importer.evaluate();

function importFixture(tableNames, backup) {
    const writes = [];
    let transaction;
    const calls = [];
    importer.namespace.importFromJsonString({
        objectStoreNames: tableNames,
        transaction(names, mode) {
            assert.equal(mode, 'readwrite');
            transaction = {
                objectStore: name => ({add(row) { const request = {}; writes.push({name, row, request}); return request; }}),
                abort() { this.onabort({target: this}); },
            };
            return transaction;
        },
    }, JSON.stringify(backup), error => calls.push(error));
    return {writes, calls, transaction};
}

// A backup can omit stores added later. Only a committed transaction is success.
const restored = importFixture(['status', 'files', 'board'], {status: [{id: 1}], obsolete: [{id: 2}]});
assert.equal(restored.writes.length, 1);
assert.equal(restored.writes[0].name, 'status');
for (const {request} of restored.writes) request.onsuccess?.();
assert.equal(restored.calls.length, 0, 'request success must not report a committed restore');
restored.transaction.oncomplete();
assert.deepEqual(restored.calls, [null]);

// A transaction may abort after its last request succeeded; report one failure.
const aborted = importFixture(['status'], {status: [{id: 1}]});
aborted.writes[0].request.onsuccess?.();
aborted.transaction.error = new Error('commit failed');
aborted.transaction.onabort({target: aborted.transaction});
aborted.transaction.onerror({target: aborted.transaction});
assert.equal(aborted.calls.length, 1);
assert.match(aborted.calls[0].message, /commit failed/);
assert.equal(importFixture(['status'], {status: 'invalid'}).calls[0].name, 'TypeError');
assert.deepEqual(importFixture(['status'], {}).calls, [null]);

// importFromObject hoists transaction.objectStore(storeName) outside the row loop.
{
    let objectStoreLookups = 0;
    const writes = [];
    let tx;
    const calls = [];
    importer.namespace.importFromObject({
        objectStoreNames: ['status'],
        transaction(names, mode) {
            assert.equal(mode, 'readwrite');
            tx = {
                objectStore(name) {
                    objectStoreLookups++;
                    return {add(row) { writes.push({name, row}); return {}; }};
                },
                abort() { this.onabort({target: this}); },
            };
            return tx;
        },
    }, {status: [{id: 1}, {id: 2}, {id: 3}]}, error => calls.push(error));
    assert.equal(objectStoreLookups, 1, 'importFromObject must look up each object store once');
    assert.equal(writes.length, 3);
    tx.oncomplete();
    assert.deepEqual(calls, [null]);
}

// exportToObject uses getAll() when available, falls back to openCursor(), handles empty DBs, and guards callbacks.
{
    let getAllCalls = 0;
    let openCursorCalls = 0;
    const exportCalls = [];
    const requests = [];
    importer.namespace.exportToObject({
        objectStoreNames: ['status', 'version'],
        transaction(names, mode) {
            assert.equal(mode, 'readonly');
            return {
                objectStore(name) {
                    return {
                        getAll() {
                            getAllCalls++;
                            const req = {};
                            requests.push({name, req});
                            return req;
                        },
                        openCursor() {
                            openCursorCalls++;
                            throw new Error('openCursor should not be called when getAll is available');
                        },
                    };
                },
            };
        },
    }, (error, data) => exportCalls.push({error, data}));
    assert.equal(getAllCalls, 2);
    assert.equal(openCursorCalls, 0);
    requests[0].req.onsuccess({target: {result: [{id: 1}]}});
    requests[1].req.onsuccess({target: {result: [{table: 'status', version: 2}]}});
    assert.equal(exportCalls.length, 1);
    assert.equal(exportCalls[0].error, null);
    assert.deepEqual(JSON.parse(JSON.stringify(exportCalls[0].data)), {status: [{id: 1}], version: [{table: 'status', version: 2}]});

    // Fallback to openCursor() when store.getAll is unavailable.
    let cursorSteps = 0;
    const cursorCalls = [];
    importer.namespace.exportToObject({
        objectStoreNames: ['status'],
        transaction() {
            return {
                objectStore() {
                    return {
                        openCursor() {
                            const req = {};
                            queueMicrotask(() => {
                                const rows = [{id: 10}, {id: 20}];
                                let i = 0;
                                const step = () => {
                                    if (i < rows.length) {
                                        const value = rows[i++];
                                        req.onsuccess({target: {result: {value, continue() { cursorSteps++; step(); }}}});
                                    } else {
                                        req.onsuccess({target: {result: null}});
                                    }
                                };
                                step();
                            });
                            return req;
                        },
                    };
                },
            };
        },
    }, (error, data) => cursorCalls.push({error, data}));
    await new Promise(resolve => queueMicrotask(resolve));
    assert.equal(cursorSteps, 2);
    assert.equal(cursorCalls.length, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(cursorCalls[0].data)), {status: [{id: 10}, {id: 20}]});

    // Empty database exports {} cleanly (via both exportToObject and exportToJsonString).
    const emptyCalls = [];
    importer.namespace.exportToObject({objectStoreNames: []}, (error, data) => emptyCalls.push({error, data}));
    assert.equal(emptyCalls.length, 1);
    assert.equal(emptyCalls[0].error, null);
    assert.deepEqual(JSON.parse(JSON.stringify(emptyCalls[0].data)), {});
    const emptyJsonCalls = [];
    importer.namespace.exportToJsonString({objectStoreNames: []}, (error, json) => emptyJsonCalls.push({error, json}));
    assert.equal(emptyJsonCalls.length, 1);
    assert.equal(emptyJsonCalls[0].error, null);
    assert.equal(emptyJsonCalls[0].json, '{}');

    // Aborted/errored export transaction invokes callback only once.
    const abortExportCalls = [];
    let exportTx;
    importer.namespace.exportToObject({
        objectStoreNames: ['status'],
        transaction() {
            exportTx = {
                error: new Error('export aborted'),
                objectStore: () => ({getAll: () => ({})}),
            };
            return exportTx;
        },
    }, (error, data) => abortExportCalls.push({error, data}));
    exportTx.onabort({target: exportTx});
    exportTx.onerror({target: exportTx});
    assert.equal(abortExportCalls.length, 1);
    assert.match(abortExportCalls[0].error.message, /export aborted/);
    assert.equal(abortExportCalls[0].data, null);
}

const importedFiles = [];
const opened = [];
const closed = [];
const dexieModule = new vm.SyntheticModule(['default'], function () {
    this.setExport('default', class Dexie {
        static async getDatabaseNames() { return ['tofu', 'tofu[1]', 'unrelated', 'tofu[invalid]']; }
        constructor(name) { this.name = name; }
        async open() { opened.push(this.name); }
        backendDB() { return this.name; }
        close() { closed.push(this.name); }
    });
}, {context});
const ioModule = new vm.SyntheticModule(['importFromObject', 'exportToObject'], function () {
    this.setExport('importFromObject', (db, data, callback) => {
        assert.equal(typeof data, 'object', 'Storage.restore must pass pre-parsed object to importFromObject');
        importedFiles.push({db, data});
        callback(null);
    });
    this.setExport('exportToObject', (db, callback) => callback(null, db === 'tofu' ? {db, account:[{userId:1, username:'kept', cookies:{dbcl2:'SECRET_COOKIE'}}], job:[{id:42,userId:1,created:7,tasks:[{session:{cookies:{ck:'SECRET_CK'}}}]}]} : {db}));
}, {context});
let unzipCalls = 0;
let decodedValues = [];
const zipModule = new vm.SyntheticModule(['strToU8', 'strFromU8', 'zip', 'unzip'], function () {
    this.setExport('strToU8', value => value);
    this.setExport('strFromU8', value => { decodedValues.push(value); return value; });
    this.setExport('zip', (data, callback) => callback(null, data));
    this.setExport('unzip', (data, options, callback) => {
        unzipCalls++;
        callback(null, Object.fromEntries(Object.entries(data).filter(([name]) => options.filter({name}))));
    });
}, {context});
const storageModule = new vm.SourceTextModule(source('storage.js'), {context});
await storageModule.link(specifier => ({
    './vendor/dexie.js': dexieModule,
    './vendor/IDBExportImport.js': ioModule,
    './vendor/fflate.js': zipModule,
})[specifier]);
await storageModule.evaluate();
const Storage = storageModule.namespace.default;

const dumped = await new Storage().dump(() => {});
assert.deepEqual(Object.keys(dumped).sort(), ['database.json', 'tofu.json', 'tofu[1].json']);
assert.deepEqual(opened, ['tofu', 'tofu[1]']);
assert.deepEqual(closed, opened, 'exported database handles must be closed');
assert(!JSON.stringify(dumped).includes('SECRET_'), 'portable archive must not export login credentials');
assert.equal(JSON.parse(dumped['tofu.json']).job[0].id,42,'export must retain the backup version sequence');
assert.equal(JSON.parse(dumped['tofu.json']).account[0].username,'kept');

const accounts = new Map();
const jobs = new Map([[5, {id: 5, userId: 999, tasks: ['existing history']}]]);
let nextId = 6;
let transactionCount = 0;
const jobTable = {
    orderBy: () => ({last: async () => jobs.get(Math.max(...jobs.keys()))}),
    async add(row) {
        const id = row.id ?? nextId;
        assert(!jobs.has(id));
        nextId = Math.max(nextId, id + 1);
        jobs.set(id, row);
        return id;
    },
    async delete(id) { jobs.delete(id); },
};
const storage = new Storage();
storage._global = {
    open: async () => {}, close: () => {}, job: jobTable,
    account: {
        get: async ({userId}) => accounts.get(userId),
        put: async account => accounts.set(account.userId, account),
    },
    async transaction(mode, table, operation) {
        assert.equal(mode, 'rw');
        assert.equal(table, jobTable);
        transactionCount++;
        return await operation();
    },
};
storage.getLocalDb = id => ({open: async () => {}, close: () => {}, backendDB: () => `tofu[${id}]`});
const archive = {
    'database.json': JSON.stringify({global: {version: 2}, local: {version: 5, files: ['tofu[123]']}}),
    'tofu.json': JSON.stringify({account: [{userId: 123}], job: [{id: 77, tasks: ['must not resume']}] }),
    'tofu[123].json': JSON.stringify({following: [{id: 1, version: 90}], version: [{table: 'following', version: 90}]}),
};
unzipCalls = 0;
decodedValues = [];
const result = await storage.restore(archive, () => {});
assert.equal(unzipCalls, 1, 'Storage.restore must unzip the archive once');
assert.equal(decodedValues.filter(value => value === archive['tofu[123].json']).length, 1, 'each account JSON must be decoded and parsed once');
assert.equal(result.successes.length, 1);
assert.equal(result.failures.length, 0);
assert.equal(accounts.has(123), true);
assert.equal(importedFiles.length, 1);
assert.equal(transactionCount, 2);
assert.equal(await jobTable.add({userId: 123}), 91, 'new backups must not reuse restored snapshot versions');
assert.equal(jobs.has(77), false, 'import must not restore runnable jobs');
assert.equal(jobs.has(90), false, 'temporary generator reservation must not remain in history');
assert.deepEqual(jobs.get(5).tasks, ['existing history']);

// One corrupt account must not abort later accounts or obscure partial success.
const partialArchive = {
    'database.json': JSON.stringify({global:{version:2},local:{version:5,files:['tofu[124]','tofu[125]']}}),
    'tofu.json': JSON.stringify({account:[{userId:124},{userId:125,cookies:{dbcl2:'OLD_SESSION'}}],job:[]}),
    'tofu[124].json': '{broken', 'tofu[125].json': '{}',
};
const progressValues=[];
unzipCalls = 0;
const partialResult=await storage.restore(partialArchive,value=>progressValues.push(value));
assert.equal(unzipCalls, 1, 'multi-account restore must still unzip the archive once');
assert.equal(partialResult.successes.length,1);assert.equal(partialResult.failures.length,1);
assert.equal(partialResult.successes[0].database,'tofu[125]');assert.equal(accounts.get(125).cookies,undefined);
assert.equal(progressValues.at(-1),1);

const unknownTableArchive = {
    'database.json': JSON.stringify({global:{version:2},local:{version:5,files:['tofu[126]']}}),
    'tofu.json': JSON.stringify({account:[{userId:126}],job:[]}),
    'tofu[126].json': JSON.stringify({unknownStore:[{id:1}]}),
};
const unknownResult = await storage.restore(unknownTableArchive, () => {});
assert.equal(unknownResult.successes.length, 0);
assert.equal(unknownResult.failures.length, 1);
assert.match(unknownResult.failures[0].error, /可识别的豆伴数据表/);

// Exercise popup state rendering with the same status values used by Service.
async function popupState(status, action = status) {
    const items = new Map(['Start', 'Stop'].map(name => [name, {
        disabled: false,
        textContent: '',
        setAttribute() { this.disabled = true; },
        removeAttribute() { this.disabled = false; },
    }]));
    const popupContext = vm.createContext({
        console, setTimeout, window: {},
        chrome: {runtime: {getURL: value => value}},
        document: {
            querySelector: () => ({querySelector: selector => items.get(selector.match(/name="(\w+)"/)[1])}),
            addEventListener: () => {},
        },
        Zepto: () => ({on: () => {}}),
    });
    const proxy = new vm.SyntheticModule(['default'], function () {
        this.setExport('default', {getProxy: () => ({getProperty: async prop => prop === 'serviceAction' ? action : status})});
    }, {context: popupContext});
    const popup = new vm.SourceTextModule(source('popup.js') + '\nexport {PopupMenu};', {context: popupContext});
    await popup.link(() => proxy);
    await popup.evaluate();
    await popup.namespace.PopupMenu.render();
    return items;
}
const stopped = await popupState(1);
assert.equal(stopped.get('Start').disabled, false);
assert.equal(stopped.get('Stop').disabled, true);
for (const status of [2, 4]) {
    const active = await popupState(status);
    assert.equal(active.get('Start').disabled, true);
    assert.equal(active.get('Stop').disabled, false);
}
const stopping = await popupState(3);
assert.equal(stopping.get('Start').disabled, true);
assert.equal(stopping.get('Stop').disabled, true, 'stopping cannot be submitted again');
const unknown = await popupState(undefined);
assert.equal(unknown.get('Start').disabled, true);
assert.equal(unknown.get('Stop').disabled, true);
const idlePopup = await popupState(1, 'idle');
assert.equal(idlePopup.get('Start').disabled, true);
assert.equal(idlePopup.get('Stop').disabled, true);
const retryPopup = await popupState(1, 'retry');
assert.equal(retryPopup.get('Start').disabled, false);
assert.match(retryPopup.get('Start').textContent, /重试失败项/);

// Invalid location hashes must leave the selected tab usable, including hashes
// containing characters that would be invalid in a CSS attribute selector.
const classList = (...initial) => {
    const entries = new Set(initial);
    return {add: name => entries.add(name), remove: name => entries.delete(name), contains: name => entries.has(name)};
};
const tabs = ['general', 'service'].map((name, index) => ({dataset: {tab: name}, classList: classList(...(index ? [] : ['is-active']))}));
const contents = ['general', 'service'].map(name => ({getAttribute: () => name, classList: classList('is-hidden')}));
function collection(items) {
    return Object.assign([...items], {
        removeClass(name) { items.forEach(item => item.classList.remove(name)); },
        addClass(name) { items.forEach(item => item.classList.add(name)); },
        each(callback) { items.forEach((item, index) => callback(index, item)); },
    });
}
const tabContext = vm.createContext({
    EventTarget, Event, location: {hash: '#unknown"]'}, window: {addEventListener: () => {}},
    $: selector => collection(selector === '.tabs' ? tabs : contents),
});
const tabModule = new vm.SourceTextModule(source('ui/tab.js'), {context: tabContext});
await tabModule.link(() => {});
await tabModule.evaluate();
const panel = new tabModule.namespace.default('.tabs', '.contents');
assert.equal(panel.activeTab, contents[0]);
assert.equal(panel.toggle('unknown"]'), false);
assert.equal(contents[0].classList.contains('is-hidden'), false);
assert.equal(panel.toggle('service'), true);
assert.equal(panel.activeTab, contents[1]);

// TabPanel must mark tab wrapper <li> elements as role="presentation" so role="tablist" owns role="tab" directly.
const tabListAttrs = new Map();
const tabListEl = {setAttribute: (k, v) => tabListAttrs.set(k, v)};
const richTabs = ['general', 'service'].map((name, index) => {
    const itemAttrs = new Map();
    const linkAttrs = new Map();
    const link = {
        setAttribute: (k, v) => linkAttrs.set(k, v),
        closest: selector => selector === 'ul' ? tabListEl : null,
        addEventListener: () => {},
        attrs: linkAttrs,
    };
    const item = {
        dataset: {tab: name},
        classList: classList(...(index ? [] : ['is-active'])),
        querySelector: selector => selector === 'a' ? link : null,
        attrs: itemAttrs,
        link,
    };
    if (index === 0) item.setAttribute = (k, v) => itemAttrs.set(k, v);
    return item;
});
const richContents = ['general', 'service'].map(name => {
    const attrs = new Map();
    return {getAttribute: () => name, setAttribute: (k, v) => attrs.set(k, v), classList: classList('is-hidden'), attrs};
});
const richTabContext = vm.createContext({
    EventTarget, Event, location: {hash: ''}, window: {addEventListener: () => {}},
    $: selector => collection(selector === '.tabs' ? richTabs : richContents),
});
const richTabModule = new vm.SourceTextModule(source('ui/tab.js'), {context: richTabContext});
await richTabModule.link(() => {});
await richTabModule.evaluate();
new richTabModule.namespace.default('.tabs', '.contents');
assert.equal(tabListAttrs.get('role'), 'tablist');
assert.equal(richTabs[0].attrs.get('role'), 'presentation');
assert.equal(richTabs[0].link.attrs.get('role'), 'tab');
assert.equal(richTabs[0].link.attrs.get('aria-selected'), 'true');
assert.equal(richTabs[0].link.attrs.get('tabindex'), '0');
assert.equal(richTabs[1].link.attrs.get('role'), 'tab');
assert.equal(richTabs[1].link.attrs.get('aria-selected'), 'false');
assert.equal(richTabs[1].link.attrs.get('tabindex'), '-1');

// Ratings in imported or older backups need not already be JavaScript numbers.
context.location = {search: '?123'};
context.XLSX = {utils: {
    book_new: () => [], aoa_to_sheet: data => data,
    book_append_sheet: (workbook, data, name) => workbook.push({data, name}),
}};
const unused = new vm.SyntheticModule(['default'], function () { this.setExport('default', {}); }, {context});
const explorer = new vm.SourceTextModule(source('explorer.js').split('\nlet tab = TabPanel.render();')[0] + '\nexport {Exporter, formatRating, compareInterestRows, SegmentsPanel, Interest};', {context});
const exporterModule = new vm.SourceTextModule(source('exporter.js'), {context});
await exporterModule.link(() => storageModule);
await exporterModule.evaluate();
await explorer.link(specifier => specifier === './storage.js' ? storageModule : specifier === './exporter.js' ? exporterModule : unused);
await explorer.evaluate();
const ratings = ['8.25', null, 'unknown', 0].map(value => ({interest: {subject: {rating: {value}}}}));
const exporter = new explorer.namespace.Exporter();
await exporter.exportInterest({local: {interest: {
    where: () => ({reverse: () => ({each: async callback => ratings.forEach(callback)})}),
}}});
assert.deepEqual(Array.from(exporter.workbook[0].data.slice(1), row => row[2]), ['8.3', '', '', '0.0']);
assert.equal(explorer.namespace.formatRating({rating: null, null_rating_reason: '暂无评分'}), '暂无评分');

let segmentClick;
const chain = {
    attr() { return this; }, parent() { return this; }, removeClass() { return this; }, addClass() { return this; },
    off() { return this; }, on(event, callback) { if (typeof callback === 'function') segmentClick = callback; return this; },
};
const segments = {querySelector: () => ({classList: classList()})};
const body = {innerHTML: ''};
context.$ = target => target === segments ? {find: () => chain} : chain;
const SegmentTest = class extends explorer.namespace.SegmentsPanel {
    onToggle() {}
    async load() { assert.equal(this.page, 1, 'switching category must restart pagination'); return 1; }
    paging() {}
    async refresh() { this.total = await this.load(); }
};
const segmented = new SegmentTest({querySelector: selector => selector === '.segments.tabs' ? segments : body}, 5, 50);
await segmentClick({currentTarget: {}});
assert.equal(segmented.page, 1);

// compareInterestRows must never return NaN and must preserve order when fields are missing.
const {compareInterestRows, Interest: InterestPanel} = explorer.namespace;
assert.equal(compareInterestRows({interest: {}}, {interest: {}}), 0);
assert.equal(compareInterestRows({id: 'bad', interest: {}}, {id: undefined, interest: {}}), 0);

// Interest.load() must sort all non-podcast rows by create_time descending with numeric id tie-breaker and paginate cleanly.
const renderedTitles = [];
function createCardMock() {
    let currentTitle = '';
    const fieldProxy = selector => ({
        attr() { return this; },
        text(value) { if (selector === '.title' && value !== undefined) currentTitle = value; return this; },
    });
    return {
        find: selector => fieldProxy(selector),
        addClass() { return this; },
        appendTo() { renderedTitles.push(currentTitle); return this; },
    };
}
const prevDollar = context.$;
context.$ = target => {
    if (typeof target === 'string' && target.includes('subject-cover')) return createCardMock();
    return prevDollar(target);
};
const interestRows = [
    {id: 500, version: 2, interest: {create_time: '2026-12-18 12:00:00', subject: {title: 'Tie Low ID'}}},
    {id: 100, version: 2, interest: {create_time: '2026-12-20 18:00:00', subject: {title: 'Older ID Newest Time'}}},
    {id: 'non-numeric', version: 2, interest: {subject: {title: 'Missing Time Bad ID'}}},
    {id: 600, version: 2, interest: {create_time: '2026-12-18 12:00:00', subject: {title: 'Tie High ID'}}},
];
const interestPanel = new InterestPanel({querySelector: selector => selector === '.segments.tabs' ? segments : body}, 1, 2);
interestPanel.type = 'movie';
interestPanel.status = 'done';
Object.defineProperty(interestPanel, 'storage', {
    value: {
        local: {
            open: async () => {},
            close: () => {},
            table: () => ({get: async () => ({table: 'interest', version: 2})}),
            interest: {
                where: () => ({toArray: async () => [...interestRows]}),
            },
        },
    },
});
const totalLoaded = await interestPanel.load();
assert.equal(totalLoaded, 4);
assert.deepEqual(renderedTitles, ['Older ID Newest Time', 'Tie High ID']);
renderedTitles.length = 0;
interestPanel.page = 2;
await interestPanel.load(totalLoaded);
assert.deepEqual(renderedTitles, ['Tie Low ID', 'Missing Time Bad ID']);
context.$ = prevDollar;

console.log('Storage/UI audit regression passed (import commit/abort, missing stores, restore version IDs, popup states, invalid hashes, rating export, category pagination, interest time sorting).');
