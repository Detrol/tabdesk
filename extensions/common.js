const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');
const { promisify } = require('util');
const jsonc = require('jsonc-parser');
const toml = require('smol-toml');

const MAX_BYTES = 8 * 1024 * 1024;
const exec = promisify(execFile);
const idFor = (kind, key) =>
  `${kind}-${crypto.createHash('sha256').update(key).digest('hex').slice(0, 32)}`;
const inside = (root, file) => {
  const relative = path.relative(path.resolve(root), path.resolve(file));
  return (
    relative === '' ||
    (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))
  );
};

function readText(file, maxBytes = MAX_BYTES) {
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size > maxBytes)
    throw new Error('File is not a regular file or exceeds the size limit');
  const content = fs.readFileSync(file, 'utf8');
  if (Buffer.byteLength(content) > maxBytes) throw new Error('File exceeds the size limit');
  const revision = crypto
    .createHash('sha256')
    .update(`${stat.dev}:${stat.ino}:`)
    .update(content)
    .digest('hex');
  return { content, revision };
}

function writeText(file, content, revision) {
  if (typeof content !== 'string' || Buffer.byteLength(content) > MAX_BYTES)
    throw new Error('Invalid or oversized content');
  let current,
    target = file;
  try {
    current = readText(file);
    target = fs.realpathSync(file);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  if (revision !== undefined && revision !== (current?.revision ?? null)) {
    const error = new Error('The file changed. Reload it before saving.');
    error.code = 'conflict';
    throw error;
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temp = path.join(
    path.dirname(target),
    `.tabdesk-${crypto.randomBytes(12).toString('hex')}.tmp`,
  );
  let fd, backup;
  try {
    const mode = current ? fs.statSync(target).mode & 0o777 : 0o600;
    fd = fs.openSync(temp, 'wx', mode);
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    if (current) {
      // Verify no-replace publication is supported before moving the live file.
      const probe = `${temp}.probe`;
      fs.linkSync(temp, probe);
      fs.unlinkSync(probe);
      if (fs.realpathSync(file) !== target || readText(file).revision !== current.revision) {
        const error = new Error('The file changed. Reload it before saving.');
        error.code = 'conflict';
        throw error;
      }
      backup = path.join(
        path.dirname(target),
        `.tabdesk-${path.basename(target)}-${crypto.randomBytes(12).toString('hex')}.bak`,
      );
      fs.renameSync(target, backup);
      if (readText(backup).revision !== current.revision) {
        const error = new Error('The file changed. Reload it before saving.');
        error.code = 'conflict';
        throw error;
      }
    }
    // Keep the original recoverable and publish without replacing a concurrent editor's new file.
    fs.linkSync(temp, target);
    if (fs.realpathSync(file) !== target) {
      const error = new Error(
        'The file link changed during saving. Reload it before saving again.',
      );
      error.code = 'conflict';
      throw error;
    }
    if (backup) {
      if (readText(backup).revision !== current.revision) {
        const error = new Error('The file changed during saving. Reload it before saving again.');
        error.code = 'conflict';
        throw error;
      }
      // One previous inode stays recoverable, including late writes through an editor's open descriptor.
      fs.renameSync(
        backup,
        path.join(path.dirname(target), `.tabdesk-${path.basename(target)}.bak`),
      );
      backup = undefined;
    }
    return readText(file);
  } catch (error) {
    if (error.code === 'EEXIST') {
      error.code = 'conflict';
      error.message = 'The destination changed. Reload it before saving.';
    }
    if (backup) {
      try {
        fs.linkSync(backup, target);
        fs.unlinkSync(backup);
      } catch (restoreError) {
        if (restoreError.code !== 'EEXIST') throw restoreError;
        error.message += ` Original content is preserved in ${backup}.`;
      }
    }
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    try {
      fs.unlinkSync(temp);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
}

function configText(file) {
  try {
    return readText(file);
  } catch (err) {
    if (err.code === 'ENOENT') return { content: '', revision: null };
    throw err;
  }
}

function parseJson(content) {
  if (!content.trim()) return {};
  const errors = [];
  const value = jsonc.parse(content, errors, { allowTrailingComma: true });
  if (errors.length || !value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid JSON configuration; no changes were made');
  return value;
}

const readJson = (file) => parseJson(configText(file).content);
const readToml = (file) => toml.parse(configText(file).content);

function updateJson(file, mutate) {
  const snapshot = configText(file);
  const before = parseJson(snapshot.content);
  const draft = structuredClone(before);
  const after = mutate(draft) ?? draft;
  if (!after || typeof after !== 'object' || Array.isArray(after))
    throw new Error('Invalid configuration update');
  let content = snapshot.content.trim() ? snapshot.content : '{}\n';
  function patch(old, next, keys = []) {
    if (JSON.stringify(old) === JSON.stringify(next)) return;
    const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
    const sameOrder =
      object(old) &&
      object(next) &&
      JSON.stringify(Object.keys(old).filter((key) => Object.hasOwn(next, key))) ===
        JSON.stringify(Object.keys(next).filter((key) => Object.hasOwn(old, key)));
    if (sameOrder) {
      for (const key of new Set([...Object.keys(old), ...Object.keys(next)]))
        patch(old[key], next[key], [...keys, key]);
    } else {
      content = jsonc.applyEdits(
        content,
        jsonc.modify(content, keys, next, {
          formattingOptions: { insertSpaces: true, tabSize: 2 },
        }),
      );
    }
  }
  patch(before, after);
  parseJson(content);
  return writeText(file, content, snapshot.revision);
}

function environment(home) {
  const env = { ...process.env };
  if (home !== os.homedir()) {
    for (const key of [
      'CODEX_HOME',
      'CLAUDE_CONFIG_DIR',
      'KIMI_CODE_HOME',
      'KIMI_HOME',
      'GROK_HOME',
      'AGY_HOME',
      'XDG_CONFIG_HOME',
      'OPENCODE_CONFIG',
      'OPENCODE_CONFIG_DIR',
      'OPENCODE_CONFIG_CONTENT',
    ])
      delete env[key];
    env.HOME = home;
    env.USERPROFILE = home;
  }
  return env;
}

function runtimeEnv(ctx, key) {
  return (
    (!ctx.home || path.resolve(ctx.home) === path.resolve(os.homedir())
      ? process.env[key]
      : ctx.env?.[key]) || ''
  );
}

function openCodeConfigDirectory(ctx) {
  const home = ctx.home || os.homedir();
  return path.resolve(
    runtimeEnv(ctx, 'OPENCODE_CONFIG_DIR') ||
      path.join(runtimeEnv(ctx, 'XDG_CONFIG_HOME') || path.join(home, '.config'), 'opencode'),
  );
}

function openCodeConfigSources(ctx, ancestors = ctx.projectPath ? [ctx.projectPath] : []) {
  const result = [];
  const add = (directory, scope) => {
    for (const name of ['opencode.json', 'opencode.jsonc'])
      result.push({ path: path.join(directory, name), scope });
  };
  const home = ctx.home || os.homedir();
  add(
    path.join(runtimeEnv(ctx, 'XDG_CONFIG_HOME') || path.join(home, '.config'), 'opencode'),
    'global',
  );
  const custom = runtimeEnv(ctx, 'OPENCODE_CONFIG');
  if (custom) result.push({ path: path.resolve(custom), scope: 'global' });
  for (const base of ancestors) add(base, 'project');
  for (const base of ancestors) add(path.join(base, '.opencode'), 'project');
  if (runtimeEnv(ctx, 'OPENCODE_CONFIG_DIR')) add(openCodeConfigDirectory(ctx), 'global');
  return result.filter(
    (entry, index) => result.findIndex((other) => other.path === entry.path) === index,
  );
}

function runner(home) {
  return async (bin, args, { cwd, timeout = 20000, env = {} } = {}) => {
    if (
      typeof bin !== 'string' ||
      !Array.isArray(args) ||
      args.some((arg) => typeof arg !== 'string')
    )
      throw new Error('Invalid command');
    return exec(bin, args, {
      cwd,
      env: { ...environment(home), ...env },
      timeout,
      maxBuffer: MAX_BYTES,
      encoding: 'utf8',
      windowsHide: true,
    });
  };
}

function codexRpc(home) {
  return (method, params, { cwd, timeout = 20000 } = {}) =>
    new Promise((resolve, reject) => {
      const child = spawn('codex', ['app-server', '--stdio'], {
        cwd,
        env: environment(home),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let buffer = '',
        bytes = 0,
        done = false;
      const timer = setTimeout(
        () => finish(new Error('Codex configuration request timed out')),
        timeout,
      );
      function finish(error, result) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        child.stdin.end();
        let force;
        const cleanup = setTimeout(() => {
          child.kill('SIGTERM');
          force = setTimeout(() => child.kill('SIGKILL'), 1000);
          force.unref();
        }, 1000);
        cleanup.unref();
        child.once('close', () => {
          clearTimeout(cleanup);
          clearTimeout(force);
        });
        if (error) reject(error);
        else resolve(result);
      }
      const send = (value) => child.stdin.write(JSON.stringify(value) + '\n');
      child.stdin.on('error', (err) => finish(err));
      child.on('error', (err) => finish(err));
      child.on('close', () => {
        if (!done) finish(new Error('Codex app-server closed before replying'));
      });
      child.stderr.on('data', (data) => {
        bytes += data.length;
        if (bytes > MAX_BYTES) finish(new Error('Codex output exceeded the limit'));
      });
      child.stdout.on('data', (data) => {
        bytes += data.length;
        if (bytes > MAX_BYTES) {
          finish(new Error('Codex output exceeded the limit'));
          return;
        }
        buffer += data.toString();
        let end;
        while (!done && (end = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 1);
          let message;
          try {
            message = JSON.parse(line);
          } catch (_) {
            continue;
          }
          if (message.id === 1) {
            if (message.error) {
              finish(new Error(message.error.message));
              return;
            }
            send({ method: 'initialized', params: {} });
            send({ id: 2, method, params });
          } else if (message.id === 2) {
            finish(message.error ? new Error(message.error.message) : null, message.result);
          }
        }
      });
      send({
        id: 1,
        method: 'initialize',
        params: {
          clientInfo: { name: 'tabdesk_extensions', version: '1.0' },
          capabilities: { experimentalApi: true },
        },
      });
    });
}

module.exports = {
  MAX_BYTES,
  idFor,
  inside,
  readText,
  writeText,
  readJson,
  updateJson,
  readToml,
  runtimeEnv,
  openCodeConfigDirectory,
  openCodeConfigSources,
  runner,
  codexRpc,
};
