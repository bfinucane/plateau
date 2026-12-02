/**
 * The dataset backend seam.
 *
 * Everything above this interface (the REST API, the workbook model, the whole
 * browser client) talks to a `DatasetBackend` and does not care whether the data
 * is a CSV parsed in this process or a remote analytics engine.
 *
 * ## Why the split matters
 *
 * A remote engine may hold far more data than we can materialise, so "give me
 * the table" cannot be the primitive. Instead there are three capabilities:
 *
 *   1. `schema()`  — metadata only. Enough to render the data pane, and the only
 *                    thing most interactions need.
 *   2. `sample()`  — a bounded slice, for the preview grid and filter value lists.
 *   3. `query()`   — compute and return a result. Pushdown target.
 *
 * The awkward consequence is documented on `materializeTable` below.
 */

import type { ColumnSchema, DataTable } from '../core/types.js';
import type { Filter } from '../core/filters.js';
import { formulaAst, type AstNode } from '../core/expression.js';import type { QueryResult, QuerySpec } from '../core/engine.js';
import {
  PROTOCOL_VERSION,
  ProtocolError,
  validateQueryRequest,
  type Capabilities,
  type CatalogResponse,
  type DimensionRef,
  type EngineColumn,
  type EngineTransport,
  type JoinRequest,
  type MeasureRef,
  type QueryRequest,
  type SampleResponse,
} from '../core/protocol.js';

/** What every backend must provide. */
export interface DatasetBackend {
  readonly id: string;
  readonly name: string;
  /** Where the data came from, for display. */
  readonly source: string;
  readonly createdAt: string;

  /** Column metadata. No rows are read. */
  schema(): Promise<ColumnSchema[]>;
  /** Total row count, when known without a scan. */
  rowCount(): Promise<number>;
  sample(limit: number, offset?: number): Promise<SampleResponse>;
  query(spec: QuerySpec): Promise<QueryResult>;
  /** Distinct values for one field, for filter controls. */
  domain(field: string, limit?: number): Promise<unknown[]>;
  capabilities(): Promise<Capabilities | null>;
}

/**
 * A backend that holds its data locally, so a full table is available.
 *
 * Calculated fields need this: evaluating `[Profit] / [Sales]` row by row
 * requires the rows, and appending the result as a real column requires somewhere
 * to put it. A remote engine can push expression evaluation down instead, so only
 * implementations that can actually materialise a table expose these.
 */
export interface MaterializedBackend extends DatasetBackend {
  table(): DataTable;
  /** Replaces the table, used when a calculated field appends a column. */
  setTable(next: DataTable): void;
}

export function isMaterialized(backend: DatasetBackend): backend is MaterializedBackend {
  const candidate = backend as Partial<MaterializedBackend>;
  return typeof candidate.table === 'function' && typeof candidate.setTable === 'function';
}

/** True when a dataset is served by a remote engine rather than held locally. */
export function isRemote(backend: DatasetBackend): backend is RemoteBackend {
  return backend instanceof RemoteBackend;
}

// ------------------------------------------------------------ local path ---

/**
 * Local backend: wraps a `DataTable` already in memory and delegates to the
 * in-process engine.
 *
 * This is the behaviour-preserving path. It exists so the remote work cannot
 * regress the 266 passing checks — every one of them runs through this.
 */
export class LocalBackend implements MaterializedBackend {
  readonly id: string;
  readonly name: string;
  readonly source: string;
  readonly createdAt: string;

  private dataTable: DataTable;

  constructor(options: {
    id: string;
    name: string;
    source: string;
    createdAt: string;
    table: DataTable;
  }) {
    this.id = options.id;
    this.name = options.name;
    this.source = options.source;
    this.createdAt = options.createdAt;
    this.dataTable = options.table;
  }

  table(): DataTable {
    return this.dataTable;
  }

  /** Replaces the table, used when a calculated field appends a column. */
  setTable(next: DataTable): void {
    this.dataTable = next;
  }

  async schema(): Promise<ColumnSchema[]> {
    return this.dataTable.schema;
  }

  async rowCount(): Promise<number> {
    return this.dataTable.rowCount;
  }

  async sample(limit: number, offset = 0): Promise<SampleResponse> {
    const table = this.dataTable;
    const columns = table.schema.map((c) => c.name);
    const rows: (string | number | boolean | null)[][] = [];
    const end = Math.min(table.rowCount, offset + limit);
    for (let r = offset; r < end; r++) {
      const row: (string | number | boolean | null)[] = new Array(columns.length);
      for (let c = 0; c < columns.length; c++) row[c] = serialize(table.columns[c][r]);
      rows.push(row);
    }
    return { columns, rows, rowCount: table.rowCount };
  }

  async query(spec: QuerySpec): Promise<QueryResult> {
    // Imported lazily to avoid a cycle: engine.ts does not import this module.
    const { executeQuery } = await import('../core/engine.js');
    return executeQuery(this.dataTable, spec);
  }

  async domain(field: string, limit = 1000): Promise<unknown[]> {
    const { findColumn } = await import('../core/table.js');
    const index = findColumn(this.dataTable, field);
    if (index === -1) return [];

    const schema = this.dataTable.schema[index];
    // Range-filtered fields are not enumerated, matching the engine's behaviour.
    if (schema.dataType === 'number' || schema.dataType === 'date') return [];

    const column = this.dataTable.columns[index];
    const seen = new Map<string, unknown>();
    for (let r = 0; r < column.length && seen.size < limit; r++) {
      const value = column[r];
      if (value === null) continue;
      const key = String(value);
      if (!seen.has(key)) seen.set(key, value);
    }
    return [...seen.values()];
  }

  async capabilities(): Promise<Capabilities | null> {
    // The local engine is always at parity with the client, so no negotiation
    // is needed and the UI should offer everything.
    return null;
  }
}

/** Renders a cell for JSON transport. */
function serialize(value: unknown): string | number | boolean | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  return String(value);
}

// ----------------------------------------------------------- remote path ---

/** One attribute of a join, with the output name it will carry. */
interface ResolvedJoinAttribute {
  /** Member name on the attribute cube — the wire identity. */
  member: string;
  /** Output column name the data pane, sheets and `orderBy` use. */
  display: string;
}

/** A configured join with its output names resolved. */
interface ResolvedJoin {
  join: JoinRequest;
  attributes: ResolvedJoinAttribute[];
  /** Members whose output name differs from the member name, for the wire. */
  aliases: Record<string, string>;
}

