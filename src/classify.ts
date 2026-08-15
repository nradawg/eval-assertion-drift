import { describeOutput, runCell } from './extract.js';
import type {
  Assertion,
  AssertionVerdict,
  CellResult,
  Coupling,
  EvalCase,
  Evidence,
  FormatProbe,
  ProbeCoverage,
  ShapeMigration,
  Tally,
} from './types.js';
import { formatIdList } from './types.js';

/**
 * Separating format coupled assertions from behavior coupled ones.
 *
 * There are exactly two kinds of evidence available, and neither one is
 * "the assertion ran without erroring".
 *
 * DIRECT EVIDENCE, from the real cases: the set of cases where an
 * assertion binds. If that set changed between the two versions, the
 * assertion's reach over the suite moved, and whatever number it produces
 * on one side is computed over a different population than the number it
 * produces on the other. This catches the loud failure, where a text
 * answer line became JSON and the extractor now finds nothing.
 *
 * CONTROL EVIDENCE, from format probes: the same answer rendered in both
 * formats. This catches the quiet failure, where the extractor still
 * binds but binds to a different part of the output, so the assertion
 * keeps producing a verdict and the verdict is about the wrong thing.
 * No amount of staring at the real cases can catch that one, because on
 * the real cases a changed verdict is exactly what a real behavior change
 * also looks like.
 *
 * When neither kind of evidence is available and the output structure did
 * change, the answer is 'indeterminate'. Not 'probably fine'.
 */

export interface CellPair {
  readonly baseline: CellResult;
  readonly candidate: CellResult;
}

export interface Grid {
  readonly caseIds: readonly string[];
  /** Keyed by assertion id, then by case id. Dense over both. */
  readonly cells: ReadonlyMap<string, ReadonlyMap<string, CellPair>>;
}

export function executeGrid(
  suite: readonly Assertion[],
  cases: readonly EvalCase[],
): Grid {
  const cells = new Map<string, ReadonlyMap<string, CellPair>>();
  for (const assertion of suite) {
    const row = new Map<string, CellPair>();
    for (const evalCase of cases) {
      row.set(evalCase.id, {
        baseline: runCell(assertion, evalCase.baseline),
        candidate: runCell(assertion, evalCase.candidate),
      });
    }
    cells.set(assertion.id, row);
  }
  return { caseIds: cases.map((c) => c.id), cells };
}

function transitionKey(from: string, to: string): string {
  return `${from} => ${to}`;
}

/**
 * Finds every structural transition the version bump introduced.
 *
 * Keyed on the fine grained fingerprint rather than the coarse shape,
 * because a JSON object that swapped `answer` for `final_answer` is the
 * same shape and breaks every extractor written against it just as
 * thoroughly as a move from plain text would.
 */
export function detectMigrations(cases: readonly EvalCase[]): {
  migrations: ShapeMigration[];
  byCase: Map<string, string | null>;
} {
  const grouped = new Map<string, { from: string; to: string; caseIds: string[] }>();
  const byCase = new Map<string, string | null>();
  for (const evalCase of cases) {
    const from = describeOutput(evalCase.baseline).fingerprint;
    const to = describeOutput(evalCase.candidate).fingerprint;
    if (from === to) {
      byCase.set(evalCase.id, null);
      continue;
    }
    const key = transitionKey(from, to);
    byCase.set(evalCase.id, key);
    const existing = grouped.get(key);
    if (existing === undefined) {
      grouped.set(key, { from, to, caseIds: [evalCase.id] });
    } else {
      existing.caseIds.push(evalCase.id);
    }
  }
  return {
    migrations: [...grouped.values()].map((entry) => ({
      from: entry.from,
      to: entry.to,
      caseIds: entry.caseIds,
    })),
    byCase,
  };
}

export function probeTransition(probe: FormatProbe): string {
  return transitionKey(
    describeOutput(probe.baselineRendering).fingerprint,
    describeOutput(probe.candidateRendering).fingerprint,
  );
}

type ProbeRelation =
  | { readonly kind: 'agree' }
  | { readonly kind: 'disagree'; readonly because: 'outcome' | 'value' }
  | { readonly kind: 'inert' };

/**
 * Compares one assertion's behavior across the two renderings of a probe.
 *
 * The inert case matters more than it looks. An assertion that binds on
 * neither rendering produces identical results on both, and a naive
 * comparison would score that as agreement and call the assertion proven
 * format independent. It has proven nothing except that it is blind to
 * this content, so it is recorded as no evidence at all.
 *
 * The value case matters too. Two renderings of one answer that yield
 * different extracted text mean the extractor is reading the format. The
 * check happening to return the same verdict for both today is luck, and
 * luck is not a property you can carry into a release note.
 */
