'use strict';

const express = require('express');
const crypto = require('crypto');
const db = require('../models');
const Encryption = require('../utils/encryption');
const { requireStaff, requireRole } = require('../middleware/staffAuth');
const {
  verifyOAuthHmac,
  verifyWebhookHmac,
  buildAuthorizeUrl,
  exchangeCodeForToken,
  fetchCustomersPage,
  fetchOrdersPage,
  registerWebhook,
  describeShopifyError,
} = require('../utils/shopifyClient');
const {
  findOrCreateCustomerFromShopify,
  customerFromOrder,
  upsertShopifyOrderFromShopify,
  recordSyncEvent,
  startImport,
  importProgress,
} = require('../services/shopifySync.service');

const shopifyOrders = require('../services/shopifyOrders.service');

const router = express.Router();
const { ShopifyStore, ShopifySyncEvent, Customer, ShopifyOrder } = db;

const SCOPES = 'read_customers,read_orders';

const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// Where this server is reachable from outside, read from SHOPIFY_APP_URL. Only
// the origin is used, so a pasted link with a path or query string after the
// domain still works.
const appOrigin = () => {
  try { return new URL(String(process.env.SHOPIFY_APP_URL || '')).origin; } catch { return ''; }
};

const WEBHOOK_TOPICS = [
  ['customers/create', '/api/oms/shopify/webhooks/customers'],
  ['customers/update', '/api/oms/shopify/webhooks/customers'],
  ['orders/create', '/api/oms/shopify/webhooks/orders'],
  ['orders/updated', '/api/oms/shopify/webhooks/orders'],
];

// Subscribes the shop to the four events this server handles, so customers and
// orders arrive as they happen. Each is reported on its own: one failing does
// not stop the rest.
const registerAllWebhooks = async ({ shop, accessToken }) => {
  const origin = appOrigin();
  const results = [];
  for (const [topic, path] of WEBHOOK_TOPICS) {
    try {
      results.push(await registerWebhook({ shop, accessToken, topic, address: `${origin}${path}` }));
    } catch (error) {
      results.push({ topic, address: `${origin}${path}`, result: 'failed', message: describeShopifyError(error) });
    }
  }
  return results;
};

const connectedStore = async () => {
  const store = await ShopifyStore.findOne({ where: { shopDomain: process.env.SHOPIFY_SHOP_DOMAIN } });
  if (!store || !store.accessTokenEncrypted) return null;
  return { store, accessToken: Encryption.decryptApiKey(store.accessTokenEncrypted) };
};

router.get('/install', (req, res) => {
  const shop = process.env.SHOPIFY_SHOP_DOMAIN;
  const clientId = process.env.SHOPIFY_CLIENT_ID;

  if (!shop || !appOrigin() || !clientId || !process.env.ENCRYPTION_KEY) {
    return res.status(500).json({
      success: false,
      message: 'SHOPIFY_SHOP_DOMAIN, SHOPIFY_APP_URL, SHOPIFY_CLIENT_ID and ENCRYPTION_KEY must be set to install.',
    });
  }

  const state = crypto.randomBytes(16).toString('hex');
  res.cookie('shopify_oauth_state', state, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    maxAge: 5 * 60 * 1000,
  });

  const url = buildAuthorizeUrl({
    shop,
    clientId,
    scopes: SCOPES,
    redirectUri: `${appOrigin()}/api/oms/shopify/callback`,
    state,
  });
  res.redirect(url);
});

