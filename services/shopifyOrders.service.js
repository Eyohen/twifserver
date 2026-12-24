'use strict';

const db = require('../models');
const { phoneKey } = require('../utils/phone');

const { Customer, ShopifyOrder } = db;
const { Op } = db.Sequelize;

// Nigeria is UTC+1 all year, so a day filter means that day in Lagos, not in UTC.
const dayStart = (day) => (/^\d{4}-\d{2}-\d{2}$/.test(String(day || '')) ? new Date(`${day}T00:00:00+01:00`) : null);
const dayEnd = (day) => (/^\d{4}-\d{2}-\d{2}$/.test(String(day || '')) ? new Date(`${day}T23:59:59.999+01:00`) : null);

const periodWhere = (from, to) => {
  const start = dayStart(from);
  const end = dayEnd(to);
  if (!start && !end) return {};
  return { placedAt: { ...(start ? { [Op.gte]: start } : {}), ...(end ? { [Op.lte]: end } : {}) } };
};

// What is kept from a Shopify order beyond the summary columns: enough to show
// what was bought and where it goes, without the whole payload.
const money = (value) => Number(value || 0);
const detailsFromShopifyOrder = (order) => {
  const address = order.shipping_address || order.billing_address || null;
  return {
    lineItems: (Array.isArray(order.line_items) ? order.line_items : []).map((item) => ({
      title: String(item.title || item.name || 'Item'),
      variantTitle: item.variant_title ? String(item.variant_title) : '',
      sku: item.sku ? String(item.sku) : '',
      quantity: Number(item.quantity || 1),
      price: money(item.price),
    })),
    subtotal: money(order.subtotal_price),
    shipping: money(order.total_shipping_price_set?.shop_money?.amount ?? order.shipping_lines?.[0]?.price),
    discounts: money(order.total_discounts),
    tax: money(order.total_tax),
    customerName: [order.customer?.first_name, order.customer?.last_name].filter(Boolean).join(' ')
      || [address?.first_name, address?.last_name].filter(Boolean).join(' '),
    email: order.email || order.contact_email || order.customer?.email || '',
    phone: order.phone || order.customer?.phone || address?.phone || '',
    shippingAddress: address ? {
      name: [address.first_name, address.last_name].filter(Boolean).join(' ') || address.name || '',
      line1: address.address1 || '',
      line2: address.address2 || '',
      city: address.city || '',
      state: address.province || '',
      country: address.country || '',
      phone: address.phone || '',
    } : null,
    note: order.note ? String(order.note) : '',
    tags: order.tags ? String(order.tags) : '',
    source: order.source_name ? String(order.source_name) : '',
    locationId: order.location_id != null ? String(order.location_id) : '',
    gateway: Array.isArray(order.payment_gateway_names) ? order.payment_gateway_names.join(', ') : '',
  };
};

// Where the order lives in Shopify's admin. The stored value is Shopify's internal
// id, not a link, so the link is built from the order id and the shop name.
const adminUrlOf = (row) => {
  const handle = String(process.env.SHOPIFY_SHOP_DOMAIN || '').replace(/\.myshopify\.com$/i, '');
  return handle && row.shopifyOrderId ? `https://admin.shopify.com/store/${handle}/orders/${row.shopifyOrderId}` : null;
};

// Which store an order came from, as Shopify shows it: the sales channel (online
// store, point of sale…) and, for a shop sale, the location's name. Names of
// locations need the app to have the read_locations permission; without it the
// channel is shown alone. Looked up once in ten minutes, never blocking the order.
const CHANNELS = { web: 'Online Store', pos: 'Point of Sale', shopify_draft_order: 'Draft order', iphone: 'Shopify mobile app', android: 'Shopify mobile app' };
const channelLabel = (name) => {
  const key = String(name || '').trim();
  if (!key) return '';
  return CHANNELS[key] || key.replace(/_/g, ' ').replace(/^./, (letter) => letter.toUpperCase());
};

// Shop names by Shopify location id. Shopify only hands out location names to apps
// holding the read_locations permission, so a name is taken from the one place an
// order states it without that: its activity timeline, where a fulfilment reads
// "…fulfilled from Abuja Maitama." The result is kept on the store record, so each
// shop is looked up once and never again. If the permission is ever granted, the
// locations list is used first.
const fulfilledFrom = (message) => {
  const text = String(message || '').replace(/<[^>]+>/g, '');
  if (!/fulfilled/i.test(text)) return '';
  const match = text.match(/\bfrom (.+?)\.?\s*$/i);
  return match ? match[1].trim() : '';
};

const unresolved = new Map();   // location id -> when it was last tried and not found
const inFlight = new Map();     // location id -> the lookup already under way
const RETRY_AFTER = 10 * 60 * 1000;

