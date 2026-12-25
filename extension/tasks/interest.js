'use strict';
import Task from '../services/Task.js';
import TaskError from '../services/TaskError.js';
import {numericId, totalCount, htmlPageCount, assertNotChallengePage, DOUBAN_ALLOWED_HOSTS, validateHttpsUrl} from './_validation.js';
import {fetchRowsByKey, bulkUpsertPage} from './_batch.js';
import {recordDiagnostic} from '../services/diagnostics.js';


const PAGE_SIZE = 50;
const URL_INTERESTS = 'https://m.douban.com/rexxar/api/v2/user/{uid}/interests?type={type}&status={status}&start={start}&count={count}&ck={ck}';
const URL_TOTAL = 'https://m.douban.com/rexxar/api/v2/user/{uid}/interests?ck={ck}&count=1';
const STATUS_PATHS = {mark: 'wish', doing: 'do', done: 'collect'};
const SUBJECT_TYPES = ['game', 'music', 'book', 'movie', 'drama', 'podcast'];
const STATUSES = ['mark', 'doing', 'done'];
const TYPE_STATUSES = {
    podcast: ['done', 'mark'],
};
const URL_PODCASTS_WEB = 'https://www.douban.com/people/{uid}/podcasts';
const PODCAST_SYNTHETIC_ID_BASE = 900000000000;
const WEB_PAGE_SIZE = 15;
const AUTH_ERROR_STATUSES = new Set([401, 403, 429]);
const WEB_CONFIG = {
    movie: {
        label: '影视',
        host: 'movie.douban.com',
        query: 'sort=time&type=all&filter=all&mode=grid',
        containerSelector: '.grid-view',
        itemSelector: '.grid-view > .item',
        subjectPattern: /^https:\/\/movie\.douban\.com\/subject\/(\d+)\/?(?:\?.*)?$/,
        allowedSubjectTypes: new Set(['movie', 'tv']),
    },
    music: {
        label: '音乐',
        host: 'music.douban.com',
        query: 'sort=time&type=all&filter=all&mode=grid',
        containerSelector: '.grid-view',
        itemSelector: '.grid-view > .item',
        subjectPattern: /^https:\/\/music\.douban\.com\/subject\/(\d+)\/?(?:\?.*)?$/,
        allowedSubjectTypes: new Set(['music']),
    },
    book: {
        label: '图书',
        host: 'book.douban.com',
        query: 'sort=time&rating=all&filter=all&mode=grid',
        containerSelector: '.interest-list',
        itemSelector: '.interest-list > li.subject-item, li.subject-item',
        subjectPattern: /^https:\/\/book\.douban\.com\/subject\/(\d+)\/?(?:\?.*)?$/,
        allowedSubjectTypes: new Set(['book']),
    },
};

function httpTaskError(message, status) {
    const error = new TaskError(message);
    if (Number.isSafeInteger(status)) error.httpStatus = status;
    return error;
}


export default class Interest extends Task {
    async getTotal() {
        let totalURL = URL_TOTAL
            .replace('{ck}', encodeURIComponent(this.session?.cookies?.ck || ''))
            .replace('{uid}', encodeURIComponent(this.targetUser.id));
        let fetch = await this.fetch
        let response = await fetch(totalURL, {headers: {'X-Override-Referer': 'https://m.douban.com/mine/'}});
        if (response.status !== 200) {
            throw new TaskError('豆瓣服务器返回错误');
        }
        let json = await response.json();
        return totalCount(json);
    }

    compareInterest(l, r) {
        if (!l || !r) return false;
        if (l.status !== r.status) return false;
        if (l.comment !== r.comment) return false;
        if (Boolean(l.is_private) !== Boolean(r.is_private)) return false;
        if (Boolean(l.subscribed) !== Boolean(r.subscribed)) return false;
        if (l.rating !== r.rating) {
            if (l.rating && r.rating) {
                if (l.rating.value !== r.rating.value) {
                    return false;
                }
            } else {
                return false;
            }
        }
        let lTags = Array.isArray(l.tags) ? [...l.tags].sort().toString() : (l.tags ? String(l.tags) : '');
        let rTags = Array.isArray(r.tags) ? [...r.tags].sort().toString() : (r.tags ? String(r.tags) : '');
        if (lTags !== rTags) return false;
        let lTime = String(l.create_time || '').trim();
        let rTime = String(r.create_time || '').trim();
        if (lTime !== rTime) {
            let sameDayLessPrecise = /^\d{4}-\d{2}-\d{2}$/.test(rTime) && lTime.startsWith(rTime + ' ');
            if (!sameDayLessPrecise) return false;
        }
        return true;
    }

