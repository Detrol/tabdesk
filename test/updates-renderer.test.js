const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const en = require('../i18n/en.json');
const sv = require('../i18n/sv.json');
const { formatUpdateChip, buildUpdateSummary } = require('../renderer/update-chip.js');
const { runtimeRowModel, runtimesSummaryKey, mountUpdateWindow } = require('../renderer/update.js');

function makeT(dict = en) {
  return (key, vars = {}) => {
    let text = dict[key] || key;
    for (const [k, v] of Object.entries(vars)) {
      text = text.replaceAll(`{${k}}`, String(v));
    }
    return text;
  };
}

class FakeClassList {
  constructor(initial = []) {
    this.set = new Set(initial);
  }
  add(...names) {
    names.forEach((n) => this.set.add(n));
  }
  remove(...names) {
    names.forEach((n) => this.set.delete(n));
  }
  toggle(name, force) {
    if (force === undefined) {
      if (this.set.has(name)) {
        this.set.delete(name);
        return false;
      }
      this.set.add(name);
      return true;
    }
    if (force) this.set.add(name);
    else this.set.delete(name);
    return Boolean(force);
  }
  contains(name) {
    return this.set.has(name);
  }
}

function makeFakeElement(tag = 'div', id = '', initialClasses = []) {
  const listeners = new Map();
  const el = {
    tagName: tag.toUpperCase(),
    id,
    className: initialClasses.join(' '),
    classList: new FakeClassList(initialClasses),
    dataset: {},
    style: {},
    textContent: '',
    title: '',
    disabled: false,
    children: [],
    append(...nodes) {
      this.children.push(...nodes);
    },
    appendChild(node) {
      this.children.push(node);
      return node;
    },
    replaceChildren(...nodes) {
      this.children = [...nodes];
    },
    addEventListener(event, fn) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(fn);
    },
    async trigger(event, payload = {}) {
      for (const fn of listeners.get(event) || []) {
        await fn(payload);
      }
    },
  };
  return el;
}

function makeFakeDocument() {
  const ids = {
    up: makeFakeElement('div', 'up'),
    'up-lead': makeFakeElement('p', 'up-lead'),
    'up-versions': makeFakeElement('div', 'up-versions', ['hidden']),
    'up-from': makeFakeElement('span', 'up-from'),
    'up-to': makeFakeElement('span', 'up-to'),
    'up-size': makeFakeElement('span', 'up-size'),
    'up-running': makeFakeElement('p', 'up-running', ['hidden']),
    'up-progress': makeFakeElement('div', 'up-progress', ['hidden']),
    'up-fill': makeFakeElement('div', 'up-fill'),
    'up-pct': makeFakeElement('span', 'up-pct'),
    'up-status': makeFakeElement('p', 'up-status', ['hidden']),
    'up-output': makeFakeElement('pre', 'up-output', ['hidden']),
    'up-run': makeFakeElement('button', 'up-run', ['hidden']),
    'up-restart': makeFakeElement('button', 'up-restart', ['hidden']),
    'up-terminal': makeFakeElement('button', 'up-terminal', ['hidden']),
    'up-recheck': makeFakeElement('button', 'up-recheck'),
    'up-close': makeFakeElement('button', 'up-close'),
    'up-runtimes-lead': makeFakeElement('p', 'up-runtimes-lead'),
    'up-runtimes-all': makeFakeElement('button', 'up-runtimes-all', ['hidden']),
    'up-confirm': makeFakeElement('div', 'up-confirm', ['hidden']),
    'up-confirm-text': makeFakeElement('p', 'up-confirm-text'),
    'up-confirm-yes': makeFakeElement('button', 'up-confirm-yes'),
    'up-confirm-cancel': makeFakeElement('button', 'up-confirm-cancel'),
    'up-runtimes-list': makeFakeElement('div', 'up-runtimes-list'),
  };
  const docListeners = new Map();
  return {
    ids,
    getElementById: (id) => ids[id] || null,
    createElement: (tag) => makeFakeElement(tag),
    addEventListener(event, fn) {
      if (!docListeners.has(event)) docListeners.set(event, []);
      docListeners.get(event).push(fn);
    },
    async trigger(event, payload = {}) {
      for (const fn of docListeners.get(event) || []) {
        await fn(payload);
      }
    },
  };
}