const lookUpLocationName = async (locationId) => {
  const Encryption = require('../utils/encryption');
  const { fetchPage, fetchOrderEvents } = require('../utils/shopifyClient');
  const store = await db.ShopifyStore.findOne({ where: { shopDomain: process.env.SHOPIFY_SHOP_DOMAIN || '' } });
  if (!store?.accessTokenEncrypted) return '';
  const names = { ...(store.locationNames || {}) };
  if (names[locationId]) return names[locationId];
  const accessToken = Encryption.decryptApiKey(store.accessTokenEncrypted);
  let found = '';

  try {
    const { items } = await fetchPage({ shop: store.shopDomain, accessToken, resource: 'locations' });
    items.forEach((location) => { names[String(location.id)] = String(location.name || ''); });
    found = names[locationId] || '';
  } catch { /* no read_locations permission: the order timeline is used instead */ }

  if (!found) {
    const candidates = await ShopifyOrder.findAll({
      where: db.Sequelize.where(db.sequelize.literal('"details"->>\'locationId\''), String(locationId)),
      attributes: ['shopifyOrderId'],
      order: [['placedAt', 'DESC']],
      limit: 4,
    });
    for (const candidate of candidates) {
      try {
        const messages = await fetchOrderEvents({ shop: store.shopDomain, accessToken, orderId: candidate.shopifyOrderId });
        found = messages.map(fulfilledFrom).find(Boolean) || '';
        if (found) { names[locationId] = found; break; }
      } catch { /* try the next order */ }
    }
  }

  if (found) await store.update({ locationNames: names });
  return found;
};

const locationNameOf = async (locationId) => {
  const id = String(locationId || '');
  if (!id) return '';
  const known = (await db.ShopifyStore.findOne({ where: { shopDomain: process.env.SHOPIFY_SHOP_DOMAIN || '' }, attributes: ['locationNames'] }))?.locationNames?.[id];
  if (known) return known;
  if (unresolved.has(id) && Date.now() - unresolved.get(id) < RETRY_AFTER) return '';
  if (!inFlight.has(id)) {
    inFlight.set(id, lookUpLocationName(id)
      .catch(() => '')
      .then((name) => { if (!name) unresolved.set(id, Date.now()); else unresolved.delete(id); inFlight.delete(id); return name; }));
  }
  return inFlight.get(id);
};

// The store as shown on an order: null for an order synced before its details were
// kept, otherwise the channel and, for a shop sale, the location's name.
const storeOf = async (details) => (details
  ? { channel: channelLabel(details.source), location: await locationNameOf(details.locationId) }
  : null);

const summaryOf = (row) => ({
  id: row.id,
  orderNumber: row.orderNumber,
  placedAt: row.placedAt,
  total: Number(row.total || 0),
  currency: row.currency || 'NGN',
  financialStatus: row.financialStatus || 'pending',
  fulfillmentStatus: row.fulfillmentStatus || 'unfulfilled',
  shopifyAdminUrl: adminUrlOf(row),
  itemCount: Array.isArray(row.details?.lineItems) ? row.details.lineItems.reduce((sum, item) => sum + Number(item.quantity || 0), 0) : null,
  customer: row.customer ? {
    id: row.customer.id, fullName: row.customer.fullName, phone: row.customer.phone, email: row.customer.email,
  } : {
    // No customer record (a guest or counter sale): show what the order itself holds.
    id: null,
    fullName: row.details?.customerName || 'Guest',
    phone: row.details?.phone || '',
    email: row.details?.email || '',
  },
});

const filtersWhere = ({ from, to, payment, fulfillment }) => {
  const where = { ...periodWhere(from, to) };
  if (payment) where.financialStatus = payment === 'pending' ? { [Op.or]: [payment, null] } : payment;
  if (fulfillment) {
    where.fulfillmentStatus = fulfillment === 'unfulfilled' ? { [Op.or]: [null, 'unfulfilled'] } : fulfillment;
  }
  return where;
};

