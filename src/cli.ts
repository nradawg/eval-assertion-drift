#!/usr/bin/env node
/**
 * Command line gate.
 *
 * The exit code is the product. A drift report that has to be read by a
 * person to stop a release does not stop releases, so the three outcomes
 * a pipeline has to tell apart get three different codes:
 *
 *   0  one comparable pass rate exists (and cleared --min-delta, if given)
 *   1  the comparison was refused, or the comparable delta regressed
 *   2  the input could not be analyzed at all
 *
 * 2 is kept apart from 1 on purpose. A gate that reports a typo in the
 * spec with the same code as a refused comparison teaches people to
 * rerun it until it goes away.
 */

import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { analyzeDrift, pairRuns } from './index.js';
import type { RunRecord } from './index.js';
import { compileSuite } from './spec.js';
import { AssertionDriftError } from './types.js';
import type { DriftReport, EvalCase, RateBreakdown, SideBySide } from './types.js';

export const EXIT_COMPARABLE = 0;
export const EXIT_REFUSED = 1;
export const EXIT_BAD_INPUT = 2;

export interface CliIo {
  /** Reads a file as UTF-8 text. '-' means standard input. */
  readonly read: (path: string) => string;
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
}

const USAGE = `Usage: eval-assertion-drift <spec.json | -> [options]

  <spec.json>           { "suite": [...], "cases": [...], "probes": [...] }
                        Pass - to read the spec from standard input.

Options:
  --baseline <file>     Baseline run log: a JSON array or JSONL of { caseId, output }.
  --candidate <file>    Candidate run log, same format. Used instead of "cases".
  --min-delta <number>  Also exit 1 when the comparable delta is below this,
                        for example --min-delta -0.02.
  --json                Print the full report as JSON instead of the summary.
  -h, --help            Show this help.

Exit codes: 0 comparable, 1 refused or regressed, 2 input could not be analyzed.`;

/** Runs the CLI against injected io and returns the process exit code. */
export function runCli(argv: readonly string[], io: CliIo): number {
  let specPath: string | undefined;
  let baselinePath: string | undefined;
  let candidatePath: string | undefined;
  let minDelta: number | undefined;
  let json = false;

  try {
    for (let i = 0; i < argv.length; i += 1) {
      const arg = argv[i] as string;
      if (arg === '-h' || arg === '--help') {
        io.out(USAGE);
        return EXIT_COMPARABLE;
      }
      if (arg === '--json') {
        json = true;
      } else if (arg === '--baseline' || arg === '--candidate' || arg === '--min-delta') {
        const value = argv[i + 1];
        if (value === undefined) throw new UsageError(`${arg} needs a value.`);
        i += 1;
        if (arg === '--baseline') baselinePath = value;
        else if (arg === '--candidate') candidatePath = value;
        else {
          minDelta = Number(value);
          if (value.trim() === '' || !Number.isFinite(minDelta)) {
            throw new UsageError(`--min-delta needs a number, got ${JSON.stringify(value)}.`);
          }
        }
      } else if (arg.startsWith('-') && arg !== '-') {
        throw new UsageError(`Unknown option ${arg}.`);
      } else if (specPath === undefined) {
        specPath = arg;
      } else {
        throw new UsageError(`Only one spec file can be given, got ${specPath} and ${arg}.`);
      }
    }
    if (specPath === undefined) throw new UsageError('No spec file given.');
    if ((baselinePath === undefined) !== (candidatePath === undefined)) {
      throw new UsageError('--baseline and --candidate must be given together.');
    }

    const spec = parseJson(io.read(specPath), specPath);
    if (typeof spec !== 'object' || spec === null || Array.isArray(spec)) {
      throw new UsageError(`${specPath} must hold a JSON object with "suite" and "cases".`);
    }
    const doc = spec as Record<string, unknown>;

    let cases: readonly EvalCase[];
    if (baselinePath !== undefined && candidatePath !== undefined) {
      if (doc.cases !== undefined) {
        throw new UsageError(
          `${specPath} already has "cases", and --baseline/--candidate would supply a second set. Give one or the other.`,
        );
      }
      cases = pairRuns(
        parseRun(io.read(baselinePath), baselinePath),
        parseRun(io.read(candidatePath), candidatePath),
      );
    } else {
      cases = doc.cases as readonly EvalCase[];
    }

    const report = analyzeDrift({
      suite: compileSuite(doc.suite as Parameters<typeof compileSuite>[0]),
      cases,
      probes: (doc.probes ?? []) as NonNullable<Parameters<typeof analyzeDrift>[0]['probes']>,
    });

    const regressed =
      report.verdict.comparable && minDelta !== undefined && report.verdict.delta < minDelta;
    const exitCode = report.verdict.comparable && !regressed ? EXIT_COMPARABLE : EXIT_REFUSED;

    if (json) {
      io.out(JSON.stringify({ exitCode, ...report }, null, 2));
    } else {
      io.out(formatReport(report, minDelta));
    }
    return exitCode;
  } catch (cause) {
    if (cause instanceof UsageError) {
      io.err(`eval-assertion-drift: ${cause.message}\n\n${USAGE}`);
      return EXIT_BAD_INPUT;
    }
    if (cause instanceof AssertionDriftError) {
      io.err(`eval-assertion-drift: [${cause.code}] ${cause.message}`);
      return EXIT_BAD_INPUT;
    }
    io.err(`eval-assertion-drift: ${cause instanceof Error ? cause.message : String(cause)}`);
    return EXIT_BAD_INPUT;
  }
}