    buildInterestRow(existingRow, interest, version, type, {fromWeb = false} = {}) {
        if (!interest || Object.keys(interest).length === 0) {
            throw new TaskError('标记接口返回无效数据');
        }
        let subjectId = numericId(interest.subject?.id, '条目');
        let interestId = numericId(interest.id, '标记');
        if (fromWeb && existingRow?.interest) {
            if (!interest.is_private && existingRow.interest.is_private) {
                interest.is_private = existingRow.interest.is_private;
            }
            if (/^\d{4}-\d{2}-\d{2}$/.test(String(interest.create_time || '').trim()) &&
                String(existingRow.interest.create_time || '').trim().startsWith(String(interest.create_time).trim() + ' ')) {
                interest.create_time = existingRow.interest.create_time;
            }
            if (existingRow.interest.subject) {
                interest.subject = {
                    ...existingRow.interest.subject,
                    ...interest.subject,
                    rating: existingRow.interest.subject.rating,
                    null_rating_reason: existingRow.interest.subject.null_rating_reason || interest.subject.null_rating_reason,
                };
            }
        }
        let row = existingRow;
        let replacedId = null;
        if (row) {
            let lastVersion = row.version;
            let changed = false;
            row.version = version;
            if (row.id !== interestId) {
                replacedId = row.id;
                row.id = interestId;
                changed = true;
            } else {
                changed = !this.compareInterest(row.interest, interest);
            }
            row.type = type;
            if (changed) {
                !row.history && (row.history = {});
                row.history[lastVersion] = row.interest;
                row.status = interest.status;
                row.interest = interest;
            }
        } else {
            row = {
                id: interestId,
                subject: subjectId,
                version: version,
                type: type,
                status: interest.status,
                interest: interest,
            };
        }
        return {row, replacedId};
    }

    async processInterest(interest, version, type)
    {
        if (!interest || Object.keys(interest).length === 0) {
            throw new TaskError('标记接口返回无效数据');
        }
        let subjectId = numericId(interest.subject?.id, '条目');
        numericId(interest.id, '标记');
        let existing = await this.storage.interest.get({ subject: subjectId });
        let {row, replacedId} = this.buildInterestRow(existing, interest, version, type);
        if (replacedId !== null) {
            // The subject has a unique index. Replacing its primary key needs a
            // short local transaction so a failed put cannot delete the backup.
            await this.storage.transaction('rw', this.storage.interest, async () => {
                await this.storage.interest.delete(replacedId);
                await this.storage.interest.put(row);
            });
        } else {
            await this.storage.interest.put(row);
        }
        this.step();
    }

