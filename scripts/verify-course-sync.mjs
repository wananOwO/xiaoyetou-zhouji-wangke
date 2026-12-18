import assert from 'node:assert/strict';
import { IcveAdapter } from '../engine/platforms/icve.mjs';

const savedFetch = globalThis.fetch;
const spocRows = [
  { courseId: 'S-1', courseInfoId: 'SI-1', classId: 'SC-1', courseName: 'SPOC 一' },
  { courseId: 'S-2', courseInfoId: 'SI-2', classId: 'SC-2', courseName: 'SPOC 二' },
];
const moocRow = { courseId: 'M-1', courseInfoId: 'MI-1', classId: 'MC-1', courseName: 'MOOC 一' };
const spocPath = '/prod-api/spoc/courseInfoStudent/myCourseList';
const moocPath = '/prod-api/spoc/course/mooc/getMyCourseList';
const resourcePath = '/prod-api/teacher/courseInfoStudent/myCourseList';
const calls = [];
function mock(handler) {
  calls.length = 0;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input);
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

  // 原版的三个请求。短列表无 total、忽略 pageNum 时，第一页已经完整。
  mock(({ path }) => {
    if (path === spocPath) return { code: 200, rows: spocRows };
    if (path === moocPath) return { code: 200, data: [moocRow] };
    if (path === resourcePath) return { code: 200, data: { list: [{ id: 'R-1' }] } };
    return { code: 404, msg: 'route missing' };
  });
  const synced = await adapter.listAllCourses();
  assert.deepEqual(synced.errors, []);
  assert.deepEqual(synced.courses.map((c) => c.courseId), ['S-1', 'S-2', 'M-1', 'R-1']);
  assert.deepEqual(calls, [
    { host: 'zjy2.icve.com.cn', path: spocPath, query: { pageNum: '1', pageSize: '100' }, authorization: 'Bearer spoc-token' },
    { host: 'zjy2.icve.com.cn', path: moocPath, query: { pageNum: '1', pageSize: '9999', selectType: '0', courseType: '0' }, authorization: 'Bearer mooc-token' },
    { host: 'zyk.icve.com.cn', path: resourcePath, query: { pageNum: '1', pageSize: '9999' }, authorization: 'Bearer resource-token' },
  ]);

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

  // MOOC 列表只在 zjy2 上兼容同账号的另一套会话，后续页沿用成功的会话。
  mock(({ authorization, query }) => {
    if (authorization === 'Bearer mooc-token') return { code: 401, msg: '会话已过期' };
    return { code: 200, rows: [{ ...moocRow, courseId: `M-${query.pageNum}` }], total: 2 };
  });
  assert.deepEqual((await list('mooc')).map((c) => c.courseId), ['M-1', 'M-2']);
  assert.deepEqual(calls.map((c) => c.authorization), ['Bearer mooc-token', 'Bearer spoc-token', 'Bearer spoc-token']);
  assert.ok(calls.every((c) => c.path === moocPath && c.host === 'zjy2.icve.com.cn'));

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
