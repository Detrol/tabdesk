const fs = require('fs');
const kit = require('../kit');

function classifyAiderLocation(location) {
  const norm = String(location || '')
    .replace(/\\/g, '/')
    .toLowerCase();
  if (!norm) return null;
  if (norm.includes('/uv/tools/')) return 'uv-tool';
  if (norm.includes('/pipx/venvs/')) return 'pipx';
  if (norm.includes('/site-packages/') || norm.includes('/dist-packages/')) return 'pip';
  return null;
}

function readShebang(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(256);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    const firstLine = buf.subarray(0, bytesRead).toString('utf8').split('\n')[0] || '';
    return firstLine.startsWith('#!') ? firstLine : '';
  } catch (_) {
    return '';
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch (_) {
        /* already closed */
      }
    }
  }
}

function detectAiderInstaller(ctx) {
  const rawPath = kit.resolveBin('aider', ctx && ctx.env ? ctx.env.PATH : '');
  if (!rawPath) return null;
  const realPath = kit.realpathSafe(rawPath);
  const direct = classifyAiderLocation(rawPath) || classifyAiderLocation(realPath);
  if (direct) return direct;
  const shebang = readShebang(realPath);
  if (!shebang) return null;
  const fromShebang = classifyAiderLocation(shebang);
  if (fromShebang) return fromShebang;
  if (/\bpython[0-9.]*\b/i.test(shebang)) return 'pip';
  return null;
}

module.exports = {
  id: 'aider',
  label: 'Aider',
  bin: 'aider',
  hint: 'agent.hint.aider',
  launch: { baseArgs: [] },
  instructions: { project: 'AGENTS.md', global: null },
  syncProtected: [
    'AGENTS.md',
    '.aider.conf.yml',
    '.aiderignore',
    '.aider.model.settings.yml',
    '.aider.model.metadata.json',
  ],
  tui: { nativeSelection: false, dedupeRedraws: false },
  updates: {
    versionArgs: ['--version'],
    check: kit.pypiLatestCheck('aider-chat'),
    detectInstaller: detectAiderInstaller,
  },
};
