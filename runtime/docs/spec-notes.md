# Spec notes: gaps and interpretations

## Semantics 1.4: nested link declarations

`collection.links` keys are field references (Chapter 07), so `cards[].record`
and `blockedBy[].uid` declare links as much as `assignee` does. Up to 1.3 the
core looked the whole key up as a top-level name and ignored nested ones. They
now take part in `file.links`, backlinks, `validate_exists`, `target_type`,
queries and rename rewriting. Undeclared nested wikilinks are still not links
(Chapter 08). Results name the declared reference as the `field`; a validation
issue gives the exact JSON Pointer.

Minor bump: entries carry the rewritten documents and replicas apply them as
recorded. A 1.3 writer that renames a record leaves nested links to it alone,
as it did before. The link index is rebuilt once (derived data version 3).

## Stable 0.3.0 and semantics 1.3

The 1.3 registry entry implements mdbase 0.3.0, with fixtures pinned to
`mdbase-dev/mdbase-spec` merge commit
`0f10c9eed906adf8312a33e91baa6e51744f6a03` (PR #69). See
[the conformance audit](spec-0.3.0-conformance.md) for measured coverage and
the explicit unsupported optional-profile cases. The rc notes below are
historical context, not overrides of stable text.

Chapter 10 now rejects nondeterministic type match expressions at load with
`nondeterministic_match` errors; invalid types do not participate in membership.
That includes clock and external-record dependencies and, without configured
`settings.timezone`, calls that depend on the effective timezone. Matching uses
only the collection's configured timezone, never the invocation clock or zone.
Timezone-independent `date(string)` and timestamp accessors with UTC defaults
or explicit zones remain valid. Macro bindings and indexed file dependencies
are included in dependency analysis.

This is a minor semantics bump, 1.2 to 1.3: old and new writers may interleave
because entries carry their resolved planner results and replicas apply those
recorded results. V7 path rules, path-key folding, request validity and wire
formats are unchanged. Only the current semantics has a planner; no legacy
planner or compatibility branch is added. Existing determinism goldens remain
unchanged unless their recorded replay results actually change.

Queries bind one immutable context candidate as reserved `this`, or null without
context. Executors hydrate it once by its record path and preserve its origin
for relative links. A missing context is rejected even on an empty candidate
set. Discovered path-key collisions retain every record and warn for each
member; normal uniqueness diagnostics remain independent.

## Historical release-candidate notes

**Errata.** A provisional rc.5 errata branch for mdbase-spec covers N1, N9,
N15, N16, N18, N19, N20, N21, N26, N29, N32, N33, N34 and N37. The core
already follows it; for N21 the errata changed the rule, and the core now
follows the new one. Notes stay here until the errata merge.

Status: maintained alongside `mdbn-core`. Each note names the spec text (rc.5
draft, branch `spec/v0.3.0-rc.5-draft`), what is ambiguous or where the
executable model (`scripts/concurrent_edits_model.py`) disagrees with the prose,
and what the core does. Where the model and the prose disagree, the core follows
the prose, as the model's own docstring says. Items marked **(spec change?)**
probably deserve normative text before 0.3.0 stable.

## The rc.6 draft

The vendored fixtures come from the rc.6 draft on mdbase-spec `main`
(mdbase-spec #68), which moves text without changing most rules:

- Chapter 12A is gone. Record identity is in Chapter 03, writer format
  fidelity in Chapter 12, and three-way merge and move detection in the
  companion profile `concurrent-edits/0.1`. "12A" in the notes below and in
  code comments means those places.
- Claim profile ids changed: `merge` is `merge/0.1`, move detection left
  `watch` for `move_detection/0.1`, `type_packs` is `type_packs/0.1`, and
  `path_equivalence` moved from `core_read` to `collection_semantics`.
- The regex profile and the merge line alignment are defined in the spec's
  own text, without naming `regex-lite` or the executable model. The alignment
  it defines is the one in N20.

rc.6 also defines eight rules that tools had to guess. The core already
followed six of them (the `slugify` steps, link targets compared by path key,
the closing frontmatter delimiter, Markdown link destinations, the create
write order with its provisional membership path, and the `order_by` kind
order; the path tie-break is under "Query ordering" below). It changed for the
other two:

- **Inline tags and code (chapter 08).** `links::parse_tags` used a simpler
  rule than `links::parse_body` for code: any line starting with three
  backticks or tildes toggled a fence, and every backtick toggled inline code.
  Both now read the body through one scanner, so a tag is skipped exactly
  where a link is: fences close only on a run of the same character at least
  as long as the opening one, inline code ends at the next run of the same
  length, and a backslash makes the next character ordinary text.
- **`path_value_normalized` (chapter 07).** See the next section.

## Path-stored fields (rc.6, chapters 07/12)

The canonical persisted-value boundary is `Catalog::record_values`: decide
membership from physical frontmatter and path first, then overlay decoded values.
`effective_values` layers read defaults afterward. Physical frontmatter/document
bytes remain distinct. Query `raw` means persisted logical values, so it includes
path values but not read defaults. Client RecordView.frontmatter likewise exposes
persisted logical values (SDK observed bases must see them); the document and
parser's frontmatter remain the exact physical representation. Validation,
uniqueness, link indexing, CEL and contract views use this same boundary. External observations never sanitize,
relocate or remove duplicate YAML keys; decoding wins and reports a warning.

Create lifecycle runs before final pattern derivation even for patterns without
stored fields. For a non-storing pattern that can already derive from the request,
a provisional path is used only to freeze membership, preserving on_create for
path-only matched types. If values are not available until lifecycle, membership
uses the explicit input and selected type instead; the final path is still derived
after lifecycle and checked for membership. Storing patterns never derive a
provisional path. Explicit create paths supply missing stored values without
normalizing decoded text. Only request/document assignments and values changed by
lifecycle are normalized. If a supplied normalized value disagrees with an explicit
create path, reject `invalid_request` with `path_value_mismatch`, rather than
silently losing an assignment. Unrelated writes leave even non-decoding paths
unchanged; stored updates replace only changed fields' spans (falling back to
whole-pattern derivation only when an assigned value changes on a non-matching
path). Engine assignments must round-trip through shortest-first decoding, or fail
with `path_value_invalid` and the field. Portable device-name checks apply to
the resulting segment, not an isolated placeholder value.
Update/document moves preserve frozen type membership; rename instead checks
decodability against target membership. Resurrect collision allocation happens
after assignment validation: acknowledged creates and moves take the Chapter 02
suffix, whose decoded value may differ from the original assignment. A stale
stored-field base in resurrection merges and reports conflicts instead of skipping
the whole write.
API document replacements assign supplied stored keys but do not rewrite links
(the document intent has no update_refs option).
API document stored-key assignments are projected to path versions before the
three-way merge, so concurrent assignments use path conflicts, not YAML-field
conflicts; final lifecycle still runs before admission/derivation and can supply
or replace initially unencodable values. Reference rewrites use the same storage
rules, including moving a referring record when its link field is path-stored.
If rewriting a self-reference would demand a different primary path from the
explicitly assigned target, reject `type_conflict` instead of losing either assignment.
A stored field is written either plain or formatted; a mix, or formatted
occurrences that together lack YYYY, MM or DD, is `invalid_type` at load (spec 07),
so every decodable date names all three components. Normalization is idempotent:
whitespace becomes a space, the listed characters are removed, runs of spaces
collapse, then edge dots and spaces are trimmed.

When normalization changes a value that an `api` create, update or document
write set, or that lifecycle set during it, the plan carries a
`path_value_normalized` warning with the field and `details.written` /
`details.stored`. It is reported at submit at every validation level, `off`
included, because it is not a validation issue. Replays at head, external
observations, resurrection and reference rewrites report nothing: none of them
has a caller to tell. An update whose value normalizes to the current one
changes nothing and still reports the warning. A document write normalizes
its stored keys when it projects them to a path version, before the merge, so
that value is reported when it is still the record's value after merge and
lifecycle.

SEM advances from [1,1] to [1,2], a minor. A major would ratchet every log on its
first entry from a new build, whether or not the collection uses path storage, and
void all older writers' entries. Collections that declare no stored fields plan as
before apart from the lifecycle/path order on create. In a collection that does, an
older planner ignores path storage: a stored field it writes lands in frontmatter,
where the path value wins with `path_field_in_frontmatter`. Historical [1,0]/[1,1]
rows remain registered; the query projection identity advances to 2 so existing
materializations rebuild.

## Query ordering (chapter 11)

Core's value comparator is the spec's: boolean, exact number, explicitly
schema-typed date/date-time, text, list, map, then missing/null. `false < true`,
numbers compare by exact value, temporals by instant, text by code point, lists
and maps by length. DESC reverses the whole value order, so null sorts first.
Plain strings are not guessed to be dates; invalid declared temporal strings
remain text.

When every order term compares equal, the final tie-break is ascending
`file.path` in code-point order, in both ASC and DESC queries, as the spec
requires. Record IDs take no part in the order. The oracle, the top-k heap, the
SQL field index and keyset positions all end in the path; key version 2 and
store schema 2 replace the earlier ID tie-break, so field indexes rebuild once.
A rename moves a record among its ties.

## YAML profile (chapter 03)

**N1. Scalar resolution schema is unspecified. (spec change?)** Chapter 03 asks
for "a safe YAML parser" and says common scalar forms SHOULD be normalized into
the JSON data model, but does not say which YAML schema resolves plain scalars.
YAML 1.1 and 1.2 disagree on `yes`/`no`/`on`/`off`, `0777`, `1_000`, `1:20`
and timestamps. The model uses PyYAML's YAML 1.1 safe loader with timestamps
removed, so for the model `yes` is `true` and `0777` is 511.
*Core:* the YAML 1.2 core schema (null, booleans in three spellings, decimal /
`0o` / `0x` integers, decimal floats); everything else, timestamps included, is
a string. No fixture depends on the difference. When the writer has no previous
style to keep, it quotes strings that a YAML 1.1 tool would read differently
(`"yes"`, `"2026-10-01"`), so other tools read the same value.

**N2. Non-JSON scalars.** Chapter 03 says NaN, infinities and similar values
"MUST be handled by the mdbase YAML profile before schema validation or
rejected". *Core:* `.inf`, `.nan` and decimal numbers whose value is not a
finite `f64` (`1e999`) resolve to the string as written. Integers beyond `i64`
become the nearest float.

**N3. Duplicate keys.** Not mentioned. PyYAML (the model) keeps the last value
silently. *Core:* a duplicate key makes the YAML invalid
(`invalid_frontmatter`, reason `yaml_syntax`): silently dropping a value would
break "never silently discard", and an entry-based writer cannot patch a key
that has two entries.

**N4. Reason code for YAML syntax errors. (spec change?)** Chapter 03 defines
`details.reason: non_mapping_frontmatter` only. *Core:* `yaml_syntax` for
frontmatter that does not parse under the profile.

**N5. Constructs outside the profile.** *Core* reports these as YAML errors
rather than guessing: directives, more than one document, explicit keys (`? `),
collection or alias keys, anchors or tags on block mapping keys, tabs as
indentation, carriage returns not followed by a line feed, tags other than
`!`, `!!str`, `!!int`, `!!float`, `!!bool`, `!!null`, `!!seq`, `!!map`
("MUST NOT execute custom tags"). The YAML 1.1 merge key `<<` is an ordinary
key, as in YAML 1.2.

**N6. Non-string mapping keys.** JSON keys are strings; YAML keys need not be.
*Core:* a plain key is taken as written (`1:` is `"1"`, `null:` is `"null"`), a
quoted key by its value.

**N7. Resource limits. (spec change?)** None are specified. *Core:* nesting
depth at most 100 and alias expansion at most 100,000 value nodes per document
(alias bombs are rejected). Both limits are deterministic, so every replica
accepts and rejects the same files. A different engine with other limits could
disagree on pathological files.

**N8. Leniencies.** The core accepts a flow collection's closing bracket at the
start of a line at the parent's indentation (`tags: [a,\n]`), which YAML 1.2
forbids but js-yaml and PyYAML accept. A block scalar at the end of the input
without a final line break is clipped to no line break (the YAML spec and
PyYAML; yaml-rust2 adds one).

## Writer format fidelity (chapter 12A)

**N9. Which lines belong to an entry.** 12A: an entry is the key line "together
with every following line that belongs to that key's value", and blank and
comment lines at column 0 between entries belong to no entry. Unclear cases:
- *Indented comment lines directly after a value* (`tags:\n  - a\n  # about a`).
  *Core:* part of the entry (as in the model, which treats every indented line
  as a continuation). Blank lines between the value and such a comment go with
  it; trailing blank lines do not.
- *A column-0 comment inside a block sequence* (`tags:\n- a\n# c\n- b`). The
  model's line splitter ends the entry at `# c` and turns `- b` into an
  interstitial line, so re-emitting `tags` would leave a stray `- b`. *Core:*
  the entry runs to the end of its value as parsed, so `# c` and `- b` belong to
  it.

**N10. Frontmatter that is a flow mapping** (`---\n{a: 1, b: 2}\n---`). It has
no entries, so rules 1–5 cannot apply. *Core:* a write re-emits the whole
mapping in block style.

**N11. Entries tied by anchors and aliases.** Changing or removing an entry
that defines an anchor would change or break the entries that alias it. 12A
does not say what to do. *Core:* every write is verified by parsing it back;
entries whose value would change are re-emitted from their values (aliases are
expanded), and every other entry stays byte-identical.

**N12. Mixed line endings.** Rule 6 keeps "the line ending style". *Core:* the
style is that of the opening delimiter line (the first line ending of a YAML
document record or of a file without frontmatter). New and re-emitted entries
use it, and an entry copied from another version (rule 5) has its line endings
converted. The model uses `\r\n` if the source contains any.

For Markdown writes and creates, an empty mapping needs no block unless the
reader would consume a leading body character as the document BOM or read
part of the body as frontmatter (spec 03). In that case Core emits two
delimiter lines in the document's line ending before
the exact body. A closing delimiter at EOF likewise gains its line ending
before a nonempty body, including in a whole-block merge (N22).

**N13. A new key when there are no entries.** Rule 4 puts a new key after the
last entry. With no entries (only comments, or empty frontmatter) the model
inserts it at the start. *Core:* same.

**N14. Re-emitting a value whose kind changed.** Rule 3 covers a collection
that stays a collection. *Core:* when the kind changes (scalar to list, list to
map), the new value uses the default styles (lists of scalars in flow style,
other collections in block style), keeping the gap after `:` and the trailing
comment.

## Paths (chapters 02, 07)

**N15. Unicode version of path keys. (spec change?)** Path keys depend on NFC
and case-folding tables, and the spec does not pin a Unicode version. Unicode's
stability policies keep both stable for assigned characters, but a character
assigned in a later version can fold differently once both sides know it.
*Core:* NFC and full case folding from Unicode 17.0.0 (a test fails if the NFC
crate and the generated folding table disagree).

**N16. "JSON representation" of a float in a path pattern. (spec change?)**
Chapter 07 converts numbers with "their JSON representation", which differs
between serializers (`42.0` is `42.0` in Python and `42` in JavaScript; `1e21`
is `1e+21` or `1000000000000000000000`). *Core:* RFC 8785 (ECMAScript
`Number.prototype.toString`), so `42.0` gives `42`. The fixture uses an integer.

**N17. A malformed path pattern** (an unclosed `{`, or `{}`) is not covered.
*Core:* an error (`invalid_type`, since the type definition is at fault).

## Three-way merge (chapter 12A)

A local differential run (`scripts/diff-merge-model.py`) compares the core with
the executable model on 20,000 generated cases. Documents agree byte for byte
and conflicts agree exactly. The notes below cover cases outside that run.

**N18. Conflict order.** The suite README lists conflicts "in frontmatter key
order, then frontmatter, body, path"; the model puts a path conflict first.
*Core:* the README's order. "Frontmatter key order" is itself unspecified when
the versions order keys differently; the core (like the model) takes the first
version's keys, then keys only in the second, then keys only in the base.

**N19. A `type_conflict` between merge declarations during a merge.** Chapter
05 says conflicting collection behavior is detected "before applying the
affected behavior" and a write fails, but a merge of concurrent edits cannot
fail. The model raises an exception. *Core:* the field merges with the
`conflict` strategy, which never loses a value. Reading the record reports the
`type_conflict` as chapter 05 requires.

**N20. LCS choice. (rc.6: fixed)** rc.5 left the choice between several
longest common subsequences open and recommended Myers, whose variants
(greedy forward, linear-space bisection) choose differently. *Core:*
linear-space Myers with the middle-snake bisection of diff-match-patch. The
rc.6 companion profile defines exactly that procedure ("Line alignment"), and
the executable model implements it.

**N21. Append-append when the base has no final line break. (errata: fixed)**
Read literally, base `a`, first `a\nb`, second `a\nc` merge to `a\nb\n\nc`:
both sides "begin with all of B", `first`'s appended text `\nb` lacks a final
terminator, so a `\n` is inserted, and `second`'s `\nc` adds its own. The core
follows the text. Treating a final line without a terminator as unterminated
(appends continue it) would avoid the empty line.

**N22. Non-mapping frontmatter as one unit.** "The whole frontmatter is one
unit" does not say what the unit's text is. *Core:* the frontmatter block
including its delimiters, compared as text; a version whose YAML does not parse
counts as not a mapping too. Taking the second version's unit replaces the block
and keeps the first version's byte-order mark.

**N23. Leap seconds in `max`/`min`.** RFC 3339 allows second 60. *Core:*
`23:59:60` is the instant one second after `23:59:59`, equal to the next
`00:00:00` under the ordering (so the first value is kept). The model's Python
`datetime` rejects it and compares the strings as text.

## Move detection (chapter 12A)

**N24. Lines for similarity.** "Each file's lines are trimmed of leading and
trailing whitespace": which whitespace, and which line breaks? The model uses
Python's `splitlines()` (which also breaks at `\v`, `\f`, `\x1c`–`\x1e`, NEL,
LS and PS) and `strip()`. *Core:* lines end at `\n` (as in the body merge),
and trimming removes Unicode White_Space. Similarities are compared as exact
fractions, so the 0.5 and 0.8 thresholds are exact.

