/**
 * Hierarchies and drill paths.
 *
 * Creates an ordered hierarchy in the data pane, puts it on Columns with a measure,
 * and drills down/up on the pill. The query groups by the ACTIVE level, so the x
 * categories are the assertion: Category -> Sub-Category -> Product Name -> back.
 * A reload then proves the hierarchy and the current level persist.
 *
 * Run: node e2e/verify-hierarchies.mjs [appUrl] [chromePath] [outDir]
 */

import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { resetWorkbook, teardown } from './harness.mjs';

const APP_URL = process.argv[2] ?? 'http://127.0.0.1:5177/';
const CHROME = process.argv[3] ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const OUT_DIR = resolve(process.argv[4] ?? '.tmp');
const PORT = 9252;
const PROFILE = resolve(OUT_DIR, 'cdp-hierarchies');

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

const setInputBySelector = (selector, value) => evaluate(`(() => {
  const el = document.querySelector(${JSON.stringify(selector)});
  if (!el) return 'not found';
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  setter.call(el, ${JSON.stringify(value)});
  el.dispatchEvent(new Event('input', { bubbles: true }));
  return 'ok';
})()`);

const screenshot = async (name) => {
  const result = await send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(resolve(OUT_DIR, name), Buffer.from(result.data, 'base64'));
};

const hierarchyNames = () =>
  evaluate(
    `[...document.querySelectorAll('.hierarchy-row .field-name')].map(e => e.textContent.trim())`,
  );

const clickHierarchy = (name) => evaluate(`(() => {
  const row = [...document.querySelectorAll('.hierarchy-row')]
    .find(r => r.querySelector('.field-name')?.textContent.trim() === ${JSON.stringify(name)});
  if (!row) return 'missing';
  row.click();
  return 'ok';
})()`);

const clickField = (name) => evaluate(`(() => {
  const row = [...document.querySelectorAll('.field-row')]
    .find(r => r.querySelector('.field-name')?.textContent.trim() === ${JSON.stringify(name)});
  if (!row) return 'missing';
  row.click();
  return 'ok';
})()`);

const drillDown = () => evaluate(`(() => {
  const button = [...document.querySelectorAll('.pill-drill button[aria-label="Drill down"]')]
    .find(b => !b.disabled);
  if (!button) return 'unavailable';
  button.click();
  return 'ok';
})()`);

const drillUp = () => evaluate(`(() => {
  const button = [...document.querySelectorAll('.pill-drill button[aria-label="Drill up"]')]
    .find(b => !b.disabled);
  if (!button) return 'unavailable';
  button.click();
  return 'ok';
})()`);

const chartCategories = () => evaluate(`(() => {
  const echarts = window.__ECHARTS__;
  const el = document.querySelector('.chart-canvas');
  if (!echarts || !el) return null;
  const inst = echarts.getInstanceByDom(el);
  const option = inst?.getOption();
  return (option?.xAxis ?? [])[0]?.data ?? null;
})()`);

const pillTitle = () => evaluate(`document.querySelector('.pill-wrap .pill')?.title ?? ''`);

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

  // ----------------------------------------------------------- create ---
  section('Create a Product hierarchy');

  check('the data pane offers New hierarchy', (await clickButton('+ New hierarchy')) === 'ok');
  await sleep(600);
  check('the hierarchy dialog opens',
    await evaluate(`Boolean(document.querySelector('[aria-label="New hierarchy"]'))`));
  check('the name is entered', (await setInputBySelector(
    '[aria-label="New hierarchy"] .calc-main input[type=text]', 'Product path',
  )) === 'ok');

  const pick = (field) => evaluate(`(() => {
    const label = [...document.querySelectorAll('[aria-label="New hierarchy"] .marks-checkbox')]
      .find(l => l.querySelector('span')?.textContent.trim() === ${JSON.stringify(field)});
    const box = label?.querySelector('input');
    if (!box) return 'missing';
    if (!box.checked) box.click();
    return 'ok';
  })()`);
  check('Category is added as level 1', (await pick('Category')) === 'ok');
  check('Sub-Category is added as level 2', (await pick('Sub-Category')) === 'ok');
  check('Product Name is added as level 3', (await pick('Product Name')) === 'ok');
  await sleep(300);
  check('Create hierarchy is pressed', (await clickButton('Create hierarchy')) === 'ok');
  await sleep(1200);

  check('the hierarchy appears in the data pane',
    (await hierarchyNames()).includes('Product path'), JSON.stringify(await hierarchyNames()));
  await evaluate(`(() => {
    const list = document.querySelector('.data-lists');
    if (list) list.scrollTop = list.scrollHeight;
    return true;
  })()`);
  await sleep(400);
  await screenshot('hier-01-created.png');

  // ----------------------------------------------------------- place ---
  section('The hierarchy groups by its top level');

  check('the hierarchy is added to a shelf', (await clickHierarchy('Product path')) === 'ok');
  check('Sales is added as the measure', (await clickField('Sales')) === 'ok');
  await sleep(3000);

  const top = await chartCategories();
  console.log('  top categories:', JSON.stringify(top));
  check('the top level is the grouping field',
    Array.isArray(top) && top.includes('Furniture') && top.includes('Technology'),
    JSON.stringify(top));

  // ------------------------------------------------------- drill down ---
  section('Drilling down moves the active level');

  check('Drill down is enabled', (await drillDown()) === 'ok');
  await sleep(2800);
  const child = await chartCategories();
  console.log('  child categories:', JSON.stringify(child));
  check('the grouping is now Sub-Category',
    Array.isArray(child) && child.includes('Chairs') && child.includes('Phones'),
    JSON.stringify(child));
  check('the pill names the hierarchy level',
    /Product path · level 2 of 3/.test(await pillTitle()), await pillTitle());
  await screenshot('hier-02-subcategory.png');

  check('Drill down again reaches the leaf', (await drillDown()) === 'ok');
  await sleep(2800);
  const leaf = await chartCategories();
  console.log('  leaf categories:', JSON.stringify(leaf));
  check('the grouping is now Product Name',
    Array.isArray(leaf) && leaf.length > child.length,
    `${leaf?.length} vs ${child?.length}`);

  check('Drill up returns to Sub-Category', (await drillUp()) === 'ok');
  await sleep(2800);
  const back = await chartCategories();
  check('drilling up restores the parent level',
    Array.isArray(back) && back.includes('Chairs'), JSON.stringify(back));

  // ------------------------------------------------------------ reload ---
  section('The hierarchy and its current level survive a reload');

  await send('Page.reload', {});
  await sleep(6000);
  check('the hierarchy is restored in the data pane',
    (await hierarchyNames()).includes('Product path'), JSON.stringify(await hierarchyNames()));
  let reloadedCategories = null;
  for (let attempt = 0; attempt < 20; attempt++) {
    reloadedCategories = await chartCategories();
    if (Array.isArray(reloadedCategories) && reloadedCategories.includes('Chairs')) break;
    await sleep(400);
  }
  check('the pill is restored at the same level',
    Array.isArray(reloadedCategories) && reloadedCategories.includes('Chairs'),
    JSON.stringify(reloadedCategories));
  check('the level is still Sub-Category in the pill title',
    /level 2 of 3/.test(await pillTitle()), await pillTitle());

  check('no console errors', consoleErrors.length === 0, consoleErrors.slice(0, 2).join(' | '));

  writeFileSync(
    resolve(OUT_DIR, 'hierarchies-result.json'),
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