/**
 * Remote backend: speaks the Plateau protocol to a native engine.
 *
 * Note what it does NOT do: materialise the dataset. It answers `schema()` from
 * the engine's catalog and `sample()` with a bounded request, which is the whole
 * reason the backend interface splits metadata from data.
 *
 * `materializeTable` is the one gap — see its comment.
 */
export class RemoteBackend implements DatasetBackend {
  readonly id: string;
  readonly name: string;
  readonly source: string;
  readonly createdAt: string;
  /**
   * The engine this dataset lives on, when known.
   *
   * Carried so a session expiry can ask the user to sign in to the RIGHT engine:
   * a Plateau server can hold datasets from more than one, and a login prompt
   * without a target would be a guess.
   */
  readonly engineUrl?: string;

  private transport: EngineTransport;
  /** Cached catalog; the client invalidates by constructing a new backend. */
  private catalog: CatalogResponse | null = null;
  /**
   * Members of the cube's measure dimension, once discovered.
   *
   * A measure-dimension cube stores measures as members of one column (Patricia's
   * `Orders` stores `Sales`, `Profit`, `Quantity`, `Discount` as members of
   * `Measure`). `describe` reports the dimension and its cardinality, not the
   * member names, so the names must be read once from its domain. The UI presents
   * them as ordinary measures; sending the dimension itself to the data pane is
   * what made Plateau look like it had one meaningless `Measure` field.
   */
  private measureMembers: string[] | null = null;
  private caps: Capabilities | null = null;
  /**
   * Calculated-field formulas defined against this dataset, by name.
   *
   * The engine cannot evaluate a field it has never been told about, so a query
   * referencing a calculated field must carry the formula. These are used both
   * to populate `expressions` on the request and to detect LOD dependencies
   * without asking the engine to evaluate anything first.
   */
  private formulas: Map<string, string> = new Map();

  /**
   * Schema for each calculated field pushed down to the engine.
   *
   * The engine's catalog knows nothing about a field the CLIENT defined, so
   * without this the data pane would not list it and a query naming it would be
   * rejected as unknown before it ever left this process. The schema is supplied
   * by the store, which owns the policy for what a calculated field looks like.
   */
  private calculatedColumns: Map<string, ColumnSchema> = new Map();

  /**
   * Attribute joins this dataset attaches, in display/append order.
   *
   * Kept on the backend rather than in the query spec because a join shapes the
   * data source for every sheet. One join per primary dimension (contract §5.8);
   * the engine appends the attributes in this order.
   */
  private joins: JoinRequest[] = [];

  constructor(options: {
    id: string;
    name: string;
    source: string;
    createdAt: string;
    transport: EngineTransport;
    engineUrl?: string;
  }) {
    this.id = options.id;
    this.name = options.name;
    this.source = options.source;
    this.createdAt = options.createdAt;
    this.transport = options.transport;
    this.engineUrl = options.engineUrl;
  }

  /**
   * Registers a calculated field so it can be sent to the engine.
   *
   * `column` is the schema the UI should show for it. It is required for a
   * pushed-down field: the engine's catalog will never report the column, so the
   * client is the only place the data pane can learn of it.
   */
  defineFormula(name: string, formula: string, column?: ColumnSchema): void {
    this.formulas.set(name, formula);
    if (column) this.calculatedColumns.set(name, { ...column, isCalculated: true, formula });
  }

  /** Sets or clears the joins applied to every query on this dataset. */
  setJoins(joins: JoinRequest[] | null): void {
    this.joins = (joins ?? []).map((join) => ({
      ...join,
      attributes: [...join.attributes],
    }));
    // The schema changes with the joins, so a cached catalog would be stale.
    this.catalog = null;
  }

  /** Backwards-compatible single-join setter. */
  setJoin(join: JoinRequest | null): void {
    this.setJoins(join ? [join] : []);
  }

  /** The joins currently applied, in order. */
  getJoins(): JoinRequest[] {
    return this.joins.map((join) => ({ ...join, attributes: [...join.attributes] }));
  }

  /** The first join, for callers that still speak the single-join shape. */
  getJoin(): JoinRequest | null {
    return this.joins[0] ?? null;
  }

  /**
   * Translates an attribute on a shelf into the grouping the engine can accept.
   *
   * Attributes are ENRICHMENT columns: the engine appends them to the result and
   * refuses them in `groupBy`, because they are not columns of the queried cube —
   * they are members of the attribute cube's measure dimension. Putting `Manager`
   * on a shelf therefore produced `groupBy names unknown column 'Manager'`, which
   * is accurate and useless to the user.
   *
   * Grouping by the conformed KEY instead is exactly equivalent for an attribute
   * table: one row per key, so grouping the key yields one row per attribute value.
   * The attribute still arrives in the result, so the chart can label with it. The
   * key genuinely is projected, which is what the contract requires — this is not
   * a hidden field.
   *
   * The caveat, and it is real: if two keys share an attribute value, two rows
   * carry the same label. That is the honest picture of the data; silently
   * de-duplicating would hide it.
   */
  private async resolveAttributeGrouping(request: QueryRequest): Promise<JoinRequest[]> {
    if (this.joins.length === 0) return [];

    const catalog = await this.ensureCatalog();
    const resolved = await this.resolveJoins(catalog);
    const used: JoinRequest[] = [];

    for (const entry of resolved) {
      // Only the attributes this query actually uses travel. Sending the whole
      // configured attribute list made the engine append every one of them, and a
      // table mark then rendered columns the user never chose (the reported
      // "choosing product_name shows all columns of D_Product").
      const usedAttributes = entry.attributes.filter((attribute) =>
        request.groupBy.some((dimension) => dimension.name === attribute.display),
      );
      if (usedAttributes.length === 0) continue;

      const aliases: Record<string, string> = {};
      for (const attribute of usedAttributes) {
        const alias = entry.aliases[attribute.member];
        if (alias) aliases[attribute.member] = alias;
      }

      // Send the member identity, not the display name, plus the output aliases
      // for whichever used members were qualified. The engine appends them in
      // this order and names the columns with the aliases.
      used.push({
        cube: entry.join.cube,
        ...(entry.join.using ? { using: entry.join.using } : {}),
        attributes: usedAttributes.map((attribute) => attribute.member),
        ...(Object.keys(aliases).length > 0 ? { aliases } : {}),
      });

      // Without a known key there is nothing to substitute; the engine must
      // reject the keyless join rather than the client inventing a grouping.
      if (!entry.join.using) continue;
      const usedDisplays = new Set(usedAttributes.map((attribute) => attribute.display));
      request.groupBy = request.groupBy.filter((dimension) => !usedDisplays.has(dimension.name));
      if (!request.groupBy.some((dimension) => dimension.name === entry.join.using)) {
        request.groupBy.push({ name: entry.join.using });
      }
    }

    return used;
  }

