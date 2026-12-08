// 라파 관제 에이전트 — 윈도우 트레이 앱(라파 모니터)이 읽어가는 상태 API
// 외부 의존성 없음. ufw 가 tailscale0 의 본인 PC 만 허용하므로 바깥에서는 닿지 않음. 그래도 토큰 필수.
'use strict';
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const PORT = Number(process.env.PORT || 7070);
const HOST = process.env.HOST || '0.0.0.0';
const TOKEN_FILE = path.join(__dirname, 'token');
const VERSION = '1.1.0';

// 감시 대상. restart: 트레이 앱에서 재시작 허용 여부 / http: 로컬 헬스체크 주소
const SERVICES = [
  { unit: 'jopo-server', label: 'jopo.kr', restart: true, http: 'http://127.0.0.1:8080/login' },
  { unit: 'stock-real', label: '주식 분석 (stock-real)', restart: true, http: 'http://127.0.0.1:8088/' },
  { unit: 'stock-dashboard', label: '주식 대시보드', restart: true, http: 'http://127.0.0.1:5078/' },
  { unit: 'new-site-dashboard', label: '홈서버 대시보드', restart: true, http: 'http://127.0.0.1:3001/' },
  { unit: 'jopobot', label: '조포봇 (Discord)', restart: true },
  { unit: 'mariadb', label: 'MariaDB', restart: true },
  { unit: 'docker', label: 'Docker', restart: false },
  { unit: 'tailscaled', label: 'Tailscale', restart: false },   // 재시작하면 이 연결이 끊김
  { unit: 'fail2ban', label: 'fail2ban', restart: true },
  { unit: 'rapa-vnc', label: '원격 화면 (wayvnc)', restart: true },
  { unit: 'rapa-novnc', label: '원격 화면 게이트웨이', restart: true, http: 'http://127.0.0.1:6080/vnc.html' },
];
const BACKUP_UNIT = 'jopo-backup';
const BACKUP_LOG = path.join(os.homedir(), '_backups', 'backup.log');

// ─── 토큰 ───
function loadToken() {
  try {
    const t = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
    if (t.length >= 32) return t;
  } catch (e) { /* 없으면 생성 */ }
  const t = crypto.randomBytes(24).toString('base64url');
  fs.writeFileSync(TOKEN_FILE, t + '\n', { mode: 0o600 });
  return t;
}
const TOKEN = loadToken();
function authorized(req) {
  const h = req.headers.authorization || '';
  const given = Buffer.from(h.startsWith('Bearer ') ? h.slice(7) : '');
  const want = Buffer.from(TOKEN);
  return given.length === want.length && crypto.timingSafeEqual(given, want);
}

// ─── 유틸 ───
function run(cmd, args, timeout = 8000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, code: err ? (err.code ?? 1) : 0, out: String(stdout), err: String(stderr) });
    });
  });
}
function readNum(file) { try { return Number(fs.readFileSync(file, 'utf8').trim()); } catch (e) { return null; } }

// systemd 시각 문자열 → epoch ms. "@1796670071" 또는 "Tue 2026-12-08 04:00:57 KST"(로컬 시각)
function parseSysTime(v) {
  if (!v || v === 'n/a' || v === '0') return null;
  if (v.startsWith('@')) return Number(v.slice(1)) * 1000;
  const m = v.match(/(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})/);
  if (!m) return null;
  return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
}

