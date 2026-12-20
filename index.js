require('dotenv').config();
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const compression = require('compression');
const morgan = require('morgan');
const cookieParser = require('cookie-parser');
const rateLimit = require('express-rate-limit');
const db = require('./models');

const authRoutes = require('./routes/auth.routes');
const profileRoutes = require('./routes/profile.routes');
const discoverRoutes = require('./routes/discover.routes');
const connectionsRoutes = require('./routes/connections.routes');
const opportunitiesRoutes = require('./routes/opportunities.routes');
const notificationRoutes = require('./routes/notification.routes');
const bookingsRoutes = require('./routes/bookings.routes');
const adminRoutes = require('./routes/admin.routes');
const messageRoutes = require('./routes/message.routes');
const omsRoutes = require('./routes/oms.routes');
const shopifyRoutes = require('./routes/shopify.routes');
const { refreshStoreCache } = require('./utils/storeDirectory');
const { refreshDepartmentCache } = require('./utils/departmentDirectory');
const defaultDepartmentFields = require('./config/departmentFields');

const app = express();

const configuredOrigins = [
  process.env.FRONTEND_URL,
  process.env.CLIENT_URL,
]
  .filter(Boolean)
  .flatMap((value) => value.split(','))
  .map((value) => value.trim())
  .filter(Boolean);

const allowedOrigins = new Set([
  'http://localhost:5173',
  'http://localhost:5174',
  // `npm run verify` serves the built files here and checks every page renders
  // before anything is pushed, so the built app has to be able to reach the API.
  'http://localhost:4173',
  'https://twif.ng',
  'https://www.twif.ng',
  'https://thewayitfits.com',
  'https://www.thewayitfits.com',
  'https://twif-app-alpha.vercel.app',
  'https://twif-app-twif.vercel.app',
  'https://twifinvoiceredesign2.netlify.app',
  ...configuredOrigins,
]);

app.set('trust proxy', 1);

// Responses are sent compressed. The order lists carry photographs as text, which
// shrinks a good deal, and every page load asks for them.
app.use(compression());
app.use(helmet());
app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.has(origin)) {
      return callback(null, true);
    }

    return callback(new Error(`CORS blocked for origin: ${origin}`));
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
}));

// Limits are per IP, and Railway sits behind a proxy, so a shop where several
// staff share one connection counts as a single client. The notification bell
// alone polls 45 times per window per open tab, so 200 was low enough that
// normal use in a two-store business tripped it — the UI then shows empty
// lists and "Too many requests" during the working day.
app.use(rateLimit({
  // The general ceiling is there for the open internet. Throttling a local run
  // only makes an automated check look like a product fault; the sign-in limit
  // below is not skipped, because that is the one that matters.
  skip: () => process.env.NODE_ENV !== 'production',
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.RATE_LIMIT_MAX) || 2000,
  message: {
    success: false,
    message: 'Too many requests, please try again later.',
  },
  standardHeaders: true,
  legacyHeaders: false,
}));

// An order sheet carries its style pictures in the request, and one with a dozen
// garments runs well past the general limit below. Only a signed-in request is
// read at this size; the route then checks the sign-in itself.
const orderSheetBody = express.json({ limit: '30mb' });
app.use(
  ['/api/oms/tracking/order-sheet', /^\/api\/oms\/jobs\/[^/]+\/resubmit/],
  (req, res, next) => (req.headers.authorization ? orderSheetBody(req, res, next) : next()),
);

// Shopify's webhook HMAC is computed over the exact raw bytes of the
// request body — re-serialising req.body as JSON afterward isn't
// guaranteed to reproduce them. This captures the raw buffer alongside
// the normal parse, without changing behaviour for any existing route.
app.use(express.json({
  limit: '10mb',
  verify: (req, res, buf) => { req.rawBody = buf; },
}));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
app.use(cookieParser());
app.use(morgan(process.env.NODE_ENV === 'development' ? 'dev' : 'combined'));

app.get('/health', (req, res) => {
  res.json({
    success: true,
    message: 'Twif API is running',
    timestamp: new Date().toISOString(),
    environment: process.env.NODE_ENV || 'development',
  });
});

// Credential endpoints keep a tight limit of their own, so raising the general
// ceiling for everyday polling does not also widen the door to brute force.
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.AUTH_RATE_LIMIT_MAX) || 30,
  message: {
    success: false,
    message: 'Too many sign-in attempts. Please wait and try again.',
  },
  standardHeaders: true,
  legacyHeaders: false,
});

