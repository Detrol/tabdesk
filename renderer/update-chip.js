// Pure update chip aggregation and label/tooltip formatting.
// Shared between main-process broadcasts (via require) and the main renderer
// (via window.TabDeskUpdateChip). Zero runtime-ID assumptions: labels come from
// declarative RuntimeBridge update state.

(function (root) {
  function buildUpdateSummary(tabdeskState, runtimesState) {
    const tabdeskAvailable = Boolean(tabdeskState && tabdeskState.available);
    const items = runtimesState && Array.isArray(runtimesState.items) ? runtimesState.items : [];
    const availableRuntimes = items.filter((item) => item && item.checkable && item.available);
    const runtimeCount = availableRuntimes.length;
    const totalCount = (tabdeskAvailable ? 1 : 0) + runtimeCount;
    return {
      tabdesk: tabdeskState || null,
      runtimes: runtimesState || null,
      available: totalCount > 0,
      tabdeskAvailable,
      runtimeCount,
      totalCount,
      latest: tabdeskState ? tabdeskState.latest : null,
      installed: tabdeskState ? tabdeskState.installed : null,
      running: tabdeskState ? tabdeskState.running : null,
      availableRuntimeLabels: availableRuntimes.map((item) => item.label || item.id),
    };
  }

  function formatUpdateChip(summary, t) {
    if (!summary || !summary.available) {
      return { visible: false, label: '', title: '' };
    }
    const isAggregated = typeof summary.totalCount === 'number';
    const tabdeskAvailable = isAggregated ? Boolean(summary.tabdeskAvailable) : true;
    const runtimeCount = isAggregated ? Number(summary.runtimeCount) || 0 : 0;
    const totalCount = isAggregated ? Number(summary.totalCount) || 0 : tabdeskAvailable ? 1 : 0;
    if (totalCount <= 0) {
      return { visible: false, label: '', title: '' };
    }

    if (tabdeskAvailable && runtimeCount === 0) {
      const to = summary.latest || '';
      const from = summary.installed || summary.running || '';
      return {
        visible: true,
        label: to,
        title: t('update.chip.title', { from, to }),
      };
    }

    const labels = Array.isArray(summary.availableRuntimeLabels)
      ? summary.availableRuntimeLabels
      : [];
    const joined = labels.join(', ');
    let title = '';
    if (tabdeskAvailable) {
      title = t('update.chip.titleBoth', {
        count: totalCount,
        tabdesk: summary.latest || '',
        runtimes: joined,
      });
    } else if (runtimeCount === 1) {
      title = t('update.chip.titleOneRuntime', { runtime: labels[0] || '' });
    } else {
      title = t('update.chip.titleRuntimes', { count: runtimeCount, runtimes: joined });
    }

    return {
      visible: true,
      label: String(totalCount),
      title,
    };
  }

  const api = { buildUpdateSummary, formatUpdateChip };
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else if (root) {
    root.TabDeskUpdateChip = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
