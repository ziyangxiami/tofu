// Run: node --experimental-vm-modules extension/tests/files-cloudinary-regression.mjs
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import vm from 'node:vm';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const source = name => readFileSync(resolve(root, name), 'utf8');
const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));

let checks = 0;
async function check(title, run) {
    await run();
    checks++;
    console.log(`ok ${checks} - ${title}`);
}

function createFilesHarness(cloudNameRef) {
    const context = vm.createContext({console, URL, URLSearchParams, EventTarget});
    const modules = new Map();
    function synthetic(path, exports) {
        const mod = new vm.SyntheticModule(Object.keys(exports), function () {
            for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
        }, {context});
        modules.set(resolve(root, path), mod);
    }
    synthetic('storage.js', {default: class Storage {}});
    synthetic('settings.js', {
        TASK_FILES_SETTINGS: {'同步图片.cloudName': ''},
        default: {
            async load() { return {'同步图片.cloudName': cloudNameRef.value}; },
            apply(target, settings) {
                for (const key in settings) {
                    const parts = key.split('.');
                    if (parts.shift() !== target.name) continue;
                    const last = parts.pop();
                    let receiver = target;
                    for (const part of parts) receiver = receiver[part];
                    receiver[last] = settings[key];
                }
            },
        },
    });
    async function load(path) {
        const absolute = resolve(root, path);
        if (modules.has(absolute)) return modules.get(absolute);
        const mod = new vm.SourceTextModule(readFileSync(absolute, 'utf8'), {context, identifier: absolute});
        modules.set(absolute, mod);
        await mod.link(specifier => load(resolve(dirname(absolute), specifier)));
        return mod;
    }
    return {
        async loadFiles() {
            const filesMod = await load('tasks/files.js');
            if (filesMod.status !== 'evaluated') await filesMod.evaluate();
            const errorMod = await load('services/TaskError.js');
            if (errorMod.status !== 'evaluated') await errorMod.evaluate();
            return {
                Files: filesMod.namespace.default,
                TaskError: errorMod.namespace.default,
            };
        },
    };
}

function createTable(initial = []) {
    let nextId = 1;
    const rows = new Map();
    for (const row of initial) {
        const copy = clone(row);
        const id = copy.id ?? nextId++;
        copy.id = id;
        if (id >= nextId) nextId = id + 1;
        rows.set(id, copy);
    }
    const table = {
        rows,
        async add(row) {
            const copy = clone(row);
            if (copy.url !== undefined) {
                for (const existing of rows.values()) {
                    if (existing.url === copy.url) {
                        throw Object.assign(new Error('duplicate'), {name: 'ConstraintError'});
                    }
                }
            }
            const id = copy.id ?? nextId++;
            copy.id = id;
            rows.set(id, copy);
            return id;
        },
        async get(id) { return clone(rows.get(id)); },
        async update(id, changes) {
            const current = rows.get(id);
            if (current) rows.set(id, {...current, ...clone(changes)});
        },
        async each(fn) {
            for (const row of [...rows.values()]) {
                await fn(clone(row));
            }
        },
        filter(predicate) {
            const matched = () => [...rows.values()].filter(predicate).map(clone);
            return {
                async count() { return matched().length; },
                limit(n) {
                    return {async toArray() { return matched().slice(0, n); }};
                },
            };
        },
    };
    return table;
}

function createStorage({status = [], files = []} = {}) {
    return {
        transaction: async (...args) => args.at(-1)(),
        album: createTable(),
        photo: createTable(),
        note: createTable(),
        review: createTable(),
        annotation: createTable(),
        status: createTable(status),
        files: createTable(files),
    };
}

const logger = {debug() {}, warning() {}, error() {}};
const okUploadResponse = () => ({
    status: 200,
    async json() {
        return {public_id: 'douban/p12345', secure_url: 'https://res.cloudinary.com/demo/image/upload/p12345.jpg'};
    },
});

const cloudNameRef = {value: 'test-cloud'};
const {Files, TaskError} = await createFilesHarness(cloudNameRef).loadFiles();

