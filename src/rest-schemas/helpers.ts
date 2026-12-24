import { pageArticle, pageDetails, pageMarkdown } from "../page-text/index.js";

function orNothing(convert: (html: string, pageUrl: string) => string, rawHtml: string, pageUrl: string): string {
  try {
    return convert(rawHtml, pageUrl);
  } catch {
    return "";
  }
}

function countWords(text: string): number {
  return text.replace(/\]\([^)]*\)/g, "]").match(/[\p{L}\p{N}][^\s]*/gu)?.length ?? 0;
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
    content.readability = orNothing(pageArticle, rawHtml, pageUrl);
    wordCount = countWords(content.readability.replace(/<[^<>]*>/g, " ").replace(/&\w+;/g, ""));
  }

  if (formats.includes("markdown")) {
    content.markdown = orNothing(pageMarkdown, rawHtml, pageUrl) || (content.text ?? (await innerText()));
    wordCount ??= countWords(content.markdown);
  }

  const metadata = wordCount === undefined ? undefined : { ...pageDetails(rawHtml, pageUrl), wordCount };
  return { content, metadata };
}
