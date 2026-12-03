/**
 * Create/edit a drill hierarchy.
 *
 * A hierarchy is an ORDERED list of dimension fields. Clicking a field appends it
 * to the path; the arrows reorder it. Two levels are the minimum, because a
 * one-level drill path has nothing to drill to.
 */

import { useState } from 'react';
import type { ColumnInfo } from '../api';
import { createHierarchy, type WorkbookHierarchy } from '../viewModel';

interface HierarchyDialogProps {
  existing?: WorkbookHierarchy | null;
  hierarchies: WorkbookHierarchy[];
  /** Dimensions of the active data source. */
  columns: ColumnInfo[];
  dataset: string;
  engineUrl?: string;
  onSave: (hierarchy: WorkbookHierarchy) => void;
  onDelete?: (hierarchy: WorkbookHierarchy) => void;
  onClose: () => void;
}

export function HierarchyDialog({
  existing,
  hierarchies,
  columns,
  dataset,
  engineUrl,
  onSave,
  onDelete,
  onClose,
}: HierarchyDialogProps) {
  const dimensions = columns.filter((column) => column.kind === 'dimension');
  const [name, setName] = useState(existing?.name ?? '');
  const [selected, setSelected] = useState<string[]>(existing?.fields ?? []);

  const labelFor = (field: string) =>
    dimensions.find((column) => column.name === field)?.label ?? field;

  const nameProblem = (() => {
    const trimmed = name.trim();
    if (!trimmed) return 'Give the hierarchy a name.';
    if (
      hierarchies.some(
        (hierarchy) =>
          hierarchy.id !== existing?.id &&
          hierarchy.name.trim().toLowerCase() === trimmed.toLowerCase(),
      )
    ) {
      return `A hierarchy named "${trimmed}" already exists.`;
    }
    return null;
  })();

  const problem =
    nameProblem ??
    (selected.length < 2 ? 'Choose at least two levels.' : null) ??
    (selected.some((field) => !dimensions.some((column) => column.name === field))
      ? 'A selected field is not in the active data source.'
      : null);

  const toggle = (field: string) => {
    setSelected((current) =>
      current.includes(field)
        ? current.filter((entry) => entry !== field)
        : [...current, field],
    );
  };

  const move = (index: number, delta: number) => {
    setSelected((current) => {
      const next = [...current];
      const target = index + delta;
      if (target < 0 || target >= next.length) return current;
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
  };

  const save = () => {
    if (problem) return;
    onSave(
      existing
        ? { ...existing, name: name.trim(), dataset, engineUrl, fields: selected }
        : createHierarchy(name.trim(), dataset, selected, engineUrl),
    );
  };

  return (
    <div className="dialog-backdrop" onClick={onClose}>
      <div
        className="dialog dialog-narrow"
        role="dialog"
        aria-label={existing ? 'Edit hierarchy' : 'New hierarchy'}
        onClick={(event) => event.stopPropagation()}
      >
        <header className="dialog-header">
          <h2>{existing ? 'Edit hierarchy' : 'New hierarchy'}</h2>
          <button type="button" className="icon-button" onClick={onClose} aria-label="Close">
            ×
          </button>
        </header>

        <div className="calc-body">
          <div className="calc-main">
            <p className="calc-hint">
              Levels drill in the order below. Put the hierarchy on a shelf, then use
              the arrows on its pill to drill up and down.
            </p>

            <label className="calc-field">
              <span>Name</span>
              <input
                type="text"
                autoFocus
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="Product"
              />
            </label>

            <div className="calc-field">
              <span>Levels (in drill order)</span>
              {selected.length === 0 ? (
                <p className="empty-note">Click dimension fields below to add levels.</p>
              ) : (
                <ol className="hierarchy-selected">
                  {selected.map((field, index) => (
                    <li key={field} className="hierarchy-selected-row">
                      <span>
                        {index + 1}. {labelFor(field)}
                      </span>
                      <button
                        type="button"
                        className="link-button"
                        title="Move up"
                        disabled={index === 0}
                        onClick={() => move(index, -1)}
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        className="link-button"
                        title="Move down"
                        disabled={index === selected.length - 1}
                        onClick={() => move(index, 1)}
                      >
                        ↓
                      </button>
                      <button
                        type="button"
                        className="link-button danger"
                        title="Remove level"
                        onClick={() => toggle(field)}
                      >
                        ×
                      </button>
                    </li>
                  ))}
                </ol>
              )}
            </div>

            <div className="calc-field">
              <span>Available dimensions</span>
              <div className="hierarchy-field-list">
                {dimensions.map((column) => (
                  <label key={column.name} className="marks-checkbox">
                    <input
                      type="checkbox"
                      checked={selected.includes(column.name)}
                      onChange={() => toggle(column.name)}
                    />
                    <span>{column.label}</span>
                  </label>
                ))}
              </div>
            </div>

            {problem && <p className="calc-error">{problem}</p>}
          </div>
        </div>

        <footer className="dialog-footer">
          {existing && onDelete && (
            <button
              type="button"
              className="button-secondary danger"
              onClick={() => onDelete(existing)}
            >
              Delete
            </button>
          )}
          <div className="command-spacer" />
          <button type="button" className="button-secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="button-primary" onClick={save} disabled={Boolean(problem)}>
            {existing ? 'Save hierarchy' : 'Create hierarchy'}
          </button>
        </footer>
      </div>
    </div>
  );
}
