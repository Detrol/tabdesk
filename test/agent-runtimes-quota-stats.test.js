const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { createAgentRuntimes } = require('../runtimes');

const tempDirs = [];

function makeTempDir(prefix = 'tabdesk-qs-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeExecutable(dir, name) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.chmodSync(file, 0o755);
  return file;
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2), 'utf8');
}

function writeText(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

function createHarness(opts = {}) {
  const root = makeTempDir();
  const homeDir = path.join(root, 'home');
  const userDataDir = path.join(root, 'userData');
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  for (const bin of opts.bins || [
    'claude',
    'codex',
    'agy',
    'opencode',
    'kimi',
    'grok',
    'droid',
    'aider',
    'cursor-agent',
  ]) {
    makeExecutable(binDir, bin);
  }

  let nowMs = opts.startTime ?? Date.parse('2026-12-14T12:00:00.000Z');
  const clock = {
    now: () => nowMs,
    set(ms) {
      nowMs = ms;
    },
    advance(ms) {
      nowMs += ms;
    },
  };

  const env = {
    PATH: opts.path !== undefined ? opts.path : `${binDir}:${process.env.PATH || ''}`,
    ...(opts.env || {}),
  };

  const runtimes = createAgentRuntimes({
    homeDir,
    userDataDir,
    env,
    ports: {
      clock,
      ...(opts.ports || {}),
    },
  });

  return {
    root,
    homeDir,
    userDataDir,
    binDir,
    env,
    clock,
    runtimes,
    bridge: runtimes.rendererBridge(),
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('AgentRuntimes — Usage Quota capabilities and unsupported isolation', () => {
  it('declares quota only for the 5 quota-capable runtimes and localUsage for the 7 store-backed runtimes', () => {
    const h = createHarness();
    const byId = new Map(h.bridge.bootSnapshot().catalog.map((d) => [d.id, d]));

    for (const id of ['claude', 'codex', 'antigravity', 'kimi', 'droid']) {
      assert.equal(byId.get(id).capabilities.quota, true, `${id} should support quota`);
    }
    for (const id of ['opencode', 'grok', 'aider', 'cursor']) {
      assert.equal(byId.get(id).capabilities.quota, false, `${id} should not support quota`);
    }

    for (const id of ['claude', 'codex', 'antigravity', 'opencode', 'kimi', 'grok', 'droid']) {
      assert.equal(byId.get(id).capabilities.localUsage, true, `${id} should support localUsage`);
    }
    for (const id of ['aider', 'cursor']) {
      assert.equal(
        byId.get(id).capabilities.localUsage,
        false,
        `${id} should not support localUsage`,
      );
    }

    h.runtimes.dispose();
  });

  it('returns unsupported immediately for plain shell (null) and non-quota runtimes without touching ports or Claude creds', async () => {
    let portCalls = 0;
    const h = createHarness({
      env: { CLAUDE_CODE_OAUTH_TOKEN: 'claude-secret-token' },
      ports: {
        fetchJson: async () => {
          portCalls += 1;
          return { ok: true, status: 200, data: {} };
        },
        execCli: async () => {
          portCalls += 1;
          return { ok: true, stdout: '{}', stderr: '' };
        },
        readKeyring: async () => {
          portCalls += 1;
          return { ok: true, secret: 'x' };
        },
      },
    });
    writeJson(path.join(h.homeDir, '.claude', '.credentials.json'), {
      claudeAiOauth: { accessToken: 'disk-token' },
    });

    for (const target of [null, undefined, 'opencode', 'grok', 'aider', 'cursor', 'unknown']) {
      assert.deepEqual(await h.bridge.getQuota(target), { ok: false, reason: 'unsupported' });
    }
    assert.equal(portCalls, 0);
    h.runtimes.dispose();
  });
});

describe('AgentRuntimes — Claude Code Usage Quota', () => {
  it('reads OAuth usage + prepaid credits, ignores monthly spending caps, and keeps meters if wallet fails', async () => {
    const orgUuid = '01234567-89ab-cdef-0123-456789abcdef';
    const calls = [];
    let walletMode = 'ok';

    const h = createHarness({
      ports: {
        fetchJson: async (url, opts) => {
          calls.push({ url, opts });
          assert.equal(opts.headers.Authorization, 'Bearer claude-disk-token');
          if (url.endsWith('/usage')) {
            return {
              ok: true,
              status: 200,
              data: {
                limits: [
                  {
                    kind: 'session',
                    percent: 42.5,
                    resets_at: '2026-12-14T17:00:00Z',
                    severity: 'normal',
                  },
                  {
                    kind: 'weekly_all',
                    percent: 18,
                    resets_at: 1_797_811_200,
                    severity: 'low',
                  },
                  {
                    kind: 'weekly_scoped',
                    percent: 65,
                    resets_at: '2026-12-20T00:00:00Z',
                    scope: { model: { display_name: 'Opus' } },
                  },
                ],
                extra_usage: { is_enabled: true, monthly_limit: 5000, used_credits: 1000 },
              },
            };
          }
          if (url.endsWith('/profile')) {
            assert.equal(opts.redirect, 'error');
            if (walletMode === 'bad-org') {
              return { ok: true, status: 200, data: { organization: { uuid: '../escape' } } };
            }
            return { ok: true, status: 200, data: { organization: { uuid: orgUuid } } };
          }
          if (url.endsWith(`/organizations/${orgUuid}/prepaid/credits`)) {
            assert.equal(opts.redirect, 'error');
            assert.equal(opts.headers['x-organization-uuid'], orgUuid);
            if (walletMode === 'fail') return { ok: false, status: 500, data: null };
            return { ok: true, status: 200, data: { amount: 1234, currency: 'EUR' } };
          }
          throw new Error(`Unexpected URL: ${url}`);
        },
      },
    });

    writeJson(path.join(h.homeDir, '.claude', '.credentials.json'), {
      nested: { oauthAccessToken: 'claude-disk-token' },
    });

    const first = await h.bridge.getQuota('claude');
    assert.equal(first.ok, true);
    assert.equal(first.session.pct, 42.5);
    assert.equal(first.session.resetsAt, Date.parse('2026-12-14T17:00:00Z'));
    assert.equal(first.session.severity, 'normal');
    assert.equal(first.week.pct, 18);
    assert.equal(first.week.resetsAt, 1_797_811_200 * 1000);
    assert.equal(first.scoped.pct, 65);
    assert.equal(first.scoped.label, 'Opus');
    assert.deepEqual(first.credits, { balance: 12.34, currency: 'EUR' });

    // Cached for 60s
    const countAfterFirst = calls.length;
    const cached = await h.bridge.getQuota('claude');
    assert.equal(calls.length, countAfterFirst);
    assert.deepEqual(cached, first);

    // Wallet failure after TTL keeps plan meters intact
    walletMode = 'fail';
    h.clock.advance(61 * 1000);
    const noWallet = await h.bridge.getQuota('claude');
    assert.equal(noWallet.ok, true);
    assert.equal(noWallet.session.pct, 42.5);
    assert.equal(noWallet.credits, undefined);

    // Bad org UUID does not fetch credits endpoint
    walletMode = 'bad-org';
    h.clock.advance(61 * 1000);
    const badOrg = await h.bridge.getQuota('claude');
    assert.equal(badOrg.ok, true);
    assert.equal(badOrg.credits, undefined);

    h.runtimes.dispose();
  });

  it('ignores extra_usage spending cap when no prepaid wallet exists, supports legacy fields, and isolates account switches', async () => {
    const orgUuid = '01234567-89ab-cdef-0123-456789abcdef';
    const pending = [];
    let holdUsage = false;
    let mode = 'normal';

    const h = createHarness({
      ports: {
        fetchJson: async (url, opts) => {
          const tok = opts.headers.Authorization.slice('Bearer '.length);
          if (url.endsWith('/usage')) {
            if (mode === 'spending-cap-only') {
              return {
                ok: true,
                status: 200,
                data: { extra_usage: { is_enabled: true, monthly_limit: 5000, used_credits: 200 } },
              };
            }
            if (mode === 'network-err') {
              return { ok: false, status: 0, data: null, error: new Error('ECONNRESET') };
            }
            if (mode === 'auth-err') {
              return { ok: false, status: 401, data: null };
            }
            if (holdUsage) {
              return new Promise((resolve) => pending.push({ tok, resolve }));
            }
            return {
              ok: true,
              status: 200,
              data: { five_hour: { utilization: tok === 'acct-A' ? 32 : 77 } },
            };
          }
          if (url.endsWith('/profile')) {
            return { ok: true, status: 200, data: { organization: { uuid: orgUuid } } };
          }
          if (url.endsWith('/prepaid/credits')) {
            if (mode === 'spending-cap-only') return { ok: false, status: 404, data: null };
            return {
              ok: true,
              status: 200,
              data: { amount: tok === 'acct-A' ? 1200 : 99900, currency: 'USD' },
            };
          }
          throw new Error(`Unexpected URL: ${url}`);
        },
      },
    });

    const credsFile = path.join(h.homeDir, '.claude', '.credentials.json');
    const setToken = (accessToken) => writeJson(credsFile, { claudeAiOauth: { accessToken } });
    setToken('acct-A');

    const a1 = await h.bridge.getQuota('claude');
    assert.equal(a1.ok, true);
    assert.equal(a1.session.pct, 32);
    assert.deepEqual(a1.credits, { balance: 12, currency: 'USD' });

    // Transient network error serves stale within 15m (never falls back to local tokens)
    mode = 'network-err';
    h.clock.advance(61 * 1000);
    const stale = await h.bridge.getQuota('claude');
    assert.equal(stale.ok, true);
    assert.equal(stale.stale, true);
    assert.equal(stale.session.pct, 32);

    // 401 auth error must NOT serve stale
    mode = 'auth-err';
    h.clock.advance(61 * 1000);
    assert.deepEqual(await h.bridge.getQuota('claude'), { ok: false, reason: 'auth' });

    // Account switch immediately invalidates cache & lastGood
    mode = 'normal';
    setToken('acct-B');
    const b1 = await h.bridge.getQuota('claude');
    assert.equal(b1.ok, true);
    assert.equal(b1.session.pct, 77);
    assert.deepEqual(b1.credits, { balance: 999, currency: 'USD' });

    // Spending cap alone without prepaid wallet yields shape failure
    mode = 'spending-cap-only';
    setToken('acct-cap');
    const capOnly = await h.bridge.getQuota('claude');
    assert.equal(capOnly.ok, false);
    assert.equal(capOnly.reason, 'shape');

    // A -> B -> A race: stale in-flight request never overwrites latest
    mode = 'normal';
    holdUsage = true;
    setToken('acct-A');
    const pOldA = h.bridge.getQuota('claude');
    await Promise.resolve();
    setToken('acct-B');
    const pB = h.bridge.getQuota('claude');
    await Promise.resolve();
    setToken('acct-A');
    const pNewA = h.bridge.getQuota('claude');
    await Promise.resolve();

    pending.shift().resolve({ ok: true, status: 200, data: { five_hour: { utilization: 99 } } });
    assert.deepEqual(await pOldA, { ok: false, reason: 'account-changed' });
    pending.shift().resolve({ ok: true, status: 200, data: { five_hour: { utilization: 88 } } });
    assert.deepEqual(await pB, { ok: false, reason: 'account-changed' });
    pending.shift().resolve({ ok: true, status: 200, data: { five_hour: { utilization: 7 } } });
    const latestA = await pNewA;
    assert.equal(latestA.ok, true);
    assert.equal(latestA.session.pct, 7);

    // Removing credentials returns no-token immediately (no stale leak)
    holdUsage = false;
    fs.rmSync(credsFile);
    assert.deepEqual(await h.bridge.getQuota('claude'), { ok: false, reason: 'no-token' });

    h.runtimes.dispose();
  });

  it('coalesces concurrent in-flight quota calls, expires stale fallback after 15 minutes, and lets env token override disk', async () => {
    let usageCalls = 0;
    let release;
    let onUsageStarted;
    const usageStarted = new Promise((resolve) => {
      onUsageStarted = resolve;
    });
    let fail = false;

    const h = createHarness({
      env: { CLAUDE_CODE_OAUTH_TOKEN: 'env-wins-token' },
      ports: {
        fetchJson: async (url, opts) => {
          if (url.endsWith('/profile')) return { ok: false, status: 404, data: null };
          usageCalls += 1;
          assert.equal(opts.headers.Authorization, 'Bearer env-wins-token');
          if (fail) return { ok: false, status: 503, data: null };
          return new Promise((resolve) => {
            release = () =>
              resolve({ ok: true, status: 200, data: { five_hour: { utilization: 55 } } });
            onUsageStarted();
          });
        },
      },
    });
    writeJson(path.join(h.homeDir, '.claude', '.credentials.json'), {
      claudeAiOauth: { accessToken: 'disk-loses-token' },
    });

    // Two concurrent calls coalesce into one fetch
    const p1 = h.bridge.getQuota('claude');
    const p2 = h.bridge.getQuota('claude');
    await usageStarted;
    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(usageCalls, 1);
    assert.deepEqual(r1, r2);
    assert.equal(r1.session.pct, 55);

    // Within 15m -> transient 503 returns stale: true
    fail = true;
    h.clock.advance(5 * 60_000);
    const stale = await h.bridge.getQuota('claude');
    assert.equal(stale.ok, true);
    assert.equal(stale.stale, true);

    // Past 15m from lastGood -> returns honest http:503 failure
    h.clock.advance(11 * 60_000);
    const expired = await h.bridge.getQuota('claude');
    assert.deepEqual(expired, { ok: false, reason: 'http:503' });

    h.runtimes.dispose();
  });
});

describe('AgentRuntimes — Codex Usage Quota', () => {
  it('reads newest rollout rate_limits, drops expired windows, handles credits, and flags stale rollouts', async () => {
    const nowMs = Date.parse('2026-12-14T12:00:00.000Z');
    const codexHome = path.join(makeTempDir('codex-home-'), 'custom-codex');
    const h = createHarness({
      startTime: nowMs,
      env: { CODEX_HOME: codexHome },
    });

    // Empty store returns no-data
    assert.deepEqual(await h.bridge.getQuota('codex'), { ok: false, reason: 'no-data' });

    const oldFile = path.join(codexHome, 'sessions', '2026', '12', '10', 'rollout-old.jsonl');
    const freshFile = path.join(codexHome, 'sessions', '2026', '12', '14', 'rollout-fresh.jsonl');
    const futureReset = Math.floor((nowMs + 3600_000) / 1000);
    const pastReset = Math.floor((nowMs - 3600_000) / 1000);

    writeText(
      oldFile,
      `${JSON.stringify({
        type: 'event_msg',
        payload: {
          rate_limits: {
            primary: { used_percent: 90, window_minutes: 300, resets_at: futureReset },
          },
        },
      })}\n`,
    );
    writeText(
      freshFile,
      [
        JSON.stringify({
          type: 'event_msg',
          payload: {
            rate_limits: {
              primary: { used_percent: 11, window_minutes: 300, resets_at: futureReset },
            },
          },
        }),
        JSON.stringify({
          type: 'event_msg',
          payload: {
            rate_limits: {
              primary: { used_percent: 28, window_minutes: 300, resets_at: futureReset },
              secondary: {
                used_percent: 61,
                window_minutes: 10080,
                resets_at: futureReset + 86400,
              },
              credits: { balance: '123.45', has_credits: true },
            },
          },
        }),
      ].join('\n') + '\n',
    );
    const oldTime = new Date(nowMs - 30 * 60_000);
    const freshTime = new Date(nowMs - 2 * 60_000);
    fs.utimesSync(oldFile, oldTime, oldTime);
    fs.utimesSync(freshFile, freshTime, freshTime);

    const q1 = await h.bridge.getQuota('codex');
    assert.equal(q1.ok, true);
    assert.equal(q1.stale, undefined);
    assert.equal(q1.session.pct, 28);
    assert.equal(q1.week.pct, 61);
    assert.deepEqual(q1.credits, { balance: 123.45 });

    // Stale when rollout mtime > 15 minutes old
    h.clock.advance(20 * 60_000);
    const qStale = await h.bridge.getQuota('codex');
    assert.equal(qStale.ok, true);
    assert.equal(qStale.stale, true);

    // Credits-only snapshot (expired windows dropped) and unlimited credits
    const creditsOnlyFile = path.join(
      codexHome,
      'sessions',
      '2026',
      '12',
      '14',
      'rollout-credits-only.jsonl',
    );
    writeText(
      creditsOnlyFile,
      `${JSON.stringify({
        rate_limits: {
          primary: { used_percent: 55, window_minutes: 300, resets_at: pastReset },
          credits: { unlimited: true, balance: null },
        },
      })}\n`,
    );
    const newestTime = new Date(h.clock.now());
    fs.utimesSync(creditsOnlyFile, newestTime, newestTime);
    const qCredits = await h.bridge.getQuota('codex');
    assert.equal(qCredits.ok, true);
    assert.equal(qCredits.session, undefined);
    assert.deepEqual(qCredits.credits, { unlimited: true });

    // Invalid balance with no valid windows yields no-data
    const badFile = path.join(codexHome, 'sessions', '2026', '12', '14', 'rollout-bad.jsonl');
    writeText(
      badFile,
      `${JSON.stringify({
        rate_limits: {
          primary: { used_percent: 55, window_minutes: 300, resets_at: pastReset },
          credits: { balance: '-5' },
        },
      })}\n`,
    );
    const newerTime = new Date(h.clock.now() + 1000);
    fs.utimesSync(badFile, newerTime, newerTime);
    assert.deepEqual(await h.bridge.getQuota('codex'), { ok: false, reason: 'no-data' });

    h.runtimes.dispose();
  });
});

describe('AgentRuntimes — Antigravity Usage Quota', () => {
  it('parses agy usage --json, converts remaining_fraction to used %, picks matching model group, and handles stale/auth', async () => {
    const agyHome = path.join(makeTempDir('agy-home-'), 'agy');
    let cliCalls = 0;
    let cliMode = 'ok';

    const payload = {
      status: 'SUCCESS',
      command: {
        data: {
          groups: [
            {
              name: 'Gemini Models',
              description: 'Models within this group: Gemini 4 Neon, Gemini 4 Flash',
              buckets: [
                {
                  id: 'gemini-weekly',
                  window: 'weekly',
                  remaining_fraction: 0.6024,
                  reset_time: '2026-12-20T06:50:58Z',
                },
                {
                  id: 'gemini-5h',
                  window: '5h',
                  remaining_fraction: 0.0395,
                  reset_time: '2026-12-14T15:00:21Z',
                },
              ],
            },
            {
              name: 'Claude and GPT models',
              description: 'Models within this group: Claude Opus 5.5, GPT 5.4',
              buckets: [
                {
                  id: '3p-weekly',
                  window: 'weekly',
                  remaining_fraction: 0.6213,
                  reset_time: '2026-12-21T00:00:00Z',
                },
                {
                  id: '3p-5h',
                  window: '5h',
                  remaining_fraction: 1,
                },
              ],
            },
          ],
        },
      },
    };

    const h = createHarness({
      env: { AGY_HOME: agyHome },
      ports: {
        execCli: async (bin, args) => {
          cliCalls += 1;
          assert.equal(bin, 'agy');
          assert.deepEqual(args, ['usage', '--json']);
          if (cliMode === 'network') {
            return { ok: false, stdout: '', stderr: 'connection refused' };
          }
          if (cliMode === 'auth') {
            return { ok: false, stdout: '', stderr: '401 Unauthorized: token expired' };
          }
          return { ok: true, stdout: JSON.stringify(payload), stderr: '' };
        },
      },
    });

    // No settings.json -> falls back to groups[0] (Gemini Models)
    const g1 = await h.bridge.getQuota('antigravity');
    assert.equal(g1.ok, true);
    assert.ok(Math.abs(g1.session.pct - 96.05) < 0.01);
    assert.equal(g1.session.resetsAt, Date.parse('2026-12-14T15:00:21Z'));
    assert.ok(Math.abs(g1.week.pct - 39.76) < 0.01);
    assert.equal(g1.week.resetsAt, Date.parse('2026-12-20T06:50:58Z'));

    // Cached for 60s
    await h.bridge.getQuota('antigravity');
    assert.equal(cliCalls, 1);

    // Changing default model to Claude Opus 5.5 invalidates fingerprint & selects 3p group
    writeJson(path.join(agyHome, 'settings.json'), { model: 'Claude Opus 5.5 (Thinking)' });
    const gClaude = await h.bridge.getQuota('antigravity');
    assert.equal(cliCalls, 2);
    assert.equal(gClaude.ok, true);
    assert.equal(gClaude.session.pct, 0);
    assert.equal(gClaude.session.resetsAt, null);
    assert.ok(Math.abs(gClaude.week.pct - 37.87) < 0.01);
    assert.equal(gClaude.week.resetsAt, Date.parse('2026-12-21T00:00:00Z'));

    // Transient error after TTL -> stale: true
    cliMode = 'network';
    h.clock.advance(61 * 1000);
    const stale = await h.bridge.getQuota('antigravity');
    assert.equal(stale.ok, true);
    assert.equal(stale.stale, true);
    assert.equal(stale.session.pct, 0);

    // Auth error -> never stale
    cliMode = 'auth';
    h.clock.advance(61 * 1000);
    assert.deepEqual(await h.bridge.getQuota('antigravity'), { ok: false, reason: 'auth' });

    h.runtimes.dispose();
  });
});

describe('AgentRuntimes — Kimi Code Usage Quota', () => {
  it('rotates expired OAuth tokens atomically, maps 5h/weekly + booster wallet edge cases, and invalidates on account switch', async () => {
    const nowMs = Date.parse('2026-12-14T12:00:00.000Z');
    const nowS = Math.floor(nowMs / 1000);
    const kimiHome = path.join(makeTempDir('kimi-home-'), 'kimi');
    const credsFile = path.join(kimiHome, 'credentials', 'kimi-code.json');
    let usageCalls = 0;
    let refreshCalls = 0;
    let walletMode = 'subcent';

    const h = createHarness({
      startTime: nowMs,
      env: {
        KIMI_CODE_HOME: kimiHome,
        KIMI_CODE_BASE_URL: 'https://kimi.test/coding/v1',
        KIMI_CODE_OAUTH_HOST: 'https://auth.kimi.test',
      },
      ports: {
        fetchJson: async (url, opts) => {
          if (url === 'https://auth.kimi.test/api/oauth/token') {
            refreshCalls += 1;
            assert.equal(opts.method, 'POST');
            assert.match(opts.body, /grant_type=refresh_token/);
            assert.match(opts.body, /refresh_token=refresh-old/);
            return {
              ok: true,
              status: 200,
              data: {
                access_token: 'access-rotated',
                refresh_token: 'refresh-rotated',
                expires_in: 900,
                scope: 'kimi-code',
                token_type: 'Bearer',
              },
            };
          }
          if (url === 'https://kimi.test/coding/v1/usages') {
            usageCalls += 1;
            const auth = opts.headers.Authorization;
            if (auth === 'Bearer acct-two-token') {
              return {
                ok: true,
                status: 200,
                data: {
                  usage: { limit: 100, remaining: 40, resetTime: '2026-12-21T00:00:00Z' },
                  boosterWallet: {
                    balance: { type: 'BOOSTER', amountLeft: '0' },
                    monthlyChargeLimit: { currency: 'CNY' },
                  },
                },
              };
            }
            assert.equal(auth, 'Bearer access-rotated');
            const boosterWallet =
              walletMode === 'subcent'
                ? { balance: { type: 'BOOSTER', amountLeft: '1' } }
                : walletMode === 'subscription'
                  ? { balance: { type: 'SUBSCRIPTION', amountLeft: '999999999' } }
                  : {
                      balance: { type: 'BOOSTER', amountLeft: '1234000000' },
                      monthlyUsed: { currency: 'USD' },
                    };
            return {
              ok: true,
              status: 200,
              data: {
                usage: { limit: 1000, used: 250, resetTime: '2026-12-20T00:00:00Z' },
                limits: [
                  {
                    window: { duration: 5, timeUnit: 'TIME_UNIT_HOUR' },
                    detail: { limit: 200, used: 100, reset_at: '2026-12-14T17:00:00Z' },
                  },
                ],
                boosterWallet,
              },
            };
          }
          throw new Error(`Unexpected URL: ${url}`);
        },
      },
    });

    // Missing creds -> no-token
    assert.deepEqual(await h.bridge.getQuota('kimi'), { ok: false, reason: 'no-token' });

    // Expired access_token triggers atomic refresh + writeback
    writeJson(credsFile, {
      access_token: 'access-expired',
      refresh_token: 'refresh-old',
      expires_at: nowS + 30, // inside 60s skew -> must refresh
    });

    const q1 = await h.bridge.getQuota('kimi');
    assert.equal(refreshCalls, 1);
    assert.equal(usageCalls, 1);
    assert.equal(q1.ok, true);
    assert.equal(q1.session.pct, 50);
    assert.equal(q1.week.pct, 25);
    assert.deepEqual(q1.credits, { balance: 0.01, currency: 'USD' });

    const persisted = JSON.parse(fs.readFileSync(credsFile, 'utf8'));
    assert.equal(persisted.access_token, 'access-rotated');
    assert.equal(persisted.refresh_token, 'refresh-rotated');
    assert.equal(persisted.expires_at, nowS + 900);

    // Next call inside 60s hits cache despite our own token rotation
    await h.bridge.getQuota('kimi');
    assert.equal(usageCalls, 1);
    assert.equal(refreshCalls, 1);

    // After TTL: non-BOOSTER wallet ignored
    walletMode = 'subscription';
    h.clock.advance(61 * 1000);
    const qSub = await h.bridge.getQuota('kimi');
    assert.equal(qSub.ok, true);
    assert.equal(qSub.credits, undefined);

    // External account switch immediately bypasses TTL and reads new account
    writeJson(credsFile, {
      access_token: 'acct-two-token',
      expires_at: nowS + 3600,
    });
    const qAcct2 = await h.bridge.getQuota('kimi');
    assert.equal(qAcct2.ok, true);
    assert.equal(qAcct2.week.pct, 60);
    assert.deepEqual(qAcct2.credits, { balance: 0, currency: 'CNY' });

    h.runtimes.dispose();
  });
});

function makeFakeJwt(expSec, sub = 'user-1') {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ sub, exp: expSec })).toString('base64url');
  return `${header}.${payload}.sig`;
}

