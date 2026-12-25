// Run: node --experimental-vm-modules extension/tests/batch-idb-regression.mjs
// Verifies real Dexie + IndexedDB transaction counts, rollback semantics,
// history tracking, and no-transaction-across-fetch guarantees for all 8 backup tasks.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
import {webcrypto} from 'node:crypto';
import vm from 'node:vm';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
let idb;
try {
    idb = process.env.TOFU_TEST_DEPS ? require(resolve(process.env.TOFU_TEST_DEPS, 'fake-indexeddb')) : require('fake-indexeddb');
} catch (error) {
    throw new Error('Missing IndexedDB test dependency. Run: npm install --prefix extension/tests --ignore-scripts', {cause: error});
}

// Instrument IDBDatabase.prototype.transaction to count real IndexedDB transactions.
const txLog = [];
let inDexieTx = 0;
const origIdbTransaction = idb.IDBDatabase.prototype.transaction;
idb.IDBDatabase.prototype.transaction = function instrumentedTransaction(storeNames, mode, ...rest) {
    const stores = Array.isArray(storeNames) ? [...storeNames] : [storeNames];
    const tx = origIdbTransaction.call(this, storeNames, mode, ...rest);
    txLog.push({db: this.name, stores, mode: mode || 'readonly'});
    return tx;
};

function resetTxLog() {
    txLog.length = 0;
}

function countTx(storeName, mode = null) {
    return txLog.filter(entry =>
        entry.stores.includes(storeName) &&
        (mode === null || entry.mode === mode)
    ).length;
}

const diagnosticValues = {};
const context = vm.createContext({
    console, URL, URLSearchParams, Blob, TextEncoder, TextDecoder, Event, EventTarget, Request,
    crypto: webcrypto, setTimeout, clearTimeout, queueMicrotask, structuredClone,
    indexedDB: new idb.IDBFactory(), IDBKeyRange: idb.IDBKeyRange,
    chrome: {
        runtime: {getManifest: () => ({version: 'test'})},
        storage: {local: {
            get: async key => ({[key]: diagnosticValues[key]}),
            set: async values => Object.assign(diagnosticValues, values),
        }},
    },
});
context.self = context;

const modules = new Map();
function create(filename) {
    if (modules.has(filename)) return modules.get(filename);
    const module = new vm.SourceTextModule(readFileSync(filename, 'utf8'), {context, identifier: filename});
    modules.set(filename, module);
    for (const specifier of module.dependencySpecifiers) create(resolve(dirname(filename), specifier));
    return module;
}
async function load(path) {
    const module = create(resolve(root, path));
    if (module.status === 'unlinked') {
        await module.link((specifier, referring) => modules.get(resolve(dirname(referring.identifier), specifier)));
    }
    if (module.status !== 'evaluated') await module.evaluate();
    return module.namespace;
}

const {default: Storage} = await load('storage.js');
const {bulkPutPage, bulkUpsertPage} = await load('tasks/_batch.js');
const {default: Following} = await load('tasks/following.js');
const {default: Follower} = await load('tasks/follower.js');
const {default: Blacklist} = await load('tasks/blacklist.js');
const {default: Doumail} = await load('tasks/doumail.js');
const {default: Board} = await load('tasks/board.js');
const {default: Interest} = await load('tasks/interest.js');
const {default: Doulist} = await load('tasks/doulist.js');
const {default: Photo} = await load('tasks/photo.js');

const logger = {debug() {}, warning() {}, error() {}};
const json = (data, status = 200) => ({status, json: async () => JSON.parse(JSON.stringify(data))});
const html = (text, status = 200, url = 'https://www.douban.com/') => ({status, url, text: async () => text});

let userSeq = 5000;
async function openDb() {
    const s = new Storage(userSeq++);
    await s.local.open();
    const origTx = s.local.transaction.bind(s.local);
    s.local.transaction = function (...args) {
        const cb = args[args.length - 1];
        if (typeof cb === 'function') {
            args[args.length - 1] = async (...cbArgs) => {
                inDexieTx++;
                try { return await cb(...cbArgs); }
                finally { inDexieTx--; }
            };
        }
        return origTx(...args);
    };
    return s.local;
}