// Staff sign-in had no limit of its own: seven phone numbers are easy to guess
// and a PIN is short, so it was open to being tried repeatedly until one fit.
const staffLoginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.STAFF_LOGIN_RATE_LIMIT_MAX) || 12,
  skipSuccessfulRequests: true,
  message: {
    success: false,
    message: 'Too many sign-in attempts. Please wait a few minutes and try again.',
  },
  standardHeaders: true,
  legacyHeaders: false,
});

app.use('/api/oms/auth/login', staffLoginLimiter);

// Changing your own PIN asks for the current one, so without a limit a stolen
// session could be used to guess it. Wrong guesses are counted per session
// (the token, hashed), not per address, so rotating IPs does not help; a
// correct change is not counted.
const changePinLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.STAFF_PIN_CHANGE_RATE_LIMIT_MAX) || 5,
  skipSuccessfulRequests: true,
  keyGenerator: (req) => `pin:${require('crypto').createHash('sha256').update(String(req.headers.authorization || 'anonymous')).digest('hex')}`,
  message: {
    success: false,
    message: 'Too many incorrect PIN attempts. Please wait a few minutes and try again.',
  },
  standardHeaders: true,
  legacyHeaders: false,
});
app.use('/api/oms/auth/change-pin', changePinLimiter);
// The other route that checks a PIN against a session. It shares the same
// counter, so wrong guesses cannot be split between the two routes to get
// more attempts. Only DELETE checks the PIN; uploads are left alone.
app.use('/api/oms/staff/:phone/profile-image', (req, res, next) => (
  req.method === 'DELETE' ? changePinLimiter(req, res, next) : next()
));
app.use('/api/auth', authLimiter, authRoutes);
app.use('/api/profile', profileRoutes);
app.use('/api/discover', discoverRoutes);
app.use('/api/connections', connectionsRoutes);
app.use('/api/opportunities', opportunitiesRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/bookings', bookingsRoutes);
app.use('/api/oms/shopify', shopifyRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/messages', messageRoutes);
app.use('/api/oms', omsRoutes);

app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: 'Endpoint not found',
  });
});

app.use((err, req, res, next) => {
  // The body parser's own refusal. It used to fall through to a generic 500
  // that carried the parser's wording, which tells a store manager nothing about
  // what to do — attached pictures are what make a request this big.
  if (err.type === 'entity.too.large' || err.status === 413) {
    return res.status(413).json({
      success: false,
      message: 'That is too much to send in one go — the attached pictures are too large. Remove one or choose smaller images, then try again.',
    });
  }

  console.error('Error:', err);

  if (err.name === 'SequelizeValidationError') {
    return res.status(400).json({
      success: false,
      message: 'Validation error',
      errors: err.errors.map((error) => ({
        field: error.path,
        message: error.message,
      })),
    });
  }

  if (err.name === 'SequelizeUniqueConstraintError') {
    return res.status(409).json({
      success: false,
      message: 'Resource already exists',
      errors: err.errors.map((error) => ({
        field: error.path,
        message: error.message,
      })),
    });
  }

  if (err.name === 'JsonWebTokenError') {
    return res.status(401).json({
      success: false,
      message: 'Invalid token',
    });
  }

  if (err.name === 'TokenExpiredError') {
    return res.status(401).json({
      success: false,
      message: 'Token expired',
    });
  }

  return res.status(err.status || 500).json({
    success: false,
    message: err.message || 'Internal server error',
    ...(process.env.NODE_ENV === 'development' ? { stack: err.stack } : {}),
  });
});

const PORT = process.env.API_PORT || 8082;

// Production can set SKIP_SCHEMA_CHECK and does not run sequelize-cli
// migrations. This repair must therefore sit outside both schema paths: the
// owner-managed department list cannot be stored in a fixed Postgres enum.
const ensureDynamicTailorDepartments = async () => {
  const [columns] = await db.sequelize.query(`
    SELECT data_type, udt_name
    FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'StaffUsers'
      AND column_name = 'tailorDepartment'
  `);
  const column = columns[0];
  if (!column || column.data_type !== 'USER-DEFINED') return;

  await db.sequelize.query(
    'ALTER TABLE "StaffUsers" ALTER COLUMN "tailorDepartment" TYPE VARCHAR(40) USING "tailorDepartment"::text;'
  );
  await db.sequelize.query(`DROP TYPE IF EXISTS "${String(column.udt_name).replace(/"/g, '""')}";`);
  console.log('Schema repair: widened StaffUsers.tailorDepartment for owner-managed departments');
};

