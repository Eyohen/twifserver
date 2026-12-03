'use strict';

const crypto = require('crypto');
const axios = require('axios');

// Every webhook Shopify sends carries this header, computed as
// base64(HMAC-SHA256(rawRequestBody, appSecret)). It has to be checked
// against the exact bytes Shopify sent — re-serialising req.body as JSON
// is not guaranteed to produce the same bytes, so this always takes the
// raw buffer captured by index.js's body-parser verify hook.
const verifyWebhookHmac = (rawBody, hmacHeader, secret) => {
  if (!rawBody || !hmacHeader || !secret) return false;
  const digest = crypto.createHmac('sha256', secret).update(rawBody).digest('base64');
  const expected = Buffer.from(digest);
  const actual = Buffer.from(String(hmacHeader));
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
};

// Where calls to a shop go. Always the shop's own https address, except that a
// local run can point them at a stand-in server (SHOPIFY_API_BASE_OVERRIDE) so
// the integration can be exercised without a real store. It is ignored in
// production.
const shopBase = (shop) => (process.env.SHOPIFY_API_BASE_OVERRIDE && process.env.NODE_ENV !== 'production'
  ? process.env.SHOPIFY_API_BASE_OVERRIDE.replace(/\/$/, '')
  : `https://${shop}`);

const isValidShopDomain = (shop) => /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(String(shop || '').toLowerCase());

// The OAuth callback signs its query string differently: every param
// except hmac/signature, sorted by key, joined as key=value pairs with &,
// HMAC-SHA256'd and hex-encoded. See Shopify's OAuth docs for this exact
// algorithm.
const verifyOAuthHmac = (query, secret) => {
  const { hmac, signature, ...rest } = query || {};
  if (!hmac || !secret) return false;
  const message = Object.keys(rest)
    .sort()
    .map((key) => `${key}=${Array.isArray(rest[key]) ? rest[key].join(',') : rest[key]}`)
    .join('&');
  const digest = crypto.createHmac('sha256', secret).update(message).digest('hex');
  const expected = Buffer.from(digest);
  const actual = Buffer.from(String(hmac));
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
};

const buildAuthorizeUrl = ({ shop, clientId, scopes, redirectUri, state }) => {
  if (!isValidShopDomain(shop)) throw new Error(`"${shop}" is not a valid Shopify shop domain.`);
  const params = new URLSearchParams({
    client_id: clientId,
    scope: scopes,
    redirect_uri: redirectUri,
    state,
  });
  return `https://${shop}/admin/oauth/authorize?${params.toString()}`;
};

const exchangeCodeForToken = async ({ shop, clientId, clientSecret, code }) => {
  if (!isValidShopDomain(shop)) throw new Error(`"${shop}" is not a valid Shopify shop domain.`);
  const response = await axios.post(`${shopBase(shop)}/admin/oauth/access_token`, {
    client_id: clientId,
    client_secret: clientSecret,
    code,
  });
  return response.data;
};

// The REST API version calls are made against. Shopify serves each version for
// about a year and moves a request on an expired one to the oldest it still
// supports, so this can lag a little without anything failing.
const API_VERSION = process.env.SHOPIFY_API_VERSION || '2025-10';

// Shopify's REST lists are cursor-paginated via a Link response header — there
// is no page number to increment, so the next page's cursor has to be parsed
// out of it. A page after the first takes only the cursor and the page size.
const fetchPage = async ({ shop, accessToken, resource, pageInfo, limit = 250, filters = {}, apiVersion = API_VERSION }) => {
  if (!isValidShopDomain(shop)) throw new Error(`"${shop}" is not a valid Shopify shop domain.`);
  const params = pageInfo ? { page_info: pageInfo, limit } : { limit, ...filters };
  const response = await axios.get(`${shopBase(shop)}/admin/api/${apiVersion}/${resource}.json`, {
    headers: { 'X-Shopify-Access-Token': accessToken },
    params,
    timeout: 30000,
  });
  const linkHeader = response.headers.link || '';
  const nextMatch = linkHeader.match(/<[^>]*[?&]page_info=([^&>]+)[^>]*>;\s*rel="next"/);
  return { items: response.data[resource] || [], nextPageInfo: nextMatch ? nextMatch[1] : null };
};

