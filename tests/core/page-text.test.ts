import { describe, expect, it, vi } from "vitest";
import { pageDetails, pageMarkdown } from "../../src/page-text/index.js";
import { extractFormats } from "../../src/rest-schemas/helpers.js";

const URL_READ = "https://docs.example.org/guide/start";
const FILLER = "This paragraph is part of the page and says enough words that the page counts as a real one for a reader. ".repeat(6);
const page = (body: string, head = "<title>Guide</title>") => `<!doctype html><html lang="en"><head>${head}</head><body>${body}</body></html>`;
const md = (body: string) => pageMarkdown(page(body), URL_READ);
const noText = async () => "";

const ARTICLE = `
  <header><a href="/">Acme</a><nav><ul><li><a href="/pricing">Pricing</a></li></ul></nav></header>
  <aside><a href="/other">Other guides</a></aside>
  <main>
    <h1>Getting started</h1>
    <p>Install the <a href="../cli">command line tool</a> and run <code>acme init</code>. It is <strong>free</strong>.</p>
    <p>${FILLER}</p>
    <ol><li>Sign up</li><li>Add a key<ul><li>Read only</li></ul></li></ol>
    <pre><code>acme init
  --name demo</code></pre>
    <table><tr><th>Plan</th><th>Price</th></tr><tr><td>Team</td><td>$4 | month</td></tr></table>
    <blockquote><p>It took five minutes.</p></blockquote>
    <img src="/a.png" alt="A chart"><script>var secret = "never shown";</script>
  </main>
  <footer><a href="/terms">Terms</a></footer>`;

