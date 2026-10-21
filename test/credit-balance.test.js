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
});

test('Claude uses the prepaid wallet, never the monthly spending cap', () => {
  const quota = { five_hour: { utilization: 32 } };
  const wallet = { amount: 1234, currency: 'EUR' };
  assert.deepEqual(claude.normalize(quota, wallet).credits, { balance: 12.34, currency: 'EUR' });
  assert.equal(claude.normalize(quota, wallet).session.pct, 32);
  assert.deepEqual(claude.normalize(null, { amount: 0, currency: 'USD' }), {
    credits: { balance: 0, currency: 'USD' },
  });
  const spendingCap = { extra_usage: { is_enabled: true, monthly_limit: 5000, used_credits: 1000 } };
  assert.equal(claude.normalize(spendingCap), null);
  assert.deepEqual(claude.normalize(spendingCap, wallet), { credits: { balance: 12.34, currency: 'EUR' } });
  for (const amount of [null, '', '1234', false, -1, Infinity, NaN]) {
    assert.equal(claude.normalize(null, { amount, currency: 'EUR' }), null);
  }
  for (const currency of [null, '', 'eur', 'invalid']) {
    assert.equal(claude.normalize(null, { amount: 1234, currency }), null);
  }
});

test('Claude resolves the token account and keeps quota meters when its wallet is unavailable', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../usage-limits.js'), 'utf8');
  const api = 'https://api.anthropic.com/api/oauth';
  const org = '01234567-89ab-cdef-0123-456789abcdef';
  async function read({ profile = { organization: { uuid: org } }, status = 200, fail = false, timeout = false } = {}) {
    const calls = [];
    const module = { exports: {} };
    const context = vm.createContext({
      require, module, process: { env: { CLAUDE_CODE_OAUTH_TOKEN: 'fixture-token' } },
      AbortController, AbortSignal: timeout ? { any: AbortSignal.any, timeout: () => AbortSignal.abort() } : AbortSignal,
      setTimeout, clearTimeout,
      fetch: async (url, options) => {
        calls.push({ url, options });
        assert.equal(options.headers.Authorization, 'Bearer fixture-token');
        if (options.signal.aborted) throw new DOMException('aborted', 'AbortError');
        if (url === `${api}/usage`) return { ok: true, status: 200, json: async () => ({ five_hour: { utilization: 32 } }) };
        assert.equal(options.redirect, 'error');
        if (url === `${api}/profile`) return { ok: true, json: async () => profile };
        assert.equal(url, `${api}/organizations/${org}/prepaid/credits`);
        assert.equal(options.headers['x-organization-uuid'], org);
        if (fail) throw new Error('wallet network failure');
        return { ok: status === 200, status, json: async () => ({ amount: 1234, currency: 'EUR' }) };
      },
    });
    vm.runInContext(source, context);
    const result = JSON.parse(JSON.stringify(await module.exports.getLimits()));
    assert.equal(result.ok, true);
    assert.equal(result.session.pct, 32);
    const count = calls.length;
    await module.exports.getLimits();
    assert.equal(calls.length, count, 'wallet shares the existing one-minute usage cache');
    return { result, calls };
  }
  const valid = await read();
  assert.deepEqual(valid.result.credits, { balance: 12.34, currency: 'EUR' });
  assert.equal(valid.calls.length, 3);
  for (const options of [{ status: 403 }, { fail: true }, { timeout: true }, { profile: null },
    { profile: { organization: { uuid: '../other-account' } } }]) {
    assert.equal((await read(options)).result.credits, undefined);
  }
});

