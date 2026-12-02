/**
 * Parameters: create, use in a calculated field, change the value, persist.
 *
 * The feature is client-side: the workbook owns the parameter, and its value is
 * substituted into the calculated-field formula before the server sees it. These
 * checks therefore assert BOTH ends: the workbook keeps `[Multiplier]`, while the
 * registered field carries the resolved literal and is re-registered when the value
 * changes.
 *
 * Run: node e2e/verify-parameters.mjs [appUrl] [chromePath] [outDir]
 */

import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { resetWorkbook, teardown } from './harness.mjs';

const APP_URL = process.argv[2] ?? 'http://127.0.0.1:5177/';
const CHROME = process.argv[3] ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const OUT_DIR = resolve(process.argv[4] ?? '.tmp');
const PORT = 9251;
const PROFILE = resolve(OUT_DIR, 'cdp-parameters');

mkdirSync(OUT_DIR, { recursive: true });
rmSync(PROFILE, { recursive: true, force: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];

function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` -- ${detail}` : ''}`);
}

function section(title) {
  console.log(`\n${title}`);
}

const restoreSavedWorkbook = await resetWorkbook(APP_URL);

const chrome = spawn(
  CHROME,
  [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--hide-scrollbars',
    '--window-size=1500,950',
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${PROFILE}`,
    '--no-first-run', '--no-default-browser-check', APP_URL,
  ],
  { stdio: 'ignore', env: { ...process.env, TEMP: OUT_DIR, TMP: OUT_DIR, TMPDIR: OUT_DIR } },
);

let ws;
let nextId = 1;
const pending = new Map();
const consoleErrors = [];

