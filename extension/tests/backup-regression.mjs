// Run with: node --experimental-vm-modules extension/tests/backup-regression.mjs
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';

const values = new Map();
const chrome = {
    storage: {local: {
        async get(key) { return {[key]: values.get(key)}; },
        async set(data) { for (const [key, value] of Object.entries(data)) values.set(key, value); },
    }},
    runtime: {getManifest: () => ({version: 'test'})},
};
const context = vm.createContext({chrome, crypto: webcrypto, URL, EventTarget, console});
const source = name => readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '..', name), 'utf8');
const diagnostics = new vm.SourceTextModule(source('services/diagnostics.js'), {context});
const taskError = new vm.SyntheticModule(['default'], function () {
    this.setExport('default', class TaskError extends Error {});
}, {context});
const storageModule = new vm.SyntheticModule(['default'], function () {
    this.setExport('default', class Storage {
        constructor() {
            this.global = {
                open: async () => {}, close: () => {},
                account: {get: async () => ({userInfo: {id: 1}})},
            };
            this.local = {open: async () => {}, close: () => {}};
        }
    });
}, {context});
const parserModule = new vm.SyntheticModule(['default'], function () {
    this.setExport('default', () => null);
}, {context});
const task = new vm.SourceTextModule(source('services/Task.js'), {context});
await task.link(specifier => ({'./TaskError.js': taskError, '../storage.js': storageModule,
    './html_parser.js': parserModule})[specifier]);
await task.evaluate();
const validation = new vm.SourceTextModule(source('tasks/_validation.js'), {context});
await validation.link(specifier => ({'../services/TaskError.js': taskError})[specifier]);
await validation.evaluate();
const batch = new vm.SourceTextModule(source('tasks/_batch.js'), {context});
await batch.link(() => {});
await batch.evaluate();
const imports = {'../services/Task.js': task, '../services/TaskError.js': taskError,
    '../services/diagnostics.js': diagnostics, './_validation.js': validation, './_batch.js': batch};
const taskModules = new Map();
async function loadTask(filename) {
    const module = new vm.SourceTextModule(source(filename), {context});
    await module.link(specifier => imports[specifier]);
    await module.evaluate();
    taskModules.set(filename, module);
    return module.namespace.default;
}

const Doulist = await loadTask('tasks/doulist.js');
const Annotation = await loadTask('tasks/annotation.js');
const unusedTaskModule = new vm.SyntheticModule(['default'], function () {
    this.setExport('default', class UnusedTask {});
}, {context});
const deserializer = new vm.SourceTextModule(source('services/task_deserialize.js'), {context});
await deserializer.link(specifier => ({
    './Task.js': task,
    '../tasks/annotation.js': taskModules.get('tasks/annotation.js'),
    '../tasks/doulist.js': taskModules.get('tasks/doulist.js'),
})[specifier] || unusedTaskModule);
await deserializer.evaluate();
const {taskFromJSON} = deserializer.namespace;
const {recordDiagnostic, getDiagnosticReport} = diagnostics.namespace;

const doulist = new Doulist();
const oldRow = {id: 10, version: 1, doulist: {id: '10', title: 'list', desc: 'about'}};
doulist.jobId = 2;
doulist.diagnosticRunId = 'run-doulist';
doulist.targetUser = {id: 1, owned_doulist_count: 1, following_doulist_count: 0};
doulist.session = {cookies: {ck: 'secret-cookie'}};
doulist.storage = {
    table: () => ({put: async () => {}}),
    doulist: {get: async () => oldRow, put: async () => {}},
    doulistItem: {get: async () => null, put: async () => {}},
};
doulist.parseHTML = () => ({querySelector: () => null, querySelectorAll: () => []});
doulist.fetch = async url => {
    if (url.includes('owned_doulists')) {
        return {status: 200, json: async () => ({total: 1, doulists: [
            {id: '10', title: 'list', desc: 'about', url: 'https://www.douban.com/doulist/10/'},
        ]})};
    }
    if (url.includes('following_doulists')) {
        return {status: 200, json: async () => ({total: 0, doulists: []})};
    }
    return {status: 200, text: async () => '<html></html>'};
};
await doulist.run();
assert.equal(doulist.completion, 1);
assert.equal(doulist.missingTags, 1);
assert.equal(oldRow.doulist.tags, undefined);

