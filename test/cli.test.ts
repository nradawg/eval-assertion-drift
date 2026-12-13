import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { EXIT_BAD_INPUT, EXIT_COMPARABLE, EXIT_REFUSED, runCli } from '../src/cli.js';

const suite = [
  {
    id: 'answer',
    extract: { type: 'jsonField', path: 'answer' },
    check: { type: 'contains-any', values: ['paris', 'rome'] },
    normalize: ['lowercase'],
  },
];

const stableCases = [
  { id: 'c1', baseline: '{"answer": "Paris"}', candidate: '{"answer": "Paris"}' },
  { id: 'c2', baseline: '{"answer": "Rome"}', candidate: '{"answer": "Oslo"}' },
];

const driftedSpec = {
  suite: [{ ...suite[0], extract: { type: 'lineValue', label: 'Answer' } }],
  cases: [
    { id: 'c1', baseline: 'Answer: paris', candidate: '{"answer": "paris"}' },
    { id: 'c2', baseline: 'Answer: oslo', candidate: '{"answer": "oslo"}' },
  ],
};

function run(argv: string[], files: Record<string, unknown>) {
  const out: string[] = [];
  const err: string[] = [];
  const code = runCli(argv, {
    read: (path) => {
      if (!(path in files)) throw new Error(`ENOENT: no such file, open '${path}'`);
      const content = files[path];
      return typeof content === 'string' ? content : JSON.stringify(content);
    },
    out: (text) => out.push(text),
    err: (text) => err.push(text),
  });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('runCli exit codes', () => {
  it('exits 0 with the comparable delta when the suite survived', () => {
    const result = run(['spec.json'], { 'spec.json': { suite, cases: stableCases } });
    expect(result.code).toBe(EXIT_COMPARABLE);
    expect(result.out).toMatch(/^COMPARABLE {2}delta -0\.500 over 2 rows/);
    expect(result.err).toBe('');
  });

  it('exits 1 and prints the refusal when the format coupled set changed', () => {
    const result = run(['spec.json'], { 'spec.json': driftedSpec });
    expect(result.code).toBe(EXIT_REFUSED);
    expect(result.out).toMatch(/^REFUSED {2}/);
    expect(result.out).toContain('format-coupled  answer');
    expect(result.out).toContain('binding-drift:');
    expect(result.out).toMatch(/comparable\s+-\s+-\s+absent/);
  });

  it('prints the naive artifact sentence when the naive rate misleads', () => {
    const result = run(['spec.json'], {
      'spec.json': {
        suite: driftedSpec.suite,
        cases: [
          { id: 'c1', baseline: 'Answer: paris', candidate: 'Answer: paris' },
          { id: 'c2', baseline: 'Answer: oslo', candidate: '{"answer": "oslo"}' },
        ],
      },
    });
    expect(result.code).toBe(EXIT_REFUSED);
    expect(result.out).toContain('denominators that differ by 1 row(s)');
  });

  it('exits 1 on a comparable regression below --min-delta, and 0 above it', () => {
    const files = { 'spec.json': { suite, cases: stableCases } };
    const failing = run(['spec.json', '--min-delta', '-0.1'], files);
    expect(failing.code).toBe(EXIT_REFUSED);
    expect(failing.out).toMatch(/^REGRESSED {2}delta -0\.500/);
    expect(run(['spec.json', '--min-delta', '-0.5'], files).code).toBe(EXIT_COMPARABLE);
  });

  it('never lets --min-delta turn a refusal into a pass', () => {
    const result = run(['spec.json', '--min-delta', '-1'], { 'spec.json': driftedSpec });
    expect(result.code).toBe(EXIT_REFUSED);
  });
});

describe('runCli input', () => {
  it('emits the whole report plus the exit code with --json', () => {
    const result = run(['spec.json', '--json'], { 'spec.json': driftedSpec });
    const parsed = JSON.parse(result.out);
    expect(parsed.exitCode).toBe(EXIT_REFUSED);
    expect(parsed.verdict.comparable).toBe(false);
    expect(parsed.assertions[0].coupling).toBe('format-coupled');
    expect(parsed.naive.candidate.rate).toBeNull();
  });

  it('reads the spec from standard input when given -', () => {
    const result = run(['-'], { '-': { suite, cases: stableCases } });
    expect(result.code).toBe(EXIT_COMPARABLE);
  });

  it('pairs two run logs, as a JSON array or as JSONL', () => {
    const baseline = stableCases.map((c) => ({ caseId: c.id, output: c.baseline }));
    const candidate = stableCases.map((c) => ({ caseId: c.id, output: c.candidate }));
    const result = run(['spec.json', '--baseline', 'v1.json', '--candidate', 'v2.jsonl'], {
      'spec.json': { suite },
      'v1.json': baseline,
      'v2.jsonl': `${candidate.map((r) => JSON.stringify(r)).join('\n')}\n`,
    });
    expect(result.code).toBe(EXIT_COMPARABLE);
    expect(result.out).toContain('over 2 rows');
  });

  it('exits 2 rather than intersecting when the two runs cover different cases', () => {
    const result = run(['spec.json', '--baseline', 'v1.json', '--candidate', 'v2.json'], {
      'spec.json': { suite },
      'v1.json': [{ caseId: 'c1', output: '{"answer": "paris"}' }],
      'v2.json': [],
    });
    expect(result.code).toBe(EXIT_BAD_INPUT);
    expect(result.err).toContain('[badPairing]');
    expect(result.out).toBe('');
  });

  it.each([
    [[], 'No spec file given'],
    [['spec.json', '--wat'], 'Unknown option --wat'],
    [['spec.json', '--baseline', 'v1.json'], 'must be given together'],
    [['spec.json', '--min-delta', 'lots'], '--min-delta needs a number'],
    [['spec.json', '--min-delta'], '--min-delta needs a value'],
    [['spec.json', 'other.json'], 'Only one spec file'],
    [['missing.json'], 'ENOENT'],
    [['broken.json'], 'not valid JSON'],
    [['array.json'], 'must hold a JSON object'],
    [['typo.json'], '[badSuite]'],
    [['nocases.json'], '[badCases]'],
    [['both.json', '--baseline', 'v1.json', '--candidate', 'v1.json'], 'already has "cases"'],
  ] as Array<[string[], string]>)('exits 2 on %j', (argv, fragment) => {
    const result = run(argv, {
      'spec.json': { suite, cases: stableCases },
      'both.json': { suite, cases: stableCases },
      'v1.json': [],
      'broken.json': '{"suite": [',
      'array.json': [],
      'typo.json': { suite: [{ ...suite[0], check: { type: 'equal', value: 'x' } }], cases: stableCases },
      'nocases.json': { suite },
    });
    expect(result.code).toBe(EXIT_BAD_INPUT);
    expect(result.err).toContain(fragment);
    expect(result.out).toBe('');
  });

  it('prints usage and exits 0 on --help', () => {
    const result = run(['--help'], {});
    expect(result.code).toBe(EXIT_COMPARABLE);
    expect(result.out).toContain('Usage: eval-assertion-drift');
  });
});

describe('the shipped examples', () => {
  function runExample(argv: string[]) {
    const out: string[] = [];
    const code = runCli(argv, {
      read: (path) => readFileSync(new URL(`../examples/${path}`, import.meta.url), 'utf8'),
      out: (text) => out.push(text),
      err: (text) => out.push(text),
    });
    return { code, out: out.join('\n') };
  }

  it('refuses the text to JSON bump, where the naive rate rose while strict fell', () => {
    const result = runExample(['text-to-json.spec.json']);
    expect(result.code).toBe(EXIT_REFUSED);
    expect(result.out).toContain('turns a real regression into a reported improvement');
    expect(result.out).toContain('probe-value-drift');
  });

  it('passes two JSONL run logs whose format did not move', () => {
    const result = runExample([
      'json-to-json.spec.json',
      '--baseline',
      'run-v1.jsonl',
      '--candidate',
      'run-v2.jsonl',
    ]);
    expect(result.code).toBe(EXIT_COMPARABLE);
    expect(result.out).toMatch(/^COMPARABLE {2}delta \+0\.000 over 3 rows/);
  });
});
