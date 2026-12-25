'use strict';
import Task from '../services/Task.js';
import TaskError from '../services/TaskError.js';
import {recordDiagnostic} from '../services/diagnostics.js';
import {numericId, validatePage, pageStep, assertNotChallengePage, DOUBAN_ALLOWED_HOSTS, validateHttpsUrl} from './_validation.js';


const PAGE_SIZE = 50;
const URL_NOTES = 'https://m.douban.com/rexxar/api/v2/user/{uid}/notes?start={start}&count=50&ck={ck}&for_mobile=1';
const URL_NOTES_WEB = 'https://www.douban.com/people/{uid}/notes';
const URL_TOPIC_API = 'https://m.douban.com/rexxar/api/v2/group/topic/{id}?ck={ck}';


function cleanText(node) {
    return (node?.innerText || node?.textContent || node?.text || '').replace(/\s+/g, ' ').trim();
}


export default class Note extends Task {
    async fetchTopicNote(topicId, fallback = {}) {
        let fetch = await this.fetch;
        let url = URL_TOPIC_API
            .replace('{id}', encodeURIComponent(topicId))
            .replace('{ck}', encodeURIComponent(this.session?.cookies?.ck || ''));
        let response = await fetch(url, {headers: {'X-Override-Referer': 'https://m.douban.com/'}});
        if (response.status != 200) {
            throw new TaskError('日记正文获取失败，已保留旧备份');
        }
        assertNotChallengePage(null, '日记接口', response.url);
        let json = await response.json();
        if (!json || json.code || String(json.id) !== String(topicId)) {
            throw new TaskError('无法识别日记正文，已保留旧备份');
        }
        let content = typeof json.content === 'string' ? json.content : '';
        if (!content && !fallback.abstract) {
            throw new TaskError('无法识别日记正文，已保留旧备份');
        }
        return {
            id: String(topicId),
            type: 'topic',
            subtype: json.subtype || 'note',
            title: json.title || fallback.title || '',
            url: json.url || fallback.url || `https://www.douban.com/topic/${topicId}/`,
            create_time: json.create_time || fallback.create_time || '',
            update_time: json.update_time || json.create_time || fallback.create_time || '',
            abstract: json.abstract || fallback.abstract || '',
            cover_url: json.cover_url || '',
            comments_count: Number(json.comments_count) || 0,
            read_count: Number(json.read_count) || 0,
            like_count: Number(json.like_count) || 0,
            is_private: Boolean(json.is_private),
            fulltext: content || fallback.abstract || '',
        };
    }

    async fetchNote(url) {
        const parsedUrl = validateHttpsUrl(url, {
            allowedHosts: DOUBAN_ALLOWED_HOSTS,
            label: '日记页面地址',
            upgradeHttp: true,
        });
        let topicMatch = parsedUrl.pathname.match(/^(?:\/group)?\/topic\/(\d+)\/?$/);
        if (topicMatch) {
            let topic = await this.fetchTopicNote(topicMatch[1], {url: parsedUrl.href});
            return topic.fulltext;
        }
        let fetch = await this.fetch
        let response = await fetch(parsedUrl.href);
        if (response.status != 200) {
            throw new TaskError('日记正文获取失败，已保留旧备份');
        }
        let html = this.parseHTML(await response.text());
        assertNotChallengePage(html, '日记页面', response.url);
        let node = html.querySelector('#link-report>.note') || html.querySelector('#link-report') || html.querySelector('.note-content');
        if (!node) throw new TaskError('无法识别日记正文，已保留旧备份');
        return node.innerHTML;
    }

    async saveNoteRow(noteId, note, version, {fetchFulltext = true} = {}) {
        let row = await this.storage.note.get(noteId);
        if (row) {
            let lastVersion = row.version;
            row.version = version;
            if (note.update_time != row.note.update_time || row.note.fulltext == undefined || (note.fulltext && note.fulltext !== row.note.fulltext)) {
                !row.history && (row.history = {});
                row.history[lastVersion] = row.note;
                if (fetchFulltext && note.fulltext == undefined) {
                    note.fulltext = await this.fetchNote(note.url);
                }
                row.note = note;
            }
        } else {
            if (fetchFulltext && note.fulltext == undefined) {
                note.fulltext = await this.fetchNote(note.url);
            }
            row = {
                id: noteId,
                version: version,
                note: note,
            };
        }
        await this.storage.note.put(row);
        this.step();
    }

