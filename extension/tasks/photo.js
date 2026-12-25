'use strict';
import Task from '../services/Task.js';
import TaskError from '../services/TaskError.js';
import {numericId, validatePage, htmlPageCount, pageStep, assertNotChallengePage, validateHttpsUrl} from './_validation.js';
import {fetchRowsByKey, bulkPutPage, bulkUpsertPage} from './_batch.js';
import {recordDiagnostic} from '../services/diagnostics.js';


const PAGE_SIZE = 50;
const URL_PHOTOS = 'https://m.douban.com/rexxar/api/v2/user/{uid}/photo_albums?start={start}&count=50&ck={ck}&for_mobile=1';
const DOUBAN_HOSTS = ['www.douban.com', 'douban.com', 'm.douban.com'];
const SYSTEM_ALBUM_IDS = new Set(['default', 'status', 'broadcast']);


export default class Photo extends Task {
    resolveAlbumId(album) {
        try {
            return {id: numericId(album?.id, '相册'), source: 'id'};
        } catch (error) {
            // A canonical album URL or URI is another explicit ID source. Never
            // use parseInt on arbitrary text or invent an ID for a special album.
            for (const candidate of [album?.url, album?.sharing_url]) {
                let url;
                try { url = new URL(candidate); } catch (_) { continue; }
                if (['https:', 'http:'].includes(url.protocol) &&
                    DOUBAN_HOSTS.includes(url.hostname)) {
                    const match = url.pathname.match(/^\/(?:photos\/album|photo_album)\/(\d+)\/?$/);
                    if (match) return {id: numericId(match[1], '相册'), source: 'url'};
                }
            }
            if (typeof album?.uri === 'string') {
                const uriMatch = album.uri.match(/^douban:\/\/douban\.com\/(?:photos\/album|photo_album)\/(\d+)\/?(?:\?.*)?$/);
                if (uriMatch) return {id: numericId(uriMatch[1], '相册'), source: 'url'};
            }
            throw new TaskError('相册缺少有效 ID，且无法从相册网址恢复，已保留旧备份');
        }
    }

    isSystemAlbum(album) {
        if (!album || typeof album !== 'object') return false;
        if (typeof album.id !== 'string') return false;
        const rawId = album.id.trim();
        if (!rawId || /^\d+$/.test(rawId)) return false;

        let hasUserPhotosUrl = false;
        for (const candidate of [album.url, album.sharing_url]) {
            if (candidate == null || candidate === '') continue;
            if (typeof candidate !== 'string') return false;
            const trimmed = candidate.trim();
            if (!trimmed) continue;
            let url;
            try { url = new URL(trimmed); } catch (_) { return false; }
            if (!['https:', 'http:'].includes(url.protocol) || !DOUBAN_HOSTS.includes(url.hostname)) {
                return false;
            }
            if (/^\/(?:photos\/album|photo_album)(?:\/|$)/.test(url.pathname)) {
                return false;
            }
            if (/^\/(?:people\/[^/]+\/photos|mine\/photos)\/?$/.test(url.pathname)) {
                hasUserPhotosUrl = true;
            }
        }
        if (typeof album.uri === 'string' &&
            /^douban:\/\/douban\.com\/(?:photos\/album|photo_album)(?:\/|$)/i.test(album.uri.trim())) {
            return false;
        }

        return album.is_default === true ||
            SYSTEM_ALBUM_IDS.has(rawId.toLowerCase()) ||
            hasUserPhotosUrl;
    }

    compareAlbum(l, r) {
        if (l.description != r.description) return false;
        return true;
    }

    async fetchPhotoDetail(url) {
        let parsedUrl = validateHttpsUrl(url, {
            allowedHosts: ['www.douban.com', 'douban.com'],
            label: '照片详情地址',
            upgradeHttp: true,
        });
        let fetch = await this.fetch
        let response = await fetch(parsedUrl.href);
        if (response.status != 200) {
            if (response.status < 500) {
                return false;
            }
            throw new TaskError('豆瓣服务器返回错误');
        }
        let html = this.parseHTML(await response.text());
        assertNotChallengePage(html, '照片详情页面', response.url);
        let photo = html.querySelector('.mainphoto>img');
        return photo ? (photo.getAttribute('src') || false) : false;
    }

