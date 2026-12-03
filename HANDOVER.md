# Plateau — handover

A visual analytics app (a Tableau-shaped tool) over an in-memory OLAP engine.
React client, Express server, Node's native TypeScript type-stripping — no bundler
for the server, no transpiler for tests.

Written on branch `main`, forty-six session commits on top of `0e252ab`. Every number
below was measured, not remembered.

---

## 1. Where things stand

| | |
|---|---|
| Commits | 78 total; takeover `bda39ab`, heat-map palettes, sized points, parameters, the formula-syntax suite and hierarchies on top; tree clean |
| Source | 77 files in `src/`, ~31,000 lines |
| Unit tests | **1117 checks**, 31 suites, all passing |
| Browser tests | **634 checks**, 17 harnesses, all passing; `verify-join` is conditional (38 checks) |
| Engine wire | `scripts/verify-engine.mjs`: **33 checks** with credentials; 10 public + 1 skip without |
| Contract | **suite contract v1**, pinned 2026-10-28, **Tier T2**, T4 not adopted |
| Screenshots | 70, in `docs/screenshots/` |
| Bundle | `index-BAe6mLAy.js` (app) + `echarts`/`react` vendor chunks |
| Workbooks | `workbooks/test-set.json` — 14 sheets + dashboard, used by a harness |
| Remote | `origin` → https://github.com/bfinucane/plateau.git |
| Engine | separate tree `Patricia/olap_engine`, HEAD `ef6302c` when last verified |
| Plateau | not left running, by design — start it with `start.cmd` |

Nothing is broken as far as the test suites can see. §8 lists what is open.

---

## 2. Run it

```powershell
# Engine (Rust, port 8080) — from the workspace root
powershell -NoProfile -ExecutionPolicy Bypass -File .\start-engine.ps1

# App (port 5180) — from tableau-clone
start.cmd
```

`start.cmd` finds Node, refuses to start if `dist\web\index.html` is missing, and opens a
browser. It deliberately seeds **no data**: upload a CSV or connect to an engine.

```powershell
pnpm run build                  # rebuild the client into dist/web
node scripts/test.mjs           # all unit suites
node e2e/verify-ui.mjs          # one browser harness (needs Chrome)
```

`e2e/verify-join.mjs` needs the engine and **skips cleanly** without it, because the
engine is a separate process the harness does not own. Browser harnesses need the
**wider DSH sandbox** — see ENVIRONMENT.md; Chrome cannot start without it. Each
harness takes `[appUrl] [chromePath] [outDir]`, except `verify-retry.mjs`, which
owns its own server on 5190 and takes `[chromePath] [outDir]`.

---

## 3. The two halves, and the seam

```
src/core/     protocol.ts (wire contract), engine.ts (local execution), types.ts
src/server/   index.ts, api.ts (routes), store.ts (datasets), dataSource.ts
              (LocalBackend | RemoteBackend), httpTransport.ts
src/web/      App.tsx, viewModel.ts (query building), chartSpec.ts (ECharts),
              useAppState.ts, useSheetQuery.ts, tableCalcs.ts, split.ts
              components/*.tsx
```

**The client sends a PLAN, not SQL.** A `QuerySpec` (fields, filters, sort, limit)
is built by `viewModel.buildQuery` and answered either by the local engine or,
through `HttpEngineTransport`, by the Rust engine over HTTP.

`Dataset = { meta, backend, calculated }`. Everything above the backend is
engine-agnostic, which is what let remote engines be added without touching the
renderer. `store.ts` validates every query's field names against
`backend.schema()` — the same schema the data pane lists — so a field the user can
see is the only kind a query may name.

**The wire contract is a pinned mirror**, not the source. `docs/ENGINE-PROTOCOL.md`
mirrors **suite contract v1** (pinned 2026-10-28, verified against engine commit
`d6b02e0`); the normative text is `contract/PROTOCOL.md`, owned by the contract-owner
session, and a disagreement is a contract bug to report rather than a local ruling.
`src/server/__tests__/protocol.test.ts` guards the shapes against drift from the code.
Change one, change the other. Plateau's conformance is **Tier T2 (T0+T1+T2); T4
writeback is not adopted** — see the Contract conformance section in README.md and the
adoption notes in §8.13.

---

## 4. What works

- **Data**: bundled Superstore sample (5,560 rows × 22 cols), CSV upload, paste,
  connect to a remote engine (with joins — §6), **calculated fields on a remote
  engine** (aggregate formulas, **evaluated by the engine** — §5.8).
- **Shelves**: Columns, Rows, Color, Size, Label, Detail, Tooltip; drag between them.
- **Marks**: column, row (horizontal bar), line, area, pie, scatter, circle, square,
  treemap, text. Automatic inference from the shelf contents.
- **Analysis**: filters, calculated fields with an expression language,
  **LOD expressions** (`{FIXED …}`, `{INCLUDE …}`, `{EXCLUDE …}`), **18 table
  calculations** with partitions and addressing, sorting.
- **Layout**: small multiples (a pane per dimension value), **split** (a pane per
  measure, any mark), dashboards with multiple worksheets, **category axes nested to
  any depth** (a label line per placed dimension).
- **Remote engines**: probe-then-connect dialog, capability reporting, and the
  **menus driven by the engine's own capability list** — an aggregation or a filter
  operator the engine does not implement is not offered, the formula palette shows
  only the functions it advertises, and a pushed-down formula is validated against
  that report before it is created.
- **Engine authentication**: an engine that advertises `authRequired` gets a sign-in
  gate *before* any data request. The token is obtained and held by the Plateau
  server, attached per request (so a re-login reaches already-registered datasets),
  never shown to or stored in the browser. A 401 during use drops the dead session and
  asks for a sign-in, then retries once (§5.17).
- **Absent values**: a measure cell with no data arrives as `null` and stays absent —
  a chart gap, an em dash in a tooltip, an empty table cell, excluded from table
  calculations and trend fits. Never coerced to zero (§5.15).
- **Persistence**: workbook autosave with one previous generation, an explicit
  **Workbook menu** (Save / Open / Restore backup), a **save-state indicator**, and
  **JSON import/export** for portable files — see `src/web/workbookFile.ts` and
  §5.13. CSV export of any result.
- **A starter test set**: `workbooks/test-set.json` holds 14 worksheets (every mark
  family, nested axes, small multiples, a table calculation, a filter, a measure
  split) plus a dashboard. `e2e/verify-test-set.mjs` opens it and renders every
  sheet, so the fixture is its own UI smoke suite — extend the JSON and the checks
  follow.

---

## 5. Behaviour that is deliberate, not accidental

Worth knowing before "fixing" any of it:

1. **Small multiples ≠ split.** Small multiples repeat by a *dimension value*; split
   divides by *measure*. Both are called "panes" in the UI and they are separate
   features with separate code paths.
2. **A measure split keeps the mark.** A bar view splits into bar charts, a text
   view into tables. Forcing tables was a bug once.
3. **A dimension always labels the category axis**, on either shelf. Orientation only
   decides which shelf is consulted first. A measure labels the axis only when the
   view has no dimension at all.
4. **Every extra placed dimension becomes a nesting level in the axis label.**
   ECharts has no nested category axis, so the hierarchy lives in the label: one
   line per level, indented, with a repeated parent printed once. A dimension on
   Color is the series, not a level, so it is not repeated under every category.
   Only dimensions the user *placed* are nested; a join can add the conformed key to
   the grouping without it being on a shelf.
5. **A failed query is recoverable.** The query only re-runs when the *spec* changes,
   so a failure would otherwise be permanent; there is an explicit `retry` behind the
   "Try again" button. A server restart re-seeds datasets under a new id, so recovery
   re-matches the dataset **by name** and uses `dataset/rebound`, which does *not*
   reset the workbook — `dataset/selected` does, and would have silently destroyed the
   user's sheets.
6. **Autosave is armed only after a successful read**, so a server that is down cannot
   overwrite a good workbook with an empty default.
7. **An unknown field name is refused, not answered with nulls.** The query route
   answers `400` with `Unknown field "X": this dataset has no column by that name.`
   Before this, the engine resolved the name to nothing and the chart rendered an
   empty column — indistinguishable from "no data". Filters are validated too.
8. **Remote calculated fields are aggregate-only and travel as ASTs.** A formula such
   as `SUM([Profit]) / SUM([Sales])` is registered on the backend, appears in the data
   pane, and is sent as `{ name, expr }` plus an entry in the request's `expressions`
   map. Three things are deliberately refused with an explanation, because each would
   otherwise register a field that fails later: **row-level** formulas (the engine
   does not expose its rows), **LOD** formulas (the local fallback would evaluate them
   against a table that does not contain the pushed-down field), and formulas whose
   **vocabulary the engine does not implement** — an aggregation missing from
   `capabilities.aggregations`, a function missing from `expressionFunctions`, or
   *any* formula on an engine that advertises an empty `expressionFunctions`, which
   means "no expression evaluator".
9. **Menus follow the reported capabilities, and only a report gates.** `undefined`
   capabilities (a local dataset, or an engine with no capabilities endpoint) means
   "offer everything": a guess that disables a working feature is as wrong as one
   that offers a broken one. Three lists drive three controls — `aggregations` the
   pill editor, `filterOperators`/`filterOperatorsByScope` the filter dialogs,
   `expressionFunctions` the formula checker. A value already in the workbook that the
   engine lacks stays visible and is labelled: an aggregation reads `(unsupported)`, a
   filter chip says `not supported by this data source`. For filters the engine's list
   is also enforced server-side, as `unsupported_filter`, per scope when the engine
   reports one, because a workbook can be saved against one engine and opened against
   another. The non-list reports are consumed too: requested limits are clamped to
   `maxRows` (a truncated *materialisation* is refused as `row_limit`, because a
   client-side LOD over part of a dataset returns plausible wrong numbers), and an
   engine with `supportsInlineDomain: false` is not sent `domainFor` — its filter value
   lists come from a bounded sample instead.
10. **The status line owns one clear timer.** Setting a message cancels the previous
    message's timer; otherwise an earlier save's cleanup blanks a later "Restored the
    previous workbook generation". A harness caught this, not a user.
11. **The saved workbook is restored AFTER the initial dataset is selected, not in
    parallel with it.** Both used to run on mount, and the workbook lost the race:
    `workbook/loaded` arrived first, then `dataset/selected` — which resets the view —
    arrived and wiped it. Saving worked and nothing ever came back, which was
    reported as "the save button does nothing". The order is now explicit
    (`state.loading` gates the restore), and there is an **Open workbook** button so
    loading is a thing a user can ask for rather than a side effect of reloading.
12. **The Save button tells the truth, and writing is skipped when nothing changed.**
    A persistent indicator says `Unsaved changes` or `Saved HH:MM` next to the
    buttons. Save on an already-saved workbook says "Workbook is already saved"
    instead of silently rewriting it, and autosave skips content identical to the
    last save — otherwise every reload rotated the backup generation with the same
    content, and "Restore backup" looked like a no-op too.
13. **The workbook file format is forgiving on purpose.** `Download as JSON` writes
    the workbook pretty-printed with a `formatVersion`; `Open from file` accepts that
    file, the same object without a version, a `{ workbook: … }` wrapper, or a **bare
    array of sheets**. A hand-authored sheet can be three lines:
    `{ "name": "By Region", "shelves": { "columns": [{ "field": "Region" }] } }`.
    Everything the parser has to fill in or drop (a missing mark, an unknown
    aggregation, a dangling dashboard panel) is NORMALISED and reported as an
    adjustment, never silently discarded. Refusals are loud instead: invalid JSON, no
    sheets, and a file from a newer `formatVersion` all fail with a message and leave
    the current workbook untouched. Opening a file also writes it to
    `data/workbook.json`, so the file becomes the saved state rather than only the
    visible one.