await check('reshared_status untrusted URLs (including userinfo and non-standard ports) are ignored while legacy http/protocol-relative doubanio.com URLs normalize to https', async () => {
    cloudNameRef.value = 'test-cloud';
    const requests = [];
    const db = createStorage({
        status: [{
            id: 1,
            status: {
                sharing_url: 'https://www.douban.com/people/alice/status/1/',
                images: [
                    {large: {url: 'https://example.invalid/marker-image.png'}},
                    {large: {url: 'http://example.invalid/marker-http.png'}},
                    {large: {url: '//example.invalid/marker-proto-rel.png'}},
                    {large: {url: 'https://user:pass@img1.doubanio.com/userinfo.jpg'}},
                    {large: {url: 'https://img1.doubanio.com:8443/port.jpg'}},
                    {large: {url: 'http://img1.doubanio.com/view/photo/l/public/p-http.jpg'}},
                    {large: {url: '//img1.doubanio.com/view/photo/l/public/p-http.jpg'}},
                ],
                reshared_status: {
                    sharing_url: 'https://www.douban.com/people/bob/status/2/',
                    images: [
                        {large: {url: 'https://example.invalid/marker-image.png'}},
                        {large: {url: 'https://evil-doubanio.com/spoof.jpg'}},
                        {large: {url: 'http://user:pass@img1.doubanio.com/userinfo-http.jpg'}},
                        {large: {url: '//img1.doubanio.com:8443/port-proto-rel.jpg'}},
                        {large: {url: '///img1.doubanio.com/triple-slash.jpg'}},
                        {large: {url: 'not-a-valid-url'}},
                        {large: {url: '//img2.doubanio.com/view/photo/l/public/p-proto.jpg'}},
                        {large: {url: 'https://img1.doubanio.com/view/photo/l/public/p12345.jpg'}},
                    ],
                },
            },
        }],
    });
    const task = new Files();
    task.init(async (url, init) => {
        requests.push({url, init, file: init.body.get('file')});
        return okUploadResponse();
    }, logger, 1, {}, db, {uid: 'alice'}, false);

    await task.run();

    const uploadedFiles = requests.map(r => r.file).sort();
    assert.deepEqual(uploadedFiles, [
        'https://img1.doubanio.com/view/photo/l/public/p-http.jpg',
        'https://img1.doubanio.com/view/photo/l/public/p12345.jpg',
        'https://img2.doubanio.com/view/photo/l/public/p-proto.jpg',
    ]);
    for (const req of requests) {
        assert.equal(req.url, 'https://api.cloudinary.com/v1_1/test-cloud/image/upload');
        assert.equal(req.init.credentials, 'omit');
    }
    assert.equal(db.files.rows.size, 3);
});

