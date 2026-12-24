export interface Element {
  tag: string;
  attrs: Record<string, string>;
  children: Node[];
}
export type Node = Element | string;

export const BLOCKS = new Set([
  "address", "article", "blockquote", "body", "center", "dd", "details", "div", "dl", "dt", "fieldset", "figcaption", "figure", "footer", "form", "h1", "h2", "h3", "h4", "h5", "h6",
  "header", "hr", "html", "li", "main", "ol", "p", "pre", "section", "summary", "table", "ul",
]);
/** The only kinds of address a link or picture may have. */
const LINK_SCHEMES = new Set(["http:", "https:", "mailto:", "tel:", "sms:", "ftp:"]);

/** Works a fact about an element out once. A finished tree never changes, and asking again at every level would make deep pages slow. */
export function remembered<T>(work: (el: Element) => T): (el: Element) => T {
  const known = new WeakMap<Element, { value: T }>();
  return (el) => {
    const before = known.get(el);
    if (before) return before.value;
    const value = work(el);
    known.set(el, { value });
    return value;
  };
}

const elementTextLength = remembered((el) => el.children.reduce((n: number, c) => n + textLength(c), 0));

export function textLength(node: Node): number {
  return typeof node === "string" ? node.replace(/\s+/g, " ").trim().length : elementTextLength(node);
}

export function findAll(el: Element, match: (e: Element) => boolean): Element[];
export function findAll(el: Element, match: (e: Element) => boolean, out: Node[]): Node[];
export function findAll(el: Element, match: (e: Element) => boolean, out: Node[] = []): Node[] {
  for (const c of el.children) {
    if (typeof c === "string") continue;
    if (match(c)) out.push(c);
    else findAll(c, match, out);
  }
  return out;
}

export const squash = (s: string) => s.replace(/[ \t\r\n\f\u00a0]+/g, " ");

/** The full address, or null for a place on the same page and for anything that is not a link, such as a script. */
export function absolute(href: string, base: string): string | null {
  const h = href.trim();
  if (!h || h.startsWith("#")) return null;
  try {
    const url = new URL(h, base);
    return LINK_SCHEMES.has(url.protocol) ? url.toString() : null;
  } catch {
    return null;
  }
}
