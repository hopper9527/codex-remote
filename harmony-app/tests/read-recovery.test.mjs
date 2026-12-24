import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
const source = await readFile(new URL('../entry/src/main/ets/presentation/ReadRecovery.ts', import.meta.url), 'utf8');
const { ReadRecovery } = await import('data:text/javascript;base64,' + Buffer.from(stripTypeScriptTypes(source)).toString('base64'));

test('returning to the foreground can read immediately while an old background read still runs', () => {
  const state = new ReadRecovery();
  const old = state.begin('chat-a', 1000, false);
  state.invalidate();
  const current = state.begin('chat-a', 1100, false);
  assert.ok(current > old);
  assert.equal(state.isCurrent(old), false);
  assert.equal(state.failed(old, 1200), false);
  state.finish(old);
  assert.equal(state.begin('chat-a', 1300, false), 0, 'old completion cannot release the foreground request lock');
  assert.equal(state.succeeded(current), true);
  state.finish(current);
  assert.ok(state.begin('chat-a', 1400, true) > current);
});

test('changing computers or conversations invalidates the old read instead of blocking the new screen', () => {
  const state = new ReadRecovery();
  const old = state.begin('computer-a:chat-a', 1000, false);
  const current = state.begin('computer-b:chat-b', 1010, true);
  assert.ok(current > old);
  assert.equal(state.succeeded(old), false);
  state.finish(old);
  assert.equal(state.isCurrent(current), true);
});

test('repeated read failures back off within a bound and manual refresh bypasses only the delay', () => {
  const state = new ReadRecovery(() => 0);
  let now = 1000;
  for (const delay of [2000, 4000, 8000, 16000, 20000, 20000]) {
    const ticket = state.begin('chat', now, false);
    assert.ok(ticket > 0);
    state.failed(ticket, now); state.finish(ticket);
    assert.equal(state.begin('chat', now + delay - 1, true), 0);
    const next = state.begin('chat', now + delay, true);
    assert.ok(next > ticket);
    state.finish(next); now += delay;
  }
  const explicit = state.begin('chat', now + 1, false);
  assert.ok(explicit > 0);
  assert.equal(state.begin('chat', now + 2, false), 0, 'manual refresh cannot overlap a read');
  state.succeeded(explicit); state.finish(explicit);
  assert.equal(state.failures, 0);
  assert.ok(state.begin('chat', now + 3, true) > explicit);
});

test('non-retryable errors pause automatic reads until explicit retry or foreground recovery', () => {
  const state = new ReadRecovery(); const ticket = state.begin('chat', 0, true);
  state.failed(ticket, 0, false); state.finish(ticket);
  assert.equal(state.begin('chat', 1e9, true), 0);
  const manual = state.begin('chat', 1e9, false); assert.ok(manual); state.finish(manual);
  state.invalidate(); assert.ok(state.begin('chat', 1e9, true));
});
test('retry jitter spreads reconnects while keeping the delay bounded', () => {
  const state = new ReadRecovery(() => 1); const ticket = state.begin('chat', 0, true);
  state.failed(ticket, 0); state.finish(ticket); assert.equal(state.begin('chat', 2399, true), 0);
  assert.ok(state.begin('chat', 2400, true));
});
