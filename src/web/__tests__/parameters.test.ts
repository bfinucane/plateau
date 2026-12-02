/**
 * Parameter substitution.
 *
 * The important contract here is textual but precise: only an UNQUOTED [Name] is a
 * reference, a parameter wins over a same-named field, and a value that is invalid
 * for its type is left for the parser to reject rather than replaced with a guess.
 */

import {
  coerceParameterValue,
  formulaReferencesParameter,
  parameterLiteral,
  parameterOptionLabel,
  parameterProblem,
  quoteFormulaString,
  referencedParameterNames,
  resolveAndFoldFormula,
  resolveFormulaParameters,
  type WorkbookParameter,
} from '../parameters';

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

const parameters: WorkbookParameter[] = [
  { id: 'p-rate', name: 'Rate', type: 'number', value: 0.1 },
  { id: 'p-region', name: 'Region', type: 'string', value: "O'Brien" },
  { id: 'p-flag', name: 'Flag', type: 'boolean', value: true },
  { id: 'p-focus', name: 'Focus', type: 'list', value: 'West', allowed: ['West', 'East'] },
];

section('A parameter resolves to a formula literal');

{
  check('a number is unquoted', parameterLiteral(parameters[0]) === '0.1',
    String(parameterLiteral(parameters[0])));
  check('a string is quoted and escapes a single quote',
    parameterLiteral(parameters[1]) === "'O''Brien'", String(parameterLiteral(parameters[1])));
  check('a boolean becomes TRUE/FALSE', parameterLiteral(parameters[2]) === 'TRUE',
    String(parameterLiteral(parameters[2])));
  check('a list value is quoted', parameterLiteral(parameters[3]) === "'West'",
    String(parameterLiteral(parameters[3])));
  check('an invalid value has no literal',
    parameterLiteral({ id: 'x', name: 'X', type: 'number', value: 'nope' }) === null);
  check('quoteFormulaString doubles the quote',
    quoteFormulaString("it's") === "'it''s'", quoteFormulaString("it's"));
}

section('References are replaced outside quoted strings');

{
  check('a number reference is replaced',
    resolveFormulaParameters('SUM([Sales]) * [Rate]', parameters) ===
      'SUM([Sales]) * 0.1',
    resolveFormulaParameters('SUM([Sales]) * [Rate]', parameters));
  check('a string reference is replaced with a quoted literal',
    resolveFormulaParameters('IF [Customer] = [Region] THEN 1 ELSE 0 END', parameters) ===
      "IF [Customer] = 'O''Brien' THEN 1 ELSE 0 END",
    resolveFormulaParameters('IF [Customer] = [Region] THEN 1 ELSE 0 END', parameters));
  check('a boolean reference is replaced',
    resolveFormulaParameters('IF [Flag] THEN 1 ELSE 0 END', parameters) ===
      'IF TRUE THEN 1 ELSE 0 END',
    resolveFormulaParameters('IF [Flag] THEN 1 ELSE 0 END', parameters));
  check('a list reference is replaced',
    resolveFormulaParameters("IF [Customer] = [Focus] THEN 1 ELSE 0 END", parameters) ===
      "IF [Customer] = 'West' THEN 1 ELSE 0 END",
    resolveFormulaParameters("IF [Customer] = [Focus] THEN 1 ELSE 0 END", parameters));
  check('matching is case-insensitive',
    resolveFormulaParameters('[rate] * 2', parameters) === '0.1 * 2',
    resolveFormulaParameters('[rate] * 2', parameters));
  check('a reference inside a string literal is left alone',
    resolveFormulaParameters("'[Rate]' = [Rate]", parameters) === "'[Rate]' = 0.1",
    resolveFormulaParameters("'[Rate]' = [Rate]", parameters));
  check('an unknown reference is left for the parser',
    resolveFormulaParameters('[Missing] + 1', parameters) === '[Missing] + 1',
    resolveFormulaParameters('[Missing] + 1', parameters));
  check('an invalid value leaves the reference in place',
    resolveFormulaParameters('[Rate] + 1', [
      { id: 'p', name: 'Rate', type: 'number', value: 'bad' },
    ]) === '[Rate] + 1',
    resolveFormulaParameters('[Rate] + 1', [
      { id: 'p', name: 'Rate', type: 'number', value: 'bad' },
    ]));
}

section('Dependency detection matches what substitution does');

{
  check('a reference is detected',
    formulaReferencesParameter('SUM([Sales]) * [Rate]', 'Rate'));
  check('a quoted reference is not a dependency',
    !formulaReferencesParameter("'[Rate]'", 'Rate'));
  check('a field of the same name is not a parameter dependency',
    !formulaReferencesParameter('[Other] + 1', 'Rate'));
  check('referenced names are reported in order',
    JSON.stringify(referencedParameterNames('[Flag] + [Rate] + [Flag]', parameters)) ===
      JSON.stringify(['Flag', 'Rate']),
    JSON.stringify(referencedParameterNames('[Flag] + [Rate] + [Flag]', parameters)));
}

