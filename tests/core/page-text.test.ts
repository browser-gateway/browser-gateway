import { describe, expect, it, vi } from "vitest";
import { pageArticle, pageDetails, pageMarkdown } from "../../src/page-text/index.js";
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

  it.each([
    ["a picture that is a link", `<a href="/p"><img src="/p.jpg" alt="Poster"></a>`, "[![Poster](https://docs.example.org/p.jpg)](https://docs.example.org/p)"],
    ["a picture beside words in a link", `<a href="/p"><img src="/p.jpg" alt="Poster"> See [it]</a>`, String.raw`[![Poster](https://docs.example.org/p.jpg) See \[it\]](https://docs.example.org/p)`],
    ["two pictures in one link", `<a href="/p"><img src="/1.jpg" alt="One"><b><img src="/2.jpg" alt="Two"></b></a>`, "[![One](https://docs.example.org/1.jpg)**![Two](https://docs.example.org/2.jpg)**](https://docs.example.org/p)"],
    ["a linked picture with no description", `<a href="/p"><img src="/p.jpg"></a>`, "[![](https://docs.example.org/p.jpg)](https://docs.example.org/p)"],
    ["a picture with no description", `<p>Figure 1</p><img src="/f.png"><img src="/g.png" alt="">`, "Figure 1\n\n![](https://docs.example.org/f.png)![](https://docs.example.org/g.png)"],
    ["a picture in a link that goes nowhere", `<a href="#top"><img src="/p.jpg" alt="Poster"></a>`, "![Poster](https://docs.example.org/p.jpg)"],
    ["brackets in a picture's address", `<img src="/a_(b).jpg" alt="B">`, "![B](https://docs.example.org/a_%28b%29.jpg)"],
    ["brackets in a link's address", `<a href="/a_(b)">B</a>`, "[B](https://docs.example.org/a_%28b%29)"],
    ["the name of a linked picture that has no address", `<a href="/p"><img src="data:image/gif;base64,R0" alt="Poster"></a>`, "[Poster](https://docs.example.org/p)"],
    ["a small icon in a link as its name only", `<a href="/x"><img src="/x.png" width="16" alt="Feed"></a> <a href="/y"><img src="/y.png" height="20" alt="Flag"> Nigeria</a>`, "[Feed](https://docs.example.org/x) [Nigeria](https://docs.example.org/y)"],
    ["a small picture with a description", `<img src="/x.png" width="16" alt="Feed">`, "![Feed](https://docs.example.org/x.png)"],
    ["a large picture that states its size", `<img src="/x.png" width="33" height="100%">`, "![](https://docs.example.org/x.png)"],
  ])("keeps %s", (_, body, expected) => {
    expect(md(`<main>${body}</main>`)).toBe(expected);
  });

  it("leaves out icons and tracking dots that have no description", () => {
    expect(md(`<main><p>Words <img src="/dot.gif" width="1" height="1"><img src="/i.png" width="32"><img src="/j.png" height="0"></p></main>`)).toBe("Words");
  });

  it("does not mistake a stand-in character on the page for a picture", () => {
    expect(md(`<main><a href="/p">Before \uFFFC after <img src="/p.jpg" alt="Poster"></a></main>`)).toBe("[Before after ![Poster](https://docs.example.org/p.jpg)](https://docs.example.org/p)");
    expect(md(`<main><a href="/p"><img src="blob:x" alt="Old \uFFFC poster"></a></main>`)).toBe("[Old poster](https://docs.example.org/p)");
  });

  it.each([
    ["a heading", `<a href="/p"><h2>Title</h2></a>`, "## [Title](https://docs.example.org/p)"],
    ["a card, on its heading", `<a href="/p"><div><img src="/c.jpg" alt="Cover"></div><span>May 4</span><h3>Title</h3><p>About it.</p></a>`, "![Cover](https://docs.example.org/c.jpg)\n\nMay 4\n\n### [Title](https://docs.example.org/p)\n\nAbout it."],
    ["a card with no heading, on its first words", `<a href="/p"><div><img src="/c.jpg" alt="Cover"></div><div>Title</div><p>About it.</p></a>`, "![Cover](https://docs.example.org/c.jpg)\n\n[Title](https://docs.example.org/p)\n\nAbout it."],
    ["a card whose heading is empty", `<a href="/p"><h3> </h3><div>Title</div></a>`, "[Title](https://docs.example.org/p)"],
    ["a card that is only a picture", `<a href="/p"><div> </div><div><img src="/c.jpg" alt="Cover"></div></a>`, "[![Cover](https://docs.example.org/c.jpg)](https://docs.example.org/p)"],
    ["a card that starts with an icon", `<a href="/p"><div><img src="/i.png" width="16"></div><div><img src="/c.jpg" alt="Cover"></div></a>`, "[![Cover](https://docs.example.org/c.jpg)](https://docs.example.org/p)"],
    ["cards in a list", `<ul><li><a href="/1"><div>One</div></a></li><li><a href="/2"><h4>Two</h4><p>More</p></a></li></ul>`, "- [One](https://docs.example.org/1)\n- [Two](https://docs.example.org/2)\n  More"],
    ["a card laid out with a table", `<a href="/p"><table><tr><td>Title</td></tr></table></a>`, "[Title](https://docs.example.org/p)"],
    ["a card with a link of its own", `<a href="/p"><div><a href="/tag">Tag</a></div><h3>Title</h3></a>`, "[Tag](https://docs.example.org/tag)\n\n### [Title](https://docs.example.org/p)"],
    ["a card with no heading and a link of its own", `<a href="/p"><div><a href="/tag">Tag</a></div><div>Title</div></a>`, "[Tag](https://docs.example.org/tag)\n\n[Title](https://docs.example.org/p)"],
    ["one card, and not what follows it", `<a href="/p"><div></div></a><h3>Next</h3>`, "### Next"],
  ])("keeps the address of a link around %s", (_, body, expected) => {
    expect(md(`<main>${body}</main>`)).toBe(expected);
  });

  it("never turns a script address into a link", () => {
    expect(md(`<p><a href="javascript:alert(1)">Click</a> ${FILLER}</p>`)).not.toContain("javascript:");
  });

  it("reads a page nested far deeper than a browser allows", () => {
    expect(md(`${"<div>".repeat(20_000)}<p>At the bottom</p>`)).toContain("At the bottom");
  });
});

