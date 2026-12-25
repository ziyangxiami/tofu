'use strict';
import Task from '../services/Task.js';
import TaskError from '../services/TaskError.js';
import {recordDiagnostic} from '../services/diagnostics.js';
import {pageStep, assertNotChallengePage, DOUBAN_ALLOWED_HOSTS, validateHttpsUrl} from './_validation.js';


const PAGE_SIZE = 50;
const MAX_CHECKPOINT_VISITED = 50;
const URL_ANNOTATIONS = 'https://m.douban.com/rexxar/api/v2/user/{uid}/annotations?start={start}&count=50&ck={ck}&for_mobile=1';
const URL_ANNOTATIONS_WEB = 'https://book.douban.com/people/{uid}/annotation/';
const URL_TOPIC_API = 'https://m.douban.com/rexxar/api/v2/group/topic/{id}?ck={ck}';


export default class Annotation extends Task {
    async fetchTopicAnnotation(topicId, fallback = {}) {
        let fetch = await this.fetch;
        let apiURL = URL_TOPIC_API
            .replace('{id}', encodeURIComponent(topicId))
            .replace('{ck}', encodeURIComponent(this.session?.cookies?.ck || ''));
        let response = await fetch(apiURL, {headers: {'X-Override-Referer': 'https://m.douban.com/'}});
        if (response.status !== 200) {
            throw new TaskError('读书笔记正文获取失败，已保留旧备份');
        }
        assertNotChallengePage(null, '读书笔记接口', response.url);
        let json = await response.json();
        if (!json || json.code || String(json.id) !== String(topicId)) {
            throw new TaskError('无法识别读书笔记正文，已保留旧备份');
        }
        let content = typeof json.content === 'string' ? json.content : '';
        if (!content && !fallback.abstract) {
            throw new TaskError('无法识别读书笔记正文，已保留旧备份');
        }
        let figcaptionMatch = content.match(/<figcaption[^>]*>\s*(?:引自\s*)?([^<]+?)\s*<\/figcaption>/i);
        let title = json.title || fallback.title || '';
        return {
            fulltext: content || fallback.abstract || '',
            create_time: json.create_time || '',
            update_time: json.update_time || json.create_time || '',
            read_count: Number(json.read_count) || 0,
            comments_count: Number(json.comments_count) || fallback.comments_count || 0,
            rating: json.interest?.rating || null,
            abstract: json.abstract || fallback.abstract || '',
            title: title,
            chapter: figcaptionMatch ? figcaptionMatch[1].trim() : title,
            subject: json.subject || null,
        };
    }

    async fetchAnnotation(url) {
        const parsedUrl = validateHttpsUrl(url, {
            allowedHosts: DOUBAN_ALLOWED_HOSTS,
            label: '读书笔记页面地址',
            upgradeHttp: true,
        });
        let topicMatch = parsedUrl.pathname.match(/^(?:\/group)?\/topic\/(\d+)\/?$/);
        if (topicMatch) {
            let detail = await this.fetchTopicAnnotation(topicMatch[1]);
            return detail.fulltext;
        }
        let fetch = await this.fetch
        let response = await fetch(parsedUrl.href);
        if (response.status !== 200) {
            throw new TaskError('读书笔记正文获取失败，已保留旧备份');
        }
        let html = this.parseHTML(await response.text());
        assertNotChallengePage(html, '读书笔记页面', response.url);
        let node = html.querySelector('#link-report') || html.querySelector('.article') || html.querySelector('.annotation-content');
        if (!node) throw new TaskError('无法识别读书笔记正文，已保留旧备份');
        return node.innerHTML;
    }

    async fetchWebAnnotation(url, fallbackText = '') {
        const parsedUrl = validateHttpsUrl(url, {
            allowedHosts: DOUBAN_ALLOWED_HOSTS,
            label: '读书笔记页面地址',
            upgradeHttp: true,
        });
        let response = await this.fetch(parsedUrl.href);
        if (response.status !== 200) {
            throw new TaskError('读书笔记正文获取失败，已保留旧备份');
        }
        let html = this.parseHTML(await response.text());
        assertNotChallengePage(html, '读书笔记页面', response.url);
        let content = html.querySelector('#link-report');
        if (!content) throw new TaskError('无法识别读书笔记正文，已保留旧备份');
        let created = html.querySelector('.annotation-info .pubtime');
        let reads = html.querySelector('.rnote .pl.info span');
        let rating = html.querySelector('.profile [class*="rating"]');
        let ratingMatch = rating ? (rating.getAttribute('class') || '').match(/rating(\d+)-t/) : null;
        let readMatch = reads ? (reads.textContent || reads.text || '').match(/(\d+)/) : null;
        return {
            fulltext: content ? content.innerHTML : fallbackText,
            create_time: created ? (created.textContent || created.text || '').trim() : '',
            read_count: readMatch ? parseInt(readMatch[1]) : 0,
            rating: ratingMatch ? { value: parseInt(ratingMatch[1]) } : null,
        };
    }