router.get('/callback', asyncHandler(async (req, res) => {
  const secret = process.env.SHOPIFY_CLIENT_SECRET;
  if (!verifyOAuthHmac(req.query, secret)) {
    return res.status(401).json({ success: false, message: 'Invalid HMAC signature.' });
  }
  if (req.query.shop !== process.env.SHOPIFY_SHOP_DOMAIN) {
    return res.status(403).json({ success: false, message: 'This app can only be installed on the configured shop.' });
  }
  if (!req.query.state || req.query.state !== req.cookies?.shopify_oauth_state) {
    return res.status(401).json({ success: false, message: 'Invalid or missing state parameter.' });
  }

  const { shop, code } = req.query;
  const { access_token: accessToken, scope } = await exchangeCodeForToken({
    shop,
    clientId: process.env.SHOPIFY_CLIENT_ID,
    clientSecret: secret,
    code,
  });

  const [store] = await ShopifyStore.findOrCreate({
    where: { shopDomain: shop },
    defaults: { shopDomain: shop, accessTokenEncrypted: '', scopes: '', installedAt: new Date() },
  });
  await store.update({
    accessTokenEncrypted: Encryption.encryptApiKey(accessToken),
    scopes: scope,
    installedAt: new Date(),
  });

  res.clearCookie('shopify_oauth_state');

  // Subscribe to the events straight away, so nothing more has to be set up by
  // hand in Shopify. What happened is shown, and also kept in the sync log.
  const webhooks = await registerAllWebhooks({ shop, accessToken });
  const failed = webhooks.filter((entry) => entry.result === 'failed');
  try {
    await recordSyncEvent({
      type: 'webhooks',
      shopifyId: null,
      dedupeKey: `webhooks-${Date.now()}`,
      result: failed.length ? 'error' : 'success',
      errorMessage: failed.length ? failed.map((entry) => `${entry.topic}: ${entry.message}`).join(' ').slice(0, 500) : null,
      payloadSummary: `Webhooks after install: ${webhooks.map((entry) => `${entry.topic} ${entry.result}`).join(', ')}`.slice(0, 500),
    });
  } catch (loggingError) {
    console.error('Failed to record the webhook registration event:', loggingError);
  }
  const rows = webhooks.map((entry) => `<li>${entry.topic}: ${entry.result}${entry.message ? ` — ${entry.message}` : ''}</li>`).join('');
  res.type('html').send(`<!doctype html><meta charset="utf-8"><title>Shopify connected</title><body style="font-family:system-ui;max-width:560px;margin:48px auto;padding:0 16px"><h2>Shopify is connected</h2><p>Customers and orders will now arrive as they happen.</p><ul>${rows}</ul><p>${failed.length ? 'Some webhooks could not be set up. Open Shopify Sync in the Owner section to try again.' : 'You can close this tab and open Shopify Sync to import what the store already holds.'}</p></body>`);
}));

const requireWebhookSignature = (req, res, next) => {
  const hmacHeader = req.get('X-Shopify-Hmac-Sha256');
  if (!verifyWebhookHmac(req.rawBody, hmacHeader, process.env.SHOPIFY_CLIENT_SECRET)) {
    return res.status(401).json({ success: false, message: 'Invalid HMAC signature.' });
  }
  const dedupeKey = req.get('X-Shopify-Webhook-Id');
  if (!dedupeKey) {
    return res.status(400).json({ success: false, message: 'Missing X-Shopify-Webhook-Id header.' });
  }
  req.shopifyDedupeKey = dedupeKey;
  return next();
};

router.post('/webhooks/customers', requireWebhookSignature, asyncHandler(async (req, res) => {
  const payload = req.body;
  try {
    const customer = await findOrCreateCustomerFromShopify(payload);
    await recordSyncEvent({
      type: 'customer',
      shopifyId: payload.id != null ? String(payload.id) : null,
      dedupeKey: req.shopifyDedupeKey,
      result: 'success',
      payloadSummary: `${customer.fullName} (${customer.email || customer.phone || 'no contact info'})`,
    });
  } catch (error) {
    // Both the ShopifySyncEvent columns above are STRING(500) — an
    // unusually long error message would otherwise throw here too and
    // escape as an unlogged 500, the opposite of this fallback's intent.
    try {
      await recordSyncEvent({
        type: 'customer',
        shopifyId: payload?.id != null ? String(payload.id) : null,
        dedupeKey: req.shopifyDedupeKey,
        result: 'error',
        errorMessage: String(error.message).slice(0, 500),
      });
    } catch (loggingError) {
      console.error('Failed to record Shopify customer sync error event:', loggingError);
    }
    // Shopify never retries a 200. The upserts and recordSyncEvent's
    // dedupeKey handling are idempotent, so a retry (reusing the same
    // X-Shopify-Webhook-Id) is safe — a 500 here is what makes Shopify
    // retry a transient failure instead of silently losing the sync.
    return res.status(500).send('error');
  }
  res.status(200).send('ok');
}));

router.post('/webhooks/orders', requireWebhookSignature, asyncHandler(async (req, res) => {
  const payload = req.body;
  // A guest checkout has no Shopify customer; it is attached by the phone number
  // on the order. With no number there is nobody to attach it to, so it is skipped.
  const owner = customerFromOrder(payload);
  if (!owner) {
    await recordSyncEvent({
      type: 'order',
      shopifyId: payload.id != null ? String(payload.id) : null,
      dedupeKey: req.shopifyDedupeKey,
      result: 'skipped',
      payloadSummary: 'Guest/POS order with no customer or phone number — skipped',
    });
    return res.status(200).send('ok');
  }
  try {
    const customer = await findOrCreateCustomerFromShopify(owner.customer, { fallbackPhone: owner.fallbackPhone });
    const order = await upsertShopifyOrderFromShopify(payload, customer.id);
    await recordSyncEvent({
      type: 'order',
      shopifyId: payload.id != null ? String(payload.id) : null,
      dedupeKey: req.shopifyDedupeKey,
      result: 'success',
      payloadSummary: `Order ${order.orderNumber || order.shopifyOrderId} — ${order.financialStatus || 'unknown status'}`,
    });
  } catch (error) {
    try {
      await recordSyncEvent({
        type: 'order',
        shopifyId: payload?.id != null ? String(payload.id) : null,
        dedupeKey: req.shopifyDedupeKey,
        result: 'error',
        errorMessage: String(error.message).slice(0, 500),
      });
    } catch (loggingError) {
      console.error('Failed to record Shopify order sync error event:', loggingError);
    }
    return res.status(500).send('error');
  }
  res.status(200).send('ok');
}));