await check('pre-existing untrusted/userinfo/port storage.files rows are skipped while legacy http/protocol-relative doubanio.com rows normalize and upload', async () => {
    cloudNameRef.value = '  my-cloud_01  ';
    const requests = [];
    const db = createStorage({
        files: [
            {id: 1, url: 'https://example.invalid/marker-image.png', tags: ['广播'], meta: {}, path: '广播'},
            {id: 2, url: 'https://user:pass@img1.doubanio.com/userinfo.jpg', tags: ['广播'], meta: {}, path: '广播'},
            {id: 3, url: 'https://img1.doubanio.com:8443/port.jpg', tags: ['广播'], meta: {}, path: '广播'},
            {id: 4, url: 'http://img1.doubanio.com:8080/port-http.jpg', tags: ['广播'], meta: {}, path: '广播'},
            {id: 5, url: 'https://doubanio.com.evil.example/p.jpg', tags: ['广播'], meta: {}, path: '广播'},
            {id: 6, url: 'not a valid url', tags: ['广播'], meta: {}, path: '广播'},
            {id: 7, url: '', tags: ['广播'], meta: {}, path: '广播'},
            {id: 8, url: null, tags: ['广播'], meta: {}, path: '广播'},
            {id: 9, url: 'http://img1.doubanio.com/view/photo/l/public/p-legacy-http.jpg', tags: ['广播'], meta: {}, path: '广播'},
            {id: 10, url: '//img3.doubanio.com/view/photo/l/public/p-legacy-proto.jpg', tags: ['广播'], meta: {}, path: '广播'},
            {id: 11, url: 'https://img2.doubanio.com/view/photo/l/public/p99999.jpg', tags: ['照片'], meta: {}, path: '相册/demo'},
        ],
    });
    const task = new Files();
    task.init(async (url, init) => {
        requests.push({url, init, file: init.body.get('file')});
        return okUploadResponse();
    }, logger, 1, {}, db, {uid: 'alice'}, false);

    await task.run();

    const uploadedFiles = requests.map(r => r.file).sort();
    assert.deepEqual(uploadedFiles, [
        'https://img1.doubanio.com/view/photo/l/public/p-legacy-http.jpg',
        'https://img2.doubanio.com/view/photo/l/public/p99999.jpg',
        'https://img3.doubanio.com/view/photo/l/public/p-legacy-proto.jpg',
    ]);
    for (const req of requests) {
        assert.equal(req.url, 'https://api.cloudinary.com/v1_1/my-cloud_01/image/upload');
        assert.equal(req.init.credentials, 'omit');
    }
    for (const skippedId of [1, 2, 3, 4, 5, 6, 7, 8]) {
        assert.deepEqual((await db.files.get(skippedId)).save, {skip: true});
    }
    for (const uploadedId of [9, 10, 11]) {
        assert.equal((await db.files.get(uploadedId)).save.public_id, 'douban/p12345');
    }
    assert.equal(task.completion, 11);
});

await check('path-traversal and malformed cloudName values throw TaskError before any fetch', async () => {
    for (const badCloudName of ['demo/../other-endpoint', 'demo/sub', 'demo?a=1', 'demo#frag', 'demo cloud', '', '   ']) {
        cloudNameRef.value = badCloudName;
        let fetchCalls = 0;
        const db = createStorage({
            files: [{id: 1, url: 'https://img1.doubanio.com/view/photo/l/public/p12345.jpg', tags: ['广播'], meta: {}, path: '广播'}],
        });
        const task = new Files();
        task.init(async () => {
            fetchCalls++;
            return okUploadResponse();
        }, logger, 1, {}, db, {uid: 'alice'}, false);

        await assert.rejects(() => task.run(), err => err instanceof TaskError);
        assert.equal(fetchCalls, 0, `expected 0 fetch calls for cloudName=${JSON.stringify(badCloudName)}`);
    }
});

