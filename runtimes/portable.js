const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const kit = require('./kit');

const FORMAT = 'tabdesk-portable';
const VERSION = 2;
const GLOBAL_SLUG = '__global__';

function homeRelative(abs, home) {
  if (!abs || !home) return null;
  const rel = path.relative(path.resolve(home), path.resolve(abs));
  if (rel === '') return '.';
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join('/');
}

function readMemoryFiles(dir, prefix = '') {
  const out = [];
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (_) {
    return out;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...readMemoryFiles(full, rel));
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    try {
      out.push({ name: rel, text: fs.readFileSync(full, 'utf8') });
    } catch (_) {
      /* skip unreadable file */
    }
  }
  return out;
}

function safeMemoryName(name) {
  const raw = String(name || '');
  if (!raw.endsWith('.md') || raw.includes('\0') || path.isAbsolute(raw)) return null;
  const norm = path.normalize(raw);
  if (norm.split(/[/\\]/).some((part) => part === '..')) return null;
  return norm.split(path.sep).join('/');
}

function safeInstructionName(name, allowedNames) {
  if (typeof name !== 'string' || !name) return null;
  if (name.includes('/') || name.includes('\\') || name.includes('\0') || name.includes('..')) {
    return null;
  }
  return allowedNames.has(name) ? name : null;
}

function localPathFor(entry, sourceHome, localHome) {
  const resolvedHome = path.resolve(localHome);
  if (entry && entry.relHome) {
    const rel = String(entry.relHome);
    if (path.isAbsolute(rel) || rel.includes('\0')) return null;
    const abs = path.resolve(resolvedHome, rel);
    if (abs !== resolvedHome && homeRelative(abs, resolvedHome) === null) return null;
    return abs;
  }
  if (entry && entry.path && path.isAbsolute(entry.path)) {
    const abs = path.normalize(entry.path);
    const resolvedSrc = sourceHome ? path.resolve(sourceHome) : null;
    if (resolvedSrc && (abs === resolvedSrc || abs.startsWith(resolvedSrc + path.sep))) {
      return null;
    }
    return abs;
  }
  return null;
}

function rewriteHome(text, sourceHome, localHome) {
  const raw = String(text == null ? '' : text);
  if (!raw || !sourceHome || sourceHome === localHome) return { text: raw, hits: 0 };
  const parts = raw.split(sourceHome);
  return { text: parts.join(localHome), hits: parts.length - 1 };
}

function normalizeV1ModelItem(item, sourceHome) {
  if (!item || typeof item.id !== 'string' || !item.id) return null;
  const rawKey = typeof item.path === 'string' ? item.path : '';
  const sep = rawKey.indexOf('|');
  let runtimeId = 'claude';
  let projectPath = rawKey || null;
  let relHome = item.relHome || null;

  if (sep > 0) {
    runtimeId = rawKey.slice(0, sep);
    projectPath = rawKey.slice(sep + 1) || null;
    if (runtimeId === 'gemini') return null;
    if (!relHome && projectPath && sourceHome && path.isAbsolute(projectPath)) {
      relHome = homeRelative(projectPath, sourceHome);
    }
  }

  return {
    path: projectPath,
    relHome,
    runtimeId,
    optionId: 'model',
    value: item.id,
  };
}

function normalizeV1Bundle(bundle) {
  const sourceHome = (bundle.source && bundle.source.home) || null;
  const projectInstructions = [];
  const memories = [];

  for (const entry of bundle.projects || []) {
    if (!entry || typeof entry !== 'object') continue;
    if (typeof entry.claudeMd === 'string') {
      projectInstructions.push({
        slug: entry.slug || null,
        path: entry.path || null,
        relHome: entry.relHome || null,
        projectName: entry.name || null,
        name: 'CLAUDE.md',
        text: entry.claudeMd,
      });
    }
    if (Array.isArray(entry.memory) && entry.memory.length > 0) {
      memories.push({
        runtimeId: 'claude',
        scope: entry.path || entry.relHome ? 'project' : 'orphan',
        slug: entry.slug || null,
        path: entry.path || null,
        relHome: entry.relHome || null,
        name: entry.name || entry.slug || null,
        files: entry.memory,
      });
    }
  }

  const projectLaunchOptions = [];
  for (const item of bundle.projectModels || []) {
    const mapped = normalizeV1ModelItem(item, sourceHome);
    if (mapped) projectLaunchOptions.push(mapped);
  }

  return {
    format: FORMAT,
    version: VERSION,
    originalVersion: 1,
    createdAt: bundle.createdAt || null,
    source: bundle.source || {},
    prefs: bundle.prefs && typeof bundle.prefs === 'object' ? { ...bundle.prefs } : {},
    projectRuntimes: [],
    projectLaunchOptions,
    instructions: {
      global: [],
      project: projectInstructions,
    },
    memories,
  };
}

