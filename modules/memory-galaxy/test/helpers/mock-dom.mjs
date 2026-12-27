/**
 * 零依赖轻量 DOM / Canvas / ResizeObserver / rAF / Timer 模拟环境，
 * 供 Node 24 离线单元测试验证 mount/update/destroy、键盘交互、安全渲染与布局切换。
 */
function parseStyleString(cssText) {
  const out = {};
  if (!cssText) return out;
  for (const part of cssText.split(';')) {
    const idx = part.indexOf(':');
    if (idx > 0) {
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      out[k] = v;
    }
  }
  return out;
}

class MockClassList {
  constructor(el) {
    this.el = el;
    this.set = new Set();
  }

  _sync() {
    this.el._attributes.set('class', Array.from(this.set).join(' '));
  }

  add(...names) {
    for (const n of names) {
      if (n) this.set.add(n);
    }
    this._sync();
  }

  remove(...names) {
    for (const n of names) this.set.delete(n);
    this._sync();
  }

  contains(name) {
    return this.set.has(name);
  }

  toggle(name, force) {
    if (force === true) {
      this.set.add(name);
    } else if (force === false) {
      this.set.delete(name);
    } else if (this.set.has(name)) {
      this.set.delete(name);
    } else {
      this.set.add(name);
    }
    this._sync();
    return this.set.has(name);
  }

  setFromString(str) {
    this.set.clear();
    if (str) {
      for (const part of String(str).split(/\s+/)) {
        if (part) this.set.add(part);
      }
    }
    this._sync();
  }
}

function createMockCanvasContext() {
  const gradient = { addColorStop() {} };
  return {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    globalAlpha: 1,
    font: '',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    calls: 0,
    save() { this.calls += 1; },
    restore() { this.calls += 1; },
    setTransform() { this.calls += 1; },
    createRadialGradient() { return gradient; },
    fillRect() { this.calls += 1; },
    beginPath() { this.calls += 1; },
    moveTo() { this.calls += 1; },
    lineTo() { this.calls += 1; },
    arc() { this.calls += 1; },
    stroke() { this.calls += 1; },
    fill() { this.calls += 1; },
    fillText() { this.calls += 1; },
    setLineDash() { this.calls += 1; },
  };
}

class MockElement {
  constructor(tagName, ownerDocument) {
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = ownerDocument;
    this.parentNode = null;
    this.children = [];
    this._attributes = new Map();
    this._listeners = new Map();
    this._textContent = '';
    this.style = {
      setProperty(k, v) { this[k] = v; },
    };
    this.classList = new MockClassList(this);
    this.value = '';
    this.checked = false;
    this.disabled = false;
    this.type = '';
    this.placeholder = '';
    this.min = '';
    this.max = '';
    this.scrollTop = 0;
    this.clientWidth = 0;
    this.clientHeight = 0;
    this.width = 0;
    this.height = 0;
    this._rect = null;
    this._ctx = this.tagName === 'CANVAS' ? createMockCanvasContext() : null;
  }

  get className() {
    return this._attributes.get('class') || '';
  }

  set className(val) {
    this.classList.setFromString(val);
  }

  get id() {
    return this._attributes.get('id') || '';
  }

  set id(val) {
    this._attributes.set('id', String(val));
  }

  get textContent() {
    if (this.children.length === 0) return this._textContent;
    return this.children.map(c => c.textContent).join('');
  }

