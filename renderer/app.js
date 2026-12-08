'use strict';
const $ = (id) => document.getElementById(id);
const api = window.rapa;

let state = null;
let logsUnit = null;

// 서비스별 웹 화면 (라파 Tailscale 주소 기준)
const WEB = {
  'jopo-server': () => 'https://jopo.kr',
  'stock-real': (h) => `http://${h}:8088`,
  'stock-dashboard': (h) => `http://${h}:5078`,
  'new-site-dashboard': (h) => `http://${h}:3001`,
};

// ─── 포맷 ───
function fmtBytes(b) {
  if (b == null) return '-';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
  return (b >= 100 || i === 0 ? b.toFixed(0) : b.toFixed(1)) + u[i];
}
function fmtDur(sec) {
  sec = Math.max(0, Math.floor(sec));
  const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60);
  if (d) return `${d}일 ${h}시간`;
  if (h) return `${h}시간 ${m}분`;
  if (m) return `${m}분`;
  return `${sec}초`;
}
function fmtAgo(ms) {
  if (!ms) return '-';
  const s = (Date.now() - ms) / 1000;
  return s < 60 ? '방금' : fmtDur(s) + ' 전';
}
function fmtTime(ms) {
  if (!ms) return '-';
  const d = new Date(ms);
  const today = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const hm = `${p(d.getHours())}:${p(d.getMinutes())}`;
  if (d.toDateString() === today.toDateString()) return '오늘 ' + hm;
  const tmr = new Date(today); tmr.setDate(tmr.getDate() + 1);
  if (d.toDateString() === tmr.toDateString()) return '내일 ' + hm;
  const yst = new Date(today); yst.setDate(yst.getDate() - 1);
  if (d.toDateString() === yst.toDateString()) return '어제 ' + hm;
  return `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

// ─── 토스트 ───
let toastTimer = null;
function toast(msg, isErr) {
  const t = $('toast');
  t.textContent = msg;
  t.className = 'toast' + (isErr ? ' err' : '');
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 3500);
}

// ─── 스파크라인 ───
function spark(svg, values, max) {
  const pts = values.filter((v) => v != null);
  svg.textContent = '';
  if (pts.length < 2) return;
  const hi = Math.max(max || 0, ...pts) || 1;
  const lo = max ? 0 : Math.min(...pts) - 2;
  const n = values.length;
  const xy = values.map((v, i) => (v == null ? null : [(i / (n - 1)) * 100, 23 - ((v - lo) / (hi - lo || 1)) * 21]));
  const d = xy.filter(Boolean).map((p, i) => (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join(' ');
  const first = xy.find(Boolean), last = [...xy].reverse().find(Boolean);
  const ns = 'http://www.w3.org/2000/svg';
  const area = document.createElementNS(ns, 'path');
  area.setAttribute('class', 'area');
  area.setAttribute('d', `${d} L${last[0]} 24 L${first[0]} 24 Z`);
  const line = document.createElementNS(ns, 'path');
  line.setAttribute('class', 'line');
  line.setAttribute('d', d);
  svg.append(area, line);
}
function setMetric(id, html, level, values, max) {
  const m = $(id);
  m.className = 'metric' + (level ? ' ' + level : '');
  m.querySelector('.m-val').innerHTML = html;
  const svg = m.querySelector('.spark');
  if (svg && values) spark(svg, values, max);
}

// ─── 렌더 ───
function render(s) {
  state = s;
  const st = s.status;
  const ev = s.evaluation;
  const pill = $('pill');
  let level = 'off', label = '연결 중';
  if (s.state === 'online') { level = ev.level; label = { ok: '정상', warn: '경고', down: '문제 있음' }[level]; }
  else if (s.state === 'offline') label = '연결 끊김';
  else if (s.state === 'setup') { level = 'warn'; label = '설정 필요'; }
  pill.className = 'pill ' + level;
  $('pill-text').textContent = label;
  $('btn-pin').classList.toggle('on', !!s.pinned);
  const u = s.update || {};
  $('update-bar').hidden = !(u.phase === 'downloading' || u.phase === 'ready');
  $('update-text').textContent = u.phase === 'ready' ? `새 버전 v${u.version} 준비됨` : `새 버전 v${u.version} 받는 중 ${u.percent}%`;
  $('btn-update').hidden = u.phase !== 'ready';

  // 문제 목록
  const issues = $('issues');
  issues.textContent = '';
  if (s.state === 'offline') issues.append(el('div', 'issue off', `${s.config.host}:${s.config.port} 에 연결할 수 없습니다 (${s.error}).${st ? ' 마지막으로 받은 상태를 보여줍니다.' : ' Tailscale 이 켜져 있는지 확인하세요.'}`));
  if (s.state === 'setup') {
    const d = el('div', 'issue warn', s.error + ' — 설정에서 토큰을 넣어 주세요.');
    issues.append(d);
  }
  if (ev) for (const i of ev.issues) issues.append(el('div', 'issue ' + i.level, i.text));

  $('updated').textContent = s.updatedAt ? fmtTime(s.updatedAt).replace(/^오늘 /, '') + ' 갱신' : '';
  $('main').classList.toggle('nodata', !st);
  if (!st) { $('host-sub').textContent = `${s.config.host}:${s.config.port}`; return; }

  $('host-name').textContent = st.host;
  $('host-sub').textContent = `켜진 지 ${fmtDur(st.uptime)} · 부하 ${st.load.map((x) => x.toFixed(2)).join(' ')}`;

  const H = st.history || [];
  const cfg = s.config;
  setMetric('m-cpu', `${st.cpu.toFixed(0)}<small>%</small>`, st.cpu >= 90 ? 'warn' : '', H.map((h) => h.cpu), 100);
  const tLv = st.temp == null ? '' : st.temp >= cfg.tempWarn + 7 ? 'down' : st.temp >= cfg.tempWarn ? 'warn' : '';
  setMetric('m-temp', st.temp == null ? '-' : `${st.temp.toFixed(0)}<small>°C</small>`, tLv, H.map((h) => h.temp), 0);
  setMetric('m-mem', st.mem ? `${st.mem.pct.toFixed(0)}<small>%</small>` : '-', st.mem && st.mem.pct >= cfg.memWarn ? 'warn' : '', H.map((h) => h.mem), 100);
  const disk = st.disks[0];
  if (disk) {
    setMetric('m-disk', `${disk.pct.toFixed(0)}<small>%</small>`, disk.pct >= cfg.diskWarn ? 'warn' : '');
    $('m-disk').querySelector('.bar span').style.width = disk.pct.toFixed(1) + '%';
    $('m-disk').title = `${fmtBytes(disk.used)} / ${fmtBytes(disk.total)}`;
  }
  $('m-mem').title = st.mem ? `${fmtBytes(st.mem.used)} / ${fmtBytes(st.mem.total)}` : '';
  $('m-cpu').title = `${st.cores}코어 · 최근 30분`;

  renderServices(st, cfg.host);
  renderBackup(st.backup);
  renderDocker(st.docker);
}

function renderServices(st, host) {
  const box = $('services');
  const armed = new Set([...box.querySelectorAll('.link.armed')].map((b) => b.dataset.unit));
  box.textContent = '';
  let up = 0;
  for (const sv of st.services) {
    let lv = 'ok', sub;
    if (sv.active !== 'active') { lv = 'down'; sub = `${sv.active}${sv.sub ? ' / ' + sv.sub : ''}`; }
    else if (sv.http && !sv.http.ok) { lv = 'warn'; sub = '실행 중이지만 응답 없음' + (sv.http.error ? ` (${sv.http.error})` : ''); }
    else {
      up++;
      sub = sv.since && Date.now() - sv.since < 60000 ? '방금 시작' : `${fmtAgo(sv.since).replace(' 전', '')}째 실행`;
      if (sv.http) sub += ` · ${sv.http.ms}ms`;
      if (sv.memory) sub += ` · ${fmtBytes(sv.memory)}`;
      if (sv.restarts) sub += ` · 재시작 ${sv.restarts}회`;
    }
    const row = el('div', 'svc ' + lv);
    row.append(el('span', 'dot'));
    const main = el('div', 'svc-main');
    main.append(el('div', 'svc-name', sv.label), el('div', 'svc-sub', sub));
    row.append(main);
    const acts = el('div', 'svc-actions');
    if (WEB[sv.unit]) {
      const b = el('button', 'link', '열기');
      b.onclick = () => api.openUrl(WEB[sv.unit](host));
      acts.append(b);
    }
    const lg = el('button', 'link', '로그');
    lg.onclick = () => openLogs(sv.unit, sv.label);
    acts.append(lg);
    if (sv.canRestart) {
      const rb = el('button', 'link danger', '재시작');
      rb.dataset.unit = sv.unit;
      if (armed.has(sv.unit)) { rb.classList.add('armed'); rb.textContent = '정말 재시작?'; acts.classList.add('armed'); }
      rb.onclick = () => restart(sv, rb, acts);
      acts.append(rb);
    }
    row.append(acts);
    box.append(row);
  }
  $('svc-count').textContent = `${up} / ${st.services.length} 정상`;
}

// 재시작: 두 번 눌러야 실행 (3초 안에)
async function restart(sv, btn, acts) {
  if (!btn.classList.contains('armed')) {
    btn.classList.add('armed'); acts.classList.add('armed');
    btn.textContent = '정말 재시작?';
    setTimeout(() => { if (btn.isConnected && btn.classList.contains('armed') && !btn.disabled) { btn.classList.remove('armed'); acts.classList.remove('armed'); btn.textContent = '재시작'; } }, 3000);
    return;
  }
  btn.disabled = true;
  btn.textContent = '재시작 중…';
  const r = await api.restart(sv.unit);
  btn.classList.remove('armed');
  if (r.ok) toast(`${sv.label} 재시작했습니다`);
  else toast(`${sv.label} 재시작 실패: ${r.error}`, true);
}

function renderBackup(b) {
  const badge = $('backup-badge');
  let lv = 'ok', text = '성공';
  if (b.running) { lv = ''; text = '실행 중'; }
  else if (!b.ok) { lv = 'down'; text = '실패'; }
  else if (b.lastEnd && Date.now() - b.lastEnd > 26 * 3600 * 1000) { lv = 'warn'; text = '오래됨'; }
  badge.className = 'badge ' + lv;
  badge.textContent = text;
  const kv = $('backup-kv');
  kv.textContent = '';
  const rows = [
    ['마지막 실행', b.lastEnd ? `${fmtTime(b.lastEnd)} (${fmtAgo(b.lastEnd)})` : '-'],
    ['걸린 시간', b.lastStart && b.lastEnd && b.lastEnd >= b.lastStart ? fmtDur((b.lastEnd - b.lastStart) / 1000) : '-'],
    ['크기', b.size || '-'],
    ['다음 실행', fmtTime(b.next)],
  ];
  const dl = el('dl', 'kv');
  dl.style.margin = '0';
  for (const [k, v] of rows) dl.append(el('dt', null, k), el('dd', null, v));
  kv.replaceWith(dl);
  dl.id = 'backup-kv';
  $('btn-backup-run').disabled = b.running;
}

function renderDocker(list) {
  const card = $('docker-card');
  card.hidden = !list || !list.length;
  const box = $('docker');
  box.textContent = '';
  for (const c of list || []) {
    const r = el('div', 'ctr' + (c.state !== 'running' ? ' bad' : ''));
    r.append(el('span', null, c.name), el('span', 'st', c.status));
    box.append(r);
  }
}

// ─── 로그 ───
async function openLogs(unit, label) {
  logsUnit = unit;
  $('logs-title').textContent = label + ' 로그';
  $('sheet-logs').hidden = false;
  await loadLogs();
}
async function loadLogs() {
  const pre = $('logs-text');
  pre.textContent = '불러오는 중…';
  const r = await api.logs(logsUnit);
  pre.textContent = '';
  if (!r.ok) { pre.textContent = '로그를 불러오지 못했습니다: ' + r.error; return; }
  for (const line of (r.text || '(비어 있음)').split('\n')) {
    const cls = /error|exception|fail|실패|fatal/i.test(line) ? 'err' : /warn|경고/i.test(line) ? 'warn' : null;
    pre.append(el('span', cls, line + '\n'));
  }
  pre.scrollTop = pre.scrollHeight;
}

// ─── 설정 ───
function openSettings() {
  const f = $('settings-form');
  const c = state.config;
  f.host.value = c.host; f.port.value = c.port; f.token.value = ''; f.sshUser.value = c.sshUser; f.vncPort.value = c.vncPort;
  f.tempWarn.value = c.tempWarn; f.diskWarn.value = c.diskWarn; f.memWarn.value = c.memWarn;
  f.notify.checked = !!c.notify; f.autoStart.checked = !!state.autoStart;
  f.token.placeholder = c.hasToken ? '바꾸지 않으려면 비워 두세요' : '여기에 토큰 붙여넣기';
  $('setup-help').hidden = c.hasToken && state.state !== 'setup';
  $('version').textContent = '라파 모니터 v' + state.version;
  $('sheet-settings').hidden = false;
  if (!c.hasToken) f.token.focus();
}
$('settings-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  const btn = $('btn-save');
  btn.disabled = true; btn.textContent = '연결 확인 중…';
  const s = await api.saveSettings({
    host: f.host.value, port: f.port.value, token: f.token.value, sshUser: f.sshUser.value, vncPort: f.vncPort.value,
    tempWarn: f.tempWarn.value, diskWarn: f.diskWarn.value, memWarn: f.memWarn.value,
    notify: f.notify.checked, autoStart: f.autoStart.checked,
  });
  btn.disabled = false; btn.textContent = '저장하고 연결';
  render(s);
  if (s.state === 'online') { $('sheet-settings').hidden = true; toast('라파에 연결되었습니다'); }
  else toast(s.error || '연결하지 못했습니다', true);
});

// ─── 이벤트 ───
document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => { b.closest('.sheet').hidden = true; }));
$('btn-settings').onclick = openSettings;
$('btn-refresh').onclick = async () => {
  const b = $('btn-refresh');
  b.classList.add('spin');
  render(await api.refresh());
  setTimeout(() => b.classList.remove('spin'), 300);
};
$('btn-pin').onclick = async () => { const on = await api.setPinned(!state.pinned); state.pinned = on; $('btn-pin').classList.toggle('on', on); };
$('btn-ssh').onclick = () => api.openSsh();
$('btn-remote').onclick = () => api.openRemote();
$('btn-site').onclick = () => api.openUrl('https://jopo.kr');
$('btn-backup-log').onclick = () => openLogs('jopo-backup', '백업');
$('btn-backup-run').onclick = async () => {
  const b = $('btn-backup-run');
  b.disabled = true;
  const r = await api.runBackup();
  if (r.ok) toast('백업을 시작했습니다 (1분 정도 걸립니다)');
  else { toast('백업 시작 실패: ' + r.error, true); b.disabled = false; }
};
$('btn-logs-reload').onclick = loadLogs;
$('btn-quit').onclick = () => api.quit();
$('btn-update').onclick = () => { $('btn-update').disabled = true; $('btn-update').textContent = '적용 중…'; api.installUpdate(); };
$('btn-check-update').onclick = () => { api.checkUpdate(); toast('업데이트를 확인합니다'); };
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    const open = [...document.querySelectorAll('.sheet')].find((s) => !s.hidden);
    if (open) open.hidden = true; else api.hide();
  }
  if (e.key === 'F5') $('btn-refresh').click();
});

api.onState((s) => {
  render(s);
  if (s.state === 'setup' && !s.config.hasToken && $('sheet-settings').hidden) openSettings();
});
api.getState().then((s) => {
  render(s);
  if (!s.config.hasToken) openSettings();
});
// "n분 전" 표기 갱신
setInterval(() => { if (state) render(state); }, 30000);