await check('valid doubanio.com upload through Service.getFetchURL omits cookies while Douban requests include them', async () => {
    const fetchCalls = [];
    const fakeGlobalFetch = async (resource, init) => {
        fetchCalls.push({resource, init});
        return okUploadResponse();
    };
    const signal = () => ({addListener() {}});
    class CustomEvent extends Event {
        constructor(type, options = {}) { super(type); this.detail = options.detail; }
    }
    const serviceContext = vm.createContext({
        console, URL, URLSearchParams, EventTarget, Event, CustomEvent, Request,
        setTimeout, clearTimeout, Date, fetch: fakeGlobalFetch,
        chrome: {
            runtime: {onConnect: signal(), onInstalled: signal(), onSuspend: signal()},
            storage: {onChanged: signal(), session: {async get() { return {}; }, async set() {}}},
        },
    });
    const synthetic = exports => new vm.SyntheticModule(Object.keys(exports), function () {
        for (const [k, v] of Object.entries(exports)) this.setExport(k, v);
    }, {context: serviceContext});
    const queueMod = new vm.SourceTextModule(source('services/AsyncBlockingQueue.js'), {context: serviceContext});
    const eventMod = new vm.SourceTextModule(source('services/StateChangeEvent.js'), {context: serviceContext});
    const loggerMod = new vm.SourceTextModule(source('services/Logger.js'), {context: serviceContext});
    const taskErrorMod = new vm.SourceTextModule(source('services/TaskError.js'), {context: serviceContext});
    const validationMod = new vm.SourceTextModule(source('tasks/_validation.js'), {context: serviceContext});
    await taskErrorMod.link(() => {}); await taskErrorMod.evaluate();
    await validationMod.link(() => taskErrorMod); await validationMod.evaluate();
    const defaults = synthetic({default: class FakeTask {}});
    const serviceMod = new vm.SourceTextModule(source('service.js'), {context: serviceContext});
    await serviceMod.link(specifier => ({
        './settings.js': synthetic({default: {load: async () => ({}), apply() {}}, SERVICE_SETTINGS: {}}),
        './services/Job.js': synthetic({default: class FakeJob {}}),
        './services/AsyncBlockingQueue.js': queueMod,
        './services/StateChangeEvent.js': eventMod,
        './services/Logger.js': loggerMod,
        './services/diagnostics.js': synthetic({recordDiagnostic: async () => {}, newDiagnosticRunId: () => 'run-1'}),
        './tasks/migrate/MigrationTask.js': synthetic({validId: v => Number(v), countVersionRows: async () => 0}),
        './tasks/_validation.js': validationMod,
    })[specifier] || defaults);
    await serviceMod.evaluate();
    const Service = serviceMod.namespace.default;

    const fakeService = {
        requestInterval: 0,
        adaptivePacing: false,
        logger,
        _currentJob: null,
        continue: async () => {},
        dispatchEvent() {},
    };
    const wrappedFetch = Service.getFetchURL(fakeService);

    cloudNameRef.value = 'valid-cloud';
    const db = createStorage({
        files: [{id: 1, url: 'https://img1.doubanio.com/view/photo/l/public/p12345.jpg', tags: ['广播'], meta: {}, path: '广播'}],
    });
    const task = new Files();
    task.init(wrappedFetch, logger, 1, {}, db, {uid: 'alice'}, false);
    await task.run();

    await wrappedFetch('https://www.douban.com/mine/', {}, true);

    assert.equal(fetchCalls.length, 2);
    assert.equal(fetchCalls[0].resource, 'https://api.cloudinary.com/v1_1/valid-cloud/image/upload');
    assert.equal(fetchCalls[0].init.credentials, 'omit');
    assert.equal(fetchCalls[1].resource, 'https://www.douban.com/mine/');
    assert.equal(fetchCalls[1].init.credentials, 'include');
});

