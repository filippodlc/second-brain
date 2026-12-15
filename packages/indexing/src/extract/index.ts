import { HtmlExtractor } from "./html.ts";
import { DocxExtractor, PdfExtractor } from "./office.ts";
import { MarkdownExtractor, PlainTextExtractor } from "./text.ts";
import { UnsupportedFormatError, type ExtractInput, type ExtractedDocument, type TextExtractor } from "./types.ts";

export * from "./types.ts";
export { HtmlExtractor, parseHtml, decodeEntities } from "./html.ts";
export { PdfExtractor, DocxExtractor } from "./office.ts";
export { PlainTextExtractor, MarkdownExtractor, parseMarkdown } from "./text.ts";

/** Sceglie il primo estrattore che supporta il formato. L'ordine conta: i più specifici prima. */
export class ExtractorRegistry implements TextExtractor {
  readonly name = "registry";

  constructor(readonly extractors: readonly TextExtractor[]) {}

  supports(mimeType: string, name: string): boolean {
    return this.extractors.some((e) => e.supports(mimeType, name));
  }

  async extract(input: ExtractInput): Promise<ExtractedDocument> {
    const e = this.extractors.find((x) => x.supports(input.mimeType, input.name));
    if (!e) throw new UnsupportedFormatError(input.mimeType, input.name);
    return e.extract(input);
  }
}

export function defaultExtractors(): ExtractorRegistry {
  return new ExtractorRegistry([
    new PdfExtractor(),
    new DocxExtractor(),
    new HtmlExtractor(),
    new MarkdownExtractor(),
    new PlainTextExtractor(),
  ]);
}
