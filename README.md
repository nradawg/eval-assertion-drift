# eval-assertion-drift

Decide which of your existing eval assertions still measure the same thing after a version bump, and refuse to print one pass rate when they do not.

```ts
import { analyzeDrift, lineValue, requireComparable } from 'eval-assertion-drift';

const report = analyzeDrift({
  suite: [
    { id: 'answer-is-paris', extract: lineValue('Answer'), check: (v) => v === 'paris' },
  ],
  cases,                       // [{ id, baseline: rawV1Output, candidate: rawV2Output }]
  probes: [                    // one known answer, rendered the way each version renders it
    { id: 'p-text-to-json', baselineRendering: 'Answer: rome', candidateRendering: '{"answer": "rome"}' },
  ],
});

report.verdict.comparable;     // false
report.naiveArtifact.summary;  // "Dropping unbound rows from the denominator turns a real
                               //  regression into a reported improvement: ..."
requireComparable(report);     // throws, with the per assertion reasons
```

## The comparison you want to make is the one the version bump invalidated

Rerun the suite against v2 and diff the pass rates. Here is what that does.

The v1 assertions pull the answer out with a regex over a plain text answer line. v2 emits JSON. The regex now matches nothing, so extraction returns null. The runner does the reasonable looking thing and records those rows as skipped rather than failed, which takes them out of the denominator. The pass rate climbs from 0.82 to 0.91 while real accuracy fell to 0.56.

Every assertion executed. Nothing errored. The release note claims nine points of improvement and every artifact in the pipeline agrees with it.

Nothing you do inside that comparison fixes it. The two numbers are computed over different populations of rows, so their difference is not a measurement of the model. It is a measurement of your extractors.

## Binding and judging are two different jobs

An assertion has always been doing two things, and a harness that collapses them into one boolean cannot see this failure.

**Binding** finds the judged value inside raw output. It is coupled to the output **format**.
**Judging** decides whether that value is right. It is coupled to the model's **behavior**.

So running an assertion here produces a three way outcome: `pass`, `fail`, or `unbound`. An unbound row is never silently dropped and never quietly recoded as a failure. It stays in the accounting under its own name, with a reason (`no-match`, `wrong-type`, `ambiguous`, `empty-output`, `extractor-threw`).

An extractor that **throws** is unbound rather than an error. A regex written for a text answer line that hits a JSON blob and dereferences null is the ordinary shape of format drift, and the typical harness catches it, logs it, and drops the row. That is exactly how the pass rate rises.

A check that **throws** stops the whole run. Once the value is in hand, a throwing comparator has reached no verdict at all. Recording it as a failure invents one, and recording it as a skip shrinks the denominator. Both are lies, so the run halts and names the assertion.

## Two kinds of evidence, and "it ran without erroring" is not one of them

**Binding drift, from your real cases.** If an assertion reaches a different set of cases in each version, its two rates are over different populations. That catches the loud break, where the answer line became JSON and the regex now finds nothing. It catches the reverse direction too: an assertion that was dead on v1 and binds on v2 is not an improvement, it is a new measurement wearing an old id.

**Format probes, a control group.** One known answer, rendered the way each version renders it. Because the meaning is held fixed by construction, any difference in what an assertion does across the pair was caused by the format and by nothing else.

Probes exist because binding drift cannot catch the quiet break. Consider an extractor that takes everything after the first colon. On `Answer: paris` it yields `paris`. On `{"answer": "paris"}` it yields `"paris"}`. It binds on both, so there is no drift, and it now fails every row. In your real cases that is indistinguishable from the model getting worse, which is precisely the conclusion you were trying to reach. Against a probe it is unambiguous.

Three details in the probe machinery matter more than they look:

- **An assertion that binds on neither rendering has proven nothing.** The two results are identical, so a naive comparison scores it as agreement and certifies the assertion as format independent. It is recorded as `probe-inert`, which is no evidence at all.
- **Matching verdicts with different extracted text is still coupling.** `probe-value-drift`. The check tolerating both strings today is a fact about the check, not about the extractor. Declare the difference meaningless with `normalize` if it is, or fix the extractor.
- **A probe only proves things about the transition it exercises.** Structural transitions are keyed on a fingerprint that includes top level JSON keys and keyed line labels, so renaming `answer` to `final_answer` is a different transition from plain text becoming JSON, and a probe for one says nothing about the other. Probes that exercise a transition your cases do not contain are reported as `offTargetProbeIds`.

Two byte identical renderings are rejected at validation time rather than warned about. Every assertion trivially agrees on such a probe, so it would certify the whole suite while testing nothing. A probe that cannot fail is worse than no probe.

## The refusal

Each assertion lands in one of four buckets: `stable` (proven to survive the bump), `format-coupled` (proven not to), `vacuous` (bound on neither side, so it measured nothing before or after), and `indeterminate`.

`indeterminate` is the one people argue with. It does not mean the assertion looks a bit odd. It means the output structure changed underneath an assertion and nothing in the suite establishes whether the extractor followed the change or was left reading a stale location. A number published under that condition is the original bug, and publishing it with a warning attached is the original bug with a paper trail.

So `verdict.comparable` is `false` whenever any assertion is coupled or indeterminate, and the refusing verdict carries no `delta` field to read by accident. `requireComparable(report)` throws and names the assertions.

Three populations are reported, because the gap between them is the finding:

| | denominator | what it is |
|---|---|---|
| `naive` | bound rows only | what your harness prints today, and why it is wrong |
| `strict` | all rows, unbound counted as failures | defensible as a gate, but it charges the model for your extractor |
| `comparable` | stable assertions, cells bound on both sides | identical on both sides by construction, or absent |