describe("page text as markdown", () => {
  it("keeps headings, links, lists, code, tables and quotes, and leaves out menus and footers", () => {
    const text = md(ARTICLE);
    expect(text.startsWith("# Getting started")).toBe(true);
    expect(text).toContain("Install the [command line tool](https://docs.example.org/cli) and run `acme init`. It is **free**.");
    expect(text).toContain("1. Sign up\n2. Add a key\n  - Read only");
    expect(text).toContain("```\nacme init\n  --name demo\n```");
    expect(text).toContain("| Plan | Price |\n| --- | --- |\n| Team | $4 \\| month |");
    expect(text).toContain("> It took five minutes.");
    expect(text).toContain("![A chart](https://docs.example.org/a.png)");
    for (const gone of ["Pricing", "Other guides", "Terms", "never shown"]) expect(text).not.toContain(gone);
  });

  it("leaves out menus and footers on a page that marks no main region, and keeps its title", () => {
    const text = md(`<header><h1>Opening hours</h1><ul><li><a href="/b">Shop</a></li></ul></header><nav><a href="/a">Menu entry</a></nav><div><p>${FILLER}</p></div><div class="breadcrumb">You are here</div><footer>Imprint</footer>`);
    expect(text.startsWith("# Opening hours")).toBe(true);
    for (const gone of ["Shop", "Menu entry", "You are here", "Imprint"]) expect(text).not.toContain(gone);
  });

  it("leaves out a list of links in the content's own header, such as languages", () => {
    const text = md(`<main><header><h1>Web page</h1><ul><li><a href="/de">Deutsch</a></li></ul></header><p>${FILLER}</p><ul><li><a href="/real">A link in the article</a></li></ul></main>`);
    expect(text).not.toContain("Deutsch");
    expect(text).toContain("- [A link in the article](https://docs.example.org/real)");
  });

  it("keeps the name beside every quote", () => {
    const quotes = ["Ada Lovelace", "Grace Hopper", "Alan Turing"].map((n, i) => `<div class="quote"><span>Quote number ${i}.</span><span>by <small class="author">${n}</small></span><div class="tags">Tags: <a class="tag" href="/t">work</a></div></div>`).join("");
    const text = md(quotes);
    for (const name of ["Ada Lovelace", "Grace Hopper", "Alan Turing"]) expect(text).toContain(`by ${name}`);
  });

  it("keeps names with underscores as written", () => {
    expect(md(`<p>Call <code>__init__</code> with ensure_ascii. ${FILLER}</p>`)).toContain("Call `__init__` with ensure_ascii.");
  });

  it("keeps every section of a very long document", () => {
    const text = md(Array.from({ length: 400 }, (_, i) => `<section><h2>Section ${i}</h2><p>${FILLER}</p></section>`).join(""));
    expect(text.match(/^## Section \d+$/gm)).toHaveLength(400);
  });

  it("keeps the page when a menu-like name holds most of it", () => {
    const text = md(`<div class="sidebar"><h2>Notes</h2><p>${FILLER}</p><p>The only content.</p></div><p>Short.</p>`);
    expect(text).toContain("The only content.");
  });

  it("does not take one product card for the whole page", () => {
    expect(md(`<article><h2>Featured</h2><p>A small card.</p></article><div><p>${FILLER}</p></div>`)).toContain("This paragraph is part of the page");
  });

  it("keeps closed tabs and folded answers, and drops what the page hides", () => {
    const text = md(`<main><p>${FILLER}</p><div role="tabpanel" hidden>Yearly price: $40</div><h3><button aria-controls="a1">Can I cancel?</button></h3><div id="a1" hidden>Yes.</div><div hidden>Template row</div><div style="display:none">Popup</div></main>`);
    expect(text).toContain("Yearly price: $40");
    expect(text).toContain("### Can I cancel?\n\nYes.");
    expect(text).not.toContain("Template row");
    expect(text).not.toContain("Popup");
  });

  it("keeps links, pictures and table cells whole when their words hold a backslash", () => {
    const text = md(String.raw`<main><p><a href="/c">Folder C:\</a> and <a href="/d">a\[b]</a></p><p><img src="/p.png" alt="Drive D:\"></p>
      <table><tr><th>Pattern</th><th>Path</th></tr><tr><td>a\|b</td><td>C:\dir\</td></tr></table></main>`);
    expect(text).toContain(String.raw`[Folder C:\\](https://docs.example.org/c)`);
    expect(text).toContain(String.raw`[a\\\[b\]](https://docs.example.org/d)`);
    expect(text).toContain(String.raw`![Drive D:\\](https://docs.example.org/p.png)`);
    expect(text).toContain(String.raw`| a\\\|b | C:\dir\ |`);
  });

  it("never turns a script address into a link", () => {
    expect(md(`<p><a href="javascript:alert(1)">Click</a> ${FILLER}</p>`)).not.toContain("javascript:");
  });

  it("reads a page nested far deeper than a browser allows", () => {
    expect(md(`${"<div>".repeat(20_000)}<p>At the bottom</p>`)).toContain("At the bottom");
  });
});

describe("page details", () => {
  const details = (head: string, body = "", url = URL_READ) => pageDetails(page(body, head), url);

  it("reads the head, with full addresses for the picture and the icon", () => {
    expect(
      details(`<title>Ignored</title><meta property="og:title" content="Start here - Acme Docs"><meta name="description" content="How to begin">
        <meta property="og:site_name" content="Acme Docs"><meta name="author" content="Ada Lovelace"><meta property="article:published_time" content="2026-01-02T03:04:05Z">
        <meta property="og:image" content="/card.png"><link rel="alternate icon" href="/old.png"><link rel="icon" href="icon.svg">`),
    ).toEqual({
      title: "Start here", description: "How to begin", author: "Ada Lovelace", published: "2026-01-02T03:04:05Z", language: "en",
      image: "https://docs.example.org/card.png", favicon: "https://docs.example.org/guide/icon.svg", site: "Acme Docs",
    });
  });

  it("reads linked data, and ignores linked data that is broken or absurdly nested", () => {
    const data = { "@graph": [{ headline: "From data", datePublished: "2026-02-03", author: [{ name: "Grace Hopper" }, { name: "Alan Turing" }], publisher: { name: "Acme News" } }] };
    const got = details(`<script type="application/ld+json">{broken</script><script type="application/ld+json">${JSON.stringify(data)}</script>`);
    expect(got).toMatchObject({ title: "From data", published: "2026-02-03", author: "Grace Hopper, Alan Turing", site: "Acme News" });
    expect(details(`<script type="application/ld+json">{"author":${"[".repeat(5000)}"x"${"]".repeat(5000)}}</script>`).author).toBe("");
  });

  it("takes the author and date from the one byline on the page", () => {
    expect(details("<title>Post</title>", `<p class="author">By Ada Lovelace, for the team<br>13 August 2024</p>`)).toMatchObject({ author: "Ada Lovelace, for the team", published: "2024-08-13" });
  });

  it("does not name people quoted on the page as its author", () => {
    expect(details("<title>Quotes</title>", `<small class="author">Ada Lovelace</small><small class="author">Alan Turing</small>`).author).toBe("");
  });

  it("drops the site's own name from the end of a title, and only that", () => {
    const title = (t: string, url: string) => details(`<title>${t}</title>`, "", url);
    expect(title("Lagos - Wikipedia", "https://en.wikipedia.org/wiki/Lagos")).toMatchObject({ title: "Lagos", site: "Wikipedia" });
    expect(title("Moby-Dick - Herman Melville", "https://books.example.org/")).toMatchObject({ title: "Moby-Dick - Herman Melville", site: "books.example.org" });
  });

  it("leaves unknown fields empty and never fails on an empty page", () => {
    expect(pageDetails("", URL_READ)).toMatchObject({ title: "", description: "", author: "", published: "", language: "", image: "", site: "docs.example.org" });
  });
});

describe("the page formats", () => {
  const html = page(ARTICLE);

  it("returns only what was asked for, page code untouched", async () => {
    const both = await extractFormats(html, URL_READ, async () => "visible", ["html", "text"]);
    expect(both).toEqual({ content: { html, text: "visible" }, metadata: undefined });
  });

  it("returns the same metadata fields as before with markdown and with readability", async () => {
    const fields = ["author", "description", "favicon", "image", "language", "published", "site", "title", "wordCount"];
    for (const format of ["markdown", "readability"] as const) {
      const { content, metadata } = await extractFormats(html, URL_READ, noText, [format]);
      expect(Object.keys(content)).toEqual([format]);
      expect(Object.keys(metadata!).sort()).toEqual(fields);
      expect(metadata!.wordCount).toBeGreaterThan(100);
    }
  });

  it("falls back to the visible text when a page has nothing to convert", async () => {
    const { content } = await extractFormats(page(`<canvas></canvas>`), URL_READ, async () => "Drawn by a script", ["markdown"]);
    expect(content.markdown).toBe("Drawn by a script");
  });

  it("contacts no other service while reading a page, whatever site it is from", async () => {
    const fetched = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("blocked"));
    try {
      const empty = page(`<div id="app"></div>`);
      for (const url of ["https://www.youtube.com/watch?v=abcdefghijk", "https://x.com/someone/status/20", "https://www.reddit.com/r/test/comments/abc/title/", "https://wiki.c2.com/?WikiWikiWeb"]) {
        await extractFormats(empty, url, noText, ["markdown", "readability"]);
      }
      expect(fetched).not.toHaveBeenCalled();
    } finally {
      fetched.mockRestore();
    }
  });
});
