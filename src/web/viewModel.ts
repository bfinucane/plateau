/**
 * View model and query builder.
 *
 * The UI state (which fields sit on which shelf) is turned into an engine query
 * here. Keeping that translation in one pure function means the chart, the
 * table, and the "generated query" inspector can never disagree.
 */

import type { Aggregation, ColumnInfo, Filter, QueryField, QuerySpec } from './api';
import type { WorkbookCalculation } from './calculations';
import type { WorkbookParameter } from './parameters';
import type { WorkbookSet } from './sets';
import type { TableCalcSpec } from './tableCalcs';

/** Drop targets, mirroring Tableau's shelves and the Marks card. */
export type ShelfId =
  | 'columns'
  | 'rows'
  | 'color'
  | 'size'
  | 'detail'
  | 'label'
  | 'tooltip'
  | 'filters';

export type MarkType =
  | 'automatic'
  | 'bar'
  | 'column'
  | 'line'
  | 'area'
  | 'pie'
  | 'scatter'
  | 'circle'
  | 'square'
  | 'text'
  | 'heatmap'
  | 'treemap'
  | 'waterfall'
  | 'histogram';

/** How a line/area series connects its points. */
export type LineStyle = 'straight' | 'curved' | 'step';

/** The line-style choices, in display order; straight is the default. */
export const LINE_STYLES: { id: LineStyle; label: string; hint: string }[] = [
  { id: 'straight', label: 'Straight', hint: 'Connect points with straight segments' },
  { id: 'curved', label: 'Curved', hint: 'Smooth the line through the points' },
  { id: 'step', label: 'Step', hint: 'Hold each value until the next point (step line)' },
];

/**
 * Sequential colour ramps for a heat map.
 *
 * Presentation only: the engine never sees a colour. `Sheet.palette` is the
 * chosen `id`; absent means the first entry (the historical blue ramp).
 */
export const HEAT_PALETTES: {
  id: number;
  label: string;
  hint: string;
  colors: string[];
}[] = [
  {
    id: 0,
    label: 'Blue',
    hint: 'The default single-hue blue ramp',
    colors: [
      '#f7fbff',
      '#deebf7',
      '#c6dbef',
      '#9ecae1',
      '#6baed6',
      '#4292c6',
      '#2171b5',
      '#08519c',
      '#08306b',
    ],
  },
  {
    id: 1,
    label: 'Red-Yellow-Green',
    hint: 'Red for low values, yellow in the middle, green for high values',
    colors: [
      '#a50026',
      '#d73027',
      '#f46d43',
      '#fdae61',
      '#fee08b',
      '#ffffbf',
      '#d9ef8b',
      '#a6d96a',
      '#66bd63',
      '#1a9850',
    ],
  },
  {
    id: 2,
    label: 'Viridis',
    hint: 'Perceptually even, and safe for most colour-vision deficiencies',
    colors: [
      '#440154',
      '#482878',
      '#3e4989',
      '#31688e',
      '#26828e',
      '#1f9e89',
      '#35b779',
      '#6ece58',
      '#b5de2b',
      '#fde725',
    ],
  },
  {
    id: 3,
    label: 'Warm',
    hint: 'Pale yellow through orange to deep red',
    colors: [
      '#ffffcc',
      '#ffeda0',
      '#fed976',
      '#feb24c',
      '#fd8d3c',
      '#fc4e2a',
      '#e31a1c',
      '#bd0026',
      '#800026',
    ],
  },
  {
    id: 4,
    label: 'Grayscale',
    hint: 'Light through dark grey; no colour distinction',
    colors: [
      '#f7f7f7',
      '#e0e0e0',
      '#c9c9c9',
      '#b0b0b0',
      '#969696',
      '#7a7a7a',
      '#5c5c5c',
      '#3d3d3d',
      '#1f1f1f',
    ],
  },
];

