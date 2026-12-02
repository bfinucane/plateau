/**
 * Workbook parameters.
 *
 * A parameter is a named scalar the workbook owns — not a column of the data.
 * Its first use is calculated fields: `[Rate]` in a formula is replaced with the
 * parameter's current literal before the formula is handed to the server, and the
 * parameterised source stays in the workbook draft so a value change can resolve
 * and re-register it again.
 *
 * The substitution walks the formula and skips quoted strings, so a literal
 * `'[Rate]'` is left alone. A parameter whose name matches a field wins: the user
 * named it explicitly, and a parameter that cannot be referenced would be a trap.
 */

import type { CellValue } from './api';
import {
  foldLiteralConditionals,
  formatFormula,
  parseFormula,
} from '../core/expression.js';

/** The value kinds a parameter may hold. Dates are deliberately not here yet. */
export type ParameterType = 'number' | 'string' | 'boolean' | 'list';

export interface WorkbookParameter {
  id: string;
  name: string;
  type: ParameterType;
  /** Current scalar value; for a list, one of `allowed`. */
  value: CellValue;
  /** Allowed values for a list parameter. */
  allowed?: string[];
  /**
   * Optional display labels for a list (internal value -> text in the control).
   * The label is presentation only: formulas and the wire use the internal value.
   */
  labels?: Record<string, string>;
}

let parameterCounter = 0;

export function createParameter(name?: string): WorkbookParameter {
  parameterCounter += 1;
  return {
    id: `param-${parameterCounter}-${Math.random().toString(36).slice(2, 7)}`,
    name: name ?? `Parameter ${parameterCounter}`,
    type: 'number',
    value: 1,
  };
}

/** A parameter reference in formula source: `[Name]`. */
const REFERENCE = /^\[([^\]\r\n]+)\]$/;

