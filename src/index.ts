/**
 * eval-assertion-drift: decide which existing eval assertions still
 * measure the same thing after a version bump.
 *
 * THE OBVIOUS HARNESS IS WRONG, AND IT FAILS QUIETLY
 *
 * You bump the model, rerun the suite, and compare pass rates. That
 * comparison is exactly the one the version bump invalidated.
 *
 * Concretely. The v1 assertions pull the answer out with a regex over a
 * plain text answer line. v2 emits JSON. The regex now matches nothing,
 * so extraction returns null. The runner does the reasonable looking
 * thing and records those rows as skipped rather than failed, which takes
 * them out of the denominator. The pass rate climbs from 0.82 to 0.91
 * while real accuracy fell. Every assertion executed. Nothing errored.
 * The release note claims nine points of improvement, and every artifact
 * in the pipeline agrees with it.
 *
 * No amount of care inside that comparison fixes it, because the numbers
 * on the two sides are computed over different populations of rows. They
 * were never comparable, and averaging them harder does not make them so.
 *
 * WHAT THIS DOES INSTEAD
 *
 * It splits an assertion into the two jobs it was always doing: BINDING,
 * which finds the judged value inside raw output and is coupled to the
 * format, and JUDGING, which is coupled to the model's behavior. Running
 * an assertion produces a three way outcome, pass, fail, or unbound, and
 * unbound never silently leaves the accounting.
 *
 * Each assertion is then classified using the only two kinds of evidence
 * that exist:
 *
 *   BINDING DRIFT over the real cases. If an assertion reaches a
 *   different set of cases in each version, its two rates are over
 *   different populations. That catches the loud break.
 *
 *   FORMAT PROBES, a control group. One known answer, rendered in both
 *   versions' formats. Since the meaning is held fixed by construction,
 *   any difference in what the assertion does across the pair was caused
 *   by the format. That catches the quiet break, where the extractor
 *   still binds but has latched onto the wrong span, which is invisible
 *   in the real cases because there a changed verdict is also exactly
 *   what a genuine behavior change looks like.
 *
 * And then the part that makes it useful: once the coupled set has
 * changed, this refuses to emit a single comparable number. Not a number
 * with a warning next to it. `verdict.comparable` is false and there is
 * no delta on it to read by mistake. `requireComparable` throws.
 */

import { classifySuite, executeGrid } from './classify.js';
import { buildReport } from './report.js';
import { AssertionDriftError, formatIdList } from './types.js';
import type {
  Assertion,
  DriftReport,
  EvalCase,
  FormatProbe,
  SideBySide,
} from './types.js';

export {
  describeOutput,
  firstMatch,
  jsonField,
  lineValue,
  runCell,
} from './extract.js';
export { detectMigrations, executeGrid, probeTransition } from './classify.js';
export type { CellPair, Grid } from './classify.js';
export * from './types.js';
export { compileAssertion, compileSuite } from './spec.js';
export type {
  AssertionSpec,
  CheckSpec,
  CheckType,
  DriftSpec,
  ExtractSpec,
  NormalizeStep,
} from './spec.js';

export interface DriftInput {
  readonly suite: readonly Assertion[];
  readonly cases: readonly EvalCase[];
  /**
   * Controls proving format independence. Optional, but without them no
   * assertion sitting over a structural change can be proven to have
   * survived it, and the report will refuse to produce a number.
   */
  readonly probes?: readonly FormatProbe[];
}

/**
 * Runs the whole suite against both versions and classifies every
 * assertion as stable, format coupled, indeterminate or vacuous.
 */
export function analyzeDrift(input: DriftInput): DriftReport {
  validateSuite(input.suite);
  validateCases(input.cases);
  const probes = input.probes ?? [];
  validateProbes(probes);

  const grid = executeGrid(input.suite, input.cases);
  const { verdicts, migrations, probeCoverage } = classifySuite(
    input.suite,
    input.cases,
    probes,
    grid,
  );
  return buildReport(input.cases, grid, verdicts, migrations, probeCoverage);
}

/**
 * The enforcement point. Returns the comparable population, or throws
 * with the full reason it does not exist.
 *
 * Use this wherever a number is about to leave the building: a release
 * gate, a dashboard write, a summary line in a pull request. Reading
 * `report.naive` instead is always available and always wrong.
 */
export function requireComparable(report: DriftReport): SideBySide & { delta: number } {
  if (report.verdict.comparable) {
    return { ...report.verdict.population, delta: report.verdict.delta };
  }
  const artifact = report.naiveArtifact.summary;
  throw new AssertionDriftError(
    `This suite has no single pass rate that spans both versions. ${report.verdict.reason}${
      artifact === null ? '' : ` ${artifact}`
    } Read report.assertions for the per assertion verdicts and the evidence behind each one.`,
    'notComparable',
  );
}

