'use strict';

const crypto = require('crypto');
const db = require('../models');

const { Customer, ShopifyOrder, ShopifySyncEvent } = db;

// Shopify normalizes phone numbers to E.164 (+2348012345678); this OMS
// stores local format (08012345678). Comparing the last 10 digits matches
// across both formats without touching how phone is stored/displayed
// elsewhere in the app.
const last10Digits = (phone) => String(phone || '').replace(/\D/g, '').slice(-10);

const shopifyFullName = (shopifyCustomer) => {
  const name = [shopifyCustomer.first_name, shopifyCustomer.last_name]
    .filter(Boolean)
    .join(' ')
    .trim();
  return name || 'Shopify Customer';
};

// Matched in this order: a customer already linked to this exact Shopify
// id, then by email, then by phone — so a bespoke customer who later
// orders on Shopify (or vice versa) ends up as one profile, not two. Once
// matched, shopifyCustomerId is stamped on so later webhooks for the same
// Shopify customer land here even if they change their email afterward.
const findOrCreateCustomerFromShopify = async (shopifyCustomer) => {
  const shopifyCustomerId = String(shopifyCustomer.id);
  const email = shopifyCustomer.email ? String(shopifyCustomer.email).trim() : null;
  const phone = shopifyCustomer.phone ? String(shopifyCustomer.phone).trim() : null;

  let customer = await Customer.findOne({ where: { shopifyCustomerId } });
  if (!customer && email) customer = await Customer.findOne({ where: { email } });
  if (!customer && phone) {
    const targetPhone = last10Digits(phone);
    if (targetPhone) {
      const candidates = await Customer.findAll({ where: { phone: { [db.Sequelize.Op.ne]: null } } });
      customer = candidates.find((candidate) => last10Digits(candidate.phone) === targetPhone) || null;
    }
  }

  if (customer) {
    await customer.update({
      shopifyCustomerId,
      email: customer.email || email,
      phone: customer.phone || phone,
    });
    return customer;
  }

  try {
    return await Customer.create({
      fullName: shopifyFullName(shopifyCustomer),
      email,
      phone,
      shopifyCustomerId,
      category: 'New',
      portalToken: crypto.randomBytes(32).toString('hex'),
    });
  } catch (error) {
    if (error.name !== 'SequelizeUniqueConstraintError') throw error;

    // A unique index (shopifyCustomerId or phone) collided with a row not
    // caught by the lookups above — a race let another concurrent webhook
    // create it first. Link to that existing customer instead of failing
    // the whole sync.
    const collided = (await Customer.findOne({ where: { shopifyCustomerId } }))
      || (phone ? await Customer.findOne({ where: { phone } }) : null);
    if (!collided) throw error;

    await collided.update({
      shopifyCustomerId,
      email: collided.email || email,
      phone: collided.phone || phone,
    });
    return collided;
  }
};

// Summary only — no line items. Keyed on shopifyOrderId so re-delivery of
// the same webhook (or the bulk import re-running) updates the existing
// row instead of duplicating it.
const upsertShopifyOrderFromShopify = async (shopifyOrder, customerId) => {
  const shopifyOrderId = String(shopifyOrder.id);
  const [order] = await ShopifyOrder.findOrCreate({
    where: { shopifyOrderId },
    defaults: {
      customerId,
      shopifyOrderId,
      orderNumber: shopifyOrder.name
        || (shopifyOrder.order_number != null ? String(shopifyOrder.order_number) : null),
      total: Number(shopifyOrder.total_price || 0),
      currency: shopifyOrder.currency || null,
      financialStatus: shopifyOrder.financial_status || null,
      fulfillmentStatus: shopifyOrder.fulfillment_status || null,
      placedAt: shopifyOrder.created_at || null,
      shopifyAdminUrl: shopifyOrder.admin_graphql_api_id || null,
    },
  });

  await order.update({
    customerId,
    financialStatus: shopifyOrder.financial_status || order.financialStatus,
    fulfillmentStatus: shopifyOrder.fulfillment_status || order.fulfillmentStatus,
    total: shopifyOrder.total_price != null ? Number(shopifyOrder.total_price) : order.total,
  });

  return order;
};

