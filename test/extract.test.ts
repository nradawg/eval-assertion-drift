import { describe, expect, it } from 'vitest';
import {
  AssertionDriftError,
  describeOutput,
  firstMatch,
  jsonField,
  lineValue,
  runCell,
  type Assertion,
  type Extraction,
} from '../src/index.js';

function assertion(partial: Partial<Assertion> & Pick<Assertion, 'extract' | 'check'>): Assertion {
  return { id: 'a1', ...partial };
}

describe('describeOutput', () => {
  it('classifies whitespace only output as empty', () => {
    expect(describeOutput('   \n\t ')).toEqual({ shape: 'empty', fingerprint: 'empty' });
  });

  it('puts the top level keys into the json fingerprint', () => {
    const described = describeOutput('{"answer": "paris", "confidence": 0.9}');
    expect(described.shape).toBe('json-object');
    expect(described.fingerprint).toBe('json-object{answer,confidence}');
  });

  it('changes the fingerprint when a field is renamed but the shape is not', () => {
    const before = describeOutput('{"answer": "paris"}');
    const after = describeOutput('{"final_answer": "paris"}');
    expect(before.shape).toBe(after.shape);
    expect(before.fingerprint).not.toBe(after.fingerprint);
  });

  it('is insensitive to key order, which no extractor can see', () => {
    expect(describeOutput('{"b": 1, "a": 2}').fingerprint).toBe(
      describeOutput('{"a": 2, "b": 1}').fingerprint,
    );
  });

  it('classifies arrays', () => {
    expect(describeOutput('[1, 2, 3]').shape).toBe('json-array');
  });

  it('classifies a fenced block before trying to parse it as json', () => {
    const described = describeOutput('```json\n{"answer": "paris"}\n```');
    expect(described.shape).toBe('fenced');
    expect(described.fingerprint).toBe('fenced:json');
  });

  it('collects labels from keyed lines', () => {
    const described = describeOutput('Answer: paris\nConfidence: high');
    expect(described.shape).toBe('keyed-lines');
    expect(described.fingerprint).toBe('keyed-lines{answer,confidence}');
  });

  it('refuses keyed-lines when any non empty line is not keyed', () => {
    expect(describeOutput('Answer: paris\nThat is my final answer.').shape).toBe('prose');
  });

  it('falls back to prose for free text', () => {
    expect(describeOutput('The capital of France is Paris.').shape).toBe('prose');
  });

  it('does not claim json for something that only looks like json', () => {
    expect(describeOutput('{answer: paris}').shape).toBe('prose');
  });

  it('caps the key list so a wide object does not produce a giant fingerprint', () => {
    const wide: Record<string, number> = {};
    for (let i = 1; i <= 15; i += 1) wide[`a${String(i).padStart(2, '0')}`] = i;
    expect(describeOutput(JSON.stringify(wide)).fingerprint).toBe(
      'json-object{a01,a02,a03,a04,a05,a06,a07,a08,a09,a10,a11,a12,+3}',
    );
  });
});

describe('lineValue', () => {
  it('pulls the value after the label', () => {
    expect(lineValue('Answer')('Answer: paris')).toEqual({ bound: true, value: 'paris' });
  });

  it('matches the label case insensitively', () => {
    expect(lineValue('answer')('ANSWER: paris')).toEqual({ bound: true, value: 'paris' });
  });

  it('does not bind against json, which is the whole failure mode', () => {
    expect(lineValue('Answer')('{"answer": "paris"}')).toEqual({
      bound: false,
      reason: 'no-match',
    });
  });

  it('reports ambiguous rather than picking the first of two disagreeing lines', () => {
    expect(lineValue('Answer')('Answer: paris\nAnswer: london')).toEqual({
      bound: false,
      reason: 'ambiguous',
    });
  });

  it('treats repeated identical values as unambiguous', () => {
    expect(lineValue('Answer')('Answer: paris\nAnswer: paris')).toEqual({
      bound: true,
      value: 'paris',
    });
  });

  it('distinguishes an empty output from a missing label', () => {
    expect(lineValue('Answer')('')).toEqual({ bound: false, reason: 'empty-output' });
  });

  it('refuses an empty label at construction time', () => {
    expect(() => lineValue('   ')).toThrow(AssertionDriftError);
  });
});

describe('jsonField', () => {
  it('walks a dotted path', () => {
    expect(jsonField('result.answer')('{"result": {"answer": "paris"}}')).toEqual({
      bound: true,
      value: 'paris',
    });
  });

  it('renders numbers and booleans as text', () => {
    expect(jsonField('score')('{"score": 7}')).toEqual({ bound: true, value: '7' });
    expect(jsonField('ok')('{"ok": false}')).toEqual({ bound: true, value: 'false' });
  });

  it('reports wrong-type rather than serializing an object', () => {
    expect(jsonField('answer')('{"answer": {"text": "paris"}}')).toEqual({
      bound: false,
      reason: 'wrong-type',
    });
  });

  it('reports wrong-type for an explicit null', () => {
    expect(jsonField('answer')('{"answer": null}')).toEqual({
      bound: false,
      reason: 'wrong-type',
    });
  });

  it('does not bind against plain text', () => {
    expect(jsonField('answer')('Answer: paris')).toEqual({ bound: false, reason: 'no-match' });
  });

  it('does not bind when the key is absent', () => {
    expect(jsonField('answer')('{"final": "paris"}')).toEqual({
      bound: false,
      reason: 'no-match',
    });
  });

  it('does not walk into inherited properties', () => {
    expect(jsonField('toString')('{"answer": "paris"}')).toEqual({
      bound: false,
      reason: 'no-match',
    });
  });

  it('refuses an empty path at construction time', () => {
    expect(() => jsonField('...')).toThrow(AssertionDriftError);
  });
});

