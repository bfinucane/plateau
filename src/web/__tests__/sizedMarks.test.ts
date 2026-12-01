/**
 * Circle and Square are point marks whose AREA can be driven by a second measure.
 *
 * The layout these checks pin: one dimension on the category axis, one measure on
 * the value axis, and a second measure on Size. It is the chart a 2-measure,
 * 1-dimension view needs once a heat map's second dimension is replaced by a
 * measure. Scatter remains the two-measure x/y case.
 */

import { createSheet } from '../viewModel.js';
import type { QueryResponse } from '../api.js';
import { buildChart } from '../chartSpec.js';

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

interface ColumnShape {
  name: string;
  kind: 'dimension' | 'measure';
}

function resultWith(columns: ColumnShape[], rows: (string | number | null)[][]): QueryResponse {
  return {
    columns: columns.map((column) => column.name),
    columnMeta: columns.map((column) =>
      column.kind === 'dimension'
        ? {
            name: column.name,
            kind: 'dimension' as const,
            dataType: 'string' as const,
            logicalType: 'string' as const,
            semanticType: 'nominal' as const,
            defaultAggregation: 'COUNT' as const,
          }
        : {
            name: column.name,
            kind: 'measure' as const,
            dataType: 'number' as const,
            logicalType: 'real' as const,
            semanticType: 'quantitative' as const,
            defaultAggregation: 'SUM' as const,
          },
    ),
    rows,
    dimensionNames: columns.filter((column) => column.kind === 'dimension').map((c) => c.name),
    measureNames: columns.filter((column) => column.kind === 'measure').map((c) => c.name),
    measureLabels: columns
      .filter((column) => column.kind === 'measure')
      .map((column) => `SUM(${column.name.replace(/^Sum of /, '')})`),
    domain: {},
    elapsedMs: 1,
    truncated: false,
    sourceRowCount: rows.length,
  };
}

interface PointSeries {
  name?: string;
  type?: string;
  symbol?: string;
  data?: ({ symbolSize?: number; value?: number[]; sizeValue?: number | null; sizeName?: string } | null)[];
  symbolOffset?: number[];
  markLine?: unknown;
}

const mainResult = resultWith(
  [
    { name: 'Region', kind: 'dimension' },
    { name: 'Sum of Sales', kind: 'measure' },
    { name: 'Sum of Quantity', kind: 'measure' },
  ],
  [
    ['East', 100, 10],
    ['West', 400, 40],
    ['Central', 100, 5],
  ],
);

function pointSheet(mark: 'circle' | 'square') {
  const sheet = createSheet('Points');
  sheet.mark = mark;
  sheet.shelves.columns = [{ id: 'c-region', field: 'Region', kind: 'dimension' }];
  sheet.shelves.rows = [{ id: 'r-sales', field: 'Sales', kind: 'measure', aggregation: 'SUM' }];
  return sheet;
}

// ------------------------------------------------------------ point marks ---

section('Circle draws points, not rounded bars');

{
  const sheet = pointSheet('circle');
  const built = buildChart(mainResult, sheet);
  const series = (built.option as { series?: PointSeries[] }).series ?? [];
  check('the mark renders a scatter series', series[0]?.type === 'scatter', String(series[0]?.type));
  check('one point per category', series[0]?.data?.length === 3,
    String(series[0]?.data?.length));
  check('the category axis is the dimension',
    (built.option as { xAxis?: { type?: string; data?: unknown[] } }).xAxis?.type === 'category' &&
      JSON.stringify((built.option as { xAxis?: { data?: unknown[] } }).xAxis?.data) ===
        JSON.stringify(['East', 'West', 'Central']),
    JSON.stringify((built.option as { xAxis?: { data?: unknown[] } }).xAxis?.data));
  check('the point carries its category position', JSON.stringify(series[0]?.data?.[1]?.value) ===
    JSON.stringify([1, 400]), JSON.stringify(series[0]?.data?.[1]?.value));
}

section('Square uses a square symbol');

{
  const built = buildChart(mainResult, pointSheet('square'));
  const series = (built.option as { series?: PointSeries[] }).series ?? [];
  check('Square selects the rect symbol', series[0]?.symbol === 'rect', String(series[0]?.symbol));
}

// --------------------------------------------------------------- size area ---

section('A measure on Size drives the point AREA');

