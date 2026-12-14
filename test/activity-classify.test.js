const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const activity = require('../activity');
const { createAgentRuntimes } = require('../runtimes');

describe('activity reader delegated to AgentRuntimes.classifyScreen', () => {
  it('dedupes redraws for any runtime declaring tui.dedupeRedraws regardless of session prefix and detects asking titles', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tabdesk-activity-test-'));
    try {
      const customDef = {
        id: 'pulse',
        label: 'Pulse CLI',
        bin: 'pulse',
        launch: { baseArgs: [] },
        tui: {
          nativeSelection: false,
          dedupeRedraws: true,
          askingTitlePattern: /^\[WAIT\]\s+/,
        },
      };
      const quietDef = {
        id: 'steady',
        label: 'Steady CLI',
        bin: 'steady',
        launch: { baseArgs: [] },
        tui: {
          nativeSelection: false,
          dedupeRedraws: false,
          askingTitlePattern: /^\[ ! \]\s*Action Required\b/,
        },
      };

      const runtimes = createAgentRuntimes({
        homeDir: tmp,
        userDataDir: path.join(tmp, 'userData'),
        definitions: [customDef, quietDef],
      });

      const runtimeMap = {
        'td-pulse-demo': 'pulse',
        'td-steady-demo': 'steady',
      };
      const captures = [];
      let state = {
        pulseAt: 100,
        pulseScreen: 'Pulse prompt >\n',
        pulseTitle: 'pulse',
        steadyAt: 100,
        steadyTitle: 'steady',
        includePulse: true,
      };

      const mockExecFile = (file, args, optionsOrCb, maybeCb) => {
        const cb = typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb;
        assert.equal(file, 'tmux');
        if (args[0] === 'list-panes') {
          const rows = [];
          if (state.includePulse) {
            rows.push(`td-pulse-demo\t${state.pulseAt}\t%11\t/tmp/demo\t${state.pulseTitle}`);
          }
          rows.push(`td-steady-demo\t${state.steadyAt}\t%12\t/tmp/demo\t${state.steadyTitle}`);
          setImmediate(() => cb(null, rows.join('\n')));
          return;
        }
        if (args[0] === 'capture-pane') {
          const pane = args[args.length - 1];
          captures.push(pane);
          setImmediate(() => cb(null, state.pulseScreen));
          return;
        }
        setImmediate(() => cb(new Error(`unexpected tmux args: ${args.join(' ')}`)));
      };

      const read = activity.createReader(mockExecFile, {
        classifyScreen: (input) => runtimes.classifyScreen(input),
        runtimeForSession: (name) => runtimeMap[name] ?? null,
        pruneScreenState: (keys) => runtimes.pruneScreenState(keys),
      });

      const first = await read();
      assert.equal(first['td-pulse-demo'].at, 100);
      assert.equal(first['td-pulse-demo'].asking, false);
      assert.equal(first['td-steady-demo'].at, 100);
      assert.equal(first['td-steady-demo'].asking, false);
      assert.deepEqual(captures, ['%11']);

      // Same stamp does not re-capture
      const sameStamp = await read();
      assert.equal(sameStamp['td-pulse-demo'].at, 100);
      assert.equal(captures.length, 1);

      // Stamp advances with unchanged screen -> redraw suppressed via classifyScreen!
      state.pulseAt = 105;
      state.steadyAt = 105;
      state.steadyTitle = '[ ! ] Action Required | demo';
      const redraw = await read();
      assert.equal(redraw['td-pulse-demo'].at, 100);
      assert.equal(redraw['td-steady-demo'].at, 105);
      assert.equal(redraw['td-steady-demo'].asking, true);
      assert.deepEqual(captures, ['%11', '%11']);

      // Stamp advances with new screen content -> activity advances
      state.pulseAt = 110;
      state.pulseScreen = 'Pulse writing output...\n';
      state.pulseTitle = '[WAIT] Confirm deploy';
      const active = await read();
      assert.equal(active['td-pulse-demo'].at, 110);
      assert.equal(active['td-pulse-demo'].asking, true);

      // Removing session prunes state so reappearing with old screen starts fresh
      state.includePulse = false;
      await read();
      state.includePulse = true;
      state.pulseAt = 200;
      const fresh = await read();
      assert.equal(fresh['td-pulse-demo'].at, 200);

      runtimes.dispose();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