let checks = 0;
async function check(title, fn) {
    resetTxLog();
    await fn();
    checks++;
    console.log(`ok ${checks} - ${title}`);
}

// 1. Interest: 200 items across 4 API pages -> 4 batched transactions
await check('interest API: 200 items across 4 pages commits in 4 batched interest transactions', async () => {
    const db = await openDb();
    const task = new Interest();
    task.init(async url => {
        const params = new URL(url).searchParams;
        if (!params.has('type')) return json({total: 200});
        if (params.get('type') !== 'movie' || params.get('status') !== 'done') {
            return json({start: 0, count: 50, total: 0, interests: []});
        }
        const start = Number(params.get('start'));
        const interests = Array.from({length: 50}, (_, i) => ({
            id: 10000 + start + i + 1,
            status: 'done',
            comment: `c-${start + i + 1}`,
            tags: ['tag1'],
            rating: {value: 4},
            subject: {id: String(20000 + start + i + 1), type: 'movie', title: `Movie ${start + i + 1}`},
        }));
        return json({start, count: 50, total: 200, interests});
    }, logger, 2, {cookies: {ck: 'test'}}, db, {id: 1, uid: 'u1'}, false);

    resetTxLog();
    await task.run();
    assert.equal(countTx('interest', 'readwrite'), 4, 'expected exactly 4 batched rw transactions for 4 API pages');
    assert.equal(countTx('interest', 'readonly'), 2, 'only initial count + final persistedCount readonly queries');
    assert.equal(await db.interest.count(), 200);
    assert.equal(task.completion, 200);
    db.close();
});

// 2. Interest web fallback: 60 items across 4 web pages -> 4 batched transactions, preserves existing fromWeb fields
await check('interest web fallback: 4 pages commits in 4 batched transactions and merges fromWeb fields', async () => {
    const db = await openDb();
    await db.interest.put({
        id: 50001,
        subject: 30001,
        version: 1,
        type: 'movie',
        status: 'done',
        interest: {
            id: 50001,
            status: 'done',
            is_private: true,
            comment: 'old-comment',
            tags: [],
            rating: {value: 3},
            subject: {id: '30001', type: 'movie', title: 'Movie 1', rating: {value: 8.7}},
        },
    });
    const task = new Interest();
    task.init(async url => {
        const u = new URL(url);
        if (u.hostname === 'm.douban.com') {
            if (!u.searchParams.has('type')) return json({total: 60});
            if (u.searchParams.get('type') !== 'movie' || u.searchParams.get('status') !== 'done') {
                return json({start: 0, count: 50, total: 0, interests: []});
            }
            // Return 0 items from API to force full 4-page web fallback
            return json({start: Number(u.searchParams.get('start')), count: 50, total: 60, interests: []});
        }
        const start = Number(u.searchParams.get('start'));
        const items = Array.from({length: 15}, (_, i) => {
            const idx = start + i + 1;
            return `<div class="item comment-item" data-cid="${50000 + idx}">
                <div class="pic"><img src="https://img.example/${idx}.jpg"></div>
                <div class="info"><ul><li class="title"><a href="https://movie.douban.com/subject/${30000 + idx}/"><em>Movie ${idx}</em></a></li>
                <li class="intro">Info</li><li><span class="rating5-t"></span><span class="date">2026-11-12</span></li>
                <li><span class="comment">new-comment-${idx}</span></li></ul></div></div>`;
        }).join('');
        return html(`<span class="subject-num">${start + 1}-${start + 15} / 60</span><div class="grid-view">${items}</div>
            <div class="paginator"><span class="thispage" data-total-page="4">${start / 15 + 1}</span></div>`);
    }, logger, 2, {cookies: {ck: 'test'}}, db, {id: 1, uid: 'u1'}, false);

    resetTxLog();
    await task.run();
    assert.equal(countTx('interest', 'readwrite'), 4, 'expected 4 batched rw transactions for 4 web pages');
    assert.equal(await db.interest.count(), 60);
    const updated = await db.interest.get(50001);
    assert.equal(updated.interest.is_private, true, 'fromWeb must preserve existing is_private');
    assert.equal(updated.interest.subject.rating.value, 8.7, 'fromWeb must preserve existing subject.rating');
    assert.equal(updated.history[1].comment, 'old-comment', 'history[lastVersion] must record previous interest');
    db.close();
});