export const MARK_TYPES: { id: MarkType; label: string; hint: string }[] = [
  { id: 'automatic', label: 'Automatic', hint: 'Tableau chooses the mark from the fields you place' },
  { id: 'column', label: 'Bar', hint: 'Vertical bars comparing a measure across categories' },
  { id: 'bar', label: 'Row', hint: 'Horizontal bars, ideal for long category names' },
  { id: 'line', label: 'Line', hint: 'Trends over a continuous dimension such as a date' },
  { id: 'area', label: 'Area', hint: 'Cumulative or stacked trends' },
  { id: 'pie', label: 'Pie', hint: 'Share of total across categories' },
  { id: 'scatter', label: 'Scatter', hint: 'Two measures on the axes, optionally grouped by colour and sized by a third' },
  { id: 'heatmap', label: 'Heat Map', hint: 'A measure shown as colour across two dimensions' },
  { id: 'circle', label: 'Circle', hint: 'One point per category; put a second measure on Size to scale the point area' },
  { id: 'square', label: 'Square', hint: 'One square per category; put a second measure on Size to scale its area' },
  { id: 'text', label: 'Text', hint: 'A crosstab of values, no axes' },
  { id: 'treemap', label: 'Treemap', hint: 'Hierarchical share of a measure' },
  { id: 'waterfall', label: 'Waterfall', hint: 'Running total with contributions and the net' },
  { id: 'histogram', label: 'Histogram', hint: 'Distribution of a single measure' },
];

/** A horizontal or vertical line drawn across a chart at a constant value. */
export interface ReferenceLine {
  /** Stable id, so a line can be removed without matching on its value. */
  id: string;
  /** Where the line sits on the value axis. */
  value: number;
  /** Optional label; the formatted value is used when absent. */
  label?: string;
}

/** One field placed on a shelf, with its encoding options. */
export interface Encoding {
  /** Stable id so the same field can appear on two shelves. */
  id: string;
  /** Field name in the dataset. For a hierarchy path, the ACTIVE level's field. */
  field: string;
  kind: 'dimension' | 'measure';
  aggregation?: Aggregation;
  datePart?: 'year' | 'quarter' | 'month' | 'week' | 'day';
  /** Sort applied to this individual encoding, used by the layout. */
  sort?: 'asc' | 'desc';
  /**
   * A table calculation applied to this measure.
   *
   * Computed on the result set rather than the data source, so it needs nothing
   * from the engine and works identically for local and remote datasets.
   * Dimension encodings ignore it.
   */
  tableCalc?: TableCalcSpec;
  /**
   * A drill path through a workbook hierarchy.
   *
   * `field` is the active level; these carry the path so the pill can drill up and
   * down without a workbook lookup, and survive a save/load. The workbook
   * hierarchy remains the source of truth: loading reconciles these fields.
   */
  hierarchyId?: string;
  hierarchyName?: string;
  hierarchyFields?: string[];
  hierarchyLevel?: number;
}

/** An ordered drill path over dimensions of one data source. */
export interface WorkbookHierarchy {
  id: string;
  name: string;
  /** Dataset name (and engine URL when remote), like a calculation draft. */
  dataset: string;
  engineUrl?: string;
  /** Levels, outermost first. */
  fields: string[];
}

let hierarchyCounter = 0;

export function createHierarchy(
  name: string,
  dataset: string,
  fields: string[],
  engineUrl?: string,
): WorkbookHierarchy {
  hierarchyCounter += 1;
  return {
    id: `hierarchy-${hierarchyCounter}-${Math.random().toString(36).slice(2, 7)}`,
    name,
    dataset,
    fields,
    ...(engineUrl ? { engineUrl } : {}),
  };
}

/**
 * Moves an encoding one level along its hierarchy.
 *
 * Returns the SAME object when the level cannot move, so callers can skip a
 * dispatch. A missing `hierarchyLevel` is derived from the field's position.
 */
export function drillHierarchyEncoding(encoding: Encoding, delta: number): Encoding {
  const fields = encoding.hierarchyFields;
  if (!fields || fields.length < 2) return encoding;
  const current =
    encoding.hierarchyLevel ?? fields.indexOf(encoding.field);
  const next = Math.min(fields.length - 1, Math.max(0, current + delta));
  if (next === current) return encoding;
  return {
    ...encoding,
    field: fields[next],
    hierarchyLevel: next,
  };
}