14. **The sheet-tab strip scrolls and truncates; it never wraps.** The footer is one
    tab tall, and a workbook can hold dozens of sheets. Every tab keeps its content
    width, a long name truncates with an ellipsis (full name in the tooltip) and the
    strip scrolls horizontally. Before this, 14 hand-written test sheets shrank each
    tab below its text, which then wrapped onto three lines and overlapped the
    neighbouring tab. The active tab is scrolled into view, so selecting a sheet from
    a dashboard panel cannot leave the tab strip looking unchanged.
15. **Absence is `null`, never `0`, and every consumer treats it that way.** The
    engine reports a group with no cells as `null`. Charts draw a gap (no bar, a line
    break, an empty heat-map cell); tooltips show `—`; tables show an empty cell; CSV
    writes an empty field; pie slices and treemap tiles are omitted, because those
    encodings cannot draw absence; a view where every group is absent says so instead
    of drawing empty axes. Table calculations and trend lines **skip** nulls — a
    least-squares fit through `(0, 0)` would look plausible and be wrong. 22 unit
    checks (`nullCells`) and 13 browser checks in `verify-connect` pin it.
16. **A scatter needs a measure on each axis; `IF` is not a gated function.** Two
    measures on the SAME shelf are a clustered bar, not a scatter: automatic
    inference used to call that layout a scatter, the builder fell back to a dimension
    for the missing axis (`Number('East')` is not a coordinate), and every point
    landed at zero with no error. Separately, `IF` is an AST *node*, so
    `capabilities.expressionFunctions` gates only plain function calls (`ZN`,
    `IFNULL` on the reference engine) and must not be required to list `IF`. One
    aggregation per field per expression (`SUM([x]) / AVG([x])`) is refused client-side
    with an explanation, because the engine rejects it by name.
17. **Authentication is feature-detected, gated before any data call, and never held by
    the browser.** `capabilities` is PUBLIC and reports `authRequired` (absent =
    `false`, for an older engine). When true, the connect dialog shows a sign-in form
    *before* listing cubes; the Plateau server performs the login, keeps the token in
    memory keyed by engine URL, and resolves it per request so an already-registered
    dataset starts using the new token after a re-login. Any 401 —
    expiry, engine restart, revocation — **drops the stored session**, returns 401 with
    `authRequired` to the browser, and opens a re-sign-in dialog aimed at that
    dataset's engine; signing in retries the failed query ONCE. There is deliberately no
    automatic retry loop, and no refresh endpoint (re-login is the refresh).

---

## 6. Joins (engine → client)

The engine attaches attributes from an *attribute cube* through a **conformed
dimension**. Contract: `Patricia/olap_engine/JOIN-HANDOVER.md`.

Three rules the client must respect, each learned the hard way:

1. **Attributes are output-only.** The engine appends them; it refuses them in
   `groupBy`. Putting `Manager` on a shelf is therefore translated into a grouping on
   its key (`Region`), which is equivalent for an attribute table and keeps the key
   genuinely projected.
2. **`supportsJoin` must be checked first.** An older engine ignores a `join` block
   *silently*, so the client refuses rather than returning un-joined data that looks
   correct.
3. **The key is validated at registration**, not deferred to the first query — the
   engine only rejects a bad key when a query runs, which would fail every sheet long
   after the choice was made.

Attributes appear in their own pane group, indented under the dimension they key on,
and in charts as the nested axis level.

The current wire adds optional multiple joins: one attribute cube per primary
dimension, each keyed on a distinct conformed dimension, up to
`capabilities.maxJoins` (the reference engine reports 18). Plateau sends the
single `join` shorthand for one join and `joins[]` for two or more.

Joins are configured on the full-screen **Data Source** screen, not in Connect. The
screen manages independent fact cubes and, for each, its attribute joins. A data source
may contain several fact cubes with no joins between them; a sheet selects one fact cube
as its root. The selection is workbook-owned and can be edited at any time.

Limits, all structural: one join per primary dimension, attribute cubes only, LEFT
only, no arbitrary predicates, attribute values are strings and never measures.
Fact-to-fact joins are not part of this model.

---

## 7. What this session changed

Thirty-six commits on top of `0e252ab` — twenty-seven features, a wire follow-up, a
maintenance pass, a contract-v1 adoption, two design decisions and two notes on
verification hygiene. The commit messages have the detail; the shape:

| Was | Now |
|---|---|
| A query naming an unknown column returned a column of nulls | `400` naming the field, on local and remote datasets |
| `RemoteBackend.defineFormula` never called; remote calculated fields refused entirely | Aggregate formulas are pushed down **and evaluated by the engine**; row-level and LOD formulas refused with a specific reason |
| Aggregations an engine lacks were still offered once the connect dialog closed | Capabilities travel in dataset metadata; the pill menu is driven by them |
| Backup routes existed and were tested but unreachable by a user | **Restore backup** button, enabled only when a previous generation exists |
| Two dimensions nested in the axis label; a third was dropped | Any number of placed dimensions nests, one line per level |
| An earlier status timer could blank a later message | One owner per status line |
| The filter dialogs offered all 16 operators to every engine | Gated by `filterOperators`; the API refuses an unsupported one as `unsupported_filter` |
| A pushed-down formula was checked only for its aggregations | Its aggregations, its function calls and the one-aggregation-per-field rule are checked; `IF` is correctly treated as an AST node |
| A saved workbook never came back after a reload — the restore was wiped by the initial dataset selection | Restore runs after the dataset is in place; **Open workbook** loads it on demand |
| The Save button had no visible effect (autosave usually got there first) | A save-state indicator, plus an explicit "already saved" answer and no identical rewrites |
| The workbook could not leave the server, so it could not be versioned, copied between machines, or hand-authored | **Download as JSON** / **Open from file**, with a validated, versioned, forgiving format |
| Every UI check was hand-written; there was no way to describe a set of sheets and have them all verified | `workbooks/test-set.json` (14 sheets + dashboard) and `verify-test-set.mjs`, which opens the file and renders every sheet |
| 14 sheets made the footer tabs shrink and wrap into three-line labels | The tab strip scrolls, truncates long names with a title tooltip, and scrolls the active tab into view |
| `null` measure cells were coerced to zero by pie, scatter, heat map, treemap and waterfall builders | Absence stays absent in every mark; charts gap, tooltips show `—`, tables empty, trend lines skip nulls |
| Two measures on one shelf inferred a scatter, which plotted a dimension on an axis and collapsed every point to zero | A scatter needs a measure on each axis; two measures on one shelf are a clustered bar |
| Harnesses assumed a blank start and inherited the previous run's saved workbook once restore worked | `resetWorkbook()` in `e2e/harness.mjs` starts each run blank and puts the previous workbook back on teardown |
| `maxRows` was reported and ignored; `supportsInlineDomain: false` still got `domainFor`; filter support was one global list | Limits are clamped to the engine cap (a partial materialisation is refused as `row_limit`), inline-domain-less engines get a bounded-sample value list, and the optional per-scope filter report gates dialogs and server-side refusals |
| A third dimension vanished from line/area charts, and heat maps and treemaps stopped at two levels | Every placed dimension nests: extras after the series on line/area, per shelf on a heat map, and every level of a treemap's hierarchy |
| `verify-ui`'s restore check passed only because a stale backup file happened to exist | The harness makes a real change before its save, so the skip-identical rewrite cannot leave it without a generation to restore |
| An auth-enabled engine would have met a burst of 401s, a dead token would have lingered, and there was no login UI at all | `authRequired` is feature-detected from public capabilities, a sign-in gate comes first, one server-held token rides every request, and any 401 drops the session and asks for a re-login before one retry |
| "Plateau calculations could replace Infor rules" looked like the obvious model store, and a fixture tried to fake Profit = Revenue − Cost with signed hierarchy weights | Rules are parked: cross-dimensional member semantics and the missing authoring/write path are engine-owned and undecided. The idea is written down as a **reserved, unimplemented** contract section, not built |
| The engine forgets formulas and the server kept them in memory only, so every calculated field vanished on a server restart while sheets survived | Calculation definitions are saved in the workbook as explicit local drafts and re-registered on dataset activation; the browser harness restarts its server and proves the field comes back exactly once |
| A target, budget or average line could not be drawn on a chart at all | Reference lines: constant lines on the value axis for the bar family, line and area; the line moves to x for horizontal bars, the control is not offered where a mark has no value axis, and definitions persist in the workbook |
| A measure could not be grouped into ranges, so histograms had to be their own mark and there was no way to build a distribution over any view | Create bins: a wizard that writes an ordinary row-level calculated DIMENSION (`FLOOR([Sales] / 1000) * 1000`), shows that formula and its range up front, and is offered only on local datasets because row access is required |
| A dimension's members could not be saved as a reusable subset, and similar members could not be combined into one value | Sets: named member selections stored in the workbook and applied as ordinary dimension filters (works on remote data, and filters follow the set when it is edited). Groups: selected members combined into a derived dimension, created as a row-level calculated field (local-only) with the IF formula shown before creating it |
| A time series could only show what had already happened, with no projection beyond the last period | Forecast: a linear trend fitted client-side to the displayed values, drawn as a dashed series beyond the last period with future labels stepped by the axis's own date part. Only on single-series temporal line/area views — and the UI says the engine is not forecasting |
| An audit found dead declarations, a Vite React plugin imported but never installed, a single 1.4 MB JS bundle, two unused dev dependencies, and no check of the real engine's wire behaviour | Maintenance pass: fixed the unused code and plugin, split React/ECharts/application chunks (app is 156 kB), removed the unused dependencies and updated the lockfile, and added `scripts/verify-engine.mjs` (33 read-only checks against a live engine) |
| The suite contract moved to `contract/` and a static audit found Plateau compliant at T2 but with five client-side gaps: no contract pin, `#` system cubes offered as datasets, five error codes misfiled, measure-scope filters inferred from the global list, and `datePart` forwarded to an engine that refuses it | Contract-v1 adoption (handoff 001, §8.13): mirror re-pinned to the contract, `isSystem` carried and enforced, the full error-code set accepted, measure scope closed unless explicitly reported, date bucketing computed client-side, and T2/T4 declared with evidence |
| Small-multiple panes squeezed three region labels onto one axis and repeated the pane's product name as a nested axis label, so text overlapped and the plot was tiny | Compact pane layout (§8.14): the split dimension is no longer nested into the axis, narrow panes rotate and truncate category labels, the value axis gets fewer ticks, margins are tightened, and panes wrap below a 260 px minimum width |
| A remote data source could be added and switched to, but never removed from the app; after an engine restart the only route back was retyping the URL and cube from memory | Disconnect / Reconnect (§8.15): Disconnect unregisters the active remote dataset (falls back to another local dataset when one exists, else the empty state; keeps the engine session and other datasets); Reconnect opens Connect pre-filled with the engine URL, cube and display name. The cube name is now stored in dataset metadata, so the pre-fill survives a reload. |
| Plateau auto-seeded a bundled “Sample - Superstore” on first run, separate from Patricia, and the examples built for the previous request were new code rather than content | Removed the built-in sample (§8.16): product starts empty with an explicit Upload/Connect state; the browser suite seeds a separate test fixture; `Examples/` now holds an explicit CSV and four workbook JSON files, no code. Opening a workbook whose calculation drafts need registration now re-runs the panels once the fields exist. |
| Patricia's `Orders` stores four measures as members of one `Measure` column; `describe` names the dimension but not its members, so Plateau showed a single meaningless `Measure` field and hid Sales/Profit/Quantity/Discount | Measure-dimension expansion (§8.17): read the dimension's domain once at registration, synthesise one ordinary measure per member, hide the storage column, and send member names in queries. Attribute cubes are not expanded. |
| Sorting a view by SUM(Sales) failed with `orderBy names unknown output column 'Sum of Sales'`: the client's pill label was sent as the engine output name | Remote ORDER BY translation (§8.18): map the client’s aggregate label (“Sum of Sales”, “Average of Profit”, …) back to the measure member name (`Sales`, `Profit`) before sending; dimension sorts keep the field name. |
| A table with only State on the shelf showed Washington four times, Michigan four times, etc. against Patricia `Orders` | §11.8 duplicate collapse (§8.19): a measure-dimension cube returns each group once per measure member for a no-measure query; Plateau now collapses identical rows before the UI renders them. |
| A row chart split by Region had every State label sitting below its bar | Pane-aware category selection (§8.20): `Region` was chosen as the category axis even though it was already the pane title; the nested axis then printed a blank Region line above State, pushing the visible text down. The split field is now skipped when another dimension is available. |
| Joins were limited to one per dataset and fixed at Connect; the engine’s new `joins[]`/`maxJoins` wire support could not be used | Editable multi-join datasets (§8.21): the server validates and stores up to `maxJoins` attribute joins, the backend sends `join` for one and `joins[]` for several, dataset metadata carries the selection, and the toolbar `Joins…` dialog adds/changes/removes them without reconnecting. |