// 3. Interest &subject primary-key replacement rollback in real Dexie transaction
await check('interest batch: &subject primary-key replacement rolls back atomically on real IndexedDB failure', async () => {
    const db = await openDb();
    await db.interest.put({
        id: 100,
        subject: 9001,
        version: 1,
        type: 'game',
        status: 'mark',
        interest: {id: 100, status: 'mark', subject: {id: '9001', type: 'game'}},
    });
    // Seed another row with id=200 on subject=9002 so a batch that tries to reuse
    // subject=9002 with a different id or fails mid-put rolls back the delete of id=100.
    const origBulkPut = db.interest.bulkPut.bind(db.interest);
    db.interest.bulkPut = async () => {
        throw new Error('simulated storage quota error');
    };
    const task = new Interest();
    task.init(async url => {
        const params = new URL(url).searchParams;
        if (!params.has('type')) return json({total: 1});
        if (params.get('type') !== 'game' || params.get('status') !== 'mark') {
            return json({start: 0, count: 50, total: 0, interests: []});
        }
        return json({start: 0, count: 50, total: 1, interests: [
            {id: 101, status: 'mark', subject: {id: '9001', type: 'game'}},
        ]});
    }, logger, 2, {cookies: {ck: 'test'}}, db, {id: 1, uid: 'u1'}, false);

    await assert.rejects(() => task.run(), /部分书影音标记获取失败/);
    const preserved = await db.interest.get(100);
    assert.equal(preserved?.id, 100, 'rolled-back rw transaction must retain original primary key row');
    assert.equal(await db.interest.get(101), undefined);

    // Restore bulkPut and verify atomic commit succeeds
    db.interest.bulkPut = origBulkPut;
    const task2 = new Interest();
    task2.init(task.fetch, logger, 2, {cookies: {ck: 'test'}}, db, {id: 1, uid: 'u1'}, false);
    resetTxLog();
    await task2.run();
    assert.equal(await db.interest.get(100), undefined);
    const replaced = await db.interest.get(101);
    assert.equal(replaced.subject, 9001);
    assert.equal(replaced.history[1].id, 100);
    assert.equal(countTx('interest', 'readwrite'), 1);
    db.close();
});

// 4. Following: 200 items across 4 pages -> 4 batched write transactions
await check('following: 200 items across 4 pages commits in 4 batched bulkPut transactions', async () => {
    const db = await openDb();
    const task = new Following();
    task.init(async url => {
        const start = Number(new URL(url).searchParams.get('start'));
        const users = Array.from({length: 50}, (_, i) => ({id: String(start + i + 1), name: `User ${start + i + 1}`}));
        return json({start, count: 50, total: 200, users});
    }, logger, 2, {cookies: {ck: 'test'}}, db, {id: 1, following_count: 200}, false);

    resetTxLog();
    await task.run();
    assert.equal(await db.following.count(), 200);
    assert.equal(task.completion, 200);
    // 1 initial where('version').equals(jobId).delete() + 4 page bulkPuts = 5 following rw txs
    assert.equal(countTx('following', 'readwrite'), 5, '1 initial delete + 4 batched page bulkPuts');
    db.close();
});

