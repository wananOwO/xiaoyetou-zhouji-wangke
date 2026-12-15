import assert from 'node:assert/strict';
import { mediaDurationSeconds } from '../engine/platforms/icve.mjs';
import { normalizeCaptchaParam } from '../web/captcha.mjs';

assert.equal(mediaDurationSeconds({ videoTime: 240 }), 240);
assert.equal(mediaDurationSeconds({ videoTime: 0, audioTime: '510' }), 510);
assert.equal(mediaDurationSeconds({ voiceDuration: '00:08:30' }), 510);
assert.equal(mediaDurationSeconds({ audioDuration: '3:15' }), 195);
assert.equal(mediaDurationSeconds({}, 1200), 1200);
assert.equal(normalizeCaptchaParam('verified-ticket'), 'verified-ticket');
assert.equal(normalizeCaptchaParam({ captchaVerifyParam: ' verified-ticket ' }), 'verified-ticket');
assert.equal(normalizeCaptchaParam({ other: 'value' }), '');

console.log('Duration parsing and captcha callback checks passed.');
