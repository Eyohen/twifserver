'use strict';

const crypto = require('crypto');
const db = require('../models');
const { phoneKey } = require('../utils/phone');
const { detailsFromShopifyOrder } = require('./shopifyOrders.service');

const { Customer, ShopifyOrder, ShopifySyncEvent } = db;

const shopifyFullName = (shopifyCustomer) => {
  const name = [shopifyCustomer.first_name, shopifyCustomer.last_name]
    .filter(Boolean)
    .join(' ')
    .trim();
  return name || 'Shopify Customer';
};

// The phone number is what identifies a person, so it is tried first: a bespoke
// customer who later orders on Shopify (or the other way round) ends up as one
// profile, whichever way each number was written. The order is the Shopify id
// this customer was linked to before, then phone (last ten digits), then email.
// Archived customers are never matched, since their number may now belong to
// someone else. Once matched, the Shopify id is stamped on if there is none yet,
// so later webhooks land here even if the number or email changes.
//
// fallbackPhone is the number on the order (shipping, billing or the order
// itself), used when the Shopify customer record carries none.
const phoneOfShopifyCustomer = (shopifyCustomer, fallbackPhone) => String(
  shopifyCustomer.phone
  || shopifyCustomer.default_address?.phone
  || (Array.isArray(shopifyCustomer.addresses) ? shopifyCustomer.addresses.find((address) => address?.phone)?.phone : '')
  || fallbackPhone
  || '',
).trim();

const findOrCreateCustomerFromShopify = async (shopifyCustomer, { fallbackPhone } = {}) => {
  const shopifyCustomerId = shopifyCustomer.id != null ? String(shopifyCustomer.id) : null;
  const email = shopifyCustomer.email ? String(shopifyCustomer.email).trim() : null;
  const phone = phoneOfShopifyCustomer(shopifyCustomer, fallbackPhone) || null;
  const notArchived = { category: { [db.Sequelize.Op.ne]: 'Archived' } };

  let customer = shopifyCustomerId ? await Customer.findOne({ where: { shopifyCustomerId } }) : null;
  if (!customer && phoneKey(phone)) {
    const candidates = await Customer.findAll({ where: { phone: { [db.Sequelize.Op.ne]: null }, ...notArchived }, order: [['createdAt', 'ASC']] });
    customer = candidates.find((candidate) => phoneKey(candidate.phone) === phoneKey(phone)) || null;
  }
  if (!customer && email) customer = await Customer.findOne({ where: { email, ...notArchived } });

  if (customer) {
    // A guest checkout is unverified: it only lets the order be attached, and
    // never adds an email or number to a profile that was already there.
    const guest = shopifyCustomerId == null;
    await customer.update({
      shopifyCustomerId: customer.shopifyCustomerId || shopifyCustomerId,
      email: guest ? customer.email : (customer.email || email),
      phone: guest ? customer.phone : (customer.phone || phone),
    });
    return customer;
  }

  try {
    return await Customer.create({
      fullName: shopifyFullName(shopifyCustomer),
      email,
      phone,
      shopifyCustomerId,
      origin: 'shopify',
      category: 'New',
      portalToken: crypto.randomBytes(32).toString('hex'),
    });
  } catch (error) {
    if (error.name !== 'SequelizeUniqueConstraintError') throw error;

    // A unique index (shopifyCustomerId or phone) collided with a row not
    // caught by the lookups above — a race let another concurrent webhook
    // create it first. Link to that existing customer instead of failing
    // the whole sync.
    const collided = (shopifyCustomerId ? await Customer.findOne({ where: { shopifyCustomerId } }) : null)
      || (phone ? await Customer.findOne({ where: { phone } }) : null);
    if (!collided) throw error;

    await collided.update({
      shopifyCustomerId: collided.shopifyCustomerId || shopifyCustomerId,
      email: collided.email || email,
      phone: collided.phone || phone,
    });
    return collided;
  }
};

// Who an order belongs to. A Shopify customer on the order is used as it is. A
// guest checkout has none, so the order's own contact details stand in — but only
// when there is a phone number to identify them by; without one there is nobody
// to attach the order to, and it is skipped.
const customerFromOrder = (order) => {
  const fallbackPhone = String(
    order.customer?.phone || order.phone || order.shipping_address?.phone || order.billing_address?.phone || '',
  ).trim();
  if (order.customer?.id) return { customer: order.customer, fallbackPhone };
  if (!phoneKey(fallbackPhone)) return null;
  const address = order.shipping_address || order.billing_address || {};
  return {
    customer: {
      id: null,
      first_name: order.customer?.first_name || address.first_name || '',
      last_name: order.customer?.last_name || address.last_name || '',
      email: order.email || order.contact_email || order.customer?.email || null,
      phone: fallbackPhone,
    },
    fallbackPhone,
  };
};

// Summary only — no line items. Keyed on shopifyOrderId so re-delivery of
// the same webhook (or the bulk import re-running) updates the existing
// row instead of duplicating it.
const upsertShopifyOrderFromShopify = async (shopifyOrder, customerId) => {
  const shopifyOrderId = String(shopifyOrder.id);
  const [order] = await ShopifyOrder.findOrCreate({
    where: { shopifyOrderId },
    defaults: {
      customerId: customerId || null,
      shopifyOrderId,
      orderNumber: shopifyOrder.name
        || (shopifyOrder.order_number != null ? String(shopifyOrder.order_number) : null),
      total: Number(shopifyOrder.total_price || 0),
      currency: shopifyOrder.currency || null,
      financialStatus: shopifyOrder.financial_status || null,
      fulfillmentStatus: shopifyOrder.fulfillment_status || null,
      placedAt: shopifyOrder.created_at || null,
      shopifyAdminUrl: shopifyOrder.admin_graphql_api_id || null,
      details: detailsFromShopifyOrder(shopifyOrder),
    },
  });

  await order.update({
    customerId: customerId || order.customerId,
    financialStatus: shopifyOrder.financial_status || order.financialStatus,
    fulfillmentStatus: shopifyOrder.fulfillment_status || order.fulfillmentStatus,
    total: shopifyOrder.total_price != null ? Number(shopifyOrder.total_price) : order.total,
    details: detailsFromShopifyOrder(shopifyOrder),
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
        // Guest checkouts and POS orders with no phone number have nobody to attach to.
        // Such an order is still kept, with no customer, so the figures count it.
        const owner = customerFromOrder(order);
        try {
          const customer = owner ? await findOrCreateCustomerFromShopify(owner.customer, { fallbackPhone: owner.fallbackPhone }) : null;
          await upsertShopifyOrderFromShopify(order, customer ? customer.id : null);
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
  customerFromOrder,
  upsertShopifyOrderFromShopify,
  recordSyncEvent,
};
