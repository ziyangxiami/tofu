'use strict';
import Dexie from './vendor/dexie.js';
import { importFromObject, exportToObject } from './vendor/IDBExportImport.js';
import * as fflate from './vendor/fflate.js';

const DB_NAME = 'tofu';

// Each task owns these tables. Related parents/children publish together; the
// shared version store is updated only at that task's keys.
const SNAPSHOT_TABLES = {
    Annotation: ['annotation'], Blacklist: ['blacklist'], Board: ['board'],
    Doulist: ['doulist', 'doulistItem'], Doumail: ['doumail', 'doumailContact'],
    Follower: ['follower'], Following: ['following'], Interest: ['interest'],
    Note: ['note'], Photo: ['album', 'photo'], Review: ['review'], Status: ['status'],
};

const SCHEMA_GLOBAL = [
    null,
    {
        account: 'userId, userSymbol',
        job: '++id, userId, userSymbol',
    },
];

const SCHEMA_LOCAL = [
    null,
    {
        status: 'id',
        following: '++id, version',
        follower: '++id, version',
        blacklist: '++id, version',
        review: 'id, type, [type+version]',
        note: 'id, version',
        interest: 'id, &subject, [type+status], [type+status+version]',
        album: 'id, version',
        photo: 'id, album, [album+version]',
        doulist: 'id, type, [type+version]',
        doulistItem: 'id, doulist, [doulist+version]',
        doumail: 'id, contact',
        doumailContact: 'id, rank',
        version: 'table, version',
    },
    {
        files: '++id, &url',
    },
    {
        annotation: 'id, subject, [subject+version]',
    },
    {
        board: 'id',
    },
    {
        note: 'id, version, [sortTime+id]',
        interest: 'id, &subject, [type+status], [type+status+version], [podcastSub+podcastSortTime+id]',
    },
];

function computeNoteSortTime(note) {
    return String(note?.create_time || '');
}

function applyNoteIndexFields(row) {
    if (!row || typeof row !== 'object') return;
    row.sortTime = computeNoteSortTime(row.note);
}

function isSubscribedPodcast(type, status, interest) {
    return type === 'podcast' && (status === 'mark' || Boolean(interest?.subscribed));
}

function computePodcastSortTime(interest) {
    return String(interest?.subscribe_time || interest?.create_time || '');
}

function applyInterestIndexFields(row) {
    if (!row || typeof row !== 'object') return;
    if (isSubscribedPodcast(row.type, row.status, row.interest)) {
        row.podcastSub = 1;
        row.podcastSortTime = computePodcastSortTime(row.interest);
    } else {
        delete row.podcastSub;
        delete row.podcastSortTime;
    }
}

function registerLocalIndexHooks(db) {
    db.note.hook('creating', (primKey, obj) => {
        applyNoteIndexFields(obj);
    });
    db.note.hook('updating', (modifications, primKey, obj) => {
        const nextNote = Object.prototype.hasOwnProperty.call(modifications, 'note')
            ? modifications.note
            : obj.note;
        const createTime = Object.prototype.hasOwnProperty.call(modifications, 'note.create_time')
            ? modifications['note.create_time']
            : nextNote?.create_time;
        return { sortTime: String(createTime || '') };
    });
    db.interest.hook('creating', (primKey, obj) => {
        applyInterestIndexFields(obj);
    });
    db.interest.hook('updating', (modifications, primKey, obj) => {
        const nextType = Object.prototype.hasOwnProperty.call(modifications, 'type')
            ? modifications.type
            : obj.type;
        const nextStatus = Object.prototype.hasOwnProperty.call(modifications, 'status')
            ? modifications.status
            : obj.status;
        const baseInterest = Object.prototype.hasOwnProperty.call(modifications, 'interest')
            ? modifications.interest
            : obj.interest;
        const subscribed = Object.prototype.hasOwnProperty.call(modifications, 'interest.subscribed')
            ? modifications['interest.subscribed']
            : baseInterest?.subscribed;
        const subscribeTime = Object.prototype.hasOwnProperty.call(modifications, 'interest.subscribe_time')
            ? modifications['interest.subscribe_time']
            : baseInterest?.subscribe_time;
        const createTime = Object.prototype.hasOwnProperty.call(modifications, 'interest.create_time')
            ? modifications['interest.create_time']
            : baseInterest?.create_time;
        if (isSubscribedPodcast(nextType, nextStatus, { subscribed })) {
            return {
                podcastSub: 1,
                podcastSortTime: String(subscribeTime || createTime || ''),
            };
        }
        return {
            podcastSub: undefined,
            podcastSortTime: undefined,
        };
    });
}

