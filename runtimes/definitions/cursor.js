const kit = require('../kit');

module.exports = {
  id: 'cursor',
  label: 'Cursor Agent',
  bin: 'cursor-agent',
  hint: 'agent.hint.cursor',
  homeDir: '.cursor',
  launch: { baseArgs: [] },
  instructions: { project: 'AGENTS.md', global: '.cursor/AGENTS.md' },
  syncProtected: ['AGENTS.md', '.cursor', '.cursorrules'],
  tui: { nativeSelection: false, dedupeRedraws: false },
  updates: {
    versionArgs: ['--version'],
    upgrade: kit.staticUpgrade('cursor-agent', ['update']),
  },
};
