import { openSession } from './core/transport.mjs';
import { getLesson, WORKSPACE_LESSON_ID } from './core/catalog.mjs';
import { exportScore, importScore } from './core/score-package.mjs';
import { icon, esc, viewStyles } from './ui.mjs';

const app = document.querySelector('#app');
const overlays = document.querySelector('#overlays');
const liveMessage = document.querySelector('#toast');
const titles = {materials:'备课中心',desk:'教师控制台',lab:'交互模组库（高级）',system:'技术架构与说明（高级）',workshop:'单题快闪设计（高级）',replay:'课后复盘',student:'学生端',stage:'投影端',remote:'手机遥控'};
const teacherViews = ['materials','desk','lab','workshop','replay','system'];
let teacherExtension = null;
let view = 'materials';
let labTab = null;

const PREFS_KEY = 'polyphony.ui.prefs.v1';
const defaultPrefs = { showAdvancedPrepLogs: false, showRehearsalTools: false, reducedMotion: false };
let uiPrefs = null;

let session, unsubscribe, offStatus, cleanup, toastTimer, restoreFocus;
let pendingPage, lectureKeyboard, qrScript, mountedPage;
let initialSplitRoom = null;
let generation = 0;
let publishingLesson = false;
let railOpen = false;
let classroomStarted = false;
let teacherPassphrase = '';
const mobileShell = matchMedia('(max-width: 850px)');
const roleFor = v => v === 'stage' || v === 'student' ? v : 'teacher';
const brand = '<img class="shell-brand-mark" src="./assets/mark.svg" alt="" width="40" height="40"><span class="shell-brand-name"><b>共演智课</b><span>Polyphony</span></span>';
const readStorage = (key, fallback) => { try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; } };
const writeStorage = (key, value) => { try { localStorage.setItem(key,JSON.stringify(value)); } catch { /* Browser storage may be full. */ } };

function getPrefs() {
  if (!uiPrefs) {
    uiPrefs = { ...defaultPrefs, ...readStorage(PREFS_KEY, {}) };
    document.documentElement.classList.toggle('still', Boolean(uiPrefs.reducedMotion));
  }
  return uiPrefs;
}

function setPrefs(patch) {
  uiPrefs = { ...getPrefs(), ...patch };
  writeStorage(PREFS_KEY, uiPrefs);
  document.documentElement.classList.toggle('still', Boolean(uiPrefs.reducedMotion));
  window.dispatchEvent(new CustomEvent('polyphony:prefs', { detail: { ...uiPrefs } }));
  if (session && roleFor(view) === 'teacher') {
    paintShellStatus();
    if (view === 'desk') paintPage();
  }
  return uiPrefs;
}

function toast(message) {
  clearTimeout(toastTimer);
  liveMessage.textContent = message;
  liveMessage.classList.add('visible');
  toastTimer = setTimeout(() => liveMessage.classList.remove('visible'),3400);
}

function localize(error) {
  const detail = error?.message || String(error);
  if (error?.code === 'teacher-passphrase-required') return '请输入正确的教师口令。';
  if (/teacher desk|teacher session|teacher credential|teacher access/i.test(detail)) return '请在创建课堂的浏览器打开教师台，或扫描教师台的手机遥控二维码。';
  if (/unavailable in this browser/i.test(detail)) return '这个浏览器里没有这间离线课堂，请从创建课堂的同一浏览器打开。';
  if (/valid six|room code/i.test(detail)) return '请输入六位课堂码。';
  if (/room not found|unknown room|no such room/i.test(detail)) return '没有找到这间课堂，请核对课堂码或重新打开邀请链接。';
  if (/failed to fetch|networkerror|classroom server is unavailable/i.test(detail)) return '暂时连不上课堂服务，请检查网络后再试。';
  return detail;
}

const recentKey = () => teacherExtension ? 'polyphony.demo.recent.v1' : 'polyphony.recent.v1';
function recentRooms() {
  const rooms = readStorage(recentKey(), []);
  return Array.isArray(rooms) ? rooms.filter(room => room?.code && room.title) : [];
}
function remember() {
  if (!classroomStarted || !session || roleFor(view) !== 'teacher' || view === 'remote') return;
  const {code,lesson,phase,demo} = session.state;
  const entry = {code,title:session.state.lecture?.title||lesson.title,phase,demo,mode:session.mode,at:Date.now()};
  const records = recentRooms();
  if (records[0]?.code === code && records[0].phase === phase && records[0].title === entry.title &&
      records[0].mode === entry.mode && records[0].demo === demo) return;
  writeStorage(recentKey(),[entry,...records.filter(item => item.code !== code)].slice(0,16));
}

function setAddress(v, code, replace = false, tab = null) {
  const url = new URL(location.href);
  url.search = '';
  url.hash = '';
  url.searchParams.set('view',v);
  if (code) url.searchParams.set('room',code);
  if (v === 'lab' && tab) url.searchParams.set('tab',tab);
  if (url.href !== location.href) history[replace ? 'replaceState' : 'pushState']({},'',url);
}

function focusSelector(element) {
  if (element?.id) return '#' + CSS.escape(element.id);
  for (const key of ['data-focus', 'data-desk-action', 'data-desk-branch']) {
    const value = element?.getAttribute?.(key);
    if (value) return '[' + key + '=' + CSS.escape(value) + ']';
  }
  return null;
}

function closeModal() {
  const dialog = overlays.querySelector('dialog');
  if (!dialog) return;
  dialog.close();
  dialog.remove();
  const origin = restoreFocus?.element;
  const replacement = restoreFocus?.selector && app.querySelector(restoreFocus.selector);
  (origin?.isConnected ? origin : replacement)?.focus?.({preventScroll:true});
  restoreFocus = null;
}

function modal(title, html) {
  closeModal();
  restoreFocus = {element: document.activeElement, selector: focusSelector(document.activeElement)};
  overlays.innerHTML = '<dialog class="overlay-dialog" aria-labelledby="app-dialog-title"><div class="dialog-head"><h2 id="app-dialog-title">'+esc(title)+'</h2><button type="button" class="icon-button" aria-label="关闭对话框" data-dismiss>'+icon('close',20)+'</button></div>'+html+'</dialog>';
  const dialog = overlays.firstElementChild;
  const dismiss = () => { if (dialog.getAttribute('aria-busy') !== 'true') closeModal(); };
  dialog.querySelector('[data-dismiss]').addEventListener('click',dismiss);
  dialog.addEventListener('cancel',e => { e.preventDefault(); dismiss(); });
  dialog.addEventListener('click',e => {
    if (e.target !== dialog) return;
    const bounds = dialog.getBoundingClientRect();
    if (e.clientX < bounds.left || e.clientX > bounds.right || e.clientY < bounds.top || e.clientY > bounds.bottom) dismiss();
  });
  dialog.showModal();
  return dialog;
}