  set textContent(val) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this._textContent = val == null ? '' : String(val);
  }

  get innerHTML() {
    throw new Error('Test guard: innerHTML should never be accessed');
  }

  set innerHTML(_val) {
    throw new Error('Test guard: innerHTML must never be assigned');
  }

  setAttribute(name, value) {
    const str = String(value);
    if (name === 'class') {
      this.classList.setFromString(str);
    } else if (name === 'style') {
      Object.assign(this.style, parseStyleString(str));
      this._attributes.set(name, str);
    } else {
      this._attributes.set(name, str);
    }
  }

  getAttribute(name) {
    return this._attributes.has(name) ? this._attributes.get(name) : null;
  }

  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  removeChild(child) {
    const idx = this.children.indexOf(child);
    if (idx >= 0) {
      this.children.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  getContext(kind) {
    if (this.tagName === 'CANVAS' && kind === '2d') return this._ctx;
    return null;
  }

  getBoundingClientRect() {
    if (this._rect) return this._rect;
    return {
      left: 0,
      top: 0,
      width: this.clientWidth || 1280,
      height: this.clientHeight || 720,
    };
  }

  addEventListener(type, handler) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(handler);
    this.ownerDocument._registry.activeListeners += 1;
  }

  removeEventListener(type, handler) {
    const set = this._listeners.get(type);
    if (set && set.delete(handler)) {
      this.ownerDocument._registry.activeListeners -= 1;
    }
  }

  dispatchEvent(ev) {
    const event = {
      type: ev.type,
      target: this,
      key: ev.key,
      clientX: ev.clientX ?? 0,
      clientY: ev.clientY ?? 0,
      deltaY: ev.deltaY ?? 0,
      pointerId: ev.pointerId ?? 1,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() {},
    };
    const set = this._listeners.get(event.type);
    if (set) {
      for (const fn of Array.from(set)) fn(event);
    }
    return event;
  }

  querySelectorAll(predicate) {
    const out = [];
    const match = typeof predicate === 'function'
      ? predicate
      : el => matchesSimpleSelector(el, predicate);
    const walk = node => {
      for (const child of node.children) {
        if (match(child)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  querySelector(predicate) {
    return this.querySelectorAll(predicate)[0] || null;
  }
}

function matchesSimpleSelector(el, selector) {
  if (selector.startsWith('[') && selector.endsWith(']')) {
    const inner = selector.slice(1, -1);
    const eq = inner.indexOf('=');
    if (eq === -1) return el.getAttribute(inner) !== null;
    const key = inner.slice(0, eq).trim();
    const val = inner.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    return el.getAttribute(key) === val;
  }
  if (selector.startsWith('.')) {
    return el.classList.contains(selector.slice(1));
  }
  return el.tagName === selector.toUpperCase();
}

export function createMockEnv({ width = 1280, height = 720 } = {}) {
  const registry = {
    activeListeners: 0,
    activeObservers: 0,
    activeRafs: 0,
    pendingRafs: new Map(),
    observers: [],
    rafSeq: 1,
  };

  class MockResizeObserver {
    constructor(cb) {
      this.cb = cb;
      this.targets = new Set();
      this.connected = true;
      registry.activeObservers += 1;
      registry.observers.push(this);
    }

    observe(target) {
      this.targets.add(target);
    }

    disconnect() {
      if (this.connected) {
        this.connected = false;
        this.targets.clear();
        registry.activeObservers -= 1;
      }
    }

    trigger() {
      if (this.connected) this.cb([]);
    }
  }

  const win = {
    devicePixelRatio: 1,
    ResizeObserver: MockResizeObserver,
    addEventListener(type, handler) {
      doc._winListeners.add(`${type}:${handler}`);
      registry.activeListeners += 1;
    },
    removeEventListener(type, handler) {
      if (doc._winListeners.delete(`${type}:${handler}`)) {
        registry.activeListeners -= 1;
      }
    },
  };

  const doc = {
    _registry: registry,
    _winListeners: new Set(),
    defaultView: win,
    createElement(tag) {
      return new MockElement(tag, doc);
    },
  };

  const container = new MockElement('div', doc);
  container.clientWidth = width;
  container.clientHeight = height;

  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;

  globalThis.requestAnimationFrame = cb => {
    const id = registry.rafSeq++;
    registry.pendingRafs.set(id, cb);
    registry.activeRafs += 1;
    return id;
  };
  globalThis.cancelAnimationFrame = id => {
    if (registry.pendingRafs.delete(id)) {
      registry.activeRafs -= 1;
    }
  };

  function flushRaf() {
    const entries = Array.from(registry.pendingRafs.entries());
    registry.pendingRafs.clear();
    registry.activeRafs = 0;
    for (const [, cb] of entries) cb(Date.now());
  }

  function resize(nextWidth, nextHeight = height) {
    container.clientWidth = nextWidth;
    container.clientHeight = nextHeight;
    for (const obs of registry.observers) {
      if (obs.connected) obs.trigger();
    }
  }

  function restoreGlobals() {
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancelRaf;
  }

  return {
    container,
    doc,
    win,
    registry,
    flushRaf,
    resize,
    restoreGlobals,
  };
}