const requireConnection = async (res) => {
  const connection = await connectedStore();
  if (!connection) {
    res.status(409).json({ success: false, message: 'Shopify is not connected yet. Use Connect Shopify first.' });
    return null;
  }
  return connection;
};

// Brings across the customers and orders the store already holds.
router.get('/orders', requireStaff, requireRole('owner', 'admin'), asyncHandler(async (req, res) => {
  res.json({ success: true, data: await shopifyOrders.listOrders(req.query) });
}));

router.get('/orders/:id', requireStaff, requireRole('owner', 'admin'), asyncHandler(async (req, res) => {
  if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return res.status(404).json({ success: false, message: 'Order not found.' });
  const order = await shopifyOrders.getOrder(req.params.id);
  if (!order) return res.status(404).json({ success: false, message: 'Order not found.' });
  res.json({ success: true, data: { order } });
}));

router.get('/metrics', requireStaff, requireRole('owner', 'admin'), asyncHandler(async (req, res) => {
  res.json({ success: true, data: { metrics: await shopifyOrders.metrics(req.query) } });
}));

router.post('/import', requireStaff, requireRole('owner', 'admin'), asyncHandler(async (req, res) => {
  const connection = await requireConnection(res);
  if (!connection) return null;
  const outcome = startImport({
    shop: connection.store.shopDomain,
    accessToken: connection.accessToken,
    fetchCustomersPage,
    fetchOrdersPage,
    describeError: describeShopifyError,
  });
  return res.status(202).json({ success: true, data: { ...outcome, progress: importProgress() } });
}));

router.get('/import-status', requireStaff, requireRole('owner', 'admin'), asyncHandler(async (req, res) => {
  res.json({ success: true, data: importProgress() });
}));

// Subscribes the shop to the events again, for when it was not done at install
// or a subscription was removed in Shopify.
router.post('/register-webhooks', requireStaff, requireRole('owner', 'admin'), asyncHandler(async (req, res) => {
  const connection = await requireConnection(res);
  if (!connection) return null;
  const webhooks = await registerAllWebhooks({ shop: connection.store.shopDomain, accessToken: connection.accessToken });
  return res.json({ success: true, data: { webhooks } });
}));

router.get('/sync-status', requireStaff, requireRole('owner', 'admin'), asyncHandler(async (req, res) => {
  const [linkedCustomers, ordersSynced, lastEvent, recentEvents] = await Promise.all([
    Customer.count({ where: { shopifyCustomerId: { [db.Sequelize.Op.ne]: null } } }),
    ShopifyOrder.count(),
    ShopifySyncEvent.findOne({ where: { result: 'success' }, order: [['createdAt', 'DESC']] }),
    ShopifySyncEvent.findAll({ order: [['createdAt', 'DESC']], limit: 50 }),
  ]);

  const store = await ShopifyStore.findOne({ where: { shopDomain: process.env.SHOPIFY_SHOP_DOMAIN || '' } });
  res.json({
    success: true,
    data: {
      // What is set up, so the page can say what is missing. Only whether a
      // secret is present is reported, never the value.
      setup: {
        shopDomain: process.env.SHOPIFY_SHOP_DOMAIN || null,
        appOrigin: appOrigin() || null,
        hasClientId: Boolean(process.env.SHOPIFY_CLIENT_ID),
        hasClientSecret: Boolean(process.env.SHOPIFY_CLIENT_SECRET),
        hasEncryptionKey: Boolean(process.env.ENCRYPTION_KEY),
        connected: Boolean(store && store.accessTokenEncrypted),
        scopes: store?.scopes || '',
        installedAt: store?.installedAt || null,
        webhookAddresses: [...new Set(WEBHOOK_TOPICS.map(([, path]) => `${appOrigin()}${path}`))],
      },
      linkedCustomers,
      ordersSynced,
      lastSyncAt: lastEvent?.createdAt || null,
      recentEvents: recentEvents.map((event) => ({
        type: event.type,
        shopifyId: event.shopifyId,
        result: event.result,
        errorMessage: event.errorMessage,
        payloadSummary: event.payloadSummary,
        createdAt: event.createdAt,
      })),
    },
  });
}));

module.exports = router;
