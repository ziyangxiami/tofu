import Storage from './storage.js';

export function formatRating(subject) {
    const value = subject?.rating?.value;
    const rating = value === null || value === undefined || value === '' ? NaN : Number(value);
    return Number.isFinite(rating) ? rating.toFixed(1) : (subject?.null_rating_reason || '');
}

async function collectRows(collection) {
    if (typeof collection?.toArray === 'function') return await collection.toArray();
    const rows = [];
    const iterable = typeof collection?.each === 'function' ? collection : collection?.reverse?.();
    if (typeof iterable?.each === 'function') {
        await iterable.each(row => { rows.push(row); });
    }
    return rows;
}

function readTables(db, tables, fn) {
    if (typeof db?.transaction === 'function') {
        return db.transaction('r', tables, fn);
    }
    return fn();
}

function groupBy(rows, getKey) {
    const map = new Map();
    for (let row of rows) {
        let key = getKey(row);
        if (key === undefined || key === null) continue;
        let bucket = map.get(key);
        if (!bucket) {
            bucket = [];
            map.set(key, bucket);
        }
        bucket.push(row);
    }
    return map;
}


export default class Exporter {
    static async ready() {
        if (globalThis.XLSX) return;
        if (!this.loading) this.loading = new Promise((resolve, reject) => {
            const script = document.createElement('script');
            script.src = new URL('./vendor/xlsx.full.min.js', import.meta.url).href;
            script.onload = () => resolve();
            script.onerror = () => { script.remove(); reject(new Error('Excel 导出组件加载失败，请重试。')); };
            document.head.append(script);
        }).catch(error => { this.loading = null; throw error; });
        await this.loading;
    }

    constructor() {
        this.userId = parseInt(location.search.substr(1));
        this.workbook = XLSX.utils.book_new();
    }

    async exportInterest(storage) {
        let sheetNames = {
            'movie/done': '看过',
            'movie/doing': '在看',
            'movie/mark': '想看',
            'music/done': '听过',
            'music/doing': '在听',
            'music/mark': '想听',
            'book/done': '读过',
            'book/doing': '在读',
            'book/mark': '想读',
            'game/done': '玩过',
            'game/doing': '在玩',
            'game/mark': '想玩',
            'drama/done': '看过的舞台剧',
            'drama/mark': '想看的舞台剧',
            'podcast/done': '听过的播客',
            'podcast/mark': '订阅的播客',
        };
        let interestBuckets = null;
        if (typeof storage.local.interest?.toArray === 'function') {
            let allRows = await storage.local.interest.toArray();
            interestBuckets = new Map();
            for (let i = allRows.length - 1; i >= 0; i--) {
                let row = allRows[i];
                if (!row) continue;
                let key = `${row.type}/${row.status}`;
                let bucket = interestBuckets.get(key);
                if (!bucket) {
                    bucket = [];
                    interestBuckets.set(key, bucket);
                }
                bucket.push(row);
            }
        }
        for (let type of ['movie', 'music', 'book', 'game', 'drama', 'podcast']) {
            for (let status of ['done', 'doing', 'mark']) {
                let sheetName = sheetNames[`${type}/${status}`];
                if (!sheetName) continue;

                let data = [['标题', '简介', '豆瓣评分', '链接', '创建时间', '我的评分', '标签', '评论', '可见性']];
                const appendRow = row => {
                    if (!row || !row.interest) return;
                    let {
                        subject,
                        tags,
                        rating,
                        comment,
                        create_time,
                        subscribe_time,
                        is_private
                    } = row.interest;
                    let ratingStr = formatRating(subject);
                    let tagsStr = Array.isArray(tags) ? tags.join(',') : (tags ? String(tags) : '');
                    let timeStr = (type === 'podcast' && status === 'mark') ? (subscribe_time || create_time || '') : (create_time || '');
                    data.push([
                        subject?.title || '',
                        subject?.card_subtitle || '',
                        ratingStr,
                        subject?.url || '',
                        timeStr,
                        rating ? rating.value : '',
                        tagsStr,
                        comment || '',
                        is_private ? "private" : "public"
                    ]);
                };
                if (type === 'podcast' && status === 'mark') {
                    let marked, listened;
                    if (interestBuckets) {
                        marked = interestBuckets.get('podcast/mark') || [];
                        listened = interestBuckets.get('podcast/done') || [];
                    } else {
                        [marked, listened] = await Promise.all([
                            collectRows(storage.local.interest.where({ type: 'podcast', status: 'mark' })),
                            collectRows(storage.local.interest.where({ type: 'podcast', status: 'done' })),
                        ]);
                    }
                    let subscribedRows = [...marked, ...listened.filter(row => row?.interest?.subscribed)];
                    subscribedRows.sort((a, b) => {
                        let tA = String(a.interest?.subscribe_time || a.interest?.create_time || '');
                        let tB = String(b.interest?.subscribe_time || b.interest?.create_time || '');
                        let cmp = tB.localeCompare(tA);
                        return cmp !== 0 ? cmp : (Number(b.id) - Number(a.id));
                    });
                    subscribedRows.forEach(appendRow);
                } else if (interestBuckets) {
                    let rows = interestBuckets.get(`${type}/${status}`) || [];
                    rows.forEach(appendRow);
                } else {
                    let collection = storage.local.interest
                        .where({ type: type, status: status })
                        .reverse();
                    await collection.each(appendRow);
                }
                let worksheet = XLSX.utils.aoa_to_sheet(data);
                XLSX.utils.book_append_sheet(this.workbook, worksheet, sheetName);
            }
        }
    }

