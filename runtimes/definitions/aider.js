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
};
