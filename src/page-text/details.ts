import { Parser } from "htmlparser2";

export interface PageDetails {
  title: string;
  description: string;
  author: string;
  published: string;
  language: string;
  image: string;
  favicon: string;
  site: string;
}

interface Head {
  lang: string;
  title: string;
  heading: string;
  icon: string;
  time: string;
  base: string;
  meta: Map<string, string>;
  data: unknown[];
  bylines: string[];
}

const BYLINE_NAMES = new Set(["author", "byline"]);
const LONGEST_BYLINE = 120;
const DEEPEST_DATA = 4;
const CAPTURED = new Set(["title", "h1", "script"]);

function readHead(html: string): Head {
  const head: Head = { lang: "", title: "", heading: "", icon: "", time: "", base: "", meta: new Map(), data: [], bylines: [] };
  let capturing = "";
  let captured = "";
  let svg = 0;
  let byline: string[] | null = null;
  let bylineDepth = 0;
  const parser = new Parser(
    {
      onopentag(tag, attrs) {
        if (tag === "svg") svg++;
        if (tag === "html") head.lang ||= attrs["lang"] ?? attrs["xml:lang"] ?? "";
        else if (tag === "base") head.base ||= attrs["href"] ?? "";
        else if (tag === "time" && /^\d{4}-\d{2}/.test(attrs["datetime"] ?? "")) head.time ||= attrs["datetime"]!;
        else if (tag === "link" && /^(?:shortcut )?icon$/i.test((attrs["rel"] ?? "").trim())) head.icon ||= attrs["href"] ?? "";
        else if (tag === "meta") {
          const name = (attrs["property"] ?? attrs["name"] ?? attrs["itemprop"] ?? attrs["http-equiv"] ?? "").toLowerCase();
          const content = (attrs["content"] ?? "").trim();
          if (name && content && !head.meta.has(name)) head.meta.set(name, content);
        }
        if (byline) bylineDepth++;
        else if (isByline(tag, attrs)) {
          byline = [];
          bylineDepth = 1;
        }
        if (capturing || svg > 0 || !CAPTURED.has(tag)) return;
        if (tag === "script" && !/^application\/ld\+json/i.test(attrs["type"] ?? "")) return;
        capturing = tag;
        captured = "";
      },
      ontext(text) {
        if (capturing) captured += text;
        else if (byline) byline.push(text);
      },
      onclosetag(tag) {
        if (tag === "svg") svg--;
        if (byline && --bylineDepth === 0) {
          head.bylines.push(oneLine(byline.join(" ")));
          byline = null;
        }
        if (tag !== capturing) return;
        capturing = "";
        if (tag === "title") head.title ||= oneLine(captured);
        else if (tag === "h1") head.heading ||= oneLine(captured);
        else head.data.push(...linkedData(captured));
      },
    },
    { decodeEntities: true, lowerCaseTags: true, lowerCaseAttributeNames: true },
  );
  parser.write(html);
  parser.end();
  return head;
}

function isByline(tag: string, attrs: Record<string, string>): boolean {
  if (tag === "meta" || tag === "link" || tag === "body" || tag === "html") return false;
  return /(?:^|\s)author(?:\s|$)/i.test(attrs["rel"] ?? "")
    || attrs["itemprop"] === "author"
    || (attrs["class"] ?? "").toLowerCase().split(/\s+/).some((c) => BYLINE_NAMES.has(c));
}

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

function linkedData(json: string): unknown[] {
  try {
    const parsed = JSON.parse(json) as unknown;
    const items = Array.isArray(parsed) ? parsed : [parsed];
    return items.flatMap((i) => (isObject(i) && Array.isArray(i["@graph"]) ? [i, ...(i["@graph"] as unknown[])] : [i]));
  } catch {
    return [];
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** The first value of a field across the page's linked data, as text; a person or company gives its name. */
function fromData(data: unknown[], field: string): string {
  for (const item of data) {
    const found = isObject(item) ? asText(item[field]) : "";
    if (found) return found;
  }
  return "";
}

function asText(value: unknown, depth = 0): string {
  if (typeof value === "string") return oneLine(value);
  if (depth > DEEPEST_DATA) return "";
  if (Array.isArray(value)) return [...new Set(value.map((v) => asText(v, depth + 1)).filter(Boolean))].join(", ");
  return isObject(value) ? asText(value["name"] ?? value["url"], depth + 1) : "";
}

function absolute(address: string, base: string): string {
  if (!address) return "";
  try {
    return new URL(address, base).toString();
  } catch {
    return "";
  }
}

const DAY_MONTH_YEAR = /\b(?:\d{1,2} \p{L}{3,12}\.? \d{4}|\p{L}{3,12}\.? \d{1,2},? \d{4})\b/u;

/** The one byline a page shows, split into who and when. Several different bylines belong to items on the page, not to the page. */
function shownByline(bylines: string[]): { author: string; date: string } {
  const different = [...new Set(bylines.filter(Boolean))];
  const only = different.length === 1 && different[0]!.length <= LONGEST_BYLINE ? different[0]! : "";
  const date = DAY_MONTH_YEAR.exec(only)?.[0] ?? "";
  const author = only.replace(date, "").replace(/^\s*(?:written |posted )?by:?\s+/i, "").replace(/^[\s,|·•–—-]+|[\s,|·•–—-]+$/g, "");
  const at = date ? Date.parse(`${date} UTC`) : NaN;
  return { author, date: Number.isNaN(at) ? "" : new Date(at).toISOString().slice(0, 10) };
}

const plain = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

/** Splits "Page name - Site name" when the ending is the site's own name. */
function splitTitle(title: string, siteName: string, host: string): { page: string; site: string } {
  const end = /^(.+?)\s+[-|–—·:]\s+([^|–—·]+?)$/.exec(title) ?? /^(.+)\s+[-|–—·]\s+(.+)$/.exec(title);
  if (!end) return { page: title, site: "" };
  const ending = plain(end[2]!);
  const names = [plain(siteName), plain(host), ...host.split(".").slice(0, -1).map(plain)];
  return ending.length > 1 && names.includes(ending) ? { page: end[1]!, site: end[2]! } : { page: title, site: "" };
}

/** What a page says about itself in its head, linked data and byline. A field the page does not give is an empty string. */
export function pageDetails(html: string, pageUrl: string): PageDetails {
  const { meta, data, bylines, ...head } = readHead(html);
  const named = (...names: string[]) => names.map((n) => meta.get(n) ?? "").find(Boolean) ?? "";
  const base = absolute(head.base, pageUrl) || pageUrl;
  const host = absolute("/", pageUrl).replace(/^\w+:\/\/(?:www\.)?|\/$/g, "");
  const siteName = named("og:site_name", "application-name");
  const title = splitTitle(named("og:title", "twitter:title") || fromData(data, "headline") || head.title || head.heading, siteName, host);
  const byline = shownByline(bylines);
  return {
    title: title.page,
    description: named("description", "og:description", "twitter:description") || fromData(data, "description"),
    author: named("author", "article:author", "citation_author", "dc.creator") || fromData(data, "author") || byline.author,
    published: fromData(data, "datePublished") || named("article:published_time", "datepublished", "date", "citation_publication_date", "dc.date") || byline.date || head.time,
    language: head.lang || named("content-language", "og:locale") || fromData(data, "inLanguage"),
    image: absolute(named("og:image", "twitter:image") || fromData(data, "image"), base),
    favicon: absolute(head.icon || "/favicon.ico", base),
    site: siteName || title.site || fromData(data, "publisher") || host,
  };
}
