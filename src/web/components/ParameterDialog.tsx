/**
 * Create/edit parameter dialog.
 *
 * A parameter is a named scalar owned by the workbook. The dialog keeps the
 * definition deliberately small: a name, a type, the current value, and (for a
 * list) the allowed values. There is no data binding here: parameters are not
 * columns, and the value is substituted into calculated-field formulas.
 */

import { useState } from 'react';
import {
  coerceParameterValue,
  createParameter,
  normaliseLabels,
  parameterOptionLabel,
  parameterProblem,
  type ParameterType,
  type WorkbookParameter,
} from '../parameters';

interface ParameterDialogProps {
  existing?: WorkbookParameter | null;
  /** Every parameter in the workbook, for the name-uniqueness check. */
  parameters: WorkbookParameter[];
  onSave: (parameter: WorkbookParameter) => void;
  onDelete?: (parameter: WorkbookParameter) => void;
  onClose: () => void;
}

const TYPE_OPTIONS: { id: ParameterType; label: string }[] = [
  { id: 'number', label: 'Number' },
  { id: 'string', label: 'Text' },
  { id: 'boolean', label: 'True / False' },
  { id: 'list', label: 'List' },
];

function listValues(text: string): string[] {
  const seen = new Set<string>();
  const values: string[] = [];
  for (const raw of text.split(/[\n,]/)) {
    const value = raw.trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    values.push(value);
  }
  return values;
}

/** Parses `value=label` lines; only labels for an allowed value are kept. */
function labelMap(text: string, allowed: string[]): Record<string, string> | undefined {
  const labels: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const at = line.indexOf('=');
    if (at < 0) continue;
    const value = line.slice(0, at).trim();
    const label = line.slice(at + 1).trim();
    if (value && label) labels[value] = label;
  }
  return normaliseLabels(labels, allowed);
}

export function ParameterDialog({
  existing,
  parameters,
  onSave,
  onDelete,
  onClose,
}: ParameterDialogProps) {
  const [name, setName] = useState(existing?.name ?? '');
  const [type, setType] = useState<ParameterType>(existing?.type ?? 'number');
  const [numberText, setNumberText] = useState(
    existing?.type === 'number' ? String(existing.value) : '1',
  );
  const [textValue, setTextValue] = useState(
    existing?.type === 'string' ? String(existing.value ?? '') : '',
  );
  const [boolValue, setBoolValue] = useState(
    existing?.type === 'boolean' ? Boolean(existing.value) : true,
  );
  const [allowedText, setAllowedText] = useState(
    existing?.type === 'list' ? (existing.allowed ?? []).join('\n') : '',
  );
  const [labelsText, setLabelsText] = useState(
    existing?.type === 'list' && existing.labels
      ? Object.entries(existing.labels)
          .map(([value, label]) => `${value}=${label}`)
          .join('\n')
      : '',
  );
  const [listValue, setListValue] = useState(
    existing?.type === 'list' ? String(existing.value ?? '') : '',
  );

  const allowed = listValues(allowedText);
  const labels = type === 'list' ? labelMap(labelsText, allowed) : undefined;
  const currentValue = (() => {
    if (type === 'number') {
      const numeric = Number(numberText);
      return Number.isFinite(numeric) ? numeric : numberText;
    }
    if (type === 'boolean') return boolValue;
    if (type === 'list') {
      return allowed.includes(listValue) ? listValue : allowed[0] ?? '';
    }
    return textValue;
  })();

  const candidate: WorkbookParameter = {
    id: existing?.id ?? 'parameter-draft',
    name: name.trim(),
    type,
    value: currentValue,
    ...(type === 'list'
      ? { allowed, ...(labels ? { labels } : {}) }
      : {}),
  };
  const problem = parameterProblem(candidate, parameters);

  const changeType = (next: ParameterType) => {
    setType(next);
    const coerced = coerceParameterValue(
      next,
      next === 'number' ? Number(numberText) : currentValue,
      next === 'list' ? allowed : undefined,
    );
    if (next === 'number') setNumberText(String(coerced));
    if (next === 'string') setTextValue(String(coerced));
    if (next === 'boolean') setBoolValue(Boolean(coerced));
    if (next === 'list') setListValue(String(coerced));
  };

  const save = () => {
    if (problem) return;
    onSave({
      ...candidate,
      id: existing?.id ?? createParameter().id,
    });
  };

  return (
    <div className="dialog-backdrop" onClick={onClose}>
      <div
        className="dialog dialog-narrow"
        role="dialog"
        aria-label={existing ? 'Edit parameter' : 'New parameter'}
        onClick={(event) => event.stopPropagation()}
      >
        <header className="dialog-header">
          <h2>{existing ? 'Edit parameter' : 'New parameter'}</h2>
          <button type="button" className="icon-button" onClick={onClose} aria-label="Close">
            ×
          </button>
        </header>

        <div className="calc-body">
          <div className="calc-main">
            <p className="calc-hint">
              A parameter is a workbook value, not a column. Reference it in a calculated
              field as <code>[Name]</code>; it is replaced with the current value.
            </p>

            <label className="calc-field">
              <span>Name</span>
              <input
                type="text"
                autoFocus
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="Target"
              />
            </label>

            <label className="calc-field">
              <span>Type</span>
              <select
                value={type}
                onChange={(event) => changeType(event.target.value as ParameterType)}
              >
                {TYPE_OPTIONS.map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>

            {type === 'list' && (
              <label className="calc-field">
                <span>List values (one per line)</span>
                <textarea
                  rows={4}
                  value={allowedText}
                  onChange={(event) => {
                    setAllowedText(event.target.value);
                    const next = listValues(event.target.value);
                    if (!next.includes(listValue)) setListValue(next[0] ?? '');
                  }}
                  placeholder={'West\nEast\nCentral'}
                />
              </label>
            )}

            {type === 'list' && (
              <label className="calc-field">
                <span>Display labels (optional, value=label per line)</span>
                <textarea
                  rows={3}
                  value={labelsText}
                  onChange={(event) => setLabelsText(event.target.value)}
                  placeholder={'1=Sales\n2=Quantity'}
                />
              </label>
            )}

            <div className="calc-field">
              <span>Current value</span>
              {type === 'number' && (
                <input
                  type="number"
                  step="any"
                  value={numberText}
                  onChange={(event) => setNumberText(event.target.value)}
                />
              )}
              {type === 'string' && (
                <input
                  type="text"
                  value={textValue}
                  onChange={(event) => setTextValue(event.target.value)}
                />
              )}
              {type === 'boolean' && (
                <label className="marks-checkbox">
                  <input
                    type="checkbox"
                    checked={boolValue}
                    onChange={(event) => setBoolValue(event.target.checked)}
                  />
                  <span>{boolValue ? 'True' : 'False'}</span>
                </label>
              )}
              {type === 'list' && (
                <select
                  value={allowed.includes(listValue) ? listValue : allowed[0] ?? ''}
                  onChange={(event) => setListValue(event.target.value)}
                >
                  {allowed.length === 0 && <option value="">No values yet</option>}
                  {allowed.map((value) => (
                    <option key={value} value={value} title={value}>
                      {parameterOptionLabel(candidate, value)}
                    </option>
                  ))}
                </select>
              )}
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
            {existing ? 'Save parameter' : 'Create parameter'}
          </button>
        </footer>
      </div>
    </div>
  );
}
