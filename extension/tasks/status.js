'use strict';
import Task from '../services/Task.js';
import TaskError from '../services/TaskError.js';
import {recordDiagnostic} from '../services/diagnostics.js';
import {numericId, assertNotChallengePage} from './_validation.js';


const URL_TIMELINE = 'https://m.douban.com/rexxar/api/v2/status/user_timeline/{uid}?max_id={maxId}&ck={ck}&for_mobile=1';
const URL_STATUS = 'https://m.douban.com/rexxar/api/v2/status/{id}?ck={ck}&for_mobile=1';
const URL_WEB_STATUSES = 'https://www.douban.com/people/{uid}/statuses?p={page}';
const AUTH_ERROR_STATUSES = new Set([401, 403, 429]);


function cleanText(node) {
    return (node?.innerText || node?.textContent || node?.text || '').replace(/\s+/g, ' ').trim();
}

function ownElements(root, selector) {
    return root.querySelectorAll(selector).filter(
        el => el.parentNode?.closest?.('.status-item[data-sid]') === root
    );
}

function ownElement(root, selector) {
    return ownElements(root, selector)[0] || null;
}


export default class Status extends Task {
    async fetchStatusFulltext(id) {
        let url = URL_STATUS
            .replace('{ck}', this.session?.cookies?.ck || '')
            .replace('{id}', id);
        let fetch = await this.fetch
        let response = await fetch(url, {headers: {'X-Override-Referer': 'https://m.douban.com/mine/statuses'}});
        if (response.status !== 200) {
            throw new TaskError('豆瓣服务器返回错误');
        }
        assertNotChallengePage(null, '广播正文接口', response.url);
        const status = await response.json();
        if (!status || status.code || String(status.id) !== String(id)) {
            throw new TaskError('广播正文接口返回无效数据');
        }
        return status;
    }

    async getStoredStatusCount() {
        if (typeof this.storage.status?.count === 'function') {
            return await this.storage.status.count();
        }
        if (typeof this.storage.status?.rows?.size === 'number') {
            return this.storage.status.rows.size;
        }
        return 0;
    }

