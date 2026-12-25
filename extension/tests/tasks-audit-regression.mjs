// Run: node --experimental-vm-modules extension/tests/tasks-audit-regression.mjs
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {resolve, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import vm from 'node:vm';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const context = vm.createContext({console, URL, URLSearchParams, EventTarget});
const modules = new Map();
function synthetic(path, exports) {
    const module = new vm.SyntheticModule(Object.keys(exports), function () {
        for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
    }, {context});
    modules.set(resolve(root, path), module);
}
synthetic('storage.js', {default: class Storage {}});
synthetic('settings.js', {TASK_FILES_SETTINGS: {}, default: {
    async load() { return {cloudName: 'test-cloud'}; },
    apply(target, settings) { Object.assign(target, settings); },
}});
const diagnosticEvents = [];
synthetic('services/diagnostics.js', {recordDiagnostic: async (runId, event, details) => {
    diagnosticEvents.push({runId, event, details: clone(details)});
}});
async function load(path) {
    const absolute = resolve(root, path);
    if (modules.has(absolute)) return modules.get(absolute);
    const module = new vm.SourceTextModule(readFileSync(absolute, 'utf8'), {context, identifier: absolute});
    modules.set(absolute, module);
    await module.link(specifier => load(resolve(dirname(absolute), specifier)));
    return module;
}
async function taskClass(name) {
    const module = await load(`tasks/${name}.js`);
    if (module.status !== 'evaluated') await module.evaluate();
    return module.namespace.default;
}
const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
function table(key = 'id', initial = []) {
    const rows = new Map(initial.map(row => [row[key], clone(row)]));
    const tbl = {
        rows,
        async get(id) {
            if (typeof id === 'object') return clone([...rows.values()].find(row =>
                Object.entries(id).every(([field, value]) => row[field] === value)));
            return clone(rows.get(id));
        },
        async put(row) { rows.set(row[key] ?? rows.size + 1, clone(row)); },
        async add(row) {
            if (rows.has(row[key])) throw Object.assign(new Error('duplicate'), {name: 'ConstraintError'});
            rows.set(row[key] ?? rows.size + 1, clone(row));
        },
        async update(id, changes) { rows.set(id, {...rows.get(id), ...clone(changes)}); },
        async delete(id) { rows.delete(id); },
        async bulkGet(keys) { return Promise.all(keys.map(id => tbl.get(id))); },
        async bulkPut(items) { for (const item of items) await tbl.put(item); },
        async bulkAdd(items) { for (const item of items) await tbl.add(item); },
        async bulkDelete(keys) { for (const id of keys) await tbl.delete(id); },
        where(field) {
            return {
                equals(value) { return {async delete() {
                    for (const [id, row] of rows) if (row[field] === value) rows.delete(id);
                }}; },
                anyOf(values) {
                    const set = new Set(values);
                    return {async toArray() {
                        const matched = [];
                        for (const row of rows.values()) if (set.has(row[field])) matched.push(clone(row));
                        return matched;
                    }};
                },
            };
        },
    };
    return tbl;
}
function storage(initialVersions = []) {
    const result = {version: table('table', initialVersions), transaction: async (...args) => args.at(-1)()};
    for (const name of ['note', 'review', 'annotation', 'photo', 'album', 'interest', 'follower',
        'following', 'blacklist', 'status', 'board', 'files', 'doulist', 'doulistItem', 'doumail', 'doumailContact']) {
        result[name] = table();
    }
    result.table = name => result[name];
    return result;
}
function json(data, status = 200) { return {status, json: async () => clone(data)}; }
function html(text, status = 200) { return {status, text: async () => text}; }
const logger = {debug() {}, warning() {}, error() {}};
async function setup(name, fetch, db = storage(), user = {id: 1}) {
    const Type = await taskClass(name);
    const task = new Type();
    task.init(fetch, logger, 2, {cookies: {ck: 'test'}}, db, user, false);
    return {task, db};
}
let checks = 0;
async function check(title, run) {
    await run();
    checks++;
    console.log(`ok ${checks} - ${title}`);
}

for (const name of ['note', 'review', 'photo', 'following', 'follower']) {
    await check(`${name}: missing profile count still queries and rejects malformed API response`, async () => {
        let requests = 0;
        const db = storage([{table: name === 'photo' ? 'photo' : name, version: 1}]);
        const {task} = await setup(name, async () => { requests++; return json({code: 401}); }, db);
        await assert.rejects(() => task.run(), /接口响应格式错误/);
        assert.equal(requests, 1);
        assert.equal((await db.version.get(name)).version, 1);
    });
}
await check('note: API count is authoritative and successful content publishes its version', async () => {
    const {task, db} = await setup('note', async url => url.includes('/rexxar/') ?
        json({total: 1, notes: [{id: '10', url: 'https://www.douban.com/note/10/', update_time: 'new'}]}) :
        html('<div id="link-report"><div class="note">Complete content</div></div>'));
    await task.run();
    assert.equal((await db.note.get(10)).note.fulltext, 'Complete content');
    assert.equal(task.total, 1);
    assert.equal(task.completion, 1);
    assert.equal((await db.version.get('note')).version, 2);
});
for (const name of ['note', 'review', 'annotation']) {
    await check(`${name}: failed detail fetch preserves old content and old published version`, async () => {
        const db = storage([{table: name, version: 1}]);
        const old = {id: 10, version: 1, [name]: {fulltext: 'Saved full content', update_time: 'old'}};
        await db[name].put(old);
        const entry = {id: '10', url: `https://www.douban.com/${name}/10/`, update_time: 'new'};
        const data = name === 'annotation' ? {total: 1, collections: [{subject: {id: 8}, annotations: [entry]}]} :
            {total: 1, [`${name}s`]: [entry]};
        const {task} = await setup(name, async url => url.includes('/rexxar/') ? json(data) : html('', 403), db,
            {id: 1, [`${name}s_count`]: 1});
        await assert.rejects(() => task.run(), /正文获取失败/);
        assert.deepEqual(await db[name].get(10), old);
        assert.equal((await db.version.get(name)).version, 1);
    });
}
await check('review: an HTML page without review content is a failure', async () => {
    const {task} = await setup('review', async () => html('<html><form>Log in</form></html>'));
    await assert.rejects(() => task.fetchReview('https://movie.douban.com/review/10/'), /无法识别评论正文/);
});
await check('note: a positive API total with an empty page cannot pass as complete', async () => {
    const {task} = await setup('note', async () => json({total: 60, notes: []}));
    await assert.rejects(() => task.run(), /分页内容缺失/);
});
await check('status: new backup starts at newest, not at the old oldest cursor', async () => {
    const db = storage([{table: 'status', version: 1, lastId: '10'}]);
    const cursors = [];
    const {task} = await setup('status', async url => {
        cursors.push(new URL(url).searchParams.get('max_id'));
        return json({items: cursors.length === 1 ? [{status: {id: '20', text: 'new'}}] : []});
    }, db);
    await task.run();
    assert.deepEqual(cursors, ['', '20']);
    assert.equal((await db.status.get(20)).status.text, 'new');
});
await check('status: resumed job keeps its own persisted cursor', async () => {
    const db = storage([{table: 'status', version: 2, lastId: '10'}]);
    const cursors = [];
    const {task} = await setup('status', async url => {
        cursors.push(new URL(url).searchParams.get('max_id'));
        return json({items: []});
    }, db);
    await task.run();
    assert.deepEqual(cursors, ['10']);
});
await check('status: failed first request cannot leave an old cursor attached to the new version', async () => {
    const db = storage([{table: 'status', version: 1, lastId: '10'}]);
    const {task} = await setup('status', async () => json({}, 503), db);
    await assert.rejects(() => task.run(), /服务器返回错误/);
    assert.equal((await db.version.get('status')).lastId, '');
});
await check('status: malformed data and repeated pages fail explicitly', async () => {
    const first = await setup('status', async () => json({code: 403}));
    await assert.rejects(() => first.task.run(), /接口响应格式错误/);
    let requests = 0;
    const second = await setup('status', async () => {
        assert(++requests < 6, 'pagination must stop');
        return json({items: [{status: {id: '20'}}, {status: {id: '10'}}]});
    });
    await assert.rejects(() => second.task.run(), /分页.*重复|分页未前进/);
});
await check('status: falls back to web pages when mobile API truncates at page 1 and reports honest count', async () => {
    const parser = await load('services/html_parser.js');
    const parse = parser.namespace.default;
    const warnings = [];
    const checkpoints = [];
    const apiStatuses = Array.from({length: 10}, (_, i) => ({
        status: {id: String(200 - i), text: `api-${200 - i}`, author: {name: 'Alice', uid: 'alice'}, from_api: true},
    }));
    const webPage1 = `
      <div class="stream-items">
        <div class="status-item" data-sid="200"><div class="hd"><a href="https://www.douban.com/people/alice/">Alice</a></div><div class="status-saying"><blockquote><p>web-overwrite-blocked</p></blockquote></div></div>
        <div class="status-item" data-sid="190"><div class="hd"><a href="https://www.douban.com/people/alice/">Alice</a></div><div class="status-saying"><blockquote><p>page1-old</p></blockquote></div></div>
      </div>
      <div class="paginator"><span class="next"><a href="?p=2">后页</a></span></div>
    `;
    const webPage2 = `
      <div class="stream-items">
        <div class="status-item" data-sid="189">
          <div class="hd"><a href="https://www.douban.com/people/alice/">Alice</a></div>
          <div class="status-saying"><blockquote><p>outer reshare</p></blockquote></div>
          <div class="status-item" data-sid="99">
            <div class="hd"><a href="https://www.douban.com/people/bob/">Bob</a></div>
            <div class="status-saying"><blockquote><p>inner original</p></blockquote></div>
          </div>
          <div class="actions"><span class="created_at" title="2026-11-01 10:00:00">11月1日</span></div>
        </div>
      </div>
    `;
    const {task, db} = await setup('status', async url => {
        if (url.includes('/rexxar/')) {
            const maxId = new URL(url).searchParams.get('max_id');
            return json({items: maxId === '' ? apiStatuses : []});
        }
        if (url.includes('?p=1')) return html(webPage1);
        if (url.includes('?p=2')) return html(webPage2);
        return html('');
    }, storage(), {id: 1, uid: 'alice', statuses_count: 13});
    task.parseHTML = parse;
    task.logger = {debug() {}, warning: m => warnings.push(m), error() {}};
    task.saveCheckpoint = async () => checkpoints.push(clone(task.checkpoint));
    await task.run();
    assert.equal(db.status.rows.size, 12);
    assert.equal((await db.status.get(200)).status.from_api, true, 'API status must not be overwritten by web');
    assert.equal(await db.status.get(99), undefined, 'nested reshared status-item must not be saved as top-level row');
    const reshare = await db.status.get(189);
    assert.equal(reshare.status.text, 'outer reshare');
    assert.equal(reshare.status.reshared_status.id, '99');
    assert.equal(reshare.status.reshared_status.text, 'inner original');
    assert.equal(task.total, 13);
    assert.equal(task.completion, 12);
    assert.equal(task.checkpoint, null);
    assert(checkpoints.some(cp => cp?.kind === 'status-web-v1' && cp.nextPage === 2));
    assert(warnings.some(m => m.includes('10 / 13')) && warnings.some(m => m.includes('1 条')));
});
await check('status: web fallback resumes from checkpoint and rejects challenge pages', async () => {
    const parser = await load('services/html_parser.js');
    const parse = parser.namespace.default;
    let calledApi = false;
    const {task, db} = await setup('status', async url => {
        if (url.includes('/rexxar/')) { calledApi = true; return json({items: []}); }
        assert(url.includes('?p=2'), 'resumed web fallback must start at checkpoint page');
        return html('<div class="status-item" data-sid="55"><div class="status-saying"><blockquote><p>resumed</p></blockquote></div></div>');
    }, storage([{table: 'status', version: 2}]), {id: 1, uid: 'alice', statuses_count: 1});
    task.parseHTML = parse;
    task.checkpoint = {kind: 'status-web-v1', nextPage: 2};
    await task.run();
    assert.equal(calledApi, false);
    assert.equal((await db.status.get(55)).status.text, 'resumed');
    assert.equal(task.completion, 1);

    const blocked = await setup('status', async url => url.includes('/rexxar/') ?
        json({items: []}) : {status: 200, url: 'https://www.douban.com/misc/sorry?original-url=x', text: async () => '<html><title>禁止访问</title></html>'},
        storage(), {id: 1, uid: 'alice', statuses_count: 5});
    blocked.task.parseHTML = parse;
    await assert.rejects(() => blocked.task.run(), err => err.httpStatus === 429 && /访问限制/.test(err.message));
});
function interestFetch({failSlice = false} = {}) {
    return async url => {
        const params = new URL(url).searchParams;
        if (!params.has('type')) return json({total: 51});
        if (params.get('type') !== 'game' || params.get('status') !== 'mark') return json({total: 0, interests: []});
        const start = Number(params.get('start'));
        if (params.get('count') === '50' && start === 0) return json({}, 500);
        if (failSlice && params.get('count') === '1' && start === 3) return json({}, 500);
        return json({total: 51, interests: [{id: start + 1, subject: {id: start + 1000}, status: 'mark'}]});
    };
}
await check('interest: 500 recovery updates pagination and fetches the second page', async () => {
    const {task, db} = await setup('interest', interestFetch());
    await task.run();
    assert.equal(db.interest.rows.size, 51);
    assert(await db.interest.get(51));
    assert.equal((await db.version.get('interest')).version, 2);
});
await check('interest: unrecovered slices retain useful rows and report failure without publishing', async () => {
    const db = storage([{table: 'interest', version: 1}]);
    const {task} = await setup('interest', interestFetch({failSlice: true}), db);
    await assert.rejects(() => task.run(), /部分书影音标记获取失败/);
    assert.equal(db.interest.rows.size, 50);
    assert.equal((await db.version.get('interest')).version, 1);
});
await check('interest: malformed total and invalid subject IDs fail before writes', async () => {
    const {task, db} = await setup('interest', async () => json({code: 403}));
    await assert.rejects(() => task.getTotal(), /有效总数/);
    await assert.rejects(() => task.processInterest({id: 8, subject: {}}, 2, 'book'), /有效 ID/);
    assert.equal(db.interest.rows.size, 0);
});
for (const failWrite of [false, true]) {
    await check(`interest: primary-key replacement ${failWrite ? 'rolls back on failure' : 'commits atomically'}`, async () => {
        const {task, db} = await setup('interest', async () => { throw new Error('no network expected'); });
        const old = {id: 7, subject: 100, version: 1, type: 'book', status: 'mark',
            interest: {id: 7, subject: {id: 100}, status: 'mark'}};
        await db.interest.put(old);
        const put = db.interest.put;
        let transactions = 0;
        db.transaction = async (mode, target, execute) => {
            assert.equal(mode, 'rw');
            assert.equal(target, db.interest);
            transactions++;
            const before = clone([...target.rows]);
            try { return await execute(); }
            catch (error) {
                target.rows.clear();
                for (const [key, row] of before) target.rows.set(key, row);
                throw error;
            }
        };
        db.interest.put = async row => {
            assert.equal(transactions, 1, 'replacement must be inside the transaction');
            if (failWrite) throw new Error('storage quota exceeded');
            await put(row);
        };
        const replace = () => task.processInterest({id: 8, subject: {id: 100}, status: 'done'}, 2, 'book');
        if (failWrite) {
            await assert.rejects(replace, /storage quota exceeded/);
            assert.deepEqual(await db.interest.get(7), old);
            assert.equal(await db.interest.get(8), undefined);
            assert.equal(task.completion, 0);
        } else {
            await replace();
            assert.equal(await db.interest.get(7), undefined);
            assert.equal((await db.interest.get(8)).status, 'done');
            assert.equal(task.completion, 1);
        }
    });
}
await check('board: storage failures propagate and do not advance lastId', async () => {
    const db = storage([{table: 'board', version: 1, lastId: 1}]);
    db.board.add = async () => { throw Object.assign(new Error('full'), {name: 'QuotaExceededError'}); };
    const {task} = await setup('board', async () => html('<div id="comments"><div class="comment-item" data-cid="2"><a>A</a>text<span class="pl">2026-10-01</span></div></div>'), db);
    await assert.rejects(() => task.run(), /full/);
    assert.equal((await db.version.get('board')).lastId, 1);
});
await check('photo: a forbidden album page fails without publishing a complete snapshot', async () => {
    const db = storage([{table: 'photo', version: 1}]);
    const {task} = await setup('photo', async url => url.includes('/rexxar/') ?
        json({total: 1, photo_albums: [{id: '10', url: 'https://www.douban.com/photos/album/10/?sortby=time'}]}) : html('', 403), db);
    await assert.rejects(() => task.run(), /服务器返回错误/);
    assert.equal((await db.version.get('photo')).version, 1);
});
await check('photo: changing a photo preserves an independent history snapshot', async () => {
    const db = storage();
    await db.photo.put({id: 12, album: 10, version: 1, photo: {description: 'old', cover: 'old.jpg', raw: 'old-large.jpg'}});
    let albumURL;
    const {task} = await setup('photo', async url => {
        if (url.includes('/rexxar/')) return json({total: 1, photo_albums: [{id: '10', privacy: 'public', url: 'https://www.douban.com/photos/album/10/?sortby=time'}]});
        albumURL = new URL(url);
        return html('<a class="photolst_photo" href="https://www.douban.com/photos/photo/12/" title="new"><img src="https://img.doubanio.com/m/new.jpg"></a>');
    }, db);
    await task.run();
    const saved = await db.photo.get(12);
    assert.equal(saved.history[1].description, 'old');
    assert.equal(saved.history[1].cover, 'old.jpg');
    assert.equal(saved.photo.description, 'new');
    assert.equal(albumURL.searchParams.get('sortby'), 'time');
    assert.equal(albumURL.searchParams.get('m_start'), '0');
});
for (const status of [401, 403, 429]) {
    await check(`files: HTTP ${status} does not mark a failed upload saved`, async () => {
        const db = storage();
        const row = {id: 1, url: 'https://img.doubanio.com/test.jpg', tags: ['test'], meta: {}, path: 'test'};
        await db.files.put(row);
        db.files.filter = () => ({count: async () => 1, limit: () => ({toArray: async () => [clone(row)]})});
        const {task} = await setup('files', async () => json({error: {message: 'denied'}}, status), db);
        task.extractImages = async () => {};
        await assert.rejects(() => task.run(), /Cloudinary 接口返回错误/);
        assert.equal((await db.files.get(1)).save, undefined);
    });
}
await check('files: local storage errors are not swallowed', async () => {
    const {task, db} = await setup('files', async () => { throw new Error('unused'); });
    db.files.add = async () => { throw Object.assign(new Error('full'), {name: 'QuotaExceededError'}); };
    await assert.rejects(() => task.addFile('https://img1.doubanio.com/a.jpg', [], {}, 'test'), /full/);
});
await check('files: extractImages preloads albums, pre-filters <img outside rw tx, deduplicates first-seen, and writes in one rw tx', async () => {
    const db = storage();
    let rwTxCount = 0;
    let inRwTx = false;
    db.transaction = async (mode, ...args) => {
        const fn = args.at(-1);
        if (String(mode).includes('rw')) {
            rwTxCount++;
            inRwTx = true;
            try { return await fn(); } finally { inRwTx = false; }
        }
        return await fn();
    };
    for (const name of ['album', 'photo', 'note', 'review', 'annotation', 'status']) {
        db[name].toArray = async () => [...db[name].rows.values()].map(clone);
    }
    let albumGetCalls = 0;
    db.album.get = async () => { albumGetCalls++; return undefined; };
    await db.album.put({id: 10, album: {title: '旅行/2026', description: 'desc', url: 'https://www.douban.com/photos/album/10/', cover_url: 'https://img.doubanio.com/dup.jpg'}});
    await db.photo.put({id: 100, album: 10, photo: {description: 'p1', url: 'https://www.douban.com/photos/photo/100/', cover: 'https://img.doubanio.com/dup.jpg', raw: 'https://img.doubanio.com/p1-raw.jpg'}});
    await db.photo.put({id: 101, album: 999, photo: {description: 'orphan', url: 'https://www.douban.com/photos/photo/101/', cover: '', raw: 'https://img.doubanio.com/orphan-raw.jpg'}});
    await db.note.put({id: 1, note: {title: 'Plain Note', abstract: 'a', url: 'https://www.douban.com/note/1/', fulltext: '<p>No images here</p>'}});
    await db.note.put({id: 2, note: {title: 'Pic Note', abstract: 'b', url: 'https://www.douban.com/note/2/', fulltext: '<p><IMG src="https://img.doubanio.com/note-img.jpg"></p>'}});
    await db.review.put({id: 3, review: {title: 'Plain Review', abstract: 'c', url: 'https://book.douban.com/review/3/', fulltext: 'text only'}});
    await db.annotation.put({id: 4, annotation: {title: 'Pic Ann', abstract: 'd', url: 'https://book.douban.com/annotation/4/', fulltext: '<div><img src="https://img.doubanio.com/ann-img.jpg"></div>'}});
    await db.status.put({id: 5, status: {sharing_url: 'https://www.douban.com/people/1/status/5/', images: [{large: {url: 'https://img.doubanio.com/dup.jpg'}, normal: {url: 'https://img.doubanio.com/st-n.jpg'}}]}});

    // Use url-keyed files table to verify ConstraintError on existing rows and first-seen dedup
    const existingUrls = new Set(['https://img.doubanio.com/ann-img.jpg']);
    const added = [];
    db.files.add = async row => {
        assert.equal(inRwTx, true, 'files.add must run inside rw transaction');
        if (existingUrls.has(row.url)) throw Object.assign(new Error('dup'), {name: 'ConstraintError'});
        existingUrls.add(row.url);
        added.push(clone(row));
    };

    const parser = await load('services/html_parser.js');
    const parse = parser.namespace.default;
    const {task} = await setup('files', async () => { throw new Error('unused'); }, db);
    let parseCalls = 0;
    task.parseHTML = (htmlStr, url) => {
        assert.equal(inRwTx, false, 'parseHTML must not run inside rw transaction');
        parseCalls++;
        return parse(htmlStr, url);
    };

    await task.extractImages();
    assert.equal(albumGetCalls, 0, 'extractImages must not issue per-photo album.get lookups');
    assert.equal(parseCalls, 2, 'parseHTML must skip note/review/annotation rows without <img');
    assert.equal(rwTxCount, 1, 'extractImages must write all candidates in one rw transaction');

    const byUrl = new Map(added.map(r => [r.url, r]));
    assert.deepEqual(byUrl.get('https://img.doubanio.com/dup.jpg').tags, ['相册'], 'first-seen album cover must win deduplication');
    assert.equal(byUrl.get('https://img.doubanio.com/p1-raw.jpg').path, '相册/旅行／2026');
    assert.equal(byUrl.get('https://img.doubanio.com/orphan-raw.jpg').path, '相册/未命名相册');
    assert.equal(byUrl.get('https://img.doubanio.com/orphan-raw.jpg').meta.caption, '未命名相册');
    assert.equal(byUrl.get('https://img.doubanio.com/note-img.jpg').path, '日记/Pic Note');
    assert.equal(byUrl.get('https://img.doubanio.com/st-n.jpg').path, 'thumbnail');
    assert.equal(byUrl.has('https://img.doubanio.com/ann-img.jpg'), false, 'existing URL ConstraintError must be swallowed');

    // Non-ConstraintError inside the single rw transaction must propagate
    db.files.add = async () => { throw Object.assign(new Error('disk full'), {name: 'QuotaExceededError'}); };
    await assert.rejects(() => task.extractImages(), /disk full/);
});
await check('files: run uses id keyset pagination across pages and skips empty URLs', async () => {
    const db = storage();
    // Seed 105 rows: ids 10..114, with id 12 already saved and id 15 having empty url
    for (let i = 0; i < 105; i++) {
        const id = 10 + i;
        await db.files.put({
            id,
            url: id === 15 ? '' : `https://img.doubanio.com/f-${id}.jpg`,
            tags: ['照片'],
            meta: {caption: `c=${id}`, alt: 'a|b', from: 'u'},
            path: '相册/test',
            ...(id === 12 ? {save: {public_id: 'already'}} : {}),
        });
    }
    const aboveCursors = [];
    db.files.filter = pred => ({
        count: async () => [...db.files.rows.values()].filter(pred).length,
    });
    db.files.where = field => {
        assert.equal(field, 'id');
        return {
            above(lastId) {
                aboveCursors.push(lastId);
                return {
                    filter(pred) {
                        return {
                            limit(n) {
                                return {
                                    toArray: async () => [...db.files.rows.values()]
                                        .filter(r => r.id > lastId)
                                        .sort((a, b) => a.id - b.id)
                                        .filter(pred)
                                        .slice(0, n)
                                        .map(clone),
                                };
                            },
                        };
                    },
                };
            },
        };
    };
    const uploadedBodies = [];
    const {task} = await setup('files', async (url, init, continuous) => {
        assert.equal(url, 'https://api.cloudinary.com/v1_1/test-cloud/image/upload');
        assert.equal(init.method, 'POST');
        assert.equal(continuous, true);
        uploadedBodies.push(Object.fromEntries(init.body.entries()));
        return json({public_id: 'p', secure_url: 'https://res.cloudinary.com/p.jpg'});
    }, db, {id: 1, uid: 'u1'});
    task.extractImages = async () => {};

    await task.run();
    // 104 unsaved rows: page 1 has ids 10,11,13..110 (lastId=110), page 2 has ids 111..114 (4 rows < 100 -> stops)
    assert.deepEqual(aboveCursors, [0, 110]);
    assert.equal(uploadedBodies.length, 103);
    assert.deepEqual((await db.files.get(15)).save, {skip: true});
    assert.equal((await db.files.get(12)).save.public_id, 'already');
    assert.equal((await db.files.get(114)).save.public_id, 'p');
    const first = uploadedBodies.find(b => b.file === 'https://img.doubanio.com/f-10.jpg');
    assert.equal(first.upload_preset, 'douban');
    assert.equal(first.folder, 'u1/相册/test');
    assert.equal(first.context, 'caption=c\\=10|alt=a\\|b|from=u');
    assert.equal(task.completion, 104);
});
await check('files: run bounds upload concurrency and isolates errors without claiming new rows', async () => {
    const makeKeysetDb = async count => {
        const db = storage();
        for (let i = 1; i <= count; i++) {
            await db.files.put({id: i, url: `https://img.doubanio.com/c-${i}.jpg`, tags: ['照片'], meta: {}, path: 'p'});
        }
        db.files.filter = pred => ({count: async () => [...db.files.rows.values()].filter(pred).length});
        db.files.where = () => ({
            above: lastId => ({
                filter: pred => ({
                    limit: n => ({
                        toArray: async () => [...db.files.rows.values()]
                            .filter(r => r.id > lastId)
                            .sort((a, b) => a.id - b.id)
                            .filter(pred)
                            .slice(0, n)
                            .map(clone),
                    }),
                }),
            }),
        });
        return db;
    };

    // Bounded concurrency check (maxInFlight === 4) and single this.fetch resolution
    const db1 = await makeKeysetDb(10);
    let inFlight = 0;
    let maxInFlight = 0;
    const {task: t1} = await setup('files', async () => {
        inFlight++;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        await new Promise(r => setTimeout(r, 5));
        inFlight--;
        return json({public_id: 'ok', secure_url: 'https://res.cloudinary.com/ok.jpg'});
    }, db1, {id: 1, uid: 'u1'});
    let fetchGetterCalls = 0;
    const rawFetch = t1.fetch;
    Object.defineProperty(t1, 'fetch', {get() { fetchGetterCalls++; return rawFetch; }});
    t1.extractImages = async () => {};
    await t1.run();
    assert.equal(maxInFlight, 4, 'uploads must run concurrently bounded at UPLOAD_CONCURRENCY=4');
    assert.equal(fetchGetterCalls, 1, 'this.fetch should be resolved once per run');

    // Error isolation: row 2 fails with 500 while rows 1, 3, 4 are in-flight; rows 5..10 must never start,
    // and in-flight rows must settle before run() rejects.
    const db2 = await makeKeysetDb(10);
    const started = [];
    let active = 0;
    const {task: t2} = await setup('files', async (_url, init) => {
        const fileUrl = init.body.get('file');
        const id = Number(fileUrl.match(/c-(\d+)\.jpg/)[1]);
        started.push(id);
        active++;
        try {
            if (id === 2) {
                await new Promise(r => setTimeout(r, 2));
                return json({}, 500);
            }
            await new Promise(r => setTimeout(r, 15));
            return json({public_id: `ok-${id}`, secure_url: `https://res.cloudinary.com/${id}.jpg`});
        } finally {
            active--;
        }
    }, db2, {id: 1, uid: 'u1'});
    t2.extractImages = async () => {};
    await assert.rejects(() => t2.run(), /Cloudinary 接口异常/);
    assert.equal(active, 0, 'all in-flight requests must settle before run() rejects');
    assert.deepEqual(started.sort((a, b) => a - b), [1, 2, 3, 4], 'no new rows may be claimed after first error');
    assert.equal((await db2.files.get(2)).save, undefined, 'failed row must not be marked saved');
    assert.equal((await db2.files.get(1)).save.public_id, 'ok-1', 'settled successful in-flight row is saved');
    assert.equal((await db2.files.get(5)).save, undefined, 'unclaimed row must remain unsaved');
});
for (const name of ['following', 'follower', 'blacklist']) {
    await check(`${name}: worker replay replaces only its partial snapshot`, async () => {
        const db = storage([{table: name, version: 1}]);
        await db[name].put({id: 1, version: 1, user: {id: '100'}});
        await db[name].put({id: 2, version: 2, user: {id: '200'}});
        const fetch = name === 'blacklist' ? async () => html('<div class="obss namel"><dl><img class="imgg" src="https://img.doubanio.com/icon/u200-1.jpg" alt="User"><a class="nbg" href="https://www.douban.com/people/200/"></a></dl></div>') :
            async () => json({total: 1, users: [{id: '200'}]});
        const {task} = await setup(name, fetch, db);
        await task.run();
        assert.equal([...db[name].rows.values()].filter(row => row.version === 2).length, 1);
        assert.equal([...db[name].rows.values()].filter(row => row.version === 1).length, 1);
        assert.equal((await db.version.get(name)).version, 2);
    });
}
for (const [name, user] of [['blacklist', {id: 1}], ['follower', {id: 1, followers_count: 6000}]]) {
    await check(`${name}: HTTP 200 without a list cannot replace a published snapshot`, async () => {
        const db = storage([{table: name, version: 1}]);
        const {task} = await setup(name, async () => html('<html><form>Login</form></html>'), db, user);
        await assert.rejects(() => task.run(), /无法识别/);
        assert.equal((await db.version.get(name)).version, 1);
    });
}
const mailContacts = '<div class="doumail-list"><ul><li><span class="operations"><a class="post_link report" data-id="10"></a></span><div class="title"><a class="url" href="https://www.douban.com/doumail/10/"></a></div></li></ul></div>';
for (const payload of [{err: 'denied', more: false, html: ''}, {more: true, html: ''}]) {
    await check(`doumail: ${payload.err ? 'API errors' : 'empty pages with more=true'} cannot report completion`, async () => {
        const {task, db} = await setup('doumail', async (_url, init) => init?.method === 'POST' ? json(payload) : html(mailContacts));
        await assert.rejects(() => task.run(), /豆邮.*错误|豆邮分页内容重复或缺失/);
        assert.equal(db.doumailContact.rows.size, 0);
    });
}
await check('doumail: repeated pages stop instead of fetching forever', async () => {
    let requests = 0;
    const {task, db} = await setup('doumail', async (_url, init) => {
        if (init?.method !== 'POST') return html(mailContacts);
        assert(++requests < 4);
        return json({more: true, html: '<div class="chat" data="20"><div class="content">Message</div></div>'});
    });
    await assert.rejects(() => task.run(), /豆邮分页内容重复/);
    assert.equal(requests, 2);
    assert.equal((await db.doumail.get(20)).content, 'Message');
});
await check('doumail: wrapped HTML fragments save messages and preserve dates across pages', async () => {
    let requests = 0;
    const {task, db} = await setup('doumail', async (_url, init) => {
        if (init?.method !== 'POST') return html(mailContacts);
        requests++;
        return json({more: requests === 1, html:
            (requests === 1 ? '<div class="split-line">2026-10-16</div>' : '') +
            `<div class="chat" data="${20 + requests}"><div class="info"><span class="time">12:30</span></div><div class="content">Message ${requests}</div></div>`});
    });
    await task.run();
    assert.equal(db.doumail.rows.size, 2);
    assert.equal((await db.doumail.get(21)).datetime, '2026-10-16 12:30');
    assert.equal((await db.doumail.get(22)).datetime, '2026-10-16 12:30');
    assert.equal(db.doumailContact.rows.size, 1);
});
for (const [label, moreValue] of [['undefined', undefined], ['null', null], ['empty string', ''], ['string false', 'false']]) {
    await check(`doumail: treats json.more=${label} as no more pages`, async () => {
        let requests = 0;
        const {task, db} = await setup('doumail', async (_url, init) => {
            if (init?.method !== 'POST') return html(mailContacts);
            requests++;
            const payload = {html: '<div class="chat" data="31"><div class="content">Only page</div></div>'};
            if (moreValue !== undefined) payload.more = moreValue;
            return json(payload);
        });
        await task.run();
        assert.equal(requests, 1);
        assert.equal(db.doumail.rows.size, 1);
        assert.equal(db.doumailContact.rows.size, 1);
        assert.equal(task.completion, 1);
        assert.equal(task.total, 1);
    });
}
for (const [label, moreValue] of [['positive integer 20', 20], ['string true', 'true'], ['positive integer string', '20']]) {
    await check(`doumail: treats json.more=${label} as having more pages`, async () => {
        let requests = 0;
        const {task, db} = await setup('doumail', async (_url, init) => {
            if (init?.method !== 'POST') return html(mailContacts);
            requests++;
            return json({
                more: requests === 1 ? moreValue : false,
                html: `<div class="chat" data="${40 + requests}"><div class="content">Page ${requests}</div></div>`,
            });
        });
        await task.run();
        assert.equal(requests, 2);
        assert.equal(db.doumail.rows.size, 2);
        assert.equal(db.doumailContact.rows.size, 1);
        assert.equal(task.completion, 1);
        assert.equal(task.total, 1);
    });
}
const twoMailContacts = '<div class="doumail-list"><ul>' +
    '<li><span class="operations"><a class="post_link report" data-id="10" data-sname="失效会话"></a></span><div class="title"><a class="url" href="https://www.douban.com/doumail/10/"></a></div></li>' +
    '<li><span class="operations"><a class="post_link report" data-id="11" data-sname="正常联系人"></a></span><div class="title"><a class="url" href="https://www.douban.com/doumail/11/"></a></div></li>' +
    '</ul></div>';
await check('doumail: skips a contact returning json.err and saves remaining valid contacts', async () => {
    const warnings = [];
    const {task, db} = await setup('doumail', async (_url, init) => {
        if (init?.method !== 'POST') return html(twoMailContacts);
        const targetId = init.body.get('target_id');
        if (targetId === '10') return json({err: 'contact_unavailable', more: false, html: ''});
        return json({more: false, html: '<div class="chat" data="110"><div class="content">Saved message</div></div>'});
    });
    task.logger = {debug() {}, warning: msg => warnings.push(msg), error() {}};
    await task.run();
    assert.equal(db.doumailContact.rows.size, 1);
    assert.equal(await db.doumailContact.get(10), undefined);
    assert.equal((await db.doumailContact.get(11)).id, 11);
    assert.equal((await db.doumail.get(110)).content, 'Saved message');
    assert.equal(task.completion, 1);
    assert.equal(task.total, 1);
    assert(warnings.some(m => m.includes('失效会话')));
    assert(warnings.some(m => m.includes('跳过 1 个会话') && m.includes('已保存 1 个有效会话')));
    assert.match(task.warning, /跳过 1 个会话.*已保存 1 个有效会话/);
});
await check('doumail: skips a contact failing on page 2 without leaving orphan messages from page 1', async () => {
    const warnings = [];
    const {task, db} = await setup('doumail', async (_url, init) => {
        if (init?.method !== 'POST') return html(twoMailContacts);
        const targetId = init.body.get('target_id');
        const start = init.body.get('start');
        if (targetId === '10' && start === '0') {
            return json({more: true, html: '<div class="chat" data="101"><div class="content">Page 1 orphan</div></div>'});
        }
        if (targetId === '10') {
            return json({err: 'contact_unavailable', more: false, html: ''});
        }
        return json({more: false, html: '<div class="chat" data="111"><div class="content">Saved message</div></div>'});
    });
    task.logger = {debug() {}, warning: msg => warnings.push(msg), error() {}};
    await task.run();
    assert.equal(await db.doumailContact.get(10), undefined);
    assert.equal(await db.doumail.get(101), undefined);
    assert.equal((await db.doumailContact.get(11)).id, 11);
    assert.equal((await db.doumail.get(111)).content, 'Saved message');
    assert.equal(db.doumail.rows.size, 1);
    assert.match(task.warning, /跳过 1 个会话.*已保存 1 个有效会话/);
});
await check('doumail: fails closed when every contact returns json.err', async () => {
    const {task, db} = await setup('doumail', async (_url, init) => {
        if (init?.method !== 'POST') return html(twoMailContacts);
        return json({err: 'denied', more: false, html: ''});
    });
    await assert.rejects(() => task.run(), /豆邮接口返回错误或无效内容/);
    assert.equal(db.doumailContact.rows.size, 0);
    assert.equal(task.completion, 0);
});
for (const [label, payload] of [
    ['null payload', null],
    ['array payload', []],
    ['non-string html', {more: false, html: null}],
    ['negative more', {more: -1, html: ''}],
    ['NaN more', {more: Number.NaN, html: ''}],
    ['object more', {more: {}, html: ''}],
    ['invalid string more', {more: 'yes', html: ''}],
]) {
    await check(`doumail: rejects invalid loadmore payload (${label})`, async () => {
        const {task, db} = await setup('doumail', async (_url, init) => {
            if (init?.method !== 'POST') return html(mailContacts);
            return {status: 200, json: async () => payload};
        });
        await assert.rejects(() => task.run(), /豆邮接口返回错误或无效内容/);
        assert.equal(db.doumailContact.rows.size, 0);
    });
}
await check('HTML pagination rejects invalid totalPage instead of silently stopping after page one', async () => {
    const helper = await load('tasks/_validation.js');
    const parser = await load('services/html_parser.js');
    const parse = parser.namespace.default;
    assert.equal(helper.namespace.htmlPageCount(parse('<div></div>')), 1);
    assert.equal(helper.namespace.htmlPageCount(parse('<div class="paginator"><span class="thispage" data-total-page="3"></span></div>')), 3);
    assert.throws(() => helper.namespace.htmlPageCount(parse('<div class="paginator"><span class="thispage"></span></div>')), /分页信息无效/);
    assert.throws(() => helper.namespace.htmlPageCount(parse('<div class="paginator"><span class="thispage" data-total-page="NaN"></span></div>')), /分页信息无效/);
});
await check('photo: recover a nonnumeric album ID from its canonical Douban URL', async () => {
    const {task, db} = await setup('photo', async url => url.includes('/rexxar/') ?
        json({total: 1, photo_albums: [{id: 'unavailable', privacy: 'public', url: 'https://www.douban.com/photos/album/10/?sortby=time'}]}) :
        html('<a class="photolst_photo" href="https://www.douban.com/photos/photo/12/"><img src="https://img.doubanio.com/m/a.jpg"></a>'));
    await task.run();
    assert.equal((await db.album.get(10)).id, 10);
    assert.equal((await db.photo.get(12)).album, 10);
    assert.equal((await db.version.get('photo')).version, 2);
    assert.equal(task.completion, 1);
});
await check('photo: recovers album ID from m.douban.com URL and douban:// URI', async () => {
    const fetchedUrls = [];
    const {task, db} = await setup('photo', async url => {
        fetchedUrls.push(url);
        if (url.includes('/rexxar/')) {
            return json({
                total: 2,
                photo_albums: [
                    {id: 'mobile-only', privacy: 'public', url: 'https://m.douban.com/photos/album/21/'},
                    {id: 'uri-only', privacy: 'public', url: 'https://example.com/special', uri: 'douban://douban.com/photo_album/22'},
                ],
            });
        }
        const id = url.includes('/21/') ? 210 : 220;
        return html(`<a class="photolst_photo" href="https://www.douban.com/photos/photo/${id}/"><img src="https://img.doubanio.com/m/${id}.jpg"></a>`);
    });
    await task.run();
    assert.equal((await db.album.get(21)).id, 21);
    assert.equal((await db.album.get(22)).id, 22);
    assert.equal((await db.photo.get(210)).album, 21);
    assert.equal((await db.photo.get(220)).album, 22);
    assert(fetchedUrls.some(u => u.startsWith('https://www.douban.com/photos/album/21/')));
    assert(fetchedUrls.some(u => u.startsWith('https://www.douban.com/photos/album/22/')));
    assert.equal(task.completion, 2);
    assert.equal(task.total, 2);
});
await check('photo: skips unresolvable special album with warning and publishes valid albums', async () => {
    const warnings = [];
    const {task, db} = await setup('photo', async url => url.includes('/rexxar/') ?
        json({
            total: 2,
            photo_albums: [
                {id: 'default', title: '广播相册', url: 'https://www.douban.com/people/1/photos'},
                {id: '10', title: '正常相册', privacy: 'public', url: 'https://www.douban.com/photos/album/10/'},
            ],
        }) :
        html('<a class="photolst_photo" href="https://www.douban.com/photos/photo/12/"><img src="https://img.doubanio.com/m/a.jpg"></a>'),
        storage([{table: 'photo', version: 1}]));
    task.logger = {debug() {}, warning: msg => warnings.push(msg), error() {}};
    await task.run();
    assert.equal((await db.album.get(10)).id, 10);
    assert.equal((await db.photo.get(12)).album, 10);
    assert.equal((await db.version.get('photo')).version, 2);
    assert.equal(task.completion, 1);
    assert.equal(task.total, 1);
    assert(warnings.some(m => m.includes('广播相册')));
    assert(warnings.some(m => m.includes('跳过 1 个')));
});
await check('photo: default-only system album succeeds with zero saved albums and publishes version', async () => {
    const warnings = [];
    const db = storage([{table: 'photo', version: 1}]);
    let requests = 0;
    const {task} = await setup('photo', async () => {
        requests++;
        return json({
            total: 1,
            photo_albums: [
                {id: 'default', title: '广播相册', url: 'https://www.douban.com/people/1/photos', photos_count: 0},
            ],
        });
    }, db);
    task.logger = {debug() {}, warning: msg => warnings.push(msg), error() {}};
    await task.run();
    assert.equal(requests, 1);
    assert.equal(db.album.rows.size, 0);
    assert.equal(db.photo.rows.size, 0);
    assert.equal((await db.version.get('photo')).version, 2);
    assert.equal(task.completion, 0);
    assert.equal(task.total, 0);
    assert(warnings.some(m => m.includes('广播相册')));
    assert(warnings.some(m => m.includes('跳过 1 个')));
});
await check('photo: known system album variants succeed with zero saved albums', async () => {
    for (const album of [
        {id: 'status', title: '广播相册', url: 'https://m.douban.com/mine/photos'},
        {id: 'broadcast', title: '默认相册'},
        {id: 'sys_default', title: '默认相册', is_default: true},
    ]) {
        const db = storage([{table: 'photo', version: 1}]);
        const {task} = await setup('photo', async () => json({total: 1, photo_albums: [album]}), db);
        await task.run();
        assert.equal(db.album.rows.size, 0);
        assert.equal((await db.version.get('photo')).version, 2);
        assert.equal(task.completion, 0);
        assert.equal(task.total, 0);
    }
});
for (const album of [
    {id: 'unknown', url: 'https://www.douban.com/photos/album/invalid/'},
    {id: 'default', url: 'https://www.douban.com/photos/album/invalid/'},
    {id: 'unknown', url: 'https://www.douban.com/photo_album/invalid/'},
    {id: 'default', url: 'https://example.com/people/1/photos'},
    {id: 'unknown', url: 'https://example.com/photos/album/10/'},
    {id: 'unknown'},
    {is_default: true, url: 'https://www.douban.com/people/1/photos'},
]) {
    await check('photo: unrecognized or malformed non-numeric album still fails and preserves version', async () => {
        const db = storage([{table: 'photo', version: 1}]);
        const old = {id: 10, version: 1, album: {title: 'saved'}};
        await db.album.put(old);
        const {task} = await setup('photo', async () => json({total: 1, photo_albums: [album]}), db);
        await assert.rejects(() => task.run(), /相册缺少有效 ID/);
        assert.deepEqual(await db.album.get(10), old);
        assert.equal((await db.version.get('photo')).version, 1);
    });
}
for (const url of ['https://example.com/photos/album/10/', 'https://www.douban.com/people/10/photos',
    'https://www.douban.com/photos/album/0/', 'https://www.douban.com/photos/album/9007199254740992/']) {
    await check('photo: an unresolvable ID fails without guessing or publishing a new version', async () => {
        const db = storage([{table: 'photo', version: 1}]);
        const old = {id: 10, version: 1, album: {title: 'saved'}};
        await db.album.put(old);
        let requests = 0;
        const {task} = await setup('photo', async () => {
            requests++;
            return json({total: 1, photo_albums: [{url}]});
        }, db);
        await assert.rejects(() => task.run(), /相册缺少有效 ID/);
        assert.equal(requests, 1);
        assert.deepEqual(await db.album.get(10), old);
        assert.equal((await db.version.get('photo')).version, 1);
    });
}
await check('photo: repeated album IDs cannot silently complete a snapshot', async () => {
    const db = storage([{table: 'photo', version: 1}]);
    const {task} = await setup('photo', async url => url.includes('/rexxar/') ?
        json({total: 2, photo_albums: [1, 2].map(() => ({id: '10', url: 'https://www.douban.com/photos/album/10/'}))}) :
        html('<div></div>'), db);
    await assert.rejects(() => task.run(), /重复 ID/);
    assert.equal((await db.version.get('photo')).version, 1);
});

await check('pagination: numbered and next links work without data-total-page', async () => {
    const helper = await load('tasks/_validation.js');
    const parser = await load('services/html_parser.js');
    const parse = parser.namespace.default;
    const count = html => helper.namespace.htmlPageCount(parse(html));
    assert.equal(count('<div class="paginator"><span class="thispage">1</span><a href="?start=20">2</a><a href="?start=80">5</a><span class="next"><a href="?start=20">后页</a></span></div>'), 5);
    assert.equal(count('<div class="paginator"><span class="thispage">1</span><span class="next"><a href="?start=20">后页</a></span></div>'), 2);
    assert.equal(count('<div class="paginator"><span class="prev"><a href="?start=60">前页</a></span><span class="thispage">5</span><span class="next">后页</span></div>'), 5);
    assert.throws(() => helper.namespace.htmlPageCount(parse('<div class="paginator"><span class="thispage">1</span></div>'), 2), /页码与请求不一致/);
    assert.throws(() => count('<div class="paginator"><a href="?start=20">后页</a></div>'), /分页信息无效/);
    assert.throws(() => count('<div class="paginator"><span class="thispage">9007199254740991</span><span class="next"><a href="?start=20">后页</a></span></div>'), /分页信息无效/);
});

function mailPage(contact, page) {
    return `<div class="doumail-list"><ul><li><div class="operations"><a class="post_link report" data-id="${contact}"></a></div><div class="title"><a class="url" href="https://www.douban.com/doumail/${contact}/">会话</a></div></li></ul></div>` +
        `<div class="paginator"><span class="thispage">${page}</span>` +
        (page === 1 ? '<a href="?start=20">2</a><span class="next"><a href="?start=20">后页</a></span>' : '<a href="?start=0">1</a><span class="next">后页</span>') + '</div>';
}
await check('doumail: scans both link-paginated pages and reports actual contacts, not page capacity', async () => {
    const offsets = [];
    const {task, db} = await setup('doumail', async (url, init) => {
        if (url.includes('/j/doumail/')) {
            const contact = Number(init.body.get('target_id'));
            return json({more: 0, html: `<div class="chat" data="${contact * 10}"><div class="content">Message</div></div>`});
        }
        const start = Number(new URL(url).searchParams.get('start'));
        offsets.push(start);
        return html(mailPage(start === 0 ? 11 : 12, start === 0 ? 1 : 2));
    });
    await task.run();
    assert.deepEqual(offsets, [0, 20]);
    assert.equal(db.doumail.rows.size, 2);
    assert.equal(db.doumailContact.rows.size, 2);
    assert.equal(task.completion, 2);
    assert.equal(task.total, 2);
});
await check('doumail: a repeated first page is a failure instead of duplicate progress', async () => {
    const {task} = await setup('doumail', async url => url.includes('/j/doumail/') ?
        json({more: 0, html: ''}) : html(mailPage(11, 1)));
    await assert.rejects(() => task.run(), /页码与请求不一致/);
    assert.equal(task.completion, 1);
});
await check('doumail: empty multi-page lists and duplicate contacts cannot report success', async () => {
    const empty = await setup('doumail', async () => html('<div class="doumail-list"></div><div class="paginator"><span class="thispage">1</span><a href="?start=20">2</a></div>'));
    await assert.rejects(() => empty.task.run(), /分页未返回会话/);
    let page = 0;
    const duplicate = await setup('doumail', async url => url.includes('/j/doumail/') ?
        json({more: 0, html: ''}) : html(mailPage(11, ++page)));
    await assert.rejects(() => duplicate.task.run(), /会话分页重复/);
    assert.equal(duplicate.task.completion, 1);
});
await check('photo: link pagination with missing photo rows cannot publish', async () => {
    const db = storage([{table: 'photo', version: 1}]);
    const {task} = await setup('photo', async url => url.includes('/rexxar/') ?
        json({total: 1, photo_albums: [{id: 10, url: 'https://www.douban.com/photos/album/10/'}]}) :
        html('<div class="paginator"><span class="thispage">1</span><a href="?m_start=18">2</a></div>'), db);
    await assert.rejects(() => task.run(), /分页未返回照片/);
    assert.equal((await db.version.get('photo')).version, 1);
});

await check('doulist: logged 55-total/empty-first-page response retries once then retains published data', async () => {
    const db = storage([{table: 'doulist', version: 1}]);
    const old = {id: 10, version: 1, doulist: {title: 'old list'}};
    await db.doulist.put(old);
    const calls = [];
    const {task} = await setup('doulist', async url => {
        calls.push(url);
        return json({total: 55, doulists: []});
    }, db);
    await assert.rejects(() => task.run(), /共有 55 个.*第 1 页连续两次为空/);
    assert.equal(calls.length, 2);
    assert.equal(calls[0], calls[1]);
    assert(calls.every(url => url.includes('/owned_doulists')));
    assert.deepEqual(await db.doulist.get(10), old);
    assert.equal((await db.version.get('doulist')).version, 1);
});
await check('doulist: a transient empty page recovers on the same page without skipping content', async () => {
    let ownedReads = 0;
    const {task, db} = await setup('doulist', async url => {
        if (url.includes('/owned_doulists')) {
            ownedReads++;
            assert.equal(new URL(url).searchParams.get('start'), '0');
            return json({total: 1, doulists: ownedReads === 1 ? [] : [{id: '10', title: 'recovered', url: 'https://www.douban.com/doulist/10/'}]});
        }
        if (url.includes('/following_doulists')) return json({total: 0, doulists: []});
        return html('<div></div>');
    });
    await task.run();
    assert.equal(ownedReads, 2);
    assert.equal((await db.doulist.get(10)).doulist.title, 'recovered');
    assert.equal(task.completion, 1);
    assert.equal((await db.version.get('doulist')).version, 2);
});
await check('doulist: a later empty page never advances past the missing content or publishes', async () => {
    const db = storage([{table: 'doulist', version: 1}]);
    const offsets = [];
    const {task} = await setup('doulist', async url => {
        if (!url.includes('/rexxar/')) return html('<div></div>');
        assert(url.includes('/owned_doulists'), 'must not continue into followed lists after a failed page');
        const start = Number(new URL(url).searchParams.get('start'));
        offsets.push(start);
        return json({total: 55, doulists: start === 0 ? Array.from({length: 50}, (_, i) =>
            ({id: i + 1, url: `https://www.douban.com/doulist/${i + 1}/`})) : []});
    }, db);
    await assert.rejects(() => task.run(), /第 2 页连续两次为空/);
    assert.deepEqual(offsets, [0, 50, 50]);
    assert.equal(task.completion, 50);
    assert.equal((await db.version.get('doulist')).version, 1);
});
for (const response of [json({total: 0, doulists: [{id: 10}]}), json({doulists: []}), json({total: 55, doulists: []}, 403)]) {
    await check('doulist: invalid totals and HTTP failures still fail immediately', async () => {
        const db = storage([{table: 'doulist', version: 1}]);
        let calls = 0;
        const {task} = await setup('doulist', async () => { calls++; return response; }, db);
        await assert.rejects(() => task.run(), /豆瓣服务器返回错误|有效总数/);
        assert.equal(calls, 1);
        assert.equal((await db.version.get('doulist')).version, 1);
    });
}
await check('doulist: authoritative owned and followed totals are added without profile counts', async () => {
    const {task} = await setup('doulist', async url => {
        if (url.includes('/rexxar/')) {
            const ids = url.includes('/owned_doulists') ? [10, 11] : [20, 21, 22];
            return json({total: ids.length, doulists: ids.map(id => ({id, url: `https://www.douban.com/doulist/${id}/`}))});
        }
        return html('<div></div>');
    });
    await task.run();
    assert.equal(task.total, 5);
    assert.equal(task.completion, 5);
});
await check('doulist: a confirmed empty account finishes at zero rather than the initial placeholder', async () => {
    const {task} = await setup('doulist', async () => json({total: 0, doulists: []}));
    await task.run();
    assert.equal(task.total, 0);
    assert.equal(task.completion, 0);
});
await check('following/note/review advance by server-capped count without skipping or inflating progress', async () => {
    const starts = [];
    const following = await setup('following', async url => {
        const start = Number(new URL(url).searchParams.get('start'));
        starts.push(start);
        const all = Array.from({length: 10}, (_, i) => ({id: i + 1}));
        return json({start, count: 7, total: 10, users: all.slice(start, start + 7)});
    });
    await following.task.run();
    assert.deepEqual(starts, [0, 7]);
    assert.equal(following.db.following.rows.size, 10);
    assert.equal(following.task.completion, 10);

    const noteStarts = [];
    const note = await setup('note', async url => {
        if (!url.includes('/rexxar/')) return html('<div id="link-report"><div class="note">Body</div></div>');
        const start = Number(new URL(url).searchParams.get('start'));
        noteStarts.push(start);
        const all = Array.from({length: 10}, (_, i) => ({id: i + 1, url: `https://www.douban.com/note/${i + 1}/`}));
        return json({start, count: 7, total: 10, notes: all.slice(start, start + 7)});
    });
    await note.task.run();
    assert.deepEqual(noteStarts, [0, 7]);
    assert.equal(note.db.note.rows.size, 10);

    const reviewStarts = [];
    const review = await setup('review', async url => {
        if (!url.includes('/rexxar/')) return html('<div class="review-content">Review body</div>');
        const parsed = new URL(url);
        if (parsed.searchParams.get('type') !== 'book') return json({start: 0, count: 50, total: 0, reviews: []});
        const start = Number(parsed.searchParams.get('start'));
        reviewStarts.push(start);
        const all = Array.from({length: 10}, (_, i) => ({id: i + 1, url: `https://book.douban.com/review/${i + 1}/`}));
        return json({start, count: 7, total: 10, reviews: all.slice(start, start + 7)});
    });
    await review.task.run();
    assert.deepEqual(reviewStarts, [0, 7]);
    assert.equal(review.db.review.rows.size, 10);

    const reviewChanged = await setup('review', async url => {
        const parsed = new URL(url);
        if (parsed.searchParams.get('type') !== 'book') return json({start: 0, count: 50, total: 0, reviews: []});
        const start = Number(parsed.searchParams.get('start'));
        return start === 0 ?
            json({start: 0, count: 50, total: 51, reviews: Array.from({length: 50}, (_, i) => ({id: i + 1, url: `https://book.douban.com/review/${i + 1}/`}))}) :
            json({start: 50, count: 50, total: 52, reviews: [{id: 51, url: 'https://book.douban.com/review/51/'}]});
    });
    reviewChanged.task.fetchReview = async () => 'body';
    await assert.rejects(() => reviewChanged.task.run(), /评论总数发生变化/);
});
await check('board/annotation reject login challenge forms and sec.douban.com redirect URLs', async () => {
    const parser = await load('services/html_parser.js');
    const parse = parser.namespace.default;
    const board = await setup('board', async () => html('<form name="login"><input name="form_email"></form>'),
        storage([{table: 'board', version: 1, lastId: 5}]));
    board.task.parseHTML = parse;
    await assert.rejects(() => board.task.run(), /登录或安全验证/);
    assert.equal((await board.db.version.get('board')).lastId, 5);

    const annotation = await setup('annotation', async url => url.includes('/rexxar/') ?
        json({total: 0, collections: []}) : {status: 200, url: 'https://sec.douban.com/a', text: async () => '<html><body>Verify</body></html>'},
        storage([{table: 'annotation', version: 1}]));
    annotation.task.parseHTML = parse;
    await assert.rejects(() => annotation.task.run(), /登录或安全验证/);
    assert.equal((await annotation.db.version.get('annotation')).version, 1);

    const doulistMissingPag = await setup('doulist', async url => {
        if (url.includes('/owned_doulists')) return json({total: 1, doulists: [{id: 10, url: 'https://www.douban.com/doulist/10/'}]});
        if (url.includes('/following_doulists')) return json({total: 0, doulists: []});
        return url.includes('start=0') ?
            html('<div class="paginator"><span class="thispage" data-total-page="2">1</span></div>') :
            html('<div>truncated page 2</div>');
    }, storage([{table: 'doulist', version: 1}]));
    doulistMissingPag.task.parseHTML = parse;
    await assert.rejects(() => doulistMissingPag.task.run(), /分页信息缺失/);
    assert.equal((await doulistMissingPag.db.version.get('doulist')).version, 1);

    const doulistMissingBd = await setup('doulist', async url => {
        if (url.includes('/owned_doulists')) return json({total: 1, doulists: [{id: 10, url: 'https://www.douban.com/doulist/10/'}]});
        if (url.includes('/following_doulists')) return json({total: 0, doulists: []});
        return html('<div class="doulist-item" id="item101"><a class="lnk-doulist-add" data-id="101"></a></div>');
    }, storage([{table: 'doulist', version: 1}]));
    doulistMissingBd.task.parseHTML = parse;
    await assert.rejects(() => doulistMissingBd.task.run(), /部分豆列缺少有效 ID/);
});
await check('validation rejects /misc/sorry redirects and 禁止访问 captcha pages as rate-limited challenges', async () => {
    const parser = await load('services/html_parser.js');
    const parse = parser.namespace.default;
    const {assertNotChallengePage} = await load('tasks/_validation.js').then(m => m.namespace);
    assert.throws(
        () => assertNotChallengePage(parse('<html><body>ok</body></html>'), '影视标记公开页面',
            'https://www.douban.com/misc/sorry?original-url=https%3A%2F%2Fmovie.douban.com%2F'),
        err => err.httpStatus === 429 && /访问限制/.test(err.message) && /登录或安全验证/.test(err.message)
    );
    assert.throws(
        () => assertNotChallengePage(parse('<html><head><title>禁止访问</title></head><body><form action="/misc/sorry"><input name="captcha-id"></form></body></html>'), '图书标记公开页面'),
        err => err.httpStatus === 429 && /访问限制/.test(err.message)
    );
});
await check('note: supplements newer /topic/ diaries from web notes page alongside legacy API notes', async () => {
    const parser = await load('services/html_parser.js');
    const parse = parser.namespace.default;
    const requestedUrls = [];
    const notesWebPage1 = `
      <div class="note-list">
        <div class="note-container">
          <div class="note-header"><h3 class="note-title"><a href="https://www.douban.com/topic/504267734/?_spm_id=MTcxNDg0NQ">今天的诗</a></h3><span class="pub-date">2026-11-01 13:04:15</span></div>
          <div class="note">渡易水</div>
        </div>
        <div class="note-container">
          <div class="note-header"><h3 class="note-title"><a href="https://www.douban.com/note/859157660/">旧日记</a></h3><span class="pub-date">2024-02-06 21:21:34</span></div>
        </div>
      </div>
      <div class="paginator"><span class="next"><a href="?start=10&type=note">后页</a></span></div>
    `;
    const notesWebPage2 = `
      <div class="note-list">
        <div class="note-container">
          <div class="note-header"><h3 class="note-title"><a href="https://www.douban.com/note/859157660/">旧日记</a></h3></div>
        </div>
      </div>
      <div class="paginator"><span class="next"><a href="?start=20&type=note">后页</a></span></div>
    `;
    const {task, db} = await setup('note', async url => {
        requestedUrls.push(url);
        if (url.includes('/rexxar/api/v2/user/1714845/notes')) {
            return json({total: 1, notes: [{id: '859157660', url: 'https://www.douban.com/note/859157660/', title: '旧日记', create_time: '2024-02-06 21:21:34', update_time: '2024-02-06 21:21:34'}]});
        }
        if (url.includes('/note/859157660/')) {
            return html('<div id="link-report"><div class="note">Legacy note body</div></div>');
        }
        if (url.includes('/people/1714845/notes?start=10')) return html(notesWebPage2);
        if (url.includes('/people/1714845/notes')) return html(notesWebPage1);
        if (url.includes('/rexxar/api/v2/group/topic/504267734')) {
            return json({id: '504267734', type: 'topic', subtype: 'note', title: '今天的诗', url: 'https://www.douban.com/topic/504267734/', create_time: '2026-11-01 13:04:15', update_time: '2026-11-01 13:04:15', content: '<div id="content"><p>渡易水全文</p></div>', abstract: '渡易水', comments_count: 0, read_count: 5});
        }
        return html('', 404);
    }, storage(), {id: 1714845, uid: '1714845', notes_count: 2});
    task.parseHTML = parse;
    await task.run();
    assert.equal(db.note.rows.size, 2);
    assert.equal((await db.note.get(859157660)).note.fulltext, 'Legacy note body');
    assert.equal((await db.note.get(504267734)).note.fulltext, '<div id="content"><p>渡易水全文</p></div>');
    assert.equal(task.completion, 2);
    assert.equal(task.total, 2);
    assert(!requestedUrls.some(u => u.includes('start=20')), 'pagination must stop once a page has no new notes');
});
await check('annotation: web fallback backs up both newer /topic/ and legacy /annotation/ reading notes', async () => {
    const parser = await load('services/html_parser.js');
    const parse = parser.namespace.default;
    const annListHtml = `
      <div class="annotations-item">
        <div class="book-cover"><img src="https://img.example/book.jpg" /></div>
        <div class="annotations-context">
          <h3><a href="https://book.douban.com/people/1714845/annotation/34996404/" title="苏东坡新传">苏东坡新传 (2)</a></h3>
          <ul class="rnotes">
            <li class="item">
              <h5><a href="https://www.douban.com/topic/508745581/?_spm_id=MTcxNDg0NQ">而书独存</a></h5>
              <div class="reading-note"><div class="abstract">后五百岁</div>(<a href="https://www.douban.com/topic/508745581/#comments">1回应</a>)</div>
            </li>
            <li class="item more">
              <h5><a href="https://book.douban.com/annotation/148937726/">多少念念不忘</a></h5>
              <div class="reading-note"><div class="abstract">旧笔记摘要</div></div>
            </li>
          </ul>
        </div>
      </div>
    `;
    const {task, db} = await setup('annotation', async url => {
        if (url.includes('/rexxar/api/v2/user/1714845/annotations')) return json({total: 0, collections: []});
        if (url.includes('book.douban.com/people/1714845/annotation/')) return html(annListHtml);
        if (url.includes('/rexxar/api/v2/group/topic/508745581')) {
            return json({
                id: '508745581', type: 'topic', subtype: 'annotation', title: '而书独存',
                create_time: '2026-12-15 05:16:05', update_time: '2026-12-15 19:56:31',
                content: '<div id="content"><figure>摘抄<figcaption>引自 第九章书斋内外</figcaption></figure><p>感想</p></div>',
                abstract: '后五百岁', comments_count: 1, read_count: 0,
                subject: {id: '34996404', title: '苏东坡新传', url: 'https://book.douban.com/subject/34996404/', rating: {value: 9.4, count: 9291}, pic: {normal: 'https://img.example/book.jpg'}},
            });
        }
        if (url.includes('book.douban.com/annotation/148937726/')) {
            return html('<div id="link-report">Legacy annotation body</div><div class="annotation-info"><span class="pubtime">2026-04-20 10:00:00</span></div>');
        }
        return html('', 404);
    }, storage(), {id: 1714845, uid: '1714845'});
    task.parseHTML = parse;
    await task.run();
    assert.equal(db.annotation.rows.size, 2);
    const topicAnn = await db.annotation.get(508745581);
    assert.equal(topicAnn.annotation.chapter, '第九章书斋内外');
    assert.equal(topicAnn.annotation.subject.rating.value, 9.4);
    assert.equal(topicAnn.subject, 34996404);
    const legacyAnn = await db.annotation.get(148937726);
    assert.equal(legacyAnn.annotation.fulltext, 'Legacy annotation body');
    assert.equal(task.completion, 2);
});
await check('status: web fallback parses reading-note activity, card title, excerpt, and permalink', async () => {
    const parser = await load('services/html_parser.js');
    const parse = parser.namespace.default;
    const webPage = `
      <div class="stream-items">
        <div class="status-item" data-sid="508745581">
          <div class="mod">
            <div class="hd">
              <div class="usr-pic"><img src="https://img.example/u.jpg" alt="虎子" /></div>
              <div class="text"><a href="https://www.douban.com/people/1714845/">虎子</a> 写了《<a href="https://book.douban.com/subject/34996404/">苏东坡新传</a>》的读书笔记</div>
            </div>
            <div class="bd">
              <div class="block-note">
                <div class="title"><a href="https://www.douban.com/topic/508745581/?_spm_id=MTcxNDg0NQ">而书独存</a></div>
                <blockquote><p>后五百岁浴室丘墟... <a href="https://www.douban.com/topic/508745581/">（全文）</a></p></blockquote>
              </div>
            </div>
            <div class="actions"><span class="created_at" title="2026-12-15 05:16:05"><a href="https://www.douban.com/topic/508745581/">12月15日</a></span></div>
          </div>
        </div>
      </div>
    `;
    const {task, db} = await setup('status', async url => url.includes('/rexxar/') ? json({items: []}) : html(webPage),
        storage(), {id: 1714845, uid: '1714845', statuses_count: 1});
    task.parseHTML = parse;
    await task.run();
    const saved = (await db.status.get(508745581)).status;
    assert.equal(saved.activity, '写了《苏东坡新传》的读书笔记');
    assert.equal(saved.card.title, '而书独存');
    assert(saved.card.url.includes('/topic/508745581/'));
    assert.equal(saved.card.subtitle, '后五百岁浴室丘墟...');
    assert.equal(saved.create_time, '2026-12-15 05:16:05');
});
await check('note: transient empty page recovers on same offset and records note.api diagnostics', async () => {
    diagnosticEvents.length = 0;
    const apiStarts = [];
    const {task, db} = await setup('note', async url => {
        if (url.includes('/rexxar/')) {
            const start = Number(new URL(url).searchParams.get('start'));
            apiStarts.push(start);
            return json({
                total: 1,
                notes: apiStarts.length === 1 ? [] : [{id: '10', url: 'https://www.douban.com/note/10/', update_time: 'new'}],
            });
        }
        return html('<div id="link-report"><div class="note">Recovered note</div></div>');
    });
    task.diagnosticRunId = 'note-empty-recover';
    await task.run();
    assert.deepEqual(apiStarts, [0, 0]);
    assert.equal((await db.note.get(10)).note.fulltext, 'Recovered note');
    assert.equal(task.completion, 1);
    assert.equal((await db.version.get('note')).version, 2);
    const noteEvents = diagnosticEvents.filter(e => e.event === 'note.api');
    assert.equal(noteEvents.length, 2);
    assert.equal(noteEvents[0].runId, 'note-empty-recover');
    assert.deepEqual(noteEvents[0].details, {
        task: 'Note', status: 200, pages: 1, attempt: 1, apiTotal: 1, count: 0, reason: 'empty_response', isOther: false,
    });
    assert.deepEqual(noteEvents[1].details, {
        task: 'Note', status: 200, pages: 1, attempt: 2, apiTotal: 1, count: 1, isOther: false,
    });
});
await check('note: transient non-auth json.code recovers on same offset and records note.api diagnostics', async () => {
    diagnosticEvents.length = 0;
    const apiStarts = [];
    const {task, db} = await setup('note', async url => {
        if (url.includes('/rexxar/')) {
            const start = Number(new URL(url).searchParams.get('start'));
            apiStarts.push(start);
            return apiStarts.length === 1 ?
                json({code: 112, msg: 'rate_limit_exceeded'}) :
                json({total: 1, notes: [{id: '20', url: 'https://www.douban.com/note/20/', update_time: 'new'}]});
        }
        return html('<div id="link-report"><div class="note">Recovered after code</div></div>');
    });
    task.diagnosticRunId = 'note-code-recover';
    await task.run();
    assert.deepEqual(apiStarts, [0, 0]);
    assert.equal((await db.note.get(20)).note.fulltext, 'Recovered after code');
    assert.equal((await db.version.get('note')).version, 2);
    const noteEvents = diagnosticEvents.filter(e => e.event === 'note.api');
    assert.equal(noteEvents.length, 2);
    assert.deepEqual(noteEvents[0].details, {
        task: 'Note', status: 200, pages: 1, attempt: 1, reason: 'invalid_response', isOther: false,
    });
    assert.deepEqual(noteEvents[1].details, {
        task: 'Note', status: 200, pages: 1, attempt: 2, apiTotal: 1, count: 1, isOther: false,
    });
});
await check('note: repeated empty page fails after one retry and preserves old published version', async () => {
    diagnosticEvents.length = 0;
    const db = storage([{table: 'note', version: 1}]);
    const old = {id: 10, version: 1, note: {fulltext: 'Old note', update_time: 'old'}};
    await db.note.put(old);
    const apiStarts = [];
    const {task} = await setup('note', async url => {
        const start = Number(new URL(url).searchParams.get('start'));
        apiStarts.push(start);
        return json({total: 52, notes: []});
    }, db);
    task.diagnosticRunId = 'note-empty-fail';
    await assert.rejects(() => task.run(), /分页内容缺失/);
    assert.deepEqual(apiStarts, [0, 0]);
    assert.deepEqual(await db.note.get(10), old);
    assert.equal((await db.version.get('note')).version, 1);
    const noteEvents = diagnosticEvents.filter(e => e.event === 'note.api');
    assert.equal(noteEvents.length, 2);
    assert.equal(noteEvents[0].details.attempt, 1);
    assert.equal(noteEvents[0].details.reason, 'empty_response');
    assert.equal(noteEvents[1].details.attempt, 2);
    assert.equal(noteEvents[1].details.reason, 'empty_response');
});
for (const code of [401, 403]) {
    await check(`note: auth error code ${code} fails immediately on attempt 1 without retry`, async () => {
        diagnosticEvents.length = 0;
        const db = storage([{table: 'note', version: 1}]);
        let requests = 0;
        const {task} = await setup('note', async () => {
            requests++;
            return json({code});
        }, db);
        task.diagnosticRunId = `note-auth-${code}`;
        await assert.rejects(() => task.run(), /接口响应格式错误/);
        assert.equal(requests, 1);
        assert.equal((await db.version.get('note')).version, 1);
        const noteEvents = diagnosticEvents.filter(e => e.event === 'note.api');
        assert.equal(noteEvents.length, 1);
        assert.equal(noteEvents[0].details.attempt, 1);
        assert.equal(noteEvents[0].details.reason, 'invalid_response');
    });
}
await check('note: confirmed empty account succeeds on attempt 1 without retry', async () => {
    diagnosticEvents.length = 0;
    let apiRequests = 0;
    const {task, db} = await setup('note', async url => {
        if (url.includes('/rexxar/')) {
            apiRequests++;
            return json({total: 0, notes: []});
        }
        return html('<div class="note-list"></div>');
    });
    task.diagnosticRunId = 'note-empty-account';
    await task.run();
    assert.equal(apiRequests, 1);
    assert.equal(task.total, 0);
    assert.equal(task.completion, 0);
    assert.equal((await db.version.get('note')).version, 2);
    const noteEvents = diagnosticEvents.filter(e => e.event === 'note.api');
    assert.equal(noteEvents.length, 1);
    assert.deepEqual(noteEvents[0].details, {
        task: 'Note', status: 200, pages: 1, attempt: 1, apiTotal: 0, count: 0, isOther: false,
    });
});
await check('diagnostics: note.api event is registered and persists only allowed keys', async () => {
    const store = {};
    const diagContext = vm.createContext({
        console,
        crypto,
        chrome: {
            storage: {
                local: {
                    async get(key) { return {[key]: store[key]}; },
                    async set(obj) { Object.assign(store, obj); },
                },
            },
            runtime: {
                getManifest() { return {version: '0.0.0-test'}; },
            },
        },
    });
    const diagPath = resolve(root, 'services/diagnostics.js');
    const diagModule = new vm.SourceTextModule(readFileSync(diagPath, 'utf8'), {context: diagContext, identifier: diagPath});
    await diagModule.link(() => { throw new Error('unexpected import'); });
    await diagModule.evaluate();
    const {recordDiagnostic, getDiagnosticReport} = diagModule.namespace;
    await recordDiagnostic('note-diag-run', 'note.api', {
        task: 'Note',
        status: 200,
        pages: 2,
        attempt: 1,
        apiTotal: 52,
        count: 0,
        reason: 'empty_response',
        isOther: false,
        url: 'https://m.douban.com/rexxar/api/v2/user/123/notes?ck=secret',
        cookie: 'dbcl2=secret',
        body: 'private note body',
    });
    const report = await getDiagnosticReport();
    assert.equal(report.entries.length, 1);
    const entry = report.entries[0];
    assert.equal(entry.event, 'note.api');
    assert.equal(entry.task, 'Note');
    assert.equal(entry.status, 200);
    assert.equal(entry.pages, 2);
    assert.equal(entry.attempt, 1);
    assert.equal(entry.apiTotal, 52);
    assert.equal(entry.count, 0);
    assert.equal(entry.reason, 'empty_response');
    assert.equal(entry.isOther, false);
    assert.equal(entry.url, undefined);
    assert.equal(entry.cookie, undefined);
    assert.equal(entry.body, undefined);
});

await check('security: Photo never fetches plaintext album URL or unanchored cross-origin photoHref', async () => {
    const parser = await load('services/html_parser.js');
    const parse = parser.namespace.default;
    const fetched = [];
    const {task, db} = await setup('photo', async url => {
        fetched.push(url);
        if (url.includes('/rexxar/')) {
            return json({
                total: 1,
                photo_albums: [{
                    id: '101',
                    title: 'Private Album',
                    privacy: 'private',
                    photos_count: 1,
                    url: 'http://www.douban.com/photos/album/101/',
                }],
            });
        }
        if (url.startsWith('https://www.douban.com/photos/album/101/')) {
            return html(`
                <a class="photolst_photo" href="https://example.invalid/?https://www.douban.com/photos/photo/202/" title="evil"><img src="https://img1.doubanio.com/m/1.jpg"></a>
                <a class="photolst_photo" href="https://www.douban.com/photos/photo/203/" title="good"><img src="https://img1.doubanio.com/m/2.jpg"></a>
            `);
        }
        if (url === 'https://www.douban.com/photos/photo/203/') {
            return html('<div class="mainphoto"><img src="https://img1.doubanio.com/l/2.jpg"></div>');
        }
        throw new Error(`unexpected fetch: ${url}`);
    });
    task.parseHTML = parse;
    await task.run();
    assert(!fetched.some(u => u.startsWith('http://')), 'plaintext album URL must never reach fetch');
    assert(!fetched.some(u => u.includes('example.invalid')), 'unanchored cross-origin photoHref must never reach fetch');
    assert(fetched.some(u => u.startsWith('https://www.douban.com/photos/album/101/')));
    assert(fetched.includes('https://www.douban.com/photos/photo/203/'));
    assert.equal(await db.photo.get(202), undefined);
    assert.equal((await db.photo.get(203)).photo.raw, 'https://img1.doubanio.com/l/2.jpg');

    const directCalls = [];
    const direct = await setup('photo', async url => {
        directCalls.push(url);
        return html('<div class="mainphoto"><img src="https://img1.doubanio.com/l/202.jpg"></div>');
    });
    const upgradedPhoto = await direct.task.fetchPhotoDetail('http://www.douban.com/photos/photo/202/');
    assert.equal(upgradedPhoto, 'https://img1.doubanio.com/l/202.jpg');
    assert.deepEqual(directCalls, ['https://www.douban.com/photos/photo/202/']);
    await assert.rejects(() => direct.task.fetchPhotoDetail('https://example.invalid/photos/photo/202/'), err => err.name === 'TaskError');
    await assert.rejects(() => direct.task.fetchPhotoDetail('http://example.invalid/photos/photo/202/'), err => err.name === 'TaskError');
    assert.equal(directCalls.length, 1);
});

await check('security: Note rejects cross-origin note.url, upgrades legacy Douban http://, skips untrusted scraped href, and rejects cross-origin pagination', async () => {
    const parser = await load('services/html_parser.js');
    const parse = parser.namespace.default;
    const directCalls = [];
    const direct = await setup('note', async url => {
        directCalls.push(url);
        return html('<div id="link-report"><div class="note">Upgraded note</div></div>');
    });
    await assert.rejects(() => direct.task.fetchNote('https://example.invalid/note/304/'), err => err.name === 'TaskError');
    await assert.rejects(() => direct.task.fetchNote('http://example.invalid/note/304/'), err => err.name === 'TaskError');
    assert.equal(directCalls.length, 0);
    const upgradedNote = await direct.task.fetchNote('http://www.douban.com/note/304/');
    assert.equal(upgradedNote, 'Upgraded note');
    assert.deepEqual(directCalls, ['https://www.douban.com/note/304/']);

    const webCalls = [];
    const web = await setup('note', async url => {
        webCalls.push(url);
        if (url === 'https://www.douban.com/people/alice/notes') {
            return html(`
                <div class="note-list">
                    <div class="note-container"><div class="note-title"><a href="https://example.invalid/note/304/">Evil</a></div></div>
                    <div class="note-container"><div class="note-title"><a href="http://www.douban.com/note/305/">Legacy Good</a></div></div>
                </div>
                <div class="paginator"><span class="next"><a href="http://www.douban.com/people/alice/notes?start=10">后页</a></span></div>
            `);
        }
        if (url === 'https://www.douban.com/note/305/') {
            return html('<div id="link-report"><div class="note">Safe body</div></div>');
        }
        if (url === 'https://www.douban.com/people/alice/notes?start=10') {
            return html(`
                <div class="note-list">
                    <div class="note-container"><div class="note-title"><a href="https://www.douban.com/note/306/">Page 2</a></div></div>
                </div>
                <div class="paginator"><span class="next"><a href="https://example.invalid/notes-page-3">后页</a></span></div>
            `);
        }
        if (url === 'https://www.douban.com/note/306/') {
            return html('<div id="link-report"><div class="note">Page 2 body</div></div>');
        }
        throw new Error(`unexpected fetch: ${url}`);
    }, storage(), {id: 1, uid: 'alice'});
    web.task.parseHTML = parse;
    await assert.rejects(() => web.task.crawlWebNotes(2, new Set(), {fullCrawl: true}), err => err.name === 'TaskError');
    assert(!webCalls.some(u => u.includes('example.invalid')), 'cross-origin note href or pagination must never reach fetch');
    assert(!webCalls.some(u => u.startsWith('http://')), 'legacy Douban http:// links must be upgraded to https:// before fetch');
    assert(webCalls.includes('https://www.douban.com/note/305/'));
    assert(webCalls.includes('https://www.douban.com/people/alice/notes?start=10'));
});

await check('security: Annotation rejects cross-origin item URLs/pagination and safely upgrades legacy Douban http:// URLs', async () => {
    const parser = await load('services/html_parser.js');
    const parse = parser.namespace.default;
    const directCalls = [];
    const direct = await setup('annotation', async url => {
        directCalls.push(url);
        return html('<div id="link-report">Upgraded annotation</div>');
    });
    await assert.rejects(() => direct.task.fetchAnnotation('https://example.invalid/annotation/404/'), err => err.name === 'TaskError');
    await assert.rejects(() => direct.task.fetchWebAnnotation('http://example.invalid/annotation/404/'), err => err.name === 'TaskError');
    assert.equal(directCalls.length, 0);
    const upgradedAnn = await direct.task.fetchWebAnnotation('http://book.douban.com/annotation/404/');
    assert.equal(upgradedAnn.fulltext, 'Upgraded annotation');
    assert.deepEqual(directCalls, ['https://book.douban.com/annotation/404/']);

    const crawlCalls = [];
    const crawl = await setup('annotation', async url => {
        crawlCalls.push(url);
        return html(`
            <div class="annotations-item">
                <div class="annotations-context"><h3><a href="https://book.douban.com/subject/1/annotation/1/">Book</a></h3></div>
                <ul class="rnotes">
                    <li class="item"><h5><a href="https://example.invalid/annotation/404/">Evil</a></h5></li>
                </ul>
            </div>
            <div class="paginator"><span class="next"><a href="https://example.invalid/ann-page-2">后页</a></span></div>
        `);
    }, storage(), {id: 1, uid: 'alice'});
    crawl.task.parseHTML = parse;
    crawl.task.checkpoint = {kind: 'annotation-web', nextURL: 'https://book.douban.com/people/alice/annotation/', visited: [], saved: 0, pages: 0};
    await assert.rejects(() => crawl.task.crawlWebpage(2), err => err.name === 'TaskError');
    assert(!crawlCalls.some(u => u.includes('example.invalid')));

    const suppCalls = [];
    const supp = await setup('annotation', async url => {
        suppCalls.push(url);
        if (url === 'https://book.douban.com/people/alice/annotation/') {
            return html(`
                <div class="annotations-item">
                    <div class="annotations-context"><h3><a href="https://book.douban.com/subject/1/annotation/1/">Book</a></h3></div>
                    <ul class="rnotes">
                        <li class="item"><h5><a href="https://example.invalid/topic/405/">Evil Topic</a></h5></li>
                        <li class="item"><h5><a href="http://www.douban.com/topic/406/">Good Topic</a></h5></li>
                    </ul>
                </div>
                <div class="paginator"><span class="next"><a href="https://example.invalid/supp-page-2">后页</a></span></div>
            `);
        }
        if (url.includes('/group/topic/406')) {
            return json({id: '406', title: 'Good Topic', content: '<p>Topic body</p>'});
        }
        throw new Error(`unexpected fetch: ${url}`);
    }, storage(), {id: 1, uid: 'alice'});
    supp.task.parseHTML = parse;
    await assert.rejects(() => supp.task.supplementWebTopicAnnotations(2, new Set()), err => err.name === 'TaskError');
    assert(!suppCalls.some(u => u.includes('example.invalid')));
    assert(!suppCalls.some(u => u.startsWith('http://')));
});

await check('security: Doulist and Review reject cross-origin URLs and safely upgrade legacy Douban http:// URLs', async () => {
    const parser = await load('services/html_parser.js');
    const parse = parser.namespace.default;
    const doulistCalls = [];
    const dl = await setup('doulist', async url => {
        doulistCalls.push(url);
        if (url.includes('/owned_doulists')) {
            return json({total: 1, doulists: [{id: '505', title: 'Evil', url: 'https://example.invalid/doulist/505/'}]});
        }
        throw new Error(`unexpected fetch: ${url}`);
    });
    await assert.rejects(() => dl.task.run(), err => err.name === 'TaskError');
    assert(!doulistCalls.some(u => u.includes('example.invalid')));

    const legacyDlCalls = [];
    const legacyDl = await setup('doulist', async url => {
        legacyDlCalls.push(url);
        if (url.includes('/owned_doulists')) {
            return json({total: 1, doulists: [{id: '506', title: 'Legacy', url: 'http://www.douban.com/doulist/506/'}]});
        }
        if (url.includes('/following_doulists')) {
            return json({total: 0, doulists: []});
        }
        if (url === 'https://www.douban.com/doulist/506/?start=0') {
            return html('<div class="doulist-list"></div>');
        }
        throw new Error(`unexpected fetch: ${url}`);
    });
    legacyDl.task.parseHTML = parse;
    await legacyDl.task.run();
    assert(!legacyDlCalls.some(u => u.startsWith('http://')));
    assert(legacyDlCalls.includes('https://www.douban.com/doulist/506/?start=0'));

    const reviewCalls = [];
    const rev = await setup('review', async url => {
        reviewCalls.push(url);
        if (url.includes('/rexxar/')) {
            return json({total: 1, reviews: [{id: '606', title: 'Evil', url: 'https://example.invalid/review/606/'}]});
        }
        throw new Error(`unexpected fetch: ${url}`);
    });
    await assert.rejects(() => rev.task.run(), err => err.name === 'TaskError');
    assert(!reviewCalls.some(u => u.includes('example.invalid')));

    const legacyRevCalls = [];
    const legacyRev = await setup('review', async url => {
        legacyRevCalls.push(url);
        return html('<div class="review-content">Legacy review</div>');
    });
    const revText = await legacyRev.task.fetchReview('http://movie.douban.com/review/607/');
    assert.equal(revText, 'Legacy review');
    assert.deepEqual(legacyRevCalls, ['https://movie.douban.com/review/607/']);
});

await check('security: detail and JSON fetchers reject login/challenge redirects via assertNotChallengePage', async () => {
    const parser = await load('services/html_parser.js');
    const parse = parser.namespace.default;
    const challengeResponses = [
        {url: 'https://accounts.douban.com/passport/login', status: 401},
        {url: 'https://sec.douban.com/a', status: 429},
    ];
    for (const {url: challengeUrl, status: expectedStatus} of challengeResponses) {
        const fakeHtml = async () => ({
            status: 200,
            url: challengeUrl,
            text: async () => '<div class="article"><div id="link-report"><div class="note">trap</div></div><div class="mainphoto"><img src="https://img1.doubanio.com/x.jpg"></div></div>',
        });
        const rev = await setup('review', fakeHtml);
        rev.task.parseHTML = parse;
        await assert.rejects(() => rev.task.fetchReview('https://movie.douban.com/review/1/'),
            err => err.name === 'TaskError' && err.httpStatus === expectedStatus);

        const note = await setup('note', fakeHtml);
        note.task.parseHTML = parse;
        await assert.rejects(() => note.task.fetchNote('https://www.douban.com/note/1/'),
            err => err.name === 'TaskError' && err.httpStatus === expectedStatus);

        const ann = await setup('annotation', fakeHtml);
        ann.task.parseHTML = parse;
        await assert.rejects(() => ann.task.fetchAnnotation('https://book.douban.com/annotation/1/'),
            err => err.name === 'TaskError' && err.httpStatus === expectedStatus);
        await assert.rejects(() => ann.task.fetchWebAnnotation('https://book.douban.com/annotation/1/'),
            err => err.name === 'TaskError' && err.httpStatus === expectedStatus);

        const photo = await setup('photo', fakeHtml);
        photo.task.parseHTML = parse;
        await assert.rejects(() => photo.task.fetchPhotoDetail('https://www.douban.com/photos/photo/1/'),
            err => err.name === 'TaskError' && err.httpStatus === expectedStatus);

        const statusTask = await setup('status', async () => ({
            status: 200,
            url: challengeUrl,
            json: async () => ({id: '99', text: 'fake'}),
        }));
        await assert.rejects(() => statusTask.task.fetchStatusFulltext('99'),
            err => err.name === 'TaskError' && err.httpStatus === expectedStatus);
    }
});

await check('security: Interest rejects cross-origin pagination in podcast web crawlers before fetch', async () => {
    const parser = await load('services/html_parser.js');
    const parse = parser.namespace.default;
    const doneCalls = [];
    const doneTask = await setup('interest', async url => {
        doneCalls.push(url);
        return html(`
            <div class="podcast-list"></div>
            <div class="paginator"><span class="next"><a href="https://example.invalid/podcasts-done-2">后页</a></span></div>
        `);
    }, storage(), {id: 1, uid: 'alice'});
    doneTask.task.parseHTML = parse;
    await assert.rejects(() => doneTask.task.crawlPodcastDoneWeb(1, async () => {}), err => err.name === 'TaskError');
    assert(!doneCalls.some(u => u.includes('example.invalid')));

    const subCalls = [];
    const subTask = await setup('interest', async url => {
        subCalls.push(url);
        return html(`
            <div class="podcast-list"></div>
            <div class="paginator"><span class="next"><a href="https://example.invalid/podcasts-sub-2">后页</a></span></div>
        `);
    }, storage(), {id: 1, uid: 'alice'});
    subTask.task.parseHTML = parse;
    await assert.rejects(() => subTask.task.crawlPodcastSubscriptions(new Map(), new Map()), err => err.name === 'TaskError');
    assert(!subCalls.some(u => u.includes('example.invalid')));
});

await check('security: assertNotChallengePage fails closed on http: and malformed responseUrl values', async () => {
    const validation = await load('tasks/_validation.js');
    if (validation.status !== 'evaluated') await validation.evaluate();
    const {assertNotChallengePage} = validation.namespace;
    assert.throws(
        () => assertNotChallengePage(null, 'test', 'http://www.douban.com/photos/album/101/'),
        err => err.name === 'TaskError' && err.httpStatus === 401
    );
    assert.throws(
        () => assertNotChallengePage(null, 'test', 'not-a-valid-url'),
        err => err.name === 'TaskError' && err.httpStatus === 401
    );
    assert.doesNotThrow(
        () => assertNotChallengePage(null, 'test', 'https://www.douban.com/photos/album/101/')
    );
});

await check('batch: interest primary-key replacement rolls back on page bulkPut failure and bounds page transactions', async () => {
    const db = storage();
    const old = {id: 7, subject: 1000, version: 1, type: 'game', status: 'mark',
        interest: {id: 7, subject: {id: 1000}, status: 'mark'}};
    await db.interest.put(old);
    let txCount = 0;
    let bulkPutCalls = 0;
    const origBulkPut = db.interest.bulkPut;
    db.transaction = async (mode, target, execute) => {
        txCount++;
        const before = clone([...target.rows]);
        try { return await execute(); }
        catch (error) {
            target.rows.clear();
            for (const [k, v] of before) target.rows.set(k, v);
            throw error;
        }
    };
    let failOnce = true;
    db.interest.bulkPut = async items => {
        bulkPutCalls++;
        if (failOnce) {
            failOnce = false;
            throw new Error('quota exceeded during batch');
        }
        return await origBulkPut(items);
    };
    const makeFetch = () => async url => {
        const params = new URL(url).searchParams;
        if (!params.has('type')) return json({total: 2});
        if (params.get('type') !== 'game' || params.get('status') !== 'mark') return json({total: 0, interests: []});
        return json({total: 2, interests: [
            {id: 8, subject: {id: 1000}, status: 'mark'},
            {id: 9, subject: {id: 1001}, status: 'mark'},
        ]});
    };
    const failed = await setup('interest', makeFetch(), db);
    await assert.rejects(() => failed.task.run(), /部分书影音标记获取失败/);
    assert.deepEqual(await db.interest.get(7), old, 'failed batch must roll back deleted primary key');
    assert.equal(await db.interest.get(8), undefined);
    assert.equal(await db.interest.get(9), undefined);
    assert.equal(txCount, 1);
    assert.equal(bulkPutCalls, 1);

    txCount = 0;
    bulkPutCalls = 0;
    const ok = await setup('interest', makeFetch(), db);
    await ok.task.run();
    assert.equal(await db.interest.get(7), undefined);
    assert.equal((await db.interest.get(8)).history[1].id, 7);
    assert.equal((await db.interest.get(9)).subject, 1001);
    assert.equal(txCount, 1, 'entire page must commit in one rw transaction');
    assert.equal(bulkPutCalls, 1);
});
await check('batch: board deduplicates intra-page IDs, preserves existing rows, and uses one rw transaction per page', async () => {
    const db = storage([{table: 'board', version: 1, lastId: 1}]);
    await db.board.put({id: 5, sender: {name: 'Original'}, message: 'original-body', sendTime: '2026-01-01'});
    let boardTx = 0;
    let bulkAddCalls = 0;
    const origTx = db.transaction;
    const origBulkAdd = db.board.bulkAdd;
    db.transaction = async (mode, target, execute) => {
        if (target === db.board) boardTx++;
        return await origTx(mode, target, execute);
    };
    db.board.bulkAdd = async items => {
        bulkAddCalls++;
        return await origBulkAdd(items);
    };
    const pageHtml = `<div id="comments">
        <div class="comment-item" data-cid="7"><a>First</a>    first-7<span class="pl">2026-10-01 10:00:00</span></div>
        <div class="comment-item" data-cid="7"><a>Dup</a>    dup-7<span class="pl">2026-10-01 10:01:00</span></div>
        <div class="comment-item" data-cid="5"><a>Overwrite</a>    new-5<span class="pl">2026-10-01 09:00:00</span></div>
        <div class="comment-item" data-cid="6"><a>Second</a>    msg-6<span class="pl">2026-10-01 09:30:00</span></div>
    </div>`;
    const {task} = await setup('board', async () => html(pageHtml), db);
    await task.run();
    assert.equal(boardTx, 1);
    assert.equal(bulkAddCalls, 1);
    assert.equal((await db.board.get(5)).message, 'original-body', 'existing board row must not be overwritten');
    assert.equal((await db.board.get(7)).message, 'first-7', 'intra-page duplicate must keep first occurrence');
    assert.equal((await db.board.get(6)).message, 'msg-6');
});
await check('status: incremental run skips fulltext fetch for stored long statuses, advances cursor, and fails on new fulltext error', async () => {
    const db = storage([{table: 'status', version: 1, lastId: ''}]);
    const longText = 'A'.repeat(145) + '...';
    const existing = {id: 200, created: 1000, status: {id: '200', text: 'Saved fulltext 200'}};
    await db.status.put(existing);
    const fulltextIds = [];
    const cursors = [];
    const {task} = await setup('status', async url => {
        if (url.includes('/user_timeline/')) {
            const maxId = new URL(url).searchParams.get('max_id');
            cursors.push(maxId);
            if (maxId === '') {
                return json({
                    items: [
                        {status: {id: '200', text: longText}},
                        {status: {id: '199', text: longText}},
                        {status: {id: '199', text: 'duplicate on same page'}},
                    ],
                });
            }
            return json({items: []});
        }
        const match = url.match(/\/status\/(\d+)/);
        fulltextIds.push(match[1]);
        return json({id: match[1], text: `Fetched fulltext ${match[1]}`});
    }, db, {id: 1, statuses_count: 2});
    await task.run();
    assert.deepEqual(fulltextIds, ['199']);
    assert.deepEqual(cursors, ['', '199']);
    assert.equal((await db.status.get(200)).status.text, 'Saved fulltext 200');
    assert.equal((await db.status.get(199)).status.text, 'Fetched fulltext 199');
    assert.equal(task.completion, 2);

    const dupDb = storage([{table: 'status', version: 1, lastId: ''}]);
    const origGet = dupDb.status.get.bind(dupDb.status);
    let getCalls = 0;
    dupDb.status.get = async id => {
        getCalls++;
        // Simulate a same-page duplicate reaching storage.status.add() to verify ConstraintError guard.
        if (id === 300 && getCalls === 2) return undefined;
        return origGet(id);
    };
    let page = 0;
    const dupRun = await setup('status', async () => {
        page++;
        return json({items: page === 1 ? [{status: {id: '300', text: 'first'}}, {status: {id: '300', text: 'dup'}}] : []});
    }, dupDb, {id: 1, statuses_count: 1});
    await dupRun.task.run();
    assert.equal((await dupDb.status.get(300)).status.text, 'first');

    const failDb = storage([{table: 'status', version: 1, lastId: ''}]);
    await failDb.status.put(existing);
    const failRun = await setup('status', async url => {
        if (url.includes('/user_timeline/')) {
            return json({items: [{status: {id: '201', text: longText}}]});
        }
        return json({}, 500);
    }, failDb, {id: 1, statuses_count: 2});
    await assert.rejects(() => failRun.task.run(), /服务器返回错误/);
    assert.deepEqual(await failDb.status.get(200), existing);
    assert.equal(await failDb.status.get(201), undefined);
});
await check('review: incremental run skips unchanged records, refetches changed metadata or missing fulltext with history, and preserves state on failure', async () => {
    const db = storage([{table: 'review', version: 1}]);
    await db.review.put({
        id: 10, version: 1, type: 'book',
        review: {id: '10', url: 'https://book.douban.com/review/10/', update_time: '2026-01-01', title: 'Same', abstract: 'Same abs', fulltext: '<p>Saved 10</p>'},
    });
    await db.review.put({
        id: 11, version: 1, type: 'book',
        review: {id: '11', url: 'https://book.douban.com/review/11/', update_time: '2026-01-01', title: 'Old Title', abstract: 'Abs 11', fulltext: '<p>Old 11</p>'},
    });
    await db.review.put({
        id: 12, version: 1, type: 'book',
        review: {id: '12', url: 'https://book.douban.com/review/12/', update_time: '2026-01-01', title: 'Title 12', abstract: 'Old abs', fulltext: '<p>Old 12</p>'},
    });
    await db.review.put({
        id: 13, version: 1, type: 'book',
        review: {id: '13', url: 'https://book.douban.com/review/13/', update_time: '2026-01-01', title: 'Title 13', abstract: 'Abs 13'},
    });
    const fetchedDetails = [];
    const {task} = await setup('review', async url => {
        if (url.includes('/rexxar/')) {
            const type = new URL(url).searchParams.get('type');
            if (type !== 'book') return json({start: 0, count: 50, total: 0, reviews: []});
            return json({
                start: 0, count: 50, total: 4,
                reviews: [
                    {id: '10', url: 'https://book.douban.com/review/10/', update_time: '2026-01-01', title: 'Same', abstract: 'Same abs'},
                    {id: '11', url: 'https://book.douban.com/review/11/', update_time: '2026-01-01', title: 'New Title', abstract: 'Abs 11'},
                    {id: '12', url: 'https://book.douban.com/review/12/', update_time: '2026-01-01', title: 'Title 12', abstract: 'New abs'},
                    {id: '13', url: 'https://book.douban.com/review/13/', update_time: '2026-01-01', title: 'Title 13', abstract: 'Abs 13'},
                ],
            });
        }
        const id = url.match(/\/review\/(\d+)\//)[1];
        fetchedDetails.push(id);
        return html(`<div class="review-content"><p>Fetched ${id}</p></div>`);
    }, db);
    await task.run();
    assert.deepEqual(fetchedDetails, ['11', '12', '13']);
    const r10 = await db.review.get(10);
    assert.equal(r10.version, 2);
    assert.equal(r10.review.fulltext, '<p>Saved 10</p>');
    assert.equal(r10.history, undefined);
    const r11 = await db.review.get(11);
    assert.equal(r11.version, 2);
    assert.equal(r11.review.fulltext, '<p>Fetched 11</p>');
    assert.equal(r11.history[1].fulltext, '<p>Old 11</p>');
    assert.equal(r11.history[1].title, 'Old Title');
    const r12 = await db.review.get(12);
    assert.equal(r12.version, 2);
    assert.equal(r12.review.fulltext, '<p>Fetched 12</p>');
    assert.equal(r12.history[1].fulltext, '<p>Old 12</p>');
    const r13 = await db.review.get(13);
    assert.equal(r13.version, 2);
    assert.equal(r13.review.fulltext, '<p>Fetched 13</p>');
    assert.equal(task.completion, 4);
    assert.equal((await db.version.get('review')).version, 2);

    const failDb = storage([{table: 'review', version: 1}]);
    const saved = {id: 20, version: 1, type: 'book', review: {id: '20', url: 'https://book.douban.com/review/20/', update_time: '2026-01-01', title: 'T', abstract: 'Old', fulltext: '<p>Saved</p>'}};
    await failDb.review.put(saved);
    const failRun = await setup('review', async url => {
        if (url.includes('/rexxar/')) {
            const type = new URL(url).searchParams.get('type');
            if (type !== 'book') return json({start: 0, count: 50, total: 0, reviews: []});
            return json({start: 0, count: 50, total: 1, reviews: [{id: '20', url: 'https://book.douban.com/review/20/', update_time: '2026-01-01', title: 'T', abstract: 'Edited'}]});
        }
        return html('', 500);
    }, failDb);
    await assert.rejects(() => failRun.task.run(), /评论正文获取失败/);
    assert.deepEqual(await failDb.review.get(20), saved);
    assert.equal((await failDb.version.get('review')).version, 1);
});
await check('annotation: run(), crawlWebpage(), and supplementWebTopicAnnotations() skip unchanged records, refetch edits with history, and preserve richer subject', async () => {
    const parser = await load('services/html_parser.js');
    const parse = parser.namespace.default;
    const richSubject = {id: '34996404', title: '苏东坡新传', url: 'https://book.douban.com/subject/34996404/', rating: {value: 9.4, count: 9291}};

    // Part 1: Annotation.run() + supplementWebTopicAnnotations()
    const db1 = storage([{table: 'annotation', version: 1}]);
    await db1.annotation.put({
        id: 101, version: 1, subject: 34996404,
        annotation: {
            id: '101', url: 'https://book.douban.com/annotation/101/',
            update_time: '2026-01-01', title: 'Same', abstract: 'Same abs', chapter: 'Ch 1', page: '12',
            fulltext: '<p>Saved 101</p>', subject: richSubject,
        },
    });
    await db1.annotation.put({
        id: 102, version: 1, subject: 34996404,
        annotation: {
            id: '102', url: 'https://book.douban.com/annotation/102/',
            update_time: '2026-01-01', title: 'Same', abstract: 'Same abs', chapter: 'Ch 1', page: '12',
            fulltext: '<p>Old 102</p>', subject: richSubject,
        },
    });
    await db1.annotation.put({
        id: 103, version: 1, subject: 34996404,
        annotation: {
            id: '103', url: 'https://book.douban.com/annotation/103/',
            update_time: '2026-01-01', title: 'Same', abstract: 'Same abs', chapter: 'Ch 1', page: '10',
            fulltext: '<p>Old 103</p>', subject: richSubject,
        },
    });
    await db1.annotation.put({
        id: 508745581, version: 1, subject: 34996404,
        annotation: {
            id: '508745581', url: 'https://www.douban.com/topic/508745581/',
            update_time: '2026-12-15 19:56:31', title: '而书独存', abstract: '后五百岁', chapter: '第九章书斋内外', page: '',
            fulltext: '<p>Saved topic 508745581</p>', source_type: 'topic', subject: richSubject,
        },
    });
    await db1.annotation.put({
        id: 508745582, version: 1, subject: 34996404,
        annotation: {
            id: '508745582', url: 'https://www.douban.com/topic/508745582/',
            update_time: '2026-12-15 19:56:31', title: '旧题', abstract: '旧摘要', chapter: '旧章', page: '',
            fulltext: '<p>Old topic 508745582</p>', source_type: 'topic', subject: richSubject,
        },
    });

    const supplementHtml = `
      <div class="annotations-item">
        <div class="book-cover"><img src="https://img.example/book.jpg" /></div>
        <div class="annotations-context">
          <h3><a href="https://book.douban.com/people/1714845/annotation/34996404/" title="苏东坡新传">苏东坡新传 (2)</a></h3>
          <ul class="rnotes">
            <li class="item">
              <h5><a href="https://www.douban.com/topic/508745581/">而书独存</a></h5>
              <div class="reading-note"><div class="abstract">后五百岁</div></div>
            </li>
            <li class="item">
              <h5><a href="https://www.douban.com/topic/508745582/">旧题</a></h5>
              <div class="reading-note"><div class="abstract">新摘要</div></div>
            </li>
          </ul>
        </div>
      </div>
    `;

    const fetchedDetailUrls1 = [];
    const run1 = await setup('annotation', async url => {
        if (url.includes('/rexxar/api/v2/user/1714845/annotations')) {
            return json({
                total: 3,
                collections: [{
                    subject: {id: '34996404', title: '苏东坡新传'},
                    annotations: [
                        {id: '101', url: 'https://book.douban.com/annotation/101/', update_time: '2026-01-01', title: 'Same', abstract: 'Same abs', chapter: 'Ch 1', page: '12'},
                        {id: '102', url: 'https://book.douban.com/annotation/102/', update_time: '2026-01-01', title: 'Same', abstract: 'Same abs', chapter: 'Ch 2', page: '12'},
                        {id: '103', url: 'https://book.douban.com/annotation/103/', update_time: '2026-01-01', title: 'Same', abstract: 'Same abs', chapter: 'Ch 1', page: '20'},
                    ],
                }],
            });
        }
        if (url.includes('book.douban.com/people/1714845/annotation/')) return html(supplementHtml);
        fetchedDetailUrls1.push(url);
        if (url.includes('/annotation/102/')) return html('<div id="link-report"><p>New 102</p></div>');
        if (url.includes('/annotation/103/')) return html('<div id="link-report"><p>New 103</p></div>');
        if (url.includes('/group/topic/508745582')) {
            return json({
                id: '508745582', title: '旧题', abstract: '新摘要',
                content: '<p>New topic 508745582</p>',
                create_time: '2026-12-15 05:16:05', update_time: '2026-12-16 00:00:00',
            });
        }
        return html('', 404);
    }, db1, {id: 1714845, uid: '1714845'});
    run1.task.parseHTML = parse;
    await run1.task.run();

    assert.equal(fetchedDetailUrls1.some(u => u.includes('101')), false, 'unchanged API annotation must not refetch');
    assert.equal(fetchedDetailUrls1.some(u => u.includes('508745581')), false, 'unchanged supplement topic annotation must not refetch');
    assert.equal(fetchedDetailUrls1.length, 3);

    const a101 = await db1.annotation.get(101);
    assert.equal(a101.version, 2);
    assert.equal(a101.annotation.fulltext, '<p>Saved 101</p>');
    assert.equal(a101.annotation.subject.rating.value, 9.4);
    assert.equal(a101.history, undefined);

    const a102 = await db1.annotation.get(102);
    assert.equal(a102.version, 2);
    assert.equal(a102.annotation.fulltext, '<p>New 102</p>');
    assert.equal(a102.history[1].fulltext, '<p>Old 102</p>');
    assert.equal(a102.annotation.subject.rating.value, 9.4);

    const a103 = await db1.annotation.get(103);
    assert.equal(a103.version, 2);
    assert.equal(a103.annotation.fulltext, '<p>New 103</p>');
    assert.equal(a103.history[1].fulltext, '<p>Old 103</p>');

    const t581 = await db1.annotation.get(508745581);
    assert.equal(t581.version, 2);
    assert.equal(t581.annotation.fulltext, '<p>Saved topic 508745581</p>');
    assert.equal(t581.annotation.chapter, '第九章书斋内外');
    assert.equal(t581.annotation.subject.rating.value, 9.4);
    assert.equal(t581.history, undefined);

    const t582 = await db1.annotation.get(508745582);
    assert.equal(t582.version, 2);
    assert.equal(t582.annotation.fulltext, '<p>New topic 508745582</p>');
    assert.equal(t582.history[1].fulltext, '<p>Old topic 508745582</p>');
    assert.equal(t582.annotation.subject.rating.value, 9.4);
    assert.equal(run1.task.completion, 5);
    assert.equal((await db1.version.get('annotation')).version, 2);

    // Part 2: Annotation.crawlWebpage() skips both unchanged /topic/ and unchanged /annotation/ records
    const db2 = storage([{table: 'annotation', version: 1}]);
    await db2.annotation.put({
        id: 508745581, version: 1, subject: 34996404,
        annotation: {
            id: '508745581', url: 'https://www.douban.com/topic/508745581/',
            update_time: '2026-12-15 19:56:31', title: '而书独存', abstract: '后五百岁', chapter: '第九章书斋内外', page: '',
            fulltext: '<p>Saved topic</p>', source_type: 'topic', subject: richSubject,
        },
    });
    await db2.annotation.put({
        id: 148937726, version: 1, subject: 34996404,
        annotation: {
            id: '148937726', url: 'https://book.douban.com/annotation/148937726/',
            title: '多少念念不忘', abstract: '旧笔记摘要', chapter: '多少念念不忘', page: '',
            fulltext: 'Legacy annotation body', subject: richSubject,
        },
    });
    const webFallbackHtml = `
      <div class="annotations-item">
        <div class="book-cover"><img src="https://img.example/book.jpg" /></div>
        <div class="annotations-context">
          <h3><a href="https://book.douban.com/people/1714845/annotation/34996404/" title="苏东坡新传">苏东坡新传 (2)</a></h3>
          <ul class="rnotes">
            <li class="item">
              <h5><a href="https://www.douban.com/topic/508745581/">而书独存</a></h5>
              <div class="reading-note"><div class="abstract">后五百岁</div></div>
            </li>
            <li class="item">
              <h5><a href="https://book.douban.com/annotation/148937726/">多少念念不忘</a></h5>
              <div class="reading-note"><div class="abstract">旧笔记摘要</div></div>
            </li>
          </ul>
        </div>
      </div>
    `;
    let webDetailFetches = 0;
    const run2 = await setup('annotation', async url => {
        if (url.includes('/rexxar/api/v2/user/1714845/annotations')) return json({total: 0, collections: []});
        if (url.includes('book.douban.com/people/1714845/annotation/')) return html(webFallbackHtml);
        webDetailFetches++;
        return html('', 500);
    }, db2, {id: 1714845, uid: '1714845'});
    run2.task.parseHTML = parse;
    await run2.task.run();
    assert.equal(webDetailFetches, 0, 'crawlWebpage must issue 0 detail fetches for unchanged records');
    assert.equal((await db2.annotation.get(508745581)).version, 2);
    assert.equal((await db2.annotation.get(508745581)).annotation.subject.rating.value, 9.4);
    assert.equal((await db2.annotation.get(148937726)).version, 2);
    assert.equal((await db2.annotation.get(148937726)).annotation.subject.rating.value, 9.4);
    assert.equal(run2.task.completion, 2);

    // Part 3: Failed detail fetch in crawlWebpage on edited item preserves old row and version
    const db3 = storage([{table: 'annotation', version: 1}]);
    const oldLegacy = {
        id: 148937726, version: 1, subject: 34996404,
        annotation: {
            id: '148937726', url: 'https://book.douban.com/annotation/148937726/',
            title: '旧标题', abstract: '旧笔记摘要', chapter: '旧标题', page: '',
            fulltext: 'Legacy annotation body', subject: richSubject,
        },
    };
    await db3.annotation.put(oldLegacy);
    const run3 = await setup('annotation', async url => {
        if (url.includes('/rexxar/api/v2/user/1714845/annotations')) return json({total: 0, collections: []});
        if (url.includes('book.douban.com/people/1714845/annotation/')) {
            return html(`
              <div class="annotations-item">
                <div class="annotations-context">
                  <h3><a href="https://book.douban.com/people/1714845/annotation/34996404/" title="苏东坡新传">苏东坡新传</a></h3>
                  <ul class="rnotes"><li class="item">
                    <h5><a href="https://book.douban.com/annotation/148937726/">新标题</a></h5>
                    <div class="reading-note"><div class="abstract">旧笔记摘要</div></div>
                  </li></ul>
                </div>
              </div>
            `);
        }
        return html('', 500);
    }, db3, {id: 1714845, uid: '1714845'});
    run3.task.parseHTML = parse;
    await assert.rejects(() => run3.task.run(), /读书笔记正文获取失败/);
    assert.deepEqual(await db3.annotation.get(148937726), oldLegacy);
    assert.equal((await db3.version.get('annotation')).version, 1);
});
console.log(`task audit regression: ${checks} passed`);
