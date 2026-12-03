/**
 * The data pane: every field in the active dataset, split into dimensions and
 * measures, with search and calculated-field management.
 */

import { Fragment, useEffect, useMemo, useState } from 'react';
import type { CellValue, ColumnInfo } from './../api';
import { setDragPayload } from './../dnd';
import { memberColumns, type WorkbookSet } from '../sets';
import type { WorkbookParameter } from '../parameters';
import { parameterOptionLabel } from '../parameters';
import type { WorkbookHierarchy } from '../viewModel';

interface DataPaneProps {
  columns: ColumnInfo[];
  datasetName: string;
  search: string;
  onSearch: (value: string) => void;
  onNewCalculatedField: () => void;
  onEditCalculatedField: (column: ColumnInfo) => void;
  onRemoveCalculatedField: (name: string) => void;
  onPreview: (column: ColumnInfo) => void;
  /** Adds the field to the most appropriate shelf. */
  onFieldClick: (column: ColumnInfo) => void;
  /** Named member selections defined in this workbook. */
  sets: WorkbookSet[];
  onNewSet: (field?: string) => void;
  onEditSet: (set: WorkbookSet) => void;
  onDeleteSet: (setId: string) => void;
  onApplySet: (set: WorkbookSet, operator: 'in' | 'notIn') => void;
  /** Opens the group dialog for a dimension. Groups are local-only. */
  onCreateGroup: (field: string) => void;
  canGroup: boolean;
  groupUnavailableReason?: string;
  /** Workbook-owned parameters. */
  parameters: WorkbookParameter[];
  onNewParameter: () => void;
  onEditParameter: (parameter: WorkbookParameter) => void;
  onDeleteParameter: (parameter: WorkbookParameter) => void;
  onParameterValue: (id: string, value: CellValue) => void;
  /** Drill paths for the active data source. */
  hierarchies: WorkbookHierarchy[];
  onNewHierarchy: () => void;
  onEditHierarchy: (hierarchy: WorkbookHierarchy) => void;
  onDeleteHierarchy: (hierarchy: WorkbookHierarchy) => void;
  onHierarchyClick: (hierarchy: WorkbookHierarchy, level: number) => void;
}

/** Icon glyph hinting at the field's type, mirroring Tableau's field icons. */
function typeGlyph(column: ColumnInfo): string {
  if (column.isCalculated) return 'ƒ';
  switch (column.logicalType) {
    case 'integer':
    case 'real':
      return '#';
    case 'date':
    case 'datetime':
      return '📅';
    case 'boolean':
      return '◑';
    default:
      return 'Abc';
  }
}

function matchesSearch(column: ColumnInfo, query: string): boolean {
  if (!query) return true;
  const needle = query.toLowerCase();
  return (
    column.name.toLowerCase().includes(needle) ||
    column.label.toLowerCase().includes(needle) ||
    (column.formula ?? '').toLowerCase().includes(needle)
  );
}

