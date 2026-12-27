import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { mount } from '../index.mjs';
import { SCOPED_CSS } from '../styles.mjs';
import { DEMO_SNAPSHOT, EMPTY_SNAPSHOT, ANOMALY_SNAPSHOT } from '../fixtures.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

class MockTextNode {
  constructor(text, ownerDocument) {
    this.nodeType = 3;
    this.data = String(text);
    this.parentNode = null;
    this.ownerDocument = ownerDocument;
  }
  get textContent() {
    return this.data;
  }
  set textContent(v) {
    this.data = String(v);
  }
}

class MockElement {
  constructor(tagName, ownerDocument, namespaceURI = null) {
    this.nodeType = 1;
    this.tagName = String(tagName).toUpperCase();
    this.namespaceURI = namespaceURI;
    this.ownerDocument = ownerDocument;
    this.parentNode = null;
    this.children = [];
    this.attributes = new Map();
    this.listeners = new Map();
    this._text = null;
    this.value = '';
    this.focused = false;
    this.innerHTMLWriteCount = 0;
  }

  get firstChild() {
    return this.children[0] ?? null;
  }

  get textContent() {
    if (this.children.length === 0) return this._text ?? '';
    return this.children.map((c) => c.textContent).join('');
  }

  set textContent(v) {
    for (const c of this.children) c.parentNode = null;
    this.children = [];
    this._text = v === null || v === undefined ? '' : String(v);
    if (this.tagName === 'OPTION' && !this.attributes.has('value')) {
      this.value = this._text;
    }
  }

  get innerHTML() {
    throw new Error('innerHTML must not be read');
  }

  set innerHTML(_v) {
    this.innerHTMLWriteCount += 1;
    throw new Error('innerHTML is forbidden; use textContent and createElement');
  }

  setAttribute(name, value) {
    const str = String(value);
    this.attributes.set(name, str);
    if (name === 'value') this.value = str;
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  appendChild(child) {
    if (child.parentNode) {
      child.parentNode.removeChild(child);
    }
    child.parentNode = this;
    this.children.push(child);
    if (this.tagName === 'SELECT' && child.tagName === 'OPTION' && child.getAttribute('selected') !== null) {
      this.value = child.value;
    }
    return child;
  }

  removeChild(child) {
    const idx = this.children.indexOf(child);
    if (idx === -1) throw new Error('Child not found');
    this.children.splice(idx, 1);
    child.parentNode = null;
    return child;
  }

  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }

  removeEventListener(type, fn) {
    this.listeners.get(type)?.delete(fn);
  }

  dispatchEvent(ev) {
    const event = {
      type: ev.type,
      target: ev.target ?? this,
      key: ev.key,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
    };
    let cur = this;
    while (cur) {
      const set = cur.listeners?.get(event.type);
      if (set) {
        for (const fn of Array.from(set)) fn(event);
      }
      cur = cur.parentNode;
    }
    return event;
  }

  focus() {
    this.focused = true;
  }

  _matchesSimple(selector) {
    const attrMatch = selector.match(/^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/);
    if (attrMatch) {
      const [, name, val] = attrMatch;
      const actual = this.getAttribute(name);
      return val === undefined ? actual !== null : actual === val;
    }
    if (selector.startsWith('.')) {
      const cls = this.getAttribute('class') ?? '';
      return cls.split(/\s+/).includes(selector.slice(1));
    }
    return this.tagName === selector.toUpperCase();
  }

