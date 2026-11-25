import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { createFakeDocument } from '../../external/effetune/tests/helpers/fake-dom.mjs';

const assetsIndex = process.argv.indexOf('--assets');
assert.ok(assetsIndex >= 0, 'Pass --assets <generated WebView directory>');
const assets = path.resolve(process.argv[assetsIndex + 1]);
const assetText = relative => readFile(path.join(assets, relative), 'utf8');
const assetModule = relative => import(pathToFileURL(path.join(assets, relative)).href);

test('Headphone EQ downloads only on focus or selection and keeps free text and local files private', async () => {
  const requests = [], loaded = [];
  const root = 'https://raw.githubusercontent.com/jaakkopasanen/AutoEq/';
  const context = { window: {}, FirAssetEqPlugin: class {}, URL, console,
    document: { createElement: tag => new Element(tag) },
    fetch: async (...args) => {
      requests.push(args);
      return { ok: true, text: async () => String(args[0]).endsWith('INDEX.md')
        ? '- [Example Headphone](./source/rig/Example%20Headphone) by source on rig'
        : 'frequency,raw,target\n20,1,0\n20000,2,0' };
    } };
  vm.runInNewContext(await assetText('plugins/eq/headphone_eq.js'), context);
  const Headphone = context.window.HeadphoneEQPlugin;
  const plugin = Object.assign(Object.create(Headphone.prototype), {
    id: 1, _measurementLoad: 0, _withProgress: (_message, operation) => operation(),
    _setStatus() {}, _renderStatus() {},
    _loadText(...args) { loaded.push(args); return true; }
  });
  const [search, list] = plugin._createSearch();
  assert.equal(requests.length, 0, 'adding the effect does not request the index');
  assert.equal(search.placeholder, 'Search headphones or paste an AutoEQ link');
  await search.dispatch('focus');
  await Headphone._loadAutoEqIndex();
  await new Promise(setImmediate);
  assert.deepEqual(requests, [[root + 'master/results/INDEX.md']], 'no options, body or custom headers');
  await search.dispatch('focus');
  assert.equal(requests.length, 1, 'the index is cached per page');
  search.value = 'private typed text / local-file.flac';
  await search.dispatch('input'); await search.dispatch('change');
  assert.equal(requests.length, 1, 'free text filtering is local');
  search.value = list.children[0].value;
  await search.dispatch('change');
  assert.deepEqual(requests[1], [root + 'master/results/source/rig/Example%20Headphone/Example%20Headphone.csv']);
  assert.equal(search.value, '');
  search.value = 'https://github.com/jaakkopasanen/AutoEq/blob/master/results/example.csv';
  await search.dispatch('change');
  assert.deepEqual(requests[2], [root + 'master/results/example.csv']);
  for (const url of ['https://github.com/other/repo/blob/main/data.csv',
    'https://raw.githubusercontent.com/other/repo/main/data.csv', 'https://example.com/data.csv']) {
    search.value = url; await search.dispatch('change');
  }
  assert.equal(requests.length, 3, 'other repositories and origins do not reach fetch');
  plugin._loadFile({ name: 'private-local-name.csv', text: async () => 'private measurement' }, 'measurement');
  assert.equal(requests.length, 3, 'local file contents and names are not uploaded');
  assert.equal(loaded.length, 3, 'two downloaded CSVs and one local file reach the parser');
});