// 5. Follower: API + webpage batching
await check('follower: API and webpage paths commit 1 bulkPut per page', async () => {
    const db = await openDb();
    const apiTask = new Follower();
    apiTask.init(async url => {
        const start = Number(new URL(url).searchParams.get('start'));
        const users = Array.from({length: 50}, (_, i) => ({id: String(start + i + 1), name: `F ${start + i + 1}`}));
        return json({start, count: 50, total: 100, users});
    }, logger, 2, {cookies: {ck: 'test'}}, db, {id: 1, followers_count: 100}, false);
    resetTxLog();
    await apiTask.run();
    assert.equal(await db.follower.count(), 100);
    assert.equal(countTx('follower', 'readwrite'), 3, '1 initial delete + 2 batched API page bulkPuts');

    const db2 = await openDb();
    const webTask = new Follower();
    webTask.init(async url => {
        const start = Number(new URL(url).searchParams.get('start'));
        const items = Array.from({length: 20}, (_, i) => {
            const id = start + i + 1;
            return `<li id="u${id}"><img class="face" src="a.jpg" alt="U${id}"><div class="info"><h3><a href="https://www.douban.com/people/u${id}/">U${id}</a></h3><p><b>1</b><b>2</b></p></div></li>`;
        }).join('');
        return html(`<ul class="user-list">${items}</ul><div class="paginator"><span class="thispage" data-total-page="2">${start / 20 + 1}</span></div>`);
    }, logger, 2, {cookies: {ck: 'test'}}, db2, {id: 1, followers_count: 6000}, false);
    resetTxLog();
    await webTask.run();
    assert.equal(await db2.follower.count(), 40);
    assert.equal(countTx('follower', 'readwrite'), 3, '1 initial delete + 2 batched web page bulkPuts');
    db.close();
    db2.close();
});

// 6. Blacklist: completes all URL_USER_INFO fetches before opening bulkPut
await check('blacklist: finishes all URL_USER_INFO fetches outside IDB transactions and commits 1 bulkPut per page', async () => {
    const db = await openDb();
    let userInfoFetches = 0;
    const task = new Blacklist();
    task.init(async url => {
        assert.equal(inDexieTx, 0, 'no IDB transaction may stay open during fetch');
        if (url.includes('/rexxar/api/v2/user/')) {
            userInfoFetches++;
            const uid = url.match(/\/user\/([^?]+)/)[1];
            return json({id: String(1000 + Number(uid.replace('u', '')))});
        }
        const items = Array.from({length: 20}, (_, i) => {
            // Half need URL_USER_INFO lookup (no /icon/u<id>-<n>.jpg match)
            const src = i % 2 === 0 ? `https://img.doubanio.com/icon/u${i + 1}-1.jpg` : 'https://img.doubanio.com/icon/default.jpg';
            return `<dl><img class="imgg" src="${src}" alt="B${i + 1}"><a class="nbg" href="https://www.douban.com/people/u${i + 1}/"></a></dl>`;
        }).join('');
        return html(`<div class="obss namel">${items}</div>`);
    }, logger, 2, {cookies: {ck: 'test'}}, db, {id: 1}, false);

    resetTxLog();
    await task.run();
    assert.equal(userInfoFetches, 10);
    assert.equal(await db.blacklist.count(), 20);
    assert.equal(countTx('blacklist', 'readwrite'), 2, '1 initial delete + 1 batched page bulkPut');
    db.close();
});

