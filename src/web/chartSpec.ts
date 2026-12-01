/**
 * Builds ECharts specifications from query results.
 *
 * The renderer is deliberately spec-driven: `buildChart` is a pure function of
 * (query result, sheet, mark), so the same view can be re-rendered, exported, or
 * unit-tested without touching the DOM.
 */

import type { CellValue, QueryResponse } from './api';
import {
  pillLabel,
  sortDirection,
  ENCODING_SHELVES,
  HEAT_PALETTES,
  type Encoding,
  type ShelfId,
  type Sheet,
  effectiveMark,
  type MarkType,
} from './viewModel';
import { computeTableCalculation, type TableCalcSpec } from './tableCalcs';
import {
  forecastValues,
  isForecastDatePart,
  nextTemporalLabels,
  type ForecastDatePart,
} from './forecast';

/** A printable mark type (automatic already resolved). */
export type ResolvedMark = Exclude<MarkType, 'automatic'>;

/** The default Tableau 10 palette. */
export const TABLEAU10 = [
  '#4E79A7',
  '#F28E2B',
  '#E15759',
  '#76B7B2',
  '#59A14F',
  '#EDC948',
  '#B07AA1',
  '#FF9DA7',
  '#9C755F',
  '#BAB0AC',
];

/** Sequential palette used for continuous colour encodings. */
export const SEQUENTIAL = HEAT_PALETTES[0].colors;

/** The ramp chosen for a heat map; an absent or unknown index means blue. */
function heatPalette(sheet: Sheet | undefined): string[] {
  const index = sheet?.palette;
  const entry =
    typeof index === 'number'
      ? HEAT_PALETTES.find((candidate) => candidate.id === index)
      : undefined;
  return (entry ?? HEAT_PALETTES[0]).colors;
}

export interface ChartBuildResult {
  option: Record<string, unknown>;
  /** Message shown when the view cannot be drawn. */
  notice?: string;
}

function toNumber(value: CellValue): number | null {
  if (value === null || value === undefined) return null;
  const num = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(num) ? num : null;
}

function toText(value: CellValue): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'boolean') return value ? 'True' : 'False';
  return String(value);
}

/**
 * Compact number formatting that keeps axes readable.
 *
 * An absent value is `null`, and `''` on an axis is right: a tick with no label
 * reads as absence. Use `formatFull` where a visible "not zero" mark is needed.
 */