New suites: `queryValidation.test.ts` (17 checks), `aggregationMenu.test.ts` (33),
`capabilityGating.test.ts` (47), `workbookFile.test.ts` (73),
`calculationDrafts.test.ts` (23), `referenceLines.test.ts` (11),
`bins.test.ts` (30), `setsGroups.test.ts` (27), `forecast.test.ts` (30),
`nullCells.test.ts` (22), `markInference.test.ts` (7), `axisNesting.test.ts` (36) and
`engineAuth.test.ts` (30). `verify-ui` grew from 25 to 43 checks, `verify-marks` from
18 to 29, `verify-viz` from 27 to 49, `verify-connect` from 26 to 97 (system cubes and
disconnect/reconnect), and `verify-auth.mjs` is new (45 checks, with two stub engines:
one requiring auth and one anonymous). `verify-workbook.mjs` (97 checks, own server and
data directory; restarts the server to prove calculation drafts are re-registered, and
creates bins, a set and a group through their dialogs) and `verify-test-set.mjs`
(28 checks, data-driven from the workbook file) are new. Screenshots added:
`51-three-dimensions.png`, `52-connect-calculated.png`, `53`–`60` for the workbook,
test-set and tab-strip work, `61-null-cells.png`, `62-engine-auth.png`,
`63-reference-lines.png`, `64-bins.png`, `65-sets-groups.png`, `66-forecast.png`,
`67-small-multiples-labels.png`, `36-disconnect-reconnect.png` and
`68-empty-start.png`.

The maintenance pass added `scripts/verify-engine.mjs` (33 checks, read-only): public
capabilities, dataset discovery, describe, grouped SUM, a dimension filter, the row
limit, unknown-cube/unknown-field refusals, an expression AST, and division by zero as
`null`. It skips protected checks (rather than failing) when the engine requires auth and
no credentials are supplied. It lives outside the unit/browser counts because it tests
the other side of the wire.

The engine-side stub in `verify-connect.mjs` answers a query by **echoing its shape**
rather than returning one canned response, and returns one `null` measure cell. A
canned response is what made a naming bug in either direction invisible; echo is what
proves the pushed-down measure arrives as `expr`, and the null is what proves absence
survives the wire into the renderer.

### The wire follow-up (§7.1)

`Patricia/olap_engine/WIRE-CHANGES.md` is the engine session's changelog and index;
its paste-ready blocks were merged into `docs/ENGINE-PROTOCOL.md` (§1 describe
fields, §3 calculated-field measures and semantics, §3 response absent values, §4
capabilities). The important corrections it forced on this client:

- `expressionFunctions` lists **function calls only** — `IF` is an AST node and must
  not be required there (it was);
- **one aggregation per field per expression** is refused, so the client refuses
  `SUM([x]) / AVG([x])` at creation instead of letting the first query fail;
- **division by zero is `null`**, an absent input yields `null`, and an absent `IF`
  condition is `null` rather than the `ELSE` branch;
- a measure cell with no data arrives as **`null`**, not a dash.

Verified against a **fresh engine build** (not the stale server): engine HEAD
`a8b1342` reports `expressionFunctions: [ZN, IFNULL]`, `aggregations: [SUM, AVG,
COUNT, MIN, MAX]`, `supportsJoin: true`, `supportsLod: false`. On ports 5181/8091,
with a copy of the seeded database: the app carries those capabilities; a `ZN(...)`
formula is accepted and the engine evaluates it; `ROUND(...)` and
`SUM([value]) / AVG([value])` are refused with names; `SUM([value]) / 0` is accepted
and returns **`null` in every group**; the join harness passes 38/38 against it.

### The authentication change (§7.2)

The engine gained users, roles and bearer tokens (`Patricia/olap_engine/
PLATEAU-AUTH-HANDOVER.md`). The client-side design, and why:

- **Capabilities stays public and gains `authRequired`.** It is how a client learns a
  token is needed; the absence of the field means an older engine and is read as
  `false`, so the upgrade is backward-compatible.
- **The connect dialog is the gate.** Probe first (public), then — if auth is required
  — the sign-in form, and only then the cube listing. Nothing protected is requested
  before sign-in.
- **The token lives on the Plateau server, not the browser.** `POST /api/engine/login`
  proxies the login and stores the token in memory keyed by engine URL
  (`src/server/engineAuth.ts`); the browser receives only user/roles/expiry. This
  matters because the browser cannot reach the engine anyway, and a bearer credential
  should not be in page memory, storage or a screenshot.
- **The token is resolved per request.** `HttpEngineTransport` takes a
  `getToken` callback, so a dataset registered before a re-login starts sending the new
  token without being rebuilt. `RemoteBackend` metadata carries `engineUrl` so a 401
  can aim the sign-in prompt at the right engine.
- **A 401 drops the session.** The engine may restart (its sessions are in memory) or
  revoke, so `expiresAt` is not the only way a token dies: the transport calls
  `onUnauthorized`, the session is forgotten, `/api/query` answers 401 with
  `authRequired: true`, and the UI opens a re-sign-in dialog. Signing in retries the
  failed query ONCE. No refresh endpoint exists; re-login is the refresh.
- **Roles are displayed, not enforced** — permissions are engine S2 work.

Verified against a **fresh auth-enabled engine build** (HEAD `afc235c`): the binary in
the engine's `target/` predated auth, so it was rebuilt into a scratch target dir.
On ports 5181/8091 with a copied database and a CLI-created user: capabilities is
public and reports `authRequired`; protected routes 401 without a token; wrong and
unknown credentials are indistinguishable; Plateau's login stores the token and never
returns it; a query runs with it; **restarting the engine invalidates the session**,
which is the honest expiry test — Plateau then answers 401, reports no session,
re-accepts a login, and the retried query succeeds. 26/26 checks.

---

## 8. Open tasks

Ordered by what I would do next.

### 8.1 Nothing is unpushed
The wire follow-up, capability/nesting work, treemap hierarchy and engine
authentication are pushed; `origin/main` matches `HEAD`. `origin` is
https://github.com/bfinucane/plateau.git.

Pushing from an agent command needs the **wider sandbox**: the confined one fails with
`schannel: AcquireCredentialsHandle failed: SEC_E_NO_CREDENTIALS`, because the
credential store is not reachable there. The same applies to `git fetch`.

### 8.2 Row-level calculated fields on a remote engine
The engine now evaluates aggregate expressions, so that path works. Still refused,
with an explanation: **row-level** formulas (a remote engine has no rows) and **LOD**
expressions (a second query, not an expression). Row-level needs either an
engine-side row-expression endpoint or `sample()` plus client-side materialisation
with the formula appended as a real column (the local engine already does the second
half). LOD needs the same, at its own grouping.

Also open on this boundary: the engine allows **one aggregation per field per
expression**, so a ratio of two aggregates of the same column needs two calculated
fields. The client refuses the second one honestly; lifting the limit is engine work.

**The engine is a separate, moving tree.** Re-read its `WIRE-CHANGES.md` at each pull
and check `GET /v1/capabilities` at runtime before trusting a feature; a running
server can predate the source.

### 8.3 Remaining capability gaps
Most of `capabilities()` is now consumed (limits clamped to `maxRows`, a partial
materialisation refused, `domainFor` skipped when `supportsInlineDomain` is false, and
an optional per-scope `filterOperatorsByScope` honoured). What is left:

- `countDistinctExact` — only labels `COUNTD` in the connect dialog; there is no other
  count-distinct surface to label.
- **Per-scope filter support is client-only so far.** The optional
  `filterOperatorsByScope` report exists in the contract, the dialogs and the server
  validation honour it, and unit + stub checks cover it — but the reference engine does
  not send it, so this negotiation has not been exercised against the real engine.
  That is a wire addition for the OLAP session to adopt when it wants scope-accurate
  refusals.
- The engine advertises `filterOperators` but the scope meaning is still implied by
  the operator (`top`/`bottom` are measure-scope; a range on a measure column is
  measure-scope in Plateau's model) rather than stated.

### 8.4 Every mark with a hierarchy now nests; the text mark is still flat
Bar-like, line/area and heat-map marks show every placed dimension, and the treemap's
hierarchy is now every placed dimension too:

- **bar-like** — every placed dimension except the colour series;
- **line / area** — the first dimension on the axis, the second (or the colour) as the
  series, every further placed dimension nested after it;
- **heat map** — nests per shelf: all Columns-shelf dimensions across, all Rows-shelf
  dimensions down;
- **treemap** — every placed dimension (Columns, then Rows, then Colour) is a
  hierarchy level, with a breadcrumb and a `levels` array generated for the depth;
  leaves carry their full path and the tooltip names every level.

The one remaining gap is the **text mark**: it renders a flat DOM grid where every
dimension is its own column, not a cross-tab. That is a DataGrid feature, not a
nesting one.

### 8.5 The folder is still called `tableau-clone`
The project is Plateau. The rename is blocked only because the user's browser and
running processes hold the directory open; it is a `git mv` plus a `start.cmd` check.

### 8.6 Not built at all, versus Tableau
Tooltips configuration, cross-source blending, pivot (the engine even has a `Pivot`
cube), image/PDF export, stories, RLS. **Hierarchies now exist (§8.37)** in their
basic form — ordered levels and a drill-path pill; expanding all levels at once,
drill-by-mark-click and hierarchy filters are still missing. **Parameters now exist
(§8.33)** but
only as calculated-field substitution: parameter-driven filters, reference lines and
parameter actions are still missing. Maps are
**deliberately absent** — an earlier request removed them.
Reference lines exist but only as value-axis annotations (bar family, line, area);
scatter's two value axes and marks with no value axis are not offered. Bins exist as a
local-only derived dimension (zero-anchored, lower-edge labels, one width per field);
a remote engine refuses them because it does not expose its rows. Sets are saved
member selections applied as filters — there is no "IN/OUT of set" pill on shelves and
no set actions. Groups are a row-level calculated dimension, so they are local-only;
they do not merge into an existing dimension's hierarchy and cannot be edited back
through a group dialog (edit the generated formula instead). Forecasts are a
least-squares line over the values on screen, not a statistical model: no seasonality,
no confidence interval, no engine involvement, and only for a single-series
line/area view with exactly one date-part axis.

### 8.7 Test gaps
- **No CI.** `e2e/*.mjs` need a Chrome path and the wider sandbox passed in.
- `chartSpec.ts` is now unit-covered for axis selection, nesting, mark inference and
  null handling in every mark; the rest of the renderer (tooltip layout, colour
  ramps) is still covered only by browser harnesses.
- `verify-test-set.mjs` asserts that each sheet RENDERS without error, not that its
  numbers are right. Expected values for the test set would need either a golden
  screenshot per sheet or a data assertion per mark.
- No test runs the app against the *real* Rust engine automatically:
  `verify-join.mjs` skips without it, and the wire verification in §7.1 was manual
  (fresh build on port 8091, with a copy of the database).

### 8.8 README reflects the code
It was refreshed for this session's suites and harnesses, including the null-cell
semantics, the remote-calculated-field rules and engine authentication. The
limitations list has been audited once more but still predates some of the join work.

### 8.9 Authentication follow-ups (engine-side mostly)
Authentication works end to end, but four things are deliberately not here yet:

- **Roles are informational.** The engine's role permissions (its S2) do not exist, so
  every signed-in user sees the same data; Plateau displays `roles` and must not build
  behaviour on the names.
- **No revoke/logout endpoint.** Sign-out drops the token on the Plateau side; the
  engine's in-memory session expires on its own. A real `POST /v1/logout` is small
  engine work.
- **No refresh token.** Re-login is the refresh; a 12-hour session that ends forces a
  sign-in. Acceptable for now.
- **The engine's `/sql` console has no token field**, so Plateau does not link to it; its
  `POST /v1/sql` would 401. Engine work.
- A Plateau restart loses every session (they are in memory). That is the same trade as
  the engine restarting, and re-login is cheap.

### 8.10 Stored calculations: Phase A done, B/C parked
The idea — Plateau-authored calculations stored in the engine so every front-end sees
them, replacing Infor's internal rules — was assessed and **not built** beyond its first
phase. The design is recorded in `docs/ENGINE-PROTOCOL.md` under *"Reserved: stored
calculations (NOT implemented)"*: the `Calculation` object (canonical AST, optional
authoring text, kind `measure`/`member`, dependencies), optional discovery
(`describe.calculations` or `#Calculations`), a `supportsStoredCalculations`
capability, and evaluation-by-name with the engine as the only evaluator.