    shouldFetchAnnotation(incoming, stored) {
        if (!stored || stored.fulltext == null) return true;
        for (const field of ['update_time', 'title', 'abstract', 'chapter', 'page']) {
            if (incoming[field] !== undefined && incoming[field] !== stored[field]) {
                return true;
            }
        }
        return false;
    }

    async saveAnnotation(annotation, subject, version, fetchDetail = null) {
        let annotationId = parseInt(annotation.id);
        if (isNaN(annotationId)) return;
        let row = await this.storage.annotation.get(annotationId);
        let effectiveSubject = subject;
        if (row) {
            let lastVersion = row.version;
            if (this.shouldFetchAnnotation(annotation, row.annotation)) {
                if (typeof fetchDetail === 'function') {
                    const fetched = await fetchDetail();
                    if (fetched?.annotation) annotation = fetched.annotation;
                    if (fetched?.subject) effectiveSubject = fetched.subject;
                }
                if (annotation.fulltext !== row.annotation?.fulltext) {
                    !row.history && (row.history = {});
                    row.history[lastVersion] = row.annotation;
                    // The public HTML fallback contains less subject metadata than
                    // the mobile/topic API. Preserve richer metadata.
                    annotation.subject = effectiveSubject?.rating ? effectiveSubject : (row.annotation.subject || effectiveSubject);
                    row.annotation = annotation;
                }
            } else if (effectiveSubject?.rating && !row.annotation.subject?.rating) {
                row.annotation.subject = effectiveSubject;
                row.subject = parseInt(effectiveSubject.id) || row.subject;
            }
            row.version = version;
        } else {
            if (typeof fetchDetail === 'function') {
                const fetched = await fetchDetail();
                if (fetched?.annotation) annotation = fetched.annotation;
                if (fetched?.subject) effectiveSubject = fetched.subject;
            }
            annotation.subject = effectiveSubject;
            row = {
                id: annotationId,
                version: version,
                subject: parseInt(effectiveSubject && effectiveSubject.id) || 0,
                annotation: annotation,
            };
        }
        await this.storage.annotation.put(row);
        this.step();
    }