test('WebView CSP is exact and verification rejects widening', async () => {
  const htmlPath = path.join(assets, 'effetune.html');
  const html = await readFile(htmlPath, 'utf8');
  const expected = "default-src 'self' blob: data:; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:; connect-src 'self' blob: https://raw.githubusercontent.com/jaakkopasanen/AutoEq/; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline' blob:;";
  assert.deepEqual([...html.matchAll(/<meta http-equiv="Content-Security-Policy" content="([^"]*)">/g)].map(m => m[1]), [expected]);
  const verifier = new URL('../../tools/verify-ui-assets.mjs', import.meta.url);
  const previousArguments = process.argv;
  process.argv = [process.execPath, fileURLToPath(verifier), '--assets', assets];
  try {
    let revision = 0;
    for (const replacement of ['https://raw.githubusercontent.com/', 'https:', '*',
      'https://raw.githubusercontent.com/jaakkopasanen/AutoEq/ https://example.com/']) {
      await writeFile(htmlPath, html.replace('https://raw.githubusercontent.com/jaakkopasanen/AutoEq/', replacement));
      await assert.rejects(import(`${verifier.href}?cspContract=${++revision}`), /Unexpected WebView Content-Security-Policy/);
    }
  } finally { await writeFile(htmlPath, html); process.argv = previousArguments; }
});

test('VST startup and update actions cannot prefetch browser DSP or start web updates', async () => {
  const app = await assetText('js/app.js');
  assert.doesNotMatch(app, /this\.audioManager\.prefetchDspModule\(|const midiPreference =|const midiOutputKey =/);
  const context = await bootstrap(async () => ({ ok: true }));
  assert.equal(context.window.webUpdateManager, undefined);
  const { registerServiceWorker } = await assetModule('js/app-bootstrap.js');
  // ElectronIntegration derives isElectron from the VST bootstrap's electronAPI.
  const integrationSource = await assetText('js/electron-integration.js');
  assert.ok(integrationSource.includes('this.isElectron = window.electronAPI !== undefined || isElectronUA;'));
  context.window.electronIntegration = { isElectron: context.window.electronAPI !== undefined };
  context.window.navigator = { serviceWorker: { register() { assert.fail('VST must not register a service worker'); } } };
  registerServiceWorker(context.window);
  assert.equal(context.window.webUpdateManager, undefined);
  vm.runInNewContext('optionalUpdate = () => window.webUpdateManager?.onApplicationReady?.();', context);
  assert.equal(await context.optionalUpdate(), undefined);
  await context.window.electronAPI.forceCheckForUpdates();
  assert.doesNotMatch(await assetText('js/startup.js'), /app-bootstrap|registerServiceWorker/);
  assert.doesNotMatch(await assetText('js/visualizer/visualizer-view.js'), /browser-media-info|getBrowserMediaInfo|getVisualizerLyrics|getHostDisplaySeconds/);
});

async function withNativeInputLifecycle({ hidden, inputDeviceId }, run) {
  const previous = { window: globalThis.window, document: globalThis.document,
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator') };
  let manager, powerView, sources;
  try {
    let captures = 0, acquisitions = 0, boundaryCalls = 0, flushed = 0;
    const errors = [], draws = [[], []], storage = new Map(), hostCalls = [];
    const context = await bootstrap(async serialized => {
      hostCalls.push(JSON.parse(serialized));
      const { type } = JSON.parse(serialized);
      if (type === 'config/load') return { ok: true, config: { theme: 'graphite', startupView: 'effects' } };
      return { ok: true, dspReady: true, engineSampleRate: 48000, channels: 2 };
    });
    const { window, document, navigator } = context;
    const fire = (target, type, event = {}) => {
      for (const listener of target.listeners.get(type) || []) listener({ type, ...event });
    };
    document.hidden = hidden;
    document.querySelector = () => null;
    window.location = { search: '' };
    window.sessionStorage = { getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) };
    window.navigator = navigator;
    navigator.mediaDevices = { addEventListener() {}, getUserMedia() {
      captures++; return Promise.reject(new Error('Unexpected browser capture'));
    } };
    window.audioPreferences = inputDeviceId === undefined ? {} : { inputDeviceId, outputChannels: 2 };
    Object.assign(globalThis, { window, document });
    Object.defineProperty(globalThis, 'navigator', { value: navigator, configurable: true });
    const { AudioManager } = await assetModule('vst-audio-manager.js');
    const { ElectronIntegration } = await assetModule('js/electron-integration.js');
    window.electronIntegration = { isElectron: true, audioPreferences: { ...window.audioPreferences },
      loadAudioPreferences() { return ElectronIntegration.prototype.loadAudioPreferences.call(this); } };
    manager = new AudioManager();
    clearInterval(manager.telemetryTimer);
    const io = manager.ioManager;
    const acquire = io.beginReacquireAudioInput, boundary = io._acquireStreamWithTimeout;
    // Observation only: execute the original methods if reached. Do not replace
    // any controller, gesture, lifecycle, decision, or reconciliation method.
    io.beginReacquireAudioInput = (...args) => { acquisitions++; return acquire.apply(io, args); };
    io._acquireStreamWithTimeout = (...args) => { boundaryCalls++; return boundary.apply(io, args); };
    const { NO_AUDIO_INPUT_DEVICE_ID } = await assetModule('js/audio/audio-device-constants.js');
    const expectNoInput = () => {
      const input = io.getInputSnapshot();
      assert.equal(input.inputConfigured, false);
      assert.equal(input.state, 'not-configured');
      assert.equal(input.inputSourcePresent, false);
      assert.equal(input.inputRouteConnected, false);
      assert.equal(input.trackState, 'absent');
      assert.equal(io.lastInputInitializationError, null);
      assert.equal(window.audioPreferences.inputDeviceId, NO_AUDIO_INPUT_DEVICE_ID);
      assert.equal(window.electronIntegration.audioPreferences.inputDeviceId, NO_AUDIO_INPUT_DEVICE_ID);
    };
    expectNoInput(); // Constructor must already be consistent, before initAudio.
    await window.electronIntegration.loadAudioPreferences();
    expectNoInput(); // Loading preferences must not restore the default mic.
    assert.equal(await manager.initAudio(), ''); // Use the actual VST startup path.
    [manager.pipelineA, manager.pipelineB] = draws.map((history, i) => [{ id: i + 1,
      type: 'VolumePlugin', enabled: true, getTemporalCapability: () => 'stateless',
      setPowerUiEnabled(enabled) { history.push(enabled); }
    }]);
    const policy = manager.powerPolicyController;
    const { PowerPolicyController } = await assetModule('js/audio/power-policy-controller.js');
    for (const name of ['beginUserGestureResume', 'requestResumeFromUserInteraction',
      'requestReconcile', 'handlePageLifecycleEvent']) {
      assert.equal(policy[name], PowerPolicyController.prototype[name], `real ${name}`);
    }
    const { PowerStateView } = await assetModule('js/ui/power-state-view.js');
    const action = new Element('button');
    action.dataset.powerResumeAction = '';
    action.hidden = true;
    powerView = new PowerStateView({ eventSource: manager, documentRef: document,
      actionResolver: () => [action], onResume: () => policy.requestResumeFromUserGesture('dedicated-input') });
    const method = (text, name) => {
      const found = text.match(new RegExp(`    ${name}\\([^\\n]*\\) \\{[\\s\\S]*?\\n    \\}`))?.[0];
      assert.ok(found, name); return found;
    };
    const appSource = await assetText('js/app.js'), uiSource = await assetText('js/ui-manager.js');
    const upstreamApp = (await readFile(new URL('../../external/effetune/js/app.js', import.meta.url), 'utf8')).replaceAll('\r\n', '\n');
    assert.equal(method(appSource, 'setupEventListeners'), method(upstreamApp, 'setupEventListeners'));
    vm.runInNewContext(`this.App = class { ${method(appSource, 'setupEventListeners')} };
      this.UI = class { ${method(uiSource, 'isEffectPipelineHidden')} ${method(uiSource, 'updateEffectPipelineVisibility')} };`, context);
    const ui = Object.assign(new context.UI(), { audioManager: manager, isDoubleBlindActive: () => false,
      reportVisualizerFeedAllowed() {}, flushPipelineStateToLocalStorage() { flushed++; },
      t: key => key, setError(...args) { errors.push(args); } });
    window.uiManager = ui;
    const app = Object.assign(new context.App(), { audioManager: manager, uiManager: ui });
    app.setupEventListeners();
    ui.updateEffectPipelineVisibility();
    await manager.startPowerPolicyController();
    const settle = async () => {
      for (let i = 0; i < 3; i++) {
        await Promise.resolve();
        await policy.reconcilePromise;
        await policy.gestureResumePromise;
        await policy.queue;
      }
    };
    const expectHealthy = () => {
      expectNoInput();
      assert.equal(policy.resourceHealth, 'healthy');
      assert.equal(policy.transitionError, null);
      const snapshot = policy.getSnapshot();
      assert.equal(snapshot.resourceHealth, 'healthy');
      assert.equal(snapshot.transitionError.code, null);
      assert.equal(snapshot.manualResumeRequired, false);
      assert.equal(policy.gestureResumePromise, null, 'ordinary interaction starts no recovery transaction');
      powerView.refreshActions();
      assert.equal(action.hidden, true, 'no Resume audio processing / microphone input item');
      assert.equal(captures, 0);
      assert.equal(acquisitions, 0, 'no input reacquisition transaction starts');
      assert.equal(boundaryCalls, 0, 'the defensive capture rejection is not part of normal startup');
      assert.deepEqual(errors, [], 'effects/visualizer UI reports no missing input');
    };
    const expectDraw = allowed => {
      assert.equal(policy.dspUiActivityAllowed, allowed);
      for (const history of draws) assert.equal(history.at(-1), allowed);
    };
    const { VisualizerSources } = await assetModule('js/visualizer/visualizer-sources.js');
    sources = new VisualizerSources(manager);
    assert.equal(sources.getStatus(), 'ready', 'native visualizer input does not depend on a browser microphone');
    await settle();
    expectHealthy();
    await run({ window, document, manager, policy, ui, action, fire, settle, expectHealthy, expectDraw, hostCalls,
      getFlushed: () => flushed });
  } finally {
    sources?.dispose();
    powerView?.dispose();
    if (manager) {
      clearInterval(manager.telemetryTimer);
      clearTimeout(manager.latencyServiceTimer);
      manager.powerPolicyController.dispose();
    }
    globalThis.window = previous.window;
    globalThis.document = previous.document;
    if (previous.navigator) Object.defineProperty(globalThis, 'navigator', previous.navigator);
    else delete globalThis.navigator;
  }
}

test('VST input is unconfigured and stays healthy through real startup, gestures and settings', async () => {
  for (const inputDeviceId of [undefined, 'default', 'migrated-microphone-id']) {
    await withNativeInputLifecycle({ hidden: false, inputDeviceId }, async h => {
      h.expectDraw(true);
      for (const [surface, type, event] of [[h.window, 'focus', {}], [h.window, 'pageshow', {}],
        [h.document, 'visibilitychange', {}], [h.document, 'pointerdown', { pointerType: 'mouse' }],
        [h.document, 'keydown', { key: 'A' }]]) {
        h.fire(surface, type, event);
        await h.settle();
        h.expectHealthy(); h.expectDraw(true);
      }
      await h.action.dispatch('click');
      await h.settle();
      h.expectHealthy(); // The hidden recovery action must remain a no-op, even if invoked.
      const previousDocument = globalThis.document;
      const configDocument = createFakeDocument();
      globalThis.document = configDocument;
      try {
        const { showConfigDialog } = await assetModule('js/electron/configIntegration.js');
        await showConfigDialog(true, {});
        const html = configDocument.body.children[0].innerHTML;
        assert.doesNotMatch(html, /resume-resource-failed|Resume audio processing|Resume microphone input|microphone access denied|missing (?:audio )?input/i);
        assert.equal(configDocument.getElementById('input-device-select'), null);
        await configDocument.getElementById('close-btn').dispatchEvent('click');
      } finally { globalThis.document = previousDocument; }
      h.expectHealthy();
    });
  }
});

test('hidden-at-construction VST restores draw permission with the real controller and no recovery error', async () => {
  await withNativeInputLifecycle({ hidden: true }, async h => {
    assert.equal(h.policy.pageHidden, true);
    h.expectDraw(false);
    h.document.hidden = false;
    h.fire(h.document, 'visibilitychange');
    await h.settle();
    assert.equal(h.policy.pageHidden, false);
    h.expectHealthy(); h.expectDraw(true);
    for (const [surface, type, event] of [[h.window, 'pageshow', {}], [h.window, 'focus', {}],
      [h.document, 'pointerdown', { pointerType: 'mouse' }], [h.document, 'keydown', { key: 'A' }]]) {
      h.fire(surface, type, event);
      await h.settle();
      h.expectHealthy(); h.expectDraw(true);
    }
    h.document.body.classList.add('view-visualizer');
    h.ui.updateEffectPipelineVisibility();
    await h.settle();
    h.expectHealthy(); h.expectDraw(false);
    h.document.body.classList.remove('view-visualizer');
    h.ui.updateEffectPipelineVisibility();
    await h.settle();
    h.expectHealthy(); h.expectDraw(true);
    h.document.hidden = true;
    h.fire(h.document, 'visibilitychange');
    await h.settle();
    h.expectHealthy(); h.expectDraw(false);
    h.document.hidden = false;
    h.fire(h.window, 'pageshow');
    await h.settle();
    h.expectHealthy(); h.expectDraw(true);
    h.policy.setDspUiSuppressed('mini-player', true); h.expectDraw(false);
    h.policy.setDspUiSuppressed('mini-player', false); h.expectDraw(true);
    assert.ok(h.getFlushed() > 0);
  });
});

test('legacy SFZ Note Player references instantiate the current instrument under its stable type', async () => {
  const { PluginManager } = await assetModule('js/plugin-manager.js');
  const { getSerializablePluginStateShort } = await assetModule('js/utils/serialization-utils.js');
  const manager = new PluginManager();
  const { pluginDefinitions } = manager.parsePluginsDefinition(await assetText('plugins/plugins.txt'));
  const canonicalName = 'SoundFont Note Player';
  const type = pluginDefinitions.get(canonicalName)?.className;
  assert.equal(type, 'SFZNotePlayerPlugin');
  assert.equal(pluginDefinitions.has('SFZ Note Player'), false);
  manager.pluginClasses[canonicalName] = class SFZNotePlayerPlugin {
    name = canonicalName;
    enabled = true;
    getParameters() { return { type: this.constructor.name, enabled: this.enabled }; }
  };
  for (const reference of ['SFZ Note Player', type, canonicalName]) {
    assert.equal(manager.isPluginAvailable(reference), true);
    const plugin = manager.createPlugin(reference, { audioHostActive: false });
    assert.equal(plugin.constructor.name, type);
    assert.equal(getSerializablePluginStateShort(plugin).nm, canonicalName);
  }
  assert.equal(manager.isPluginAvailable('SFZ'), false);
});

for (const format of ['short', 'long']) {
  for (const reference of ['SFZ Note Player', 'SFZNotePlayerPlugin']) {
    test(`${format} state restores ${reference} with the current heading, saved name and help link`, async () => {
      const { PluginManager } = await assetModule('js/plugin-manager.js');
      const { PipelineItemBuilder } = await assetModule('js/ui/pipeline/pipeline-item-builder.js');
      const { applySerializedState, getSerializablePluginStateShort: short, getSerializablePluginStateLong: long } =
        await assetModule('js/utils/serialization-utils.js');
      const manager = new PluginManager();
      const { categories } = manager.parsePluginsDefinition(await assetText('plugins/plugins.txt'));
      manager.effectCategories = categories;
      const canonicalName = 'SoundFont Note Player';
      // Only parameter storage is a double; creation, restoration, serialization,
      // the category definitions and the help button are the generated modules.
      manager.pluginClasses[canonicalName] = class SFZNotePlayerPlugin {
        name = canonicalName; enabled = true; parameters = { pl: 32 };
        setEnabled(value) { this.enabled = value; }
        setParameters(values) { Object.assign(this.parameters, values); }
        getParameters() { return { ...this.parameters, type: this.constructor.name, enabled: this.enabled }; }
        getSerializableParameters() { return this.getParameters(); }
      };
      const saved = format === 'short'
        ? { nm: reference, en: false, pl: 16, ib: 1, ob: 2, ch: 'Left', _uiCollapsed: true }
        : { name: reference, enabled: false, parameters: { pl: 16, _uiCollapsed: true },
          inputBus: 1, outputBus: 2, channel: 'Left' };
      const original = structuredClone(saved);
      const plugin = manager.createPlugin(reference, { audioHostActive: false });
      applySerializedState(plugin, saved);
      assert.equal(plugin.name, canonicalName);
      assert.equal(plugin.constructor.name, 'SFZNotePlayerPlugin', 'DSP type remains stable');
      assert.deepEqual(saved, original, 'restore does not mutate its input');
      for (const snapshot of [short(plugin), long(plugin)]) {
        assert.equal(snapshot.nm ?? snapshot.name, canonicalName);
        assert.equal(snapshot.en ?? snapshot.enabled, false);
        assert.equal((snapshot.parameters ?? snapshot).pl, 16, 'Max Voices is retained');
        assert.equal((snapshot.parameters ?? snapshot)._uiCollapsed, true);
        const reloaded = manager.createPlugin(canonicalName, { audioHostActive: false });
        applySerializedState(reloaded, snapshot);
        assert.equal(reloaded.name, canonicalName);
      }
      assert.equal(plugin.inputBus, 1);
      assert.equal(plugin.outputBus, 2);
      assert.equal(plugin.channel, 'L');
      assert.equal(Object.entries(categories).find(([, { plugins }]) => plugins.includes(plugin.name))?.[0], 'Others');
      const previous = { window: globalThis.window, document: globalThis.document };
      const opened = [];
      globalThis.window = { open: (...args) => opened.push(args) };
      globalThis.document = createFakeDocument();
      try {
        const button = PipelineItemBuilder.prototype.createHelpButton.call({ pluginManager: manager,
          pipelineCore: { handlePluginSelection() {} } }, plugin);
        button.onclick({});
        assert.deepEqual(opened, [['/plugins/others#soundfont-note-player', '_blank']]);
      } finally {
        globalThis.window = previous.window;
        globalThis.document = previous.document;
      }
    });
  }

  test(`${format} state preserves Section, ordinary effects and other display names`, async () => {
    const { applySerializedState, getSerializablePluginStateShort: short, getSerializablePluginStateLong: long } =
      await assetModule('js/utils/serialization-utils.js');
    for (const name of ['Section', 'Volume', 'My effect name', 'SoundFont Note Player', 'SoundFont Player', 'SFZ']) {
      const plugin = { name: 'Initial name', parameters: {},
        setParameters(values) { Object.assign(this.parameters, values); },
        getSerializableParameters() { return this.parameters; } };
      applySerializedState(plugin, format === 'short' ? { nm: name, cm: 'My section' }
        : { name, parameters: { cm: 'My section' } });
      assert.equal(plugin.name, name);
      assert.equal(short(plugin).nm, name);
      assert.equal(long(plugin).name, name);
      assert.equal(plugin.parameters.cm, 'My section');
    }
  });
}

test('startup canonicalizes both pipelines but only publishes names when native rebuilding is required', async () => {
  const method = (await assetText('js/app.js')).match(/    async initializeAndBuildPipeline\(\) \{[\s\S]*?\n    \}/)?.[0];
  assert.ok(method);
  const { PluginManager } = await assetModule('js/plugin-manager.js');
  const { applySerializedState } = await assetModule('js/utils/serialization-utils.js');
  await withNativeInputLifecycle({ hidden: false }, async ({ window, manager, hostCalls }) => {
    for (const preserveNative of [true, false]) {
      manager.pipelineA = [];
      manager.pipelineB = null;
      manager.preserveReadyNativePipelineDuringStartup = preserveNative;
      const pluginManager = new PluginManager();
      pluginManager.nextPluginId = 42;
      pluginManager.pluginClasses['SoundFont Note Player'] = class SFZNotePlayerPlugin {
        name = 'SoundFont Note Player'; enabled = true; pl = 32;
        setEnabled(value) { this.enabled = value; }
        setParameters(params) { this.pl = params.pl; }
        getParameters() { return { type: this.constructor.name, enabled: this.enabled, pl: this.pl }; }
        updateParameters() {
          return manager.commitPowerTopologyMutation({ type: 'updatePlugin', plugin: {
            id: this.id, type: this.constructor.name, enabled: this.enabled, parameters: this.getParameters()
          } });
        }
      };
      const saved = { pipelineA: [{ name: 'SFZ Note Player', enabled: true, parameters: { pl: 16 } }],
        pipelineB: [{ name: 'SFZNotePlayerPlugin', enabled: true, parameters: { pl: 16 } }], currentPipeline: 'B' };
      const App = vm.runInNewContext(`(class { ${method} })`, {
        window, console, applySerializedState,
        consumeTransientPipelineRestoreRequest: () => false,
        getCachedStartupConfig: () => ({}),
        isSuccessfulAudioGraphBuild: result => typeof result !== 'string' || result.length === 0
      });
      window.ORIGINAL_PIPELINE_STATE_LOADED = true;
      const app = Object.assign(new App(), { startupConfig: {}, pluginManager, audioManager: manager,
        async loadPipelineState() { return saved; }, async restoreDoubleBlindTestFromUrl() {},
        uiManager: { expandedPlugins: new Set(), parsePipelineState: () => null,
          updatePipelineUI() {}, updateURL() {}, updatePipelineToggleButton() {} } });
      window.app = app;
      hostCalls.length = 0;
      assert.equal(await app.initializeAndBuildPipeline(), true);
      manager.nativePort.flushPluginUpdates();
      for (const pipeline of [manager.pipelineA, manager.pipelineB]) {
        assert.equal(pipeline[0].name, 'SoundFont Note Player');
        assert.equal(pipeline[0].pl, 16);
      }
      const updates = hostCalls.filter(call => ['pipeline/rebuild', 'pipeline/updatePlugin'].includes(call.type));
      if (preserveNative) {
        assert.deepEqual(updates, [], 'a ready native pipeline is preserved; startup sends no corrected name');
      } else {
        assert.ok(updates.length > 0);
        for (const call of updates) {
          assert.equal(call.type, 'pipeline/rebuild');
          assert.equal(call.payload.pipeline, 'B');
          assert.equal(call.payload.plugins[0].name, 'SoundFont Note Player');
        }
      }
    }
  });
});

test('Add and search omit SoundFont Player while saved samplers and SoundFont Note Player remain available', async () => {
  const { PluginListManager } = await assetModule('js/ui/plugin-list-manager.js');
  const { SearchManager } = await assetModule('js/ui/plugin-list/search-manager.js');
  const { PluginManager } = await assetModule('js/plugin-manager.js');
  class ListElement extends Element {
    constructor(tag) { super(tag); this.style = {}; }
    get childNodes() { return this.children; }
    querySelectorAll(selector) {
      return flatten(this).slice(1).filter(node => selector.startsWith('.')
        ? node.classList.contains(selector.slice(1)) : selector.startsWith('#')
          ? node.id === selector.slice(1) : node.tagName === selector.toUpperCase());
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  }
  const previous = { window: globalThis.window, document: globalThis.document };
  try {
    globalThis.window = {};
    globalThis.document = {
      createElement: tag => new ListElement(tag),
      createTextNode: text => Object.assign(new ListElement('text'), { textContent: text })
    };
    const manager = new PluginManager();
    const { pluginDefinitions } = manager.parsePluginsDefinition(await assetText('plugins/plugins.txt'));
    for (const name of ['SoundFont Player', 'SoundFont Note Player', 'Distortion Correction']) assert.ok(pluginDefinitions.has(name));
    let samplerConstructions = 0, distortionConstructions = 0;
    manager.pluginClasses = {
      'SoundFont Player': class SoundFontPlayerPlugin {
        name = 'SoundFont Player'; enabled = true;
        constructor() { samplerConstructions++; }
        getParameters() { return { type: this.constructor.name, sf: 'a'.repeat(24) }; }
      },
      'Distortion Correction': class SpeakerDistortionCorrectionPlugin {
        name = 'Distortion Correction'; enabled = true;
        constructor() { distortionConstructions++; }
        getParameters() { return { type: this.constructor.name, ms: 'saved-measurement' }; }
      },
      'SoundFont Note Player': class SFZNotePlayerPlugin {
        name = 'SoundFont Note Player'; cleanup() {}
      }
    };
    manager.effectCategories = { Others: { description: '', plugins: ['SoundFont Player', 'SoundFont Note Player'] } };
    const pluginList = new ListElement('div');
    const view = { pluginManager: manager, pluginList,
      collapseManager: { collapsedCategories: {} },
      createPluginItem(plugin) {
        const item = new ListElement('div'); item.className = 'plugin-item';
        item.appendChild(document.createTextNode(plugin.name)); return item;
      }
    };
    PluginListManager.prototype.initPluginList.call(view);
    assert.equal(samplerConstructions, 0, 'Add does not construct the MIDI-only sampler');
    assert.equal(distortionConstructions, 0, 'Add does not construct hidden Distortion Correction');
    assert.deepEqual(pluginList.querySelectorAll('.plugin-item').map(item => item.childNodes[0].textContent),
      ['SoundFont Note Player']);
    const search = { pluginList, pluginListManager: view };
    SearchManager.prototype.filterPlugins.call(search, 'SoundFont Player');
    assert.equal(pluginList.querySelector('#effectCount').textContent, '0 effects found');
    SearchManager.prototype.filterPlugins.call(search, 'SoundFont Note Player');
    assert.equal(pluginList.querySelector('#effectCount').textContent, '1 effects found');
    SearchManager.prototype.filterPlugins.call(search, 'Distortion Correction');
    assert.equal(pluginList.querySelector('#effectCount').textContent, '0 effects found');
    assert.equal(manager.isPluginAvailable('Distortion Correction'), true);
    assert.equal(manager.createPlugin('Distortion Correction', { audioHostActive: false }).getParameters().ms,
      'saved-measurement', 'saved Distortion Correction remains loadable');
    for (const name of ['Live Audio Send', 'Live Audio Receive']) {
      assert.equal(pluginDefinitions.has(name), false);
      assert.equal(manager.isPluginAvailable(name), false);
    }
    assert.equal(manager.isPluginAvailable('SoundFont Player'), true);
    const restored = manager.createPlugin('SoundFont Player', { audioHostActive: false });
    assert.equal(restored.constructor.name, 'SoundFontPlayerPlugin');
    assert.equal(restored.getParameters().sf, 'a'.repeat(24));
  } finally { Object.assign(globalThis, previous); }
});

async function spaceKeyFixture() {
  const app = await assetText('js/app.js');
  const match = app.match(/import \{ (install(?:VstSpaceKeyHandler|SpaceKeyGuard)) \} from '([^']+)'/);
  assert.ok(match, 'The application must install its Space key handler');
  const module = await import(new URL(match[2], pathToFileURL(path.join(assets, 'js/app.js'))));
  const listeners = [];
  const calls = [];
  const windowRef = {
    addEventListener(type, handler, capture = false) { listeners.push({ type, handler, capture }); },
    async vst_forwardHostSpace(down, shift) { calls.push({ down, shift }); return true; }
  };
  module[match[1]](windowRef);
  const dispatch = (type, options = {}, consume) => {
    const event = { type, key: ' ', target: { tagName: 'BODY' }, isTrusted: true,
      defaultPrevented: false, cancelBubble: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.cancelBubble = true; }, ...options };
    for (const listener of listeners.filter(value => value.type === type && value.capture)) {
      listener.handler(event);
    }
    consume?.(event);
    if (!event.cancelBubble) {
      for (const listener of listeners.filter(value => value.type === type && !value.capture)) {
        listener.handler(event);
      }
    }
    return event;
  };
  return { calls, dispatch };
}

test('unused Space reaches the host once per press while its page-scroll default stays cancelled', async () => {
  for (const target of [{ tagName: 'BODY' }, { tagName: 'DIV' }, { tagName: 'INPUT', type: 'range' }]) {
    const { calls, dispatch } = await spaceKeyFixture();
    assert.equal(dispatch('keydown', { target }).defaultPrevented, true);
    assert.equal(dispatch('keydown', { target, repeat: true }).defaultPrevented, true);
    dispatch('keyup', { target });
    assert.deepEqual(calls, [{ down: true, shift: false }, { down: false, shift: false }]);
    dispatch('keydown', { target });
    dispatch('keyup', { target });
    assert.equal(calls.length, 4, 'a second press can stop playback again');
  }
});

test('Space remains available to text entry, focused controls and application handlers', async () => {
  const { calls, dispatch } = await spaceKeyFixture();
  for (const target of [
    { tagName: 'INPUT', type: 'text' }, { tagName: 'INPUT', type: 'checkbox' },
    { tagName: 'INPUT', type: 'radio' }, { tagName: 'TEXTAREA' }, { tagName: 'SELECT' },
    { tagName: 'BUTTON' }, { tagName: 'SUMMARY' }, { tagName: 'DIV', isContentEditable: true }
  ]) {
    assert.equal(dispatch('keydown', { target }).defaultPrevented, false);
    dispatch('keyup', { target });
  }
  dispatch('keydown', {}, event => event.preventDefault());
  dispatch('keyup');
  dispatch('keydown', {}, event => { event.preventDefault(); event.stopPropagation(); });
  dispatch('keyup');
  assert.deepEqual(calls, []);
});

test('the upstream Visualizer keeps Space for its hand tool without toggling host playback', async () => {
  const { VisualizerEditor } = await assetModule('js/visualizer/visualizer-editor.js');
  const { calls, dispatch } = await spaceKeyFixture();
  const stage = { tagName: 'DIV' };
  let handTool = false;
  const editor = { open: true, view: { stage }, setHandTool(value) { handTool = value; } };
  const event = dispatch('keydown', { target: stage }, value =>
    VisualizerEditor.prototype.onStageKeyDown.call(editor, value));
  assert.equal(handTool, true);
  assert.equal(event.defaultPrevented, true);
  dispatch('keyup', { target: stage });
  assert.deepEqual(calls, []);
});

test('Space forwarding preserves Shift, ignores composition and modified shortcuts, and balances focus changes', async () => {
  const { calls, dispatch } = await spaceKeyFixture();
  for (const options of [{ ctrlKey: true }, { altKey: true }, { metaKey: true },
    { isComposing: true }, { keyCode: 229 }, { key: 'Enter' }]) {
    assert.equal(dispatch('keydown', options).defaultPrevented, false);
    dispatch('keyup', options);
  }
  dispatch('keydown', { isTrusted: false });
  dispatch('keyup', { isTrusted: false });
  dispatch('keydown', { repeat: true });
  dispatch('keyup');
  assert.deepEqual(calls, []);
  assert.equal(dispatch('keydown', { key: 'Spacebar', shiftKey: true }).defaultPrevented, true);
  dispatch('keyup', { target: { tagName: 'INPUT', type: 'text' }, ctrlKey: true, shiftKey: true });
  assert.deepEqual(calls, [{ down: true, shift: true }, { down: false, shift: true }]);
  dispatch('keydown');
  dispatch('blur');
  dispatch('keyup');
  assert.deepEqual(calls.slice(2), [{ down: true, shift: false }, { down: false, shift: false }]);
});

test('shared history snapshots and restoration retain native logical plugin IDs', async () => {
  const { HistoryManager } = await assetModule('js/ui/pipeline/history-manager.js');
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  globalThis.window = {};
  globalThis.document = { querySelector: () => null };
  try {
    let synchronized = 0;
    const audioManager = {
      pipelineA: [{ id: 42, name: 'Gain', value: 2 }], pipelineB: [], currentPipeline: 'A', workletNode: {},
      dispatchEvent() {}, setMasterBypass() {},
      getCurrentPipeline() { return this.currentPipeline === 'B' ? this.pipelineB : this.pipelineA; },
      synchronizeHistoryState() { synchronized++; }
    };
    const pluginManager = {
      nextPluginId: 1,
      createPlugin(name) {
        return { id: this.nextPluginId++, name, setEnabled(value) { this.enabled = value; },
          setParameters(parameters) { this.value = parameters.value; } };
      }
    };
    const history = new HistoryManager({ audioManager, pluginManager, expandedPlugins: new Set(), core: {
      getSerializablePluginState: plugin => ({ nm: plugin.name, en: true, value: plugin.value }),
      updatePipelineUI() {}, updateAllPluginDisplayState() {}
    } });
    const snapshot = history.createSnapshot();
    assert.equal(snapshot.pipelineA[0].id, 42);
    history.history = [snapshot];
    history.historyIndex = 0;
    assert.equal(history.matchesRecordedPluginState(audioManager.pipelineA[0]), true);
    history.loadStateFromHistory();
    assert.equal(audioManager.pipelineA[0].id, 42);
    assert.equal(audioManager.pipelineA[0].value, 2);
    assert.ok(pluginManager.nextPluginId > 42);
    assert.equal(synchronized, 1);
  } finally {
    globalThis.window = previousWindow;
    globalThis.document = previousDocument;
  }
});

test('default pipeline keeps Volume at unity and Level Meter, while saved gains remain intact', async () => {
  const source = await assetText('js/app.js');
  const method = source.match(/    async initializeAndBuildPipeline\(\) \{[\s\S]*?\n    \}/)?.[0];
  assert.ok(method);
  const { applySerializedState } = await assetModule('js/utils/serialization-utils.js');
  const volume = (gain, id = 7) => ({ id, name: 'Volume', enabled: false,
    parameters: { vl: gain }, inputBus: 0, outputBus: 1, channel: 'L' });
  const cases = [
    { saved: null, expectedA: ['Volume', 'Level Meter'], gains: [0], current: 'A', defaults: [0] },
    { saved: [], expectedA: ['Volume', 'Level Meter'], gains: [0], current: 'A', defaults: [0] },
    { saved: [volume(-6), { name: 'Level Meter', enabled: true, parameters: {} }],
      expectedA: ['Volume', 'Level Meter'], gains: [-6], current: 'A', defaults: [] },
    { saved: { pipelineA: [volume(-6)], pipelineB: [volume(-12, 9)], currentPipeline: 'B' },
      expectedA: ['Volume'], gains: [-6, -12], current: 'B', defaults: [] },
    { saved: { pipelineA: [], pipelineB: null, currentPipeline: 'A' },
      expectedA: [], gains: [], current: 'A', defaults: [] }
  ];
  for (const { saved, expectedA, gains, current, defaults } of cases) {
    const savedBefore = structuredClone(saved), defaultWrites = [], rebuilds = [];
    const window = { electronIntegration: { isElectron: true },
      electronAPI: { getCommandLinePresetFile: async () => null },
      ORIGINAL_PIPELINE_STATE_LOADED: saved !== null };
    const App = vm.runInNewContext(`(class { ${method} })`, {
      window, console, applySerializedState,
      consumeTransientPipelineRestoreRequest: () => false,
      getCachedStartupConfig: () => ({}),
      isSuccessfulAudioGraphBuild: result => typeof result !== 'string' || result.length === 0
    });
    const pluginManager = { nextPluginId: 1, createPlugin(name) {
      return { id: this.nextPluginId++, name, vl: 0, enabled: true,
        setVl(value) { defaultWrites.push(value); this.vl = value; },
        setEnabled(value) { this.enabled = value; },
        setParameters(params) { if (params.vl !== undefined) this.vl = params.vl; },
        updateParameters() {} };
    } };
    const audioManager = { setCurrentPipeline(value) { this.currentPipeline = value; },
      async rebuildPipeline(force) { rebuilds.push(force); return ''; } };
    const app = Object.assign(new App(), { startupConfig: {}, pluginManager, audioManager,
      async loadPipelineState() { return saved; }, async restoreDoubleBlindTestFromUrl() {},
      uiManager: { expandedPlugins: new Set(), parsePipelineState: () => null,
        updatePipelineUI() {}, updateURL() {}, updatePipelineToggleButton() {} } });
    assert.equal(await app.initializeAndBuildPipeline(), true);
    assert.deepEqual(Array.from(audioManager.pipelineA, p => p.name), expectedA);
    const volumes = [...audioManager.pipelineA, ...(audioManager.pipelineB || [])].filter(p => p.name === 'Volume');
    assert.deepEqual(volumes.map(p => p.vl), gains);
    assert.deepEqual(defaultWrites, defaults, 'default gain setter is used only when creating the default pipeline');
    assert.equal(audioManager.currentPipeline, current);
    assert.deepEqual(rebuilds, [true]);
    assert.deepEqual(saved, savedBefore, 'restoring a pipeline never rewrites the stored state');
    if (saved && volumes.length && defaults.length === 0) {
      assert.ok(volumes.every(p => p.enabled === false && p.inputBus === 0 && p.outputBus === 1 && p.channel === 'L'));
    }
  }
});

test('effect panel gestures save native state and retain lock/collapse across A/B copies and undo', async () => {
  const { PipelineItemBuilder } = await assetModule('js/ui/pipeline/pipeline-item-builder.js');
  const { PipelineSectionHandler } = await assetModule('js/ui/pipeline/pipeline-section-handler.js');
  const { HistoryManager } = await assetModule('js/ui/pipeline/history-manager.js');
  const { AudioManager } = await assetModule('js/audio-manager.js');
  const { getSerializablePluginStateShort } = await assetModule('js/utils/serialization-utils.js');
  const previous = { window: globalThis.window, document: globalThis.document };
  Object.assign(globalThis, { window: {}, document: { querySelector: () => null } });
  try {
    const pluginManager = { nextPluginId: 1, createPlugin(name) {
      return { id: this.nextPluginId++, name, enabled: true, value: 2,
        getParameters() { return { value: this.value }; },
        setEnabled(value) { this.enabled = value; },
        setParameters(parameters) { this.value = parameters.value; } };
    } };
    const published = [], restored = [];
    const audioManager = { pipelineA: [pluginManager.createPlugin('Gain')], pipelineB: [], currentPipeline: 'A', workletNode: {},
      getCurrentPipeline() { return this.currentPipeline === 'B' ? this.pipelineB : this.pipelineA; },
      dispatchEvent() {}, setMasterBypass() {}, _configureWasmAssetTargetResolver() {},
      persistPluginUIState() { published.push(this.getCurrentPipeline().map(getSerializablePluginStateShort)); },
      synchronizeHistoryState() { restored.push(this.getCurrentPipeline().map(getSerializablePluginStateShort)); }
    };
    const pipelineManager = { audioManager, pluginManager, expandedPlugins: new Set(), core: {
      getSerializablePluginState: getSerializablePluginStateShort,
      updatePipelineUI() {}, updateAllPluginDisplayState() {}, updateURL() {}
    } };
    audioManager.pipelineManager = pipelineManager;
    const history = pipelineManager.historyManager = new HistoryManager(pipelineManager);
    const builder = Object.create(PipelineItemBuilder.prototype);
    Object.assign(builder, { audioManager, pipelineCore: { ...pipelineManager.core, pipelineManager } });
    history.saveState();
    const plugin = audioManager.pipelineA[0];
    plugin._uiLocked = true;
    plugin._uiCollapsed = true;
    builder.saveUIState();
    assert.equal(published[0][0]._uiLocked, true);
    assert.equal(published[0][0]._uiCollapsed, true);
    audioManager.pipelineB = AudioManager.prototype._copyPipeline.call(audioManager, audioManager.pipelineA);
    assert.equal(audioManager.pipelineB[0]._uiLocked, true);
    assert.equal(audioManager.pipelineB[0]._uiCollapsed, true);
    history.undo();
    assert.equal(audioManager.pipelineA[0]._uiLocked, false);
    assert.equal(audioManager.pipelineA[0]._uiCollapsed, false);
    history.redo();
    assert.equal(audioManager.pipelineA[0]._uiLocked, true);
    assert.equal(audioManager.pipelineA[0]._uiCollapsed, true);
    assert.equal(restored.length, 2, 'undo and redo both publish through native history synchronization');
    const section = Object.assign(Object.create(PipelineSectionHandler.prototype), {
      audioManager, pipelineCore: { itemBuilder: builder },
      findSectionRange: () => ({ startIndex: 0, endIndex: audioManager.pipelineA.length }),
      updateAllTooltips() {}
    });
    audioManager.pipeline = audioManager.pipelineA;
    for (const expand of [false, true]) {
      section.expandCollapseSection(audioManager.pipeline[0], expand);
      assert.equal(audioManager.pipeline[0]._uiCollapsed, !expand);
      assert.equal(published.at(-1)[0]._uiCollapsed === true, !expand,
        'section menu expansion publishes the same native state as individual panels');
    }
    assert.equal(published.length, 3);
  } finally { Object.assign(globalThis, previous); }
});

test('bundled controller module graph exposes VST app choices and steps presets', async () => {
  const { MidiControllerManager } = await assetModule('js/midi/midi-controller-manager.js');
  assert.equal(MidiControllerManager.prototype.isSupported.call({ navigator: { requestMIDIAccess() {} } }), true);
  assert.equal(MidiControllerManager.prototype.isSupported.call({ navigator: {} }), false);
  const { APP_TARGETS, getAppTarget } = await assetModule('js/midi/app-targets.js');
  const { MidiMappingDialog } = await assetModule('js/midi/midi-mapping-dialog.js');
  const dialog = new MidiMappingDialog({ manager: {}, windowRef: {
    document: { createElement: tag => new Element(tag) }
  } });
  const select = new Element('select');
  const existing = { type: '_global', param: 'playPause', element: 0 };
  dialog.populateParameterSelect(select, '_global', existing);
  assert.deepEqual(select.children.map(option => option.value), ['masterBypass:0', 'abToggle:0', 'preset:0']);
  assert.equal(existing.param, 'playPause');
  assert.equal(getAppTarget(existing.param), APP_TARGETS.playPause);
  const loads = [];
  const presetManager = {
    currentPresetName: 'Alpha',
    async getLoadablePresets() { return { Beta: {}, Alpha: {} }; },
    async loadPreset(name) { loads.push(name); this.currentPresetName = name; }
  };
  APP_TARGETS.preset.run({ pipelineManager: { presetManager } }, 1);
  await until(() => loads.length === 1);
  assert.deepEqual(loads, ['Beta']);
});

test('bundled Visualizer module graph retains viewport menu clamping', async () => {
  await assetModule('js/visualizer/visualizer-editor.js');
  const { clampMenuToViewport } = await assetModule('js/ui/visualizer-shared.js');
  const previousWindow = globalThis.window;
  globalThis.window = { innerWidth: 640, innerHeight: 480 };
  try {
    const menu = { style: { left: '630px', top: '470px' },
      getBoundingClientRect: () => ({ width: 120, height: 90 }) };
    clampMenuToViewport(menu);
    assert.deepEqual(menu.style, { left: '516px', top: '386px' });
    menu.style = { left: '-20px', top: '-10px' };
    clampMenuToViewport(menu);
    assert.deepEqual(menu.style, { left: '4px', top: '4px' });
  } finally { globalThis.window = previousWindow; }
});

test('Visualizer add-item choices include host Lyrics and Counter and omit player controls while retaining saved types', async () => {
  const { VisualizerEditor } = await assetModule('js/visualizer/visualizer-editor.js');
  const { ITEM_TYPES, createDefaultLayout } = await assetModule('js/visualizer/visualizer-model.js');
  const previousDocument = globalThis.document;
  const reachedChoices = new Error('Reached add-item choices');
  let choices;
  globalThis.document = {
    createElement: () => ({
      children: [], classList: { add() {} },
      replaceChildren() { this.children = []; },
      appendChild(child) { this.children.push(child); return child; }
    })
  };
  try {
    const editor = {
      navigationContent: document.createElement('div'), root: document.createElement('div'),
      view: { layout: createDefaultLayout() }, t: key => key,
      group: () => document.createElement('div'), button() {},
      field(_parent, label, _kind, _value, _action, options) {
        if (label !== 'visualizer.item') return;
        choices = options.values.map(([type]) => type);
        throw reachedChoices;
      }
    };
    assert.throws(() => VisualizerEditor.prototype.render.call(editor), error => error === reachedChoices);
    assert.ok(ITEM_TYPES.includes('lyrics'), 'Lyrics remains a supported saved item type');
    assert.ok(ITEM_TYPES.includes('video'), 'Video remains a supported saved item type');
    assert.ok(ITEM_TYPES.includes('counter'));
    assert.ok(choices.includes('lyrics'));
    assert.ok(choices.includes('counter'));
    const excluded = ['video', 'playback-control', 'seek-bar', 'track-info'];
    for (const type of excluded) assert.ok(ITEM_TYPES.includes(type));
    assert.deepEqual(choices.toSorted(), ITEM_TYPES.filter(type => !excluded.includes(type)).toSorted());
  } finally { globalThis.document = previousDocument; }
});

test('bundled Visualizer presets put mIV Original first and retain the supported upstream order', async () => {
  const sourceDirectory = new URL('../../external/effetune/presets/visualizer/', import.meta.url);
  const { VisualizerPresetStore } = await assetModule('js/visualizer/visualizer-preset-store.js');
  const { ASPECT_FILES } = await assetModule('js/visualizer/visualizer-model.js');
  const store = new VisualizerPresetStore({ fetch: async url => ({
    ok: true, json: async () => JSON.parse(await readFile(url, 'utf8'))
  }) });
  const bundled = await store.loadSystemPresets();
  const mivOriginal = JSON.parse(await readFile(new URL(
    '../../ui-shim/presets/miv-original.json', import.meta.url), 'utf8'));
  const files = (await readdir(sourceDirectory)).filter(file => file.endsWith('.json')).sort();
  assert.deepEqual((await readdir(path.join(assets, 'presets/visualizer')))
    .filter(file => file.endsWith('.json')).sort(), files);
  for (const file of files) {
    const expected = JSON.parse(await readFile(new URL(file, sourceDirectory), 'utf8'));
    if (file === '16x9.json') assert.ok(expected['Counter Gallery'].items.some(item => item.type === 'counter'));
    if (expected['Lyric Stage']) {
      assert.ok(expected['Lyric Stage'].items.some(item => item.type === 'lyrics'));
      assert.ok(!expected['Lyric Stage'].items.some(item => item.type === 'counter'));
    }
    const actual = JSON.parse(await assetText(`presets/visualizer/${file}`));
    const aspect = Object.keys(ASPECT_FILES).find(aspect => ASPECT_FILES[aspect] === file);
    const withOriginal = { 'mIV Original': mivOriginal[aspect], ...expected };
    assert.deepEqual(Object.keys(actual), Object.keys(withOriginal));
    assert.deepEqual(actual, withOriginal, `${file} retains all supported upstream presets, including Lyric Stage`);
    assert.deepEqual(bundled[aspect], withOriginal);
  }
});

test('Visualizer initialization chooses mIV Original only without a saved current layout', async () => {
  const { VisualizerView } = await assetModule('js/visualizer/visualizer-view.js');
  const { normalizeLayout, layoutsEqual } = await assetModule('js/visualizer/visualizer-model.js');
  const systems = { '16:9': JSON.parse(await assetText('presets/visualizer/16x9.json')) };
  const savedLayout = normalizeLayout(systems['16:9']['Harmony Lab']);
  for (const saved of [null, savedLayout]) {
    let selected, history = 0;
    const view = {
      store: { loadCurrent: async () => saved, loadSystemPresets: async () => systems },
      replaceLayout(layout, persist) { selected = layout; assert.equal(persist, false); },
      recordHistory() { history++; },
      fail(error) { throw error; }
    };
    await VisualizerView.prototype.initialize.call(view);
    const expected = saved || systems['16:9']['mIV Original'];
    assert.deepEqual(selected, expected);
    assert.equal(layoutsEqual(selected, expected), true);
    assert.equal(history, 1);
    assert.equal(view.systems, saved ? undefined : systems);
  }
});

test('existing Lyrics layouts survive normalization, sharing and same-name user preset storage', async () => {
  const { normalizeLayout, snapshotLayout, encodeLayoutShare, decodeLayoutShare } =
    await assetModule('js/visualizer/visualizer-model.js');
  const { VisualizerPresetStore } = await assetModule('js/visualizer/visualizer-preset-store.js');
  const upstream = JSON.parse(await readFile(new URL(
    '../../external/effetune/presets/visualizer/16x9.json', import.meta.url), 'utf8'));
  const original = upstream['Lyric Stage'];
  const lyrics = original.items.filter(item => item.type === 'lyrics');
  assert.ok(lyrics.length > 0);
  const normalized = normalizeLayout(original);
  assert.deepEqual(normalized.items.filter(item => item.type === 'lyrics'), lyrics.map(item => ({
    ...item, params: { lyricsPart: '', lyricsVerse: '', ...item.params }
  })));
  const snapshot = snapshotLayout(original);
  assert.deepEqual(decodeLayoutShare(encodeLayoutShare(original)), snapshot);
  const saved = new Map();
  const store = new VisualizerPresetStore();
  store.request = async (_name, _mode, action) => action({
    put: (layout, name) => saved.set(name, structuredClone(layout)),
    get: name => saved.get(name)
  });
  await store.saveUserPreset('Lyric Stage', original);
  assert.deepEqual(await store.getUserPreset('Lyric Stage'), snapshot);
});

test('bundled Visualizer reads transient host metadata without an internal player', async () => {
  const { VisualizerView } = await assetModule('js/visualizer/visualizer-view.js');
  let metadata = null;
  const view = { uiManager: { audioManager: { getNowPlayingMetadata: () => metadata } } };
  assert.equal(VisualizerView.prototype.metadata.call(view), null);
  metadata = { title: '曲名 🎵', album: 'アルバム', artist: '演奏者',
    artwork: [{ src: 'data:image/png;base64,iVBORw0KGgo=' }] };
  assert.equal(VisualizerView.prototype.metadata.call(view), metadata);
  metadata = { title: '', album: 'Album only', artist: '', artwork: [] };
  assert.equal(VisualizerView.prototype.metadata.call(view), metadata, 'partial tags do not require a title');
  metadata = null;
  assert.equal(VisualizerView.prototype.metadata.call(view), null);
});

test('bundled Visualizer host lyrics keep upstream Offset and fade inputs', async () => {
  const { VisualizerView } = await assetModule('js/visualizer/visualizer-view.js');
  const { lyricsFrame, lyricsOpacity } = await assetModule('js/visualizer/visualizer-lyrics.js');
  const { parseLrc } = await assetModule('js/library/metadata/lyrics.js');
  let lyrics = { data: parseLrc('[00:01.00]One\n[00:02.00]Two'),
    time: 2.25, duration: 10, isStopped: false };
  const view = { uiManager: { audioManager: { getHostLyrics: () => lyrics } } };
  assert.equal(VisualizerView.prototype.lyrics.call(view), lyrics);
  const item = { params: { lyricsOffset: 0.5, lyricsView: 'list',
    lyricsMotion: 'step', lyricsStepDuration: 0, lyricsFadeIn: 5, lyricsFadeOut: 2 } };
  const input = VisualizerView.prototype.lyrics.call(view);
  assert.equal(lyricsFrame(item, input, false).current, 0, 'positive Offset delays the next lyric');
  assert.equal(lyricsOpacity(item, input, false), 0.45, 'fade uses the same audible position');
  lyrics.time = 9;
  assert.equal(lyricsOpacity(item, input, false), 0.5, 'duration controls the tail fade');
  lyrics = null;
  assert.equal(VisualizerView.prototype.lyrics.call(view), null);
});

test('host lyrics never offer seeking even when the renderer reports a timed lyric hit', async () => {
  const { VisualizerView } = await assetModule('js/visualizer/visualizer-view.js');
  const source = await assetText('js/visualizer/visualizer-view.js');
  const pointerBinding = source.match(/        this\.stage\.addEventListener\('pointermove', event => \{[\s\S]*?\n        \}\);/)?.[0];
  assert.ok(pointerBinding, 'the production stage pointer handler is present');
  const classes = new Set(['lyrics-seekable']);
  const listeners = new Map();
  let seeks = 0;
  const view = Object.assign(Object.create(VisualizerView.prototype), {
    hasLyrics: true, editor: { open: false }, layout: { items: [{ type: 'lyrics' }] },
    canvas: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }) },
    renderer: { lyricsSeekTime: () => 12.5, counterAt: () => null },
    stage: {
      addEventListener: (name, listener) => listeners.set(name, listener),
      classList: { toggle(name, enabled) { if (enabled) classes.add(name); else classes.delete(name); } }
    },
    showControls() {},
    uiManager: { t: key => key, audioPlayer: {
      stateManager: { getStateSnapshot: () => ({ seekBarEnabled: true }) },
      contextManager: { seek() { seeks++; } }
    } }
  });
  const event = { clientX: 50, clientY: 50, target: { closest: () => null } };
  assert.equal(view.renderer.lyricsSeekTime(view.layout, 0.5, 0.5), 12.5);
  assert.equal(view.lyricsSeekTime(event), null);
  vm.runInNewContext(`(function () { ${pointerBinding} }).call(view);`, { view });
  listeners.get('pointermove')(event);
  assert.equal(classes.has('lyrics-seekable'), false, 'hover removes the seek cursor affordance');
  view.seekToLyrics(event);
  assert.equal(seeks, 0, 'click cannot seek even if a player happens to be present');
});

