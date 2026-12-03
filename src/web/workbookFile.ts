/**
 * Workbook files: the portable JSON form of a workbook.
 *
 * A workbook lives on the server at `data/workbook.json`, but a user also needs to
 * keep one as a file: to version it, copy it to another machine, or hand-author a
 * set of test sheets and load them. This module is that format, and the only place
 * its shape is decided.
 *
 *   - `serialiseWorkbookFile` writes pretty-printed JSON, so a file diffs in git
 *     and a sheet can be edited by hand.
 *   - `parseWorkbookFile` validates and NORMALISES. It is deliberately forgiving
 *     about missing optional bits — a hand-authored sheet can be three lines — and
 *     strict about being a workbook at all. Whatever it drops is returned as a
 *     warning instead of being lost silently, so a half-understood file never looks
 *     like a successful load.
 *
 * Versioning: `formatVersion` is written into the file. A file from a NEWER format
 * is refused rather than guessed at, because a half-loaded workbook looks exactly
 * like data loss. An absent version is read as version 1: files written before the
 * field existed.
 */

import type { Aggregation, CellValue, Filter } from './api';
import { calculationKey, type WorkbookCalculation } from './calculations';
import type { WorkbookParameter } from './parameters';
import { normaliseLabels } from './parameters';
import type { WorkbookSet } from './sets';
import type { TableCalculation, TableCalcSpec } from './tableCalcs';
import { TABLE_CALC_META } from './tableCalcs';
import {
  AGGREGATIONS,
  DASHBOARD_COLUMNS,
  HEAT_PALETTES,
  MARK_TYPES,
  type Dashboard,
  type DashboardPanel,
  type Encoding,
  type MarkType,
  type ReferenceLine,
  type Sheet,
  type ShelfId,
  type WorkbookConnection,
  type WorkbookDataSource,
  type WorkbookFactTable,
  type WorkbookHierarchy,
  type WorkbookState,
} from './viewModel';

/** Bump only on a change that an older client could not read correctly. */
export const WORKBOOK_FILE_FORMAT_VERSION = 2;

/** Why a workbook file could not be read. The message is shown to the user. */
export class WorkbookFileError extends Error {}

export interface ParsedWorkbookFile {
  workbook: WorkbookState;
  /** Parts of the file that were dropped or corrected, in the user's words. */
  warnings: string[];
}

const SHELF_IDS: ShelfId[] = [
  'columns',
  'rows',
  'color',
  'size',
  'detail',
  'label',
  'tooltip',
  'filters',
];
const MARKS = new Set<string>(MARK_TYPES.map((mark) => mark.id));
const AGGREGATION_IDS = new Set<string>(AGGREGATIONS);
const DATE_PARTS = new Set<string>(['year', 'quarter', 'month', 'week', 'day']);
const TABLE_CALC_IDS = new Set<string>(TABLE_CALC_META.map((meta) => meta.key));
const FILTER_OPERATORS = new Set<string>([
  'in',
  'notIn',
  'equals',
  'notEquals',
  'gt',
  'gte',
  'lt',
  'lte',
  'between',
  'contains',
  'startsWith',
  'endsWith',
  'isNull',
  'notNull',
  'top',
  'bottom',
]);
/** Upper bounds a hand-edited dashboard panel cannot exceed. */
const MAX_PANEL_ROWS = 6;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asCell(value: unknown): CellValue {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  return String(value);
}

/** Writes a workbook as a file. Deterministic, sorted-by-nothing, human-diffable. */
export function serialiseWorkbookFile(workbook: WorkbookState): string {
  return (
    JSON.stringify({ formatVersion: WORKBOOK_FILE_FORMAT_VERSION, ...workbook }, null, 2) + '\n'
  );
}

/**
 * Reads a workbook file.
 *
 * Accepts the object `serialiseWorkbookFile` writes, the same object without a
 * `formatVersion`, a `{ workbook: … }` wrapper, or a bare array of sheets — a
 * hand-authored test set is often nothing but sheets, and demanding ceremony for
 * that would be pointless.
 *
 * @throws {WorkbookFileError} when the text is not a workbook this build can read.
 */