    async crawlWebpage(version) {
        const checkpoint = this.checkpoint;
        let nextURL = checkpoint.nextURL;
        let visited = new Set(checkpoint.visited || []);
        let saved = checkpoint.saved || 0;
        let pages = checkpoint.pages || 0;
        let previousSignature = checkpoint.lastPageSignature || '';
        this.total = saved;
        this.completion = saved;

        while (nextURL) {
            nextURL = validateHttpsUrl(nextURL, {
                allowedHosts: DOUBAN_ALLOWED_HOSTS,
                label: '读书笔记分页地址',
                upgradeHttp: true,
            }).href;
            if (visited.has(nextURL)) {
                throw new TaskError('豆瓣读书笔记分页重复，已保存此前页面');
            }
            let response = await this.fetch(nextURL);
            if (response.status !== 200) {
                throw new TaskError('豆瓣读书笔记公开页面返回错误');
            }
            let html = this.parseHTML(await response.text());
            assertNotChallengePage(html, '读书笔记页面', response.url);
            let pageIds = [];
            let groups = html.querySelectorAll('.annotations-item');
            for (let group of groups) {
                let subjectLink = group.querySelector('.annotations-context>h3>a');
                let subjectHref = subjectLink ? (subjectLink.getAttribute('href') || '') : '';
                let subjectMatch = subjectHref.match(/\/annotation\/(\d+)\/?/);
                let cover = group.querySelector('.book-cover img');
                let subject = {
                    id: subjectMatch ? subjectMatch[1] : '0',
                    title: subjectLink ? (subjectLink.getAttribute('title') || (subjectLink.textContent || subjectLink.text || '').trim()) : '',
                    url: subjectMatch ? `https://book.douban.com/subject/${subjectMatch[1]}/` : subjectHref,
                    card_subtitle: '',
                    pic: { normal: cover ? (cover.getAttribute('src') || '') : '' },
                    null_rating_reason: '公开页面未提供评分',
                };
                for (let item of group.querySelectorAll('.rnotes>li.item')) {
                    let link = item.querySelector('h5>a');
                    let rawUrl = link ? (link.getAttribute('href') || '').trim() : '';
                    let parsedUrl;
                    try {
                        parsedUrl = validateHttpsUrl(rawUrl, {
                            baseUrl: nextURL,
                            allowedHosts: DOUBAN_ALLOWED_HOSTS,
                            label: '读书笔记页面地址',
                            upgradeHttp: true,
                        });
                    } catch (_) {
                        continue;
                    }
                    let url = parsedUrl.href;
                    let annMatch = parsedUrl.pathname.match(/^\/annotation\/(\d+)\/?$/);
                    let topicMatch = !annMatch ? parsedUrl.pathname.match(/^(?:\/group)?\/topic\/(\d+)\/?$/) : null;
                    if (!annMatch && !topicMatch) continue;
                    let itemId = annMatch ? annMatch[1] : topicMatch[1];
                    pageIds.push((topicMatch ? 'topic:' : 'ann:') + itemId);
                    let abstractNode = item.querySelector('.abstract');
                    let abstract = abstractNode ? (abstractNode.textContent || abstractNode.text || '').trim() : '';
                    let commentsLink = item.querySelector('a[href*="#comments"]');
                    let commentsMatch = commentsLink ? (commentsLink.textContent || commentsLink.text || '').match(/(\d+)/) : null;
                    let commentsCount = commentsMatch ? parseInt(commentsMatch[1]) : 0;
                    let title = link ? (link.textContent || link.text || '').trim() : '';
                    let baseAnnotation = {
                        id: itemId,
                        url: url,
                        title: title,
                        abstract: abstract,
                        comments_count: commentsCount,
                    };
                    if (topicMatch) baseAnnotation.source_type = 'topic';
                    this.total += 1;
                    await this.saveAnnotation(baseAnnotation, subject, version, async () => {
                        let detail;
                        let effectiveSubject = subject;
                        if (topicMatch) {
                            detail = await this.fetchTopicAnnotation(itemId, {title, abstract, comments_count: commentsCount});
                            if (detail.subject) effectiveSubject = detail.subject;
                        } else {
                            detail = await this.fetchWebAnnotation(url, abstract);
                        }
                        let {subject: _detailSubject, ...detailFields} = detail;
                        let annotation = {
                            id: itemId,
                            url: url,
                            title: title,
                            chapter: title,
                            page: '',
                            abstract: abstract,
                            comments_count: commentsCount,
                            ...detailFields,
                        };
                        if (topicMatch) annotation.source_type = 'topic';
                        return {annotation, subject: effectiveSubject};
                    });
                    saved += 1;
                }
            }

            let nextLink = html.querySelector('.paginator .next a');
            let href = nextLink ? (nextLink.getAttribute('href') || '').trim() : '';
            let followingURL = href ? validateHttpsUrl(href, {
                baseUrl: nextURL,
                allowedHosts: DOUBAN_ALLOWED_HOSTS,
                label: '读书笔记分页地址',
                upgradeHttp: true,
            }).href : null;
            if (visited.size > 0 && pageIds.length === 0) {
                throw new TaskError('豆瓣读书笔记续页未返回内容，已保留旧备份');
            }
            let signature = `${pageIds.length}:${pageIds[0] || ''}:${pageIds.at(-1) || ''}`;
            if (followingURL && signature === previousSignature) {
                throw new TaskError('豆瓣读书笔记分页内容重复，已保存此前页面');
            }
            visited.add(nextURL);
            pages++;
            this.checkpoint = {
                kind: 'annotation-web', nextURL: followingURL,
                visited: [...visited].slice(-MAX_CHECKPOINT_VISITED), saved, pages,
                lastPageSignature: signature,
            };
            await this.saveCheckpoint?.();
            if (pages === 1 || pages % 5 === 0 || !followingURL) {
                await recordDiagnostic(this.diagnosticRunId, 'annotation.page', {
                    task: 'Annotation', pages, count: saved, apiGroups: groups.length,
                });
            }
            previousSignature = signature;
            nextURL = followingURL;
        }
        this.checkpoint = null;
        await this.saveCheckpoint?.();
        await recordDiagnostic(this.diagnosticRunId, 'annotation.fallback', {
            task: 'Annotation', pages, count: saved,
        });
        if (saved === 0) {
            this.logger.warning('移动接口和公开页面均未找到读书笔记，请下载诊断日志反馈。');
        }
    }