test('Claude clears all cached and pending balances when the OAuth account changes', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../usage-limits.js'), 'utf8');
  const env = { CLAUDE_CODE_OAUTH_TOKEN: 'A' };
  const module = { exports: {} };
  const pending = [];
  let hold = false;
  let calls = 0;
  const context = vm.createContext({
    require: (id) => id === 'fs' ? { readFileSync: () => '{}' } : require(id),
    module, process: { env }, AbortController, AbortSignal, setTimeout, clearTimeout,
    fetch: async (url, options) => {
      calls++;
      const token = options.headers.Authorization.slice('Bearer '.length);
      if (url.endsWith('/usage')) {
        if (token === 'C') return { ok: false, status: 500 };
        if (hold) return new Promise(resolve => pending.push(resolve));
        return { ok: true, json: async () => ({ five_hour: { utilization: 32 } }) };
      }
      if (url.endsWith('/profile')) return { ok: true, json: async () => ({
        organization: { uuid: '01234567-89ab-cdef-0123-456789abcdef' },
      }) };
      return { ok: true, json: async () => ({ amount: token === 'A' ? 1234 : 99900, currency: 'EUR' }) };
    },
  });
  vm.runInContext(source, context);
  const limits = module.exports;
  assert.equal((await limits.getLimits()).credits.balance, 12.34);
  env.CLAUDE_CODE_OAUTH_TOKEN = 'B';
  assert.equal((await limits.getLimits()).credits.balance, 999);
  env.CLAUDE_CODE_OAUTH_TOKEN = 'C';
  const failure = await limits.getLimits();
  assert.equal(failure.ok, false);
  assert.equal(failure.credits, undefined, 'another account must never be used as the stale fallback');

  hold = true;
  env.CLAUDE_CODE_OAUTH_TOKEN = 'A';
  const older = limits.getLimits();
  env.CLAUDE_CODE_OAUTH_TOKEN = 'B';
  const abandoned = limits.getLimits();
  env.CLAUDE_CODE_OAUTH_TOKEN = 'A';
  const latest = limits.getLimits();
  pending.shift()({ ok: true, json: async () => ({ five_hour: { utilization: 99 } }) });
  assert.equal((await older).ok, false);
  pending.shift()({ ok: true, json: async () => ({ five_hour: { utilization: 88 } }) });
  assert.equal((await abandoned).ok, false);
  const count = calls;
  const joined = limits.getLimits();
  assert.equal(calls, count, 'an old request must not clear the new account request');
  pending.shift()({ ok: true, json: async () => ({ five_hour: { utilization: 7 } }) });
  assert.equal((await latest).session.pct, 7);
  assert.equal((await joined).session.pct, 7);
  assert.equal((await limits.getLimits()).session.pct, 7);
  delete env.CLAUDE_CODE_OAUTH_TOKEN;
  assert.equal((await limits.getLimits()).reason, 'no-token');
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
  assert.equal(value.textContent, '1,235');
  assert.match(credits.title, /Codex/);

  const lateCodex = run('refreshLimits()');
  run("tabs.get(activeId).agent = 'droid'");
  const next = run('refreshLimits()');
  assert.equal(credits.classList.contains('hidden'), true);
  replies.pop()({ ok: true, stale: true, credits: { balance: 0, currency: 'USD' } });
  await next;
  assert.equal(credits.classList.contains('hidden'), false);
  assert.equal(value.textContent, 'USD\u00a00');
  assert.match(credits.title, /Droid/);
  assert.match(credits.title, /may lag/);
  replies.shift()({ ok: true, credits: { balance: 9999 } });
  await lateCodex;
  assert.equal(value.textContent, 'USD\u00a00');

  run("limits = { ok: true, credits: { unlimited: true } }; renderMeters()");
  assert.equal(value.textContent, '∞');
  run("limits = { ok: true, credits: { balance: 0.004 } }; renderMeters()");
  assert.equal(value.textContent, '0');
  run("limits = { ok: true, credits: { balance: 12.34, currency: 'USD' } }; renderMeters()");
  assert.equal(value.textContent, 'USD\u00a012');
  run("document.documentElement.lang = 'sv'; limits = { ok: true, credits: { balance: 12.99, currency: 'EUR' } }; renderMeters()");
  assert.equal(value.textContent, '13\u00a0EUR');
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
