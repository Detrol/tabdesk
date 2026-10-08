const test = require('node:test');
const assert = require('node:assert/strict');
const { availability, groupComponents, isCurrent, isDirty, kindSelection, setEnabled } = require('../renderer/extensions.js');

test('late detail replies and dirty edits are identified against the current selection', () => {
  assert.equal(isCurrent(4, 5), false);
  assert.equal(isCurrent(5, 5), true);
  assert.equal(isDirty('unsaved', 'saved'), true);
  assert.equal(isDirty('saved', 'saved'), false);
});

test('unknown availability is distinct from an unsupported native toggle', () => {
  assert.equal(availability({ enabled: null, toggle: true }), 'unknown');
  assert.equal(availability({ enabled: null, toggle: false, reason: 'The runtime did not report plugin state' }), 'unknown');
  assert.equal(availability({ enabled: null, toggle: false, reason: 'No confirmed native toggle' }), 'unsupported');
  assert.equal(availability({ enabled: null, toggle: false, reason: 'not-discovered' }), 'missing');
  assert.equal(availability(null), 'missing');
});

test('known availability is preserved when no native toggle exists', () => {
  const reason = 'This runtime has no confirmed plugin toggle';
  assert.equal(availability({ enabled: true, toggle: false, reason }), 'enabled');
  assert.equal(availability({ enabled: false, toggle: false, reason }), 'disabled');
  assert.equal(availability({ enabled: null, toggle: false }), 'unknown');
});

test('kind selection clears stale detail when inventory has no visible rows', () => {
  assert.deepEqual(kindSelection([{ id: 'visible' }], 4), { id: 'visible', message: null });
  assert.deepEqual(kindSelection([], 4), { id: null, message: 'extensions.noMatches' });
  assert.deepEqual(kindSelection([], 0), { id: null, message: 'extensions.empty' });
});

test('plugin components are grouped into readable names and descriptions', () => {
  assert.deepEqual(groupComponents([
    { type: 'commands', name: 'review.md', description: 'Review changes' },
    { type: 'hooks', name: 'after-write' },
  ], null), [
    { type: 'commands', items: [{ name: 'review.md', description: 'Review changes' }] },
    { type: 'hooks', items: [{ name: 'after-write', description: '' }] },
  ]);
  assert.deepEqual(groupComponents([], { skills: ['review'], mcpServers: ['search'] }), [
    { type: 'skills', items: [{ name: 'review', description: '' }] },
    { type: 'mcpServers', items: [{ name: 'search', description: '' }] },
  ]);
});

test('failed toggles preserve state; successful toggles update detail and catalogue rows', async () => {
  const row = { enabled: true };
  const inventory = [{ id: 'opaque', agents: [{ id: 'grok', enabled: true }] }];
  const api = { extensionsSetEnabled: async () => ({ ok: false, error: 'write failed' }) };
  const args = { id: 'opaque', agent: 'grok' };
  assert.deepEqual(await setEnabled(api, args, row, false, inventory), { ok: false, error: 'write failed' });
  assert.equal(row.enabled, true);
  assert.equal(inventory[0].agents[0].enabled, true);

  api.extensionsSetEnabled = async () => ({ ok: true, enabled: false });
  await setEnabled(api, args, row, false, inventory);
  assert.equal(row.enabled, false);
  assert.equal(inventory[0].agents[0].enabled, false);
});
