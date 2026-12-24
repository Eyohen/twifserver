// Store letterhead details now live in the Stores table, not here — see
// utils/storeDirectory.js, which this file defers to via getTwifStoreDetails.
const { getTwifStoreDetails } = require('./storeDirectory');

const BANK_DETAILS = {
  accountNumber: process.env.TWIF_BANK_ACCOUNT_NUMBER || '5600520467',
  accountName: process.env.TWIF_BANK_ACCOUNT_NAME || 'The Way It Fits Clothing',
  bankName: process.env.TWIF_BANK_NAME || 'Fidelity Bank',
};

const escapeHtml = (value) => String(value ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

const formatNaira = (value = 0) => {
  const amount = Number(value) || 0;
  return `₦${amount.toLocaleString('en-NG', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
};

const formatDate = (value) => {
  if (!value) return '';
  return new Intl.DateTimeFormat('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  }).format(new Date(value));
};

const paymentStatusLabel = (value = 'partial_paid') => {
  const status = String(value).toLowerCase();
  if (status === 'fully_paid') return 'Fully Paid';
  if (status === 'unpaid') return 'Unpaid';
  return 'Partial Paid';
};

// 'pos' reads as "Pos" under a plain capitalize-first-letter, not the
// initialism store staff actually use.
const paymentMethodLabel = (value = '') => (
  String(value).toLowerCase() === 'pos' ? 'POS' : `${String(value).charAt(0).toUpperCase()}${String(value).slice(1)}`
);

const buildRows = (items = [], showDiscountColumn = true) => items.map((item, index) => {
  const rate = Number(item.rate ?? item.unitPrice ?? 0);
  const quantity = Number(item.quantity ?? item.qty ?? 1);
  const discountPercent = Number(item.discountPercent ?? 0);
  // A discount entered as a naira figure is shown as that figure. It used to be
  // stored only as a percentage worked out from it, and printed as one.
  const inFigures = item.discountMode === 'amount';
  const discount = inFigures
    ? Number(item.discountAmount ?? 0)
    : (Number(item.discountAmount) || (rate * quantity * discountPercent) / 100);
  const amount = Number(item.amount ?? (rate * quantity) - discount);
  const hasFullDiscount = discountPercent >= 100;
  const stripe = index % 2 === 1 ? 'background:#f4f4f4;' : '';

  return `
    <tr>
      <td style="padding:16px 14px;${stripe}">
        <strong style="display:block;color:#2a2a2a;font-size:14px;">${escapeHtml(item.description || item.name || 'Invoice item')}</strong>
        ${item.note ? `<span style="display:block;color:#888;font-size:12px;margin-top:4px;">${escapeHtml(item.note)}</span>` : ''}
      </td>
      <td style="padding:16px 14px;text-align:right;color:${hasFullDiscount ? '#888' : '#4a4a4a'};${hasFullDiscount ? 'text-decoration:line-through;' : ''}${stripe}">${formatNaira(rate)}</td>
      <td style="padding:16px 14px;text-align:center;color:#4a4a4a;${stripe}">${quantity}</td>
      ${showDiscountColumn ? `
      <td style="padding:16px 14px;text-align:center;${stripe}">
        ${(inFigures ? discount : discountPercent) ? `<span style="display:inline-block;background:#f7dede;color:#c2453a;border-radius:999px;padding:4px 10px;font-size:11px;font-weight:800;">${inFigures ? `-${formatNaira(discount)}` : `${Number(discountPercent.toFixed(2))}%`}</span>` : '<span style="color:#777;">—</span>'}
      </td>
      ` : ''}
      <td style="padding:16px 14px;text-align:right;color:#2a2a2a;font-weight:800;${stripe}">${formatNaira(amount)}</td>
    </tr>
  `;
}).join('');

// One row per payment, in the order they were made: the first is the initial
// payment, every later one an additional payment. The date is the day the money
// was received where that was recorded, otherwise the day it was entered. If
// the invoice shows more paid than the recorded payments add up to — an invoice
// from before each payment was kept — the difference is listed as one row, so
// the rows always add up to what the total says.
const buildPaymentRows = (payments = [], amountPaid = 0) => {
  const entries = (Array.isArray(payments) ? payments : [])
    .map((entry) => ({ amount: Number(entry?.amount) || 0, date: entry?.paidOn || entry?.recordedAt || null }))
    .filter((entry) => entry.amount > 0);
  const recorded = entries.reduce((sum, entry) => sum + entry.amount, 0);
  const rows = [];
  if (amountPaid - recorded > 0.005) rows.push({ label: 'Payment received', date: null, amount: Math.round((amountPaid - recorded) * 100) / 100 });
  entries.forEach((entry, index) => rows.push({
    label: rows.length === 0 && index === 0 ? 'Initial Payment' : 'Additional Payment',
    date: entry.date,
    amount: entry.amount,
  }));
  return rows;
};

const createTwifInvoiceHtml = ({
  store = 'lekki',
  invoiceNumber,
  invoiceDate = new Date(),
  // The order sheet's delivery date, which does not exist until the sheet does.
  deliveryDate = '',
  customer = {},
  items = [],
  subtotal,
  eliteDiscountAmount = 0,
  storeCreditApplied = 0,
  // A discount on the whole invoice, taken after the per-item ones. The amount
  // is the figure in naira; the mode and percentage say how it was entered.
  invoiceDiscountMode = 'percent',
  invoiceDiscountPercent = 0,
  invoiceDiscountAmount = 0,
  balanceDue,
  amountReceived = 0,
  // Every payment recorded against the invoice, oldest first. Each keeps its own
  // amount and date; they are listed one by one rather than as a single sum.
  payments = [],
  paymentStatus = 'partial_paid',
  paymentMethod = 'transfer',
  trackingUrl,
  notes = [],
  validityText = 'This invoice is only valid for 48 hours.',
  // A manual discount that an Owner or Admin has not approved yet. The document is
  // marked across every page so it cannot be passed off as the real invoice.
  discountPending = false,
} = {}) => {
  const storeDetails = getTwifStoreDetails(store);
  const computedSubtotal = subtotal ?? items.reduce((sum, item) => {
    const rate = Number(item.rate ?? item.unitPrice ?? 0);
    const quantity = Number(item.quantity ?? item.qty ?? 1);
    return sum + (rate * quantity);
  }, 0);
  // Every deduction is shown, so the customer can follow the page from the line
  // items down to the balance and get the same number.
  const itemDiscountTotal = items.reduce((sum, item) => {
    const rate = Number(item.rate ?? item.unitPrice ?? 0);
    const quantity = Number(item.quantity ?? item.qty ?? 1);
    const percent = Number(item.discountPercent ?? 0);
    const flat = Number(item.discountAmount ?? 0);
    // A figure is exact; a percentage is worked out from the line.
    if (item.discountMode === 'amount') return sum + flat;
    return sum + (percent ? (rate * quantity * percent) / 100 : flat);
  }, 0);
  // No line was ever discounted, so the column has nothing to show but a
  // column of dashes — leave it out of the table rather than print that.
  const showDiscountColumn = items.some((item) => Number(item.discountPercent ?? 0) > 0 || Number(item.discountAmount ?? 0) > 0);
  const invoiceDiscount = Math.max(0, Number(invoiceDiscountAmount) || 0);
  const computedBalance = balanceDue ?? Math.max(
    Number(computedSubtotal) - itemDiscountTotal - invoiceDiscount - Number(eliteDiscountAmount) - Number(storeCreditApplied),
    0
  );
  // `balanceDue` is what the invoice comes to, not what is left to pay — the
  // money already received was never subtracted anywhere, so an invoice marked
  // Fully Paid printed "Balance Due 150,000" beside the Fully Paid badge.
  const amountPaid = Math.min(Math.max(Number(amountReceived) || 0, 0), computedBalance);
  const outstanding = Math.max(computedBalance - amountPaid, 0);
  const paymentRows = buildPaymentRows(payments, amountPaid);
  const safeInvoiceNumber = escapeHtml(invoiceNumber || 'INV00000');
  const storeLabel = escapeHtml(storeDetails.label);
  const safePaymentStatus = escapeHtml(paymentStatusLabel(paymentStatus));
  const safePaymentMethod = escapeHtml(paymentMethodLabel(paymentMethod));
  const safeTrackingUrl = escapeHtml(trackingUrl || '#');
  const defaultNotes = [
    'Your order will be ready in 3–4 weeks from date of payment and measurements.',
    validityText,
  ];
  // A store manager's own note is additional context, not a replacement for
  // the standard turnaround/validity notices — both belong on the invoice.
  const displayNotes = [...defaultNotes, ...notes];

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Twif Invoice ${safeInvoiceNumber}</title>
</head>
<body style="margin:0;padding:0;background:#e8e8e8;font-family:Arial,Helvetica,sans-serif;color:#2a2a2a;letter-spacing:0.01px;">
  ${discountPending ? '<div aria-hidden="true" data-watermark="pending-approval" style="position:fixed;top:0;left:0;right:0;bottom:0;display:flex;align-items:center;justify-content:center;pointer-events:none;z-index:9999;overflow:hidden;"><span style="transform:rotate(-30deg);font-size:min(6.5vw,52px);font-weight:900;letter-spacing:0.05em;color:rgba(194,69,58,0.28);border:0.1em solid rgba(194,69,58,0.28);padding:0.08em 0.4em;white-space:nowrap;">PENDING APPROVAL</span></div>' : ''}
  <div style="display:none;overflow:hidden;line-height:1px;opacity:0;max-height:0;max-width:0;">
    Invoice ${safeInvoiceNumber} from ${storeLabel}. ${outstanding > 0 ? `Balance due ${formatNaira(outstanding)}.` : `Paid in full — ${formatNaira(computedBalance)} received, thank you.`}
  </div>

  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#e8e8e8;padding:28px 12px;">
    <tr>
      <td align="center">
        <table role="presentation" width="760" cellspacing="0" cellpadding="0" style="width:760px;max-width:100%;background:#ffffff;border-collapse:collapse;">
          <tr>
            <td style="padding:36px 42px 28px;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
                <tr>
                  <td style="vertical-align:top;">
                    <table role="presentation" cellspacing="0" cellpadding="0">
                      <tr>
                        <td style="width:88px;height:88px;background:#171717;border-radius:6px;text-align:center;color:#ffffff;font-size:28px;font-weight:800;letter-spacing:-1px;">twif</td>
                        <td style="padding-left:18px;vertical-align:top;">
                          <h1 style="margin:4px 0 8px;color:#202020;font-size:28px;line-height:1.1;">The Way It Fits</h1>
                          <p style="margin:0;color:#888;font-size:13px;line-height:1.55;">
                            ${storeDetails.addressLines.map(escapeHtml).join('<br>')}<br>
                            ${escapeHtml(storeDetails.phone)} · ${escapeHtml(storeDetails.email)}
                          </p>
                          <span style="display:inline-block;margin-top:12px;border:1px solid #d9b45a;border-radius:999px;background:#fff9e8;color:#8a6419;padding:5px 13px;font-size:11px;font-weight:800;text-transform:uppercase;letter-spacing:.08em;">${storeLabel}</span>
                        </td>
                      </tr>
                    </table>
                  </td>
                  <td style="width:210px;text-align:right;vertical-align:top;">
                    <p style="margin:0 0 6px;color:#888;font-size:12px;font-weight:800;letter-spacing:.18em;text-transform:uppercase;">Invoice</p>
                    <h2 style="margin:0 0 20px;color:#202020;font-size:28px;line-height:1;">${safeInvoiceNumber}</h2>
                    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin-bottom:16px;">
                      <tr>
                        <td style="color:#999;font-size:11px;font-weight:800;letter-spacing:.12em;text-transform:uppercase;text-align:left;">Date</td>
                        <td style="color:#999;font-size:11px;font-weight:800;letter-spacing:.12em;text-transform:uppercase;text-align:right;">Delivery Date</td>
                      </tr>
                      <tr>
                        <td style="padding-top:6px;font-size:14px;font-weight:800;text-align:left;">${escapeHtml(formatDate(invoiceDate))}</td>
                        <td style="padding-top:6px;font-size:14px;font-weight:800;text-align:right;">${escapeHtml(deliveryDate ? formatDate(deliveryDate) : 'To be confirmed')}</td>
                      </tr>
                    </table>
                    <div style="display:inline-block;background:#171717;border-radius:6px;padding:14px 20px;text-align:center;">
                      <p style="margin:0 0 7px;color:#a7a7a7;font-size:11px;font-weight:800;letter-spacing:.14em;text-transform:uppercase;">${outstanding > 0 ? 'Balance Due' : 'Paid In Full'}</p>
                      <strong style="color:#d3ab4f;font-size:26px;line-height:1;">${formatNaira(outstanding > 0 ? outstanding : computedBalance)}</strong>
                    </div>
                    <div style="margin-top:10px;text-align:right;">
                      <span style="display:inline-block;border:1px solid #d9b45a;border-radius:999px;background:#fff9e8;color:#8a6419;padding:6px 12px;font-size:11px;font-weight:800;text-transform:uppercase;letter-spacing:.08em;">${safePaymentStatus}</span>
                    </div>
                    <div style="margin-top:8px;color:#777;font-size:12px;font-weight:800;text-align:right;">Payment method: ${safePaymentMethod || 'None needed'}</div>
                  </td>
                </tr>
              </table>

              <div style="height:2px;background:#202020;margin:34px 0 38px;"></div>

              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin-bottom:34px;">
                <tr>
                  <td style="width:48%;background:#f8f8f8;border:1px solid #dddddd;border-radius:6px;padding:20px;vertical-align:top;">
                    <p style="margin:0 0 12px;color:#999;font-size:12px;font-weight:800;letter-spacing:.18em;text-transform:uppercase;">Bill To</p>
                    <strong style="display:block;margin-bottom:6px;font-size:20px;color:#2a2a2a;">${escapeHtml(customer.name || customer.fullName || 'Customer')}</strong>
                    <span style="color:#888;font-size:14px;">${escapeHtml(customer.phone || '')}</span>
                  </td>
                  <td style="width:4%;"></td>
                  <td style="width:48%;background:#f8f8f8;border:1px solid #dddddd;border-radius:6px;padding:20px;vertical-align:top;">
                    <p style="margin:0 0 12px;color:#999;font-size:12px;font-weight:800;letter-spacing:.18em;text-transform:uppercase;">Payment Instructions</p>
                    <strong style="display:block;font-size:22px;color:#2a2a2a;letter-spacing:.08em;">${escapeHtml(BANK_DETAILS.accountNumber)}</strong>
                    <strong style="display:block;margin-top:8px;color:#2a2a2a;font-size:13px;">${escapeHtml(BANK_DETAILS.accountName)}</strong>
                    <span style="display:block;margin-top:5px;color:#777;font-size:13px;">${escapeHtml(BANK_DETAILS.bankName)}</span>
                    <span style="display:block;margin-top:9px;color:#888;font-size:12px;line-height:1.55;">80% upfront or full payment is required to start an order.<br>Non-refundable.</span>
                  </td>
                </tr>
              </table>

              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;margin-bottom:26px;">
                <thead>
                  <tr style="background:#171717;">
                    <th align="left" style="padding:13px 14px;color:#ffffff;font-size:12px;letter-spacing:.12em;text-transform:uppercase;">Description</th>
                    <th align="right" style="padding:13px 14px;color:#ffffff;font-size:12px;letter-spacing:.12em;text-transform:uppercase;">Rate</th>
                    <th align="center" style="padding:13px 14px;color:#ffffff;font-size:12px;letter-spacing:.12em;text-transform:uppercase;">Qty</th>
                    ${showDiscountColumn ? '<th align="center" style="padding:13px 14px;color:#ffffff;font-size:12px;letter-spacing:.12em;text-transform:uppercase;">Discount</th>' : ''}
                    <th align="right" style="padding:13px 14px;color:#ffffff;font-size:12px;letter-spacing:.12em;text-transform:uppercase;">Amount</th>
                  </tr>
                </thead>
                <tbody>
                  ${buildRows(items, showDiscountColumn)}
                </tbody>
              </table>

              <div style="height:2px;background:#202020;margin:8px 0 24px;"></div>

              <!-- The notes and the totals, with the Balance Due box, stay on one page: the
                   PDF is cut into pages and a cut through this block sliced the Balance
                   Due box in two. -->
              <table data-keep-together="true" role="presentation" width="100%" cellspacing="0" cellpadding="0" style="page-break-inside:avoid;break-inside:avoid;">
                <tr>
                  <td style="width:48%;vertical-align:top;">
                    <h3 style="margin:0 0 16px;color:#2a2a2a;font-size:16px;letter-spacing:.08em;text-transform:uppercase;">Other Notes</h3>
                    ${displayNotes.map((note) => `
                      <p style="margin:0 0 12px;color:#888;font-size:13px;line-height:1.55;">
                        <span style="color:#c9a24b;font-weight:800;">•</span>
                        ${escapeHtml(note)}
                      </p>
                    `).join('')}
                  </td>
                  <td style="width:8%;"></td>
                  <td style="width:44%;vertical-align:top;">
                    <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
                      <tr>
                        <td style="padding:8px 0;color:#555;">Subtotal</td>
                        <td style="padding:8px 0;text-align:right;font-weight:800;">${formatNaira(computedSubtotal)}</td>
                      </tr>
                      ${itemDiscountTotal > 0 ? `
                        <tr>
                          <td style="padding:8px 0;color:#555;">Item discounts</td>
                          <td style="padding:8px 0;text-align:right;color:#c2453a;font-weight:800;">-${formatNaira(itemDiscountTotal)}</td>
                        </tr>
                      ` : ''}
                      ${invoiceDiscount > 0 ? `
                        <tr>
                          <td style="padding:8px 0;color:#555;">Invoice discount${invoiceDiscountMode === 'percent' && Number(invoiceDiscountPercent) > 0 ? ` (${Number(Number(invoiceDiscountPercent).toFixed(2))}%)` : ''}</td>
                          <td style="padding:8px 0;text-align:right;color:#c2453a;font-weight:800;">-${formatNaira(invoiceDiscount)}</td>
                        </tr>
                      ` : ''}
                      ${Number(eliteDiscountAmount) > 0 ? `
                        <tr>
                          <td style="padding:8px 0;color:#9a7830;font-weight:800;">★ Elite Member Discount</td>
                          <td style="padding:8px 0;text-align:right;color:#c2453a;font-weight:800;">-${formatNaira(eliteDiscountAmount)}</td>
                        </tr>
                      ` : ''}
                      ${Number(storeCreditApplied) > 0 ? `
                        <tr>
                          <td style="padding:8px 0;color:#9a7830;font-weight:800;">Store credit applied</td>
                          <td style="padding:8px 0;text-align:right;color:#c2453a;font-weight:800;">-${formatNaira(storeCreditApplied)}</td>
                        </tr>
                      ` : ''}
                      ${amountPaid > 0 ? `
                        <tr>
                          <td style="padding:8px 0;color:#555;">Invoice total</td>
                          <td style="padding:8px 0;text-align:right;font-weight:800;">${formatNaira(computedBalance)}</td>
                        </tr>
                        <tr>
                          <td style="padding:8px 0;color:#2a7d4f;font-weight:800;">Amount paid</td>
                          <td style="padding:8px 0;text-align:right;color:#2a7d4f;font-weight:800;">-${formatNaira(amountPaid)}</td>
                        </tr>
                      ` : ''}
                    </table>
                    <div style="height:2px;background:#202020;margin:8px 0 14px;"></div>
                    <div style="background:#171717;border-radius:6px;padding:16px;text-align:right;">
                      <span style="display:inline-block;margin-right:12px;color:#a7a7a7;font-size:12px;font-weight:800;letter-spacing:.14em;text-transform:uppercase;">${outstanding > 0 ? 'Balance Due · NGN' : 'Paid In Full · NGN'}</span>
                      <strong style="color:#d3ab4f;font-size:28px;">${formatNaira(outstanding > 0 ? outstanding : computedBalance)}</strong>
                    </div>
                  </td>
                </tr>
              </table>

              ${paymentRows.length ? `
              <div data-keep-together="true" style="page-break-inside:avoid;break-inside:avoid;">
              <h3 style="margin:34px 0 12px;color:#2a2a2a;font-size:16px;letter-spacing:.08em;text-transform:uppercase;">Payment Breakdown</h3>
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;">
                <thead>
                  <tr style="background:#171717;">
                    <th align="left" style="padding:11px 14px;color:#ffffff;font-size:12px;letter-spacing:.12em;text-transform:uppercase;">Description</th>
                    <th align="left" style="padding:11px 14px;color:#ffffff;font-size:12px;letter-spacing:.12em;text-transform:uppercase;">Date</th>
                    <th align="right" style="padding:11px 14px;color:#ffffff;font-size:12px;letter-spacing:.12em;text-transform:uppercase;">Amount</th>
                  </tr>
                </thead>
                <tbody>
                  ${paymentRows.map((row, index) => `
                  <tr>
                    <td style="padding:12px 14px;border-bottom:1px solid #e5e5e5;color:#2a2a2a;font-size:14px;${index % 2 === 1 ? 'background:#f4f4f4;' : ''}">${escapeHtml(row.label)}</td>
                    <td style="padding:12px 14px;border-bottom:1px solid #e5e5e5;color:#4a4a4a;font-size:14px;${index % 2 === 1 ? 'background:#f4f4f4;' : ''}">${row.date ? escapeHtml(formatDate(row.date)) : '—'}</td>
                    <td style="padding:12px 14px;border-bottom:1px solid #e5e5e5;text-align:right;color:#2a2a2a;font-weight:800;font-size:14px;${index % 2 === 1 ? 'background:#f4f4f4;' : ''}">${formatNaira(row.amount)}</td>
                  </tr>`).join('')}
                  <tr>
                    <td colspan="2" style="padding:12px 14px;color:#2a7d4f;font-weight:800;font-size:14px;">Total Paid</td>
                    <td style="padding:12px 14px;text-align:right;color:#2a7d4f;font-weight:800;font-size:14px;">${formatNaira(amountPaid)}</td>
                  </tr>
                  <tr>
                    <td colspan="2" style="padding:12px 14px;color:#2a2a2a;font-weight:800;font-size:14px;">Balance Due</td>
                    <td style="padding:12px 14px;text-align:right;color:#2a2a2a;font-weight:800;font-size:14px;">${formatNaira(outstanding)}</td>
                  </tr>
                </tbody>
              </table>
              <p style="margin:12px 0 0;text-align:right;color:#555;font-size:13px;">Total Invoice Amount <strong style="margin-left:10px;color:#2a2a2a;font-size:16px;">${formatNaira(computedBalance)}</strong></p>
              </div>
              ` : ''}

              <table data-keep-together="true" role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin-top:34px;background:#171717;border-radius:7px;">
                <tr>
                  <td style="padding:22px 24px;color:#d8d8d8;">
                    <h3 style="margin:0 0 10px;color:#d3ab4f;font-size:14px;letter-spacing:.16em;text-transform:uppercase;">Track Your Order Online</h3>
                    <p style="margin:0 0 18px;color:#cccccc;font-size:13px;line-height:1.55;">Tap the link below to view your order status, delivery date, and membership progress — no login required.</p>
                    <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
                      <tr>
                        <td style="vertical-align:middle;">
                          <a href="${safeTrackingUrl}" style="display:block;background:#2b2b2b;border:1px solid #444;border-radius:5px;color:#ffffff;font-family:Monaco,Consolas,monospace;font-size:13px;font-weight:800;line-height:1.45;padding:10px 14px;text-decoration:none;word-break:break-all;">${safeTrackingUrl}</a>
                        </td>
                        <td style="width:12px;"></td>
                        <td style="width:112px;vertical-align:middle;">
                          <a href="${safeTrackingUrl}" style="display:block;background:#d3ab4f;border-radius:5px;color:#171717;font-size:12px;font-weight:900;letter-spacing:.08em;line-height:1.45;padding:11px 12px;text-align:center;text-decoration:none;text-transform:uppercase;">Open Link</a>
                        </td>
                      </tr>
                    </table>
                    <p style="margin:12px 0 0;color:#777;font-size:12px;text-align:center;">Unique to your account · Works on any device</p>
                  </td>
                </tr>
              </table>

              <div style="height:1px;background:#e5e5e5;margin:34px 0 18px;"></div>

              <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
                <tr>
                  <td style="width:50%;vertical-align:top;padding-right:18px;">
                    <p style="margin:0 0 10px;color:#888;font-size:12px;line-height:1.55;"><span style="color:#c9a24b;font-weight:800;">•</span> Only payment made to THE WAY IT FITS CLOTHING account will be acknowledged.</p>
                    <p style="margin:0;color:#888;font-size:12px;line-height:1.55;"><span style="color:#c9a24b;font-weight:800;">•</span> Delivery and shipping are not included in the cost.</p>
                  </td>
                  <td style="width:50%;vertical-align:top;padding-left:18px;">
                    <p style="margin:0 0 10px;color:#888;font-size:12px;line-height:1.55;"><span style="color:#c9a24b;font-weight:800;">•</span> Alteration is free but we do not cover delivery or logistics cost for alterations.</p>
                    <p style="margin:0;color:#888;font-size:12px;line-height:1.55;"><span style="color:#c9a24b;font-weight:800;">•</span> Clothes not picked up after three (3) months will be forfeited.</p>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
};

module.exports = {
  BANK_DETAILS,
  createTwifInvoiceHtml,
  getTwifStoreDetails,
};