  /** Forgets a calculated field. */
  forgetFormula(name: string): void {
    this.formulas.delete(name);
    this.calculatedColumns.delete(name);
  }

  /** Names of every calculated field known to this backend. */
  formulaNames(): string[] {
    return [...this.formulas.keys()];
  }

  private async ensureCatalog(): Promise<CatalogResponse> {
    if (!this.catalog) this.catalog = await this.transport.describe(this.id);
    return this.catalog;
  }

  /**
   * The members of the cube's measure dimension, in display order.
   *
   * There is no `describe` field for member names; the contract's way to read
   * them is a grouped domain request. The query deliberately asks for NO measures:
   * the engine's `domain` map is the distinct-value path (§3.3/§5), and a
   * measure-dimension axis with no measures is legal (§11.4/§11.8). Rows are not
   * used: §11.8 duplicates them once per measure, while `domain` does not.
   */
  private async ensureMeasureMembers(catalog: CatalogResponse): Promise<string[]> {
    if (this.measureMembers) return this.measureMembers;
    const dimension = catalog.measureDimension;
    if (!dimension) {
      this.measureMembers = [];
      return this.measureMembers;
    }

    const measureColumn = catalog.columns.find((column) => column.name === dimension);
    // Ask for enough members to cover the reported cardinality, but keep the
    // request bounded even on a malformed/hostile catalog.
    const wanted = Math.max(1, Math.min(measureColumn?.cardinality ?? 1000, 1000));
    const response = await this.transport.query({
      dataset: this.id,
      protocolVersion: PROTOCOL_VERSION,
      groupBy: [{ name: dimension }],
      measures: [],
      filters: [],
      domainFor: [dimension],
      limit: await this.clampToEngineLimit(wanted),
    });

    const domain = response.domain?.[dimension];
    const fromDomain = Array.isArray(domain)
      ? domain.map((value) => String(value)).filter((value) => value.length > 0)
      : [];
    const fromRows = response.rows
      .map((row) => (row[0] === null || row[0] === undefined ? '' : String(row[0])))
      .filter((value) => value.length > 0);
    const members = fromDomain.length > 0 ? fromDomain : [...new Set(fromRows)];
    if (members.length === 0) {
      throw new ProtocolError(
        'engine_error',
        `The cube describes "${dimension}" as its measure dimension but returned no measure members.`,
      );
    }
    this.measureMembers = members;
    return members;
  }

  /**
   * The cube's own columns, with a measure-dimension cube's members expanded into
   * ordinary measures.
   *
   * A measure-dimension cube is stored as ONE numeric column whose members are
   * the measures. Presenting that column as a field named `Measure` would show
   * one meaningless measure and hide Sales/Profit/...; instead, replace it with
   * one virtual measure per member. Attribute cubes also use `measureDimension`
   * for their attribute names, so they keep their columns untouched.
   */
  private async baseColumns(catalog: CatalogResponse): Promise<ColumnSchema[]> {
    const measureDimension = catalog.measureDimension;
    const isMeasureCube = Boolean(measureDimension) && !catalog.isAttributeTable;
    const base = catalog.columns
      .filter((column) => !isMeasureCube || column.name !== measureDimension)
      .map((column) => engineColumnToSchema(column));

    if (isMeasureCube) {
      const members = await this.ensureMeasureMembers(catalog);
      for (const member of members) {
        base.push({
          name: member,
          label: member,
          dataType: 'number',
          logicalType: 'real',
          semanticType: 'quantitative',
          kind: 'measure',
          role: 'continuous',
          nullCount: 0,
          // Per-measure cardinality/ranges are not in `describe`; leaving them
          // unknown is honest, and much better than attributing the whole
          // dimension's min/max to every measure.
          cardinality: 0,
          sampleValues: [],
          min: null,
          max: null,
          isInteger: false,
        });
      }
    }

    return base;
  }

  /**
   * Whether a `datePart` can be sent to the engine instead of computed locally.
   *
   * Requires the engine's reported `dateParts`, a date-typed column, and a level
   * no finer than the column's declared granularity (contract §5.2: asking `day`
   * of a `month` key is `400 invalid_argument`). Anything else keeps the
   * materialised fallback rather than risking an engine error or a wrong bucket.
   */
  private canPushDatePart(
    field: string,
    part: string,
    capabilities: Capabilities | null,
    catalog: CatalogResponse,
  ): boolean {
    if (!Array.isArray(capabilities?.dateParts)) return false;
    if (!capabilities.dateParts.includes(part)) return false;
    const column = catalog.columns.find((entry) => entry.name === field);
    if (!column || (column.dataType !== 'date' && column.dataType !== 'datetime')) {
      return false;
    }
    const order = ['year', 'quarter', 'month', 'week', 'day'];
    const partIndex = order.indexOf(part);
    const granularityIndex = order.indexOf(column.granularity ?? 'day');
    if (partIndex < 0 || granularityIndex < 0) return false;
    // A part is legal when it is the same or COARSER than the stored granularity.
    return partIndex <= granularityIndex;
  }