describe('status-bar update chip aggregation', () => {
  const t = makeT(en);

  it('stays hidden when neither TabDesk nor any checkable runtime has updates (ignoring trigger-only)', () => {
    const summary = buildUpdateSummary(
      { available: false, running: '0.5.0', latest: '0.5.0' },
      {
        items: [
          { id: 'r1', label: 'Runtime A', checkable: true, available: false, status: 'current' },
          {
            id: 'r2',
            label: 'Runtime B',
            checkable: false,
            available: false,
            status: 'uncheckable',
          },
          // Even if a buggy trigger-only item somehow had available: true, it must never raise the chip.
          {
            id: 'r3',
            label: 'Runtime C',
            checkable: false,
            available: true,
            status: 'uncheckable',
          },
        ],
      },
    );
    assert.equal(summary.totalCount, 0);
    assert.equal(summary.available, false);
    assert.deepEqual(formatUpdateChip(summary, t), { visible: false, label: '', title: '' });
  });

  it('shows TabDesk version when only TabDesk has an update', () => {
    const summary = buildUpdateSummary(
      { available: true, running: '0.5.0', installed: null, latest: '0.6.0' },
      { items: [{ id: 'r1', label: 'Runtime A', checkable: true, available: false }] },
    );
    const chip = formatUpdateChip(summary, t);
    assert.equal(chip.visible, true);
    assert.equal(chip.label, '0.6.0');
    assert.match(chip.title, /0\.6\.0/);
    assert.match(chip.title, /0\.5\.0/);
  });

  it('shows numeric count and tooltip when one or more checkable runtimes have updates', () => {
    const oneRt = buildUpdateSummary(
      { available: false, running: '0.5.0', latest: '0.5.0' },
      { items: [{ id: 'r1', label: 'Alpha', checkable: true, available: true }] },
    );
    assert.deepEqual(formatUpdateChip(oneRt, t), {
      visible: true,
      label: '1',
      title: 'Alpha has an update available. Click to open Updates.',
    });

    const twoRts = buildUpdateSummary(
      { available: false, running: '0.5.0', latest: '0.5.0' },
      {
        items: [
          { id: 'r1', label: 'Alpha', checkable: true, available: true },
          { id: 'r2', label: 'Beta', checkable: true, available: true },
        ],
      },
    );
    const chipTwo = formatUpdateChip(twoRts, t);
    assert.equal(chipTwo.visible, true);
    assert.equal(chipTwo.label, '2');
    assert.match(chipTwo.title, /Alpha/);
    assert.match(chipTwo.title, /Beta/);

    const both = buildUpdateSummary(
      { available: true, running: '0.5.0', latest: '0.6.0' },
      {
        items: [
          { id: 'r1', label: 'Alpha', checkable: true, available: true },
          { id: 'r2', label: 'Beta', checkable: true, available: true },
        ],
      },
    );
    const chipBoth = formatUpdateChip(both, t);
    assert.equal(chipBoth.visible, true);
    assert.equal(chipBoth.label, '3');
    assert.match(chipBoth.title, /0\.6\.0/);
    assert.match(chipBoth.title, /Alpha/);
    assert.match(chipBoth.title, /Beta/);
  });

  it('handles legacy TabDesk-only payloads gracefully', () => {
    const chip = formatUpdateChip({ available: true, running: '0.5.0', latest: '0.5.1' }, t);
    assert.equal(chip.visible, true);
    assert.equal(chip.label, '0.5.1');
  });
});