function relateProbe(baseline: CellResult, candidate: CellResult): ProbeRelation {
  if (baseline.outcome === 'unbound' && candidate.outcome === 'unbound') {
    return { kind: 'inert' };
  }
  if (baseline.outcome !== candidate.outcome) {
    return { kind: 'disagree', because: 'outcome' };
  }
  if (baseline.value !== candidate.value) {
    return { kind: 'disagree', because: 'value' };
  }
  return { kind: 'agree' };
}

function tally(results: readonly CellResult[]): Tally {
  let pass = 0;
  let fail = 0;
  let unbound = 0;
  for (const result of results) {
    if (result.outcome === 'pass') pass += 1;
    else if (result.outcome === 'fail') fail += 1;
    else unbound += 1;
  }
  return { pass, fail, unbound };
}

export interface ClassificationResult {
  readonly verdicts: AssertionVerdict[];
  readonly migrations: readonly ShapeMigration[];
  readonly probeCoverage: ProbeCoverage;
}

export function classifySuite(
  suite: readonly Assertion[],
  cases: readonly EvalCase[],
  probes: readonly FormatProbe[],
  grid: Grid,
): ClassificationResult {
  const { migrations, byCase } = detectMigrations(cases);
  const migrationKeys = new Set(migrations.map((m) => transitionKey(m.from, m.to)));

  const probeKeys = new Map<string, string>();
  for (const probe of probes) probeKeys.set(probe.id, probeTransition(probe));

  const coveredTransitions = new Set<string>();
  const offTargetProbeIds: string[] = [];
  for (const probe of probes) {
    const key = probeKeys.get(probe.id) ?? '';
    if (migrationKeys.has(key)) coveredTransitions.add(key);
    else offTargetProbeIds.push(probe.id);
  }

  const probeCoverage: ProbeCoverage = {
    covered: [...coveredTransitions],
    uncovered: [...migrationKeys].filter((key) => !coveredTransitions.has(key)),
    offTargetProbeIds,
  };

  const verdicts = suite.map((assertion) =>
    classifyAssertion(assertion, cases, probes, probeKeys, byCase, grid),
  );

  return { verdicts, migrations, probeCoverage };
}