## Body edits (chapters 12, 12A)

**N25. When the current body is the base.** The model applies the edits to
the current body whenever its digest equals `body_base`, even if the engine
holds no separate copy of the base. *Core:* the same. The planner passes
`BodyBase::Text(current)` when the digests match.

## Regex profile (chapter 10)

`mdbn_core::regex` validates every pattern against the profile's syntax list
before compiling it with `regex-lite`. A randomized test (soaked at 2,000,000
patterns) checks that every pattern the validator accepts also compiles in
`regex-lite`.

**N26. `\<` and `\>`. (spec change?)** The profile allows "`\` before any ASCII
punctuation character" as a literal, but `regex-lite` (whose semantics the
profile names) reads `\<` and `\>` as word boundaries, while RE2/Go read them
as literals. *Core:* literals, per the syntax list; they are rewritten before
compilation.

**N27. Constructs `regex-lite` accepts but the profile does not list.**
*Core:* invalid. These are `\b{start}` and the other `\b{...}` forms,
`(?<name>...)`, the `U` and `R` flags, `\a`, `\u`/`\U`, and escapes of
non-punctuation (including `\ `, an escaped space: in verbose mode a space is
written `\x20`). The profile's "anything else is invalid" makes this the
literal reading, but `regex-lite` users might expect them.