section('Definition validation');

{
  const base: WorkbookParameter = { id: 'p', name: 'Target', type: 'number', value: 1 };
  check('a valid number parameter has no problem', parameterProblem(base, [base]) === null,
    String(parameterProblem(base, [base])));
  check('an empty name is refused',
    /name/i.test(parameterProblem({ ...base, name: '  ' }, []) ?? ''));
  check('a duplicate name is refused',
    /already exists/i.test(
      parameterProblem(base, [base, { ...base, id: 'p-other' }]) ?? '',
    ));
  check('a bracket in the name is refused',
    /bracket/i.test(parameterProblem({ ...base, name: 'A[B]' }, []) ?? ''));
  check('a list without values is refused',
    /at least one/i.test(
      parameterProblem(
        { id: 'l', name: 'List', type: 'list', value: 'x', allowed: [] },
        [],
      ) ?? '',
    ));
  check('a value outside the list is refused',
    /list values/i.test(
      parameterProblem(
        { id: 'l', name: 'List', type: 'list', value: 'Y', allowed: ['X'] },
        [],
      ) ?? '',
    ));
}

section('Type changes coerce the current value');

{
  check('a number from text', coerceParameterValue('number', '12') === 0);
  check('a string from a number', coerceParameterValue('string', 12) === '12');
  check('a boolean from text', coerceParameterValue('boolean', 'x') === true);
  check('a list value clamps to the first allowed value',
    coerceParameterValue('list', 'Nope', ['West', 'East']) === 'West');
}

section('A list parameter folds a measure selector to the chosen branch');

{
  const pickList: WorkbookParameter = {
    id: 'p-pick',
    name: 'Pick',
    type: 'list',
    value: '1',
    allowed: ['1', '2'],
  };
  const selector =
    "CASE [Pick] WHEN '1' THEN SUM([Sales]) WHEN '2' THEN SUM([Quantity]) END";

  check('the first list value folds to the first aggregate',
    resolveAndFoldFormula(selector, [pickList]) === 'SUM([Sales])',
    resolveAndFoldFormula(selector, [pickList]));
  check('the second list value folds to the second aggregate',
    resolveAndFoldFormula(selector, [{ ...pickList, value: '2' }]) === 'SUM([Quantity])',
    resolveAndFoldFormula(selector, [{ ...pickList, value: '2' }]));
  check('a numeric WHEN matches a numeric list value loosely',
    resolveAndFoldFormula(
      'CASE [Pick] WHEN 1 THEN SUM([Sales]) ELSE SUM([Quantity]) END',
      [pickList],
    ) === 'SUM([Sales])',
    resolveAndFoldFormula(
      'CASE [Pick] WHEN 1 THEN SUM([Sales]) ELSE SUM([Quantity]) END',
      [pickList],
    ));
  check('a number parameter folds the same way',
    resolveAndFoldFormula(
      'CASE [Pick] WHEN 1 THEN SUM([Sales]) WHEN 2 THEN SUM([Quantity]) END',
      [{ id: 'p-num', name: 'Pick', type: 'number', value: 2 }],
    ) === 'SUM([Quantity])',
    resolveAndFoldFormula(
      'CASE [Pick] WHEN 1 THEN SUM([Sales]) WHEN 2 THEN SUM([Quantity]) END',
      [{ id: 'p-num', name: 'Pick', type: 'number', value: 2 }],
    ));

  const nonLiteral = resolveAndFoldFormula(
    "IF [Region] = 'East' THEN SUM([Sales]) ELSE SUM([Quantity]) END",
    [pickList],
  );
  check('a field condition is not folded',
    /^IF /.test(nonLiteral) && nonLiteral.includes('[Region]'), nonLiteral);

  check('a formula without parameters is unchanged',
    resolveAndFoldFormula('[Sales] + 1', []) === '[Sales] + 1');
  check('a syntax error is returned for the server to report',
    resolveAndFoldFormula('IF', [pickList]) === 'IF');

  const labelled: WorkbookParameter = {
    ...pickList,
    labels: { '1': 'Sales', '2': 'Quantity' },
  };
  check('a display label is used for the control',
    parameterOptionLabel(labelled, '1') === 'Sales' &&
      parameterOptionLabel(labelled, '9') === '9',
    `${parameterOptionLabel(labelled, '1')} / ${parameterOptionLabel(labelled, '9')}`);
  check('a display label never changes the substituted literal',
    parameterLiteral(labelled) === "'1'", String(parameterLiteral(labelled)));
  check('labels do not change the folded selector',
    resolveAndFoldFormula(
      "CASE [Pick] WHEN '2' THEN SUM([Sales]) ELSE SUM([Quantity]) END",
      [{ ...labelled, value: '2' }],
    ) === 'SUM([Sales])',
    resolveAndFoldFormula(
      "CASE [Pick] WHEN '2' THEN SUM([Sales]) ELSE SUM([Quantity]) END",
      [{ ...labelled, value: '2' }],
    ));
}

console.log(`\n${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exitCode = 1;