async function withTeacherPassphrase(request) {
  try { return await request(teacherPassphrase); }
  catch (error) { if (error.code !== 'teacher-passphrase-required') throw error; }
  teacherPassphrase = '';
  const dialog = modal('教师口令', `<form data-teacher-confirm><label class="field-caption" for="teacher-passphrase">课堂服务口令</label>
    <input class="field-select" id="teacher-passphrase" name="passphrase" type="password" autocomplete="current-password" required>
    <p class="dialog-feedback" role="status"></p><button type="submit" class="action-primary dialog-full">确认并继续</button></form>`);
  const form = dialog.querySelector('form');
  const input = form.elements.passphrase;
  const submit = form.querySelector('button');
  const feedback = form.querySelector('[role=status]');
  input.focus();
  return new Promise((resolve, reject) => {
    dialog.addEventListener('close', () => reject(new Error('已取消教师口令验证。')), { once:true });
    form.onsubmit = async event => {
      event.preventDefault();
      if (submit.disabled) return;
      const credential = input.value;
      dialog.setAttribute('aria-busy', 'true');
      submit.disabled = input.disabled = true;
      feedback.textContent = '正在验证…';
      try {
        const result = await request(credential);
        if (!dialog.isConnected) { result?.close?.(); return; }
        teacherPassphrase = credential;
        resolve(result);
        closeModal();
      } catch (error) {
        if (!dialog.isConnected) return;
        if (error.code !== 'teacher-passphrase-required') {
          reject(error);
          closeModal();
          return;
        }
        dialog.removeAttribute('aria-busy');
        submit.disabled = input.disabled = false;
        feedback.dataset.kind = 'error';
        feedback.textContent = localize(error);
        input.select();
      }
    };
  });
}

async function copy(value) {
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch {
    const field = document.createElement('textarea');
    const focus = document.activeElement;
    field.style.cssText='position:fixed;opacity:0';
    field.value=value;
    (overlays.querySelector('dialog')||document.body).append(field);
    field.select();
    try { return document.execCommand('copy'); }
    catch { return false; }
    finally {
      field.remove();
      focus?.focus?.({preventScroll:true});
    }
  }
}

function localSurfaceUrl(v) {
  const url = new URL(location.href);
  url.search = '';
  url.hash = '';
  url.searchParams.set('view',v);
  url.searchParams.set('room',session.code);
  return url.href;
}

function openSurface(v) {
  if (!['stage','student'].includes(v)) return;
  window.open(localSurfaceUrl(v),'_blank','noopener');
}

function qrGenerator() {
  if (window.qrcode) return Promise.resolve(window.qrcode);
  return qrScript ??= new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = './assets/qr.js';
    script.onload = () => resolve(window.qrcode);
    script.onerror = () => {
      script.remove();
      qrScript = undefined;
      reject(new Error('二维码加载失败。'));
    };
    document.head.append(script);
  });
}

async function renderInviteCode(dialog, url) {
  const target = dialog.querySelector('#room-qr');
  target.setAttribute('aria-busy', 'true');
  try {
    const makeCode = await qrGenerator();
    if (!dialog.isConnected) return;
    const qr = makeCode(0, 'M');
    qr.addData(url);
    qr.make();
    target.innerHTML = qr.createSvgTag({cellSize:4,margin:16,scalable:true});
  } catch {
    target.hidden = true;
    const fallback = dialog.querySelector('[data-qr-fallback]');
    if (fallback) fallback.hidden = false;
  } finally {
    target.removeAttribute('aria-busy');
  }
}

function invite() {
  const local = session.mode === 'local';
  const projected = !local && view === 'stage';
  const url = session.url('student');
  const code = session.code;
  const body = `
    <p class="dialog-intro">${local ? '在同一浏览器打开学生端，即可体验作答和投影联动。'
      : projected ? '用手机扫描二维码，进入本节课。'
      : '学生可扫码或打开链接加入课堂。使用局域网时，请先连入同一网络。'}</p>
    <div class="invite-layout">
      ${local ? '<div class="invite-symbol">' + icon('smartphone', 40) + '</div>' : '<div id="room-qr" class="room-qr" role="img" aria-label="学生加入二维码"></div>'}
      <div><span class="field-caption">课堂码</span><div class="invite-code">${esc(code)}</div>
        <button class="text-button" type="button" data-copy-code>${icon('copy',14)}复制课堂码</button></div>
    </div>
    ${projected ? `<p class="dialog-intro stage-invite-fallback" data-qr-fallback hidden>可在学生端输入上方课堂码，或<a class="text-button" href="${esc(url)}" target="_blank" rel="noopener">打开学生加入链接</a>。</p>` : ''}
    ${local || projected ? '' : `<label class="field-caption" for="join-link">学生链接</label><div class="input-line">
      <input id="join-link" readonly value="${esc(url)}"><button type="button" class="plain-button" data-copy-link>复制链接</button></div>`}
    ${projected ? '' : `<button type="button" class="action-primary dialog-full" data-open-student>${icon('smartphone',17)}打开学生端${icon('arrow-up-right',16)}</button>`}
    <p class="dialog-feedback" data-copy-status role="status"></p>`;
  const dialog = modal('邀请学生',body);
  dialog.classList.toggle('overlay-stage-invite', projected);
  if (!local) void renderInviteCode(dialog, url);
  const feedback = dialog.querySelector('[data-copy-status]');
  const copyWithFeedback = async (value, label) => {
    const copied = await copy(value);
    feedback.dataset.kind = copied ? 'success' : 'error';
    feedback.textContent = copied ? '已复制' + label : '请选中' + label + '并手动复制。';
  };
  dialog.querySelector('[data-copy-code]').onclick = () => copyWithFeedback(code, '课堂码');
  dialog.querySelector('[data-copy-link]')?.addEventListener('click', () => copyWithFeedback(url, '学生链接'));
  dialog.querySelector('[data-open-student]')?.addEventListener('click', () => openSurface('student'));
}