    async run() {
        let version = this.jobId;
        this.warning = null;
        this.total = (this.targetUser && this.targetUser.photo_albums_count) || 0;

        let baseURL = URL_PHOTOS
            .replace('{uid}', this.targetUser.id)
            .replace('{ck}', this.session?.cookies?.ck || '');

        let total = null;
        const albumIds = new Set();
        let invalidAlbumIds = 0;
        let skippedSystemAlbums = 0;
        let savedAlbums = 0;
        for (let start = 0, page = 1; total === null || start < total; page++) {
            let fetch = await this.fetch
            let response = await fetch(baseURL.replace('{start}', start), {headers: {'X-Override-Referer': 'https://m.douban.com/mine/photos'}});
            if (response.status != 200) {
                throw new TaskError('豆瓣服务器返回错误');
            }
            assertNotChallengePage(null, '相册接口', response.url);
            let json = await response.json();
            total = this.total = validatePage(json, 'photo_albums', start);
            const step = pageStep(json, start, PAGE_SIZE, total);
            const pageAlbumIds = [];
            for (let album of json.photo_albums) {
                try { pageAlbumIds.push(this.resolveAlbumId(album).id); } catch (_) {}
            }
            const existingAlbums = await fetchRowsByKey(this.storage.album, pageAlbumIds, 'id');
            const pageAlbumRows = [];
            let pageIndex = 0;
            for (let album of json.photo_albums) {
                pageIndex++;
                let resolved;
                try {
                    resolved = this.resolveAlbumId(album);
                } catch (error) {
                    if (this.isSystemAlbum(album)) {
                        skippedSystemAlbums++;
                    } else {
                        invalidAlbumIds++;
                    }
                    const albumTitle = String(album?.title || '').trim() || '未知相册';
                    const albumUrl = String(album?.url || '').trim() || '无链接';
                    this.logger?.warning?.(`第 ${start + pageIndex} 个相册「${albumTitle}」（${albumUrl}）缺少有效 ID，已跳过。`);
                    await recordDiagnostic(this.diagnosticRunId, 'photo.invalid_id', {
                        task: 'Photo', pages: page, count: this.completion,
                        idType: album?.id == null ? 'missing' : typeof album.id,
                    });
                    continue;
                }
                const albumId = resolved.id;
                if (albumIds.has(albumId)) throw new TaskError('相册分页返回重复 ID，已保留旧备份');
                albumIds.add(albumId);
                if (resolved.source === 'url') {
                    await recordDiagnostic(this.diagnosticRunId, 'photo.id_recovered', {
                        task: 'Photo', pages: page, count: 1,
                    });
                }
                let albumPrivacy = album.privacy;
                let albumRow = existingAlbums.get(albumId);
                if (albumRow) {
                    let lastVersion = albumRow.version;
                    albumRow.version = version;
                    if (!this.compareAlbum(album, albumRow.album)) {
                        !albumRow.history && (albumRow.history = {});
                        albumRow.history[lastVersion] = albumRow.album;
                        albumRow.album = album;
                    }
                } else {
                    albumRow = {
                        id: albumId,
                        version: version,
                        album: album,
                    };
                }
                existingAlbums.set(albumId, albumRow);
                const ALBUM_PAGE_SIZE = 18;
                let albumTotalPage = 1;
                let albumPageBase = `https://www.douban.com/photos/album/${albumId}/`;
                if (album.url) {
                    try {
                        let parsed = validateHttpsUrl(album.url, {
                            allowedHosts: ['www.douban.com', 'douban.com'],
                            label: '相册页面地址',
                            upgradeHttp: true,
                        });
                        albumPageBase = parsed.href;
                    } catch (_) {}
                }
                for (let i = 0; i < albumTotalPage; i ++) {
                    let fetch = await this.fetch
                    let pageURL = new URL(albumPageBase);
                    pageURL.searchParams.set('m_start', i * ALBUM_PAGE_SIZE);
                    let response = await fetch(pageURL.toString());
                    if (response.status != 200) {
                        throw new TaskError('豆瓣服务器返回错误');
                    }
                    let html = this.parseHTML(await response.text());
                    assertNotChallengePage(html, '相册页面', response.url);
                    albumTotalPage = htmlPageCount(html, i + 1);
                    const photos = html.querySelectorAll('.photolst_photo');
                    if (photos.length === 0 && (i > 0 || albumTotalPage > 1 || (album.photos_count || 0) > 0)) {
                        throw new TaskError('相册分页未返回照片，已保留旧备份');
                    }
                    const pagePhotos = [];
                    for (let photoAnchor of photos) {
                        let rawPhotoHref = (photoAnchor.getAttribute('href') || '').trim();
                        let photoUrl;
                        try {
                            photoUrl = validateHttpsUrl(rawPhotoHref, {
                                baseUrl: pageURL.toString(),
                                allowedHosts: ['www.douban.com'],
                                label: '照片详情地址',
                                upgradeHttp: true,
                            });
                        } catch (_) {
                            continue;
                        }
                        let match = photoUrl.pathname.match(/^\/photos\/photo\/(\d+)\/?$/);
                        if (!match) continue;
                        let photoId = parseInt(match[1]);
                        let photoHref = photoUrl.href;
                        let photoImg = photoAnchor.querySelector('img');
                        let photoSrc = photoImg ? (photoImg.getAttribute('src') || '') : '';
                        let photoDescription = photoAnchor.getAttribute('title') || '';
                        pagePhotos.push({photoId, photoHref, photoSrc, photoDescription});
                    }
                    if (pagePhotos.length > 0) {
                        if (albumPrivacy == 'public') {
                            await bulkUpsertPage(this.storage, this.storage.photo, pagePhotos, {
                                keyField: 'id',
                                getKey: entry => entry.photoId,
                                buildRow: (photoRow, {photoId, photoHref, photoSrc, photoDescription}) => {
                                    if (photoRow) {
                                        let lastVersion = photoRow.version;
                                        photoRow.version = version;
                                        if (photoRow.photo.description != photoDescription ||
                                            photoRow.photo.cover != photoSrc) {
                                            !photoRow.history && (photoRow.history = {});
                                            photoRow.history[lastVersion] = JSON.parse(JSON.stringify(photoRow.photo));
                                            photoRow.photo.description = photoDescription;
                                            if (photoRow.photo.cover != photoSrc) {
                                                photoRow.photo.raw = photoSrc.replace('/m/', '/l/');
                                                photoRow.photo.cover = photoSrc;
                                            }
                                        }
                                        return photoRow;
                                    }
                                    return {
                                        id: photoId,
                                        album: albumId,
                                        version: version,
                                        photo: {
                                            url: photoHref,
                                            cover: photoSrc,
                                            description: photoDescription,
                                            raw: photoSrc.replace('/m/', '/l/'),
                                        }
                                    };
                                },
                            });
                        } else {
                            // Non-public albums may require fetchPhotoDetail network calls.
                            // Keep IndexedDB transactions closed during network I/O using
                            // a three-phase page flow: batch read -> fetch details -> batch write.
                            const existingPhotos = await fetchRowsByKey(
                                this.storage.photo, pagePhotos.map(entry => entry.photoId), 'id'
                            );
                            const rowsToPut = [];
                            for (const {photoId, photoHref, photoSrc, photoDescription} of pagePhotos) {
                                let photoRow = existingPhotos.get(photoId);
                                if (photoRow) {
                                    let lastVersion = photoRow.version;
                                    photoRow.version = version;
                                    if (photoRow.photo.description != photoDescription ||
                                        photoRow.photo.cover != photoSrc) {
                                        !photoRow.history && (photoRow.history = {});
                                        photoRow.history[lastVersion] = JSON.parse(JSON.stringify(photoRow.photo));
                                        photoRow.photo.description = photoDescription;
                                        if (photoRow.photo.cover != photoSrc) {
                                            let rawUrl = await this.fetchPhotoDetail(photoHref);
                                            photoRow.photo.raw = rawUrl || photoSrc;
                                            photoRow.photo.cover = photoSrc;
                                        }
                                    }
                                } else {
                                    let fetchedRaw = await this.fetchPhotoDetail(photoHref);
                                    let rawUrl = fetchedRaw || photoSrc;
                                    photoRow = {
                                        id: photoId,
                                        album: albumId,
                                        version: version,
                                        photo: {
                                            url: photoHref,
                                            cover: photoSrc,
                                            description: photoDescription,
                                            raw: rawUrl,
                                        }
                                    };
                                }
                                existingPhotos.set(photoId, photoRow);
                                rowsToPut.push(photoRow);
                            }
                            await bulkPutPage(this.storage, this.storage.photo, rowsToPut);
                        }
                    }
                }
                pageAlbumRows.push(albumRow);
                savedAlbums++;
                this.step();
            }
            await bulkPutPage(this.storage, this.storage.album, pageAlbumRows);
            start += step;
        }
        if (invalidAlbumIds > 0 && savedAlbums === 0) {
            throw new TaskError('相册缺少有效 ID，且无法从相册网址恢复，已保留旧备份');
        }
        await this.storage.table('version').put({table: 'photo', version: version, updated: Date.now()});
        const skippedAlbums = invalidAlbumIds + skippedSystemAlbums;
        if (skippedAlbums > 0) {
            const summary = `部分相册缺少有效 ID（跳过 ${skippedAlbums} 个特殊或无效相册），已保存 ${savedAlbums} 个有效相册。`;
            if (invalidAlbumIds > 0) {
                this.warning = summary;
            }
            this.logger?.warning?.(summary);
            this.completion = savedAlbums;
        }
        this.total = this.completion;
    }

    get name() {
        return '相册';
    }
}
