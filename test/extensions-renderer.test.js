const test = require('node:test');
const assert = require('node:assert/strict');
const en = require('../i18n/en.json');
const {
  availability,
  groupComponents,
  isCurrent,
  isDirty,
  kindSelection,
  setEnabled,
  requiresPluginTrust,
  supportsKind,
  supportedScopes,
  mountExtensions,
} = require('../renderer/extensions.js');

test('late detail replies and dirty edits are identified against the current selection', () => {
  assert.equal(isCurrent(4, 5), false);
  assert.equal(isCurrent(5, 5), true);
  assert.equal(isDirty('unsaved', 'saved'), true);
  assert.equal(isDirty('saved', 'saved'), false);
});

test('unknown availability is distinct from an unsupported native toggle', () => {
  assert.equal(availability({ enabled: null, toggle: true }), 'unknown');
  assert.equal(
    availability({
      enabled: null,
      toggle: false,
      reason: 'The runtime did not report plugin state',
    }),
    'unknown',
  );
  assert.equal(
    availability({ enabled: null, toggle: false, reason: 'No confirmed native toggle' }),
    'unsupported',
  );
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
  assert.deepEqual(
    groupComponents(
      [
        { type: 'commands', name: 'review.md', description: 'Review changes' },
        { type: 'hooks', name: 'after-write' },
      ],
      null,
    ),
    [
      { type: 'commands', items: [{ name: 'review.md', description: 'Review changes' }] },
      { type: 'hooks', items: [{ name: 'after-write', description: '' }] },
    ],
  );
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
  assert.deepEqual(await setEnabled(api, args, row, false, inventory), {
    ok: false,
    error: 'write failed',
  });
  assert.equal(row.enabled, true);
  assert.equal(inventory[0].agents[0].enabled, true);

  api.extensionsSetEnabled = async () => ({ ok: true, enabled: false });
  await setEnabled(api, args, row, false, inventory);
  assert.equal(row.enabled, false);
  assert.equal(inventory[0].agents[0].enabled, false);
});

test('capability helpers derive trust, kind support, and scopes strictly from declarative metadata', () => {
  const customTrust = {
    id: 'custom-runner',
    label: 'Trusted Runner',
    capabilities: { skills: true, plugins: true, pluginTrust: true },
    extensions: {
      skills: { scopes: ['global', 'project'] },
      plugins: { scopes: ['global', 'project'], installScopes: ['global'], requiresTrust: true },
    },
  };
  const grokLookalike = {
    id: 'grok',
    label: 'Grok Lookalike',
    capabilities: { skills: true, plugins: true, pluginTrust: false },
    extensions: {
      skills: { scopes: ['global', 'project'] },
      plugins: {
        scopes: ['global', 'project'],
        installScopes: ['global', 'project'],
        requiresTrust: false,
      },
    },
  };
  const codex = {
    id: 'codex',
    label: 'Codex',
    capabilities: { skills: true, plugins: true, pluginTrust: false },
    extensions: {
      skills: { scopes: ['global'] },
      plugins: { scopes: ['global'], installScopes: ['global'], requiresTrust: false },
    },
  };
  const kimi = {
    id: 'kimi',
    label: 'Kimi Code',
    capabilities: { skills: true, plugins: false, pluginTrust: false },
    extensions: { skills: { scopes: ['global', 'project'] }, plugins: null },
  };
  const aider = {
    id: 'aider',
    label: 'Aider',
    capabilities: { skills: false, plugins: false, pluginTrust: false },
    extensions: null,
  };

  assert.equal(requiresPluginTrust(customTrust), true);
  assert.equal(requiresPluginTrust(grokLookalike), false);
  assert.equal(requiresPluginTrust(codex), false);
  assert.equal(requiresPluginTrust(null), false);

  assert.equal(supportsKind(aider, 'skill'), false);
  assert.equal(supportsKind(aider, 'plugin'), false);
  assert.equal(supportsKind(kimi, 'skill'), true);
  assert.equal(supportsKind(kimi, 'plugin'), false);
  assert.equal(supportsKind(codex, 'plugin'), true);

  assert.deepEqual(supportedScopes(codex, 'skill', 'create'), ['global']);
  assert.deepEqual(supportedScopes('shared', 'skill', 'create'), ['global', 'project']);
  assert.deepEqual(supportedScopes(customTrust, 'plugin', 'filter'), ['global', 'project']);
  assert.deepEqual(supportedScopes(customTrust, 'plugin', 'install'), ['global']);
  assert.deepEqual(supportedScopes(grokLookalike, 'plugin', 'install'), ['global', 'project']);
});

