import { contentRegion } from "./region.js";
import { absolute, BLOCKS, findAll, remembered, squash, textLength, type Element, type Node } from "./tree.js";

/** Blocks that mark a table as page layout rather than a grid of values. */
const LAYOUT_TAGS = new Set(["table", "div", "ul", "ol", "h1", "h2", "h3", "p", "form"]);
/** A link followed by emphasis marks ends within this many characters. */
const LONGEST_MARKS = 12;

/** Quotes and lists nested deeper than this are not indented further: each level adds to every line inside it. */
const MAX_INDENTS = 12;

/** Escapes these characters, and any backslashes right before one, which would undo the escape. The end of a link's text counts as its bracket. */
function escapeFor(text: string, special: string): string {
  return text.replace(/\\+|[[\]|]/g, (found, at: number) => {
    if (!found.startsWith("\\")) return special.includes(found) ? `\\${found}` : found;
    return special.includes(text[at + found.length] ?? "]") ? found + found : found;
  });
}

class Writer {
  private readonly base: string;
  /** How many quotes and lists surround what is being written. */
  private indents = 0;

  constructor(base: string) {
    this.base = base;
  }

  private indented<T>(work: () => T): T {
    this.indents++;
    const result = work();
    this.indents--;
    return result;
  }

  /** One line of running text: links, emphasis, code and images, no blocks. */
  inline(nodes: Node[], inLink = false): string {
    let out = "";
    let last = "";
    const add = (piece: string) => {
      if (!piece) return;
      out += piece;
      last = piece;
    };
    for (const n of nodes) {
      if (typeof n === "string") {
        add(squash(n));
        continue;
      }
      const inner = () => this.inline(n.children, inLink);
      switch (n.tag) {
        case "br":
          add("\n");
          break;
        case "a": {
          const text = squash(this.inline(n.children, true)).trim() || imageAlt(n);
          const href = absolute(n.attrs["href"] ?? "", this.base);
          // Buttons side by side have no space between them in the page code.
          if (text && /\)\**$/.test(last.slice(-LONGEST_MARKS))) add(" ");
          add(text && href ? `[${escapeFor(text, "[]")}](${href.replace(/\)/g, "%29").replace(/\(/g, "%28")})` : text);
          break;
        }
        case "b":
        case "strong":
          add(wrap(inner(), "**"));
          break;
        case "i":
        case "em":
          add(wrap(inner(), "*"));
          break;
        case "code":
        case "kbd":
        case "samp":
          add(wrap(inner().replace(/`/g, ""), "`"));
          break;
        case "sup":
        case "sub": {
          const text = inner();
          // A reference such as [1] already reads as one.
          add(!text.trim() || text.trim().startsWith("[") ? text : `<${n.tag}>${text.trim()}</${n.tag}>`);
          break;
        }
        case "img": {
          if (inLink) break;
          const alt = squash(n.attrs["alt"] ?? "").trim();
          const src = absolute(n.attrs["src"] ?? "", this.base);
          if (alt && src) add(`![${escapeFor(alt.replace(/[[\]]/g, ""), "[]")}](${src})`);
          break;
        }
        default: {
          const text = inner();
          add(BLOCKS.has(n.tag) || n.tag === "td" || n.tag === "th" ? ` ${text} ` : text);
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
        if (code) out.push(`\`\`\`${el.attrs["data-lang"] ?? ""}\n${code}\n\`\`\``);
        return;
      }
      case "blockquote": {
        const inner: string[] = [];
        this.indented(() => this.blocks(el.children, inner));
        if (this.indents >= MAX_INDENTS) for (const part of inner) out.push(part);
        else if (inner.length) out.push(inner.join("\n\n").split("\n").map((l) => (l ? `> ${l}` : ">")).join("\n"));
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
        const nested = this.nestedList(li, depth);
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
      this.indented(() => this.blocks(own, parts));
      const text = parts.map((part) => part.replace(/^#+ /, "")).join("\n");
      const inside = this.indents < MAX_INDENTS ? text.replace(/\n/g, `\n${pad}  `) : text;
      if (text) lines.push(`${pad}${el.tag === "ol" ? `${n}.` : "-"} ${inside}`);
      n++;
      for (const sub of nested) {
        const inner = this.nestedList(sub, depth);
        if (inner) lines.push(inner);
      }
    }
    return lines.join("\n");
  }

  private nestedList(el: Element, depth: number): string {
    return this.indented(() => this.list(el, this.indents < MAX_INDENTS ? depth + 1 : depth));
  }

  /** A grid of cells becomes a table; a table used to lay out the page is read as ordinary blocks. */
  private table(el: Element, out: string[]): void {
    const rows = findAll(el, (e) => e.tag === "tr").map((tr) => tr.children.filter((c): c is Element => typeof c !== "string" && (c.tag === "td" || c.tag === "th")));
    const layout = rows.some((row) => row.some(laidOut));
    const width = rows.reduce((most, r) => Math.max(most, r.length), 0);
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

const holdsBlocks: (el: Element) => boolean = remembered((el) => BLOCKS.has(el.tag) || el.children.some((c) => typeof c !== "string" && holdsBlocks(c)));

function rawText(el: Element): string {
  return el.children.map((c) => (typeof c === "string" ? c : c.tag === "br" ? "\n" : rawText(c))).join("");
}

/** The page's main content as markdown: headings, links, lists, tables and code, without menus and footers. */
export function pageMarkdown(html: string, pageUrl: string): string {
  const { content, base } = contentRegion(html, pageUrl);
  const out: string[] = [];
  new Writer(base).blocks(content.children, out);
  return out.join("\n\n");
}