/** The human summary. Everything in it is also in the JSON report. */
export function formatReport(report: DriftReport, minDelta?: number): string {
  const lines: string[] = [];
  const { verdict, counts } = report;

  if (verdict.comparable) {
    const regressed = minDelta !== undefined && verdict.delta < minDelta;
    lines.push(
      `${regressed ? 'REGRESSED' : 'COMPARABLE'}  delta ${signed(verdict.delta)} over ${verdict.population.baseline.denominator} rows that mean the same thing on both sides${
        regressed ? `, below the --min-delta of ${minDelta}` : ''
      }`,
    );
  } else {
    lines.push(`REFUSED  ${verdict.reason}`);
  }

  lines.push(
    '',
    `assertions: ${counts.stable} stable, ${counts.formatCoupled} format-coupled, ${counts.indeterminate} indeterminate, ${counts.vacuous} vacuous`,
    '',
    row('', 'baseline', 'candidate', 'delta'),
    populationRow('naive', report.naive),
    populationRow('strict', report.strict),
    report.comparable === null
      ? row('comparable', '-', '-', 'absent')
      : populationRow('comparable', report.comparable),
  );

  if (report.naiveArtifact.summary !== null) {
    lines.push('', report.naiveArtifact.summary);
  }

  const flagged = report.assertions.filter((entry) => entry.coupling !== 'stable');
  if (flagged.length > 0) {
    lines.push('');
    for (const entry of flagged) {
      lines.push(`${entry.coupling}  ${entry.assertionId}`);
      for (const evidence of entry.evidence) {
        lines.push(`  ${evidence.kind}: ${evidence.detail}`);
      }
    }
  }

  if (report.probeCoverage.uncovered.length > 0) {
    lines.push('', `transitions with no probe: ${report.probeCoverage.uncovered.join('; ')}`);
  }
  return lines.join('\n');
}

function populationRow(name: string, side: SideBySide): string {
  return row(
    name,
    rate(side.baseline),
    rate(side.candidate),
    side.delta === null ? 'n/a' : signed(side.delta),
  );
}

function row(name: string, baseline: string, candidate: string, delta: string): string {
  return `${name.padEnd(12)}${baseline.padEnd(18)}${candidate.padEnd(18)}${delta}`;
}

function rate(breakdown: RateBreakdown): string {
  const value = breakdown.rate === null ? 'n/a' : breakdown.rate.toFixed(3);
  return `${value} (${breakdown.passed}/${breakdown.denominator})`;
}

function signed(value: number): string {
  return `${value >= 0 ? '+' : ''}${value.toFixed(3)}`;
}

function parseJson(text: string, path: string): unknown {
  try {
    return JSON.parse(text);
  } catch (cause) {
    throw new UsageError(
      `${path} is not valid JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
}

/** Accepts a JSON array, or JSONL with one { caseId, output } record per line. */
function parseRun(text: string, path: string): RunRecord[] {
  const trimmed = text.trim();
  if (trimmed.startsWith('[')) return parseJson(trimmed, path) as RunRecord[];
  return trimmed
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line, index) => parseJson(line, `${path} line ${index + 1}`) as RunRecord);
}

class UsageError extends Error {}

function isMain(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  process.exitCode = runCli(process.argv.slice(2), {
    read: (path) => readFileSync(path === '-' ? 0 : path, 'utf8'),
    out: (text) => process.stdout.write(`${text}\n`),
    err: (text) => process.stderr.write(`${text}\n`),
  });
}
