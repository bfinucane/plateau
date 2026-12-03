/**
 * The Marks card: mark type plus the visual encoding drop targets.
 */

import { Fragment, useState } from 'react';
import { getDragPayload, hasDragPayload, type DragPayload } from '../dnd';
import {
  HEAT_PALETTES,
  LINE_STYLES,
  MARK_TYPES,
  type Encoding,
  type LineStyle,
  type MarkType,
  type ReferenceLine,
  type ShelfId,
} from '../viewModel';
import { Pill } from './Shelf';
import type { ColumnInfo } from '../api';

interface MarksCardProps {
  mark: MarkType;
  onMarkChange: (mark: MarkType) => void;
  shelves: Record<ShelfId, Encoding[]>;
  onDropPayload: (shelf: ShelfId, payload: DragPayload, index?: number) => void;
  onRemove: (shelf: ShelfId, encodingId: string) => void;
  onUpdate: (encodingId: string, patch: Partial<Encoding>) => void;
  /** Dimension the view is repeated by, one pane per value. */
  paneBy?: string;
  onPaneChange: (paneBy?: string) => void;
  /** One pane per measure, for a text table. */
  splitMeasures?: boolean;
  onMeasureSplitChange: (split: boolean) => void;
  /** Constant lines on the value axis. Only offered for marks that have one. */
  referenceLines: ReferenceLine[];
  onAddReferenceLine: (value: number, label?: string) => void;
  onRemoveReferenceLine: (id: string) => void;
  canReferenceLine: boolean;
  /** Set when a trend projection is enabled; `undefined` means off. */
  forecastPeriods?: number;
  onForecastChange: (periods?: number) => void;
  /** A temporal single-series line/area view is on screen. */
  canForecast: boolean;
  /** Active data-source columns, for date-granularity-aware controls. */
  columns: ColumnInfo[];
  /** How the current line/area connects points; absent means straight. */
  lineStyle?: LineStyle;
  /** True when the effective mark is line or area. */
  lineStyleAvailable: boolean;
  onLineStyleChange: (style: LineStyle) => void;
  /** Heat-map colour ramp index; absent means the default blue. */
  heatPalette?: number;
  /** True when the effective mark is a heat map. */
  heatPaletteAvailable: boolean;
  onHeatPaletteChange: (palette: number) => void;
  /** A measure sits on Size but the effective mark does not read it. */
  sizeUnused?: boolean;
  /** Moves a hierarchy pill one level along its drill path. */
  onDrill?: (encodingId: string, delta: number) => void;
}

/** Formatting for the reference-line list; the chart formats its own labels. */
const formatLineValue = (value: number): string =>
  value.toLocaleString('en-US', { maximumFractionDigits: 2 });

/** The encodings that live on the Marks card, in Tableau's order. */
const MARK_SHELVES: { id: ShelfId; label: string; hint: string }[] = [
  { id: 'color', label: 'Color', hint: 'Drop a field to split marks by colour' },
  { id: 'size', label: 'Size', hint: 'Drop a measure to scale marks' },
  { id: 'label', label: 'Label', hint: 'Drop a field to show its value on the mark' },
  { id: 'detail', label: 'Detail', hint: 'Drop a field to increase the level of detail' },
  { id: 'tooltip', label: 'Tooltip', hint: 'Drop a field to add it to the tooltip' },
];

