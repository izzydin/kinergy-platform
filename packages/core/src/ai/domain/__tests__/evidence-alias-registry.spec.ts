import { EvidenceAliasRegistry, RAGEvidenceChunk } from '@kinergy-platform/core';

function makeChunk(chunkId: string, content = 'Contenido autorizado'): RAGEvidenceChunk {
  return RAGEvidenceChunk.create({
    chunkId,
    documentId: `doc-${chunkId}`,
    documentTitle: 'Documento de Prueba',
    documentVersionNumber: 1,
    content,
    tokenCount: 12,
    similarityScore: 0.95,
    retrievalStrategy: 'CONTROLLED_CONTEXT',
    semanticRank: 1,
  });
}

describe('EvidenceAliasRegistry', () => {
  it('assigns unique S1..Sn aliases and resolves valid single, multiple, and duplicate aliases', () => {
    const c1 = makeChunk('a04fe5b8-ebae-5823-b389-cd61c3a777b0');
    const c2 = makeChunk('b15fe5b8-ebae-5823-b389-cd61c3a777b1');
    const registry = EvidenceAliasRegistry.fromChunks([c1, c2]);

    expect(registry.size).toBe(2);
    expect(registry.getAliasForChunkId(c1.chunkId)).toBe('S1');
    expect(registry.getAliasForChunkId(c2.chunkId)).toBe('S2');

    const single = registry.resolveCitations(['S1']);
    expect(single).toEqual({
      resolvedChunkIds: [c1.chunkId],
      resolvedAliases: ['S1'],
      rejectedReferences: [],
    });

    const multiAndDup = registry.resolveCitations(['S2', 'S1', 'S2']);
    expect(multiAndDup).toEqual({
      resolvedChunkIds: [c2.chunkId, c1.chunkId],
      resolvedAliases: ['S2', 'S1'],
      rejectedReferences: [],
    });
  });

  it('rejects unknown aliases, malformed refs, raw UUIDs, and empty arrays cleanly', () => {
    const c1 = makeChunk('a04fe5b8-ebae-5823-b389-cd61c3a777b0');
    const registry = EvidenceAliasRegistry.fromChunks([c1]);

    expect(registry.resolveCitations([])).toEqual({
      resolvedChunkIds: [],
      resolvedAliases: [],
      rejectedReferences: [],
    });

    const rejected = registry.resolveCitations([
      'S2',
      'S99',
      's1',
      'S0',
      'S01',
      ' S1 ',
      '',
      'a04fe5b8-ebae-5823-b389-cd61c3a777b0',
      'a04fe5b8-ebae-5823-b389-cd61c3a77b0',
    ]);
    expect(rejected.resolvedChunkIds).toEqual([]);
    expect(rejected.resolvedAliases).toEqual([]);
    expect(rejected.rejectedReferences).toHaveLength(9);
  });

  it('isolates aliases across separate requests and rewrites XML context attributes', () => {
    const reqAChunk = makeChunk('uuid-tenant-a-1');
    const reqBChunk = makeChunk('uuid-tenant-b-1');

    const regA = EvidenceAliasRegistry.fromChunks([reqAChunk]);
    const regB = EvidenceAliasRegistry.fromChunks([reqBChunk]);

    expect(regA.resolveCitations(['S1']).resolvedChunkIds).toEqual(['uuid-tenant-a-1']);
    expect(regB.resolveCitations(['S1']).resolvedChunkIds).toEqual(['uuid-tenant-b-1']);

    const xml = `<retrieved_evidence>\n  <evidence_chunk id="uuid-tenant-a-1" document_id="doc-1">\nTexto\n  </evidence_chunk>\n</retrieved_evidence>`;
    const rewritten = regA.rewriteContextWithAliases(xml);
    expect(rewritten).toContain('id="S1"');
    expect(rewritten).not.toContain('id="uuid-tenant-a-1"');
  });
});