**N28. Characters RE2 takes literally.** RE2 treats a `{` that does not start a
valid repetition, and a `]` or `}` outside a class, as literals. The profile's
list does not mention them. *Core:* invalid (escape them). Rejecting is safer
than guessing, and an unescaped `{` is usually a typo.

**N29. Limits. (spec change?)** None are specified, and `regex-lite`'s own
size limit is computed from `usize`-sized states, so it could accept a pattern
natively and reject it in WASM. *Core:* deterministic limits instead: 8,192
bytes, nesting depth 64, repetition counts at most 1,000 (as in RE2), and an
estimated program size of at most 100,000 after expanding counted
repetitions.

**N30. Errors RE2 also reports.** Duplicate group names, a class used as a
range endpoint (`[\w-z]`) and out-of-order ranges are invalid. Nested classes
(`[a[b]]`) and class set operations (`&&`, `--`, `~~`) are invalid as well,
since the profile lists only simple bracket classes.

**N31. The `x` flag.** RE2 has no verbose flag. The profile lists it with
`regex-lite` semantics: whitespace and `#` comments are ignored everywhere,
inside bracket classes included. *Core:* same.

## CEL profile (chapter 10)

**N32. `lower()`/`upper()` and the Unicode version. (spec change?)** "Unicode
default full case mappings without locale tailoring" leaves two choices open:
whether the context-dependent final-sigma rule applies (`"ΣΑΣ".lower()`), and
which Unicode version is used. *Core:* Rust's `str::to_lowercase` and
`to_uppercase`, which apply final sigma. They use the toolchain's Unicode
tables, which are pinned with the toolchain (`rust-toolchain.toml`) but not
with the path-key tables (N15).

