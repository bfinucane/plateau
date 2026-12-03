/**
 * Application shell.
 *
 * Layout mirrors Tableau Desktop: data pane on the left, the shelf and canvas
 * workspace in the middle, and an inspector on the right.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CellValue, ColumnInfo, Filter } from './api';
import {
  deleteDataset,
  fetchDatasets,
  fetchPreview,
  fetchWorkbook,
  fetchWorkbookBackup,
  registerRemoteDataset,
  restoreWorkbook,
  saveWorkbook,
  setDatasetJoins,
  uploadDataset,
} from './api';
import type { DragPayload } from './dnd';
import { useAppState } from './useAppState';
import { binnableColumns } from './bins';
import type { WorkbookSet } from './sets';
import { parseWorkbookFile, serialiseWorkbookFile } from './workbookFile';
import {
  ENCODING_SHELVES,
  describeQuery,
  effectiveMark,
  isSheetEmpty,
  makeEncoding,
  markHasValueAxis,
  type Encoding,
  type ReferenceLine,
  type ShelfId,
  type WorkbookConnection,
  type WorkbookDataSource,
  type WorkbookHierarchy,
  type WorkbookState,
} from './viewModel';
import { formulaReferencesParameter, type WorkbookParameter } from './parameters';
import { ChartView } from './components/ChartView';
import { BinsDialog } from './components/BinsDialog';
import { CalculatedFieldDialog } from './components/CalculatedFieldDialog';
import { HierarchyDialog } from './components/HierarchyDialog';
import { ParameterDialog } from './components/ParameterDialog';
import { GroupDialog, SetDialog } from './components/SetsGroupsDialogs';
import { ConnectionDialog } from './components/ConnectionDialog';
import { DataSourceScreen } from './components/DataSourceScreen';
import { EngineLoginForm } from './components/EngineLoginForm';
import { DashboardView } from './components/DashboardView';
import { DataPane } from './components/DataPane';
import { FiltersPanel } from './components/FiltersPanel';
import { MarksCard } from './components/MarksCard';
import { Shelf } from './components/Shelf';

/** Builds a downloadable CSV from the current result. */
function resultToCsv(columns: string[], rows: CellValue[][]): string {
  const escape = (value: CellValue): string => {
    if (value === null || value === undefined) return '';
    const text = String(value);
    return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  const lines = [columns.map(escape).join(',')];
  for (const row of rows) lines.push(row.map(escape).join(','));
  return lines.join('\n');
}

function download(filename: string, content: string, mime = 'text/csv;charset=utf-8'): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(url);
}

