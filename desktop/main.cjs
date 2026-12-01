const { app, BrowserWindow, Menu, Tray, Notification, nativeImage, nativeTheme, dialog, shell, session, ipcMain, screen } = require('electron');
const { homedir } = require('node:os');
const { join, isAbsolute, resolve } = require('node:path');
const { lstatSync, statSync, readFileSync, writeFileSync } = require('node:fs');
const { fetchLoopback, resolveDesktopHome, desktopEnvironment, loginShellPath, prepareDesktopHome, connectOrStartService, claimServiceHome, stopBackgroundService, stopBackgroundServiceIfIdle, readRuntimeBuild, RuntimeShutdownTimeout, allowedNavigation, readDesktopAppearance, writeDesktopAppearance, readDesktopPreferences, writeDesktopPreference, desktopCliStatus, installDesktopCli, backgroundLaunchArgument, loginStartupPaused, setLoginStartupPaused, registerMacLoginStartup } = require('./runtime.cjs');
const { createUpdateController } = require('./updates.cjs');
const { createLocalUpdate } = require('./local-update.cjs');
const { createPublicMacUpdate } = require('./public-mac-update.cjs');
const desktopSignInScheme = 'mandala-desktop';
const desktopSignInReturn = desktopSignInScheme + '://sign-in/complete';
let window, petWindow, petPosition, tray, service, confirming = false, stopping = false, finished = false, discardUnsaved = false;
let homeError;
let backgroundOnly = app.isPackaged && process.argv.includes(backgroundLaunchArgument);
let browserSignInStarted = false;
const home = resolveDesktopHome();
// Chromium cookies/preferences are separate from platform data and survive installer replacement.
try { prepareDesktopHome(home); app.setPath('userData', join(home, 'desktop-browser')); } catch (error) { homeError = error; }
app.setName('Mandala');
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', (_event, args) => {
    if (args?.includes(backgroundLaunchArgument)) return;
    const protocolUrl = args?.find(arg => /^mandala-desktop:/i.test(arg));
    if (protocolUrl && (protocolUrl !== desktopSignInReturn || (window && !browserSignInStarted))) return;
    backgroundOnly = false;
    showMainWindow();
  });
  app.on('open-url', (event, url) => {
    if (url !== desktopSignInReturn) return;
    event.preventDefault();
    backgroundOnly = false;
    if (browserSignInStarted) showMainWindow();
  });
  app.on('activate', () => window?.show());
  app.on('window-all-closed', () => {});
  app.on('will-quit', () => tray?.destroy());
  app.on('before-quit', event => {
    if (finished) return;
    event.preventDefault();
    if (confirming || stopping) return;
    setImmediate(quit);
  });
  app.whenReady().then(start).catch(async error => {
    if (finished) return;
    const report = !stopping; stopping = true;
    if (report) {
      if (backgroundOnly) console.error('Mandala background startup failed', error.message);
      else dialog.showErrorBox('Mandala could not start', error.message);
    }
    finished = true; app.quit();
  });
}
function showMainWindow() {
  if (stopping || finished || !window || window.isDestroyed()) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}
function quit() {
  if (stopping) return;
  finished = true; app.quit();
}
async function stopRuntime() {
  if (confirming || stopping || !service) return;
  confirming = true;
  const answer = await dialog.showMessageBox({ type: 'question', title: 'Stop runtime and quit?', message: 'This stops local tasks, terminals and this computer’s connection. Automatic startup stays paused until you open Mandala again.', buttons: ['Keep running', 'Stop runtime and quit'], defaultId: 0, cancelId: 0 });
  confirming = false;
  if (answer.response !== 1 || finished) return;
  stopping = true;
  try {
    setLoginStartupPaused(home, true);
    await stopBackgroundService(service);
  }
  catch (error) { stopping = false; dialog.showErrorBox('Runtime shutdown incomplete', error.message); return; }
  stopping = false; quit();
}

