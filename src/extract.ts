import {
  AssertionDriftError,
  type Assertion,
  type CellResult,
  type Extraction,
  type OutputDescription,
  type OutputShape,
} from './types.js';

/**
 * Structural fingerprinting and assertion execution.
 *
 * The fingerprint answers one question: could an extractor written against
 * output A possibly still find its target in output B? That is a question
 * about structure, not about content, so the fingerprint deliberately
 * throws away every value and keeps every key.
 */

const MAX_FINGERPRINT_KEYS = 12;

function keyList(keys: readonly string[]): string {
  const sorted = [...keys].sort();
  if (sorted.length <= MAX_FINGERPRINT_KEYS) return sorted.join(',');
  const head = sorted.slice(0, MAX_FINGERPRINT_KEYS).join(',');
  return `${head},+${sorted.length - MAX_FINGERPRINT_KEYS}`;
}

const KEYED_LINE = /^\s*[A-Za-z][A-Za-z0-9 _.-]*\s*:\s*\S/;

function keyedLineLabels(lines: readonly string[]): string[] | null {
  const labels: string[] = [];
  for (const line of lines) {
    if (line.trim().length === 0) continue;
    if (!KEYED_LINE.test(line)) return null;
    const colon = line.indexOf(':');
    labels.push(line.slice(0, colon).trim().toLowerCase());
  }
  return labels.length > 0 ? labels : null;
}

/**
 * Classifies one raw output structurally.
 *
 * The classification is conservative on purpose. Anything that is not
 * confidently one of the machine readable shapes lands in 'prose', which
 * the rest of the module treats as "we learned nothing here". An eager
 * classifier that guessed would produce confident migration reports built
 * on nothing, and a confident wrong answer is the failure mode this whole
 * library is arguing against.
 */
export function describeOutput(output: string): OutputDescription {
  const trimmed = output.trim();
  if (trimmed.length === 0) return { shape: 'empty', fingerprint: 'empty' };

  // Checked before JSON, because a fenced block holding JSON is a
  // different extraction problem than bare JSON: every offset moves and
  // JSON.parse on the raw output fails.
  if (trimmed.startsWith('```')) {
    const firstLineEnd = trimmed.indexOf('\n');
    const info =
      firstLineEnd === -1
        ? trimmed.slice(3).trim()
        : trimmed.slice(3, firstLineEnd).trim();
    return {
      shape: 'fenced',
      fingerprint: `fenced:${info.toLowerCase() || 'none'}`,
    };
  }

  if (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    let parsed: unknown;
    let ok = true;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      ok = false;
    }
    if (ok) {
      if (Array.isArray(parsed)) {
        return { shape: 'json-array', fingerprint: 'json-array' };
      }
      if (typeof parsed === 'object' && parsed !== null) {
        return {
          shape: 'json-object',
          fingerprint: `json-object{${keyList(Object.keys(parsed))}}`,
        };
      }
    }
  }

  const labels = keyedLineLabels(trimmed.split(/\r?\n/));
  if (labels !== null) {
    return { shape: 'keyed-lines', fingerprint: `keyed-lines{${keyList(labels)}}` };
  }

  return { shape: 'prose', fingerprint: 'prose' };
}

/**
 * Extractor for `Label: value` lines.
 *
 * Two matching lines that carry different values return 'ambiguous'
 * rather than the first one. Taking the first is the kind of decision
 * that is right in the sample you tested and wrong in the row that
 * matters, and it hides that the model emitted two answers.
 */