export function formatNumber(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '';
  const abs = Math.abs(value);
  if (abs >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(1)}B`;
  if (abs >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (abs >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  if (Number.isInteger(value)) return String(value);
  return value.toFixed(2);
}

/**
 * Full-precision formatting for labels and tooltips.
 *
 * `null` means the engine reports no value for that group, which is NOT the same
 * as zero. Rendering it as `0` (or as a blank that a reader fills in with zero)
 * turns absence into a measurement, so it gets an em dash: present but absent.
 */
export function formatFull(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  return value.toLocaleString('en-US', { maximumFractionDigits: 2 });
}

/**
 * A trend projection beyond the last point of a single-series time chart.
 *
 * The engine is not asked to forecast: the model is a least-squares line over the
 * values already in the result, and the future labels come from stepping the axis's
 * own date part. The historical series keeps its data unchanged and a dashed series
 * carries the projection, so the eye can tell which points are observed.
 */
function forecastExtension(
  result: QueryResponse,
  measureName: string,
  measureIndex: number,
  dimensionIndex: number,
  datePart: ForecastDatePart,
  categories: string[],
  periods: number,
): { categories: string[]; series: Record<string, unknown>[] } | null {
  const values = result.rows.map((row) => toNumber(row[measureIndex]));
  const fit = forecastValues(values, periods);
  if (!fit) return null;

  const lastLabel = toText(result.rows[result.rows.length - 1]?.[dimensionIndex]);
  const futureLabels = nextTemporalLabels(lastLabel, datePart, periods);
  if (futureLabels.length !== periods) return null;

  return {
    categories: [...categories, ...futureLabels.map((label) => formatCategory(label, true))],
    series: [
      {
        name: measureName ? `Forecast (${measureName})` : 'Forecast',
        type: 'line',
        smooth: true,
        symbol: 'circle',
        symbolSize: 5,
        showSymbol: true,
        // History stops where observation ends; the forecast starts there.
        data: [...new Array(values.length).fill(null), ...fit.forecast],
        lineStyle: { width: 2, type: 'dashed', color: '#8a94a3' },
        itemStyle: { color: '#8a94a3' },
        emphasis: { focus: 'series' },
      },
    ],
  };
}

/**
 * A constant line across the chart's value axis (a target, a budget, an average).
 *
 * Reference lines annotate the result; they never change the query. They are drawn
 * as an ECharts `markLine` on the first series, which is why only marks with a
 * single value axis offer them — `axis` says whether that axis is x (horizontal
 * bars) or y (everything else).
 */
function referenceLineMark(
  sheet: Sheet | undefined,
  axis: 'x' | 'y',
): Record<string, unknown> | undefined {
  const lines = sheet?.referenceLines ?? [];
  if (lines.length === 0) return undefined;
  return {
    symbol: 'none',
    silent: true,
    animation: false,
    lineStyle: { type: 'dashed', color: '#8a94a3', width: 1.2 },
    label: {
      show: true,
      position: 'insideEndTop',
      color: '#5b6472',
      fontSize: 10,
      formatter: (params: { name?: string }) => params.name ?? '',
    },
    data: lines.map((line) => ({
      [axis === 'x' ? 'xAxis' : 'yAxis']: line.value,
      name: line.label && line.label.trim() ? line.label.trim() : formatFull(line.value),
    })),
  };
}

/** Formats a date-ish string for display, e.g. 2024-03-01 -> Mar 2024. */
export function formatDateLabel(value: CellValue): string {
  const text = toText(value);
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(text);
  if (!match) return text;
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const month = months[Number(match[2]) - 1] ?? match[2];
  return `${month} ${match[1]}`;
}

/** Truthy when a date string looks like the first of a month. */
function isMonthStart(text: string): boolean {
  return /^\d{4}-\d{2}-01/.test(text);
}

function formatCategory(value: CellValue, isDate: boolean): string {
  if (!isDate) return toText(value);
  const text = toText(value);
  return isMonthStart(text) ? formatDateLabel(value) : text.slice(0, 10);
}

interface ColumnPlan {
  /** Column indices that hold dimensions. */
  dimensionIndices: number[];
  /** Column indices that hold measures. */
  measureIndices: number[];
  dimensionNames: string[];
  measureNames: string[];
  /** True per dimension index when the underlying field is temporal. */
  isTemporal: boolean[];
}

/** Locates dimension and measure columns in the query result. */
function planColumns(result: QueryResponse): ColumnPlan {
  const dimensionIndices: number[] = [];
  const measureIndices: number[] = [];
  const dimensionNames: string[] = [];
  const measureNames: string[] = [];
  const isTemporal: boolean[] = [];

  result.columnMeta.forEach((meta, index) => {
    if (meta.kind === 'measure') {
      measureIndices.push(index);
      measureNames.push(meta.name);
    } else {
      dimensionIndices.push(index);
      dimensionNames.push(meta.name);
      isTemporal.push(meta.dataType === 'date' || meta.logicalType === 'date' || meta.logicalType === 'datetime');
    }
  });

  return { dimensionIndices, measureIndices, dimensionNames, measureNames, isTemporal };
}

/**
 * Picks the field that labels the category axis of a bar-like chart.
 *
 * A dimension always wins over a measure, anywhere on either shelf. That rule is
 * the whole point of this function and it used to be violated: the previous
 * version looked at one shelf at a time and would accept a MEASURE from it,
 * falling through to the other shelf only when the first was empty.
 *
 * The ordinary layout — measure on Columns, dimension on Rows — therefore put the
 * measure on the category axis, so every bar was labelled with a sales total
 * instead of a category name. The chart looked fine and was labelled wrongly,
 * which is worse than failing.
 *
 * Orientation only decides which shelf is consulted FIRST, so a view with
 * dimensions on both shelves still gets the reading Tableau would give it:
 *
 *   vertical bars   categories on Columns
 *   horizontal bars categories on Rows
 *
 * @returns the dimension to label the axis with, or a measure when the view has
 *          no dimension at all (a single-number bar), or undefined when empty.
 */
export function pickCategoryEncoding(
  columnShelf: Encoding[],
  rowShelf: Encoding[],
  horizontal: boolean,
  paneBy?: string,
): Encoding | undefined {
  const dimensions = (shelf: Encoding[]) =>
    shelf.filter((e) => e.kind === 'dimension' && e.field !== paneBy);

  const preferred = horizontal ? dimensions(rowShelf) : dimensions(columnShelf);
  const other = horizontal ? dimensions(columnShelf) : dimensions(rowShelf);

  const dimension = preferred[0] ?? other[0];
  if (dimension) return dimension;

  /*
   * A split field is already named by the pane title. If it is the ONLY
   * dimension, falling back to it is still better than using a measure as the
   * category axis; it just repeats the pane title for a one-bar pane.
   */
  const allDimensions = (shelf: Encoding[]) => shelf.filter((e) => e.kind === 'dimension');
  const preferredDims = allDimensions(horizontal ? rowShelf : columnShelf);
  const otherDims = allDimensions(horizontal ? columnShelf : rowShelf);
  const fallbackDimension = preferredDims[0] ?? otherDims[0];
  if (fallbackDimension) return fallbackDimension;

  // No dimension anywhere: one measure on each shelf is a single-value bar, and
  // labelling it with the measure is the best available answer.
  return columnShelf[0] ?? rowShelf[0];
}

/**
 * Folds a hierarchy of dimension values into a category axis, one indented line
 * per level.
 *
 * The outer value is printed once, on the first row of its group, and its members
 * sit beneath it — the reading a nested (hierarchical) axis gives:
 *
 *     Consumer
 *        Ava Thompson
 *           Chairs
 *        Ben Carter
 *     Corporate
 *        Cara Diaz
 *
 * ECharts has no nested category axis, so the nesting is expressed in the label
 * rather than in the axis structure. That keeps it working for every mark that has
 * a category axis instead of only the ones with bespoke handling.
 *
 * A value that repeats the previous row at the same level is left blank, so a
 * group reads as a group even when a level is several rows tall.
 *
 * @param levels One array of values per level, outermost first, all row-aligned.
 */
export function nestCategoryLevels(levels: string[][]): string[] {
  const rowCount = levels.reduce((max, values) => Math.max(max, values.length), 0);
  const labels: string[] = [];

  for (let index = 0; index < rowCount; index++) {
    const lines = levels.map((values, level) => {
      const value = values[index] ?? '';
      const repeated = index > 0 && values[index - 1] === value;
      // The outermost level carries no indent; each level below it is indented
      // once more, and the drawn padding below follows the same rule.
      if (level === 0) return repeated ? '' : value;
      return `${'   '.repeat(level)}${repeated ? '' : value}`;
    });
    labels.push(lines.join('\n'));
  }

  return labels;
}

/**
 * Two-level shorthand for `nestCategoryLevels`.
 *
 * @param outer Outer dimension values, one per row.
 * @param inner Inner dimension values, one per row.
 */
export function nestCategories(outer: string[], inner: string[]): string[] {
  return nestCategoryLevels([outer, inner]);
}

/**
 * Builds a category axis whose labels carry every dimension of the grouping.
 *
 * `levels` are already-formatted value arrays, one per dimension, outermost first,
 * all row-aligned. The labels come back newline-separated (what ECharts expects for
 * a multi-line tick), and `axisLabel` carries the rich-style formatter that draws
 * the indent.
 *
 * The indent has to be DRAWN, not typed: ECharts centres each line of a multi-line
 * label, which cancels leading spaces, so the second level looks like a sibling of
 * the first. Rich styles give each line its own left edge and padding.
 */
/** Text width control for crowded axes: a hard cap with an ellipsis. */
function truncateLabel(value: string, maxChars: number): string {
  const text = String(value);
  return text.length > maxChars ? `${text.slice(0, Math.max(1, maxChars - 1))}…` : text;
}

/**
 * Small multiples are drawn in narrow panes, so their axes need a tighter layout
 * than a full-width chart. `paneBy` is the signal: every pane is one split, and
 * the same builders serve them.
 */
function compactPane(sheet?: Sheet): boolean {
  return Boolean(sheet?.paneBy);
}

function nestedCategoryAxis(
  levels: string[][],
  options: {
    rotateAt?: number;
    rotateDegrees?: number;
    /** Hard cap per label line, with an ellipsis. */
    truncateAt?: number;
    fontSize?: number;
    /**
     * Show every label even when ECharts thinks they overlap. Compact panes set
     * this because a dropped region label loses information; wide charts keep the
     * overlap hider so a dense axis cannot smear.
     */
    showAll?: boolean;
  } = {},
): { labels: string[]; axisLabel: Record<string, unknown>; levelCount: number } {
  const labels = nestCategoryLevels(levels);
  const levelCount = levels.length;
  const rotateAt = options.rotateAt ?? 8;
  const rotateDegrees = options.rotateDegrees ?? 32;
  const fontSize = options.fontSize ?? 11;
  const truncateAt = options.truncateAt;
  const showAll = options.showAll === true;

  if (levelCount <= 1) {
    /*
     * One level is a plain value list, NOT a hierarchy: `nestCategoryLevels` blanks
     * a repeated value so a group reads as a group, but a flat axis must print every
     * value. Blanking here also collapsed distinct axis keys into one (the heat map
     * lost its repeated row labels).
     */
    const flat = levels[0] ?? [];
    return {
      labels: flat,
      levelCount,
      axisLabel: {
        rotate: flat.length > rotateAt ? rotateDegrees : 0,
        ...(showAll ? { hideOverlap: false } : {}),
        fontSize,
        ...(truncateAt
          ? { formatter: (value: string) => truncateLabel(String(value), truncateAt) }
          : {}),
      },
    };
  }

  return {
    labels,
    levelCount,
    axisLabel: {
      rotate: labels.length > rotateAt ? rotateDegrees : 0,
      lineHeight: fontSize + 2,
      // Nested labels are wider, so the overlap hider starts dropping whole
      // categories — two of four regions disappeared once, which loses more than
      // the overlap ever cost. At small counts every label is shown.
      interval: (labels.length <= 12 ? 0 : 'auto') as number | 'auto',
      // Only widen the exception for dense labels (the previous behaviour) or for
      // a compact pane. Wide charts otherwise keep the outer overlap hider.
      ...(labels.length > 12 || showAll ? { hideOverlap: showAll ? false : true } : {}),
      fontSize,
      formatter: (value: string) => {
        const lines = String(value).split('\n');
        // Pad every level that exists, including blank repeated ones: a missing
        // line would otherwise shift the levels below it up.
        return Array.from(
          { length: levelCount },
          (_, level) => {
            const raw = (lines[level] ?? '').trim();
            const text = truncateAt ? truncateLabel(raw, truncateAt) : raw;
            return `{level${level}|${text}}`;
          },
        ).join('\n');
      },
      rich: Object.fromEntries(
        Array.from({ length: levelCount }, (_, level) => [
          `level${level}`,
          {
            align: 'left' as const,
            fontSize,
            color: '#5b6472',
            // The first level has no indent; each level below adds one, so the
            // drawn hierarchy matches the leading spaces in the data.
            padding: [0, 0, 0, level * 14] as [number, number, number, number],
          },
        ]),
      ),
    },
  };
}

/** True when the result column carries a date. */
function isTemporalColumn(result: QueryResponse, index: number): boolean {
  const meta = result.columnMeta[index];
  return (
    meta?.dataType === 'date' || meta?.logicalType === 'date' || meta?.logicalType === 'datetime'
  );
}

/**
 * Maps each shelf encoding to its column in the query result.
 *
 * Column names must be taken from the RESPONSE rather than reconstructed
 * locally. The server names a measure "Sum of Sales" while
 * `outputColumnName` would build "Sum" from a mis-split label, and calculated
 * measures are named differently again — so the engine's `measureLabels` array
 * is the only reliable bridge between a pill and its column.
 */
export interface EncodingColumns {
  /** Column index for an encoding, or -1 when it is not in the result. */
  indexOf(encoding: Encoding): number;
  /** Shelf lookup, so a builder can read the Color/Size/Label channels. */
  shelf(shelfId: ShelfId): Encoding[];
  /** True when the encoding resolves to a continuous measure column. */
  isMeasure(encoding: Encoding): boolean;
  /** Display name for a result column, with the aggregation for measures. */
  labelOf(index: number): string;
}

/**
 * The column name a table calculation is materialised under.
 *
 * Derived from the source column so it is unique and self-describing in the Data
 * tab: `RUNNING_SUM(Sum of Sales)`. Two calculations over the same measure
 * therefore get distinct columns even before the partitioning differs.
 */
export function tableCalcColumnName(sourceColumn: string, spec: TableCalcSpec): string {
  return `${spec.calculation}(${sourceColumn})`;
}

/**
 * Applies every table calculation on the sheet to a query result.
 *
 * Returns a NEW result in which each calculated measure's values are **replaced
 * in place**, and where the raw values are preserved in an appended
 * `<CALC>(<column>)` column.
 *
 * The replacement is what makes the calculation visible. Chart builders resolve
 * their measure through the query *plan* — indices computed before any table
 * calculation ran — so a calculation that only appended a column would be
 * computed, stored, and never plotted. Overwriting the planned column is what
 * makes every mark type honour it without each builder needing to know about
 * table calculations.
 *
 * The appended column keeps the raw aggregate available for the Data tab and for
 * comparison, under a name that says what was done to it.
 *
 * This runs on the client by design: a table calculation is defined over the rows
 * the query returned, so it needs nothing from the engine and behaves identically
 * for a local CSV and a remote Patricia cube.
 */
export function applyTableCalcs(result: QueryResponse, sheet: Sheet): QueryResponse {
  const encodings: Encoding[] = [];
  for (const shelfId of ENCODING_SHELVES) {
    for (const encoding of sheet.shelves[shelfId] ?? []) {
      if (encoding.kind === 'measure' && encoding.tableCalc) encodings.push(encoding);
    }
  }
  if (encodings.length === 0) return result;

  const columns = resolveEncodingColumns(result, sheet);

  const nextColumns = [...result.columns];
  const nextMeta = [...result.columnMeta];
  const nextRows = result.rows.map((row) => [...row]);
  const nextMeasureNames = [...result.measureNames];
  const nextMeasureLabels = [...result.measureLabels];

  let applied = 0;

  for (const encoding of encodings) {
    const sourceIndex = columns.indexOf(encoding);
    // A measure whose column is not in the result cannot be calculated over.
    if (sourceIndex === -1) continue;

    const sourceColumn = result.columns[sourceIndex];
    const spec = encoding.tableCalc!;
    const derivedName = tableCalcColumnName(sourceColumn, spec);

    let computed;
    try {
      computed = computeTableCalculation(result.rows, result.columns, sourceColumn, spec);
    } catch {
      // A bad partition/order reference is the sheet's problem; leaving the
      // result untouched is better than producing a half-applied one.
      continue;
    }
    applied++;

    // 1. Replace the planned column, so every builder plots the calculation.
    for (let row = 0; row < nextRows.length; row++) {
      const value = computed.values[row];
      nextRows[row][sourceIndex] =
        value === undefined || value instanceof Date ? null : value;
    }

    // 2. Keep the raw values alongside, for the Data tab and for comparison.
    if (!nextColumns.includes(derivedName)) {
      nextColumns.push(derivedName);
      for (let row = 0; row < nextRows.length; row++) {
        nextRows[row].push(result.rows[row][sourceIndex] ?? null);
      }
      const sourceMeta = result.columnMeta[sourceIndex];
      nextMeta.push({
        ...sourceMeta,
        name: derivedName,
        kind: 'measure',
        dataType: 'number',
        logicalType: 'real',
        semanticType: 'quantitative',
        defaultAggregation: 'SUM',
      });
      nextMeasureNames.push(derivedName);
      nextMeasureLabels.push(derivedName);
    }
  }

  if (applied === 0) return result;

  return {
    ...result,
    columns: nextColumns,
    columnMeta: nextMeta,
    rows: nextRows,
    measureNames: nextMeasureNames,
    measureLabels: nextMeasureLabels,
  };
}

export function resolveEncodingColumns(result: QueryResponse, sheet: Sheet): EncodingColumns {
  const lookup = new Map<string, number>();

  // `measureLabels` is indexed by MEASURE position, not by column position. The
  // engine emits labels only for measures, so with any dimension in the result
  // the two indices are offset. Align each label with the column that actually
  // carries that measure name.
  const labelForMeasure = new Map<string, string>();
  result.measureNames.forEach((name, i) => {
    const label = result.measureLabels?.[i];
    if (label && !labelForMeasure.has(name)) labelForMeasure.set(name, label);
  });

  for (let i = 0; i < result.columnMeta.length; i++) {
    const meta = result.columnMeta[i];

    const measureLabel = labelForMeasure.get(meta.name);
    if (measureLabel) lookup.set(`measure:${measureLabel}`, i);

    lookup.set(`${meta.kind}:${meta.name}`, i);
    // Unqualified fallback by field name.
    if (!lookup.has(meta.name)) lookup.set(meta.name, i);
  }

  const indexOf = (encoding: Encoding): number => {
    // A table-calculated encoding resolves to its DERIVED column, not the source
    // one. Without this the chart would silently plot the raw aggregate and the
    // calculation would appear to do nothing.
    if (encoding.tableCalc) {
      const source = sourceIndexOf(encoding);
      const sourceColumn = source === -1 ? null : result.columns[source];
      if (sourceColumn) {
        const derived = tableCalcColumnName(sourceColumn, encoding.tableCalc);
        const direct = result.columns.indexOf(derived);
        if (direct !== -1) return direct;
      }
      // Not materialised (no calculation ran); fall through to the source so the
      // view still renders rather than disappearing.
    }
    return sourceIndexOf(encoding);
  };

  const sourceIndexOf = (encoding: Encoding): number => {
    if (encoding.kind === 'measure') {
      const key = `measure:${pillLabel(encoding)}`;
      if (lookup.has(key)) return lookup.get(key)!;
    }
    const kindKey = `${encoding.kind}:${encoding.field}`;
    if (lookup.has(kindKey)) return lookup.get(kindKey)!;
    if (lookup.has(encoding.field)) return lookup.get(encoding.field)!;
    return -1;
  };

  return {
    indexOf,
    shelf: (shelfId: ShelfId) => sheet.shelves[shelfId] ?? [],
    isMeasure: (encoding: Encoding) => encoding.kind === 'measure',
    labelOf: (index: number) => measureLabelOf(result, index),
  };
}

/**
 * The display name for a result column.
 *
 * Measures are shown with their aggregation — `Average of Margin` — so a
 * tooltip never reports a bare `Margin` that could be mistaken for a raw value.
 * Dimensions keep their own name.
 */
export function measureLabelOf(result: QueryResponse, index: number): string {
  const meta = result.columnMeta[index];
  if (!meta) return '';

  if (meta.kind === 'measure') {
    const position = result.measureNames.indexOf(meta.name);
    const pill = position >= 0 ? result.measureLabels?.[position] : undefined;
    if (pill) {
      // Pill labels are spelled SUM(Sales); render them as Sum(Sales) so they sit
      // comfortably next to the human-readable dimension names.
      const match = /^([A-Z]+)\((.*)\)$/.exec(pill);
      if (match) {
        const fn = match[1].charAt(0) + match[1].slice(1).toLowerCase();
        return `${fn}(${match[2]})`;
      }
      return pill;
    }
  }
  return meta.name;
}
const AXIS_LABEL_STYLE = { color: '#5b6472', fontSize: 11 };
const AXIS_LINE_STYLE = { lineStyle: { color: '#d7dbe0' } };
const GRID_SPLIT_STYLE = { lineStyle: { color: '#eef1f4', type: 'dashed' as const } };

/** Base option shared by every chart: grid, tooltip, legend, animation. */
function baseOption(title?: string): Record<string, unknown> {
  return {
    animationDuration: 320,
    animationEasing: 'cubicOut',
    color: TABLEAU10,
    title: title
      ? { text: title, left: 8, top: 6, textStyle: { fontSize: 13, color: '#2b3440', fontWeight: 600 } }
      : undefined,
    grid: { left: 72, right: 28, top: title ? 48 : 28, bottom: 68, containLabel: true },
    tooltip: {
      trigger: 'item',
      backgroundColor: 'rgba(28,34,44,0.94)',
      borderWidth: 0,
      padding: [8, 11],
      textStyle: { color: '#eef2f7', fontSize: 12 },
      extraCssText: 'border-radius:6px;box-shadow:0 6px 20px rgba(0,0,0,0.22);',
    },
    legend: {
      bottom: 6,
      type: 'scroll',
      itemWidth: 12,
      itemHeight: 12,
      itemGap: 14,
      textStyle: { fontSize: 11, color: '#5b6472' },
    },
  };
}

/** Builds the tooltip formatter that shows full, unrounded numbers. */
function tooltipFormatter(measureNames: string[]) {
  return (params: unknown): string => {
    const list = Array.isArray(params) ? params : [params];
    const first = list[0] as { name?: string; seriesName?: string; value?: unknown; dataIndex?: number };
    const header = first.seriesName && first.seriesName !== 'Total' ? `${first.name ?? ''}` : `${first.name ?? ''}`;

    const lines = list.map((raw) => {
      const item = raw as { seriesName?: string; value?: unknown; color?: string; marker?: string };
      const value = item.value;
      let text: string;
      if (Array.isArray(value)) {
        // Scatter points arrive as [x, y, extra...]; an absent coordinate is shown
        // as an em dash rather than disappearing from the readout.
        text = value.map((v) => (v === null || v === undefined ? '—' : typeof v === 'number' ? formatFull(v) : toText(v as CellValue))).join(', ');
      } else if (value === null || value === undefined) {
        text = '—';
      } else if (typeof value === 'number') {
        text = formatFull(value);
      } else {
        text = toText(value as CellValue);
      }
      const marker = item.marker ?? '';
      const label = item.seriesName ? `${item.seriesName}: ` : '';
      return `${marker}${label}<b>${text}</b>`;
    });

    void measureNames;
    return [`<div style="font-weight:600;margin-bottom:3px">${header}</div>`, ...lines].join('<br/>');
  };
}

/**
 * Builds the full ECharts option for a query result.
 */
export function buildChart(
  result: QueryResponse,
  sheet: Sheet,
  mark: ResolvedMark = effectiveMark(sheet),
): ChartBuildResult {
  if (result.rows.length === 0) {
    return { option: baseOption(), notice: 'No rows match the current filters.' };
  }

  const plan = planColumns(result);
  const columns = resolveEncodingColumns(result, sheet);
  const primaryMeasureIndex = plan.measureIndices[0];

  if (primaryMeasureIndex === undefined && mark !== 'text') {
    return {
      option: baseOption(),
      notice: 'Place at least one measure on Columns, Rows, or Size to draw a chart.',
    };
  }

  /*
   * A measure cell with no data in its group arrives as `null` — never as `0` and
   * never as a dash. A chart cannot draw an absent value, and silently plotting it
   * at zero would invent a measurement. When EVERY group is absent there is
   * nothing to draw at all, so say so once instead of rendering empty axes.
   */
  if (mark !== 'text' && plan.measureIndices.length > 0) {
    const everyMeasureAbsent = result.rows.every((row) =>
      plan.measureIndices.every((index) => row[index] === null || row[index] === undefined),
    );
    if (everyMeasureAbsent) {
      return {
        option: baseOption(),
        notice:
          'Every group has an absent value for the measure: the engine reports empty ' +
          'cells as null, and absent is not zero. Change the filters, or wrap the ' +
          'formula in ZN() to turn absence into a value.',
      };
    }
  }

  switch (mark) {
    case 'text':
      return buildTable(result);
    case 'column':
      return buildBarLike(result, plan, 'column', sheet, columns);
    case 'bar':
      return buildBarLike(result, plan, 'bar', sheet, columns);
    case 'line':
    case 'area':
      return buildLineLike(result, plan, mark === 'area', sheet, columns);
    case 'pie':
      return buildPie(result, plan, sheet, columns);
    case 'scatter':
      return buildScatter(result, plan, sheet, columns);
    case 'circle':
    case 'square':
      return buildPointLike(result, plan, mark, sheet, columns);
    case 'heatmap':
      return buildHeatmap(result, plan, sheet, columns);
    case 'treemap':
      return buildTreemap(result, plan, sheet, columns);
    case 'waterfall':
      return buildWaterfall(result, plan);
    case 'histogram':
      return buildHistogram(result, plan);
    default:
      return buildBarLike(result, plan, 'column');
  }
}

/** Column and row charts share the category-vs-measure layout. */
function buildBarLike(
  result: QueryResponse,
  plan: ColumnPlan,
  orientation: 'column' | 'bar',
  sheet?: Sheet,
  columns?: EncodingColumns,
): ChartBuildResult {
  const planMeasureIndex = plan.measureIndices[0];
  const planDimensionIndex = plan.dimensionIndices[0];
  const planMeasureName = plan.measureNames[0] ?? 'Value';

  const horizontal = orientation === 'bar';

  // No dimension: a single aggregate, drawn as one bar.
  if (planDimensionIndex === undefined) {
    const value = toNumber(result.rows[0][planMeasureIndex]);
    return {
      option: {
        ...baseOption(),
        grid: { left: 72, right: 40, top: 28, bottom: 40, containLabel: true },
        xAxis: { type: 'category', data: [planMeasureName], axisLabel: AXIS_LABEL_STYLE, axisLine: AXIS_LINE_STYLE },
        yAxis: { type: 'value', splitLine: GRID_SPLIT_STYLE, axisLabel: AXIS_LABEL_STYLE },
        // `value` may be null: ECharts draws no bar, which is the honest picture of
        // an absent total, and the label reads as an em dash rather than "0".
        series: [{ type: 'bar', data: [value], barMaxWidth: 120, markLine: referenceLineMark(sheet, 'y'), label: { show: true, position: 'top', formatter: () => formatFull(value) } }],
        legend: { show: false },
      },
    };
  }

  // --- which field is the category axis, and is colour splitting it? -------
  //
  // Read the shelves directly. Deriving this from result column order breaks as
  // soon as a field sits on Color, because that adds a grouping dimension the
  // axis must not also enumerate.
  const columnShelf = sheet?.shelves.columns ?? [];
  const rowShelf = sheet?.shelves.rows ?? [];

  /**
   * Picks the field that labels the category axis.
   *
   * Which shelf that is depends on orientation:
   *
   *   - vertical bars put the categories on Columns and the measure on Rows;
   *   - horizontal bars put the categories on Rows and the measure on Columns.
   *
   * Within the chosen shelf a dimension is preferred, since a measure there
   * would mean a value axis rather than categories.
   */
  const axisEncoding = pickCategoryEncoding(columnShelf, rowShelf, horizontal, sheet?.paneBy);

  const colorEncoding = columns?.shelf('color')[0];
  const colorIndex =
    columns && colorEncoding && colorEncoding.kind === 'dimension' && axisEncoding
      ? columns.indexOf(colorEncoding)
      : -1;

  // When colour is the only other field, it becomes the series and is excluded
  // from the axis so each category appears once.
  const axisIndex = axisEncoding ? columns?.indexOf(axisEncoding) ?? -1 : -1;
  const dimensionIndex = axisIndex >= 0 ? axisIndex : plan.dimensionIndices[0];

  const resolvedMeasureIndex =
    columns && axisEncoding
      ? plan.measureIndices.find((i) => i !== axisIndex)
      : planMeasureIndex;
  /*
   * A bar has ONE value shelf: Columns for a horizontal bar, Rows for a
   * vertical one. Only measures on that shelf can be plotted. Taking the second
   * measure from the opposite shelf made the category label sit between two
   * clustered series while only one bar was visible — the reported "labels
   * below the bars" in a row chart with Sales on Columns and Quantity on Rows.
   */
  const valueShelfMeasureIndices = (horizontal ? columnShelf : rowShelf)
    .filter((encoding) => encoding.kind === 'measure')
    .map((encoding) => (columns ? columns.indexOf(encoding) : -1))
    .filter((index) => index >= 0);
  const measureForValues =
    valueShelfMeasureIndices[0] ?? resolvedMeasureIndex ?? planMeasureIndex;
  const measureName =
    measureForValues >= 0 ? result.columnMeta[measureForValues]?.name ?? planMeasureName : planMeasureName;

  const isDate = plan.isTemporal[plan.dimensionIndices.indexOf(dimensionIndex)];
  const categories = result.rows.map((row) => formatCategory(row[dimensionIndex], isDate));
  const values = result.rows.map((row) => toNumber(row[measureForValues]));

  // Second measure on the VALUE shelf becomes a second series (clustered bars).
  // A measure on the category shelf has no bar to attach to and is not plotted.
  const secondMeasureIndex = valueShelfMeasureIndices[1];

  const barStyle = { borderRadius: [3, 3, 0, 0] as [number, number, number, number] };

  const series: Record<string, unknown>[] = [];
  let legendVisible = secondMeasureIndex !== undefined;

  if (colorIndex >= 0) {
    const colorIsDate =
      result.columnMeta[colorIndex]?.dataType === 'date' ||
      result.columnMeta[colorIndex]?.logicalType === 'date' ||
      result.columnMeta[colorIndex]?.logicalType === 'datetime';

    // seriesKey -> category -> value
    const bySeries = new Map<string, Map<string, number | null>>();
    const order: string[] = [];

    result.rows.forEach((row, i) => {
      const key = formatCategory(row[colorIndex], colorIsDate) || '(none)';
      if (!bySeries.has(key)) {
        bySeries.set(key, new Map());
        order.push(key);
      }
      bySeries.get(key)!.set(categories[i], values[i]);
    });

    for (const key of order) {
      const bucket = bySeries.get(key)!;
      series.push({
        name: key,
        type: 'bar',
        stack: 'total',
        data: categories.map((category) => bucket.get(category) ?? null),
        barMaxWidth: 64,
        itemStyle: barStyle,
        emphasis: { focus: 'series' },
      });
    }
    legendVisible = true;
  } else {
    series.push({
      name: measureName,
      type: 'bar',
      data: values,
      barMaxWidth: 64,
      itemStyle: barStyle,
      emphasis: { focus: 'series' },
    });

    if (secondMeasureIndex !== undefined) {
      series.push({
        name: result.columnMeta[secondMeasureIndex]?.name ?? plan.measureNames[1],
        type: 'bar',
        data: result.rows.map((row) => toNumber(row[secondMeasureIndex])),
        barMaxWidth: 64,
        itemStyle: barStyle,
        emphasis: { focus: 'series' },
      });
    }
  }

  /*
   * A second, third, or fourth dimension has nowhere to go in a single-axis chart:
   * it groups the query but is never shown, so the axis repeats the first
   * dimension's labels and the others are invisible. That is what made "Manager
   * with any other dimension" look broken — the manager was in the data and
   * nowhere on screen.
   *
   * Every extra PLACED dimension becomes a nesting level in the axis label, so the
   * hierarchy is at least readable. Only dimensions the user actually placed are
   * nested: a join can add the conformed key to the grouping without it being on a
   * shelf, and printing that would put Region under Manager even though Region was
   * never asked for.
   *
   * A dimension on Color is the series, not a level — it already appears in the
   * legend, and printing it under every category would say the same thing twice.
   */
  const placedDimensions = [...(sheet?.shelves.columns ?? []), ...(sheet?.shelves.rows ?? [])].filter(
    (encoding) => encoding.kind === 'dimension' && encoding.id !== axisEncoding?.id,
  );
  const nestedEncodings = placedDimensions.filter(
    (encoding) =>
      // A dimension used to SPLIT the view is already named by the pane title.
      // Repeating it as a nested axis level puts the product name under every bar
      // (and crowds the axis) for no new information.
      encoding.field !== sheet?.paneBy &&
      !(colorEncoding?.kind === 'dimension' && encoding.id === colorEncoding.id),
  );
  const nestedIndices = nestedEncodings
    .map((encoding) => (columns ? columns.indexOf(encoding) : -1))
    .filter((index) => index >= 0);

  const compact = compactPane(sheet);
  const axis = nestedCategoryAxis(
    [
      result.rows.map((row) => formatCategory(row[dimensionIndex], isDate)),
      ...nestedIndices.map((index) =>
        result.rows.map((row) => formatCategory(row[index], isTemporalColumn(result, index))),
      ),
    ],
    {
      // In a quarter-width pane, three long category names cannot share the axis:
      // rotate them (and truncate the very long ones) instead of letting ECharts
      // drop labels or draw them over each other. Horizontal bars keep their
      // labels horizontal, so they only get truncation.
      rotateAt: horizontal ? 1_000 : compact ? 3 : 8,
      rotateDegrees: compact ? 30 : 32,
      truncateAt: compact ? (horizontal ? 18 : 14) : undefined,
      fontSize: compact ? 10 : 11,
      showAll: compact,
    },
  );

  const categoryAxis = {
    type: 'category',
    data: axis.labels,
    axisLabel: {
      ...AXIS_LABEL_STYLE,
      hideOverlap: true,
      ...axis.axisLabel,
    },
    axisLine: AXIS_LINE_STYLE,
    axisTick: { show: false },
  };
  const valueAxis = {
    type: 'value',
    splitLine: GRID_SPLIT_STYLE,
    // Fewer ticks in a short pane: five numeric labels in ~70 px of plot is what
    // made the value axis read as a smear.
    splitNumber: compact ? 3 : undefined,
    axisLabel: {
      ...AXIS_LABEL_STYLE,
      // The value axis is where a short pane's labels collide vertically; the
      // overlap hider is only needed there, not on a full-width chart.
      ...(compact ? { fontSize: 10, hideOverlap: true } : {}),
      formatter: (v: number) => formatNumber(v),
    },
    axisLine: { show: false },
  };

  /**
   * Orientation for a horizontal bar chart.
   *
   * A category axis runs bottom-to-top by default, so the first row of the
   * result lands at the BOTTOM. With a descending sort that puts the largest
   * value lowest, which reads as ascending — the opposite of what the Sort
   * control promises. Flipping the axis makes descending read top-to-bottom,
   * matching how a ranked list is normally read.
   */
  const descends = sheet ? sortDirection(sheet) === 'desc' : false;
  const categoryAxisOrientation = horizontal && descends ? { inverse: true } : {};

  // One line set on the value axis; horizontal bars put that axis on x.
  const referenceLines = referenceLineMark(sheet, horizontal ? 'x' : 'y');
  if (referenceLines && series.length > 0) {
    (series[0] as Record<string, unknown>).markLine = referenceLines;
  }

  return {
    option: {
      ...baseOption(),
      // A pane is ~260 px wide and ~200 px tall. The base margins are for a
      // full-width chart; `containLabel` keeps the small left margin honest when
      // the value labels are short (they are compacted via formatNumber).
      ...(compact
        ? {
            grid: {
              left: horizontal ? 64 : 44,
              right: 14,
              top: 12,
              bottom: horizontal ? 42 : 58,
              containLabel: true,
            },
          }
        : {}),
      tooltip: { ...(baseOption().tooltip as object), trigger: 'axis', axisPointer: { type: 'shadow' }, formatter: tooltipFormatter(plan.measureNames) },
      xAxis: horizontal ? valueAxis : categoryAxis,
      yAxis: horizontal ? { ...categoryAxis, ...categoryAxisOrientation } : valueAxis,
      series,
      legend: legendVisible
        ? { bottom: 6, type: 'scroll', itemWidth: 12, itemHeight: 12, itemGap: 14, textStyle: { fontSize: 11, color: '#5b6472' } }
        : { show: false },
    },
  };
}

/**
 * Circle and Square: one point per category, with the measure's value on the
 * value axis and a second measure on Size deciding the mark's AREA.
 *
 * These marks used to be bars with a border radius, so the Size shelf — which the
 * Marks card offers on every mark — was a silent no-op. A point plot is what the
 * mark names promise ("magnitude comparison that avoids zero baselines"), and it
 * is the chart a second measure on Size is for. Scatter keeps the two-measure
 * x/y case.
 */
function buildPointLike(
  result: QueryResponse,
  plan: ColumnPlan,
  symbol: 'circle' | 'square',
  sheet: Sheet,
  columns: EncodingColumns,
): ChartBuildResult {
  const columnShelf = sheet.shelves.columns;
  const rowShelf = sheet.shelves.rows;

  const axisEncoding = pickCategoryEncoding(columnShelf, rowShelf, false, sheet.paneBy);
  const isDimension = axisEncoding?.kind === 'dimension';
  const dimensionIndex = isDimension ? columns.indexOf(axisEncoding!) : -1;

  // A dimension on Rows with the measure on Columns is the horizontal dot plot;
  // the usual dimension on Columns + measure on Rows is vertical.
  const horizontal =
    isDimension &&
    rowShelf.some((encoding) => encoding.id === axisEncoding!.id) &&
    !columnShelf.some((encoding) => encoding.id === axisEncoding!.id);
  const valueShelf = horizontal ? columnShelf : rowShelf;
  const shelfValueIndices = valueShelf
    .filter((encoding) => encoding.kind === 'measure')
    .map((encoding) => columns.indexOf(encoding))
    .filter((index) => index >= 0);
  const fallbackValue = plan.measureIndices.find((index) => index !== dimensionIndex);
  const valueMeasureIndices =
    shelfValueIndices.length > 0
      ? shelfValueIndices
      : fallbackValue !== undefined
        ? [fallbackValue]
        : [];
  if (valueMeasureIndices.length === 0) {
    return {
      option: baseOption(),
      notice: 'A Circle or Square mark needs a measure on Rows (or Columns).',
    };
  }

  const colorEncoding = columns.shelf('color')[0];
  const colorIndex =
    colorEncoding && colorEncoding.kind === 'dimension' ? columns.indexOf(colorEncoding) : -1;
  const sizeEncoding = columns.shelf('size')[0];
  const sizeIndex = sizeEncoding ? columns.indexOf(sizeEncoding) : -1;
  const sizeLabel = sizeIndex >= 0 ? columns.labelOf(sizeIndex) : '';

  const isDate =
    dimensionIndex >= 0 &&
    (result.columnMeta[dimensionIndex]?.dataType === 'date' ||
      result.columnMeta[dimensionIndex]?.logicalType === 'date' ||
      result.columnMeta[dimensionIndex]?.logicalType === 'datetime');
  const categories =
    dimensionIndex >= 0
      ? result.rows.map((row) => formatCategory(row[dimensionIndex], isDate))
      : ['Total'];

  // Extra placed dimensions nest into the category label, exactly as they do on a
  // bar; a dimension on Colour is already the series and is not repeated.
  const placedDimensions = [...columnShelf, ...rowShelf].filter(
    (encoding) =>
      encoding.kind === 'dimension' &&
      encoding.id !== axisEncoding?.id &&
      !(colorEncoding?.kind === 'dimension' && encoding.id === colorEncoding.id),
  );
  const nestedIndices = placedDimensions
    .map((encoding) => columns.indexOf(encoding))
    .filter((index) => index >= 0);
  const compact = compactPane(sheet);
  const axis = nestedCategoryAxis(
    [
      categories,
      ...nestedIndices.map((index) =>
        result.rows.map((row) => formatCategory(row[index], isTemporalColumn(result, index))),
      ),
    ],
    {
      rotateAt: horizontal ? 1_000 : compact ? 3 : 8,
      rotateDegrees: compact ? 30 : 32,
      truncateAt: compact ? (horizontal ? 18 : 14) : undefined,
      fontSize: compact ? 10 : 11,
      showAll: compact,
    },
  );
  const labels = axis.labels;

  // --- size scaling --------------------------------------------------------
  const sizeValues =
    sizeIndex >= 0
      ? result.rows
          .map((row) => toNumber(row[sizeIndex]))
          .filter((value): value is number => value !== null)
          .map((value) => Math.abs(value))
      : [];
  const maxSize = sizeValues.length ? Math.max(...sizeValues) : 1;
  const symbolFor = (row: CellValue[]): number => {
    if (sizeIndex < 0) return 12;
    const value = toNumber(row[sizeIndex]);
    // A missing size does not hide the point: the point exists, its size is just
    // unknown, so it takes the default. Area (not diameter) follows the value.
    if (value === null) return 12;
    return 8 + 40 * Math.sqrt(maxSize > 0 ? Math.abs(value) / maxSize : 0);
  };

  interface PointData {
    value: [number, number];
    symbolSize: number;
    name: string;
    sizeValue: number | null;
    sizeName: string;
  }
  const pointFor = (row: CellValue[], measureIndex: number, index: number): PointData | null => {
    const value = toNumber(row[measureIndex]);
    if (value === null) return null;
    return {
      // Explicit category index: duplicate (nested) labels stay distinct.
      value: horizontal ? [value, index] : [index, value],
      symbolSize: symbolFor(row),
      name: labels[index] ?? '',
      sizeValue: sizeIndex >= 0 ? toNumber(row[sizeIndex]) : null,
      sizeName: sizeLabel,
    };
  };

  const symbolName = symbol === 'square' ? 'rect' : 'circle';
  const seriesStyle = {
    symbol: symbolName,
    type: 'scatter',
    symbolSize: (data: unknown) => (data as { symbolSize?: number }).symbolSize ?? 12,
    itemStyle: { opacity: 0.82, borderColor: 'rgba(255,255,255,0.8)', borderWidth: 1 },
    emphasis: { itemStyle: { opacity: 1 } },
  };

  const series: Record<string, unknown>[] = [];
  if (colorIndex >= 0) {
    const colorIsDate =
      result.columnMeta[colorIndex]?.dataType === 'date' ||
      result.columnMeta[colorIndex]?.logicalType === 'date' ||
      result.columnMeta[colorIndex]?.logicalType === 'datetime';
    const order: string[] = [];
    const byColor = new Map<string, Set<CellValue[]>>();
    for (const row of result.rows) {
      const key = formatCategory(row[colorIndex], colorIsDate) || '(none)';
      if (!byColor.has(key)) {
        byColor.set(key, new Set());
        order.push(key);
      }
      byColor.get(key)!.add(row);
    }
    for (const key of order) {
      const groupRows = byColor.get(key)!;
      series.push({
        ...seriesStyle,
        name: key,
        data: result.rows.map((row, index) =>
          groupRows.has(row) ? pointFor(row, valueMeasureIndices[0], index) : null,
        ),
      });
    }
  } else {
    const plotted = valueMeasureIndices.slice(0, 2);
    plotted.forEach((measureIndex, measurePosition) => {
      // Two measures on the value shelf are a clustered comparison; offset the
      // dots within the category so both are visible.
      const offset =
        plotted.length > 1 ? (measurePosition - (plotted.length - 1) / 2) * 14 : 0;
      series.push({
        ...seriesStyle,
        name: result.columnMeta[measureIndex]?.name ?? `Measure ${measurePosition + 1}`,
        data: result.rows.map((row, index) => pointFor(row, measureIndex, index)),
        ...(offset !== 0 ? { symbolOffset: horizontal ? [0, offset] : [offset, 0] } : {}),
      });
    });
  }

  const categoryAxis = {
    type: 'category',
    data: labels,
    axisLabel: { ...AXIS_LABEL_STYLE, hideOverlap: true, ...axis.axisLabel },
    axisLine: AXIS_LINE_STYLE,
    axisTick: { show: false },
  };
  const valueAxis = {
    type: 'value',
    splitLine: GRID_SPLIT_STYLE,
    splitNumber: compact ? 3 : undefined,
    axisLabel: {
      ...AXIS_LABEL_STYLE,
      ...(compact ? { fontSize: 10, hideOverlap: true } : {}),
      formatter: (v: number) => formatNumber(v),
    },
    axisLine: { show: false },
  };

  const descends = sortDirection(sheet) === 'desc';
  const categoryAxisOrientation = horizontal && descends ? { inverse: true } : {};

  const referenceLines = referenceLineMark(sheet, horizontal ? 'x' : 'y');
  if (referenceLines && series.length > 0) {
    (series[0] as Record<string, unknown>).markLine = referenceLines;
  }

  /** Axis-trigger readout: category, each series' value, and the size measure. */
  const pointTooltip = (params: unknown): string => {
    const list = Array.isArray(params) ? params : [params];
    const first = list[0] as { name?: string };
    const lines = list
      .map((raw) => {
        const item = raw as {
          seriesName?: string;
          marker?: string;
          data?: PointData | null;
        };
        const point = item.data;
        if (!point) return '';
        const shown = horizontal ? point.value[0] : point.value[1];
        const sizeLine = point.sizeName
          ? `<br/><span style="opacity:0.8">${point.sizeName}: ${
              point.sizeValue === null ? '—' : formatFull(point.sizeValue)
            }</span>`
          : '';
        return `${item.marker ?? ''}${item.seriesName ?? ''}: <b>${formatFull(shown)}</b>${sizeLine}`;
      })
      .filter(Boolean);
    return [
      `<div style="font-weight:600;margin-bottom:3px">${first?.name ?? ''}</div>`,
      ...lines,
    ].join('<br/>');
  };

  return {
    option: {
      ...baseOption(),
      ...(compact
        ? {
            grid: {
              left: horizontal ? 64 : 44,
              right: 14,
              top: 12,
              bottom: horizontal ? 42 : 58,
              containLabel: true,
            },
          }
        : {}),
      tooltip: {
        ...(baseOption().tooltip as object),
        trigger: 'axis',
        axisPointer: { type: 'line' },
        formatter: pointTooltip,
      },
      xAxis: horizontal ? valueAxis : categoryAxis,
      yAxis: horizontal ? { ...categoryAxis, ...categoryAxisOrientation } : valueAxis,
      series,
      legend:
        colorIndex >= 0 || valueMeasureIndices.length > 1
          ? {
              bottom: 6,
              type: 'scroll',
              itemWidth: 12,
              itemHeight: 12,
              itemGap: 14,
              textStyle: { fontSize: 11, color: '#5b6472' },
            }
          : { show: false },
    },
  };
}

/**
 * ECharts interpolation flags for the sheet's line style.
 *
 * `straight` (the default, and what an absent key means) draws point-to-point
 * segments; `curved` is ECharts smoothing; `step` holds each value to the next
 * point. Only line/area builders use this.
 */
function lineShape(sheet: Sheet): { smooth: boolean; step: false | 'middle' } {
  const style = sheet.lineStyle ?? 'straight';
  return {
    smooth: style === 'curved',
    step: style === 'step' ? 'middle' : false,
  };
}

/** Line and area charts, split into one series per colour value. */
function buildLineLike(
  result: QueryResponse,
  plan: ColumnPlan,
  stacked: boolean,
  sheet: Sheet,
  columns: EncodingColumns,
): ChartBuildResult {
  const measureIndex = plan.measureIndices[0];
  const dimensionIndex = plan.dimensionIndices[0];
  const measureName = plan.measureNames[0] ?? 'Value';

  if (dimensionIndex === undefined) {
    return buildBarLike(result, plan, 'column', sheet, columns);
  }

  const isDate = plan.isTemporal[plan.dimensionIndices.indexOf(dimensionIndex)];

  // Group rows by the second dimension so each value becomes its own series.
  // A dimension on Color becomes one line per value; otherwise a second axis
  // dimension splits the series.
  const colorEncoding = columns.shelf('color')[0];
  /*
   * In small multiples the pane dimension is a grouping field, not a series: a
   * line per product inside a pane already titled with that product would draw
   * single-point lines. Only a colour dimension (or a further non-pane dimension)
   * may split the series.
   */
  const seriesDimensionIndex =
    colorEncoding && colorEncoding.kind === 'dimension' && columns.indexOf(colorEncoding) >= 0
      ? columns.indexOf(colorEncoding)
      : sheet.paneBy
        ? plan.dimensionIndices.find(
            (index) =>
              index !== dimensionIndex && result.columns[index] !== sheet.paneBy,
          )
        : plan.dimensionIndices[1];

  /*
   * Every PLACED dimension that is neither the x axis nor the series becomes a
   * nesting level in the x label.
   *
   * A third dimension used to group the query and then vanish: the line was drawn
   * but nothing on screen said which combination it belonged to. Nesting it in the
   * axis label is the reading a hierarchical axis gives, and it matches what the
   * bar-like marks already do.
   *
   * The series dimension is excluded on purpose: a line per value already says
   * which series a point belongs to (and the legend names it), so repeating it
   * under every tick would say it twice.
   */
  const placedDimensionIndices = [...(sheet?.shelves.columns ?? []), ...(sheet?.shelves.rows ?? [])]
    .filter(
      (encoding) =>
        encoding.kind === 'dimension' &&
        // The split dimension is already the pane title; do not repeat it as a
        // nested axis level (nor as a series, above).
        encoding.field !== sheet.paneBy,
    )
    .map((encoding) => columns.indexOf(encoding))
    .filter((index) => index >= 0);
  const nestedIndices = [...new Set(placedDimensionIndices)].filter(
    (index) => index !== dimensionIndex && index !== seriesDimensionIndex,
  );

  const compact = compactPane(sheet);
  const axis = nestedCategoryAxis(
    [
      result.rows.map((row) => formatCategory(row[dimensionIndex], isDate)),
      ...nestedIndices.map((index) =>
        result.rows.map((row) => formatCategory(row[index], isTemporalColumn(result, index))),
      ),
    ],
    {
      rotateAt: compact ? 3 : 8,
      rotateDegrees: compact ? 30 : 32,
      truncateAt: compact ? 14 : undefined,
      fontSize: compact ? 10 : 11,
      showAll: compact,
    },
  );
  let categories = axis.labels;
  const referenceLines = referenceLineMark(sheet, 'y');
  const compactGrid = compact
    ? {
        grid: { left: 44, right: 14, top: 12, bottom: 58, containLabel: true },
      }
    : {};
  const lineValueAxis = {
    type: 'value',
    splitLine: GRID_SPLIT_STYLE,
    splitNumber: compact ? 3 : undefined,
    axisLabel: {
      ...AXIS_LABEL_STYLE,
      ...(compact ? { fontSize: 10, hideOverlap: true } : {}),
      formatter: (v: number) => formatNumber(v),
    },
  };

  if (seriesDimensionIndex === undefined) {
    const series: Record<string, unknown>[] = [
      {
        name: measureName,
        type: 'line',
        ...lineShape(sheet),
        symbol: 'circle',
        symbolSize: 6,
        showSymbol: result.rows.length <= 60,
        data: result.rows.map((row) => toNumber(row[measureIndex])),
        areaStyle: stacked ? { opacity: 0.22 } : undefined,
        lineStyle: { width: 2.4 },
        markLine: referenceLines,
      },
    ];

    /*
     * A forecast is only drawn for a temporal axis the user actually placed with a
     * date part: the future labels are stepped by that same part, so a year axis
     * forecasts years and a month axis forecasts months. Without it there is no
     * honest label for "the next period".
     */
    const dateEncoding = [...(sheet.shelves.columns ?? []), ...(sheet.shelves.rows ?? [])].find(
      (encoding) =>
        encoding.kind === 'dimension' &&
        isForecastDatePart(encoding.datePart) &&
        columns.indexOf(encoding) === dimensionIndex,
    );
    if (sheet.forecast && dateEncoding && isForecastDatePart(dateEncoding.datePart)) {
      const forecast = forecastExtension(
        result,
        measureName,
        measureIndex,
        dimensionIndex,
        dateEncoding.datePart,
        categories,
        sheet.forecast.periods,
      );
      if (forecast) {
        categories = forecast.categories;
        series.push(...forecast.series);
      }
    }

    return {
      option: {
        ...baseOption(),
        tooltip: { ...(baseOption().tooltip as object), trigger: 'axis', formatter: tooltipFormatter(plan.measureNames) },
        xAxis: {
          type: 'category',
          data: categories,
          boundaryGap: false,
          axisLabel: { ...AXIS_LABEL_STYLE, hideOverlap: true, ...axis.axisLabel },
          axisLine: AXIS_LINE_STYLE,
          axisTick: { show: false },
        },
        yAxis: {
          type: 'value',
          splitLine: GRID_SPLIT_STYLE,
          axisLabel: { ...AXIS_LABEL_STYLE, formatter: (v: number) => formatNumber(v) },
        },
        series,
        legend: { show: false },
      },
    };
  }

  // Build a category -> value map per series.
  const seriesNames: string[] = [];
  const bySeries = new Map<string, Map<string, number | null>>();

  for (const [rowIndex, row] of result.rows.entries()) {
    const seriesKey = formatCategory(row[seriesDimensionIndex], plan.isTemporal[seriesDimensionIndex]);
    // The nested axis label is the row's category key, so a series with no point
    // for a category is a genuine gap in the line rather than a lost row.
    const category = categories[rowIndex];
    if (!bySeries.has(seriesKey)) {
      bySeries.set(seriesKey, new Map());
      seriesNames.push(seriesKey);
    }
    bySeries.get(seriesKey)!.set(category, toNumber(row[measureIndex]));
  }

  const series = seriesNames.map((name) => ({
    name,
    type: 'line',
    ...lineShape(sheet),
    symbol: 'circle',
    symbolSize: 6,
    showSymbol: categories.length <= 40,
    data: categories.map((category) => bySeries.get(name)?.get(category) ?? null),
    areaStyle: stacked ? { opacity: 0.2 } : undefined,
    lineStyle: { width: 2.2 },
    emphasis: { focus: 'series' },
  }));
  if (referenceLines && series.length > 0) {
    (series[0] as Record<string, unknown>).markLine = referenceLines;
  }

  return {
    option: {
      ...baseOption(),
      ...compactGrid,
      tooltip: { ...(baseOption().tooltip as object), trigger: 'axis', formatter: tooltipFormatter(plan.measureNames) },
      xAxis: {
        type: 'category',
        data: categories,
        boundaryGap: false,
        axisLabel: { ...AXIS_LABEL_STYLE, hideOverlap: true, ...axis.axisLabel },
        axisLine: AXIS_LINE_STYLE,
        axisTick: { show: false },
      },
      yAxis: lineValueAxis,
      series,
    },
  };
}

/** Pie chart of the first dimension split by the first measure. */
function buildPie(
  result: QueryResponse,
  plan: ColumnPlan,
  sheet: Sheet,
  columns: EncodingColumns,
): ChartBuildResult {
  const measureIndex = plan.measureIndices[0];
  const dimensionIndex = plan.dimensionIndices[0];

  if (dimensionIndex === undefined) {
    return { option: baseOption(), notice: 'A pie chart needs a dimension on Columns or Rows.' };
  }

  const isDate = plan.isTemporal[plan.dimensionIndices.indexOf(dimensionIndex)];

  /*
   * A slice with an absent value is not a slice. Plotting it as zero would add a
   * 0% category named after a group that has no data, which reads as "this group
   * measured zero" — the exact confusion null exists to avoid.
   */
  const slices = result.rows
    .map((row) => ({
      name: formatCategory(row[dimensionIndex], isDate),
      value: toNumber(row[measureIndex]),
    }))
    .filter((slice): slice is { name: string; value: number } => slice.value !== null);

  if (slices.length === 0) {
    return {
      option: baseOption(),
      notice:
        'The measure is absent for every slice: the engine reports empty cells as ' +
        'null, and absent categories cannot be drawn as zero.',
    };
  }

  // Colour is implied by the slices themselves; note it so the caller knows the
  // channel was consumed rather than silently ignored.
  void sheet;
  void columns;

  return {
    option: {
      ...baseOption(),
      tooltip: {
        ...(baseOption().tooltip as object),
        formatter: (params: unknown) => {
          const item = params as { name: string; value: number; percent?: number; marker?: string };
          return `${item.marker ?? ''}${item.name}<br/><b>${formatFull(item.value)}</b> (${(item.percent ?? 0).toFixed(1)}%)`;
        },
      },
      legend: { bottom: 6, type: 'scroll', textStyle: { fontSize: 11, color: '#5b6472' } },
      series: [
        {
          type: 'pie',
          radius: ['38%', '68%'],
          center: ['50%', '48%'],
          avoidLabelOverlap: true,
          itemStyle: { borderColor: '#fff', borderWidth: 2 },
          label: { formatter: '{b}\n{d}%', fontSize: 11, color: '#3c4552' },
          emphasis: { label: { fontSize: 13, fontWeight: 'bold' } },
          data: slices,
        },
      ],
    },
  };
}

/** Scatter plot: first two measures against each other. */
/**
 * Scatter plot.
 *
 * Reads the shelves directly rather than guessing from column order, so the
 * Color, Size, and Label channels actually do something:
 *   Columns -> x measure, Rows -> y measure
 *   Color   -> one series per distinct value (dimension) or a colour scale (measure)
 *   Size    -> symbol area, scaled by a measure
 *   Label   -> value printed next to each point
 */
function buildScatter(
  result: QueryResponse,
  plan: ColumnPlan,
  sheet: Sheet,
  columns: EncodingColumns,
): ChartBuildResult {
  const columnShelf = sheet.shelves.columns;
  const rowShelf = sheet.shelves.rows;

  // A scatter's axes are MEASURES, so prefer a measure on each shelf. There is NO
  // fallback to a field of another kind: falling back to a dimension put the
  // category on an axis, where `Number('East')` is not a coordinate — every point
  // collapsed onto a single line at zero, silently.
  const pickMeasure = (shelf: Encoding[]): Encoding | undefined =>
    shelf.find((e) => e.kind === 'measure');

  const xEncoding = pickMeasure(columnShelf);
  const yEncoding = pickMeasure(rowShelf);

  const xIndex = xEncoding ? columns.indexOf(xEncoding) : plan.measureIndices[0];
  const yIndex = yEncoding ? columns.indexOf(yEncoding) : plan.measureIndices[1] ?? xIndex;

  if (xIndex === undefined || xIndex === -1) {
    return { option: baseOption(), notice: 'A scatter plot needs a measure on Columns or Rows.' };
  }
  const resolvedY = yIndex === undefined || yIndex === -1 ? xIndex : yIndex;

  if (plan.measureIndices.length < 2 && resolvedY === xIndex) {
    return {
      option: baseOption(),
      notice: 'A scatter plot needs two measures: one for each axis.',
    };
  }

  const xName = columns.labelOf(xIndex) || 'X';
  const yName = columns.labelOf(resolvedY) || 'Y';

  const colorEncoding = columns.shelf('color')[0];
  const sizeEncoding = columns.shelf('size')[0];
  const labelEncoding = columns.shelf('label')[0];

  const colorIndex = colorEncoding ? columns.indexOf(colorEncoding) : -1;
  const sizeIndex = sizeEncoding ? columns.indexOf(sizeEncoding) : -1;
  const labelIndex = labelEncoding ? columns.indexOf(labelEncoding) : -1;

  /*
   * A point needs BOTH coordinates. A group with an absent measure cannot be
   * placed at the origin, and it must not be fed to the trend line either —
   * `(0, 0)` is a measurement, absence is not. Such rows are simply not plotted.
   */
  const plottableRows = result.rows.filter(
    (row) => toNumber(row[xIndex]) !== null && toNumber(row[resolvedY]) !== null,
  );
  if (plottableRows.length === 0) {
    return {
      option: baseOption(),
      notice:
        'No point has both measures: the engine reports empty cells as null, and ' +
        'absent coordinates are not plotted as zero.',
    };
  }

  // --- size scaling -------------------------------------------------------
  const sizeValues =
    sizeIndex >= 0
      ? plottableRows
          .map((row) => toNumber(row[sizeIndex]))
          .filter((value): value is number => value !== null)
          .map((value) => Math.abs(value))
      : [];
  const maxSize = sizeValues.length ? Math.max(...sizeValues) : 1;

  const symbolFor = (row: CellValue[]): number => {
    if (sizeIndex < 0) return 14;
    const sizeValue = toNumber(row[sizeIndex]);
    // A missing size does not hide the point: the point exists, its size is
    // simply unknown, so it gets the default.
    if (sizeValue === null) return 14;
    const raw = Math.abs(sizeValue);
    // Area-scaled so the visual weight matches the value; a floor keeps tiny
    // values visible.
    return 8 + 40 * Math.sqrt(maxSize > 0 ? raw / maxSize : 0);
  };

  const labelFor = (row: CellValue[]): string => {
    if (labelIndex < 0) return '';
    const meta = result.columnMeta[labelIndex];
    const value = row[labelIndex];
    return meta?.kind === 'measure' ? formatFull(toNumber(value)) : toText(value);
  };
  const nameFor = (row: CellValue[], isDate: boolean): string => {
    if (colorIndex < 0) return '';
    return formatCategory(row[colorIndex], isDate);
  };

  const isDate =
    colorIndex >= 0 &&
    (result.columnMeta[colorIndex]?.dataType === 'date' ||
      result.columnMeta[colorIndex]?.logicalType === 'date' ||
      result.columnMeta[colorIndex]?.logicalType === 'datetime');

  /** Adds x/y/size/label to a point's tooltip and label text. */
  const describe = (row: CellValue[]): string => {
    const parts = [
      `${xName}: <b>${formatFull(toNumber(row[xIndex]))}</b>`,
      `${yName}: <b>${formatFull(toNumber(row[resolvedY]))}</b>`,
    ];
    if (sizeIndex >= 0) {
      parts.push(`${columns.labelOf(sizeIndex)}: <b>${formatFull(toNumber(row[sizeIndex]))}</b>`);
    }
    if (labelIndex >= 0) {
      // A measure on Label keeps its aggregation name; a dimension shows the
      // category itself.
      const meta = result.columnMeta[labelIndex];
      const shown = meta?.kind === 'measure' ? formatFull(toNumber(row[labelIndex])) : toText(row[labelIndex]);
      parts.push(`${columns.labelOf(labelIndex)}: <b>${shown}</b>`);
    }
    return parts.join('<br/>');
  };

  // --- group into series by the colour field ------------------------------
  const useSeriesColor = colorIndex >= 0 && colorEncoding?.kind === 'dimension';
  const groups = new Map<string, CellValue[][]>();

  if (useSeriesColor) {
    for (const row of plottableRows) {
      const key = nameFor(row, isDate) || '(none)';
      const bucket = groups.get(key);
      if (bucket) bucket.push(row);
      else groups.set(key, [row]);
    }
  } else {
    groups.set('', plottableRows);
  }

  const series = [...groups.entries()].map(([name, rows]) => ({
    name: name || xName,
    type: 'scatter',
    symbolSize: (data: unknown) => {
      const point = data as { symbolSize?: number };
      return point.symbolSize ?? 14;
    },
    data: rows.map((row) => ({
      // Non-null by construction: `plottableRows` filtered both coordinates.
      value: [toNumber(row[xIndex]), toNumber(row[resolvedY])],
      symbolSize: symbolFor(row),
      // ECharts prints `name` on the mark when label.show is on.
      name: labelFor(row),
      row,
    })),
    itemStyle: { opacity: 0.75, borderColor: 'rgba(255,255,255,0.75)', borderWidth: 1 },
    emphasis: { itemStyle: { opacity: 1 } },
    label: {
      show: labelIndex >= 0,
      position: 'top' as const,
      fontSize: 10,
      color: '#3c4552',
      formatter: (p: { data?: { name?: string } }) => p.data?.name ?? '',
    },
  }));

  // --- trend line ----------------------------------------------------------
  //
  // The reason to draw a scatter is usually to judge the relationship between
  // two measures, so a least-squares fit over all points is drawn as a dashed
  // line. R² is reported in the legend so the strength of the fit is visible
  // rather than implied.
  // The fit uses only plotted points, so an absent value cannot drag the trend
  // line toward the origin.
  const allPoints: [number, number][] = plottableRows.map((row) => [
    toNumber(row[xIndex]) as number,
    toNumber(row[resolvedY]) as number,
  ]);
  const fit = leastSquares(allPoints);

  const trendSeries = fit
    ? [
        {
          name: `Trend (R² = ${fit.rSquared.toFixed(2)})`,
          type: 'line',
          data: fit.endpoints,
          showSymbol: false,
          silent: true,
          z: 3,
          lineStyle: { width: 2, type: 'dashed' as const, color: '#2b3440', opacity: 0.75 },
          tooltip: { show: false },
        },
      ]
    : [];

  return {
    option: {
      ...baseOption(),
      tooltip: {
        ...(baseOption().tooltip as object),
        formatter: (params: unknown) => {
          const item = params as {
            seriesName?: string;
            data?: { row?: CellValue[] };
            value: [number, number];
          };
          const row = item.data?.row;
          const header = item.seriesName && useSeriesColor
            ? `<div style="font-weight:600;margin-bottom:3px">${item.seriesName}</div>`
            : '';
          if (!row) {
            return `${header}${xName}: <b>${formatFull(item.value[0])}</b><br/>${yName}: <b>${formatFull(item.value[1])}</b>`;
          }
          return header + describe(row);
        },
      },
      xAxis: {
        type: 'value',
        name: xName,
        nameLocation: 'middle',
        nameGap: 30,
        nameTextStyle: { fontSize: 11, color: '#5b6472' },
        splitLine: GRID_SPLIT_STYLE,
        axisLabel: { ...AXIS_LABEL_STYLE, formatter: (v: number) => formatNumber(v) },
      },
      yAxis: {
        type: 'value',
        name: yName,
        nameLocation: 'middle',
        nameGap: 52,
        nameTextStyle: { fontSize: 11, color: '#5b6472' },
        splitLine: GRID_SPLIT_STYLE,
        axisLabel: { ...AXIS_LABEL_STYLE, formatter: (v: number) => formatNumber(v) },
      },
      legend: useSeriesColor
        ? { bottom: 6, type: 'scroll', itemWidth: 12, itemHeight: 12, textStyle: { fontSize: 11, color: '#5b6472' } }
        : { show: Boolean(fit) },
      series: [...series, ...trendSeries],
    },
  };
}

/**
 * Least-squares linear fit through a set of points.
 *
 * Returns the two endpoints of the fitted line so ECharts can draw a straight
 * segment across the visible x range, plus the coefficient of determination.
 * Returns null when a fit is not meaningful.
 */
function leastSquares(
  points: [number, number][],
): { endpoints: [number, number][]; slope: number; rSquared: number } | null {
  const n = points.length;
  // Two points define a line exactly and one is degenerate; neither is a trend.
  if (n < 3) return null;

  let sumX = 0;
  let sumY = 0;
  for (const [x, y] of points) {
    sumX += x;
    sumY += y;
  }
  const meanX = sumX / n;
  const meanY = sumY / n;

  let sxx = 0;
  let sxy = 0;
  let syy = 0;
  for (const [x, y] of points) {
    const dx = x - meanX;
    const dy = y - meanY;
    sxx += dx * dx;
    sxy += dx * dy;
    syy += dy * dy;
  }

  // A vertical cloud has no defined slope.
  if (sxx === 0) return null;

  const slope = sxy / sxx;
  const intercept = meanY - slope * meanX;

  // R² = explained variance / total variance. syy === 0 means every y is equal,
  // in which case the fit is exact.
  const rSquared = syy === 0 ? 1 : (sxy * sxy) / (sxx * syy);

  const xs = points.map((p) => p[0]);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);

  return {
    endpoints: [
      [minX, slope * minX + intercept],
      [maxX, slope * maxX + intercept],
    ],
    slope,
    rSquared,
  };
}

/** Heat map: a measure rendered as colour across two dimensions. */
function buildHeatmap(
  result: QueryResponse,
  plan: ColumnPlan,
  sheet?: Sheet,
  columns?: EncodingColumns,
): ChartBuildResult {
  const measureIndex = plan.measureIndices[0];

  if (measureIndex === undefined) {
    return { option: baseOption(), notice: 'A heat map needs a measure on Columns or Rows.' };
  }
  if (plan.dimensionIndices.length < 2) {
    return {
      option: baseOption(),
      notice:
        'A heat map needs two dimensions: one on Columns and one on Rows, plus a measure. ' +
        'The measure supplies the colour.',
    };
  }

  // Orientation comes from the shelves, not column order: whatever is on
  // Columns runs across the top, whatever is on Rows runs down the side. EVERY
  // dimension on a shelf nests, so a third dimension is shown rather than dropped.
  const columnShelf = sheet?.shelves.columns ?? [];
  const rowShelf = sheet?.shelves.rows ?? [];

  const shelfDimensionIndices = (shelf: Encoding[]): number[] =>
    [
      ...new Set(
        shelf
          .filter((encoding) => encoding.kind === 'dimension')
          .map((encoding) => (columns ? columns.indexOf(encoding) : -1)),
      ),
    ].filter((index) => index >= 0);

  let colDims = shelfDimensionIndices(columnShelf);
  let rowDims = shelfDimensionIndices(rowShelf);

  if (colDims.length === 0 && rowDims.length === 0) {
    // A saved sheet can carry no shelves (an old workbook, or a harness calling
    // the builder directly): first dimension across, the rest down.
    colDims = [plan.dimensionIndices[0]];
    rowDims = plan.dimensionIndices.slice(1);
  } else if (colDims.length === 0) {
    colDims = [plan.dimensionIndices.find((index) => !rowDims.includes(index)) ?? plan.dimensionIndices[0]];
  } else if (rowDims.length === 0) {
    const spare = plan.dimensionIndices.find((index) => !colDims.includes(index));
    rowDims = spare !== undefined ? [spare] : colDims.length > 1 ? [colDims.pop() as number] : [];
  }

  const colDim = colDims[0];
  const rowDim = rowDims[0];
  if (colDim === undefined || rowDim === undefined) {
    return {
      option: baseOption(),
      notice:
        'A heat map needs a dimension across and a dimension down. Put one on ' +
        'Columns and one on Rows.',
    };
  }

  const dimensionName = (index: number): string => result.columnMeta[index]?.name ?? '';
  const xName = colDims.map(dimensionName).join(' / ');
  const yName = rowDims.map(dimensionName).join(' / ');

  const colParts = colDims.map((index) =>
    result.rows.map((row) => formatCategory(row[index], isTemporalColumn(result, index))),
  );
  const rowParts = rowDims.map((index) =>
    result.rows.map((row) => formatCategory(row[index], isTemporalColumn(result, index))),
  );

  const colAxis = nestedCategoryAxis(colParts, { rotateAt: 6, rotateDegrees: 30 });
  // The row labels are horizontal; rotating them would be unreadable.
  const rowAxis = nestedCategoryAxis(rowParts, { rotateAt: Number.POSITIVE_INFINITY });

  // Composite keys, first-seen order. The nested label is the key so the grid maps
  // data cells to the same labels the axes show.
  const colKeyToIndex = new Map<string, number>();
  const rowKeyToIndex = new Map<string, number>();
  const colKeyRow: number[] = [];
  const rowKeyRow: number[] = [];

  /*
   * A cell with an absent measure is drawn EMPTY, not as the colour scale's
   * minimum. Mapping null to 0 would paint it as a real low value, and the colour
   * scale would then be computed including a value the group does not have.
   */
  const data: [number, number, number | null][] = result.rows.map((row, rowIndex) => {
    const colKey = colAxis.labels[rowIndex];
    const rowKey = rowAxis.labels[rowIndex];
    if (!colKeyToIndex.has(colKey)) {
      colKeyToIndex.set(colKey, colKeyToIndex.size);
      colKeyRow.push(rowIndex);
    }
    if (!rowKeyToIndex.has(rowKey)) {
      rowKeyToIndex.set(rowKey, rowKeyToIndex.size);
      rowKeyRow.push(rowIndex);
    }
    return [colKeyToIndex.get(colKey)!, rowKeyToIndex.get(rowKey)!, toNumber(row[measureIndex])];
  });

  const colNames = [...colKeyToIndex.keys()];
  const rowNames = [...rowKeyToIndex.keys()];

  const presentValues = data
    .map((cell) => cell[2])
    .filter((value): value is number => value !== null);
  if (presentValues.length === 0) {
    return {
      option: baseOption(),
      notice:
        'The measure is absent in every cell: the engine reports empty cells as null, ' +
        'and an absent value is not the bottom of the colour scale.',
    };
  }

  const values = presentValues;
  const cellCount = rowNames.length * colNames.length;
  const measureField = columns ? columns.labelOf(measureIndex) : measureLabelOf(result, measureIndex) || 'Value';

  /** A nested axis label flattened for a tooltip line. */
  const flat = (label: string): string => label.replace(/\n/g, ' / ');

  return {
    option: {
      ...baseOption(),
      // Room for the colour scale on the right and its label beneath.
      grid: { left: 110, right: 32, top: 30, bottom: 96, containLabel: true },
      tooltip: {
        ...(baseOption().tooltip as object),
        formatter: (params: unknown) => {
          const item = params as { value: [number, number, number | null] };
          const [c, r, v] = item.value;
          // Name every level of both groups, and the measure. An absent cell says
          // so rather than reading as zero.
          const colLine = colDims.map(
            (index, level) => `${dimensionName(index)}: ${colParts[level][colKeyRow[c]]}`,
          );
          const rowLine = rowDims.map(
            (index, level) => `${dimensionName(index)}: ${rowParts[level][rowKeyRow[r]]}`,
          );
          return [
            `<div style="font-weight:600;margin-bottom:3px">${flat(colNames[c])} / ${flat(rowNames[r])}</div>`,
            ...colLine,
            ...rowLine,
            `${measureField}: <b>${formatFull(v)}</b>`,
          ].join('<br/>');
        },
      },
      xAxis: {
        type: 'category',
        data: colNames,
        name: xName,
        nameLocation: 'middle',
        nameGap: colNames.length > 8 ? 62 : 46,
        nameTextStyle: { fontSize: 11, color: '#5b6472' },
        splitArea: { show: true },
        axisLabel: { ...AXIS_LABEL_STYLE, hideOverlap: true, ...colAxis.axisLabel },
        axisLine: AXIS_LINE_STYLE,
      },
      yAxis: {
        type: 'category',
        data: rowNames,
        name: yName,
        nameLocation: 'middle',
        nameGap: 78,
        nameTextStyle: { fontSize: 11, color: '#5b6472' },
        splitArea: { show: true },
        axisLabel: { ...AXIS_LABEL_STYLE, hideOverlap: true, ...rowAxis.axisLabel },
        axisLine: AXIS_LINE_STYLE,
      },
      visualMap: {
        min: Math.min(...values, 0),
        max: Math.max(...values, 1),
        calculable: true,
        orient: 'vertical',
        // Left of the grid rather than overlapping it, with the measure named so
        // the reader knows what the colour encodes.
        left: 8,
        top: 'middle',
        itemWidth: 12,
        itemHeight: 90,
        inRange: { color: heatPalette(sheet) },
        text: [measureField, ''],
        textStyle: { fontSize: 10, color: '#5b6472' },
        formatter: (value: number) => formatNumber(value),
      },
      legend: { show: false },
      series: [
        {
          type: 'heatmap',
          data,
          // Values in cells are only legible while the grid stays modest; an absent
          // value prints nothing at all.
          label: {
            show: cellCount <= 80,
            fontSize: 10,
            formatter: (p: { value: [number, number, number | null] }) => formatNumber(p.value[2]),
          },
          emphasis: {
            itemStyle: { shadowBlur: 8, shadowColor: 'rgba(0,0,0,0.28)', borderColor: '#2b3440', borderWidth: 1 },
          },
        },
      ],
    },
  };
}

/**
 * Treemap whose hierarchy is EVERY placed dimension, in shelf order.
 *
 * The tile label must identify the GROUP the value belongs to. Labelling every tile
 * with the first dimension produces a wall of repeated names (a dozen tiles all
 * reading "West"), and a sub-category total looks like a region total. Each level is
 * therefore a hierarchy level, and the leaf label carries the full path.
 *
 * The hierarchy used to stop at two levels — the axis dimension plus Colour — so a
 * third dimension grouped the query and vanished from the screen. Any number now
 * nests, which is also what makes the breadcrumb a complete route while drilling.
 */
function buildTreemap(
  result: QueryResponse,
  plan: ColumnPlan,
  sheet?: Sheet,
  columns?: EncodingColumns,
): ChartBuildResult {
  const measureIndex = plan.measureIndices[0];
  if (measureIndex === undefined) {
    return {
      option: baseOption(),
      notice: 'A treemap needs a measure on Columns, Rows, Size or Label.',
    };
  }

  /*
   * Every placed dimension, in shelf order (Columns, then Rows, then Colour), is a
   * level. Planned dimensions that are not on a shelf are left out for the same
   * reason the bar nesting leaves them out: a join adds its conformed key to the
   * grouping, and printing that key as a level would show a hierarchy nobody placed.
   *
   * With no shelves available (a builder call from a test, or a very old workbook)
   * the plan's dimension order is the only information there is.
   */
  const placedIndices = [
    ...new Set(
      [
        ...(sheet?.shelves.columns ?? []),
        ...(sheet?.shelves.rows ?? []),
        ...(sheet?.shelves.color ?? []),
      ]
        .filter((encoding) => encoding.kind === 'dimension')
        .map((encoding) => (columns ? columns.indexOf(encoding) : -1))
        .filter((index) => index >= 0),
    ),
  ];
  const levelIndices = placedIndices.length > 0 ? placedIndices : [...new Set(plan.dimensionIndices)];

  if (levelIndices.length === 0) {
    return { option: baseOption(), notice: 'A treemap needs a dimension and a measure.' };
  }

  const measureName = result.columnMeta[measureIndex]?.name ?? 'Value';
  const levelNames = levelIndices.map(
    (index) => result.columnMeta[index]?.name ?? `Level ${index + 1}`,
  );

  // --- build the hierarchy -------------------------------------------------
  interface Tile {
    name: string;
    value: number;
    path: string[];
    children?: Tile[];
  }

  const roots: Tile[] = [];
  /** Keyed by the full value path, so equal names under different parents stay apart. */
  const byPath = new Map<string, Tile>();
  let leafCount = 0;

  for (const row of result.rows) {
    /*
     * An absent value has no area, and a tile with area 0 would be a lie about the
     * smallest tiles. The group simply does not appear, which is what "no data"
     * should look like in a size encoding.
     */
    const measureValue = toNumber(row[measureIndex]);
    if (measureValue === null) continue;
    const value = Math.abs(measureValue);
    leafCount += 1;

    const names = levelIndices.map(
      (index) => formatCategory(row[index], isTemporalColumn(result, index)) || '(none)',
    );

    let parent: Tile | null = null;
    for (let level = 0; level < names.length; level++) {
      const key = names.slice(0, level + 1).join('\u0000');
      let tile = byPath.get(key);
      if (!tile) {
        tile = {
          /*
           * A leaf is labelled with its whole path: ECharts' parent-title mechanism
           * did not render reliably at these sizes, and a tile labelled only
           * "Furniture" cannot be told from an identical sibling in another region.
           * Intermediate nodes are labelled by upperLabel instead.
           */
          name: level === names.length - 1 ? names.join(' / ') : names[level],
          value: 0,
          path: names.slice(0, level + 1),
        };
        if (level < names.length - 1) tile.children = [];
        byPath.set(key, tile);
        if (parent) parent.children?.push(tile);
        else roots.push(tile);
      }
      tile.value += value;
      parent = tile;
    }
  }

  if (roots.length === 0) {
    return {
      option: baseOption(),
      notice:
        'The measure is absent for every tile: the engine reports empty cells as null, ' +
        'and an absent value has no area to draw.',
    };
  }

  // A Detail field raises the grouping to the row grain, which turns the map into
  // thousands of unreadable slivers. Say so rather than rendering noise.
  if (leafCount > 400) {
    return {
      option: baseOption(),
      notice:
        `${leafCount.toLocaleString()} tiles is too many to read. The Detail shelf is ` +
        `raising the level of detail to individual rows — remove it, or filter first.`,
    };
  }

  const depth = levelIndices.length;
  const nested = depth > 1;

  /**
   * ECharts wants one config per node depth: `levels[0]` is the root, the last is
   * the leaves, and everything between is an intermediate group header.
   *
   * The headers are what make a hierarchy readable; `upperLabel` is the mechanism
   * ECharts renders for a parent whose children fill its rectangle, and the
   * per-level `label.show` settings are what actually suppress the children's
   * labels. Setting `upperLabel` alone leaves the children labelled instead.
   */
  const leafLevel = {
    itemStyle: {
      borderWidth: depth === 1 ? 2 : 1,
      gapWidth: depth === 1 ? 3 : 1,
      borderColor: '#fff',
    },
    label: { show: true, overflow: 'truncate' as const, width: 90 },
    upperLabel: { show: false },
  };
  const groupLevel = {
    itemStyle: { borderWidth: 0, gapWidth: 4 },
    upperLabel: {
      show: true,
      height: 20,
      fontSize: 11,
      color: '#fff',
      fontWeight: 'bold' as const,
    },
  };
  const levels = [{}, ...Array.from({ length: depth - 1 }, () => groupLevel), leafLevel];

  const data = roots;

  return {
    option: {
      ...baseOption(),
      grid: undefined,
      legend: { show: false },
      tooltip: {
        ...(baseOption().tooltip as object),
        formatter: (params: unknown) => {
          const item = params as { name?: string; value?: number; data?: { path?: string[] } };
          const path = item.data?.path ?? (item.name ? [item.name] : []);
          const heading = path.join(' / ');
          const lines = [`<div style="font-weight:600;margin-bottom:3px">${heading}</div>`];
          path.forEach((value, level) => {
            const dimension = levelNames[level];
            if (dimension) lines.push(`${dimension}: ${value}`);
          });
          lines.push(`${measureName}: <b>${formatFull(item.value ?? null)}</b>`);
          return lines.join('<br/>');
        },
      },
      series: [
        {
          type: 'treemap',
          roam: false,
          nodeClick: false,
          // The breadcrumb is the reliable route indicator while drilling.
          breadcrumb: { show: nested, height: 20, bottom: 0, itemStyle: { fontSize: 10 } },
          width: '94%',
          height: nested ? '82%' : '88%',
          left: '3%',
          top: '4%',
          itemStyle: { borderColor: '#fff', borderWidth: 2, gapWidth: 2 },
          label: {
            show: true,
            fontSize: 11,
            color: '#fff',
            formatter: (p: { name?: string }) => p.name ?? '',
          },
          levels,
          data,
        },
      ],
    },
  };
}

/** Waterfall: contribution of each member to a running total. */
function buildWaterfall(result: QueryResponse, plan: ColumnPlan): ChartBuildResult {
  const measureIndex = plan.measureIndices[0];
  const dimensionIndex = plan.dimensionIndices[0];

  if (dimensionIndex === undefined) {
    return { option: baseOption(), notice: 'A waterfall needs a dimension and a measure.' };
  }

  const isDate = plan.isTemporal[0];
  const categories = result.rows.map((row) => formatCategory(row[dimensionIndex], isDate));
  const values = result.rows.map((row) => toNumber(row[measureIndex]));

  if (values.every((value) => value === null)) {
    return {
      option: baseOption(),
      notice:
        'The measure is absent for every step: the engine reports empty cells as null, ' +
        'and an absent contribution is not a zero step.',
    };
  }

  // ECharts renders a waterfall as a transparent "placeholder" series plus the
  // visible floating bars. A step with an absent value has no bar and does not
  // move the running total; null is passed through so ECharts draws a gap.
  const placeholders: (number | null)[] = [];
  const bars: (number | null)[] = [];
  const runningAfter: number[] = [];
  let running = 0;

  values.forEach((value) => {
    if (value === null) {
      placeholders.push(null);
      bars.push(null);
      runningAfter.push(running);
      return;
    }
    const base = value >= 0 ? running : running + value;
    placeholders.push(base);
    bars.push(Math.abs(value));
    running += value;
    runningAfter.push(running);
  });

  categories.push('Total');
  placeholders.push(0);
  bars.push(Math.abs(running));

  return {
    option: {
      ...baseOption(),
      tooltip: {
        ...(baseOption().tooltip as object),
        trigger: 'axis',
        axisPointer: { type: 'shadow' },
        formatter: (params: unknown) => {
          const list = params as { dataIndex: number }[];
          const index = list[0]?.dataIndex ?? 0;
          const label = categories[index];
          if (label === 'Total') return `<div style="font-weight:600">Total</div><b>${formatFull(running)}</b>`;
          const value = values[index];
          if (value === null || value === undefined) {
            return `<div style="font-weight:600">${label}</div><b>${formatFull(null)}</b><br/>Running: ${formatFull(runningAfter[index])}`;
          }
          return `<div style="font-weight:600">${label}</div><b>${formatFull(value)}</b><br/>Running: ${formatFull(runningAfter[index])}`;
        },
      },
      xAxis: {
        type: 'category',
        data: categories,
        axisLabel: { ...AXIS_LABEL_STYLE, rotate: categories.length > 8 ? 30 : 0, hideOverlap: true },
        axisLine: AXIS_LINE_STYLE,
        axisTick: { show: false },
      },
      yAxis: {
        type: 'value',
        splitLine: GRID_SPLIT_STYLE,
        axisLabel: { ...AXIS_LABEL_STYLE, formatter: (v: number) => formatNumber(v) },
      },
      legend: { show: false },
      series: [
        {
          name: 'placeholder',
          type: 'bar',
          stack: 'waterfall',
          silent: true,
          itemStyle: { color: 'transparent' },
          emphasis: { itemStyle: { color: 'transparent' } },
          data: placeholders,
        },
        {
          name: plan.measureNames[0],
          type: 'bar',
          stack: 'waterfall',
          barMaxWidth: 64,
          data: bars.map((value, index) => ({
            value,
            itemStyle: {
              color:
                categories[index] === 'Total'
                  ? '#2b3440'
                  : values[index] === null || values[index] === undefined
                    ? '#c3ccd8'
                    : (values[index] as number) >= 0
                      ? TABLEAU10[4]
                      : TABLEAU10[2],
              borderRadius: 3,
            },
          })),
          label: {
            show: true,
            position: 'top',
            fontSize: 10,
            formatter: (p: { dataIndex: number }) =>
              formatNumber(categories[p.dataIndex] === 'Total' ? running : values[p.dataIndex] ?? null),
          },
        },
      ],
    },
  };
}

/** Histogram: bins the first measure into equal-width buckets. */
function buildHistogram(result: QueryResponse, plan: ColumnPlan): ChartBuildResult {
  const measureIndex = plan.measureIndices[0];
  if (measureIndex === undefined) {
    return { option: baseOption(), notice: 'A histogram needs a measure.' };
  }

  const values = result.rows.map((row) => toNumber(row[measureIndex])).filter((v): v is number => v !== null);
  if (values.length === 0) {
    return { option: baseOption(), notice: 'No numeric values to bin.' };
  }

  const min = Math.min(...values);
  const max = Math.max(...values);

  // Freedman-Diaconis-ish: aim for a readable number of bins.
  const binCount = Math.max(5, Math.min(40, Math.ceil(Math.sqrt(values.length))));
  const width = (max - min) / binCount || 1;

  const bins = new Array(binCount).fill(0);
  for (const value of values) {
    const index = Math.min(binCount - 1, Math.floor((value - min) / width));
    bins[index] += 1;
  }

  const labels = bins.map((_, i) => {
    const from = min + i * width;
    const to = from + width;
    return `${formatNumber(from)}–${formatNumber(to)}`;
  });

  return {
    option: {
      ...baseOption(),
      tooltip: {
        ...(baseOption().tooltip as object),
        trigger: 'axis',
        axisPointer: { type: 'shadow' },
        formatter: (params: unknown) => {
          const item = (params as { name: string; value: number }[])[0];
          return `${item.name}<br/>Count: <b>${item.value}</b>`;
        },
      },
      xAxis: {
        type: 'category',
        data: labels,
        name: plan.measureNames[0],
        nameLocation: 'middle',
        nameGap: 46,
        nameTextStyle: { fontSize: 11, color: '#5b6472' },
        axisLabel: { ...AXIS_LABEL_STYLE, rotate: 40, hideOverlap: true },
        axisLine: AXIS_LINE_STYLE,
        axisTick: { show: false },
      },
      yAxis: {
        type: 'value',
        name: 'Count',
        nameTextStyle: { fontSize: 11, color: '#5b6472' },
        splitLine: GRID_SPLIT_STYLE,
        axisLabel: AXIS_LABEL_STYLE,
      },
      legend: { show: false },
      series: [
        {
          type: 'bar',
          data: bins,
          barCategoryGap: '8%',
          itemStyle: { color: TABLEAU10[0], borderRadius: [3, 3, 0, 0] },
        },
      ],
    },
  };
}

/** Crosstab rendering used by the 'text' mark. */
function buildTable(result: QueryResponse): ChartBuildResult {
  // The table mark is rendered as real DOM (see the DataGrid component) because
  // ECharts is a poor fit for scrollable, selectable grids. The notice is a
  // signal to the view layer to render the grid instead of a canvas.
  void result;
  return {
    option: baseOption(),
    notice: 'table',
  };
}