`naiveArtifact` names the distortion in a sentence you can paste into a release thread, including the row count that left the denominator. Any nonzero `denominatorDrift` means the naive rates were never a comparison, whichever direction they moved.

Rates are `null` when the denominator is zero. Not `0`, which makes "we measured nothing" look identical to "everything failed", and not `NaN`, which compares false against every threshold and therefore slides through a regression gate untouched.

`pairRuns` refuses to intersect two run logs. A case that appears in one run and not the other is usually a crash or a timeout, and dropping it removes a row from the denominator in exactly the way an unbound extraction does.

## In CI, from a JSON file

A suite written as functions cannot be handed to a pipeline step, so there is a declarative form and a command that exits on the verdict.

```bash
npx eval-assertion-drift suite.json --baseline run-v1.jsonl --candidate run-v2.jsonl
```

```json
{
  "suite": [
    {
      "id": "answer-is-capital",
      "extract": { "type": "lineValue", "label": "Answer" },
      "check": { "type": "regex", "pattern": "^(paris|rome|madrid)$" },
      "normalize": ["trim", "lowercase"]
    }
  ],
  "probes": [
    { "id": "text-to-json", "baselineRendering": "Answer: rome", "candidateRendering": "{\"answer\": \"rome\"}" }
  ]
}
```

The run logs are a JSON array or JSONL of `{ "caseId", "output" }`, paired by `pairRuns`, so a case missing from one side stops the run instead of leaving the denominator. Inline `"cases"` in the spec work too, and `-` reads the spec from standard input.

| exit | meaning |
|---|---|
| `0` | one comparable pass rate exists, and it cleared `--min-delta` if you gave one |
| `1` | the comparison was refused, or the comparable delta fell below `--min-delta` |
| `2` | the input could not be analyzed: bad JSON, a misspelled check type, mismatched runs |

`2` is separate from `1` on purpose. A gate that reports a typo in the spec with the same code as a refused comparison teaches people to rerun it until it goes away. `--min-delta` is only ever consulted on the comparable population, so no threshold can turn a refusal into a pass. `--json` prints the full `DriftReport` with the exit code attached.

The spec keeps binding and judging as separate fields, for the same reason the types do.

| `extract.type` | fields | |
|---|---|---|
| `lineValue` | `label` | same as `lineValue(label)` |
| `jsonField` | `path` | same as `jsonField(path)` |
| `firstMatch` | `pattern`, `flags`, `group` | same as `firstMatch(new RegExp(pattern, flags), group)` |
| `wholeOutput` | | the trimmed output is the judged value |

`check.type` is one of `equals`, `contains`, `icontains`, `starts-with` (with `value`), `regex` (with `pattern`, `flags`), `contains-any`, `contains-all` (with `values`). Any of them takes `"not": true`. The names follow promptfoo's deterministic assertions, so a suite that already says `icontains` does not need translating. `normalize` is a list drawn from `trim`, `lowercase`, `collapse-whitespace`, `strip-quotes`.

`wholeOutput` is how an assertion over the entire response is written, and it is worth knowing what the library says about one. It binds on anything non empty, so it never shows binding drift, and against a probe it extracts different text from each rendering. It is reported as `format-coupled` unless `normalize` makes the two renderings equal. That is the correct reading of `contains` over raw output: it is coupled to everything in the output at once.

The same compiler is exported for use from code:

```ts
import { analyzeDrift, compileSuite } from 'eval-assertion-drift';

const report = analyzeDrift({ suite: compileSuite(spec.suite), cases, probes: spec.probes });
```

`examples/` holds a spec that is refused (plain text became JSON, naive rate up, strict rate down) and a pair of JSONL run logs that pass.

```bash
npm run build
node dist/cli.js examples/text-to-json.spec.json                # exit 1
node dist/cli.js examples/json-to-json.spec.json \
  --baseline examples/run-v1.jsonl --candidate examples/run-v2.jsonl   # exit 0
```

## Known limitations

**A probe is only as good as its premise.** Nothing here can verify that your two renderings mean the same thing. If they do not, every conclusion drawn from that probe is wrong, and it will be wrong confidently. Keep probes short and hand written.

**`prose` is a black hole.** The fingerprint is deliberately conservative: any output that is not confidently JSON, a fenced block, or fully keyed lines is classified as `prose`. Two completely different free text formats both fingerprint as `prose`, so no migration is detected between them and an unprobed assertion over that change will be called `stable` on the basis of `no-format-change`. If your outputs are prose, supply probes anyway.

**Keyed lines are all or nothing.** One trailing sentence after `Answer: paris` drops the whole output to `prose`. That is safe in the sense that it never invents a migration, and lossy in the sense that it can miss one.

**Fine grained fingerprints can be noisy.** An optional field that v2 emits on some rows and not others produces several distinct transitions, and each needs its own probe before the affected assertions leave `indeterminate`. That is strictly correct and can be tedious on a suite with heterogeneous output.

**Stability is a property of this comparison, not of the assertion.** A `stable` verdict says an assertion survived the specific transitions present in these cases. It carries no promise about the next bump.

**Nothing here judges whether your assertions are good.** An assertion that is format independent and also measures the wrong thing is reported as `stable`.

## Test

```bash
npm install
npm test   # 153 tests: binding drift, probe controls, denominator drift, malformed input, declarative specs, CLI exit codes
```

## License

MIT