describe('unified Updates window controller', () => {
  const t = makeT(en);

  it('maps declarative runtime items into display models covering all statuses', () => {
    assert.equal(runtimesSummaryKey({ checking: true, items: [] }).key, 'update.runtimes.checking');
    assert.equal(runtimesSummaryKey({ checking: false, items: [] }).key, 'update.runtimes.empty');
    assert.equal(
      runtimesSummaryKey({ checking: false, availableCount: 0, items: [{}] }).key,
      'update.runtimes.summaryNone',
    );
    assert.equal(
      runtimesSummaryKey({ checking: false, availableCount: 1, items: [{}] }).key,
      'update.runtimes.summaryOne',
    );
    assert.deepEqual(runtimesSummaryKey({ checking: false, availableCount: 2, items: [{}, {}] }), {
      key: 'update.runtimes.summaryMany',
      vars: { count: 2 },
    });

    const avail = runtimeRowModel(
      {
        id: 'r1',
        label: 'Tool One',
        installedVersion: '1.0.0',
        latestVersion: '1.2.0',
        checkable: true,
        available: true,
        status: 'available',
      },
      t,
    );
    assert.equal(avail.versionText, '1.0.0 → 1.2.0');
    assert.equal(avail.badgeText, 'Update available');
    assert.equal(avail.badgeKind, 'available');

    const uncheckable = runtimeRowModel(
      {
        id: 'r2',
        label: 'Tool Two',
        installedVersion: '2.0.0',
        checkable: false,
        available: false,
        status: 'uncheckable',
      },
      t,
    );
    assert.equal(uncheckable.versionText, '2.0.0');
    assert.equal(uncheckable.badgeText, 'Cannot pre-check');
    assert.equal(uncheckable.badgeKind, 'uncheckable');

    const errored = runtimeRowModel(
      {
        id: 'r3',
        label: 'Tool Three',
        installedVersion: '3.1.0',
        checkable: true,
        available: false,
        status: 'error',
        error: 'HTTP 503',
      },
      t,
    );
    assert.equal(errored.versionText, '3.1.0');
    assert.equal(errored.errorText, 'Check failed: HTTP 503');
    assert.equal(errored.badgeKind, 'error');

    const current = runtimeRowModel(
      {
        id: 'r4',
        label: 'Tool Four',
        installedVersion: '4.0.0',
        latestVersion: '4.0.0',
        checkable: true,
        available: false,
        status: 'current',
      },
      t,
    );
    assert.equal(current.versionText, '4.0.0');
    assert.equal(current.badgeText, 'Up to date');

    const busy = runtimeRowModel(
      {
        id: 'r5',
        label: 'Tool Five',
        installedVersion: '5.0.0',
        checkable: false,
        available: false,
        status: 'uncheckable',
        upgradable: true,
        activeSessions: 2,
        updateStatus: 'updating',
      },
      t,
    );
    assert.equal(busy.sessionsText, '2 active sessions');
    assert.equal(busy.buttonDisabled, true);
    assert.equal(busy.badgeKind, 'updating');
    assert.equal(busy.badgeText, 'Updating…');

    const unknownInstaller = runtimeRowModel(
      {
        id: 'r6',
        label: 'Tool Six',
        installedVersion: '6.0.0',
        latestVersion: '6.1.0',
        checkable: true,
        available: true,
        status: 'available',
        upgradable: false,
        upgradeReason: 'unrecognized-installer',
        updateStatus: 'idle',
      },
      t,
    );
    assert.equal(unknownInstaller.buttonDisabled, true);
    assert.match(unknownInstaller.installerText, /Installer not recognized/i);

    const failedUpdate = runtimeRowModel(
      {
        id: 'r7',
        label: 'Tool Seven',
        installedVersion: '7.0.0',
        latestVersion: '7.1.0',
        checkable: true,
        available: true,
        status: 'available',
        upgradable: true,
        updateStatus: 'error',
        updateError: 'exit code 1',
        updateOutput: 'stderr tail here',
      },
      t,
    );
    assert.equal(failedUpdate.badgeKind, 'error');
    assert.equal(failedUpdate.badgeText, 'Update failed');
    assert.equal(failedUpdate.errorText, 'Update failed: exit code 1');
    assert.equal(failedUpdate.outputText, 'stderr tail here');
    assert.equal(failedUpdate.buttonDisabled, false);
  });
});

