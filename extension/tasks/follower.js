'use strict';
import Task from '../services/Task.js';
import TaskError from '../services/TaskError.js';
import {numericId, validatePage, htmlPageCount, pageStep} from './_validation.js';
import {bulkPutPage} from './_batch.js';

const API_PAGE_SIZE = 50;
const WEB_PAGE_SIZE = 20;
const OTHER_USER_PAGE_SIZE = 70;
const URL_FOLLOWERS = 'https://m.douban.com/rexxar/api/v2/user/{uid}/followers?start={start}&count=50&ck={ck}&for_mobile=1';
const URL_FOLLOWERS_WEBPAGE = 'https://www.douban.com/contacts/rlist?start={start}';
const URL_FOLLOWERS_OTHER_USER = 'https://www.douban.com/people/{uid}/rev_contacts?start={start}';


export default class Follower extends Task {
    async crawlByApi() {
        let baseURL = URL_FOLLOWERS
            .replace('{ck}', this.session?.cookies?.ck || '')
            .replace('{uid}', this.targetUser.id);

        let total = null;
        const seenIds = new Set();
        for (let start = 0; total === null || start < total;) {
            let fetch = await this.fetch
            let response = await fetch(baseURL.replace('{start}', start), {headers: {'X-Override-Referer': 'https://m.douban.com/mine/follower'}});
            if (response.status !== 200) {
                throw new TaskError('豆瓣服务器返回错误');
            }
            let json = await response.json();
            total = this.total = validatePage(json, 'users', start);
            const step = pageStep(json, start, API_PAGE_SIZE, total);
            const rows = [];
            for (let user of json.users) {
                const userId = numericId(user?.id, '用户');
                if (seenIds.has(userId)) continue;
                seenIds.add(userId);
                rows.push({
                    version: this.jobId,
                    user: user,
                });
            }
            await bulkPutPage(this.storage, this.storage.follower, rows);
            for (let i = 0; i < rows.length; i++) this.step();
            start += step;
        }
    }

    async crawlByWebpage() {
        let totalPage = 1;
        for (let i = 0; i < totalPage; i ++) {
            let fetch = await this.fetch
            let response = await fetch(URL_FOLLOWERS_WEBPAGE.replace('{start}', i * WEB_PAGE_SIZE));
            if (response.status !== 200) {
                throw new TaskError('豆瓣服务器返回错误');
            }
            let html = this.parseHTML(await response.text());
            if (!html.querySelector('.user-list')) {
                throw new TaskError('无法识别被关注列表，请确认登录状态或页面是否需要验证');
            }
            totalPage = htmlPageCount(html, i + 1);
            const rows = [];
            for (let li of html.querySelectorAll('.user-list>li')) {
                let idText = li.id ? li.id.substr(1) : '';
                let avatar = li.querySelector('.face');
                let avatarSrc = avatar ? (avatar.getAttribute('src') || '') : '';
                let avatarAlt = avatar ? (avatar.getAttribute('alt') || '') : '';
                let userAnchor = li.querySelector('.info>h3>a');
                let userLink = userAnchor ? (userAnchor.getAttribute('href') || '') : '';
                let loc = null;
                let userInfo = li.querySelector('.info>p');
                if (userInfo && userInfo.children && userInfo.children.length === 3) {
                    loc = { name: (userInfo.firstChild?.textContent || userInfo.firstChild?.text || '').trim() };
                }
                let followInfo = userInfo ? userInfo.querySelectorAll('b') : [];
                let followers = followInfo[0] ? (followInfo[0].innerText || followInfo[0].text || '') : '';
                let following = followInfo[1] ? (followInfo[1].innerText || followInfo[1].text || '') : '';
                let uidMatch = userLink.match(/\/people\/([^\/]+)/);
                let uid = uidMatch ? uidMatch[1] : '';

                rows.push({
                    version: this.jobId,
                    user: {
                        avatar: avatarSrc,
                        id: idText,
                        loc: loc,
                        name: avatarAlt,
                        uid: uid,
                        uri: 'douban://douban.com/user/' + idText,
                        url: userLink,
                        followers_count: followers,
                        following_count: following,
                    }
                });
            }
            await bulkPutPage(this.storage, this.storage.follower, rows);
            for (let k = 0; k < rows.length; k++) this.step();
        }
    }

    async crawlOtherUserByWebpage() {
        let totalPage = 1;
        for (let i = 0; i < totalPage; i ++) {
            let fetch = await this.fetch
            let response = await fetch(
                URL_FOLLOWERS_OTHER_USER
                    .replace('{uid}', this.targetUser.id)
                    .replace('{start}', i * OTHER_USER_PAGE_SIZE)
            );
            if (response.status !== 200) {
                throw new TaskError('豆瓣服务器返回错误');
            }
            let html = this.parseHTML(await response.text());
            if (!html.querySelector('.obu')) {
                throw new TaskError('无法识别被关注列表，请确认页面是否需要验证');
            }
            totalPage = htmlPageCount(html, i + 1);
            const rows = [];
            for (let anchor of html.querySelectorAll('.obu .nbg')) {
                let avatar = anchor.querySelector('img');
                let avatarSrc = avatar ? (avatar.getAttribute('src') || '') : '';
                let avatarAlt = avatar ? (avatar.getAttribute('alt') || '') : '';
                let userLink = anchor.getAttribute('href') || '';
                let matches = avatarSrc.match(/\/icon\/u(\d+)-\d+.jpg$/);
                let idText = matches ? matches[1] : null;
                let uidMatch = userLink.match(/\/people\/([^\/]+)/);
                let uid = uidMatch ? uidMatch[1] : '';

                rows.push({
                    version: this.jobId,
                    user: {
                        avatar: avatarSrc,
                        id: idText,
                        name: avatarAlt,
                        uid: uid,
                        uri: 'douban://douban.com/user/' + (idText || uid),
                        url: userLink,
                    }
                });
            }
            await bulkPutPage(this.storage, this.storage.follower, rows);
            for (let k = 0; k < rows.length; k++) this.step();
        }
    }

    async run() {
        await this.storage.follower.where('version').equals(this.jobId).delete();
        this.total = (this.targetUser && this.targetUser.followers_count) || 0;
        if (this.total > 5000) {
            this.isOtherUser ?
                await this.crawlOtherUserByWebpage() :
                await this.crawlByWebpage();
        } else {
            await this.crawlByApi();
        }
        await this.storage.table('version').put({table: 'follower', version: this.jobId, updated: Date.now()});
        this.total = this.completion;
    }

    get name() {
        return '被关注';
    }
}
