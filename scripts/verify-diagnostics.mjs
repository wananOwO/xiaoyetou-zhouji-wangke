// 与 WebView 共用本地 API 和诊断模块。请求与存储全部留在内存中。
import assert from 'node:assert/strict';

const origin = 'https://diagnostics.invalid';
const memory = new Map([['mockBase', origin]]);
const storage = {
  getItem: (key) => memory.get(key) ?? null,
  setItem: (key, value) => memory.set(key, String(value)),
  removeItem: (key) => memory.delete(key),
};
const credentials = {
  username: 'private-student-728',
  password: 'private-password-819',
  captchaVerifyParam: 'private-slider-ticket',
};
const loginToken = 'private-login-token';
const failure = {
  code: 500,
  msg: `原始响应内容 账号 ${credentials.username} 密码 ${credentials.password} Bearer ${loginToken}`,
};
const reply = (data) => new Response(JSON.stringify(data), { status: 200 });
const moocReads = [];
let phase = 'rejected';

async function mockFetch(input, init) {
  const url = new URL(input);
  assert.equal(url.origin, origin);
  const [, , domain, ...parts] = url.pathname.split('/');
  const path = parts.join('/');
  if (path === 'data/userLoginV2') {
    return reply(phase === 'rejected' ? failure : { code: 200, data: { token: loginToken } });
  }
  if (path === 'auth/passLogin') {
    assert.equal(url.searchParams.get('token'), loginToken);
    return reply({ code: 200, data: { access_token: `private-session-${domain}` } });
  }
  if (path === 'user/userInfo') {
    return reply({ code: 200, data: { userName: credentials.username, nickName: '测试学员姓名', userId: 'private-uid' } });
  }
  assert.equal(init.headers.authorization, `Bearer private-session-${domain}`);
  if (domain === 'mooc') {
    assert.equal(path, 'course/courseInfo/myCourse');
    const status = url.searchParams.get('queryStatus');
    moocReads.push(status);
    // 同步到第二类才失败，不能用第一类的部分结果覆盖之前完整的课程。
    if (phase === 'partial' && status === '2') return reply(failure);
    if (phase === 'success' && status !== '3') return reply({ code: 200, rows: [], total: 0 });
  } else {
    assert.match(path, /\/myCourseList(?:New)?$/);
  }
  const rows = [{
    courseId: `private-course-${domain}-${phase}`,
    courseInfoId: `private-info-${domain}`,
    classId: `private-class-${domain}`,
    courseName: '测试课程标题',
    displayName: '测试教师姓名',
  }];
  return reply({ code: 200, rows, total: rows.length });
}

function assertRedacted(text) {
  assert.doesNotMatch(text, /private-|原始响应内容|测试学员姓名|测试课程标题|测试教师姓名|diagnostics\.invalid|Bearer |xxx/i);
}

// 事件与条件必须在同一行，字段顺序不影响验证。
function assertEvent(text, event, ...fields) {
  const expected = [event, ...fields];
  assert.ok(text.split('\n').some((line) => {
    const terms = line.split(' ');
    return expected.every((term) => terms.includes(term));
  }), `Missing diagnostic: ${expected.join(' ')}`);
}

const savedStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
const savedFetch = globalThis.fetch;
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage });
globalThis.fetch = mockFetch;
try {
  const { diagnosticText, clearDiagnostics, logDiagnostic } = await import('../web/core/diagnostics.mjs');
  const { handleLocal } = await import('../web/engine-api.mjs');
  const login = () => handleLocal('POST', '/api/login/password', { body: credentials });
  const rejected = await login();
  assert.ok(rejected.status >= 400 && rejected.status < 500);
  const failedText = diagnosticText();
  assertEvent(failedText, 'sso', 'http=200', 'code=500', 'result=fail', 'reason=credentials');
  assertRedacted(failedText);

  phase = 'success';
  const signed = await login();
  assert.equal(signed.status, 200);
  assert.deepEqual(moocReads.splice(0), ['1', '2', '3']);
  assert.equal(signed.body.sync.count, 3);
  const accountId = signed.body.account.id;
  const base = `/api/accounts/${accountId}`;
  const signedText = diagnosticText();
  assertEvent(signedText, 'sso', 'http=200', 'code=200', 'result=ok');
  for (const domain of ['spoc', 'mooc', 'resource']) {
    assertEvent(signedText, 'exchange', `domain=${domain}`, 'result=ok');
  }
  for (const status of [1, 2, 3]) {
    assertEvent(signedText, 'page', 'domain=mooc', `status=${status}`, 'page=1', 'result=ok');
  }
  assertEvent(signedText, 'cache', 'source=login', 'mooc=1', 'retained=0');
  assertRedacted(signedText);

  phase = 'partial';
  const sync = await handleLocal('POST', `${base}/sync`);
  assert.equal(sync.status, 200);
  assert.deepEqual(sync.body.errors.map((e) => e.domain), ['mooc']);
  assert.equal(sync.body.retained, 1);
  const cached = await handleLocal('GET', `${base}/courses`);
  assert.deepEqual(cached.body.courses.map((c) => c.courseId).sort(), [
    'private-course-mooc-success', 'private-course-resource-partial', 'private-course-spoc-partial',
  ]);
  assertEvent(diagnosticText(), 'page', 'domain=mooc', 'status=2', 'http=200', 'code=500', 'result=fail');
  assertEvent(diagnosticText(), 'cache', 'source=manual', 'retained=1');
  assertEvent(diagnosticText(), 'sync', 'source=manual', 'result=partial', 'errors=1');

  // 仅允许已知事件、枚举和数字，不能直接拼接来源不可信的字段。
  logDiagnostic('page', { domain: 'mooc', page: 1, xxx: 'xxx', msg: failure.msg });
  logDiagnostic('page', { domain: 'private-domain', page: 'private-page' });
  logDiagnostic('private-event', { page: 42 });
  const exported = diagnosticText();
  assertRedacted(exported);
  assert.ok(!exported.includes(accountId));

  const reloaded = await import('../web/core/diagnostics.mjs?reload');
  const restored = reloaded.diagnosticText();
  assert.equal(restored, exported);
  assertRedacted(restored);
  clearDiagnostics();
  const cleared = await import('../web/core/diagnostics.mjs?cleared');
  assert.equal(diagnosticText(), '');
  assert.equal(cleared.diagnosticText(), '');
  assert.equal((await handleLocal('GET', `${base}/courses`)).body.courses.length, 3);
  for (let i = 1; i <= 110; i++) logDiagnostic('page', { page: i });
  assert.equal(diagnosticText().split('\n').length, 100);
  assert.doesNotMatch(diagnosticText(), /\bpage=10\b/);
  assert.match(diagnosticText(), /\bpage=11\b/);
  storage.setItem = () => { throw new Error('Storage quota'); };
  for (let i = 0; i < 150; i++) logDiagnostic('view', { visible: i });
  assert.match(diagnosticText(), /\bvisible=149\b/);
  assert.match(diagnosticText(), /\bpage=110\b/);
  assert.equal(diagnosticText().split('\n').length, 100);
  clearDiagnostics();
  console.log('Diagnostic status, redaction, partial sync, reload and clearing checks passed.');
} finally {
  globalThis.fetch = savedFetch;
  if (savedStorage) Object.defineProperty(globalThis, 'localStorage', savedStorage);
  else delete globalThis.localStorage;
}
