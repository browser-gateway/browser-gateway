import { Parser } from "htmlparser2";

/** The parser slows down with every tag left open, so past this many it starts afresh from the same place. Chrome nests at most 512. */
const MAX_OPEN_TAGS = 1024;

export interface TagReader {
  open(tag: string, attrs: Record<string, string>): void;
  text(text: string): void;
  close(tag: string): void;
  /** The parser started afresh: tags opened so far will not be closed. */
  restarted(): void;
}

/** Reads a page's tags and text in order, in time that grows with the page's size however deep it nests. */
export function readTags(html: string, reader: TagReader): void {
  let from = 0;
  while (from < html.length) {
    let next = html.length;
    let open = 0;
    const parser: Parser = new Parser(
      {
        onopentag(tag, attrs) {
          reader.open(tag, attrs);
          if (++open < MAX_OPEN_TAGS) return;
          next = from + parser.endIndex + 1;
          parser.pause();
        },
        ontext: (text) => reader.text(text),
        onclosetag(tag) {
          open--;
          reader.close(tag);
        },
      },
      { decodeEntities: true, lowerCaseTags: true, lowerCaseAttributeNames: true },
    );
    parser.write(from === 0 ? html : html.slice(from));
    if (next === html.length) parser.end();
    else reader.restarted();
    from = next;
  }
}
