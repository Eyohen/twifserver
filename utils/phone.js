'use strict';

// One way of comparing phone numbers everywhere a customer is matched. The same
// person appears as 08031112222 on an invoice, +2348031112222 in Shopify,
// 2348031112222 or 234 803 111 2222 when someone types it in. Every one of those
// resolves to the same standard form, 2348031112222.
//
// A Nigerian mobile number is ten digits after the country code. It may be
// written with the country code (+234, 234, 00234, even 2340803…), with the
// trunk 0 (0803…), or bare (803…). Anything else is not guessed at: a number that
// is not Nigerian is compared as typed (digits only), so +44 7031112222 is never
// taken for 0703 111 2222 just because their last ten digits agree. An empty
// result means "no usable number" and must never be treated as a match.
const COUNTRY = '234';

const phoneKey = (phone) => {
  let digits = String(phone || '').replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (!digits) return '';
  if (digits.startsWith(COUNTRY)) {
    let rest = digits.slice(COUNTRY.length);
    // Written both ways at once: +234 (0)803 111 2222.
    if (rest.length === 11 && rest.startsWith('0')) rest = rest.slice(1);
    if (rest.length === 10 && /^[789]/.test(rest)) return `${COUNTRY}${rest}`;
    return digits;
  }
  if (digits.length === 11 && digits.startsWith('0') && /^[789]/.test(digits[1])) return `${COUNTRY}${digits.slice(1)}`;
  if (digits.length === 10 && /^[789]/.test(digits)) return `${COUNTRY}${digits}`;
  return digits;
};

const samePhone = (a, b) => {
  const left = phoneKey(a);
  return Boolean(left) && left === phoneKey(b);
};

module.exports = { phoneKey, samePhone };