    async exportReview(storage) {
        let sheetNames = {'movie': '影评', 'music': '乐评', 'book': '书评', 'drama': '剧评', 'game': '游戏评论&攻略'};
        for (let type in sheetNames) {
            let collection = storage.local.review
                .where({ type: type })
                .reverse();
            let data = [['标题', '评论对象', '链接', '创建时间', '我的评分', '类型', '内容']];
            await collection.each(row => {
                if (!row || !row.review) return;
                let {
                    subject,
                    url,
                    rating,
                    fulltext,
                    title,
                    create_time,
                    type_name
                } = row.review;
                data.push([
                    title || '',
                    subject?.title ? `《${subject.title}》` : '',
                    url || '',
                    create_time || '',
                    rating ? rating.value : '',
                    type_name || '',
                    fulltext || '',
                ]);
            });
            let worksheet = XLSX.utils.aoa_to_sheet(data);
            XLSX.utils.book_append_sheet(this.workbook, worksheet, sheetNames[type]);
        }
    }

    async exportAnnotation(storage) {
        let collection = storage.local.annotation
            .reverse();
        let data = [['书名', '章节', '页码', '链接', '创建时间', '我的评分', '内容']];
        await collection.each(row => {
            if (!row || !row.annotation) return;
            let {
                subject,
                chapter,
                page,
                url,
                rating,
                fulltext,
                create_time
            } = row.annotation;
            data.push([
                subject ? subject.title : '',
                chapter || '',
                page || '',
                url || '',
                create_time || '',
                rating ? rating.value : '',
                fulltext || '',
            ]);
        });
        let worksheet = XLSX.utils.aoa_to_sheet(data);
        XLSX.utils.book_append_sheet(this.workbook, worksheet, '笔记');
    }

    async exportStatus(storage) {
        let formatStatus = (status) => {
            if (!status) return '';
            if (status.deleted || status.hidden) {
                return status.msg || '已删除或隐藏';
            }
            let authorName = status.author?.name || '未知作者';
            let authorUid = status.author?.uid || '';
            let text = `${authorName}(@${authorUid})`;
            if (status.activity) {
                text += ` ${status.activity}`;
            }
            text += `: ${status.text || ''}`;
            if (status.card) {
                text += `[推荐]:《${status.card.title || ''}》(${status.card.url || ''})`;
                if (status.card.subtitle) {
                    text += ` ${status.card.subtitle}`;
                }
            }
            if (status.images && status.images.length > 0) {
                let images = [];
                status.images.forEach(image => {
                    if (image?.large?.url) images.push(image.large.url);
                });
                text += ` ${images.join(', ')}`;
            }
            if (status.parent_status) {
                text += `//${formatStatus(status.parent_status)}...`;
            }
            if (status.reshared_status) {
                text += `//${formatStatus(status.reshared_status)}`;
            }
            return text;
        };

        let collection = await storage.local.status
            .orderBy('id')
            .reverse();
        let data = [['创建时间', '链接', '内容', '话题']];
        await collection.each(row => {
            if (!row || !row.status) return;
            let {
                sharing_url,
                create_time,
                topic,
            } = row.status;
            data.push([
                create_time || '',
                sharing_url || '',
                formatStatus(row.status),
                topic ? [topic.title, topic.url].toString() : '',
            ]);
        });
        let worksheet = XLSX.utils.aoa_to_sheet(data);
        XLSX.utils.book_append_sheet(this.workbook, worksheet, '广播');
    }

