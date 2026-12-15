const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createExtensions } = require('../extensions');
const {
  idFor,
  readText,
  writeText,
  readJson,
  updateJson,
  runner,
  stdioRpc,
} = require('../extensions/common');

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tabdesk-ext-service-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

function service(t, overrides = {}) {
  const home = fixture(t);
  const calls = [];
  const skills = {
    list: async () => [],
    read: async (ctx, args) => {
      calls.push({ ctx, args });
      return { ok: true };
    },
    install: async (ctx, args) => {
      calls.push({ ctx, args });
      return { ok: true };
    },
  };
  return {
    home,
    calls,
    api: createExtensions({
      home,
      skills,
      plugins: { list: async () => [] },
      getAgents: () => [
        { id: 'codex', label: 'Codex' },
        { id: 'shell', label: 'Terminal' },
      ],
      validProject: (p) => p === home,
      ...overrides,
    }),
  };
}

test('service rejects foreign projects, fake IDs, unknown scopes and uninstalled agents', async (t) => {
  const { api, calls } = service(t);
  const id = idFor('skill', 'fixture');
  for (const args of [
    { projectPath: '/etc', id },
    { id: '/etc/passwd' },
    { id, scope: 'other' },
    { id, agent: 'unknown' },
  ]) {
    assert.equal((await api.read({ kind: 'skill', ...args })).ok, false);
  }
  assert.equal(calls.length, 0);
  const list = await api.list({});
  assert.equal(list.ok, true);
  assert.deepEqual(
    list.agents.map((a) => a.id),
    ['codex'],
  );
});

test('only main-selected local source tokens authorize local imports and replacement revokes them', async (t) => {
  const { home, api, calls } = service(t);
  const sourceDir = path.join(home, 'source');
  fs.mkdirSync(sourceDir);
  const args = { kind: 'skill', scope: 'global', agent: 'codex', name: 'example' };
  assert.equal((await api.install({ ...args, source: sourceDir })).ok, false);
  const selected = api.rememberSource(sourceDir);
  assert.equal((await api.install({ ...args, source: selected.source })).ok, true);
  assert.equal(calls[0].args.source, sourceDir);
  fs.renameSync(sourceDir, `${sourceDir}-old`);
  fs.mkdirSync(sourceDir);
  assert.equal((await api.install({ ...args, source: selected.source })).ok, false);
  assert.equal(calls.length, 1);
  assert.equal(
    (await api.install({ ...args, source: 'https://user:secret@example.test/repo' })).ok,
    false,
  );
});

test('one failed catalogue leaves the other available with a visible warning', async (t) => {
  const { api } = service(t, {
    plugins: {
      list: async () => {
        throw new Error('CLI failed');
      },
    },
  });
  const list = await api.list({});
  assert.equal(list.ok, true);
  assert.deepEqual(list.plugins, []);
  assert.match(list.warnings.join(' '), /CLI failed/);
  assert.equal((await api.read({ kind: 'skill', id: idFor('skill', 'fixture') })).ok, true);
});

test('plugin-bundled skills appear read-only and revalidate their parent before reading', async (t) => {
  const home = fixture(t),
    plugin = path.join(home, 'plugin'),
    file = path.join(plugin, 'skills', 'sample', 'SKILL.md');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'Bundled instructions');
  const row = {
    id: idFor('plugin', plugin),
    kind: 'plugin',
    name: 'Plugin',
    path: plugin,
    scope: 'global',
    agents: [{ id: 'claude', enabled: false, toggle: true }],
    bundledSkills: [{ name: 'sample', path: file }],
  };
  const api = createExtensions({
    home,
    getAgents: () => [],
    skills: {
      list: async () => [],
      read: async () => {
        throw new Error('Unknown standalone skill');
      },
    },
    plugins: { list: async () => [row] },
  });
  const result = await api.list({});
  assert.equal(result.skills.length, 1);
  assert.equal(result.skills[0].editable, false);
  assert.equal(result.skills[0].agents[0].enabled, false);
  assert.equal(result.skills[0].agents[0].toggle, false);
  assert.equal(
    (await api.read({ kind: 'skill', id: result.skills[0].id })).content,
    'Bundled instructions',
  );
  fs.unlinkSync(file);
  fs.symlinkSync(path.join(home, 'outside.md'), file);
  fs.writeFileSync(path.join(home, 'outside.md'), 'Private');
  assert.equal((await api.read({ kind: 'skill', id: result.skills[0].id })).ok, false);
});

