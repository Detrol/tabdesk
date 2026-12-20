const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const manifest = require('../sync/manifest');
const { createAgentRuntimes, kit } = require('../runtimes');

const tempDirs = [];

function makeTempDir(prefix = 'tabdesk-p4-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(filePath, content = 'x\n') {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function makeExecutable(dir, name) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.chmodSync(file, 0o755);
  return file;
}

function createMemorySettings(initial = {}) {
  const store = { ...initial };
  return {
    store,
    get(key) {
      return store[key];
    },
    set(key, value) {
      store[key] = value;
      return true;
    },
    all() {
      return { ...store };
    },
  };
}

function createMachine(opts = {}) {
  const root = makeTempDir(opts.prefix || 'tabdesk-machine-');
  const homeDir = path.join(root, opts.homeName || 'home');
  const userDataDir = path.join(root, 'userData');
  const projectsDir = path.join(homeDir, opts.projectsRel || 'projects');
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(projectsDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  for (const bin of opts.bins || ['claude', 'codex', 'agy', 'grok', 'droid']) {
    makeExecutable(binDir, bin);
  }

  const settings = createMemorySettings(opts.settings || {});
  const env = { PATH: binDir, ...(opts.env || {}) };
  const isValidProject = (projectPath) => {
    if (typeof projectPath !== 'string' || !projectPath) return false;
    const resolved = path.resolve(projectPath);
    return resolved === projectsDir || path.dirname(resolved) === projectsDir;
  };

  const runtimes = createAgentRuntimes({
    homeDir,
    userDataDir,
    projectsRoot: projectsDir,
    hostname: opts.hostname || 'test-host',
    appVersion: '0.5.0',
    env,
    settings,
    isValidProject,
  });

  return {
    root,
    homeDir,
    userDataDir,
    projectsDir,
    settings,
    runtimes,
    bridge: runtimes.rendererBridge(),
  };
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (_) {
      /* already removed */
    }
  }
});

describe('File sync manifest guards (Seam 3)', () => {
  it('excludes every AgentRuntimes.protectedSyncPaths() file and directory even when zero runtimes are installed on PATH', () => {
    const runtimes = createAgentRuntimes({
      homeDir: makeTempDir('tabdesk-home-'),
      env: { PATH: '' },
    });
    const protectedPaths = runtimes.protectedSyncPaths();
    runtimes.dispose();

    const projectDir = makeTempDir('tabdesk-sync-proj-');
    writeFile(path.join(projectDir, 'src', 'index.js'), 'console.log("ok");\n');
    writeFile(path.join(projectDir, 'README.md'), '# App\n');

    // Populate instruction files and config/hook/skill directories for all 9 runtimes
    const blockedFiles = [
      'CLAUDE.md',
      'AGENTS.md',
      'GEMINI.md',
      '.claude/settings.json',
      '.codex/config.toml',
      '.gemini/settings.json',
      '.agent/hooks/pre.sh',
      '.agents/skills/evil/SKILL.md',
      '.opencode/plugins/p.js',
      'opencode.json',
      'opencode.jsonc',
      '.factory/settings.json',
      '.kimi-code/config.toml',
      '.grok/config.toml',
      '.cursor/rules.md',
      '.cursorrules',
      '.aider.conf.yml',
      '.aiderignore',
      '.aider.model.settings.yml',
      '.aider.model.metadata.json',
      'nested/AGENTS.md',
      'nested/.codex/hooks.json',
    ];
    for (const rel of blockedFiles) {
      writeFile(path.join(projectDir, rel), 'untrusted\n');
    }

    for (const entry of protectedPaths) {
      assert.ok(
        manifest.DEFAULT_IGNORES.includes(entry),
        `DEFAULT_IGNORES missing protectedSyncPaths entry: ${entry}`,
      );
    }

    const built = manifest.build(projectDir);
    assert.deepEqual(Object.keys(built.files).sort(), ['README.md', 'src/index.js']);
    for (const rel of blockedFiles) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(built.files, rel),
        false,
        `expected sync manifest to exclude ${rel}`,
      );
    }
  });
});

