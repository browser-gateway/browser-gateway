import { Parser } from "htmlparser2";

interface Element {
  tag: string;
  attrs: Record<string, string>;
  children: Node[];
}
type Node = Element | string;

/** Never words a reader would see. Buttons stay: folded sections use them as their headings. */
const DROPPED = new Set(["head", "script", "style", "noscript", "template", "svg", "iframe", "canvas", "object", "input", "select", "textarea", "datalist", "audio", "video", "map", "dialog"]);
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
const BLOCKS = new Set([
  "address", "article", "blockquote", "body", "center", "dd", "details", "div", "dl", "dt", "fieldset", "figcaption", "figure", "footer", "form", "h1", "h2", "h3", "h4", "h5", "h6",
  "header", "hr", "html", "li", "main", "ol", "p", "pre", "section", "summary", "table", "ul",
]);

/** Blocks that mark a table as page layout rather than a grid of values. */
const LAYOUT_TAGS = new Set(["table", "div", "ul", "ol", "h1", "h2", "h3", "p", "form"]);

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
}

function parse(html: string): Parsed {
  const panels = new Set<string>();
  const root: Element = { tag: "root", attrs: {}, children: [] };
  const stack: Element[] = [root];
  let skipping = 0;
  const parser = new Parser(
    {
      onopentag(tag, attrs) {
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
      ontext(text) {
        if (skipping === 0) stack[stack.length - 1]!.children.push(text);
      },
      onclosetag() {
        if (skipping > 0) skipping--;
        else if (stack.length > 1) stack.pop();
      },
    },
    { decodeEntities: true, lowerCaseTags: true, lowerCaseAttributeNames: true },
  );
  parser.write(html);
  parser.end();
  return { root, panels };
}

function textLength(node: Node): number {
  if (typeof node === "string") return node.replace(/\s+/g, " ").trim().length;
  let n = 0;
  for (const c of node.children) n += textLength(c);
  return n;
}

/** Not shown to a reader. A closed tab or fold still holds page content, so it stays. */
function hidden(el: Element, panels: Set<string>): boolean {
  if (el.attrs["role"] === "tabpanel" || el.attrs["hidden"] === "until-found" || panels.has(el.attrs["id"] ?? "")) return false;
  return "hidden" in el.attrs || el.attrs["aria-hidden"] === "true" || /display\s*:\s*none/i.test(el.attrs["style"] ?? "");
}

function has(el: Element, tag: string): boolean {
  return el.children.some((c) => typeof c !== "string" && (c.tag === tag || has(c, tag)));
}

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

function linkLength(node: Node): number {
  if (typeof node === "string") return 0;
  if (node.tag === "a") return textLength(node);
  return node.children.reduce((n, c) => n + linkLength(c), 0);
}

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

/** The page without what a reader never sees. */
function shown(el: Element, panels: Set<string>): Element {
  const children: Node[] = [];
  for (const c of el.children) {
    if (typeof c === "string") children.push(c);
    else if (!hidden(c, panels)) children.push(shown(c, panels));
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
    else if (!furniture(c, here.content) || has(c, "main") || has(c, "article")) children.push(withoutFurniture(c, here));
    // The page's title often sits in its header: keep the title, not the menu around it.
    else children.push(...findAll(c, (e) => e.tag === "h1"));
  }
  return { ...el, children };
}

function findAll(el: Element, match: (e: Element) => boolean, out: Element[] = []): Element[] {
  for (const c of el.children) {
    if (typeof c === "string") continue;
    if (match(c)) out.push(c);
    else findAll(c, match, out);
  }
  return out;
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

function absolute(href: string, base: string): string | null {
  const h = href.trim();
  if (!h || h.startsWith("#") || /^(javascript|data):/i.test(h)) return null;
  try {
    return new URL(h, base).toString();
  } catch {
    return null;
  }
}

const squash = (s: string) => s.replace(/[ \t\r\n\f\u00a0]+/g, " ");

/** Escapes these characters, and any backslashes right before one, which would undo the escape. The end of a link's text counts as its bracket. */
function escapeFor(text: string, special: string): string {
  return text.replace(/\\+|[[\]|]/g, (found, at: number) => {
    if (!found.startsWith("\\")) return special.includes(found) ? `\\${found}` : found;
    return special.includes(text[at + found.length] ?? "]") ? found + found : found;
  });
}

class Writer {
  private readonly base: string;

  constructor(base: string) {
    this.base = base;
  }

  /** One line of running text: links, emphasis, code and images, no blocks. */
  inline(nodes: Node[], inLink = false): string {
    let out = "";
    for (const n of nodes) {
      if (typeof n === "string") {
        out += squash(n);
        continue;
      }
      const inner = () => this.inline(n.children, inLink);
      switch (n.tag) {
        case "br":
          out += "\n";
          break;
        case "a": {
          const text = squash(this.inline(n.children, true)).trim() || imageAlt(n);
          const href = absolute(n.attrs["href"] ?? "", this.base);
          // Buttons side by side have no space between them in the page code.
          if (text && /\)\**$/.test(out)) out += " ";
          out += text && href ? `[${escapeFor(text, "[]")}](${href.replace(/\)/g, "%29").replace(/\(/g, "%28")})` : text;
          break;
        }
        case "b":
        case "strong":
          out += wrap(inner(), "**");
          break;
        case "i":
        case "em":
          out += wrap(inner(), "*");
          break;
        case "code":
        case "kbd":
        case "samp":
          out += wrap(inner().replace(/`/g, ""), "`");
          break;
        case "img": {
          if (inLink) break;
          const alt = squash(n.attrs["alt"] ?? "").trim();
          const src = absolute(n.attrs["src"] ?? "", this.base);
          if (alt && src) out += `![${escapeFor(alt.replace(/[[\]]/g, ""), "[]")}](${src})`;
          break;
        }
        default: {
          const text = inner();
          out += BLOCKS.has(n.tag) || n.tag === "td" || n.tag === "th" ? ` ${text} ` : text;
        }
      }
    }
    return out;
  }

  blocks(nodes: Node[], out: string[]): void {
    let run: Node[] = [];
    const flush = () => {
      const text = tidy(this.inline(run));
      if (text) out.push(text);
      run = [];
    };
    for (const n of nodes) {
      if (typeof n === "string" || !holdsBlocks(n)) {
        run.push(n);
        continue;
      }
      flush();
      this.block(n, out);
    }
    flush();
  }

  private block(el: Element, out: string[]): void {
    const heading = /^h([1-6])$/.exec(el.tag);
    if (heading) {
      const text = tidy(this.inline(el.children)).replace(/\n+/g, " ").replace(/\*\*/g, "");
      if (text) out.push(`${"#".repeat(Number(heading[1]))} ${text}`);
      return;
    }
    switch (el.tag) {
      case "ul":
      case "ol": {
        const list = this.list(el, 0);
        if (list) out.push(list);
        return;
      }
      case "pre": {
        const code = rawText(el).replace(/^\n+|\s+$/g, "");
        if (code) out.push(`\`\`\`\n${code}\n\`\`\``);
        return;
      }
      case "blockquote": {
        const inner: string[] = [];
        this.blocks(el.children, inner);
        if (inner.length) out.push(inner.join("\n\n").split("\n").map((l) => (l ? `> ${l}` : ">")).join("\n"));
        return;
      }
      case "table":
        this.table(el, out);
        return;
      case "hr":
        out.push("---");
        return;
      default:
        this.blocks(el.children, out);
    }
  }

  private list(el: Element, depth: number): string {
    const lines: string[] = [];
    let n = Number(el.attrs["start"] ?? "1") || 1;
    const pad = "  ".repeat(depth);
    for (const li of el.children) {
      if (typeof li === "string") continue;
      if (li.tag === "ul" || li.tag === "ol") {
        const nested = this.list(li, depth + 1);
        if (nested) lines.push(nested);
        continue;
      }
      const own: Node[] = [];
      const nested: Element[] = [];
      for (const c of li.children) {
        if (typeof c !== "string" && (c.tag === "ul" || c.tag === "ol")) nested.push(c);
        else own.push(c);
      }
      const parts: string[] = [];
      this.blocks(own, parts);
      const text = parts.join("\n").replace(/^#+ /gm, "");
      if (text) lines.push(`${pad}${el.tag === "ol" ? `${n}.` : "-"} ${text.split("\n").join(`\n${pad}  `)}`);
      n++;
      for (const sub of nested) {
        const inner = this.list(sub, depth + 1);
        if (inner) lines.push(inner);
      }
    }
    return lines.join("\n");
  }

  /** A grid of cells becomes a table; a table used to lay out the page is read as ordinary blocks. */
  private table(el: Element, out: string[]): void {
    const rows = findAll(el, (e) => e.tag === "tr").map((tr) => tr.children.filter((c): c is Element => typeof c !== "string" && (c.tag === "td" || c.tag === "th")));
    const layout = rows.some((row) => row.some(laidOut));
    const width = Math.max(0, ...rows.map((r) => r.length));
    const headed = rows.some((r) => r.some((c) => c.tag === "th"));
    const cells = rows.flat();
    const sparse = cells.filter((c) => textLength(c) === 0).length > cells.length / 4;
    if (width < 2 || (!headed && (layout || sparse || rows.length < 2))) {
      for (const row of rows) {
        const parts = row.flatMap((c) => [...c.children, " "]);
        if (row.some(laidOut)) this.blocks(parts, out);
        else out.push(...[tidy(this.inline(parts))].filter(Boolean));
      }
      return;
    }
    const line = (cells: string[]) => `| ${Array.from({ length: width }, (_, i) => cells[i] ?? "").join(" | ")} |`;
    const cellText = (c: Element) => escapeFor(tidy(this.inline(c.children)).replace(/\n+/g, " "), "|");
    const caption = findAll(el, (e) => e.tag === "caption")[0];
    if (caption) this.blocks(caption.children, out);
    const text = rows.map((r) => r.map(cellText)).filter((r) => r.some(Boolean));
    if (text.length === 0) return;
    out.push([line(text[0]!), line(Array.from({ length: width }, () => "---")), ...text.slice(1).map(line)].join("\n"));
  }
}

/** True for a cell that holds blocks with words in them. */
function laidOut(cell: Element): boolean {
  return findAll(cell, (e) => LAYOUT_TAGS.has(e.tag)).some((e) => textLength(e) > 0);
}

/** What a link that is only a picture says. */
function imageAlt(el: Element): string {
  return squash(findAll(el, (e) => e.tag === "img").map((e) => e.attrs["alt"] ?? "").join(" ")).trim();
}

function wrap(text: string, mark: string): string {
  const core = text.trim();
  if (!core || core.includes("\n")) return text;
  return `${/^\s/.test(text) ? " " : ""}${mark}${core}${mark}${/\s$/.test(text) ? " " : ""}`;
}

function tidy(text: string): string {
  return text.replace(/ *\n */g, "\n").replace(/ {2,}/g, " ").replace(/\n{2,}/g, "\n").trim();
}

function holdsBlocks(el: Element): boolean {
  if (BLOCKS.has(el.tag)) return true;
  return el.children.some((c) => typeof c !== "string" && holdsBlocks(c));
}

function rawText(el: Element): string {
  return el.children.map((c) => (typeof c === "string" ? c : c.tag === "br" ? "\n" : rawText(c))).join("");
}

function render(el: Element, base: string): string {
  const out: string[] = [];
  new Writer(base).blocks(el.children, out);
  return out.join("\n\n");
}

/** The page's main content as markdown: headings, links, lists, tables and code, without menus and footers. */
export function pageMarkdown(html: string, pageUrl: string): string {
  const { root, panels } = parse(html);
  const page = shown(root, panels);
  const region = mainRegion(page);
  const trimmed = withoutFurniture(region, { content: region !== page, edge: false });
  // Furniture names are a guess: when they would take most of the words, keep them all.
  const content = textLength(trimmed) >= MIN_KEPT_SHARE * textLength(region) ? trimmed : region;
  const titled = region !== page && !has(content, "h1") ? only(findAll(page, (e) => e.tag === "h1")) : null;
  return render({ ...content, children: titled ? [titled, ...content.children] : content.children }, pageUrl);
}