    async crawlWeb(type, status, expectedTotal, save, {startPage = 1, seenIds = null, onPage = null, resumed = false} = {}) {
        const cfg = WEB_CONFIG[type];
        if (!cfg) return false;
        const user = encodeURIComponent(this.targetUser.uid || this.targetUser.id);
        const baseURL = `https://${cfg.host}/people/${user}/${STATUS_PATHS[status]}`;
        const seen = new Set(seenIds || []);
        const expectedPages = Math.ceil(expectedTotal / WEB_PAGE_SIZE);
        for (let page = startPage; page <= expectedPages; page++) {
            const start = (page - 1) * WEB_PAGE_SIZE;
            const url = `${baseURL}?start=${start}&${cfg.query}`;
            const expectedPageItems = Math.min(WEB_PAGE_SIZE, expectedTotal - start);
            let parsedPage = null;
            for (let attempt = 1; attempt <= 2; attempt++) {
                const response = await (await this.fetch)(url);
                if (response.status !== 200) {
                    const reason = response.status === 429 ? 'rate_limited' : 'http_error';
                    if (attempt === 2 || AUTH_ERROR_STATUSES.has(response.status)) {
                        await recordDiagnostic(this.diagnosticRunId, 'interest.fallback_failed', {
                            subjectType: type, interestStatus: status, status: response.status, pages: page, reason,
                        });
                        throw httpTaskError(`${cfg.label}标记公开页面读取失败（HTTP ${response.status}），已保留旧备份`, response.status);
                    }
                    continue;
                }
                const html = this.parseHTML(await response.text());
                try {
                    assertNotChallengePage(html, `${cfg.label}标记公开页面`, response.url);
                } catch (error) {
                    await recordDiagnostic(this.diagnosticRunId, 'interest.fallback_failed', {
                        subjectType: type, interestStatus: status,
                        status: error?.httpStatus || 429, pages: page, reason: 'rate_limited',
                    });
                    throw error;
                }
                const countText = html.querySelector('.subject-num')?.textContent || '';
                const countMatch = countText.match(/(\d+)\s*-\s*(\d+)\s*\/\s*(\d+)/);
                if (resumed && countMatch && Number(countMatch[3]) !== expectedTotal) {
                    const error = new TaskError('备份期间标记总数发生变化，请重试');
                    error.resetCheckpoint = true;
                    throw error;
                }
                const items = html.querySelectorAll(cfg.itemSelector);
                const hasContainer = !!html.querySelector(cfg.containerSelector) ||
                    (type === 'book' && items.length > 0);
                let pages = null;
                let pageCountError = null;
                try {
                    pages = htmlPageCount(html, page);
                } catch (error) {
                    pageCountError = error;
                }
                if (pageCountError || !hasContainer || (expectedPages > 1 && !html.querySelector('.paginator')) ||
                    !countMatch || Number(countMatch[1]) !== start + 1 ||
                    Number(countMatch[3]) !== expectedTotal ||
                    Number(countMatch[2]) !== Math.min(start + WEB_PAGE_SIZE, expectedTotal) ||
                    pages !== expectedPages || items.length > expectedPageItems) {
                    if (attempt === 1) continue;
                    await recordDiagnostic(this.diagnosticRunId, 'interest.fallback_failed', {
                        subjectType: type, interestStatus: status, pages: page, reason: 'invalid_response',
                    });
                    throw pageCountError || new TaskError(`${cfg.label}标记公开页面数量或分页不完整，已保留旧备份`);
                }
                if (items.length > 0 || expectedPageItems === 0) {
                    parsedPage = items;
                    break;
                }
            }
            if (!parsedPage) {
                await recordDiagnostic(this.diagnosticRunId, 'interest.fallback_failed', {
                    subjectType: type, interestStatus: status, pages: page, reason: 'empty_response',
                });
                throw new TaskError(`${cfg.label}标记公开页面第 ${page} 页未返回任何条目，已保留旧备份`);
            }
            const pageInterests = [];
            for (const item of parsedPage) {
                const link = item.querySelector('.info h2 a, h2 a, .title a');
                const href = (link?.getAttribute('href') || '').trim();
                const subjectMatch = href.match(cfg.subjectPattern);
                const cid = item.getAttribute('data-cid') || item.querySelector('[data-cid]')?.getAttribute('data-cid');
                const id = numericId(cid, `${cfg.label}标记`);
                if (!subjectMatch || seen.has(id)) {
                    throw new TaskError(`${cfg.label}标记公开页面包含无效或重复条目，已保留旧备份`);
                }
                seen.add(id);
                const title = (item.querySelector('.title em')?.textContent || link?.getAttribute('title') || link?.textContent || '').replace(/\s+/g, ' ').trim();
                const ratingClass = item.querySelector('[class*="rating"][class$="-t"]')?.getAttribute('class') || '';
                const rating = ratingClass.match(/(?:^|\s)rating([1-5])-t(?:\s|$)/);
                const tags = (item.querySelector('.short-note .tags, .tags')?.textContent || '').replace(/^\s*标签[:：]\s*/, '').trim();
                const dateText = (item.querySelector('.short-note .date, .date')?.textContent || '')
                    .replace(/\s+/g, ' ')
                    .replace(/\s*(想读|在读|读过|想看|在看|看过|想听|在听|听过)\s*$/, '')
                    .trim();
                pageInterests.push({
                    id, status,
                    comment: (item.querySelector('.short-note .comment, .comment')?.textContent || '').trim(),
                    create_time: dateText,
                    rating: rating ? {value: Number(rating[1])} : null,
                    tags: tags ? tags.split(/\s+/) : [],
                    is_private: !!item.querySelector('.private'),
                    subject: {
                        id: subjectMatch[1], type, title, url: href,
                        card_subtitle: (item.querySelector('.intro, .pub')?.textContent || '').replace(/\s+/g, ' ').trim(),
                        pic: {normal: item.querySelector('.pic img')?.getAttribute('src') || ''},
                        null_rating_reason: '公开页面未提供评分',
                    },
                });
            }
            await save(pageInterests, true);
            if (onPage) await onPage({page, seen: [...seen]});
        }
        if (expectedTotal > 0 && seen.size === 0) {
            throw new TaskError(`${cfg.label}标记公开页面未读取到有效条目，已保留旧备份`);
        }
        return true;
    }

    async crawlPodcastDoneWeb(expectedTotal, save) {
        const user = encodeURIComponent(this.targetUser?.uid || this.targetUser?.id || '');
        if (!user) return false;
        let nextURL = `${URL_PODCASTS_WEB.replace('{uid}', user)}?action=collect`;
        const visited = new Set();
        const seenSubjects = new Set();
        while (nextURL) {
            if (visited.has(nextURL)) break;
            visited.add(nextURL);
            const response = await (await this.fetch)(nextURL, {headers: {'X-Override-Referer': 'https://www.douban.com/'}});
            if (!response || typeof response.text !== 'function') return false;
            if (response.status !== 200) {
                throw httpTaskError(`播客听过页面读取失败（HTTP ${response.status}），已保留旧备份`, response.status);
            }
            const html = this.parseHTML(await response.text());
            assertNotChallengePage(html, '播客听过页面', response.url);
            if (!html.querySelector('.podcast-list') && !html.querySelector('.tabs')) return false;
            const pageInterests = [];
            for (const item of html.querySelectorAll('.podcast-list .common-item')) {
                const link = item.querySelector('.title a') || item.querySelector('.pic a');
                const href = (link?.getAttribute?.('href') || '').trim();
                const match = href.match(/\/podcast\/(\d+)\/?/);
                if (!match) continue;
                const subjectId = numericId(match[1], '播客');
                if (seenSubjects.has(subjectId)) continue;
                seenSubjects.add(subjectId);
                const title = (link?.textContent || link?.text || '').replace(/\s+/g, ' ').trim();
                const cover = item.querySelector('.pic img')?.getAttribute?.('src') || '';
                const starClass = item.querySelector('.rating-star')?.getAttribute?.('class') || '';
                const starMatch = starClass.match(/allstar([1-5])0/);
                const dateText = (item.querySelector('.rating-info .date, .date')?.textContent || '').trim();
                let comment = '';
                const contentEl = item.querySelector('.content');
                if (contentEl) {
                    for (const child of contentEl.childNodes || []) {
                        const cls = child.getAttribute?.('class') || '';
                        if (child.tagName?.toLowerCase?.() === 'div' && !/\b(title|desc|user-operation)\b/.test(cls)) {
                            const txt = (child.textContent || child.text || '').replace(/\s+/g, ' ').trim();
                            if (txt) { comment = txt; break; }
                        }
                    }
                }
                pageInterests.push({
                    id: null,
                    status: 'done',
                    comment,
                    create_time: dateText,
                    rating: starMatch ? {value: Number(starMatch[1])} : null,
                    tags: [],
                    is_private: false,
                    subject: {
                        id: String(subjectId),
                        type: 'podcast',
                        title,
                        url: href,
                        card_subtitle: '',
                        pic: {normal: cover, large: cover},
                        null_rating_reason: '公开页面未提供评分',
                    },
                });
            }
            if (pageInterests.length > 0) {
                await save(pageInterests, true, {
                    resolveId: (existing, interest) => existing?.id ?
                        numericId(existing.id, '标记') :
                        (PODCAST_SYNTHETIC_ID_BASE + numericId(interest.subject?.id, '播客')),
                });
            }
            const nextLink = html.querySelector('.paginator .next a');
            const nextHref = nextLink ? (nextLink.getAttribute?.('href') || '').trim() : '';
            nextURL = nextHref ? validateHttpsUrl(nextHref, {
                baseUrl: nextURL,
                allowedHosts: DOUBAN_ALLOWED_HOSTS,
                label: '播客分页地址',
                upgradeHttp: true,
            }).href : null;
        }
        return expectedTotal === 0 || seenSubjects.size > 0;
    }

