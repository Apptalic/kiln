import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Store } from '../src/store.ts';

function freshStore() {
  const file = join(mkdtempSync(join(tmpdir(), 'kiln-apps-')), 'kiln.db');
  return { store: new Store(file), file };
}

test('connecting an app gives a token once and keeps only its fingerprint', () => {
  const { store, file } = freshStore();
  const { app, token } = store.connectApp('Vox');
  assert.match(token, /^kiln_app_[A-Za-z0-9_-]{43}$/);
  assert.equal(app.name, 'Vox');
  assert.equal(app.lastUsedAt, undefined);
  assert.deepEqual(store.apps().map((a) => a.name), ['Vox']);

  const raw = new DatabaseSync(file).prepare('SELECT * FROM apps').all();
  assert.doesNotMatch(JSON.stringify(raw), new RegExp(token));
});

test('an app is known by its token, which notes when it was last used', () => {
  const { store } = freshStore();
  const { app, token } = store.connectApp('Vox');
  assert.equal(store.appByToken('kiln_app_wrong'), undefined);
  assert.equal(store.appByToken(''), undefined);
  const found = store.appByToken(token);
  assert.equal(found?.id, app.id);
  assert.ok(store.apps()[0].lastUsedAt);
});

test('a removed app’s token stops working', () => {
  const { store } = freshStore();
  const { app, token } = store.connectApp('Vox');
  store.removeApp(app.id);
  assert.equal(store.appByToken(token), undefined);
  assert.deepEqual(store.apps(), []);
});

test('each app gets its own token', () => {
  const { store } = freshStore();
  const one = store.connectApp('Vox');
  const two = store.connectApp('Vox on the other Mac');
  assert.notEqual(one.token, two.token);
  assert.equal(store.appByToken(two.token)?.name, 'Vox on the other Mac');
});