**N33. Map iteration order.** CEL maps are unordered, but `map`, `filter` and
`all`/`exists` over a map visit its keys in some order, and `map` returns a
list in that order. *Core:* insertion order: frontmatter order for record
values and source order for literals. Deterministic, but another engine could
order differently.

**N34. Text of `string(double)`.** CEL does not fix it. *Core:* RFC 8785 /
ECMAScript text (`1e+21`, `0.3333333333333333`, and `0` for negative zero),
the same as path patterns (N16).

**N35. Evaluation work.** Hosts SHOULD bound evaluation. *Core:* at most
1,000,000 evaluation steps (each node visit and each comprehension iteration
counts); exceeding it is an evaluation error, the same on every platform.

**N36. Unknown functions.** Hosts MAY type-check. *Core:* calling a function
the engine does not implement is a compile error. Today that covers the
profile's timestamp, duration, date and file/link helpers (named in the
error), so an expression never compiles and then fails at evaluation for that
reason.

**N37. `cel/cel-profile.yaml` has no test ids.** The ratchet keys fixtures by
`id`, so that file cannot be vendored yet; its tests should get stable ids like
the rc.5 files.

**N38. Time zone data. (contracts Q6, decided 2026-10-04)** `date(timestamp)`,
`startOfDay()` and calendar conversions use compact, embedded IANA **2026e**,
including all 597 names, historical transitions and POSIX future rules.
Semantics **1.1** names the release; 1.0 remains a diagnostic registry row.
`NamedZone::get` and `lifecycle::cel_clock` never consult host zoneinfo. Unknown
zones are explicit `unsupported_timezone` evaluation errors, not UTC fallbacks.
`now()` and `today()` still read the captured instant and local date.