async function backfillLocalIndexes(db) {
    await db.transaction('rw', db.note, db.interest, async () => {
        await db.note.toCollection().modify(row => {
            applyNoteIndexFields(row);
        });
        await db.interest.toCollection().modify(row => {
            applyInterestIndexFields(row);
        });
    });
}


/**
 * Class Storage
 */
export default class Storage {
    static isDumping = false;
    static isRestoring = false;

    constructor(userId = null) {
        this.userId = userId;
    }

    get global() {
        if (!this._global) {
            let db = this._global = new Dexie(DB_NAME);
            for (let i = 1; i < SCHEMA_GLOBAL.length; i ++) {
                db.version(i).stores(SCHEMA_GLOBAL[i]);
            }
        }
        return this._global;
    }

    get local() {
        if (!this._local) {
            if (!this.userId) {
                throw new Error('No local storage');
            }
            this._local = this.getLocalDb(this.userId);
        }
        return this._local;
    }

    getLocalDb(userId) {
        return this.getNamedLocalDb(`${DB_NAME}[${userId}]`);
    }

    getNamedLocalDb(name) {
        let db = new Dexie(name);
        for (let i = 1; i < SCHEMA_LOCAL.length; i ++) {
            let version = db.version(i).stores(SCHEMA_LOCAL[i]);
            if (i === 5) {
                version.upgrade(async tx => {
                    await tx.table('note').toCollection().modify(row => {
                        applyNoteIndexFields(row);
                    });
                    await tx.table('interest').toCollection().modify(row => {
                        applyInterestIndexFields(row);
                    });
                });
            }
        }
        registerLocalIndexHooks(db);
        return db;
    }