test('queued mutations serialize config updates and require explicit boolean states', async (t) => {
  const seen = [];
  const { api } = service(t, {
    skills: {
      list: async () => [],
      setEnabled: async (_ctx, args) => {
        seen.push(args.enabled);
        await new Promise((r) => setTimeout(r, 10));
        seen.push('end');
        return { ok: true };
      },
    },
  });
  const args = { kind: 'skill', id: idFor('skill', 'fixture'), agent: 'codex' };
  assert.equal((await api.setEnabled({ ...args, enabled: 'false' })).ok, false);
  const results = await Promise.all([
    api.setEnabled({ ...args, enabled: false }),
    api.setEnabled({ ...args, enabled: true }),
  ]);
  assert(results.every((r) => r.ok));
  assert.deepEqual(seen, [false, 'end', true, 'end']);
});

test('atomic skill writes reject stale revisions and preserve symlinked owned files', (t) => {
  const home = fixture(t),
    file = path.join(home, 'SKILL.md'),
    alias = path.join(home, 'alias.md');
  fs.writeFileSync(file, 'original');
  fs.symlinkSync(file, alias);
  const { revision } = readText(alias);
  fs.writeFileSync(file, 'external');
  assert.throws(() => writeText(alias, 'overwrite', revision), /changed/);
  assert.equal(readText(file).content, 'external');
  writeText(alias, 'saved', readText(alias).revision);
  assert.equal(fs.lstatSync(alias).isSymbolicLink(), true);
  assert.equal(readText(file).content, 'saved');
  writeText(alias, 'saved again', readText(alias).revision);
  const backups = fs.readdirSync(home).filter((name) => name.endsWith('.bak'));
  assert.equal(backups.length, 1);
  assert.equal(fs.readFileSync(path.join(home, backups[0]), 'utf8'), 'saved');
});