{
  const sheet = pointSheet('circle');
  sheet.shelves.size = [
    { id: 's-quantity', field: 'Quantity', kind: 'measure', aggregation: 'SUM' },
  ];
  const built = buildChart(mainResult, sheet);
  const series = (built.option as { series?: PointSeries[] }).series ?? [];
  const sizes = (series[0]?.data ?? []).map((point) => point?.symbolSize ?? 0);
  console.log('  symbol sizes:', JSON.stringify(sizes));
  check('every point has a size', sizes.length === 3 && sizes.every((size) => size >= 8),
    JSON.stringify(sizes));
  check('the largest measure gets the largest area (West)',
    sizes[1] > sizes[0] && sizes[0] > sizes[2], JSON.stringify(sizes));
  check('the size is area-scaled, not linear',
    Math.abs(sizes[1] - 48) < 0.01 && Math.abs(sizes[0] - 28) < 0.01,
    JSON.stringify(sizes));
  check('the point keeps the raw size value for the tooltip',
    series[0]?.data?.[1]?.sizeValue === 40 && series[0]?.data?.[1]?.sizeName === 'Sum(Quantity)',
    JSON.stringify(series[0]?.data?.[1]));

  const formatter = (built.option as { tooltip?: { formatter?: (params: unknown) => string } })
    .tooltip?.formatter;
  const text = formatter?.([
    { name: 'West', seriesName: 'Sum of Sales', marker: '●', data: series[0]?.data?.[1] },
  ]);
  console.log('  tooltip:', JSON.stringify(text));
  check('the tooltip names the size measure and its value',
    typeof text === 'string' && /Sum\(Quantity\)/.test(text) && /40/.test(text),
    String(text));

  // Without Size the points keep a readable default rather than disappearing.
  const noSize = buildChart(mainResult, pointSheet('circle'));
  const defaultSizes =
    ((noSize.option as { series?: PointSeries[] }).series?.[0]?.data ?? []).map(
      (point) => point?.symbolSize ?? 0,
    );
  check('without Size every point uses the default size',
    defaultSizes.every((size) => size === 12), JSON.stringify(defaultSizes));
}

// ------------------------------------------------------------- colour split ---

section('A dimension on Colour still splits the points');

{
  const colored = resultWith(
    [
      { name: 'Region', kind: 'dimension' },
      { name: 'Segment', kind: 'dimension' },
      { name: 'Sum of Sales', kind: 'measure' },
    ],
    [
      ['East', 'Consumer', 100],
      ['West', 'Corporate', 400],
      ['Central', 'Consumer', 100],
    ],
  );
  const sheet = pointSheet('circle');
  sheet.shelves.color = [{ id: 'c-segment', field: 'Segment', kind: 'dimension' }];
  const built = buildChart(colored, sheet);
  const series = (built.option as { series?: PointSeries[] }).series ?? [];
  check('one series per colour value', series.length === 2, String(series.length));
  check('each series stays aligned to the category axis',
    series.every((entry) => entry.data?.length === 3), JSON.stringify(series.map((s) => s.data?.length)));
  check('other categories are gaps, not zeros',
    series.some((entry) => entry.data?.some((point) => point === null)),
    JSON.stringify(series.map((s) => s.data?.map((p) => p?.value))));
}

// -------------------------------------------------------- clustered measures ---

section('Two value measures become two clusters of points');

{
  const twoMeasures = resultWith(
    [
      { name: 'Region', kind: 'dimension' },
      { name: 'Sum of Sales', kind: 'measure' },
      { name: 'Sum of Profit', kind: 'measure' },
    ],
    [
      ['East', 100, 10],
      ['West', 400, 40],
    ],
  );
  const sheet = pointSheet('circle');
  sheet.shelves.rows = [
    { id: 'r-sales', field: 'Sales', kind: 'measure', aggregation: 'SUM' },
    { id: 'r-profit', field: 'Profit', kind: 'measure', aggregation: 'SUM' },
  ];
  const built = buildChart(twoMeasures, sheet);
  const series = (built.option as { series?: PointSeries[] }).series ?? [];
  check('each value measure is its own series', series.length === 2, String(series.length));
  check('the series are offset so both are visible',
    Array.isArray(series[0]?.symbolOffset) && Array.isArray(series[1]?.symbolOffset),
    JSON.stringify(series.map((entry) => entry.symbolOffset)));
}

// -------------------------------------------------------------- unaffected ---

section('Bars are unchanged; Size is still not a bar encoding');

{
  const sheet = pointSheet('circle');
  sheet.mark = 'column';
  sheet.shelves.size = [
    { id: 's-quantity', field: 'Quantity', kind: 'measure', aggregation: 'SUM' },
  ];
  const built = buildChart(mainResult, sheet);
  const series = (built.option as { series?: PointSeries[] }).series ?? [];
  check('a column mark still renders bars', series[0]?.type === 'bar', String(series[0]?.type));
}

section('Reference lines still reach a point mark');

{
  const sheet = pointSheet('circle');
  sheet.referenceLines = [{ id: 'target', value: 100, label: 'Target' }];
  const built = buildChart(mainResult, sheet);
  const series = (built.option as { series?: PointSeries[] }).series ?? [];
  check('the reference line is attached to the first series',
    Boolean(series[0]?.markLine), JSON.stringify(series[0]?.markLine));
}

console.log(`\n${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exitCode = 1;