describe('unified Updates window manual updates and confirmation', () => {
  const t = makeT(en);

  it('supports Update, Update all, active-Session confirmation, Escape cancel, and live row status/output updates', async () => {
    const doc = makeFakeDocument();
    const calls = { update: [], updateAll: [], closed: 0 };
    let changedCb = null;

    const initialState = {
      checkedAt: '2026-12-20T13:00:00.000Z',
      checking: false,
      availableCount: 2,
      items: [
        {
          id: 'r1',
          label: 'Alpha',
          installedVersion: '1.0.0',
          latestVersion: '1.2.0',
          checkable: true,
          available: true,
          status: 'available',
          upgradable: true,
          activeSessions: 1,
          updateStatus: 'idle',
        },
        {
          id: 'r2',
          label: 'Beta',
          installedVersion: '2.0.0',
          checkable: false,
          available: false,
          status: 'uncheckable',
          upgradable: true,
          activeSessions: 0,
          updateStatus: 'idle',
        },
        {
          id: 'r3',
          label: 'Gamma',
          installedVersion: '3.0.0',
          latestVersion: '3.5.0',
          checkable: true,
          available: true,
          status: 'available',
          upgradable: false,
          upgradeReason: 'unrecognized-installer',
          activeSessions: 0,
          updateStatus: 'idle',
        },
      ],
    };

    const api = {
      getUpdateState: async () => ({
        ok: true,
        state: { configured: true, available: false, running: '0.5.0', baseline: '0.5.0', latest: '0.5.0' },
      }),
      checkForUpdate: async () => ({
        ok: true,
        state: { configured: true, available: false, running: '0.5.0', baseline: '0.5.0', latest: '0.5.0' },
      }),
      runUpdate: async () => ({ ok: true, version: '0.5.0' }),
      openInTerminal: async () => ({ ok: true }),
      restartApp: () => {},
      onProgress: () => () => {},
      onUpdateAvailable: () => () => {},
      close: () => {
        calls.closed += 1;
      },
    };

    const runtimes = {
      getUpdateState: async () => initialState,
      checkUpdates: async () => initialState,
      updateRuntime: async (runtimeId, opts = {}) => {
        calls.update.push({ runtimeId, confirmed: Boolean(opts.confirmed) });
        if (runtimeId === 'r1' && !opts.confirmed) {
          return {
            ok: false,
            needsConfirmation: true,
            busy: [{ id: 'r1', name: 'Alpha', count: 1 }],
          };
        }
        return { ok: true, queued: [runtimeId], skipped: [] };
      },
      updateAllRuntimes: async (opts = {}) => {
        calls.updateAll.push({ confirmed: Boolean(opts.confirmed) });
        if (!opts.confirmed) {
          return {
            ok: false,
            needsConfirmation: true,
            busy: [{ id: 'r1', name: 'Alpha', count: 1 }],
          };
        }
        return { ok: true, queued: ['r1'], skipped: [] };
      },
      onChanged: (cb) => {
        changedCb = cb;
        return () => {};
      },
    };

    const controller = mountUpdateWindow({
      window: { t, api, runtimes, ui: { onChange: () => () => {} } },
      document: doc,
    });
    await controller.ready;

    // Update all visible because r1 is checkable + available + upgradable.
    assert.equal(doc.ids['up-runtimes-all'].classList.contains('hidden'), false);
    const rows = doc.ids['up-runtimes-list'].children;
    assert.equal(rows.length, 3);
    const findButton = (row) => row.children[0].children.find((el) => el.tagName === 'BUTTON');
    assert.equal(findButton(rows[0]).disabled, false);
    assert.equal(findButton(rows[1]).disabled, false); // trigger-only still updatable
    assert.equal(findButton(rows[2]).disabled, true); // unrecognized installer disabled

    // Clicking Update on busy runtime opens inline confirmation banner.
    await findButton(rows[0]).trigger('click');
    assert.equal(doc.ids['up-confirm'].classList.contains('hidden'), false);
    assert.match(doc.ids['up-confirm-text'].textContent, /Alpha/);
    assert.match(doc.ids['up-confirm-text'].textContent, /1 active session/);

    // Escape cancels confirmation without closing the window.
    await doc.trigger('keydown', { key: 'Escape' });
    assert.equal(doc.ids['up-confirm'].classList.contains('hidden'), true);
    assert.equal(calls.closed, 0);
    assert.deepEqual(calls.update, [{ runtimeId: 'r1', confirmed: false }]);

    // Clicking Update all opens confirmation, then confirming calls with confirmed: true.
    await doc.ids['up-runtimes-all'].trigger('click');
    assert.equal(doc.ids['up-confirm'].classList.contains('hidden'), false);
    await doc.ids['up-confirm-yes'].trigger('click');
    assert.equal(doc.ids['up-confirm'].classList.contains('hidden'), true);
    assert.deepEqual(calls.updateAll, [{ confirmed: false }, { confirmed: true }]);

    // Cancel button clears banner cleanly.
    await findButton(rows[0]).trigger('click');
    await doc.ids['up-confirm-cancel'].trigger('click');
    assert.equal(doc.ids['up-confirm'].classList.contains('hidden'), true);
    assert.equal(calls.update.length, 2);

    // Live error update renders inline output tail on row.
    changedCb({
      type: 'updates',
      updates: {
        ...initialState,
        items: [
          {
            ...initialState.items[0],
            updateStatus: 'error',
            updateError: 'boom',
            updateOutput: 'line 1\nline 2',
          },
          initialState.items[1],
          initialState.items[2],
        ],
      },
    });
    const updatedRow0 = doc.ids['up-runtimes-list'].children[0];
    assert.ok(updatedRow0.children.some((el) => el.textContent === 'line 1\nline 2'));
  });
});

