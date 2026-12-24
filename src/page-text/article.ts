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

/** Takes the spaces off the end of what was written since `from`. */
function trimEnd(out: string[], from: number): void {
  while (out.length > from) {
    const last = out.pop()!.trimEnd();
    if (!last) continue;
    out.push(last);
    return;
  }
}

/**
 * Adds the nodes to `out` in pieces, joined once at the end so that deep and long pages stay fast.
 * True when it added more than spaces. `edge` is true when no words stand before these on their line.
 */
function write(nodes: Node[], base: string, out: string[], inCode: boolean, edge: boolean): boolean {
  const start = out.length;
  const lineStart = () => (out.length === start ? edge : out[out.length - 1] === "\n");
  let wrote = false;
  for (const n of nodes) {
    if (typeof n === "string") {
      const text = inCode ? n : lineStart() ? squash(n).trimStart() : squash(n);
      if (text) out.push(encode(text));
      wrote ||= text.trim() !== "";
      continue;
    }
    const at = out.length;
    const attrs = KEPT.has(n.tag) ? attributes(n, base) : null;
    if (EMPTY_TAGS.has(n.tag)) {
      if (attrs === null) continue;
      out.push(`<${n.tag}${attrs}>`);
      wrote = true;
    } else if (attrs !== null) {
      const spaced = !lineStart();
      out.push(`<${n.tag}${attrs}>`);
      if (write(n.children, base, out, inCode || n.tag === "pre", false) || n.tag === "td" || n.tag === "th") {
        out.push(`</${n.tag}>`);
        wrote = true;
      } else {
        const held = out.length > at + 1;
        out.length = at;
        if (held && spaced) out.push(" ");
      }
    } else if (inCode || !BLOCKS.has(n.tag)) {
      wrote = write(n.children, base, out, inCode, lineStart()) || wrote;
    } else {
      if (out.length > start && !lineStart()) out.push("\n");
      const inside = write(n.children, base, out, false, true);
      if (inside) {
        trimEnd(out, at);
        out.push("\n");
        wrote = true;
      } else out.length = at;
    }
  }
  return wrote;
}

/** The page's main content as clean HTML: the same content as `pageMarkdown`, with full addresses and without scripts, styles, menus and footers. */
export function pageArticle(html: string, pageUrl: string): string {
  const { content, base } = contentRegion(html, pageUrl);
  const out: string[] = [];
  write(content.children, base, out, false, true);
  return out.join("").trim();
}
