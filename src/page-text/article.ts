import { contentRegion } from "./region.js";
import { absolute, BLOCKS, squash, type Element, type Node } from "./tree.js";

/** Tags the article keeps. Any other tag is replaced by what it holds. */
const KEPT = new Set([
  "address", "h1", "h2", "h3", "h4", "h5", "h6", "p", "br", "hr", "blockquote", "pre", "ul", "ol", "li", "dl", "dt", "dd", "figure", "figcaption", "details", "summary",
  "table", "caption", "thead", "tbody", "tfoot", "tr", "th", "td",
  "a", "img", "strong", "b", "em", "i", "u", "s", "del", "ins", "mark", "small", "sub", "sup", "code", "kbd", "samp", "var", "q", "cite", "abbr", "time", "bdi",
]);
const EMPTY_TAGS = new Set(["br", "hr", "img"]);
/** Attributes the article keeps, per tag. Nothing else passes, so no script, style or tracking does. */
const KEPT_ATTRS: Record<string, string[]> = { img: ["alt", "width", "height"], th: ["colspan", "rowspan"], td: ["colspan", "rowspan"], ol: ["start"], time: ["datetime"], abbr: ["title"], bdi: ["dir"] };
const ADDRESS_ATTR: Record<string, string> = { a: "href", img: "src" };

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
const encode = (s: string) => s.replace(/[&<>"]/g, (c) => ENTITIES[c]!);

function attributes(el: Element, base: string): string | null {
  let out = "";
  const name = ADDRESS_ATTR[el.tag];
  if (name) {
    const address = absolute(el.attrs[name] ?? "", base);
    if (!address) return null;
    out += ` ${name}="${encode(address)}"`;
  }
  for (const attr of KEPT_ATTRS[el.tag] ?? []) {
    const value = el.attrs[attr];
    if (value) out += ` ${attr}="${encode(value)}"`;
  }
  const lang = el.tag === "code" ? el.attrs["data-lang"] : undefined;
  return lang ? `${out} class="language-${encode(lang)}"` : out;
}

function write(nodes: Node[], base: string, inCode: boolean): string {
  let out = "";
  for (const n of nodes) {
    if (typeof n === "string") {
      out += encode(inCode ? n : squash(n));
      continue;
    }
    const attrs = KEPT.has(n.tag) ? attributes(n, base) : null;
    if (EMPTY_TAGS.has(n.tag)) {
      if (attrs !== null) out += `<${n.tag}${attrs}>`;
      continue;
    }
    const inner = write(n.children, base, inCode || n.tag === "pre");
    const cell = n.tag === "td" || n.tag === "th";
    if (attrs !== null && (cell || inner.trim())) out += `<${n.tag}${attrs}>${inner}</${n.tag}>`;
    else if (inCode || !BLOCKS.has(n.tag)) out += inner;
    else if (inner.trim()) out += `${out === "" || out.endsWith("\n") ? "" : "\n"}${inner.trim()}\n`;
  }
  return out;
}

/** The page's main content as clean HTML: the same content as `pageMarkdown`, with full addresses and without scripts, styles, menus and footers. */
export function pageArticle(html: string, pageUrl: string): string {
  const { content, base } = contentRegion(html, pageUrl);
  return write(content.children, base, false).trim();
}