export function parseWorkbookFile(text: string): ParsedWorkbookFile {
  const trimmed = text.trim();
  if (!trimmed) throw new WorkbookFileError('The file is empty.');

  let raw: unknown;
  try {
    raw = JSON.parse(trimmed);
  } catch (error) {
    throw new WorkbookFileError(
      `The file is not valid JSON: ${error instanceof Error ? error.message : 'parse error'}`,
    );
  }

  const warnings: string[] = [];
  let source: Record<string, unknown> | null = null;
  let rawSheets: unknown;

  if (Array.isArray(raw)) {
    rawSheets = raw;
  } else if (isRecord(raw)) {
    const version = raw.formatVersion;
    if (version !== undefined) {
      if (typeof version !== 'number' || !Number.isFinite(version)) {
        throw new WorkbookFileError('"formatVersion" must be a number.');
      }
      if (version > WORKBOOK_FILE_FORMAT_VERSION) {
        throw new WorkbookFileError(
          `This workbook file was saved by a newer Plateau (format ${version}; ` +
            `this build reads up to ${WORKBOOK_FILE_FORMAT_VERSION}).`,
        );
      }
    }
    // A `{ workbook: { … } }` wrapper is accepted because it is the shape the REST
    // API uses, and people paste that.
    source = isRecord(raw.workbook) ? raw.workbook : raw;
    rawSheets = source.sheets;
  } else {
    throw new WorkbookFileError(
      'A workbook file must be a JSON object with a "sheets" array, or an array of sheets.',
    );
  }

  if (!Array.isArray(rawSheets) || rawSheets.length === 0) {
    throw new WorkbookFileError('The file has no sheets: expected a non-empty "sheets" array.');
  }

  const ids = { encoding: 0, filter: 0 };
  const sheetIds = new Set<string>();
  const sheets: Sheet[] = [];
  rawSheets.forEach((value, index) => {
    const sheet = normaliseSheet(value, index, sheetIds, ids, warnings);
    if (sheet) sheets.push(sheet);
  });
  if (sheets.length === 0) throw new WorkbookFileError('The file has no usable sheets.');

  const dashboards = normaliseDashboards(source?.dashboards, sheets, warnings);
  const calculations = normaliseCalculations(source?.calculations, warnings);
  const sets = normaliseSets(source?.sets, warnings);
  const parameters = normaliseParameters(source?.parameters, warnings);
  const hierarchies = normaliseHierarchies(source?.hierarchies, warnings);
  /*
   * Drill paths carry a snapshot of their hierarchy so a pill can drill without a
   * lookup. The workbook hierarchy is the source of truth, so refresh the snapshot
   * here and demote a path whose hierarchy is gone to a plain field.
   */
  const reconciledSheets = sheets.map((sheet) => ({
    ...sheet,
    shelves: Object.fromEntries(
      Object.entries(sheet.shelves).map(([shelf, encodings]) => [
        shelf,
        (encodings as Encoding[]).map((encoding) =>
          reconcileHierarchyEncoding(encoding, hierarchies, warnings, sheet.name),
        ),
      ]),
    ) as Sheet['shelves'],
  }));
  const connections = normaliseConnections(source?.connections, warnings);
  const connectionIds = new Set(connections.map((connection) => connection.id));
  const dataSources = normaliseDataSources(source?.dataSources, connectionIds, warnings);

  const requestedSheetId = typeof source?.activeSheetId === 'string' ? source.activeSheetId : null;
  const activeSheetId = sheets.some((sheet) => sheet.id === requestedSheetId)
    ? (requestedSheetId as string)
    : sheets[0].id;

  const wantsDashboard = source?.view === 'dashboard' && dashboards.length > 0;
  const requestedDashboardId =
    typeof source?.activeDashboardId === 'string' ? source.activeDashboardId : null;
  const activeDashboardId = wantsDashboard
    ? dashboards.some((dashboard) => dashboard.id === requestedDashboardId)
      ? requestedDashboardId
      : dashboards[0].id
    : null;

  return {
    workbook: {
      sheets: reconciledSheets,
      activeSheetId,
      dashboards,
      view: wantsDashboard ? 'dashboard' : 'sheet',
      activeDashboardId,
      calculations,
      sets,
      hierarchies,
      parameters,
      connections,
      dataSources,
      activeDataSourceId:
        typeof source?.activeDataSourceId === 'string' &&
        dataSources.some((dataSource) => dataSource.id === source.activeDataSourceId)
          ? source.activeDataSourceId
          : dataSources[0]?.id ?? null,
    },
    warnings,
  };
}

/**
 * Workbook-owned engine connections.
 *
 * Credentials are never part of the file. A connection with no URL is useless
 * and dropped; an older workbook simply has none.
 */