**Phase A (done): client-side drafts.** Because the engine stores nothing, the
definitions now live where they can honestly live without engine work — the workbook:

- `src/web/calculations.ts` holds the draft shape: name, kind, Plateau-dialect source
  (`formula`), dataset name (+ `engineUrl` for remote), `origin: 'local'`. The dataset
  is bound by NAME because a restarted server re-seeds under new ids.
- `WorkbookState.calculations` is normalised by `workbookFile.ts` (a missing list is
  empty; a malformed entry is dropped with a warning; a non-local origin is refused,
  never mistaken for a draft) and therefore travels in autosave, save, export and
  import.
- `createCalculated`/`deleteCalculated` keep the workbook list in step; a sync effect
  on dataset activation asks the server what it holds and re-registers anything missing
  (idempotent, no `dataset/selected` — that resets the workbook). This is what makes a
  server restart survivable: the engine forgets, the workbook does not.
- Tests: `calculationDrafts.test.ts` (23 checks) for identity/binding/planning;
  `workbookFile` round-trip and refusals (53); `verify-workbook.mjs` (48) creates a
  field, checks the draft in the saved file and the export, restarts its own server,
  reloads, and proves the field returns exactly once.

Remaining (deliberately not started):

- **Phase B — engine storage + evaluation.** The engine persists calculations, lists
  them in `describe`, and evaluates by name; Plateau would then read them as
  first-class instead of drafts.
- **Phase C — authoring.** A write path (engine write API or model-file workflow) with
  identity, revisions and permissions, so Plateau can create model objects rather than
  request-scoped formulas.

Why B/C stay parked:

- **Cross-dimensional references are the hard part.** An Infor rule can name members
  across the cube's dimensions; the coordinate scope (leaf vs consolidated vs the
  level the member is used at) is undefined, and it changes both semantics and the
  evaluator.
- **`measure` vs `member` are different objects.** A calculated member must appear on
  axes and interact with consolidation weights; today's evaluator only does
  aggregate-measure expressions.
- **No authoring path.** The HTTP server is read-only by design; "visible to other
  front-ends" needs engine storage *and* a way to write it, which is roadmap work
  (client/server + security phases) before calculations.

Known limits of the Phase A behaviour: drafts belong to the active workbook/dataset, so
switching datasets starts a fresh workbook (as sheets already do); a remote dataset
must be reconnected before its drafts can be registered; and none of this is visible to
another front-end.

### 8.11 Engine fixture findings (for the OLAP session — do not edit their tree)
The seed fixture `examples/Plateau/hierarchy-parent-child.csv` does not represent what
it appears to, and it is the only fixture using `.import_pc` (no engine test covers it):

- **It is a cross-product printed as parent/child.** Every `Category: X` appears under
  four regions, but `Hierarchy::link` enforces one parent and re-parents the existing
  member. The loaded `CostCentre` tree therefore has category children only under
  `Region: South` (last row wins), with East/West/Central demoted back to leaves — 7 of
  the intended 16 relations survive. Confirmed with a read-only `#Edges` query.
- **The re-parenting is silent.** `.import_pc` discards `Ok(Some(old_parent))` from
  `add_component_in_with_warnings`; only promotion warnings are printed. A warning here
  would have caught the fixture.
- **The weights are all 1.0**, although the generator comment and the fixtures README
  claim "two negations: Profit is revenue minus cost"; `CostCentre` also has
  `rowCount: 0`, so no rollup is ever computed. Even the warning path is not exercised.
- **No seed assertion covers it** (`seed.sql` checks Sales/Pivot/RegionAttr and
  `.tree Cities All`, but nothing for CostCentre).

Proposed (not done): make the tree unique-membered with a genuinely signed weight and
leaf facts derived from the sample, assert the rolled-up total in the seed, and make
promotion **erase** the orphaned leaf values (the current behaviour keeps them
unreachable but persisted) plus warn on re-parenting. The fixture generator that produced
these files (`scripts/export-engine-fixtures.mjs`) had the same false comment; it was removed
with the sample.

### 8.12 Maintenance pass (audit results)
Run after the analytics work, with no feature changes. What was found and fixed:

- **Dead declarations.** `tsc --noUnusedLocals --noUnusedParameters` is now clean.
  Removed: unused aggregate locals (`minNum`/`maxNum`), two unused engine helpers and
  parameters, unused imports (`QuerySpec`, `Aggregation`, `QueryResponse`, a test
  helper), an unused `MEASURE_CHANNELS` constant, an unused dashboard callback, and an
  unused test helper pair. `noUnusedLocals`/`noUnusedParameters` stay OFF in
  `tsconfig.json`: the strict run is a periodic audit, not a build gate, because test
  code legitimately keeps helpers for readability.
- **The Vite React plugin was imported but never installed.** The config now has
  `plugins: [react()]`, so dev mode gets Fast Refresh instead of silently building a
  plain esbuild JSX transform. This was invisible in every build and every browser
  harness.
- **One 1.4 MB bundle.** ECharts, React and application code are now separate chunks:
  app 156 kB, React 142 kB, ECharts 1.14 MB (gzip 45 + 45 + 382 kB). An app-only change
  no longer invalidates the chart library in a user's cache. `chunkSizeWarningLimit` is
  1200 with a comment; ECharts is inherently large, and lazy-loading the chart engine
  on first render is the next step if the initial parse becomes a problem.
- **Two unused dev dependencies.** Root `esbuild` and `tsx` were removed and the lockfile
  regenerated with `pnpm install --lockfile-only`. `tsx` cannot run in this sandbox at
  all (see ENVIRONMENT.md); `esbuild` remains as Vite's transitive dependency, and
  `allowBuilds` stays required. A fresh install will no longer hoist the stale copies.
- **Nothing checked the real engine's wire.** `scripts/verify-engine.mjs` is new:
  read-only, 33 checks (capabilities, discovery, describe, grouped SUM, dimension
  filter, limit, unknown cube/field refusals, engine-evaluated expression, division by
  zero as `null`). It skips protected checks without credentials rather than failing,
  and distinguishes "engine unreachable" (exit 2) from a wire failure (exit 1). Run
  against a transient seeded auth-enabled engine at d6b02e0: **33 passed, 0 failed,
  0 skipped**. It also confirmed the engine's catalog still calls the column hint
  `suggestedKind`; the script accepts both that and the response `kind`.
- **Docs hygiene.** All local links in README/HANDOVER/ENVIRONMENT/ENGINE-PROTOCOL
  resolve (30 checked, one stale `17-map-fallback.png` reference removed along with the
  paragraph describing a Map mark that is deliberately absent). No TODO/FIXME markers
  remain in source, tests or scripts.

Left deliberately: no CI (harnesses need Chrome and the wider sandbox), the ECharts
chunk is not lazy, and the auth-ready engine used for evidence is a throwaway process
seeded from the engine tree's `seed.sql` on this machine, so the run is reproducible but
not a recorded CI job.

### 8.13 Suite contract v1 adoption (handoff 001)
The suite contract moved to `contract/` (contract-owner session) and the owner's static
audit of Plateau at HEAD `02e84d8` found it conformant at **T2** with seven gaps. The
addressed handoff is `contract/handoffs/001-plateau-contract-v1.md`; all seven actions
are now implemented:

1. **Contract pin.** `docs/ENGINE-PROTOCOL.md` is declared a **pinned mirror of suite
   contract v1** (not the source), pinned 2026-10-28 and verified against engine commit
   `d6b02e0`; the normative text is `contract/PROTOCOL.md` and a disagreement is a
   contract bug. README and §3 above point at the contract, not just the mirror.
2. **System cubes.** `CatalogResponse.isSystem` is typed and carried; the probe flags
   `#` cubes, the Connect picker hides them, join discovery skips them, and
   `POST /api/datasets/remote` refuses one with `400 invalid_argument` (the route is
   reachable directly). `verify-connect` pins the flag and the refusal.
3. **Error codes.** All thirteen contract v1 codes are accepted; `forbidden`,
   `unknown_member`, `consolidated_write`, `save_failed` and `method_not_allowed` no
   longer collapse to `engine_error`. `httpTransport` tests each one over the wire.
4. **Measure-scope filters (§11.3 / D4).** Measure scope is closed unless the report
   carries an explicit `measure` list — in the dialogs and in server-side validation
   (`unsupported_filter` before the wire). The global list is no longer inherited for
   measure scope, which is what produced a Top/Bottom control that always 400'd.
5. **`datePart` (§11.1).** Never forwarded: a remote query with a date part is served
   by materialising the rows and truncating them with the local engine, the same
   fallback shape as LOD (bounded by `maxRows`, refused as `row_limit` when truncated).
   The `remoteDataset` suite asserts the engine receives no `/query` for such a view and
   that the aggregation respects the buckets.
6. **T4 declared, not implemented.** Plateau is a read-only analytics client in v1:
   `capabilities.supportsWrite` is typed for mirror completeness but deliberately not
   consumed. This is recorded in README ("Contract conformance"), the mirror, and the
   handoff — a declared tier, not an accident.
7. **Tier declared.** **T0–T2 achieved; T3 optional not adopted; T4 not adopted**, with
   evidence in README and the `contract/STATUS.md` ledger row.

Verification for the claim:

- `npm test`: **792 checks in 23 suites**, exit 0.
- `npm run typecheck`: exit 0.
- `npm run verify:engine` against a throwaway engine built from engine HEAD
  `d6b02e0` with authentication ON (a temporary user created out-of-band, private port,
  scratch database seeded from the engine's own `seed.sql`, process killed afterwards):
  **33 passed, 0 failed, 0 skipped** — including the 401-without-token check, login, and
  the protected read/query checks against the seeded `Sales` cube. The engine-side
  conformance checker remains the owner's evidence for the server.
- Browser suite: **547 checks in 16 harnesses**, including `verify-auth` (45) and
  `verify-connect` (84, now covering system cubes) and `verify-join` (38) against a
  transient seeded engine.

Known residuals (reported, not hidden): §11.4 (`value` + measure-dimension axis) is not
sent by Plateau — the request builder only emits specific measure members and the
measure-dimension column is hidden from the shelves, so there is no path to that
combination; §11.7 (COUNT over text) remains an
engine quirk, and Plateau's local inference keeps text columns out of measures; §11.8
(grouped-no-measures duplication) surfaces only for a remote dimension-only query, and
Plateau's picker/filter values come from `domainFor`, not those rows. The engine smoke
test learns the cube's shape from `describe` and uses `value`, so it exercises
measure-less cubes directly; measure-dimension cubes are exercised by the new
`remoteDataset` block and by a live Patricia `Orders` registration.

### 8.14 Chart text was crowded in small multiples
A screenshot showed a small-multiple pane where three region labels shared one narrow
axis — overlapping — while the pane's product name was repeated as a nested axis label
under the bars, and five value ticks squeezed into ~70 px of plot. The split dimension
was being treated as an ordinary placed dimension by the nesting code, and panes had a
220 px floor that was narrower than the labels.

Fixed:
- **The split dimension is excluded from nesting** in the bar-like and line builders —
  the pane title already names it. The line builder also no longer creates one line per
  product inside a pane; the pane dimension is not a series.
- **Compact pane layout** (`sheet.paneBy`): category labels rotate at three or more
  categories, are capped at 14 characters with an ellipsis, and use the 10 px font; the
  value axis asks for three ticks and enables its overlap hider; margins are tightened
  (top 12, bottom 58) so the plot is not a thin strip.
- **Panes are at least 260 px wide and 200 px tall**; the grid wraps to another row
  rather than squeezing charts below that. `verify-viz` grew 40 → 49 checks and
  `axisNesting` 20 → 33, including an assertion that the split dimension never appears
  in the axis labels and that a full-width chart keeps the roomy base layout.
  Screenshot: `docs/screenshots/67-small-multiples-labels.png`.

### 8.15 Disconnect / reconnect a remote dataset
A remote engine dataset could be registered and switched to, but never removed from
the app; after an engine restart the registration and token were gone, and the only
way back was to open Connect and retype the URL, cube and display name from memory.
Switching datasets also silently left every previous remote registration in the list.

- `DELETE /api/datasets/:id` already existed but had no caller. The toolbar now shows
  **Disconnect** and **Reconnect** while the active dataset is remote.
- **Disconnect** asks for confirmation, unregisters the dataset, refreshes the list
  and falls back to another local dataset when one exists (otherwise the empty
  start state). It does **not** sign the engine out — several datasets can share an
  engine URL, so the dialog's existing **Sign out** stays the only session-level action.
- **Reconnect** opens the normal Connect dialog pre-filled with the dataset's
  `engineUrl`, the new `engineDataset` cube name and its display name. Nothing is
  re-registered silently: the usual Test/Add dataset flow (including sign-in) runs, so
  this is also the recovery path after an engine restart.
- The cube name is now stored in `DatasetMeta` (`engineDataset`) and returned by both
  the list and detail routes, so the pre-fill does not depend on the display name.
- `verify-connect` grew 84 → 97 checks: the two actions appear only for a remote
  source, Reconnect pre-fills all three values, Disconnect confirms and reports what
  was removed, the remote source disappears and the local test fixture becomes active, and a
  full Connect brings the same remote dataset back with its fields.
  Screenshot: `docs/screenshots/36-disconnect-reconnect.png`.

### 8.16 No built-in sample; demo content instead
Plateau used to seed a bundled “Sample - Superstore” whenever the server started with no
datasets. That fixture was separate from Patricia’s model and made it unclear which data a
workbook was showing: a workbook records field names, not a dataset binding, so opening
content against the sample looked correct while testing the wrong source. The previous demo
request had also produced four **code** demos, not content.

- **Removed the bundled sample from the product.** `src/server/index.ts` starts empty;
  `loadSampleDataset`/`samplePath` and `data/superstore.csv` are gone. `start.cmd` no longer
  generates it. The empty state is explicit: “No data source yet” with Upload CSV and
  Connect actions.
- **Test-only fixture.** `test-fixtures/superstore.csv` exists only for tests. `npm run
  test:server` (`scripts/test-server.ts`) seeds it under the name “Test fixture -
  Superstore”; `verify-retry` and `verify-workbook` launch that server, and the README tells
  browser-harness users to do the same. `verify-ui` now checks for the fixture instead of a
  sample.
- **Content lives in `Examples/`.** `Examples/data/Superstore.csv` is the Patricia v2 source
  with its headers renamed to the v2.2 SQL-safe identifiers (`SubCategory`, `OrderDate`, …;
  SHA-256 `516D91F3…`, values unchanged); four workbook JSONs compose an executive overview,
  a sales deep dive, a calculations/LOD tour and a 14-sheet visual gallery. No app code, no
  second front end.
- **Opening content with calculation drafts self-heals.** The first query can run before the
  drafts are registered; the app now re-runs both the active sheet (`columnsKey`) and every
  dashboard panel (`datasetRevision`) when the column set changes. The calculations example
  opens with zero errors instead of four “unknown field” panels.
- **Evidence:** all four example workbooks loaded through the real UI from an empty server:
  5/1, 6/2, 3/1 and 14/1 sheets/dashboards, screenshots in `Examples/docs/`, zero view
  errors. Full suite **812 unit / 569 browser**, with `verify-connect` at 97 and
  `verify-workbook` at 97.

### 8.17 Measure-dimension cubes: members become measures
Patricia's `Orders` stores the four raw CSV measure columns as **members** of one
`Measure` dimension, with the values in cells. `describe` reports the dimension and its
cardinality but not the member names, so Plateau's schema mapped that column as one
field called `Measure` and hid Sales/Profit/Quantity/Discount. That is not a data problem:
the wire shape is contract v1 (§3.1/§3.2), and the engine answers `measures: [{"name":
"Sales"}]` correctly.

- `RemoteBackend.schema()` now detects `measureDimension` on a non-attribute cube, reads
  its domain **once** at registration (`groupBy:[Measure], measures:[], domainFor:[Measure]`),
  and returns one synthetic numeric measure per member in display order. The storage column
  itself is filtered out of the data pane. Attribute cubes keep their columns because their
  measure dimension names attributes, not measures.
- Queries send member names (`Sales`, `Profit`), never the measure dimension in `groupBy`;
  §11.4's forbidden combination remains unreachable. `value` is still available to the
  engine and smoke test for measure-less cubes, but the UI exposes the actual measures.
- `rowCount` remains the contract's stored-cell count (22,240 for four measures over 5,560
  line items); it is metadata, not a claim that the cube has 22,240 line items.
- Evidence: a live registration against the transient shared v2 database produced 22
  columns — 18 dimensions plus `Sales`, `Profit`, `Quantity`, `Discount` — and a
  `Region × SUM(Sales)` query matched Patricia's totals. The unit block
  `measure-dimension cubes expose their members as measures` adds six checks
  (`remoteDataset` 43 → 49; full unit 806 → 812). Documentation in
  `docs/ENGINE-PROTOCOL.md` explains the expansion. No wire change.

### 8.18 Sorting by a measure on the wire
After measure dimensions were expanded, sorting a remote view by `SUM(Sales)` failed with
`Invalid argument: orderBy names unknown output column 'Sum of Sales'`. The browser's
`spec.sort.field` is the **client output label** (`Sum of Sales`, `Average of Profit`),
because that is the name it uses to find the rendered column; the engine's output column is
the **measure member name** (`Sales`, `Profit`), with the human label carried separately in
`measureLabels`.

- `specToRequest` now maps `spec.sort.field` back through the fields in the request:
  measure fields use the same label map as the renderer (`Sum`, `Average`, `Median`,
  `Minimum`, `Maximum`, `Count`, `Count Distinct`, `Std. Deviation`, `Variance`,
  `Attribute`) and send the bare field name; dimension sorts keep the dimension name.
  A caller that already sends the engine vocabulary is accepted unchanged.
- The fake engine in `protocol.test.ts` now translates the wire's measure-name ORDER BY back
  to its local `Sum of Sales` column, so the local/remote parity test still means what it
  says instead of accidentally encoding the wrong boundary behaviour.
- `protocol` grew 56 → 58 checks (SUM label, Average label, dimension sort). Full unit suite
  **814 checks / 23 suites**; typecheck clean. No wire change.

### 8.19 Dimension-only rows repeated once per measure
A view with only `State` on the shelf against Patricia `Orders` showed Washington four times,
Michigan four times, and so on. The engine was doing exactly what contract §11.8 records: on
a cube with a measure dimension, a grouped query with **no measures** returns each group once
per measure member. It is a pre-existing storage-shape quirk, not four duplicate states.

`RemoteBackend.query` now detects a no-measure query against a measure-dimension cube and
collapses identical output rows before returning the result. The distinct values and their
order survive; `domainFor` remains the path for picker values, and a measure-less cube is
untouched. This matches the contract's warning that clients must not render the raw
no-measure row shape as a distinct list.

`remoteDataset` grew 49 → 51 checks (four duplicate rows become two, in order). Full unit
suite **816 checks / 23 suites**; typecheck clean. No wire change.

### 8.20 Two causes of labels below the bars
A row chart with `SUM(Sales)`, `Region` and `State` on Columns, `SUM(Quantity)` on Rows, a
`State` label and **small multiples by Region** showed every State label below its bar.

1. `Region` was picked as the category axis by `pickCategoryEncoding` because it was the first
   dimension on Columns, even though every pane is already titled with it. `State` then became
   a nested second axis level under a blank `Region` line; the blank line is part of the
   label's box, so the visible State text was pushed down.
2. Even after the axis became `State`, the row mark still treated `Quantity` — a measure on
   the **category** shelf — as a second clustered series. The category label is centred on the
   whole cluster, so it sat below the visible Sales bar while the tiny Quantity bar occupied
   the other half of the slot.

`pickCategoryEncoding` now takes the sheet's `paneBy` field and skips it while choosing the
category axis, falling back to it only when it is the only dimension. `buildBarLike` now only
takes series measures from the **value shelf** (Columns for a horizontal bar, Rows for a
vertical one); a measure on the category shelf is not plotted as a bar. A second measure on
the same value shelf is still a clustered comparison. In the reported view the axis is
`State`, one Sales series is drawn, labels are one line and centred on their bars, and all
four region panes render.

`axisSelection` grew 34 → 36 checks (pane field skipped; sole-pane-field fallback) and
`axisNesting` 33 → 36 (wrong-shelf measure is not a series; same-shelf measures still are;
category labels are the non-pane dimension). Full unit suite **821 checks / 23 suites**; new
bundle `index-ChN67zrz.js`. No wire change.

### 8.21 Multiple attribute joins and an editable join setting
The engine gained additive multi-join wire support (`joins[]` + `capabilities.maxJoins`);
the owner accepted D29 and the engine implemented it at `bd1173d` (documented `2efab62`).
Plateau previously had one immutable join chosen in the Connect dialog, so the capability
could not be used at all.

- `RemoteBackend` now stores an ordered join list. Schema synthesis appends every joined
  attribute, each tagged with its conformed key; a collision throws instead of silently
  dropping a field. Queries send the single `join` shorthand for one join and `joins[]`
  for two or more, gated on `maxJoins > 1`; the attribute-key grouping translation loops
  over every join.
- The server owns validation in `src/server/joins.ts`: one join per distinct primary
  dimension, attribute-table targets, conformed and projected keys at query time, known
  attributes, no attribute collisions, and the engine's join limit. Registration and
  `PUT /api/datasets/:id/joins` share it. The route validates before changing anything and
  restores the previous joins if schema rebuilding fails.
- Dataset metadata includes `joins`, so the new toolbar **Joins…** dialog pre-fills the
  current selection from `GET /api/datasets/:id` candidates, permits add/change/remove, and
  saves through the new route. The active query re-runs because the columns key changes;
  no Disconnect/Reconnect is involved.
- UI/UX rule kept: attributes are output-only, LEFT joins, missing values blank/null; the
  dialog states that a key must be in the view and that this model has no attribute cubes
  when candidates are empty.

Evidence: `join` grew 28 → 34 checks, `remoteDataset` 51 → 54, new `joinSelection` 9 and
`joinAPI` 12; full unit suite **851 checks / 25 suites**; typecheck clean; bundle
`index-CegxDIG3.js`. Live UI verified in headless Chrome; the server API lifecycle is
covered against a stub engine. The shared model still has no attribute cubes, so the
dialog correctly explains why joins are unavailable until the model gains them.

### 8.22 Connection-only and workbook-owned data sources
The previous flow asked the user to choose one cube and one join at connect time. That
conflated connecting, table selection and model configuration. It was replaced with:

- **Connect** takes only the engine URL, sign-in and display name. It stores a
  workbook-owned `Connection` (URL/database/name; no credentials).
- **Data Source** is a full-screen screen reached after connecting. It lists the
  connection's cubes, allows several independent **fact cubes**, and attaches attribute
  cubes as joins per fact cube. There is no arbitrary table-join canvas: attribute joins
  are the only joins Patricia supports, one per conformed dimension.
- A data source may contain multiple unjoined fact cubes. Each is a separate query root;
  a sheet stores `tableId`, and the toolbar Table selector changes the root for that
  sheet. A change clears incompatible shelf encodings rather than silently keeping
  fields that no longer exist.
- A dashboard resolves each panel's dataset from its own sheet's fact cube, so panels
  from different roots can coexist.
- The workbook stores connections, data sources, fact cubes, joins and sheet table ids;
  the registered server datasets are rebuilt from that definition. Workbook format is
  now **v2**; older files load with empty connection/data-source lists.
- The old `ConnectDialog`/`JoinDialog` components were removed. No Tableau import or
  fact-to-fact join was added.

Evidence: `workbook file` grew 73 → 78 checks (connection/data-source round trip,
sheet table roots, legacy empty defaults); full unit suite **856 checks / 25 suites**;
typecheck clean; bundle `index-C27zExKN.js`. A live connect → Data Source → Save flow was
verified in headless Chrome against 8080: the Orders fact cube registered, the data pane
showed its 18 dimensions and 4 measures, and the Table selector appeared. The full browser
suite was rerun later (§8.29): the remote-engine harnesses were updated to this flow, and the
run exposed and fixed the disconnect/sign-out regressions recorded there.

The connection dialog's controls were also found flush against the dialog edge; its body
now lives in `.connect-body` with normal padding and full-width inputs, and its actions use
the standard footer spacing.

Residual: data sources are workbook-owned but are not automatically re-registered after a
Plateau server restart; opening **Data source** and saving restores them. Rehydration and
the browser harness update are the next work items.

### 8.23 Unused configured joins were projected onto every query
With `D_Month` configured as a join on `month_key` but no month attribute on the sheet,
ordinary charts failed with:

> join 1 ('D_Month'): ... conformed dimension 'month_key' is not projected

`RemoteBackend` sent every configured join with every query, while
`resolveAttributeGrouping` only substituted the key when an attribute was actually on a
shelf. The engine therefore saw a join whose key was not in `groupBy`.

The grouping translator now returns the joins whose attributes the query actually uses,
and `query` sends only those. A configured but unused join does not travel; a sheet using
`month_attribute` still gets `month_key` projected and the `D_Month` join; two attribute
joins are sent as `joins[]` only when both are used. The keyless legacy case is unchanged:
the client does not invent a key; the engine rejects it.

`join` grew 34 → 35 checks (unused configured join not sent; used join still sent).
Full unit suite **857 checks / 25 suites**; no wire change. The fix is server-side, so the
running Plateau process must be restarted to pick it up.

### 8.24 Duplicate attribute names across attribute cubes (handoff 027)
The operator's model has a `name_zh` member in both `MonthAttr` and `CountryAttr`. A query that
attaches both joins cannot work: the engine appends one output column per attribute **named
after the member**, so the two `name_zh` columns collide and PROTOCOL §5.8 answers
`400 invalid_argument`. The identity is already right — `(cube, member)` distinguishes
`MonthAttr.name_zh` from `CountryAttr.name_zh`; it is only the flat result table that has no
separate output name. `/v1/sql` is not an escape either: one LEFT join maximum, and projection
aliases are not honoured.

This cannot be fixed client-side alone: the request has no way to name the two output columns,
and Plateau's join validation (`src/server/joins.ts`) currently rejects the duplicate member
name before the query. Tableau's semantic layer solves the same problem by keeping the
per-table field identity private and presenting unique display names, alias-qualifying the
generated columns; the equivalent here is an optional per-join `aliases` map plus a
`supportsJoinAlias` capability — identity unchanged, output name opt-in, `400` on
resolved-name collisions.

Filed as contract handoff **027** (PROPOSED) with a contract/REQUESTS.md intake line; no
code changed at that point. Zero-wire-change fallback: rename the members globally
(`month_name_zh`, `country_name_zh`), which works with the current engine. The Plateau
display-name/aliasing layer follows contract triage; see 8.25 for the implemented adapter.

### 8.25 Joined-attribute output aliases implemented (handoff 027 / D31)
The contract side landed: PROTOCOL §5.8 now allows an optional per-join `aliases` object
(member name → output column name) and a `supportsJoinAlias` capability; identity stays
`(cube, member)`, collisions are decided on resolved output names, and `orderBy`/`columns`/
`columnMeta` use the resolved name.

Plateau's adapter is implemented client-side, gated on the capability:

- `JoinRequest.aliases` and `Capabilities.supportsJoinAlias` are in the protocol types.
- `prepareJoins` is identity-aware: the same member name in two different attribute cubes is
  legal, and a member colliding with a cube column is legal, **only** on an engine that
  advertises `supportsJoinAlias`. On an older engine those selections are still refused, now
  with an `unsupported_join` message naming the capability and the rename fallback.
- `RemoteBackend` derives display names deterministically: **every** colliding member name is
  qualified by its conformed dimension, symmetrically — `month_key.name_zh` and
  `country_key.name_zh`, not one plain and one qualified. A third `name_zh` from a third
  attribute cube simply becomes `<its key>.name_zh`; a collision with a base or calculated
  field is qualified the same way (the base column keeps its name). The schema exposes the
  resolved names, `joinedVia` still names the key, and the query sends the **member** identity
  plus only the needed `aliases`; the conformed keys are projected and `orderBy` resolves
  against the same display name.
- A query sends **only the attributes it uses**, not every attribute configured on the join.
  Sending the whole configured list made the engine append all of them, so a table mark showed
  columns the user never chose ("choosing product_name shows all of D_Product"). The data pane
  still offers every configured attribute; the request now carries just the ones on a shelf.
- No workbook-format change: joins stay `{cube, using, attributes}` and aliases are derived
  from join order, so re-registration/restart reproduces the same names. Existing workbooks
  keep working because aliasing appears only where the dataset was previously impossible;
  after the symmetric rename, a sheet that referenced the old plain `name_zh` must re-add the
  now-qualified field.

Evidence: `joinAlias` suite **26** checks (symmetric names, two- and three-way duplicates,
member+alias on the wire, only used attributes travel, base-column collision, capability
refusal, unique-attribute backward compatibility); `join` 35→36; `joinSelection` 9→12;
`joinAPI` 12→16; full unit suite **891 checks / 26 suites**; typecheck clean; bundle
`index-C27zExKN.js` (unchanged — the client-side change is type-only).

**Live status (2026-11-23):** the engine side is live — the user promoted the alias pair at
00:22 and capabilities report **15 keys with `supportsJoinAlias: true`**; joins now work in the
app. Commit **`68e6b5d`** is the symmetric-name + used-attributes correction; the Plateau
server must be restarted to load it, and sheets that used the old plain `name_zh` need the
qualified field re-added.

### 8.26 Browser tab icon
Plateau had no favicon, so its tab showed the browser's generic page icon while MiniSheet and
Object Explorer each had a distinct one. Added `public/favicon.svg` — a flat-topped mesa in the
app's accent blue with a green measure baseline, deliberately a different silhouette from the
grid icons of the other two apps and readable at 16 px — and linked it from
`src/web/index.html` together with a matching `theme-color`. Vite's `publicDir` copies it to
`dist/web`, and the Express static host serves it.

Verified against the built app on a private port: `GET /favicon.svg` → **200**,
`image/svg+xml`, 419 B; the served page carries the `<link rel="icon" …>`; the app bundle
is unchanged by that change. Client-only — no contract/wire change. This satisfies the
Plateau part of the owner-coordinated favicon item in `contract/REQUESTS.md` (2026-11-02).

### 8.27 Date dimensions (handoff 028 / D32)
The contract accepts date-typed dimensions: `describe` reports `dataType: "date"`,
`logicalType`, optional `granularity` (`month` for `YYYY-MM` keys), and date `min`/`max`;
`groupBy[].datePart` is feature-detectable via `capabilities.dateParts`; date-range filters
via `supportsDateRangeFilters` (PROTOCOL §3.2/§5.2/§5.4, §11.1 resolved).

Plateau's phase-1 adapter is implemented ahead of the engine release, gated so today's engine
is unaffected:

- `engineColumnToSchema` carries `dataType: "date"`, `logicalType` (a `datetime` keeps its
  logical type but is treated as a date by the renderer) and optional `dateGranularity`;
  `describeColumns` exposes it to the browser.
- Canonical month keys `YYYY-MM` now parse as dates (first day of the month, UTC) and infer as
  temporal, so the existing client-side fallback can bucket a month-granularity key.
- The date-level menu is restricted to levels no finer than the column's granularity (a
  `month` key offers Year/Quarter/Month, not Week/Day).
- A query sends `datePart` and skips row materialisation only when `capabilities.dateParts`
  lists the requested level and the column's date type/granularity permits it; otherwise the
  old local fallback is kept.
- Date-range filters (`between`/`gt`/`gte`/`lt`/`lte`) are accepted on a date-typed dimension
  only when `supportsDateRangeFilters` is true, both in the server's pre-wire validation and
  in the filter dialog. `filterOperators` itself stays `in`/`equals`/`notEquals`.

Evidence: new `dateDimension` suite **18** checks (month parsing/inference, schema granularity,
pushdown only with the capability, local fallback, finer-than-granularity fallback, range
filter gating); full unit suite **909 checks / 27 suites**; typecheck clean; bundle
`index-Ddw-Ub3t.js`.

**Live status:** the engine release is live (`serve C3F61BBF…`, 17-key capabilities with
`dateParts` and `supportsDateRangeFilters`). The shared engine now has `.date month_key month`
saved; Plateau 5180 re-saved the data source, `/api/datasets` reports `month_key` as
`dataType: "date"` / `dateGranularity: "month"`, and the operator confirmed month- and
quarter-level grouping in the app. API checks returned the expected 2023/2024/2025 sums and the
Jan–Jun 2023 range rows.

### 8.28 Line style (straight / curved / step)
Line and area charts had `smooth: true` hard-coded, so every line was wavy with no way to change
it. The sheet now carries an optional `lineStyle`:

- **Straight** (default, and what an absent key means): point-to-point segments, the Tableau
  default;
- **Curved**: ECharts smoothing (the old behaviour);
- **Step**: holds each value until the next point.

The Marks card shows a **Line style** selector only when the effective mark is line or area.
`straight` is dropped from the saved workbook (it is the default), so only a deliberate
curved/step choice is stored; the workbook reader validates the value and warns on an unknown
one. The forecast dashed line is independent of the history line's style.

Evidence: `axisNesting` +3 checks (straight default, curved smoothing, step='middle');
`workbookFile` +1 (line style survives the round trip); full unit suite **913 checks / 27
suites**, typecheck clean; bundle `index-BAyvkDiT.js`. Client-only — no contract/wire change.

### 8.29 Connection/data-source regressions and the date fallback (2026-11-30)

The connection refactor (§8.22) left the remote-engine browser harnesses and three
product behaviours behind. Rerunning the suite exposed them; all are fixed.

- **Harnesses updated to Connect → Data Source.** `verify-connect` (97 → 104) now
  connects with only a URL and display name, asserts the Data Source screen lists the
  fact/attribute cubes, adds `Sales`, saves, and then exercises the query, pill menu,
  calculated fields, null cells and filter scopes against the registered dataset.
  `verify-auth` (45 → 50) drives the inline sign-in gate and the Data Source save;
  `verify-workbook` expected workbook format 1 and now expects 2. `verify-join` is
  conditional: it skips unless an engine with the SEEDED `Sales` + `RegionAttr`
  catalogue is supplied (and credentials if that engine requires auth), because the
  shared demo model has no attribute cubes.