describe("page content as clean HTML", () => {
  const article = (body: string) => pageArticle(page(body), URL_READ);

  it("keeps the same content as markdown, with full addresses", () => {
    const html = article(ARTICLE);
    expect(html.startsWith("<h1>Getting started</h1>")).toBe(true);
    expect(html).toContain('Install the <a href="https://docs.example.org/cli">command line tool</a> and run <code>acme init</code>.');
    expect(html).toContain("<ol><li>Sign up</li><li>Add a key<ul><li>Read only</li></ul></li></ol>");
    expect(html).toContain("<pre><code>acme init\n  --name demo</code></pre>");
    expect(html).toContain("<tr><td>Team</td><td>$4 | month</td></tr>");
    expect(html).toContain('<img src="https://docs.example.org/a.png" alt="A chart">');
    for (const furniture of ["Pricing", "Other guides", "Terms", "never shown"]) expect(html).not.toContain(furniture);
  });

  it("lets nothing through that could run or style", () => {
    const html = article(`<main><p onclick="steal()" style="color:red" class="x" id="y">Hello <a href="javascript:steal()">there</a> <a href="/ok" onmouseover="steal()">fine</a></p>
      <img src="data:text/html,x" alt="no"><img src="/i.png" onerror="steal()" alt='"><b>out'><iframe src="/f">frame</iframe><noframes><b>old</b></noframes><svg><path d="M0 0"/></svg><p>1 &lt;script&gt;steal()&lt;/script&gt; 2</p></main>`);
    expect(html).toBe('<p>Hello there <a href="https://docs.example.org/ok">fine</a></p> <img src="https://docs.example.org/i.png" alt="&quot;&gt;&lt;b&gt;out"><p>1 &lt;script&gt;steal()&lt;/script&gt; 2</p>');
  });

  it("leaves out tags that hold nothing, keeping the space between words and empty table cells", () => {
    expect(article("<main><p> </p><div><p></p> </div><p>a<b> </b>b<i></i></p><table><tr><td></td><td>1</td></tr></table></main>")).toBe("<p>a b</p><table><tr><td></td><td>1</td></tr></table>");
  });

  it("puts blocks it does not keep on their own lines, and leaves code as written", () => {
    expect(article(`<main><div>One</div><div>Two</div><pre><div>a  b</div>\n\n  c</pre></main>`)).toBe("One\nTwo\n<pre><code>a  b\n\n  c</code></pre>");
  });
});