describe('unified Updates window Run in terminal fallback', () => {
  const t = makeT();

  it('shows Run in terminal on failed and unrecognized-installer rows and invokes main', async () => {
    const failedModel = runtimeRowModel(
      {
        id: 'r1',
        label: 'Alpha',
        installedVersion: '1.0.0',
        checkable: true,
        available: true,
        status: 'available',
        upgradable: true,
        updateStatus: 'error',
        updateError: 'exit 1',
      },
      t,
    );
    assert.equal(failedModel.showTerminalButton, true);
    assert.equal(failedModel.terminalButtonText, 'Run in terminal');

    const unknownModel = runtimeRowModel(
      {
        id: 'r3',
        label: 'Gamma',
        installedVersion: '0.80.0',
        checkable: true,
        available: true,
        status: 'available',
        upgradable: false,
        upgradeReason: 'unrecognized-installer',
        updateStatus: 'idle',
      },
      t,
    );
    assert.equal(unknownModel.showTerminalButton, true);
    assert.equal(unknownModel.terminalButtonText, 'Run in terminal');

    const normalModel = runtimeRowModel(
      {
        id: 'r2',
        label: 'Beta',
        installedVersion: '1.0.0',
        checkable: true,
        available: false,
        status: 'current',
        upgradable: true,
        updateStatus: 'idle',
      },
      t,
    );
    assert.equal(normalModel.showTerminalButton, false);

    const unsupportedModel = runtimeRowModel(
      {
        id: 'r4',
        label: 'Delta',
        installedVersion: '1.0.0',
        checkable: false,
        available: false,
        status: 'uncheckable',
        upgradable: false,
        upgradeReason: 'unsupported',
        updateStatus: 'error',
        updateError: 'nope',
      },
      t,
    );
    assert.equal(unsupportedModel.showTerminalButton, false);

    const doc = makeFakeDocument();
    const terminalCalls = [];
    let closed = 0;
    let nextResult = { ok: true };

    const api = {
      getUpdateState: async () => ({
        ok: true,
        state: { configured: true, available: false, baseline: '0.5.0' },
      }),
      checkForUpdate: async () => ({
        ok: true,
        state: { configured: true, available: false, baseline: '0.5.0' },
      }),
      runUpdate: async () => ({ ok: true, version: '0.5.0' }),
      openInTerminal: async () => ({ ok: true }),
      openRuntimeInTerminal: async (...args) => {
        terminalCalls.push(args);
        return nextResult;
      },
      restartApp: () => {},
      onProgress: () => () => {},
      onUpdateAvailable: () => () => {},
      close: () => { closed += 1; },
    };

    const runtimes = {
      getUpdateState: async () => ({
        checkedAt: '2026-12-20T13:00:00.000Z',
        checking: false,
        availableCount: 2,
        items: [
          {
            id: 'r1',
            label: 'Alpha',
            installedVersion: '1.0.0',
            latestVersion: '1.1.0',
            checkable: true,
            available: true,
            status: 'available',
            upgradable: true,
            updateStatus: 'error',
            updateError: 'permission denied',
            updateOutput: 'EACCES',
          },
          {
            id: 'r3',
            label: 'Gamma',
            installedVersion: '0.80.0',
            latestVersion: '0.82.0',
            checkable: true,
            available: true,
            status: 'available',
            upgradable: false,
            upgradeReason: 'unrecognized-installer',
            updateStatus: 'idle',
          },
          {
            id: 'r2',
            label: 'Beta',
            installedVersion: '2.0.0',
            latestVersion: '2.0.0',
            checkable: true,
            available: false,
            status: 'current',
            upgradable: true,
            updateStatus: 'idle',
          },
        ],
      }),
      checkUpdates: async () => null,
      updateRuntime: async () => ({ ok: true }),
      updateAllRuntimes: async () => ({ ok: true }),
      onChanged: () => () => {},
    };

    const controller = mountUpdateWindow({
      window: { t, api, runtimes, ui: { onChange: () => () => {} } },
      document: doc,
    });
    await controller.ready;

    const findButtonByText = (node, label) => {
      if (!node) return null;
      if (node.tagName === 'BUTTON' && node.textContent === label) return node;
      for (const child of node.children || []) {
        const hit = findButtonByText(child, label);
        if (hit) return hit;
      }
      return null;
    };

    const rows = doc.ids['up-runtimes-list'].children;
    const r1TermBtn = findButtonByText(rows[0], 'Run in terminal');
    const r3TermBtn = findButtonByText(rows[1], 'Run in terminal');
    const r2TermBtn = findButtonByText(rows[2], 'Run in terminal');

    assert.ok(r1TermBtn, 'failed row must render Run in terminal');
    assert.ok(r3TermBtn, 'unrecognized-installer row must render Run in terminal');
    assert.equal(r2TermBtn, null, 'current row must not render Run in terminal');

    // Rejection keeps the Updates window open and shows an inline error.
    nextResult = { ok: false, error: 'not-installed' };
    await r1TermBtn.trigger('click');
    assert.deepEqual(terminalCalls, [['r1']]);
    assert.equal(closed, 0);
    assert.equal(doc.ids['up-status'].classList.contains('hidden'), false);
    assert.match(doc.ids['up-status'].textContent, /not-installed/);

    // Success invokes with runtimeId only and closes the Updates window.
    nextResult = { ok: true };
    await r3TermBtn.trigger('click');
    assert.deepEqual(terminalCalls, [['r1'], ['r3']]);
    assert.equal(closed, 1);

    // update-preload.js must forward only runtimeId, never a command string.
    const root = path.join(__dirname, '..');
    const updatePreload = fs.readFileSync(path.join(root, 'update-preload.js'), 'utf8');
    assert.match(
      updatePreload,
      /openRuntimeInTerminal:\s*\(runtimeId\)\s*=>\s*ipcRenderer\.invoke\('update:runtime-terminal',\s*\{\s*runtimeId\s*\}\)/,
    );
  });

  it('mounts both sections and refreshes TabDesk and all runtimes on Check again', async () => {
    const doc = makeFakeDocument();
    let tabdeskChecks = 0;
    let runtimeChecks = 0;
    let changedCb = null;

    const api = {
      getUpdateState: async () => ({
        ok: true,
        state: {
          configured: true,
          available: true,
          running: '0.5.0',
          latest: '0.6.0',
          commits: ['abc1234 Release 0.6.0'],
        },
      }),
      checkForUpdate: async (refresh) => {
        tabdeskChecks += refresh ? 1 : 0;
        return {
          ok: true,
          state: {
            configured: true,
            available: true,
            running: '0.5.0',
            latest: '0.6.0',
            commits: ['abc1234 Release 0.6.0'],
          },
        };
      },
      runUpdate: async () => ({ ok: true, version: '0.6.0' }),
      openInTerminal: async () => ({ ok: true }),
      restartApp: () => {},
      onProgress: () => () => {},
      onUpdateAvailable: () => () => {},
      close: () => {},
    };

    const runtimes = {
      getUpdateState: async () => ({
        checkedAt: '2026-12-20T13:00:00.000Z',
        checking: false,
        availableCount: 1,
        items: [
          {
            id: 'r1',
            label: 'Alpha Tool',
            installedVersion: '1.0.0',
            latestVersion: '1.1.0',
            checkable: true,
            available: true,
            status: 'available',
          },
          {
            id: 'r2',
            label: 'Beta Tool',
            installedVersion: '2.0.0',
            checkable: false,
            available: false,
            status: 'uncheckable',
          },
        ],
      }),
      checkUpdates: async () => {
        runtimeChecks += 1;
        return {
          checkedAt: '2026-12-20T13:01:00.000Z',
          checking: false,
          availableCount: 0,
          items: [
            {
              id: 'r1',
              label: 'Alpha Tool',
              installedVersion: '1.1.0',
              latestVersion: '1.1.0',
              checkable: true,
              available: false,
              status: 'current',
            },
          ],
        };
      },
      onChanged: (cb) => {
        changedCb = cb;
        return () => {};
      },
    };

    const win = {
      t,
      api,
      runtimes,
      ui: { onChange: () => () => {} },
    };

    const controller = mountUpdateWindow({ window: win, document: doc });
    await controller.ready;

    // TabDesk top section
    assert.equal(doc.ids['up-from'].textContent, '0.5.0');
    assert.equal(doc.ids['up-to'].textContent, '0.6.0');
    assert.equal(doc.ids['up-run'].classList.contains('hidden'), false);
    assert.equal(doc.ids['up-runtimes-list'].children.length, 2);
    assert.equal(doc.ids['up-runtimes-lead'].textContent, '1 runtime has an update available.');

    // Trigger Check again — refreshes both TabDesk and runtimes.
    await doc.ids['up-recheck'].trigger('click');
    assert.equal(tabdeskChecks, 1);
    assert.equal(runtimeChecks, 1);
    assert.equal(doc.ids['up-runtimes-list'].children.length, 1);
    assert.equal(doc.ids['up-runtimes-lead'].textContent, 'All checkable runtimes are up to date.');

    // Live updates event re-renders runtime section.
    changedCb({
      type: 'updates',
      updates: {
        checking: false,
        availableCount: 0,
        items: [],
      },
    });
    assert.equal(doc.ids['up-runtimes-lead'].textContent, 'No agent runtimes found on PATH.');
  });
});

