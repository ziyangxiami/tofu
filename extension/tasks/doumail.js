'use strict';
import Task from '../services/Task.js';
import TaskError from '../services/TaskError.js';
import {numericId, htmlPageCount} from './_validation.js';
import {bulkPutPage} from './_batch.js';
import {recordDiagnostic} from '../services/diagnostics.js';


const PAGE_SIZE = 20;
const URL_DOUMAIL = 'https://www.douban.com/doumail/?start={start}';
const URL_DOUMAIL_LOAD_MORE = 'https://www.douban.com/j/doumail/loadmore';

function parseLoadMoreFlag(value) {
    if (value === undefined || value === null || value === false || value === 0) {
        return false;
    }
    if (value === true) {
        return true;
    }
    if (typeof value === 'number') {
        return Number.isSafeInteger(value) && value > 0 ? true : null;
    }
    if (typeof value === 'string') {
        const normalized = value.trim().toLowerCase();
        if (normalized === '' || normalized === '0' || normalized === 'false') {
            return false;
        }
        if (normalized === 'true') {
            return true;
        }
        if (/^\d+$/.test(normalized)) {
            const parsed = Number(normalized);
            if (Number.isSafeInteger(parsed)) {
                return parsed > 0;
            }
        }
    }
    return null;
}


export default class Doumail extends Task {
    async run() {
        if (this.isOtherUser) {
            throw new TaskError('不能备份其他用户的豆邮');
        }
        this.warning = null;
        let pageCount = 1;
        const seenContacts = new Set();
        let savedContacts = 0;
        let failedContacts = 0;
        for (let i = 0; i < pageCount; i ++) {
            let fetch = await this.fetch
            let response = await fetch(URL_DOUMAIL.replace('{start}', i * PAGE_SIZE));
            if (response.status != 200) {
                throw new TaskError('豆瓣服务器返回错误');
            }
            let html = this.parseHTML(await response.text());
            if (!html.querySelector('.doumail-list')) {
                throw new TaskError('无法识别豆邮列表，请确认登录状态或页面是否需要验证');
            }
            try {
                pageCount = htmlPageCount(html, i + 1);
            } catch (error) {
                await recordDiagnostic(this.diagnosticRunId, 'doumail.pagination', {
                    task: 'Doumail', pages: i + 1, reason: 'invalid_response',
                });
                throw error;
            }
            this.total = pageCount * PAGE_SIZE;
            const contacts = html.querySelectorAll('.doumail-list>ul>li');
            if (contacts.length === 0 && (i > 0 || pageCount > 1)) {
                await recordDiagnostic(this.diagnosticRunId, 'doumail.pagination', {
                    task: 'Doumail', pages: i + 1, apiGroups: 0, reason: 'empty_response',
                });
                throw new TaskError('豆邮分页未返回会话，已保留旧备份');
            }
            const pageContacts = [];
            for (let contact of contacts) {
                let operationAnchor = contact.querySelector('.operations>.post_link.report');
                let userId = numericId(operationAnchor?.dataset?.id || operationAnchor?.getAttribute('data-id'), '豆邮联系人');
                if (seenContacts.has(userId)) throw new TaskError('豆邮会话分页重复，已保留旧备份');
                seenContacts.add(userId);
                let contactName = operationAnchor ? (operationAnchor.dataset?.sname || operationAnchor.getAttribute('data-sname') || '') : '';
                let contactUrl = operationAnchor ? (operationAnchor.dataset?.slink || operationAnchor.getAttribute('data-slink') || '') : '';
                let contactAvatarImg = contact.querySelector('.pic img');
                let contactAvatar = contactAvatarImg ? (contactAvatarImg.getAttribute('src') || '') : null;
                let time = contact.querySelector('.title>.sender>.time')?.text?.trim() || '';
                let abstract = contact.querySelector('.title>p')?.text?.trim() || '';
                let doumailAnchor = contact.querySelector('.title .url');
                let doumailUrl = doumailAnchor ? (doumailAnchor.getAttribute('href') || '') : '';
                let doumailContact = {
                    id: userId,
                    contact: {
                        id: userId,
                        name: contactName,
                        url: contactUrl,
                        avatar: contactAvatar,
                    },
                    time: time,
                    url: doumailUrl,
                    abstract: abstract,
                    rank: new Date(time).getTime() || 0,
                };
                let readMore = true;
                let lastDate = null;
                let contactFailed = false;
                const seenPages = new Set();
                const pendingMessages = [];
                const flushPendingMessages = async () => {
                    if (pendingMessages.length === 0) return;
                    const batch = pendingMessages.splice(0, pendingMessages.length);
                    await bulkPutPage(this.storage, this.storage.doumail, batch);
                };
                for (let start = 0, mailPage = 1; readMore; start += PAGE_SIZE, mailPage++) {
                    let postData = new URLSearchParams();
                    postData.append('start', start);
                    postData.append('target_id', userId);
                    postData.append('ck', this.session?.cookies?.ck || '');
                    let fetch = await this.fetch
                    let response = await fetch(URL_DOUMAIL_LOAD_MORE, {
                        headers: {'X-Override-Referer': doumailUrl},
                        method: 'POST',
                        body: postData,
                    });
                    if (response.status != 200) {
                        await recordDiagnostic(this.diagnosticRunId, 'doumail.loadmore', {
                            task: 'Doumail',
                            reason: 'http_error',
                            status: response.status,
                            pages: mailPage,
                            count: savedContacts,
                            failedCount: failedContacts,
                        });
                        throw new TaskError('豆瓣服务器返回错误');
                    }
                    let json = await response.json();
                    if (!json || typeof json !== 'object' || Array.isArray(json)) {
                        await recordDiagnostic(this.diagnosticRunId, 'doumail.loadmore', {
                            task: 'Doumail',
                            reason: 'invalid_response',
                            pages: mailPage,
                            count: savedContacts,
                            failedCount: failedContacts,
                        });
                        throw new TaskError('豆邮接口返回错误或无效内容');
                    }
                    if (json.err) {
                        failedContacts++;
                        contactFailed = true;
                        const displayName = contactName || '未知联系人';
                        this.logger?.warning?.(`豆邮联系人「${displayName}」第 ${mailPage} 页返回接口错误，已跳过该会话。`);
                        await recordDiagnostic(this.diagnosticRunId, 'doumail.loadmore', {
                            task: 'Doumail',
                            reason: 'api_error',
                            pages: mailPage,
                            count: savedContacts,
                            failedCount: failedContacts,
                        });
                        break;
                    }
                    const nextReadMore = parseLoadMoreFlag(json.more);
                    if (typeof json.html !== 'string' || nextReadMore === null) {
                        await recordDiagnostic(this.diagnosticRunId, 'doumail.loadmore', {
                            task: 'Doumail',
                            reason: 'invalid_response',
                            pages: mailPage,
                            count: savedContacts,
                            failedCount: failedContacts,
                        });
                        throw new TaskError('豆邮接口返回错误或无效内容');
                    }
                    readMore = nextReadMore;
                    if (seenPages.has(json.html) || (readMore && !json.html.trim())) {
                        await flushPendingMessages();
                        throw new TaskError('豆邮分页内容重复或缺失，已保存此前内容');
                    }
                    seenPages.add(json.html);
                    let doumailList = this.parseHTML(json.html);
                    // The service-worker parser wraps HTML fragments in
                    // <html><body>; iterate the messages inside that wrapper.
                    let mailBody = doumailList.querySelector('body') || doumailList;
                    let messages = 0;
                    for (let div of mailBody.children) {
                        if (div.classList && div.classList.contains('split-line')) {
                            lastDate = (div.innerText || div.text || '').trim();
                        } else if (div.classList && div.classList.contains('chat')) {
                            let chatId = numericId(div.getAttribute('data') || div.getAttribute('data-id'), '豆邮');
                            messages++;
                            let time = div.querySelector('.info>.time')?.text?.trim() || '';
                            let datetime = `${lastDate || ''} ${time}`.trim();
                            let senderAvatarImg = div.querySelector('.pic img');
                            let senderAvatar = senderAvatarImg ? (senderAvatarImg.getAttribute('src') || '') : null;
                            let senderName = senderAvatarImg ? (senderAvatarImg.getAttribute('alt') || '') : '';
                            let senderAnchor = div.querySelector('.pic>a');
                            let senderUrl = senderAnchor ? (senderAnchor.getAttribute('href') || '') : null;
                            let content = div.querySelector('.content');
                            let contentSender = content ? content.querySelector('div.sender') : null;
                            contentSender && contentSender.remove();
                            pendingMessages.push({
                                id: chatId,
                                contact: userId,
                                sender: {
                                    avatar: senderAvatar,
                                    name: senderName,
                                    url: senderUrl,
                                },
                                datetime: datetime,
                                content: content ? content.innerHTML : '',
                            });
                        }
                    }
                    if (readMore && messages === 0) {
                        await flushPendingMessages();
                        throw new TaskError('豆邮分页未返回消息，已保存此前内容');
                    }
                }
                if (contactFailed) {
                    continue;
                }
                await flushPendingMessages();
                pageContacts.push(doumailContact);
                savedContacts++;
                this.step();
            }
            await bulkPutPage(this.storage, this.storage.doumailContact, pageContacts);
        }
        if (failedContacts > 0 && savedContacts === 0) {
            throw new TaskError('豆邮接口返回错误或无效内容');
        }
        if (failedContacts > 0) {
            this.warning = `部分豆邮会话接口返回错误（跳过 ${failedContacts} 个会话），已保存 ${savedContacts} 个有效会话。`;
            this.logger?.warning?.(this.warning);
        }
        // pageCount * PAGE_SIZE is only an estimate while scanning. The last
        // page can have fewer contacts; do not inflate the final saved count.
        this.total = this.completion;
        this.complete();
    }

    get name() {
        return '豆邮';
    }
}