describe('Portable Bundle v2 — multi-runtime scan, export, plan, and cross-home import (Seam 1)', () => {
  it('scans, builds deduplicated v2 bundle, and round-trips across different home directories with orphan re-anchoring and RuntimeBridge notifications', () => {
    const src = createMachine({ homeName: 'alice', hostname: 'alice-laptop' });
    const projA = path.join(src.projectsDir, 'alpha');
    const projB = path.join(src.projectsDir, 'beta');
    fs.mkdirSync(projA, { recursive: true });
    fs.mkdirSync(projB, { recursive: true });

    // Preferences & runtime/launch selections on source machine
    src.settings.set('theme', 'dark');
    src.settings.set('language', 'sv');
    src.bridge.setDefaultRuntime('codex');
    src.bridge.selectRuntime({ projectPath: projA, runtimeId: 'codex' });
    src.bridge.selectRuntime({ projectPath: projB, runtimeId: null });
    src.bridge.setLaunchOption({
      projectPath: projA,
      runtimeId: 'codex',
      optionId: 'model',
      value: 'gpt-5',
    });
    src.bridge.setLaunchOption({
      projectPath: projA,
      runtimeId: 'codex',
      optionId: 'effort',
      value: 'high',
    });
    src.bridge.setLaunchOption({
      projectPath: projA,
      runtimeId: 'droid',
      optionId: 'autonomy',
      value: 'high',
    });

    // Project instruction files: AGENTS.md (shared by 8 runtimes) + CLAUDE.md
    writeFile(path.join(projA, 'AGENTS.md'), `# Alpha agents\nSee ${src.homeDir}/docs/spec.md\n`);
    writeFile(path.join(projA, 'CLAUDE.md'), '# Alpha claude\n');

    // Global instruction files for multiple runtimes
    writeFile(path.join(src.homeDir, '.claude', 'CLAUDE.md'), 'Global Claude\n');
    writeFile(path.join(src.homeDir, '.codex', 'AGENTS.md'), `Global Codex at ${src.homeDir}\n`);
    writeFile(path.join(src.homeDir, '.gemini', 'GEMINI.md'), 'Global Gemini\n');

    // Per-project Claude memory + orphan Claude memory under alice's home + Codex/Grok global memories
    const slugA = kit.slugify(projA);
    writeFile(
      path.join(src.homeDir, '.claude', 'projects', slugA, 'memory', 'MEMORY.md'),
      `Alpha notes under ${src.homeDir}/projects/alpha\n`,
    );
    writeFile(
      path.join(src.homeDir, '.claude', 'projects', slugA, 'memory', 'sub', 'topic.md'),
      'Nested topic\n',
    );
    const orphanSrcPath = path.join(src.homeDir, 'side-repos', 'secret-tool');
    const orphanSrcSlug = kit.slugify(orphanSrcPath);
    writeFile(
      path.join(src.homeDir, '.claude', 'projects', orphanSrcSlug, 'memory', 'orphan.md'),
      `Orphan note in ${src.homeDir}/side-repos/secret-tool\n`,
    );
    writeFile(
      path.join(src.homeDir, '.codex', 'memories', 'memory_summary.md'),
      `Codex summary for ${src.homeDir}\n`,
    );
    writeFile(path.join(src.homeDir, '.grok', 'memory', 'MEMORY.md'), 'Grok global memory\n');
    writeFile(
      path.join(src.homeDir, '.grok', 'memory', 'proj-1', 'index.sqlite'),
      'binary-not-markdown',
    );

    const scan = src.runtimes.portable.scan();
    assert.equal(scan.version, 2);
    assert.equal(scan.prefs.defaultRuntime, 'codex');
    // AGENTS.md is counted ONCE for projA despite 8 runtimes declaring it
    const scanA = scan.projects.find((p) => p.path === projA);
    assert.ok(scanA);
    assert.deepEqual(scanA.instructionFiles.sort(), ['AGENTS.md', 'CLAUDE.md']);
    assert.equal(scanA.memoryCount, 2);
    assert.equal(scan.totals.projectInstructionFiles, 2);
    assert.equal(scan.totals.globalInstructionFiles, 3);
    assert.equal(scan.totals.instructionFiles, 5);
    assert.equal(scan.totals.memoryFiles, 5); // 2 projA + 1 orphan + 1 codex + 1 grok (sqlite skipped)

    const bundle = src.runtimes.portable.buildBundle();
    assert.equal(bundle.format, 'tabdesk-portable');
    assert.equal(bundle.version, 2);
    assert.equal(bundle.prefs.defaultRuntime, 'codex');
    assert.equal(bundle.instructions.project.length, 2);
    assert.equal(
      bundle.instructions.project.filter((i) => i.name === 'AGENTS.md').length,
      1,
      'AGENTS.md must be deduplicated to a single bundle entry per project',
    );
    assert.equal(bundle.instructions.global.length, 3);

    // Pack and parse through gzip wire format
    const packed = src.runtimes.portable.packBundle(bundle);
    const dst = createMachine({ homeName: 'bob', hostname: 'bob-workstation' });
    const dstProjA = path.join(dst.projectsDir, 'alpha');
    const dstProjB = path.join(dst.projectsDir, 'beta');
    fs.mkdirSync(dstProjA, { recursive: true });
    fs.mkdirSync(dstProjB, { recursive: true });

    const parsed = dst.runtimes.portable.parseBundle(packed);
    assert.equal(parsed.version, 2);

    const diffPlan = dst.runtimes.portable.plan(parsed);
    assert.equal(diffPlan.rewriting, true);
    assert.equal(diffPlan.localHome, dst.homeDir);
    assert.ok(diffPlan.totals.pathRewrites >= 4);
    assert.equal(diffPlan.totals.new, 10); // 2 proj instr + 3 global instr + 2 claude proj mem + 1 orphan + 1 codex + 1 grok
    assert.equal(diffPlan.totals.changed, 0);
    assert.equal(diffPlan.totals.runtimesNew, 2);
    assert.equal(diffPlan.totals.optionsNew, 3);

    const events = [];
    const unsubscribe = dst.bridge.onChanged((ev) => events.push(ev));
    const applied = dst.runtimes.portable.apply(parsed, {
      memory: true,
      instructions: true,
      runtimeChoices: true,
      prefs: true,
      overwrite: false,
    });
    unsubscribe();

    assert.equal(applied.ok, true);
    assert.ok(applied.backup && fs.existsSync(applied.backup), 'must create pre-import backup');
    assert.equal(applied.written.length, 10);
    assert.equal(applied.runtimesWritten, 2);
    assert.equal(applied.optionsWritten, 3);
    assert.deepEqual(applied.prefsChanged.sort(), ['defaultRuntime', 'language', 'theme']);
    assert.ok(
      events.some((e) => e.kind === 'portable'),
      'apply must emit a RuntimeBridge change notification',
    );

    // Verify re-anchored files and home-path rewriting on Bob's machine
    assert.equal(
      fs.readFileSync(path.join(dstProjA, 'AGENTS.md'), 'utf8'),
      `# Alpha agents\nSee ${dst.homeDir}/docs/spec.md\n`,
    );
    assert.equal(
      fs.readFileSync(path.join(dst.homeDir, '.codex', 'AGENTS.md'), 'utf8'),
      `Global Codex at ${dst.homeDir}\n`,
    );
    assert.equal(
      fs.readFileSync(path.join(dst.homeDir, '.gemini', 'GEMINI.md'), 'utf8'),
      'Global Gemini\n',
    );
    const dstSlugA = kit.slugify(dstProjA);
    assert.equal(
      fs.readFileSync(
        path.join(dst.homeDir, '.claude', 'projects', dstSlugA, 'memory', 'MEMORY.md'),
        'utf8',
      ),
      `Alpha notes under ${dst.homeDir}/projects/alpha\n`,
    );
    // Orphan slug re-anchored from alice's home slug to bob's home slug
    const expectedOrphanDstSlug = kit.slugify(path.join(dst.homeDir, 'side-repos', 'secret-tool'));
    assert.equal(
      fs.readFileSync(
        path.join(dst.homeDir, '.claude', 'projects', expectedOrphanDstSlug, 'memory', 'orphan.md'),
        'utf8',
      ),
      `Orphan note in ${dst.homeDir}/side-repos/secret-tool\n`,
    );
    assert.equal(
      fs.readFileSync(path.join(dst.homeDir, '.codex', 'memories', 'memory_summary.md'), 'utf8'),
      `Codex summary for ${dst.homeDir}\n`,
    );
    assert.equal(
      fs.readFileSync(path.join(dst.homeDir, '.grok', 'memory', 'MEMORY.md'), 'utf8'),
      'Grok global memory\n',
    );

    // Verify runtime choices and launch options re-anchored on Bob's machine
    const bobSnap = dst.bridge.bootSnapshot();
    assert.equal(bobSnap.defaultRuntime, 'codex');
    assert.equal(bobSnap.byProject[dstProjA], 'codex');
    assert.equal(bobSnap.byProject[dstProjB], null);
    assert.equal(bobSnap.launchOptions[`model|codex|${dstProjA}`], 'gpt-5');
    assert.equal(bobSnap.launchOptions[`effort|codex|${dstProjA}`], 'high');
    assert.equal(bobSnap.launchOptions[`autonomy|droid|${dstProjA}`], 'high');

    // Re-planning after apply reports everything as 'same'
    const secondPlan = dst.runtimes.portable.plan(parsed);
    assert.equal(secondPlan.totals.new, 0);
    assert.equal(secondPlan.totals.changed, 0);
    assert.equal(secondPlan.totals.same, 10);

    src.runtimes.dispose();
    dst.runtimes.dispose();
  });
});