async function remotePair() {
  const active = session;
  if (active?.mode === 'local') {
    const split = app.querySelector('[data-inline-action=split]');
    if (!split) return toast('请在课件讲台打开同屏演示。');
    if (split.getAttribute('aria-pressed') !== 'true') split.click();
    app.querySelector('[data-companion-view=remote]')?.click();
    return;
  }
  if (!active?.createRemotePair) return;
  const dialog = modal('手机遥控配对', `<p class="dialog-intro">用教师自己的手机扫码。配对链接五分钟内有效，只能使用一次。</p>
    <div id="room-qr" class="room-qr" role="img" aria-label="教师手机遥控二维码" hidden></div>
    <div data-remote-link hidden><label class="field-caption" for="remote-link">配对链接</label><div class="input-line">
      <input id="remote-link" readonly><button type="button" class="plain-button" data-copy-remote>复制</button></div></div>
    <p class="dialog-feedback" role="status">正在生成配对链接…</p>`);
  const feedback = dialog.querySelector('[role=status]');
  try {
    const pair = await active.createRemotePair();
    if (!dialog.isConnected || session !== active) return;
    dialog.querySelector('#remote-link').value = pair.url;
    dialog.querySelector('[data-remote-link]').hidden = false;
    dialog.querySelector('#room-qr').hidden = false;
    const expires = new Date(pair.expiresAt).toLocaleTimeString('zh-CN', { hour:'2-digit', minute:'2-digit' });
    feedback.textContent = '有效至 ' + expires;
    dialog.querySelector('[data-copy-remote]').onclick = async () => {
      if (Date.now() >= pair.expiresAt) {
        feedback.textContent = '链接已过期，请关闭窗口后重新配对。';
        return;
      }
      feedback.textContent = await copy(pair.url) ? '已复制教师配对链接' : '请选择链接并手动复制。';
    };
    await renderInviteCode(dialog, pair.url);
  } catch (error) {
    feedback.dataset.kind = 'error';
    feedback.textContent = localize(error);
  }
}

function roomChooser() {
  const current = session;
  const records = recentRooms();
  const list = records.map(room => `<button type="button" class="recent-room" data-restore="${esc(room.code)}">
    <span><b>${esc(room.title)}</b><small>${esc(room.code)}${room.demo ? ' · 演示' : ''}</small></span>${icon('chevron-right',16)}
  </button>`).join('');
  const dialog = modal('课堂记录', `
    <div class="recent-rooms">${list}</div>
    <details class="prep-options"><summary>按课堂码打开</summary>
      <form data-open-room><label class="field-caption" for="switch-code">课堂码</label><div class="input-line">
        <input id="switch-code" name="room" maxlength="6" minlength="6" pattern="[0-9A-Za-z]{6}" autocomplete="off" required>
        <button type="submit" class="plain-button">打开</button></div></form>
    </details>
    <p class="dialog-feedback" data-room-feedback role="status"></p>`);
  const feedback = dialog.querySelector('[data-room-feedback]');
  async function open(code, target) {
    if (dialog.getAttribute('aria-busy') === 'true') return;
    dialog.setAttribute('aria-busy','true');
    feedback.textContent = '正在打开课堂…';
    try {
      const next = code === current.code ? current : await openSession({ role:'teacher', room:code });
      if (session !== current || !dialog.isConnected) { if (next !== current) next.close(); return; }
      const ended = next.state.lecture ? next.state.lecture.mode === 'ended' : next.state.phase === 'closed';
      activate(next, ended ? 'replay' : 'desk');
      focusSurface();
    } catch (error) {
      if (!dialog.isConnected) return;
      feedback.textContent = localize(error);
      dialog.removeAttribute('aria-busy');
      target?.focus();
    }
  }
  dialog.querySelectorAll('[data-restore]').forEach(button => button.onclick = () => open(button.dataset.restore,button));
  dialog.querySelector('[data-open-room]').onsubmit = event => {
    event.preventDefault();
    open(event.currentTarget.elements.room.value.trim().toUpperCase(),event.submitter);
  };
}

function navLink(name, glyph) {
  const current = (name === view || (name === 'materials' && view === 'workshop')) ? ' aria-current="page"' : '';
  return '<a class="shell-nav-link" data-nav="'+name+'" href="?view='+name+'&amp;room='+esc(session.code)+'"'+current+'>'+icon(glyph,19)+'<span>'+titles[name]+'</span></a>';
}

function paintShellStatus() {
  const startFirst = '先在备课中心载入或生成课件并开始上课，再打开投影端/学生端';
  for (const [selector, title] of [['[data-projector]', '在新窗口打开教室投影大屏'], ['[data-student]', '在新窗口打开学生手机端']]) {
    const button = app.querySelector(selector);
    if (button) {
      button.disabled = !classroomStarted;
      button.title = classroomStarted ? title : startFirst;
    }
  }
  const capsule = app.querySelector('[data-api-status]');
  const summary = session.providerSummary;
  if (capsule) capsule.textContent = summary?.configured ? (summary.model ?? '已连接 AI 模型') :
    summary?.fastConfigured ? '已连接快速模型' : '本地离线模式（未配密钥）';
  const status = app.querySelector('[data-shell-status]');
  if (!status) return;
  const local = session.mode === 'local';
  const connected = session.connected !== false;
  const label = local ? '本机单机模式' : connected ? '联机已连接' : '正在连接课堂…';
  const mode = status.querySelector('[data-mode]');
  if (mode.textContent !== label) mode.textContent = label;
  status.dataset.connection = local ? 'local' : connected ? 'online' : 'pending';
}