export interface Sheet {
  id: string;
  name: string;
  /**
   * The fact cube (data-source table) this sheet queries.
   *
   * A workbook data source may contain several unjoined fact cubes. The sheet,
   * not the app, chooses one root; a dashboard can mix sheets from different
   * roots. Older workbooks have no value and fall back to the default table.
   */
  tableId?: string;
  mark: MarkType;
  /**
   * How line/area series connect their points.
   *
   * Absent means `straight` — Tableau's default; `curved` smooths and `step`
   * holds each value until the next point. Only meaningful for line/area.
   */
  lineStyle?: LineStyle;
  shelves: Record<ShelfId, Encoding[]>;
  filters: Filter[];
  /** Optional heat-map colour ramp; see `HEAT_PALETTES` (absent = blue). */
  palette?: number;
  /**
   * Dimension to repeat the view by, one pane per distinct value.
   *
   * **Small multiples.** The field must appear in the result — a dimension on any
   * shelf — because the split is done on the returned rows, not by re-querying.
   */
  paneBy?: string;
  /**
   * One pane per measure, for a text table.
   *
   * **Tableau's "split"**, which is a different feature from `paneBy` above:
   * that one repeats by a dimension value, this one divides by measure. Only
   * meaningful with two or more measures; the panes share their row headers and
   * differ in the value shown.
   */
  splitMeasures?: boolean;
  /**
   * Constant lines drawn across the value axis (a target, a budget, an average).
   *
   * They annotate the result: no query changes. Marks with one value axis can show
   * them (the bar family, line, area); marks without a value axis — pie, treemap,
   * heat map, text — cannot, and the control is not offered for them.
   */
  referenceLines?: ReferenceLine[];
  /**
   * A straight-line projection beyond the last period on a temporal axis.
   *
   * Only meaningful for a single-series line/area chart with a date dimension on an
   * axis; `periods` is how many future periods to project. Nothing is sent to the
   * engine — the trend is fitted to the values already on screen.
   */
  forecast?: { periods: number };
}

/**
 * Fixed number of columns a dashboard is laid out on.
 *
 * Panels carry a span in these units rather than pixel positions, so a dashboard
 * reflows with the window instead of needing to be repositioned.
 */
export const DASHBOARD_COLUMNS = 12;
/** Row unit height in pixels; panel heights are multiples of this. */
export const DASHBOARD_ROW_HEIGHT = 220;

/** One worksheet placed on a dashboard. */
export interface DashboardPanel {
  id: string;
  /** The worksheet this panel displays. */
  sheetId: string;
  /** Left offset in grid columns (0-based). */
  x: number;
  /** Top offset in grid rows (0-based). */
  y: number;
  /** Width in grid columns, 1..DASHBOARD_COLUMNS. */
  w: number;
  /** Height in grid rows. */
  h: number;
  /** Optional per-panel title override; defaults to the sheet's name. */
  title?: string;
}

export interface Dashboard {
  id: string;
  name: string;
  panels: DashboardPanel[];
}

/** A workbook-owned engine connection. Credentials are never stored here. */
export interface WorkbookConnection {
  id: string;
  name: string;
  url: string;
  databaseName?: string;
}

/** One attribute join attached to a fact cube. */
export interface WorkbookJoin {
  cube: string;
  using?: string;
  attributes: string[];
}

/**
 * A fact cube in a workbook data source.
 *
 * A data source may contain several of these. They are independent query roots:
 * joins between two fact cubes are not supported and are not represented.
 */
export interface WorkbookFactTable {
  id: string;
  cube: string;
  name: string;
  joins: WorkbookJoin[];
}

/**
 * A workbook-owned data source.
 *
 * The definition is saved with the workbook; the server's registered datasets
 * are runtime objects rebuilt from it. Attribute cubes live inside each fact
 * table's joins, not as roots.
 */
export interface WorkbookDataSource {
  id: string;
  name: string;
  connectionId: string;
  factTables: WorkbookFactTable[];
  defaultTableId: string | null;
}

