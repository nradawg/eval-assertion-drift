import type { Grid } from './classify.js';
import type {
  AssertionVerdict,
  DriftReport,
  EvalCase,
  NaiveArtifact,
  ProbeCoverage,
  RateBreakdown,
  RefusalCode,
  ShapeMigration,
  SideBySide,
  Verdict,
} from './types.js';
import { formatIdList } from './types.js';

/**
 * Turning classified assertions into numbers, and refusing to turn them
 * into one number when that number would be a lie.
 *
 * Three populations are computed, and they exist together because the gap
 * between them is the whole finding.
 *
 * NAIVE drops unbound rows from the denominator. This is what almost
 * every harness does, usually by accident: extraction returns null, the
 * runner logs a skip, and the skip never reaches the arithmetic. It is
 * reported here so you can see the number you were about to publish, next
 * to the reason it is wrong.
 *
 * STRICT counts an unbound row as a failure. This is defensible as a
 * release gate, since an answer the harness cannot find is an answer the
 * user cannot use, but it is not a measurement of the model either: it
 * charges the model for a change in your extractor.
 *
 * COMPARABLE is the only honest number, and it exists only when every
 * assertion in it was proven to survive the version bump. Its denominator
 * is identical on both sides by construction, because it is built from
 * the cells that bound on both sides of assertions that were proven
 * format independent.
 */

function breakdown(passed: number, failed: number, unbound: number, includeUnbound: boolean): RateBreakdown {
  const denominator = includeUnbound ? passed + failed + unbound : passed + failed;
  return {
    passed,
    failed,
    unbound,
    denominator,
    rate: denominator === 0 ? null : passed / denominator,
  };
}

function sideBySide(baseline: RateBreakdown, candidate: RateBreakdown): SideBySide {
  const delta =
    baseline.rate === null || candidate.rate === null ? null : candidate.rate - baseline.rate;
  return { baseline, candidate, delta };
}

interface Counts {
  passed: number;
  failed: number;
  unbound: number;
}

function emptyCounts(): Counts {
  return { passed: 0, failed: 0, unbound: 0 };
}

export function buildReport(
  cases: readonly EvalCase[],
  grid: Grid,
  verdicts: readonly AssertionVerdict[],
  migrations: readonly ShapeMigration[],
  probeCoverage: ProbeCoverage,
): DriftReport {
  const wholeBaseline = emptyCounts();
  const wholeCandidate = emptyCounts();
  const comparableBaseline = emptyCounts();
  const comparableCandidate = emptyCounts();
  let comparableCells = 0;

  const stableIds = new Set(
    verdicts.filter((verdict) => verdict.coupling === 'stable').map((v) => v.assertionId),
  );

  for (const verdict of verdicts) {
    const row = grid.cells.get(verdict.assertionId);
    if (row === undefined) continue;
    for (const evalCase of cases) {
      const pair = row.get(evalCase.id);
      if (pair === undefined) continue;
      addOutcome(wholeBaseline, pair.baseline.outcome);
      addOutcome(wholeCandidate, pair.candidate.outcome);
    }
    if (!stableIds.has(verdict.assertionId)) continue;
    for (const caseId of verdict.boundInBoth) {
      const pair = row.get(caseId);
      if (pair === undefined) continue;
      addOutcome(comparableBaseline, pair.baseline.outcome);
      addOutcome(comparableCandidate, pair.candidate.outcome);
      comparableCells += 1;
    }
  }

  const naive = sideBySide(
    breakdown(wholeBaseline.passed, wholeBaseline.failed, wholeBaseline.unbound, false),
    breakdown(wholeCandidate.passed, wholeCandidate.failed, wholeCandidate.unbound, false),
  );
  const strict = sideBySide(
    breakdown(wholeBaseline.passed, wholeBaseline.failed, wholeBaseline.unbound, true),
    breakdown(wholeCandidate.passed, wholeCandidate.failed, wholeCandidate.unbound, true),
  );
  const comparable =
    comparableCells === 0
      ? null
      : sideBySide(
          breakdown(comparableBaseline.passed, comparableBaseline.failed, 0, true),
          breakdown(comparableCandidate.passed, comparableCandidate.failed, 0, true),
        );

  const counts = {
    stable: verdicts.filter((v) => v.coupling === 'stable').length,
    formatCoupled: verdicts.filter((v) => v.coupling === 'format-coupled').length,
    indeterminate: verdicts.filter((v) => v.coupling === 'indeterminate').length,
    vacuous: verdicts.filter((v) => v.coupling === 'vacuous').length,
  };

  return {
    verdict: decideVerdict(verdicts, counts, comparable),
    assertions: verdicts,
    migrations,
    probeCoverage,
    counts,
    naive,
    strict,
    comparable,
    naiveArtifact: describeNaiveArtifact(naive, strict),
  };
}