const annotation = new Annotation();
const saved = [];
const warnings = [];
const urls = [];
annotation.jobId = 3;
annotation.diagnosticRunId = 'run-annotation';
annotation.targetUser = {id: 1};
annotation.session = {cookies: {ck: 'secret-cookie'}};
annotation.isOtherUser = false;
annotation.completion = 0;
annotation.logger = {warning: message => warnings.push(message)};
annotation.storage = {
    table: () => ({put: async () => {}}),
    annotation: {get: async () => null, put: async row => saved.push(row)},
};
const link = {
    getAttribute: name => name === 'href' ? 'https://book.douban.com/annotation/456/' : '',
    textContent: 'A note',
};
const item = {
    querySelector: selector => selector === 'h5>a' ? link : null,
};
const group = {
    querySelector: () => null,
    querySelectorAll: () => [item],
};
annotation.parseHTML = html => html === 'public' ? {
    querySelectorAll: () => [group], querySelector: () => null,
} : {querySelector: selector => selector === '#link-report' ? {innerHTML: '<p>A note</p>'} : null};
annotation.fetch = async url => {
    urls.push(url);
    if (url.includes('/rexxar/api/')) {
        return {status: 200, json: async () => ({total: 0, collections: []})};
    }
    if (url.includes('/people/')) return {status: 200, text: async () => 'public'};
    return {status: 200, text: async () => 'detail'};
};
await annotation.run();
assert.equal(saved.length, 1, 'empty mobile response must try the public page for own account');
assert.equal(annotation.completion, 1);
assert.equal(warnings.length, 1);
assert(urls.some(url => url.includes('book.douban.com/people/')));

const emptyAnnotation = new Annotation();
emptyAnnotation.jobId = 4;
emptyAnnotation.diagnosticRunId = 'run-empty';
emptyAnnotation.targetUser = {id: 1};
emptyAnnotation.session = {cookies: {ck: 'secret-cookie'}};
emptyAnnotation.isOtherUser = false;
emptyAnnotation.completion = 0;
emptyAnnotation.logger = {warning: message => warnings.push(message)};
emptyAnnotation.storage = annotation.storage;
emptyAnnotation.parseHTML = () => ({querySelectorAll: () => [], querySelector: () => null});
emptyAnnotation.fetch = async url => url.includes('/rexxar/api/') ?
    {status: 200, json: async () => ({total: 0, collections: []})} :
    {status: 200, text: async () => 'empty public page'};
await emptyAnnotation.run();
assert.equal(emptyAnnotation.completion, 0);
assert.equal(warnings.length, 3, 'an empty public page should produce a clear warning');

const invalidDoulist = new Doulist();
Object.assign(invalidDoulist, {
    jobId: 5, diagnosticRunId: 'run-invalid-doulist', targetUser: doulist.targetUser,
    session: doulist.session, storage: doulist.storage,
    fetch: async () => ({status: 200, json: async () => ({code: 500})}),
});
await assert.rejects(() => invalidDoulist.run(), /豆列接口响应格式错误/);

