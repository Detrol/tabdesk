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
  it('exposes openUpdate in settings-preload and buttons in both General and About', () => {
    const root = path.join(__dirname, '..');
    const preload = fs.readFileSync(path.join(root, 'settings-preload.js'), 'utf8');
    const html = fs.readFileSync(path.join(root, 'renderer', 'settings.html'), 'utf8');
    const js = fs.readFileSync(path.join(root, 'renderer', 'settings.js'), 'utf8');

    assert.match(preload, /openUpdate:\s*\(\)\s*=>\s*ipcRenderer\.invoke\('update:open'\)/);
    assert.match(
      html,
      /data-section="general"[\s\S]*id="st-updates-general"[\s\S]*data-section="about"[\s\S]*id="st-updates-about"/,
    );
    assert.match(js, /st-updates-general/);
    assert.match(js, /st-updates-about/);
    assert.match(js, /window\.api\.openUpdate/);
  });

  it('keeps exact key parity between English and Swedish locale bundles', () => {
    const enKeys = Object.keys(en).sort();
    const svKeys = Object.keys(sv).sort();
    assert.deepEqual(enKeys, svKeys);
  });
});