export function DataPane({
  columns,
  datasetName,
  search,
  onSearch,
  onNewCalculatedField,
  onEditCalculatedField,
  onRemoveCalculatedField,
  onPreview,
  onFieldClick,
  sets,
  onNewSet,
  onEditSet,
  onDeleteSet,
  onApplySet,
  onCreateGroup,
  canGroup,
  groupUnavailableReason,
  parameters,
  onNewParameter,
  onEditParameter,
  onDeleteParameter,
  onParameterValue,
  hierarchies,
  onNewHierarchy,
  onEditHierarchy,
  onDeleteHierarchy,
  onHierarchyClick,
}: DataPaneProps) {
  const [showDimensions, setShowDimensions] = useState(true);
  const [showMeasures, setShowMeasures] = useState(true);
  const [showAttributes, setShowAttributes] = useState(true);
  const [showSets, setShowSets] = useState(true);
  const [showParameters, setShowParameters] = useState(true);
  const [showHierarchies, setShowHierarchies] = useState(true);
  const [contextColumn, setContextColumn] = useState<ColumnInfo | null>(null);

  const { dimensions, measures, attributesByKey, orphanAttributes } = useMemo(() => {
    const filtered = columns.filter((column) => matchesSearch(column, search));
    const attributeColumns = filtered.filter((c) => c.kind === 'dimension' && c.joinedVia);
    const dimensionColumns = filtered.filter((c) => c.kind === 'dimension' && !c.joinedVia);

    // Grouped by key so each attribute can be rendered under its own dimension.
    const byKey = new Map<string, ColumnInfo[]>();
    for (const attribute of attributeColumns) {
      const key = attribute.joinedVia as string;
      byKey.set(key, [...(byKey.get(key) ?? []), attribute]);
    }

    const dimensionNames = new Set(dimensionColumns.map((column) => column.name));

    return {
      // Joined attributes are dimensions to the engine, but they are not
      // dimensions of this dataset: they arrive through a join, one row per key.
      // Counting them as dimensions made the pane claim 4 where the data has 3.
      attributesByKey: byKey,
      // An attribute whose key is not present cannot be nested anywhere.
      orphanAttributes: attributeColumns.filter(
        (attribute) => !dimensionNames.has(attribute.joinedVia as string),
      ),
      dimensions: dimensionColumns,
      measures: filtered.filter((c) => c.kind === 'measure'),
    };
  }, [columns, search]);

  const renderField = (column: ColumnInfo, indented = false) => (
    <li key={column.name}>
      <div
        className={`field-row${column.isCalculated ? ' is-calculated' : ''}${indented ? ' field-row-indented' : ''}`}
        draggable
        onDragStart={(event) => setDragPayload(event, { type: 'field', column })}
        onClick={() => onFieldClick(column)}
        onDoubleClick={() => onPreview(column)}
        onContextMenu={(event) => {
          event.preventDefault();
          setContextColumn(contextColumn?.name === column.name ? null : column);
        }}
        title={
          column.isCalculated
            ? `Calculated field: ${column.formula}`
            : column.joinedVia
              ? `Joined attribute · keyed on ${column.joinedVia} · ${column.cardinality.toLocaleString()} distinct value(s)`
              : `${column.logicalType} · ${column.cardinality.toLocaleString()} distinct value(s)${
                  column.nullCount ? ` · ${column.nullCount} null(s)` : ''
                }`
        }
      >
        <span className={`field-icon type-${column.dataType}`}>{typeGlyph(column)}</span>
        <span className="field-name">{column.label}</span>
        {column.isCalculated && <span className="field-badge">calc</span>}
        {/*
          Says where an attribute came from. Without it the pane offers "Manager"
          as though it were a column of the dataset, and the association with
          Region — the reason it behaves differently — is invisible.
        */}
        {column.joinedVia && (
          <span className="field-badge field-badge-join" title={`Joined attribute, keyed on ${column.joinedVia}`}>
            {column.joinedVia}
          </span>
        )}
      </div>

      {contextColumn?.name === column.name && (
        <div className="field-menu">
          <button type="button" onClick={() => { onPreview(column); setContextColumn(null); }}>
            View values
          </button>
          {column.isCalculated ? (
            <>
              <button type="button" onClick={() => { onEditCalculatedField(column); setContextColumn(null); }}>
                Edit formula
              </button>
              <button
                type="button"
                className="danger"
                onClick={() => { onRemoveCalculatedField(column.name); setContextColumn(null); }}
              >
                Delete field
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={() => { onEditCalculatedField(column); setContextColumn(null); }}
              >
                Create calculated field from this
              </button>
              {memberColumns([column]).length > 0 && (
                <>
                  <button
                    type="button"
                    onClick={() => { onNewSet(column.name); setContextColumn(null); }}
                  >
                    Create set from this field
                  </button>
                  <button
                    type="button"
                    disabled={!canGroup}
                    title={canGroup ? undefined : groupUnavailableReason}
                    onClick={() => { onCreateGroup(column.name); setContextColumn(null); }}
                  >
                    Create group from this field
                  </button>
                </>
              )}
            </>
          )}
        </div>
      )}
    </li>
  );

  return (
    <aside className="data-pane">
      <header className="pane-header">
        <span className="pane-title">Data</span>
      </header>

      <div className="data-source">
        <span className="data-source-icon">▦</span>
        <span className="data-source-name" title={datasetName}>{datasetName}</span>
      </div>

      <div className="data-search">
        <input
          type="search"
          placeholder="Search fields"
          value={search}
          onChange={(event) => onSearch(event.target.value)}
        />
        <button type="button" className="icon-button" onClick={onNewCalculatedField} title="Create calculated field">
          ƒ
        </button>
      </div>

      <div className="data-lists">
        <section className="data-section">
          <button
            type="button"
            className="section-toggle"
            onClick={() => setShowDimensions((v) => !v)}
            aria-expanded={showDimensions}
          >
            <span className="caret">{showDimensions ? '▾' : '▸'}</span>
            Dimensions
            <span className="count">{dimensions.length}</span>
          </button>
          {showDimensions && (
            <ul className="field-list">
              {dimensions.length === 0 && <li className="empty-note">No dimensions</li>}
              {/*
                An attribute is listed immediately BELOW the dimension it keys on,
                indented, rather than in a group of its own: it belongs to that
                dimension, and a separate section said so only by its heading.

                Attributes whose key is not in the dataset still fall through to
                their own group below, so nothing can go missing.
              */}
              {dimensions.map((dimension) => (
                <Fragment key={dimension.name}>
                  {renderField(dimension)}
                  {(attributesByKey.get(dimension.name) ?? []).map((attribute) => (
                    <Fragment key={attribute.name}>{renderField(attribute, true)}</Fragment>
                  ))}
                </Fragment>
              ))}
            </ul>
          )}
        </section>

        {/*
          A hierarchy is an ordered drill path, not a field: it is listed as one row
          with its levels indented beneath. Dragging or clicking the parent starts at
          the top level; a level row starts at that level.
        */}
        <section className="data-section data-section-hierarchies">
          <button
            type="button"
            className="section-toggle"
            onClick={() => setShowHierarchies((v) => !v)}
            aria-expanded={showHierarchies}
          >
            <span className="caret">{showHierarchies ? '▾' : '▸'}</span>
            Hierarchies
            <span className="count">{hierarchies.length}</span>
          </button>
          {showHierarchies && (
            <>
              <ul className="field-list">
                {hierarchies.length === 0 && (
                  <li className="empty-note">Group dimensions into a drill path.</li>
                )}
                {hierarchies.map((hierarchy) => (
                  <li key={hierarchy.id}>
                    <div
                      className="field-row hierarchy-row"
                      draggable
                      title={`Drag "${hierarchy.name}" to a shelf, or click to add its top level`}
                      onDragStart={(event) =>
                        setDragPayload(event, { type: 'hierarchy', hierarchy })
                      }
                      onClick={() => onHierarchyClick(hierarchy, 0)}
                    >
                      <span className="field-icon hierarchy-icon">H</span>
                      <span className="field-name">{hierarchy.name}</span>
                      <span className="field-badge">{hierarchy.fields.length}</span>
                      <button
                        type="button"
                        className="link-button"
                        title="Edit hierarchy"
                        onMouseDown={(event) => event.stopPropagation()}
                        onClick={(event) => {
                          event.stopPropagation();
                          onEditHierarchy(hierarchy);
                        }}
                      >
                        ✎
                      </button>
                      <button
                        type="button"
                        className="link-button danger"
                        title="Delete hierarchy"
                        onMouseDown={(event) => event.stopPropagation()}
                        onClick={(event) => {
                          event.stopPropagation();
                          onDeleteHierarchy(hierarchy);
                        }}
                      >
                        ×
                      </button>
                    </div>
                    <ul className="field-list hierarchy-levels">
                      {hierarchy.fields.map((field, level) => (
                        <li key={field}>
                          <div
                            className="field-row hierarchy-level"
                            draggable
                            title={`Drag "${field}" (level ${level + 1} of ${hierarchy.fields.length})`}
                            onDragStart={(event) =>
                              setDragPayload(event, { type: 'hierarchy', hierarchy, level })
                            }
                            onClick={() => onHierarchyClick(hierarchy, level)}
                          >
                            <span className="field-icon hierarchy-level-icon">{level + 1}</span>
                            <span className="field-name">
                              {columns.find((column) => column.name === field)?.label ?? field}
                            </span>
                          </div>
                        </li>
                      ))}
                    </ul>
                  </li>
                ))}
              </ul>
              <button type="button" className="link-button set-new" onClick={onNewHierarchy}>
                + New hierarchy
              </button>
            </>
          )}
        </section>

        {/*
          Only attributes whose key is missing land here. Nesting under the key is
          the normal case, handled in the Dimensions list above.
        */}
        {orphanAttributes.length > 0 && (
          <section className="data-section data-section-attributes">
            <button
              type="button"
              className="section-toggle"
              onClick={() => setShowAttributes((v) => !v)}
              aria-expanded={showAttributes}
            >
              <span className="caret">{showAttributes ? '▾' : '▸'}</span>
              Attached attributes
              <span className="count">{orphanAttributes.length}</span>
            </button>
            {showAttributes && (
              <ul className="field-list field-list-indented">
                {orphanAttributes.map((attribute) => renderField(attribute, true))}
              </ul>
            )}
          </section>
        )}

        {/*
          Sets are saved member selections, not fields of the dataset: they are listed
          separately so they are reusable across sheets and never mistaken for columns.
        */}
        <section className="data-section data-section-sets">
          <button
            type="button"
            className="section-toggle"
            onClick={() => setShowSets((v) => !v)}
            aria-expanded={showSets}
          >
            <span className="caret">{showSets ? '▾' : '▸'}</span>
            Sets
            <span className="count">{sets.length}</span>
          </button>
          {showSets && (
            <>
              <ul className="field-list">
                {sets.length === 0 && (
                  <li className="empty-note">
                    Right-click a dimension to create a set, or use New set.
                  </li>
                )}
                {sets.map((set) => (
                  <li key={set.id}>
                    <div
                      className="field-row set-row"
                      title={`${set.field} · ${set.members.length} member(s)`}
                    >
                      <span className="field-icon">⊂</span>
                      <span className="field-name">{set.name}</span>
                      <span className="field-badge">{set.members.length}</span>
                      <span className="set-actions">
                        <button
                          type="button"
                          className="link-button set-apply-in"
                          title="Filter this sheet to the members in the set"
                          onClick={() => onApplySet(set, 'in')}
                        >
                          In
                        </button>
                        <button
                          type="button"
                          className="link-button set-apply-out"
                          title="Exclude the members in the set"
                          onClick={() => onApplySet(set, 'notIn')}
                        >
                          Out
                        </button>
                        <button
                          type="button"
                          className="link-button"
                          title="Edit set"
                          onClick={() => onEditSet(set)}
                        >
                          ✎
                        </button>
                        <button
                          type="button"
                          className="link-button danger"
                          title="Delete set"
                          onClick={() => onDeleteSet(set.id)}
                        >
                          ×
                        </button>
                      </span>
                    </div>
                  </li>
                ))}
              </ul>
              <button type="button" className="link-button set-new" onClick={() => onNewSet()}>
                + New set
              </button>
            </>
          )}
        </section>

        <section className="data-section">
          <button
            type="button"
            className="section-toggle"
            onClick={() => setShowMeasures((v) => !v)}
            aria-expanded={showMeasures}
          >
            <span className="caret">{showMeasures ? '▾' : '▸'}</span>
            Measures
            <span className="count">{measures.length}</span>
          </button>
          {showMeasures && (
            <ul className="field-list">
              {measures.length === 0 && <li className="empty-note">No measures</li>}
              {measures.map((measure) => renderField(measure))}
            </ul>
          )}
        </section>

        {/*
          Parameters are workbook values, not columns: they are listed after the
          data so they are never mistaken for a field. Their controls live on the
          row, so changing a value is one click rather than a dialog round trip.
        */}
        <section className="data-section data-section-parameters">
          <button
            type="button"
            className="section-toggle"
            onClick={() => setShowParameters((v) => !v)}
            aria-expanded={showParameters}
          >
            <span className="caret">{showParameters ? '▾' : '▸'}</span>
            Parameters
            <span className="count">{parameters.length}</span>
          </button>
          {showParameters && (
            <>
              <ul className="field-list">
                {parameters.length === 0 && (
                  <li className="empty-note">
                    Use a parameter in a calculated field, for example [Target].
                  </li>
                )}
                {parameters.map((parameter) => (
                  <ParameterRow
                    key={parameter.id}
                    parameter={parameter}
                    onEdit={onEditParameter}
                    onDelete={onDeleteParameter}
                    onValue={onParameterValue}
                  />
                ))}
              </ul>
              <button type="button" className="link-button set-new" onClick={onNewParameter}>
                + New parameter
              </button>
            </>
          )}
        </section>
      </div>

      <footer className="data-pane-footer">
        Drag a field onto Columns, Rows, or the Marks card. Right-click a dimension for
        sets and groups.
      </footer>
    </aside>
  );
}