  /**
   * Resolves each configured join's attributes to a unique output name.
   *
   * Identity stays `(cube, member)` — `MonthAttr.name_zh` and
   * `CountryAttr.name_zh` are different fields even though both members are
   * called `name_zh`. The wire's result table is flat, though, so the output
   * names must be unique (contract §5.8). Every colliding member is qualified by
   * its conformed dimension (`month_key.name_zh`, `country_key.name_zh`), so the
   * names are symmetric and a third join simply adds a third qualified name. A
   * collision with a cube column or a calculated field is qualified the same way
   * — there the base column keeps its name and the attribute moves.
   *
   * The aliases are only sent when the engine advertises `supportsJoinAlias`;
   * without it, the caller refuses rather than sending a silently ignored field.
   */
  private async resolveJoins(
    catalog: CatalogResponse,
    base?: ColumnSchema[],
  ): Promise<ResolvedJoin[]> {
    if (this.joins.length === 0) return [];

    const baseColumns = base ?? (await this.baseColumns(catalog));
    // Names already taken by the cube's own fields or a calculated field. A
    // joined attribute colliding with one of these is qualified; the base field
    // cannot move.
    const reserved = new Set(baseColumns.map((column) => column.name));
    for (const name of this.calculatedColumns.keys()) reserved.add(name);

    // How many joins request each member name. A name used by two or more joins
    // is a collision, and ALL of its occurrences get qualified — the operator
    // asked for symmetric names, not first-plain/next-qualified.
    const memberCounts = new Map<string, number>();
    for (const join of this.joins) {
      for (const member of join.attributes) {
        memberCounts.set(member, (memberCounts.get(member) ?? 0) + 1);
      }
    }

    const used = new Set(reserved);
    const resolved: ResolvedJoin[] = [];
    let needsAlias = false;

    for (const join of this.joins) {
      const attributes: ResolvedJoinAttribute[] = [];
      const aliases: Record<string, string> = {};
      const qualifier = join.using ?? join.cube;

      for (const member of join.attributes) {
        const collides = reserved.has(member) || (memberCounts.get(member) ?? 0) > 1;
        let display = collides ? `${qualifier}.${member}` : member;
        let suffix = 2;
        while (used.has(display)) display = `${qualifier}.${member} (${suffix++})`;
        if (display !== member) {
          aliases[member] = display;
          needsAlias = true;
        }
        used.add(display);
        attributes.push({ member, display });
      }

      resolved.push({ join, attributes, aliases });
    }

    if (needsAlias) {
      const capabilities = await this.capabilities();
      if (capabilities?.supportsJoinAlias !== true) {
        throw new ProtocolError(
          'unsupported_expression',
          'This engine cannot disambiguate joined attributes with duplicate names: it ' +
            'does not advertise capabilities.supportsJoinAlias. Rename the duplicate ' +
            'attribute in the model, or use an engine that supports join output aliases.',
          'capabilities.supportsJoinAlias',
        );
      }
    }

    return resolved;
  }

  /**
   * Columns of the dataset, including any joined attributes.
   *
   * `describe` cannot list the attributes: they are members of the attribute cube's
   * measure dimension, so they do not exist as columns anywhere until a join
   * requests them. They are therefore synthesised from the join configuration,
   * which keeps them visible in the data pane and draggable like any other field.
   */
  async schema(): Promise<ColumnSchema[]> {
    const catalog = await this.ensureCatalog();
    const base = await this.baseColumns(catalog);

    // Calculated fields defined on this dataset are unknown to the engine's
    // catalog, so they are appended regardless of whether a join is attached.
    const calculated = [...this.calculatedColumns.values()];

    if (this.joins.length === 0) return [...base, ...calculated];

    const joins = await this.resolveJoins(catalog, base);
    const attributes: ColumnSchema[] = [];
    for (const resolved of joins) {
      for (const attribute of resolved.attributes) {
        attributes.push({
          // Attributes are text and never measures — the engine refuses to aggregate
          // them and keeps them out of measureNames. `name` is the resolved OUTPUT
          // name (possibly qualified); identity stays (cube, member).
          name: attribute.display,
          label: attribute.display,
          dataType: 'string' as const,
          logicalType: 'string' as const,
          semanticType: 'nominal' as const,
          kind: 'dimension' as const,
          role: 'discrete' as const,
          nullCount: 0,
          cardinality: 0,
          sampleValues: [],
          min: null,
          max: null,
          isInteger: false,
          // Marks these as arriving through a join, so the UI can explain why the
          // field needs its key dimension in the view.
          joinedVia: resolved.join.using,
        });
      }
    }

    return [...base, ...attributes, ...calculated];
  }

  async rowCount(): Promise<number> {
    const catalog = await this.ensureCatalog();
    return catalog.rowCount;
  }

  async sample(limit: number, offset = 0): Promise<SampleResponse> {
    const response = await this.transport.sample({
      dataset: this.id,
      limit: await this.clampToEngineLimit(limit),
      offset,
    });
    return response;
  }

  /**
   * The engine's own row cap, applied to a requested limit.
   *
   * Asking for more than the engine will return is not an error it reports
   * usefully: the request is simply capped. Clamping here keeps the request honest
   * and makes a truncated sample explainable instead of mysterious.
   */
  private async clampToEngineLimit(limit: number): Promise<number> {
    const capabilities = await this.capabilitiesSafe();
    const maxRows = capabilities?.maxRows;
    if (typeof maxRows !== 'number' || !Number.isFinite(maxRows) || maxRows <= 0) return limit;
    return Math.min(limit, maxRows);
  }

  /** `capabilities()` that treats a failure as "not reported" rather than throwing. */
  private async capabilitiesSafe(): Promise<Capabilities | null> {
    try {
      return await this.capabilities();
    } catch {
      return null;
    }
  }