    parseWebStatusElement(itemEl, {isReshared = false} = {}) {
        const sid = itemEl.getAttribute?.('data-sid');
        const id = numericId(sid, '广播');
        const userAnchor = ownElement(itemEl, '.hd .text a[href*="/people/"]') ||
            ownElement(itemEl, '.hd a[href*="/people/"]') ||
            ownElement(itemEl, '.hd a');
        const authorUrl = userAnchor?.getAttribute?.('href') || '';
        const uidMatch = authorUrl.match(/\/people\/([^/?#]+)/);
        const authorUid = uidMatch ? uidMatch[1] : (itemEl.getAttribute?.('data-uid') || String(this.targetUser?.uid || this.targetUser?.id || ''));
        const avatarImg = ownElement(itemEl, '.usr-pic img');
        const authorName = cleanText(userAnchor) || avatarImg?.getAttribute?.('alt') || this.targetUser?.name || '';
        const avatar = avatarImg?.getAttribute?.('src') || '';
        const hdTextNode = ownElement(itemEl, '.hd .text');
        let activity = cleanText(hdTextNode);
        if (activity && authorName && activity.startsWith(authorName)) {
            activity = activity.slice(authorName.length).trim();
        }
        const createdNode = ownElement(itemEl, '.actions .created_at') || ownElement(itemEl, '.created_at, .pubtime');
        const createTime = (createdNode?.getAttribute?.('title') || cleanText(createdNode)).trim();
        const permalink = (ownElement(itemEl, '.actions .created_at a') || ownElement(itemEl, 'a[href*="/status/"]'))?.getAttribute?.('href') ||
            `https://www.douban.com/people/${authorUid || this.targetUser?.id}/status/${id}/`;
        const sayingNode = ownElement(itemEl, '.status-saying blockquote p') ||
            ownElement(itemEl, '.status-saying blockquote') ||
            ownElement(itemEl, '.status-saying');
        let text = cleanText(sayingNode);
        const images = [];
        const seenImages = new Set();
        for (const link of ownElements(itemEl, '.pics-wrapper a.view-large, .attachments a.view-large')) {
            const href = link.getAttribute?.('href');
            if (href && !seenImages.has(href)) {
                seenImages.add(href);
                images.push({large: {url: href}, normal: {url: href}});
            }
        }
        for (const img of ownElements(itemEl, '.pics-wrapper img, .upload-pic img, .attachments .pic img')) {
            const src = img.getAttribute?.('src');
            if (src && !seenImages.has(src)) {
                seenImages.add(src);
                images.push({large: {url: src}, normal: {url: src}});
            }
        }
        const cardLink = ownElement(itemEl, '.card .title a, .attachment .title a, .block-note .title a, .block-subject .title a, .mod .title a, .bd .title a');
        const excerptNode = ownElements(itemEl, '.block-note blockquote p, .block-note blockquote, .block-note .content p, .mod blockquote p, .mod blockquote, .bd blockquote p, .bd blockquote, .card .subtitle, .card .desc, .attachment .desc, .block-subject .info, .block-subject .desc')
            .find(el => !el.closest?.('.status-saying')) || null;
        const cardSubtitle = cleanText(excerptNode).replace(/\s*[（(]全文[)）]\s*$/, '').trim();
        const cardImg = ownElement(itemEl, '.card img, .attachment .pic img, .block-subject .pic img, .block-note .pic img, .mod .pic img');
        const cardImgSrc = cardImg?.getAttribute?.('src') || '';
        const card = cardLink ? {
            title: cleanText(cardLink),
            url: cardLink.getAttribute?.('href') || '',
            ...(cardSubtitle ? {subtitle: cardSubtitle} : {}),
            ...(cardImgSrc ? {image: {normal: {url: cardImgSrc}, large: {url: cardImgSrc}}} : {}),
        } : null;
        if (!text && !card && cardSubtitle) {
            text = cardSubtitle;
        }
        const countOf = selector => {
            const m = cleanText(ownElement(itemEl, selector)).match(/\d+/);
            return m ? Number(m[0]) : 0;
        };
        const status = {
            id: String(id),
            sharing_url: permalink,
            create_time: createTime,
            activity,
            text,
            author: {
                name: authorName,
                uid: authorUid,
                url: authorUrl || (authorUid ? `https://www.douban.com/people/${authorUid}/` : ''),
                avatar,
            },
            images,
            card,
            like_count: countOf('.btn-like, .like-count'),
            reshares_count: countOf('.btn-reshare, .reshare-count'),
            comments_count: countOf('.btn-comment, .comment-count'),
        };
        if (!isReshared) {
            const nested = ownElement(itemEl, '.status-item[data-sid]');
            if (nested) {
                status.reshared_status = this.parseWebStatusElement(nested, {isReshared: true});
            } else {
                const deletedNode = ownElement(itemEl, '.reshared_deleted, .status-deleted');
                if (deletedNode) {
                    status.reshared_status = {deleted: true, msg: cleanText(deletedNode) || '原广播已删除或不可见'};
                }
            }
        }
        return status;
    }

    async crawlWeb(startPage = 1) {
        const user = encodeURIComponent(this.targetUser?.uid || this.targetUser?.id || '');
        const webSeenIds = new Set();
        for (let page = startPage; ; page++) {
            const url = URL_WEB_STATUSES.replace('{uid}', user).replace('{page}', page);
            let response = null;
            for (let attempt = 1; attempt <= 2; attempt++) {
                const fetch = await this.fetch;
                response = await fetch(url, {headers: {'X-Override-Referer': 'https://www.douban.com/'}});
                if (response.status === 200) break;
                const reason = response.status === 429 ? 'rate_limited' : 'http_error';
                if (attempt === 2 || AUTH_ERROR_STATUSES.has(response.status)) {
                    await recordDiagnostic(this.diagnosticRunId, 'status.fallback_failed', {
                        task: 'Status', status: response.status, pages: page, reason,
                    });
                    const error = new TaskError(`广播公开页面读取失败（HTTP ${response.status}），已保留旧备份`);
                    error.httpStatus = response.status;
                    throw error;
                }
            }
            const html = this.parseHTML(await response.text());
            try {
                assertNotChallengePage(html, '广播公开页面', response.url);
            } catch (error) {
                await recordDiagnostic(this.diagnosticRunId, 'status.fallback_failed', {
                    task: 'Status', status: error?.httpStatus || 429, pages: page, reason: 'rate_limited',
                });
                throw error;
            }
            const topItems = html.querySelectorAll('.status-item[data-sid]')
                .filter(el => !el.parentNode?.closest?.('.status-item[data-sid]'));
            if (topItems.length === 0) {
                if (page === 1 && html.querySelector('.paginator')) {
                    await recordDiagnostic(this.diagnosticRunId, 'status.fallback_failed', {
                        task: 'Status', pages: page, reason: 'invalid_response',
                    });
                    throw new TaskError('广播公开页面分页异常，已保留旧备份');
                }
                break;
            }
            const parsedItems = topItems.map(el => this.parseWebStatusElement(el));
            if (page > 1 && parsedItems.every(s => webSeenIds.has(Number(s.id)))) {
                this.logger?.warning('广播公开页面分页未继续前进，已保存当前已获取内容。');
                break;
            }
            for (let parsed of parsedItems) {
                const id = Number(parsed.id);
                webSeenIds.add(id);
                if (await this.storage.status.get(id)) {
                    continue;
                }
                if (parsed.text && parsed.text.length >= 140 && parsed.text.endsWith('...')) {
                    try {
                        parsed = await this.fetchStatusFulltext(String(id));
                    } catch (_) {
                        // Keep the web-parsed status if the single fulltext API call fails.
                    }
                }
                try {
                    await this.storage.status.add({id, created: Date.now(), status: parsed});
                    this.step();
                } catch (e) {
                    if (e.name !== 'ConstraintError') throw e;
                }
            }
            if (!html.querySelector('.paginator .next a')) {
                break;
            }
            this.checkpoint = {kind: 'status-web-v1', nextPage: page + 1};
            if (typeof this.saveCheckpoint === 'function') {
                await this.saveCheckpoint();
            }
        }
    }

    async run() {
        let version = this.jobId;
        this.total = (this.targetUser && this.targetUser.statuses_count) || 0;
        const resumeWeb = this.checkpoint?.kind === 'status-web-v1';

        if (!resumeWeb) {
            let lastStatusId = '';
            await this.storage.transaction('rw', this.storage.table('version'), async () => {
                let verTable = this.storage.table('version');
                let row = await verTable.get('status');
                if (row) {
                    // A new backup starts at the newest status. Only the same job
                    // resumes its persisted oldest-page cursor.
                    lastStatusId = row.version === version ? row.lastId : '';
                    await verTable.update('status', {version: version, lastId: lastStatusId, updated: Date.now()});
                } else {
                    await verTable.add({table: 'status', version: version, updated: Date.now()});
                }
            });

            let baseURL = URL_TIMELINE
                .replace('{ck}', this.session?.cookies?.ck || '')
                .replace('{uid}', this.targetUser.id);

            const visitedCursors = new Set();
            let apiPages = 0;
            while (true) {
                const requestedMaxId = String(lastStatusId || '');
                if (visitedCursors.has(requestedMaxId)) {
                    throw new TaskError('广播分页游标重复，已保存此前内容');
                }
                visitedCursors.add(requestedMaxId);
                let fetch = await this.fetch;
                let response = await fetch(baseURL.replace('{maxId}', encodeURIComponent(requestedMaxId)), {headers: {'X-Override-Referer': 'https://m.douban.com/mine/statuses'}});
                if (response.status !== 200) {
                    throw new TaskError('豆瓣服务器返回错误');
                }
                assertNotChallengePage(null, '广播接口', response.url);
                let json = await response.json();
                if (!json || json.code || !Array.isArray(json.items)) {
                    throw new TaskError('广播接口响应格式错误');
                }
                apiPages++;
                const count = json.items.length;
                if (count === 0) {
                    break;
                }

                let nextMaxId = requestedMaxId;
                for (let item of json.items) {
                    let status = item.status;
                    if (!status) continue;
                    const statusId = String(status.id);
                    if (statusId === requestedMaxId) {
                        continue; // 豆瓣接口 max_id 包含边界，需跳过重复的一条以防触发数据库唯一键冲突
                    }
                    item.id = numericId(status.id, '广播');
                    item.created = Date.now();
                    nextMaxId = statusId;
                    if (await this.storage.status.get(item.id)) {
                        continue;
                    }
                    if (status.text && status.text.length >= 140 && status.text.endsWith('...')) {
                        item.status = await this.fetchStatusFulltext(statusId);
                    }
                    try {
                        await this.storage.status.add(item);
                    } catch (e) {
                        if (e.name === 'ConstraintError') {
                            // Timeline pages may overlap by more than their max_id boundary.
                            // A duplicate item must not terminate the whole backup.
                            this.logger?.debug?.(e.message);
                            continue;
                        }
                        throw e;
                    }
                    this.step();
                }

                // Avoid requesting the same page forever if Douban ignores or repeats a cursor.
                if (!nextMaxId || nextMaxId === requestedMaxId) {
                    if (json.items.every(item => String(item.status?.id) === requestedMaxId)) break;
                    throw new TaskError('广播分页未前进，已保存此前内容');
                }
                lastStatusId = nextMaxId;
                await this.storage.table('version').update('status', { lastId: lastStatusId });
            }
            const apiCount = await this.getStoredStatusCount();
            await recordDiagnostic(this.diagnosticRunId, 'status.api', {
                task: 'Status', pages: apiPages, count: apiCount, total: this.total,
            });
        }

        const storedBeforeWeb = await this.getStoredStatusCount();
        if (resumeWeb || (this.total > 0 && storedBeforeWeb < this.total)) {
            if (!resumeWeb) {
                this.logger?.warning(`广播移动接口仅返回 ${storedBeforeWeb} / ${this.total} 条，改用公开网页继续补齐。`);
                await recordDiagnostic(this.diagnosticRunId, 'status.fallback', {
                    task: 'Status', count: storedBeforeWeb, total: this.total,
                });
            }
            await this.crawlWeb(resumeWeb ? (this.checkpoint.nextPage || 1) : 1);
        }

        this.checkpoint = null;
        const finalCount = await this.getStoredStatusCount();
        if (finalCount > this.total) {
            this.total = finalCount;
        }
        this.completion = finalCount;
        const unavailable = Math.max(0, this.total - finalCount);
        if (unavailable > 0) {
            this.logger?.warning(`广播声明共有 ${this.total} 条，实际获取并保存 ${finalCount} 条，另有 ${unavailable} 条在豆瓣端已不可见或受查看范围限制。`);
        }
        await recordDiagnostic(this.diagnosticRunId, 'status.verified', {
            task: 'Status',
            count: finalCount,
            total: this.total,
            unavailable: unavailable > 0 ? unavailable : undefined,
        });
    }

    get name() {
        return '广播';
    }
}