const savedDoulists = [];
const doulistWarnings = [];
const doulistVersions = [];
const recoveredDoulist = new Doulist();
Object.assign(recoveredDoulist, {
    jobId: 6, diagnosticRunId: 'run-recovered-doulist',
    targetUser: {id: 1, owned_doulist_count: 0, following_doulist_count: 2},
    session: doulist.session,
    logger: {debug() {}, warning: msg => doulistWarnings.push(msg), error() {}},
    storage: {
        table: () => ({put: async row => doulistVersions.push(row)}),
        doulist: {
            get: async id => { assert(Number.isSafeInteger(id)); return null; },
            put: async row => savedDoulists.push(row),
        },
        doulistItem: doulist.storage.doulistItem,
    },
    parseHTML: doulist.parseHTML,
    fetch: async url => {
        if (url.includes('owned_doulists')) {
            return {status: 200, json: async () => ({total: 0, doulists: []})};
        }
        if (url.includes('following_doulists')) {
            return {status: 200, json: async () => ({total: 2, doulists: [
                {title: 'recoverable', desc: '', url: 'https://www.douban.com/doulist/22/'},
                {title: 'missing ID', desc: '', url: 'https://www.douban.com/other/'},
            ]})};
        }
        return {status: 200, text: async () => '<html></html>'};
    },
});
await recoveredDoulist.run();
assert.deepEqual(savedDoulists.map(row => row.id), [22]);
assert.equal(recoveredDoulist.completion, 1);
assert.equal(doulistVersions.at(-1)?.version, 6);
assert(doulistWarnings.some(msg => msg.includes('missing ID') && msg.includes('https://www.douban.com/other/')));
assert.match(recoveredDoulist.warning, /跳过 1 个无效豆列/);

const recoveredFromAltIds = [];
const fetchedDoulistUrls = [];
const altIdDoulist = new Doulist();
Object.assign(altIdDoulist, {
    jobId: 62, diagnosticRunId: 'run-alt-id-doulist',
    targetUser: {id: 1, owned_doulist_count: 0, following_doulist_count: 4},
    session: doulist.session,
    logger: {debug() {}, warning() {}, error() {}},
    storage: {
        table: () => ({put: async () => {}}),
        doulist: {
            get: async id => { assert(Number.isSafeInteger(id)); return null; },
            put: async row => recoveredFromAltIds.push(row),
        },
        doulistItem: doulist.storage.doulistItem,
    },
    parseHTML: doulist.parseHTML,
    fetch: async url => {
        if (url.includes('owned_doulists')) {
            return {status: 200, json: async () => ({total: 0, doulists: []})};
        }
        if (url.includes('following_doulists')) {
            return {status: 200, json: async () => ({total: 4, doulists: [
                {title: 'from sharing_url', desc: '', url: 'https://m.douban.com/doulist/33/', sharing_url: 'https://m.douban.com/doulist/33/?dt_dapp=1'},
                {title: 'from uri', desc: '', uri: 'douban://douban.com/doulist/44?from=app'},
                {id: 'subject_collection_1', title: 'evil host', desc: '', sharing_url: 'https://evil.example/doulist/99/'},
                {title: 'deleted list', desc: '', uri: 'douban://douban.com/subject_collection/movie_top250'},
            ]})};
        }
        fetchedDoulistUrls.push(url);
        return {status: 200, text: async () => '<html></html>'};
    },
});
await altIdDoulist.run();
assert.deepEqual(recoveredFromAltIds.map(row => row.id), [33, 44]);
assert.deepEqual(fetchedDoulistUrls, [
    'https://www.douban.com/doulist/33/?start=0',
    'https://www.douban.com/doulist/44/?start=0',
]);
assert.equal(altIdDoulist.completion, 2);
assert.equal(altIdDoulist.total, 4);
assert.match(altIdDoulist.warning, /跳过 2 个无效豆列、0 条无效条目.*已保存 2 个有效豆列/);

const allInvalidDoulist = new Doulist();
Object.assign(allInvalidDoulist, {
    jobId: 61, diagnosticRunId: 'run-all-invalid-doulist',
    targetUser: {id: 1, owned_doulist_count: 0, following_doulist_count: 1},
    session: doulist.session,
    logger: {debug() {}, warning() {}, error() {}},
    storage: doulist.storage,
    parseHTML: doulist.parseHTML,
    fetch: async url => {
        if (url.includes('owned_doulists')) return {status: 200, json: async () => ({total: 0, doulists: []})};
        return {status: 200, json: async () => ({total: 1, doulists: [{title: 'bad', desc: '', url: 'https://www.douban.com/other/'}]})};
    },
});
await assert.rejects(() => allInvalidDoulist.run(), /部分豆列缺少有效 ID/);