  async query(spec: QuerySpec): Promise<QueryResult> {
    const { executeQuery } = await import('../core/engine.js');
    const capabilities = await this.capabilities();

    const request = specToRequest(this.id, spec);
    if (typeof request.limit === 'number') {
      // The engine will cap this anyway; clamping locally means the request says
      // what will actually happen, and a caller can trust `truncated` if it reads it.
      request.limit = await this.clampToEngineLimit(request.limit);
    }

    /*
     * Only joins whose attributes are actually used by this query travel.
     *
     * The engine requires every conformed key to be projected whenever its join
     * is sent. Sending all configured joins would therefore make an ordinary
     * chart fail merely because the data source has an attribute join somewhere
     * (the reported `month_key is not projected`). A join is needed exactly when
     * one of its attributes is on a shelf; the grouping translator then projects
     * the key and returns that join.
     */
    const usedJoins = await this.resolveAttributeGrouping(request);
    if (usedJoins.length > 0) {
      if (!capabilities?.supportsJoin) {
        throw new ProtocolError(
          'unsupported_expression',
          'This engine does not support joins, so the attached attributes cannot be retrieved.',
          'capabilities.supportsJoin is false or absent',
        );
      }
      if (usedJoins.length === 1) {
        request.join = usedJoins[0];
      } else {
        const maxJoins = capabilities.maxJoins ?? 1;
        if (maxJoins < usedJoins.length) {
          throw new ProtocolError(
            'unsupported_expression',
            `This engine accepts at most ${maxJoins} attribute join(s), but ${usedJoins.length} are needed.`,
            'capabilities.maxJoins',
          );
        }
        request.joins = usedJoins;
      }
    }

    // Attach the formulas for any calculated field the query references. Without
    // this the engine receives a field name it has never been told about, and
    // the expression AST the protocol carries would be pointless.
    const referenced = [
      ...request.groupBy.map((d) => d.name),
      ...request.measures.map((m) => m.name),
    ];
    const expressions: Record<string, AstNode> = {};
    for (const field of referenced) {
      const formula = this.formulas.get(field);
      if (!formula) continue;
      try {
        expressions[field] = formulaAst(formula);
      } catch {
        // An unparseable stored formula is a bug elsewhere; leaving it out lets
        // the engine report the unknown field instead of guessing here.
      }
    }
    if (Object.keys(expressions).length > 0) request.expressions = expressions;

    /*
     * A calculated measure travels as `{ name, expr }`, not `{ name, aggregation }`.
     *
     * There is no column for the engine to aggregate — the formula already
     * contains its own aggregates (SUM([Profit]) / SUM([Sales])). Sending an
     * aggregation would have the engine look for a column named after the
     * formula, which is exactly the "unknown field" the protocol warns about.
     */
    request.measures = request.measures.map((measure) => {
      const expr = expressions[measure.name];
      return expr ? { name: measure.name, expr } : measure;
    });

    // A client-side LOD fallback is required, not optional: an engine that does
    // not implement LOD semantics must not be asked to evaluate one, because it
    // will return plausible wrong numbers rather than an error. Where the engine
    // cannot help, the client computes it — which needs the rows.
    const needsLodLocally = !capabilities?.supportsLod && requestContainsLod(request);

    if (needsLodLocally) {
      const table = await this.materializeTable();
      return executeQuery(table, spec);
    }

    /*
     * Temporal bucketing is now feature-detectable (contract §11.1, resolved):
     * when the engine advertises `dateParts` and the requested level is valid for
     * the column's declared granularity, send `datePart` and let the engine group.
     * Only when that cannot be pushed do we fall back to materialising the rows and
     * truncating locally — the old behaviour, still required for an older engine,
     * an absent capability, a non-date column or a level finer than the model
     * allows.
     */
    const bucketingFields = spec.fields.filter(
      (field) => field.kind === 'dimension' && field.datePart !== undefined,
    );
    let pushDateBucketing = false;
    if (bucketingFields.length > 0) {
      const catalog = await this.ensureCatalog();
      pushDateBucketing = bucketingFields.every((field) =>
        this.canPushDatePart(field.name, field.datePart!, capabilities, catalog),
      );
    }
    if (bucketingFields.length > 0 && !pushDateBucketing) {
      const catalog = await this.ensureCatalog();
      if (catalog.measureDimension && !catalog.isAttributeTable) {
        /*
         * A measure-dimension cube cannot be rebuilt from `sample`: the wire's
         * sample carries the measure column's VALUE per stored cell, not which
         * member it belongs to (contract §4.1), so a local re-aggregation has no
         * `Sales`/`Profit` column and returns null for every measure. Push the
         * same grouping at the stored granularity and roll the buckets up instead.
         */
        return this.queryWithLocalDateBuckets(spec, capabilities, request);
      }
      const table = await this.materializeTable();
      return executeQuery(table, spec);
    }

    /*
     * Refuse a filter operator this engine does not implement, before it goes on
     * the wire.
     *
     * The UI hides unsupported operators, but that is presentation, not the
     * contract: a workbook can be saved against one engine and opened against
     * another, and `/api/query` is reachable directly. `unsupported_filter` is the
     * caller's mistake, so it must stay distinguishable from an engine fault.
     *
     * Reports can be per SCOPE: dimension filters prune rows before grouping, while
     * measure filters compare aggregated values after it, and an engine may support
     * one and not the other. Contract v1 §11.3 keeps `filterOperators` GLOBAL-ONLY
     * and refuses every measure-scope filter, so a scope that is absent from a
     * present `filterOperatorsByScope` must NOT inherit the global list for
     * measure scope: doing that turned client-side validation into a guaranteed
     * 400. Measure scope is therefore closed unless the report names a measure
     * list explicitly; dimension scope still falls back to the global list.
     *
     * The LOD and date-bucketing fallbacks above deliberately run BEFORE this
     * check: those paths evaluate the filters with the local engine, whose
     * capability list is not the remote one.
     */
    const operatorsForScope = (
      scope: 'dimension' | 'measure',
    ): Filter['operator'][] | null => {
      // Nothing was reported: do not invent a gate. (A local/absent-capability
      // engine still gets the benefit of the doubt; the UI behaves the same way.)
      if (!capabilities) return null;
      const byScope = capabilities.filterOperatorsByScope;
      const scoped = byScope?.[scope];
      if (scope === 'measure') {
        // Explicit list — including explicit empty — is the report; otherwise
        // measure scope is unsupported under contract v1 §11.3.
        return Array.isArray(scoped) ? scoped : [];
      }
      if (Array.isArray(scoped) && scoped.length > 0) return scoped;
      // An ABSENT global list is "not reported" (do not gate, as previously);
      // an empty one is a report that nothing is implemented.
      if (!Array.isArray(capabilities.filterOperators)) return null;
      return capabilities.filterOperators;
    };

    const catalog = await this.ensureCatalog();
    const dateFields = new Set(
      catalog.columns
        .filter((column) => column.dataType === 'date' || column.dataType === 'datetime')
        .map((column) => column.name),
    );
    // Date-range verbs are a separate capability: `filterOperators` stays
    // `in`/`equals`/`notEquals` on this engine, so they are allowed only on a
    // date-typed dimension when the engine reports §5.4 support.
    const dateRangeOperators = new Set<Filter['operator']>([
      'gt',
      'gte',
      'lt',
      'lte',
      'between',
    ]);

    const unsupportedByScope = new Map<string, { field: string; operator: string }[]>();
    for (const filter of request.filters) {
      if (
        filter.scope === 'dimension' &&
        capabilities?.supportsDateRangeFilters === true &&
        dateRangeOperators.has(filter.operator) &&
        dateFields.has(filter.field)
      ) {
        continue;
      }
      const implemented = operatorsForScope(filter.scope);
      if (!implemented) continue;
      if (implemented.includes(filter.operator)) continue;
      const bucket = unsupportedByScope.get(filter.scope) ?? [];
      bucket.push({ field: filter.field, operator: filter.operator });
      unsupportedByScope.set(filter.scope, bucket);
    }

    if (unsupportedByScope.size > 0) {
      const named: string[] = [];
      const details: string[] = [];
      for (const [scope, filters] of unsupportedByScope) {
        named.push(
          filters.map((entry) => `"${entry.operator}" on "${entry.field}" (${scope} scope)`).join(', '),
        );
        const implemented = operatorsForScope(scope as 'dimension' | 'measure') ?? [];
        details.push(`for ${scope} filters: ${implemented.join(', ') || 'none'}`);
      }
      throw new ProtocolError(
        'unsupported_filter',
        `This engine does not implement ${named.join(', ')}. It implements ` +
          `${details.join('; ')}.`,
        unsupportedByScope.size === 1 && unsupportedByScope.has('measure')
          ? 'capabilities.filterOperatorsByScope.measure'
          : 'capabilities.filterOperators',
      );
    }

    validateQueryRequest(request);
    const response = await this.transport.query(request);
    const { toQueryResult } = await import('../core/protocol.js');
    const result = toQueryResult(response);
    if (request.measures.length === 0 && catalog.measureDimension && !catalog.isAttributeTable) {
      // Contract §11.8: a dimension-only query on a measure-dimension cube
      // repeats each group once per measure member. The repetition is storage
      // noise, not distinct data; collapse identical rows before the UI sees
      // them. Callers that need the raw shape can use the engine directly.
      return collapseDuplicateRows(result);
    }
    return result;
  }