    async supplementWebTopicAnnotations(version, seenIds) {
        let nextURL = URL_ANNOTATIONS_WEB.replace('{uid}', encodeURIComponent(this.targetUser?.uid || this.targetUser?.id || ''));
        let visited = new Set();
        while (nextURL) {
            if (visited.has(nextURL)) break;
            visited.add(nextURL);
            let response = await (await this.fetch)(nextURL);
            if (!response || response.status !== 200 || typeof response.text !== 'function') break;
            let html = this.parseHTML(await response.text());
            assertNotChallengePage(html, '读书笔记页面', response.url);
            let groups = html.querySelectorAll('.annotations-item');
            if (groups.length === 0) break;
            let foundNewTopic = false;
            for (let group of groups) {
                let subjectLink = group.querySelector('.annotations-context>h3>a');
                let subjectHref = subjectLink ? (subjectLink.getAttribute('href') || '') : '';
                let subjectMatch = subjectHref.match(/\/annotation\/(\d+)\/?/);
                let cover = group.querySelector('.book-cover img');
                let subject = {
                    id: subjectMatch ? subjectMatch[1] : '0',
                    title: subjectLink ? (subjectLink.getAttribute('title') || (subjectLink.textContent || subjectLink.text || '').trim()) : '',
                    url: subjectMatch ? `https://book.douban.com/subject/${subjectMatch[1]}/` : subjectHref,
                    card_subtitle: '',
                    pic: { normal: cover ? (cover.getAttribute('src') || '') : '' },
                    null_rating_reason: '公开页面未提供评分',
                };
                for (let item of group.querySelectorAll('.rnotes>li.item')) {
                    let link = item.querySelector('h5>a');
                    let rawUrl = link ? (link.getAttribute('href') || '').trim() : '';
                    let parsedUrl;
                    try {
                        parsedUrl = validateHttpsUrl(rawUrl, {
                            baseUrl: nextURL,
                            allowedHosts: DOUBAN_ALLOWED_HOSTS,
                            label: '读书笔记页面地址',
                            upgradeHttp: true,
                        });
                    } catch (_) {
                        continue;
                    }
                    let url = parsedUrl.href;
                    let topicMatch = parsedUrl.pathname.match(/^(?:\/group)?\/topic\/(\d+)\/?$/);
                    if (!topicMatch) continue;
                    let itemId = topicMatch[1];
                    if (seenIds.has(`topic:${itemId}`)) continue;
                    seenIds.add(`topic:${itemId}`);
                    foundNewTopic = true;
                    let abstractNode = item.querySelector('.abstract');
                    let abstract = abstractNode ? (abstractNode.textContent || abstractNode.text || '').trim() : '';
                    let commentsLink = item.querySelector('a[href*="#comments"]');
                    let commentsMatch = commentsLink ? (commentsLink.textContent || commentsLink.text || '').match(/(\d+)/) : null;
                    let commentsCount = commentsMatch ? parseInt(commentsMatch[1]) : 0;
                    let title = link ? (link.textContent || link.text || '').trim() : '';
                    let baseAnnotation = {
                        id: itemId,
                        url: url,
                        title: title,
                        abstract: abstract,
                        comments_count: commentsCount,
                        source_type: 'topic',
                    };
                    this.total += 1;
                    await this.saveAnnotation(baseAnnotation, subject, version, async () => {
                        let detail = await this.fetchTopicAnnotation(itemId, {title, abstract, comments_count: commentsCount});
                        let effectiveSubject = detail.subject || subject;
                        let {subject: _detailSubject, ...detailFields} = detail;
                        let annotation = {
                            id: itemId,
                            url: url,
                            title: title,
                            chapter: title,
                            page: '',
                            abstract: abstract,
                            comments_count: commentsCount,
                            source_type: 'topic',
                            ...detailFields,
                        };
                        return {annotation, subject: effectiveSubject};
                    });
                }
            }
            if (!foundNewTopic) break;
            let nextLink = html.querySelector('.paginator .next a');
            let href = nextLink ? (nextLink.getAttribute('href') || '').trim() : '';
            nextURL = href ? validateHttpsUrl(href, {
                baseUrl: nextURL,
                allowedHosts: DOUBAN_ALLOWED_HOSTS,
                label: '读书笔记分页地址',
                upgradeHttp: true,
            }).href : null;
        }
    }