test('Counter layouts use the shared host media clock and show zero without a position', async () => {
  const { VisualizerView } = await assetModule('js/visualizer/visualizer-view.js');
  const { normalizeLayout, snapshotLayout, encodeLayoutShare, decodeLayoutShare } =
    await assetModule('js/visualizer/visualizer-model.js');
  const original = JSON.parse(await readFile(new URL(
    '../../external/effetune/presets/visualizer/16x9.json', import.meta.url), 'utf8'))['Counter Gallery'];
  const layout = normalizeLayout(original);
  assert.ok(layout.items.some(item => item.type === 'counter'));
  assert.deepEqual(decodeLayoutShare(encodeLayoutShare(layout)), snapshotLayout(layout));
  let playback = null, reads = 0;
  const view = Object.assign(Object.create(VisualizerView.prototype), {
    layout, uiManager: { audioManager: {
      getHostTransport() { throw new Error('Counter must not read the host project position'); },
      getHostLyrics() { throw new Error('Counter must work without lyrics'); },
      getHostPlayback(now) { reads++; return playback && { ...playback, stamp: now / 1000 }; }
    } }
  });
  const ids = layout.items.filter(item => item.type === 'counter').map(item => item.id);
  for (const stamp of [0, 1000, 100000]) {
    const counters = view.counters(stamp);
    assert.deepEqual([...counters.keys()], ids);
    for (const value of counters.values()) assert.deepEqual(value, {
      time: 0, playing: false, speed: 1, source: null, stamp: stamp / 1000,
      trackIndex: 0, external: false
    });
  }
  for (const state of [
    { time: 35.5, playing: true, speed: 0.5, source: '9007199254740992' },
    { time: 35.5, playing: false, speed: 0.5, source: '9007199254740992' },
    { time: 8, playing: true, speed: 2, source: '9007199254740992' },
    { time: 0.25, playing: true, speed: 1, source: '9007199254740993' }
  ]) {
    playback = state;
    const before = reads;
    for (const value of view.counters(1234).values()) assert.deepEqual(value, {
      ...state, stamp: 1.234, trackIndex: 0, external: false
    });
    assert.equal(reads, before + 1, 'all Counter items share one clock read');
  }
  assert.equal(view.videoFrame(), null);
});

test('host Counter clicks cannot reset or seek the media position, including while unavailable', async () => {
  const { VisualizerView } = await assetModule('js/visualizer/visualizer-view.js');
  const source = await assetText('js/visualizer/visualizer-view.js');
  const clickBinding = source.match(/        this\.stage\.addEventListener\('click', event => \{ if \(!this\.activatePlaybackControl\(event\) && !this\.resetCounterAt\(event\)\) this\.seekToLyrics\(event\); \}\);/)?.[0];
  assert.ok(clickBinding);
  let playback = { time: 25, playing: true, speed: 1, source: '1', stamp: 0 }, click;
  const view = Object.assign(Object.create(VisualizerView.prototype), {
    layout: { items: [{ type: 'counter', id: 'counter' }] }, editor: { open: false },
    canvas: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }) },
    renderer: { counterAt: () => 'counter' },
    stage: { addEventListener(_name, handler) { click = handler; } },
    uiManager: { t: key => key, audioManager: { getHostPlayback: () => playback },
      audioPlayer: { contextManager: { seek() { assert.fail('Counter must not seek'); } } } }
  });
  vm.runInNewContext(`(function () { ${clickBinding} }).call(view);`, { view });
  const event = { clientX: 50, clientY: 50, target: { closest: () => null } };
  for (const available of [true, false]) {
    if (!available) playback = null;
    const before = view.counters(0);
    view.beginCounterPointer(event);
    assert.equal(view.counterAt(event), null);
    assert.equal(view.resetCounter('counter', 0), false);
    click(event);
    assert.deepEqual(view.counters(0), before);
    assert.equal(view.counterOrigins, undefined, 'no independent reset clock is created');
  }
});

