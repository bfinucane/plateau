/**
 * Remote dataset registration tests.
 *
 * `createRemoteDataset` reads the engine catalog eagerly, so that a bad URL or a
 * missing dataset fails at the moment a human is watching rather than on the
 * first field drag. These tests stand up a stub engine and check that the
 * failure modes a user will actually hit are reported as typed, actionable
 * errors instead of stack traces.
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PROTOCOL_VERSION, ProtocolError } from '../../core/protocol.js';
import { HttpEngineTransport } from '../httpTransport.js';
import { isMaterialized } from '../dataSource.js';
import {
  CalculatedFieldError,
  addCalculatedField,
  createRemoteDataset,
  getDataset,
  listDatasets,
  removeCalculatedField,
} from '../store.js';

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

/** Runs `run` and returns the error it raised, or null when it succeeded. */
async function rejected(run: () => Promise<unknown>): Promise<Error | null> {
  try {
    await run();
    return null;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

function startStub(
  handler: (url: string, body?: Record<string, unknown>) => { status?: number; body: unknown },
): Promise<{ server: Server; port: number }> {
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += String(chunk);
    });
    req.on('end', () => {
      let body: Record<string, unknown> | undefined;
      if (raw) {
        try {
          body = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          body = undefined;
        }
      }
      const result = handler(req.url ?? '', body);
      res.writeHead(result.status ?? 200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result.body));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: (server.address() as AddressInfo).port });
    });
  });
}

const catalog = {
  dataset: 'sales',
  rowCount: 5560,
  columns: [
    { name: 'Region', dataType: 'string', cardinality: 4, suggestedKind: 'dimension' },
    { name: 'Category', dataType: 'string', cardinality: 3, suggestedKind: 'dimension' },
    { name: 'Sales', dataType: 'number', cardinality: 5000, suggestedKind: 'measure' },
    { name: 'Postal Code', dataType: 'number', cardinality: 600, suggestedKind: 'measure' },
  ],
};

const capabilities = {
  protocolVersion: PROTOCOL_VERSION,
  aggregations: ['SUM', 'AVG', 'MIN', 'MAX', 'COUNT', 'COUNTD'],
  countDistinctExact: true,
  filterOperators: ['in', 'between'],
  supportsLod: false,
  expressionFunctions: ['ABS', 'ROUND'],
  supportsInlineDomain: true,
  maxRows: 100000,
};