function sameName(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/** Finds a parameter by the name used in a formula (case-insensitive). */
export function parameterByName(
  parameters: WorkbookParameter[],
  name: string,
): WorkbookParameter | undefined {
  return parameters.find((parameter) => sameName(parameter.name, name));
}

/** What a list control shows for a value; the internal value is unchanged. */
export function parameterOptionLabel(parameter: WorkbookParameter, value: string): string {
  const label = parameter.labels?.[value];
  return label && label.trim() ? label : value;
}

/** Keeps only labels for allowed values, with non-empty display text. */
export function normaliseLabels(
  labels: Record<string, string> | undefined,
  allowed: string[],
): Record<string, string> | undefined {
  if (!labels) return undefined;
  const cleaned: Record<string, string> = {};
  for (const [value, label] of Object.entries(labels)) {
    if (allowed.includes(value) && typeof label === 'string' && label.trim()) {
      cleaned[value] = label.trim();
    }
  }
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

/** Quotes a value as a Plateau formula string literal (doubled quote escapes). */
export function quoteFormulaString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * The formula literal for a parameter's current value, or null when the value is
 * not valid for its type (the reference is then left in place so the parser
 * reports it, rather than a wrong literal being substituted silently).
 */
export function parameterLiteral(parameter: WorkbookParameter): string | null {
  const { value, type } = parameter;
  if (type === 'number') {
    return typeof value === 'number' && Number.isFinite(value) ? String(value) : null;
  }
  if (type === 'boolean') {
    return typeof value === 'boolean' ? (value ? 'TRUE' : 'FALSE') : null;
  }
  if (type === 'list') {
    return typeof value === 'string' ? quoteFormulaString(value) : null;
  }
  return typeof value === 'string' ? quoteFormulaString(value) : null;
}

/**
 * Walks formula source, handing every unquoted `[Name]` to `replacer`.
 *
 * `replacer` returns a replacement or undefined to keep the original reference.
 * Quoted string literals are copied verbatim, so `'[Rate]'` is data, not a
 * reference. Comments are not special-cased; replacing inside a comment changes
 * only the comment.
 */
export function replaceParameterReferences(
  formula: string,
  replacer: (name: string) => string | undefined,
): string {
  let output = '';
  let i = 0;
  while (i < formula.length) {
    const ch = formula[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      output += ch;
      i += 1;
      while (i < formula.length) {
        output += formula[i];
        if (formula[i] === quote) {
          if (formula[i + 1] === quote) {
            output += formula[i + 1];
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '[') {
      const end = formula.indexOf(']', i);
      if (end === -1) {
        output += formula.slice(i);
        break;
      }
      const reference = formula.slice(i, end + 1);
      const match = REFERENCE.exec(reference);
      const replacement = match ? replacer(match[1]) : undefined;
      output += replacement ?? reference;
      i = end + 1;
      continue;
    }
    output += ch;
    i += 1;
  }
  return output;
}

/** Replaces every known parameter reference with its current literal. */
export function resolveFormulaParameters(
  formula: string,
  parameters: WorkbookParameter[],
): string {
  if (parameters.length === 0) return formula;
  return replaceParameterReferences(formula, (name) => {
    const parameter = parameterByName(parameters, name);
    return parameter ? parameterLiteral(parameter) ?? undefined : undefined;
  });
}

/**
 * Resolves parameters and folds any conditional whose condition became constant.
 *
 * A list parameter is a string, so `CASE [Pick] WHEN '1' THEN SUM([A]) ...` would
 * otherwise send a string literal into a calculated measure — which the engine
 * refuses. The condition is constant once the parameter is substituted, so only the
 * chosen branch needs to travel. If the formula does not parse, the resolved source
 * is returned unchanged and the server reports the syntax error.
 */
export function resolveAndFoldFormula(
  formula: string,
  parameters: WorkbookParameter[],
): string {
  if (parameters.length === 0) return formula;
  // Leave formulas that do not use a parameter exactly as written: folding is only
  // about a reference that became a constant.
  if (!parameters.some((parameter) => formulaReferencesParameter(formula, parameter.name))) {
    return formula;
  }
  const resolved = resolveFormulaParameters(formula, parameters);
  try {
    return formatFormula(foldLiteralConditionals(parseFormula(resolved)));
  } catch {
    return resolved;
  }
}

/** True when `formula` references the named parameter outside a string literal. */
export function formulaReferencesParameter(formula: string, name: string): boolean {
  let found = false;
  replaceParameterReferences(formula, (reference) => {
    if (sameName(reference, name)) found = true;
    return undefined;
  });
  return found;
}

/** The parameter names a formula references, in first-appearance order. */
export function referencedParameterNames(
  formula: string,
  parameters: WorkbookParameter[],
): string[] {
  const found: string[] = [];
  replaceParameterReferences(formula, (name) => {
    const parameter = parameterByName(parameters, name);
    if (parameter && !found.includes(parameter.name)) found.push(parameter.name);
    return undefined;
  });
  return found;
}

/** True when any calculation draft depends on the named parameter. */
export function calculationUsesParameter(formula: string, name: string): boolean {
  return formulaReferencesParameter(formula, name);
}

/**
 * A human-readable problem with a parameter definition, or null when it is valid.
 *
 * The name is the identity a formula uses, so it must be non-empty, unique
 * (case-insensitively) and free of brackets that would break the reference.
 */
export function parameterProblem(
  parameter: WorkbookParameter,
  all: WorkbookParameter[],
): string | null {
  const name = parameter.name.trim();
  if (!name) return 'Give the parameter a name.';
  if (name.includes('[') || name.includes(']')) {
    return 'A parameter name cannot contain brackets ([ or ]).';
  }
  if (
    all.some(
      (other) =>
        other.id !== parameter.id && sameName(other.name, name),
    )
  ) {
    return `A parameter named "${name}" already exists.`;
  }

  if (parameter.type === 'number') {
    if (typeof parameter.value !== 'number' || !Number.isFinite(parameter.value)) {
      return 'A number parameter needs a finite number.';
    }
    return null;
  }
  if (parameter.type === 'boolean') {
    return typeof parameter.value === 'boolean' ? null : 'A true/false parameter needs a boolean.';
  }
  if (parameter.type === 'string') {
    return typeof parameter.value === 'string' ? null : 'A text parameter needs text.';
  }

  const allowed = parameter.allowed ?? [];
  if (allowed.length === 0) return 'A list parameter needs at least one value.';
  if (typeof parameter.value !== 'string' || !allowed.includes(parameter.value)) {
    return 'Choose one of the list values.';
  }
  return null;
}

/** Clamps a value to a parameter's type, used when the type changes in the dialog. */
export function coerceParameterValue(
  type: ParameterType,
  value: CellValue,
  allowed?: string[],
): CellValue {
  if (type === 'number') {
    return typeof value === 'number' && Number.isFinite(value) ? value : 0;
  }
  if (type === 'boolean') {
    return typeof value === 'boolean' ? value : true;
  }
  if (type === 'list') {
    const options = allowed ?? [];
    return typeof value === 'string' && options.includes(value)
      ? value
      : options[0] ?? '';
  }
  return value === null || value === undefined ? '' : String(value);
}