    async crawlPodcastSubscriptions(savedIds, savedSubjects, options = {}) {
        const {initialIds = null} = options;
        const ids = new Set(initialIds ? initialIds.keys() : []);
        const user = encodeURIComponent(this.targetUser?.uid || this.targetUser?.id || '');
        if (!user) return {savedCount: ids.size, declaredTotal: ids.size};
        let nextURL = URL_PODCASTS_WEB.replace('{uid}', user);
        const visited = new Set();
        const seenSubjects = new Set();
        let pages = 0;
        while (nextURL) {
            if (visited.has(nextURL)) break;
            visited.add(nextURL);
            const response = await (await this.fetch)(nextURL, {headers: {'X-Override-Referer': 'https://www.douban.com/'}});
            if (!response || typeof response.text !== 'function') {
                return {savedCount: ids.size, declaredTotal: ids.size};
            }
            if (response.status === 404) {
                return {savedCount: ids.size, declaredTotal: ids.size};
            }
            if (response.status !== 200) {
                throw httpTaskError(`播客订阅页面读取失败（HTTP ${response.status}），已保留旧备份`, response.status);
            }
            const html = this.parseHTML(await response.text());
            assertNotChallengePage(html, '播客订阅页面', response.url);
            if (!html.querySelector('.podcast-list') && !html.querySelector('.tabs')) {
                return {savedCount: ids.size, declaredTotal: ids.size};
            }
            pages++;
            const pageItems = [];
            for (const item of html.querySelectorAll('.podcast-list .common-item')) {
                const link = item.querySelector('.title a') || item.querySelector('.pic a');
                const href = (link?.getAttribute?.('href') || '').trim();
                const match = href.match(/\/podcast\/(\d+)\/?/);
                if (!match) continue;
                const subjectId = numericId(match[1], '播客');
                if (seenSubjects.has(subjectId)) continue;
                seenSubjects.add(subjectId);
                const title = (link?.textContent || link?.text || '').replace(/\s+/g, ' ').trim();
                const cover = item.querySelector('.pic img')?.getAttribute?.('src') || '';
                const subscribeDate = (item.querySelector('.desc')?.textContent || '')
                    .replace(/\s+/g, ' ')
                    .replace(/\s*订阅\s*$/, '')
                    .trim();
                pageItems.push({subjectId, title, href, cover, subscribeDate});
            }
            if (pageItems.length > 0) {
                const pageNewIds = new Set();
                const newlySaved = [];
                await bulkUpsertPage(this.storage, this.storage.interest, pageItems, {
                    keyField: 'subject',
                    getKey: item => item.subjectId,
                    buildRow: (existing, item) => {
                        // A podcast can be both listened ("done") and subscribed. Never
                        // overwrite a listened row's rating/comment under the unique
                        // &subject index; instead annotate it as subscribed.
                        if (savedSubjects.has(item.subjectId)) {
                            if (existing?.interest) {
                                existing.interest.subscribed = true;
                                if (item.subscribeDate) existing.interest.subscribe_time = item.subscribeDate;
                                return existing;
                            }
                            return null;
                        }
                        const id = existing?.id ? numericId(existing.id, '标记') : (PODCAST_SYNTHETIC_ID_BASE + item.subjectId);
                        if (ids.has(id) || savedIds.has(id) || pageNewIds.has(id)) return null;
                        const subjectMeta = existing?.interest?.subject ? {
                            ...existing.interest.subject,
                            id: String(item.subjectId),
                            type: 'podcast',
                            title: item.title || existing.interest.subject.title,
                            url: item.href || existing.interest.subject.url,
                            pic: item.cover ? {normal: item.cover, large: item.cover} : existing.interest.subject.pic,
                        } : {
                            id: String(item.subjectId),
                            type: 'podcast',
                            title: item.title,
                            url: item.href,
                            card_subtitle: '',
                            pic: {normal: item.cover, large: item.cover},
                            null_rating_reason: '订阅列表未提供评分',
                        };
                        const {row, replacedId} = this.buildInterestRow(existing, {
                            id,
                            status: 'mark',
                            subscribed: true,
                            subscribe_time: item.subscribeDate,
                            create_time: item.subscribeDate,
                            comment: '',
                            rating: null,
                            tags: [],
                            is_private: false,
                            subject: subjectMeta,
                        }, this.jobId, 'podcast');
                        pageNewIds.add(id);
                        newlySaved.push({id, subjectId: item.subjectId});
                        return {row, deleteKey: replacedId};
                    },
                });
                for (const {id, subjectId} of newlySaved) {
                    savedIds.set(id, subjectId);
                    savedSubjects.set(subjectId, id);
                    ids.add(id);
                    this.step();
                    if (this.completion > this.total) this.total = this.completion;
                }
            }
            const nextLink = html.querySelector('.paginator .next a');
            const nextHref = nextLink ? (nextLink.getAttribute?.('href') || '').trim() : '';
            nextURL = nextHref ? validateHttpsUrl(nextHref, {
                baseUrl: nextURL,
                allowedHosts: DOUBAN_ALLOWED_HOSTS,
                label: '播客订阅分页地址',
                upgradeHttp: true,
            }).href : null;
        }
        await recordDiagnostic(this.diagnosticRunId, 'interest.segment', {
            subjectType: 'podcast', interestStatus: 'mark', count: ids.size, total: seenSubjects.size, pages,
        });
        await recordDiagnostic(this.diagnosticRunId, 'interest.verified', {
            subjectType: 'podcast', interestStatus: 'mark', count: ids.size, total: ids.size,
        });
        return {savedCount: ids.size, declaredTotal: ids.size};
    }