export interface WorkbookState {
  sheets: Sheet[];
  activeSheetId: string;
  dashboards: Dashboard[];
  /** Which surface the workspace is showing. */
  view: 'sheet' | 'dashboard';
  activeDashboardId: string | null;
  /**
   * Calculation drafts owned by this workbook.
   *
   * These are LOCAL conveniences, not model objects: the engine evaluates formulas
   * but stores nothing, so the definitions have to live somewhere durable — the
   * workbook is that place. They are also what makes a server restart survivable:
   * on dataset activation any draft the server does not know is registered again.
   *
   * See `calculations.ts` for the shape and why the dataset is identified by name.
   */
  calculations: WorkbookCalculation[];
  /**
   * Named member selections owned by this workbook.
   *
   * A set is a saved filter definition: it belongs with the workbook, is reusable
   * across sheets, and filters created from it are refreshed when it is edited.
   */
  sets: WorkbookSet[];
  /** Ordered drill paths over this workbook's dimensions. */
  hierarchies: WorkbookHierarchy[];
  /**
   * Workbook-owned parameters.
   *
   * Parameters are named scalars, not columns. Their current values live here and
   * are substituted into calculated-field formulas before those formulas reach the
   * server, so changing a value re-registers the affected fields rather than
   * changing the wire shape.
   */
  parameters: WorkbookParameter[];
  /** Engine connections authored in this workbook. One is used for now. */
  connections?: WorkbookConnection[];
  /** Workbook-owned data-source definitions. */
  dataSources?: WorkbookDataSource[];
  activeDataSourceId?: string | null;
}

export const AGGREGATION_LABELS: Record<Aggregation, string> = {
  SUM: 'Sum',
  AVG: 'Average',
  MEDIAN: 'Median',
  MIN: 'Minimum',
  MAX: 'Maximum',
  COUNT: 'Count',
  COUNTD: 'Count Distinct',
  STDEV: 'Std. Deviation',
  VAR: 'Variance',
  ATTR: 'Attribute',
};

export const AGGREGATIONS: Aggregation[] = [
  'SUM',
  'AVG',
  'MEDIAN',
  'MIN',
  'MAX',
  'COUNT',
  'COUNTD',
  'STDEV',
  'VAR',
  'ATTR',
];

/**
 * The aggregations a pill may offer, given what the backend can compute.
 *
 * A remote engine reports which aggregations it implements; offering one it lacks
 * produces a query that fails, so the menu is driven by that list. `undefined`
 * means "nothing was reported" — a local dataset, or an engine without a
 * capabilities endpoint — and everything is offered.
 *
 * A value the engine does NOT implement is kept at the top of the list when it is
 * the one the encoding already has. Dropping it would render "Sum" in the select
 * while the view was actually computed with something else: a control that lies
 * about the current state is worse than one that admits a gap.
 */
export function availableAggregations(
  supported: Aggregation[] | undefined,
  current: Aggregation | undefined,
): Aggregation[] {
  // An empty list is treated as "nothing was reported", not as "nothing works":
  // an engine that omits the field or sends [] is not claiming to implement none.
  if (!supported || supported.length === 0) return AGGREGATIONS;
  if (current && !supported.includes(current)) return [current, ...supported];
  return supported;
}

/**
 * Whether a data source implements a filter operator.
 *
 * `supported` is the engine's reported `capabilities.filterOperators`. Undefined or
 * empty means "nothing was reported" — a local dataset, or an engine without a
 * capabilities endpoint — and everything is offered, the same policy as
 * `availableAggregations`.
 */
/**
 * Whether a reported operator list allows an operator.
 *
 * `undefined` means "nothing was reported", so the client offers everything (the
 * same conservative policy as aggregations). An EMPTY array is a report that the
 * engine implements none: offering the control anyway only produces a failed
 * query. This distinction is load-bearing for measure-scope filters under
 * contract v1 (§11.3).
 */
export function supportsFilterOperator(
  supported: Filter['operator'][] | undefined,
  operator: Filter['operator'],
): boolean {
  if (supported === undefined) return true;
  return supported.includes(operator);
}

