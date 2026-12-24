import { plain, type Within } from "./plain.js";
import { readTags } from "./read-tags.js";
import { absolute, findAll, remembered, textLength, type Element, type Node } from "./tree.js";

/** Never words a reader would see. Buttons stay: folded sections use them as their headings. */
const DROPPED = new Set(["head", "script", "style", "noscript", "noframes", "noembed", "template", "svg", "canvas", "object", "input", "select", "textarea", "datalist", "map", "dialog"]);
/** Page furniture, by tag or by role. A header or footer inside the content belongs to it. */
const FURNITURE_TAGS = new Set(["nav", "aside"]);
const EDGE_TAGS = new Set(["header", "footer"]);
const FURNITURE_ROLES = new Set(["navigation", "banner", "contentinfo", "complementary", "search", "menu", "menubar", "dialog", "alertdialog"]);
/** Class names and ids that mean furniture in plain HTML, Bootstrap and MediaWiki. */
const FURNITURE_NAMES = new Set([
  "nav", "navbar", "navigation", "menu", "sidebar", "footer", "breadcrumb", "breadcrumbs", "toc", "modal", "popup", "skip-link",
  "cookie", "cookies", "cookie-banner", "cookie-consent", "ads", "noprint", "visually-hidden", "sr-only",
  "mw-editsection", "mw-jump-link", "navbox", "catlinks",
]);
/** Elements nested deeper than this are folded into their parent, as browsers do (Chrome stops at 512). */
const MAX_DEPTH = 512;

/** A region the page marks as main is trusted once it holds this many characters. */
const MIN_MAIN_CHARS = 500;
/** A single article is the content once it holds this share of the page's words. */
const MIN_ARTICLE_SHARE = 0.5;
/** Furniture is dropped only while at least this share of the region's words is left. */
const MIN_KEPT_SHARE = 0.3;

interface Parsed {
  root: Element;
  /** Ids of the panels a button on the page opens and closes. */
  panels: Set<string>;
  /** The address the page says its links start from. */
  base: string;
}

function parse(html: string): Parsed {
  const panels = new Set<string>();
  const root: Element = { tag: "root", attrs: {}, children: [] };
  const stack: Element[] = [root];
  let skipping = 0;
  let base = "";
  readTags(html, {
    open(tag, attrs) {
      if (tag === "base") base ||= attrs["href"] ?? "";
      if (skipping > 0 || DROPPED.has(tag)) {
        skipping++;
        return;
      }
      for (const id of (attrs["aria-controls"] ?? "").split(/\s+/)) if (id) panels.add(id);
      const parent = stack[stack.length - 1]!;
      const el: Element = stack.length > MAX_DEPTH ? parent : { tag, attrs, children: [] };
      if (el !== parent) parent.children.push(el);
      stack.push(el);
    },
    text(text) {
      if (skipping === 0) stack[stack.length - 1]!.children.push(text);
    },
    close() {
      if (skipping > 0) skipping--;
      else if (stack.length > 1) stack.pop();
    },
    restarted() {
      skipping = 0;
    },
  });
  return { root, panels, base };
}

/** Not shown to a reader. A closed tab or fold still holds page content, so it stays. */
function hidden(el: Element, panels: Set<string>): boolean {
  if (el.attrs["role"] === "tabpanel" || el.attrs["hidden"] === "until-found" || panels.has(el.attrs["id"] ?? "")) return false;
  return "hidden" in el.attrs || el.attrs["aria-hidden"] === "true" || /display\s*:\s*none/i.test(el.attrs["style"] ?? "");
}

const holds = (tag: string) => {
  const within: (el: Element) => boolean = remembered((el) => el.children.some((c) => typeof c !== "string" && (c.tag === tag || within(c))));
  return within;
};
const holdsMain = holds("main");
const holdsArticle = holds("article");
const holdsTitle = holds("h1");