await check('GeneralPanel validates 同步图片.cloudName before saving and allows clearing', async () => {
    const saved = [];
    const notifications = [];
    const makeEl = (initial = {}) => {
        const listeners = new Map();
        return {
            value: '',
            checked: false,
            textContent: '',
            className: '',
            dataset: {},
            disabled: false,
            classList: {
                add() {},
                remove() {},
                toggle() {},
            },
            setAttribute() {},
            removeAttribute() {},
            append() {},
            closest() { return null; },
            querySelector() { return makeEl(); },
            querySelectorAll() { return []; },
            addEventListener(type, fn) {
                if (!listeners.has(type)) listeners.set(type, []);
                listeners.get(type).push(fn);
            },
            async click() {
                for (const fn of listeners.get('click') || []) {
                    await fn({currentTarget: this});
                }
            },
            ...initial,
        };
    };

    const inputs = {
        'service.debug': makeEl({checked: false}),
        'service.adaptivePacing': makeEl({checked: true}),
        'service.requestInterval': makeEl({value: '1'}),
        '同步图片.cloudName': makeEl({value: ''}),
    };
    const saveButton = makeEl();
    const resetButton = makeEl();
    const generalPanelEl = makeEl();
    const accountPanelEl = makeEl();
    const accountErrorEl = makeEl();
    const servicePanelEl = makeEl();

    const selectors = {
        '.page-tab-content[name="general"]': generalPanelEl,
        '.page-tab-content[name="service"]': servicePanelEl,
        '#account': accountPanelEl,
        '#account-error': accountErrorEl,
        '.button[name="save"]': saveButton,
        '.button[name="reset"]': resetButton,
        '[name="service.debug"]': inputs['service.debug'],
        '[name="service.adaptivePacing"]': inputs['service.adaptivePacing'],
        '[name="service.requestInterval"]': inputs['service.requestInterval'],
        '[name="同步图片.cloudName"]': inputs['同步图片.cloudName'],
    };

    const $ = el => ({
        prop(name, val) { el[name] = val; return this; },
        trigger() { return this; },
        find() {
            const found = makeEl();
            return Object.assign([found], {
                click() { return this; },
                parent() { return {toggleClass() {}}; },
                data() {},
                scrollTop() {},
                prop() { return 0; },
            });
        },
    });

    const optionsContext = vm.createContext({
        console, $, URL, Blob,
        confirm: () => true,
        alert() {},
        window: {addEventListener() {}},
        document: {
            querySelector: sel => selectors[sel] || makeEl(),
            createElement: () => makeEl(),
            body: {appendChild() {}},
        },
        chrome: {
            storage: {onChanged: {addListener() {}}},
        },
    });

    const synthetic = exports => new vm.SyntheticModule(Object.keys(exports), function () {
        for (const [k, v] of Object.entries(exports)) this.setExport(k, v);
    }, {context: optionsContext});

    const uiMod = new vm.SourceTextModule(source('ui/interactions.js'), {context: optionsContext});
    const notificationMod = synthetic({default: {show: (msg, opts) => notifications.push({msg, opts})}});
    await uiMod.link(specifier => {
        if (specifier === './notification.js') return notificationMod;
        throw new Error(`Unexpected import in interactions.js: ${specifier}`);
    });

    const optionsMod = new vm.SourceTextModule(source('options.js'), {context: optionsContext});
    await optionsMod.link(specifier => ({
        './settings.js': synthetic({
            SERVICE_SETTINGS: {'service.debug': false, 'service.adaptivePacing': true, 'service.requestInterval': 1000},
            TASK_FILES_SETTINGS: {'同步图片.cloudName': ''},
            default: {
                async load() {
                    return {
                        'service.debug': false,
                        'service.adaptivePacing': true,
                        'service.requestInterval': 1000,
                        '同步图片.cloudName': '',
                    };
                },
                async save(values) { saved.push(clone(values)); },
            },
        }),
        './services/ServiceProxy.js': synthetic({
            default: {
                getProxy() {
                    return {
                        async loadSettings() {},
                        addEventListener() {},
                        async getProperty(name) { return name === 'status' ? 1 : null; },
                    };
                },
            },
        }),
        './ui/notification.js': notificationMod,
        './ui/tab.js': synthetic({default: {render() {}}}),
        './services/diagnostics.js': synthetic({getDiagnosticReport: async () => ({})}),
        './ui/task-progress.js': synthetic({default: class { render() {} }}),
        './ui/interactions.js': uiMod,
        './ui/safe-content.js': synthetic({default: {url: v => v}}),
    })[specifier]);

    await optionsMod.evaluate();
    await new Promise(resolve => setImmediate(resolve));

    // Invalid path-traversal cloudName must be rejected before Settings.save
    inputs['同步图片.cloudName'].value = 'demo/../other-endpoint';
    await saveButton.click();
    assert.equal(saved.length, 0);
    assert(notifications.some(n => n.opts?.type === 'danger' && /Cloudinary cloud name/.test(n.msg)));

    // Empty / whitespace cloudName is allowed so users can clear the setting
    inputs['同步图片.cloudName'].value = '   ';
    await saveButton.click();
    assert.equal(saved.length, 1);
    assert.equal(saved[0]['同步图片.cloudName'], '');

    // Valid cloudName is trimmed and saved
    inputs['同步图片.cloudName'].value = '  valid-cloud_123  ';
    await saveButton.click();
    assert.equal(saved.length, 2);
    assert.equal(saved[1]['同步图片.cloudName'], 'valid-cloud_123');
});

console.log(`files cloudinary regression: ${checks} passed`);