    async createTaskSnapshot(jobId, taskType, {reuseExisting = true} = {}) {
        const tableNames = SNAPSHOT_TABLES[taskType];
        if (!tableNames) return null; // Files cache and migrations use published data.
        if (!Number.isSafeInteger(jobId) || jobId <= 0) throw new Error('Invalid backup version');
        const live = this.local;
        const receiptKey = '__snapshot_commit:' + taskType;
        const receipt = await live.table('version').get(receiptKey);
        if (receipt?.version === jobId) {
            return {published: true, result: receipt.result, publishedAt: receipt.publishedAt, close: async () => {
                try { await this.deleteTaskStages(this.userId, taskType); } catch (_) {}
            }};
        }
        const stageName = `${DB_NAME}-stage[${this.userId}:${jobId}:${taskType}]`;
        const stage = this.getNamedLocalDb(stageName);
        const stateKey = '__snapshot_state';
        const versionKey = taskType === 'Doumail' ? null : taskType.toLowerCase();
        let fresh = false;
        let resetCheckpointRequired = false;
        try {
            await stage.open();
            const state = await stage.table('version').get(stateKey);
            resetCheckpointRequired = state?.resetCheckpointRequired !== false;
            if (!reuseExisting || !state?.ready || state.jobId !== jobId || state.taskType !== taskType) {
                fresh = true;
                resetCheckpointRequired = true;
                const rows = {};
                let version;
                await live.transaction('r', [...tableNames.map(name => live.table(name)), live.table('version')], async () => {
                    for (const name of tableNames) rows[name] = await live.table(name).toArray();
                    if (versionKey) version = await live.table('version').get(versionKey);
                });
                // All baseline rows and the ready marker are one transaction.
                // Interrupted initialization cannot be mistaken for a full copy.
                await stage.transaction('rw', [...tableNames.map(name => stage.table(name)), stage.table('version')], async () => {
                    for (const name of tableNames) {
                        await stage.table(name).clear();
                        if (rows[name].length) await stage.table(name).bulkAdd(rows[name]);
                    }
                    await stage.table('version').clear();
                    if (version) await stage.table('version').put(version);
                    await stage.table('version').put({table: stateKey, ready: true, jobId, taskType,
                        resetCheckpointRequired: true});
                });
            }
        } catch (error) {
            stage.close();
            throw error;
        }
        let published = false;
        const owner = this;
        return {
            database: stage, fresh, resetCheckpointRequired, published: false,
            async acknowledgeCheckpointReset() {
                // Called only after the cleared task checkpoint is durably saved
                // in service state. Until then every worker restart must clear it.
                await stage.table('version').update(stateKey, {resetCheckpointRequired: false});
            },
            async commit(result) {
                const rows = {};
                let version;
                const publishedAt = Date.now();
                await stage.transaction('r', [...tableNames.map(name => stage.table(name)), stage.table('version')], async () => {
                    for (const name of tableNames) rows[name] = await stage.table(name).toArray();
                    if (versionKey) version = await stage.table('version').get(versionKey);
                });
                // No network or cross-database awaits inside this transaction.
                // Failed writes roll back data, version markers and the receipt.
                await live.transaction('rw', [...tableNames.map(name => live.table(name)), live.table('version')], async () => {
                    for (const name of tableNames) {
                        await live.table(name).clear();
                        if (rows[name].length) await live.table(name).bulkAdd(rows[name]);
                    }
                    if (versionKey) {
                        if (version) await live.table('version').put(version);
                        else await live.table('version').delete(versionKey);
                    }
                    await live.table('version').put({table: receiptKey, version: jobId, result, publishedAt});
                });
                published = true;
                return publishedAt;
            },
            async close() {
                stage.close();
                if (published) {
                    // Cleanup is not part of publication. A cleanup failure must
                    // never turn an already committed backup into a failed task.
                    try { await owner.deleteTaskStages(owner.userId, taskType); } catch (_) {}
                }
            },
        };
    }

    async deleteTaskStages(userId, taskType = null, jobId = null) {
        for (const name of await Dexie.getDatabaseNames()) {
            const match = /^tofu-stage\[(\d+):(\d+):([A-Za-z]+)\]$/.exec(name);
            if (match && match[1] === String(userId) &&
                (!taskType || match[3] === taskType) &&
                (!jobId || match[2] === String(jobId))) {
                await Dexie.delete(name);
            }
        }
    }

    async markAccountPublished(userId, publishedAt) {
        if (!Number.isFinite(publishedAt) || publishedAt <= 0) return;
        this._accountUpdateChain = (this._accountUpdateChain || Promise.resolve()).catch(() => {}).then(async () => {
            await this.global.open();
            try {
                await this.global.transaction('rw', this.global.account, async () => {
                    const account = await this.global.account.get({userId});
                    if (account && (!account.updated || account.updated < publishedAt)) {
                        await this.global.account.update(userId, {updated: publishedAt});
                    }
                });
            } finally {
                this.global.close();
            }
        });
        await this._accountUpdateChain;
    }

    async drop(userId) {
        try {
            // Deleting an account includes its unpublished private copies.
            await this.deleteTaskStages(userId);
        } catch (_) {
            return false;
        }
        let localDbName = `${DB_NAME}[${userId}]`;
        if (await Dexie.exists(localDbName)) {
            try {
                await Dexie.delete(localDbName);
            } catch (e) {
                return false;
            }
        }
        return await this.global.account.where({
            userId: parseInt(userId)
        }).delete() > 0;
    }

