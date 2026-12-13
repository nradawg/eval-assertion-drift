import { describe, expect, it } from 'vitest';
import {
  AssertionDriftError,
  analyzeDrift,
  compileAssertion,
  compileSuite,
  jsonField,
  lineValue,
  runCell,
  type AssertionSpec,
} from '../src/index.js';

function spec(partial: Partial<AssertionSpec>): AssertionSpec {
  return {
    id: 'a1',
    extract: { type: 'lineValue', label: 'Answer' },
    check: { type: 'equals', value: 'paris' },
    ...partial,
  };
}

function expectBadSuite(run: () => unknown, fragment: string): void {
  let thrown: unknown;
  try {
    run();
  } catch (cause) {
    thrown = cause;
  }
  expect(thrown).toBeInstanceOf(AssertionDriftError);
  expect((thrown as AssertionDriftError).code).toBe('badSuite');
  expect((thrown as AssertionDriftError).message).toContain(fragment);
}

describe('compileSuite extractors', () => {
  it('compiles lineValue to the same extraction the function gives', () => {
    const compiled = compileAssertion(spec({}));
    expect(compiled.extract('Answer: paris')).toEqual(lineValue('Answer')('Answer: paris'));
    expect(compiled.extract('{"answer": "paris"}')).toEqual({ bound: false, reason: 'no-match' });
  });

  it('compiles jsonField to the same extraction the function gives', () => {
    const compiled = compileAssertion(spec({ extract: { type: 'jsonField', path: 'answer' } }));
    expect(compiled.extract('{"answer": "paris"}')).toEqual(
      jsonField('answer')('{"answer": "paris"}'),
    );
  });

  it('compiles firstMatch with flags and a capture group', () => {
    const compiled = compileAssertion(
      spec({ extract: { type: 'firstMatch', pattern: 'final: (\\w+)', flags: 'i', group: 1 } }),
    );
    expect(compiled.extract('FINAL: rome')).toEqual({ bound: true, value: 'rome' });
    expect(compiled.extract('nothing here')).toEqual({ bound: false, reason: 'no-match' });
  });

  it('binds wholeOutput on anything non empty and reports empty output as unbound', () => {
    const compiled = compileAssertion(spec({ extract: { type: 'wholeOutput' } }));
    expect(compiled.extract('  hello \n')).toEqual({ bound: true, value: 'hello' });
    expect(compiled.extract(' \n ')).toEqual({ bound: false, reason: 'empty-output' });
  });
});

describe('compileSuite checks', () => {
  const cases: Array<[AssertionSpec['check'], string, boolean]> = [
    [{ type: 'equals', value: 'paris' }, 'paris', true],
    [{ type: 'equals', value: 'paris' }, 'Paris', false],
    [{ type: 'contains', value: 'par' }, 'paris', true],
    [{ type: 'contains', value: 'PAR' }, 'paris', false],
    [{ type: 'icontains', value: 'PAR' }, 'paris', true],
    [{ type: 'starts-with', value: 'pa' }, 'paris', true],
    [{ type: 'starts-with', value: 'is' }, 'paris', false],
    [{ type: 'regex', pattern: '^p\\w+s$' }, 'paris', true],
    [{ type: 'regex', pattern: '^P', flags: 'i' }, 'paris', true],
    [{ type: 'contains-any', values: ['rome', 'paris'] }, 'paris, france', true],
    [{ type: 'contains-any', values: ['rome', 'madrid'] }, 'paris', false],
    [{ type: 'contains-all', values: ['paris', 'france'] }, 'paris, france', true],
    [{ type: 'contains-all', values: ['paris', 'spain'] }, 'paris, france', false],
    [{ type: 'equals', value: 'paris', not: true }, 'rome', true],
    [{ type: 'icontains', value: 'sorry', not: true }, 'Sorry, no', false],
  ];
  it.each(cases)('%j on %j is %j', (check, value, expected) => {
    expect(compileAssertion(spec({ check })).check(value)).toBe(expected);
  });

  it('gives the same verdict on every call when a regex carries the g flag', () => {
    const check = compileAssertion(spec({ check: { type: 'regex', pattern: 'a', flags: 'g' } })).check;
    expect([check('a'), check('a'), check('a')]).toEqual([true, true, true]);
  });
});