  async domain(field: string, limit = 1000): Promise<unknown[]> {
    // A calculated field is not a column on the engine, so it has no enumerable
    // domain — asking would come back as "unknown field". A filter over one is a
    // measure-scoped range or top-N filter, which needs no value list.
    if (this.formulas.has(field)) return [];

    // Numeric and temporal fields are filtered by RANGE, not enumerated. This is
    // a client-side convention rather than an engine limitation, so it is
    // enforced here rather than delegated — otherwise a remote backend happily
    // returns a thousand distinct order amounts for a numeric filter control.
    if (await this.isRangeField(field)) return [];

    /*
     * An engine that says it cannot return a domain inline gets no `domainFor`:
     * sending it anyway is a request known to be ignored, and the empty answer then
     * looks like "this field has no values". A bounded sample is a worse distinct
     * path but it is a real one.
     */
    const capabilities = await this.capabilitiesSafe();
    if (capabilities?.supportsInlineDomain === false) {
      return this.domainFromSample(field, limit);
    }

    // A domain read is a one-dimension, zero-measure query — the engine's own
    // distinct-value path rather than a scan-and-dedupe in the client.
    const response = await this.transport.query({
      dataset: this.id,
      protocolVersion: PROTOCOL_VERSION,
      groupBy: [{ name: field }],
      measures: [],
      filters: [],
      limit: await this.clampToEngineLimit(limit),
      domainFor: [field],
    });
    return response.domain[field] ?? [];
  }

  /**
   * Distinct values from a bounded sample, for an engine with no inline domain.
   *
   * The sample is a prefix of the data, not a scan, so a value that only appears
   * late can be missed. That is why the engine's own distinct path is preferred
   * when offered; this is the fallback that keeps a filter dialog usable rather
   * than empty.
   */
  private async domainFromSample(field: string, limit: number): Promise<unknown[]> {
    const sample = await this.transport.sample({
      dataset: this.id,
      limit: await this.clampToEngineLimit(Math.max(limit, 1000)),
    });
    const index = sample.columns.indexOf(field);
    if (index < 0) return [];

    const seen = new Set<string>();
    const values: unknown[] = [];
    for (const row of sample.rows) {
      const value = row[index];
      if (value === null || value === undefined) continue;
      const key = String(value);
      if (seen.has(key)) continue;
      seen.add(key);
      values.push(value);
      if (values.length >= limit) break;
    }
    return values;
  }

  /** True when the field should be range-filtered rather than enumerated. */
  private async isRangeField(field: string): Promise<boolean> {
    const catalog = await this.ensureCatalog();
    const column = catalog.columns.find((c) => c.name === field);
    if (!column) return false;
    return column.dataType === 'number' || column.dataType === 'date';
  }

  async capabilities(): Promise<Capabilities | null> {
    if (!this.caps) this.caps = await this.transport.capabilities();
    return this.caps;
  }

  /**
   * Date bucketing for a measure-dimension cube when the engine cannot group by a
   * date level itself.
   *
   * `materializeTable()` is the fallback for ordinary cubes, but it cannot
   * reconstruct a measure cube: contract §4.1 says a measure-dimension column in
   * `sample` carries the stored VALUE, not the member name, so there is no
   * `Sales`/`Profit` column for a local aggregation to read and every measure
   * comes back null. (That was the live "date buckets with null measures" report;
   * a copy of the same engine with the date role pushed the grouping down and was
   * correct, which is why it looked engine-side.)
   *
   * Instead, ask the engine for the same grouping at the date column's stored
   * granularity and roll those groups up locally. Only distributive aggregations
   * can be honest about that; AVG/COUNTD/median and calculated measures are
   * refused rather than answered with a plausible wrong number.
   */
  private async queryWithLocalDateBuckets(
    spec: QuerySpec,
    capabilities: Capabilities | null,
    request: QueryRequest,
  ): Promise<QueryResult> {
    const { executeQuery } = await import('../core/engine.js');
    const { buildTableFromRows } = await import('../core/table.js');

    const dateFields = spec.fields
      .filter((field) => field.kind === 'dimension' && field.datePart !== undefined)
      .map((field) => field.name);

    for (const measure of request.measures) {
      if (measure.expr) {
        throw new ProtocolError(
          'unsupported_expression',
          `"${measure.name}" is a calculated measure, which cannot be re-aggregated from ` +
            'groups. Assign the date role to the date column in the model so the engine can ' +
            'group by the date level itself, or remove the date level.',
          'capabilities.dateParts',
        );
      }
      const aggregation = measure.aggregation ?? 'SUM';
      if (!['SUM', 'COUNT', 'MIN', 'MAX'].includes(aggregation)) {
        throw new ProtocolError(
          'unsupported_expression',
          `${aggregation} cannot be recomputed from groups at the stored date granularity, so ` +
            'the date level is refused rather than charted as a wrong number. Assign the date ' +
            'role to the date column in the model so the engine can group by it.',
          'capabilities.dateParts',
        );
      }
    }
    for (const dimension of request.groupBy) {
      if (this.formulas.has(dimension.name)) {
        throw new ProtocolError(
          'unsupported_expression',
          `"${dimension.name}" is a calculated field, so the date level cannot be computed ` +
            'client-side. Assign the date role to the date column in the model instead.',
          'capabilities.dateParts',
        );
      }
    }
    for (const filter of request.filters) {
      if (this.formulas.has(filter.field)) {
        throw new ProtocolError(
          'unsupported_expression',
          `The filter on "${filter.field}" uses a calculated field, so the date level cannot ` +
            'be computed client-side.',
          'capabilities.dateParts',
        );
      }
    }

    const engineMaxRows =
      typeof capabilities?.maxRows === 'number' && capabilities.maxRows > 0
        ? capabilities.maxRows
        : 100_000;
    const pushed: QueryRequest = {
      ...request,
      groupBy: dedupeDimensions(request.groupBy),
      limit: engineMaxRows,
    };
    // The final ordering and limit are applied by the local query over the buckets.
    delete pushed.orderBy;
    delete pushed.domainFor;

    const response = await this.transport.query(pushed);
    if (response.truncated) {
      throw new ProtocolError(
        'row_limit',
        `The engine returned at most ${engineMaxRows.toLocaleString()} grouped rows, and this ` +
          'date level needs more to recompute its buckets. Assign the date role to the date ' +
          'column in the model so the engine can group by it.',
        'capabilities.maxRows',
      );
    }

    const missing = dateFields.filter((field) => !response.columns.includes(field));
    if (missing.length > 0) {
      throw new ProtocolError(
        'unsupported_expression',
        `The engine did not return ${missing.map((field) => `"${field}"`).join(', ')}, so the ` +
          'date level cannot be recomputed client-side.',
        'capabilities.dateParts',
      );
    }
    const dateIndexes = new Set(
      dateFields.map((field) => response.columns.indexOf(field)).filter((index) => index >= 0),
    );

    const rows = response.rows.map((row) =>
      row.map((cell, index) => {
        if (cell === null || cell === undefined) return '';
        if (dateIndexes.has(index)) {
          const canonical = canonicalDateKey(String(cell));
          if (!canonical) {
            throw new ProtocolError(
              'unsupported_expression',
              `The stored date value "${String(cell)}" is not a recognised date key, so the ` +
                'date level cannot be computed client-side. Assign the date role in the model.',
              'capabilities.dateParts',
            );
          }
          return canonical;
        }
        return String(cell);
      }),
    );

    const table = buildTableFromRows(response.columns, rows, { name: this.name });
    return executeQuery(table, spec);
  }