function normaliseConnections(value: unknown, warnings: string[]): WorkbookConnection[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    warnings.push('"connections" is not a list, so it was ignored.');
    return [];
  }
  const connections: WorkbookConnection[] = [];
  const ids = new Set<string>();
  value.forEach((entry, index) => {
    if (!isRecord(entry)) {
      warnings.push(`Connection ${index + 1} is not an object, so it was ignored.`);
      return;
    }
    const url = typeof entry.url === 'string' ? entry.url.trim() : '';
    if (!url) {
      warnings.push(`Connection ${index + 1} has no URL, so it was ignored.`);
      return;
    }
    let id =
      typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim() : `connection-file-${index + 1}`;
    if (ids.has(id)) id = `${id}-${index + 1}`;
    ids.add(id);
    let fallbackName = url;
    try {
      fallbackName = new URL(url).hostname || url;
    } catch {
      // Keep the raw URL as the display name; validation happens on connect.
    }
    connections.push({
      id,
      name:
        typeof entry.name === 'string' && entry.name.trim()
          ? entry.name.trim()
          : fallbackName,
      url,
      ...(typeof entry.databaseName === 'string' && entry.databaseName.trim()
        ? { databaseName: entry.databaseName.trim() }
        : {}),
    });
  });
  return connections;
}

/**
 * Workbook-owned data sources.
 *
 * A data source is a list of FACT cubes; attribute cubes are represented only
 * by the joins on a fact cube. This mirrors what a sheet can actually query.
 */
function normaliseDataSources(
  value: unknown,
  connectionIds: Set<string>,
  warnings: string[],
): WorkbookDataSource[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    warnings.push('"dataSources" is not a list, so it was ignored.');
    return [];
  }
  const dataSources: WorkbookDataSource[] = [];
  const dataSourceIds = new Set<string>();

  value.forEach((entry, index) => {
    if (!isRecord(entry)) {
      warnings.push(`Data source ${index + 1} is not an object, so it was ignored.`);
      return;
    }
    const connectionId = typeof entry.connectionId === 'string' ? entry.connectionId.trim() : '';
    if (!connectionIds.has(connectionId)) {
      warnings.push(
        `Data source ${index + 1} refers to an unknown connection, so it was ignored.`,
      );
      return;
    }
    let id =
      typeof entry.id === 'string' && entry.id.trim()
        ? entry.id.trim()
        : `datasource-file-${index + 1}`;
    if (dataSourceIds.has(id)) id = `${id}-${index + 1}`;
    dataSourceIds.add(id);

    const rawTables = Array.isArray(entry.factTables) ? entry.factTables : [];
    const factTables: WorkbookFactTable[] = [];
    const tableIds = new Set<string>();
    rawTables.forEach((rawTable, tableIndex) => {
      if (!isRecord(rawTable)) {
        warnings.push(`Data source "${id}" table ${tableIndex + 1} is not an object; ignored.`);
        return;
      }
      const cube = typeof rawTable.cube === 'string' ? rawTable.cube.trim() : '';
      if (!cube) {
        warnings.push(`Data source "${id}" table ${tableIndex + 1} has no cube; ignored.`);
        return;
      }
      let tableId =
        typeof rawTable.id === 'string' && rawTable.id.trim()
          ? rawTable.id.trim()
          : `table-file-${tableIndex + 1}`;
      if (tableIds.has(tableId)) tableId = `${tableId}-${tableIndex + 1}`;
      tableIds.add(tableId);

      const joins = Array.isArray(rawTable.joins)
        ? rawTable.joins
            .filter(
              (join): join is Record<string, unknown> =>
                isRecord(join) && typeof join.cube === 'string' && join.cube.trim().length > 0,
            )
            .map((join) => ({
              cube: (join.cube as string).trim(),
              ...(typeof join.using === 'string' && join.using.trim()
                ? { using: join.using.trim() }
                : {}),
              attributes: Array.isArray(join.attributes)
                ? join.attributes
                    .filter((name): name is string => typeof name === 'string')
                    .map((name) => name.trim())
                    .filter(Boolean)
                : [],
            }))
        : [];

      factTables.push({
        id: tableId,
        cube,
        name:
          typeof rawTable.name === 'string' && rawTable.name.trim()
            ? rawTable.name.trim()
            : cube,
        joins,
      });
    });

    if (factTables.length === 0) {
      warnings.push(`Data source ${index + 1} has no fact cubes, so it was ignored.`);
      return;
    }
    const requestedDefault =
      typeof entry.defaultTableId === 'string' ? entry.defaultTableId : null;
    dataSources.push({
      id,
      name:
        typeof entry.name === 'string' && entry.name.trim()
          ? entry.name.trim()
          : `Data source ${index + 1}`,
      connectionId,
      factTables,
      defaultTableId: factTables.some((table) => table.id === requestedDefault)
        ? requestedDefault
        : factTables[0].id,
    });
  });

  return dataSources;
}

/**
 * Calculation drafts carried by a workbook.
 *
 * Forgiving like the rest of the format: a missing list is simply empty (older
 * files, and hand-authored sheets), a malformed entry is dropped with a warning, and
 * a draft from a future/foreign origin is refused rather than silently treated as a
 * local one — the whole point of `origin` is that a shared calculation must not be
 * mistaken for a private draft.
 */