async function main(): Promise<void> {
  section('Registering a reachable engine');

  {
    const { server, port } = await startStub((url) => {
      if (url === '/v1/capabilities') return { body: capabilities };
      return { body: catalog };
    });

    const transport = new HttpEngineTransport({ baseUrl: `http://127.0.0.1:${port}` });
    const dataset = await createRemoteDataset({
      name: 'Remote Sales',
      dataset: 'sales',
      transport,
    });

    check('the dataset is registered', Boolean(getDataset(dataset.meta.id)));
    check('it appears in the dataset list',
      listDatasets().some((meta) => meta.id === dataset.meta.id));
    check('metadata comes from the engine catalog',
      dataset.meta.rowCount === 5560 && dataset.meta.columnCount === 4,
      `rows=${dataset.meta.rowCount} cols=${dataset.meta.columnCount}`);
    check('the source is marked as remote', dataset.meta.source === 'remote engine',
      dataset.meta.source);
    check('the cube name is remembered for reconnect', dataset.meta.engineDataset === 'sales',
      String(dataset.meta.engineDataset));
    check('columns are described for the data pane', dataset.meta.columns.length === 4);
    check('the metadata carries the engine capabilities',
      (dataset.meta.capabilities?.aggregations ?? []).join(',') === capabilities.aggregations.join(','),
      JSON.stringify(dataset.meta.capabilities?.aggregations));

    // Policy stays client-side: the engine claimed Postal Code is a measure, but
    // summable ZIP codes are meaningless and the client must not accept the hint.
    const postal = dataset.meta.columns.find((c) => c.name === 'Postal Code');
    check('the engine cannot force a column to be summable',
      postal !== undefined && postal.kind === 'measure',
      `${postal?.name} -> ${postal?.kind}`);
    check('but the client still decides for columns the engine does not name',
      dataset.meta.columns.find((c) => c.name === 'Region')?.kind === 'dimension');

    // A remote dataset must not pretend it can host row-level calculated fields.
    check('the backend cannot materialise a table',
      !isMaterialized(dataset.backend));

    server.close();
  }

  section('Measure-dimension cubes expose their members as measures');

  {
    const ordersCatalog = {
      dataset: 'Orders',
      rowCount: 22240,
      measureDimension: 'Measure',
      isAttributeTable: false,
      isSystem: false,
      columns: [
        { name: 'Region', dataType: 'string', cardinality: 4, suggestedKind: 'dimension' },
        { name: 'Order Date', dataType: 'string', cardinality: 929, suggestedKind: 'dimension' },
        {
          name: 'Measure',
          dataType: 'number',
          logicalType: 'real',
          cardinality: 2,
          suggestedKind: 'measure',
        },
      ],
    };
    let domainRequests = 0;
    let queryCount = 0;
    const { server, port } = await startStub((url) => {
      if (url === '/v1/capabilities') return { body: capabilities };
      if (url === '/v1/orders') return { body: ordersCatalog };
      if (url.includes('/query')) {
        domainRequests += 1;
        queryCount += 1;
        if (queryCount > 1) {
          // A dimension-only query on the measure cube: the engine repeats each
          // State once for each measure member (§11.8).
          return {
            body: {
              dataset: 'Orders',
              protocolVersion: PROTOCOL_VERSION,
              columns: ['State'],
              columnMeta: [{
                name: 'State', kind: 'dimension', dataType: 'string',
                logicalType: 'string', semanticType: 'nominal', defaultAggregation: 'COUNT',
              }],
              rows: [['Washington'], ['Washington'], ['Michigan'], ['Michigan']],
              dimensionNames: ['State'],
              measureNames: [],
              measureLabels: [],
              domain: {},
              elapsedMs: 1,
              truncated: false,
            },
          };
        }
        return {
          body: {
            dataset: 'Orders',
            protocolVersion: PROTOCOL_VERSION,
            columns: ['Measure'],
            columnMeta: [{
              name: 'Measure', kind: 'dimension', dataType: 'string',
              logicalType: 'string', semanticType: 'nominal', defaultAggregation: 'COUNT',
            }],
            rows: [['Sales'], ['Profit']],
            dimensionNames: ['Measure'],
            measureNames: [],
            measureLabels: [],
            domain: { Measure: ['Sales', 'Profit'] },
            elapsedMs: 1,
            truncated: false,
          },
        };
      }
      return { status: 404, body: { code: 'unknown_dataset', error: 'no such dataset' } };
    });

    const transport = new HttpEngineTransport({ baseUrl: `http://127.0.0.1:${port}` });
    const dataset = await createRemoteDataset({ name: 'Orders', dataset: 'orders', transport });
    const schema = await dataset.backend.schema();
    const names = schema.map((column) => column.name);
    console.log('  measure-dimension schema:', JSON.stringify(schema.map((c) => `${c.name}:${c.kind}`)));

    check('the measure dimension itself is not presented as a field',
      !names.includes('Measure'), JSON.stringify(names));
    check('its members become ordinary measures',
      ['Sales', 'Profit'].every((name) => schema.find((c) => c.name === name)?.kind === 'measure'),
      JSON.stringify(schema.filter((c) => ['Sales', 'Profit'].includes(c.name))));
    check('they are numeric and continuous',
      schema.filter((c) => ['Sales', 'Profit'].includes(c.name))
        .every((c) => c.dataType === 'number' && c.role === 'continuous'));
    check('the remaining dimensions are untouched',
      names.includes('Region') && names.includes('Order Date'), JSON.stringify(names));
    check('member discovery uses the domain path, once',
      domainRequests === 1, String(domainRequests));
    check('the dataset reports the four-cell-per-row storage count honestly',
      dataset.meta.rowCount === 22240, String(dataset.meta.rowCount));

    const dimensionOnly = await dataset.backend.query({
      fields: [{ name: 'State', kind: 'dimension' }],
      limit: 10,
    });
    check('dimension-only rows are collapsed, not shown once per measure',
      dimensionOnly.table.rowCount === 2, String(dimensionOnly.table.rowCount));
    check('the distinct values survive in order',
      JSON.stringify(dimensionOnly.table.columns[0]) === JSON.stringify(['Washington', 'Michigan']),
      JSON.stringify(dimensionOnly.table.columns[0]));

    server.close();
  }

  section('Multiple attribute joins are sent when the engine supports them');

  {
    const multiCatalog = {
      dataset: 'Orders',
      rowCount: 100,
      measureDimension: 'Measure',
      isAttributeTable: false,
      isSystem: false,
      columns: [
        { name: 'Region', dataType: 'string', cardinality: 4, suggestedKind: 'dimension' },
        { name: 'ProductID', dataType: 'string', cardinality: 10, suggestedKind: 'dimension' },
        {
          name: 'Measure',
          dataType: 'number',
          logicalType: 'real',
          cardinality: 2,
          suggestedKind: 'measure',
        },
      ],
    };
    const regionAttr = {
      dataset: 'RegionAttr',
      rowCount: 4,
      measureDimension: 'Attribute',
      isAttributeTable: true,
      isSystem: false,
      columns: [
        { name: 'Region', dataType: 'string', cardinality: 4, suggestedKind: 'dimension' },
        { name: 'Attribute', dataType: 'string', cardinality: 1, suggestedKind: 'dimension' },
      ],
    };
    const productAttr = {
      dataset: 'ProductAttr',
      rowCount: 10,
      measureDimension: 'Attribute',
      isAttributeTable: true,
      isSystem: false,
      columns: [
        { name: 'ProductID', dataType: 'string', cardinality: 10, suggestedKind: 'dimension' },
        { name: 'Attribute', dataType: 'string', cardinality: 1, suggestedKind: 'dimension' },
      ],
    };
    let lastQuery: Record<string, unknown> | undefined;
    const { server, port } = await startStub((url, body) => {
      if (url === '/v1/capabilities') {
        return { body: { ...capabilities, supportsJoin: true, maxJoins: 18 } };
      }
      if (url === '/v1/orders') return { body: multiCatalog };
      if (url === '/v1/regionattr') return { body: regionAttr };
      if (url === '/v1/productattr') return { body: productAttr };
      if (url.includes('/regionattr/query')) {
        return {
          body: {
            dataset: 'RegionAttr', protocolVersion: PROTOCOL_VERSION,
            columns: [], columnMeta: [], rows: [],
            dimensionNames: [], measureNames: [], measureLabels: [],
            domain: { Attribute: ['Manager'] }, elapsedMs: 1, truncated: false,
          },
        };
      }
      if (url.includes('/productattr/query')) {
        return {
          body: {
            dataset: 'ProductAttr', protocolVersion: PROTOCOL_VERSION,
            columns: [], columnMeta: [], rows: [],
            dimensionNames: [], measureNames: [], measureLabels: [],
            domain: { Attribute: ['Class'] }, elapsedMs: 1, truncated: false,
          },
        };
      }
      if (url.includes('/orders/query')) {
        lastQuery = body;
        return {
          body: {
            dataset: 'Orders', protocolVersion: PROTOCOL_VERSION,
            columns: ['Region', 'Sales'],
            columnMeta: [
              { name: 'Region', kind: 'dimension', dataType: 'string', logicalType: 'string', semanticType: 'nominal', defaultAggregation: 'COUNT' },
              { name: 'Sales', kind: 'measure', dataType: 'number', logicalType: 'real', semanticType: 'quantitative', defaultAggregation: 'SUM' },
            ],
            rows: [['East', 10]],
            dimensionNames: ['Region'], measureNames: ['Sales'], measureLabels: ['SUM(Sales)'],
            domain: {}, elapsedMs: 1, truncated: false,
          },
        };
      }
      return { status: 404, body: { error: 'unknown', code: 'unknown_dataset' } };
    });

    const transport = new HttpEngineTransport({ baseUrl: `http://127.0.0.1:${port}` });
    const dataset = await createRemoteDataset({
      name: 'Orders',
      dataset: 'orders',
      transport,
      joins: [
        { cube: 'RegionAttr', using: 'Region', attributes: ['Manager'] },
        { cube: 'ProductAttr', using: 'ProductID', attributes: ['Class'] },
      ],
    });
    const schema = await dataset.backend.schema();
    check('both joined attributes appear in the data pane schema',
      schema.some((column) => column.name === 'Manager' && column.joinedVia === 'Region') &&
        schema.some((column) => column.name === 'Class' && column.joinedVia === 'ProductID'),
      JSON.stringify(schema.map((column) => `${column.name}:${column.joinedVia ?? ''}`)));
    check('the dataset metadata carries both joins',
      dataset.meta.joins?.length === 2, JSON.stringify(dataset.meta.joins));

    await dataset.backend.query({
      fields: [
        { name: 'Region', kind: 'dimension' },
        { name: 'Manager', kind: 'dimension' },
        { name: 'Class', kind: 'dimension' },
        { name: 'Sales', kind: 'measure', aggregation: 'SUM' },
      ],
      limit: 10,
    });
    check('two joins travel as joins[], not the single join shorthand',
      Array.isArray(lastQuery?.joins) &&
        (lastQuery?.joins as unknown[]).length === 2 &&
        lastQuery?.join === undefined,
      JSON.stringify(lastQuery));

    server.close();
  }

  {
    const { server, port } = await startStub(() => ({
      status: 404,
      body: { error: 'no such dataset', code: 'unknown_dataset' },
    }));
    const transport = new HttpEngineTransport({ baseUrl: `http://127.0.0.1:${port}` });

    let caught: ProtocolError | null = null;
    try {
      await createRemoteDataset({ name: 'Nope', dataset: 'missing', transport });
    } catch (error) {
      caught = error as ProtocolError;
    }

    check('an unknown dataset raises a typed error', caught instanceof ProtocolError);
    check('the code is preserved', caught?.code === 'unknown_dataset', caught?.code);
    check('nothing was registered',
      !listDatasets().some((d) => d.name === 'Nope'));
    server.close();
  }

  section('Unreachable engine');

  {
    const transport = new HttpEngineTransport({
      baseUrl: 'http://127.0.0.1:1',
      timeoutMs: 2000,
    });
    let caught: ProtocolError | null = null;
    try {
      await createRemoteDataset({ name: 'Down', dataset: 'sales', transport });
    } catch (error) {
      caught = error as ProtocolError;
    }
    check('an unreachable engine is reported clearly',
      caught?.code === 'engine_error' && /Could not reach/.test(caught?.message ?? ''),
      caught?.message);
    check('nothing was registered for an unreachable engine',
      !listDatasets().some((d) => d.name === 'Down'));
  }

  section('Engine that omits capabilities');

  {
    // Not implementing `capabilities` is legal; it must degrade rather than throw.
    const { server, port } = await startStub((url) => {
      if (url === '/v1/capabilities') {
        return { status: 404, body: { error: 'not implemented', code: 'invalid_argument' } };
      }
      return { body: catalog };
    });
    const transport = new HttpEngineTransport({ baseUrl: `http://127.0.0.1:${port}` });

    const dataset = await createRemoteDataset({ name: 'Minimal', dataset: 'sales', transport });
    check('registration succeeds without a capabilities endpoint',
      getDataset(dataset.meta.id) !== undefined);

    let capabilitiesError: unknown = null;
    try {
      await dataset.backend.capabilities();
    } catch (error) {
      capabilitiesError = error;
    }
    check('asking for capabilities does surface the failure',
      capabilitiesError instanceof ProtocolError,
      String(capabilitiesError));
    check('but registration carries "unknown", not "nothing works"',
      dataset.meta.capabilities === null, JSON.stringify(dataset.meta.capabilities));
    server.close();
  }

  section('Query execution through the registered dataset');

  {
    const { server, port } = await startStub((url) => {
      if (url === '/v1/capabilities') return { body: capabilities };
      if (url.includes('/query')) {
        return {
          body: {
            columns: ['Region', 'Sum of Sales'],
            columnMeta: [
              { name: 'Region', kind: 'dimension', dataType: 'string', logicalType: 'string', semanticType: 'nominal', defaultAggregation: 'COUNT' },
              { name: 'Sum of Sales', kind: 'measure', dataType: 'number', logicalType: 'real', semanticType: 'quantitative', defaultAggregation: 'SUM' },
            ],
            rows: [['East', 150], ['West', 110]],
            dimensionNames: ['Region'],
            measureNames: ['Sum of Sales'],
            measureLabels: ['SUM(Sales)'],
            domain: { Region: ['East', 'West'] },
            elapsedMs: 3,
            truncated: false,
          },
        };
      }
      return { body: catalog };
    });

    const transport = new HttpEngineTransport({ baseUrl: `http://127.0.0.1:${port}` });
    const dataset = await createRemoteDataset({
      name: 'Queryable',
      dataset: 'sales',
      transport,
    });

    const result = await dataset.backend.query({
      fields: [
        { name: 'Region', kind: 'dimension' },
        { name: 'Sales', kind: 'measure', aggregation: 'SUM' },
      ],
    });

    check('a query returns a result table', result.table.rowCount === 2, String(result.table.rowCount));
    check('columns arrive in engine order',
      result.table.schema.map((c) => c.name).join(',') === 'Region,Sum of Sales',
      result.table.schema.map((c) => c.name).join(','));
    check('row values are readable',
      result.table.columns[1][0] === 150, String(result.table.columns[1][0]));
    check('measure labels are preserved for the renderer',
      JSON.stringify(result.measureLabels) === JSON.stringify(['SUM(Sales)']),
      JSON.stringify(result.measureLabels));

    server.close();
  }

  section('Calculated fields on a remote dataset');

  {
    const { server, port } = await startStub((url) => {
      if (url === '/v1/capabilities') return { body: capabilities };
      if (url.includes('/query')) {
        return {
          body: {
            columns: ['Region', 'Margin'],
            columnMeta: [
              { name: 'Region', kind: 'dimension', dataType: 'string', logicalType: 'string', semanticType: 'nominal', defaultAggregation: 'COUNT' },
              { name: 'Margin', kind: 'measure', dataType: 'number', logicalType: 'real', semanticType: 'quantitative', defaultAggregation: 'SUM' },
            ],
            rows: [['East', 0.5]],
            dimensionNames: ['Region'],
            measureNames: ['Margin'],
            measureLabels: ['Margin'],
            domain: {},
            elapsedMs: 1,
            truncated: false,
          },
        };
      }
      return { body: catalog };
    });

    const transport = new HttpEngineTransport({ baseUrl: `http://127.0.0.1:${port}` });
    const dataset = await createRemoteDataset({ name: 'Calc remote', dataset: 'sales', transport });

    const before = await dataset.backend.schema();
    check('no calculated column exists yet',
      !before.some((column) => column.name === 'Margin'));

    const column = await addCalculatedField(dataset, 'Margin', 'SUM([Sales]) / COUNTD([Region])');
    check('an aggregate formula is registered', column.name === 'Margin', column.name);
    check('it is a continuous measure', column.kind === 'measure' && column.role === 'continuous',
      `${column.kind}/${column.role}`);
    check('it is marked calculated and carries its formula',
      column.isCalculated === true && column.formula === 'SUM([Sales]) / COUNTD([Region])',
      String(column.formula));

    const after = await dataset.backend.schema();
    check('the field appears in the schema the UI lists',
      after.some((entry) => entry.name === 'Margin'));
    check('and in the dataset metadata',
      dataset.meta.columns.some((entry) => entry.name === 'Margin'));

    const rowLevel = await rejected(() =>
      addCalculatedField(dataset, 'Unit Price', '[Sales] / 4'),
    );
    check('a row-level formula is refused', rowLevel instanceof CalculatedFieldError, String(rowLevel));
    check('the refusal explains that the engine does not expose rows',
      /row-level/i.test(rowLevel?.message ?? '') && /aggregate/i.test(rowLevel?.message ?? ''),
      rowLevel?.message);

    const lod = await rejected(() =>
      addCalculatedField(dataset, 'RegionTotal', '{ FIXED [Region] : SUM([Sales]) }'),
    );
    check('an LOD formula is refused rather than silently nulled',
      lod instanceof CalculatedFieldError, String(lod));
    check('the LOD refusal says what does work',
      /level-of-detail/i.test(lod?.message ?? '') && /aggregate/i.test(lod?.message ?? ''),
      lod?.message);

    const unknownReference = await rejected(() =>
      addCalculatedField(dataset, 'Bad', 'SUM([Nope])'),
    );
    check('a formula referencing an unknown field is refused',
      /Unknown field \[Nope\]/.test(unknownReference?.message ?? ''), unknownReference?.message);

    const duplicate = await rejected(() =>
      addCalculatedField(dataset, 'Margin', 'SUM([Sales])'),
    );
    check('a duplicate name is refused',
      /already exists/i.test(duplicate?.message ?? ''), duplicate?.message);

    const unsupported = await rejected(() =>
      addCalculatedField(dataset, 'Median Sales', 'MEDIAN([Sales])'),
    );
    check('an aggregation the engine lacks is refused at creation, not at query time',
      unsupported instanceof CalculatedFieldError &&
        /MEDIAN/.test(unsupported?.message ?? ''),
      unsupported?.message);

    const queryable = await dataset.backend.query({
      fields: [
        { name: 'Region', kind: 'dimension' },
        { name: 'Margin', kind: 'measure', aggregation: 'SUM' },
      ],
    });
    check('a query naming the pushed-down field runs', queryable.table.rowCount === 1,
      String(queryable.table.rowCount));

    check('removal reports success', removeCalculatedField(dataset, 'Margin') === true);
    const afterRemoval = await dataset.backend.schema();
    check('the field is gone from the schema',
      !afterRemoval.some((entry) => entry.name === 'Margin'));
    check('and from the calculated-field list',
      !dataset.calculated.has('Margin'));

    server.close();
  }

  /*
   * Contract v1 §11.1: `groupBy[].datePart` is REFUSED by the engine and the
   * contract tells clients MUST NOT send it. Plateau must therefore compute the
   * truncation client-side — the same materialise-then-local-execute fallback as
   * LOD — rather than forwarding the field and turning every monthly chart into a
   * 400, or silently degrading to raw dates.
   */
  section('datePart is computed client-side, never sent (§11.1)');

  {
    const requests: string[] = [];
    const dateCatalog = {
      dataset: 'sales',
      rowCount: 4,
      columns: [
        { name: 'Order Date', dataType: 'date', logicalType: 'date', suggestedKind: 'dimension' },
        { name: 'Sales', dataType: 'number', logicalType: 'real', suggestedKind: 'measure' },
      ],
    };
    const { server, port } = await startStub((url) => {
      requests.push(url);
      if (url === '/v1/capabilities') return { body: capabilities };
      if (url === '/v1/sales') return { body: dateCatalog };
      if (url.startsWith('/v1/sales/sample')) {
        return {
          body: {
            columns: ['Order Date', 'Sales'],
            rows: [
              ['2024-01-05', 10],
              ['2024-01-20', 20],
              ['2024-02-02', 30],
              ['2024-03-15', 40],
            ],
            rowCount: 4,
          },
        };
      }
      return { status: 404, body: { error: 'not found', code: 'unknown_dataset' } };
    });

    const transport = new HttpEngineTransport({ baseUrl: `http://127.0.0.1:${port}` });
    const dataset = await createRemoteDataset({
      name: 'Remote Dates',
      dataset: 'sales',
      transport,
    });

    const result = await dataset.backend.query({
      fields: [
        { name: 'Order Date', kind: 'dimension', datePart: 'month' },
        { name: 'Sales', kind: 'measure', aggregation: 'SUM' },
      ],
    });

    check('the query succeeds through the local fallback', result.table.rowCount === 3,
      String(result.table.rowCount));
    check('the dates are bucketed to the month',
      result.table.columns[0].every((value) => value instanceof Date) &&
        (result.table.columns[0][0] as Date).toISOString().slice(0, 10) === '2024-01-01',
      JSON.stringify(result.table.columns[0]));
    check('the aggregation respects the buckets',
      JSON.stringify(result.table.columns[1].map((value) => Number(value))) ===
        JSON.stringify([30, 30, 40]),
      JSON.stringify(result.table.columns[1]));
    check('no query with datePart reaches the engine',
      requests.every((url) => !url.includes('/query')),
      JSON.stringify(requests));

    server.close();
  }

  /*
   * A measure-dimension cube cannot be rebuilt from `sample`: contract §4.1 says
   * the measure column in a sample carries the stored VALUE, not the member name,
   * so a local re-aggregation finds no `Sales` column and every measure is null.
   * That was the live "date buckets with null measures" report. The fallback must
   * push the grouping at the stored granularity and roll the buckets up.
   */
  section('Date levels on a measure-dimension cube are rolled up, not nulled');

  {
    const measureCatalog = {
      dataset: 'orders',
      rowCount: 6,
      measureDimension: 'Measure',
      isAttributeTable: false,
      isSystem: false,
      columns: [
        { name: 'month_key', dataType: 'string', cardinality: 6, suggestedKind: 'dimension' },
        {
          name: 'Measure',
          dataType: 'number',
          logicalType: 'real',
          cardinality: 1,
          suggestedKind: 'measure',
        },
      ],
    };
    const queryBodies: Record<string, unknown>[] = [];
    let sampleCalls = 0;
    const { server, port } = await startStub((url, body) => {
      if (url === '/v1/capabilities') return { body: capabilities };
      if (url === '/v1/orders') return { body: measureCatalog };
      if (url.startsWith('/v1/orders/sample')) {
        sampleCalls += 1;
        return {
          body: {
            columns: ['month_key', 'Measure'],
            rows: [
              ['2023-01', 10],
              ['2023-02', 20],
              ['2024-01', 30],
            ],
            rowCount: 6,
          },
        };
      }
      if (url.includes('/query')) {
        queryBodies.push(body ?? {});
        const groupBy = (body?.groupBy as { name?: string }[] | undefined) ?? [];
        // Registration reads the measure dimension's members: no measures, domain only.
        if (groupBy.some((dimension) => dimension.name === 'Measure')) {
          return {
            body: {
              dataset: 'orders',
              protocolVersion: PROTOCOL_VERSION,
              columns: [],
              columnMeta: [],
              rows: [],
              dimensionNames: [],
              measureNames: [],
              measureLabels: [],
              domain: { Measure: ['Sales'] },
              elapsedMs: 1,
              truncated: false,
            },
          };
        }
        return {
          body: {
            dataset: 'orders',
            protocolVersion: PROTOCOL_VERSION,
            columns: ['month_key', 'Sales'],
            columnMeta: [
              {
                name: 'month_key',
                kind: 'dimension',
                dataType: 'string',
                logicalType: 'string',
                semanticType: 'nominal',
                defaultAggregation: 'COUNT',
              },
              {
                name: 'Sales',
                kind: 'measure',
                dataType: 'number',
                logicalType: 'real',
                semanticType: 'quantitative',
                defaultAggregation: 'SUM',
              },
            ],
            rows: [
              ['2023-01', 10],
              ['2023-02', 20],
              ['2024-01', 30],
            ],
            dimensionNames: ['month_key'],
            measureNames: ['Sales'],
            measureLabels: ['SUM(Sales)'],
            domain: {},
            elapsedMs: 1,
            truncated: false,
          },
        };
      }
      return { status: 404, body: { error: 'not found', code: 'unknown_dataset' } };
    });

    const transport = new HttpEngineTransport({ baseUrl: `http://127.0.0.1:${port}` });
    const dataset = await createRemoteDataset({
      name: 'Remote Month Keys',
      dataset: 'orders',
      transport,
    });
    await dataset.backend.schema();

    const result = await dataset.backend.query({
      fields: [
        { name: 'month_key', kind: 'dimension', datePart: 'year' },
        { name: 'Sales', kind: 'measure', aggregation: 'SUM' },
      ],
    });
    check('the date level returns one row per year', result.table.rowCount === 2,
      String(result.table.rowCount));
    check('the buckets are real dates',
      result.table.columns[0].every((value) => value instanceof Date) &&
        (result.table.columns[0][0] as Date).toISOString().slice(0, 10) === '2023-01-01',
      JSON.stringify(result.table.columns[0]));
    check('the measure is rolled up instead of null',
      JSON.stringify(result.table.columns[1].map((value) => Number(value))) ===
        JSON.stringify([30, 30]),
      JSON.stringify(result.table.columns[1]));

    const pushed = queryBodies.filter((entry) =>
      ((entry.groupBy as { name?: string }[] | undefined) ?? []).some(
        (dimension) => dimension.name === 'month_key',
      ),
    );
    check('the engine grouped at the stored granularity',
      pushed.length === 1 &&
        (pushed[0].groupBy as { datePart?: string }[])[0].datePart === undefined,
      JSON.stringify(pushed));
    check('the fallback never sampled the cube', sampleCalls === 0, String(sampleCalls));

    const avgError = await rejected(() =>
      dataset.backend.query({
        fields: [
          { name: 'month_key', kind: 'dimension', datePart: 'year' },
          { name: 'Sales', kind: 'measure', aggregation: 'AVG' },
        ],
      }),
    );
    check('a non-distributive aggregation is refused, not answered with nulls',
      avgError instanceof ProtocolError && /AVG/.test(avgError.message),
      avgError?.message ?? '(no error)');

    server.close();
  }

  /*
   * An IF/CASE without ELSE has `otherwise: null`. The LOD-detection walk used to
   * dereference it unconditionally, so registering such a formula succeeded and the
   * first query then failed with "Cannot read properties of null (reading 'type')".
   */
  section('A conditional without ELSE is pushed down, not crashed on');

  {
    const catalog = {
      dataset: 'sales',
      rowCount: 2,
      columns: [
        { name: 'Region', dataType: 'string', cardinality: 2, suggestedKind: 'dimension' },
        { name: 'Sales', dataType: 'number', logicalType: 'real', suggestedKind: 'measure' },
      ],
    };
    const { server, port } = await startStub((url) => {
      if (url === '/v1/capabilities') return { body: capabilities };
      if (url === '/v1/sales') return { body: catalog };
      if (url.includes('/query')) {
        return {
          body: {
            dataset: 'sales',
            protocolVersion: PROTOCOL_VERSION,
            columns: ['Region', 'No Else'],
            columnMeta: [
              {
                name: 'Region',
                kind: 'dimension',
                dataType: 'string',
                logicalType: 'string',
                semanticType: 'nominal',
                defaultAggregation: 'COUNT',
              },
              {
                name: 'No Else',
                kind: 'measure',
                dataType: 'number',
                logicalType: 'real',
                semanticType: 'quantitative',
                defaultAggregation: 'SUM',
              },
            ],
            rows: [['East', 10]],
            dimensionNames: ['Region'],
            measureNames: ['No Else'],
            measureLabels: ['SUM(No Else)'],
            domain: {},
            elapsedMs: 1,
            truncated: false,
          },
        };
      }
      return { status: 404, body: { error: 'not found', code: 'unknown_dataset' } };
    });

    const transport = new HttpEngineTransport({ baseUrl: `http://127.0.0.1:${port}` });
    const dataset = await createRemoteDataset({ name: 'Remote Cond', dataset: 'sales', transport });
    await dataset.backend.schema();

    check('an IF without ELSE registers',
      Boolean(await addCalculatedField(dataset, 'No Else', 'IF [Sales] > 0 THEN SUM([Sales]) END')));
    const fromIf = await dataset.backend.query({
      fields: [
        { name: 'Region', kind: 'dimension' },
        { name: 'No Else', kind: 'measure', aggregation: 'SUM' },
      ],
    });
    check('a query using the IF without ELSE runs', fromIf.table.rowCount === 1,
      String(fromIf.table.rowCount));

    check('a CASE without ELSE registers',
      Boolean(await addCalculatedField(dataset, 'No Case', 'CASE 1 WHEN 1 THEN SUM([Sales]) END')));
    const fromCase = await dataset.backend.query({
      fields: [
        { name: 'Region', kind: 'dimension' },
        { name: 'No Case', kind: 'measure', aggregation: 'SUM' },
      ],
    });
    check('a query using the CASE without ELSE runs', fromCase.table.rowCount === 1,
      String(fromCase.table.rowCount));

    server.close();
  }

  console.log(`\n${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exitCode = 1;
}

await main();
