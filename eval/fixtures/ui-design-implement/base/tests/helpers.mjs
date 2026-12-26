import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

function attributeName(name) {
  return name.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
}

class StubElement {
  constructor(tag, attributes = {}) {
    this.tagName = tag.toUpperCase();
    this.tag = tag;
    this.attributes = { ...attributes };
    this.dataset = {};
    this.children = [];
    this.parentElement = null;
    this.listeners = new Map();
    this.value = attributes.value ?? '';
    this.checked = attributes.checked !== undefined;
    this.disabled = attributes.disabled !== undefined;
    for (const [name, value] of Object.entries(attributes)) {
      if (name.startsWith('data-')) this.dataset[attributeName(name.slice(5))] = value;
    }
  }

  get id() {
    return this.attributes.id ?? '';
  }

  get name() {
    return this.attributes.name ?? '';
  }

  get type() {
    return this.attributes.type ?? '';
  }

  get textContent() {
    return this.children.map(child => child.textContent).join(' ');
  }

  get innerHTML() {
    return this.html ?? '';
  }

  set innerHTML(value) {
    this.html = String(value);
    this.children = parseMarkup(this.html, this);
  }

  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  matches(selector) {
    return matchesSelector(this, selector);
  }

  closest(selector) {
    let current = this;
    while (current) {
      if (current.matches(selector)) return current;
      current = current.parentElement;
    }
    return null;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector) {
    return allDescendants(this).filter(element => matchesSelector(element, selector));
  }
}