export function App() {
  const app = useAppState();
  const { state, dispatch, activeSheet, spec, queryResult, queryError, querying } = app;

  const [search, setSearch] = useState('');
  const [calcDialog, setCalcDialog] = useState<{ name?: string; formula?: string; editing?: boolean } | null>(null);
  const [binsOpen, setBinsOpen] = useState(false);
  const [setDialog, setSetDialog] = useState<{ field?: string; editing?: WorkbookSet } | null>(null);
  const [parameterDialog, setParameterDialog] = useState<{
    existing?: WorkbookParameter;
  } | null>(null);
  const [hierarchyDialog, setHierarchyDialog] = useState<{
    existing?: WorkbookHierarchy;
  } | null>(null);
  const [groupDialog, setGroupDialog] = useState<{ field?: string } | null>(null);
  const [connectOpen, setConnectOpen] = useState(false);
  const [dataSourceOpen, setDataSourceOpen] = useState(false);
  const [connectionDraft, setConnectionDraft] = useState<WorkbookConnection | null>(null);
  /** Values to pre-fill when Connect was opened from "Reconnect". */
  const [connectInitial, setConnectInitial] = useState<
    { url?: string; name?: string } | undefined
  >(undefined);
  const [inspectorTab, setInspectorTab] = useState<'values' | 'query'>('values');
  const [inspectedField, setInspectedField] = useState<ColumnInfo | null>(null);
  const [inspectedValues, setInspectedValues] = useState<CellValue[][]>([]);
  const [viewTab, setViewTab] = useState<'viz' | 'data'>('viz');
  const [status, setStatus] = useState<string | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  /** The workbook actions menu is open. Kept here because it spans several handlers. */
  const [workbookMenuOpen, setWorkbookMenuOpen] = useState(false);
  /** The hidden file input behind "Open from file". */
  const workbookFileInput = useRef<HTMLInputElement | null>(null);

  /**
   * Shows a status line, replacing whatever was there.
   *
   * There is one clear timer for the whole line, and setting a message always
   * clears the previous one. Without that, an earlier message's timer clears a
   * message that arrived after it — a restore reported "Restored the previous
   * workbook generation" and the line went blank a second later because the save
   * before it had scheduled its own cleanup.
   */
  const statusTimer = useRef<number | undefined>(undefined);

  /** Cancels any pending clear, so an untimed message cannot be wiped out. */
  const stopStatusTimer = useCallback(() => {
    if (statusTimer.current !== undefined) {
      window.clearTimeout(statusTimer.current);
      statusTimer.current = undefined;
    }
  }, []);

  /** A status line that stays until another message replaces it. */
  const setStatusNow = useCallback(
    (message: string) => {
      stopStatusTimer();
      setStatus(message);
    },
    [stopStatusTimer],
  );

  /** A status line that clears itself, taking ownership of the timer. */
  const showStatus = useCallback(
    (message: string, timeoutMs = 3000) => {
      stopStatusTimer();
      setStatus(message);
      statusTimer.current = window.setTimeout(() => {
        setStatus(null);
        statusTimer.current = undefined;
      }, timeoutMs);
    },
    [stopStatusTimer],
  );

  useEffect(() => {
    return () => stopStatusTimer();
  }, [stopStatusTimer]);

  const columns = state.dataset?.columns ?? [];

  /**
   * What the active data source says it can evaluate.
   *
   * `null` for a local dataset. For a remote engine this is what the formula editor
   * and the calculated-field button are gated on: an engine that advertises no
   * expression functions cannot evaluate a formula, so offering the control would
   * only produce a guaranteed error.
   */
  const engineCapabilities = state.dataset?.capabilities ?? null;
  const calculatedFieldsAvailable =
    !engineCapabilities ||
    !Array.isArray(engineCapabilities.expressionFunctions) ||
    engineCapabilities.expressionFunctions.length > 0;

  /**
   * Bins are a row-level calculated dimension, so they need a dataset whose rows are
   * in this process. A remote engine does not expose its rows (that is why row-level
   * calculated fields are refused there), and a dataset with no numeric measure has
   * nothing to bin. Both cases disable the control with the reason in its title.
   */
  const binOptions = binnableColumns(columns);
  const binsAvailable = Boolean(state.dataset && !state.dataset.engineUrl) && binOptions.length > 0;
  const binsUnavailableReason = !state.dataset
    ? 'Select a dataset first.'
    : state.dataset.engineUrl
      ? 'Bins need row-level evaluation, which a remote engine does not expose. Connect a local dataset to bin its measures.'
      : 'This dataset has no numeric measure to bin.';

  /** Groups are a row-level calculated dimension, so they are local-only too. */
  const groupsAvailable = Boolean(state.dataset && !state.dataset.engineUrl);
  const groupsUnavailableReason = !state.dataset
    ? 'Select a dataset first.'
    : 'Groups need row-level evaluation, which a remote engine does not expose. Connect a local dataset to group its dimension members.';

  /**
   * Whether a forecast makes sense for the active sheet.
   *
   * A trend projection needs exactly one time axis with a date part (that is what the
   * future labels step by), a single series (a projection per colour value would be
   * several models pretending to be one), and at least one measure to project.
   */
  const canForecast = (() => {
    if (!activeSheet) return false;
    const mark = effectiveMark(activeSheet);
    if (mark !== 'line' && mark !== 'area') return false;
    const placed = [...(activeSheet.shelves.columns ?? []), ...(activeSheet.shelves.rows ?? [])];
    const temporalAxes = placed.filter(
      (encoding) => encoding.kind === 'dimension' && encoding.datePart !== undefined,
    );
    const colourDimension = (activeSheet.shelves.color ?? []).some(
      (encoding) => encoding.kind === 'dimension',
    );
    const measures = placed.filter((encoding) => encoding.kind === 'measure');
    return temporalAxes.length === 1 && !colourDimension && measures.length >= 1;
  })();

  // --- restore / persist the workbook -----------------------------------
  /**
   * Whether it is safe to autosave.
   *
   * Autosave must not run until the saved workbook has been restored, or its
   * absence confirmed. State on first render is a fresh single-sheet workbook; if
   * the restore REQUEST fails — server starting, temporarily down — writing that
   * fresh state over an existing `data/workbook.json` destroys real work. Silent
   * data loss, so the guard is worth the extra state.
   */
  const [restoreOk, setRestoreOk] = useState(false);

  /** True when the server holds a previous generation, so restoring is possible. */
  const [backupAvailable, setBackupAvailable] = useState(false);

  /**
   * Whether the workbook has changes the saved file does not have.
   *
   * Autosave means the file is usually already current, which is exactly why the
   * Save button looked like it did nothing: the only feedback was a footer line
   * for three seconds. A persistent indicator answers "did that work?" and "is my
   * work safe?" without the user having to guess.
   */
  const [dirty, setDirty] = useState(false);
  /** `Saved`, `Saved 14:32`, or null before anything has been read. */
  const [saveLabel, setSaveLabel] = useState<string | null>(null);

  /** The workbook as last saved or loaded; null until the first read completes. */
  const savedSnapshot = useRef<string | null>(null);
  /** Set when a load just dispatched, so the next render adopts it as the baseline. */
  const rebaselineNextRender = useRef(false);

  /**
   * Loads a workbook read from the server, and treats it as the saved state.
   *
   * Workbooks saved before dashboards existed lack these fields; filling in
   * defaults rather than rendering an undefined dashboard list is why this is a
   * function — a restore has to apply the same normalisation as a start-up load.
   *
   * @returns true when there was a workbook to load.
   */
  const applySavedWorkbook = useCallback(
    (saved: Partial<WorkbookState> | null): boolean => {
      if (!saved?.sheets?.length) return false;
      dispatch({
        type: 'workbook/loaded',
        workbook: {
          sheets: saved.sheets,
          activeSheetId: saved.activeSheetId ?? saved.sheets[0].id,
          dashboards: saved.dashboards ?? [],
          view: saved.view === 'dashboard' && (saved.dashboards?.length ?? 0) > 0 ? 'dashboard' : 'sheet',
          activeDashboardId: saved.activeDashboardId ?? saved.dashboards?.[0]?.id ?? null,
          // An older saved workbook predates calculation drafts and sets.
          calculations: saved.calculations ?? [],
          sets: saved.sets ?? [],
          hierarchies: saved.hierarchies ?? [],
          parameters: saved.parameters ?? [],
          connections: saved.connections ?? [],
          dataSources: saved.dataSources ?? [],
          activeDataSourceId: saved.activeDataSourceId ?? null,
        },
      });
      // The resulting state is only known after the reducer runs, so the effect
      // below re-baselines from it rather than guessing at the normalisation here.
      rebaselineNextRender.current = true;
      setDirty(false);
      setSaveLabel('Saved');
      return true;
    },
    [dispatch],
  );

  /**
   * Re-baselines after a load, then tracks changes against the last saved state.
   *
   * The first change after a load adopts the loaded state as the baseline: the
   * reducer fills in defaults, so the raw file is not byte-comparable with the
   * state it produces. Every later change is compared against that snapshot.
   */
  useEffect(() => {
    if (rebaselineNextRender.current) {
      rebaselineNextRender.current = false;
      savedSnapshot.current = JSON.stringify(state.workbook);
      setDirty(false);
      return;
    }
    if (savedSnapshot.current === null) return;
    setDirty(JSON.stringify(state.workbook) !== savedSnapshot.current);
  }, [state.workbook]);

  /**
   * Keeps the active tab visible when the strip is scrolled.
   *
   * Selecting a sheet from a dashboard panel, or opening a workbook on a sheet far
   * along the strip, must not leave the active tab off-screen with no indication of
   * where the view came from.
   */
  useEffect(() => {
    const active = document.querySelector<HTMLElement>('.sheet-tab.is-active');
    active?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [
    state.workbook.activeSheetId,
    state.workbook.activeDashboardId,
    state.workbook.view,
    state.workbook.sheets.length,
  ]);

  /** Records a successful save: the workbook that was written becomes the baseline. */
  const markSaved = useCallback((workbook: WorkbookState) => {
    savedSnapshot.current = JSON.stringify(workbook);
    setDirty(false);
    setSaveLabel(
      `Saved ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`,
    );
  }, []);

  /**
   * Re-reads whether a previous generation exists.
   *
   * Kept in state rather than fetched on click so the button can say honestly
   * whether there is anything to restore: a control that only ever fails is worse
   * than no control.
   */
  const refreshBackup = useCallback(async () => {
    try {
      setBackupAvailable(Boolean(await fetchWorkbookBackup<unknown>()));
    } catch {
      setBackupAvailable(false);
    }
  }, []);

  useEffect(() => {
    void refreshBackup();
  }, [refreshBackup]);

  /**
   * Restores the saved workbook once the initial dataset is in place.
   *
   * This used to run on mount alongside the dataset load, and LOST THE RACE: the
   * saved workbook arrived first, then `dataset/selected` — which resets the view —
   * arrived and wiped it. Saving worked, and nothing ever came back: the exact
   * "the save button does nothing" report. Waiting for the initial load to finish
   * makes the order explicit: dataset first, then workbook.
   *
   * The ref guard keeps it to one attempt; StrictMode re-runs effects in dev, and
   * the flag makes that harmless.
   */
  const restoreStarted = useRef(false);
  useEffect(() => {
    if (state.loading || restoreStarted.current) return;
    restoreStarted.current = true;
    fetchWorkbook<Partial<WorkbookState>>()
      .then((saved) => {
        // The read succeeded. Whether a workbook existed or not, saving over it is
        // now safe: there is nothing unseen to lose.
        setRestoreOk(true);
        applySavedWorkbook(saved);
      })
      .catch(() => {
        // A failed read leaves autosave DISARMED: a server that is down must not
        // be able to replace the workbook with this session's empty default.
      });
  }, [state.loading, applySavedWorkbook]);

  /** Writes the workbook immediately, and records that it is saved. */
  const saveNow = useCallback(async () => {
    const workbook = state.workbook;
    // Autosave usually got there first. Rewriting identical content would rotate
    // the backup for nothing, so say the honest thing instead of pretending to work.
    if (JSON.stringify(workbook) === savedSnapshot.current) {
      showStatus('Workbook is already saved');
      return;
    }
    try {
      await saveWorkbook(workbook);
      markSaved(workbook);
      showStatus('Workbook saved to data/workbook.json');
      // The save just rotated the previous generation into place.
      void refreshBackup();
    } catch (error) {
      setStatusNow(error instanceof Error ? error.message : 'Save failed');
    }
  }, [state.workbook, markSaved, refreshBackup, showStatus, setStatusNow]);

  /**
   * Loads the saved workbook on demand.
   *
   * Saving was always paired with an implicit load at start-up and nothing that
   * said so; this is the control the user was looking for. It deliberately does
   * not write anything: the saved file is the source, the current view is replaced.
   */
  const openSavedWorkbook = useCallback(async () => {
    try {
      const saved = await fetchWorkbook<Partial<WorkbookState>>();
      if (!applySavedWorkbook(saved)) {
        setStatusNow('No saved workbook on the server yet. Use Save workbook first.');
        return;
      }
      showStatus('Loaded the saved workbook', 4000);
      void refreshBackup();
    } catch (error) {
      setStatusNow(error instanceof Error ? error.message : 'Could not load the saved workbook');
    }
  }, [applySavedWorkbook, refreshBackup, showStatus, setStatusNow]);

  /**
   * Downloads the workbook as a JSON file.
   *
   * Pretty-printed and versioned by `serialiseWorkbookFile`, so the file can be
   * committed, diffed, hand-edited and loaded again. It is also the artifact for a
   * set of test sheets: build the sheets in the app, export once, keep the file.
   */
  const exportWorkbookFile = useCallback(() => {
    const stamped = new Date().toISOString().slice(0, 10);
    download(
      `plateau-workbook-${stamped}.json`,
      serialiseWorkbookFile(state.workbook),
      'application/json;charset=utf-8',
    );
    const sheets = state.workbook.sheets.length;
    showStatus(`Workbook exported: ${sheets} sheet${sheets === 1 ? '' : 's'}`);
  }, [state.workbook, showStatus]);

  /**
   * Opens a workbook file, and makes it the saved state as well as the visible one.
   *
   * Opening a file should replace what `data/workbook.json` holds, otherwise the
   * indicator would say "Saved" while the server still had the previous workbook.
   */
  const importWorkbookFile = useCallback(
    async (file: File) => {
      try {
        const { workbook, warnings } = parseWorkbookFile(await file.text());
        applySavedWorkbook(workbook);
        await saveWorkbook(workbook);
        markSaved(workbook);
        void refreshBackup();
        const sheets = `${workbook.sheets.length} sheet${workbook.sheets.length === 1 ? '' : 's'}`;
        const adjustments = warnings.length
          ? `, ${warnings.length} file adjustment${warnings.length === 1 ? '' : 's'}`
          : '';
        showStatus(`Opened ${file.name}: ${sheets}${adjustments}`, 5000);
      } catch (error) {
        setStatusNow(
          error instanceof Error ? error.message : 'Could not open that workbook file',
        );
      }
    },
    [applySavedWorkbook, markSaved, refreshBackup, showStatus, setStatusNow],
  );

  const handleWorkbookFileInput = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      if (file) void importWorkbookFile(file);
      // Clear it so choosing the same file again still fires a change event.
      event.target.value = '';
    },
    [importWorkbookFile],
  );

  /**
   * Swaps the workbook for the previous generation.
   *
   * Deliberately unconfirmed: the server rotates the CURRENT file into the backup
   * position, so a restore is itself undoable and a prompt would be noise.
   */
  const restoreBackupNow = useCallback(async () => {
    try {
      await restoreWorkbook();
      applySavedWorkbook(await fetchWorkbook<Partial<WorkbookState>>());
      showStatus('Restored the previous workbook generation', 4000);
      await refreshBackup();
    } catch (error) {
      setStatusNow(error instanceof Error ? error.message : 'Restore failed');
    }
  }, [applySavedWorkbook, refreshBackup, showStatus, setStatusNow]);

  // Debounced autosave so dragging pills does not hammer the disk.
  useEffect(() => {
    // Never autosave before the restore attempt has succeeded: see `restoreOk`.
    if (!restoreOk) return;
    const handle = setTimeout(() => {
      const workbook = state.workbook;
      // A restore, an Open or a previous save leaves the file already current.
      // Writing it again would rotate the backup generation with identical content,
      // making "Restore backup" look like a no-op.
      if (JSON.stringify(workbook) === savedSnapshot.current) return;
      saveWorkbook(workbook)
        .then(() => markSaved(workbook))
        .catch(() => {
          // Autosave is best effort; the indicator stays "unsaved" so the user can
          // still see that the file is behind and press Save.
        });
    }, 1200);
    return () => clearTimeout(handle);
  }, [state.workbook, restoreOk, markSaved]);

  // --- inspector ---------------------------------------------------------
  /*
   * The inspected field is a snapshot taken when it was double-clicked. When a
   * calculated field is re-registered (a parameter changed, a formula was edited),
   * that snapshot is stale: the preview would be fetched from the old column and
   * the pane would keep showing the old values until the field was re-selected.
   * Resolve the CURRENT column from the dataset on every update and key the preview
   * on it, so the pane follows the field.
   */
  const inspectedColumn = useMemo(
    () =>
      inspectedField
        ? (state.dataset?.columns.find((column) => column.name === inspectedField.name) ?? null)
        : null,
    [inspectedField, state.dataset],
  );

  useEffect(() => {
    if (!inspectedColumn || !state.activeDatasetId) {
      setInspectedValues([]);
      return;
    }
    let cancelled = false;

    (async () => {
      try {
        const response = await fetchPreview(state.activeDatasetId!, 400);
        if (cancelled) return;
        const index = response.columns.indexOf(inspectedColumn.name);
        if (index === -1) {
          setInspectedValues([]);
          return;
        }
        // Distinct values with their frequency, which is what a "view values"
        // panel is actually for.
        const counts = new Map<string, { value: CellValue; count: number }>();
        for (const row of response.rows) {
          const value = row[index];
          const key = String(value);
          const existing = counts.get(key);
          if (existing) existing.count += 1;
          else counts.set(key, { value, count: 1 });
        }
        setInspectedValues(
          [...counts.values()]
            .sort((a, b) => b.count - a.count)
            .slice(0, 200)
            .map((entry) => [entry.value, entry.count]),
        );
      } catch {
        if (!cancelled) setInspectedValues([]);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [inspectedColumn, state.activeDatasetId]);

  // --- drag and drop -----------------------------------------------------
  const handleDropPayload = useCallback(
    (shelf: ShelfId, payload: DragPayload, index?: number) => {
      if (!activeSheet) return;

      if (payload.type === 'encoding') {
        if (payload.from === shelf) return;
        dispatch({
          type: 'sheet/encodingMoved',
          sheetId: activeSheet.id,
          encodingId: payload.encodingId,
          from: payload.from as ShelfId,
          to: shelf,
          index,
        });
        return;
      }

      if (payload.type === 'hierarchy') {
        // A hierarchy is an ordered path of dimensions; `filters` is not a shelf
        // for one, and a missing level field means workbook and dataset disagree.
        if (shelf === 'filters') return;
        const level = Math.min(
          Math.max(payload.level ?? 0, 0),
          payload.hierarchy.fields.length - 1,
        );
        const field = payload.hierarchy.fields[level];
        const column = columns.find((entry) => entry.name === field);
        if (!column) {
          showStatus(`"${field}" is not a field of ${payload.hierarchy.dataset}.`);
          return;
        }
        dispatch({
          type: 'sheet/encodingAdded',
          sheetId: activeSheet.id,
          shelf,
          encoding: makeEncoding(column, {
            hierarchyId: payload.hierarchy.id,
            hierarchyName: payload.hierarchy.name,
            hierarchyFields: [...payload.hierarchy.fields],
            hierarchyLevel: level,
          }),
        });
        return;
      }

      const column = payload.column;
      // Dropping onto an axis shelf keeps the field's natural role.
      const encoding = makeEncoding(column);
      dispatch({ type: 'sheet/encodingAdded', sheetId: activeSheet.id, shelf, encoding });
    },
    [activeSheet, columns, dispatch, showStatus],
  );

  const handleRemoveEncoding = useCallback(
    (shelf: ShelfId, encodingId: string) => {
      if (!activeSheet) return;
      dispatch({ type: 'sheet/encodingRemoved', sheetId: activeSheet.id, shelf, encodingId });
    },
    [activeSheet, dispatch],
  );

  const handleUpdateEncoding = useCallback(
    (encodingId: string, patch: Partial<Encoding>) => {
      if (!activeSheet) return;
      dispatch({
        type: 'sheet/encodingUpdated',
        sheetId: activeSheet.id,
        encodingId,
        patch,
      });
    },
    [activeSheet, dispatch],
  );

  /** Click-to-add: the fastest path from field to view. */
  const handleFieldClick = useCallback(
    (column: ColumnInfo) => {
      if (!activeSheet) return;
      const onColumns = activeSheet.shelves.columns;
      const onRows = activeSheet.shelves.rows;

      // Prefer the shelf that matches the field's role and is still empty.
      let target: ShelfId;
      if (column.kind === 'measure') {
        target = onRows.length === 0 ? 'rows' : onColumns.length === 0 ? 'columns' : 'rows';
      } else {
        target = onColumns.length === 0 ? 'columns' : onRows.length === 0 ? 'rows' : 'columns';
      }

      app.addFieldToShelf(column, target);
    },
    [activeSheet, app],
  );

  // --- filters -----------------------------------------------------------
  const addFilter = useCallback(
    (filter: Filter) => {
      if (!activeSheet) return;
      dispatch({ type: 'sheet/filterAdded', sheetId: activeSheet.id, filter });
    },
    [activeSheet, dispatch],
  );

  const removeFilter = useCallback(
    (filterId: string) => {
      if (!activeSheet) return;
      dispatch({ type: 'sheet/filterRemoved', sheetId: activeSheet.id, filterId });
    },
    [activeSheet, dispatch],
  );

  // --- data source actions ----------------------------------------------
  const handleUpload = useCallback(
    async (file: File) => {
      try {
        setStatusNow(`Uploading ${file.name}`);
        const dataset = await uploadDataset(file);
        await app.refreshDatasets();
        await app.selectDataset(dataset.id);
        setStatusNow(`Loaded ${dataset.name} (${dataset.rowCount.toLocaleString()} rows)`);
      } catch (error) {
        setStatusNow(error instanceof Error ? error.message : 'Upload failed');
      }
    },
    [app, setStatusNow],
  );

  const handleFileInput = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      if (file) void handleUpload(file);
      event.target.value = '';
    },
    [handleUpload],
  );

  /** A connection now exists; open the data-source canvas without selecting a table. */
  const handleConnectionConnected = useCallback(
    (connection: WorkbookConnection) => {
      const existing = (state.workbook.connections ?? []).find(
        (entry) => entry.url === connection.url,
      );
      const stored = existing ? { ...connection, id: existing.id } : connection;
      const workbook: WorkbookState = {
        ...state.workbook,
        connections: [
          ...(state.workbook.connections ?? []).filter((entry) => entry.id !== stored.id),
          stored,
        ],
      };
      dispatch({ type: 'workbook/updated', workbook });
      setConnectionDraft(stored);
      setConnectOpen(false);
      setConnectInitial(undefined);
      setDataSourceOpen(true);
    },
    [dispatch, state.workbook],
  );

  /**
   * Saves a workbook-owned data source.
   *
   * Every fact cube becomes one registered remote dataset (with its attribute
   * joins). The workbook stores cube names and join definitions; the runtime
   * datasets are rebuilt from that definition here.
   */
  const handleSaveDataSource = useCallback(
    async (dataSource: WorkbookDataSource) => {
      const old = (state.workbook.dataSources ?? []).find(
        (entry) => entry.id === dataSource.id,
      );
      const oldNames = new Set((old?.factTables ?? []).map((table) => table.name));
      const connection =
        connectionDraft ??
        (state.workbook.connections ?? []).find(
          (entry) => entry.id === dataSource.connectionId,
        );
      if (!connection) throw new Error('The connection for this data source is missing.');

      // Remove runtime datasets for tables that no longer exist, then replace the
      // remaining registrations so cube/join edits take effect.
      for (const dataset of state.datasets) {
        if (oldNames.has(dataset.name) && dataset.engineUrl) {
          try {
            await deleteDataset(dataset.id);
          } catch {
            // A missing registration is already the desired state.
          }
        }
      }

      for (const table of dataSource.factTables) {
        await registerRemoteDataset({
          url: connection.url,
          dataset: table.cube,
          name: table.name,
          joins: table.joins.map((join) => ({
            cube: join.cube,
            using: join.using,
            attributes: [...join.attributes],
          })),
        });
      }

      const datasets = await app.refreshDatasets();
      const tables = new Set(dataSource.factTables.map((table) => table.id));
      const defaultTableId =
        dataSource.defaultTableId ?? dataSource.factTables[0]?.id ?? null;
      const workbook: WorkbookState = {
        ...state.workbook,
        dataSources: [
          ...(state.workbook.dataSources ?? []).filter((entry) => entry.id !== dataSource.id),
          dataSource,
        ],
        activeDataSourceId: dataSource.id,
      };
      if (connectionDraft) {
        workbook.connections = [
          ...(workbook.connections ?? []).filter((entry) => entry.id !== connectionDraft.id),
          connectionDraft,
        ];
      }
      workbook.sheets = workbook.sheets.map((sheet) => ({
        ...sheet,
        tableId: sheet.tableId && tables.has(sheet.tableId) ? sheet.tableId : defaultTableId ?? undefined,
      }));
      dispatch({ type: 'workbook/updated', workbook });

      const activeName = dataSource.factTables.find((table) => table.id === defaultTableId)?.name;
      const active = datasets.find((dataset) => dataset.name === activeName);
      if (active) dispatch({ type: 'dataset/activated', dataset: active, datasetId: active.id });
      setDataSourceOpen(false);
      showStatus(`Saved data source "${dataSource.name}"`);
    },
    [app, connectionDraft, dispatch, showStatus, state.datasets, state.workbook],
  );

  const openConnect = useCallback(
    (initial?: { url?: string; name?: string }) => {
      setConnectInitial(initial);
      setConnectOpen(true);
    },
    [],
  );

  const openDataSource = useCallback(() => {
    const source = app.activeDataSource;
    const connection = source
      ? (state.workbook.connections ?? []).find((entry) => entry.id === source.connectionId)
      : connectionDraft ??
        (state.workbook.connections ?? [])[0] ??
        (state.dataset?.engineUrl
          ? {
              id: 'connection-active',
              name: state.dataset?.name ?? 'Connection',
              url: state.dataset?.engineUrl ?? '',
            }
          : null);
    if (!connection) {
      openConnect();
      return;
    }
    setConnectionDraft(connection);
    setDataSourceOpen(true);
  }, [app.activeDataSource, connectionDraft, openConnect, state.dataset, state.workbook.connections]);

  const handleDisconnect = useCallback(async () => {
    const name = state.dataset?.name;
    if (!name) return;
    if (
      !window.confirm(
        `Disconnect "${name}"? This removes that fact cube from its data source and unregisters it from Plateau, then switches to another local source when one exists. Other fact cubes stay. The engine sign-out is separate, and the view will reset.`,
      )
    ) {
      return;
    }
    try {
      const removed = await app.disconnectDataset();
      setStatusNow(
        removed
          ? `Disconnected from ${removed}. Connect again to reach that engine.`
          : 'Disconnected',
      );
    } catch (error) {
      setStatusNow(error instanceof Error ? error.message : 'Could not disconnect');
    }
  }, [app, state.dataset, setStatusNow]);

  /*
   * A parameter's NAME is what calculated fields reference, so a rename or delete
   * while a draft still uses it would silently break that formula. Refuse until the
   * field is edited or removed; changing the VALUE is always safe and re-registers
   * the affected fields.
   */
  const parameterInUse = useCallback(
    (name: string) =>
      state.workbook.calculations.some((calculation) =>
        formulaReferencesParameter(calculation.formula, name),
      ),
    [state.workbook.calculations],
  );

  const saveParameter = useCallback(
    (parameter: WorkbookParameter) => {
      const previous = state.workbook.parameters.find((entry) => entry.id === parameter.id);
      if (
        previous &&
        previous.name.trim().toLowerCase() !== parameter.name.trim().toLowerCase() &&
        parameterInUse(previous.name)
      ) {
        showStatus(
          `Cannot rename "${previous.name}": a calculated field still references it. Edit that field first.`,
        );
        return;
      }
      dispatch({ type: 'parameter/saved', parameter });
      setParameterDialog(null);
      showStatus(`Saved parameter "${parameter.name}"`);
    },
    [dispatch, parameterInUse, showStatus, state.workbook.parameters],
  );

  const deleteParameter = useCallback(
    (parameter: WorkbookParameter) => {
      if (parameterInUse(parameter.name)) {
        showStatus(
          `Cannot delete "${parameter.name}": a calculated field still references it. Edit that field first.`,
        );
        return;
      }
      if (!window.confirm(`Delete the parameter "${parameter.name}"?`)) return;
      dispatch({ type: 'parameter/removed', parameterId: parameter.id });
      setParameterDialog(null);
      showStatus(`Deleted parameter "${parameter.name}"`);
    },
    [dispatch, parameterInUse, showStatus],
  );

  const saveHierarchy = useCallback(
    (hierarchy: WorkbookHierarchy) => {
      dispatch({ type: 'hierarchy/saved', hierarchy });
      setHierarchyDialog(null);
      showStatus(`Saved hierarchy "${hierarchy.name}"`);
    },
    [dispatch, showStatus],
  );

  const deleteHierarchy = useCallback(
    (hierarchy: WorkbookHierarchy) => {
      if (
        !window.confirm(
          `Delete the hierarchy "${hierarchy.name}"? Pills that drilled through it become plain fields.`,
        )
      ) {
        return;
      }
      dispatch({ type: 'hierarchy/removed', hierarchyId: hierarchy.id });
      setHierarchyDialog(null);
      showStatus(`Deleted hierarchy "${hierarchy.name}"`);
    },
    [dispatch, showStatus],
  );

  /** Click-to-add for a hierarchy level: it carries the drill path with it. */
  const handleHierarchyClick = useCallback(
    (hierarchy: WorkbookHierarchy, level: number) => {
      if (!activeSheet) return;
      const clamped = Math.min(Math.max(level, 0), hierarchy.fields.length - 1);
      const field = hierarchy.fields[clamped];
      const column = columns.find((entry) => entry.name === field);
      if (!column) {
        showStatus(`"${field}" is not a field of ${hierarchy.dataset}.`);
        return;
      }
      const target: ShelfId =
        activeSheet.shelves.columns.length === 0
          ? 'columns'
          : activeSheet.shelves.rows.length === 0
            ? 'rows'
            : 'columns';
      dispatch({
        type: 'sheet/encodingAdded',
        sheetId: activeSheet.id,
        shelf: target,
        encoding: makeEncoding(column, {
          hierarchyId: hierarchy.id,
          hierarchyName: hierarchy.name,
          hierarchyFields: [...hierarchy.fields],
          hierarchyLevel: clamped,
        }),
      });
    },
    [activeSheet, columns, dispatch, showStatus],
  );

  const handleDrillHierarchy = useCallback(
    (encodingId: string, delta: number) => {
      if (!activeSheet) return;
      dispatch({
        type: 'sheet/hierarchyDrill',
        sheetId: activeSheet.id,
        encodingId,
        delta,
      });
    },
    [activeSheet, dispatch],
  );

  const handleExport = useCallback(() => {
    if (!queryResult) return;
    download(
      `${activeSheet?.name ?? 'view'}.csv`,
      resultToCsv(queryResult.columns, queryResult.rows),
    );
  }, [queryResult, activeSheet]);

  const sheets = state.workbook.sheets;
  const queryDescription = useMemo(() => (spec ? describeQuery(spec) : 'No fields placed'), [spec]);

  /**
   * Dimensions a table calculation can be partitioned by.
   *
   * Only dimensions already on a shelf: partitioning by a field that is not in
   * the result has nothing to group by, so offering it would be a control that
   * cannot work.
   */
  const partitionOptions = useMemo(() => {
    if (!activeSheet) return [];
    const seen = new Set<string>();
    for (const shelfId of ENCODING_SHELVES) {
      for (const encoding of activeSheet.shelves[shelfId] ?? []) {
        if (encoding.kind === 'dimension') seen.add(encoding.field);
      }
    }
    return [...seen];
  }, [activeSheet]);

  return (
    <div className="app">
      {/* ---------------------------------------------------- command bar */}
      <header className="command-bar">
        <div className="brand">
          <span className="brand-mark">◧</span>
          <span className="brand-name">Plateau</span>
        </div>

        <div className="command-group">
          <label className="command-label" htmlFor="dataset-select">
            {app.activeDataSource ? 'Table' : 'Data source'}
          </label>
          {app.activeDataSource ? (
            <select
              id="dataset-select"
              value={activeSheet?.tableId ?? app.activeDataSource.defaultTableId ?? ''}
              onChange={(event) => {
                if (!activeSheet) return;
                dispatch({
                  type: 'sheet/table',
                  sheetId: activeSheet.id,
                  tableId: event.target.value,
                });
              }}
            >
              {app.activeDataSource.factTables.map((table) => (
                <option key={table.id} value={table.id}>
                  {table.name}
                </option>
              ))}
            </select>
          ) : (
            <select
              id="dataset-select"
              value={state.activeDatasetId ?? ''}
              onChange={(event) => void app.selectDataset(event.target.value)}
            >
              {state.datasets.map((dataset) => (
                <option key={dataset.id} value={dataset.id}>
                  {dataset.name} ({dataset.rowCount.toLocaleString()} rows)
                </option>
              ))}
            </select>
          )}
        </div>

        <label className="button-secondary file-button">
          Upload CSV
          <input id="csv-upload-input" type="file" accept=".csv,.tsv,.txt" onChange={handleFileInput} hidden />
        </label>

        <button type="button" className="button-secondary" onClick={() => openConnect()}>
          Connect
        </button>

        {app.activeDataSource && (
          <button
            type="button"
            className="button-secondary"
            onClick={openDataSource}
            title="Add or remove fact cubes, edit attribute joins, and choose the default cube"
          >
            Data source
          </button>
        )}

        {!app.activeDataSource && state.dataset?.engineUrl && (
          <button
            type="button"
            className="button-secondary"
            onClick={openDataSource}
            title="Open the data source editor for this remote source"
          >
            Data source
          </button>
        )}

        {/*
          Disconnect is about the ACTIVE fact cube's registration, which exists in
          both modes: a workbook-owned data source registers one runtime dataset per
          fact cube. Showing it only when no data source was active made it
          unreachable for every saved source.
        */}
        {state.dataset?.engineUrl && (
          <button
            type="button"
            className="button-secondary"
            onClick={() => void handleDisconnect()}
            title="Remove this fact cube from its data source and unregister it from Plateau. Other fact cubes stay; the engine sign-out is separate."
          >
            Disconnect
          </button>
        )}

        <button
          type="button"
          className="button-secondary"
          onClick={() => setCalcDialog({})}
          disabled={!state.activeDatasetId || !calculatedFieldsAvailable}
          title={
            calculatedFieldsAvailable
              ? undefined
              : 'This engine advertises no expression evaluator, so calculated fields cannot be created on it.'
          }
        >
          New calculated field
        </button>

        <button
          type="button"
          className="button-secondary"
          onClick={() => setBinsOpen(true)}
          disabled={!binsAvailable}
          title={binsAvailable ? 'Group a numeric measure into equal-width bins' : binsUnavailableReason}
        >
          Create bins
        </button>

        <div className="command-spacer" />

        {/*
          What the save state is, not just what a button does.
          The workbook autosaves, so "did the button work?" and "is my work safe?"
          were both unanswerable: feedback was three seconds in the footer.
        */}
        <span
          className={`workbook-state${dirty ? ' is-dirty' : ''}`}
          title={
            dirty
              ? 'The workbook has changes that are not in data/workbook.json yet. It autosaves shortly after a change; Save workbook writes it now.'
              : 'The workbook is saved in data/workbook.json. It autosaves shortly after each change; Save workbook writes it immediately.'
          }
        >
          {dirty ? 'Unsaved changes' : saveLabel ?? ''}
        </span>

        {/*
          One menu rather than five buttons: the workbook actions grew from "save"
          to a small group once files were added, and the command bar has no room
          for all of them.
        */}
        <div className="workbook-actions">
          <button
            type="button"
            className="button-secondary workbook-menu-trigger"
            onClick={() => setWorkbookMenuOpen((open) => !open)}
            aria-haspopup="menu"
            aria-expanded={workbookMenuOpen}
            title="Save, open, export or import the workbook"
          >
            Workbook <span aria-hidden="true">▾</span>
          </button>

          {workbookMenuOpen && (
            <>
              <div
                className="menu-backdrop"
                onClick={() => setWorkbookMenuOpen(false)}
                aria-hidden="true"
              />
              <div className="workbook-menu" role="menu" aria-label="Workbook">
                <button
                  type="button"
                  role="menuitem"
                  data-workbook-action="save"
                  onClick={() => {
                    setWorkbookMenuOpen(false);
                    void saveNow();
                  }}
                >
                  Save workbook
                  <span className="menu-hint">write data/workbook.json now</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  data-workbook-action="open"
                  onClick={() => {
                    setWorkbookMenuOpen(false);
                    void openSavedWorkbook();
                  }}
                >
                  Open saved workbook
                  <span className="menu-hint">reload the file on the server</span>
                </button>

                <div className="menu-divider" role="separator" />

                <button
                  type="button"
                  role="menuitem"
                  data-workbook-action="export"
                  onClick={() => {
                    setWorkbookMenuOpen(false);
                    exportWorkbookFile();
                  }}
                >
                  Download as JSON
                  <span className="menu-hint">a portable, hand-editable file</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  data-workbook-action="import"
                  onClick={() => {
                    setWorkbookMenuOpen(false);
                    workbookFileInput.current?.click();
                  }}
                >
                  Open from file
                  <span className="menu-hint">load a .json workbook</span>
                </button>

                <div className="menu-divider" role="separator" />

                <button
                  type="button"
                  role="menuitem"
                  data-workbook-action="restore"
                  disabled={!backupAvailable}
                  onClick={() => {
                    setWorkbookMenuOpen(false);
                    void restoreBackupNow();
                  }}
                  title={
                    backupAvailable
                      ? 'Replace the workbook with the previous generation. The current one is kept as the next backup.'
                      : 'No previous generation to restore yet. Save the workbook twice and the earlier save becomes restorable.'
                  }
                >
                  Restore backup
                  <span className="menu-hint">the generation before this one</span>
                </button>
              </div>
            </>
          )}

          {/* Hidden: the menu's "Open from file" presses it. */}
          <input
            ref={workbookFileInput}
            type="file"
            accept=".json,application/json"
            data-testid="workbook-file-input"
            onChange={handleWorkbookFileInput}
            hidden
          />
        </div>

        <button
          type="button"
          className="button-secondary"
          onClick={handleExport}
          disabled={!queryResult}
        >
          Export CSV
        </button>
      </header>

      {!state.loading && !state.dataset && (
        <div className="start-banner" role="status">
          <div>
            <strong>No data source yet.</strong> Plateau starts empty by design — upload a CSV or
            connect to an engine to build a view.
          </div>
          <div className="start-banner-actions">
            <button
              type="button"
              className="button-primary"
              onClick={() => document.getElementById('csv-upload-input')?.click()}
            >
              Upload CSV
            </button>
            <button type="button" className="button-secondary" onClick={() => openConnect()}>
              Connect to an engine
            </button>
          </div>
        </div>
      )}

      {state.workbook.view === 'dashboard' && app.activeDashboard ? (
        <div className="app-body">
          <DashboardView
            dashboard={app.activeDashboard}
            sheets={state.workbook.sheets}
            datasetId={state.activeDatasetId}
            datasetIdForSheet={(sheet) =>
              app.datasetForTable(
                sheet?.tableId ?? app.activeDataSource?.defaultTableId,
              )?.id ?? state.activeDatasetId
            }
            datasetRevision={(state.dataset?.columns ?? []).map((column) => column.name).join('|')}
            availableSheets={app.availableSheets}
            onAddPanel={(sheetId) =>
              dispatch({
                type: 'dashboard/panelAdded',
                dashboardId: app.activeDashboard!.id,
                sheetId,
              })
            }
            onSwapPanels={(fromPanelId, toPanelId) =>
              dispatch({
                type: 'dashboard/panelsSwapped',
                dashboardId: app.activeDashboard!.id,
                fromPanelId,
                toPanelId,
              })
            }
            onResizePanel={(panelId, w, h) =>
              dispatch({
                type: 'dashboard/panelResized',
                dashboardId: app.activeDashboard!.id,
                panelId,
                w,
                h,
              })
            }
            onRemovePanel={(panelId) =>
              dispatch({
                type: 'dashboard/panelRemoved',
                dashboardId: app.activeDashboard!.id,
                panelId,
              })
            }
            onOpenSheet={(sheetId) => dispatch({ type: 'sheet/selected', sheetId })}
          />
        </div>
      ) : (
      <div className="app-body">
        {/* ---------------------------------------------------- data pane */}
        {sidebarOpen && (
          <DataPane
            columns={columns}
            datasetName={state.dataset?.name ?? 'No data source'}
            search={search}
            onSearch={setSearch}
            onNewCalculatedField={() => setCalcDialog({})}
            onEditCalculatedField={(column) => {
              if (!column.isCalculated) {
                setCalcDialog({ formula: `[${column.name}]` });
                return;
              }
              /*
               * The server holds the RESOLVED formula (parameters are literals by
               * then). Editing must start from the workbook draft, which keeps the
               * `[Parameter]` reference; otherwise saving an edit would freeze the
               * value.
               */
              const draft = state.workbook.calculations.find(
                (calculation) =>
                  calculation.name.toLowerCase() === column.name.toLowerCase() &&
                  calculation.dataset.toLowerCase() ===
                    (state.dataset?.name ?? '').toLowerCase(),
              );
              setCalcDialog({
                name: column.name,
                formula: draft?.formula ?? column.formula,
                editing: true,
              });
            }}
            onRemoveCalculatedField={(name) => {
              void app.deleteCalculated(name).catch(() => undefined);
            }}
            onPreview={(column) => {
              setInspectedField(column);
              setInspectorTab('values');
            }}
            onFieldClick={handleFieldClick}
            sets={state.workbook.sets}
            onNewSet={(field) => setSetDialog({ field })}
            onEditSet={(set) => setSetDialog({ editing: set })}
            onDeleteSet={(setId) => app.deleteSet(setId)}
            onApplySet={(set, operator) => app.applySet(set, operator)}
            onCreateGroup={(field) => setGroupDialog({ field })}
            canGroup={groupsAvailable}
            groupUnavailableReason={groupsUnavailableReason}
            parameters={state.workbook.parameters}
            onNewParameter={() => setParameterDialog({})}
            onEditParameter={(parameter) => setParameterDialog({ existing: parameter })}
            onDeleteParameter={deleteParameter}
            onParameterValue={(id, value) =>
              dispatch({ type: 'parameter/valueChanged', parameterId: id, value })
            }
            hierarchies={state.workbook.hierarchies.filter(
              (hierarchy) => hierarchy.dataset === state.dataset?.name,
            )}
            onNewHierarchy={() => setHierarchyDialog({})}
            onEditHierarchy={(hierarchy) => setHierarchyDialog({ existing: hierarchy })}
            onDeleteHierarchy={deleteHierarchy}
            onHierarchyClick={handleHierarchyClick}
          />
        )}

        {/* ------------------------------------------------------ workspace */}
        <main className="workspace">
          <div className="workspace-toolbar">
            <button
              type="button"
              className="icon-button"
              title={sidebarOpen ? 'Hide data pane' : 'Show data pane'}
              onClick={() => setSidebarOpen((v) => !v)}
            >
              ☰
            </button>

            <div className="view-tabs">
              <button
                type="button"
                className={viewTab === 'viz' ? 'is-active' : ''}
                onClick={() => setViewTab('viz')}
              >
                View
              </button>
              <button
                type="button"
                className={viewTab === 'data' ? 'is-active' : ''}
                onClick={() => setViewTab('data')}
              >
                Data
              </button>
            </div>

            <div className="command-spacer" />

            <button
              type="button"
              className="button-secondary"
              onClick={() => activeSheet && dispatch({ type: 'sheet/cleared', sheetId: activeSheet.id })}
              disabled={!activeSheet || isSheetEmpty(activeSheet)}
            >
              Clear sheet
            </button>
          </div>

          <div className="shelf-area">
            <Shelf
              id="columns"
              label="Columns"
              encodings={activeSheet?.shelves.columns ?? []}
              hint="Drop a dimension or measure here"
              onDropPayload={handleDropPayload}
              onRemove={handleRemoveEncoding}
              onUpdate={handleUpdateEncoding}
              partitionOptions={partitionOptions}
              aggregations={app.allowedAggregations ?? undefined}
              onDrill={handleDrillHierarchy}
            />
            <Shelf
              id="rows"
              label="Rows"
              encodings={activeSheet?.shelves.rows ?? []}
              hint="Drop a dimension or measure here"
              onDropPayload={handleDropPayload}
              onRemove={handleRemoveEncoding}
              onUpdate={handleUpdateEncoding}
              partitionOptions={partitionOptions}
              aggregations={app.allowedAggregations ?? undefined}
              onDrill={handleDrillHierarchy}
            />
          </div>

          <div className="canvas-area">
            {activeSheet && (
              <MarksCard
                mark={activeSheet.mark}
                onMarkChange={(mark) =>
                  dispatch({ type: 'sheet/mark', sheetId: activeSheet.id, mark })
                }
                shelves={activeSheet.shelves}
                onDropPayload={handleDropPayload}
                onRemove={handleRemoveEncoding}
                onUpdate={handleUpdateEncoding}
                paneBy={activeSheet.paneBy}
                onPaneChange={(paneBy) =>
                  dispatch({ type: 'sheet/paneSplit', sheetId: activeSheet.id, paneBy })
                }
                splitMeasures={activeSheet.splitMeasures}
                onMeasureSplitChange={(splitMeasures) =>
                  dispatch({ type: 'sheet/measureSplit', sheetId: activeSheet.id, splitMeasures })
                }
                referenceLines={activeSheet.referenceLines ?? []}
                canReferenceLine={markHasValueAxis(effectiveMark(activeSheet))}
                columns={columns}
                onAddReferenceLine={(value, label) => {
                  const line: ReferenceLine = {
                    id: `refline-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
                    value,
                    ...(label ? { label } : {}),
                  };
                  dispatch({
                    type: 'sheet/referenceLines',
                    sheetId: activeSheet.id,
                    referenceLines: [...(activeSheet.referenceLines ?? []), line],
                  });
                }}
                onRemoveReferenceLine={(lineId) =>
                  dispatch({
                    type: 'sheet/referenceLines',
                    sheetId: activeSheet.id,
                    referenceLines: (activeSheet.referenceLines ?? []).filter(
                      (line) => line.id !== lineId,
                    ),
                  })
                }
                forecastPeriods={activeSheet.forecast?.periods}
                onForecastChange={(periods) =>
                  dispatch({ type: 'sheet/forecast', sheetId: activeSheet.id, periods })
                }
                canForecast={canForecast}
                lineStyle={activeSheet.lineStyle}
                lineStyleAvailable={
                  effectiveMark(activeSheet) === 'line' ||
                  effectiveMark(activeSheet) === 'area'
                }
                onLineStyleChange={(lineStyle) =>
                  dispatch({ type: 'sheet/lineStyle', sheetId: activeSheet.id, lineStyle })
                }
                heatPalette={activeSheet.palette}
                heatPaletteAvailable={effectiveMark(activeSheet) === 'heatmap'}
                onHeatPaletteChange={(palette) =>
                  dispatch({ type: 'sheet/palette', sheetId: activeSheet.id, palette })
                }
                sizeUnused={
                  (activeSheet.shelves.size ?? []).length > 0 &&
                  !['circle', 'square', 'scatter', 'treemap'].includes(effectiveMark(activeSheet))
                }
                onDrill={handleDrillHierarchy}
              />
            )}

            <div className="canvas">
              <ChartView
                sheet={activeSheet}
                result={queryResult}
                querying={querying}
                error={queryError}
                tab={viewTab}
                onRetry={app.retryQuery}
              />
            </div>
          </div>

          {activeSheet && (
            <FiltersPanel
              filters={activeSheet.filters}
              columns={columns}
              datasetId={state.activeDatasetId ?? ''}
              supportedOperators={app.allowedFilterOperators ?? undefined}
              supportedOperatorsByScope={app.allowedFilterOperatorsByScope ?? undefined}
              supportsDateRangeFilters={engineCapabilities?.supportsDateRangeFilters === true}
              onAdd={addFilter}
              onRemove={removeFilter}
            />
          )}
        </main>

        {/* ----------------------------------------------------- inspector */}
        <aside className="inspector">
          <div className="inspector-tabs">
            <button
              type="button"
              className={inspectorTab === 'values' ? 'is-active' : ''}
              onClick={() => setInspectorTab('values')}
            >
              Values
            </button>
            <button
              type="button"
              className={inspectorTab === 'query' ? 'is-active' : ''}
              onClick={() => setInspectorTab('query')}
            >
              Query
            </button>
          </div>

          {inspectorTab === 'values' && (
            <div className="inspector-body">
              {!inspectedField && (
                <p className="empty-note">
                  Double-click a field in the Data pane to inspect its distinct values.
                </p>
              )}
              {inspectedField && !inspectedColumn && (
                <p className="empty-note">
                  This field is no longer available in the active data source.
                </p>
              )}
              {inspectedColumn && (
                <>
                  <h3 className="inspector-title">{inspectedColumn.label}</h3>
                  <dl className="inspector-stats">
                    <div><dt>Type</dt><dd>{inspectedColumn.logicalType}</dd></div>
                    <div><dt>Role</dt><dd>{inspectedColumn.kind}</dd></div>
                    <div><dt>Distinct</dt><dd>{inspectedColumn.cardinality.toLocaleString()}</dd></div>
                    <div><dt>Nulls</dt><dd>{inspectedColumn.nullCount.toLocaleString()}</dd></div>
                    {inspectedColumn.min !== null && (
                      <div><dt>Min</dt><dd>{inspectedColumn.min.toLocaleString()}</dd></div>
                    )}
                    {inspectedColumn.max !== null && (
                      <div><dt>Max</dt><dd>{inspectedColumn.max.toLocaleString()}</dd></div>
                    )}
                  </dl>

                  {inspectedColumn.formula && (
                    <pre className="inspector-formula">{inspectedColumn.formula}</pre>
                  )}

                  <h4 className="inspector-subtitle">Most frequent values</h4>
                  <table className="value-table">
                    <tbody>
                      {inspectedValues.map((row, index) => (
                        <tr key={index}>
                          <td>{row[0] === null ? '(null)' : String(row[0]).slice(0, 40)}</td>
                          <td className="align-right">{String(row[1])}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {inspectedValues.length === 0 && <p className="empty-note">No values sampled.</p>}
                  <p className="inspector-footnote">Counts sampled from the first 400 rows.</p>
                </>
              )}
            </div>
          )}

          {inspectorTab === 'query' && (
            <div className="inspector-body">
              <h3 className="inspector-title">Generated query</h3>
              <pre className="query-preview">{queryDescription}</pre>

              {spec && (
                <>
                  <h4 className="inspector-subtitle">Engine request</h4>
                  <pre className="query-json">{JSON.stringify(spec, null, 2)}</pre>
                </>
              )}

              {queryResult && (
                <>
                  <h4 className="inspector-subtitle">Result</h4>
                  <dl className="inspector-stats">
                    <div><dt>Marks</dt><dd>{queryResult.rows.length.toLocaleString()}</dd></div>
                    <div><dt>Source rows</dt><dd>{queryResult.sourceRowCount.toLocaleString()}</dd></div>
                    <div><dt>Time</dt><dd>{queryResult.elapsedMs} ms</dd></div>
                  </dl>
                </>
              )}
            </div>
          )}
        </aside>
      </div>
      )}

      {/* ------------------------------------------ sheet + dashboard tabs */}
      <footer className="sheet-tabs">
        {/*
          The tabs live in their own strip so a workbook with many sheets scrolls
          horizontally instead of squeezing every tab until its name wraps. Before
          this, 14 sheets made each tab shrink below its text, and the footer — which
          is exactly one tab tall — overflowed with three-line labels.
        */}
        <div className="sheet-tab-strip">
          {sheets.map((sheet) => (
            <button
              key={sheet.id}
              type="button"
              title={sheet.name}
              className={`sheet-tab${
                state.workbook.view === 'sheet' && sheet.id === state.workbook.activeSheetId
                  ? ' is-active'
                  : ''
              }`}
              onClick={() => dispatch({ type: 'sheet/selected', sheetId: sheet.id })}
              onDoubleClick={() => {
                const name = window.prompt('Rename sheet', sheet.name);
                if (name?.trim()) dispatch({ type: 'sheet/renamed', sheetId: sheet.id, name: name.trim() });
              }}
            >
              <span className="sheet-tab-label">{sheet.name}</span>
              {sheets.length > 1 && (
                <span
                  className="sheet-tab-close"
                  role="button"
                  tabIndex={0}
                  onClick={(event) => {
                    event.stopPropagation();
                    dispatch({ type: 'sheet/removed', sheetId: sheet.id });
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') dispatch({ type: 'sheet/removed', sheetId: sheet.id });
                  }}
                >
                  ×
                </span>
              )}
            </button>
          ))}
          <button
            type="button"
            className="sheet-tab-add"
            title="New worksheet"
            onClick={() => dispatch({ type: 'sheet/added' })}
          >
            +
          </button>

          {state.workbook.dashboards.length > 0 && <span className="sheet-tabs-divider" />}

          {state.workbook.dashboards.map((dashboard) => (
            <button
              key={dashboard.id}
              type="button"
              title={dashboard.name}
              className={`sheet-tab dash-tab${
                state.workbook.view === 'dashboard' && dashboard.id === state.workbook.activeDashboardId
                  ? ' is-active'
                  : ''
              }`}
              onClick={() => dispatch({ type: 'dashboard/selected', dashboardId: dashboard.id })}
              onDoubleClick={() => {
                const name = window.prompt('Rename dashboard', dashboard.name);
                if (name?.trim()) {
                  dispatch({ type: 'dashboard/renamed', dashboardId: dashboard.id, name: name.trim() });
                }
              }}
            >
              <span className="dash-tab-icon" aria-hidden="true">▤</span>
              <span className="sheet-tab-label">{dashboard.name}</span>
              <span
                className="sheet-tab-close"
                role="button"
                tabIndex={0}
                title="Delete dashboard"
                onClick={(event) => {
                  event.stopPropagation();
                  dispatch({ type: 'dashboard/removed', dashboardId: dashboard.id });
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    dispatch({ type: 'dashboard/removed', dashboardId: dashboard.id });
                  }
                }}
              >
                ×
              </span>
            </button>
          ))}
          <button
            type="button"
            className="sheet-tab-add"
            title="New dashboard"
            onClick={() => dispatch({ type: 'dashboard/added' })}
          >
            ▤
          </button>
        </div>

        <div className="command-spacer" />
        {status && <span className="status-message">{status}</span>}
      </footer>

      {calcDialog && (
        <CalculatedFieldDialog          columns={columns}
          initialName={calcDialog.name}
          initialFormula={calcDialog.formula}
          editing={calcDialog.editing}
          capabilities={engineCapabilities}
          parameters={state.workbook.parameters}
          onClose={() => setCalcDialog(null)}
          onSubmit={async (name, formula, kind) => {
            const editingName = calcDialog.editing ? calcDialog.name : undefined;
            if (
              name.trim().toLowerCase() !== (editingName ?? '').toLowerCase() &&
              columns.some(
                (column) =>
                  column.name.toLowerCase() === name.trim().toLowerCase() &&
                  column.name.toLowerCase() !== (editingName ?? '').toLowerCase(),
              )
            ) {
              throw new Error(`A field named "${name}" already exists`);
            }
            /*
             * Editing is a replace: the server refuses a second field with the same
             * name, and a field's formula cannot be mutated in place. Remove the old
             * one first; if the new registration fails, put the old definition back
             * so an invalid edit does not silently delete the field.
             */
            if (editingName) {
              try {
                await app.deleteCalculated(editingName);
              } catch {
                // The field may already be gone after a server restart.
              }
            }
            try {
              await app.createCalculated(name, formula, kind);
            } catch (error) {
              if (editingName && calcDialog.formula) {
                try {
                  await app.createCalculated(editingName, calcDialog.formula, undefined);
                } catch {
                  // The old definition could not be restored; report the new failure.
                }
              }
              throw error;
            }
            showStatus(
              editingName
                ? `Updated calculated field "${name}"`
                : `Created calculated field "${name}"`,
            );
          }}
        />
      )}

      {parameterDialog && (
        <ParameterDialog
          existing={parameterDialog.existing}
          parameters={state.workbook.parameters}
          onSave={saveParameter}
          onDelete={deleteParameter}
          onClose={() => setParameterDialog(null)}
        />
      )}

      {hierarchyDialog && (
        <HierarchyDialog
          existing={hierarchyDialog.existing}
          hierarchies={state.workbook.hierarchies}
          columns={columns}
          dataset={state.dataset?.name ?? ''}
          engineUrl={state.dataset?.engineUrl}
          onSave={saveHierarchy}
          onDelete={deleteHierarchy}
          onClose={() => setHierarchyDialog(null)}
        />
      )}

      {binsOpen && (
        <BinsDialog
          columns={columns}
          onClose={() => setBinsOpen(false)}
          onSubmit={async (name, formula) => {
            await app.createCalculated(name, formula, 'dimension');
            showStatus(`Created bins "${name}"`);
          }}
        />
      )}

      {setDialog && (
        <SetDialog
          datasetId={state.activeDatasetId ?? ''}
          columns={columns}
          sets={state.workbook.sets}
          initialField={setDialog.field}
          editing={setDialog.editing}
          onClose={() => setSetDialog(null)}
          onSubmit={(set, applyAsFilter) => {
            app.saveSet(set);
            if (applyAsFilter) app.applySet(set, 'in');
            showStatus(`Saved set "${set.name}" (${set.members.length} members)`);
          }}
        />
      )}

      {groupDialog && (
        <GroupDialog
          datasetId={state.activeDatasetId ?? ''}
          columns={columns}
          initialField={groupDialog.field}
          onClose={() => setGroupDialog(null)}
          onSubmit={async (name, formula) => {
            await app.createCalculated(name, formula, 'dimension');
            showStatus(`Created group field "${name}"`);
          }}
        />
      )}

      {dataSourceOpen && connectionDraft && (
        <DataSourceScreen
          connection={connectionDraft}
          existing={
            state.workbook.dataSources?.find(
              (source) => source.connectionId === connectionDraft.id,
            ) ?? null
          }
          onClose={() => setDataSourceOpen(false)}
          onSave={handleSaveDataSource}
        />
      )}

      {connectOpen && (
        <ConnectionDialog
          initial={connectInitial}
          onClose={() => {
            setConnectOpen(false);
            setConnectInitial(undefined);
          }}
          onConnected={handleConnectionConnected}
        />
      )}

      {/*
        A query came back 401: the engine session expired (or was revoked). Show the
        sign-in form aimed at THE dataset's engine — not a generic error, and not an
        automatic retry, which would hammer an engine that requires auth.
      */}
      {app.loginRequired && (
        <div className="dialog-backdrop" onClick={app.dismissEngineLogin}>
          <div
            className="dialog dialog-narrow"
            role="dialog"
            aria-label="Sign in to the engine"
            onClick={(event) => event.stopPropagation()}
          >
            <header className="dialog-header">
              <h2>Sign in again</h2>
              <button
                type="button"
                className="icon-button"
                onClick={app.dismissEngineLogin}
                aria-label="Close"
              >
                ×
              </button>
            </header>
            <div className="dialog-body">
              <p className="calc-hint">
                The engine session for <code>{app.loginRequired.url}</code> has expired. Sign
                in to continue where you left off.
              </p>
              <EngineLoginForm
                url={app.loginRequired.url}
                submitLabel="Sign in and retry"
                onSuccess={app.engineSignedInAgain}
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default App;