    async exportFollowing(storage) {
        let data = [['用户名', '用户ID', '链接', '所在地', '备注']];

        let versionInfo = await storage.local.table('version').get({
            table: 'following',
        });

        if (versionInfo) {
            let collection = storage.local.following.where({ version: versionInfo.version });
            await collection.each(row => {
                let {
                    name,
                    uid,
                    url,
                    loc,
                    remark
                } = row.user;
                data.push([
                    name,
                    uid,
                    url,
                    loc ? loc.name : '',
                    remark,
                ]);
            });
        }

        let worksheet = XLSX.utils.aoa_to_sheet(data);
        XLSX.utils.book_append_sheet(this.workbook, worksheet, '我关注的');
    }

    async exportFollower(storage) {
        let data = [['用户名', '用户ID', '链接', '所在地']];

        let versionInfo = await storage.local.table('version').get({
            table: 'follower',
        });

        if (versionInfo) {
            let collection = storage.local.follower.where({ version: versionInfo.version });
            await collection.each(row => {
                let {
                    name,
                    uid,
                    url,
                    loc
                } = row.user;
                data.push([
                    name,
                    uid,
                    url,
                    loc ? loc.name : '',
                ]);
            });
        }
        let worksheet = XLSX.utils.aoa_to_sheet(data);
        XLSX.utils.book_append_sheet(this.workbook, worksheet, '关注我的');
    }

    async exportBlacklist(storage) {
        let data = [['用户名', '用户ID', '链接']];

        let versionInfo = await storage.local.table('version').get({
            table: 'blacklist',
        });

        if (versionInfo) {
            let collection = storage.local.blacklist.where({ version: versionInfo.version });
            await collection.each(row => {
                let {
                    name,
                    uid,
                    url
                } = row.user;
                data.push([
                    name,
                    uid,
                    url
                ]);
            });
        }
        let worksheet = XLSX.utils.aoa_to_sheet(data);
        XLSX.utils.book_append_sheet(this.workbook, worksheet, '黑名单');
    }

    async exportNote(storage) {
        let rows = await collectRows(storage.local.note);
        rows.sort((a, b) => {
            let cmp = String(b.note?.create_time || '').localeCompare(String(a.note?.create_time || ''));
            return cmp !== 0 ? cmp : (Number(b.id) - Number(a.id));
        });
        let data = [['标题', '链接', '创建时间', '修改时间', '内容']];
        for (let row of rows) {
            if (!row || !row.note) continue;
            let {
                title,
                url,
                fulltext,
                create_time,
                update_time
            } = row.note;
            data.push([
                title,
                url,
                create_time,
                update_time,
                fulltext,
            ]);
        }
        let worksheet = XLSX.utils.aoa_to_sheet(data);
        XLSX.utils.book_append_sheet(this.workbook, worksheet, '日记');
    }

    async exportPhoto(storage) {
        let data = [['相册名称', '相册链接', '相册描述', '相册创建时间', '照片描述', '照片链接']];
        let [albums, allPhotos] = await readTables(
            storage.local,
            [storage.local.album, storage.local.photo],
            () => Promise.all([
                storage.local.album.toArray(),
                storage.local.photo.toArray(),
            ])
        );
        let photosByAlbum = groupBy(allPhotos, photo => photo?.album);
        for (let {id, album} of albums) {
            if (!album) continue;
            data.push([album.title || '', album.url || '', album.description || '', album.create_time || '']);
            let photos = photosByAlbum.get(id) || [];
            for (let photo of photos) {
                let {url, description} = photo?.photo || {};
                data.push([null, null, null, null, description || '', url || '']);
            }
        }
        let worksheet = XLSX.utils.aoa_to_sheet(data);
        XLSX.utils.book_append_sheet(this.workbook, worksheet, '相册');
    }

