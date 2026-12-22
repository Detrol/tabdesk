const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const test = require('node:test');

const en = require('../i18n/en.json');
const sv = require('../i18n/sv.json');

// tray.js needs only these four from Electron; the menu template is what matters.
function loadTray() {
  const state = { template: [], quits: 0 };
  class Tray extends EventEmitter {
    setContextMenu(menu) {
      state.template = menu;
    }
    setToolTip() {}
    isDestroyed() {
      return false;
    }
    destroy() {}
  }
  const electron = {
    app: { quit: () => (state.quits += 1) },
    Tray,
    Menu: { buildFromTemplate: (items) => items },
    nativeImage: { createFromPath: () => ({}) },
  };
  const load = Module._load;
  Module._load = (request, ...rest) => (request === 'electron' ? electron : load(request, ...rest));
  try {
    delete require.cache[require.resolve('../tray')];
    return { tray: require('../tray'), state };
  } finally {
    Module._load = load;
  }
}

function hiddenWindow() {
  const win = new EventEmitter();
  let visible = false;
  return Object.assign(win, {
    isDestroyed: () => false,
    isVisible: () => visible,
    isMinimized: () => false,
    show: () => (visible = true),
    focus: () => {},
  });
}

test('the tray menu restarts TabDesk, showing the window so unsaved edits can be asked about', () => {
  const { tray, state } = loadTray();
  const win = hiddenWindow();
  const visibleAtRestart = [];
  tray.init(win, sv, { onRestart: () => visibleAtRestart.push(win.isVisible()) });

  const labels = state.template.map((item) => item.label);
  assert.equal(labels.at(-2), 'Starta om TabDesk');
  assert.equal(labels.at(-1), 'Avsluta TabDesk');

  state.template.at(-2).click();
  assert.deepEqual(visibleAtRestart, [true]);
  assert.equal(state.quits, 0);

  tray.setStrings(en);
  assert.equal(state.template.at(-2).label, 'Restart TabDesk');
});
