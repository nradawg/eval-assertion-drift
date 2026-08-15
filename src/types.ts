/**
 * Shared vocabulary for eval-assertion-drift.
 *
 * The one idea that everything here is built around: an assertion has two
 * separate jobs, and a harness that collapses them into a single boolean
 * cannot detect the failure this module exists to detect.
 *
 *   1. BINDING. Find, inside raw model output, the thing being judged.
 *   2. JUDGING. Decide whether that thing is right.
 *
 * Binding is coupled to the output FORMAT. Judging is coupled to the
 * model's BEHAVIOR. A version bump changes both at once, and only the
 * second one is what anybody wanted to measure. So the result of running
 * an assertion is a three way outcome, never a boolean: it passed, it
 * failed, or it never bound at all.
 */

/**
 * Why an assertion failed to bind. Kept distinct because these carry very
 * different meanings for the reader of a report: 'no-match' usually means
 * the output format moved, while 'ambiguous' means the output contains
 * two different candidate answers and picking one would be a coin flip.
 */
export type UnboundReason =
  /** The extractor looked and found nothing it recognized. */
  | 'no-match'
  /** The extractor found the location but the value there is not text. */
  | 'wrong-type'
  /** The extractor found more than one candidate and they disagree. */
  | 'ambiguous'
  /** There was nothing to look at. */
  | 'empty-output'
  /** The extractor raised. See runCell for why that is not a failure. */
  | 'extractor-threw';

/**
 * The result of pulling a judged value out of one raw output.
 *
 * This is deliberately not `string | null`. A null return forces every
 * caller to invent a meaning for it, and the meaning they invent is
 * almost always "skip this row", which is the bug.
 */
export type Extraction =
  | { readonly bound: true; readonly value: string }
  | { readonly bound: false; readonly reason: UnboundReason };

/** The three way result of running one assertion against one output. */
export type Outcome = 'pass' | 'fail' | 'unbound';

export interface Assertion {
  readonly id: string;
  /**
   * Pulls the judged value out of raw model output.
   *
   * Must be pure and must not depend on call order. If you build this
   * from a regular expression, use `firstMatch`, which refuses a global
   * regex for exactly that reason.
   */
  readonly extract: (output: string) => Extraction;
  /**
   * Judges an extracted value. A throw here is treated as a hard error,
   * not as a failing case. See runCell.
   */
  readonly check: (value: string) => boolean;
  /**
   * Optional declaration of which textual differences carry no meaning,
   * applied to the extracted value before `check` sees it and before two
   * extractions are compared to each other.
   *
   * This exists because the module refuses to guess. Trailing whitespace,
   * casing and surrounding quotes are format artifacts in some suites and
   * load bearing in others, and a library that silently trims is deciding
   * that question on your behalf in the one place where being wrong is
   * invisible.
   */
  readonly normalize?: (value: string) => string;
  readonly description?: string;
}

/**
 * One eval row, carrying the raw output from both versions.
 *
 * Both outputs live on the same object on purpose. Two parallel arrays of
 * results invite an implicit intersection when one side is missing a row,
 * and an intersection silently changes the denominator. Use `pairRuns` to
 * build these from two separate run logs; it refuses to intersect.
 */
export interface EvalCase {
  readonly id: string;
  /** Raw output from the baseline version. */
  readonly baseline: string;
  /** Raw output from the candidate version. */
  readonly candidate: string;
}

/**
 * A control: the same semantic answer rendered twice, once the way the
 * baseline version renders it and once the way the candidate renders it.
 *
 * This is the only artifact in the whole design that can prove an
 * assertion is format independent rather than merely un-crashed. Because
 * the meaning is held fixed by construction, any difference in what an
 * assertion does across the pair is caused by the format and nothing
 * else.
 *
 * The contract is on you: if the two renderings do not mean the same
 * thing, every conclusion drawn from this probe is wrong. Keep them
 * trivial and hand written, one per format transition you are shipping.
 */
export interface FormatProbe {
  readonly id: string;
  readonly baselineRendering: string;
  readonly candidateRendering: string;
}

/**
 * Coarse structural class of one raw output. Reported for humans. The
 * machinery compares the finer `fingerprint` instead, because two JSON
 * objects with completely different keys share this class.
 */
export type OutputShape =
  | 'empty'
  | 'json-object'
  | 'json-array'
  | 'fenced'
  | 'keyed-lines'
  | 'prose';

export interface OutputDescription {
  readonly shape: OutputShape;
  /**
   * Structural identity, fine enough that adding, renaming or removing a
   * top level field changes it. Two outputs with the same fingerprint are
   * shaped the same way as far as any extractor can tell.
   */
  readonly fingerprint: string;
}

/** One assertion run against one output. */
export interface CellResult {
  readonly outcome: Outcome;
  /** The normalized extracted value, or null when nothing bound. */
  readonly value: string | null;
  readonly unboundReason: UnboundReason | null;
}

export interface Tally {
  readonly pass: number;
  readonly fail: number;
  readonly unbound: number;
}

