'use strict';
import Task from '../services/Task.js';
import TaskError from '../services/TaskError.js';
import {recordDiagnostic} from '../services/diagnostics.js';
import {pageStep, htmlPageCount, assertNotChallengePage, DOUBAN_ALLOWED_HOSTS, validateHttpsUrl} from './_validation.js';
import {fetchRowsByKey, bulkPutPage, bulkUpsertPage} from './_batch.js';


const PAGE_SIZE = 50;
const URL_DOULIST = 'https://m.douban.com/rexxar/api/v2/user/{uid}/{type}_doulists?start={start}&count=50&ck={ck}&for_mobile=1';


export default class Doulist extends Task {
    numericId(value) {
        if (!/^\d+$/.test(String(value ?? ''))) return null;
        const id = Number(value);
        return Number.isSafeInteger(id) && id > 0 ? id : null;
    }

    resolveDoulistId(doulist) {
        const directId = this.numericId(doulist?.id) ?? this.numericId(doulist?.doulist_id);
        if (directId !== null) return {id: directId, source: 'id'};
        for (const candidate of [doulist?.url, doulist?.sharing_url]) {
            let url;
            try { url = new URL(candidate); } catch (_) { continue; }
            if (['https:', 'http:'].includes(url.protocol) &&
                ['www.douban.com', 'douban.com', 'm.douban.com'].includes(url.hostname)) {
                const match = url.pathname.match(/^\/doulist\/(\d+)\/?$/);
                const id = match ? this.numericId(match[1]) : null;
                if (id !== null) return {id, source: 'url'};
            }
        }
        if (typeof doulist?.uri === 'string') {
            const uriMatch = doulist.uri.match(/^douban:\/\/douban\.com\/doulist\/(\d+)\/?(?:[?#].*)?$/);
            const id = uriMatch ? this.numericId(uriMatch[1]) : null;
            if (id !== null) return {id, source: 'url'};
        }
        return null;
    }

    doulistId(doulist) {
        return this.resolveDoulistId(doulist)?.id ?? null;
    }

    compareDoulist(l, r) {
        if (!l || !r) return false;
        if (l.desc != r.desc) return false;
        if (l.title != r.title) return false;
        if (!Array.isArray(l.tags) || !Array.isArray(r.tags)) {
            this.missingTags = (this.missingTags || 0) + 1;
        }
        const tags = value => Array.isArray(value) ? [...value].sort().join(',') : (value == null ? '' : String(value));
        if (tags(l.tags) != tags(r.tags)) return false;
        return true;
    }

    compareDoulistItem(l, r) {
        if (l.comment != r.comment) return false;
        return true;
    }

    async fetchListPage(url, type, start) {
        // Retry the same read once when HTTP 200 contradicts itself. Do not
        // skip the missing page or publish a partial snapshot as successful.
        for (let attempt = 1; attempt <= 2; attempt++) {
            const fetch = await this.fetch;
            const response = await fetch(url, {headers: {'X-Override-Referer': 'https://m.douban.com/mine/doulist'}});
            if (response.status !== 200) {
                await recordDiagnostic(this.diagnosticRunId, 'doulist.api', {
                    task: 'Doulist', listType: type, status: response.status,
                    pages: start / PAGE_SIZE + 1, attempt, reason: 'http_error',
                });
                throw new TaskError('豆瓣服务器返回错误');
            }
            assertNotChallengePage(null, '豆列接口', response.url);
            const json = await response.json();
            if (!json || json.code || !Array.isArray(json.doulists)) {
                await recordDiagnostic(this.diagnosticRunId, 'doulist.api', {
                    task: 'Doulist', listType: type, status: response.status,
                    pages: start / PAGE_SIZE + 1, attempt, reason: 'invalid_response',
                });
                throw new TaskError('豆列接口响应格式错误');
            }
            const totalText = String(json.total ?? '');
            const total = /^\d+$/.test(totalText) ? Number(totalText) : NaN;
            const validTotal = Number.isSafeInteger(total) && total >= 0;
            const emptyPage = validTotal && start < total && json.doulists.length === 0;
            await recordDiagnostic(this.diagnosticRunId, 'doulist.api', {
                task: 'Doulist', listType: type, status: response.status,
                pages: start / PAGE_SIZE + 1, attempt,
                apiTotal: validTotal ? total : undefined, apiGroups: json.doulists.length,
                reason: emptyPage ? 'empty_response' :
                    (!validTotal || (total === 0 && json.doulists.length > 0) ? 'invalid_response' : undefined),
            });
            if (!validTotal || (total === 0 && json.doulists.length > 0)) {
                throw new TaskError('豆列接口未返回有效总数或分页内容');
            }
            if (!emptyPage) return {json, total};
            if (attempt === 2) {
                throw new TaskError(`豆列接口显示共有 ${total} 个，但第 ${start / PAGE_SIZE + 1} 页连续两次为空，已保留旧备份，请稍后重试`);
            }
        }
    }

    async run() {
        let version = this.jobId;
        this.warning = null;
        this.missingTags = 0;
        let invalidListIds = 0;
        let invalidItemIds = 0;
        let savedLists = 0;
        let hasEmptyInvalidDoulist = false;
        const profileCount = value => Number.isSafeInteger(Number(value)) && Number(value) >= 0 ? Number(value) : 0;
        const totals = {
            owned: profileCount(this.targetUser.owned_doulist_count),
            following: profileCount(this.targetUser.following_doulist_count),
        };
        this.total = totals.owned + totals.following;
        if (this.total === 0) {
            // Default to 1 to allow checking via API in case count properties are absent in targetUser
            this.total = 1;
        }

        let baseURL = URL_DOULIST
            .replace('{ck}', this.session?.cookies?.ck || '')
            .replace('{uid}', this.targetUser.id);

        for (let type of ['owned', 'following']) {
            let urlWithType = baseURL.replace('{type}', type);
            let segmentTotal = null;
            for (let start = 0; segmentTotal === null || start < segmentTotal;) {
                const {json, total} = await this.fetchListPage(urlWithType.replace('{start}', start), type, start);
                totals[type] = segmentTotal = total;
                this.total = totals.owned + totals.following;
                const step = pageStep(json, start, PAGE_SIZE, total);
                const pageDoulistIds = [];
                for (let doulist of json.doulists) {
                    const id = this.doulistId(doulist);
                    if (id !== null) pageDoulistIds.push(id);
                }
                const existingDoulists = await fetchRowsByKey(this.storage.doulist, pageDoulistIds, 'id');
                const pageDoulistRows = [];
                let typeIndex = 0;
                for (let doulist of json.doulists) {
                    typeIndex++;
                    let resolved = this.resolveDoulistId(doulist);
                    let doulistId = resolved?.id ?? null;
                    if (doulistId === null) {
                        invalidListIds++;
                        const typeLabel = type === 'owned' ? '自建豆列' : '关注豆列';
                        const listTitle = String(doulist?.title || '').trim() || '未知标题';
                        const listUrl = String(doulist?.url || doulist?.sharing_url || doulist?.uri || '').trim() || '无链接';
                        this.logger?.warning(`${typeLabel}第 ${start + typeIndex} 个「${listTitle}」（${listUrl}）缺少有效 ID，已跳过。`);
                        await recordDiagnostic(this.diagnosticRunId, 'doulist.invalid_id', {
                            task: 'Doulist', listType: type, count: 1,
                            idType: doulist?.id == null ? 'missing' : typeof doulist.id,
                        });
                        continue;
                    }
                    if (resolved.source === 'url') {
                        await recordDiagnostic(this.diagnosticRunId, 'doulist.id_recovered', {
                            task: 'Doulist', listType: type, count: 1,
                        });
                    }
                    let doulistRow = existingDoulists.get(doulistId);
                    if (doulistRow) {
                        let lastVersion = doulistRow.version;
                        doulistRow.version = version;
                        if (!this.compareDoulist(doulist, doulistRow.doulist)) {
                            !doulistRow.history && (doulistRow.history = {});
                            doulistRow.history[lastVersion] = doulistRow.doulist;
                            doulistRow.doulist = doulist;
                        }
                    } else {
                        doulistRow = {
                            id: doulistId,
                            type: type,
                            version: version,
                            doulist: doulist,
                        };
                    }
                    existingDoulists.set(doulistId, doulistRow);
                    const DOULIST_PAGE_SIZE = 25;
                    let doulistTotalPage = 1;
                    let doulistSavedItems = 0;
                    let doulistInvalidItems = 0;
                    let doulistPageBase = `https://www.douban.com/doulist/${doulistId}/`;
                    if (doulist?.url != null && String(doulist.url).trim() !== '') {
                        const parsed = validateHttpsUrl(doulist.url, {
                            allowedHosts: DOUBAN_ALLOWED_HOSTS,
                            label: '豆列页面地址',
                            upgradeHttp: true,
                        });
                        if (['www.douban.com', 'douban.com'].includes(parsed.hostname) &&
                            (parsed.pathname === `/doulist/${doulistId}/` || parsed.pathname === `/doulist/${doulistId}`)) {
                            doulistPageBase = parsed.href;
                        }
                    }
                    for (let i = 0; i < doulistTotalPage; i ++) {
                        let fetch = await this.fetch
                        let pageURL = new URL(doulistPageBase);
                        pageURL.searchParams.set('start', String(i * DOULIST_PAGE_SIZE));
                        let response = await fetch(pageURL.toString());
                        if (response.status != 200) {
                            throw new TaskError('豆瓣服务器返回错误');
                        }
                        let html = this.parseHTML(await response.text());
                        assertNotChallengePage(html, '豆列页面', response.url);
                        if (i > 0 && !html.querySelector('.paginator')) {
                            throw new TaskError('豆列分页信息缺失，已保存此前内容');
                        }
                        const parsedPages = htmlPageCount(html, i + 1);
                        if (i > 0 && parsedPages < doulistTotalPage) {
                            throw new TaskError('豆列分页信息异常，已保存此前内容');
                        }
                        doulistTotalPage = parsedPages;
                        const pageItems = [];
                        for (let item of html.querySelectorAll('.doulist-item')) {
                            let addBtn = item.querySelector('.lnk-doulist-add');
                            if (!addBtn) continue;
                            let itemId = this.numericId(String(item.id || '').match(/(\d+)$/)?.[1]);
                            if (itemId === null) {
                                invalidItemIds++;
                                doulistInvalidItems++;
                                this.logger?.warning(`豆列「${doulist?.title || doulistId}」（ID: ${doulistId}，第 ${i + 1} 页）存在缺少有效 ID 的条目，已跳过。`);
                                continue;
                            }
                            let itemBody = item.querySelector('.bd');
                            if (!itemBody) {
                                invalidItemIds++;
                                doulistInvalidItems++;
                                this.logger?.warning(`豆列「${doulist?.title || doulistId}」（ID: ${doulistId}，第 ${i + 1} 页）存在结构异常条目，已跳过。`);
                                continue;
                            }
                            let itemTypes = [];
                            for (let itemType of itemBody.classList) {
                                if (itemType.startsWith('doulist-')) {
                                    itemTypes.push(itemType.substr(8));
                                }
                            }
                            let sourceNode = item.querySelector('.source');
                            let itemSource = sourceNode ? (sourceNode.innerText || sourceNode.text || '').trim().substr(3) : '';
                            let itemAbstract = item.querySelector('.abstract');
                            let commentBlockquote = item.querySelector('.comment-item>.comment');
                            let extra = {};
                            let itemCategory = parseInt(addBtn.dataset.cate);
                            if (itemCategory == 3055) {
                                // 广播
                                try {
                                    let statusTextNode = item.querySelector('.status-text');
                                    let statusImages = [];
                                    for (let statusImage of item.querySelectorAll('.status-images>a')) { 
                                        let styleStr = statusImage.getAttribute('style') || '';
                                        let bgMatch = styleStr.match(/background-image:\s*url\(['"]?([^'"]+)['"]?\)/i);
                                        if (bgMatch) {
                                            statusImages.push(bgMatch[1]);
                                        }
                                    }
                                    let status = {
                                        text: statusTextNode ? (statusTextNode.innerText || statusTextNode.text || '').trim() : '',
                                        images: statusImages,
                                    };
                                    extra.status = status;
                                } catch (e) { }
                            }
                            pageItems.push({
                                itemId,
                                itemEntity: {
                                    id: parseInt(addBtn.dataset.id),
                                    type: itemTypes,
                                    category: itemCategory,
                                    category_name: addBtn.dataset.catename,
                                    url: addBtn.dataset.url,
                                    title: addBtn.dataset.title,
                                    can_view: addBtn.dataset.canview == 'True',
                                    is_url_subject: addBtn.dataset.isurlsubject == 'true',
                                    picture: addBtn.dataset.picture,
                                    abstract: itemAbstract ? (itemAbstract.innerText || itemAbstract.text || '') : null,
                                    source: itemSource,
                                    comment: commentBlockquote ? (commentBlockquote.innerText || commentBlockquote.text || '') : null,
                                    extra: extra,
                                },
                            });
                        }
                        await bulkUpsertPage(this.storage, this.storage.doulistItem, pageItems, {
                            keyField: 'id',
                            getKey: entry => entry.itemId,
                            buildRow: (itemRow, {itemId, itemEntity}) => {
                                if (itemRow) {
                                    let lastVersion = itemRow.version;
                                    itemRow.version = version;
                                    if (!this.compareDoulistItem(itemEntity, itemRow.item)) {
                                        !itemRow.history && (itemRow.history = {});
                                        itemRow.history[lastVersion] = itemRow.item;
                                        itemRow.item = itemEntity;
                                    }
                                    return itemRow;
                                }
                                return {
                                    id: itemId,
                                    doulist: doulistId,
                                    version: version,
                                    item: itemEntity,
                                };
                            },
                        });
                        doulistSavedItems += pageItems.length;
                    }
                    if (doulistInvalidItems > 0 && doulistSavedItems === 0) {
                        hasEmptyInvalidDoulist = true;
                    }
                    pageDoulistRows.push(doulistRow);
                    savedLists++;
                    this.step();
                }
                await bulkPutPage(this.storage, this.storage.doulist, pageDoulistRows);
                start += step;
            }
        }
        if (this.missingTags > 0) {
            await recordDiagnostic(this.diagnosticRunId, 'doulist.missing_tags', {
                task: 'Doulist', count: this.missingTags,
            });
        }
        if (invalidItemIds > 0) {
            await recordDiagnostic(this.diagnosticRunId, 'doulist.invalid_item_id', {
                task: 'Doulist', count: invalidItemIds,
            });
        }
        if ((invalidListIds > 0 && savedLists === 0) || hasEmptyInvalidDoulist) {
            throw new TaskError('部分豆列缺少有效 ID，无法完成保存');
        }
        await this.storage.table('version').put({table: 'doulist', version: version, updated: Date.now()});
        if (invalidListIds > 0 || invalidItemIds > 0) {
            this.warning = `部分豆列或条目缺少有效 ID（跳过 ${invalidListIds} 个无效豆列、${invalidItemIds} 条无效条目），已保存 ${savedLists} 个有效豆列。`;
            this.logger?.warning(this.warning);
            this.completion = savedLists;
        } else {
            this.complete();
        }
    }

    get name() {
        return '豆列';
    }
}