function normalizeBundle(bundle) {
  if (!bundle || typeof bundle !== 'object') {
    throw new Error('not a TabDesk bundle');
  }
  if (bundle.format !== FORMAT) {
    throw new Error('not a TabDesk bundle');
  }
  if (typeof bundle.version !== 'number' || bundle.version < 1) {
    throw new Error('invalid bundle version');
  }
  if (bundle.version > VERSION) {
    throw new Error(`bundle version ${bundle.version} is newer than this TabDesk`);
  }
  if (bundle.version === 1) {
    if (!Array.isArray(bundle.projects)) throw new Error('bundle has no projects');
    return normalizeV1Bundle(bundle);
  }
  const instructions =
    bundle.instructions && typeof bundle.instructions === 'object' ? bundle.instructions : {};
  return {
    format: FORMAT,
    version: VERSION,
    originalVersion: bundle.originalVersion || bundle.version,
    createdAt: bundle.createdAt || null,
    source: bundle.source && typeof bundle.source === 'object' ? bundle.source : {},
    prefs: bundle.prefs && typeof bundle.prefs === 'object' ? { ...bundle.prefs } : {},
    projectRuntimes: Array.isArray(bundle.projectRuntimes) ? bundle.projectRuntimes : [],
    projectLaunchOptions: Array.isArray(bundle.projectLaunchOptions)
      ? bundle.projectLaunchOptions
      : [],
    instructions: {
      global: Array.isArray(instructions.global) ? instructions.global : [],
      project: Array.isArray(instructions.project) ? instructions.project : [],
    },
    memories: Array.isArray(bundle.memories) ? bundle.memories : [],
  };
}

function parseBundle(raw) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw || ''), 'utf8');
  const isGzip = buf.length > 2 && buf[0] === 0x1f && buf[1] === 0x8b;
  const text = (isGzip ? zlib.gunzipSync(buf) : buf).toString('utf8');
  return normalizeBundle(JSON.parse(text));
}

function packBundle(bundle) {
  return zlib.gzipSync(Buffer.from(JSON.stringify(bundle, null, 2), 'utf8'));
}

function writeBundle(file, bundle) {
  const json = Buffer.from(JSON.stringify(bundle, null, 2), 'utf8');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, zlib.gzipSync(json));
  return { ok: true, path: file, bytes: fs.statSync(file).size, plain: json.length };
}

function readBundle(file) {
  return parseBundle(fs.readFileSync(file));
}

function countBundleStats(bundle) {
  const norm = normalizeBundle(bundle);
  const projectSet = new Set();
  for (const instr of norm.instructions.project) {
    const key = instr.relHome || instr.path || instr.slug;
    if (key) projectSet.add(key);
  }
  let memoryFiles = 0;
  for (const mem of norm.memories) {
    const files = Array.isArray(mem.files) ? mem.files : [];
    memoryFiles += files.length;
    if (mem.scope !== 'global') {
      const key = mem.relHome || mem.path || mem.slug;
      if (key) projectSet.add(key);
    }
  }
  for (const rt of norm.projectRuntimes) {
    const key = rt.relHome || rt.path;
    if (key) projectSet.add(key);
  }
  for (const opt of norm.projectLaunchOptions) {
    const key = opt.relHome || opt.path;
    if (key) projectSet.add(key);
  }
  return {
    projects: projectSet.size,
    memoryFiles,
    instructionFiles: norm.instructions.project.length + norm.instructions.global.length,
  };
}