  querySelectorAll(selector) {
    const out = [];
    const walk = (node) => {
      for (const ch of node.children ?? []) {
        if (ch.nodeType === 1) {
          if (ch._matchesSimple(selector)) out.push(ch);
          walk(ch);
        }
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

class MockDocument {
  createElement(tag) {
    return new MockElement(tag, this);
  }
  createElementNS(ns, tag) {
    return new MockElement(tag, this, ns);
  }
  createTextNode(text) {
    return new MockTextNode(text, this);
  }
}

function createContainer() {
  const doc = new MockDocument();
  return doc.createElement('div');
}

function totalListenerCount(rootEl) {
  let count = 0;
  for (const set of rootEl.listeners.values()) count += set.size;
  return count;
}

test('mount renders scoped style & root, switches tabs via click and keyboard, updates and destroys cleanly', () => {
  const container = createContainer();
  const handle = mount(container, DEMO_SNAPSHOT);

  assert.equal(container.querySelectorAll('[data-whd-style]').length, 1);
  const root = container.querySelector('[data-whd-root]');
  assert.ok(root);
  assert.equal(totalListenerCount(root), 3);

  // Default tab is health
  assert.equal(root.querySelector('[data-whd-tab="health"]').getAttribute('aria-selected'), 'true');
  assert.ok(root.textContent.includes('数据覆盖与缺口'));
  assert.ok(root.textContent.includes('主动沉默'));
  assert.ok(root.textContent.includes('超时静默'));
  assert.ok(root.textContent.includes('缺关联待核'));

  // Switch to cost tab via click
  const costTab = root.querySelector('[data-whd-tab="cost"]');
  costTab.dispatchEvent({ type: 'click', target: costTab });
  assert.equal(root.querySelector('[data-whd-tab="cost"]').getAttribute('aria-selected'), 'true');
  assert.ok(root.textContent.includes('按北京时间自然日分组'));
  assert.ok(root.textContent.includes('输入(含缓存)'));
  assert.ok(root.textContent.includes('2026-12-26'));
  assert.ok(root.textContent.includes('2026-12-27'));

  // Expand request details
  const toggleBtn = root.querySelector('[data-whd-toggle="showRequests"]');
  toggleBtn.dispatchEvent({ type: 'click', target: toggleBtn });
  assert.ok(root.textContent.includes('req-001'));

  // Switch to tools tab via keyboard ArrowRight
  const currentCostTab = root.querySelector('[data-whd-tab="cost"]');
  const keyEv = currentCostTab.dispatchEvent({ type: 'keydown', target: currentCostTab, key: 'ArrowRight' });
  assert.equal(keyEv.defaultPrevented, true);
  assert.equal(root.querySelector('[data-whd-tab="tools"]').getAttribute('aria-selected'), 'true');
  assert.ok(root.textContent.includes('tool_search_memory'));
  assert.ok(root.textContent.includes('tool_vision_see'));

  // update() preserves active tab
  handle.update(EMPTY_SNAPSHOT);
  assert.equal(root.querySelector('[data-whd-tab="tools"]').getAttribute('aria-selected'), 'true');
  assert.ok(root.textContent.includes('暂无工具调用明细记录'));

  // destroy() removes DOM nodes and listeners; idempotent
  handle.destroy();
  assert.equal(container.children.length, 0);
  assert.equal(totalListenerCount(root), 0);
  assert.doesNotThrow(() => handle.destroy());
  assert.doesNotThrow(() => handle.update(DEMO_SNAPSHOT));
  assert.equal(container.children.length, 0);
});

test('re-mounting the same container tears down previous instance cleanly', () => {
  const container = createContainer();
  mount(container, DEMO_SNAPSHOT);
  const firstRoot = container.querySelector('[data-whd-root]');
  assert.equal(totalListenerCount(firstRoot), 3);

  const handle2 = mount(container, ANOMALY_SNAPSHOT);
  assert.equal(container.querySelectorAll('[data-whd-style]').length, 1);
  assert.equal(container.querySelectorAll('[data-whd-root]').length, 1);
  assert.equal(totalListenerCount(firstRoot), 0);

  const secondRoot = container.querySelector('[data-whd-root]');
  assert.ok(secondRoot !== firstRoot);
  assert.ok(secondRoot.textContent.includes('覆盖范围未知'));
  assert.ok(secondRoot.textContent.includes('负时长'));

  // Switch to tools tab: missing tools must show unknown, NOT 42
  const toolsTab = secondRoot.querySelector('[data-whd-tab="tools"]');
  toolsTab.dispatchEvent({ type: 'click', target: toolsTab });
  assert.ok(secondRoot.textContent.includes('严禁从工具目录数量推断调用次数'));
  assert.equal(secondRoot.textContent.includes('42'), false);

  handle2.destroy();
});

test('malicious HTML strings render strictly as text and tool parameters never leak into DOM', () => {
  const container = createContainer();
  const payload = '<script>alert("xss")</script>';
  const secretArg = 'TOP_SECRET_TOOL_ARG_9988';
  const secretRes = 'TOP_SECRET_TOOL_RESULT_7766';
  const t0 = 1_700_000_000_000;

  const handle = mount(container, {
    version: 1,
    from: t0,
    to: t0 + 10_000,
    coverage: [{ from: t0, to: t0 + 10_000 }],
    services: [{ name: payload, state: 'ok', checkedAt: t0 }],
    turns: [{
      id: 'turn-safe-1',
      channel: payload,
      at: t0,
      endedAt: t0 + 500,
      status: '已回复',
      replyCount: 1,
      requests: [],
    }],
    tools: [{
      id: 'tl-safe-1',
      turnId: 'turn-safe-1',
      name: 'tool_safe',
      state: 'ok',
      startedAt: t0,
      finishedAt: t0 + 100,
      retryOf: null,
      args: secretArg,
      params: { token: secretArg },
      result: secretRes,
    }],
  });

  const root = container.querySelector('[data-whd-root]');
  assert.ok(root.textContent.includes(payload));
  assert.equal(root.querySelectorAll('script').length, 0);

  const toolsTab = root.querySelector('[data-whd-tab="tools"]');
  toolsTab.dispatchEvent({ type: 'click', target: toolsTab });
  assert.equal(root.textContent.includes(secretArg), false);
  assert.equal(root.textContent.includes(secretRes), false);

  handle.destroy();
});

test('invalid snapshot version shows error alert without demo fallback', () => {
  const container = createContainer();
  const handle = mount(container, { version: 99 });
  const root = container.querySelector('[data-whd-root]');
  assert.ok(root.textContent.includes('不支持的快照版本'));
  assert.ok(root.textContent.includes('不会使用演示数据兜底'));
  assert.equal(root.textContent.includes('svc-gateway'), false);
  handle.destroy();
});

test('all tables are wrapped in horizontally scrollable .whd-table-wrap for mobile safety', () => {
  const container = createContainer();
  const handle = mount(container, DEMO_SNAPSHOT);
  const root = container.querySelector('[data-whd-root]');

  for (const tabKey of ['health', 'cost', 'tools']) {
    const tab = root.querySelector(`[data-whd-tab="${tabKey}"]`);
    tab.dispatchEvent({ type: 'click', target: tab });
    const tables = root.querySelectorAll('table');
    assert.ok(tables.length > 0, `expected tables in ${tabKey}`);
    for (const table of tables) {
      const parentClass = table.parentNode?.getAttribute('class') ?? '';
      assert.ok(parentClass.includes('whd-table-wrap'), `table in ${tabKey} must be inside .whd-table-wrap`);
    }
  }
  handle.destroy();
});

test('SCOPED_CSS scopes every selector under .whd-root and includes mobile breakpoint', () => {
  assert.ok(SCOPED_CSS.includes('@media (max-width: 760px)'));
  const stripped = SCOPED_CSS.replace(/\/\*[\s\S]*?\*\//g, '');

  const checkBlock = (cssText) => {
    let i = 0;
    while (i < cssText.length) {
      while (i < cssText.length && /\s/.test(cssText[i])) i += 1;
      if (i >= cssText.length) break;
      const brace = cssText.indexOf('{', i);
      if (brace === -1) break;
      const prelude = cssText.slice(i, brace).trim();
      let depth = 1;
      let j = brace + 1;
      while (j < cssText.length && depth > 0) {
        if (cssText[j] === '{') depth += 1;
        else if (cssText[j] === '}') depth -= 1;
        j += 1;
      }
      const body = cssText.slice(brace + 1, j - 1);
      if (prelude.startsWith('@media')) {
        checkBlock(body);
      } else if (!prelude.startsWith('@keyframes')) {
        const selectors = prelude.split(',').map((s) => s.trim()).filter(Boolean);
        for (const sel of selectors) {
          assert.ok(
            sel.startsWith('.whd-root'),
            `CSS selector must be scoped to .whd-root, found: ${sel}`,
          );
        }
      }
      i = j;
    }
  };

  checkBlock(stripped);
});

test('demo.html marks demo preview, has zero external URLs, and script syntax is valid', () => {
  const demoPath = path.resolve(__dirname, '../demo.html');
  const html = fs.readFileSync(demoPath, 'utf8');
  assert.ok(html.includes('演示数据预览'));
  assert.equal(/https?:\/\//i.test(html), false, 'demo.html must not contain external http(s) URLs');
  assert.equal(/\/\/cdn/i.test(html), false, 'demo.html must not reference CDNs');

  const scriptMatch = html.match(/<script type="module">([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'demo.html must contain module script');
  // Strip ESM import lines for vm.Script syntax validation
  const body = scriptMatch[1].replace(/^\s*import\s+[^;]+;\s*$/gm, '');
  assert.doesNotThrow(() => new vm.Script(body));
});

test('index.mjs never imports fixtures.mjs or uses innerHTML', () => {
  for (const file of ['index.mjs', 'render.mjs', 'analytics.mjs', 'time.mjs', 'styles.mjs']) {
    const content = fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');
    assert.equal(content.includes('fixtures.mjs'), false, `${file} must not import fixtures.mjs`);
    assert.equal(content.includes('innerHTML'), false, `${file} must not use innerHTML`);
  }
});
