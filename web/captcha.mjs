export function normalizeCaptchaParam(value) {
  if (typeof value === 'string' || typeof value === 'number') return String(value).trim();
  if (value && typeof value === 'object') return String(value.captchaVerifyParam || '').trim();
  return '';
}