describe('Portable Bundle v2 — overwrite guards, security checks, and v1 import (Seam 1)', () => {
  it('enforces additive overwrite guards, missing-project skipping, slug filtering, and hostile path/name rejection', () => {
    const src = createMachine({ homeName: 'alice', hostname: 'alice-box' });
    const projA = path.join(src.projectsDir, 'alpha');
    const projMissing = path.join(src.projectsDir, 'missing-on-dst');
    fs.mkdirSync(projA, { recursive: true });
    fs.mkdirSync(projMissing, { recursive: true });

    writeFile(path.join(projA, 'AGENTS.md'), 'Incoming agents v2\n');
    writeFile(path.join(projMissing, 'CLAUDE.md'), 'Missing project instructions\n');
    writeFile(
      path.join(src.homeDir, '.claude', 'projects', kit.slugify(projA), 'memory', 'MEMORY.md'),
      'Incoming memory\n',
    );
    src.bridge.selectRuntime({ projectPath: projA, runtimeId: 'codex' });
    src.bridge.setLaunchOption({
      projectPath: projA,
      runtimeId: 'codex',
      optionId: 'model',
      value: 'gpt-5',
    });

    // Selective slug export omits unselected project and global items unless __global__ included
    writeFile(path.join(src.homeDir, '.codex', 'AGENTS.md'), 'Global codex\n');
    const filtered = src.runtimes.portable.buildBundle({ slugs: [kit.slugify(projA)] });
    assert.equal(filtered.instructions.project.length, 1);
    assert.equal(filtered.instructions.project[0].projectName, 'alpha');
    assert.equal(filtered.instructions.global.length, 0);

    const fullBundle = src.runtimes.portable.buildBundle();
    // Inject hostile entries into the parsed bundle to test security guards
    fullBundle.instructions.project.push(
      {
        slug: 'evil-file',
        path: projA,
        relHome: 'projects/alpha',
        projectName: 'alpha',
        name: '.bashrc',
        text: 'pwned',
      },
      {
        slug: 'escape',
        path: '/etc',
        relHome: '../../etc',
        projectName: 'etc',
        name: 'AGENTS.md',
        text: 'escape',
      },
      {
        slug: 'stranger-home',
        path: path.join(src.homeDir, 'private-dir'),
        relHome: null,
        projectName: 'private-dir',
        name: 'AGENTS.md',
        text: 'stranger',
      },
    );
    fullBundle.memories.push({
      runtimeId: 'claude',
      scope: 'project',
      slug: kit.slugify(projA),
      path: projA,
      relHome: 'projects/alpha',
      name: 'alpha',
      files: [
        { name: '../../escape.md', text: 'bad' },
        { name: 'not-markdown.sh', text: 'bad' },
      ],
    });

    const dst = createMachine({ homeName: 'bob', hostname: 'bob-box' });
    const dstProjA = path.join(dst.projectsDir, 'alpha');
    fs.mkdirSync(dstProjA, { recursive: true });
    // Pre-existing conflicting files & choices on Bob's machine
    writeFile(path.join(dstProjA, 'AGENTS.md'), 'Bob local agents\n');
    writeFile(
      path.join(dst.homeDir, '.claude', 'projects', kit.slugify(dstProjA), 'memory', 'MEMORY.md'),
      'Bob local memory\n',
    );
    dst.bridge.selectRuntime({ projectPath: dstProjA, runtimeId: 'claude' });
    dst.bridge.setLaunchOption({
      projectPath: dstProjA,
      runtimeId: 'codex',
      optionId: 'model',
      value: 'gpt-4o',
    });

    const preview = dst.runtimes.portable.plan(fullBundle);
    assert.equal(preview.totals.changed, 2); // AGENTS.md + MEMORY.md
    assert.equal(preview.totals.noProject, 1); // missing-on-dst/CLAUDE.md
    assert.equal(preview.totals.unplaceable, 2); // escape + stranger-home

    // Additive pass (overwrite: false) leaves conflicting files & choices untouched
    const additive = dst.runtimes.portable.apply(fullBundle, { overwrite: false });
    assert.equal(additive.ok, true);
    assert.equal(fs.readFileSync(path.join(dstProjA, 'AGENTS.md'), 'utf8'), 'Bob local agents\n');
    assert.equal(
      fs.readFileSync(
        path.join(dst.homeDir, '.claude', 'projects', kit.slugify(dstProjA), 'memory', 'MEMORY.md'),
        'utf8',
      ),
      'Bob local memory\n',
    );
    assert.equal(fs.existsSync(path.join(dst.projectsDir, 'missing-on-dst')), false);
    assert.equal(fs.existsSync(path.join(dstProjA, '.bashrc')), false);
    assert.equal(dst.bridge.bootSnapshot().byProject[dstProjA], 'claude');
    assert.equal(dst.bridge.bootSnapshot().launchOptions[`model|codex|${dstProjA}`], 'gpt-4o');
    assert.ok(additive.skipped.some((s) => s.why === 'conflict'));
    assert.ok(additive.skipped.some((s) => s.why === 'conflict-runtime'));
    assert.ok(additive.skipped.some((s) => s.why === 'conflict-option'));
    assert.ok(additive.skipped.some((s) => s.why === 'no-project'));
    assert.ok(additive.skipped.some((s) => s.why === 'unsafe-name'));

    // Overwrite pass replaces conflicting files & choices while still blocking hostile/missing targets
    const forced = dst.runtimes.portable.apply(fullBundle, { overwrite: true });
    assert.equal(forced.ok, true);
    assert.equal(fs.readFileSync(path.join(dstProjA, 'AGENTS.md'), 'utf8'), 'Incoming agents v2\n');
    assert.equal(
      fs.readFileSync(
        path.join(dst.homeDir, '.claude', 'projects', kit.slugify(dstProjA), 'memory', 'MEMORY.md'),
        'utf8',
      ),
      'Incoming memory\n',
    );
    assert.equal(dst.bridge.bootSnapshot().byProject[dstProjA], 'codex');
    assert.equal(dst.bridge.bootSnapshot().launchOptions[`model|codex|${dstProjA}`], 'gpt-5');
    assert.equal(fs.existsSync(path.join(dstProjA, '.bashrc')), false);

    // Reject newer future bundle versions cleanly
    assert.throws(
      () =>
        dst.runtimes.portable.parseBundle(
          JSON.stringify({ format: 'tabdesk-portable', version: 99 }),
        ),
      /newer than this TabDesk/,
    );

    src.runtimes.dispose();
    dst.runtimes.dispose();
  });

  it('imports legacy v1 .tabdesk bundles transparently (claudeMd, memory, orphan slug, unprefixed & prefixed projectModels, prefs)', () => {
    const srcHome = '/home/legacy-alice';
    const srcProjA = `${srcHome}/projects/app-a`;
    const srcProjB = `${srcHome}/projects/app-b`;
    const orphanSrcSlug = kit.slugify(`${srcHome}/outside/legacy-tool`);

    const v1Bundle = {
      format: 'tabdesk-portable',
      version: 1,
      createdAt: '2026-01-15T10:00:00.000Z',
      source: {
        home: srcHome,
        hostname: 'legacy-laptop',
        platform: 'linux',
        projectsRoot: `${srcHome}/projects`,
        app: '0.4.0',
      },
      prefs: { theme: 'light', language: 'en' },
      projectModels: [
        { path: srcProjA, relHome: 'projects/app-a', id: 'opus' },
        { path: `codex|${srcProjB}`, relHome: null, id: 'gpt-5' },
        { path: `gemini|${srcProjA}`, relHome: null, id: 'gemini-2.5-pro' },
      ],
      projects: [
        {
          slug: kit.slugify(srcProjA),
          path: srcProjA,
          relHome: 'projects/app-a',
          name: 'app-a',
          memory: [{ name: 'MEMORY.md', text: `Legacy note in ${srcHome}/projects/app-a\n` }],
          claudeMd: `# Legacy CLAUDE.md for ${srcHome}/projects/app-a\n`,
        },
        {
          slug: orphanSrcSlug,
          path: null,
          relHome: null,
          name: orphanSrcSlug,
          memory: [{ name: 'old.md', text: `Orphan ref ${srcHome}/outside/legacy-tool\n` }],
          claudeMd: null,
        },
      ],
    };

    const dst = createMachine({ homeName: 'new-bob', hostname: 'new-bob-box' });
    const dstProjA = path.join(dst.projectsDir, 'app-a');
    const dstProjB = path.join(dst.projectsDir, 'app-b');
    fs.mkdirSync(dstProjA, { recursive: true });
    fs.mkdirSync(dstProjB, { recursive: true });

    // Accepts plain JSON as well as gzipped v1 bundles
    const parsed = dst.runtimes.portable.parseBundle(JSON.stringify(v1Bundle));
    assert.equal(parsed.version, 2);
    assert.equal(parsed.originalVersion, 1);

    const diffPlan = dst.runtimes.portable.plan(parsed);
    assert.equal(diffPlan.sourceVersion, 1);
    assert.equal(diffPlan.rewriting, true);
    assert.equal(diffPlan.totals.new, 3); // 1 CLAUDE.md + 1 proj memory + 1 orphan memory
    assert.equal(diffPlan.totals.optionsNew, 2); // claude opus + codex gpt-5 (gemini dropped)

    const events = [];
    const unsubscribe = dst.bridge.onChanged((ev) => events.push(ev));
    const applied = dst.runtimes.portable.apply(parsed, { overwrite: false });
    unsubscribe();

    assert.equal(applied.ok, true);
    assert.equal(applied.written.length, 3);
    assert.equal(applied.optionsWritten, 2);
    assert.deepEqual(applied.prefsChanged.sort(), ['language', 'theme']);
    assert.ok(events.some((e) => e.kind === 'portable'));

    assert.equal(
      fs.readFileSync(path.join(dstProjA, 'CLAUDE.md'), 'utf8'),
      `# Legacy CLAUDE.md for ${dst.homeDir}/projects/app-a\n`,
    );
    assert.equal(
      fs.readFileSync(
        path.join(dst.homeDir, '.claude', 'projects', kit.slugify(dstProjA), 'memory', 'MEMORY.md'),
        'utf8',
      ),
      `Legacy note in ${dst.homeDir}/projects/app-a\n`,
    );
    const dstOrphanSlug = kit.slugify(path.join(dst.homeDir, 'outside', 'legacy-tool'));
    assert.equal(
      fs.readFileSync(
        path.join(dst.homeDir, '.claude', 'projects', dstOrphanSlug, 'memory', 'old.md'),
        'utf8',
      ),
      `Orphan ref ${dst.homeDir}/outside/legacy-tool\n`,
    );

    const snap = dst.bridge.bootSnapshot();
    assert.equal(snap.launchOptions[`model|claude|${dstProjA}`], 'opus');
    assert.equal(snap.launchOptions[`model|codex|${dstProjB}`], 'gpt-5');
    assert.equal(snap.launchOptions[`model|antigravity|${dstProjA}`], undefined);

    dst.runtimes.dispose();
  });
});