export interface RunRecord {
  readonly caseId: string;
  readonly output: string;
}

/**
 * Zips two separate run logs into paired cases.
 *
 * It refuses to intersect. A case that appears in one run and not the
 * other is usually a crash, a timeout, or a filter that behaves
 * differently on the new version, and quietly dropping it removes a row
 * from the denominator in precisely the same way an unbound extraction
 * does. That is the same bug wearing a different hat, so it stops here
 * and names the ids.
 */
export function pairRuns(
  baseline: readonly RunRecord[],
  candidate: readonly RunRecord[],
): EvalCase[] {
  const baselineMap = indexRun(baseline, 'baseline');
  const candidateMap = indexRun(candidate, 'candidate');

  const missingFromCandidate = [...baselineMap.keys()].filter((id) => !candidateMap.has(id));
  const missingFromBaseline = [...candidateMap.keys()].filter((id) => !baselineMap.has(id));

  if (missingFromCandidate.length > 0 || missingFromBaseline.length > 0) {
    const parts: string[] = [];
    if (missingFromCandidate.length > 0) {
      parts.push(
        `${missingFromCandidate.length} case(s) ran on the baseline but are absent from the candidate run (${formatIdList(missingFromCandidate)})`,
      );
    }
    if (missingFromBaseline.length > 0) {
      parts.push(
        `${missingFromBaseline.length} case(s) ran on the candidate but are absent from the baseline run (${formatIdList(missingFromBaseline)})`,
      );
    }
    throw new AssertionDriftError(
      `The two runs do not cover the same cases: ${parts.join(', and ')}. Intersecting them would drop those rows from the denominator and quietly move the pass rate, which is the exact distortion this library exists to catch, so rerun the missing cases or remove them from both runs before pairing.`,
      'badPairing',
    );
  }

  return [...baselineMap.entries()].map(([id, output]) => ({
    id,
    baseline: output,
    candidate: candidateMap.get(id) ?? '',
  }));
}

function indexRun(records: readonly RunRecord[], side: string): Map<string, string> {
  if (!Array.isArray(records)) {
    throw new AssertionDriftError(
      `The ${side} run must be an array of { caseId, output } records, so that each output can be tied to the case it came from.`,
      'badPairing',
    );
  }
  const map = new Map<string, string>();
  records.forEach((record, index) => {
    if (typeof record !== 'object' || record === null) {
      throw new AssertionDriftError(
        `Record ${index} of the ${side} run is not an object, so there is no case id to pair it on.`,
        'badPairing',
      );
    }
    if (typeof record.caseId !== 'string' || record.caseId.length === 0) {
      throw new AssertionDriftError(
        `Record ${index} of the ${side} run has no case id, and a record that cannot be tied to a case cannot be paired with anything on the other side.`,
        'badPairing',
      );
    }
    if (typeof record.output !== 'string') {
      throw new AssertionDriftError(
        `Case ${JSON.stringify(record.caseId)} in the ${side} run has a non string output. Pass the raw text the model produced; if the model returned nothing, pass an empty string so the row stays in the accounting instead of disappearing.`,
        'badPairing',
      );
    }
    if (map.has(record.caseId)) {
      throw new AssertionDriftError(
        `Case ${JSON.stringify(record.caseId)} appears more than once in the ${side} run, and there is no way to know which output is the one to compare. Deduplicate the run log, keeping the attempt you actually intend to score.`,
        'badPairing',
      );
    }
    map.set(record.caseId, record.output);
  });
  return map;
}

function validateSuite(suite: readonly Assertion[]): void {
  if (!Array.isArray(suite)) {
    throw new AssertionDriftError(
      'The suite must be an array of assertions.',
      'badSuite',
    );
  }
  if (suite.length === 0) {
    throw new AssertionDriftError(
      'The suite is empty, so there is nothing to classify and any pass rate derived from it would be an average over no observations. Pass the assertions you actually run against the model.',
      'badSuite',
    );
  }
  const seen = new Set<string>();
  suite.forEach((assertion, index) => {
    if (typeof assertion !== 'object' || assertion === null) {
      throw new AssertionDriftError(
        `Assertion at index ${index} is not an object.`,
        'badSuite',
      );
    }
    if (typeof assertion.id !== 'string' || assertion.id.length === 0) {
      throw new AssertionDriftError(
        `The assertion at index ${index} has no id. Every verdict in the report is reported by id, and an unnamed assertion cannot be found again in your suite once it is flagged as coupled.`,
        'badSuite',
      );
    }
    if (seen.has(assertion.id)) {
      throw new AssertionDriftError(
        `Two assertions share the id ${JSON.stringify(assertion.id)}. Verdicts are keyed by id, so one of them would silently overwrite the other and its coupling would never be reported. Give each assertion a distinct id.`,
        'badSuite',
      );
    }
    seen.add(assertion.id);
    if (typeof assertion.extract !== 'function') {
      throw new AssertionDriftError(
        `Assertion ${JSON.stringify(assertion.id)} has no extract function. Binding is the half of an assertion that a version bump breaks, so it has to be a separate, inspectable step rather than something folded into check.`,
        'badSuite',
      );
    }
    if (typeof assertion.check !== 'function') {
      throw new AssertionDriftError(
        `Assertion ${JSON.stringify(assertion.id)} has no check function, so there is nothing to judge the extracted value with.`,
        'badSuite',
      );
    }
    if (assertion.normalize !== undefined && typeof assertion.normalize !== 'function') {
      throw new AssertionDriftError(
        `Assertion ${JSON.stringify(assertion.id)} has a normalize field that is not a function. Leave it undefined to compare extracted values exactly, or pass a function that maps a value to its meaningful form.`,
        'badSuite',
      );
    }
  });
}