function isMain(el: Element): boolean {
  return el.tag === "main" || el.attrs["role"] === "main";
}

function furniture(el: Element, insideContent: boolean): boolean {
  if (isMain(el) || el.tag === "article" || el.tag === "body" || el.tag === "html") return false;
  return FURNITURE_TAGS.has(el.tag)
    || FURNITURE_ROLES.has(el.attrs["role"] ?? "")
    || (EDGE_TAGS.has(el.tag) && !insideContent)
    || [el.attrs["id"] ?? "", ...(el.attrs["class"] ?? "").split(/\s+/)].some((n) => FURNITURE_NAMES.has(n.toLowerCase()));
}

const linkLength: (el: Element) => number = remembered((el) =>
  el.tag === "a" ? textLength(el) : el.children.reduce((n: number, c) => n + (typeof c === "string" ? 0 : linkLength(c)), 0));

/** A list that is nothing but links, as a menu is. */
function linkMenu(el: Element): boolean {
  if (el.tag !== "ul" && el.tag !== "ol") return false;
  const words = textLength(el);
  return words > 0 && linkLength(el) >= 0.9 * words;
}

interface Place {
  content: boolean;
  edge: boolean;
}

/** The page without what a reader never sees, and with everything else as words, links and pictures. */
function shown(el: Element, panels: Set<string>, within: Within): Element {
  const inside: Within = { link: within.link || el.tag === "a", code: within.code || el.tag === "pre", around: [el, within.around[0]!].filter(Boolean) };
  const children: Node[] = [];
  for (const c of el.children) {
    const node = typeof c === "string" ? c : hidden(c, panels) ? null : plain(c, inside);
    if (node !== null) children.push(typeof node === "string" ? node : shown(node, panels, inside));
  }
  return { ...el, children };
}

/** The region without menus, sidebars and footers. */
function withoutFurniture(el: Element, at: Place): Element {
  const here: Place = { content: at.content || isMain(el) || el.tag === "article", edge: at.edge || EDGE_TAGS.has(el.tag) };
  const children: Node[] = [];
  for (const c of el.children) {
    if (typeof c === "string") children.push(c);
    else if (here.edge && linkMenu(c)) continue;
    else if (!furniture(c, here.content) || holdsMain(c) || holdsArticle(c)) children.push(withoutFurniture(c, here));
    // The page's title often sits in its header: keep the title, not the menu around it.
    else children.push(...findAll(c, (e) => e.tag === "h1"));
  }
  return { ...el, children };
}

function only<T>(list: T[]): T | null {
  return list.length === 1 ? list[0]! : null;
}

/** The part of the page that is its content: the region the page itself marks as main, a single article holding most of the words, else the whole page. */
function mainRegion(page: Element): Element {
  const main = only(findAll(page, isMain));
  if (main && textLength(main) >= MIN_MAIN_CHARS) return main;
  const article = only(findAll(page, (e) => e.tag === "article"));
  if (article && textLength(article) >= MIN_ARTICLE_SHARE * textLength(page)) return article;
  return page;
}

export interface Region {
  content: Element;
  /** The address its links start from. */
  base: string;
}

/** The page's content: the main region without menus, sidebars and footers, led by the page's title. */
export function contentRegion(html: string, pageUrl: string): Region {
  const { root, panels, base } = parse(html);
  const page = shown(root, panels, { link: false, code: false, around: [] });
  const region = mainRegion(page);
  const trimmed = withoutFurniture(region, { content: region !== page, edge: false });
  // Furniture names are a guess: when they would take most of the words, keep them all.
  const kept = textLength(trimmed) >= MIN_KEPT_SHARE * textLength(region) ? trimmed : region;
  const title = region !== page && !holdsTitle(kept) ? only(findAll(page, (e) => e.tag === "h1")) : null;
  const content = title ? { ...kept, children: [title, ...kept.children] } : kept;
  return { content, base: absolute(base, pageUrl) ?? pageUrl };
}
