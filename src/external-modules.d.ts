declare module 'word-extractor' {
  interface WordExtractorDocument {
    getBody(options?: { filterUnicode?: boolean }): string
    getHeaders(options?: { filterUnicode?: boolean; includeFooters?: boolean }): string
    getFooters(options?: { filterUnicode?: boolean }): string
  }

  export default class WordExtractor {
    extract(source: Buffer | string): Promise<WordExtractorDocument>
  }
}
