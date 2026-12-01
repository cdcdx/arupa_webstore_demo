const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync('app.js', 'utf8');
const signed = { id: 'a'.repeat(32), name: 'Signed fixture', version: '1.0', size: 841,
  sha256: '1'.repeat(64), signedProduct: 'demo-addon', requirements: {}, manifest: {}, platforms: ['desktop', 'android', 'ios'] };
const ordinary = { ...signed, id: 'b'.repeat(32), signedProduct: null };
const settle = () => new Promise(resolve => setImmediate(resolve));

function element(tag = '') {
  return { tag, textContent: '', dataset: {}, children: [], disabled: false, hidden: true,
    append(...children) { this.children.push(...children); },
    replaceChildren() { this.children = []; },
    addEventListener(name, handler) { this[name] = handler; },
    setAttribute(name, value) { this[name] = value; },
    removeAttribute(name) { delete this[name]; },
    scrollIntoView(options) { this.scrolledIntoView = options; },
    insertRow() { const row = element('tr'); this.append(row); return row; },
    insertCell() { const cell = element('td'); this.append(cell); return cell; },
  };
}
async function page(chrome = {}, items = [signed, ordinary], userAgent = 'Desktop', maxTouchPoints = 0) {
  const nodes = Object.fromEntries(['#packages', '#status', '#refresh', '#download-progress',
    '#install-progress', '#progress-heading', '#progress-note', '#step-download', '#step-verify', '#step-install']
    .map(id => [id, element()]));
  const requests = [];
  const context = { document: { querySelector: id => nodes[id], createElement: element },
    window: { chrome, navigator: { userAgent, maxTouchPoints }, location: { origin: 'https://store.example' } },
    chrome, URL, AbortController, setTimeout, clearTimeout,
    fetch: async url => { requests.push(url); return { ok: true, json: async () => ({ packages: items, errors: [] }) }; },
  };
  vm.runInNewContext(source, context);
  await settle();
  return { context, nodes, requests, status: () => nodes['#status'].textContent,
    actions: index => nodes['#packages'].children[index].children[4],
    buttons: index => nodes['#packages'].children[index].children[4].children.filter(e => e.tag === 'button'),
  };
}
function signedBrowser(options = {}) {
  let current = options.initialStatus || { extensionId: signed.id, state: 'absent' };
  const calls = [];
  const chrome = { runtime: {}, nomadSignedExtensions: {
    getStatus(id, cb) {
      calls.push(['getStatus', id]);
      const reply = current.state === 'installed' && options.postStatus ? { ...current, ...options.postStatus } : current;
      cb(options.badStatus || options.badPostStatus && current.state === 'installed' ? {} :
        options.omitMetadata ? { extensionId: current.extensionId, state: current.state } : reply);
    },
    install(details, cb) {
      calls.push(['install', details]);
      if (options.error) {
        chrome.runtime.lastError = { message: options.error };
        cb(); delete chrome.runtime.lastError; return;
      }
      current = { extensionId: signed.id, state: 'installed', product: signed.signedProduct, version: signed.version, installSource: 'store' };
      cb({ ...current, ...(options.badReceipt && { extensionId: ordinary.id }) });
    },
    uninstall(id, cb) { calls.push(['uninstall', id]); current = { extensionId: id, state: 'absent' }; cb(); },
  } };
  if (options.supportUpdate) chrome.nomadSignedExtensions.update = (details, cb) => {
    calls.push(['update', details]);
    if (options.updateError) {
      chrome.runtime.lastError = { message: options.updateError };
      cb(); delete chrome.runtime.lastError; return;
    }
    current = { ...current, product: signed.signedProduct, version: signed.version };
    cb({ ...current, ...options.updateReceipt });
  };
  return { chrome, calls };
}

