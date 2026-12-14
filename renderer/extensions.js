(function () {
  'use strict';

  const helpers = {
    isDirty(value, saved) {
      return value !== saved;
    },
    isCurrent(request, latest) {
      return request === latest;
    },
    kindSelection(items, totalItems) {
      const first = Array.isArray(items) ? items[0] : null;
      return first
        ? { id: first.id, message: null }
        : { id: null, message: totalItems ? 'extensions.noMatches' : 'extensions.empty' };
    },
    groupComponents(components, componentGroups) {
      const groups = new Map();
      const add = (type, item) => {
        const name =
          typeof item === 'string' ? item : item && typeof item.name === 'string' ? item.name : '';
        if (!name) return;
        if (!groups.has(type)) groups.set(type, []);
        groups.get(type).push({
          name,
          description:
            item && typeof item === 'object' && typeof item.description === 'string'
              ? item.description
              : '',
        });
      };
      if (Array.isArray(components)) {
        for (const item of components) {
          if (item && typeof item === 'object')
            add(typeof item.type === 'string' ? item.type : 'other', item);
        }
      }
      if (!groups.size && componentGroups && typeof componentGroups === 'object') {
        for (const [type, items] of Object.entries(componentGroups)) {
          if (Array.isArray(items)) for (const item of items) add(type, item);
        }
      }
      return [...groups].map(([type, items]) => ({ type, items }));
    },
    availability(agent) {
      if (!agent) return 'missing';
      const reason = String(agent.reason || '').toLocaleLowerCase();
      if (
        reason === 'not-discovered' ||
        reason === 'not-installed' ||
        reason.includes('not available')
      )
        return 'missing';
      if (typeof agent.enabled === 'boolean') return agent.enabled ? 'enabled' : 'disabled';
      if (reason.includes('did not report') || reason.includes('unknown')) return 'unknown';
      if (
        reason.includes('no confirmed') ||
        reason.includes('controls this skill') ||
        reason.includes('managed by ') ||
        reason.includes('no supported') ||
        reason.includes('not supported') ||
        reason.includes('unsupported')
      )
        return 'unsupported';
      return 'unknown';
    },
    async setEnabled(api, args, row, enabled, inventoryItems = []) {
      const result = await api.extensionsSetEnabled(Object.assign({}, args, { enabled }));
      if (result && result.ok) {
        const nextEnabled = typeof result.enabled === 'boolean' ? result.enabled : enabled;
        row.enabled = nextEnabled;
        for (const item of inventoryItems) {
          if (item.id !== args.id) continue;
          const inventoryRow = (item.agents || []).find((entry) => entry.id === args.agent);
          if (inventoryRow) inventoryRow.enabled = nextEnabled;
        }
      }
      return result;
    },
    requiresPluginTrust(agent) {
      return Boolean(
        agent &&
        ((agent.capabilities && agent.capabilities.pluginTrust) ||
          (agent.extensions && agent.extensions.plugins && agent.extensions.plugins.requiresTrust)),
      );
    },
    supportsKind(agent, kind) {
      if (!agent || typeof agent !== 'object') return false;
      if (kind === 'skill') {
        if (agent.capabilities && typeof agent.capabilities.skills === 'boolean') {
          return agent.capabilities.skills;
        }
        if (agent.extensions && typeof agent.extensions === 'object') {
          return Boolean(agent.extensions.skills);
        }
        return true;
      }
      if (kind === 'plugin') {
        if (agent.capabilities && typeof agent.capabilities.plugins === 'boolean') {
          return agent.capabilities.plugins;
        }
        if (agent.extensions && typeof agent.extensions === 'object') {
          return Boolean(agent.extensions.plugins);
        }
        return true;
      }
      return true;
    },
    supportedScopes(agent, kind, mode = 'filter') {
      if (!agent || agent === 'shared') return ['global', 'project'];
      const ext = agent.extensions;
      if (kind === 'skill') {
        const scopes =
          ext && ext.skills && Array.isArray(ext.skills.scopes) ? ext.skills.scopes : null;
        return scopes && scopes.length ? [...scopes] : ['global', 'project'];
      }
      if (kind === 'plugin') {
        const pluginExt = ext && ext.plugins;
        const scopes =
          mode === 'install'
            ? pluginExt && Array.isArray(pluginExt.installScopes) && pluginExt.installScopes.length
              ? pluginExt.installScopes
              : pluginExt && Array.isArray(pluginExt.scopes)
                ? pluginExt.scopes
                : null
            : pluginExt && Array.isArray(pluginExt.scopes)
              ? pluginExt.scopes
              : null;
        return scopes && scopes.length ? [...scopes] : ['global', 'project'];
      }
      return ['global', 'project'];
    },
  };
  const componentTypeLabels = {
    agents: 'extensions.componentType.agents',
    commands: 'extensions.componentType.commands',
    hooks: 'extensions.componentType.hooks',
    mcpServers: 'extensions.componentType.mcpServers',
    rules: 'extensions.componentType.rules',
    skills: 'extensions.componentType.skills',
  };

  function createFormControllers(ui) {
    const {
      document,
      detailEl,
      state,
      counters,
      t,
      api,
      node,
      button,
      field,
      fillSelect,
      scopeOptionList,
      agentsForKind,
      agentById,
      projectPath,
      setStatus,
      guardDirty,
      abandonEditor,
      refreshInventory,
      renderSelectedDetail,
    } = ui;

    function renderPreviewChoices() {
      const host = detailEl.querySelector('[data-role="preview-choices"]');
      if (!host) return;
      host.replaceChildren();
      if (!state.installItems || !state.installItems.length) return;
      host.appendChild(node('h4', '', t('extensions.previewItems')));
      for (const item of state.installItems) {
        const label = node('label', 'extension-package-choice');
        const check = document.createElement('input');
        check.type = 'checkbox';
        check.name = 'package';
        check.value = item.name;
        check.checked = state.installSelected.has(item.name);
        check.addEventListener('change', () =>
          check.checked
            ? state.installSelected.add(item.name)
            : state.installSelected.delete(item.name),
        );
        const body = node('span', '');
        body.append(node('strong', '', item.name || t('extensions.unnamed')));
        if (item.description) body.append(node('span', '', item.description));
        if (item.components && item.components.length)
          body.append(
            node(
              'span',
              'extension-reason',
              t('extensions.componentCount', { count: item.components.length }),
            ),
          );
        label.append(check, body);
        host.appendChild(label);
      }
    }

    function renderCreateForm() {
      detailEl.replaceChildren(node('h3', '', t('extensions.createTitle')));
      const name = document.createElement('input');
      name.name = 'name';
      name.required = true;
      name.maxLength = 80;
      name.autocomplete = 'off';
      name.placeholder = t('extensions.namePlaceholder');
      const description = document.createElement('input');
      description.name = 'description';
      description.maxLength = 240;
      description.placeholder = t('extensions.descriptionPlaceholder');
      const content = document.createElement('textarea');
      content.name = 'content';
      content.spellcheck = false;
      content.placeholder = t('extensions.createContentPlaceholder');
      const scope = document.createElement('select');
      const target = document.createElement('select');
      const targetOptions = [
        { value: 'shared', label: t('extensions.target.shared') },
        ...agentsForKind('skill').map((agent) => ({
          value: agent.id,
          label: agent.label || agent.id,
        })),
      ];
      fillSelect(target, targetOptions, 'shared');
      const updateCreateScopes = () => {
        const selected = target.value === 'shared' ? 'shared' : agentById(target.value);
        const scopes = helpers.supportedScopes(selected, 'skill', 'create');
        const preferred =
          scope.value && scopes.includes(scope.value)
            ? scope.value
            : state.projectPath && scopes.includes('project')
              ? 'project'
              : scopes[0];
        fillSelect(scope, scopeOptionList(scopes), preferred);
      };
      target.addEventListener('change', updateCreateScopes);
      updateCreateScopes();
      scope.name = 'scope';
      target.name = 'target';
      detailEl.append(
        field(t('extensions.name'), name),
        field(t('extensions.description'), description),
        field(t('extensions.createScope'), scope),
        field(t('extensions.target'), target),
        field(t('extensions.content'), content),
      );
      const actions = node('div', 'extension-actions');
      const save = button(t('extensions.create'), 'primary', async () => {
        if (!name.value.trim()) {
          setStatus(t('extensions.nameRequired'), true);
          return;
        }
        if (scope.value === 'project' && !projectPath()) {
          setStatus(t('extensions.projectRequired'), true);
          return;
        }
        save.disabled = true;
        state.busy = true;
        const controls = [...detailEl.querySelectorAll('input,select,textarea,button')];
        controls.forEach((control) => {
          control.disabled = true;
        });
        try {
          const result = await api().extensionsCreate({
            kind: 'skill',
            name: name.value.trim(),
            description: description.value.trim(),
            content: content.value,
            scope: scope.value,
            agent: target.value,
            projectPath: projectPath(),
          });
          if (!result || !result.ok) {
            setStatus(
              t('extensions.mutationFailed', { error: result && result.error ? result.error : '' }),
              true,
            );
            return;
          }
          abandonEditor();
          state.selectedId = null;
          refreshInventory(true);
          setStatus(
            result.needsNewSession ? t('extensions.needsSession') : t('extensions.created'),
            false,
          );
        } catch (error) {
          setStatus(t('extensions.mutationFailed', { error: error.message || '' }), true);
        } finally {
          state.busy = false;
          controls.forEach((control) => {
            control.disabled = false;
          });
        }
      });
      actions.append(
        save,
        button(t('extensions.cancel'), '', () => {
          if (guardDirty()) {
            abandonEditor();
            renderSelectedDetail();
          }
        }),
      );
      detailEl.append(actions);
      name.focus();
    }

    function renderInstallForm() {
      detailEl.replaceChildren(node('h3', '', t('extensions.installTitle')));
      const source = document.createElement('input');
      source.type = 'text';
      source.name = 'source';
      source.autocomplete = 'off';
      source.placeholder = t('extensions.sourcePlaceholder');
      source.value = state.installSource && state.installLabel ? state.installLabel : '';
      const scope = document.createElement('select');
      const target = document.createElement('select');
      const eligibleAgents = agentsForKind(state.kind);
      const targetOptions = (
        state.kind === 'skill' ? [{ value: 'shared', label: t('extensions.target.shared') }] : []
      ).concat(
        eligibleAgents.map((agent) => ({ value: agent.id, label: agent.label || agent.id })),
      );
      const defaultTarget =
        state.kind === 'skill' ? 'shared' : (eligibleAgents[0] && eligibleAgents[0].id) || '';
      fillSelect(target, targetOptions, defaultTarget);
      const trust = document.createElement('input');
      trust.type = 'checkbox';
      trust.name = 'trust';
      const trustLabel = node('span', '', '');
      const trustField = node('label', 'extension-trust');
      trustField.append(trust, trustLabel);
      let previewBtn;
      let installBtn;
      let previewPending = false;
      const selectedTargetAgent = () =>
        target.value && target.value !== 'shared' ? agentById(target.value) : null;
      const updateTargetCapabilities = () => {
        const selected = target.value === 'shared' ? 'shared' : selectedTargetAgent();
        const scopes = helpers.supportedScopes(selected, state.kind, 'install');
        const preferred =
          scope.value && scopes.includes(scope.value)
            ? scope.value
            : state.projectPath && scopes.includes('project')
              ? 'project'
              : scopes[0];
        fillSelect(scope, scopeOptionList(scopes), preferred);
        const agentDesc = selectedTargetAgent();
        const needsTrust = state.kind === 'plugin' && helpers.requiresPluginTrust(agentDesc);
        trustField.hidden = !needsTrust;
        if (needsTrust && agentDesc) {
          trustLabel.textContent = t('extensions.trustPlugin', {
            agent: agentDesc.label || agentDesc.id,
          });
        }
      };
      function invalidatePreview() {
        counters.previewRequest += 1;
        previewPending = false;
        state.installItems = [];
        state.installSelected = new Set();
        if (previewBtn) previewBtn.disabled = false;
        if (installBtn) installBtn.disabled = false;
        renderPreviewChoices();
      }
      target.addEventListener('change', () => {
        trust.checked = false;
        updateTargetCapabilities();
        invalidatePreview();
      });
      scope.addEventListener('change', invalidatePreview);
      updateTargetCapabilities();
      scope.name = 'scope';
      target.name = 'target';
      source.name = 'source';
      source.addEventListener('input', () => {
        state.installSource = null;
        state.installLabel = '';
        invalidatePreview();
      });
      const choose = button(t('extensions.chooseFolder'), '', async () => {
        if (state.busy) return;
        try {
          const result = await api().extensionsChooseSource();
          if (!result || !result.ok) {
            if (result && result.code !== 'cancelled')
              setStatus(t('extensions.sourceError', { error: result.error || '' }), true);
            return;
          }
          state.installSource = result.source;
          state.installLabel = result.label || t('extensions.localFolder');
          source.value = state.installLabel;
          invalidatePreview();
        } catch (error) {
          setStatus(t('extensions.sourceError', { error: error.message || '' }), true);
        }
      });
      detailEl.append(
        field(t('extensions.source'), source),
        choose,
        field(t('extensions.installScope'), scope),
        field(t('extensions.target'), target),
        trustField,
      );
      previewBtn = button(t('extensions.preview'), 'primary', async () => {
        if (state.busy || previewPending) return;
        const rawSource = state.installSource || source.value.trim();
        if (!rawSource) {
          setStatus(t('extensions.sourceRequired'), true);
          return;
        }
        if (scope.value === 'project' && !projectPath()) {
          setStatus(t('extensions.projectRequired'), true);
          return;
        }
        if (state.kind === 'plugin' && !target.value) {
          setStatus(t('extensions.agentRequired'), true);
          return;
        }
        previewBtn.disabled = true;
        installBtn.disabled = true;
        previewPending = true;
        setStatus(t('extensions.previewing'), false);
        const sourceAtStart = rawSource;
        const request = ++counters.previewRequest;
        const targetAtStart = target.value;
        const scopeAtStart = scope.value;
        const projectAtStart = projectPath();
        try {
          const result = await api().extensionsPreview({
            kind: state.kind,
            source: sourceAtStart,
            agent: target.value || 'shared',
            scope: scope.value,
            projectPath: projectPath(),
          });
          if (
            request !== counters.previewRequest ||
            state.mode !== 'install' ||
            (state.installSource || source.value.trim()) !== sourceAtStart ||
            target.value !== targetAtStart ||
            scope.value !== scopeAtStart ||
            projectPath() !== projectAtStart
          )
            return;
          if (!result || !result.ok) {
            state.installItems = [];
            setStatus(
              t('extensions.previewFailed', { error: result && result.error ? result.error : '' }),
              true,
            );
          } else {
            state.installItems = Array.isArray(result.items)
              ? result.items
              : result.item
                ? [result.item]
                : [];
            state.installSelected = new Set(state.installItems.map((item) => item.name));
            setStatus(
              state.installItems.length
                ? t('extensions.previewReady', { count: state.installItems.length })
                : t('extensions.previewEmpty'),
              !state.installItems.length,
            );
            renderPreviewChoices();
          }
        } catch (error) {
          if (request === counters.previewRequest)
            setStatus(t('extensions.previewFailed', { error: error.message || '' }), true);
        } finally {
          if (request === counters.previewRequest) {
            previewPending = false;
            previewBtn.disabled = false;
            installBtn.disabled = false;
          }
        }
      });
      installBtn = button(t('extensions.installSelected'), 'primary', async () => {
        if (state.busy) return;
        const chosen = state.installItems.filter((item) => state.installSelected.has(item.name));
        const rawSource = state.installSource || source.value.trim();
        if (!chosen.length) {
          setStatus(t('extensions.selectPackages'), true);
          return;
        }
        if (scope.value === 'project' && !projectPath()) {
          setStatus(t('extensions.projectRequired'), true);
          return;
        }
        if (state.kind === 'plugin' && !target.value) {
          setStatus(t('extensions.agentRequired'), true);
          return;
        }
        const targetDescriptor = selectedTargetAgent();
        const needsTrust = state.kind === 'plugin' && helpers.requiresPluginTrust(targetDescriptor);
        if (needsTrust && !trust.checked) {
          setStatus(
            t('extensions.trustRequired', {
              agent: (targetDescriptor && (targetDescriptor.label || targetDescriptor.id)) || '',
            }),
            true,
          );
          return;
        }
        installBtn.disabled = true;
        state.busy = true;
        const targetAgent = target.value || 'shared';
        const targetScope = scope.value;
        const targetProject = projectPath();
        const kind = state.kind;
        const trusted = needsTrust && trust.checked;
        const controls = [...detailEl.querySelectorAll('input,select,textarea,button')];
        controls.forEach((control) => {
          control.disabled = true;
        });
        const failures = [];
        let successes = 0;
        let needsNewSession = false;
        for (const item of chosen) {
          try {
            const result = await api().extensionsInstall({
              kind,
              source: rawSource,
              name: item.name,
              scope: targetScope,
              agent: targetAgent,
              projectPath: targetProject,
              ...(trusted ? { trust: true } : {}),
            });
            if (!result || !result.ok)
              failures.push(
                t('extensions.installFailedItem', {
                  name: item.name,
                  error: result && result.error ? result.error : '',
                }),
              );
            else {
              successes += 1;
              needsNewSession = needsNewSession || !!result.needsNewSession;
            }
          } catch (error) {
            failures.push(
              t('extensions.installFailedItem', { name: item.name, error: error.message || '' }),
            );
          }
        }
        state.busy = false;
        controls.forEach((control) => {
          control.disabled = false;
        });
        if (successes) {
          abandonEditor();
          state.selectedId = null;
          refreshInventory(true);
        }
        if (failures.length)
          setStatus(
            t('extensions.installPartial', { failed: failures.length }) +
              ' ' +
              failures.join(' · '),
            true,
          );
        else
          setStatus(
            needsNewSession ? t('extensions.needsSession') : t('extensions.installed'),
            false,
          );
      });
      const actions = node('div', 'extension-actions');
      actions.append(
        previewBtn,
        installBtn,
        button(t('extensions.cancel'), '', () => {
          if (guardDirty()) {
            abandonEditor();
            renderSelectedDetail();
          }
        }),
      );
      detailEl.append(actions);
      const choices = node('div', 'extension-preview-choices');
      choices.dataset.role = 'preview-choices';
      detailEl.append(choices);
      renderPreviewChoices();
      source.focus();
    }

    return { renderCreateForm, renderInstallForm };
  }

  function mountExtensions(env) {
    const window = env.window;
    const document = env.document;
    const $ = (id) => document.getElementById(id);
    const overlay = $('extensions');
    const listEl = $('extensions-list');
    const detailEl = $('extensions-detail');
    const statusEl = $('extensions-status');
    const countsEl = $('extensions-counts');
    const projectEl = $('extensions-project');
    const agentEl = $('extensions-agent');
    const scopeEl = $('extensions-scope');
    const stateEl = $('extensions-state');
    const searchEl = $('extensions-search');
    const closeBtn = $('extensions-close');
    const railBtn = $('extensions-btn');
    const createBtn = $('extensions-create');
    const installBtn = $('extensions-install');
    const tabs = [...document.querySelectorAll('#extensions-tabs [data-kind]')];

    const state = {
      kind: 'skill',
      projectPath: null,
      agent: '',
      scope: 'all',
      filter: 'all',
      search: '',
      projects: [],
      agents: [],
      skills: [],
      plugins: [],
      selectedId: null,
      mode: 'detail',
      detail: null,
      cleanContent: '',
      revision: null,
      loading: false,
      opened: false,
      busy: false,
    };
    let listRequest = 0;
    let detailRequest = 0;
    const counters = { previewRequest: 0 };
    let openFocus = null;
    let discardApprovedDraft = null;

    const t = (key, vars) => window.t(key, vars);
    const api = () => window.api || {};
    const inventory = () => (state.kind === 'skill' ? state.skills : state.plugins);
    const selectedItem = () => inventory().find((item) => item.id === state.selectedId) || null;
    const agentsForKind = (kind = state.kind) =>
      state.agents.filter((agent) => helpers.supportsKind(agent, kind));
    const agentById = (id) => state.agents.find((entry) => entry.id === id) || null;
    const agentFor = (item) => {
      const candidates = agentsForKind(state.kind);
      return (
        candidates.find((agent) => item && agent.id === item.source) ||
        candidates.find(
          (agent) =>
            agent.id === state.agent &&
            (!item || (item.agents || []).some((row) => row.id === agent.id)),
        ) ||
        candidates.find(
          (agent) => item && (item.agents || []).some((row) => row.id === agent.id),
        ) ||
        candidates[0] ||
        state.agents[0] ||
        null
      );
    };
    const projectPath = () => state.projectPath || null;
    function node(tag, className, text) {
      const el = document.createElement(tag);
      if (className) el.className = className;
      if (text != null) el.textContent = text;
      return el;
    }

    function button(label, className, onClick) {
      const el = node('button', className, label);
      el.type = 'button';
      el.addEventListener('click', onClick);
      return el;
    }

    function field(label, control) {
      const wrap = node('label', 'extension-field');
      wrap.append(node('span', '', label), control);
      return wrap;
    }

    function fillSelect(select, options, value) {
      select.replaceChildren();
      for (const option of options) {
        const el = node('option', '', option.label);
        el.value = option.value;
        el.selected = option.value === value;
        select.appendChild(el);
      }
      if (select.value !== value && options.length) select.value = options[0].value;
    }

    function tStatus(value) {
      const keys = {
        enabled: 'extensions.availability.enabled',
        disabled: 'extensions.availability.disabled',
        unsupported: 'extensions.availability.unsupported',
        unknown: 'extensions.availability.unknown',
        missing: 'extensions.availability.missing',
        mixed: 'extensions.availability.mixed',
      };
      return t(keys[value] || keys.unknown);
    }

    function itemStatus(item, agentId) {
      if (agentId)
        return helpers.availability((item.agents || []).find((row) => row.id === agentId));
      const rows = item.agents || [];
      if (!rows.length) return 'missing';
      const states = rows.map(helpers.availability);
      if (state.filter !== 'all' && states.includes(state.filter)) return state.filter;
      const distinct = [...new Set(states)];
      return distinct.length === 1 ? distinct[0] : 'mixed';
    }

    function visibleItems() {
      const query = state.search.trim().toLocaleLowerCase();
      return inventory().filter((item) => {
        if (state.scope !== 'all' && item.scope !== state.scope) return false;
        if (state.filter !== 'all') {
          const rows = item.agents || [];
          const statuses = state.agent
            ? [itemStatus(item, state.agent)]
            : rows.length
              ? rows.map(helpers.availability)
              : ['missing'];
          if (!statuses.includes(state.filter)) return false;
        }
        if (!query) return true;
        return (String(item.name || '') + ' ' + String(item.description || ''))
          .toLocaleLowerCase()
          .includes(query);
      });
    }

    function formIsDirty() {
      if (state.mode === 'create') {
        return !!(
          detailEl.querySelector('[name="name"]')?.value ||
          detailEl.querySelector('[name="description"]')?.value ||
          detailEl.querySelector('[name="content"]')?.value
        );
      }
      if (state.mode === 'install') {
        return (
          !!state.installSource ||
          !!detailEl.querySelector('[name="source"]')?.value ||
          detailEl.querySelectorAll('[name="package"]:checked').length > 0 ||
          !!detailEl.querySelector('[name="trust"]')?.checked
        );
      }
      return false;
    }

    function dirty() {
      const editor = detailEl.querySelector('[name="content"]');
      return editor && state.mode === 'detail'
        ? helpers.isDirty(editor.value, state.cleanContent)
        : formIsDirty();
    }

    function draftSignature() {
      if (state.mode === 'detail') return detailEl.querySelector('[name="content"]')?.value || '';
      if (state.mode === 'create')
        return JSON.stringify([
          'create',
          detailEl.querySelector('[name="name"]')?.value || '',
          detailEl.querySelector('[name="description"]')?.value || '',
          detailEl.querySelector('[name="content"]')?.value || '',
          detailEl.querySelector('[name="scope"]')?.value || '',
          detailEl.querySelector('[name="target"]')?.value || '',
        ]);
      if (state.mode === 'install')
        return JSON.stringify([
          'install',
          String(state.installSource || ''),
          detailEl.querySelector('[name="source"]')?.value || '',
          [...(state.installSelected || [])].sort(),
          detailEl.querySelector('[name="scope"]')?.value || '',
          detailEl.querySelector('[name="target"]')?.value || '',
          !!detailEl.querySelector('[name="trust"]')?.checked,
        ]);
      return '';
    }

    function abandonEditor() {
      state.mode = 'detail';
      state.installSource = null;
      state.installLabel = '';
      state.installItems = [];
      state.installSelected = new Set();
    }

    function guardDirty() {
      if (state.busy) return false;
      if (!dirty()) return true;
      if (!window.confirm(t('extensions.dirty'))) return false;
      discardApprovedDraft = null;
      abandonEditor();
      return true;
    }

    function renderProjectOptions(selected) {
      const options = [{ value: '', label: t('extensions.project.global') }];
      for (const project of state.projects) {
        if (project && project.path)
          options.push({ value: project.path, label: project.name || project.path });
      }
      fillSelect(projectEl, options, selected || '');
    }

    function scopeOptionList(scopes) {
      const labels = {
        global: t('extensions.scope.global'),
        project: t('extensions.scope.project'),
      };
      return scopes
        .filter((scope) => scope === 'global' || scope === 'project')
        .map((scope) => ({ value: scope, label: labels[scope] }));
    }

    function renderFilterOptions() {
      const capable = agentsForKind(state.kind);
      if (state.agent && !capable.some((agent) => agent.id === state.agent)) state.agent = '';
      fillSelect(
        agentEl,
        [
          { value: '', label: t('extensions.agent.all') },
          ...capable.map((agent) => ({ value: agent.id, label: agent.label || agent.id })),
        ],
        state.agent,
      );
      const scopeUnion = new Set();
      if (state.kind === 'skill' || !capable.length) {
        scopeUnion.add('global');
        scopeUnion.add('project');
      } else {
        for (const agent of capable) {
          for (const s of helpers.supportedScopes(agent, state.kind, 'filter')) scopeUnion.add(s);
        }
      }
      const scopes = ['global', 'project'].filter((s) => scopeUnion.has(s));
      if (state.scope !== 'all' && !scopes.includes(state.scope)) state.scope = 'all';
      fillSelect(
        scopeEl,
        [{ value: 'all', label: t('extensions.scope.all') }, ...scopeOptionList(scopes)],
        state.scope,
      );
      fillSelect(
        stateEl,
        [
          { value: 'all', label: t('extensions.state.all') },
          { value: 'enabled', label: t('extensions.availability.enabled') },
          { value: 'disabled', label: t('extensions.availability.disabled') },
          { value: 'unsupported', label: t('extensions.availability.unsupported') },
          { value: 'unknown', label: t('extensions.availability.unknown') },
          { value: 'missing', label: t('extensions.availability.missing') },
        ],
        state.filter,
      );
    }

    function renderTabs() {
      const skillCount = state.skills.length;
      const pluginCount = state.plugins.length;
      for (const tab of tabs) {
        const kind = tab.dataset.kind;
        tab.setAttribute('aria-selected', String(kind === state.kind));
        tab.tabIndex = kind === state.kind ? 0 : -1;
        tab.textContent =
          t(kind === 'skill' ? 'extensions.skills' : 'extensions.plugins') +
          ' · ' +
          (kind === 'skill' ? skillCount : pluginCount);
      }
      $('extensions-tabs').setAttribute('aria-label', t('extensions.tabs'));
      detailEl.setAttribute(
        'aria-labelledby',
        'extensions-tab-' + (state.kind === 'skill' ? 'skills' : 'plugins'),
      );
      listEl.setAttribute('aria-label', t('extensions.list'));
      createBtn.classList.toggle('hidden', state.kind !== 'skill');
    }

    function sourceLabel(item) {
      if (!item || !item.source) return '';
      if (item.source === 'shared') return t('extensions.source.shared');
      if (item.source === 'system') return t('extensions.source.system');
      if (item.source === 'plugin') return t('extensions.source.plugin');
      const agent = state.agents.find((entry) => entry.id === item.source);
      return agent
        ? t('extensions.source.agent', { name: agent.label || agent.id })
        : String(item.source);
    }

    function renderList() {
      const items = visibleItems();
      countsEl.textContent = t('extensions.counts', {
        shown: items.length,
        total: inventory().length,
        skills: state.skills.length,
        plugins: state.plugins.length,
      });
      listEl.replaceChildren();
      if (state.loading) {
        listEl.appendChild(node('p', 'extension-empty', t('extensions.loading')));
        return;
      }
      if (!items.length) {
        listEl.appendChild(
          node(
            'p',
            'extension-empty',
            inventory().length ? t('extensions.noMatches') : t('extensions.empty'),
          ),
        );
        return;
      }
      for (const item of items) {
        const row = button(
          '',
          'extension-row' + (item.id === state.selectedId ? ' selected' : ''),
          () => selectItem(item.id),
        );
        row.setAttribute('aria-pressed', String(item.id === state.selectedId));
        row.append(node('strong', 'extension-row-name', item.name || t('extensions.unnamed')));
        row.append(
          node(
            'span',
            'extension-row-description',
            item.description || t('extensions.noDescription'),
          ),
        );
        const meta = node('span', 'extension-row-meta');
        meta.append(
          node(
            'span',
            'extension-badge',
            item.scope === 'project' ? t('extensions.scope.project') : t('extensions.scope.global'),
          ),
        );
        meta.append(node('span', 'extension-badge', sourceLabel(item)));
        meta.append(
          node(
            'span',
            'extension-badge extension-state-' + itemStatus(item, state.agent),
            tStatus(itemStatus(item, state.agent)),
          ),
        );
        row.appendChild(meta);
        listEl.appendChild(row);
      }
    }

    function setStatus(message, error) {
      statusEl.textContent = message || '';
      statusEl.classList.toggle('error', !!error);
    }

    function renderPluginDetails(item) {
      const components = state.detail.components || item.components || [];
      const bundledSkills = state.detail.bundledSkills || item.bundledSkills || [];
      const groups = helpers
        .groupComponents(components, state.detail.componentGroups || item.componentGroups)
        .filter((group) => group.type !== 'skills' || !bundledSkills.length);
      if (groups.length) {
        detailEl.appendChild(node('h4', '', t('extensions.components')));
        const list = node('ul', 'extension-component-groups');
        for (const group of groups) {
          const entry = node('li', 'extension-component-group');
          const typeKey = componentTypeLabels[group.type];
          entry.appendChild(node('strong', '', typeKey ? t(typeKey) : group.type));
          const names = node('ul', 'extension-component-items');
          for (const component of group.items) {
            const componentRow = node('li', 'extension-component-item');
            componentRow.appendChild(node('span', '', component.name));
            if (component.description)
              componentRow.appendChild(node('small', '', component.description));
            names.appendChild(componentRow);
          }
          entry.appendChild(names);
          list.appendChild(entry);
        }
        detailEl.appendChild(list);
      }
      if (bundledSkills.length) {
        detailEl.appendChild(node('h4', '', t('extensions.bundledSkills')));
        const list = node('ul', 'extension-bundled-skills');
        for (const skill of bundledSkills) {
          const entry = node('li', 'extension-bundled-skill');
          const name = typeof skill === 'string' ? skill : skill && skill.name;
          const description = skill && typeof skill === 'object' ? skill.description : '';
          entry.appendChild(node('strong', '', name || t('extensions.unnamed')));
          if (description) entry.appendChild(node('span', '', description));
          list.appendChild(entry);
        }
        detailEl.appendChild(list);
      }
      if (typeof state.detail.content === 'string' && state.detail.content) {
        const pre = node('pre', 'extension-content');
        pre.textContent = state.detail.content;
        detailEl.appendChild(pre);
      }
    }

    function renderSelectedDetail() {
      if (!state.detail) {
        detailEl.replaceChildren(node('p', 'extension-empty', t('extensions.select')));
        return;
      }
      const item = state.detail.item || selectedItem();
      if (!item) {
        detailEl.replaceChildren(node('p', 'extension-empty', t('extensions.select')));
        return;
      }
      detailEl.replaceChildren();
      const header = node('div', 'extension-detail-head');
      const title = node('h3', '', item.name || t('extensions.unnamed'));
      header.append(title);
      if (!item.editable)
        header.append(node('span', 'extension-badge readonly', t('extensions.readOnly')));
      if (item.version)
        header.append(
          node('span', 'extension-badge', t('extensions.version', { version: item.version })),
        );
      detailEl.appendChild(header);
      if (item.description)
        detailEl.appendChild(node('p', 'extension-description', item.description));

      const meta = node('dl', 'extension-meta');
      if (item.path) {
        meta.append(node('dt', '', t('extensions.path')), node('dd', '', item.path));
      }
      if (item.scope) {
        meta.append(
          node('dt', '', t('extensions.scope.label')),
          node(
            'dd',
            '',
            item.scope === 'project' ? t('extensions.scope.project') : t('extensions.scope.global'),
          ),
        );
      }
      if (item.source) {
        meta.append(
          node('dt', '', t('extensions.source.label')),
          node('dd', '', sourceLabel(item)),
        );
      }
      if (item.pluginId) {
        meta.append(node('dt', '', t('extensions.pluginOwner')), node('dd', '', item.pluginId));
      }
      if (meta.childNodes.length) detailEl.appendChild(meta);

      if (item.source === 'shared')
        detailEl.appendChild(node('p', 'extension-note', t('extensions.sharedNote')));
      const availability = node('section', 'extension-availability');
      const context = state.projectPath
        ? (state.projects.find((project) => project.path === state.projectPath) || {}).name ||
          state.projectPath
        : t('extensions.context.global');
      availability.appendChild(node('h4', '', t('extensions.availability.title', { context })));
      availability.dataset.detail = 'availability';
      detailEl.appendChild(availability);
      renderAvailability(availability, item);

      if (
        state.kind === 'skill' &&
        item.editable &&
        item.source !== 'plugin' &&
        state.detail.content != null
      ) {
        const editor = node('textarea', 'extension-editor');
        editor.name = 'content';
        editor.setAttribute('aria-label', t('extensions.content'));
        editor.spellcheck = false;
        editor.value = state.detail.content;
        editor.addEventListener('input', () => {
          const save = detailEl.querySelector('[data-action="save"]');
          if (save) save.disabled = !helpers.isDirty(editor.value, state.cleanContent);
        });
        detailEl.append(field(t('extensions.content'), editor));
        const actions = node('div', 'extension-actions');
        const save = button(t('extensions.save'), 'primary', saveSkill);
        save.dataset.action = 'save';
        save.disabled = !helpers.isDirty(editor.value, state.cleanContent);
        actions.append(save);
        detailEl.append(actions);
      } else if (state.kind === 'plugin') {
        renderPluginDetails(item);
      } else if (state.detail.content != null && !item.editable) {
        const pre = node('pre', 'extension-content');
        pre.textContent = String(state.detail.content);
        detailEl.appendChild(pre);
      }

      const actions = node('div', 'extension-actions');
      if (state.kind === 'skill' && item.removable && item.source === 'shared') {
        actions.append(button(t('extensions.removeWhole'), 'danger', () => removeWhole(item)));
      }
      detailEl.appendChild(actions);
      const removeTargets = (item.agents || []).filter(
        (entry) => item.removable && entry.id === item.source,
      );
      for (const target of removeTargets) {
        const remove = button(
          t('extensions.removeFor', { agent: target.label || target.id }),
          'danger',
          () => removeForAgent(item, target),
        );
        detailEl.appendChild(remove);
      }
    }

    function renderAvailability(host, item) {
      host.querySelectorAll('.extension-agent-state').forEach((row) => row.remove());
      for (const agent of agentsForKind(state.kind)) {
        const row = (item.agents || []).find((entry) => entry.id === agent.id);
        const line = node('div', 'extension-agent-state');
        const label = node('span', 'extension-agent-name', agent.label || agent.id);
        line.appendChild(label);
        const status = helpers.availability(row);
        if (row && row.toggle && typeof row.enabled === 'boolean') {
          const toggleLabel = node('label', 'extension-toggle');
          const checkbox = document.createElement('input');
          checkbox.type = 'checkbox';
          checkbox.checked = row.enabled;
          checkbox.setAttribute(
            'aria-label',
            t(row.enabled ? 'extensions.disableFor' : 'extensions.enableFor', {
              agent: agent.label || agent.id,
            }),
          );
          checkbox.addEventListener('change', () => changeEnabled(item, agent, row, checkbox));
          toggleLabel.append(
            checkbox,
            node('span', '', tStatus(row.enabled ? 'enabled' : 'disabled')),
          );
          line.appendChild(toggleLabel);
        } else {
          line.appendChild(
            node('span', 'extension-state-label extension-state-' + status, tStatus(status)),
          );
          if (row && row.reason) line.appendChild(node('span', 'extension-reason', row.reason));
        }
        host.appendChild(line);
      }
    }

    async function changeEnabled(item, agent, row, checkbox) {
      if (state.busy) {
        checkbox.checked = row.enabled;
        return;
      }
      state.busy = true;
      checkbox.disabled = true;
      const desired = checkbox.checked;
      try {
        const result = await helpers.setEnabled(
          api(),
          {
            kind: state.kind,
            id: item.id,
            agent: agent.id,
            scope: item.scope,
            projectPath: projectPath(),
          },
          row,
          desired,
          inventory(),
        );
        if (!result || !result.ok) {
          checkbox.checked = !desired;
          setStatus(
            t('extensions.toggleFailed', { error: result && result.error ? result.error : '' }),
            true,
          );
        } else {
          setStatus(
            result.needsNewSession ? t('extensions.needsSession') : t('extensions.saved'),
            false,
          );
          const host = detailEl.querySelector('[data-detail="availability"]');
          if (host) renderAvailability(host, item);
          renderList();
        }
      } catch (error) {
        checkbox.checked = !desired;
        setStatus(t('extensions.toggleFailed', { error: error.message || '' }), true);
      } finally {
        state.busy = false;
        checkbox.disabled = false;
      }
    }

    async function loadDetail(id) {
      const item = inventory().find((entry) => entry.id === id);
      if (!item) return;
      const request = ++detailRequest;
      const requestedKind = state.kind;
      const requestedPath = projectPath();
      state.selectedId = id;
      state.detail = null;
      state.mode = 'detail';
      detailEl.replaceChildren(node('p', 'extension-empty', t('extensions.loadingDetail')));
      renderList();
      try {
        const result = await api().extensionsRead({
          kind: requestedKind,
          id,
          agent: (agentFor(item) || {}).id || 'shared',
          scope: item.scope,
          projectPath: requestedPath,
        });
        if (
          !helpers.isCurrent(request, detailRequest) ||
          state.selectedId !== id ||
          state.kind !== requestedKind ||
          projectPath() !== requestedPath
        )
          return;
        if (!result || !result.ok) {
          state.detail = { item };
          renderSelectedDetail();
          setStatus(
            t('extensions.readFailed', { error: result && result.error ? result.error : '' }),
            true,
          );
          return;
        }
        const loadedItem = result.item || item;
        state.detail = {
          item: loadedItem,
          content: result.content != null ? result.content : loadedItem.content,
          components: result.components || loadedItem.components || [],
          componentGroups: result.componentGroups || loadedItem.componentGroups || null,
          bundledSkills: result.bundledSkills || loadedItem.bundledSkills || [],
        };
        state.cleanContent = typeof state.detail.content === 'string' ? state.detail.content : '';
        state.revision = result.revision || null;
        renderSelectedDetail();
        if ((result.warnings || []).length) setStatus(result.warnings.join(' · '), true);
      } catch (error) {
        if (
          !helpers.isCurrent(request, detailRequest) ||
          state.selectedId !== id ||
          state.kind !== requestedKind ||
          projectPath() !== requestedPath
        )
          return;
        state.detail = { item };
        renderSelectedDetail();
        setStatus(t('extensions.readFailed', { error: error.message || '' }), true);
      }
    }

    function selectItem(id) {
      if (id === state.selectedId) return;
      if (!guardDirty()) return;
      state.selectedId = id;
      setStatus('', false);
      loadDetail(id);
    }

    function refreshInventory(keepStatus) {
      const request = ++listRequest;
      detailRequest += 1;
      const requestedPath = projectPath();
      state.loading = true;
      state.skills = [];
      state.plugins = [];
      state.detail = null;
      listEl.replaceChildren(node('p', 'extension-empty', t('extensions.loading')));
      renderTabs();
      renderList();
      detailEl.replaceChildren(node('p', 'extension-empty', t('extensions.loading')));
      if (!keepStatus) setStatus('', false);
      Promise.resolve(api().extensionsList({ projectPath: requestedPath }))
        .then((result) => {
          if (!helpers.isCurrent(request, listRequest) || requestedPath !== projectPath()) return;
          state.loading = false;
          if (!result || !result.ok) {
            state.skills = [];
            state.plugins = [];
            state.agents = [];
            renderFilterOptions();
            renderTabs();
            renderList();
            detailEl.replaceChildren(node('p', 'extension-empty', t('extensions.loadFailed')));
            setStatus(
              t('extensions.loadError', { error: result && result.error ? result.error : '' }),
              true,
            );
            return;
          }
          state.skills = Array.isArray(result.skills) ? result.skills : [];
          state.plugins = Array.isArray(result.plugins) ? result.plugins : [];
          state.agents = Array.isArray(result.agents) ? result.agents : [];
          if (state.agent && !state.agents.some((agent) => agent.id === state.agent))
            state.agent = '';
          renderFilterOptions();
          renderTabs();
          const items = visibleItems();
          state.selectedId = items.some((item) => item.id === state.selectedId)
            ? state.selectedId
            : (items[0] || {}).id || null;
          renderList();
          if (state.selectedId) loadDetail(state.selectedId);
          else {
            state.detail = null;
            detailEl.replaceChildren(
              node(
                'p',
                'extension-empty',
                inventory().length ? t('extensions.noMatches') : t('extensions.empty'),
              ),
            );
          }
          const warnings = Array.isArray(result.warnings) ? result.warnings : [];
          if (warnings.length) setStatus(warnings.join(' · '), true);
          else if (!keepStatus) setStatus('', false);
        })
        .catch((error) => {
          if (!helpers.isCurrent(request, listRequest)) return;
          state.loading = false;
          renderList();
          detailEl.replaceChildren(node('p', 'extension-empty', t('extensions.loadFailed')));
          setStatus(t('extensions.loadError', { error: error.message || '' }), true);
        });
    }

    function selectKind(kind) {
      if (kind === state.kind || !guardDirty()) return;
      state.kind = kind;
      state.selectedId = null;
      state.detail = null;
      renderFilterOptions();
      renderTabs();
      renderList();
      const selection = helpers.kindSelection(visibleItems(), inventory().length);
      if (selection.id) loadDetail(selection.id);
      else detailEl.replaceChildren(node('p', 'extension-empty', t(selection.message)));
    }

    function transitionFilter(key, value, control, previous) {
      if (state.busy) {
        control.value = previous;
        return;
      }
      const old = state[key];
      if (value === old) return;
      const hadDraft = dirty();
      if (!guardDirty()) {
        control.value = previous;
        return;
      }
      const preserveForm = state.mode !== 'detail';
      state[key] = value;
      const items = visibleItems();
      const selectionChanged = !preserveForm && !items.some((item) => item.id === state.selectedId);
      if (selectionChanged) {
        state.selectedId = (items[0] || {}).id || null;
      }
      renderList();
      if (hadDraft || selectionChanged) {
        state.detail = null;
        if (state.selectedId) loadDetail(state.selectedId);
        else renderSelectedDetail();
      }
    }

    const forms = createFormControllers({
      document,
      detailEl,
      state,
      counters,
      t,
      api,
      node,
      button,
      field,
      fillSelect,
      scopeOptionList,
      agentsForKind,
      agentById,
      projectPath,
      setStatus,
      guardDirty,
      abandonEditor,
      refreshInventory,
      renderSelectedDetail,
    });

    function startCreate() {
      if (!guardDirty()) return;
      state.mode = 'create';
      forms.renderCreateForm();
    }

    function startInstall() {
      if (!guardDirty()) return;
      state.mode = 'install';
      state.installSource = null;
      state.installLabel = '';
      state.installItems = [];
      state.installSelected = new Set();
      forms.renderInstallForm();
    }

    async function saveSkill() {
      if (state.busy) return;
      const editor = detailEl.querySelector('[name="content"]');
      const item = selectedItem();
      if (!editor || !item || !state.detail) return;
      const target = agentFor(item);
      const save = detailEl.querySelector('[data-action="save"]');
      if (save) save.disabled = true;
      state.busy = true;
      try {
        const result = await api().extensionsWrite({
          kind: 'skill',
          id: item.id,
          agent: target ? target.id : 'shared',
          scope: item.scope,
          projectPath: projectPath(),
          content: editor.value,
          revision: state.revision,
        });
        if (!result || !result.ok) {
          setStatus(
            t('extensions.saveFailed', { error: result && result.error ? result.error : '' }),
            true,
          );
          if (save) save.disabled = !dirty();
          return;
        }
        state.cleanContent = editor.value;
        state.detail.content = editor.value;
        state.revision = result.revision || state.revision;
        if (result.needsNewSession) setStatus(t('extensions.needsSession'), false);
        else setStatus(t('extensions.saved'), false);
        if (save) save.disabled = true;
      } catch (error) {
        setStatus(t('extensions.saveFailed', { error: error.message || '' }), true);
        if (save) save.disabled = !dirty();
      } finally {
        state.busy = false;
      }
    }

    async function removeForAgent(item, agent) {
      if (state.busy || !guardDirty()) return;
      if (
        !window.confirm(
          t('extensions.confirmRemoveAgent', { name: item.name, agent: agent.label || agent.id }),
        )
      )
        return;
      state.busy = true;
      try {
        const result = await api().extensionsRemove({
          kind: state.kind,
          id: item.id,
          agent: agent.id,
          projectPath: projectPath(),
        });
        if (!result || !result.ok) {
          setStatus(
            t('extensions.removeFailed', { error: result && result.error ? result.error : '' }),
            true,
          );
          return;
        }
        setStatus(
          result.needsNewSession ? t('extensions.needsSession') : t('extensions.removed'),
          false,
        );
        refreshInventory(true);
      } catch (error) {
        setStatus(t('extensions.removeFailed', { error: error.message || '' }), true);
      } finally {
        state.busy = false;
      }
    }

    async function removeWhole(item) {
      if (state.busy || !guardDirty()) return;
      const consumers = (item.agents || [])
        .filter((agent) => agent.enabled !== false)
        .map((agent) =>
          agent.enabled === true
            ? agent.label || agent.id
            : t('extensions.unknownConsumer', { agent: agent.label || agent.id }),
        );
      const consumerText = consumers.length ? consumers.join(', ') : t('extensions.noConsumers');
      if (
        !window.confirm(
          t('extensions.confirmRemoveWhole', { name: item.name, consumers: consumerText }),
        )
      )
        return;
      state.busy = true;
      try {
        const result = await api().extensionsRemove({
          kind: state.kind,
          id: item.id,
          all: true,
          projectPath: projectPath(),
        });
        if (!result || !result.ok) {
          setStatus(
            t('extensions.removeFailed', { error: result && result.error ? result.error : '' }),
            true,
          );
          return;
        }
        state.selectedId = null;
        setStatus(
          result.needsNewSession ? t('extensions.needsSession') : t('extensions.removed'),
          false,
        );
        refreshInventory(true);
      } catch (error) {
        setStatus(t('extensions.removeFailed', { error: error.message || '' }), true);
      } finally {
        state.busy = false;
      }
    }

    function open(options) {
      const opts = options || {};
      if (state.opened) return;
      openFocus = document.activeElement;
      state.projects = Array.isArray(opts.projects)
        ? opts.projects.filter((project) => project && project.path)
        : [];
      const validProject = state.projects.find((project) => project.path === opts.projectPath);
      state.projectPath = validProject ? validProject.path : null;
      state.agent = opts.agent || '';
      state.scope = 'all';
      state.filter = 'all';
      state.search = '';
      state.selectedId = null;
      state.kind = 'skill';
      state.mode = 'detail';
      state.skills = [];
      state.plugins = [];
      state.agents = [];
      state.detail = null;
      searchEl.value = '';
      renderProjectOptions(state.projectPath || '');
      renderTabs();
      renderFilterOptions();
      overlay.classList.remove('hidden');
      overlay.setAttribute('aria-hidden', 'false');
      state.opened = true;
      refreshInventory();
      searchEl.focus();
    }

    function canClose() {
      if (!state.opened) return true;
      if (state.busy) return false;
      if (!dirty()) {
        discardApprovedDraft = null;
        return true;
      }
      if (!window.confirm(t('extensions.dirty'))) return false;
      discardApprovedDraft = draftSignature();
      return true;
    }

    function close() {
      if (!state.opened) return true;
      if (state.busy) return false;
      if (
        dirty() &&
        draftSignature() !== discardApprovedDraft &&
        !window.confirm(t('extensions.dirty'))
      )
        return false;
      discardApprovedDraft = null;
      state.opened = false;
      state.detail = null;
      overlay.classList.add('hidden');
      overlay.setAttribute('aria-hidden', 'true');
      detailRequest += 1;
      listRequest += 1;
      counters.previewRequest += 1;
      if (openFocus && typeof openFocus.focus === 'function') openFocus.focus();
      else if (railBtn) railBtn.focus();
      return true;
    }

    closeBtn.addEventListener('click', close);
    createBtn.addEventListener('click', startCreate);
    installBtn.addEventListener('click', startInstall);
    overlay.addEventListener('mousedown', (event) => {
      if (event.target === overlay) close();
    });
    tabs.forEach((tab) => {
      tab.addEventListener('click', () => selectKind(tab.dataset.kind));
      tab.addEventListener('keydown', (event) => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
        const next = tabs.find((entry) => entry !== tab);
        if (next) {
          event.preventDefault();
          selectKind(next.dataset.kind);
          next.focus();
        }
      });
    });
    projectEl.addEventListener('change', () => {
      const previous = state.projectPath || '';
      const next = projectEl.value;
      if (!guardDirty()) {
        projectEl.value = previous;
        return;
      }
      state.projectPath = next || null;
      state.selectedId = null;
      refreshInventory();
    });
    agentEl.addEventListener('change', () =>
      transitionFilter('agent', agentEl.value, agentEl, state.agent),
    );
    scopeEl.addEventListener('change', () =>
      transitionFilter('scope', scopeEl.value, scopeEl, state.scope),
    );
    stateEl.addEventListener('change', () =>
      transitionFilter('filter', stateEl.value, stateEl, state.filter),
    );
    searchEl.addEventListener('change', () =>
      transitionFilter('search', searchEl.value, searchEl, state.search),
    );
    document.addEventListener(
      'keydown',
      (event) => {
        if (!state.opened) return;
        if (event.key === 'Escape') {
          close();
          event.stopPropagation();
        }
        if (event.key === 'Tab') {
          const focusable = [
            ...overlay.querySelectorAll(
              'button:not(:disabled):not(.hidden), input:not(:disabled), select:not(:disabled), textarea:not(:disabled)',
            ),
          ].filter((element) => !element.closest('[hidden]'));
          if (!focusable.length) return;
          const first = focusable[0];
          const last = focusable[focusable.length - 1];
          if (event.shiftKey && document.activeElement === first) {
            event.preventDefault();
            last.focus();
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first.focus();
          }
        }
      },
      true,
    );
    if (window.ui && window.ui.onChange)
      window.ui.onChange((kind) => {
        if (kind === 'language' && state.opened) {
          const editorValue = detailEl.querySelector('[name="content"]')?.value;
          renderProjectOptions(state.projectPath || '');
          renderFilterOptions();
          renderTabs();
          renderList();
          if (state.mode === 'detail') {
            renderSelectedDetail();
            const editor = detailEl.querySelector('[name="content"]');
            if (editor && editorValue != null) {
              editor.value = editorValue;
              const save = detailEl.querySelector('[data-action="save"]');
              if (save) save.disabled = !helpers.isDirty(editor.value, state.cleanContent);
            }
          }
        }
      });

    return { open, close, canClose };
  }

  if (typeof document === 'undefined' || typeof window === 'undefined') {
    if (typeof document === 'undefined' && typeof module === 'object' && module.exports) {
      module.exports = Object.assign({}, helpers, { mountExtensions });
    }
    return;
  }

  window.TabDeskExtensions = mountExtensions({ window, document });
})();