test('JSONC edits preserve comments and unrelated credentials; malformed config is never overwritten', (t) => {
  const home = fixture(t),
    file = path.join(home, 'settings.jsonc');
  fs.writeFileSync(
    file,
    '{\n// preserve this\n"token":"fixture-only", "permission":{"other":"allow",},\n}\n',
  );
  updateJson(file, (value) => {
    value.permission.skill = { 'same.name': 'deny' };
  });
  assert.match(fs.readFileSync(file, 'utf8'), /preserve this/);
  assert.equal(readJson(file).token, 'fixture-only');
  assert.equal(readJson(file).permission.other, 'allow');
  assert.equal(readJson(file).permission.skill['same.name'], 'deny');
  fs.writeFileSync(file, '{broken');
  assert.throws(() => updateJson(file, () => ({})), /Invalid JSON/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{broken');
});

test('a concurrent editor in the publish window is preserved without overwriting its save', (t) => {
  const home = fixture(t),
    file = path.join(home, 'SKILL.md');
  fs.writeFileSync(file, 'original');
  const { revision } = readText(file);
  const link = fs.linkSync;
  let injected = false;
  fs.linkSync = (source, target, ...args) => {
    if (!injected && source.endsWith('.tmp') && target === file) {
      injected = true;
      fs.writeFileSync(file, 'concurrent edit');
    }
    return link(source, target, ...args);
  };
  try {
    assert.throws(
      () => writeText(file, 'my draft', revision),
      /Original content is preserved in .*\.bak/,
    );
  } finally {
    fs.linkSync = link;
  }
  assert.equal(readText(file).content, 'concurrent edit');
  const backups = fs.readdirSync(home).filter((name) => name.endsWith('.bak'));
  assert.equal(backups.length, 1);
  assert.equal(fs.readFileSync(path.join(home, backups[0]), 'utf8'), 'original');
});

test('filesystems without hard links fail before moving the live file', (t) => {
  const home = fixture(t),
    file = path.join(home, 'SKILL.md');
  fs.writeFileSync(file, 'original');
  const { revision } = readText(file),
    link = fs.linkSync;
  fs.linkSync = () => {
    throw Object.assign(new Error('Hard links unsupported'), { code: 'EPERM' });
  };
  try {
    assert.throws(() => writeText(file, 'draft', revision), /unsupported/);
  } finally {
    fs.linkSync = link;
  }
  assert.equal(readText(file).content, 'original');
  assert.deepEqual(fs.readdirSync(home), ['SKILL.md']);
});

test('writes through an already-open descriptor remain recoverable and report a conflict', (t) => {
  const home = fixture(t),
    file = path.join(home, 'SKILL.md');
  fs.writeFileSync(file, 'original');
  const { revision } = readText(file),
    descriptor = fs.openSync(file, 'r+'),
    link = fs.linkSync;
  fs.linkSync = (source, target, ...args) => {
    if (source.endsWith('.tmp') && target === file)
      fs.writeSync(descriptor, 'late edit', 0, 'utf8');
    return link(source, target, ...args);
  };
  try {
    assert.throws(
      () => writeText(file, 'my draft', revision),
      /Original content is preserved in .*\.bak/,
    );
  } finally {
    fs.linkSync = link;
    fs.closeSync(descriptor);
  }
  const backups = fs.readdirSync(home).filter((name) => name.endsWith('.bak'));
  assert.equal(backups.length, 1);
  assert.equal(fs.readFileSync(path.join(home, backups[0]), 'utf8'), 'late edit');
});

test('retargeting a skill symlink while publishing cannot report a successful save', (t) => {
  const home = fixture(t),
    file = path.join(home, 'original.md'),
    other = path.join(home, 'other.md'),
    alias = path.join(home, 'SKILL.md');
  fs.writeFileSync(file, 'original');
  fs.writeFileSync(other, 'other content');
  fs.symlinkSync(file, alias);
  const { revision } = readText(alias),
    rename = fs.renameSync;
  fs.renameSync = (source, target, ...args) => {
    const result = rename(source, target, ...args);
    if (source === file) {
      fs.unlinkSync(alias);
      fs.symlinkSync(other, alias);
    }
    return result;
  };
  try {
    assert.throws(
      () => writeText(alias, 'draft', revision),
      /link changed.*Original content is preserved/,
    );
  } finally {
    fs.renameSync = rename;
  }
  assert.equal(readText(other).content, 'other content');
  const backups = fs.readdirSync(home).filter((name) => name.endsWith('.bak'));
  assert.equal(fs.readFileSync(path.join(home, backups[0]), 'utf8'), 'original');
});

test('process runner passes literal argv, isolated HOME and bounded deadlines', async (t) => {
  const home = fixture(t),
    run = runner(home);
  const result = await run(process.execPath, [
    '-e',
    'console.log(JSON.stringify([process.argv[1], process.env.HOME]))',
    '$(touch impossible)',
  ]);
  assert.deepEqual(JSON.parse(result.stdout), ['$(touch impossible)', home]);
  await assert.rejects(run(process.execPath, ['-e', 'setTimeout(()=>{},10000)'], { timeout: 20 }));
});

test('Codex inventory uses configuration RPC only and reaps an uncooperative child', async (t) => {
  const home = fixture(t),
    executable = path.join(home, 'codex'),
    trace = path.join(home, 'requests.jsonl');
  fs.writeFileSync(
    executable,
    `#!${process.execPath}
const fs=require('fs'),path=require('path'),readline=require('readline');
fs.writeFileSync(path.join(process.env.HOME,'pid'),String(process.pid));
process.on('SIGTERM',()=>{});setInterval(()=>{},1000);
readline.createInterface({input:process.stdin}).on('line',line=>{
  const request=JSON.parse(line);fs.appendFileSync(path.join(process.env.HOME,'requests.jsonl'),line+'\\n');
  if(request.id)process.stdout.write(JSON.stringify({id:request.id,result:request.id===1?{}:{data:[]}})+'\\n');
});`,
    { mode: 0o700 },
  );
  const previous = process.env.PATH;
  process.env.PATH = `${home}${path.delimiter}${previous}`;
  let result;
  try {
    result = await stdioRpc(
      home,
      'codex',
      ['app-server', '--stdio'],
      null,
      'Codex',
    )('skills/list', { cwds: [home] }, { cwd: home, timeout: 3000 });
  } finally {
    process.env.PATH = previous;
  }
  assert.deepEqual(result, { data: [] });
  assert.deepEqual(
    fs
      .readFileSync(trace, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line).method),
    ['initialize', 'initialized', 'skills/list'],
  );
  const pid = Number(fs.readFileSync(path.join(home, 'pid'), 'utf8'));
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error.code === 'ESRCH') return;
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail('The exact fixture app-server was not reaped');
});

test('packaged builds include extension modules, runtimes and their runtime parsers', () => {
  const manifest = require('../package.json');
  assert(manifest.build.files.includes('extensions/**'));
  assert(manifest.build.files.includes('runtimes/**'));
  for (const name of ['jsonc-parser', 'smol-toml']) assert(manifest.dependencies[name]);
});
