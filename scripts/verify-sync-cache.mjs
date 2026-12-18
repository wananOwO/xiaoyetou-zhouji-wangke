// 运行前执行 node scripts/build-core.mjs。用 WebView 的同一份本地 API，所有请求均由内存响应。
import assert from 'node:assert/strict';

const memory = new Map([['mockBase', 'https://mock.invalid']]);
const storage = {
  getItem: (key) => memory.get(key) ?? null,
  setItem: (key, value) => memory.set(key, String(value)),
  removeItem: (key) => memory.delete(key),
};
const savedStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
const savedFetch = globalThis.fetch;
const reads = [];
const domains = ['spoc', 'mooc', 'resource'];
const expectedReads = (name) => ['mooc/1', 'mooc/2', 'mooc/3', 'resource', 'spoc'].map((key) => `${name}/${key}`);
let issueMoocSession = true;
const enrollments = {
  alice: { spoc: ['S1'], mooc: ['M1'], resource: ['R1'] },
  bob: { spoc: ['B1'], mooc: ['B2'], resource: [] },
};
const response = (body) => new Response(JSON.stringify(body));

async function mockFetch(input, init) {
  const url = new URL(input);
  assert.equal(url.origin, 'https://mock.invalid');
  const [, , domain, ...parts] = url.pathname.split('/');
  const path = parts.join('/');
  if (path === 'data/userLoginV2') {
    const { userName } = JSON.parse(init.body);
    return response({ code: 200, data: { token: `login-${userName}` } });
  }
  if (path === 'auth/passLogin' || path === 'user/userInfo') {
    const name = url.searchParams.get('token')?.replace(/^login-/, '');
    assert.ok(enrollments[name]);
    if (path === 'auth/passLogin' && domain === 'mooc' && !issueMoocSession) {
      return response({ code: 401, msg: '学院登录过期' });
    }
    const data = path === 'auth/passLogin'
      ? { access_token: `${name}-${domain}` }
      : { nickName: name, userName: name, userId: name };
    return response({ code: 200, data });
  }
  assert.equal(init.method, 'GET');
  const [name, scope] = init.headers.authorization.replace(/^Bearer /, '').split('-');
  assert.equal(scope, domain);
  const status = url.searchParams.get('queryStatus');
  if (domain === 'mooc') {
    assert.equal(path, 'course/courseInfo/myCourse');
    assert.ok(['1', '2', '3'].includes(status));
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      queryType: '1', queryStatus: status, pageNum: '1', pageSize: '8',
    });
    reads.push(`${name}/${domain}/${status}`);
  } else {
    assert.match(path, /\/myCourseList(?:New)?$/);
    reads.push(`${name}/${domain}`);
  }
  const data = enrollments[name][domain];
  if (!Array.isArray(data)) return response(data);
  // 只有第三个状态有课程，前两次成功的空列表不能触发旧路径或提前清掉缓存。
  const rows = domain === 'mooc'
    ? (status === '3' ? data : []).map((id) => ({ courseId: id, id: `i-${id}`, classId: `c-${id}`, courseName: id, displayName: '周老师' }))
    : data.map((id) => ({ courseId: id, courseInfoId: `i-${id}`, classId: `c-${id}`, courseName: id }));
  return response({ code: 200, rows, total: rows.length });
}

Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage });
globalThis.fetch = mockFetch;
try {
  const { handleLocal } = await import('../web/engine-api.mjs');
  const request = async (method, path, body, handle = handleLocal) => {
    const res = await handle(method, path, { body });
    assert.equal(res.status, 200, `${path} ${res.body.msg || ''}`);
    return res.body;
  };
  const courses = async (id, handle) => (await request('GET', `/api/accounts/${id}/courses`, {}, handle)).courses;
  const ids = (rows) => rows.map((c) => c.courseId).sort();

  const credentials = { username: 'alice', password: 'example', captchaVerifyParam: 'mock' };
  const alice = (await request('POST', '/api/login/password', credentials)).account.id;
  const first = await courses(alice);
  assert.deepEqual(ids(first), ['M1', 'R1', 'S1']);
  assert.equal(first.find((c) => c.domain === 'mooc').courseInfoId, 'i-M1');
  assert.equal(first.find((c) => c.domain === 'mooc').teacher, '周老师');
  assert.deepEqual(reads.splice(0).sort(), expectedReads('alice'));

  const bob = (await request('POST', '/api/login/token', { token: 'login-bob' })).account.id;
  assert.notEqual(bob, alice);
  assert.deepEqual(ids(await courses(bob)), ['B1', 'B2']);
  assert.deepEqual(reads.splice(0).sort(), expectedReads('bob'));

  const sync = () => request('POST', `/api/accounts/${alice}/sync`);
  enrollments.alice = { spoc: ['S2', 'S3'], mooc: ['M2'], resource: ['R2'] };
  const complete = await sync();
  assert.equal(complete.stale, false);
  assert.equal(complete.count, 4);
  assert.deepEqual(complete.errors, []);
  assert.deepEqual(ids(await courses(alice)), ['M2', 'R2', 'S2', 'S3']);
  assert.deepEqual(reads.splice(0).sort(), expectedReads('alice'));

  // 同一次同步中，正常列表替换旧课，失败板块保留旧课，明确返回空数组的板块清空。
  const failed = { code: 500, msg: '暂时不可用' };
  enrollments.alice = { spoc: ['S4'], mooc: failed, resource: [] };
  const partial = await sync();
  assert.equal(partial.stale, false);
  assert.equal(partial.count, 2);
  assert.equal(partial.retained, 1);
  assert.deepEqual(partial.errors.map((e) => e.domain), ['mooc']);
  const cached = structuredClone(await courses(alice));
  assert.deepEqual(ids(cached), ['M2', 'S4']);
  assert.ok(cached.every((row) => !('raw' in row)));

  for (const error of [failed, { code: 401, msg: '登录已过期' }]) {
    enrollments.alice = Object.fromEntries(domains.map((d) => [d, error]));
    const stale = await sync();
    assert.equal(stale.stale, true);
    assert.equal(stale.count, cached.length);
    assert.equal(stale.retained, cached.length);
    assert.equal(stale.errors.length, domains.length);
    if (error.code === 401) assert.ok(stale.errors.every((e) => e.tokenExpired));
    assert.deepEqual(await courses(alice), cached);
  }

  // 模拟 WebView 重新加载，确认上次成功的数据已经落盘，且未覆盖另一个账号。
  const reloaded = await import('../web/engine-api.mjs?reload');
  assert.deepEqual(await courses(alice, reloaded.handleLocal), cached);
  assert.deepEqual(ids(await courses(bob, reloaded.handleLocal)), ['B1', 'B2']);

  // 重登时部分板块仍失败，只保留该板块上次成功同步的课程。
  enrollments.alice = { spoc: ['S5'], mooc: failed, resource: [] };
  const signed = await request('POST', '/api/login/password', credentials, reloaded.handleLocal);
  assert.equal(signed.account.id, alice);
  assert.equal(signed.sync.retained, 1);
  assert.deepEqual(ids(await courses(alice, reloaded.handleLocal)), ['M2', 'S5']);

  // 只有学院交换会话失败时，主域仍可登录，但不能拿主域会话把学院缓存清空。
  issueMoocSession = false;
  enrollments.alice.mooc = [];
  reads.length = 0;
  const missing = await request('POST', '/api/login/password', credentials, reloaded.handleLocal);
  assert.equal(missing.probe.mooc.tokenExpired, true);
  assert.equal(missing.sync.retained, 1);
  assert.deepEqual(ids(await courses(alice, reloaded.handleLocal)), ['M2', 'S5']);
  assert.deepEqual(reads.splice(0).sort(), ['alice/resource', 'alice/spoc']);
  issueMoocSession = true;

  // 较早发出的同步请求晚于重新登录返回，不应把新凭证和课程换回旧数据。
  let release, reached;
  const blocked = new Promise((resolve) => { release = resolve; });
  const waiting = new Promise((resolve) => { reached = resolve; });
  globalThis.fetch = async (url, init) => {
    const reply = await mockFetch(url, init);
    if (String(url).includes('/resource/teacher/')) {
      globalThis.fetch = mockFetch;
      reached();
      await blocked;
    }
    return reply;
  };
  const oldSync = reloaded.localRequest(`/api/accounts/${alice}/sync`, { method: 'POST' });
  await waiting;
  enrollments.alice = { spoc: ['S6'], mooc: [], resource: [] };
  reads.length = 0;
  const empty = await request('POST', '/api/login/password', credentials, reloaded.handleLocal);
  assert.deepEqual(empty.sync.errors, []);
  assert.deepEqual(reads.splice(0).sort(), expectedReads('alice'));
  release();
  assert.equal((await oldSync).status, 409);
  assert.deepEqual(ids(await courses(alice, reloaded.handleLocal)), ['S6']);
  console.log('Login, manual sync, partial failure, expiry and account-specific course cache checks passed.');
} finally {
  globalThis.fetch = savedFetch;
  if (savedStorage) Object.defineProperty(globalThis, 'localStorage', savedStorage);
  else delete globalThis.localStorage;
}
