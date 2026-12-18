// 独立于账号数据库和任务日志。只允许固定事件、枚举和有限范围的数字进入诊断记录。
const KEY = 'kosaki.sync.diagnostics.v1';
const LIMIT = 100;
const EVENTS = new Set(['boot', 'captcha', 'login', 'sso', 'exchange', 'sync', 'page', 'list', 'cache', 'view']);
const ENUMS = {
  domain: ['spoc', 'mooc', 'resource', 'all'],
  source: ['login', 'manual', 'restore', 'primary', 'legacy', 'legacy-spoc', 'alternate'],
  result: ['start', 'ready', 'ok', 'cancel', 'fail', 'partial', 'stale', 'empty', 'skip'],
  reason: ['captcha', 'load', 'open', 'empty', 'credentials', 'locked', 'account', 'rate', 'expired',
    'missing-session', 'missing-id', 'invalid-row', 'invalid-list', 'paging',
    'timeout', 'network', 'http', 'platform', 'storage', 'superseded', 'unknown'],
  shape: ['rows', 'nested', 'omitted', 'other', 'text', 'html', 'null'],
};
const NUMBERS = new Set(['http', 'code', 'ms', 'status', 'page', 'size', 'rows', 'total', 'count',
  'spoc', 'mooc', 'resource', 'retained', 'errors', 'visible', 'filtered', 'native', 'online']);

function sanitize({ at, event, ...fields } = {}) {
  if (!EVENTS.has(event) || !Number.isSafeInteger(at) || at < 0 || at > 8640000000000000) return null;
  const entry = { at, event };
  for (const [key, value] of Object.entries(fields)) {
    if (NUMBERS.has(key) && Number.isInteger(value) && Math.abs(value) <= 999999) entry[key] = value;
    if (Object.hasOwn(ENUMS, key) && ENUMS[key].includes(value)) entry[key] = value;
  }
  return entry;
}

function load() {
  try {
    const saved = JSON.parse(globalThis.localStorage?.getItem(KEY) || '[]');
    return saved.slice(-LIMIT).filter(Boolean).map(sanitize).filter(Boolean);
  } catch { return []; }
}

let entries = load();
export function logDiagnostic(event, fields = {}) {
  const entry = sanitize({ ...fields, at: Date.now(), event });
  if (!entry) return;
  // 搜索框每次输入都会重新渲染。仅保留连续渲染的最后一次，避免挤走同步过程。
  if (event === 'view' && !entry.reason && entries.at(-1)?.event === 'view' && !entries.at(-1).reason) entries.pop();
  entries.push(entry);
  if (entries.length > LIMIT) entries.shift();
  try { globalThis.localStorage?.setItem(KEY, JSON.stringify(entries)); }
  catch { /* 存储不可用时仍能复制本次运行的记录。 */ }
}

export function clearDiagnostics() {
  entries = [];
  try { globalThis.localStorage?.removeItem(KEY); } catch { /* 内存已清空 */ }
}

export function diagnosticText() {
  return entries.map(({ at, event, ...fields }) => [
    new Date(at).toISOString().slice(11, 23), event,
    ...Object.entries(fields).map(([key, value]) => `${key}=${value}`),
  ].join(' ')).join('\n');
}

// 错误正文可能含登录地址、凭证或用户信息，只在内存中判断类别。
export function diagnosticReason(err) {
  const message = String(err?.msg || err?.message || err?.data?.notAllowLoginMsg || '');
  const code = Number(err?.code ?? err?.status);
  if (err?.captchaExpired || /验证码|人机验证|captcha|f019/i.test(message)) return 'captcha';
  if (/锁定|冻结|次数过多/.test(message)) return 'locked';
  if (code === 429 || /频繁|请求过多/.test(message)) return 'rate';
  if (/绑定手机|修改密码|弱密码|实名/.test(message)) return 'account';
  if (err?.badCredential || /密码|账号|用户不存在/.test(message)) return 'credentials';
  if (err?.tokenExpired || [401, 403].includes(code) || /过期|失效/.test(message)) return 'expired';
  if (/timeout|timed out|超时/i.test(`${err?.name} ${message}`)) return 'timeout';
  if (err?.invalidList) return 'invalid-list';
  if (/缺少课程编号/.test(message)) return 'missing-id';
  if (/课程数据格式/.test(message)) return 'invalid-row';
  if (/页为空|超过 100 页|课程列表为空/.test(message)) return 'paging';
  if (err?.name === 'HttpError') return 'http';
  if (/network|failed to fetch|fetch failed|连接|网络|unknownhost|ssl/i.test(message)) return 'network';
  return Number.isFinite(code) ? 'platform' : 'unknown';
}