function encryptKeyringPayload(keyBuf, obj) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyBuf, iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
}

describe('AgentRuntimes — Droid Usage Quota', () => {
  it('decrypts AES-256-GCM keyring via readKeyring port, caches JWT until expiry skew, maps limits + extraUsageBalanceCents, and reports keyring-locked', async () => {
    const nowMs = Date.parse('2026-12-14T12:00:00.000Z');
    const nowS = Math.floor(nowMs / 1000);
    const keyBuf = crypto.randomBytes(32);
    const keyB64 = keyBuf.toString('base64');
    let keyringCalls = 0;
    let keyringLocked = false;
    let fetchCalls = 0;

    const h = createHarness({
      startTime: nowMs,
      env: { FACTORY_API_BASE_URL: 'https://factory.test' },
      ports: {
        readKeyring: async (query) => {
          keyringCalls += 1;
          assert.equal(query.service, 'Factory CLI');
          assert.equal(query.account, 'auth-encryption-key');
          if (keyringLocked) return { ok: false, reason: 'keyring-locked', secret: null };
          return { ok: true, secret: keyB64 };
        },
        fetchJson: async (url, opts) => {
          fetchCalls += 1;
          assert.equal(url, 'https://factory.test/api/billing/limits');
          const auth = opts.headers.Authorization;
          if (auth.includes(jwtB)) {
            return {
              ok: true,
              status: 200,
              data: {
                extraUsageBalanceCents: 0,
                limits: {
                  standard: {
                    fiveHour: { usedPercent: 10, windowEnd: nowMs - 5000 }, // expired -> dropped
                    weekly: { usedPercent: 44, secondsRemaining: 7200 },
                  },
                },
              },
            };
          }
          assert.equal(auth, `Bearer ${jwtA}`);
          return {
            ok: true,
            status: 200,
            data: {
              extraUsageBalanceCents: 1234,
              limits: {
                standard: {
                  fiveHour: { usedPercent: 35, secondsRemaining: 3600 },
                  weekly: { usedPercent: 62, windowEnd: '2026-12-20T00:00:00Z' },
                },
              },
            },
          };
        },
      },
    });

    const keyringFile = path.join(h.homeDir, '.factory', 'auth.v2.keyring');
    const jwtA = makeFakeJwt(nowS + 300, 'acct-A');
    const jwtB = makeFakeJwt(nowS + 3600, 'acct-B');

    // Missing keyring file -> keyring-locked
    assert.deepEqual(await h.bridge.getQuota('droid'), { ok: false, reason: 'keyring-locked' });

    // Valid encrypted keyring -> decrypts & fetches limits + extra usage cents
    const encryptedA = encryptKeyringPayload(keyBuf, { access_token: jwtA });
    writeText(keyringFile, encryptedA);

    const q1 = await h.bridge.getQuota('droid');
    assert.equal(q1.ok, true);
    assert.equal(q1.session.pct, 35);
    assert.equal(q1.session.resetsAt, nowMs + 3600 * 1000);
    assert.equal(q1.week.pct, 62);
    assert.equal(q1.week.resetsAt, Date.parse('2026-12-20T00:00:00Z'));
    assert.deepEqual(q1.credits, { balance: 12.34, currency: 'USD' });
    assert.equal(keyringCalls, 1);
    assert.equal(fetchCalls, 1);
    assert.equal(fs.readFileSync(keyringFile, 'utf8'), encryptedA);

    // After 61s TTL (JWT still valid: exp - 60s = +240s) -> refetches API without re-reading keyring
    h.clock.advance(61 * 1000);
    const q2 = await h.bridge.getQuota('droid');
    assert.equal(q2.ok, true);
    assert.equal(fetchCalls, 2);
    assert.equal(keyringCalls, 1);

    // Advance into JWT 60s expiry skew (+250s total) -> re-reads keyring
    h.clock.advance(190 * 1000);
    await h.bridge.getQuota('droid');
    assert.equal(keyringCalls, 2);
    assert.equal(fetchCalls, 3);

    // Replacing keyring file with account B invalidates cache & drops expired fiveHour window
    writeText(keyringFile, encryptKeyringPayload(keyBuf, { access_token: jwtB }));
    const qB = await h.bridge.getQuota('droid');
    assert.equal(qB.ok, true);
    assert.equal(qB.session, undefined);
    assert.equal(qB.week.pct, 44);
    assert.deepEqual(qB.credits, { balance: 0, currency: 'USD' });

    // Locked keyring on a brand-new keyring file returns keyring-locked
    keyringLocked = true;
    writeText(
      keyringFile,
      encryptKeyringPayload(keyBuf, { access_token: makeFakeJwt(nowS + 5000, 'acct-C') }),
    );
    assert.deepEqual(await h.bridge.getQuota('droid'), { ok: false, reason: 'keyring-locked' });

    h.runtimes.dispose();
  });
});