    async exportDoumail(storage) {
        let data = [['用户', '链接', '发件人', '发送时间', '正文']];
        let [contacts, allDoumails] = await readTables(
            storage.local,
            [storage.local.doumailContact, storage.local.doumail],
            () => Promise.all([
                storage.local.doumailContact
                    .orderBy('rank')
                    .reverse()
                    .toArray(),
                storage.local.doumail.toArray(),
            ])
        );
        let doumailsByContact = groupBy(allDoumails, doumail => doumail?.contact);
        for (let {id, contact, url} of contacts) {
            data.push([
                contact?.name || '未知用户',
                url || '',
            ]);
            let doumails = doumailsByContact.get(id) || [];
            for (let doumail of doumails) {
                let {content, sender, datetime} = doumail || {};
                data.push([null, null, sender?.name || '', datetime || '', content || '']);
            }
        }
        let worksheet = XLSX.utils.aoa_to_sheet(data);
        XLSX.utils.book_append_sheet(this.workbook, worksheet, '豆邮');
    }

    async exportDoulist(storage) {
        let sheetNames = {'owned': '创建的豆列', 'following': '收藏的豆列'};
        let [allDoulists, allItems] = await readTables(
            storage.local,
            [storage.local.doulist, storage.local.doulistItem],
            () => Promise.all([
                storage.local.doulist.toArray(),
                storage.local.doulistItem.toArray(),
            ])
        );
        let doulistsByType = groupBy(allDoulists, row => row?.type);
        let itemsByDoulist = groupBy(allItems, row => row?.doulist);
        for (let type in sheetNames) {
            let data = [['豆列名称', '豆列链接', '豆列简介', '豆列创建时间', '豆列更新时间', '内容名称', '内容链接', '来源', '评语']];
            let doulists = doulistsByType.get(type) || [];
            for (let {id, doulist} of doulists) {
                if (!doulist) continue;
                data.push([
                    doulist.title || '',
                    doulist.url || '',
                    doulist.desc || '',
                    doulist.create_time || '',
                    doulist.update_time || '',
                ]);
                let items = itemsByDoulist.get(id) || [];
                for (let itemRow of items) {
                    let item = itemRow?.item;
                    if (item) {
                        data.push([null, null, null, null, null, item.title || '', item.url || '', item.source || '', item.comment || '']);
                    }
                }
            }
            let worksheet = XLSX.utils.aoa_to_sheet(data);
            XLSX.utils.book_append_sheet(this.workbook, worksheet, sheetNames[type]);
        }
    }

    async exportBoard(storage) {
        let data = [['留言用户', '用户主页', '留言时间', '消息']];
        let messages = await storage.local.board
            .reverse()
            .toArray();
        for (let {id, sender, sendTime, message} of messages) {
            data.push([
                sender?.name || '',
                sender?.url || '',
                sendTime || '',
                message || ''
            ]);
        }
        let worksheet = XLSX.utils.aoa_to_sheet(data);
        XLSX.utils.book_append_sheet(this.workbook, worksheet, '留言板');
    }

    async export(items) {
        let storage = new Storage(this.userId);
        await storage.local.open();
        try {
        for (let item of items) {
            switch (item) {
                case 'Interest':
                    await this.exportInterest(storage);
                    break;
                case 'Review':
                    await this.exportReview(storage);
                    break;
                case 'Annotation':
                    await this.exportAnnotation(storage);
                    break;
                case 'Status':
                    await this.exportStatus(storage);
                    break;
                case 'Following':
                    await this.exportFollowing(storage);
                    break;
                case 'Follower':
                    await this.exportFollower(storage);
                    break;
                case 'Blacklist':
                    await this.exportBlacklist(storage);
                    break;
                case 'Note':
                    await this.exportNote(storage);
                    break;
                case 'Photo':
                    await this.exportPhoto(storage);
                    break;
                case 'Doumail':
                    await this.exportDoumail(storage);
                    break;
                case 'Doulist':
                    await this.exportDoulist(storage);
                    break;
                case 'Board':
                    await this.exportBoard(storage);
                    break;
            }
        }
        } finally { storage.local.close(); }
    }

    save() {
        let filename = `豆伴(${this.userId}).xlsx`;
        XLSX.writeFile(this.workbook, filename);
    }
}
