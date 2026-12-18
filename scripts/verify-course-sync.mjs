import assert from 'node:assert/strict';
import { IcveAdapter } from '../engine/platforms/icve.mjs';

const savedFetch = globalThis.fetch;
const spocRows = [
  { courseId: 'S-1', courseInfoId: 'SI-1', classId: 'SC-1', courseName: 'SPOC 一' },
  { courseId: 'S-2', courseInfoId: 'SI-2', classId: 'SC-2', courseName: 'SPOC 二' },
];
const moocRow = { courseId: 'M-1', id: 'MI-1', classId: 'MC-1', courseName: 'MOOC 一', displayName: '陈老师' };
const spocPath = '/prod-api/spoc/courseInfoStudent/myCourseList';
const moocPath = '/prod-api/course/courseInfo/myCourse';
const legacyMoocPath = '/prod-api/spoc/course/mooc/getMyCourseList';
const resourcePath = '/prod-api/teacher/courseInfoStudent/myCourseList';
const calls = [];
const moocCall = (status, page = 1) => ({
  host: 'ai.icve.com.cn', path: moocPath, authorization: 'Bearer mooc-token',
  query: { queryType: '1', queryStatus: String(status), pageNum: String(page), pageSize: '8' },
});
const moocFirstPages = [moocCall(1), moocCall(2), moocCall(3)];
function mock(handler) {
  calls.length = 0;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input);
    assert.equal(init.method, 'GET');
    assert.equal(url.protocol, 'https:');
    const call = {
      host: url.hostname,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      authorization: init.headers.authorization,
    };
    calls.push(call);
    const reply = handler(call);
    return reply instanceof Response ? reply : new Response(JSON.stringify(reply));
  };
}