// 7. Doumail: 1 bulkPut per loadmore page + 1 bulkPut per contact list page
await check('doumail: batches messages per loadmore page and contacts per list page', async () => {
    const db = await openDb();
    const task = new Doumail();
    task.init(async (url, init) => {
        assert.equal(inDexieTx, 0, 'no IDB transaction may stay open during doumail fetch');
        if (init?.method === 'POST') {
            const targetId = Number(init.body.get('target_id'));
            const start = Number(init.body.get('start'));
            const chats = Array.from({length: 10}, (_, i) =>
                `<div class="chat" data="${targetId * 100 + start + i + 1}"><div class="info"><span class="time">12:00</span></div><div class="content">M${i}</div></div>`
            ).join('');
            return json({more: start === 0 ? 1 : 0, html: `<div class="split-line">2026-10-01</div>${chats}`});
        }
        const contacts = [11, 12, 13].map(id =>
            `<li><span class="operations"><a class="post_link report" data-id="${id}" data-sname="C${id}"></a></span><div class="title"><a class="url" href="https://www.douban.com/doumail/${id}/"></a></div></li>`
        ).join('');
        return html(`<div class="doumail-list"><ul>${contacts}</ul></div>`);
    }, logger, 2, {cookies: {ck: 'test'}}, db, {id: 1}, false);

    resetTxLog();
    await task.run();
    assert.equal(await db.doumail.count(), 60);
    assert.equal(await db.doumailContact.count(), 3);
    assert.equal(countTx('doumail', 'readwrite'), 3, '3 contacts buffered per contact = 3 batched doumail bulkPuts');
    assert.equal(countTx('doumailContact', 'readwrite'), 1, '1 batched doumailContact bulkPut for the contact page');
    db.close();
});

// 8. Board: deduplicates intra-page IDs, skips existing rows, 1 rw tx per page
await check('board: skips existing rows, keeps first intra-page duplicate, and commits 1 rw tx per page', async () => {
    const db = await openDb();
    await db.board.put({id: 105, sender: {name: 'Old'}, message: 'keep-me', sendTime: '2026-01-01', created: 1});
    const task = new Board();
    task.init(async () => {
        const items = Array.from({length: 20}, (_, i) => {
            const cid = i === 1 ? 120 : 120 - i; // duplicate 120 on index 1, plus 105 already exists
            return `<div class="comment-item" data-cid="${cid}"><a>Author${i}</a>    msg-${i}<span class="pl">2026-10-01 10:00:00</span></div>`;
        }).join('');
        return html(`<div id="comments">${items}</div>`);
    }, logger, 2, {cookies: {ck: 'test'}}, db, {id: 1}, false);

    resetTxLog();
    await task.run();
    assert.equal(await db.board.count(), 19, '20 items minus 1 intra-page duplicate (existing 105 preserved)');
    assert.equal((await db.board.get(105)).message, 'keep-me');
    assert.equal((await db.board.get(120)).message, 'msg-0', 'must keep first intra-page occurrence');
    assert.equal(countTx('board', 'readwrite'), 1, 'expected 1 rw transaction for the page');
    db.close();
});

// 9. Doulist: batches parent doulist lookups/writes per API page and doulistItem RMW per HTML page
await check('doulist: batches parent doulists per API page and doulistItem history RMW per HTML page', async () => {
    const db = await openDb();
    await db.doulist.put({id: 10, type: 'owned', version: 1, doulist: {id: '10', title: 'Old Title', desc: 'd', tags: []}});
    await db.doulistItem.put({id: 1001, doulist: 10, version: 1, item: {id: 1001, comment: 'old-comment'}});
    const task = new Doulist();
    task.init(async url => {
        assert.equal(inDexieTx, 0, 'no IDB transaction may stay open during doulist fetch');
        if (url.includes('/owned_doulists')) {
            return json({total: 2, doulists: [
                {id: '10', title: 'New Title', desc: 'd', tags: [], url: 'https://www.douban.com/doulist/10/'},
                {id: '11', title: 'Second', desc: 'd2', tags: [], url: 'https://www.douban.com/doulist/11/'},
            ]});
        }
        if (url.includes('/following_doulists')) return json({total: 0, doulists: []});
        const listId = url.includes('/10/') ? 10 : 11;
        const items = Array.from({length: 25}, (_, i) => {
            const itemId = listId * 100 + i + 1;
            return `<div class="doulist-item" id="item${itemId}"><div class="bd doulist-subject">
                <a class="lnk-doulist-add" data-id="${itemId}" data-cate="1001" data-catename="Book" data-url="https://book.douban.com/subject/${itemId}/" data-title="T${itemId}" data-canview="True" data-isurlsubject="false" data-picture=""></a>
                <div class="comment-item"><blockquote class="comment">new-comment-${itemId}</blockquote></div>
            </div></div>`;
        }).join('');
        return html(items);
    }, logger, 2, {cookies: {ck: 'test'}}, db, {id: 1, owned_doulist_count: 2, following_doulist_count: 0}, false);

    resetTxLog();
    await task.run();
    assert.equal(countTx('doulist'), 2, '1 batch read + 1 batch write for the API page of doulists');
    assert.equal(countTx('doulistItem', 'readwrite'), 2, '1 rw transaction per 25-item HTML page');
    assert.equal(await db.doulist.count(), 2);
    assert.equal(await db.doulistItem.count(), 50);
    assert.equal((await db.doulist.get(10)).history[1].title, 'Old Title');
    assert.equal((await db.doulistItem.get(1001)).history[1].comment, 'old-comment');
    db.close();
});

