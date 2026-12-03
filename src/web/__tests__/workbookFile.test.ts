/**
 * Workbook file format tests.
 *
 * The file is the artifact a user keeps, commits, or hands to someone else — and
 * the medium for a hand-authored set of test sheets. Two properties matter and are
 * pinned here:
 *
 *   1. A round trip loses nothing.
 *   2. A hand-written file loads even when it is minimal, and anything the parser
 *      had to drop is REPORTED rather than silently disappearing.
 *
 * The refusal cases matter just as much: a newer format, invalid JSON, and a file
 * with no sheets must fail loudly. A half-loaded workbook is indistinguishable from
 * data loss.
 */

import { createDashboard, createSheet, type WorkbookState } from '../viewModel.js';
import {
  WORKBOOK_FILE_FORMAT_VERSION,
  parseWorkbookFile,
  serialiseWorkbookFile,
} from '../workbookFile.js';
import type { Sheet } from '../viewModel.js';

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

/** Thrown error from a parse attempt, or null. */
function parseError(text: string): Error | null {
  try {
    parseWorkbookFile(text);
    return null;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

function fixture(): WorkbookState {
  const sheet = createSheet('Sales by Region');
  sheet.mark = 'column';
  sheet.shelves.columns = [{ id: 'enc-region', field: 'Region', kind: 'dimension' }];
  sheet.shelves.rows = [
    { id: 'enc-sales', field: 'Sales', kind: 'measure', aggregation: 'SUM' },
  ];
  sheet.shelves.color = [{ id: 'enc-profit', field: 'Profit', kind: 'measure', aggregation: 'AVG' }];
  sheet.shelves.label = [{ id: 'enc-date', field: 'Order Date', kind: 'dimension', datePart: 'month' }];
  sheet.filters = [
    {
      id: 'filter-category',
      field: 'Category',
      scope: 'dimension',
      operator: 'in',
      values: ['Furniture'],
    },
  ];
  sheet.paneBy = 'Region';
  sheet.forecast = { periods: 6 };
  sheet.referenceLines = [
    { id: 'target', value: 1000, label: 'Target' },
    { id: 'average', value: 750 },
  ];

  const second = createSheet('Trend');
  second.mark = 'line';
  second.lineStyle = 'curved';
  second.palette = 3;
  second.shelves.columns = [{ id: 'enc-2', field: 'Order Date', kind: 'dimension', datePart: 'month' }];
  second.shelves.rows = [
    {
      id: 'enc-3',
      field: 'Sales',
      kind: 'measure',
      aggregation: 'SUM',
      tableCalc: { calculation: 'RUNNING_SUM', partitionBy: 'Region' },
    },
  ];

  const dashboard = createDashboard('Overview');
  dashboard.panels = [
    { id: 'panel-1', sheetId: sheet.id, x: 0, y: 0, w: 6, h: 2, title: 'Region sales' },
    { id: 'panel-2', sheetId: second.id, x: 6, y: 0, w: 6, h: 2 },
  ];

  return {
    sheets: [sheet, second],
    activeSheetId: second.id,
    dashboards: [dashboard],
    view: 'dashboard',
    activeDashboardId: dashboard.id,
    calculations: [
      {
        name: 'Margin',
        kind: 'measure',
        formula: 'SUM([Profit]) / SUM([Sales])',
        dataset: 'Sample - Superstore',
        origin: 'local',
      },
      {
        name: 'Profitable',
        kind: 'dimension',
        formula: "IF [Profit] > 0 THEN 'Yes' ELSE 'No' END",
        dataset: 'Sample - Superstore',
        origin: 'local',
      },
    ],
    sets: [
      { id: 'set-furniture', name: 'Furniture only', field: 'Category', members: ['Furniture'] },
      { id: 'set-west', name: 'West and South', field: 'Region', members: ['West', 'South'] },
    ],
    hierarchies: [
      {
        id: 'hier-product',
        name: 'Product',
        dataset: 'Sample - Superstore',
        fields: ['Category', 'Sub-Category', 'Product Name'],
      },
    ],
    parameters: [
      { id: 'param-target', name: 'Target', type: 'number', value: 1000 },
      { id: 'param-region', name: 'Focus region', type: 'list', value: 'West', allowed: ['West', 'East'], labels: { West: 'Western', East: 'Eastern' } },
    ],
  };
}

// ------------------------------------------------------------------ output ---

section('Writing a file');

{
  const workbook = fixture();
  const text = serialiseWorkbookFile(workbook);
  const parsed = JSON.parse(text) as { formatVersion?: number };

  check('the file is pretty-printed for diffing and hand editing',
    text.includes('\n  "sheets"'), text.slice(0, 60).replace(/\n/g, '\\n'));
  check('the file ends with a newline', text.endsWith('\n'));
  check('the format version is written',
    parsed.formatVersion === WORKBOOK_FILE_FORMAT_VERSION, String(parsed.formatVersion));
  check('every sheet is present', (parsed as unknown as WorkbookState).sheets.length === 2);
}

// ------------------------------------------------------------------- reading ---

section('A round trip loses nothing');

{
  const original = fixture();
  const { workbook, warnings } = parseWorkbookFile(serialiseWorkbookFile(original));

  check('no adjustments were needed', warnings.length === 0, JSON.stringify(warnings));
  check('sheet names survive',
    workbook.sheets.map((sheet) => sheet.name).join(',') === 'Sales by Region,Trend',
    workbook.sheets.map((sheet) => sheet.name).join(','));
  check('shelf encodings survive with their aggregations',
    JSON.stringify(workbook.sheets[0].shelves.color) ===
      JSON.stringify(original.sheets[0].shelves.color),
    JSON.stringify(workbook.sheets[0].shelves.color));
  check('date levels survive', workbook.sheets[0].shelves.label[0].datePart === 'month');
  check('table calculations survive',
    workbook.sheets[1].shelves.rows[0].tableCalc?.calculation === 'RUNNING_SUM' &&
      workbook.sheets[1].shelves.rows[0].tableCalc?.partitionBy === 'Region',
    JSON.stringify(workbook.sheets[1].shelves.rows[0].tableCalc));
  check('filters survive', workbook.sheets[0].filters[0]?.values?.[0] === 'Furniture');
  check('small multiples survive', workbook.sheets[0].paneBy === 'Region');
  check('line style survives', workbook.sheets[1].lineStyle === 'curved',
    String(workbook.sheets[1].lineStyle));
  check('the heat-map colour scale survives', workbook.sheets[1].palette === 3,
    String(workbook.sheets[1].palette));
  check('parameters survive with their types and values',
    workbook.parameters.length === 2 &&
      workbook.parameters[0]?.name === 'Target' &&
      workbook.parameters[0]?.value === 1000 &&
      workbook.parameters[1]?.type === 'list' &&
      workbook.parameters[1]?.value === 'West' &&
      JSON.stringify(workbook.parameters[1]?.allowed) === JSON.stringify(['West', 'East']),
    JSON.stringify(workbook.parameters));
  check('list display labels survive',
    workbook.parameters[1]?.labels?.West === 'Western' &&
      workbook.parameters[1]?.labels?.East === 'Eastern',
    JSON.stringify(workbook.parameters[1]?.labels));
  check('hierarchies survive with their ordered levels',
    workbook.hierarchies[0]?.name === 'Product' &&
      JSON.stringify(workbook.hierarchies[0]?.fields) ===
        JSON.stringify(['Category', 'Sub-Category', 'Product Name']),
    JSON.stringify(workbook.hierarchies));
  check('dashboards survive with their panels',
    workbook.dashboards.length === 1 && workbook.dashboards[0].panels.length === 2,
    JSON.stringify(workbook.dashboards.map((dashboard) => dashboard.panels.length)));
  check('the active sheet survives', workbook.activeSheetId === original.activeSheetId);
  check('the dashboard view survives',
    workbook.view === 'dashboard' && workbook.activeDashboardId === original.activeDashboardId);
  check('calculation drafts survive with their formulas and kinds',
    workbook.calculations.length === 2 &&
      workbook.calculations[0].formula === 'SUM([Profit]) / SUM([Sales])' &&
      workbook.calculations[1].kind === 'dimension',
    JSON.stringify(workbook.calculations));
  check('drafts keep their dataset binding and origin',
    workbook.calculations.every(
      (calculation) =>
        calculation.dataset === 'Sample - Superstore' && calculation.origin === 'local',
    ),
    JSON.stringify(workbook.calculations));
  check('reference lines survive with their labels',
    workbook.sheets[0].referenceLines?.length === 2 &&
      workbook.sheets[0].referenceLines[0].label === 'Target' &&
      workbook.sheets[0].referenceLines[1].label === undefined,
    JSON.stringify(workbook.sheets[0].referenceLines));
  check('sets survive with their field and members',
    workbook.sets.length === 2 &&
      workbook.sets[0].name === 'Furniture only' &&
      workbook.sets[0].members.join(',') === 'Furniture' &&
      workbook.sets[1].members.join(',') === 'West,South',
    JSON.stringify(workbook.sets));
  check('a forecast horizon survives',
    workbook.sheets[0].forecast?.periods === 6,
    JSON.stringify(workbook.sheets[0].forecast));
}

section('Calculation drafts are forgiving to load');

{
  const sheetsOnly: Sheet[] = [createSheet('Only One')];
  const { workbook, warnings } = parseWorkbookFile(JSON.stringify(sheetsOnly));
  check('a file without calculations has none, and needs no adjustment',
    workbook.calculations.length === 0 && warnings.length === 0, JSON.stringify(warnings));
}

{
  const sheets = [createSheet('S')];
  const value = {
    sheets,
    calculations: [
      { name: 'Kept', kind: 'measure', formula: 'SUM([x])', dataset: 'D', engineUrl: 'http://e:1/' },
      // Missing name.
      { formula: 'SUM([x])', dataset: 'D' },
      // Missing formula.
      { name: 'NoFormula', dataset: 'D' },
      // Missing dataset.
      { name: 'NoDataset', formula: 'SUM([x])' },
      // Unknown kind: treated as a measure, but reported.
      { name: 'OddKind', kind: 'widget', formula: '1', dataset: 'D' },
      // Not a local draft: a shared/engine-defined calculation must not be
      // mistaken for one we may register locally.
      { name: 'Shared', kind: 'measure', formula: '1', dataset: 'D', origin: 'engine' },
      // Duplicate identity (same engine binding, so it must be the same draft).
      { name: 'Kept', kind: 'measure', formula: 'SUM([y])', dataset: 'D', engineUrl: 'http://e:1/' },
    ],
  };
  const { workbook, warnings } = parseWorkbookFile(JSON.stringify(value));
  check('only the loadable drafts are kept', workbook.calculations.length === 2,
    JSON.stringify(workbook.calculations));
  check('an engine URL is preserved and normalised as written',
    workbook.calculations[0].engineUrl === 'http://e:1/', JSON.stringify(workbook.calculations[0]));
  check('an unknown kind becomes a measure and is reported',
    workbook.calculations[1].kind === 'measure' &&
      warnings.some((warning) => /unknown kind/.test(warning)),
    JSON.stringify(warnings));
  check('a non-local origin is refused rather than imported',
    !workbook.calculations.some((calculation) => calculation.name === 'Shared') &&
      warnings.some((warning) => /cannot load/.test(warning)),
    JSON.stringify(warnings));
  check('malformed entries are reported, not silently dropped',
    warnings.filter((warning) => /missing a name, formula or dataset/.test(warning)).length === 3,
    JSON.stringify(warnings));
  check('a duplicate is reported and ignored',
    warnings.some((warning) => /more than once/.test(warning)), JSON.stringify(warnings));
}

{
  const { workbook, warnings } = parseWorkbookFile(
    JSON.stringify({ sheets: [createSheet('S')], calculations: 'not a list' }),
  );
  check('a non-list calculations field is ignored with a warning',
    workbook.calculations.length === 0 &&
      warnings.some((warning) => /not a list/.test(warning)),
    JSON.stringify(warnings));
}

section('Reference lines are forgiving to load');

{
  const raw = {
    sheets: [
      {
        name: 'Lines',
        referenceLines: [
          { value: 10 },
          { value: '20', label: ' Twenty ' },
          { value: 'not a number' },
          'nope',
          { value: 30, id: 'dup' },
          { value: 40, id: 'dup' },
        ],
      },
    ],
  };
  const { workbook, warnings } = parseWorkbookFile(JSON.stringify(raw));
  const lines = workbook.sheets[0].referenceLines ?? [];
  check('valid lines are kept, however hand-authored', lines.length === 4,
    JSON.stringify(lines));
  check('a numeric string is accepted and the label trimmed',
    lines[1]?.value === 20 && lines[1]?.label === 'Twenty', JSON.stringify(lines[1]));
  check('a missing id is generated', Boolean(lines[0]?.id), JSON.stringify(lines[0]));
  check('a duplicate id is made unique',
    new Set(lines.map((line) => line.id)).size === lines.length, JSON.stringify(lines));
  check('invalid entries are reported rather than silently dropped',
    warnings.filter((warning) => /reference line/.test(warning)).length === 2,
    JSON.stringify(warnings));
}

{
  const { workbook, warnings } = parseWorkbookFile(
    JSON.stringify({ sheets: [{ name: 'S', referenceLines: 'twenty' }] }),
  );
  check('a non-list referenceLines field is ignored with a warning',
    (workbook.sheets[0].referenceLines ?? []).length === 0 &&
      warnings.some((warning) => /not a list/.test(warning)),
    JSON.stringify(warnings));
}

section('Sets are forgiving to load');

{
  const raw = {
    sheets: [createSheet('S')],
    sets: [
      { name: 'Kept', field: 'Category', members: ['Furniture', 'Furniture', 'Technology'] },
      { name: 'Generated id', field: 'Region', members: ['West'] },
      // Missing name / field.
      { field: 'Category', members: ['x'] },
      { name: 'NoField', members: ['x'] },
      // No members: would filter everything out, so it is refused.
      { name: 'Empty', field: 'Category', members: [] },
      // Duplicate id.
      { id: 'dup', name: 'First', field: 'Category', members: ['a'] },
      { id: 'dup', name: 'Second', field: 'Category', members: ['b'] },
    ],
  };
  const { workbook, warnings } = parseWorkbookFile(JSON.stringify(raw));
  const sets = workbook.sets;
  check('valid sets are kept', sets.length === 4, JSON.stringify(sets));
  check('duplicate members are removed',
    sets[0]?.members.join(',') === 'Furniture,Technology', JSON.stringify(sets[0]));
  check('a missing id is generated', Boolean(sets[1]?.id) && sets[1].id !== sets[0].id,
    JSON.stringify(sets.map((set) => set.id)));
  check('a duplicate id is made unique',
    new Set(sets.map((set) => set.id)).size === sets.length,
    JSON.stringify(sets.map((set) => set.id)));
  check('invalid sets are reported rather than silently dropped',
    warnings.filter((warning) => /Set /.test(warning)).length === 3,
    JSON.stringify(warnings));
}

{
  const { workbook, warnings } = parseWorkbookFile(
    JSON.stringify({ sheets: [createSheet('S')], sets: 'none' }),
  );
  check('a non-list sets field is ignored with a warning',
    workbook.sets.length === 0 && warnings.some((warning) => /not a list/.test(warning)),
    JSON.stringify(warnings));
}

section('A forecast horizon is validated on load');

{
  const parsed = parseWorkbookFile(
    JSON.stringify({ sheets: [{ name: 'F', forecast: { periods: 12 } }] }),
  );
  check('a whole-hour horizon is accepted', parsed.workbook.sheets[0].forecast?.periods === 12,
    JSON.stringify(parsed.workbook.sheets[0].forecast));

  const invalid = [
    { periods: 0 },
    { periods: 25 },
    { periods: 2.5 },
    {},
  ];
  for (const forecast of invalid) {
    const result = parseWorkbookFile(JSON.stringify({ sheets: [{ name: 'F', forecast }] }));
    check(`forecast ${JSON.stringify(forecast)} is refused, not guessed`,
      result.workbook.sheets[0].forecast === undefined &&
        result.warnings.some((warning) => /forecast/.test(warning)),
      JSON.stringify(result.warnings));
  }
}

section('Accepted shapes');

{
  const sheetsOnly: Sheet[] = [createSheet('Only One')];
  const { workbook } = parseWorkbookFile(JSON.stringify(sheetsOnly));
  check('a bare array of sheets is accepted',
    workbook.sheets.length === 1 && workbook.sheets[0].name === 'Only One',
    JSON.stringify(workbook.sheets.map((sheet) => sheet.name)));
}

{
  const wrapped = parseWorkbookFile(
    JSON.stringify({ workbook: { sheets: [createSheet('Wrapped')] } }),
  );
  check('a { workbook } wrapper is accepted', wrapped.workbook.sheets[0].name === 'Wrapped');
}

{
  // Files written before the version field existed must keep working.
  const legacy = JSON.parse(serialiseWorkbookFile(fixture())) as Record<string, unknown>;
  delete legacy.formatVersion;
  const { workbook } = parseWorkbookFile(JSON.stringify(legacy));
  check('a file without a format version is read as version 1', workbook.sheets.length === 2);
}

section('Refusals');

{
  check('invalid JSON is refused with a message',
    /not valid JSON/.test(parseError('{ nope')?.message ?? ''), parseError('{ nope')?.message);
  check('an empty file is refused',
    /empty/i.test(parseError('   ')?.message ?? ''), parseError('   ')?.message);
  check('a file with no sheets is refused',
    /no sheets/i.test(parseError('{"sheets":[]}')?.message ?? ''),
    parseError('{"sheets":[]}')?.message);
  check('a JSON scalar is refused',
    /workbook file must be/.test(parseError('42')?.message ?? ''), parseError('42')?.message);
  check('a newer format is refused, not guessed at',
    /newer Plateau/.test(
      parseError(`{"formatVersion":${WORKBOOK_FILE_FORMAT_VERSION + 1},"sheets":[{"name":"x"}]}`)?.message ?? '',
    ),
    parseError(`{"formatVersion":${WORKBOOK_FILE_FORMAT_VERSION + 1},"sheets":[{"name":"x"}]}`)?.message);
}

{
  const error = parseError('{"formatVersion":"one","sheets":[{"name":"x"}]}');
  check('a non-numeric format version is refused',
    /must be a number/.test(error?.message ?? ''), error?.message);
}

{
  check('a file of unusable sheets is refused',
    /no usable sheets/.test(parseError('{"sheets":[1,2,3]}')?.message ?? ''),
    parseError('{"sheets":[1,2,3]}')?.message);
}

// -------------------------------------------------- forgiving hand authoring ---

section('A hand-written sheet is normalised, not rejected');

{
  // The smallest useful sheet: a name and one field on one shelf.
  const { workbook, warnings } = parseWorkbookFile(
    JSON.stringify({
      sheets: [
        {
          name: '  Minimal  ',
          shelves: { columns: [{ field: 'Category' }] },
        },
      ],
    }),
  );
  const sheet = workbook.sheets[0];

  check('the name is trimmed', sheet.name === 'Minimal', JSON.stringify(sheet.name));
  check('an id is generated', sheet.id.length > 0, sheet.id);
  check('a missing mark becomes Automatic', sheet.mark === 'automatic', sheet.mark);
  check('missing shelves are created empty',
    sheet.shelves.rows.length === 0 && Array.isArray(sheet.shelves.tooltip),
    JSON.stringify(Object.keys(sheet.shelves)));
  check('an encoding without a kind defaults to dimension',
    sheet.shelves.columns[0].kind === 'dimension', sheet.shelves.columns[0].kind);
  check('an encoding is given an id', sheet.shelves.columns[0].id.length > 0);
  check('a missing filter list becomes empty', sheet.filters.length === 0);
  check('nothing had to be reported', warnings.length === 0, JSON.stringify(warnings));
}

{
  const { workbook, warnings } = parseWorkbookFile(
    JSON.stringify({
      sheets: [
        {
          name: 'Defaults',
          mark: 'kaleidoscope',
          shelves: {
            rows: [
              { field: 'Sales', kind: 'measure' },
              { field: 'Profit', kind: 'measure', aggregation: 'NONSENSE' },
            ],
          },
          filters: [{ field: 'Region', operator: 'sideways' }],
          palette: 99,
        },
      ],
      parameters: [
        { name: 'Broken list', type: 'list', value: 'x' },
        { name: 'A[B]', type: 'number', value: 1 },
        { name: 'Dup', type: 'number', value: 1 },
        { name: 'Dup', type: 'number', value: 2 },
      ],
    }),
  );
  const sheet = workbook.sheets[0];

  check('an unknown mark falls back to Automatic and says so',
    sheet.mark === 'automatic' && warnings.some((warning) => /mark/i.test(warning)),
    JSON.stringify(warnings));
  check('a measure without an aggregation defaults to SUM',
    sheet.shelves.rows[0].aggregation === 'SUM', sheet.shelves.rows[0].aggregation);
  check('an unknown aggregation defaults to SUM',
    sheet.shelves.rows[1].aggregation === 'SUM', sheet.shelves.rows[1].aggregation);
  check('an unknown filter operator drops the filter and says so',
    sheet.filters.length === 0 && warnings.some((warning) => /operator/i.test(warning)),
    JSON.stringify(warnings));
  check('an unknown colour scale falls back to blue and says so',
    sheet.palette === undefined && warnings.some((warning) => /colour scale/i.test(warning)),
    JSON.stringify(warnings));
  check('a list parameter with no values is dropped and reported',
    !workbook.parameters.some((parameter) => parameter.name === 'Broken list') &&
      warnings.some((warning) => /list with no values/i.test(warning)),
    JSON.stringify(warnings));
  check('a bracketed parameter name is dropped and reported',
    warnings.some((warning) => /bracket/i.test(warning)), JSON.stringify(warnings));
  check('a duplicated parameter name is dropped and reported',
    warnings.some((warning) => /duplicated/i.test(warning)), JSON.stringify(warnings));
}

section('Duplicate and dangling references are repaired and reported');

{
  const { workbook, warnings } = parseWorkbookFile(
    JSON.stringify({
      sheets: [
        { id: 'same', name: 'One' },
        { id: 'same', name: 'Two' },
      ],
    }),
  );
  check('a duplicate sheet id is made unique',
    new Set(workbook.sheets.map((sheet) => sheet.id)).size === 2,
    JSON.stringify(workbook.sheets.map((sheet) => sheet.id)));
  check('and the repair is reported', warnings.some((warning) => /duplicate/i.test(warning)),
    JSON.stringify(warnings));
}

{
  const { workbook } = parseWorkbookFile(
    JSON.stringify({
      sheets: [{ id: 'a', name: 'One' }],
      activeSheetId: 'does-not-exist',
    }),
  );
  check('an unknown active sheet falls back to the first',
    workbook.activeSheetId === 'a', workbook.activeSheetId);
}

{
  const { workbook, warnings } = parseWorkbookFile(
    JSON.stringify({
      sheets: [{ id: 'a', name: 'One' }, { id: 'b', name: 'Two' }],
      dashboards: [
        {
          id: 'd',
          name: 'Dash',
          panels: [
            { sheetId: 'a', x: 0, y: 0, w: 6, h: 2 },
            { sheetId: 'ghost', x: 6, y: 0, w: 6, h: 2 },
            { sheetId: 'b', x: 20, y: 0, w: 99, h: 99 },
          ],
        },
      ],
      view: 'dashboard',
      activeDashboardId: 'd',
    }),
  );

  check('a panel for a missing sheet is dropped and reported',
    workbook.dashboards[0].panels.length === 2 &&
      warnings.some((warning) => /panel/i.test(warning)),
    JSON.stringify(warnings));
  check('panel bounds are clamped to the grid',
    workbook.dashboards[0].panels[1].x === 11 &&
      workbook.dashboards[0].panels[1].w === 12 &&
      workbook.dashboards[0].panels[1].h === 6,
    JSON.stringify(workbook.dashboards[0].panels[1]));
}

{
  const { workbook } = parseWorkbookFile(
    JSON.stringify({
      sheets: [{ id: 'a', name: 'One' }],
      view: 'dashboard',
      activeDashboardId: 'missing',
    }),
  );
  check('a dashboard view with no dashboards falls back to the sheet view',
    workbook.view === 'sheet' && workbook.activeDashboardId === null,
    `${workbook.view}/${String(workbook.activeDashboardId)}`);
}

{
  const parsed = parseWorkbookFile('{"sheets":[{"name":"x","shelves":{"rows":[{}]}}]}');
  check('an encoding without a field is dropped and reported',
    parsed.warnings.some((warning) => /field without a name/i.test(warning)),
    JSON.stringify(parsed.warnings));
}

section('Workbook-owned connections and data sources');

{
  const workbook = fixture();
  workbook.connections = [
    {
      id: 'connection-1',
      name: 'Warehouse',
      url: 'http://127.0.0.1:8080',
      databaseName: 'database',
    },
  ];
  workbook.dataSources = [
    {
      id: 'datasource-1',
      name: 'Orders model',
      connectionId: 'connection-1',
      factTables: [
        {
          id: 'fact-orders',
          cube: 'Orders',
          name: 'Orders',
          joins: [{ cube: 'RegionAttr', using: 'Region', attributes: ['Manager', 'Owner'] }],
        },
        {
          id: 'fact-returns',
          cube: 'Returns',
          name: 'Returns',
          joins: [],
        },
      ],
      defaultTableId: 'fact-orders',
    },
  ];
  workbook.activeDataSourceId = 'datasource-1';
  workbook.sheets[0].tableId = 'fact-returns';
  workbook.sheets[1].tableId = 'fact-orders';

  const parsed = parseWorkbookFile(serialiseWorkbookFile(workbook));
  const source = parsed.workbook.dataSources?.[0];
  check('the connection survives the round trip',
    parsed.workbook.connections?.[0]?.url === 'http://127.0.0.1:8080',
    JSON.stringify(parsed.workbook.connections));
  check('both fact cubes survive, with joins',
    source?.factTables.length === 2 &&
      source.factTables[0].joins[0].attributes.join(',') === 'Manager,Owner',
    JSON.stringify(source));
  check('the default fact cube survives', source?.defaultTableId === 'fact-orders');
  check('sheet fact-cube roots survive',
    parsed.workbook.sheets[0].tableId === 'fact-returns' &&
      parsed.workbook.sheets[1].tableId === 'fact-orders',
    JSON.stringify(parsed.workbook.sheets.map((sheet) => sheet.tableId)));

  const legacy = parseWorkbookFile(
    JSON.stringify({ sheets: [{ name: 'Legacy' }] }),
  );
  check('a legacy file has no connections or data sources',
    legacy.workbook.connections?.length === 0 &&
      legacy.workbook.dataSources?.length === 0 &&
      legacy.workbook.activeDataSourceId === null);
}

section('Drill paths are reconciled against their hierarchy');

{
  const parsed = parseWorkbookFile(
    JSON.stringify({
      hierarchies: [
        {
          id: 'h1',
          name: 'Product',
          dataset: 'ds',
          fields: ['Category', 'Sub-Category'],
        },
      ],
      sheets: [
        {
          name: 'P',
          shelves: {
            columns: [
              {
                field: 'Sub-Category',
                kind: 'dimension',
                hierarchyId: 'h1',
                hierarchyLevel: 1,
                hierarchyName: 'Old',
                hierarchyFields: ['Old'],
              },
            ],
          },
        },
      ],
    }),
  );
  const encoding = parsed.workbook.sheets[0].shelves.columns[0];
  check('the path snapshot is refreshed from the hierarchy',
    encoding.hierarchyName === 'Product' &&
      JSON.stringify(encoding.hierarchyFields) === JSON.stringify(['Category', 'Sub-Category']),
    JSON.stringify(encoding));
  check('the active level is the stored level',
    encoding.hierarchyLevel === 1 && encoding.field === 'Sub-Category',
    `${encoding.hierarchyLevel} / ${encoding.field}`);
}

{
  const parsed = parseWorkbookFile(
    JSON.stringify({
      sheets: [
        {
          name: 'P',
          shelves: {
            columns: [
              { field: 'Region', kind: 'dimension', hierarchyId: 'missing', hierarchyLevel: 0 },
            ],
          },
        },
      ],
    }),
  );
  const encoding = parsed.workbook.sheets[0].shelves.columns[0];
  check('a missing hierarchy demotes the pill to a plain field',
    encoding.hierarchyId === undefined &&
      encoding.field === 'Region' &&
      parsed.warnings.some((warning) => /hierarchy is missing/.test(warning)),
    JSON.stringify({ encoding, warnings: parsed.warnings }));
}

console.log(`\n${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exitCode = 1;