- **Disconnect was unreachable and incoherent.** The toolbar only showed it when no
  data source was active, so every saved source hid it. It now shows for any remote
  fact cube. Disconnecting also removes that fact cube from the workbook data source
  (and the source once empty), clears sheet `tableId`s that pointed at it and drops
  `activeDataSourceId` when the source is gone. `activeDataSource` no longer falls
  back to `dataSources[0]`, so "no active data source" is a real state.
- **Sign-out was lost.** The refactor removed the only Sign out control while leaving
  the logout API and a comment that claimed it existed. The Data Source screen now
  reports the signed-in user/roles and offers **Sign out**; it drops the server-side
  session and says the next query will ask for a sign-in.
- **Date levels on a measure cube returned nulls.** The local date fallback
  materialised `sample` rows, but sample carries a measure-dimension *value* without
  the member name (§4.1), so no `Sales`/`Profit` column existed and every measure was
  null — the live handoff-029 symptom. A measure-dimension cube now pushes the same
  grouping at the stored granularity (year/quarter/month keys canonicalised to a day)
  and rolls the buckets up locally with the same aggregate. Only SUM/COUNT/MIN/MAX
  are recomposable; AVG/COUNTD and calculated measures are refused with the reason
  rather than charted as a wrong number. `remoteDataset` 54 → 60.

Evidence: unit **919 / 27**, typecheck clean; browser **543 checks in 15 harnesses**
(`verify-join` skipped with its reason); `verify-engine` 10 public checks + 1 auth skip
(33 with credentials); bundle `index-8-qsMNaR.js`; committed `bda39ab`. Live 5180
serves that bundle; it must be **restarted** for the server-side date fix. The shared
engine still reports `month_key` as `string` (the saved database has no date role), so
the operator's `.date month_key month` + `.save` remains the root fix; until then the
new fallback computes the buckets instead of nulling them.

### 8.30 Heat-map colour scales (2026-12-01)

The heat map's ramp was the hard-coded `SEQUENTIAL` blue. `Sheet.palette` existed in
the sheet model and was carried by workbook files, but nothing read or set it. It is
now the per-sheet heat-map ramp:

- `HEAT_PALETTES` in `viewModel.ts`: **Blue** (id 0, the default), **Red-Yellow-Green**
  (1), **Viridis** (2), **Warm** (3), **Grayscale** (4), each with a hint.
- The Marks card shows a **Color scale** select when the effective mark is a heat map.
  The `sheet/palette` reducer stores the choice; the default blue is dropped from the
  saved sheet, exactly as `straight` is for line style.
- `buildHeatmap` uses the chosen ramp for `visualMap.inRange.color`, so the cells and
  the legend agree. An absent, unknown or future id falls back to blue.
- The workbook reader accepts only a known id and warns on an unknown one; the
  round trip already carried `palette`.
- Tests: `axisNesting` +3 (default blue, Red-Yellow-Green recolours the visual map,
  unknown id falls back), `workbookFile` +2 (round trip, unknown warning), and
  `verify-viz` +3 (default ramp, control offered, live recolour).

Evidence: unit **924 / 27**, typecheck clean; browser **546 checks / 15 harnesses**;
bundle `index-Dediozfg.js`; screenshot `72-heatmap-red-yellow-green.png`. Client-only —
no contract or wire change.

### 8.31 Sized points: Circle/Square area from a second measure (2026-12-01)

The two-measures/one-dimension chart: a dimension on the category axis, one measure
on the value axis, and a **second measure on Size for the mark's area**. Circle and
Square used to be bars with a border radius, so the Size shelf — offered on every
mark — was a silent no-op; only scatter read it.

- **`buildPointLike`** now builds Circle/Square as ECharts scatter series on a
  category axis. `symbolSize = 8 + 40·sqrt(|size| / max)`, so the mark's AREA (not
  diameter) follows the measure; a missing size keeps a 12 px default. Colour still
  splits series, two value measures cluster with a small offset, reference lines
  attach to the first series, and the axis tooltip names the size measure and value.
- **`buildBarLike`** no longer takes the dead `symbol` parameter; column/bar rendering
  is unchanged.
- **The Size shelf no longer lies.** Circle/Square hints mention Size, and when a
  measure sits on Size for a mark that does not read it (bar, line, area, …), the
  Marks card says "Size is used by Circle, Square, Scatter and Treemap marks."
- Tests: new `sizedMarks` suite (18 checks: point series, area scaling, default size,
  colour split, clustered measures, reference lines, tooltip); `verify-viz` +10
  (series type/symbol, category axis, area variance, tooltip, bar ignores Size, hint).

Evidence: unit **942 / 28**, typecheck clean; browser **556 checks / 15 harnesses**;
bundle `index-Brb0wqm-.js`; screenshot `73-sized-points.png`. Client-only — no
contract or wire change. With exactly two measures, the *scatter* x/y form still needs
a third measure for area; this is the dimension-on-an-axis form.

### 8.32 Date filters are range-only (2026-12-01, parked)

The operator noticed that a date field can be given a **range** filter but not a
**month** level, even though the date pill offers Year/Quarter/Month. The two are
different operations:

- The pill's date level is `groupBy[].datePart` (contract §5.2) — it **truncates** a
  grouped date so each result row is a year/quarter/month. Every row still counts.
- A filter is a **row predicate applied before grouping**. The `Filter` model has
  `in`/`notIn`/`equals`/`notEquals`/`gt`/`gte`/`lt`/`lte`/`between`/null verbs; the
  wire contract (§5.4) adds only the date-*range* verbs on date-typed dimensions.
  There is no date-part predicate, and `RangeFilterDialog` uses `type="date"` inputs,
  so a month is typed as its first and last day.

Tableau's date filter has four modes — Range of Dates, Relative Dates, Month/Year and
Individual Dates. Plateau implements the range subset. Options discussed:

| Option | Buys | Cost |
| --- | --- | --- |
| **A. Date level in the filter** (Day/Month/Quarter/Year → one `between` range) | Pick `2023-01`; covers one specific contiguous period | Client-only, no contract change |
| **B. Relative presets** (this month, last 3 months, YTD) | Tableau's Relative Dates | Client-only; needs a reference “today” |
| **C. Date-part predicate on the wire** (`filters[].datePart`) | Month/Year filter: all Januaries, multi-select months, month-of-year | Contract change + engine work; needs a handoff |
| **D. Derived month field** (`MONTH([OrderDate])`) | Reusable month dimension | Local only today; remote needs C |

Decision: **leave it as is for now**; revisit if the operator asks. Today a specific
month can be filtered with `between <first day> and <last day>`, and on a local CSV a
`MONTH()` calculated field can be filtered categorically. No code changed.

### 8.33 Workbook parameters (2026-12-01)

A parameter is a named scalar the **workbook** owns — not a column and not an engine
object. The first slice covers definitions, controls and calculated fields; filters,
reference lines and parameter actions are deliberately not wired yet.

- **Definitions.** `parameters.ts` holds number, text, true/false and list types with
  a current value (and allowed values for a list). The workbook carries them in
  `parameters`; the file reader validates name/type/value and warns on bad entries.
  A name is the formula identity, so duplicates, empty names and brackets are refused.
- **Controls.** The data pane gains a **Parameters** section after Measures. Each row
  has an inline control; text/number commit on blur or Enter (committing per keystroke
  would re-register a field per character), boolean/list commit immediately. A dialog
  creates/edits/deletes the definition.
- **Calculated fields.** `[Name]` is replaced with the current literal before the
  server sees the formula (string values are quoted with doubled-quote escaping; the
  substitution skips quoted strings). The server validates/stores the resolved
  formula; the WORKBOOK draft keeps the parameterised source. Changing a value makes
  the calculation-sync effect replace the affected fields (remove then add) and re-run
  the view; the field editor pre-fills from the draft, not the resolved column.
- **Measure selector.** The same substitution supports a parameter-driven measure:
  `CASE [Pick] WHEN 1 THEN SUM([Profit]) WHEN 2 THEN SUM([Sales]) END`, or the
  shorter `IF [Pick] = 1 THEN SUM([Profit]) ELSE SUM([Sales]) END`. Every branch must
  be an **aggregate** on a remote source — the engine exposes no rows, so a row-level
  `CASE ... THEN [Profit]` is still refused with that explanation. The operator hit
  exactly that: the branches were bare fields. `verify-parameters` now switches
  Profit → Sales and checks the re-registered formula.
- **CASE/IF without ELSE.** Such a formula parses to an `if` node with
  `otherwise: null`. The server's LOD-detection walk dereferenced it, so the field
  registered and the first query failed with "Cannot read properties of null (reading
  'type')". Fixed in `dataSource.ts`; `remoteDataset` 60 → 64 pins IF and CASE
  without ELSE.
- **Safety.** Renaming or deleting a parameter that any calculation still references
  is refused with a reason; the value can always change.
- Tests: new `parameters` suite (28: literals, quoted-string safety, dependency
  detection, validation), `workbookFile` 81 → 85 (round trip + bad entries),
  `remoteDataset` 60 → 64 (conditionals without ELSE), and `verify-parameters`
  (41: create, use, change 2→3, 1.5× view change, reload persistence, measure
  selector, rename/delete refusal).

Evidence: unit **978 / 29**, typecheck clean; browser **597 checks / 16 harnesses**;
bundle `index-CENdiw_R.js`; screenshots `74-parameters-control.png` and
`75-parameters-calculated.png`. No contract or wire change — the parameter feature is
client-only, but the CASE-without-ELSE fix is in the **Plateau server**, so the
running 5180 process must be restarted to load it. Deferred: parameters in filters,
reference lines, titles and dashboard actions; date parameters; multi-value list
selection.

### 8.34 Formula-syntax regression suite (2026-12-02)

The CASE-without-ELSE crash and the lowercase-keyword bug were both things a formula
can do while still "parsing". The new `formulaSyntax` suite (109 checks) pins the syntax
layer:

- **20 valid formulas** — IF/ELSEIF/ELSE, simple and searched CASE, no-ELSE, nested,
  lowercase, comments, doubled-quote strings, LODs and unknown functions — must parse,
  and **every exported AST walker** (field references, aggregate slots, function names,
  aggregate calls, bare fields, `containsAggregate`, `containsLod`, LOD nodes) must run
  over the AST without throwing. That is the regression net for
  `otherwise: null`-style dereferences.
- **Classification table** — aggregate vs row-level and bare fields, including the
  operator's row-level `CASE ... THEN [Sales]` (refused on a remote engine) and the
  aggregate form that pushes down.
- **19 malformed formulas** — missing END/THEN, empty CASE, unclosed brackets, strings
  or braces, empty field reference, bad LOD keyword/colon/comma, trailing input and
  unexpected EOF — each must be a `FormulaError` with the expected message, never a
  `TypeError`.
- **Evaluation** — a conditional without ELSE returns null (not a crash and not zero),
  plus ELSEIF, nested, CASE, aggregate conditions and an unmatched aggregate CASE.
- **Vocabulary** — IF/SUM/LEFT reporting, bare vs aggregate fields and the
  `AggregateCall` shape.

Found and fixed: `parseIf`/`parseCase` consumed the keyword with a case-sensitive
`expect('ident', 'IF'/'CASE')` even though `parsePrimary` matched it case-insensitively,
so lowercase `if`/`case` failed. Both now consume with `next()`. Evidence: unit
**1094 / 30**, typecheck clean; the parser is server/test-side, so the 5180 server
needs a restart to load that fix. (The later folding round does change the client
bundle; see §8.35.)

### 8.35 Literal-conditional folding (2026-12-02)

