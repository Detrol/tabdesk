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

const AIDER_UPGRADES = {
  'uv-tool': { bin: 'uv', args: ['tool', 'upgrade', 'aider-chat'] },
  pipx: { bin: 'pipx', args: ['upgrade', 'aider-chat'] },
  pip: { bin: 'pip', args: ['install', '-U', 'aider-chat'] },
};

function resolveAiderUpgrade(ctx) {
  const installer = detectAiderInstaller(ctx);
  const spec = installer && AIDER_UPGRADES[installer];
  if (!spec) {
    return {
      ok: false,
      bin: null,
      args: null,
      command: null,
      upgradeCommand: null,
      installer: null,
      reason: 'unrecognized-installer',
    };
  }
  const command = kit.formatCommand([spec.bin, ...spec.args]);
  return {
    ok: true,
    bin: spec.bin,
    args: [...spec.args],
    command,
    upgradeCommand: command,
    installer,
    reason: null,
  };
}

function resolveAiderTerminalFallback(ctx) {
  const rawPath = kit.resolveBin('aider', ctx && ctx.env ? ctx.env.PATH : '');
  if (!rawPath) return null;
  const realPath = (kit.realpathSafe(rawPath) || rawPath).replace(/[\r\n\0]/g, '');
  const lines = [
    `Aider installer could not be detected automatically (${realPath}).`,
    'Upgrade it with the tool you used to install it, for example:',
    '  uv tool upgrade aider-chat',
    '  pipx upgrade aider-chat',
    '  python3 -m pip install -U aider-chat',
  ];
  return `printf '%s\\n' ${lines.map((line) => kit.shellQuote(line)).join(' ')}`;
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
    upgrade: resolveAiderUpgrade,
    terminalFallback: resolveAiderTerminalFallback,
  },
};