/**
 * The operators a data source reports for one filter scope.
 *
 * `filterOperators` is global; `filterOperatorsByScope` refines it. Dimension
 * scope keeps the documented fallback: an explicit per-scope list wins, otherwise
 * the global list. Measure scope does NOT: contract v1 §11.3 keeps
 * `filterOperators` global-only and refuses every measure-scope filter, so unless
 * the report carries an explicit `measure` list — including an explicit empty
 * one — measure filters are treated as unsupported. Inferring them from the
 * global list is what let a Top/Bottom filter pass validation and then 400 at the
 * engine.
 *
 * `undefined` means "nothing reported" and disables gating (a local dataset, or an
 * engine with no capabilities endpoint); `[]` means "reported none".
 */
export function filterOperatorsForScope(
  global: Filter['operator'][] | undefined,
  byScope: Partial<Record<Filter['scope'], Filter['operator'][]>> | undefined,
  scope: Filter['scope'],
): Filter['operator'][] | undefined {
  if (scope === 'measure') {
    const scopedMeasure = byScope?.measure;
    if (Array.isArray(scopedMeasure)) return scopedMeasure;
    // No report at all → no gate; a global-only report → measure is closed.
    return global === undefined && byScope === undefined ? undefined : [];
  }
  const scoped = byScope?.[scope];
  if (Array.isArray(scoped) && scoped.length > 0) return scoped;
  return global;
}

/** A mode of the numeric/date filter dialog, and the operator it applies. */
export type FilterMode = 'range' | 'top' | 'bottom' | 'notNull';

/** The filter modes the range dialog offers, in display order. */
export const FILTER_MODES: { mode: FilterMode; operator: Filter['operator']; label: string }[] = [
  { mode: 'range', operator: 'between', label: 'Range' },
  { mode: 'top', operator: 'top', label: 'Top N by this measure' },
  { mode: 'bottom', operator: 'bottom', label: 'Bottom N by this measure' },
  { mode: 'notNull', operator: 'notNull', label: 'Exclude null values' },
];

/**
 * The filter modes a data source can honour.
 *
 * Empty means the engine implements none of them — the Rust engine today supports
 * only `in`/`equals`/`notEquals`, so a numeric filter cannot be built against it at
 * all. The dialog says so rather than offering controls whose query would fail.
 */
export function availableFilterModes(
  supported: Filter['operator'][] | undefined,
): { mode: FilterMode; operator: Filter['operator']; label: string }[] {
  return FILTER_MODES.filter((entry) => supportsFilterOperator(supported, entry.operator));
}

let encodingCounter = 0;

/** Creates a unique encoding for a field. */
export function makeEncoding(
  column: ColumnInfo,
  overrides: Partial<Encoding> = {},
): Encoding {
  encodingCounter += 1;
  return {
    id: `enc-${encodingCounter}-${Math.random().toString(36).slice(2, 7)}`,
    field: column.name,
    kind: column.kind,
    aggregation: column.kind === 'measure' ? column.defaultAggregation : undefined,
    ...overrides,
  };
}

export function createSheet(name: string, tableId?: string): Sheet {
  return {
    id: `sheet-${Math.random().toString(36).slice(2, 9)}`,
    name,
    ...(tableId ? { tableId } : {}),
    mark: 'automatic',
    shelves: {
      columns: [],
      rows: [],
      color: [],
      size: [],
      detail: [],
      label: [],
      tooltip: [],
      filters: [],
    },
    filters: [],
  };
}

export function createDashboard(name: string): Dashboard {
  return {
    id: `dash-${Math.random().toString(36).slice(2, 9)}`,
    name,
    panels: [],
  };
}

/**
 * Finds the first free slot for a panel of the given size, scanning row by row.
 *
 * Without this, every added panel would land on top of the previous one.
 */