function normaliseCalculations(
  value: unknown,
  warnings: string[],
): WorkbookCalculation[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    warnings.push('"calculations" is not a list, so it was ignored.');
    return [];
  }

  const calculations: WorkbookCalculation[] = [];
  const seen = new Set<string>();
  value.forEach((entry, index) => {
    if (!isRecord(entry)) {
      warnings.push(`Calculation ${index + 1} is not an object, so it was ignored.`);
      return;
    }
    const name = typeof entry.name === 'string' ? entry.name.trim() : '';
    const formula = typeof entry.formula === 'string' ? entry.formula : '';
    const dataset = typeof entry.dataset === 'string' ? entry.dataset.trim() : '';
    if (!name || !formula.trim() || !dataset) {
      warnings.push(
        `Calculation ${index + 1} is missing a name, formula or dataset, so it was ignored.`,
      );
      return;
    }
    if (entry.origin !== undefined && entry.origin !== 'local') {
      warnings.push(
        `Calculation "${name}" came from a source this build cannot load, so it was ignored.`,
      );
      return;
    }

    let kind: WorkbookCalculation['kind'] = 'measure';
    if (entry.kind === 'dimension' || entry.kind === 'measure') {
      kind = entry.kind;
    } else if (entry.kind !== undefined) {
      warnings.push(`Calculation "${name}" had an unknown kind, so it was treated as a measure.`);
    }

    const engineUrl =
      typeof entry.engineUrl === 'string' && entry.engineUrl.trim()
        ? entry.engineUrl.trim()
        : undefined;

    const calculation: WorkbookCalculation = {
      name,
      kind,
      formula,
      dataset,
      engineUrl,
      origin: 'local',
    };
    const key = calculationKey(calculation);
    if (seen.has(key)) {
      warnings.push(`Calculation "${name}" appears more than once; the duplicate was ignored.`);
      return;
    }
    seen.add(key);
    calculations.push(calculation);
  });

  return calculations;
}

function normaliseSheet(
  value: unknown,
  index: number,
  sheetIds: Set<string>,
  ids: { encoding: number; filter: number },
  warnings: string[],
): Sheet | null {
  if (!isRecord(value)) {
    warnings.push(`Sheet ${index + 1} is not an object, so it was ignored.`);
    return null;
  }

  const name =
    typeof value.name === 'string' && value.name.trim() ? value.name.trim() : `Sheet ${index + 1}`;

  let id =
    typeof value.id === 'string' && value.id.trim() ? value.id.trim() : `sheet-file-${index + 1}`;
  if (sheetIds.has(id)) {
    warnings.push(`Sheet "${name}" had a duplicate id, so it was given a new one.`);
    id = `${id}-${index + 1}`;
  }
  sheetIds.add(id);

  let mark: MarkType = 'automatic';
  if (typeof value.mark === 'string') {
    if (MARKS.has(value.mark)) mark = value.mark as MarkType;
    else warnings.push(`Sheet "${name}" has an unknown mark "${value.mark}", so Automatic is used.`);
  }

  const rawShelves = isRecord(value.shelves) ? value.shelves : {};
  const shelves = {} as Record<ShelfId, Encoding[]>;
  for (const shelf of SHELF_IDS) {
    shelves[shelf] = normaliseEncodings(rawShelves[shelf], name, shelf, ids, warnings);
  }

  const sheet: Sheet = {
    id,
    name,
    mark,
    shelves,
    filters: normaliseFilters(value.filters, name, ids, warnings),
  };

  if (typeof value.paneBy === 'string' && value.paneBy.trim()) sheet.paneBy = value.paneBy.trim();
  if (typeof value.tableId === 'string' && value.tableId.trim()) {
    sheet.tableId = value.tableId.trim();
  }
  if (value.splitMeasures === true) sheet.splitMeasures = true;
  if (value.palette !== undefined) {
    if (
      typeof value.palette === 'number' &&
      HEAT_PALETTES.some((entry) => entry.id === value.palette)
    ) {
      sheet.palette = value.palette;
    } else {
      warnings.push(
        `Sheet "${name}" had an unknown colour scale, so the default blue ramp is used.`,
      );
    }
  }
  if (value.lineStyle !== undefined) {
    if (value.lineStyle === 'curved' || value.lineStyle === 'step' || value.lineStyle === 'straight') {
      // `straight` is the default; keep it only if a hand-authored file says so.
      sheet.lineStyle = value.lineStyle;
    } else {
      warnings.push(
        `Sheet "${name}" had an unknown line style, so the default straight line is used.`,
      );
    }
  }

  const referenceLines = normaliseReferenceLines(value.referenceLines, name, warnings);
  if (referenceLines.length > 0) sheet.referenceLines = referenceLines;

  if (value.forecast !== undefined) {
    const periods = isRecord(value.forecast) ? value.forecast.periods : undefined;
    if (
      typeof periods === 'number' &&
      Number.isInteger(periods) &&
      periods >= 1 &&
      periods <= 24
    ) {
      sheet.forecast = { periods };
    } else {
      warnings.push(
        `Sheet "${name}" had a forecast that is not 1–24 whole periods; it was ignored.`,
      );
    }
  }

  return sheet;
}