function upgradeCopy() {
  return app.getLocale?.().startsWith('zh') ? {
    pending: '后台升级待完成',
    unknown: '无法确认旧版后台是否空闲。切换会停止当前的本地任务和终端。',
    busy: '后台仍有任务、终端或其他工作。可以继续使用，等工作结束后重新打开 Mandala 完成升级。',
    unresolved: '有旧任务的执行结果仍未确认，无法判断后台能否安全退出。Mandala 保留原有记录，不会自动重发。可继续使用当前版本。',
    timeout: '旧后台仍在退出。请稍候重试。',
    later: '稍后', switch: '切换到新版', keepWorking: '继续使用', retry: '重试', quit: '退出',
  } : {
    pending: 'Runtime upgrade pending',
    unknown: 'Mandala cannot confirm that the previous runtime is idle. Switching stops its local tasks and terminals.',
    busy: 'The previous runtime still has active work. Keep working and reopen Mandala after it finishes to complete the upgrade.',
    unresolved: 'Earlier work has no confirmed outcome, so Mandala cannot verify a safe restart. The records stay intact and will not be resent automatically. You can keep using your current version.',
    timeout: 'The previous runtime is still shutting down. Wait a moment, then try again.',
    later: 'Later', switch: 'Switch to New Version', keepWorking: 'Keep Working', retry: 'Try Again', quit: 'Quit',
  };
}

async function connectDesktopRuntime(options, copy) {
  let confirmedSecret;
  const confirmLegacy = async previous => {
    if (previous.record.secret === confirmedSecret) return true;
    const { response } = await dialog.showMessageBox({
      type: 'warning', message: copy.pending, detail: copy.unknown,
      buttons: [copy.later, copy.switch], defaultId: 0, cancelId: 0, noLink: true,
    });
    if (response !== 1 || finished) return false;
    confirmedSecret = previous.record.secret;
    return true;
  };
  while (!finished) {
    try {
      const connected = await connectOrStartService({ ...options, confirmLegacy });
      if (finished || connected.upgradePending !== 'busy') return connected;
      const { response } = await dialog.showMessageBox({
        type: 'info', message: copy.pending, detail: connected.upgradePendingReason === 'unresolved-native' ? copy.unresolved : copy.busy,
        buttons: [copy.keepWorking, copy.retry], defaultId: 0, cancelId: 0, noLink: true,
      });
      if (response !== 1) return connected;
    } catch (error) {
      if (!(error instanceof RuntimeShutdownTimeout) || finished) throw error;
      const { response } = await dialog.showMessageBox({
        type: 'warning', message: copy.pending, detail: copy.timeout,
        buttons: [copy.quit, copy.retry], defaultId: 1, cancelId: 0, noLink: true,
      });
      if (response !== 1) { quit(); return; }
    }
  }
}

function registerLoginStartup() {
  if (!app.isPackaged || process.env.MANDALA_HOME !== undefined || process.env.OPEN_MANA_HOME !== undefined) return;
  if (process.platform === 'darwin') {
    if (!process.execPath.startsWith('/Volumes/') && !process.execPath.includes('/AppTranslocation/')) {
      registerMacLoginStartup(process.execPath);
    }
  } else if (process.platform === 'win32') {
    // Electron parses the lookup path as a command line.
    const settings = { path: '"' + process.execPath + '"', args: [backgroundLaunchArgument], name: 'Mandala' };
    const { launchItems } = app.getLoginItemSettings(settings);
    if (!launchItems.some(item => item.name === settings.name && item.scope === 'user' && item.args.length === 1 && item.args[0] === backgroundLaunchArgument)) {
      app.setLoginItemSettings({ ...settings, openAtLogin: true });
    }
  }
}