  /**
   * Pulls the whole dataset into a local table.
   *
   * This is a deliberate escape hatch for the cases that genuinely need row
   * access — client-side LOD fallback, and row-level calculated fields when the
   * engine cannot evaluate expressions. It is bounded by `maxRows` so a
   * misconfiguration cannot try to pull a billion rows into Node.
   *
   * Prefer pushdown. Treat this as the fallback, and surface it when it happens
   * so a slow view is explicable rather than mysterious.
   */
  async materializeTable(maxRows = 500_000): Promise<DataTable> {
    const { buildTableFromRows } = await import('../core/table.js');

    /*
     * Respect the engine's own cap, and refuse to return a partial table.
     *
     * This is the escape hatch for row access (client-side LOD, row-level
     * formulas). An LOD computed over a truncated table returns plausible numbers
     * that are NOT the answer, and nothing downstream can tell. So a truncated
     * materialisation is an explicit error, not a smaller table.
     */
    const capabilities = await this.capabilitiesSafe();
    const engineMaxRows = capabilities?.maxRows;
    const requested =
      typeof engineMaxRows === 'number' && Number.isFinite(engineMaxRows) && engineMaxRows > 0
        ? Math.min(maxRows, engineMaxRows)
        : maxRows;

    const response = await this.transport.sample({ dataset: this.id, limit: requested });
    if (response.rowCount > response.rows.length) {
      throw new ProtocolError(
        'row_limit',
        `This engine can return at most ${requested.toLocaleString()} rows, and this ` +
          `dataset has ${response.rowCount.toLocaleString()}. Computing this view ` +
          'client-side over a partial table would produce wrong numbers, so it is ' +
          'not attempted.',
        'capabilities.maxRows',
      );
    }

    return buildTableFromRows(response.columns, response.rows.map((r) => r.map(String)), {
      name: this.name,
    });
  }
}

/**
 * Collapses duplicate output rows while keeping the original column order.
 *
 * Used for §11.8: a dimension-only query against a measure-dimension cube
 * repeats each group once per measure. The duplicated rows are storage noise,
 * not distinct members; showing them as a table would make 24 states look like
 * 96. Values are serialised for equality because dates are objects on the wire.
 */
function collapseDuplicateRows(result: QueryResult): QueryResult {
  const { table } = result;
  if (table.rowCount < 2) return result;

  const seen = new Set<string>();
  const keep: number[] = [];
  for (let row = 0; row < table.rowCount; row += 1) {
    const key = JSON.stringify(table.columns.map((column) => column[row]));
    if (seen.has(key)) continue;
    seen.add(key);
    keep.push(row);
  }
  if (keep.length === table.rowCount) return result;

  return {
    ...result,
    table: {
      ...table,
      rowCount: keep.length,
      columns: table.columns.map((column) => keep.map((index) => column[index])),
    },
  };
}

/**
 * Groups a request by each column once, without any `datePart`.
 *
 * The pushed date-level fallback groups at the stored granularity, so two spec
 * dimensions that differ only by level would address the same column twice and
 * the engine refuses a repeated grouping name.
 */
function dedupeDimensions(dimensions: DimensionRef[]): DimensionRef[] {
  const seen = new Set<string>();
  const unique: DimensionRef[] = [];
  for (const dimension of dimensions) {
    if (seen.has(dimension.name)) continue;
    seen.add(dimension.name);
    unique.push({ name: dimension.name });
  }
  return unique;
}

/**
 * Canonicalises a stored date member to an ISO day.
 *
 * A date column's finest stored level may be a year, quarter or month key
 * (contract §3.2), and the local table parser only recognises full dates. The
 * level's truncation then happens in the local engine from a real `Date`.
 */
function canonicalDateKey(raw: string): string | null {
  const text = raw.trim();
  if (!text) return null;
  if (/^\d{4}-\d{2}-\d{2}(?:[T ].*)?$/.test(text)) return text;
  const month = /^(\d{4})-(\d{2})$/.exec(text);
  if (month) return `${month[1]}-${month[2]}-01`;
  const quarter = /^(\d{4})-Q([1-4])$/i.exec(text);
  if (quarter) {
    const startMonth = (Number(quarter[2]) - 1) * 3 + 1;
    return `${quarter[1]}-${String(startMonth).padStart(2, '0')}-01`;
  }
  const year = /^(\d{4})$/.exec(text);
  if (year) return `${year[1]}-01-01`;
  return null;
}

