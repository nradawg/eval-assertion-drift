import { describe, expect, it } from 'vitest';
import {
  AssertionDriftError,
  analyzeDrift,
  jsonField,
  lineValue,
  pairRuns,
  requireComparable,
  type Assertion,
  type AssertionVerdict,
  type EvalCase,
  type Extraction,
  type FormatProbe,
} from '../src/index.js';

const CORRECT = 'paris';
const WRONG = 'london';

const textOut = (answer: string): string => `Answer: ${answer}`;
const jsonOut = (answer: string): string => `{"answer": "${answer}"}`;

/** The v1 assertion: a regex over a plain text answer line. */
const textAssertion: Assertion = {
  id: 'answer-is-paris',
  extract: lineValue('Answer'),
  check: (value) => value === CORRECT,
};

/** An assertion that reads the answer in either format. */
const agnosticAssertion: Assertion = {
  id: 'answer-is-paris-agnostic',
  extract: (output) => {
    const fromJson = jsonField('answer')(output);
    return fromJson.bound ? fromJson : lineValue('Answer')(output);
  },
  check: (value) => value === CORRECT,
};

/** A naive extractor: everything after the first colon. Binds on both. */
const afterFirstColon = (output: string): Extraction => {
  const colon = output.indexOf(':');
  if (colon < 0) return { bound: false, reason: 'no-match' };
  return { bound: true, value: output.slice(colon + 1).trim() };
};

const migrationProbe: FormatProbe = {
  id: 'p-text-to-json',
  baselineRendering: textOut('rome'),
  candidateRendering: jsonOut('rome'),
};

function verdictFor(
  verdicts: readonly AssertionVerdict[],
  id: string,
): AssertionVerdict {
  const found = verdicts.find((verdict) => verdict.assertionId === id);
  if (found === undefined) throw new Error(`no verdict for ${id}`);
  return found;
}

/**
 * 100 rows. The baseline answers 82 correctly in plain text. The candidate
 * switched to JSON for 60 of them and got much worse overall, but the 40
 * rows it still renders as text happen to be ones it gets right.
 */
function migratedSuite(): EvalCase[] {
  const cases: EvalCase[] = [];
  for (let i = 0; i < 100; i += 1) {
    const baselineAnswer = i < 82 ? CORRECT : WRONG;
    const candidateIsJson = i < 60;
    const candidateCorrect = candidateIsJson ? i < 20 : i < 96;
    const candidateAnswer = candidateCorrect ? CORRECT : WRONG;
    cases.push({
      id: `c${i}`,
      baseline: textOut(baselineAnswer),
      candidate: candidateIsJson ? jsonOut(candidateAnswer) : textOut(candidateAnswer),
    });
  }
  return cases;
}