export function lineValue(label: string): (output: string) => Extraction {
  const wanted = label.trim().toLowerCase();
  if (wanted.length === 0) {
    throw new AssertionDriftError(
      'lineValue was given an empty label, so it would match no line at all and every case would report as unbound. Pass the label text that precedes the colon in the output, for example lineValue("Answer").',
      'badSuite',
    );
  }
  return (output) => {
    if (output.trim().length === 0) return { bound: false, reason: 'empty-output' };
    const hits: string[] = [];
    for (const line of output.split(/\r?\n/)) {
      const colon = line.indexOf(':');
      if (colon < 0) continue;
      if (line.slice(0, colon).trim().toLowerCase() !== wanted) continue;
      hits.push(line.slice(colon + 1).trim());
    }
    const first = hits[0];
    if (first === undefined) return { bound: false, reason: 'no-match' };
    if (new Set(hits).size > 1) return { bound: false, reason: 'ambiguous' };
    return { bound: true, value: first };
  };
}

/**
 * Extractor for a dot separated path into a JSON object.
 *
 * A path that lands on an object or an array returns 'wrong-type' rather
 * than a serialization of it. Stringifying would hand `check` a value
 * whose text depends on key order, which is a format dependency smuggled
 * in through the back door.
 */
export function jsonField(path: string): (output: string) => Extraction {
  const segments = path.split('.').filter((segment) => segment.length > 0);
  if (segments.length === 0) {
    throw new AssertionDriftError(
      'jsonField was given an empty path, so it has no field to look up and would report every case as unbound. Pass a dot separated path into the JSON body, for example jsonField("result.answer").',
      'badSuite',
    );
  }
  return (output) => {
    const trimmed = output.trim();
    if (trimmed.length === 0) return { bound: false, reason: 'empty-output' };
    let cursor: unknown;
    try {
      cursor = JSON.parse(trimmed);
    } catch {
      return { bound: false, reason: 'no-match' };
    }
    for (const segment of segments) {
      if (typeof cursor !== 'object' || cursor === null || Array.isArray(cursor)) {
        return { bound: false, reason: 'no-match' };
      }
      if (!Object.prototype.hasOwnProperty.call(cursor, segment)) {
        return { bound: false, reason: 'no-match' };
      }
      cursor = (cursor as Record<string, unknown>)[segment];
    }
    if (typeof cursor === 'string') return { bound: true, value: cursor };
    if (typeof cursor === 'number' || typeof cursor === 'boolean') {
      return { bound: true, value: String(cursor) };
    }
    return { bound: false, reason: 'wrong-type' };
  };
}

/**
 * Extractor for the first match of a regular expression.
 *
 * Global and sticky patterns are refused at construction time. A regex
 * carrying the g or y flag keeps `lastIndex` between calls, so the same
 * assertion applied to the same output returns a match or no match
 * depending on how many rows ran before it. That turns the whole report
 * into a function of iteration order, and the failure looks exactly like
 * a format change, which is the one thing this module must never confuse.
 */
export function firstMatch(pattern: RegExp, group = 1): (output: string) => Extraction {
  if (pattern.global || pattern.sticky) {
    throw new AssertionDriftError(
      `The pattern ${pattern.toString()} carries the g or y flag, and a stateful regex returns different results for identical inputs depending on how many times it has already been called, which would make this report depend on iteration order. Remove the g and y flags, since firstMatch only ever needs the first match.`,
      'badSuite',
    );
  }
  if (!Number.isInteger(group) || group < 0) {
    throw new AssertionDriftError(
      `firstMatch was asked for capture group ${String(group)}, which is not a non negative integer and can never be produced by a match. Pass 0 for the whole match or the one based index of the capture group you want.`,
      'badSuite',
    );
  }
  return (output) => {
    if (output.trim().length === 0) return { bound: false, reason: 'empty-output' };
    const match = pattern.exec(output);
    if (match === null) return { bound: false, reason: 'no-match' };
    const captured = match[group];
    if (captured === undefined) return { bound: false, reason: 'no-match' };
    return { bound: true, value: captured };
  };
}

function isExtraction(value: unknown): value is Extraction {
  if (typeof value !== 'object' || value === null) return false;
  const bound = (value as { bound?: unknown }).bound;
  if (bound === true) return typeof (value as { value?: unknown }).value === 'string';
  if (bound === false) return typeof (value as { reason?: unknown }).reason === 'string';
  return false;
}