/** Maps an engine-reported column to the client's schema shape. */
export function engineColumnToSchema(column: EngineColumn): ColumnSchema {
  // `suggestedKind` is a hint only. The client's own heuristics win, because
  // deciding that "Postal Code" is not summable is presentation policy, not a
  // storage fact — and it must not differ per backend.
  const kind = column.suggestedKind ?? 'dimension';
  // Plateau's renderer has one temporal storage type; keep a datetime's
  // `logicalType` for presentation while it behaves as a date.
  const dataType = column.dataType === 'datetime' ? 'date' : column.dataType;
  return {
    name: column.name,
    label: column.name,
    dataType,
    logicalType:
      column.dataType === 'datetime'
        ? 'datetime'
        : column.logicalType ?? inferLogicalType(column.dataType),
    semanticType:
      dataType === 'number' ? 'quantitative' : dataType === 'date' ? 'temporal' : 'nominal',
    kind,
    role: kind === 'measure' ? 'continuous' : 'discrete',
    nullCount: column.notNull ? 0 : 0,
    cardinality: column.cardinality ?? 0,
    sampleValues: [],
    min: typeof column.min === 'number' ? column.min : null,
    max: typeof column.max === 'number' ? column.max : null,
    isInteger: column.logicalType === 'integer',
    // Date-typed columns carry the finest stored level (contract §3.2); absent
    // means `day` on a date column and is omitted everywhere else.
    ...(dataType === 'date' ? { dateGranularity: column.granularity ?? 'day' } : {}),
  };
}

function inferLogicalType(dataType: EngineColumn['dataType']): ColumnSchema['logicalType'] {
  switch (dataType) {
    case 'number':
      return 'real';
    case 'date':
      return 'date';
    case 'boolean':
      return 'boolean';
    default:
      return 'string';
  }
}

// ------------------------------------------------- spec -> request mapping ---

/**
 * Client-side pill labels for aggregations.
 *
 * `spec.sort.field` arrives as a CLIENT output label ("Sum of Sales", "Average
 * of Profit"), because the browser uses that name to look up the rendered column.
 * The engine, by contrast, names an aggregated column after the measure itself
 * ("Sales", "Profit"). The two vocabularies must not be mixed on the wire; doing
 * so produced `orderBy names unknown output column 'Sum of Sales'`.
 *
 * Kept here rather than importing the web module: this translator is the seam
 * between the client and the protocol, so it owns the mapping.
 */
const CLIENT_AGGREGATION_LABELS: Record<string, string> = {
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

/** The client's output-column name for a query field. */
function clientOutputName(field: QuerySpec['fields'][number]): string {
  if (field.kind === 'dimension') return field.name;
  const aggregation = field.aggregation ?? 'SUM';
  return `${CLIENT_AGGREGATION_LABELS[aggregation] ?? aggregation} of ${field.name}`;
}

/**
 * Translates the client's query spec into a protocol request.
 *
 * This is the ONLY place the two vocabularies meet. Keeping it in one function
 * means the protocol can evolve without touching the engine or the renderer.
 */
export function specToRequest(datasetId: string, spec: QuerySpec): QueryRequest {
  const groupBy: DimensionRef[] = [];
  const measures: MeasureRef[] = [];
  const expressions: Record<string, AstNode> = {};

  for (const field of spec.fields) {
    if (field.kind === 'dimension') {
      groupBy.push({ name: field.name, datePart: field.datePart });
    } else {
      measures.push({ name: field.name, aggregation: field.aggregation });
    }
  }

  const request: QueryRequest = {
    dataset: datasetId,
    protocolVersion: PROTOCOL_VERSION,
    groupBy,
    measures,
    filters: spec.filters ?? [],
    limit: spec.limit,
  };

  if (spec.sort) {
    /*
     * The engine has no "Sum of Sales" output column: the result column is the
     * measure name and `measureLabels` carries the human label separately. Map
     * the client's pill label back to the field it came from before sending the
     * ORDER BY. Accept a raw field name too, so callers that already send the
     * engine vocabulary keep working.
     */
    const sortedField = spec.fields.find(
      (field) => clientOutputName(field) === spec.sort?.field || field.name === spec.sort?.field,
    );
    request.orderBy = {
      output: sortedField?.name ?? spec.sort.field,
      direction: spec.sort.direction,
    };
  }
  if (Object.keys(expressions).length > 0) {
    request.expressions = expressions;
  }
  return request;
}

/**
 * True when a request needs LOD semantics the engine has said it cannot provide.
 *
 * Detection is deliberately pessimistic and transitive. A formula such as
 * `MAX([RegionTotal])` contains no LOD textually, but `[RegionTotal]` may be an
 * LOD — so every referenced calculated field's own formula is parsed and walked
 * as well. Missing a transitive LOD would mean asking the engine to compute
 * something it cannot, which yields a plausible wrong number rather than an
 * error: the failure mode this whole check exists to prevent.
 *
 * Anything that fails to parse also counts as "handle it locally". Refusing to
 * delegate is always safe; delegating wrongly is not.
 */
function requestContainsLod(request: QueryRequest): boolean {
  const walk = (node: AstNode): boolean => {
    switch (node.type) {
      case 'lod':
        return true;
      case 'unary':
        return walk(node.operand);
      case 'binary':
        return walk(node.left) || walk(node.right);
      case 'call':
        return node.args.some(walk);
      case 'if':
        return (
          node.branches.some((b) => walk(b.condition) || walk(b.result)) ||
          // `otherwise` is null when an IF/CASE has no ELSE. Walking it blindly
          // crashed every query using such a formula with
          // "Cannot read properties of null (reading 'type')".
          (node.otherwise ? walk(node.otherwise) : false)
        );
      default:
        return false;
    }
  };

  /** Follows a formula's references through other calculated fields. */
  const containsLodTransitively = (
    node: AstNode,
    visited: Set<string>,
  ): boolean => {
    if (walk(node)) return true;

    const references = new Set<string>();
    collectReferences(node, references);
    for (const name of references) {
      if (visited.has(name)) continue;
      visited.add(name);
      const formula = request.expressions?.[name];
      if (!formula) continue;
      if (containsLodTransitively(formula, visited)) return true;
    }
    return false;
  };

  for (const expression of Object.values(request.expressions ?? {})) {
    if (containsLodTransitively(expression, new Set())) return true;
  }
  return false;
}

/** Collects every field name an AST references. */
function collectReferences(node: AstNode, out: Set<string>): void {
  switch (node.type) {
    case 'field':
      out.add(node.name);
      break;
    case 'unary':
      collectReferences(node.operand, out);
      break;
    case 'binary':
      collectReferences(node.left, out);
      collectReferences(node.right, out);
      break;
    case 'call':
      node.args.forEach((arg) => collectReferences(arg, out));
      break;
    case 'if':
      node.branches.forEach((branch) => {
        collectReferences(branch.condition, out);
        collectReferences(branch.result, out);
      });
      if (node.otherwise) collectReferences(node.otherwise as AstNode, out);
      break;
    default:
      break;
  }
}