/**
 * Constant lines on the value axis.
 *
 * A hand-authored line needs only `{ "value": 1000 }`; the id is generated so it can
 * be removed in the UI, and a label is optional (the formatted value is shown when
 * there is none). An entry without a finite numeric value is dropped and reported —
 * a line at `NaN` would silently never draw.
 */
/**
 * Named member selections ("sets") carried by a workbook.
 *
 * A set is reusable filter definition, so a malformed one is dropped with a warning
 * rather than half-loaded. A set with no members would filter everything out and is
 * refused for the same reason an empty member list is refused in the dialog.
 */
function normaliseSets(value: unknown, warnings: string[]): WorkbookSet[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    warnings.push('"sets" is not a list, so it was ignored.');
    return [];
  }

  const sets: WorkbookSet[] = [];
  const ids = new Set<string>();
  value.forEach((entry, index) => {
    if (!isRecord(entry)) {
      warnings.push(`Set ${index + 1} is not an object, so it was ignored.`);
      return;
    }
    const name = typeof entry.name === 'string' ? entry.name.trim() : '';
    const field = typeof entry.field === 'string' ? entry.field.trim() : '';
    if (!name || !field) {
      warnings.push(`Set ${index + 1} is missing a name or a field, so it was ignored.`);
      return;
    }

    const members = Array.isArray(entry.members)
      ? [
          ...new Set(
            entry.members
              .filter((member): member is string | number | boolean =>
                typeof member === 'string' || typeof member === 'number' || typeof member === 'boolean',
              )
              .map((member) => String(member)),
          ),
        ]
      : [];
    if (members.length === 0) {
      warnings.push(`Set "${name}" has no members, so it was ignored.`);
      return;
    }

    let id =
      typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim() : `set-file-${index + 1}`;
    if (ids.has(id)) id = `${id}-${index + 1}`;
    ids.add(id);
    sets.push({ id, name, field, members });
  });

  return sets;
}

/**
 * Workbook parameters.
 *
 * A parameter is identified by its NAME (formulas reference `[Name]`), so a
 * duplicate or empty name is dropped with a warning instead of being silently
 * created and making every reference ambiguous. Values are coerced to the
 * declared type; a list must carry at least one allowed value.
 */
/**
 * Workbook hierarchies (ordered drill paths).
 *
 * A hierarchy is identified by name in the data pane and by id from a drill path;
 * levels must be at least two, and empty/duplicate levels are dropped.
 */
function normaliseHierarchies(value: unknown, warnings: string[]): WorkbookHierarchy[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    warnings.push('"hierarchies" is not a list, so it was ignored.');
    return [];
  }

  const hierarchies: WorkbookHierarchy[] = [];
  const ids = new Set<string>();
  const names = new Set<string>();
  value.forEach((entry, index) => {
    if (!isRecord(entry)) {
      warnings.push(`Hierarchy ${index + 1} is not an object, so it was ignored.`);
      return;
    }
    const name = typeof entry.name === 'string' ? entry.name.trim() : '';
    if (!name) {
      warnings.push(`Hierarchy ${index + 1} has no name, so it was ignored.`);
      return;
    }
    if (names.has(name.toLowerCase())) {
      warnings.push(`Hierarchy "${name}" is duplicated, so the later one was ignored.`);
      return;
    }
    const dataset = typeof entry.dataset === 'string' ? entry.dataset.trim() : '';
    if (!dataset) {
      warnings.push(`Hierarchy "${name}" has no dataset, so it was ignored.`);
      return;
    }
    const fields = Array.isArray(entry.fields)
      ? [
          ...new Set(
            entry.fields
              .filter((field): field is string => typeof field === 'string' && Boolean(field.trim()))
              .map((field) => field.trim()),
          ),
        ]
      : [];
    if (fields.length < 2) {
      warnings.push(`Hierarchy "${name}" needs at least two levels, so it was ignored.`);
      return;
    }

    let id =
      typeof entry.id === 'string' && entry.id.trim()
        ? entry.id.trim()
        : `hierarchy-file-${index + 1}`;
    if (ids.has(id)) id = `${id}-${index + 1}`;
    const engineUrl =
      typeof entry.engineUrl === 'string' && entry.engineUrl.trim()
        ? entry.engineUrl.trim()
        : undefined;
    hierarchies.push({ id, name, dataset, fields, ...(engineUrl ? { engineUrl } : {}) });
    ids.add(id);
    names.add(name.toLowerCase());
  });
  return hierarchies;
}