describe('AgentRuntimes.instructions and portable disk/i18n contracts (Seam 1)', () => {
  it('enforces project-root validation and honors env-overridden global instruction directories on AgentRuntimes.instructions', () => {
    const customKimi = makeTempDir('tabdesk-kimi-');
    const customGrok = makeTempDir('tabdesk-grok-');
    const m = createMachine({
      bins: ['claude', 'codex', 'agy', 'kimi', 'grok', 'aider'],
      env: { KIMI_CODE_HOME: customKimi, GROK_HOME: customGrok },
    });
    const proj = path.join(m.projectsDir, 'demo');
    fs.mkdirSync(proj, { recursive: true });

    const listed = m.runtimes.instructions.list(proj);
    assert.deepEqual(
      listed.map((r) => r.id),
      ['claude', 'codex', 'antigravity', 'kimi', 'grok', 'aider'],
    );
    assert.equal(
      listed.find((r) => r.id === 'kimi').globalFile.path,
      path.join(customKimi, 'AGENTS.md'),
    );
    assert.equal(
      listed.find((r) => r.id === 'grok').globalFile.path,
      path.join(customGrok, 'AGENTS.md'),
    );
    assert.equal(listed.find((r) => r.id === 'aider').globalFile, null);

    // Valid writes & reads
    assert.equal(m.runtimes.instructions.write('kimi', 'global', proj, '# Kimi global\n').ok, true);
    assert.equal(m.runtimes.instructions.read('kimi', 'global', proj).content, '# Kimi global\n');
    assert.equal(
      m.runtimes.instructions.write('codex', 'project', proj, '# Project rules\n').ok,
      true,
    );
    assert.equal(
      m.runtimes.instructions.read('antigravity', 'project', proj).content,
      '# Project rules\n',
    );

    // Rejects arbitrary or nested/escaped paths outside projectsRoot
    const nested = path.join(proj, 'sub');
    fs.mkdirSync(nested, { recursive: true });
    assert.deepEqual(m.runtimes.instructions.list('/etc'), []);
    assert.deepEqual(m.runtimes.instructions.list(nested), []);
    assert.equal(m.runtimes.instructions.read('claude', 'project', '/etc').ok, false);
    assert.equal(m.runtimes.instructions.write('claude', 'project', nested, 'nope').ok, false);

    m.runtimes.dispose();
  });

  it('round-trips writeBundle/readBundle on disk, respects selective apply flags, and keeps en/sv portable i18n keys runtime-neutral and in parity', () => {
    const src = createMachine({ homeName: 'src-user', hostname: 'src-host' });
    const proj = path.join(src.projectsDir, 'repo');
    fs.mkdirSync(proj, { recursive: true });
    writeFile(path.join(proj, 'AGENTS.md'), '# Repo\n');
    writeFile(
      path.join(src.homeDir, '.claude', 'projects', kit.slugify(proj), 'memory', 'MEMORY.md'),
      'Mem\n',
    );
    src.settings.set('theme', 'dark');
    src.bridge.selectRuntime({ projectPath: proj, runtimeId: 'codex' });

    const outFile = path.join(src.root, src.runtimes.portable.suggestedName());
    const bundle = src.runtimes.portable.buildBundle();
    const written = src.runtimes.portable.writeBundle(outFile, bundle);
    assert.equal(written.ok, true);
    assert.ok(written.bytes > 0);

    const dst = createMachine({ homeName: 'dst-user', hostname: 'dst-host' });
    const dstProj = path.join(dst.projectsDir, 'repo');
    fs.mkdirSync(dstProj, { recursive: true });
    const loaded = dst.runtimes.portable.readBundle(outFile);
    assert.equal(loaded.version, 2);

    // Apply ONLY instructions — memory, runtimeChoices, and prefs stay untouched
    const partial = dst.runtimes.portable.apply(loaded, {
      memory: false,
      instructions: true,
      runtimeChoices: false,
      prefs: false,
      overwrite: false,
    });
    assert.equal(partial.ok, true);
    assert.equal(partial.written.length, 1);
    assert.equal(partial.runtimesWritten, 0);
    assert.equal(partial.prefsChanged.length, 0);
    assert.equal(fs.readFileSync(path.join(dstProj, 'AGENTS.md'), 'utf8'), '# Repo\n');
    assert.equal(
      fs.existsSync(
        path.join(dst.homeDir, '.claude', 'projects', kit.slugify(dstProj), 'memory', 'MEMORY.md'),
      ),
      false,
    );

    // Verify EN and SV portable localization keys stay in parity and runtime-neutral
    const en = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'i18n', 'en.json'), 'utf8'));
    const sv = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'i18n', 'sv.json'), 'utf8'));
    const portableKeys = (dict) =>
      Object.keys(dict)
        .filter((k) => k.startsWith('portable.') || k.startsWith('settings.portable.'))
        .sort();
    assert.deepEqual(portableKeys(en), portableKeys(sv));
    for (const key of portableKeys(en)) {
      assert.equal(en[key].includes('CLAUDE.md'), false, `en.${key} still mentions CLAUDE.md`);
      assert.equal(sv[key].includes('CLAUDE.md'), false, `sv.${key} still mentions CLAUDE.md`);
    }

    src.runtimes.dispose();
    dst.runtimes.dispose();
  });

  it('excludes machine-local autoUpdateRuntimes from scan, export, plan, and import', () => {
    const src = createMachine({
      homeName: 'src-auto',
      hostname: 'src-auto-host',
      settings: { theme: 'dark', language: 'en', autoUpdateRuntimes: true },
    });
    const scan = src.runtimes.portable.scan();
    assert.equal(Object.hasOwn(scan.prefs, 'autoUpdateRuntimes'), false);

    const bundle = src.runtimes.portable.buildBundle();
    assert.equal(Object.hasOwn(bundle.prefs, 'autoUpdateRuntimes'), false);

    const dst = createMachine({
      homeName: 'dst-auto',
      hostname: 'dst-auto-host',
      settings: { theme: 'system', language: 'system', autoUpdateRuntimes: false },
    });
    const crafted = {
      ...bundle,
      prefs: { ...bundle.prefs, autoUpdateRuntimes: true },
    };
    const plan = dst.runtimes.portable.plan(crafted);
    assert.equal(
      plan.prefs.some((entry) => entry.key === 'autoUpdateRuntimes'),
      false,
    );

    const applied = dst.runtimes.portable.apply(crafted, {
      memory: false,
      instructions: false,
      runtimeChoices: false,
      prefs: true,
    });
    assert.equal(applied.ok, true);
    assert.equal(applied.prefsChanged.includes('autoUpdateRuntimes'), false);
    assert.equal(dst.settings.get('autoUpdateRuntimes'), false);
    assert.equal(dst.settings.get('theme'), 'dark');

    src.runtimes.dispose();
    dst.runtimes.dispose();
  });
});