    async crawlSegment(baseURL, type, status, savedIds, savedSubjects, options = {}) {
        const {initialIds = null, partial = null, onPartial = null} = options;
        const preloadedIds = initialIds ? new Map(initialIds) : new Map();
        const ids = new Set(preloadedIds.keys());
        const webConfig = WEB_CONFIG[type];
        let total = partial?.total ?? null;
        let failedSlices = 0;
        let incompleteApi = false;
        let webFallbackRequired = Boolean(partial?.webFallbackRequired);
        const saveBatch = async (items, fromWeb = false, {resolveId = null} = {}) => {
            if (!items || items.length === 0) return {newItems: 0, preloadedCount: 0};
            const allowedTypes = webConfig?.allowedSubjectTypes || new Set([type]);
            const validateAndClassify = (interest, id, subject, pageIds, pageSubjects) => {
                const subjectType = interest?.subject?.type;
                if (interest.status !== status ||
                    (subjectType && !allowedTypes.has(subjectType)) ||
                    (savedIds.has(id) && savedIds.get(id) !== subject) ||
                    (savedSubjects.has(subject) && savedSubjects.get(subject) !== id) ||
                    (pageIds.has(id) && pageIds.get(id) !== subject) ||
                    (pageSubjects.has(subject) && pageSubjects.get(subject) !== id)) {
                    throw new TaskError('标记接口返回重复、类型不符或不一致的条目，已保留旧备份');
                }
                // Repeated API pages cannot inflate progress. The public scan checks
                // its own page identities before filling only the missing records.
                if (ids.has(id)) return preloadedIds.has(id) ? 'preloaded' : 'skip';
                if (pageIds.has(id)) return 'skip';
                if (savedIds.has(id)) throw new TaskError('不同分类返回重复标记，已保留旧备份');
                pageIds.set(id, subject);
                pageSubjects.set(subject, id);
                return 'save';
            };

            let preloadedCount = 0;
            const toSave = [];
            if (!resolveId) {
                const pageIds = new Map();
                const pageSubjects = new Map();
                for (const interest of items) {
                    const id = numericId(interest?.id, '标记');
                    const subject = numericId(interest?.subject?.id, '条目');
                    const action = validateAndClassify(interest, id, subject, pageIds, pageSubjects);
                    if (action === 'preloaded') preloadedCount++;
                    else if (action === 'save') toSave.push({interest, id, subject});
                }
                if (toSave.length > 0) {
                    await bulkUpsertPage(this.storage, this.storage.interest, toSave, {
                        keyField: 'subject',
                        getKey: entry => entry.subject,
                        buildRow: (existing, entry) => {
                            const {row, replacedId} = this.buildInterestRow(
                                existing, entry.interest, this.jobId, type, {fromWeb}
                            );
                            return {row, deleteKey: replacedId};
                        },
                    });
                }
            } else {
                const subjects = items.map(interest => numericId(interest?.subject?.id, '条目'));
                const execute = async () => {
                    const existingMap = await fetchRowsByKey(this.storage.interest, subjects, 'subject');
                    const pageIds = new Map();
                    const pageSubjects = new Map();
                    const deleteKeys = [];
                    const putRows = [];
                    for (let i = 0; i < items.length; i++) {
                        const interest = items[i];
                        const subject = subjects[i];
                        const existing = existingMap.get(subject);
                        const id = resolveId(existing, interest);
                        interest.id = id;
                        const action = validateAndClassify(interest, id, subject, pageIds, pageSubjects);
                        if (action === 'preloaded') {
                            preloadedCount++;
                            continue;
                        }
                        if (action !== 'save') continue;
                        const {row, replacedId} = this.buildInterestRow(
                            existing, interest, this.jobId, type, {fromWeb}
                        );
                        existingMap.set(subject, row);
                        if (replacedId !== null) deleteKeys.push(replacedId);
                        putRows.push(row);
                        toSave.push({interest, id, subject});
                    }
                    if (deleteKeys.length > 0) {
                        if (typeof this.storage.interest.bulkDelete === 'function') {
                            await this.storage.interest.bulkDelete(deleteKeys);
                        } else {
                            for (const key of deleteKeys) await this.storage.interest.delete(key);
                        }
                    }
                    if (putRows.length > 0) {
                        if (typeof this.storage.interest.bulkPut === 'function') {
                            await this.storage.interest.bulkPut(putRows);
                        } else {
                            for (const row of putRows) await this.storage.interest.put(row);
                        }
                    }
                };
                if (typeof this.storage?.transaction === 'function') {
                    await this.storage.transaction('rw', this.storage.interest, execute);
                } else {
                    await execute();
                }
            }

            for (const {id, subject} of toSave) {
                savedIds.set(id, subject);
                savedSubjects.set(subject, id);
                ids.add(id);
                this.step();
            }
            return {newItems: toSave.length, preloadedCount};
        };
        const read = async (start, count) => {
            const url = baseURL.replace('{start}', start).replace('{count}', count);
            const response = await (await this.fetch)(url, {headers: {'X-Override-Referer': 'https://m.douban.com/mine/' + type}});
            if (response.status !== 200) return {status: response.status};
            const json = await response.json();
            const pageTotal = totalCount(json);
            const pageSize = json.count === undefined ? count : Number(json.count);
            if (!Array.isArray(json.interests) ||
                !Number.isSafeInteger(pageSize) || pageSize < 0 || (pageSize === 0 && pageTotal !== 0) || pageSize > count ||
                (json.start !== undefined && Number(json.start) !== start) ||
                json.interests.length > Math.min(pageSize, Math.max(0, pageTotal - start))) {
                throw new TaskError('标记接口响应格式或分页位置错误，已保留旧备份');
            }
            if (total === null) total = pageTotal;
            if (total !== pageTotal) {
                const error = new TaskError('备份期间标记总数发生变化，请重试');
                error.resetCheckpoint = true;
                throw error;
            }
            const {newItems, preloadedCount} = await saveBatch(json.interests, false);
            return {status: 200, pageSize, itemCount: json.interests.length, newItems, preloadedCount};
        };
        const recover500 = async start => {
            for (let offset = start; offset < start + PAGE_SIZE && (total === null || offset < total); offset++) {
                const slice = await read(offset, 1);
                if (slice.status !== 200) {
                    if (AUTH_ERROR_STATUSES.has(slice.status)) {
                        throw httpTaskError('豆瓣服务器返回错误: ' + slice.status, slice.status);
                    }
                    failedSlices++;
                }
            }
            if (total === null) throw new TaskError('部分书影音标记获取失败，已保留旧备份，请重试');
        };

        if (partial?.phase !== 'web') {
            const resumeStart = partial?.phase === 'api' ? (partial.nextStart || 0) : 0;
            let apiPages = 0;
            for (let start = resumeStart; total === null || start < total;) {
                const page = await read(start, PAGE_SIZE);
                let stepSize = PAGE_SIZE;
                if (page.status === 500) {
                    if (webFallbackRequired && webConfig && total !== null) {
                        const retry500 = await read(start, PAGE_SIZE);
                        if (AUTH_ERROR_STATUSES.has(retry500.status)) {
                            throw httpTaskError('豆瓣服务器返回错误: ' + retry500.status, retry500.status);
                        }
                        if (retry500.status === 200) stepSize = retry500.pageSize;
                    } else {
                        await recover500(start);
                    }
                } else {
                    if (page.status !== 200) throw httpTaskError('豆瓣服务器返回错误: ' + page.status, page.status);
                    stepSize = page.pageSize;
                    const expectedItems = Math.min(page.pageSize, Math.max(0, total - start));
                    const hadOverlap = !webConfig && page.itemCount > 0 && (page.newItems + page.preloadedCount) < page.itemCount;
                    if (!webFallbackRequired && (page.itemCount < expectedItems || hadOverlap)) {
                        const retryPage = await read(start, page.pageSize);
                        if (retryPage.status === 500) {
                            await recover500(start);
                        } else if (retryPage.status !== 200) {
                            throw httpTaskError('豆瓣服务器返回错误: ' + retryPage.status, retryPage.status);
                        } else if (hadOverlap && page.newItems + page.preloadedCount + retryPage.newItems < page.itemCount) {
                            incompleteApi = true;
                        } else if (webConfig && retryPage.itemCount < expectedItems) {
                            webFallbackRequired = true;
                        }
                    }
                }
                // The server can cap count below the requested 50. Advancing by
                // the requested size skips entire ranges in that case.
                start += stepSize;
                apiPages++;
                if (onPartial) {
                    await onPartial({phase: 'api', total, nextStart: start, webFallbackRequired}, apiPages % 10 === 0);
                }
            }
        }
        await recordDiagnostic(this.diagnosticRunId, 'interest.segment', {
            subjectType: type, interestStatus: status, count: ids.size, total,
        });
        let webVerified = false;
        if (ids.size < total && webConfig) {
            const startPage = partial?.phase === 'web' ? (partial.nextPage || 1) : 1;
            const seenIds = partial?.phase === 'web' ? partial.webSeen : null;
            if (startPage === 1) {
                this.logger?.warning(`${webConfig.label}标记接口返回数量不足（${ids.size} / ${total}），改用公开页面补齐并核验。`);
                await recordDiagnostic(this.diagnosticRunId, 'interest.fallback', {
                    subjectType: type, interestStatus: status, count: ids.size, total,
                });
            }
            if (onPartial) {
                await onPartial({
                    phase: 'web', total, nextPage: startPage, webSeen: seenIds || [], webFallbackRequired: true,
                }, true);
            }
            webVerified = await this.crawlWeb(type, status, total, saveBatch, {
                startPage, seenIds, resumed: Boolean(partial),
                onPage: onPartial ? ({page, seen}) => onPartial({
                    phase: 'web', total, nextPage: page + 1, webSeen: seen, webFallbackRequired: true,
                }, page % 10 === 0) : null,
            });
        } else if (ids.size < total && type === 'podcast' && status === 'done') {
            this.logger?.warning(`播客标记接口返回数量不足（${ids.size} / ${total}），改用公开页面补齐并核验。`);
            await recordDiagnostic(this.diagnosticRunId, 'interest.fallback', {
                subjectType: type, interestStatus: status, count: ids.size, total,
            });
            webVerified = await this.crawlPodcastDoneWeb(total, saveBatch);
        }
        const unavailable = total - ids.size;
        if (unavailable < 0) {
            throw new TaskError(`书影音标记数量异常（${type}/${status}：实际 ${ids.size} / ${total}），已保留旧备份，请重试`);
        }
        if (unavailable > 0) {
            if (webConfig) {
                if (!webVerified || ids.size === 0) {
                    throw new TaskError(`部分书影音标记获取失败（${type}/${status}：实际 ${ids.size} / ${total}），已保留旧备份，请重试`);
                }
                this.logger?.warning(`${webConfig.label}标记（${type}/${status}）声明 ${total} 条，已完整获取 ${ids.size} 条，另有 ${unavailable} 条在豆瓣端已不可见或下架。`);
            } else if (failedSlices || incompleteApi || ids.size === 0) {
                throw new TaskError(`部分书影音标记获取失败（${type}/${status}：实际 ${ids.size} / ${total}），已保留旧备份，请重试`);
            } else {
                this.logger?.warning(`书影音标记（${type}/${status}）声明 ${total} 条，接口返回 ${ids.size} 条，另有 ${unavailable} 条在豆瓣端已不可见或下架。`);
            }
        }
        await recordDiagnostic(this.diagnosticRunId, 'interest.verified', {
            subjectType: type, interestStatus: status, count: ids.size, total,
            unavailable: unavailable > 0 ? unavailable : undefined,
        });
        return {savedCount: ids.size, declaredTotal: total};
    }

