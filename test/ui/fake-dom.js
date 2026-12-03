// A minimal DOM for the UI tests: the project has no jsdom or happy-dom, and
// the UI code only uses createElement, attributes, a few properties, append,
// replaceChildren, textContent and events.

class FakeNode {
  constructor(doc) {
    this.ownerDocument = doc;
    this.parentNode = null;
  }

  remove() {
    if (!this.parentNode) return;
    const siblings = this.parentNode.childNodes;
    siblings.splice(siblings.indexOf(this), 1);
    this.parentNode = null;
  }
}

class FakeText extends FakeNode {
  constructor(doc, text) {
    super(doc);
    this.data = String(text);
  }

  get textContent() {
    return this.data;
  }
}

export class FakeElement extends FakeNode {
  constructor(doc, tag) {
    super(doc);
    this.tagName = tag.toUpperCase();
    this.childNodes = [];
    this.attributes = new Map();
    this.listeners = new Map();
    this.value = '';
    this.checked = false;
    this.disabled = false;
    this.hidden = false;
    this.focused = false;
  }

  get children() {
    return this.childNodes.filter((n) => n instanceof FakeElement);
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  hasAttribute(name) {
    return this.attributes.has(name);
  }

  removeAttribute(name) {
    this.attributes.delete(name);
  }

  append(...nodes) {
    for (const node of nodes) {
      const child = node instanceof FakeNode ? node : new FakeText(this.ownerDocument, node);
      child.remove();
      child.parentNode = this;
      this.childNodes.push(child);
    }
  }

  replaceChildren(...nodes) {
    for (const child of [...this.childNodes]) child.remove();
    this.append(...nodes);
  }

  get textContent() {
    return this.childNodes.map((n) => n.textContent).join('');
  }

  set textContent(text) {
    this.replaceChildren(String(text));
  }

  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }

  removeEventListener(type, fn) {
    const list = this.listeners.get(type) ?? [];
    const i = list.indexOf(fn);
    if (i >= 0) list.splice(i, 1);
  }

  dispatchEvent(event) {
    event.target ??= this;
    for (const fn of [...(this.listeners.get(event.type) ?? [])]) fn(event);
    return !event.defaultPrevented;
  }

  click() {
    if (!this.disabled) this.dispatchEvent(makeEvent('click'));
  }

  focus() {
    this.focused = true;
  }
}

/**
 * An event with `preventDefault`.
 * @param {string} type
 * @returns {{type: string, defaultPrevented: boolean, preventDefault: () => void, target?: unknown}}
 */
export function makeEvent(type) {
  return {
    type,
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
  };
}

export function createDocument() {
  const doc = {
    createElement: (tag) => new FakeElement(doc, tag),
    createTextNode: (text) => new FakeText(doc, text),
  };
  return doc;
}

// A fresh root element, as `renderOptions`/`renderPopup` receive it.
export function createRoot() {
  return createDocument().createElement('main');
}

export function* walk(node) {
  yield node;
  for (const child of node.children) yield* walk(child);
}

export function findAll(root, predicate) {
  return [...walk(root)].filter(predicate);
}

export function byId(root, id) {
  const found = findAll(root, (el) => el.getAttribute('id') === id);
  if (found.length !== 1) throw new Error(`expected one #${id}, found ${found.length}`);
  return found[0];
}

// The one button whose text is exactly `text` and that is not inside a hidden element.
export function button(root, text) {
  const found = findAll(root, (el) => el.tagName === 'BUTTON' && el.textContent === text && isShown(el));
  if (found.length !== 1) throw new Error(`expected one visible button "${text}", found ${found.length}`);
  return found[0];
}

export function hasButton(root, text) {
  return findAll(root, (el) => el.tagName === 'BUTTON' && el.textContent === text && isShown(el)).length > 0;
}

export function isShown(el) {
  for (let n = el; n; n = n.parentNode) if (n.hidden) return false;
  return true;
}

// Sets a field value and fires `input`.
export function type(el, value) {
  el.value = value;
  el.dispatchEvent(makeEvent('input'));
}

/** Lets pending promise callbacks run. */
export async function flush() {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}