    async reserveJobIds(version) {
        if (!Number.isSafeInteger(version) || version <= 0) return;
        await this.global.transaction('rw', this.global.job, async () => {
            const lastJob = await this.global.job.orderBy('id').last();
            if (lastJob && lastJob.id >= version) return;
            // Imported rows retain their version numbers. Advance the IndexedDB
            // key generator without restoring runnable jobs or replacing history.
            await this.global.job.add({id: version});
            await this.global.job.delete(version);
        });
    }

    async dump(onProgress) {
        if (this.constructor.isRestoring) {
            throw '正在恢复数据库';
        }
        if (this.constructor.isDumping) {
            throw '正在备份数据库';
        }
        this.constructor.isDumping = true;

        try {
            var backupData = {};
            var dbFiles = [];

            const databases = (await Dexie.getDatabaseNames())
                .filter(name => name === DB_NAME || /^tofu\[\d+\]$/.test(name));
            const total = databases.length;
            var completed = 1;
            for (let database of databases) {
                if (database != DB_NAME) {
                    dbFiles.push(database);
                }
                let db = new Dexie(database);
                let data;
                try {
                    await db.open();
                    data = await new Promise((resolve, reject) => {
                        exportToObject(db.backendDB(), (error, exportObject) => {
                            if (error) {
                                reject(error);
                            } else {
                                resolve(exportObject);
                            }
                        });
                    });
                } finally {
                    db.close();
                }
                if (database === DB_NAME) {
                    // Portable archives need profile metadata and the version
                    // sequence, never login cookies or resumable task sessions.
                    if (Array.isArray(data.account)) data.account = data.account.map(account => {
                        const {cookies, session, _session, ...profile} = account; return profile;
                    });
                    if (Array.isArray(data.job)) data.job = data.job.map(({id, userId, created}) => ({id, userId, created}));
                }
                backupData[database + '.json'] = fflate.strToU8(JSON.stringify(data));
                onProgress(completed ++ / total);
            }
            backupData['database.json'] = fflate.strToU8(JSON.stringify({
                'global': { 'version': SCHEMA_GLOBAL.length },
                'local': {
                    'version': SCHEMA_LOCAL.length,
                    'files': dbFiles
                }
            }));

            return await new Promise((resolve, reject) => {
                fflate.zip(backupData, (error, data) => {
                    if (error) {
                        reject(error);
                    } else {
                        resolve(data);
                    }
                })
            });
        } finally {
            this.constructor.isDumping = false;
        }
    }

