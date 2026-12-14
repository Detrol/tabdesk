const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), 'tabdesk-editor-test-'));

app.disableHardwareAcceleration();
app.setPath('userData', PROFILE);

let failures = 0;
function ok(name, condition, detail) {
  if (condition) console.log(`  ok   ${name}`);
  else {
    failures += 1;
    console.log(`  FAIL ${name}${detail ? ` -> ${detail}` : ''}`);
  }
}

function cleanup(window) {
  if (window && !window.isDestroyed()) window.destroy();
  try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch (_) { /* gone */ }
}

app.on('ready', async () => {
  let window;
  try {
    window = new BrowserWindow({
      show: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    await window.loadURL('data:text/html,<main id="test-root"></main>');

    const bundle = fs.readFileSync(path.join(ROOT, 'renderer', 'files.bundle.js'), 'utf8');
    await window.webContents.executeJavaScript(`${bundle}\n;void 0;`);
    const result = await window.webContents.executeJavaScript(`(async () => {
      const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
      const makeHost = () => {
        const host = document.createElement('div');
        host.style.height = '240px';
        document.querySelector('#test-root').append(host);
        return host;
      };
      const press = (host, key, ctrlKey = true) => {
        const event = new KeyboardEvent('keydown', {
          key, ctrlKey, bubbles: true, cancelable: true,
        });
        host.querySelector('.cm-content').dispatchEvent(event);
        return event.defaultPrevented;
      };
      const lineHTML = (host) => ((host.querySelector('.cm-line') || {}).innerHTML || '')
        .replace(/class="[^"]+"/g, '');
      const luminance = (channels) => channels.reduce((sum, channel, index) => {
        const value = channel / 255;
        return sum + (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
          * [0.2126, 0.7152, 0.0722][index];
      }, 0);
      const contrastRatio = (foreground, background) => {
        const light = luminance(foreground);
        const dark = luminance(background);
        return (Math.max(light, dark) + 0.05) / (Math.min(light, dark) + 0.05);
      };
      const create = (options = {}) => {
        const host = makeHost();
        const editor = TabDeskFiles.createEditor({ parent: host, ...options });
        return { host, editor };
      };
      const fileEntry = (name) => ({
        name, path: name, kind: 'file', hidden: false, ignored: false,
        symlink: false,
      });
      const treeItem = (view, path) => [...view.element.querySelectorAll('[role="treeitem"]')]
        .find((item) => item.dataset.path === path);
      const deferred = () => {
        let resolve;
        const promise = new Promise((done) => { resolve = done; });
        return { promise, resolve };
      };
      const selectRoot = (view, rootId) => {
        const select = view.element.querySelector('.files-root');
        select.value = rootId;
        select.dispatchEvent(new Event('change', { bubbles: true }));
      };
      const replaceFileText = async (view, text) => {
        const content = view.element.querySelector('.cm-content');
        content.focus();
        const selection = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(content);
        selection.removeAllRanges();
        selection.addRange(range);
        document.execCommand('insertText', false, text);
        await wait(20);
      };
      const makeFilesApi = ({ roots = [{ id: 'root-a', kind: 'project', label: 'Project' }],
        entries = [], read } = {}) => {
        let listener = () => {};
        return {
          openProjectFiles: async () => ({ ok: true, projectId: 'project-a', roots }),
          listProjectFiles: async () => ({ ok: true, entries }),
          readProjectFile: read,
          writeProjectFile: async () => ({ ok: false, error: 'write-failed' }),
          watchProjectFiles: async () => ({ ok: true }),
          unwatchProjectFiles: async () => ({ ok: true }),
          onProjectFilesChanged(callback) {
            listener = callback;
            return () => { listener = () => {}; };
          },
          emit(change) { listener(change); },
        };
      };

      const changes = [];
      let saves = 0;
      const primary = create({
        onChange: (content) => changes.push(content),
        onSave: () => { saves += 1; },
        label: 'Project file editor test',
      });
      primary.editor.setDocument('abc', { anchor: 99, head: -4 });
      const clamped = primary.editor.getSelection();
      const suppressed = changes.length === 0;
      const savePrevented = press(primary.host, 's');
      await wait();
      const saveCalled = saves === 1;

      primary.editor.setReadOnly(true);
      const readOnly = primary.host.querySelector('.cm-content').contentEditable === 'false';
      primary.editor.setDocument('locked', { anchor: 99, head: 99 });
      const readOnlyAfterDocument = primary.host.querySelector('.cm-content').contentEditable === 'false';
      primary.editor.setReadOnly(false);
      const writableAgain = primary.host.querySelector('.cm-content').contentEditable === 'true';

      primary.editor.setTheme({
        dark: true,
        tokens: { surface: '#010203' },
      });
      primary.editor.setDocument('themed', { anchor: 0, head: 0 });
      const themeAfterDocument = getComputedStyle(
        primary.host.querySelector('.cm-editor'),
      ).backgroundColor === 'rgb(1, 2, 3)';

      const syntax = create({ theme: {
        dark: true, tokens: { surface: '#101010', text: '#f5f5f5' },
        terminal: { magenta: '#ff0099' },
      } });
      syntax.editor.setDocument('const answer = 42;', { anchor: 0, head: 0 });
      await syntax.editor.setLanguage('syntax.js');
      await wait(20);
      const keyword = () => [...syntax.host.querySelectorAll('.cm-line span')]
        .find((span) => span.textContent === 'const');
      const darkKeywordColor = keyword() && getComputedStyle(keyword()).color;
      syntax.editor.setTheme({
        dark: false, tokens: { surface: '#f7f7f7', text: '#202020' },
        terminal: { magenta: '#550088' },
      });
      const lightKeywordColor = keyword() && getComputedStyle(keyword()).color;
      const syntaxTracksTheme = darkKeywordColor === 'rgb(255, 0, 153)'
        && lightKeywordColor === 'rgb(85, 0, 136)';
      syntax.editor.setTheme({
        dark: false, tokens: { surface: '#f0f0f0', text: '#202020' },
        terminal: { magenta: '#dddddd' },
      });
      const adjustedColor = keyword() && getComputedStyle(keyword()).color;
      const adjustedChannels = adjustedColor?.match(/\\d+/g)?.slice(0, 3).map(Number);
      const lowContrastCorrected = adjustedChannels
        && contrastRatio(adjustedChannels, [240, 240, 240]) >= 4.5;
      syntax.editor.destroy();

      primary.editor.setDocument('A', { anchor: 1, head: 1 });
      primary.editor.setDocument('B', { anchor: 1, head: 1 });
      const changesBeforeUndo = changes.length;
      press(primary.host, 'z');
      await wait();
      const undoDocument = primary.editor.getDocument();
      const undoChanges = changes.length - changesBeforeUndo;

      const sample = 'body { color: red; }';
      const cssReference = create();
      cssReference.editor.setDocument(sample, { anchor: 0, head: 0 });
      await cssReference.editor.setLanguage('reference.css');
      await wait(20);
      const expectedCss = lineHTML(cssReference.host);
      cssReference.editor.destroy();

      const jsReference = create();
      jsReference.editor.setDocument(sample, { anchor: 0, head: 0 });
      await jsReference.editor.setLanguage('reference.js');
      await wait(20);
      const expectedJs = lineHTML(jsReference.host);
      jsReference.editor.destroy();

      let matcherCalls = 0;
      const languageMatcher = (filename, defaultMatch) => {
        matcherCalls += 1;
        if (filename === 'unknown.none') return null;
        if (filename === 'rejected.bad') {
          return { load: () => Promise.reject(new Error('expected loader failure')) };
        }
        const mapped = filename.endsWith('.js') ? 'reference.js' : 'reference.css';
        const description = defaultMatch(mapped);
        const delay = filename.startsWith('slow') ? 80 : 0;
        return {
          load: () => new Promise((resolve, reject) => {
            setTimeout(() => description.load().then(resolve, reject), delay);
          }),
        };
      };

      const raced = create({ languageMatcher });
      raced.editor.setDocument(sample, { anchor: 0, head: 0 });
      const slow = raced.editor.setLanguage('slow.js');
      const fast = raced.editor.setLanguage('fast.css');
      await Promise.all([slow, fast]);
      await wait(20);
      const racedHTML = lineHTML(raced.host);
      raced.editor.setDocument(sample, { anchor: 0, head: 0 });
      await wait(20);
      const languageAfterDocument = lineHTML(raced.host);

      await raced.editor.setLanguage('unknown.none');
      await wait();
      const unknownPlain = !raced.host.querySelector('.cm-line span');
      await raced.editor.setLanguage('fast.js');
      await wait(20);
      await raced.editor.setLanguage('rejected.bad');
      await wait();
      const rejectedPlain = !raced.host.querySelector('.cm-line span');

      let pendingSettled = false;
      const pending = raced.editor.setLanguage('slow.js').then(() => { pendingSettled = true; });
      raced.editor.destroy();
      raced.editor.destroy();
      await pending;
      const destroyed = !raced.host.querySelector('.cm-editor');

      primary.editor.destroy();
      primary.editor.destroy();

      const staleApi = makeFilesApi({
        entries: [fileEntry('A.txt'), fileEntry('B.bin')],
        read: async ({ path }) => path === 'A.txt'
          ? { ok: true, path, content: 'alpha', revision: 'a'.repeat(64), ignored: false }
          : { ok: false, error: 'not-text' },
      });
      const staleView = TabDeskFiles.createFileView({ api: staleApi, t: (key) => key });
      document.querySelector('#test-root').append(staleView.element);
      await staleView.activate('/project-a');
      treeItem(staleView, 'A.txt').click();
      await wait(10);
      treeItem(staleView, 'B.bin').click();
      await wait(10);
      const failedOpenBlank = staleView.element.querySelector('.cm-content').textContent === '';
      const failedOpenReadOnly = staleView.element.querySelector('.cm-content').contentEditable === 'false';
      const failedOpenSafe = staleView.element.querySelector('.files-path').textContent === 'B.bin'
        && staleView.element.querySelector('.files-status').textContent === 'files.error.not-text';
      await staleView.destroy();

      let watchContent = 'disk';
      let watchRevision = 'a'.repeat(64);
      const initialWatchSuccess = deferred();
      const persistentWatchApi = makeFilesApi({
        entries: [fileEntry('watched.txt'), fileEntry('binary.dat')],
        read: async ({ path }) => path === 'binary.dat'
          ? { ok: false, error: 'not-text' }
          : {
            ok: true, path, content: watchContent, revision: watchRevision, ignored: false,
          },
      });
      persistentWatchApi.writeProjectFile = async ({ content }) => {
        watchContent = content;
        watchRevision = 'b'.repeat(64);
        return { ok: true, revision: watchRevision };
      };
      persistentWatchApi.watchProjectFiles = () => initialWatchSuccess.promise;
      const persistentWatchView = TabDeskFiles.createFileView({
        api: persistentWatchApi, t: (key) => key,
      });
      document.querySelector('#test-root').append(persistentWatchView.element);
      await persistentWatchView.activate('/persistent-watch');
      await wait(20);
      persistentWatchApi.emit({
        projectId: 'project-a', rootId: 'root-a', path: '', kind: 'watch-failed',
      });
      initialWatchSuccess.resolve({ ok: true });
      await wait(20);
      treeItem(persistentWatchView, 'watched.txt').click();
      await wait(10);
      await replaceFileText(persistentWatchView, 'local');
      persistentWatchView.element.querySelector('.files-save').click();
      await wait(20);
      persistentWatchApi.emit({
        projectId: 'project-a', rootId: 'root-a', path: 'watched.txt', kind: 'changed',
      });
      await wait(20);
      persistentWatchView.element.querySelector('.files-ignored').click();
      await wait(20);
      const persistentWatchStatus = persistentWatchView.element
        .querySelector('.files-status').textContent;
      const watchWarningSurvivesFileActions = persistentWatchStatus
        === 'files.saved · files.error.watch-failed';
      treeItem(persistentWatchView, 'binary.dat').click();
      await wait(10);
      const persistentWatchErrorStatus = persistentWatchView.element
        .querySelector('.files-status').textContent;
      const watchWarningCombinesWithDocumentError = persistentWatchErrorStatus
        === 'files.error.not-text · files.error.watch-failed';
      await persistentWatchView.destroy();

      const startupList = deferred();
      let startupActivation = 0;
      let startupWatch = 0;
      const startupWatchApi = makeFilesApi({
        entries: [fileEntry('remembered.txt')],
        read: async ({ path }) => ({
          ok: true, path, content: 'remembered', revision: 'c'.repeat(64), ignored: false,
        }),
      });
      startupWatchApi.openProjectFiles = async () => {
        startupActivation += 1;
        return {
          ok: true, projectId: 'project-a',
          roots: [{ id: 'root-a', kind: 'project', label: 'Project' }],
        };
      };
      startupWatchApi.listProjectFiles = async () => (
        startupActivation === 2 ? startupList.promise : { ok: true, entries: [fileEntry('remembered.txt')] }
      );
      startupWatchApi.watchProjectFiles = async () => {
        startupWatch += 1;
        if (startupWatch === 2) throw new Error('expected startup watch failure');
        return { ok: true };
      };
      const startupWatchView = TabDeskFiles.createFileView({
        api: startupWatchApi, t: (key) => key,
      });
      document.querySelector('#test-root').append(startupWatchView.element);
      await startupWatchView.activate('/startup-watch');
      await wait(20);
      treeItem(startupWatchView, 'remembered.txt').click();
      await wait(10);
      await startupWatchView.deactivate();
      const startupActivationPromise = startupWatchView.activate('/startup-watch');
      await wait(20);
      startupList.resolve({ ok: true, entries: [fileEntry('remembered.txt')] });
      await startupActivationPromise;
      await wait(20);
      const startupWatchWarningSurvivesAutoOpen = startupWatchView.element
        .querySelector('.files-status').textContent
        === 'files.saved · files.error.watch-failed';
      await startupWatchView.destroy();

      const lateWatchA = deferred();
      const watchB = deferred();
      const watchCallsByRoot = new Map();
      const watchGenerationApi = makeFilesApi({
        roots: [
          { id: 'root-a', kind: 'project', label: 'A' },
          { id: 'root-b', kind: 'worktree', label: 'B' },
        ],
        entries: [],
        read: async () => ({ ok: false, error: 'unreadable' }),
      });
      watchGenerationApi.watchProjectFiles = ({ rootId }) => {
        const call = (watchCallsByRoot.get(rootId) || 0) + 1;
        watchCallsByRoot.set(rootId, call);
        if (rootId === 'root-a' && call === 1) return lateWatchA.promise;
        if (rootId === 'root-b' && call === 1) return watchB.promise;
        if (rootId === 'root-a') return Promise.resolve({ ok: false, error: 'watch-failed' });
        return Promise.resolve({ ok: true });
      };
      const watchGenerationView = TabDeskFiles.createFileView({
        api: watchGenerationApi, t: (key) => key,
      });
      document.querySelector('#test-root').append(watchGenerationView.element);
      await watchGenerationView.activate('/watch-generation');
      await wait(20);
      watchGenerationApi.emit({
        projectId: 'project-a', rootId: 'root-a', path: '', kind: 'watch-failed',
      });
      selectRoot(watchGenerationView, 'root-b');
      await wait(20);
      const warningHeldWhileNewWatchPending = watchGenerationView.element
        .querySelector('.files-status').textContent.includes('files.error.watch-failed');
      lateWatchA.resolve({ ok: true });
      await wait(20);
      const staleWatchSuccessInert = watchGenerationView.element
        .querySelector('.files-status').textContent.includes('files.error.watch-failed');
      watchB.resolve({ ok: true });
      await wait(20);
      const currentWatchSuccessClearsWarning = !watchGenerationView.element
        .querySelector('.files-status').textContent.includes('files.error.watch-failed');
      watchGenerationApi.emit({
        projectId: 'project-a', rootId: 'root-b', path: '', kind: 'watch-failed',
      });
      watchGenerationApi.emit({
        projectId: 'project-a', rootId: 'root-b', path: 'ordinary.txt', kind: 'changed',
      });
      await wait(20);
      watchGenerationView.element.querySelector('.files-ignored').click();
      await wait(20);
      const ordinaryHintsDoNotClearWatchWarning = watchGenerationView.element
        .querySelector('.files-status').textContent.includes('files.error.watch-failed');
      selectRoot(watchGenerationView, 'root-a');
      await wait(20);
      const failedOtherRootStatus = watchGenerationView.element
        .querySelector('.files-status').textContent;
      const failedOtherRootKeepsWatchWarning = failedOtherRootStatus
        .includes('files.error.watch-failed');
      const watchGenerationCalls = JSON.stringify([...watchCallsByRoot]);
      selectRoot(watchGenerationView, 'root-b');
      await wait(20);
      const explicitCurrentRewatchClearsWarning = !watchGenerationView.element
        .querySelector('.files-status').textContent.includes('files.error.watch-failed');
      await watchGenerationView.destroy();

      const deactivateWatch = deferred();
      const destroyWatch = deferred();
      let lifecycleWatchCall = 0;
      const watchLifecycleApi = makeFilesApi({
        entries: [], read: async () => ({ ok: false, error: 'unreadable' }),
      });
      watchLifecycleApi.watchProjectFiles = () => {
        lifecycleWatchCall += 1;
        return lifecycleWatchCall === 1 ? deactivateWatch.promise : destroyWatch.promise;
      };
      const watchLifecycleView = TabDeskFiles.createFileView({
        api: watchLifecycleApi, t: (key) => key,
      });
      document.querySelector('#test-root').append(watchLifecycleView.element);
      await watchLifecycleView.activate('/watch-lifecycle');
      await wait(20);
      watchLifecycleApi.emit({
        projectId: 'project-a', rootId: 'root-a', path: '', kind: 'watch-failed',
      });
      const deactivatePromise = watchLifecycleView.deactivate();
      const deactivateClearsWarningImmediately = !watchLifecycleView.element
        .querySelector('.files-status').textContent.includes('files.error.watch-failed');
      deactivateWatch.resolve({ ok: false, error: 'watch-failed' });
      await deactivatePromise;
      const pendingWatchAfterDeactivateInert = !watchLifecycleView.element
        .querySelector('.files-status').textContent.includes('files.error.watch-failed');
      await watchLifecycleView.activate('/watch-lifecycle');
      await wait(20);
      watchLifecycleApi.emit({
        projectId: 'project-a', rootId: 'root-a', path: '', kind: 'watch-failed',
      });
      const destroyPromise = watchLifecycleView.destroy();
      const destroyClearsWarningImmediately = !watchLifecycleView.element
        .querySelector('.files-status').textContent.includes('files.error.watch-failed');
      destroyWatch.resolve({ ok: false, error: 'watch-failed' });
      await destroyPromise;
      const pendingWatchAfterDestroyInert = !watchLifecycleView.element
        .querySelector('.files-status').textContent.includes('files.error.watch-failed');

      let aliasEntries = [{
        name: 'old.txt', path: 'alias/old.txt', kind: 'file', hidden: false,
        ignored: false, symlink: false,
      }];
      let aliasVisible = true;
      let aliasLists = 0;
      const aliasApi = makeFilesApi({ read: async () => ({ ok: false, error: 'unreadable' }) });
      aliasApi.listProjectFiles = async ({ directory }) => ({
        ok: true,
        entries: directory === '' && aliasVisible ? [{
          name: 'alias', path: 'alias', kind: 'directory', hidden: false,
          ignored: false, symlink: true,
        }] : directory === 'alias' ? (aliasLists += 1, aliasEntries) : [],
      });
      const aliasView = TabDeskFiles.createFileView({ api: aliasApi, t: (key) => key });
      document.querySelector('#test-root').append(aliasView.element);
      await aliasView.activate('/alias-refresh');
      treeItem(aliasView, 'alias').click();
      await wait(20);
      aliasEntries = [...aliasEntries, {
        name: 'new.txt', path: 'alias/new.txt', kind: 'file', hidden: false,
        ignored: false, symlink: false,
      }];
      aliasApi.emit({
        projectId: 'project-a', rootId: 'root-a', path: 'target/new.txt', kind: 'added',
      });
      await wait(20);
      const canonicalStructuralHintRefreshesAlias = Boolean(treeItem(aliasView, 'alias/new.txt'));
      aliasVisible = false;
      aliasApi.emit({
        projectId: 'project-a', rootId: 'root-a', path: 'target', kind: 'removed',
      });
      await wait(20);
      const aliasListsAfterRemoval = aliasLists;
      aliasApi.emit({
        projectId: 'project-a', rootId: 'root-a', path: 'alias/old.txt', kind: 'changed',
      });
      await wait(20);
      const removedAliasHasNoStaleReload = aliasLists === aliasListsAfterRemoval;
      await aliasView.destroy();

      let ignoredMetadata = false;
      const ignoredMetadataApi = makeFilesApi({
        entries: [fileEntry('ignored-later.txt')],
        read: async ({ path }) => ({
          ok: true,
          path,
          content: 'unchanged',
          revision: 'a'.repeat(64),
          ignored: ignoredMetadata,
        }),
      });
      const ignoredMetadataView = TabDeskFiles.createFileView({
        api: ignoredMetadataApi, t: (key) => key,
      });
      document.querySelector('#test-root').append(ignoredMetadataView.element);
      await ignoredMetadataView.activate('/ignored-metadata');
      treeItem(ignoredMetadataView, 'ignored-later.txt').click();
      await wait(20);
      ignoredMetadata = true;
      ignoredMetadataApi.emit({
        projectId: 'project-a', rootId: 'root-a', path: '.gitignore', kind: 'changed',
      });
      await wait(20);
      const ignoreOnlyHintUpdatesOpenStatus = ignoredMetadataView.element
        .querySelector('.files-status').textContent.includes('files.ignored');
      await ignoredMetadataView.destroy();

      const delayedB = deferred();
      const rootReads = [];
      let bLists = 0;
      const rootRaceApi = makeFilesApi({
        roots: [
          { id: 'root-b', kind: 'project', label: 'B' },
          { id: 'root-c', kind: 'worktree', label: 'C' },
        ],
        read: async (request) => {
          rootReads.push(request);
          return {
            ok: true, path: request.path, content: request.rootId,
            revision: (request.rootId === 'root-b' ? 'b' : 'c').repeat(64), ignored: false,
          };
        },
      });
      rootRaceApi.listProjectFiles = async ({ rootId }) => {
        if (rootId === 'root-b' && ++bLists === 2) return delayedB.promise;
        return { ok: true, entries: rootId === 'root-b' ? [fileEntry('B.txt')] : [] };
      };
      const rootRaceView = TabDeskFiles.createFileView({ api: rootRaceApi, t: (key) => key });
      document.querySelector('#test-root').append(rootRaceView.element);
      await rootRaceView.activate('/root-race');
      treeItem(rootRaceView, 'B.txt').click();
      await wait(10);
      selectRoot(rootRaceView, 'root-c');
      await wait(10);
      selectRoot(rootRaceView, 'root-b');
      await wait();
      selectRoot(rootRaceView, 'root-c');
      await wait(10);
      delayedB.resolve({ ok: true, entries: [fileEntry('B.txt')] });
      await wait(20);
      const rootRaceSafe = !rootReads.some(({ rootId, path }) => (
        rootId === 'root-c' && path === 'B.txt'
      ));
      await rootRaceView.destroy();

      const reloadGate = deferred();
      let conflictRead = 'initial';
      let concurrentWrites = 0;
      const concurrentApi = makeFilesApi({
        entries: [fileEntry('conflict.txt')],
        read: async ({ path }) => {
          if (conflictRead === 'reload') return reloadGate.promise;
          if (conflictRead === 'external') {
            return {
              ok: true, path, content: 'external', revision: 'e'.repeat(64), ignored: false,
            };
          }
          return { ok: true, path, content: 'disk', revision: 'd'.repeat(64), ignored: false };
        },
      });
      concurrentApi.writeProjectFile = async () => {
        concurrentWrites += 1;
        return { ok: true, revision: 'w'.repeat(64) };
      };
      let rootLeaveApproval = false;
      const concurrentView = TabDeskFiles.createFileView({
        api: concurrentApi,
        t: (key) => key,
        confirmDiscard: () => rootLeaveApproval,
        confirmReload: () => true,
      });
      document.querySelector('#test-root').append(concurrentView.element);
      await concurrentView.activate('/concurrent');
      treeItem(concurrentView, 'conflict.txt').click();
      await wait(10);
      await replaceFileText(concurrentView, 'local');
      const becameDirty = !concurrentView.element.querySelector('.files-save').disabled;
      const rootLeaveCanceled = concurrentView.confirmLeave() === false
        && concurrentView.hasUnsavedChanges();
      rootLeaveApproval = true;
      const rootLeaveApproved = typeof concurrentView.confirmLeave === 'function'
        && concurrentView.confirmLeave();
      const rootLeavePreservesDirty = concurrentView.hasUnsavedChanges()
        && concurrentView.element.querySelector('.cm-content').textContent === 'local';
      conflictRead = 'external';
      concurrentApi.emit({
        projectId: 'project-a', rootId: 'root-a', path: 'conflict.txt', kind: 'changed',
      });
      await wait(20);
      conflictRead = 'reload';
      const reloadButton = [...concurrentView.element.querySelectorAll('.files-conflict button')]
        .find((button) => button.textContent === 'files.reload');
      reloadButton.click();
      const pendingButtonsDisabled = [...concurrentView.element.querySelectorAll('.files-conflict button')]
        .every((button) => button.disabled)
        && concurrentView.element.querySelector('.files-save').disabled;
      const overwriteButton = [...concurrentView.element.querySelectorAll('.files-conflict button')]
        .find((button) => button.textContent === 'files.overwrite');
      overwriteButton.click();
      await wait();
      const concurrentActionIgnored = concurrentWrites === 0;
      reloadGate.resolve({
        ok: true, path: 'conflict.txt', content: 'external',
        revision: 'e'.repeat(64), ignored: false,
      });
      await wait(20);
      await concurrentView.destroy();

      const saveGate = deferred();
      let saveReadCount = 0;
      const saveApi = makeFilesApi({
        entries: [fileEntry('save.txt')],
        read: async ({ path }) => {
          saveReadCount += 1;
          return saveReadCount === 1
            ? { ok: true, path, content: 'disk', revision: 'd'.repeat(64), ignored: false }
            : { ok: true, path, content: 'local', revision: '1'.repeat(64), ignored: false };
        },
      });
      saveApi.writeProjectFile = () => saveGate.promise;
      const saveView = TabDeskFiles.createFileView({ api: saveApi, t: (key) => key });
      document.querySelector('#test-root').append(saveView.element);
      await saveView.activate('/save-hint');
      treeItem(saveView, 'save.txt').click();
      await wait(10);
      await replaceFileText(saveView, 'local');
      saveView.element.querySelector('.files-save').click();
      saveApi.emit({
        projectId: 'project-a', rootId: 'root-a', path: 'save.txt', kind: 'changed',
      });
      await wait(20);
      const pendingHintAbsorbed = saveReadCount === 1
        && saveView.element.querySelector('.files-status').textContent === 'files.dirty';
      saveGate.resolve({ ok: true, revision: '1'.repeat(64) });
      await wait(20);
      const ownSaveReconciledClean = saveView.element.querySelector('.files-status').textContent
        === 'files.saved'
        && saveView.element.querySelector('.cm-content').textContent === 'local'
        && !saveView.hasUnsavedChanges();
      await saveView.destroy();

      let mismatchReads = 0;
      const mismatchApi = makeFilesApi({
        entries: [fileEntry('mismatch.txt')],
        read: async ({ path }) => {
          mismatchReads += 1;
          return mismatchReads === 1
            ? { ok: true, path, content: 'disk', revision: 'd'.repeat(64), ignored: false }
            : { ok: true, path, content: 'external-r2', revision: '2'.repeat(64), ignored: false };
        },
      });
      mismatchApi.writeProjectFile = async () => ({ ok: true, revision: '1'.repeat(64) });
      const mismatchView = TabDeskFiles.createFileView({ api: mismatchApi, t: (key) => key });
      document.querySelector('#test-root').append(mismatchView.element);
      await mismatchView.activate('/save-mismatch');
      treeItem(mismatchView, 'mismatch.txt').click();
      await wait(10);
      await replaceFileText(mismatchView, 'local-r1');
      mismatchView.element.querySelector('.files-save').click();
      await wait(20);
      const postWriteMismatchConflicts = mismatchView.element.querySelector('.files-status').textContent
        === 'files.conflict'
        && mismatchView.element.querySelector('.cm-content').textContent === 'local-r1'
        && mismatchView.hasUnsavedChanges();
      await mismatchView.destroy();

      let deletionReads = 0;
      const deletionApi = makeFilesApi({
        entries: [fileEntry('deleted-after-save.txt')],
        read: async ({ path }) => {
          deletionReads += 1;
          return deletionReads === 1
            ? { ok: true, path, content: 'disk', revision: 'd'.repeat(64), ignored: false }
            : { ok: false, error: 'deleted' };
        },
      });
      deletionApi.writeProjectFile = async () => ({ ok: true, revision: '1'.repeat(64) });
      const deletionView = TabDeskFiles.createFileView({ api: deletionApi, t: (key) => key });
      document.querySelector('#test-root').append(deletionView.element);
      await deletionView.activate('/save-deletion');
      treeItem(deletionView, 'deleted-after-save.txt').click();
      await wait(10);
      await replaceFileText(deletionView, 'local-deleted');
      deletionView.element.querySelector('.files-save').click();
      await wait(20);
      const postWriteDeletionConflicts = deletionView.element.querySelector('.files-status').textContent
        === 'files.conflict'
        && deletionView.element.querySelector('.cm-content').textContent === 'local-deleted'
        && ![...deletionView.element.querySelectorAll('.files-conflict button')]
          .some((button) => button.textContent === 'files.overwrite');
      await deletionView.destroy();

      let locale = 'en';
      const localeT = (key) => locale + ':' + key;
      const localeLabelApi = makeFilesApi({
        entries: [fileEntry('label.txt')],
        read: async ({ path }) => ({
          ok: true, path, content: 'disk-label', revision: 'l'.repeat(64), ignored: false,
        }),
      });
      const localeLabelView = TabDeskFiles.createFileView({ api: localeLabelApi, t: localeT });
      document.querySelector('#test-root').append(localeLabelView.element);
      await localeLabelView.activate('/locale-label');
      treeItem(localeLabelView, 'label.txt').click();
      await wait(10);
      await replaceFileText(localeLabelView, 'local-label');
      localeLabelApi.emit({
        projectId: 'project-a', rootId: 'root-a', path: '', kind: 'watch-failed',
      });
      const localeEditorBefore = localeLabelView.element.querySelector('.cm-editor');
      const labelBeforeLanguage = localeLabelView.element.querySelector('.cm-content')
        .getAttribute('aria-label');
      locale = 'sv';
      localeLabelView.onLanguage();
      await wait(10);
      const localeContent = localeLabelView.element.querySelector('.cm-content');
      const editorLabelRetranslated = labelBeforeLanguage === 'en:files.panel'
        && localeContent.getAttribute('aria-label') === 'sv:files.panel';
      const localeStatePreserved = localeLabelView.element.querySelector('.cm-editor')
          === localeEditorBefore
        && localeContent.textContent === 'local-label'
        && localeLabelView.hasUnsavedChanges();
      const watchWarningRetranslated = localeLabelView.element
        .querySelector('.files-status').textContent
        === 'sv:files.dirty · sv:files.error.watch-failed';
      press(localeLabelView.element, 'z');
      await wait(10);
      const localeHistoryPreserved = localeContent.textContent === 'disk-label';
      await localeLabelView.destroy();

      locale = 'en';
      const localeErrorApi = makeFilesApi({
        entries: [fileEntry('binary.dat')],
        read: async () => ({ ok: false, error: 'not-text' }),
      });
      const localeErrorView = TabDeskFiles.createFileView({ api: localeErrorApi, t: localeT });
      document.querySelector('#test-root').append(localeErrorView.element);
      await localeErrorView.activate('/locale-error');
      treeItem(localeErrorView, 'binary.dat').click();
      await wait(10);
      const errorBeforeLanguage = localeErrorView.element.querySelector('.files-status').textContent;
      locale = 'sv';
      localeErrorView.onLanguage();
      await wait(10);
      const typedErrorRetranslated = errorBeforeLanguage === 'en:files.error.not-text'
        && localeErrorView.element.querySelector('.files-status').textContent
          === 'sv:files.error.not-text';
      await localeErrorView.destroy();

      locale = 'en';
      let rootOpenCount = 0;
      const rootGoneApi = makeFilesApi();
      rootGoneApi.openProjectFiles = async () => {
        rootOpenCount += 1;
        return {
          ok: true,
          projectId: 'project-a',
          roots: rootOpenCount === 1
            ? [
              { id: 'root-a', kind: 'project', label: 'A' },
              { id: 'root-gone', kind: 'worktree', label: 'Gone' },
            ]
            : [{ id: 'root-a', kind: 'project', label: 'A' }],
        };
      };
      rootGoneApi.listProjectFiles = async () => ({ ok: true, entries: [] });
      const rootGoneView = TabDeskFiles.createFileView({ api: rootGoneApi, t: localeT });
      document.querySelector('#test-root').append(rootGoneView.element);
      await rootGoneView.activate('/root-gone');
      selectRoot(rootGoneView, 'root-gone');
      await wait(10);
      await rootGoneView.deactivate();
      await rootGoneView.activate('/root-gone');
      const rootGoneBeforeLanguage = rootGoneView.element.querySelector('.files-status').textContent;
      locale = 'sv';
      rootGoneView.onLanguage();
      await wait(10);
      const rootGoneRetranslated = rootGoneBeforeLanguage === 'en:files.rootGone'
        && rootGoneView.element.querySelector('.files-status').textContent === 'sv:files.rootGone';
      await rootGoneView.destroy();

      const navigationWrite = deferred();
      const navigationReads = [];
      const navigationApi = makeFilesApi({
        entries: [fileEntry('nav-a.txt'), fileEntry('nav-b.txt')],
        read: async ({ path }) => {
          navigationReads.push(path);
          return {
            ok: true, path, content: path === 'nav-a.txt' ? 'A' : 'B',
            revision: (path === 'nav-a.txt' ? 'a' : 'b').repeat(64), ignored: false,
          };
        },
      });
      navigationApi.writeProjectFile = () => navigationWrite.promise;
      const navigationView = TabDeskFiles.createFileView({
        api: navigationApi, t: (key) => key, confirmDiscard: () => true,
      });
      document.querySelector('#test-root').append(navigationView.element);
      await navigationView.activate('/operation-navigation');
      treeItem(navigationView, 'nav-a.txt').click();
      await wait(10);
      await replaceFileText(navigationView, 'local-a');
      navigationView.element.querySelector('.files-save').click();
      treeItem(navigationView, 'nav-b.txt').click();
      await wait(20);
      navigationWrite.resolve({ ok: true, revision: '1'.repeat(64) });
      await wait(20);
      const navigationInvalidatesPending = navigationView.element.querySelector('.files-path').textContent
        === 'nav-b.txt'
        && navigationView.element.querySelector('.cm-content').textContent === 'B'
        && navigationReads.join(',') === 'nav-a.txt,nav-b.txt';
      await navigationView.destroy();

      const destroyWrite = deferred();
      let destroyReads = 0;
      const destroyApi = makeFilesApi({
        entries: [fileEntry('destroy.txt')],
        read: async ({ path }) => {
          destroyReads += 1;
          return { ok: true, path, content: 'disk', revision: 'd'.repeat(64), ignored: false };
        },
      });
      destroyApi.writeProjectFile = () => destroyWrite.promise;
      const destroyView = TabDeskFiles.createFileView({ api: destroyApi, t: (key) => key });
      document.querySelector('#test-root').append(destroyView.element);
      await destroyView.activate('/operation-destroy');
      treeItem(destroyView, 'destroy.txt').click();
      await wait(10);
      await replaceFileText(destroyView, 'local');
      destroyView.element.querySelector('.files-save').click();
      await destroyView.destroy();
      destroyWrite.resolve({ ok: true, revision: '1'.repeat(64) });
      await wait(20);
      const destroyInvalidatesPending = destroyReads === 1
        && !destroyView.element.querySelector('.cm-editor');

      let retryRead = 'initial';
      const retryApi = makeFilesApi({
        entries: [fileEntry('retry.txt')],
        read: async ({ path }) => {
          if (retryRead === 'failed') return { ok: false, error: 'unreadable' };
          if (retryRead === 'external') {
            return { ok: true, path, content: 'external', revision: 'e'.repeat(64), ignored: false };
          }
          return { ok: true, path, content: 'disk', revision: 'd'.repeat(64), ignored: false };
        },
      });
      const retryView = TabDeskFiles.createFileView({
        api: retryApi, t: (key) => key, confirmReload: () => true,
      });
      document.querySelector('#test-root').append(retryView.element);
      await retryView.activate('/operation-retry');
      treeItem(retryView, 'retry.txt').click();
      await wait(10);
      await replaceFileText(retryView, 'local');
      retryRead = 'external';
      retryApi.emit({
        projectId: 'project-a', rootId: 'root-a', path: 'retry.txt', kind: 'changed',
      });
      await wait(20);
      retryRead = 'failed';
      [...retryView.element.querySelectorAll('.files-conflict button')]
        .find((button) => button.textContent === 'files.reload').click();
      await wait(20);
      const buttonsReenabledAfterFailure = retryView.element.querySelector('.files-status').textContent
        === 'files.error.unreadable'
        && [...retryView.element.querySelectorAll('.files-conflict button')]
          .every((button) => !button.disabled);
      await retryView.destroy();

      const overwriteWrite = deferred();
      const overwriteRead = deferred();
      let overwritePhase = 'initial';
      let overwritePostReads = 0;
      const overwriteApi = makeFilesApi({
        entries: [fileEntry('overwrite.txt')],
        read: async ({ path }) => {
          if (overwritePhase === 'post') {
            overwritePostReads += 1;
            return overwriteRead.promise;
          }
          if (overwritePhase === 'external') {
            return { ok: true, path, content: 'external', revision: 'e'.repeat(64), ignored: false };
          }
          return { ok: true, path, content: 'disk', revision: 'd'.repeat(64), ignored: false };
        },
      });
      overwriteApi.writeProjectFile = () => overwriteWrite.promise;
      const overwriteView = TabDeskFiles.createFileView({ api: overwriteApi, t: (key) => key });
      document.querySelector('#test-root').append(overwriteView.element);
      await overwriteView.activate('/operation-overwrite');
      treeItem(overwriteView, 'overwrite.txt').click();
      await wait(10);
      await replaceFileText(overwriteView, 'local-overwrite');
      overwritePhase = 'external';
      overwriteApi.emit({
        projectId: 'project-a', rootId: 'root-a', path: 'overwrite.txt', kind: 'changed',
      });
      await wait(20);
      overwritePhase = 'post';
      [...overwriteView.element.querySelectorAll('.files-conflict button')]
        .find((button) => button.textContent === 'files.overwrite').click();
      overwriteWrite.resolve({ ok: true, revision: '1'.repeat(64) });
      await wait();
      const overwriteWaitsForReread = overwritePostReads === 1
        && [...overwriteView.element.querySelectorAll('.files-conflict button')]
          .every((button) => button.disabled);
      overwriteRead.resolve({
        ok: true, path: 'overwrite.txt', content: 'local-overwrite',
        revision: '1'.repeat(64), ignored: false,
      });
      await wait(20);
      const overwriteExactRereadClean = overwriteView.element.querySelector('.files-status').textContent
        === 'files.saved'
        && overwriteView.element.querySelector('.cm-content').textContent === 'local-overwrite'
        && !overwriteView.hasUnsavedChanges();
      await overwriteView.destroy();

      const concurrentSaveWrite = deferred();
      const concurrentSaveCalls = [];
      let concurrentSaveReads = 0;
      const concurrentSaveApi = makeFilesApi({
        entries: [fileEntry('concurrent-save.txt')],
        read: async ({ path }) => {
          concurrentSaveReads += 1;
          return concurrentSaveReads === 1
            ? { ok: true, path, content: 'disk', revision: 'd'.repeat(64), ignored: false }
            : {
              ok: true, path, content: 'saved-1', revision: '1'.repeat(64), ignored: false,
            };
        },
      });
      concurrentSaveApi.writeProjectFile = (request) => {
        concurrentSaveCalls.push(request);
        return concurrentSaveCalls.length === 1
          ? concurrentSaveWrite.promise
          : Promise.resolve({ ok: false, error: 'write-failed' });
      };
      const concurrentSaveView = TabDeskFiles.createFileView({
        api: concurrentSaveApi, t: (key) => key,
      });
      document.querySelector('#test-root').append(concurrentSaveView.element);
      await concurrentSaveView.activate('/concurrent-save');
      treeItem(concurrentSaveView, 'concurrent-save.txt').click();
      await wait(10);
      await replaceFileText(concurrentSaveView, 'saved-1');
      concurrentSaveView.element.querySelector('.files-save').click();
      await replaceFileText(concurrentSaveView, 'newer-2');
      concurrentSaveWrite.resolve({ ok: true, revision: '1'.repeat(64) });
      await wait(30);
      const concurrentSaveKeepsLaterEdit = concurrentSaveReads === 2
        && concurrentSaveView.element.querySelector('.files-status').textContent === 'files.dirty'
        && concurrentSaveView.element.querySelector('.cm-content').textContent === 'newer-2'
        && !concurrentSaveView.element.querySelector('.files-save').disabled;
      concurrentSaveView.element.querySelector('.files-save').click();
      await wait(20);
      const concurrentSaveAdvancesRevision = concurrentSaveCalls.length === 2
        && concurrentSaveCalls[1].content === 'newer-2'
        && concurrentSaveCalls[1].expectedRevision === '1'.repeat(64)
        && concurrentSaveView.element.querySelector('.cm-content').textContent === 'newer-2'
        && !concurrentSaveView.element.querySelector('.files-save').disabled;
      await concurrentSaveView.destroy();

      const saveWriteError = deferred();
      const saveWriteErrorApi = makeFilesApi({
        entries: [fileEntry('save-write-error.txt')],
        read: async ({ path }) => ({
          ok: true, path, content: 'disk', revision: 'd'.repeat(64), ignored: false,
        }),
      });
      saveWriteErrorApi.writeProjectFile = () => saveWriteError.promise;
      const saveWriteErrorView = TabDeskFiles.createFileView({
        api: saveWriteErrorApi, t: (key) => key,
      });
      document.querySelector('#test-root').append(saveWriteErrorView.element);
      await saveWriteErrorView.activate('/save-write-error');
      treeItem(saveWriteErrorView, 'save-write-error.txt').click();
      await wait(10);
      await replaceFileText(saveWriteErrorView, 'first');
      saveWriteErrorView.element.querySelector('.files-save').click();
      await replaceFileText(saveWriteErrorView, 'newer-write-error');
      saveWriteError.resolve({ ok: false, error: 'write-failed' });
      await wait(20);
      const saveWriteErrorUnlocks = saveWriteErrorView.element.querySelector('.files-status').textContent
        === 'files.error.write-failed'
        && saveWriteErrorView.element.querySelector('.cm-content').textContent === 'newer-write-error'
        && !saveWriteErrorView.element.querySelector('.files-save').disabled
        && saveWriteErrorView.hasUnsavedChanges();
      await saveWriteErrorView.destroy();

      const saveReadWrite = deferred();
      const saveReadError = deferred();
      let saveReadErrorCalls = 0;
      const saveReadErrorApi = makeFilesApi({
        entries: [fileEntry('save-read-error.txt')],
        read: async ({ path }) => {
          saveReadErrorCalls += 1;
          return saveReadErrorCalls === 1
            ? { ok: true, path, content: 'disk', revision: 'd'.repeat(64), ignored: false }
            : saveReadError.promise;
        },
      });
      saveReadErrorApi.writeProjectFile = () => saveReadWrite.promise;
      const saveReadErrorView = TabDeskFiles.createFileView({
        api: saveReadErrorApi, t: (key) => key,
      });
      document.querySelector('#test-root').append(saveReadErrorView.element);
      await saveReadErrorView.activate('/save-read-error');
      treeItem(saveReadErrorView, 'save-read-error.txt').click();
      await wait(10);
      await replaceFileText(saveReadErrorView, 'written-before-read-error');
      saveReadErrorView.element.querySelector('.files-save').click();
      saveReadWrite.resolve({ ok: true, revision: '1'.repeat(64) });
      await wait();
      await replaceFileText(saveReadErrorView, 'newer-read-error');
      saveReadError.resolve({ ok: false, error: 'unreadable' });
      await wait(20);
      const saveReadErrorUnlocks = saveReadErrorCalls === 2
        && saveReadErrorView.element.querySelector('.files-status').textContent
          === 'files.error.unreadable'
        && saveReadErrorView.element.querySelector('.cm-content').textContent === 'newer-read-error'
        && !saveReadErrorView.element.querySelector('.files-save').disabled
        && saveReadErrorView.hasUnsavedChanges();
      await saveReadErrorView.destroy();

      const concurrentReloadRead = deferred();
      let concurrentReloadPhase = 'initial';
      const concurrentReloadApi = makeFilesApi({
        entries: [fileEntry('concurrent-reload.txt')],
        read: async ({ path }) => {
          if (concurrentReloadPhase === 'reload') return concurrentReloadRead.promise;
          if (concurrentReloadPhase === 'external') {
            return { ok: true, path, content: 'external', revision: 'e'.repeat(64), ignored: false };
          }
          return { ok: true, path, content: 'disk', revision: 'd'.repeat(64), ignored: false };
        },
      });
      const concurrentReloadView = TabDeskFiles.createFileView({
        api: concurrentReloadApi, t: (key) => key, confirmReload: () => true,
      });
      document.querySelector('#test-root').append(concurrentReloadView.element);
      await concurrentReloadView.activate('/concurrent-reload');
      treeItem(concurrentReloadView, 'concurrent-reload.txt').click();
      await wait(10);
      await replaceFileText(concurrentReloadView, 'local-conflict');
      concurrentReloadPhase = 'external';
      concurrentReloadApi.emit({
        projectId: 'project-a', rootId: 'root-a', path: 'concurrent-reload.txt', kind: 'changed',
      });
      await wait(20);
      concurrentReloadPhase = 'reload';
      [...concurrentReloadView.element.querySelectorAll('.files-conflict button')]
        .find((button) => button.textContent === 'files.reload').click();
      await replaceFileText(concurrentReloadView, 'newer-during-reload');
      concurrentReloadRead.resolve({
        ok: true, path: 'concurrent-reload.txt', content: 'external',
        revision: 'e'.repeat(64), ignored: false,
      });
      await wait(20);
      const concurrentReloadPreservesEdit = concurrentReloadView.element
        .querySelector('.files-status').textContent === 'files.conflict'
        && concurrentReloadView.element.querySelector('.cm-content').textContent
          === 'newer-during-reload'
        && [...concurrentReloadView.element.querySelectorAll('.files-conflict button')]
          .every((button) => !button.disabled)
        && concurrentReloadView.hasUnsavedChanges();
      await concurrentReloadView.destroy();

      const overwriteDuringWriteGate = deferred();
      const overwriteDuringWriteCalls = [];
      let overwriteDuringWritePhase = 'initial';
      const overwriteDuringWriteApi = makeFilesApi({
        entries: [fileEntry('overwrite-during-write.txt')],
        read: async ({ path }) => {
          if (overwriteDuringWritePhase === 'external') {
            return { ok: true, path, content: 'external', revision: 'e'.repeat(64), ignored: false };
          }
          if (overwriteDuringWritePhase === 'post') {
            return {
              ok: true, path, content: 'overwrite-base',
              revision: '1'.repeat(64), ignored: false,
            };
          }
          return { ok: true, path, content: 'disk', revision: 'd'.repeat(64), ignored: false };
        },
      });
      overwriteDuringWriteApi.writeProjectFile = (request) => {
        overwriteDuringWriteCalls.push(request);
        return overwriteDuringWriteCalls.length === 1
          ? overwriteDuringWriteGate.promise
          : Promise.resolve({ ok: false, error: 'write-failed' });
      };
      const overwriteDuringWriteView = TabDeskFiles.createFileView({
        api: overwriteDuringWriteApi, t: (key) => key,
      });
      document.querySelector('#test-root').append(overwriteDuringWriteView.element);
      await overwriteDuringWriteView.activate('/overwrite-during-write');
      treeItem(overwriteDuringWriteView, 'overwrite-during-write.txt').click();
      await wait(10);
      await replaceFileText(overwriteDuringWriteView, 'overwrite-base');
      overwriteDuringWritePhase = 'external';
      overwriteDuringWriteApi.emit({
        projectId: 'project-a', rootId: 'root-a', path: 'overwrite-during-write.txt', kind: 'changed',
      });
      await wait(20);
      overwriteDuringWritePhase = 'post';
      [...overwriteDuringWriteView.element.querySelectorAll('.files-conflict button')]
        .find((button) => button.textContent === 'files.overwrite').click();
      await replaceFileText(overwriteDuringWriteView, 'newer-during-overwrite-write');
      overwriteDuringWriteGate.resolve({ ok: true, revision: '1'.repeat(64) });
      await wait(30);
      const overwriteWriteEditBecomesDirty = overwriteDuringWriteView.element
        .querySelector('.files-status').textContent === 'files.dirty'
        && overwriteDuringWriteView.element.querySelector('.cm-content').textContent
          === 'newer-during-overwrite-write'
        && !overwriteDuringWriteView.element.querySelector('.files-save').disabled;
      overwriteDuringWriteView.element.querySelector('.files-save').click();
      await wait(20);
      const overwriteWriteEditAdvancesRevision = overwriteDuringWriteCalls.length === 2
        && overwriteDuringWriteCalls[1].expectedRevision === '1'.repeat(64)
        && overwriteDuringWriteCalls[1].content === 'newer-during-overwrite-write';
      await overwriteDuringWriteView.destroy();

      const overwriteDuringReadGate = deferred();
      const overwriteDuringReadCalls = [];
      let overwriteDuringReadPhase = 'initial';
      let overwriteDuringReadPostReads = 0;
      const overwriteDuringReadApi = makeFilesApi({
        entries: [fileEntry('overwrite-during-read.txt')],
        read: async ({ path }) => {
          if (overwriteDuringReadPhase === 'external') {
            return { ok: true, path, content: 'external', revision: 'e'.repeat(64), ignored: false };
          }
          if (overwriteDuringReadPhase === 'post') {
            overwriteDuringReadPostReads += 1;
            return overwriteDuringReadGate.promise;
          }
          return { ok: true, path, content: 'disk', revision: 'd'.repeat(64), ignored: false };
        },
      });
      overwriteDuringReadApi.writeProjectFile = (request) => {
        overwriteDuringReadCalls.push(request);
        return overwriteDuringReadCalls.length === 1
          ? Promise.resolve({ ok: true, revision: '1'.repeat(64) })
          : Promise.resolve({ ok: false, error: 'write-failed' });
      };
      const overwriteDuringReadView = TabDeskFiles.createFileView({
        api: overwriteDuringReadApi, t: (key) => key,
      });
      document.querySelector('#test-root').append(overwriteDuringReadView.element);
      await overwriteDuringReadView.activate('/overwrite-during-read');
      treeItem(overwriteDuringReadView, 'overwrite-during-read.txt').click();
      await wait(10);
      await replaceFileText(overwriteDuringReadView, 'overwrite-read-base');
      overwriteDuringReadPhase = 'external';
      overwriteDuringReadApi.emit({
        projectId: 'project-a', rootId: 'root-a', path: 'overwrite-during-read.txt', kind: 'changed',
      });
      await wait(20);
      overwriteDuringReadPhase = 'post';
      [...overwriteDuringReadView.element.querySelectorAll('.files-conflict button')]
        .find((button) => button.textContent === 'files.overwrite').click();
      await wait();
      await replaceFileText(overwriteDuringReadView, 'newer-during-overwrite-read');
      overwriteDuringReadGate.resolve({
        ok: true, path: 'overwrite-during-read.txt', content: 'overwrite-read-base',
        revision: '1'.repeat(64), ignored: false,
      });
      await wait(20);
      const overwriteReadEditBecomesDirty = overwriteDuringReadPostReads === 1
        && overwriteDuringReadView.element.querySelector('.files-status').textContent
          === 'files.dirty'
        && overwriteDuringReadView.element.querySelector('.cm-content').textContent
          === 'newer-during-overwrite-read'
        && !overwriteDuringReadView.element.querySelector('.files-save').disabled
        && overwriteDuringReadView.hasUnsavedChanges();
      overwriteDuringReadView.element.querySelector('.files-save').click();
      await wait(20);
      const overwriteReadEditAdvancesRevision = overwriteDuringReadCalls.length === 2
        && overwriteDuringReadCalls[1].expectedRevision === '1'.repeat(64)
        && overwriteDuringReadCalls[1].content === 'newer-during-overwrite-read';
      await overwriteDuringReadView.destroy();

      const overwriteMismatchRead = deferred();
      const overwriteMismatchCalls = [];
      let overwriteMismatchPhase = 'initial';
      let overwriteMismatchPostReads = 0;
      const overwriteMismatchApi = makeFilesApi({
        entries: [fileEntry('overwrite-mismatch.txt')],
        read: async ({ path }) => {
          if (overwriteMismatchPhase === 'external') {
            return { ok: true, path, content: 'external', revision: 'e'.repeat(64), ignored: false };
          }
          if (overwriteMismatchPhase === 'post') {
            overwriteMismatchPostReads += 1;
            return overwriteMismatchRead.promise;
          }
          return { ok: true, path, content: 'disk', revision: 'd'.repeat(64), ignored: false };
        },
      });
      overwriteMismatchApi.writeProjectFile = (request) => {
        overwriteMismatchCalls.push(request);
        return overwriteMismatchCalls.length === 1
          ? Promise.resolve({ ok: true, revision: '1'.repeat(64) })
          : Promise.resolve({ ok: false, error: 'write-failed' });
      };
      const overwriteMismatchView = TabDeskFiles.createFileView({
        api: overwriteMismatchApi, t: (key) => key,
      });
      document.querySelector('#test-root').append(overwriteMismatchView.element);
      await overwriteMismatchView.activate('/overwrite-mismatch');
      treeItem(overwriteMismatchView, 'overwrite-mismatch.txt').click();
      await wait(10);
      await replaceFileText(overwriteMismatchView, 'overwrite-r1');
      overwriteMismatchPhase = 'external';
      overwriteMismatchApi.emit({
        projectId: 'project-a', rootId: 'root-a', path: 'overwrite-mismatch.txt', kind: 'changed',
      });
      await wait(20);
      overwriteMismatchPhase = 'post';
      [...overwriteMismatchView.element.querySelectorAll('.files-conflict button')]
        .find((button) => button.textContent === 'files.overwrite').click();
      await wait();
      await replaceFileText(overwriteMismatchView, 'newer-before-r2');
      overwriteMismatchRead.resolve({
        ok: true, path: 'overwrite-mismatch.txt', content: 'external-r2',
        revision: '2'.repeat(64), ignored: false,
      });
      await wait(20);
      const overwriteMismatchRemainsConflict = overwriteMismatchPostReads === 1
        && overwriteMismatchView.element.querySelector('.files-status').textContent
          === 'files.conflict'
        && overwriteMismatchView.element.querySelector('.cm-content').textContent
          === 'newer-before-r2'
        && [...overwriteMismatchView.element.querySelectorAll('.files-conflict button')]
          .every((button) => !button.disabled)
        && overwriteMismatchView.hasUnsavedChanges();
      [...overwriteMismatchView.element.querySelectorAll('.files-conflict button')]
        .find((button) => button.textContent === 'files.overwrite').click();
      await wait(20);
      const overwriteMismatchAdvancesRevision = overwriteMismatchCalls.length === 2
        && overwriteMismatchCalls[1].expectedRevision === '2'.repeat(64)
        && overwriteMismatchCalls[1].content === 'newer-before-r2';
      await overwriteMismatchView.destroy();

      // openTarget: worktree root switch, parent expansion, line/col jump, dirty preserve, directory focus
      const targetApi = {
        async openProjectFiles() {
          return {
            ok: true,
            projectId: 'p-target',
            roots: [
              { id: 'main', kind: 'main', label: 'main' },
              { id: 'wt', kind: 'worktree', label: 'feat-x' },
            ],
          };
        },
        async listProjectFiles({ rootId, directory }) {
          if (rootId === 'wt' && !directory) {
            return {
              ok: true,
              entries: [
                { name: 'src', path: 'src', kind: 'directory', hidden: false, ignored: false, symlink: false },
              ],
            };
          }
          if (rootId === 'wt' && directory === 'src') {
            return {
              ok: true,
              entries: [
                { name: 'app.js', path: 'src/app.js', kind: 'file', hidden: false, ignored: false, symlink: false },
              ],
            };
          }
          return { ok: true, entries: [] };
        },
        async readProjectFile({ path: filePath }) {
          if (filePath === 'src/app.js') {
            return {
              ok: true,
              path: 'src/app.js',
              content: 'line one\\nline two\\nconst target = 42;\\n',
              revision: 'a'.repeat(64),
              ignored: false,
            };
          }
          return { ok: false, error: 'deleted' };
        },
        async writeProjectFile() { return { ok: true, revision: 'b'.repeat(64) }; },
        async watchProjectFiles() { return { ok: true }; },
        async unwatchProjectFiles() { return { ok: true }; },
        onProjectFilesChanged() { return () => {}; },
      };
      const targetView = TabDeskFiles.createFileView({
        api: targetApi,
        t: (key) => key,
        confirmDiscard: () => false,
      });
      document.body.append(targetView.element);
      const targetOpened = await targetView.openTarget({
        projectPath: '/project',
        rootId: 'wt',
        path: 'src/app.js',
        kind: 'file',
        line: 3,
        column: 7,
      });
      const targetRootSelect = targetView.element.querySelector('.files-root');
      const targetSrcDir = [...targetView.element.querySelectorAll('[role="treeitem"]')]
        .find((item) => item.dataset.path === 'src');
      const activeLineAfterOpen = targetView.element.querySelector('.cm-activeLine')?.textContent;
      const revealCheck = create({ label: 'Reveal position test' });
      revealCheck.editor.setDocument('line one\\nline two\\nconst target = 42;\\n', { anchor: 0, head: 0 });
      revealCheck.editor.revealPosition(3, 7);
      const expectedPos = 'line one\\nline two\\n'.length + 6;
      const revealSelection = revealCheck.editor.getSelection();
      revealCheck.editor.destroy();
      revealCheck.host.remove();
      const targetJumpedToLine = Boolean(
        targetOpened
        && targetRootSelect.value === 'wt'
        && targetSrcDir && targetSrcDir.getAttribute('aria-expanded') === 'true'
        && activeLineAfterOpen === 'const target = 42;'
        && revealSelection.anchor === expectedPos
        && revealSelection.head === expectedPos
      );
      await replaceFileText(targetView, '// edit\\nline two\\nconst target = 42;\\n');
      const targetDirtyBefore = targetView.hasUnsavedChanges();
      const targetReopened = await targetView.openTarget({
        projectPath: '/project',
        rootId: 'wt',
        path: 'src/app.js',
        kind: 'file',
        line: 2,
        column: 1,
      });
      const activeLineAfterReopen = targetView.element.querySelector('.cm-activeLine')?.textContent;
      const targetPreservedDirty = Boolean(
        targetDirtyBefore
        && targetReopened
        && targetView.hasUnsavedChanges()
        && targetView.element.querySelector('.cm-content').textContent.includes('// edit')
        && activeLineAfterReopen === 'line two'
      );
      const targetDirOpened = await targetView.openTarget({
        projectPath: '/project',
        rootId: 'wt',
        path: 'src',
        kind: 'directory',
      });
      const targetDirFocused = Boolean(
        targetDirOpened
        && targetSrcDir
        && document.activeElement === targetSrcDir
      );
      await targetView.destroy();
      targetView.element.remove();

      return {
        suppressed,
        clamped,
        savePrevented,
        saveCalled,
        readOnly,
        readOnlyAfterDocument,
        writableAgain,
        themeAfterDocument,
        syntaxTracksTheme,
        lowContrastCorrected,
        adjustedColor,
        undoDocument,
        undoChanges,
        matcherCalls,
        expectedCss,
        expectedJs,
        racedHTML,
        languageAfterDocument,
        unknownPlain,
        rejectedPlain,
        pendingSettled,
        destroyed,
        failedOpenBlank,
        failedOpenReadOnly,
        failedOpenSafe,
        watchWarningSurvivesFileActions,
        watchWarningCombinesWithDocumentError,
        persistentWatchStatus,
        persistentWatchErrorStatus,
        startupWatchWarningSurvivesAutoOpen,
        warningHeldWhileNewWatchPending,
        staleWatchSuccessInert,
        currentWatchSuccessClearsWarning,
        ordinaryHintsDoNotClearWatchWarning,
        failedOtherRootKeepsWatchWarning,
        failedOtherRootStatus,
        watchGenerationCalls,
        explicitCurrentRewatchClearsWarning,
        deactivateClearsWarningImmediately,
        pendingWatchAfterDeactivateInert,
        destroyClearsWarningImmediately,
        pendingWatchAfterDestroyInert,
        canonicalStructuralHintRefreshesAlias,
        removedAliasHasNoStaleReload,
        ignoreOnlyHintUpdatesOpenStatus,
        rootRaceSafe,
        becameDirty,
        rootLeaveCanceled,
        rootLeaveApproved,
        rootLeavePreservesDirty,
        pendingButtonsDisabled,
        concurrentActionIgnored,
        pendingHintAbsorbed,
        ownSaveReconciledClean,
        postWriteMismatchConflicts,
        postWriteDeletionConflicts,
        editorLabelRetranslated,
        localeStatePreserved,
        localeHistoryPreserved,
        watchWarningRetranslated,
        typedErrorRetranslated,
        rootGoneRetranslated,
        navigationInvalidatesPending,
        destroyInvalidatesPending,
        buttonsReenabledAfterFailure,
        overwriteWaitsForReread,
        overwriteExactRereadClean,
        concurrentSaveKeepsLaterEdit,
        concurrentSaveAdvancesRevision,
        saveWriteErrorUnlocks,
        saveReadErrorUnlocks,
        concurrentReloadPreservesEdit,
        overwriteWriteEditBecomesDirty,
        overwriteWriteEditAdvancesRevision,
        overwriteReadEditBecomesDirty,
        overwriteReadEditAdvancesRevision,
        overwriteMismatchRemainsConflict,
        overwriteMismatchAdvancesRevision,
        targetJumpedToLine,
        targetPreservedDirty,
        targetDirFocused,
      };
    })()`);

    console.log('== project file editor controller ==');
    ok('setDocument suppresses outward onChange', result.suppressed);
    ok('setDocument clamps both selection endpoints',
      result.clamped.anchor === 3 && result.clamped.head === 0,
      JSON.stringify(result.clamped));
    ok('Mod-s invokes onSave', result.saveCalled);
    ok('Mod-s prevents the browser default', result.savePrevented);
    ok('read-only disables content editability', result.readOnly);
    ok('new document preserves read-only editability', result.readOnlyAfterDocument);
    ok('writable mode restores content editability', result.writableAgain);
    ok('new document preserves the current theme', result.themeAfterDocument);
    ok('syntax keyword color follows a live theme change', result.syntaxTracksTheme);
    ok('low-contrast syntax colors become readable on the editor background',
      result.lowContrastCorrected, result.adjustedColor);
    ok('undo cannot restore a previous document', result.undoDocument === 'B', result.undoDocument);
    ok('cross-document undo emits no onChange', result.undoChanges === 0, String(result.undoChanges));
    ok('language test seam controls the real controller matcher', result.matcherCalls >= 5,
      String(result.matcherCalls));
    ok('out-of-order language loads keep the latest real reconfigure result',
      result.expectedCss !== result.expectedJs && result.racedHTML === result.expectedCss,
      JSON.stringify({ css: result.expectedCss, js: result.expectedJs, raced: result.racedHTML }));
    ok('new document preserves the current language extension',
      result.languageAfterDocument === result.expectedCss,
      JSON.stringify({ expected: result.expectedCss, actual: result.languageAfterDocument }));
    ok('unknown language reconfigures to plain text', result.unknownPlain);
    ok('rejected language loader reconfigures to plain text', result.rejectedPlain);
    ok('destroy invalidates and settles a pending language load', result.pendingSettled && result.destroyed);
    ok('failed file open clears the stale editor buffer', result.failedOpenBlank);
    ok('failed file open leaves the editor read-only', result.failedOpenReadOnly);
    ok('failed file open shows only the requested relative path and typed message', result.failedOpenSafe);
    ok('watch failure survives open save watcher hints and tree rebuild',
      result.watchWarningSurvivesFileActions, result.persistentWatchStatus);
    ok('actionable document error and watch failure share the accessible status',
      result.watchWarningCombinesWithDocumentError, result.persistentWatchErrorStatus);
    ok('startup watch rejection survives remembered-file auto-open',
      result.startupWatchWarningSurvivesAutoOpen);
    ok('old warning remains while the replacement root watch is pending',
      result.warningHeldWhileNewWatchPending);
    ok('late success for the previous root cannot clear the active warning',
      result.staleWatchSuccessInert);
    ok('successful watch for the exact active root clears the warning',
      result.currentWatchSuccessClearsWarning);
    ok('ordinary watcher hints and tree rebuilds do not imply watcher recovery',
      result.ordinaryHintsDoNotClearWatchWarning);
    ok('failed replacement watch keeps the watcher warning active',
      result.failedOtherRootKeepsWatchWarning,
      `${result.failedOtherRootStatus}; calls=${result.watchGenerationCalls}`);
    ok('explicit successful rewatch of the active root clears the warning',
      result.explicitCurrentRewatchClearsWarning);
    ok('deactivate clears watcher warning before pending watcher work settles',
      result.deactivateClearsWarningImmediately);
    ok('watch completion after deactivate is inert', result.pendingWatchAfterDeactivateInert);
    ok('destroy clears watcher warning before pending watcher work settles',
      result.destroyClearsWarningImmediately);
    ok('watch completion after destroy is inert', result.pendingWatchAfterDestroyInert);
    ok('canonical structural watcher hints refresh expanded symlink aliases',
      result.canonicalStructuralHintRefreshesAlias);
    ok('root rebuild drops detached alias directory records', result.removedAliasHasNoStaleReload);
    ok('ignore-only watcher hints update the open document status',
      result.ignoreOnlyHintUpdatesOpenStatus);
    ok('stale root-switch continuation cannot open the prior root lastFile', result.rootRaceSafe);
    ok('real editor input drives the file view dirty state', result.becameDirty);
    ok('root leave cancel and approval are non-mutating for the dirty buffer',
      result.rootLeaveCanceled && result.rootLeaveApproved && result.rootLeavePreservesDirty);
    ok('pending reload disables every competing document action', result.pendingButtonsDisabled);
    ok('overwrite is ignored while reload is pending', result.concurrentActionIgnored);
    ok('matching watcher hint is absorbed while its save is pending', result.pendingHintAbsorbed);
    ok('successful save becomes clean only after exact R1 reread', result.ownSaveReconciledClean);
    ok('post-write R2 keeps local content in conflict', result.postWriteMismatchConflicts);
    ok('post-write deletion keeps local content without overwrite', result.postWriteDeletionConflicts);
    ok('language change updates the live editor aria-label', result.editorLabelRetranslated);
    ok('language change keeps the same dirty editor state', result.localeStatePreserved);
    ok('language change preserves editor undo history', result.localeHistoryPreserved);
    ok('language change retranslates the persistent watcher warning',
      result.watchWarningRetranslated);
    ok('active typed error retranslates on language change', result.typedErrorRetranslated);
    ok('active root-gone notice retranslates on language change', result.rootGoneRetranslated);
    ok('file navigation invalidates a pending save and its post-read', result.navigationInvalidatesPending);
    ok('destroy invalidates a pending save and its post-read', result.destroyInvalidatesPending);
    ok('document action buttons re-enable after reload failure', result.buttonsReenabledAfterFailure);
    ok('overwrite remains pending until its exact semantic reread', result.overwriteWaitsForReread);
    ok('overwrite becomes clean only after matching revision and content', result.overwriteExactRereadClean);
    ok('save reconciliation preserves a later edit and unlocks dirty state',
      result.concurrentSaveKeepsLaterEdit);
    ok('next save uses the verified concurrent-save revision', result.concurrentSaveAdvancesRevision);
    ok('save write failure unlocks without dropping a later edit', result.saveWriteErrorUnlocks);
    ok('save reread failure unlocks without dropping a later edit', result.saveReadErrorUnlocks);
    ok('stale reload unlocks without applying over a later edit', result.concurrentReloadPreservesEdit);
    ok('edit during overwrite write becomes dirty against the verified write base',
      result.overwriteWriteEditBecomesDirty);
    ok('save after concurrent overwrite uses the verified overwrite revision',
      result.overwriteWriteEditAdvancesRevision);
    ok('edit during overwrite reread becomes dirty against the verified write base',
      result.overwriteReadEditBecomesDirty);
    ok('save after concurrent overwrite reread uses the verified overwrite revision',
      result.overwriteReadEditAdvancesRevision);
    ok('newer disk snapshot during overwrite reread preserves the later edit in conflict',
      result.overwriteMismatchRemainsConflict);
    ok('retry after overwrite mismatch uses the newer disk revision',
      result.overwriteMismatchAdvancesRevision);
    ok('openTarget switches to worktree root, expands parents, and jumps to line and column',
      result.targetJumpedToLine);
    ok('openTarget on an already-open dirty file jumps without discarding edits',
      result.targetPreservedDirty);
    ok('openTarget on a directory expands and focuses it in the tree',
      result.targetDirFocused);
  } catch (error) {
    failures += 1;
    console.error(error && error.stack ? error.stack : error);
  } finally {
    cleanup(window);
    app.exit(failures ? 1 : 0);
  }
});
