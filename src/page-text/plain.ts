import { formula } from "./maths.js";
import type { Element, Node } from "./tree.js";

export interface Within {
  link: boolean;
  code: boolean;
  /** The two elements around this one, nearest first: pages name a code block's language up to two levels above it. */
  around: Element[];
}

const LATE_ADDRESSES = ["src", "data-src", "data-original", "data-lazy-src"];
const LATE_SETS = ["srcset", "data-srcset", "data-lazy-srcset"];
const PLAYER_NAMES: Record<string, string> = { video: "Video", audio: "Audio", iframe: "Embedded media" };
/** Languages that say only that the code has none. */
const NO_LANGUAGE = new Set(["default", "none", "plain", "plaintext", "text"]);

/** The address an element loads, wherever a page that loads things late keeps it. */
function address(el: Element): string {
  const sets = LATE_SETS.map((name) => /^\s*(\S+)/.exec(el.attrs[name] ?? "")?.[1]?.replace(/,$/, "") ?? "");
  return [...LATE_ADDRESSES.map((name) => el.attrs[name] ?? ""), ...sets].find((a) => a.trim() && !/^\s*(?:data|blob|about|javascript):/i.test(a)) ?? "";
}

/** A video, sound or embedded player as a link to it. Other frames are adverts and widgets. */
function player(el: Element): Element | null {
  const source = el.children.find((c): c is Element => typeof c !== "string" && c.tag === "source");
  const href = address(el) || (source ? address(source) : "");
  if (!href || (el.tag === "iframe" && !/\/(?:embed|video)\//i.test(href))) return null;
  const name = (el.attrs["title"] ?? el.attrs["aria-label"] ?? "").trim() || PLAYER_NAMES[el.tag]!;
  return { tag: "a", attrs: { href }, children: [name] };
}

function language(el: Element | undefined): string {
  if (!el) return "";
  const named = el.attrs["data-lang"] ?? el.attrs["data-language"]
    ?? /(?:^|\s)(?:language|lang|highlight-source|highlight)-(\S+)/i.exec(el.attrs["class"] ?? "")?.[1] ?? "";
  return /^[a-z0-9+#.]{1,20}(?:-[a-z0-9]{1,10})?$/i.test(named) && !NO_LANGUAGE.has(named.toLowerCase()) ? named.toLowerCase() : "";
}

/** A code block as one `code` in one `pre`, both naming the language when the page does. */
function codeBlock(el: Element, around: Element[]): Element {
  const isCode = (c: Node): c is Element => typeof c !== "string" && c.tag === "code";
  const wrappers = around.filter((e) => e.tag === "div" || e.tag === "figure");
  const lang = [el.children.find(isCode), el, ...wrappers].map(language).find(Boolean);
  const attrs: Record<string, string> = lang ? { "data-lang": lang } : {};
  return { tag: "pre", attrs, children: [{ tag: "code", attrs, children: el.children.flatMap((c) => (isCode(c) ? c.children : [c])) }] };
}

/** Elements that words and links cannot hold, rewritten as ones they can. Null leaves the element out. */
export function plain(el: Element, within: Within): Node | null {
  switch (el.tag) {
    case "math":
      return formula(el);
    case "img":
      return { ...el, attrs: { ...el.attrs, src: address(el) } };
    case "video":
    case "audio":
    case "iframe":
      return within.link ? null : player(el);
    case "pre":
      return within.code ? el : codeBlock(el, within.around);
    default:
      return el;
  }
}