describe('firstMatch', () => {
  it('returns the requested capture group', () => {
    expect(firstMatch(/Answer: (\w+)/)('Answer: paris')).toEqual({
      bound: true,
      value: 'paris',
    });
  });

  it('returns the whole match for group zero', () => {
    expect(firstMatch(/Answer: \w+/, 0)('x\nAnswer: paris')).toEqual({
      bound: true,
      value: 'Answer: paris',
    });
  });

  it('refuses a global regex, which would make results depend on call order', () => {
    expect(() => firstMatch(/(\w+)/g)).toThrow(/g or y flag/);
  });

  it('refuses a sticky regex for the same reason', () => {
    expect(() => firstMatch(/(\w+)/y)).toThrow(AssertionDriftError);
  });

  it('refuses a capture group that can never exist', () => {
    expect(() => firstMatch(/(\w+)/, -1)).toThrow(AssertionDriftError);
  });

  it('reports no-match instead of throwing', () => {
    expect(firstMatch(/Answer: (\w+)/)('{"answer":"paris"}')).toEqual({
      bound: false,
      reason: 'no-match',
    });
  });

  it('is stable across repeated calls', () => {
    const extract = firstMatch(/Answer: (\w+)/);
    const first = extract('Answer: paris');
    const second = extract('Answer: paris');
    expect(second).toEqual(first);
  });
});

describe('runCell', () => {
  const pass: Assertion = assertion({
    extract: lineValue('Answer'),
    check: (value) => value === 'paris',
  });

  it('reports pass and fail separately from unbound', () => {
    expect(runCell(pass, 'Answer: paris').outcome).toBe('pass');
    expect(runCell(pass, 'Answer: london').outcome).toBe('fail');
    expect(runCell(pass, '{"answer":"paris"}').outcome).toBe('unbound');
  });

  it('carries the unbound reason through', () => {
    expect(runCell(pass, '{"answer":"paris"}').unboundReason).toBe('no-match');
    expect(runCell(pass, '').unboundReason).toBe('empty-output');
  });

  it('treats an extractor that throws as unbound, not as an error', () => {
    const throwing = assertion({
      extract: () => {
        throw new TypeError('cannot read property of null');
      },
      check: () => true,
    });
    const result = runCell(throwing, 'anything');
    expect(result.outcome).toBe('unbound');
    expect(result.unboundReason).toBe('extractor-threw');
  });

  it('stops the run when check throws, rather than inventing a verdict', () => {
    const throwing = assertion({
      extract: lineValue('Answer'),
      check: () => {
        throw new RangeError('boom');
      },
    });
    expect(() => runCell(throwing, 'Answer: paris')).toThrow(/reached no verdict/);
  });

  it('stops the run when check returns a non boolean', () => {
    const sloppy = assertion({
      extract: lineValue('Answer'),
      check: (() => '') as unknown as (value: string) => boolean,
    });
    expect(() => runCell(sloppy, 'Answer: paris')).toThrow(/instead of a boolean/);
  });

  it('stops the run when the extractor returns something that is not an Extraction', () => {
    const sloppy = assertion({
      extract: (() => 'paris') as unknown as (output: string) => Extraction,
      check: () => true,
    });
    expect(() => runCell(sloppy, 'Answer: paris')).toThrow(/instead of an Extraction/);
  });

  it('stops the run when the extractor claims bound with a non string value', () => {
    const sloppy = assertion({
      extract: (() => ({ bound: true, value: 7 })) as unknown as (output: string) => Extraction,
      check: () => true,
    });
    expect(() => runCell(sloppy, 'x')).toThrow(AssertionDriftError);
  });

  it('applies normalize before check sees the value', () => {
    const seen: string[] = [];
    const normalizing = assertion({
      extract: lineValue('Answer'),
      normalize: (value) => value.toLowerCase(),
      check: (value) => {
        seen.push(value);
        return value === 'paris';
      },
    });
    expect(runCell(normalizing, 'Answer: PARIS').outcome).toBe('pass');
    expect(seen).toEqual(['paris']);
  });

  it('records the normalized value on the cell', () => {
    const normalizing = assertion({
      extract: lineValue('Answer'),
      normalize: (value) => value.replace(/"/g, ''),
      check: () => true,
    });
    expect(runCell(normalizing, 'Answer: "paris"').value).toBe('paris');
  });

  it('stops the run when normalize throws', () => {
    const normalizing = assertion({
      extract: lineValue('Answer'),
      normalize: () => {
        throw new Error('nope');
      },
      check: () => true,
    });
    expect(() => runCell(normalizing, 'Answer: paris')).toThrow(/normalize function/);
  });

  it('stops the run when normalize returns a non string', () => {
    const normalizing = assertion({
      extract: lineValue('Answer'),
      normalize: (() => 3) as unknown as (value: string) => string,
      check: () => true,
    });
    expect(() => runCell(normalizing, 'Answer: paris')).toThrow(/instead of a string/);
  });
});