function validateCases(cases: readonly EvalCase[]): void {
  if (!Array.isArray(cases)) {
    throw new AssertionDriftError('The cases must be an array of EvalCase.', 'badCases');
  }
  if (cases.length === 0) {
    throw new AssertionDriftError(
      'There are no cases, so every assertion would classify as vacuous and the report would say the suite measures nothing, which is a statement about the input and not about the model. Pass the rows you ran.',
      'badCases',
    );
  }
  const seen = new Set<string>();
  cases.forEach((evalCase, index) => {
    if (typeof evalCase !== 'object' || evalCase === null) {
      throw new AssertionDriftError(`Case at index ${index} is not an object.`, 'badCases');
    }
    if (typeof evalCase.id !== 'string' || evalCase.id.length === 0) {
      throw new AssertionDriftError(
        `The case at index ${index} has no id. Binding drift is reported as a set of case ids, and an unnamed case cannot be found again in your fixtures.`,
        'badCases',
      );
    }
    if (seen.has(evalCase.id)) {
      throw new AssertionDriftError(
        `Two cases share the id ${JSON.stringify(evalCase.id)}, so binding sets would treat them as one row and a drift affecting only one of them would be invisible. Give each case a distinct id.`,
        'badCases',
      );
    }
    seen.add(evalCase.id);
    for (const side of ['baseline', 'candidate'] as const) {
      if (typeof evalCase[side] !== 'string') {
        throw new AssertionDriftError(
          `Case ${JSON.stringify(evalCase.id)} has a non string ${side} output. Pass the raw text the model produced; if it produced nothing, pass an empty string, which classifies as an empty output rather than vanishing from the run.`,
          'badCases',
        );
      }
    }
  });
}

function validateProbes(probes: readonly FormatProbe[]): void {
  if (!Array.isArray(probes)) {
    throw new AssertionDriftError('The probes must be an array of FormatProbe.', 'badProbes');
  }
  const seen = new Set<string>();
  probes.forEach((probe, index) => {
    if (typeof probe !== 'object' || probe === null) {
      throw new AssertionDriftError(`Probe at index ${index} is not an object.`, 'badProbes');
    }
    if (typeof probe.id !== 'string' || probe.id.length === 0) {
      throw new AssertionDriftError(
        `The probe at index ${index} has no id, and probe evidence is reported by id, so a failing probe could not be traced back to the fixture that produced it.`,
        'badProbes',
      );
    }
    if (seen.has(probe.id)) {
      throw new AssertionDriftError(
        `Two probes share the id ${JSON.stringify(probe.id)}, which makes the evidence in the report ambiguous about which fixture proved what. Give each probe a distinct id.`,
        'badProbes',
      );
    }
    seen.add(probe.id);
    if (
      typeof probe.baselineRendering !== 'string' ||
      typeof probe.candidateRendering !== 'string'
    ) {
      throw new AssertionDriftError(
        `Probe ${JSON.stringify(probe.id)} must carry two strings, one rendering of the same answer per version. Anything else cannot be run through an extractor.`,
        'badProbes',
      );
    }
    if (probe.baselineRendering === probe.candidateRendering) {
      // WHY this is fatal rather than a warning: an identical pair makes
      // every assertion agree on it, so it would silently certify the
      // whole suite as format independent while exercising no format
      // change at all. A probe that cannot fail is worse than no probe.
      throw new AssertionDriftError(
        `Probe ${JSON.stringify(probe.id)} has two byte identical renderings, so every assertion trivially agrees on it and it would certify the entire suite as format independent without testing anything. Render the same answer the way each version actually renders it, or delete the probe.`,
        'badProbes',
      );
    }
  });
}