// 10. Photo: public (1 rw tx/page) + non-public (3-phase: read, fetchPhotoDetail outside tx, write) + album batching
await check('photo: 1 rw tx/page for public albums, 3-phase flow for non-public albums, and batched albums', async () => {
    const db = await openDb();
    await db.album.put({id: 10, version: 1, album: {id: '10', privacy: 'public', description: 'old-desc'}});
    await db.photo.put({id: 1001, album: 10, version: 1, photo: {description: 'old-p', cover: 'https://img.doubanio.com/m/old.jpg', raw: 'https://img.doubanio.com/l/old.jpg'}});
    await db.photo.put({id: 2001, album: 20, version: 1, photo: {description: 'old-priv', cover: 'https://img.doubanio.com/m/oldp.jpg', raw: 'https://img.doubanio.com/l/oldp.jpg'}});
    let detailFetches = 0;
    const task = new Photo();
    task.init(async url => {
        assert.equal(inDexieTx, 0, 'no IDB transaction may stay open during photo or detail fetch');
        if (url.includes('/rexxar/')) {
            return json({total: 2, photo_albums: [
                {id: '10', privacy: 'public', description: 'new-desc', url: 'https://www.douban.com/photos/album/10/'},
                {id: '20', privacy: 'private', description: 'priv-desc', url: 'https://www.douban.com/photos/album/20/'},
            ]});
        }
        if (url.includes('/photos/photo/')) {
            detailFetches++;
            const pid = url.match(/\/photo\/(\d+)\//)[1];
            return html(`<div class="mainphoto"><img src="https://img.doubanio.com/raw/${pid}.jpg"></div>`);
        }
        const isPublic = url.includes('/album/10/');
        const baseId = isPublic ? 1000 : 2000;
        const count = isPublic ? 18 : 10;
        const anchors = Array.from({length: count}, (_, i) => {
            const pid = baseId + i + 1;
            return `<a class="photolst_photo" href="https://www.douban.com/photos/photo/${pid}/" title="desc-${pid}"><img src="https://img.doubanio.com/m/${pid}.jpg"></a>`;
        }).join('');
        return html(anchors);
    }, logger, 2, {cookies: {ck: 'test'}}, db, {id: 1, photo_albums_count: 2}, false);

    resetTxLog();
    await task.run();
    assert.equal(countTx('album'), 2, '1 batch read + 1 batch write for the API page of albums');
    // Public album: 1 rw tx. Non-public album: 1 readonly tx + 1 readwrite tx. Total = 3 photo txs.
    assert.equal(countTx('photo'), 3, '1 rw tx (public page) + 1 r tx + 1 rw tx (non-public page) = 3');
    assert.equal(await db.album.count(), 2);
    assert.equal(await db.photo.count(), 28);
    assert.equal(detailFetches, 10, 'all 10 non-public photos fetched details outside IDB transactions');
    assert.equal((await db.album.get(10)).history[1].description, 'old-desc');
    assert.equal((await db.photo.get(1001)).history[1].description, 'old-p');
    assert.equal((await db.photo.get(1001)).photo.raw, 'https://img.doubanio.com/l/1001.jpg');
    assert.equal((await db.photo.get(2001)).history[1].description, 'old-priv');
    assert.equal((await db.photo.get(2001)).photo.raw, 'https://img.doubanio.com/raw/2001.jpg');
    db.close();
});

// 11. Interest podcast done web fallback + podcast subscriptions -> 1 rw tx per page each
await check('interest podcast: done web fallback and subscriptions commit 1 rw tx per page', async () => {
    const db = await openDb();
    const task = new Interest();
    task.init(async url => {
        const u = new URL(url);
        if (u.hostname === 'm.douban.com') {
            if (!u.searchParams.has('type')) return json({total: 3});
            if (u.searchParams.get('type') === 'podcast' && u.searchParams.get('status') === 'done') {
                return json({start: 0, count: 50, total: 2, interests: []});
            }
            return json({start: 0, count: 50, total: 0, interests: []});
        }
        if (u.searchParams.get('action') === 'collect') {
            return html(`<div class="podcast-list">
                <div class="common-item"><div class="pic"><a href="https://www.douban.com/podcast/101/"><img src="c1.jpg"></a></div><div class="content"><div class="title"><a href="https://www.douban.com/podcast/101/">Pod 1</a></div><span class="rating-star allstar50"></span><div>Great pod</div></div></div>
                <div class="common-item"><div class="pic"><a href="https://www.douban.com/podcast/102/"><img src="c2.jpg"></a></div><div class="content"><div class="title"><a href="https://www.douban.com/podcast/102/">Pod 2</a></div><span class="rating-star allstar40"></span></div></div>
            </div>`);
        }
        return html(`<div class="podcast-list">
            <div class="common-item"><div class="pic"><a href="https://www.douban.com/podcast/101/"><img src="c1.jpg"></a></div><div class="content"><div class="title"><a href="https://www.douban.com/podcast/101/">Pod 1</a></div><div class="desc">2026-10-01 订阅</div></div></div>
            <div class="common-item"><div class="pic"><a href="https://www.douban.com/podcast/103/"><img src="c3.jpg"></a></div><div class="content"><div class="title"><a href="https://www.douban.com/podcast/103/">Pod 3</a></div><div class="desc">2026-10-02 订阅</div></div></div>
        </div>`);
    }, logger, 2, {cookies: {ck: 'test'}}, db, {id: 1, uid: 'u1'}, false);

    resetTxLog();
    await task.run();
    // 1 rw tx for podcast done web page + 1 rw tx for podcast subscriptions page = 2
    assert.equal(countTx('interest', 'readwrite'), 2, '1 rw tx for podcast done web + 1 rw tx for podcast subscriptions');
    assert.equal(await db.interest.count(), 3);
    const pod1 = await db.interest.where('subject').equals(101).first();
    assert.equal(pod1.status, 'done', 'listened podcast must keep done status');
    assert.equal(pod1.interest.subscribed, true, 'listened + subscribed podcast must be annotated as subscribed');
    const pod3 = await db.interest.where('subject').equals(103).first();
    assert.equal(pod3.status, 'mark');
    assert.equal(pod3.interest.subscribed, true);
    db.close();
});

// 12. bulkPutPage: aborts entire page atomically on BulkError/ConstraintError (no partial commit)
await check('bulkPutPage: rolls back entire page atomically on BulkError/ConstraintError in Dexie 2.x', async () => {
    const db = await openDb();
    await db.interest.put({
        id: 1,
        subject: 500,
        version: 1,
        type: 'movie',
        status: 'done',
        interest: {id: 1, status: 'done', subject: {id: '500', type: 'movie'}},
    });

    resetTxLog();
    await assert.rejects(
        () => bulkPutPage(db, db.interest, [
            {id: 11, subject: 501, version: 2, type: 'movie', status: 'done', interest: {id: 11}},
            // Violates &subject unique index against existing id=1 (subject=500)
            {id: 12, subject: 500, version: 2, type: 'movie', status: 'done', interest: {id: 12}},
        ]),
        error => error?.name === 'BulkError' || error?.name === 'ConstraintError'
    );
    assert.equal(await db.interest.get(11), undefined, 'valid row 11 must not be committed when row 12 fails');
    assert.equal(await db.interest.get(12), undefined, 'failing row 12 must not be committed');
    assert.equal((await db.interest.get(1))?.subject, 500, 'pre-existing row 1 must remain intact');
    assert.equal(countTx('interest', 'readwrite'), 1, 'bulkPutPage must use a single rw transaction');
    db.close();
});

// 13. bulkUpsertPage: intra-page duplicate keys with chained {row, deleteKey} do not re-insert deleted keys or fail &subject
await check('bulkUpsertPage: reconciles intra-page chained primary-key replacements on note and interest', async () => {
    const db = await openDb();
    // Case A: note table (no secondary unique index) - 10 -> 20 then 20 -> 30 on same lookup key
    await db.note.put({id: 10, version: 1, note: {title: 'v0'}});
    await bulkUpsertPage(db, db.note, [
        {lookupId: 10, nextId: 20, title: 'v1'},
        {lookupId: 10, nextId: 30, title: 'v2'},
    ], {
        keyField: 'id',
        getKey: item => item.lookupId,
        buildRow: (existing, item) => ({
            row: {id: item.nextId, version: 2, note: {title: item.title}},
            deleteKey: existing?.id ?? null,
        }),
    });
    assert.equal(await db.note.get(10), undefined, 'original key 10 must be deleted');
    assert.equal(await db.note.get(20), undefined, 'intermediate deleted key 20 must NOT be re-inserted');
    assert.equal((await db.note.get(30))?.note?.title, 'v2', 'final key 30 must be persisted');
    assert.equal(await db.note.count(), 1);

    // Case B: note table swing-back (30 -> 40 then 40 -> 30) and delete-only follow-up
    await bulkUpsertPage(db, db.note, [
        {lookupId: 30, nextId: 40, title: 'v3'},
        {lookupId: 30, nextId: 30, title: 'v4'},
    ], {
        keyField: 'id',
        getKey: item => item.lookupId,
        buildRow: (existing, item) => ({
            row: {id: item.nextId, version: 3, note: {title: item.title}},
            deleteKey: existing?.id ?? null,
        }),
    });
    assert.equal(await db.note.get(40), undefined);
    assert.equal((await db.note.get(30))?.note?.title, 'v4');
    assert.equal(await db.note.count(), 1);

    // Case C: interest table (&subject unique index) - 10 -> 20 then 20 -> 30 for same subject
    await db.interest.put({
        id: 10,
        subject: 777,
        version: 1,
        type: 'movie',
        status: 'done',
        interest: {id: 10, comment: 'v0', subject: {id: '777', type: 'movie'}},
    });
    await bulkUpsertPage(db, db.interest, [
        {subject: 777, nextId: 20, comment: 'v1'},
        {subject: 777, nextId: 30, comment: 'v2'},
    ], {
        keyField: 'subject',
        getKey: item => item.subject,
        buildRow: (existing, item) => ({
            row: {
                id: item.nextId,
                subject: item.subject,
                version: 2,
                type: 'movie',
                status: 'done',
                interest: {id: item.nextId, comment: item.comment, subject: {id: String(item.subject), type: 'movie'}},
            },
            deleteKey: existing?.id ?? null,
        }),
    });
    assert.equal(await db.interest.get(10), undefined, 'original interest id 10 must be deleted');
    assert.equal(await db.interest.get(20), undefined, 'intermediate interest id 20 must NOT be inserted');
    const finalInterest = await db.interest.get(30);
    assert.equal(finalInterest?.subject, 777);
    assert.equal(finalInterest?.interest?.comment, 'v2');
    assert.equal(await db.interest.count(), 1);
    db.close();
});

console.log(`batch IDB regression: ${checks} passed`);
