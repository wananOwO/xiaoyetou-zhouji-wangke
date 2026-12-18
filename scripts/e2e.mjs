/**
 * 端到端验收：跑的就是 App 里的那份引擎。
 *
 * 做法：在 Node 里把浏览器环境**伪装出来**，然后加载 web/engine-api.mjs ——
 * 与 App 里加载的是同一份代码、同一套引擎，没有服务端参与。
 *
 * 覆盖：登录（验证码 + 四板块）→ 同步课程 → 刷课 → 暂停 → 继续 → 日志 → 持久化
 *
 * 用法：npm run e2e
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPlatform } from '../mock-platform/platform.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MOCK_PORT = Number(process.env.E2E_MOCK_PORT || 8740);
const MOCK = `http://127.0.0.1:${MOCK_PORT}`;

let pass = 0;
let fail = 0;
const failures = [];
const check = (name, ok, extra = '') => {
  console.log(`  ${ok ? '\u001b[32m✓\u001b[0m' : '\u001b[31m✗\u001b[0m'} ${name}${extra ? ` — ${extra}` : ''}`);
  if (ok) pass++;
  else {
    fail++;
    failures.push(name);
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------- 伪装浏览器环境 */

const memory = new Map();
globalThis.localStorage = {
  getItem: (k) => (memory.has(k) ? memory.get(k) : null),
  setItem: (k, v) => memory.set(k, String(v)),
  removeItem: (k) => memory.delete(k),
  clear: () => memory.clear(),
  key: (i) => [...memory.keys()][i] ?? null,
  get length() {
    return memory.size;
  },
};
globalThis.window = globalThis;
// 关键一步：让 runtime/env.mjs 认为自己在浏览器里（走 btoa/atob、无 Buffer 分支）
const realProcess = globalThis.process;
globalThis.process = undefined;

const logs = [];
const { handleLocal, bus, store: localStore } = await import('../web/engine-api.mjs');
const env = await import('../web/core/runtime/env.mjs');

console.log('\n=== 0. 浏览器环境伪装自检 ===');
check('引擎判定为浏览器环境', env.IS_NODE === false, `IS_NODE=${env.IS_NODE}`);
check('Node 全局 process 已被隐藏', typeof process === 'undefined');
check('base64 走 atob/btoa 分支', env.bytesToBase64(new Uint8Array([1, 2, 3])) === 'AQID');

bus.on('event', (e) => {
  if (e.type === 'log') logs.push(e);
});

/* ------------------------------------------------------------- mock 平台 */

const platform = await createPlatform({ port: MOCK_PORT, quiet: true });
await platform.start();
globalThis.localStorage.setItem('mockBase', MOCK);
console.log(`\n=== mock 课程平台已启动：${MOCK} ===`);

const api = (method, path, body) =>
  handleLocal(method, path.split('?')[0], { query: path.split('?')[1] || '', body: body || {} });

const waitTask = async (taskId, timeoutMs = 180_000) => {
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < timeoutMs) {
    const r = await api('GET', `/api/tasks/${taskId}`);
    last = r.body.task;
    if (last && ['done', 'stopped', 'error'].includes(last.status)) return last;
    await sleep(150);
  }
  return last || { status: 'timeout' };
};
const reportsOf = (t) => (t.logs || []).filter((l) => /提交成功|已提交学习记录/.test(l.msg)).length;