const annotationRows = new Map();
const pageLink = id => ({
    getAttribute: name => name === 'href' ? `https://book.douban.com/annotation/${id}/` : '',
    textContent: `Note ${id}`,
});
const pageHTML = (id, next) => ({
    querySelectorAll: () => [{
        querySelector: () => null,
        querySelectorAll: () => [{querySelector: selector => selector === 'h5>a' ? pageLink(id) : null}],
    }],
    querySelector: selector => selector === '.paginator .next a' && next ?
        {getAttribute: () => '?start=10'} : null,
});
const checkpointStorage = {
    table: () => ({put: async () => {}}),
    annotation: {
        get: async id => annotationRows.get(id),
        put: async row => annotationRows.set(row.id, row),
    },
};
let persistedCheckpoint;
const interruptedAnnotation = new Annotation();
Object.assign(interruptedAnnotation, {
    jobId: 7, diagnosticRunId: 'run-resumed-annotation',
    targetUser: {id: 1}, session: annotation.session, isOtherUser: false,
    completion: 0, logger: annotation.logger, storage: checkpointStorage,
    parseHTML: html => html === 'page1' ? pageHTML(101, true) : pageHTML(202, false),
    fetchWebAnnotation: async () => ({fulltext: '<p>note</p>'}),
    saveCheckpoint: async function () { persistedCheckpoint = structuredClone(this.checkpoint); },
    fetch: async url => {
        if (url.includes('/rexxar/api/')) {
            return {status: 200, json: async () => ({total: 0, collections: []})};
        }
        if (url.includes('start=10')) throw new Error('simulated worker stop');
        return {status: 200, text: async () => 'page1'};
    },
});
await assert.rejects(() => interruptedAnnotation.run(), /simulated worker stop/);
assert.equal(persistedCheckpoint.nextURL, 'https://book.douban.com/people/1/annotation/?start=10');
assert.equal(persistedCheckpoint.saved, 1);

const resumedRequests = [];
const serializedAnnotation = JSON.parse(JSON.stringify(interruptedAnnotation.toJSON()));
assert.equal(serializedAnnotation.checkpoint.saved, 1);
const resumedAnnotation = taskFromJSON(serializedAnnotation, null, annotation.logger, checkpointStorage);
resumedAnnotation.init(null, annotation.logger, 7, annotation.session, checkpointStorage, {id: 1}, false);
assert.equal(resumedAnnotation.checkpoint.saved, 1, 'task initialization must retain its checkpoint');
Object.assign(resumedAnnotation, {
    jobId: 7, diagnosticRunId: 'run-resumed-annotation',
    targetUser: {id: 1}, session: annotation.session, isOtherUser: false,
    completion: 0,
    logger: annotation.logger, storage: checkpointStorage,
    parseHTML: interruptedAnnotation.parseHTML,
    fetchWebAnnotation: interruptedAnnotation.fetchWebAnnotation,
    saveCheckpoint: async () => {},
    fetch: async url => {
        resumedRequests.push(url);
        assert(url.includes('start=10'), 'resume must skip the mobile API and completed page');
        return {status: 200, text: async () => 'page2'};
    },
});
await resumedAnnotation.run();
assert.equal(resumedRequests.length, 1);
assert.equal(resumedAnnotation.completion, 2);
assert.equal(annotationRows.size, 2);
assert.equal(resumedAnnotation.checkpoint, null);

