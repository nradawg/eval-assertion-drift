/**
 * Declarative suites.
 *
 * An Assertion is a pair of functions, and a function cannot live in a
 * JSON file, a YAML config, or the argument list of a CI step. That is
 * where most real suites are written down, so this module compiles a
 * plain data description into the same Assertion objects analyzeDrift
 * already takes.
 *
 * The split is kept in the data. A spec names its extractor and its
 * check separately, because a spec that only said "contains paris" would
 * collapse binding and judging back into one boolean, which is the
 * confusion the rest of the library exists to undo.
 */

import { firstMatch, jsonField, lineValue } from './extract.js';
import { AssertionDriftError } from './types.js';
import type { Assertion, EvalCase, Extraction, FormatProbe } from './types.js';

export type ExtractSpec =
  | { readonly type: 'lineValue'; readonly label: string }
  | { readonly type: 'jsonField'; readonly path: string }
  | {
      readonly type: 'firstMatch';
      readonly pattern: string;
      readonly flags?: string;
      readonly group?: number;
    }
  /**
   * The whole trimmed output is the judged value. It binds on anything
   * non empty, so it can never show binding drift, and only a probe can
   * tell you whether a check over it survived a format change.
   */
  | { readonly type: 'wholeOutput' };

export type CheckType =
  | 'equals'
  | 'contains'
  | 'icontains'
  | 'starts-with'
  | 'regex'
  | 'contains-any'
  | 'contains-all';

export type CheckSpec =
  | {
      readonly type: 'equals' | 'contains' | 'icontains' | 'starts-with';
      readonly value: string;
      readonly not?: boolean;
    }
  | {
      readonly type: 'regex';
      readonly pattern: string;
      readonly flags?: string;
      readonly not?: boolean;
    }
  | {
      readonly type: 'contains-any' | 'contains-all';
      readonly values: readonly string[];
      readonly not?: boolean;
    };

export type NormalizeStep = 'trim' | 'lowercase' | 'collapse-whitespace' | 'strip-quotes';

export interface AssertionSpec {
  readonly id: string;
  readonly extract: ExtractSpec;
  readonly check: CheckSpec;
  /** Applied in order to the extracted value, before check and before probe comparison. */
  readonly normalize?: NormalizeStep | readonly NormalizeStep[];
  readonly description?: string;
}

export interface DriftSpec {
  readonly suite: readonly AssertionSpec[];
  readonly cases: readonly EvalCase[];
  readonly probes?: readonly FormatProbe[];
}

