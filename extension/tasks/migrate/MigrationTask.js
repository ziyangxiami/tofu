import Task from '../../services/Task.js';
import TaskError from '../../services/TaskError.js';

export function validId(value) {
    const text = String(value ?? '');
    if (!/^[1-9]\d*$/.test(text) || !Number.isSafeInteger(Number(text))) {
        throw new TaskError('迁移数据缺少有效 ID');
    }
    return Number(text);
}

export function countVersionRows(table, version) {
    if (table.schema?.idxByName?.version && typeof table.where === 'function') {
        return table.where('version').equals(version).count();
    }
    return table.filter(row => row.version === version).count();
}

export function hasFailure(result) {
    return !result || typeof result !== 'object' || !!result.error || !!result.err ||
        result.result === false || (result.r !== undefined && result.r !== 0) ||
        (result.code !== undefined && result.code !== 0 && result.code !== '0');
}

export function acknowledged(result) {
    return !hasFailure(result) && (result.r === 0 || result.result === true || result.result === 1);
}

export function published(result, kind) {
    if (hasFailure(result)) return false;
    const id = result[`${kind}_id`] ?? result.id;
    if (/^[1-9]\d*$/.test(String(id ?? ''))) return true;
    try {
        const url = new URL(result.url || result[`${kind}_url`]);
        return url.protocol === 'https:' && (url.hostname === 'douban.com' || url.hostname.endsWith('.douban.com')) &&
            new RegExp(`^/${kind}/[1-9]\\d*(?:/|$)`).test(url.pathname);
    } catch (_) { return false; }
}

export async function responseJSON(response) {
    if (response.status < 200 || response.status >= 300) {
        throw new TaskError(`迁移请求失败（HTTP ${response.status}），请检查目标账号后人工核对结果。`);
    }
    try { return await response.json(); }
    catch (_) { throw new TaskError('迁移接口返回无法识别的结果，请人工核对后再处理。'); }
}

export default class MigrationTask extends Task {
    get isMigration() { return true; }

    async assertSource() {
        const source = this.storage.name?.match(/^tofu\[([1-9]\d*)\]$/)?.[1];
        const state = this.checkpoint;
        if (!state || state.kind !== 'migration-v1' || !state.receipts || validId(source) !== state.sourceUserId ||
            validId(this.session?.userId) !== state.destinationUserId || !this.session?.cookies?.ck) {
            throw new TaskError('迁移来源或当前登录账号与确认时不一致，请重新确认迁移。');
        }
        const current = await this.storage.table('version').get(this.constructor.sourceTable);
        if (!current || current.version !== state.sourceVersion) {
            throw new TaskError('来源备份版本已改变，请重新预览后创建迁移任务。');
        }
        if (typeof this.saveCheckpoint !== 'function') throw new TaskError('无法保存迁移进度，已停止。');
    }

    toJSON() {
        const json = super.toJSON();
        if (json.checkpoint && typeof json.checkpoint === 'object') {
            json.checkpoint = {...json.checkpoint, receipts: {}};
        }
        return json;
    }