    async crawlWebNotes(version, seenIds, {fullCrawl = false} = {}) {
        const user = encodeURIComponent(this.targetUser?.uid || this.targetUser?.id || '');
        if (!user) return;
        let nextURL = URL_NOTES_WEB.replace('{uid}', user);
        const visited = new Set();
        while (nextURL) {
            if (visited.has(nextURL)) break;
            visited.add(nextURL);
            let fetch = await this.fetch;
            let response = await fetch(nextURL, {headers: {'X-Override-Referer': 'https://www.douban.com/'}});
            if (!response || typeof response.text !== 'function') break;
            if (response.status !== 200) {
                if (fullCrawl) {
                    throw new TaskError('豆瓣日记公开页面读取失败，已保留旧备份');
                }
                break;
            }
            let html = this.parseHTML(await response.text());
            assertNotChallengePage(html, '日记列表页面', response.url);
            let links = html.querySelectorAll('.note-list .note-title a, .note-header h3 a, .note-container h3 a');
            if (links.length === 0) break;

            let foundNewOnPage = false;
            const seenPageHrefs = new Set();
            for (let link of links) {
                let rawHref = (link.getAttribute?.('href') || '').trim();
                if (!rawHref) continue;
                let parsedHref;
                try {
                    parsedHref = validateHttpsUrl(rawHref, {
                        baseUrl: nextURL,
                        allowedHosts: DOUBAN_ALLOWED_HOSTS,
                        label: '日记页面地址',
                        upgradeHttp: true,
                    });
                } catch (_) {
                    continue;
                }
                let href = parsedHref.href;
                if (seenPageHrefs.has(href)) continue;
                seenPageHrefs.add(href);

                let topicMatch = parsedHref.pathname.match(/^(?:\/group)?\/topic\/(\d+)\/?$/);
                let noteMatch = !topicMatch ? parsedHref.pathname.match(/^\/note\/(\d+)\/?$/) : null;
                if (!topicMatch && !noteMatch) continue;

                let noteId = numericId(topicMatch ? topicMatch[1] : noteMatch[1], '日记');
                if (seenIds.has(noteId)) continue;
                seenIds.add(noteId);
                foundNewOnPage = true;

                let container = link.closest?.('.note-container') || link.parentNode?.parentNode?.parentNode;
                let fallbackTitle = cleanText(link);
                let fallbackDate = cleanText(container?.querySelector?.('.pub-date'));
                let fallbackAbstract = cleanText(container?.querySelector?.('.note, .abstract, p'));

                if (topicMatch) {
                    let topicNote = await this.fetchTopicNote(topicMatch[1], {
                        url: href,
                        title: fallbackTitle,
                        create_time: fallbackDate,
                        abstract: fallbackAbstract,
                    });
                    await this.saveNoteRow(noteId, topicNote, version, {fetchFulltext: false});
                } else {
                    let fulltext = await this.fetchNote(href);
                    let webNote = {
                        id: String(noteId),
                        title: fallbackTitle,
                        url: href,
                        create_time: fallbackDate,
                        update_time: fallbackDate,
                        abstract: fallbackAbstract,
                        comments_count: 0,
                        read_count: 0,
                        fulltext,
                    };
                    await this.saveNoteRow(noteId, webNote, version, {fetchFulltext: false});
                }
                if (this.completion > this.total) this.total = this.completion;
            }

            if (!fullCrawl && !foundNewOnPage) break;
            let nextLink = html.querySelector('.paginator .next a');
            let nextHref = nextLink ? (nextLink.getAttribute?.('href') || '').trim() : '';
            nextURL = nextHref ? validateHttpsUrl(nextHref, {
                baseUrl: nextURL,
                allowedHosts: DOUBAN_ALLOWED_HOSTS,
                label: '日记分页地址',
                upgradeHttp: true,
            }).href : null;
        }
    }