// dedupeKey is unique at the DB level, so a retried webhook delivery (same
// X-Shopify-Webhook-Id) throws a SequelizeUniqueConstraintError here, which
// is caught below and reported as { duplicate: true }. No caller currently
// branches on that value — the retried webhook still re-runs the idempotent
// upsert above it (safe, just not short-circuited), and only this second
// sync-event insert is silently absorbed by the unique constraint.
const recordSyncEvent = async ({ type, shopifyId, dedupeKey, result, errorMessage, payloadSummary }) => {
  try {
    await ShopifySyncEvent.create({ type, shopifyId, dedupeKey, result, errorMessage, payloadSummary });
    return { duplicate: false };
  } catch (error) {
    if (error.name === 'SequelizeUniqueConstraintError') return { duplicate: true };
    throw error;
  }
};

// Bringing across what the store already holds. Webhooks only ever report what
// happens from now on, so the customers and orders that were there before are
// read from Shopify directly. The same upserts the webhooks use run here, so
// importing twice, or alongside live webhooks, never makes a duplicate.
//
// One import runs at a time. Its progress is kept in memory for the page to
// poll, which is enough for a single server process; a restart simply loses the
// last report, not any data.
const importState = {
  running: false, startedAt: null, finishedAt: null, stage: null,
  customers: 0, orders: 0, skippedOrders: 0, failures: 0, errors: [], error: null,
};

const resetImportState = () => Object.assign(importState, {
  running: true, startedAt: new Date().toISOString(), finishedAt: null, stage: 'customers',
  customers: 0, orders: 0, skippedOrders: 0, failures: 0, errors: [], error: null,
});

const noteFailure = (what, error) => {
  importState.failures += 1;
  if (importState.errors.length < 10) importState.errors.push(`${what}: ${String(error.message).slice(0, 160)}`);
};

const runImport = async ({ shop, accessToken, fetchCustomersPage, fetchOrdersPage, describeError }) => {
  try {
    let pageInfo = null;
    do {
      const page = await fetchCustomersPage({ shop, accessToken, pageInfo });
      for (const customer of page.customers) {
        try { await findOrCreateCustomerFromShopify(customer); importState.customers += 1; } catch (error) { noteFailure(`Customer ${customer.id}`, error); }
      }
      pageInfo = page.nextPageInfo;
    } while (pageInfo);

    importState.stage = 'orders';
    pageInfo = null;
    do {
      const page = await fetchOrdersPage({ shop, accessToken, pageInfo });
      for (const order of page.orders) {
        // Guest checkouts and many POS orders have no customer to attach to.
        if (!order.customer?.id) { importState.skippedOrders += 1; continue; }
        try {
          const customer = await findOrCreateCustomerFromShopify(order.customer);
          await upsertShopifyOrderFromShopify(order, customer.id);
          importState.orders += 1;
        } catch (error) { noteFailure(`Order ${order.id}`, error); }
      }
      pageInfo = page.nextPageInfo;
    } while (pageInfo);
  } catch (error) {
    error.friendly = describeError ? describeError(error) : error.message;
    importState.error = error;
  } finally {
    importState.running = false;
    importState.stage = null;
    importState.finishedAt = new Date().toISOString();
  }
};

// Starts an import and returns at once; nothing is started if one is running.
const startImport = (clients) => {
  if (importState.running) return { started: false };
  resetImportState();
  runImport(clients).then(async () => {
    try {
      await recordSyncEvent({
        type: 'import',
        shopifyId: null,
        dedupeKey: `import-${importState.startedAt}`,
        result: importState.error ? 'error' : 'success',
        errorMessage: importState.error ? String(importState.error.friendly || importState.error.message).slice(0, 500) : null,
        payloadSummary: `Imported ${importState.customers} customers and ${importState.orders} orders${importState.skippedOrders ? `, ${importState.skippedOrders} guest orders skipped` : ''}${importState.failures ? `, ${importState.failures} failed` : ''}`,
      });
    } catch (loggingError) {
      console.error('Failed to record the Shopify import event:', loggingError);
    }
  });
  return { started: true };
};

const importProgress = () => ({
  running: importState.running,
  stage: importState.stage,
  startedAt: importState.startedAt,
  finishedAt: importState.finishedAt,
  customers: importState.customers,
  orders: importState.orders,
  skippedOrders: importState.skippedOrders,
  failures: importState.failures,
  errors: importState.errors,
  error: importState.error ? String(importState.error.friendly || importState.error.message) : null,
});

module.exports = {
  startImport,
  importProgress,
  findOrCreateCustomerFromShopify,
  upsertShopifyOrderFromShopify,
  recordSyncEvent,
};