function createSqliteDb(dbFile, sql) {
  fs.mkdirSync(path.dirname(dbFile), { recursive: true });
  execFileSync('sqlite3', [dbFile, sql], { stdio: 'pipe' });
}

describe('AgentRuntimes — Multi-runtime local usage statistics worker & caching', () => {
  it('aggregates tokens, messages, sessions, peaks, and per-runtime breakdowns off-main-thread with zero USD pricing', async () => {
    const todayTs = Date.parse('2026-12-14T12:00:00.000Z');
    const threeDaysAgoTs = Date.parse('2026-12-11T12:00:00.000Z');
    const twelveDaysAgoTs = Date.parse('2026-12-02T12:00:00.000Z');

    const h = createHarness({ startTime: todayTs });

    // 1. Claude JSONL (today: 1000 tokens / 1 msg; 12d ago: 9000 tokens / 1 msg)
    writeText(
      path.join(h.homeDir, '.claude', 'projects', 'demo', 'sess-1.jsonl'),
      [
        JSON.stringify({
          timestamp: new Date(todayTs).toISOString(),
          message: {
            model: 'claude-opus-4',
            usage: {
              input_tokens: 400,
              output_tokens: 300,
              cache_creation_input_tokens: 200,
              cache_read_input_tokens: 100,
            },
          },
        }),
        JSON.stringify({
          timestamp: new Date(twelveDaysAgoTs).toISOString(),
          message: {
            model: 'claude-sonnet-4',
            usage: { input_tokens: 5000, output_tokens: 4000 },
          },
        }),
      ].join('\n') + '\n',
    );

    // 2. Codex: rollout JSONL (2000 cumulative tokens, 2 assistant msgs, thread t1)
    //    + state_5.sqlite containing t1 (must not double-count!) and t2 (4500 tokens, 3d ago)
    const codexRollout = path.join(
      h.homeDir,
      '.codex',
      'sessions',
      '2026',
      '12',
      '14',
      'rollout-2026-12-14-t1.jsonl',
    );
    writeText(
      codexRollout,
      [
        JSON.stringify({
          timestamp: new Date(todayTs).toISOString(),
          type: 'session_meta',
          payload: { id: 'codex-t1' },
        }),
        JSON.stringify({
          timestamp: new Date(todayTs).toISOString(),
          type: 'response_item',
          payload: { type: 'message', role: 'assistant', content: [] },
        }),
        JSON.stringify({
          timestamp: new Date(todayTs).toISOString(),
          type: 'event_msg',
          payload: { type: 'token_count', info: { total_token_usage: { total_tokens: 800 } } },
        }),
        JSON.stringify({
          timestamp: new Date(todayTs).toISOString(),
          type: 'response_item',
          payload: { type: 'message', role: 'assistant', content: [] },
        }),
        JSON.stringify({
          timestamp: new Date(todayTs).toISOString(),
          type: 'event_msg',
          payload: { type: 'token_count', info: { total_token_usage: { total_tokens: 2000 } } },
        }),
      ].join('\n') + '\n',
    );
    createSqliteDb(
      path.join(h.homeDir, '.codex', 'state_5.sqlite'),
      `
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        rollout_path TEXT,
        updated_at_ms INTEGER,
        tokens_used INTEGER
      );
      INSERT INTO threads VALUES ('codex-t1', '${codexRollout.replace(/'/g, "''")}', ${todayTs}, 2000);
      INSERT INTO threads VALUES ('codex-t2', '', ${threeDaysAgoTs}, 4500);
      `,
    );

    // 3. Antigravity transcript.jsonl (today: 1500 tokens, 1 planner response)
    writeText(
      path.join(
        h.homeDir,
        '.gemini',
        'antigravity-cli',
        'brain',
        'conv-1',
        '.system_generated',
        'logs',
        'transcript.jsonl',
      ),
      [
        JSON.stringify({
          type: 'USER_INPUT',
          content: 'hello',
          created_at: new Date(todayTs).toISOString(),
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          content: 'done',
          input_tokens: 900,
          cache_read_tokens: 400,
          output_tokens: 200,
          created_at: new Date(todayTs).toISOString(),
        }),
      ].join('\n') + '\n',
    );

    // 4. opencode SQLite (today: 3000 tokens, 2 messages, 1 session)
    createSqliteDb(
      path.join(h.homeDir, '.local', 'share', 'opencode', 'opencode.db'),
      `
      CREATE TABLE session (
        id TEXT PRIMARY KEY,
        time_created INTEGER,
        time_updated INTEGER,
        tokens_input INTEGER,
        tokens_output INTEGER,
        tokens_reasoning INTEGER,
        tokens_cache_read INTEGER,
        tokens_cache_write INTEGER
      );
      CREATE TABLE message (
        id TEXT PRIMARY KEY,
        session_id TEXT,
        time_created INTEGER
      );
      INSERT INTO session VALUES ('oc-1', ${todayTs}, ${todayTs}, 1000, 500, 300, 1000, 200);
      INSERT INTO message VALUES ('m1', 'oc-1', ${todayTs});
      INSERT INTO message VALUES ('m2', 'oc-1', ${todayTs});
      `,
    );

    // 5. Kimi (today: 2 user prompts, 1 session)
    const kimiSessDir = path.join(h.homeDir, '.kimi-code', 'sessions', 'proj', 'k1');
    writeJson(path.join(kimiSessDir, 'state.json'), {
      createdAt: new Date(todayTs).toISOString(),
      updatedAt: new Date(todayTs).toISOString(),
    });
    writeText(
      path.join(kimiSessDir, 'agents', 'main', 'wire.jsonl'),
      [
        JSON.stringify({
          type: 'turn.prompt',
          timestamp: new Date(todayTs).toISOString(),
          input: [],
        }),
        JSON.stringify({
          type: 'turn.prompt',
          timestamp: new Date(todayTs).toISOString(),
          input: [],
        }),
      ].join('\n') + '\n',
    );
    writeText(
      path.join(h.homeDir, '.kimi-code', 'session_index.jsonl'),
      `${JSON.stringify({ sessionId: 'k1', sessionDir: kimiSessDir, workDir: '/p' })}\n`,
    );

    // 6. Grok (today: 1 top-level session with 2 assistant chunks -> 1 turn + 1 user chunk -> 2 msgs; subagent skipped)
    const grokMain = path.join(h.homeDir, '.grok', 'sessions', 'proj', 'g1');
    writeJson(path.join(grokMain, 'summary.json'), {
      session_kind: 'interactive',
      updated_at: new Date(todayTs).toISOString(),
      info: { id: 'g1', cwd: '/p' },
    });
    writeText(
      path.join(grokMain, 'updates.jsonl'),
      [
        JSON.stringify({
          params: { update: { sessionUpdate: 'user_message_chunk', content: { text: 'hi' } } },
        }),
        JSON.stringify({
          params: { update: { sessionUpdate: 'agent_message_chunk', content: { text: 'part1' } } },
        }),
        JSON.stringify({
          params: { update: { sessionUpdate: 'agent_message_chunk', content: { text: 'part2' } } },
        }),
      ].join('\n') + '\n',
    );
    const grokSub = path.join(h.homeDir, '.grok', 'sessions', 'proj', 'g-sub');
    writeJson(path.join(grokSub, 'summary.json'), {
      session_kind: 'subagent',
      updated_at: new Date(todayTs).toISOString(),
      info: { id: 'g-sub', cwd: '/p' },
    });

    // 7. Droid (today: 1 top-level session with 1 assistant message; subagent skipped)
    writeText(
      path.join(h.homeDir, '.factory', 'sessions', '-p', 'd1.jsonl'),
      [
        JSON.stringify({ type: 'session_start', timestamp: new Date(todayTs).toISOString() }),
        JSON.stringify({
          type: 'message',
          timestamp: new Date(todayTs).toISOString(),
          message: { role: 'assistant', content: 'ok' },
        }),
      ].join('\n') + '\n',
    );
    writeText(
      path.join(h.homeDir, '.factory', 'sessions', '-p', 'd-sub.jsonl'),
      [
        JSON.stringify({ type: 'session_start', callingSessionId: 'd1' }),
        JSON.stringify({
          type: 'message',
          timestamp: new Date(todayTs).toISOString(),
          message: { role: 'assistant', content: 'skip me' },
        }),
      ].join('\n') + '\n',
    );

    const stats = await h.bridge.getStats();

    // Exact multi-runtime totals:
    // Today tokens: claude(1000) + codex(2000) + antigravity(1500) + opencode(3000) = 7500
    // 3d ago tokens: codex t2(4500) -> week tokens = 7500 + 4500 = 12000
    // 12d ago tokens: claude(9000) -> total tokens = 21000
    assert.equal(stats.today.tokens, 7500);
    assert.equal(stats.week.tokens, 12000);
    assert.equal(stats.total.tokens, 21000);
    assert.equal(stats.total.days, 3);
    assert.equal(stats.peakDay, 9000);
    assert.equal(stats.peakWeek, 12000);

    // Zero hardcoded USD pricing anywhere
    assert.equal('cost' in stats.today, false);
    assert.equal('cost' in stats.week, false);
    assert.equal('cost' in stats.total, false);

    // Per-runtime breakdown
    assert.equal(stats.byRuntime.claude.tokens, 10000);
    assert.equal(stats.byRuntime.claude.msgs, 2);
    assert.equal(stats.byRuntime.codex.tokens, 6500);
    assert.equal(stats.byRuntime.codex.sessions, 2);
    assert.equal(stats.byRuntime.antigravity.tokens, 1500);
    assert.equal(stats.byRuntime.antigravity.msgs, 1);
    assert.equal(stats.byRuntime.opencode.tokens, 3000);
    assert.equal(stats.byRuntime.opencode.msgs, 2);
    assert.equal(stats.byRuntime.kimi.msgs, 2);
    assert.equal(stats.byRuntime.kimi.sessions, 1);
    assert.equal(stats.byRuntime.grok.msgs, 1);
    assert.equal(stats.byRuntime.grok.sessions, 1);
    assert.equal(stats.byRuntime.droid.msgs, 1);
    assert.equal(stats.byRuntime.droid.sessions, 1);
    assert.equal(stats.byRuntime.aider, undefined);
    assert.equal(stats.byRuntime.cursor, undefined);

    // Atomic cache file persisted in userDataDir and reused on steady state, invalidated on edit/delete
    const cacheFile = path.join(h.userDataDir, 'usage-stats-cache.json');
    assert.equal(fs.existsSync(cacheFile), true);
    const cacheJson = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    assert.equal(cacheJson.version, 2);
    assert.ok(Object.keys(cacheJson.files).length > 0);

    // Steady-state second run matches exactly
    const stats2 = await h.bridge.getStats();
    assert.deepEqual(stats2, stats);

    // Appending to Claude transcript invalidates only that file and updates totals
    fs.appendFileSync(
      path.join(h.homeDir, '.claude', 'projects', 'demo', 'sess-1.jsonl'),
      `${JSON.stringify({
        timestamp: new Date(todayTs).toISOString(),
        message: { usage: { input_tokens: 500, output_tokens: 0 } },
      })}\n`,
    );
    const stats3 = await h.bridge.getStats();
    assert.equal(stats3.today.tokens, 8000);
    assert.equal(stats3.byRuntime.claude.tokens, 10500);
    assert.equal(stats3.byRuntime.claude.msgs, 3);

    // Deleting Antigravity transcript removes it from totals and byRuntime
    fs.rmSync(path.join(h.homeDir, '.gemini', 'antigravity-cli', 'brain'), {
      recursive: true,
      force: true,
    });
    const stats4 = await h.bridge.getStats();
    assert.equal(stats4.today.tokens, 6500);
    assert.equal(stats4.byRuntime.antigravity, undefined);

    h.runtimes.dispose();
  });

  it('handles older opencode databases lacking token columns without failing', async () => {
    const todayTs = Date.parse('2026-12-14T12:00:00.000Z');
    const h = createHarness({ startTime: todayTs });

    createSqliteDb(
      path.join(h.homeDir, '.local', 'share', 'opencode', 'opencode.db'),
      `
      CREATE TABLE session (
        id TEXT PRIMARY KEY,
        time_created INTEGER,
        time_updated INTEGER
      );
      INSERT INTO session VALUES ('legacy-1', ${todayTs}, ${todayTs});
      `,
    );

    const stats = await h.bridge.getStats();
    assert.equal(stats.total.tokens, 0);
    assert.equal(stats.byRuntime.opencode.sessions, 1);
    assert.equal(stats.byRuntime.opencode.msgs, 1);
    h.runtimes.dispose();
  });

  it('reads opencode local usage from session_v2 and session_message when present, ignoring non-chat messages and stale v1 tables', async () => {
    const todayTs = Date.parse('2026-12-14T12:00:00.000Z');
    const h = createHarness({ startTime: todayTs });

    createSqliteDb(
      path.join(h.homeDir, '.local', 'share', 'opencode', 'opencode.db'),
      `
      CREATE TABLE session (
        id TEXT PRIMARY KEY,
        time_created INTEGER,
        time_updated INTEGER,
        tokens_input INTEGER,
        tokens_output INTEGER
      );
      CREATE TABLE message (
        id TEXT PRIMARY KEY,
        session_id TEXT,
        time_created INTEGER
      );
      INSERT INTO session VALUES ('stale-1', ${todayTs}, ${todayTs}, 999999, 0);
      INSERT INTO message VALUES ('stale-m1', 'stale-1', ${todayTs});

      CREATE TABLE session_v2 (
        id TEXT PRIMARY KEY,
        time_created INTEGER,
        time_updated INTEGER,
        tokens_input INTEGER,
        tokens_output INTEGER,
        tokens_reasoning INTEGER,
        tokens_cache_read INTEGER,
        tokens_cache_write INTEGER
      );
      CREATE TABLE session_message (
        id TEXT PRIMARY KEY,
        session_id TEXT,
        type TEXT,
        time_created INTEGER
      );
      INSERT INTO session_v2 VALUES ('v2-1', ${todayTs}, ${todayTs}, 400, 100, 0, 0, 0);
      INSERT INTO session_message VALUES
        ('m-usr', 'v2-1', 'user', ${todayTs}),
        ('m-ast', 'v2-1', 'assistant', ${todayTs}),
        ('m-idle', 'v2-1', 'idle', ${todayTs}),
        ('m-mod', 'v2-1', 'model-switched', ${todayTs});
      `,
    );

    const stats = await h.bridge.getStats();
    assert.equal(stats.byRuntime.opencode.tokens, 500);
    assert.equal(stats.byRuntime.opencode.sessions, 1);
    assert.equal(stats.byRuntime.opencode.msgs, 2);
    h.runtimes.dispose();
  });
});

