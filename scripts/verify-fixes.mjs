import assert from 'node:assert/strict';
import { IcveAdapter, mediaDurationSeconds } from '../engine/platforms/icve.mjs';
import { brushCourse } from '../engine/tasks/brush.mjs';
import { normalizeCaptchaParam } from '../web/captcha.mjs';

assert.equal(mediaDurationSeconds({ videoTime: 240 }), 240);
assert.equal(mediaDurationSeconds({ videoTime: 0, audioTime: '510' }), 510);
assert.equal(mediaDurationSeconds({ voiceDuration: '00:08:30' }), 510);
assert.equal(mediaDurationSeconds({ audioDuration: '3:15' }), 195);
assert.equal(mediaDurationSeconds({}, 1200), 1200);
assert.equal(mediaDurationSeconds({ audioInfo: { durationMs: '73450' } }), 73);
assert.equal(mediaDurationSeconds({ videoTime: 1200, audioTime: '00:01:11.6' }), 72);
assert.equal(mediaDurationSeconds({ audioTime: 0.2 }), 1);
assert.equal(mediaDurationSeconds({ fileInfo: { duration: '65:40' } }), 3940);
assert.equal(mediaDurationSeconds({ audioTime: '3:99', voiceTime: '1:60:02', audioDuration: [22], duration: -1 }), 0);
assert.equal(mediaDurationSeconds({ studyTime: 999, playTime: 18 }), 0);

// 直接替换适配器的请求客户端，章节、任务和计时均在内存中运行。
const adapter = new IcveAdapter({ account: { session: { accessTokens: { spoc: 'local', mooc: 'local', resource: 'local' } } } });
const tracks = [
  { id: 'a', name: '听力练习', fileName: 'intro.m4a', mediaInfo: { durationMs: 510000 } },
  { id: 'b', name: '长音频', fileType: '音频', audioDuration: '1:02:03' },
  { id: 'c', name: '跟读', fileType: 'audio/mpeg', studyTime: 31 },
];
adapter.client = (domain) => {
  const ep = adapter.ep(domain);
  return {
    async get(path, { query }) {
      if (path === ep.TREE) return { data: query.level === 3 ? tracks : [{ id: `level-${query.level}` }] };
      if (path === ep.COMPLETED) return { data: [] };
      if (path === ep.DESIGN_LIST) return { data: [{ id: 'design' }] };
      if (path === ep.CELL_LIST) return { data: [{ id: 'unit', children: tracks }] };
      throw new Error(`Unexpected fixture path ${path}`);
    },
    async post() { return { code: 200 }; },
  };
};
for (const domain of ['spoc', 'resource', 'mooc']) {
  const detail = await adapter.getCourseDetail('course', { domain });
  assert.deepEqual(detail.lessons.map((item) => item.duration), [510, 3723, 0], domain);
}

const realTimeout = globalThis.setTimeout;
try {
  for (const [domain, speed] of [['mooc', 1], ['mooc', 4], ['spoc', 4]]) {
    const logs = [], waits = [];
    globalThis.setTimeout = (fn, ms) => { waits.push(ms); queueMicrotask(fn); };
    const result = await brushCourse({
      adapter, ref: { domain, courseId: 'course' },
      options: { speed, paceMs: [800, 800] },
      ctx: { report: (msg) => logs.push(msg) },
    });
    assert.equal(result.counter.success, tracks.length);
    assert.equal(result.counter.verified, 0);
    assert.equal(result.counter.pending, tracks.length);
    assert.ok(logs.some((msg) => msg.includes('音频 · 08:30')));
    assert.ok(logs.some((msg) => msg.includes('音频 · 01:02:03')));
    assert.ok(logs.some((msg) => msg.includes('音频 · 时长未知')));
    assert.ok(waits.length >= tracks.length);
    assert.ok(waits.slice(0, tracks.length).every((ms) => Math.abs(ms - 800 / speed) <= 1));
  }
} finally {
  globalThis.setTimeout = realTimeout;
}

assert.equal(normalizeCaptchaParam('verified-ticket'), 'verified-ticket');
assert.equal(normalizeCaptchaParam({ captchaVerifyParam: ' verified-ticket ' }), 'verified-ticket');
assert.equal(normalizeCaptchaParam({ other: 'value' }), '');

console.log('Duration parsing, course details, audio logs, task pacing and captcha checks passed.');