function settingsDialog() {
  const prefs = getPrefs();
  const summary = session.providerSummary;
  const apiText = summary?.configured ? `已连接：${summary.model ?? '主模型'}` :
    summary?.fastConfigured ? '已连接快速辅助模型' : '当前使用本地离线编排（无需密钥也能正常备课）';
  const dialog = modal('课堂设置', `
    <div class="settings-hub">
      <section class="settings-group">
        <h3>AI 模型连接</h3>
        <p class="settings-note">${esc(apiText)}</p>
        <div class="settings-row-actions">
          <button type="button" class="plain-button" data-api-hub>配置 AI 模型接口</button>
        </div>
      </section>
      <section class="settings-group">
        <h3>课堂与设备</h3>
        <div class="settings-row-actions">
          <button type="button" class="plain-button" data-settings-rooms>历史课堂记录</button>
          ${classroomStarted ? '<button type="button" class="plain-button" data-settings-remote>教师手机遥控配对</button>' : ''}
        </div>
        <label class="settings-toggle">
          <input type="checkbox" data-pref="reducedMotion" ${prefs.reducedMotion ? 'checked' : ''}>
          <span><b>减少界面动效</b><small>关闭翻页和卡片过渡动画，适合老旧电脑或偏好静态画面的场景。</small></span>
        </label>
      </section>
      <section class="settings-group settings-group--advanced">
        <h3>高级与调试工具 <small>上课默认隐藏</small></h3>
        <label class="settings-toggle">
          <input type="checkbox" data-pref="showAdvancedPrepLogs" ${prefs.showAdvancedPrepLogs ? 'checked' : ''}>
          <span><b>备课页显示 AI 编排详细日志</b><small>展开底层五阶段编排看板与工具调用轨迹，便于核查生成细节。</small></span>
        </label>
        <label class="settings-toggle">
          <input type="checkbox" data-pref="showRehearsalTools" ${prefs.showRehearsalTools ? 'checked' : ''}>
          <span><b>控制台显示模拟演练工具</b><small>在控制台底部常驻「注入模拟作答」和「重置本页互动」，方便课前彩排。</small></span>
        </label>
        <div class="settings-advanced-links">
          <button type="button" class="plain-button" data-settings-nav="lab">交互模组库</button>
          <button type="button" class="plain-button" data-settings-nav="workshop">单题快闪设计</button>
          <button type="button" class="plain-button" data-settings-nav="system">技术架构说明</button>
        </div>
      </section>
    </div>`);
  dialog.querySelector('[data-api-hub]').onclick = () => modelApiDialog(() => {
    paintShellStatus();
    if (view === 'desk' && session.state.lecture) paintPage();
  });
  dialog.querySelector('[data-settings-rooms]').onclick = () => roomChooser();
  dialog.querySelector('[data-settings-remote]')?.addEventListener('click', () => { closeModal(); void remotePair(); });
  dialog.querySelectorAll('[data-pref]').forEach(input => {
    input.onchange = () => {
      setPrefs({ [input.dataset.pref]: input.checked });
      toast('设置已更新');
    };
  });
  dialog.querySelectorAll('[data-settings-nav]').forEach(btn => {
    btn.onclick = () => go(btn.dataset.settingsNav);
  });
}

function paintShell() {
  clearPage();
  setRail(false, false);
  const standalone = roleFor(view) !== 'teacher' || view === 'remote';
  document.body.classList.toggle('standalone', standalone);
  if (standalone) {
    app.innerHTML = view === 'remote' ? '<main id="surface" class="remote-surface" tabindex="-1"></main>' : '<main id="surface"></main>';
    return;
  }

  const isConsole = view === 'desk';
  app.innerHTML = `<div class="workspace shell-workspace"><a class="shell-skip" href="#surface">跳到页面内容</a>
    <aside id="rail" class="shell-rail" aria-label="教师导航">
      <div class="shell-brand-row"><a class="shell-brand" href="?view=materials&amp;room=${esc(session.code)}" data-nav="materials" aria-label="共演智课 · 备课中心">${brand}</a>
        <button type="button" class="shell-drawer-close" data-rail-close aria-label="收起导航">${icon('close',20)}</button></div>
      <nav class="shell-nav" aria-label="主教学流程"><div class="shell-nav-group">
        ${navLink('materials','book')}${navLink('desk','desk')}${navLink('replay','replay')}
      </div></nav>
      <div class="shell-rail-footer">
        <button type="button" class="shell-nav-link shell-settings-trigger" data-settings-open>${icon('settings',18)}<span>设置与高级工具</span></button>
        <div class="shell-connection" data-shell-status role="status"><i aria-hidden="true"></i><span data-mode></span></div>
      </div>
    </aside>
    <button type="button" class="shell-scrim" data-rail-close tabindex="-1" aria-label="收起导航"></button>
    <div class="shell-main"><header class="shell-header"><div class="shell-header-inner">
      <div class="shell-header-left">
        <button type="button" class="shell-drawer-open" data-rail-open aria-label="展开导航" aria-controls="rail" aria-expanded="false">${icon('menu',21)}</button>
        <strong class="shell-current">${titles[view]}</strong>
      </div>
      <nav class="surface-switcher" aria-label="三端视图切换">
        <button type="button" data-surface-console aria-pressed="${isConsole}">${icon('desk',15)}<span>控制台</span></button>
        <button type="button" data-projector ${classroomStarted ? '' : 'disabled'} title="${classroomStarted ? '在新窗口打开教室投影大屏' : '先在备课中心载入或生成课件并开始上课，再打开投影端/学生端'}">${icon('monitor',15)}<span>投影端</span>${icon('arrow-up-right',13)}</button>
        <button type="button" data-student ${classroomStarted ? '' : 'disabled'} title="${classroomStarted ? '在新窗口打开学生手机端' : '先在备课中心载入或生成课件并开始上课，再打开投影端/学生端'}">${icon('smartphone',15)}<span>学生端</span>${icon('arrow-up-right',13)}</button>
      </nav>
      <div class="shell-header-actions">
        <button type="button" class="shell-room-button" data-invite>${icon('scan',15)}<span>课堂码</span></button>
        <button type="button" class="shell-room-button shell-settings-btn" data-settings-open aria-haspopup="dialog">${icon('settings',15)}<span>设置</span></button>
      </div>
    </div></header><main id="surface" class="content shell-content" tabindex="-1"></main></div></div>`;

  for (const link of app.querySelectorAll('[data-nav]')) link.onclick = event => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    go(link.dataset.nav);
  };
  app.querySelector('[data-rail-open]').onclick = () => setRail(true);
  for (const button of app.querySelectorAll('[data-rail-close]')) button.onclick = () => setRail(false);
  app.querySelector('[data-surface-console]')?.addEventListener('click', () => {
    if (view !== 'desk') go('desk');
  });
  app.querySelector('[data-projector]')?.addEventListener('click',()=>openSurface('stage'));
  app.querySelector('[data-student]')?.addEventListener('click',()=>openSurface('student'));
  app.querySelector('[data-invite]')?.addEventListener('click',invite);
  for (const btn of app.querySelectorAll('[data-settings-open]')) btn.onclick = () => settingsDialog();
  teacherExtension?.mountHeader?.(app.querySelector('.shell-header-actions'), context, openMaterialFile);
  paintShellStatus();
  setRail(false, false);
}

