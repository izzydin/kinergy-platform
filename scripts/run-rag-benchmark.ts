/* eslint-disable no-console */
import * as fs from 'fs';
import * as path from 'path';
import {
  BenchmarkRunArtifact,
  compareBenchmarkRuns,
  DEFAULT_BENCHMARK_SCENARIOS,
  RagBenchmarkRunner,
} from '../apps/api/src/ai/evaluation/benchmark';

function parseArgs(argv: readonly string[]): Record<string, string | boolean> {
  const args: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === '--list' || token === '--help') {
      args[token.slice(2)] = true;
    } else if (token.startsWith('--') && i + 1 < argv.length) {
      args[token.slice(2)] = argv[++i]!;
    }
  }
  return args;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  if (args.help) {
    console.log(
      'Usage: ts-node -r tsconfig-paths/register scripts/run-rag-benchmark.ts [--list] [--scenario <id>] [--output <path>] [--max-duration-ms <ms>] [--compare-base <a.json> --compare-cand <b.json>]',
    );
    return;
  }

  if (args.list) {
    for (const s of DEFAULT_BENCHMARK_SCENARIOS) {
      console.log(`${s.scenarioId}\t[${s.stage}]\t${s.description}`);
    }
    return;
  }

  if (typeof args['compare-base'] === 'string' && typeof args['compare-cand'] === 'string') {
    const baseRaw = fs.readFileSync(path.resolve(args['compare-base']), 'utf8');
    const candRaw = fs.readFileSync(path.resolve(args['compare-cand']), 'utf8');
    const baseArtifact = JSON.parse(baseRaw) as BenchmarkRunArtifact;
    const candArtifact = JSON.parse(candRaw) as BenchmarkRunArtifact;
    const comparison = compareBenchmarkRuns(baseArtifact, candArtifact);
    console.log(JSON.stringify(comparison, null, 2));
    return;
  }

  const scenarioIds =
    typeof args.scenario === 'string'
      ? args.scenario
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : ['I-CORPUS-CHUNK', 'C-02-MEDIUM', 'C-03-OVERFLOW'];

  const maxDurationMs =
    typeof args['max-duration-ms'] === 'string' ? Number(args['max-duration-ms']) : 120_000;

  const runner = new RagBenchmarkRunner();
  const artifact = await runner.runScenarios(DEFAULT_BENCHMARK_SCENARIOS, {
    scenarioIds,
    maxDurationMs,
  });

  const json = JSON.stringify(artifact, null, 2);
  if (typeof args.output === 'string') {
    const outPath = path.resolve(args.output);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, json, 'utf8');
    console.log(`Benchmark artifact written to ${outPath}`);
  } else {
    console.log(json);
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