const listOrders = async (query) => {
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const pageSize = Math.min(100, Math.max(1, parseInt(query.pageSize, 10) || 50));
  const where = filtersWhere(query);
  const search = String(query.search || '').trim();

  const include = [{ model: Customer, as: 'customer', attributes: ['id', 'fullName', 'phone', 'email'], required: false }];
  let rows;
  let total;

  if (search) {
    // Order number, customer name or email by text; phone by its digits, so
    // "0803…" finds a customer stored as "+234803…". Done over the filtered set
    // in memory: a store's orders are far fewer than the invoices elsewhere.
    const all = await ShopifyOrder.findAll({ where, include, order: [['placedAt', 'DESC'], ['createdAt', 'DESC']] });
    const needle = search.toLowerCase();
    const digits = search.replace(/\D/g, '');
    const matched = all.filter((row) => {
      if (String(row.orderNumber || '').toLowerCase().includes(needle.replace(/^#/, '')) || String(row.orderNumber || '').toLowerCase().includes(needle)) return true;
      const customer = row.customer || { fullName: row.details?.customerName, email: row.details?.email, phone: row.details?.phone };
      if (customer && (String(customer.fullName || '').toLowerCase().includes(needle) || String(customer.email || '').toLowerCase().includes(needle))) return true;
      return digits.length >= 4 && customer && phoneKey(customer.phone).includes(digits.replace(/^0+/, '').slice(-10));
    });
    total = matched.length;
    rows = matched.slice((page - 1) * pageSize, page * pageSize);
  } else {
    const result = await ShopifyOrder.findAndCountAll({
      where, include, order: [['placedAt', 'DESC'], ['createdAt', 'DESC']], limit: pageSize, offset: (page - 1) * pageSize,
    });
    rows = result.rows;
    total = result.count;
  }

  const orders = await Promise.all(rows.map(async (row) => ({ ...summaryOf(row), store: await storeOf(row.details) })));
  return { orders, total, page, pageSize };
};

const getOrder = async (id) => {
  const row = await ShopifyOrder.findByPk(id, {
    include: [{ model: Customer, as: 'customer', attributes: ['id', 'fullName', 'phone', 'email'], required: false }],
  });
  if (!row) return null;
  const details = row.details || null;
  return {
    ...summaryOf(row),
    details,
    store: await storeOf(details),
  };
};

// Figures for a period. Revenue is what has been paid; orders awaiting payment
// are shown beside it, not in it, and refunded or voided orders are in neither.
// Kept apart from the bespoke invoice revenue on purpose.
const metrics = async ({ from, to }) => {
  const rows = await ShopifyOrder.findAll({
    where: periodWhere(from, to),
    attributes: ['id', 'customerId', 'total', 'currency', 'financialStatus', 'fulfillmentStatus', 'placedAt', 'details'],
  });
  const paid = rows.filter((row) => ['paid', 'partially_refunded'].includes(row.financialStatus));
  const awaiting = rows.filter((row) => !row.financialStatus || ['pending', 'authorized', 'partially_paid'].includes(row.financialStatus));
  const cancelled = rows.filter((row) => ['refunded', 'voided'].includes(row.financialStatus));
  const live = rows.filter((row) => !['refunded', 'voided'].includes(row.financialStatus));
  const sum = (list) => list.reduce((total, row) => total + Number(row.total || 0), 0);

  // New = a customer whose first Shopify order falls in the period.
  const customerIds = [...new Set(live.map((row) => row.customerId).filter(Boolean))];
  let newCustomers = 0;
  if (customerIds.length) {
    const firsts = await ShopifyOrder.findAll({
      where: { customerId: { [Op.in]: customerIds } },
      attributes: ['customerId', [db.sequelize.fn('MIN', db.sequelize.col('placedAt')), 'firstAt']],
      group: ['customerId'],
      raw: true,
    });
    const start = dayStart(from);
    newCustomers = firsts.filter((entry) => !start || new Date(entry.firstAt) >= start).length;
  }

  const products = new Map();
  live.forEach((row) => {
    (Array.isArray(row.details?.lineItems) ? row.details.lineItems : []).forEach((item) => {
      const entry = products.get(item.title) || { title: item.title, quantity: 0, revenue: 0 };
      entry.quantity += Number(item.quantity || 0);
      entry.revenue += Number(item.quantity || 0) * Number(item.price || 0);
      products.set(item.title, entry);
    });
  });

  return {
    currency: rows[0]?.currency || 'NGN',
    orderCount: live.length,
    revenue: sum(paid),
    paidCount: paid.length,
    averageOrderValue: paid.length ? sum(paid) / paid.length : 0,
    awaitingPaymentCount: awaiting.length,
    awaitingPaymentAmount: sum(awaiting),
    refundedOrVoidedCount: cancelled.length,
    unfulfilledCount: live.filter((row) => !row.fulfillmentStatus || row.fulfillmentStatus === 'unfulfilled').length,
    customers: customerIds.length,
    newCustomers,
    returningCustomers: customerIds.length - newCustomers,
    topProducts: [...products.values()].sort((a, b) => b.quantity - a.quantity).slice(0, 10),
    // Order details are only kept from the next sync on; until an order has been
    // synced again it has no items, and the product list says so rather than guess.
    ordersWithoutItems: live.filter((row) => !row.details?.lineItems).length,
  };
};

module.exports = { detailsFromShopifyOrder, listOrders, getOrder, metrics };