const NORMALIZERS: Record<NormalizeStep, (value: string) => string> = {
  trim: (value) => value.trim(),
  lowercase: (value) => value.toLowerCase(),
  'collapse-whitespace': (value) => value.replace(/\s+/g, ' ').trim(),
  'strip-quotes': (value) => value.replace(/^["'`]+|["'`]+$/g, ''),
};

/**
 * Compiles declarative assertion specs into Assertions.
 *
 * Every mistake is reported here, at compile time, with the assertion id.
 * A misspelled check type that only surfaced when the check ran would
 * surface as a thrown check, and a typo in a config file should not read
 * like a broken comparator.
 */
export function compileSuite(specs: readonly AssertionSpec[]): Assertion[] {
  if (!Array.isArray(specs)) {
    throw new AssertionDriftError(
      'The suite must be an array of assertion specs, each with an id, an extract and a check.',
      'badSuite',
    );
  }
  return specs.map((spec, index) => compileAssertion(spec, index));
}

export function compileAssertion(spec: AssertionSpec, index = 0): Assertion {
  if (typeof spec !== 'object' || spec === null) {
    throw new AssertionDriftError(
      `Assertion spec at index ${index} is not an object. Each spec needs an id, an extract and a check.`,
      'badSuite',
    );
  }
  if (typeof spec.id !== 'string' || spec.id.length === 0) {
    throw new AssertionDriftError(
      `Assertion spec at index ${index} has no id, and a verdict that cannot be tied to an assertion cannot be acted on.`,
      'badSuite',
    );
  }
  const where = `Assertion ${JSON.stringify(spec.id)}`;
  const assertion: {
    id: string;
    extract: (output: string) => Extraction;
    check: (value: string) => boolean;
    normalize?: (value: string) => string;
    description?: string;
  } = {
    id: spec.id,
    extract: compileExtract(spec.extract, where),
    check: compileCheck(spec.check, where),
  };
  if (spec.normalize !== undefined) assertion.normalize = compileNormalize(spec.normalize, where);
  if (typeof spec.description === 'string') assertion.description = spec.description;
  return assertion;
}

function compileExtract(spec: ExtractSpec, where: string): (output: string) => Extraction {
  if (typeof spec !== 'object' || spec === null || typeof spec.type !== 'string') {
    throw new AssertionDriftError(
      `${where} has no extract, so there is nothing to say where the judged value lives in the output. Use one of lineValue, jsonField, firstMatch or wholeOutput.`,
      'badSuite',
    );
  }
  switch (spec.type) {
    case 'lineValue':
      requireString(spec.label, `${where}: lineValue needs a string "label"`);
      return lineValue(spec.label);
    case 'jsonField':
      requireString(spec.path, `${where}: jsonField needs a string "path"`);
      return jsonField(spec.path);
    case 'firstMatch': {
      requireString(spec.pattern, `${where}: firstMatch needs a string "pattern"`);
      const pattern = buildRegExp(spec.pattern, spec.flags, where);
      return spec.group === undefined ? firstMatch(pattern) : firstMatch(pattern, spec.group);
    }
    case 'wholeOutput':
      return (output) => {
        const trimmed = output.trim();
        return trimmed.length === 0
          ? { bound: false, reason: 'empty-output' }
          : { bound: true, value: trimmed };
      };
    default:
      throw new AssertionDriftError(
        `${where} names the extract type ${JSON.stringify((spec as { type: unknown }).type)}, which does not exist. Use one of lineValue, jsonField, firstMatch or wholeOutput.`,
        'badSuite',
      );
  }
}

function compileCheck(spec: CheckSpec, where: string): (value: string) => boolean {
  if (typeof spec !== 'object' || spec === null || typeof spec.type !== 'string') {
    throw new AssertionDriftError(
      `${where} has no check, so a bound value would have nothing to be judged against. Use one of equals, contains, icontains, starts-with, regex, contains-any or contains-all.`,
      'badSuite',
    );
  }
  if (spec.not !== undefined && typeof spec.not !== 'boolean') {
    throw new AssertionDriftError(`${where}: "not" must be true or false.`, 'badSuite');
  }
  const positive = compilePositiveCheck(spec, where);
  return spec.not === true ? (value) => !positive(value) : positive;
}

function compilePositiveCheck(spec: CheckSpec, where: string): (value: string) => boolean {
  switch (spec.type) {
    case 'equals':
    case 'contains':
    case 'icontains':
    case 'starts-with': {
      const expected = spec.value;
      requireString(expected, `${where}: ${spec.type} needs a string "value"`);
      if (spec.type === 'equals') return (value) => value === expected;
      if (spec.type === 'contains') return (value) => value.includes(expected);
      if (spec.type === 'starts-with') return (value) => value.startsWith(expected);
      const lowered = expected.toLowerCase();
      return (value) => value.toLowerCase().includes(lowered);
    }
    case 'regex': {
      requireString(spec.pattern, `${where}: regex needs a string "pattern"`);
      // The g and y flags make test() stateful through lastIndex, so the
      // same value would pass on one row and fail on the next.
      const flags = (spec.flags ?? '').replace(/[gy]/g, '');
      const pattern = buildRegExp(spec.pattern, flags, where);
      return (value) => pattern.test(value);
    }
    case 'contains-any':
    case 'contains-all': {
      const values = spec.values;
      if (
        !Array.isArray(values) ||
        values.length === 0 ||
        values.some((entry) => typeof entry !== 'string')
      ) {
        throw new AssertionDriftError(
          `${where}: ${spec.type} needs a non empty "values" array of strings. An empty list would make contains-all pass on everything and contains-any pass on nothing.`,
          'badSuite',
        );
      }
      return spec.type === 'contains-any'
        ? (value) => values.some((entry) => value.includes(entry))
        : (value) => values.every((entry) => value.includes(entry));
    }
    default:
      throw new AssertionDriftError(
        `${where} names the check type ${JSON.stringify((spec as { type: unknown }).type)}, which does not exist. Use one of equals, contains, icontains, starts-with, regex, contains-any or contains-all.`,
        'badSuite',
      );
  }
}

function compileNormalize(
  spec: NormalizeStep | readonly NormalizeStep[],
  where: string,
): (value: string) => string {
  const steps = typeof spec === 'string' ? [spec] : spec;
  if (!Array.isArray(steps)) {
    throw new AssertionDriftError(
      `${where}: normalize must be a step name or an array of step names (${Object.keys(NORMALIZERS).join(', ')}).`,
      'badSuite',
    );
  }
  const functions = steps.map((step: unknown) => {
    if (typeof step !== 'string' || !Object.prototype.hasOwnProperty.call(NORMALIZERS, step)) {
      throw new AssertionDriftError(
        `${where} names the normalize step ${JSON.stringify(step)}, which does not exist. Use any of ${Object.keys(NORMALIZERS).join(', ')}.`,
        'badSuite',
      );
    }
    return NORMALIZERS[step as NormalizeStep];
  });
  return (value) => functions.reduce((current, step) => step(current), value);
}

function buildRegExp(pattern: string, flags: string | undefined, where: string): RegExp {
  if (flags !== undefined && typeof flags !== 'string') {
    throw new AssertionDriftError(`${where}: regex "flags" must be a string.`, 'badSuite');
  }
  try {
    return new RegExp(pattern, flags);
  } catch (cause) {
    throw new AssertionDriftError(
      `${where} has a pattern that is not a valid regular expression (${JSON.stringify(pattern)}${
        flags ? ` with flags ${JSON.stringify(flags)}` : ''
      }). ${cause instanceof Error ? cause.message : String(cause)}`,
      'badSuite',
    );
  }
}

function requireString(value: unknown, message: string): asserts value is string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new AssertionDriftError(`${message}.`, 'badSuite');
  }
}
