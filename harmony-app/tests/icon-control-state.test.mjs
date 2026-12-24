import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';

// These checks exercise the saved page's enable predicate and click handler.
// They deliberately do not claim to render ArkUI; the direct @State read is a
// source contract because a primitive @Builder argument is only a snapshot.
const page = await readFile(new URL('../entry/src/main/ets/pages/Index.ets', import.meta.url), 'utf8');
const builder = page.match(/^  @Builder private IconControl\([^]*?^  \}/m)?.[0];
assert.ok(builder, 'the saved IconControl builder exists');
const flagName = builder.match(/(\w+): boolean/)?.[1];
assert.ok(flagName, 'IconControl has a constant busy-state exception flag');
const predicate = builder.match(/\.enabled\(([^\n]+?)\)\.onClick/)?.[1];
assert.ok(predicate, 'the actual button enabled expression exists');
const enabled = new Function(flagName, 'return (' + predicate + ');');
const controls = [...page.matchAll(/this\.IconControl\(\$r\('([^']+)'\), ([^\n]*?), ([^,\n]+),/g)]
  .map(([, icon, label, flag]) => ({ icon, label, flag }));

test('IconControl reads current busy state inside its enabled modifier instead of a captured value', () => {
  assert.match(predicate, /this\.busy\b/, 'ArkUI must observe @State inside the builder');
  const ui = { busy: true };
  for (const busy of [true, false, true, false]) {
    ui.busy = busy;
    assert.equal(enabled.call(ui, false), !busy, 'a retained button follows startup and later operations');
    assert.equal(enabled.call(ui, true), true, 'the message-menu exception stays available');
  }
});

test('all icon controls pass a static exception flag and retain the original message-menu behavior', () => {
  assert.ok(controls.length >= 10, 'the full saved icon-control inventory is covered');
  assert.ok(controls.some(control => control.label === "'添加电脑'"));
  assert.ok(controls.some(control => control.label === "'这条消息的操作'"));
  for (const control of controls) {
    assert.match(control.flag, /^(?:true|false)$/, 'no @State snapshot crosses a builder parameter: ' + control.label);
    const allowWhileBusy = control.flag === 'true';
    assert.equal(allowWhileBusy, control.label === "'这条消息的操作'", control.label);
    const ui = { busy: true };
    for (const busy of [true, false, true, false]) {
      ui.busy = busy;
      assert.equal(enabled.call(ui, allowWhileBusy), allowWhileBusy || !busy, control.label);
    }
  }
});

test('an already queued icon click rechecks current busy state without rebinding or submitting twice', () => {
  const body = builder.match(/\.onClick\(\(\) => \{([^]*?)\}\)/)?.[1];
  assert.ok(body, 'the button has an event-time state guard');
  const callback = new Function(flagName, 'action', 'return () => {' + body + '};');
  const ui = { busy: true };
  let calls = 0;
  const click = callback.call(ui, false, () => calls++);
  click(); assert.equal(calls, 0);
  ui.busy = false; click(); assert.equal(calls, 1);
  ui.busy = true; click(); assert.equal(calls, 1, 'a late event cannot open the editor during a write');
  ui.busy = false; click(); assert.equal(calls, 2);
  const messageMenu = callback.call(ui, true, () => calls++);
  ui.busy = true; messageMenu(); assert.equal(calls, 3);
});
