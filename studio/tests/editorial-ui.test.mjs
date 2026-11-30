import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';

const studio = fileURLToPath(new URL('../', import.meta.url));
const read = name => readFile(path.join(studio, name), 'utf8');
const run = promisify(execFile);

test('both standalone exports inline the editorial stylesheet from the entry page', async t => {
  const [index, css] = await Promise.all([read('dist/index.html'), read('dist/editorial-unit4.css')]);
  assert.match(index, /<link rel="stylesheet" href="\.\/editorial-unit4\.css">/);
  const dir = await mkdtemp(path.join(tmpdir(), 'polyphony-editorial-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const demo of [false, true]) {
    const output = path.join(dir, demo ? 'demo.html' : 'platform.html');
    await run(process.execPath, [path.join(studio, 'tools/export-offline.mjs'), ...(demo ? ['--demo'] : []), output]);
    const html = await readFile(output, 'utf8');
    assert.ok(html.includes(css.replace(/\r\n?/g, '\n')), 'the complete theme is inlined');
    assert.doesNotMatch(html, /<link[^>]+editorial-unit4\.css/);
  }
});

test('the editorial theme scopes brand colors and overrides delayed view styles', async () => {
  const css = await read('dist/editorial-unit4.css');
  assert.match(css, /body\s+\.shell-rail\s+\.shell-brand-name\s+b\s*\{/);
  assert.match(css, /body\s+\.shell-entry\s+\.shell-brand-name\s+b\s*\{[^}]*color:\s*var\(--ed-ink\)/s);
  assert.doesNotMatch(css, /body\s+\.shell-brand-name\s+b\s*\{/);
  for (const selector of [
    'body .cognition-report .cognition-kpis > div', 'body .cognition-report .cognition-tracks > div:nth-child(2) i',
    'body .contrast-wall .contrast-quote.is-insight', 'body .stage-page .stage-topic h1',
    'body .stage-page .stage-header', 'body .native-player:fullscreen', 'body .demo-guide .demo-guide-toggle',
    'body .v4-source-column .prep-entry', 'body .inline-reason-split article.reason-red',
    'body .native-split-companion .native-companion-tabs button[aria-pressed="true"]', 'body .pr-review',
  ]) assert.ok(css.includes(selector), `missing ${selector}`);
  assert.match(css, /\.cognition-tracks > div:nth-child\(2\) i\s*\{[^}]*background:\s*var\(--ed-sage\)/);
});

test('preference changes preserve the mounted workspace and update presenter controls', async () => {
  const [app, material, lecture] = await Promise.all([
    read('dist/app.mjs'), read('dist/views/material-workspace.mjs'), read('dist/views/lecture-room.mjs'),
  ]);
  const setPrefs = app.slice(app.indexOf('function setPrefs('), app.indexOf('\nfunction toast('));
  const settings = app.slice(app.indexOf('function settingsDialog('), app.indexOf('\nfunction paintShell('));
  assert.match(setPrefs, /dispatchEvent\(new CustomEvent\('polyphony:prefs'/);
  assert.match(setPrefs, /view === 'desk'\) paintPage\(\)/);
  assert.doesNotMatch(setPrefs + settings, /clearPage\s*\(/);
  assert.match(material, /addEventListener\('polyphony:prefs', onPrefs\)/);
  assert.match(material, /removeEventListener\('polyphony:prefs', onPrefs\)/);
  assert.match(material, /classList\.toggle\('is-clean-prep', !showAdvanced\)/);
  assert.match(material, /panel\.hidden = !showAdvanced/);
  assert.match(lecture, /data-presenter-more-rehearsal/);
  assert.match(lecture, /moreRehearsal\.innerHTML/);
  assert.match(lecture, /disabled\(!active \|\| state\.phase !== 'collect'\)/);
  assert.match(lecture, /disabled\(!lecture\.hasInteraction \|\| !\['slides','activity'\]\.includes\(lecture\.mode\)\)/);
});