/** Refreshes a drill path's snapshot from its hierarchy, or demotes it. */
function reconcileHierarchyEncoding(
  encoding: Encoding,
  hierarchies: WorkbookHierarchy[],
  warnings: string[],
  sheetName: string,
): Encoding {
  if (!encoding.hierarchyId) return encoding;
  const hierarchy = hierarchies.find((entry) => entry.id === encoding.hierarchyId);
  if (!hierarchy) {
    warnings.push(
      `Sheet "${sheetName}" had a drill path whose hierarchy is missing; it is a plain field now.`,
    );
    const { hierarchyId, hierarchyName, hierarchyFields, hierarchyLevel, ...rest } = encoding;
    return rest;
  }
  const level = Math.min(
    Math.max(encoding.hierarchyLevel ?? 0, 0),
    Math.max(hierarchy.fields.length - 1, 0),
  );
  return {
    ...encoding,
    hierarchyName: hierarchy.name,
    hierarchyFields: [...hierarchy.fields],
    hierarchyLevel: level,
    field: hierarchy.fields[level] ?? encoding.field,
  };
}

function normaliseParameters(value: unknown, warnings: string[]): WorkbookParameter[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    warnings.push('"parameters" is not a list, so it was ignored.');
    return [];
  }

  const parameters: WorkbookParameter[] = [];
  const ids = new Set<string>();
  const names = new Set<string>();
  value.forEach((entry, index) => {
    if (!isRecord(entry)) {
      warnings.push(`Parameter ${index + 1} is not an object, so it was ignored.`);
      return;
    }
    const name = typeof entry.name === 'string' ? entry.name.trim() : '';
    if (!name) {
      warnings.push(`Parameter ${index + 1} has no name, so it was ignored.`);
      return;
    }
    if (name.includes('[') || name.includes(']')) {
      warnings.push(`Parameter "${name}" has a bracket in its name, so it was ignored.`);
      return;
    }
    if (names.has(name.toLowerCase())) {
      warnings.push(`Parameter "${name}" is duplicated, so the later one was ignored.`);
      return;
    }
    const type = entry.type;
    if (type !== 'number' && type !== 'string' && type !== 'boolean' && type !== 'list') {
      warnings.push(`Parameter "${name}" has an unknown type, so it was ignored.`);
      return;
    }

    let id =
      typeof entry.id === 'string' && entry.id.trim()
        ? entry.id.trim()
        : `param-file-${index + 1}`;
    if (ids.has(id)) id = `${id}-${index + 1}`;

    const allowed = Array.isArray(entry.allowed)
      ? [
          ...new Set(
            entry.allowed.filter((value): value is string => typeof value === 'string'),
          ),
        ]
      : undefined;
    let parameter: WorkbookParameter;
    if (type === 'number') {
      const numeric =
        typeof entry.value === 'number'
          ? entry.value
          : typeof entry.value === 'string' && entry.value.trim() !== ''
            ? Number(entry.value)
            : Number.NaN;
      if (!Number.isFinite(numeric)) {
        warnings.push(`Parameter "${name}" has no number value, so it was ignored.`);
        return;
      }
      parameter = { id, name, type, value: numeric };
    } else if (type === 'boolean') {
      if (typeof entry.value !== 'boolean') {
        warnings.push(`Parameter "${name}" has no true/false value, so it was ignored.`);
        return;
      }
      parameter = { id, name, type, value: entry.value };
    } else if (type === 'string') {
      parameter = {
        id,
        name,
        type,
        value: typeof entry.value === 'string' ? entry.value : String(entry.value ?? ''),
      };
    } else {
      if (!allowed || allowed.length === 0) {
        warnings.push(`Parameter "${name}" is a list with no values, so it was ignored.`);
        return;
      }
      const current =
        typeof entry.value === 'string' && allowed.includes(entry.value)
          ? entry.value
          : allowed[0];
      if (typeof entry.value === 'string' && !allowed.includes(entry.value)) {
        warnings.push(
          `Parameter "${name}" had a value outside its list; the first value is used.`,
        );
      }
      const labels = normaliseLabels(
        isRecord(entry.labels)
          ? Object.fromEntries(
              Object.entries(entry.labels).filter(
                (pair): pair is [string, string] => typeof pair[1] === 'string',
              ),
            )
          : undefined,
        allowed,
      );
      parameter = {
        id,
        name,
        type,
        value: current,
        allowed,
        ...(labels ? { labels } : {}),
      };
    }

    ids.add(id);
    names.add(name.toLowerCase());
    parameters.push(parameter);
  });

  return parameters;
}

