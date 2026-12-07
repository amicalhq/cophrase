// SPDX-License-Identifier: AGPL-3.0-only

// A small namespace-aware XML reader for WebDAV multistatus bodies, and the request bodies we
// send. Enough for PROPFIND and REPORT answers: elements, attributes, text, CDATA, the five
// predefined entities and numeric references. No DTDs (refused), no external entities.

export const NS = {
  dav: 'DAV:',
  caldav: 'urn:ietf:params:xml:ns:caldav',
  apple: 'http://apple.com/ns/ical/',
  cs: 'http://calendarserver.org/ns/',
} as const;

export interface XmlElement {
  ns: string;
  name: string;
  attrs: Map<string, string>;
  children: XmlElement[];
  text: string;
}

export class XmlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'XmlError';
  }
}

/** Bodies beyond this are refused (a calendar's multistatus of etags stays far below). */
export const MAX_XML_BYTES = 32 * 1024 * 1024;
const MAX_DEPTH = 64;

function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (_, entity: string) => {
    if (entity === 'amp') return '&';
    if (entity === 'lt') return '<';
    if (entity === 'gt') return '>';
    if (entity === 'quot') return '"';
    if (entity === 'apos') return "'";
    const code = entity[1] === 'x' ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
    return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });
}

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

interface Open {
  element: XmlElement;
  rawName: string;
  scope: Map<string, string>;
}

const ATTR = /([^\s=/>]+)\s*=\s*("([^"]*)"|'([^']*)')/g;

/** Parses an XML document into its root element. Throws `XmlError` when unreadable. */
export function parseXml(input: string): XmlElement {
  if (input.length > MAX_XML_BYTES) throw new XmlError('XML body too large');
  const stack: Open[] = [];
  let root: XmlElement | null = null;
  let i = 0;
  const top = () => stack[stack.length - 1];
  const appendText = (text: string) => {
    const open = top();
    if (open) open.element.text += text;
  };
  while (i < input.length) {
    const lt = input.indexOf('<', i);
    if (lt === -1) {
      appendText(decodeEntities(input.slice(i)));
      break;
    }
    if (lt > i) appendText(decodeEntities(input.slice(i, lt)));
    if (input.startsWith('<!--', lt)) {
      const end = input.indexOf('-->', lt + 4);
      if (end === -1) throw new XmlError('Unterminated comment');
      i = end + 3;
      continue;
    }
    if (input.startsWith('<![CDATA[', lt)) {
      const end = input.indexOf(']]>', lt + 9);
      if (end === -1) throw new XmlError('Unterminated CDATA');
      appendText(input.slice(lt + 9, end));
      i = end + 3;
      continue;
    }
    if (input.startsWith('<?', lt)) {
      const end = input.indexOf('?>', lt + 2);
      if (end === -1) throw new XmlError('Unterminated processing instruction');
      i = end + 2;
      continue;
    }
    if (input.startsWith('<!', lt)) throw new XmlError('Document type declarations are refused');
    const gt = input.indexOf('>', lt + 1);
    if (gt === -1) throw new XmlError('Unterminated tag');
    const tag = input.slice(lt + 1, gt);
    i = gt + 1;
    if (tag.startsWith('/')) {
      const name = tag.slice(1).trim();
      const open = stack.pop();
      if (!open || open.rawName !== name) throw new XmlError('Mismatched closing tag');
      if (stack.length === 0) root = open.element;
      continue;
    }
    const selfClosing = tag.endsWith('/');
    const body = selfClosing ? tag.slice(0, -1) : tag;
    const nameEnd = body.search(/\s|$/);
    const rawName = body.slice(0, nameEnd);
    if (!rawName) throw new XmlError('Empty tag name');
    const parentScope = top()?.scope ?? new Map<string, string>([['xml', 'xml']]);
    let scope = parentScope;
    const rawAttrs = new Map<string, string>();
    for (const match of body.slice(nameEnd).matchAll(ATTR)) {
      const key = match[1]!;
      const value = decodeEntities(match[3] ?? match[4] ?? '');
      if (key === 'xmlns' || key.startsWith('xmlns:')) {
        if (scope === parentScope) scope = new Map(parentScope);
        scope.set(key === 'xmlns' ? '' : key.slice(6), value);
      } else rawAttrs.set(key, value);
    }
    const colon = rawName.indexOf(':');
    const prefix = colon === -1 ? '' : rawName.slice(0, colon);
    const element: XmlElement = {
      ns: scope.get(prefix) ?? '',
      name: colon === -1 ? rawName : rawName.slice(colon + 1),
      attrs: rawAttrs,
      children: [],
      text: '',
    };
    const parent = top();
    if (parent) parent.element.children.push(element);
    else if (root || stack.length > 0) throw new XmlError('More than one root element');
    if (selfClosing) {
      if (!parent) root = element;
      continue;
    }
    if (stack.length >= MAX_DEPTH) throw new XmlError('XML nested too deeply');
    stack.push({ element, rawName, scope });
  }
  if (stack.length > 0) throw new XmlError('Unclosed element');
  if (!root) throw new XmlError('No root element');
  return root;
}

export function children(element: XmlElement | undefined, ns: string, name: string): XmlElement[] {
  return element?.children.filter((child) => child.ns === ns && child.name === name) ?? [];
}

export function child(
  element: XmlElement | undefined,
  ns: string,
  name: string,
): XmlElement | undefined {
  return element?.children.find((c) => c.ns === ns && c.name === name);
}

/** The element's text, trimmed (child elements' text excluded). */
export function textOf(element: XmlElement | undefined): string | null {
  if (!element) return null;
  const text = element.text.trim();
  return text.length > 0 ? text : null;
}

/** One `DAV:response` of a multistatus: its href, overall status and the props by status. */
export interface DavResponse {
  href: string;
  /** `DAV:status` of the response itself (sync-collection deletes: 404), else null. */
  status: number | null;
  /** Props that came back 200. */
  props: XmlElement | undefined;
}

function statusCode(element: XmlElement | undefined): number | null {
  const text = textOf(element);
  const code = text ? /^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(text)?.[1] : undefined;
  return code ? Number(code) : null;
}

export function multistatus(root: XmlElement): {
  responses: DavResponse[];
  syncToken: string | null;
} {
  if (root.ns !== NS.dav || root.name !== 'multistatus') {
    throw new XmlError('Expected a DAV:multistatus');
  }
  const responses: DavResponse[] = [];
  for (const response of children(root, NS.dav, 'response')) {
    const href = textOf(child(response, NS.dav, 'href'));
    if (!href) continue;
    let props: XmlElement | undefined;
    for (const propstat of children(response, NS.dav, 'propstat')) {
      const code = statusCode(child(propstat, NS.dav, 'status'));
      if (code !== null && code >= 200 && code < 300) {
        const prop = child(propstat, NS.dav, 'prop');
        if (prop)
          props = props ? { ...props, children: [...props.children, ...prop.children] } : prop;
      }
    }
    responses.push({ href, status: statusCode(child(response, NS.dav, 'status')), props });
  }
  return { responses, syncToken: textOf(child(root, NS.dav, 'sync-token')) };
}