const serviceModule = new vm.SyntheticModule(['default'], function () {
    this.setExport('default', class Service {
        static getFetchURL() { return async () => { throw new Error('completed task ran again'); }; }
    });
}, {context});
const queueModule = new vm.SyntheticModule(['default'], function () {
    this.setExport('default', class Queue {
        isEmpty() { return true; }
        enqueue() { throw new Error('completed task was queued again'); }
    });
}, {context});
const jobModule = new vm.SourceTextModule(source('services/Job.js'), {context});
await jobModule.link(specifier => ({
    '../service.js': serviceModule, './Task.js': task, './TaskError.js': taskError,
    './AsyncBlockingQueue.js': queueModule, '../storage.js': storageModule,
    './task_deserialize.js': deserializer, './diagnostics.js': diagnostics,
})[specifier]);
await jobModule.evaluate();
const Job = jobModule.namespace.default;
const service = {logger: {debug: () => {}}, saveState: async () => {}};
const job = new Job(service, 1, 1, true);
job._id = 9;
job.addTask(resumedAnnotation);
job._currentTask = resumedAnnotation;
job._completedTaskTypes = ['Annotation'];
const serializedJob = JSON.parse(JSON.stringify(job.toJSON()));
assert.deepEqual(serializedJob._currentTask, {taskType: 'Annotation', name: '笔记'});
const restoredJob = Job.fromJSON(serializedJob, service, checkpointStorage);
assert.equal(restoredJob.tasks[0].constructor.name, 'Annotation');
assert.equal(restoredJob.currentTask, restoredJob.tasks[0], '_currentTask must resolve to the matching task instance in tasks');
assert.equal(restoredJob._completedTaskTypes[0], 'Annotation');
const legacyJobJson = {...serializedJob, _currentTask: resumedAnnotation.toJSON(), tasks: []};
const legacyRestoredJob = Job.fromJSON(legacyJobJson, service, checkpointStorage);
assert.equal(legacyRestoredJob.currentTask.constructor.name, 'Annotation');
await restoredJob.run();
assert(!restoredJob._failedTasks.length);

// Annotation.crawlWebpage keeps full visited Set in memory while bounding checkpoint.visited to 50 URLs.
const boundedCheckpoints = [];
const boundedAnnotation = new Annotation();
Object.assign(boundedAnnotation, {
    jobId: 8, diagnosticRunId: 'run-bounded-annotation',
    targetUser: {id: 1}, session: annotation.session, isOtherUser: false,
    total: 0, completion: 0, logger: annotation.logger, storage: checkpointStorage,
    checkpoint: {kind: 'annotation-web', nextURL: 'https://book.douban.com/people/1/annotation/?start=0', visited: [], saved: 0, pages: 0, lastPageSignature: ''},
    saveCheckpoint: async () => { if (boundedAnnotation.checkpoint) boundedCheckpoints.push(JSON.parse(JSON.stringify(boundedAnnotation.checkpoint))); },
    fetchWebAnnotation: async () => ({fulltext: '<p>note</p>', create_time: '2026-01-01', read_count: 1, rating: null}),
    parseHTML: html => {
        const pageNum = Number(html);
        return {
            querySelectorAll: selector => selector === '.annotations-item' ? [{
                querySelector: sel => sel === '.annotations-context>h3>a' ? {getAttribute: () => '/annotation/1/', textContent: 'Book'} : null,
                querySelectorAll: sel => sel === '.rnotes>li.item' ? [{
                    querySelector: itemSel => itemSel === 'h5>a' ? {getAttribute: () => `https://book.douban.com/annotation/${1000 + pageNum}/`, textContent: `Note ${pageNum}`} : null,
                }] : [],
            }] : [],
            querySelector: selector => {
                if (selector === '.paginator .next a' && pageNum < 65) {
                    return {getAttribute: () => `?start=${(pageNum + 1) * 10}`};
                }
                return null;
            },
        };
    },
    fetch: async url => {
        const start = Number(new URL(url).searchParams.get('start') || 0);
        return {status: 200, url, text: async () => String(start / 10)};
    },
});
await boundedAnnotation.crawlWebpage(8);
assert.equal(boundedCheckpoints.length, 66);
assert(boundedCheckpoints.every(cp => cp.visited.length <= 50), 'checkpoint.visited must be bounded to 50 URLs');
assert.equal(boundedCheckpoints.at(-1).visited.length, 50);
assert.equal(boundedCheckpoints.at(-1).visited[0], 'https://book.douban.com/people/1/annotation/?start=160');
assert.equal(boundedCheckpoints.at(-1).visited.at(-1), 'https://book.douban.com/people/1/annotation/?start=650');

