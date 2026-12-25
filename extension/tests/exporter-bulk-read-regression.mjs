// node --experimental-vm-modules extension/tests/exporter-bulk-read-regression.mjs
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
import vm from 'node:vm';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const idb = process.env.TOFU_TEST_DEPS ? require(resolve(process.env.TOFU_TEST_DEPS, 'fake-indexeddb')) : require('fake-indexeddb');

const context = vm.createContext({
    console, URL, Blob, TextEncoder, TextDecoder, Event, EventTarget, Request,
    setTimeout, clearTimeout, queueMicrotask, structuredClone,
    indexedDB: new idb.IDBFactory(), IDBKeyRange: idb.IDBKeyRange,
    location: {search: '?505'},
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
const {default: Exporter} = await load('exporter.js');
vm.runInContext(readFileSync(resolve(root, 'vendor/xlsx.full.min.js'), 'utf8'), context);

const copy = value => JSON.parse(JSON.stringify(value));
let checks = 0;
async function check(name, run) {
    await run();
    checks++;
    console.log(`exporter ${checks}: ${name}`);
}

async function countTransactions(fn) {
    let count = 0;
    const orig = idb.IDBDatabase.prototype.transaction;
    idb.IDBDatabase.prototype.transaction = function (...args) {
        count++;
        return orig.apply(this, args);
    };
    try {
        await fn();
    } finally {
        idb.IDBDatabase.prototype.transaction = orig;
    }
    return count;
}

function sheetRows(workbook, sheetName) {
    const XLSX = context.XLSX;
    const bytes = XLSX.write(workbook, {bookType: 'xlsx', type: 'array'});
    const parsed = XLSX.read(bytes, {type: 'array'});
    return copy(XLSX.utils.sheet_to_json(parsed.Sheets[sheetName], {header: 1, defval: null}));
}

await check('exports interests, photos, doumail, and doulists with exact worksheet names, ordering, and edge-case handling', async () => {
    context.location = {search: '?505'};
    const storage = new Storage(505);
    await storage.local.open();

    // Interests across types/statuses, including podcasts and malformed row
    await storage.local.interest.bulkPut([
        {
            id: 10, subject: 1001, type: 'movie', status: 'done', version: 1,
            interest: {
                subject: {title: 'Movie Early', card_subtitle: '2020', rating: {value: 7.5}, url: 'https://movie.douban.com/subject/1001/'},
                tags: ['科幻', '动作'], rating: {value: 4}, comment: 'Nice', create_time: '2024-01-01 10:00:00', is_private: false,
            },
        },
        {
            id: 20, subject: 1002, type: 'movie', status: 'done', version: 1,
            interest: {
                subject: {title: 'Movie Late', card_subtitle: '2025', rating: {value: 9.15}, url: 'https://movie.douban.com/subject/1002/'},
                tags: ['悬疑'], rating: {value: 5}, comment: 'Great', create_time: '2025-05-05 10:00:00', is_private: true,
            },
        },
        {
            id: 25, subject: 1003, type: 'movie', status: 'done', version: 1,
            interest: null,
        },
        {
            id: 30, subject: 2001, type: 'book', status: 'mark', version: 1,
            interest: {
                subject: {title: 'Book One', card_subtitle: 'Author', rating: null, null_rating_reason: '暂无评分', url: 'https://book.douban.com/subject/2001/'},
                tags: [], rating: null, comment: '', create_time: '2025-02-01', is_private: false,
            },
        },
        {
            id: 40, subject: 3001, type: 'podcast', status: 'done', version: 1,
            interest: {
                subject: {title: 'Podcast Listened Only', card_subtitle: '', rating: {value: 8.0}, url: 'https://www.douban.com/podcast/3001/'},
                tags: [], rating: {value: 4}, comment: 'Listened', create_time: '2025-01-10', subscribed: false, is_private: false,
            },
        },
        {
            id: 41, subject: 3002, type: 'podcast', status: 'done', version: 1,
            interest: {
                subject: {title: 'Podcast Listened+Sub', card_subtitle: '', rating: {value: 8.8}, url: 'https://www.douban.com/podcast/3002/'},
                tags: ['商业'], rating: {value: 5}, comment: 'Subbed too', create_time: '2025-01-15', subscribe_time: '2025-03-01', subscribed: true, is_private: false,
            },
        },
        {
            id: 42, subject: 3003, type: 'podcast', status: 'mark', version: 1,
            interest: {
                subject: {title: 'Podcast Marked Same Time Higher ID', card_subtitle: '', rating: {value: 9.0}, url: 'https://www.douban.com/podcast/3003/'},
                tags: [], rating: null, comment: '', create_time: '2025-03-01', subscribed: true, is_private: false,
            },
        },
        {
            id: 39, subject: 3004, type: 'podcast', status: 'mark', version: 1,
            interest: {
                subject: {title: 'Podcast Marked Newer', card_subtitle: '', rating: {value: 7.2}, url: 'https://www.douban.com/podcast/3004/'},
                tags: [], rating: null, comment: '', create_time: '2025-04-01', subscribed: true, is_private: false,
            },
        },
    ]);

    // Albums and photos (including malformed album, orphan photo, and missing photo payload)
    await storage.local.album.bulkPut([
        {id: 2, version: 1, album: {title: 'Album Two', url: 'https://www.douban.com/photos/album/2/', description: 'Desc 2', create_time: '2025-02-02'}},
        {id: 1, version: 1, album: {title: 'Album One', url: 'https://www.douban.com/photos/album/1/', description: 'Desc 1', create_time: '2025-01-01'}},
        {id: 3, version: 1, album: null},
    ]);
    await storage.local.photo.bulkPut([
        {id: 102, album: 1, version: 1, photo: {description: 'Photo 1B', url: 'https://img/1b.jpg'}},
        {id: 101, album: 1, version: 1, photo: {description: 'Photo 1A', url: 'https://img/1a.jpg'}},
        {id: 201, album: 2, version: 1, photo: null},
        {id: 301, album: 3, version: 1, photo: {description: 'Skipped album photo', url: 'https://img/3.jpg'}},
        {id: 999, album: 999, version: 1, photo: {description: 'Orphan photo', url: 'https://img/orphan.jpg'}},
    ]);

    // Doumail contacts and messages (including rank ordering and orphan message)
    await storage.local.doumailContact.bulkPut([
        {id: 10, rank: 1, url: 'https://www.douban.com/people/alice/', contact: {name: 'Alice'}},
        {id: 20, rank: 5, url: 'https://www.douban.com/people/bob/', contact: {name: 'Bob'}},
        {id: 30, rank: 3, url: 'https://www.douban.com/people/anon/', contact: {}},
    ]);
    await storage.local.doumail.bulkPut([
        {id: 202, contact: 20, sender: {name: 'Bob'}, datetime: '2025-02-02', content: 'Second from Bob'},
        {id: 201, contact: 20, sender: {name: 'Me'}, datetime: '2025-02-01', content: 'First to Bob'},
        {id: 101, contact: 10, sender: {name: 'Alice'}, datetime: '2025-01-01', content: 'Hi from Alice'},
        {id: 999, contact: 999, sender: {name: 'Ghost'}, datetime: '2025-01-01', content: 'Orphan mail'},
    ]);

    // Doulists and items (owned + following, malformed doulist/item, orphan item)
    await storage.local.doulist.bulkPut([
        {id: 2, type: 'owned', version: 1, doulist: {title: 'Owned 2', url: 'https://www.douban.com/doulist/2/', desc: 'D2', create_time: '2025-01-02', update_time: '2025-02-02'}},
        {id: 1, type: 'owned', version: 1, doulist: {title: 'Owned 1', url: 'https://www.douban.com/doulist/1/', desc: 'D1', create_time: '2025-01-01', update_time: '2025-02-01'}},
        {id: 3, type: 'owned', version: 1, doulist: null},
        {id: 4, type: 'following', version: 1, doulist: {title: 'Followed 1', url: 'https://www.douban.com/doulist/4/', desc: 'D4', create_time: '2025-03-01', update_time: '2025-03-02'}},
        {id: 5, type: 'other', version: 1, doulist: {title: 'Other Type', url: 'https://www.douban.com/doulist/5/', desc: '', create_time: '', update_time: ''}},
    ]);
    await storage.local.doulistItem.bulkPut([
        {id: 12, doulist: 1, version: 1, item: {title: 'Item 1B', url: 'https://i/1b', source: '电影', comment: 'C1B'}},
        {id: 11, doulist: 1, version: 1, item: {title: 'Item 1A', url: 'https://i/1a', source: '电影', comment: 'C1A'}},
        {id: 13, doulist: 1, version: 1, item: null},
        {id: 41, doulist: 4, version: 1, item: {title: 'Item 4A', url: 'https://i/4a', source: '图书', comment: 'C4A'}},
        {id: 31, doulist: 3, version: 1, item: {title: 'Skipped doulist item', url: 'https://i/3a', source: '', comment: ''}},
        {id: 99, doulist: 999, version: 1, item: {title: 'Orphan item', url: 'https://i/orphan', source: '', comment: ''}},
    ]);

    const exporter = new Exporter();
    const txCount = await countTransactions(async () => {
        await exporter.exportInterest(storage);
        await exporter.exportPhoto(storage);
        await exporter.exportDoumail(storage);
        await exporter.exportDoulist(storage);
    });
    assert.equal(txCount, 4, `expected 4 read-only IDB transactions (1 per export method), got ${txCount}`);

    assert.deepEqual(copy(exporter.workbook.SheetNames), [
        '看过', '在看', '想看',
        '听过', '在听', '想听',
        '读过', '在读', '想读',
        '玩过', '在玩', '想玩',
        '看过的舞台剧', '想看的舞台剧',
        '听过的播客', '订阅的播客',
        '相册', '豆邮', '创建的豆列', '收藏的豆列',
    ]);

    // Interest: movie/done descending by id, skipping malformed row 25
    assert.deepEqual(sheetRows(exporter.workbook, '看过'), [
        ['标题', '简介', '豆瓣评分', '链接', '创建时间', '我的评分', '标签', '评论', '可见性'],
        ['Movie Late', '2025', '9.2', 'https://movie.douban.com/subject/1002/', '2025-05-05 10:00:00', 5, '悬疑', 'Great', 'private'],
        ['Movie Early', '2020', '7.5', 'https://movie.douban.com/subject/1001/', '2024-01-01 10:00:00', 4, '科幻,动作', 'Nice', 'public'],
    ]);

    // Interest: book/mark with null_rating_reason
    assert.deepEqual(sheetRows(exporter.workbook, '想读'), [
        ['标题', '简介', '豆瓣评分', '链接', '创建时间', '我的评分', '标签', '评论', '可见性'],
        ['Book One', 'Author', '暂无评分', 'https://book.douban.com/subject/2001/', '2025-02-01', '', '', '', 'public'],
    ]);

    // Interest: podcast/done descending by id
    assert.deepEqual(sheetRows(exporter.workbook, '听过的播客'), [
        ['标题', '简介', '豆瓣评分', '链接', '创建时间', '我的评分', '标签', '评论', '可见性'],
        ['Podcast Listened+Sub', '', '8.8', 'https://www.douban.com/podcast/3002/', '2025-01-15', 5, '商业', 'Subbed too', 'public'],
        ['Podcast Listened Only', '', '8.0', 'https://www.douban.com/podcast/3001/', '2025-01-10', 4, '', 'Listened', 'public'],
    ]);

    // Interest: podcast/mark merged with subscribed podcast/done, sorted by time desc then id desc
    assert.deepEqual(sheetRows(exporter.workbook, '订阅的播客'), [
        ['标题', '简介', '豆瓣评分', '链接', '创建时间', '我的评分', '标签', '评论', '可见性'],
        ['Podcast Marked Newer', '', '7.2', 'https://www.douban.com/podcast/3004/', '2025-04-01', '', '', '', 'public'],
        ['Podcast Marked Same Time Higher ID', '', '9.0', 'https://www.douban.com/podcast/3003/', '2025-03-01', '', '', '', 'public'],
        ['Podcast Listened+Sub', '', '8.8', 'https://www.douban.com/podcast/3002/', '2025-03-01', 5, '商业', 'Subbed too', 'public'],
    ]);

    // Photo: albums ascending by id, photos ascending by id, orphan and malformed album skipped
    assert.deepEqual(sheetRows(exporter.workbook, '相册'), [
        ['相册名称', '相册链接', '相册描述', '相册创建时间', '照片描述', '照片链接'],
        ['Album One', 'https://www.douban.com/photos/album/1/', 'Desc 1', '2025-01-01', null, null],
        [null, null, null, null, 'Photo 1A', 'https://img/1a.jpg'],
        [null, null, null, null, 'Photo 1B', 'https://img/1b.jpg'],
        ['Album Two', 'https://www.douban.com/photos/album/2/', 'Desc 2', '2025-02-02', null, null],
        [null, null, null, null, '', ''],
    ]);

    // Doumail: contacts descending by rank, messages ascending by id, orphan skipped
    assert.deepEqual(sheetRows(exporter.workbook, '豆邮'), [
        ['用户', '链接', '发件人', '发送时间', '正文'],
        ['Bob', 'https://www.douban.com/people/bob/', null, null, null],
        [null, null, 'Me', '2025-02-01', 'First to Bob'],
        [null, null, 'Bob', '2025-02-02', 'Second from Bob'],
        ['未知用户', 'https://www.douban.com/people/anon/', null, null, null],
        ['Alice', 'https://www.douban.com/people/alice/', null, null, null],
        [null, null, 'Alice', '2025-01-01', 'Hi from Alice'],
    ]);

    // Doulists: owned & following ascending by id, items ascending by id, malformed/orphan skipped
    assert.deepEqual(sheetRows(exporter.workbook, '创建的豆列'), [
        ['豆列名称', '豆列链接', '豆列简介', '豆列创建时间', '豆列更新时间', '内容名称', '内容链接', '来源', '评语'],
        ['Owned 1', 'https://www.douban.com/doulist/1/', 'D1', '2025-01-01', '2025-02-01', null, null, null, null],
        [null, null, null, null, null, 'Item 1A', 'https://i/1a', '电影', 'C1A'],
        [null, null, null, null, null, 'Item 1B', 'https://i/1b', '电影', 'C1B'],
        ['Owned 2', 'https://www.douban.com/doulist/2/', 'D2', '2025-01-02', '2025-02-02', null, null, null, null],
    ]);
    assert.deepEqual(sheetRows(exporter.workbook, '收藏的豆列'), [
        ['豆列名称', '豆列链接', '豆列简介', '豆列创建时间', '豆列更新时间', '内容名称', '内容链接', '来源', '评语'],
        ['Followed 1', 'https://www.douban.com/doulist/4/', 'D4', '2025-03-01', '2025-03-02', null, null, null, null],
        [null, null, null, null, null, 'Item 4A', 'https://i/4a', '图书', 'C4A'],
    ]);

    storage.local.close();
});

await check('Exporter.export keeps IndexedDB transactions constant even with many parent records', async () => {
    context.location = {search: '?506'};
    const storage = new Storage(506);
    await storage.local.open();

    const albums = [];
    const photos = [];
    const contacts = [];
    const doumails = [];
    const doulists = [];
    const doulistItems = [];
    for (let i = 1; i <= 30; i++) {
        albums.push({id: i, version: 1, album: {title: `A${i}`, url: '', description: '', create_time: ''}});
        photos.push({id: i * 10, album: i, version: 1, photo: {description: `P${i}`, url: ''}});
        contacts.push({id: i, rank: i, url: '', contact: {name: `C${i}`}});
        doumails.push({id: i * 10, contact: i, sender: {name: `C${i}`}, datetime: '', content: `M${i}`});
        doulists.push({id: i, type: i % 2 === 0 ? 'owned' : 'following', version: 1, doulist: {title: `D${i}`, url: '', desc: '', create_time: '', update_time: ''}});
        doulistItems.push({id: i * 10, doulist: i, version: 1, item: {title: `I${i}`, url: '', source: '', comment: ''}});
    }
    await storage.local.album.bulkPut(albums);
    await storage.local.photo.bulkPut(photos);
    await storage.local.doumailContact.bulkPut(contacts);
    await storage.local.doumail.bulkPut(doumails);
    await storage.local.doulist.bulkPut(doulists);
    await storage.local.doulistItem.bulkPut(doulistItems);
    storage.local.close();

    const exporter = new Exporter();
    const txCount = await countTransactions(() => exporter.export(['Interest', 'Photo', 'Doumail', 'Doulist']));
    assert.ok(txCount <= 6, `expected constant bounded IDB transactions (<= 6), got ${txCount}`);
    assert.equal(exporter.workbook.SheetNames.length, 20);
});

await check('exportInterest preserves fallback when mock storage omits toArray()', async () => {
    const exporter = new Exporter();
    const rowsByKey = {
        'movie/done': [{id: 2, interest: {subject: {title: 'Fallback Movie', rating: {value: 8.4}}}}],
        'podcast/done': [{id: 3, interest: {subscribed: true, subscribe_time: '2025-01-02', subject: {title: 'Fallback Pod Done'}}}],
        'podcast/mark': [{id: 4, interest: {subscribed: true, create_time: '2025-01-03', subject: {title: 'Fallback Pod Mark'}}}],
    };
    await exporter.exportInterest({
        local: {
            interest: {
                where: ({type, status}) => ({
                    reverse: () => ({
                        each: async cb => {
                            for (const row of (rowsByKey[`${type}/${status}`] || [])) cb(row);
                        },
                    }),
                }),
            },
        },
    });
    assert.equal(sheetRows(exporter.workbook, '看过')[1][0], 'Fallback Movie');
    assert.deepEqual(
        sheetRows(exporter.workbook, '订阅的播客').slice(1).map(r => r[0]),
        ['Fallback Pod Mark', 'Fallback Pod Done'],
    );
});

console.log(`exporter bulk-read regression: ${checks} cases passed`);