test('excluded desktop entries leave ordinary A/B availability and imported player items intact', async () => {
  const { UIManager } = await assetModule('js/ui-manager.js');
  const html = await assetText('effetune.html');
  assert.ok(!html.includes('id="doubleBlindTestButton"'));
  assert.ok(!html.includes('id="browserButton"'));
  const manager = { audioManager: { pipelineA: [], pipelineB: [] },
    copyAToBButton: {}, copyBToAButton: {}, isDoubleBlindActive: () => false,
    refreshApplicationMenu() {} };
  UIManager.prototype.updatePipelineMenuState.call(manager);
  assert.equal(manager.copyAToBButton.disabled, false);
  assert.equal(manager.copyBToAButton.disabled, false);
  manager.audioManager.pipelineB = null;
  UIManager.prototype.updatePipelineMenuState.call(manager);
  assert.equal(manager.copyAToBButton.disabled, false);
  assert.equal(manager.copyBToAButton.disabled, true);
  assert.equal(await UIManager.prototype.showBrowserView.call(manager), false);
  const { createDefaultLayout, createItem, normalizeLayout, snapshotLayout, encodeLayoutShare, decodeLayoutShare } =
    await assetModule('js/visualizer/visualizer-model.js');
  const layout = createDefaultLayout();
  for (const type of ['video', 'playback-control', 'seek-bar', 'track-info']) {
    const item = createItem(type, `imported-${type}`);
    layout.items.push(item);
    assert.deepEqual(normalizeLayout(layout).items.find(candidate => candidate.id === item.id), item);
  }
  assert.deepEqual(decodeLayoutShare(encodeLayoutShare(layout)), snapshotLayout(layout));
});

test('categorized settings select supported UI panels and retain category selection', async () => {
  const source = await assetText('js/electron/configIntegration.js');
  const selectCategory = source.match(/  function selectCategory\(category\) \{[\s\S]*?\n  \}/)?.[0];
  assert.ok(selectCategory);
  const categories = ['general', 'startup', 'display', 'controllers'];
  assert.ok(source.includes(`const categories = ${JSON.stringify(categories).replaceAll('"', "'").replaceAll(',', ', ')};`));
  assert.ok(source.includes('id="config-panel-${category}" hidden>'));
  const unsupported = ['powerSaving', 'offlineOutput', 'network'];
  const nodes = Object.fromEntries([...categories, ...unsupported].flatMap(category => {
    const panel = new Element('div');
    panel.hidden = true;
    return [[`config-panel-${category}`, panel], [`config-category-${category}`, new Element('button')]];
  }));
  const context = { document: { getElementById: id => nodes[id] } };
  vm.runInNewContext(`const categories = ${JSON.stringify(categories)}; let selectedConfigCategory = 'general';
    ${selectCategory}
    this.select = selectCategory; this.selected = () => selectedConfigCategory;`, context);
  context.select('general');
  assert.equal(nodes['config-panel-general'].hidden, false);
  for (const category of ['startup', 'display']) {
    context.select(category);
    assert.equal(nodes[`config-panel-${category}`].hidden, false);
    assert.equal(nodes['config-panel-general'].hidden, true);
  }
  context.select('controllers');
  assert.equal(nodes['config-panel-general'].hidden, true);
  assert.equal(nodes['config-panel-controllers'].hidden, false);
  assert.equal(context.selected(), 'controllers');
  context.select(context.selected());
  assert.equal(nodes['config-panel-controllers'].hidden, false);
  for (const category of [...unsupported, 'startup', 'display']) assert.equal(nodes[`config-panel-${category}`].hidden, true);
});

test('automatic columns use available width while preserving the saved manual count', async () => {
  const { PipelineColumnManager } = await assetModule('js/ui/pipeline/pipeline-column-manager.js');
  const previous = Object.fromEntries(['window', 'document', 'localStorage', 'requestAnimationFrame']
    .map(key => [key, globalThis[key]]));
  const storage = new Map([['pipelineColumns', '3']]);
  const saved = [];
  let automaticColumns = 2;
  let rendered = 0;
  Object.assign(globalThis, {
    localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, String(value)) },
    window: { appConfig: { pipelineColumnMode: 'auto' }, uiManager: { layoutMode: { isMobile: false } },
      electronIntegration: { saveConfig: config => saved.push(config) } },
    document: { documentElement: { style: { setProperty() {} } }, getElementById: () => null },
    requestAnimationFrame: action => action()
  });
  try {
    const manager = new PipelineColumnManager({ audioManager: {}, pipelineList: null });
    manager.getAutomaticColumnCount = () => automaticColumns;
    manager.rebuildPipelineColumns = columns => { rendered = columns; };
    manager.updatePipelineColumns(manager.getCurrentColumns());
    assert.equal(rendered, 2);
    automaticColumns = 1;
    manager.adjustColumnsToWindow();
    assert.equal(rendered, 1);
    assert.equal(manager.getCurrentColumns(), 3);
    assert.equal(storage.get('pipelineColumns'), '3');
    assert.equal(saved.length, 0, 'responsive layout does not overwrite the manual preference');
    window.appConfig.pipelineColumnMode = 'manual';
    manager.updatePipelineColumns(manager.getCurrentColumns());
    assert.equal(rendered, 3);
    assert.deepEqual(saved, [{ columns: 3 }]);
  } finally { Object.assign(globalThis, previous); }
});

test('VST config loads supported startup views and normal PCM quality without losing preferences', async () => {
  for (const startupView of ['last', 'effects', 'visualizer', 'library', 'browser', undefined]) {
    const context = await bootstrap(async () => ({ ok: true,
      config: { startupView, theme: 'paper', spectrumOverlayQuality: 'hq', spectrumOverlayPeakHold: true, future: 42 } }));
    const { config } = await context.window.electronAPI.loadConfig();
    assert.equal(config.startupView, startupView, 'loading does not rewrite a saved preference');
    assert.equal(config.spectrumOverlayQuality, 'normal');
    assert.equal(config.spectrumOverlayPeakHold, true);
    assert.equal(config.theme, 'paper');
    assert.equal(config.future, 42);
  }
});

test('deferred VST startup opens MIDI controllers but ignores standalone audio device preferences', async () => {
  const source = await assetText('js/app.js');
  const deferredStartup = source.match(/    runDeferredStartupTasks\(\) \{[\s\S]*?\n    \}/)?.[0];
  assert.ok(deferredStartup);
  const window = { audioPreferences: { midiInputDeviceKey: 'input', midiOutputDeviceKey: 'output' } };
  const App = vm.runInNewContext(`(class { ${deferredStartup} })`, { window, isAndroidHost: () => false });
  const calls = [];
  const app = Object.assign(new App(), {
    startupConfig: { midiController: { mappings: [{}] } },
    async ensureMidiControllerManager() { calls.push('controller'); },
    async applyMidiInputPreference() { calls.push('input'); },
    async applyMidiOutputPreference() { calls.push('output'); }
  });
  app.runDeferredStartupTasks();
  assert.deepEqual(calls, ['controller']);
});

test('Visualizer startup preference opens once without changing host pipeline state', async () => {
  const source = await assetText('js/app.js');
  const methods = ['applyStartupViewPreference', 'openConfiguredStartupView'].map(name => {
    const match = source.match(new RegExp(`    (?:async )?${name}\\([^\\n]*\\) \\{[\\s\\S]*?\\n    \\}`));
    assert.ok(match);
    return match[0];
  });
  const diagnostics = [];
  const App = vm.runInNewContext(`(class { ${methods.join('\n')} })`, {
    console: { error: (...args) => diagnostics.push(args) }
  });
  for (const [startupView, lastStartupView, expectedView] of [
    ['effects', 'visualizer', 'effects'], ['visualizer', 'effects', 'visualizer'],
    ['library', 'visualizer', 'effects'], [undefined, 'visualizer', 'effects'],
    ['last', 'effects', 'effects'], ['last', 'visualizer', 'visualizer'],
    ['last', undefined, 'visualizer'], ['last', 'library', 'visualizer'],
    ['last', 'invalid', 'visualizer'], ['unknown', 'visualizer', 'effects']
  ]) {
    for (const visualizerStartupExpanded of [true, false, undefined]) {
      for (const showSucceeded of [true, false]) {
        const app = new App();
        let opened = 0;
        const expanded = [];
        app.startupConfig = { startupView, lastStartupView, visualizerStartupExpanded };
        app.uiManager = { async showVisualizerView() { opened++; return showSucceeded; },
          visualizerView: { setExpanded: value => expanded.push(value) } };
        await Promise.all([app.applyStartupViewPreference(), app.applyStartupViewPreference()]);
        assert.equal(opened, expectedView === 'visualizer' ? 1 : 0);
        assert.deepEqual(app.startupConfig, { startupView, lastStartupView, visualizerStartupExpanded });
        assert.equal(app.uiManager.startupViewReady, true);
        const shouldExpand = expectedView === 'visualizer' && visualizerStartupExpanded === true && showSucceeded;
        assert.deepEqual(expanded, shouldExpand ? [true] : []);
      }
    }
  }
  const app = new App();
  const errors = [];
  const failure = new Error('Test navigation failure');
  app.startupConfig = { startupView: 'visualizer' };
  app.uiManager = { async showVisualizerView() { throw failure; },
    setError: (...args) => errors.push(args) };
  await app.applyStartupViewPreference();
  assert.deepEqual(diagnostics, [['Error opening Visualizer startup view:', failure]]);
  assert.deepEqual(errors, [['Visualizer could not be opened. Please try the Visualizer button.', true]]);
});

test('failed Visualizer startup records Effects once and a later Visualizer action is saved', async () => {
  const { loadConfig, saveConfig, publishElectronConfigSnapshot } = await assetModule('js/electron/config-store.js');
  const appSource = await assetText('js/app.js'), uiSource = await assetText('js/ui-manager.js');
  const method = (source, name) => {
    const match = source.match(new RegExp(`    (?:async )?${name}\\([^\\n]*\\) \\{[\\s\\S]*?\\n    \\}`));
    assert.ok(match, name); return match[0];
  };
  const previous = { window: globalThis.window, document: globalThis.document };
  try {
    for (const startupView of ['visualizer', 'last']) {
      let stored = { startupView, lastStartupView: 'visualizer', future: 42 };
      const writes = [], pending = [], diagnostics = [], errors = [];
      const context = await bootstrap(async serialized => {
        const { type, payload } = JSON.parse(serialized);
        if (type === 'config/load') return { ok: true, config: { ...stored } };
        if (type === 'config/save') {
          stored = { ...payload.config };
          writes.push(stored);
        }
        return { ok: true, success: true };
      });
      Object.assign(globalThis, { window: context.window, document: context.document });
      const classes = vm.runInNewContext(`({ App: class {
        ${['applyStartupViewPreference', 'openConfiguredStartupView'].map(n => method(appSource, n)).join('\n')}
      }, UI: class {
        ${['rememberStartupView', 'updateViewSwitchButtons', 'showVisualizerView'].map(n => method(uiSource, n)).join('\n')}
      } })`, { window, document, console: { error: (...args) => diagnostics.push(args) }, saveConfig(...args) {
        const result = saveConfig(...args); pending.push(result); return result;
      } });
      const config = await loadConfig(true);
      publishElectronConfigSnapshot(config);
      const failedOpen = Promise.withResolvers(), failure = new Error('Test Visualizer initialization failure');
      let attempts = 0;
      const ui = Object.assign(new classes.UI(), {
        isDoubleBlindActive: () => false, hideLibraryView() {},
        ensureVisualizerView() { return ++attempts === 1 ? failedOpen.promise : Promise.resolve(); },
        visualizerView: { show() {}, updateVisibility() {} },
        setError: (...args) => errors.push(args)
      });
      const app = Object.assign(new classes.App(), { startupConfig: config, uiManager: ui });
      ui.updateViewSwitchButtons('effects');
      const startup = app.applyStartupViewPreference();
      assert.notEqual(ui.startupViewReady, true, 'tracking waits for startup navigation to settle');
      assert.equal(pending.length, 0, 'temporary Effects is not saved while Visualizer is opening');
      failedOpen.reject(failure);
      await startup;
      await Promise.all(pending);
      assert.equal(ui.startupViewReady, true, 'failed navigation still enables view tracking');
      assert.equal(document.body.classList.contains('view-visualizer'), false, 'Effects remains visible');
      assert.equal(ui.rememberedStartupView, 'effects');
      assert.deepEqual(writes.map(c => c.lastStartupView), ['effects'], 'remaining Effects is saved exactly once');
      assert.deepEqual(diagnostics, [['Error opening Visualizer startup view:', failure]]);
      assert.deepEqual(errors, [['Visualizer could not be opened. Please try the Visualizer button.', true]]);
      await app.applyStartupViewPreference();
      ui.updateViewSwitchButtons('effects');
      await Promise.all(pending);
      assert.equal(attempts, 1, 'startup preference is not retried automatically');
      assert.equal(pending.length, 1, 'same Effects view does not trigger another save');
      assert.equal(await ui.showVisualizerView(), true, 'a later user action can open Visualizer');
      await Promise.all(pending);
      assert.equal(document.body.classList.contains('view-visualizer'), true);
      assert.deepEqual(writes.map(c => c.lastStartupView), ['effects', 'visualizer']);
      assert.equal(pending.length, 2, 'successful retry saves Visualizer exactly once');
      assert.equal(stored.startupView, startupView, 'startup preference remains unchanged');
      assert.equal(stored.future, 42);
    }
  } finally { Object.assign(globalThis, previous); }
});

test('view transitions persist through the shared config queue and reopen after a restart', async () => {
  const { loadConfig, saveConfig, publishElectronConfigSnapshot } = await assetModule('js/electron/config-store.js');
  const uiSource = await assetText('js/ui-manager.js'), appSource = await assetText('js/app.js');
  const method = (source, name) => {
    const match = source.match(new RegExp(`    (?:async )?${name}\\([^\\n]*\\) \\{[\\s\\S]*?\\n    \\}`));
    assert.ok(match, name); return match[0];
  };
  const previous = { window: globalThis.window, document: globalThis.document };
  try {
    for (const startupView of ['last', 'effects', 'visualizer', 'library']) {
      let stored = { startupView, language: 'ja', future: 42 }, writes = [], reject = false, gate;
      const context = await bootstrap(async serialized => {
        const { type, payload } = JSON.parse(serialized);
        if (type === 'config/load') return { ok: true, config: { ...stored } };
        if (type !== 'config/save') return { ok: true };
        writes.push({ ...payload.config });
        if (gate) await gate.promise;
        if (reject) return { ok: false, error: 'Test storage failure' };
        stored = { ...payload.config };
        return { ok: true, success: true };
      });
      Object.assign(globalThis, { window: context.window, document: context.document });
      const pending = [];
      const classes = vm.runInNewContext(`({ App: class {
        ${['applyStartupViewPreference', 'openConfiguredStartupView'].map(n => method(appSource, n)).join('\n')}
      }, UI: class {
        ${['rememberStartupView', 'updateViewSwitchButtons', 'showEffectPipelineView', 'showVisualizerView']
          .map(n => method(uiSource, n)).join('\n')}
      } })`, { window, document, console, saveConfig(...args) {
        const result = saveConfig(...args); pending.push(result); return result;
      } });
      const reopen = async () => {
        const config = await loadConfig(true);
        publishElectronConfigSnapshot(config);
        document.body.classList.remove('view-visualizer');
        const ui = Object.assign(new classes.UI(), {
          isDoubleBlindActive: () => false, showTransientMessage() {}, hideLibraryView() {}, async ensureVisualizerView() {},
          visualizerView: { show() {}, hide() {}, updateVisibility() {} }
        });
        window.uiManager = ui;
        // Upstream initializes navigation before opening the configured view.
        const count = writes.length;
        ui.updateViewSwitchButtons('effects');
        assert.equal(writes.length, count, 'temporary startup Effects is never saved');
        const app = Object.assign(new classes.App(), { startupConfig: config, uiManager: ui });
        await app.applyStartupViewPreference();
        await Promise.all(pending);
        return ui;
      };
      let ui = await reopen();
      assert.equal(document.body.classList.contains('view-visualizer'), ['last', 'visualizer'].includes(startupView));
      assert.equal(stored.startupView, startupView);
      assert.equal(stored.lastStartupView, ['last', 'visualizer'].includes(startupView) ? 'visualizer' : 'effects');
      writes = [];
      ui.rememberStartupView();
      assert.equal(writes.length, 0, 'same view does not write');
      ui.isDoubleBlindActive = () => true;
      assert.equal(await ui.showVisualizerView(), false);
      await Promise.all(pending);
      assert.equal(writes.length, 0, 'rejected navigation never records a view');
      ui.isDoubleBlindActive = () => false;
      // Delay one native commit, return to the original view before it finishes,
      // and save another setting concurrently. Each transition must survive.
      gate = Promise.withResolvers();
      ui.showEffectPipelineView();
      await ui.showVisualizerView();
      ui.showEffectPipelineView();
      const settingsSaved = saveConfig(true, { theme: 'paper' });
      gate.resolve();
      await Promise.all([...pending, settingsSaved]);
      gate = null;
      const expectedTransitions = ['last', 'visualizer'].includes(startupView)
        ? ['effects', 'visualizer', 'effects'] : ['visualizer', 'effects'];
      assert.deepEqual(writes.slice(0, -1).map(c => c.lastStartupView), expectedTransitions);
      assert.equal(stored.lastStartupView, 'effects');
      assert.equal(stored.theme, 'paper');
      assert.equal(stored.future, 42);
      assert.equal(stored.language, 'ja');
      assert.equal(stored.startupView, startupView, 'view changes never rewrite the startup preference');
      writes = [];
      ui = await reopen();
      assert.equal(document.body.classList.contains('view-visualizer'), startupView === 'visualizer');
      assert.equal(writes.length, startupView === 'visualizer' ? 1 : 0, 'matching saved view needs no startup write');
      const errors = [], originalError = console.error;
      reject = true;
      try {
        console.error = (...args) => errors.push(args);
        const count = writes.length;
        if (startupView === 'visualizer') ui.showEffectPipelineView();
        else await ui.showVisualizerView();
        await Promise.all(pending);
        ui.rememberStartupView();
        await Promise.all(pending);
        assert.equal(writes.length, count + 1, 'failure causes no repeated writes');
        assert.equal(errors.length, 1, 'storage failure is logged');
      } finally { console.error = originalError; }
      reject = false;
      const savedView = stored.lastStartupView;
      await reopen();
      if (startupView === 'last') assert.equal(savedView, 'effects', 'failed change leaves the last durable view');
    }
  } finally { Object.assign(globalThis, previous); }
});