describe('the pass rate that rises while accuracy falls', () => {
  const cases = migratedSuite();
  const report = analyzeDrift({ suite: [textAssertion], cases, probes: [migrationProbe] });

  it('reproduces the naive improvement', () => {
    expect(report.naive.baseline.rate).toBeCloseTo(0.82, 10);
    expect(report.naive.candidate.rate).toBeCloseTo(0.9, 10);
    expect(report.naive.delta ?? 0).toBeGreaterThan(0);
  });

  it('shows the same rows as a large regression once unbound counts as failure', () => {
    expect(report.strict.baseline.rate).toBeCloseTo(0.82, 10);
    expect(report.strict.candidate.rate).toBeCloseTo(0.36, 10);
    expect(report.strict.delta ?? 0).toBeLessThan(0);
  });

  it('names the naive number as misleading and explains where the rise came from', () => {
    expect(report.naiveArtifact.misleading).toBe(true);
    expect(report.naiveArtifact.denominatorDrift).toBe(-60);
    expect(report.naiveArtifact.rowsDroppedFromCandidate).toBe(60);
    expect(report.naiveArtifact.summary).toMatch(/not from the model answering better/);
  });

  it('classifies the assertion as coupled to the format', () => {
    const verdict = verdictFor(report.assertions, textAssertion.id);
    expect(verdict.coupling).toBe('format-coupled');
    expect(verdict.boundOnlyInBaseline).toHaveLength(60);
    expect(verdict.boundOnlyInCandidate).toHaveLength(0);
  });

  it('refuses to produce a single comparable number', () => {
    expect(report.verdict.comparable).toBe(false);
    if (report.verdict.comparable) throw new Error('unreachable');
    expect(report.verdict.refusals).toContain('format-coupled-assertions');
    expect(report.verdict.reason).toMatch(/different populations/);
  });

  it('has no delta anywhere on the refusing verdict to read by mistake', () => {
    expect(Object.keys(report.verdict)).not.toContain('delta');
  });

  it('throws from requireComparable with the reason and the artifact', () => {
    let caught: unknown;
    try {
      requireComparable(report);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AssertionDriftError);
    expect((caught as AssertionDriftError).code).toBe('notComparable');
    expect((caught as AssertionDriftError).message).toMatch(/no single pass rate/);
    expect((caught as AssertionDriftError).message).toMatch(/60 row\(s\) leaving the denominator/);
  });

  it('reports the real regression once the assertion is format independent', () => {
    const fixed = analyzeDrift({
      suite: [agnosticAssertion],
      cases,
      probes: [migrationProbe],
    });
    expect(verdictFor(fixed.assertions, agnosticAssertion.id).coupling).toBe('stable');
    const population = requireComparable(fixed);
    expect(population.baseline.rate).toBeCloseTo(0.82, 10);
    expect(population.candidate.rate).toBeCloseTo(0.56, 10);
    expect(population.delta).toBeCloseTo(-0.26, 10);
  });

  it('gives the comparable population identical denominators on both sides', () => {
    const fixed = analyzeDrift({
      suite: [agnosticAssertion],
      cases,
      probes: [migrationProbe],
    });
    expect(fixed.comparable?.baseline.denominator).toBe(100);
    expect(fixed.comparable?.candidate.denominator).toBe(
      fixed.comparable?.baseline.denominator,
    );
  });

  it('refuses the same suite when the probe is missing, rather than guessing', () => {
    const unprobed = analyzeDrift({ suite: [agnosticAssertion], cases });
    expect(verdictFor(unprobed.assertions, agnosticAssertion.id).coupling).toBe(
      'indeterminate',
    );
    expect(unprobed.verdict.comparable).toBe(false);
  });
});