export function MarksCard({
  mark,
  onMarkChange,
  shelves,
  onDropPayload,
  onRemove,
  onUpdate,
  paneBy,
  onPaneChange,
  splitMeasures,
  onMeasureSplitChange,
  referenceLines,
  onAddReferenceLine,
  onRemoveReferenceLine,
  canReferenceLine,
  forecastPeriods,
  onForecastChange,
  canForecast,
  columns,
  lineStyle,
  lineStyleAvailable,
  onLineStyleChange,
  heatPalette,
  heatPaletteAvailable,
  onHeatPaletteChange,
  sizeUnused,
  onDrill,
}: MarksCardProps) {
  const [lineValue, setLineValue] = useState('');
  const [lineLabel, setLineLabel] = useState('');
  /**
   * Dimensions that could be split by.
   *
   * Only dimensions already on a shelf: the split partitions the returned rows,
   * so a field that is not in the result has nothing to partition. Offering it
   * would be a control that cannot work.
   */
  const paneOptions = (() => {
    const seen = new Set<string>();
    for (const shelf of MARK_SHELVES) {
      for (const encoding of shelves[shelf.id] ?? []) {
        if (encoding.kind === 'dimension') seen.add(encoding.field);
      }
    }
    for (const id of ['columns', 'rows'] as ShelfId[]) {
      for (const encoding of shelves[id] ?? []) {
        if (encoding.kind === 'dimension') seen.add(encoding.field);
      }
    }
    return [...seen];
  })();

  /**
   * Whether a measure split applies.
   *
   * Any mark: splitting divides the view by measure, and each pane draws whatever
   * the mark draws. Restricting it to the text mark confused "this is how people
   * usually use split" with "this is the only thing split can do" — and the split
   * is most useful precisely on a bar or line view of two measures.
   */
  const measureCount = (['columns', 'rows', 'detail', 'label'] as ShelfId[]).reduce(
    (count, id) => count + (shelves[id] ?? []).filter((e) => e.kind === 'measure').length,
    0,
  );
  const canSplitMeasures = measureCount >= 2;

  return (
    <div className="marks-card">
      <div className="marks-header">
        <span className="marks-title">Marks</span>
        <select
          className="mark-select"
          value={mark}
          onChange={(event) => onMarkChange(event.target.value as MarkType)}
          title="Mark type"
        >
          {MARK_TYPES.map((type) => (
            <option key={type.id} value={type.id} title={type.hint}>
              {type.label}
            </option>
          ))}
        </select>
      </div>

      {lineStyleAvailable && (
        <div className="marks-split marks-line-style">
          <label>
            <span>Line style</span>
            <select
              value={lineStyle ?? 'straight'}
              onChange={(event) => onLineStyleChange(event.target.value as LineStyle)}
              title="How the line connects its points"
            >
              {LINE_STYLES.map((style) => (
                <option key={style.id} value={style.id} title={style.hint}>
                  {style.label}
                </option>
              ))}
            </select>
          </label>
        </div>
      )}

      {heatPaletteAvailable && (
        <div className="marks-split marks-heat-palette">
          <label>
            <span>Color scale</span>
            <select
              value={heatPalette ?? 0}
              onChange={(event) => onHeatPaletteChange(Number(event.target.value))}
              title="Sequential colour ramp for the heat map"
            >
              {HEAT_PALETTES.map((entry) => (
                <option key={entry.id} value={entry.id} title={entry.hint}>
                  {entry.label}
                </option>
              ))}
            </select>
          </label>
        </div>
      )}

      {paneOptions.length > 0 && (
        <div className="marks-split">
          <label>
            <span>Small multiples</span>
            <select
              className="pane-select"
              value={paneBy ?? ''}
              onChange={(event) => onPaneChange(event.target.value || undefined)}
              title="Repeat the view once per value of this dimension"
            >
              <option value="">No split</option>
              {paneOptions.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </label>
        </div>
      )}

      {canSplitMeasures && (
        <div className="marks-split">
          <label className="marks-checkbox" title="One pane per measure">
            <input
              type="checkbox"
              className="measure-split-check"
              checked={Boolean(splitMeasures)}
              onChange={(event) => onMeasureSplitChange(event.target.checked)}
            />
            <span>One pane per measure</span>
          </label>
        </div>
      )}

      {canReferenceLine && (
        <div className="marks-reflines">
          <span className="marks-reflines-title">Reference lines</span>

          {referenceLines.length > 0 && (
            <ul className="refline-list">
              {referenceLines.map((line) => (
                <li key={line.id} className="refline-item">
                  <span className="refline-name">
                    {line.label?.trim() ? line.label.trim() : formatLineValue(line.value)}
                  </span>
                  {line.label?.trim() && (
                    <span className="refline-value">{formatLineValue(line.value)}</span>
                  )}
                  <button
                    type="button"
                    className="refline-remove"
                    title={`Remove reference line at ${formatLineValue(line.value)}`}
                    onClick={() => onRemoveReferenceLine(line.id)}
                  >
                    ×
                  </button>
                </li>
              ))}
            </ul>
          )}

          <form
            className="refline-form"
            onSubmit={(event) => {
              event.preventDefault();
              const value = Number(lineValue);
              if (!lineValue.trim() || !Number.isFinite(value)) return;
              onAddReferenceLine(value, lineLabel.trim() || undefined);
              setLineValue('');
              setLineLabel('');
            }}
          >
            <input
              type="number"
              step="any"
              className="refline-value-input"
              placeholder="Value"
              value={lineValue}
              onChange={(event) => setLineValue(event.target.value)}
              aria-label="Reference line value"
            />
            <input
              type="text"
              className="refline-label-input"
              placeholder="Label (optional)"
              value={lineLabel}
              onChange={(event) => setLineLabel(event.target.value)}
              aria-label="Reference line label"
            />
            <button
              type="submit"
              className="refline-add"
              disabled={!lineValue.trim() || !Number.isFinite(Number(lineValue))}
            >
              Add
            </button>
          </form>
        </div>
      )}

      {canForecast && (
        <div className="marks-reflines marks-forecast">
          <span className="marks-reflines-title">Forecast</span>
          <label className="marks-checkbox">
            <input
              type="checkbox"
              className="forecast-toggle"
              checked={Boolean(forecastPeriods)}
              onChange={(event) => onForecastChange(event.target.checked ? 6 : undefined)}
            />
            <span>Project ahead</span>
          </label>
          {forecastPeriods ? (
            <div className="refline-form">
              <input
                type="number"
                min={1}
                max={24}
                step={1}
                className="forecast-periods"
                value={forecastPeriods}
                onChange={(event) => {
                  const periods = Number(event.target.value);
                  if (Number.isInteger(periods) && periods >= 1 && periods <= 24) {
                    onForecastChange(periods);
                  }
                }}
                aria-label="Forecast periods"
              />
              <span className="forecast-suffix">periods (linear trend)</span>
            </div>
          ) : null}
          <p className="refline-hint">
            A straight-line projection over the values on screen; the engine is not asked
            to forecast.
          </p>
        </div>
      )}

      <div className="marks-body">
        {MARK_SHELVES.map((shelf) => (
          <Fragment key={shelf.id}>
            <MarkShelf
              id={shelf.id}
              label={shelf.label}
              hint={shelf.hint}
              encodings={shelves[shelf.id]}
              columns={columns}
              onDropPayload={onDropPayload}
              onRemove={onRemove}
              onUpdate={onUpdate}
              onDrill={onDrill}
            />
            {shelf.id === 'size' && sizeUnused && (
              <p className="marks-size-hint">
                Size is used by Circle, Square, Scatter and Treemap marks.
              </p>
            )}
          </Fragment>
        ))}
      </div>
    </div>
  );
}

interface MarkShelfProps {
  id: ShelfId;
  label: string;
  hint: string;
  encodings: Encoding[];
  columns: ColumnInfo[];
  onDropPayload: (shelf: ShelfId, payload: DragPayload, index?: number) => void;
  onRemove: (shelf: ShelfId, encodingId: string) => void;
  onUpdate: (encodingId: string, patch: Partial<Encoding>) => void;
  onDrill?: (encodingId: string, delta: number) => void;
}

function MarkShelf({
  id,
  label,
  hint,
  encodings,
  columns,
  onDropPayload,
  onRemove,
  onUpdate,
  onDrill,
}: MarkShelfProps) {
  return (
    <div className="mark-shelf-row">
      <span className="mark-shelf-label">{label}</span>
      <div
        className={`mark-shelf-drop${encodings.length === 0 ? ' is-empty' : ''}`}
        data-shelf={id}
        onDragOver={(event) => {
          if (!hasDragPayload(event)) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = 'copy';
        }}
        onDrop={(event) => {
          event.preventDefault();
          const payload = getDragPayload(event);
          if (payload) onDropPayload(id, payload);
        }}
      >
        {encodings.length === 0 ? (
          <span className="mark-shelf-hint" title={hint}>
            {label}
          </span>
        ) : (
          encodings.map((encoding, index) => (
            <Pill
              key={encoding.id}
              encoding={encoding}
              shelf={id}
              index={index}
              dateGranularity={
                columns.find((column) => column.name === encoding.field)?.dateGranularity
              }
              onRemove={() => onRemove(id, encoding.id)}
              onUpdate={(patch) => onUpdate(encoding.id, patch)}
              onDropBefore={(payload, at) => onDropPayload(id, payload, at)}
              onDrill={onDrill ? (delta) => onDrill(encoding.id, delta) : undefined}
            />
          ))
        )}
      </div>
    </div>
  );
}
