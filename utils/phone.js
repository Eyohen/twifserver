'use strict';

// One way of comparing phone numbers everywhere a customer is matched. The same
// person appears as 08031112222 on an invoice, +2348031112222 in Shopify and
// 234 803 111 2222 when someone types it in, so the comparison key is the last
// ten digits. Numbers shorter than ten digits are compared as typed (digits
// only) rather than guessed at. An empty result means "no usable number" and
// must never be treated as a match.
const phoneKey = (phone) => {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length > 10 ? digits.slice(-10) : digits;
};

const samePhone = (a, b) => {
  const left = phoneKey(a);
  return Boolean(left) && left === phoneKey(b);
};

module.exports = { phoneKey, samePhone };