async function start() {
  if (stopping || finished) return;
  if (homeError) throw homeError;
  if (backgroundOnly) {
    if (loginStartupPaused(home)) return quit();
    app.dock?.hide();
  }
  const runtime = app.isPackaged ? join(process.resourcesPath, 'runtime') : join(__dirname, '..', '.runtime');
  const env = desktopEnvironment({ home, runtime, loginPath: await loginShellPath() });
  if (stopping || finished) return;
  const gatewayHome=join(home,'account-gateway'); prepareDesktopHome(gatewayHome);
  const build = readRuntimeBuild(runtime);
  if (app.isPackaged && !build) throw Error('The installed Mandala build information is missing or invalid.');
  const upgrade = upgradeCopy();
  const options = { home:gatewayHome, build, node: join(runtime, 'bin', process.platform === 'win32' ? 'node.exe' : 'node'), entry: join(runtime, 'server', 'account-desktop-main.mjs'), cwd: runtime, env: { ...env, MANDALA_DESKTOP_LOGIN_START: backgroundOnly ? '1' : '0' } };
  if (backgroundOnly) {
    service = await connectOrStartService(options);
    if (backgroundOnly) return quit();
  } else {
    service = await connectDesktopRuntime(options, upgrade);
  }
  if (stopping || finished || !service) return;
  app.dock?.show();
  setLoginStartupPaused(home, false);
  try { registerLoginStartup(); }
  catch (error) { console.error('Mandala could not register startup at login', error.message); }
  const bootstrapResponse=await fetchLoopback(service.origin+'/auth/desktop/bootstrap',{signal:AbortSignal.timeout(10000),headers:{'X-Mandala-Launcher':service.setupToken}});
  if(!bootstrapResponse.ok)throw Error('Could not verify desktop account');
  const bootstrap=await bootstrapResponse.json(), profileHome=bootstrap.home;
  const partition='persist:mandala-account-'+bootstrap.partition, browserSession=session.fromPartition(partition);
  if(bootstrap.token)await browserSession.cookies.set({url:service.origin,name:'mandala_desktop',value:bootstrap.token,path:'/',httpOnly:true,sameSite:'strict'});
  if (service.setupToken) await browserSession.cookies.set({ url: service.origin, name: 'mandala_setup', value: service.setupToken, path: '/auth', httpOnly: true, sameSite: 'strict' });
  if (stopping || finished) return;
  const trustedMicrophoneFrame = (contents, details) => {
    if (!window || contents !== window.webContents || details?.isMainFrame !== true) return false;
    try { return new URL(details.requestingUrl).origin === service.origin && new URL(contents.mainFrame.url).origin === service.origin; } catch { return false; }
  };
  browserSession.setPermissionRequestHandler((contents, permission, callback, details) => callback(permission === 'media' && trustedMicrophoneFrame(contents, details) && details.mediaTypes?.length === 1 && details.mediaTypes[0] === 'audio'));
  browserSession.setPermissionCheckHandler((contents, permission, _origin, details) => permission === 'media' && trustedMicrophoneFrame(contents, details) && details.mediaType === 'audio');
  const libraryViewPath = /^\/api\/v2\/library-sections\/[A-Za-z0-9_.%:-]+\/files\/[A-Za-z0-9._-]+\/view\.html$/;
  // HTML readers have a server-enforced opaque sandbox. Keep app scripts local elsewhere.
  browserSession.webRequest.onHeadersReceived({ urls: [service.origin + '/*'] }, (details, callback) => {
    const pathname = new URL(details.url).pathname;
    const preview = /^\/api\/conversations\/[a-zA-Z0-9_-]+\/(?:local-file|workspace-file)\/preview$/.test(pathname) || libraryViewPath.test(pathname);
    const policy = Object.entries(details.responseHeaders ?? {}).find(([key]) => key.toLowerCase() === 'content-security-policy')?.[1];
    if (preview && policy?.some(value => value.startsWith('sandbox allow-scripts;'))) return callback({ responseHeaders: details.responseHeaders });
    const headers = Object.fromEntries(Object.entries(details.responseHeaders ?? {}).filter(([key]) => key.toLowerCase() !== 'content-security-policy'));
    callback({ responseHeaders: { ...headers, 'Content-Security-Policy': ["default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://lh1.googleusercontent.com https://lh2.googleusercontent.com https://lh3.googleusercontent.com https://lh4.googleusercontent.com https://lh5.googleusercontent.com https://lh6.googleusercontent.com https://avatars.githubusercontent.com https://clawhub.ai/api/v1/skill-icons/; font-src 'self' data:; connect-src 'self'; worker-src 'self' blob:; frame-src 'self' blob:; object-src 'none'; base-uri 'self'"] } });
  });
  const signingIn = bootstrap.partition === 'signin';
  // The renderer must keep polling for approval while the browser covers the sign-in window.
  window = new BrowserWindow({ width: 1280, height: 860, minWidth: 720, minHeight: 500, title: 'Mandala', show: false, ...(process.platform === 'darwin' ? {titleBarStyle:'hiddenInset',trafficLightPosition:{x:16,y:16}} : {}), webPreferences: { partition, backgroundThrottling: !signingIn, additionalArguments:['--mandala-account-partition='+bootstrap.partition], preload: join(__dirname, 'preload.cjs'), nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true } });
  if (signingIn) {
    const pollUrl = service.origin + '/auth/desktop/poll';
    browserSession.webRequest.onCompleted({ urls: [pollUrl] }, details => {
      if (window.isDestroyed() || details.webContentsId !== window.webContents.id) return;
      if (details.url !== pollUrl || details.method !== 'POST' || details.statusCode !== 200) return;
      showMainWindow();
    });
  }
  let iconMode;
  try { iconMode = JSON.parse(readDesktopAppearance(profileHome) ?? 'null')?.mode; } catch { /* Use the system until a valid appearance is saved. */ }
  const updateAppIcon = () => {
    const dark = iconMode === 'dark' || (iconMode !== 'light' && nativeTheme.shouldUseDarkColors);
    const icon = join(__dirname, dark ? 'icon-dark.png' : 'icon-light.png');
    if (process.platform === 'darwin') app.dock.setIcon(icon);
    else window.setIcon(icon);
  };
  updateAppIcon();
  nativeTheme.on('updated', updateAppIcon);
  app.on('will-quit', () => nativeTheme.removeListener('updated', updateAppIcon));
  window.on('close', event => { if (!finished) { event.preventDefault(); window.hide(); } });
  window.webContents.on('will-prevent-unload', event => {
    if (!finished) return;
    if (discardUnsaved) { event.preventDefault(); return; }
    finished = false; confirming = true;
    void dialog.showMessageBox(window, { type: 'question', title: 'Unsaved settings', message: 'Some settings have not been saved. Local work will keep running if you quit.', buttons: ['Keep editing', 'Quit without saving'], defaultId: 0, cancelId: 0 }).then(answer => {
      confirming = false;
      if (answer.response === 1) { discardUnsaved = true; quit(); }
      else { window.show(); window.focus(); }
    });
  });
  let recoveringRenderer = false;
  window.webContents.on('render-process-gone', (_event, details) => {
    if (finished || stopping || recoveringRenderer) return;
    console.error('Mandala renderer exited', {reason:details.reason,exitCode:details.exitCode});
    recoveringRenderer = true;
    void dialog.showMessageBox(window, {type:'warning',title:'Mandala display stopped',message:'The display stopped. Local work continues in the background.',detail:'Reload to reconnect and check current tasks and run history. Reloading does not resend requests.',buttons:['Later','Reload display'],defaultId:1,cancelId:0}).then(answer => {
      if (answer.response === 1 && !finished && !window.isDestroyed()) window.webContents.reload();
    }).finally(() => { recoveringRenderer = false; });
  });
  window.webContents.on('will-navigate', (event, url) => { if (!allowedNavigation(url, service.origin)) event.preventDefault(); });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  ipcMain.handle('mandala:account-restart', async event => {
    if(event.sender!==window.webContents||event.senderFrame!==window.webContents.mainFrame||!allowedNavigation(event.senderFrame?.url??'',service.origin))throw Error('Untrusted account request');
    if (!stopping && !finished) { app.relaunch(); app.exit(0); }
  });
  ipcMain.on('mandala:directory-path', (event, path) => {
    if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame || !allowedNavigation(event.senderFrame?.url ?? '', service.origin)) {
      event.returnValue = { ok: false, error: 'Untrusted file request' }; return;
    }
    try {
      if (typeof path !== 'string' || !isAbsolute(path)) throw Error('Invalid selected file');
      event.returnValue = { ok: true, value: statSync(path).isDirectory() ? path : null };
    } catch { event.returnValue = { ok: false, error: 'Unable to read the selected file. Select it again.' }; }
  });
  ipcMain.on('mandala:appearance', (event, request) => {
    if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame || !allowedNavigation(event.senderFrame?.url ?? '', service.origin)) {
      event.returnValue = { ok: false, error: 'Untrusted appearance request' }; return;
    }
    try {
      if (request?.action === 'read') event.returnValue = { ok: true, value: readDesktopAppearance(profileHome) };
      else if (request?.action === 'write') { writeDesktopAppearance(profileHome, request.value); iconMode = JSON.parse(request.value).mode; updateAppIcon(); event.returnValue = { ok: true }; }
      else throw Error('Invalid appearance request');
    } catch { event.returnValue = { ok: false, error: 'Could not access desktop appearance storage' }; }
  });
  ipcMain.on('mandala:preferences', (event, request) => {
    if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame || !allowedNavigation(event.senderFrame?.url ?? '', service.origin)) {
      event.returnValue = { ok: false, error: 'Untrusted preferences request' }; return;
    }
    try {
      if (request?.action === 'read') event.returnValue = { ok: true, value: readDesktopPreferences(profileHome) };
      else if (request?.action === 'write') { writeDesktopPreference(profileHome, request.key, request.value); event.returnValue = { ok: true }; }
      else throw Error('Invalid preferences request');
    } catch { event.returnValue = { ok: false, error: 'Could not access desktop preferences' }; }
  });
  ipcMain.handle('mandala:cli', async (event, request) => {
    if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame || !allowedNavigation(event.senderFrame?.url ?? '', service.origin)) return { ok: false, error: 'Untrusted command registration request' };
    try {
      if (!request || typeof request !== 'object' || Array.isArray(request) || Object.keys(request).length !== 1 || !['status', 'install'].includes(request.action)) throw Error('Invalid command registration request');
      const options = { runtime, home:profileHome, path: await loginShellPath() };
      return { ok: true, value: request.action === 'install' ? installDesktopCli(options) : desktopCliStatus(options) };
    } catch (error) { return { ok: false, error: error.message || 'Could not register the desktop command' }; }
  });
  // The pet's place survives restarts, as long as it is still on a connected screen.
  const petPositionFile = () => join(app.getPath('userData'), 'pet-position.json');
  const readPetPosition = (width, height) => {
    try {
      const value = JSON.parse(readFileSync(petPositionFile(), 'utf8'));
      if (!Number.isInteger(value?.x) || !Number.isInteger(value?.y)) return undefined;
      const visible = screen.getAllDisplays().some(({ workArea }) => value.x >= workArea.x - width / 2 && value.y >= workArea.y - height / 2 && value.x + width / 2 <= workArea.x + workArea.width && value.y + height / 2 <= workArea.y + workArea.height);
      return visible ? { x: value.x, y: value.y } : undefined;
    } catch { return undefined; }
  };
  const savePetPosition = value => { petPosition = value; try { writeFileSync(petPositionFile(), JSON.stringify(value), { mode: 0o600 }); } catch { /* The position is a convenience. */ } };
  // The pet window shows only the Mandala pet; it may open a path in the main window and close itself.
  const trustedFrom = (event, target) => !!target && !target.isDestroyed() && event.sender === target.webContents && event.senderFrame === target.webContents.mainFrame && allowedNavigation(event.senderFrame?.url ?? '', service.origin);
  const showPet = () => {
    if (petWindow && !petWindow.isDestroyed()) { petWindow.showInactive(); return; }
    const { workArea } = screen.getPrimaryDisplay(), width = 200, height = 190;
    petPosition ??= readPetPosition(width, height);
    const start = petPosition ?? { x: workArea.x + workArea.width - width - 24, y: workArea.y + workArea.height - height - 24 };
    petWindow = new BrowserWindow({ width, height, x: start.x, y: start.y, frame: false, transparent: true, backgroundColor: '#00000000', resizable: false, minimizable: false, maximizable: false, fullscreenable: false, skipTaskbar: true, hasShadow: false, alwaysOnTop: true, show: false, title: 'Mandala Pet',
      webPreferences: { partition, additionalArguments:['--mandala-account-partition='+bootstrap.partition], preload: join(__dirname, 'preload.cjs'), nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true } });
    petWindow.setAlwaysOnTop(true, 'floating');
    // Keep Mandala a regular Dock app when the pet joins every macOS Space.
    petWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    // Only the pet takes the mouse; the transparent rest of the window passes clicks to what is underneath.
    petWindow.setIgnoreMouseEvents(true, { forward: true });
    petWindow.on('moved', () => { if (petWindow && !petWindow.isDestroyed()) { const [x, y] = petWindow.getPosition(); petPosition = { x, y }; } });
    petWindow.webContents.on('will-navigate', event => event.preventDefault());
    petWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    petWindow.once('ready-to-show', () => petWindow?.showInactive());
    petWindow.on('closed', () => { petWindow = undefined; if (!finished && window && !window.isDestroyed()) window.webContents.send('mandala:pet-visibility', false); });
    void petWindow.loadURL(service.origin + '/pet');
  };
  ipcMain.on('mandala:pet-input', (event, request) => {
    if (!trustedFrom(event, petWindow) || !request || typeof request !== 'object') return;
    if (request.action === 'interactive' && typeof request.value === 'boolean') petWindow.setIgnoreMouseEvents(!request.value, { forward: true });
    else if (request.action === 'move' && Number.isInteger(request.x) && Number.isInteger(request.y) && Math.abs(request.x) < 100000 && Math.abs(request.y) < 100000) {
      petWindow.setPosition(request.x, request.y); petPosition = { x: request.x, y: request.y };
    } else if (request.action === 'settle') {
      // After a drag, a pet left close to a screen edge settles against it, and its place is kept for next time.
      const bounds = petWindow.getBounds(), { workArea } = screen.getDisplayMatching(bounds), snap = 18;
      let { x, y } = bounds;
      if (Math.abs(x - workArea.x) < snap) x = workArea.x;
      if (Math.abs(workArea.x + workArea.width - (x + bounds.width)) < snap) x = workArea.x + workArea.width - bounds.width;
      if (Math.abs(y - workArea.y) < snap) y = workArea.y;
      if (Math.abs(workArea.y + workArea.height - (y + bounds.height)) < snap) y = workArea.y + workArea.height - bounds.height;
      if (x !== bounds.x || y !== bounds.y) petWindow.setPosition(x, y);
      savePetPosition({ x, y });
    }
  });
  ipcMain.handle('mandala:pet', async (event, request) => {
    const fromMain = trustedFrom(event, window), fromPet = trustedFrom(event, petWindow);
    if (!fromMain && !fromPet) return { ok: false, error: 'Untrusted pet request' };
    try {
      if (!request || typeof request !== 'object' || Array.isArray(request)) throw Error('Invalid pet request');
      if (request.action === 'show' && fromMain) { showPet(); return { ok: true }; }
      if (request.action === 'hide') { if (petWindow && !petWindow.isDestroyed()) petWindow.close(); return { ok: true }; }
      const path = request.path;
      if (request.action === 'open' && typeof path === 'string' && path.length <= 500 && path.startsWith('/') && !path.startsWith('//') && !/[\\\0]/.test(path)) {
        window.show(); window.focus(); window.webContents.send('mandala:navigate', path); return { ok: true };
      }
      throw Error('Invalid pet request');
    } catch (error) { return { ok: false, error: error.message || 'Pet window unavailable' }; }
  });
  ipcMain.on('mandala:open-external', async (event, value) => {
    if (!trustedFrom(event, window) || typeof value !== 'string') return;
    try {
      const url = new URL(value);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return;
      if (url.origin !== service.origin) {
        if (signingIn && app.isPackaged && url.pathname === '/' && /^[A-F0-9]{16}$/.test(url.searchParams.get('device') ?? '') &&
            url.origin === new URL(process.env.MANDALA_ACCOUNT_ORIGIN ?? 'https://account.mandala.pub').origin &&
            app.setAsDefaultProtocolClient(desktopSignInScheme)) {
          url.searchParams.set('returnToApp', '1');
          browserSignInStarted = true;
        }
        await shell.openExternal(url.href);
        return;
      }
      if (!libraryViewPath.test(url.pathname)) return;
      if (!bootstrap.token) throw Error('No desktop account session');
      const response = await fetchLoopback(url.href, {
        method: 'POST', signal: AbortSignal.timeout(10_000),
        headers: { Origin: service.origin, Cookie: 'mandala_desktop=' + bootstrap.token, 'X-Mandala-File-Link': '1' },
      });
      if (!response.ok) throw Error('Library file unavailable');
      const browserUrl = new URL((await response.json()).url);
      if (browserUrl.origin !== url.origin || browserUrl.pathname !== url.pathname || browserUrl.username || browserUrl.password) throw Error('Invalid library file URL');
      await shell.openExternal(browserUrl.href);
    } catch {
      if (typeof value === 'string' && value.startsWith(service.origin + '/api/v2/library-sections/')) {
        dialog.showErrorBox('Mandala', '无法在浏览器中打开此文件。 / Could not open this file in the browser.');
      }
    }
  });
  // Update state is shared by the menu, the settings page and the background schedule.
  const updateStateFile = () => join(app.getPath('userData'), 'update-state.json');
  const showSettings = () => { window.show(); window.focus(); window.webContents.send('mandala:navigate', '/settings/general'); };
  const local = app.isPackaged && process.platform === 'darwin' ? createLocalUpdate({
    installed: resolve(process.resourcesPath, '../..'),
    feed: join(homedir(), '.mandala-local-updates'),
    swap: join(runtime, 'bin', 'swap-app'),
    version: app.getVersion(), arch: process.arch,
  }) : null;
  const zh = app.getLocale?.().startsWith('zh');
  let publicMac = null;
  if (!local && app.isPackaged && process.platform === 'darwin') {
    try {
      publicMac = createPublicMacUpdate({
        installed: resolve(process.resourcesPath, '../..'),
        swap: join(runtime, 'bin', 'swap-app'),
        version: app.getVersion(), arch: process.arch,
        trust: JSON.parse(readFileSync(join(runtime, 'public-update.json'), 'utf8')),
      });
    } catch { /* Unconfigured and earlier public builds keep manual updates. */ }
  }
  const installPublic = async () => {
    if (!publicMac || stopping || confirming || finished) return false;
    confirming = true;
    try {
      const answer = await dialog.showMessageBox(window, {
        type: 'question', message: zh ? '安装更新并重启 Mandala？' : 'Install the update and restart Mandala?',
        detail: zh ? '仅在后台空闲并安全退出后替换应用。项目、对话和设置会保留。' : 'Mandala replaces the app only after the background runtime has safely stopped. Projects, chats and settings are kept.',
        buttons: zh ? ['稍后', '安装并重启'] : ['Later', 'Install and restart'], defaultId: 0, cancelId: 0, noLink: true,
      });
      if (answer.response !== 1 || finished) return false;
      // The existing workspace editors register unload guards. Recheck those
      // immediately before drain, since archive verification can take time.
      const canUnload = () => {
        if (window.isDestroyed() || !allowedNavigation(window.webContents.mainFrame?.url ?? '', service.origin)) return false;
        let checkTimer;
        return Promise.race([
          window.webContents.executeJavaScript("window.dispatchEvent(new Event('beforeunload', {cancelable:true}))", false).catch(() => false),
          new Promise(resolve => { checkTimer = setTimeout(() => resolve(false), 3000); checkTimer.unref?.(); }),
        ]).finally(() => clearTimeout(checkTimer));
      };
      const showSaveWarning = () => dialog.showMessageBox(window, {type:'info',
        message: zh ? '请先保存更改' : 'Save your changes first',
        detail: zh ? '当前版本未替换。保存更改后，再安装更新。' : 'The current app was not replaced. Save your changes, then try the update again.',
        buttons:['OK']});
      if (!await canUnload() || finished) { await showSaveWarning(); return false; }
      stopping = true;
      let inputBlocked = false, unsaved = false;
      const unblockInput = () => {
        if (inputBlocked && !window.isDestroyed() && !finished) window.setEnabled(true);
        inputBlocked = false;
      };
      let drained = false;
      const stillStopped = () => !lstatSync(join(service.home, '.service-home-lock'), {throwIfNoEntry:false}) &&
        !lstatSync(join(service.home, '.desktop-runtime.json'), {throwIfNoEntry:false});
      const relaunch = () => { app.relaunch(); finished = true; app.exit(0); };
      try {
        const result = await publicMac.install(async () => {
          window.setEnabled(false);
          inputBlocked = true;
          if (!await canUnload()) { unsaved = true; return false; }
          drained = await stopBackgroundServiceIfIdle(service) === 'accepted' && stillStopped();
          return drained;
        }, () => {
          if(!stillStopped())return null;
          try{return claimServiceHome(service.home);}
          catch{return null;} // A competing startup or unsafe lease must never be taken over.
        });
        if (result === 'installed') { relaunch(); return true; }
        unblockInput();
        if (unsaved) { await showSaveWarning(); return false; }
        await dialog.showMessageBox(window, { type:'info',
          message: zh ? '更新尚未安装' : 'Update not installed',
          detail: zh ? '当前版本未替换。等后台空闲后，回到设置再试。' : 'The current app was not replaced. Try again from Settings when the runtime is idle.',
          buttons: ['OK'] });
        if (drained) relaunch();
        return false;
      } catch {
        unblockInput();
        await dialog.showMessageBox(window, { type:'warning',
          message: zh ? '无法安装更新' : 'Could not install the update',
          detail: zh ? '无法完成更新验证或安全替换，请稍后重试。' : 'Update verification or safe replacement did not finish. Try again later.',
          buttons: ['OK'] });
        if (drained) relaunch(); // Reconnect using the installed app if preparation failed after a clean stop.
        return false;
      } finally { unblockInput(); stopping = false; }
    } finally { confirming = false; }
  };
  const readyToQuit = async () => {
    const { response } = await dialog.showMessageBox({
      type: 'info', message: zh ? '更新已下载' : 'Update downloaded',
      detail: zh ? '退出并重新打开 Mandala 即可使用新版。后台有活动时，安装会延后。' : 'Quit and reopen Mandala to use the new version. If the runtime is busy, installation will wait.',
      buttons: zh ? ['稍后', '退出以更新'] : ['Later', 'Quit to update'], defaultId: 0, cancelId: 0, noLink: true,
    });
    if (response === 1) quit();
  };
  if (local) app.on('will-quit', event => {
    if (stopping || !local.ready()) return;
    event.preventDefault();
    stopping = true;
    void (async () => {
      try {
        const result = await local.install(async () => await stopBackgroundServiceIfIdle(service) === 'accepted');
        if (result === 'busy') await dialog.showMessageBox({
          type: 'info', message: zh ? '更新已暂缓' : 'Update deferred',
          detail: zh ? '后台仍在工作。等工作结束后，再退出并重新打开 Mandala。' : 'The runtime is still working. Quit and reopen Mandala again after it finishes.',
          buttons: ['OK'],
        });
      } catch {
        await dialog.showMessageBox({
          type: 'warning', message: zh ? '更新安装失败' : 'Could not install update',
          detail: zh ? '可以继续打开当前版本，并在设置中重试。' : 'You can reopen the current version and try again in Settings.',
          buttons: ['OK'],
        });
      } finally { app.exit(0); }
    })();
  });
  const updates = createUpdateController({ version: app.getVersion(), platform: process.platform, arch: process.arch, local, publicMac, installPublic, readyToQuit,
    store: { read: () => JSON.parse(readFileSync(updateStateFile(), 'utf8')), write: value => writeFileSync(updateStateFile(), JSON.stringify(value), { mode: 0o600 }) },
    isActive: () => !stopping && !finished, showMessage: options => dialog.showMessageBox(options), openExternal: url => shell.openExternal(url),
    onChange: value => { if (window && !window.isDestroyed()) window.webContents.send('mandala:update-state', value); },
    notify: update => { if (!Notification.isSupported()) return; const note = new Notification({ title: 'Mandala update available', body: `Mandala ${update.version} is ready to download. Open Settings to see what changed.` }); note.on('click', showSettings); note.show(); } });
  ipcMain.handle('mandala:updates', async (event, request) => {
    if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame || !allowedNavigation(event.senderFrame?.url ?? '', service.origin)) return { ok: false, error: 'Untrusted update request' };
    try {
      if (!request || typeof request !== 'object' || Array.isArray(request)) throw Error('Invalid update request');
      if (request.action === 'state') return { ok: true, value: updates.state() };
      if (request.action === 'check') return { ok: true, value: await updates.check('settings') };
      if (request.action === 'download') { await updates.download(); return { ok: true, value: updates.state() }; }
      if (request.action === 'install') { await updates.install(); return { ok: true, value: updates.state() }; }
      if (request.action === 'auto' && typeof request.value === 'boolean') return { ok: true, value: updates.setAutoCheck(request.value) };
      throw Error('Invalid update request');
    } catch (error) { return { ok: false, error: error.message || 'Could not check for updates' }; }
  });
  const menu = [
    { label: 'Mandala', submenu: [
      { label: 'Show Mandala', click: () => { window.show(); window.focus(); } },
      { label: 'Open data directory', click: () => shell.openPath(profileHome) },
      { label: 'Check for updates…', click: () => { void updates.check('menu'); } },
      { label: 'About Mandala', click: () => dialog.showMessageBox({ title: 'Mandala', message: `Mandala ${app.getVersion()}`, detail: local ? 'Local development build. Download updates in Mandala and quit to apply them.' : 'Local service and native CLI authentication stay on this computer. Availability of in-app updates depends on this release’s signing channel.' }) },
      ...(service.upgradePending ? [{ label: upgrade.pending, click: () => dialog.showMessageBox(window, {
        type: 'info', message: upgrade.pending, detail: service.upgradePending === 'busy' ? service.upgradePendingReason === 'unresolved-native' ? upgrade.unresolved : upgrade.busy : upgrade.unknown,
      }) }] : []),
      { label: 'Stop runtime and quit…', click: stopRuntime },
      { type: 'separator' }, { label: 'Quit Mandala', accelerator: 'CmdOrCtrl+Q', click: quit }
    ] },
    { role: 'editMenu' }, { role: 'viewMenu' }, { role: 'windowMenu' }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(menu));
  // A tray makes the background app reachable on Windows and when its window is hidden.
  const icon = nativeImage.createFromPath(join(__dirname, process.platform === 'darwin' ? 'trayTemplate.png' : 'tray-color.png'));
  // macOS: 18pt template glyph; Electron picks trayTemplate@2x.png on Retina menu bars.
  if (process.platform === 'darwin') icon.setTemplateImage(true);
  tray = new Tray(icon); tray.setToolTip(service.upgradePending ? `Mandala — ${upgrade.pending}` : 'Mandala — connected to background runtime');
  tray.setContextMenu(Menu.buildFromTemplate(menu[0].submenu)); tray.on('double-click', () => window.show());
  await window.loadURL(service.origin); if (!stopping && !finished) window.show();
  if (app.isPackaged && !stopping && !finished) {
    const stopUpdateChecks = updates.schedule({ setTimeout, setInterval, clearTimeout, clearInterval });
    app.once('will-quit', stopUpdateChecks);
  }
}