describe('classification', () => {
  it('calls binding drift format coupled', () => {
    const report = analyzeDrift({
      suite: [textAssertion],
      cases: [{ id: 'c1', baseline: textOut(CORRECT), candidate: jsonOut(CORRECT) }],
    });
    const verdict = verdictFor(report.assertions, textAssertion.id);
    expect(verdict.coupling).toBe('format-coupled');
    expect(verdict.evidence.map((e) => e.kind)).toContain('binding-drift');
  });

  it('calls drift in the newly bound direction format coupled too', () => {
    const jsonAssertion: Assertion = {
      id: 'json-answer',
      extract: jsonField('answer'),
      check: (value) => value === CORRECT,
    };
    const report = analyzeDrift({
      suite: [jsonAssertion],
      cases: [{ id: 'c1', baseline: textOut(CORRECT), candidate: jsonOut(CORRECT) }],
    });
    const verdict = verdictFor(report.assertions, jsonAssertion.id);
    expect(verdict.coupling).toBe('format-coupled');
    expect(verdict.boundOnlyInCandidate).toEqual(['c1']);
  });

  it('calls an assertion that never binds vacuous', () => {
    const report = analyzeDrift({
      suite: [{ id: 'conf', extract: lineValue('Confidence'), check: () => true }],
      cases: [{ id: 'c1', baseline: textOut(CORRECT), candidate: textOut(CORRECT) }],
    });
    expect(verdictFor(report.assertions, 'conf').coupling).toBe('vacuous');
  });

  it('calls an assertion stable when nothing about the structure moved', () => {
    const report = analyzeDrift({
      suite: [textAssertion],
      cases: [{ id: 'c1', baseline: textOut(CORRECT), candidate: textOut(WRONG) }],
    });
    const verdict = verdictFor(report.assertions, textAssertion.id);
    expect(verdict.coupling).toBe('stable');
    expect(verdict.evidence.map((e) => e.kind)).toContain('no-format-change');
  });

  it('catches an assertion that still binds but reads the wrong span', () => {
    const sloppy: Assertion = {
      id: 'after-colon',
      extract: afterFirstColon,
      check: (value) => value === CORRECT,
    };
    const report = analyzeDrift({
      suite: [sloppy],
      cases: [{ id: 'c1', baseline: textOut(CORRECT), candidate: jsonOut(CORRECT) }],
      probes: [
        { id: 'p1', baselineRendering: textOut(CORRECT), candidateRendering: jsonOut(CORRECT) },
      ],
    });
    const verdict = verdictFor(report.assertions, sloppy.id);
    expect(verdict.boundOnlyInBaseline).toHaveLength(0);
    expect(verdict.boundOnlyInCandidate).toHaveLength(0);
    expect(verdict.coupling).toBe('format-coupled');
    expect(verdict.evidence.map((e) => e.kind)).toContain('probe-disagreement');
  });

  it('catches a coupled extractor even when the verdict happens to agree', () => {
    const tolerant: Assertion = {
      id: 'after-colon-tolerant',
      extract: afterFirstColon,
      check: (value) => value.includes(CORRECT),
    };
    const report = analyzeDrift({
      suite: [tolerant],
      cases: [{ id: 'c1', baseline: textOut(CORRECT), candidate: jsonOut(CORRECT) }],
      probes: [
        { id: 'p1', baselineRendering: textOut(CORRECT), candidateRendering: jsonOut(CORRECT) },
      ],
    });
    const verdict = verdictFor(report.assertions, tolerant.id);
    expect(verdict.coupling).toBe('format-coupled');
    expect(verdict.evidence.map((e) => e.kind)).toContain('probe-value-drift');
  });

  it('lets normalize declare a textual difference meaningless', () => {
    const declared: Assertion = {
      id: 'after-colon-normalized',
      extract: afterFirstColon,
      normalize: (value) => value.replace(/["}]/g, '').trim(),
      check: (value) => value === CORRECT,
    };
    const report = analyzeDrift({
      suite: [declared],
      cases: [{ id: 'c1', baseline: textOut(CORRECT), candidate: jsonOut(CORRECT) }],
      probes: [migrationProbe],
    });
    expect(verdictFor(report.assertions, declared.id).coupling).toBe('stable');
  });

  it('does not count a probe both renderings are blind to as agreement', () => {
    const parisOnly: Assertion = {
      id: 'paris-only',
      extract: (output) =>
        output.includes(CORRECT)
          ? { bound: true, value: CORRECT }
          : { bound: false, reason: 'no-match' },
      check: () => true,
    };
    const report = analyzeDrift({
      suite: [parisOnly],
      cases: [{ id: 'c1', baseline: textOut(CORRECT), candidate: jsonOut(CORRECT) }],
      probes: [
        { id: 'p-rome', baselineRendering: textOut('rome'), candidateRendering: jsonOut('rome') },
      ],
    });
    const verdict = verdictFor(report.assertions, parisOnly.id);
    expect(verdict.evidence.map((e) => e.kind)).toContain('probe-inert');
    expect(verdict.coupling).toBe('indeterminate');
  });

  it('calls an unprobed assertion over a structural change indeterminate', () => {
    const report = analyzeDrift({
      suite: [agnosticAssertion],
      cases: [{ id: 'c1', baseline: textOut(CORRECT), candidate: jsonOut(CORRECT) }],
    });
    const verdict = verdictFor(report.assertions, agnosticAssertion.id);
    expect(verdict.coupling).toBe('indeterminate');
    expect(verdict.evidence.map((e) => e.kind)).toContain('probe-coverage-gap');
  });

  it('does not let a probe for the wrong transition count as coverage', () => {
    const report = analyzeDrift({
      suite: [agnosticAssertion],
      cases: [{ id: 'c1', baseline: textOut(CORRECT), candidate: jsonOut(CORRECT) }],
      probes: [
        {
          id: 'p-off',
          baselineRendering: 'Answer: rome',
          candidateRendering: 'Answer: rome\nConfidence: high',
        },
      ],
    });
    expect(report.probeCoverage.offTargetProbeIds).toEqual(['p-off']);
    expect(report.probeCoverage.uncovered).toHaveLength(1);
    expect(verdictFor(report.assertions, agnosticAssertion.id).coupling).toBe('indeterminate');
  });

  it('ignores a migration in a case the assertion never touches', () => {
    const report = analyzeDrift({
      suite: [textAssertion],
      cases: [
        { id: 'c1', baseline: textOut(CORRECT), candidate: textOut(CORRECT) },
        { id: 'c2', baseline: 'Score: 5', candidate: '{"score": 5}' },
      ],
    });
    expect(report.migrations).toHaveLength(1);
    expect(verdictFor(report.assertions, textAssertion.id).coupling).toBe('stable');
  });

  it('treats a renamed json field as a migration even though the shape is unchanged', () => {
    const report = analyzeDrift({
      suite: [{ id: 'j', extract: jsonField('answer'), check: () => true }],
      cases: [{ id: 'c1', baseline: jsonOut(CORRECT), candidate: '{"final": "paris"}' }],
    });
    expect(report.migrations).toHaveLength(1);
    expect(verdictFor(report.assertions, 'j').coupling).toBe('format-coupled');
  });

  it('groups migrations by transition and lists the affected cases', () => {
    const report = analyzeDrift({
      suite: [textAssertion],
      cases: [
        { id: 'c1', baseline: textOut(CORRECT), candidate: jsonOut(CORRECT) },
        { id: 'c2', baseline: textOut(WRONG), candidate: jsonOut(WRONG) },
      ],
    });
    expect(report.migrations).toHaveLength(1);
    expect(report.migrations[0]?.caseIds).toEqual(['c1', 'c2']);
    expect(report.migrations[0]?.from).toBe('keyed-lines{answer}');
    expect(report.migrations[0]?.to).toBe('json-object{answer}');
  });
});

describe('the verdict', () => {
  const stableCases: EvalCase[] = [
    { id: 'c1', baseline: textOut(CORRECT), candidate: textOut(CORRECT) },
    { id: 'c2', baseline: textOut(CORRECT), candidate: textOut(WRONG) },
  ];

  it('emits a number when every assertion is proven or vacuous', () => {
    const report = analyzeDrift({
      suite: [textAssertion, { id: 'conf', extract: lineValue('Confidence'), check: () => true }],
      cases: stableCases,
    });
    expect(report.counts).toEqual({
      stable: 1,
      formatCoupled: 0,
      indeterminate: 0,
      vacuous: 1,
    });
    const population = requireComparable(report);
    expect(population.baseline.rate).toBe(1);
    expect(population.candidate.rate).toBe(0.5);
    expect(population.delta).toBe(-0.5);
  });

  it('refuses when a single assertion is indeterminate, even alongside stable ones', () => {
    const report = analyzeDrift({
      suite: [textAssertion, agnosticAssertion],
      cases: [
        ...stableCases,
        { id: 'c3', baseline: textOut(CORRECT), candidate: jsonOut(CORRECT) },
      ],
    });
    expect(report.counts.indeterminate + report.counts.formatCoupled).toBeGreaterThan(0);
    expect(report.verdict.comparable).toBe(false);
    if (report.verdict.comparable) throw new Error('unreachable');
    expect(report.verdict.refusals.length).toBeGreaterThan(0);
  });

  it('refuses when nothing survives into the comparable population', () => {
    const report = analyzeDrift({
      suite: [{ id: 'conf', extract: lineValue('Confidence'), check: () => true }],
      cases: stableCases,
    });
    expect(report.comparable).toBeNull();
    if (report.verdict.comparable) throw new Error('unreachable');
    expect(report.verdict.refusals).toContain('no-comparable-population');
  });

  it('reports a null rate rather than zero or NaN for an empty denominator', () => {
    const report = analyzeDrift({
      suite: [{ id: 'conf', extract: lineValue('Confidence'), check: () => true }],
      cases: stableCases,
    });
    expect(report.naive.baseline.denominator).toBe(0);
    expect(report.naive.baseline.rate).toBeNull();
    expect(report.naive.delta).toBeNull();
  });

  it('flags a drifting denominator even when the strict rate also improved', () => {
    const report = analyzeDrift({
      suite: [textAssertion],
      cases: [
        { id: 'c1', baseline: textOut(WRONG), candidate: textOut(CORRECT) },
        { id: 'c2', baseline: textOut(WRONG), candidate: jsonOut(CORRECT) },
      ],
    });
    expect(report.naiveArtifact.misleading).toBe(false);
    expect(report.naiveArtifact.denominatorDrift).toBe(-1);
    expect(report.naiveArtifact.summary).toMatch(/denominators that differ by 1 row/);
  });

  it('leaves the artifact summary null when nothing distorted the naive number', () => {
    const report = analyzeDrift({ suite: [textAssertion], cases: stableCases });
    expect(report.naiveArtifact.summary).toBeNull();
    expect(report.naiveArtifact.denominatorDrift).toBe(0);
  });

  it('keeps coupled assertions out of the comparable population entirely', () => {
    const report = analyzeDrift({
      suite: [textAssertion, agnosticAssertion],
      cases: [{ id: 'c1', baseline: textOut(CORRECT), candidate: jsonOut(CORRECT) }],
      probes: [migrationProbe],
    });
    expect(verdictFor(report.assertions, textAssertion.id).coupling).toBe('format-coupled');
    expect(verdictFor(report.assertions, agnosticAssertion.id).coupling).toBe('stable');
    expect(report.comparable?.baseline.denominator).toBe(1);
  });
});

describe('pairRuns', () => {
  it('zips two run logs into cases', () => {
    const cases = pairRuns(
      [{ caseId: 'c1', output: 'a' }],
      [{ caseId: 'c1', output: 'b' }],
    );
    expect(cases).toEqual([{ id: 'c1', baseline: 'a', candidate: 'b' }]);
  });

  it('refuses to intersect when the candidate run is missing a case', () => {
    expect(() =>
      pairRuns(
        [
          { caseId: 'c1', output: 'a' },
          { caseId: 'c2', output: 'a' },
        ],
        [{ caseId: 'c1', output: 'b' }],
      ),
    ).toThrow(/absent from the candidate run/);
  });

  it('refuses to intersect when the baseline run is missing a case', () => {
    expect(() =>
      pairRuns(
        [{ caseId: 'c1', output: 'a' }],
        [
          { caseId: 'c1', output: 'b' },
          { caseId: 'c9', output: 'b' },
        ],
      ),
    ).toThrow(/absent from the baseline run/);
  });

  it('refuses a duplicated case id', () => {
    expect(() =>
      pairRuns(
        [
          { caseId: 'c1', output: 'a' },
          { caseId: 'c1', output: 'a2' },
        ],
        [{ caseId: 'c1', output: 'b' }],
      ),
    ).toThrow(/appears more than once/);
  });

  it('refuses a non string output rather than letting the row vanish', () => {
    expect(() =>
      pairRuns(
        [{ caseId: 'c1', output: null as unknown as string }],
        [{ caseId: 'c1', output: 'b' }],
      ),
    ).toThrow(/non string output/);
  });

  it('refuses a record with no case id', () => {
    expect(() =>
      pairRuns([{ caseId: '', output: 'a' }], [{ caseId: 'c1', output: 'b' }]),
    ).toThrow(/no case id/);
  });
});

describe('input validation', () => {
  const cases: EvalCase[] = [{ id: 'c1', baseline: textOut(CORRECT), candidate: textOut(CORRECT) }];

  it('refuses an empty suite', () => {
    expect(() => analyzeDrift({ suite: [], cases })).toThrow(/suite is empty/);
  });

  it('refuses duplicate assertion ids', () => {
    expect(() => analyzeDrift({ suite: [textAssertion, textAssertion], cases })).toThrow(
      /share the id/,
    );
  });

  it('refuses an assertion with no id', () => {
    const nameless = { extract: lineValue('Answer'), check: () => true } as unknown as Assertion;
    expect(() => analyzeDrift({ suite: [nameless], cases })).toThrow(/has no id/);
  });

  it('refuses an assertion with no extract function', () => {
    const broken = { id: 'x', check: () => true } as unknown as Assertion;
    expect(() => analyzeDrift({ suite: [broken], cases })).toThrow(/no extract function/);
  });

  it('refuses an assertion with no check function', () => {
    const broken = { id: 'x', extract: lineValue('Answer') } as unknown as Assertion;
    expect(() => analyzeDrift({ suite: [broken], cases })).toThrow(/no check function/);
  });

  it('refuses a normalize field that is not a function', () => {
    const broken = {
      id: 'x',
      extract: lineValue('Answer'),
      check: () => true,
      normalize: 'trim',
    } as unknown as Assertion;
    expect(() => analyzeDrift({ suite: [broken], cases })).toThrow(/not a function/);
  });

  it('refuses an empty case list', () => {
    expect(() => analyzeDrift({ suite: [textAssertion], cases: [] })).toThrow(/no cases/);
  });

  it('refuses duplicate case ids', () => {
    expect(() =>
      analyzeDrift({
        suite: [textAssertion],
        cases: [
          { id: 'c1', baseline: 'a', candidate: 'b' },
          { id: 'c1', baseline: 'a', candidate: 'b' },
        ],
      }),
    ).toThrow(/Two cases share the id/);
  });

  it('refuses a non string case output', () => {
    expect(() =>
      analyzeDrift({
        suite: [textAssertion],
        cases: [{ id: 'c1', baseline: 'a', candidate: undefined as unknown as string }],
      }),
    ).toThrow(/non string candidate output/);
  });

  it('refuses a probe whose two renderings are identical', () => {
    expect(() =>
      analyzeDrift({
        suite: [textAssertion],
        cases,
        probes: [{ id: 'p', baselineRendering: 'Answer: x', candidateRendering: 'Answer: x' }],
      }),
    ).toThrow(/byte identical renderings/);
  });

  it('refuses duplicate probe ids', () => {
    expect(() =>
      analyzeDrift({
        suite: [textAssertion],
        cases,
        probes: [
          { id: 'p', baselineRendering: 'Answer: x', candidateRendering: '{"answer":"x"}' },
          { id: 'p', baselineRendering: 'Answer: y', candidateRendering: '{"answer":"y"}' },
        ],
      }),
    ).toThrow(/Two probes share the id/);
  });

  it('refuses a probe with no id', () => {
    expect(() =>
      analyzeDrift({
        suite: [textAssertion],
        cases,
        probes: [
          { id: '', baselineRendering: 'Answer: x', candidateRendering: '{"answer":"x"}' },
        ],
      }),
    ).toThrow(/has no id/);
  });

  it('refuses a probe rendering that is not a string', () => {
    expect(() =>
      analyzeDrift({
        suite: [textAssertion],
        cases,
        probes: [
          {
            id: 'p',
            baselineRendering: 'Answer: x',
            candidateRendering: 7 as unknown as string,
          },
        ],
      }),
    ).toThrow(/two strings/);
  });

  it('surfaces a throwing check as an error naming the assertion', () => {
    const throwing: Assertion = {
      id: 'throws',
      extract: lineValue('Answer'),
      check: () => {
        throw new Error('bad comparator');
      },
    };
    expect(() => analyzeDrift({ suite: [throwing], cases })).toThrow(/"throws"/);
  });
});
