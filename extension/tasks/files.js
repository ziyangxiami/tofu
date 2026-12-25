'use strict';
import Settings, {TASK_FILES_SETTINGS} from '../settings.js';
export {TASK_FILES_SETTINGS} from '../settings.js';
import Task from '../services/Task.js';
import TaskError from '../services/TaskError.js';



const UPLOAD_URL = 'https://api.cloudinary.com/v1_1/{cloud}/image/upload';
const CLOUD_NAME_PATTERN = /^[a-zA-Z0-9_-]+$/;
const PAGE_SIZE = 100;
const UPLOAD_CONCURRENCY = 4;

function hasImgTag(html) {
    return typeof html === 'string' && /<img/i.test(html);
}

async function readAllRows(table) {
    if (typeof table.toArray === 'function') {
        return await table.toArray();
    }
    const rows = [];
    await table.each(item => {
        rows.push(item);
    });
    return rows;
}


function normalizeAllowedImageURL(rawUrl) {
    if (typeof rawUrl !== 'string') {
        return null;
    }
    const trimmed = rawUrl.trim();
    if (!trimmed) {
        return null;
    }
    const candidate = /^\/\/[^/]/.test(trimmed) ? `https:${trimmed}` : trimmed;
    let url;
    try {
        url = new URL(candidate);
    } catch (_) {
        return null;
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
        return null;
    }
    if (url.username || url.password || url.port) {
        return null;
    }
    if (!/(^|\.)doubanio\.com$/i.test(url.hostname)) {
        return null;
    }
    if (url.protocol === 'http:') {
        url.protocol = 'https:';
    }
    return url.href;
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
        const normalizedUrl = normalizeAllowedImageURL(url);
        if (!normalizedUrl) {
            return;
        }
        try {
            await this.storage.files.add({
                url: normalizedUrl,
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

        const pendingFiles = new Map();
        const queueFile = (url, tags, meta, path) => {
            const normalizedUrl = normalizeAllowedImageURL(url);
            if (!normalizedUrl || pendingFiles.has(normalizedUrl)) {
                return;
            }
            pendingFiles.set(normalizedUrl, { url: normalizedUrl, tags, meta, path });
        };

        const albumById = new Map();
        const albums = await readAllRows(this.storage.album);
        for (let item of albums) {
            albumById.set(item.id, item.album);
            queueFile(
                item.album.cover_url,
                ['相册'],
                {
                    caption: item.album.title,
                    alt: item.album.description,
                    from: item.album.url,
                },
                'thumbnail'
            );
        }

        const photos = await readAllRows(this.storage.photo);
        for (let item of photos) {
            let album = albumById.get(item.album) || { title: '未命名相册', description: '', url: '' };
            let meta = {
                caption: album.title,
                alt: item.photo.description,
                from: item.photo.url,
            };
            queueFile(
                item.photo.cover,
                ['照片'],
                meta,
                'thumbnail'
            );
            queueFile(
                item.photo.raw,
                ['照片'],
                meta,
                '相册/' + escapeFolderName(album.title)
            );
        }

        const notes = await readAllRows(this.storage.note);
        for (let item of notes) {
            if (!hasImgTag(item.note?.fulltext)) {
                continue;
            }
            let images = this.parseHTML(item.note.fulltext).querySelectorAll('img');
            for (let image of images) {
                let src = image.getAttribute('src') || image.src;
                queueFile(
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
        }

        const reviews = await readAllRows(this.storage.review);
        for (let item of reviews) {
            if (!hasImgTag(item.review?.fulltext)) {
                continue;
            }
            let images = this.parseHTML(item.review.fulltext).querySelectorAll('img');
            for (let image of images) {
                let src = image.getAttribute('src') || image.src;
                queueFile(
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
        }

        const annotations = await readAllRows(this.storage.annotation);
        for (let item of annotations) {
            if (!hasImgTag(item.annotation?.fulltext)) {
                continue;
            }
            let images = this.parseHTML(item.annotation.fulltext).querySelectorAll('img');
            for (let image of images) {
                let src = image.getAttribute('src') || image.src;
                queueFile(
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
        }

        const statuses = await readAllRows(this.storage.status);
        for (let item of statuses) {
            if (item.status.images) {
                let statusUrl = item.status.sharing_url;
                for (let image of item.status.images) {
                    queueFile(image.large?.url || image.large, ['广播'], { from: statusUrl }, '广播');
                    queueFile(image.normal?.url || image.normal, ['广播'], { from: statusUrl }, 'thumbnail');
                }
            }
            if (item.status.reshared_status && item.status.reshared_status.images) {
                let statusUrl = item.status.reshared_status.sharing_url;
                for (let image of item.status.reshared_status.images) {
                    queueFile(image.large?.url || image.large, ['广播'], { from: statusUrl }, '广播');
                    queueFile(image.normal?.url || image.normal, ['广播'], { from: statusUrl }, 'thumbnail');
                }
            }
        }

        if (pendingFiles.size > 0) {
            await this.storage.transaction('rw', this.storage.files, async () => {
                for (let file of pendingFiles.values()) {
                    await this.addFile(file.url, file.tags, file.meta, file.path);
                }
            });
        }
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
        let fetch = await this.fetch;
        const supportsKeyset = typeof this.storage.files.where === 'function' &&
            typeof this.storage.files.where('id')?.above === 'function';

        const uploadRow = async row => {
            const normalizedUrl = normalizeAllowedImageURL(row.url);
            if (!normalizedUrl) {
                await this.storage.files.update(row.id, { save: { skip: true } });
                this.step();
                return;
            }
            let postData = new URLSearchParams();
            postData.append('file', normalizedUrl);
            postData.append('upload_preset', 'douban');
            postData.append('tags', row.tags);
            postData.append('context', encodeContext(row.meta));
            postData.append('folder', `${this.targetUser.uid}/${escapePath(row.path)}`);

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
            });
            this.step();
        };

        let lastId = 0;
        while (true) {
            let rows = supportsKeyset
                ? await this.storage.files.where('id').above(lastId).filter(row => !(row.save)).limit(PAGE_SIZE).toArray()
                : await this.storage.files.filter(row => !(row.save)).limit(PAGE_SIZE).toArray();
            if (rows.length === 0) {
                break;
            }
            lastId = rows[rows.length - 1].id;

            let nextIndex = 0;
            let hasError = false;
            let firstError;
            const workerCount = Math.min(UPLOAD_CONCURRENCY, rows.length);
            const workers = Array.from({ length: workerCount }, async () => {
                while (!hasError) {
                    const currentIndex = nextIndex++;
                    if (currentIndex >= rows.length) {
                        break;
                    }
                    try {
                        await uploadRow(rows[currentIndex]);
                    } catch (err) {
                        if (!hasError) {
                            hasError = true;
                            firstError = err;
                        }
                        break;
                    }
                }
            });
            await Promise.all(workers);
            if (hasError) {
                throw firstError;
            }
            if (rows.length < PAGE_SIZE) {
                break;
            }
        }

        this.complete();
    }

    get name() {
        return '同步图片';
    }
}