(async () => {
  const unsupported = await page();
  assert.equal(unsupported.buttons(0).length, 0);
  assert.equal(unsupported.buttons(1).length, 0);
  assert.match(unsupported.actions(0).textContent, /新版逐风/);
  assert.match(unsupported.actions(1).textContent, /没有普通插件安装接口/);
  assert.equal(unsupported.nodes['#packages'].children[0].children[3].textContent, '无法读取');
  assert.equal(unsupported.nodes['#install-progress'].hidden, false, 'the progress panel is visible before installing');
  assert.match(unsupported.nodes['#progress-note'].textContent, /逐风浏览器/);

  const browser = signedBrowser();
  const publicPage = await page(browser.chrome);
  assert.match(publicPage.nodes['#progress-note'].textContent, /仅返回最终结果/);
  assert.equal(publicPage.buttons(0)[0].textContent, '安装');
  assert.equal(publicPage.buttons(1).length, 0, 'ordinary CRX cannot use the public signed route');
  const pending = publicPage.context.install(signed);
  assert.equal(publicPage.nodes['#install-progress'].scrolledIntoView.block, 'center', 'installation reveals progress even from a lower table row');
  assert.equal(publicPage.nodes['#install-progress'].hidden, false);
  assert.match(publicPage.nodes['#progress-note'].textContent, /未提供分阶段进度/);
  assert.equal(publicPage.nodes['#step-download'].dataset.state, 'pending', 'old APIs do not invent download progress');
  const nativeCall = browser.calls.find(call => call[0] === 'install');
  assert.ok(nativeCall, 'native install is called synchronously before yielding user activation');
  const url = new URL(nativeCall[1].packageUrl);
  assert.equal(url.origin, 'https://store.example');
  assert.equal(url.searchParams.get('id'), signed.id);
  assert.equal(url.searchParams.get('platform'), 'desktop');
  assert.equal(url.searchParams.get('sha256'), signed.sha256);
  assert.equal(nativeCall[1].expectedSha256, signed.sha256);
  await pending;
  assert.equal(publicPage.status(), '安装成功。');
  assert.equal(publicPage.nodes['#step-install'].dataset.state, 'done');
  assert.equal(publicPage.buttons(0)[0].textContent, '卸载');
  await publicPage.context.checkUpdate(signed);
  assert.equal(publicPage.status(), '安装成功。', 'signed route does not call legacy update APIs');
  await publicPage.context.uninstall(signed);
  assert.equal(publicPage.status(), '卸载成功。');
  assert.equal(publicPage.nodes['#install-progress'].hidden, false, 'uninstall returns to the visible idle progress panel');
  assert.equal(publicPage.buttons(0)[0].textContent, '安装');

  for (const error of ['confirmation_cancelled', 'signed_extension_signature_invalid']) {
    const fixture = signedBrowser({ error });
    const failed = await page(fixture.chrome);
    await failed.context.install(signed);
    assert.match(failed.status(), error.includes('cancel') ? /已取消/ : new RegExp(error));
    assert.equal(failed.buttons(0)[0].textContent, '安装');
    assert.equal(failed.buttons(0)[0].disabled, false);
  }
  const invalid = await page(signedBrowser({ badReceipt: true }).chrome);
  await invalid.context.install(signed);
  assert.match(invalid.status(), /回执与所选插件不一致/);
  const unconfirmed = await page(signedBrowser({ badPostStatus: true }).chrome);
  await unconfirmed.context.install(signed);
  assert.match(unconfirmed.status(), /浏览器已完成安装，但安装状态未确认/);
  assert.equal(unconfirmed.nodes['#install-progress'].dataset.result, 'unconfirmed');
  const badStatus = await page(signedBrowser({ badStatus: true }).chrome);
  assert.equal(badStatus.buttons(0).length, 0);
  assert.match(badStatus.status(), /安装状态读取失败/);

  // StatusResult metadata is optional, and the installed product may differ
  // from the current catalog's signed product without making the reply invalid.
  for (const metadata of [{}, { product: null, version: null }, { product: 'older-product', version: '0.9' }]) {
    const fixture = signedBrowser({ initialStatus: { extensionId: signed.id, state: 'installed', ...metadata } });
    const installedPage = await page(fixture.chrome, [signed]);
    assert.equal(installedPage.buttons(0)[0].textContent, '卸载');
    assert.doesNotMatch(installedPage.status(), /失败|无效/);
    const state = installedPage.nodes['#packages'].children[0].children[3].textContent;
    assert.match(state, metadata.version ? /已安装 0.9/ : /已安装（版本未知）/);
  }
  const optional = await page(signedBrowser({ omitMetadata: true }).chrome, [signed]);
  await optional.context.install(signed);
  assert.equal(optional.status(), '安装成功。');
  await optional.context.refresh();
  assert.equal(optional.buttons(0)[0].textContent, '卸载');
  await optional.context.uninstall(signed);
  assert.equal(optional.status(), '卸载成功。');

  // Signed upgrades require the separate optional API, never uninstall/reinstall
  // or the catalog update APIs. These are bridge-contract tests, not native installs.
  const previous = { extensionId: signed.id, state: 'installed', product: signed.signedProduct, version: '0.9' };
  const oldUpdateBrowser = signedBrowser({ initialStatus: previous });
  const oldUpdatePage = await page(oldUpdateBrowser.chrome, [signed]);
  assert.equal(oldUpdatePage.buttons(0).map(b => b.textContent).join(','), '卸载');
  assert.ok(oldUpdatePage.actions(0).children.some(text => typeof text === 'string' && /发现新版本.*支持升级接口/.test(text)));
  await oldUpdatePage.context.updateSigned(signed);
  assert.match(oldUpdatePage.status(), /尚不支持签名插件原地升级/);

  const importedStatus = { extensionId: signed.id, state: 'installed', version: '0.2.8', installSource: 'manual' };
  const aiSearch = { ...signed, version: '0.2.8' };
  const handInstalled = signedBrowser({ initialStatus: importedStatus, supportUpdate: true });
  const imported = await page(handInstalled.chrome, [aiSearch, signed]);
  assert.equal(imported.nodes['#packages'].children[0].children[3].textContent, '已安装 0.2.8（手动导入）');
  assert.deepEqual(imported.buttons(0).map(button => button.textContent), ['卸载']);
  assert.deepEqual(imported.buttons(1).map(button => button.textContent), ['升级', '卸载']);
  await imported.context.install(aiSearch);
  assert.equal(handInstalled.calls.some(([name]) => name === 'install'), false);
  await imported.context.updateSigned(signed);
  assert.equal(imported.nodes['#packages'].children[0].children[3].textContent, '已安装 1.0（手动导入）');
  await imported.context.uninstall(signed);
  assert.equal(imported.buttons(0)[0].textContent, '安装');

  const readOnlyCalls = [];
  const localInventory = { runtime: {}, management: {
    getAll: cb => cb([{ id: signed.id, type: 'extension', version: '0.2.8', enabled: true,
      mayDisable: false, installType: 'sideload' }]),
    uninstall: () => readOnlyCalls.push('uninstall'),
  }, webstorePrivate: {
    beginInstallWithManifest3: () => readOnlyCalls.push('begin'),
    completeInstall: () => readOnlyCalls.push('complete'),
    checkUpdate: () => readOnlyCalls.push('checkUpdate'),
    applyUpdate: () => readOnlyCalls.push('applyUpdate'),
  } };
  const importedLocal = await page(localInventory, [aiSearch, signed]);
  for (let row = 0; row < 2; row++) {
    assert.equal(importedLocal.nodes['#packages'].children[row].children[3].textContent, '已安装 0.2.8（手动导入）');
    assert.equal(importedLocal.buttons(row).length, 0);
    assert.match(importedLocal.actions(row).textContent, /浏览器扩展管理页/);
  }
  await importedLocal.context.install(aiSearch);
  await importedLocal.context.checkUpdate(signed);
  await importedLocal.context.applyUpdate(signed);
  await importedLocal.context.uninstall(aiSearch);
  assert.deepEqual(readOnlyCalls, []);
  assert.equal(oldUpdateBrowser.calls.filter(([method]) => ['install', 'uninstall', 'update'].includes(method)).length, 0);

  for (const state of ['installed', 'disabled']) {
    const fixture = signedBrowser({ supportUpdate: true, initialStatus: { ...previous, state } });
    fixture.chrome.webstorePrivate = { checkUpdate() { throw new Error('wrong update namespace'); },
      applyUpdate() { throw new Error('wrong update namespace'); } };
    const upgraded = await page(fixture.chrome, [signed]);
    assert.equal(upgraded.buttons(0).map(b => b.textContent).join(','), '升级,卸载');
    const pending = upgraded.context.updateSigned(signed);
    const call = fixture.calls.find(([method]) => method === 'update');
    assert.ok(call, 'update is called synchronously in the original click activation');
    assert.equal(call[1].extensionId, signed.id);
    assert.equal(call[1].expectedSha256, signed.sha256);
    assert.equal(new URL(call[1].packageUrl).searchParams.get('sha256'), signed.sha256);
    assert.equal(call[1].operationId, undefined, 'optional progress is not required for upgrading');
    await pending;
    assert.equal(upgraded.status(), '升级成功。');
    assert.equal(upgraded.nodes['#install-progress'].dataset.result, 'success');
    assert.match(upgraded.nodes['#progress-heading'].textContent, /升级进度/);
    assert.equal(upgraded.buttons(0).map(b => b.textContent).join(','), '卸载');
    if (state === 'disabled') assert.match(upgraded.nodes['#packages'].children[0].children[3].textContent, /已停用/);
    assert.equal(fixture.calls.filter(([method]) => ['install', 'uninstall'].includes(method)).length, 0);
  }
  for (const version of ['1.0', '1.1', null]) {
    const fixture = signedBrowser({ supportUpdate: true, initialStatus: { ...previous, version } });
    const noUpdate = await page(fixture.chrome, [signed]);
    assert.equal(noUpdate.buttons(0).map(b => b.textContent).join(','), '卸载');
    await noUpdate.context.updateSigned(signed);
    assert.equal(fixture.calls.filter(([method]) => method === 'update').length, 0, 'same, newer or unknown installed versions must not trigger an update');
  }
  for (const error of ['signed_extension_confirmation_cancelled', 'signed_extension_signature_invalid', 'signed_extension_update_stale']) {
    const fixture = signedBrowser({ supportUpdate: true, initialStatus: previous, updateError: error });
    const failedUpdate = await page(fixture.chrome, [signed]);
    await failedUpdate.context.updateSigned(signed);
    assert.match(failedUpdate.status(), error.includes('cancel') ? /升级已取消/ : new RegExp('升级失败：' + error));
    assert.equal(failedUpdate.nodes['#install-progress'].dataset.result, error.includes('cancelled') ? 'cancelled' : 'failed');
    assert.equal(failedUpdate.buttons(0)[0].textContent, '升级');
    assert.equal(failedUpdate.buttons(0)[0].disabled, false);
    assert.equal(fixture.calls.filter(([method]) => method === 'uninstall').length, 0);
  }
  for (const updateReceipt of [{ extensionId: ordinary.id }, { product: 'other-product' }, { version: '0.9' }]) {
    const fixture = signedBrowser({ supportUpdate: true, initialStatus: previous, updateReceipt });
    const wrongReceipt = await page(fixture.chrome, [signed]);
    await wrongReceipt.context.updateSigned(signed);
    assert.match(wrongReceipt.status(), /升级回执与所选插件不一致/);
    assert.equal(wrongReceipt.nodes['#install-progress'].dataset.result, 'failed');
  }
  const updateUnconfirmed = await page(signedBrowser({ supportUpdate: true, initialStatus: previous,
    postStatus: { version: '0.9' } }).chrome, [signed]);
  await updateUnconfirmed.context.updateSigned(signed);
  assert.match(updateUnconfirmed.status(), /浏览器已完成升级，但升级状态未确认/);
  assert.equal(updateUnconfirmed.nodes['#install-progress'].dataset.result, 'unconfirmed');

  // Progress 100% and completed remain provisional until the update callback.
  for (const outcome of ['success', 'cancel', 'query-error']) {
    const fixture = signedBrowser({ supportUpdate: true, initialStatus: previous });
    const nativeUpdate = fixture.chrome.nomadSignedExtensions.update;
    let finish, snapshot;
    fixture.chrome.nomadSignedExtensions.update = (details, callback) => {
      fixture.calls.push(['pending-update', details]);
      snapshot = { operationId: details.operationId, extensionId: signed.id, operation: 'update',
        stage: 'downloading', receivedBytes: 40, totalBytes: 100 };
      finish = () => {
        if (outcome === 'cancel') {
          fixture.chrome.runtime.lastError = { message: 'signed_extension_confirmation_cancelled' };
          callback(); delete fixture.chrome.runtime.lastError;
        } else nativeUpdate(details, callback);
      };
    };
    fixture.chrome.nomadSignedExtensions.getOperationProgress = (id, callback) => {
      if (outcome === 'query-error') {
        fixture.chrome.runtime.lastError = { message: 'progress_unavailable' };
        callback(); delete fixture.chrome.runtime.lastError;
      } else callback({ progress: snapshot });
    };
    const upgradePage = await page(fixture.chrome, [signed]);
    let uuid = 0, sequence = 0;
    const timers = new Map();
    upgradePage.context.window.crypto = { randomUUID: () => `eeeeeeee-eeee-4eee-8eee-${String(++uuid).padStart(12, '0')}` };
    upgradePage.context.setTimeout = fn => { timers.set(++sequence, fn); return sequence; };
    upgradePage.context.clearTimeout = id => timers.delete(id);
    async function tick() {
      const [id, fn] = timers.entries().next().value;
      timers.delete(id); await fn();
    }
    const pending = upgradePage.context.updateSigned(signed);
    const firstId = snapshot.operationId;
    assert.ok(firstId);
    await upgradePage.context.updateSigned(signed);
    assert.equal(fixture.calls.filter(([method]) => method === 'pending-update').length, 1, 'busy update rejects repeated clicks');
    await tick();
    if (outcome === 'query-error') {
      assert.match(upgradePage.nodes['#progress-note'].textContent, /progress_unavailable.*升级仍在继续/);
    } else {
      assert.match(upgradePage.status(), /40%/);
      for (const wrong of [{ operationId: 'another' }, { extensionId: ordinary.id }, { operation: 'install' }]) {
        const actual = snapshot;
        snapshot = { ...snapshot, stage: 'installing', ...wrong }; await tick();
        assert.equal(upgradePage.nodes['#install-progress'].dataset.stage, 'downloading');
        snapshot = actual;
      }
      snapshot = { ...snapshot, receivedBytes: 60 }; delete snapshot.totalBytes;
      await tick(); assert.match(upgradePage.status(), /已接收 60 B/);
      snapshot = { ...snapshot, receivedBytes: 100, totalBytes: 100 };
      await tick(); assert.match(upgradePage.status(), /100%/);
      for (const stage of ['verifying', 'awaiting_user_confirmation', 'installing', 'committing', 'rolling_back', 'completed']) {
        snapshot = { ...snapshot, stage }; await tick();
        assert.equal(upgradePage.nodes['#install-progress'].dataset.stage, stage);
        assert.equal(upgradePage.nodes['#install-progress'].dataset.result, 'pending');
        assert.doesNotMatch(upgradePage.status(), /升级成功/);
      }
    }
    finish(); await pending;
    assert.equal(timers.size, 0);
    assert.match(upgradePage.status(), outcome === 'cancel' ? /升级已取消/ : /升级成功/);
    if (outcome === 'cancel') {
      const retry = upgradePage.context.updateSigned(signed);
      assert.notEqual(snapshot.operationId, firstId, 'retry creates a fresh operation ID');
      finish(); await retry;
    }
  }

  // Each physical file is a separate row; installed status stays keyed by ID.
  const historical = { ...signed, version: '0.9', sha256: '2'.repeat(64), file: '旧版 0.9.crx', isLatest: false };
  const latest = { ...signed, file: 'latest.crx', isLatest: true };
  let installedVersion = null;
  const fileCalls = [];
  const multiBrowser = { runtime: {}, nomadSignedExtensions: {
    getStatus(id, cb) {
      fileCalls.push(['status', id]);
      cb(installedVersion ? { extensionId: id, state: 'installed', product: signed.signedProduct, version: installedVersion }
        : { extensionId: id, state: 'absent' });
    },
    install(details, cb) {
      fileCalls.push(['install', details]);
      const selected = new URL(details.packageUrl).searchParams.get('file') === historical.file ? historical : latest;
      installedVersion = selected.version;
      cb({ extensionId: signed.id, product: signed.signedProduct, version: installedVersion });
    },
    update(details, cb) {
      fileCalls.push(['update', details]); installedVersion = latest.version;
      cb({ extensionId: signed.id, product: signed.signedProduct, version: installedVersion });
    },
    uninstall(id, cb) { fileCalls.push(['uninstall', id]); installedVersion = null; cb(); },
  } };
  const multi = await page(multiBrowser, [latest, historical]);
  assert.equal(multi.nodes['#packages'].children.length, 2);
  assert.equal(fileCalls.filter(([method]) => method === 'status').length, 1, 'same ID is queried once, not once per file');
  assert.equal(multi.buttons(0)[0].textContent, '安装');
  assert.equal(multi.buttons(1)[0].textContent, '安装');
  const oldDownload = multi.actions(1).children.find(node => node.tag === 'a');
  assert.equal(new URL(oldDownload.href).searchParams.get('file'), historical.file);
  assert.equal(new URL(oldDownload.href).searchParams.get('sha256'), historical.sha256);
  assert.equal(oldDownload.download, historical.file);
  assert.match(multi.status(), /2 个 CRX 文件，共 1 个扩展 ID/);
  assert.equal(new URL(oldDownload.href).searchParams.get('download'), '1');
  oldDownload.click();
  assert.match(multi.status(), /已请求下载.*旧版 0.9.crx.*浏览器下载列表/);
  assert.equal(multi.nodes['#install-progress'].dataset.result, 'idle', 'file download must not become an installation');
  multi.context.setBusy(true);
  const downloadMessage = multi.status();
  oldDownload.click();
  assert.equal(multi.status(), downloadMessage, 'manual downloads do not overwrite an active installation message');
  multi.context.setBusy(false);
  await multi.context.install(historical);
  const selectedCall = fileCalls.find(([method]) => method === 'install')[1];
  assert.equal(new URL(selectedCall.packageUrl).searchParams.get('file'), historical.file);
  assert.equal(selectedCall.expectedSha256, historical.sha256);
  assert.equal(new URL(selectedCall.packageUrl).searchParams.get('download'), null, 'native installs retain the CRX package response');
  assert.equal(multi.status(), '安装成功。');
  assert.equal(multi.buttons(0)[0].textContent, '升级');
  assert.equal(multi.buttons(1)[0].textContent, '卸载');
  await multi.context.updateSigned(latest);
  assert.equal(new URL(fileCalls.find(([method]) => method === 'update')[1].packageUrl).searchParams.get('file'), latest.file);
  assert.equal(multi.buttons(0)[0].textContent, '卸载');
  assert.equal(multi.buttons(1)[0].textContent, '卸载', 'old row must not offer a downgrade');
  await multi.context.uninstall(historical);
  assert.equal(multi.buttons(0)[0].textContent, '安装');
  assert.equal(multi.buttons(1)[0].textContent, '安装', 'uninstall affects the shared extension ID');

  const legacyFileCalls = [];
  const catalogOld = { ...ordinary, file: 'old.crx', version: '0.9', isLatest: false };
  const catalogNew = { ...ordinary, file: 'new.crx', isLatest: true };
  const fileLegacy = { runtime: {}, management: { getAll: cb => cb([]) }, webstorePrivate: {
    beginInstallWithManifest3(details, cb) { legacyFileCalls.push(['begin', details]); cb(''); },
    completeInstall(id, cb) { legacyFileCalls.push(['complete', id]); cb(); },
    checkUpdate(id, cb) { legacyFileCalls.push(['check', id]); cb(); },
    applyUpdate(id, cb) { legacyFileCalls.push(['apply', id]); cb(); },
  } };
  const legacyFiles = await page(fileLegacy, [catalogNew, catalogOld]);
  assert.equal(legacyFiles.buttons(0)[0].textContent, '安装');
  assert.equal(legacyFiles.buttons(1).length, 0);
  assert.match(legacyFiles.actions(1).textContent, /历史文件，仅供下载/);
  assert.equal(new URL(legacyFiles.actions(1).children.find(node => node.tag === 'a').href).searchParams.get('file'), catalogOld.file);
  await legacyFiles.context.install(catalogOld);
  await legacyFiles.context.checkUpdate(catalogOld);
  await legacyFiles.context.applyUpdate(catalogOld);
  assert.equal(legacyFileCalls.length, 0, 'ID-only catalog APIs cannot select a historical file');
  await legacyFiles.context.install(catalogNew);
  assert.equal(legacyFileCalls[0][0], 'begin');
  fileLegacy.management.getAll = cb => cb([{ id: ordinary.id, type: 'extension', version: '0.8', enabled: true }]);
  await legacyFiles.context.refresh();
  assert.match(legacyFiles.nodes['#packages'].children[1].children[3].textContent, /本包较新，仅供下载/);
  assert.equal(legacyFiles.buttons(1).length, 0);

  // Same-ID catalog and signed files must not operate on another channel's installation.
  const mixedSigned = { ...latest, isLatest: false };
  const mixedOrdinary = { ...catalogNew, id: signed.id };
  const mixedApi = signedBrowser();
  mixedApi.chrome.management = { getAll: cb => cb([{ id: signed.id, type: 'extension', version: '0.8', enabled: true }]) };
  mixedApi.chrome.webstorePrivate = { ...fileLegacy.webstorePrivate };
  const mixed = await page(mixedApi.chrome, [mixedOrdinary, mixedSigned]);
  assert.equal(mixed.buttons(0)[0].textContent, '准备升级');
  assert.equal(mixed.buttons(1).length, 0);
  assert.match(mixed.nodes['#packages'].children[1].children[3].textContent, /其他通道安装/);
  await mixed.context.install(mixedSigned);
  await mixed.context.updateSigned(mixedSigned);
  await mixed.context.uninstall(mixedSigned);
  assert.equal(mixedApi.calls.filter(([method]) => ['install', 'update', 'uninstall'].includes(method)).length, 0);
  const signedOwnerApi = signedBrowser({ initialStatus: { extensionId: signed.id, state: 'installed', version: '0.8' }, supportUpdate: true });
  signedOwnerApi.chrome.management = mixedApi.chrome.management;
  signedOwnerApi.chrome.webstorePrivate = mixedApi.chrome.webstorePrivate;
  const signedOwner = await page(signedOwnerApi.chrome, [mixedOrdinary, mixedSigned]);
  assert.equal(signedOwner.buttons(0).length, 0);
  assert.equal(signedOwner.buttons(1)[0].textContent, '升级');
  const before = legacyFileCalls.length;
  await signedOwner.context.install(mixedOrdinary);
  await signedOwner.context.checkUpdate(mixedOrdinary);
  await signedOwner.context.applyUpdate(mixedOrdinary);
  await signedOwner.context.uninstall(mixedOrdinary);
  assert.equal(legacyFileCalls.length, before);

  // Signed progress uses its own namespace and leaves the final callback in
  // charge of success. Control timers so the tests exercise the in-flight path.
  for (const outcome of ['success', 'cancel', 'query-error', 'lan-http']) {
    const fixture = signedBrowser();
    let finish;
    const nativeInstall = fixture.chrome.nomadSignedExtensions.install;
    fixture.chrome.nomadSignedExtensions.install = (details, callback) => {
      fixture.calls.push(['pending-install', details]);
      finish = () => {
        if (outcome === 'cancel') {
          fixture.chrome.runtime.lastError = { message: 'signed_extension_confirmation_cancelled' };
          callback(); delete fixture.chrome.runtime.lastError;
        } else nativeInstall(details, callback);
      };
    };
    const operationId = outcome === 'lan-http' ? '11111111-1111-4111-9111-111111111111' : 'ee58ba18-4da6-4f70-9018-9d5981e0db14';
    let snapshot = { operationId, operation: 'install', extensionId: signed.id,
      stage: 'downloading', receivedBytes: 40, totalBytes: 100 };
    fixture.chrome.nomadSignedExtensions.getOperationProgress = (id, callback) => {
      assert.equal(id, operationId);
      fixture.calls.push(['signed-progress', id]);
      if (outcome === 'query-error') {
        fixture.chrome.runtime.lastError = { message: 'host_unavailable' };
        callback(); delete fixture.chrome.runtime.lastError;
      } else callback({ progress: snapshot });
    };
    fixture.chrome.webstorePrivate = { getOperationProgress() { throw new Error('wrong namespace'); } };
    const progressPage = await page(fixture.chrome, [signed]);
    progressPage.context.window.crypto = outcome === 'lan-http'
      ? { getRandomValues: bytes => bytes.fill(17) } : { randomUUID: () => operationId };
    if (outcome === 'lan-http') progressPage.context.window.location.origin = 'http://192.168.1.10:18731';
    const timers = new Map(); let sequence = 0;
    progressPage.context.setTimeout = fn => { timers.set(++sequence, fn); return sequence; };
    progressPage.context.clearTimeout = id => timers.delete(id);
    async function tick() {
      const [id, fn] = timers.entries().next().value;
      timers.delete(id); await fn();
    }
    const installing = progressPage.context.install(signed);
    const steps = () => ['#step-download', '#step-verify', '#step-install'].map(id => progressPage.nodes[id].dataset.state);
    assert.deepEqual(steps(), ['active', 'pending', 'pending']);
    assert.equal(fixture.calls.find(call => call[0] === 'pending-install')[1].operationId, operationId);
    assert.equal(fixture.calls.filter(call => call[0] === 'signed-progress').length, 0,
      'install starts synchronously before any polling');
    await tick();
    if (outcome === 'query-error') {
      assert.match(progressPage.status(), /浏览器正在取包并校验发布签名/);
      assert.equal(timers.size, 0, 'progress failure does not cancel installation');
      assert.deepEqual(steps(), ['pending', 'pending', 'pending']);
      assert.equal(progressPage.nodes['#install-progress'].dataset.result, 'pending');
      assert.match(progressPage.nodes['#progress-note'].textContent, /host_unavailable.*安装仍在继续/);
    } else {
      assert.match(progressPage.status(), /40%/);
      assert.equal(progressPage.nodes['#download-progress'].hidden, false);
      snapshot = { ...snapshot, receivedBytes: 60 }; delete snapshot.totalBytes;
      await tick();
      assert.match(progressPage.status(), /已接收 60 B/);
      assert.equal(progressPage.nodes['#download-progress'].value, undefined);
      snapshot = { ...snapshot, receivedBytes: 100, totalBytes: 100 };
      await tick();
      assert.match(progressPage.status(), /100%/);
      assert.doesNotMatch(progressPage.status(), /安装成功/);
      assert.deepEqual(steps(), ['active', 'pending', 'pending'], 'download 100% is not install completion');
      // Ignore stale or unrelated snapshots instead of moving another operation's UI.
      for (const wrong of [{ operationId: 'other' }, { extensionId: ordinary.id }, { operation: 'update_check' }]) {
        const previous = snapshot;
        snapshot = { ...snapshot, stage: 'installing', ...wrong }; await tick();
        assert.deepEqual(steps(), ['active', 'pending', 'pending']);
        snapshot = previous;
      }
      for (const stage of ['verifying', 'awaiting_user_confirmation', 'installing', 'committing', 'rolling_back', 'completed']) {
        snapshot = { ...snapshot, stage }; await tick();
        assert.equal(progressPage.nodes['#status'].dataset.stage, stage);
        assert.equal(progressPage.nodes['#download-progress'].hidden, true);
        assert.doesNotMatch(progressPage.status(), /安装成功/);
        assert.deepEqual(steps(), stage === 'verifying' ? ['done', 'active', 'pending'] : ['done', 'done', 'active']);
        if (stage === 'awaiting_user_confirmation') assert.match(progressPage.nodes['#progress-note'].textContent, /等待浏览器权限确认/);
      }
    }
    finish(); await installing;
    assert.equal(timers.size, 0);
    assert.equal(progressPage.nodes['#download-progress'].hidden, true);
    assert.equal(progressPage.nodes['#status'].dataset.stage, undefined);
    assert.match(progressPage.status(), outcome === 'cancel' ? /已取消/ : /安装成功/);
    assert.deepEqual(steps(), outcome === 'cancel' ? ['done', 'done', 'cancelled'] : ['done', 'done', 'done']);
    assert.equal(progressPage.nodes['#install-progress'].dataset.result, outcome === 'cancel' ? 'cancelled' : 'success');
  }

  const disabled = await page(signedBrowser({ initialStatus: {
    extensionId: signed.id, state: 'disabled', version: signed.version,
  } }).chrome, [signed]);
  assert.match(disabled.nodes['#packages'].children[0].children[3].textContent, /已停用/);
  assert.equal(disabled.buttons(0)[0].textContent, '卸载');

  for (const [reply, expected] of [
    [{ extensionId: ordinary.id, state: 'installed' }, /插件 ID 不一致/],
    [{ extensionId: signed.id, state: 'unknown' }, /未知安装状态/],
    [{ extensionId: signed.id, state: 'installed', version: 42 }, /version 字段类型无效/],
  ]) {
    const malformed = await page(signedBrowser({ initialStatus: reply }).chrome, [signed]);
    assert.equal(malformed.buttons(0).length, 0);
    assert.match(malformed.nodes['#packages'].children[0].children[3].textContent, expected);
  }
  for (const postStatus of [{ product: 'different-product' }, { version: '2.0' }]) {
    const mismatch = await page(signedBrowser({ postStatus }).chrome, [signed]);
    await mismatch.context.install(signed);
    assert.match(mismatch.status(), /安装状态未确认/);
    assert.doesNotMatch(mismatch.status(), /安装成功/);
  }

  const mobileBrowser = signedBrowser();
  const mobile = await page(mobileBrowser.chrome, [signed], 'Mozilla/5.0 Android');
  assert.equal(mobile.requests[0], '/api/catalog?platform=android&all=1');
  await mobile.context.install(signed);
  assert.equal(new URL(mobileBrowser.calls.find(call => call[0] === 'install')[1].packageUrl).searchParams.get('platform'), 'android');

  const iosItem = { ...signed, platforms: ['ios'] };
  for (const [agent, touches] of [['Mozilla/5.0 (iPhone)', 0], ['Mozilla/5.0 (iPad)', 0],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15)', 5]]) {
    const fixture = signedBrowser();
    const iosPage = await page(fixture.chrome, [iosItem], agent, touches);
    assert.equal(iosPage.requests[0], '/api/catalog?platform=ios&all=1');
    assert.equal(iosPage.buttons(0)[0].textContent, '安装');
    assert.equal(iosPage.nodes['#packages'].children[0].children[0].children[1].textContent, '平台提示：iOS');
    await iosPage.context.install(iosItem);
    assert.equal(new URL(fixture.calls.find(call => call[0] === 'install')[1].packageUrl).searchParams.get('platform'), 'ios');
    assert.equal(iosPage.status(), '安装成功。');
  }
  const iosOnDesktop = await page(signedBrowser().chrome, [iosItem], 'Macintosh');
  assert.equal(iosOnDesktop.actions(0), undefined, 'iOS-only packages are hidden on desktop');
  assert.match(iosOnDesktop.nodes['#packages'].children[0].children[0].textContent, /当前平台（(?:桌面|Desktop)）没有匹配的插件/);

  // UA filtering precedes status queries and keeps every compatible file/version.
  const platformItems = [
    { ...signed, id: 'c'.repeat(32), file: 'desktop.crx', platforms: ['desktop'] },
    { ...signed, id: 'd'.repeat(32), file: 'android.crx', platforms: ['android'] },
    { ...signed, id: 'e'.repeat(32), file: 'ios.crx', platforms: ['ios'] },
    { ...signed, file: 'generic.crx' },
    { ...signed, id: 'f'.repeat(32), file: 'shared.crx', platforms: ['desktop', 'android'] },
    { ...signed, id: 'f'.repeat(32), file: 'shared-old.crx', version: '0.9', platforms: ['desktop', 'android'] },
    { ...signed, file: 'empty-platforms.crx', platforms: [] },
    { ...signed, file: 'invalid-platforms.crx', platforms: 'desktop' },
    { ...signed, file: 'unknown-platforms.crx', platforms: ['watchos'] },
    { ...signed, file: 'missing-platforms.crx', platforms: undefined },
  ];
  for (const [agent, touches, expectedPlatform, expectedFiles] of [
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)', 0, 'desktop', ['desktop.crx', 'generic.crx', 'shared.crx', 'shared-old.crx']],
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 0, 'desktop', ['desktop.crx', 'generic.crx', 'shared.crx', 'shared-old.crx']],
    ['Mozilla/5.0 (X11; Linux x86_64)', 0, 'desktop', ['desktop.crx', 'generic.crx', 'shared.crx', 'shared-old.crx']],
    ['Mozilla/5.0 (Linux; Android 14)', 5, 'android', ['android.crx', 'generic.crx', 'shared.crx', 'shared-old.crx']],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_0)', 5, 'ios', ['ios.crx', 'generic.crx']],
    ['Mozilla/5.0 (iPod touch; CPU iPhone OS 18_0)', 5, 'ios', ['ios.crx', 'generic.crx']],
    ['Mozilla/5.0 (iPad; CPU OS 18_0)', 5, 'ios', ['ios.crx', 'generic.crx']],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15)', 5, 'ios', ['ios.crx', 'generic.crx']],
  ]) {
    const queries = [];
    const api = { runtime: {}, nomadSignedExtensions: {
      install() {}, uninstall() {},
      getStatus(id, cb) { queries.push(id); cb({ extensionId: id, state: 'absent' }); },
    } };
    const filtered = await page(api, platformItems, agent, touches);
    const actual = filtered.nodes['#packages'].children.map(row => row.children[0].children[0].textContent);
    assert.equal(actual.join(','), expectedFiles.join(','));
    assert.equal(filtered.requests[0], `/api/catalog?platform=${expectedPlatform}&all=1`);
    const expectedIds = new Set(platformItems.filter(item => expectedFiles.includes(item.file)).map(item => item.id));
    assert.equal([...new Set(queries)].sort().join(','), [...expectedIds].sort().join(','));
    assert.equal(queries.length, expectedIds.size, 'hidden platforms do not trigger status lookups and same-ID versions share a lookup');
    assert.match(filtered.status(), new RegExp(`已显示 ${expectedFiles.length} 个 CRX 文件`));
    assert.match(filtered.status(), /已隐藏/);
  }
  const noPackages = await page({}, []);
  assert.match(noPackages.nodes['#packages'].children[0].children[0].textContent, /目录中没有有效的 CRX3/);
  const allHidden = await page({}, [{ ...signed, platforms: ['android'] }], 'Macintosh');
  assert.match(allHidden.status(), /当前平台：(?:桌面|Desktop).*已显示 0 个 CRX.*已隐藏 1/);
  assert.equal(allHidden.actions(0), undefined, 'filtered empty state has no install/download actions');
  const sameIdDesktop = { ...signed, file: 'same-id-desktop.crx', platforms: ['desktop'], isLatest: false };
  const sameIdIos = { ...signed, file: 'same-id-ios.crx', version: '2.0', platforms: ['ios'], isLatest: true };
  const exactCalls = [];
  let exactInventory = [];
  const exactBrowser = { ...fileLegacy, management: { getAll: cb => cb(exactInventory) }, webstorePrivate: {
    ...fileLegacy.webstorePrivate,
    getCatalogCapabilities: cb => cb({ packageSelection: true }),
    beginInstallWithManifest3(details, cb) { exactCalls.push(details); cb(''); },
    completeInstall(id, cb) { exactInventory = [{ id, type: 'extension', version: '0.9', enabled: true }]; cb(); },
  } };
  const sameIdOld = { ...sameIdDesktop, version: '0.9', file: 'same-id-desktop-old.crx', sha256: '2'.repeat(64) };
  const exactPage = await page(exactBrowser, [sameIdIos, sameIdDesktop, sameIdOld]);
  assert.equal(exactPage.buttons(1)[0].textContent, '安装');
  await exactPage.context.install(sameIdOld);
  assert.equal(exactCalls[0].catalogPackage.file, sameIdOld.file);
  assert.equal(exactCalls[0].catalogPackage.sha256, sameIdOld.sha256);
  assert.equal(exactPage.buttons(0)[0].textContent, '准备升级');
  assert.equal(exactPage.buttons(1).length, 0);
  await exactPage.context.install(sameIdOld);
  assert.equal(exactCalls.length, 1);
  const platformVariantBrowser = signedBrowser();
  const platformVariants = await page(platformVariantBrowser.chrome, [sameIdIos, sameIdDesktop], 'Macintosh');
  assert.equal(platformVariants.nodes['#packages'].children.length, 1);
  assert.equal(platformVariants.nodes['#packages'].children[0].children[0].children[0].textContent, sameIdDesktop.file);
  assert.doesNotMatch(platformVariants.nodes['#packages'].children[0].children[0].children[2].textContent, /默认安装包/,
    'filtering must not redefine the backend ID-only default to a different platform file');
  await platformVariants.context.install(sameIdDesktop);
  assert.equal(new URL(platformVariantBrowser.calls.find(call => call[0] === 'install')[1].packageUrl).searchParams.get('file'), sameIdDesktop.file);

  const legacyCalls = [];
  const legacy = { runtime: {}, management: { getAll: cb => cb([]) }, webstorePrivate: {
    beginInstallWithManifest3(details, cb) { legacyCalls.push(['begin', details]); cb(''); },
    completeInstall(id, cb) { legacyCalls.push(['complete', id]); cb(); },
  } };
  const local = await page(legacy, [ordinary]);
  assert.equal(local.buttons(0)[0].textContent, '安装', 'local install does not require optional update APIs');
  const localPending = local.context.install(ordinary);
  assert.equal(legacyCalls[0][0], 'begin');
  await localPending;
  assert.equal(legacyCalls[1][0], 'complete');
  assert.equal(local.status(), '安装成功。');

  // The catalog route stops beginInstall polling before completeInstall, and
  // update_check finishes only package preparation, not the installation step.
  const catalogItem = { ...ordinary };
  let beginCallback, completeCallback, checkCallback, applyCallback;
  let managed = [], stage = 'downloading', operation = 'install';
  const catalogCalls = [];
  const catalogBrowser = { runtime: {}, management: { getAll: cb => cb(managed) }, webstorePrivate: {
    beginInstallWithManifest3(details, cb) { catalogCalls.push(['begin', details]); beginCallback = cb; },
    completeInstall(id, cb) { catalogCalls.push(['complete', id]); completeCallback = cb; },
    checkUpdate(id, options, cb) { catalogCalls.push(['check', id, options]); checkCallback = cb; },
    applyUpdate(id, cb) { catalogCalls.push(['apply', id]); applyCallback = cb; },
    getOperationProgress(id, cb) { cb({ progress: { operationId: id, operation,
      extensionId: catalogItem.id, stage, receivedBytes: 25, totalBytes: 100 } }); },
  } };
  const catalogPage = await page(catalogBrowser, [catalogItem]);
  let uuid = 0, timerSequence = 0;
  const catalogTimers = new Map();
  catalogPage.context.window.crypto = { randomUUID: () => `eeeeeeee-eeee-4eee-8eee-${String(++uuid).padStart(12, '0')}` };
  catalogPage.context.setTimeout = fn => { catalogTimers.set(++timerSequence, fn); return timerSequence; };
  catalogPage.context.clearTimeout = id => catalogTimers.delete(id);
  async function catalogTick() {
    const [id, fn] = catalogTimers.entries().next().value;
    catalogTimers.delete(id); await fn();
  }
  const installCatalog = catalogPage.context.install(catalogItem);
  assert.equal(catalogCalls[0][0], 'begin', 'catalog install preserves the synchronous user click');
  await catalogTick(); assert.match(catalogPage.status(), /25%/);
  stage = 'verifying'; await catalogTick();
  assert.equal(catalogPage.nodes['#step-verify'].dataset.state, 'active');
  stage = 'awaiting_user_confirmation'; await catalogTick();
  assert.match(catalogPage.status(), /权限窗口确认/);
  beginCallback(''); await settle();
  assert.equal(catalogCalls[1][0], 'complete');
  assert.equal(catalogTimers.size, 0, 'beginInstall task is finished before completeInstall starts');
  assert.equal(catalogPage.nodes['#step-install'].dataset.state, 'active');
  assert.doesNotMatch(catalogPage.status(), /安装成功/);
  managed = [{ id: catalogItem.id, type: 'extension', version: catalogItem.version, enabled: true }];
  completeCallback(); await installCatalog;
  assert.equal(catalogPage.status(), '安装成功。');

  catalogItem.version = '1.1'; catalogItem.sha256 = '2'.repeat(64);
  await catalogPage.context.refresh();
  stage = 'downloading'; operation = 'update_check';
  const prepareCatalog = catalogPage.context.checkUpdate(catalogItem);
  const updateOptions = catalogCalls.find(call => call[0] === 'check')[2];
  assert.notEqual(updateOptions.operationId, catalogCalls[0][1].operationId, 'new update check has a separate operation ID');
  await catalogTick(); assert.match(catalogPage.status(), /25%/);
  stage = 'verifying'; await catalogTick();
  checkCallback({ state: 'ready', version: '1.1' }); await prepareCatalog;
  assert.equal(catalogTimers.size, 0);
  assert.equal(catalogPage.nodes['#step-verify'].dataset.state, 'done');
  assert.equal(catalogPage.nodes['#step-install'].dataset.state, 'pending');
  assert.equal(catalogPage.buttons(0)[0].textContent, '升级');
  const applyCatalog = catalogPage.context.applyUpdate(catalogItem);
  assert.equal(catalogPage.nodes['#step-install'].dataset.state, 'active');
  assert.doesNotMatch(catalogPage.status(), /升级成功/);
  managed[0].version = '1.1'; applyCallback(true); await applyCatalog;
  assert.equal(catalogPage.status(), '升级成功。');
  assert.equal(catalogPage.nodes['#step-install'].dataset.state, 'done');

  // A failed refresh must not leave stale actionable buttons behind.
  const recoveryBrowser = signedBrowser();
  const recovery = await page(recoveryBrowser.chrome);
  const originalFetch = recovery.context.fetch;
  recovery.context.fetch = async () => { throw new Error('service offline'); };
  assert.equal(await recovery.context.refresh(), false);
  assert.match(recovery.status(), /读取目录失败/);
  assert.equal(recovery.buttons(0).length, 0);
  await recovery.context.install(signed);
  assert.equal(recoveryBrowser.calls.filter(call => call[0] === 'install').length, 0);
  recovery.context.fetch = originalFetch;
  await recovery.context.refresh();
  assert.equal(recovery.buttons(0)[0].textContent, '安装');

  // Refresh cannot unlock the UI during an unresolved native installation.
  let confirm;
  recoveryBrowser.chrome.nomadSignedExtensions.install = (details, callback) => { confirm = callback; };
  const inFlight = recovery.context.install(signed);
  const requestCount = recovery.requests.length;
  assert.equal(await recovery.context.refresh(), false);
  assert.equal(recovery.requests.length, requestCount);
  assert.equal(recovery.buttons(0)[0].disabled, true);
  recoveryBrowser.chrome.runtime.lastError = { message: 'signed_extension_confirmation_cancelled' };
  confirm();
  delete recoveryBrowser.chrome.runtime.lastError;
  await inFlight;
  assert.equal(recovery.buttons(0)[0].disabled, false);

  // One unavailable API namespace must not disable the independent signed route.
  const partialBrowser = signedBrowser();
  partialBrowser.chrome.webstorePrivate = legacy.webstorePrivate;
  partialBrowser.chrome.management = { getAll() { throw new Error('legacy unavailable'); } };
  const partial = await page(partialBrowser.chrome);
  assert.equal(partial.buttons(0)[0].textContent, '安装');
  assert.equal(partial.buttons(1).length, 0);
  partialBrowser.chrome.management = { getAll: callback => callback([{ id: signed.id, type: 'extension', version: '1.0', enabled: true }]) };
  await partial.context.refresh();
  assert.equal(partial.buttons(0).length, 0);
  assert.match(partial.nodes['#packages'].children[0].children[3].textContent, /其他通道安装/);

  const unchangedBrowser = signedBrowser();
  const unchanged = await page(unchangedBrowser.chrome);
  await unchanged.context.install(signed);
  unchangedBrowser.chrome.nomadSignedExtensions.uninstall = (id, callback) => callback();
  await unchanged.context.uninstall(signed);
  assert.match(unchanged.status(), /尚未确认插件已移除/);
  assert.equal(unchanged.buttons(0)[0].textContent, '卸载');

  const context = local.context;
  const adguard = { requirements: { responseStageRules: 5 } };
  assert.match(context.installErrorMessage(new Error('dnr_package_invalid'), adguard),
    /5 条默认启用规则需要“响应头匹配”，但不能仅凭此断定失败原因/);
  assert.match(context.installErrorMessage(new Error('dnr_kernel_capability_unavailable'), adguard), /内核缺少/);
  assert.match(context.installErrorMessage(new Error('dnr_package_invalid'), ordinary), /具体原因尚未确认/);
  assert.match(context.installErrorMessage(new Error('signed_extension_restart_required'), ordinary),
    /完全退出并重新启动浏览器/);
  assert.equal(context.installErrorMessage(new Error('user_cancelled'), adguard), '安装已取消，未提交变更，可重新发起。');
  for (const reason of ['cancelled', 'dismissed', 'source_stopped', 'source_changed']) {
    const error = new Error(`Operation ended (signed_extension_confirmation_${reason})`);
    assert.equal(context.installErrorOutcome(error), 'cancelled');
    assert.match(context.installErrorMessage(error, ordinary, '升级'), /升级已取消/);
  }
  const timeout = new Error('Confirmation expired (signed_extension_confirmation_timed_out)');
  assert.equal(context.installErrorOutcome(timeout), 'timed_out');
  assert.match(context.installErrorMessage(timeout, ordinary, '升级'), /等待确认超时/);
  context.finishInstallError(timeout);
  assert.equal(local.nodes['#install-progress'].dataset.reason, 'timed_out');
  assert.match(local.nodes['#progress-note'].textContent, /尚未提交/);
  assert.equal(context.formatBytes(841), '841 B');
  assert.equal(context.formatBytes(850944), '831 KB');
  assert.equal(context.formatBytes(undefined), '—');

  // Runtime links show the LAN and active tunnel.
  const links = element();
  context.document.querySelector = id => id === '#service-status' ? links : local.nodes[id];
  let runtime = { lanUrl: 'http://192.168.1.10:18731/',
    tunnel: { state: 'starting', publicUrl: 'https://stale.example/' } };
  context.fetch = async () => ({ ok: true, json: async () => runtime });
  const linkTimers = new Map(); let nextTimer = 0;
  context.setTimeout = fn => { linkTimers.set(++nextTimer, fn); return nextTimer; };
  context.clearTimeout = id => linkTimers.delete(id);
  const addresses = () => links.children.filter(item => item.tag === 'a').map(item => item.href);
  await context.loadRuntime();
  assert.deepEqual(addresses(), [runtime.lanUrl]);
  assert.ok(links.children.includes('公网隧道正在连接…'));
  runtime.tunnel = { state: 'ready', publicUrl: 'https://active.example/' };
  await context.loadRuntime();
  assert.deepEqual(addresses(), [runtime.lanUrl, runtime.tunnel.publicUrl]);
  runtime.tunnel = { state: 'failed', publicUrl: 'https://active.example/' };
  await context.loadRuntime();
  assert.deepEqual(addresses(), [runtime.lanUrl]);
  runtime.lanUrl = 'javascript:alert(1)';
  await context.loadRuntime();
  assert.deepEqual(addresses(), []);
  console.log('PASS: signed installation and optional upgrade bridge contract, catalog updates, scoped byte progress, fallback, cancellation and receipts');
})().catch(error => { console.error(error); process.exitCode = 1; });
