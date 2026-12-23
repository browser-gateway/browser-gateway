import { pageDetails, pageMarkdown } from "../page-text/index.js";

/**
 * The main article of a page. Loads its libraries on first use because they
 * are heavy, and never lets them fetch anything on their own.
 */
export async function extractWithDefuddle(rawHtml: string, pageUrl: string, markdown: boolean) {
  const { parseHTML } = await import("linkedom");
  const { Defuddle } = await import("defuddle/node");

  const { document } = parseHTML(rawHtml);
  return Defuddle(document, pageUrl, { markdown, useAsync: false });
}

function markdownOrNothing(rawHtml: string, pageUrl: string): string {
  try {
    return pageMarkdown(rawHtml, pageUrl);
  } catch {
    return "";
  }
}

function countWords(markdown: string): number {
  return markdown.replace(/\]\([^)]*\)/g, "]").match(/[\p{L}\p{N}][^\s]*/gu)?.length ?? 0;
}

/**
 * Fill the requested formats for `/v1/content` and `/v1/scrape`. Markdown falls
 * back to the page's visible text when the page cannot be converted. Metadata is
 * returned when markdown or readability is requested.
 */
export async function extractFormats(
  rawHtml: string,
  pageUrl: string,
  innerText: () => Promise<string>,
  formats: ReadonlyArray<"html" | "text" | "markdown" | "readability">,
): Promise<{ content: Record<string, string>; metadata: Record<string, unknown> | undefined }> {
  const content: Record<string, string> = {};
  let wordCount: number | undefined;

  if (formats.includes("html")) content.html = rawHtml;
  if (formats.includes("text")) content.text = await innerText();

  if (formats.includes("readability")) {
    const article = await extractWithDefuddle(rawHtml, pageUrl, false);
    content.readability = article.content;
    wordCount = article.wordCount;
  }

  if (formats.includes("markdown")) {
    content.markdown = markdownOrNothing(rawHtml, pageUrl) || (content.text ?? (await innerText()));
    wordCount ??= countWords(content.markdown);
  }

  const metadata = wordCount === undefined ? undefined : { ...pageDetails(rawHtml, pageUrl), wordCount };
  return { content, metadata };
}
