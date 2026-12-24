const express = require('express');
const crypto = require('crypto');
const { Op } = require('sequelize');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const otp = require('otplib');
const QRCode = require('qrcode');
const multer = require('multer');
const db = require('../models');
const { createTwifInvoiceHtml, getTwifStoreDetails } = require('../utils/twifInvoiceTemplate');
const tailorTargets = require('../utils/tailorTargets');
const { refreshStoreCache, listStores, storeKeys, normalizeStoreKey } = require('../utils/storeDirectory');
const { refreshDepartmentCache, listDepartments, withAdditionalInformation } = require('../utils/departmentDirectory');
const { sendEmail } = require('../services/email.service');
const cloudinaryService = require('../services/cloudinary.service');
const { offloadStyleImages } = require('../utils/styleImageOffload');
const pushService = require('../services/push.service');
const { phoneKey, samePhone } = require('../utils/phone');

const { signStaffToken, requireStaff, requireRole } = require('../middleware/staffAuth');

const router = express.Router();
const { StaffUser, Customer, Invoice, OrderSheet, Fabric, SentInvoice, OmsNotification, InventoryAllocation, InventoryEditRequest, JobComment, TailorWeeklyRecord, StaffLoginEvent, Store, Department, ShopifyOrder } = db;

// The channel drives the category filter in the notification inbox, so it is
// derived from the event rather than hardcoded.
const CHANNEL_BY_EVENT = {
  invoice_created: 'Invoices',
  account_approval: 'Invoices',
  order_sheet_created: 'Orders',
  order_sheet_released: 'Orders',
  tailor_assigned: 'Production',
  order_ready: 'Production',
  discount_approval_required: 'Invoices',
  discount_decision: 'Invoices',
  production_stopped: 'Production',
  ready_for_collection: 'Orders',
  order_collected: 'Orders',
  production_ready: 'Production',
  inventory_created: 'Inventory',
  inventory_edit_requested: 'Inventory',
  inventory_edit_approved: 'Inventory',
  inventory_edit_rejected: 'Inventory',
  inventory_edit_recalled: 'Inventory',
  fabric_allocated: 'Inventory',
  fabric_released: 'Inventory',
  fabric_requested: 'Inventory',
  fabric_declined: 'Production',
  job_comment: 'Production',
  payment_recorded: 'Payments',
  payment_review: 'Payments',
  payment_clarified: 'Payments',
  low_stock: 'Inventory',
  stock_out: 'Inventory',
  fabric_confirmed: 'Inventory',
  due_date_changed: 'Orders',
  staff_account_created: 'System',
  staff_account_status: 'System',
  staff_account_changed: 'System',
  customer_updated: 'System',
  customer_archived: 'System',
};

// A short headline per event. Without one the inbox fell back to slicing the
// message at its first full stop, which produced a title identical to the
// message on every row.
const TITLE_BY_EVENT = {
  invoice_created: 'Invoice awaiting Accounts review',
  account_approval: 'Accounts reviewed an invoice',
  order_sheet_created: 'Order sheet submitted',
  order_sheet_released: 'Order sheet released to Production',
  tailor_assigned: 'Job assigned to a tailor',
  order_ready: 'Order marked ready',
  production_ready: 'Approved and ready for Production',
  inventory_created: 'New stock received',
  inventory_edit_requested: 'Inventory edit needs approval',
  inventory_edit_approved: 'Inventory edit approved',
  inventory_edit_rejected: 'Inventory edit rejected',
  inventory_edit_recalled: 'Inventory edit recalled',
  fabric_allocated: 'Fabric allocated to a job',
  fabric_released: 'Fabric removed from a job',
  fabric_requested: 'Fabric awaiting Inventory approval',
  fabric_declined: 'Fabric declined by Inventory',
  job_comment: 'New comment on a job',
  discount_approval_required: 'Discount approval required',
  discount_decision: 'Discount decision',
  production_stopped: 'Production stopped',
  ready_for_collection: 'Customer told their order is ready',
  order_collected: 'Order collected',
  payment_recorded: 'Payment recorded',
  payment_review: 'Accounts reviewed a payment',
  payment_clarified: 'Payment clarification sent',
  low_stock: 'Low stock threshold reached',
  stock_out: 'Out of stock',
  fabric_confirmed: 'Fabric confirmed',
  due_date_changed: 'Due date changed',
  staff_account_created: 'Staff account created',
  staff_account_status: 'Staff account status changed',
  staff_account_changed: 'Staff account changed',
  customer_updated: 'Customer profile updated',
  customer_archived: 'Customer profile archived',
};

const escapeHtmlText = (value) => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const notifyRoles = async (roles, message, metadata = {}) => {
  const created = await Promise.all(
    roles.map((recipientRole) => OmsNotification.create({
      recipientRole,
      channel: CHANNEL_BY_EVENT[metadata.event] || 'System',
      message,
      metadata: { title: TITLE_BY_EVENT[metadata.event] || 'Notification', priority: pushService.priorityOf(recipientRole), ...metadata },
    }))
  );
  // Also sent to phones and browsers, after the request's own work is done.
  pushService.pushNotifications(db, created, notificationVisibleTo).catch((error) => console.error('Push notifications failed:', error?.message));
  return created;
};

const asyncHandler = (handler) => async (req, res, next) => {
  try {
    await handler(req, res, next);
  } catch (error) {
    next(error);
  }
};

const profileImageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, callback) => {
    callback(file.mimetype.startsWith('image/') ? null : new Error('Only image files are allowed'), file.mimetype.startsWith('image/'));
  },
});

// A style reference clip, not a feature film — kept well under Cloudinary's
// video limits and Railway's request memory, since the whole file is held
// in memory as multipart form data before it goes to Cloudinary.
const styleVideoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 },
  fileFilter: (req, file, callback) => {
    callback(file.mimetype.startsWith('video/') ? null : new Error('Only video files are allowed'), file.mimetype.startsWith('video/'));
  },
});

// Everything in the OMS is staff-only, with three deliberate exceptions:
// signing in, the customer's own tracking link and profile, and the inventory
// item photographs, which are loaded straight into an <img> and so cannot carry
// an Authorization header. The photographs are pictures of cloth and boxes —
// the least sensitive thing here — but the exception is written down rather
// than left to be discovered.
const PUBLIC_PATHS = [
  /^\/auth\/login$/,
  // The second step of signing in carries a ticket of its own rather than a
  // session, so it cannot require one. Enrolment is the same: an Admin who has
  // not set up their authenticator yet has no session to set it up with.
  /^\/auth\/2fa\/(verify|setup|confirm)$/,
  /^\/track\//,
  /^\/fabrics\/[^/]+\/image$/,
];

router.use((req, res, next) => {
  if (PUBLIC_PATHS.some((pattern) => pattern.test(req.path))) return next();
  return requireStaff(req, res, next);
});

// The values these columns actually accept. Sending anything else reached
// Postgres and came back as "invalid input value for enum
// enum_StaffUsers_store", which is not a sentence anybody should be shown.
const STAFF_ROLES = ['owner', 'admin', 'store_manager', 'accounts', 'production_manager', 'inventory_manager', 'tailor'];
// 'all' (every store) and 'production' (not attached to one) are not real
// stores, so they sit alongside whatever the Stores table currently holds
// rather than living inside it.
const staffStores = () => [...storeKeys(), 'all', 'production'];
const STAFF_STATUSES = ['active', 'inactive', 'deactivated'];
// Existing Nigerian accounts use the familiar 11-digit local form. Customers
// and staff abroad use E.164: a leading `+`, country code and up to 15 digits.
const PHONE_PATTERN = /^(?:0\d{10}|\+[1-9]\d{6,14})$/;
const phoneProblem = (value) => PHONE_PATTERN.test(String(value || '').trim())
  ? null
  : 'Enter an 11-digit Nigerian number or an international number beginning with + and its country code.';
const tailorDepartmentsOf = (staff = {}) => [...new Set([
  ...(Array.isArray(staff.tailorDepartments) ? staff.tailorDepartments : []),
  staff.tailorDepartment,
].map((value) => String(value || '').trim()).filter(Boolean))];

// A date field left blank arrives as an empty string, which Sequelize turns
// into the literal "Invalid date" and Postgres rejects — a 500 with a database
// message, which is what met anyone trying to add a member of staff without a
// date of birth.
const dateOrNull = (value) => {
  const text = String(value ?? '').trim();
  if (!text) return null;
  const at = new Date(text);
  return Number.isNaN(at.valueOf()) ? null : text;
};

const readableList = (values) => values.map((value) => `"${value}"`).join(', ');

// Returns a complaint, or nothing when the fields are ones the shop uses.
const staffFieldProblem = ({ role, store, status }) => {
  if (role !== undefined && !STAFF_ROLES.includes(role)) {
    return `"${role}" is not a role. Choose one of ${readableList(STAFF_ROLES)}.`;
  }
  if (store !== undefined && store !== null && !staffStores().includes(store)) {
    return `"${store}" is not somewhere staff can be assigned. Choose one of ${readableList(staffStores())}.`;
  }
  if (status !== undefined && status !== null && !STAFF_STATUSES.includes(status)) {
    return `"${status}" is not a staff status. Choose one of ${readableList(STAFF_STATUSES)}.`;
  }
  return null;
};

const naira = (amount) => Number(amount || 0).toLocaleString('en-NG', { style: 'currency', currency: 'NGN', maximumFractionDigits: 0 });

const verifiedStaffForProfile = async (phone, pin) => {
  const staffUser = await StaffUser.findOne({ where: { phone } });
  if (!staffUser) return null;
  return pin && await bcrypt.compare(pin, staffUser.pinHash) ? staffUser : null;
};

// Signing in. The PIN was checked in the browser against a list compiled into
// the JavaScript, so all seven were readable by anyone who opened the bundle.
// It is checked here now, against a bcrypt hash, and the caller gets a token
// the rest of the API requires.
router.post('/auth/login', asyncHandler(async (req, res) => {
  const phone = String(req.body?.phone || '').trim();
  const pin = String(req.body?.pin || '').trim();

  if (!phone || !pin) {
    return res.status(400).json({ success: false, message: 'Enter your phone number and PIN' });
  }

  const staff = await verifiedStaffForProfile(phone, pin);

  // Every attempt is recorded, so an owner can see who signed in and when a
  // number was being guessed at. A failure to write the record must not stop
  // someone signing in.
  const recordAttempt = (outcome, staffUser) => StaffLoginEvent.create({
    staffUserId: staffUser?.id || null,
    phone,
    outcome,
    ipAddress: req.ip || null,
    userAgent: String(req.get('user-agent') || '').slice(0, 400) || null,
  }).catch((error) => console.error('Login event not recorded:', error.message));

  // One message for a wrong number and a wrong PIN, so it cannot be used to
  // find out which numbers are real.
  if (!staff) {
    await recordAttempt('wrong_credentials', null);
    return res.status(401).json({ success: false, message: 'That phone number and PIN do not match' });
  }
  if (staff.status !== 'active') {
    await recordAttempt('inactive_account', staff);
    return res.status(403).json({ success: false, message: 'This account is no longer active' });
  }

  // An Admin's PIN gets them as far as the second step and no further. A ticket
  // is not a session: it cannot be used against the API.
  if (requiresTwoFactor(staff)) {
    return res.json({
      success: true,
      data: {
        twoFactorRequired: true,
        enrolled: Boolean(staff.twoFactorEnabledAt),
        ticket: signTwoFactorTicket(staff),
        displayName: staff.displayName,
      },
    });
  }

  await recordAttempt('success', staff);
  await staff.update({ lastLoginAt: new Date() });

  res.json({
    success: true,
    data: {
      token: signStaffToken(staff),
      staff: {
        id: staff.id,
        phone: staff.phone,
        displayName: staff.displayName,
        role: staff.role,
        store: staff.store,
        profileImageUrl: staff.profileImageUrl,
        tailorDepartment: staff.tailorDepartment,
        tailorDepartments: tailorDepartmentsOf(staff),
        tailorGrade: staff.tailorGrade,
        // So the account screen can say whether two-factor is on and how many
        // recovery codes are left, without ever handing back the secret.
        twoFactorRequired: requiresTwoFactor(staff),
        twoFactorPolicyRequired: Boolean(staff.twoFactorRequired),
        twoFactorEnabled: Boolean(staff.twoFactorEnabledAt),
        recoveryCodesLeft: (staff.twoFactorRecoveryCodes || []).length,
      },
    },
  });
}));

// Two-factor is optional for both privileged accounts. Owners control whether
// an Admin must use it; an Owner enables their own from Settings.
const requiresTwoFactor = (staff) => Boolean(staff?.twoFactorEnabledAt)
  || (staff?.role === 'admin' && Boolean(staff.twoFactorRequired));

// A short-lived ticket that says "this person's PIN was right, now prove the
// second factor". It is not a session: it cannot be used against the API.
// Signed with the same secret as a session and with no fallback, exactly as
// staffAuth does. A fallback would mean that if JWT_SECRET ever went missing
// the ticket would be signed with a string sitting in this repository — and a
// ticket is enough to enrol an authenticator on an Admin who has not set one
// up yet, which is the whole account.
const signTwoFactorTicket = (staff) => jwt.sign(
  { sub: staff.id, stage: 'awaiting_2fa' },
  process.env.JWT_SECRET,
  { expiresIn: '5m' }
);

const readTwoFactorTicket = (ticket) => {
  try {
    const claims = jwt.verify(ticket, process.env.JWT_SECRET);
    return claims.stage === 'awaiting_2fa' ? claims.sub : null;
  } catch {
    return null;
  }
};

// Recovery codes are the way back in from a lost phone. They are shown once, at
// enrolment, and stored hashed — a stolen database gives up no working code.
// A recovery code is not six digits, and the verifier throws on a token that
// is not the shape it expects — which would turn "wrong code" into a 500.
const isAppCode = (secret, token) => {
  if (!secret || !/^\d{6}$/.test(String(token || '').trim())) return false;
  try {
    return otp.verifySync({ token: String(token).trim(), secret }).valid;
  } catch {
    return false;
  }
};

const makeRecoveryCodes = async () => {
  const plain = Array.from({ length: 8 }, () => crypto.randomBytes(5).toString('hex').toUpperCase().match(/.{1,5}/g).join('-'));
  const hashed = await Promise.all(plain.map((code) => bcrypt.hash(code, 10)));
  return { plain, hashed };
};

const spendRecoveryCode = async (staff, candidate) => {
  const codes = Array.isArray(staff.twoFactorRecoveryCodes) ? staff.twoFactorRecoveryCodes : [];
  const cleaned = String(candidate || '').trim().toUpperCase();
  if (!cleaned) return false;
  for (const [index, hash] of codes.entries()) {
    if (await bcrypt.compare(cleaned, hash)) {
      // A recovery code works once.
      await staff.update({ twoFactorRecoveryCodes: codes.filter((_, position) => position !== index) });
      return true;
    }
  }
  return false;
};

// Starting enrolment: a secret and the barcode to scan. Nothing is switched on
// until a code from the app confirms the phone and the server agree.
// Either an already signed-in member of staff, or somebody part-way through
// signing in who has passed their PIN and is now enrolling.
const staffForEnrolment = async (req) => {
  if (req.staff) return req.staff;
  const staffId = readTwoFactorTicket(req.body?.ticket);
  if (!staffId) return null;
  const staff = await StaffUser.findByPk(staffId);
  return staff && staff.status === 'active' ? staff : null;
};

router.post('/auth/2fa/setup', asyncHandler(async (req, res) => {
  const staff = await staffForEnrolment(req);
  if (!staff) return res.status(401).json({ success: false, message: 'Sign in first' });
  if (staff.role === 'admin' && !staff.twoFactorRequired) {
    return res.status(403).json({ success: false, message: 'Only the Owner can turn on two-factor sign-in for an Admin account' });
  }
  if (staff.twoFactorEnabledAt) {
    return res.status(409).json({ success: false, message: 'Two-factor sign-in is already on for this account' });
  }

  const secret = otp.generateSecret();
  const uri = otp.generateURI({ secret, label: staff.displayName, issuer: 'twif OMS' });
  const qr = await QRCode.toDataURL(uri, { margin: 1, width: 240 });

  // Held against the account unconfirmed: enabledAt is what makes it live.
  await staff.update({ twoFactorSecret: secret });
  res.json({ success: true, data: { qr, secret, uri } });
}));

// Owner 2FA is optional and is enrolled deliberately from Settings while the
// Owner is already signed in. These routes are not public like the login-time
// Admin setup routes above, so a ticket or guessed staff id cannot enable it.
router.post('/auth/2fa/settings/setup', requireRole('owner'), asyncHandler(async (req, res) => {
  const staff = req.staff;
  if (staff.twoFactorEnabledAt) {
    return res.status(409).json({ success: false, message: 'Two-factor sign-in is already on for this account' });
  }
  const secret = otp.generateSecret();
  const uri = otp.generateURI({ secret, label: staff.displayName, issuer: 'twif OMS' });
  const qr = await QRCode.toDataURL(uri, { margin: 1, width: 240 });
  await staff.update({ twoFactorSecret: secret });
  res.json({ success: true, data: { qr, secret, uri } });
}));

router.post('/auth/2fa/settings/confirm', requireRole('owner'), asyncHandler(async (req, res) => {
  const staff = req.staff;
  if (!staff.twoFactorSecret) {
    return res.status(409).json({ success: false, message: 'Start setting up two-factor sign-in first' });
  }
  if (!isAppCode(staff.twoFactorSecret, req.body?.code)) {
    return res.status(400).json({ success: false, message: 'That code does not match. Check Google Authenticator and try again.' });
  }
  const { plain, hashed } = await makeRecoveryCodes();
  await staff.update({ twoFactorEnabledAt: new Date(), twoFactorRecoveryCodes: hashed });
  await notifyRoles(['owner'], `${staff.displayName} turned on two-factor sign-in.`, { event: 'two_factor_enabled' });
  res.json({ success: true, data: { recoveryCodes: plain } });
}));

router.post('/auth/2fa/confirm', asyncHandler(async (req, res) => {
  const staff = await staffForEnrolment(req);
  if (!staff) return res.status(401).json({ success: false, message: 'Sign in first' });
  if (!staff.twoFactorSecret) {
    return res.status(409).json({ success: false, message: 'Start setting up two-factor sign-in first' });
  }
  if (!isAppCode(staff.twoFactorSecret, req.body?.code)) {
    return res.status(400).json({ success: false, message: 'That code does not match. Check the app and try again.' });
  }

  const { plain, hashed } = await makeRecoveryCodes();
  await staff.update({ twoFactorEnabledAt: new Date(), twoFactorRecoveryCodes: hashed });
  await notifyRoles(['owner'], `${staff.displayName} turned on two-factor sign-in.`, { event: 'two_factor_enabled' });

  // The only time the codes are readable. They are hashed on the way in.
  res.json({
    success: true,
    data: {
      recoveryCodes: plain,
      // Enrolling as part of signing in finishes the sign-in.
      ...(req.staff ? {} : {
        token: signStaffToken(staff),
        staff: {
          id: staff.id, phone: staff.phone, displayName: staff.displayName, role: staff.role,
          store: staff.store, profileImageUrl: staff.profileImageUrl,
          tailorDepartment: staff.tailorDepartment, tailorDepartments: tailorDepartmentsOf(staff), tailorGrade: staff.tailorGrade,
        },
      }),
    },
  });
}));

// Turning it off is the Owner's to do, or your own with a current code — so a
// lost phone cannot be used to lock somebody out of their own account.
router.post('/auth/2fa/disable', asyncHandler(async (req, res) => {
  const targetId = req.body?.staffId || req.staff.id;
  const isSelf = targetId === req.staff.id;
  if (!isSelf && req.staff.role !== 'owner') {
    return res.status(403).json({ success: false, message: 'Only the Owner can turn off two-factor sign-in for someone else' });
  }

  const staff = isSelf ? req.staff : await StaffUser.findByPk(targetId);
  if (!staff) return res.status(404).json({ success: false, message: 'Staff account not found' });
  if (isSelf && staff.role === 'admin') {
    return res.status(403).json({ success: false, message: 'Only the Owner can turn off two-factor sign-in for an Admin account' });
  }

  if (isSelf) {
    const code = String(req.body?.code || '').trim();
    if (!isAppCode(staff.twoFactorSecret, code) && !(await spendRecoveryCode(staff, code))) {
      return res.status(400).json({ success: false, message: 'Enter a current code from your authenticator app, or a recovery code' });
    }
  }

  await staff.update({
    twoFactorSecret: null,
    twoFactorEnabledAt: null,
    twoFactorRecoveryCodes: [],
    ...(staff.role === 'admin' ? { twoFactorRequired: false } : {}),
  });
  res.json({ success: true, message: 'Two-factor sign-in is off' });
}));

// The second step of signing in: the ticket from the PIN, plus the code.
router.post('/auth/2fa/verify', asyncHandler(async (req, res) => {
  const staffId = readTwoFactorTicket(req.body?.ticket);
  if (!staffId) {
    return res.status(401).json({ success: false, message: 'That sign-in has expired. Start again.' });
  }
  const staff = await StaffUser.findByPk(staffId);
  if (!staff || staff.status !== 'active') {
    return res.status(401).json({ success: false, message: 'That sign-in has expired. Start again.' });
  }

  const code = String(req.body?.code || '').trim();
  const fromApp = isAppCode(staff.twoFactorSecret, code);
  const fromRecovery = fromApp ? false : await spendRecoveryCode(staff, code);
  if (!fromApp && !fromRecovery) {
    await StaffLoginEvent.create({
      staffUserId: staff.id, phone: staff.phone, outcome: 'wrong_credentials',
      ipAddress: req.ip || null, userAgent: String(req.get('user-agent') || '').slice(0, 400) || null,
    }).catch(() => {});
    return res.status(401).json({ success: false, message: 'That code is not right' });
  }

  if (fromRecovery) {
    await notifyRoles(['owner'], `${staff.displayName} signed in with a recovery code.`, { event: 'recovery_code_used' });
  }

  await StaffLoginEvent.create({
    staffUserId: staff.id, phone: staff.phone, outcome: 'success',
    ipAddress: req.ip || null, userAgent: String(req.get('user-agent') || '').slice(0, 400) || null,
  }).catch(() => {});
  await staff.update({ lastLoginAt: new Date() });

  res.json({
    success: true,
    data: {
      token: signStaffToken(staff),
      usedRecoveryCode: fromRecovery,
      recoveryCodesLeft: (staff.twoFactorRecoveryCodes || []).length,
      staff: {
        id: staff.id, phone: staff.phone, displayName: staff.displayName, role: staff.role,
        store: staff.store, profileImageUrl: staff.profileImageUrl,
        tailorDepartment: staff.tailorDepartment, tailorDepartments: tailorDepartmentsOf(staff), tailorGrade: staff.tailorGrade,
      },
    },
  });
}));

// Who the caller is, used to restore a session on reload rather than trusting
// whatever the browser has in local storage.
router.get('/auth/me', asyncHandler(async (req, res) => {
  const staff = req.staff;
  res.json({
    success: true,
    data: {
      staff: {
        id: staff.id,
        phone: staff.phone,
        email: staff.email,
        fullName: staff.fullName,
        displayName: staff.displayName,
        role: staff.role,
        store: staff.store,
        profileImageUrl: staff.profileImageUrl,
        tailorDepartment: staff.tailorDepartment,
        tailorDepartments: tailorDepartmentsOf(staff),
        tailorGrade: staff.tailorGrade,
        // So the account screen can say whether two-factor is on and how many
        // recovery codes are left, without ever handing back the secret.
        twoFactorRequired: requiresTwoFactor(staff),
        twoFactorPolicyRequired: Boolean(staff.twoFactorRequired),
        twoFactorEnabled: Boolean(staff.twoFactorEnabledAt),
        recoveryCodesLeft: (staff.twoFactorRecoveryCodes || []).length,
      },
    },
  });
}));

// Any signed-in member of staff can change their own PIN. The current PIN is
// asked for again so a borrowed or left-open session cannot quietly take the
// account over. Changing it ends every session, this one included, exactly as
// an Owner reset does.
router.post('/auth/change-pin', asyncHandler(async (req, res) => {
  const currentPin = String(req.body?.currentPin ?? '').trim();
  const newPin = String(req.body?.newPin ?? '').trim();
  const staffUser = await StaffUser.findByPk(req.staff.id);
  if (!staffUser) return res.status(404).json({ success: false, message: 'Staff account not found' });
  if (!currentPin || !(await bcrypt.compare(currentPin, staffUser.pinHash))) {
    return res.status(403).json({ success: false, message: 'Your current PIN is not correct' });
  }
  if (newPin.length < 4) {
    return res.status(400).json({ success: false, message: 'A PIN must be at least 4 characters' });
  }
  if (newPin === currentPin) {
    return res.status(400).json({ success: false, message: 'Choose a PIN different from your current one' });
  }
  await staffUser.update({ pinHash: await bcrypt.hash(newPin, 12), forceLogoutAt: new Date(), pinChangedAt: new Date() });
  res.json({ success: true, message: 'PIN changed. Sign in again with your new PIN.' });
}));

// Lower case, like the brand everywhere else it is read. Numbers already
// issued keep the form they were issued in.
const invoiceNumber = () => {
  const year = new Date().getFullYear();
  const suffix = String(Math.floor(Math.random() * 90000) + 10000);
  return `twif-${year}-${suffix}`;
};

// An invoice number nobody has used. The numbers are random, so one drawn for a
// new invoice can already belong to an older one, and saving over it replaced
// that invoice's record.
const unusedInvoiceNumber = async () => {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const candidate = invoiceNumber();
    if (!(await SentInvoice.count({ where: { invoiceNumber: candidate } }))) return candidate;
  }
  throw new Error('Could not find a free invoice number');
};

// A number the form brought with it already sits on another customer's invoice.
// The same customer's invoice being sent again is a re-send, which is allowed.
const numberBelongsToSomeoneElse = async (number, customer = {}) => {
  const taken = await SentInvoice.findOne({ where: { invoiceNumber: number }, attributes: ['customerName', 'customerEmail', 'customerPhone'] });
  if (!taken) return false;
  const email = String(customer.email || '').trim().toLowerCase();
  const name = String(customer.name || customer.fullName || '').trim().toLowerCase();
  const sameOwner = (email && String(taken.customerEmail || '').trim().toLowerCase() === email)
    || (customer.phone && samePhone(taken.customerPhone, customer.phone))
    || (name && String(taken.customerName || '').trim().toLowerCase() === name);
  return !sameOwner;
};

const trackingBaseUrl = () => (
  process.env.TRACKING_BASE_URL ||
  process.env.FRONTEND_URL ||
  'http://localhost:5173'
).replace(/\/+$/, '');

const trackingToken = () => crypto.randomBytes(8).toString('hex');

// The inventory types the shop actually buys. They used to be a fixed list of
// garment names — Suiting, Bridal, Trouser — which described what a fabric was
// for rather than what was on the shelf, and could not be added to without a
// deploy. The list now lives in PlatformSettings and is editable from the app.
const INVENTORY_TYPES_KEY = 'oms.inventoryTypes';
const DEFAULT_INVENTORY_TYPES = [
  'Fabric',
  'Linings',
  'Packaging Materials',
  'Buttons',
  'Sewing Material',
  'Accessories',
];

// Cloth is measured out, everything else is counted.
const INVENTORY_UNITS = ['yards', 'units'];
const inventoryDecimal = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;

// Item photos are stored as data URLs and served back from this origin, so the
// type is pinned to real raster images. Anything else — text/html, or an SVG,
// which can carry script — would otherwise run as a page on our own domain.
const ALLOWED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const IMAGE_DATA_URL = /^data:([^;,]+);base64,([A-Za-z0-9+/=\s]+)$/;

const safeImageDataUrl = (value) => {
  if (typeof value !== 'string') return null;
  const match = IMAGE_DATA_URL.exec(value.trim());
  return match && ALLOWED_IMAGE_TYPES.has(match[1].toLowerCase()) ? value.trim() : null;
};

// Pictures a Store Manager attaches when answering a flag. They are kept with
// the clarification itself, not mixed into the customer's payment evidence, so
// Accounts can tell which photos are the answer. At most a handful, and each
// must be a real raster image.
const MAX_CLARIFICATION_IMAGES = 5;
const cleanClarificationImages = (raw) => (Array.isArray(raw) ? raw : [])
  .filter((item) => item && safeImageDataUrl(item.dataUrl))
  .slice(0, MAX_CLARIFICATION_IMAGES)
  .map((item) => ({
    name: String(item.name || 'Clarification image').slice(0, 200),
    type: String(item.type || ''),
    size: Number(item.size || 0),
    dataUrl: safeImageDataUrl(item.dataUrl),
    uploadedAt: new Date().toISOString(),
  }));
// What the lists carry: the facts about each picture, never the picture. The
// image itself is fetched by whoever opens the invoice.
const clarificationImageMeta = (images) => (Array.isArray(images) ? images : []).map((item) => ({
  name: item?.name || 'Clarification image',
  type: item?.type || '',
  size: item?.size || 0,
  uploadedAt: item?.uploadedAt || null,
}));
const paymentHistoryForList = (history) => (Array.isArray(history) ? history : []).map((entry) => {
  if (!entry || !Array.isArray(entry.clarificationImages)) return entry;
  return { ...entry, clarificationImages: clarificationImageMeta(entry.clarificationImages) };
});

const trackingTokenFromUrl = (value = '') => {
  const match = String(value).match(/\/c\/([^/?#]+)/);
  return match?.[1] || '';
};

const trackingUrlForToken = (token) => `${trackingBaseUrl()}/c/${token}`;

// The payments a document is drawn from, reduced to what it shows.
const documentPayments = (list) => (Array.isArray(list) ? list : [])
  .map((entry) => ({
    amount: Number(entry?.amount) || 0,
    paidOn: entry?.paidOn ? String(entry.paidOn).slice(0, 32) : null,
    recordedAt: entry?.recordedAt ? String(entry.recordedAt).slice(0, 40) : null,
  }))
  .filter((entry) => entry.amount > 0);

const buildInvoiceHtmlPayload = (body = {}) => {
  const token = body.trackingToken || trackingTokenFromUrl(body.trackingUrl) || trackingToken();

  return {
    store: body.store || 'lekki',
    invoiceNumber: body.invoiceNumber || invoiceNumber(),
    invoiceDate: body.invoiceDate || new Date(),
    // Only used to draw a document. An invoice carries no date of its own: the
    // delivery date is the one chosen on its order sheet, so a new invoice has
    // none to print yet.
    deliveryDate: body.deliveryDate || '',
    customer: body.customer || {},
    items: Array.isArray(body.items) ? body.items : [],
    subtotal: body.subtotal,
    eliteDiscountAmount: body.eliteDiscountAmount || 0,
    storeCreditApplied: body.storeCreditApplied || 0,
    // A discount on the whole invoice, on top of any per-item ones. The amount
    // is the naira figure it comes to; the mode and percentage say how it was
    // entered, so it reads back the way it was typed.
    invoiceDiscountMode: body.invoiceDiscountMode === 'amount' ? 'amount' : 'percent',
    invoiceDiscountPercent: Math.min(100, Math.max(0, Number(body.invoiceDiscountPercent) || 0)),
    invoiceDiscountAmount: Math.max(0, Number(body.invoiceDiscountAmount) || 0),
    // Only used to draw a document (a preview, or a download of an invoice that
    // already exists). What is stored is built on the server, never taken from here.
    payments: documentPayments(body.payments),
    balanceDue: body.balanceDue,
    // What the customer has already handed over. Without it the invoice prints
    // the whole sum as outstanding even when it is marked Fully Paid.
    amountReceived: Number(body.amountReceived) || 0,
    paymentStatus: body.paymentStatus || 'partial_paid',
    // Missing payment data must stay missing so validation can reject it;
    // silently turning an empty selection into Transfer corrupts reconciliation.
    paymentMethod: ['transfer', 'card', 'pos', 'check', 'cash'].includes(body.paymentMethod) ? body.paymentMethod : '',
    trackingToken: token,
    trackingUrl: body.trackingUrl || trackingUrlForToken(token),
    notes: body.notes,
    // Normalised to an array from here on — a payment recorded later can add
    // more evidence to the same invoice rather than replacing what came with it.
    paymentEvidence: Array.isArray(body.paymentEvidence)
      ? body.paymentEvidence.filter(Boolean)
      : (body.paymentEvidence ? [body.paymentEvidence] : []),
  };
};

// An invoice that comes to nothing — every line discounted away, or covered by
// store credit — owes nothing, so it is fully paid by definition and has no
// payment to record: no method to choose and no receipt to attach.
const invoiceComesToNothing = (payload) => payload.items.length > 0
  && payload.balanceDue !== undefined && payload.balanceDue !== null && payload.balanceDue !== ''
  && Number.isFinite(Number(payload.balanceDue)) && Number(payload.balanceDue) <= 0;

const plainTextInvoice = (payload) => {
  const lines = [
    `Invoice ${payload.invoiceNumber}`,
    `Store: ${getTwifStoreDetails(payload.store).label}`,
    `Customer: ${payload.customer?.name || payload.customer?.fullName || 'Customer'}`,
    `Payment status: ${payload.paymentStatus === 'fully_paid' ? 'Fully Paid' : payload.paymentStatus === 'unpaid' ? 'Unpaid' : 'Partial Paid'}`,
    `Payment method: ${payload.paymentMethod ? paymentMethodLabel(payload.paymentMethod) : 'None needed'}`,
    // Outstanding, not the invoice total: this line told a customer who had
    // paid in full that the whole amount was still due.
    ...(() => {
      const total = Number(payload.balanceDue || 0);
      const paid = Math.min(Math.max(Number(payload.amountReceived) || 0, 0), total);
      return paid > 0
        ? [`Invoice total: ₦${total.toLocaleString('en-NG')}`, `Amount paid: ₦${paid.toLocaleString('en-NG')}`, `Balance due: ₦${(total - paid).toLocaleString('en-NG')}`]
        : [`Balance due: ₦${total.toLocaleString('en-NG')}`];
    })(),
    '',
    'Items:',
    ...(payload.items || []).map((item) => {
      const amount = Number(item.amount ?? (Number(item.rate || 0) * Number(item.quantity || 1)));
      return `- ${item.description || item.name}: ₦${amount.toLocaleString('en-NG')}`;
    }),
    '',
    payload.trackingUrl ? `Track your order: ${payload.trackingUrl}` : '',
  ];

  return lines.filter(Boolean).join('\n');
};

const paymentStatusLabel = (status) => status === 'fully_paid' ? 'Fully Paid' : status === 'unpaid' ? 'Unpaid' : 'Partial Paid';

// An invoice that comes to nothing owes nothing, so it is fully paid whatever
// was stored against it (older invoices, or ones re-priced down to zero).
const effectivePaymentStatus = (invoice) => (Number(invoice?.total) <= 0 && invoice?.total !== null && invoice?.total !== undefined && invoice?.total !== ''
  ? 'fully_paid'
  : invoice?.paymentStatus);

// 'pos' reads as "Pos" under a plain capitalize-first-letter, not the
// initialism store staff actually use.
const paymentMethodLabel = (method) => (method === 'pos' ? 'POS' : `${String(method).charAt(0).toUpperCase()}${String(method).slice(1)}`);

// A caller sending the label rather than the key used to fall through to the
// default and quietly become part paid, so a fully paid invoice was recorded —
// and emailed to the customer — as owing money. Both forms are read now, and
// anything genuinely unrecognised still lands on part paid.
const normalisedPaymentStatus = (value) => {
  const text = String(value || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (['fully_paid', 'paid', 'full'].includes(text)) return 'fully_paid';
  if (['unpaid', 'not_paid', 'awaiting_payment'].includes(text)) return 'unpaid';
  return 'partial_paid';
};

// Anything that was not Ready reported as In Progress, so a customer saw "In
// Progress" from the moment their invoice was sent — before an order sheet
// existed, before a tailor had been assigned, and before any work had started.
// Production sets a job to In Progress when a tailor begins it; until then the
// order has been received and nothing more.
const customerTrackingStatus = (status) => {
  if (status === 'Completed') return 'Collected';
  if (status === 'Ready' || status === 'Ready for Collection') return 'Ready for Collection';
  if (status === 'In Progress') return 'In Progress';
  return 'Order Received';
};

// The short, city-style name the invoice/customer screens already show
// ("Lekki", not "Lekki Store" — that suffix is added by the JSX itself in a
// few places, so adding it here too would print "Lekki Store Store").
const storeShortLabel = (key) => {
  const store = listStores().find((candidate) => candidate.key === key);
  const name = store?.name || getTwifStoreDetails(key).label;
  return name.replace(/\s+Store$/i, '') || name;
};

// When the invoice last had PAYMENT activity: the first payment (at creation),
// a later payment, an approval, a flag, a clarification or a clearance. Order
// sheet and production changes (a tailor assigned, a status moved, Ready) touch
// the invoice row too, so the row's own updatedAt cannot be used to rank
// invoices for Accounts. Derived from the stamps the payment flows already
// write, so invoices from before this existed are covered without a migration.
// The day the customer first paid anything, in full or in part: the earliest
// payment on the invoice, by the date it says it was paid on or, failing that,
// when it was recorded. Older invoices that were paid before payments were kept
// one by one have no date of their own, so the day they were raised stands in.
// An invoice nobody has paid has none.
const firstPaymentAt = (createdAt, payload = {}) => {
  const history = Array.isArray(payload.paymentHistory) ? payload.paymentHistory : [];
  const dated = history
    .filter((entry) => Number(entry?.amount) > 0)
    .map((entry) => {
      const raw = entry.paidOn || entry.recordedAt;
      const at = raw ? new Date(String(raw).length === 10 ? `${raw}T00:00:00` : raw) : null;
      return at && !Number.isNaN(at.getTime()) ? { raw: String(raw), at } : null;
    })
    .filter(Boolean)
    .sort((a, b) => a.at - b.at);
  if (dated.length) return dated[0].raw;
  const paid = Number(payload.paid ?? payload.amountPaid ?? payload.amountReceived ?? payload.paymentAmount ?? 0);
  if (history.some((entry) => Number(entry?.amount) > 0) || paid > 0) {
    return createdAt ? new Date(createdAt).toISOString() : null;
  }
  return null;
};

const paymentActivityAt = (createdAt, payload = {}) => {
  const stamps = [createdAt, payload.paymentUpdatedAt, payload.clarifiedAt, payload.accountApprovedAt];
  (Array.isArray(payload.paymentHistory) ? payload.paymentHistory : []).forEach((entry) => {
    if (entry) stamps.push(entry.recordedAt, entry.reviewedAt, entry.clarifiedAt);
  });
  const times = stamps.map((value) => (value ? new Date(value).getTime() : NaN)).filter((time) => Number.isFinite(time));
  return times.length ? new Date(Math.max(...times)) : new Date(0);
};

// Who did something, by their real role. Invoices store the staff member's id and name, not
// their role, and the Accountant's pages used to print "Store Manager" beside every
// submitter — including the Owner. Roles are read from the staff list, kept for a minute.
const staffRoleCache = { byId: new Map(), byName: new Map(), loadedAt: 0 };
const refreshStaffRoles = async () => {
  if (Date.now() - staffRoleCache.loadedAt < 60000) return;
  staffRoleCache.loadedAt = Date.now();
  try {
    const rows = await StaffUser.findAll({ attributes: ['id', 'displayName', 'role'] });
    staffRoleCache.byId = new Map(rows.map((row) => [String(row.id), row.role]));
    staffRoleCache.byName = new Map(rows.map((row) => [String(row.displayName || '').trim().toLowerCase(), row.role]));
  } catch (error) {
    staffRoleCache.loadedAt = 0;
  }
};
const roleOfStaff = (id, name) => (id && staffRoleCache.byId.get(String(id)))
  || staffRoleCache.byName.get(String(name || '').trim().toLowerCase())
  || null;

const formatSentInvoice = (invoice) => {
  const payload = invoice.payload || {};
  const firstItem = Array.isArray(payload.items) ? payload.items[0] : null;

  return {
    invoiceNumber: invoice.invoiceNumber,
    customer: invoice.customerName,
    store: storeShortLabel(invoice.store),
    createdBy: invoice.createdByName,
    createdByRole: payload.createdByRole || roleOfStaff(invoice.createdByStaffId, invoice.createdByName),
    createdByStaffId: invoice.createdByStaffId,
    // The real timestamp. This used to be pre-formatted as "14 Aug 2026", which
    // every date filter in the app then compared against an ISO date as a
    // string — so "14 Aug 202" >= "2026-08-01" was false and the month and year
    // counts silently undercounted, while the week count parsed the same string
    // as a date and worked. A week could therefore hold more orders than a
    // year, and orders raised today counted as none.
    createdAt: (invoice.createdAt || new Date()).toISOString(),
    // When the invoice last changed — a payment, a review, an edit — so Accounts
    // can list the most recently touched first.
    updatedAt: (invoice.updatedAt || invoice.createdAt || new Date()).toISOString(),
    // Payment activity only — what Accounts sorts by. Unlike updatedAt it does
    // not move when the order sheet or production changes.
    paymentUpdatedAt: paymentActivityAt(invoice.createdAt || new Date(), payload).toISOString(),
    createdAtLabel: new Intl.DateTimeFormat('en-GB', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    }).format(invoice.createdAt || new Date()),
    total: Number(invoice.total || 0),
    emailStatus: invoice.emailStatus === 'failed' ? 'Failed' : 'Sent',
    paymentStatus: paymentStatusLabel(effectivePaymentStatus(invoice)),
    paymentMethod: payload.paymentMethod ? paymentMethodLabel(payload.paymentMethod) : '—',
    orderStatus: (Number(invoice.total) <= 0 && ['Unpaid', 'Partial Paid'].includes(invoice.orderStatus)) ? 'Fully Paid' : (invoice.orderStatus || paymentStatusLabel(effectivePaymentStatus(invoice))),
    accountApprovalStatus: payload.accountApprovalStatus || 'Pending Accounts',
    discountApproval: payload.discountApproval || null,
    accountApprovalNote: payload.accountApprovalNote || '',
    storeManagerClarification: payload.storeManagerClarification || '',
    storeManagerClarificationImages: clarificationImageMeta(payload.storeManagerClarificationImages),
    clarifiedBy: payload.clarifiedBy || '',
    clarifiedAt: payload.clarifiedAt || null,
    // The timeline showed a hollow marker and a dash whatever the invoice's
    // state, because these never reached it.
    accountApprovedAt: payload.accountApprovedAt || null,
    accountApprovedBy: payload.accountApprovedBy || null,
    item: firstItem?.description || '',
    pieces: Number(firstItem?.quantity || 1),
    // Chosen on the order sheet and nowhere else, so every screen reads one date.
    deliveryDate: payload.orderSheet?.delivery || '',
    // When the customer first paid, whether in full or in part. The Orders list
    // shows this as the date the order was created.
    firstPaymentAt: firstPaymentAt(invoice.createdAt, payload),
    itemNote: firstItem?.note || (Array.isArray(payload.notes) ? payload.notes[0] : '') || '',
    trackingToken: payload.trackingToken || trackingTokenFromUrl(payload.trackingUrl),
    trackingUrl: payload.trackingUrl || (payload.trackingToken ? trackingUrlForToken(payload.trackingToken) : ''),
    orderSheet: payload.orderSheet || null,
    archivedAt: payload.archivedAt || null,
    archivedByName: payload.archivedByName || '',
    // The image itself is not sent with the list. Payment evidence is a
    // photograph of a transfer, and returning every one of them made this
    // response 9.6 MB — fetched again on every change of view, which is what
    // made the app take half a minute to open. The two screens that show one
    // ask for it by invoice number.
    paymentEvidence: (Array.isArray(payload.paymentEvidence)
      ? payload.paymentEvidence
      : (payload.paymentEvidence ? [payload.paymentEvidence] : [])
    ).map((item) => ({
      paymentId: item.paymentId || null,
      name: item.name || 'Payment evidence',
      type: item.type || '',
      size: item.size || 0,
      uploadedAt: item.uploadedAt || null,
      note: item.note || '',
    })),
    // The full document fields, so an invoice can be re-rendered as a PDF or
    // resent from a list without first reopening the create screen.
    email: invoice.customerEmail || payload.customer?.email || '',
    customerEmail: invoice.customerEmail || payload.customer?.email || '',
    phone: invoice.customerPhone || payload.customer?.phone || '',
    customerPhone: invoice.customerPhone || payload.customer?.phone || '',
    items: Array.isArray(payload.items) ? payload.items : [],
    subtotal: Number(payload.subtotal || 0),
    eliteDiscountAmount: Number(payload.eliteDiscountAmount || 0),
    storeCreditApplied: Number(payload.storeCreditApplied || 0),
    invoiceDiscountMode: payload.invoiceDiscountMode === 'amount' ? 'amount' : 'percent',
    invoiceDiscountPercent: Number(payload.invoiceDiscountPercent || 0),
    invoiceDiscountAmount: Number(payload.invoiceDiscountAmount || 0),
    balanceDue: Number(payload.balanceDue ?? invoice.total ?? 0),
    paid: payload.paid ?? payload.amountPaid ?? payload.amountReceived ?? payload.paymentAmount ?? null,
    paymentHistory: paymentHistoryForList(payload.paymentHistory),
    paymentCorrections: Array.isArray(payload.paymentCorrections) ? payload.paymentCorrections : [],
    invoiceDate: payload.invoiceDate || invoice.createdAt,
    notes: payload.notes || '',
    storeKey: invoice.store,
    paymentMethodKey: payload.paymentMethod || '',
    paymentStatusKey: effectivePaymentStatus(invoice),
  };
};

const findSentInvoiceByTrackingToken = async (token) => {
  const value = String(token || '');
  if (!value) return undefined;
  // This runs on every poll of the customer tracking page, so the database
  // narrows it to the few rows that could match instead of sending every
  // invoice (with its embedded photos) to be searched here. The exact test
  // below is the original one and still decides the answer.
  const likeEscaped = value.replace(/[\\%_]/g, (char) => `\\${char}`);
  const candidates = await SentInvoice.findAll({
    where: {
      [Op.or]: [
        db.sequelize.where(db.sequelize.literal(`("SentInvoice"."payload"->>'trackingToken')`), value),
        db.sequelize.where(db.sequelize.literal(`("SentInvoice"."payload"->>'trackingUrl')`), { [Op.like]: `%/c/${likeEscaped}%` }),
      ],
    },
    order: [['createdAt', 'DESC']],
  });

  return candidates.find((invoice) => {
    const payload = invoice.payload || {};
    return payload.trackingToken === token || trackingTokenFromUrl(payload.trackingUrl) === token;
  });
};

const normalizedCustomerIdentity = (invoice) => {
  const phone = phoneKey(invoice.customerPhone);
  const email = String(invoice.customerEmail || '').trim().toLowerCase();
  return { phone, email };
};

// The one active customer a number belongs to, or null when there is none or more
// than one. Archived customers never count, since their number may be reused.
const activeCustomerForPhone = async (key) => {
  if (!key) return null;
  const rows = await Customer.findAll({ attributes: ['id', 'phone', 'category'], where: { phone: { [Op.ne]: null }, category: { [Op.ne]: 'Archived' } } });
  const matches = rows.filter((row) => phoneKey(row.phone) === key);
  return matches.length === 1 ? matches[0] : null;
};
const activeCustomerForEmail = async (email) => {
  const wanted = String(email || '').trim().toLowerCase();
  if (!wanted) return null;
  const rows = await Customer.findAll({ where: { email: { [Op.iLike]: wanted }, category: { [Op.ne]: 'Archived' } } });
  const matches = rows.filter((row) => String(row.email || '').trim().toLowerCase() === wanted);
  return matches.length === 1 ? matches[0] : null;
};

const invoicesForCustomer = async (sourceInvoice) => {
  const identity = normalizedCustomerIdentity(sourceInvoice);
  const invoices = await SentInvoice.findAll({ order: [['createdAt', 'DESC']] });

  // Who these invoices belong to: the invoice's own customer, or else the single
  // active customer for its number. An invoice recorded against anyone else is
  // never shown here, even if it carries the same number; one recorded against
  // nobody (older rows) is matched by the number as before.
  const ownerId = sourceInvoice.customerId
    || (identity.phone ? (await activeCustomerForPhone(identity.phone))?.id : null)
    || null;

  return invoices.filter((invoice) => {
    if (invoice.customerId && invoice.customerId !== ownerId) return false;
    const candidate = normalizedCustomerIdentity(invoice);
    if (identity.phone) return candidate.phone === identity.phone;
    if (identity.email) return candidate.email === identity.email;
    return invoice.id === sourceInvoice.id;
  });
};

router.get('/bootstrap', asyncHandler(async (req, res) => {
  const [staffCount, customerCount, invoiceCount, fabricCount] = await Promise.all([
    StaffUser.count(),
    Customer.count(),
    Invoice.count(),
    Fabric.count(),
  ]);

  res.json({
    success: true,
    data: {
      stats: {
        staffCount,
        customerCount,
        invoiceCount,
        fabricCount,
      },
      roles: ['owner', 'admin', 'store_manager', 'accounts', 'production_manager', 'inventory_manager', 'tailor'],
      stores: storeKeys(),
    },
  });
}));

router.get('/stores', (req, res) => {
  res.json({
    success: true,
    data: { stores: listStores() },
  });
});

const slugifyStoreKey = (value = '') => String(value)
  .trim()
  .toLowerCase()
  .replace(/[^a-z0-9]+/g, '-')
  .replace(/(^-|-$)/g, '')
  .slice(0, 40);

// A store's manager is one of the active Store Manager accounts, picked from the
// staff list. A name nobody holds is refused, so the store never names someone who
// does not exist.
const storeManagerProblem = async (manager) => {
  const name = String(manager || '').trim();
  if (!name) return null;
  const found = await StaffUser.findOne({ where: { displayName: name, role: 'store_manager', status: 'active' }, attributes: ['id'] });
  return found ? null : `"${name}" is not an active Store Manager. Choose one from the list.`;
};

router.post('/stores', requireRole('owner', 'admin'), asyncHandler(async (req, res) => {
  const { name, location, manager, phone, email, key: requestedKey } = req.body || {};
  if (!name || !String(name).trim()) {
    return res.status(400).json({ success: false, message: 'A store needs a name.' });
  }

  const managerProblem = await storeManagerProblem(manager);
  if (managerProblem) return res.status(400).json({ success: false, message: managerProblem });

  const key = slugifyStoreKey(requestedKey || name);
  if (!key || ['all', 'production'].includes(key)) {
    return res.status(400).json({ success: false, message: `"${name}" cannot be turned into a store key. Try a more specific name.` });
  }

  const clash = await Store.findOne({ where: { key } });
  if (clash) {
    return res.status(409).json({ success: false, message: `A store called "${clash.name}" already uses that name.` });
  }

  const store = await Store.create({
    key,
    name: String(name).trim(),
    location: location ? String(location).trim() : null,
    manager: manager ? String(manager).trim() : null,
    phone: phone ? String(phone).trim() : null,
    email: email ? String(email).trim() : null,
    addressLines: location ? [String(location).trim()] : [],
    status: 'active',
  });
  await refreshStoreCache();

  res.status(201).json({ success: true, data: { store } });
}));

router.patch('/stores/:id', requireRole('owner', 'admin'), asyncHandler(async (req, res) => {
  const store = await Store.findByPk(req.params.id);
  if (!store) return res.status(404).json({ success: false, message: 'Store not found.' });

  const { name, location, manager, phone, email, status } = req.body || {};
  if (status !== undefined && !['active', 'inactive'].includes(status)) {
    return res.status(400).json({ success: false, message: 'Status must be "active" or "inactive".' });
  }
  if (name !== undefined && !String(name).trim()) {
    return res.status(400).json({ success: false, message: 'A store needs a name.' });
  }

  // Only a manager who is being changed has to be on the staff list: a store that
  // already names someone older can still be edited for its phone number.
  if (manager !== undefined && String(manager || '').trim() !== String(store.manager || '').trim()) {
    const managerProblem = await storeManagerProblem(manager);
    if (managerProblem) return res.status(400).json({ success: false, message: managerProblem });
  }

  await store.update({
    ...(name !== undefined ? { name: String(name).trim() } : {}),
    ...(location !== undefined ? { location, addressLines: location ? [location] : store.addressLines } : {}),
    ...(manager !== undefined ? { manager } : {}),
    ...(phone !== undefined ? { phone } : {}),
    ...(email !== undefined ? { email } : {}),
    ...(status !== undefined ? { status } : {}),
  });
  await refreshStoreCache();

  res.json({ success: true, data: { store } });
}));

router.delete('/stores/:id', requireRole('owner', 'admin'), asyncHandler(async (req, res) => {
  const store = await Store.findByPk(req.params.id);
  if (!store) return res.status(404).json({ success: false, message: 'Store not found.' });

  const [invoiceCount, staffCount] = await Promise.all([
    Invoice.count({ where: { store: store.key } }),
    StaffUser.count({ where: { store: store.key } }),
  ]);
  if (invoiceCount || staffCount) {
    return res.status(409).json({
      success: false,
      message: `${store.name} has ${invoiceCount} invoice${invoiceCount === 1 ? '' : 's'} and ${staffCount} staff member${staffCount === 1 ? '' : 's'} attached — turn it off instead of deleting it.`,
    });
  }

  await store.destroy();
  await refreshStoreCache();

  res.json({ success: true });
}));

router.get('/departments', (req, res) => {
  res.json({
    success: true,
    data: { departments: listDepartments() },
  });
});

const slugifyDepartmentKey = (value = '') => String(value)
  .trim()
  .toLowerCase()
  .replace(/[^a-z0-9]+/g, '-')
  .replace(/(^-|-$)/g, '')
  .slice(0, 40);

router.post('/departments', requireRole('owner', 'admin'), asyncHandler(async (req, res) => {
  const { name, key: requestedKey } = req.body || {};
  if (!name || !String(name).trim()) {
    return res.status(400).json({ success: false, message: 'A department needs a name.' });
  }

  const key = slugifyDepartmentKey(requestedKey || name);
  if (!key) {
    return res.status(400).json({ success: false, message: `"${name}" cannot be turned into a department key. Try a more specific name.` });
  }

  const clash = await Department.findOne({ where: { key } });
  if (clash) {
    return res.status(409).json({ success: false, message: `A department called "${clash.name}" already uses that name.` });
  }

  const department = await Department.create({
    key,
    name: String(name).trim(),
    status: 'active',
    fields: withAdditionalInformation(),
  });
  await refreshDepartmentCache();

  res.status(201).json({ success: true, data: { department } });
}));

router.patch('/departments/:id', requireRole('owner', 'admin'), asyncHandler(async (req, res) => {
  const department = await Department.findByPk(req.params.id);
  if (!department) return res.status(404).json({ success: false, message: 'Department not found.' });

  const { name, status, fields, note } = req.body || {};
  if (status !== undefined && !['active', 'inactive'].includes(status)) {
    return res.status(400).json({ success: false, message: 'Status must be "active" or "inactive".' });
  }
  if (name !== undefined && !String(name).trim()) {
    return res.status(400).json({ success: false, message: 'A department needs a name.' });
  }
  const isOwner = req.staff.role === 'owner';
  // The edit screen sends the note back whole on every save, so only an actual
  // change to it is held to the Owner.
  const noteChanged = note !== undefined && String(note).trim().slice(0, 2000) !== String(department.note || '');
  if (noteChanged && !isOwner) {
    return res.status(403).json({ success: false, message: 'Only the Owner can change department parameters.' });
  }
  let cleanFields;
  if (fields !== undefined) {
    if (!Array.isArray(fields)) return res.status(400).json({ success: false, message: 'Department parameters must be a list.' });
    cleanFields = withAdditionalInformation(fields.map((entry) => ({
      // A parameter that already has a key keeps it exactly: it is what saved
      // order sheets are filed under, and lowercasing it (fabricColor ->
      // fabriccolor) detached every existing value from its field. Only a
      // parameter with no key yet gets one made from its name.
      key: /^[A-Za-z][A-Za-z0-9]{0,39}$/.test(String(entry?.key || '').trim())
        ? String(entry.key).trim()
        : slugifyDepartmentKey(entry?.label).replace(/-([a-z0-9])/g, (_, letter) => letter.toUpperCase()),
      label: String(entry?.label || '').trim().slice(0, 120),
      required: entry?.required !== false,
    })));
    if (cleanFields.some((entry) => !entry.key || !entry.label)) {
      return res.status(400).json({ success: false, message: 'Every parameter needs a name.' });
    }
    if (new Set(cleanFields.map((entry) => entry.key)).size !== cleanFields.length) {
      return res.status(400).json({ success: false, message: 'Parameter names must be unique within a department.' });
    }
    // Anyone else with access to this screen may put the parameters in a
    // different order, and nothing more: the same parameters, named and
    // required the same way, is what makes a request a reordering.
    if (!isOwner) {
      const describe = (list) => JSON.stringify([...list]
        .map((entry) => ({ key: entry.key, label: entry.label, required: entry.required !== false }))
        .sort((left, right) => left.key.localeCompare(right.key)));
      if (describe(cleanFields) !== describe(withAdditionalInformation(department.fields))) {
        return res.status(403).json({ success: false, message: 'Only the Owner can add, rename or remove department parameters. You can change their order.' });
      }
    }
  }

  await department.update({
    ...(name !== undefined ? { name: String(name).trim() } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(cleanFields !== undefined ? { fields: cleanFields } : {}),
    ...(note !== undefined ? { note: String(note).trim().slice(0, 2000) } : {}),
  });
  await refreshDepartmentCache();

  res.json({ success: true, data: { department } });
}));

// A weekly target is a whole number of jobs, 1 to 1000. Nothing (or blank) clears
// it. Returns undefined when it was not sent, null to clear, NaN when invalid.
const parseWeeklyTarget = (value) => {
  if (value === undefined) return undefined;
  if (value === null || String(value).trim() === '') return null;
  const number = Number(value);
  return Number.isInteger(number) && number >= 1 && number <= 1000 ? number : Number.NaN;
};

router.post('/staff', requireRole('owner', 'admin'), asyncHandler(async (req, res) => {
  const {
    phone,
    email,
    pin,
    fullName,
    displayName,
    role,
    store = 'all',
    dateOfBirth,
    tailorDepartment,
    tailorDepartments,
    tailorGrade,
  } = req.body;
  const newWeeklyTarget = role === 'tailor' ? parseWeeklyTarget(req.body.weeklyTarget) : undefined;
  if (Number.isNaN(newWeeklyTarget)) {
    return res.status(400).json({ success: false, message: 'The weekly target must be a whole number of jobs, from 1 to 1000' });
  }
  // How many jobs a tailor is expected to finish each week is the Owner's to set.
  if (newWeeklyTarget && req.staff.role !== 'owner') {
    return res.status(403).json({ success: false, message: 'Only the Owner can set a weekly target for a tailor' });
  }

  if (!phone || !pin || !displayName || !role) {
    return res.status(400).json({
      success: false,
      message: 'phone, pin, displayName, and role are required',
    });
  }
  const invalidPhone = phoneProblem(phone);
  if (invalidPhone) return res.status(400).json({ success: false, message: invalidPhone });
  const normalizedEmail = String(email || '').trim().toLowerCase() || null;
  if (normalizedEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
    return res.status(400).json({ success: false, message: 'Enter a valid email address' });
  }
  if (normalizedEmail && await StaffUser.findOne({ where: { email: normalizedEmail } })) {
    return res.status(409).json({ success: false, message: 'That email address is already assigned to a staff account' });
  }
  // Said plainly here, rather than left to the database's unique index, which
  // surfaces only as a generic "Resource already exists".
  const phoneOwner = await StaffUser.findOne({ where: { phone: String(phone).trim() } });
  if (phoneOwner) {
    return res.status(409).json({ success: false, message: `That phone number is already assigned to ${phoneOwner.displayName}'s staff account` });
  }
  const birthDate = dateOrNull(dateOfBirth);

  const problem = staffFieldProblem({ role, store, status: req.body.status });
  if (problem) return res.status(400).json({ success: false, message: problem });
  if (req.staff.role === 'admin' && role === 'owner') {
    return res.status(403).json({ success: false, message: 'Admin cannot create or change the Owner account' });
  }

  const requestedTailorDepartments = [...new Set([
    ...(Array.isArray(tailorDepartments) ? tailorDepartments : []),
    tailorDepartment,
  ].map((value) => String(value || '').trim()).filter(Boolean))];
  if (role === 'tailor' && !requestedTailorDepartments.length) {
    return res.status(400).json({ success: false, message: 'A department is required for tailor accounts' });
  }
  if (role === 'tailor') {
    const activeCount = await Department.count({ where: { key: { [Op.in]: requestedTailorDepartments }, status: 'active' } });
    if (activeCount !== requestedTailorDepartments.length) return res.status(400).json({ success: false, message: 'Choose only active departments for this tailor account' });
  }

  // Exactly one Owner account should exist at a time — the role that can
  // create and edit every other staff account, approve inventory, reverse
  // rejections, everything. A second one is almost always a mistake made
  // while setting up a new account, not an intentional change of ownership.
  if (role === 'owner') {
    const existingOwner = await StaffUser.findOne({ where: { role: 'owner' } });
    if (existingOwner) {
      return res.status(409).json({
        success: false,
        message: `${existingOwner.displayName} is already the Owner. Edit that account instead of creating a second Owner.`,
      });
    }
  }

  const pinHash = await bcrypt.hash(pin, 12);
  const staffUser = await StaffUser.create({
    phone,
    email: normalizedEmail,
    pinHash,
    pinChangedAt: new Date(),
    // Older clients only sent displayName. Keep them working while storing
    // the two names independently for every new Owner-managed account.
    fullName: String(fullName || displayName).trim(),
    displayName,
    role,
    store: role === 'inventory_manager' ? 'all' : store,
    dateOfBirth: birthDate,
    tailorDepartment: requestedTailorDepartments[0] || null,
    tailorDepartments: requestedTailorDepartments,
    tailorGrade,
    ...(newWeeklyTarget ? {
      weeklyTarget: newWeeklyTarget,
      weeklyTargetHistory: [{ target: newWeeklyTarget, effectiveFrom: new Date().toISOString(), setBy: req.staff.displayName }],
    } : {}),
  });

  // Staff accounts are access to the business, so who made one, and when, is told
  // to the Owner and Admin (the other half of this is the status change below).
  await notifyRoles(
    ['owner', 'admin'],
    `${req.staff.displayName} (${req.staff.role.replace(/_/g, ' ')}) created the ${role.replace(/_/g, ' ')} account for ${staffUser.displayName}${store && store !== 'all' ? ` at ${store}` : ''}.`,
    { event: 'staff_account_created', staffId: staffUser.id, actor: req.staff.displayName, actorRole: req.staff.role }
  );

  res.status(201).json({
    success: true,
    data: {
      staffUser: {
        id: staffUser.id,
        phone: staffUser.phone,
        email: staffUser.email,
        fullName: staffUser.fullName,
        displayName: staffUser.displayName,
        role: staffUser.role,
        store: staffUser.store,
        status: staffUser.status,
        dateOfBirth: staffUser.dateOfBirth,
        tailorDepartment: staffUser.tailorDepartment,
        tailorDepartments: tailorDepartmentsOf(staffUser),
        tailorGrade: staffUser.tailorGrade,
        weeklyTarget: staffUser.weeklyTarget,
      },
    },
  });
}));

router.get('/staff', asyncHandler(async (req, res) => {
  // Account status is access-control state, not static directory data. A
  // browser/CDN-cached response can make a successful activation appear to
  // revert after refresh, so every visit must read the current database row.
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  const staffUsers = await StaffUser.findAll({
    order: [['createdAt', 'DESC']],
    attributes: ['id', 'phone', 'email', 'fullName', 'displayName', 'role', 'store', 'status', 'profileImageUrl', 'dateOfBirth', 'lastLoginAt', 'pinChangedAt', 'tailorDepartment', 'tailorDepartments', 'tailorGrade', 'weeklyTarget', 'twoFactorEnabledAt', 'twoFactorRequired', 'createdAt'],
  });

  res.json({ success: true, data: { staffUsers } });
}));

router.patch('/staff/:id', requireRole('owner', 'admin'), asyncHandler(async (req, res) => {
  const { pin, ...requestedUpdates } = req.body;

  const staffUser = await StaffUser.findByPk(req.params.id);
  if (!staffUser) return res.status(404).json({ success: false, message: 'Staff account not found' });
  if (req.staff.role === 'admin' && (staffUser.role === 'owner' || requestedUpdates.role === 'owner')) {
    return res.status(403).json({ success: false, message: 'Admin cannot edit or assign the Owner account' });
  }
  const allowedFields = ['phone', 'email', 'fullName', 'displayName', 'role', 'store', 'status', 'dateOfBirth', 'tailorDepartment', 'tailorDepartments', 'tailorGrade'];
  const updates = Object.fromEntries(allowedFields
    .filter((field) => Object.prototype.hasOwnProperty.call(requestedUpdates, field))
    .map((field) => [field, field === 'tailorDepartments' ? requestedUpdates[field] : requestedUpdates[field] || null]));
  if (staffUser.role === 'owner') {
    if ('status' in updates && updates.status !== staffUser.status) {
      return res.status(403).json({ success: false, message: 'The Owner account cannot be deactivated' });
    }
    if ('role' in updates && updates.role !== 'owner') {
      return res.status(403).json({ success: false, message: 'The Owner role cannot be changed' });
    }
    if ('store' in updates && updates.store !== staffUser.store) {
      return res.status(403).json({ success: false, message: 'The Owner store assignment cannot be changed' });
    }
  }
  if ('dateOfBirth' in updates) updates.dateOfBirth = dateOrNull(updates.dateOfBirth);
  if ('phone' in updates) {
    const invalidPhone = phoneProblem(updates.phone);
    if (invalidPhone) return res.status(400).json({ success: false, message: invalidPhone });
    const phoneOwner = await StaffUser.findOne({ where: { phone: String(updates.phone).trim(), id: { [Op.ne]: staffUser.id } } });
    if (phoneOwner) {
      return res.status(409).json({ success: false, message: `That phone number is already assigned to ${phoneOwner.displayName}'s staff account` });
    }
  }
  if ('email' in updates) {
    updates.email = String(updates.email || '').trim().toLowerCase() || null;
    if (updates.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(updates.email)) {
      return res.status(400).json({ success: false, message: 'Enter a valid email address' });
    }
    if (updates.email && await StaffUser.findOne({ where: { email: updates.email, id: { [Op.ne]: staffUser.id } } })) {
      return res.status(409).json({ success: false, message: 'That email address is already assigned to a staff account' });
    }
  }

  // Editing a staff member hits the same columns, so it is checked the same way.
  const editProblem = staffFieldProblem(updates);
  if (editProblem) return res.status(400).json({ success: false, message: editProblem });

  const resultingRole = updates.role || staffUser.role;
  if (resultingRole === 'inventory_manager') updates.store = 'all';
  const resultingDepartments = [...new Set([
    ...(Array.isArray(updates.tailorDepartments) ? updates.tailorDepartments : tailorDepartmentsOf(staffUser)),
    updates.tailorDepartment,
  ].map((value) => String(value || '').trim()).filter(Boolean))];
  if (!updates.displayName && Object.prototype.hasOwnProperty.call(updates, 'displayName')) {
    return res.status(400).json({ success: false, message: 'Staff name is required' });
  }
  if (!updates.fullName && Object.prototype.hasOwnProperty.call(updates, 'fullName')) {
    return res.status(400).json({ success: false, message: 'Full name is required' });
  }
  if (resultingRole === 'tailor' && !resultingDepartments.length) {
    return res.status(400).json({ success: false, message: 'A department is required for tailor accounts' });
  }
  if (resultingRole === 'tailor') {
    const activeCount = await Department.count({ where: { key: { [Op.in]: resultingDepartments }, status: 'active' } });
    if (activeCount !== resultingDepartments.length) return res.status(400).json({ success: false, message: 'Choose only active departments for this tailor account' });
    updates.tailorDepartments = resultingDepartments;
    updates.tailorDepartment = resultingDepartments[0];
  }
  if (resultingRole === 'owner' && staffUser.role !== 'owner') {
    const existingOwner = await StaffUser.findOne({ where: { role: 'owner', id: { [Op.ne]: staffUser.id } } });
    if (existingOwner) {
      return res.status(409).json({
        success: false,
        message: `${existingOwner.displayName} is already the Owner. Edit that account instead of making a second Owner.`,
      });
    }
  }
  if (resultingRole !== 'tailor') {
    updates.tailorDepartment = null;
    updates.tailorDepartments = [];
    updates.tailorGrade = null;
  }
  // The weekly target. The edit screen sends every field back on save, so only an
  // actual change is held to the Owner. Each change is kept with the moment it
  // took effect; the weeks already gone keep the target they were judged on.
  const requestedWeeklyTarget = parseWeeklyTarget(req.body.weeklyTarget);
  if (Number.isNaN(requestedWeeklyTarget)) {
    return res.status(400).json({ success: false, message: 'The weekly target must be a whole number of jobs, from 1 to 1000' });
  }
  const currentWeeklyTarget = staffUser.weeklyTarget ?? null;
  if (resultingRole !== 'tailor') {
    if (currentWeeklyTarget !== null) {
      if (req.staff.role !== 'owner') {
        return res.status(403).json({ success: false, message: 'Only the Owner can change a tailor\'s weekly target, which this role change would remove' });
      }
      updates.weeklyTarget = null;
      updates.weeklyTargetHistory = [...(Array.isArray(staffUser.weeklyTargetHistory) ? staffUser.weeklyTargetHistory : []), { target: null, effectiveFrom: new Date().toISOString(), setBy: req.staff.displayName }];
    }
  } else if (requestedWeeklyTarget !== undefined && requestedWeeklyTarget !== currentWeeklyTarget) {
    if (req.staff.role !== 'owner') {
      return res.status(403).json({ success: false, message: 'Only the Owner can change a tailor\'s weekly target' });
    }
    updates.weeklyTarget = requestedWeeklyTarget;
    updates.weeklyTargetHistory = [...(Array.isArray(staffUser.weeklyTargetHistory) ? staffUser.weeklyTargetHistory : []), { target: requestedWeeklyTarget, effectiveFrom: new Date().toISOString(), setBy: req.staff.displayName }];
  }
  // A PIN that has been reset has usually been reset because it was known to
  // someone else, so every session it opened is ended with it.
  if (pin) {
    if (String(pin).trim().length < 4) {
      return res.status(400).json({ success: false, message: 'A PIN must be at least 4 characters' });
    }
    updates.pinHash = await bcrypt.hash(String(pin).trim(), 12);
    updates.forceLogoutAt = new Date();
    updates.pinChangedAt = new Date();
  }

  const before = { status: staffUser.status, role: staffUser.role, store: staffUser.store };
  await staffUser.update(updates);
  const staffActor = { actor: req.staff.displayName, actorRole: req.staff.role, staffId: staffUser.id };
  const actorLabel = `${req.staff.displayName} (${req.staff.role.replace(/_/g, ' ')})`;
  if (updates.status && updates.status !== before.status) {
    const verb = updates.status === 'active' ? 'reactivated' : updates.status === 'deactivated' ? 'deactivated' : `set to ${updates.status}`;
    await notifyRoles(['owner', 'admin'], `${actorLabel} ${verb} the account for ${staffUser.displayName}.`, { event: 'staff_account_status', status: updates.status, ...staffActor });
  }
  const roleChanged = updates.role && updates.role !== before.role;
  const storeChanged = updates.store && updates.store !== before.store;
  if (roleChanged || storeChanged) {
    const changes = [
      roleChanged ? `role from ${before.role.replace(/_/g, ' ')} to ${updates.role.replace(/_/g, ' ')}` : '',
      storeChanged ? `store from ${before.store} to ${updates.store}` : '',
    ].filter(Boolean).join(' and ');
    await notifyRoles(['owner', 'admin'], `${actorLabel} changed ${staffUser.displayName}'s ${changes}.`, { event: 'staff_account_changed', ...staffActor });
  }
  // Return the value committed by Postgres rather than the in-memory model.
  // The Owner screen uses this as its first confirmation of the saved state.
  await staffUser.reload();
  res.json({ success: true, data: { staffUser } });
}));

// Only the Owner decides whether an Admin account must use an authenticator.
// Turning it on makes the Admin enrol at next sign-in; turning it off also
// clears the old secret and recovery codes so no stale second factor remains.
router.patch('/staff/:id/two-factor', requireRole('owner'), asyncHandler(async (req, res) => {
  const staffUser = await StaffUser.findByPk(req.params.id);
  if (!staffUser) return res.status(404).json({ success: false, message: 'Staff account not found' });
  if (staffUser.role !== 'admin') {
    return res.status(400).json({ success: false, message: 'This control applies only to Admin accounts' });
  }
  const enabled = req.body?.enabled === true;
  await staffUser.update({
    twoFactorRequired: enabled,
    ...(!enabled ? { twoFactorSecret: null, twoFactorEnabledAt: null, twoFactorRecoveryCodes: [], forceLogoutAt: new Date() } : {}),
  });
  res.json({
    success: true,
    data: { staffUser: { ...staffUser.toJSON(), twoFactorEnabled: Boolean(staffUser.twoFactorEnabledAt) } },
  });
}));

// Who has tried to sign in to this account, successfully or not. Restricted to
// the two roles that manage accounts: it names IP addresses and failed tries.
router.get('/staff/:id/logins', requireRole('owner', 'admin'), asyncHandler(async (req, res) => {
  const staffUser = await StaffUser.findByPk(req.params.id);
  if (!staffUser) return res.status(404).json({ success: false, message: 'Staff account not found' });

  // Matched on the phone number as well as the id, so attempts against a number
  // that belongs to nobody yet — or to an account created later — still show.
  const belongsToAccount = { [Op.or]: [{ staffUserId: staffUser.id }, { phone: staffUser.phone }] };
  const events = await StaffLoginEvent.findAll({
    where: belongsToAccount,
    order: [['createdAt', 'DESC']],
    limit: 100,
  });
  // The last 30 days, counted in the database so the totals are right even when
  // there are more than the 100 rows returned above. A failed attempt is any
  // sign-in that did not succeed (wrong PIN, or an inactive account).
  const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const [successful30d, failed30d] = await Promise.all([
    StaffLoginEvent.count({ where: { ...belongsToAccount, outcome: 'success', createdAt: { [Op.gte]: since } } }),
    StaffLoginEvent.count({ where: { ...belongsToAccount, outcome: { [Op.ne]: 'success' }, createdAt: { [Op.gte]: since } } }),
  ]);
  res.json({ success: true, data: { events, summary: { successful30d, failed30d, days: 30 } } });
}));

router.delete('/staff/:id', requireRole('owner'), asyncHandler(async (req, res) => {
  const staffUser = await StaffUser.findByPk(req.params.id);
  if (!staffUser) return res.status(404).json({ success: false, message: 'Staff account not found' });
  if (staffUser.role === 'owner') {
    return res.status(403).json({ success: false, message: 'The Owner account cannot be deleted' });
  }
  // Sign-in history is personal to the account (IP address, device, phone) and
  // is matched by phone number as well as id, so leaving it behind would hand
  // it to whoever is later given that number. Business records such as the
  // invoices they raised are deliberately kept.
  await db.sequelize.transaction(async (transaction) => {
    await StaffLoginEvent.destroy({
      where: { [Op.or]: [{ staffUserId: staffUser.id }, { phone: staffUser.phone }] },
      transaction,
    });
    await staffUser.destroy({ transaction });
  });
  // A database trigger can cancel a delete without raising an error, and the
  // account then stays on the list while this route says it is gone. Check.
  if (await StaffUser.findByPk(staffUser.id, { attributes: ['id'] })) {
    return res.status(500).json({ success: false, message: 'That account could not be deleted. Nothing was changed.' });
  }
  res.json({ success: true, message: 'Staff account deleted' });
}));

router.post('/staff/:phone/profile-image', profileImageUpload.single('image'), asyncHandler(async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ success: false, message: 'Select an image to upload' });
  }
  // Was verified by re-sending the PIN, which the app no longer holds, so no
  // photo could be uploaded at all. The token says who is asking: a member of
  // staff changes their own picture, and the Owner may change anyone's.
  const staffUser = await StaffUser.findOne({ where: { phone: req.params.phone } });
  if (!staffUser) return res.status(404).json({ success: false, message: 'Staff account not found' });
  if (staffUser.id !== req.staff.id && req.staff.role !== 'owner') {
    return res.status(403).json({ success: false, message: 'That is not your account' });
  }

  const dataUri = `data:${req.file.mimetype};base64,${req.file.buffer.toString('base64')}`;
  const uploaded = await cloudinaryService.uploadAvatar(dataUri);
  await staffUser.update({ profileImageUrl: uploaded.secure_url });
  res.json({
    success: true,
    data: {
      profileImageUrl: staffUser.profileImageUrl,
    },
  });
}));

// A style reference clip for an order-sheet item — too big to embed as a
// data URI in the order sheet's own JSON the way images are, so it goes to
// Cloudinary and the item keeps only the resulting URL.
router.post('/order-sheets/style-video', styleVideoUpload.single('video'), asyncHandler(async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ success: false, message: 'Select a video to upload' });
  }
  const dataUri = `data:${req.file.mimetype};base64,${req.file.buffer.toString('base64')}`;
  const uploaded = await cloudinaryService.uploadVideo(dataUri, { folder: 'twif/order-sheet-videos' });
  res.json({
    success: true,
    data: {
      url: uploaded.secure_url,
      publicId: uploaded.public_id,
      format: uploaded.format,
      duration: uploaded.duration,
    },
  });
}));

router.delete('/staff/:phone/profile-image', asyncHandler(async (req, res) => {
  const staffUser = await StaffUser.findOne({ where: { phone: req.params.phone } });
  if (staffUser && staffUser.id !== req.staff.id && req.staff.role !== 'owner') {
    return res.status(403).json({ success: false, message: 'That is not your account' });
  }
  if (!staffUser) {
    return res.status(404).json({ success: false, message: 'Staff account not found' });
  }
  if (!req.body.pin || !(await bcrypt.compare(req.body.pin, staffUser.pinHash))) {
    return res.status(403).json({ success: false, message: 'Unable to verify this staff account' });
  }
  await staffUser.update({ profileImageUrl: null });
  res.json({ success: true, data: { profileImageUrl: null } });
}));

router.patch('/staff/:id/tailor-grade', requireRole('owner'), asyncHandler(async (req, res) => {
  const { grade } = req.body;
  const numericGrade = Number(grade);
  if (!Number.isInteger(numericGrade) || numericGrade < 1 || numericGrade > 5) {
    return res.status(400).json({ success: false, message: 'Tailor grade must be a whole number from 1 to 5' });
  }


  const tailor = await StaffUser.findOne({ where: { id: req.params.id, role: 'tailor' } });
  if (!tailor) {
    return res.status(404).json({ success: false, message: 'Tailor account not found' });
  }
  await tailor.update({ tailorGrade: numericGrade });
  res.json({
    success: true,
    data: {
      staffUser: {
        id: tailor.id,
        displayName: tailor.displayName,
        tailorDepartment: tailor.tailorDepartment,
        tailorDepartments: tailorDepartmentsOf(tailor),
        tailorGrade: tailor.tailorGrade,
      },
    },
  });
}));

// An address differing only by case or by stray spaces is the same inbox, so
// the check is made against a normalised form.
const normalisedEmail = (value) => String(value || '').trim().toLowerCase();
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// A customer's email is how the invoice and the tracking link reach them, so a
// record without one is of little use — and two customers sharing one address
// cannot be told apart when a reply comes back.
const findCustomerByEmail = async (email, exceptId) => {
  const rows = await Customer.findAll({ attributes: ['id', 'fullName', 'email', 'category'] });
  return rows.find((row) => row.category !== 'Archived' && normalisedEmail(row.email) === normalisedEmail(email) && row.id !== exceptId);
};

// A phone number freed up by archiving a customer (a recycled SIM, a walk-in
// re-registering) must be reusable — only an active customer can hold a clash.
// Compared by the last ten digits, so 0803 111 2222 and +234 803 111 2222 are the
// same customer, whether the number came from a manual entry or from Shopify.
const findCustomerByPhone = async (phone, exceptId) => {
  const rows = await Customer.findAll({ attributes: ['id', 'fullName', 'phone', 'category'] });
  return rows.find((row) => row.category !== 'Archived' && samePhone(row.phone, phone) && row.id !== exceptId);
};

// Records created before the address was required, or before it had to be
// unique, are reported here rather than deleted — a customer record carries
// measurements and history that should not disappear without someone deciding
// which of the two to keep.
// The report names every customer sharing an address, so it stays with the two
// roles that can act on it rather than with all staff.
router.get('/customers/duplicates', requireRole('owner', 'admin'), asyncHandler(async (req, res) => {
  const customers = await Customer.findAll({ order: [['createdAt', 'ASC']] });

  const byEmail = new Map();
  const missingEmail = [];
  for (const customer of customers) {
    const key = normalisedEmail(customer.email);
    if (!key) { missingEmail.push(customer); continue; }
    byEmail.set(key, [...(byEmail.get(key) || []), customer]);
  }

  const summarise = (customer) => ({
    id: customer.id,
    fullName: customer.fullName,
    phone: customer.phone,
    email: customer.email,
    category: customer.category,
    createdAt: customer.createdAt,
    hasMeasurements: Object.keys(customer.measurements || {}).some((key) => key !== 'profile'),
  });

  const duplicates = [...byEmail.entries()]
    .filter(([, rows]) => rows.length > 1)
    .map(([email, rows]) => ({ email, customers: rows.map(summarise) }));

  // The same number written differently (0803…, +234803…, 234803…) is one number,
  // so profiles holding it are likely the same person. They are offered for merging,
  // never merged on their own.
  const byPhone = new Map();
  for (const customer of customers) {
    if (customer.category === 'Archived') continue;
    const key = phoneKey(customer.phone);
    if (key) byPhone.set(key, [...(byPhone.get(key) || []), customer]);
  }
  const phoneDuplicates = [...byPhone.entries()]
    .filter(([, rows]) => rows.length > 1)
    .map(([phone, rows]) => ({
      phone,
      customers: rows.map((customer) => ({ ...summarise(customer), shopifyLinked: Boolean(customer.shopifyCustomerId), storeCreditBalance: Number(customer.storeCreditBalance) || 0 })),
    }));

  res.json({
    success: true,
    data: { duplicates, phoneDuplicates, missingEmail: missingEmail.map(summarise) },
  });
}));

// Two profiles of one person become one. The one kept takes over everything the other
// held: its invoices, Shopify orders, store credit, measurements and any Shopify link;
// anything the kept profile already has is left as it is. The other is archived, not
// deleted, and notes who it was merged into. Only profiles whose phone numbers are the
// same number (in any of its written forms) can be merged, so two different people are
// never joined by a slip.
router.post('/customers/merge', requireRole('owner', 'admin'), asyncHandler(async (req, res) => {
  const keepId = String(req.body?.keepId || '');
  const mergeId = String(req.body?.mergeId || '');
  if (!keepId || !mergeId) return res.status(400).json({ success: false, message: 'Say which profile to keep and which to merge into it.' });
  if (keepId === mergeId) return res.status(400).json({ success: false, message: 'A profile cannot be merged into itself.' });

  const result = await db.sequelize.transaction(async (transaction) => {
    const keep = await Customer.findByPk(keepId, { transaction, lock: transaction.LOCK.UPDATE });
    const gone = await Customer.findByPk(mergeId, { transaction, lock: transaction.LOCK.UPDATE });
    if (!keep || !gone) return { status: 404, message: 'Customer not found' };
    if (keep.category === 'Archived' || gone.category === 'Archived') return { status: 409, message: 'An archived profile cannot be merged.' };
    if (!samePhone(keep.phone, gone.phone)) {
      return { status: 409, message: 'These two profiles do not have the same phone number, so they are not merged.' };
    }

    const movedInvoices = await Invoice.update({ customerId: keep.id }, { where: { customerId: gone.id }, transaction });
    const goneEmail = normalisedEmail(gone.email);
    const sentMoved = await SentInvoice.update({ customerId: keep.id }, {
      where: {
        [Op.or]: [
          { customerId: gone.id },
          ...(goneEmail ? [{ customerId: null, [Op.and]: [db.sequelize.where(db.sequelize.fn('lower', db.sequelize.col('customerEmail')), goneEmail)] }] : []),
        ],
      },
      transaction,
    });
    const shopifyMoved = await ShopifyOrder.update({ customerId: keep.id }, { where: { customerId: gone.id }, transaction });

    // The kept profile's own details stand; blanks are filled from the other.
    const fill = {};
    if (!keep.email && gone.email) fill.email = gone.email;
    const goneShopify = gone.shopifyCustomerId;
    if (!keep.shopifyCustomerId && goneShopify) fill.shopifyCustomerId = goneShopify;
    const credit = (Number(keep.storeCreditBalance) || 0) + (Number(gone.storeCreditBalance) || 0);
    const keptMeasurements = keep.measurements || {};
    const goneMeasurements = gone.measurements || {};
    const mergedMeasurements = { ...goneMeasurements, ...keptMeasurements, profile: { ...(goneMeasurements.profile || {}), ...(keptMeasurements.profile || {}) } };

    // The other profile gives up what must be unique before the kept one takes it.
    await gone.update({
      category: 'Archived',
      shopifyCustomerId: null,
      storeCreditBalance: 0,
      measurements: { ...goneMeasurements, profile: { ...(goneMeasurements.profile || {}), status: 'Archived', mergedInto: keep.id, mergedAt: new Date().toISOString(), mergedBy: req.staff?.displayName || '' } },
    }, { transaction });
    await keep.update({ ...fill, storeCreditBalance: credit, measurements: mergedMeasurements }, { transaction });

    return {
      status: 200,
      keep,
      gone,
      moved: { invoices: movedInvoices[0] || 0, sentInvoices: sentMoved[0] || 0, shopifyOrders: shopifyMoved[0] || 0 },
    };
  });

  if (result.status !== 200) return res.status(result.status).json({ success: false, message: result.message });
  await notifyRoles(['owner', 'admin'], `${result.gone.fullName}'s profile was merged into ${result.keep.fullName}'s.`, { event: 'customer_merged', customerId: result.keep.id });
  res.json({ success: true, data: { customer: result.keep, mergedFrom: result.gone.id, moved: result.moved } });
}));

router.post('/customers', asyncHandler(async (req, res) => {
  const { fullName, phone, email, category = 'New', measurements = {}, preferredStore } = req.body;

  if (!fullName || !phone) {
    return res.status(400).json({
      success: false,
      message: 'fullName and phone are required',
    });
  }
  const invalidPhone = phoneProblem(phone);
  if (invalidPhone) return res.status(400).json({ success: false, message: invalidPhone });
  // Email reaches the invoice and the tracking link to them, so it's worth
  // having — but a store manager taking a phone order shouldn't be blocked
  // from creating the customer over it. Other screens (Measurements, for
  // one) already ask for it later, when it's actually needed.
  const hasEmail = Boolean(normalisedEmail(email));
  if (hasEmail && !EMAIL_PATTERN.test(normalisedEmail(email))) {
    return res.status(400).json({ success: false, message: 'Please enter a valid email address' });
  }

  if (hasEmail) {
    const clash = await findCustomerByEmail(email);
    if (clash) {
      return res.status(409).json({ success: false, message: `${clash.fullName} already uses ${clash.email}` });
    }
  }

  const existingPhone = await findCustomerByPhone(phone);
  if (existingPhone) {
    return res.status(409).json({ success: false, message: `${existingPhone.fullName} already uses ${phone}` });
  }

  // A Store Manager creates records on behalf of their assigned shop. Derive
  // that location from the authenticated account rather than trusting a form
  // field (or leaving it blank). Owner/Admin-created profiles may still carry
  // an explicitly selected preferred store.
  const assignedStore = req.staff?.role === 'store_manager' && !['all', 'production'].includes(req.staff.store)
    ? storeShortLabel(req.staff.store)
    : String(preferredStore || measurements?.profile?.preferredStore || '').trim();
  const storedMeasurements = {
    ...(measurements && typeof measurements === 'object' ? measurements : {}),
    ...(assignedStore ? {
      profile: {
        ...(measurements?.profile || {}),
        preferredStore: assignedStore,
      },
    } : {}),
  };

  const customer = await Customer.create({
    fullName,
    phone,
    email: hasEmail ? String(email).trim() : null,
    category,
    measurements: storedMeasurements,
    origin: 'platform',
    portalToken: crypto.randomBytes(32).toString('hex'),
  });

  res.status(201).json({
    success: true,
    data: {
      customer: {
        ...customer.get({ plain: true }),
        stores: assignedStore ? [assignedStore] : [],
      },
    },
  });
}));

router.get('/customers', asyncHandler(async (req, res) => {
  // Archiving used to set the category and nothing else, so the customer came
  // straight back on the next load and the button looked broken.
  const includeArchived = String(req.query.includeArchived || '') === 'true';
  const customerRecords = await Customer.findAll({
    where: includeArchived ? {} : { category: { [Op.ne]: 'Archived' } },
    order: [['createdAt', 'DESC']],
  });
  const customerIds = customerRecords.map((customer) => customer.id);
  const [sentInvoices, shopifyOrderRecords] = await Promise.all([
    // Only what the customer figures are worked out from. The whole record carries
    // every style photograph and receipt on the order, and reading 500 of them
    // took most of the time this page needed.
    SentInvoice.findAll({
      attributes: ['id', 'createdAt', 'store', 'customerId', 'customerName', 'customerEmail', 'customerPhone', 'total',
        [db.sequelize.literal(`CASE WHEN jsonb_typeof("SentInvoice"."payload"->'orderSheet') IS DISTINCT FROM 'object' THEN '{}'::jsonb
          ELSE jsonb_build_object('orderSheet', jsonb_build_object('measurements', "SentInvoice"."payload"->'orderSheet'->'measurements')) END`), 'payload']],
      order: [['createdAt', 'DESC']],
      limit: 500,
    }),
    customerIds.length
      ? ShopifyOrder.findAll({
        where: { customerId: { [Op.in]: customerIds } },
        order: [['placedAt', 'DESC']],
      })
      : [],
  ]);
  const shopifyOrdersByCustomerId = new Map();
  shopifyOrderRecords.forEach((order) => {
    const list = shopifyOrdersByCustomerId.get(order.customerId) || [];
    list.push({
      orderNumber: order.orderNumber,
      total: Number(order.total || 0),
      currency: order.currency,
      financialStatus: order.financialStatus,
      fulfillmentStatus: order.fulfillmentStatus,
      placedAt: order.placedAt,
      shopifyAdminUrl: order.shopifyAdminUrl,
    });
    shopifyOrdersByCustomerId.set(order.customerId, list);
  });
  const profiles = [];
  const phoneIndex = new Map();
  const emailIndex = new Map();
  const idIndex = new Map();

  customerRecords.forEach((customer) => {
    const profile = {
      id: customer.id,
      fullName: customer.fullName,
      phone: customer.phone || '',
      email: customer.email || '',
      category: customer.category || 'New',
      storeCreditBalance: Number(customer.storeCreditBalance || 0),
      measurementsAdded: Boolean(customer.measurements && Object.keys(customer.measurements).some((key) => key !== 'profile')),
      // Website and the pipeline status ride here with the rest of the profile,
      // which is a JSON block rather than columns — so a new field needs no
      // migration to reach an environment.
      ...(customer.measurements?.profile || {}),
      measurements: customer.measurements || {},
      createdAt: customer.createdAt,
      updatedAt: customer.updatedAt,
      shopifyLinked: Boolean(customer.shopifyCustomerId),
      origin: customer.origin || null,
      invoices: [],
    };
    profiles.push(profile);
    const phone = phoneKey(customer.phone);
    const email = String(customer.email || '').trim().toLowerCase();
    if (phone) phoneIndex.set(phone, profile);
    if (email) emailIndex.set(email, profile);
    idIndex.set(customer.id, profile);
  });

  sentInvoices.forEach((invoice) => {
    const phone = phoneKey(invoice.customerPhone);
    const email = String(invoice.customerEmail || '').trim().toLowerCase();
    // An invoice that knows its real customer is matched by that id alone —
    // never by phone/email. A phone number freed by archiving a customer can
    // be reused by someone else entirely; matching by the string would
    // attach the archived customer's old invoices (and their "has
    // measurements" signal) onto whoever owns that number now. Older rows
    // with no recorded customerId fall back to the phone/email match, same
    // as before.
    let profile = invoice.customerId
      ? (idIndex.get(invoice.customerId) || null)
      : ((phone && phoneIndex.get(phone)) || (email && emailIndex.get(email)) || null);

    if (!profile) {
      profile = {
        id: `sent-${invoice.id}`,
        fullName: invoice.customerName,
        phone: invoice.customerPhone || '',
        email: invoice.customerEmail || '',
        category: 'New',
        storeCreditBalance: 0,
        measurementsAdded: Boolean(invoice.payload?.orderSheet?.measurements),
        createdAt: invoice.createdAt,
        invoices: [],
      };
      profiles.push(profile);
      // Only indexed for further phone/email matching when this invoice
      // itself had no known customerId — a synthetic profile standing in
      // for a specific (if unresolved) customerId must not attract some
      // other, unrelated invoice that merely shares the same phone string.
      if (!invoice.customerId) {
        if (phone) phoneIndex.set(phone, profile);
        if (email) emailIndex.set(email, profile);
      }
    }

    profile.invoices.push(invoice);
    if (!profile.phone && invoice.customerPhone) profile.phone = invoice.customerPhone;
    if (!profile.email && invoice.customerEmail) profile.email = invoice.customerEmail;
    if (!profile.measurementsAdded && invoice.payload?.orderSheet?.measurements) profile.measurementsAdded = true;
  });

  const twelveMonthsAgo = new Date();
  twelveMonthsAgo.setFullYear(twelveMonthsAgo.getFullYear() - 1);
  const customers = profiles.map((profile) => {
    const recentInvoices = profile.invoices.filter((invoice) => new Date(invoice.createdAt) >= twelveMonthsAgo);
    const lastInvoice = profile.invoices[0];
    return {
      // Notes, date of birth, occupation, address and the rest of the editable
      // profile are stored under measurements.profile. They were saved but
      // never returned, so every edit looked like it had been lost on reload.
      // `measurements` is stripped from the spread because body measurements
      // live at the top level; an early build nested a copy in here too.
      ...(({ measurements: _nested, ...rest }) => rest)(profile.measurements?.profile || {}),
      id: profile.id,
      shopifyOrders: shopifyOrdersByCustomerId.get(profile.id) || [],
      fullName: profile.fullName,
      phone: profile.phone,
      email: profile.email,
      category: profile.category === 'New' && profile.invoices.length > 1 ? 'Returning' : profile.category,
      storeCreditBalance: profile.storeCreditBalance,
      measurementsAdded: profile.measurementsAdded,
      // Body measurements, without the profile block they sit beside.
      measurements: Object.fromEntries(
        Object.entries(profile.measurements || {}).filter(([key]) => key !== 'profile')
      ),
      // Where this customer exists. On the platform (RTW) unless the Shopify sync
      // created them and nothing has happened to them here; in Shopify if linked
      // to a Shopify customer or holding Shopify orders. The sync links a
      // customer by phone, then email, so someone in both shows as 'both'.
      source: (() => {
        const inShopify = Boolean(profile.shopifyLinked) || (shopifyOrdersByCustomerId.get(profile.id) || []).length > 0;
        const onPlatform = profile.origin !== 'shopify' || profile.invoices.length > 0;
        if (inShopify && onPlatform) return 'both';
        return inShopify ? 'shopify' : 'rtw';
      })(),
      totalOrders: profile.invoices.length,
      confirmedOrders: profile.invoices.filter((invoice) => Boolean(invoice.payload?.orderSheet)).length,
      twelveMonthSpend: recentInvoices.reduce((sum, invoice) => sum + Number(invoice.total || 0), 0),
      lifetimeSpend: profile.invoices.reduce((sum, invoice) => sum + Number(invoice.total || 0), 0),
      lastOrderAt: lastInvoice?.createdAt || null,
      // The last time anything happened on this customer at all — an order, or
      // a change to their own record. Derived rather than typed in, so it
      // cannot go stale the way a hand-kept date does.
      lastActivityAt: [lastInvoice?.createdAt, profile.updatedAt]
        .filter(Boolean)
        .sort((first, second) => new Date(second) - new Date(first))[0] || profile.createdAt,
      // A profile can exist before its first invoice. Keep its originating /
      // preferred store visible, then add any stores it has ordered from.
      stores: [...new Set([
        profile.measurements?.profile?.preferredStore,
        ...profile.invoices.map((invoice) => storeShortLabel(invoice.store)),
      ].filter(Boolean))],
      createdAt: profile.createdAt,
    };
  }).sort((first, second) => new Date(second.lastOrderAt || second.createdAt) - new Date(first.lastOrderAt || first.createdAt));

  res.json({ success: true, data: { customers } });
}));

router.patch('/customers/:id', asyncHandler(async (req, res) => {
  if (String(req.params.id).startsWith('sent-')) {
    return res.status(409).json({ success: false, message: 'Create a customer profile before editing an invoice-only customer.' });
  }
  const customer = await Customer.findByPk(req.params.id);
  if (!customer) return res.status(404).json({ success: false, message: 'Customer not found' });
  const {
    fullName, phone, email, customerType, category, storeCreditBalance,
    measurements: bodyMeasurements, ...profile
  } = req.body;
  if (!String(fullName || '').trim() || !String(phone || '').trim()) {
    return res.status(400).json({ success: false, message: 'Full name and phone number are required.' });
  }
  const invalidPhone = phoneProblem(phone);
  if (invalidPhone) return res.status(400).json({ success: false, message: invalidPhone });
  // Email is optional here too, matching customer creation — Measurements and
  // other screens must be able to save a profile that never collected one.
  const hasEmail = Boolean(normalisedEmail(email));
  if (hasEmail && !EMAIL_PATTERN.test(normalisedEmail(email))) {
    return res.status(400).json({ success: false, message: 'Please enter a valid email address' });
  }

  if (hasEmail) {
    const clash = await findCustomerByEmail(email, customer.id);
    if (clash) {
      return res.status(409).json({ success: false, message: `${clash.fullName} already uses ${clash.email}` });
    }
  }

  const phoneClash = await findCustomerByPhone(phone, customer.id);
  if (phoneClash) {
    return res.status(409).json({ success: false, message: `${phoneClash.fullName} already uses ${phone}` });
  }

  const existingMeasurements = customer.measurements || {};

  // Body measurements are stored at the top level, beside the profile block,
  // and blanks are dropped — an empty string is not a measurement, and keeping
  // them made "has measurements" true for a customer nobody had measured.
  const takenMeasurements = bodyMeasurements && typeof bodyMeasurements === 'object'
    ? Object.fromEntries(Object.entries(bodyMeasurements).filter(([, value]) => String(value ?? '').trim()))
    : null;

  // An elite tag turns on an automatic discount on every invoice the customer is
  // sent, so only an Owner or Admin may give or take it away. A store manager
  // saving the profile keeps whatever tier is already there.
  const requestedCategory = customerType || category;
  const isElite = (value) => /elite/i.test(String(value || ''));
  const mayTagElite = ['owner', 'admin'].includes(req.staff?.role);
  if (!mayTagElite && requestedCategory && isElite(requestedCategory) !== isElite(customer.category)) {
    return res.status(403).json({
      success: false,
      message: 'Only an Owner or Admin can change a customer\'s elite membership',
    });
  }

  // Status is where a customer sits with the shop — Contact, Potential, Paying,
  // Lost, Active, Periodic — and no longer has anything to do with archiving.
  // Archiving is the Archive button's job, and only that.
  const nextCategory = requestedCategory || customer.category;

  await customer.update({
    fullName: String(fullName).trim(),
    phone: String(phone).trim(),
    email: hasEmail ? String(email).trim() : null,
    category: nextCategory,
    storeCreditBalance: storeCreditBalance ?? customer.storeCreditBalance,
    measurements: {
      ...existingMeasurements,
      ...(takenMeasurements || {}),
      // Merged, not replaced: a partial save — notes on their own, say — was
      // wiping every other profile field the customer had.
      profile: { ...(existingMeasurements.profile || {}), ...profile },
    },
  });
  await notifyRoles(['owner', 'admin'], `${customer.fullName}'s customer profile was updated.`, { event: 'customer_updated', customerId: customer.id });
  res.json({ success: true, data: { customer } });
}));

// One tap on the customer's profile gives them a new portal link. Every tracking
// link they were sent stops working at once (a link that was passed on, or sent to
// the wrong person, is dead), and the new one opens the same orders. Each of the
// customer's invoices gets a fresh token, so any link in an old invoice PDF
// or message no longer opens anything.
router.post('/customers/:id/regenerate-link', requireRole('store_manager', 'owner', 'admin'), asyncHandler(async (req, res) => {
  const customer = await Customer.findByPk(req.params.id);
  if (!customer) return res.status(404).json({ success: false, message: 'Customer not found' });
  const invoices = await SentInvoice.findAll({
    // The customer's own invoices, plus older ones recorded against nobody under this
    // phone number. An invoice that belongs to a different customer is never touched.
    where: { [Op.or]: [{ customerId: customer.id }, ...(customer.phone ? [{ customerId: null, customerPhone: customer.phone }] : [])] },
    order: [['createdAt', 'DESC']],
  });
  if (req.staff.role === 'store_manager' && req.staff.store !== 'all'
    && invoices.some((invoice) => normalizeStoreKey(invoice.store) !== normalizeStoreKey(req.staff.store))) {
    return res.status(403).json({ success: false, message: 'This customer has orders at another store' });
  }
  if (!invoices.length) {
    return res.status(409).json({ success: false, message: 'This customer has no orders yet, so there is no link to renew' });
  }
  const links = [];
  for (const invoice of invoices) {
    const token = trackingToken();
    const url = trackingUrlForToken(token);
    const payload = invoice.payload || {};
    await invoice.update({
      payload: {
        ...payload,
        trackingToken: token,
        trackingUrl: url,
        ...(payload.orderSheet ? { orderSheet: { ...payload.orderSheet, trackingToken: token, trackingUrl: url } } : {}),
        linkRenewedAt: new Date().toISOString(),
        linkRenewedBy: req.staff.displayName,
      },
    });
    links.push({ invoiceNumber: invoice.invoiceNumber, trackingUrl: url });
  }
  await notifyRoles(['owner', 'admin'],
    `${req.staff.displayName} renewed the portal link for ${customer.fullName}.`,
    { event: 'customer_updated', customerId: customer.id });
  res.json({
    success: true,
    message: 'A new link was made. The old ones no longer work.',
    data: { portalUrl: (links.find((link) => invoices.find((invoice) => invoice.invoiceNumber === link.invoiceNumber)?.customerId === customer.id) || links[0]).trackingUrl, links },
  });
}));

router.delete('/customers/:id', asyncHandler(async (req, res) => {
  // Archiving takes a customer off every list. The button is only shown to the
  // Owner, and the server holds the same line.
  if (req.staff?.role !== 'owner') {
    return res.status(403).json({ success: false, message: 'Only the Owner can archive a customer profile.' });
  }
  if (String(req.params.id).startsWith('sent-')) return res.status(409).json({ success: false, message: 'Invoice-only customers cannot be archived.' });
  const customer = await Customer.findByPk(req.params.id);
  if (!customer) return res.status(404).json({ success: false, message: 'Customer not found' });
  const measurements = customer.measurements || {};
  await customer.update({ category: 'Archived', measurements: { ...measurements, profile: { ...(measurements.profile || {}), status: 'Archived' } } });
  await notifyRoles(['owner', 'admin'], `${customer.fullName}'s customer profile was archived.`, { event: 'customer_archived', customerId: customer.id });
  res.json({ success: true, data: { customer } });
}));

router.post('/invoices', asyncHandler(async (req, res) => {
  const {
    customerId,
    createdById,
    store,
    subtotal = 0,
    discountAmount = 0,
    storeCreditApplied = 0,
  } = req.body;

  if (!customerId || !createdById || !store) {
    return res.status(400).json({
      success: false,
      message: 'customerId, createdById, and store are required',
    });
  }

  const totalAmount = Number(subtotal) - Number(discountAmount) - Number(storeCreditApplied);
  const invoice = await Invoice.create({
    customerId,
    createdById,
    store,
    subtotal,
    discountAmount,
    storeCreditApplied,
    totalAmount: Math.max(totalAmount, 0),
    invoiceNumber: invoiceNumber(),
  });

  res.status(201).json({ success: true, data: { invoice } });
}));

// Manual discounts. A discount the Store Manager types in is not final until an
// Owner or Admin approves it. The invoice carries a `discountApproval` record
// (Pending, Approved or Rejected) with a signature of the discount it covers, so
// changing the discount afterwards puts the invoice back to Pending. While it is
// not Approved the invoice cannot be emailed, and any document drawn from it is
// watermarked. Owners and Admins raising their own discount approve it as they
// enter it.
const manualDiscountOf = (payload = {}) => {
  // Only what was typed counts: the percentage for a percentage, the figure for a
  // naira amount. The other number is derived from it and can differ by a kobo
  // of rounding between where the invoice was raised and where it was edited.
  const typed = (mode, percent, amount) => (mode === 'amount' || (!Number(percent || 0) && Number(amount || 0) > 0) ? ['amount', Math.round(Number(amount || 0) * 100) / 100] : ['percent', Math.round(Number(percent || 0) * 10000) / 10000]);
  const lines = (Array.isArray(payload.items) ? payload.items : []).map((item) => typed(item.discountMode === 'amount' ? 'amount' : 'percent', item.discountPercent, item.discountAmount));
  const invoice = typed(payload.invoiceDiscountMode === 'amount' ? 'amount' : 'percent', payload.invoiceDiscountPercent, payload.invoiceDiscountAmount);
  const present = lines.some(([, value]) => value > 0) || invoice[1] > 0;
  return { present, signature: JSON.stringify({ lines, invoice }) };
};

const mayApproveDiscount = (staff) => ['owner', 'admin'].includes(staff?.role);

// What the invoice's discount record should read after the discount was entered or
// changed by `staff`. `previous` is the record it had before, if any.
const discountApprovalAfterEntry = (payload, staff, previous) => {
  const { present, signature } = manualDiscountOf(payload);
  if (!present) return null;
  // Same discount as the record already covers: it keeps whatever was decided.
  if (previous && previous.signature === signature) return previous;
  const at = new Date().toISOString();
  if (mayApproveDiscount(staff)) {
    return { status: 'Approved', signature, requestedBy: staff.displayName, requestedAt: at, decidedBy: staff.displayName, decidedAt: at };
  }
  return { status: 'Pending', signature, requestedBy: staff?.displayName || 'Store Manager', requestedAt: at };
};

const discountBlocksInvoice = (payload = {}) => {
  const record = payload.discountApproval;
  return !!record && record.status !== 'Approved';
};

const DISCOUNT_BLOCKED_MESSAGE = 'This invoice has a discount that is waiting for an Owner or Admin to approve it, so it cannot be downloaded or shared yet.';
const DISCOUNT_REJECTED_MESSAGE = 'The discount on this invoice was rejected, so it cannot be approved for payment until the discount is corrected and approved.';
// Payment review and invoice approval wait for the discount decision. Nobody skips it:
// not Accounts, and not an Owner or Admin approving the payment before the discount.
const discountHoldsApproval = (payload) => {
  if (!discountBlocksInvoice(payload)) return null;
  return payload.discountApproval?.status === 'Rejected' ? DISCOUNT_REJECTED_MESSAGE : DISCOUNT_BLOCKED_MESSAGE.replace('cannot be downloaded or shared yet', 'cannot be approved for payment yet');
};

router.post('/invoices/html-preview', asyncHandler(async (req, res) => {
  const payload = buildInvoiceHtmlPayload(req.body);
  // Whether this document is for an invoice whose discount is not approved: the
  // saved invoice's own record when it exists, otherwise what this person's entry
  // of the discount would be.
  const saved = req.body.invoiceNumber
    ? await SentInvoice.findOne({ where: { invoiceNumber: String(req.body.invoiceNumber) }, attributes: ['payload'] })
    : null;
  // Always worked out from what is being drawn: a saved invoice keeps its record while the
  // discount is unchanged, and a changed or new one is judged as it would be if entered now.
  const record = discountApprovalAfterEntry(payload, req.staff, saved?.payload?.discountApproval);
  payload.discountPending = !!record && record.status !== 'Approved';
  const zeroTotal = invoiceComesToNothing(payload);
  if (zeroTotal) payload.paymentStatus = 'fully_paid';
  const paymentStatus = normalisedPaymentStatus(payload.paymentStatus);
  const validPaymentMethods = ['transfer', 'card', 'pos', 'check', 'cash'];
  if (!zeroTotal && paymentStatus !== 'unpaid' && !validPaymentMethods.includes(req.body.paymentMethod)) {
    return res.status(400).json({
      success: false,
      message: 'Select a payment method for a partially or fully paid invoice',
    });
  }

  const html = createTwifInvoiceHtml(payload);
  res.type('html').send(html);
}));

const tailorHasDepartmentWork = (staff, orderSheet = {}) => {
  if (orderSheet?.archivedAt) return false;
  const staffDepartments = tailorDepartmentsOf(staff);
  if (staff?.role !== 'tailor' || !staff.displayName || !staffDepartments.length) return false;
  const items = Array.isArray(orderSheet.items) ? orderSheet.items : [];
  if (items.length) {
    return items.some((item) => (
      Array.isArray(item.tailors) && item.tailors.includes(staff.displayName)
      && Array.isArray(item.departments) && item.departments.some((department) => staffDepartments.includes(department))
    ));
  }
  const assigned = (Array.isArray(orderSheet.tailors) && orderSheet.tailors.includes(staff.displayName))
    || orderSheet.tailor === staff.displayName;
  const departments = Array.isArray(orderSheet.departments) ? orderSheet.departments : [];
  return assigned && (!departments.length || departments.some((department) => staffDepartments.includes(department)));
};

// Only the archive routes may set or clear these. Anything a client sends under
// these names on a generic save or create is dropped, so archiving cannot be
// done (or undone) by a store manager editing their own order sheet, and the
// Owner/Admin-only rule and the "not while a tailor is working it" check hold.
const ARCHIVE_FIELDS = ['archivedAt', 'archivedByName', 'orderSheetArchivedAt'];
const withoutArchiveFields = (fields) => Object.fromEntries(
  Object.entries(fields && typeof fields === 'object' ? fields : {}).filter(([key]) => !ARCHIVE_FIELDS.includes(key))
);

// An archived order sheet stays on file but is hidden from every list, the
// Production board and a tailor's tasks, as if it were not there. Archiving
// never deletes it, so it can be restored.
const hideArchivedSheet = (formatted) => (formatted.orderSheet?.archivedAt
  ? { ...formatted, orderSheet: null, orderSheetArchivedAt: formatted.orderSheet.archivedAt }
  : formatted);

const invoiceForStaff = (invoice, staff) => {
  const formatted = hideArchivedSheet(formatSentInvoice(invoice));
  if (staff?.role !== 'tailor' || !Array.isArray(formatted.orderSheet?.items)) return formatted;
  const staffDepartments = tailorDepartmentsOf(staff);
  const keptIndexes = formatted.orderSheet.items
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => (
      Array.isArray(item.tailors) && item.tailors.includes(staff.displayName)
      && Array.isArray(item.departments) && item.departments.some((department) => staffDepartments.includes(department))
    ));
  if (!keptIndexes.length) return formatted;
  return {
    ...formatted,
    items: keptIndexes.map(({ index }) => formatted.items[index]).filter(Boolean),
    orderSheet: {
      ...formatted.orderSheet,
      // Each garment keeps the place it has on the whole order: the pictures are asked for by that
      // place, and without it the tailor's second garment would be shown the order's second picture.
      items: keptIndexes.map(({ item, index }) => ({ ...item, orderPosition: index })),
    },
  };
};

// Invoices a list returns. It was 100, and an account holding exactly that many
// silently lost every older invoice — unpaid ones included — from its lists and
// counts, while a store with fewer still saw them all.
const INVOICE_LIST_LIMIT = 1000;

// A payment receipt is a photograph kept inside the invoice record, and the list
// never sends it (it reports only the name, type and size). Reading every one of
// them out of the database just to throw them away made the lists slow, and the
// more invoices a list holds the slower it got. The query leaves the picture out
// instead. Rows read this way are for listing only: anything that saves a row
// must read it again in full first, or the pictures would be saved over.
// Style pictures are the same: each is left out of the list and marked
// `hasImage`, and the screen that shows one asks for them on their own
// (GET /invoices/sent/:invoiceNumber/style-images). They were most of what a list
// weighed. Saving a list's copy back cannot lose them: see keepStoredStyleImages.
const withoutImage = (alias) => `CASE WHEN jsonb_typeof(${alias}) = 'object' THEN (${alias} - 'dataUrl') || jsonb_build_object('hasImage', ${alias} ? 'dataUrl') ELSE ${alias} END`;
const withoutImages = (list) => `COALESCE((SELECT jsonb_agg(${withoutImage('im')}) FROM jsonb_array_elements(${list}) im), '[]'::jsonb)`;
const LIST_ATTRIBUTES = {
  exclude: ['payload'],
  include: [[db.sequelize.literal(`(SELECT p3 FROM (SELECT "SentInvoice"."payload" AS p0) s0,
    LATERAL (SELECT CASE WHEN jsonb_typeof(p0->'paymentEvidence') = 'array'
      THEN jsonb_set(p0, '{paymentEvidence}', COALESCE((
        SELECT jsonb_agg(CASE WHEN jsonb_typeof(e) = 'object' THEN e - 'dataUrl' ELSE e END)
        FROM jsonb_array_elements(p0->'paymentEvidence') e), '[]'::jsonb))
      ELSE p0 END AS p1) s1,
    LATERAL (SELECT CASE WHEN jsonb_typeof(p1->'orderSheet'->'items') = 'array'
      THEN jsonb_set(p1, '{orderSheet,items}', COALESCE((
        SELECT jsonb_agg(CASE WHEN jsonb_typeof(i->'styleImages') = 'array'
          THEN jsonb_set(i, '{styleImages}', ${withoutImages("i->'styleImages'")}) ELSE i END)
        FROM jsonb_array_elements(p1->'orderSheet'->'items') i), '[]'::jsonb))
      ELSE p1 END AS p2) s2,
    LATERAL (SELECT CASE WHEN jsonb_typeof(p2->'orderSheet'->'styleImages') = 'array'
      THEN jsonb_set(p2, '{orderSheet,styleImages}', ${withoutImages("p2->'orderSheet'->'styleImages'")})
      ELSE p2 END AS p3) s3)`), 'payload']],
};

// The pictures of one order, apart from the list: by garment, in order, with the
// pictures on the sheet itself. Who may see the order is who may see it listed.
router.get('/invoices/sent/:invoiceNumber/style-images', asyncHandler(async (req, res) => {
  const invoice = await SentInvoice.findOne({ where: { invoiceNumber: req.params.invoiceNumber } });
  if (!invoice) return res.status(404).json({ success: false, message: 'Invoice not found' });
  const scopedToOwnStore = req.staff?.role === 'store_manager' && req.staff.store && req.staff.store !== 'all';
  if (scopedToOwnStore && invoice.store !== req.staff.store) return res.status(404).json({ success: false, message: 'Invoice not found' });
  const sheet = invoice.payload?.orderSheet || {};
  if (req.staff?.role === 'tailor' && !tailorHasDepartmentWork(req.staff, sheet)) return res.status(404).json({ success: false, message: 'Invoice not found' });
  if (invoice.payload?.archivedAt && !['owner', 'admin'].includes(req.staff?.role)) return res.status(404).json({ success: false, message: 'Invoice not found' });
  const pictures = (list) => (Array.isArray(list) ? list : []);
  res.json({ success: true, data: {
    sheet: pictures(sheet.styleImages),
    items: pictures(sheet.items).map((item) => pictures(item?.styleImages)),
  } });
}));

// A copy of an order taken from a list has its pictures marked, not included. A
// save sent back with them still marked keeps the ones already stored, so
// nothing a screen did not load can be saved over.
const keepStoredStyleImages = (incoming, stored) => {
  const restore = (list, from) => (Array.isArray(list)
    ? list.map((image, index) => {
      if (!image || typeof image !== 'object' || image.dataUrl || !image.hasImage) return image;
      const kept = Array.isArray(from) ? from[index] : null;
      return kept?.dataUrl ? kept : null;
    })
    : list);
  if (!incoming || typeof incoming !== 'object') return incoming;
  const next = { ...incoming };
  if (Array.isArray(next.styleImages)) next.styleImages = restore(next.styleImages, stored?.styleImages);
  if (Array.isArray(next.items)) {
    next.items = next.items.map((item, index) => (item && Array.isArray(item.styleImages)
      ? { ...item, styleImages: restore(item.styleImages, stored?.items?.[index]?.styleImages) }
      : item));
  }
  return next;
};

router.get('/invoices/sent', asyncHandler(async (req, res) => {
  await refreshStaffRoles();
  // A store manager assigned to a specific store sees only that store's
  // invoices; 'all' (and every other role) is unrestricted. Customers are
  // deliberately left unscoped elsewhere — only invoices/order sheets are.
  const scopedToOwnStore = req.staff?.role === 'store_manager' && req.staff.store && req.staff.store !== 'all';
  // Archived invoices are left out of every list. The Owner and Admin can ask
  // for the archived ones alone (?archived=true) to look at or restore them.
  const wantsArchived = String(req.query.archived || '') === 'true' && ['owner', 'admin'].includes(req.staff?.role);
  const where = {
    ...(scopedToOwnStore ? { store: req.staff.store } : {}),
    [Op.and]: [db.sequelize.literal(wantsArchived
      ? `("SentInvoice"."payload"->>'archivedAt') IS NOT NULL`
      : `("SentInvoice"."payload"->>'archivedAt') IS NULL`)],
  };
  let rows;
  // The production board is built from every order that has an order sheet, not
  // from the latest hundred invoices. Owner, Admin and the Production Manager are
  // all given the same complete set, so they see the same jobs and the same
  // counts whatever order those invoices are ranked in elsewhere.
  const wantsProductionJobs = String(req.query.production || '') === 'true'
    && ['owner', 'admin', 'production_manager', 'inventory_manager', 'tailor'].includes(req.staff?.role);
  if (wantsProductionJobs) {
    // A tailor is given every job their name is on, however old, and no one else's:
    // the latest hundred invoices of the whole business left their older finished
    // work off their pages.
    const theirsOnly = req.staff?.role === 'tailor'
      ? [db.sequelize.literal(`strpos(("SentInvoice"."payload"->'orderSheet')::text, ${db.sequelize.escape(JSON.stringify(String(req.staff.displayName || '')))}) > 0`)]
      : [];
    rows = await SentInvoice.findAll({
      where: {
        ...where,
        [Op.and]: [
          ...where[Op.and],
          db.sequelize.literal(`("SentInvoice"."payload"->'orderSheet'->>'status') IS NOT NULL`),
          ...theirsOnly,
        ],
      },
      attributes: LIST_ATTRIBUTES,
      order: [['updatedAt', 'DESC'], ['createdAt', 'DESC']],
      limit: 2000,
    });
  // The people who raise, oversee and account for invoices see them ranked by
  // payment activity. Production roles keep the row's own last-saved order, which
  // is what their job lists follow.
  } else if (['accounts', 'store_manager', 'admin', 'owner'].includes(req.staff?.role)) {
    // Ranked by payment activity, not by the row's updatedAt, which an order
    // sheet or production change also moves. The database cannot
    // order by that, so the payment stamps alone are read (small, with no
    // images), ranked here, and only the top 100 loaded in full.
    const stampAttributes = ['id', 'createdAt', 'updatedAt', [db.sequelize.literal(`jsonb_build_object(
        'paymentUpdatedAt', "SentInvoice"."payload"->'paymentUpdatedAt',
        'clarifiedAt', "SentInvoice"."payload"->'clarifiedAt',
        'accountApprovedAt', "SentInvoice"."payload"->'accountApprovedAt',
        'paymentHistory', (SELECT jsonb_agg(jsonb_build_object('recordedAt', e->'recordedAt', 'reviewedAt', e->'reviewedAt', 'clarifiedAt', e->'clarifiedAt'))
          FROM jsonb_array_elements(CASE WHEN jsonb_typeof("SentInvoice"."payload"->'paymentHistory') = 'array' THEN "SentInvoice"."payload"->'paymentHistory' ELSE '[]'::jsonb END) e))`), 'stamps']];
    const rankTop = (stamps) => stamps
      .map((row) => ({ id: row.id, at: paymentActivityAt(row.createdAt, row.stamps || {}).getTime(), created: new Date(row.createdAt).getTime() }))
      .sort((a, b) => (b.at - a.at) || (b.created - a.created));

    // An invoice's last payment activity can never be later than the moment its
    // row was last saved, so the most recently saved few hundred hold the top
    // 100 unless the 100th of them is no later than where that few hundred stops.
    // Only then is every invoice's record read, as it always was.
    const CANDIDATES = INVOICE_LIST_LIMIT + 200;
    const recent = await SentInvoice.findAll({
      where,
      attributes: stampAttributes,
      order: [['updatedAt', 'DESC'], ['createdAt', 'DESC']],
      limit: CANDIDATES,
      raw: true,
    });
    let ranked = rankTop(recent);
    const everyInvoiceSeen = recent.length < CANDIDATES;
    const cutoff = recent.length ? new Date(recent[recent.length - 1].updatedAt).getTime() : 0;
    if (!everyInvoiceSeen && !(ranked[INVOICE_LIST_LIMIT - 1] && ranked[INVOICE_LIST_LIMIT - 1].at > cutoff)) {
      ranked = rankTop(await SentInvoice.findAll({ where, attributes: stampAttributes, raw: true }));
    }
    const rankedIds = ranked.slice(0, INVOICE_LIST_LIMIT).map((row) => row.id);
    const full = await SentInvoice.findAll({ where: { id: rankedIds }, attributes: LIST_ATTRIBUTES });
    const position = new Map(rankedIds.map((id, index) => [id, index]));
    rows = full.sort((a, b) => position.get(a.id) - position.get(b.id));
  } else {
    rows = await SentInvoice.findAll({
      where,
      // Most recently updated first, so the 100 returned are the 100 most recently
      // touched — an old invoice that just had a payment must not fall off the list.
      order: [['updatedAt', 'DESC'], ['createdAt', 'DESC']],
      attributes: LIST_ATTRIBUTES,
      // Production, inventory and tailor accounts read their jobs from the
      // production list; this one only has to stay light for them.
      limit: 100,
    });
  }
  // Orders left reading "Assigned" after their tailor was taken off (before
  // unassigning moved them back) are put right as they are listed, so the
  // store can edit them again.
  const nobodyAssigned = (sheet) => {
    const named = (value) => value && value !== 'Unassigned';
    return !named(sheet.tailor)
      && !(Array.isArray(sheet.tailors) && sheet.tailors.length)
      && !(Array.isArray(sheet.items) && sheet.items.some((item) => Array.isArray(item.tailors) && item.tailors.length));
  };
  for (const row of rows) {
    const sheet = row.payload?.orderSheet;
    if (sheet?.status === 'Assigned' && nobodyAssigned(sheet)) {
      // Read again in full: the listed row has no receipt photographs, and
      // saving it would overwrite them.
      const whole = await SentInvoice.findByPk(row.id);
      if (whole) {
        await whole.update({ payload: { ...whole.payload, orderSheet: { ...whole.payload?.orderSheet, status: 'Order Sheet Confirmed' } } });
        row.payload = { ...row.payload, orderSheet: { ...sheet, status: 'Order Sheet Confirmed' } };
      }
    }
  }
  const invoices = req.staff?.role === 'tailor'
    ? rows.filter((invoice) => tailorHasDepartmentWork(req.staff, invoice.payload?.orderSheet))
    : rows;

  res.json({
    success: true,
    data: {
      invoices: invoices.map((invoice) => invoiceForStaff(invoice, req.staff)),
    },
  });
}));

// A direct lookup by invoice number, for the invoice an action (a
// notification, an "Edit" link from elsewhere) names specifically — not
// every invoice fits in the 100 most recent that /invoices/sent returns, and
// an older one must still be reachable rather than silently disappearing.
router.get('/invoices/sent/:invoiceNumber', asyncHandler(async (req, res) => {
  await refreshStaffRoles();
  const invoice = await SentInvoice.findOne({ where: { invoiceNumber: req.params.invoiceNumber } });
  if (!invoice) return res.status(404).json({ success: false, message: 'Invoice not found' });

  const scopedToOwnStore = req.staff?.role === 'store_manager' && req.staff.store && req.staff.store !== 'all';
  if (scopedToOwnStore && invoice.store !== req.staff.store) {
    return res.status(404).json({ success: false, message: 'Invoice not found' });
  }
  if (req.staff?.role === 'tailor' && !tailorHasDepartmentWork(req.staff, invoice.payload?.orderSheet)) {
    return res.status(404).json({ success: false, message: 'Invoice not found' });
  }
  if (invoice.payload?.archivedAt && !['owner', 'admin'].includes(req.staff?.role)) {
    return res.status(404).json({ success: false, message: 'Invoice not found' });
  }

  res.json({ success: true, data: { invoice: invoiceForStaff(invoice, req.staff) } });
}));

router.post('/invoices/send-email', asyncHandler(async (req, res) => {
  const { recipientEmail, skipEmail } = req.body;

  // "Save" raises the invoice — the record Accounts, Production and the
  // Invoices list all depend on — without attempting delivery at all. A
  // customer with no email on file, or a mail provider that's down, used to
  // mean the invoice couldn't be created at all.
  if (!skipEmail && !recipientEmail) {
    return res.status(400).json({
      success: false,
      message: 'recipientEmail is required',
    });
  }

  // A new invoice never takes a number that is already in use: saving over it
  // replaced the other customer's invoice.
  let invoiceBody = req.body;
  if (!req.body.invoiceNumber || await numberBelongsToSomeoneElse(String(req.body.invoiceNumber), req.body.customer || {})) {
    invoiceBody = { ...req.body, invoiceNumber: await unusedInvoiceNumber() };
  }
  const payload = buildInvoiceHtmlPayload(invoiceBody);
  const zeroTotal = invoiceComesToNothing(payload);
  if (zeroTotal) payload.paymentStatus = 'fully_paid';
  const paymentStatus = normalisedPaymentStatus(payload.paymentStatus);
  const validPaymentMethods = ['transfer', 'card', 'pos', 'check', 'cash'];
  if (!zeroTotal && paymentStatus !== 'unpaid' && !validPaymentMethods.includes(req.body.paymentMethod)) {
    return res.status(400).json({
      success: false,
      message: 'Select a payment method for a partially or fully paid invoice',
    });
  }
  if (req.staff?.role === 'store_manager' && req.staff.store !== 'all' && normalizeStoreKey(payload.store) !== req.staff.store) {
    return res.status(403).json({ success: false, message: 'You may only create invoices for your assigned store' });
  }
  if (!payload.customer?.name && !payload.customer?.fullName) {
    return res.status(400).json({
      success: false,
      message: 'customer.name is required',
    });
  }

  if (!String(payload.customer?.phone || '').trim()) {
    return res.status(400).json({
      success: false,
      message: 'customer.phone is required',
    });
  }
  const invalidPhone = phoneProblem(payload.customer.phone);
  if (invalidPhone) return res.status(400).json({ success: false, message: invalidPhone });

  if (!payload.items.length) {
    return res.status(400).json({
      success: false,
      message: 'At least one invoice item is required',
    });
  }

  // A discount on the whole invoice cannot be larger than what is left once the
  // per-item discounts are taken off — the invoice never goes below nothing.
  const grossOfLines = payload.items.reduce((sum, item) => sum + (Number(item.rate ?? item.unitPrice ?? 0) * Number(item.quantity ?? item.qty ?? 1)), 0);
  const itemDiscountsOnLines = payload.items.reduce((sum, item) => {
    const gross = Number(item.rate ?? item.unitPrice ?? 0) * Number(item.quantity ?? item.qty ?? 1);
    const flat = Number(item.discountAmount ?? 0);
    const percent = Number(item.discountPercent ?? 0);
    return sum + (item.discountMode === 'amount' ? flat : (percent ? (gross * percent) / 100 : flat));
  }, 0);
  if (payload.invoiceDiscountAmount > Math.max(0, grossOfLines - itemDiscountsOnLines) + 0.01) {
    return res.status(400).json({ success: false, message: 'The invoice discount cannot be more than the invoice comes to' });
  }

  // A figure larger than the invoice is a mistake, not a credit.
  const payableTotal = Number(payload.balanceDue || 0);
  const requestedAmount = Number(req.body.amountReceived ?? payload.amountReceived ?? 0);
  if (Number.isFinite(requestedAmount) && requestedAmount < 0) {
    return res.status(400).json({ success: false, message: 'The amount received cannot be negative' });
  }
  if (Number.isFinite(requestedAmount) && requestedAmount > payableTotal) {
    return res.status(400).json({
      success: false,
      message: `That is more than the ${naira(payableTotal)} this invoice comes to`,
    });
  }
  // Fully paid with no figure typed means the whole invoice was handed over.
  // Without this the emailed invoice showed the full sum as still outstanding
  // under a "Fully Paid" badge.
  const amountAtCreation = Number.isFinite(requestedAmount) && requestedAmount > 0
    ? requestedAmount
    : (paymentStatus === 'fully_paid' ? payableTotal : 0);

  // One payload for the document, the plain-text alternative and the record, so
  // the three cannot disagree about what is still owed.
  payload.amountReceived = amountAtCreation;
  // Verified against the table rather than trusted as-is: a stale or
  // tampered id must not silently attach this invoice to the wrong customer.
  const customerRecord = payload.customer?.id
    ? await Customer.findByPk(payload.customer.id, { attributes: ['id', 'storeCreditBalance', 'category'] })
    : null;
  const customerId = customerRecord?.id || null;
  const requestedStoreCredit = Number(payload.storeCreditApplied || 0);

  // The total is worked out here from the lines, not taken from the form. A total
  // lower than the lines allow (after the typed discounts, the Elite discount a verified
  // Elite customer is owed, and store credit) would be a discount nobody approved.
  {
    const lines = payload.items.map((item) => {
      const gross = Number(item.rate ?? item.unitPrice ?? 0) * Number(item.quantity ?? item.qty ?? 1);
      const flat = Number(item.discountAmount ?? 0);
      const percent = Number(item.discountPercent ?? 0);
      const off = item.discountMode === 'amount' ? flat : (percent ? (gross * percent) / 100 : flat);
      return { gross, off: Math.min(Math.max(off, 0), gross) };
    });
    const afterLines = lines.reduce((sum, line) => sum + line.gross - line.off, 0);
    const invoiceOff = Math.min(Math.max(Number(payload.invoiceDiscountAmount || 0), 0), afterLines);
    const tiers = await readSetting(TIERS_KEY, DEFAULT_TIERS);
    const eliteTier = tiers.find((tier) => /elite/i.test(`${tier.name || ''} ${tier.id || ''}`));
    const eliteOwed = /elite/i.test(String(customerRecord?.category || '')) && eliteTier
      ? ((afterLines - invoiceOff) * Number(eliteTier.discountPercent || 0)) / 100 : 0;
    const floor = afterLines - invoiceOff - eliteOwed - Math.max(0, requestedStoreCredit);
    if (Number(payload.balanceDue || 0) < floor - 2 && !zeroTotal) {
      return res.status(400).json({
        success: false,
        message: 'The invoice total is lower than its items and approved discounts come to. Check the discounts and try again.',
      });
    }
  }
  if (!Number.isFinite(requestedStoreCredit) || requestedStoreCredit < 0) {
    return res.status(400).json({ success: false, message: 'Store credit must be a valid positive amount.' });
  }
  if (requestedStoreCredit > 0 && !customerRecord) {
    return res.status(409).json({ success: false, message: 'Select a registered customer before applying store credit.' });
  }

  const existingInvoice = await SentInvoice.findOne({ where: { invoiceNumber: payload.invoiceNumber } });
  // A new invoice that records any payment carries the receipt for it. The form
  // asks for one, but a form is only a request: a store manager whose browser
  // was still running an older copy of the page could save without it, so the
  // server holds the same line. A re-send of an invoice that already exists
  // keeps the receipts it has, and an invoice that owes nothing has no payment.
  if (!existingInvoice && !zeroTotal && (paymentStatus !== 'unpaid' || amountAtCreation > 0)
      && !payload.paymentEvidence.some((item) => item && safeImageDataUrl(item.dataUrl))) {
    return res.status(400).json({
      success: false,
      message: 'Attach a receipt screenshot or payment photo for the payment on this invoice.',
    });
  }
  const existingCredit = Number(existingInvoice?.payload?.storeCreditApplied || 0);
  if (existingInvoice && existingCredit !== requestedStoreCredit) {
    return res.status(409).json({ success: false, message: 'Store credit cannot be changed after an invoice has been created.' });
  }
  if (requestedStoreCredit > 0 && !existingInvoice) {
    const available = Number(customerRecord.storeCreditBalance || 0);
    if (requestedStoreCredit > available) {
      return res.status(409).json({
        success: false,
        message: available > 0
          ? `This customer only has ${naira(available)} in store credit.`
          : 'This customer has no store credit.',
      });
    }
    payload.storeCreditValidated = true;
    payload.storeCreditBalanceBefore = available;
  } else if (existingInvoice?.payload?.storeCreditValidated) {
    payload.storeCreditValidated = true;
    payload.storeCreditBalanceBefore = existingInvoice.payload.storeCreditBalanceBefore;
  }

  // The payments recorded against this invoice, kept one by one. A new invoice
  // starts with its initial payment. An invoice that already exists keeps what
  // it has: payments added since cannot be known to the form that is sending
  // this, and must not be folded into one figure or have their dates reset.
  const existingLedger = existingInvoice?.payload || {};
  const priorHistory = Array.isArray(existingLedger.paymentHistory) ? existingLedger.paymentHistory : [];
  const initialPayment = amountAtCreation > 0 ? {
    amount: amountAtCreation,
    method: payload.paymentMethod || 'Unspecified',
    note: 'Recorded when the invoice was raised',
    recordedBy: req.staff?.displayName || req.body.createdByName || 'Store Manager',
    recordedAt: new Date().toISOString(),
  } : null;
  let ledger;
  if (existingInvoice && priorHistory.length > 1) {
    ledger = { paid: Number(existingLedger.paid ?? amountAtCreation), history: priorHistory, evidence: existingLedger.paymentEvidence };
  } else if (existingInvoice && priorHistory.length === 1 && Number(priorHistory[0].amount) === amountAtCreation) {
    ledger = { paid: amountAtCreation, history: priorHistory, evidence: undefined };
  } else if (existingInvoice && Number(existingLedger.paid || 0) > 0 && !priorHistory.length) {
    // Paid before individual payments were kept: no date is known, and none is
    // invented. The document lists it as one undated payment.
    ledger = { paid: amountAtCreation, history: [], evidence: undefined };
  } else {
    ledger = { paid: amountAtCreation, history: initialPayment ? [initialPayment] : [], evidence: undefined };
  }
  payload.amountReceived = ledger.paid;

  // `payments` is only for drawing a document; it is not part of the record.
  const { payments: _drawn, deliveryDate: _drawnDelivery, ...storablePayload } = payload;
  const html = createTwifInvoiceHtml({ ...payload, amountReceived: ledger.paid, payments: ledger.history });
  const invoiceRecord = {
    invoiceNumber: payload.invoiceNumber,
    store: normalizeStoreKey(payload.store),
    customerId,
    customerName: payload.customer.name || payload.customer.fullName,
    customerEmail: recipientEmail || payload.customer?.email || '',
    customerPhone: payload.customer.phone || null,
    // Taken from the signed-in session, not from the request body: it decides
    // who may edit the invoice later.
    createdByStaffId: req.staff?.id || null,
    createdByName: req.staff?.displayName || req.body.createdByName || 'Store Manager',
    total: Number(payload.balanceDue || 0),
    paymentStatus: normalisedPaymentStatus(payload.paymentStatus),
    emailStatus: 'failed',
    orderStatus: paymentStatusLabel(payload.paymentStatus),
    payload: {
      ...storablePayload,
      recipientEmail,
      accountApprovalStatus: 'Pending Accounts',
      // What the customer handed over as the invoice was raised. It used to be
      // possible to mark an invoice part paid and record no figure at all,
      // which left Accounts nothing to reconcile and production nothing to
      // gate on.
      paid: ledger.paid,
      ...(ledger.history.length ? { paymentHistory: ledger.history } : {}),
      ...(ledger.evidence ? { paymentEvidence: ledger.evidence } : {}),
    },
  };

  // Sending is also how an invoice is re-sent. The record above is built from
  // the form alone, and upserting it over an invoice that has moved on wiped
  // the order sheet, the archive flags and Accounts' decision (an approved
  // invoice went back to "Pending Accounts"; an archived sheet disappeared).
  // Once an invoice has an order sheet, a decision or an archive, a re-send may
  // change who it is emailed to and nothing else.
  const existingState = existingInvoice?.payload || {};
  const recordHasMovedOn = Boolean(existingInvoice && (
    existingState.orderSheet
    || existingState.archivedAt
    || (existingState.accountApprovalStatus && existingState.accountApprovalStatus !== 'Pending Accounts')
  ));
  // The store check at the top reads the store from the request body, which
  // says nothing about an invoice that already exists. Hold a re-send to the
  // same rules as reading or editing the stored invoice, so it cannot be used
  // to email out, or overwrite, another store's or an archived invoice.
  if (existingInvoice) {
    const staffRole = req.staff?.role;
    // Tailors, production and inventory staff have no business re-sending an
    // invoice, and read it only through the job screens' own rules.
    if (!['owner', 'admin', 'store_manager', 'accounts'].includes(staffRole)) {
      return res.status(403).json({ success: false, message: 'You do not have permission to re-send invoices' });
    }
    const outsideOwnStore =staffRole === 'store_manager' && req.staff.store !== 'all'
      && normalizeStoreKey(existingInvoice.store) !== normalizeStoreKey(req.staff.store);
    const archivedForThem = existingState.archivedAt && !['owner', 'admin'].includes(staffRole);
    if (outsideOwnStore || archivedForThem) {
      return res.status(404).json({ success: false, message: 'Invoice not found' });
    }
    if (!recordHasMovedOn && !mayEditInvoice(req.staff, existingInvoice)) {
      return res.status(403).json({
        success: false,
        message: 'Only the person who raised this invoice, or an Owner or Admin, can change it',
      });
    }
  }
  let emailHtml = html;
  let emailText = plainTextInvoice({ ...payload, amountReceived: ledger.paid });
  if (recordHasMovedOn) {
    Object.assign(invoiceRecord, {
      store: existingInvoice.store,
      customerId: existingInvoice.customerId,
      customerName: existingInvoice.customerName,
      customerPhone: existingInvoice.customerPhone,
      createdByStaffId: existingInvoice.createdByStaffId,
      createdByName: existingInvoice.createdByName,
      total: existingInvoice.total,
      paymentStatus: existingInvoice.paymentStatus,
      orderStatus: existingInvoice.orderStatus,
      customerEmail: recipientEmail || existingInvoice.customerEmail,
      payload: { ...existingState, recipientEmail: recipientEmail || existingState.recipientEmail },
    });
    // Drawn from what is on file, so a payment added since is on the document.
    const onFile = { ...invoiceRecord.payload, amountReceived: invoiceRecord.payload.paid ?? invoiceRecord.payload.amountReceived ?? 0 };
    emailHtml = createTwifInvoiceHtml({ ...onFile, deliveryDate: onFile.orderSheet?.delivery || '', payments: invoiceRecord.payload.paymentHistory });
    emailText = plainTextInvoice(onFile);
  }

  // A manual discount waits for an Owner or Admin. An invoice that has moved on
  // keeps the record it has; a new or still-open one is checked against what was
  // typed, and a changed discount puts it back to Pending.
  const priorDiscount = existingState.discountApproval;
  const discountRecord = recordHasMovedOn ? priorDiscount : discountApprovalAfterEntry(payload, req.staff, priorDiscount);
  if (discountRecord) invoiceRecord.payload = { ...invoiceRecord.payload, discountApproval: discountRecord };
  else delete invoiceRecord.payload.discountApproval;
  const discountBlocked = discountBlocksInvoice(invoiceRecord.payload);
  if (discountBlocked && existingInvoice && recordHasMovedOn) {
    return res.status(409).json({ success: false, message: DISCOUNT_BLOCKED_MESSAGE });
  }
  const discountNewlyPending = discountRecord?.status === 'Pending'
    && (!priorDiscount || priorDiscount.status !== 'Pending' || priorDiscount.signature !== discountRecord.signature);

  // Reserve the customer's credit and persist the invoice together. This is
  // atomic, so two invoices cannot spend the same balance and a failed invoice
  // save cannot consume credit without leaving a record behind.
  await db.sequelize.transaction(async (transaction) => {
    if (requestedStoreCredit > 0 && !existingInvoice) {
      const lockedCustomer = await Customer.findByPk(customerId, {
        attributes: ['id', 'storeCreditBalance'],
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      const available = Number(lockedCustomer?.storeCreditBalance || 0);
      if (!lockedCustomer || requestedStoreCredit > available) {
        const error = new Error(available > 0
          ? `This customer only has ${naira(available)} in store credit.`
          : 'This customer has no store credit.');
        error.status = 409;
        throw error;
      }
      await lockedCustomer.update({ storeCreditBalance: available - requestedStoreCredit }, { transaction });
    }
    await SentInvoice.upsert(invoiceRecord, { transaction });
  });
  if (!existingInvoice) {
    await notifyRoles(
      ['accounts'],
      `${payload.invoiceNumber} for ${invoiceRecord.customerName} is waiting for Accounts review.`,
      { invoiceNumber: payload.invoiceNumber, event: 'invoice_created' }
    );
  }
  if (discountNewlyPending) {
    await notifyRoles(
      ['owner', 'admin'],
      `Discount approval required on ${invoiceRecord.customerName} invoice.`,
      { invoiceNumber: payload.invoiceNumber, event: 'discount_approval_required' }
    );
  }

  if (skipEmail || !recipientEmail || discountBlocked) {
    const savedInvoice = await SentInvoice.findOne({ where: { invoiceNumber: payload.invoiceNumber } });
    return res.status(201).json({
      success: true,
      message: discountBlocked ? (skipEmail || !recipientEmail ? 'Invoice saved. It is waiting for the discount to be approved.' : `Invoice saved, but not emailed. ${DISCOUNT_BLOCKED_MESSAGE}`) : 'Invoice saved',
      data: {
        invoiceNumber: payload.invoiceNumber,
        discountPending: discountBlocked,
        sentInvoice: formatSentInvoice(savedInvoice),
      },
    });
  }

  const result = await sendEmail({
    to: recipientEmail,
    subject: `Invoice ${payload.invoiceNumber} from The Way It Fits`,
    html: emailHtml,
    text: emailText,
  });

  if (!result.success) {
    // The invoice itself is already saved, so hand it back: the screen can then
    // list it and offer a resend instead of leaving the user to guess.
    const savedInvoice = await SentInvoice.findOne({ where: { invoiceNumber: payload.invoiceNumber } });
    return res.status(502).json({
      success: false,
      message: 'Invoice saved, but the email could not be sent',
      error: result.error,
      data: savedInvoice ? { invoiceNumber: payload.invoiceNumber, sentInvoice: formatSentInvoice(savedInvoice) } : undefined,
    });
  }

  await SentInvoice.upsert({
    ...invoiceRecord,
    emailStatus: 'sent',
    messageId: result.messageId,
  });

  const sentInvoice = await SentInvoice.findOne({
    where: { invoiceNumber: payload.invoiceNumber },
  });

  return res.json({
    success: true,
    message: 'Invoice email sent',
    data: {
      invoiceNumber: payload.invoiceNumber,
      recipientEmail,
      messageId: result.messageId,
      sentInvoice: formatSentInvoice(sentInvoice),
    },
  });
}));

router.patch('/invoices/:invoiceNumber/account-approval', requireRole('accounts', 'owner', 'admin'), asyncHandler(async (req, res) => {
  const { status = 'Approved', note = '' } = req.body;
  if (!['Approved', 'Flagged', 'Rejected', 'Pending Accounts'].includes(status)) {
    return res.status(400).json({ success: false, message: 'Status must be Approved, Flagged, Rejected, or Pending Accounts.' });
  }
  const invoice = await SentInvoice.findOne({
    where: { invoiceNumber: req.params.invoiceNumber },
  });

  if (!invoice) {
    return res.status(404).json({
      success: false,
      message: 'Invoice not found',
    });
  }
  const payload = invoice.payload || {};

  if (status === 'Approved') {
    const held = discountHoldsApproval(payload);
    if (held) return res.status(409).json({ success: false, message: held });
  }

  // Older clients could type any store-credit figure without proving the
  // customer owned it. Never let Accounts approve one of those invoices: new
  // invoices receive this marker only after the balance is checked and
  // reserved atomically during creation.
  if (status === 'Approved' && Number(payload.storeCreditApplied || 0) > 0 && !payload.storeCreditValidated) {
    return res.status(409).json({
      success: false,
      message: 'The store credit on this invoice was not verified against the customer. Correct the invoice before approving it.',
    });
  }

  if (status === 'Approved' && payload.accountApprovalStatus === 'Approved') {
    return res.status(409).json({ success: false, message: 'This invoice has already been approved' });
  }

  // Taking back an approval is the same weight as deciding it in the first
  // place — Accounts made the call, but only an Owner or Admin can undo it,
  // same as a partial payment under the release threshold.
  if (status === 'Pending Accounts' && payload.accountApprovalStatus === 'Approved' && !['owner', 'admin'].includes(req.staff?.role)) {
    return res.status(403).json({
      success: false,
      message: 'Only an Owner or Admin can withdraw an approval already given',
    });
  }

  // Approving releases an invoice toward production, so the money has to be
  // there first. Measured against the same threshold, read from the same
  // setting, that Production itself checks — so the two gates can't fall out
  // of sync the way they did for INV59655 (approved while still Unpaid).
  if (status === 'Approved' && effectivePaymentStatus(invoice) !== 'fully_paid') {
    const settings = await readSetting(SETTINGS_KEY, {});
    const releasePercent = Number(settings.paymentReleasePercent ?? DEFAULT_SETTINGS.paymentReleasePercent);
    const payable = Math.max(0, Number(invoice.total || 0));
    const received = Number(payload.paid || 0);
    const percent = payable > 0 ? (received / payable) * 100 : 0;
    if (received <= 0) {
      return res.status(409).json({
        success: false,
        message: `This invoice is unpaid — record a payment before it can be approved`,
      });
    }
    // A partial payment under the threshold is a judgement call that belongs
    // to the Owner or Admin, not to Accounts.
    if (percent < releasePercent && !['owner', 'admin'].includes(req.staff?.role)) {
      return res.status(403).json({
        success: false,
        message: `Only ${Math.floor(percent)}% of this invoice has been paid — a partial payment under ${releasePercent}% can only be approved by an Admin or Owner`,
      });
    }
  }

  const accountApprovalStatus = status;
  // A reversal — re-approving an invoice that was previously rejected — is a
  // decision worth its own record, not just a silent status flip, so it's
  // called out explicitly in both the stored note and the notification.
  const isReversal = accountApprovalStatus === 'Approved' && payload.accountApprovalStatus === 'Rejected';
  const decidedBy = req.staff?.displayName || 'Accounts';
  const storedNote = isReversal
    ? `${decidedBy} reversed the earlier rejection and approved this invoice.${note ? ` ${note}` : ''}`
    : note;

  await invoice.update({
    payload: {
      ...payload,
      accountApprovalStatus,
      accountApprovalNote: storedNote,
      paymentUpdatedAt: new Date().toISOString(),
      accountApprovedAt: accountApprovalStatus === 'Approved' ? new Date().toISOString() : null,
      // Who decided, so the invoice's timeline can say more than that it
      // happened.
      accountApprovedBy: accountApprovalStatus === 'Approved' ? decidedBy : null,
    },
  });

  const refreshedInvoice = await SentInvoice.findOne({
    where: { invoiceNumber: req.params.invoiceNumber },
  });

  const approvalActionLabel = isReversal
    ? `re-approved by ${decidedBy} after being rejected`
    : accountApprovalStatus === 'Pending Accounts'
      ? 'sent back to Pending Accounts'
      : `${accountApprovalStatus.toLowerCase()} by ${decidedBy}`;
  await notifyRoles(
    ['store_manager'],
    `${invoice.invoiceNumber} for ${invoice.customerName} was ${approvalActionLabel}.`,
    {
      invoiceNumber: invoice.invoiceNumber,
      event: 'account_approval',
      title: `Invoice ${approvalActionLabel}`,
    }
  );
  if (accountApprovalStatus === 'Approved' && payload.orderSheet) {
    await notifyRoles(
      ['production_manager'],
      `${invoice.invoiceNumber} for ${invoice.customerName} is approved and ready for Production.`,
      { invoiceNumber: invoice.invoiceNumber, event: 'production_ready' }
    );
  }

  res.json({
    success: true,
    data: {
      invoice: formatSentInvoice(refreshedInvoice),
    },
  });
}));

// Each payment recorded after the invoice was raised is reviewed on its own.
// Accounts approve it or flag it for clarification; neither touches the
// invoice's own review or any other payment on the invoice.
const findPayment = (invoice, paymentId) => {
  const history = Array.isArray(invoice.payload?.paymentHistory) ? invoice.payload.paymentHistory : [];
  const index = history.findIndex((entry) => entry && entry.id === paymentId);
  return { history, index, entry: index >= 0 ? history[index] : null };
};

router.patch('/invoices/:invoiceNumber/payments/:paymentId/review', requireRole('accounts', 'owner', 'admin'), asyncHandler(async (req, res) => {
  const status = String(req.body?.status || '');
  const note = String(req.body?.note || '').trim().slice(0, 2000);
  if (!['Approved', 'Flagged'].includes(status)) {
    return res.status(400).json({ success: false, message: 'A payment can be Approved or Flagged for clarification.' });
  }
  const invoice = await SentInvoice.findOne({ where: { invoiceNumber: req.params.invoiceNumber } });
  if (!invoice) return res.status(404).json({ success: false, message: 'Invoice not found' });
  const { history, index, entry } = findPayment(invoice, req.params.paymentId);
  if (!entry || !entry.reviewStatus) {
    return res.status(404).json({ success: false, message: 'That payment is not waiting for review' });
  }
  if (status === 'Approved') {
    const held = discountHoldsApproval(invoice.payload || {});
    if (held) return res.status(409).json({ success: false, message: held });
  }
  if (entry.reviewStatus === 'Approved') {
    return res.status(409).json({ success: false, message: 'This payment has already been approved' });
  }
  if (entry.reviewStatus === status && status === 'Flagged') {
    return res.status(409).json({ success: false, message: 'This payment is already flagged for clarification' });
  }
  const decidedBy = req.staff?.displayName || 'Accounts';
  const when = new Date().toISOString();
  const updatedEntry = {
    ...entry,
    reviewStatus: status,
    reviewNote: note,
    reviewedBy: decidedBy,
    reviewedAt: when,
  };
  const nextHistory = history.map((item, position) => (position === index ? updatedEntry : item));
  await invoice.update({ payload: { ...invoice.payload, paymentHistory: nextHistory, paymentUpdatedAt: new Date().toISOString() } });

  const refreshed = await SentInvoice.findOne({ where: { invoiceNumber: req.params.invoiceNumber } });
  const verb = status === 'Approved' ? 'approved' : 'flagged for clarification';
  await notifyRoles(
    ['store_manager'],
    `The ${naira(entry.amount)} payment on ${invoice.invoiceNumber} for ${invoice.customerName} was ${verb} by ${decidedBy}.${status === 'Flagged' && note ? ` ${note}` : ''}`,
    { invoiceNumber: invoice.invoiceNumber, event: 'payment_review', paymentId: entry.id, title: `Payment ${verb}` },
  );
  res.json({ success: true, data: { invoice: formatSentInvoice(refreshed) } });
}));

// The store manager's answer to a flagged payment. It returns the payment to
// Accounts' queue, the same way a clarified invoice returns.
router.patch('/invoices/:invoiceNumber/payments/:paymentId/clarify', requireRole('store_manager', 'owner', 'admin'), asyncHandler(async (req, res) => {
  const clarification = String(req.body?.clarification || '').trim().slice(0, 2000);
  if (!clarification) {
    return res.status(400).json({ success: false, message: 'Explain the clarification before returning this payment to Accounts.' });
  }
  const invoice = await SentInvoice.findOne({ where: { invoiceNumber: req.params.invoiceNumber } });
  if (!invoice) return res.status(404).json({ success: false, message: 'Invoice not found' });
  if (req.staff.role === 'store_manager' && invoice.createdByStaffId !== req.staff.id) {
    return res.status(403).json({ success: false, message: 'You may only clarify payments on invoices you raised' });
  }
  const { history, index, entry } = findPayment(invoice, req.params.paymentId);
  if (!entry || entry.reviewStatus !== 'Flagged') {
    return res.status(409).json({ success: false, message: 'That payment is not waiting for a clarification' });
  }
  const updatedEntry = {
    ...entry,
    reviewStatus: 'Pending Accounts',
    clarification,
    clarificationImages: cleanClarificationImages(req.body?.clarificationImages),
    clarifiedBy: req.staff.displayName,
    clarifiedAt: new Date().toISOString(),
  };
  const nextHistory = history.map((item, position) => (position === index ? updatedEntry : item));
  await invoice.update({ payload: { ...invoice.payload, paymentHistory: nextHistory, paymentUpdatedAt: new Date().toISOString() } });

  const refreshed = await SentInvoice.findOne({ where: { invoiceNumber: req.params.invoiceNumber } });
  await notifyRoles(
    ['accounts'],
    `${req.staff.displayName} clarified the ${naira(entry.amount)} payment on ${invoice.invoiceNumber}. It is ready for review again.`,
    { invoiceNumber: invoice.invoiceNumber, event: 'payment_clarified', paymentId: entry.id },
  );
  res.json({ success: true, data: { invoice: formatSentInvoice(refreshed) } });
}));

// Recording what a customer actually handed over. An invoice carried a status —
// unpaid, part paid, fully paid — but no figure, so Accounts could not
// reconcile and every screen that wanted an amount had to invent one.
//
// The status follows the money rather than being set by hand: nothing received
// is unpaid, part of it is part paid, all of it is fully paid. That matters
// beyond bookkeeping, because an unpaid order is held out of production.
router.patch('/invoices/:invoiceNumber/payment', requireRole('accounts', 'owner', 'admin', 'store_manager'), asyncHandler(async (req, res) => {
  const invoice = await SentInvoice.findOne({ where: { invoiceNumber: req.params.invoiceNumber } });
  if (!invoice) return res.status(404).json({ success: false, message: 'Invoice not found' });

  // A store manager may update payments only on invoices they themselves
  // raised — the same rule already applied to editing an invoice's details.
  // Accounts, Owner and Admin can record a payment against any invoice.
  if (req.staff.role === 'store_manager' && invoice.createdByStaffId !== req.staff.id) {
    return res.status(403).json({ success: false, message: 'You may only record payments on invoices you raised' });
  }

  const amount = Number(req.body?.amountReceived);
  if (!Number.isFinite(amount)) {
    return res.status(400).json({ success: false, message: 'Enter the amount received as a number' });
  }
  if (amount < 0) {
    return res.status(400).json({ success: false, message: 'A payment cannot be a negative amount' });
  }
  if (amount === 0) {
    return res.status(400).json({ success: false, message: 'Enter an amount greater than zero' });
  }

  const payload = invoice.payload || {};
  // `invoice.total` is already net of the elite discount and store credit —
  // both are applied once, when the invoice is raised — so subtracting them
  // again here undercounted what was actually owed on any invoice carrying
  // either one.
  const payable = Math.max(0, Number(invoice.total || 0));
  // A payment adds to what has already come in; it does not replace it. Two
  // ₦20,000 payments against a ₦40,000 invoice used to leave the balance
  // reading as though only the second payment had ever happened.
  const alreadyPaid = Number(payload.paid || 0);
  const remaining = Math.max(0, payable - alreadyPaid);

  if (amount > remaining) {
    return res.status(400).json({
      success: false,
      message: `That is more than the ${naira(remaining)} still owed on this invoice`,
    });
  }

  // The day the money actually arrived, where the person recording it says so.
  // It cannot be in the future; left out, the day it is entered stands in.
  let paidOn = null;
  if (req.body?.paymentDate !== undefined && req.body?.paymentDate !== null && String(req.body.paymentDate).trim() !== '') {
    const typed = String(req.body.paymentDate).trim().slice(0, 10);
    const day = /^\d{4}-\d{2}-\d{2}$/.test(typed) ? new Date(`${typed}T12:00:00Z`) : null;
    if (!day || Number.isNaN(day.getTime())) {
      return res.status(400).json({ success: false, message: 'Enter the payment date as a valid date' });
    }
    if (typed > new Date().toISOString().slice(0, 10)) {
      return res.status(400).json({ success: false, message: 'The payment date cannot be in the future' });
    }
    paidOn = typed;
  }

  // Every payment goes to Accounts. Only a payment Accounts record themselves is already reviewed:
  // the Store Manager, Admin and Owner add payments, and the Accountant approves them.
  const isPaymentReviewer = req.staff.role === 'accounts';
  const totalPaid = alreadyPaid + amount;
  const paymentStatus = totalPaid <= 0 ? 'unpaid' : totalPaid >= payable ? 'fully_paid' : 'partial_paid';
  const method = String(req.body?.method || payload.paymentMethod || 'transfer');
  // Required on every payment, not just the first — a customer paying in
  // instalments has a receipt for each one, and a payment recorded with
  // nothing behind it left Accounts nowhere to check the figure against.
  const rawEvidence = Array.isArray(req.body?.paymentEvidence) ? req.body.paymentEvidence : [];
  // Every payment is its own record with its own review, so it is given an id
  // and the receipts attached to it are tagged with it.
  const paymentId = crypto.randomUUID();
  const newEvidence = rawEvidence
    .filter((item) => item && safeImageDataUrl(item.dataUrl))
    .map((item) => ({
      paymentId,
      name: String(item.name || 'Payment evidence').slice(0, 200),
      type: String(item.type || ''),
      size: Number(item.size || 0),
      dataUrl: item.dataUrl,
      uploadedAt: item.uploadedAt || new Date().toISOString(),
      note: item.note ? String(item.note).slice(0, 500) : '',
    }));

  if (amount > 0 && !newEvidence.length) {
    return res.status(400).json({
      success: false,
      message: 'Attach a receipt screenshot or payment photo before recording this payment',
    });
  }
  const existingEvidence = Array.isArray(payload.paymentEvidence) ? payload.paymentEvidence : [];
  const evidence = [...existingEvidence, ...newEvidence];

  // Each entry is kept, so how a balance was reached can be read back rather
  // than inferred from the total.
  const history = [
    ...(Array.isArray(payload.paymentHistory) ? payload.paymentHistory : []),
    {
      id: paymentId,
      amount,
      method,
      note: String(req.body?.note || '').trim() || null,
      hasEvidence: newEvidence.length > 0,
      evidenceCount: newEvidence.length,
      recordedBy: req.staff.displayName,
      recordedAt: new Date().toISOString(),
      ...(paidOn ? { paidOn } : {}),
      // Each payment waits for Accounts on its own, apart from the invoice's
      // own review and from every other payment. Accounts are the reviewers, so a
      // payment they record themselves is already reviewed. Payments from before this existed carry no status and are
      // covered by the invoice's decision.
      ...(amount > 0 ? (isPaymentReviewer ? {
        reviewStatus: 'Approved',
        reviewedBy: req.staff.displayName,
        reviewedAt: new Date().toISOString(),
      } : { reviewStatus: 'Pending Accounts' }) : {}),
    },
  ];

  await invoice.update({
    paymentStatus,
    payload: { ...payload, paid: totalPaid, paymentMethod: method, paymentHistory: history, paymentEvidence: evidence, paymentUpdatedAt: new Date().toISOString() },
  });

  const refreshed = await SentInvoice.findOne({ where: { invoiceNumber: req.params.invoiceNumber } });
  // Accounts are told as well, because the payment is waiting in their review
  // queue; the notification and the queue should always say the same thing.
  await notifyRoles(
    ['store_manager', 'owner', 'admin', 'accounts'],
    `${req.staff.displayName} recorded ${naira(amount)} against ${invoice.invoiceNumber}.`,
    { invoiceNumber: invoice.invoiceNumber, event: 'payment_recorded', paymentId },
  );

  res.json({ success: true, data: { invoice: formatSentInvoice(refreshed) } });
}));

// Correcting a payment that was recorded wrongly — an invoice marked Fully Paid that
// was not, or the other way round. Only an Owner or Admin may do it, and always with
// a reason. Nothing is erased: the payments already on the invoice stay in its
// history, and the correction is added to it as an entry of its own (a negative one
// when money is taken off) so the totals and revenue follow, together with who did it,
// when, the status before and after, and why.
router.patch('/invoices/:invoiceNumber/payment-correction', requireRole('owner', 'admin'), asyncHandler(async (req, res) => {
  const invoice = await SentInvoice.findOne({ where: { invoiceNumber: req.params.invoiceNumber } });
  if (!invoice) return res.status(404).json({ success: false, message: 'Invoice not found' });

  const target = String(req.body?.paymentStatus || '');
  if (!['unpaid', 'partial_paid', 'fully_paid'].includes(target)) {
    return res.status(400).json({ success: false, message: 'Choose Unpaid, Partially Paid or Fully Paid' });
  }
  const reason = String(req.body?.reason || '').trim().slice(0, 1000);
  if (reason.length < 5) {
    return res.status(400).json({ success: false, message: 'Say why the payment record is being corrected' });
  }

  const payload = invoice.payload || {};
  const payable = Math.max(0, Number(invoice.total || 0));
  const previousPaid = Math.max(0, Number(payload.paid ?? payload.amountPaid ?? payload.amountReceived ?? 0) || 0);
  const previousStatus = invoice.paymentStatus;

  let newPaid;
  if (target === 'unpaid') newPaid = 0;
  else if (target === 'fully_paid') newPaid = payable;
  else {
    newPaid = Number(req.body?.amountPaid);
    if (!Number.isFinite(newPaid) || newPaid <= 0 || newPaid >= payable) {
      return res.status(400).json({ success: false, message: `For Partially Paid, enter an amount above 0 and below ${naira(payable)}` });
    }
  }
  newPaid = roundMoney(newPaid);
  if (newPaid === roundMoney(previousPaid) && target === previousStatus) {
    return res.status(409).json({ success: false, message: 'The invoice already reads that way' });
  }

  const now = new Date().toISOString();
  const difference = roundMoney(newPaid - previousPaid);
  const by = req.staff?.displayName || 'Owner';
  const entryId = crypto.randomUUID();
  const correction = {
    id: entryId,
    at: now,
    by,
    byRole: req.staff?.role || '',
    previousStatus,
    newStatus: target,
    previousPaid,
    newPaid,
    reason,
  };
  const history = [
    ...(Array.isArray(payload.paymentHistory) ? payload.paymentHistory : []),
    // The amount is the change in money received, so the history still adds up to what was paid.
    ...(difference !== 0 ? [{
      id: entryId,
      amount: difference,
      method: 'correction',
      correction: true,
      note: `Payment record corrected from ${paymentStatusLabel(previousStatus)} to ${paymentStatusLabel(target)}: ${reason}`,
      recordedBy: by,
      recordedAt: now,
      reviewStatus: 'Approved',
      reviewedBy: by,
      reviewedAt: now,
    }] : []),
  ];
  await invoice.update({
    paymentStatus: target,
    ...(['Unpaid', 'Partial Paid', 'Fully Paid'].includes(invoice.orderStatus) ? { orderStatus: paymentStatusLabel(target) } : {}),
    payload: {
      ...payload,
      paid: newPaid,
      balanceDue: roundMoney(Math.max(0, payable - newPaid)),
      paymentHistory: history,
      paymentCorrections: [...(Array.isArray(payload.paymentCorrections) ? payload.paymentCorrections : []), correction],
      paymentUpdatedAt: now,
    },
  });

  const refreshed = await SentInvoice.findOne({ where: { invoiceNumber: req.params.invoiceNumber } });
  await notifyRoles(
    ['store_manager', 'owner', 'admin', 'accounts'],
    `${by} corrected ${invoice.invoiceNumber} from ${paymentStatusLabel(previousStatus)} to ${paymentStatusLabel(target)}. Reason: ${reason}`,
    { invoiceNumber: invoice.invoiceNumber, event: 'payment_recorded', title: 'Payment record corrected' },
  );
  res.json({ success: true, data: { invoice: formatSentInvoice(refreshed) } });
}));

router.get('/track/:token', asyncHandler(async (req, res) => {
  const invoice = await findSentInvoiceByTrackingToken(req.params.token);

  if (!invoice) {
    return res.status(404).json({
      success: false,
      message: 'Tracking link not found',
    });
  }

  const payload = invoice.payload || {};
  const items = Array.isArray(payload.items) ? payload.items : [];
  const firstItem = items[0] || null;
  const orderSheet = payload.orderSheet || {};
  const totalPieces = items.reduce((sum, line) => sum + Number(line.quantity || 1), 0);

  res.json({
    success: true,
    data: {
      tracking: {
        invoiceNumber: invoice.invoiceNumber,
        customer: invoice.customerName,
        store: storeShortLabel(invoice.store),
        item: orderSheet.item || firstItem?.description || '',
        items: items.map((line) => ({
          description: line.description || line.name || 'Custom order',
          quantity: Number(line.quantity || 1),
        })),
        pieces: Number(orderSheet.pieces || totalPieces || 1),
        deliveryDate: orderSheet.delivery || '',
        status: customerTrackingStatus(orderSheet.status),
        fabric: orderSheet.fabric || '',
        measurementsAdded: Boolean(orderSheet.measurements),
        designNotesAdded: Boolean(orderSheet.designNotes),
        styleImagesCount: Array.isArray(orderSheet.styleImages) ? orderSheet.styleImages.length : 0,
        lastUpdatedAt: orderSheet.updatedAt || invoice.updatedAt,
      },
    },
  });
}));

router.get('/track/:token/profile', asyncHandler(async (req, res) => {
  const sourceInvoice = await findSentInvoiceByTrackingToken(req.params.token);

  if (!sourceInvoice) {
    return res.status(404).json({
      success: false,
      message: 'Customer link not found',
    });
  }

  const invoices = await invoicesForCustomer(sourceInvoice);
  const identity = normalizedCustomerIdentity(sourceInvoice);
  // The customer whose store credit and measurements are shown. An invoice that
  // knows its customer uses that record alone. Otherwise the number must point at
  // exactly one active customer; if it is ambiguous, nothing is shown rather than
  // risk showing someone else's details.
  let customerRecord = null;
  if (sourceInvoice.customerId) {
    customerRecord = await Customer.findByPk(sourceInvoice.customerId, { attributes: ['id', 'fullName', 'phone', 'email', 'storeCreditBalance', 'measurements', 'category', 'createdAt'] });
  } else if (identity.phone) {
    const unique = await activeCustomerForPhone(identity.phone);
    customerRecord = unique ? await Customer.findByPk(unique.id, { attributes: ['id', 'fullName', 'phone', 'email', 'storeCreditBalance', 'measurements', 'category'] }) : null;
  } else if (identity.email) {
    customerRecord = await activeCustomerForEmail(sourceInvoice.customerEmail);
  }
  const invoiceHistory = invoices.map((invoice) => {
    const payload = invoice.payload || {};
    const items = Array.isArray(payload.items) ? payload.items : [];

    return {
      invoiceNumber: invoice.invoiceNumber,
      invoiceDate: payload.invoiceDate || invoice.createdAt,
      store: storeShortLabel(invoice.store),
      total: Number(invoice.total || 0),
      balanceDue: Number(payload.balanceDue || 0),
      paymentStatus: paymentStatusLabel(invoice.paymentStatus),
      orderStatus: customerTrackingStatus(payload.orderSheet?.status || invoice.orderStatus),
      deliveryDate: payload.orderSheet?.delivery || null,
      tailor: payload.orderSheet?.tailor || 'To be assigned',
      fabric: payload.orderSheet?.fabric || 'To be confirmed',
      styleImages: Array.isArray(payload.orderSheet?.styleImages) ? payload.orderSheet.styleImages : [],
      items: items.map((item) => ({
        description: item.description || item.name || 'Custom order',
        quantity: Number(item.quantity || 1),
      })),
    };
  });

  // Where the customer stands against the Elite criteria, all three of which must
  // be met: spend and confirmed orders over the last 12 months, and at least a
  // year as a customer. "Confirmed" is an order Accounts have approved.
  const tiers = await readSetting(TIERS_KEY, DEFAULT_TIERS);
  const eliteTier = tiers.find((tier) => /elite/i.test(`${tier.name || ''} ${tier.id || ''}`)) || DEFAULT_TIERS[3];
  const goals = {
    spend: Number(eliteTier.minSpend || 0),
    orders: Number(eliteTier.minOrders || 0),
    months: Number(eliteTier.minMonths || 0),
  };
  const yearAgo = new Date();
  yearAgo.setFullYear(yearAgo.getFullYear() - 1);
  const confirmed = invoices.filter((invoice) => (invoice.payload || {}).accountApprovalStatus === 'Approved' && new Date(invoice.createdAt) >= yearAgo);
  const firstSeen = [customerRecord?.createdAt, ...invoices.map((invoice) => invoice.createdAt)]
    .filter(Boolean).map((value) => new Date(value)).sort((a, b) => a - b)[0];
  const monthsAsCustomer = firstSeen
    ? Math.max(0, Math.floor((Date.now() - firstSeen.getTime()) / (30.4375 * 24 * 60 * 60 * 1000)))
    : 0;
  const progress = {
    spend: confirmed.reduce((sum, invoice) => sum + Number(invoice.total || 0), 0),
    orders: confirmed.length,
    months: monthsAsCustomer,
  };
  const isElite = /elite/i.test(String(customerRecord?.category || ''));
  const membership = {
    tier: customerRecord?.category || (invoices.length ? 'Active' : 'New'),
    isElite,
    goals,
    progress,
    memberSince: firstSeen ? firstSeen.toISOString() : null,
    qualifies: !isElite && progress.spend >= goals.spend && progress.orders >= goals.orders && progress.months >= goals.months,
    discountPercent: isElite ? Number(eliteTier.discountPercent || 0) : 0,
  };
  // Only an Elite member sees what each order came to; everyone else sees their
  // orders and where they stand, not the money on each one.
  const visibleHistory = isElite
    ? invoiceHistory
    : invoiceHistory.map(({ total: _total, balanceDue: _balanceDue, ...rest }) => rest);

  res.json({
    success: true,
    data: {
      profile: {
        // The order whose link the customer came from, so the profile can open on it.
        viewedInvoiceNumber: sourceInvoice.invoiceNumber,
        name: sourceInvoice.customerName,
        phone: sourceInvoice.customerPhone || '',
        email: sourceInvoice.customerEmail || '',
        totalOrders: invoiceHistory.length,
        totalSpend: invoiceHistory.reduce((sum, invoice) => sum + invoice.total, 0),
        membership,
        invoices: visibleHistory,
        measurements: customerRecord?.measurements || sourceInvoice.payload?.orderSheet?.measurements || {},
        customerDetails: customerRecord?.measurements?.profile || {},
        storeCreditBalance: Number(customerRecord?.storeCreditBalance || 0),
      },
    },
  });
}));

router.post('/tracking/order-sheet', asyncHandler(async (req, res) => {
  const { trackingToken: token, invoiceNumber: sentInvoiceNumber, orderSheet = {} } = req.body;
  SERVER_OWNED_SHEET_FIELDS.forEach((field) => { delete orderSheet[field]; });
  const invoice = token
    ? await findSentInvoiceByTrackingToken(token)
    : await SentInvoice.findOne({ where: { invoiceNumber: sentInvoiceNumber } });

  if (!invoice) {
    return res.status(404).json({
      success: false,
      message: 'Invoice tracking record not found',
    });
  }

  if (req.staff?.role === 'store_manager' && req.staff.store !== 'all' && invoice.store !== req.staff.store) {
    return res.status(403).json({ success: false, message: 'You may only create order sheets for your assigned store.' });
  }

  // One order sheet to an invoice. A second request used to overwrite the first
  // without a word; changing an existing sheet is the PATCH below. A sheet that
  // was removed (archived) leaves the invoice free for a new one.
  const existingSheet = invoice.payload?.orderSheet;
  if (existingSheet && !existingSheet.archivedAt && existingSheet.status) {
    return res.status(409).json({ success: false, message: `${invoice.invoiceNumber} already has an order sheet. Open that one to change it.` });
  }

  // The interface blocks this too, but a rule only the screen applies is a
  // suggestion: refuse an order sheet whose garments are missing a department
  // or any of that department's required details.
  if (Array.isArray(orderSheet.items) && orderSheet.items.length) {
    const incompleteDetails = departmentBlockReason(orderSheet);
    if (incompleteDetails) {
      return res.status(400).json({ success: false, message: `Complete the required department details: ${incompleteDetails}` });
    }
  }

  // The same for fabric: asking the Inventory Manager to provide it means
  // saying what is wanted, and the customer's own fabric is recorded with how
  // much of it they brought.
  const fabricProblem = fabricBlockReason(orderSheet);
  if (fabricProblem) return res.status(400).json({ success: false, message: fabricProblem });

  const payload = invoice.payload || {};
  const resolvedToken = payload.trackingToken || token || trackingTokenFromUrl(payload.trackingUrl) || trackingToken();
  const nextPayload = {
    ...payload,
    trackingToken: resolvedToken,
    trackingUrl: payload.trackingUrl || trackingUrlForToken(resolvedToken),
    orderSheet: {
      ...(payload.orderSheet?.archivedAt ? {} : (payload.orderSheet || {})),
      ...(await offloadStyleImages(withoutArchiveFields(orderSheet))),
      // An order sheet belongs to its invoice's store. Never trust a second
      // client-selected location that can disagree with the invoice record.
      store: storeShortLabel(invoice.store),
      // A new sheet cannot arrive already finished: Ready is reached through production.
      status: PRODUCTION_ASSIGNMENT_LOCKED_STATUSES.has(orderSheet.status)
        ? 'Order Sheet Confirmed'
        : orderSheet.status || payload.orderSheet?.status || 'Order Sheet Confirmed',
      // Kept from the first save, so lead time is measured from the day the
      // order could have been worked rather than the day the invoice was sent.
      createdAt: (!payload.orderSheet?.archivedAt && payload.orderSheet?.createdAt) || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
  };
  // Held at once if the fabric it asks for is not in stock.
  const heldSheet = await withFabricHold(nextPayload.orderSheet);
  if (heldSheet.fabricHold) nextPayload.orderSheet.fabricHold = heldSheet.fabricHold; else delete nextPayload.orderSheet.fabricHold;

  await invoice.update({
    payload: nextPayload,
    orderStatus: customerTrackingStatus(nextPayload.orderSheet.status),
  });

  // An order sheet raised without an invoice needs nobody's approval, so it is
  // not announced as waiting for Accounts.
  if (!payload.orderSheetOnly) {
    await notifyRoles(
      ['owner', 'admin', 'accounts'],
      `${invoice.invoiceNumber} has a new order sheet and is waiting for Accounts approval.`,
      { invoiceNumber: invoice.invoiceNumber, event: 'order_sheet_created' }
    );
  }
  await notifyRoles(
    ['production_manager'],
    `A new order sheet was released for ${invoice.customerName} (${invoice.invoiceNumber}).`,
    { invoiceNumber: invoice.invoiceNumber, event: 'order_sheet_released' }
  );

  res.json({
    success: true,
    data: {
      tracking: {
        trackingToken: resolvedToken,
        trackingUrl: nextPayload.trackingUrl,
        status: customerTrackingStatus(nextPayload.orderSheet.status),
      },
    },
  });
}));

// A job may only be worked once Accounts have approved the invoice, the
// customer has paid something, and the garment has measurements. Enforced here
// as well as on screen: a rule that only the interface applies is a suggestion.
const WORKING_STATUSES = ['Assigned', 'In Progress', 'Ready'];

// Names every item that's missing its department tag or has empty required
// fields for the department it's tagged with, so the block message tells
// staff exactly what to fix instead of just "something is missing."
const departmentBlockReason = (orderSheet) => {
  const items = Array.isArray(orderSheet.items) ? orderSheet.items : [];
  const problems = [];
  items.forEach((item, index) => {
    const label = item.item || `Item ${index + 1}`;
    // A garment can now carry more than one department. Older order sheets,
    // raised before that, still have a single `department` string instead —
    // both are checked the same way.
    const departmentKeys = Array.isArray(item.departments) && item.departments.length
      ? item.departments
      : (item.department ? [item.department] : []);
    if (!departmentKeys.length) {
      problems.push(`${label} has no department assigned`);
      return;
    }
    departmentKeys.forEach((departmentKey) => {
      const department = listDepartments().find((entry) => entry.key === departmentKey);
      const required = (department?.fields || []).filter((field) => field.required).map((field) => field.key);
      if (!required.length) return;
      // Namespaced per department once an item can carry several; a single
      // flat object on an older sheet that only ever had the one.
      const rawFields = item.departmentFields || {};
      const fields = (rawFields[departmentKey] && typeof rawFields[departmentKey] === 'object') ? rawFields[departmentKey] : rawFields;
      const missing = required.filter((key) => !String(fields[key] ?? '').trim());
      if (missing.length) {
        const departmentLabel = department?.name || departmentKey;
        const labels = Object.fromEntries((department?.fields || []).map((field) => [field.key, field.label]));
        problems.push(`${label} (${departmentLabel}) is missing: ${missing.map((key) => labels[key] || key).join(', ')}`);
      }
    });
  });
  return problems.length ? problems.join('; ') : null;
};

const fabricBlockReason = (orderSheet) => {
  const items = Array.isArray(orderSheet.items) ? orderSheet.items : [];
  const problems = [];
  items.forEach((item, index) => {
    const label = item.item || `Item ${index + 1}`;
    if (item.fabricRequirement && !String(item.fabricRequirement.details || '').trim()) {
      problems.push(`${label}: say what fabric the Inventory Manager should provide`);
    }
    const unmeasured = (Array.isArray(item.fabrics) ? item.fabrics : [])
      .some((entry) => entry?.clientSupplied && !entry.privateSupplied && !(Number(entry.quantity) > 0));
    if (unmeasured) problems.push(`${label}: enter the quantity of fabric the client is supplying`);
  });
  return problems.length ? problems.join('; ') : null;
};

const productionBlockReason = (invoice, orderSheet, releasePercent = 70) => {
  const payload = invoice.payload || {};
  if (payload.accountApprovalStatus !== 'Approved') return 'Accounts have not approved this invoice yet';

  // Approval alone is not enough: enough of the money has to be in. Measured
  // against what was actually recorded as received, not against the label on
  // the invoice, so "part paid" with nothing behind it does not open the gate.
  if (effectivePaymentStatus(invoice) !== 'fully_paid') {
    // invoice.total is already net of the elite discount and store credit —
    // subtracting them again here undercounted what was payable.
    const payable = Math.max(0, Number(invoice.total || 0));
    const received = Number(payload.paid || 0);
    const percent = payable > 0 ? (received / payable) * 100 : 0;
    if (percent < releasePercent) {
      return received > 0
        ? `Only ${Math.floor(percent)}% of this invoice has been paid — ${releasePercent}% is needed before production can start`
        : `This invoice is unpaid — ${releasePercent}% is needed before production can start`;
    }
  }

  const details = orderSheet.measurementDetails;
  const hasFigures = details && typeof details === 'object'
    && Object.values(details).some((value) => String(value ?? '').trim());
  if (!hasFigures && !String(orderSheet.measurements ?? '').trim()) {
    return 'This order has no measurements, so it cannot go to production';
  }

  const departmentIssue = departmentBlockReason(orderSheet);
  if (departmentIssue) return departmentIssue;

  return null;
};

// An order sheet is raised at the moment the customer's measurements are
// whatever the shop has on file right then — nothing, on a shop that measures
// afterwards, the ordinary way round. It is frozen there: nothing looks at
// the customer's profile again once it has real figures on it, so the order
// stayed blocked on "no measurements" forever even after the shop actually
// measured them. Called wherever a sheet is about to be checked for entering
// production, so a later measurement unblocks the same order it was taken
// for, and is written onto the sheet itself so this only has to happen once.
const measurementsFromCustomer = async (orderSheet) => {
  const hasOwnFigures = orderSheet.measurementDetails && typeof orderSheet.measurementDetails === 'object'
    && Object.values(orderSheet.measurementDetails).some((value) => String(value ?? '').trim());
  if (hasOwnFigures) return null;
  if (!orderSheet.customerId) return null;

  const customer = await Customer.findByPk(orderSheet.customerId);
  const stored = customer?.measurements || {};
  const measurementDetails = Object.fromEntries(
    Object.entries(stored).filter(([key, value]) => !['profile', 'measuredAt', 'measuredBy'].includes(key) && String(value ?? '').trim())
  );
  if (!Object.keys(measurementDetails).length) return null;

  // Only the structured figures are backfilled. `measurements` is the store
  // manager's free-text "anything else the tailor should know" fit note —
  // it must never be overwritten with a formatted measurements summary.
  return { measurementDetails };
};

// An invoice belongs to whoever raised it and to the people who run the shop.
// A store manager may correct their own; only an Owner or Admin may remove one,
// even one they raised themselves — a deleted invoice is a hole in the accounts.
const mayEditInvoice = (staff, invoice) => {
  if (['owner', 'admin'].includes(staff?.role)) return true;
  // Matched on the creator's id. Invoices raised before that was recorded have
  // no id to match, and are the Owner's and Admin's to correct — a display name
  // is not proof of anything, since two people can share one.
  return Boolean(invoice.createdByStaffId) && invoice.createdByStaffId === staff?.id;
};

// Production may correct assignments and choose missing fabric while work is
// under way. Ready/collection is the completed boundary; only then is the job
// frozen. Fabric already deducted from inventory remains protected separately.
const PRODUCTION_ASSIGNMENT_LOCKED_STATUSES = new Set(['Ready', 'Ready for Collection', 'Completed']);

// Fabric an order still has to be given, and whether the shop has enough of it. A
// garment's fabric that has not been released yet is wanted from stock; where an
// item holds less than the order needs (nothing at all, when it is out), production
// cannot go ahead on it. Fabric the customer brings is not stock and is never short.
const fabricShortages = async (sheet) => {
  const wanted = new Map();
  for (const item of Array.isArray(sheet?.items) ? sheet.items : []) {
    if (item?.fabricAllocated) continue;
    for (const line of Array.isArray(item?.fabrics) ? item.fabrics : []) {
      const amount = Number(line?.quantity);
      if (!line?.fabricId || line.clientSupplied || !(amount > 0)) continue;
      wanted.set(String(line.fabricId), (wanted.get(String(line.fabricId)) || 0) + amount);
    }
  }
  if (!wanted.size) return [];
  const rows = await Fabric.findAll({ where: { id: [...wanted.keys()] }, attributes: ['id', 'name', 'unit', 'quantity'] });
  return rows
    .map((row) => ({ fabricId: row.id, name: row.name, unit: row.unit, needed: inventoryDecimal(wanted.get(String(row.id))), available: Number(row.quantity) || 0 }))
    .filter((entry) => entry.available < entry.needed);
};
const fabricHoldReason = (shortages) => `Fabric ${shortages.some((entry) => entry.available <= 0) ? 'out of stock' : 'short'}: ${shortages.map((entry) => `${entry.name} (${entry.needed} ${entry.unit} needed, ${entry.available} in stock)`).join('; ')}`;
// The sheet with its fabric hold put on or taken off to match the stock as it is now.
const withFabricHold = async (sheet) => {
  const shortages = await fabricShortages(sheet);
  if (shortages.length) {
    return { ...sheet, fabricHold: { reason: fabricHoldReason(shortages), fabrics: shortages, since: sheet.fabricHold?.since || new Date().toISOString() } };
  }
  const { fabricHold, ...rest } = sheet;
  return rest;
};
// After stock of these fabrics changed: every open order waiting on one is looked at
// again, held if it is now short and let go if it no longer is. Returns the orders
// that are held on the first fabric named, for the alert to say how many.
const refreshFabricHolds = async (fabricIds) => {
  const ids = [...new Set(fabricIds.map(String))];
  if (!ids.length) return [];
  const mentions = ids.map((id) => `strpos(("SentInvoice"."payload"->'orderSheet')::text, ${db.sequelize.escape(id)}) > 0`).join(' OR ');
  const rows = await SentInvoice.findAll({ where: { [Op.and]: [db.sequelize.literal(`(${mentions})`), db.sequelize.literal(`("SentInvoice"."payload"->'orderSheet'->>'status') NOT IN ('Ready', 'Ready for Collection', 'Completed')`)] } });
  const held = [];
  for (const row of rows) {
    const sheet = row.payload?.orderSheet;
    if (!sheet) continue;
    const next = await withFabricHold(sheet);
    if (JSON.stringify(next.fabricHold || null) !== JSON.stringify(sheet.fabricHold || null)) {
      await row.update({ payload: { ...row.payload, orderSheet: next } });
    }
    if (next.fabricHold) held.push({ invoiceNumber: row.invoiceNumber, fabricIds: next.fabricHold.fabrics.map((entry) => String(entry.fabricId)) });
  }
  return held;
};
// Told when stock falls to or below its threshold, or runs out: the Inventory Manager
// and Admin (and the Owner), and Production when it is gone altogether. Only when the
// level is crossed, so a stock that stays low does not raise the same alert again.
const alertStockFall = async (fabric, before) => {
  const after = Number(fabric.quantity) || 0;
  const threshold = Number(fabric.lowStockThreshold) || 0;
  const wasOut = before <= 0;
  const out = after <= 0;
  const crossedLow = before > threshold && after <= threshold;
  if (!(crossedLow || (out && !wasOut))) return;
  const holding = (await refreshFabricHolds([fabric.id])).filter((entry) => entry.fabricIds.includes(String(fabric.id)));
  const orders = holding.length ? ` ${holding.length} open order${holding.length === 1 ? ' is' : 's are'} on hold for it.` : '';
  await notifyRoles(
    out ? ['owner', 'admin', 'inventory_manager', 'production_manager'] : ['owner', 'admin', 'inventory_manager'],
    out
      ? `${fabric.name} is out of stock.${orders}`
      : `${fabric.name} has fallen to ${after} ${fabric.unit}, at or below its stock threshold of ${threshold}.${orders}`,
    { fabricId: fabric.id, event: out ? 'stock_out' : 'low_stock' }
  );
};
// Why an order cannot be marked Ready yet, or nothing. Every piece of every
// garment has to be given to a tailor in each of its departments, and every
// tailor given work has to have marked it ready.
const readyBlockReason = (orderSheet = {}) => {
  const hasItems = Array.isArray(orderSheet.items) && orderSheet.items.length > 0;
  const nameOfDepartment = (key) => listDepartments().find((entry) => entry.key === key)?.name || key;
  const problems = [];
  (hasItems ? orderSheet.items : [orderSheet]).forEach((item, index) => {
    const label = item.item || `Item ${index + 1}`;
    const pieces = Math.max(1, Math.floor(Number(item.pieces) || 1));
    const departments = Array.isArray(item.departments) ? item.departments : [];
    const shares = Array.isArray(item.tailorAssignments) ? item.tailorAssignments : [];
    if (shares.length) {
      (departments.length ? departments : [...new Set(shares.map((line) => line.department))]).forEach((department) => {
        const assigned = shares.filter((line) => line.department === department).reduce((sum, line) => sum + (Number(line.pieces) || 0), 0);
        if (assigned < pieces) problems.push(`${label} (${nameOfDepartment(department)}): ${assigned} of ${pieces} pieces assigned`);
      });
      // A department recorded ready before shares were timed per tailor counts too.
      const waiting = [...new Set(shares.filter((line) => !item.departmentReady?.[line.department]).map((line) => line.tailor))]
        .filter((tailor) => !item.tailorReadyAt?.[tailor]);
      if (waiting.length) problems.push(`${label}: ${waiting.join(', ')} ${waiting.length === 1 ? 'has' : 'have'} not marked their work ready`);
      return;
    }
    // Named without shares (an older sheet): the tailors have all the pieces.
    const named = (item.tailors || []).length
      || (!hasItems && orderSheet.tailor && orderSheet.tailor !== 'Unassigned');
    if (!named) { problems.push(`${label}: no tailor assigned`); return; }
    const waiting = departments.filter((department) => !item.departmentReady?.[department]);
    if (waiting.length) problems.push(`${label}: ${waiting.map(nameOfDepartment).join(', ')} not marked ready by the tailor`);
  });
  return problems.length ? problems.join('; ') : null;
};

// A finished job's fabric is the record of what was used. Owner and Admin may
// still correct it; nobody else may.
const mayCorrectFinishedJob = (staff) => ['owner', 'admin'].includes(staff?.role);

const COMPLETED_JOB_MESSAGE = 'This job has been marked Ready, so its production details can no longer be changed. Ask an Owner or Admin if something needs correcting.';

const productionAssignmentSnapshot = (orderSheet = {}) => ({
  tailor: orderSheet.tailor || '',
  tailors: Array.isArray(orderSheet.tailors) ? orderSheet.tailors : [],
  fabric: orderSheet.fabric || '',
  fabricId: orderSheet.fabricId || '',
  fabricUnit: orderSheet.fabricUnit || '',
  fabricUsage: orderSheet.fabricUsage ?? '',
  fabrics: Array.isArray(orderSheet.fabrics) ? orderSheet.fabrics : [],
  items: (Array.isArray(orderSheet.items) ? orderSheet.items : []).map((item) => ({
    tailor: item.tailor || '',
    tailors: Array.isArray(item.tailors) ? item.tailors : [],
    fabric: item.fabric || '',
    fabricId: item.fabricId || '',
    fabricUnit: item.fabricUnit || '',
    fabricUsage: item.fabricUsage ?? '',
    fabrics: Array.isArray(item.fabrics) ? item.fabrics : [],
  })),
});
const productionAssignmentChanged = (before, after) => (
  JSON.stringify(productionAssignmentSnapshot(before)) !== JSON.stringify(productionAssignmentSnapshot(after))
);

// Whether a tailor may mark their own department Ready. This only ever records
// that tailor's department; the order as a whole becomes Ready when the
// Production Manager confirms it, and no tailor's action can do that.
const TAILOR_MAY_MARK_READY = true;

// Written only by the server's own routes (collection, stopping production, fabric
// confirmation). A save of the order sheet, which echoes the whole sheet back, can
// neither set nor change them.
const SERVER_OWNED_SHEET_FIELDS = [
  'collectionNotifiedAt', 'collectionNotifiedBy', 'collectionLog', 'collectedAt', 'collectedBy',
  'stoppedAt', 'stoppedBy', 'stoppedByRole', 'stoppedFromStatus', 'stopReason', 'productionLog',
  'fabricConfirmLog', 'fabricConfirmedBy', 'fabricConfirmedByRole', 'fabricConfirmedAt',
];

router.patch('/tracking/order-sheet/:token', asyncHandler(async (req, res) => {
  const invoice = await findSentInvoiceByTrackingToken(req.params.token);

  if (!invoice) {
    return res.status(404).json({
      success: false,
      message: 'Invoice tracking record not found',
    });
  }

  const payload = invoice.payload || {};
  const previousOrderSheet = payload.orderSheet || {};

  // This route is also how a Production Manager and a Tailor update a job's
  // own status (fabric confirmed, in progress, ready) — not just how the
  // order sheet's content gets corrected. The creator-or-owner/admin rule
  // that gates editing that content refused both of them, since neither one
  // raised the invoice: a Production Manager runs every job, not just ones
  // they created, and a Tailor is only ever moving their own assigned job
  // along, never editing what's on it.
  const isPrivilegedEditor = mayEditInvoice(req.staff, invoice);
  const isProductionManager = req.staff?.role === 'production_manager';
  const isAssignedTailor = tailorHasDepartmentWork(req.staff, previousOrderSheet);
  if (!isPrivilegedEditor && !isProductionManager && !isAssignedTailor) {
    return res.status(403).json({
      success: false,
      message: 'Only the person who raised this order, an Owner or Admin, a Production Manager, or a tailor assigned to it can change its order sheet',
    });
  }

  // A Tailor is trusted with moving their own job along, nothing more. The
  // client always echoes back its whole local copy of the job (fabric, items,
  // other tailors' assignments, everything) as the request body, so without
  // this, anything sent under a tailor's session — not just what their own UI
  // sends — would be applied wholesale by the merge below.
  const TAILOR_ALLOWED_STATUSES = TAILOR_MAY_MARK_READY ? ['In Progress', 'Ready'] : ['In Progress'];
  const isTailorOnly = isAssignedTailor && !isPrivilegedEditor && !isProductionManager;
  // Marking a department Ready can be switched off here by flipping the one flag.
  if (isTailorOnly && req.body?.status === 'Ready' && !TAILOR_MAY_MARK_READY) {
    return res.status(403).json({
      success: false,
      message: 'Only the Production Manager can mark a job as Ready',
    });
  }
  // Once the Production Manager has confirmed the order there is nothing left
  // for a tailor to mark.
  // Nor can a tailor reopen it by setting it In Progress.
  if (isTailorOnly && ['Ready', 'Ready for Collection', 'Completed'].includes(previousOrderSheet.status)) {
    return res.status(409).json({ success: false, message: 'This order has already been confirmed as ready' });
  }
  if (isTailorOnly && !TAILOR_ALLOWED_STATUSES.includes(req.body?.status)) {
    return res.status(400).json({
      success: false,
      message: TAILOR_MAY_MARK_READY ? 'A tailor may only mark a job In Progress or Ready' : 'A tailor may only mark a job In Progress',
    });
  }

  if (isProductionManager && PRODUCTION_ASSIGNMENT_LOCKED_STATUSES.has(previousOrderSheet.status)) {
    return res.status(409).json({ success: false, message: COMPLETED_JOB_MESSAGE });
  }

  // Same rule on edit, but only when the store side actually changes the
  // items. Production and tailor updates echo the whole sheet back, and an
  // older sheet that was never complete must not lock them out.
  if (isPrivilegedEditor && !isProductionManager && Array.isArray(req.body?.items) && req.body.items.length
      && JSON.stringify(req.body.items) !== JSON.stringify(previousOrderSheet.items || [])) {
    const incompleteDetails = departmentBlockReason({ items: req.body.items });
    if (incompleteDetails) {
      return res.status(400).json({ success: false, message: `Complete the required department details: ${incompleteDetails}` });
    }
    const fabricProblem = fabricBlockReason({ items: req.body.items });
    if (fabricProblem) return res.status(400).json({ success: false, message: fabricProblem });
  }

  // A Production Manager legitimately needs broad access here — fabric,
  // notes, due dates, and re-saving the sheet the assignments route just
  // returned all pass through this same endpoint — but running production
  // is still not a reason to move money or reassign whose invoice this is.
  // Only the creator/Owner/Admin branch above may touch these.
  const INVOICE_OWNED_FIELDS = [
    'paid', 'amount', 'customerId', 'customer', 'phone', 'store', 'invoiceNumber',
    'trackingToken', 'trackingUrl', 'requiresAccountApproval', 'payment',
    // Measurements and Fit Note are captured by the store when the order is
    // raised. Production sends its whole local job object during assignment
    // updates, so accepting these echoed fields could turn a generated
    // measurement summary into a note that nobody entered.
    'measurements', 'measurementDetails', 'fitNote', 'note', 'orderNote',
  ];
  // A tailor only finishes their own department's work on the item(s) they
  // were assigned. Marking Ready records just that department as done, with
  // the moment it happened, so each tailor's turnaround stands on its own. It
  // never changes the status of the order: that is the Production Manager's
  // confirmation, whatever the other departments have done.
  const markedReadyAt = new Date().toISOString();
  const markDepartments = (holder, departments) => {
    const fresh = departments.filter((department) => !holder.departmentReady?.[department]);
    return {
      ...holder,
      departmentReady: { ...(holder.departmentReady || {}), ...Object.fromEntries(departments.map((department) => [department, true])) },
      // Stamped once, by the server, when the department first becomes ready.
      departmentReadyAt: { ...(holder.departmentReadyAt || {}), ...Object.fromEntries(fresh.map((department) => [department, markedReadyAt])) },
      departmentReadyBy: { ...(holder.departmentReadyBy || {}), ...Object.fromEntries(fresh.map((department) => [department, req.staff.displayName])) },
    };
  };
  let departmentReadyItems = null;
  let departmentReadySheet = null;
  let departmentsJustReady = [];
  if (isTailorOnly && req.body.status === 'Ready') {
    const myDepartments = tailorDepartmentsOf(req.staff);
    if (Array.isArray(previousOrderSheet.items) && previousOrderSheet.items.length) {
      departmentReadyItems = previousOrderSheet.items.map((item) => {
        const ownedDepartments = Array.isArray(item.departments)
          ? item.departments.filter((department) => myDepartments.includes(department)) : [];
        const owns = ownedDepartments.length && Array.isArray(item.tailors) && item.tailors.includes(req.staff.displayName);
        if (!owns) return item;
        // Where an item's pieces are shared among tailors, each one's finish is
        // recorded on its own, and a department is only ready once every tailor
        // given a share of it has finished theirs. One tailor finishing early
        // therefore neither completes the department for the others nor takes
        // their time.
        const myShares = Array.isArray(item.tailorAssignments)
          ? item.tailorAssignments.filter((line) => line.tailor === req.staff.displayName && ownedDepartments.includes(line.department))
          : [];
        if (myShares.length) {
          const tailorReadyAt = { ...(item.tailorReadyAt || {}) };
          if (!tailorReadyAt[req.staff.displayName]) tailorReadyAt[req.staff.displayName] = markedReadyAt;
          const withTailor = {
            ...item,
            tailorReadyAt,
            tailorReadyBy: { ...(item.tailorReadyBy || {}), [req.staff.displayName]: item.tailorReadyBy?.[req.staff.displayName] || req.staff.displayName },
          };
          const wholeDepartments = [...new Set(myShares.map((line) => line.department))]
            .filter((department) => item.tailorAssignments.filter((line) => line.department === department).every((line) => tailorReadyAt[line.tailor]));
          departmentsJustReady.push(...wholeDepartments
            .filter((department) => !item.departmentReady?.[department])
            .map((department) => ({ department, item: item.item || 'an item' })));
          return markDepartments(withTailor, wholeDepartments);
        }
        departmentsJustReady.push(...ownedDepartments
          .filter((department) => !item.departmentReady?.[department])
          .map((department) => ({ department, item: item.item || 'an item' })));
        return markDepartments(item, ownedDepartments);
      });
    } else {
      // A sheet from before items were kept has nothing to scope this to, so
      // the department is recorded on the sheet itself.
      const sheetDepartments = Array.isArray(previousOrderSheet.departments)
        ? previousOrderSheet.departments.filter((department) => myDepartments.includes(department)) : [];
      const owned = sheetDepartments.length ? sheetDepartments : myDepartments;
      departmentsJustReady = owned
        .filter((department) => !previousOrderSheet.departmentReady?.[department])
        .map((department) => ({ department, item: previousOrderSheet.item || 'an item' }));
      departmentReadySheet = markDepartments(previousOrderSheet, owned);
    }
  }
  const allDepartmentsReady = (items) => items.every((item) => (
    !Array.isArray(item.departments) || !item.departments.length
      || item.departments.every((department) => item.departmentReady?.[department])
  ));

  const incomingChanges = isTailorOnly
    ? (departmentReadyItems
      ? { items: departmentReadyItems }
      : (departmentReadySheet
        ? {
          departmentReady: departmentReadySheet.departmentReady,
          departmentReadyAt: departmentReadySheet.departmentReadyAt,
          departmentReadyBy: departmentReadySheet.departmentReadyBy,
        }
        : { status: req.body.status }))
    : (isPrivilegedEditor
      ? req.body
      : Object.fromEntries(Object.entries(req.body || {}).filter(([key]) => !INVOICE_OWNED_FIELDS.includes(key))));

  if (req.staff?.role === 'store_manager' && everStopped(previousOrderSheet)) {
    return res.status(409).json({ success: false, message: 'Production on this order was stopped, so only its correctable details can be changed. Use Edit on the order sheet.' });
  }

  // previousOrderSheet keeps any archive state, since it is no longer overwritable here.
  const proposedOrderSheet = { ...previousOrderSheet, ...keepStoredStyleImages(withoutArchiveFields(incomingChanges), previousOrderSheet) };
  // Which departments are ready, and when, is recorded by the server when a
  // tailor marks them, and by nothing else. A production or store save echoes
  // the whole sheet back from whatever copy it last loaded, so without this a
  // stale copy would quietly un-mark a department a tailor had just finished.
  if (!isTailorOnly) {
    const READINESS_FIELDS = ['departmentReady', 'departmentReadyAt', 'departmentReadyBy', 'tailorReadyAt', 'tailorReadyBy'];
    for (const field of READINESS_FIELDS) {
      if (previousOrderSheet[field] !== undefined) proposedOrderSheet[field] = previousOrderSheet[field];
      else delete proposedOrderSheet[field];
    }
    if (Array.isArray(proposedOrderSheet.items)) {
      const before = Array.isArray(previousOrderSheet.items) ? previousOrderSheet.items : [];
      proposedOrderSheet.items = proposedOrderSheet.items.map((item, index) => {
        const next = { ...item };
        for (const field of READINESS_FIELDS) {
          if (before[index]?.[field] !== undefined) next[field] = before[index][field];
          else delete next[field];
        }
        return next;
      });
    }
  }
  if (PRODUCTION_ASSIGNMENT_LOCKED_STATUSES.has(previousOrderSheet.status)
      && productionAssignmentChanged(previousOrderSheet, proposedOrderSheet)) {
    return res.status(409).json({
      success: false,
      message: 'Fabric and tailor assignments are locked once the order is completed',
    });
  }

  // Collected and Stopped are reached only through their own routes, and neither can
  // be left by a save of the sheet.
  if (proposedOrderSheet.status !== previousOrderSheet.status
    && (proposedOrderSheet.status === 'Completed' || ['Completed', 'Stopped'].includes(previousOrderSheet.status))) {
    return res.status(409).json({
      success: false,
      message: previousOrderSheet.status === 'Stopped'
        ? 'Production on this order was stopped by an Owner or Admin'
        : 'This order has been collected, so its status cannot be changed',
    });
  }

  if (['Ready', 'Ready for Collection'].includes(proposedOrderSheet.status)
      && !PRODUCTION_ASSIGNMENT_LOCKED_STATUSES.has(previousOrderSheet.status)) {
    // Judged, and saved, on the work as recorded: the request that marks a job
    // Ready cannot also change its garments, quantities or assignments.
    ['items', 'pieces', 'tailor', 'tailors'].forEach((field) => {
      if (previousOrderSheet[field] !== undefined) proposedOrderSheet[field] = previousOrderSheet[field];
      else delete proposedOrderSheet[field];
    });
    const unfinished = readyBlockReason(previousOrderSheet);
    if (unfinished) return res.status(409).json({ success: false, message: `This job cannot be marked Ready yet. ${unfinished}.` });
  }

  // Which garments an order has is the Owner's and Admin's to change, not the store's.
  const previousGarments = Array.isArray(previousOrderSheet.items) ? previousOrderSheet.items : [];
  const proposedGarments = Array.isArray(proposedOrderSheet.items) ? proposedOrderSheet.items : [];
  // An older sheet with no item list is one garment. Anyone but an Owner or Admin who saves a
  // different number of garments than the sheet has is refused, whatever their role.
  if (!['owner', 'admin'].includes(req.staff?.role) && proposedGarments.length && proposedGarments.length !== Math.max(previousGarments.length, 1)) {
    return res.status(403).json({ success: false, message: 'Only an Owner or Admin can add garments to an order sheet or take them off.' });
  }

  const nextOrderSheet = {
    ...(await offloadStyleImages(proposedOrderSheet)),
    updatedAt: new Date().toISOString(),
  };
  SERVER_OWNED_SHEET_FIELDS.filter((field) => field !== 'fabricConfirmLog' && !field.startsWith('fabricConfirmed')).forEach((field) => {
    if (previousOrderSheet[field] !== undefined) nextOrderSheet[field] = previousOrderSheet[field];
    else delete nextOrderSheet[field];
  });

  // The activity record of garments added or taken off, by name: who and when.
  if (['owner', 'admin'].includes(req.staff?.role) && previousGarments.length && proposedGarments.length) {
    const tally = (list) => list.reduce((counts, entry) => counts.set(String(entry?.item || 'Garment'), (counts.get(String(entry?.item || 'Garment')) || 0) + 1), new Map());
    const was = tally(previousGarments);
    const now = tally(proposedGarments);
    const removedGarments = [];
    const addedGarments = [];
    for (const [name, count] of was) for (let n = now.get(name) || 0; n < count; n += 1) removedGarments.push(previousGarments.find((entry) => String(entry?.item || 'Garment') === name));
    for (const [name, count] of now) for (let n = was.get(name) || 0; n < count; n += 1) addedGarments.push(proposedGarments.find((entry) => String(entry?.item || 'Garment') === name));
    if (addedGarments.length || removedGarments.length) {
      const at = nextOrderSheet.updatedAt;
      const entries = garmentChangeEntries(addedGarments, removedGarments, req.staff, at);
      nextOrderSheet.productionLog = [...(Array.isArray(previousOrderSheet.productionLog) ? previousOrderSheet.productionLog : []), ...entries];
      nextOrderSheet.itemChanges = [
        ...(Array.isArray(previousOrderSheet.itemChanges) ? previousOrderSheet.itemChanges : []),
        ...entries.map((entry) => ({ ...entry, kind: entry.action.startsWith('Added') ? 'added' : 'removed' })),
      ];
    }
  }

  // Who confirmed the fabric, and when. The log is the server's: whatever the
  // screen echoes back is replaced by what was recorded, and each change of the
  // confirmation adds a line, so the order the Production Manager and the Admin
  // confirmed in (either way round) can be read back.
  const priorConfirmLog = Array.isArray(previousOrderSheet.fabricConfirmLog) ? previousOrderSheet.fabricConfirmLog : [];
  nextOrderSheet.fabricConfirmLog = priorConfirmLog;
  if (Boolean(nextOrderSheet.fabricConfirmed) !== Boolean(previousOrderSheet.fabricConfirmed)) {
    const entry = {
      action: nextOrderSheet.fabricConfirmed ? 'Confirmed' : 'Confirmation removed',
      by: req.staff.displayName,
      role: req.staff.role,
      at: nextOrderSheet.updatedAt,
    };
    nextOrderSheet.fabricConfirmLog = [...priorConfirmLog, entry];
    if (nextOrderSheet.fabricConfirmed) {
      nextOrderSheet.fabricConfirmedBy = entry.by;
      nextOrderSheet.fabricConfirmedByRole = entry.role;
      nextOrderSheet.fabricConfirmedAt = entry.at;
    } else {
      delete nextOrderSheet.fabricConfirmedBy;
      delete nextOrderSheet.fabricConfirmedByRole;
      delete nextOrderSheet.fabricConfirmedAt;
    }
  } else {
    // Not changed here: keep what was recorded rather than what was sent.
    ['fabricConfirmedBy', 'fabricConfirmedByRole', 'fabricConfirmedAt'].forEach((field) => {
      if (previousOrderSheet[field] !== undefined) nextOrderSheet[field] = previousOrderSheet[field];
      else delete nextOrderSheet[field];
    });
  }

  // The day an order was marked ready is what the store works the collection
  // list from. It is stamped when the sheet first becomes ready, and a later
  // save (which echoes the whole sheet back) can neither move nor erase it.
  const READY_STATES = ['Ready', 'Ready for Collection'];
  if (READY_STATES.includes(nextOrderSheet.status)) {
    if (READY_STATES.includes(previousOrderSheet.status) && previousOrderSheet.readyAt) {
      nextOrderSheet.readyAt = previousOrderSheet.readyAt;
      nextOrderSheet.readyBy = previousOrderSheet.readyBy;
      if (previousOrderSheet.leadTimeStatus) nextOrderSheet.leadTimeStatus = previousOrderSheet.leadTimeStatus;
    } else {
      nextOrderSheet.readyAt = nextOrderSheet.updatedAt;
      nextOrderSheet.readyBy = req.staff?.displayName || null;
      // The Store Manager's own measure: the day it was marked ready against the
      // delivery date they chose. Saved against the order when it is marked ready.
      // The tailor's due date plays no part in it.
      const status = leadTimeStatusOf(nextOrderSheet.delivery, nextOrderSheet.readyAt);
      if (status) nextOrderSheet.leadTimeStatus = status;
      else delete nextOrderSheet.leadTimeStatus;
    }
  } else {
    // The ready date feeds the weekly performance records, so a request body can
    // never set or change it; only the server stamps it, above.
    if (previousOrderSheet.readyAt) {
      nextOrderSheet.readyAt = previousOrderSheet.readyAt;
      nextOrderSheet.readyBy = previousOrderSheet.readyBy;
    } else {
      delete nextOrderSheet.readyAt;
      delete nextOrderSheet.readyBy;
    }
  }

  // Assigning a tailor, starting work or marking a garment ready are all ways
  // of putting a job into production, so each is refused while the order is
  // held. Everything else about the sheet can still be edited.
  const entersProduction = (WORKING_STATUSES.includes(nextOrderSheet.status)
    && !WORKING_STATUSES.includes(previousOrderSheet.status))
    || (nextOrderSheet.tailor && nextOrderSheet.tailor !== 'Unassigned'
      && nextOrderSheet.tailor !== previousOrderSheet.tailor);

  if (entersProduction) {
    const measurementBackfill = await measurementsFromCustomer(nextOrderSheet);
    if (measurementBackfill) Object.assign(nextOrderSheet, measurementBackfill);
  }

  // Whether an order is held is evaluated on every save, not only ones that
  // flip status or (re)assign a tailor — "Send to production anyway" is its
  // own action and must record the override even when nothing else on the
  // sheet changed in this same request.
  const settings = await readSetting(SETTINGS_KEY, {});
  const releasePercent = Number(settings.paymentReleasePercent ?? DEFAULT_SETTINGS.paymentReleasePercent);
  // The order is held if the fabric it still needs is not in stock, as it is now.
  const heldNow = await withFabricHold(nextOrderSheet);
  if (heldNow.fabricHold) nextOrderSheet.fabricHold = heldNow.fabricHold; else delete nextOrderSheet.fabricHold;
  const blocked = productionBlockReason(invoice, nextOrderSheet, releasePercent) || nextOrderSheet.fabricHold?.reason || null;
  // An Owner or Admin may send a held order through anyway, and the override
  // is recorded against the sheet. Accounts may not: approving the invoice is
  // their part, releasing it is not.
  const mayOverride = ['owner', 'admin'].includes(req.staff?.role);

  if (entersProduction && blocked && (!req.body.overrideProductionHold || !mayOverride)) {
    return res.status(409).json({
      success: false,
      message: blocked,
      data: { canOverride: mayOverride },
    });
  }

  if (req.body.overrideProductionHold && mayOverride && blocked) {
    nextOrderSheet.productionOverride = {
      reason: blocked,
      by: req.staff.displayName,
      at: new Date().toISOString(),
    };
    await notifyRoles(['owner', 'admin', 'accounts'],
      `${req.staff.displayName} sent ${invoice.invoiceNumber} to production despite: ${blocked}.`,
      { invoiceNumber: invoice.invoiceNumber, event: 'production_override' });
  }
  delete nextOrderSheet.overrideProductionHold;

  await invoice.update({
    payload: {
      ...payload,
      orderSheet: nextOrderSheet,
    },
    orderStatus: customerTrackingStatus(nextOrderSheet.status || invoice.orderStatus),
  });

  // The people who work to a date, and who answer to the customer for it, are told when it moves.
  const dayOf = (value) => String(value || '').slice(0, 10);
  const deliveryDays = (sheet) => [dayOf(sheet.delivery), ...(Array.isArray(sheet.items) ? sheet.items.map((item) => dayOf(item.delivery)) : [])];
  const beforeDays = deliveryDays(previousOrderSheet);
  const afterDays = deliveryDays(nextOrderSheet);
  const dueMoved = beforeDays.length === afterDays.length && afterDays.some((day, position) => day && beforeDays[position] && day !== beforeDays[position]);
  if (dueMoved) {
    const newDay = afterDays.find((day, position) => day && day !== beforeDays[position]);
    const oldDay = beforeDays[afterDays.indexOf(newDay)];
    const whoWorks = [...new Set((Array.isArray(nextOrderSheet.items) ? nextOrderSheet.items.flatMap((item) => item.tailors || []) : []).concat(nextOrderSheet.tailor && nextOrderSheet.tailor !== 'Unassigned' ? [nextOrderSheet.tailor] : []))];
    const message = `${req.staff.displayName} changed the due date on ${invoice.customerName}'s order (${invoice.invoiceNumber}) from ${oldDay} to ${newDay}.`;
    await notifyRoles(['owner', 'admin', 'production_manager', 'store_manager'], message, { invoiceNumber: invoice.invoiceNumber, event: 'due_date_changed' });
    if (whoWorks.length) {
      const workers = await StaffUser.findAll({ where: { displayName: { [Op.in]: whoWorks }, role: 'tailor', status: 'active' }, attributes: ['id', 'displayName'] });
      for (const tailor of workers) {
        await notifyRoles(['tailor'], message, { invoiceNumber: invoice.invoiceNumber, tailorId: tailor.id, tailorName: tailor.displayName, event: 'due_date_changed' });
      }
    }
  }

  if (nextOrderSheet.fabricConfirmed && !previousOrderSheet.fabricConfirmed) {
    await notifyRoles(['owner', 'admin', 'production_manager', 'inventory_manager'],
      `${req.staff.displayName} confirmed the fabric on ${invoice.customerName}'s order (${invoice.invoiceNumber}).`,
      { invoiceNumber: invoice.invoiceNumber, event: 'fabric_confirmed' });
  }

  if (nextOrderSheet.tailor && nextOrderSheet.tailor !== 'Unassigned' && nextOrderSheet.tailor !== previousOrderSheet.tailor) {
    const assignedTailor = await StaffUser.findOne({
      where: { displayName: nextOrderSheet.tailor, role: 'tailor', status: 'active' },
      attributes: ['id'],
    });
    await notifyRoles(
      ['tailor'],
      `You were assigned ${nextOrderSheet.item || 'an order'} for ${invoice.customerName} (${invoice.invoiceNumber}).`,
      {
        invoiceNumber: invoice.invoiceNumber,
        tailorId: assignedTailor?.id,
        tailorName: nextOrderSheet.tailor,
        event: 'tailor_assigned',
      }
    );
  }
  const nextIsReady = ['Ready', 'Ready for Collection'].includes(nextOrderSheet.status);
  const previousWasReady = ['Ready', 'Ready for Collection'].includes(previousOrderSheet.status);
  if (nextIsReady && !previousWasReady) {
    await notifyRoles(
      ['store_manager', 'owner', 'admin'],
      `${invoice.invoiceNumber} for ${invoice.customerName} was marked ready.`,
      { invoiceNumber: invoice.invoiceNumber, event: 'order_ready' }
    );
  } else if (departmentsJustReady.length) {
    // The order as a whole isn't ready until the Production Manager says so, so
    // whoever is tracking the job hears exactly that, not something implying the
    // customer's whole order just became ready.
    const everyDepartmentReady = departmentReadyItems
      ? allDepartmentsReady(departmentReadyItems)
      : false;
    await notifyRoles(
      ['store_manager', 'production_manager', 'owner', 'admin'],
      `${req.staff.displayName} finished ${departmentsJustReady.map(({ department, item }) => `${department} on ${item}`).join(', ')} for ${invoice.invoiceNumber} — ${everyDepartmentReady ? 'every department is now ready for the Production Manager to confirm the order' : 'other departments are still outstanding'}.`,
      { invoiceNumber: invoice.invoiceNumber, event: 'department_ready', departments: [...new Set(departmentsJustReady.map(({ department }) => department))] }
    );
  }

  res.json({
    success: true,
    data: {
      // The saved sheet comes back, so a caller that released a held order can
      // see the override that was recorded against it.
      orderSheet: nextOrderSheet,
      tracking: {
        trackingToken: req.params.token,
        trackingUrl: payload.trackingUrl || trackingUrlForToken(req.params.token),
        status: customerTrackingStatus(nextOrderSheet.status),
      },
    },
  });
}));

router.patch('/invoices/:invoiceNumber', requireRole('owner', 'admin', 'store_manager', 'accounts'), asyncHandler(async (req, res) => {
  const invoice = await SentInvoice.findOne({ where: { invoiceNumber: req.params.invoiceNumber } });
  if (!invoice) return res.status(404).json({ success: false, message: 'Invoice not found' });
  const payload = invoice.payload || {};
  const isFlaggedClarification = payload.accountApprovalStatus === 'Flagged' && req.staff?.role === 'store_manager';
  const managerOwnsStore = req.staff?.store === 'all'
    || normalizeStoreKey(invoice.store) === normalizeStoreKey(req.staff?.store);
  if (!mayEditInvoice(req.staff, invoice) && !(isFlaggedClarification && managerOwnsStore)) {
    return res.status(403).json({
      success: false,
      message: 'Only the person who raised this invoice, or an Owner or Admin, can change it',
    });
  }

  const { items, notes, customerName, customerPhone, customerEmail, store, removePaymentEvidenceAt, addPaymentEvidence, clarification } = req.body;
  const cleanClarification = String(clarification || '').trim();
  if (isFlaggedClarification && !cleanClarification) {
    return res.status(400).json({ success: false, message: 'Explain the clarification before returning this invoice to Accounts.' });
  }
  if (customerPhone !== undefined) {
    const invalidPhone = phoneProblem(customerPhone);
    if (invalidPhone) return res.status(400).json({ success: false, message: invalidPhone });
  }

  // Once Accounts have approved an invoice, its store and the evidence they
  // approved against are part of the books — swapping either out from under
  // that approval is the same problem deleting an approved invoice would be.
  const changingStore = store !== undefined;
  const changingEvidence = Array.isArray(removePaymentEvidenceAt) && removePaymentEvidenceAt.length
    || Array.isArray(addPaymentEvidence) && addPaymentEvidence.length;
  if (payload.accountApprovalStatus === 'Approved' && (changingStore || changingEvidence)) {
    return res.status(409).json({
      success: false,
      message: 'Accounts have approved this invoice, so its store and payment evidence can no longer be changed',
    });
  }

  const existingEvidence = Array.isArray(payload.paymentEvidence) ? payload.paymentEvidence : [];
  const removeSet = new Set(Array.isArray(removePaymentEvidenceAt) ? removePaymentEvidenceAt.map(Number) : []);
  const keptEvidence = existingEvidence.filter((_, index) => !removeSet.has(index));
  const newEvidence = (Array.isArray(addPaymentEvidence) ? addPaymentEvidence : [])
    .filter((item) => item && safeImageDataUrl(item.dataUrl))
    .map((item) => ({
      name: String(item.name || 'Payment evidence').slice(0, 200),
      type: String(item.type || ''),
      size: Number(item.size || 0),
      dataUrl: item.dataUrl,
      uploadedAt: item.uploadedAt || new Date().toISOString(),
      note: item.note ? String(item.note).slice(0, 500) : '',
    }));
  const nextEvidence = [...keptEvidence, ...newEvidence];

  const existingItems = payload.items || [];
  // A line keeps the unit its discount was entered in. A naira figure is taken
  // exactly as given and a percentage is worked out from the line, so editing an
  // invoice cannot turn a figure into a rounded percentage. The line's amount is
  // rewritten with it: it used to keep whatever it was when first sent, so an
  // edited rate printed beside a stale amount.
  const round2 = (value) => Math.round(value * 100) / 100;
  const nextItems = Array.isArray(items)
    ? items.map((line, index) => {
      const original = existingItems[index] || {};
      const rate = Math.max(0, Number(line.rate ?? original.rate ?? 0));
      const quantity = Math.max(0, Number(line.quantity ?? original.quantity ?? 1));
      const gross = rate * quantity;
      const mode = (line.discountMode ?? original.discountMode) === 'amount' ? 'amount' : 'percent';
      const typedPercent = Math.min(100, Math.max(0, Number(line.discountPercent ?? original.discountPercent ?? 0)));
      const typedFigure = Math.min(gross, Math.max(0, Number(line.discountAmount ?? original.discountAmount ?? 0)));
      const discount = round2(mode === 'amount' ? typedFigure : (gross * typedPercent) / 100);
      return {
        ...original,
        description: String(line.description ?? original.description ?? '').trim(),
        note: line.note !== undefined ? line.note : original.note,
        quantity,
        rate,
        discountMode: mode,
        discountPercent: mode === 'amount' ? (gross > 0 ? Math.round((discount / gross) * 1000000) / 10000 : 0) : typedPercent,
        discountAmount: discount,
        amount: round2(Math.max(gross - discount, 0)),
      };
    })
    : existingItems;

  if (!nextItems.length) {
    return res.status(400).json({ success: false, message: 'An invoice needs at least one item' });
  }
  if (nextItems.some((line) => !line.description)) {
    return res.status(400).json({ success: false, message: 'Every line needs a description' });
  }

  // The lines are the source of truth for what an invoice comes to; editing
  // them recomputes the total rather than leaving it to disagree with its own
  // items. The elite discount and store credit are not being edited here, so
  // they carry forward unchanged.
  const subtotal = nextItems.reduce((sum, line) => sum + (line.rate * line.quantity), 0);
  const itemDiscountTotal = nextItems.reduce((sum, line) => sum + (line.discountAmount ?? 0), 0);
  const eliteDiscountAmount = Number(payload.eliteDiscountAmount || 0);
  const storeCreditApplied = Number(payload.storeCreditApplied || 0);
  // A discount on the whole invoice comes off after the item discounts. It
  // keeps the unit it was entered in, and is worked out again from the lines
  // as they now stand, so editing a line cannot leave it stale. It can never
  // take the invoice below nothing.
  const afterItemDiscounts = Math.max(0, subtotal - itemDiscountTotal);
  const nextInvoiceDiscountMode = (req.body.invoiceDiscountMode ?? payload.invoiceDiscountMode) === 'amount' ? 'amount' : 'percent';
  const typedInvoicePercent = Math.min(100, Math.max(0, Number(req.body.invoiceDiscountPercent ?? payload.invoiceDiscountPercent ?? 0) || 0));
  const typedInvoiceFigure = Math.max(0, Number(req.body.invoiceDiscountAmount ?? payload.invoiceDiscountAmount ?? 0) || 0);
  const invoiceDiscountAmount = round2(nextInvoiceDiscountMode === 'amount'
    ? Math.min(typedInvoiceFigure, afterItemDiscounts)
    : (afterItemDiscounts * typedInvoicePercent) / 100);
  const invoiceDiscountPercent = nextInvoiceDiscountMode === 'amount'
    ? (afterItemDiscounts > 0 ? Math.round((invoiceDiscountAmount / afterItemDiscounts) * 1000000) / 10000 : 0)
    : typedInvoicePercent;
  const nextTotal = Math.max(0, afterItemDiscounts - invoiceDiscountAmount - eliteDiscountAmount - storeCreditApplied);

  // An invoice cannot be quietly re-priced to less than what has already been
  // handed over against it — that would leave a payment with nothing behind it.
  const alreadyPaid = Number(payload.paid || 0);
  if (nextTotal < alreadyPaid) {
    return res.status(409).json({
      success: false,
      message: `This invoice cannot be reduced below the ${naira(alreadyPaid)} already recorded as paid against it`,
    });
  }

  const nextPayload = {
    ...payload,
    items: nextItems,
    subtotal,
    invoiceDiscountMode: nextInvoiceDiscountMode,
    invoiceDiscountPercent,
    invoiceDiscountAmount,
    balanceDue: nextTotal,
    ...(notes !== undefined ? { notes } : {}),
    ...(changingEvidence ? { paymentEvidence: nextEvidence } : {}),
    ...(isFlaggedClarification ? {
      accountApprovalStatus: 'Pending Accounts',
      storeManagerClarification: cleanClarification.slice(0, 2000),
      // Replaced each time: the pictures belong to this answer, not the last.
      storeManagerClarificationImages: cleanClarificationImages(req.body?.clarificationImages),
      clarifiedBy: req.staff.displayName,
      clarifiedAt: new Date().toISOString(),
    } : {}),
    editedBy: req.staff.displayName,
    editedAt: new Date().toISOString(),
  };

  // Changing a discount, however small, sends it back for approval; an invoice
  // whose discount is untouched keeps its record.
  let discountNowPending = false;
  if (manualDiscountOf(payload).signature !== manualDiscountOf(nextPayload).signature) {
    const record = discountApprovalAfterEntry(nextPayload, req.staff, payload.discountApproval);
    if (record) nextPayload.discountApproval = record; else delete nextPayload.discountApproval;
    discountNowPending = record?.status === 'Pending';
  }

  // Re-pricing an invoice can change what "paid" means for it: raising the
  // total past what has been received leaves a balance, and an invoice that now
  // comes to nothing owes nothing. The status followed the old total before,
  // so an edited invoice could read Fully Paid with money still owing. It is
  // only recomputed when the total moved and a received figure exists to
  // measure against, so older invoices with no figure are left as they were.
  let nextPaymentStatus = invoice.paymentStatus;
  const paidIsRecorded = payload.paid !== undefined && payload.paid !== null && payload.paid !== '';
  if (nextTotal <= 0) nextPaymentStatus = 'fully_paid';
  else if (nextTotal !== Number(invoice.total) && paidIsRecorded) {
    nextPaymentStatus = alreadyPaid <= 0 ? 'unpaid' : alreadyPaid >= nextTotal ? 'fully_paid' : 'partial_paid';
  }

  await invoice.update({
    ...(customerName ? { customerName } : {}),
    ...(customerPhone !== undefined ? { customerPhone } : {}),
    ...(customerEmail ? { customerEmail } : {}),
    ...(store ? { store: normalizeStoreKey(store) } : {}),
    total: nextTotal,
    ...(nextPaymentStatus !== invoice.paymentStatus ? { paymentStatus: nextPaymentStatus } : {}),
    // The order status carries the payment label until production takes over,
    // so it moves with the payment status instead of staying on "Unpaid".
    ...(nextPaymentStatus !== invoice.paymentStatus && ['Unpaid', 'Partial Paid', 'Fully Paid'].includes(invoice.orderStatus)
      ? { orderStatus: paymentStatusLabel(nextPaymentStatus) } : {}),
    payload: nextPayload,
  });

  await notifyRoles(['accounts', 'owner', 'admin'],
    isFlaggedClarification
      ? `${req.staff.displayName} clarified flagged invoice ${invoice.invoiceNumber}. It is ready for review again.`
      : `${req.staff.displayName} edited invoice ${invoice.invoiceNumber}.`,
    { invoiceNumber: invoice.invoiceNumber, event: 'invoice_edited' });

  if (discountNowPending) {
    await notifyRoles(
      ['owner', 'admin'],
      `Discount approval required on ${invoice.customerName} invoice.`,
      { invoiceNumber: invoice.invoiceNumber, event: 'discount_approval_required' }
    );
  }

  res.json({ success: true, data: { invoice: formatSentInvoice(invoice) } });
}));

// An Owner or Admin approves or rejects a manual discount. Approving unlocks the
// invoice for sending and downloading; rejecting keeps it locked, and the note, if
// there is one, goes back to the Store Managers.
router.patch('/invoices/:invoiceNumber/discount-approval', requireRole('owner', 'admin'), asyncHandler(async (req, res) => {
  const invoice = await SentInvoice.findOne({ where: { invoiceNumber: req.params.invoiceNumber } });
  if (!invoice) return res.status(404).json({ success: false, message: 'Invoice not found' });
  const payload = invoice.payload || {};
  const record = payload.discountApproval;
  if (!record) return res.status(409).json({ success: false, message: 'This invoice has no discount to approve' });
  if (record.status !== 'Pending') {
    return res.status(409).json({ success: false, message: `This discount was already ${record.status.toLowerCase()}` });
  }
  const decision = req.body?.decision;
  if (!['approve', 'reject'].includes(decision)) {
    return res.status(400).json({ success: false, message: 'Choose approve or reject' });
  }
  // The decision is on the discount that was on screen. If it was changed since, the
  // person deciding has not seen what they would be deciding on.
  if (!req.body?.signature || req.body.signature !== record.signature || record.signature !== manualDiscountOf(payload).signature) {
    return res.status(409).json({ success: false, message: 'This discount changed after you opened it. Reload the invoice and review it again.' });
  }
  const note = String(req.body?.note || '').trim().slice(0, 500);
  const next = {
    ...record,
    status: decision === 'approve' ? 'Approved' : 'Rejected',
    decidedBy: req.staff.displayName,
    decidedAt: new Date().toISOString(),
    ...(note ? { note } : {}),
  };
  await invoice.update({ payload: { ...payload, discountApproval: next } });
  await notifyRoles(
    ['store_manager'],
    decision === 'approve'
      ? `The discount on ${invoice.customerName}'s invoice ${invoice.invoiceNumber} was approved. You can now send and download it.`
      : `The discount on ${invoice.customerName}'s invoice ${invoice.invoiceNumber} was rejected${note ? `: ${note}` : '.'}`,
    { invoiceNumber: invoice.invoiceNumber, event: 'discount_decision', decision, ...(note ? { note } : {}) }
  );
  res.json({ success: true, data: { invoice: formatSentInvoice(invoice) } });
}));

// Archiving takes an invoice (or just its order sheet) out of every list
// without deleting it. Unlike deleting, it is allowed once Accounts have
// approved the invoice, because nothing is removed from the books. Only work a
// tailor is in the middle of must be stopped first. Send { archived: false }
// to restore.
const ARCHIVE_BLOCKING_STATUSES = ['Assigned', 'In Progress'];
const archiveBlockedByWork = (payload) => {
  const status = payload.orderSheet?.status;
  return ARCHIVE_BLOCKING_STATUSES.includes(status)
    ? `This order is ${status.toLowerCase()} in production. Stop it there before archiving.`
    : null;
};

router.patch('/invoices/:invoiceNumber/archive', requireRole('owner', 'admin'), asyncHandler(async (req, res) => {
  const invoice = await SentInvoice.findOne({ where: { invoiceNumber: req.params.invoiceNumber } });
  if (!invoice) return res.status(404).json({ success: false, message: 'Invoice not found' });
  const payload = invoice.payload || {};
  const archiving = req.body?.archived !== false;

  if (archiving) {
    if (payload.archivedAt) return res.status(409).json({ success: false, message: 'That invoice is already archived' });
    const blocked = archiveBlockedByWork(payload);
    if (blocked) return res.status(409).json({ success: false, message: blocked });
    await invoice.update({ payload: { ...payload, archivedAt: new Date().toISOString(), archivedByName: req.staff.displayName } });
  } else {
    if (!payload.archivedAt) return res.status(409).json({ success: false, message: 'That invoice is not archived' });
    const { archivedAt: _at, archivedByName: _by, ...restored } = payload;
    await invoice.update({ payload: restored });
  }
  await notifyRoles(['owner', 'admin'],
    `${req.staff.displayName} ${archiving ? 'archived' : 'restored'} invoice ${invoice.invoiceNumber} for ${invoice.customerName}.`,
    { invoiceNumber: invoice.invoiceNumber, event: archiving ? 'invoice_archived' : 'invoice_restored' });
  res.json({ success: true, message: archiving ? 'Invoice archived' : 'Invoice restored', data: { invoiceNumber: invoice.invoiceNumber, archived: archiving } });
}));

router.patch('/invoices/:invoiceNumber/order-sheet/archive', requireRole('owner', 'admin'), asyncHandler(async (req, res) => {
  const invoice = await SentInvoice.findOne({ where: { invoiceNumber: req.params.invoiceNumber } });
  if (!invoice) return res.status(404).json({ success: false, message: 'Invoice not found' });
  const payload = invoice.payload || {};
  const sheet = payload.orderSheet;
  if (!sheet) return res.status(404).json({ success: false, message: 'This invoice has no order sheet' });
  const archiving = req.body?.archived !== false;

  let nextSheet;
  if (archiving) {
    if (sheet.archivedAt) return res.status(409).json({ success: false, message: 'That order sheet is already archived' });
    const blocked = archiveBlockedByWork(payload);
    if (blocked) return res.status(409).json({ success: false, message: blocked });
    nextSheet = { ...sheet, archivedAt: new Date().toISOString(), archivedByName: req.staff.displayName };
  } else {
    if (!sheet.archivedAt) return res.status(409).json({ success: false, message: 'That order sheet is not archived' });
    const { archivedAt: _at, archivedByName: _by, ...restored } = sheet;
    nextSheet = restored;
  }
  await invoice.update({ payload: { ...payload, orderSheet: nextSheet } });
  await notifyRoles(['owner', 'admin'],
    `${req.staff.displayName} ${archiving ? 'archived' : 'restored'} the order sheet for ${invoice.invoiceNumber}.`,
    { invoiceNumber: invoice.invoiceNumber, event: archiving ? 'order_sheet_archived' : 'order_sheet_restored' });
  res.json({
    success: true,
    message: archiving ? 'Order sheet archived' : 'Order sheet restored',
    data: { invoice: invoiceForStaff(invoice, req.staff) },
  });
}));

// Deleting an order sheet removes it for good; the invoice stays, ready for a
// new sheet. It is refused once Production have started on it or any fabric
// has been released against it, since stock taken out is not put back by a
// delete. An order-sheet-only record (no invoice behind it) goes entirely.
router.delete('/invoices/:invoiceNumber/order-sheet', requireRole('owner', 'admin'), asyncHandler(async (req, res) => {
  // The checks and the removal happen on one locked row, so fabric released or
  // work started a moment earlier cannot slip past them.
  let outcome;
  await db.sequelize.transaction(async (transaction) => {
    const invoice = await SentInvoice.findOne({ where: { invoiceNumber: req.params.invoiceNumber }, transaction, lock: transaction.LOCK.UPDATE });
    if (!invoice) { const error = new Error('Invoice not found'); error.status = 404; throw error; }
    const payload = invoice.payload || {};
    const sheet = payload.orderSheet;
    if (!sheet?.status) { const error = new Error('This invoice has no order sheet'); error.status = 404; throw error; }
    if (!['Order Sheet Confirmed', 'Assigned', 'Stopped'].includes(sheet.status)) {
      const error = new Error(`This order sheet is already ${String(sheet.status).toLowerCase()} in production. Stop it there before deleting it.`);
      error.status = 409;
      throw error;
    }
    const released = sheet.fabricAllocated || (Array.isArray(sheet.items) && sheet.items.some((item) => item.fabricAllocated));
    if (released) {
      const error = new Error('Fabric has already been released for this order sheet, so it cannot be deleted.');
      error.status = 409;
      throw error;
    }
    if (payload.orderSheetOnly) {
      await invoice.destroy({ transaction });
      outcome = { invoice, removedInvoice: true };
      return;
    }
    const { orderSheet: _removed, ...rest } = payload;
    await invoice.update({ payload: rest }, { transaction });
    outcome = { invoice, removedInvoice: false };
  });
  const { invoice, removedInvoice } = outcome;
  await JobComment.destroy({ where: { invoiceNumber: invoice.invoiceNumber } });
  await notifyRoles(['owner', 'admin'],
    removedInvoice
      ? `${req.staff.displayName} deleted the order sheet ${invoice.invoiceNumber} for ${invoice.customerName}.`
      : `${req.staff.displayName} deleted the order sheet for ${invoice.invoiceNumber}.`,
    { invoiceNumber: invoice.invoiceNumber, event: 'order_sheet_deleted' });
  res.json({
    success: true,
    message: 'Order sheet deleted',
    data: removedInvoice ? { removedInvoice: true, invoiceNumber: invoice.invoiceNumber } : { invoice: invoiceForStaff(invoice, req.staff) },
  });
}));

router.delete('/invoices/:invoiceNumber', requireRole('owner', 'admin'), asyncHandler(async (req, res) => {
  const invoice = await SentInvoice.findOne({ where: { invoiceNumber: req.params.invoiceNumber } });
  if (!invoice) return res.status(404).json({ success: false, message: 'Invoice not found' });

  const payload = invoice.payload || {};

  // Settled with Henry on 13 August: once Accounts have approved an invoice it
  // is part of the books and cannot be deleted, by anyone. Correct it, or raise
  // a credit against it.
  if (payload.accountApprovalStatus === 'Approved') {
    return res.status(409).json({
      success: false,
      message: 'Accounts have approved this invoice, so it can no longer be deleted',
    });
  }

  // An order already being worked is not something to make disappear from
  // under Production; it has to be stopped there first.
  const sheetStatus = payload.orderSheet?.status;
  if (sheetStatus && !['Order Sheet Confirmed'].includes(sheetStatus)) {
    return res.status(409).json({
      success: false,
      message: `This order is already ${sheetStatus.toLowerCase()} in production. Stop it there before deleting the invoice.`,
    });
  }

  // The order and its order sheet live inside this record, so they go with it;
  // the job's comment thread belonged to them and goes too.
  await invoice.destroy();
  await JobComment.destroy({ where: { invoiceNumber: invoice.invoiceNumber } });
  await notifyRoles(['accounts', 'owner', 'admin'],
    `${req.staff.displayName} deleted invoice ${invoice.invoiceNumber} for ${invoice.customerName}.`,
    { event: 'invoice_deleted' });

  res.json({ success: true, message: 'Invoice deleted' });
}));

// An order item can be worked by more than one tailor — a suit's jacket and
// trousers are rarely the same pair of hands — so assignment is per item and
// holds a list. The top-level tailor is kept in step with the first of them,
// because the board and the tracking page were built around a single name.
const MAX_TAILORS_PER_ITEM = 10;

const orderSheetOf = (invoice) => (invoice.payload || {}).orderSheet || {};

const saveOrderSheet = async (invoice, orderSheet) => {
  const payload = invoice.payload || {};
  await invoice.update({ payload: { ...payload, orderSheet } });
  return orderSheet;
};

// The Inventory Officer is the one who releases fabric to Production, so they
// choose which fabric (and how much) each garment takes as well as releasing it.
// Only the selection is written here; stock moves in /fabrics/allocate. A
// garment whose fabric has already been released is left as it is, and nothing
// changes once the order is completed.
router.patch('/jobs/:invoiceNumber/fabrics', requireRole('inventory_manager', 'production_manager', 'owner', 'admin'), asyncHandler(async (req, res) => {
  const invoice = await SentInvoice.findOne({ where: { invoiceNumber: req.params.invoiceNumber } });
  if (!invoice) return res.status(404).json({ success: false, message: 'Order not found' });
  const sheet = orderSheetOf(invoice);
  if (!sheet?.status) return res.status(404).json({ success: false, message: 'This order has no order sheet yet' });
  if (PRODUCTION_ASSIGNMENT_LOCKED_STATUSES.has(sheet.status) && !mayCorrectFinishedJob(req.staff)) {
    return res.status(409).json({ success: false, message: 'Fabric is locked once the order is completed' });
  }
  const items = Array.isArray(sheet.items) && sheet.items.length ? [...sheet.items] : null;
  if (!items) return res.status(409).json({ success: false, message: 'This order has no garments to assign fabric to' });

  const requested = Array.isArray(req.body?.items) ? req.body.items : [];
  if (!requested.length) return res.status(400).json({ success: false, message: 'Say which garment the fabric is for' });
  const knownFabrics = new Map((await Fabric.findAll({ attributes: ['id', 'name', 'unit'] })).map((fabric) => [String(fabric.id), fabric]));
  const submitting = req.body?.submit === true && ['production_manager', 'owner', 'admin'].includes(req.staff?.role);
  const requestedItems = [];

  for (const entry of requested) {
    const index = Number(entry.index);
    if (!Number.isInteger(index) || index < 0 || index >= items.length) {
      return res.status(400).json({ success: false, message: `There is no item ${index + 1} on this order` });
    }
    if (items[index].fabricAllocated) {
      return res.status(409).json({ success: false, message: `Fabric has already been released for ${items[index].item || `item ${index + 1}`}` });
    }
    const lines = Array.isArray(entry.fabrics) ? entry.fabrics : [];
    const clean = [];
    for (const line of lines) {
      if (line?.clientSupplied) {
        // "Private supplied" is fabric the shop sources outside inventory: like
        // the customer's own, nothing is taken from stock for it.
        clean.push({ clientSupplied: true, ...(line.privateSupplied ? { privateSupplied: true, name: 'Private supplied' } : { name: 'Client supplied' }), ...(line.departmentKey ? { departmentKey: String(line.departmentKey) } : {}) });
        continue;
      }
      const fabric = knownFabrics.get(String(line?.fabricId));
      const quantity = Number(line?.quantity);
      if (!fabric) return res.status(400).json({ success: false, message: 'One of those fabrics is not in the inventory' });
      if (!Number.isFinite(quantity) || quantity <= 0) {
        return res.status(400).json({ success: false, message: `Say how much ${fabric.name} is needed` });
      }
      clean.push({
        fabricId: fabric.id,
        name: fabric.name,
        unit: fabric.unit,
        quantity: inventoryDecimal(quantity),
        ...(line.departmentKey ? { departmentKey: String(line.departmentKey) } : {}),
      });
    }
    const [first] = clean;
    // Fabric that does not come out of stock (the client's own, or sourced
    // privately) has nothing to deduct, so Inventory releasing it only marks the
    // garment as done. Anything drawn from stock is released by /fabrics/allocate.
    const releasingWithoutStock = entry.release === true;
    if (releasingWithoutStock) {
      if (!['inventory_manager', 'owner', 'admin'].includes(req.staff?.role)) {
        return res.status(403).json({ success: false, message: 'Only Inventory, the Owner or Admin can release fabric' });
      }
      if (!clean.length || clean.some((line) => !line.clientSupplied)) {
        return res.status(400).json({ success: false, message: 'Only client supplied or private supplied fabric can be released without stock' });
      }
    }
    // Production choosing fabric is a request: nothing leaves stock until the
    // Inventory Officer approves it by releasing it. Sending it records who
    // asked and what for, and tells Inventory there is something to look at.
    const askingForStock = submitting && clean.some((line) => line.fabricId);
    items[index] = {
      ...items[index],
      fabrics: clean,
      fabric: first?.clientSupplied ? (first.privateSupplied ? 'Private supplied' : 'Client supplied') : first?.name || '',
      fabricId: first?.fabricId || '',
      fabricUnit: first?.unit || '',
      fabricUsage: first?.quantity || '',
      ...(releasingWithoutStock ? { fabricAllocated: true, fabricAllocatedAt: new Date().toISOString(), fabricAllocations: [], fabricReleasedBy: req.staff?.displayName || '' } : {}),
      ...(askingForStock ? {
        fabricRequest: {
          status: 'Pending',
          requestedBy: req.staff?.displayName || 'Production',
          requestedAt: new Date().toISOString(),
          fabrics: clean,
        },
      } : {}),
    };
    if (askingForStock) requestedItems.push(items[index].item || `item ${index + 1}`);
  }

  const nextSheet = await withFabricHold({
    ...sheet,
    items,
    fabrics: items.flatMap((item) => item.fabrics || []),
    // Mirrored for the board, as /fabrics/allocate does: true once every garment
    // with fabric chosen has had it released.
    ...(requested.some((entry) => entry.release === true) ? {
      fabricAllocated: items.every((entry) => entry.fabricAllocated || !(entry.fabrics || []).some((fabric) => fabric.fabricId || fabric.clientSupplied)),
    } : {}),
    updatedAt: new Date().toISOString(),
  });
  await saveOrderSheet(invoice, nextSheet);
  if (requestedItems.length) {
    await notifyRoles(
      ['inventory_manager'],
      `${req.staff?.displayName || 'Production'} chose fabric for ${requestedItems.join(', ')} on ${invoice.invoiceNumber}. Approve it to release the fabric.`,
      { invoiceNumber: invoice.invoiceNumber, event: 'fabric_requested' }
    );
  }
  res.json({ success: true, data: { orderSheet: nextSheet } });
}));

// Inventory (or the Owner/Admin) turns a request down. Nothing leaves stock;
// Production is told, and picks again.
router.patch('/jobs/:invoiceNumber/fabrics/decline', requireRole('inventory_manager', 'owner', 'admin'), asyncHandler(async (req, res) => {
  const invoice = await SentInvoice.findOne({ where: { invoiceNumber: req.params.invoiceNumber } });
  if (!invoice) return res.status(404).json({ success: false, message: 'Order not found' });
  const sheet = orderSheetOf(invoice);
  const items = Array.isArray(sheet.items) ? [...sheet.items] : [];
  const index = Number(req.body?.index);
  if (!Number.isInteger(index) || index < 0 || index >= items.length) {
    return res.status(400).json({ success: false, message: 'Say which garment this is for' });
  }
  const item = items[index];
  if (item.fabricAllocated) return res.status(409).json({ success: false, message: 'This fabric has already been released' });
  if (item.fabricRequest?.status !== 'Pending') return res.status(409).json({ success: false, message: 'There is no fabric request waiting on this garment' });
  const reason = String(req.body?.reason || '').trim().slice(0, 300);
  items[index] = {
    ...item,
    fabricRequest: { ...item.fabricRequest, status: 'Declined', declinedBy: req.staff?.displayName || '', declinedAt: new Date().toISOString(), declineReason: reason },
  };
  const nextSheet = { ...sheet, items, updatedAt: new Date().toISOString() };
  await saveOrderSheet(invoice, nextSheet);
  await notifyRoles(
    ['production_manager'],
    `${req.staff?.displayName || 'Inventory'} declined the fabric for ${item.item || `item ${index + 1}`} on ${invoice.invoiceNumber}${reason ? `: ${reason}` : '.'} Choose another.`,
    { invoiceNumber: invoice.invoiceNumber, event: 'fabric_declined' }
  );
  res.json({ success: true, data: { orderSheet: nextSheet } });
}));

router.patch('/jobs/:invoiceNumber/assignments', requireRole('production_manager', 'owner', 'admin'), asyncHandler(async (req, res) => {
  const invoice = await SentInvoice.findOne({ where: { invoiceNumber: req.params.invoiceNumber } });
  if (!invoice) return res.status(404).json({ success: false, message: 'Order not found' });

  const sheet = orderSheetOf(invoice);
  const previouslyAssigned = new Set([
    ...(Array.isArray(sheet.items) ? sheet.items.flatMap((item) => item.tailors || []) : []),
    ...(Array.isArray(sheet.tailors) ? sheet.tailors : []),
    ...(sheet.tailor && sheet.tailor !== 'Unassigned' ? [sheet.tailor] : []),
  ]);
  // Legacy sheets stored fabric at the order level. The first assignment
  // promotes them to an item array, so copy those fields into item 0 rather
  // than silently dropping the selected fabric during that conversion.
  const legacyFabrics = Array.isArray(sheet.fabrics) && sheet.fabrics.length
    ? sheet.fabrics
    : (sheet.fabricId || sheet.fabric === 'Client supplied'
      ? [{
        fabricId: sheet.fabricId || '',
        name: sheet.fabric || '',
        unit: sheet.fabricUnit || '',
        quantity: sheet.fabricUsage || '',
        clientSupplied: sheet.fabric === 'Client supplied',
      }]
      : []);
  const items = Array.isArray(sheet.items) && sheet.items.length ? [...sheet.items] : [{
    item: sheet.item || '',
    delivery: sheet.delivery || '',
    fabrics: legacyFabrics,
    fabric: sheet.fabric || '',
    fabricId: sheet.fabricId || '',
    fabricUnit: sheet.fabricUnit || '',
    fabricUsage: sheet.fabricUsage || '',
  }];
  const requested = Array.isArray(req.body?.items) ? req.body.items : [];

  if (req.staff.role === 'production_manager' && PRODUCTION_ASSIGNMENT_LOCKED_STATUSES.has(sheet.status)) {
    return res.status(409).json({ success: false, message: COMPLETED_JOB_MESSAGE });
  }

  // Assignments and unallocated fabric may change until the job is completed,
  // and after that only an Owner or Admin may correct them.
  if (PRODUCTION_ASSIGNMENT_LOCKED_STATUSES.has(sheet.status) && !mayCorrectFinishedJob(req.staff)) {
    const triesToChangeFabric = requested.some((entry) => {
      if (!Array.isArray(entry.fabrics)) return false;
      const index = Number(entry.index);
      const currentFabrics = Array.isArray(items[index]?.fabrics) ? items[index].fabrics : [];
      return JSON.stringify(entry.fabrics) !== JSON.stringify(currentFabrics);
    });
    if (triesToChangeFabric) {
      return res.status(409).json({
        success: false,
        message: 'Fabric is locked once the order is completed',
      });
    }
  }

  // A tailor whose date for work they already had is moved is told, apart from being newly assigned.
  const dueChanges = [];
  for (const entry of requested) {
    const index = Number(entry.index);
    if (!Number.isInteger(index) || index < 0 || index >= items.length) {
      return res.status(400).json({ success: false, message: `There is no item ${index + 1} on this order` });
    }
    // Either the new form (a list of { tailor, department, pieces, dueDate }, so
    // an item's pieces can be shared among tailors, each with a date of their
    // own) or the older one (just names).
    const departmentsOfItem = Array.isArray(items[index].departments) ? items[index].departments : [];
    const itemPieces = Math.max(1, Math.floor(Number(items[index].pieces) || 1));
    const assignments = Array.isArray(entry.tailorAssignments)
      ? entry.tailorAssignments.map((line) => ({
        tailor: String(line?.tailor || '').trim(),
        department: String(line?.department || '').trim(),
        pieces: line?.pieces === undefined || line?.pieces === null || line?.pieces === '' ? null : Number(line.pieces),
        dueDate: /^\d{4}-\d{2}-\d{2}$/.test(String(line?.dueDate || '')) ? String(line.dueDate) : '',
      })).filter((line) => line.tailor)
      : null;
    const names = assignments
      ? [...new Set(assignments.map((line) => line.tailor))]
      : [...new Set((entry.tailors || []).map((name) => String(name).trim()).filter(Boolean))];
    if (names.length > MAX_TAILORS_PER_ITEM) {
      return res.status(400).json({
        success: false,
        message: `An item can be shared between at most ${MAX_TAILORS_PER_ITEM} tailors`,
      });
    }
    if (names.length) {
      const departments = Array.isArray(items[index].departments) ? items[index].departments : [];
      if (!departments.length) {
        return res.status(409).json({ success: false, message: `Assign a department to item ${index + 1} before choosing a tailor` });
      }
      const staffTailors = await StaffUser.findAll({
        where: { displayName: { [Op.in]: names }, role: 'tailor', status: 'active' },
        attributes: ['displayName', 'tailorDepartment', 'tailorDepartments'],
      });
      const byName = new Map(staffTailors.map((tailor) => [tailor.displayName, tailor]));
      const invalid = assignments
        ? assignments.find((line) => !departments.includes(line.department)
          || !byName.has(line.tailor) || !tailorDepartmentsOf(byName.get(line.tailor)).includes(line.department))
        : names.find((name) => !byName.has(name) || !departments.some((department) => tailorDepartmentsOf(byName.get(name)).includes(department)));
      if (invalid) {
        const who = assignments ? invalid.tailor : invalid;
        return res.status(400).json({ success: false, message: `${who} is not an active tailor in this item's department` });
      }
    }
    if (assignments) {
      // The pieces handed to tailors in one department can never come to more than
      // the item has. Each department is counted on its own, because a two-piece
      // suit's jacket and trouser tailors each make all of its pieces.
      for (const department of departmentsOfItem) {
        const lines = assignments.filter((line) => line.department === department);
        if (new Set(lines.map((line) => line.tailor)).size !== lines.length) {
          return res.status(400).json({ success: false, message: `A tailor is listed twice for item ${index + 1}` });
        }
        for (const line of lines) {
          if (line.pieces === null) {
            if (lines.length > 1) {
              return res.status(400).json({ success: false, message: `Say how many pieces ${line.tailor} is making` });
            }
            line.pieces = itemPieces;
          }
          if (!Number.isInteger(line.pieces) || line.pieces < 1) {
            return res.status(400).json({ success: false, message: `${line.tailor}'s pieces must be a whole number of at least 1` });
          }
        }
        const total = lines.reduce((sum, line) => sum + line.pieces, 0);
        if (total > itemPieces) {
          return res.status(400).json({
            success: false,
            message: `The pieces assigned come to ${total}, but ${items[index].item || `item ${index + 1}`} has only ${itemPieces}`,
          });
        }
      }
    }
    // Work handed out, or added to, has not been done yet: an earlier "ready"
    // from that tailor or for that department no longer covers it.
    const current = items[index];
    const had = (tailor, department) => {
      const line = (current.tailorAssignments || []).find((entry) => entry.tailor === tailor && entry.department === department);
      if (line) return Number(line.pieces) || 0;
      return !(current.tailorAssignments || []).length && (current.tailors || []).includes(tailor) ? itemPieces : 0;
    };
    const grown = assignments
      ? assignments.filter((line) => line.pieces > had(line.tailor, line.department))
      : names.filter((name) => !(current.tailors || []).includes(name)).map((tailor) => ({ tailor }));
    // An Owner or Admin correcting a finished job is fixing the record, so what
    // was marked ready stays.
    if (grown.length && !PRODUCTION_ASSIGNMENT_LOCKED_STATUSES.has(sheet.status)) {
      const staleTailors = new Set(grown.map((line) => line.tailor));
      // Names alone say nothing about departments, so all of the garment's reopen.
      const staleDepartments = new Set(grown.flatMap((line) => (line.department ? [line.department] : departmentsOfItem)));
      const dropping = (record, stale) => (record ? Object.fromEntries(Object.entries(record).filter(([key]) => !stale.has(key))) : record);
      items[index] = {
        ...current,
        ...Object.fromEntries(['tailorReadyAt', 'tailorReadyBy'].filter((field) => current[field]).map((field) => [field, dropping(current[field], staleTailors)])),
        ...Object.fromEntries(['departmentReady', 'departmentReadyAt', 'departmentReadyBy'].filter((field) => current[field]).map((field) => [field, dropping(current[field], staleDepartments)])),
      };
    }
    // The day Production gave each tailor their pieces decides which week's target they
    // count in, so it is kept: for every batch of pieces, when it was handed over. More
    // pieces handed to the same tailor later are a batch of their own, with their own day.
    const allocatedNow = new Date().toISOString();
    const stampedAssignments = assignments ? assignments.map((line) => {
      const before = (current.tailorAssignments || []).find((entry) => entry.tailor === line.tailor && entry.department === line.department);
      if (before && line.dueDate && before.dueDate !== line.dueDate) dueChanges.push({ tailor: line.tailor, item: items[index].item || `item ${index + 1}`, from: before.dueDate || '', to: line.dueDate });
      let batches = before
        ? (Array.isArray(before.allocations) && before.allocations.length ? before.allocations.map((batch) => ({ ...batch })) : [{ at: before.assignedAt || '', pieces: Number(before.pieces) || 0 }])
        : [];
      let have = batches.reduce((sum, batch) => sum + (Number(batch.pieces) || 0), 0);
      if (line.pieces > have) batches.push({ at: allocatedNow, pieces: line.pieces - have });
      // Fewer pieces than before take back the most recently handed over first.
      while (have > line.pieces && batches.length) {
        const last = batches[batches.length - 1];
        const cut = Math.min(Number(last.pieces) || 0, have - line.pieces);
        last.pieces = (Number(last.pieces) || 0) - cut;
        have -= cut;
        if (last.pieces <= 0) batches.pop();
      }
      batches = batches.filter((batch) => (Number(batch.pieces) || 0) > 0);
      return { ...line, allocations: batches, assignedAt: batches[0]?.at || allocatedNow };
    }) : null;
    // Names alone (an older form of the request): each tailor's day, kept once given.
    const stampedNames = !assignments ? Object.fromEntries(names
      .map((name) => [name, (current.tailorAssignedAt || {})[name] || ((current.tailors || []).includes(name) ? '' : allocatedNow)])
      .filter(([, at]) => at)) : null;
    const { tailorAssignments: previousAssignments, ...itemWithoutAssignments } = items[index];
    items[index] = {
      ...(assignments ? items[index] : itemWithoutAssignments),
      tailors: names,
      ...(stampedNames ? { tailorAssignedAt: stampedNames } : {}),
      ...(assignments ? {
        tailorAssignments: stampedAssignments,
        // Every tailor works to their own date now; the garment-wide and
        // per-department dates are no longer used for this item.
        tailorDueDate: '',
        tailorDueDates: {},
      } : {}),
      ...(!assignments && entry.tailorDueDate !== undefined ? { tailorDueDate: entry.tailorDueDate } : {}),
      // A date for each department, so every tailor on a garment keeps a
      // deadline of their own. Only the garment's own departments, and only
      // real dates, are kept; there is no limit tied to the delivery date.
      ...(!assignments && entry.tailorDueDates && typeof entry.tailorDueDates === 'object' && !Array.isArray(entry.tailorDueDates) ? {
        tailorDueDates: Object.fromEntries(Object.entries(entry.tailorDueDates)
          .filter(([department, date]) => (Array.isArray(items[index].departments) ? items[index].departments : []).includes(department)
            && /^\d{4}-\d{2}-\d{2}$/.test(String(date || '')))),
      } : {}),
      ...(Array.isArray(entry.fabrics) ? { fabrics: entry.fabrics } : {}),
    };
  }

  // Assigning anyone at all is entering production, so the same gate applies
  // — but only for the item(s) actually being assigned. A missing department
  // tag on some other item elsewhere on the order used to block assigning a
  // tailor to this one, which had nothing to do with it.
  const requestedIndexes = new Set(requested.map((entry) => Number(entry.index)));
  const nowAssigned = items.some((item, index) => requestedIndexes.has(index) && (item.tailors || []).length);
  if (nowAssigned) {
    // Mutated directly onto `sheet`, not just the scoped copy below, so it is
    // still there when `nextSheet` is built from `sheet` further down — the
    // sheet only needs backfilling once, not on every assignment check.
    const measurementBackfill = await measurementsFromCustomer(sheet);
    if (measurementBackfill) Object.assign(sheet, measurementBackfill);

    const settings = await readSetting(SETTINGS_KEY, {});
    const releasePercent = Number(settings.paymentReleasePercent ?? DEFAULT_SETTINGS.paymentReleasePercent);
    const scopedSheet = { ...sheet, items: items.filter((_, index) => requestedIndexes.has(index)) };
    // Fabric the garments being started still need must be in stock, as it is now.
    const fabricIssue = (await withFabricHold(scopedSheet)).fabricHold?.reason || null;
    const blocked = productionBlockReason(invoice, scopedSheet, releasePercent) || fabricIssue;
    if (blocked && !sheet.productionOverride) {
      return res.status(409).json({ success: false, message: blocked });
    }
  }

  const everyone = [...new Set(items.flatMap((item) => item.tailors || []))];
  const nextSheet = {
    ...sheet,
    items,
    tailor: everyone[0] || 'Unassigned',
    tailors: everyone,
    // Each item carries its own due date; the order-level one is the earliest
    // of them, for the board and any older reader of the single field.
    tailorDueDate: items.flatMap((item) => [item.tailorDueDate, ...Object.values(item.tailorDueDates || {}), ...(item.tailorAssignments || []).map((line) => line.dueDate)]).filter(Boolean).sort()[0] || sheet.tailorDueDate || '',
    // Taking the last tailor off puts the order back to waiting for one, so
    // it reads "Ready to Assign" again and the store can still edit it.
    status: everyone.length && sheet.status === 'Order Sheet Confirmed'
      ? 'Assigned'
      : (!everyone.length && sheet.status === 'Assigned' ? 'Order Sheet Confirmed' : sheet.status),
    updatedAt: new Date().toISOString(),
  };
  await saveOrderSheet(invoice, nextSheet);

  // Fabric Inventory released before a tailor was named is recorded as "not
  // assigned yet"; now that there is one, the record names them.
  for (const [index, item] of items.entries()) {
    const [firstTailor] = item.tailors || [];
    if (firstTailor && requestedIndexes.has(index)) {
      await InventoryAllocation.update(
        { tailorName: firstTailor },
        { where: { invoiceNumber: invoice.invoiceNumber, itemIndex: index, tailorName: NO_TAILOR_YET } },
      );
    }
  }

  const newlyAssigned = everyone.filter((name) => !previouslyAssigned.has(name));
  const assignedStaff = newlyAssigned.length ? await StaffUser.findAll({
    where: { displayName: { [Op.in]: newlyAssigned }, role: 'tailor', status: 'active' },
    attributes: ['id', 'displayName'],
  }) : [];
  const tailorIdsByName = new Map(assignedStaff.map((tailor) => [tailor.displayName, tailor.id]));
  for (const name of newlyAssigned) {
    await notifyRoles(['tailor'],
      `You were assigned work on ${invoice.customerName}'s order (${invoice.invoiceNumber}).`,
      {
        invoiceNumber: invoice.invoiceNumber,
        tailorId: tailorIdsByName.get(name),
        tailorName: name,
        event: 'tailor_assigned',
      });
  }

  const movedTailors = [...new Set(dueChanges.map((change) => change.tailor))].filter((name) => !newlyAssigned.includes(name));
  if (movedTailors.length) {
    const movedStaff = await StaffUser.findAll({ where: { displayName: { [Op.in]: movedTailors }, role: 'tailor', status: 'active' }, attributes: ['id', 'displayName'] });
    const movedIds = new Map(movedStaff.map((tailor) => [tailor.displayName, tailor.id]));
    for (const name of movedTailors) {
      const mine = dueChanges.filter((change) => change.tailor === name);
      await notifyRoles(['tailor'],
        `Your due date changed on ${invoice.customerName}'s order (${invoice.invoiceNumber}): ${mine.map((change) => `${change.item} is now due ${change.to}`).join(', ')}.`,
        { invoiceNumber: invoice.invoiceNumber, tailorId: movedIds.get(name), tailorName: name, event: 'due_date_changed' });
    }
  }
  if (dueChanges.length) {
    await notifyRoles(['owner', 'admin', 'production_manager', 'store_manager'],
      `${req.staff.displayName} changed a tailor's due date on ${invoice.customerName}'s order (${invoice.invoiceNumber}): ${dueChanges.map((change) => `${change.tailor} · ${change.item} → ${change.to}`).join(', ')}.`,
      { invoiceNumber: invoice.invoiceNumber, event: 'due_date_changed' });
  }

  res.json({ success: true, data: { orderSheet: nextSheet } });
}));

// The production manager marks each tailor's finished work out of ten. The
// score belongs to the tailor and the item, not to the order as a whole.
router.patch('/jobs/:invoiceNumber/scores', requireRole('production_manager', 'owner', 'admin'), asyncHandler(async (req, res) => {
  const invoice = await SentInvoice.findOne({ where: { invoiceNumber: req.params.invoiceNumber } });
  if (!invoice) return res.status(404).json({ success: false, message: 'Order not found' });

  const sheet = orderSheetOf(invoice);
  if (!['Ready', 'Ready for Collection'].includes(sheet.status)) {
    return res.status(409).json({
      success: false,
      message: 'Work can only be scored once it has been marked ready',
    });
  }

  const items = Array.isArray(sheet.items) && sheet.items.length ? [...sheet.items] : [{ item: sheet.item || '' }];
  const requested = Array.isArray(req.body?.scores) ? req.body.scores : [];

  for (const entry of requested) {
    const index = Number(entry.itemIndex);
    const tailor = String(entry.tailor || '').trim();
    const score = Number(entry.score);
    if (!Number.isInteger(index) || index < 0 || index >= items.length) {
      return res.status(400).json({ success: false, message: `There is no item ${index + 1} on this order` });
    }
    if (!tailor) return res.status(400).json({ success: false, message: 'Say which tailor the score is for' });
    if (!Number.isFinite(score) || score < 0 || score > 10) {
      return res.status(400).json({ success: false, message: 'A score runs from 0 to 10' });
    }
    if (!(items[index].tailors || []).includes(tailor)) {
      return res.status(400).json({ success: false, message: `${tailor} did not work on item ${index + 1}` });
    }
    // A tailor holding the garment in several departments is scored in each of
    // them on its own; a score for one never stands for another.
    const department = String(entry.department || '').trim();
    if (department) {
      const shares = Array.isArray(items[index].tailorAssignments) ? items[index].tailorAssignments : [];
      let held = [...new Set(shares.filter((line) => line.tailor === tailor).map((line) => line.department))];
      if (!shares.length) {
        // An older garment that only names its tailor: the departments of it they work in.
        const person = await StaffUser.findOne({ where: { displayName: tailor, role: 'tailor' } });
        const theirs = person ? tailorDepartmentsOf(person) : [];
        held = (Array.isArray(items[index].departments) ? items[index].departments : []).filter((key) => theirs.includes(key));
      }
      if (!held.includes(department)) {
        return res.status(400).json({ success: false, message: `${tailor} did not work in that department on item ${index + 1}` });
      }
      items[index] = {
        ...items[index],
        departmentScores: {
          ...(items[index].departmentScores || {}),
          [department]: {
            ...((items[index].departmentScores || {})[department] || {}),
            [tailor]: { score, by: req.staff.displayName, at: new Date().toISOString() },
          },
        },
      };
      continue;
    }
    items[index] = {
      ...items[index],
      scores: {
        ...(items[index].scores || {}),
        [tailor]: { score, by: req.staff.displayName, at: new Date().toISOString() },
      },
    };
  }

  const nextSheet = { ...sheet, items, updatedAt: new Date().toISOString() };
  await saveOrderSheet(invoice, nextSheet);
  res.json({ success: true, data: { orderSheet: nextSheet } });
}));

// Collection. Production marks an order Ready; from there the Store Manager takes
// over. "Ready for Collection" emails the customer and puts the order on the
// collection to-do; "Collected" clears it and closes the order. Both are logged
// against the order with who did it and when.
const collectionStoreAllowed = (staff, invoice) => staff?.role !== 'store_manager'
  || staff.store === 'all'
  || normalizeStoreKey(invoice.store) === normalizeStoreKey(staff.store);

const collectionEmail = ({ invoice, sheet, trackingUrl }) => {
  const store = getTwifStoreDetails(normalizeStoreKey(invoice.store));
  const address = (store.addressLines || []).join(', ');
  const name = escapeHtmlText(invoice.customerName || 'there');
  const subject = `Your order ${invoice.invoiceNumber} is ready for collection`;
  const text = [
    `Hello ${invoice.customerName || 'there'},`,
    '',
    `Your order ${invoice.invoiceNumber}${sheet.item ? ` (${sheet.item})` : ''} is ready for collection at our ${store.label || 'store'}${address ? ` — ${address}` : ''}.`,
    store.phone ? `Questions? Call ${store.phone}.` : '',
    trackingUrl ? `Track your order: ${trackingUrl}` : '',
    '',
    'Thank you for choosing The Way It Fits.',
  ].filter((line, index, all) => line !== '' || all[index - 1] !== '').join('\n');
  const html = `<div style="font-family:Arial,sans-serif;color:#1a1611;max-width:560px;margin:auto;padding:24px">
    <h2 style="margin:0 0 12px">Your order is ready</h2>
    <p>Hello ${name},</p>
    <p>Your order <strong>${escapeHtmlText(invoice.invoiceNumber)}</strong>${sheet.item ? ` (${escapeHtmlText(sheet.item)})` : ''} is ready for collection at our <strong>${escapeHtmlText(store.label || 'store')}</strong>${address ? `, ${escapeHtmlText(address)}` : ''}.</p>
    ${store.phone ? `<p>Questions? Call ${escapeHtmlText(store.phone)}.</p>` : ''}
    ${trackingUrl ? `<p><a href="${escapeHtmlText(trackingUrl)}">Track your order</a></p>` : ''}
    <p>Thank you for choosing The Way It Fits.</p></div>`;
  return { subject, text, html };
};

router.post('/jobs/:invoiceNumber/ready-for-collection', requireRole('store_manager', 'owner', 'admin'), asyncHandler(async (req, res) => {
  const invoice = await SentInvoice.findOne({ where: { invoiceNumber: req.params.invoiceNumber } });
  if (!invoice) return res.status(404).json({ success: false, message: 'Order not found' });
  if (!collectionStoreAllowed(req.staff, invoice)) {
    return res.status(403).json({ success: false, message: 'This order belongs to another store' });
  }
  const sheet = orderSheetOf(invoice);
  if (!['Ready', 'Ready for Collection'].includes(sheet.status)) {
    return res.status(409).json({ success: false, message: 'Production has not marked this order Ready yet' });
  }
  const resend = req.body?.resend === true;
  if (sheet.collectionNotifiedAt && !resend) {
    return res.status(409).json({
      success: false,
      message: `The customer was already told on ${new Date(sheet.collectionNotifiedAt).toLocaleDateString('en-GB')}. Resend to email them again.`,
      data: { alreadyNotified: true, orderSheet: sheet },
    });
  }

  const payload = invoice.payload || {};
  const to = String(invoice.customerEmail || payload.customer?.email || '').trim();
  let emailed = false;
  let emailError = null;
  if (to) {
    const trackingUrl = payload.trackingUrl || (payload.trackingToken ? trackingUrlForToken(payload.trackingToken) : '');
    const message = collectionEmail({ invoice, sheet, trackingUrl });
    const result = await sendEmail({ to, ...message });
    emailed = !!result.success;
    emailError = result.success ? null : (result.error || 'The email could not be sent');
  } else {
    emailError = 'There is no email address on this order';
  }
  const at = new Date().toISOString();
  // The order goes on the to-do whether or not the email went, so a failed send is
  // never lost: the log says it failed and the screen tells the Store Manager to
  // phone the customer, or to resend.
  const entry = { at, by: req.staff.displayName, role: req.staff.role, emailed, to: to || null, resend, ...(emailError ? { emailError } : {}) };
  const nextSheet = {
    ...sheet,
    collectionNotifiedAt: sheet.collectionNotifiedAt || at,
    collectionNotifiedBy: sheet.collectionNotifiedBy || req.staff.displayName,
    collectionLog: [...(Array.isArray(sheet.collectionLog) ? sheet.collectionLog : []), { ...entry, action: resend ? 'Resent' : 'Ready for Collection' }],
    updatedAt: at,
  };
  await saveOrderSheet(invoice, nextSheet);
  await notifyRoles(
    ['owner', 'admin'],
    `${req.staff.displayName} told ${invoice.customerName} that ${invoice.invoiceNumber} is ready for collection${emailed ? '' : ' (no email on file, so tell them by phone)'}.`,
    { invoiceNumber: invoice.invoiceNumber, event: 'ready_for_collection' }
  );
  res.json({
    success: true,
    message: emailed
      ? `${invoice.customerName} has been emailed`
      : to
        ? `Added to the collection to-do, but the email could not be sent (${emailError}). Phone the customer, or resend.`
        : 'Added to the collection to-do. There is no email address, so tell the customer by phone.',
    data: { orderSheet: nextSheet, emailed, emailError },
  });
}));

router.post('/jobs/:invoiceNumber/collected', requireRole('store_manager', 'owner', 'admin'), asyncHandler(async (req, res) => {
  const invoice = await SentInvoice.findOne({ where: { invoiceNumber: req.params.invoiceNumber } });
  if (!invoice) return res.status(404).json({ success: false, message: 'Order not found' });
  if (!collectionStoreAllowed(req.staff, invoice)) {
    return res.status(403).json({ success: false, message: 'This order belongs to another store' });
  }
  const sheet = orderSheetOf(invoice);
  if (sheet.status === 'Completed') {
    return res.status(409).json({ success: false, message: 'This order has already been collected' });
  }
  if (!['Ready', 'Ready for Collection'].includes(sheet.status)) {
    return res.status(409).json({ success: false, message: 'Only an order Production has marked Ready can be collected' });
  }
  const at = new Date().toISOString();
  const nextSheet = {
    ...sheet,
    status: 'Completed',
    collectedAt: at,
    collectedBy: req.staff.displayName,
    collectionLog: [...(Array.isArray(sheet.collectionLog) ? sheet.collectionLog : []), { action: 'Collected', at, by: req.staff.displayName, role: req.staff.role }],
    updatedAt: at,
  };
  await saveOrderSheet(invoice, nextSheet);
  // The customer's own page reads this column, so it shows the order as collected.
  await invoice.update({ orderStatus: customerTrackingStatus('Completed') });
  await notifyRoles(
    ['owner', 'admin'],
    `${invoice.invoiceNumber} for ${invoice.customerName} was collected.`,
    { invoiceNumber: invoice.invoiceNumber, event: 'order_collected' }
  );
  res.json({ success: true, message: `${invoice.invoiceNumber} marked collected`, data: { orderSheet: nextSheet } });
}));

// Owner and Admin can stop an order that is already in production. The order stops
// progressing, no longer counts as active work, and its order sheet can then be
// deleted (once any fabric released to it has been returned). Who stopped it, when
// and from what stage is kept on the sheet.
router.post('/jobs/:invoiceNumber/stop-production', requireRole('owner', 'admin'), asyncHandler(async (req, res) => {
  const invoice = await SentInvoice.findOne({ where: { invoiceNumber: req.params.invoiceNumber } });
  if (!invoice) return res.status(404).json({ success: false, message: 'Order not found' });
  const sheet = orderSheetOf(invoice);
  if (sheet.status === 'Stopped') return res.status(409).json({ success: false, message: 'Production on this order is already stopped' });
  if (!['Assigned', 'In Progress'].includes(sheet.status)) {
    return res.status(409).json({
      success: false,
      message: sheet.status === 'Order Sheet Confirmed'
        ? 'This order has not entered production, so there is nothing to stop. It can be deleted as it is.'
        : 'Only an order that is in production can be stopped',
    });
  }
  const at = new Date().toISOString();
  const reason = String(req.body?.reason || '').trim().slice(0, 500);
  const entry = { action: 'Production stopped', by: req.staff.displayName, role: req.staff.role, at, from: sheet.status, ...(reason ? { reason } : {}) };
  const nextSheet = {
    ...sheet,
    status: 'Stopped',
    stoppedAt: at,
    stoppedBy: req.staff.displayName,
    stoppedByRole: req.staff.role,
    stoppedFromStatus: sheet.status,
    ...(reason ? { stopReason: reason } : {}),
    productionLog: [...(Array.isArray(sheet.productionLog) ? sheet.productionLog : []), entry],
    updatedAt: at,
  };
  await saveOrderSheet(invoice, nextSheet);
  await notifyRoles(
    ['owner', 'admin', 'production_manager', 'store_manager'],
    `${req.staff.displayName} stopped production on ${invoice.invoiceNumber} for ${invoice.customerName}${reason ? `: ${reason}` : '.'}`,
    { invoiceNumber: invoice.invoiceNumber, event: 'production_stopped' }
  );
  res.json({ success: true, message: `Production on ${invoice.invoiceNumber} was stopped`, data: { orderSheet: nextSheet } });
}));

// A stopped order is corrected on its own sheet and sent back to Production as a
// new job. Only measurements, the fit note, departments, design notes and style
// images and videos are taken from the request: the garment, its quantity and its
// fabric stay as they are (Owner and Admin change fabric on the Production page).
// Everything the previous job had gathered is cleared; who stopped it and why
// stays in the production log.
const PREVIOUS_JOB_ITEM_FIELDS = [
  'tailor', 'tailors', 'tailorAssignments', 'tailorAssignedAt', 'tailorDueDate', 'tailorDueDates', 'scores', 'departmentScores',
  'departmentReady', 'departmentReadyAt', 'departmentReadyBy', 'tailorReadyAt', 'tailorReadyBy',
];
const PREVIOUS_JOB_SHEET_FIELDS = [
  ...PREVIOUS_JOB_ITEM_FIELDS, 'readyAt', 'readyBy', 'leadTimeStatus', 'productionNote', 'productionOverride',
  'stoppedAt', 'stoppedBy', 'stoppedByRole', 'stoppedFromStatus', 'stopReason',
  'fabricConfirmedBy', 'fabricConfirmedByRole', 'fabricConfirmedAt',
];
// Once a sheet has been stopped, the store's corrections stay limited to the
// fields below, before it is resubmitted and after.
const wasStopped = (sheet) => sheet.status === 'Stopped'
  || (sheet.status === 'Order Sheet Confirmed' && (sheet.productionLog || []).some((entry) => entry.action === 'Resubmitted to Production'));
// The general save is closed to the store for good once production has been
// stopped, whatever stage the order has reached since. The log is server-owned.
const everStopped = (sheet) => sheet.status === 'Stopped'
  || (sheet.productionLog || []).some((entry) => ['Production stopped', 'Resubmitted to Production'].includes(entry.action));
const without = (source, fields) => Object.fromEntries(Object.entries(source).filter(([key]) => !fields.includes(key)));

// The activity record of garments added to or taken off an order sheet: who, what, when.
const garmentChangeEntries = (added, removed, staff, at) => [
  ...removed.map((item) => ({ action: `Removed garment: ${item.item || 'Garment'} × ${toPositivePieces(item.pieces)}`, by: staff.displayName, role: staff.role, at })),
  ...added.map((item) => ({ action: `Added garment: ${item.item || 'Garment'} × ${toPositivePieces(item.pieces)}`, by: staff.displayName, role: staff.role, at })),
];
const toPositivePieces = (value) => Math.max(1, Math.floor(Number(value) || 1));

router.post('/jobs/:invoiceNumber/resubmit', requireRole('store_manager', 'owner', 'admin'), asyncHandler(async (req, res) => {
  const refuse = (status, message) => Object.assign(new Error(message), { status });
  let outcome;
  await db.sequelize.transaction(async (transaction) => {
    const invoice = await SentInvoice.findOne({ where: { invoiceNumber: req.params.invoiceNumber }, transaction, lock: transaction.LOCK.UPDATE });
    if (!invoice) throw refuse(404, 'Order not found');
    if (req.staff.role === 'store_manager' && req.staff.store !== 'all' && invoice.store !== req.staff.store) {
      throw refuse(403, 'You may only resubmit order sheets for your assigned store.');
    }
    const sheet = orderSheetOf(invoice);
    if (!wasStopped(sheet) || sheet.archivedAt) throw refuse(409, 'Only an order whose production has been stopped can be resubmitted');

    // A sheet from before items were kept is one garment described on the sheet itself.
    const hadItems = Array.isArray(sheet.items) && sheet.items.length > 0;
    const before = hadItems ? sheet.items : [{
      item: sheet.item || '', pieces: sheet.pieces || 1, delivery: sheet.delivery, fabrics: sheet.fabrics || [],
      fabric: sheet.fabric || '', fabricId: sheet.fabricId || '', fabricUnit: sheet.fabricUnit || '',
      fabricAllocated: sheet.fabricAllocated, fabricAllocations: sheet.fabricAllocations,
      designNotes: sheet.designNotes || '', styleImages: sheet.styleImages || [], styleVideos: sheet.styleVideos || [],
      departments: sheet.departments || [], departmentFields: sheet.departmentFields || {},
    }];
    const changes = (Array.isArray(req.body?.items) ? req.body.items : []).map((change) => (change && typeof change === 'object' ? change : {}));
    // Each entry is either one of the garments already on the order (by its place in the
    // old list) or a new one. Only an Owner or Admin may change which garments there are.
    const sources = changes.map((change, position) => (change.isNew === true ? null : (Number.isInteger(change.sourceIndex) ? change.sourceIndex : position)));
    const kept = sources.filter((source) => source !== null);
    const listChanged = changes.length !== before.length || sources.some((source, position) => source !== position);
    if (listChanged && !['owner', 'admin'].includes(req.staff.role)) {
      throw refuse(403, 'Only an Owner or Admin can add garments to an order sheet or take them off.');
    }
    if (!changes.length) throw refuse(400, 'An order sheet needs at least one garment.');
    if (kept.some((source) => !Number.isInteger(source) || source < 0 || source >= before.length) || new Set(kept).size !== kept.length) {
      throw refuse(400, 'That change to the garments could not be understood. Reload the order sheet and try again.');
    }
    const takenOff = before.filter((_, position) => !kept.includes(position));
    const allocatedGarment = takenOff.find((item) => item.fabricAllocated || (Array.isArray(item.fabricAllocations) && item.fabricAllocations.length));
    if (allocatedGarment) {
      throw refuse(409, `Fabric has been released for ${allocatedGarment.item || 'a garment you are taking off'}. Take the fabric off it on the Production page first.`);
    }

    const newGarment = (change) => {
      const name = String(change.item || '').trim().slice(0, 160);
      if (!name) throw refuse(400, 'Name the garment you are adding.');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(change.delivery || ''))) throw refuse(400, `Choose a delivery date for ${name}`);
      const objectsOnly = (list) => (Array.isArray(list) ? list.filter((entry) => entry && typeof entry === 'object') : []);
      return {
        item: name,
        pieces: Math.max(1, Math.floor(Number(change.pieces) || 1)),
        delivery: String(change.delivery),
        departments: Array.isArray(change.departments) ? [...new Set(change.departments.map(String).filter(Boolean))] : [],
        departmentFields: change.departmentFields && typeof change.departmentFields === 'object' && !Array.isArray(change.departmentFields) ? change.departmentFields : {},
        designNotes: typeof change.designNotes === 'string' ? change.designNotes : '',
        styleImages: objectsOnly(change.styleImages).slice(0, 5),
        styleVideos: objectsOnly(change.styleVideos).slice(0, 2),
        fabrics: objectsOnly(change.fabrics),
        fabric: String(change.fabric || ''),
        fabricId: String(change.fabricId || ''),
        fabricUnit: String(change.fabricUnit || ''),
        fabricRequirement: change.fabricRequirement && typeof change.fabricRequirement === 'object' ? change.fabricRequirement : null,
      };
    };

    const items = changes.map((change, position) => {
      if (sources[position] === null) return newGarment(change);
      const index = sources[position];
      const item = before[index];
      const next = without(item, PREVIOUS_JOB_ITEM_FIELDS);
      if (Array.isArray(change.departments)) next.departments = [...new Set(change.departments.map(String).filter(Boolean))];
      if (change.departmentFields && typeof change.departmentFields === 'object') next.departmentFields = change.departmentFields;
      if (typeof change.designNotes === 'string') next.designNotes = change.designNotes;
      if (change.delivery !== undefined) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(String(change.delivery))) throw refuse(400, `Choose a delivery date for ${item.item || `item ${index + 1}`}`);
        next.delivery = String(change.delivery);
      }
      if (Array.isArray(change.styleImages)) next.styleImages = keepStoredStyleImages({ styleImages: change.styleImages }, { styleImages: item.styleImages }).styleImages.filter(Boolean).slice(0, 5);
      if (Array.isArray(change.styleVideos)) next.styleVideos = change.styleVideos.filter(Boolean).slice(0, 2);

      const departments = next.departments || [];
      const removed = (item.departments || []).filter((key) => !departments.includes(key));
      if (removed.length) {
        const released = (item.fabricAllocated || sheet.fabricAllocated)
          && (item.fabrics || []).some((entry) => !entry.clientSupplied && removed.includes(entry.departmentKey));
        if (released) throw refuse(409, `Fabric has been released for a department you removed from ${item.item || 'this item'}. Ask an Owner or Admin to take it off first.`);
        // Fabric picked or brought for a removed department moves to one that is left.
        next.fabrics = (item.fabrics || []).map((entry) => (removed.includes(entry.departmentKey) ? { ...entry, departmentKey: departments[0] } : entry));
      }
      return next;
    });
    const addedGarments = items.filter((_, position) => sources[position] === null);
    const addedProblem = addedGarments.length ? fabricBlockReason({ items: addedGarments }) : '';
    if (addedProblem) throw refuse(400, addedProblem);

    const text = (value, previous) => (typeof value === 'string' ? value : previous);
    const details = req.body?.measurementDetails;
    const fitNote = text(req.body?.measurements, sheet.measurements || '');
    const at = new Date().toISOString();
    const [first] = items;
    const nextSheet = {
      ...without(sheet, PREVIOUS_JOB_SHEET_FIELDS),
      items,
      departments: first.departments,
      departmentFields: first.departmentFields,
      designNotes: first.designNotes || '',
      delivery: first.delivery || sheet.delivery,
      styleImages: first.styleImages || [],
      images: (first.styleImages || []).length,
      styleVideos: first.styleVideos || [],
      videos: (first.styleVideos || []).length,
      measurements: fitNote,
      fitNote,
      measurementDetails: details && typeof details === 'object' && !Array.isArray(details) ? details : sheet.measurementDetails,
      status: 'Order Sheet Confirmed',
      tailor: 'Unassigned',
      tailors: [],
      fabricConfirmed: false,
      productionLog: [
        ...(Array.isArray(sheet.productionLog) ? sheet.productionLog : []),
        ...garmentChangeEntries(addedGarments, takenOff, req.staff, at),
        { action: 'Resubmitted to Production', by: req.staff.displayName, role: req.staff.role, at },
      ],
      itemChanges: [
        ...(Array.isArray(sheet.itemChanges) ? sheet.itemChanges : []),
        ...garmentChangeEntries(addedGarments, takenOff, req.staff, at).map((entry) => ({ ...entry, kind: entry.action.startsWith('Added') ? 'added' : 'removed' })),
      ],
      updatedAt: at,
    };

    const incomplete = departmentBlockReason(nextSheet);
    if (incomplete) throw refuse(400, `Complete the required department details: ${incomplete}`);
    Object.assign(nextSheet, await offloadStyleImages(nextSheet));

    await invoice.update({ payload: { ...invoice.payload, orderSheet: nextSheet }, orderStatus: customerTrackingStatus(nextSheet.status) }, { transaction });
    outcome = { invoice, nextSheet };
  });

  const { invoice, nextSheet } = outcome;
  await notifyRoles(
    ['production_manager'],
    `${req.staff.displayName} resubmitted the corrected order sheet ${invoice.invoiceNumber} for ${invoice.customerName}. It is ready to assign.`,
    { invoiceNumber: invoice.invoiceNumber, event: 'order_sheet_released' }
  );
  res.json({ success: true, message: `${invoice.invoiceNumber} was sent back to Production`, data: { orderSheet: nextSheet } });
}));

// A job sheet's comment thread. Everyone who touches the job reads and writes
// the same thread, so a question about a garment stays with the garment rather
// than in someone's phone.
router.get('/jobs/:invoiceNumber/comments', asyncHandler(async (req, res) => {
  const comments = await JobComment.findAll({
    where: { invoiceNumber: req.params.invoiceNumber },
    order: [['createdAt', 'ASC']],
  });
  res.json({ success: true, data: { comments } });
}));

router.post('/jobs/:invoiceNumber/comments', asyncHandler(async (req, res) => {
  const { invoiceNumber } = req.params;
  const body = String(req.body?.body || '').trim();
  // Who wrote it is who is signed in, not what the request claims: an Owner's note
  // must read as the Owner's whichever screen it was written on.
  const authorName = String(req.staff?.displayName || req.body?.authorName || '').trim();
  const authorRole = String(req.staff?.role || req.body?.authorRole || '').trim();

  if (!body) return res.status(400).json({ success: false, message: 'A comment cannot be empty' });
  if (body.length > 2000) return res.status(400).json({ success: false, message: 'That comment is too long' });
  if (!authorName || !authorRole) {
    return res.status(400).json({ success: false, message: 'A comment needs an author' });
  }

  const invoice = await SentInvoice.findOne({ where: { invoiceNumber } });
  if (!invoice) return res.status(404).json({ success: false, message: 'That job could not be found' });

  const comment = await JobComment.create({ invoiceNumber, authorName, authorRole, body });

  // Everyone on the job hears about it except whoever just wrote it.
  const sheet = invoice.payload?.orderSheet || {};
  const audience = new Set(['production_manager', 'store_manager']);
  audience.delete(authorRole);
  await notifyRoles(
    [...audience],
    `${authorName} commented on ${invoiceNumber}: ${body.length > 90 ? `${body.slice(0, 90)}…` : body}`,
    { invoiceNumber, event: 'job_comment' }
  );

  const assignedTailorNames = [...new Set([
    ...(Array.isArray(sheet.items) ? sheet.items.flatMap((item) => item.tailors || []) : []),
    ...(Array.isArray(sheet.tailors) ? sheet.tailors : []),
    ...(sheet.tailor && sheet.tailor !== 'Unassigned' ? [sheet.tailor] : []),
  ].filter((name) => name && name !== authorName))];
  const assignedTailors = assignedTailorNames.length ? await StaffUser.findAll({
    where: { displayName: { [Op.in]: assignedTailorNames }, role: 'tailor', status: 'active' },
    attributes: ['id', 'displayName'],
  }) : [];
  const tailorIdsByName = new Map(assignedTailors.map((tailor) => [tailor.displayName, tailor.id]));
  for (const tailorName of assignedTailorNames) {
    await notifyRoles(
      ['tailor'],
      `${authorName} commented on ${invoiceNumber}: ${body.length > 90 ? `${body.slice(0, 90)}…` : body}`,
      { invoiceNumber, event: 'job_comment', tailorId: tailorIdsByName.get(tailorName), tailorName }
    );
  }

  res.status(201).json({ success: true, data: { comment } });
}));

// An Owner or Admin can raise an order sheet for a customer without an invoice
// first. An order sheet lives on an invoice record, so this opens a bare one:
// no lines, nothing to pay, already signed off by the person who raised it, and
// numbered OS… so it is never mistaken for a customer invoice. The sheet is
// then filled in and saved through the ordinary order-sheet route, and Production
// sees it the same way as any other order.
router.post('/order-sheets/without-invoice', requireRole('owner', 'admin'), asyncHandler(async (req, res) => {
  const customer = req.body?.customerId ? await Customer.findByPk(req.body.customerId) : null;
  if (!customer) return res.status(404).json({ success: false, message: 'Choose an existing customer to start from.' });
  if (String(customer.category || '').toLowerCase() === 'archived') {
    return res.status(409).json({ success: false, message: `${customer.fullName} is archived. Restore the profile before raising an order for them.` });
  }

  const activeKeys = storeKeys({ activeOnly: true });
  const requested = normalizeStoreKey(req.body?.store || customer.measurements?.profile?.preferredStore || '');
  const store = activeKeys.includes(requested) ? requested : activeKeys[0];
  if (!store) return res.status(409).json({ success: false, message: 'There is no active store to raise this order for.' });

  let number = '';
  for (let attempt = 0; attempt < 5 && !number; attempt += 1) {
    const candidate = `OS${String(Math.floor(Math.random() * 9000000) + 1000000)}`;
    // eslint-disable-next-line no-await-in-loop
    if (!(await SentInvoice.findOne({ where: { invoiceNumber: candidate }, attributes: ['id'] }))) number = candidate;
  }
  if (!number) return res.status(500).json({ success: false, message: 'A number for this order could not be created. Try again.' });

  const token = trackingToken();
  const now = new Date().toISOString();
  const record = await SentInvoice.create({
    invoiceNumber: number,
    store,
    customerId: customer.id,
    customerName: customer.fullName,
    customerEmail: customer.email || '',
    customerPhone: customer.phone || '',
    createdByStaffId: req.staff?.id || null,
    createdByName: req.staff?.displayName || 'Owner',
    total: 0,
    paymentStatus: 'fully_paid',
    emailStatus: 'failed',
    orderStatus: 'Fully Paid',
    payload: {
      invoiceNumber: number,
      store,
      customer: { name: customer.fullName, phone: customer.phone || '', email: customer.email || '', id: customer.id },
      items: [],
      subtotal: 0,
      eliteDiscountAmount: 0,
      storeCreditApplied: 0,
      balanceDue: 0,
      paid: 0,
      paymentStatus: 'fully_paid',
      paymentMethod: '',
      invoiceDate: now,
      notes: [],
      trackingToken: token,
      trackingUrl: trackingUrlForToken(token),
      // Marks the record as an order sheet raised without an invoice, so it can
      // be told apart from a customer invoice and is not chased for payment.
      orderSheetOnly: true,
      accountApprovalStatus: 'Approved',
      accountApprovalNote: `Raised by ${req.staff?.displayName || 'the Owner'} without an invoice.`,
      accountApprovedAt: now,
      accountApprovedBy: req.staff?.displayName || 'Owner',
    },
  });

  res.status(201).json({ success: true, data: { invoice: invoiceForStaff(record, req.staff) } });
}));

router.post('/order-sheets', asyncHandler(async (req, res) => {
  const {
    invoiceId,
    items,
    pieces = 1,
    deliveryDate,
    measurementsSnapshot = {},
    fabricSource = 'inventory',
    fabricName,
    styleImages = [],
    designNotes,
    styleNotes,
  } = req.body;

  if (!invoiceId || !items || !deliveryDate) {
    return res.status(400).json({
      success: false,
      message: 'invoiceId, items, and deliveryDate are required',
    });
  }

  const orderSheet = await OrderSheet.create({
    invoiceId,
    items,
    pieces,
    deliveryDate,
    measurementsSnapshot,
    fabricSource,
    fabricName,
    styleImages,
    designNotes,
    styleNotes,
    status: 'pending_payment',
  });

  res.status(201).json({ success: true, data: { orderSheet } });
}));

router.get('/orders', asyncHandler(async (req, res) => {
  // Same store-scoping as /invoices/sent: a store manager tied to one store
  // sees only that store's order sheets, via the store recorded on the
  // invoice the sheet belongs to.
  const scopedToOwnStore = req.staff?.role === 'store_manager' && req.staff.store && req.staff.store !== 'all';
  const orders = await OrderSheet.findAll({
    order: [['createdAt', 'DESC']],
    include: [
      {
        model: Invoice,
        as: 'invoice',
        include: [{ model: Customer, as: 'customer' }],
        ...(scopedToOwnStore ? { where: { store: req.staff.store }, required: true } : {}),
      },
      { model: StaffUser, as: 'assignedTailor', attributes: ['id', 'displayName', 'role'] },
    ],
  });

  res.json({ success: true, data: { orders } });
}));

router.get('/inventory-types', asyncHandler(async (req, res) => {
  const types = await readSetting(INVENTORY_TYPES_KEY, DEFAULT_INVENTORY_TYPES);
  res.json({ success: true, data: { types, units: INVENTORY_UNITS } });
}));

router.post('/inventory-types', requireRole('inventory_manager', 'owner', 'admin'), asyncHandler(async (req, res) => {
  const name = String(req.body?.name || '').trim();
  if (!name) return res.status(400).json({ success: false, message: 'A name is required' });

  const types = await readSetting(INVENTORY_TYPES_KEY, DEFAULT_INVENTORY_TYPES);
  if (types.some((type) => type.toLowerCase() === name.toLowerCase())) {
    return res.status(409).json({ success: false, message: `${name} is already an inventory type` });
  }

  const next = [...types, name];
  await writeSetting(INVENTORY_TYPES_KEY, next, 'oms');
  res.status(201).json({ success: true, data: { types: next, units: INVENTORY_UNITS } });
}));

router.delete('/inventory-types/:name', requireRole('inventory_manager', 'owner', 'admin'), asyncHandler(async (req, res) => {
  const name = decodeURIComponent(req.params.name);
  const types = await readSetting(INVENTORY_TYPES_KEY, DEFAULT_INVENTORY_TYPES);

  // Removing a type that items are filed under would leave those items
  // pointing at something that no longer exists.
  const inUse = await Fabric.count({ where: { type: name } });
  if (inUse) {
    return res.status(409).json({
      success: false,
      message: inUse === 1
        ? `1 item still uses ${name}. Move it to another type first.`
        : `${inUse} items still use ${name}. Move them to another type first.`,
    });
  }

  const next = types.filter((type) => type !== name);
  await writeSetting(INVENTORY_TYPES_KEY, next, 'oms');
  res.json({ success: true, data: { types: next, units: INVENTORY_UNITS } });
}));

// Item names are unique, and an archived item keeps its name. Said plainly,
// rather than left to the database's generic "Resource already exists".
const duplicateNameMessage = (clash) => (clash.archivedAt
  ? `An archived item is already named "${clash.name}"${clash.sku ? ` (code ${clash.sku})` : ''}. Choose a different name.`
  : `Another item is already named "${clash.name}"${clash.sku ? ` (code ${clash.sku})` : ''}. Choose a different name.`);

router.post('/fabrics', requireRole('inventory_manager', 'owner', 'admin'), asyncHandler(async (req, res) => {
  const { sku, name, type, colour, quantity = 0, unit = 'units', cost, location, store, supplier, lowStockThreshold = 0, image } = req.body;
  const numericQuantity = Number(quantity);
  const numericThreshold = Number(lowStockThreshold);
  const numericCost = cost === undefined || cost === null || cost === '' ? null : Number(cost);

  if (!String(name || '').trim() || !String(type || '').trim() || !String(unit || '').trim()) {
    return res.status(400).json({
      success: false,
      message: 'name, type, and unit are required',
    });
  }

  const types = await readSetting(INVENTORY_TYPES_KEY, DEFAULT_INVENTORY_TYPES);
  if (!types.includes(String(type).trim())) {
    return res.status(400).json({
      success: false,
      message: 'Please select a valid inventory type',
    });
  }
  if (!INVENTORY_UNITS.includes(String(unit).trim())) {
    return res.status(400).json({
      success: false,
      message: `Unit must be one of: ${INVENTORY_UNITS.join(', ')}`,
    });
  }
  if (!Number.isFinite(numericQuantity) || !Number.isFinite(numericThreshold)
    || numericQuantity < 0 || numericThreshold < 0) {
    return res.status(400).json({
      success: false,
      message: 'Quantity and low-stock threshold must be valid non-negative numbers',
    });
  }
  if (numericCost !== null && (!Number.isFinite(numericCost) || numericCost < 0)) {
    return res.status(400).json({ success: false, message: 'Cost must be a valid non-negative number' });
  }

  const trimmedSku = String(sku || '').trim();
  if (trimmedSku) {
    const clash = await Fabric.findOne({ where: { sku: trimmedSku } });
    if (clash) {
      return res.status(409).json({ success: false, message: `SKU ${trimmedSku} is already used by ${clash.name}` });
    }
  }
  const nameClash = await Fabric.findOne({ where: { name: String(name).trim() } });
  if (nameClash) {
    return res.status(409).json({ success: false, message: duplicateNameMessage(nameClash) });
  }

  const storeKey = String(store || '').trim().toLowerCase();
  if (numericQuantity > 0 && !storeKeys({ activeOnly: true }).includes(storeKey)) {
    return res.status(400).json({ success: false, message: 'Select the store receiving this stock.' });
  }
  const stockByStore = numericQuantity > 0 ? { [storeKey]: inventoryDecimal(numericQuantity) } : {};
  const fabric = await Fabric.create({
    sku: trimmedSku || null,
    name: String(name).trim(),
    type: String(type).trim(),
    colour: String(colour || '').trim() || null,
    quantity: inventoryDecimal(numericQuantity),
    stockByStore,
    unit: String(unit).trim(),
    cost: numericCost === null ? null : inventoryDecimal(numericCost),
    location: String(location || '').trim() || null,
    supplier: String(supplier || '').trim() || null,
    lowStockThreshold: inventoryDecimal(numericThreshold),
    image: safeImageDataUrl(image),
  });
  if (numericQuantity > 0) {
    await recordStock(fabric, { type: 'opening', change: numericQuantity, store: storeKey, reason: 'Opening stock when the item was added', by: req.staff });
  }
  await notifyRoles(
    ['accounts'],
    `${fabric.name} was added to inventory: ${Number(fabric.quantity)} ${fabric.unit}.`,
    { fabricId: fabric.id, event: 'inventory_created' }
  );
  res.status(201).json({ success: true, data: { fabric } });
}));

// Item photos are data URLs measured in hundreds of kilobytes, so they are left
// out of the list and fetched one at a time from the endpoint below — otherwise
// opening the inventory page would download every photo in the shop at once.
const FABRIC_LIST_ATTRIBUTES = {
  exclude: ['image'],
  include: [[db.sequelize.literal('CASE WHEN "image" IS NOT NULL THEN true ELSE false END'), 'hasImage']],
};

router.get('/fabrics', asyncHandler(async (req, res) => {
  const fabrics = await Fabric.findAll({ where: { archivedAt: null }, attributes: FABRIC_LIST_ATTRIBUTES, order: [['name', 'ASC']] });
  res.json({ success: true, data: { fabrics } });
}));

// `/fabrics/allocations` is a list, not an item id, and it is declared further
// down the file — so anything that is not an id is handed straight on rather
// than being swallowed here.
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const onlyItemIds = (req, res, next) => (UUID_PATTERN.test(req.params.id) ? next() : next('route'));

router.get('/fabrics/:id', onlyItemIds, asyncHandler(async (req, res) => {
  const fabric = await Fabric.findByPk(req.params.id, { attributes: FABRIC_LIST_ATTRIBUTES });
  if (!fabric) return res.status(404).json({ success: false, message: 'Inventory item not found' });

  // What this item has been used on, so the detail page can show its movement
  // rather than just its current count.
  const allocations = await db.InventoryAllocation.findAll({
    where: { fabricId: fabric.id },
    order: [['createdAt', 'DESC']],
    limit: 25,
  });

  res.json({ success: true, data: { fabric, allocations } });
}));

// An item's stock ledger, newest first: every add, adjustment, release and return,
// with the reason, who did it (and who approved it) and when, and the balance it left.
router.get('/fabrics/:id/stock-log', requireRole('inventory_manager', 'owner', 'admin', 'accounts'), onlyItemIds, asyncHandler(async (req, res) => {
  const fabric = await Fabric.findByPk(req.params.id, { attributes: ['id', 'name', 'unit', 'quantity'] });
  if (!fabric) return res.status(404).json({ success: false, message: 'Inventory item not found' });
  const movements = await db.StockMovement.findAll({
    where: { fabricId: fabric.id },
    order: [['createdAt', 'DESC'], ['id', 'DESC']],
    limit: 500,
  });
  res.json({ success: true, data: { fabric, movements } });
}));

// The pictures a Store Manager attached to a clarification — on the invoice
// itself, or on one flagged payment. Behind the session, as payment evidence is.
const sendStoredImage = (res, image, filename) => {
  const match = IMAGE_DATA_URL.exec(image?.dataUrl || '');
  const type = match?.[1].toLowerCase();
  if (!type || !ALLOWED_IMAGE_TYPES.has(type)) {
    return res.status(404).json({ success: false, message: 'No image attached' });
  }
  res.set('Content-Type', type);
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Cross-Origin-Resource-Policy', 'cross-origin');
  res.set('Content-Disposition', `inline; filename="${filename}"`);
  res.set('Cache-Control', 'private, max-age=300');
  return res.send(Buffer.from(match[2].replace(/\s/g, ''), 'base64'));
};

// Only the people who handle a clarification may open its pictures, and a
// Store Manager only on their own store's invoices — the same rule the invoice
// detail applies.
const CLARIFICATION_IMAGE_ROLES = ['owner', 'admin', 'accounts', 'store_manager'];
const loadInvoiceForClarificationImages = async (req, res) => {
  const invoice = await SentInvoice.findOne({ where: { invoiceNumber: req.params.invoiceNumber }, attributes: ['payload', 'store'] });
  const scopedToOwnStore = req.staff?.role === 'store_manager' && req.staff.store && req.staff.store !== 'all';
  if (!invoice || (scopedToOwnStore && normalizeStoreKey(invoice.store) !== normalizeStoreKey(req.staff.store))) {
    res.status(404).json({ success: false, message: 'No image attached' });
    return null;
  }
  return invoice;
};

router.get('/invoices/:invoiceNumber/clarification-images/:index', requireRole(...CLARIFICATION_IMAGE_ROLES), asyncHandler(async (req, res) => {
  const invoice = await loadInvoiceForClarificationImages(req, res);
  if (!invoice) return undefined;
  const list = Array.isArray(invoice.payload?.storeManagerClarificationImages) ? invoice.payload.storeManagerClarificationImages : [];
  const index = Number(req.params.index);
  return sendStoredImage(res, Number.isInteger(index) ? list[index] : null, `${req.params.invoiceNumber}-clarification-${index}`);
}));

router.get('/invoices/:invoiceNumber/payments/:paymentId/clarification-images/:index', requireRole(...CLARIFICATION_IMAGE_ROLES), asyncHandler(async (req, res) => {
  const invoice = await loadInvoiceForClarificationImages(req, res);
  if (!invoice) return undefined;
  const history = Array.isArray(invoice.payload?.paymentHistory) ? invoice.payload.paymentHistory : [];
  const entry = history.find((item) => item && item.id === req.params.paymentId);
  const list = Array.isArray(entry?.clarificationImages) ? entry.clarificationImages : [];
  const index = Number(req.params.index);
  return sendStoredImage(res, Number.isInteger(index) ? list[index] : null, `${req.params.invoiceNumber}-payment-clarification-${index}`);
}));

// The photograph itself, asked for only when somebody opens the invoice. It
// stays behind the session: this is a customer's bank transfer, not a product
// picture, so it is not served the way fabric images are.
router.get('/invoices/:invoiceNumber/payment-evidence/:index', asyncHandler(async (req, res) => {
  const invoice = await SentInvoice.findOne({
    where: { invoiceNumber: req.params.invoiceNumber },
    attributes: ['payload'],
  });
  const evidenceList = Array.isArray(invoice?.payload?.paymentEvidence) ? invoice.payload.paymentEvidence : [];
  const index = Number(req.params.index);
  const evidence = Number.isInteger(index) ? evidenceList[index] : null;
  const match = IMAGE_DATA_URL.exec(evidence?.dataUrl || '');
  const type = match?.[1].toLowerCase();
  if (!type || !ALLOWED_IMAGE_TYPES.has(type)) {
    return res.status(404).json({ success: false, message: 'No payment evidence for this invoice' });
  }

  res.set('Content-Type', type);
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Cross-Origin-Resource-Policy', 'cross-origin');
  res.set('Content-Disposition', `inline; filename="${req.params.invoiceNumber}-evidence-${index}"`);
  res.set('Cache-Control', 'private, max-age=300');
  return res.send(Buffer.from(match[2].replace(/\s/g, ''), 'base64'));
}));

router.get('/fabrics/:id/image', asyncHandler(async (req, res) => {
  const fabric = await Fabric.findByPk(req.params.id, { attributes: ['id', 'image', 'updatedAt'] });
  const match = IMAGE_DATA_URL.exec(fabric?.image || '');
  const type = match?.[1].toLowerCase();
  if (!type || !ALLOWED_IMAGE_TYPES.has(type)) {
    return res.status(404).json({ success: false, message: 'No image for this item' });
  }

  // Served from the same origin as the app, so the browser is told exactly what
  // this is, not to guess, and not to treat it as a document.
  res.set('Content-Type', type);
  res.set('X-Content-Type-Options', 'nosniff');
  // The app is served from a different origin to the API, and helmet's default
  // same-origin resource policy would stop the browser rendering this at all.
  // CORS still decides who may request it.
  res.set('Cross-Origin-Resource-Policy', 'cross-origin');
  res.set('Content-Disposition', `inline; filename="inventory-${fabric.id}"`);
  res.set('Content-Security-Policy', "default-src 'none'; sandbox");
  res.set('Cache-Control', 'private, max-age=300');
  res.send(Buffer.from(match[2], 'base64'));
}));

// A stock adjustment waiting for approval keeps its movement under this key in `proposedChanges`;
// it is never applied to the item itself.
const ADJUSTMENT_KEY = '_adjustment';
// An adjustment belongs to the Inventory Manager who sent it. One sent before this was recorded has no owner.
const mayChangeAdjustment = (request, staff) => {
  const owner = request.proposedChanges?.[ADJUSTMENT_KEY]?.requestedById;
  return !owner || String(owner) === String(staff.id);
};
const cleanMovement = (value) => {
  const action = value?.action === 'deduct' ? 'deduct' : value?.action === 'add' ? 'add' : '';
  const amount = inventoryDecimal(Number(value?.amount));
  const store = String(value?.store || '').trim().toLowerCase();
  if (!action || !Number.isFinite(amount) || amount <= 0 || !store) return null;
  return { action, amount, store, note: String(value?.note || '').trim() };
};
const storeNameOf = (key) => listStores().find((entry) => entry.key === key)?.name || (key === 'storage' ? 'Storage' : key);
// One row in the stock ledger for a change just made to a fabric (read after it was
// updated, so the balances are the ones that now stand). Written in the same
// transaction as the change, so a stock change and its record stand or fall together.
const recordStock = (fabric, { type, change, store = null, reason, reference = null, by, approvedBy = null, transaction }) => db.StockMovement.create({
  fabricId: fabric.id,
  fabricName: fabric.name,
  unit: fabric.unit,
  type,
  change: inventoryDecimal(change),
  balanceAfter: inventoryDecimal(Number(fabric.quantity) || 0),
  store,
  storeBalanceAfter: store && fabric.stockByStore && Object.prototype.hasOwnProperty.call(fabric.stockByStore, store) ? inventoryDecimal(Number(fabric.stockByStore[store]) || 0) : null,
  reason: String(reason || '').trim() || 'No reason given',
  reference,
  byName: by?.displayName || by?.name || 'System',
  byRole: by?.role || null,
  byId: by?.id || null,
  approvedBy,
}, { transaction });

const movementReason = (movement, unit) => `${movement.action === 'add' ? 'Add' : 'Deduct'} ${movement.amount} ${unit} at ${storeNameOf(movement.store)}: ${movement.note}`.trim();
// The item's changes without the bookkeeping, as they are applied to it.
const appliedChanges = (changes) => Object.fromEntries(Object.entries(changes || {}).filter(([key]) => key !== ADJUSTMENT_KEY));

router.post('/fabrics/:id/edit-requests', requireRole('inventory_manager'), asyncHandler(async (req, res) => {
  const fabric = await Fabric.findByPk(req.params.id);
  if (!fabric) return res.status(404).json({ success: false, message: 'Inventory item not found' });
  const { proposedChanges = {}, reason, requestedByRole = 'inventory_manager' } = req.body;
  // Who is asking is who is signed in, whatever the body says.
  const requestedBy = req.staff?.displayName || 'Inventory Manager';
  if (requestedByRole !== 'inventory_manager') return res.status(403).json({ success: false, message: 'Only the Inventory Manager can submit inventory edit requests.' });
  if (!String(reason || '').trim()) return res.status(400).json({ success: false, message: 'A reason for the requested edit is required.' });
  const allowed = ['name', 'type', 'unit', 'supplier', 'quantity', 'stockByStore', 'lowStockThreshold'];
  const changes = Object.fromEntries(Object.entries(proposedChanges).filter(([key]) => allowed.includes(key)));
  if (Object.prototype.hasOwnProperty.call(changes, 'quantity')) {
    changes.quantity = Number(changes.quantity);
    if (!Number.isFinite(changes.quantity) || changes.quantity < 0) return res.status(400).json({ success: false, message: 'Quantity must be a valid non-negative number.' });
    changes.quantity = inventoryDecimal(changes.quantity);
  }
  if (Object.prototype.hasOwnProperty.call(changes, 'stockByStore')) {
    const validBalanceKeys = new Set([...storeKeys(), 'storage']);
    const balances = Object.fromEntries(Object.entries(changes.stockByStore || {}).map(([key, value]) => [
      String(key).trim().toLowerCase(), inventoryDecimal(Number(value)),
    ]).filter(([key, value]) => validBalanceKeys.has(key) && Number.isFinite(value) && value >= 0));
    changes.stockByStore = balances;
    changes.quantity = inventoryDecimal(Object.values(balances).reduce((sum, value) => sum + Number(value), 0));
  }
  if (Object.prototype.hasOwnProperty.call(changes, 'lowStockThreshold')) {
    changes.lowStockThreshold = Number(changes.lowStockThreshold);
    if (!Number.isFinite(changes.lowStockThreshold) || changes.lowStockThreshold < 0) return res.status(400).json({ success: false, message: 'Low-stock threshold must be a valid non-negative number.' });
    changes.lowStockThreshold = inventoryDecimal(changes.lowStockThreshold);
  }
  if (!Object.keys(changes).length) return res.status(400).json({ success: false, message: 'At least one proposed change is required.' });
  // The stock movement itself (add or deduct, how much, where), kept beside the resulting figure so
  // it can be listed, edited and recalled as the movement it is.
  const movement = cleanMovement(req.body.adjustment);
  let reasonText = String(reason).trim();
  if (movement) {
    // The figures are the server's own working of the movement on the stock as it is now; what the
    // client worked out is not used, so what is listed, reviewed and applied cannot disagree.
    if (!new Set([...storeKeys(), 'storage']).has(movement.store)) return res.status(400).json({ success: false, message: 'Choose a store or Storage for this adjustment.' });
    const balances = { ...(fabric.stockByStore || {}) };
    const before = Number(balances[movement.store] || 0);
    const after = inventoryDecimal(movement.action === 'add' ? before + movement.amount : before - movement.amount);
    if (after < 0) return res.status(400).json({ success: false, message: `Only ${before} ${fabric.unit} in stock at ${storeNameOf(movement.store)}, so ${movement.amount} cannot be deducted.` });
    balances[movement.store] = after;
    changes.stockByStore = balances;
    changes.quantity = inventoryDecimal(Object.values(balances).reduce((sum, value) => sum + Number(value || 0), 0));
    movement.note = movement.note || reasonText;
    movement.requestedById = req.staff.id;
    reasonText = movementReason(movement, fabric.unit);
    changes[ADJUSTMENT_KEY] = movement;
  }
  const request = await InventoryEditRequest.create({ fabricId: fabric.id, requestedBy, requestedByRole, proposedChanges: changes, reason: reasonText });
  // Owner/Admin approve this, not Accounts — the request isn't a financial
  // record yet, just a proposal, so it doesn't concern Accounts until (if)
  // it's actually approved and changes the books.
  await notifyRoles(['owner', 'admin'], `${requestedBy} requested changes to inventory item ${fabric.name}. Owner approval is required.`, { event: 'inventory_edit_requested', requestId: request.id, fabricId: fabric.id });
  return res.status(201).json({ success: true, data: { request } });
}));

router.get('/inventory-edit-requests', asyncHandler(async (req, res) => {
  const where = req.query.status ? { status: req.query.status } : {};
  let requests = await InventoryEditRequest.findAll({ where, order: [['createdAt', 'DESC']] });
  // An Inventory Manager is shown the adjustments they sent, not another's.
  if (req.staff?.role === 'inventory_manager') requests = requests.filter((request) => mayChangeAdjustment(request, req.staff));
  // The queue shows each item's name and what is asked to change. A fabric's own record
  // carries its photo, and a request can carry a new one: sent for hundreds of requests
  // those made this page take far longer to load than the figures on it needed.
  const fabrics = await Fabric.findAll({ where: { id: [...new Set(requests.map((request) => request.fabricId))] }, attributes: ['id', 'name', 'unit'] });
  const byId = new Map(fabrics.map((fabric) => [fabric.id, fabric]));
  const lightChanges = (changes) => Object.fromEntries(Object.entries(appliedChanges(changes)).map(([key, value]) => [
    key,
    typeof value === 'string' && value.length > 500 && /^data:/i.test(value) ? 'New photo' : value,
  ]));
  res.json({ success: true, data: { requests: requests.map((request) => ({
    ...request.toJSON(),
    proposedChanges: lightChanges(request.proposedChanges),
    adjustment: request.proposedChanges?.[ADJUSTMENT_KEY] || null,
    fabric: byId.get(request.fabricId) || null,
  })) } });
}));

// The Inventory Manager changes or takes back a stock adjustment that nobody has decided on yet.
// Once the Owner or Admin has approved or rejected it, it is the record of what they decided.
const pendingRequestFor = async (id, transaction) => {
  const request = await InventoryEditRequest.findByPk(id, transaction ? { transaction, lock: transaction.LOCK.UPDATE } : undefined);
  if (!request) return { error: { status: 404, message: 'Inventory edit request not found.' } };
  if (request.status === 'Recalled') return { error: { status: 409, message: 'This request was already recalled.' } };
  if (request.status !== 'Pending Owner Approval') return { error: { status: 409, message: `This request was already ${request.status.toLowerCase()}, so it can no longer be changed or recalled.` } };
  return { request };
};

router.patch('/inventory-edit-requests/:id', requireRole('inventory_manager'), asyncHandler(async (req, res) => {
  const movement = cleanMovement(req.body);
  if (!movement) return res.status(400).json({ success: false, message: 'Say whether to add or deduct, how much, and at which store.' });
  let updated;
  let fabricName = '';
  let failure = null;
  await db.sequelize.transaction(async (transaction) => {
    const { request, error } = await pendingRequestFor(req.params.id, transaction);
    if (error) { failure = error; return; }
    if (!mayChangeAdjustment(request, req.staff)) { failure = { status: 403, message: 'Only the Inventory Manager who sent this adjustment can change it.' }; return; }
    if (!request.proposedChanges?.[ADJUSTMENT_KEY]) { failure = { status: 409, message: 'This request is not a stock adjustment, so it cannot be edited here. Recall it and submit a new one.' }; return; }
    const fabric = await Fabric.findByPk(request.fabricId, { transaction });
    if (!fabric) { failure = { status: 404, message: 'Inventory item not found.' }; return; }
    const balances = { ...(fabric.stockByStore || {}) };
    const before = Number(balances[movement.store] || 0);
    const after = inventoryDecimal(movement.action === 'add' ? before + movement.amount : before - movement.amount);
    if (after < 0) { failure = { status: 400, message: `Only ${before} ${fabric.unit} in stock at ${storeNameOf(movement.store)}, so ${movement.amount} cannot be deducted.` }; return; }
    balances[movement.store] = after;
    const changes = {
      ...appliedChanges(request.proposedChanges),
      stockByStore: balances,
      quantity: inventoryDecimal(Object.values(balances).reduce((sum, value) => sum + Number(value || 0), 0)),
      [ADJUSTMENT_KEY]: { ...movement, ...(request.proposedChanges[ADJUSTMENT_KEY].requestedById ? { requestedById: request.proposedChanges[ADJUSTMENT_KEY].requestedById } : {}) },
    };
    updated = await request.update({ proposedChanges: changes, reason: movementReason(movement, fabric.unit) }, { transaction });
    fabricName = fabric.name;
  });
  if (failure) return res.status(failure.status).json({ success: false, message: failure.message });
  await notifyRoles(['owner', 'admin'], `${req.staff.displayName} changed their stock adjustment for ${fabricName}. Please review the updated request.`, { event: 'inventory_edit_requested', requestId: updated.id, fabricId: updated.fabricId });
  res.json({ success: true, data: { request: updated } });
}));

router.post('/inventory-edit-requests/:id/recall', requireRole('inventory_manager'), asyncHandler(async (req, res) => {
  let recalled;
  let fabricName = '';
  let failure = null;
  await db.sequelize.transaction(async (transaction) => {
    const { request, error } = await pendingRequestFor(req.params.id, transaction);
    if (error) { failure = error; return; }
    if (!mayChangeAdjustment(request, req.staff)) { failure = { status: 403, message: 'Only the Inventory Manager who sent this adjustment can recall it.' }; return; }
    const fabric = await Fabric.findByPk(request.fabricId, { transaction });
    fabricName = fabric?.name || 'an inventory item';
    recalled = await request.update({ status: 'Recalled', reviewedBy: req.staff.displayName, reviewedAt: new Date(), reviewNote: 'Recalled by the Inventory Manager' }, { transaction });
  });
  if (failure) return res.status(failure.status).json({ success: false, message: failure.message });
  await notifyRoles(['owner', 'admin'], `${req.staff.displayName} recalled their request to change ${fabricName}. It no longer needs your approval.`, { event: 'inventory_edit_recalled', requestId: recalled.id, fabricId: recalled.fabricId });
  res.json({ success: true, data: { request: recalled } });
}));

router.patch('/inventory-edit-requests/:id/review', requireRole('owner', 'admin'), asyncHandler(async (req, res) => {
  const { decision, reviewNote = '', updatedAt: seenVersion } = req.body;
  const owner = req.staff;
  if (!['Approved', 'Rejected'].includes(decision)) return res.status(400).json({ success: false, message: 'Decision must be Approved or Rejected.' });
  let request;
  let fabric;
  let failure = null;
  let quantityBefore = null;
  await db.sequelize.transaction(async (transaction) => {
    // Read and held, so a recall that arrives at the same moment is either fully before or fully after this.
    request = await InventoryEditRequest.findByPk(req.params.id, { transaction, lock: transaction.LOCK.UPDATE });
    if (!request) { failure = { status: 404, message: 'Inventory edit request not found.' }; return; }
    if (request.status === 'Recalled') { failure = { status: 409, message: 'The Inventory Manager recalled this request, so there is nothing to decide.' }; return; }
    if (request.status !== 'Pending Owner Approval') { failure = { status: 409, message: 'This request has already been reviewed.' }; return; }
    // The decision is on the request as it was seen. If it was changed since, it has to be looked at again.
    if (seenVersion && new Date(seenVersion).getTime() !== new Date(request.updatedAt).getTime()) {
      failure = { status: 409, message: 'This request was changed after you opened it. Reload the list and review the updated request.' };
      return;
    }
    fabric = await Fabric.findByPk(request.fabricId, { transaction, lock: transaction.LOCK.UPDATE });
    if (!fabric) { failure = { status: 404, message: 'Inventory item not found.' }; return; }
    if (decision === 'Approved') {
      const changes = appliedChanges(request.proposedChanges);
      const movement = request.proposedChanges?.[ADJUSTMENT_KEY];
      // A stock movement is applied to the stock as it is now, not to the figure it was worked out from,
      // so two adjustments approved one after the other both count.
      if (movement && cleanMovement(movement)) {
        const balances = { ...(fabric.stockByStore || {}) };
        const before = Number(balances[movement.store] || 0);
        const after = inventoryDecimal(movement.action === 'add' ? before + movement.amount : before - movement.amount);
        if (after < 0) { failure = { status: 409, message: `Only ${before} ${fabric.unit} is in stock at ${storeNameOf(movement.store)} now, so ${movement.amount} cannot be deducted.` }; return; }
        balances[movement.store] = after;
        changes.stockByStore = balances;
        changes.quantity = inventoryDecimal(Object.values(balances).reduce((sum, value) => sum + Number(value || 0), 0));
      }
      const totalBefore = Number(fabric.quantity) || 0;
      quantityBefore = totalBefore;
      await fabric.update(changes, { transaction });
      // The stock ledger: who asked, why, and who approved it, with the balance it left.
      const asker = { displayName: request.requestedBy, role: request.requestedByRole || 'inventory_manager', id: request.requestedById };
      const net = (Number(fabric.quantity) || 0) - totalBefore;
      if (movement && cleanMovement(movement)) {
        await recordStock(fabric, {
          type: 'adjustment', change: movement.action === 'add' ? movement.amount : -movement.amount, store: movement.store,
          reason: request.reason || movementReason(movement, fabric.unit), reference: `request:${request.id}`, by: asker, approvedBy: owner.displayName, transaction,
        });
      } else if (Math.abs(net) > 0.0001) {
        await recordStock(fabric, { type: 'adjustment', change: net, reason: request.reason || 'Stock changed by an approved edit', reference: `request:${request.id}`, by: asker, approvedBy: owner.displayName, transaction });
      }
    }
    await request.update({ status: decision, reviewedBy: owner.displayName, reviewedAt: new Date(), reviewNote }, { transaction });
  });
  if (failure) return res.status(failure.status).json({ success: false, message: failure.message });
  // Stock moved: orders waiting on this fabric are held or let go, and the people who
  // must act are told if it fell to its threshold or ran out.
  if (decision === 'Approved' && quantityBefore !== null) {
    await refreshFabricHolds([fabric.id]);
    await alertStockFall(fabric, quantityBefore);
  }
  // Accounts only cares once stock actually changed — a rejection changes
  // nothing on the books, so it doesn't concern them.
  const inventoryDecisionRoles = decision === 'Approved'
    ? ['inventory_manager', 'admin', 'accounts']
    : ['inventory_manager', 'admin'];
  await notifyRoles(inventoryDecisionRoles, `Inventory edit request for ${fabric.name} was ${decision.toLowerCase()} by ${owner.displayName}.`, { event: `inventory_edit_${decision.toLowerCase()}`, requestId: request.id, fabricId: fabric.id });
  res.json({ success: true, data: { request, fabric } });
}));

// A garment can take more than one fabric — a shell and a lining, or two
// colours — so an order sheet carries a list, each with its own quantity. One
// fabric still works: it arrives as a list of one.
// Releasing stock is the approval, so it is Inventory's (or the Owner's and
// Admin's) to give — Production asks, it does not release.
// Takes an allocation back: the stock it used goes home (to the place it was
// taken from) and its records are removed, all inside the caller's transaction
// so a failure later in the same request undoes it. Records are read from the
// allocation table, or from the sheet when an older allocation has none.
const returnAllocatedFabric = async ({ invoice, orderSheet, targetItem, itemIndex, transaction, only, by = null, why = 'Taken back from the order' }) => {
  const allRows = await InventoryAllocation.findAll({
    where: { invoiceNumber: invoice.invoiceNumber, itemIndex: targetItem ? itemIndex : null },
    transaction,
  });
  // `only` names a single fabric to take back, leaving the rest where they are.
  // A key that is not a stock fabric (client or private supplied) matches none,
  // so no stock moves for it.
  const rows = only === undefined ? allRows : allRows.filter((row) => String(row.fabricId) === String(only));
  const recorded = ((targetItem ? targetItem.fabricAllocations : orderSheet.fabricAllocations) || [])
    .filter((line) => only === undefined || String(line.fabricId) === String(only));
  const returns = (rows.length
    ? rows.map((row) => ({ fabricId: row.fabricId, amount: Number(row.quantity), store: row.store }))
    : recorded.map((line) => ({ fabricId: line.fabricId, amount: Number(line.quantity), store: line.store })))
    .filter((line) => line.fabricId && Number.isFinite(line.amount) && line.amount > 0);

  const restored = [];
  for (const line of returns) {
    const fabric = await Fabric.findByPk(line.fabricId, { transaction, lock: transaction.LOCK.UPDATE });
    // A fabric deleted since cannot take stock back; the records still go.
    if (!fabric) continue;
    const balances = fabric.stockByStore || {};
    const hasStoreBalances = Object.keys(balances).length > 0;
    await fabric.update({
      quantity: inventoryDecimal(Number(fabric.quantity || 0) + line.amount),
      ...(hasStoreBalances && line.store ? { stockByStore: { ...balances, [line.store]: inventoryDecimal(Number(balances[line.store] || 0) + line.amount) } } : {}),
    }, { transaction });
    await recordStock(fabric, { type: 'return', change: line.amount, store: line.store || null, reason: `${why} (${invoice.invoiceNumber})`, reference: invoice.invoiceNumber, by, transaction });
    restored.push({ fabricId: fabric.id, name: fabric.name, unit: fabric.unit, quantity: line.amount });
  }
  if (rows.length) await InventoryAllocation.destroy({ where: { id: rows.map((row) => row.id) }, transaction });
  return restored;
};

// What the allocation record says until Production names a tailor for the
// garment; it is replaced then (see the assignment route).
const NO_TAILOR_YET = 'Not assigned yet';

router.post('/fabrics/allocate', requireRole('inventory_manager', 'owner', 'admin'), asyncHandler(async (req, res) => {
  const { trackingToken: token } = req.body;
  // Inventory may release fabric before Production has assigned a tailor, so a
  // tailor is optional here. Without one the allocation is recorded as not
  // assigned yet and the order is NOT treated as assigned.
  const assignedTailor = req.body.tailorName && req.body.tailorName !== 'Unassigned' ? String(req.body.tailorName) : '';
  const tailorName = assignedTailor || NO_TAILOR_YET;
  // Which garment this allocation is for. Undefined/null means the whole
  // job — the only option before fabric was tracked per item, and still how
  // a legacy sheet with no real `items` array is allocated.
  const itemIndex = Number.isInteger(req.body.itemIndex) ? req.body.itemIndex : null;
  const itemName = req.body.itemName ? String(req.body.itemName).trim() : null;
  // Replacing fabric already released is for the Owner and Admin only, whoever
  // released it. Inventory cannot overwrite its own release this way.
  const overriding = req.body.override === true;
  if (overriding && !['owner', 'admin'].includes(req.staff?.role)) {
    return res.status(403).json({ success: false, message: 'Only the Owner or Admin can replace fabric that has been released' });
  }

  // Either the list, or the single fabric the older callers send.
  const requested = Array.isArray(req.body.fabrics) && req.body.fabrics.length
    ? req.body.fabrics
    : [{ fabricId: req.body.fabricId, quantity: req.body.quantity }];

  const lines = requested
    .filter((line) => line?.fabricId)
    .map((line) => ({ fabricId: line.fabricId, amount: inventoryDecimal(line.quantity), fromStore: line.fromStore ? String(line.fromStore).trim().toLowerCase() : '', departmentKey: line.departmentKey ? String(line.departmentKey) : '' }));

  if (!token || !lines.length
    || lines.some((line) => !Number.isFinite(line.amount) || line.amount <= 0)) {
    return res.status(400).json({
      success: false,
      message: 'Fabric, order sheet, and a positive usage quantity are required',
    });
  }

  // The same fabric twice on one order is one deduction, not two.
  const merged = [...lines.reduce((totals, line) => {
    const seen = totals.get(line.fabricId) || { amount: 0, fromStore: '', departmentKey: '' };
    totals.set(line.fabricId, { amount: seen.amount + line.amount, fromStore: seen.fromStore || line.fromStore, departmentKey: seen.departmentKey || line.departmentKey });
    return totals;
  }, new Map())].map(([fabricId, { amount, fromStore, departmentKey }]) => ({ fabricId, amount: inventoryDecimal(amount), fromStore, departmentKey }));

  const sourceInvoice = await findSentInvoiceByTrackingToken(token);
  if (!sourceInvoice) {
    return res.status(404).json({ success: false, message: 'Production order sheet not found' });
  }

  let allocationResult;
  let returned = [];
  await db.sequelize.transaction(async (transaction) => {
    const invoice = await SentInvoice.findByPk(sourceInvoice.id, { transaction, lock: transaction.LOCK.UPDATE });
    const payload = invoice.payload || {};
    const orderSheet = payload.orderSheet || {};
    if (PRODUCTION_ASSIGNMENT_LOCKED_STATUSES.has(orderSheet.status) && !mayCorrectFinishedJob(req.staff)) {
      const error = new Error('Fabric allocation is locked once the order is completed');
      error.status = 409;
      throw error;
    }
    const items = Array.isArray(orderSheet.items) ? orderSheet.items : null;
    const targetItem = items && itemIndex !== null ? items[itemIndex] : null;

    const alreadyAllocated = targetItem ? targetItem.fabricAllocated : orderSheet.fabricAllocated;
    if (alreadyAllocated && !overriding) {
      const error = new Error(`Fabric has already been allocated to ${targetItem ? (itemName || 'this item') : 'this order'}`);
      error.status = 409;
      throw error;
    }
    // Replacing a wrong allocation: the old stock goes back first, in this
    // same transaction, so the checks below see it as available again and a
    // refusal below puts everything back as it was.
    if (alreadyAllocated) {
      returned = await returnAllocatedFabric({ invoice, orderSheet, targetItem, itemIndex, transaction, by: req.staff, why: 'Taken back so the fabric could be replaced' });
    }

    // Every fabric is read and checked before any of them is deducted, so a
    // shortfall on the second one cannot leave the first already taken.
    const fabrics = [];
    for (const line of merged) {
      const fabric = await Fabric.findByPk(line.fabricId, { transaction, lock: transaction.LOCK.UPDATE });
      if (!fabric) {
        const error = new Error('Inventory item not found');
        error.status = 404;
        throw error;
      }
      const balances = fabric.stockByStore || {};
      const hasStoreBalances = Object.keys(balances).length > 0;
      // Normally the order's own store. Inventory may take it from any other
      // location that holds enough, so stock sitting elsewhere is not stuck.
      const holds = (key) => Object.prototype.hasOwnProperty.call(balances, key);
      if (line.fromStore && hasStoreBalances && !holds(line.fromStore)) {
        const error = new Error(`${fabric.name} is not held at that location`);
        error.status = 400;
        throw error;
      }
      const allocationStore = line.fromStore && hasStoreBalances ? line.fromStore : normalizeStoreKey(invoice.store);
      // Read only a balance the fabric really has; anything else is nothing.
      const available = hasStoreBalances ? (holds(allocationStore) ? Number(balances[allocationStore]) : 0) : Number(fabric.quantity || 0);
      if (!Number.isFinite(available) || line.amount > available) {
        const error = new Error(`Only ${available} ${fabric.unit} of ${fabric.name} is available at ${allocationStore === 'storage' ? 'Storage' : storeShortLabel(allocationStore)}`);
        error.status = 400;
        throw error;
      }
      fabrics.push({ fabric, amount: line.amount, remaining: inventoryDecimal(available - line.amount), allocationStore, balances, hasStoreBalances });
    }

    const allocated = [];
    for (const entry of fabrics) {
      const nextTotal = inventoryDecimal(Number(entry.fabric.quantity || 0) - entry.amount);
      await entry.fabric.update({
        quantity: nextTotal,
        ...(entry.hasStoreBalances ? { stockByStore: { ...entry.balances, [entry.allocationStore]: entry.remaining } } : {}),
      }, { transaction });
      await recordStock(entry.fabric, {
        type: 'usage', change: -entry.amount, store: entry.allocationStore,
        reason: `Released for ${invoice.invoiceNumber}${itemName ? ` (${itemName})` : ''} to ${tailorName}`,
        reference: invoice.invoiceNumber, by: req.staff, transaction,
      });
      await InventoryAllocation.create({
        fabricId: entry.fabric.id,
        fabricName: entry.fabric.name,
        quantity: entry.amount,
        unit: entry.fabric.unit,
        invoiceNumber: invoice.invoiceNumber,
        customerName: invoice.customerName,
        tailorName,
        store: entry.allocationStore,
        itemIndex,
        itemName,
        // Unique per row. The same fabric can be taken more than once for one garment
        // (a suit's jacket and pants, or a top-up later), so the fabric alone cannot
        // tell two rows apart.
        trackingToken: `${token}:${itemIndex ?? 'job'}:${entry.fabric.id}:${crypto.randomUUID()}`,
      }, { transaction });
      allocated.push({
        fabricId: entry.fabric.id,
        name: entry.fabric.name,
        unit: entry.fabric.unit,
        quantity: entry.amount,
        // Where it was taken from and what that place has left, so the release
        // can be read back against the stock records.
        store: entry.allocationStore,
        remainingAfter: entry.remaining,
      });
    }

    const [first] = fabrics;
    const itemFields = {
      fabricAllocations: allocated,
      fabric: first.fabric.name,
      fabricId: first.fabric.id,
      fabricUsage: first.amount,
      fabricUnit: first.fabric.unit,
      fabricAllocated: true,
      fabricAllocatedAt: new Date().toISOString(),
      // A replacement is also the new selection on the garment, so the job
      // shows the fabric that was actually taken. Customer-supplied lines stay.
      ...(overriding && targetItem ? {
        fabrics: [
          ...(targetItem.fabrics || []).filter((entry) => entry.clientSupplied),
          ...fabrics.map((entry, position) => ({
            fabricId: entry.fabric.id,
            name: entry.fabric.name,
            unit: entry.fabric.unit,
            quantity: entry.amount,
            ...(merged[position]?.departmentKey ? { departmentKey: merged[position].departmentKey } : {}),
          })),
        ],
        fabricOverriddenBy: req.staff?.displayName || '',
        fabricOverriddenAt: new Date().toISOString(),
      } : {}),
      ...(targetItem?.fabricRequest ? {
        fabricRequest: { ...targetItem.fabricRequest, status: 'Approved', approvedBy: req.staff?.displayName || '', approvedAt: new Date().toISOString() },
      } : {}),
    };

    let nextOrderSheet;
    if (targetItem) {
      const nextItems = items.map((entry, index) => (index === itemIndex ? { ...entry, ...itemFields } : entry));
      nextOrderSheet = {
        ...orderSheet,
        items: nextItems,
        // Mirrored for the board/tracking page, which read these single
        // fields rather than iterating items: true only once every item
        // that actually has fabric chosen has had it allocated — an item
        // left as "Nil, Production will choose" never needed one, so it
        // can't hold this true forever, and the fields below come from
        // whichever item has them first rather than assuming item 0.
        fabricAllocated: nextItems.every((entry) => (
          entry.fabricAllocated || !(entry.fabrics || []).some((fabric) => fabric.fabricId || fabric.clientSupplied)
        )),
        fabricAllocations: nextItems.flatMap((entry) => entry.fabricAllocations || []),
        ...(overriding ? { fabrics: nextItems.flatMap((entry) => entry.fabrics || []) } : {}),
        ...(() => {
          const withFabric = nextItems.find((entry) => entry.fabric);
          return withFabric ? {
            fabric: withFabric.fabric,
            fabricId: withFabric.fabricId,
            fabricUsage: withFabric.fabricUsage,
            fabricUnit: withFabric.fabricUnit,
          } : {};
        })(),
        tailor: orderSheet.tailor && orderSheet.tailor !== 'Unassigned' ? orderSheet.tailor : (assignedTailor || 'Unassigned'),
      };
    } else {
      nextOrderSheet = { ...orderSheet, ...itemFields, tailor: assignedTailor || orderSheet.tailor || 'Unassigned' };
    }
    await invoice.update({ payload: { ...payload, orderSheet: nextOrderSheet } }, { transaction });

    allocationResult = {
      fabric: first.fabric,
      allocated,
      orderSheet: nextOrderSheet,
      low: fabrics.filter((entry) => entry.remaining <= Number(entry.fabric.lowStockThreshold || 0)),
    };
  });

  // Stock moved: any other order waiting on these fabrics is held or let go.
  await refreshFabricHolds([...allocationResult.allocated, ...returned].map((line) => line.fabricId));

  for (const entry of allocationResult.low) {
    // Nothing left is its own, louder notice; Inventory and Production plan around it.
    const out = Number(entry.remaining) <= 0;
    await notifyRoles(
      out ? ['owner', 'admin', 'inventory_manager', 'production_manager'] : ['owner', 'admin', 'inventory_manager'],
      out
        ? `${entry.fabric.name} is out of stock.`
        : `${entry.fabric.name} is at or below its low-stock threshold (${entry.remaining} ${entry.fabric.unit} remaining).`,
      { fabricId: entry.fabric.id, event: out ? 'stock_out' : 'low_stock' }
    );
  }

  await notifyRoles(
    ['inventory_manager'],
    returned.length
      ? `${req.staff?.displayName || 'The Owner'} replaced the fabric on ${sourceInvoice.invoiceNumber}: ${returned.map((line) => `${line.quantity} ${line.unit} of ${line.name}`).join(', ')} went back to stock and ${allocationResult.allocated.map((line) => `${line.quantity} ${line.unit} of ${line.name}`).join(', ')} was allocated.`
      : `${allocationResult.allocated.map((line) => `${line.quantity} ${line.unit} of ${line.name}`).join(', ')} was allocated to ${sourceInvoice.invoiceNumber}.`,
    { invoiceNumber: sourceInvoice.invoiceNumber, event: 'fabric_allocated' }
  );

  res.json({ success: true, data: { ...allocationResult, returned } });
}));

// The Owner or Admin takes a garment's released fabric back out of the job —
// whoever released it. The stock returns to where it was taken from, the
// allocation records go, and the garment is left with no fabric chosen so
// Production picks again (and Inventory approves again). Nothing changes once
// the order is completed.
router.post('/fabrics/allocate/release', requireRole('owner', 'admin'), asyncHandler(async (req, res) => {
  const { trackingToken: token } = req.body;
  const itemIndex = Number.isInteger(req.body.itemIndex) ? req.body.itemIndex : null;
  if (!token) return res.status(400).json({ success: false, message: 'Say which order the fabric is on' });
  const sourceInvoice = await findSentInvoiceByTrackingToken(token);
  if (!sourceInvoice) return res.status(404).json({ success: false, message: 'Production order sheet not found' });

  let outcome;
  await db.sequelize.transaction(async (transaction) => {
    const invoice = await SentInvoice.findByPk(sourceInvoice.id, { transaction, lock: transaction.LOCK.UPDATE });
    const payload = invoice.payload || {};
    const orderSheet = payload.orderSheet || {};
    if (PRODUCTION_ASSIGNMENT_LOCKED_STATUSES.has(orderSheet.status) && !mayCorrectFinishedJob(req.staff)) {
      const error = new Error('Fabric allocation is locked once the order is completed');
      error.status = 409;
      throw error;
    }
    const items = Array.isArray(orderSheet.items) ? orderSheet.items : null;
    const targetItem = items && itemIndex !== null ? items[itemIndex] : null;
    if (items && itemIndex !== null && !targetItem) {
      const error = new Error(`There is no item ${itemIndex + 1} on this order`);
      error.status = 400;
      throw error;
    }
    if (!(targetItem ? targetItem.fabricAllocated : orderSheet.fabricAllocated)) {
      const error = new Error('No fabric has been allocated here');
      error.status = 409;
      throw error;
    }
    // One fabric of several can be taken off (`fabricKey`: a stock fabric's id, or
    // client-supplied / private-supplied). Taking off the last one, or no key at
    // all, clears the garment as it always did.
    const fabricKey = typeof req.body.fabricKey === 'string' ? req.body.fabricKey : '';
    const keyOf = (entry) => (entry.privateSupplied ? 'private-supplied' : entry.clientSupplied ? 'client-supplied' : entry.fabricId);
    const holder = targetItem || orderSheet;
    const heldFabrics = Array.isArray(holder.fabrics) ? holder.fabrics : [];
    const remainingFabrics = fabricKey ? heldFabrics.filter((entry) => keyOf(entry) !== fabricKey) : [];
    if (fabricKey && remainingFabrics.length === heldFabrics.length) {
      const error = new Error('That fabric is not on this garment');
      error.status = 409;
      throw error;
    }
    const partial = Boolean(fabricKey) && remainingFabrics.length > 0;
    const restored = await returnAllocatedFabric({ invoice, orderSheet, targetItem, itemIndex, transaction, by: req.staff, why: 'Released fabric taken back', only: partial ? fabricKey : undefined });

    // What is left once one fabric has come off and others stay.
    const reduced = (entry) => {
      const first = remainingFabrics[0];
      return {
        ...entry,
        fabrics: remainingFabrics,
        fabricAllocations: (entry.fabricAllocations || []).filter((line) => String(line.fabricId) !== String(fabricKey)),
        fabric: first.privateSupplied ? 'Private supplied' : first.clientSupplied ? 'Client supplied' : first.name || '',
        fabricId: first.fabricId || '',
        fabricUnit: first.unit || '',
        fabricUsage: first.quantity || '',
      };
    };

    // Everything that says fabric was chosen or released is cleared.
    const cleared = (entry) => {
      const { fabricAllocatedAt, fabricRequest, fabricConfirmed, fabricOverriddenBy, fabricOverriddenAt, ...rest } = entry;
      return { ...rest, fabrics: [], fabric: '', fabricId: '', fabricUnit: '', fabricUsage: '', fabricAllocations: [], fabricAllocated: false };
    };
    let nextOrderSheet;
    if (targetItem) {
      const nextItems = items.map((entry, index) => (index === itemIndex ? (partial ? reduced(entry) : cleared(entry)) : entry));
      const withFabric = nextItems.find((entry) => entry.fabric);
      nextOrderSheet = {
        ...orderSheet,
        items: nextItems,
        fabrics: nextItems.flatMap((entry) => entry.fabrics || []),
        fabricAllocations: nextItems.flatMap((entry) => entry.fabricAllocations || []),
        // Still true only while some garment really holds released fabric.
        fabricAllocated: nextItems.some((entry) => entry.fabricAllocated),
        fabric: withFabric?.fabric || '',
        fabricId: withFabric?.fabricId || '',
        fabricUsage: withFabric?.fabricUsage || '',
        fabricUnit: withFabric?.fabricUnit || '',
        updatedAt: new Date().toISOString(),
      };
    } else {
      nextOrderSheet = { ...(partial ? reduced(orderSheet) : cleared(orderSheet)), updatedAt: new Date().toISOString() };
    }
    await invoice.update({ payload: { ...payload, orderSheet: nextOrderSheet } }, { transaction });
    outcome = { orderSheet: nextOrderSheet, restored, itemName: targetItem?.item || '' };
  });

  // Stock came back, so orders held for want of it are looked at again.
  await refreshFabricHolds(outcome.restored.map((line) => line.fabricId));
  const what = outcome.restored.map((line) => `${line.quantity} ${line.unit} of ${line.name}`).join(', ');
  await notifyRoles(
    ['inventory_manager', 'production_manager'],
    `${req.staff?.displayName || 'The Owner'} removed the fabric from ${outcome.itemName || sourceInvoice.invoiceNumber} on ${sourceInvoice.invoiceNumber}${what ? `; ${what} went back to stock` : ''}.`,
    { invoiceNumber: sourceInvoice.invoiceNumber, event: 'fabric_released' }
  );
  res.json({ success: true, data: outcome });
}));

const notificationsForTailor = async (items, staff, { deduplicate = false } = {}) => {
  const invoiceNumbers = [...new Set(items
    .map((item) => item.metadata?.invoiceNumber)
    .filter(Boolean))];
  const invoices = invoiceNumbers.length ? await SentInvoice.findAll({
    where: { invoiceNumber: { [Op.in]: invoiceNumbers } },
    // Only the parts of the order sheet that decide whether a tailor works on
    // it. The whole payload carries photos and is far too heavy to fetch for
    // every notification poll.
    attributes: ['invoiceNumber', [db.sequelize.literal(`jsonb_build_object('orderSheet', jsonb_build_object(
      'archivedAt', "SentInvoice"."payload"->'orderSheet'->'archivedAt',
      'tailor', "SentInvoice"."payload"->'orderSheet'->'tailor',
      'tailors', "SentInvoice"."payload"->'orderSheet'->'tailors',
      'departments', "SentInvoice"."payload"->'orderSheet'->'departments',
      'items', (
        SELECT COALESCE(jsonb_agg(jsonb_build_object('tailors', line->'tailors', 'departments', line->'departments')), '[]'::jsonb)
        FROM jsonb_array_elements(CASE WHEN jsonb_typeof("SentInvoice"."payload"->'orderSheet'->'items') = 'array'
          THEN "SentInvoice"."payload"->'orderSheet'->'items' ELSE '[]'::jsonb END) AS line
      )
    ))`), 'payload']],
  }) : [];
  const invoicesByNumber = new Map(invoices.map((invoice) => [invoice.invoiceNumber, invoice]));

  const visible = items.filter((item) => {
    const metadata = item.metadata || {};
    const addressedToTailor = metadata.tailorId
      ? String(metadata.tailorId) === String(staff.id)
      : metadata.tailorName
        ? metadata.tailorName === staff.displayName
        : false;
    const invoice = metadata.invoiceNumber ? invoicesByNumber.get(metadata.invoiceNumber) : null;

    // Old rows did not always identify their intended tailor. They are safe to
    // retain only when the referenced order proves it belongs to this tailor.
    if (invoice) return tailorHasDepartmentWork(staff, invoice.payload?.orderSheet) && (addressedToTailor || (!metadata.tailorId && !metadata.tailorName));
    return addressedToTailor;
  });

  if (!deduplicate) return visible;
  const seenAssignments = new Set();
  return visible.filter((item) => {
    if (item.metadata?.event !== 'tailor_assigned') return true;
    const key = item.metadata?.invoiceNumber || item.id;
    if (seenAssignments.has(key)) return false;
    seenAssignments.add(key);
    return true;
  });
};

// Store-manager notifications used to be role-wide: every manager received
// every approval, payment, production update and comment from every store.
// Resolve the referenced invoices in one query, then retain only work from the
// manager's assigned store. An all-store manager is scoped to invoices they
// personally raised, because there is no single store assignment to use.
const notificationsForStoreManager = async (items, staff) => {
  const invoiceNumbers = [...new Set(items
    .map((item) => item.metadata?.invoiceNumber)
    .filter(Boolean))];
  const invoices = invoiceNumbers.length ? await SentInvoice.findAll({
    where: { invoiceNumber: { [Op.in]: invoiceNumbers } },
    attributes: ['invoiceNumber', 'store', 'createdByStaffId'],
  }) : [];
  const invoicesByNumber = new Map(invoices.map((invoice) => [invoice.invoiceNumber, invoice]));
  const assignedStore = normalizeStoreKey(staff.store);

  return items.filter((item) => {
    const metadata = item.metadata || {};
    if (metadata.storeManagerId) return String(metadata.storeManagerId) === String(staff.id);
    const invoice = metadata.invoiceNumber ? invoicesByNumber.get(metadata.invoiceNumber) : null;
    if (invoice) {
      if (String(invoice.createdByStaffId || '') === String(staff.id)) return true;
      return assignedStore !== 'all' && normalizeStoreKey(invoice.store) === assignedStore;
    }
    // A store-specific notification without an invoice may still be safely
    // routed when its producer records the store explicitly. Role-wide system
    // notices are deliberately excluded from a manager's operational inbox.
    return Boolean(metadata.store) && assignedStore !== 'all'
      && normalizeStoreKey(metadata.store) === assignedStore;
  });
};

// The inbox's own rule for who sees a notification, used to decide who is pushed it.
const notificationVisibleTo = async (notification, staff) => {
  if (staff.role === 'tailor') return (await notificationsForTailor([notification], staff)).length > 0;
  if (staff.role === 'store_manager') return (await notificationsForStoreManager([notification], staff)).length > 0;
  return true;
};

// Phones and browsers a member of staff has allowed notifications on.
router.get('/push/public-key', asyncHandler(async (req, res) => {
  const key = pushService.publicKey();
  res.json({ success: true, data: { enabled: Boolean(key), publicKey: key } });
}));

router.post('/push/subscribe', asyncHandler(async (req, res) => {
  const subscription = req.body?.subscription || {};
  const { endpoint, keys = {} } = subscription;
  if (!pushService.publicKey()) return res.status(503).json({ success: false, message: 'Push notifications are not set up on the server yet' });
  if (typeof endpoint !== 'string' || !pushService.isPushEndpoint(endpoint) || !keys.p256dh || !keys.auth) {
    return res.status(400).json({ success: false, message: 'That is not a valid push subscription' });
  }
  // A browser keeps its endpoint when someone else signs in on it, so it moves to them.
  const values = { staffId: req.staff.id, role: req.staff.role, endpoint, p256dh: String(keys.p256dh), auth: String(keys.auth), userAgent: String(req.get('user-agent') || '').slice(0, 300) };
  const existing = await db.PushSubscription.findOne({ where: { endpoint } });
  if (existing) await existing.update(values); else await db.PushSubscription.create(values);
  res.json({ success: true, data: { subscribed: true } });
}));

router.post('/push/unsubscribe', asyncHandler(async (req, res) => {
  const endpoint = String(req.body?.endpoint || '');
  if (endpoint) await db.PushSubscription.destroy({ where: { endpoint, staffId: req.staff.id } });
  res.json({ success: true, data: { subscribed: false } });
}));

// So someone can check their own phone is set up, without waiting for a real event.
router.post('/push/test', asyncHandler(async (req, res) => {
  const mine = await db.PushSubscription.count({ where: { staffId: req.staff.id } });
  if (!mine) return res.status(409).json({ success: false, message: 'This device is not subscribed yet' });
  const note = { id: `test-${Date.now()}`, recipientRole: req.staff.role, message: 'Push notifications are working on this device.', metadata: { title: 'twif' } };
  const result = await pushService.pushNotifications(db, [note], async () => true, undefined, { onlyStaffId: req.staff.id });
  res.json({ success: true, data: { sent: result.sent } });
}));

router.get('/notifications', asyncHandler(async (req, res) => {
  const role = req.staff?.role;
  if (!role) return res.status(400).json({ success: false, message: 'role is required' });
  let items = await OmsNotification.findAll({
    where: { recipientRole: role },
    order: [['createdAt', 'DESC']],
    // Filtering happens after invoice resolution. Fetch enough candidates so
    // another busy store cannot push this manager's relevant rows out.
    limit: role === 'store_manager' ? 500 : 100,
  });
  if (role === 'tailor') {
    items = await notificationsForTailor(items, req.staff, { deduplicate: true });
  } else if (role === 'store_manager') {
    items = (await notificationsForStoreManager(items, req.staff)).slice(0, 100);
  }
  res.json({
    success: true,
    data: {
      notifications: items,
      unreadCount: items.filter((item) => !item.isRead).length,
    },
  });
}));

router.patch('/notifications/read-all', asyncHandler(async (req, res) => {
  const role = req.staff?.role;
  if (!role) return res.status(400).json({ success: false, message: 'role is required' });

  let items = await OmsNotification.findAll({ where: { recipientRole: role, isRead: false } });
  if (role === 'tailor') {
    items = await notificationsForTailor(items, req.staff);
  } else if (role === 'store_manager') {
    items = await notificationsForStoreManager(items, req.staff);
  }
  if (items.length) {
    await OmsNotification.update(
      { isRead: true },
      { where: { id: items.map((item) => item.id) } }
    );
  }
  res.json({ success: true, data: { updated: items.length } });
}));

router.get('/fabrics/allocations', asyncHandler(async (req, res) => {
  const from = req.query.from ? new Date(req.query.from) : null;
  const to = req.query.to ? new Date(req.query.to) : null;
  if ((from && Number.isNaN(from.getTime())) || (to && Number.isNaN(to.getTime())) || (from && to && from >= to)) {
    return res.status(400).json({ success: false, message: 'Allocation date range is invalid.' });
  }
  const createdAt = {
    ...(from ? { [Op.gte]: from } : {}),
    ...(to ? { [Op.lt]: to } : {}),
  };
  const ranged = from || to;
  const allocations = await InventoryAllocation.findAll({
    ...(ranged ? { where: { createdAt } } : {}),
    order: [['createdAt', 'DESC']],
    // The dashboard's general activity feed stays bounded. A deliberate date
    // range (used by "Today's Allocations") returns the complete period.
    ...(ranged ? {} : { limit: 250 }),
  });
  res.json({ success: true, data: { allocations } });
}));


// ── SETTINGS AND MEMBERSHIP TIERS ─────────────────────────────────────────
// Both live as JSON rows in PlatformSettings rather than tables of their own,
// so they need no migration to reach an environment.

const SETTINGS_KEY = 'oms.settings';
const TIERS_KEY = 'oms.membership_tiers';

const DEFAULT_SETTINGS = {
  businessName: 'The Way It Fits',
  supportEmail: '',
  supportPhone: '',
  invoicePrefix: 'INV',
  invoiceValidityHours: 48,
  productionLeadTimeWeeks: 4,
  collectionReminderDays: 7,
  lowStockThreshold: 5,
  currency: 'NGN',
  requirePaymentEvidence: true,
  // How much of an invoice has to be paid before the order may be worked.
  // Settled with Henry on 12 August: 70%, changeable here. The invoice asks the
  // customer for 80% upfront, which leaves a little room above the gate.
  paymentReleasePercent: 70,
  notifyOnLowStock: true,
  notifyOnNewInvoice: true,
};

// Elite is the tier the invoice discount reads from; the rest describe where a
// customer sits. Discounts are percentages of the invoice subtotal.
const DEFAULT_TIERS = [
  { id: 'new', name: 'New', discountPercent: 0, colour: '#8a7a6a', description: 'Created manually, no confirmed orders yet.', minSpend: 0, minOrders: 0, minMonths: 0, isDefault: true },
  { id: 'active', name: 'Active', discountPercent: 0, colour: '#2a7d4f', description: 'Has ordered within the last 12 months.', minSpend: 0, minOrders: 1, minMonths: 0, isDefault: true },
  { id: 'non-active', name: 'Non-Active', discountPercent: 0, colour: '#8a3520', description: 'No confirmed orders in the last 12 months.', minSpend: 0, minOrders: 0, minMonths: 12, isDefault: true },
  { id: 'elite', name: 'Elite Member', discountPercent: 5, colour: '#c97b08', description: 'Automatic discount on every invoice.', minSpend: 3000000, minOrders: 12, minMonths: 12, isDefault: true },
];

const readSetting = async (key, fallback) => {
  const row = await db.PlatformSettings.findOne({ where: { key } });
  if (!row) return fallback;
  try {
    return JSON.parse(row.value);
  } catch {
    return fallback;
  }
};

const writeSetting = async (key, value, category) => {
  const [row, created] = await db.PlatformSettings.findOrCreate({
    where: { key },
    defaults: { key, value: JSON.stringify(value), dataType: 'json', category },
  });
  if (!created) await row.update({ value: JSON.stringify(value), dataType: 'json', category });
  return value;
};

const slugForTier = (name) => String(name).trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');

router.get('/settings', asyncHandler(async (req, res) => {
  const stored = await readSetting(SETTINGS_KEY, {});
  res.json({ success: true, data: { settings: { ...DEFAULT_SETTINGS, ...stored } } });
}));

// Settings decide how the shop runs — the payment gate among them — so they
// are the Owner's and Admin's to change, not any signed-in member of staff's.
router.put('/settings', requireRole('owner', 'admin'), asyncHandler(async (req, res) => {
  const incoming = req.body || {};
  // Only known keys are stored, so the settings row cannot become a dumping
  // ground for whatever a client happens to post.
  const next = Object.fromEntries(Object.keys(DEFAULT_SETTINGS)
    .filter((key) => Object.prototype.hasOwnProperty.call(incoming, key))
    .map((key) => {
      const fallback = DEFAULT_SETTINGS[key];
      const value = incoming[key];
      if (typeof fallback === 'number') return [key, Number.isFinite(Number(value)) ? Number(value) : fallback];
      if (typeof fallback === 'boolean') return [key, Boolean(value)];
      return [key, String(value ?? '').trim()];
    }));

  // A release threshold outside 0–100 would either hold every order for ever or
  // let every one through.
  if ('paymentReleasePercent' in next) {
    next.paymentReleasePercent = Math.min(100, Math.max(0, Math.round(next.paymentReleasePercent)));
  }

  const current = await readSetting(SETTINGS_KEY, {});
  const settings = { ...DEFAULT_SETTINGS, ...current, ...next };
  await writeSetting(SETTINGS_KEY, settings, 'oms');
  res.json({ success: true, data: { settings } });
}));

router.get('/membership-tiers', asyncHandler(async (req, res) => {
  const tiers = await readSetting(TIERS_KEY, DEFAULT_TIERS);
  const customers = await Customer.findAll({ order: [['createdAt', 'DESC']] });

  // Customers are counted against the tier their category names, so the page
  // shows who is actually on each tier rather than a static number.
  const withCounts = tiers.map((tier) => {
    const members = customers.filter((customer) => slugForTier(customer.category || 'New') === tier.id);
    return {
      ...tier,
      memberCount: members.length,
      members: members.slice(0, 50).map((customer) => ({
        id: customer.id,
        fullName: customer.fullName,
        phone: customer.phone,
        email: customer.email,
        storeCreditBalance: Number(customer.storeCreditBalance || 0),
        createdAt: customer.createdAt,
      })),
    };
  });

  const known = new Set(tiers.map((tier) => tier.id));
  const unassigned = customers.filter((customer) => !known.has(slugForTier(customer.category || 'New')));

  res.json({ success: true, data: { tiers: withCounts, unassignedCount: unassigned.length } });
}));

router.post('/membership-tiers', requireRole('owner', 'admin'), asyncHandler(async (req, res) => {
  const { name, discountPercent = 0, colour = '#8a7a6a', description = '', minSpend = 0, minOrders = 0, minMonths = 0 } = req.body || {};
  if (!String(name || '').trim()) return res.status(400).json({ success: false, message: 'A membership name is required.' });

  const discount = Number(discountPercent);
  if (!Number.isFinite(discount) || discount < 0 || discount > 100) {
    return res.status(400).json({ success: false, message: 'Discount must be between 0 and 100.' });
  }

  const tiers = await readSetting(TIERS_KEY, DEFAULT_TIERS);
  const id = slugForTier(name);
  if (!id) return res.status(400).json({ success: false, message: 'That membership name cannot be used.' });
  if (tiers.some((tier) => tier.id === id)) {
    return res.status(409).json({ success: false, message: 'A membership with that name already exists.' });
  }

  const tier = {
    id,
    name: String(name).trim(),
    discountPercent: discount,
    colour,
    description: String(description || '').trim(),
    minSpend: Number(minSpend) || 0,
    minOrders: Number(minOrders) || 0,
    minMonths: Number(minMonths) || 0,
    isDefault: false,
  };
  await writeSetting(TIERS_KEY, [...tiers, tier], 'oms');
  await notifyRoles(['owner', 'admin'], `A new membership "${tier.name}" was created at ${tier.discountPercent}% discount.`, { event: 'membership_created', tierId: tier.id });
  res.status(201).json({ success: true, data: { tier } });
}));

router.patch('/membership-tiers/:id', requireRole('owner', 'admin'), asyncHandler(async (req, res) => {
  const tiers = await readSetting(TIERS_KEY, DEFAULT_TIERS);
  const index = tiers.findIndex((tier) => tier.id === req.params.id);
  if (index === -1) return res.status(404).json({ success: false, message: 'Membership not found.' });

  const { name, discountPercent, colour, description, minSpend, minOrders, minMonths } = req.body || {};
  if (discountPercent !== undefined) {
    const discount = Number(discountPercent);
    if (!Number.isFinite(discount) || discount < 0 || discount > 100) {
      return res.status(400).json({ success: false, message: 'Discount must be between 0 and 100.' });
    }
  }

  const existing = tiers[index];
  const updated = {
    ...existing,
    // The id is the link to a customer's category, so renaming a built-in
    // membership must not move every customer off it.
    name: name !== undefined && String(name).trim() ? String(name).trim() : existing.name,
    discountPercent: discountPercent !== undefined ? Number(discountPercent) : existing.discountPercent,
    colour: colour ?? existing.colour,
    description: description !== undefined ? String(description).trim() : existing.description,
    minSpend: minSpend !== undefined ? Number(minSpend) || 0 : existing.minSpend,
    minOrders: minOrders !== undefined ? Number(minOrders) || 0 : existing.minOrders,
    minMonths: minMonths !== undefined ? Number(minMonths) || 0 : existing.minMonths,
  };

  const next = [...tiers];
  next[index] = updated;
  await writeSetting(TIERS_KEY, next, 'oms');
  res.json({ success: true, data: { tier: updated } });
}));

router.delete('/membership-tiers/:id', requireRole('owner', 'admin'), asyncHandler(async (req, res) => {
  const tiers = await readSetting(TIERS_KEY, DEFAULT_TIERS);
  const tier = tiers.find((item) => item.id === req.params.id);
  if (!tier) return res.status(404).json({ success: false, message: 'Membership not found.' });
  if (tier.isDefault) {
    return res.status(409).json({ success: false, message: 'The built-in memberships cannot be deleted. Edit them instead.' });
  }

  const inUse = await Customer.count({ where: { category: tier.name } });
  if (inUse) {
    return res.status(409).json({ success: false, message: `${inUse} customer${inUse === 1 ? ' is' : 's are'} on this membership. Move them first.` });
  }

  await writeSetting(TIERS_KEY, tiers.filter((item) => item.id !== tier.id), 'oms');
  res.json({ success: true, message: 'Membership deleted.' });
}));

// How many jobs were finished in a period, counted across every invoice rather
// than just the most recent hundred the lists carry. A job is dated by the day
// Production marked it ready. Jobs finished before that day was recorded are
// given the last date their sheet changed, once, and keep it from then on, so
// a later save (scoring a tailor, say) cannot move them into a newer period.
// Weekly production targets. A week is Monday to Sunday (West Africa Time).
// What a tailor completed is counted across every finished job, not just the
// latest hundred the lists carry, and each week is its own count against the
// target in force for it. Nothing is added to or taken from any other week.
const departmentNamesFor = (staff) => tailorDepartmentsOf(staff).map((key) => listDepartments().find((entry) => entry.key === key)?.name || key);

const tailorWeeks = async (staff, weekCount, jobs, now) => {
  const current = tailorTargets.weekStartOf(now);
  const starts = Array.from({ length: weekCount }, (_, index) => tailorTargets.addWeeks(current, -index))
    // Only weeks the account existed for.
    .filter((weekStart) => tailorTargets.weekBounds(weekStart).end >= new Date(staff.createdAt || 0));
  if (!starts.length) return [];
  const stored = await TailorWeeklyRecord.findAll({ where: { staffId: staff.id, weekStart: { [Op.in]: starts } } });
  const byWeek = new Map(stored.map((record) => [String(record.weekStart), record]));
  const weeks = [];
  for (const weekStart of starts) {
    weeks.push(await tailorTargets.weekFigures(db, staff, weekStart, jobs, now, byWeek.get(weekStart) || null));
  }
  return weeks;
};

const readWeekCount = (value, fallback = 12) => Math.min(52, Math.max(1, Math.round(Number(value) || fallback)));

router.get('/tailor-targets', requireRole('owner', 'admin', 'production_manager'), asyncHandler(async (req, res) => {
  const now = new Date();
  const currentWeek = tailorTargets.weekStartOf(now);
  const asked = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.week || '')) ? tailorTargets.weekStartOf(new Date(`${req.query.week}T12:00:00Z`)) : currentWeek;
  // A week that has not begun has nothing to show.
  const weekStart = asked > currentWeek ? currentWeek : asked;

  await tailorTargets.ensureReadyDates(db);
  const tailors = await StaffUser.findAll({ where: { role: 'tailor', status: 'active' }, order: [['displayName', 'ASC']] });
  // The weeks behind the one on screen, for the review flags.
  const jobs = await tailorTargets.finishedJobsSince(db, tailorTargets.weekBounds(tailorTargets.addWeeks(weekStart < currentWeek ? weekStart : currentWeek, -8)).start);

  const rows = [];
  for (const staff of tailors) {
    // Eight weeks back, which the jobs read above cover in full.
    const weeks = await tailorWeeks(staff, 8, jobs, now);
    const shown = weeks.find((week) => week.weekStart === weekStart)
      || await tailorTargets.weekFigures(db, staff, weekStart, jobs, now, await TailorWeeklyRecord.findOne({ where: { staffId: staff.id, weekStart } }));
    rows.push({
      id: staff.id,
      name: staff.displayName,
      departments: departmentNamesFor(staff),
      grade: staff.tailorGrade,
      target: shown.target,
      completed: shown.completed,
      status: shown.status,
      // Worked out from the weeks already finished; only ever shown to management.
      flag: tailorTargets.reviewFlag(weeks.filter((week) => week.closed)),
    });
  }
  const bounds = tailorTargets.weekBounds(weekStart);
  // Tailors with a target come first; those without one are grouped at the
  // bottom. Within each group the order stays alphabetical (the query order).
  const hasTarget = (row) => (Number(row.target) > 0 ? 0 : 1);
  const sortedRows = rows
    .map((row, position) => ({ row, position }))
    .sort((a, b) => hasTarget(a.row) - hasTarget(b.row) || a.position - b.position)
    .map(({ row }) => row);
  res.json({
    success: true,
    data: {
      week: { start: weekStart, end: bounds.end.toISOString(), current: weekStart === currentWeek },
      tailors: sortedRows,
    },
  });
}));

router.get('/tailor-targets/history', requireRole('owner', 'admin', 'production_manager'), asyncHandler(async (req, res) => {
  const staff = await StaffUser.findOne({ where: { id: String(req.query.staffId || ''), role: 'tailor' } });
  if (!staff) return res.status(404).json({ success: false, message: 'Tailor not found' });
  const now = new Date();
  const count = readWeekCount(req.query.weeks);
  await tailorTargets.ensureReadyDates(db);
  const jobs = await tailorTargets.finishedJobsSince(db, tailorTargets.weekBounds(tailorTargets.addWeeks(tailorTargets.weekStartOf(now), -(count + 8))).start);
  const weeks = await tailorWeeks(staff, count, jobs, now);
  res.json({ success: true, data: { tailor: { id: staff.id, name: staff.displayName, departments: departmentNamesFor(staff), target: tailorTargets.targetForWeek(staff, tailorTargets.weekBounds(tailorTargets.weekStartOf(now)).end) }, weeks, flag: tailorTargets.reviewFlag(weeks.filter((week) => week.closed)) } });
}));

// A tailor's own record. The management flags are left out: they are for the
// people deciding on bonuses and reviews, not part of what a tailor is shown.
router.get('/tailor-targets/me', requireRole('tailor'), asyncHandler(async (req, res) => {
  const staff = await StaffUser.findByPk(req.staff.id);
  if (!staff) return res.status(404).json({ success: false, message: 'Account not found' });
  const now = new Date();
  const count = readWeekCount(req.query.weeks);
  await tailorTargets.ensureReadyDates(db);
  const jobs = await tailorTargets.finishedJobsSince(db, tailorTargets.weekBounds(tailorTargets.addWeeks(tailorTargets.weekStartOf(now), -(count + 8))).start);
  const weeks = await tailorWeeks(staff, count, jobs, now);
  res.json({ success: true, data: { tailor: { id: staff.id, name: staff.displayName, departments: departmentNamesFor(staff) }, weeks } });
}));

// What a tailor did in one week: the jobs counted in that week's figure, with the
// order, the department they worked and when it was finished. Only their own.
// The customer's delivery date is left out; it is not the tailor's to see.
router.get('/tailor-targets/me/jobs', requireRole('tailor', 'owner', 'admin', 'production_manager'), asyncHandler(async (req, res) => {
  // A tailor reads their own. The people who manage tailors read the one they name.
  const tailorStaff = req.staff.role === 'tailor'
    ? req.staff
    : (/^[0-9a-f-]{36}$/i.test(String(req.query.staffId || '')) ? await StaffUser.findOne({ where: { id: String(req.query.staffId), role: 'tailor' } }) : null);
  if (!tailorStaff) return res.status(404).json({ success: false, message: 'Tailor not found' });
  const now = new Date();
  const currentWeek = tailorTargets.weekStartOf(now);
  const asked = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.week || '')) ? tailorTargets.weekStartOf(new Date(`${req.query.week}T12:00:00Z`)) : currentWeek;
  const weekStart = asked > currentWeek ? currentWeek : asked;
  // A week, or any stretch of time (a month, a quarter, a year, a range they
  // picked) read by the same rule: finished jobs by the day they were finished.
  const rangeFrom = new Date(String(req.query.from || ''));
  const rangeTo = new Date(String(req.query.to || ''));
  const useRange = req.query.from && req.query.to && !Number.isNaN(rangeFrom.getTime()) && !Number.isNaN(rangeTo.getTime()) && rangeFrom <= rangeTo;
  const bounds = useRange ? { start: rangeFrom, end: rangeTo } : tailorTargets.weekBounds(weekStart);
  const name = tailorStaff.displayName;
  const mine = tailorDepartmentsOf(tailorStaff);

  await tailorTargets.ensureReadyDates(db);
  const rows = await tailorTargets.jobsCompletedBy(db, tailorTargets.asTailor(name, tailorStaff), bounds);
  const jobs = rows.map((row) => {
    const sheet = row.sheet || {};
    const items = Array.isArray(row.items) ? row.items : [];
    // A garment is theirs when they are named on it; a sheet that names them
    // only as a whole (an older one) shows the garments that name no one.
    const named = items.filter((item) => tailorTargets.piecesOfItem(item, name, mine) > 0);
    const shown = named.length ? named : items.filter((item) => !item.tailors?.length && !item.tailorAssignments?.length);
    const fabricNames = (list) => (Array.isArray(list) ? list : []).map((entry) => (entry?.clientSupplied ? (entry.privateSupplied ? 'Private supplied' : 'Client supplied') : entry?.name)).filter(Boolean);
    const shape = (item) => {
      const departments = Array.isArray(item.departments) ? item.departments : [];
      const theirs = departments.filter((department) => mine.includes(department));
      const worked = theirs.length ? theirs : departments;
      return {
        item: item.item || sheet.item || '',
        pieces: item.pieces || 1,
        departments: worked,
        // The moment each of their departments was marked ready, by them.
        departmentReadyAt: Object.fromEntries(worked.filter((department) => item.departmentReadyAt?.[department]).map((department) => [department, item.departmentReadyAt[department]])),
        fabric: [...new Set(fabricNames(item.fabrics))].join(', ') || item.fabric || sheet.fabric || '',
        designNotes: item.designNotes || '',
        departmentNotes: Object.fromEntries(worked.filter((department) => item.departmentNotes?.[department]).map((department) => [department, item.departmentNotes[department]])),
        departmentFields: Object.fromEntries(worked.filter((department) => item.departmentFields?.[department]).map((department) => [department, item.departmentFields[department]])),
        // The date for the departments this tailor worked: their own where
        // Production gave one, otherwise the garment's.
        // The tailor's own date where the item's pieces were shared out, otherwise
        // the department's, then the garment's.
        tailorDueDate: (Array.isArray(item.tailorAssignments) && item.tailorAssignments.some((line) => line.tailor === name)
          ? item.tailorAssignments.filter((line) => line.tailor === name).map((line) => line.dueDate).filter(Boolean).sort()[0] || ''
          : '')
          || worked.map((department) => item.tailorDueDates?.[department] || item.tailorDueDate || '').filter(Boolean).sort()[0] || item.tailorDueDate || '',
        // Their own share of those pieces. A garment that names no one is an
        // older sheet's, made whole by whoever the sheet names.
        myPieces: tailorTargets.piecesOfItem(item, name, mine) || Number(item.pieces) || 1,
        tailorReadyAt: item.tailorReadyAt?.[name] || undefined,
        ...(() => {
          // What this garment added to the week, when its pieces were handed to the tailor, and
          // whether they were finished by the day they were given to finish them.
          const mineHere = (row.lines || []).filter((entry) => entry.item === item);
          const readyAt = tailorTargets.latestOf(mineHere.map((entry) => entry.readyAt));
          const due = mineHere.map((entry) => entry.dueDate).filter(Boolean).sort()[0] || '';
          return {
            weekPieces: mineHere.reduce((sum, entry) => sum + entry.pieces, 0) || undefined,
            allocatedAt: mineHere.map((entry) => entry.allocatedAt).filter(Boolean).sort()[0] || '',
            readyAt: readyAt || '',
            timing: tailorTargets.timingOf(due, readyAt),
          };
        })(),
      };
    };
    const lines = shown.length ? shown.map(shape) : [shape({ ...sheet, departments: sheet.departments, tailorDueDate: sheet.tailorDueDate })];
    return {
      invoiceNumber: row.invoiceNumber,
      customer: row.customerName,
      store: row.store,
      status: sheet.status,
      // What this order added to the week's figure.
      pieces: row.pieces,
      // When the tailor marked their own work ready, not when Production confirmed the order.
      completedAt: row.finishedAt || sheet.readyAt,
      // When the tailor was given this work; the order's own date takes no part in it.
      allocatedAt: (row.lines || []).map((entry) => entry.allocatedAt).filter(Boolean).sort()[0] || null,
      dueDate: lines.map((line) => line.tailorDueDate).filter(Boolean).sort()[0] || sheet.tailorDueDate || '',
      productionNote: sheet.productionNote || '',
      items: lines,
    };
  });
  res.json({ success: true, data: { week: { start: weekStart, end: bounds.end.toISOString(), current: weekStart === currentWeek }, range: { start: bounds.start.toISOString(), end: bounds.end.toISOString() }, jobs } });
}));

const FINISHED_SHEET_STATES = ['Ready', 'Ready for Collection', 'Completed'];
router.get('/stats/completed-jobs', requireRole('owner', 'admin'), asyncHandler(async (req, res) => {
  const parse = (value) => { const at = new Date(String(value || '')); return Number.isNaN(at.getTime()) ? null : at; };
  const windows = [['from', 'to'], ['prevFrom', 'prevTo']].map(([a, b]) => [parse(req.query[a]), parse(req.query[b])]);
  if (!windows[0][0] || !windows[0][1]) return res.status(400).json({ success: false, message: 'A from and to date are needed' });

  const unstamped = await SentInvoice.findAll({
    where: {
      [Op.and]: [
        db.sequelize.literal(`("SentInvoice"."payload"->'orderSheet'->>'status') IN (${FINISHED_SHEET_STATES.map((state) => `'${state}'`).join(',')})`),
        db.sequelize.literal(`("SentInvoice"."payload"->'orderSheet'->>'readyAt') IS NULL`),
      ],
    },
  });
  for (const row of unstamped) {
    const sheet = row.payload.orderSheet;
    const when = sheet.updatedAt || (row.updatedAt ? new Date(row.updatedAt).toISOString() : new Date().toISOString());
    await row.update({ payload: { ...row.payload, orderSheet: { ...sheet, readyAt: when } } });
  }

  const countBetween = async (start, end) => {
    if (!start || !end) return null;
    const [rows] = await db.sequelize.query(
      `SELECT COUNT(*)::int AS count FROM "SentInvoices"
       WHERE ("payload"->'orderSheet'->>'status') IN (:states)
         AND ("payload"->>'archivedAt') IS NULL
         AND ("payload"->'orderSheet'->>'archivedAt') IS NULL
         AND ("payload"->'orderSheet'->>'readyAt')::timestamptz >= :start
         AND ("payload"->'orderSheet'->>'readyAt')::timestamptz <= :end`,
      { replacements: { states: FINISHED_SHEET_STATES, start, end } }
    );
    return rows[0]?.count ?? 0;
  };
  res.json({ success: true, data: { count: await countBetween(...windows[0]), previous: await countBetween(...windows[1]) } });
}));

// Reports and the Overview both read their Total Revenue and Total Invoice from
// here, so the two pages cannot disagree: the same invoices, the same payments,
// the same day boundaries. A day means that day in Lagos (UTC+1), which is where
// the shop is, not the UTC day; a full timestamp is taken as given.
// Added up in a different order the same amounts can differ in the last digit.
const roundMoney = (value) => Math.round(value * 100) / 100;

const periodBound = (value, endOfDay) => {
  if (!value) return null;
  const text = String(value);
  const at = /^\d{4}-\d{2}-\d{2}$/.test(text)
    ? new Date(`${text}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}+01:00`)
    : new Date(text);
  return Number.isNaN(at.getTime()) ? null : at;
};

const revenueReceivedBetween = async (startDate, endDate) => {
  const [[revenueRow]] = await db.sequelize.query(
    `SELECT COALESCE(SUM(amount), 0)::float AS total FROM (
       SELECT CASE WHEN (e->>'amount') ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN (e->>'amount')::numeric ELSE 0 END AS amount
       FROM "SentInvoices" s, jsonb_array_elements(s."payload"->'paymentHistory') e
       WHERE jsonb_typeof(s."payload"->'paymentHistory') = 'array'
         AND (e->>'recordedAt') ~ '^\\d{4}-\\d{2}-\\d{2}'
         AND (e->>'recordedAt')::timestamptz BETWEEN :start AND :end
         AND CASE WHEN (e->>'reviewStatus') IS NOT NULL THEN (e->>'reviewStatus') = 'Approved'
                  ELSE (s."payload"->>'accountApprovalStatus') = 'Approved' END
       UNION ALL
       SELECT CASE WHEN paid ~ '^[0-9]+(\\.[0-9]+)?$' THEN paid::numeric ELSE 0 END
       FROM (
         SELECT COALESCE(s."payload"->>'paid', s."payload"->>'amountPaid', s."payload"->>'amountReceived') AS paid
         FROM "SentInvoices" s
         WHERE (jsonb_typeof(s."payload"->'paymentHistory') IS DISTINCT FROM 'array' OR jsonb_array_length(s."payload"->'paymentHistory') = 0)
           AND s."createdAt" BETWEEN :start AND :end
           AND (s."payload"->>'accountApprovalStatus') = 'Approved'
       ) legacy
     ) received`,
    { replacements: { start: startDate, end: endDate } }
  );
  return roundMoney(Number(revenueRow?.total || 0));
};

const invoicedBetween = async (startDate, endDate) => {
  const rows = await SentInvoice.findAll({
    where: { createdAt: { [db.Sequelize.Op.between]: [startDate, endDate] } },
    attributes: ['total'],
  });
  return { invoiceCount: rows.length, totalInvoiced: roundMoney(rows.reduce((sum, invoice) => sum + Number(invoice.total || 0), 0)) };
};

const FAR_PAST = new Date('2000-01-01T00:00:00.000Z');
const periodFigures = async (start, end) => {
  const startDate = start || FAR_PAST;
  const endDate = end || new Date();
  const [invoiced, totalRevenue] = await Promise.all([invoicedBetween(startDate, endDate), revenueReceivedBetween(startDate, endDate)]);
  return { ...invoiced, totalRevenue };
};

router.get('/stats/period-figures', requireRole('owner', 'admin', 'accounts'), asyncHandler(async (req, res) => {
  const start = periodBound(req.query.from, false);
  const end = periodBound(req.query.to, true);
  if (start && end && start > end) return res.status(400).json({ success: false, message: 'Select a valid date range' });
  const prevStart = periodBound(req.query.prevFrom, false);
  const prevEnd = periodBound(req.query.prevTo, true);
  res.json({
    success: true,
    data: {
      current: await periodFigures(start, end),
      previous: prevStart && prevEnd ? await periodFigures(prevStart, prevEnd) : null,
    },
  });
}));

// On Time when an order was marked ready on or before the delivery date the Store
// Manager chose, Delayed when after it. Days are Lagos days, like every report.
// Nothing here reads the tailor's due date: tailors are measured separately.
const lagosDay = (value) => {
  const at = new Date(value);
  return Number.isNaN(at.getTime()) ? '' : new Date(at.getTime() + 3600000).toISOString().slice(0, 10);
};
const leadTimeStatusOf = (delivery, readyAt) => {
  const due = String(delivery || '').slice(0, 10);
  const ready = readyAt ? lagosDay(readyAt) : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(due) || !ready) return null;
  return ready <= due ? 'On Time' : 'Delayed';
};

// Lead-time performance by store, over orders the Production Manager has marked
// ready. Owner, Admin and the Production Manager see every store; a Store Manager only their own.
router.get('/stats/lead-time', requireRole('owner', 'admin', 'production_manager', 'store_manager'), asyncHandler(async (req, res) => {
  // A Store Manager is held to their own store, as everywhere else; one whose
  // account covers every store (store "all") is not held to one.
  const ownStore = req.staff?.role === 'store_manager' && req.staff.store && req.staff.store !== 'all' ? req.staff.store : null;
  const start = periodBound(req.query.from, false);
  const end = periodBound(req.query.to, true);
  const [rows] = await db.sequelize.query(
    `SELECT s."store" AS store,
            s."payload"->'orderSheet'->>'delivery' AS delivery,
            s."payload"->>'deliveryDate' AS "invoiceDelivery",
            s."payload"->'orderSheet'->>'readyAt' AS "readyAt"
     FROM "SentInvoices" s
     WHERE (s."payload"->'orderSheet'->>'status') IN (:states)
       AND (s."payload"->'orderSheet'->>'readyAt') ~ '^\\d{4}-\\d{2}-\\d{2}'
       AND (s."payload"->>'archivedAt') IS NULL
       AND (s."payload"->'orderSheet'->>'archivedAt') IS NULL
       ${ownStore ? 'AND s."store" = :ownStore' : ''}`,
    { replacements: { states: FINISHED_SHEET_STATES, ...(ownStore ? { ownStore } : {}) } }
  );
  const byStore = new Map((ownStore ? [ownStore] : storeKeys()).map((key) => [key, { store: key, name: storeShortLabel(key), ready: 0, onTime: 0, delayed: 0 }]));
  for (const row of rows) {
    const readyAt = new Date(row.readyAt);
    if ((start && readyAt < start) || (end && readyAt > end)) continue;
    const status = leadTimeStatusOf(row.delivery || row.invoiceDelivery, row.readyAt);
    // An order with no delivery date has nothing to be late against.
    if (!status) continue;
    const entry = byStore.get(row.store) || { store: row.store, name: storeShortLabel(row.store), ready: 0, onTime: 0, delayed: 0 };
    entry.ready += 1;
    if (status === 'On Time') entry.onTime += 1; else entry.delayed += 1;
    byStore.set(row.store, entry);
  }
  const percent = (part, whole) => (whole ? Math.round((part / whole) * 1000) / 10 : null);
  const stores = [...byStore.values()].map((entry) => ({ ...entry, onTimePercent: percent(entry.onTime, entry.ready), delayedPercent: percent(entry.delayed, entry.ready) }));
  const total = stores.reduce((sum, entry) => ({ ready: sum.ready + entry.ready, onTime: sum.onTime + entry.onTime, delayed: sum.delayed + entry.delayed }), { ready: 0, onTime: 0, delayed: 0 });
  res.json({ success: true, data: { stores, total: { ...total, onTimePercent: percent(total.onTime, total.ready), delayedPercent: percent(total.delayed, total.ready) } } });
}));

router.get('/reports/end-of-period', asyncHandler(async (req, res) => {
  const endDate = (req.query.to && periodBound(req.query.to, true)) || new Date();
  const startDate = (req.query.from && periodBound(req.query.from, false))
    || new Date(Date.UTC(endDate.getUTCFullYear(), endDate.getUTCMonth(), 1));
  if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime()) || startDate > endDate) {
    return res.status(400).json({ success: false, message: 'Select a valid report date range' });
  }

  const periodWhere = { createdAt: { [db.Sequelize.Op.between]: [startDate, endDate] } };
  const [invoices, allocations, inventory, staffUsers] = await Promise.all([
    SentInvoice.findAll({ where: periodWhere, order: [['createdAt', 'DESC']] }),
    InventoryAllocation.findAll({ where: periodWhere, order: [['createdAt', 'DESC']] }),
    Fabric.findAll({ order: [['name', 'ASC']] }),
    StaffUser.findAll({ attributes: ['id', 'role', 'status', 'createdAt'] }),
  ]);

  const totalInvoiced = roundMoney(invoices.reduce((sum, invoice) => sum + Number(invoice.total || 0), 0));
  // Revenue is money received, not money invoiced: the payments Accounts have
  // approved that were recorded in the period, whichever invoice they belong to
  // and whenever that invoice was raised. Unpaid balances, payments awaiting
  // review, flagged payments and payments on rejected invoices are not revenue. An older invoice with no itemised payments counts what it has paid
  // on the day it was raised. The amounts are summed in the database so the
  // payment evidence images are never loaded for a figure.
  const totalRevenue = await revenueReceivedBetween(startDate, endDate);
  const fullyPaid = invoices.filter((invoice) => invoice.paymentStatus === 'fully_paid');
  const partiallyPaid = invoices.filter((invoice) => invoice.paymentStatus === 'partial_paid');
  const approved = invoices.filter((invoice) => invoice.payload?.accountApprovalStatus === 'Approved');
  const readyOrders = invoices.filter((invoice) => ['Ready', 'Ready for Collection'].includes(invoice.payload?.orderSheet?.status));
  const activeOrders = invoices.filter((invoice) => invoice.payload?.orderSheet && !['Ready', 'Ready for Collection'].includes(invoice.payload.orderSheet.status));
  const uniqueCustomers = new Set(invoices.map((invoice) => {
    const email = String(invoice.customerEmail || '').trim().toLowerCase();
    const phone = String(invoice.customerPhone || '').replace(/\D/g, '');
    return email || phone || invoice.customerName.toLowerCase();
  }));
  // Lead time is the working life of an order: from the day the order sheet was
  // raised to the day production marked it ready. Only finished orders count —
  // an order still in the shop has no lead time yet, and counting it would make
  // the figure improve every time nothing happened.
  const leadTimeSetting = Number((await readSetting(SETTINGS_KEY, {})).productionLeadTimeWeeks
    ?? DEFAULT_SETTINGS.productionLeadTimeWeeks);
  const targetDays = leadTimeSetting * 7;

  const completed = readyOrders.map((invoice) => {
    const sheet = invoice.payload?.orderSheet || {};
    const raised = new Date(sheet.createdAt || invoice.createdAt);
    const finished = new Date(sheet.updatedAt || invoice.updatedAt);
    const days = Math.max(0, Math.round((finished - raised) / 86400000));
    return {
      invoiceNumber: invoice.invoiceNumber,
      customer: invoice.customerName,
      days,
      // Against the shop's own standard, and against what the customer was
      // promised where a delivery date was given.
      withinTarget: days <= targetDays,
      promised: sheet.delivery || null,
      onPromise: sheet.delivery ? finished <= new Date(`${sheet.delivery}T23:59:59`) : null,
      finishedAt: finished.toISOString(),
    };
  });

  const promised = completed.filter((order) => order.onPromise !== null);
  const leadTime = {
    targetDays,
    completedCount: completed.length,
    averageDays: completed.length
      ? Number((completed.reduce((sum, order) => sum + order.days, 0) / completed.length).toFixed(1))
      : null,
    withinTargetPercent: completed.length
      ? Math.round((completed.filter((order) => order.withinTarget).length / completed.length) * 100)
      : null,
    onPromisePercent: promised.length
      ? Math.round((promised.filter((order) => order.onPromise).length / promised.length) * 100)
      : null,
    promisedCount: promised.length,
    slowest: [...completed].sort((a, b) => b.days - a.days).slice(0, 5),
  };

  const storeBreakdown = storeKeys().map((store) => {
    const storeInvoices = invoices.filter((invoice) => invoice.store === store);
    return {
      store: storeShortLabel(store),
      invoices: storeInvoices.length,
      total: storeInvoices.reduce((sum, invoice) => sum + Number(invoice.total || 0), 0),
    };
  });

  res.json({
    success: true,
    data: {
      report: {
        period: { from: startDate.toISOString(), to: endDate.toISOString() },
        summary: {
          invoiceCount: invoices.length,
          totalInvoiced,
          totalRevenue,
          fullyPaidCount: fullyPaid.length,
          partiallyPaidCount: partiallyPaid.length,
          approvedCount: approved.length,
          pendingApprovalCount: invoices.length - approved.length,
          activeOrderCount: activeOrders.length,
          readyOrderCount: readyOrders.length,
          customerCount: uniqueCustomers.size,
          allocationCount: allocations.length,
          inventoryItemCount: inventory.length,
          lowStockCount: inventory.filter((item) => Number(item.quantity) <= Number(item.lowStockThreshold)).length,
          activeStaffCount: staffUsers.filter((person) => person.status === 'active').length,
          staffAddedCount: staffUsers.filter((person) => person.createdAt >= startDate && person.createdAt <= endDate).length,
        },
        storeBreakdown,
        leadTime,
        invoices: invoices.map((invoice) => ({
          invoiceNumber: invoice.invoiceNumber,
          date: invoice.createdAt,
          customer: invoice.customerName,
          store: storeShortLabel(invoice.store),
          total: Number(invoice.total || 0),
          // What has actually been received, so the report can rank customers
          // on money paid rather than money invoiced.
          paid: Number(invoice.payload?.paid ?? invoice.payload?.amountPaid ?? 0) || 0,
          paymentStatus: paymentStatusLabel(invoice.paymentStatus),
          paymentMethod: invoice.payload?.paymentMethod ? paymentMethodLabel(invoice.payload.paymentMethod) : '—',
          approvalStatus: invoice.payload?.accountApprovalStatus || 'Pending Accounts',
          orderStatus: invoice.payload?.orderSheet?.status || invoice.orderStatus,
        })),
        allocations: allocations.map((allocation) => ({
          date: allocation.createdAt,
          fabricName: allocation.fabricName,
          quantity: Number(allocation.quantity),
          unit: allocation.unit,
          invoiceNumber: allocation.invoiceNumber,
          customerName: allocation.customerName,
          tailorName: allocation.tailorName,
          store: allocation.store,
        })),
      },
    },
  });
}));

// Quantity still cannot be edited here: stock moves through allocation, or
// through an edit request the Owner approves. Everything else on an item is a
// description of it — a mistyped SKU or a shelf that has been moved — and had
// no way of being corrected at all.
const EDITABLE_FABRIC_FIELDS = ['sku', 'name', 'type', 'colour', 'cost', 'location', 'supplier', 'lowStockThreshold', 'image'];

router.patch('/fabrics/:id', requireRole('inventory_manager', 'owner', 'admin'), asyncHandler(async (req, res) => {
  const body = req.body || {};
  if (body.quantity !== undefined) {
    return res.status(403).json({
      success: false,
      message: 'Quantity cannot be edited directly. Raise a stock edit request or allocate through production.',
    });
  }

  const fabric = await Fabric.findByPk(req.params.id);
  if (!fabric) return res.status(404).json({ success: false, message: 'Inventory item not found' });

  const changes = {};
  for (const field of EDITABLE_FABRIC_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(body, field)) continue;
    const raw = body[field];

    if (field === 'cost' || field === 'lowStockThreshold') {
      if (raw === '' || raw === null) {
        if (field === 'cost') changes.cost = null;
        continue;
      }
      const numeric = Number(raw);
      if (!Number.isFinite(numeric) || numeric < 0) {
        return res.status(400).json({ success: false, message: `${field} must be a valid non-negative number` });
      }
      changes[field] = inventoryDecimal(numeric);
      continue;
    }

    if (field === 'image') {
      const safe = safeImageDataUrl(raw);
      if (raw && !safe) {
        return res.status(400).json({ success: false, message: 'Item photos must be a PNG, JPEG, WebP or GIF' });
      }
      changes.image = safe;
      continue;
    }

    const trimmed = String(raw ?? '').trim();
    if (field === 'name' && !trimmed) {
      return res.status(400).json({ success: false, message: 'Name cannot be empty' });
    }
    changes[field] = trimmed || (field === 'name' ? fabric.name : null);
  }

  if (changes.sku) {
    const clash = await Fabric.findOne({ where: { sku: changes.sku } });
    if (clash && clash.id !== fabric.id) {
      return res.status(409).json({ success: false, message: `SKU ${changes.sku} is already used by ${clash.name}` });
    }
  }
  if (changes.name && changes.name !== fabric.name) {
    const nameClash = await Fabric.findOne({ where: { name: changes.name } });
    if (nameClash && nameClash.id !== fabric.id) {
      return res.status(409).json({ success: false, message: duplicateNameMessage(nameClash) });
    }
  }

  await fabric.update(changes);
  const updated = await Fabric.findByPk(fabric.id, { attributes: FABRIC_LIST_ATTRIBUTES });
  res.json({ success: true, data: { fabric: updated } });
}));

router.delete('/fabrics/:id', requireRole('owner'), asyncHandler(async (req, res) => {
  const fabric = await Fabric.findOne({ where: { id: req.params.id, archivedAt: null } });
  if (!fabric) return res.status(404).json({ success: false, message: 'Inventory item not found or already archived.' });
  await fabric.update({ archivedAt: new Date() });
  res.json({ success: true, message: `${fabric.name} was archived.` });
}));

module.exports = router;
