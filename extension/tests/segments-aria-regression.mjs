import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import vm from 'node:vm';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const source = path => readFileSync(resolve(root, path), 'utf8');

function createElement(tag, attrs = {}, textContent = '') {
    const attributes = new Map(Object.entries(attrs));
    const classes = new Set();
    const listeners = new Map();
    const element = {
        tag,
        textContent,
        parentElement: null,
        children: [],
        dataset: {},
        innerHTML: '',
        classList: {
            add: (...names) => names.forEach(name => classes.add(name)),
            remove: (...names) => names.forEach(name => classes.delete(name)),
            contains: name => classes.has(name),
        },
        getAttribute: name => attributes.has(name) ? attributes.get(name) : null,
        setAttribute: (name, value) => attributes.set(name, String(value)),
        append(...nodes) {
            for (const node of nodes) {
                node.parentElement = element;
                element.children.push(node);
            }
            return element;
        },
        addEventListener(type, fn) {
            if (!listeners.has(type)) listeners.set(type, []);
            listeners.get(type).push(fn);
        },
        clearListeners(type) {
            listeners.delete(type);
        },
        async trigger(type, event = {}) {
            const payload = {
                currentTarget: element,
                defaultPrevented: false,
                preventDefault() { this.defaultPrevented = true; },
                ...event,
            };
            for (const fn of [...(listeners.get(type) || [])]) {
                await fn(payload);
            }
            return payload;
        },
        click() {
            return element.trigger('click');
        },
    };
    return element;
}

function createJQuery(elements) {
    const list = (Array.isArray(elements) ? elements : [elements]).filter(Boolean);
    const wrapper = {
        jquery: 'mock',
        length: list.length,
        attr(name, value) {
            if (value === undefined) return list[0]?.getAttribute(name);
            list.forEach(el => el.setAttribute(name, value));
            return wrapper;
        },
        parent() {
            return createJQuery(list.map(el => el.parentElement).filter(Boolean));
        },
        addClass(name) {
            list.forEach(el => el.classList.add(name));
            return wrapper;
        },
        removeClass(name) {
            list.forEach(el => el.classList.remove(name));
            return wrapper;
        },
        find(selector) {
            const results = [];
            for (const el of list) {
                if (selector === 'ul>li a') {
                    results.push(...(el._links || []));
                } else if (selector === '.icon, i') {
                    results.push(...(el._icons || []));
                }
            }
            return createJQuery(results);
        },
        off(eventName) {
            const type = eventName.split('.')[0];
            list.forEach(el => el.clearListeners(type));
            return wrapper;
        },
        on(eventName, handlerOrSelector, maybeHandler) {
            const type = eventName.split('.')[0];
            const handler = typeof handlerOrSelector === 'function' ? handlerOrSelector : maybeHandler;
            if (handler) list.forEach(el => el.addEventListener(type, handler));
            return wrapper;
        },
        data(key) {
            return list[0]?.getAttribute(`data-${key}`);
        },
    };
    return wrapper;
}

const tabLabels = new Map([
    ['tab-interest', {textContent: '影/音/书/游/剧/播客'}],
    ['tab-review', {textContent: '评论'}],
    ['tab-follow', {textContent: '关注'}],
    ['tab-doulist', {textContent: '豆列'}],
]);

const context = vm.createContext({
    console,
    EventTarget,
    Event,
    location: {search: '?123'},
    document: {
        getElementById: id => tabLabels.get(id) || null,
        querySelector: () => null,
    },
    $: target => target?.jquery ? target : createJQuery(target),
});

const unused = new vm.SyntheticModule(['default'], function () { this.setExport('default', {}); }, {context});
const exporterStub = new vm.SyntheticModule(['default', 'formatRating', 'compareInterestRows'], function () {
    this.setExport('default', {});
    this.setExport('formatRating', () => '');
    this.setExport('compareInterestRows', () => 0);
}, {context});

const explorerCode = source('explorer.js').split('\nlet tab = TabPanel.render();')[0]
    + '\nexport {SegmentsPanel, Interest, Review, Follow, Doulist};';
const explorerModule = new vm.SourceTextModule(explorerCode, {context});
await explorerModule.link(specifier => specifier === './exporter.js' ? exporterStub : unused);
await explorerModule.evaluate();

const {SegmentsPanel, Interest, Review, Follow, Doulist} = explorerModule.namespace;