test('startup navigation waits for native readiness and settles before revealing the view', async () => {
  const appSource = await assetText('js/app.js');
  const uiSource = await assetText('js/ui-manager.js');
  const method = (source, name) => {
    const match = source.match(new RegExp(`    (?:async )?${name}\\([^\\n]*\\) \\{[\\s\\S]*?\\n    \\}`));
    assert.ok(match, `Missing ${name}`);
    return match[0];
  };
  const previous = { window: globalThis.window, document: globalThis.document };
  try {
    for (const [startupView, dspReady, disabled, initiallyReady = false, lastStartupView] of [
      ['visualizer', true, false], ['effects', true, false],
      ['visualizer', false, false], ['visualizer', true, true], ['visualizer', true, false, true],
      ['last', true, false], ['last', true, false, false, 'effects'],
      ['library', true, false], ['unknown', true, false]
    ]) {
      const opensVisualizer = startupView === 'visualizer' || (startupView === 'last' && lastStartupView !== 'effects');
      const document = Object.assign(new Element('document'), {
        documentElement: new Element('html'), body: new Element('body'), hidden: false
      });
      document.documentElement.classList.add('app-starting');
      const pluginsLoaded = Promise.withResolvers();
      const hostInfo = Promise.withResolvers();
      const rebuiltInfo = Promise.withResolvers();
      const viewReady = Promise.withResolvers();
      let hostRequested = false;
      let refreshRequested = false;
      let rebuilds = 0;
      let startupContentHandled = false;
      const openedStatuses = [];
      const window = { location: { search: '' }, audioPreferences: { useWasmDsp: !disabled },
        electronAPI: {}, addEventListener() {}, removeEventListener() {},
        __effetuneHostCall: async (type, payload) => {
          if (type === 'pipeline/rebuild') { rebuilds++; return { ok: true }; }
          if (type !== 'host/getInfo') return { ok: true };
          if (payload?.startup) { hostRequested = true; return hostInfo.promise; }
          refreshRequested = true;
          return rebuiltInfo.promise;
        } };
      Object.assign(globalThis, { window, document });
      const { AudioManager } = await assetModule('vst-audio-manager.js');
      const { VisualizerSources } = await assetModule('js/visualizer/visualizer-sources.js');
      const pipelineA = [{ id: 17 }], pipelineB = [{ id: 42, name: 'DC Offset', enabled: true,
        getParameters: () => ({ of: .25 }),
        getWorkletPluginData(parameters) { return { id: this.id, type: 'DCOffsetPlugin', enabled: true, parameters }; } }];
      const audioManager = new AudioManager();
      clearInterval(audioManager.telemetryTimer);
      Object.assign(audioManager, { pipelineA, pipelineB, currentPipeline: 'B',
        pipelineProcessor: { setPipeline() {}, setMasterBypass() {} },
        prefetchDspModule() { assert.fail('startup must not prefetch browser DSP'); },
        applyNativeBypass() {}, applyHostAutomationDeltas() {}
      });
      const sources = new VisualizerSources(audioManager);
      assert.equal(sources.getStatus(), disabled ? 'disabled' : 'unavailable');
      const context = { window, document, console, MIC_DENIED_PREFIX: 'Audio Error: Microphone',
        isAndroidHost: () => false,
        displayAppVersion: async () => {}, waitForStylesheets: async () => {},
        requestAnimationFrame: callback => queueMicrotask(callback) };
      vm.runInNewContext(`this.App = class { ${['initialize', 'applyStartupViewPreference',
        'openConfiguredStartupView'].map(name => method(appSource, name)).join('\n')} };
        this.Navigation = class { ${method(uiSource, 'showVisualizerView')} };`, context, {
        filename: path.join(assets, 'js/app.js'),
        importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER
      });
      const uiManager = Object.assign(new context.Navigation(), {
        updateLoadingProgress() {}, initPluginList() {}, initDragAndDrop() {}, initAudio() {},
        updatePipelineUI() {}, isDoubleBlindActive: () => false, hideLibraryView() {},
        showLibraryView() { assert.fail('VST startup must never open Library'); },
        deferLibraryStartupView() { assert.fail('VST startup must never defer Library'); },
        updateViewSwitchButtons() {}, setError: message => assert.fail(message),
        async ensureVisualizerView() {
          openedStatuses.push(sources.getStatus());
          await viewReady.promise;
        },
        visualizerView: { show() { document.body.classList.add('view-visualizer'); }, updateVisibility() {} }
      });
      const app = Object.assign(new context.App(), { startupConfig: { startupView, lastStartupView }, audioManager, uiManager,
        pluginManager: { loadPlugins: () => pluginsLoaded.promise },
        initializeAudioWorklet: async () => true,
        initializeAndBuildPipeline: async () => { assert.equal(await audioManager.rebuildPipeline(), ''); return true; },
        setupEventListeners() {}, handleErrors() {}, scheduleDeferredStartupTasks() {},
        hasSavedPipelineState: async () => true,
        maybeStartOnboardingTour: async () => {},
        processCommandLineArguments: async () => { startupContentHandled = true; } });
      window.app = app;
      const initialized = app.initialize();
      assert.deepEqual(openedStatuses, [], 'no navigation while plugin definitions load');
      pluginsLoaded.resolve();
      await until(() => hostRequested);
      assert.deepEqual(openedStatuses, [], 'no navigation before the native startup handshake');
      hostInfo.resolve({ dspReady: initiallyReady, contextGeneration: 7, engineSampleRate: 48000, channels: 2 });
      if (!initiallyReady) {
        await until(() => refreshRequested);
        assert.equal(rebuilds, 1);
        assert.deepEqual(openedStatuses, [], 'no navigation before post-rebuild readiness settles');
        assert.equal(document.documentElement.classList.contains('app-starting'), true);
      }
      rebuiltInfo.resolve({ dspReady, contextGeneration: 7 });
      if (opensVisualizer) {
        await until(() => openedStatuses.length === 1);
        assert.equal(startupContentHandled, true);
        assert.deepEqual(openedStatuses, [disabled ? 'disabled' : dspReady ? 'ready' : 'unavailable']);
        assert.equal(document.documentElement.classList.contains('app-starting'), true);
        assert.notEqual(app.initialized, true);
      }
      viewReady.resolve();
      await initialized;
      await app.applyStartupViewPreference();
      assert.equal(openedStatuses.length, opensVisualizer ? 1 : 0);
      assert.equal(document.body.classList.contains('view-visualizer'), opensVisualizer);
      assert.equal(document.body.classList.contains('view-library'), false);
      assert.equal(app.startupConfig.startupView, startupView, 'raw startup preference is preserved');
      assert.equal(document.documentElement.classList.contains('app-starting'), false);
      assert.equal(app.initialized, true);
      assert.equal(audioManager.pipelineA, pipelineA);
      assert.equal(audioManager.pipelineB, pipelineB);
      assert.equal(audioManager.currentPipeline, 'B');
      assert.equal(rebuilds, initiallyReady ? 0 : 1);
      sources.dispose();
      clearTimeout(audioManager.latencyServiceTimer);
      audioManager.nativePort.close();
    }
  } finally { Object.assign(globalThis, previous); }
});

test('a native Spectrum Tap build preserves HQ configuration and reveals the quality control', async () => {
  const context = await bootstrap(async serialized => JSON.parse(serialized).type === 'host/getInfo'
    ? { ok: true, nativeSpectrumTap: true }
    : { ok: true, config: { spectrumOverlayQuality: 'hq', spectrumOverlayPeakHold: true } });
  const { config } = await context.window.electronAPI.loadConfig();
  assert.equal(config.spectrumOverlayQuality, 'hq');
  assert.equal(config.spectrumOverlayPeakHold, true);
  assert.equal(context.window.__effetuneNativeSpectrum, true);
  assert.equal(context.document.documentElement.classList.contains('effetune-vst-native-spectrum'), true);
});

test('bundled settings persist supported choices and restore rejected edits', async () => {
  const bootstrapSource = await assetText('vst-bootstrap.js');
  for (const id of ['frequency-preview-sound', 'sfz-size-limit', 'pipeline-column-mode', 'visualizer-hdr']) {
    assert.ok(bootstrapSource.includes(`.config-dialog .device-section:has(#${id}),`),
      `${id} must be visible in VST settings`);
  }
  const { showConfigDialog } = await assetModule('js/electron/configIntegration.js');
  const previous = { window: globalThis.window, document: globalThis.document };
  try {
    for (const success of [true, false]) {
      let saved = { theme: 'midnight', startupView: 'effects', spectrumOverlayPeakHold: false,
        spectrumOverlayQuality: 'normal', frequencyPreviewSound: 'sine', sfzMaxSizeMiB: 256,
        pipelineColumnMode: 'auto', future: 42 };
      const calls = [];
      const applied = [];
      const hdrStorage = new Map();
      const hdrApplied = [];
      const context = await bootstrap(async serialized => {
        const call = JSON.parse(serialized);
        calls.push(call);
        if (call.type === 'config/load') return { ok: true, config: saved };
        if (call.type === 'host/getInfo') return { ok: true, nativeSpectrumTap: false };
        if (success) saved = call.payload.config;
        return { ok: true, success, error: success ? undefined : 'Test save rejection' };
      });
      globalThis.window = context.window;
      globalThis.document = createFakeDocument();
      window.localStorage = { getItem: key => hdrStorage.get(key), setItem: (key, value) => hdrStorage.set(key, value) };
      window.uiManager = { t: key => key, setThemePreference: theme => applied.push(['theme', theme]), setError() {},
        visualizerView: { setHdrEnabled: enabled => hdrApplied.push(enabled) } };
      window.SpectrumOverlay = { setSettings: settings => applied.push(['spectrum', settings]) };
      await showConfigDialog(true, {});
      assert.equal(document.getElementById('startup-view-browser'), null);
      const theme = document.getElementById('theme-select');
      assert.deepEqual(theme.children.map(option => option.value), ['graphite', 'paper', 'midnight', 'ember', 'mint']);
      const sound = document.getElementById('frequency-preview-sound');
      assert.deepEqual(sound.children.map(option => option.value), ['sine', 'bandpassNoise']);
      const sfzLimit = document.getElementById('sfz-size-limit');
      assert.deepEqual(sfzLimit.children.map(option => option.value), ['64', '128', '256', '512', '1024']);
      const columnMode = document.getElementById('pipeline-column-mode');
      assert.deepEqual(columnMode.children.map(option => option.value), ['manual', 'auto']);
      const originalError = console.error;
      try {
        if (!success) console.error = () => {};
        theme.value = 'paper';
        await theme.dispatchEvent('change');
        await document.getElementById('startup-view-last').dispatchEvent('change');
        assert.equal(saved.startupView, success ? 'last' : 'effects');
        assert.equal(document.getElementById('startup-view-last').checked, success);
        const expanded = document.getElementById('visualizer-startup-expanded');
        assert.equal(expanded.disabled, !success, 'Last view supports expanded Visualizer startup');
        expanded.checked = true;
        await expanded.dispatchEvent('change');
        assert.equal(saved.visualizerStartupExpanded, success ? true : undefined);
        await document.getElementById('startup-view-visualizer').dispatchEvent('change');
        assert.equal(expanded.disabled, !success);
        const display = document.getElementById('spectrum-overlay-display');
        display.value = 'peakHold';
        await display.dispatchEvent('change');
        assert.equal(display.value, success ? 'peakHold' : 'instant');
        sound.value = 'bandpassNoise';
        await sound.dispatchEvent('change');
        assert.equal(sound.value, success ? 'bandpassNoise' : 'sine');
        sfzLimit.value = '1024';
        await sfzLimit.dispatchEvent('change');
        assert.equal(sfzLimit.value, success ? '1024' : '256');
        columnMode.value = 'manual';
        await columnMode.dispatchEvent('change');
        assert.equal(columnMode.value, success ? 'manual' : 'auto');
        const hdr = document.getElementById('visualizer-hdr');
        hdr.checked = true;
        await hdr.dispatchEvent('change');
      } finally { console.error = originalError; }
      assert.equal(theme.value, success ? 'paper' : 'midnight');
      assert.equal(saved.startupView, success ? 'visualizer' : 'effects');
      assert.equal(saved.spectrumOverlayPeakHold, success);
      assert.equal(saved.frequencyPreviewSound, success ? 'bandpassNoise' : 'sine');
      assert.equal(saved.sfzMaxSizeMiB, success ? 1024 : 256);
      assert.equal(saved.pipelineColumnMode, success ? 'manual' : 'auto');
      assert.equal(hdrStorage.get('effetune_visualizer_hdr'), 'true');
      assert.deepEqual(hdrApplied, [true]);
      assert.equal(saved.future, 42);
      assert.equal(calls.filter(call => call.type === 'config/save').length, 8);
      assert.deepEqual(applied, success ? [['theme', 'paper'], ['spectrum', { quality: 'normal', peakHold: true }]] : []);
      await document.getElementById('close-btn').dispatchEvent('click');
      await showConfigDialog(true, {});
      assert.equal(document.getElementById('theme-select').value, saved.theme);
      assert.equal(document.getElementById('startup-view-visualizer').checked, success);
      assert.equal(document.getElementById('visualizer-startup-expanded').checked, success);
      assert.equal(document.getElementById('spectrum-overlay-display').value, success ? 'peakHold' : 'instant');
      assert.equal(document.getElementById('frequency-preview-sound').value, saved.frequencyPreviewSound);
      assert.equal(document.getElementById('sfz-size-limit').value, String(saved.sfzMaxSizeMiB));
      assert.equal(document.getElementById('pipeline-column-mode').value, saved.pipelineColumnMode);
      assert.equal(document.getElementById('visualizer-hdr').checked, true);
      await document.getElementById('close-btn').dispatchEvent('click');
    }
  } finally { Object.assign(globalThis, previous); }
});

test('UI asset generation rejects missing/duplicate CSP, moved fork anchors and changed Effects locale keys', async () => {
  const repository = fileURLToPath(new URL('../../', import.meta.url));
  const temporaryRoot = path.resolve(process.env.TMPDIR || tmpdir());
  const temporary = await mkdtemp(path.join(temporaryRoot, 'miv-ui-assets-contract-'));
  const source = path.join(temporary, 'source'), output = path.join(temporary, 'output');
  const generator = path.join(repository, 'tools', 'build-ui-assets.mjs');
  let generation = 0;
  const generate = async () => {
    const previousArguments = process.argv;
    process.argv = [process.execPath, generator, '--source', source, '--out', output];
    try { await import(`${pathToFileURL(generator).href}?localeContract=${temporary}-${++generation}`); }
    finally { process.argv = previousArguments; }
  };
  try {
    // Stage only the generator's inputs; leave the upstream submodule untouched.
    for (const entry of ['js', 'plugins', 'presets', 'images', 'css', 'features/measurement', 'dsp/CMakeLists.txt', 'effetune.html']) {
      const destination = path.join(source, entry);
      await mkdir(path.dirname(destination), { recursive: true });
      await cp(path.join(repository, 'external', 'effetune', entry), destination, { recursive: true });
    }
    await generate();
    assert.equal(await readFile(path.join(output, '.stamp'), 'utf8'), 'mIV Sound WebView assets\n');
    const htmlPath = path.join(source, 'effetune.html');
    const originalHtml = await readFile(htmlPath, 'utf8');
    const cspTags = [...originalHtml.matchAll(/<meta http-equiv="Content-Security-Policy"[^>]*>/g)];
    assert.equal(cspTags.length, 1, 'the pinned source has exactly one CSP meta');
    const csp = cspTags[0][0];
    for (const [replacement, expectedCount] of [['', 0], [csp + csp, 2]]) {
      await writeFile(htmlPath, originalHtml.replace(csp, replacement));
      await assert.rejects(generate(), error => {
        assert.match(error.message, /Expected exactly one upstream match/);
        assert.match(error.message, /Content-Security-Policy/);
        assert.match(error.message, new RegExp(`found ${expectedCount}`));
        return true;
      }, 'missing or duplicate CSP meta must stop generation');
      await assert.rejects(readFile(path.join(output, '.stamp')), { code: 'ENOENT' });
    }
    await writeFile(htmlPath, originalHtml);
    const presetFile = path.join(source, 'presets', 'utils', 'bgm.effetune_preset');
    const originalPreset = await readFile(presetFile, 'utf8');
    for (const plugin of [{ name: 'SoundFont Player', parameters: {} },
      { name: 'Sampler', parameters: { type: 'SoundFontPlayerPlugin' } },
      { name: 'Distortion Correction', parameters: {} },
      { name: 'Saved speaker', parameters: { type: 'SpeakerDistortionCorrectionPlugin' } }]) {
      const preset = JSON.parse(originalPreset);
      preset.pipeline.push(plugin);
      await writeFile(presetFile, JSON.stringify(preset));
      await generate();
      assert.doesNotMatch(await readFile(path.join(output, 'presets', 'presets.txt'), 'utf8'), /^utils\/bgm\s*:/m);
      await assert.rejects(readFile(path.join(output, 'presets', 'utils', 'bgm.effetune_preset')), { code: 'ENOENT' });
      assert.equal(await readFile(path.join(output, 'presets', 'others', 'karaoke.effetune_preset'), 'utf8'),
        await readFile(path.join(source, 'presets', 'others', 'karaoke.effetune_preset'), 'utf8'));
    }
    await writeFile(presetFile, originalPreset);
    const serializationFile = path.join(source, 'js', 'utils', 'serialization-utils.js');
    const originalSerialization = await readFile(serializationFile, 'utf8');
    for (const anchor of ['/**\n * Apply serialized state to a plugin',
      '            plugin.name = state.nm;', '            plugin.name = state.name;']) {
      const normalized = originalSerialization.replaceAll('\r\n', '\n');
      assert.equal(normalized.split(anchor).length, 2);
      for (const [replacement, expectedCount] of [['changed upstream anchor', 0], [anchor + anchor, 2]]) {
        await writeFile(serializationFile, normalized.replace(anchor, replacement));
        await assert.rejects(generate(), error => {
          assert.match(error.message, /Expected exactly one upstream match/);
          assert.match(error.message, new RegExp(`found ${expectedCount}`));
          return true;
        }, 'missing or duplicate restoration anchors must stop generation');
        await assert.rejects(readFile(path.join(output, '.stamp')), { code: 'ENOENT' });
      }
    }
    await writeFile(serializationFile, originalSerialization);
    // Exercise both a locale with additions and one using English fallbacks.
    for (const locale of ['en', 'fr']) {
      const localePath = path.join(source, 'js', 'locales', `${locale}.json5`);
      const original = await readFile(localePath, 'utf8');
      const field = original.match(/^  "dialog\.config\.startupView\.effects":.*\r?\n/m)?.[0];
      assert.ok(field, locale);
      for (const [mutation, expectedCount] of [
        [original.replace(field, ''), 0],
        [original.replace('"dialog.config.startupView.effects":', '"dialog.config.startupView.pipeline":'), 0],
        [original.replace(field, field + field), 2]
      ]) {
        await writeFile(localePath, mutation);
        await assert.rejects(generate(), error => {
          assert.match(error.message, /Expected exactly one upstream match/);
          assert.match(error.message, /startupView/);
          assert.match(error.message, new RegExp(`found ${expectedCount}`));
          return true;
        }, `${locale}: changed Effects key must stop generation`);
        await assert.rejects(readFile(path.join(output, '.stamp')), { code: 'ENOENT' },
          'failed generation must not publish the completion stamp');
      }
      await writeFile(localePath, original);
    }
    for (const [relative, anchor] of [
      ['js/update-notification.js', 'EffeTune will restart when the update is complete.'],
      ['js/ui/pipeline/wasm-execution-notice.js', 'reset audio or reload EffeTune.'],
      ['js/electron/configIntegration.js', "${config.startupView === 'visualizer' ? '' : 'disabled'}"],
      ['js/electron/configIntegration.js', "visualizerStartupExpanded.disabled = startupView !== 'visualizer';"],
      ['js/visualizer/visualizer-view.js', '    lyrics() {'],
      ['js/visualizer/visualizer-editor.js', 'byLabel(ITEM_TYPES.map(type =>'],
      ['js/ui/plugin-list-manager.js', '        for (const [category, {description, plugins}] of Object.entries(this.pluginManager.effectCategories)) {']
    ]) {
      const file = path.join(source, relative);
      const original = await readFile(file, 'utf8');
      assert.equal(original.split(anchor).length, 2, relative);
      await writeFile(file, original.replace(anchor, 'changed upstream anchor'));
      await assert.rejects(generate(), /Expected exactly one upstream match|Unable to locate/,
        `${relative}: a moved fork anchor must stop generation`);
      await assert.rejects(readFile(path.join(output, '.stamp')), { code: 'ENOENT' });
      await writeFile(file, original);
    }
  } finally {
    assert.equal(path.dirname(temporary), temporaryRoot);
    await rm(temporary, { recursive: true, force: true });
  }
});

