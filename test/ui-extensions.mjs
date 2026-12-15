import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { mkdtemp, mkdir, writeFile, readFile, rm, chmod } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { isolatedTmuxEnvironment } = require('./tmux-test-environment');
const fixture = await mkdtemp('/tmp/tabdesk-extensions-ui-');
const fixtureHome = path.join(fixture, 'home');
const project = path.join(fixture, 'projects', 'project');
const profile = path.join(fixture, 'profile');
const tmux = path.join(fixture, 'tmux');
let child,
  socket,
  childLog = '';
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const calls = new Map();
let seq = 0;

async function send(method, params = {}) {
  const id = ++seq;
  const result = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      calls.delete(id);
      reject(new Error(`${method} timed out`));
    }, 15000);
    calls.set(id, { resolve, reject, timer });
  });
  socket.send(JSON.stringify({ id, method, params }));
  return result;
}

async function evaluate(expression) {
  const response = await send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception.description);
  return response.result.value;
}

async function waitFor(expression) {
  const end = Date.now() + 20000;
  while (Date.now() < end) {
    if (await evaluate(expression)) return;
    await pause(75);
  }
  throw new Error(`UI did not reach ${expression}`);
}

try {
  await Promise.all(
    [fixtureHome, path.join(fixtureHome, 'bin'), project, profile, tmux].map((dir) =>
      mkdir(dir, { recursive: true }),
    ),
  );
  const fakeClaudeBin = path.join(fixtureHome, 'bin', 'claude');
  await writeFile(fakeClaudeBin, '#!/bin/sh\nexit 0\n');
  await chmod(fakeClaudeBin, 0o755);
  const pluginPath = path.join(
    fixtureHome,
    '.claude/plugins/cache/fixture-marketplace/fixture/1.0.0',
  );
  await mkdir(path.join(pluginPath, '.claude-plugin'), { recursive: true });
  await writeFile(
    path.join(pluginPath, '.claude-plugin/plugin.json'),
    JSON.stringify({
      name: 'Fixture',
      version: '1.0.0',
      description: 'Isolated UI fixture',
      skills: [],
    }),
  );
  const localSkillPath = path.join(fixture, 'local-complete');
  await mkdir(path.join(localSkillPath, 'references'), { recursive: true });
  await writeFile(
    path.join(localSkillPath, 'SKILL.md'),
    '---\nname: local-complete\ndescription: Complete local package fixture\n---\n\nUse the included reference when working.\n',
  );
  await writeFile(
    path.join(localSkillPath, 'references', 'guide.md'),
    'Installed with the complete skill package.\n',
  );
  const entry = path.join(fixture, 'entry.cjs');
  const fixtureConfig = { repo, fixtureHome, project, pluginPath, localSkillPath };
  await writeFile(
    entry,
    `
const fs = require('fs');
const path = require('path');
const config = ${JSON.stringify(fixtureConfig)};
const electron = require('electron');
electron.dialog.showOpenDialog = async () => ({canceled:false,filePaths:[config.localSkillPath]});
const runtime = [{id:'claude',label:'Claude Code'}];
const modulePath = path.join(config.repo,'extensions');
const api = require(modulePath);
const factory = api.createExtensions;
let installed = true, enabled = true, installedNative = false;
api.createExtensions = (options) => { const service=factory({...options,home:config.fixtureHome,getAgents:()=>runtime,
  run:async (bin,args) => {
    if(bin!=='claude')throw new Error('Unexpected fixture command '+bin);
    if(args[1]==='list' && args.includes('--available')) return {stdout:JSON.stringify({available:[{pluginId:'native-ui@fixture-marketplace',name:'Native UI',marketplaceName:'fixture-marketplace',installed:false,description:'Installed through the isolated UI fixture'}]}),stderr:''};
    if(args[1]==='list') return {stdout:JSON.stringify([
      ...(installed?[{pluginId:'fixture@fixture-marketplace',name:'Fixture',marketplaceName:'fixture-marketplace',version:'1.0.0',installed:true,enabled,scope:'user',installPath:config.pluginPath}]:[]),
      ...(installedNative?[{pluginId:'native-ui@fixture-marketplace',name:'Native UI',marketplaceName:'fixture-marketplace',installed:true,enabled:true,scope:'user'}]:[])
    ]),stderr:''};
    if(args[1]==='disable')enabled=false;
    else if(args[1]==='enable')enabled=true;
    else if(args[1]==='uninstall') { if(args[2]==='native-ui@fixture-marketplace') installedNative=false; else installed=false; }
    else if(args[1]==='install') { if(args[2]==='native-ui@fixture-marketplace') installedNative=true; else {installed=true; enabled=true;} }
    else throw new Error('Unexpected fixture plugin action');
    fs.writeFileSync(path.join(config.fixtureHome,'plugin-actions.json'),JSON.stringify({installed,enabled,installedNative,args}));
    return {stdout:'fixture action complete',stderr:''};
  },rpc:async()=>{throw new Error('Unexpected fixture Codex request');}});
  const toggle=service.setEnabled;
  service.setEnabled=async(args)=>{const result=await toggle(args);fs.writeFileSync(path.join(config.fixtureHome,'toggle-result.json'),JSON.stringify({args,result}));return result;};
  return service;};
require(path.join(config.repo,'main.js'));
`,
  );
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  const env = {
    ...isolatedTmuxEnvironment(process.env, tmux),
    HOME: fixtureHome,
    XDG_CONFIG_HOME: path.join(fixtureHome, '.config'),
    TABDESK_PROJECTS_DIR: path.dirname(project),
    TABDESK_START_CMD: 'true',
  };
  for (const key of [
    'CODEX_HOME',
    'CLAUDE_CONFIG_DIR',
    'KIMI_CODE_HOME',
    'KIMI_HOME',
    'GROK_HOME',
    'AGY_HOME',
  ])
    delete env[key];
  child = spawn(
    require('electron'),
    [entry, `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`],
    { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (data) => {
      childLog = (childLog + data).slice(-12000);
    });
  let target;
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline && !target) {
    try {
      target = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((page) =>
        page.url.endsWith('/renderer/index.html'),
      );
    } catch (_) {}
    if (!target) await pause(100);
  }
  assert(target, `No isolated target: ${childLog}`);
  socket = new WebSocket(target.webSocketDebuggerUrl);
  socket.addEventListener('message', ({ data }) => {
    const response = JSON.parse(String(data));
    const call = calls.get(response.id);
    if (!call) return;
    calls.delete(response.id);
    clearTimeout(call.timer);
    if (response.error) call.reject(new Error(response.error.message));
    else call.resolve(response.result);
  });
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  await send('Runtime.enable');
  await waitFor('!!window.TabDeskExtensions');
  await evaluate('document.getElementById("extensions-btn").click()');
  await waitFor('!document.getElementById("extensions").classList.contains("hidden")');
  await waitFor('document.getElementById("extensions-agent").options.length > 1');

  // Create and edit through the real renderer -> preload -> IPC -> fixture-backed service.
  await evaluate(`document.getElementById('extensions-create').click();
    document.querySelector('#extensions-detail [name="name"]').value='ui-owned';
    document.querySelector('#extensions-detail [name="description"]').value='Editable UI fixture';
    document.querySelector('#extensions-detail [name="scope"]').value='global';
    document.querySelector('#extensions-detail [name="content"]').value='Original fixture instructions';
    document.querySelector('#extensions-detail button.primary').click();`);
  await waitFor('document.querySelector(".extension-row-name")?.textContent === "ui-owned"');
  await evaluate('document.querySelector(".extension-row").click()');
  await waitFor('!!document.querySelector(".extension-editor")');
  await evaluate(
    `const editor=document.querySelector('.extension-editor');editor.value+=String.fromCharCode(10)+'Saved through UI';editor.dispatchEvent(new Event('input',{bubbles:true}));document.querySelector('[data-action="save"]').click();`,
  );
  await waitFor('document.querySelector("[data-action=save]")?.disabled === true');
  const skillFile = path.join(fixtureHome, '.agents/skills/ui-owned/SKILL.md');
  await waitFor(`document.getElementById('extensions-status').textContent.length > 0`);
  assert.match(await readFile(skillFile, 'utf8'), /Saved through UI/);
  console.log(
    'ok: owned skill create/read/edit travelled through real IPC and changed only fixture files',
  );
  await waitFor(
    `document.getElementById('extensions-status').textContent === window.t('extensions.saved')`,
  );
  assert.equal(await evaluate('document.querySelector(".extension-toggle input")?.checked'), true);
  await evaluate('document.querySelector(".extension-toggle input").click()');
  await waitFor(
    'document.querySelector(".extension-toggle input")?.checked === false && document.querySelector(".extension-toggle input")?.disabled === false',
  );
  const toggled = JSON.parse(await readFile(path.join(fixtureHome, 'toggle-result.json'), 'utf8'));
  assert.equal(toggled.result.ok, true, JSON.stringify(toggled));
  assert.equal(toggled.args.agent, 'claude');
  const settingsFile = toggled.args.projectPath
    ? path.join(toggled.args.projectPath, '.claude/settings.local.json')
    : path.join(fixtureHome, '.claude/settings.json');
  assert(settingsFile.startsWith(`${fixture}/`));
  assert.equal(JSON.parse(await readFile(settingsFile, 'utf8')).skillOverrides['ui-owned'], 'off');
  assert.equal(
    await evaluate(
      `document.querySelector('#extensions-list .extension-state-disabled')?.textContent`,
    ),
    'Disabled',
  );
  console.log('ok: per-agent skill disable reached native fixture configuration and the overview');

  // Select a local package through the real Electron directory chooser, preview
  // its full contents, install it into the fixture home, then remove it.
  await evaluate(`document.getElementById('extensions-install').click();
    document.querySelector('#extensions-detail button').click();`);
  await waitFor(
    `document.querySelector('#extensions-detail [name="source"]')?.value === 'local-complete'`,
  );
  await evaluate(`const scope=document.querySelector('#extensions-detail [name="scope"]');scope.value='global';scope.dispatchEvent(new Event('change',{bubbles:true}));document.querySelector('#extensions-detail [name="target"]').value='shared';
    document.querySelector('#extensions-detail button.primary').click();`);
  await waitFor(
    `document.querySelector('.extension-package-choice input')?.value === 'local-complete'`,
  );
  assert.match(
    await evaluate(`document.querySelector('.extension-package-choice').textContent`),
    /Complete local package fixture/,
  );
  await evaluate(`document.querySelectorAll('#extensions-detail button.primary')[1].click()`);
  await waitFor(
    `Array.from(document.querySelectorAll('.extension-row-name')).some(el=>el.textContent==='local-complete')`,
  );
  const installedSkill = path.join(fixtureHome, '.agents/skills/local-complete');
  assert.match(
    await readFile(path.join(installedSkill, 'SKILL.md'), 'utf8'),
    /Use the included reference/,
  );
  assert.equal(
    await readFile(path.join(installedSkill, 'references/guide.md'), 'utf8'),
    'Installed with the complete skill package.\n',
  );
  await evaluate(
    `Array.from(document.querySelectorAll('.extension-row')).find(el=>el.querySelector('.extension-row-name')?.textContent==='local-complete').click()`,
  );
  await waitFor(`!!document.querySelector('#extensions-detail button.danger')`);
  await evaluate(
    `window.confirm=()=>true;document.querySelector('#extensions-detail button.danger').click()`,
  );
  await waitFor(
    `!Array.from(document.querySelectorAll('.extension-row-name')).some(el=>el.textContent==='local-complete')`,
  );
  await assert.rejects(readFile(path.join(installedSkill, 'SKILL.md'), 'utf8'), { code: 'ENOENT' });
  console.log(
    'ok: local complete skill package preview, install and remove travelled through real IPC',
  );

  // Closing with an unsaved draft must honor Cancel and keep the editor intact.
  await evaluate(
    `Array.from(document.querySelectorAll('.extension-row')).find(el=>el.querySelector('.extension-row-name')?.textContent==='ui-owned').click()`,
  );
  await waitFor('!!document.querySelector(".extension-editor")');
  await evaluate(
    `document.querySelector('.extension-editor').value+=String.fromCharCode(10)+'Draft kept after cancelled close';document.querySelector('.extension-editor').dispatchEvent(new Event('input',{bubbles:true}));window.confirm=()=>false;document.getElementById('extensions-close').click()`,
  );
  // Reopen the confirm handler for the removal button; cancelling its dirty
  // guard must stop before the destructive confirmation and preserve the file.
  await evaluate(
    `document.querySelector('.extension-editor').value+=String.fromCharCode(10)+'Draft kept after cancelled removal';document.querySelector('.extension-editor').dispatchEvent(new Event('input',{bubbles:true}));window.confirmCalls=0;window.confirm=()=>{window.confirmCalls++;return false};document.querySelector('#extensions-detail button.danger').click()`,
  );
  assert.equal(
    await evaluate(
      `window.confirmCalls===1 && document.querySelector('.extension-editor')?.value.includes('Draft kept after cancelled removal')`,
    ),
    true,
  );
  assert.match(await readFile(skillFile, 'utf8'), /Saved through UI/);
  console.log('ok: cancelling dirty-skill removal kept the editor draft and package intact');
  assert.equal(
    await evaluate(
      `const leave=new Event('beforeunload',{cancelable:true});window.dispatchEvent(leave);leave.defaultPrevented`,
    ),
    true,
  );
  await evaluate(`document.getElementById('extensions-close').click()`);
  assert.equal(
    await evaluate(
      `document.querySelector('.extension-editor')?.value.includes('Draft kept after cancelled close') && !document.getElementById('extensions').classList.contains('hidden')`,
    ),
    true,
  );
  await evaluate(`window.confirm=()=>true;document.getElementById('extensions-close').click()`);
  await waitFor(`document.getElementById('extensions').classList.contains('hidden')`);
  console.log('ok: cancelling the dirty-editor close guard kept the unsaved draft open');

  await evaluate('document.getElementById("extensions-btn").click()');
  await waitFor('!document.getElementById("extensions").classList.contains("hidden")');
  await evaluate('document.getElementById("extensions-tab-plugins").click()');
  await waitFor('document.querySelector(".extension-row-name")?.textContent === "Fixture"');
  await evaluate('document.querySelector(".extension-row").click()');
  await waitFor('!!document.querySelector(".extension-toggle input")');
  await evaluate('document.querySelector(".extension-toggle input").click()');
  await waitFor(
    'document.querySelector(".extension-toggle input")?.checked === false && document.querySelector(".extension-toggle input")?.disabled === false',
  );
  assert.equal(
    JSON.parse(await readFile(path.join(fixtureHome, 'plugin-actions.json'), 'utf8')).enabled,
    false,
  );
  assert.equal(
    await evaluate(
      `document.querySelector('#extensions-list .extension-state-disabled')?.textContent`,
    ),
    'Disabled',
  );
  console.log(
    'ok: native plugin disable reached mocked CLI; overview badge and detail checkbox show Disabled',
  );

  // Install a plugin by a native selector, then remove the installed entry.
  await evaluate('document.getElementById("extensions-install").click()');
  await evaluate(`const source=document.querySelector('#extensions-detail [name="source"]');source.value='native-ui@fixture-marketplace';source.dispatchEvent(new Event('input',{bubbles:true}));
    document.querySelector('#extensions-detail button.primary').click()`);
  await waitFor(`document.querySelector('.extension-package-choice input')?.value === 'Native UI'`);
  await evaluate(`document.querySelectorAll('#extensions-detail button.primary')[1].click()`);
  await waitFor(
    `Array.from(document.querySelectorAll('.extension-row-name')).some(el=>el.textContent==='Native UI')`,
  );
  assert.equal(
    JSON.parse(await readFile(path.join(fixtureHome, 'plugin-actions.json'), 'utf8'))
      .installedNative,
    true,
  );
  await evaluate(
    `Array.from(document.querySelectorAll('.extension-row')).find(el=>el.querySelector('.extension-row-name')?.textContent==='Native UI').click()`,
  );
  await waitFor(`!!document.querySelector('#extensions-detail button.danger')`);
  await evaluate(
    `window.confirm=()=>true;document.querySelector('#extensions-detail button.danger').click()`,
  );
  await waitFor(
    `!Array.from(document.querySelectorAll('.extension-row-name')).some(el=>el.textContent==='Native UI')`,
  );
  const pluginAction = JSON.parse(
    await readFile(path.join(fixtureHome, 'plugin-actions.json'), 'utf8'),
  );
  assert.equal(pluginAction.installedNative, false);
  assert.equal(pluginAction.enabled, false);
  assert.deepEqual(pluginAction.args.slice(1, 4), [
    'uninstall',
    'native-ui@fixture-marketplace',
    '--scope',
  ]);
  console.log(
    'ok: native plugin selector install and remove travelled through real IPC and mocked CLI',
  );
  await mkdir(path.join(repo, '.superpowers', 'artifacts'), { recursive: true });
  const screenshot = await send('Page.captureScreenshot', { format: 'png' });
  await writeFile(
    path.join(repo, '.superpowers', 'artifacts', 'extensions-overview.png'),
    Buffer.from(screenshot.data, 'base64'),
  );
  console.log('ok: captured only isolated test window');
} catch (error) {
  console.error(childLog);
  throw error;
} finally {
  if (socket?.readyState === WebSocket.OPEN) {
    try {
      await send('Page.close');
    } catch (_) {}
    socket.close();
  }
  if (child && child.exitCode === null && child.signalCode === null) {
    await Promise.race([new Promise((resolve) => child.once('exit', resolve)), pause(3000)]);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await Promise.race([new Promise((resolve) => child.once('exit', resolve)), pause(3000)]);
  }
  // Only stop an exact process whose own environment proves our isolated socket.
  const socketPath = path.join(tmux, `tmux-${process.getuid()}`, 'default');
  const query = spawnSync('tmux', ['-S', socketPath, 'display-message', '-p', '#{pid}'], {
    env: isolatedTmuxEnvironment(process.env, tmux),
    encoding: 'utf8',
  });
  if (query.status === 0 && /^\d+$/.test(query.stdout.trim())) {
    const pid = Number(query.stdout.trim());
    const environment = (await readFile(`/proc/${pid}/environ`)).toString().split('\0');
    assert(environment.includes(`TMUX_TMPDIR=${tmux}`));
    process.kill(pid, 'SIGTERM');
  }
  await rm(fixture, { recursive: true, force: true });
}
