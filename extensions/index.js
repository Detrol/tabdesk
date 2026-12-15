const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const common = require('./common');
const { createAgentRuntimes } = require('../runtimes');

function enrichAgentDescriptor(agent, ext) {
  if (!agent || typeof agent !== 'object') return null;
  if (agent.id === 'shell' || agent.id === null) return null;
  const known =
    ext && typeof ext.descriptorById === 'function' ? ext.descriptorById(agent.id) : null;
  if (!known) return agent;
  return {
    ...known,
    ...agent,
    capabilities: agent.capabilities
      ? { ...known.capabilities, ...agent.capabilities }
      : known.capabilities,
    extensions: agent.extensions !== undefined ? agent.extensions : known.extensions,
  };
}

function createExtensions(options = {}) {
  const skills = options.skills || require('./skills');
  const plugins = options.plugins || require('./plugins');
  const providedRuntimes = options.runtimes || null;
  const home = options.home
    ? path.resolve(options.home)
    : providedRuntimes
      ? providedRuntimes.extensionContext().homeDir
      : path.resolve(os.homedir());
  const defaultRuntimes = providedRuntimes
    ? null
    : createAgentRuntimes({ homeDir: home, env: common.environment(home) });
  const activeRuntimes = providedRuntimes || defaultRuntimes;
  const getAgents = typeof options.getAgents === 'function' ? options.getAgents : null;
  const validProject = options.validProject || (() => false);
  const initialExt = activeRuntimes.extensionContext(options.home ? { home } : {});
  const run = options.run || common.runner(home, initialExt);
  const rpcByDriver = new Map();
  function rpcFor(driver, ext = initialExt) {
    if (options.rpc) return options.rpc;
    if (!driver || !driver.rpc) return null;
    const key = `${driver.id}:${driver.rpc.bin}:${driver.rpc.args.join('\0')}`;
    if (!rpcByDriver.has(key)) {
      rpcByDriver.set(
        key,
        common.stdioRpc(home, driver.rpc.bin, driver.rpc.args, ext, driver.rpc.label),
      );
    }
    return rpcByDriver.get(key);
  }
  const defaultRpcDriver = initialExt.drivers.find((d) => Boolean(d.rpc)) || null;
  const rpc = options.rpc || (defaultRpcDriver ? rpcFor(defaultRpcDriver, initialExt) : null);
  const sources = new Map();
  let pending = Promise.resolve();
  let queued = 0;

  function bundledRows(pluginRows) {
    return pluginRows.flatMap((plugin) =>
      (plugin.bundledSkills || []).flatMap((skill) => {
        try {
          const file = fs.realpathSync(skill.path);
          if (
            !plugin.path ||
            !common.inside(fs.realpathSync(plugin.path), file) ||
            !fs.statSync(file).isFile()
          )
            return [];
          return [
            {
              id: common.idFor('skill', `plugin:${plugin.id}:${file}`),
              kind: 'skill',
              name: skill.name,
              description: skill.description || '',
              path: file,
              scope: plugin.scope,
              source: 'plugin',
              pluginId: plugin.pluginId || plugin.name,
              parentId: plugin.id,
              editable: false,
              removable: false,
              agents: (plugin.agents || []).map((agent) => ({
                ...agent,
                toggle: false,
                reason: 'Managed by its parent plugin',
              })),
            },
          ];
        } catch (_) {
          return [];
        }
      }),
    );
  }

  async function context(args) {
    if (!args || typeof args !== 'object' || Array.isArray(args))
      throw new Error('Invalid request');
    const projectPath = args.projectPath || null;
    if (
      projectPath !== null &&
      (typeof projectPath !== 'string' ||
        !path.isAbsolute(projectPath) ||
        !(await validProject(projectPath)))
    ) {
      throw new Error('The project is no longer available');
    }
    const ext = activeRuntimes.extensionContext(options.home ? { home } : {});
    const agents = getAgents
      ? getAgents()
          .map((agent) => enrichAgentDescriptor(agent, ext))
          .filter(Boolean)
      : ext.installedAgents;
    if (
      args.agent !== undefined &&
      args.agent !== 'shared' &&
      !agents.some((agent) => agent.id === args.agent)
    )
      throw new Error('Agent is not installed');
    if (args.scope !== undefined && !['global', 'project'].includes(args.scope))
      throw new Error('Invalid scope');
    if (args.scope === 'project' && !projectPath) throw new Error('Choose a project first');
    return {
      home: ext.homeDir,
      env: ext.env,
      projectPath,
      agents,
      ext,
      run,
      rpc,
      rpcFor: (driver) => rpcFor(driver, ext),
      warnings: [],
    };
  }

  async function safe(operation) {
    try {
      return await operation();
    } catch (err) {
      return { ok: false, code: err.code || 'error', error: err.message || String(err) };
    }
  }

  function rememberSource(file) {
    const real = fs.realpathSync(file);
    const stat = fs.statSync(real);
    if (!stat.isDirectory()) throw new Error('Choose a package directory');
    const source = `local-${crypto.randomBytes(16).toString('hex')}`;
    if (sources.size >= 32) sources.delete(sources.keys().next().value);
    sources.set(source, {
      file: real,
      dev: stat.dev,
      ino: stat.ino,
      expires: Date.now() + 3600000,
    });
    return { ok: true, source, label: path.basename(real) };
  }

  function sourceFor(args) {
    if (!['preview', 'install'].includes(args.operation)) return args;
    if (
      typeof args.source !== 'string' ||
      !args.source ||
      args.source.length > 2048 ||
      /[\0\r\n]/.test(args.source)
    )
      throw new Error('Invalid package source');
    const selected = sources.get(args.source);
    if (selected) {
      const stat = fs.statSync(selected.file);
      if (
        Date.now() > selected.expires ||
        !stat.isDirectory() ||
        stat.dev !== selected.dev ||
        stat.ino !== selected.ino ||
        fs.realpathSync(selected.file) !== selected.file
      ) {
        sources.delete(args.source);
        throw new Error('The selected package directory changed. Choose it again.');
      }
      return { ...args, source: selected.file };
    }
    if (args.kind === 'skill') {
      let url;
      try {
        url = new URL(args.source);
      } catch (_) {
        throw new Error('Choose a local directory or enter an HTTPS Git URL');
      }
      if (url.protocol !== 'https:' || url.username || url.password)
        throw new Error('Use an HTTPS Git URL without credentials');
    } else if (
      args.source.startsWith('-') ||
      args.source.startsWith('/') ||
      args.source.startsWith('.') ||
      args.source.startsWith('local-')
    ) {
      throw new Error('Choose a local directory or a native plugin selector');
    }
    return args;
  }

  async function dispatch(operation, args = {}) {
    return safe(async () => {
      if (!['skill', 'plugin'].includes(args.kind)) throw new Error('Invalid package type');
      const ctx = await context(args);
      const module = args.kind === 'skill' ? skills : plugins;
      if (typeof module[operation] !== 'function') throw new Error('This action is not supported');
      if (
        ['read', 'write', 'remove', 'setEnabled'].includes(operation) &&
        (typeof args.id !== 'string' || !new RegExp(`^${args.kind}-[a-f0-9]{32}$`).test(args.id))
      )
        throw new Error('Invalid package selection');
      if (
        operation === 'setEnabled' &&
        (typeof args.enabled !== 'boolean' || !args.agent || args.agent === 'shared')
      )
        throw new Error('Choose an agent and an enabled state');
      if (
        operation === 'write' &&
        (typeof args.content !== 'string' || typeof args.revision !== 'string')
      )
        throw new Error('Reload the skill before saving');
      if (['create', 'install'].includes(operation) && (!args.scope || !args.agent))
        throw new Error('Choose the destination scope and agent');
      for (const flag of ['all', 'trust']) {
        if (args[flag] !== undefined && typeof args[flag] !== 'boolean')
          throw new Error('Invalid confirmation');
      }
      if (args.kind === 'plugin' && args.agent === 'shared')
        throw new Error('Plugins belong to a particular agent');
      if (args.kind === 'skill' && operation === 'read') {
        try {
          return await skills.read(ctx, args);
        } catch (error) {
          const bundled = bundledRows(await plugins.list(ctx)).find((row) => row.id === args.id);
          if (bundled)
            return { ok: true, ...common.readText(bundled.path, 1024 * 1024), item: bundled };
          throw error;
        }
      }
      return module[operation](ctx, sourceFor({ ...args, operation }));
    });
  }

  function mutate(operation, args) {
    if (queued >= 8)
      return Promise.resolve({
        ok: false,
        error: 'Another package operation is in progress',
        code: 'busy',
      });
    queued++;
    // ponytail: serialize configuration mutations; split by config file if operations contend.
    const result = pending.then(() => dispatch(operation, args));
    pending = result.finally(() => {
      queued--;
    });
    return result;
  }

  async function list(args = {}) {
    return safe(async () => {
      const ctx = await context(args);
      const catalogues = await Promise.allSettled([skills.list(ctx), plugins.list(ctx)]);
      const values = catalogues.map((result, index) => {
        if (result.status === 'fulfilled') return result.value;
        ctx.warnings.push(
          `${index ? 'Plugins' : 'Skills'}: ${result.reason.message || result.reason}`,
        );
        return [];
      });
      const paths = new Set(values[0].map((skill) => skill.path));
      const bundled = bundledRows(values[1]).filter((skill) => !paths.has(skill.path));
      return {
        ok: true,
        skills: [...values[0], ...bundled],
        plugins: values[1],
        agents: ctx.agents,
        warnings: ctx.warnings,
      };
    });
  }

  return {
    list,
    rememberSource,
    read: (args) => dispatch('read', args),
    preview: (args) => dispatch('preview', args),
    write: (args) => mutate('write', args),
    create: (args) => mutate('create', args),
    install: (args) => mutate('install', args),
    remove: (args) => mutate('remove', args),
    setEnabled: (args) => mutate('setEnabled', args),
  };
}

module.exports = { createExtensions };