test('Last view is translated and its saved radio choice reopens without rewriting config', async () => {
  const { UIManager } = await assetModule('js/ui-manager.js');
  const englishTranslations = vm.runInNewContext(`(${await assetText('js/locales/en.json5')})`);
  const localeFiles = (await readdir(path.join(assets, 'js/locales'))).filter(file => file.endsWith('.json5'));
  for (const file of localeFiles) {
    const text = await assetText(`js/locales/${file}`);
    const translations = vm.runInNewContext(`(${text})`);
    const t = key => UIManager.prototype.t.call({ translations, englishTranslations }, key);
    assert.equal(t('dialog.config.startupView.effects'), 'Effect Pipeline', `${file}: Effects is not the default`);
    assert.equal(text.split('"dialog.config.startupView.effects":').length - 1, 1, 'locale key is replaced without duplicates');
    assert.equal(t('dialog.config.startupView.last'),
      file === 'ja.json5' ? '前回の表示 (デフォルト)' : 'Last view (Default)', `${file}: Last view is the default`);
  }
  const { showConfigDialog } = await assetModule('js/electron/configIntegration.js');
  const previous = { window: globalThis.window, document: globalThis.document };
  try {
    for (const startupView of ['last', 'effects', 'visualizer', 'library']) {
      const saved = { startupView, lastStartupView: 'effects', visualizerStartupExpanded: true, future: 42 };
      const writes = [];
      const context = await bootstrap(async serialized => {
        const { type, payload } = JSON.parse(serialized);
        if (type === 'config/load') return { ok: true, config: saved };
        if (type === 'config/save') writes.push(payload.config);
        return { ok: true, success: true };
      });
      Object.assign(globalThis, { window: context.window, document: createFakeDocument() });
      window.localStorage = { getItem() {}, setItem() {} };
      window.uiManager = { t: key => key };
      await showConfigDialog(true, {});
      assert.equal(document.getElementById(`startup-view-${startupView}`).checked, true);
      assert.equal(document.getElementById('visualizer-startup-expanded').checked, true);
      assert.equal(document.getElementById('visualizer-startup-expanded').disabled,
        !['last', 'visualizer'].includes(startupView));
      assert.equal(writes.length, 0, 'opening settings alone never writes');
      const theme = document.getElementById('theme-select');
      theme.value = 'paper';
      await theme.dispatchEvent('change');
      assert.equal(writes[0].startupView, startupView, 'unrelated settings preserve the startup preference');
      assert.equal(writes[0].lastStartupView, 'effects');
      assert.equal(writes[0].visualizerStartupExpanded, true);
      assert.equal(writes[0].future, 42);
      await document.getElementById('close-btn').dispatchEvent('click');
    }
  } finally { Object.assign(globalThis, previous); }
});

test('SFZ browser imports files or folders, preserves cancellation and loads a selected instrument', async () => {
  const { NativeSfzLibraryService } = await assetModule('js/sfz/native-service.js');
  const { openSfzLibraryBrowser } = await assetModule('js/sfz/browser.js');
  for (const mode of ['files', 'folder']) for (const cancelled of [true, false]) {
    const banks = ['a', 'b'].map((letter, index) => ({ id: letter.repeat(24), name: `Instrument ${index}`,
      selectedPath: `instrument-${index}.sfz`, importedAt: `2026-10-${14 + index}T00:00:00Z` }));
    const calls = [];
    let registered = [];
    const context = await bootstrap(async serialized => {
      const call = JSON.parse(serialized);
      calls.push(call);
      if (call.type === 'sfz/list') return { ok: true, data: registered };
      assert.equal(call.type, 'sfz/select');
      if (!cancelled) registered = banks;
      return { ok: true, data: cancelled ? null : { banks } };
    });
    const service = new NativeSfzLibraryService(context.window.electronAPI.sfzLibraryV1);
    service.readMetadata = null;
    const loaded = [];
    const previous = { document: globalThis.document, window: globalThis.window };
    Object.assign(globalThis, { document: context.document, window: context.window });
    try {
      const browser = openSfzLibraryBrowser({ service, onLoad: entry => loaded.push(entry.id) });
      await browser.render();
      const button = flatten(browser.element).find(node => node.tagName === 'BUTTON' &&
        node.textContent === (mode === 'files' ? 'Import files…' : 'Import folder…'));
      await button.click();
      const selection = calls.filter(call => call.type === 'sfz/select');
      assert.equal(selection.length, 1);
      assert.deepEqual(selection[0].payload, { mode });
      const rows = flatten(browser.element).filter(node => node.classList.contains('ir-library-entry'));
      assert.equal(rows.length, cancelled ? 0 : 2);
      if (!cancelled) {
        assert.deepEqual((await service.list()).map(entry => entry.importedAt), banks.map(bank => bank.importedAt));
        const sort = flatten(browser.element).find(node => node.tagName === 'SELECT');
        sort.value = 'recent';
        await sort.dispatch('change');
        const recent = byClass(browser.element, 'ir-library-entry');
        assert.equal(flatten(recent).find(node => node.tagName === 'STRONG').textContent, banks[1].name);
        await flatten(recent).find(node => node.tagName === 'BUTTON' && node.textContent === 'Load').click();
        assert.deepEqual(loaded, [banks[1].id]);
      } else assert.deepEqual(loaded, []);
      browser.dispose();
    } finally {
      if (previous.document === undefined) delete globalThis.document; else globalThis.document = previous.document;
      if (previous.window === undefined) delete globalThis.window; else globalThis.window = previous.window;
    }
  }
});

const sfzReadId = 'd'.repeat(24);
const sfzRequest = { id: 'a'.repeat(24), relativePath: 'sample.wav', maxBytes: 1024 * 1024 };
function sfzFileHost(bytes, calls, override = () => undefined) {
  return async serialized => {
    const call = JSON.parse(serialized);
    calls.push(call);
    const custom = override(call);
    if (custom !== undefined) return custom;
    if (call.type === 'sfz/openRead') return { ok: true, data: { readId: sfzReadId, size: bytes.length } };
    if (call.type === 'sfz/readChunk') {
      const { offset, length } = call.payload;
      return { ok: true, data: { base64: Buffer.from(bytes.subarray(offset, offset + length)).toString('base64') } };
    }
    return { ok: true, data: true };
  };
}

test('SFZ reads return exact Uint8Array data across bounded native chunks and close the handle', async () => {
  const bytes = Uint8Array.from({ length: 400000 }, (_, index) => index % 256);
  const calls = [];
  const context = await bootstrap(sfzFileHost(bytes, calls));
  const result = await context.window.electronAPI.sfzLibraryV1.readRelative(sfzRequest);
  assert.equal(result.ok, true);
  assert.ok(result.data instanceof Uint8Array);
  assert.deepEqual(result.data, bytes);
  assert.deepEqual(calls.filter(call => call.type === 'sfz/readChunk').map(call => call.payload), [
    { readId: sfzReadId, offset: 0, length: 196608 },
    { readId: sfzReadId, offset: 196608, length: 196608 },
    { readId: sfzReadId, offset: 393216, length: 6784 }
  ]);
  assert.equal(calls.at(-1).type, 'sfz/closeRead');
});

test('SoundFont metadata skips audio probing and range reads stay tied to the opened source revision', async () => {
  const revision = 'c'.repeat(64);
  const bytes = Uint8Array.from({ length: 400000 }, (_, index) => index % 256);
  const request = { id: sfzRequest.id, relativePath: 'bank.sf2' };
  const calls = [];
  const context = await bootstrap(sfzFileHost(bytes, calls, ({ type, payload }) => {
    if (type !== 'sfz/openRead') return undefined;
    if (payload.revision && payload.revision !== revision) return { ok: false, code: 'source-changed' };
    return { ok: true, data: { readId: sfzReadId, size: bytes.length, revision } };
  }));
  const bridge = context.window.electronAPI.sfzLibraryV1;
  const stat = await bridge.statRelative(request);
  assert.deepEqual({ ...stat.data }, { size: bytes.length, revision });
  assert.deepEqual(calls.map(call => call.type), ['sfz/openRead', 'sfz/closeRead']);
  calls.length = 0;
  const range = await bridge.readRelativeRange({ ...request, offset: 3, length: bytes.length - 3, revision });
  assert.equal(range.data.revision, revision);
  assert.deepEqual(range.data.bytes, bytes.subarray(3));
  assert.equal(calls[0].payload.revision, revision);
  assert.deepEqual(calls.filter(call => call.type === 'sfz/readChunk').map(call => call.payload.offset), [3, 196611, 393219]);
  assert.equal(calls.at(-1).type, 'sfz/closeRead');
  calls.length = 0;
  const stale = await bridge.readRelativeRange({ ...request, offset: 0, length: 4, revision: 'f'.repeat(64) });
  assert.equal(stale.code, 'source-changed');
  assert.deepEqual(calls.map(call => call.type), ['sfz/openRead']);
});

test('the generated SFZ bank reserves full pages for uneven PCM16 and floating-point samples', async () => {
  const { parseSfz } = await assetModule('js/sfz/parser.js');
  const { prepareStreamedSfzBank } = await assetModule('js/sfz/streamed-bank.js');
  const { attachSfzSampleStreamWorker } = await assetModule('js/sfz/sample-stream-worker.js');
  const { SFZ_SAMPLE_PAGE_FRAMES } = await assetModule('js/sfz/sample-stream.js');
  const makeWaveReader = (name, frames) => {
    const bytes = new Uint8Array(44 + frames * 2);
    const view = new DataView(bytes.buffer);
    const ascii = (offset, text) => bytes.set(new TextEncoder().encode(text), offset);
    ascii(0, 'RIFF'); view.setUint32(4, bytes.length - 8, true); ascii(8, 'WAVE');
    ascii(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
    view.setUint16(22, 1, true); view.setUint32(24, 48000, true); view.setUint32(28, 96000, true);
    view.setUint16(32, 2, true); view.setUint16(34, 16, true); ascii(36, 'data');
    view.setUint32(40, frames * 2, true);
    return { size: bytes.length, revision: name, async readRange(offset, length) { return bytes.slice(offset, offset + length); } };
  };
  const readers = new Map([['long.wav', makeWaveReader('long', 17 * SFZ_SAMPLE_PAGE_FRAMES)],
    ['short.wav', makeWaveReader('short', 1)]]);
  const parsed = await parseSfz({ selectedPath: 'mixed.sfz', hasSample: name => readers.has(name),
    readText: async () => '<region> sample=long.wav load_mode=1 key=60 <region> sample=short.wav load_mode=0 key=61' });
  const workerFactory = () => {
    const worker = { postMessage: data => queueMicrotask(() => endpoint.onmessage({ data })), terminate() {} };
    const endpoint = { postMessage: data => queueMicrotask(() => worker.onmessage({ data })) };
    attachSfzSampleStreamWorker(endpoint);
    return worker;
  };
  const { descriptor } = await prepareStreamedSfzBank({ id: 'a'.repeat(24), parsed, maxBytes: 32 * 1024 * 1024,
    createSampleReader: name => readers.get(name) }, { workerFactory, persistentCache: null });
  const header = new Uint32Array(descriptor.payload, 32);
  assert.equal(header[1], 10, 'both storage formats use the native mixed-layout bank');
  assert.ok(header[16] >= 17, 'the packed cache admits the complete long sample');
  assert.ok(header[14] - header[16] >= 1, 'the floating cache admits the complete short sample');
});

test('SFZ reads preserve missing and size-limit results and bound malformed/native failures', async () => {
  for (const scenario of ['missing', 'too-large', 'failure', 'malformed', 'thrown', 'invalid-size']) {
    const calls = [];
    const context = await bootstrap(sfzFileHost(new Uint8Array(12), calls, call => {
      if (call.type === 'sfz/openRead') {
        if (scenario === 'missing') return { ok: true, data: null };
        if (scenario === 'too-large') return { ok: false, code: 'too-large', error: 'Private path' };
        if (scenario === 'invalid-size') return { ok: true, data: { readId: sfzReadId, size: -1 } };
      }
      if (call.type === 'sfz/readChunk') {
        if (scenario === 'failure') return { ok: false, code: 'storage-failed', error: 'Private path' };
        if (scenario === 'malformed') return { ok: true, data: { base64: 'AQ==' } };
        if (scenario === 'thrown') throw new Error('Private transport error');
      }
    }));
    const result = await context.window.electronAPI.sfzLibraryV1.readRelative(sfzRequest);
    assert.deepEqual(JSON.parse(JSON.stringify(result)), scenario === 'missing' ? { ok: true, data: null } :
      { ok: false, code: scenario === 'too-large' ? 'too-large' : 'storage-failed' });
    assert.equal(calls.filter(call => call.type === 'sfz/closeRead').length,
      ['missing', 'too-large'].includes(scenario) ? 0 : 1);
  }
});

test('SFZ concurrent reads and probes close each job before opening another and recover after failure', async () => {
  const bytes = Uint8Array.from({ length: 400000 }, (_, index) => index % 256);
  const calls = [];
  let active = 0;
  let maximumActive = 0;
  let opened = 0;
  const context = await bootstrap(sfzFileHost(bytes, calls, call => {
    if (call.type === 'sfz/openRead') {
      active++;
      maximumActive = Math.max(maximumActive, active);
      opened++;
      assert.ok(active <= 16, 'native read-session capacity exceeded');
    }
    if (call.type === 'sfz/readChunk' && opened === 9) {
      return { ok: false, code: 'storage-failed' };
    }
    if (call.type === 'sfz/closeRead') active--;
  }));
  const bridge = context.window.electronAPI.sfzLibraryV1;
  const results = await Promise.all(Array.from({ length: 40 }, (_, index) =>
    index % 2 ? bridge.statRelative(sfzRequest) : bridge.readRelative(sfzRequest)));
  assert.equal(results.filter(result => result.ok).length, 39);
  assert.deepEqual(JSON.parse(JSON.stringify(results[8])), { ok: false, code: 'storage-failed' });
  assert.equal(maximumActive, 1);
  assert.equal(active, 0);
  assert.equal(calls.filter(call => call.type === 'sfz/closeRead').length, 40);
  assert.deepEqual(results.at(-2).data, bytes, 'a failed job must not poison subsequent reads');
});

test('more than sixteen concurrent native SFZ bank preparations share bounded read sessions', async () => {
  const { NativeSfzLibraryService } = await assetModule('js/sfz/native-service.js');
  const banks = Array.from({ length: 20 }, (_, index) => ({
    id: index.toString(16).padStart(24, '0'), name: `Instrument ${index}`, selectedPath: `instrument-${index}.sfz`
  }));
  const definition = new TextEncoder().encode('<region> sample=tone.wav key=60');
  const wav = Buffer.alloc(44 + 16);
  wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(48000, 24); wav.writeUInt32LE(96000, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(16, 40);
  let admitted = null;
  let maximumActive = 0;
  let opened = 0;
  let closed = 0;
  const context = await bootstrap(async serialized => {
    const { type, payload } = JSON.parse(serialized);
    if (type === 'sfz/list') return { ok: true, data: banks };
    if (type === 'sfz/openRead') {
      maximumActive = Math.max(maximumActive, admitted ? 2 : 1);
      assert.equal(admitted, null, 'another bank preparation still owns a read session');
      admitted = payload.relativePath === 'tone.wav' ? wav : definition;
      opened++;
      return { ok: true, data: { readId: sfzReadId, size: admitted.length } };
    }
    if (type === 'sfz/readChunk') {
      const { offset, length } = payload;
      return { ok: true, data: { base64: Buffer.from(admitted.subarray(offset, offset + length)).toString('base64') } };
    }
    if (type === 'sfz/closeRead') {
      admitted = null;
      closed++;
      return { ok: true, data: true };
    }
    throw new Error(`Unexpected fixture operation: ${type}`);
  });
  const service = new NativeSfzLibraryService(context.window.electronAPI.sfzLibraryV1);
  const prepared = await Promise.all(banks.map(bank => service.prepare(bank.id, {
    decode: async (_bytes, sampleRate) => ({ sampleRate, channels: [new Float32Array(8)] })
  })));
  assert.ok(prepared.every(bank => bank.regionCount === 1 && bank.descriptor.payload instanceof ArrayBuffer));
  assert.equal(opened, 60, 'each bank reads its definition, probes its sample, then reads the sample');
  assert.equal(closed, opened);
  assert.equal(maximumActive, 1);
  assert.equal(admitted, null);
});

test('SFZ stat probes upstream WAV headers past JUNK chunks without reading sample data', async () => {
  const bytes = new Uint8Array(300000);
  const view = new DataView(bytes.buffer);
  const ascii = (offset, value) => bytes.set(new TextEncoder().encode(value), offset);
  ascii(0, 'RIFF'); view.setUint32(4, bytes.length - 8, true); ascii(8, 'WAVE');
  ascii(12, 'JUNK'); view.setUint32(16, 200000, true);
  const fmt = 200020;
  ascii(fmt, 'fmt '); view.setUint32(fmt + 4, 16, true); view.setUint16(fmt + 8, 1, true);
  view.setUint16(fmt + 10, 2, true); view.setUint32(fmt + 12, 48000, true);
  view.setUint16(fmt + 20, 4, true); view.setUint16(fmt + 22, 16, true);
  ascii(fmt + 24, 'data'); view.setUint32(fmt + 28, 256 * 4, true);
  const calls = [];
  const context = await bootstrap(sfzFileHost(bytes, calls));
  const result = await context.window.electronAPI.sfzLibraryV1.statRelative(sfzRequest);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), {
    ok: true, data: { size: bytes.length, channels: 2, sampleRate: 48000, frames: 256 }
  });
  assert.equal(calls[0].payload.maxBytes, 1024 * 1024 * 1024);
  assert.ok(calls.filter(call => call.type === 'sfz/readChunk').every(call => call.payload.length <= 16));
  assert.equal(calls.at(-1).type, 'sfz/closeRead');
});

test('native SFZ preparation resolves ARIA bank definitions passed through the bridge', async () => {
  const { NativeSfzLibraryService } = await assetModule('js/sfz/native-service.js');
  const entry = { id: 'e'.repeat(24), name: 'ARIA tone', selectedPath: 'program.sfz',
    bankPaths: ['instrument.bank.xml'], importedAt: '2026-10-15T00:00:00Z' };
  const files = new Map([
    ['program.sfz', new TextEncoder().encode('<region> sample=$tone key=60')],
    ['instrument.bank.xml', new TextEncoder().encode(
      '<AriaBank><AriaElement path="program.sfz"/><Define name="$tone" value="*sine"/></AriaBank>')]
  ]);
  const reads = [];
  let current;
  const context = await bootstrap(async serialized => {
    const { type, payload } = JSON.parse(serialized);
    if (type === 'sfz/list') return { ok: true, data: [entry] };
    if (type === 'sfz/openRead') {
      reads.push(payload.relativePath);
      current = files.get(payload.relativePath);
      return { ok: true, data: current ? { readId: sfzReadId, size: current.length } : null };
    }
    if (type === 'sfz/readChunk') return { ok: true, data: {
      base64: Buffer.from(current.subarray(payload.offset, payload.offset + payload.length)).toString('base64') } };
    if (type === 'sfz/closeRead') return { ok: true };
    throw new Error(`Unexpected ARIA operation ${type}`);
  });
  const service = new NativeSfzLibraryService(context.window.electronAPI.sfzLibraryV1);
  assert.equal((await service.list())[0].importedAt, entry.importedAt);
  const prepared = await service.prepare(entry.id);
  assert.equal(prepared.regionCount, 1);
  assert.ok(prepared.descriptor.payload instanceof ArrayBuffer);
  assert.deepEqual(reads, ['program.sfz', 'instrument.bank.xml']);
});

