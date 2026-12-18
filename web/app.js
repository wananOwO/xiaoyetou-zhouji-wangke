/* 职教助手 —— 账号密码登录（滑块是官方的，由界面弹出来给用户自己滑）+ 刷课 + 日志
 * 引擎直接跑在这个页面里（web/engine-api.mjs），没有服务端、没有网络层。 */
import { normalizeCaptchaParam } from './captcha.mjs';
import { clearDiagnostics, diagnosticReason, diagnosticText, logDiagnostic } from './core/diagnostics.mjs';

(() => {
  const $ = (s) => document.querySelector(s);
  const $$ = (s) => [...document.querySelectorAll(s)];
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  let localApi = null;
  async function getLocal() {
    if (!localApi) localApi = await import('./engine-api.mjs');
    return localApi;
  }

  const APP_VERSION = 'v0.5.1';
  const state = {
    accountId: null, courses: [], domains: [], picked: new Set(), domain: 'all',
    task: null, sync: null, syncing: false, page: 'courses', captcha: null,
  };
  const icon = (name) => `<svg class="ico" aria-hidden="true"><use href="#i-${name}"/></svg>`;
  const keyOf = (c) => JSON.stringify([c.domain, c.courseId, c.courseInfoId || '', c.classId || c.clazzId || '']);
  const accountUrl = (path) => `/api/accounts/${state.accountId}/${path}`;
  const isActive = () => ['running', 'paused', 'pending'].includes(state.task?.status);
  const formatTime = (date) => new Date(date).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' });
  const domainName = (id) => state.domains.find((d) => d.domain === id)?.short || id;

  function applyTheme(theme) {
    const light = theme === 'light';
    document.documentElement.dataset.theme = theme;
    document.querySelector('meta[name="theme-color"]').content = light ? '#f3f7fd' : '#101828';
    $$('.theme').forEach((btn) => {
      btn.setAttribute('aria-label', light ? '切换到夜间模式' : '切换到白天模式');
      btn.querySelector('use').setAttribute('href', light ? '#i-moon' : '#i-sun');
    });
  }

  function navigate(page) {
    $('#toast').classList.remove('show');
    state.page = page;
    $$('.page').forEach((el) => el.classList.toggle('hide', el.id !== `${page}Page`));
    $$('nav button').forEach((btn) => {
      if (btn.dataset.go === page) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
    });
    window.scrollTo(0, 0);
    if (page === 'tasks') $('#log').scrollTop = $('#log').scrollHeight;
  }

  function showLogin() {
    discardCaptcha();
    $('#appPage').classList.add('hide');
    $('#loginPage').classList.remove('hide');
    $('#username').value = $('#password').value = '';
    setLoginMsg('');
    hidePassword(true);
    state.accountId = null;
    localStorage.removeItem('accountId');
    window.scrollTo(0, 0);
  }

  function hidePassword(hidden) {
    $('#password').type = hidden ? 'password' : 'text';
    $('#reveal').setAttribute('aria-label', hidden ? '显示密码' : '隐藏密码');
    $('#reveal use').setAttribute('href', hidden ? '#i-hidden' : '#i-eye');
  }

  async function enter(account) {
    state.accountId = account.id;
    localStorage.setItem('accountId', account.id);
    state.task = null;
    state.domain = 'all';
    state.picked.clear();
    state.courses = [];
    state.sync = null;
    state.syncing = false;
    $('#log').replaceChildren();
    $('#courseSearch').value = '';
    $('#autoDiscuss').checked = false;
    $('#discussBox').classList.add('hide');
    $('#discussText').value = $('#discussText').defaultValue;
    $('#accountLine').textContent = account.nickname || account.username;
    $('#schoolLine').textContent = account.school || '智慧职教';
    const [{ domains }, data] = await Promise.all([req(accountUrl('domains')), req(accountUrl('courses'))]);
    state.domains = domains;
    setCourses(data);
    $('#loginPage').classList.add('hide');
    $('#appPage').classList.remove('hide');
    navigate('courses');
    await loadTasks(true);
    if (state.sync) logSync(state.sync);
    else if (!state.courses.length) await syncCourses();
  }

  function toast(msg, ms = 2200) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(t._t);
    t._t = setTimeout(() => t.classList.remove('show'), ms);
  }

  // 仅由用户连点标题触发。导出独立的诊断记录，绝不复制页面、任务日志或账号数据库。
  async function copyDiagnostics() {
    const records = diagnosticText();
    if (!records) return toast('暂无诊断日志，请先登录或同步课程');
    const text = `MOOC ${APP_VERSION} · UTC\n${records}`;
    try {
      await navigator.clipboard.writeText(text);
      return toast('已复制诊断日志，可直接粘贴发送');
    } catch { /* 部分 Android WebView 没有异步剪贴板接口。 */ }
    const field = document.createElement('textarea');
    field.value = text;
    field.readOnly = true;
    field.rows = 10;
    field.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none';
    document.body.append(field);
    try {
      field.focus({ preventScroll: true });
      field.select();
      field.setSelectionRange(0, text.length);
      if (document.execCommand('copy')) return toast('已复制诊断日志，可直接粘贴发送');
    } catch { /* 系统禁止自动复制时，继续提供手动选择。 */ }
    finally { field.remove(); }
    field.removeAttribute('style');
    $('#lessonTitle').textContent = '请长按诊断日志，选择全选并复制';
    $('#lessonList').replaceChildren(field);
    $('#lessonSheet').showModal();
    field.select();
  }

  function bindDiagnosticExport() {
    for (const title of $$('#loginForm h1, #coursesPage .title-row h1')) {
      let taps = 0, firstTap = 0;
      title.style.touchAction = 'manipulation';
      title.style.userSelect = 'none';
      title.addEventListener('click', () => {
        const now = Date.now();
        if (!taps || now - firstTap > 1800) { taps = 0; firstTap = now; }
        if (++taps === 3) { taps = 0; copyDiagnostics(); }
      });
    }
  }

  async function req(path, { method = 'GET', body } = {}) {
    const { localRequest } = await getLocal();
    const res = await localRequest(path, {
      method,
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = { msg: text }; }
    if (!res.ok) {
      const err = new Error(data?.msg || `HTTP ${res.status}`);
      err.data = data;
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function setLoginMsg(msg, cls = '') {
    const el = $('#loginMsg');
    el.textContent = msg;
    el.className = 'login-msg ' + cls;
  }

  const CAPTCHA_SRC = 'https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js';
  const CAPTCHA_LOGO = 'https://file.icve.com.cn/app/site/prod/zyzyzx_components/zhzj_logo.webp';
  let captchaInstance = null;
  let captchaScriptPromise = null;

  async function onLoginClick() {
    if ($('#loginBtn').disabled) return;
    const username = $('#username').value.trim();
    const password = $('#password').value;
    if (!username || !password) { setLoginMsg('账号和密码都要填', 'err'); return; }

    setLoginMsg('正在加载官方安全验证…');
    logDiagnostic('captcha', { result: 'start' });
    $('#loginBtn').disabled = true;
    try {
      const param = await askCaptcha();
      if (!param) return;   // 用户自己取消了
      await doPasswordLogin(username, password, param);
    } catch (err) {
      logDiagnostic('login', { result: 'fail', reason: diagnosticReason(err) });
      setLoginMsg(err.message || '登录失败', 'err');
    } finally {
      discardCaptcha();
      $('#loginBtn').disabled = false;
      $('#loginText').textContent = '登录';
    }
  }

  function discardCaptcha() {
    if (pendingCaptchaResolve) {
      pendingCaptchaResolve('');
      pendingCaptchaResolve = null;
    }
    const instance = captchaInstance;
    captchaInstance = null;
    try { instance?.hide?.(); } catch { /* 组件可能已经关闭 */ }
    try { instance?.destroy?.(); } catch { /* SDK 版本不一定提供 destroy */ }
    const host = $('#captcha-host');
    if (host) {
      const replacement = document.createElement('div');
      replacement.id = 'captcha-host';
      host.replaceWith(replacement);
    }
  }

  /** 拉起官方滑块，resolve 出 captchaVerifyParam；用户取消则 resolve('') */
  function askCaptcha() {
    return new Promise(async (resolve) => {
      try {
        await ensureCaptcha();
      } catch (err) {
        logDiagnostic('captcha', { result: 'fail', reason: diagnosticReason(err) === 'timeout' ? 'timeout' : 'load' });
        setLoginMsg(
          captchaInstance ? String(err.message || err) : `安全验证没加载出来（${err.message}）。检查网络后重试。`,
          'err',
        );
        resolve('');
        return;
      }
      $('#loginText').textContent = '等待验证';
      pendingCaptchaResolve = resolve;
      try {
        captchaInstance.show();
      } catch (err) {
        logDiagnostic('captcha', { result: 'fail', reason: 'open' });
        pendingCaptchaResolve = null;
        setLoginMsg('安全验证打不开：' + (err.message || err), 'err');
        resolve('');
      }
    });
  }

  let pendingCaptchaResolve = null;

  function loadCaptchaScript() {
    if (captchaScriptPromise) return captchaScriptPromise;
    captchaScriptPromise = new Promise((resolve, reject) => {
      window.AliyunCaptchaConfig = { region: 'cn', prefix: state.captcha?.prefix || '106eu7' };
      if (window.initAliyunCaptcha) { resolve(); return; }
      const existing = document.querySelector(`script[src="${CAPTCHA_SRC}"]`);
      if (existing) {
        existing.addEventListener('load', () => resolve(), { once: true });
        existing.addEventListener('error', () => reject(new Error('脚本加载失败')), { once: true });
        return;
      }
      const s = document.createElement('script');
      s.src = CAPTCHA_SRC;
      s.async = true;
      s.onload = () => resolve();
      s.onerror = () => {
        captchaScriptPromise = null;
        s.remove();
        reject(new Error('脚本加载失败'));
      };
      document.head.appendChild(s);
    });
    return captchaScriptPromise;
  }

  async function ensureCaptcha() {
    if (captchaInstance) return;
    const plat = await req('/api/platforms').catch(() => null);
    state.captcha = plat?.captcha || { sceneId: 'e7gyz100', prefix: '106eu7' };
    await loadCaptchaScript();
    if (!window.initAliyunCaptcha) throw new Error('官方验证码脚本不可用');

    await new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => { if (!settled) reject(new Error('验证码组件初始化超时')); }, 15000);
      window.initAliyunCaptcha({
        SceneId: state.captcha.sceneId,
        mode: 'popup',
        element: '#captcha-host',
        button: '#loginBtn',
        captchaLogoImg: CAPTCHA_LOGO,
        language: 'cn',
        slideStyle: { width: Math.min(360, window.innerWidth - 56), height: 40 },
        success(param) {
          settled = true;
          clearTimeout(timer);
          const captchaVerifyParam = normalizeCaptchaParam(param);
          if (pendingCaptchaResolve) {
            logDiagnostic('captcha', captchaVerifyParam ? { result: 'ok' } : { result: 'fail', reason: 'empty' });
            pendingCaptchaResolve(captchaVerifyParam);
            pendingCaptchaResolve = null;
          }
        },
        onClose() {
          if (!pendingCaptchaResolve) return;
          logDiagnostic('captcha', { result: 'cancel' });
          pendingCaptchaResolve('');
          pendingCaptchaResolve = null;
          setLoginMsg('');
        },
        fail() {
          logDiagnostic('captcha', { result: 'fail', reason: 'captcha' });
          if (pendingCaptchaResolve) { pendingCaptchaResolve(''); pendingCaptchaResolve = null; }
          setLoginMsg('验证没通过，再试一次', 'err');
        },
        getInstance(inst) {
          logDiagnostic('captcha', { result: 'ready' });
          captchaInstance = inst;
          settled = true;
          clearTimeout(timer);
          resolve();
        },
      });
    });
  }

  async function doPasswordLogin(username, password, captchaVerifyParam) {
    setLoginMsg('正在登录…');
    $('#loginText').textContent = '登录中';
    try {
      const r = await req('/api/login/password', {
        method: 'POST',
        body: { username, password, captchaVerifyParam, sceneId: state.captcha?.sceneId },
      });
      $('#password').value = '';
      await enter(r.account);
    } catch (err) {
      const msg = err.message || '登录失败';
      if (!err.data) logDiagnostic('view', { result: 'fail', reason: diagnosticReason(err) });
      setLoginMsg(msg, 'err');
      if (err.data?.captchaExpired || /验证码|人机验证|captcha/i.test(msg)) captchaInstance = null;
    }
  }


  function bindActions() {
    bindDiagnosticExport();
    $$('.theme').forEach((btn) => btn.addEventListener('click', () => {
      const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
      applyTheme(next);
      localStorage.setItem('kosaki-elbow-theme', next);
    }));
    $$('[data-go]').forEach((btn) => btn.addEventListener('click', () => navigate(btn.dataset.go)));
    $('#loginForm').addEventListener('submit', (e) => { e.preventDefault(); onLoginClick(); });
    $('#reveal').addEventListener('click', () => hidePassword($('#password').type === 'text'));
    $('#switchAccount').addEventListener('click', () => { clearDiagnostics(); showLogin(); });
    $('#syncBtn').addEventListener('click', syncCourses);
    $('#syncStatus').addEventListener('click', (e) => {
      if (e.target.closest('button')) showLogin();
    });
    $('#brushBtn').addEventListener('click', startBrush);
    $('#pauseBtn').addEventListener('click', () => taskAction(state.task?.status === 'paused' ? 'resume' : 'pause'));
    $('#stopBtn').addEventListener('click', () => taskAction('stop'));
    $('#clearLog').addEventListener('click', () => { $('#log').replaceChildren(); clearDiagnostics(); });
    $('#tickSeconds').addEventListener('input', (e) => { $('#tickVal').textContent = `${e.target.value} 秒`; });
    $('#speed').addEventListener('input', (e) => { $('#speedVal').textContent = `${e.target.value}×`; });
    $('#autoDiscuss').addEventListener('change', (e) => $('#discussBox').classList.toggle('hide', !e.target.checked));
    $('#courseSearch').addEventListener('input', renderCourses);
    $('#domainFilter').addEventListener('click', (e) => {
      const chip = e.target.closest('button');
      if (!chip) return;
      state.domain = chip.dataset.domain;
      renderFilter();
      renderCourses();
    });
    $('#pickClear').addEventListener('click', () => { state.picked.clear(); renderCourses(); });
    $('#pickIncomplete').addEventListener('click', () => {
      for (const course of visibleCourses()) if (course.percent < 100) state.picked.add(course.key);
      renderCourses();
    });
    $('#courseList').addEventListener('click', (e) => {
      const row = e.target.closest('.course');
      if (!row) return;
      const course = state.courses.find((c) => c.key === row.dataset.key);
      if (e.target.closest('.preview')) { openLessons(course); return; }
      const on = !state.picked.has(course.key);
      if (on) state.picked.add(course.key);
      else state.picked.delete(course.key);
      row.classList.toggle('selected', on);
      row.querySelector('.pick').setAttribute('aria-pressed', String(on));
      updateSelection();
    });
    $('#closeLessons').addEventListener('click', () => $('#lessonSheet').close());
    $('#lessonSheet').addEventListener('click', (e) => { if (e.target === e.currentTarget) e.currentTarget.close(); });
    $('#lessonSheet').addEventListener('close', () => { lessonRequest++; });
  }

  function setCourses({ courses, sync }) {
    state.sync = sync;
    state.courses = courses.map((c) => ({ ...c, key: keyOf(c), percent: Math.min(100, Math.max(0, Number(c.percent) || 0)) }))
      .sort((a, b) => Number(a.percent === 100) - Number(b.percent === 100));
    const keys = new Set(state.courses.map((c) => c.key));
    for (const key of state.picked) if (!keys.has(key)) state.picked.delete(key);
    const count = courses.length;
    $('#courseCount').textContent = count;
    $('#todoCount').textContent = state.courses.filter((c) => c.percent < 100).length;
    $('#overallProgress').textContent = count ? Math.round(state.courses.reduce((n, c) => n + c.percent, 0) / count) : 0;
    const errors = sync?.errors || [];
    const status = $('#syncStatus');
    status.classList.toggle('hide', !errors.length);
    status.replaceChildren();
    if (errors.length) {
      const labels = errors.map((e) => domainName(e.domain)).join('、');
      const expired = errors.some((e) => e.tokenExpired);
      status.textContent = `${labels} 同步失败。${sync.retained ? `已保留 ${sync.retained} 门缓存课程。` : ''}${expired ? '登录已失效。' : '请在任务页查看原因。'}`;
      if (expired) status.insertAdjacentHTML('beforeend', '<button>重新登录</button>');
    }
    renderFilter();
    renderCourses();
    renderSyncButton();
  }

  function logSync(sync) {
    const msg = sync.stale ? '同步失败' : sync.errors.length ? '部分同步成功' : '同步完成';
    appendLog(`${msg}，共 ${sync.count} 门课程`, sync.at, sync.errors.length ? 'warn' : 'ok');
    for (const e of sync.errors) appendLog(`${domainName(e.domain)} · ${e.error}`, sync.at, 'err');
    return msg;
  }

  function renderSyncButton() {
    $('#syncBtn').disabled = state.syncing;
    $('#syncText').textContent = state.syncing ? '同步中' : '同步课程';
  }

  async function syncCourses() {
    if (state.syncing || !state.accountId) return;
    const account = state.accountId;
    state.syncing = true;
    renderSyncButton();
    try {
      const sync = await req(accountUrl('sync'), { method: 'POST' });
      if (account !== state.accountId) return;
      const data = await req(accountUrl('courses'));
      if (account !== state.accountId) return;
      if (!sync.stale) {
        state.domain = 'all';
        $('#courseSearch').value = '';
      }
      setCourses(data);
      const summary = logSync(sync);
      if (state.page === 'courses' || sync.errors.length) toast(`${summary} · ${sync.count} 门课程`);
    } catch (err) {
      if (account !== state.accountId) return;
      logDiagnostic('view', { result: 'fail', reason: diagnosticReason(err) });
      toast(`同步失败，${err.message}`);
      appendLog(err.message, Date.now(), 'err');
    } finally {
      if (account === state.accountId) { state.syncing = false; renderSyncButton(); }
    }
  }

  function renderFilter() {
    const choices = [{ domain: 'all', short: '全部' }, ...state.domains];
    $('#domainFilter').innerHTML = choices.map(({domain, short}) => {
      const n = state.courses.filter((c) => domain === 'all' || domain === c.domain).length;
      return `<button data-domain="${esc(domain)}" aria-pressed="${state.domain === domain}">${esc(short)} <small>${n}</small></button>`;
    }).join('');
  }

  function visibleCourses() {
    const kw = $('#courseSearch').value.trim().toLowerCase();
    return state.courses.filter((c) => (state.domain === 'all' || state.domain === c.domain)
      && [c.title, c.teacher, c.className, c.domainLabel].join(' ').toLowerCase().includes(kw));
  }

  function cover(course) {
    const themes = ['plane', 'leaf', 'audio', 'monitor', 'book', 'star'];
    const match = [/政策|政治|思想|历史/, /健康|心理|生物/, /英语|听力|音乐/, /计算机|软件|数据|网络/, /语文|写作|文学/]
      .findIndex((re) => re.test(course.title));
    const color = match < 0 ? Array.from(course.title).reduce((sum, ch) => sum + ch.codePointAt(0), 0) % themes.length : match;
    return `<span class="cover cover-${color}">${icon(themes[color])}</span>`;
  }

  function renderCourses() {
    const list = visibleCourses();
    logDiagnostic('view', {
      domain: state.domain, count: state.courses.length, visible: list.length,
      mooc: list.filter((c) => c.domain === 'mooc').length, filtered: Number(!!$('#courseSearch').value.trim()),
    });
    const box = $('#courseList');
    $('#pickIncomplete').disabled = !list.some((c) => c.percent < 100);
    updateSelection();
    if (!list.length) {
      const filtered = state.courses.length > 0;
      const failed = state.sync?.errors?.length;
      const title = filtered ? '没有匹配的课程' : failed ? '暂未获取到课程' : '暂无已加入的课程';
      const help = filtered ? '试试其他关键词或课程来源' : failed ? '请检查登录状态或网络后重新同步' : '加入课程后，点「同步课程」更新列表';
      box.innerHTML = `<div class="empty">${icon('library')}<h2>${title}</h2><p>${help}</p></div>`;
      return;
    }
    box.innerHTML = list.map((c) => {
      const on = state.picked.has(c.key);
      const meta = [...new Set([domainName(c.domain), c.teacher, c.className].filter(Boolean))].join(' · ');
      const title = c.title.replace(/^(?:SPOC|MOOC|国家级资源库|资源库)\s*·\s*/i, '') || c.title;
      return `<article class="course${on ? ' selected' : ''}${c.percent >= 100 ? ' done' : ''}" data-key="${esc(c.key)}">
        <button class="preview" aria-label="查看课件 ${esc(c.title)}">
          ${cover(c)}<span class="course-copy">
            <span class="course-title"><span>${esc(title)}</span>${icon('next')}</span>
            <span class="meta">${esc(meta)}</span>
            <span class="progress"><span class="bar"><i style="width:${c.percent}%"></i></span><span class="course-pct num">${c.percent}%</span></span>
          </span>
        </button>
        <button class="pick" aria-label="选择 ${esc(c.title)}" aria-pressed="${on}"><span>${icon('check')}</span></button>
      </article>`;
    }).join('');
  }

  function updateSelection() {
    const n = state.picked.size;
    $('#selection').classList.toggle('hide', n === 0);
    $('#coursesPage').classList.toggle('picking', n > 0);
    $('#pickedInfo').textContent = `已选 ${n} 门`;
  }

  function durationText(seconds) {
    if (!seconds) return '时长未知';
    const parts = [Math.floor(seconds / 60) % 60, seconds % 60];
    if (seconds >= 3600) parts.unshift(Math.floor(seconds / 3600));
    return parts.map((n) => String(n).padStart(2, '0')).join(':');
  }

  let lessonRequest = 0;
  async function openLessons(c) {
    const seq = ++lessonRequest;
    const box = $('#lessonList');
    $('#lessonTitle').textContent = c.title;
    box.textContent = '正在读取课件…';
    $('#lessonSheet').showModal();
    const q = new URLSearchParams({ domain: c.domain, courseId: c.courseId, courseInfoId: c.courseInfoId || '', classId: c.classId || c.clazzId || '' });
    try {
      const { lessons } = await req(`${accountUrl('lessons')}?${q}`);
      if (seq !== lessonRequest) return;
      box.innerHTML = lessons.map((l) => {
        const audio = l.mediaType === '音频';
        const duration = audio || l.duration || l.mediaType === '视频' ? ` · ${durationText(l.duration)}` : '';
        return `<div class="lesson">${icon(audio ? 'audio' : 'book')}<div>${esc(l.title)}<small>${esc(l.mediaType)}${duration}</small></div>${l.progress ? '<small>已完成</small>' : ''}</div>`;
      }).join('') || '未读取到课件，请检查课程是否已开放。';
      box.scrollTop = 0;
    } catch (err) {
      if (seq === lessonRequest) box.textContent = `读取课件失败，${err.message}`;
    }
  }

  async function startBrush() {
    if (isActive()) { navigate('tasks'); toast('请先结束当前任务'); return; }
    const picked = state.courses.filter((c) => state.picked.has(c.key));
    if (!picked.length) return;
    const accountId = state.accountId;
    const refs = picked.map(({ domain, courseId, courseInfoId, classId, clazzId, title }) =>
      ({ domain, courseId, courseInfoId, classId, clazzId, title }));
    const options = {
      speed: Number($('#speed').value), tickSeconds: Number($('#tickSeconds').value),
      paceMs: [400, 1400], onlyIncomplete: $('#onlyIncomplete').checked,
      discussEnabled: $('#autoDiscuss').checked, discussText: $('#discussText').value.trim() || undefined,
    };
    $('#brushBtn').disabled = true;
    try {
      await req('/api/tasks/brush', { method: 'POST', body: { accountId, refs, options } });
      if (state.accountId !== accountId) return;
      state.picked.clear();
      renderCourses();
      navigate('tasks');
      await loadTasks(true);
    } catch (err) { toast(`启动失败，${err.message}`); }
    finally { $('#brushBtn').disabled = false; }
  }

  async function loadTasks(withLogs = false) {
    const account = state.accountId;
    const { tasks } = await req(`/api/tasks?accountId=${account}`);
    if (state.accountId !== account) return;
    state.task = tasks.find((t) => ['running', 'paused', 'pending'].includes(t.status)) || tasks[0] || null;
    renderTask();
    if (withLogs && state.task) {
      const { task } = await req(`/api/tasks/${state.task.id}`);
      if (task.id !== state.task?.id || task.accountId !== state.accountId) return;
      $('#log').replaceChildren();
      for (const l of task.logs) appendLog(l.msg, l.at);
    }
  }

  function renderTask() {
    const t = state.task;
    $('#taskEmpty').classList.toggle('hide', !!t);
    $('#taskCard').classList.toggle('hide', !t);
    $('#taskSignal').classList.toggle('hide', !isActive());
    if (!t) return;
    const pct = Math.round(t.progress?.percent || 0);
    const labels = { pending: '排队中', running: '进行中', paused: '已暂停', done: '任务结束', stopped: '已停止', error: '运行出错' };
    $('#taskState').textContent = labels[t.status] || t.status;
    $('#taskPct').textContent = `${pct}%`;
    $('#taskBar').style.width = `${pct}%`;
    let info = t.error || t.progress?.current || t.title;
    if (t.status === 'done' && t.result) {
      const results = t.result.results;
      const confirmed = results.reduce((n, r) => n + (r.counter?.verified || 0), 0);
      const unconfirmed = results.reduce((n, r) => n + (r.counter?.pending || 0) + (r.counter?.fail || 0), 0);
      info = `已处理 ${results.length} 门课程，已确认 ${confirmed} 个课件`;
      if (unconfirmed) info += `，${unconfirmed} 个课件未确认`;
      if (t.result.errors.length) info += `，${t.result.errors.length} 门课程出错`;
    }
    $('#taskCur').textContent = info;
    const paused = t.status === 'paused';
    $('.task-buttons').classList.toggle('hide', !isActive());
    $('#pauseBtn').disabled = t.status === 'pending';
    $('#pauseText').textContent = paused ? '继续' : '暂停';
    $('#pauseBtn use').setAttribute('href', paused ? '#i-play' : '#i-pause');
  }

  async function taskAction(action) {
    if (!isActive()) return;
    try {
      await req(`/api/tasks/${state.task.id}/${action}`, { method: 'POST' });
      await loadTasks();
    } catch (err) { toast(err.message); }
  }

  function appendLog(message, at = Date.now(), level) {
    if (!message) return;
    const log = $('#log');
    const follow = log.scrollTop + log.clientHeight >= log.scrollHeight - 60;
    const item = document.createElement('div');
    const status = message.replace(/失败\s*0(?!\d)|跳过(?:非课件|已完成)?\s*0(?!\d)/g, '');
    item.className = level || (/失败|异常|错误/.test(status) ? 'err' : /⚠|暂停|跳过非课件节点/.test(status) ? 'warn' : /成功|通过|完毕/.test(status) ? 'ok' : 'info');
    item.innerHTML = `<time>${formatTime(at)}</time><span>${esc(message)}</span>`;
    log.append(item);
    if (log.childElementCount > 600) log.firstElementChild.remove();
    if (follow) log.scrollTop = log.scrollHeight;
  }

  function handleEvent(e) {
    if (!state.accountId || e.taskId !== state.task?.id || !e.taskId) return;
    if (e.type === 'log') appendLog(e.message, e.at);
    if (e.type === 'task.progress') {
      state.task.progress = { ...state.task.progress, ...e };
      renderTask();
    }
    if (['task.start', 'task.done', 'task.error'].includes(e.type)) {
      loadTasks().catch((err) => toast(err.message));
      if (e.type === 'task.done') syncCourses();
    }
  }

  async function boot() {
    logDiagnostic('boot', { native: Number(!!window.Capacitor?.isNativePlatform?.()), online: Number(navigator.onLine) });
    $('#appVersion').textContent = APP_VERSION;
    applyTheme(localStorage.getItem('kosaki-elbow-theme') || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));
    bindActions();
    const { bus } = await getLocal();
    bus.on('event', handleEvent);
    const accountId = localStorage.getItem('accountId');
    if (!accountId) return;
    const { accounts } = await req('/api/accounts');
    const current = accounts.find((a) => a.id === accountId);
    if (!current) return;
    const { domains } = await req(`/api/accounts/${accountId}/domains`);
    if (domains.some((d) => d.loggedIn)) await enter(current);
  }
  boot().catch((err) => {
    logDiagnostic('boot', { result: 'fail', reason: diagnosticReason(err) });
    setLoginMsg(`初始化失败，${err.message}`, 'err');
  });
})();
