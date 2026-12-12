export type DocumentReferenceKind = 'UUID' | 'FILENAME' | 'DOCUMENT_CODE';

export interface ExtractedDocumentReference {
  readonly raw: string;
  readonly normalized: string;
  readonly kind: DocumentReferenceKind;
}

const UUID_REGEX =
  /\b([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\b/gi;
const FILENAME_REGEX = /\b([A-Za-z0-9][A-Za-z0-9._-]{0,120}\.(?:pdf|docx|md|txt))\b/gi;
const DOCUMENT_CODE_REGEX = /\b([A-Za-z]{2,12}(?:-[A-Za-z0-9]{1,16}){1,6})\b/g;

/**
 * Pure domain service that detects explicit document references (UUIDs, filenames,
 * and structured hyphenated document codes such as KYN-DOC-DEMO-03) inside user queries.
 */
export class DocumentReferenceExtractor {
  public static extract(query: string): ExtractedDocumentReference[] {
    if (!query || query.trim().length === 0) {
      return [];
    }

    const results: ExtractedDocumentReference[] = [];
    const seen = new Set<string>();
    const coveredRanges: Array<[number, number]> = [];

    const overlapsCovered = (start: number, end: number): boolean =>
      coveredRanges.some(([s, e]) => start < e && end > s);

    const addRef = (
      raw: string,
      normalized: string,
      kind: DocumentReferenceKind,
      start: number,
      end: number,
    ): void => {
      const key = `${kind}:${normalized}`;
      coveredRanges.push([start, end]);
      if (seen.has(key)) {
        return;
      }
      seen.add(key);
      results.push({ raw, normalized, kind });
    };

    for (const match of query.matchAll(UUID_REGEX)) {
      const raw = match[1];
      if (!raw || match.index === undefined) continue;
      addRef(raw, raw.toLowerCase(), 'UUID', match.index, match.index + raw.length);
    }

    for (const match of query.matchAll(FILENAME_REGEX)) {
      const raw = match[1];
      if (!raw || match.index === undefined) continue;
      if (overlapsCovered(match.index, match.index + raw.length)) continue;
      addRef(raw, raw.toLowerCase(), 'FILENAME', match.index, match.index + raw.length);
    }

    for (const match of query.matchAll(DOCUMENT_CODE_REGEX)) {
      const raw = match[1];
      if (!raw || match.index === undefined) continue;
      const start = match.index;
      const end = start + raw.length;
      if (overlapsCovered(start, end)) continue;

      const segments = raw.split('-');
      const hasDigit = /\d/.test(raw);
      // Require either >= 3 segments (e.g. KYN-DOC-DEMO-03, SOP-KIN-A) or a digit (e.g. DOC-03)
      // so ordinary hyphenated prose words (e.g. follow-up, read-only) are not misclassified.
      if (segments.length >= 3 || hasDigit) {
        addRef(raw, raw.toUpperCase(), 'DOCUMENT_CODE', start, end);
      }
    }

    return results;
  }
}