test('bundled tour teaches mImageViewer playback, persists first run and supports manual reopening', async () => {
  const { OnboardingTour, TOUR_STEPS, shouldAutoStart } = await assetModule('js/ui/onboarding-tour.js');
  const context = await bootstrap(async () => ({ ok: true }));
  const previous = { document: globalThis.document, window: globalThis.window };
  Object.assign(globalThis, { document: context.document, window: context.window });
  Object.assign(context.window, { innerWidth: 1000, innerHeight: 800 });
  context.document.createElement = tag => Object.assign(new Element(tag), {
    style: {}, getBoundingClientRect: () => ({ width: 300, height: 200 })
  });
  const targetRect = { left: 24, top: 48, bottom: 80, width: 100, height: 32 };
  const targets = new Map(TOUR_STEPS.filter(step => step.target).map(step => [step.target,
    Object.assign(new Element('button'), { scrollIntoView() {},
      getClientRects: () => [targetRect], getBoundingClientRect: () => targetRect })]));
  context.document.querySelector = selector => targets.get(selector);
  const locale = vm.runInNewContext(`(${await assetText('js/locales/en.json5')})`);
  const saved = [];
  const manager = { layoutMode: { isMobile: false, onChange() {} },
    pluginListManager: { collapseManager: { isCollapsed: false } },
    t: key => locale[key] || key };
  const tour = new OnboardingTour(manager, { saveConfig: async (_electron, config) => saved.push(config) });
  try {
    assert.equal(shouldAutoStart({ initialized: true }), true);
    assert.equal(shouldAutoStart({ initialized: true, hasSavedPipelineState: true }), false);
    tour.start();
    await Promise.resolve();
    assert.equal(saved[0].onboardingTourShown, true);
    assert.equal(shouldAutoStart({ initialized: true, config: saved[0] }), false);
    for (const [index, step] of TOUR_STEPS.entries()) {
      tour.showStep(index);
      assert.equal(tour.root.attributes.get('data-step'), step.id);
      assert.ok(!/Open music|Music Library|Audio Configuration|What's this app/.test(tour.body.textContent));
      if (step.id === 'sound') {
        assert.equal(step.target, '#pipeline');
        assert.match(tour.body.textContent, /mImageViewer/);
        assert.doesNotMatch(tour.body.textContent, /DAW|Mixwright/);
      }
      if (step.id === 'views') assert.equal(step.target, '#visualizerButton');
      if (step.id === 'help') assert.match(tour.body.textContent, /Settings.*Help/);
    }
    tour.end(true);
    const source = await assetText('js/ui-manager.js');
    const manual = source.match(/    async startOnboardingTour\(\) \{[\s\S]*?\n    \}/)[0];
    const Navigation = vm.runInNewContext(`(class { ${manual} })`);
    const navigation = Object.assign(new Navigation(), { localizationReady: Promise.resolve(),
      showEffectPipelineView: async () => true, onboardingTour: tour });
    assert.equal(await navigation.startOnboardingTour(), true);
    assert.equal(tour.isActive, true);
    assert.equal(tour.stepIndex, 0);
  } finally {
    tour.end(true);
    if (previous.document === undefined) delete globalThis.document; else globalThis.document = previous.document;
    if (previous.window === undefined) delete globalThis.window; else globalThis.window = previous.window;
  }
});

test('SFZ stat uses upstream AIFF and FLAC metadata and handles short or missing files', async () => {
  // Match the compact header fixtures used by the upstream native SFZ tests.
  const flac = Buffer.alloc(42);
  flac.write('fLaC'); flac[4] = 0x80; flac[7] = 34;
  flac.writeBigUInt64BE((48000n << 44n) | (1n << 41n) | 96000n, 18);
  const aiff = Buffer.alloc(38);
  aiff.write('FORM'); aiff.write('AIFF', 8); aiff.write('COMM', 12);
  aiff.writeUInt32BE(18, 16); aiff.writeUInt16BE(1, 20); aiff.writeUInt32BE(128, 22);
  aiff.writeUInt16BE(16, 26); aiff.writeUInt16BE(16398, 28); aiff.writeUInt32BE(0xac440000, 30);
  for (const [bytes, metadata] of [
    [flac, { channels: 2, frames: 96000, sampleRate: 48000 }],
    [aiff, { channels: 1, frames: 128, sampleRate: 44100 }],
    [new Uint8Array(5), {}]
  ]) {
    const calls = [];
    const context = await bootstrap(sfzFileHost(bytes, calls));
    const result = await context.window.electronAPI.sfzLibraryV1.statRelative(sfzRequest);
    assert.deepEqual(JSON.parse(JSON.stringify(result)), { ok: true, data: { size: bytes.length, ...metadata } });
    assert.equal(calls.at(-1).type, 'sfz/closeRead');
  }
  const context = await bootstrap(async () => ({ ok: true, data: null }));
  assert.deepEqual(JSON.parse(JSON.stringify(await context.window.electronAPI.sfzLibraryV1.statRelative(sfzRequest))),
    { ok: true, data: null });
});

async function bundledZip() {
  const module = { exports: {} };
  const run = vm.runInThisContext(`(function(module,exports,require){${await assetText('js/vendor/jszip-3.10.2.min.js')}\n})`);
  run(module, module.exports, createRequire(import.meta.url));
  assert.equal(module.exports.version, '3.10.2');
  return module.exports;
}

class Element {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.listeners = new Map();
    this.dataset = {};
    this.attributes = new Map();
    this.value = '';
    this._classes = new Set();
    this.classList = {
      add: (...names) => names.forEach(name => this._classes.add(name)),
      remove: (...names) => names.forEach(name => this._classes.delete(name)),
      contains: name => this._classes.has(name),
      toggle: (name, on = !this._classes.has(name)) => {
        if (on) this._classes.add(name); else this._classes.delete(name);
      }
    };
  }
  set className(value) { this._classes = new Set(value.split(/\s+/)); }
  get className() { return [...this._classes].join(' '); }
  set textContent(value) {
    this._text = value;
    if (value === '') this.children = [];
  }
  get textContent() { return this._text || ''; }
  appendChild(node) { node.parentNode = this; this.children.push(node); return node; }
  append(...nodes) { nodes.forEach(node => this.appendChild(node)); }
  replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
  remove() {
    if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(node => node !== this);
  }
  contains(node) { return this === node || this.children.some(child => child.contains(node)); }
  addEventListener(type, callback) {
    this.listeners.set(type, [...(this.listeners.get(type) || []), callback]);
  }
  removeEventListener() {}
  async dispatch(type) {
    for (const callback of this.listeners.get(type) || []) {
      await callback({ target: this, currentTarget: this, preventDefault() {} });
    }
  }
  click() { return this.dispatch('click'); }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  removeAttribute(name) { this.attributes.delete(name); }
  querySelectorAll() { return []; }
  focus() { globalThis.document.activeElement = this; }
}

const flatten = node => [node, ...node.children.flatMap(flatten)];
const byClass = (node, name) => flatten(node).find(item => item.classList.contains(name));

test('effect counts follow the current language when listing, searching, and clearing search', async () => {
  const { PluginListManager } = await assetModule('js/ui/plugin-list-manager.js');
  const { SearchManager } = await assetModule('js/ui/plugin-list/search-manager.js');
  class PluginListElement extends Element {
    style = {};
    dataset = {};
    get childNodes() { return this.children; }
    querySelectorAll(selector) {
      return this.children.flatMap(flatten).filter(item => selector.startsWith('.')
        ? item.classList.contains(selector.slice(1))
        : selector.startsWith('#') ? item.id === selector.slice(1) : item.tagName === selector.toUpperCase());
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0]; }
  }
  const makeElement = tag => new PluginListElement(tag);
  const document = { createElement: makeElement,
    createTextNode: text => Object.assign(makeElement('text'), { textContent: text }) };
  const pluginList = makeElement('div');
  const list = Object.assign(Object.create(PluginListManager.prototype), {
    pluginManager: {
      effectCategories: { Test: { plugins: ['Gain', 'Delay'] } },
      pluginClasses: Object.fromEntries(['Gain', 'Delay'].map(name => [name,
        class { name = name; cleanup() {} }]))
    },
    pluginList,
    collapseManager: { collapsedCategories: {}, updateCategoryVisibility() {} },
    createPluginItem(plugin) {
      const item = makeElement('div');
      item.className = 'plugin-item';
      item.appendChild(document.createTextNode(plugin.name));
      return item;
    }
  });
  const search = Object.assign(Object.create(SearchManager.prototype), { pluginList, pluginListManager: list });
  const window = {};
  const previous = { document: globalThis.document, window: globalThis.window };
  const count = () => pluginList.querySelector('#effectCount').textContent;
  try {
    Object.assign(globalThis, { document, window });
    list.initPluginList();
    assert.equal(count(), '2 effects available');
    search.filterPlugins('Gain');
    assert.equal(count(), '1 effects found');

    for (const [language, available, found] of [
      ['ja', '2種類のエフェクトが利用可能', '1種類のエフェクトが見つかりました'],
      ['fr', '2 effets disponibles', '1 effets trouvés']
    ]) {
      const locale = vm.runInNewContext(`(${await assetText(`js/locales/${language}.json5`)})`);
      window.uiManager = { t: (key, { count }) => locale[key]?.replace('{count}', count) || key };
      list.initPluginList();
      assert.equal(count(), available);
      search.filterPlugins('Gain');
      assert.equal(count(), found);
      search.filterPlugins('');
      assert.equal(count(), available);
    }
  } finally {
    Object.assign(globalThis, previous);
  }
});

const until = async predicate => {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, 'UI operation did not complete');
    await new Promise(resolve => setTimeout(resolve, 1));
  }
};

async function bootstrap(hostMessage) {
  const document = Object.assign(new Element('document'), {
    documentElement: new Element('html'),
    head: new Element('head'), body: new Element('body'),
    createElement: tag => new Element(tag),
    createTextNode: text => Object.assign(new Element('text'), { textContent: text }),
    getElementById: () => null
  });
  const window = Object.assign(new Element('window'), { vst_hostMessage: hostMessage });
  const context = { document, window, navigator: { platform: 'Win32', userAgent: 'WebView' },
    URL, Uint8Array, Blob, DOMException, btoa, atob, console, setTimeout, clearTimeout };
  vm.runInNewContext(await assetText('vst-bootstrap.js'), context, {
    filename: path.join(assets, 'vst-bootstrap.js'),
    importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER
  });
  return context;
}

test('Help, effect docs and AI clicks send URLs through the native bridge', async () => {
  const calls = [];
  const context = await bootstrap(async serialized => {
    calls.push(JSON.parse(serialized));
    return { ok: true };
  });
  const { document, window } = context;
  context.MutationObserver = class { observe() {} };
  const createElement = document.createElement;
  document.createElement = tag => Object.assign(createElement(tag), {
    style: {},
    querySelector: () => ({ value: '', style: {} })
  });
  const header = document.createElement('div');
  const menu = document.createElement('div');
  menu.id = 'settingsMenu';
  const settingsButton = document.createElement('button');
  settingsButton.id = 'settingsMenuButton';
  settingsButton.addEventListener('click', () => menu.classList.toggle('show'));
  header.append(settingsButton, menu);
  header.insertBefore = node => header.appendChild(node);
  document.body.appendChild(header);
  document.getElementById = id => flatten(document.body).find(node => node.id === id) || null;
  document.querySelector = selector => selector === '.header-buttons' ? header
    : selector === '.ai-dialog' ? byClass(document.body, 'ai-dialog') : null;
  window.open = () => assert.fail('The click bypassed the native host');
  const { UIManager } = await assetModule('js/ui-manager.js');
  window.uiManager = {
    userLanguage: 'ja',
    t: key => ({ 'menu.help.help': 'ヘルプ' })[key] || key,
    getLocalizedDocPath: UIManager.prototype.getLocalizedDocPath,
    setError: message => assert.fail(message)
  };
  const previous = { document: globalThis.document, window: globalThis.window };
  Object.assign(globalThis, { document, window });
  try {
    await document.dispatch('DOMContentLoaded');
    for (const [id, label] of [
      ['helpSettingsButton', 'ヘルプ']
    ]) {
      await settingsButton.click();
      const button = document.getElementById(id);
      assert.equal(button.textContent, label);
      assert.equal(menu.classList.contains('show'), true);
      await button.click();
      assert.equal(menu.classList.contains('show'), false);
    }
    assert.equal(document.getElementById('githubSettingsButton'), null);

    const { PipelineItemBuilder } = await assetModule('js/ui/pipeline/pipeline-item-builder.js');
    const { PipelineAIDialog } = await assetModule('js/ui/pipeline/pipeline-ai-dialog.js');
    const plugin = { id: 7, name: 'Volume' };
    const core = {
      pluginManager: { effectCategories: { Basics: { plugins: ['Volume'] } } },
      handlePluginSelection(selected) { assert.equal(selected, plugin); }
    };
    const aiDialog = new PipelineAIDialog(core);
    core.showAIDialog = aiDialog.showAIDialog.bind(aiDialog);
    const builder = new PipelineItemBuilder(core);
    builder.createHelpButton(plugin).onclick({});
    await window.electronAPI.openExternalUrl(
      'https://effetune-mixwright.localhost/docs/i18n/ja/plugins/analyzer.md#level-meter');
    builder.createAIButton(plugin).onclick({ stopPropagation() {} });
    const dialog = byClass(document.body, 'ai-dialog');
    byClass(dialog, 'ai-dialog-textarea').value = 'How does it work?';
    byClass(dialog, 'ai-dialog-button').onclick();
    assert.equal(byClass(document.body, 'ai-dialog'), undefined, 'the AI action closes its dialog');

    const query = 'How does it work?\n\nThis is about the Volume effect in mIV Sound audio processor.';
    assert.deepEqual(calls.filter(call => call.type === 'host/openExternal'), [
      'https://mikage.to/mimageviewer/manual/effetune.html',
      'https://effetune.frieve.com/docs/i18n/ja/plugins/basics.html#volume',
      'https://effetune.frieve.com/docs/i18n/ja/plugins/analyzer.html#level-meter',
      `https://chatgpt.com/?q=${encodeURIComponent(query)}`
    ].map(url => ({ type: 'host/openExternal', payload: { url } })));
  } finally {
    Object.assign(globalThis, previous);
  }
});

test('About and notices translate, reopen without duplicate buttons, and use the native source link', async () => {
  const calls = [], errors = [];
  let rejectSource = false;
  const context = await bootstrap(async serialized => {
    const call = JSON.parse(serialized);
    calls.push(call);
    if (rejectSource && call.type === 'host/openExternal') return { ok: false, error: 'Test browser failure' };
    return { ok: true, version: 'test' };
  });
  const { document, window } = context;
  const notices = await assetText('THIRD-PARTY-NOTICES.txt');
  let rejectNotices = false;
  context.fetch = async url => {
    assert.equal(url, 'THIRD-PARTY-NOTICES.txt');
    return { ok: !rejectNotices, status: rejectNotices ? 404 : 200, text: async () => notices };
  };
  context.MutationObserver = class { observe() {} };
  const createElement = document.createElement;
  document.createElement = tag => {
    const element = Object.assign(createElement(tag), {
      style: {}, querySelector: () => ({ value: '', style: {} })
    });
    Object.defineProperty(element, 'innerHTML', { set(html) {
      if (!element.classList.contains('vst-third-party-notices-overlay')) return;
      // Parse the dialog's HTML boundary; labels and handlers come from the shim.
      for (const match of html.matchAll(/<(\w+)\b([^>]*)>/g)) {
        const child = new Element(match[1]);
        child.id = match[2].match(/\bid="([^"]*)"/)?.[1];
        child.className = match[2].match(/\bclass="([^"]*)"/)?.[1] || '';
        element.appendChild(child);
      }
      element.querySelector = selector => flatten(element).find(node => selector.startsWith('#')
        ? node.id === selector.slice(1) : node.classList.contains(selector.slice(1))) || null;
    } });
    return element;
  };
  document.removeEventListener = (type, listener) => {
    document.listeners.set(type, (document.listeners.get(type) || []).filter(item => item !== listener));
  };
  const header = document.createElement('div'), menu = document.createElement('div'), settingsButton = document.createElement('button');
  menu.id = 'settingsMenu'; settingsButton.id = 'settingsMenuButton';
  settingsButton.addEventListener('click', () => menu.classList.toggle('show'));
  header.append(settingsButton, menu);
  header.insertBefore = node => header.appendChild(node);
  document.body.appendChild(header);
  document.getElementById = id => flatten(document.body).find(node => node.id === id) || null;
  let about, buttons, description, versionLabel, aboutOpenings = 0;
  document.querySelector = selector => selector === '.header-buttons' ? header
    : selector === '.about-dialog .dialog-buttons' ? buttons
    : selector === '.about-dialog .about-version' ? versionLabel
    : selector === '.about-dialog .about-description' ? description : null;
  // Supply the upstream dialog's DOM boundary; execute the real shim additions,
  // translations, click handlers, normalization and native bridge calls.
  window.electronIntegration = { async showAboutDialog({ version }) {
    assert.equal(version, 'test');
    aboutOpenings++;
    if (about && document.body.contains(about)) return;
    about = new Element('div'); about.className = 'about-dialog';
    description = new Element('div'); buttons = new Element('div'); versionLabel = new Element('div');
    const close = new Element('button'); close.id = 'close-button';
    close.textContent = 'Close';
    close.addEventListener('click', () => about.remove());
    buttons.appendChild(close);
    buttons.querySelector = selector => selector === '#close-button' ? close : null;
    buttons.insertBefore = (node, reference) => {
      const index = buttons.children.indexOf(reference);
      assert.ok(index >= 0);
      node.parentNode = buttons; buttons.children.splice(index, 0, node);
    };
    about.append(versionLabel, description, buttons); document.body.appendChild(about);
  } };
  const { UIManager } = await assetModule('js/ui-manager.js');
  window.uiManager = { t: UIManager.prototype.t,
    englishTranslations: vm.runInNewContext(`(${await assetText('js/locales/en.json5')})`),
    setError: (...args) => errors.push(args) };
  window.open = () => assert.fail('Source code must use the native bridge');
  const previous = { window: globalThis.window, document: globalThis.document };
  Object.assign(globalThis, { window, document });
  try {
    await document.dispatch('DOMContentLoaded');
    assert.equal(document.getElementById('githubSettingsButton'), null);
    assert.ok(menu.children.every(button => !button.textContent.startsWith('Based on')));
    assert.equal(document.getElementById('vst-source-code-button'), null, 'source link appears only in About');
    const openAbout = async () => {
      const before = aboutOpenings;
      await settingsButton.click();
      await document.getElementById('aboutSettingsButton').click();
      await until(() => aboutOpenings === before + 1 && document.getElementById('vst-source-code-button'));
      assert.equal(menu.classList.contains('show'), false);
    };
    const localeFiles = (await readdir(path.join(assets, 'js/locales'))).filter(file => file.endsWith('.json5'));
    // Also exercise translatedText's literal fallback without either dictionary.
    for (const file of [...localeFiles, null]) {
      const japanese = file === 'ja.json5';
      window.uiManager.translations = file ? vm.runInNewContext(`(${await assetText(`js/locales/${file}`)})`) : {};
      const english = window.uiManager.englishTranslations;
      if (!file) window.uiManager.englishTranslations = {};
      const label = japanese ? 'ソースコード' : 'Source code';
      const noticesLabel = japanese ? 'サードパーティーのライセンス' : 'Third party notices';
      const closeLabel = window.uiManager.translations['dialog.config.close'] || 'Close';
      const expectedDescription = japanese ? 'mImageViewer 用のオーディオエフェクト' : 'Audio effects for mImageViewer';
      const expectedVersion = japanese ? 'バージョン test' : 'Version test';
      for (let opening = 0; opening < 2; opening++) {
        await openAbout();
        // Reenter while the upstream dialog is already present, too.
        await openAbout();
        assert.deepEqual(buttons.children.map(button => button.id),
          ['vst-third-party-notices-button', 'vst-source-code-button', 'close-button']);
        assert.equal(buttons.children[0].textContent, noticesLabel);
        assert.equal(buttons.children[2].textContent, closeLabel);
        assert.equal(description.textContent, expectedDescription);
        assert.equal(versionLabel.textContent, expectedVersion);
        const keydownCount = (document.listeners.get('keydown') || []).length;
        await buttons.children[0].click();
        await until(() => document.getElementById('vst-third-party-notices-close'));
        const overlay = byClass(document.body, 'vst-third-party-notices-overlay');
        const noticesClose = document.getElementById('vst-third-party-notices-close');
        assert.equal(document.getElementById('vst-third-party-notices-title').textContent, noticesLabel);
        assert.equal(noticesClose.textContent, closeLabel);
        assert.equal(byClass(overlay, 'vst-third-party-notices-content').textContent, notices,
          'complete license text stays unchanged in every language');
        assert.equal(document.activeElement, noticesClose);
        assert.equal((document.listeners.get('keydown') || []).length, keydownCount + 1);
        if (opening === 0) await noticesClose.click();
        else for (const listener of document.listeners.get('keydown') || []) listener({ key: 'Escape' });
        assert.equal(document.body.contains(overlay), false);
        assert.equal((document.listeners.get('keydown') || []).length, keydownCount);
        assert.equal(document.body.contains(about), true, 'closing notices keeps About open');
        const source = document.getElementById('vst-source-code-button');
        assert.equal(source.textContent, label);
        const before = calls.filter(call => call.type === 'host/openExternal').length;
        await source.click();
        await until(() => calls.filter(call => call.type === 'host/openExternal').length === before + 1);
        assert.deepEqual(calls.filter(call => call.type === 'host/openExternal').at(-1),
          { type: 'host/openExternal', payload: { url: 'https://github.com/MikageSawatari/miv-sound' } });
        assert.equal(document.body.contains(about), true, 'opening the source keeps About open');
        await document.getElementById('close-button').click();
        assert.equal(document.body.contains(about), false);
        assert.equal(document.getElementById('vst-third-party-notices-button'), null);
      }
      window.uiManager.englishTranslations = english;
    }
    assert.deepEqual(errors, []);
    rejectSource = true;
    await openAbout();
    await document.getElementById('vst-source-code-button').click();
    await until(() => errors.length === 1);
    assert.deepEqual(errors, [['Unable to open source code in the default browser.', true]]);
    assert.equal(document.body.contains(about), true);
    for (const file of ['en.json5', 'ja.json5', 'fr.json5']) {
      window.uiManager.translations = vm.runInNewContext(`(${await assetText(`js/locales/${file}`)})`);
      rejectNotices = true;
      await document.getElementById('vst-third-party-notices-button').click();
      await until(() => errors.length === 2);
      assert.deepEqual(errors.pop(), [file === 'ja.json5'
        ? '同梱のサードパーティーのライセンスを読み込めませんでした。プラグインを開き直すか、再インストールしてください。'
        : 'The bundled third-party notices could not be loaded. Reopen or reinstall the plug-in.', true]);
      assert.equal(byClass(document.body, 'vst-third-party-notices-overlay'), undefined);
    }
    assert.equal(await assetText('THIRD-PARTY-NOTICES.txt'),
      await readFile(new URL('../../THIRD-PARTY-NOTICES.txt', import.meta.url), 'utf8'));
    assert.ok((await assetText('effetune.html')).includes('Based on EffeTune / EffeTune Mixwright by Frieve'));
  } finally { Object.assign(globalThis, previous); }
});

