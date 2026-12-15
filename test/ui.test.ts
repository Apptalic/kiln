import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ui = join(import.meta.dirname, '..', 'ui');
const html = readFileSync(join(ui, 'index.html'), 'utf8');
const script = readFileSync(join(ui, 'app.js'), 'utf8');

test('every element the page script looks up by id is in index.html', () => {
  const ids = [...script.matchAll(/getElementById\('([\w-]+)'\)/g)].map((m) => m[1]);
  assert.ok(ids.includes('sidenav') && ids.includes('nav-toggle'));
  for (const id of new Set(ids)) assert.match(html, new RegExp(`id="${id}"`), `index.html has no element with id "${id}"`);
});

test('the sidebar toggle is wired to the sidebar it controls', () => {
  assert.match(html, /id="nav-toggle"[^>]*aria-controls="sidebar"/);
  assert.match(html, /<aside class="sidebar" id="sidebar">/);
  assert.match(html, /class="skip-link"/);
});

test('every function the page script calls by a top-level name is defined', () => {
  const defined = new Set([...script.matchAll(/^(?:async )?function (\w+)/gm)].map((m) => m[1]));
  for (const name of ['clock', 'renderNav', 'renderTopActions', 'toggleMenu', 'closeMenu', 'setDrawer', 'runMenu']) {
    assert.ok(defined.has(name), `${name} is called but not defined`);
  }
});