/**
 * Runs one assertion against one raw output.
 *
 * Three deliberate decisions live here.
 *
 * AN EXTRACTOR THAT THROWS IS UNBOUND, NOT AN ERROR. A regex written for
 * a text answer line that hits a JSON blob and dereferences null is the
 * ordinary shape of format drift. The typical harness catches it, logs
 * it, and drops the row, which is precisely how the pass rate rises. Here
 * it becomes a first class unbound outcome that stays in the accounting.
 *
 * A CHECK THAT THROWS STOPS EVERYTHING. Once the value is in hand, a
 * throwing comparator has produced no judgement. Recording it as a
 * failure invents a verdict the check never reached, and recording it as
 * a skip removes the row from the denominator. Both are lies, so the run
 * stops and names the assertion.
 *
 * A MALFORMED EXTRACTION STOPS EVERYTHING. Guessing at an extractor that
 * returned undefined or a bare string would make its author's bug look
 * like the model's format change.
 */
export function runCell(assertion: Assertion, output: string): CellResult {
  let extraction: unknown;
  try {
    extraction = assertion.extract(output);
  } catch {
    return { outcome: 'unbound', value: null, unboundReason: 'extractor-threw' };
  }

  if (!isExtraction(extraction)) {
    throw new AssertionDriftError(
      `The extractor for assertion ${JSON.stringify(assertion.id)} returned ${describeValue(extraction)} instead of an Extraction, so there is no way to tell whether it found a value or not, and guessing would make a bug in the extractor look like a format change in the model. Return { bound: true, value } or { bound: false, reason }.`,
      'badExtractor',
    );
  }

  if (!extraction.bound) {
    return { outcome: 'unbound', value: null, unboundReason: extraction.reason };
  }

  let value = extraction.value;
  if (assertion.normalize !== undefined) {
    let normalized: unknown;
    try {
      normalized = assertion.normalize(value);
    } catch (cause) {
      throw new AssertionDriftError(
        `The normalize function for assertion ${JSON.stringify(assertion.id)} threw on the extracted value ${JSON.stringify(value)}, so the value that check and the probe comparison would have used does not exist, and continuing would compare two different things. Fix normalize so it is total over whatever extract can return. Underlying error: ${errorText(cause)}`,
        'badCheck',
      );
    }
    if (typeof normalized !== 'string') {
      throw new AssertionDriftError(
        `The normalize function for assertion ${JSON.stringify(assertion.id)} returned ${describeValue(normalized)} instead of a string, and a non string cannot be handed to check or compared across a format probe. Return a string from normalize.`,
        'badCheck',
      );
    }
    value = normalized;
  }

  let verdict: unknown;
  try {
    verdict = assertion.check(value);
  } catch (cause) {
    throw new AssertionDriftError(
      `The check for assertion ${JSON.stringify(assertion.id)} threw on the value ${JSON.stringify(value)}, which means it reached no verdict at all. Counting that as a failure would invent a verdict, and counting it as a skip would quietly shrink the denominator, so the run stops instead. Make check total over every value extract can return. Underlying error: ${errorText(cause)}`,
      'badCheck',
    );
  }
  if (typeof verdict !== 'boolean') {
    throw new AssertionDriftError(
      `The check for assertion ${JSON.stringify(assertion.id)} returned ${describeValue(verdict)} instead of a boolean, and coercing it would turn an empty string or a zero into a silent failure. Return true or false.`,
      'badCheck',
    );
  }

  return { outcome: verdict ? 'pass' : 'fail', value, unboundReason: null };
}

function describeValue(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'string') return `the string ${JSON.stringify(value)}`;
  if (typeof value === 'object') return `an object without the expected fields`;
  return `${typeof value} ${String(value)}`;
}

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