    async run() {
        let version = this.jobId;

        if (this.checkpoint?.kind === 'annotation-web') {
            await this.crawlWebpage(version);
            this.total = Math.max(this.total, this.completion);
            await this.storage.table('version').put({table: 'annotation', version: version, updated: Date.now()});
            this.complete();
            return;
        }

        let baseURL = URL_ANNOTATIONS
            .replace('{ck}', this.session?.cookies?.ck || '')
            .replace('{uid}', this.targetUser.id);

        let total = null;
        let useWebFallback = false;
        let fallbackReason;
        let seenIds = new Set();
        for (let start = 0, i = 0; total === null || start < total; i++) {
            let fetch = await this.fetch
            let response = await fetch(baseURL.replace('{start}', start), {headers: {'X-Override-Referer': 'https://m.douban.com/'}});
            if (response.status !== 200) {
                useWebFallback = true;
                fallbackReason = 'http_error';
                await recordDiagnostic(this.diagnosticRunId, 'annotation.api', {
                    task: 'Annotation', status: response.status, reason: fallbackReason,
                    isOther: this.isOtherUser,
                });
                break;
            }
            let json = await response.json();
            total = this.total = parseInt(json?.total) || 0;
            const step = pageStep(json, start, PAGE_SIZE, this.total);
            const collections = json?.collections;
            if (i === 0) {
                await recordDiagnostic(this.diagnosticRunId, 'annotation.api', {
                    task: 'Annotation', status: response.status, apiTotal: this.total,
                    apiGroups: Array.isArray(collections) ? collections.length : 0,
                    isOther: this.isOtherUser,
                });
            }
            if (!Array.isArray(collections)) {
                useWebFallback = true;
                fallbackReason = 'invalid_response';
                break;
            }
            // The mobile endpoint can return zero for the signed-in account too.
            if (i === 0 && this.total === 0 && collections.length === 0) {
                useWebFallback = true;
                fallbackReason = 'empty_response';
                break;
            }
            if (this.total > 0 && collections.length === 0 && start < this.total) {
                if (i === 0) {
                    useWebFallback = true;
                    fallbackReason = 'invalid_response';
                    break;
                }
                throw new TaskError('读书笔记接口后续分页返回空列表，已保留旧备份');
            }
            for (let collection of collections) {
                let subject = collection.subject;
                for (let annotation of collection.annotations || []) {
                    let isTopic = /\/topic\/(\d+)\/?/.test(String(annotation.url || ''));
                    seenIds.add(`${isTopic ? 'topic' : 'ann'}:${annotation.id}`);
                    await this.saveAnnotation(annotation, subject, version, async () => {
                        annotation.fulltext = await this.fetchAnnotation(annotation.url);
                        return {annotation};
                    });
                }
            }
            start += step;
        }
        if (useWebFallback) {
            await recordDiagnostic(this.diagnosticRunId, 'annotation.fallback', {
                task: 'Annotation', reason: fallbackReason,
            });
            this.logger.warning('移动接口未返回公开读书笔记，改用豆瓣读书公开页面备份。');
            this.checkpoint = {
                kind: 'annotation-web',
                nextURL: URL_ANNOTATIONS_WEB.replace('{uid}', this.targetUser.id),
                visited: [], saved: 0, pages: 0, lastPageSignature: '',
            };
            await this.saveCheckpoint?.();
            await this.crawlWebpage(version);
        } else {
            await this.supplementWebTopicAnnotations(version, seenIds);
        }
        this.total = Math.max(this.total, this.completion);
        await this.storage.table('version').put({table: 'annotation', version: version, updated: Date.now()});
        this.complete();
    }

    get name() {
        return '笔记';
    }
}
