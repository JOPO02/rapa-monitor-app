// 라파 모니터 — 윈도우 트레이 상주 앱
// 라파의 rapa-agent(:7070)를 15초마다 읽어 트레이 아이콘 색·툴팁·윈도우 알림으로 보여주고,
// 트레이 클릭 시 작은 팝업에서 서비스 재시작·로그·백업 실행·SSH 열기.
'use strict';
const { app, BrowserWindow, Tray, Menu, nativeImage, ipcMain, Notification, shell, screen } = require('electron');
const { autoUpdater } = require('electron-updater');
const path = require('path');
const fs = require('fs');
const http = require('http');
const { spawn } = require('child_process');

const APP_NAME = '라파 모니터';
const POLL_MS = 15000;
const POPUP_W = 400;
const POPUP_H = 640;

if (process.platform === 'win32') app.setAppUserModelId('kr.jopo.rapa-monitor'); // 알림에 앱 이름이 뜨려면 필요
if (!app.requestSingleInstanceLock()) { app.quit(); }

// ─── 설정 (userData/config.json) ───
const CONFIG_FILE = path.join(app.getPath('userData'), 'config.json');
const DEFAULTS = {
  host: '100.69.17.94',   // 라파 Tailscale IP
  port: 7070,
  token: '',
  sshUser: 'jopo',
  notify: true,
  tempWarn: 75,
  diskWarn: 90,
  memWarn: 90,
  vncPort: 6080,
};
let config = { ...DEFAULTS };
function loadConfig() {
  try { config = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) }; } catch (e) { config = { ...DEFAULTS }; }
}
function saveConfig() {
  try { fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true }); fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2)); } catch (e) { console.error('[config]', e); }
}

// ─── 에이전트 호출 ───
function agentRequest(method, pathname, timeout = 8000) {
  return new Promise((resolve) => {
    const req = http.request({
      host: config.host, port: config.port, path: pathname, method, timeout,
      headers: { Authorization: 'Bearer ' + config.token },
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        let data = null;
        try { data = JSON.parse(body); } catch (e) { /* JSON 아님 */ }
        resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, data });
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, status: 0, error: '응답 시간 초과' }); });
    req.on('error', (e) => resolve({ ok: false, status: 0, error: e.code || e.message }));
    req.end();
  });
}

// ─── 상태 평가 ───
// 반환: { level: ok|warn|down|off, issues: [{key, level, text}] }
function evaluate(s) {
  const issues = [];
  for (const sv of s.services || []) {
    if (sv.active !== 'active') issues.push({ key: 'svc:' + sv.unit, level: 'down', text: `${sv.label} 중지됨 (${sv.active})` });
    else if (sv.http && !sv.http.ok) issues.push({ key: 'http:' + sv.unit, level: 'warn', text: `${sv.label} 응답 없음${sv.http.error ? ' (' + sv.http.error + ')' : ''}` });
  }
  for (const c of s.docker || []) {
    if (c.state !== 'running') issues.push({ key: 'docker:' + c.name, level: 'warn', text: `컨테이너 ${c.name} ${c.state}` });
  }
  const b = s.backup;
  if (b && !b.running) {
    if (!b.ok) issues.push({ key: 'backup:fail', level: 'down', text: `백업 실패 (${b.result}, 종료 코드 ${b.exitStatus})` });
    else if (b.lastEnd && Date.now() - b.lastEnd > 26 * 3600 * 1000) issues.push({ key: 'backup:stale', level: 'warn', text: '백업이 하루 넘게 실행되지 않음' });
  }
  if (s.temp != null && s.temp >= config.tempWarn) issues.push({ key: 'temp', level: s.temp >= config.tempWarn + 7 ? 'down' : 'warn', text: `온도 높음 ${s.temp.toFixed(1)}°C` });
  for (const d of s.disks || []) {
    if (d.pct >= config.diskWarn) issues.push({ key: 'disk:' + d.path, level: 'warn', text: `디스크 ${d.path} ${d.pct.toFixed(0)}% 사용` });
  }
  if (s.mem && s.mem.pct >= config.memWarn) issues.push({ key: 'mem', level: 'warn', text: `메모리 ${s.mem.pct.toFixed(0)}% 사용` });
  if (s.throttled && (s.throttled.underVoltageNow || s.throttled.throttledNow)) {
    issues.push({ key: 'throttle', level: 'warn', text: s.throttled.underVoltageNow ? '전원 전압 부족' : 'CPU 쓰로틀링 중' });
  }
  const level = issues.some((i) => i.level === 'down') ? 'down' : issues.length ? 'warn' : 'ok';
  return { level, issues };
}