    async run() {
        const canCheckpoint = typeof this.storage.interest.filter === 'function' &&
            (typeof this.saveCheckpoint === 'function' || this.checkpoint?.kind === 'interest-v1');
        const resume = canCheckpoint && this.checkpoint?.kind === 'interest-v1' ? this.checkpoint : null;
        this.completion = 0;
        let overviewTotal = null;
        try {
            overviewTotal = await this.getTotal();
            this.total = overviewTotal;
        } catch (_) {
            this.logger?.warning('书影音总览数量读取失败，将直接按各分类核对备份。');
            this.total = 0;
        }
        if (overviewTotal === null && typeof resume?.overviewTotal === 'number') {
            overviewTotal = resume.overviewTotal;
            this.total = overviewTotal;
        }
        const hadPrevious = typeof this.storage.interest.count === 'function' ?
            (await this.storage.interest.count()) > 0 : false;
        const baseURL = URL_INTERESTS
            .replace('{ck}', encodeURIComponent(this.session?.cookies?.ck || ''))
            .replace('{uid}', encodeURIComponent(this.targetUser.id));
        const savedIds = new Map();
        const savedSubjects = new Map();
        const segmentMaps = new Map();
        const completedSegments = {};
        let partialSegment = null;
        if (resume) {
            const stageRows = await this.storage.interest.filter(row => row.version === this.jobId).toArray();
            for (const row of stageRows) {
                const segKey = `${row.type}/${row.status}`;
                const subjectId = numericId(row.subject, '条目');
                const id = numericId(row.id, '标记');
                if (savedIds.has(id) || savedSubjects.has(subjectId)) {
                    this.checkpoint = null;
                    await this.saveCheckpoint?.();
                    throw new TaskError('书影音断点状态不一致，已保留旧备份，请重试');
                }
                savedIds.set(id, subjectId);
                savedSubjects.set(subjectId, id);
                if (!segmentMaps.has(segKey)) segmentMaps.set(segKey, new Map());
                segmentMaps.get(segKey).set(id, subjectId);
            }
            for (const [segKey, info] of Object.entries(resume.completedSegments || {})) {
                const actual = segmentMaps.get(segKey)?.size || 0;
                if (!info || actual !== info.savedCount) {
                    this.checkpoint = null;
                    await this.saveCheckpoint?.();
                    throw new TaskError('书影音断点状态不一致，已保留旧备份，请重试');
                }
                completedSegments[segKey] = {savedCount: info.savedCount, declaredTotal: info.declaredTotal};
            }
            partialSegment = resume.partialSegment || null;
            this.completion = savedIds.size;
            if (!this.total && savedIds.size > 0) this.total = savedIds.size;
        }
        const persistCheckpoint = async (flush = false) => {
            if (!canCheckpoint) return;
            this.checkpoint = {kind: 'interest-v1', overviewTotal, completedSegments, partialSegment};
            if (flush && this.saveCheckpoint) await this.saveCheckpoint();
        };
        let verifiedSaved = 0;
        let declaredTotal = 0;
        const failedSegments = [];
        let consecutiveAuthErrors = 0;
        outer: for (const type of SUBJECT_TYPES) {
            const statuses = TYPE_STATUSES[type] || STATUSES;
            for (const status of statuses) {
                const segKey = `${type}/${status}`;
                if (completedSegments[segKey]) {
                    verifiedSaved += completedSegments[segKey].savedCount;
                    declaredTotal += completedSegments[segKey].declaredTotal;
                    continue;
                }
                const url = baseURL.replace('{type}', type).replace('{status}', status);
                try {
                    const activePartial = partialSegment?.key === segKey ? partialSegment : null;
                    const segment = (type === 'podcast' && status === 'mark') ?
                        await this.crawlPodcastSubscriptions(savedIds, savedSubjects, {
                            initialIds: segmentMaps.get(segKey) || null,
                        }) :
                        await this.crawlSegment(url, type, status, savedIds, savedSubjects, {
                            initialIds: segmentMaps.get(segKey) || null,
                            partial: activePartial,
                            onPartial: canCheckpoint ? async (state, flush) => {
                                partialSegment = {key: segKey, ...state};
                                await persistCheckpoint(flush);
                            } : null,
                        });
                    completedSegments[segKey] = segment;
                    if (partialSegment?.key === segKey) partialSegment = null;
                    await persistCheckpoint(true);
                    verifiedSaved += segment.savedCount;
                    declaredTotal += segment.declaredTotal;
                    consecutiveAuthErrors = 0;
                } catch (error) {
                    const message = error?.message || String(error);
                    failedSegments.push({type, status, message});
                    this.logger?.error?.(message);
                    if (error?.resetCheckpoint) {
                        partialSegment = null;
                        this.checkpoint = null;
                        await this.saveCheckpoint?.();
                        break outer;
                    }
                    await persistCheckpoint(true);
                    if (error?.httpStatus === 429) break outer;
                    if (AUTH_ERROR_STATUSES.has(error?.httpStatus)) {
                        consecutiveAuthErrors++;
                        if (consecutiveAuthErrors >= 2) break outer;
                    } else {
                        consecutiveAuthErrors = 0;
                    }
                }
            }
        }
        if (failedSegments.length > 0) {
            const detail = failedSegments.slice(0, 5)
                .map(item => `${item.type}/${item.status}: ${item.message}`)
                .join('；');
            const suffix = failedSegments.length > 5 ? ` 等共 ${failedSegments.length} 项` : '';
            throw new TaskError(`部分书影音标记获取失败（${detail}${suffix}），已保留旧备份，请重试`);
        }
        if (declaredTotal === 0 && (overviewTotal > 0 || (overviewTotal === null && hadPrevious))) {
            throw new TaskError('书影音总览显示有记录或总览未知但各分类均返回 0，已保留旧备份，请检查登录或验证状态后重试');
        }
        const persistedCount = typeof this.storage.interest.filter === 'function' ?
            await this.storage.interest.filter(row => row.version === this.jobId).count() :
            this.completion;
        // Publish only after each category and the staging database match the
        // verified saved count. Never turn the API's total into a fabricated count.
        if (this.completion !== verifiedSaved || persistedCount !== verifiedSaved) {
            throw new TaskError('书影音标记保存数量不一致，已保留旧备份');
        }
        this.checkpoint = null;
        this.total = verifiedSaved;
        await this.storage.table('version').put({table: 'interest', version: this.jobId, updated: Date.now()});
    }

    get name() {
        return '书/影/音/游';
    }
}
