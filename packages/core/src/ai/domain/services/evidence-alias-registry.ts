import { RAGEvidenceChunk } from '../models/rag-evidence-chunk.model';

const STRICT_ALIAS_PATTERN = /^S[1-9]\d*$/;

export interface AliasResolutionResult {
  readonly resolvedChunkIds: readonly string[];
  readonly resolvedAliases: readonly string[];
  readonly rejectedReferences: readonly string[];
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Request-scoped, immutable registry mapping short backend-generated evidence aliases
 * (`S1`, `S2`, ...) to authorized internal `RAGEvidenceChunk` records.
 *
 * Guarantees:
 * - Aliases are generated per-request by the backend and never shared across requests.
 * - Resolution is exact-match only against `/^S[1-9]\d*$/` (no fuzzy, substring, or UUID matching).
 * - Internal chunk UUIDs are never exposed to the LLM in `<evidence_chunk id="...">`.
 */
export class EvidenceAliasRegistry {
  private readonly aliasToChunk: ReadonlyMap<string, RAGEvidenceChunk>;
  private readonly chunkIdToAlias: ReadonlyMap<string, string>;

  private constructor(
    aliasToChunk: ReadonlyMap<string, RAGEvidenceChunk>,
    chunkIdToAlias: ReadonlyMap<string, string>,
  ) {
    this.aliasToChunk = aliasToChunk;
    this.chunkIdToAlias = chunkIdToAlias;
  }

  public static fromChunks(includedChunks: readonly RAGEvidenceChunk[]): EvidenceAliasRegistry {
    const aliasToChunk = new Map<string, RAGEvidenceChunk>();
    const chunkIdToAlias = new Map<string, string>();

    let index = 1;
    for (const chunk of includedChunks) {
      if (chunkIdToAlias.has(chunk.chunkId)) {
        continue;
      }
      const alias = `S${index++}`;
      aliasToChunk.set(alias, chunk);
      chunkIdToAlias.set(chunk.chunkId, alias);
    }

    return new EvidenceAliasRegistry(aliasToChunk, chunkIdToAlias);
  }

  public get size(): number {
    return this.aliasToChunk.size;
  }

  public getAliasForChunkId(chunkId: string): string | undefined {
    return this.chunkIdToAlias.get(chunkId);
  }

  public getChunkForAlias(alias: string): RAGEvidenceChunk | undefined {
    if (!STRICT_ALIAS_PATTERN.test(alias)) {
      return undefined;
    }
    return this.aliasToChunk.get(alias);
  }

  /**
   * Rewrites `<evidence_chunk id="...">` attributes in the constructed XML context
   * from internal chunk IDs to their request-scoped `S1..Sn` aliases.
   */
  public rewriteContextWithAliases(formattedContext: string): string {
    if (!formattedContext || this.chunkIdToAlias.size === 0) {
      return formattedContext;
    }

    let rewritten = formattedContext;
    for (const [chunkId, alias] of this.chunkIdToAlias.entries()) {
      const escapedAttr = `id="${escapeXmlAttr(chunkId)}"`;
      const rawAttr = `id="${chunkId}"`;
      if (rewritten.includes(escapedAttr)) {
        rewritten = rewritten.split(escapedAttr).join(`id="${alias}"`);
      } else if (rewritten.includes(rawAttr)) {
        rewritten = rewritten.split(rawAttr).join(`id="${alias}"`);
      }
    }
    return rewritten;
  }

  /**
   * Strictly resolves model-emitted citation aliases to authorized internal chunk IDs.
   * Rejects unknown aliases, malformed references, and raw internal UUIDs.
   */
  public resolveCitations(candidateReferences: readonly string[]): AliasResolutionResult {
    const resolvedChunkIds: string[] = [];
    const resolvedAliases: string[] = [];
    const rejectedReferences: string[] = [];
    const seenChunkIds = new Set<string>();

    for (const rawRef of candidateReferences) {
      if (typeof rawRef !== 'string' || !STRICT_ALIAS_PATTERN.test(rawRef)) {
        rejectedReferences.push(String(rawRef));
        continue;
      }

      const chunk = this.aliasToChunk.get(rawRef);
      if (!chunk) {
        rejectedReferences.push(rawRef);
        continue;
      }

      if (!seenChunkIds.has(chunk.chunkId)) {
        seenChunkIds.add(chunk.chunkId);
        resolvedChunkIds.push(chunk.chunkId);
        resolvedAliases.push(rawRef);
      }
    }

    return {
      resolvedChunkIds,
      resolvedAliases,
      rejectedReferences,
    };
  }
}