describe('compileSuite normalize', () => {
  it('applies steps in order before check sees the value', () => {
    const compiled = compileAssertion(
      spec({ normalize: ['strip-quotes', 'trim', 'lowercase'] }),
    );
    expect(runCell(compiled, 'Answer: "Paris"').outcome).toBe('pass');
  });

  it('accepts a single step name', () => {
    const compiled = compileAssertion(spec({ normalize: 'collapse-whitespace' }));
    expect(compiled.normalize?.('  a   b \n c ')).toBe('a b c');
  });

  it('leaves normalize off when the spec has none', () => {
    expect(compileAssertion(spec({})).normalize).toBeUndefined();
  });
});

describe('compileSuite rejects a broken spec at compile time, naming the assertion', () => {
  it('rejects a suite that is not an array', () => {
    expectBadSuite(() => compileSuite({} as never), 'must be an array');
  });
  it('rejects a spec without an id', () => {
    expectBadSuite(() => compileSuite([{ ...spec({}), id: '' }]), 'index 0 has no id');
  });
  it('rejects an unknown extract type', () => {
    expectBadSuite(
      () => compileSuite([spec({ extract: { type: 'xpath' } as never })]),
      'Assertion "a1" names the extract type "xpath"',
    );
  });
  it('rejects a missing extract', () => {
    expectBadSuite(() => compileSuite([spec({ extract: undefined as never })]), 'has no extract');
  });
  it('rejects an unknown check type', () => {
    expectBadSuite(
      () => compileSuite([spec({ check: { type: 'similar', value: 'x' } as never })]),
      'names the check type "similar"',
    );
  });
  it('rejects a check with no value', () => {
    expectBadSuite(
      () => compileSuite([spec({ check: { type: 'equals' } as never })]),
      'equals needs a string "value"',
    );
  });
  it('rejects an empty contains-all list, which would pass on everything', () => {
    expectBadSuite(
      () => compileSuite([spec({ check: { type: 'contains-all', values: [] } })]),
      'non empty "values"',
    );
  });
  it('rejects an invalid regular expression', () => {
    expectBadSuite(
      () => compileSuite([spec({ check: { type: 'regex', pattern: '(' } })]),
      'not a valid regular expression',
    );
  });
  it('rejects an unknown normalize step', () => {
    expectBadSuite(
      () => compileSuite([spec({ normalize: ['upper'] as never })]),
      'names the normalize step "upper"',
    );
  });
  it('rejects a normalize step named after an Object.prototype member', () => {
    expectBadSuite(
      () => compileSuite([spec({ normalize: ['toString'] as never })]),
      'names the normalize step "toString"',
    );
  });
  it('rejects a non boolean not', () => {
    expectBadSuite(
      () => compileSuite([spec({ check: { type: 'equals', value: 'x', not: 'yes' as never } })]),
      '"not" must be true or false',
    );
  });
});

describe('a compiled suite behaves like the hand written one', () => {
  const cases = [
    { id: 'c1', baseline: 'Answer: paris', candidate: '{"answer": "paris"}' },
    { id: 'c2', baseline: 'Answer: rome', candidate: '{"answer": "oslo"}' },
  ];
  const probes = [
    { id: 'p1', baselineRendering: 'Answer: rome', candidateRendering: '{"answer": "rome"}' },
  ];

  it('produces an identical report', () => {
    const declared = analyzeDrift({
      suite: compileSuite([
        spec({ id: 'line', check: { type: 'contains-any', values: ['paris', 'rome'] } }),
      ]),
      cases,
      probes,
    });
    const handWritten = analyzeDrift({
      suite: [
        {
          id: 'line',
          extract: lineValue('Answer'),
          check: (value) => value.includes('paris') || value.includes('rome'),
        },
      ],
      cases,
      probes,
    });
    expect(declared).toEqual(handWritten);
    expect(declared.verdict.comparable).toBe(false);
  });
});
