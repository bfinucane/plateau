/**
 * Formula syntax and the analysis built on top of it.
 *
 * This suite exists because a formula can PARSE and then break every consumer:
 * an IF/CASE without ELSE parses to `{ type: 'if', otherwise: null }`, and a
 * walker that dereferenced `otherwise` turned a valid formula into
 * "Cannot read properties of null (reading 'type')" on the first query.
 *
 * So every valid formula below is not only parsed: every exported walker is run
 * over the resulting AST, and the classification (aggregate vs row-level, LOD)
 * is pinned. Syntax errors are pinned too, and must be FormulaError, never a
 * TypeError. Evaluation covers the no-ELSE semantics: an unmatched conditional
 * is null, not a crash and not zero.
 */

import { buildTableFromRows } from '../table.js';
import {
  AGGREGATE_FUNCTIONS,
  FormulaError,
  collectAggregateCalls,
  collectAggregateSlots,
  collectBareFields,
  collectFieldReferences,
  collectFunctionNames,
  collectLodNodes,
  containsAggregate,
  containsLod,
  evaluateExpression,
  foldLiteralConditionals,
  formatFormula,
  parseFormula,
  type AstNode,
  type EvalContext,
} from '../expression.js';

let passed = 0;
let failed = 0;

function check(name: string, condition: boolean, detail = ''): void {
  if (condition) {
    passed++;
    console.log(`  PASS  ${name}`);
  } else {
    failed++;
    console.log(`  FAIL  ${name}${detail ? ` -- ${detail}` : ''}`);
  }
}

function section(title: string): void {
  console.log(`\n${title}`);
}

interface SyntaxCase {
  formula: string;
  aggregate: boolean;
  lod: boolean;
  bare: string[];
}

/**
 * Formulas that must parse. `bare` is every field NOT inside an aggregate: the
 * distinction that decides row-level vs aggregate pushdown.
 */
const VALID: SyntaxCase[] = [
  { formula: 'SUM([Sales])', aggregate: true, lod: false, bare: [] },
  { formula: 'SUM([Sales]) / SUM([Cost])', aggregate: true, lod: false, bare: [] },
  { formula: '[Sales] + 1', aggregate: false, lod: false, bare: ['Sales'] },
  {
    formula: "IF [Profit] > 0 THEN 'yes' ELSE 'no' END",
    aggregate: false,
    lod: false,
    bare: ['Profit'],
  },
  {
    formula: 'IF [Profit] > 0 THEN SUM([Sales]) END',
    aggregate: true,
    lod: false,
    bare: ['Profit'],
  },
  {
    formula: "CASE [Region] WHEN 'East' THEN 1 ELSE 2 END",
    aggregate: false,
    lod: false,
    bare: ['Region'],
  },
  {
    formula:
      "CASE [Region] WHEN 'East' THEN SUM([Sales]) ELSE SUM([Cost]) END",
    aggregate: true,
    lod: false,
    bare: ['Region'],
  },
  {
    formula: "CASE WHEN SUM([Sales]) > 10 THEN 'high' ELSE 'low' END",
    aggregate: true,
    lod: false,
    bare: [],
  },
  {
    formula: 'IF 1 = 1 THEN IF 1 = 2 THEN 5 ELSE 6 END END',
    aggregate: false,
    lod: false,
    bare: [],
  },
  // The operator's original formula: a CASE over raw measures. It is row-level,
  // which is why a remote engine refuses it. Pin that classification here.
  {
    formula: 'CASE 1 WHEN 1 THEN [Sales] END',
    aggregate: false,
    lod: false,
    bare: ['Sales'],
  },
  {
    formula: '{ FIXED [Region] : SUM([Sales]) }',
    aggregate: true,
    lod: true,
    bare: [],
  },
  { formula: '{ FIXED : SUM([Sales]) }', aggregate: true, lod: true, bare: [] },
  {
    formula: "{ INCLUDE [Region], [City] : SUM([Sales]) }",
    aggregate: true,
    lod: true,
    bare: [],
  },
  { formula: "'O''Brien' = [Name]", aggregate: false, lod: false, bare: ['Name'] },
  { formula: 'SUM([Sales]) // total', aggregate: true, lod: false, bare: [] },
  // Unknown functions still parse; the engine-vocabulary check owns refusing them.
  { formula: 'FOO([Sales])', aggregate: false, lod: false, bare: ['Sales'] },
  {
    formula: 'IF [Profit] > 0 THEN 1 ELSEIF [Profit] = 0 THEN 2 ELSE 3 END',
    aggregate: false,
    lod: false,
    bare: ['Profit'],
  },
  {
    formula:
      "CASE [Region] WHEN 'East' THEN SUM([Sales]) WHEN 'West' THEN SUM([Cost]) END",
    aggregate: true,
    lod: false,
    bare: ['Region'],
  },
  {
    formula: 'if [x] = 1 then 2 else 3 end',
    aggregate: false,
    lod: false,
    bare: ['x'],
  },
  {
    formula: 'case [x] when 1 then 2 end',
    aggregate: false,
    lod: false,
    bare: ['x'],
  },
];

