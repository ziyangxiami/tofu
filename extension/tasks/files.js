'use strict';
import Settings, {TASK_FILES_SETTINGS} from '../settings.js';
export {TASK_FILES_SETTINGS} from '../settings.js';
import Task from '../services/Task.js';
import TaskError from '../services/TaskError.js';



const UPLOAD_URL = 'https://api.cloudinary.com/v1_1/{cloud}/image/upload';
const CLOUD_NAME_PATTERN = /^[a-zA-Z0-9_-]+$/;
const PAGE_SIZE = 100;


function isAllowedImageURL(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
        return false;
    }
    try {
        const url = new URL(rawUrl);
        return url.protocol === 'https:' && /(^|\.)doubanio\.com$/.test(url.hostname);
    } catch (_) {
        return false;
    }
}


function encodeContext(context) {
    let contextArray = [];
    for (let key in context) {
        let value = context[key] == null ? '' : String(context[key]);
        if (value.length > 100) {
            value = value.substring(0, 100);
        }
        key = String(key).replaceAll('|', '\\|').replaceAll('=', '\\=');
        value = value.replaceAll('|', '\\|').replaceAll('=', '\\=');
        contextArray.push(`${key}=${value}`);
    }
    return contextArray.join('|');
}


export default class Files extends Task {
    async addFile(url, tags, meta, path) {
        if (!isAllowedImageURL(url)) {
            return;
        }
        try {
            await this.storage.files.add({
                url: url,
                tags: tags,
                meta: meta,
                path: path,
            });
        } catch (e) {
            if (e.name != 'ConstraintError') {
                throw e;
            }
        }
    }

    async extractImages() {
        let escapeFolderName = name => {
            name = name == null ? '未命名' : String(name);
            name = name.replaceAll('?', '？')
                .replaceAll('&', '＆')
                .replaceAll('#', '＃')
                .replaceAll('\\', '＼')
                .replaceAll('%', '％')
                .replaceAll('<', '＜')
                .replaceAll('>', '＞')
                .replaceAll('/', '／');
            return name;
        };

        await this.storage.transaction('rw', this.storage.album, this.storage.files, async () => {
            await this.storage.album.each(async item => {
                await this.addFile(
                    item.album.cover_url,
                    ['相册'],
                    {
                        caption: item.album.title,
                        alt: item.album.description,
                        from: item.album.url,
                    },
                    'thumbnail'
                );
            });
        });
        await this.storage.transaction('rw', this.storage.album, this.storage.photo, this.storage.files, async () => {
            await this.storage.photo.each(async item => {
                let albumRow = await this.storage.album.get(item.album);
                let album = albumRow?.album || { title: '未命名相册', description: '', url: '' };
                let meta = {
                    caption: album.title,
                    alt: item.photo.description,
                    from: item.photo.url,
                };
                await this.addFile(
                    item.photo.cover,
                    ['照片'],
                    meta,
                    'thumbnail'
                );
                await this.addFile(
                    item.photo.raw,
                    ['照片'],
                    meta,
                    '相册/' + escapeFolderName(album.title)
                );
            });
        });
        await this.storage.transaction('rw', this.storage.note, this.storage.files, async () => {
            await this.storage.note.each(async item => {
                let images = this.parseHTML(item.note.fulltext).querySelectorAll('img');
                for (let image of images) {
                    let src = image.getAttribute('src') || image.src;
                    await this.addFile(
                        src,
                        ['日记'],
                        {
                            caption: item.note.title,
                            alt: item.note.abstract,
                            from: item.note.url,
                        },
                        '日记/' + escapeFolderName(item.note.title)
                    );
                }
            });
        });
        await this.storage.transaction('rw', this.storage.review, this.storage.files, async () => {
            await this.storage.review.each(async item => {
                let images = this.parseHTML(item.review.fulltext).querySelectorAll('img');
                for (let image of images) {
                    let src = image.getAttribute('src') || image.src;
                    await this.addFile(
                        src,
                        ['评论'],
                        {
                            caption: item.review.title,
                            alt: item.review.abstract,
                            from: item.review.url,
                        },
                        '评论/' + escapeFolderName(item.review.title)
                    );
                }
            });
        });
        await this.storage.transaction('rw', this.storage.annotation, this.storage.files, async () => {
            await this.storage.annotation.each(async item => {
                let images = this.parseHTML(item.annotation.fulltext).querySelectorAll('img');
                for (let image of images) {
                    let src = image.getAttribute('src') || image.src;
                    await this.addFile(
                        src,
                        ['笔记'],
                        {
                            caption: item.annotation.title,
                            alt: item.annotation.abstract,
                            from: item.annotation.url,
                        },
                        '笔记/' + escapeFolderName(item.annotation.title)
                    );
                }
            });
        });
        await this.storage.transaction('rw', this.storage.status, this.storage.files, async () => {
            await this.storage.status.each(async item => {
                if (item.status.images) {
                    let statusUrl = item.status.sharing_url;
                    for (let image of item.status.images) {
                        await this.addFile(image.large?.url || image.large, ['广播'], { from: statusUrl }, '广播');
                        await this.addFile(image.normal?.url || image.normal, ['广播'], { from: statusUrl }, 'thumbnail');
                    }
                }
                if (item.status.reshared_status && item.status.reshared_status.images) {
                    let statusUrl = item.status.reshared_status.sharing_url;
                    for (let image of item.status.reshared_status.images) {
                        await this.addFile(image.large?.url || image.large, ['广播'], { from: statusUrl }, '广播');
                        await this.addFile(image.normal?.url || image.normal, ['广播'], { from: statusUrl }, 'thumbnail');
                    }
                }
            });
        });
    }