    async fetchNotesPage(url, start) {
        const page = Math.floor(start / PAGE_SIZE) + 1;
        const isOther = Boolean(this.isOtherUser);
        for (let attempt = 1; attempt <= 2; attempt++) {
            const fetch = await this.fetch;
            const response = await fetch(url, {headers: {'X-Override-Referer': 'https://m.douban.com/mine/notes'}});
            if (response.status != 200) {
                await recordDiagnostic(this.diagnosticRunId, 'note.api', {
                    task: 'Note',
                    status: response.status,
                    pages: page,
                    attempt,
                    reason: 'http_error',
                    isOther,
                });
                if (this.isOtherUser && start === 0 && (response.status === 400 || response.status === 403)) {
                    return {fallbackToWeb: true};
                }
                throw new TaskError('豆瓣服务器返回错误');
            }
            assertNotChallengePage(null, '日记接口', response.url);
            const json = await response.json();
            if (!json) {
                await recordDiagnostic(this.diagnosticRunId, 'note.api', {
                    task: 'Note',
                    status: response.status,
                    pages: page,
                    attempt,
                    reason: 'invalid_response',
                    isOther,
                });
                validatePage(json, 'notes', start);
            }
            if (json.code) {
                const code = Number(json.code);
                const isAuthError = code === 401 || code === 403;
                await recordDiagnostic(this.diagnosticRunId, 'note.api', {
                    task: 'Note',
                    status: response.status,
                    pages: page,
                    attempt,
                    reason: 'invalid_response',
                    isOther,
                });
                if (!isAuthError && attempt === 1) continue;
                validatePage(json, 'notes', start);
            }
            const notes = Array.isArray(json.notes) ? json.notes : null;
            const totalText = String(json.total ?? '');
            const total = /^\d+$/.test(totalText) ? Number(totalText) : NaN;
            const validTotal = Number.isSafeInteger(total) && total >= 0;
            const emptyPage = Boolean(notes) && validTotal && start < total && notes.length === 0;
            const invalidPayload = !notes || !validTotal || (total === 0 && notes.length > 0);
            await recordDiagnostic(this.diagnosticRunId, 'note.api', {
                task: 'Note',
                status: response.status,
                pages: page,
                attempt,
                apiTotal: validTotal ? total : undefined,
                count: notes ? notes.length : undefined,
                reason: emptyPage ? 'empty_response' : (invalidPayload ? 'invalid_response' : undefined),
                isOther,
            });
            if (emptyPage && attempt === 1) continue;
            return {
                json,
                total: validatePage(json, 'notes', start),
                fallbackToWeb: false,
            };
        }
    }

    async run() {
        let version = this.jobId;
        this.total = (this.targetUser && this.targetUser.notes_count) || 0;

        let baseURL = URL_NOTES
            .replace('{ck}', this.session?.cookies?.ck || '')
            .replace('{uid}', this.targetUser.id);

        let total = null;
        const seenIds = new Set();
        let fallbackToWeb = false;
        for (let start = 0; total === null || start < total;) {
            const page = await this.fetchNotesPage(baseURL.replace('{start}', start), start);
            if (page.fallbackToWeb) {
                fallbackToWeb = true;
                break;
            }
            const {json} = page;
            total = this.total = page.total;
            const step = pageStep(json, start, PAGE_SIZE, total);
            for (let note of json.notes) {
                const noteId = numericId(note.id, '日记');
                if (seenIds.has(noteId)) continue;
                seenIds.add(noteId);
                await this.saveNoteRow(noteId, note, version);
            }
            start += step;
        }
        await this.crawlWebNotes(version, seenIds, {fullCrawl: fallbackToWeb});
        await this.storage.table('version').put({table: 'note', version: version, updated: Date.now()});
        this.total = this.completion;
    }

    get name() {
        return '日记';
    }
}