function setRail(open, moveFocus = true) {
  const wasOpen = railOpen;
  railOpen = mobileShell.matches && open;
  document.body.classList.toggle('shell-drawer-visible', railOpen);
  const workspace = app.querySelector('.shell-workspace');
  if (!workspace) return;
  const rail = workspace.querySelector('#rail');
  const trigger = workspace.querySelector('[data-rail-open]');
  workspace.classList.toggle('rail-expanded', railOpen);
  rail.inert = mobileShell.matches && !railOpen;
  rail.hidden = rail.inert;
  workspace.querySelector('.shell-main').inert = railOpen;
  workspace.querySelector('.shell-skip').inert = railOpen;
  trigger.setAttribute('aria-expanded', String(railOpen));
  if (railOpen) {
    rail.setAttribute('role', 'dialog');
    rail.setAttribute('aria-modal', 'true');
  } else {
    rail.removeAttribute('role');
    rail.removeAttribute('aria-modal');
  }
  if (!moveFocus) return;
  if (railOpen) {
    const close = rail.querySelector('[data-rail-close]');
    close.focus({ preventScroll: true });
    if (document.activeElement !== close) requestAnimationFrame(() => {
      if (railOpen && close.isConnected && !rail.contains(document.activeElement)) close.focus({ preventScroll: true });
    });
  }
  if (!railOpen && wasOpen) {
    const target = mobileShell.matches ? trigger : rail.querySelector('[aria-current="page"]');
    target?.focus({ preventScroll: true });
  }
}

async function startLesson(lesson) {
  if (publishingLesson) throw new Error('正在创建课堂，请稍候。');
  const active = session;
  const built = getLesson(lesson.id);
  const canonical = built && JSON.stringify(built) === JSON.stringify(lesson);
  const prepared = canonical ? built : importScore(exportScore(built ? { ...lesson, id: 'import-' + lesson.id } : lesson));
  let next;
  publishingLesson = true;
  try {
    next = await withTeacherPassphrase(passphrase => active.newRoom({lessonId:built?.id || WORKSPACE_LESSON_ID,demo:false,passphrase}));
    if (!canonical) await next.command('loadLesson',{lesson:prepared});
    if (session !== active) throw new Error('当前课堂已切换，请重新发布互动配置。');
    activate(next,'desk');
    focusSurface();
    toast('互动配置已发布，新课堂已开启');
  } catch (error) {
    next?.close();
    throw error;
  } finally {
    publishingLesson = false;
  }
}

async function startLecture(lecture, { experiment = false, initialSplit = false, prepare } = {}) {
  if (publishingLesson) throw new Error('正在创建课堂，请稍候。');
  publishingLesson=true;
  const active=session;
  let next;
  try {
    next=await withTeacherPassphrase(passphrase => active.newRoom({lecture,demo:false,passphrase}));
    if (experiment) await next.command('lectureExperimentStart',{expectedLectureIndex:next.state.lecture.index,expectedLectureTurn:next.state.lecture.turn});
    if (experiment && next.state.experiment?.kind === 'light' && next.state.experiment.step === 'draw') {
      await next.command('lectureExperimentAct',{action:'fit',target:next.state.experiment.target,
        expectedLectureIndex:next.state.lecture.index,expectedLectureTurn:next.state.lecture.turn});
    }
    if (prepare) await prepare((type, payload) => context(next, 'desk').command(type, payload));
    if (session!==active) throw new Error('备课房间已切换，请重新打开讲义。');
    initialSplitRoom = initialSplit ? next.code : null;
    activate(next, next.state.lecture.mode === 'ended' ? 'replay' : 'desk');focusSurface();
    return {code:next.code};
  } catch(error) {next?.close();throw error;}
  finally {publishingLesson=false;}
}

function context(active = session, surface = view) {
  const snapshot = active.state;
  return {state:snapshot,mode:active.mode,connected:active.connected,remote:surface==='remote',participantId:active.participantId,tab:labTab,esc,icon,toast,copy,go,invite,open:openSurface,url:v=>active.url(v),
    prefs: getPrefs(), setPrefs, openSettings: settingsDialog,
    demonstration: Boolean(teacherExtension) && surface !== 'materials', configureModel: modelApiDialog,
    initialSplit: surface === 'desk' && active.code === initialSplitRoom,
    remotePair: active.mode === 'server' ? remotePair : null,
    openCompanion: surface === 'desk' && snapshot.lecture ? async seat => {
      const remote = seat === 'remote';
      const companion = await openSession({role:remote ? 'teacher' : 'student', room:active.code, seat:remote ? undefined : seat});
      return {
        context: () => context(companion, remote ? 'remote' : 'student'),
        subscribe: companion.subscribe,
        subscribeStatus: companion.subscribeStatus,
        close: () => companion.close(),
      };
    } : null,
    regeneratePage:payload=>active.regeneratePage(payload),
    reviseSlide:(payload,options)=>active.reviseSlide(payload,options),
    askPeer:snapshot.lecture ? ()=>active.askPeer(snapshot.lecture.index,snapshot.lecture.turn) : null,
    startLecture,startLesson,getState:()=>active.state,getRoomState:()=>active.state,getFrame:index=>active.getFrame(index),
    get providerSummary(){return active.providerSummary;},runHarness:(material,options)=>active.runHarness(material,options),authorDeck:(spec,options)=>active.authorDeck(spec,options),
    adaptMaterial:(material,options)=>active.adaptMaterial(material, teacherExtension?.adaptOptions?.(material,options) ?? options),
    searchMedia:(input,options)=>active.searchMedia(input,options),
    quickTriage:(options)=>active.quickTriage(snapshot.lecture.index,snapshot.lecture.turn,options),
    materialRendering:!!active.materialRendering,
    importMaterial:file=>withTeacherPassphrase(passphrase => active.importMaterial(file,passphrase)),planLecture:material=>active.planLecture(material),
    modelAvailable:active.mode === 'server' && Boolean(active.providerSummary?.configured ?? active.assistedComposition),
    analysisAvailable:active.mode === 'server' && Boolean(active.providerSummary?.configured || active.providerSummary?.fastConfigured),
    aiOutputMode:active.aiOutputMode,compose:input=>active.compose(input),
    command:async(type,payload={})=>{const result = await active.command(type,{...payload,expectedRound:snapshot.round,expectedLessonId:snapshot.lessonId,
      ...(snapshot.lecture&&{expectedLectureIndex:snapshot.lecture.index,expectedLectureTurn:snapshot.lecture.turn})});
      if (active === session && roleFor(view) === 'teacher') {
        classroomStarted = true;
        writeStorage('polyphony.workspace.pending.v1', readStorage('polyphony.workspace.pending.v1', []).filter(code => code !== active.code));
        remember(); paintShellStatus();
      }
      return result;}};
}