The official `tzdata2026e.tar.gz` SHA-256 is
`b26882805f26aac59d5b222978e6580484b834ccdc98be89df2f05a6dc53a652`.
`scripts/gen-tzdb-table.py` compiles that release with `zic -b slim` (2026d),
deduplicates rule sets, varint-encodes deltas and offsets and raw-DEFLATEs the
133,161-byte table to 27,134 bytes. The generated bytes define the semantics.
`scripts/gen-tzdb-oracle.py` reads the pinned compiled files with Python
`ZoneInfo.from_file`; 5,397 offset cases cover every name, history, DST boundaries
and far-future rules. Existing `Tzif` remains an independent reader interface.
The allowance is at most 40 KB added gzip, without weakening CI.

**N39. `startOfDay` in a gap.** When local midnight is skipped (America/Santiago
starts DST at 00:00), the spec's "start of that date" is ambiguous. *Core:*
the first instant whose local date is that date, i.e. the transition. When
midnight occurs twice, the earlier one.

**N40. Timestamp accessors with a zone argument.** CEL's `getHours("tz")` etc.
accept exact, case-sensitive IANA names and aliases from the embedded release
(N38), as well as fixed offsets (`"+10:00"`, `"UTC"`). With no argument they use
UTC, independently of the invocation zone. Unknown names and malformed offsets
are evaluation errors.

