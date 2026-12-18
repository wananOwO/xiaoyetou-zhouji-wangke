/** WebView 内的本地 API。两种登录方式都复用首次读取到的课程列表。 */
import { bus } from './core/bus.mjs';
import { diagnosticReason, logDiagnostic } from './core/diagnostics.mjs';
import { TaskQueue } from './core/queue.mjs';
import { Store } from './core/store.mjs';
import { createAdapter } from './core/platforms/index.mjs';
import { IcveAdapter, CAPTCHA } from './core/platforms/icve.mjs';
import { brushCourses, DEFAULT_BRUSH_OPTIONS } from './core/tasks/brush.mjs';

/* ---------------------------------------------------------------- 存储 */

const DB_KEY = 'kosaki.elbowstudy.db.v1';

function loadDb() {
  try {
    const raw = localStorage.getItem(DB_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    logDiagnostic('cache', { source: 'restore', result: 'fail', reason: 'storage' });
    return null;
  }
}

/** 落盘前瘦身：localStorage 只有 ~5MB，日志体必须先砍 */
function slim(db) {
  const clone = structuredClone(db);
  clone.tasks = (clone.tasks || []).slice(0, 10);
  for (const t of clone.tasks) {
    if (t.logs && t.logs.length > 300) t.logs = t.logs.slice(-300);
  }
  return clone;
}

function saveDb(db) {
  const write = (payload) => localStorage.setItem(DB_KEY, JSON.stringify(payload));
  try {
    write(slim(db));
  } catch (err) {
    try {
      const tiny = slim(db);
      tiny.tasks = tiny.tasks.slice(0, 2);
      for (const t of tiny.tasks) t.logs = (t.logs || []).slice(-80);
      write(tiny);
      bus.log(null, 'warn', '⚠️ 本地存储接近上限，已自动精简历史任务日志');
    } catch {
      logDiagnostic('cache', { result: 'fail', reason: 'storage' });
      console.warn('[store] 本地存储写入失败：', err?.message || err);
    }
  }
}

export const store = new Store({ initial: loadDb(), save: saveDb, debounceMs: 400 });
export const queue = new TaskQueue({ concurrency: 2 });
// WebView 重启时内存队列已消失，不把历史任务显示为仍在运行。
for (const t of store.db.tasks) {
  if (['running', 'paused', 'pending'].includes(t.status)) {
    store.updateTask(t.id, { status: 'stopped', progress: { ...t.progress, current: '上次运行已中断' } });
  }
}
bus.on('event', (e) => {
  if (e.type === 'task.error') {
    store.updateTask(e.taskId, { status: e.aborted ? 'stopped' : 'error', error: e.message, finishedAt: Date.now() });
  }
});

/* ------------------------------------------------------------- 基础 */

/** 本地自测用：指向 mock 平台的三个板块（手机上用不到） */
function mockBaseUrls() {
  const base = localStorage.getItem('mockBase');
  if (!base) return null;
  return {
    mooc: `${base}/icve/mooc`,
    spoc: `${base}/icve/spoc`,
    resource: `${base}/icve/resource`,
  };
}
function mockSsoBase() {
  const base = localStorage.getItem('mockBase');
  return base ? `${base}/icve/sso` : undefined;
}

/** 建适配器统一入口：板块 baseUrls + SSO 域 */
function adapterConfig() {
  return { domain: 'spoc', domainBaseUrls: mockBaseUrls(), ssoBase: mockSsoBase(), qps: 4 };
}

function adapterFor(accountId) {
  const acc = store.findAccount(accountId);
  if (!acc) throw httpError(404, '账号不存在');
  // 老存档里的 baseUrls 可能带着已删板块（数字教材 digital/hep），这里先过滤掉
  const known = new Set(IcveAdapter.domainSpecs ? Object.keys(IcveAdapter.domainSpecs) : ['spoc', 'mooc', 'resource']);
  const savedBase = acc.config?.baseUrls || {};
  const baseUrls = Object.fromEntries(Object.entries(savedBase).filter(([k]) => known.has(k)));
  const adapter = createAdapter({
    account: { ...acc, session: acc.session },
    config: { ...(acc.config || {}), domainBaseUrls: baseUrls, ssoBase: mockSsoBase() },
  });
  return { adapter, acc, session: acc.session };
}

function saveSession(accountId, adapter) {
  store.updateAccount(accountId, { session: adapter.serializeSession() });
}

function httpError(status, msg) {
  const err = new Error(msg);
  err.status = status;
  return err;
}

function publicAccount(acc) {
  return {
    id: acc.id,
    platform: acc.platform,
    username: acc.username,
    nickname: acc.nickname,
    studentNo: acc.studentNo,
    school: acc.school,
    status: acc.status,
    domain: acc.config?.domain,
    createdAt: acc.createdAt,
    lastLoginAt: acc.lastLoginAt,
  };
}

/* --------------------------------------------------------------- 路由 */

/** 登录成功后落一个账号：同一个人只留一条，凭证换了就覆盖 */
function saveAccount({ adapter, username, info, okDomains }) {
  const existing = store.findAccountByCred('icve', username);
  const patch = {
    nickname: info?.name || existing?.nickname || username,
    school: info?.school || '',
    studentNo: info?.studentNo || '',
    session: adapter.serializeSession(),
    config: { domain: okDomains[0] || 'spoc', baseUrls: mockBaseUrls() || undefined },
    lastLoginAt: Date.now(),
    status: 'online',
  };
  return existing
    ? store.updateAccount(existing.id, patch)
    : store.addAccount({ platform: 'icve', username, credential: {}, ...patch });
}

function courseCounts(courses) {
  const counts = { spoc: 0, mooc: 0, resource: 0 };
  for (const { domain } of courses) if (Object.hasOwn(counts, domain)) counts[domain]++;
  return counts;
}

function cacheCourses(accountId, courses, errors, source) {
  const failed = new Set(errors.map((e) => e.domain));
  const retained = store.coursesOf(accountId).filter((c) => failed.has(c.domain));
  const stale = failed.size === IcveAdapter.domains.length;
  if (!stale) {
    // 列表页面不需要原始响应，去掉大字段，避免挤满 WebView 本地存储。
    store.replaceCourses(accountId, [...courses.map(({ raw, ...c }) => c), ...retained]);
  }
  const count = courses.length + retained.length;
  const sync = { count, errors, stale, retained: retained.length, at: Date.now() };
  store.updateAccount(accountId, { sync });
  logDiagnostic('cache', { source, ...courseCounts(store.coursesOf(accountId)), retained: retained.length });
  logDiagnostic('sync', { source, result: stale ? 'stale' : errors.length ? 'partial' : 'ok', count, errors: errors.length });
  return sync;
}

async function finishLogin(adapter, username, info, exchanged) {
  const courses = [];
  logDiagnostic('sync', { source: 'login', result: 'start' });
  const probe = await adapter.probeDomains({ onCourses: (_, rows) => courses.push(...rows) });
  const okDomains = [], errors = [];
  for (const [domain, result] of Object.entries(probe)) {
    if (result.ok) okDomains.push(domain);
    else errors.push({ domain, error: result.error, tokenExpired: !!result.tokenExpired });
  }
  if (!okDomains.length) {
    logDiagnostic('sync', { source: 'login', result: 'fail', errors: errors.length });
    const msg = errors.map((e) => `${adapter.cfg(e.domain).short} ${e.error}`).join('；');
    return { status: exchanged ? 401 : 409, body: { msg: `读取课程失败，${msg}`, probe, okDomains } };
  }
  const acc = saveAccount({ adapter, username, info, okDomains });
  const sync = cacheCourses(acc.id, courses, errors, 'login');
  store.flush();
  return { status: 200, body: { account: publicAccount(acc), profile: info, probe, okDomains, exchanged, sync } };
}

function findEnrollment(stored, ref) {
  const classId = ref.classId || ref.clazzId;
  return stored.find((c) => c.domain === ref.domain && c.courseId === ref.courseId
    && (!ref.courseInfoId || ref.courseInfoId === (c.courseInfoId || c.courseId))
    && (!classId || classId === (c.classId || c.clazzId)));
}

export async function handleLocal(method, pathname, { query = '', body = {} } = {}) {
  const m = (re) => re.exec(pathname);
  const q = (s) => new URLSearchParams(s || '');
  let mm;

  if (method === 'GET' && pathname === '/api/health') {
    return { status: 200, body: { ok: true, time: Date.now(), queue: queue.stats(), accounts: store.db.accounts.length, tasks: store.db.tasks.length } };
  }

  if (method === 'GET' && pathname === '/api/platforms') {
    const domains = IcveAdapter.describeDomains();
    const preferred = domains.find((d) => d.domain === 'spoc') || domains[0];
    return {
      status: 200,
      body: {
        domains,
        loginUrl: preferred?.loginUrl || 'https://zjyw.icve.com.cn/#/loginPage?businessSource=2',
        captcha: { ...CAPTCHA },   // 界面弹出官方滑块要用（SceneId / prefix / 脚本地址）
      },
    };
  }

  /* ---------------------------------------------------------------- 登录 */

  /**
   * 账号密码登录（**App 的主路径**）。
   *
   * 滑块是官方阿里云组件，界面自己弹、用户自己滑，这里只收结果：
   *   POST /api/login/password { username, password, captchaVerifyParam, sceneId }
   *     → SSO 换 loginToken → 逐板块换 access_token → 探测 → 建账号
   */
  if (method === 'POST' && pathname === '/api/login/password') {
    logDiagnostic('login', { result: 'start' });
    const username = String(body.username || '').trim();
    const password = String(body.password || '');
    if (!username || !password) return { status: 400, body: { msg: '请输入账号和密码' } };
    if (!body.captchaVerifyParam) return { status: 400, body: { msg: '请先完成安全验证（滑块）' } };

    const adapter = createAdapter({
      account: { platform: 'icve', username },
      config: adapterConfig(),
    });

    let login;
    try {
      login = await adapter.loginByPassword({
        username,
        password,
        captchaVerifyParam: body.captchaVerifyParam,
        sceneId: body.sceneId || CAPTCHA.sceneId,
      });
    } catch (err) {
      // 验证码失效要明确告诉界面，让它重新弹一次滑块
      logDiagnostic('login', { result: 'fail', reason: diagnosticReason(err) });
      const status = err.captchaExpired ? 409 : err.badCredential ? 401 : 400;
      return { status, body: { msg: String(err.message || err), captchaExpired: !!err.captchaExpired, badCredential: !!err.badCredential } };
    }

    logDiagnostic('login', { result: 'ok' });
    for (const [d, r] of Object.entries(login.exchanged || {})) {
      if (!r.ok) bus.log(null, 'warn', `⚠️ ${adapter.cfg(d).label} 登录失败，请重新登录`);
    }

    return finishLogin(adapter, username, login.profile);
  }

  /**
   * 用现成凭证建账号（兜底路径：内嵌官方页 / 手粘 token）。
   *
   * 凭证可能是 loginToken（SSO 第一段）也可能是 access_token（JWT），
   * 由适配器自己分辨：前者逐个板块换 access_token，后者直接用。
   */
  if (method === 'POST' && pathname === '/api/login/token') {
    const raw = String(body.token || '').trim();
    if (!raw) return { status: 400, body: { msg: '没取到登录凭证，请先在登录页完成登录' } };
    const token = raw.replace(/^Bearer\s+/i, '');

    const adapter = createAdapter({
      account: { platform: 'icve', username: body.username || 'me' },
      config: adapterConfig(),
    });

    let exchanged;
    try {
      exchanged = await adapter.useCredential(token);
    } catch (err) {
      return { status: 401, body: { msg: `凭证不能用：${err.message}` } };
    }

    const info = await adapter.getUserInfo().catch((err) => {
      bus.log(null, 'warn', `⚠️ 用户信息没取到（继续用凭证登录）：${err.message}`);
      return null;
    });

    return finishLogin(adapter, info?.name || info?.studentNo || adapter.uid || 'me', info, exchanged);
  }

  /* ---------------------------------------------------------------- 账号 */

  if (method === 'GET' && pathname === '/api/accounts') {
    return { status: 200, body: { accounts: store.db.accounts.map(publicAccount) } };
  }

  mm = m(/^\/api\/accounts\/([\w-]+)$/);
  if (mm && method === 'DELETE') {
    store.removeAccount(mm[1]);
    return { status: 200, body: { ok: true } };
  }

  mm = m(/^\/api\/accounts\/([\w-]+)\/domains$/);
  if (mm && method === 'GET') {
    const { adapter } = adapterFor(mm[1]);
    const domains = adapter.domainKeys.map((d) => {
      const c = adapter.cfg(d);
      return {
        domain: d,
        label: c.label,
        short: c.short,
        loggedIn: adapter.isLoggedIn(d),
        progressKind: c.progressKind,
      };
    });
    return { status: 200, body: { domains } };
  }

  mm = m(/^\/api\/accounts\/([\w-]+)\/sync$/);
  if (mm && method === 'POST') {
    const { adapter, session } = adapterFor(mm[1]);
    logDiagnostic('sync', { source: 'manual', result: 'start' });
    const { byDomain, courses, errors } = await adapter.listAllCourses();
    if (store.findAccount(mm[1])?.session !== session) {
      logDiagnostic('sync', { source: 'manual', result: 'skip', reason: 'superseded' });
      throw httpError(409, '登录信息已更新，请重新同步');
    }
    const sync = cacheCourses(mm[1], courses, errors, 'manual');
    saveSession(mm[1], adapter);
    store.flush();
    return { status: 200, body: { ...sync, byDomain } };
  }

  mm = m(/^\/api\/accounts\/([\w-]+)\/courses$/);
  if (mm && method === 'GET') {
    const raw = store.coursesOf(mm[1]);
    logDiagnostic('cache', { source: 'restore', ...courseCounts(raw), count: raw.length });
    const byDomain = {};
    for (const c of raw) {
      const d = c.domain || 'unknown';
      (byDomain[d] = byDomain[d] || []).push(c);
    }
    return { status: 200, body: { courses: raw, byDomain, sync: store.findAccount(mm[1])?.sync } };
  }

  mm = m(/^\/api\/accounts\/([\w-]+)\/lessons$/);
  if (mm && method === 'GET') {
    const course = findEnrollment(store.coursesOf(mm[1]), Object.fromEntries(q(query)));
    if (!course) throw httpError(404, '课程已变更，请重新同步');
    const { adapter } = adapterFor(mm[1]);
    const { lessons } = await adapter.getCourseDetail(course.courseId, course);
    return { status: 200, body: { lessons: lessons.map(({ title, duration, mediaType, progress }) =>
      ({ title, duration, mediaType, progress })) } };
  }

  /* ---------------------------------------------------------------- 刷课 */

  if (method === 'POST' && pathname === '/api/tasks/brush') {
    const { adapter, acc } = adapterFor(body.accountId);
    const stored = store.coursesOf(body.accountId);
    /** 从已同步的课程里补全 courseInfoId / classId —— 真实平台少了这两个提交必失败 */
    const enrich = (ref) => {
      const hit = findEnrollment(stored, ref);
      return {
        ...ref,
        courseInfoId: ref.courseInfoId || hit?.courseInfoId || ref.courseId,
        classId: ref.classId || hit?.classId || hit?.clazzId || '',
        clazzId: ref.clazzId || hit?.clazzId || hit?.classId || '',
        title: ref.title || hit?.title,
      };
    };

    let refs = body.refs;
    if (!refs || !refs.length) {
      refs = stored
        .filter((c) => (body.domains ? body.domains.includes(c.domain) : true))
        .map((c) => ({ domain: c.domain, courseId: c.courseId, courseInfoId: c.courseInfoId, classId: c.classId || c.clazzId, clazzId: c.clazzId || c.classId, title: c.title }));
    }
    refs = refs.map(enrich);
    if (!refs.length) return { status: 400, body: { msg: '没有可刷的课程，请先同步课程' } };

    const options = { ...DEFAULT_BRUSH_OPTIONS, ...(body.options || {}) };
    const task = store.addTask({
      type: 'brush',
      accountId: body.accountId,
      accountName: acc.nickname,
      title: body.title || `刷课 ${refs.length} 门`,
      payload: { refs, options },
      progress: { done: 0, total: refs.length, percent: 0, current: '排队中' },
    });

    queue.submit({
      taskId: task.id,
      accountId: body.accountId,
      title: task.title,
      runner: async (ctx) => {
        store.updateTask(task.id, { status: 'running', startedAt: Date.now(), progress: { ...task.progress, current: '开始刷课' } });
        const resu = await brushCourses({
          adapter,
          refs,
          options,
          ctx: {
            signal: ctx.signal,
            gate: ctx.gate,
            report: (msg) => {
              const t = store.findTask(task.id);
              if (t) {
                t.logs.push({ at: Date.now(), msg });
                if (t.logs.length > 800) t.logs.shift();
              }
              ctx.report(msg);
            },
            onProgress: (p) => {
              const t = store.findTask(task.id);
              store.updateTask(task.id, { progress: { ...(t?.progress || {}), ...p } });
              ctx.onProgress({ ...p, total: refs.length });
            },
          },
        });
        // 任务可能跨越账号重新登录。这里只写任务结果，不用旧任务的会话覆盖新登录凭证。
        const t = store.findTask(task.id);
        store.updateTask(task.id, {
          status: ctx.signal.aborted ? 'stopped' : 'done',
          finishedAt: Date.now(),
          result: resu,
          progress: { ...(t?.progress || {}), current: '已结束', done: refs.length, percent: 100 },
        });
        return resu;
      },
    });
    return { status: 200, body: { taskId: task.id, task } };
  }

  /* ---------------------------------------------------------------- 任务 */

  if (method === 'GET' && pathname === '/api/tasks') {
    const accountId = q(query).get('accountId');
    const tasks = store.tasksOf(accountId).map((t) => ({ ...t, logs: undefined, logCount: (t.logs || []).length }));
    return { status: 200, body: { tasks, queue: queue.stats() } };
  }

  mm = m(/^\/api\/tasks\/([\w-]+)$/);
  if (mm && method === 'GET') {
    const t = store.findTask(mm[1]);
    if (!t) return { status: 404, body: { msg: '任务不存在' } };
    return { status: 200, body: { task: t } };
  }

  mm = m(/^\/api\/tasks\/([\w-]+)\/pause$/);
  if (mm && method === 'POST') {
    const ok = queue.pause(mm[1]);
    if (ok) {
      const t = store.findTask(mm[1]);
      store.updateTask(mm[1], {
        status: 'paused',
        pausedAt: Date.now(),
        progress: { ...(t?.progress || {}), current: `已暂停 · ${t?.progress?.current || ''}`.trim() },
      });
    }
    return { status: ok ? 200 : 409, body: { ok, msg: ok ? '已暂停' : '任务不在运行中' } };
  }

  mm = m(/^\/api\/tasks\/([\w-]+)\/resume$/);
  if (mm && method === 'POST') {
    const ok = queue.resume(mm[1]);
    if (ok) {
      const t = store.findTask(mm[1]);
      store.updateTask(mm[1], {
        status: 'running',
        pausedAt: null,
        progress: { ...(t?.progress || {}), current: String(t?.progress?.current || '').replace(/^已暂停 · /, '') },
      });
    }
    return { status: ok ? 200 : 409, body: { ok, msg: ok ? '已继续' : '任务不在暂停状态' } };
  }

  mm = m(/^\/api\/tasks\/([\w-]+)\/stop$/);
  if (mm && method === 'POST') {
    const ok = queue.abort(mm[1]);
    store.updateTask(mm[1], { status: 'stopped', finishedAt: Date.now() });
    bus.log(mm[1], 'warn', '⛔ 任务已停止');
    return { status: 200, body: { ok } };
  }

  return { status: 404, body: { msg: 'unknown api', path: pathname } };
}

/** 与 fetch 同签名的本地请求器。url 形如 '/api/xxx'。 */
export async function localRequest(url, init = {}) {
  const method = (init.method || 'GET').toUpperCase();
  let pathname = String(url);
  let query = '';
  try {
    const u = new URL(pathname, 'http://local');
    pathname = u.pathname;
    query = u.search;
  } catch {
    /* 已经是相对路径 */
  }
  const body = init.body ? (typeof init.body === 'string' ? JSON.parse(init.body) : init.body) : {};

  const wrap = (status, data) => ({
    ok: status >= 200 && status < 300,
    status,
    statusText: String(status),
    headers: { get: () => 'application/json' },
    json: async () => data,
    text: async () => JSON.stringify(data),
  });

  try {
    const { status, body: data } = await handleLocal(method, pathname, { query, body });
    return wrap(status, data);
  } catch (err) {
    const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
    return wrap(status, { msg: String(err?.message || err) });
  }
}

export { bus };