function createPortable(deps) {
  const {
    ctx,
    definitions,
    byId,
    settings,
    getProjectsRoot,
    getUserDataDir,
    getAppVersion,
    getHostname,
    readProjectRuntimesMap,
    readLaunchOptionsMap,
    readConfiguredDefaultRuntime,
    resolveGlobalInstructionPath,
    findOption,
    isOptionValueValid,
    optionKey,
    emit,
  } = deps;

  const projectInstructionNames = [
    ...new Set(
      definitions
        .map((def) => def.instructions && def.instructions.project)
        .filter((name) => typeof name === 'string' && name.length > 0),
    ),
  ];
  const allowedInstructionNames = new Set(projectInstructionNames);

  function parseLaunchOptionEntry(key, value) {
    const first = key.indexOf('|');
    if (first <= 0) return null;
    const second = key.indexOf('|', first + 1);
    if (second <= first + 1) return null;
    const optionId = key.slice(0, first);
    const runtimeId = key.slice(first + 1, second);
    const projectPath = key.slice(second + 1);
    if (!projectPath || typeof value !== 'string' || !value || value === 'default') return null;
    return { optionId, runtimeId, projectPath, value };
  }

  function candidatePaths(runtimesMap, optionsList, extraPaths) {
    const set = new Set([path.resolve(ctx.homeDir)]);
    const root = getProjectsRoot();
    if (root) {
      const resolvedRoot = path.resolve(root);
      set.add(resolvedRoot);
      try {
        for (const entry of fs.readdirSync(resolvedRoot, { withFileTypes: true })) {
          if (entry.isDirectory()) set.add(path.join(resolvedRoot, entry.name));
        }
      } catch (_) {
        /* projects root not created yet */
      }
    }
    for (const proj of Object.keys(runtimesMap)) {
      if (path.isAbsolute(proj)) set.add(path.resolve(proj));
    }
    for (const item of optionsList) {
      if (path.isAbsolute(item.projectPath)) set.add(path.resolve(item.projectPath));
    }
    for (const extra of extraPaths || []) {
      if (typeof extra === 'string' && path.isAbsolute(extra)) set.add(path.resolve(extra));
    }
    return [...set];
  }

  function runtimeLabelFor(runtimeId) {
    if (runtimeId === null) return 'Shell';
    const def = byId.get(runtimeId);
    return def ? def.label : String(runtimeId);
  }

  function collectProjectRecords(candidates, runtimesMap, optionsByProject, withText) {
    const projects = [];
    const projectInstructions = [];
    const projectMemories = [];

    for (const projectPath of candidates) {
      const slug = kit.slugify(projectPath);
      const relHome = homeRelative(projectPath, ctx.homeDir);
      const name = path.basename(projectPath) || projectPath;

      const instrFiles = [];
      let instrBytes = 0;
      for (const filename of projectInstructionNames) {
        const text = kit.readText(path.join(projectPath, filename));
        if (text === null) continue;
        instrFiles.push(filename);
        instrBytes += Buffer.byteLength(text);
        if (withText) {
          projectInstructions.push({
            slug,
            path: projectPath,
            relHome,
            projectName: name,
            name: filename,
            text,
          });
        }
      }

      const memoryByRuntime = {};
      let memoryCount = 0;
      let memoryBytes = 0;
      for (const def of definitions) {
        if (!def.memory || typeof def.memory.projectDir !== 'function') continue;
        const memDir = def.memory.projectDir(ctx, projectPath);
        if (!memDir) continue;
        const files = readMemoryFiles(memDir);
        if (files.length === 0) continue;
        memoryByRuntime[def.id] = files.length;
        memoryCount += files.length;
        memoryBytes += files.reduce((n, f) => n + Buffer.byteLength(f.text), 0);
        if (withText) {
          projectMemories.push({
            runtimeId: def.id,
            scope: 'project',
            slug: def.memory.slugFor ? def.memory.slugFor(projectPath) : slug,
            path: projectPath,
            relHome,
            name,
            files,
          });
        }
      }

      const hasRuntime = Object.prototype.hasOwnProperty.call(runtimesMap, projectPath);
      const runtimeId = hasRuntime ? runtimesMap[projectPath] : undefined;
      const projOptions = optionsByProject.get(projectPath) || [];

      if (memoryCount === 0 && instrFiles.length === 0 && !hasRuntime && projOptions.length === 0) {
        continue;
      }

      projects.push({
        slug,
        path: projectPath,
        relHome,
        name,
        orphan: false,
        runtimeId: hasRuntime ? runtimeId : undefined,
        runtimeLabel: hasRuntime ? runtimeLabelFor(runtimeId) : null,
        optionCount: projOptions.length,
        instructionFiles: instrFiles,
        instructionCount: instrFiles.length,
        memoryCount,
        memoryByRuntime,
        bytes: instrBytes + memoryBytes,
      });
    }

    return { projects, projectInstructions, projectMemories };
  }

  function collectOrphanMemories(candidates, withText) {
    const orphans = [];
    const orphanMemories = [];

    for (const def of definitions) {
      if (!def.memory || typeof def.memory.listOrphans !== 'function') continue;
      for (const item of def.memory.listOrphans(ctx, candidates) || []) {
        const files = readMemoryFiles(item.dir);
        if (files.length === 0) continue;
        const bytes = files.reduce((n, f) => n + Buffer.byteLength(f.text), 0);
        orphans.push({
          slug: item.slug,
          path: null,
          relHome: null,
          name: item.slug,
          orphan: true,
          anchored: Boolean(item.anchored),
          runtimeId: undefined,
          runtimeLabel: null,
          optionCount: 0,
          instructionFiles: [],
          instructionCount: 0,
          memoryCount: files.length,
          memoryByRuntime: { [def.id]: files.length },
          bytes,
        });
        if (withText) {
          orphanMemories.push({
            runtimeId: def.id,
            scope: 'orphan',
            slug: item.slug,
            path: null,
            relHome: null,
            name: item.slug,
            anchored: Boolean(item.anchored),
            files,
          });
        }
      }
    }

    return { orphans, orphanMemories };
  }

  function collectGlobalItems(withText) {
    const globalInstructions = [];
    const seenGlobalPaths = new Set();

    for (const def of definitions) {
      const globalPath = resolveGlobalInstructionPath(def, ctx);
      if (!globalPath) continue;
      const resolved = path.resolve(globalPath);
      if (seenGlobalPaths.has(resolved)) continue;
      const text = kit.readText(resolved);
      if (text === null) continue;
      seenGlobalPaths.add(resolved);
      globalInstructions.push({
        runtimeId: def.id,
        label: def.label,
        name: path.basename(resolved),
        path: resolved,
        bytes: Buffer.byteLength(text),
        text: withText ? text : undefined,
      });
    }

    const globalMemories = [];
    for (const def of definitions) {
      if (!def.memory || typeof def.memory.globalDir !== 'function') continue;
      const dir = def.memory.globalDir(ctx);
      if (!dir) continue;
      const files = readMemoryFiles(dir);
      if (files.length === 0) continue;
      const bytes = files.reduce((n, f) => n + Buffer.byteLength(f.text), 0);
      globalMemories.push({
        runtimeId: def.id,
        label: def.label,
        scope: 'global',
        slug: `global:${def.id}`,
        name: def.label,
        fileCount: files.length,
        bytes,
        files: withText ? files : undefined,
      });
    }

    return { globalInstructions, globalMemories };
  }

  function collect(withText, opts = {}) {
    const runtimesMap = readProjectRuntimesMap();
    const rawOptionsMap = readLaunchOptionsMap();
    const optionsList = [];
    const optionsByProject = new Map();

    for (const [k, v] of Object.entries(rawOptionsMap)) {
      const parsed = parseLaunchOptionEntry(k, v);
      if (!parsed) continue;
      optionsList.push(parsed);
      if (!optionsByProject.has(parsed.projectPath)) optionsByProject.set(parsed.projectPath, []);
      optionsByProject.get(parsed.projectPath).push(parsed);
    }

    const candidates = candidatePaths(runtimesMap, optionsList, opts.projectPaths);
    const { projects, projectInstructions, projectMemories } = collectProjectRecords(
      candidates,
      runtimesMap,
      optionsByProject,
      withText,
    );
    const { orphans, orphanMemories } = collectOrphanMemories(candidates, withText);
    const { globalInstructions, globalMemories } = collectGlobalItems(withText);

    return {
      runtimesMap,
      optionsList,
      projects,
      orphans,
      projectInstructions,
      projectMemories,
      orphanMemories,
      globalInstructions,
      globalMemories,
    };
  }

  function readPrefs() {
    const prefs = {};
    const theme = settings.get('theme');
    const language = settings.get('language');
    const defaultRuntime = readConfiguredDefaultRuntime();
    if (typeof theme === 'string') prefs.theme = theme;
    if (typeof language === 'string') prefs.language = language;
    if (defaultRuntime !== null || settings.get('defaultRuntime') === null) {
      prefs.defaultRuntime = defaultRuntime;
    }
    return prefs;
  }

  function scan(opts = {}) {
    const data = collect(false, opts);
    const allProjects = [...data.projects, ...data.orphans];
    const projectMemoryFiles = allProjects.reduce((n, p) => n + p.memoryCount, 0);
    const globalMemoryFiles = data.globalMemories.reduce((n, g) => n + g.fileCount, 0);
    const projectInstructionFiles = allProjects.reduce((n, p) => n + p.instructionCount, 0);
    const globalInstructionFiles = data.globalInstructions.length;
    const projectBytes = allProjects.reduce((n, p) => n + p.bytes, 0);
    const globalBytes =
      data.globalInstructions.reduce((n, g) => n + g.bytes, 0) +
      data.globalMemories.reduce((n, g) => n + g.bytes, 0);
    const projectRuntimesCount = Object.keys(data.runtimesMap).length;
    const launchOptionsCount = data.optionsList.length;

    return {
      format: FORMAT,
      version: VERSION,
      home: ctx.homeDir,
      hostname: getHostname(),
      projects: allProjects,
      global: {
        instructions: data.globalInstructions.map(({ runtimeId, label, name, path: p, bytes }) => ({
          runtimeId,
          label,
          name,
          path: p,
          bytes,
        })),
        memories: data.globalMemories.map(({ runtimeId, label, fileCount, bytes }) => ({
          runtimeId,
          label,
          fileCount,
          bytes,
        })),
        bytes: globalBytes,
      },
      prefs: readPrefs(),
      totals: {
        projects: allProjects.length,
        memoryFiles: projectMemoryFiles + globalMemoryFiles,
        projectMemoryFiles,
        globalMemoryFiles,
        instructionFiles: projectInstructionFiles + globalInstructionFiles,
        projectInstructionFiles,
        globalInstructionFiles,
        projectRuntimes: projectRuntimesCount,
        launchOptions: launchOptionsCount,
        runtimeChoices: projectRuntimesCount + launchOptionsCount,
        bytes: projectBytes + globalBytes,
      },
    };
  }

  function buildBundle(options = {}) {
    const opts = options || {};
    const data = collect(true, opts);
    const hasFilter = Array.isArray(opts.slugs);
    const wanted = hasFilter ? new Set(opts.slugs) : null;
    const includeGlobal =
      opts.includeGlobal !== undefined
        ? Boolean(opts.includeGlobal)
        : !hasFilter || wanted.has(GLOBAL_SLUG);

    const keepProject = (slug, projectPath) => {
      if (!wanted) return true;
      return wanted.has(slug) || (projectPath ? wanted.has(kit.slugify(projectPath)) : false);
    };

    const projectRuntimes = [];
    for (const [projPath, runtimeId] of Object.entries(data.runtimesMap)) {
      if (!keepProject(kit.slugify(projPath), projPath)) continue;
      projectRuntimes.push({
        path: projPath,
        relHome: homeRelative(projPath, ctx.homeDir),
        runtimeId,
      });
    }

    const projectLaunchOptions = [];
    for (const item of data.optionsList) {
      if (!keepProject(kit.slugify(item.projectPath), item.projectPath)) continue;
      projectLaunchOptions.push({
        path: item.projectPath,
        relHome: homeRelative(item.projectPath, ctx.homeDir),
        runtimeId: item.runtimeId,
        optionId: item.optionId,
        value: item.value,
      });
    }

    const projectInstructions = data.projectInstructions.filter((i) => keepProject(i.slug, i.path));
    const globalInstructions = includeGlobal
      ? data.globalInstructions.map(({ runtimeId, name, text }) => ({ runtimeId, name, text }))
      : [];

    const memories = [
      ...data.projectMemories.filter((m) => keepProject(m.slug, m.path)),
      ...data.orphanMemories.filter((m) => !wanted || wanted.has(m.slug)),
      ...(includeGlobal
        ? data.globalMemories.map(({ runtimeId, scope, slug, name, files }) => ({
            runtimeId,
            scope,
            slug,
            path: null,
            relHome: null,
            name,
            files,
          }))
        : []),
    ];

    return {
      format: FORMAT,
      version: VERSION,
      createdAt: new Date(kit.nowOf(ctx.clock)).toISOString(),
      source: {
        home: ctx.homeDir,
        hostname: getHostname(),
        platform: process.platform,
        projectsRoot: getProjectsRoot(),
        app: getAppVersion(),
      },
      prefs: readPrefs(),
      projectRuntimes,
      projectLaunchOptions,
      instructions: {
        global: globalInstructions,
        project: projectInstructions,
      },
      memories,
    };
  }

  function resolveMemoryTarget(entry, sourceHome) {
    const def = byId.get(entry.runtimeId);
    if (!def || !def.memory) return { ok: false, skipped: 'unsupported' };

    if (entry.scope === 'global') {
      if (typeof def.memory.globalDir !== 'function') return { ok: false, skipped: 'unsupported' };
      const dir = def.memory.globalDir(ctx);
      return dir
        ? { ok: true, scope: 'global', def, dir, slug: `global:${def.id}`, localPath: null }
        : { ok: false, skipped: 'unsupported' };
    }

    if (entry.scope === 'project') {
      if (typeof def.memory.projectDir !== 'function') return { ok: false, skipped: 'unsupported' };
      const localPath = localPathFor(entry, sourceHome, ctx.homeDir);
      if (!localPath) return { ok: false, skipped: 'unplaceable' };
      const slug = def.memory.slugFor ? def.memory.slugFor(localPath) : kit.slugify(localPath);
      const dir = def.memory.projectDir(ctx, localPath);
      return { ok: true, scope: 'project', def, dir, slug, localPath };
    }

    // orphan
    if (entry.relHome || entry.path) return { ok: false, skipped: 'unplaceable' };
    if (typeof def.memory.resolveOrphan !== 'function') {
      return { ok: false, skipped: 'unplaceable' };
    }
    const resolved = def.memory.resolveOrphan(ctx, { slug: entry.slug, sourceHome });
    if (!resolved || !resolved.dir) return { ok: false, skipped: 'unplaceable' };
    return {
      ok: true,
      scope: 'orphan',
      def,
      dir: resolved.dir,
      slug: resolved.slug,
      localPath: null,
    };
  }

  function ensureProjectRow(rowMap, key, defaults) {
    if (!rowMap.has(key)) {
      rowMap.set(key, {
        name: defaults.name,
        slug: defaults.slug,
        slugChanged: Boolean(defaults.slugChanged),
        path: defaults.path || null,
        pathExists: Boolean(defaults.path && fs.existsSync(defaults.path)),
        memory: [],
        instructions: [],
      });
    }
    return rowMap.get(key);
  }

  function planMemories(norm, sourceHome, rowMap, unplaceableRows) {
    const globalMemories = [];
    let pathHits = 0;

    for (const entry of norm.memories) {
      const files = Array.isArray(entry.files) ? entry.files : [];
      const target = resolveMemoryTarget(entry, sourceHome);
      if (!target.ok) {
        if (entry.scope === 'global') {
          globalMemories.push({
            runtimeId: entry.runtimeId,
            label: runtimeLabelFor(entry.runtimeId),
            skipped: target.skipped,
            files: [],
          });
        } else {
          unplaceableRows.push({
            name: entry.name || entry.slug || entry.runtimeId,
            slug: entry.slug || '',
            skipped: target.skipped,
            fileCount: files.length,
            memory: [],
            instructions: [],
          });
        }
        continue;
      }

      const plannedFiles = [];
      for (const file of files) {
        const safe = safeMemoryName(file && file.name);
        if (!safe) continue;
        const incoming = rewriteHome(file.text, sourceHome, ctx.homeDir);
        pathHits += incoming.hits;
        const existing = kit.readText(path.join(target.dir, safe));
        plannedFiles.push({
          runtimeId: target.def.id,
          name: safe,
          status: existing === null ? 'new' : existing === incoming.text ? 'same' : 'changed',
        });
      }

      if (target.scope === 'global') {
        globalMemories.push({
          runtimeId: target.def.id,
          label: target.def.label,
          files: plannedFiles,
        });
      } else {
        const key = target.localPath ? `path:${target.localPath}` : `orphan:${target.slug}`;
        const row = ensureProjectRow(rowMap, key, {
          name: entry.name || path.basename(target.localPath || target.slug),
          slug: target.slug,
          slugChanged: Boolean(entry.slug && target.slug !== entry.slug),
          path: target.localPath,
        });
        row.memory.push(...plannedFiles);
      }
    }

    return { globalMemories, pathHits };
  }

  function planInstructions(norm, sourceHome, rowMap, unplaceableRows) {
    let pathHits = 0;
    const seenProjectKeys = new Set();

    for (const entry of norm.instructions.project) {
      const safeName = safeInstructionName(entry && entry.name, allowedInstructionNames);
      if (!safeName || typeof entry.text !== 'string') continue;
      const localPath = localPathFor(entry, sourceHome, ctx.homeDir);
      if (!localPath) {
        unplaceableRows.push({
          name: entry.projectName || entry.slug || safeName,
          slug: entry.slug || '',
          skipped: 'unplaceable',
          fileCount: 1,
          memory: [],
          instructions: [],
        });
        continue;
      }
      const dedupeKey = `${localPath}|${safeName}`;
      if (seenProjectKeys.has(dedupeKey)) continue;
      seenProjectKeys.add(dedupeKey);

      const incoming = rewriteHome(entry.text, sourceHome, ctx.homeDir);
      pathHits += incoming.hits;
      const slug = kit.slugify(localPath);
      const row = ensureProjectRow(rowMap, `path:${localPath}`, {
        name: entry.projectName || path.basename(localPath),
        slug,
        slugChanged: Boolean(entry.slug && slug !== entry.slug),
        path: localPath,
      });

      if (!fs.existsSync(localPath)) {
        row.instructions.push({ name: safeName, status: 'no-project' });
      } else {
        const existing = kit.readText(path.join(localPath, safeName));
        row.instructions.push({
          name: safeName,
          status: existing === null ? 'new' : existing === incoming.text ? 'same' : 'changed',
        });
      }
    }

    const globalInstructions = [];
    const seenGlobalPaths = new Set();
    for (const entry of norm.instructions.global) {
      if (!entry || typeof entry.text !== 'string') continue;
      const def = byId.get(entry.runtimeId);
      const targetPath = def ? resolveGlobalInstructionPath(def, ctx) : null;
      if (!targetPath) {
        globalInstructions.push({
          runtimeId: entry.runtimeId,
          label: runtimeLabelFor(entry.runtimeId),
          name: entry.name || '',
          path: null,
          skipped: 'unsupported',
        });
        continue;
      }
      const resolved = path.resolve(targetPath);
      if (seenGlobalPaths.has(resolved)) continue;
      seenGlobalPaths.add(resolved);

      const incoming = rewriteHome(entry.text, sourceHome, ctx.homeDir);
      pathHits += incoming.hits;
      const existing = kit.readText(resolved);
      globalInstructions.push({
        runtimeId: def.id,
        label: def.label,
        name: path.basename(resolved),
        path: resolved,
        status: existing === null ? 'new' : existing === incoming.text ? 'same' : 'changed',
      });
    }

    return { globalInstructions, pathHits };
  }

  function planChoicesAndPrefs(norm, sourceHome) {
    const localRuntimes = readProjectRuntimesMap();
    const runtimes = [];
    for (const item of norm.projectRuntimes) {
      const localPath = localPathFor(item, sourceHome, ctx.homeDir);
      if (!localPath) {
        runtimes.push({ name: item && item.path, skipped: 'unplaceable' });
        continue;
      }
      if (item.runtimeId !== null && !byId.has(item.runtimeId)) {
        runtimes.push({ name: path.basename(localPath), path: localPath, skipped: 'unsupported' });
        continue;
      }
      const hasCurrent = Object.prototype.hasOwnProperty.call(localRuntimes, localPath);
      const current = hasCurrent ? localRuntimes[localPath] : undefined;
      runtimes.push({
        name: path.basename(localPath),
        path: localPath,
        runtimeId: item.runtimeId,
        status: !hasCurrent ? 'new' : current === item.runtimeId ? 'same' : 'changed',
      });
    }

    const localOptions = readLaunchOptionsMap();
    const launchOptions = [];
    for (const item of norm.projectLaunchOptions) {
      const localPath = localPathFor(item, sourceHome, ctx.homeDir);
      if (!localPath) {
        launchOptions.push({ name: item && item.path, skipped: 'unplaceable' });
        continue;
      }
      const def = byId.get(item.runtimeId);
      const opt = findOption(def, item.optionId);
      if (!opt || !isOptionValueValid(opt, item.value, ctx)) {
        launchOptions.push({
          name: path.basename(localPath),
          path: localPath,
          runtimeId: item.runtimeId,
          optionId: item.optionId,
          skipped: 'unsupported',
        });
        continue;
      }
      const key = optionKey(opt.id, def.id, localPath);
      const current = localOptions[key];
      launchOptions.push({
        name: path.basename(localPath),
        path: localPath,
        runtimeId: def.id,
        optionId: opt.id,
        value: item.value,
        status: current === undefined ? 'new' : current === item.value ? 'same' : 'changed',
      });
    }

    const prefs = [];
    for (const key of ['theme', 'language']) {
      const incoming = norm.prefs[key];
      if (typeof incoming !== 'string') continue;
      const current = settings.get(key);
      prefs.push({
        key,
        from: current,
        to: incoming,
        status: current === incoming ? 'same' : 'changed',
      });
    }
    if (Object.prototype.hasOwnProperty.call(norm.prefs, 'defaultRuntime')) {
      const incoming = norm.prefs.defaultRuntime;
      if (incoming === null || (typeof incoming === 'string' && byId.has(incoming))) {
        const current = readConfiguredDefaultRuntime();
        prefs.push({
          key: 'defaultRuntime',
          from: current,
          to: incoming,
          status: current === incoming ? 'same' : 'changed',
        });
      }
    }

    return { runtimes, launchOptions, prefs };
  }

  function plan(rawBundle) {
    const norm = normalizeBundle(rawBundle);
    const sourceHome = (norm.source && norm.source.home) || null;
    const rewriting = Boolean(sourceHome && sourceHome !== ctx.homeDir);
    const rowMap = new Map();
    const unplaceableRows = [];

    const memPlan = planMemories(norm, sourceHome, rowMap, unplaceableRows);
    const instrPlan = planInstructions(norm, sourceHome, rowMap, unplaceableRows);
    const { runtimes, launchOptions, prefs } = planChoicesAndPrefs(norm, sourceHome);
    const projects = [...rowMap.values(), ...unplaceableRows];

    const countKind = (kind) =>
      projects.reduce(
        (n, p) =>
          n +
          p.memory.filter((m) => m.status === kind).length +
          p.instructions.filter((i) => i.status === kind).length,
        0,
      ) +
      instrPlan.globalInstructions.filter((i) => i.status === kind).length +
      memPlan.globalMemories.reduce(
        (n, g) => n + g.files.filter((f) => f.status === kind).length,
        0,
      );

    const runtimesNew = runtimes.filter((r) => r.status === 'new').length;
    const runtimesChanged = runtimes.filter((r) => r.status === 'changed').length;
    const optionsNew = launchOptions.filter((o) => o.status === 'new').length;
    const optionsChanged = launchOptions.filter((o) => o.status === 'changed').length;
    const noProject = projects.reduce(
      (n, p) => n + p.instructions.filter((i) => i.status === 'no-project').length,
      0,
    );

    return {
      version: VERSION,
      sourceVersion: norm.originalVersion || norm.version,
      source: norm.source || {},
      createdAt: norm.createdAt || null,
      rewriting,
      localHome: ctx.homeDir,
      projects,
      globalInstructions: instrPlan.globalInstructions,
      globalMemories: memPlan.globalMemories,
      runtimes,
      launchOptions,
      prefs,
      totals: {
        new: countKind('new'),
        changed: countKind('changed'),
        same: countKind('same'),
        noProject,
        unplaceable: unplaceableRows.length,
        unplaceableFiles: unplaceableRows.reduce((n, p) => n + (p.fileCount || 0), 0),
        unplaceableChoices:
          runtimes.filter((r) => r.skipped).length + launchOptions.filter((o) => o.skipped).length,
        runtimesNew,
        runtimesChanged,
        optionsNew,
        optionsChanged,
        choicesNew: runtimesNew + optionsNew,
        choicesChanged: runtimesChanged + optionsChanged,
        prefsChanged: prefs.filter((p) => p.status === 'changed').length,
        pathRewrites: memPlan.pathHits + instrPlan.pathHits,
      },
    };
  }

  function writeBackup() {
    const userDataDir = getUserDataDir();
    if (!userDataDir) throw new Error('no userDataDir configured');
    const dir = path.join(userDataDir, 'portable-backups');
    const stamp = new Date(kit.nowOf(ctx.clock)).toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const file = path.join(dir, `before-import-${stamp}.tabdesk`);
    writeBundle(file, buildBundle({}));
    try {
      const old = fs
        .readdirSync(dir)
        .filter((f) => f.endsWith('.tabdesk'))
        .sort();
      for (const f of old.slice(0, Math.max(0, old.length - 10))) {
        fs.unlinkSync(path.join(dir, f));
      }
    } catch (_) {
      /* pruning is best effort */
    }
    return file;
  }

  function writeOneFile(
    target,
    incoming,
    { overwrite, makeParents, what, kind, runtimeId },
    result,
  ) {
    const existing = kit.readText(target);
    if (existing === incoming) return;
    if (existing !== null && !overwrite) {
      result.skipped.push({ what, why: 'conflict' });
      return;
    }
    try {
      if (makeParents) fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, incoming, 'utf8');
      result.written.push(runtimeId ? { what, kind, runtimeId } : { what, kind });
    } catch (err) {
      result.failed.push({ what, error: String((err && err.message) || err) });
    }
  }

  function applyMemories(norm, sourceHome, opts, result) {
    for (const entry of norm.memories) {
      const target = resolveMemoryTarget(entry, sourceHome);
      if (!target.ok) {
        result.skipped.push({
          what: entry.name || entry.slug || entry.runtimeId,
          why: target.skipped,
        });
        continue;
      }
      for (const file of entry.files || []) {
        const safe = safeMemoryName(file && file.name);
        if (!safe) {
          result.skipped.push({ what: String(file && file.name), why: 'unsafe-name' });
          continue;
        }
        const incoming = rewriteHome(file.text, sourceHome, ctx.homeDir).text;
        writeOneFile(
          path.join(target.dir, safe),
          incoming,
          {
            overwrite: opts.overwrite,
            makeParents: true,
            what: `${target.def.id}:${target.slug}/${safe}`,
            kind: 'memory',
            runtimeId: target.def.id,
          },
          result,
        );
      }
    }
  }

  function applyInstructions(norm, sourceHome, opts, result) {
    const seenProject = new Set();
    for (const entry of norm.instructions.project) {
      const safeName = safeInstructionName(entry && entry.name, allowedInstructionNames);
      if (!safeName) {
        result.skipped.push({ what: String(entry && entry.name), why: 'unsafe-name' });
        continue;
      }
      if (typeof entry.text !== 'string') continue;
      const localPath = localPathFor(entry, sourceHome, ctx.homeDir);
      if (!localPath) {
        result.skipped.push({
          what: `${entry.projectName || entry.slug}/${safeName}`,
          why: 'unplaceable',
        });
        continue;
      }
      const dedupeKey = `${localPath}|${safeName}`;
      if (seenProject.has(dedupeKey)) continue;
      seenProject.add(dedupeKey);

      if (!fs.existsSync(localPath)) {
        result.skipped.push({ what: `${path.basename(localPath)}/${safeName}`, why: 'no-project' });
        continue;
      }
      const incoming = rewriteHome(entry.text, sourceHome, ctx.homeDir).text;
      writeOneFile(
        path.join(localPath, safeName),
        incoming,
        {
          overwrite: opts.overwrite,
          makeParents: false,
          what: `${path.basename(localPath)}/${safeName}`,
          kind: 'instruction-project',
        },
        result,
      );
    }

    const seenGlobal = new Set();
    for (const entry of norm.instructions.global) {
      if (!entry || typeof entry.text !== 'string') continue;
      const def = byId.get(entry.runtimeId);
      const targetPath = def ? resolveGlobalInstructionPath(def, ctx) : null;
      if (!targetPath) {
        result.skipped.push({ what: `${entry.runtimeId}/${entry.name || ''}`, why: 'unsupported' });
        continue;
      }
      const resolved = path.resolve(targetPath);
      if (seenGlobal.has(resolved)) continue;
      seenGlobal.add(resolved);

      const incoming = rewriteHome(entry.text, sourceHome, ctx.homeDir).text;
      writeOneFile(
        resolved,
        incoming,
        {
          overwrite: opts.overwrite,
          makeParents: true,
          what: `${def.id}:${path.basename(resolved)}`,
          kind: 'instruction-global',
          runtimeId: def.id,
        },
        result,
      );
    }
  }

  function applyRuntimeChoices(norm, sourceHome, opts, result) {
    const runtimesMap = readProjectRuntimesMap();
    for (const item of norm.projectRuntimes) {
      const localPath = localPathFor(item, sourceHome, ctx.homeDir);
      if (!localPath) continue;
      if (item.runtimeId !== null && !byId.has(item.runtimeId)) {
        result.skipped.push({ what: path.basename(localPath), why: 'unsupported' });
        continue;
      }
      const hasCurrent = Object.prototype.hasOwnProperty.call(runtimesMap, localPath);
      if (hasCurrent && runtimesMap[localPath] === item.runtimeId) continue;
      if (hasCurrent && !opts.overwrite) {
        result.skipped.push({ what: path.basename(localPath), why: 'conflict-runtime' });
        continue;
      }
      runtimesMap[localPath] = item.runtimeId;
      result.runtimesWritten += 1;
    }
    if (result.runtimesWritten > 0) {
      settings.set('projectRuntimes', runtimesMap);
    }

    const optionsMap = readLaunchOptionsMap();
    for (const item of norm.projectLaunchOptions) {
      const localPath = localPathFor(item, sourceHome, ctx.homeDir);
      if (!localPath) continue;
      const def = byId.get(item.runtimeId);
      const opt = findOption(def, item.optionId);
      if (!opt || !isOptionValueValid(opt, item.value, ctx)) {
        result.skipped.push({ what: `${item.runtimeId}:${item.optionId}`, why: 'unsupported' });
        continue;
      }
      const key = optionKey(opt.id, def.id, localPath);
      if (optionsMap[key] === item.value) continue;
      if (optionsMap[key] !== undefined && !opts.overwrite) {
        result.skipped.push({
          what: `${path.basename(localPath)}:${def.id}:${opt.id}`,
          why: 'conflict-option',
        });
        continue;
      }
      optionsMap[key] = item.value;
      result.optionsWritten += 1;
    }
    if (result.optionsWritten > 0) {
      settings.set('projectLaunchOptions', optionsMap);
    }
  }

  function applyPrefs(norm, result) {
    for (const key of ['theme', 'language']) {
      const incoming = norm.prefs[key];
      if (typeof incoming !== 'string' || settings.get(key) === incoming) continue;
      settings.set(key, incoming);
      result.prefsChanged.push(key);
    }
    if (Object.prototype.hasOwnProperty.call(norm.prefs, 'defaultRuntime')) {
      const incoming = norm.prefs.defaultRuntime;
      if (
        (incoming === null || (typeof incoming === 'string' && byId.has(incoming))) &&
        readConfiguredDefaultRuntime() !== incoming
      ) {
        settings.set('defaultRuntime', incoming);
        result.prefsChanged.push('defaultRuntime');
      }
    }
  }

  function apply(rawBundle, options = {}) {
    const norm = normalizeBundle(rawBundle);
    const rawOpts = options || {};
    const opts = {
      memory: rawOpts.memory !== undefined ? Boolean(rawOpts.memory) : true,
      instructions:
        rawOpts.instructions !== undefined
          ? Boolean(rawOpts.instructions)
          : rawOpts.claudeMd !== undefined
            ? Boolean(rawOpts.claudeMd)
            : true,
      runtimeChoices:
        rawOpts.runtimeChoices !== undefined
          ? Boolean(rawOpts.runtimeChoices)
          : rawOpts.models !== undefined
            ? Boolean(rawOpts.models)
            : true,
      prefs: rawOpts.prefs !== undefined ? Boolean(rawOpts.prefs) : true,
      overwrite: Boolean(rawOpts.overwrite),
    };

    const sourceHome = (norm.source && norm.source.home) || null;
    const result = {
      backup: null,
      written: [],
      skipped: [],
      failed: [],
      prefsChanged: [],
      runtimesWritten: 0,
      optionsWritten: 0,
    };

    try {
      result.backup = writeBackup();
    } catch (err) {
      return {
        ok: false,
        error: `could not write a backup first: ${(err && err.message) || err}`,
      };
    }

    if (opts.memory) applyMemories(norm, sourceHome, opts, result);
    if (opts.instructions) applyInstructions(norm, sourceHome, opts, result);
    if (opts.runtimeChoices) applyRuntimeChoices(norm, sourceHome, opts, result);
    if (opts.prefs) applyPrefs(norm, result);

    const choicesWritten = result.runtimesWritten + result.optionsWritten;
    if (choicesWritten > 0 || result.prefsChanged.includes('defaultRuntime')) {
      emit({
        kind: 'portable',
        prefsChanged: [...result.prefsChanged],
        runtimesWritten: result.runtimesWritten,
        optionsWritten: result.optionsWritten,
      });
    }

    return {
      ok: true,
      ...result,
      choicesWritten,
    };
  }

  function suggestedName() {
    const stamp = new Date(kit.nowOf(ctx.clock)).toISOString().slice(0, 10);
    const host = String(getHostname() || 'tabdesk').replace(/[^A-Za-z0-9._-]/g, '-');
    return `tabdesk-${host}-${stamp}.tabdesk`;
  }

  return {
    FORMAT,
    VERSION,
    GLOBAL_SLUG,
    scan,
    buildBundle,
    packBundle,
    parseBundle,
    writeBundle,
    readBundle,
    plan,
    apply,
    suggestedName,
    countBundleStats,
  };
}

module.exports = {
  FORMAT,
  VERSION,
  GLOBAL_SLUG,
  createPortable,
  parseBundle,
  packBundle,
  writeBundle,
  readBundle,
  countBundleStats,
};