**N41. `file.hasTag` and `file.inFolder` details.** Chapter 08 defines tag
prefixes by segment, but not case or the `#` prefix. *Core:* `#` is optional on
both sides, and matching is case-sensitive. `inFolder` ignores leading and
trailing `/`, and `inFolder("")` is true for every record.

**N42. Durations.** CEL defers to Go's `time.ParseDuration`. *Core:* that
grammar exactly (`"1.h"`, `"0"`, `µs`), within CEL's ±10,000-year range.

## Path safety

**N43. The portable path policy. (spec change?)** Spec 02 requires rejecting
paths that escape the root and lets implementations reject reserved names;
`intent.md` §3.7 requires a portable path policy that every replica applies
identically. Neither lists the rules. *Core:* `paths::check_path` enforces this
policy. Spec 02 should probably list these rules, so that every tool rejects the same paths. The
choices beyond the listed rules:
- rejecting NTFS 8.3 short-name shapes and HFS+-ignorable code points (git's
  CVE-2014-9390 class);
- a 1,024-byte path limit;
- comparing `.mdbase` and `node_modules` by a fixed rule (ASCII case plus
  `ſ` and `K`), independent of the Unicode version.

The rc.5 errata (mdbase-spec #62) adds these rules to Chapter 02.

**N44. CEL edge semantics, checked against cel-go.** A 200,000-case differential
against cel-go (`tools/cel-diff`) pinned some details the CEL text leaves to
implementations:
- runs of unary operators cancel in pairs (`--x` is `x`);
- `uint(d)` is an error for any negative `d`;
- `int(d)` is an error at exactly -2^63;
- `string(timestamp)` writes only the fraction digits it needs.

Durations keep CEL's ±10,000-year range and exact `string(duration)` digits,
where cel-go is limited by Go's int64 nanoseconds and float formatting.

**N45. The implementation digest's `type.schema`. (spec change?)** Spec 05A says
contract digests use "the fully resolved JSON Schema values rather than their
storage wrappers or reference paths", and it lists `schema` among the
implementation digest's type members without saying which form. The reference
checker (`scripts/check_v03_tests.py`) and the fixture digest
(`data-contract-implementation-digest`) use the type's `schema` member **as
written**, wrapper included (`{dialect, value}` or `{dialect, ref}`). So a `ref`
change alters the digest, while edits to the referenced file do not. *Core:*
follows the fixture. The spec should state the form, preferably the resolved
schema, as for contracts.