function normaliseReferenceLines(
  value: unknown,
  sheetName: string,
  warnings: string[],
): ReferenceLine[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    warnings.push(
      `Sheet "${sheetName}" had reference lines that are not a list; they were ignored.`,
    );
    return [];
  }

  const lines: ReferenceLine[] = [];
  const ids = new Set<string>();
  value.forEach((entry, index) => {
    if (!isRecord(entry)) {
      warnings.push(
        `Sheet "${sheetName}" reference line ${index + 1} is not an object; it was ignored.`,
      );
      return;
    }
    const lineValue = typeof entry.value === 'number' ? entry.value : Number(entry.value);
    if (!Number.isFinite(lineValue)) {
      warnings.push(
        `Sheet "${sheetName}" reference line ${index + 1} has no finite value; it was ignored.`,
      );
      return;
    }
    let id =
      typeof entry.id === 'string' && entry.id.trim()
        ? entry.id.trim()
        : `refline-file-${index + 1}`;
    if (ids.has(id)) id = `${id}-${index + 1}`;
    ids.add(id);

    const line: ReferenceLine = { id, value: lineValue };
    if (typeof entry.label === 'string' && entry.label.trim()) line.label = entry.label.trim();
    lines.push(line);
  });
  return lines;
}

function normaliseEncodings(
  value: unknown,
  sheetName: string,
  shelf: ShelfId,
  ids: { encoding: number; filter: number },
  warnings: string[],
): Encoding[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    warnings.push(`Sheet "${sheetName}" shelf "${shelf}" is not a list, so it was ignored.`);
    return [];
  }

  const encodings: Encoding[] = [];
  for (const entry of value) {
    const field =
      isRecord(entry) && typeof entry.field === 'string' ? entry.field.trim() : '';
    if (!field) {
      warnings.push(`Sheet "${sheetName}" shelf "${shelf}" had a field without a name; it was ignored.`);
      continue;
    }

    // A hand-authored egg: `{ "field": "Sales", "kind": "measure" }` is enough.
    const kind: Encoding['kind'] =
      entry.kind === 'measure' || entry.kind === 'dimension'
        ? entry.kind
        : shelf === 'size'
          ? 'measure'
          : 'dimension';

    ids.encoding += 1;
    const encoding: Encoding = {
      id:
        typeof entry.id === 'string' && entry.id.trim()
          ? entry.id.trim()
          : `enc-file-${ids.encoding}`,
      field,
      kind,
    };

    if (kind === 'measure') {
      encoding.aggregation =
        typeof entry.aggregation === 'string' && AGGREGATION_IDS.has(entry.aggregation)
          ? (entry.aggregation as Aggregation)
          : 'SUM';
    }
    if (typeof entry.datePart === 'string' && DATE_PARTS.has(entry.datePart)) {
      encoding.datePart = entry.datePart as Encoding['datePart'];
    }
    if (entry.sort === 'asc' || entry.sort === 'desc') encoding.sort = entry.sort;

    /*
     * A drill path is a reference plus a denormalised snapshot. Keep the reference
     * and whatever snapshot was written; `reconcileHierarchyEncoding` later refreshes
     * it from the hierarchy or demotes the pill when the hierarchy is gone.
     */
    if (typeof entry.hierarchyId === 'string' && entry.hierarchyId.trim()) {
      encoding.hierarchyId = entry.hierarchyId.trim();
      if (typeof entry.hierarchyName === 'string' && entry.hierarchyName.trim()) {
        encoding.hierarchyName = entry.hierarchyName.trim();
      }
      if (Array.isArray(entry.hierarchyFields)) {
        const levels = entry.hierarchyFields
          .filter((level: unknown): level is string => typeof level === 'string' && Boolean(level.trim()))
          .map((level: string) => level.trim());
        if (levels.length >= 2) encoding.hierarchyFields = levels;
      }
      if (typeof entry.hierarchyLevel === 'number' && Number.isFinite(entry.hierarchyLevel)) {
        encoding.hierarchyLevel = Math.max(0, Math.trunc(entry.hierarchyLevel));
      }
    }

    const tableCalc = normaliseTableCalc(entry.tableCalc, sheetName, warnings);
    if (tableCalc) encoding.tableCalc = tableCalc;

    encodings.push(encoding);
  }
  return encodings;
}