try {
  const adapter = new IcveAdapter({
    config: { qps: 10000 },
    account: {
      username: 'test-user',
      session: { accessTokens: { spoc: 'spoc-token', mooc: 'mooc-token', resource: 'resource-token' } },
    },
  });
  const list = (domain = 'spoc') => adapter.listCourses({ domain });

  // SPOC、资源库沿用原版请求。MOOC 直接读取学院的三个状态，不能携带职教云的筛选参数。
  mock(({ path, query }) => {
    if (path === spocPath) return { code: 200, rows: spocRows };
    if (path === moocPath) return { code: 200, data: query.queryStatus === '2' ? [moocRow] : [] };
    if (path === resourcePath) return { code: 200, data: { list: [{ id: 'R-1' }] } };
    return { code: 404, msg: 'route missing' };
  });
  const synced = await adapter.listAllCourses();
  assert.deepEqual(synced.errors, []);
  assert.deepEqual(synced.courses.map((c) => c.courseId), ['S-1', 'S-2', 'M-1', 'R-1']);
  const [mooc] = synced.byDomain.mooc.list;
  assert.equal(mooc.courseInfoId, 'MI-1');
  assert.equal(mooc.teacher, '陈老师');
  assert.deepEqual(calls, [
    { host: 'zjy2.icve.com.cn', path: spocPath, query: { pageNum: '1', pageSize: '100' }, authorization: 'Bearer spoc-token' },
    ...moocFirstPages,
    { host: 'zyk.icve.com.cn', path: resourcePath, query: { pageNum: '1', pageSize: '9999' }, authorization: 'Bearer resource-token' },
  ]);

  // 空状态的 rows 可能为 null 或省略。另一个状态即使外层 total 为零，也应优先读取内层的真实课程。
  mock(({ query }) => {
    if (query.queryStatus === '1') return { code: 200, total: 0, rows: null };
    if (query.queryStatus === '2') return { code: 200, rows: null, total: 0, data: { rows: [moocRow], total: 1 } };
    return { code: '0', data: { total: '0' } };
  });
  assert.deepEqual((await list('mooc')).map((c) => [c.courseId, c.queryStatus]), [['M-1', 2]]);
  assert.deepEqual(calls, moocFirstPages);
  mock(({ query }) => query.queryStatus === '1'
    ? { code: 200, rows: [moocRow] }
    : { code: '200', total: 0 });
  assert.deepEqual((await list('mooc')).map((c) => c.courseId), ['M-1']);
  assert.deepEqual(calls, moocFirstPages);

  // 无明确成功标记、总数非零、格式错误或业务码未知时，不能把响应当作空页。
  for (const malformed of [
    { total: 0, rows: null },
    { code: 200, rows: null },
    { code: 200, total: 1, rows: null },
    { code: 200, total: 0, data: { total: 3, rows: null } },
    { code: 200, total: false },
    { code: 200, total: 0, rows: {} },
    { code: 200, total: 0, data: { records: 'invalid' } },
    { code: 200, total: 0, data: 'invalid' },
    { code: 12, total: 0, rows: null },
    { code: 200, total: 0, result: { code: 12 } },
  ]) {
    mock(() => malformed);
    await assert.rejects(() => list('mooc'));
    assert.deepEqual(calls, [moocCall(1)]);
  }

  // 各状态单独翻页。跨状态重复只显示一次，同一课程的不同班级和开课记录都要保留。
  const firstStatus = Array.from({ length: 9 }, (_, i) => ({
    ...moocRow, courseId: `M-${i + 1}`, id: `MI-${i + 1}`,
  }));
  mock(({ path, query: { queryStatus, pageNum } }) => {
    if (path !== moocPath) return { code: 404 };
    if (queryStatus === '1') {
      const start = (Number(pageNum) - 1) * 8;
      return { code: 200, data: { records: firstStatus.slice(start, start + 8), total: '9' } };
    }
    if (queryStatus === '2') return { code: 200, rows: [moocRow, { ...moocRow, classId: 'MC-2' }], total: 2 };
    return { code: 200, data: { list: [{ ...moocRow, id: 'MI-other' }] } };
  });
  const combined = await list('mooc');
  assert.equal(combined.length, 11);
  assert.ok(combined.some((c) => c.courseId === 'M-9'));
  assert.deepEqual(combined.filter((c) => c.courseId === 'M-1').map((c) => `${c.courseInfoId}/${c.classId}`).sort(),
    ['MI-1/MC-1', 'MI-1/MC-2', 'MI-other/MC-1']);
  assert.deepEqual(calls.filter((c) => c.query.pageNum === '1'), moocFirstPages);
  assert.deepEqual(calls.filter((c) => c.query.pageNum !== '1'), [moocCall(1, 2)]);

  // 旧地址已迁移。兼容接口的第 2 页继续使用同一个地址，嵌套列表的总数优先。
  mock(({ path, query }) => {
    if (path === spocPath) return new Response('', { status: 404 });
    return query.pageNum === '1'
      ? { code: 200, rows: [], total: 0, data: { list: [spocRows[0]], total: '2' } }
      : { code: 200, data: { records: [spocRows[1]], totalCount: 2 } };
  });
  const spoc = await list();
  assert.deepEqual(spoc.map((course) => course.title), ['SPOC 一', 'SPOC 二']);
  assert.deepEqual(calls.map((c) => [c.path, c.query.pageNum]), [
    [spocPath, '1'], [`${spocPath}New`, '1'], [`${spocPath}New`, '2'],
  ]);

  mock(({ path }) => path === spocPath
    ? { code: 200, rows: [], total: 0 }
    : { code: 200, data: { courseList: [
        { courseInfo: { courseId: 'S-3', id: 'SI-3', name: '跨班课' }, classInfo: { id: 'A' } },
        { courseInfo: { courseId: 'S-3', id: 'SI-3', name: '跨班课' }, classInfo: { id: 'B' } },
      ] } });
  assert.deepEqual((await list()).map((c) => [c.courseId, c.courseInfoId, c.classId]), [
    ['S-3', 'SI-3', 'A'], ['S-3', 'SI-3', 'B'],
  ]);
  mock(({ path }) => path === spocPath ? { code: 200, rows: [] } : { code: 404 });
  assert.deepEqual(await list(), []);
  mock(({ path }) => ({ code: 200, rows: [], total: path === spocPath ? 2 : 0 }));
  await assert.rejects(() => list(), /平台返回 2 门/);
  mock(() => ({ rows: [spocRows[0], ...spocRows], total: 3 }));
  assert.equal((await list()).length, 2);
  assert.equal(calls.length, 1);

  // 学院三种状态都为空时兼容旧版职教云列表。后续页沿用成功的会话。
  mock(({ path, authorization, query }) => {
    if (path === moocPath) return { code: 200, rows: [], total: 0 };
    if (authorization === 'Bearer mooc-token') return { code: 401, msg: '会话已过期' };
    return { code: 200, rows: [{ ...moocRow, courseId: `M-${query.pageNum}` }], total: 2 };
  });
  assert.deepEqual((await list('mooc')).map((c) => c.courseId), ['M-1', 'M-2']);
  assert.deepEqual(calls.slice(0, 3), moocFirstPages);
  const legacy = calls.slice(3);
  assert.deepEqual(legacy.map((c) => c.authorization), ['Bearer mooc-token', 'Bearer spoc-token', 'Bearer spoc-token']);
  assert.deepEqual(legacy.map((c) => c.query.pageNum), ['1', '1', '2']);
  assert.ok(legacy.every((c) => c.path === legacyMoocPath && c.host === 'zjy2.icve.com.cn'));

  mock(({ path }) => path === moocPath ? new Response('', { status: 404 }) : { code: 200, rows: [moocRow] });
  assert.deepEqual((await list('mooc')).map((c) => c.courseId), ['M-1']);
  assert.deepEqual(calls[0], moocCall(1));
  assert.equal(calls.at(-1).path, legacyMoocPath);
  assert.equal(calls.at(-1).host, 'zjy2.icve.com.cn');
  assert.equal(calls.at(-1).authorization, 'Bearer mooc-token');

  // 学院认证失败或业务异常时，即使旧接口返回空数组也不应覆盖缓存。
  for (const error of [
    { code: 401, msg: '学院会话已失效' },
    { code: 500, msg: '学院服务异常' },
    { code: 200, success: false, rows: [], msg: '课程读取失败' },
  ]) {
    mock(({ path }) => path === moocPath ? error : { code: 200, rows: [] });
    await assert.rejects(() => list('mooc'), (err) => err.message.includes(error.msg)
      && (error.code !== 401 || err.tokenExpired === true));
    assert.ok(calls.length > 0 && calls.every((c) => c.path === moocPath && c.authorization === 'Bearer mooc-token'));
  }

  // 缺少独立学院会话时，不能把可用的主域会话当成学院已登录。
  const noMooc = new IcveAdapter({
    account: { username: 'test-user', session: { accessTokens: { spoc: 'spoc-token' } } },
  });
  mock(() => ({ code: 200, rows: [] }));
  await assert.rejects(() => noMooc.listCourses({ domain: 'mooc' }), (err) => err.tokenExpired === true);
  const missing = await noMooc.probeDomains({ domain: 'mooc' });
  assert.equal(missing.mooc.ok, false);
  assert.equal(missing.mooc.tokenExpired, true);
  assert.equal(calls.length, 0);

  // 服务器限制每页一条，且不返回总数。重复页只结束分页，首次获取的列表仍可用。
  mock(({ query }) => ({ code: 200, rows: [spocRows[query.pageNum === '1' ? 0 : 1]], pageSize: '1', total: null }));
  assert.deepEqual((await list()).map((c) => c.courseId), ['S-1', 'S-2']);
  assert.equal(calls.length, 3);

  // 已声明总数时，空页和重复页都要明确报告缺失，供上层保留缓存。
  for (const rows of [[], [spocRows[0]]]) {
    mock(({ query }) => query.pageNum === '1' ? { rows: [spocRows[0]], total: 2 } : { rows, total: 0 });
    await assert.rejects(() => list(), /仅获取 1\/2 门/);
    assert.equal(calls.length, 2);
  }

  mock(() => ({ code: 401, msg: '登录已失效' }));
  await assert.rejects(() => list(), /登录已失效/);
  assert.equal(calls.length, 1);
  mock(() => ({ code: 200, data: { message: 'unexpected shape' } }));
  await assert.rejects(() => list(), /没有可识别的课程数组/);
  mock(() => ({ code: 404, msg: '旧接口已迁移' }));
  await assert.rejects(() => list(), /旧接口已迁移/);

  // 登录探测和手动同步使用相同的错误标记。正常的空板块也需要回调，以便更新缓存。
  mock(({ path }) => {
    if (path === spocPath) return { rows: spocRows };
    if (path === resourcePath) return { rows: [] };
    return new Response('', { status: 401 });
  });
  const cached = {};
  const probe = await adapter.probeDomains({ onCourses: (domain, rows) => { cached[domain] = rows; } });
  assert.deepEqual(Object.keys(cached), ['spoc', 'resource']);
  assert.equal(cached.spoc.length, 2);
  assert.deepEqual(cached.resource, []);
  assert.equal(probe.spoc.courses, 2);
  assert.equal(probe.mooc.tokenExpired, true);
  const partial = await adapter.listAllCourses();
  assert.equal(partial.byDomain.mooc.tokenExpired, true);
  assert.equal(partial.errors.length, 1);
  assert.equal(partial.errors[0].tokenExpired, true);
  assert.equal(partial.courses.length, 2);

  console.log('Course sync endpoint, paging, response envelopes, MOOC auth and error checks passed.');
} finally {
  globalThis.fetch = savedFetch;
}