const WALKERS: { name: string; run: (node: AstNode) => unknown }[] = [
  { name: 'collectFieldReferences', run: (node) => collectFieldReferences(node) },
  { name: 'collectAggregateSlots', run: (node) => collectAggregateSlots(node) },
  { name: 'collectFunctionNames', run: (node) => collectFunctionNames(node) },
  { name: 'collectAggregateCalls', run: (node) => collectAggregateCalls(node) },
  { name: 'collectBareFields', run: (node) => collectBareFields(node) },
  { name: 'containsAggregate', run: (node) => containsAggregate(node) },
  { name: 'containsLod', run: (node) => containsLod(node) },
  { name: 'collectLodNodes', run: (node) => collectLodNodes(node) },
];

section('Every valid formula parses, and every walker survives its AST');

for (const entry of VALID) {
  let ast: AstNode | null = null;
  try {
    ast = parseFormula(entry.formula);
    check(`parses: ${entry.formula}`, true);
  } catch (error) {
    check(
      `parses: ${entry.formula}`,
      false,
      error instanceof Error ? `${error.name}: ${error.message}` : String(error),
    );
  }
  if (!ast) continue;

  const failures: string[] = [];
  for (const walker of WALKERS) {
    try {
      walker.run(ast);
    } catch (error) {
      failures.push(`${walker.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  check(
    `all walkers survive: ${entry.formula}`,
    failures.length === 0,
    failures.join(' | '),
  );
}

section('Classification: aggregate vs row-level, LOD, and bare fields');

for (const entry of VALID) {
  const ast = parseFormula(entry.formula);
  const aggregate = containsAggregate(ast);
  const lod = containsLod(ast);
  const bare = [...collectBareFields(ast)].sort();
  const expectedBare = [...entry.bare].sort();
  check(
    `aggregate=${entry.aggregate} lod=${entry.lod} bare=[${entry.bare.join(',')}] :: ${entry.formula}`,
    aggregate === entry.aggregate &&
      lod === entry.lod &&
      JSON.stringify(bare) === JSON.stringify(expectedBare),
    `got aggregate=${aggregate} lod=${lod} bare=${JSON.stringify(bare)}`,
  );
}

section('Syntax errors are FormulaError with an explanatory message');

const INVALID: { formula: string; message: RegExp }[] = [
  { formula: '', message: /Formula is empty/ },
  { formula: '   ', message: /Formula is empty/ },
  { formula: 'IF [x] = 1 THEN 2', message: /IF requires a closing END/ },
  { formula: 'IF [x] = 1 2 END', message: /IF requires THEN/ },
  {
    formula: 'IF [x] = 1 THEN 2 ELSEIF [x] = 2 3 END',
    message: /ELSEIF requires THEN/,
  },
  { formula: 'CASE 1 THEN 1 END', message: /CASE requires at least one WHEN/ },
  { formula: 'CASE WHEN 1 THEN 2', message: /CASE requires a closing END/ },
  { formula: 'CASE WHEN 1 2 END', message: /CASE WHEN requires THEN/ },
  { formula: 'SUM([Sales)', message: /Unclosed \[ in field reference/ },
  { formula: '[]', message: /Empty field reference/ },
  { formula: "'abc", message: /Unclosed string literal/ },
  {
    formula: '{ FIXED [Region] SUM([Sales]) }',
    message: /requires ":"/,
  },
  {
    formula: '{ FIXED [Region] : SUM([Sales])',
    message: /Unclosed "\{" in the LOD expression/,
  },
  {
    formula: '{ SOMETHING [Region] : SUM([Sales]) }',
    message: /Unknown LOD keyword/,
  },
  {
    formula: '{ [Region] : SUM([Sales]) }',
    message: /must start with FIXED/,
  },
  {
    formula: '{ FIXED [Region], : SUM([Sales]) }',
    message: /Trailing comma in the LOD dimension list/,
  },
  { formula: 'IF 1 = 1 THEN 2 END)', message: /Unexpected trailing input/ },
  { formula: '1 +', message: /Unexpected token/ },
  { formula: 'SUM([Sales]) /', message: /Unexpected token/ },
];

for (const entry of INVALID) {
  try {
    parseFormula(entry.formula);
    check(`rejects: ${JSON.stringify(entry.formula)}`, false, 'parsed instead');
  } catch (error) {
    const isFormulaError = error instanceof FormulaError;
    const matches = error instanceof Error && entry.message.test(error.message);
    check(
      `rejects: ${JSON.stringify(entry.formula)}`,
      isFormulaError && matches,
      error instanceof Error ? `${error.name}: ${error.message}` : String(error),
    );
  }
}

section('A conditional without ELSE evaluates to null, never crashes');

const table = buildTableFromRows(
  ['Region', 'Sales', 'Cost'],
  [
    ['East', '10', '4'],
    ['West', '20', '6'],
  ],
  { name: 'syntax' },
);
const rowContext: EvalContext = { table, row: 0 };
const aggregateContext: EvalContext = {
  table,
  row: 0,
  resolveAggregate: (aggregation, field) => {
    if (aggregation === 'SUM' && field === 'Sales') return 10;
    if (aggregation === 'SUM' && field === 'Cost') return 4;
    return undefined;
  },
};

function evaluate(formula: string, context: EvalContext): unknown {
  return evaluateExpression(parseFormula(formula), context);
}

const EVAL: { formula: string; expected: unknown; context?: EvalContext }[] = [
  { formula: '[Sales] + 1', expected: 11 },
  { formula: "IF [Region] = 'East' THEN 100 ELSE 0 END", expected: 100 },
  { formula: "IF [Region] = 'West' THEN 100 END", expected: null },
  { formula: 'IF 1 = 2 THEN 5 ELSEIF 1 = 1 THEN 7 END', expected: 7 },
  { formula: 'IF 1 = 1 THEN IF 1 = 2 THEN 5 END END', expected: null },
  { formula: "CASE [Region] WHEN 'East' THEN 1 ELSE 2 END", expected: 1 },
  { formula: "CASE [Region] WHEN 'West' THEN 1 END", expected: null },
  { formula: 'CASE 2 WHEN 1 THEN 10 WHEN 2 THEN 20 END', expected: 20 },
  {
    formula: 'CASE 1 WHEN 1 THEN SUM([Sales]) WHEN 2 THEN SUM([Cost]) END',
    expected: 10,
    context: aggregateContext,
  },
  {
    formula: 'IF 1 = 2 THEN SUM([Sales]) END',
    expected: null,
    context: aggregateContext,
  },
  {
    formula: "IF SUM([Sales]) > 5 THEN 'big' ELSE 'small' END",
    expected: 'big',
    context: aggregateContext,
  },
  { formula: 'IF [Sales] > 5 THEN [Cost] END', expected: 4 },
  { formula: 'IF [Sales] > 50 THEN [Cost] END', expected: null },
];

for (const entry of EVAL) {
  try {
    const value = evaluate(entry.formula, entry.context ?? rowContext);
    check(
      `evaluates to ${JSON.stringify(entry.expected)} :: ${entry.formula}`,
      value === entry.expected,
      JSON.stringify(value),
    );
  } catch (error) {
    check(
      `evaluates to ${JSON.stringify(entry.expected)} :: ${entry.formula}`,
      false,
      error instanceof Error ? `${error.name}: ${error.message}` : String(error),
    );
  }
}

section('Constant folding keeps only the chosen branch');

{
  const fold = (formula: string): string =>
    formatFormula(foldLiteralConditionals(parseFormula(formula)));

  check('a string-list CASE folds to the chosen aggregate',
    fold("CASE '1' WHEN '1' THEN SUM([Sales]) WHEN '2' THEN SUM([Quantity]) END") ===
      'SUM([Sales])',
    fold("CASE '1' WHEN '1' THEN SUM([Sales]) WHEN '2' THEN SUM([Quantity]) END"));
  check('a numeric CASE folds to the chosen aggregate',
    fold('CASE 2 WHEN 1 THEN SUM([Sales]) WHEN 2 THEN SUM([Quantity]) END') ===
      'SUM([Quantity])',
    fold('CASE 2 WHEN 1 THEN SUM([Sales]) WHEN 2 THEN SUM([Quantity]) END'));
  check('a numeric string compares loosely to a number',
    fold("CASE '1' WHEN 1 THEN SUM([Sales]) WHEN 2 THEN SUM([Quantity]) END") ===
      'SUM([Sales])',
    fold("CASE '1' WHEN 1 THEN SUM([Sales]) WHEN 2 THEN SUM([Quantity]) END"));
  check('an IF folds to its THEN branch',
    fold('IF 1 = 1 THEN SUM([Sales]) ELSE SUM([Quantity]) END') === 'SUM([Sales])',
    fold('IF 1 = 1 THEN SUM([Sales]) ELSE SUM([Quantity]) END'));
  check('a false conditional with no ELSE folds to NULL',
    fold("CASE '3' WHEN '1' THEN SUM([Sales]) END") === 'NULL',
    fold("CASE '3' WHEN '1' THEN SUM([Sales]) END"));
  check('the ELSE branch is chosen when no WHEN matches',
    fold("CASE '3' WHEN '1' THEN SUM([Sales]) ELSE SUM([Quantity]) END") ===
      'SUM([Quantity])',
    fold("CASE '3' WHEN '1' THEN SUM([Sales]) ELSE SUM([Quantity]) END"));
  check('nested literals fold through both levels',
    fold('IF 1 = 1 THEN IF 1 = 2 THEN SUM([A]) ELSE SUM([B]) END END') === 'SUM([B])',
    fold('IF 1 = 1 THEN IF 1 = 2 THEN SUM([A]) ELSE SUM([B]) END END'));

  const nonLiteral = fold("IF [Region] = 'East' THEN SUM([Sales]) ELSE SUM([Quantity]) END");
  check('a non-literal condition is left as an IF',
    /^IF /.test(nonLiteral) && nonLiteral.includes('[Region]'), nonLiteral);

  const complex = fold(
    'CASE 2 WHEN 1 THEN SUM([Sales]) WHEN 2 THEN LEFT([Name], 3) END',
  );
  let reparsed = false;
  try {
    parseFormula(complex);
    reparsed = true;
  } catch {
    reparsed = false;
  }
  check('the folded source parses again', reparsed, complex);
}

section('Walking a formula reports its vocabulary and fields');

{
  const ast = parseFormula(
    'CASE WHEN SUM([Sales]) > 0 THEN LEFT([Name], 3) END',
  );
  const functions = collectFunctionNames(ast);
  check('IF is reported for a CASE', functions.has('IF'), JSON.stringify([...functions]));
  check('SUM is reported', functions.has('SUM'), JSON.stringify([...functions]));
  check('LEFT is reported', functions.has('LEFT'), JSON.stringify([...functions]));

  const fields = collectFieldReferences(ast);
  check('fields inside aggregates and functions are all reported',
    fields.has('Sales') && fields.has('Name'), JSON.stringify([...fields]));

  const bare = collectBareFields(ast);
  check('a field inside a function is still bare', bare.has('Name'), JSON.stringify([...bare]));
  check('an aggregate field is not bare', !bare.has('Sales'), JSON.stringify([...bare]));

  const calls = collectAggregateCalls(ast);
  check('the aggregate call is reported with its field',
    calls.length === 1 && calls[0].aggregation === 'SUM' && calls[0].field === 'Sales',
    JSON.stringify(calls));

  check('the aggregate vocabulary is the planner vocabulary',
    AGGREGATE_FUNCTIONS.has('SUM') && AGGREGATE_FUNCTIONS.has('COUNTD'));
}

console.log(`\n${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exitCode = 1;
