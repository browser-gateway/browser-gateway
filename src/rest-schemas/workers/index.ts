/** Loads the article extractor when a Cloudflare Worker starts. Optional: page formats also work without it. */
import "./parser-window.js";
import "defuddle/node";
import "./parser-window-clear.js";

export { parserWindowShimmed as markdownParserPreloaded } from "./parser-window.js";
