// "New tab" project picker.
//
// Every new tab starts from a project: one that already exists under the
// configured projects folder, a new folder created here, or a folder browsed
// for elsewhere. A plain shell is still reachable as a deliberate choice.
//
// Two questions, one window: which project the tab belongs to, and what it
// starts in it — a plain terminal or one of the agent runtimes installed on
// this machine. The second one has an answer already (the project remembers
// what it ran last), so it is optional; picking a project closes the window.

const listEl = document.getElementById('pk-list');
const searchEl = document.getElementById('pk-search');
const noneEl = document.getElementById('pk-none');
const nameEl = document.getElementById('pk-name');
const errorEl = document.getElementById('pk-error');
const startsEl = document.getElementById('pk-starts');

let projects = [];
// undefined means "whatever this project already starts with" — an untouched
// row must not overwrite a per-project choice made from the rail's agent menu.
// null means explicit plain login shell; a string id means that Agent Runtime.
let startRuntime = undefined;

// The chosen runtime rides along with the project so main's renderer can store
// it the same way the agent menu does. A plain loose terminal has no project.
function choose(choice) {
  window.api.done(
    choice && choice.kind === 'project' && startRuntime !== undefined
      ? { ...choice, runtimeId: startRuntime }
      : choice,
  );
}

function showError(msg) {
  errorEl.textContent = msg;
  errorEl.classList.remove('hidden');
}

function renderList() {
  const q = searchEl.value.trim().toLowerCase();
  // Searching matches worktrees too, and a project stays listed while any of
  // its worktrees match — otherwise a search for a branch name shows the
  // worktree under nothing.
  const hit = (s) => s.toLowerCase().includes(q);
  const rows = [];
  for (const p of projects) {
    const wts = (p.worktrees || []).filter((w) => !q || hit(w.name));
    if (!q || hit(p.name) || wts.length) {
      rows.push(p);
      for (const w of wts) rows.push({ ...w, worktree: true });
    }
  }
  const matches = rows;

  listEl.innerHTML = '';
  for (const p of matches) {
    // One row, one button: this window is for reaching a project, and opening
    // more sessions in it is the strip's + once you are there.
    const row = document.createElement('div');
    row.className = p.worktree ? 'pk-line pk-wt' : 'pk-line';

    const item = document.createElement('button');
    item.className = 'pk-item';
    item.title = p.path;

    const name = document.createElement('span');
    name.className = 'pk-name';
    name.textContent = p.name;
    item.appendChild(name);

    // Only worth the pixels when the project has actually pinned a model.
    if (p.model && p.model !== 'default') {
      const model = document.createElement('span');
      model.className = 'pk-model';
      model.textContent = p.model;
      item.appendChild(model);
    }

    item.addEventListener('click', () => choose({ kind: 'project', ...p }));
    row.appendChild(item);

    listEl.appendChild(row);
  }
  noneEl.classList.toggle('hidden', matches.length > 0);
}

// Clicking the chip that is already on turns it back off: that is how you get
// out of an override and back to the project's own choice.
function renderStarts(choices) {
  startsEl.innerHTML = '';
  for (const c of choices) {
    const chip = document.createElement('button');
    chip.type = 'button';
    const isOn = startRuntime !== undefined && startRuntime === c.runtimeId;
    chip.className = 'pk-start' + (isOn ? ' on' : '');
    chip.textContent = `${c.runtimeId === null ? '⌨' : '🤖'} ${c.label}`;
    chip.title = c.hint ? window.t(c.hint) : '';
    chip.addEventListener('click', () => {
      startRuntime = startRuntime === c.runtimeId ? undefined : c.runtimeId;
      renderStarts(choices);
    });
    startsEl.appendChild(chip);
  }
}

async function create() {
  errorEl.classList.add('hidden');
  const name = nameEl.value.trim();
  if (!name) {
    nameEl.focus();
    return;
  }

  const res = await window.api.createProject(name);
  if (!res || !res.ok) {
    const key = {
      empty: 'picker.err.empty',
      invalid: 'picker.err.invalid',
      exists: 'picker.err.exists',
    }[res && res.error];
    showError(
      key ? window.t(key) : window.t('picker.err.failed', { error: (res && res.error) || '' }),
    );
    return;
  }
  choose({ kind: 'project', name: res.name, path: res.path, model: 'default' });
}

searchEl.addEventListener('input', renderList);

// Enter in the search box takes the first match — the list is already filtered
// to what you typed, so there is nothing else it could reasonably mean.
searchEl.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  const first = listEl.querySelector('.pk-item');
  if (first) first.click();
});

nameEl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') create();
});
document.getElementById('pk-create').addEventListener('click', create);

document.getElementById('pk-browse').addEventListener('click', async () => {
  const dir = await window.api.browseFolder();
  if (dir) choose({ kind: 'project', ...dir });
});

document.getElementById('pk-shell').addEventListener('click', () => choose({ kind: 'shell' }));
document.getElementById('pk-cancel').addEventListener('click', () => choose(null));
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') choose(null);
});

window.api.listProjects().then((list) => {
  projects = list || [];
  renderList();
  searchEl.focus();
});

// Nothing installed but the shell still gives one choice, so there is no
// override to pick and the row stays hidden.
const bootRuntimes = (window.api.boot && window.api.boot.runtimes) || null;
const loadSnapshot =
  window.runtimes && typeof window.runtimes.bootSnapshot === 'function'
    ? window.runtimes.bootSnapshot()
    : Promise.resolve(bootRuntimes);

loadSnapshot.then((snap) => {
  const installed = snap && Array.isArray(snap.installed) ? snap.installed : [];
  const choices = [
    ...installed.map((rt) => ({ runtimeId: rt.id, label: rt.label, hint: rt.hint })),
    { runtimeId: null, label: window.t('agent.shell.label'), hint: 'agent.hint.shell' },
  ];
  if (choices.length < 2) {
    document.getElementById('pk-starts-sec').classList.add('hidden');
    return;
  }
  renderStarts(choices);
});