    async run() {
        let settings = await Settings.load(TASK_FILES_SETTINGS);
        Settings.apply(this, settings);
        const cloudName = typeof this.cloudName === 'string' ? this.cloudName.trim() : '';
        if (!cloudName) {
            throw new TaskError('请先配置 Cloudinary cloud name 后再同步图片');
        }
        if (!CLOUD_NAME_PATTERN.test(cloudName)) {
            throw new TaskError('Cloudinary cloud name 格式无效，仅支持字母、数字、连字符和下划线');
        }
        this.cloudName = cloudName;

        await this.extractImages();

        this.total = await this.storage.files.filter(row => {
            return !(row.save);
        }).count();
        if (this.total == 0) {
            return;
        }

        let escapePath = path => {
            let dirs = path.split('/');
            let folderName = dirs.pop();
            if (folderName.trim() == '') {
                folderName = folderName.replaceAll(' ', '␣');
            } else if (folderName.startsWith(' ')) {
                folderName = folderName.replace('.', '␣');
            } else if (folderName.replaceAll('.', '') == '') {
                folderName = folderName.replaceAll('.', '·');
            } else if (folderName.startsWith('.')) {
                folderName = folderName.replace('.', '·');
            }
            dirs.push(folderName);
            return dirs.join('/');
        };

        let uploadURL = UPLOAD_URL.replace('{cloud}', this.cloudName);

        let pageCount = Math.ceil(this.total / PAGE_SIZE);
        for (let i = 0; i < pageCount; i ++) {
            let rows = await this.storage.files.filter(row => {
                return !(row.save);
            }).limit(PAGE_SIZE).toArray();

            for (let row of rows) {
                if (!isAllowedImageURL(row.url)) {
                    await this.storage.files.update(row.id, { save: { skip: true } });
                    this.step();
                    continue;
                }
                let postData = new URLSearchParams();
                postData.append('file', row.url);
                postData.append('upload_preset', 'douban');
                postData.append('tags', row.tags);
                postData.append('context', encodeContext(row.meta));
                postData.append('folder', `${this.targetUser.uid}/${escapePath(row.path)}`);

                let fetch = await this.fetch
                let response = await fetch(uploadURL, {
                    method: 'POST',
                    body: postData,
                    credentials: 'omit',
                }, true);
                if (response.status >= 500) {
                    throw new TaskError('Cloudinary 接口异常');
                }
                let savedData = await response.json();
                if (response.status < 200 || response.status >= 300 ||
                    savedData?.error || !savedData?.public_id || !savedData?.secure_url) {
                    throw new TaskError('Cloudinary 接口返回错误');
                }
                await this.storage.files.update(row.id, {
                    save: savedData,
                })
                this.step();
            }
        }

        this.complete();
    }

    get name() {
        return '同步图片';
    }
}