// ─── CPU 샘플러 (/proc/stat) + 최근 기록 ───
let prevCpu = null;
let cpuPct = 0;
const HISTORY_MAX = 120;               // 15초 간격 × 120 = 30분
const history = [];
function sampleCpu() {
  try {
    const line = fs.readFileSync('/proc/stat', 'utf8').split('\n')[0];
    const n = line.trim().split(/\s+/).slice(1).map(Number);
    const idle = n[3] + (n[4] || 0);
    const total = n.reduce((a, b) => a + b, 0);
    if (prevCpu) {
      const dt = total - prevCpu.total;
      const di = idle - prevCpu.idle;
      if (dt > 0) cpuPct = Math.max(0, Math.min(100, (1 - di / dt) * 100));
    }
    prevCpu = { idle, total };
  } catch (e) { /* 무시 */ }
}
function memInfo() {
  try {
    const txt = fs.readFileSync('/proc/meminfo', 'utf8');
    const get = (k) => Number((txt.match(new RegExp('^' + k + ':\\s+(\\d+)', 'm')) || [])[1] || 0) * 1024;
    const total = get('MemTotal');
    const avail = get('MemAvailable');
    const swapTotal = get('SwapTotal');
    const swapFree = get('SwapFree');
    return { total, used: total - avail, pct: total ? (1 - avail / total) * 100 : 0, swapUsed: swapTotal - swapFree, swapTotal };
  } catch (e) { return null; }
}
function diskInfo(p) {
  try {
    const s = fs.statfsSync(p);
    const total = s.blocks * s.bsize;
    const free = s.bavail * s.bsize;
    return { path: p, total, used: total - free, pct: total ? (1 - free / total) * 100 : 0 };
  } catch (e) { return null; }
}
function tempC() {
  const v = readNum('/sys/class/thermal/thermal_zone0/temp');
  return v == null ? null : v / 1000;
}
function recordHistory() {
  const mem = memInfo();
  history.push({ t: Date.now(), cpu: +cpuPct.toFixed(1), temp: tempC(), mem: mem ? +mem.pct.toFixed(1) : null });
  if (history.length > HISTORY_MAX) history.shift();
}
sampleCpu();
setInterval(sampleCpu, 3000);
setTimeout(recordHistory, 3500);
setInterval(recordHistory, 15000);

// ─── 서비스 상태 ───
const SHOW_PROPS = 'Id,ActiveState,SubState,ActiveEnterTimestamp,NRestarts,MemoryCurrent,Result,ExecMainStatus,ExecMainStartTimestamp,ExecMainExitTimestamp';
async function systemdShow(units) {
  const r = await run('systemctl', ['show', '--timestamp=unix', '-p', SHOW_PROPS, ...units.map((u) => u + '.service')]);
  const blocks = r.out.split(/\n\s*\n/).filter((b) => b.trim());
  const map = {};
  for (const b of blocks) {
    const o = {};
    for (const l of b.split('\n')) { const i = l.indexOf('='); if (i > 0) o[l.slice(0, i)] = l.slice(i + 1); }
    if (o.Id) map[o.Id.replace(/\.service$/, '')] = o;
  }
  return map;
}
function httpCheck(url, timeout = 4000) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const req = http.get(url, { timeout }, (res) => {
      res.resume();
      resolve({ ok: res.statusCode < 500, status: res.statusCode, ms: Date.now() - t0 });
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, status: 0, ms: timeout, error: '응답 없음' }); });
    req.on('error', (e) => resolve({ ok: false, status: 0, ms: Date.now() - t0, error: e.code || e.message }));
  });
}
async function servicesStatus() {
  const map = await systemdShow(SERVICES.map((s) => s.unit));
  const checks = await Promise.all(SERVICES.map((s) => (s.http ? httpCheck(s.http) : null)));
  return SERVICES.map((s, i) => {
    const o = map[s.unit] || {};
    const mem = Number(o.MemoryCurrent);
    return {
      unit: s.unit,
      label: s.label,
      canRestart: s.restart,
      active: o.ActiveState || 'unknown',
      sub: o.SubState || '',
      since: parseSysTime(o.ActiveEnterTimestamp),
      restarts: Number(o.NRestarts) || 0,
      memory: Number.isFinite(mem) && mem < 2 ** 60 ? mem : null,
      http: checks[i],
    };
  });
}
async function backupStatus() {
  const map = await systemdShow([BACKUP_UNIT]);
  const o = map[BACKUP_UNIT] || {};
  const timer = await run('systemctl', ['show', '-p', 'NextElapseUSecRealtime,LastTriggerUSec', BACKUP_UNIT + '.timer']);
  const tv = {};
  for (const l of timer.out.split('\n')) { const i = l.indexOf('='); if (i > 0) tv[l.slice(0, i)] = l.slice(i + 1); }
  let lastLine = '';
  let size = null;
  try {
    const buf = fs.readFileSync(BACKUP_LOG, 'utf8');
    const lines = buf.trimEnd().split('\n');
    lastLine = lines[lines.length - 1] || '';
    const m = lastLine.match(/완료: .*\(([^)]+)\)/);
    if (m) size = m[1];
  } catch (e) { /* 로그 없음 */ }
  const running = o.ActiveState === 'activating' || o.ActiveState === 'active';
  return {
    running,
    result: o.Result || 'unknown',
    exitStatus: Number(o.ExecMainStatus) || 0,
    lastStart: parseSysTime(o.ExecMainStartTimestamp),
    lastEnd: parseSysTime(o.ExecMainExitTimestamp),
    next: parseSysTime(tv.NextElapseUSecRealtime),
    ok: o.Result === 'success' && (Number(o.ExecMainStatus) || 0) === 0,
    lastLine,
    size,
  };
}
async function dockerStatus() {
  const r = await run('docker', ['ps', '-a', '--format', '{{.Names}}\t{{.State}}\t{{.Status}}']);
  if (!r.ok) return [];
  return r.out.trim().split('\n').filter(Boolean).map((l) => {
    const [name, state, status] = l.split('\t');
    return { name, state, status };
  });
}

