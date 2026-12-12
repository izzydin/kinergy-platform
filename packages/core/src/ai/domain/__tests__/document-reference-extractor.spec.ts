import { DocumentReferenceExtractor } from '../services/document-reference-extractor';

describe('AI-11.10 DocumentReferenceExtractor', () => {
  it('extracts exact document code with surrounding natural-language text', () => {
    const refs = DocumentReferenceExtractor.extract(
      'Give the treatments that KYN-DOC-DEMO-03 has in it.',
    );
    expect(refs).toEqual([
      {
        raw: 'KYN-DOC-DEMO-03',
        normalized: 'KYN-DOC-DEMO-03',
        kind: 'DOCUMENT_CODE',
      },
    ]);
  });

  it('normalizes lowercase or mixed-case document codes to uppercase', () => {
    const refs = DocumentReferenceExtractor.extract('Resume kyn-doc-demo-03 por favor');
    expect(refs).toEqual([
      {
        raw: 'kyn-doc-demo-03',
        normalized: 'KYN-DOC-DEMO-03',
        kind: 'DOCUMENT_CODE',
      },
    ]);
  });

  it('extracts explicit filenames and UUIDs without duplicating', () => {
    const uuid = 'bbc7588a-a5fc-44d0-855c-30f2ce881240';
    const refs = DocumentReferenceExtractor.extract(
      `Compare 03-kinesiology-services-overview.pdf and ${uuid}`,
    );
    expect(refs).toEqual([
      { raw: uuid, normalized: uuid, kind: 'UUID' },
      {
        raw: '03-kinesiology-services-overview.pdf',
        normalized: '03-kinesiology-services-overview.pdf',
        kind: 'FILENAME',
      },
    ]);
  });

  it('returns empty array for normal queries and ordinary hyphenated prose', () => {
    expect(
      DocumentReferenceExtractor.extract(
        'What are the follow-up and read-only policies for kinesiology?',
      ),
    ).toEqual([]);
  });
});