export function nextPanelPosition(
  panels: DashboardPanel[],
  w: number,
  h: number,
): { x: number; y: number } {
  const overlaps = (x: number, y: number): boolean =>
    panels.some(
      (p) => x < p.x + p.w && x + w > p.x && y < p.y + p.h && y + h > p.y,
    );

  for (let y = 0; y < 200; y++) {
    for (let x = 0; x + w <= DASHBOARD_COLUMNS; x++) {
      if (!overlaps(x, y)) return { x, y };
    }
  }
  // Fallback: append below everything.
  const maxY = panels.reduce((max, p) => Math.max(max, p.y + p.h), 0);
  return { x: 0, y: maxY };
}

/** The label shown on a pill, e.g. "SUM(Sales)" or "MONTH(Order Date)". */
export function pillLabel(encoding: Encoding): string {
  if (encoding.kind === 'measure') {
    const agg = encoding.aggregation ?? 'SUM';
    return `${agg}(${encoding.field})`;
  }
  if (encoding.datePart) {
    return `${encoding.datePart.toUpperCase()}(${encoding.field})`;
  }
  return encoding.field;
}

/** The output column name the engine will produce for an encoding. */
export function outputColumnName(encoding: Encoding): string {
  if (encoding.kind === 'measure') {
    const agg = encoding.aggregation ?? 'SUM';
    return `${AGGREGATION_LABELS[agg]} of ${encoding.field}`;
  }
  return encoding.field;
}

/** All shelves that contribute encodings to the query, in a stable order. */
export const ENCODING_SHELVES: ShelfId[] = ['columns', 'rows', 'color', 'size', 'detail', 'label', 'tooltip'];

/**
 * Flattens a sheet into the set of fields the engine must return.
 *
 * A field used on any shelf other than row/column becomes a grouping dimension,
 * because it subdivides the marks. `size` is the exception: it is naturally a
 * measure.
 */
/**
 * Flattens a sheet into the set of fields the engine must return.
 *
 * Every shelf keeps the field's natural role. A measure dropped on Color or Size
 * must stay a measure, otherwise the engine groups by it instead of computing it
 * and there is nothing left for the renderer to scale or colour by. Dimensions
 * dropped on those shelves DO partition the marks, which is why they remain
 * dimensions here.
 */
export function collectFields(sheet: Sheet): QueryField[] {
  const fields = new Map<string, QueryField>();

  const add = (encoding: Encoding) => {
    const kind = encoding.kind;
    // The engine output column is keyed by the pill label, so two different
    // aggregations of the same field are distinct columns.
    const key = `${kind}:${pillLabel(encoding)}`;

    if (fields.has(key)) return;
    fields.set(key, {
      name: encoding.field,
      kind,
      aggregation: kind === 'measure' ? encoding.aggregation ?? 'SUM' : undefined,
      datePart: encoding.datePart,
    });
  };

  for (const shelf of ENCODING_SHELVES) {
    for (const encoding of sheet.shelves[shelf]) {
      add(encoding);
    }
  }

  return [...fields.values()];
}

/** True when the sheet has nothing worth querying. */
export function isSheetEmpty(sheet: Sheet): boolean {
  return ENCODING_SHELVES.every((shelf) => sheet.shelves[shelf].length === 0);
}

/**
 * Builds the engine query for a sheet.
 *
 * Output columns are named after the pill labels, which is how the renderer
 * finds measures without re-deriving them.
 */
export function buildQuery(sheet: Sheet, datasetId: string, limit = 20000): QuerySpec {
  const fields = collectFields(sheet);

  const spec: QuerySpec = {
    datasetId,
    fields,
    filters: sheet.filters,
    limit,
  };

  // A pill's Sort setting drives the engine's ORDER BY. Sorting by a measure is
  // the common case, so measure encodings win when several are set.
  const sorted = sortedEncoding(sheet);
  if (sorted) {
    spec.sort = { field: outputColumnName(sorted), direction: sorted.sort ?? 'desc' };
  }

  return spec;
}

/**
 * The encoding whose Sort setting should order the result.
 *
 * Measures take precedence: "top products by sales" orders by the measure, not
 * by the product name.
 */