async function fullStatus() {
  const [services, backup, docker] = await Promise.all([servicesStatus(), backupStatus(), dockerStatus()]);
  const mem = memInfo();
  return {
    agent: VERSION,
    host: os.hostname(),
    now: Date.now(),
    uptime: os.uptime(),
    load: os.loadavg(),
    cpu: +cpuPct.toFixed(1),
    cores: os.cpus().length,
    temp: tempC(),
    throttled: await throttled(),
    mem,
    disks: ['/'].map(diskInfo).filter(Boolean),
    services,
    backup,
    docker,
    history,
  };
}
async function throttled() {
  const r = await run('vcgencmd', ['get_throttled'], 3000);
  const m = r.out.match(/0x([0-9a-f]+)/i);
  if (!m) return null;
  const v = parseInt(m[1], 16);
  return { raw: v, underVoltageNow: !!(v & 0x1), throttledNow: !!(v & 0x4), underVoltageEver: !!(v & 0x10000) };
}

// ─── 로그 ───
async function logs(unit, lines) {
  if (unit === BACKUP_UNIT) {
    const r = await run('tail', ['-n', String(lines), BACKUP_LOG]);
    return r.out;
  }
  const r = await run('journalctl', ['-u', unit + '.service', '-n', String(lines), '--no-pager', '-o', 'short-iso']);
  return r.out || r.err;
}

// ─── HTTP ───
function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}
const KNOWN = new Set([...SERVICES.map((s) => s.unit), BACKUP_UNIT]);
let lastAction = 0;

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/ping') return send(res, 200, { ok: true, agent: VERSION });
    if (!authorized(req)) return send(res, 401, { error: '토큰이 맞지 않습니다' });

    if (req.method === 'GET' && url.pathname === '/status') return send(res, 200, await fullStatus());

    let m;
    if (req.method === 'GET' && (m = url.pathname.match(/^\/logs\/([\w.-]+)$/))) {
      if (!KNOWN.has(m[1])) return send(res, 404, { error: '모르는 서비스' });
      const n = Math.max(10, Math.min(500, Number(url.searchParams.get('lines')) || 120));
      return send(res, 200, { unit: m[1], text: await logs(m[1], n) });
    }

    if (req.method === 'POST') {
      // 연타 방지: 액션은 3초에 한 번
      if (Date.now() - lastAction < 3000) return send(res, 429, { error: '잠시 후 다시 시도하세요' });
      if ((m = url.pathname.match(/^\/restart\/([\w.-]+)$/))) {
        const s = SERVICES.find((x) => x.unit === m[1]);
        if (!s || !s.restart) return send(res, 403, { error: '재시작이 허용되지 않은 서비스' });
        lastAction = Date.now();
        const r = await run('sudo', ['-n', 'systemctl', 'restart', s.unit + '.service'], 60000);
        console.log(`[action] restart ${s.unit} -> ${r.ok ? 'ok' : r.err.trim()}`);
        return send(res, r.ok ? 200 : 500, { ok: r.ok, error: r.ok ? undefined : r.err.trim() });
      }
      if (url.pathname === '/backup/run') {
        lastAction = Date.now();
        const r = await run('sudo', ['-n', 'systemctl', 'start', '--no-block', BACKUP_UNIT + '.service']);
        console.log(`[action] backup run -> ${r.ok ? 'ok' : r.err.trim()}`);
        return send(res, r.ok ? 200 : 500, { ok: r.ok, error: r.ok ? undefined : r.err.trim() });
      }
    }
    send(res, 404, { error: 'not found' });
  } catch (e) {
    console.error('[error]', e);
    send(res, 500, { error: String(e.message || e) });
  }
});
server.listen(PORT, HOST, () => console.log(`rapa-agent ${VERSION} listening on ${HOST}:${PORT}`));
