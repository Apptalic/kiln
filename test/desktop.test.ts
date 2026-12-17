import assert from 'node:assert/strict';
import { test } from 'node:test';
import { keepAwakeCommand, notifyCommand } from '../src/desktop.ts';

test('a finished build notifies on macOS and Linux', () => {
  assert.deepEqual(notifyCommand('darwin', 'Kiln · Soma', 'ios-beta succeeded'), [
    'osascript',
    '-e',
    'display notification "ios-beta succeeded" with title "Kiln · Soma"',
  ]);
  assert.deepEqual(notifyCommand('linux', 'Kiln · Soma', 'android-beta failed'), ['notify-send', '--app-name=Kiln', 'Kiln · Soma', 'android-beta failed']);
  assert.equal(notifyCommand('win32', 'a', 'b'), undefined);
});

test('quotes can’t break out of the macOS notification', () => {
  const [, , script] = notifyCommand('darwin', 'Kiln · "x"', 'say "hi"')!;
  assert.equal(script, `display notification "say 'hi'" with title "Kiln · 'x'"`);
});

test('the computer stays awake while a build runs', () => {
  assert.deepEqual(keepAwakeCommand('darwin', 42), ['caffeinate', '-i', '-w', '42']);
  assert.deepEqual(keepAwakeCommand('linux', 42), [
    'systemd-inhibit',
    '--what=sleep:idle',
    '--who=Kiln',
    '--why=A build is running',
    'tail',
    '--pid=42',
    '-f',
    '/dev/null',
  ]);
  assert.equal(keepAwakeCommand('win32', 42), undefined);
});

test('messages say Mac on a Mac and computer elsewhere', async () => {
  const { machine, checkTitle } = await import('../src/desktop.ts');
  assert.equal(machine('darwin'), 'Mac');
  assert.equal(machine('linux'), 'computer');
  assert.equal(checkTitle('linux'), 'Check this computer');
});