describe("content that is not plain words", () => {
  const both = (body: string) => [md(`<main>${body}</main>`), pageArticle(page(`<main>${body}</main>`), URL_READ)];

  it.each([
    ["an embedded player", `<iframe src="https://play.example.net/embed/abc" title="Demo"></iframe>`, "[Demo](https://play.example.net/embed/abc)", '<a href="https://play.example.net/embed/abc">Demo</a>'],
    ["a video with its file inside", `<p>Watch</p><video><source src="/v.mp4">No video support</video>`, "Watch\n\n[Video](https://docs.example.org/v.mp4)", '<p>Watch</p><a href="https://docs.example.org/v.mp4">Video</a>'],
    ["a sound", `<audio src="/a.mp3" aria-label="Episode 1"></audio>`, "[Episode 1](https://docs.example.org/a.mp3)", '<a href="https://docs.example.org/a.mp3">Episode 1</a>'],
    ["a picture that loads late", `<img src="data:image/gif;base64,R0" data-src="/real.jpg" alt="Late">`, "![Late](https://docs.example.org/real.jpg)", '<img src="https://docs.example.org/real.jpg" alt="Late">'],
    ["a picture with only a set of sizes", `<img srcset="/s.jpg 1x, /l.jpg 2x" alt="Sizes">`, "![Sizes](https://docs.example.org/s.jpg)", '<img src="https://docs.example.org/s.jpg" alt="Sizes">'],
    ["a power", `<p>10<sup>6</sup> of H<sub>2</sub>O<sup><a href="#n">[1]</a></sup></p>`, "10<sup>6</sup> of H<sub>2</sub>O[1]", "<p>10<sup>6</sup> of H<sub>2</sub>O<sup>[1]</sup></p>"],
    ["a formula with its own TeX", `<p><math><semantics><mi>E</mi><annotation encoding="application/x-tex">E = mc^2</annotation></semantics></math></p>`, "$E = mc^2$", "<p>$E = mc^2$</p>"],
    ["a formula in its label", `<p><math alttext="{\\displaystyle a_{1}}"><mi>a</mi></math></p>`, "$a_{1}$", "<p>$a_{1}$</p>"],
    ["a formula in parts", `<p><math display="block"><mfrac><mn>1</mn><msqrt><mi>x</mi></msqrt></mfrac><mo>+</mo><msubsup><mi>y</mi><mn>1</mn><mn>2</mn></msubsup></math></p>`, "$$\\frac{1}{\\sqrt{x}} + y_{1}^{2}$$", "<p>$$\\frac{1}{\\sqrt{x}} + y_{1}^{2}$$</p>"],
  ])("keeps %s", (_, body, markdown, html) => {
    expect(both(body)).toEqual([markdown, html]);
  });

  it.each([
    ["the code", `<pre><code class="hljs language-python">x</code></pre>`, "python"],
    ["the block", `<pre data-lang="ts">x</pre>`, "ts"],
    ["a wrapper", `<div class="highlight-python notranslate"><div class="highlight"><pre>x</pre></div></div>`, "python"],
    ["a source wrapper", `<div class="highlight highlight-source-js"><pre>x</pre></div>`, "js"],
  ])("names a code block's language from %s", (_, body, lang) => {
    expect(both(body)).toEqual([`\`\`\`${lang}\nx\n\`\`\``, `<pre><code class="language-${lang}">x</code></pre>`]);
  });

  it.each([
    ["no language", `<div class="highlight-default"><pre>x</pre></div>`],
    ["the page's language", `<div class="lang-en"><div><div><pre>x</pre></div></div></div>`],
    ["anything but a name", `<pre data-lang='a"><b>'>x</pre>`],
  ])("does not take %s for a code language", (_, body) => {
    expect(both(body)).toEqual(["```\nx\n```", "<pre><code>x</code></pre>"]);
  });

  it("leaves out frames that are not players, videos inside links, and media with no address", () => {
    expect(both(`<p>Words</p><iframe src="https://ads.example.net/x">frame</iframe><a href="/p">Post <video src="/v.mp4"></video></a><video src="blob:https://x/1"></video>`)).toEqual([
      "Words\n\n[Post](https://docs.example.org/p)",
      '<p>Words</p><a href="https://docs.example.org/p">Post </a>',
    ]);
  });

  it("keeps comment lines in code inside a list, and drops heading marks there", () => {
    expect(md("<main><ul><li><h3>Step</h3><pre># install\nnpm i\n# run</pre></li></ul></main>")).toBe("- Step\n  ```\n  # install\n  npm i\n  # run\n  ```");
  });

  it("indents ordinary nesting at every level", () => {
    expect(md("<main><blockquote><p>a</p><blockquote><p>b</p></blockquote></blockquote><ul><li>1<ul><li>2<ul><li>3</li></ul></li></ul></li></ul></main>")).toBe("> a\n>\n> > b\n\n- 1\n  - 2\n    - 3");
  });

  it("marks a code block once, however it nests", () => {
    expect(both("<pre>a <pre>b</pre></pre>")).toEqual(["```\na b\n```", "<pre><code>a <pre>b</pre></code></pre>"]);
  });

  it("starts links from the address the page gives", () => {
    const html = `<html><head><base href="/v2/"></head><body><main><p><a href="guide">Guide</a></p></main></body></html>`;
    expect([pageMarkdown(html, URL_READ), pageArticle(html, URL_READ)]).toEqual(["[Guide](https://docs.example.org/v2/guide)", '<p><a href="https://docs.example.org/v2/guide">Guide</a></p>']);
  });

  it.each(["java\nscript:steal()", "\u0001javascript:steal()", "JaVaScRiPt:steal()", "vbscript:steal()", "data:text/html,x", "blob:https://x/1"])("never keeps %j as a link", (href) => {
    expect(both(`<p><a href="${href}">Click</a></p>`)).toEqual(["Click", "<p>Click</p>"]);
  });
});