await recordDiagnostic('run-annotation', 'task.finished', {
    task: 'Annotation', outcome: 'completed', count: 1,
    cookie: 'secret-cookie', url: 'https://secret.example/?ck=secret-cookie',
    body: 'private backup content',
});
await recordDiagnostic('run-annotation', 'task.finished', {
    task: 'Annotation', outcome: 'failed', errorType: 'TypeError',
    errorStack: 'TypeError: private backup content\n at chrome-extension://secret-id/tasks/doulist.js:14:20?ck=secret-cookie',
});
await recordDiagnostic('run-annotation', 'task.finished', {
    task: 'Doulist', outcome: 'failed', errorType: 'DataError',
});
await recordDiagnostic('run-validation', 'photo.invalid_id', {
    task: 'Photo', idType: 'string', pages: 1,
    id: 'secret-cookie', url: 'https://secret.example/', body: 'private backup content',
});
await recordDiagnostic('run-validation', 'doulist.api', {
    task: 'Doulist', listType: 'owned', reason: 'empty_response',
    pages: 1, attempt: 2, apiTotal: 55, apiGroups: 0,
});
await recordDiagnostic('run-validation', 'doumail.loadmore', {
    task: 'Doumail', reason: 'api_error', pages: 2, count: 10, failedCount: 1,
    err: 'raw-secret-doumail-error', html: '<div>private-doumail-body</div>',
    targetId: '998877', url: 'https://www.douban.com/doumail/998877/',
});
await recordDiagnostic('run-validation', 'doumail.loadmore', {
    task: 'Doumail', reason: 'http_error', status: 500, pages: 1, count: 3, failedCount: 0,
});
const report = await getDiagnosticReport();
assert(report.entries.some(entry => entry.event === 'doulist.missing_tags' && entry.count === 1));
assert(report.entries.some(entry => entry.event === 'doulist.api' && entry.listType === 'owned' && entry.apiGroups === 1));
assert(report.entries.some(entry => entry.event === 'annotation.fallback' && entry.count === 1));
assert(report.entries.some(entry => entry.event === 'annotation.fallback' && entry.count === 0));
assert(report.entries.some(entry => entry.event === 'doulist.api' && entry.reason === 'invalid_response'));
assert(report.entries.some(entry => entry.event === 'doulist.invalid_id' && entry.listType === 'following' && entry.idType === 'missing'));
assert(report.entries.some(entry => entry.event === 'doulist.invalid_id' && entry.listType === 'following' && entry.idType === 'string'));
assert(report.entries.some(entry => entry.event === 'doulist.id_recovered' && entry.listType === 'following' && entry.count === 1));
assert(report.entries.some(entry => entry.event === 'annotation.page' && entry.pages === 1));
assert(report.entries.some(entry => entry.event === 'task.skipped' && entry.task === 'Annotation'));
assert(report.entries.some(entry => entry.errorType === 'DataError'));
assert(report.entries.some(entry => entry.errorLocation === 'tasks/doulist.js:14'));
assert(report.entries.some(entry => entry.event === 'photo.invalid_id' && entry.idType === 'string' && entry.pages === 1));
assert(report.entries.some(entry => entry.event === 'doulist.api' && entry.attempt === 2 && entry.pages === 1 && entry.apiTotal === 55 && entry.apiGroups === 0));
assert(report.entries.some(entry => entry.event === 'doumail.loadmore' && entry.task === 'Doumail' && entry.reason === 'api_error' && entry.pages === 2 && entry.count === 10 && entry.failedCount === 1));
assert(report.entries.some(entry => entry.event === 'doumail.loadmore' && entry.task === 'Doumail' && entry.reason === 'http_error' && entry.status === 500 && entry.pages === 1 && entry.count === 3 && entry.failedCount === 0));
const exported = JSON.stringify(report);
assert(!exported.includes('secret-cookie'));
assert(!exported.includes('private backup content'));
assert(!exported.includes('secret.example'));
assert(!exported.includes('raw-secret-doumail-error'));
assert(!exported.includes('private-doumail-body'));
assert(!exported.includes('998877'));
console.log('backup regression: passed');