function createFakeDom() {
  class FakeClassList {
    constructor(el) {
      this.el = el;
      this.set = new Set();
    }
    add(...names) {
      names.forEach((n) => n && this.set.add(n));
    }
    remove(...names) {
      names.forEach((n) => this.set.delete(n));
    }
    toggle(name, force) {
      const next = force === undefined ? !this.set.has(name) : Boolean(force);
      if (next) this.set.add(name);
      else this.set.delete(name);
      return next;
    }
    contains(name) {
      return this.set.has(name);
    }
  }

  class FakeElement {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.id = '';
      this.name = '';
      this.type = '';
      this.value = '';
      this.checked = false;
      this.disabled = false;
      this.hidden = false;
      this.selected = false;
      this.tabIndex = 0;
      this.placeholder = '';
      this.dataset = {};
      this.attributes = new Map();
      this.children = [];
      this.parentNode = null;
      this.listeners = new Map();
      this.classList = new FakeClassList(this);
      this._text = '';
    }
    get childNodes() {
      return this.children;
    }
    get options() {
      return this.children.filter((c) => c.tagName === 'OPTION');
    }
    get className() {
      return [...this.classList.set].join(' ');
    }
    set className(val) {
      this.classList.set = new Set(
        String(val || '')
          .split(/\s+/)
          .filter(Boolean),
      );
    }
    get textContent() {
      if (this.children.length === 0) return this._text;
      return this._text + this.children.map((c) => c.textContent).join('');
    }
    set textContent(val) {
      this.children = [];
      this._text = val == null ? '' : String(val);
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
    }
    getAttribute(k) {
      return this.attributes.get(k) ?? null;
    }
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      if (this.tagName === 'SELECT' && child.tagName === 'OPTION' && child.selected) {
        this.value = child.value;
      }
      return child;
    }
    append(...nodes) {
      for (const n of nodes) this.appendChild(n);
    }
    replaceChildren(...nodes) {
      this.children = [];
      this._text = '';
      for (const n of nodes) this.appendChild(n);
    }
    remove() {
      if (!this.parentNode) return;
      this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
      this.parentNode = null;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    dispatch(type, event = {}) {
      const evt = { target: this, preventDefault() {}, stopPropagation() {}, ...event };
      for (const fn of this.listeners.get(type) || []) fn(evt);
    }
    click() {
      this.dispatch('click');
    }
    focus() {}
    closest(selector) {
      let cur = this;
      while (cur) {
        if (selector === '[hidden]' && cur.hidden) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    matches(selector) {
      if (selector.startsWith('#')) return this.id === selector.slice(1);
      if (selector.startsWith('.')) return this.classList.contains(selector.slice(1));
      const attrMatch = selector.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
      if (attrMatch) {
        const [, attr, expected] = attrMatch;
        const actual = attr === 'name' ? this.name : this.getAttribute(attr);
        return expected === undefined ? actual != null && actual !== '' : actual === expected;
      }
      const tagAndAttr = selector.match(/^([a-z]+)\[([^=\]]+)="([^"]*)"\]$/i);
      if (tagAndAttr) {
        const [, tag, attr, expected] = tagAndAttr;
        const actual = attr === 'name' ? this.name : this.getAttribute(attr);
        return this.tagName === tag.toUpperCase() && actual === expected;
      }
      if (selector.includes(':checked')) {
        return this.matches(selector.replace(':checked', '')) && this.checked;
      }
      return this.tagName === selector.toUpperCase();
    }
    querySelectorAll(selector) {
      const parts = selector
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const out = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (
            parts.some((p) => {
              if (p.includes(' ')) {
                const tokens = p.split(/\s+/);
                return child.matches(tokens[tokens.length - 1]);
              }
              return child.matches(p);
            })
          )
            out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
  }

  const byId = new Map();
  const make = (tag, id, attrs = {}) => {
    const el = new FakeElement(tag);
    if (id) {
      el.id = id;
      byId.set(id, el);
    }
    for (const [k, v] of Object.entries(attrs)) {
      if (k.startsWith('data-')) el.dataset[k.slice(5)] = v;
      else el[k] = v;
    }
    return el;
  };

  const overlay = make('div', 'extensions');
  overlay.classList.add('hidden');
  const tabsNav = make('nav', 'extensions-tabs');
  const tabSkills = make('button', 'extensions-tab-skills', { 'data-kind': 'skill' });
  const tabPlugins = make('button', 'extensions-tab-plugins', { 'data-kind': 'plugin' });
  tabsNav.append(tabSkills, tabPlugins);
  overlay.append(
    tabsNav,
    make('aside', 'extensions-list'),
    make('section', 'extensions-detail'),
    make('div', 'extensions-status'),
    make('div', 'extensions-counts'),
    make('select', 'extensions-project'),
    make('select', 'extensions-agent'),
    make('select', 'extensions-scope'),
    make('select', 'extensions-state'),
    make('input', 'extensions-search'),
    make('button', 'extensions-close'),
    make('button', 'extensions-create'),
    make('button', 'extensions-install'),
  );
  const railBtn = make('button', 'extensions-btn');
  const root = new FakeElement('body');
  root.append(railBtn, overlay);

  const document = {
    activeElement: null,
    getElementById: (id) => byId.get(id) || null,
    createElement: (tag) => new FakeElement(tag),
    querySelectorAll: (sel) => {
      if (sel === '#extensions-tabs [data-kind]') return [tabSkills, tabPlugins];
      return root.querySelectorAll(sel);
    },
    addEventListener() {},
  };
  return { document, byId, tabSkills, tabPlugins };
}

test('Extensions dialog drives filters, scopes, and plugin trust strictly from declarative capabilities (Seam 2)', async () => {
  const { document, byId, tabPlugins } = createFakeDom();
  const installCalls = [];
  const agents = [
    {
      id: 'custom-trust',
      label: 'Trusted Runner',
      capabilities: { skills: true, plugins: true, pluginTrust: true },
      extensions: {
        skills: { scopes: ['global', 'project'] },
        plugins: { scopes: ['global', 'project'], installScopes: ['global'], requiresTrust: true },
      },
    },
    {
      id: 'grok-label-only',
      label: 'Grok Lookalike',
      capabilities: { skills: true, plugins: true, pluginTrust: false },
      extensions: {
        skills: { scopes: ['global', 'project'] },
        plugins: {
          scopes: ['global', 'project'],
          installScopes: ['global', 'project'],
          requiresTrust: false,
        },
      },
    },
    {
      id: 'codex',
      label: 'Codex',
      capabilities: { skills: true, plugins: true, pluginTrust: false },
      extensions: {
        skills: { scopes: ['global'] },
        plugins: { scopes: ['global'], installScopes: ['global'], requiresTrust: false },
      },
    },
    {
      id: 'kimi',
      label: 'Kimi Code',
      capabilities: { skills: true, plugins: false, pluginTrust: false },
      extensions: { skills: { scopes: ['global', 'project'] }, plugins: null },
    },
    {
      id: 'aider',
      label: 'Aider',
      capabilities: { skills: false, plugins: false, pluginTrust: false },
      extensions: null,
    },
  ];

  const window = {
    t: (key, vars = {}) => {
      let text = en[key] || key;
      for (const [k, v] of Object.entries(vars)) text = text.replace(`{${k}}`, String(v));
      return text;
    },
    confirm: () => true,
    api: {
      extensionsList: async () => ({ ok: true, skills: [], plugins: [], agents, warnings: [] }),
      extensionsPreview: async ({ source }) => ({
        ok: true,
        items: [{ name: 'demo-plugin', description: 'Demo', selector: source }],
      }),
      extensionsInstall: async (payload) => {
        installCalls.push(payload);
        return { ok: true };
      },
    },
  };

  const controller = mountExtensions({ window, document });
  controller.open({ projects: [{ path: '/proj', name: 'Demo' }], projectPath: '/proj' });
  await new Promise((r) => setImmediate(r));

  // On Skills tab: agent filter excludes minimal runtime `aider`, includes `kimi`
  assert.deepEqual(
    byId.get('extensions-agent').options.map((o) => o.value),
    ['', 'custom-trust', 'grok-label-only', 'codex', 'kimi'],
  );

  // Create Skill form limits scope to ['global'] when codex is chosen, restores ['global', 'project'] for shared
  byId.get('extensions-create').click();
  const createTarget = byId.get('extensions-detail').querySelector('[name="target"]');
  const createScope = byId.get('extensions-detail').querySelector('[name="scope"]');
  assert.deepEqual(
    createTarget.options.map((o) => o.value),
    ['shared', 'custom-trust', 'grok-label-only', 'codex', 'kimi'],
  );
  createTarget.value = 'codex';
  createTarget.dispatch('change');
  assert.deepEqual(
    createScope.options.map((o) => o.value),
    ['global'],
  );

  // Switch to Plugins tab: agent filter excludes both `aider` and `kimi`
  tabPlugins.click();
  assert.deepEqual(
    byId.get('extensions-agent').options.map((o) => o.value),
    ['', 'custom-trust', 'grok-label-only', 'codex'],
  );

  // Open Install form on Plugins tab
  byId.get('extensions-install').click();
  const detail = byId.get('extensions-detail');
  const sourceInput = detail.querySelector('[name="source"]');
  const targetSelect = detail.querySelector('[name="target"]');
  const scopeSelect = detail.querySelector('[name="scope"]');
  const trustCheck = detail.querySelector('[name="trust"]');
  const trustField = trustCheck.parentNode;

  // Target dropdown only includes plugin-capable runtimes
  assert.deepEqual(
    targetSelect.options.map((o) => o.value),
    ['custom-trust', 'grok-label-only', 'codex'],
  );

  // First target is custom-trust (pluginTrust: true, installScopes: ['global'])
  assert.equal(targetSelect.value, 'custom-trust');
  assert.deepEqual(
    scopeSelect.options.map((o) => o.value),
    ['global'],
  );
  assert.equal(trustField.hidden, false);
  assert.match(trustField.textContent, /Trusted Runner/);

  // Preview and attempt install without trust -> blocked with agent-parameterized message
  sourceInput.value = 'demo-plugin@market';
  const primaryBtns = detail
    .querySelectorAll('button')
    .filter((b) => b.classList.contains('primary'));
  const [previewBtn, installBtn] = primaryBtns;
  previewBtn.click();
  await new Promise((r) => setImmediate(r));
  installBtn.click();
  await new Promise((r) => setImmediate(r));
  assert.equal(installCalls.length, 0);
  assert.match(byId.get('extensions-status').textContent, /Trusted Runner/);

  // Check trust -> install proceeds with trust: true
  trustCheck.checked = true;
  installBtn.click();
  await new Promise((r) => setImmediate(r));
  assert.equal(installCalls.length, 1);
  assert.equal(installCalls[0].agent, 'custom-trust');
  assert.equal(installCalls[0].trust, true);

  // Reopen install and pick "Grok Lookalike" (label includes "Grok" but pluginTrust: false)
  byId.get('extensions-install').click();
  const detail2 = byId.get('extensions-detail');
  const source2 = detail2.querySelector('[name="source"]');
  const target2 = detail2.querySelector('[name="target"]');
  const scope2 = detail2.querySelector('[name="scope"]');
  const trust2 = detail2.querySelector('[name="trust"]');
  target2.value = 'grok-label-only';
  target2.dispatch('change');
  assert.equal(trust2.parentNode.hidden, true);
  assert.deepEqual(
    scope2.options.map((o) => o.value),
    ['global', 'project'],
  );
  source2.value = 'other-plugin@market';
  const [previewBtn2, installBtn2] = detail2
    .querySelectorAll('button')
    .filter((b) => b.classList.contains('primary'));
  previewBtn2.click();
  await new Promise((r) => setImmediate(r));
  installBtn2.click();
  await new Promise((r) => setImmediate(r));
  assert.equal(installCalls.length, 2);
  assert.equal(installCalls[1].agent, 'grok-label-only');
  assert.equal(installCalls[1].trust, undefined);
});