// ─── 폴링 · 알림 ───
let latest = { state: 'init', status: null, evaluation: null, error: null, updatedAt: null };
let failStreak = 0;
let activeIssues = new Map();   // key → issue (직전 폴링 기준)
let firstEval = true;
let pollTimer = null;

function notify(title, body) {
  if (!config.notify || !Notification.isSupported()) return;
  const n = new Notification({ title, body, icon: path.join(__dirname, 'assets', 'icon.png'), silent: false });
  n.on('click', () => showPopup());
  n.show();
}

async function poll() {
  clearTimeout(pollTimer);
  if (!config.token) {
    latest = { state: 'setup', status: null, evaluation: null, error: '토큰을 설정하세요', updatedAt: Date.now() };
    updateTray(); pushToPopup();
    pollTimer = setTimeout(poll, POLL_MS);
    return;
  }
  const r = await agentRequest('GET', '/status');
  if (r.ok && r.data) {
    if (failStreak >= 2) notify(APP_NAME, '라파와 다시 연결되었습니다');
    failStreak = 0;
    const ev = evaluate(r.data);
    const next = new Map(ev.issues.map((i) => [i.key, i]));
    if (!firstEval) {
      for (const [k, i] of next) if (!activeIssues.has(k)) notify(i.level === 'down' ? '라파 문제 발생' : '라파 경고', i.text);
      for (const [k, i] of activeIssues) if (!next.has(k)) notify('라파 복구됨', '해결됨: ' + i.text);
    } else if (ev.issues.length) {
      notify('라파 상태 확인 필요', ev.issues.map((i) => i.text).join('\n'));
    }
    firstEval = false;
    activeIssues = next;
    latest = { state: 'online', status: r.data, evaluation: ev, error: null, updatedAt: Date.now() };
  } else {
    failStreak++;
    const err = r.status === 401 ? '토큰이 맞지 않습니다' : (r.data && r.data.error) || r.error || ('HTTP ' + r.status);
    if (r.status === 401) {
      latest = { state: 'setup', status: latest.status, evaluation: null, error: err, updatedAt: Date.now() };
    } else if (failStreak >= 2) {
      if (failStreak === 2) notify('라파 연결 끊김', `${config.host}:${config.port} 에 연결할 수 없습니다 (${err})`);
      latest = { state: 'offline', status: latest.status, evaluation: null, error: err, updatedAt: Date.now() };
    }
  }
  updateTray();
  pushToPopup();
  pollTimer = setTimeout(poll, POLL_MS);
}