    async *rows() {
        await this.assertSource();
        const state = this.checkpoint;
        if (typeof state.receipts !== 'object' || Array.isArray(state.receipts) ||
            Object.values(state.receipts).some(value => !['pending', 'confirmed'].includes(value))) {
            throw new TaskError('迁移回执损坏，已停止自动执行。');
        }
        const journalPrefix = `migrationReceipts:${state.sourceUserId}:${state.destinationUserId}:${this.constructor.sourceTable}:`;
        const versionText = String(state.sourceVersion);
        this._journalKey = `${journalPrefix}${versionText}`;
        const journals = await chrome.storage.local.get(null);
        const loadedReceipts = {};
        // A newer backup does not establish whether an older migration reached
        // the server. Pending writes block this source/destination/type across
        // all versions; confirmed receipts remain scoped to their own version.
        for (const [key, value] of Object.entries(journals)) {
            if (!key.startsWith(journalPrefix)) continue;
            const suffix = key.slice(journalPrefix.length);
            if (!suffix) throw new TaskError('迁移回执损坏，已停止自动执行。');
            const sep = suffix.indexOf(':');
            if (sep === -1) {
                // Legacy map-shaped journal: migrationReceipts:<src>:<dst>:<table>:<ver>
                if (!value || typeof value !== 'object' || Array.isArray(value) ||
                    Object.values(value).some(status => !['pending', 'confirmed'].includes(status))) {
                    throw new TaskError('迁移回执损坏，已停止自动执行。');
                }
                if (Object.values(value).includes('pending')) {
                    throw new TaskError('该来源与目标账号有迁移结果尚未确认，新备份版本也不能自动重发；请人工核对。');
                }
                if (key === this._journalKey) {
                    Object.assign(loadedReceipts, value);
                }
            } else {
                // Per-item receipt: migrationReceipts:<src>:<dst>:<table>:<ver>:<itemKey>
                const versionPart = suffix.slice(0, sep);
                const itemKey = suffix.slice(sep + 1);
                if (!versionPart || !itemKey || !['pending', 'confirmed'].includes(value)) {
                    throw new TaskError('迁移回执损坏，已停止自动执行。');
                }
                if (value === 'pending') {
                    throw new TaskError('该来源与目标账号有迁移结果尚未确认，新备份版本也不能自动重发；请人工核对。');
                }
                if (versionPart === versionText) {
                    loadedReceipts[itemKey] = value;
                }
            }
        }
        this._receipts = {...state.receipts, ...loadedReceipts};
        const pending = Object.values(this._receipts).some(value => value === 'pending');
        if (pending) throw new TaskError('上次迁移结果尚未确认，已停止自动重发；请在目标账号人工核对。');
        const table = this.storage.table(this.constructor.sourceTable);
        const sourceVersion = this.checkpoint.sourceVersion;
        const primKey = table.schema?.primKey?.keyPath || 'id';
        this.total = await countVersionRows(table, sourceVersion);
        this.completion = 0;
        let yielded = 0;
        let hasLastKey = false;
        let lastKey;
        while (yielded < this.total) {
            await this.assertSource();
            const collection = hasLastKey
                ? table.where(primKey).above(lastKey).filter(row => row.version === sourceVersion)
                : table.filter(row => row.version === sourceVersion);
            const rows = await collection.limit(100).toArray();
            if (!rows.length) throw new TaskError('来源备份内容发生变化，迁移已停止。');
            for (const row of rows) {
                yield row;
                yielded++;
            }
            lastKey = rows[rows.length - 1][primKey];
            hasLastKey = true;
        }
    }

    async writeOnce(key, operation, isSuccess) {
        await this.assertSource();
        key = String(key);
        if (!this._journalKey) {
            const state = this.checkpoint;
            this._journalKey = `migrationReceipts:${state.sourceUserId}:${state.destinationUserId}:${this.constructor.sourceTable}:${state.sourceVersion}`;
        }
        const receipts = this._receipts || (this._receipts = {...this.checkpoint.receipts});
        if (receipts[key] === 'confirmed') { this.step(); return; }
        if (receipts[key]) throw new TaskError('此条迁移结果尚未确认，已停止自动重发，请人工核对。');
        const itemKey = `${this._journalKey}:${key}`;
        receipts[key] = 'pending';
        // This must finish before any request capable of writing remotely.
        // Local storage survives the worker clearing its finished/failed Job.
        try {
            await chrome.storage.local.set({[itemKey]: 'pending'});
        } catch (error) {
            delete receipts[key];
            throw error;
        }
        const result = await operation();
        if (!isSuccess(result)) {
            throw new TaskError('迁移接口未确认成功，已停止；请在目标账号核对该条结果。');
        }
        receipts[key] = 'confirmed';
        try {
            await chrome.storage.local.set({[itemKey]: 'confirmed'});
        }
        catch (error) { receipts[key] = 'pending'; throw error; }
        this.step();
    }

    async post(url, data, referer = 'https://www.douban.com/') {
        return responseJSON(await this.fetch(url, {
            headers: {'X-Override-Referer': referer, 'X-Requested-With': 'XMLHttpRequest'},
            method: 'POST', body: data,
        }, false, 0));
    }

    form(values = {}) {
        return new URLSearchParams({ck: this.session.cookies.ck, ...values});
    }
}