export function sortedEncoding(sheet: Sheet): Encoding | null {
  const all = ENCODING_SHELVES.flatMap((shelf) => sheet.shelves[shelf]);
  const withSort = all.filter((e) => e.sort);
  if (withSort.length === 0) return null;
  return withSort.find((e) => e.kind === 'measure') ?? withSort[0];
}

/**
 * The Sort direction in effect for a view, or null when unsorted.
 *
 * The renderer uses this to orient axes: a descending horizontal bar chart must
 * read top-to-bottom, which means flipping the category axis.
 */
export function sortDirection(sheet: Sheet): 'asc' | 'desc' | null {
  const sorted = sortedEncoding(sheet);
  return sorted ? sorted.sort ?? 'desc' : null;
}

/** Maps an engine output column name back to its encoding. */
export function measureColumnFor(encoding: Encoding): string {
  return outputColumnName(encoding);
}

/** Suggests the mark type Tableau would pick, given what is on the shelves. */
export function inferMark(sheet: Sheet): Exclude<MarkType, 'automatic'> {
  const columns = sheet.shelves.columns;
  const rows = sheet.shelves.rows;
  const all = [...columns, ...rows];

  const measures = all.filter((e) => e.kind === 'measure');
  const dimensions = all.filter((e) => e.kind === 'dimension');
  const hasDate = dimensions.some((e) => e.datePart !== undefined);

  if (all.length === 0) return 'text';

  /*
   * Two measures read as a scatter ONLY when one sits on each axis: that is what
   * the renderer can plot as x and y. Two measures on the SAME shelf are a clustered
   * bar (or a crosstab), and the scatter builder must never fall back to using a
   * dimension as an axis — it did, and the points all landed on one line at zero.
   */
  const columnMeasures = columns.filter((e) => e.kind === 'measure').length;
  const rowMeasures = rows.filter((e) => e.kind === 'measure').length;
  if (measures.length >= 2 && columnMeasures >= 1 && rowMeasures >= 1) return 'scatter';

  // A date dimension implies a trend.
  if (hasDate && measures.length >= 1) return 'line';

  // A single dimension split by colour with one measure is a share of total.
  if (
    dimensions.length === 1 &&
    measures.length === 1 &&
    (columns.length === 0 || rows.length === 0) &&
    sheet.shelves.color.length > 0
  ) {
    return 'column';
  }

  if (dimensions.length >= 1 && measures.length >= 1) return 'column';
  if (measures.length >= 1) return 'column';
  return 'text';
}

/** Resolves the mark actually used, applying automatic inference. */
export function effectiveMark(sheet: Sheet): Exclude<MarkType, 'automatic'> {
  return sheet.mark === 'automatic' ? inferMark(sheet) : sheet.mark;
}

/**
 * Whether a mark has exactly one value axis for a reference line to cross.
 *
 * Bar-like marks, line and area do. Pie/treemap/text have no value axis, heat map
 * encodes the measure as colour, and a scatter has two value axes — a line there
 * would need an axis choice, so it is deliberately not offered.
 */
export function markHasValueAxis(mark: Exclude<MarkType, 'automatic'>): boolean {
  return (
    mark === 'column' ||
    mark === 'bar' ||
    mark === 'circle' ||
    mark === 'square' ||
    mark === 'line' ||
    mark === 'area'
  );
}

/** A compact description of the generated query, shown in the UI. */
export function describeQuery(spec: QuerySpec): string {
  const dims = spec.fields.filter((f) => f.kind === 'dimension').map((f) => f.name);
  const measures = spec.fields
    .filter((f) => f.kind === 'measure')
    .map((f) => `${f.aggregation}(${f.name})`);

  const parts: string[] = [];
  if (dims.length) parts.push(`GROUP BY ${dims.join(', ')}`);
  if (measures.length) parts.push(`SELECT ${measures.join(', ')}`);
  if (spec.filters?.length) parts.push(`${spec.filters.length} filter(s)`);
  if (spec.limit) parts.push(`LIMIT ${spec.limit}`);

  return parts.length ? parts.join('  |  ') : 'SELECT * (no fields placed)';
}