function parseAttributes(text) {
  const attributes = {};
  for (const match of text.matchAll(/([:\w-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
    attributes[match[1].toLowerCase()] = match[2] ?? match[3] ?? match[4] ?? '';
  }
  return attributes;
}

function parseMarkup(html, root) {
  const topLevel = [];
  const stack = [root];
  for (const match of html.matchAll(/<(\/?)([a-z][\w-]*)([^>]*)>/gi)) {
    const [, closing, rawTag, rawAttributes] = match;
    const tag = rawTag.toLowerCase();
    if (closing) {
      const index = stack.map(element => element.tag).lastIndexOf(tag);
      if (index > 0) stack.length = index;
      continue;
    }
    const element = new StubElement(tag, parseAttributes(rawAttributes));
    element.parentElement = stack.at(-1);
    element.parentElement.children.push(element);
    if (element.parentElement === root) topLevel.push(element);
    if (!/\/$/.test(rawAttributes) && !['input', 'img', 'br', 'hr', 'meta', 'link'].includes(tag)) stack.push(element);
  }
  return topLevel;
}

function allDescendants(root) {
  return root.children.flatMap(child => [child, ...allDescendants(child)]);
}

function matchesSelector(element, selector) {
  return selector.split(',').some(part => {
    const value = part.trim();
    if (value.startsWith('#')) return element.id === value.slice(1);
    if (value.startsWith('.')) return (element.attributes.class ?? '').split(/\s+/).includes(value.slice(1));
    const match = value.match(/^([a-z][\w-]*)?(?:\[([:\w-]+)(?:=["']?([^\]"']+)["']?)?\])?$/i);
    if (!match) return false;
    if (match[1] && element.tag !== match[1].toLowerCase()) return false;
    if (match[2] && !(match[2].toLowerCase() in element.attributes)) return false;
    return !match[3] || element.attributes[match[2].toLowerCase()] === match[3];
  });
}

function createResponse({ status = 200, body = {} }) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => typeof body === 'string' ? body : JSON.stringify(body),
  };
}

export async function createAppHarness(t, { allowedRequests }) {
  const previous = Object.fromEntries(['document', 'window', 'fetch', 'addEventListener'].map(key => [key, globalThis[key]]));
  const root = new StubElement('div', { id: 'app' });
  const body = new StubElement('body');
  root.parentElement = body;
  body.children.push(root);
  const documentListeners = new StubElement('document');
  const windowListeners = new StubElement('window');
  const document = {
    body,
    querySelector: selector => selector === '#app' ? root : body.querySelector(selector),
    querySelectorAll: selector => body.querySelectorAll(selector),
    getElementById: id => body.querySelector(`#${id}`),
    createElement: tag => new StubElement(tag),
    addEventListener: (type, listener) => documentListeners.addEventListener(type, listener),
  };
  const requests = [];
  const pendingHandlers = [];
  const handlerErrors = [];
  const allowed = new Set(allowedRequests.map(request => `${request.method ?? 'GET'} ${request.url}`));
  const fetch = async (input, options = {}) => {
    const url = String(input);
    const method = options.method ?? 'GET';
    const request = { url, method, body: options.body, settled: false };
    requests.push(request);
    if (!allowed.has(`${method} ${url}`)) throw new Error(`Unexpected request: ${method} ${url}`);
    return new Promise((resolve, reject) => {
      request.resolve = value => {
        request.settled = true;
        resolve(createResponse(value));
      };
      request.reject = error => {
        request.settled = true;
        reject(error);
      };
    });
  };
  const window = {
    document,
    fetch,
    addEventListener: (type, listener) => windowListeners.addEventListener(type, listener),
  };
  globalThis.document = document;
  globalThis.window = window;
  globalThis.fetch = fetch;
  globalThis.addEventListener = window.addEventListener;
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  });

  const flush = async () => {
    for (let index = 0; index < 12; index++) await Promise.resolve();
  };
  const dispatch = async (target, type) => {
    const event = {
      type,
      target,
      currentTarget: root,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() {},
    };
    const handlers = [root, body, documentListeners, windowListeners]
      .flatMap(element => (element.listeners.get(type) ?? []).map(listener => ({ element, listener })));
    assert.ok(handlers.length > 0, `No delegated ${type} listener is registered`);
    for (const { element, listener } of handlers) {
      event.currentTarget = element;
      const result = listener(event);
      if (result && typeof result.then === 'function') {
        pendingHandlers.push(result.catch(error => { handlerErrors.push(error); }));
      }
    }
    await flush();
    assert.deepEqual(handlerErrors, []);
  };
  const findAction = (action, id) => {
    const element = root.querySelectorAll(`[data-action="${action}"]`)
      .find(candidate => id === undefined || candidate.dataset.id === id);
    assert.ok(element, `Missing rendered action ${action}${id ? ` for ${id}` : ''}: ${root.innerHTML}`);
    return element;
  };
  await import(`${new URL('../src/app.js', import.meta.url).href}?harness=${randomUUID()}`);
  await flush();
  assert.deepEqual(handlerErrors, []);
  return {
    root,
    requests,
    async input(name, value, type = 'input') {
      const control = root.querySelector(`[name="${name}"]`);
      assert.ok(control, `Missing control ${name}: ${root.innerHTML}`);
      control.value = String(value);
      await dispatch(control, type);
    },
    async toggle(name, checked) {
      const control = root.querySelector(`[name="${name}"]`);
      assert.ok(control, `Missing control ${name}: ${root.innerHTML}`);
      control.checked = checked;
      control.value = checked ? 'on' : '';
      await dispatch(control, 'change');
    },
    async click(action, id) {
      await dispatch(findAction(action, id), 'click');
    },
    async respond(index, response) {
      assert.ok(requests[index], `Missing request ${index}`);
      requests[index].resolve(response);
      await flush();
      await Promise.all(pendingHandlers);
      await flush();
      assert.deepEqual(handlerErrors, []);
    },
    async fail(index, message) {
      assert.ok(requests[index], `Missing request ${index}`);
      requests[index].reject(new Error(message));
      await flush();
      await Promise.all(pendingHandlers);
      await flush();
      assert.deepEqual(handlerErrors, []);
    },
    async settle() {
      await flush();
      assert.deepEqual(handlerErrors, []);
    },
  };
}