A **List** parameter substitutes a string, so
`CASE [Pick] WHEN '1' THEN SUM([Sales]) ...` sent a string literal inside a
calculated measure — which the engine refuses ("string literals are not supported in
a calculated measure yet", `calc.rs`). The condition is constant after substitution,
so the client now folds it instead of pushing the conditional down:

- `formatFormula(ast)` renders an AST back to Plateau source.
- `foldLiteralConditionals(ast)` evaluates conditions made only of literals, drops
  constant-false branches, returns the chosen branch, and `NULL` when no branch
  matches without an ELSE. Non-literal conditions stay an IF with folded children.
  Calls are never folded (a time-dependent function would be frozen), and neither are
  field or aggregate conditions.
- `resolveAndFoldFormula` resolves parameters, folds and formats; if the formula does
  not parse it returns the resolved source for the server to report. A formula with no
  parameter reference is left exactly as written.
- Used by `createCalculated` and the calculation-sync effect. The workbook keeps the
  parameterised source; the server receives `SUM([Profit])` for
  `CASE '1' WHEN '1' THEN SUM([Profit]) ...`.
- This is what makes **list** (and text) parameters work as measure selectors without
  an engine change: no string literal and no unused branches reach the engine. A
  condition over a field (`CASE [Region] ...`) is not constant and is not folded.
- Tests: `formulaSyntax` +9 (folding and format round-trip), `parameters` +7 (list and
  number selection, non-literal left alone), `verify-parameters` +11 (a list parameter
  switching the plotted measure end to end).

Evidence: unit **1094 / 30**, browser **608 / 16**; bundle `index-B2PAbsSB.js`.
Client-side, so a page refresh loads it; the earlier server parser fixes still need the
5180 restart.

### 8.36 Parameter display labels and the inspector (2026-12-02)

- **Display labels.** A list parameter may carry `labels` (internal value → control
  text). The parameter dialog has an optional `value=label` per line field; the data
  pane's select and the dialog's current-value select show the label, while formulas
  keep using the internal value (so `1` still resolves to `'1'`). Unknown/removed
  values' labels are dropped on load; the workbook round-trips the map.
- **The Values pane followed a stale snapshot.** It held the `ColumnInfo` captured on
  double-click. When a parameter change re-registered the calculated field, the
  preview effect's dependencies (`inspectedField`, dataset id) did not change, so the
  pane kept the old formula/values until the field was double-clicked again. The pane
  now resolves `inspectedColumn` from the current dataset on every update and keys the
  preview on it; the formula and sampled values refresh in place. The test opens the
  inspector at `Multiplier = 2` (`(SUM([Profit]) * 2)`) and sees `* 3` after the
  change without another double-click.
- Tests: `parameters` 35 → 38 (label display vs literal, folding), `workbookFile`
  85 → 86 (labels round-trip), `verify-parameters` 52 → 56 (inspector before/after,
  list labels).

Evidence: unit **1098 / 30**, browser **612 / 16**; bundle `index-BmzRPp49.js`.
Client-side only — refresh 5180.

### 8.37 Hierarchies and drill paths (2026-12-03)

A hierarchy is an ordered list of dimensions owned by the workbook; the view groups
by the **active level**, so a drill is an ordinary grouping query at a different
field. No engine or wire change was needed.

- **Model.** `WorkbookHierarchy { name, dataset, engineUrl?, fields[] }` in the
  workbook. An encoding carries `hierarchyId`, `hierarchyName`, `hierarchyFields` and
  `hierarchyLevel`; its `field` is the active level. The snapshot is denormalised so a
  pill can drill without a workbook lookup; the hierarchy is still the source of
  truth and loading refreshes the snapshot (or demotes the pill if the hierarchy is
  gone).
- **Data pane.** A **Hierarchies** section lists each parent with its ordered levels
  indented beneath, plus edit/delete and **+ New hierarchy**. The dialog chooses
  dimensions by click (ordered), reorders with arrows, and requires two levels.
  Dragging the parent or a level carries a `hierarchy` drag payload; clicking adds it
  to the next shelf the same way a field does.
- **Drill path.** The pill shows a **−/+** pair (disabled at the ends) and a title
  with the hierarchy and level; `drillHierarchyEncoding` moves `field`/`hierarchyLevel`
  with clamping. Editing the hierarchy refreshes its pills; deleting it leaves them as
  plain fields.
- **Persistence.** Hierarchies and the current level round-trip; a hand-authored file
  with a missing hierarchy reconciles to a plain field with a warning.
- Tests: new `hierarchies` suite (15: order, clamping, active field in the query),
  `workbookFile` +4 (round trip and reconciliation), and `verify-hierarchies` (22:
  create, place, Category → Sub-Category → Product Name → back, reload at the same
  level).

Evidence: unit **1117 / 31**, browser **634 / 17**; bundle `index-BAe6mLAy.js`;
screenshots `76-hierarchy-levels.png` and `77-hierarchy-drill.png`. Client-side only —
refresh 5180. Deferred: expanding all levels at once, drilling by clicking a mark,
hierarchy-scoped filters/sets, and a drill path across data sources.

---

## 9. Traps

- **A stale server is indistinguishable from a bug.** The client bundle is served
  from disk and updates on reload; the *server process* keeps its code until
  restarted. Verify before diagnosing:
  ```powershell
  Invoke-RestMethod http://127.0.0.1:5180/api/health
  (Invoke-WebRequest 'http://127.0.0.1:5180/api/engine/cubes?url=http://127.0.0.1:8080').StatusCode
  ```
  A 404 on a route that exists in the source means the process is old.
- **Do not start the server as a session background job.** It dies with the session,
  silently, mid-work. Use a terminal the user controls. (A transient server started
  *and stopped inside one command* is fine, and is how this session's harness runs
  were done — but stop it by **port owner** and confirm the port is free. A
  `Start-Process` handle dying is not proof the port was released, and `/api/health`
  answering may be a stale process: that happened here, and two harness runs
  "passed" against a server left over from an earlier one. ENVIRONMENT.md has the
  recipe, including the fact that a process started under the wider sandbox is
  invisible to a confined command.)
- **Never kill the process on 5180 on the assumption it is a leak.** It may be the
  user's own `start.cmd` window. This session did exactly that while the user was
  looking at the app. A busy 5180 means "someone is using it": run verification on a
  spare port (`PORT=5181`, harnesses pointed at `http://127.0.0.1:5181/`) instead.
- **Headless Chrome needs the wider sandbox.** In the confined sandbox it dies at
  start-up with `FATAL:mojo\...\platform_channel.cc Check failed: ... Zugriff
  verweigert` — a named-pipe restriction, not a Chrome bug. The same applies to the
  Vite build. See ENVIRONMENT.md.
- **PowerShell mangles non-ASCII.** Rewriting a file with `Set-Content`/`Get-Content`
  double-encoded an ellipsis and broke a test that matched the label. Labels no longer
  use ellipses at all.
- **Assert what renders, not just what is computed.** Two browser checks passed while
  axis labels were silently missing — the assertions read the data, not the screen.
  A harness also caught a status message being blanked by an older timer.
- **A working feature can break the harnesses that lived off its bug.** For a long
  time start-up restore never took effect, so every harness began on a blank
  workbook by accident. Fixing the restore made `verify-ui` start on a dashboard left
  behind by the previous run and lose its chart checks. `resetWorkbook()` in
  `e2e/harness.mjs` now starts each run blank and restores what it found on teardown;
  any new harness must call it before launching Chrome.
- **A headless download can land in the user's REAL Downloads folder.** In
  `--headless=new`, `Browser.setDownloadBehavior` was accepted and then ignored: the
  exported workbook appeared under `%USERPROFILE%\Downloads`, not the harness
  directory. `verify-workbook.mjs` also pins the directory in Chrome's profile
  `Preferences` before launch. A harness must never write outside `.tmp/`.
- **`serve.exe` ignores unknown flags and starts the engine on 8080 against
  `database.bin`.** `serve.exe --help` does not print help; it started a server on
  the real port against the seeded reference. Use explicit `--bind 127.0.0.1:8091
  --db <a copy>`, never bind 8080 for verification, and never point a server at
  `database.bin`. ENVIRONMENT.md has the recipe.
- **The engine tree moves independently of this one.** Check its `WIRE-CHANGES.md`
  at each pull and `GET /v1/capabilities` at runtime before trusting a feature; a
  running 8080 process can predate the source, and a stale server makes a new wire
  feature look unimplemented.
- **An auth-enabled engine needs a user, created by CLI, not by the wire.** Users and
  password verifiers live in `security.json` BESIDE the database file the engine was
  started with. For verification, copy the seeded database into `.tmp/` first and pass
  `--db <copy>` to BOTH `--add-user` and the server, so the engine's own
  `security.json` is untouched. Starting default-mode without users is refused on
  purpose, and the message prints the exact command.
- **A 401 does not always mean "expired".** It can mean the engine restarted (sessions
  are in memory) or revoked the token. The client must drop the stored session on 401
  rather than trusting `expiresAt`; otherwise the connect dialog and the session
  endpoint keep claiming a sign-in that no longer works.
- **CORS and auth interact.** In a browser-to-engine setup the `Authorization` header
  triggers a preflight, and the engine must list it in
  `Access-Control-Allow-Headers` — otherwise the request never leaves the browser and
  an auth failure is actually a CORS failure. Plateau's server-to-engine path is not
  affected, but `start-engine.cmd -Cors` is still needed when experimenting from a
  browser console.
- **Verified numbers beat recalled ones.** Every figure in this document came from a
  command run at this commit.

---

## 10. How to verify a change

```powershell
cd tableau-clone
node scripts/test.mjs                                   # 1117 unit checks
npm run test:server                                     # terminal 2: test fixture on :5177
node e2e/verify-ui.mjs http://127.0.0.1:5177/ "C:/Program Files/Google/Chrome/Application/chrome.exe"
node scripts/verify-engine.mjs http://127.0.0.1:8080     # 33 wire checks with credentials; 10 + skip without
```

Suites: `engine` 77, `lod` 45, `protocol` 58, `httpTransport` 40, `remoteDataset` 64,
`queryValidation` 17, `capabilityGating` 47, `tableCalcs` 51, `workbookBackup` 14,
`split` 35, `axisSelection` 36, `aggregationMenu` 33, `workbookFile` 90,
`calculationDrafts` 23, `referenceLines` 11, `bins` 30, `setsGroups` 27, `forecast` 30,
`nullCells` 22, `markInference` 7, `axisNesting` 42, `join` 36, `joinSelection` 12,
`joinAPI` 16, `engineAuth` 30, `dateDimension` 18, `joinAlias` 26, `sizedMarks` 18,
`parameters` 38, `hierarchies` 15, `formulaSyntax` 109.

Browser harnesses: `verify-ui` 43, `verify-lod` 14, `verify-marks` 29, `verify-viz`
62, `verify-sort` 15, `verify-treemap` 16, `verify-dashboard` 29, `verify-connect` 104,
`verify-tablecalc` 14, `verify-split` 16, `verify-measuresplit` 26, `verify-retry` 13,
`verify-workbook` 97, `verify-test-set` 28, `verify-auth` 50, `verify-parameters` 56,
`verify-hierarchies` 22, `verify-join` 38
(conditional: needs an engine seeded with `Sales` + `RegionAttr`, and
`PLATEAU_ENGINE_USER`/`PLATEAU_ENGINE_PASSWORD` when it requires auth; otherwise it
prints SKIPPED and exits 0). Each prints `N passed, M failed` and exits non-zero on
failure. `verify-retry` and `verify-workbook` start their own server and take
`[chromePath] [outDir]`; the rest need one running and take
`[appUrl] [chromePath] [outDir]`.

Screenshots are written to `.tmp/` and promoted to `docs/screenshots/` when a change
is worth showing.

---

## 11. Provenance

78 commits in total. The latest ten are the 2026-11-30 takeover (`bda39ab`), its
docs follow-up (`48d7454`), the heat-map colour-scale change, the sized-point marks,
workbook parameters, the parameter-selector/conditional-without-ELSE follow-up, the
formula-syntax suite, literal-conditional folding, the parameter display-label /
inspector refresh and hierarchies/drill paths; the history before them is described by earlier sessions' commit
messages, which record what went wrong as well as what was built — including four test
mistakes and one place where a fix was worse than the bug.
