// Load the real background import graph without window/document or network access.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {webcrypto} from 'node:crypto';
import vm from 'node:vm';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const signal = () => ({listeners: [], addListener(listener) { this.listeners.push(listener); }});
const errors = [];
let ruleUpdates = 0;
let installedRules = [];
class CustomEvent extends Event {
    constructor(type, options = {}) { super(type); this.detail = options.detail; }
}
const chrome = {
    runtime: {onConnect: signal(), onInstalled: signal(), onSuspend: signal(),
        getManifest: () => ({version: 'test'})},
    storage: {
        onChanged: signal(),
        session: {get: async () => ({}), set: async () => {}},
        sync: {get: (keys, callback) => callback({})},
    },
    declarativeNetRequest: {updateDynamicRules: async rules => {
        assert(rules.addRules.length && rules.removeRuleIds.length);
        for (const rule of rules.addRules) {
            assert(typeof rule.condition?.urlFilter === 'string' && rule.condition.urlFilter.startsWith('|https://'),
                `DNR rule ${rule.id} must be pinned to |https://`);
            assert(Array.isArray(rule.condition?.requestDomains) && rule.condition.requestDomains.length > 0,
                `DNR rule ${rule.id} must declare requestDomains`);
        }
        installedRules = JSON.parse(JSON.stringify(rules.addRules));
        ruleUpdates++;
    }},
};
const context = vm.createContext({chrome, crypto: webcrypto, Event, EventTarget, CustomEvent,
    URL, Request, Blob, TextEncoder, TextDecoder, setTimeout, clearTimeout, queueMicrotask,
    console: {log() {}, debug() {}, warn() {}, error: (...args) => errors.push(args)},
    fetch: async () => { throw new Error('smoke test must not make requests'); },
});
context.self = context;
const modules = new Map();
function create(filename) {
    if (modules.has(filename)) return modules.get(filename);
    const module = new vm.SourceTextModule(readFileSync(filename, 'utf8'), {context, identifier: filename});
    modules.set(filename, module);
    for (const specifier of module.dependencySpecifiers) create(resolve(dirname(filename), specifier));
    return module;
}
const background = create(resolve(root, 'background.js'));
await background.link((specifier, referencing) => modules.get(resolve(dirname(referencing.identifier), specifier)));
await background.evaluate();
await new Promise(resolve => setImmediate(resolve));
assert.equal(errors.length, 0, 'real worker import graph must initialize without document/window');
assert.equal(chrome.runtime.onConnect.listeners.length, 1);
for (const listener of chrome.runtime.onInstalled.listeners) await listener();
await new Promise(resolve => setImmediate(resolve));
assert.equal(ruleUpdates, 1);
assert.equal(chrome.runtime.onConnect.listeners.length, 1, 'install event must reuse the singleton');
const replies = [];
const port = {name: 'smoke', onMessage: signal(), onDisconnect: signal(), postMessage: value => replies.push(value)};
chrome.runtime.onConnect.listeners[0](port);
port.onMessage.listeners[0]({type: 'syscall', method: 'status', isProperty: true, id: 'status'});
await new Promise(resolve => setImmediate(resolve));
assert.equal(replies[0].return, 1);
assert.equal(errors.length, 0);
const manifest = JSON.parse(readFileSync(resolve(root, 'manifest.json'), 'utf8'));
for (const pattern of [
    ...(manifest.host_permissions || []),
    ...(manifest.content_scripts || []).flatMap(cs => cs.matches || []),
]) {
    assert(!pattern.startsWith('http://'), `manifest.json must not contain plaintext HTTP pattern: ${pattern}`);
}
assert(manifest.content_scripts[0].matches.includes('https://*.douban.com/*'));
assert(manifest.host_permissions.includes('https://*.douban.com/*'));
assert(manifest.host_permissions.includes('https://*.doubanio.com/*'));
assert(manifest.host_permissions.includes('https://api.cloudinary.com/*'));

const dnrRuleMatches = (rule, url) => {
    const urlFilter = rule?.condition?.urlFilter;
    if (!urlFilter) return false;
    const anchored = urlFilter.startsWith('|');
    const body = anchored ? urlFilter.slice(1) : urlFilter;
    const escaped = body.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    if (!new RegExp((anchored ? '^' : '') + escaped, 'i').test(url)) return false;
    const domains = rule?.condition?.requestDomains;
    if (Array.isArray(domains) && domains.length > 0) {
        const host = new URL(url).hostname.toLowerCase();
        return domains.some(d => host === d || host.endsWith('.' + d));
    }
    return true;
};
assert(installedRules.length >= 7);
for (const disallowedUrl of [
    'http://www.douban.com/photos/album/12345/',
    'http://m.douban.com/rexxar/api/v2/user/123/reviews?start=0',
    'http://m.douban.com/rexxar/api/v2/status/123',
    'http://m.douban.com/rexxar/api/v2/status/user_timeline/123',
    'http://m.douban.com/rexxar/api/v2/user/123/interests?start=0',
    'http://m.douban.com/rexxar/api/v2/user/123/owned_doulists?start=0',
    'http://img1.doubanio.com/view/photo/l/public/p1.jpg',
    'https://evil.com/?q=https://m.douban.com/rexxar/api/v2/status/123',
]) {
    const matched = installedRules.filter(r => dnrRuleMatches(r, disallowedUrl));
    assert.equal(matched.length, 0, `DNR rules must not match disallowed URL: ${disallowedUrl}`);
}
assert(installedRules.some(r => r.id === 101 && dnrRuleMatches(r, 'https://m.douban.com/rexxar/api/v2/user/123/reviews?start=0')));
assert(installedRules.some(r => r.id === 105 && dnrRuleMatches(r, 'https://www.douban.com/photos/album/12345/')));
assert(installedRules.some(r => r.id === 106 && dnrRuleMatches(r, 'https://img1.doubanio.com/view/photo/l/public/p1.jpg')));
console.log(`background smoke: ${modules.size} real modules initialized; install rules and UI RPC passed`);
