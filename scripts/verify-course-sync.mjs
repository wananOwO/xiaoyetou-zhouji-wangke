import assert from 'node:assert/strict';
import { IcveAdapter } from '../engine/platforms/icve.mjs';

const savedFetch = globalThis.fetch;
const calls = [];
const spocRows = [
  { courseId: 'S-1', courseInfoId: 'SI-1', classId: 'SC-1', courseName: 'SPOC 一' },
  { courseId: 'S-2', courseInfoId: 'SI-2', classId: 'SC-2', courseName: 'SPOC 二' },
];
const moocRow = { courseId: 'M-1', courseInfoId: 'MI-1', classId: 'MC-1', courseName: 'MOOC 一' };

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(input);
  calls.push({ url, headers: init.headers || {} });
  let payload;
  if (url.pathname.endsWith('/spoc/courseInfoStudent/myCourseListNew')) {
    payload = Number(url.searchParams.get('pageNum')) === 1
      ? { code: 200, rows: [], data: { list: [spocRows[0]], total: 2 } }
      : { code: 200, data: { records: [spocRows[1]], totalCount: 2 } };
  } else if (url.pathname.endsWith('/spoc/course/mooc/getMyCourseList')) {
    payload = { code: 200, rows: [moocRow], total: 1 };
  } else {
    payload = { code: 404, msg: 'route missing' };
  }
  return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
};

try {
  const adapter = new IcveAdapter({
    account: {
      username: 'test-user',
      session: { accessTokens: { spoc: 'spoc-token', mooc: 'mooc-token' } },
    },
  });

  const spoc = await adapter.listCourses({ domain: 'spoc' });
  assert.deepEqual(spoc.map((course) => course.title), ['SPOC 一', 'SPOC 二']);
  assert.deepEqual(calls.filter(({ url }) => url.pathname.endsWith('/myCourseListNew')).map(({ url }) => url.searchParams.get('pageNum')), ['1', '2']);

  const mooc = await adapter.listCourses({ domain: 'mooc' });
  assert.equal(mooc[0].title, 'MOOC 一');
  const moocRequest = calls.find(({ url }) => url.pathname.endsWith('/getMyCourseList'));
  assert.equal(moocRequest.url.hostname, 'zjy2.icve.com.cn');
  assert.equal(moocRequest.headers.authorization, 'Bearer spoc-token');

  globalThis.fetch = async () => new Response(JSON.stringify({ code: 200, data: { message: 'unexpected shape' } }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
  await assert.rejects(() => adapter.listCourses({ domain: 'spoc' }), /没有可识别的课程数组/);

  globalThis.fetch = async () => new Response(JSON.stringify({ code: 404, msg: '旧接口已迁移' }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
  await assert.rejects(() => adapter.listCourses({ domain: 'spoc' }), /旧接口已迁移/);

  console.log('Course sync endpoint, paging, response envelopes, MOOC auth and error checks passed.');
} finally {
  globalThis.fetch = savedFetch;
}
