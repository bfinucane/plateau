/**
 * Hierarchies are ordered drill paths: the encoding's `field` is the ACTIVE level,
 * so the query needs no special handling — drill up/down just moves the field.
 * These checks pin that model and the workbook's reconciliation of the denormalised
 * path snapshot.
 */

import { createSheet, drillHierarchyEncoding, makeEncoding, buildQuery, collectFields, pillLabel } from '../viewModel.js';
import { createHierarchy } from '../viewModel.js';
import type { ColumnInfo } from '../api';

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

function column(name: string, kind: 'dimension' | 'measure' = 'dimension'): ColumnInfo {
  return {
    name,
    label: name,
    kind,
    dataType: kind === 'dimension' ? 'string' : 'number',
    logicalType: kind === 'dimension' ? 'string' : 'real',
    semanticType: kind === 'dimension' ? 'nominal' : 'quantitative',
    defaultAggregation: kind === 'dimension' ? 'COUNT' : 'SUM',
    cardinality: 3,
    nullCount: 0,
    min: null,
    max: null,
  } as ColumnInfo;
}

const path = createHierarchy('Product', 'ds', ['Category', 'Sub-Category', 'Product Name']);

function pathEncoding(level = 0) {
  return makeEncoding(column(path.fields[level]), {
    hierarchyId: path.id,
    hierarchyName: path.name,
    hierarchyFields: [...path.fields],
    hierarchyLevel: level,
  });
}

section('A drill path moves the active field one level');

{
  const top = pathEncoding(0);
  check('the top level is the first field', top.field === 'Category', top.field);

  const down = drillHierarchyEncoding(top, 1);
  check('drilling down moves to the child field',
    down.field === 'Sub-Category' && down.hierarchyLevel === 1,
    `${down.field} / ${down.hierarchyLevel}`);
  check('the path snapshot is preserved',
    JSON.stringify(down.hierarchyFields) === JSON.stringify(path.fields) &&
      down.hierarchyName === 'Product',
    JSON.stringify(down.hierarchyFields));

  const bottom = drillHierarchyEncoding(top, 5);
  check('drilling past the end clamps to the last level',
    bottom.field === 'Product Name' && bottom.hierarchyLevel === 2,
    `${bottom.field} / ${bottom.hierarchyLevel}`);

  check('drilling up at the top is a no-op (same object)',
    drillHierarchyEncoding(top, -1) === top);

  const mid = pathEncoding(2);
  check('drilling up from the last level moves to its parent',
    drillHierarchyEncoding(mid, -1).field === 'Sub-Category');

  const noPath = makeEncoding(column('Region'));
  check('an encoding without a path is unchanged',
    drillHierarchyEncoding(noPath, 1) === noPath);

  const noLevel = { ...pathEncoding(1), hierarchyLevel: undefined };
  check('a missing level is derived from the field',
    drillHierarchyEncoding(noLevel, 1).field === 'Product Name',
    drillHierarchyEncoding(noLevel, 1).field);
}

section('The query uses the active level, not the hierarchy');

{
  const sheet = createSheet('Sheet 1');
  sheet.shelves.columns = [pathEncoding(1)];
  sheet.shelves.rows = [makeEncoding(column('Sales', 'measure'))];

  const fields = collectFields(sheet);
  const dimension = fields.find((field) => field.kind === 'dimension');
  check('the grouping field is the active level',
    dimension?.name === 'Sub-Category', JSON.stringify(dimension));
  check('the pill shows the active field', pillLabel(pathEncoding(1)) === 'Sub-Category');

  const spec = buildQuery(sheet, 'ds');
  const specDimension = spec.fields.find((field) => field.kind === 'dimension');
  check('the query spec groups by the active level',
    specDimension?.name === 'Sub-Category', JSON.stringify(specDimension));

  const atTop = createSheet('Sheet 2');
  atTop.shelves.columns = [pathEncoding(0)];
  check('a different level is a different grouping',
    collectFields(atTop).find((field) => field.kind === 'dimension')?.name === 'Category');
}

section('A hierarchy is an ordered list of at least two levels');

{
  check('the created hierarchy keeps its name and dataset',
    path.name === 'Product' && path.dataset === 'ds', JSON.stringify(path));
  check('the levels keep their order', JSON.stringify(path.fields) ===
    JSON.stringify(['Category', 'Sub-Category', 'Product Name']), JSON.stringify(path.fields));
  check('a hierarchy id is stable and unique',
    typeof path.id === 'string' && path.id.length > 0 &&
      createHierarchy('Other', 'ds', ['A', 'B']).id !== path.id);
}

console.log(`\n${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exitCode = 1;