// ─── 트레이 ───
let tray = null;
const trayIcons = {};
function trayIcon(level) {
  if (!trayIcons[level]) {
    const img = nativeImage.createFromPath(path.join(__dirname, 'assets', `tray-${level}.png`));
    trayIcons[level] = img;
  }
  return trayIcons[level];
}
function currentLevel() {
  if (latest.state === 'online') return latest.evaluation.level;
  if (latest.state === 'init') return 'off';
  return latest.state === 'setup' ? 'warn' : 'off';
}
function updateTray() {
  if (!tray) return;
  const level = currentLevel();
  tray.setImage(trayIcon(level));
  let tip = APP_NAME;
  if (latest.state === 'online') {
    const s = latest.status;
    const label = { ok: '정상', warn: '경고', down: '문제 있음' }[level];
    tip += ` — ${label}\nCPU ${s.cpu.toFixed(0)}%  ${s.temp != null ? s.temp.toFixed(0) + '°C' : ''}  메모리 ${s.mem ? s.mem.pct.toFixed(0) : '-'}%`;
    const iss = latest.evaluation.issues;
    if (iss.length) tip += '\n' + iss.slice(0, 2).map((i) => i.text).join('\n');
  } else if (latest.state === 'offline') tip += ' — 연결 끊김';
  else if (latest.state === 'setup') tip += ' — 설정 필요';
  tray.setToolTip(tip.slice(0, 127));   // 윈도우 툴팁 128자 제한
}
function buildTrayMenu() {
  return Menu.buildFromTemplate([
    { label: '열기', click: () => showPopup() },
    { label: '지금 새로고침', click: () => poll() },
    { label: '원격 화면', click: () => openRemote() },
    { label: 'SSH 열기', click: () => openSsh() },
    { type: 'separator' },
    { label: 'jopo.kr 열기', click: () => shell.openExternal('https://jopo.kr') },
    { label: '주식 분석 열기', click: () => shell.openExternal(`http://${config.host}:8088`) },
    { type: 'separator' },
    { label: '윈도우 시작 시 자동 실행', type: 'checkbox', checked: getAutoStart(), click: (mi) => setAutoStart(mi.checked) },
    { label: '알림 받기', type: 'checkbox', checked: !!config.notify, click: (mi) => { config.notify = mi.checked; saveConfig(); pushToPopup(); } },
    { type: 'separator' },
    update.phase === 'ready'
      ? { label: `재시작해서 v${update.version} 설치`, click: () => installUpdate() }
      : { label: update.phase === 'downloading' ? `v${update.version} 받는 중 ${update.percent}%` : '업데이트 확인', enabled: update.phase !== 'downloading', click: () => checkUpdates(true) },
    { label: `버전 ${app.getVersion()}`, enabled: false },
    { label: '종료', click: () => { app.isQuitting = true; app.quit(); } },
  ]);
}
function createTray() {
  tray = new Tray(trayIcon('off'));
  tray.setToolTip(APP_NAME);
  tray.on('click', () => togglePopup());
  tray.on('right-click', () => tray.popUpContextMenu(buildTrayMenu()));
  tray.on('double-click', () => openRemote());
}

