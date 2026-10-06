const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const codex = require('../codex-limits');
const droid = require('../droid-limits');
const kimi = require('../kimi-limits');
const claude = require('../usage-limits');

test('Codex reads credits without requiring an unexpired quota window', () => {
  const snapshot = (credits) => JSON.stringify({ rate_limits: { credits } });
  assert.deepEqual(codex.parseRateLimits(snapshot({ balance: '1234.5678', has_credits: true }), 0), {
    credits: { balance: 1234.5678 },
  });
  assert.deepEqual(codex.parseRateLimits(snapshot({ balance: '0', has_credits: false }), 0), {
    credits: { balance: 0 },
  });
  assert.deepEqual(codex.parseRateLimits(snapshot({ unlimited: true, balance: null }), 0), {
    credits: { unlimited: true },
  });
  for (const balance of [null, '', ' ', false, {}, 'oops', 'Infinity', '-1', '0x10']) {
    assert.equal(codex.parseRateLimits(snapshot({ balance }), 0), null);
  }
  assert.equal(codex.parseRateLimits('{"rate_limits":null}\n{"credits":{"balance":"12"}}', 0), null);
  assert.deepEqual(codex.parseRateLimits(snapshot({ balance: '42' }) + '\n' + snapshot(null), 0), null);
});

test('Factory converts its extra-usage wallet from cents, including zero', () => {
  assert.deepEqual(droid.normalize({ extraUsageBalanceCents: 1234 }, 0), {
    credits: { balance: 12.34, currency: 'USD' },
  });
  assert.deepEqual(droid.normalize({ extraUsageBalanceCents: 0 }, 0), {
    credits: { balance: 0, currency: 'USD' },
  });
  for (const extraUsageBalanceCents of [null, '', '1234', false, -1, Infinity, NaN]) {
    assert.equal(droid.normalize({ extraUsageBalanceCents }, 0), null);
  }
  const withQuota = droid.normalize({
    extraUsageBalanceCents: 1234,
    limits: { standard: { weekly: { usedPercent: 40 } } },
  }, 0);
  assert.equal(withQuota.week.pct, 40);
  assert.equal(withQuota.credits.balance, 12.34);
});

test('Kimi reads only its booster wallet using the CLI fixed-point units', () => {
  const payload = (amountLeft, extra = {}) => ({ boosterWallet: {
    balance: { type: 'BOOSTER', amount: '5000000000', amountLeft }, ...extra,
  } });
  assert.deepEqual(kimi.normalize(payload('1234000000')), {
    credits: { balance: 12.34, currency: 'USD' },
  });
  assert.deepEqual(kimi.normalize(payload('0', { monthlyChargeLimit: { currency: 'CNY' } })), {
    credits: { balance: 0, currency: 'CNY' },
  });
  assert.deepEqual(kimi.normalize(payload('1')), {
    credits: { balance: 0.01, currency: 'USD' },
  });
  for (const amountLeft of [null, '', ' ', false, -1, 'oops', Infinity]) {
    assert.equal(kimi.normalize(payload(amountLeft)), null);
  }
  assert.equal(kimi.normalize(payload('1234', { monthlyUsed: { currency: 'invalid' } })), null);
  assert.equal(kimi.normalize({ boosterWallet: { balance: { type: 'SUBSCRIPTION', amountLeft: '1234' } } }), null);
  assert.equal(claude.normalize({ extra_usage: { is_enabled: true, monthly_limit: 5000, used_credits: 1000 } }), null);
});

test('the credit readout follows focus, hides while switching and drops late replies', async () => {
  const strings = require('../i18n/en.json');
  const nodes = new Map();
  function node(id) {
    if (!nodes.has(id)) {
      const classes = new Set();
      const children = new Map();
      nodes.set(id, {
        title: '', textContent: '', dataset: {}, style: {},
        classList: {
          add: (name) => classes.add(name), remove: (name) => classes.delete(name),
          contains: (name) => classes.has(name),
          toggle: (name, yes) => yes ? classes.add(name) : classes.delete(name),
        },
        querySelector: (selector) => {
          if (!children.has(selector)) children.set(selector, node(id + selector));
          return children.get(selector);
        },
      });
    }
    return nodes.get(id);
  }
  const replies = [];
  const context = vm.createContext({
    document: {
      documentElement: { lang: 'en' }, getElementById: node,
      querySelector: (selector) => node(selector),
    },
    window: { api: { getUsageLimits: () => new Promise((resolve) => replies.push(resolve)) } },
    t: (key, vars = {}) => (strings[key] || key).replace(/\{(\w+)\}/g, (_, name) => vars[name]),
    activeId: 'session', tabs: new Map([['session', { agent: 'codex' }]]),
    tmuxAgentFor: (tab) => tab.agent, agentFor: (tab) => tab.agent,
    agentList: [{ id: 'codex', label: 'Codex' }, { id: 'droid', label: 'Droid' }],
    tickResets: () => {},
  });
  const source = fs.readFileSync(path.join(__dirname, '../renderer/renderer.js'), 'utf8');
  vm.runInContext(source.slice(source.indexOf('// ---- Bottom system bar ----'), source.indexOf('async function refreshSystem()')), context);
  const run = (code) => vm.runInContext(code, context);
  const credits = node('m-credits');
  const value = credits.querySelector('.m-val');

  const first = run('refreshLimits()');
  replies.shift()({ ok: true, credits: { balance: 1234.5 } });
  await first;
  assert.equal(credits.classList.contains('hidden'), false);
  assert.equal(value.textContent, '1,234.5');
  assert.match(credits.title, /Codex/);

  const lateCodex = run('refreshLimits()');
  run("tabs.get(activeId).agent = 'droid'");
  const next = run('refreshLimits()');
  assert.equal(credits.classList.contains('hidden'), true);
  replies.pop()({ ok: true, stale: true, credits: { balance: 0, currency: 'USD' } });
  await next;
  assert.equal(credits.classList.contains('hidden'), false);
  assert.equal(value.textContent, 'USD\u00a00.00');
  assert.match(credits.title, /Droid/);
  assert.match(credits.title, /may lag/);
  replies.shift()({ ok: true, credits: { balance: 9999 } });
  await lateCodex;
  assert.equal(value.textContent, 'USD\u00a00.00');

  run("limits = { ok: true, credits: { unlimited: true } }; renderMeters()");
  assert.equal(value.textContent, '∞');
  run("limits = { ok: true, credits: { balance: 0.004 } }; renderMeters()");
  assert.equal(value.textContent, '0.004');
  run("limits = { ok: false }; renderMeters()");
  assert.equal(credits.classList.contains('hidden'), true);
  assert.equal(value.textContent, '');
  run("tabs.get(activeId).agent = 'grok'");
  await run('refreshLimits()');
  assert.equal(credits.classList.contains('hidden'), true);

  run("tabs.get(activeId).agent = 'codex'");
  const older = run('refreshLimits()');
  run("tabs.get(activeId).agent = 'droid'");
  const abandoned = run('refreshLimits()');
  run("tabs.get(activeId).agent = 'codex'");
  const latest = run('refreshLimits()');
  replies.pop()({ ok: true, credits: { balance: 20 } });
  await latest;
  replies.shift()({ ok: true, credits: { balance: 10 } });
  await older;
  replies.shift()({ ok: true, credits: { balance: 1, currency: 'USD' } });
  await abandoned;
  assert.equal(value.textContent, '20');
});