function normaliseTableCalc(
  value: unknown,
  sheetName: string,
  warnings: string[],
): TableCalcSpec | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value) || typeof value.calculation !== 'string') {
    warnings.push(`Sheet "${sheetName}" had a table calculation without a calculation; it was ignored.`);
    return undefined;
  }
  if (!TABLE_CALC_IDS.has(value.calculation)) {
    warnings.push(
      `Sheet "${sheetName}" had an unknown table calculation "${value.calculation}", so it was ignored.`,
    );
    return undefined;
  }

  const spec: TableCalcSpec = { calculation: value.calculation as TableCalculation };
  if (typeof value.partitionBy === 'string' && value.partitionBy.trim()) {
    spec.partitionBy = value.partitionBy.trim();
  }
  if (typeof value.orderBy === 'string' && value.orderBy.trim()) spec.orderBy = value.orderBy.trim();
  if (value.direction === 'asc' || value.direction === 'desc') spec.direction = value.direction;
  if (typeof value.offset === 'number' && Number.isFinite(value.offset)) spec.offset = value.offset;
  return spec;
}

function normaliseFilters(
  value: unknown,
  sheetName: string,
  ids: { encoding: number; filter: number },
  warnings: string[],
): Filter[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    warnings.push(`Sheet "${sheetName}" filters is not a list, so it was ignored.`);
    return [];
  }

  const filters: Filter[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) {
      warnings.push(`Sheet "${sheetName}" had a filter that is not an object; it was ignored.`);
      continue;
    }
    const field = typeof entry.field === 'string' ? entry.field.trim() : '';
    if (!field) {
      warnings.push(`Sheet "${sheetName}" had a filter without a field; it was ignored.`);
      continue;
    }
    if (typeof entry.operator !== 'string' || !FILTER_OPERATORS.has(entry.operator)) {
      warnings.push(
        `Sheet "${sheetName}" had a filter on "${field}" with an unknown operator; it was ignored.`,
      );
      continue;
    }

    ids.filter += 1;
    const filter: Filter = {
      id:
        typeof entry.id === 'string' && entry.id.trim()
          ? entry.id.trim()
          : `filter-file-${ids.filter}`,
      field,
      scope: entry.scope === 'measure' ? 'measure' : 'dimension',
      operator: entry.operator as Filter['operator'],
    };
    if (Array.isArray(entry.values)) filter.values = entry.values.map(asCell);
    if (entry.value !== undefined) filter.value = asCell(entry.value);
    if (entry.min !== undefined) filter.min = asCell(entry.min);
    if (entry.max !== undefined) filter.max = asCell(entry.max);
    if (typeof entry.limit === 'number' && Number.isFinite(entry.limit)) filter.limit = entry.limit;

    filters.push(filter);
  }
  return filters;
}

function normaliseDashboards(
  value: unknown,
  sheets: Sheet[],
  warnings: string[],
): Dashboard[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    warnings.push('"dashboards" is not a list, so it was ignored.');
    return [];
  }

  const sheetIds = new Set(sheets.map((sheet) => sheet.id));
  const dashboards: Dashboard[] = [];

  value.forEach((entry, index) => {
    if (!isRecord(entry)) {
      warnings.push(`Dashboard ${index + 1} is not an object, so it was ignored.`);
      return;
    }
    const name =
      typeof entry.name === 'string' && entry.name.trim()
        ? entry.name.trim()
        : `Dashboard ${index + 1}`;
    const id =
      typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim() : `dash-file-${index + 1}`;

    const panels: DashboardPanel[] = [];
    for (const panelValue of Array.isArray(entry.panels) ? entry.panels : []) {
      if (!isRecord(panelValue)) continue;
      const sheetId = typeof panelValue.sheetId === 'string' ? panelValue.sheetId : '';
      if (!sheetIds.has(sheetId)) {
        warnings.push(
          `Dashboard "${name}" had a panel for a sheet that is not in the file; it was ignored.`,
        );
        continue;
      }
      const clamp = (input: unknown, min: number, max: number, fallback: number): number =>
        typeof input === 'number' && Number.isFinite(input)
          ? Math.min(max, Math.max(min, Math.round(input)))
          : fallback;

      panels.push({
        id:
          typeof panelValue.id === 'string' && panelValue.id.trim()
            ? panelValue.id.trim()
            : `panel-file-${panels.length + 1}`,
        sheetId,
        x: clamp(panelValue.x, 0, DASHBOARD_COLUMNS - 1, 0),
        y: clamp(panelValue.y, 0, Number.MAX_SAFE_INTEGER, 0),
        w: clamp(panelValue.w, 1, DASHBOARD_COLUMNS, 6),
        h: clamp(panelValue.h, 1, MAX_PANEL_ROWS, 2),
        ...(typeof panelValue.title === 'string' && panelValue.title.trim()
          ? { title: panelValue.title.trim() }
          : {}),
      });
    }

    dashboards.push({ id, name, panels });
  });

  return dashboards;
}
