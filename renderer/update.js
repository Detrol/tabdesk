// Unified Updates window.
//
// Two declarative sections: TabDesk on top (preserving the git fast-forward,
// changelog, restart, and terminal fallback flow) and installed Agent Runtimes
// below. Zero runtime-ID conditionals live here — everything renders from the
// serializable RuntimeBridge update snapshot.

(function () {
  function fmtBytes(n) {
    return n < 1024 * 1024 ? `${(n / 1024).toFixed(0)} kB` : `${(n / (1024 * 1024)).toFixed(1)} MB`;
  }

  function runtimesSummaryKey(runtimesState) {
    if (!runtimesState || runtimesState.checking) {
      return { key: 'update.runtimes.checking', vars: {} };
    }
    const items = Array.isArray(runtimesState.items) ? runtimesState.items : [];
    if (!items.length) {
      return { key: 'update.runtimes.empty', vars: {} };
    }
    const availableCount =
      typeof runtimesState.availableCount === 'number'
        ? runtimesState.availableCount
        : items.filter((item) => item && item.checkable && item.available).length;
    if (availableCount === 0) {
      return { key: 'update.runtimes.summaryNone', vars: {} };
    }
    if (availableCount === 1) {
      return { key: 'update.runtimes.summaryOne', vars: {} };
    }
    return { key: 'update.runtimes.summaryMany', vars: { count: availableCount } };
  }

  function formatConfirmMessage(busy, t) {
    const list = Array.isArray(busy) ? busy : [];
    if (list.length === 1) {
      const entry = list[0];
      const count = Number(entry.count) || 0;
      const key = count === 1 ? 'update.runtimes.confirmOne' : 'update.runtimes.confirmOneMany';
      return t(key, { name: entry.name || entry.id, count });
    }
    const summary = list
      .map((entry) => t('update.runtimes.confirmItem', { name: entry.name || entry.id, count: entry.count }))
      .join(', ');
    return t('update.runtimes.confirmMultiple', { list: summary });
  }

  function runtimeRowModel(item, t) {
    const installed = item.installedVersion || t('update.runtimes.unknownVersion');
    const updateStatus = item.updateStatus || 'idle';
    const upgradable = item.upgradable !== false;
    const activeSessions = Number(item.activeSessions) || 0;
    let versionText = installed;
    let badgeText = '';
    let badgeKind = item.status || 'idle';
    let errorText = '';
    let outputText = '';
    let deferredNote = '';

    if (item.checkable && item.status === 'available' && item.latestVersion) {
      versionText = `${installed} → ${item.latestVersion}`;
    }

    if (updateStatus === 'queued') {
      badgeText = t('update.runtimes.queued');
      badgeKind = 'queued';
    } else if (updateStatus === 'updating') {
      badgeText = t('update.runtimes.updating');
      badgeKind = 'updating';
    } else if (updateStatus === 'done') {
      badgeText = t('update.runtimes.done');
      badgeKind = 'done';
    } else if (updateStatus === 'error') {
      badgeText = t('update.runtimes.failed');
      badgeKind = 'error';
      errorText = t('update.runtimes.updateError', { error: item.updateError || '' }).trim();
      outputText = item.updateOutput ? String(item.updateOutput) : '';
    } else if (updateStatus === 'deferred' || item.deferred) {
      badgeText = t('update.runtimes.deferred');
      badgeKind = 'deferred';
      deferredNote = t('update.runtimes.deferredNote');
    } else if (item.status === 'available' && item.latestVersion) {
      badgeText = t('update.runtimes.available');
      badgeKind = 'available';
    } else if (item.status === 'current') {
      badgeText = t('update.runtimes.current');
      badgeKind = 'current';
    } else if (!item.checkable || item.status === 'uncheckable') {
      badgeText = t('update.runtimes.uncheckable');
      badgeKind = 'uncheckable';
    } else if (item.status === 'error') {
      badgeText = t('update.runtimes.checkFailed', { error: item.error || '' }).trim();
      errorText = badgeText;
      badgeKind = 'error';
    } else {
      badgeText = t('update.runtimes.checkingItem');
      badgeKind = 'checking';
    }

    const sessionsText =
      activeSessions === 1
        ? t('update.runtimes.activeOne')
        : activeSessions > 1
          ? t('update.runtimes.activeMany', { count: activeSessions })
          : '';

    const installerText =
      item.upgradeReason === 'unrecognized-installer'
        ? t('update.runtimes.installerUnknownNote')
        : item.installer
          ? t('update.runtimes.installer', { installer: item.installer })
          : '';

    const isBusy = updateStatus === 'queued' || updateStatus === 'updating';
    const buttonText =
      updateStatus === 'queued'
        ? t('update.runtimes.queued')
        : updateStatus === 'updating'
          ? t('update.runtimes.updating')
          : t('update.runtimes.update');
    const buttonDisabled = !upgradable || isBusy;
    const buttonPrimary =
      Boolean(item.checkable && item.available) && updateStatus === 'idle' && !buttonDisabled;
    const showTerminalButton =
      (updateStatus === 'error' &&
        (upgradable || item.upgradeReason === 'unrecognized-installer')) ||
      item.upgradeReason === 'unrecognized-installer';
    const terminalButtonText = showTerminalButton ? t('update.runtimes.runInTerminal') : '';

    return {
      id: item.id,
      label: item.label || item.id,
      versionText,
      badgeText,
      badgeKind,
      sessionsText,
      errorText,
      outputText,
      deferredNote,
      installerText,
      upgradable,
      buttonText,
      buttonDisabled,
      buttonPrimary,
      showTerminalButton,
      terminalButtonText,
    };
  }

  function mountUpdateWindow(env) {
    const win = env.window;
    const doc = env.document;
    const $ = (id) => doc.getElementById(id);
    const t = (key, vars) => win.t(key, vars);

    let state = null;
    let phase = 'checking';
    let runtimesState = null;
    let pendingConfirm = null;

    function setStatus(text, kind) {
      const node = $('up-status');
      node.className = 'up-status' + (kind ? ` ${kind}` : '');
      node.textContent = text;
      node.classList.toggle('hidden', !text);
    }

    function setProgress(fraction, label) {
      $('up-progress').classList.remove('hidden');
      const fill = $('up-fill');
      fill.classList.toggle('busy', fraction === null);
      if (fraction !== null) fill.style.width = `${Math.round(fraction * 100)}%`;
      $('up-pct').textContent = label;
    }

    function hideConfirm() {
      pendingConfirm = null;
      const box = $('up-confirm');
      if (box) box.classList.add('hidden');
    }

    function showConfirm(busy, retryFn) {
      const box = $('up-confirm');
      const text = $('up-confirm-text');
      if (!box || !text) return;
      pendingConfirm = retryFn;
      text.textContent = formatConfirmMessage(busy, t);
      box.classList.remove('hidden');
    }

    async function runRuntimeUpdate(runtimeId, confirmed) {
      if (!win.runtimes || typeof win.runtimes.updateRuntime !== 'function') return;
      const res = await win.runtimes.updateRuntime(runtimeId, { confirmed: Boolean(confirmed) });
      if (res && res.needsConfirmation) {
        showConfirm(res.busy, () => runRuntimeUpdate(runtimeId, true));
      }
    }

    async function runUpdateAll(confirmed) {
      if (!win.runtimes || typeof win.runtimes.updateAllRuntimes !== 'function') return;
      const res = await win.runtimes.updateAllRuntimes({ confirmed: Boolean(confirmed) });
      if (res && res.needsConfirmation) {
        showConfirm(res.busy, () => runUpdateAll(true));
      }
    }

    async function openRuntimeInTerminal(runtimeId) {
      if (!win.api || typeof win.api.openRuntimeInTerminal !== 'function') return;
      const res = await win.api.openRuntimeInTerminal(runtimeId);
      if (res && res.ok === false) {
        setStatus(t('update.runtimes.terminalError', { error: res.error || '' }).trim(), 'bad');
        return;
      }
      win.api.close();
    }

    function renderTabDesk() {
      const buttons = {
        run: phase === 'available',
        restart: phase === 'done',
        terminal: phase === 'manual',
        recheck: phase !== 'working',
      };
      for (const [id, on] of Object.entries(buttons)) {
        $(`up-${id}`).classList.toggle('hidden', !on);
      }
      $('up-recheck').disabled = phase === 'working';

      if (!state) return;
      $('up-versions').classList.toggle('hidden', phase === 'checking');
      $('up-from').textContent = state.installed || state.running;
      $('up-to').textContent = state.latest;
      $('up-size').textContent = state.size ? fmtBytes(state.size) : '';

      const mismatch = state.installed && state.installed !== state.running;
      $('up-running').classList.toggle('hidden', !mismatch);
      if (mismatch) {
        $('up-running').textContent = t('update.runningNote', {
          running: state.running,
          installed: state.installed,
        });
      }

      if (phase === 'available') {
        $('up-lead').textContent = t('update.availableLead', { version: state.latest });
      } else if (phase === 'current') {
        $('up-lead').textContent = t('update.upToDate', { version: state.baseline });
      }
    }

    function renderRuntimes() {
      const lead = $('up-runtimes-lead');
      const list = $('up-runtimes-list');
      const allBtn = $('up-runtimes-all');
      if (!lead || !list) return;

      const summary = runtimesSummaryKey(runtimesState);
      lead.textContent = t(summary.key, summary.vars);

      const items = runtimesState && Array.isArray(runtimesState.items) ? runtimesState.items : [];
      if (allBtn) {
        const eligible = items.filter(
          (item) => item && item.checkable && item.available && item.upgradable !== false,
        );
        const idleEligible = eligible.filter(
          (item) => item.updateStatus !== 'queued' && item.updateStatus !== 'updating',
        );
        allBtn.textContent = t('update.runtimes.updateAll');
        allBtn.classList.toggle('hidden', eligible.length === 0);
        allBtn.disabled = idleEligible.length === 0;
      }

      if (!items.length) {
        const empty = doc.createElement('p');
        empty.className = 'up-rt-empty';
        empty.textContent = t('update.runtimes.empty');
        list.replaceChildren(empty);
        return;
      }

      const nodes = items.map((item) => {
        const model = runtimeRowModel(item, t);
        const row = doc.createElement('div');
        row.className = 'up-rt-row';
        row.dataset.runtimeId = model.id;

        const main = doc.createElement('div');
        main.className = 'up-rt-main';

        const name = doc.createElement('span');
        name.className = 'up-rt-name';
        name.textContent = model.label;

        const ver = doc.createElement('span');
        ver.className = `up-rt-ver${item.checkable && item.available ? ' available' : ''}`;
        ver.textContent = model.versionText;

        main.append(name, ver);

        if (model.sessionsText) {
          const sess = doc.createElement('span');
          sess.className = 'up-rt-sessions';
          sess.textContent = model.sessionsText;
          main.appendChild(sess);
        }

        const badge = doc.createElement('span');
        badge.className = `up-rt-badge ${model.badgeKind}`;
        badge.textContent =
          model.badgeKind === 'error' && item.updateStatus !== 'error'
            ? t('update.checkFailedLead')
            : model.badgeText;
        main.appendChild(badge);

        const btn = doc.createElement('button');
        btn.className = `up-rt-btn${model.buttonPrimary ? ' up-primary' : ''}`;
        btn.textContent = model.buttonText;
        btn.disabled = model.buttonDisabled;
        btn.addEventListener('click', () => runRuntimeUpdate(model.id, false));
        main.appendChild(btn);

        row.appendChild(main);

        if (model.deferredNote) {
          const note = doc.createElement('p');
          note.className = 'up-rt-note';
          note.textContent = model.deferredNote;
          row.appendChild(note);
        }

        if (model.installerText) {
          const note = doc.createElement('p');
          note.className = 'up-rt-note';
          note.textContent = model.installerText;
          row.appendChild(note);
        }

        if (model.errorText || model.showTerminalButton) {
          const detailRow = doc.createElement('div');
          detailRow.className = 'up-rt-detail';
          if (model.errorText) {
            const err = doc.createElement('p');
            err.className = 'up-rt-error';
            err.textContent = model.errorText;
            detailRow.appendChild(err);
          }
          if (model.showTerminalButton) {
            const termBtn = doc.createElement('button');
            termBtn.className = 'up-rt-btn up-rt-term-btn';
            termBtn.textContent = model.terminalButtonText;
            termBtn.addEventListener('click', () => openRuntimeInTerminal(model.id));
            detailRow.appendChild(termBtn);
          }
          row.appendChild(detailRow);
        }

        if (model.outputText) {
          const out = doc.createElement('pre');
          out.className = 'up-rt-output';
          out.textContent = model.outputText;
          row.appendChild(out);
        }

        return row;
      });

      list.replaceChildren(...nodes);
    }

    function render() {
      renderTabDesk();
      renderRuntimes();
    }

    function showCommits() {
      const list = (state && state.commits) || [];
      $('up-output').textContent = list.join('\n');
      $('up-output').classList.toggle('hidden', phase !== 'available' || !list.length);
    }

    function applyTabDeskState(nextState) {
      if (!nextState) return;
      state = nextState;
      if (!state.configured) {
        phase = 'error';
        $('up-lead').textContent = t('update.notConfiguredLead');
        setStatus(t('update.notConfigured'), 'bad');
        renderTabDesk();
        return;
      }
      phase = state.available ? 'available' : 'current';
      renderTabDesk();
      setStatus(state.available ? '' : t('update.noneStatus'), '');
      showCommits();
    }

    async function checkTabDesk(refresh) {
      phase = 'checking';
      $('up-lead').textContent = t(refresh ? 'update.refreshing' : 'update.checking');
      setStatus('');
      renderTabDesk();

      const res = await win.api.checkForUpdate(refresh);
      if (!res || !res.ok) {
        phase = 'error';
        $('up-lead').textContent = t('update.checkFailedLead');
        setStatus(t('update.err.check', { error: (res && res.error) || '' }), 'bad');
        renderTabDesk();
        return;
      }
      applyTabDeskState(res.state);
    }

    async function checkRuntimes() {
      if (!win.runtimes || typeof win.runtimes.checkUpdates !== 'function') return;
      if (runtimesState) {
        runtimesState = { ...runtimesState, checking: true };
        renderRuntimes();
      }
      const next = await win.runtimes.checkUpdates();
      if (next) {
        runtimesState = next;
        renderRuntimes();
      }
    }

    async function checkAll(refresh) {
      await Promise.all([checkTabDesk(refresh), checkRuntimes()]);
    }

    win.api.onProgress((p) => {
      if (p.step !== 'install') return;
      setProgress(null, '');
      setStatus(t('update.installing'), 'busy');
    });

    if (typeof win.api.onUpdateAvailable === 'function') {
      win.api.onUpdateAvailable((payload) => {
        if (phase === 'working') return;
        const tabdesk = payload && payload.tabdesk ? payload.tabdesk : payload;
        if (tabdesk && tabdesk.configured !== undefined) {
          applyTabDeskState(tabdesk);
        }
        if (payload && payload.runtimes) {
          runtimesState = payload.runtimes;
          renderRuntimes();
        }
      });
    }

    if (win.runtimes && typeof win.runtimes.onChanged === 'function') {
      win.runtimes.onChanged((ev) => {
        if (ev && ev.type === 'updates' && ev.updates) {
          runtimesState = ev.updates;
          renderRuntimes();
        }
      });
    }

    $('up-run').addEventListener('click', async () => {
      phase = 'working';
      renderTabDesk();
      setProgress(null, '');
      setStatus(t('update.starting'), 'busy');

      const res = await win.api.runUpdate();
      $('up-progress').classList.add('hidden');

      if (res && res.ok) {
        phase = 'done';
        setStatus(t('update.done', { version: res.version }), '');
        $('up-lead').textContent = t('update.doneLead');
        renderTabDesk();
        return;
      }

      if (res && res.reason === 'local-changes') {
        phase = 'manual';
        setStatus(t('update.err.localChanges'), 'bad');
        renderTabDesk();
        return;
      }

      phase = 'error';
      setStatus(t('update.err.install', { error: (res && res.error) || '' }), 'bad');
      if (res && res.output) {
        $('up-output').textContent = res.output;
        $('up-output').classList.remove('hidden');
      }
      renderTabDesk();
    });

    $('up-terminal').addEventListener('click', async () => {
      await win.api.openInTerminal();
      win.api.close();
    });

    const allBtn = $('up-runtimes-all');
    if (allBtn) {
      allBtn.addEventListener('click', () => runUpdateAll(false));
    }

    const confirmYes = $('up-confirm-yes');
    if (confirmYes) {
      confirmYes.addEventListener('click', async () => {
        const retry = pendingConfirm;
        hideConfirm();
        if (retry) await retry();
      });
    }

    const confirmCancel = $('up-confirm-cancel');
    if (confirmCancel) {
      confirmCancel.addEventListener('click', () => hideConfirm());
    }

    $('up-restart').addEventListener('click', () => win.api.restartApp());
    $('up-recheck').addEventListener('click', () => checkAll(true));
    $('up-close').addEventListener('click', () => win.api.close());
    doc.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (pendingConfirm) {
        hideConfirm();
        return;
      }
      if (phase !== 'working') win.api.close();
    });

    if (win.ui && typeof win.ui.onChange === 'function') {
      win.ui.onChange((kind) => {
        if (kind === 'language') render();
      });
    }

    const ready = (async () => {
      const [cachedTabdesk, cachedRuntimes] = await Promise.all([
        win.api.getUpdateState(),
        win.runtimes && typeof win.runtimes.getUpdateState === 'function'
          ? win.runtimes.getUpdateState()
          : Promise.resolve(null),
      ]);

      const tasks = [];
      if (
        cachedTabdesk &&
        cachedTabdesk.ok &&
        cachedTabdesk.state &&
        cachedTabdesk.state.configured
      ) {
        applyTabDeskState(cachedTabdesk.state);
      } else {
        tasks.push(checkTabDesk(false));
      }

      if (cachedRuntimes) {
        runtimesState = cachedRuntimes;
        renderRuntimes();
        if (!cachedRuntimes.checkedAt && !cachedRuntimes.checking) {
          tasks.push(checkRuntimes());
        }
      } else {
        tasks.push(checkRuntimes());
      }

      if (tasks.length) await Promise.all(tasks);
    })();

    return { ready, checkAll, render };
  }

  if (typeof document === 'undefined' || typeof window === 'undefined') {
    if (typeof document === 'undefined' && typeof module === 'object' && module.exports) {
      module.exports = { fmtBytes, runtimesSummaryKey, runtimeRowModel, mountUpdateWindow };
    }
    return;
  }

  mountUpdateWindow({ window, document });
})();