try {
  /* ------------------------------------------------------------ 板块表 */
  console.log('\n=== 1. 板块表（三个，数字教材已移除） ===');
  const plat = await api('GET', '/api/platforms');
  const dn = (plat.body.domains || []).map((d) => d.domain);
  check('三个板块齐全', ['mooc', 'spoc', 'resource'].every((d) => dn.includes(d)), dn.join(','));
  check('数字教材（hep/digital/szjc）已彻底移除', !dn.includes('hep') && !dn.includes('digital') && !dn.includes('szjc'), dn.join(','));
  check(
    '真实域名全部对上',
    plat.body.domains.find((x) => x.domain === 'spoc')?.origin === 'https://zjy2.icve.com.cn'
      && plat.body.domains.find((x) => x.domain === 'mooc')?.origin === 'https://ai.icve.com.cn'
      && plat.body.domains.find((x) => x.domain === 'resource')?.origin === 'https://zyk.icve.com.cn',
    plat.body.domains.map((d) => `${d.domain}=${d.origin.replace('https://', '')}`).join(' '),
  );
  check(
    '滑块参数就是官方那两个值',
    plat.body.captcha?.sceneId === 'e7gyz100' && plat.body.captcha?.prefix === '106eu7',
    `SceneId=${plat.body.captcha?.sceneId} prefix=${plat.body.captcha?.prefix}`,
  );
  check('只注册了智慧职教一个平台', !!plat.body.loginUrl);

  /* -------------------------------------------------------------- 登录 */
  console.log('\n=== 2. 登录（App 里填账号密码 → 弹官方滑块 → 登录） ===');

  const noCaptcha = await api('POST', '/api/login/password', { username: 'demo', password: 'demo123' });
  check('没过滑块不让登录', noCaptcha.status === 400 && /安全验证/.test(noCaptcha.body.msg), noCaptcha.body.msg);

  const noPass = await api('POST', '/api/login/password', { username: 'demo', captchaVerifyParam: 'x' });
  check('没填密码会拦住', noPass.status === 400 && /账号和密码/.test(noPass.body.msg), noPass.body.msg);

  const badPass = await api('POST', '/api/login/password', {
    username: 'demo', password: 'wrong', captchaVerifyParam: 'mock-param',
  });
  check('密码错会被平台明确拒绝', badPass.status === 401 && /密码|账号/.test(badPass.body.msg), badPass.body.msg);

  // captchaVerifyParam 是官方滑块滑过之后给出的凭据；这里用假值代替"用户滑完了"
  const signed = await api('POST', '/api/login/password', {
    username: 'demo', password: 'demo123', captchaVerifyParam: 'mock-verify-param', sceneId: 'e7gyz100',
  });
  check('账号密码 + 滑块 → 登录成功', signed.status === 200 && !!signed.body.account?.id, signed.body.msg || signed.body.account?.nickname);
  if (signed.status !== 200) throw new Error('登录失败，无法继续');
  const accountId = signed.body.account.id;
  check('识别出学生身份', !!signed.body.account?.nickname, `${signed.body.account?.nickname} · ${signed.body.account?.school}`);
  check(
    '三个板块全通',
    (signed.body.okDomains || []).sort().join(',') === 'mooc,resource,spoc',
    (signed.body.okDomains || []).join(' / '),
  );
  check('三个板块各自换了 access_token', Object.keys(localStore.db.accounts[0]?.session?.accessTokens || {}).length === 3);
  check('没有把密码存到本地', !JSON.stringify(localStore.db.accounts[0]).includes('demo123'));

  // 在任何手动同步之前预览，确保登录时取得的已选课程就能直接使用。
  const moocDb = platform.db.icve.mooc;
  const checkMoocSync = (stage, courses, from = 0) => {
    // mock 仅记录令牌属于 MOOC 且参数匹配学院「全部」的请求，不保存令牌本身。
    const statuses = platform.db.callLog.slice(from)
      .filter((r) => r.domain === 'mooc' && r.route === '/course/courseInfo/myCourse' && r.pageNum === 1)
      .map((r) => r.status).sort();
    check(`${stage}使用学院令牌查询在学、未开始、已结束`, statuses.join(',') === '1,2,3', statuses.join('/'));
    const ids = (courses || []).map((c) => c.courseId).sort();
    check(`${stage}合并去重后保留两门 MOOC`, ids.join(',') === 'M5001,M5002', ids.join('/'));
  };
  const initial = await api('GET', `/api/accounts/${accountId}/courses`);
  checkMoocSync('登录首屏', initial.body.byDomain?.mooc);
  const previewPath = `/api/accounts/${accountId}/lessons?domain=mooc&courseId=M5001`;
  const preview = await api('GET', previewPath);
  const lessons = preview.body.lessons || [];
  const audio = lessons.find((item) => item.title === 'Unit 1 听力练习');
  check('登录后可以直接预览 MOOC 音频时长', preview.status === 200 && audio?.mediaType === '音频'
    && audio.duration === 227 && audio.progress === 0, `${audio?.duration} 秒`);
  check('预览包含两段视频和一段音频，排除测验和讨论',
    lessons.length === 3 && lessons.filter((item) => item.mediaType === '视频').length === 2);
  check('预览没有创建任务或写入学习记录', localStore.db.tasks.length === 0 && moocDb.done.size === 0);

  // loginToken 直接用（兜底路径）也要能接管
  const byLoginToken = await (await fetch(`${MOCK}/icve/sso/data/userLoginV2`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 1, userName: 'demo', password: 'demo123', captchaVerifyParam: 'p' }),
  })).json();
  check('SSO 下发 loginToken', byLoginToken.code === 200 && !!byLoginToken.data?.token, byLoginToken.data?.token?.slice(0, 14) + '…');
  const exchange = await api('POST', '/api/login/token', { token: byLoginToken.data.token });
  check('loginToken 也能换出三个板块的 access_token', exchange.status === 200 && (exchange.body.okDomains || []).length === 3);

  const bogus = await api('POST', '/api/login/token', { token: 'not-a-real-token' });
  check('假凭证会被平台拒绝', bogus.status === 401, bogus.body.msg);

  let domState = [];
  for (let i = 0; i < 60; i++) {
    const d = await api('GET', `/api/accounts/${accountId}/domains`);
    domState = d.body.domains || [];
    if (domState.filter((x) => x.loggedIn).length >= 1) break;
    await sleep(200);
  }
  check(
    '登录后三个板块都可用',
    domState.filter((d) => d.loggedIn).length === 3,
    domState.map((d) => `${d.domain}:${d.loggedIn ? '✓' : '×'}`).join(' '),
  );
  /* ---------------------------------------------------------------- 同步 */
  console.log('\n=== 3. 同步课程 ===');
  // 此时英语课只在已结束中出现，检查手动同步是否仍能找到。
  moocDb.courses.find((c) => c.data.courseId === 'M5001').queryStatuses = [3];
  const beforeManual = platform.db.callLog.length;
  const sync = await api('POST', `/api/accounts/${accountId}/sync`);
  checkMoocSync('手动同步', sync.body.byDomain?.mooc?.list, beforeManual);
  check('三个板块都有课程', Object.keys(sync.body.byDomain || {}).length === 3, `共 ${sync.body.count} 门`);
  for (const [d, v] of Object.entries(sync.body.byDomain || {})) {
    check(`  ${d}`, (v.list || []).length > 0, `${v.list.length} 门 · ${v.progressKind}`);
  }
  const firstSpoc = (sync.body.byDomain?.spoc?.list || [])[0];
  check(
    'SPOC 课程带齐 courseId/courseInfoId/classId（缺一个提交就废）',
    !!firstSpoc?.courseId && !!firstSpoc?.courseInfoId && !!firstSpoc?.classId,
    `${firstSpoc?.courseId} / ${firstSpoc?.courseInfoId} / ${firstSpoc?.classId}`,
  );

  /* ---------------------------------------------------------- 暂停 / 继续 */
  console.log('\n=== 4. 暂停 / 继续（挂起不丢进度） ===');
  const pb = await api('POST', '/api/tasks/brush', {
    accountId,
    refs: [{ domain: 'spoc', courseId: 'S6001', title: 'SPOC·形势与政策（校本）' }],
    title: '暂停测试',
    options: { paceMs: [300, 500], speed: 1 },
  });
  check('刷课任务已提交', pb.status === 200 && !!pb.body.taskId);
  const pid = pb.body.taskId;
  await sleep(2600);   // 原生流程要先走三层章节树，给足第一轮提交的时间

  const before = await api('GET', `/api/tasks/${pid}`);
  check('暂停前已经在刷', reportsOf(before.body.task) > 0, `${reportsOf(before.body.task)} 个课件已提交`);

  const pr = await api('POST', `/api/tasks/${pid}/pause`);
  check('暂停生效', pr.status === 200 && pr.body.ok === true, pr.body.msg);
  const p1 = await api('GET', `/api/tasks/${pid}`);
  check('状态变为 paused', p1.body.task.status === 'paused', p1.body.task.status);
  const atPause = reportsOf(p1.body.task);

  await sleep(1600);
  const p2 = await api('GET', `/api/tasks/${pid}`);
  // 暂停指令到达时可能正好有一条提交在途，那一条收不回来
  const leaked = reportsOf(p2.body.task) - atPause;
  check('暂停期间不再提交新记录（最多放行在途 1 个）', leaked <= 1, `${atPause} → ${reportsOf(p2.body.task)} 个（放行 ${leaked}）`);
  check('日志里有暂停标记', p2.body.task.logs.some((l) => /⏸/.test(l.msg)));

  const rr = await api('POST', `/api/tasks/${pid}/resume`);
  check('继续生效', rr.status === 200 && rr.body.ok === true, rr.body.msg);
  await sleep(900);
  const p3 = await api('GET', `/api/tasks/${pid}`);
  check('继续后恢复提交', reportsOf(p3.body.task) > atPause, `${atPause} → ${reportsOf(p3.body.task)} 个`);
  check('日志里有继续标记', p3.body.task.logs.some((l) => /▶ 已继续/.test(l.msg)));

  const pfin = await waitTask(pid, 120_000);
  check('暂停+继续后仍能正常跑完', pfin.status === 'done', pfin.status);
  const twice = await api('POST', `/api/tasks/${pid}/resume`);
  check('对非暂停任务调继续会被拒绝', twice.status === 409, `HTTP ${twice.status}`);

  /* ---------------------------------------------------------------- 刷课 */
  console.log('\n=== 5. 刷课（三个自动登录的板块一起刷） ===');
  const brush = await api('POST', '/api/tasks/brush', {
    accountId,
    options: { paceMs: [5, 20], speed: 5 },
  });
  check('刷课任务已提交', brush.status === 200 && !!brush.body.taskId, brush.body.taskId);
  const bt = await waitTask(brush.body.taskId, 180_000);
  check('刷课完成', bt.status === 'done', bt.status);
  const results = bt.result?.results || [];
  const okDomains = [...new Set(results.filter((r) => (r.reported || 0) > 0).map((r) => r.domain))];
  check('三个板块都真的提交成功', okDomains.length === 3, `${results.length} 门课 · 提交 ${results.reduce((s, r) => s + (r.reported || 0), 0)} 条记录 · ${okDomains.join('/')}`);
  check('产生了逐课件日志', (bt.logs || []).length > 20, `${(bt.logs || []).length} 条`);
  check('任务日志显示听力练习实际时长', (bt.logs || []).some((l) => /音频 · 03:47.*Unit 1 听力练习/.test(l.msg)));
  check('模拟平台已记录听力练习完成', moocDb.done.has('MC5'));
  const afterTask = await api('GET', previewPath);
  check('回读音频已完成且时长不变', afterTask.body.lessons?.some((item) =>
    item.mediaType === '音频' && item.duration === 227 && item.progress === 1));

  // 讨论默认关：没勾就不该发出去
  const spocDb = platform.db.icve.spoc;
  check('没勾「自动发讨论」时不会发帖', spocDb.courses.every((c) => (c.replies || []).length === 0));

  const sync2 = await api('POST', `/api/accounts/${accountId}/sync`);
  for (const [d, v] of Object.entries(sync2.body.byDomain || {})) {
    const pcts = (v.list || []).map((c) => c.percent);
    check(`  ${d} 进度已刷起来`, pcts.length > 0 && pcts.every((p) => p >= 80), pcts.join('% / ') + '%');
  }

  /* -------------------------------------------------- 讨论：勾了才发 */
  console.log('\n=== 5.1 讨论（勾选后才自动发） ===');
  const dw = await api('POST', '/api/tasks/brush', {
    accountId,
    domains: ['spoc'],
    options: { paceMs: [5, 20], speed: 5, discussEnabled: true, discussText: '这段内容我仔细看过，重点做了笔记。' },
  });
  const dt = await waitTask(dw.body.taskId, 120_000);
  check('勾选后刷课完成', dt.status === 'done', dt.status);
  const topics = spocDb.courses.flatMap((c) => c.discussions || []);
  const replies = spocDb.courses.flatMap((c) => c.replies || []);
  check('mock 里确实有讨论话题', topics.length > 0, `${topics.length} 个话题`);
  check(
    '讨论已真实提交（平台侧记录了帖子内容）',
    replies.length >= topics.length && replies.every((r) => String(r.content || '').length > 0),
    replies.map((r) => `${r.replyId}:"${String(r.content).slice(0, 8)}…"`).join(' | '),
  );
  const mediaIds = moocDb.courses.flatMap((c) => c.cells)
    .filter((cell) => ['视频', '音频'].includes(cell.fileType)).map((cell) => cell.id);
  check(
    'MOOC 的测验/讨论节点没被当成课件提交',
    moocDb.done.size === mediaIds.length && mediaIds.every((id) => moocDb.done.has(id)),
    `${moocDb.done.size} 个音视频课件已提交`,
  );

  /* -------------------------------------- 数字教材已移除，不该再出现在任何地方 */
  console.log('\n=== 5.2 数字教材已移除（含旧存档残留） ===');
  const htmlForHep = fs.readFileSync(path.join(ROOT, 'web/index.html'), 'utf8');
  const engForHep = fs.readFileSync(path.join(ROOT, 'engine/platforms/icve.mjs'), 'utf8');
  // 只查代码，不查注释 —— 注释里留个"为什么删掉"的说明是有价值的
  const codeOnly = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  check('界面里没有数字教材', !/数字教材|数字教程|hep/i.test(codeOnly(htmlForHep)));
  check('引擎里没有数字教材板块', !/数字教材|szjc|'hep'|"hep"/.test(codeOnly(engForHep)));
  check('引擎里没有 standalone 那套残留', !/standalone|needsOwnToken|setDomainToken/.test(codeOnly(engForHep)));

  // 老用户本地存档里带着已删板块的 baseUrls / token，不能再冒出"digital 同步失败"
  {
    const acc = localStore.db.accounts[0];
    localStore.updateAccount(acc.id, {
      config: {
        ...(acc.config || {}),
        baseUrls: { ...(acc.config?.baseUrls || {}), digital: `${MOCK}/icve/digital`, hep: `${MOCK}/icve/hep` },
      },
      session: {
        ...(acc.session || {}),
        accessTokens: { ...(acc.session?.accessTokens || {}), digital: 'ghost-token', hep: 'ghost-token' },
        logins: { ...(acc.session?.logins || {}), digital: { at: 1 }, hep: { at: 1 } },
      },
    });
    const domAfter = await api('GET', `/api/accounts/${accountId}/domains`);
    const keys = (domAfter.body.domains || []).map((d) => d.domain);
    check('旧存档里的已删板块被丢掉', keys.sort().join(',') === 'mooc,resource,spoc', keys.join(','));

    const beforeReSync = logs.length;
    const reseed = await api('POST', `/api/accounts/${accountId}/sync`);
    const reseedLogs = logs.slice(beforeReSync);
    check(
      '带着旧存档同步也不会报 digital/hep 失败',
      !Object.keys(reseed.body.byDomain || {}).some((d) => d === 'digital' || d === 'hep')
        && !reseedLogs.some((l) => /digital|hep|数字教/.test(l.message || '')),
      Object.keys(reseed.body.byDomain || {}).join(','),
    );
  }
  const discussLogs = (bt.logs || []).filter((l) => /讨论回复成功/.test(l.msg));
  check('没勾讨论时日志里也没有讨论', discussLogs.length === 0 && dt.logs.some((l) => /讨论回复成功/.test(l.msg)));
  const submitLogs = (bt.logs || []).filter((l) => /提交成功/.test(l.msg));
  check('刷课日志里有逐条提交记录', submitLogs.length >= 6, `${submitLogs.length} 条`);
  console.log('  ℹ 日志片段：');
  for (const l of (bt.logs || []).slice(0, 5)) console.log(`      ${l.msg}`);
  console.log('      …');
  for (const l of (bt.logs || []).slice(-3)) console.log(`      ${l.msg}`);

  /* ------------------------------------------------------------ 事件通道 */
  console.log('\n=== 6. 日志通道（界面直接监听） ===');
  check('日志有推送到事件总线', logs.length > 30, `${logs.length} 条`);
  const verbose = logs.filter((l) => /提交成功|讨论回复成功/.test(l.message || ''));
  check('关键业务日志齐全', verbose.length > 5, `${verbose.length} 条业务日志`);
  check('日志带时间戳前缀', /^\[\d{1,2}:\d{2}:\d{2}\]/.test(logs[0]?.line || ''), logs[0]?.line?.slice(0, 30));

  /* ------------------------------------------------------------ 持久化 */
  console.log('\n=== 7. 本地持久化 ===');
  localStore.flush();
  const raw = localStorage.getItem('kosaki.elbowstudy.db.v1');
  check('数据已写入 localStorage', !!raw && raw.length > 1000, `${Math.round(raw.length / 1024)} KB`);
  const parsed = JSON.parse(raw);
  check('任务记录被瘦身（避免超出配额）', parsed.tasks.length <= 10, `${parsed.tasks.length} 个`);
  check('日志被截断', parsed.tasks.every((t) => (t.logs || []).length <= 300));
  check('课程进度被持久化', parsed.courses.length > 0, `${parsed.courses.length} 门`);

  console.log('\n=== 8. 重启恢复 ===');
  const reloaded = new (await import('../web/core/store.mjs')).Store({ initial: JSON.parse(raw), save: null });
  check('重启后能读回账号（免登录）', reloaded.db.accounts.length >= 1, `${reloaded.db.accounts.length} 个账号：${reloaded.db.accounts.map((a) => a.nickname).join('、')}`);
  check('重启后能读回课程', reloaded.db.courses.length > 0, `${reloaded.db.courses.length} 门`);

  /* ------------------------------------------------- 界面资源自检 */
  console.log('\n=== 9. App 里要用的文件都在 ===');
  for (const f of [
    'web/index.html',
    'web/app.js',
    'web/aurora.css',
    'web/manifest.webmanifest',
    'web/icon.svg',
    'web/assets/coast.png',
    'web/assets/kosaki-icon.png',
    'assets/summer-icon.png',
    'mobile/icons/store/icon-512.png',
    'web/captcha.mjs',
    'web/engine-api.mjs',
    'web/core/index.mjs',
    'web/core/platforms/icve.mjs',
    'web/core/tasks/brush.mjs',
    'web/core/runtime/hash.mjs',
    'mobile/capacitor.config.json',
  ]) {
    check(f, fs.existsSync(path.join(ROOT, f)));
  }

  const html = fs.readFileSync(path.join(ROOT, 'web/index.html'), 'utf8');
  const js = fs.readFileSync(path.join(ROOT, 'web/app.js'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'web/aurora.css'), 'utf8');
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
  const hasIds = (...names) => names.every((name) => ids.includes(name));
  const selectors = [...js.matchAll(/\$\(['"]#([\w-]+)/g)].map((m) => m[1]);
  check('页面元素 ID 唯一，脚本绑定的元素均存在', new Set(ids).size === ids.length && selectors.length > 0 && hasIds(...selectors));
  check('登录页和应用入口齐全', hasIds('loginPage', 'appPage', 'loginForm', 'loginMsg'));
  check(
    '登录是 App 内账号密码表单（滑块由官方组件弹出）',
    /id="username"/.test(html) && /id="password"/.test(html) && /id="loginBtn"/.test(html) && /id="captcha-host"/.test(html),
    '账号密码在 App 里填，滑块弹官方的',
  );
  check('没有内嵌官方登录页的 iframe', !/<iframe/.test(html));
  check(
    '滑块用官方 SDK（SceneId / prefix 都配好了）',
    /initAliyunCaptcha/.test(js) && /o\.alicdn\.com\/captcha-frontend/.test(js) && /e7gyz100/.test(js),
    '滑一下就行，App 不猜轨迹',
  );
  check('提交登录表单并可切换密码可见性', hasIds('reveal') && /#loginForm.+addEventListener\('submit'/.test(js) && /#password.+\.type = hidden/.test(js));
  const nav = html.match(/<nav\b[^>]*>([\s\S]*?)<\/nav>/)?.[1] || '';
  const pages = ['courses', 'tasks', 'settings'];
  check('主导航可切换课程、任务和设置三个页面', pages.every((p) => nav.includes(`data-go="${p}"`) && hasIds(`${p}Page`))
    && /navigate\(btn\.dataset\.go\)/.test(js) && /aria-current/.test(js));
  check('默认进入课程页，其余页面初始隐藏', /id="coursesPage" class="page"/.test(html)
    && ['tasksPage', 'settingsPage'].every((id) => html.includes(`id="${id}" class="page hide"`)) && /navigate\('courses'\)/.test(js));
  check('课程页展示总门数、待完成数和平均进度', hasIds('courseCount', 'todoCount', 'overallProgress') && /class="panorama"/.test(html) && /\.panorama\b/.test(css));
  check('设置页提供两组滑块和两个开关', hasIds('speed', 'tickSeconds', 'onlyIncomplete', 'autoDiscuss')
    && (html.match(/type="range"/g) || []).length === 2 && (html.match(/type="checkbox"/g) || []).length === 2);
  check('讨论默认不勾（要用户自己选）', /id="autoDiscuss"[^>]*type="checkbox"/.test(html) && !/id="autoDiscuss"[^>]*checked/.test(html));
  check('讨论内容框默认隐藏', /id="discussBox"[^>]*class="[^"]*hide/.test(html));
  check('课程行展示标题、教师、班级和进度，按开课记录和班级区分', /course-pct num/.test(js)
    && /course-title/.test(js) && /c\.teacher, c\.className/.test(js) && /keyOf = .*courseInfoId.*classId/.test(js) && !/lessonCount/.test(js));
  check('支持搜索、按来源筛选、批量选未完成课程及清空选择', hasIds('courseSearch', 'domainFilter', 'pickIncomplete', 'pickClear')
    && /visibleCourses\(\).*percent < 100/.test(js) && /state\.domain = chip\.dataset\.domain/.test(js) && /\.courses\b/.test(css));
  check('勾选课程后显示操作栏，预览不会改变选中状态', hasIds('selection', 'pickedInfo', 'brushBtn') && /\.selection\b/.test(css)
    && /#selection.*toggle\('hide', n === 0\)/.test(js) && /closest\('\.preview'\).*openLessons\(course\).*return/.test(js));
  check('课件预览支持音频时长、未知值和关闭后忽略旧请求', hasIds('lessonSheet', 'lessonTitle', 'lessonList', 'closeLessons')
    && /<dialog\b[^>]*id="lessonSheet"/.test(html) && /accountUrl\('lessons'\)/.test(js)
    && /mediaType === '音频'/.test(js) && /durationText\(l\.duration\)/.test(js) && /时长未知/.test(js) && /seq !== lessonRequest/.test(js));
  check('同步中禁用按钮，失败时展示缓存和重新登录入口', hasIds('syncBtn', 'syncStatus') && /#syncBtn.*disabled = state\.syncing/.test(js)
    && /sync\.retained/.test(js) && /tokenExpired/.test(js) && /重新登录/.test(js) && /部分同步成功/.test(js));
  check('切换账号清空选课和搜索，忽略上一个账号的响应', hasIds('switchAccount') && /state\.picked\.clear\(\)/.test(js)
    && /#courseSearch.*value = ''/.test(js) && /account !== state\.accountId/.test(js));
  check('任务页显示进度、暂停与继续、停止及未确认的结果', hasIds('taskEmpty', 'taskState', 'taskPct', 'taskBar', 'taskSignal', 'pauseBtn', 'stopBtn')
    && /'resume' : 'pause'/.test(js) && /taskAction\('stop'\)/.test(js) && /课件未确认/.test(js));
  check('任务页仅接收当前任务事件，日志数量有上限', /e\.taskId !== state\.task\?\.id/.test(js) && /childElementCount > \d+/.test(js) && /firstElementChild\.remove/.test(js));
  check('界面显示版本号（好确认装的是不是新包）', /id="appVersion"/.test(html) && /APP_VERSION = 'v/.test(js));
  check('登录和主界面支持昼夜主题，保存用户选择', hasIds('themeToggle', 'themeToggleLogin') && /applyTheme/.test(js)
    && /prefers-color-scheme: dark/.test(js) && /localStorage\.setItem\('kosaki-elbow-theme'/.test(js)
    && /:root\b/.test(css) && /\[data-theme="dark"\]/.test(css));
  check('海岸插画与响应式布局已接入', /coast\.png/.test(css) && /\.page\b/.test(css) && /@media\b/.test(css) && /viewport-fit=cover/.test(html));
  check('Android 从新素材生成多密度启动图标', /summer-icon\.png/.test(fs.readFileSync(path.join(ROOT, 'scripts/make-icons.mjs'), 'utf8'))
    && ['mdpi', 'hdpi', 'xhdpi', 'xxhdpi', 'xxxhdpi'].every((dpi) =>
      ['ic_launcher.png', 'ic_launcher_round.png', 'ic_launcher_foreground.png'].every((name) =>
        fs.existsSync(path.join(ROOT, 'mobile/icons/res', `mipmap-${dpi}`, name)))));
  const iconUses = [...html.matchAll(/<use href="#(i-[\w-]+)"/g)].map((m) => m[1]);
  const symbols = new Set([...html.matchAll(/<symbol id="(i-[\w-]+)"/g)].map((m) => m[1]));
  check('导航、课件和表单使用本地 SVG，所有引用均有图形定义', iconUses.length >= 15
    && [...iconUses, 'i-audio', 'i-book', 'i-leaf', 'i-monitor', 'i-eye', 'i-sun'].every((id) => symbols.has(id)), `${symbols.size} 个图标`);
  check(
    '没有外链资源（字体 / CDN 都没引）',
    !/(?:src|href)=["'](?:https?:)?\/\//i.test(html) && !/@import|url\(\s*["']?(?:https?:)?\/\//i.test(css),
  );
  check('没有平台下拉、服务器模式或手填 Cookie 入口', !/id="platform"|serverUrl|cookieInputs|modePick/.test(html));
  check('没有签到 / 改签入口', !/签到|改签|signin/i.test(html) && !/签到|改签|signin/i.test(js));
  check('日志在任务页，支持清空', hasIds('clearLog', 'log') && /id="tasksPage"[\s\S]*id="log"[\s\S]*id="settingsPage"/.test(html));
  check('app.js 不引用网络层', !/serverBase|EventSource|savedServer|appMode/.test(js));
  check('登录走「账号密码 + 官方滑块」', /\/api\/login\/password/.test(js) && /captchaVerifyParam/.test(js));
  check('app.js 与 index.html 的登录结构对得上', /loginBtn/.test(js) && /captcha-host/.test(js) && !/loginFrame|sliderModal/.test(js));
  check('登录表单和账号密码框有样式', /\.field input/.test(css) && /\.login-form\b/.test(css));
  check('验证码每次登录前后重置', /discardCaptcha\(\)/.test(js) && /captcha-host/.test(js));
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'web/manifest.webmanifest'), 'utf8'));
  check('PWA 和应用头像使用同一份 512 像素图标', /kosaki-icon\.png/.test(html)
    && manifest.icons.some((icon) => icon.src === '/assets/kosaki-icon.png' && icon.sizes === '512x512')
    && fs.readFileSync(path.join(ROOT, 'web/assets/kosaki-icon.png')).equals(fs.readFileSync(path.join(ROOT, 'mobile/icons/store/icon-512.png'))));
  check('没有内嵌页面残留样式', !/\.frame-wrap/.test(css));
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'mobile/capacitor.config.json'), 'utf8'));
  check('Capacitor 已开原生 HTTP（绕过 CORS）', cfg.plugins?.CapacitorHttp?.enabled === true);
  check('Capacitor 允许明文 HTTP', cfg.server?.cleartext === true);
} catch (err) {
  fail++;
  failures.push(`异常: ${err.message}`);
  console.error('\n\u001b[31m执行异常:\u001b[0m', err);
} finally {
  globalThis.process = realProcess;
  await platform.stop();
}

console.log('\n──────────────────────────────────────────────');
console.log(`  结果：\u001b[32m${pass} 通过\u001b[0m / \u001b[31m${fail} 失败\u001b[0m`);
if (failures.length) {
  console.log('  失败项：');
  for (const f of failures) console.log(`    · ${f}`);
}
console.log('──────────────────────────────────────────────\n');
realProcess.exit(fail ? 1 : 0);