function modelApiDialog(onUpdate) {
  const active = session;
  const summary = active.providerSummary ?? {};
  const outputOptions = '<option value="json_object">标准格式（推荐，通用兼容）</option><option value="json_schema">严格结构模式</option><option value="text">纯文本兼容模式</option>';
  const dialog = modal('连接 AI 备课模型', `<p class="dialog-intro">填入模型接口即可启用 AI 自动备课与课堂难点提示；不配置也可直接使用本地离线模式。</p>
    <form class="v3-provider-form" autocomplete="off">
      <label>常用平台预设<select name="preset"><option value="custom">自定义 / 校园网接口</option><option value="openai">OpenAI</option><option value="deepseek">DeepSeek</option><option value="qwen">通义千问 Qwen</option><option value="gemini">Gemini</option></select></label>
      <label>接口地址<input type="url" name="baseUrl" maxlength="8000" placeholder="https://api.example.com/v1"></label>
      <label>主备课模型名称<input name="model" maxlength="8000" value="${esc(summary.model ?? '')}" placeholder="例如：qwen-plus / deepseek-v4-pro"></label>
      <label>访问密钥（API Key）<input type="password" name="key" maxlength="8000" autocomplete="new-password" placeholder="${summary.configured ? '留空沿用当前已填密钥' : '粘贴你的密钥'}"></label>
      <label>返回格式<select name="outputMode">${outputOptions}</select></label>
      <details class="prep-options">
        <summary>可选：配置快速辅助模型（用于课中快速归纳）</summary>
        <fieldset class="fast-provider-settings">
          <legend>快速辅助模型</legend>
          <div class="fast-provider-grid">
            <label>快速模型名称<input name="fastModel" maxlength="8000" placeholder="填写模型名即可启用"></label>
            <label>快速模型地址<input type="url" name="fastBaseUrl" maxlength="8000" placeholder="留空沿用主模型地址"></label>
            <label>快速模型密钥<input type="password" name="fastKey" maxlength="8000" autocomplete="new-password" placeholder="同平台可留空"></label>
            <label>快速模型格式<select name="fastOutputMode"><option value="">沿用当前设置</option><option value="inherit">与主模型一致</option>${outputOptions}</select></label>
          </div>
          <div class="fast-provider-actions"><span data-fast-provider-status></span>
            <button class="v3-subtle" type="button" data-provider-fast-test>测试快速模型</button>
            <button class="v3-subtle" type="button" data-provider-fast-disable>停用快速模型</button>
          </div>
        </fieldset>
      </details>
      <p class="v3-secret-note">密钥仅保存在当前${active.mode === 'local' ? '浏览器页面' : '服务'}内存中，关闭后自动清除。</p>
      <div class="v3-dialog-actions"><button class="v3-subtle" type="button" data-provider-clear>清除配置</button><button class="v3-subtle" type="button" data-provider-test>测试连接</button><button class="v3-primary" type="submit">保存设置</button></div>
      <p role="status" data-provider-feedback></p>
    </form>`);
  const form = dialog.querySelector('form');
  const feedback = form.querySelector('[data-provider-feedback]');
  const disableFast = form.querySelector('[data-provider-fast-disable]');
  const renderStatus = provider => {
    form.querySelector('[data-fast-provider-status]').textContent = provider?.fastConfigured ? '已配置' : '未配置';
    disableFast.hidden = !provider?.fastConfigured;
  };
  renderStatus(summary);
  form.elements.outputMode.value = summary.outputMode ?? 'json_object';
  const presets = { openai: ['https://api.openai.com/v1', 'gpt-4.1-mini'], deepseek: ['https://api.deepseek.com/v1', 'deepseek-v4-pro'], qwen: ['https://dashscope.aliyuncs.com/compatible-mode/v1', 'qwen-plus'], gemini: ['https://generativelanguage.googleapis.com/v1beta/openai', 'gemini-2.5-flash'] };
  form.elements.preset.onchange = () => {
    const preset = presets[form.elements.preset.value];
    if (preset) [form.elements.baseUrl.value, form.elements.model.value] = preset;
  };
  const settings = () => {
    const data = Object.fromEntries(new FormData(form));
    const input = { outputMode: data.outputMode };
    for (const name of ['baseUrl', 'model', 'key', 'fastModel', 'fastBaseUrl', 'fastKey']) {
      if (data[name].trim()) input[name] = data[name];
    }
    if (data.fastOutputMode) input.fastOutputMode = data.fastOutputMode === 'inherit' ? '' : data.fastOutputMode;
    return input;
  };
  const perform = async action => {
    if (!['clear', 'disableFast'].includes(action) && !form.reportValidity()) return;
    const test = action === 'main' || action === 'fast';
    const input = action === 'clear' ? { clear: true } : action === 'disableFast' ? { fastModel: '' } : settings();
    if (test) Object.assign(input, { test: true, testOnly: true, testTier: action });
    dialog.setAttribute('aria-busy', 'true');
    for (const button of form.querySelectorAll('button')) button.disabled = true;
    feedback.textContent = test ? '正在测试连接（最多 12 秒）…' : '正在保存当前会话…';
    try {
      const result = await active.configureProvider(input);
      feedback.textContent = action === 'clear' ? '已恢复默认配置。' : action === 'disableFast' ? '已关闭快速模型。' :
        test ? `${action === 'fast' ? '快速模型' : '主模型'}连接测试通过。` : '已保存当前会话。';
      if (!test) {
        form.elements.key.value = form.elements.fastKey.value = '';
        form.elements.fastModel.value = form.elements.fastBaseUrl.value = form.elements.fastOutputMode.value = '';
        if (action === 'clear') {
          form.elements.baseUrl.value = '';
          form.elements.model.value = result.providerSummary?.model ?? '';
          form.elements.outputMode.value = result.providerSummary?.outputMode ?? 'json_object';
        }
        renderStatus(result.providerSummary);
        if (session === active) { paintShellStatus(); onUpdate?.(); }
      }
    } catch (error) { feedback.textContent = localize(error); }
    finally {
      dialog.removeAttribute('aria-busy');
      for (const button of form.querySelectorAll('button')) button.disabled = false;
    }
  };
  form.onsubmit = event => { event.preventDefault(); void perform('save'); };
  form.querySelector('[data-provider-test]').onclick = () => perform('main');
  form.querySelector('[data-provider-fast-test]').onclick = () => perform('fast');
  form.querySelector('[data-provider-clear]').onclick = () => perform('clear');
  disableFast.onclick = () => perform('disableFast');
}