describe('AgentRuntimes — Usage Quota credit balance edge cases across runtimes', () => {
  it('validates Codex credit balances including zero, malformed strings, and null resets', async () => {
    const nowMs = Date.parse('2026-12-14T12:00:00.000Z');
    const codexHome = path.join(makeTempDir('codex-credits-'), 'codex');
    const h = createHarness({ startTime: nowMs, env: { CODEX_HOME: codexHome } });
    const dayDir = path.join(codexHome, 'sessions', '2026', '12', '14');
    let seq = 0;

    const readSnapshot = async (lines) => {
      seq += 1;
      const file = path.join(dayDir, `rollout-edge-${String(seq).padStart(2, '0')}.jsonl`);
      writeText(file, `${lines.join('\n')}\n`);
      const mtime = new Date(h.clock.now() + seq * 1000);
      fs.utimesSync(file, mtime, mtime);
      h.clock.advance(61 * 1000);
      return h.bridge.getQuota('codex');
    };

    const zero = await readSnapshot([
      JSON.stringify({ rate_limits: { credits: { balance: '0', has_credits: false } } }),
    ]);
    assert.equal(zero.ok, true);
    assert.deepEqual(zero.credits, { balance: 0 });

    const fractional = await readSnapshot([
      JSON.stringify({ rate_limits: { credits: { balance: '1234.5678', has_credits: true } } }),
    ]);
    assert.equal(fractional.ok, true);
    assert.deepEqual(fractional.credits, { balance: 1234.5678 });

    for (const balance of [null, '', ' ', false, {}, 'oops', 'Infinity', '-1', '0x10']) {
      const res = await readSnapshot([JSON.stringify({ rate_limits: { credits: { balance } } })]);
      assert.deepEqual(
        res,
        { ok: false, reason: 'no-data' },
        `expected rejection for ${String(balance)}`,
      );
    }

    const detached = await readSnapshot([
      JSON.stringify({ rate_limits: null }),
      JSON.stringify({ credits: { balance: '12' } }),
    ]);
    assert.deepEqual(detached, { ok: false, reason: 'no-data' });

    const cleared = await readSnapshot([
      JSON.stringify({ rate_limits: { credits: { balance: '42' } } }),
      JSON.stringify({ rate_limits: { credits: null } }),
    ]);
    assert.deepEqual(cleared, { ok: false, reason: 'no-data' });

    h.runtimes.dispose();
  });

  it('rejects malformed Factory extraUsageBalanceCents, Kimi booster wallet fields, and Claude prepaid wallet payloads', async () => {
    const nowMs = Date.parse('2026-12-14T12:00:00.000Z');
    const nowS = Math.floor(nowMs / 1000);
    const keyBuf = crypto.randomBytes(32);
    const keyB64 = keyBuf.toString('base64');
    const orgUuid = '01234567-89ab-cdef-0123-456789abcdef';

    let droidPayload = {};
    let kimiPayload = {};
    let claudeUsagePayload = {};
    let claudeWalletPayload = { amount: 0, currency: 'USD' };

    const h = createHarness({
      startTime: nowMs,
      env: {
        CLAUDE_CODE_OAUTH_TOKEN: 'claude-edge-token',
        KIMI_CODE_OAUTH_TOKEN: 'kimi-edge-token',
        KIMI_CODE_BASE_URL: 'https://kimi.edge.test/v1',
        FACTORY_API_BASE_URL: 'https://factory.edge.test',
      },
      ports: {
        readKeyring: async () => ({ ok: true, secret: keyB64 }),
        fetchJson: async (url) => {
          if (url === 'https://factory.edge.test/api/billing/limits') {
            return { ok: true, status: 200, data: droidPayload };
          }
          if (url === 'https://kimi.edge.test/v1/usages') {
            return { ok: true, status: 200, data: kimiPayload };
          }
          if (url.endsWith('/usage')) {
            return { ok: true, status: 200, data: claudeUsagePayload };
          }
          if (url.endsWith('/profile')) {
            return { ok: true, status: 200, data: { organization: { uuid: orgUuid } } };
          }
          if (url.endsWith(`/organizations/${orgUuid}/prepaid/credits`)) {
            return { ok: true, status: 200, data: claudeWalletPayload };
          }
          throw new Error(`Unexpected URL: ${url}`);
        },
      },
    });

    writeText(
      path.join(h.homeDir, '.factory', 'auth.v2.keyring'),
      encryptKeyringPayload(keyBuf, { access_token: makeFakeJwt(nowS + 36000, 'edge') }),
    );

    // Droid: invalid extraUsageBalanceCents with no valid limits returns shape error
    for (const extraUsageBalanceCents of [null, '', '1234', false, -1]) {
      droidPayload = { extraUsageBalanceCents };
      h.clock.advance(61 * 1000);
      assert.deepEqual(await h.bridge.getQuota('droid'), { ok: false, reason: 'shape' });
    }

    // Kimi: invalid amountLeft or currency yields shape error when no limits exist
    for (const amountLeft of [null, '', ' ', false, -1, 'oops']) {
      kimiPayload = { boosterWallet: { balance: { type: 'BOOSTER', amountLeft } } };
      h.clock.advance(61 * 1000);
      assert.deepEqual(await h.bridge.getQuota('kimi'), { ok: false, reason: 'shape' });
    }
    kimiPayload = {
      boosterWallet: {
        balance: { type: 'BOOSTER', amountLeft: '1234000000' },
        monthlyUsed: { currency: 'invalid' },
      },
    };
    h.clock.advance(61 * 1000);
    assert.deepEqual(await h.bridge.getQuota('kimi'), { ok: false, reason: 'shape' });

    // Claude: wallet-only zero balance succeeds
    claudeUsagePayload = {};
    claudeWalletPayload = { amount: 0, currency: 'USD' };
    const zeroWallet = await h.bridge.getQuota('claude');
    assert.equal(zeroWallet.ok, true);
    assert.deepEqual(zeroWallet.credits, { balance: 0, currency: 'USD' });

    // Claude: invalid wallet amount or currency yields shape error once stale window expires
    h.clock.advance(16 * 60_000);
    for (const amount of [null, '', '1234', false, -1]) {
      claudeWalletPayload = { amount, currency: 'EUR' };
      h.clock.advance(61 * 1000);
      const res = await h.bridge.getQuota('claude');
      assert.equal(res.ok, false);
      assert.equal(res.reason, 'shape');
    }
    for (const currency of [null, '', 'eur', 'invalid']) {
      claudeWalletPayload = { amount: 1234, currency };
      h.clock.advance(61 * 1000);
      const res = await h.bridge.getQuota('claude');
      assert.equal(res.ok, false);
      assert.equal(res.reason, 'shape');
    }

    h.runtimes.dispose();
  });
});