// ─── 팝업 창 ───
let popup = null;
let pinned = false;
let lastHiddenAt = 0;
function createPopup() {
  popup = new BrowserWindow({
    width: POPUP_W, height: POPUP_H, show: false, frame: false, resizable: false,
    skipTaskbar: true, alwaysOnTop: true, fullscreenable: false, maximizable: false, minimizable: false,
    backgroundColor: '#08080c', title: APP_NAME,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  popup.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  popup.on('blur', () => { if (!pinned && popup.isVisible()) { popup.hide(); lastHiddenAt = Date.now(); } });
  popup.on('close', (e) => { if (!app.isQuitting) { e.preventDefault(); popup.hide(); } });
  popup.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
  popup.webContents.on('will-navigate', (e) => e.preventDefault());
}
function positionPopup() {
  const tb = tray ? tray.getBounds() : null;
  const display = tb && tb.width ? screen.getDisplayNearestPoint({ x: tb.x, y: tb.y }) : screen.getPrimaryDisplay();
  const wa = display.workArea;
  let x = wa.x + wa.width - POPUP_W - 12;
  let y = wa.y + wa.height - POPUP_H - 12;
  if (tb && tb.width) {
    x = Math.round(tb.x + tb.width / 2 - POPUP_W / 2);
    // 작업표시줄이 위에 있으면 아래로, 아니면 위로
    y = tb.y < wa.y + wa.height / 2 ? wa.y + 8 : wa.y + wa.height - POPUP_H - 8;
  }
  x = Math.max(wa.x + 8, Math.min(x, wa.x + wa.width - POPUP_W - 8));
  y = Math.max(wa.y + 8, Math.min(y, wa.y + wa.height - POPUP_H - 8));
  popup.setPosition(x, y, false);
}
function showPopup() {
  maybeCheckUpdates();
  if (!popup) createPopup();
  positionPopup();
  popup.show();
  popup.focus();
  pushToPopup();
}
function togglePopup() {
  if (!popup) return showPopup();
  // 트레이 아이콘을 누르면 먼저 blur 로 숨겨지므로 직후 클릭은 다시 열지 않음
  if (popup.isVisible()) { popup.hide(); return; }
  if (Date.now() - lastHiddenAt < 250) return;
  showPopup();
}
function pushToPopup() {
  if (popup && !popup.isDestroyed()) popup.webContents.send('state', publicState());
}
function publicState() {
  return {
    ...latest,
    config: { host: config.host, port: config.port, sshUser: config.sshUser, vncPort: config.vncPort, notify: config.notify, hasToken: !!config.token, tempWarn: config.tempWarn, diskWarn: config.diskWarn, memWarn: config.memWarn },
    autoStart: getAutoStart(),
    version: app.getVersion(),
    update,
    pinned,
    pollMs: POLL_MS,
  };
}

// ─── 자동 실행 ───
function getAutoStart() {
  try { return app.getLoginItemSettings().openAtLogin; } catch (e) { return false; }
}
function setAutoStart(on) {
  try { app.setLoginItemSettings({ openAtLogin: !!on, args: ['--hidden'] }); } catch (e) { console.error('[autostart]', e); }
  pushToPopup();
}

// ─── 원격 화면 (라파 noVNC :6080, 에이전트 토큰으로 인증) ───
const VNC_STATE_FILE = path.join(app.getPath('userData'), 'vnc-window.json');
let vncWin = null;
function vncUrl() {
  const q = new URLSearchParams({
    autoconnect: '1', resize: 'scale', reconnect: '1', reconnect_delay: '2000', show_dot: '1',
    path: 'websockify?token=' + config.token,
  });
  return `http://${config.host}:${config.vncPort}/vnc.html?${q}`;
}
function openRemote() {
  if (!config.token) { showPopup(); return; }
  if (vncWin && !vncWin.isDestroyed()) {
    if (vncWin.isMinimized()) vncWin.restore();
    vncWin.show(); vncWin.focus();
    return;
  }
  let b = {};
  try { b = JSON.parse(fs.readFileSync(VNC_STATE_FILE, 'utf8')); } catch (e) { /* 기본 크기 */ }
  vncWin = new BrowserWindow({
    width: b.width || 1280, height: b.height || 760,
    ...(Number.isFinite(b.x) ? { x: b.x, y: b.y } : {}),
    minWidth: 480, minHeight: 300,
    title: '라파 원격 화면', backgroundColor: '#08080c',
    icon: path.join(__dirname, 'assets', 'icon.png'),
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  vncWin.setMenu(null);   // Ctrl+W·Alt 등 단축키가 원격 화면으로 가도록
  if (b.maximized) vncWin.maximize();
  vncWin.loadURL(vncUrl());
  vncWin.on('page-title-updated', (e) => { e.preventDefault(); });
  vncWin.webContents.on('did-fail-load', (_e, code, desc) => {
    if (code === -3) return;   // 중단(재시도 등)
    vncWin.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(
      `<body style="background:#08080c;color:#c0c0cc;font:14px 'Malgun Gothic',sans-serif;display:grid;place-items:center;height:90vh;margin:0">
       <div style="text-align:center"><div style="font-size:16px;color:#f5f5f8;margin-bottom:8px">원격 화면에 연결할 수 없습니다</div>
       ${config.host}:${config.vncPort} (${desc})<br>라파의 rapa-novnc 서비스와 Tailscale 연결을 확인하세요.</div></body>`));
  });
  vncWin.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
  const save = () => {
    try {
      if (!vncWin || vncWin.isDestroyed() || vncWin.isMinimized()) return;
      const nb = vncWin.getNormalBounds();
      fs.writeFileSync(VNC_STATE_FILE, JSON.stringify({ ...nb, maximized: vncWin.isMaximized() }));
    } catch (e) { /* 무시 */ }
  };
  vncWin.on('close', save);
  vncWin.on('closed', () => { vncWin = null; });
}

// ─── SSH ───
function openSsh() {
  const target = `${config.sshUser}@${config.host}`;
  if (process.platform !== 'win32') { console.log('ssh', target); return; }
  // Windows Terminal 이 있으면 새 탭, 없으면 새 콘솔 창
  const wt = spawn('wt.exe', ['ssh', target], { detached: true, stdio: 'ignore' });
  wt.on('error', () => {
    spawn('cmd.exe', ['/c', 'start', '"SSH"', 'ssh', target], { detached: true, stdio: 'ignore', windowsVerbatimArguments: true }).unref();
  });
  wt.unref();
}

// ─── IPC ───
ipcMain.handle('get-state', () => publicState());
ipcMain.handle('refresh', async () => { await poll(); return publicState(); });
ipcMain.handle('restart', async (_e, unit) => {
  const r = await agentRequest('POST', '/restart/' + encodeURIComponent(unit), 70000);
  setTimeout(poll, 1500);
  return { ok: r.ok, error: r.ok ? null : (r.data && r.data.error) || r.error || 'HTTP ' + r.status };
});
ipcMain.handle('run-backup', async () => {
  const r = await agentRequest('POST', '/backup/run');
  setTimeout(poll, 1500);
  return { ok: r.ok, error: r.ok ? null : (r.data && r.data.error) || r.error || 'HTTP ' + r.status };
});
ipcMain.handle('logs', async (_e, unit) => {
  const r = await agentRequest('GET', `/logs/${encodeURIComponent(unit)}?lines=200`);
  return { ok: r.ok, text: r.data && r.data.text, error: r.ok ? null : (r.data && r.data.error) || r.error };
});
ipcMain.handle('save-settings', async (_e, s) => {
  if (typeof s.host === 'string' && s.host.trim()) config.host = s.host.trim();
  if (Number.isInteger(+s.port) && +s.port > 0 && +s.port < 65536) config.port = +s.port;
  if (typeof s.token === 'string' && s.token.trim()) config.token = s.token.trim();
  if (typeof s.sshUser === 'string' && s.sshUser.trim()) config.sshUser = s.sshUser.trim();
  if (Number.isInteger(+s.vncPort) && +s.vncPort > 0 && +s.vncPort < 65536) config.vncPort = +s.vncPort;
  for (const k of ['tempWarn', 'diskWarn', 'memWarn']) if (Number.isFinite(+s[k]) && +s[k] > 0) config[k] = +s[k];
  if (typeof s.notify === 'boolean') config.notify = s.notify;
  saveConfig();
  if (typeof s.autoStart === 'boolean') setAutoStart(s.autoStart);
  failStreak = 0; firstEval = true; activeIssues = new Map();
  await poll();
  return publicState();
});
ipcMain.handle('open-ssh', () => openSsh());
ipcMain.handle('open-remote', () => { popup && !pinned && popup.hide(); openRemote(); });
ipcMain.handle('open-url', (_e, url) => { if (/^https?:\/\//.test(url)) shell.openExternal(url); });
ipcMain.handle('set-pinned', (_e, on) => { pinned = !!on; return pinned; });
ipcMain.handle('hide', () => popup && popup.hide());
ipcMain.handle('install-update', () => installUpdate());
ipcMain.handle('check-update', () => checkUpdates(true));
ipcMain.handle('quit', () => { app.isQuitting = true; app.quit(); });

// ─── 자동 업데이트 ───
// 켤 때 + 1시간마다 + 팝업을 열 때(30분 간격) 확인. 받는 중/준비됨은 팝업 상단과 트레이 메뉴에 표시.
let update = { phase: 'idle', version: null, percent: 0, manual: false };
let lastUpdateCheck = 0;
function setUpdate(patch) { update = { ...update, ...patch }; pushToPopup(); }
function checkUpdates(manual = false) {
  if (!app.isPackaged) { if (manual) notify(APP_NAME, '개발 모드에서는 업데이트를 확인하지 않습니다'); return; }
  if (update.phase === 'downloading' || update.phase === 'ready') {
    if (manual) notify(APP_NAME, update.phase === 'ready' ? `새 버전 ${update.version} 준비됨 — 팝업에서 바로 적용할 수 있습니다` : `새 버전 ${update.version} 받는 중 (${update.percent}%)`);
    return;
  }
  lastUpdateCheck = Date.now();
  setUpdate({ phase: 'checking', manual });
  autoUpdater.checkForUpdates().catch((e) => setUpdate({ phase: 'error', error: String(e && e.message || e) }));
}
function maybeCheckUpdates() { if (Date.now() - lastUpdateCheck > 30 * 60 * 1000) checkUpdates(false); }
function installUpdate() {
  if (update.phase !== 'ready') return;
  app.isQuitting = true;
  autoUpdater.quitAndInstall(true, true);   // 조용히 설치 후 다시 실행
}
function setupUpdater() {
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('update-available', (info) => {
    setUpdate({ phase: 'downloading', version: info.version, percent: 0 });
    notify(APP_NAME, `새 버전 ${info.version} 을 받는 중입니다`);
  });
  autoUpdater.on('download-progress', (p) => setUpdate({ percent: Math.round(p.percent || 0) }));
  autoUpdater.on('update-downloaded', (info) => {
    setUpdate({ phase: 'ready', version: info.version, percent: 100 });
    notify(APP_NAME, `새 버전 ${info.version} 준비됨 — 눌러서 팝업에서 바로 적용하세요`);
  });
  autoUpdater.on('update-not-available', () => {
    if (update.manual) notify(APP_NAME, `최신 버전입니다 (v${app.getVersion()})`);
    setUpdate({ phase: 'none' });
  });
  autoUpdater.on('error', (e) => {
    console.error('[updater]', e && e.message);
    if (update.manual) notify(APP_NAME, '업데이트 확인 실패: ' + (e && e.message || e));
    setUpdate({ phase: 'error' });
  });
  checkUpdates(false);
  setInterval(() => checkUpdates(false), 3600 * 1000);
}

// ─── QA: RAPA_QA_SHOT=폴더 이면 화면 몇 장 찍고 종료 (개발용) ───
async function qaShots(dir) {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const shot = async (name) => fs.writeFileSync(path.join(dir, name + '.png'), (await popup.webContents.capturePage()).toPNG());
  await wait(Number(process.env.RAPA_QA_WAIT) || 6000);
  showPopup(); pinned = true;
  await wait(800); await shot('main');
  const js = process.env.RAPA_QA_JS ? JSON.parse(process.env.RAPA_QA_JS) : {};
  for (const [name, code] of Object.entries(js)) {
    await popup.webContents.executeJavaScript(code); await wait(1500); await shot(name);
  }
  if (vncWin) { await wait(5000); fs.writeFileSync(path.join(dir, 'remote.png'), (await vncWin.webContents.capturePage()).toPNG()); }
  app.isQuitting = true; app.quit();
}

// ─── 시작 ───
app.on('second-instance', () => showPopup());
app.on('window-all-closed', (e) => e.preventDefault());   // 트레이 앱: 창이 없어도 계속 실행

app.whenReady().then(() => {
  loadConfig();
  createTray();
  createPopup();
  poll();
  // 처음 실행(토큰 없음)이거나 직접 실행했으면 팝업을 띄워 줌. 로그인 자동 실행(--hidden)은 조용히 트레이에만.
  const hidden = process.argv.includes('--hidden') || app.getLoginItemSettings().wasOpenedAtLogin;
  if (!config.token || !hidden) popup.once('ready-to-show', () => showPopup());
  if (process.env.RAPA_QA_SHOT) qaShots(process.env.RAPA_QA_SHOT);
  setupUpdater();
});