const pages = {
  materials: {
    styles: ['lecture-stage', 'material-science', 'material-workspace'],
    load: () => import('./views/material-workspace.mjs').then(module => module.renderMaterialWorkspace),
  },
  lab: { styles:['lab','challenge-lab','cognition'], load:()=>import('./views/lab.mjs').then(module=>module.renderLab) },
  system: { styles:['lab'], load:()=>import('./views/system.mjs').then(module=>module.renderSystem) },
  desk: { styles: ['desk'], load: () => import('./views/desk.mjs').then(module => module.renderDesk) },
  student: { styles: ['student'], load: () => import('./views/student.mjs').then(module => module.renderStudent) },
  stage: { styles: ['cognition','surfaces'], load: () => import('./views/surfaces.mjs').then(module => module.renderStage) },
  workshop: { styles: ['workshop'], load: () => import('./views/workshop.mjs').then(module => module.renderWorkshop) },
  replay: { styles: ['cognition','replay'], load: () => import('./views/replay.mjs').then(module => module.renderReplay) },
};
pages.remote = pages.desk;

const lecturePages = Object.fromEntries(['desk', 'student', 'stage'].map(name => [name, {
  styles: [...pages[name].styles, 'material-science', 'lecture-stage', 'lecture-room', 'challenge-lab'],
  load: () => import('./views/lecture-room.mjs').then(module => {
    lectureKeyboard = module.lectureKeyboard;
    return module.renderLectureRoom;
  }),
}]));
lecturePages.remote = lecturePages.desk;

const loadedStyles = new Map();
function loadStyle(name) {
  const cached = loadedStyles.get(name);
  if (cached) return cached.ready;

  const embedded = document.querySelector(`template[data-view-style="${name}"]`);
  const element = embedded ? embedded.content.firstElementChild.cloneNode(true) : document.createElement('link');
  const ready = embedded ? Promise.resolve() : new Promise((resolve, reject) => {
    element.rel = 'stylesheet';
    element.href = `./views/${name}.css`;
    element.onload = resolve;
    element.onerror = () => {
      loadedStyles.delete(name);
      element.remove();
      reject(new Error(`样式载入失败：${name}`));
    };
  });
  loadedStyles.set(name, {element, ready});
  const next = viewStyles.slice(viewStyles.indexOf(name) + 1).find(key => loadedStyles.has(key));
  document.head.insertBefore(element, loadedStyles.get(next)?.element ?? null);
  return ready;
}

function preparePage(page) {
  if (page.render) return Promise.resolve();
  return page.loading ??= Promise.all([page.load(), ...page.styles.map(loadStyle)]).then(([render]) => {
    page.render = render;
  }, error => {
    page.loading = undefined;
    throw error;
  });
}

async function openMaterialFile(file) {
  if (view !== 'materials') go('materials');
  const root = app.querySelector('#surface');
  await preparePage(pages.materials);
  if (view !== 'materials' || !root?.isConnected) throw new Error('备课工作区已切换，请重新载入。');
  const field = root.querySelector('[data-file]');
  if (!field || root.querySelector('[data-cancel-authoring], [data-upload]:disabled, [data-source-mode]:disabled')) {
    throw new Error('当前备课任务尚未完成，请稍后载入。');
  }
  const selection = new DataTransfer();
  selection.items.add(file);
  field.files = selection.files;
  field.dispatchEvent(new Event('change', { bubbles: true }));
}

function clearPage() {
  if (typeof cleanup==='function') cleanup();
  cleanup = pendingPage = mountedPage = undefined;
}

function paintPage() {
  const root = app.querySelector('#surface');
  if (!root) return;
  const page = (session.state.lecture && lecturePages[view]) || pages[view];
  document.title='共演智课 · Polyphony · '+titles[view];
  if (page.render) {
    const keepFocus = (view === 'stage' || view === 'system') && root.contains(document.activeElement);
    const control = keepFocus ? focusSelector(document.activeElement) : null;
    const same = mountedPage?.root === root && mountedPage.view === view && mountedPage.render === page.render;
    if (!same) clearPage();
    if (!same || !['materials','lab','workshop','system'].includes(view)) {
      cleanup = page.render(root, context(), roleFor(view));
      if (view === 'desk' && session.code === initialSplitRoom) initialSplitRoom = null;
      mountedPage = {root,view,render:page.render};
    }
    if (control) root.querySelector(control)?.focus({preventScroll:true});
    return;
  }
  if (pendingPage?.root === root && pendingPage.page === page) return;
  clearPage();
  const pending = pendingPage = {root, page};
  root.innerHTML = '<div class="shell-view-state" role="status">正在载入页面…</div>';
  preparePage(page).then(() => {
    if (pendingPage === pending && root.isConnected) paintPage();
  }, () => {
    if (pendingPage !== pending || !root.isConnected) return;
    root.innerHTML = '<div class="shell-view-state"><p role="alert">暂时无法载入此页面。</p><button type="button" class="plain-button">重新载入</button></div>';
    root.querySelector('button').onclick = () => location.reload();
  });
}

function go(v,tab=null) {
  if(!teacherViews.includes(v) || roleFor(view)!=='teacher') return;
  view=v; labTab=tab; closeModal(); setAddress(view,session.code,false,tab);
  paintShell(); paintPage();
  focusSurface();
}

function focusSurface() {
  document.querySelector('#surface')?.focus({preventScroll:true});
  window.scrollTo({top:0,behavior:'instant'});
}

function activate(next,v,replace=false,started=true) {
  unsubscribe?.(); offStatus?.();
  if(session && session!==next) session.close();
  session=next; view=v;
  classroomStarted = started;
  const pending = readStorage('polyphony.workspace.pending.v1', []).filter(code => code !== next.code);
  if (!started) pending.push(next.code);
  writeStorage('polyphony.workspace.pending.v1', pending.slice(-32));
  closeModal(); setAddress(view,session.code,replace,labTab); remember();
  paintShell(); paintPage();
  unsubscribe=session.subscribe(()=>{
    remember();
    paintShellStatus();
    if (!['lab','workshop','materials'].includes(view)) paintPage();
  });
  offStatus=session.subscribeStatus?.(()=>{
    paintShellStatus();
    if (['stage','student','remote'].includes(view)) paintPage();
  });
}