    async restore(zipBuffer, onProgress) {
        if (this.constructor.isRestoring) {
            throw '正在恢复数据库';
        }
        if (this.constructor.isDumping) {
            throw '正在备份数据库';
        }
        this.constructor.isRestoring = true;

        const globalDbFilename = `${DB_NAME}.json`;

        try {
            var successes = [];
            var failures = [];
            const unzippedFiles = await new Promise((resolve, reject) => {
                fflate.unzip(zipBuffer, {
                    filter(file) {
                        return file.name === 'database.json' ||
                            file.name === globalDbFilename ||
                            /^tofu\[\d+\]\.json$/.test(file.name);
                    }
                }, (error, data) => {
                    if (error) {
                        reject(error);
                    } else {
                        resolve(data);
                    }
                });
            });
            var unzippedFile = unzippedFiles['database.json'];
            delete unzippedFiles['database.json'];
            if (!unzippedFile) throw '压缩包内未找到数据库信息';

            let dbMeta = JSON.parse(fflate.strFromU8(unzippedFile));
            const localVersion = dbMeta?.local?.version;
            if (dbMeta?.global?.version != SCHEMA_GLOBAL.length ||
                !(localVersion >= 5 && localVersion <= SCHEMA_LOCAL.length && Number.isInteger(Number(localVersion))) ||
                !Array.isArray(dbMeta.local.files)) {
                throw '数据库版本不一致';
            };

            var completed = 1;
            const total = dbMeta.local.files.length + 2;
            onProgress(completed ++ / total);

            unzippedFile = unzippedFiles[globalDbFilename];
            delete unzippedFiles[globalDbFilename];
            if (!unzippedFile) throw `压缩包缺失文件："${globalDbFilename}"`;
            let globalDb = JSON.parse(fflate.strFromU8(unzippedFile));
            if (!Array.isArray(globalDb?.account) || (globalDb.job !== undefined && !Array.isArray(globalDb.job))) throw new Error('备份账号目录格式错误');
            onProgress(completed ++ / total);

            await this.global.open();
            try {
                let maxVersion = 0;
                for (const job of globalDb.job || []) {
                    if (Number.isSafeInteger(job.id) && job.id > maxVersion) maxVersion = job.id;
                }
                await this.reserveJobIds(maxVersion);
                const knownLocalTables = new Set(SCHEMA_LOCAL.slice(1).flatMap(schema => Object.keys(schema)));
                for (const account of globalDb.account) {
                    const dbName = `${DB_NAME}[${account?.userId}]`;
                    const dbFilename = dbName + '.json';
                    let localDb;
                    let createdLocalDb = false;
                    try {
                        if (!Number.isSafeInteger(account?.userId) || account.userId <= 0) throw new Error('备份账号 ID 无效');
                        if (await this.global.account.get({userId: account.userId})) throw new Error('数据库已存在，未覆盖本地内容');
                        const dbFile = Object.prototype.hasOwnProperty.call(unzippedFiles, dbFilename) ? unzippedFiles[dbFilename] : undefined;
                        delete unzippedFiles[dbFilename];
                        if (!dbFile) throw new Error('数据库文件缺失');
                        const localData = JSON.parse(fflate.strFromU8(dbFile));
                        if (!localData || Array.isArray(localData) || typeof localData !== 'object') throw new Error('数据库内容格式错误');
                        const tableKeys = Object.keys(localData);
                        if (tableKeys.length > 0 && !tableKeys.some(key => knownLocalTables.has(key))) {
                            throw new Error('数据库不包含可识别的豆伴数据表');
                        }
                        for (const rows of Object.values(localData)) {
                            if (!Array.isArray(rows)) continue;
                            for (const row of rows) {
                                if (Number.isSafeInteger(row?.version) && row.version > maxVersion) maxVersion = row.version;
                            }
                        }
                        await this.reserveJobIds(maxVersion);
                        if (typeof Dexie.exists === 'function' && await Dexie.exists(dbName)) {
                            throw new Error('本地备份数据库已存在，未覆盖本地内容');
                        }
                        localDb = this.getLocalDb(account.userId);
                        await localDb.open();
                        createdLocalDb = true;
                        await new Promise((resolve, reject) => {
                            importFromObject(localDb.backendDB(), localData, error => error ? reject(error) : resolve());
                        });
                        if (typeof localDb.transaction === 'function' && localDb.note && localDb.interest) {
                            await backfillLocalIndexes(localDb);
                        }
                        const {cookies, session, _session, ...profile} = account;
                        await this.global.account.put(profile);
                        createdLocalDb = false;
                        successes.push({database: dbName, filename: dbFilename});
                    } catch (error) {
                        localDb?.close();
                        localDb = null;
                        if (createdLocalDb && typeof Dexie.delete === 'function') {
                            try { await Dexie.delete(dbName); } catch (_) {}
                        }
                        failures.push({database: dbName, filename: dbFilename, error: error?.message || String(error)});
                    } finally {
                        localDb?.close();
                        onProgress(completed++ / (globalDb.account.length + 2));
                    }
                }
            } finally {
                this.global.close();
            }

            return {
                'successes': successes,
                'failures': failures
            };
        } finally {
            this.constructor.isRestoring = false;
        }
    }
}