// The activity messages on one order. They are readable with the read_orders
// permission the app already has, and a fulfilment entry names the shop it was
// fulfilled from ("Shopify marked 3 items as fulfilled from Abuja Maitama."),
// which is how a shop's name is learned without the read_locations permission.
const fetchOrderEvents = async ({ shop, accessToken, orderId, apiVersion = API_VERSION }) => {
  if (!isValidShopDomain(shop)) throw new Error(`"${shop}" is not a valid Shopify shop domain.`);
  const response = await axios.post(`${shopBase(shop)}/admin/api/${apiVersion}/graphql.json`, {
    query: 'query($id: ID!){ order(id:$id){ events(first:25){ nodes{ message } } } }',
    variables: { id: `gid://shopify/Order/${orderId}` },
  }, { headers: { 'X-Shopify-Access-Token': accessToken, 'Content-Type': 'application/json' }, timeout: 15000 });
  const nodes = response.data?.data?.order?.events?.nodes || [];
  return nodes.map((node) => String(node.message || ''));
};

const fetchCustomersPage = async (options) => {
  const { items, nextPageInfo } = await fetchPage({ ...options, resource: 'customers' });
  return { customers: items, nextPageInfo };
};

// status=any so closed, cancelled and open orders all come across.
const fetchOrdersPage = async (options) => {
  const { items, nextPageInfo } = await fetchPage({ ...options, resource: 'orders', filters: { status: 'any' } });
  return { orders: items, nextPageInfo };
};

// Subscribes the shop to a topic, delivering to `address`. Webhooks made this
// way are signed with the app's own secret, which is what the receiving routes
// check. Asking for one that already exists is not a failure.
const registerWebhook = async ({ shop, accessToken, topic, address, apiVersion = API_VERSION }) => {
  if (!isValidShopDomain(shop)) throw new Error(`"${shop}" is not a valid Shopify shop domain.`);
  try {
    await axios.post(`${shopBase(shop)}/admin/api/${apiVersion}/webhooks.json`, {
      webhook: { topic, address, format: 'json' },
    }, { headers: { 'X-Shopify-Access-Token': accessToken }, timeout: 30000 });
    return { topic, address, result: 'registered' };
  } catch (error) {
    const detail = JSON.stringify(error.response?.data?.errors || '');
    if (error.response?.status === 422 && /already been taken/i.test(detail)) return { topic, address, result: 'already registered' };
    throw error;
  }
};

// A plain sentence for a failed Shopify call, so the owner is told what to do
// rather than shown an HTTP status.
const describeShopifyError = (error) => {
  const status = error.response?.status;
  if (status === 401) return 'Shopify rejected the saved access token. Connect Shopify again.';
  if (status === 403) return 'Shopify did not allow that. The app may be missing a permission; connect Shopify again and accept the permissions it asks for.';
  if (status === 404) return 'Shopify could not find that. Check the shop domain.';
  if (status === 429) return 'Shopify asked us to slow down. Try again in a minute.';
  const detail = error.response?.data?.errors;
  if (detail) return `Shopify answered: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`.slice(0, 300);
  return error.message || 'Shopify could not be reached.';
};

module.exports = {
  isValidShopDomain,
  verifyWebhookHmac,
  verifyOAuthHmac,
  buildAuthorizeUrl,
  exchangeCodeForToken,
  fetchPage,
  fetchOrderEvents,
  fetchCustomersPage,
  fetchOrdersPage,
  registerWebhook,
  describeShopifyError,
  API_VERSION,
};
