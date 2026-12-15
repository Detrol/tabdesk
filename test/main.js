// Tests for the sync crypto, group key (safeStorage), tab ordering, settings
// write-failure handling, projects-root logicalization, and tmux activity parsing.
//
// Run with `npm test`. They need Electron rather than plain node because
// keys.js stores through safeStorage, which only exists in an Electron main
// process — and testing that against a mock would be testing the mock.
//
// Not shipped: build.files is an allowlist and test/ is not in it.

const { app } = require('electron');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const fsx = require('fs');

const ROOT = path.join(__dirname, '..');

// The suite never creates a renderer, so avoid starting Chromium's GPU process.
app.disableHardwareAcceleration();
// Non-desktop shells (SSH, CI, subagents) often lack XDG_CURRENT_DESKTOP even
// when a DBus secret-service keyring is running; tell Chromium to use it so
// Electron's safeStorage backend matches a normal desktop launch.
if (
  process.platform === 'linux' &&
  !process.env.XDG_CURRENT_DESKTOP &&
  process.env.DBUS_SESSION_BUS_ADDRESS
) {
  app.commandLine.appendSwitch('password-store', 'gnome-libsecret');
}

// A scratch profile, set before ready and therefore before settings.js can
// resolve a path. These tests create, replace and corrupt the group key, and
// none of that may touch a real installation — running them must never be a
// way to lose the key to your own data. Electron happens to fall back to a
// different directory for a bare script, but that is a coincidence of how it
// is launched, not a guarantee worth relying on.
const PROFILE = fsx.mkdtempSync(path.join(os.tmpdir(), 'tabdesk-test-'));
app.setPath('userData', PROFILE);
// Cleaned up explicitly rather than on 'quit': app.exit() leaves immediately
// and never emits it, so a quit handler here would silently leave a profile
// holding a group key behind in /tmp on every run.
const cleanup = () => {
  try {
    fsx.rmSync(PROFILE, { recursive: true, force: true });
  } catch (_) {
    /* gone */
  }
};

let pass = 0;
let fail = 0;
const ok = (n, c, x) => {
  if (c) {
    pass++;
    console.log('  ok   ' + n);
  } else {
    fail++;
    console.log('  FAIL ' + n + (x ? ' -> ' + x : ''));
  }
};
const throws = (n, fn, code) => {
  try {
    fn();
    fail++;
    console.log('  FAIL ' + n + ' -> did not throw');
  } catch (e) {
    if (!code || e.code === code) {
      pass++;
      console.log('  ok   ' + n + ' (' + e.code + ')');
    } else {
      fail++;
      console.log('  FAIL ' + n + ' -> ' + e.code + ', expected ' + code);
    }
  }
};

app.on('ready', async () => {
  try {
    await runTests();
  } catch (err) {
    fail++;
    console.error(err);
  } finally {
    console.log(`\n${pass} passed, ${fail} failed`);
    cleanup();
    app.exit(fail ? 1 : 0);
  }
});