function errorPage(message, code) {
  setRail(false, false);
  document.body.classList.remove('standalone');
  if (view === 'remote') {
    app.innerHTML = '<main class="shell-entry"><section class="shell-entry-card"><h1>手机遥控</h1><p class="shell-entry-hint" role="alert">'+esc(message || '请扫描教师台生成的二维码。')+'</p></section></main>';
    return;
  }
  const role = roleFor(view);
  const entry = {
    teacher: { kind:'教师控制台', symbol:'desk', title:'进入教师控制台', hint:'使用创建课堂的浏览器即可恢复控场，或直接开启新课堂。', action:'打开控制台' },
    stage: { kind:'教室投影端', symbol:'monitor', title:'连接教室投影大屏', hint:'输入老师提供的 6 位课堂码，即可在大屏同步展示本节课。', action:'打开投影大屏' },
    student: { kind:'学生加入端', symbol:'smartphone', title:'加入互动课堂', hint:'输入老师提供的 6 位课堂码，跟着课件一起参与答题。', action:'进入课堂' },
  }[role];
  const recent = role === 'teacher' && recentRooms().find(item => item.code !== code);
  const roleSwitch = `<nav class="shell-entry-roles" aria-label="切换登录身份">
    <a href="?view=materials" ${role === 'teacher' ? 'aria-current="page"' : ''}>教师控制台</a>
    <a href="?view=stage${code ? '&amp;room=' + esc(code) : ''}" ${role === 'stage' ? 'aria-current="page"' : ''}>投影端</a>
    <a href="?view=student${code ? '&amp;room=' + esc(code) : ''}" ${role === 'student' ? 'aria-current="page"' : ''}>学生端</a>
  </nav>`;
  app.innerHTML = '<main class="shell-entry" aria-labelledby="shell-entry-title"><div class="shell-entry-card">'+
    '<div class="shell-entry-top"><div class="shell-brand">'+brand+'</div><span class="shell-entry-role">'+icon(entry.symbol,15)+entry.kind+'</span></div>'+
    roleSwitch+
    '<h1 id="shell-entry-title">'+entry.title+'</h1><p class="shell-entry-hint">'+entry.hint+'</p>'+
    (message ? '<p class="shell-entry-error" role="alert">'+esc(message)+'</p>' : '')+
    '<form id="entry-form"><label for="room-input">六位课堂码</label><input class="shell-entry-code" id="room-input" name="room" maxlength="6" minlength="6" pattern="[0-9A-Za-z]{6}" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="ABC123" required value="'+esc(code || '')+'">'+
    '<button type="submit" class="action-primary shell-entry-submit"><span>'+entry.action+'</span>'+icon('arrow-right',17)+'</button></form>'+
    (role === 'teacher' ? '<div class="shell-entry-recovery">'+
        (recent ? '<button type="button" class="plain-button" data-entry-recent><span>返回上次课堂</span></button>' : '')+
        '<button type="button" class="text-button shell-entry-reset"><span>开启新课堂</span></button></div>' : '')+'</div></main>';
  const form = app.querySelector('#entry-form');
  const input = form.querySelector('#room-input');
  const submit = form.querySelector('[type="submit"]');
  const reset = app.querySelector('.shell-entry-reset');
  const resume = app.querySelector('[data-entry-recent]');
  function submitEntry(target, room, button, pending) {
    form.setAttribute('aria-busy', 'true');
    input.readOnly = true;
    submit.disabled = true;
    if (reset) reset.disabled = true;
    if (resume) resume.disabled = true;
    button.querySelector('span').textContent = pending;
    connect(target, room);
  }
  form.onsubmit = event => {
    event.preventDefault();
    submitEntry(view, input.value.trim().toUpperCase(), submit, '正在连接…');
  };
  if (reset) reset.onclick = () => submitEntry('materials', null, reset, '正在打开…');
  if (resume) resume.onclick = () => submitEntry('desk', recent.code, resume, '正在返回…');
  if (message) input.focus({ preventScroll:true });
}

function takeRemoteClaim(v) {
  if (v !== 'remote') return null;
  const url = new URL(location.href);
  const claim = new URLSearchParams(url.hash.slice(1)).get('claim');
  if (claim !== null) {
    url.hash = '';
    history.replaceState(null, '', url);
  }
  return claim;
}

async function connect(v,code,claim = takeRemoteClaim(v)) {
  const token=++generation;
  const role=roleFor(v);
  if (session) {
    closeModal();
    setRail(false, false);
    unsubscribe?.();
    offStatus?.();
    clearPage();
    session.close();
    session = unsubscribe = offStatus = undefined;
    app.innerHTML = '<main class="initial" role="status"><img src="./assets/mark.svg" alt=""><p>正在打开课堂…</p></main>';
  }
  if(role!=='teacher' && !code) {view=v;errorPage('',null);return;}
  if (!Object.hasOwn(lecturePages, v)) void preparePage(pages[v]).catch(() => {});
  try {
    const request = passphrase => openSession({role,room:code,demo:false,lessonId:WORKSPACE_LESSON_ID,remote:v==='remote',claim,passphrase});
    const next = role === 'teacher' && !code && v !== 'remote' ? await withTeacherPassphrase(request) : await request(teacherPassphrase);
    if(token!==generation) {next.close();return;}
    activate(next,v,true,!!code && !readStorage('polyphony.workspace.pending.v1', []).includes(next.code));
  } catch(error) {if(token===generation){view=v;errorPage(localize(error),code);}}
}

window.addEventListener('popstate',()=>{
  const params=new URL(location.href).searchParams;
  const v = requestedView(params);
  const code=params.get('room');
  const claim=takeRemoteClaim(v);
  labTab=params.get('tab');
  if(!claim && session && session.code===code && roleFor(view)===roleFor(v) && (v!=='remote' || session.mode==='server')) {view=v;closeModal();paintShell();paintPage();}
  else connect(v,code,claim);
});
mobileShell.addEventListener('change', () => setRail(false));
window.addEventListener('keydown', event => {
  if (!railOpen && session?.state.lecture && view==='desk') lectureKeyboard?.(event,context(),app.querySelector('#surface'));
  if (!railOpen) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    setRail(false);
  }
  if (event.key !== 'Tab') return;
  const focusable = app.querySelectorAll('#rail a[href], #rail button:not([disabled])');
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last?.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first?.focus();
  }
});
window.addEventListener('pagehide', event => {
  if (event.persisted) return;
  clearPage();
  session?.close();
});
function requestedView(params) {
  const requested = params.get('view');
  if ((requested === 'desk' || requested === 'replay') && !params.has('room')) return 'materials';
  if (Object.hasOwn(titles, requested)) return requested;
  return params.has('room') && !requested ? 'desk' : 'materials';
}

export function startApplication({ extension = null } = {}) {
  teacherExtension = extension;
  const query = new URL(location.href).searchParams;
  view = requestedView(query);
  labTab = query.get('tab');
  void connect(view, query.get('room'));
}
