'use strict';

async function runInTransaction(storage, mode, table, fn) {
    if (typeof storage?.transaction === 'function') {
        return await storage.transaction(mode, table, fn);
    }
    return await fn();
}

function isConstraintOnlyError(error) {
    if (!error) return false;
    if (error.name === 'ConstraintError') return true;
    if (error.name === 'BulkError' && Array.isArray(error.failures) && error.failures.length > 0) {
        return error.failures.every(failure => failure?.name === 'ConstraintError');
    }
    return false;
}

/**
 * Load existing rows for a set of keys into a Map<key, row> in a single batch
 * lookup. Uses bulkGet when available for primary-key lookups, falls back to
 * where(keyField).anyOf(keys).toArray() (Dexie 2.x), and finally to table.get
 * for minimal unit-test mocks.
 */
export async function fetchRowsByKey(table, keys, keyField = 'id') {
    const map = new Map();
    if (!keys || keys.length === 0) return map;
    const uniqueKeys = [];
    const seen = new Set();
    for (const key of keys) {
        if (key === undefined || key === null || seen.has(key)) continue;
        seen.add(key);
        uniqueKeys.push(key);
    }
    if (uniqueKeys.length === 0) return map;

    if (keyField === 'id' && typeof table.bulkGet === 'function') {
        const rows = await table.bulkGet(uniqueKeys);
        for (let i = 0; i < uniqueKeys.length; i++) {
            const row = rows[i];
            if (row !== undefined && row !== null) {
                map.set(row[keyField] ?? uniqueKeys[i], row);
            }
        }
        return map;
    }

    if (typeof table.where === 'function') {
        const clause = table.where(keyField);
        if (typeof clause?.anyOf === 'function') {
            const rows = await clause.anyOf(uniqueKeys).toArray();
            for (const row of rows) {
                if (row !== undefined && row !== null) {
                    map.set(row[keyField], row);
                }
            }
            return map;
        }
    }

    const rows = await Promise.all(
        uniqueKeys.map(key => table.get(keyField === 'id' ? key : {[keyField]: key}))
    );
    for (let i = 0; i < uniqueKeys.length; i++) {
        const row = rows[i];
        if (row !== undefined && row !== null) {
            map.set(row[keyField] ?? uniqueKeys[i], row);
        }
    }
    return map;
}

/**
 * Persist a page of rows with a single bulkPut transaction.
 */
export async function bulkPutPage(storage, table, rows) {
    if (!rows || rows.length === 0) return;
    await runInTransaction(storage, 'rw', table, async () => {
        if (typeof table.bulkPut === 'function') {
            await table.bulkPut(rows);
        } else {
            for (const row of rows) {
                await table.put(row);
            }
        }
    });
}

/**
 * Deduplicate intra-page rows by keyField (keeping the first occurrence), check
 * existing keys inside one rw transaction, and insert only new rows via bulkAdd.
 * ConstraintError is ignored so existing rows retain their original data; all
 * other storage errors propagate.
 */
export async function bulkAddIgnoreExisting(storage, table, rows, {keyField = 'id'} = {}) {
    if (!rows || rows.length === 0) return 0;
    const uniqueRows = [];
    const seen = new Set();
    for (const row of rows) {
        const key = row[keyField];
        if (seen.has(key)) continue;
        seen.add(key);
        uniqueRows.push(row);
    }
    if (uniqueRows.length === 0) return 0;

    return await runInTransaction(storage, 'rw', table, async () => {
        const existing = await fetchRowsByKey(table, uniqueRows.map(row => row[keyField]), keyField);
        const newRows = uniqueRows.filter(row => !existing.has(row[keyField]));
        if (newRows.length === 0) return 0;
        if (typeof table.bulkAdd === 'function') {
            try {
                await table.bulkAdd(newRows);
            } catch (error) {
                if (!isConstraintOnlyError(error)) throw error;
            }
        } else {
            for (const row of newRows) {
                try {
                    await table.add(row);
                } catch (error) {
                    if (error?.name !== 'ConstraintError') throw error;
                }
            }
        }
        return newRows.length;
    });
}

/**
 * Read-modify-write batch upsert inside a single rw transaction.
 *
 * `buildRow(existingRow, item, existingMap)` may return:
 * - null / undefined to skip writing this item
 * - a row object to put
 * - `{row, deleteKey}` (where `deleteKey` is an old primary key to delete
 *   before `bulkPut`, e.g. when replacing primary keys on a unique index)
 */
export async function bulkUpsertPage(storage, table, items, {keyField = 'id', getKey, buildRow}) {
    if (!items || items.length === 0) return 0;
    const keys = items.map(getKey);
    const primaryKeyField =
        (typeof table?.schema?.primKey?.keyPath === 'string' && table.schema.primKey.keyPath)
            ? table.schema.primKey.keyPath
            : 'id';
    return await runInTransaction(storage, 'rw', table, async () => {
        const existingMap = await fetchRowsByKey(table, keys, keyField);
        const deleteKeySet = new Set();
        const putByPrimaryKey = new Map();
        const primaryKeyByLookupKey = new Map();
        const unkeyedPutRows = [];
        for (let i = 0; i < items.length; i++) {
            const key = keys[i];
            const result = buildRow(existingMap.get(key), items[i], existingMap);
            if (!result) continue;
            const hasEnvelope = Object.prototype.hasOwnProperty.call(result, 'row');
            const deleteKey = hasEnvelope ? result.deleteKey : null;
            const row = hasEnvelope ? result.row : result;

            if (deleteKey !== undefined && deleteKey !== null) {
                deleteKeySet.add(deleteKey);
                putByPrimaryKey.delete(deleteKey);
            }
            if (row) {
                const pk = row[primaryKeyField];
                if (pk !== undefined && pk !== null) {
                    if (primaryKeyByLookupKey.has(key)) {
                        const prevPk = primaryKeyByLookupKey.get(key);
                        if (prevPk !== pk) putByPrimaryKey.delete(prevPk);
                    }
                    putByPrimaryKey.set(pk, row);
                    primaryKeyByLookupKey.set(key, pk);
                } else {
                    unkeyedPutRows.push(row);
                }
                existingMap.set(key, row);
                if (row[keyField] !== undefined && row[keyField] !== null && row[keyField] !== key) {
                    existingMap.set(row[keyField], row);
                }
            } else if (hasEnvelope) {
                existingMap.delete(key);
                if (primaryKeyByLookupKey.has(key)) {
                    putByPrimaryKey.delete(primaryKeyByLookupKey.get(key));
                    primaryKeyByLookupKey.delete(key);
                }
            }
        }
        const deleteKeys = [...deleteKeySet];
        const putRows = [...putByPrimaryKey.values(), ...unkeyedPutRows];
        if (deleteKeys.length > 0) {
            if (typeof table.bulkDelete === 'function') {
                await table.bulkDelete(deleteKeys);
            } else {
                for (const key of deleteKeys) await table.delete(key);
            }
        }
        if (putRows.length > 0) {
            if (typeof table.bulkPut === 'function') {
                await table.bulkPut(putRows);
            } else {
                for (const row of putRows) await table.put(row);
            }
        }
        return putRows.length;
    });
}