describe('Settings Updates entry points and locale parity', () => {
  it('renders deferred runtime row state with badge and waiting note', () => {
    const t = makeT(en);
    const model = runtimeRowModel(
      {
        id: 'r1',
        label: 'Alpha Tool',
        installedVersion: '1.0.0',
        latestVersion: '1.2.0',
        checkable: true,
        available: true,
        status: 'available',
        upgradable: true,
        activeSessions: 2,
        updateStatus: 'deferred',
        deferred: true,
      },
      t,
    );
    assert.equal(model.versionText, '1.0.0 → 1.2.0');
    assert.equal(model.badgeKind, 'deferred');
    assert.equal(model.badgeText, en['update.runtimes.deferred']);
    assert.equal(model.deferredNote, en['update.runtimes.deferredNote']);
    assert.equal(model.sessionsText, '2 active sessions');
    assert.equal(model.buttonDisabled, false);
    assert.equal(model.buttonText, 'Update');
    assert.equal(model.buttonPrimary, false);
  });

  it('exposes openUpdate and setAutoUpdateRuntimes in settings-preload and checkbox beside Updates in General', () => {
    const root = path.join(__dirname, '..');
    const preload = fs.readFileSync(path.join(root, 'settings-preload.js'), 'utf8');
    const html = fs.readFileSync(path.join(root, 'renderer', 'settings.html'), 'utf8');
    const js = fs.readFileSync(path.join(root, 'renderer', 'settings.js'), 'utf8');

    assert.match(preload, /openUpdate:\s*\(\)\s*=>\s*ipcRenderer\.invoke\('update:open'\)/);
    assert.match(
      preload,
      /setAutoUpdateRuntimes:\s*\(on\)\s*=>\s*ipcRenderer\.invoke\('runtimes:set-auto-update'/,
    );
    assert.match(
      html,
      /data-section="general"[\s\S]*id="st-updates-general"[\s\S]*id="st-auto-update-runtimes"[\s\S]*data-section="about"[\s\S]*id="st-updates-about"/,
    );
    assert.match(js, /st-updates-general/);
    assert.match(js, /st-updates-about/);
    assert.match(js, /st-auto-update-runtimes/);
    assert.match(js, /window\.api\.openUpdate/);
    assert.match(js, /window\.api\.setAutoUpdateRuntimes/);
  });

  it('keeps exact key parity between English and Swedish locale bundles', () => {
    const enKeys = Object.keys(en).sort();
    const svKeys = Object.keys(sv).sort();
    assert.deepEqual(enKeys, svKeys);
  });
});