describe("pages built to be slow", () => {
  const DEEP = 60_000;
  /** A slow page may take this many times as long as an ordinary page of the same size, whatever the machine. */
  const MOST_TIMES_ORDINARY = 20;
  const read = (body: string) => {
    const html = page(`<main>${body}</main>`);
    const started = performance.now();
    const answers = [pageMarkdown(html, URL_READ), pageArticle(html, URL_READ)];
    pageDetails(html, URL_READ);
    return { answers, ms: performance.now() - started };
  };

  it.each([
    ["nested blocks", "<div>word ".repeat(DEEP)],
    ["nested unknown tags", "<item><entry>word ".repeat(DEEP)],
    ["nested tables", "<table><tr><td>word ".repeat(DEEP)],
    ["nested menus", "<header>word<ul><li><a href='/x'>a</a>".repeat(DEEP)],
    ["nested code blocks", "<pre><code>word ".repeat(DEEP)],
    ["nested formulas", "word <math><mfrac><mi>word</mi>".repeat(DEEP)],
    ["links in a row", "<a href='/x'>word</a>".repeat(DEEP)],
    ["nested cards", "<a href='/x'><div>word ".repeat(DEEP)],
    ["nested cards with headings", "<a href='/x'><h2>word</h2><div>".repeat(DEEP)],
    ["pictures in one link", `<a href='/x'>word${"<img src='/p.jpg' alt='word'>".repeat(DEEP)}</a>`],
    ["small blocks in a row", "<div>word</div>".repeat(4 * DEEP)],
    ["quotes around many blocks", "<blockquote>".repeat(160) + "<p>word</p>".repeat(3 * DEEP)],
    ["lists around many blocks", "<ul><li><div>".repeat(160) + "<p>word</p>".repeat(3 * DEEP)],
    ["titles in a page header", `</main><header>${"<h1>word</h1>".repeat(3 * DEEP)}</header>`],
    ["tables around many blocks", "<table><tr><td>".repeat(160) + "<p>word</p>".repeat(3 * DEEP)],
  ])("reads %s in steady time and keeps their words", (_, body) => {
    const paragraph = "<p>word</p>";
    const ordinary = read(paragraph.repeat(Math.ceil(body.length / paragraph.length)));
    const slow = read(body);
    expect(slow.ms / ordinary.ms).toBeLessThan(MOST_TIMES_ORDINARY);
    for (const answer of slow.answers) expect(answer).toContain("word");
  }, 120_000);

  it.each([
    ["quotes", "<blockquote>".repeat(200)],
    ["lists", "<ul><li><div>".repeat(200)],
    ["lists in lists", "<ul>".repeat(200)],
  ])("does not let deep %s blow up the size of the answer", (_, opening) => {
    const body = `<main>${opening}${"<li>word</li>".repeat(5_000)}</main>`;
    expect(md(body).length).toBeLessThan(5 * body.length);
  });

  it("keeps the words after a very deep stretch", () => {
    expect(md(`${"<div>".repeat(3_000)}<p>deep words</p>${"</div>".repeat(3_000)}<p>words after it</p>`)).toMatch(/deep words[\s\S]*words after it/);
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