async function runTests() {
  const TabOrder = require(path.join(ROOT, 'renderer/tab-order'));
  console.log('== flikordning ==');
  ok(
    'flyttar fore malet',
    JSON.stringify(TabOrder.move(['a', 'b', 'c'], 'c', 'a', false)) ===
      JSON.stringify(['c', 'a', 'b']),
  );
  ok(
    'flyttar efter malet',
    JSON.stringify(TabOrder.move(['a', 'b', 'c'], 'a', 'b', true)) ===
      JSON.stringify(['b', 'a', 'c']),
  );
  ok('samma plats ar no-op', TabOrder.move(['a', 'b', 'c'], 'a', 'b', false) === null);
  ok('okand flik avvisas', TabOrder.move(['a', 'b'], 'x', 'a', false) === null);
  ok('vanster halva placerar fore', TabOrder.afterMidpoint(109, 100, 20) === false);
  ok('hoger halva placerar efter', TabOrder.afterMidpoint(111, 100, 20) === true);
  ok('ogiltig bredd avvisas', TabOrder.afterMidpoint(100, 100, 0) === null);

  const makeDragPreview = TabOrder.createDragPreview;
  ok('dragpreview har en testbar livscykel', typeof makeDragPreview === 'function');
  if (typeof makeDragPreview === 'function') {
    const cancelled = makeDragPreview(['a', 'b', 'c'], 'c');
    ok('dragpreview omordnar fore drop', cancelled.preview('a', false).join(',') === 'c,a,b');
    ok('avbrutet drag aterstaller ursprungsordningen', cancelled.finish().join(',') === 'a,b,c');

    const dropped = makeDragPreview(['a', 'b', 'c'], 'c');
    dropped.preview('a', false);
    dropped.commit();
    ok('drop behaller den forhandsvisade ordningen', dropped.finish().join(',') === 'c,a,b');
  }

  const records = [
    { session: 'a1', cwd: '/a', name: 'A1', agentSession: 'conv-a1', projectPath: '/project-a' },
    { session: 'b1', cwd: '/b', name: 'B1' },
    { session: 'a2', cwd: '/a', name: 'A2' },
  ];
  const reordered = TabOrder.reorderRecords(records, ['a2', 'a1']);
  ok(
    'ordnar bara projektets poster',
    reordered.map((r) => r.session).join(',') === 'a2,b1,a1',
    reordered.map((r) => r.session).join(','),
  );
  ok('dubbletter avvisas', TabOrder.reorderRecords(records, ['a1', 'a1']) === null);
  ok('okand session avvisas', TabOrder.reorderRecords(records, ['a1', 'x']) === null);
  ok(
    'sessionslosa flikar hindrar inte beständig ordning',
    TabOrder.persistentSessionIds([
      { id: 'a', session: 'a1' },
      { id: 'update', session: null },
      { id: 'b', session: 'b1' },
    ]).join(',') === 'a1,b1',
  );

  const updated = TabOrder.upsertRecord(records, { session: 'a1', name: 'Nytt namn' });
  ok('uppdatering behaller plats', updated[0].session === 'a1' && updated[1].session === 'b1');
  ok('uppdatering behaller metadata', updated[0].agentSession === 'conv-a1');
  ok('deluppdatering behaller verifierad projektagare', updated[0].projectPath === '/project-a');
  ok('ny post laggs sist', TabOrder.upsertRecord(records, { session: 'c1' })[3].session === 'c1');

  const C = require(path.join(ROOT, 'sync/crypto'));
  const K = require(path.join(ROOT, 'sync/keys'));
  const settings = require(path.join(ROOT, 'settings'));
  const fs = require('fs');
  const file = path.join(app.getPath('userData'), 'settings.json');
  console.log('== settings skrivfel ==');
  const originalWriteFileSync = fsx.writeFileSync;
  const originalWarn = console.warn;
  const warnings = [];
  let failedWrite;
  try {
    fsx.writeFileSync = () => {
      throw new Error('expected settings write failure');
    };
    console.warn = (...args) => warnings.push(args.map(String).join(' '));
    failedWrite = settings.set('writeFailureProbe', { session: 'kept-in-memory' });
  } finally {
    fsx.writeFileSync = originalWriteFileSync;
    console.warn = originalWarn;
  }
  ok('skrivfel rapporteras till anroparen', failedWrite === false);
  ok(
    'skrivfel behaller vardet i minnet',
    settings.get('writeFailureProbe').session === 'kept-in-memory',
  );
  const settingsWarn = warnings.length === 1 ? JSON.parse(warnings[0]) : {};
  ok(
    'skrivfel varnas exakt en gang',
    warnings.length === 1 &&
      settingsWarn.level === 'warn' &&
      settingsWarn.scope === 'settings' &&
      settingsWarn.event === 'persist_failed' &&
      String(settingsWarn.error && settingsWarn.error.message).includes(
        'expected settings write failure',
      ),
    warnings.join(' | '),
  );
  const { createSessionRegistry } = require(path.join(ROOT, 'session-ownership'));
  const priorTabs = settings.get('openTabs');
  const registryWarnings = [];
  const registry = createSessionRegistry({
    read: () => settings.get('openTabs'),
    write: (recs) => settings.set('openTabs', recs),
    upsert: TabOrder.upsertRecord,
  });
  let failedRegistryWrite;
  try {
    fsx.writeFileSync = () => {
      throw new Error('expected registry write failure');
    };
    console.warn = (...args) => registryWarnings.push(args.map(String).join(' '));
    failedRegistryWrite = registry.remember({ session: 'new-session', cwd: '/new' });
  } finally {
    fsx.writeFileSync = originalWriteFileSync;
    console.warn = originalWarn;
  }
  ok('registry skrivfel rapporteras till sessionsflodet', failedRegistryWrite === false);
  ok(
    'registry skrivfel aterstaller exakt tidigare cache',
    JSON.stringify(settings.get('openTabs')) === JSON.stringify(priorTabs),
  );
  ok(
    'registry rollback forsoker bada cachelagena',
    registryWarnings.length === 2,
    registryWarnings.join(' | '),
  );

  {
    console.log('== HKDF-harledning ==');
    const gk = Buffer.alloc(32, 7);
    const d1 = C.derive(gk);
    const d2 = C.derive(gk);
    ok('deterministisk', d1.blob.equals(d2.blob));
    ok(
      'undernycklar skiljer sig',
      new Set([d1.blob, d1.meta, d1.name, d1.slug].map((b) => b.toString('hex'))).size === 4,
    );
    ok(
      '32 byte',
      Object.values(d1).every((b) => b.length === 32),
    );
    const other = C.derive(Buffer.alloc(32, 8));
    ok('annan gruppnyckel -> andra undernycklar', !d1.blob.equals(other.blob));
    console.log('  vektor blob: ' + d1.blob.toString('hex').slice(0, 32) + ' ...');
    throws('kort gruppnyckel avvisas', () => C.derive(Buffer.alloc(16)));

    console.log('== seal/open ==');
    const pt = Buffer.from('projektfil med aao och tecken');
    const s = C.seal(d1.blob, pt, 'blobs/ab/cd');
    ok('rundtur', C.open(d1.blob, s, 'blobs/ab/cd').equals(pt));
    ok('magi TDE1', s.subarray(0, 4).toString() === 'TDE1');
    ok('overhead 32 byte', s.length === pt.length + 32, s.length + ' vs ' + pt.length);
    ok(
      'tva seal ger olika chiffertext',
      !C.seal(d1.blob, pt, 'x').equals(C.seal(d1.blob, pt, 'x')),
    );
    ok('tom klartext', C.open(d1.blob, C.seal(d1.blob, Buffer.alloc(0), 'x'), 'x').length === 0);
    const big = crypto.randomBytes(3 * 1024 * 1024);
    ok('3 MB rundtur', C.open(d1.blob, C.seal(d1.blob, big, 'b'), 'b').equals(big));

    console.log('== manipulering avvisas ==');
    throws('fel AAD', () => C.open(d1.blob, s, 'blobs/zz/zz'), 'auth');
    throws('AAD saknas', () => C.open(d1.blob, s), 'auth');
    throws('fel nyckel', () => C.open(d1.meta, s, 'blobs/ab/cd'), 'auth');
    const flip = Buffer.from(s);
    flip[30] ^= 1;
    throws('andrad chiffertext', () => C.open(d1.blob, flip, 'blobs/ab/cd'), 'auth');
    const flipTag = Buffer.from(s);
    flipTag[flipTag.length - 1] ^= 1;
    throws('andrad tagg', () => C.open(d1.blob, flipTag, 'blobs/ab/cd'), 'auth');
    const flipNonce = Buffer.from(s);
    flipNonce[5] ^= 1;
    throws('andrad nonce', () => C.open(d1.blob, flipNonce, 'blobs/ab/cd'), 'auth');
    throws('avhuggen', () => C.open(d1.blob, s.subarray(0, 20), 'blobs/ab/cd'), 'truncated');
    throws(
      'inte forseglad',
      () => C.open(d1.blob, Buffer.from('bara text som ar lang nog att passera'), 'x'),
      'not-sealed',
    );
    const v2 = Buffer.from(s);
    v2[3] = '2'.charCodeAt(0);
    throws('nyare version', () => C.open(d1.blob, v2, 'blobs/ab/cd'), 'version');

    console.log('== adressering ==');
    const h = crypto.createHash('sha256').update('innehall').digest('hex');
    ok('bloballias deterministiskt', C.blobAlias(d1.name, h) === C.blobAlias(d1.name, h));
    ok('bloballias skiljer sig fran hashen', C.blobAlias(d1.name, h) !== h);
    ok('annan nyckel -> annat alias', C.blobAlias(d1.name, h) !== C.blobAlias(other.name, h));
    ok('slugalias 32 tecken', C.slugAlias(d1.slug, 'kundprojekt').length === 32);
    ok('slugalias avslojar inte slug', !C.slugAlias(d1.slug, 'kundprojekt').includes('kund'));
    console.log('  vektor alias: ' + C.blobAlias(d1.name, h).slice(0, 24) + ' ...');

    console.log('== aterstallningsstrang ==');
    const r = K.toRecovery(gk);
    console.log('  ' + r);
    ok('borjar med TD-', r.startsWith('TD-'));
    ok('grupperad i fyror', /^TD-([0-9A-Z]{4}-)*[0-9A-Z]{1,4}$/.test(r));
    ok('rundtur', K.fromRecovery(r).equals(gk));
    ok('tal gemener', K.fromRecovery(r.toLowerCase()).equals(gk));
    ok('tal borttagna bindestreck', K.fromRecovery(r.replace(/-/g, '')).equals(gk));
    ok('tal mellanslag', K.fromRecovery(r.replace(/-/g, ' ')).equals(gk));
    ok('tal saknat TD-prefix', K.fromRecovery(r.slice(3)).equals(gk));
    const folded = r.slice(0, 3) + r.slice(3).replace(/0/g, 'O').replace(/1/g, 'I');
    ok('viker ihop O/0 och I/1', K.fromRecovery(folded).equals(gk));

    console.log('== transkriptionsfel fangas ==');
    let caught = 0;
    let silent = 0;
    for (let i = 3; i < r.length; i++) {
      if (r[i] === '-') continue;
      const alt = r[i] === '2' ? '3' : '2';
      const typo = r.slice(0, i) + alt + r.slice(i + 1);
      try {
        const got = K.fromRecovery(typo);
        if (!got.equals(gk)) silent++;
      } catch (_) {
        caught++;
      }
    }
    ok(
      'ett fel tecken fangas (' + caught + ' fangade, ' + silent + ' tysta)',
      silent === 0,
      silent + ' gav fel nyckel utan varning',
    );
    throws('ogiltigt tecken', () => K.fromRecovery('TD-!!!!'), 'charset');
    throws('tom', () => K.fromRecovery(''), 'empty');
  }

  {
    console.log('== nyckelring ==');
    ok('safeStorage tillganglig', K.available());

    console.log('== skapa ==');
    ok('ingen nyckel fran borjan', !K.has());
    throws('get utan nyckel', () => K.get(), 'no-key');
    const made = K.create();
    ok('create lyckas', made.ok);
    ok('has efter create', K.has());
    console.log('  ' + made.recovery);

    console.log('== lagring pa disk ==');
    const raw = fs.readFileSync(file, 'utf8');
    const stored = JSON.parse(raw).sync.groupKey;
    ok('groupKey finns i settings.json', Boolean(stored));
    const key = K.get();
    ok('nyckeln ar 32 byte', key.length === 32);
    ok('nyckeln finns INTE i klartext pa disk', !raw.includes(key.toString('base64')));
    ok('nyckeln finns INTE som hex pa disk', !raw.includes(key.toString('hex')));
    ok('aterstallningsstrangen finns INTE pa disk', !raw.includes(made.recovery.replace(/-/g, '')));

    console.log('== aterstallning ==');
    ok('recovery() ger samma strang', K.recovery() === made.recovery);
    ok('strangen kodar samma nyckel', K.fromRecovery(made.recovery).equals(key));
    const fp = K.fingerprint();
    ok('fingeravtryck 12 tecken', fp.length === 12);
    ok('fingeravtrycket ar inte nyckeln', !key.toString('hex').startsWith(fp));

    console.log('== dubbelskapande ==');
    throws('create nar en redan finns', () => K.create(), 'exists');

    console.log('== undernycklar cachas men stammer ==');
    const d = K.derived();
    ok('derived matchar direkt harledning', d.blob.equals(C.derive(key).blob));
    ok('derived cachad (samma objekt)', K.derived() === d);

    console.log('== adopt ==');
    const other = C.newGroupKey();
    K.adopt(other);
    ok('adopt byter nyckel', K.get().equals(other));
    ok('cache invaliderad', K.derived().blob.equals(C.derive(other).blob));

    console.log('== glomma ==');
    K.forget();
    ok('has efter forget', !K.has());
    throws('get efter forget', () => K.get(), 'no-key');

    console.log('== aterta fran strang ==');
    K.adopt(K.fromRecovery(made.recovery));
    ok('samma nyckel tillbaka', K.get().equals(key));
    ok('samma fingeravtryck', K.fingerprint() === fp);

    console.log('== trasig lagrad nyckel ==');
    const cfg = settings.get('sync');
    settings.set(
      'sync',
      Object.assign({}, cfg, { groupKey: Buffer.from('skrap').toString('base64') }),
    );
    throws('oppningsbar blob som inte gar att dekryptera', () => K.get(), 'key-lost');
  }

  {
    console.log('== fysisk cwd tillbaka till radens stavning ==');
    const PR = require(path.join(ROOT, 'projects-root'));
    const entries = [
      { path: '/root/proj', real: '/ws/proj' },
      { path: '/root/mp', real: '/ws/proj/.worktrees/mp' },
      { path: '/root/vanlig', real: '/root/vanlig' },
    ];
    ok('exakt fysisk vag blir logisk', PR.logicalizeCwd('/ws/proj', entries) === '/root/proj');
    ok(
      'worktree under fysisk vag behaller suffixet',
      PR.logicalizeCwd('/ws/proj/.worktrees/x', entries) === '/root/proj/.worktrees/x',
    );
    ok(
      'mest specifika lanken vinner',
      PR.logicalizeCwd('/ws/proj/.worktrees/mp', entries) === '/root/mp',
    );
    ok(
      'omappbar vag ror inte',
      PR.logicalizeCwd('/nagon/annanstans', entries) === '/nagon/annanstans',
    );
    ok(
      'prefix utan avgransare mappas inte',
      PR.logicalizeCwd('/ws/projekt', entries) === '/ws/projekt',
    );
    ok('tom entrylista ror inget', PR.logicalizeCwd('/ws/proj', []) === '/ws/proj');

    console.log('== tmux-aktivitet for sessioner utan pty ==');
    const AC = require(path.join(ROOT, 'activity'));
    const acLine = (name, at, cwd, title) => `${name}\t${at}\t%1\t${cwd}\t${title}`;
    const acMap = AC.parse(
      [
        acLine('td-claude-x', 1785835133, '/srv/dev/x', '✳ Nagot'),
        acLine(
          'td-codex-y',
          1785835091,
          '/srv/dev/y/.worktrees/feat',
          '[ ! ] Action Required | pmsystem',
        ),
        '',
      ].join('\n'),
    );
    ok(
      'varje session ger sin stampel',
      acMap['td-claude-x'].at === 1785835133 && acMap['td-codex-y'].at === 1785835091,
    );
    ok(
      'titeln foljer med hel, med mellanslag och rorstreck',
      acMap['td-codex-y'].title === '[ ! ] Action Required | pmsystem',
    );
    ok('cwd foljer med', acMap['td-codex-y'].cwd === '/srv/dev/y/.worktrees/feat');
    ok(
      'sessioner utanfor TabDesk ignoreras',
      Object.keys(
        AC.parse(
          [
            acLine('main', 1785761003, '/tmp', 'x'),
            acLine('irc', 12, '/tmp', 'y'),
            acLine('td-claude-x', 5, '/tmp', 'z'),
          ].join('\n'),
        ),
      ).join(',') === 'td-claude-x',
    );
    ok(
      'rader utan stampel hoppas over',
      Object.keys(
        AC.parse('td-claude-x\ntd-codex-y\thej\n' + acLine('td-shell-z', 7, '/tmp', 't')),
      ).join(',') === 'td-shell-z',
    );
    ok(
      'tomt svar ger tom karta',
      Object.keys(AC.parse('')).length === 0 && Object.keys(AC.parse(undefined)).length === 0,
    );
    ok(
      'nyaste fonstret talar for sessionen',
      AC.parse(
        [
          acLine('td-claude-x', 100, '/a', 'a'),
          acLine('td-claude-x', 400, '/b', 'b'),
          acLine('td-claude-x', 250, '/c', 'c'),
        ].join('\n'),
      )['td-claude-x'].at === 400,
    );
  }
}