test('bundled ElectronIntegration constructs with the VST subscription surface', async () => {
  const context = await bootstrap(async () => ({ ok: true }));
  const source = (await assetText('js/electron-integration.js'))
    .replace(/^import[\s\S]*?;\r?\n/gm, '').replaceAll('export ', '');
  vm.runInNewContext(`${source}\nthis.integration = new ElectronIntegration();`, context);
  assert.equal(context.integration.isElectron, true);
  assert.equal(typeof context.window.electronAPI.onBackupRestore(() => {}), 'function');
});

test('raw startup preferences never enable the VST Library keyboard entry', async () => {
  const { UIManager } = await assetModule('js/ui-manager.js');
  const previous = { window: globalThis.window, document: globalThis.document };
  try {
    for (const startupView of ['last', 'effects', 'visualizer', 'library', 'unknown']) {
      const context = await bootstrap(async () => ({ ok: true, config: { startupView } }));
      Object.assign(globalThis, { window: context.window, document: context.document });
      window.appConfig = (await window.electronAPI.loadConfig()).config;
      let libraryRequests = 0;
      const navigation = {
        isDoubleBlindActive: () => false,
        toggleLibraryView() { libraryRequests++; },
        showLibraryView() { libraryRequests++; }
      };
      UIManager.prototype.initKeyboardShortcuts.call(navigation);
      for (const key of ['l', 'L']) for (const modifier of ['ctrlKey', 'metaKey']) {
        const event = { target: document.body, key, [modifier]: true,
          defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
        for (const listener of document.listeners.get('keydown') || []) await listener(event);
        await Promise.resolve();
        assert.equal(event.defaultPrevented, false, `${modifier}+${key} is not a VST command`);
      }
      assert.equal(libraryRequests, 0);
      assert.equal(document.body.classList.contains('view-library'), false);
      assert.equal(window.appConfig.startupView, startupView, 'saved preference remains intact');
    }
  } finally { Object.assign(globalThis, previous); }
});

test('Effects and Visualizer buttons navigate through shared upstream view transitions', async () => {
  const context = await bootstrap(async () => ({ ok: true }));
  const source = await assetText('js/ui-manager.js');
  const method = name => {
    const match = source.match(new RegExp(`    (?:async )?${name}\\([^\\n]*\\) \\{[\\s\\S]*?\\n    \\}`));
    assert.ok(match, `Missing ${name}`);
    return match[0];
  };
  vm.runInNewContext(`class Navigation { ${['initOpenLibraryButton', 'showVisualizerView',
    'showEffectPipelineView', 'updateViewSwitchButtons'].map(method).join('\n')} }
    this.navigation = new Navigation();`, context);
  const effects = new Element('button');
  const visualizer = new Element('button');
  context.document.getElementById = id => ({ effectPipelineButton: effects, visualizerButton: visualizer })[id];
  let visible = false;
  const navigation = context.navigation;
  Object.assign(navigation, {
    isDoubleBlindActive: () => false,
    async ensureVisualizerView() { return this.visualizerView; },
    hideLibraryView() {},
    visualizerView: { initialized: Promise.resolve(), layout: {},
      show() { visible = true; }, hide() { visible = false; }, updateVisibility() {} }
  });
  navigation.initOpenLibraryButton();
  await visualizer.click();
  assert.equal(visible, true);
  assert.equal(context.document.body.classList.contains('view-visualizer'), true);
  await effects.click();
  assert.equal(visible, false);
  assert.equal(context.document.body.classList.contains('view-visualizer'), false);
  assert.equal(effects.attributes.get('aria-pressed'), 'true');
});

test('VST backup export chunks binary data and cancels incomplete transfers', async () => {
  const calls = [];
  const context = await bootstrap(async serialized => {
    calls.push(JSON.parse(serialized));
    return { ok: true };
  });
  const bytes = Uint8Array.from({ length: 400000 }, (_, index) => index % 256);
  await context.window.__effetuneExportBackup(new Blob([bytes]), 'saved.effetune_backup');
  assert.equal(calls[0].type, 'backup/exportBegin');
  const chunks = calls.filter(call => call.type === 'backup/exportChunk');
  assert.deepEqual(chunks.map(chunk => chunk.payload.offset), [0, 196608, 393216]);
  assert.deepEqual(Buffer.concat(chunks.map(chunk => Buffer.from(chunk.payload.data, 'base64'))), Buffer.from(bytes));
  assert.equal(calls.at(-1).type, 'backup/exportCommit');
  context.window.vst_hostMessage = async serialized => {
    const call = JSON.parse(serialized);
    calls.push(call);
    return { ok: call.type !== 'backup/exportChunk', error: 'Write failed' };
  };
  await assert.rejects(context.window.__effetuneExportBackup(new Blob([bytes]), 'saved.effetune_backup'), /Write failed/);
  assert.equal(calls.at(-1).type, 'backup/exportCancel');
});

test('Visualizer choices match eight channels and preserve an imported wider selection', async () => {
  const source = await assetText('js/visualizer/visualizer-editor.js');
  const start = source.indexOf('            const channels =');
  const end = source.indexOf('\n        }', start);
  assert.ok(start >= 0 && end > start, 'Visualizer channel controls are missing');
  const create = vm.runInNewContext(`(function(item) {
    const properties = {};
    ${source.slice(start, end)}
    return channelSelect;
  })`);
  const editor = { t: (_key, text) => text, changed() {},
    field: (_parent, _label, _kind, value, _action, options) => ({ value,
      options: options.values.map(([value]) => ({ value, disabled: false })) }) };
  const current = create.call(editor, { channel: null });
  assert.deepEqual(JSON.parse(JSON.stringify(current.options.map(option => option.value))),
    ['', 'L', 'R', '34', '56', '78', '1', '2', '3', '4', '5', '6', '7', '8']);
  const imported = { channel: '910' };
  const restored = create.call(editor, imported);
  assert.equal(restored.value, '910');
  assert.equal(restored.options.at(-1).disabled, true);
  assert.equal(imported.channel, '910');
});

test('shared Visualizer sources report readiness, decode host-rate telemetry and clear on hide/restart/dispose', async () => {
  const { AudioManager } = await assetModule('js/audio-manager.js');
  const { TelemetryHub } = await assetModule('js/audio/telemetry-hub.js');
  const { VisualizerSources } = await assetModule('js/visualizer/visualizer-sources.js');
  const context = await bootstrap(async () => ({ ok: true }));
  vm.runInNewContext(await assetText('plugins/analyzer/spectrum_analyzer.js'),
    { ...context, PluginBase: class {}, Float32Array });
  const previous = { document: globalThis.document, window: globalThis.window };
  globalThis.document = context.document;
  globalThis.window = context.window;
  try {
    const messages = [];
    const port = { postMessage: message => messages.push(message) };
    const nativeNode = { port };
    const listeners = new Map();
    const audio = Object.assign(Object.create(AudioManager.prototype), {
      contextManager: { workletNode: nativeNode, audioContext: { sampleRate: 384000 } },
      workletNode: nativeNode, _dspCapabilitiesByNode: new Map([[nativeNode, {}]]),
      telemetryHub: new TelemetryHub({ port }),
      updateDspTelemetryRate() {}, _scheduleVisualSyncUpdate() {},
      addEventListener: (type, callback) => listeners.set(type, callback),
      removeEventListener: type => listeners.delete(type)
    });
    const sources = new VisualizerSources(audio);
    assert.equal(sources.getStatus(), 'ready');
    sources.setLayout({ items: [{ id: 'spectrum', type: 'spectrum', channel: null, params: { pt: 8 } }] });
    sources.setVisible(true);
    let descriptor = messages.filter(message => message.type === 'setVisualizerSources').at(-1).sources[0];
    assert.equal(descriptor.type, 'SpectrumAnalyzerPlugin');
    assert.ok(descriptor.params instanceof Float32Array);
    const packet = new ArrayBuffer(16 + 12 + 129 * 8);
    const view = new DataView(packet);
    view.setUint16(0, 4, true); view.setUint16(2, 1, true);
    view.setUint32(4, descriptor.tapId, true); view.setUint16(12, packet.byteLength - 16, true);
    view.setFloat32(16, 48000, true); view.setUint32(20, 129, true); view.setUint16(24, 8, true);
    for (let index = 0; index < 258; ++index) view.setFloat32(28 + index * 4, -60, true);
    audio.telemetryHub.handleMessage({ type: 'dspTelemetry', packet, bytes: packet.byteLength });
    assert.equal(sources.getFrame('spectrum').sampleRate, 48000);
    context.document.hidden = true;
    await context.document.dispatch('visibilitychange');
    assert.equal(messages.filter(message => message.type === 'setVisualizerSources').at(-1).sources.length, 0);
    assert.equal(sources.getFrame('spectrum'), null);
    context.document.hidden = false;
    await context.document.dispatch('visibilitychange');
    const resumed = messages.filter(message => message.type === 'setVisualizerSources').at(-1).sources[0];
    assert.notEqual(resumed.tapId, descriptor.tapId);
    listeners.get('dspReady')();
    descriptor = messages.filter(message => message.type === 'setVisualizerSources').at(-1).sources[0];
    assert.notEqual(descriptor.tapId, resumed.tapId);
    const { createDefaultLayout, createItem, normalizeEffect, encodeLayoutShare, decodeLayoutShare } =
      await assetModule('js/visualizer/visualizer-model.js');
    const custom = createItem('analog-meter', 'custom-meter');
    Object.assign(custom.params, { md: 'Custom', de: 'RMS', it: 2, nr: 1000, os: 3, dc: 3 });
    custom.effects = [normalizeEffect({ type: 'edge-fade', shape: 'circle', circleWidth: 0.4 })];
    const layout = createDefaultLayout();
    layout.items = [custom];
    const restored = decodeLayoutShare(encodeLayoutShare(layout));
    assert.equal(restored.items[0].params.md, 'Custom');
    assert.equal(restored.items[0].params.dc, 3);
    assert.equal(restored.items[0].effects[0].circleWidth, 0.4);
    sources.setLayout(restored);
    const meter = messages.filter(message => message.type === 'setVisualizerSources').at(-1).sources[0];
    assert.equal(meter.type, 'AnalogMeterPlugin');
    assert.deepEqual(Array.from(meter.params), [6, 2, 5, 1.5, 1, 1000, 3]);
    restored.items[0].params.dc = 4;
    sources.setLayout(restored);
    assert.equal(messages.filter(message => message.type === 'setVisualizerSources').at(-1).sources[0].tapId, meter.tapId,
      'changing the dial preserves the running native analyzer');
    restored.items[0].params.de = 'True Peak';
    sources.setLayout(restored);
    const changedMeter = messages.filter(message => message.type === 'setVisualizerSources').at(-1).sources[0];
    assert.notEqual(changedMeter.tapId, meter.tapId);
    assert.equal(changedMeter.params[4], 3, 'the selected detector reaches the native parameter block');
    sources.setVisible(false);
    assert.equal(messages.filter(message => message.type === 'setVisualizerSources').at(-1).sources.length, 0);
    sources.dispose();
    assert.equal(audio.telemetryHub.subscribers.size, 0);
  } finally {
    if (previous.document === undefined) delete globalThis.document; else globalThis.document = previous.document;
    if (previous.window === undefined) delete globalThis.window; else globalThis.window = previous.window;
  }
});

test('bundled Pitch Meter scopes telemetry counters and fences to the native source', async () => {
  const { TelemetryHub } = await assetModule('js/audio/telemetry-hub.js');
  const hub = new TelemetryHub();
  const context = vm.createContext({
    window: { dspTelemetryHub: hub },
    PluginBase: class {
      constructor() { this.enabled = true; this._sectionEnabled = true; }
      registerProcessor() {}
    }
  });
  for (const file of ['note_spectrogram', 'pitch_meter']) {
    vm.runInContext(await assetText(`plugins/analyzer/${file}.js`), context);
  }
  const pitch = new context.window.PitchMeterPlugin();
  pitch.id = 42;
  assert.equal(pitch.ensureDspTelemetrySubscription(), true);
  const send = (instanceId, frameIndex, generation, timeSeconds, midi) => {
    hub.setSources({ 42: { instanceId } });
    const packet = new ArrayBuffer(16 + 44);
    const view = new DataView(packet);
    view.setUint16(0, 26, true); view.setUint16(2, 1, true);
    view.setUint32(4, 42, true); view.setUint16(12, 44, true);
    view.setFloat32(16, 48000, true); view.setFloat32(20, timeSeconds, true);
    view.setFloat32(24, 0.01, true); view.setUint32(28, frameIndex, true);
    view.setUint32(32, generation, true); view.setFloat32(36, 440, true);
    view.setFloat32(40, midi, true); view.setFloat32(44, 0, true);
    view.setFloat32(48, 0.9, true); view.setFloat32(52, -12, true);
    view.setUint16(56, 1, true);
    hub.handleMessage({ type: 'dspTelemetry', packet, bytes: packet.byteLength });
    assert.equal(hub.getStats().subscriberErrors, 0);
  };
  send(1, 100, 4, 10, 69);
  assert.equal(pitch.currentNote, 'A4');
  send(2, 0, 4, 0, 72);
  assert.equal(pitch.currentNote, 'C5', 'a replacement can restart frames in the same generation');
  assert.equal(pitch.lastFrameIndex, 0);
  assert.equal(pitch.writeColumn, 1, 'history belongs to the replacement source');
  send(2, 1, 4, 0.01, 74);
  assert.equal(pitch.currentNote, 'D5');
  send(2, 0, 4, 0, 76);
  send(2, 2, 2, 0.02, 76);
  assert.equal(pitch.currentNote, 'D5', 'same-source stale frames and generations stay rejected');
  pitch.beginTelemetryEpoch();
  assert.equal(pitch.generationFence, 4);
  assert.ok(pitch.timeFence > 0);
  send(2, 2, 4, 0, 76);
  assert.equal(pitch.currentNote, '', 'same-source frames cannot bypass the epoch fences');
  send(3, 0, 2, 0, 76);
  assert.equal(pitch.currentNote, 'E5', 'a replacement clears the previous generation and time fences');
  assert.equal(pitch.activeGeneration, 2);
  assert.equal(pitch.lastFrameIndex, 0);
  assert.equal(pitch.writeColumn, 1);
  send(3, 1, 1, 0.01, 77);
  assert.equal(pitch.currentNote, 'E5', 'older generations still fail after replacement');
  pitch.disposeDspTelemetrySubscription();
});

test('bundled JSZip patch preserves cross-realm Uint8Array and ArrayBuffer bytes', async () => {
  const JSZip = await bundledZip();
  const input = vm.runInNewContext(`({
    view: new Uint8Array([99, 0, 127, 255, 77]).subarray(1, 4),
    buffer: new Uint8Array([0, 128, 255, 1]).buffer
  })`);
  const zip = new JSZip();
  zip.file('view.bin', input.view);
  zip.file('buffer.bin', input.buffer);
  const output = await JSZip.loadAsync(await zip.generateAsync({ type: 'uint8array' }));
  assert.deepEqual([...await output.file('view.bin').async('uint8array')], [0, 127, 255]);
  assert.deepEqual([...await output.file('buffer.bin').async('uint8array')], [0, 128, 255, 1]);
});

test('bundled backup dialog creates a real ZIP and restores saved presets through upstream service', async () => {
  const { UserDataBackupService } = await assetModule('js/user-data-backup/service.js');
  const { createUserDataBackupAdapter } = await assetModule('js/user-data-backup/adapters.js');
  const { createDefaultLayout } = await assetModule('js/visualizer/visualizer-model.js');
  const { openUserDataBackupDialog } = await assetModule('js/user-data-backup/dialog.js');
  const JSZip = await bundledZip();
  const loadZip = async () => JSZip;
  const store = (pipeline = {}, layouts = []) => {
    const adapter = createUserDataBackupAdapter({
      presetManager: { readBackupSnapshot: async () => structuredClone(pipeline),
        appendPreset: async (name, data) => { pipeline[name] = structuredClone(data); } },
      pluginPresetStore: { readBackupSnapshot: async () => ({}) },
      visualizerPresetStore: { readBackupSnapshot: async () => structuredClone(layouts),
        appendUserPreset: async (name, layout) => { layouts.push({ name, layout }); } },
      measurementStorage: { readBackupSnapshot: async () => [] },
      irLibrary: { readBackupSnapshot: async () => [] }
    });
    return { pipeline, layouts, service: new UserDataBackupService({ adapter, appVersion: '0.11.1', loadZip }) };
  };
  const context = await bootstrap(async () => ({ ok: true }));
  const previous = { document: globalThis.document, window: globalThis.window };
  globalThis.document = context.document;
  globalThis.window = context.window;
  let output;
  context.window.__effetuneExportBackup = async (blob, fileName) => { output = { blob, fileName }; };
  try {
    const source = store({ Listening: { plugins: [{ nm: 'Volume', vl: -6 }] } },
      [{ name: 'Wide', layout: createDefaultLayout() }]);
    const modal = openUserDataBackupDialog({ service: source.service });
    const button = byClass(modal.element, 'backup-restore-primary');
    await until(() => button.disabled === false);
    await button.click();
    await until(() => !!output && button.disabled === false);
    const bytes = new Uint8Array(await output.blob.arrayBuffer());
    assert.deepEqual([...bytes.subarray(0, 4)], [0x50, 0x4b, 3, 4]);
    modal.close();
    const target = store();
    const restore = openUserDataBackupDialog({ service: target.service });
    await until(() => byClass(restore.element, 'backup-restore-dialog').attributes.get('aria-busy') === 'false');
    const tabs = byClass(restore.element, 'backup-restore-tabs');
    await tabs.children[1].click();
    const input = flatten(restore.element).find(node => node.tagName === 'INPUT' && node.type === 'file');
    input.files = [Object.assign(output.blob, { name: output.fileName })];
    await input.dispatch('change');
    const restoreButton = byClass(restore.element, 'backup-restore-primary');
    await until(() => restoreButton.disabled === false);
    await restoreButton.click();
    await until(() => target.layouts.length === 1 && restoreButton.disabled === false);
    assert.deepEqual(target.pipeline.Listening, source.pipeline.Listening);
    assert.deepEqual(target.layouts[0], source.layouts[0]);
    restore.close();
  } finally {
    if (previous.document === undefined) delete globalThis.document; else globalThis.document = previous.document;
    if (previous.window === undefined) delete globalThis.window; else globalThis.window = previous.window;
  }
});