function addOutcome(counts: Counts, outcome: 'pass' | 'fail' | 'unbound'): void {
  if (outcome === 'pass') counts.passed += 1;
  else if (outcome === 'fail') counts.failed += 1;
  else counts.unbound += 1;
}

/**
 * The refusal.
 *
 * A single comparable number is emitted only when every assertion in the
 * suite was either proven to survive the bump or proven to measure
 * nothing at all. One coupled assertion is enough to withhold it, because
 * a coupled assertion contributes rows on one side that do not exist on
 * the other, and the number produced by mixing those is not a comparison
 * of anything.
 *
 * Indeterminate assertions withhold it too. That is the part people
 * argue with, so to be explicit: 'indeterminate' does not mean the
 * assertion looks a bit odd, it means the output structure changed
 * underneath an assertion and nothing in the suite establishes whether
 * the assertion followed the change or was left reading a stale location.
 * Publishing a number under that condition is the exact failure this
 * module exists to prevent, and doing it with a warning attached is the
 * same failure with a paper trail.
 */
function decideVerdict(
  verdicts: readonly AssertionVerdict[],
  counts: DriftReport['counts'],
  comparable: SideBySide | null,
): Verdict {
  const refusals: RefusalCode[] = [];
  const sentences: string[] = [];

  if (counts.formatCoupled > 0) {
    refusals.push('format-coupled-assertions');
    const ids = verdicts.filter((v) => v.coupling === 'format-coupled').map((v) => v.assertionId);
    sentences.push(
      `${counts.formatCoupled} assertion(s) are coupled to the output format rather than to model behavior (${formatIdList(ids)}), so their two sides were measured over different populations and no combined pass rate spans both versions.`,
    );
  }
  if (counts.indeterminate > 0) {
    refusals.push('indeterminate-assertions');
    const ids = verdicts.filter((v) => v.coupling === 'indeterminate').map((v) => v.assertionId);
    sentences.push(
      `${counts.indeterminate} assertion(s) sit over a structural change with no probe covering it (${formatIdList(ids)}), so nothing establishes whether their extractors still read the answer. Add a format probe rendering one known answer in both structures, or drop those assertions from the comparison.`,
    );
  }
  if (comparable === null || comparable.baseline.rate === null || comparable.candidate.rate === null) {
    refusals.push('no-comparable-population');
    sentences.push(
      'No cell survived into the comparable population, so there is nothing to average. Either every assertion is coupled or vacuous, or the assertions that were proven stable never bound on both sides of any case.',
    );
  }

  if (refusals.length === 0 && comparable !== null && comparable.delta !== null) {
    return { comparable: true, population: comparable, delta: comparable.delta };
  }
  return {
    comparable: false,
    reason: sentences.join(' '),
    refusals,
  };
}

function describeNaiveArtifact(naive: SideBySide, strict: SideBySide): NaiveArtifact {
  const denominatorDrift = naive.candidate.denominator - naive.baseline.denominator;
  const misleading =
    naive.delta !== null && strict.delta !== null && naive.delta > 0 && strict.delta < 0;

  let summary: string | null = null;
  if (misleading) {
    summary = `Dropping unbound rows from the denominator turns a real regression into a reported improvement: the naive pass rate moves by ${formatDelta(naive.delta)} while counting unbound rows as failures moves it by ${formatDelta(strict.delta)}. The rise comes from ${Math.abs(denominatorDrift)} row(s) leaving the denominator, not from the model answering better.`;
  } else if (denominatorDrift !== 0) {
    summary = `The two naive pass rates were computed over denominators that differ by ${Math.abs(denominatorDrift)} row(s), because a different number of rows failed to bind on each side. Two rates over two populations are not a comparison, whichever direction they moved.`;
  }

  return {
    denominatorDrift,
    rowsDroppedFromBaseline: naive.baseline.unbound,
    rowsDroppedFromCandidate: naive.candidate.unbound,
    misleading,
    summary,
  };
}

function formatDelta(delta: number | null): string {
  if (delta === null) return 'an undefined amount';
  const sign = delta >= 0 ? '+' : '';
  return `${sign}${delta.toFixed(4)}`;
}