function send(method, params = {}) {
  const id = nextId++;
  return new Promise((res, rej) => {
    pending.set(id, { res, rej });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function evaluate(expression) {
  const result = await send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
  }
  return result.result.value;
}

const clickButton = (label) => evaluate(`(() => {
  const buttons = [...document.querySelectorAll('button')];
  const wanted = ${JSON.stringify(label)};
  const prefix = wanted.split(' ')[0];
  const b = buttons.find(x => x.textContent.trim() === wanted)
    ?? buttons.find(x => x.textContent.trim().startsWith(prefix));
  if (!b) return 'not found';
  if (b.disabled) return 'disabled';
  b.click();
  return 'ok';
})()`);

const screenshot = async (name) => {
  const result = await send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(resolve(OUT_DIR, name), Buffer.from(result.data, 'base64'));
};

const setInputBySelector = (selector, value) => evaluate(`(() => {
  const el = document.querySelector(${JSON.stringify(selector)});
  if (!el) return 'not found';
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(proto.prototype, 'value').set;
  setter.call(el, ${JSON.stringify(value)});
  el.dispatchEvent(new Event('input', { bubbles: true }));
  return 'ok';
})()`);

const dialogOpen = (label) =>
  evaluate(`Boolean(document.querySelector('[aria-label=${JSON.stringify(label)}]'))`);

const parameterNames = () =>
  evaluate(
    `[...document.querySelectorAll('.parameter-row .field-name')].map(e => e.textContent.trim())`,
  );

const parameterNumberValue = () =>
  evaluate(`document.querySelector('.parameter-row .parameter-control input')?.value ?? ''`);

const fieldNames = () =>
  evaluate(
    `[...document.querySelectorAll('.field-row .field-name')].map(n => n.textContent.trim())`,
  );

const statusText = () => evaluate(`document.querySelector('.status-message')?.textContent ?? ''`);

/** The fixture dataset's calculated-field formulas, by name, from the server. */
const serverFormulas = () => evaluate(`(async () => {
  const list = await (await fetch('/api/datasets')).json();
  const dataset = (list.datasets ?? []).find(d => /Test fixture/i.test(d.name)) ?? (list.datasets ?? [])[0];
  if (!dataset) return {};
  const detail = await (await fetch('/api/datasets/' + dataset.id)).json();
  const columns = detail.dataset?.columns ?? [];
  return Object.fromEntries(columns.filter(c => c.isCalculated).map(c => [c.name, c.formula]));
})()`);

const savedWorkbook = () =>
  evaluate(`(async () => (await (await fetch('/api/workbook')).json()).workbook)()`);

const seriesSum = () => evaluate(`(() => {
  const echarts = window.__ECHARTS__;
  const el = document.querySelector('.chart-canvas');
  if (!echarts || !el) return null;
  const inst = echarts.getInstanceByDom(el);
  const option = inst?.getOption();
  const series = option?.series ?? [];
  if (series.length === 0) return null;
  const values = series[0]?.data ?? [];
  return values.reduce((sum, value) => {
    const raw = typeof value === 'object' && value ? value.value : value;
    return sum + (typeof raw === 'number' ? raw : 0);
  }, 0);
})()`);

const place = async (field) => {
  const ok = await evaluate(`(() => {
    const row = [...document.querySelectorAll('.field-row')]
      .find(x => x.querySelector('.field-name')?.textContent.trim() === ${JSON.stringify(field)});
    if (!row) return false;
    row.click();
    return true;
  })()`);
  await sleep(700);
  return ok;
};

const clearSheet = () =>
  evaluate(`(() => {
    const button = [...document.querySelectorAll('button')]
      .find(x => x.textContent.trim() === 'Clear sheet');
    if (button) button.click();
    return true;
  })()`);

/** Double-clicks a field row, opening it in the Values inspector. */
const inspectField = (name) =>
  evaluate(`(() => {
    const row = [...document.querySelectorAll('.field-row')]
      .find(r => r.querySelector('.field-name')?.textContent.trim() === ${JSON.stringify(name)});
    if (!row) return 'missing';
    row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    return 'ok';
  })()`);

const inspectorText = () =>
  evaluate(`(() => {
    const title = document.querySelector('.inspector-title')?.textContent ?? '';
    const formula = document.querySelector('.inspector-formula')?.textContent ?? '';
    return title + '|' + formula;
  })()`);

/** Creates a number parameter through the dialog. */
const createNumberParameter = async (name, value) => {
  const opened = await clickButton('+ New parameter');
  await sleep(600);
  if (opened !== 'ok') return opened;
  await setInputBySelector('[aria-label="New parameter"] .calc-main input[type=text]', name);
  await setInputBySelector('[aria-label="New parameter"] input[type=number]', value);
  await sleep(300);
  return clickButton('Create parameter');
};

/** Creates a list parameter (values one per line, optional value=label lines). */
const createListParameter = async (name, values, labels = '') => {
  const opened = await clickButton('+ New parameter');
  await sleep(600);
  if (opened !== 'ok') return opened;
  await setInputBySelector('[aria-label="New parameter"] .calc-main input[type=text]', name);
  const typed = await evaluate(`(() => {
    const select = document.querySelector('[aria-label="New parameter"] .calc-main select');
    if (!select) return 'missing';
    const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
    setter.call(select, 'list');
    select.dispatchEvent(new Event('change', { bubbles: true }));
    return 'ok';
  })()`);
  if (typed !== 'ok') return typed;
  await sleep(500);
  const filled = await evaluate(`(() => {
    const areas = document.querySelectorAll('[aria-label="New parameter"] textarea');
    if (areas.length === 0) return 'missing';
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
    setter.call(areas[0], ${JSON.stringify(values)});
    areas[0].dispatchEvent(new Event('input', { bubbles: true }));
    if (areas[1] && ${JSON.stringify(labels)}) {
      setter.call(areas[1], ${JSON.stringify(labels)});
      areas[1].dispatchEvent(new Event('input', { bubbles: true }));
    }
    return 'ok';
  })()`);
  if (filled !== 'ok') return filled;
  await sleep(400);
  return clickButton('Create parameter');
};

const listParameterControl = (name) =>
  evaluate(`(() => {
    const row = [...document.querySelectorAll('.parameter-row')]
      .find(r => r.querySelector('.field-name')?.textContent.trim() === ${JSON.stringify(name)});
    const select = row?.querySelector('.parameter-control select');
    if (!select) return null;
    return {
      value: select.value,
      options: [...select.options].map(o => ({ value: o.value, text: o.textContent.trim() })),
    };
  })()`);

/** Chooses a list parameter's current value (selects commit immediately). */
const setListParameterValue = (name, value) =>
  evaluate(`(() => {
    const row = [...document.querySelectorAll('.parameter-row')]
      .find(r => r.querySelector('.field-name')?.textContent.trim() === ${JSON.stringify(name)});
    const select = row?.querySelector('.parameter-control select');
    if (!select) return 'missing';
    const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
    setter.call(select, ${JSON.stringify(value)});
    select.dispatchEvent(new Event('change', { bubbles: true }));
    return 'ok';
  })()`);

/** Commits a parameter value by name (focus, input, then blur). */
const setParameterValueByName = async (name, value) => {
  const result = await evaluate(`(() => {
    const row = [...document.querySelectorAll('.parameter-row')]
      .find(r => r.querySelector('.field-name')?.textContent.trim() === ${JSON.stringify(name)});
    const input = row?.querySelector('.parameter-control input');
    if (!input) return 'missing';
    input.focus();
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return 'ok';
  })()`);
  if (result !== 'ok') return result;
  await sleep(400);
  await evaluate(`(() => {
    const row = [...document.querySelectorAll('.parameter-row')]
      .find(r => r.querySelector('.field-name')?.textContent.trim() === ${JSON.stringify(name)});
    row?.querySelector('.parameter-control input')?.blur();
    return true;
  })()`);
  await sleep(3500);
  return 'ok';
};

try {
  let target = null;
  for (let attempt = 0; attempt < 40 && !target; attempt++) {
    await sleep(500);
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      target = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    } catch {
      // Chrome still starting.
    }
  }
  if (!target) throw new Error('Chrome debugging endpoint unreachable');

  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true });
    ws.addEventListener('error', () => rej(new Error('WebSocket failed')), { once: true });
  });
  ws.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const { res, rej } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) rej(new Error(message.error.message));
      else res(message.result);
      return;
    }
    if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
      consoleErrors.push(message.params.args.map((a) => a.value ?? a.description).join(' '));
    }
    if (message.method === 'Runtime.exceptionThrown') {
      consoleErrors.push(message.params.exceptionDetails.text ?? 'exception');
    }
  });

  await send('Runtime.enable');
  await send('Page.enable');
  await sleep(4500);

  // ------------------------------------------------------------ create ---
  section('Create a number parameter');

  check('the data pane offers New parameter', (await clickButton('+ New parameter')) === 'ok');
  await sleep(600);
  check('the parameter dialog opens', await dialogOpen('New parameter'));
  check('the name is entered', (await setInputBySelector(
    '[aria-label="New parameter"] .calc-main input[type=text]', 'Multiplier',
  )) === 'ok');
  check('the value is entered', (await setInputBySelector(
    '[aria-label="New parameter"] input[type=number]', '2',
  )) === 'ok');
  await sleep(300);
  check('Create parameter is pressed', (await clickButton('Create parameter')) === 'ok');
  await sleep(1200);

  check('the parameter appears in the data pane',
    (await parameterNames()).includes('Multiplier'), JSON.stringify(await parameterNames()));
  check('its current value is shown', (await parameterNumberValue()) === '2',
    await parameterNumberValue());
  // The Parameters section is at the bottom of the data pane; bring it into view.
  await evaluate(`(() => {
    const list = document.querySelector('.data-lists');
    if (list) list.scrollTop = list.scrollHeight;
    return true;
  })()`);
  await sleep(400);
  await screenshot('param-01-control.png');

  // ------------------------------------------------------- calculated ---
  section('Use the parameter in a calculated field');

  check('New calculated field opens', (await clickButton('New calculated field')) === 'ok');
  await sleep(700);
  check('the name is entered', (await setInputBySelector(
    '.calc-body .calc-main input[type=text]', 'Profit x2',
  )) === 'ok');
  check('the parameter is referenced in the formula', (await setInputBySelector(
    '#calc-formula', 'SUM([Profit]) * [Multiplier]',
  )) === 'ok');
  await sleep(400);
  check('Create field is pressed', (await clickButton('Create field')) === 'ok');
  await sleep(2500);

  const fields = await fieldNames();
  console.log('  fields:', JSON.stringify(fields));
  check('the calculated field is created', fields.includes('Profit x2'),
    JSON.stringify(fields));

  const resolved = await serverFormulas();
  console.log('  server formulas:', JSON.stringify(resolved));
  check('the server received the resolved literal',
    resolved['Profit x2'] === '(SUM([Profit]) * 2)', JSON.stringify(resolved));

  const workbook = await savedWorkbook();
  const draft = (workbook?.calculations ?? []).find((entry) => entry.name === 'Profit x2');
  console.log('  saved parameter/draft:', JSON.stringify({
    parameters: workbook?.parameters,
    draft: draft?.formula,
  }));
  check('the workbook keeps the parameter reference instead of the literal',
    draft?.formula === 'SUM([Profit]) * [Multiplier]', String(draft?.formula));
  check('the parameter and its value are saved with the workbook',
    workbook?.parameters?.[0]?.name === 'Multiplier' &&
      workbook?.parameters?.[0]?.value === 2,
    JSON.stringify(workbook?.parameters));

  // ------------------------------------------------------ change value ---
  section('Changing the value updates the view');

  check('Category is placed', await place('Category'));
  check('the calculated field is placed', await place('Profit x2'));
  await sleep(3200);
  const before = await seriesSum();
  console.log('  series sum before:', before);
  check('the calculated measure is plotted', typeof before === 'number');

  check('the calculated field is inspected', (await inspectField('Profit x2')) === 'ok');
  await sleep(900);
  const inspectorBefore = await inspectorText();
  console.log('  inspector before:', inspectorBefore);
  check('the Values pane shows the field and its resolved formula',
    /Profit x2/.test(inspectorBefore) && /\* 2/.test(inspectorBefore), inspectorBefore);

  check('the parameter value is changed to 3', await evaluate(`(() => {
    const input = document.querySelector('.parameter-row .parameter-control input');
    if (!input) return 'missing';
    input.focus();
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, '3');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return 'ok';
  })()`) === 'ok');
  // Let React commit the typed value before blurring; the row commits on blur.
  await sleep(400);
  await evaluate(
    `document.querySelector('.parameter-row .parameter-control input')?.blur();`,
  );
  await sleep(3500);

  const after = await seriesSum();
  console.log('  series sum after:', after);
  check('the view scales with the parameter (2 -> 3)',
    typeof before === 'number' && typeof after === 'number' &&
      Math.abs(after - before * 1.5) <= Math.abs(before) * 0.01 + 1,
    `${before} -> ${after}`);

  const resolvedAgain = await serverFormulas();
  check('the field was re-registered with the new literal',
    resolvedAgain['Profit x2'] === '(SUM([Profit]) * 3)', JSON.stringify(resolvedAgain));
  check('the workbook draft still carries the reference',
    (await savedWorkbook())?.calculations?.find((entry) => entry.name === 'Profit x2')
      ?.formula === 'SUM([Profit]) * [Multiplier]');
  const inspectorAfter = await inspectorText();
  console.log('  inspector after:', inspectorAfter);
  check('the Values pane follows the parameter change without another double-click',
    /\* 3/.test(inspectorAfter), inspectorAfter);
  await screenshot('param-02-calculated.png');

  // ------------------------------------------------------------ reload ---
  section('The parameter and its use survive a reload');

  await send('Page.reload', {});
  await sleep(6000);
  check('the parameter is restored with its current value',
    (await parameterNames()).includes('Multiplier') && (await parameterNumberValue()) === '3',
    `${JSON.stringify(await parameterNames())} / ${await parameterNumberValue()}`);
  check('the calculated field is restored',
    (await fieldNames()).includes('Profit x2'), JSON.stringify(await fieldNames()));

  let reloadedFormula = '';
  for (let attempt = 0; attempt < 20; attempt++) {
    reloadedFormula = (await serverFormulas())['Profit x2'] ?? '';
    if (reloadedFormula === '(SUM([Profit]) * 3)') break;
    await sleep(300);
  }
  check('the restored field is registered with the current value',
    reloadedFormula === '(SUM([Profit]) * 3)', reloadedFormula);

  // ------------------------------------------ parameter as measure selector ---
  section('A parameter can select which measure is aggregated');

  check('a second parameter is created', (await createNumberParameter('Pick', '1')) === 'ok');
  await sleep(1200);
  check('the selector field dialog opens', (await clickButton('New calculated field')) === 'ok');
  await sleep(700);
  await setInputBySelector('.calc-body .calc-main input[type=text]', 'Measure Switch');
  await setInputBySelector(
    '#calc-formula',
    'CASE [Pick] WHEN 1 THEN SUM([Profit]) WHEN 2 THEN SUM([Sales]) END',
  );
  await sleep(400);
  check('the selector field is created', (await clickButton('Create field')) === 'ok');
  await sleep(2500);

  const selectorFormula = (await serverFormulas())['Measure Switch'];
  console.log('  selector formula:', selectorFormula);
  check('the constant selector is folded to the first aggregate',
    selectorFormula === 'SUM([Profit])',
    String(selectorFormula));

  await clearSheet();
  await sleep(700);
  check('Category is placed again', await place('Category'));
  check('the selector is placed', await place('Measure Switch'));
  await sleep(3200);
  const profitSum = await seriesSum();
  console.log('  profit branch sum:', profitSum);

  check('the Pick value is changed to 2', (await setParameterValueByName('Pick', '2')) === 'ok');
  const salesSum = await seriesSum();
  console.log('  sales branch sum:', salesSum);
  check('switching the parameter switches the aggregated measure',
    typeof profitSum === 'number' && typeof salesSum === 'number' &&
      Math.abs(salesSum - profitSum) > 1,
    `${profitSum} -> ${salesSum}`);

  const switchedFormula = (await serverFormulas())['Measure Switch'];
  check('the constant selector is re-registered with the second aggregate',
    switchedFormula === 'SUM([Sales])',
    String(switchedFormula));

  // ---------------------------------------------- a LIST parameter selector ---
  section('A list parameter folds a selector, keeping string literals off the wire');

  check('a list parameter is created',
    (await createListParameter('PickList', '1\n2', '1=Profit\n2=Sales')) === 'ok');
  await sleep(1200);
  const listControl = await listParameterControl('PickList');
  console.log('  list control:', JSON.stringify(listControl));
  check('the list control shows display labels while keeping internal values',
    listControl?.value === '1' &&
      listControl.options.find((option) => option.value === '1')?.text === 'Profit' &&
      listControl.options.find((option) => option.value === '2')?.text === 'Sales',
    JSON.stringify(listControl));
  check('the list selector dialog opens', (await clickButton('New calculated field')) === 'ok');
  await sleep(700);
  await setInputBySelector('.calc-body .calc-main input[type=text]', 'List Switch');
  await setInputBySelector(
    '#calc-formula',
    "CASE [PickList] WHEN '1' THEN SUM([Profit]) WHEN '2' THEN SUM([Sales]) END",
  );
  await sleep(400);
  check('the list selector is created', (await clickButton('Create field')) === 'ok');
  await sleep(2500);

  const listFormula = (await serverFormulas())['List Switch'];
  console.log('  list selector server formula:', listFormula);
  check('the constant CASE is folded to the chosen aggregate',
    listFormula === 'SUM([Profit])', String(listFormula));
  const listDraft = (await savedWorkbook())?.calculations?.find(
    (entry) => entry.name === 'List Switch',
  );
  check('the workbook keeps the parameterised selector',
    listDraft?.formula ===
      "CASE [PickList] WHEN '1' THEN SUM([Profit]) WHEN '2' THEN SUM([Sales]) END",
    String(listDraft?.formula));

  await clearSheet();
  await sleep(700);
  check('Category is placed for the list selector', await place('Category'));
  check('the list selector is placed', await place('List Switch'));
  await sleep(3200);
  const listProfit = await seriesSum();
  console.log('  list branch sum (profit):', listProfit);
  check('the list selector plots the first measure', typeof listProfit === 'number');

  check('the list value is changed to 2', (await setListParameterValue('PickList', '2')) === 'ok');
  await sleep(3500);
  const listSales = await seriesSum();
  console.log('  list branch sum (sales):', listSales);
  check('changing the list value switches the aggregate',
    typeof listProfit === 'number' && typeof listSales === 'number' &&
      Math.abs(listSales - listProfit) > 1, `${listProfit} -> ${listSales}`);
  check('the list selector re-registers with the second aggregate',
    (await serverFormulas())['List Switch'] === 'SUM([Sales])',
    JSON.stringify(await serverFormulas()));

  // ------------------------------------------------- rename and delete ---
  section('A parameter in use cannot be renamed or deleted silently');

  check('Edit parameter opens', (await evaluate(`(() => {
    const button = document.querySelector('.parameter-row button[title="Edit parameter"]');
    if (!button) return 'missing';
    button.click();
    return 'ok';
  })()`)) === 'ok');
  await sleep(500);
  await setInputBySelector('[aria-label="Edit parameter"] .calc-main input[type=text]', 'Multiplier 2');
  await sleep(200);
  await clickButton('Save parameter');
  await sleep(800);
  check('the rename is refused with a reason', /Cannot rename/.test(await statusText()),
    await statusText());
  check('the parameter keeps its name', (await parameterNames()).includes('Multiplier'),
    JSON.stringify(await parameterNames()));
  await clickButton('Cancel');
  await sleep(400);

  await evaluate(`window.confirm = () => true; true`);
  check('Delete is pressed', (await evaluate(`(() => {
    const button = document.querySelector('.parameter-row button[title="Delete parameter"]');
    if (!button) return 'missing';
    button.click();
    return 'ok';
  })()`)) === 'ok');
  await sleep(800);
  check('the delete is refused with a reason', /Cannot delete/.test(await statusText()),
    await statusText());
  check('the parameter is still there', (await parameterNames()).includes('Multiplier'),
    JSON.stringify(await parameterNames()));

  check('no console errors', consoleErrors.length === 0, consoleErrors.slice(0, 2).join(' | '));

  writeFileSync(
    resolve(OUT_DIR, 'parameters-result.json'),
    JSON.stringify({ checks: results.length, failed: results.filter((r) => !r.ok).length }, null, 2),
  );
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length} passed, ${failed.length} failed`);
  process.exitCode = failed.length > 0 ? 1 : 0;
} catch (error) {
  console.error('\nHarness error:', error.message);
  process.exitCode = 2;
} finally {
  await teardown({ chrome, ws, profile: PROFILE, restoreWorkbook: restoreSavedWorkbook });
}
