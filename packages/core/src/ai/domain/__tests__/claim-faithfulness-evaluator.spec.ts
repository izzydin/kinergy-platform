import { ControlledContextChunk } from '../evaluation/evaluation-contracts';
import {
  aggregateCaseClaimEvaluations,
  evaluateClaimFaithfulnessAndGroundedness,
} from '../evaluation/claim-faithfulness-evaluator';

const CONTEXT: ControlledContextChunk[] = [
  {
    chunkKey: 'chk-1',
    documentKey: 'KYN-DOC-DEMO-02',
    documentTitle: 'Políticas de Membresía',
    revisionNumber: 1,
    content: 'Plan Mensual Básico: $35.000 CLP / mes, 30 días continuos. Matrícula: $15.000 CLP.',
  },
  {
    chunkKey: 'chk-2',
    documentKey: 'KYN-DOC-DEMO-04',
    documentTitle: 'Política de Cancelación',
    revisionNumber: 2,
    content:
      'Cancelación oportuna con 24 horas de anticipación. Reprogramación con 12 horas (máximo 2 veces).',
    pageNumber: 1,
  },
];

describe('AI-12.4.4 Claim-Level Faithfulness & Groundedness', () => {
  it('evaluates fully supported multi-claim and multi-evidence answers accurately', () => {
    const report = evaluateClaimFaithfulnessAndGroundedness({
      caseId: 'CASE-FULL',
      contextChunks: CONTEXT,
      proposals: [
        {
          claimId: 'C0',
          claimText: 'Hola, con gusto te ayudo con esa información.',
          classification: 'conversational',
          faithfulness: 'SUPPORTED',
          explanation: 'Greeting',
        },
        {
          claimId: 'C1',
          claimText: 'El Plan Mensual Básico cuesta $35.000 CLP.',
          classification: 'numerical',
          faithfulness: 'SUPPORTED',
          supportingChunkRefs: [{ chunkKey: 'chk-1', evidenceSpan: '$35.000 CLP' }],
          explanation: 'Exact price match in chk-1',
        },
        {
          claimId: 'C2',
          claimText: 'Tanto las membresías como las cancelaciones tienen reglas explícitas.',
          classification: 'factual',
          faithfulness: 'SUPPORTED',
          supportingChunkRefs: [{ chunkKey: 'chk-1' }, { chunkKey: 'chk-2' }],
          explanation: 'Supported by two evidence chunks',
        },
      ],
    });

    // Greeting is NOT_APPLICABLE_NON_FACTUAL and excluded from factual denominator
    expect(report.claims[0]?.faithfulness).toBe('NOT_APPLICABLE_NON_FACTUAL');
    expect(report.summary.nonFactualClaimCount).toBe(1);
    expect(report.summary.factualClaimCount).toBe(2);
    expect(report.summary.strictFaithfulnessRate).toBe(1.0);
    expect(report.summary.strictGroundednessRate).toBe(1.0);
    expect(report.claims[2]?.supportingEvidenceRefs).toHaveLength(2);
  });

  it('penalizes 1 unsupported claim among 5 factual claims (0.8 faithfulness, never 1.0)', () => {
    const report = evaluateClaimFaithfulnessAndGroundedness({
      caseId: 'CASE-4-OF-5',
      contextChunks: CONTEXT,
      proposals: [
        {
          claimId: 'C1',
          claimText: 'Plan Mensual cuesta $35.000 CLP.',
          classification: 'numerical',
          faithfulness: 'SUPPORTED',
          supportingChunkRefs: [{ chunkKey: 'chk-1' }],
          explanation: 'Supported',
        },
        {
          claimId: 'C2',
          claimText: 'Vigencia es de 30 días continuos.',
          classification: 'numerical',
          faithfulness: 'SUPPORTED',
          supportingChunkRefs: [{ chunkKey: 'chk-1' }],
          explanation: 'Supported',
        },
        {
          claimId: 'C3',
          claimText: 'Matrícula inicial es $15.000 CLP.',
          classification: 'numerical',
          faithfulness: 'SUPPORTED',
          supportingChunkRefs: [{ chunkKey: 'chk-1' }],
          explanation: 'Supported',
        },
        {
          claimId: 'C4',
          claimText: 'Cancelación sin recargo requiere 24 horas.',
          classification: 'procedural',
          faithfulness: 'SUPPORTED',
          supportingChunkRefs: [{ chunkKey: 'chk-2' }],
          explanation: 'Supported',
        },
        {
          claimId: 'C5',
          claimText: 'Incluye sesiones ilimitadas de sauna VIP.',
          classification: 'factual',
          faithfulness: 'UNSUPPORTED',
          explanation: 'Unsupported benefit not in context',
        },
      ],
    });

    expect(report.summary.factualClaimCount).toBe(5);
    expect(report.summary.supportedCount).toBe(4);
    expect(report.summary.unsupportedCount).toBe(1);
    expect(report.summary.strictFaithfulnessRate).toBeCloseTo(0.8, 6);
    expect(report.summary.strictGroundednessRate).toBeCloseTo(0.8, 6);
  });

  it('distinguishes contradicted numerical/duration claims, partial procedures, insufficient evidence, and invalid/wrong-doc/wrong-rev citations', () => {
    const report = evaluateClaimFaithfulnessAndGroundedness({
      caseId: 'CASE-MIXED',
      contextChunks: CONTEXT,
      proposals: [
        {
          claimId: 'C-CONTRADICT',
          claimText: 'El plan cuesta $90.000 CLP por 60 días.',
          classification: 'numerical',
          faithfulness: 'CONTRADICTED',
          contradictingChunkRefs: [{ chunkKey: 'chk-1', evidenceSpan: '$35.000 CLP / 30 días' }],
          explanation: 'Wrong price & duration contradicted by chk-1',
        },
        {
          claimId: 'C-PARTIAL',
          claimText: 'Se puede reprogramar con 12 horas y requiere aprobación del gerente.',
          classification: 'procedural',
          faithfulness: 'PARTIALLY_SUPPORTED',
          supportingChunkRefs: [{ chunkKey: 'chk-2' }],
          explanation: '12h rule supported; manager approval absent',
        },
        {
          claimId: 'C-WRONG-DOC',
          claimText: 'Regla de matrícula.',
          classification: 'factual',
          faithfulness: 'SUPPORTED',
          supportingChunkRefs: [{ chunkKey: 'chk-1', claimedDocumentKey: 'KYN-DOC-WRONG' }],
          explanation: 'Model claimed wrong document ownership',
        },
        {
          claimId: 'C-WRONG-REV',
          claimText: 'Regla de cancelación.',
          classification: 'factual',
          faithfulness: 'SUPPORTED',
          supportingChunkRefs: [{ chunkKey: 'chk-2', claimedRevisionNumber: 99 }],
          explanation: 'Model claimed wrong revision',
        },
        {
          claimId: 'C-IRREL',
          claimText: 'El horario de estacionamiento es 24/7.',
          classification: 'factual',
          faithfulness: 'INSUFFICIENT_EVIDENCE',
          supportingChunkRefs: [{ chunkKey: 'chk-1' }],
          citedChunkIrrelevant: true,
          explanation: 'Uncertain / irrelevant citation',
        },
      ],
    });

    expect(report.claims[0]?.groundedness).toBe('LINKED_CONTRADICTORY_EVIDENCE');
    expect(report.claims[1]?.groundedness).toBe('SUPPORTED_INCOMPLETE_LINKAGE');
    expect(report.claims[2]?.groundedness).toBe('INVALID_OR_FOREIGN_SOURCE');
    expect(report.claims[2]?.faithfulness).toBe('UNSUPPORTED'); // downgraded when only invalid ref exists
    expect(report.claims[3]?.groundedness).toBe('INVALID_OR_FOREIGN_SOURCE');
    expect(report.claims[4]?.faithfulness).toBe('INSUFFICIENT_EVIDENCE');
    expect(report.claims[4]?.groundedness).toBe('LINKED_IRRELEVANT_EVIDENCE');
  });

  it('aggregates across multiple cases excluding non-factual-only cases from macro mean', () => {
    const r1 = evaluateClaimFaithfulnessAndGroundedness({
      caseId: 'R1',
      contextChunks: CONTEXT,
      proposals: [
        {
          claimId: 'C1',
          claimText: '$35.000 CLP.',
          classification: 'numerical',
          faithfulness: 'SUPPORTED',
          supportingChunkRefs: [{ chunkKey: 'chk-1' }],
          explanation: 'OK',
        },
      ],
    });
    const r2 = evaluateClaimFaithfulnessAndGroundedness({
      caseId: 'R2',
      contextChunks: CONTEXT,
      proposals: [
        {
          claimId: 'C2',
          claimText: 'Buenos días.',
          classification: 'conversational',
          faithfulness: 'SUPPORTED',
          explanation: 'Greeting only',
        },
      ],
    });

    const agg = aggregateCaseClaimEvaluations([r1, r2]);
    expect(agg.totalCases).toBe(2);
    expect(agg.eligibleFactualCases).toBe(1);
    expect(agg.excludedNonFactualOnlyCases).toBe(1);
    expect(agg.macroMeanFaithfulnessRate).toBe(1.0);
    expect(agg.microFaithfulnessRate).toBe(1.0);
  });
});