/** How an assertion relates the two versions to each other. */
export type Coupling =
  /** Proven to bind to behavior, not to format. Safe to compare. */
  | 'stable'
  /** Proven to move when the format moves. Not comparable, at all. */
  | 'format-coupled'
  /** Nothing broke, but nothing proved it did not. Not comparable. */
  | 'indeterminate'
  /** Never bound on either side. It measures nothing and never did. */
  | 'vacuous';

export type EvidenceKind =
  | 'never-bound'
  | 'binding-drift'
  | 'probe-disagreement'
  | 'probe-value-drift'
  | 'probe-agreement'
  | 'probe-inert'
  | 'probe-coverage-gap'
  | 'no-format-change';

export interface Evidence {
  readonly kind: EvidenceKind;
  /** A full sentence a human can paste into a release thread. */
  readonly detail: string;
  readonly caseIds?: readonly string[];
  readonly probeIds?: readonly string[];
}

export interface AssertionVerdict {
  readonly assertionId: string;
  readonly coupling: Coupling;
  readonly evidence: readonly Evidence[];
  /** Case ids where the assertion bound on the baseline output only. */
  readonly boundOnlyInBaseline: readonly string[];
  /** Case ids where the assertion bound on the candidate output only. */
  readonly boundOnlyInCandidate: readonly string[];
  /** Case ids where it bound on both, the only cells worth comparing. */
  readonly boundInBoth: readonly string[];
  readonly baseline: Tally;
  readonly candidate: Tally;
}

export interface ShapeMigration {
  readonly from: string;
  readonly to: string;
  readonly caseIds: readonly string[];
}

export interface ProbeCoverage {
  /** Migrations with at least one probe exercising the same transition. */
  readonly covered: readonly string[];
  /** Migrations no probe exercises. Nothing can be proven about these. */
  readonly uncovered: readonly string[];
  /** Probes whose transition does not occur anywhere in the cases. */
  readonly offTargetProbeIds: readonly string[];
}

export interface RateBreakdown {
  readonly passed: number;
  readonly failed: number;
  readonly unbound: number;
  readonly denominator: number;
  /**
   * Null when the denominator is zero.
   *
   * Not zero, which would make "we measured nothing" look identical to
   * "everything failed", and not NaN, which compares false against every
   * threshold and therefore slips through a regression gate untouched.
   */
  readonly rate: number | null;
}

export interface SideBySide {
  readonly baseline: RateBreakdown;
  readonly candidate: RateBreakdown;
  /** Null when either rate is null. */
  readonly delta: number | null;
}

/**
 * What a harness that treats an unbound row as "skipped" would print.
 *
 * Reported so the caller can see the size of the lie it was about to
 * publish. Never treat these numbers as a result.
 */
export interface NaiveArtifact {
  /**
   * Difference between the two naive denominators. Anything other than
   * zero means the naive rates were computed over different populations
   * and were never a comparison in the first place.
   */
  readonly denominatorDrift: number;
  readonly rowsDroppedFromBaseline: number;
  readonly rowsDroppedFromCandidate: number;
  /** True when the naive number improves while the strict number falls. */
  readonly misleading: boolean;
  /** A full sentence, or null when the naive number is not distorted. */
  readonly summary: string | null;
}

export type Verdict =
  | {
      readonly comparable: true;
      readonly population: SideBySide;
      readonly delta: number;
    }
  | {
      readonly comparable: false;
      readonly reason: string;
      readonly refusals: readonly RefusalCode[];
    };

export type RefusalCode =
  | 'format-coupled-assertions'
  | 'indeterminate-assertions'
  | 'no-comparable-population';

export interface DriftReport {
  readonly verdict: Verdict;
  readonly assertions: readonly AssertionVerdict[];
  readonly migrations: readonly ShapeMigration[];
  readonly probeCoverage: ProbeCoverage;
  readonly counts: {
    readonly stable: number;
    readonly formatCoupled: number;
    readonly indeterminate: number;
    readonly vacuous: number;
  };
  /** Every cell, unbound rows dropped from the denominator. The bug. */
  readonly naive: SideBySide;
  /** Every cell, unbound rows counted as failures. The pessimistic read. */
  readonly strict: SideBySide;
  /** Only stable assertions, only cells that bound on both sides. */
  readonly comparable: SideBySide | null;
  readonly naiveArtifact: NaiveArtifact;
}

export type DriftErrorCode =
  | 'badSuite'
  | 'badCases'
  | 'badProbes'
  | 'badPairing'
  | 'badExtractor'
  | 'badCheck'
  | 'notComparable';

export class AssertionDriftError extends Error {
  constructor(
    message: string,
    readonly code: DriftErrorCode,
  ) {
    super(message);
    this.name = 'AssertionDriftError';
  }
}

/** Renders an id list for an error message without printing a wall of text. */
export function formatIdList(ids: readonly string[], max = 5): string {
  const shown = ids.slice(0, max).map((id) => JSON.stringify(id));
  if (ids.length <= max) return shown.join(', ');
  return `${shown.join(', ')} and ${ids.length - max} more`;
}