interface ParameterRowProps {
  parameter: WorkbookParameter;
  onEdit: (parameter: WorkbookParameter) => void;
  onDelete: (parameter: WorkbookParameter) => void;
  onValue: (id: string, value: CellValue) => void;
}

/**
 * One parameter and its current-value control.
 *
 * Text and number values commit on blur/Enter rather than on every keystroke: a
 * value change re-registers the calculated fields that use it, so committing each
 * intermediate string ("1", "10", "100") would fire a query per character.
 */
function ParameterRow({ parameter, onEdit, onDelete, onValue }: ParameterRowProps) {
  const [draft, setDraft] = useState(String(parameter.value ?? ''));

  useEffect(() => {
    setDraft(String(parameter.value ?? ''));
  }, [parameter.value]);

  const commitText = () => {
    if (parameter.type === 'number') {
      const numeric = Number(draft);
      if (Number.isFinite(numeric)) {
        if (numeric !== parameter.value) onValue(parameter.id, numeric);
      } else {
        setDraft(String(parameter.value ?? ''));
      }
      return;
    }
    if (draft !== parameter.value) onValue(parameter.id, draft);
  };

  return (
    <li>
      <div className="field-row parameter-row" title={`Parameter · ${parameter.type}`}>
        <span className="field-icon parameter-icon">P</span>
        <span className="field-name">{parameter.name}</span>
        <span className="parameter-control">
          {parameter.type === 'boolean' ? (
            <input
              type="checkbox"
              checked={Boolean(parameter.value)}
              onChange={(event) => onValue(parameter.id, event.target.checked)}
              title="Current value"
            />
          ) : parameter.type === 'list' ? (
            <select
              value={String(parameter.value ?? '')}
              onChange={(event) => onValue(parameter.id, event.target.value)}
              title="Current value"
            >
              {(parameter.allowed ?? []).map((value) => (
                <option key={value} value={value} title={value}>
                  {parameterOptionLabel(parameter, value)}
                </option>
              ))}
            </select>
          ) : (
            <input
              type={parameter.type === 'number' ? 'number' : 'text'}
              step={parameter.type === 'number' ? 'any' : undefined}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onBlur={commitText}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  commitText();
                  (event.target as HTMLInputElement).blur();
                }
              }}
              title="Current value"
            />
          )}
        </span>
        <span className="set-actions">
          <button
            type="button"
            className="link-button"
            title="Edit parameter"
            onClick={() => onEdit(parameter)}
          >
            ✎
          </button>
          <button
            type="button"
            className="link-button danger"
            title="Delete parameter"
            onClick={() => onDelete(parameter)}
          >
            ×
          </button>
        </span>
      </div>
    </li>
  );
}