const ensureStaffFullNames = async () => {
  const [tables] = await db.sequelize.query(`
    SELECT 1
    FROM information_schema.tables
    WHERE table_schema = current_schema() AND table_name = 'StaffUsers'
  `);
  if (!tables.length) return;

  const [columns] = await db.sequelize.query(`
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'StaffUsers'
      AND column_name = 'fullName'
  `);
  if (!columns.length) {
    await db.sequelize.query('ALTER TABLE "StaffUsers" ADD COLUMN "fullName" VARCHAR(120);');
  }
  await db.sequelize.query(`
    UPDATE "StaffUsers"
    SET "fullName" = "displayName"
    WHERE "fullName" IS NULL OR BTRIM("fullName") = '';
  `);
  await db.sequelize.query('ALTER TABLE "StaffUsers" ALTER COLUMN "fullName" SET NOT NULL;');
};

const startServer = async () => {
  try {
    await db.sequelize.authenticate();
    console.log('Database connection established successfully');
    await ensureDynamicTailorDepartments();
    await ensureStaffFullNames();

    if (process.env.NODE_ENV === 'development') {
      await db.sequelize.sync({ alter: true });
      console.log('Database models synced');
    } else if (process.env.SKIP_SCHEMA_CHECK !== 'true') {
      // Deploys run `node index.js`, not the migrations, and production has no
      // SequelizeMeta table — so a model added to the repo never reaches the
      // database and its routes fail at runtime. A plain sync() issues
      // CREATE TABLE IF NOT EXISTS: it adds what is missing and never alters
      // or drops an existing table, so live data is untouched.
      const before = await db.sequelize.getQueryInterface().showAllTables();
      await db.sequelize.sync();
      const after = await db.sequelize.getQueryInterface().showAllTables();
      const created = after.filter((table) => !before.includes(table));
      console.log(created.length
        ? `Schema check created missing tables: ${created.join(', ')}`
        : 'Schema check: no missing tables');

      // sync() leaves an existing table exactly as it found it, so a column
      // added to a model that already has a table in production never arrives.
      // Missing columns are added one at a time — only ever added, so a column
      // holding live data is never altered, renamed or dropped.
      const queryInterface = db.sequelize.getQueryInterface();
      const addedColumns = [];
      for (const model of Object.values(db.sequelize.models)) {
        const tableName = model.getTableName();
        if (created.includes(tableName)) continue;
        let existing;
        try {
          existing = await queryInterface.describeTable(tableName);
        } catch {
          continue;
        }
        for (const [name, attribute] of Object.entries(model.rawAttributes)) {
          const column = attribute.field || name;
          if (existing[column]) continue;
          // A NOT NULL column cannot be added to a table with rows in it unless
          // it brings a default, so it goes in as nullable and the model keeps
          // enforcing the rule for new writes.
          const definition = { ...attribute };
          delete definition.field;
          if (definition.allowNull === false && definition.defaultValue === undefined) definition.allowNull = true;
          await queryInterface.addColumn(tableName, column, definition);
          addedColumns.push(`${tableName}.${column}`);
        }
      }
      console.log(addedColumns.length
        ? `Schema check added missing columns: ${addedColumns.join(', ')}`
        : 'Schema check: no missing columns');

      // Staff used to have only displayName, so existing rows need a safe
      // initial full name when the independent column is introduced.
      const staffTable = await queryInterface.describeTable('StaffUsers').catch(() => null);
      if (staffTable?.fullName) {
        await queryInterface.sequelize.query(`
          UPDATE "StaffUsers"
          SET "fullName" = "displayName"
          WHERE "fullName" IS NULL OR BTRIM("fullName") = '';
        `);
      }

      // DROP NOT NULL only ever loosens a constraint — it can never lose or
      // corrupt an existing value, unlike the rename/retype/drop cases the
      // "never alter columns" policy above exists to prevent. Customers.phone
      // went from required to nullable in migration
      // 20260822000002-make-customer-phone-nullable.js, which only ever runs
      // via sequelize-cli — production's `node index.js` deploy path never
      // invokes it, so this one-off, targeted check runs the same change here.
      const customersTable = await queryInterface.describeTable('Customers').catch(() => null);
      if (customersTable?.phone?.allowNull === false) {
        await queryInterface.sequelize.query('ALTER TABLE "Customers" ALTER COLUMN "phone" DROP NOT NULL;');
        console.log('Schema check: dropped NOT NULL on Customers.phone');
      }

      // Orders with no customer (guest checkouts, counter sales without a phone
      // number) are kept now, so ShopifyOrders.customerId may be empty. Loosening
      // only, like the Customers.phone change above.
      const shopifyOrdersTable = await queryInterface.describeTable('ShopifyOrders').catch(() => null);
      if (shopifyOrdersTable?.customerId?.allowNull === false) {
        await queryInterface.sequelize.query('ALTER TABLE "ShopifyOrders" ALTER COLUMN "customerId" DROP NOT NULL;');
        console.log('Schema check: dropped NOT NULL on ShopifyOrders.customerId');
      }

      // The Owner-protection trigger on StaffUsers ended in `RETURN NEW`, which
      // is NULL for a DELETE, and a NULL from a BEFORE trigger silently cancels
      // the delete: every staff deletion reported success and changed nothing.
      // Migration 20261110000001 fixes it, but production never runs
      // migrations, so the same one-statement repair runs here. It only
      // replaces the function body and is a no-op once applied.
      const ownerGuard = await queryInterface.sequelize.query(
        "SELECT pg_get_functiondef(p.oid) AS def FROM pg_proc p WHERE p.proname = 'protect_twif_owner_account'",
        { type: 'SELECT' }
      ).catch(() => []);
      if (ownerGuard[0]?.def && !/RETURN OLD/i.test(ownerGuard[0].def)) {
        await queryInterface.sequelize.query(`
          CREATE OR REPLACE FUNCTION protect_twif_owner_account()
          RETURNS trigger AS $function$
          BEGIN
            IF TG_OP = 'DELETE' AND OLD.role::text = 'owner' THEN
              RAISE EXCEPTION 'The Owner account cannot be deleted';
            END IF;
            IF TG_OP = 'UPDATE' AND OLD.role::text = 'owner' AND (
              NEW.role::text <> 'owner'
              OR NEW.status::text <> 'active'
              OR NEW.store <> 'all'
            ) THEN
              RAISE EXCEPTION 'The Owner role, status, and store assignment are protected';
            END IF;
            IF TG_OP = 'DELETE' THEN
              RETURN OLD;
            END IF;
            RETURN NEW;
          END;
          $function$ LANGUAGE plpgsql;
        `);
        console.log('Schema check: repaired the owner-protection trigger so staff deletes take effect');
      }

      // When the generic check adds these new columns to an existing live
      // Departments table, populate only that first deployment. An owner who
      // later intentionally removes every parameter keeps the empty list.
      if (addedColumns.includes('Departments.fields')) {
        await Promise.all(Object.entries(defaultDepartmentFields).map(([key, config]) => queryInterface.bulkUpdate('Departments', {
          fields: JSON.stringify(config.fields), note: config.note,
        }, { key })));
        console.log('Schema check: seeded department parameters');
      }
    }

    // Load owner-managed stores and departments into the runtime caches.
    await refreshStoreCache();
    await refreshDepartmentCache();

    // Work given to tailors before the day it was handed over was recorded gets that day
    // from the notice the tailor was sent. Done once in the background, so no request waits on it.
    require('./utils/tailorTargets').ensureAllocationDates(db)
      .then(() => console.log('Tailor allocation days checked'))
      .catch((error) => console.error('Tailor allocation days could not be checked:', error?.message));

    app.listen(PORT, () => {
      console.log(`
========================================
         TWIF API SERVER
========================================
    Port: ${PORT}
    Environment: ${process.env.NODE_ENV || 'development'}
    API Base: http://localhost:${PORT}/api
========================================
      `);
    });
  } catch (error) {
    console.error('Unable to start server:', error);
    process.exit(1);
  }
};

process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception:', err);
  process.exit(1);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('Unhandled Rejection at:', promise, 'reason:', reason);
  process.exit(1);
});

process.on('SIGTERM', async () => {
  console.log('SIGTERM received. Shutting down gracefully...');
  await db.sequelize.close();
  process.exit(0);
});

startServer();

module.exports = { app };