function classifyAssertion(
  assertion: Assertion,
  cases: readonly EvalCase[],
  probes: readonly FormatProbe[],
  probeKeys: ReadonlyMap<string, string>,
  migrationByCase: ReadonlyMap<string, string | null>,
  grid: Grid,
): AssertionVerdict {
  const row = grid.cells.get(assertion.id);
  const baselineResults: CellResult[] = [];
  const candidateResults: CellResult[] = [];
  const boundOnlyInBaseline: string[] = [];
  const boundOnlyInCandidate: string[] = [];
  const boundInBoth: string[] = [];
  /** Transitions this assertion is actually exposed to. */
  const relevantMigrations = new Set<string>();

  for (const evalCase of cases) {
    const pair = row?.get(evalCase.id);
    if (pair === undefined) continue;
    baselineResults.push(pair.baseline);
    candidateResults.push(pair.candidate);
    const baselineBound = pair.baseline.outcome !== 'unbound';
    const candidateBound = pair.candidate.outcome !== 'unbound';
    if (baselineBound && candidateBound) boundInBoth.push(evalCase.id);
    else if (baselineBound) boundOnlyInBaseline.push(evalCase.id);
    else if (candidateBound) boundOnlyInCandidate.push(evalCase.id);

    // A migration in a case this assertion never touches cannot have
    // moved this assertion. Demanding probe coverage for it would refuse
    // comparisons that are genuinely fine, and a tool that refuses
    // everything teaches people to ignore it.
    const migration = migrationByCase.get(evalCase.id) ?? null;
    if (migration !== null && (baselineBound || candidateBound)) {
      relevantMigrations.add(migration);
    }
  }

  const evidence: Evidence[] = [];
  const baseline = tally(baselineResults);
  const candidate = tally(candidateResults);

  const finish = (coupling: Coupling): AssertionVerdict => ({
    assertionId: assertion.id,
    coupling,
    evidence,
    boundOnlyInBaseline,
    boundOnlyInCandidate,
    boundInBoth,
    baseline,
    candidate,
  });

  if (boundInBoth.length === 0 && boundOnlyInBaseline.length === 0 && boundOnlyInCandidate.length === 0) {
    evidence.push({
      kind: 'never-bound',
      detail: `Assertion ${JSON.stringify(assertion.id)} did not bind on a single case in either version, so it measured nothing before the bump and measures nothing after it. It is excluded from every comparison here; delete it or fix its extractor.`,
    });
    return finish('vacuous');
  }

  if (boundOnlyInBaseline.length > 0 || boundOnlyInCandidate.length > 0) {
    const parts: string[] = [];
    if (boundOnlyInBaseline.length > 0) {
      parts.push(
        `it bound on ${boundOnlyInBaseline.length} case(s) in the baseline that it no longer binds on (${formatIdList(boundOnlyInBaseline)})`,
      );
    }
    if (boundOnlyInCandidate.length > 0) {
      parts.push(
        `it binds on ${boundOnlyInCandidate.length} case(s) in the candidate that it did not bind on before (${formatIdList(boundOnlyInCandidate)})`,
      );
    }
    evidence.push({
      kind: 'binding-drift',
      detail: `Assertion ${JSON.stringify(assertion.id)} reaches a different set of cases in each version: ${parts.join(', and ')}. Its two pass rates are computed over different populations, so the difference between them is not a measurement of the model.`,
      caseIds: [...boundOnlyInBaseline, ...boundOnlyInCandidate],
    });
  }

  const agreeingTransitions = new Set<string>();
  const disagreeingOutcome: string[] = [];
  const disagreeingValue: string[] = [];
  const inert: string[] = [];

  for (const probe of probes) {
    const relation = relateProbe(
      runCell(assertion, probe.baselineRendering),
      runCell(assertion, probe.candidateRendering),
    );
    if (relation.kind === 'inert') {
      inert.push(probe.id);
      continue;
    }
    if (relation.kind === 'disagree') {
      if (relation.because === 'outcome') disagreeingOutcome.push(probe.id);
      else disagreeingValue.push(probe.id);
      continue;
    }
    const key = probeKeys.get(probe.id);
    if (key !== undefined) agreeingTransitions.add(key);
  }

  if (disagreeingOutcome.length > 0) {
    evidence.push({
      kind: 'probe-disagreement',
      detail: `Assertion ${JSON.stringify(assertion.id)} produced a different outcome on the two renderings of ${formatIdList(disagreeingOutcome)}, and both renderings of a probe carry the same answer by construction. The only thing that changed was the format, so this assertion is measuring the format.`,
      probeIds: disagreeingOutcome,
    });
  }
  if (disagreeingValue.length > 0) {
    evidence.push({
      kind: 'probe-value-drift',
      detail: `Assertion ${JSON.stringify(assertion.id)} reached the same verdict on both renderings of ${formatIdList(disagreeingValue)} but extracted different text from each. The verdict agreeing today is a coincidence of what check happens to tolerate, not evidence that the extractor survived the format change. Either widen normalize to declare that difference meaningless, or rewrite the extractor.`,
      probeIds: disagreeingValue,
    });
  }
  if (inert.length > 0) {
    evidence.push({
      kind: 'probe-inert',
      detail: `Assertion ${JSON.stringify(assertion.id)} bound on neither rendering of ${formatIdList(inert)}, so those probes tell us only that it is blind to that content. They are counted as no evidence rather than as agreement.`,
      probeIds: inert,
    });
  }

  const coupled =
    boundOnlyInBaseline.length > 0 ||
    boundOnlyInCandidate.length > 0 ||
    disagreeingOutcome.length > 0 ||
    disagreeingValue.length > 0;
  if (coupled) return finish('format-coupled');

  if (relevantMigrations.size === 0) {
    evidence.push({
      kind: 'no-format-change',
      detail: `Every case that assertion ${JSON.stringify(assertion.id)} binds on has the same output structure in both versions, so there is no format change for its extractor to have tripped over and its two sides are comparable.`,
    });
    return finish('stable');
  }

  const uncovered = [...relevantMigrations].filter((key) => !agreeingTransitions.has(key));
  if (uncovered.length === 0) {
    evidence.push({
      kind: 'probe-agreement',
      detail: `Assertion ${JSON.stringify(assertion.id)} behaved identically across a probe for every structural transition it is exposed to (${formatIdList([...relevantMigrations])}), which is direct evidence that its extractor reads the answer rather than the layout.`,
    });
    return finish('stable');
  }

  evidence.push({
    kind: 'probe-coverage-gap',
    detail: `Assertion ${JSON.stringify(assertion.id)} still binds on the same cases, but the output structure changed underneath it (${formatIdList(uncovered)}) and no probe covering that transition proves the extractor survived it. Binding without erroring is not evidence: an extractor can keep matching and start matching the wrong span. Add a format probe rendering one known answer in both structures.`,
  });
  return finish('indeterminate');
}