function buildPanelDOM(name, items) {
    const segments = createElement('div');
    const links = [];
    const icons = [];
    for (const item of items) {
        const li = createElement('li');
        const attrs = {};
        if (item.type) attrs['data-type'] = item.type;
        if (item.status) attrs['data-status'] = item.status;
        const a = createElement('a', attrs, item.label);
        if (item.icon) {
            const span = createElement('span');
            const i = createElement('i');
            span.append(i);
            a.append(span);
            icons.push(span, i);
        }
        li.append(a);
        links.push(a);
    }
    segments._links = links;
    segments._icons = icons;
    segments.querySelector = selector => {
        if (selector === 'ul>li a') return links[0] || null;
        if (selector === 'ul>li') return links[0]?.parentElement || null;
        return null;
    };
    const subContainer = createElement('div');
    const panelContainer = createElement('div', {name, 'aria-labelledby': `tab-${name}`});
    panelContainer.querySelector = selector => {
        if (selector === '.segments.tabs') return segments;
        if (selector === '.sub-container') return subContainer;
        return null;
    };
    return {panelContainer, segments, links, icons};
}

// Verify all four subclasses inherit SegmentsPanel ARIA state behavior without subclass changes.
const cases = [
    {
        Class: Interest,
        name: 'interest',
        expectedLabel: '影/音/书/游/剧/播客分类筛选',
        items: [
            {type: 'movie', status: 'done', label: '看过', icon: true},
            {type: 'movie', status: 'doing', label: '在看'},
            {type: 'book', status: 'mark', label: '想读'},
        ],
    },
    {
        Class: Review,
        name: 'review',
        expectedLabel: '评论分类筛选',
        items: [
            {type: 'movie', label: '影评', icon: true},
            {type: 'book', label: '书评', icon: true},
        ],
    },
    {
        Class: Follow,
        name: 'follow',
        expectedLabel: '关注分类筛选',
        items: [
            {type: 'following', label: '我关注的'},
            {type: 'follower', label: '关注我的'},
            {type: 'blacklist', label: '黑名单'},
        ],
    },
    {
        Class: Doulist,
        name: 'doulist',
        expectedLabel: '豆列分类筛选',
        items: [
            {type: 'owned', label: '我创建的'},
            {type: 'following', label: '我收藏的'},
        ],
    },
];

for (const {Class, name, expectedLabel, items} of cases) {
    assert.equal(Object.getPrototypeOf(Class), SegmentsPanel);
    const {panelContainer, segments, links, icons} = buildPanelDOM(name, items);
    const panel = new Class(panelContainer, 1, 50);
    panel.refresh = async () => {};

    assert.equal(segments.getAttribute('role'), 'group', `${name} segments must have role="group"`);
    assert.equal(segments.getAttribute('aria-label'), expectedLabel, `${name} segments must have descriptive aria-label`);
    for (const icon of icons) {
        assert.equal(icon.getAttribute('aria-hidden'), 'true', `${name} decorative icons must have aria-hidden="true"`);
    }

    // Initial state: first link active with aria-pressed="true", siblings "false".
    links.forEach((link, idx) => {
        assert.equal(link.getAttribute('role'), 'button');
        assert.equal(link.getAttribute('tabindex'), '0');
        assert.equal(link.getAttribute('aria-pressed'), String(idx === 0));
        assert.equal(link.parentElement.classList.contains('is-active'), idx === 0);
    });

    // Mouse click on second link updates aria-pressed and li.is-active together.
    await links[1].click();
    links.forEach((link, idx) => {
        assert.equal(link.getAttribute('aria-pressed'), String(idx === 1));
        assert.equal(link.parentElement.classList.contains('is-active'), idx === 1);
    });

    // Keyboard Enter on first link restores first link active.
    const enterEvent = await links[0].trigger('keydown', {key: 'Enter'});
    assert.equal(enterEvent.defaultPrevented, true);
    links.forEach((link, idx) => {
        assert.equal(link.getAttribute('aria-pressed'), String(idx === 0));
        assert.equal(link.parentElement.classList.contains('is-active'), idx === 0);
    });

    // Keyboard Space on last link activates last link.
    const lastIdx = links.length - 1;
    const spaceEvent = await links[lastIdx].trigger('keydown', {key: ' '});
    assert.equal(spaceEvent.defaultPrevented, true);
    links.forEach((link, idx) => {
        assert.equal(link.getAttribute('aria-pressed'), String(idx === lastIdx));
        assert.equal(link.parentElement.classList.contains('is-active'), idx === lastIdx);
    });
}

console.log('Segments ARIA regression passed (aria-pressed, li.is-active sync, group semantics, icon aria-hidden, keyboard activation across all 4 subclasses).');
