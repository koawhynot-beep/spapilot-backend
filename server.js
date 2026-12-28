const express = require('express');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const helmet = require('helmet');
const winston = require('winston');
const compression = require('compression');
const { z } = require('zod');

const logger = winston.createLogger({
  level: process.env.LOG_LEVEL || 'info',
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.errors({ stack: true }),
    winston.format.json()
  ),
  transports: [new winston.transports.Console()],
});

const app = express();

// ── Environment validation ────────────────────────────────
if (!process.env.JWT_SECRET) {
  if (process.env.NODE_ENV === 'production') {
    console.error('FATAL: JWT_SECRET not set in production.');
    process.exit(1);
  }
  console.warn('WARNING: JWT_SECRET not set — using insecure default for dev only.');
}
if (!process.env.ALLOWED_ORIGINS && process.env.NODE_ENV === 'production') {
  console.error('FATAL: ALLOWED_ORIGINS not set in production.');
  process.exit(1);
}

const JWT_SECRET = process.env.JWT_SECRET || 'mitrasamadi-dev-secret-change-me';
const FRONTEND_URL = process.env.FRONTEND_URL || 'https://spapilot-app.onrender.com';

const allowedOrigins = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(',').map(s => s.trim())
  : ['http://localhost:3001', 'https://spapilot-app.onrender.com'];

// ── Middleware ────────────────────────────────────────────
app.use(helmet());
app.use(compression());
app.use(cors({
  // Without this the browser hides the header and every CSV downloads
  // under a guessed name instead of the one the server chose.
  exposedHeaders: ['Content-Disposition'],
  origin: allowedOrigins,
  credentials: true,
}));
app.use(express.json({ limit: '8mb' }));   // a full catalogue import is a large body
app.set('trust proxy', 1);

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many attempts. Try again in 15 minutes.' },
});

// ── Database ──────────────────────────────────────────────
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false,
});

// ── Validation schemas ────────────────────────────────────

const accessSchema = z.object({
  code: z.string().max(128),
});
const shopSchema = z.object({
  name: z.string().trim().min(1).max(120),
  address: z.string().trim().max(500).optional().default(''),
  // Which shop key opens this location. Empty means none — the office.
  code: z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/, 'Use two letters, e.g. GD')
    .nullable().optional()
    .or(z.literal('').transform(() => null)),
});
const movementSchema = z.object({
  type: z.enum(['in', 'out', 'adjust']),
  qty: z.coerce.number().int().min(0),
  occurredAt: z.string().datetime().optional(),
  note: z.string().trim().max(500).optional().default(''),
});

const stockItemSchema = z.object({
  name: z.string().trim().min(1).max(200),
  category: z.string().trim().max(100).optional().default(''),
  fabric: z.string().trim().max(100).optional().default(''),
  print: z.string().trim().max(100).optional().default(''),
  size: z.string().trim().max(50).optional().default(''),
  color: z.string().trim().max(50).optional().default(''),
  sku: z.string().trim().max(100).optional().default(''),
  brand: z.string().trim().max(100).optional().default(''),
  qty: z.coerce.number().int().min(0).default(0),
  threshold: z.coerce.number().int().min(0).default(3),
  supplier: z.string().trim().max(200).optional().default(''),
  notes: z.string().trim().max(2000).optional().default(''),
  imageUrl: z.string().trim().max(2000).optional().default(''),
  price: z.coerce.number().min(0).max(1e12).optional().default(0),
  // What the shop paid. Kept beside the sell price so margin is knowable —
  // revenue on its own is not profit.
  cost: z.coerce.number().min(0).max(1e12).optional().default(0),
});

const validate = (schema) => (req, res, next) => {
  const result = schema.safeParse(req.body);
  if (!result.success) {
    const issue = result.error.issues[0];
    const field = issue.path.join('.') || 'input';
    let msg = issue.message;
    if (field === 'email' && issue.code === 'invalid_string') msg = 'Please enter a valid email address';
    else if (field === 'password' && issue.code === 'too_small') msg = 'Password must be at least 8 characters';
    else if (issue.code === 'too_small') msg = `${field}: must be at least ${issue.minimum} characters`;
    else if (issue.code === 'too_big') msg = `${field}: must be at most ${issue.maximum} characters`;
    return res.status(400).json({ error: msg });
  }
  req.body = result.data;
  next();
};

const formatUser = (u, access = null) => ({
  id: u.id,
  email: u.email,
  role: u.role,
  businessId: u.business_id,
  permissions: u.permissions || {},
  emailVerified: !!u.email_verified,
  trialEndsAt: u.trial_ends_at,
  subscriptionStatus: u.subscription_status || 'trial',
  createdAt: u.created_at,
  // What this session may reach. The browser uses it to decide which tabs to
  // draw; the server never trusts it, and enforces the same rule again.
  accessRole: access ? access.role : 'admin',
  isAdmin: (access ? access.role : 'admin') === 'admin',
});

const formatShop = (s) => ({
  id: s.id,
  businessId: s.business_id,
  name: s.name,
  address: s.address || '',
  code: s.code || null,
  createdAt: s.created_at,
});

const formatStock = (s) => ({
  id: s.id,
  shopId: s.shop_id,
  name: s.name,
  category: s.category || '',
  fabric: s.fabric || '',
  print: s.print || '',
  size: s.size || '',
  color: s.color || '',
  sku: s.sku || '',
  brand: s.brand || '',
  qty: s.qty,
  threshold: s.threshold,
  supplier: s.supplier || '',
  notes: s.notes || '',
  imageUrl: s.image_url || '',
  price: s.price !== null && s.price !== undefined ? Number(s.price) : 0,
  cost: s.cost !== null && s.cost !== undefined ? Number(s.cost) : 0,
  cost: s.cost !== null && s.cost !== undefined ? Number(s.cost) : 0,
  groupId: s.group_id ?? null,
  position: s.position ?? 0,
  lastSoldAt: s.last_sold_at,
  createdAt: s.created_at,
  updatedAt: s.updated_at,
});

const formatGroup = (g) => ({
  id: g.id,
  shopId: g.shop_id,
  name: g.name,
  position: g.position ?? 0,
  createdAt: g.created_at,
});

const formatMovement = (m) => ({
  id: m.id,
  itemId: m.item_id,
  shopId: m.shop_id,
  userId: m.user_id,
  type: m.type,
  qtyChange: m.qty_change,
  qtyAfter: m.qty_after,
  occurredAt: m.occurred_at,
  note: m.note || '',
  createdAt: m.created_at,
});

const formatInvite = (i) => ({
  id: i.id,
  code: i.code,
  expiresAt: i.expires_at,
  usedAt: i.used_at,
  createdAt: i.created_at,
});

// Private tool — everyone is treated as an active, never-expiring account.
const trialInfo = () => ({
  subscriptionStatus: 'active',
  trialEndsAt: null,
  daysRemaining: null,
  expired: false,
  isPaid: true,
});

// Shared site access code. When ACCESS_CODE env var is set, the front door
// requires it. If unset (e.g. before it's configured), the gate is disabled
// so we never lock ourselves out.
const ACCESS_CODE = (process.env.ACCESS_CODE || '').trim();
const accessOk = (code) => !ACCESS_CODE || (typeof code === 'string' && code.trim() === ACCESS_CODE);

// ── Access codes ──────────────────────────────────────────
// One manager code that opens the whole business, and one staff code per
// shop that opens that shop and nothing else. Codes live only in env vars —
// never stored in the database, never returned to the browser, never
// rendered anywhere in the UI.
//
//   ADMIN_CODE  (or ACCESS_CODE)   manager: every shop
//   SHOP_CODE_<XX>                 staff at the shop whose key is <XX>
//
// The <XX> half is read from the environment rather than listed here, so a
// shop added in the app needs no code change — set SHOP_CODE_ for its key and
// it works. The previous version hardcoded GD and AT, which meant a variable
// named for a shop that did not exist was silently ignored.
//
// STAFF_CODE is deliberately NOT honoured any more. It used to mean "the
// staff code", from when there was one shop, and it resolved to Gold Dust —
// so a code put there for a different shop opened Gold Dust instead. A
// mapping you cannot see is a mapping that will be wrong.
const ADMIN_CODE = (process.env.ADMIN_CODE || process.env.ACCESS_CODE || '').trim();

const SHOP_CODE_PREFIX = 'SHOP_CODE_';
const SHOP_CODES = Object.entries(process.env).reduce((acc, [name, secret]) => {
  if (!name.startsWith(SHOP_CODE_PREFIX)) return acc;
  const key = name.slice(SHOP_CODE_PREFIX.length).toUpperCase();
  const value = (secret || '').trim();
  if (/^[A-Z]{2}$/.test(key) && value) acc[key] = value;
  return acc;
}, {});

// Compared with timingSafeEqual so a wrong code cannot be narrowed down by
// measuring how long the answer takes.
const safeEqual = (a, b) => {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
};

// Which door does this code open? Returns the level, never the code itself.
const resolveAccess = (raw) => {
  const code = typeof raw === 'string' ? raw.trim() : '';
  // No manager code configured yet: the gate is open, so a fresh deployment
  // can never lock itself out.
  if (!ADMIN_CODE) return { role: 'admin', shopCode: null };
  if (!code) return null;
  // The manager code wins. If the same string were set for both, it grants
  // the higher level rather than silently downgrading whoever typed it.
  if (safeEqual(code, ADMIN_CODE)) return { role: 'admin', shopCode: null };
  for (const [shopCode, secret] of Object.entries(SHOP_CODES)) {
    if (safeEqual(code, secret)) return { role: 'staff', shopCode };
  }
  return null;
};

// ── Auth middleware ───────────────────────────────────────
const TRIAL_EXPIRED_ALLOWED = ['/api/auth/', '/api/billing/', '/health'];

const auth = async (req, res, next) => {
  const header = req.headers.authorization;
  if (!header) return res.status(401).json({ error: 'No token' });
  try {
    const decoded = jwt.verify(header.replace('Bearer ', ''), JWT_SECRET);
    if (decoded.jti) {
      const { rowCount } = await pool.query(
        'SELECT 1 FROM token_blacklist WHERE jti=$1',
        [decoded.jti]
      );
      if (rowCount) return res.status(401).json({ error: 'Token revoked' });
    }
    req.user = decoded;

    // A shop key is pinned to exactly one shop for the life of the token.
    // Resolved here, from the two-letter code in the token, so that no route
    // has to trust a shop id supplied by the caller.
    req.accessRole = decoded.accessRole === 'staff' ? 'staff' : 'admin';

    // A staff session is pinned to exactly one shop for the life of its
    // token. Resolved here from the two-letter key rather than from anything
    // the caller sends, so no route can be talked into another shop.
    req.scopeShopId = null;
    if (req.accessRole === 'staff') {
      if (!decoded.shopCode || !SHOP_CODES[decoded.shopCode]) {
        return res.status(401).json({ error: 'This staff code is no longer valid' });
      }
      const { rows } = await pool.query(
        'SELECT id FROM shops WHERE business_id=$1 AND code=$2',
        [decoded.businessId, decoded.shopCode]
      );
      if (!rows.length) {
        return res.status(403).json({ error: 'This staff code is not linked to a shop yet' });
      }
      req.scopeShopId = rows[0].id;
    }
    next();
  } catch (err) {
    res.status(401).json({ error: 'Invalid token' });
  }
};

// Everything a shop key must not see: business-wide figures, other shops'
// stock, reports, and anything that changes who can get in.
const requireAdmin = (req, res, next) => {
  if (req.accessRole !== 'admin') {
    return res.status(403).json({ error: 'That needs the admin code' });
  }
  next();
};

// Guard for routes that act on one named shop. A shop key may only ever name
// its own shop; the master code may name any of them.
// There is exactly one shop. Its id is looked up once and cached, so the
// per-shop routes can keep their URLs without a database round trip each time.
// Which shops may this session read? The manager may name any of them, or
// none to mean all. Staff get their own shop whatever they ask for.
async function scopeShopIds(req) {
  if (req.accessRole === 'staff') return [req.scopeShopId];
  const asked = parseShopIds(req.query.shops);
  if (asked && asked.length) {
    const { rows } = await pool.query(
      'SELECT id FROM shops WHERE business_id=$1 AND id = ANY($2::int[])',
      [req.user.businessId, asked]
    );
    return rows.map(r => r.id);
  }
  return null;   // null = every shop in the business
}

const shopAllowed = (req, shopId) =>
  req.accessRole === 'admin' || Number(shopId) === Number(req.scopeShopId);

const denyShop = (res) =>
  res.status(403).json({ error: 'That code only works for its own shop' });

const makeToken = (user, access = { role: 'admin', shopCode: null }) => jwt.sign(
  {
    id: user.id,
    email: user.email,
    role: user.role,
    businessId: user.business_id,
    accessRole: access.role,
    shopCode: access.shopCode || null,
    jti: crypto.randomBytes(16).toString('hex'),
  },
  JWT_SECRET,
  { expiresIn: '12h' }
);

// ── DB init ───────────────────────────────────────────────
async function initDB() {
  // ── Operator-triggered full wipe ─────────────────────────
  // Set WIPE_DB_ON_BOOT=true on Render to nuke all data on next deploy.
  // REMOVE THE ENV VAR AFTERWARD so future deploys don't re-wipe.
  if (process.env.WIPE_DB_ON_BOOT === 'true') {
    logger.warn('db.wipe.requested: WIPE_DB_ON_BOOT=true — dropping all tables');
    await pool.query('DROP SCHEMA public CASCADE');
    await pool.query('CREATE SCHEMA public');
    await pool.query('GRANT ALL ON SCHEMA public TO PUBLIC');
    try { await pool.query('GRANT ALL ON SCHEMA public TO postgres'); } catch (_) {}
    logger.warn('db.wipe.requested: done. REMOVE WIPE_DB_ON_BOOT env var now to prevent re-wipe.');
  }

  // ── One-time migration: wipe old SpaPilot schema ─────────
  // If stock_items doesn't exist yet → first Mitra Samadi deploy → nuke everything.
  // After first successful run, stock_items exists and this is skipped forever.
  // Detect old SpaPilot schema by presence of businesses.type column (Mitra Samadi has no such column)
  const { rows: schemaCheck } = await pool.query(`
    SELECT 1 FROM information_schema.columns
    WHERE table_schema='public' AND table_name='businesses' AND column_name='type'
  `);
  if (schemaCheck.length) {
    logger.info('db.migration.wipe: legacy SpaPilot schema detected (businesses.type) — wiping and rebuilding');
    await pool.query('DROP SCHEMA public CASCADE');
    await pool.query('CREATE SCHEMA public');
    await pool.query('GRANT ALL ON SCHEMA public TO PUBLIC');
    // best-effort: postgres role may not exist on all hosts
    try { await pool.query('GRANT ALL ON SCHEMA public TO postgres'); } catch (_) {}
    logger.info('db.migration.wipe: done');
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id                   SERIAL PRIMARY KEY,
      email                TEXT UNIQUE NOT NULL,
      password_hash        TEXT NOT NULL,
      role                 TEXT NOT NULL DEFAULT 'owner',
      business_id          INTEGER,
      permissions          JSONB DEFAULT '{}'::jsonb,
      failed_login_attempts INTEGER DEFAULT 0,
      locked_until         TIMESTAMPTZ,
      trial_started_at     TIMESTAMPTZ DEFAULT NOW(),
      trial_ends_at        TIMESTAMPTZ DEFAULT (NOW() + INTERVAL '7 days'),
      subscription_status  TEXT DEFAULT 'trial',
      created_at           TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS businesses (
      id          SERIAL PRIMARY KEY,
      name        TEXT NOT NULL,
      owner_id    INTEGER REFERENCES users(id) ON DELETE CASCADE,
      created_at  TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS shops (
      id           SERIAL PRIMARY KEY,
      business_id  INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      name         TEXT NOT NULL,
      address      TEXT DEFAULT '',
      created_at   TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS stock_items (
      id            SERIAL PRIMARY KEY,
      shop_id       INTEGER NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
      name          TEXT NOT NULL,
      category      TEXT DEFAULT '',
      fabric        TEXT DEFAULT '',
      print         TEXT DEFAULT '',
      size          TEXT DEFAULT '',
      color         TEXT DEFAULT '',
      sku           TEXT DEFAULT '',
      brand         TEXT DEFAULT '',
      qty           INTEGER DEFAULT 0,
      threshold     INTEGER DEFAULT 3,
      supplier      TEXT DEFAULT '',
      notes         TEXT DEFAULT '',
      last_sold_at  TIMESTAMPTZ,
      created_at    TIMESTAMPTZ DEFAULT NOW(),
      updated_at    TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS token_blacklist (
      jti          TEXT PRIMARY KEY,
      user_id      INTEGER REFERENCES users(id) ON DELETE CASCADE,
      expires_at   TIMESTAMPTZ NOT NULL,
      created_at   TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS stock_movements (
      id           SERIAL PRIMARY KEY,
      item_id      INTEGER NOT NULL REFERENCES stock_items(id) ON DELETE CASCADE,
      shop_id      INTEGER NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
      user_id      INTEGER REFERENCES users(id) ON DELETE SET NULL,
      type         TEXT NOT NULL,
      qty_change   INTEGER NOT NULL,
      qty_after    INTEGER NOT NULL,
      occurred_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      note         TEXT DEFAULT '',
      created_at   TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS item_groups (
      id           SERIAL PRIMARY KEY,
      shop_id      INTEGER NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
      name         TEXT NOT NULL,
      position     INTEGER NOT NULL DEFAULT 0,
      created_at   TIMESTAMPTZ DEFAULT NOW()
    );

  `);

  // Detect first-time addition of email_verified so we can grandfather existing users in
  const { rows: emailColCheck } = await pool.query(`
    SELECT 1 FROM information_schema.columns
    WHERE table_schema='public' AND table_name='users' AND column_name='email_verified'
  `);
  const isFirstEmailVerifiedMigration = !emailColCheck.length;
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT FALSE`);
  // 'clothing' is the original business. 'cosmetics' is a sibling with its own
  // shops, stock, staff and sales, so nothing in one can leak into the other.
  await pool.query(`ALTER TABLE businesses ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'clothing'`);
  if (isFirstEmailVerifiedMigration) {
    const { rowCount } = await pool.query(`UPDATE users SET email_verified=TRUE`);
    logger.info('migration.email_verified.grandfathered', { rows: rowCount });
  }

  // Add foreign key from users.business_id → businesses after both tables exist
  await pool.query(`
    DO $$ BEGIN
      ALTER TABLE users ADD CONSTRAINT users_business_id_fkey
        FOREIGN KEY (business_id) REFERENCES businesses(id) ON DELETE SET NULL;
    EXCEPTION WHEN duplicate_object THEN NULL; END $$;
  `);

  // Shop staff. Deliberately NOT users: there is one shared login, and asking
  // shop floor staff to hold passwords would be a different product. This is
  // "who is standing at the till right now", picked from a list, so every
  // scan carries a name — which is what makes a missing garment traceable.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS staff (
      id           SERIAL PRIMARY KEY,
      business_id  INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      shop_id      INTEGER REFERENCES shops(id) ON DELETE SET NULL,
      name         TEXT NOT NULL,
      active       BOOLEAN NOT NULL DEFAULT TRUE,
      created_at   TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  // Percent of the sale value this person earns. Kept on the staff row rather
  // than on each sale, because the rate is a standing arrangement.
  await pool.query(`ALTER TABLE staff ADD COLUMN IF NOT EXISTS commission_rate NUMERIC(6,3) NOT NULL DEFAULT 0`);

  // One-time: everyone on the floor earns 2% except Sandra, who is left as
  // she is. Marked in seed_marks so it runs on the first boot only — a rate
  // someone edits later must not be put back on the next deploy.
  await pool.query(`CREATE TABLE IF NOT EXISTS seed_marks (
    key TEXT PRIMARY KEY, done_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  // One-time: low stock is 3 or fewer pieces, for every item in every shop.
  // Marked so a level someone edits later is not put back on the next deploy.
  const { rowCount: lowLevelDue } = await pool.query(
    `INSERT INTO seed_marks (key) VALUES ('low-stock-3') ON CONFLICT DO NOTHING`
  );
  if (lowLevelDue) {
    await pool.query(`UPDATE stock_items SET threshold = 3`);
    logger.info('migration.low_stock', { level: 3 });
  }
  const { rowCount: flatRateDue } = await pool.query(
    `INSERT INTO seed_marks (key) VALUES ('commission-2pct-except-sandra') ON CONFLICT DO NOTHING`
  );
  if (flatRateDue) {
    await pool.query(`UPDATE staff SET commission_rate = 2 WHERE LOWER(TRIM(name)) <> 'sandra'`);
    logger.info('migration.commission_rate', { rate: 2, except: 'sandra' });
  }

  // staff_name is a snapshot, not just the join: if someone leaves and is
  // removed from the list, the history of what they scanned must survive.
  await pool.query(`
    ALTER TABLE stock_movements ADD COLUMN IF NOT EXISTS staff_id   INTEGER REFERENCES staff(id) ON DELETE SET NULL;
    ALTER TABLE stock_movements ADD COLUMN IF NOT EXISTS staff_name TEXT DEFAULT '';
    ALTER TABLE stock_movements ADD COLUMN IF NOT EXISTS reason     TEXT DEFAULT '';
    -- What this particular sale actually went at. Null means "whatever the
    -- item costs now", which is how every movement behaved before this
    -- column existed, so old rows keep reading exactly as they did. It is
    -- set when a sale is corrected to a price that is not the shelf price —
    -- a swap where the customer paid a difference, or a discount.
    ALTER TABLE stock_movements ADD COLUMN IF NOT EXISTS unit_price NUMERIC(14,2);

    -- How the customer paid. Empty means nobody recorded it, which is what
    -- every sale taken before this column existed will read as -- there is no
    -- honest way to guess, and defaulting them all to cash would invent a
    -- till balance that never happened.
    ALTER TABLE stock_movements ADD COLUMN IF NOT EXISTS payment TEXT DEFAULT '';

    -- The percentage taken off this sale. Zero, not null, because "no
    -- discount" is a fact worth stating and it keeps the arithmetic below
    -- from having to guard every multiplication.
    ALTER TABLE stock_movements ADD COLUMN IF NOT EXISTS discount_pct NUMERIC(5,2) DEFAULT 0;

    -- What each shop sold before the app, out of the book it kept by hand.
    --
    -- It is kept apart from the movements on purpose. A movement is a thing
    -- this app watched happen; a row here is a thing the shop wrote down.
    -- The two answer different questions, and only some screens should put
    -- them together: the stock list, Quick check and the seller rankings do,
    -- because the question there is "what sells". The till, the takings, the
    -- commission and the sales log do not, because the question there is
    -- "what did we do today", and the book cannot answer it.
    --
    -- A separate table is what makes that promise keepable. A marker on a
    -- movement would have to be remembered by every query ever written.
    CREATE TABLE IF NOT EXISTS imported_sales (
      id SERIAL PRIMARY KEY,
      shop_id INT NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
      source TEXT NOT NULL,
      sku TEXT NOT NULL,
      name TEXT DEFAULT '',
      -- Style, fabric and colour are how a garment is identified on the
      -- Quick check card, for the codes the shops no longer stock and so
      -- cannot be looked up on a shelf.
      style TEXT DEFAULT '',
      fabric TEXT DEFAULT '',
      color TEXT DEFAULT '',
      size TEXT DEFAULT '',
      sold_on DATE NOT NULL,
      units INT NOT NULL,
      value NUMERIC(14,2) NOT NULL DEFAULT 0,
      -- What the book says went in the drawer and what went through the
      -- machine. Kept so the split is not lost; no screen reads it yet.
      cash NUMERIC(14,2) NOT NULL DEFAULT 0,
      card NUMERIC(14,2) NOT NULL DEFAULT 0
    );

    -- How much of this row was paid in cash, when the customer paid partly
    -- in cash and partly on the card. Null on every other row, including the
    -- plain cash ones: "all of it" is already said by payment = 'cash', and
    -- a number repeated in two places is a number that can disagree with
    -- itself. The card part is never stored — it is the rest of the row.
    ALTER TABLE stock_movements ADD COLUMN IF NOT EXISTS cash_amount NUMERIC(14,2);

    -- Which machine took the card. Three banks' terminals sit on the
    -- counter and the owner reconciles each one separately, so "card" on
    -- its own leaves her adding up statements by hand. Empty on a cash sale
    -- and on every card sale rung up before this column existed — there is
    -- no honest way to guess which one it went through.
    ALTER TABLE stock_movements ADD COLUMN IF NOT EXISTS bank TEXT DEFAULT '';
  `);

  // Reclassify transfers logged before the type split. They were written as
  // 'out'/'in', and 'out' counts as a sale, so any office → shop transfer was
  // inflating that shop's sales. Matched on the note the transfer endpoint
  // writes, which is the only marker those rows carry.
  const { rowCount: fixedOut } = await pool.query(
    `UPDATE stock_movements SET type='transfer-out'
     WHERE type='out' AND qty_change < 0 AND note LIKE 'Transfer to %'`
  );
  const { rowCount: fixedIn } = await pool.query(
    `UPDATE stock_movements SET type='transfer-in'
     WHERE type='in' AND qty_change > 0 AND note LIKE 'Transfer from %'`
  );
  if (fixedOut || fixedIn) {
    logger.info('migration.transfer_types.reclassified', { out: fixedOut, in: fixedIn });
  }

  // Idempotent column adds for stock_items (so deploys before fabric/print/last_sold_at upgrade cleanly)
  await pool.query(`
    ALTER TABLE stock_items ADD COLUMN IF NOT EXISTS fabric       TEXT DEFAULT '';
    ALTER TABLE stock_items ADD COLUMN IF NOT EXISTS print        TEXT DEFAULT '';
    ALTER TABLE stock_items ADD COLUMN IF NOT EXISTS last_sold_at TIMESTAMPTZ;
    ALTER TABLE stock_items ADD COLUMN IF NOT EXISTS group_id     INTEGER REFERENCES item_groups(id) ON DELETE SET NULL;
    ALTER TABLE stock_items ADD COLUMN IF NOT EXISTS position     INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE stock_items ADD COLUMN IF NOT EXISTS image_url    TEXT DEFAULT '';
    ALTER TABLE stock_items ADD COLUMN IF NOT EXISTS price        NUMERIC(14,2) DEFAULT 0;
    ALTER TABLE stock_items ADD COLUMN IF NOT EXISTS cost NUMERIC(14,2) DEFAULT 0;
  `);

  // Indexes
  const indexes = [
    `CREATE INDEX IF NOT EXISTS idx_users_email ON users(email)`,
    `CREATE INDEX IF NOT EXISTS idx_users_business_id ON users(business_id)`,
    `CREATE INDEX IF NOT EXISTS idx_businesses_owner_id ON businesses(owner_id)`,
    `CREATE INDEX IF NOT EXISTS idx_shops_business_id ON shops(business_id)`,
    `CREATE INDEX IF NOT EXISTS idx_stock_shop_id ON stock_items(shop_id)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_stock_shop_sku ON stock_items(shop_id, UPPER(sku)) WHERE COALESCE(sku,'') <> ''`,
    `CREATE INDEX IF NOT EXISTS idx_stock_name ON stock_items(name)`,
    `CREATE INDEX IF NOT EXISTS idx_blacklist_expires ON token_blacklist(expires_at)`,
    `CREATE INDEX IF NOT EXISTS idx_movements_item_id ON stock_movements(item_id)`,
    `CREATE INDEX IF NOT EXISTS idx_movements_shop_id ON stock_movements(shop_id)`,
    `CREATE INDEX IF NOT EXISTS idx_movements_occurred ON stock_movements(occurred_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_movements_staff ON stock_movements(staff_id)`,
    `CREATE INDEX IF NOT EXISTS idx_movements_type ON stock_movements(type)`,
    `CREATE INDEX IF NOT EXISTS idx_staff_business ON staff(business_id)`,
    `CREATE INDEX IF NOT EXISTS idx_groups_shop_id ON item_groups(shop_id)`,
    `CREATE INDEX IF NOT EXISTS idx_stock_group_id ON stock_items(group_id)`,
    `CREATE INDEX IF NOT EXISTS idx_stock_position ON stock_items(shop_id, position)`,
  ];
  for (const q of indexes) {
    try { await pool.query(q); } catch (e) { logger.warn('index.skipped', { err: e.message }); }
  }

  // Drop the tables the account model left behind. They hold no data this
  // app can reach, and leaving them invites someone to wire them back up.
  await pool.query(`
    DROP TABLE IF EXISTS transfers;
    DROP TABLE IF EXISTS invite_codes;
    DROP TABLE IF EXISTS announcements;
    DROP TABLE IF EXISTS email_verification_tokens;
    DROP TABLE IF EXISTS password_reset_tokens;
  `);

  // ── Shops ───────────────────────────────────────────────
  // The business runs two shops, each with its own staff code. The two-letter
  // key is what ties a shop to its SHOP_CODE_* env var; a shop with no key
  // has no staff door and is reachable only by the manager code.
  //
  // NOTE: an earlier version of this migration folded every shop into one.
  // It has been removed rather than disabled — left in place it would delete
  // Atriq and merge its stock into Gold Dust on the next deploy.
  await pool.query(`ALTER TABLE shops ADD COLUMN IF NOT EXISTS code TEXT`);
  await pool.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_shops_code
     ON shops(business_id, code) WHERE code IS NOT NULL`
  );

  const { rows: bizRow } = await pool.query('SELECT id FROM businesses ORDER BY id ASC LIMIT 1');
  if (bizRow.length) {
    const businessId = bizRow[0].id;
    const { rows: existing } = await pool.query(
      'SELECT id, name, code FROM shops WHERE business_id=$1 ORDER BY id ASC', [businessId]
    );

    // The shops the business actually runs. Rose Gold replaces what an
    // earlier migration created as "Gold Dust" — that name came from this
    // code assuming a single shop, not from the business.
    // Atriq was closed in November 2026 and is deliberately not here: this
    // list is what the next boot creates, so leaving it would bring the shop
    // back the moment it was deleted.
    const WANTED = [['RG', 'Rose Gold'], ['GD', 'Goldust'], ['OF', 'Office']];

    // Rename before keying, so the row that already carries all the history
    // becomes Rose Gold rather than a fresh empty shop being made alongside
    // it.
    //
    // Matched on the name alone. It used to also match the key 'GD', which
    // cannot stand now that GD is Goldust's own key — the next boot after
    // Goldust was created would have found it, renamed it to Rose Gold and
    // handed it Rose Gold's key.
    //
    // The name is the safe discriminator because the two spellings differ:
    // "Gold Dust" is the old single-shop name this corrects, and "Goldust"
    // has no d before the "ust", so it cannot match. A shop that still has
    // the old name keeps being renamed whether or not it was keyed, which
    // matters — that row carries all the history, and a deployment where it
    // was already keyed GD must still end up as Rose Gold rather than having
    // a fresh empty Rose Gold created alongside it.
    const goldDust = existing.find(x => /gold *dust/i.test(x.name));
    if (goldDust && !existing.some(x => x.code === 'RG')) {
      await pool.query('UPDATE shops SET name=$1, code=$2 WHERE id=$3',
        ['Rose Gold', 'RG', goldDust.id]);
      logger.warn('migration.shop_renamed', { from: goldDust.name, to: 'Rose Gold', id: goldDust.id });
      goldDust.name = 'Rose Gold';
      goldDust.code = 'RG';
    }

    for (const [code, name] of WANTED) {
      if (existing.some(x => x.code === code)) continue;
      // Adopt a shop already under this name that simply has no key yet.
      const match = existing.find(
        x => !x.code && x.name.trim().toLowerCase() === name.toLowerCase()
      );
      if (match) {
        await pool.query('UPDATE shops SET code=$1 WHERE id=$2', [code, match.id]);
        match.code = code;
        continue;
      }
      // Otherwise adopt a lone unkeyed shop under any name — that is the
      // single-shop deployment being upgraded, and its id must survive or
      // every movement logged against it is orphaned.
      const lone = existing.length === 1 && !existing[0].code ? existing[0] : null;
      if (lone) {
        await pool.query('UPDATE shops SET code=$1, name=$2 WHERE id=$3', [code, name, lone.id]);
        lone.code = code;
        lone.name = name;
        continue;
      }
      const { rows: made } = await pool.query(
        'INSERT INTO shops (business_id, name, address, code) VALUES ($1,$2,$3,$4) RETURNING id, name, code',
        [businessId, name, '', code]
      );
      existing.push(made[0]);
      logger.info('migration.shop_created', { name, code });
    }
  }


  // ── Audit log ───────────────────────────────────────────
  // Stock movements say what happened to the stock. This says what happened
  // to the records: a price edited, an item deleted, a staff rate changed.
  // Those are the changes worth being able to point at later.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS audit_log (
      id          SERIAL PRIMARY KEY,
      business_id INTEGER REFERENCES businesses(id) ON DELETE CASCADE,
      action      TEXT NOT NULL,
      entity      TEXT NOT NULL,
      entity_id   INTEGER,
      summary     TEXT NOT NULL DEFAULT '',
      before_val  JSONB,
      after_val   JSONB,
      actor_role  TEXT NOT NULL DEFAULT 'admin',
      staff_id    INTEGER REFERENCES staff(id) ON DELETE SET NULL,
      staff_name  TEXT DEFAULT '',
      created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at DESC)`);

  // ── Stock check ─────────────────────────────────────────
  // A walk round the rail, ticked off item by item. One mark per item, so a
  // second tick updates rather than duplicating; the round records when the
  // list was last finished and when those marks fall away.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS stock_check_marks (
      id           SERIAL PRIMARY KEY,
      shop_id      INTEGER NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
      item_id      INTEGER NOT NULL UNIQUE REFERENCES stock_items(id) ON DELETE CASCADE,
      qty_at_check INTEGER,
      checked_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      staff_id     INTEGER REFERENCES staff(id) ON DELETE SET NULL,
      staff_name   TEXT DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS stock_check_rounds (
      id            SERIAL PRIMARY KEY,
      shop_id       INTEGER NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
      items_checked INTEGER NOT NULL DEFAULT 0,
      completed_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      clears_at     TIMESTAMPTZ NOT NULL
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_check_marks_shop ON stock_check_marks(shop_id)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_check_rounds_shop ON stock_check_rounds(shop_id, completed_at DESC)`);


  // ── Stock transfers ─────────────────────
  // A transfer is written down before anything moves. The admin builds the
  // list; nothing leaves the source shop until every line has been checked
  // off by somebody with the goods in front of them.
  //
  // Two things follow from that. The stock stays where it is while the
  // transfer is pending — it can still be sold, and the check at the end is
  // what catches that. And the whole list moves at once or not at all: half
  // a delivery landing is worse than none of it, because nobody can tell
  // which half.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS stock_transfers (
      id            SERIAL PRIMARY KEY,
      business_id   INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      from_shop_id  INTEGER NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
      to_shop_id    INTEGER NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
      status        TEXT NOT NULL DEFAULT 'pending',
      note          TEXT DEFAULT '',
      created_by    TEXT DEFAULT '',
      created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      resets_at     TIMESTAMPTZ NOT NULL,
      completed_at  TIMESTAMPTZ,
      completed_by  TEXT DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS stock_transfer_lines (
      id          SERIAL PRIMARY KEY,
      transfer_id INTEGER NOT NULL REFERENCES stock_transfers(id) ON DELETE CASCADE,
      item_id     INTEGER NOT NULL REFERENCES stock_items(id) ON DELETE CASCADE,
      qty         INTEGER NOT NULL,
      checked_at  TIMESTAMPTZ,
      checked_by  TEXT DEFAULT ''
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_transfers_pending ON stock_transfers(business_id, status)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_transfer_lines ON stock_transfer_lines(transfer_id)`);
  await pool.query(`ALTER TABLE imported_sales ADD COLUMN IF NOT EXISTS bank TEXT DEFAULT ''`);
  // The books name the assistant who served, in their NAMA SPG column.
  await pool.query(`ALTER TABLE imported_sales ADD COLUMN IF NOT EXISTS staff TEXT DEFAULT ''`);
  // The sales log matches a book line to the shelf by code, across shops,
  // which the per-shop unique index cannot answer.
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_stock_sku_upper ON stock_items (UPPER(sku))`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_imported_sales ON imported_sales(shop_id, sku)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_imported_sales_on ON imported_sales(sold_on)`);

  // Real material names in the fabric block. Runs on every boot, and only
  // touches rows that are plainly wrong, so a later import cannot re-break it.
  await backfillFabrics();

  // The workbook's monthly summaries, once loaded, are taken back out. Only
  // the sales rung up in the app are left. The stock is not touched.
  await removeSheetSalesHistory();

  // Once, and never again: every record out and Atriq closed.
  await startFresh();

  // The shelves, as the workbook counts them. Runs once per version of
  // the file; history is never deleted to make room for it.
  await seedOpeningStock();

  // The shops' own till books, for the three screens that ask what sells.
  // No book is listed, so this only keeps the table empty.
  await seedImportedSales();

  // Accessories were sold at the same till as the clothes, so the shops' books
  // carry their sales in with everything else. Those lines belong to the
  // cosmetics side: moved, not deleted, so the history is whole and shows up
  // there instead of in the clothing sales and rankings.
  await moveAccessorySales();
  await moveOfficeCosmeticsToGoldust();
  await addSundayShop();
  await keySundayShop();


  // Office's opening stock. Not a migration — it is data, and it runs after
  // every table it touches exists. Once, and only into an empty shop.
  // Office's opening stock is NOT seeded any more. It ran once, into an
  // empty shop — which is exactly what every shop is after the clean slate
  // below, so leaving it in would refill one of them on the next deploy.


  // Cleanup expired blacklist tokens hourly
  setInterval(() => {
    pool.query('DELETE FROM token_blacklist WHERE expires_at < NOW()')
      .catch(err => logger.error('blacklist.cleanup.error', { err: err.message }));
  }, 60 * 60 * 1000);

  logger.info('db.ready');
}

// ── Health ────────────────────────────────────────────────
app.get('/health', (req, res) => res.json({ status: 'ok', app: 'mitrasamadi' }));

// Single shared "master" account model. There is ONE dataset. Entering the
// correct code logs you into it — no email, no signup, no separate accounts.
// Everyone with the code controls the same business.
async function ensureMasterAccount(client) {
  let masterUser = (await client.query(
    `SELECT * FROM users WHERE role='owner' ORDER BY id ASC LIMIT 1`
  )).rows[0];
  if (!masterUser) {
    const randomPw = crypto.randomBytes(24).toString('hex');
    const hash = await bcrypt.hash(randomPw, 10);
    masterUser = (await client.query(
      `INSERT INTO users (email, password_hash, role, email_verified, subscription_status, trial_ends_at)
       VALUES ($1,$2,'owner',TRUE,'active',NULL) RETURNING *`,
      ['master@mitrasamadi.local', hash]
    )).rows[0];
  }
  let biz = (await client.query(
    `SELECT * FROM businesses ORDER BY id ASC LIMIT 1`
  )).rows[0];
  if (!biz) {
    biz = (await client.query(
      `INSERT INTO businesses (name, owner_id) VALUES ($1,$2) RETURNING *`,
      ['Mitra Samadi', masterUser.id]
    )).rows[0];
  }
  if (masterUser.business_id !== biz.id) {
    masterUser = (await client.query(
      `UPDATE users SET business_id=$1 WHERE id=$2 RETURNING *`,
      [biz.id, masterUser.id]
    )).rows[0];
  }
  return { masterUser, biz };
}

// ── Auth: code-only login ─────────────────────────────────
// One field, one code. The admin code runs the business; the staff code
// works the till.
app.post('/api/auth/access-login', authLimiter, validate(accessSchema), async (req, res) => {
  const access = resolveAccess(req.body.code);
  if (!access) {
    return res.status(403).json({ error: 'Invalid access code' });
  }
  const client = await pool.connect();
  try {
    const { masterUser, biz } = await ensureMasterAccount(client);

    const { rows: shopRows } = await client.query(
      'SELECT id, name FROM shops WHERE business_id=$1 ORDER BY id ASC LIMIT 1',
      [biz.id]
    );

    res.json({
      token: makeToken(masterUser, access),
      user: formatUser(masterUser, access),
      business: { id: biz.id, name: biz.name, kind: biz.kind || 'clothing' },
      shop: shopRows[0] || null,
    });
  } catch (err) {
    logger.error('access-login.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  } finally {
    client.release();
  }
});

// ── Auth: Me ──────────────────────────────────────────────
app.get('/api/auth/me', auth, async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM users WHERE id=$1', [req.user.id]);
    if (!rows.length) return res.status(401).json({ error: 'User not found' });
    let business = null;
    // The business comes from the token, not the user row: the same login can
    // be looking at clothing or at cosmetics.
    const bizId = req.user.businessId || rows[0].business_id;
    if (bizId) {
      const b = await pool.query('SELECT * FROM businesses WHERE id=$1', [bizId]);
      if (b.rows[0]) business = { id: b.rows[0].id, name: b.rows[0].name, kind: b.rows[0].kind || 'clothing' };
    }
    // Carry the session's access level and shop through a page reload, so a
    // staff code does not come back as the manager.
    const access = { role: req.accessRole, shopCode: req.user.shopCode || null };
    const shop = req.scopeShopId
      ? (await pool.query('SELECT id, name, code FROM shops WHERE id=$1', [req.scopeShopId])).rows[0]
      : null;
    res.json({ user: formatUser(rows[0], access), business, shop: shop || null, trial: trialInfo(rows[0]) });
  } catch (err) {
    logger.error('me.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── Auth: switch between clothing and cosmetics ───────────
// Cosmetics (bags, purses and the like) is a second business under the same
// login. It has its own shops, stock, staff and sales, so it never shows up in
// the clothing stock or the clothing sales history. Switching hands back a
// token for the other business; the access level and shop key carry over.
const modeSchema = z.object({ mode: z.enum(['clothing', 'cosmetics']) });

// Created the first time someone switches to it. Shops mirror the clothing
// ones (same names, same shop keys) so a shop key opens the same shop in both,
// and the staff list is copied once so nobody has to be added twice.
async function ensureCosmeticsBusiness(client, clothing, ownerId) {
  const found = (await client.query(
    `SELECT * FROM businesses WHERE kind = 'cosmetics' ORDER BY id ASC LIMIT 1`
  )).rows[0];
  if (found) return found;

  await client.query('BEGIN');
  try {
    const biz = (await client.query(
      `INSERT INTO businesses (name, owner_id, kind) VALUES ($1,$2,'cosmetics') RETURNING *`,
      [`${clothing.name} Cosmetics`, ownerId]
    )).rows[0];
    const { rows: src } = await client.query(
      'SELECT id, name, address, code FROM shops WHERE business_id=$1 ORDER BY id ASC', [clothing.id]
    );
    const shopFor = new Map();
    for (const sh of src) {
      const made = (await client.query(
        'INSERT INTO shops (business_id, name, address, code) VALUES ($1,$2,$3,$4) RETURNING id',
        [biz.id, sh.name, sh.address || '', sh.code]
      )).rows[0];
      shopFor.set(sh.id, made.id);
    }
    const { rows: people } = await client.query(
      'SELECT name, shop_id, commission_rate FROM staff WHERE business_id=$1 AND active=TRUE', [clothing.id]
    );
    for (const p of people) {
      await client.query(
        'INSERT INTO staff (business_id, shop_id, name, commission_rate) VALUES ($1,$2,$3,$4)',
        [biz.id, p.shop_id ? (shopFor.get(p.shop_id) || null) : null, p.name, p.commission_rate || 0]
      );
    }
    await client.query('COMMIT');
    logger.info('cosmetics.created', { businessId: biz.id, shops: src.length, staff: people.length });
    return biz;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  }
}

app.post('/api/auth/mode', auth, validate(modeSchema), async (req, res) => {
  const client = await pool.connect();
  try {
    const { rows: users } = await client.query('SELECT * FROM users WHERE id=$1', [req.user.id]);
    if (!users.length) return res.status(401).json({ error: 'User not found' });
    const clothing = (await client.query(
      `SELECT * FROM businesses WHERE kind = 'clothing' ORDER BY id ASC LIMIT 1`
    )).rows[0];
    if (!clothing) return res.status(409).json({ error: 'No business set up yet' });

    const biz = req.body.mode === 'cosmetics'
      ? await ensureCosmeticsBusiness(client, clothing, users[0].id)
      : clothing;

    const access = { role: req.accessRole, shopCode: req.user.shopCode || null };
    // A shop key must land on a shop that exists in the business it asked for.
    let shop = null;
    if (access.role === 'staff') {
      shop = (await client.query(
        'SELECT id, name, code FROM shops WHERE business_id=$1 AND code=$2', [biz.id, access.shopCode]
      )).rows[0];
      if (!shop) return res.status(403).json({ error: 'That shop key has no shop here yet' });
    }
    const token = makeToken({ ...users[0], business_id: biz.id }, access);
    res.json({
      token,
      user: { ...formatUser({ ...users[0], business_id: biz.id }, access) },
      business: { id: biz.id, name: biz.name, kind: biz.kind || 'clothing' },
      shop,
    });
  } catch (err) {
    logger.error('mode.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  } finally {
    client.release();
  }
});

// ── Auth: Export data (GDPR) ──────────────────────────────
app.get('/api/auth/export-data', auth, requireAdmin, async (req, res) => {
  try {
    const userId = req.user.id;
    const businessId = req.user.businessId;
    const [user, business, shops, stock, movements, staffRows, audit] = await Promise.all([
      pool.query('SELECT id, email, role, business_id, trial_started_at, trial_ends_at, subscription_status, created_at FROM users WHERE id=$1', [userId]),
      businessId ? pool.query('SELECT * FROM businesses WHERE id=$1', [businessId]) : { rows: [] },
      businessId ? pool.query('SELECT * FROM shops WHERE business_id=$1', [businessId]) : { rows: [] },
      businessId ? pool.query('SELECT s.* FROM stock_items s JOIN shops sh ON sh.id=s.shop_id WHERE sh.business_id=$1', [businessId]) : { rows: [] },
      businessId ? pool.query('SELECT m.* FROM stock_movements m JOIN shops sh ON sh.id=m.shop_id WHERE sh.business_id=$1 ORDER BY m.occurred_at', [businessId]) : { rows: [] },
      businessId ? pool.query('SELECT * FROM staff WHERE business_id=$1', [businessId]) : { rows: [] },
      businessId ? pool.query('SELECT * FROM audit_log WHERE business_id=$1 ORDER BY created_at', [businessId]) : { rows: [] },
    ]);
    res.setHeader('Content-Disposition', `attachment; filename="mitra-samadi-data-${userId}-${Date.now()}.json"`);
    res.json({
      exportedAt: new Date().toISOString(),
      user: user.rows[0] || null,
      business: business.rows[0] || null,
      shops: shops.rows,
      stockItems: stock.rows,
      // A backup without the movement log is not a backup: the stock levels
      // can be rebuilt from the movements, but not the other way round.
      movements: movements.rows,
      staff: staffRows.rows,
      auditLog: audit.rows,
    });
  } catch (err) {
    logger.error('export.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  }
});


// Routes addressed as /api/shops/:shopId/... The shop must belong to this
// business, and a staff session may only ever name its own.
const scopedShop = async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      'SELECT id FROM shops WHERE id=$1 AND business_id=$2',
      [req.params.shopId, req.user.businessId]
    );
    if (!rows.length) return res.status(404).json({ error: 'Shop not found' });
    if (!shopAllowed(req, req.params.shopId)) return denyShop(res);
    next();
  } catch (err) {
    logger.error('scopedShop.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  }
};

// Routes addressed by stock item id. The shop is not in the URL, so it has to
// be read from the row before we can tell whether this key may touch it.
const scopedItem = async (req, res, next) => {
  try {
    // The routes do not agree on what the parameter is called — most use
    // :id, the stock-check pair use :itemId — and reading only one of them
    // meant this looked up `undefined` and answered "Item not found" for
    // every tick on the Stock check screen. Take whichever the route
    // supplied, and hand the resolved id on so no handler has to guess.
    const itemId = req.params.id ?? req.params.itemId;
    const { rows } = await pool.query(
      `SELECT si.id, si.shop_id FROM stock_items si
       JOIN shops sh ON sh.id = si.shop_id
       WHERE si.id=$1 AND sh.business_id=$2`,
      [itemId, req.user.businessId]
    );
    if (!rows.length) return res.status(404).json({ error: 'Item not found' });
    if (!shopAllowed(req, rows[0].shop_id)) return denyShop(res);
    req.scopedItemId = rows[0].id;
    next();
  } catch (err) {
    logger.error('scopedItem.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  }
};

// ── Shops ─────────────────────────────────────────────────
app.get('/api/shops', auth, async (req, res) => {
  try {
    if (!req.user.businessId) return res.json([]);
    const { rows } = await pool.query(
      'SELECT * FROM shops WHERE business_id=$1 ORDER BY name',
      [req.user.businessId]
    );
    res.json(rows.map(formatShop));
  } catch (err) {
    logger.error('shops.list.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── Stock items (per shop) ────────────────────────────────
// Verify shop belongs to user's business
// ── Staff ─────────────────────────────────────────────────
// Not user accounts: one shared login stays, and this is simply "who is
// standing at the till". Everything a person scans carries their name, which
// is what turns the movement log into an answer to "who handled this?".
const staffSchema = z.object({
  name: z.string().trim().min(1).max(80),
  shopId: z.number().int().positive().nullable().optional(),
  commissionRate: z.coerce.number().min(0).max(100).optional(),
});

const formatStaff = (s) => ({
  id: s.id,
  name: s.name,
  shopId: s.shop_id,
  active: s.active,
  commissionRate: s.commission_rate !== undefined && s.commission_rate !== null ? Number(s.commission_rate) : 0,
});

// Turns whatever the client sent into a { id, name } pair to stamp on a
// movement. An unknown or missing staff id records nothing rather than
// guessing — a blank name is honest, a wrong one is not.
async function resolveStaff(staffId, businessId) {
  const id = parseInt(staffId, 10);
  if (!Number.isInteger(id)) return { id: null, name: '' };
  const { rows } = await pool.query(
    'SELECT id, name FROM staff WHERE id=$1 AND business_id=$2',
    [id, businessId]
  );
  return rows.length ? { id: rows[0].id, name: rows[0].name } : { id: null, name: '' };
}

app.get('/api/staff', auth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT * FROM staff WHERE business_id=$1 AND active=TRUE ORDER BY name',
      [req.user.businessId]
    );
    res.json(rows.map(formatStaff));
  } catch (err) {
    logger.error('staff.list.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/staff', auth, requireAdmin, validate(staffSchema), async (req, res) => {
  try {
    const { name, shopId, commissionRate } = req.body;
    const rate = commissionRate === undefined ? null : Number(commissionRate);
    // Reactivate rather than duplicate when a name comes back.
    const { rows: existing } = await pool.query(
      'SELECT * FROM staff WHERE business_id=$1 AND LOWER(name)=LOWER($2)',
      [req.user.businessId, name]
    );
    if (existing.length) {
      const { rows } = await pool.query(
        `UPDATE staff SET active=TRUE, shop_id=$1,
           commission_rate = COALESCE($2, commission_rate)
         WHERE id=$3 RETURNING *`,
        [shopId || null, rate, existing[0].id]
      );
      const wasRate = Number(existing[0].commission_rate) || 0;
      const nowRate = Number(rows[0].commission_rate) || 0;
      if (wasRate !== nowRate) {
        await audit(req, { action: 'update', entity: 'staff', entityId: rows[0].id,
          summary: rows[0].name + ' commission rate ' + wasRate + '% to ' + nowRate + '%',
          before: formatStaff(existing[0]), after: formatStaff(rows[0]) });
      } else if (!existing[0].active) {
        await audit(req, { action: 'update', entity: 'staff', entityId: rows[0].id,
          summary: rows[0].name + ' put back on the staff list' });
      }
      return res.status(200).json(formatStaff(rows[0]));
    }
    const { rows } = await pool.query(
      'INSERT INTO staff (business_id, shop_id, name, commission_rate) VALUES ($1,$2,$3,$4) RETURNING *',
      [req.user.businessId, shopId || null, name, rate || 0]
    );
    await audit(req, { action: 'create', entity: 'staff', entityId: rows[0].id,
      summary: 'Added ' + rows[0].name + ' at ' + (Number(rows[0].commission_rate) || 0) + '% commission',
      after: formatStaff(rows[0]) });
    res.status(201).json(formatStaff(rows[0]));
  } catch (err) {
    logger.error('staff.create.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Soft delete: the movements this person scanned keep their name, so removing
// someone from the list never erases the history of what they handled.
app.delete('/api/staff/:id', auth, requireAdmin, async (req, res) => {
  try {
    const { rows } = await pool.query(
      'UPDATE staff SET active=FALSE WHERE id=$1 AND business_id=$2 RETURNING *',
      [req.params.id, req.user.businessId]
    );
    if (!rows.length) return res.status(404).json({ error: 'Staff member not found' });
    await audit(req, { action: 'delete', entity: 'staff', entityId: rows[0].id,
      summary: 'Removed ' + rows[0].name + ' from the staff list', before: formatStaff(rows[0]) });
    res.json({ ok: true });
  } catch (err) {
    logger.error('staff.delete.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  }
});

async function shopGuard(shopId, businessId) {
  const r = await pool.query('SELECT 1 FROM shops WHERE id=$1 AND business_id=$2', [shopId, businessId]);
  return r.rowCount > 0;
}

// "shops=1,3" → [1,3]. Absent or unparseable → null, meaning "every shop".
// Used by the overview and sales endpoints so the owner can look at one shop,
// a couple of shops, or the whole business.
const parseShopIds = (v) => {
  if (v == null || v === '' || v === 'all') return null;
  const ids = String(v)
    .split(',')
    .map(s => parseInt(s.trim(), 10))
    .filter(n => Number.isInteger(n));
  return ids.length ? ids : null;
};

// Sales are counted for one calendar year, or for everything ever.
// Returns [start, end) as Dates, or nulls when the whole history is wanted.
const yearRange = (v) => {
  if (!v || v === 'all') return { start: null, end: null, year: 'all' };
  const y = parseInt(v, 10);
  if (!Number.isInteger(y) || y < 2000 || y > 2100) {
    const now = new Date().getFullYear();
    return { start: new Date(Date.UTC(now, 0, 1)), end: new Date(Date.UTC(now + 1, 0, 1)), year: now };
  }
  return { start: new Date(Date.UTC(y, 0, 1)), end: new Date(Date.UTC(y + 1, 0, 1)), year: y };
};

// Movement types, and what each one means for the sales figures:
//
//   sale          sold to a customer (scanned or entered by hand)  → a sale
//   out           legacy manual "Sold" log entry                   → a sale
//   in            stock arriving (from the factory or by hand)     → not a sale
//   transfer-out  left this shop, bound for another shop           → not a sale
//   transfer-in   arrived here from another shop                   → not a sale
//   removal       left the shop but was NOT sold — damaged,
//                 returned, reject, lost                           → not a sale
//   adjust        a stock count correction                         → not a sale
//
// Only the first two may ever be counted as sales. Everything else moves
// garments around without money changing hands, and folding those into the
// sales figures would quietly wreck every report on this page.
// A sale is a sale. Stock written off as damaged, lost or sampled leaves the
// shop but earns nothing, and used to be counted here — which inflated both
// revenue and the commission calculated from it.
const SALE_TYPES_SQL = "m.type IN ('sale', 'return')";

// Units that count toward revenue. A sale is negative qty_change so it flips
// positive; a return is positive qty_change so it flips negative and cancels
// the sale it reverses.
const NET_UNITS_SQL = "CASE WHEN m.type IN ('sale','return') THEN -m.qty_change ELSE 0 END";

app.get('/api/shops/:shopId/stock', auth, scopedShop, async (req, res) => {
  try {
    if (!await shopGuard(req.params.shopId, req.user.businessId)) {
      return res.status(404).json({ error: 'Shop not found' });
    }
    const search = (req.query.search || '').trim().toLowerCase();
    const groupParam = req.query.group; // 'all' | id | 'none'
    const params = [req.params.shopId];
    // Everything on this shop's shelves, code or no code. The code is
    // optional when a garment is added, so filtering on it here hid rows
    // that had just been created — added, then gone, with nothing to say
    // why. A garment with no code is a garment with a missing code, and the
    // place to see that is the list it is missing from.
    let sql = 'SELECT * FROM stock_items WHERE shop_id=$1';
    if (search) {
      params.push(`%${search}%`);
      sql += ` AND (LOWER(name) LIKE $${params.length} OR LOWER(category) LIKE $${params.length} OR LOWER(fabric) LIKE $${params.length} OR LOWER(print) LIKE $${params.length} OR LOWER(color) LIKE $${params.length} OR LOWER(size) LIKE $${params.length} OR LOWER(sku) LIKE $${params.length} OR LOWER(brand) LIKE $${params.length})`;
    }
    if (groupParam === 'none') {
      sql += ' AND group_id IS NULL';
    } else if (groupParam && groupParam !== 'all' && !Number.isNaN(Number(groupParam))) {
      params.push(Number(groupParam));
      sql += ` AND group_id=$${params.length}`;
    }
    if (req.query.fabric) {
      params.push(req.query.fabric);
      sql += ` AND fabric = $${params.length}`;
    }
    if (req.query.color) {
      params.push(req.query.color);
      sql += ` AND color = $${params.length}`;
    }
    if (req.query.size) {
      params.push(req.query.size);
      sql += ` AND size = $${params.length}`;
    }
    if (req.query.style) {
      params.push(req.query.style);
      sql += ` AND category = $${params.length}`;
    }
    // Default browse order is fabric → colour → style (how the owner reads her
    // stock). 'custom' preserves the manual drag-to-reorder positions.
    // Blank fabrics/colours sort to the bottom (see the overview endpoint).
    const ORDERS = {
      'fabric-color': "NULLIF(fabric,'') ASC NULLS LAST, NULLIF(color,'') ASC NULLS LAST, category ASC, size ASC",
      // Fabric on its own: everything in one material together, whatever
      // style or colour it is. Blanks last, as everywhere else.
      'fabric':       "NULLIF(fabric,'') ASC NULLS LAST, name ASC, size ASC",
      'color':        "NULLIF(color,'') ASC NULLS LAST, category ASC, NULLIF(fabric,'') ASC NULLS LAST, size ASC",
      'style':        "category ASC, NULLIF(color,'') ASC NULLS LAST, size ASC",
      'name':         "name ASC",
      'custom':       "position ASC, name ASC",
      'qty-asc':      "qty ASC, name ASC",
      'qty-desc':     "qty DESC, name ASC",
    };
    const orderBy = ORDERS[req.query.sort] || ORDERS['fabric-color'];
    sql += ` ORDER BY ${orderBy} LIMIT 5000`;
    const { rows } = await pool.query(sql, params);

    // What each of them has sold, year by year. One query for the whole
    // list rather than one per row: the shop carries a couple of thousand
    // garments and the screen asks for all of them at once.
    // Both books, by code: what the app rang up here and what this shop's
    // own ledger says it sold before that. Matched on the code rather than
    // the row id, because the book knows codes, not rows.
    const { rows: years } = await pool.query(
      `SELECT sku, year, SUM(units)::int AS units FROM (
         SELECT UPPER(si.sku) AS sku,
                EXTRACT(YEAR FROM (m.occurred_at AT TIME ZONE $2))::int AS year,
                ${NET_UNITS_SQL} AS units
           FROM stock_movements m
           JOIN stock_items si ON si.id = m.item_id
          WHERE m.shop_id = $1 AND ${SALE_TYPES_SQL}
         UNION ALL
         SELECT i.sku, EXTRACT(YEAR FROM i.sold_on)::int, i.units
           FROM imported_sales i
          WHERE i.shop_id = $1
       ) x
        GROUP BY 1, 2 HAVING SUM(units) <> 0
        ORDER BY 2 DESC`,
      [req.params.shopId, SHOP_TZ]
    );
    const byCode = new Map();
    for (const r of years) {
      if (!byCode.has(r.sku)) byCode.set(r.sku, []);
      byCode.get(r.sku).push({ year: r.year, units: r.units });
    }
    res.json(rows.map(r => ({
      ...formatStock(r),
      byYear: byCode.get(String(r.sku || '').toUpperCase()) || [],
    })));
  } catch (err) {
    logger.error('stock.list.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Aggregated stock across all shops in the business — one row per SKU with
// per-shop qty and a grand total. Powers the master overview page.
app.get('/api/business/stock-overview', auth, requireAdmin, async (req, res) => {
  try {
    const businessId = req.user.businessId;
    if (!businessId) return res.status(400).json({ error: 'No business associated with user' });

    const params = [businessId];
    let where = "WHERE s.business_id = $1 AND COALESCE(si.sku, '') <> ''";

    // Optional scope: one shop, a few shops, or (default) all of them.
    const shopIds = parseShopIds(req.query.shops);
    if (shopIds) {
      params.push(shopIds);
      where += ` AND s.id = ANY($${params.length}::int[])`;
    }

    const search = (req.query.search || '').trim().toLowerCase();
    if (search) {
      params.push(`%${search}%`);
      const p = `$${params.length}`;
      where += ` AND (LOWER(si.name) LIKE ${p} OR LOWER(si.sku) LIKE ${p} OR LOWER(si.fabric) LIKE ${p} OR LOWER(si.color) LIKE ${p} OR LOWER(si.category) LIKE ${p} OR LOWER(si.size) LIKE ${p})`;
    }
    if (req.query.fabric) { params.push(req.query.fabric); where += ` AND si.fabric = $${params.length}`; }
    if (req.query.color)  { params.push(req.query.color);  where += ` AND si.color  = $${params.length}`; }
    if (req.query.size)   { params.push(req.query.size);   where += ` AND si.size   = $${params.length}`; }
    if (req.query.style)  { params.push(req.query.style);  where += ` AND si.category = $${params.length}`; }

    // Default browse order is fabric → colour → style, which is how the shop
    // owner reads her stock. Other orders are opt-in.
    // NULLIF(...,'') + NULLS LAST keeps blank fabrics/colours (bags, journals,
    // jewellery) at the bottom instead of crowding the top of the list.
    const ORDERS = {
      'fabric-color': "NULLIF(MIN(si.fabric),'') ASC NULLS LAST, NULLIF(MIN(si.color),'') ASC NULLS LAST, MIN(si.category) ASC, MIN(si.size) ASC",
      'fabric':       "NULLIF(MIN(si.fabric),'') ASC NULLS LAST, MIN(si.name) ASC, MIN(si.size) ASC",
      'color':        "NULLIF(MIN(si.color),'') ASC NULLS LAST, MIN(si.category) ASC, NULLIF(MIN(si.fabric),'') ASC NULLS LAST, MIN(si.size) ASC",
      'style':        "MIN(si.category) ASC, NULLIF(MIN(si.color),'') ASC NULLS LAST, MIN(si.size) ASC",
      'name':         'MIN(si.name) ASC',
      'total-desc':   'SUM(si.qty) DESC, MIN(si.name) ASC',
      'total-asc':    'SUM(si.qty) ASC, MIN(si.name) ASC',
    };
    const orderBy = ORDERS[req.query.sort] || ORDERS['fabric-color'];

    const sql = `
      SELECT
        si.sku,
        MIN(si.name)     AS name,
        MIN(si.category) AS style,
        MIN(si.fabric)   AS fabric,
        MIN(si.color)    AS color,
        MIN(si.size)     AS size,
        MIN(si.price)::float8 AS price,
        MIN(si.threshold)::int AS threshold,
        json_object_agg(s.name, si.qty) AS by_shop,
        SUM(si.qty)::int AS total
      FROM stock_items si
      JOIN shops s ON s.id = si.shop_id
      ${where}
      GROUP BY si.sku
      ORDER BY ${orderBy}
      LIMIT 5000
    `;
    const { rows } = await pool.query(sql, params);

    // Columns follow the chosen scope, so the totals and the table agree.
    const { rows: shopRows } = shopIds
      ? await pool.query(
          'SELECT id, name FROM shops WHERE business_id=$1 AND id = ANY($2::int[]) ORDER BY id',
          [businessId, shopIds]
        )
      : await pool.query('SELECT id, name FROM shops WHERE business_id=$1 ORDER BY id', [businessId]);

    res.json({
      shops: shopRows.map(r => r.name),
      shopList: shopRows.map(r => ({ id: r.id, name: r.name })),
      items: rows.map(r => ({
        sku: r.sku,
        name: r.name,
        style: r.style,
        fabric: r.fabric,
        color: r.color,
        size: r.size,
        price: Number(r.price) || 0,
        threshold: Number(r.threshold) || 0,
        byShop: r.by_shop || {},
        total: r.total,
      })),
    });
  } catch (err) {
    logger.error('stock.overview.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  }
});

// What sells best — grouped by whichever dimension the owner asks for.
// She wants to slice the same sales data by product, fabric, colour, style
// and shop, so the only thing that varies is the GROUP BY key.
const BEST_SELLER_KEYS = {
  sku:    { key: "NULLIF(sa.sku,'')", label: 'MIN(sa.name)' },
  fabric: { key: "NULLIF(sa.fabric,'')",   label: "MIN(NULLIF(sa.fabric,''))" },
  color:  { key: "NULLIF(sa.color,'')",    label: "MIN(NULLIF(sa.color,''))" },
  style:  { key: "NULLIF(sa.category,'')", label: "MIN(NULLIF(sa.category,''))" },
  shop:   { key: 'sa.shop_name', label: 'MIN(sa.shop_name)' },
  staff:  { key: "NULLIF(sa.staff_name,'')", label: "MIN(NULLIF(sa.staff_name,''))" },
};

// How many of each SKU sold, per shop, in one year. Keyed by SKU so the
// overview can hang a "sold" line under the matching stock row.
app.get('/api/business/sold-overview', auth, requireAdmin, async (req, res) => {
  try {
    const businessId = req.user.businessId;
    if (!businessId) return res.status(400).json({ error: 'No business associated with user' });

    const { start, end, year } = yearRange(req.query.year || String(new Date().getFullYear()));
    const shopIds = parseShopIds(req.query.shops);

    const params = [businessId];
    let where = `WHERE s.business_id = $1 AND ${SALE_TYPES_SQL} AND COALESCE(si.sku, '') <> ''`;
    if (start) {
      params.push(start, end);
      where += ` AND m.occurred_at >= $${params.length - 1} AND m.occurred_at < $${params.length}`;
    }
    if (shopIds) {
      params.push(shopIds);
      where += ` AND s.id = ANY($${params.length}::int[])`;
    }

    const { rows } = await pool.query(
      `SELECT si.sku, s.name AS shop_name, SUM(-m.qty_change)::int AS units
       FROM stock_movements m
       JOIN stock_items si ON si.id = m.item_id
       JOIN shops s ON s.id = si.shop_id
       ${where}
       GROUP BY si.sku, s.name`,
      params
    );

    const items = {};
    let grand = 0;
    for (const r of rows) {
      const units = Number(r.units) || 0;
      if (!items[r.sku]) items[r.sku] = { byShop: {}, total: 0 };
      items[r.sku].byShop[r.shop_name] = (items[r.sku].byShop[r.shop_name] || 0) + units;
      items[r.sku].total += units;
      grand += units;
    }
    res.json({ year, total: grand, items });
  } catch (err) {
    logger.error('business.soldoverview.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Which years actually have sales in them — populates the year dropdown.
app.get('/api/business/sales-years', auth, requireAdmin, async (req, res) => {
  try {
    const businessId = req.user.businessId;
    if (!businessId) return res.status(400).json({ error: 'No business associated with user' });
    const { rows } = await pool.query(
      `SELECT DISTINCT EXTRACT(YEAR FROM m.occurred_at)::int AS year
       FROM stock_movements m
       JOIN stock_items si ON si.id = m.item_id
       JOIN shops s ON s.id = si.shop_id
       WHERE s.business_id = $1 AND ${SALE_TYPES_SQL}
       ORDER BY year DESC`,
      [businessId]
    );
    const years = rows.map(r => r.year);
    // The current year always appears, even before the first sale of it.
    const thisYear = new Date().getFullYear();
    if (!years.includes(thisYear)) years.unshift(thisYear);
    res.json({ years });
  } catch (err) {
    logger.error('business.salesyears.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Everything that happened to one product in one year: every date it came in,
// every date it went out, who handled it, and a month-by-month roll-up.
// This is the "click the item and see August: 6 in, 4 sold" view.
app.get('/api/business/sku-history', auth, requireAdmin, async (req, res) => {
  try {
    const businessId = req.user.businessId;
    if (!businessId) return res.status(400).json({ error: 'No business associated with user' });
    const sku = String(req.query.sku || '').trim();
    if (!sku) return res.status(400).json({ error: 'No sku provided' });

    const { start, end, year } = yearRange(req.query.year || String(new Date().getFullYear()));
    const shopIds = parseShopIds(req.query.shops);

    const params = [businessId, sku];
    let where = 'WHERE s.business_id = $1 AND si.sku = $2';
    if (start) {
      params.push(start, end);
      where += ` AND m.occurred_at >= $${params.length - 1} AND m.occurred_at < $${params.length}`;
    }
    if (shopIds) {
      params.push(shopIds);
      where += ` AND s.id = ANY($${params.length}::int[])`;
    }

    const { rows } = await pool.query(
      `SELECT m.id, m.type, m.qty_change, m.qty_after, m.occurred_at, m.note,
              COALESCE(m.reason, '') AS reason, COALESCE(m.staff_name, '') AS staff_name,
              s.name AS shop_name, si.name AS item_name
       FROM stock_movements m
       JOIN stock_items si ON si.id = m.item_id
       JOIN shops s ON s.id = si.shop_id
       ${where}
       ORDER BY m.occurred_at DESC, m.id DESC
       LIMIT 2000`,
      params
    );

    // Roll up by month so a year reads at a glance before the detail.
    const months = {};
    for (const r of rows) {
      const key = new Date(r.occurred_at).toISOString().slice(0, 7); // YYYY-MM
      if (!months[key]) months[key] = { month: key, in: 0, sold: 0, removed: 0, transferred: 0 };
      const units = Math.abs(r.qty_change);
      if (r.type === 'in') months[key].in += units;
      else if (r.type === 'sale' || r.type === 'return') months[key].sold += units;
      else if (r.type === 'removal') months[key].removed += units;
      else if (r.type === 'transfer-in' || r.type === 'transfer-out') months[key].transferred += units;
    }

    // Which years have anything at all, so the year picker only offers real ones.
    const { rows: yearRows } = await pool.query(
      `SELECT DISTINCT EXTRACT(YEAR FROM (m.occurred_at AT TIME ZONE $3))::int AS year
       FROM stock_movements m
       JOIN stock_items si ON si.id = m.item_id
       JOIN shops s ON s.id = si.shop_id
       WHERE s.business_id = $1 AND si.sku = $2
       ORDER BY year DESC`,
      [businessId, sku, SHOP_TZ]
    );

    // How many went out the door in each of the last five years, kept apart
    // rather than added together. "Thirty in 2025 and twenty in 2026" is the
    // shape of a garment going quiet, and a single total of fifty hides it.
    //
    // Not narrowed by the year picker: this is the long view, and it is the
    // reason to open the year picker at all. Returns come off the year they
    // came back in.
    const thisYear = new Date().getFullYear();
    const { rows: byYearRows } = await pool.query(
      `SELECT EXTRACT(YEAR FROM (m.occurred_at AT TIME ZONE $3))::int AS year,
              COALESCE(SUM(${NET_UNITS_SQL}),0)::int AS sold,
              COALESCE(SUM(${NET_UNITS_SQL} * ${SALE_NET_SQL}),0)::numeric AS revenue
         FROM stock_movements m
         JOIN stock_items si ON si.id = m.item_id
         JOIN shops s ON s.id = si.shop_id
        WHERE s.business_id = $1 AND si.sku = $2 AND ${SALE_TYPES_SQL}
          AND EXTRACT(YEAR FROM (m.occurred_at AT TIME ZONE $3)) > $4
        GROUP BY 1 ORDER BY 1 DESC`,
      [businessId, sku, SHOP_TZ, thisYear - 5]
    );
    // Every one of the five years, including the ones that sold nothing —
    // a gap in the list is a fact about the garment, not a row to leave out.
    const soldByYear = new Map(byYearRows.map(r => [r.year, r]));
    const byYear = [];
    for (let y = thisYear; y > thisYear - 5; y--) {
      const r = soldByYear.get(y);
      byYear.push({ year: y, sold: r ? r.sold : 0, revenue: r ? Number(r.revenue) : 0 });
    }

    res.json({
      sku,
      year,
      years: yearRows.map(r => r.year),
      byYear,
      months: Object.values(months).sort((a, b) => b.month.localeCompare(a.month)),
      movements: rows.map(r => ({
        id: r.id,
        type: r.type,
        qtyChange: r.qty_change,
        qtyAfter: r.qty_after,
        occurredAt: r.occurred_at,
        note: r.note || '',
        reason: r.reason,
        staffName: r.staff_name,
        shopName: r.shop_name,
        itemName: r.item_name,
      })),
    });
  } catch (err) {
    logger.error('business.skuhistory.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  }
});

// The values the filter dropdowns offer: every distinct style, fabric,
// colour and size, across the shops in view.
//
// Open to staff as well as the owner. There is nothing to protect here — a
// list of fabric names is not a secret, and a filter bar that only works for
// one person is a filter bar that gets reported as broken. It is still
// scoped: a staff member sees the values in their own shop, and the owner
// who has picked one shop sees that shop's.
app.get('/api/business/facets', auth, async (req, res) => {
  try {
    const businessId = req.user.businessId;
    if (!businessId) return res.status(400).json({ error: 'No business associated with user' });
    const params = [businessId];
    let scope = '';
    const ids = await scopeShopIds(req);
    if (ids) {
      params.push(ids);
      scope = ` AND si.shop_id = ANY($${params.length}::int[])`;
    }
    const facet = (col) => `COALESCE(ARRAY(
           SELECT DISTINCT ${col} FROM stock_items si JOIN shops s ON s.id = si.shop_id
            WHERE s.business_id = $1 AND ${col} <> ''${scope} ORDER BY ${col}
         ), '{}')`;
    const { rows } = await pool.query(
      `SELECT ${facet('fabric')} AS fabrics,
              ${facet('color')} AS colors,
              ${facet('size')} AS sizes,
              ${facet('category')} AS styles`,
      params
    );
    const r = rows[0] || { fabrics: [], colors: [], sizes: [], styles: [] };
    res.json({ fabrics: r.fabrics, colors: r.colors, sizes: r.sizes, styles: r.styles });
  } catch (err) {
    logger.error('business.facets.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Distinct fabric/color/size for filter dropdowns.
// Returns arrays sorted alphabetically, filtering out empty strings.
app.get('/api/shops/:shopId/facets', auth, scopedShop, async (req, res) => {
  try {
    if (!await shopGuard(req.params.shopId, req.user.businessId)) {
      return res.status(404).json({ error: 'Shop not found' });
    }
    const { rows } = await pool.query(
      `SELECT
         COALESCE(ARRAY(SELECT DISTINCT fabric FROM stock_items WHERE shop_id=$1 AND fabric <> '' ORDER BY fabric), '{}') AS fabrics,
         COALESCE(ARRAY(SELECT DISTINCT color  FROM stock_items WHERE shop_id=$1 AND color  <> '' ORDER BY color),  '{}') AS colors,
         COALESCE(ARRAY(SELECT DISTINCT size   FROM stock_items WHERE shop_id=$1 AND size   <> '' ORDER BY size),   '{}') AS sizes,
         COALESCE(ARRAY(SELECT DISTINCT category FROM stock_items WHERE shop_id=$1 AND category <> '' ORDER BY category), '{}') AS styles`,
      [req.params.shopId]
    );
    const r = rows[0] || { fabrics: [], colors: [], sizes: [], styles: [] };
    res.json({ fabrics: r.fabrics, colors: r.colors, sizes: r.sizes, styles: r.styles });
  } catch (err) {
    logger.error('stock.facets.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Check user has permission to mutate stock
function canMutateStock(req) {
  if (req.user.role === 'owner') return true;
  // Staff perms loaded via separate query
  return null; // means we need to load
}

async function ensureStaffStockPerm(req, action) {
  if (req.user.role === 'owner') return true;
  const { rows } = await pool.query('SELECT permissions FROM users WHERE id=$1', [req.user.id]);
  if (!rows.length) return false;
  const perms = rows[0].permissions || {};
  if (action === 'edit') return !!perms.canEditStock;
  if (action === 'add') return !!perms.canAddItems;
  if (action === 'delete') return !!perms.canDeleteItems;
  return false;
}

app.post('/api/shops/:shopId/stock', auth, scopedShop, validate(stockItemSchema), async (req, res) => {
  try {
    if (!await shopGuard(req.params.shopId, req.user.businessId)) {
      return res.status(404).json({ error: 'Shop not found' });
    }
    if (!await ensureStaffStockPerm(req, 'add')) {
      return res.status(403).json({ error: 'You do not have permission to add stock items' });
    }
    const b = req.body;
    const { rows: posRows } = await pool.query(
      `SELECT COALESCE(MAX(position), -1) + 1 AS p FROM stock_items WHERE shop_id=$1`,
      [req.params.shopId]
    );
    const newPos = posRows[0].p;
    const { rows } = await pool.query(
      `INSERT INTO stock_items (shop_id, name, category, fabric, print, size, color, sku, brand, qty, threshold, supplier, notes, position, image_url, price, cost)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING *`,
      [req.params.shopId, b.name, b.category, b.fabric, b.print, b.size, b.color, b.sku, b.brand, b.qty, b.threshold, b.supplier, b.notes, newPos, b.imageUrl, b.price, b.cost]
    );
    await audit(req, { action: 'create', entity: 'stock_item', entityId: rows[0].id,
      summary: 'Added ' + rows[0].name + ' (' + (rows[0].sku || 'no code') + ')', after: formatStock(rows[0]) });
    res.status(201).json(formatStock(rows[0]));
  } catch (err) {
    logger.error('stock.create.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.put('/api/stock/:id', auth, scopedItem, validate(stockItemSchema), async (req, res) => {
  try {
    // Verify item belongs to a shop in user's business
    const { rows: own } = await pool.query(
      `SELECT s.id FROM stock_items s JOIN shops sh ON sh.id=s.shop_id WHERE s.id=$1 AND sh.business_id=$2`,
      [req.params.id, req.user.businessId]
    );
    if (!own.length) return res.status(404).json({ error: 'Item not found' });
    if (!await ensureStaffStockPerm(req, 'edit')) {
      return res.status(403).json({ error: 'You do not have permission to edit stock' });
    }
    const b = req.body;
    const { rows: prevRows } = await pool.query('SELECT * FROM stock_items WHERE id=$1', [req.params.id]);
    const { rows } = await pool.query(
      `UPDATE stock_items
       SET name=$1, category=$2, fabric=$3, print=$4, size=$5, color=$6, sku=$7, brand=$8, qty=$9, threshold=$10, supplier=$11, notes=$12, image_url=$13, price=$14, cost=$15, updated_at=NOW()
       WHERE id=$16 RETURNING *`,
      [b.name, b.category, b.fabric, b.print, b.size, b.color, b.sku, b.brand, b.qty, b.threshold, b.supplier, b.notes, b.imageUrl, b.price, b.cost, req.params.id]
    );
    const prev = prevRows[0] ? formatStock(prevRows[0]) : null;
    const next = formatStock(rows[0]);
    // Record only the fields that actually moved. An audit line saying
    // nothing changed is noise that buries the lines that matter.
    const changed = prev
      ? Object.keys(next).filter(k => k !== 'updatedAt' && String(prev[k]) !== String(next[k]))
      : [];
    if (changed.length) {
      await audit(req, { action: 'update', entity: 'stock_item', entityId: rows[0].id,
        summary: 'Edited ' + next.name + ': ' + changed.join(', '), before: prev, after: next });
    }
    res.json(next);
  } catch (err) {
    logger.error('stock.update.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Quick qty update (also auto-logs movement)
app.patch('/api/stock/:id/qty', auth, scopedItem, async (req, res) => {
  const client = await pool.connect();
  try {
    const { qty } = req.body;
    if (typeof qty !== 'number' || qty < 0) return res.status(400).json({ error: 'qty must be a non-negative number' });
    const { rows: own } = await client.query(
      `SELECT s.id, s.qty, s.shop_id FROM stock_items s JOIN shops sh ON sh.id=s.shop_id WHERE s.id=$1 AND sh.business_id=$2`,
      [req.params.id, req.user.businessId]
    );
    if (!own.length) return res.status(404).json({ error: 'Item not found' });
    if (!await ensureStaffStockPerm(req, 'edit')) {
      return res.status(403).json({ error: 'You do not have permission to edit stock' });
    }
    const current = own[0].qty;
    const qtyChange = qty - current;
    const decreased = qty < current;
    await client.query('BEGIN');
    const { rows } = await client.query(
      decreased
        ? `UPDATE stock_items SET qty=$1, last_sold_at=NOW(), updated_at=NOW() WHERE id=$2 RETURNING *`
        : `UPDATE stock_items SET qty=$1, updated_at=NOW() WHERE id=$2 RETURNING *`,
      [qty, req.params.id]
    );
    if (qtyChange !== 0) {
      const mvType = qtyChange > 0 ? 'in' : 'out';
      await client.query(
        `INSERT INTO stock_movements (item_id, shop_id, user_id, type, qty_change, qty_after, occurred_at, note)
         VALUES ($1,$2,$3,$4,$5,$6,NOW(),'quick adjust')`,
        [req.params.id, own[0].shop_id, req.user.id, mvType, qtyChange, qty]
      );
    }
    await client.query('COMMIT');
    res.json(formatStock(rows[0]));
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    logger.error('stock.qty.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  } finally {
    client.release();
  }
});

// ── Barcode / scan-to-sell ────────────────────────────────
// A scanner types the code and presses Enter. Given a shop + code, find the
// matching item, drop its quantity by 1, and record it as a SALE (so it feeds
// the "sold" figures — distinct from transfers/adjustments).
app.post('/api/shops/:shopId/sell', auth, scopedShop, async (req, res) => {
  const client = await pool.connect();
  try {
    if (!await shopGuard(req.params.shopId, req.user.businessId)) {
      return res.status(404).json({ error: 'Shop not found' });
    }
    const code = String(req.body.code || '').trim();
    const itemId = parseInt(req.body.itemId, 10);
    const qtySold = Math.max(1, Math.min(999, parseInt(req.body.qty, 10) || 1));
    const manual = !!req.body.manual;
    if (!code && !Number.isInteger(itemId)) {
      return res.status(400).json({ error: 'No item or barcode provided' });
    }

    // A scan sends the code; the manual "type it in" flow sends the id of the
    // item the user picked out of the search results.
    const { rows: found } = Number.isInteger(itemId)
      ? await client.query('SELECT * FROM stock_items WHERE id=$1 AND shop_id=$2', [itemId, req.params.shopId])
      // Match on SKU first (that's what the barcode encodes); fall back to name.
      : await client.query(
          `SELECT * FROM stock_items
           WHERE shop_id=$1 AND (LOWER(sku)=LOWER($2) OR LOWER(name)=LOWER($2))
           ORDER BY (LOWER(sku)=LOWER($2)) DESC
           LIMIT 1`,
          [req.params.shopId, code]
        );
    if (!found.length) {
      return res.status(404).json({
        error: Number.isInteger(itemId)
          ? 'That item is not in this shop'
          : `No item with code "${code}" in this shop`,
      });
    }
    const item = found[0];
    if (item.qty <= 0) {
      return res.status(409).json({ error: `"${item.name}" is already out of stock`, item: formatStock(item) });
    }
    const newQty = Math.max(0, item.qty - qtySold);
    const change = newQty - item.qty; // negative

    await client.query('BEGIN');
    const { rows: upd } = await client.query(
      `UPDATE stock_items SET qty=$1, last_sold_at=NOW(), updated_at=NOW() WHERE id=$2 RETURNING *`,
      [newQty, item.id]
    );
    // One garment, one request, so the cash part is simply this sale's own
    // — no allocating across lines the way the scan counter does.
    const paidBy = cleanPayment(req.body.payment);
    const paidCash = paidBy === 'split'
      ? Math.min(cleanMoney(req.body.cashAmount), lineValue(item.price, 0, change))
      : null;
    await client.query(
      `INSERT INTO stock_movements (item_id, shop_id, user_id, type, qty_change, qty_after, occurred_at, note, payment, cash_amount)
       VALUES ($1,$2,$3,'sale',$4,$5,NOW(),$6,$7,$8)`,
      [item.id, item.shop_id, req.user.id, change, newQty,
       manual ? 'manual sale' : 'barcode sale', paidBy, paidCash]
    );
    await client.query('COMMIT');
    // -change, not qtySold: asking for 5 when 3 are left sells the 3 there are.
    res.json({ ok: true, item: formatStock(upd[0]), soldQty: -change });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    logger.error('stock.sell.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  } finally {
    client.release();
  }
});

// ── Scan: one endpoint, four things a garment can do ──────
// Sell, arrive from the factory, leave without being sold, or move to another
// shop. Staff scan the same box every time and only the mode changes, so
// there is one thing to learn instead of four.
// The ways a customer can pay. A closed set, because this ends up in the
// takings: a free-text field would give you "card", "Card", "kartu" and
// "debit" as four different payment methods by the end of the month.
// 'split' is one customer paying partly in cash and partly on the card —
// common enough that staff were doing it as two sales, which balanced the
// drawer but sold the garment twice.
const PAYMENT_METHODS = ['cash', 'card', 'split'];
const cleanPayment = (v) => {
  // Only an actual string. JSON can carry ["cash"], and String() would
  // flatten that to "cash" — harmless here, but a normaliser that quietly
  // accepts the wrong shape is one that stops normalising later.
  if (typeof v !== 'string') return '';
  const t = v.trim().toLowerCase();
  return PAYMENT_METHODS.includes(t) ? t : '';
};

// A percentage off. Bounded at both ends: below zero would be a surcharge
// wearing a discount's name, and above a hundred would pay the customer to
// take the garment. Rounded to whole percent -- a shop floor does not hand
// out 12.5% and storing the fraction only invites a rounding argument later.
const cleanDiscount = (v) => {
  const n = typeof v === 'number' ? v : (typeof v === 'string' ? Number(v.trim()) : NaN);
  if (!Number.isFinite(n)) return 0;
  return Math.min(100, Math.max(0, Math.round(n)));
};

// The machines on the counter. A closed set, for the same reason the
// payment methods are one: each of these settles into its own statement and
// is reconciled separately, and free text would give you "bca", "BCA " and
// "B C A" as three banks to reconcile by the end of the month. A new
// terminal on the counter means a new line here.
const BANKS = ['BNI', 'BCA', 'PAYPAL'];
const cleanBank = (v) => {
  if (typeof v !== 'string') return '';
  const t = v.trim().toUpperCase();
  return BANKS.includes(t) ? t : '';
};

// An amount of money coming in from a screen. Whole rupiah, never negative:
// the smallest note anyone here handles is larger than one, and a negative
// cash part would take money out of the drawer on a sale.
const cleanMoney = (v) => {
  const n = typeof v === 'number' ? v : (typeof v === 'string' ? Number(v.trim()) : NaN);
  if (!Number.isFinite(n)) return 0;
  return Math.min(1e12, Math.max(0, Math.round(n)));
};

// What one line of a sale is worth: what each piece was charged, times the
// number of pieces. The cash part of a split can never exceed it.
const lineValue = (price, discountPct, units) =>
  Math.round((Number(price) || 0) * (1 - discountPct / 100)) * Math.abs(units);

const SCAN_MODES = {
  sell:   { type: 'sale',    dir: -1, label: 'Sold' },
  in:     { type: 'in',      dir: +1, label: 'Stocked in' },
  out:    { type: 'removal', dir: -1, label: 'Removed' },
  return: { type: 'return',  dir: +1, label: 'Returned' },
};

app.post('/api/shops/:shopId/scan', auth, scopedShop, async (req, res) => {
  const client = await pool.connect();
  try {
    if (!await shopGuard(req.params.shopId, req.user.businessId)) {
      return res.status(404).json({ error: 'Shop not found' });
    }
    const mode = SCAN_MODES[req.body.mode] ? req.body.mode : 'sell';
    const { type, dir, label } = SCAN_MODES[mode];
    const code = String(req.body.code || '').trim();
    const itemId = parseInt(req.body.itemId, 10);
    const qty = Math.max(1, Math.min(999, parseInt(req.body.qty, 10) || 1));
    const reason = String(req.body.reason || '').trim().slice(0, 80);
    // Only a sale is paid for. A stock-in or a write-off has no customer, and
    // storing a method against one would put it in the takings breakdown.
    const payment = type === 'sale' ? cleanPayment(req.body.payment) : '';
    // Same reasoning for the discount: nothing is discounted off a delivery.
    const discountPct = type === 'sale' ? cleanDiscount(req.body.discountPct) : 0;
    // A split is paid for once but rung up a piece at a time, so the screen
    // says how much of the customer's cash is still to be covered and each
    // line takes what it can from that. Five pieces and one 500,000 note
    // therefore split exactly 500,000 between them, and the rest goes on the
    // card. Sent explicitly, so a split with no amount is a bug we hear
    // about rather than a card sale wearing the wrong label.
    if (payment === 'split' && req.body.cashRemaining === undefined) {
      return res.status(400).json({ error: 'A part-cash sale needs the cash amount' });
    }
    const cashRemaining = cleanMoney(req.body.cashRemaining);
    // Only a card has a bank behind it. A cash sale that carried one would
    // put money in a statement that never saw it.
    const bank = (payment === 'card' || payment === 'split') ? cleanBank(req.body.bank) : '';
    const note = String(req.body.note || '').trim().slice(0, 500);
    if (!code && !Number.isInteger(itemId)) {
      return res.status(400).json({ error: 'No item or barcode provided' });
    }

    const staff = await resolveStaff(req.body.staffId, req.user.businessId);

    // Read the row inside the transaction and lock it. Scanning is bursty —
    // several pieces of the same style go across the counter in seconds — and
    // reading the quantity outside a lock lets two scans both see "5 left" and
    // both write 4, quietly losing a sale.
    await client.query('BEGIN');
    const { rows: found } = Number.isInteger(itemId)
      ? await client.query('SELECT * FROM stock_items WHERE id=$1 AND shop_id=$2 FOR UPDATE', [itemId, req.params.shopId])
      : await client.query(
          `SELECT * FROM stock_items
           WHERE shop_id=$1 AND (LOWER(sku)=LOWER($2) OR LOWER(name)=LOWER($2))
           ORDER BY (LOWER(sku)=LOWER($2)) DESC
           LIMIT 1
           FOR UPDATE`,
          [req.params.shopId, code]
        );
    if (!found.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({
        error: Number.isInteger(itemId)
          ? 'That item is not in this shop'
          : `No item with code "${code}" in this shop`,
      });
    }
    const item = found[0];

    // Only outward movements can run out of stock; stocking in cannot.
    if (dir < 0 && item.qty <= 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: `"${item.name}" is already at zero`, item: formatStock(item) });
    }
    const newQty = dir > 0 ? item.qty + qty : Math.max(0, item.qty - qty);
    const change = newQty - item.qty;

    // last_sold_at tracks actual selling only: not a reject leaving the shop,
    // and not a return coming back — a returned garment did not just sell,
    // and letting it refresh this would hide slow stock from the dead-stock
    // report.
    const sql = type === 'sale'
      ? `UPDATE stock_items SET qty=$1, last_sold_at=NOW(), updated_at=NOW() WHERE id=$2 RETURNING *`
      : `UPDATE stock_items SET qty=$1, updated_at=NOW() WHERE id=$2 RETURNING *`;
    const { rows: upd } = await client.query(sql, [newQty, item.id]);
    // Never more than this line is worth: the piece after the cash runs out
    // goes entirely on the card, which is what happened at the counter.
    const cashAmount = payment === 'split'
      ? Math.min(cashRemaining, lineValue(item.price, discountPct, change))
      : null;
    await client.query(
      `INSERT INTO stock_movements
         (item_id, shop_id, user_id, type, qty_change, qty_after, occurred_at, note, reason, staff_id, staff_name, payment, discount_pct, cash_amount, bank)
       VALUES ($1,$2,$3,$4,$5,$6,NOW(),$7,$8,$9,$10,$11,$12,$13,$14)`,
      [
        item.id, item.shop_id, req.user.id, type, change, newQty,
        note || (Number.isInteger(itemId) ? 'manual' : 'barcode'),
        reason, staff.id, staff.name, payment, discountPct, cashAmount, bank,
      ]
    );
    await client.query('COMMIT');
    res.json({
      ok: true,
      mode,
      label,
      item: formatStock(upd[0]),
      qtyChanged: Math.abs(change),
      staffName: staff.name,
      // What this line took out of the cash, so the screen can count down
      // the rest of the customer's note as the next pieces are scanned.
      cashApplied: cashAmount || 0,
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    logger.error('stock.scan.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  } finally {
    client.release();
  }
});

app.delete('/api/stock/:id', auth, scopedItem, async (req, res) => {
  try {
    const { rows: own } = await pool.query(
      `SELECT s.id FROM stock_items s JOIN shops sh ON sh.id=s.shop_id WHERE s.id=$1 AND sh.business_id=$2`,
      [req.params.id, req.user.businessId]
    );
    if (!own.length) return res.status(404).json({ error: 'Item not found' });
    if (!await ensureStaffStockPerm(req, 'delete')) {
      return res.status(403).json({ error: 'You do not have permission to delete items' });
    }
    const { rows: doomed } = await pool.query('SELECT * FROM stock_items WHERE id=$1', [req.params.id]);
    await pool.query(`DELETE FROM stock_items WHERE id=$1`, [req.params.id]);
    if (doomed[0]) {
      await audit(req, { action: 'delete', entity: 'stock_item', entityId: doomed[0].id,
        summary: 'Deleted ' + doomed[0].name + ' (' + (doomed[0].sku || 'no code') + '), qty was ' + doomed[0].qty,
        before: formatStock(doomed[0]) });
    }
    res.json({ ok: true });
  } catch (err) {
    logger.error('stock.delete.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── Stock movements (history of in/out events) ────────────
app.post('/api/stock/:id/movements', auth, scopedItem, validate(movementSchema), async (req, res) => {
  const client = await pool.connect();
  try {
    const { type, qty, occurredAt, note } = req.body;
    const { rows: own } = await client.query(
      `SELECT s.id, s.qty, s.shop_id FROM stock_items s JOIN shops sh ON sh.id=s.shop_id WHERE s.id=$1 AND sh.business_id=$2`,
      [req.params.id, req.user.businessId]
    );
    if (!own.length) return res.status(404).json({ error: 'Item not found' });
    if (!await ensureStaffStockPerm(req, 'edit')) {
      return res.status(403).json({ error: 'You do not have permission to log movements' });
    }
    const currentQty = own[0].qty;
    let newQty, qtyChange;
    if (type === 'in') { newQty = currentQty + qty; qtyChange = qty; }
    else if (type === 'out') { newQty = Math.max(0, currentQty - qty); qtyChange = -(currentQty - newQty); }
    else { newQty = qty; qtyChange = qty - currentQty; }
    const occurred = occurredAt ? new Date(occurredAt) : new Date();
    await client.query('BEGIN');
    const mv = await client.query(
      `INSERT INTO stock_movements (item_id, shop_id, user_id, type, qty_change, qty_after, occurred_at, note)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [req.params.id, own[0].shop_id, req.user.id, type, qtyChange, newQty, occurred, note]
    );
    const updateSql = type === 'out'
      ? `UPDATE stock_items SET qty=$1, last_sold_at=$2, updated_at=NOW() WHERE id=$3 RETURNING *`
      : `UPDATE stock_items SET qty=$1, updated_at=NOW() WHERE id=$2 RETURNING *`;
    const updateParams = type === 'out' ? [newQty, occurred, req.params.id] : [newQty, req.params.id];
    const { rows: itemRows } = await client.query(updateSql, updateParams);
    await client.query('COMMIT');
    res.status(201).json({ item: formatStock(itemRows[0]), movement: formatMovement(mv.rows[0]) });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    logger.error('movement.create.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  } finally {
    client.release();
  }
});

// ═══════════════════════════════════════════════════════════
// QUICK CHECK
// ═══════════════════════════════════════════════════════════
// The stock list with the answers already showing. One line per garment —
// not per size — with every size and its count along one row, and what the
// garment sold in each of the last ten years alongside. Nothing to tap.
//
// The garment is the unit here, not the code: the S/M and the M/L of one
// dress carry unrelated codes, so sizes are gathered by what the garment IS
// — style, fabric, colour — and only fall back to the name with the size
// stripped where those are blank.
//
// Stock is what is on the rail at the shop(s) on screen. Sales are every
// shop's, always: how well the garment sells is a question about the
// garment, not about whichever tab happens to be open.
//
// Admin only. Ten years of every garment's sales is the business laid bare,
// and that is the owner's to read, not the shop floor's.
const QUICK_YEARS = 10;
const SIZE_TAIL_SQL = `'\\s+(X/?S|S/?M|M/?L|L/?XL|X/?L|XX/?L|O/S|S|M|L|XL|XXL)\\s*$'`;
const GARMENT_KEY_SQL = `
  CASE WHEN COALESCE(si.category,'') <> '' AND COALESCE(si.color,'') <> ''
       THEN UPPER(si.category) || '|' || UPPER(COALESCE(si.fabric,'')) || '|' || UPPER(si.color)
       ELSE 'N|' || UPPER(REGEXP_REPLACE(COALESCE(si.name,''), ${SIZE_TAIL_SQL}, '', 'i'))
  END`;

// A ledger line belongs on the same Quick check card as the garment it
// names, and under the same code in the rankings. The shelf decides that:
// the line is matched to a code the shops stock and takes its key. Only
// when no shop has ever carried the code does the book describe the
// garment itself, by the same rule the shelf uses.
//
// $1 must be the business id wherever these are used.
const LEDGER_KEYS_CTE = `
  keys AS (
    SELECT UPPER(si.sku) AS sku, MIN(${GARMENT_KEY_SQL}) AS key
      FROM stock_items si JOIN shops sh ON sh.id = si.shop_id
     WHERE sh.business_id = $1 AND COALESCE(si.sku,'') <> ''
     GROUP BY 1
  )`;
const LEDGER_KEY_SQL = `
  COALESCE(k.key,
    CASE WHEN COALESCE(i.style,'') <> '' AND COALESCE(i.color,'') <> ''
         THEN UPPER(i.style) || '|' || UPPER(COALESCE(i.fabric,'')) || '|' || UPPER(i.color)
         ELSE 'N|' || UPPER(COALESCE(i.name,''))
    END)`;

app.get('/api/quick-check', auth, requireAdmin, async (req, res) => {
  try {
    const businessId = req.user.businessId;
    const ids = await scopeShopIds(req);

    const thisYear = new Date().getFullYear();
    const firstYear = thisYear - (QUICK_YEARS - 1);

    // Everything on this screen answers for the shop that is selected —
    // stock and sales alike. Rose Gold's sales on a card you opened from the
    // Goldust tab are not an extra detail, they are the wrong answer; the
    // All shops tab is where the three are put side by side.
    const stockScope = ids ? ` AND si.shop_id = ANY($2::int[])` : '';
    const stockParams = ids ? [businessId, ids] : [businessId];
    const soldScope = ids ? ` AND m.shop_id = ANY($4::int[])` : '';
    const soldParams = ids ? [businessId, SHOP_TZ, firstYear, ids] : [businessId, SHOP_TZ, firstYear];
    const bookScope = ids ? ` AND i.shop_id = ANY($3::int[])` : '';
    const ledgerParams = ids ? [businessId, firstYear, ids] : [businessId, firstYear];

    // Three questions, each asked per shop, because the card is now read
    // shop by shop: what is on this shop's rail, what this shop rang up,
    // and what this shop's own book says it sold before the app existed.
    const [{ rows: items }, { rows: sold }, { rows: ledgerSold }, { rows: shopRows }] =
      await Promise.all([
      pool.query(
        `SELECT ${GARMENT_KEY_SQL} AS key, sh.name AS shop,
                COALESCE(si.size,'') AS size,
                MIN(si.name) AS name, MIN(si.category) AS style,
                MIN(COALESCE(si.fabric,'')) AS fabric, MIN(COALESCE(si.color,'')) AS color,
                MAX(si.price) AS price,
                SUM(si.qty)::int AS qty,
                ARRAY_AGG(DISTINCT si.sku) FILTER (WHERE COALESCE(si.sku,'') <> '') AS skus
           FROM stock_items si
           JOIN shops sh ON sh.id = si.shop_id
          WHERE sh.business_id = $1${stockScope}
          GROUP BY ${GARMENT_KEY_SQL}, sh.name, COALESCE(si.size,'')`,
        stockParams
      ),
      pool.query(
        `SELECT ${GARMENT_KEY_SQL} AS key, sh.name AS shop,
                COALESCE(si.size,'') AS size,
                EXTRACT(YEAR FROM (m.occurred_at AT TIME ZONE $2))::int AS year,
                COALESCE(SUM(${NET_UNITS_SQL}),0)::int AS sold
           FROM stock_movements m
           JOIN stock_items si ON si.id = m.item_id
           JOIN shops sh ON sh.id = m.shop_id
          WHERE sh.business_id = $1 AND ${SALE_TYPES_SQL}
            AND EXTRACT(YEAR FROM (m.occurred_at AT TIME ZONE $2)) >= $3${soldScope}
          GROUP BY ${GARMENT_KEY_SQL}, sh.name, COALESCE(si.size,''),
                   EXTRACT(YEAR FROM (m.occurred_at AT TIME ZONE $2))`,
        soldParams
      ),
      pool.query(
        `WITH ${LEDGER_KEYS_CTE}
         SELECT ${LEDGER_KEY_SQL} AS key, sh.name AS shop,
                COALESCE(i.size,'') AS size,
                EXTRACT(YEAR FROM i.sold_on)::int AS year,
                COALESCE(SUM(i.units),0)::int AS sold,
                MIN(i.name) AS name, MIN(i.style) AS style,
                MIN(i.fabric) AS fabric, MIN(i.color) AS color
           FROM imported_sales i
           JOIN shops sh ON sh.id = i.shop_id
           LEFT JOIN keys k ON k.sku = i.sku
          WHERE sh.business_id = $1 AND EXTRACT(YEAR FROM i.sold_on) >= $2${bookScope}
          GROUP BY ${LEDGER_KEY_SQL}, sh.name, COALESCE(i.size,''),
                   EXTRACT(YEAR FROM i.sold_on)`,
        ledgerParams
      ),
      pool.query(
        `SELECT name FROM shops WHERE business_id = $1${ids ? ' AND id = ANY($2::int[])' : ''} ORDER BY name`,
        ids ? [businessId, ids] : [businessId]
      ),
    ]);
    const shopNames = shopRows.map(r => r.name);

    // Sizes in wearing order, not alphabetical.
    const ORDER = ['X/S', 'XS', 'S', 'S/M', 'M', 'M/L', 'L', 'L/XL', 'X/L', 'XL', 'XXL', 'O/S'];
    const rank = (sz) => { const i = ORDER.indexOf(String(sz).toUpperCase()); return i < 0 ? 99 : i; };

    const sortSizes = (a, b) => rank(a.size) - rank(b.size) || a.size.localeCompare(b.size);

    const years = [];
    for (let y = firstYear; y <= thisYear; y++) years.push(y);

    const garments = new Map();
    const blank = (key, from) => ({
      key, name: from.name || '', style: from.style || '', fabric: from.fabric || '',
      color: from.color || '', price: Number(from.price) || 0,
      skus: [], shops: new Map(),
    });
    // Every shop named on every card, whether or not it has the garment: a
    // shop missing from the card reads as "not asked", and "Rose Gold, none"
    // is the answer someone at the counter is waiting for.
    const shopOf = (g, name) => {
      if (!g.shops.has(name)) g.shops.set(name, { shop: name, sizes: new Map(), byYear: {}, sizesByYear: {} });
      return g.shops.get(name);
    };
    const sizeOf = (shop, size) => {
      if (!shop.sizes.has(size)) shop.sizes.set(size, { size, qty: 0, sold: 0 });
      return shop.sizes.get(size);
    };

    for (const r of items) {
      if (!garments.has(r.key)) garments.set(r.key, blank(r.key, r));
      const g = garments.get(r.key);
      // A garment with no code yet contributes no code to the card.
      g.skus.push(...(r.skus || []));
      if (!g.price) g.price = Number(r.price) || 0;
      sizeOf(shopOf(g, r.shop), r.size).qty += r.qty;
    }

    // A garment the shops have stopped carrying has no shelf to be read
    // off, but the book still remembers selling it. It gets a card of its
    // own, at zero stock, described by the book.
    for (const r of [...sold, ...ledgerSold]) {
      if (!garments.has(r.key)) garments.set(r.key, blank(r.key, r));
      const g = garments.get(r.key);
      const shop = shopOf(g, r.shop);
      shop.byYear[r.year] = (shop.byYear[r.year] || 0) + r.sold;
      // Which size went, in which year. "Seventeen sold" and "seventeen
      // S/M sold in 2026" are different facts, and only the second one
      // tells her what to reorder.
      const inYear = (shop.sizesByYear[r.year] ||= {});
      inYear[r.size] = (inYear[r.size] || 0) + r.sold;
      // A size that has sold out everywhere and been taken off the list
      // still sold — it gets a cell of its own, at zero on the rail.
      sizeOf(shop, r.size).sold += r.sold;
    }

    res.json({
      years,
      shops: shopNames,
      garments: [...garments.values()].map(g => {
        const perShop = shopNames.map(name => {
          const held = g.shops.get(name) || { sizes: new Map(), byYear: {}, sizesByYear: {} };
          const sizes = [...held.sizes.values()].sort(sortSizes);
          return {
            shop: name,
            sizes,
            byYear: years.map(y => held.byYear[y] || 0),
            soldYears: years.map(y => ({
              year: y,
              sold: held.byYear[y] || 0,
              sizes: Object.entries(held.sizesByYear[y] || {})
                .map(([size, sold]) => ({ size, sold }))
                .sort(sortSizes),
            })),
            stock: sizes.reduce((n, z) => n + z.qty, 0),
            sold: sizes.reduce((n, z) => n + z.sold, 0),
          };
        });
        // The card's own totals, and the flat rows the older screens read.
        const sizes = [];
        for (const line of perShop) {
          for (const z of line.sizes) {
            let into = sizes.find(x => x.size === z.size);
            if (!into) { into = { size: z.size, qty: 0, sold: 0 }; sizes.push(into); }
            into.qty += z.qty;
            into.sold += z.sold;
          }
        }
        return {
          key: g.key, name: g.name, style: g.style, fabric: g.fabric, color: g.color,
          price: g.price,
          skus: [...new Set(g.skus)].sort(),
          sizes: sizes.sort(sortSizes),
          perShop,
          inShops: perShop.map(x => ({ shop: x.shop, qty: x.stock })),
          byShop: perShop.map(x => ({ shop: x.shop, sold: x.sold })),
          byYear: years.map((_, i) => perShop.reduce((n, x) => n + x.byYear[i], 0)),
          stock: perShop.reduce((n, x) => n + x.stock, 0),
          total: perShop.reduce((n, x) => n + x.sold, 0),
        };
      }).sort((a, b) =>
        (a.fabric || '\uffff').localeCompare(b.fabric || '\uffff')
        || a.style.localeCompare(b.style)
        || a.color.localeCompare(b.color)),
    });
  } catch (err) {
    logger.error('quickcheck.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  }
});

// One garment in all its sizes, with what each size sold in each year.
//
// This is the owner's sketch: the product once at the top, then a line per
// size — S/M, M/L — and along each line the years and how many went, then
// what is on the rail now. Nothing else. The stock list is for glancing at,
// and a glance is one product and its sizes.
//
// The sizes are found by matching on what the garment IS — style, fabric,
// colour — with the size left out. Codes are of no use for this: the S/M and
// the M/L of one dress carry unrelated codes. Where a garment has no style or
// colour recorded, its name with the trailing size stripped is used instead.
app.get('/api/stock/sizes', auth, async (req, res) => {
  try {
    const sku = String(req.query.sku || '').trim();
    if (!sku) return res.status(400).json({ error: 'No sku provided' });

    const { rows: [seed] } = await pool.query(
      `SELECT si.name, si.category, si.fabric, si.color, si.size
         FROM stock_items si JOIN shops sh ON sh.id = si.shop_id
        WHERE sh.business_id = $1 AND UPPER(si.sku) = UPPER($2)
        LIMIT 1`,
      [req.user.businessId, sku]
    );
    if (!seed) return res.status(404).json({ error: 'Item not found' });

    // Siblings: same style, fabric and colour; or, failing those, the same
    // name once the size on the end has been taken off.
    const stripSize = (name, size) => {
      let n = String(name || '').trim();
      if (size) n = n.replace(new RegExp('\\s*' + size.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&') + '\\s*$', 'i'), '');
      return n.replace(/\s+(X\/?S|S\/?M|M\/?L|X\/?L|XX\/?L|O\/S|S|M|L|XL|XXL)\s*$/i, '').trim().toUpperCase();
    };
    const params = [req.user.businessId];
    let match;
    if (seed.category && seed.color) {
      params.push(seed.category, seed.fabric || '', seed.color);
      match = `si.category = $2 AND COALESCE(si.fabric,'') = $3 AND si.color = $4`;
    } else {
      params.push(stripSize(seed.name, seed.size));
      match = `UPPER(REGEXP_REPLACE(si.name, '\\s+(X/?S|S/?M|M/?L|X/?L|XX/?L|O/S|S|M|L|XL|XXL)\\s*$', '', 'i')) = $2`;
    }
    const ids = await scopeShopIds(req);
    let scope = '';
    if (ids) { params.push(ids); scope = ` AND si.shop_id = ANY($${params.length}::int[])`; }

    const { rows: siblings } = await pool.query(
      `SELECT si.id, si.sku, COALESCE(si.size,'') AS size, si.qty
         FROM stock_items si JOIN shops sh ON sh.id = si.shop_id
        WHERE sh.business_id = $1 AND ${match}${scope}`,
      params
    );
    if (!siblings.length) return res.json({ sizes: [], years: [] });

    // Sales per size per year, every shop, ten years at most.
    const thisYear = new Date().getFullYear();
    const { rows: sold } = await pool.query(
      `SELECT COALESCE(si.size,'') AS size,
              EXTRACT(YEAR FROM (m.occurred_at AT TIME ZONE $2))::int AS year,
              COALESCE(SUM(${NET_UNITS_SQL}),0)::int AS sold
         FROM stock_movements m
         JOIN stock_items si ON si.id = m.item_id
        WHERE m.item_id = ANY($1::int[]) AND ${SALE_TYPES_SQL}
          AND EXTRACT(YEAR FROM (m.occurred_at AT TIME ZONE $2)) >= $3
        GROUP BY 1, 2`,
      [siblings.map(x => x.id), SHOP_TZ, thisYear - 9]
    );

    // Every year from the first sale of any size to now, so the columns line
    // up across sizes and a quiet year shows as a gap rather than vanishing.
    const first = sold.length ? Math.min(...sold.map(r => r.year)) : thisYear;
    const years = [];
    for (let y = first; y <= thisYear; y++) years.push(y);

    // Sizes in the order they are worn, not alphabetically.
    const ORDER = ['X/S', 'XS', 'S', 'S/M', 'M', 'M/L', 'L', 'L/XL', 'X/L', 'XL', 'XXL', 'O/S'];
    const rank = (sz) => { const i = ORDER.indexOf(sz.toUpperCase()); return i < 0 ? 99 : i; };

    const bySize = new Map();
    for (const sib of siblings) {
      if (!bySize.has(sib.size)) bySize.set(sib.size, { size: sib.size, skus: new Set(), stock: 0, byYear: {}, total: 0 });
      const b = bySize.get(sib.size);
      b.skus.add(sib.sku);
      b.stock += Number(sib.qty) || 0;
    }
    for (const r of sold) {
      const b = bySize.get(r.size);
      if (!b) continue;
      b.byYear[r.year] = (b.byYear[r.year] || 0) + r.sold;
      b.total += r.sold;
    }

    res.json({
      sku,
      years,
      sizes: [...bySize.values()]
        .sort((a, b) => rank(a.size) - rank(b.size) || a.size.localeCompare(b.size))
        .map(b => ({
          size: b.size,
          skus: [...b.skus],
          stock: b.stock,
          total: b.total,
          byYear: years.map(y => b.byYear[y] || 0),
        })),
    });
  } catch (err) {
    logger.error('stock.sizes.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  }
});

// How many of one garment went out the door in each year, kept apart rather
// than added together. Thirty one year and twenty the next is the shape of a
// garment going quiet; a single total of fifty hides it.
//
// Open to staff: it is the detail panel on their own stock list, and a shop
// deciding whether to reorder needs the answer as much as the owner does.
// The shop scope applies, so a staff key only ever sees its own shop's sales.
//
// For the owner it counts EVERY shop, whichever one is on screen. The
// question is how well the garment sells, not how well it sells here, and
// a dress that moved forty at Goldust is not a dress that never sold just
// because Office is the tab that happens to be open. The split by shop is
// returned alongside so the answer to "where" is one glance away.
//
// Every year from the first sale to now is listed, gaps included — a year
// that sold nothing is a fact about the garment. Nothing is padded further
// back than the first sale, and nothing further back than ten years.
app.get('/api/stock/sold-by-year', auth, async (req, res) => {
  try {
    const sku = String(req.query.sku || '').trim();
    if (!sku) return res.status(400).json({ error: 'No sku provided' });

    const params = [req.user.businessId, sku.toUpperCase(), SHOP_TZ];
    let scope = '';
    const ids = await scopeShopIds(req);
    if (ids) { params.push(ids); scope += ` AND m.shop_id = ANY($${params.length}::int[])`; }
    const thisYear = new Date().getFullYear();
    params.push(thisYear - 9);
    const { rows } = await pool.query(
      `SELECT EXTRACT(YEAR FROM (m.occurred_at AT TIME ZONE $3))::int AS year,
              COALESCE(SUM(${NET_UNITS_SQL}),0)::int AS sold,
              COALESCE(SUM(${NET_UNITS_SQL} * ${SALE_NET_SQL}),0)::numeric AS revenue
         FROM stock_movements m
         JOIN stock_items si ON si.id = m.item_id
         JOIN shops sh ON sh.id = m.shop_id
        WHERE sh.business_id = $1 AND UPPER(si.sku) = $2 AND ${SALE_TYPES_SQL}
          AND EXTRACT(YEAR FROM (m.occurred_at AT TIME ZONE $3)) >= $${params.length} ${scope}
        GROUP BY 1 ORDER BY 1 DESC`,
      params
    );

    // Where it sold, over the same span.
    const { rows: shopRows } = await pool.query(
      `SELECT sh.name, COALESCE(SUM(${NET_UNITS_SQL}),0)::int AS sold
         FROM stock_movements m
         JOIN stock_items si ON si.id = m.item_id
         JOIN shops sh ON sh.id = m.shop_id
        WHERE sh.business_id = $1 AND UPPER(si.sku) = $2 AND ${SALE_TYPES_SQL}
          AND EXTRACT(YEAR FROM (m.occurred_at AT TIME ZONE $3)) >= $${params.length} ${scope}
        GROUP BY 1 HAVING COALESCE(SUM(${NET_UNITS_SQL}),0) <> 0
        ORDER BY 2 DESC, 1 ASC`,
      params
    );

    const bySold = new Map(rows.map(r => [r.year, r]));
    const first = rows.length ? Math.min(...rows.map(r => r.year)) : thisYear;
    const years = [];
    for (let y = thisYear; y >= first; y--) {
      const r = bySold.get(y);
      years.push({ year: y, sold: r ? r.sold : 0, revenue: r ? Number(r.revenue) : 0 });
    }
    res.json({
      sku,
      years,
      byShop: shopRows.map(r => ({ shop: r.name, sold: r.sold })),
      totals: {
        sold: years.reduce((n, y) => n + y.sold, 0),
        revenue: years.reduce((n, y) => n + y.revenue, 0),
      },
    });
  } catch (err) {
    logger.error('stock.soldByYear.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/stock/:id/movements', auth, scopedItem, async (req, res) => {
  try {
    const { rows: own } = await pool.query(
      `SELECT s.id FROM stock_items s JOIN shops sh ON sh.id=s.shop_id WHERE s.id=$1 AND sh.business_id=$2`,
      [req.params.id, req.user.businessId]
    );
    if (!own.length) return res.status(404).json({ error: 'Item not found' });
    const { rows } = await pool.query(
      `SELECT * FROM stock_movements WHERE item_id=$1 ORDER BY occurred_at DESC LIMIT 100`,
      [req.params.id]
    );
    res.json(rows.map(formatMovement));
  } catch (err) {
    logger.error('movement.list.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── Item groups (per shop) ────────────────────────────────
const groupSchema = z.object({
  name: z.string().trim().min(1).max(80),
});

app.get('/api/shops/:shopId/groups', auth, scopedShop, async (req, res) => {
  try {
    if (!await shopGuard(req.params.shopId, req.user.businessId)) {
      return res.status(404).json({ error: 'Shop not found' });
    }
    const { rows } = await pool.query(
      `SELECT * FROM item_groups WHERE shop_id=$1 ORDER BY position ASC, created_at ASC`,
      [req.params.shopId]
    );
    res.json(rows.map(formatGroup));
  } catch (err) {
    logger.error('group.list.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/shops/:shopId/groups', auth, scopedShop, validate(groupSchema), async (req, res) => {
  try {
    if (!await shopGuard(req.params.shopId, req.user.businessId)) {
      return res.status(404).json({ error: 'Shop not found' });
    }
    if (!await ensureStaffStockPerm(req, 'add')) {
      return res.status(403).json({ error: 'You do not have permission to add groups' });
    }
    const { rows: posRows } = await pool.query(
      `SELECT COALESCE(MAX(position), -1) + 1 AS p FROM item_groups WHERE shop_id=$1`,
      [req.params.shopId]
    );
    const { rows } = await pool.query(
      `INSERT INTO item_groups (shop_id, name, position) VALUES ($1,$2,$3) RETURNING *`,
      [req.params.shopId, req.body.name, posRows[0].p]
    );
    res.status(201).json(formatGroup(rows[0]));
  } catch (err) {
    logger.error('group.create.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.delete('/api/groups/:id', auth, requireAdmin, async (req, res) => {
  try {
    const { rows: own } = await pool.query(
      `SELECT g.id FROM item_groups g JOIN shops sh ON sh.id=g.shop_id WHERE g.id=$1 AND sh.business_id=$2`,
      [req.params.id, req.user.businessId]
    );
    if (!own.length) return res.status(404).json({ error: 'Group not found' });
    if (!await ensureStaffStockPerm(req, 'delete')) {
      return res.status(403).json({ error: 'You do not have permission to delete groups' });
    }
    await pool.query(`DELETE FROM item_groups WHERE id=$1`, [req.params.id]);
    res.json({ ok: true });
  } catch (err) {
    logger.error('group.delete.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Assign item to group (or remove with groupId=null)
app.patch('/api/stock/:id/group', auth, scopedItem, async (req, res) => {
  try {
    const groupId = req.body?.groupId;
    const validGroupId = groupId === null || groupId === undefined || (Number.isInteger(groupId) && groupId > 0);
    if (!validGroupId) return res.status(400).json({ error: 'groupId must be a positive integer or null' });

    const { rows: own } = await pool.query(
      `SELECT s.id, s.shop_id FROM stock_items s JOIN shops sh ON sh.id=s.shop_id WHERE s.id=$1 AND sh.business_id=$2`,
      [req.params.id, req.user.businessId]
    );
    if (!own.length) return res.status(404).json({ error: 'Item not found' });
    if (!await ensureStaffStockPerm(req, 'edit')) {
      return res.status(403).json({ error: 'You do not have permission to edit stock' });
    }
    if (groupId) {
      const { rows: g } = await pool.query(
        `SELECT 1 FROM item_groups WHERE id=$1 AND shop_id=$2`,
        [groupId, own[0].shop_id]
      );
      if (!g.length) return res.status(404).json({ error: 'Group not found in this shop' });
    }
    const { rows } = await pool.query(
      `UPDATE stock_items SET group_id=$1, updated_at=NOW() WHERE id=$2 RETURNING *`,
      [groupId || null, req.params.id]
    );
    res.json(formatStock(rows[0]));
  } catch (err) {
    logger.error('stock.group.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Reorder items — body: { orderedIds: number[] }
// Reassigns the positions among those items to match the new order, preserving the slot set.
app.patch('/api/shops/:shopId/stock/reorder', auth, scopedShop, async (req, res) => {
  const client = await pool.connect();
  try {
    const orderedIds = Array.isArray(req.body?.orderedIds) ? req.body.orderedIds : null;
    if (!orderedIds || !orderedIds.every(n => Number.isInteger(n) && n > 0)) {
      return res.status(400).json({ error: 'orderedIds must be an array of positive integers' });
    }
    if (!await shopGuard(req.params.shopId, req.user.businessId)) {
      return res.status(404).json({ error: 'Shop not found' });
    }
    if (!await ensureStaffStockPerm(req, 'edit')) {
      return res.status(403).json({ error: 'You do not have permission to reorder stock' });
    }
    const { rows: existing } = await client.query(
      `SELECT id, position FROM stock_items WHERE id = ANY($1::int[]) AND shop_id=$2`,
      [orderedIds, req.params.shopId]
    );
    if (existing.length !== orderedIds.length) {
      return res.status(400).json({ error: 'Some items not found in this shop' });
    }
    const slots = existing.map(r => r.position).sort((a, b) => a - b);
    await client.query('BEGIN');
    for (let i = 0; i < orderedIds.length; i++) {
      await client.query(`UPDATE stock_items SET position=$1 WHERE id=$2`, [slots[i], orderedIds[i]]);
    }
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    logger.error('stock.reorder.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  } finally {
    client.release();
  }
});

// ── Error handler ─────────────────────────────────────────
app.use((err, req, res, next) => {
  logger.error('unhandled', { path: req.path, method: req.method, err: err.message, stack: err.stack });
  res.status(500).json({ error: 'Internal server error' });
});

// ── Start ─────────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════
// AUDIT LOG
// ═══════════════════════════════════════════════════════════
// Stock movements record what happened to the garments. This records what
// happened to the books: a price edited, an item deleted, a commission rate
// changed. Those leave no trace in the movement log, and they are exactly
// the changes someone would want to point at months later.
async function audit(req, { action, entity, entityId, summary, before, after, staff }) {
  try {
    await pool.query(
      `INSERT INTO audit_log (business_id, action, entity, entity_id, summary,
                              before_val, after_val, actor_role, staff_id, staff_name)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [req.user.businessId, action, entity, entityId || null, summary || '',
       before ? JSON.stringify(before) : null,
       after ? JSON.stringify(after) : null,
       req.accessRole, (staff && staff.id) || null, (staff && staff.name) || '']
    );
  } catch (err) {
    // Never fail the user's action because the audit write failed — but make
    // the gap loud, because a silent hole in an audit trail is worse than no
    // audit trail at all.
    logger.error('audit.write.failed', { err: err.message, action, entity, entityId });
  }
}

app.get('/api/audit', auth, requireAdmin, async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit, 10) || 100, 500);
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
    const params = [req.user.businessId];
    let where = 'WHERE business_id = $1';
    if (req.query.entity) { params.push(req.query.entity); where += ` AND entity = $${params.length}`; }
    if (req.query.action) { params.push(req.query.action); where += ` AND action = $${params.length}`; }

    const { rows } = await pool.query(
      `SELECT * FROM audit_log ${where} ORDER BY created_at DESC, id DESC LIMIT ${limit} OFFSET ${offset}`,
      params
    );
    const { rows: c } = await pool.query(`SELECT COUNT(*)::int AS n FROM audit_log ${where}`, params);
    res.json({
      total: c[0].n, limit, offset,
      items: rows.map(r => ({
        id: r.id, action: r.action, entity: r.entity, entityId: r.entity_id,
        summary: r.summary, before: r.before_val, after: r.after_val,
        actorRole: r.actor_role, staffName: r.staff_name || '', createdAt: r.created_at,
      })),
    });
  } catch (err) {
    logger.error('audit.list.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ═══════════════════════════════════════════════════════════
// SALES
// ═══════════════════════════════════════════════════════════
// The price a garment sold at is read from the item at report time. That is
// only right while prices are stable: the movement log does not store the
// price struck on the day, so changing an item's price rewrites its sales
// history. Worth knowing before anyone reconciles these against a drawer.
// The money a sold piece was worth. The price stored on the movement wins;
// otherwise the item's current price, which is what every figure used before
// per-sale prices existed. Every revenue figure has to go through this, or a
// corrected sale reads one way on the History list and another in the totals.
const SALE_PRICE_SQL = 'COALESCE(m.unit_price, si.price, 0)';

// What the customer actually handed over, per piece. Every figure that
// represents money taken goes through this rather than through the price
// above, or a discounted sale would be counted at its ticket price and the
// takings would never reconcile with the till.
//
// Rounded to whole rupiah because that is the smallest unit anyone in the
// shop handles; leaving fractions in would put 807,499.9995 in a total that
// somebody has to match against cash.
const SALE_NET_SQL = `ROUND(${SALE_PRICE_SQL} * (1 - COALESCE(m.discount_pct, 0) / 100.0))`;

// What the row is worth, signed: a sale adds, a refund takes away.
const SALE_VALUE_SQL = `((-m.qty_change) * ${SALE_NET_SQL})`;

// The same money, split the way the customer paid it — what went into the
// drawer and what went through the machine. A part-cash row carries only its
// cash half; the card half is whatever is left of the row, so the two always
// add back up to the takings and can never quietly drift apart. The cash is
// capped at the row's own value, so a stored figure that is somehow too big
// cannot invent money in the drawer.
const CASH_TAKEN_SQL = `(CASE m.payment
    WHEN 'cash'  THEN ${SALE_VALUE_SQL}
    WHEN 'split' THEN SIGN(${SALE_VALUE_SQL}) * LEAST(COALESCE(m.cash_amount, 0), ABS(${SALE_VALUE_SQL}))
    ELSE 0 END)`;
const CARD_TAKEN_SQL = `(CASE m.payment
    WHEN 'card'  THEN ${SALE_VALUE_SQL}
    WHEN 'split' THEN ${SALE_VALUE_SQL} - ${CASH_TAKEN_SQL}
    ELSE 0 END)`;

const SALE_SELECT = `
  SELECT m.id, m.type, m.qty_change, m.occurred_at, m.reason, m.note,
         COALESCE(NULLIF(m.staff_name,''), '(not recorded)') AS staff_name,
         m.staff_id, si.sku, si.name AS item_name, si.color, si.size, si.category,
         si.fabric, ${SALE_PRICE_SQL} AS price, ${SALE_NET_SQL} AS net_price,
         COALESCE(m.discount_pct, 0) AS discount_pct, COALESCE(si.cost,0) AS cost,
         m.unit_price AS unit_price, m.item_id, m.qty_change AS raw_qty_change,
         COALESCE(m.payment,'') AS payment, m.cash_amount, COALESCE(m.bank,'') AS bank,
         m.shop_id, sh.name AS shop_name, FALSE AS from_book
  FROM stock_movements m
  JOIN stock_items si ON si.id = m.item_id
  JOIN shops sh ON sh.id = m.shop_id
`;

// The book, shaped exactly like a sale: same column names, same meanings,
// so a query that reads movements can read it too by putting the two
// together. Everything a movement knows and the book does not is stated as
// what it is — no salesperson, no cost, no row to edit.
//
// A line's price is what it actually fetched, which is the only price the
// book records. There is no "ticket price struck through" for these,
// because the book never wrote one.
const LEDGER_PRICE_SQL = `ROUND(i.value / NULLIF(i.units, 0))`;
// Where the shelf knows the code, the shelf names it. The book and the
// stock list were written by different hands over two years, so the same
// garment is "NICOLE DRESS" in one and "NICOL DRESS" in the other — and a
// list that spells one garment two ways reads as two garments. The code is
// the thing both agree on, so it decides, and a code no shop carries keeps
// whatever the book called it.
const LEDGER_SELECT = `
  SELECT (-i.id) AS id, 'sale'::text AS type, (-i.units) AS qty_change,
         i.sold_on::timestamptz AS occurred_at, ''::text AS reason, ''::text AS note,
         COALESCE(i.staff, '')::text AS staff_name, NULL::int AS staff_id,
         i.sku,
         COALESCE(NULLIF(shelf.name,''), i.name) AS item_name,
         COALESCE(NULLIF(shelf.color,''), i.color) AS color,
         COALESCE(NULLIF(shelf.size,''), i.size) AS size,
         COALESCE(NULLIF(shelf.category,''), i.style) AS category,
         COALESCE(NULLIF(shelf.fabric,''), i.fabric) AS fabric,
         ${LEDGER_PRICE_SQL} AS price, ${LEDGER_PRICE_SQL} AS net_price,
         0::numeric AS discount_pct, 0::numeric AS cost,
         ${LEDGER_PRICE_SQL} AS unit_price, NULL::int AS item_id,
         (-i.units) AS raw_qty_change,
         CASE WHEN i.cash > 0 AND i.card > 0 THEN 'split'
              WHEN i.cash > 0 THEN 'cash'
              WHEN i.card > 0 THEN 'card'
              ELSE '' END AS payment,
         CASE WHEN i.cash > 0 AND i.card > 0 THEN i.cash ELSE NULL::numeric END AS cash_amount,
         COALESCE(i.bank,'') AS bank,
         i.shop_id, sh.name AS shop_name, TRUE AS from_book
  FROM imported_sales i
  JOIN shops sh ON sh.id = i.shop_id
  LEFT JOIN LATERAL (
    SELECT si.name, si.category, si.fabric, si.color, si.size
      FROM stock_items si
      JOIN shops sh2 ON sh2.id = si.shop_id
     WHERE sh2.business_id = sh.business_id AND UPPER(si.sku) = i.sku
     ORDER BY (si.shop_id = i.shop_id) DESC, si.id
     LIMIT 1
  ) shelf ON TRUE
`;

// Units and money off the combined rows, where the table aliases are gone
// and only the output columns are left.
const ROW_UNITS_SQL = `CASE WHEN s.type IN ('sale','return') THEN -s.qty_change ELSE 0 END`;
const ROW_VALUE_SQL = `${ROW_UNITS_SQL} * s.net_price`;

// The same money, split the way the customer paid it. A part-cash row
// carries only its cash half; the card half is whatever is left of the row,
// so the two always add back up to the takings. Anything with no method
// recorded is in neither, which is the honest place for it.
const ROW_CASH_SQL = `(CASE s.payment
    WHEN 'cash'  THEN ${ROW_VALUE_SQL}
    WHEN 'split' THEN SIGN(${ROW_VALUE_SQL}) * LEAST(COALESCE(s.cash_amount, 0), ABS(${ROW_VALUE_SQL}))
    ELSE 0 END)`;
const ROW_CARD_SQL = `(CASE s.payment
    WHEN 'card'  THEN ${ROW_VALUE_SQL}
    WHEN 'split' THEN ${ROW_VALUE_SQL} - ${ROW_CASH_SQL}
    ELSE 0 END)`;

const shapeSale = (r) => {
  const units = -r.qty_change;                 // sale: +n · return: -n
  const price = Number(r.price);
  // Fall back to the ticket price when the column is not selected, so a query
  // that does not ask for the net still reports the sale rather than nothing.
  const netPrice = r.net_price === undefined || r.net_price === null
    ? price
    : Number(r.net_price);
  return {
    id: r.id,
    type: r.type,
    occurredAt: r.occurred_at,
    sku: r.sku,
    itemName: r.item_name,
    color: r.color || '',
    size: r.size || '',
    category: r.category || '',
    fabric: r.fabric || '',
    units,
    // price is the ticket price, netPrice is what was charged after the
    // discount. Both, because the row shows the first struck through and the
    // second beside it, and a screen given only the total cannot do that.
    price,
    discountPct: Number(r.discount_pct) || 0,
    netPrice,
    // The item this row points at, and whether the price above was agreed on
    // the sale or just read off the shelf — the correction screen needs both.
    itemId: r.item_id,
    unitPrice: r.unit_price === null || r.unit_price === undefined ? null : Number(r.unit_price),
    value: units * netPrice,
    margin: units * (netPrice - Number(r.cost)),
    staffId: r.staff_id,
    staffName: r.staff_name,
    reason: r.reason || '',
    payment: r.payment || '',
    // A line out of the shop's own book, not something this app watched
    // happen. It has no movement behind it, so there is nothing to correct.
    fromBook: Boolean(r.from_book),
    // Only a part-cash row has one. Null everywhere else, so a screen that
    // reads it cannot mistake "paid entirely in cash" for "nothing in cash".
    cashAmount: r.cash_amount === null || r.cash_amount === undefined ? null : Number(r.cash_amount),
    bank: r.bank || '',
    shopId: r.shop_id,
    shopName: r.shop_name || '',
  };
};

// A shaped sale, told apart into drawer and machine. The same arithmetic as
// CASH_TAKEN_SQL, for the places that already hold the rows in memory: a
// part-cash row carries its cash half and the card takes the rest, capped so
// the two always add back up to what the row is worth.
const splitOf = (r) => {
  if (r.payment === 'cash') return { cash: r.value, card: 0 };
  if (r.payment === 'card') return { cash: 0, card: r.value };
  if (r.payment !== 'split') return { cash: 0, card: 0 };
  const cash = Math.sign(r.value) * Math.min(Number(r.cashAmount) || 0, Math.abs(r.value));
  return { cash, card: r.value - cash };
};

// Today's till roll. Staff can see this — they need it to balance the drawer
// at close, and they watched every one of these prices go by anyway.
app.get('/api/sales/today', auth, async (req, res) => {
  try {
    const hours = Math.min(Math.max(parseInt(req.query.hours, 10) || 24, 1), 72);
    const params = [req.user.businessId, String(hours)];
    const shopIds = await scopeShopIds(req);
    let scope = '';
    if (shopIds) {
      params.push(shopIds);
      scope = ` AND m.shop_id = ANY($${params.length}::int[])`;
    }
    const { rows } = await pool.query(
      `${SALE_SELECT}
       WHERE sh.business_id = $1 AND ${SALE_TYPES_SQL}
         AND m.occurred_at >= NOW() - ($2 || ' hours')::interval${scope}
       ORDER BY m.occurred_at DESC, m.id DESC`,
      params
    );
    const items = rows.map(shapeSale);
    res.json({
      hours,
      items,
      totals: {
        units: items.reduce((n, i) => n + i.units, 0),
        revenue: items.reduce((n, i) => n + i.value, 0),
        margin: items.reduce((n, i) => n + i.margin, 0),
        transactions: items.length,
        // What should be in the drawer at close, and what should have gone
        // through the machine. Part-cash sales land in both. Anything sold
        // without a method recorded is in the revenue above but in neither
        // of these, which is the honest place for it.
        cash: items.reduce((n, i) => n + splitOf(i).cash, 0),
        card: items.reduce((n, i) => n + splitOf(i).card, 0),
      },
    });
  } catch (err) {
    logger.error('sales.today.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Two years rolling. Anything older is outside the window the business reads
// and is left in the table rather than served.
const HISTORY_MONTHS = 24;

// Every sales-shaped query goes through here, and the shop restriction is
// applied inside it rather than by each caller. Adding it at six call sites
// would mean one of them eventually forgets, and a forgotten scope silently
// mixes Atriq's takings into Gold Dust's report — the kind of wrong number
// nobody notices until it is used to pay someone.
// The shop's own timezone. Bali runs eight hours ahead of UTC, so a sale at
// seven in the evening is already tomorrow by UTC — group or filter on that
// and a normal trading evening lands on the wrong day, every day.
const SHOP_TZ = process.env.SHOP_TZ || 'Asia/Makassar';
const LOCAL_AT_SQL = `(m.occurred_at AT TIME ZONE '${SHOP_TZ.replace(/'/g, "''")}')`;

// Weeks are counted inside the month rather than as ISO weeks. An ISO week
// runs across the end of a month, so a month and a week chosen together would
// pull in days belonging to the month that was not picked.
const WEEK_OF_MONTH_SQL = `LEAST(5, FLOOR((EXTRACT(DAY FROM local_at) - 1) / 7) + 1)::int`;
const WEEK_OF_SQL = WEEK_OF_MONTH_SQL.replace('local_at', LOCAL_AT_SQL);

// The same two expressions over the combined rows, where the movement
// aliases are gone. They live here, below SHOP_TZ and the week rule they
// are built from: declared above them they read fine and crash at boot,
// which is exactly what happened.
const ROW_LOCAL_AT_SQL = `(s.occurred_at AT TIME ZONE '${SHOP_TZ.replace(/'/g, "''")}')`;
const ROW_WEEK_OF_SQL = WEEK_OF_MONTH_SQL.replace('local_at', ROW_LOCAL_AT_SQL);

// Year, month, week and day are four independent filters, not four steps.
// Any of them can be set without the others: a day on its own means that date
// in every month, a month on its own means that month in every year. Asking
// for the 12th of every month is a real question, and making someone walk a
// tree to reach it is making them work for the software.
const PERIOD_PARTS = [
  ['year',  (v) => v >= 2000 && v <= 2100, `EXTRACT(YEAR FROM ${LOCAL_AT_SQL})`],
  ['month', (v) => v >= 1 && v <= 12,      `EXTRACT(MONTH FROM ${LOCAL_AT_SQL})`],
  ['week',  (v) => v >= 1 && v <= 5,       WEEK_OF_SQL],
  ['day',   (v) => v >= 1 && v <= 31,      `EXTRACT(DAY FROM ${LOCAL_AT_SQL})`],
];

// The same questions asked of the book, whose rows carry their own date,
// code and colour rather than a movement's. Only the filters it can answer
// honestly are applied: a ledger line records no salesperson, so asking for
// one person's sales drops the book entirely rather than pretending.
const LEDGER_PARTS = [
  ['year',  (v) => v >= 2000 && v <= 2100, `EXTRACT(YEAR FROM i.sold_on)`],
  ['month', (v) => v >= 1 && v <= 12,      `EXTRACT(MONTH FROM i.sold_on)`],
  ['week',  (v) => v >= 1 && v <= 5,       `LEAST(5, FLOOR((EXTRACT(DAY FROM i.sold_on) - 1) / 7) + 1)::int`],
  ['day',   (v) => v >= 1 && v <= 31,      `EXTRACT(DAY FROM i.sold_on)`],
];

// What the shelf calls this code, for a filter asked of a book line.
//
// The books were written against the catalogue of their day: FL-1032 is
// "RAYON LINEN / BULU KUDA LINEN" in the book and "BULU KUDA RAYON LINEN /
// NATURAL" on today's shelf. Filtering the book by its own words therefore
// threw away every line of its history the moment a fabric was picked, and
// a garment with two years of sales came back showing one — the one sale
// the app itself had rung up.
//
// So a filter asks the shelf, by code, exactly as the sales log does when
// it decides what to call a line, and only falls back to the book's own
// word for a code no shop carries any more.
const SHELF_FACET = (col) => `COALESCE(NULLIF((
    SELECT si.${col} FROM stock_items si
      JOIN shops sh2 ON sh2.id = si.shop_id
     WHERE sh2.business_id = sh.business_id AND UPPER(si.sku) = i.sku
     ORDER BY (si.shop_id = i.shop_id) DESC, si.id
     LIMIT 1
  ), '')`;

async function ledgerFilter(req, startParamIndex, skip) {
  const params = [];
  let where = '';
  const push = (v) => { params.push(v); return startParamIndex + params.length - 1; };

  if (Number.isInteger(parseInt(req.query.staffId, 10))) return { where: ' AND FALSE', params };

  const shopIds = await scopeShopIds(req);
  if (shopIds) where += ` AND i.shop_id = ANY($${push(shopIds)}::int[])`;
  if (req.query.from) where += ` AND i.sold_on >= $${push(new Date(req.query.from))}`;
  if (req.query.to) where += ` AND i.sold_on <= $${push(new Date(req.query.to))}`;
  if (req.query.color) where += ` AND ${SHELF_FACET('color')}, i.color) = $${push(req.query.color)}`;
  if (req.query.fabric) where += ` AND ${SHELF_FACET('fabric')}, i.fabric) = $${push(req.query.fabric)}`;
  if (req.query.size) where += ` AND ${SHELF_FACET('size')}, i.size) = $${push(req.query.size)}`;
  if (req.query.style) where += ` AND ${SHELF_FACET('category')}, i.style) = $${push(req.query.style)}`;
  if (req.query.sku) where += ` AND i.sku ILIKE $${push(req.query.sku)}`;
  const q = String(req.query.q || '').trim();
  if (q) {
    const n = push('%' + q + '%');
    where += ` AND (i.sku ILIKE $${n} OR i.name ILIKE $${n} OR i.color ILIKE $${n})`;
  }
  for (const [name, valid, expr] of LEDGER_PARTS) {
    // `skip` lets a facet count leave its own part out, so the list of
    // months still shows every month once one of them is chosen.
    if (name === skip) continue;
    const n = parseInt(req.query[name], 10);
    if (!Number.isInteger(n) || !valid(n)) continue;
    where += ` AND ${expr} = $${push(n)}`;
  }
  return { where, params };
}

async function salesFilter(req, startParamIndex, skip) {
  const params = [];
  let where = '';
  const push = (v) => { params.push(v); return startParamIndex + params.length - 1; };

  const shopIds = await scopeShopIds(req);
  if (shopIds) where += ` AND m.shop_id = ANY($${push(shopIds)}::int[])`;

  if (req.query.from) where += ` AND m.occurred_at >= $${push(new Date(req.query.from))}`;
  if (req.query.to) {
    // An end date means the end of that day, not midnight at its start.
    const to = new Date(req.query.to);
    to.setUTCHours(23, 59, 59, 999);
    where += ` AND m.occurred_at <= $${push(to)}`;
  }
  const staffId = parseInt(req.query.staffId, 10);
  if (Number.isInteger(staffId)) where += ` AND m.staff_id = $${push(staffId)}`;
  // The same four the stock list filters by, asked of the garment a sale
  // points at. Exact rather than fuzzy: they come from the dropdowns, which
  // are built from the values that actually exist.
  if (req.query.color) where += ` AND si.color = $${push(req.query.color)}`;
  if (req.query.fabric) where += ` AND si.fabric = $${push(req.query.fabric)}`;
  if (req.query.size) where += ` AND si.size = $${push(req.query.size)}`;
  if (req.query.style) where += ` AND si.category = $${push(req.query.style)}`;
  if (req.query.sku) where += ` AND si.sku ILIKE $${push(req.query.sku)}`;
  const q = String(req.query.q || '').trim();
  if (q) {
    const i = push('%' + q + '%');
    where += ` AND (si.sku ILIKE $${i} OR si.name ILIKE $${i} OR si.color ILIKE $${i} OR m.staff_name ILIKE $${i})`;
  }

  // The period parts. `skip` lets a facet count leave its own part out, so
  // the list of months still shows every month once one of them is chosen.
  const period = {};
  for (const [name, valid, expr] of PERIOD_PARTS) {
    if (name === skip) continue;
    const n = parseInt(req.query[name], 10);
    if (!Number.isInteger(n) || !valid(n)) continue;
    period[name] = n;
    where += ` AND ${expr} = $${push(n)}`;
  }

  return { where, params, shopIds, period };
}

app.get('/api/sales/history', auth, async (req, res) => {
  try {
    const { where, params } = await salesFilter(req, 3);
    const all = [req.user.businessId, String(HISTORY_MONTHS), ...params];
    const windowSql = `sh.business_id = $1 AND ${SALE_TYPES_SQL}
      AND m.occurred_at >= NOW() - ($2 || ' months')::interval ${where}`;

    const limit = Math.min(parseInt(req.query.limit, 10) || 100, 1000);
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);

    // Newest first is the default and the right one nearly always. Sorting by
    // fabric answers a different question — what has the linen been doing —
    // and within a fabric the rows stay newest first, so it reads as a set of
    // small histories rather than one shuffled list.
    // Ordered on the output columns, because by this point the rows are
    // two sources put together and the table aliases are gone.
    const SALE_ORDERS = {
      recent: 's.occurred_at DESC, s.id DESC',
      oldest: 's.occurred_at ASC, s.id ASC',
      // By garment, for reading down a list looking for one thing rather
      // than for what happened lately.
      name: 's.item_name ASC, s.occurred_at DESC',
      fabric: "NULLIF(s.fabric,'') ASC NULLS LAST, s.occurred_at DESC, s.id DESC",
    };
    const orderBy = SALE_ORDERS[req.query.sort] || SALE_ORDERS.recent;

    // The log is what sold, and the shop's own book is part of that. The
    // two are put together here rather than in a view, so the movements
    // half stays exactly the query it always was.
    const ledger = await ledgerFilter(req, all.length + 1);
    // One person's sales, for the Staff tab. Matched on the name the way the
    // Staff totals are — ignoring case and spaces — so the rows listed here
    // are exactly the ones counted in that person's total, book included.
    const seller = String(req.query.seller || '').trim().toLowerCase();
    const sellerAt = all.length + ledger.params.length + 1;
    const sellerSql = seller
      ? ` WHERE (CASE WHEN x.staff_name IN ('', '(not recorded)') THEN ''
                      ELSE LOWER(TRIM(x.staff_name)) END) = $${sellerAt}`
      : '';
    const both = `(SELECT x.* FROM (
      ${SALE_SELECT} WHERE ${windowSql}
      UNION ALL
      ${LEDGER_SELECT} WHERE sh.business_id = $1
        AND i.sold_on >= (NOW() - ($2 || ' months')::interval)::date${ledger.where}
    ) x${sellerSql}) s`;
    const bothParams = [...all, ...ledger.params, ...(seller ? [seller] : [])];

    const { rows } = await pool.query(
      `SELECT * FROM ${both} ORDER BY ${orderBy} LIMIT ${limit} OFFSET ${offset}`,
      bothParams
    );
    const { rows: agg } = await pool.query(
      `SELECT COUNT(*)::int AS n,
              COALESCE(SUM(${ROW_UNITS_SQL}),0)::int AS units,
              COALESCE(SUM(${ROW_VALUE_SQL}),0)::numeric AS revenue,
              COALESCE(SUM(${ROW_CASH_SQL}),0)::numeric AS cash,
              COALESCE(SUM(${ROW_CARD_SQL}),0)::numeric AS card
       FROM ${both}`,
      bothParams
    );
    // The card half, per bank. Card sales nobody named a bank on are
    // gathered under one unnamed row rather than hidden, so the banks and
    // that row always come to the card total beside them.
    const { rows: banks } = await pool.query(
      `SELECT COALESCE(NULLIF(s.bank,''), '') AS bank,
              COALESCE(SUM(${ROW_CARD_SQL}),0)::numeric AS amount
         FROM ${both}
        GROUP BY 1 HAVING COALESCE(SUM(${ROW_CARD_SQL}),0) <> 0
        ORDER BY 2 DESC`,
      bothParams
    );
    res.json({
      total: agg[0].n, limit, offset, windowMonths: HISTORY_MONTHS,
      totals: {
        units: agg[0].units, revenue: Number(agg[0].revenue),
        // What of it came in each way, so a day on screen can be counted
        // against the drawer without exporting it first — and, for the card
        // half, which machine it went through, because each bank settles
        // separately and is reconciled against its own statement.
        cash: Number(agg[0].cash), card: Number(agg[0].card),
        byBank: banks.map(b => ({ bank: b.bank, amount: Number(b.amount) })),
      },
      items: rows.map(shapeSale),
    });
  } catch (err) {
    logger.error('sales.history.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  }
});


// Gives Office its catalogue and its opening counts.
//
// Office starts with the same catalogue as Rose Gold, then the counts from
// the sheet's STOCK OFFICE column are applied on top. Taking the product
// details from a shop that already has them beats transcribing 1,100 rows a
// second time, and it guarantees the two shops describe the same garment the
// same way.
//
// Only ever into an empty shop. Anything else would undo a month's selling on
// the next deploy: these counts are an opening balance, not the truth about
// what is on the rail today.
// Puts the real material into the fabric block.
//
// The per-shop stock sheets carry no fabric column, so the importer had been
// putting the STYLE name there instead. The shop browses by fabric first, so
// the "all fabrics" list was offering "AGUSTINE DRESS LONG" where it should
// have offered "RAYON VOIL" — which is what the owner reported.
//
// Only two kinds of row are touched: one whose fabric is empty, and one whose
// fabric is character-for-character its own style. Both are the signature of
// the bug. Anything else is a value somebody chose, and it is left alone —
// this runs on every boot, and a boot must not undo an edit.
async function backfillFabrics() {
  try {
    const map = require('./fabrics.js');
    const codes = Object.keys(map);
    const { rows } = await pool.query(
      `UPDATE stock_items si
          SET fabric = v.fabric, updated_at = NOW()
         FROM (SELECT UNNEST($1::text[]) AS sku, UNNEST($2::text[]) AS fabric) v
        WHERE UPPER(si.sku) = UPPER(v.sku)
          AND si.fabric IS DISTINCT FROM v.fabric
          AND (COALESCE(si.fabric,'') = '' OR si.fabric = si.category)
        RETURNING si.id`,
      [codes, codes.map(c => map[c])]
    );
    if (rows.length) logger.warn('fabric.backfill.done', { rows: rows.length, codes: codes.length });
  } catch (err) {
    logger.error('fabric.backfill.error', { err: err.message });
  }
}

// Takes the workbook's sales history back out.
//
// Four rounds of monthly figures were loaded from the hand-kept sheet over
// the months, each entry marked in its note so it could be told from a sale
// rung up in the app. The owner has asked for all of it to go: the app is to
// count what it has actually seen sold. This removes exactly those marked
// entries and nothing else — sales entered by hand carry no such note and
// stay, and no quantity is touched, because the history never changed a
// count on the way in and so changes none on the way out. The stock itself,
// including the rows the import created, is left alone.
//
// Runs on every boot. After the first time there is nothing left to find,
// so it costs one index lookup.
async function removeSheetSalesHistory() {
  try {
    const { rowCount } = await pool.query(
      `DELETE FROM stock_movements WHERE note = ANY($1::text[])`, [SALES_IMPORT_NOTES]
    );
    if (rowCount) logger.warn('sales.sheet.removed', { entries: rowCount });
  } catch (err) {
    logger.error('sales.sheet.remove.error', { err: err.message });
  }
}

// The shelves, as the workbook counts them.
//
// This is the shop's own count, and it wins: when the file changes, every
// code in it is written onto the shelves — the figure, the price and the
// description — and codes the workbook no longer lists are cleared off.
//
// What it will not do is lose history. A code with movements against it, a
// tick on a stock check or a line on a transfer is never deleted, because
// deleting it would take those records with it; it is set to nothing and
// left on the list instead, which is what a garment the shop no longer
// carries should look like anyway.
//
// It runs once per version of the file. The file's name ends in a
// fingerprint of its own rows, so a corrected workbook is a name the app
// has not seen and is loaded; a boot with the same file does nothing.
//
// Codes counted at zero are loaded too. A garment with none left is still a
// garment the shop sells: it belongs on the list so it can be found,
// reordered, and so its sales history has something to hang on.
async function seedOpeningStock() {
  const client = await pool.connect();
  try {
    const { rows, source } = require('./opening-stock.js');
    await client.query(`CREATE TABLE IF NOT EXISTS seed_marks (
      key TEXT PRIMARY KEY, done_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
    const { rows: seen } = await client.query(`SELECT 1 FROM seed_marks WHERE key = $1`, [source]);
    if (seen.length) return;

    const { rows: shops } = await client.query(
      `SELECT id, code FROM shops WHERE code = ANY($1::text[])
         AND business_id = (SELECT MIN(id) FROM businesses)`,
      [['OF', 'GD', 'RG']]
    );
    if (!shops.length) return;
    const COLUMN = { OF: 7, GD: 8, RG: 9 };

    let written = 0;
    let pieces = 0;
    let retired = 0;
    let kept = 0;
    await client.query('BEGIN');
    for (const shop of shops) {
      const at = COLUMN[shop.code];
      if (at === undefined) continue;
      const col = { sku: [], name: [], style: [], fabric: [], color: [], size: [], price: [], qty: [] };
      for (const r of rows) {
        col.sku.push(String(r[0]).toUpperCase()); col.name.push(r[1]); col.style.push(r[2]);
        col.fabric.push(r[3]); col.color.push(r[4]); col.size.push(r[5]);
        col.price.push(r[6]); col.qty.push(r[at]);
      }
      // The workbook's figure is the figure. Anything the shop set in the
      // app is a count of the same shelf, and the workbook is the one that
      // has just been corrected.
      await client.query(
        `INSERT INTO stock_items
           (shop_id, sku, name, category, fabric, color, size, price, qty,
            print, brand, threshold, supplier, notes, image_url, cost, position)
         SELECT $1, UNNEST($2::text[]), UNNEST($3::text[]), UNNEST($4::text[]),
                UNNEST($5::text[]), UNNEST($6::text[]), UNNEST($7::text[]),
                UNNEST($8::numeric[]), UNNEST($9::int[]),
                '', '', 0, '', '', '', 0, 0
         ON CONFLICT (shop_id, UPPER(sku)) WHERE COALESCE(sku,'') <> ''
         DO UPDATE SET name = EXCLUDED.name, category = EXCLUDED.category,
                       fabric = EXCLUDED.fabric, color = EXCLUDED.color,
                       size = EXCLUDED.size, price = EXCLUDED.price,
                       qty = EXCLUDED.qty`,
        [shop.id, col.sku, col.name, col.style, col.fabric, col.color, col.size, col.price, col.qty]
      );
      written += col.sku.length;
      pieces += col.qty.reduce((n, q) => n + q, 0);

      // Codes the workbook no longer lists. The ones nothing points at go;
      // the ones with history behind them stay on the list at nothing.
      const gone = await client.query(
        `WITH stale AS (
           SELECT si.id,
                  EXISTS (SELECT 1 FROM stock_movements m WHERE m.item_id = si.id)
               OR EXISTS (SELECT 1 FROM stock_check_marks c WHERE c.item_id = si.id)
               OR EXISTS (SELECT 1 FROM stock_transfer_lines l WHERE l.item_id = si.id) AS has_history
             FROM stock_items si
            WHERE si.shop_id = $1 AND UPPER(COALESCE(si.sku,'')) <> ALL($2::text[])
         ),
         emptied AS (
           UPDATE stock_items SET qty = 0
            WHERE id IN (SELECT id FROM stale WHERE has_history) AND qty <> 0
           RETURNING 1
         ),
         dropped AS (
           DELETE FROM stock_items WHERE id IN (SELECT id FROM stale WHERE NOT has_history)
           RETURNING 1
         )
         SELECT (SELECT COUNT(*)::int FROM dropped) AS dropped,
                (SELECT COUNT(*)::int FROM stale WHERE has_history) AS kept`,
        [shop.id, col.sku]
      );
      retired += gone.rows[0].dropped;
      kept += gone.rows[0].kept;
    }
    await client.query(`INSERT INTO seed_marks (key) VALUES ($1) ON CONFLICT DO NOTHING`, [source]);
    await client.query('COMMIT');
    logger.warn('stock.shelves.loaded', { source, items: written, pieces, retired, keptWithHistory: kept });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch {}
    logger.error('stock.opening.error', { err: err.message });
  } finally {
    client.release();
  }
}

// The shops' own sales books. Each is loaded once, under its own name,
// into the shop whose book it is. Replacing one means pointing it at a
// newer file: the rows carry a new source name, the copy they supersede is
// swept out first, and nothing else has to be remembered.
// The sweep below keeps exactly the books named here: a book not listed is
// a book whose rows are deleted on the next boot, and a book listed under a
// new name replaces the copy it supersedes. That is the whole mechanism for
// swapping one in or out.
const IMPORTED_BOOKS = [
  { shop: 'GD', file: './goldust-history.js' },
  { shop: 'RG', file: './rosegold-history.js' },
];

async function seedImportedSales() {
  // The table holds exactly the books in the list above and nothing else.
  // Two copies of one book would double every figure that reads it.
  try {
    const wanted = IMPORTED_BOOKS.map(b => require(b.file).source);
    const { rowCount } = await pool.query(
      `DELETE FROM imported_sales WHERE source <> ALL($1::text[])`, [wanted]
    );
    if (rowCount) logger.warn('ledger.superseded', { removed: rowCount, keeping: wanted });
  } catch (err) {
    logger.error('ledger.sweep.error', { err: err.message });
    return;     // Better no load at all than a second copy on top of the first.
  }
  for (const book of IMPORTED_BOOKS) {
    await seedOneBook(book);
  }
}

// A book line whose code the cosmetics business stocks moves to the cosmetics
// shop with the same shop key (Goldust's accessories to Goldust Cosmetics).
// Decided by the cosmetics stock list itself rather than a list kept here, so
// an accessory added later is picked up on the next boot. Safe to run every
// boot: once moved, there is nothing left to match.
// One-time, at the owner's request: a shop called Sunday in the clothing
// business. No key, so it is reached with the manager code until a key is
// given in Settings. Marked in seed_marks so it runs on one boot only, which
// means the shop can be renamed or deleted afterwards without coming back.
async function addSundayShop() {
  const { rowCount: due } = await pool.query(
    `INSERT INTO seed_marks (key) VALUES ('shop-sunday') ON CONFLICT DO NOTHING`
  );
  if (!due) return;
  try {
    const { rows: [biz] } = await pool.query(
      `SELECT id FROM businesses WHERE kind = 'clothing' ORDER BY id ASC LIMIT 1`);
    if (!biz) { logger.warn('migration.sunday.no_business'); return; }
    const { rowCount: has } = await pool.query(
      `SELECT 1 FROM shops WHERE business_id = $1 AND LOWER(name) = 'sunday'`, [biz.id]);
    if (has) return;
    await pool.query(
      `INSERT INTO shops (business_id, name, address, code) VALUES ($1,'Sunday','',NULL)`, [biz.id]);
    logger.warn('migration.sunday.created', { businessId: biz.id });
  } catch (err) {
    await pool.query(`DELETE FROM seed_marks WHERE key = 'shop-sunday'`).catch(() => {});
    logger.error('migration.sunday.error', { err: err.message });
  }
}

// One-time, at the owner's request: Sunday gets the key SU, which is what
// SHOP_CODE_SU on the server opens. The code itself lives only in that
// environment variable, never here. Marked in seed_marks so it runs on one
// boot only, which means the key can be changed in Settings afterwards.
async function keySundayShop() {
  const { rowCount: due } = await pool.query(
    `INSERT INTO seed_marks (key) VALUES ('shop-sunday-key') ON CONFLICT DO NOTHING`
  );
  if (!due) return;
  try {
    const { rowCount } = await pool.query(
      `UPDATE shops s SET code = 'SU'
         FROM businesses b
        WHERE b.id = s.business_id AND b.kind = 'clothing'
          AND LOWER(s.name) = 'sunday' AND s.code IS NULL
          AND NOT EXISTS (SELECT 1 FROM shops x WHERE x.business_id = s.business_id AND x.code = 'SU')`);
    logger.warn('migration.sunday.keyed', { rows: rowCount });
  } catch (err) {
    await pool.query(`DELETE FROM seed_marks WHERE key = 'shop-sunday-key'`).catch(() => {});
    logger.error('migration.sunday.key.error', { err: err.message });
  }
}

// One-time, at the owner's request: every cosmetics piece held at Office goes
// to Goldust. A straight move, written the way a completed transfer writes it
// (out at Office, in at Goldust, both in the movement log) but without the
// list-and-tick step. Marked in seed_marks so it runs on one boot only.
async function moveOfficeCosmeticsToGoldust() {
  const { rowCount: due } = await pool.query(
    `INSERT INTO seed_marks (key) VALUES ('cosmetics-office-to-goldust') ON CONFLICT DO NOTHING`
  );
  if (!due) return;
  const client = await pool.connect();
  try {
    const { rows: [from] } = await client.query(
      `SELECT s.id FROM shops s JOIN businesses b ON b.id = s.business_id
        WHERE b.kind = 'cosmetics' AND LOWER(s.name) = 'office' LIMIT 1`);
    const { rows: [to] } = await client.query(
      `SELECT s.id FROM shops s JOIN businesses b ON b.id = s.business_id
        WHERE b.kind = 'cosmetics' AND LOWER(s.name) = 'goldust' LIMIT 1`);
    if (!from || !to) { logger.warn('migration.cosmetics_move.no_shops'); return; }
    await client.query('BEGIN');
    const { rows: lines } = await client.query(
      `SELECT * FROM stock_items WHERE shop_id = $1 AND qty > 0 FOR UPDATE`, [from.id]);
    let pieces = 0;
    for (const l of lines) {
      await client.query('UPDATE stock_items SET qty = 0, updated_at = NOW() WHERE id = $1', [l.id]);
      await client.query(
        `INSERT INTO stock_movements (item_id, shop_id, user_id, type, qty_change, qty_after, occurred_at, note)
         VALUES ($1,$2,NULL,'transfer-out',$3,0,NOW(),'to Goldust')`, [l.id, from.id, -l.qty]);
      const { rows: [dest] } = await client.query(
        `SELECT id, qty FROM stock_items WHERE shop_id = $1 AND UPPER(sku) = UPPER($2) LIMIT 1`,
        [to.id, l.sku]);
      let destId, after;
      if (dest) {
        destId = dest.id; after = dest.qty + l.qty;
        await client.query('UPDATE stock_items SET qty = $1, updated_at = NOW() WHERE id = $2', [after, destId]);
      } else {
        after = l.qty;
        const { rows: [made] } = await client.query(
          `INSERT INTO stock_items
             (shop_id, name, category, fabric, print, size, color, sku, brand,
              qty, threshold, supplier, notes, position, image_url, price, cost)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,
                   (SELECT COALESCE(MAX(position), -1) + 1 FROM stock_items WHERE shop_id = $1),
                   $14,$15,$16) RETURNING id`,
          [to.id, l.name, l.category, l.fabric, l.print, l.size, l.color, l.sku, l.brand,
           l.qty, l.threshold, l.supplier, l.notes, l.image_url, l.price, l.cost]);
        destId = made.id;
      }
      await client.query(
        `INSERT INTO stock_movements (item_id, shop_id, user_id, type, qty_change, qty_after, occurred_at, note)
         VALUES ($1,$2,NULL,'transfer-in',$3,$4,NOW(),'from Office')`, [destId, to.id, l.qty, after]);
      pieces += l.qty;
    }
    await client.query('COMMIT');
    logger.warn('migration.cosmetics_move', { lines: lines.length, pieces });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    await pool.query(`DELETE FROM seed_marks WHERE key = 'cosmetics-office-to-goldust'`).catch(() => {});
    logger.error('migration.cosmetics_move.error', { err: err.message });
  } finally {
    client.release();
  }
}

async function moveAccessorySales() {
  try {
    const { rowCount } = await pool.query(
      `UPDATE imported_sales i SET shop_id = cos.id
         FROM shops s
         JOIN businesses cl ON cl.id = s.business_id AND cl.kind = 'clothing'
         JOIN businesses cb ON cb.kind = 'cosmetics'
         JOIN shops cos ON cos.business_id = cb.id AND cos.code = s.code
        WHERE s.id = i.shop_id
          AND EXISTS (
            SELECT 1 FROM stock_items si JOIN shops ss ON ss.id = si.shop_id
             WHERE ss.business_id = cb.id AND UPPER(si.sku) = UPPER(i.sku))`
    );
    if (rowCount) logger.warn('ledger.accessories_moved', { lines: rowCount });
  } catch (err) {
    logger.error('ledger.accessories.error', { err: err.message });
  }
}

async function seedOneBook({ shop, file }) {
  const client = await pool.connect();
  try {
    const { rows: shops } = await client.query(
      `SELECT id FROM shops WHERE code = $1
         AND business_id = (SELECT MIN(id) FROM businesses)
       ORDER BY id ASC LIMIT 1`, [shop]
    );
    if (!shops.length) {
      logger.warn('ledger.seed.skipped', { why: 'that shop does not exist yet', shop });
      return;
    }
    const shopId = shops[0].id;
    const { source, rows } = require(file);
    const { rows: already } = await client.query(
      `SELECT 1 FROM imported_sales WHERE source = $1 LIMIT 1`, [source]
    );
    if (already.length) return;

    const col = { sku: [], name: [], style: [], fabric: [], color: [], size: [],
                  on: [], units: [], value: [], cash: [], card: [], bank: [], staff: [] };
    for (const [sku, name, style, fabric, color, size, on, units, value, cash, card, bank, staff] of rows) {
      col.sku.push(sku.toUpperCase());
      col.name.push(name);
      col.style.push(style);
      col.fabric.push(fabric);
      col.color.push(color);
      col.size.push(size);
      col.on.push(on);
      col.units.push(units);
      col.value.push(value);
      col.cash.push(cash);
      col.card.push(card);
      col.bank.push(bank || '');
      col.staff.push(staff || '');
    }
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO imported_sales
         (shop_id, source, sku, name, style, fabric, color, size, sold_on, units, value, cash, card, bank, staff)
       SELECT $1, $2, UNNEST($3::text[]), UNNEST($4::text[]), UNNEST($5::text[]),
              UNNEST($6::text[]), UNNEST($7::text[]), UNNEST($8::text[]),
              UNNEST($9::date[]), UNNEST($10::int[]),
              UNNEST($11::numeric[]), UNNEST($12::numeric[]), UNNEST($13::numeric[]),
              UNNEST($14::text[]), UNNEST($15::text[])`,
      [shopId, source, col.sku, col.name, col.style, col.fabric, col.color, col.size,
       col.on, col.units, col.value, col.cash, col.card, col.bank, col.staff]
    );
    await client.query('COMMIT');
    logger.warn('ledger.seed.done', {
      source, shop, lines: rows.length,
      pieces: col.units.reduce((n, q) => n + q, 0),
    });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch {}
    logger.error('ledger.seed.error', { err: err.message, shop });
  } finally {
    client.release();
  }
}

// Everything out, once.
//
// The app had been filled four times over from copies of the shops' books,
// and corrected by hand on top of that, until nobody could say which figure
// came from where. The owner's decision is to start from nothing and let
// the app record only what it is told from now on.
//
// This runs once and then never again: the marker it leaves in the audit
// log is what says so, and the audit log is the one thing not cleared,
// because "where did everything go" must always have an answer.
//
// It is deliberately not a migration that could run twice. A second run
// after a month of real trading would be a catastrophe, so the guard is
// checked first and the whole thing is one transaction.
const FRESH_START = 'fresh start 2026-11-06';

async function startFresh() {
  const client = await pool.connect();
  try {
    const { rows: done } = await client.query(
      `SELECT 1 FROM audit_log WHERE action = 'reset' AND summary LIKE $1 LIMIT 1`,
      ['%' + FRESH_START + '%']
    );
    if (done.length) return;

    const { rows: biz } = await client.query('SELECT id FROM businesses ORDER BY id ASC LIMIT 1');
    if (!biz.length) return;
    const businessId = biz[0].id;

    await client.query('BEGIN');
    const shops = `(SELECT id FROM shops WHERE business_id = $1)`;
    const count = async (sql) => Number((await client.query(sql, [businessId])).rows[0].n);
    const before = {
      items: await count(`SELECT COUNT(*)::int AS n FROM stock_items WHERE shop_id IN ${shops}`),
      movements: await count(`SELECT COUNT(*)::int AS n FROM stock_movements WHERE shop_id IN ${shops}`),
      imported: await count(`SELECT COUNT(*)::int AS n FROM imported_sales WHERE shop_id IN ${shops}`),
      transfers: await count(`SELECT COUNT(*)::int AS n FROM stock_transfers WHERE business_id = $1`),
    };

    // Children before parents, so nothing is left pointing at a row that
    // has gone. Most of these would cascade, but a delete that states its
    // own order can be read and checked.
    await client.query(
      `DELETE FROM stock_transfer_lines WHERE transfer_id IN
         (SELECT id FROM stock_transfers WHERE business_id = $1)`, [businessId]);
    await client.query(`DELETE FROM stock_transfers WHERE business_id = $1`, [businessId]);
    await client.query(`DELETE FROM stock_check_marks WHERE shop_id IN ${shops}`, [businessId]);
    await client.query(`DELETE FROM stock_check_rounds WHERE shop_id IN ${shops}`, [businessId]);
    await client.query(`DELETE FROM imported_sales WHERE shop_id IN ${shops}`, [businessId]);
    await client.query(`DELETE FROM stock_movements WHERE shop_id IN ${shops}`, [businessId]);
    await client.query(`DELETE FROM stock_items WHERE shop_id IN ${shops}`, [businessId]);
    await client.query(`DELETE FROM item_groups WHERE shop_id IN ${shops}`, [businessId]);

    // Atriq closes with it. The shop row goes last, once nothing points at
    // it, and the WANTED list above no longer recreates it.
    const { rowCount: closed } = await client.query(
      `DELETE FROM shops WHERE business_id = $1 AND (code = 'AT' OR name ILIKE 'atriq')`,
      [businessId]
    );

    // Every audit entry points at something that no longer exists, so they
    // go too — except the one written here, which is the record of why.
    await client.query(`DELETE FROM audit_log WHERE business_id = $1`, [businessId]);
    await client.query(
      `INSERT INTO audit_log (business_id, action, entity, summary, before_val, actor_role)
       VALUES ($1, 'reset', 'everything', $2, $3, 'system')`,
      [businessId,
       `Cleared everything (${FRESH_START}): ${before.items} products, ${before.movements} movements, ` +
       `${before.imported} imported lines, ${before.transfers} transfers. ` +
       `${closed ? 'Atriq closed. ' : ''}Shops and staff kept.`,
       JSON.stringify({ ...before, atriqClosed: closed })]
    );
    await client.query('COMMIT');
    logger.warn('admin.fresh_start', { ...before, atriqClosed: closed });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch {}
    logger.error('admin.fresh_start.error', { err: err.message });
  } finally {
    client.release();
  }
}

// The markers the four sheet imports wrote into the note. They are what
// tells a workbook entry from one somebody rang up, so each must read
// exactly as it did when those entries were written — a misspelt marker
// here is history that quietly stays in the takings.
const SALES_IMPORT_NOTES = [
  'from the 2025-2026 sales sheet (month only, no day recorded)',
  'from the 2025-2026 sales sheet, 2nd import (month only, no day recorded)',
  'from the 2025-2026 sales sheet, 3rd import (month only, no day recorded)',
  'from the 2025-2026 sales sheet, 4th import (month only, no day recorded)',
];


// ── Correcting a recorded sale ───────────────────────
// A customer who swaps a garment for a different style has not returned
// anything and has not bought a second thing: the sale that was recorded was
// simply of the wrong garment. Reversing and re-entering it would leave two
// misleading rows in the history and pay commission twice, so the row is
// corrected in place.
//
// Style, colour and size are not fields on the movement — they belong to the
// stock item — so changing them means pointing the sale at a different item,
// and the stock has to follow: the garment that was wrongly sold goes back on
// the rail, and the one that actually left comes off it.
//
// Every correction is written to the audit log with the before and after,
// because a screen that can quietly rewrite last month's takings needs to
// leave a trail.
const saleEditSchema = z.object({
  itemId: z.coerce.number().int().positive().optional(),
  qty: z.coerce.number().int().min(1).max(999).optional(),
  // null clears it, putting the row back on the item's shelf price.
  unitPrice: z.coerce.number().min(0).max(1e12).nullable().optional(),
  note: z.string().trim().max(500).optional(),
  // When it actually happened. A sale rung up on the way home belongs to the
  // afternoon it was made, not to the moment somebody got round to typing it.
  occurredAt: z.coerce.date().optional(),
  // Who is making the correction, so the audit trail names a person and not
  // just "staff".
  staffId: z.coerce.number().int().positive().nullable().optional(),
  // '' clears it back to "not recorded".
  payment: z.string().trim().max(20).optional(),
  // The cash half of a part-cash sale. Ignored unless the method is 'split'.
  cashAmount: z.coerce.number().min(0).max(1e12).optional(),
  // Which bank's machine. Ignored unless a card was involved.
  bank: z.string().trim().max(20).optional(),
  discountPct: z.coerce.number().min(0).max(100).optional(),
});

// How far back a sale's time may be moved. A week covers "we forgot to ring
// it up before the weekend" without leaving last quarter's takings open to
// being rewritten.
const EDIT_WINDOW_DAYS = 7;

// A line out of the shop's own book, corrected.
//
// The sales log shows two kinds of row — movements this app recorded, and
// lines out of the book the shop kept before it. The owner corrects the one
// the same way as the other, because from the counter they are both just
// "that sale, which is wrong". They carry negative ids in the log precisely
// so the two can be told apart here.
//
// A book line moves no stock, so this is a plain edit of the record: no
// quantities to undo, nothing to put back on a shelf.
//
// One caveat worth knowing: loading a newer copy of a book replaces its
// rows, and corrections made here go with them. There is no book queued to
// be replaced, and the alternative — keeping edits against lines that may
// no longer exist in the new copy — would be worse.
async function correctBookLine(req, res, client, lineId) {
  const { rows } = await client.query(
    `SELECT i.*, sh.business_id
       FROM imported_sales i JOIN shops sh ON sh.id = i.shop_id
      WHERE i.id = $1 AND sh.business_id = $2
      FOR UPDATE OF i`,
    [lineId, req.user.businessId]
  );
  if (!rows.length) {
    await client.query('ROLLBACK');
    return res.status(404).json({ error: 'That record no longer exists' });
  }
  const line = rows[0];
  if (!shopAllowed(req, line.shop_id)) {
    await client.query('ROLLBACK');
    return denyShop(res);
  }

  const units = req.body.qty === undefined ? line.units : Math.max(1, Math.round(req.body.qty));
  const was = Number(line.units) ? Number(line.value) / Number(line.units) : 0;
  const each = req.body.unitPrice === undefined || req.body.unitPrice === null
    ? was
    : Number(req.body.unitPrice);
  const value = Math.round(each * units);

  // Pointed at a different garment: the book's own description is replaced
  // by the shelf's, because the shelf is the thing that was actually sold.
  let { sku, name, style, fabric, color, size } = line;
  if (req.body.itemId !== undefined) {
    const { rows: it } = await client.query(
      `SELECT si.* FROM stock_items si JOIN shops sh ON sh.id = si.shop_id
        WHERE si.id = $1 AND sh.business_id = $2`,
      [req.body.itemId, req.user.businessId]
    );
    if (!it.length) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'That item does not exist' });
    }
    const g = it[0];
    sku = String(g.sku || '').toUpperCase();
    name = g.name; style = g.category || ''; fabric = g.fabric || '';
    color = g.color || ''; size = g.size || '';
  }

  let soldOn = line.sold_on;
  if (req.body.occurredAt !== undefined) {
    const when = new Date(req.body.occurredAt);
    if (Number.isNaN(when.getTime())) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'That is not a date' });
    }
    soldOn = when.toISOString().slice(0, 10);
  }

  // How it was paid, in the book's own two columns.
  const method = req.body.payment === undefined
    ? (Number(line.cash) > 0 && Number(line.card) > 0 ? 'split'
      : Number(line.cash) > 0 ? 'cash' : Number(line.card) > 0 ? 'card' : '')
    : cleanPayment(req.body.payment);
  let cash = 0;
  let card = 0;
  if (method === 'cash') cash = value;
  else if (method === 'card') card = value;
  else if (method === 'split') {
    cash = Math.min(cleanMoney(req.body.cashAmount === undefined ? line.cash : req.body.cashAmount), value);
    card = value - cash;
  }
  const bank = (method === 'card' || method === 'split')
    ? (req.body.bank === undefined ? (line.bank || '') : cleanBank(req.body.bank))
    : '';

  await client.query(
    `UPDATE imported_sales
        SET sku = $1, name = $2, style = $3, fabric = $4, color = $5, size = $6,
            sold_on = $7, units = $8, value = $9, cash = $10, card = $11, bank = $12
      WHERE id = $13`,
    [sku, name, style, fabric, color, size, soldOn, units, value, cash, card, bank, lineId]
  );
  await client.query('COMMIT');
  await audit(req, {
    action: 'sale.corrected', entity: 'book line', entityId: lineId,
    summary: `${line.units} × ${line.sku} → ${units} × ${sku} @ ${Math.round(each)}`,
    before: { sku: line.sku, units: line.units, value: Number(line.value), soldOn: line.sold_on },
    after: { sku, units, value, soldOn },
  });
  // Shaped like the row the screen sent, so the list can put it straight back.
  return res.json({ ok: true, id: -lineId, fromBook: true });
}

app.patch('/api/sales/:id', auth, validate(saleEditSchema), async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const saleId = parseInt(req.params.id, 10);
    if (!Number.isInteger(saleId)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Bad sale id' });
    }
    // Negative is a line out of the shop's book, which the log numbers that
    // way on purpose.
    if (saleId < 0) return await correctBookLine(req, res, client, -saleId);

    const { rows: mv } = await client.query(
      `SELECT m.*, sh.business_id
         FROM stock_movements m
         JOIN shops sh ON sh.id = m.shop_id
        WHERE m.id = $1 AND sh.business_id = $2
        FOR UPDATE OF m`,
      [saleId, req.user.businessId]
    );
    if (!mv.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'That record no longer exists' });
    }
    const move = mv[0];
    if (!shopAllowed(req, move.shop_id)) {
      await client.query('ROLLBACK');
      return denyShop(res);
    }
    // Only the rows History actually shows. Stock-in and write-offs are a
    // different correction with different arithmetic, and quietly accepting
    // them here would corrupt stock in a way nobody would notice.
    if (move.type !== 'sale' && move.type !== 'return') {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Only a sale or a return can be corrected here' });
    }

    const oldItemId = move.item_id;
    const newItemId = req.body.itemId === undefined ? oldItemId : Number(req.body.itemId);

    // The direction is fixed by the row's type: correcting a sale can never
    // turn it into a return. That is a different event and needs its own row.
    const sign = move.qty_change < 0 ? -1 : 1;
    const oldUnits = Math.abs(move.qty_change);
    const newUnits = req.body.qty === undefined ? oldUnits : Number(req.body.qty);
    const newQtyChange = sign * newUnits;

    // A sale belongs to the shop it happened in; it cannot be moved to a
    // garment sitting in the other shop.
    const { rows: items } = await client.query(
      `SELECT id, shop_id, name, sku, qty, COALESCE(price,0) AS price
         FROM stock_items WHERE id = ANY($1::int[]) FOR UPDATE`,
      [[...new Set([oldItemId, newItemId])]]
    );
    const byId = new Map(items.map(i => [i.id, i]));
    const oldItem = byId.get(oldItemId);
    const newItem = byId.get(newItemId);
    if (!newItem) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'That item no longer exists' });
    }
    if (newItem.shop_id !== move.shop_id) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'That item belongs to a different shop' });
    }

    // Net the stock effect per item, so swapping between two sizes of the
    // same garment — or editing only the quantity — is one arithmetic pass
    // rather than two updates fighting over the same row.
    const delta = new Map();
    const bump = (id, n) => delta.set(id, (delta.get(id) || 0) + n);
    if (oldItem) bump(oldItemId, -move.qty_change);   // undo what was recorded
    bump(newItemId, newQtyChange);                    // apply what really happened

    let qtyAfter = move.qty_after;
    for (const [id, d] of delta) {
      if (d === 0) continue;
      const { rows: upd } = await client.query(
        'UPDATE stock_items SET qty = GREATEST(0, qty + $1), updated_at = NOW() WHERE id = $2 RETURNING qty',
        [d, id]
      );
      if (id === newItemId) qtyAfter = upd[0].qty;
    }
    if (!delta.get(newItemId)) {
      const { rows: cur } = await client.query('SELECT qty FROM stock_items WHERE id = $1', [newItemId]);
      qtyAfter = cur[0].qty;
    }

    const unitPrice = req.body.unitPrice === undefined ? move.unit_price : req.body.unitPrice;
    const note = req.body.note === undefined ? move.note : req.body.note;
    // A return is a refund, so it carries a method too; anything else does not.
    const payment = req.body.payment === undefined
      ? (move.payment || '')
      : cleanPayment(req.body.payment);
    const discountPct = req.body.discountPct === undefined
      ? (Number(move.discount_pct) || 0)
      : cleanDiscount(req.body.discountPct);

    // The time it happened. Bounded in both directions: nothing in the future,
    // because a sale cannot have happened yet, and nothing older than the
    // window, because that is the point at which correcting a record stops
    // being a correction.
    let occurredAt = move.occurred_at;
    if (req.body.occurredAt !== undefined) {
      const when = new Date(req.body.occurredAt);
      if (Number.isNaN(when.getTime())) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'That is not a date' });
      }
      const now = Date.now();
      // A minute of slack: a tablet whose clock is a few seconds fast should
      // not have "now" rejected as the future.
      if (when.getTime() > now + 60000) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'A sale cannot be dated in the future' });
      }
      if (when.getTime() < now - EDIT_WINDOW_DAYS * 86400000) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          error: `The time can only be set within the last ${EDIT_WINDOW_DAYS} days`,
        });
      }
      occurredAt = when;
    }

    // The cash half, and only on a part-cash sale: changing the method to
    // anything else clears it, or a row would claim cash that its own method
    // says was never handed over.
    const cashAmount = payment !== 'split' ? null : Math.min(
      req.body.cashAmount === undefined
        ? cleanMoney(move.cash_amount)
        : cleanMoney(req.body.cashAmount),
      lineValue(unitPrice === null || unitPrice === undefined ? newItem.price : unitPrice,
                discountPct, newQtyChange)
    );

    const bank = (payment === 'card' || payment === 'split')
      ? (req.body.bank === undefined ? (move.bank || '') : cleanBank(req.body.bank))
      : '';

    const { rows: saved } = await client.query(
      `UPDATE stock_movements
          SET item_id = $1, qty_change = $2, qty_after = $3, unit_price = $4,
              note = $5, occurred_at = $6, payment = $7, discount_pct = $8,
              cash_amount = $9, bank = $10
        WHERE id = $11
        RETURNING id`,
      [newItemId, newQtyChange, qtyAfter, unitPrice, note, occurredAt, payment, discountPct,
       cashAmount, bank, saleId]
    );
    await client.query('COMMIT');

    const describe = (it, units, price) =>
      `${units} × ${it ? it.name : 'deleted item'}${it ? ' (' + it.sku + ')' : ''} @ ${price}`;
    await audit(req, {
      action: 'sale.corrected',
      entity: 'movement',
      entityId: saleId,
      summary: describe(oldItem, oldUnits, move.unit_price === null ? 'shelf price' : move.unit_price)
        + '  →  ' + describe(newItem, newUnits, unitPrice === null || unitPrice === undefined ? 'shelf price' : unitPrice),
      before: {
        itemId: oldItemId, qtyChange: move.qty_change,
        unitPrice: move.unit_price, note: move.note,
        occurredAt: move.occurred_at, payment: move.payment || '',
        cashAmount: move.cash_amount === null ? null : Number(move.cash_amount),
        discountPct: Number(move.discount_pct) || 0,
      },
      after: { itemId: newItemId, qtyChange: newQtyChange, unitPrice, note, occurredAt, payment, discountPct, cashAmount },
      // Names the person who made the correction, not just the role. On the
      // shop floor "staff" is several people sharing one code.
      staff: await resolveStaff(req.body.staffId, req.user.businessId),
    });

    // Hand back the corrected row in the same shape the list uses, so the
    // screen can drop it straight in without a refetch.
    const { rows: fresh } = await pool.query(
      `${SALE_SELECT} WHERE m.id = $1`, [saved[0].id]
    );
    res.json(shapeSale(fresh[0]));
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch {}
    logger.error('sales.correct.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  } finally {
    client.release();
  }
});


// Deleting a recorded movement.
//
// Correcting a row covers "it was the wrong garment". This covers "it never
// happened at all" â rung up twice, or scanned by accident. The stock effect
// is undone and the row goes, so the history reads as though the mistake was
// never made.
//
// Nothing is soft-deleted. A sale that stays in the table behind a flag would
// have to be excluded from six different revenue queries, and the first one
// anybody forgets pays commission on a sale that did not happen. The audit
// log keeps the record instead: it stores what the row said before it went,
// which is the part worth keeping.
// Re-date a batch of stock-in / stock-out entries at once. Only the date moves:
// quantities and stock levels are left exactly as they are, so this is safe
// for "it actually came in yesterday". Sales and returns have their own,
// stricter correction and are refused here.
app.post('/api/movements/redate', auth, requireAdmin, async (req, res) => {
  try {
    const list = Array.isArray(req.body && req.body.moves) ? req.body.moves : [];
    if (!list.length || list.length > 500) {
      return res.status(400).json({ error: 'Pick between 1 and 500 entries' });
    }
    const ids = [], whens = [];
    for (const m of list) {
      const id = Number(m && m.id), d = new Date(m && m.occurredAt);
      if (!Number.isInteger(id) || id <= 0 || Number.isNaN(d.getTime())) {
        return res.status(400).json({ error: 'Bad entry in the list' });
      }
      if (d.getTime() > Date.now() + 5 * 60 * 1000) {
        return res.status(400).json({ error: 'A stock date cannot be in the future' });
      }
      ids.push(id); whens.push(d.toISOString());
    }
    const { rows } = await pool.query(
      `SELECT m.id, m.shop_id, m.type FROM stock_movements m
         JOIN shops sh ON sh.id = m.shop_id
        WHERE m.id = ANY($1::int[]) AND sh.business_id = $2`,
      [ids, req.user.businessId]
    );
    if (rows.length !== new Set(ids).size) {
      return res.status(404).json({ error: 'Some of those entries no longer exist' });
    }
    if (rows.some(r => !shopAllowed(req, r.shop_id))) return denyShop(res);
    if (rows.some(r => r.type === 'sale' || r.type === 'return')) {
      return res.status(400).json({ error: 'Sales and returns are corrected one at a time' });
    }
    await pool.query(
      `UPDATE stock_movements m SET occurred_at = v.at
         FROM (SELECT UNNEST($1::int[]) AS id, UNNEST($2::timestamptz[]) AS at) v
        WHERE m.id = v.id`,
      [ids, whens]
    );
    await audit(req, {
      action: 'movements.redated', entity: 'stock movements', entityId: ids[0],
      summary: `Changed the date of ${ids.length} stock entries`,
      after: { count: ids.length },
    });
    res.json({ ok: true, updated: ids.length, moves: ids.map((id, i) => ({ id, occurredAt: whens[i] })) });
  } catch (err) {
    logger.error('movements.redate.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.delete('/api/movements/:id', auth, requireAdmin, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const moveId = parseInt(req.params.id, 10);
    if (!Number.isInteger(moveId)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Bad record id' });
    }

    // A line out of the shop's book: no stock to put back, just the record.
    if (moveId < 0) {
      const { rows: bl } = await client.query(
        `SELECT i.*, sh.business_id FROM imported_sales i
           JOIN shops sh ON sh.id = i.shop_id
          WHERE i.id = $1 AND sh.business_id = $2 FOR UPDATE OF i`,
        [-moveId, req.user.businessId]
      );
      if (!bl.length) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'That record no longer exists' });
      }
      if (!shopAllowed(req, bl[0].shop_id)) {
        await client.query('ROLLBACK');
        return denyShop(res);
      }
      await client.query(`DELETE FROM imported_sales WHERE id = $1`, [-moveId]);
      await client.query('COMMIT');
      await audit(req, {
        action: 'sale.deleted', entity: 'book line', entityId: -moveId,
        summary: `${bl[0].units} × ${bl[0].sku} out of the shop's book`,
        before: { sku: bl[0].sku, units: bl[0].units, value: Number(bl[0].value) },
      });
      return res.json({ ok: true });
    }

    const { rows: mv } = await client.query(
      `SELECT m.*, si.name AS item_name, si.sku
         FROM stock_movements m
         JOIN stock_items si ON si.id = m.item_id
         JOIN shops sh ON sh.id = m.shop_id
        WHERE m.id = $1 AND sh.business_id = $2
        FOR UPDATE OF m`,
      [moveId, req.user.businessId]
    );
    if (!mv.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'That record no longer exists' });
    }
    const move = mv[0];
    if (!shopAllowed(req, move.shop_id)) {
      await client.query('ROLLBACK');
      return denyShop(res);
    }

    // Undo whatever the row did to the stock. A sale recorded -1, so removing
    // it puts one back; a stock-in recorded +1, so removing it takes one off.
    const { rows: upd } = await client.query(
      'UPDATE stock_items SET qty = GREATEST(0, qty - $1), updated_at = NOW() WHERE id = $2 RETURNING qty',
      [move.qty_change, move.item_id]
    );

    await client.query('DELETE FROM stock_movements WHERE id = $1', [moveId]);
    await client.query('COMMIT');

    await audit(req, {
      action: 'movement.deleted',
      entity: 'movement',
      entityId: moveId,
      summary: `${move.type} ${move.qty_change > 0 ? '+' : ''}${move.qty_change} × `
        + `${move.item_name} (${move.sku}) on `
        + `${new Date(move.occurred_at).toISOString().slice(0, 10)} deleted`,
      before: {
        type: move.type, itemId: move.item_id, shopId: move.shop_id,
        qtyChange: move.qty_change, unitPrice: move.unit_price,
        occurredAt: move.occurred_at, staffName: move.staff_name,
        note: move.note, reason: move.reason,
      },
      after: null,
    });

    res.json({ ok: true, deletedId: moveId, itemId: move.item_id, qty: upd.length ? upd[0].qty : null });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch {}
    logger.error('movement.delete.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  } finally {
    client.release();
  }
});

// ── Stock in and out ─────────────────────────────────
// The other half of the movement log. Sales answer "what did we take"; this
// answers "where did the stock go" â deliveries in, and write-offs out with
// the reason they left. Same filters as the sales history so the two screens
// behave alike, and the same window.
const STOCK_MOVE_TYPES_SQL =
  "m.type IN ('in', 'removal', 'transfer-in', 'transfer-out')";

const MOVE_SELECT = `
  SELECT m.id, m.type, m.qty_change, m.qty_after, m.occurred_at, m.reason, m.note,
         COALESCE(NULLIF(m.staff_name,''), '(not recorded)') AS staff_name,
         m.staff_id, si.sku, si.name AS item_name, si.color, si.size, si.category,
         si.fabric, COALESCE(si.price,0) AS price, m.item_id,
         m.shop_id, sh.name AS shop_name
  FROM stock_movements m
  JOIN stock_items si ON si.id = m.item_id
  JOIN shops sh ON sh.id = m.shop_id
`;

const shapeMove = (r) => ({
  id: r.id,
  type: r.type,
  occurredAt: r.occurred_at,
  sku: r.sku,
  itemName: r.item_name,
  color: r.color || '',
  size: r.size || '',
  category: r.category || '',
  fabric: r.fabric || '',
  // Positive means it came in, negative means it left. Kept signed so the
  // screen does not have to know which types mean which direction.
  units: r.qty_change,
  qtyAfter: r.qty_after,
  price: Number(r.price),
  value: Math.abs(r.qty_change) * Number(r.price),
  itemId: r.item_id,
  staffId: r.staff_id,
  staffName: r.staff_name,
  reason: r.reason || '',
  note: r.note || '',
  shopId: r.shop_id,
  shopName: r.shop_name || '',
});

app.get('/api/movements', auth, async (req, res) => {
  try {
    const { where, params } = await salesFilter(req, 3);
    const all = [req.user.businessId, String(HISTORY_MONTHS), ...params];

    // 'in', 'out', or everything when unset.
    const dir = String(req.query.dir || '').trim();
    let typeSql = STOCK_MOVE_TYPES_SQL;
    if (dir === 'in') typeSql = "m.type IN ('in', 'transfer-in')";
    else if (dir === 'out') typeSql = "m.type IN ('removal', 'transfer-out')";

    const windowSql = `sh.business_id = $1 AND ${typeSql}
      AND m.occurred_at >= NOW() - ($2 || ' months')::interval ${where}`;

    const limit = Math.min(parseInt(req.query.limit, 10) || 100, 1000);
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);

    const { rows } = await pool.query(
      `${MOVE_SELECT} WHERE ${windowSql} ORDER BY m.occurred_at DESC, m.id DESC LIMIT ${limit} OFFSET ${offset}`,
      all
    );
    const { rows: agg } = await pool.query(
      `SELECT COUNT(*)::int AS n,
              COALESCE(SUM(CASE WHEN m.qty_change > 0 THEN m.qty_change ELSE 0 END),0)::int AS in_units,
              COALESCE(SUM(CASE WHEN m.qty_change < 0 THEN -m.qty_change ELSE 0 END),0)::int AS out_units
       FROM stock_movements m
       JOIN stock_items si ON si.id = m.item_id
       JOIN shops sh ON sh.id = m.shop_id
       WHERE ${windowSql}`,
      all
    );
    res.json({
      total: agg[0].n, limit, offset, windowMonths: HISTORY_MONTHS,
      totals: { in: agg[0].in_units, out: agg[0].out_units },
      items: rows.map(shapeMove),
    });
  } catch (err) {
    logger.error('movements.list.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  }
});



// ── Takings per seller ────────────────────────────────────
// "Totalan penjualan per nama yang jualan" — what each person sold, over
// whatever period is on screen. The same figures the commission page works
// from, without the rates: this answers "who sold what", which is a question
// worth being able to ask on its own.
//
// Sales net of returns and of discounts, so a heavily discounted rail cannot
// flatter a total. A sale entered without a name is still counted, under a
// name that says so — dropping it would make the totals disagree with the
// history list, and a total that does not reconcile is worse than a gap.
app.get('/api/sales/by-staff', auth, requireAdmin, async (req, res) => {
  try {
    const { where, params } = await salesFilter(req, 3);
    const all = [req.user.businessId, String(HISTORY_MONTHS), ...params];
    // The book is in here too, under the unnamed row: it records no
    // salesperson, and leaving it out would make this page disagree with
    // the log beside it. Nobody is paid commission on it — commission is
    // worked out per named staff member, and these rows name nobody.
    const ledger = await ledgerFilter(req, all.length + 1);
    const { rows } = await pool.query(
      `SELECT COALESCE(NULLIF(s.staff_name,''), '') AS name,
              MIN(s.staff_id) AS staff_id,
              COUNT(*)::int AS entries,
              COALESCE(SUM(${ROW_UNITS_SQL}),0)::int AS units,
              COALESCE(SUM(${ROW_VALUE_SQL}),0)::numeric AS revenue,
              MAX(s.occurred_at) AS last_at
         FROM (
           ${SALE_SELECT} WHERE sh.business_id = $1 AND ${SALE_TYPES_SQL}
             AND m.occurred_at >= NOW() - ($2 || ' months')::interval ${where}
           UNION ALL
           ${LEDGER_SELECT} WHERE sh.business_id = $1
             AND i.sold_on >= (NOW() - ($2 || ' months')::interval)::date${ledger.where}
         ) s
        GROUP BY 1
        -- Biggest first, but the unnamed row last whatever it comes to: it is
        -- not a person, and it should not sit in the middle of a list of them.
        -- The name breaks ties, so two equal totals do not swap places between
        -- one look at the page and the next.
        ORDER BY (COALESCE(NULLIF(s.staff_name,''), '') = '') ASC,
                 COALESCE(SUM(${ROW_VALUE_SQL}),0) DESC,
                 1 ASC`,
      [...all, ...ledger.params]
    );

    const items = rows.map(r => ({
      staffId: r.staff_id,
      name: r.name,
      entries: r.entries,
      units: r.units,
      revenue: Number(r.revenue),
      lastAt: r.last_at,
    }));

    res.json({
      items,
      totals: {
        sellers: items.filter(i => i.name).length,
        entries: items.reduce((n, i) => n + i.entries, 0),
        units: items.reduce((n, i) => n + i.units, 0),
        revenue: items.reduce((n, i) => n + i.revenue, 0),
      },
    });
  } catch (err) {
    logger.error('sales.byStaff.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  }
});


// ── The takings, sliced by date ────────────────────
// Year, month, week and day, all four at once and each independent. Pick a
// day without a month and you get that date in every month; pick a month
// without a year and you get that month across every year. Nothing has to be
// chosen before anything else.
//
// Each list is counted with the *other* three filters applied but not its
// own — the same way a shop's size filter still shows every size once you
// have picked one. Otherwise choosing March would leave March as the only
// month on offer, and there would be no way back but to clear it.
app.get('/api/sales/periods', auth, requireAdmin, async (req, res) => {
  try {
    const bucketSql = {
      year:  `EXTRACT(YEAR FROM ${ROW_LOCAL_AT_SQL})::int`,
      month: `EXTRACT(MONTH FROM ${ROW_LOCAL_AT_SQL})::int`,
      week:  ROW_WEEK_OF_SQL,
      day:   `EXTRACT(DAY FROM ${ROW_LOCAL_AT_SQL})::int`,
    };

    // Both books, as in the log beside it: a month's figures that leave out
    // what the shop's own book says would disagree with the list under them.
    const countFor = async (level) => {
      const { where, params } = await salesFilter(req, 2, level);
      const ledger = await ledgerFilter(req, 2 + params.length, level);
      const { rows } = await pool.query(
        `SELECT ${bucketSql[level]} AS key,
                COUNT(*)::int AS entries,
                COALESCE(SUM(${ROW_UNITS_SQL}),0)::int AS units,
                COALESCE(SUM(${ROW_VALUE_SQL}),0)::numeric AS revenue
           FROM (
             ${SALE_SELECT} WHERE sh.business_id = $1 AND ${SALE_TYPES_SQL} ${where}
             UNION ALL
             ${LEDGER_SELECT} WHERE sh.business_id = $1${ledger.where}
           ) s
          GROUP BY 1 ORDER BY 1 ${level === 'year' ? 'DESC' : 'ASC'}`,
        [req.user.businessId, ...params, ...ledger.params]
      );
      return rows.map(r => ({
        key: Number(r.key), entries: r.entries, units: r.units, revenue: Number(r.revenue),
      }));
    };

    // The totals for what is actually selected — every part applied.
    const { where, params, period } = await salesFilter(req, 2);
    const totalLedger = await ledgerFilter(req, 2 + params.length);
    const { rows: [t] } = await pool.query(
      `SELECT COUNT(*)::int AS entries,
              COALESCE(SUM(${ROW_UNITS_SQL}),0)::int AS units,
              COALESCE(SUM(${ROW_VALUE_SQL}),0)::numeric AS revenue
         FROM (
           ${SALE_SELECT} WHERE sh.business_id = $1 AND ${SALE_TYPES_SQL} ${where}
           UNION ALL
           ${LEDGER_SELECT} WHERE sh.business_id = $1${totalLedger.where}
         ) s`,
      [req.user.businessId, ...params, ...totalLedger.params]
    );

    const [years, months, weeks, days] = await Promise.all(
      ['year', 'month', 'week', 'day'].map(countFor)
    );

    res.json({
      timezone: SHOP_TZ,
      selected: {
        year: period.year ?? null,
        month: period.month ?? null,
        week: period.week ?? null,
        day: period.day ?? null,
      },
      years, months, weeks, days,
      totals: { entries: t.entries, units: t.units, revenue: Number(t.revenue) },
    });
  } catch (err) {
    logger.error('sales.periods.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── CSV ───────────────────────────────────────────────────
// A leading =, +, - or @ makes Excel treat a cell as a formula, so any value
// starting with one is prefixed with a quote. Without this, an item named
// "=cmd" is a live formula in whoever opens the file.
const csvCell = (v) => {
  let t = v === null || v === undefined ? '' : String(v);
  // A leading =, +, - or @ makes Excel treat a cell as a formula, so an
  // item named "=cmd|..." would execute in whoever opens the file. But a
  // plain negative number also starts with - and is NOT a formula:
  // escaping those turned every return into text that would not sum,
  // which defeats the point of exporting for analysis.
  const isPlainNumber = t !== '' && Number.isFinite(Number(t));
  if (!isPlainNumber && /^[=+@\t\r-]/.test(t)) t = "'" + t;
  return '"' + t.replace(/"/g, '""') + '"';
};
const csvDoc = (header, rows) =>
  [header.map(csvCell).join(','), ...rows.map(r => r.map(csvCell).join(','))].join('\r\n');

const sendCsv = (res, name, body) => {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  // Byte-order mark so Excel opens it as UTF-8 instead of mangling accents.
  res.send('﻿' + body);
};

// ── The report the shop files ─────────────────────────────
// A month or a year of one shop's sales, as a spreadsheet laid out the way
// the shop already writes it by hand: a line per garment sold, the day's
// takings totalled under each day, and the whole period summarised at the
// top. It is what gets printed and handed over at tax time, so the columns
// are theirs — TANGGAL, NO., KODE BARANG and the rest — rather than this
// app's names for the same things.
//
// Per shop, because that is how the shop is run and how the report is
// filed. "All shops" is still allowed and names every shop in a column of
// its own, but the ordinary use is one shop at a time.
const REPORT_COLUMNS = [
  ['TANGGAL', 13], ['NO.', 12], ['KODE BARANG', 14], ['JENIS BARANG', 42],
  ['UNIT', 7], ['HARGA PER UNIT', 15], ['DISKON', 11], ['TOTAL HARGA', 15],
  ['CASH', 14], ['BNI', 14], ['BCA', 14], ['PAYPALL', 13], ['SPG', 12],
];
const MONTH_NAMES = ['JANUARI', 'FEBRUARI', 'MARET', 'APRIL', 'MEI', 'JUNI',
  'JULI', 'AGUSTUS', 'SEPTEMBER', 'OKTOBER', 'NOVEMBER', 'DESEMBER'];

app.get('/api/sales/export.xlsx', auth, requireAdmin, async (req, res) => {
  try {
    const year = parseInt(req.query.year, 10);
    if (!Number.isInteger(year) || year < 2000 || year > 2100) {
      return res.status(400).json({ error: 'Pick a year' });
    }
    const monthly = String(req.query.period || 'month') === 'month';
    const month = parseInt(req.query.month, 10);
    if (monthly && (!Number.isInteger(month) || month < 1 || month > 12)) {
      return res.status(400).json({ error: 'Pick a month' });
    }

    // The period, as dates in the shop's own timezone. A report for October
    // must hold the evening of the 31st, which by UTC is already November.
    const from = monthly ? `${year}-${String(month).padStart(2, '0')}-01` : `${year}-01-01`;
    const to = monthly
      ? (month === 12 ? `${year + 1}-01-01` : `${year}-${String(month + 1).padStart(2, '0')}-01`)
      : `${year + 1}-01-01`;

    const params = [req.user.businessId, from, to, SHOP_TZ];
    let moveScope = '';
    let bookScope = '';
    const ids = await scopeShopIds(req);
    if (ids) {
      params.push(ids);
      moveScope = ` AND m.shop_id = ANY($${params.length}::int[])`;
      bookScope = ` AND i.shop_id = ANY($${params.length}::int[])`;
    }

    const { rows } = await pool.query(
      `SELECT * FROM (
         ${SALE_SELECT}
          WHERE sh.business_id = $1 AND ${SALE_TYPES_SQL}
            AND (m.occurred_at AT TIME ZONE $4)::date >= $2::date
            AND (m.occurred_at AT TIME ZONE $4)::date < $3::date${moveScope}
         UNION ALL
         ${LEDGER_SELECT}
          WHERE sh.business_id = $1
            AND i.sold_on >= $2::date AND i.sold_on < $3::date${bookScope}
       ) s
       ORDER BY s.occurred_at ASC, s.id ASC`,
      params
    );

    const sales = rows.map(shapeSale);
    const { rows: shopRows } = await pool.query(
      `SELECT name FROM shops WHERE business_id = $1${ids ? ' AND id = ANY($2::int[])' : ''} ORDER BY name`,
      ids ? [req.user.businessId, ids] : [req.user.businessId]
    );
    const shopLabel = shopRows.length === 1 ? shopRows[0].name : 'SEMUA TOKO';
    const periodLabel = monthly ? `${MONTH_NAMES[month - 1]} ${year}` : `TAHUN ${year}`;

    // What each line was paid with, in the shop's own columns. A part-cash
    // sale puts its two halves in two columns, which is exactly what the
    // handwritten book does.
    const BANK_COLUMN = { BNI: 'BNI', BCA: 'BCA', PAYPAL: 'PAYPALL' };
    const paidInto = (r) => {
      const { cash, card } = splitOf(r);
      const col = { CASH: cash, BNI: 0, BCA: 0, PAYPALL: 0, unbanked: 0 };
      // A card whose machine was never recorded has no honest column to sit
      // in, so it is counted apart rather than guessed into one of them.
      if (card) {
        const where = BANK_COLUMN[r.bank];
        if (where) col[where] += card; else col.unbanked += card;
      }
      return col;
    };

    const ExcelJS = require('exceljs');
    const wb = new ExcelJS.Workbook();
    wb.creator = 'Mitra Samadi';
    wb.created = new Date();
    const ws = wb.addWorksheet(periodLabel.slice(0, 31), {
      views: [{ state: 'frozen', ySplit: 9 }],
      pageSetup: { paperSize: 9, orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
    });

    const money = '#,##0';
    const wide = REPORT_COLUMNS.length;
    const titleAt = (row, text, size) => {
      ws.mergeCells(row, 1, row, wide);
      const c = ws.getCell(row, 1);
      c.value = text;
      c.font = { bold: true, size: size || 12 };
    };
    titleAt(1, shopLabel.toUpperCase(), 14);
    titleAt(2, 'REKAP OMSET');
    titleAt(3, periodLabel);

    // ── the whole period, at the top ──────────────────────
    const totals = sales.reduce((acc, r) => {
      const p = paidInto(r);
      acc.units += r.units;
      acc.value += r.value;
      acc.CASH += p.CASH; acc.BNI += p.BNI; acc.BCA += p.BCA;
      acc.PAYPALL += p.PAYPALL; acc.unbanked += p.unbanked;
      return acc;
    }, { units: 0, value: 0, CASH: 0, BNI: 0, BCA: 0, PAYPALL: 0, unbanked: 0 });

    const summary = [
      ['POTONG', totals.units], ['TOTAL OMSET', totals.value], ['CASH', totals.CASH],
      ['BNI', totals.BNI], ['BCA', totals.BCA], ['PAYPALL', totals.PAYPALL],
      ['KARTU TANPA BANK', totals.unbanked], ['TRANSAKSI', sales.length],
    ];
    // Laid out as a row of labels over a row of figures, which reads at a
    // glance and survives being printed on one page.
    summary.forEach(([label, v], i) => {
      const c = ws.getCell(5, i + 1);
      c.value = label;
      c.font = { bold: true, size: 9 };
      c.alignment = { horizontal: 'center' };
      const f = ws.getCell(6, i + 1);
      f.value = v;
      f.numFmt = money;
      f.font = { bold: true, size: 11 };
      f.alignment = { horizontal: 'center' };
    });

    // ── the lines, a day at a time ────────────────────────
    const HEADER_ROW = 9;
    REPORT_COLUMNS.forEach(([name, width], i) => {
      const c = ws.getCell(HEADER_ROW, i + 1);
      c.value = name;
      c.font = { bold: true, size: 10 };
      c.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
      c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEFEFEF' } };
      c.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
      ws.getColumn(i + 1).width = width;
    });

    const dayKey = (iso) => new Date(iso).toLocaleDateString('en-CA', { timeZone: SHOP_TZ });
    const byDay = new Map();
    for (const r of sales) {
      const k = dayKey(r.occurredAt);
      if (!byDay.has(k)) byDay.set(k, []);
      byDay.get(k).push(r);
    }

    let at = HEADER_ROW + 1;
    const line = (values, bold) => {
      const row = ws.getRow(at);
      values.forEach((v, i) => {
        const c = row.getCell(i + 1);
        c.value = v === 0 ? null : v;     // an empty cell reads better than a nought
        if (typeof v === 'number') c.numFmt = money;
        if (bold) c.font = { bold: true };
        c.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
      });
      at += 1;
      return row;
    };

    for (const [day, lines] of byDay) {
      const sum = { units: 0, value: 0, CASH: 0, BNI: 0, BCA: 0, PAYPALL: 0 };
      for (const r of lines) {
        const p = paidInto(r);
        sum.units += r.units; sum.value += r.value;
        sum.CASH += p.CASH; sum.BNI += p.BNI; sum.BCA += p.BCA; sum.PAYPALL += p.PAYPALL;
        line([
          day, r.fromBook ? '' : String(r.id), r.sku, r.itemName,
          r.units, r.price, r.discountPct ? r.price - r.netPrice : 0, r.value,
          p.CASH, p.BNI, p.BCA, p.PAYPALL, r.staffName === '(not recorded)' ? '' : r.staffName,
        ]);
      }
      // The day's takings, under the day — the shop's own habit, and the
      // figure anyone checking the report adds up first.
      const total = line([
        '', '', '', 'TOTAL ' + day, sum.units, '', '', sum.value,
        sum.CASH, sum.BNI, sum.BCA, sum.PAYPALL, '',
      ], true);
      total.eachCell(c => {
        c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF7F3E8' } };
      });
    }

    if (sales.length === 0) line(['', '', '', 'TIDAK ADA PENJUALAN', '', '', '', '', '', '', '', '', '']);

    const name = `${shopLabel.replace(/[^A-Za-z0-9]+/g, '-')}-${monthly ? `${year}-${String(month).padStart(2, '0')}` : year}.xlsx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    await wb.xlsx.write(res);
    res.end();
  } catch (err) {
    logger.error('sales.export.error', { err: err.message });
    if (!res.headersSent) res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/sales/history.csv', auth, requireAdmin, async (req, res) => {
  try {
    const { where, params } = await salesFilter(req, 3);
    const all = [req.user.businessId, String(HISTORY_MONTHS), ...params];
    const ledger = await ledgerFilter(req, all.length + 1);
    const { rows } = await pool.query(
      `SELECT * FROM (
         ${SALE_SELECT}
          WHERE sh.business_id = $1 AND ${SALE_TYPES_SQL}
            AND m.occurred_at >= NOW() - ($2 || ' months')::interval ${where}
         UNION ALL
         ${LEDGER_SELECT}
          WHERE sh.business_id = $1
            AND i.sold_on >= (NOW() - ($2 || ' months')::interval)::date${ledger.where}
       ) s
       ORDER BY s.occurred_at DESC, s.id DESC LIMIT 20000`,
      [...all, ...ledger.params]
    );
    const body = csvDoc(
      ['Date', 'Time', 'Shop', 'Type', 'SKU', 'Item', 'Colour', 'Size', 'Units',
       'Price (IDR)', 'Discount %', 'Charged (IDR)', 'Value (IDR)', 'Staff', 'Paid by',
       'In cash (IDR)', 'On card (IDR)', 'Bank', 'Reason', 'Source'],
      rows.map(shapeSale).map(r => {
        const d = new Date(r.occurredAt);
        // Whoever reconciles the till adds these two columns up, so they are
        // filled in for every sale rather than only for the split ones.
        const cash = splitOf(r).cash;
        return [d.toISOString().slice(0, 10), d.toISOString().slice(11, 19), r.shopName,
                r.type, r.sku, r.itemName, r.color, r.size, r.units,
                r.price, r.discountPct, r.netPrice, r.value,
                r.staffName, r.payment, cash, r.value - cash, r.bank, r.reason,
                r.fromBook ? 'shop book' : 'app'];
      })
    );
    sendCsv(res, `sales-${new Date().toISOString().slice(0, 10)}.csv`, body);
  } catch (err) {
    logger.error('sales.csv.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ═══════════════════════════════════════════════════════════
// ANALYTICS
// ═══════════════════════════════════════════════════════════
// Best and worst sellers, monthly trend, turnover and dead stock in one call,
// because they are read together on one screen and four round trips to say
// one thing is three too many.
app.get('/api/analytics/summary', auth, requireAdmin, async (req, res) => {
  try {
    const { where, params } = await salesFilter(req, 3);
    const all = [req.user.businessId, String(HISTORY_MONTHS), ...params];
    const windowSql = `sh.business_id = $1 AND ${SALE_TYPES_SQL}
      AND m.occurred_at >= NOW() - ($2 || ' months')::interval ${where}`;

    // The shelf query below reads stock_items rather than movements, so it
    // cannot reuse the movement-shaped clause salesFilter builds.
    const shelfParams = [req.user.businessId, String(HISTORY_MONTHS)];
    let shelfScope = '';
    {
      const ids = await scopeShopIds(req);
      if (ids) {
        shelfParams.push(ids);
        shelfScope = ` AND si.shop_id = ANY($${shelfParams.length}::int[])`;
      }
    }

    // How long the best and worst lists are. Twenty by default; the owner
    // can ask for fifteen or a hundred. Capped so a typo cannot ask for the
    // whole catalogue.
    const LIMIT = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 200);

    // The books the shops kept by hand reach back further than the app, so
    // the three ranking lists count them too. The rest of this page does
    // not: a day's trade and a weekday average are claims about what the
    // app watched, and the book cannot support them.
    //
    // $1 is the business id in all three, which is what the ledger's own
    // filter and key lookup assume.
    const ledger = await ledgerFilter(req, all.length + 1);
    const rankParams = [...all, ...ledger.params];

    // Order matters: the queries below are destructured by position.
    const [sellers, trend, dow, perYear, perShop, shelf] = await Promise.all([
      // Ranked by units and by value, because the fastest-moving garment and
      // the most profitable one are rarely the same garment. A garment's name
      // is taken from the shelf when it is still stocked, and from the book
      // only for codes the shop no longer carries.
      pool.query(
        `WITH counted AS (
           SELECT si.sku AS sku, si.name AS name, si.fabric AS fabric, si.color AS color,
                  1 AS shelf,
                  ${NET_UNITS_SQL} AS units,
                  ${NET_UNITS_SQL} * ${SALE_NET_SQL} AS revenue
             FROM stock_movements m
             JOIN stock_items si ON si.id = m.item_id
             JOIN shops sh ON sh.id = m.shop_id
            WHERE ${windowSql} AND COALESCE(si.sku,'') <> ''
           UNION ALL
           SELECT i.sku, i.name, i.fabric, i.color, 0, i.units, i.value
             FROM imported_sales i
             JOIN shops sh ON sh.id = i.shop_id
            WHERE sh.business_id = $1${ledger.where}
         )
         SELECT sku,
                COALESCE(MIN(name) FILTER (WHERE shelf = 1), MIN(name)) AS name,
                -- The shelf first, the book second, and whichever of them
                -- actually knows the fabric before either of their blanks.
                COALESCE(NULLIF(MIN(fabric) FILTER (WHERE shelf = 1), ''),
                         NULLIF(MIN(fabric) FILTER (WHERE shelf = 0), ''), '') AS fabric,
                COALESCE(MIN(color) FILTER (WHERE shelf = 1), MIN(color)) AS color,
                COALESCE(SUM(units),0)::int AS units,
                COALESCE(SUM(revenue),0)::numeric AS revenue
           FROM counted
          GROUP BY sku HAVING SUM(units) <> 0
          ORDER BY units DESC`,
        rankParams
      ),
      pool.query(
        `SELECT to_char(date_trunc('month', m.occurred_at), 'YYYY-MM') AS month,
                COALESCE(SUM(${NET_UNITS_SQL}),0)::int AS units,
                COALESCE(SUM(${NET_UNITS_SQL} * ${SALE_NET_SQL}),0)::numeric AS revenue
         FROM stock_movements m
         JOIN stock_items si ON si.id = m.item_id
         JOIN shops sh ON sh.id = m.shop_id
         WHERE ${windowSql}
         GROUP BY 1 ORDER BY 1`,
        all
      ),
      // Which weekday sells. Pieces per trading day, not totals: a shop open
      // on seven Saturdays and three Mondays in the period would otherwise
      // make Saturday look busier than it is.
      pool.query(
        `SELECT EXTRACT(ISODOW FROM ${LOCAL_AT_SQL})::int AS dow,
                COUNT(DISTINCT (${LOCAL_AT_SQL})::date)::int AS days,
                COALESCE(SUM(${NET_UNITS_SQL}),0)::int AS pieces,
                COALESCE(SUM(${NET_UNITS_SQL} * ${SALE_NET_SQL}),0)::numeric AS revenue
         FROM stock_movements m
         JOIN stock_items si ON si.id = m.item_id
         JOIN shops sh ON sh.id = m.shop_id
         WHERE ${windowSql}
         GROUP BY 1 ORDER BY 1`,
        all
      ),
      // The same ranking, split by year. Twenty-four pieces means one thing
      // if they went in a month and another if they trickled over two years,
      // and the lists above cannot tell those apart on their own.
      pool.query(
        `SELECT sku, year, SUM(units)::int AS units FROM (
           SELECT si.sku AS sku,
                  EXTRACT(YEAR FROM ${LOCAL_AT_SQL})::int AS year,
                  ${NET_UNITS_SQL} AS units
             FROM stock_movements m
             JOIN stock_items si ON si.id = m.item_id
             JOIN shops sh ON sh.id = m.shop_id
            WHERE ${windowSql} AND COALESCE(si.sku,'') <> ''
           UNION ALL
           SELECT i.sku, EXTRACT(YEAR FROM i.sold_on)::int, i.units
             FROM imported_sales i
             JOIN shops sh ON sh.id = i.shop_id
            WHERE sh.business_id = $1${ledger.where}
         ) x
          GROUP BY 1, 2 HAVING SUM(units) <> 0
          ORDER BY 2 DESC`,
        rankParams
      ),
      // And which shop sold them, so a garment that only moves in one place
      // can be seen to.
      pool.query(
        `SELECT sku, shop, SUM(units)::int AS units FROM (
           SELECT si.sku AS sku, sh.name AS shop, ${NET_UNITS_SQL} AS units
             FROM stock_movements m
             JOIN stock_items si ON si.id = m.item_id
             JOIN shops sh ON sh.id = m.shop_id
            WHERE ${windowSql} AND COALESCE(si.sku,'') <> ''
           UNION ALL
           SELECT i.sku, sh.name, i.units
             FROM imported_sales i
             JOIN shops sh ON sh.id = i.shop_id
            WHERE sh.business_id = $1${ledger.where}
         ) x
          GROUP BY 1, 2 HAVING SUM(units) <> 0
          ORDER BY 3 DESC`,
        rankParams
      ),
      // Everything on the shelf with when it last sold. Stock that has NEVER
      // sold is the point of the dead-stock report, so a null last_sold_at
      // has to survive — hence the left join onto sales rather than an inner.
      pool.query(
        `SELECT si.id, si.sku, si.name, si.color, si.size, si.qty, si.threshold,
                COALESCE(si.price,0) AS price, si.last_sold_at, si.created_at,
                COALESCE(sold.units, 0)::int AS units_sold
         FROM stock_items si
         JOIN shops sh ON sh.id = si.shop_id
         LEFT JOIN (
           SELECT m.item_id, SUM(${NET_UNITS_SQL}) AS units
           FROM stock_movements m
           WHERE m.type IN ('sale','return')
             AND m.occurred_at >= NOW() - ($2 || ' months')::interval
           GROUP BY m.item_id
         ) sold ON sold.item_id = si.id
         WHERE sh.business_id = $1${shelfScope}`,
        shelfParams
      ),
    ]);

    // Newest year first, so a row reads "24 — 18 in 2026, 6 in 2025".
    const yearsBySku = new Map();
    for (const r of perYear.rows) {
      if (!yearsBySku.has(r.sku)) yearsBySku.set(r.sku, []);
      yearsBySku.get(r.sku).push({ year: r.year, units: r.units });
    }
    const shopsBySku = new Map();
    for (const r of perShop.rows) {
      if (!shopsBySku.has(r.sku)) shopsBySku.set(r.sku, []);
      shopsBySku.get(r.sku).push({ shop: r.shop, sold: r.units });
    }
    const ranked = sellers.rows.map(r => ({
      sku: r.sku, name: r.name, fabric: r.fabric || '', color: r.color || '',
      units: r.units, revenue: Number(r.revenue),
      byYear: yearsBySku.get(r.sku) || [],
      byShop: shopsBySku.get(r.sku) || [],
    }));
    const byRevenue = [...ranked].sort((a, b) => b.revenue - a.revenue);

    const weekdays = dow.rows.map(x => ({
      dow: x.dow,
      days: x.days,
      pieces: x.pieces,
      revenue: Number(x.revenue),
      perDay: x.days ? x.pieces / x.days : 0,
      revenuePerDay: x.days ? Number(x.revenue) / x.days : 0,
    })).sort((a, b) => b.perDay - a.perDay || b.revenuePerDay - a.revenuePerDay);
    // Enough real days to say anything. Three Thursdays is a coincidence.
    const realDays = weekdays.reduce((n, w) => n + w.days, 0);

    const DAY = 86400000;
    const now = Date.now();
    const stock = shelf.rows.map(r => {
      // Days on the shelf, floored at one: a garment added today must not
      // divide by zero and report an infinite sales rate.
      const age = Math.max(1, (now - new Date(r.created_at).getTime()) / DAY);
      const daysSinceSold = r.last_sold_at
        ? Math.floor((now - new Date(r.last_sold_at).getTime()) / DAY)
        : null;
      return {
        id: r.id, sku: r.sku, name: r.name, color: r.color || '', size: r.size || '',
        qty: r.qty, threshold: r.threshold, price: Number(r.price),
        unitsSold: r.units_sold,
        daysSinceSold,
        velocity: Math.round((r.units_sold / age) * 30 * 100) / 100,   // pieces per 30 days
        lowStock: r.qty <= r.threshold,
      };
    });

    const DEAD_DAYS = Math.min(Math.max(parseInt(req.query.deadDays, 10) || 90, 7), 730);
    const neverSold = 1e9;
    const deadStock = stock
      .filter(x => x.qty > 0 && (x.daysSinceSold === null || x.daysSinceSold >= DEAD_DAYS))
      .sort((a, b) =>
        (b.daysSinceSold === null ? neverSold : b.daysSinceSold) -
        (a.daysSinceSold === null ? neverSold : a.daysSinceSold));

    // Which years there is anything to show, so the screen can offer them
    // rather than guess.
    const { rows: yearRows } = await pool.query(
      `SELECT DISTINCT y FROM (
         SELECT EXTRACT(YEAR FROM ${LOCAL_AT_SQL})::int AS y
           FROM stock_movements m JOIN shops sh ON sh.id = m.shop_id
          WHERE sh.business_id = $1 AND ${SALE_TYPES_SQL}
         UNION ALL
         SELECT EXTRACT(YEAR FROM i.sold_on)::int
           FROM imported_sales i JOIN shops sh ON sh.id = i.shop_id
          WHERE sh.business_id = $1
       ) x ORDER BY y DESC`,
      [req.user.businessId]
    );

    res.json({
      windowMonths: HISTORY_MONTHS,
      deadAfterDays: DEAD_DAYS,
      limit: LIMIT,
      years: yearRows.map(r => r.y),
      bestByUnits: ranked.slice(0, LIMIT),
      worstByUnits: ranked.filter(x => x.units > 0).slice(-LIMIT).reverse(),
      bestByRevenue: byRevenue.slice(0, LIMIT),
      weekdays,
      enoughDays: realDays >= 14,
      realDays,
      trend: trend.rows.map(r => ({ month: r.month, units: r.units, revenue: Number(r.revenue) })),
      fastMoving: [...stock].sort((a, b) => b.velocity - a.velocity).slice(0, 15),
      deadStock: deadStock.slice(0, 100),
      deadStockCount: deadStock.length,
      deadStockValue: deadStock.reduce((n, x) => n + x.qty * x.price, 0),
      lowStock: stock.filter(x => x.lowStock).sort((a, b) => a.qty - b.qty),
    });
  } catch (err) {
    logger.error('analytics.summary.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── Staff: what each person sold, and what they earned ────
// Decided rather than left configurable, because a shop this size needs one
// rule everyone understands:
//   · commission is a percentage of what the person sold, not a flat fee per
//     garment — prices run from a few hundred thousand to over a million
//     rupiah, and per-unit would pay the same for either;
//   · the rate lives on the staff row, so it can differ per person;
//   · returns are deducted. Without that, ringing up a sale, taking the
//     commission and refunding it next week is free money.
// Write-offs (damaged, lost, sample) are not deducted: no commission was
// earned on them, so there is nothing to claw back.
//
// Both books are counted, as in the sales log beside it: the shop's own book
// names who served, and a person's total that left out two years of it would
// disagree with the log. Sales are matched to the staff list by name, ignoring
// case, because the book was written by hand. Nothing here writes to a sale.
async function staffSummaryRows(req) {
  const { where, params } = await salesFilter(req, 3);
  const all = [req.user.businessId, String(HISTORY_MONTHS), ...params];
  const ledger = await ledgerFilter(req, all.length + 1);
  const { rows } = await pool.query(
    `SELECT s.key,
            MIN(s.staff_name) FILTER (WHERE s.key <> '') AS name,
            MIN(s.staff_id) AS staff_id,
            COUNT(*) FILTER (WHERE s.type = 'sale')::int AS entries,
            COALESCE(SUM(CASE WHEN s.type='sale'   THEN -s.qty_change ELSE 0 END),0)::int AS sold_units,
            COALESCE(SUM(CASE WHEN s.type='return' THEN  s.qty_change ELSE 0 END),0)::int AS returned_units,
            COALESCE(SUM(CASE WHEN s.type='sale'   THEN -s.qty_change * s.net_price ELSE 0 END),0)::numeric AS gross,
            COALESCE(SUM(CASE WHEN s.type='return' THEN  s.qty_change * s.net_price ELSE 0 END),0)::numeric AS returned,
            MAX(s.occurred_at) AS last_at
       FROM (
         SELECT x.*,
                CASE WHEN x.staff_name IN ('', '(not recorded)') THEN ''
                     ELSE LOWER(TRIM(x.staff_name)) END AS key
           FROM (
             ${SALE_SELECT} WHERE sh.business_id = $1 AND ${SALE_TYPES_SQL}
               AND m.occurred_at >= NOW() - ($2 || ' months')::interval ${where}
             UNION ALL
             ${LEDGER_SELECT} WHERE sh.business_id = $1
               AND i.sold_on >= (NOW() - ($2 || ' months')::interval)::date${ledger.where}
           ) x
       ) s
      GROUP BY s.key`,
    [...all, ...ledger.params]
  );
  const { rows: people } = await pool.query(
    `SELECT st.id, st.name, st.shop_id, st.active, st.commission_rate, sh.name AS shop_name
       FROM staff st LEFT JOIN shops sh ON sh.id = st.shop_id
      WHERE st.business_id = $1`,
    [req.user.businessId]
  );
  const listed = new Map(people.map(p => [String(p.name).trim().toLowerCase(), p]));
  const sold = new Map(rows.map(r => [r.key, r]));

  const build = (key, r, p) => {
    const gross = r ? Number(r.gross) : 0;
    const returned = r ? Number(r.returned) : 0;
    const net = gross - returned;
    const rate = p ? Number(p.commission_rate) || 0 : 0;
    return {
      name: p ? p.name : (r && r.name) || '',
      staffId: p ? p.id : (r ? r.staff_id : null),
      listed: !!p,
      active: p ? p.active : false,
      shopId: p ? p.shop_id : null,
      shopName: p ? (p.shop_name || '') : '',
      rate,
      entries: r ? r.entries : 0,
      soldUnits: r ? r.sold_units : 0,
      returnedUnits: r ? r.returned_units : 0,
      netUnits: r ? r.sold_units - r.returned_units : 0,
      gross, returned, net,
      commission: Math.round(net * rate) / 100,
      lastAt: r ? r.last_at : null,
    };
  };

  const items = [];
  // Everyone on the staff list, whether or not they sold anything in the
  // period; a person who has left appears only if they sold something.
  for (const [key, p] of listed) {
    const r = sold.get(key);
    if (!p.active && !r) continue;
    items.push(build(key, r, p));
  }
  // Names in the books that are not on the list: shown, so the totals still
  // add up, but earning nothing until someone adds them.
  for (const [key, r] of sold) {
    if (key === '' || listed.has(key)) continue;
    items.push(build(key, r, null));
  }
  items.sort((a, b) => b.net - a.net || a.name.localeCompare(b.name));

  const unnamed = sold.get('');
  const unnamedRow = unnamed ? build('', unnamed, null) : null;
  return { items, unnamed: unnamedRow };
}

app.get('/api/staff/summary', auth, requireAdmin, async (req, res) => {
  try {
    const { items, unnamed } = await staffSummaryRows(req);
    const all = unnamed ? [...items, unnamed] : items;
    const sum = (f) => all.reduce((n, i) => n + i[f], 0);
    res.json({
      items,
      unnamed,
      totals: {
        soldUnits: sum('soldUnits'), returnedUnits: sum('returnedUnits'),
        gross: sum('gross'), returned: sum('returned'), net: sum('net'),
        commission: items.reduce((n, i) => n + i.commission, 0),
        sellers: items.filter(i => i.soldUnits > 0).length,
      },
    });
  } catch (err) {
    logger.error('staff.summary.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/staff/summary.csv', auth, requireAdmin, async (req, res) => {
  try {
    const { items } = await staffSummaryRows(req);
    const body = csvDoc(
      ['Staff', 'Shop', 'Rate (%)', 'Sold (units)', 'Returned (units)', 'Gross (IDR)', 'Returned (IDR)', 'Net (IDR)', 'Commission (IDR)'],
      items.map(r => [r.name, r.shopName, r.rate, r.soldUnits, r.returnedUnits, r.gross, r.returned, r.net, r.commission])
    );
    sendCsv(res, `staff-${new Date().toISOString().slice(0, 10)}.csv`, body);
  } catch (err) {
    logger.error('staff.summary.csv.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/stock.csv', auth, requireAdmin, async (req, res) => {
  try {
    const params = [req.user.businessId];
    const ids = await scopeShopIds(req);
    let scope = '';
    if (ids) {
      params.push(ids);
      scope = ` AND si.shop_id = ANY($${params.length}::int[])`;
    }
    const { rows } = await pool.query(
      `SELECT si.*, sh.name AS shop_name FROM stock_items si JOIN shops sh ON sh.id = si.shop_id
       WHERE sh.business_id = $1${scope} ORDER BY sh.name, si.fabric, si.color, si.name`,
      params
    );
    const body = csvDoc(
      ['Shop', 'SKU', 'Item', 'Category', 'Fabric', 'Colour', 'Size', 'Qty', 'Low-stock at', 'Cost (IDR)', 'Price (IDR)', 'Supplier', 'Last sold'],
      rows.map(r => [r.shop_name, r.sku, r.name, r.category, r.fabric, r.color, r.size, r.qty, r.threshold,
        Number(r.cost || 0), Number(r.price || 0), r.supplier,
        r.last_sold_at ? new Date(r.last_sold_at).toISOString().slice(0, 10) : ''])
    );
    sendCsv(res, `stock-${new Date().toISOString().slice(0, 10)}.csv`, body);
  } catch (err) {
    logger.error('stock.csv.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── Shop keys ─────────────────────────────────────────────
// Which env var opens which shop, and — the part that matters — which
// configured codes open nothing at all. A code set for a shop key that no
// shop uses is silently ignored, which is exactly how a code meant for one
// shop ended up opening another. This makes that visible instead of leaving
// it to be discovered by someone trying to sell something.
//
// Secrets are never returned. Only whether one is set.
app.get('/api/admin/shop-keys', auth, requireAdmin, async (req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT id, name, code FROM shops WHERE business_id=$1 ORDER BY name',
      [req.user.businessId]
    );
    const used = new Set(rows.map(r => r.code).filter(Boolean));
    res.json({
      managerCodeConfigured: Boolean(ADMIN_CODE),
      shops: rows.map(r => ({
        id: r.id,
        name: r.name,
        key: r.code || null,
        envVar: r.code ? SHOP_CODE_PREFIX + r.code : null,
        // No key means no staff door — the manager code still reaches it.
        codeConfigured: Boolean(r.code && SHOP_CODES[r.code]),
      })),
      // Configured codes whose two letters match no shop. These do nothing.
      orphanedCodes: Object.keys(SHOP_CODES)
        .filter(k => !used.has(k))
        .map(k => SHOP_CODE_PREFIX + k)
        .sort(),
    });
  } catch (err) {
    logger.error('admin.shopkeys.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  }
});

const shopEditSchema = z.object({
  name: z.string().trim().min(1).max(120),
  code: z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/, 'Use two letters, e.g. RG')
    .nullable().optional()
    .or(z.literal('').transform(() => null)),
});

// Renaming a shop and setting its key are manager jobs, and doing them here
// rather than in a migration means the next shop does not need a code change.
app.put('/api/admin/shops/:id', auth, requireAdmin, validate(shopEditSchema), async (req, res) => {
  try {
    const { name, code } = req.body;
    const { rows: before } = await pool.query(
      'SELECT id, name, code FROM shops WHERE id=$1 AND business_id=$2',
      [req.params.id, req.user.businessId]
    );
    if (!before.length) return res.status(404).json({ error: 'Shop not found' });

    const { rows } = await pool.query(
      'UPDATE shops SET name=$1, code=$2 WHERE id=$3 AND business_id=$4 RETURNING *',
      [name, code || null, req.params.id, req.user.businessId]
    );
    const changed = [];
    if (before[0].name !== rows[0].name) changed.push(`name ${before[0].name} to ${rows[0].name}`);
    if ((before[0].code || '') !== (rows[0].code || '')) {
      changed.push(`key ${before[0].code || 'none'} to ${rows[0].code || 'none'}`);
    }
    if (changed.length) {
      await audit(req, { action: 'update', entity: 'shop', entityId: rows[0].id,
        summary: 'Shop ' + changed.join(', '), before: formatShop(before[0]), after: formatShop(rows[0]) });
    }
    res.json(formatShop(rows[0]));
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'Another shop already uses that key' });
    logger.error('admin.shopedit.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/admin/shops', auth, requireAdmin, validate(shopEditSchema), async (req, res) => {
  try {
    if (!req.user.businessId) return res.status(400).json({ error: 'No business' });
    const { name, code } = req.body;
    const { rows } = await pool.query(
      'INSERT INTO shops (business_id, name, address, code) VALUES ($1,$2,$3,$4) RETURNING *',
      [req.user.businessId, name, '', code || null]
    );
    await audit(req, { action: 'create', entity: 'shop', entityId: rows[0].id,
      summary: `Added shop ${rows[0].name}${rows[0].code ? ' (' + rows[0].code + ')' : ''}`,
      after: formatShop(rows[0]) });
    res.status(201).json(formatShop(rows[0]));
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'Another shop already uses that key' });
    logger.error('admin.shopcreate.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  }
});


// ═══════════════════════════════════════════════════════════
// STOCK TRANSFERS
// ═══════════════════════════════════════════════════════════
// Moving stock between shops, written down first and checked before it
// moves. The admin builds a list; nothing leaves the source until every
// line has been ticked off by somebody with the goods in front of them.
//
// The stock is deliberately NOT held back while the transfer is pending.
// Reserving it would mean the shop cannot sell a garment that is still on
// its own rail, which is worse than the alternative: the re-check at the
// moment of completion catches anything that sold in the meantime, and
// refuses the whole transfer rather than moving what is left.
//
// The whole list moves at once or not at all. Half a delivery landing is
// worse than none of it, because nobody can tell which half.
const TRANSFER_RESET_HOURS = 48;

// Ticks are not kept forever. A list left half-done for two days is a list
// somebody walked away from, and the safe assumption is that the ticks on it
// can no longer be trusted — so they are cleared and the count starts again.
// The transfer itself survives; only the checking is undone.
//
// Deliberately no countdown anywhere: a clock on the screen turns a careful
// job into a race, and the whole point of the checklist is that somebody
// looked properly.
async function resetStaleTransfers(client, businessId) {
  const { rows } = await client.query(
    `UPDATE stock_transfers
        SET resets_at = NOW() + ($2 || ' hours')::interval
      WHERE business_id = $1 AND status = 'pending' AND resets_at <= NOW()
      RETURNING id`,
    [businessId, String(TRANSFER_RESET_HOURS)]
  );
  if (!rows.length) return;
  const ids = rows.map(r => r.id);
  const { rowCount } = await client.query(
    `UPDATE stock_transfer_lines
        SET checked_at = NULL, checked_by = ''
      WHERE transfer_id = ANY($1::int[]) AND checked_at IS NOT NULL`,
    [ids]
  );
  logger.info('transfer.checks_reset', { transfers: ids.join(','), linesCleared: rowCount });
}

const transferLinesSql = `
  SELECT l.id, l.transfer_id, l.item_id, l.qty, l.checked_at, l.checked_by,
         si.sku, si.name, si.color, si.size, si.fabric, si.category,
         si.qty AS source_qty
    FROM stock_transfer_lines l
    JOIN stock_items si ON si.id = l.item_id
   WHERE l.transfer_id = ANY($1::int[])
   ORDER BY NULLIF(si.fabric,'') ASC NULLS LAST, si.name ASC, si.size ASC, l.id ASC
`;

const shapeLine = (r) => ({
  id: r.id,
  itemId: r.item_id,
  sku: r.sku,
  name: r.name,
  color: r.color || '',
  size: r.size || '',
  fabric: r.fabric || '',
  style: r.category || '',
  qty: r.qty,
  // What the source shop has right now, so a line that can no longer be
  // filled is visible on the list rather than only at the moment it fails.
  sourceQty: r.source_qty,
  short: r.source_qty < r.qty,
  checked: Boolean(r.checked_at),
  checkedAt: r.checked_at,
  checkedBy: r.checked_by || '',
});

// Everything still waiting to be checked. Open to staff as well as the
// admin: they are the ones standing at the rail counting.
app.get('/api/transfers', auth, async (req, res) => {
  const client = await pool.connect();
  try {
    await resetStaleTransfers(client, req.user.businessId);

    const { rows: transfers } = await client.query(
      `SELECT t.id, t.from_shop_id, t.to_shop_id, t.status, t.note,
              t.created_by, t.created_at, t.completed_at, t.completed_by,
              f.name AS from_name, d.name AS to_name
         FROM stock_transfers t
         JOIN shops f ON f.id = t.from_shop_id
         JOIN shops d ON d.id = t.to_shop_id
        WHERE t.business_id = $1 AND t.status = 'pending'
        ORDER BY t.created_at ASC`,
      [req.user.businessId]
    );
    if (!transfers.length) return res.json({ transfers: [] });

    const { rows: lines } = await client.query(transferLinesSql, [transfers.map(t => t.id)]);

    res.json({
      transfers: transfers.map(t => {
        const mine = lines.filter(l => l.transfer_id === t.id).map(shapeLine);
        return {
          id: t.id,
          from: { id: t.from_shop_id, name: t.from_name },
          to: { id: t.to_shop_id, name: t.to_name },
          note: t.note || '',
          createdBy: t.created_by || '',
          createdAt: t.created_at,
          lines: mine,
          totals: {
            lines: mine.length,
            checked: mine.filter(l => l.checked).length,
            pieces: mine.reduce((n, l) => n + l.qty, 0),
            short: mine.filter(l => l.short).length,
          },
        };
      }),
    });
  } catch (err) {
    logger.error('transfer.list.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  } finally {
    client.release();
  }
});

// Building the list. Admin only, and nothing moves here.
const transferSchema = z.object({
  fromShopId: z.coerce.number().int().positive(),
  toShopId: z.coerce.number().int().positive(),
  note: z.string().trim().max(300).optional().default(''),
  lines: z.array(z.object({
    itemId: z.coerce.number().int().positive(),
    qty: z.coerce.number().int().min(1).max(100000),
  })).min(1).max(500),
});

app.post('/api/transfers', auth, requireAdmin, validate(transferSchema), async (req, res) => {
  const client = await pool.connect();
  try {
    const { fromShopId, toShopId, note, lines } = req.body;
    if (fromShopId === toShopId) {
      return res.status(400).json({ error: 'Pick a different shop to send it to' });
    }

    const { rows: shops } = await client.query(
      'SELECT id, name FROM shops WHERE business_id = $1 AND id = ANY($2::int[])',
      [req.user.businessId, [fromShopId, toShopId]]
    );
    if (shops.length !== 2) return res.status(404).json({ error: 'Shop not found' });

    // One line per item, so adding the same garment twice adds up rather
    // than writing two lines that each look complete on their own.
    const wanted = new Map();
    for (const l of lines) wanted.set(l.itemId, (wanted.get(l.itemId) || 0) + l.qty);

    const { rows: items } = await client.query(
      `SELECT id, sku, name, qty FROM stock_items
        WHERE shop_id = $1 AND id = ANY($2::int[])`,
      [fromShopId, [...wanted.keys()]]
    );
    const byId = new Map(items.map(i => [i.id, i]));

    // Only what is actually there, and only as much of it as is there.
    const problems = [];
    for (const [itemId, qty] of wanted) {
      const item = byId.get(itemId);
      if (!item) { problems.push({ itemId, reason: 'notAtSource' }); continue; }
      if (item.qty < qty) {
        problems.push({ itemId, sku: item.sku, name: item.name, reason: 'notEnough', have: item.qty, wanted: qty });
      }
    }
    if (problems.length) {
      return res.status(400).json({ error: 'Some items are not in stock there', problems });
    }

    await client.query('BEGIN');
    const { rows: [transfer] } = await client.query(
      `INSERT INTO stock_transfers
         (business_id, from_shop_id, to_shop_id, note, created_by, resets_at)
       VALUES ($1,$2,$3,$4,$5, NOW() + ($6 || ' hours')::interval)
       RETURNING id, created_at`,
      [req.user.businessId, fromShopId, toShopId, note,
       req.user.email || 'admin', String(TRANSFER_RESET_HOURS)]
    );
    const ids = [...wanted.keys()];
    await client.query(
      `INSERT INTO stock_transfer_lines (transfer_id, item_id, qty)
       SELECT $1, UNNEST($2::int[]), UNNEST($3::int[])`,
      [transfer.id, ids, ids.map(i => wanted.get(i))]
    );
    await client.query('COMMIT');

    const from = shops.find(s => s.id === fromShopId);
    const to = shops.find(s => s.id === toShopId);
    await audit(req, {
      action: 'create', entity: 'transfer', entityId: transfer.id,
      summary: `Transfer of ${ids.length} products from ${from.name} to ${to.name}, waiting to be checked`,
      after: { from: from.name, to: to.name, lines: ids.length,
               pieces: [...wanted.values()].reduce((a, b) => a + b, 0) },
    });
    logger.warn('transfer.created', { id: transfer.id, from: from.name, to: to.name, lines: ids.length });

    res.status(201).json({ ok: true, id: transfer.id, lines: ids.length });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    logger.error('transfer.create.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  } finally {
    client.release();
  }
});

// Moves the goods. Called only once every line on the transfer is ticked.
// Runs inside the caller's transaction so the whole list lands together.
async function completeTransfer(client, req, transferId) {
  const { rows: [t] } = await client.query(
    `SELECT t.*, f.name AS from_name, d.name AS to_name
       FROM stock_transfers t
       JOIN shops f ON f.id = t.from_shop_id
       JOIN shops d ON d.id = t.to_shop_id
      WHERE t.id = $1 FOR UPDATE`,
    [transferId]
  );
  if (!t || t.status !== 'pending') return { moved: false };

  const { rows: lines } = await client.query(
    `SELECT l.id, l.item_id, l.qty, si.sku, si.name, si.category, si.fabric,
            si.print, si.size, si.color, si.brand, si.threshold, si.supplier,
            si.notes, si.image_url, si.price, si.cost, si.qty AS have
       FROM stock_transfer_lines l
       JOIN stock_items si ON si.id = l.item_id
      WHERE l.transfer_id = $1
      FOR UPDATE OF si`,
    [transferId]
  );

  // The last look before anything moves. Stock was never held back, so a
  // garment on this list may have been sold in the meantime — and moving
  // what is left of a checked list is exactly the silent wrong this whole
  // feature exists to avoid.
  const short = lines.filter(l => l.have < l.qty);
  if (short.length) {
    return {
      moved: false,
      short: short.map(l => ({ sku: l.sku, name: l.name, wanted: l.qty, have: l.have })),
    };
  }

  for (const l of lines) {
    const after = l.have - l.qty;
    await client.query(
      'UPDATE stock_items SET qty = $1, updated_at = NOW() WHERE id = $2',
      [after, l.item_id]
    );
    await client.query(
      `INSERT INTO stock_movements (item_id, shop_id, user_id, type, qty_change, qty_after, occurred_at, note)
       VALUES ($1,$2,$3,'transfer-out',$4,$5,NOW(),$6)`,
      [l.item_id, t.from_shop_id, req.user.id, -l.qty, after, `to ${t.to_name}`]
    );

    // The same garment at the destination, created if that shop has never
    // carried it. Matched on the code, which is the only thing that is
    // reliably the same in both places.
    const { rows: [dest] } = await client.query(
      `SELECT id, qty FROM stock_items WHERE shop_id = $1 AND UPPER(sku) = UPPER($2) LIMIT 1`,
      [t.to_shop_id, l.sku]
    );
    let destId, destAfter;
    if (dest) {
      destId = dest.id;
      destAfter = dest.qty + l.qty;
      await client.query(
        'UPDATE stock_items SET qty = $1, updated_at = NOW() WHERE id = $2',
        [destAfter, destId]
      );
    } else {
      destAfter = l.qty;
      const { rows: [made] } = await client.query(
        `INSERT INTO stock_items
           (shop_id, name, category, fabric, print, size, color, sku, brand,
            qty, threshold, supplier, notes, position, image_url, price, cost)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,
                 (SELECT COALESCE(MAX(position), -1) + 1 FROM stock_items WHERE shop_id = $1),
                 $14,$15,$16)
         RETURNING id`,
        [t.to_shop_id, l.name, l.category, l.fabric, l.print, l.size, l.color,
         l.sku, l.brand, l.qty, l.threshold, l.supplier, l.notes,
         l.image_url, l.price, l.cost]
      );
      destId = made.id;
    }
    await client.query(
      `INSERT INTO stock_movements (item_id, shop_id, user_id, type, qty_change, qty_after, occurred_at, note)
       VALUES ($1,$2,$3,'transfer-in',$4,$5,NOW(),$6)`,
      [destId, t.to_shop_id, req.user.id, l.qty, destAfter, `from ${t.from_name}`]
    );
  }

  await client.query(
    `UPDATE stock_transfers SET status = 'done', completed_at = NOW(), completed_by = $2
      WHERE id = $1`,
    [transferId, req.accessRole === 'admin' ? 'admin' : 'staff']
  );

  return {
    moved: true,
    from: t.from_name,
    to: t.to_name,
    lines: lines.length,
    pieces: lines.reduce((n, l) => n + l.qty, 0),
  };
}

// Ticking a line off, and un-ticking it. Open to everyone: the person with
// the garment in their hands is the one who should be ticking.
const checkTransferLine = async (req, res) => {
  const client = await pool.connect();
  try {
    const transferId = parseInt(req.params.id, 10);
    const lineId = parseInt(req.params.lineId, 10);
    if (!Number.isInteger(transferId) || !Number.isInteger(lineId)) {
      return res.status(400).json({ error: 'Bad request' });
    }
    // POST ticks, DELETE un-ticks. The verb decides, not the body.
    const on = req.method === 'POST';

    await resetStaleTransfers(client, req.user.businessId);
    await client.query('BEGIN');

    const { rows: [line] } = await client.query(
      `SELECT l.id FROM stock_transfer_lines l
         JOIN stock_transfers t ON t.id = l.transfer_id
        WHERE l.id = $1 AND l.transfer_id = $2
          AND t.business_id = $3 AND t.status = 'pending'`,
      [lineId, transferId, req.user.businessId]
    );
    if (!line) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'That transfer is no longer waiting to be checked' });
    }

    await client.query(
      on
        ? `UPDATE stock_transfer_lines SET checked_at = NOW(), checked_by = $2 WHERE id = $1`
        : `UPDATE stock_transfer_lines SET checked_at = NULL, checked_by = '' WHERE id = $1`,
      on ? [lineId, req.accessRole === 'admin' ? 'admin' : 'staff'] : [lineId]
    );

    // The last tick is what moves the goods. Nothing else does.
    const { rows: [remaining] } = await client.query(
      `SELECT COUNT(*) FILTER (WHERE checked_at IS NULL)::int AS left
         FROM stock_transfer_lines WHERE transfer_id = $1`,
      [transferId]
    );

    let result = { moved: false };
    if (remaining.left === 0) {
      result = await completeTransfer(client, req, transferId);
      if (!result.moved && result.short) {
        // Nothing moved, and the ticks stay as they are: the list is right,
        // the stock is not, and clearing the work would hide that.
        await client.query('COMMIT');
        return res.status(409).json({
          error: 'Some of this is no longer in stock at the shop it is coming from',
          short: result.short,
        });
      }
    }

    await client.query('COMMIT');

    if (result.moved) {
      await audit(req, {
        action: 'transfer', entity: 'transfer', entityId: transferId,
        summary: `Checked off and moved ${result.pieces} pieces `
          + `(${result.lines} products) from ${result.from} to ${result.to}`,
        after: result,
      });
      logger.warn('transfer.completed', { id: transferId, ...result });
    }

    res.json({ ok: true, checked: on, moved: result.moved, transfer: result.moved ? result : null });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    logger.error('transfer.check.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  } finally {
    client.release();
  }
};
app.post('/api/transfers/:id/lines/:lineId', auth, checkTransferLine);
app.delete('/api/transfers/:id/lines/:lineId', auth, checkTransferLine);

// Calling off a transfer that should not have been raised. Admin only —
// the person who can create one is the person who can withdraw it.
app.delete('/api/transfers/:id', auth, requireAdmin, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `UPDATE stock_transfers SET status = 'cancelled', completed_at = NOW()
        WHERE id = $1 AND business_id = $2 AND status = 'pending'
        RETURNING id`,
      [req.params.id, req.user.businessId]
    );
    if (!rows.length) return res.status(404).json({ error: 'Transfer not found' });
    await audit(req, {
      action: 'delete', entity: 'transfer', entityId: rows[0].id,
      summary: 'Called off a transfer before it was checked',
    });
    res.json({ ok: true });
  } catch (err) {
    logger.error('transfer.cancel.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ═══════════════════════════════════════════════════════════
// STOCK CHECK
// ═══════════════════════════════════════════════════════════
// A walk round the rail with a list: every item the system believes is in
// stock, ticked off once someone has laid eyes on it. Items at zero are not
// listed — there is nothing to go and look at.
//
// The round resets a week after it is finished rather than a week after it
// is started, so finishing early does not shorten the next one.
const CHECK_RESET_DAYS = 7;

// Clears the marks once the completed round has aged out. Called at the top
// of every read so the list is never stale, whether or not anyone has been
// near the app since the week elapsed.
async function expireStockCheck(client, shopId) {
  const { rows } = await client.query(
    `SELECT id, completed_at, clears_at FROM stock_check_rounds
     WHERE shop_id = $1 ORDER BY completed_at DESC LIMIT 1`,
    [shopId]
  );
  const round = rows[0];
  if (!round || new Date(round.clears_at) > new Date()) return round || null;

  await client.query('DELETE FROM stock_check_marks WHERE shop_id = $1', [shopId]);
  logger.info('stockcheck.round_expired', { shopId, roundId: round.id });
  return null;
}

// Everything on the rail, with whether it has been seen this round.
app.get('/api/stock-check', auth, async (req, res) => {
  const client = await pool.connect();
  try {
    const ids = await scopeShopIds(req);
    const params = [req.user.businessId];
    let scope = '';
    if (ids) {
      params.push(ids);
      scope = ` AND si.shop_id = ANY($${params.length}::int[])`;
    }

    // A round belongs to one shop, so expiry is per shop.
    const { rows: shopRows } = await client.query(
      ids
        ? 'SELECT id FROM shops WHERE business_id = $1 AND id = ANY($2::int[])'
        : 'SELECT id FROM shops WHERE business_id = $1',
      ids ? [req.user.businessId, ids] : [req.user.businessId]
    );
    let openRound = null;
    for (const s of shopRows) {
      const round = await expireStockCheck(client, s.id);
      if (round && (!openRound || new Date(round.clears_at) < new Date(openRound.clears_at))) {
        openRound = round;
      }
    }

    const { rows } = await client.query(
      `SELECT si.id, si.sku, si.name, si.color, si.size, si.fabric, si.category,
              si.qty, COALESCE(si.price,0) AS price, si.shop_id, sh.name AS shop_name,
              m.checked_at, m.staff_name AS checked_by, m.qty_at_check
       FROM stock_items si
       JOIN shops sh ON sh.id = si.shop_id
       LEFT JOIN stock_check_marks m ON m.item_id = si.id
       WHERE sh.business_id = $1 AND si.qty > 0${scope}
       ORDER BY si.fabric, si.color, si.name, si.size`,
      params
    );

    const items = rows.map(r => ({
      id: r.id,
      sku: r.sku,
      name: r.name,
      color: r.color || '',
      size: r.size || '',
      fabric: r.fabric || '',
      category: r.category || '',
      qty: r.qty,
      price: Number(r.price),
      shopId: r.shop_id,
      shopName: r.shop_name,
      checked: Boolean(r.checked_at),
      checkedAt: r.checked_at,
      checkedBy: r.checked_by || '',
      // What the count was when it was ticked. If the shelf has moved since,
      // the tick is still true of the moment it was made — but the person
      // reading the list should be able to see that it moved.
      qtyAtCheck: r.qty_at_check,
      movedSinceCheck: r.checked_at != null && r.qty_at_check != null && r.qty_at_check !== r.qty,
    }));

    const checked = items.filter(x => x.checked).length;
    res.json({
      items,
      total: items.length,
      checked,
      remaining: items.length - checked,
      resetDays: CHECK_RESET_DAYS,
      // Set only once a round is finished and waiting to clear.
      completedAt: openRound ? openRound.completed_at : null,
      clearsAt: openRound ? openRound.clears_at : null,
    });
  } catch (err) {
    logger.error('stockcheck.list.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  } finally {
    client.release();
  }
});

// Records a round as finished the moment the last item is ticked, so the week
// is counted from completion rather than from whenever someone next looks.
async function closeRoundIfComplete(client, shopId) {
  const { rows } = await client.query(
    `SELECT COUNT(*)::int AS total,
            COUNT(m.item_id)::int AS checked
     FROM stock_items si
     LEFT JOIN stock_check_marks m ON m.item_id = si.id
     WHERE si.shop_id = $1 AND si.qty > 0`,
    [shopId]
  );
  const { total, checked } = rows[0];
  if (!total || checked < total) return null;

  const { rows: made } = await client.query(
    `INSERT INTO stock_check_rounds (shop_id, items_checked, clears_at)
     VALUES ($1, $2, NOW() + ($3 || ' days')::interval)
     RETURNING id, completed_at, clears_at`,
    [shopId, checked, String(CHECK_RESET_DAYS)]
  );
  logger.info('stockcheck.round_completed', { shopId, items: checked });
  return made[0];
}

// Starting over before the week is up — for when a count went wrong and the
// whole walk needs doing again.
app.post('/api/stock-check/reset', auth, async (req, res) => {
  try {
    const ids = await scopeShopIds(req);
    const params = [req.user.businessId];
    let scope = '';
    if (ids) {
      params.push(ids);
      scope = ` AND id = ANY($${params.length}::int[])`;
    }
    const { rows: shops } = await pool.query(
      `SELECT id FROM shops WHERE business_id = $1${scope}`, params
    );
    for (const s of shops) {
      await pool.query('DELETE FROM stock_check_marks WHERE shop_id = $1', [s.id]);
      await pool.query('DELETE FROM stock_check_rounds WHERE shop_id = $1 AND clears_at > NOW()', [s.id]);
    }
    res.json({ ok: true });
  } catch (err) {
    logger.error('stockcheck.reset.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/stock-check/:itemId', auth, scopedItem, async (req, res) => {
  const client = await pool.connect();
  try {
    const staff = await resolveStaff(req.body.staffId, req.user.businessId);
    const { rows: item } = await client.query(
      'SELECT id, shop_id, qty FROM stock_items WHERE id = $1', [req.scopedItemId]
    );
    if (!item.length) return res.status(404).json({ error: 'Item not found' });
    if (item[0].qty <= 0) {
      return res.status(409).json({ error: 'That item is not in stock' });
    }

    await client.query(
      `INSERT INTO stock_check_marks (shop_id, item_id, qty_at_check, staff_id, staff_name)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (item_id) DO UPDATE
         SET checked_at = NOW(), qty_at_check = EXCLUDED.qty_at_check,
             staff_id = EXCLUDED.staff_id, staff_name = EXCLUDED.staff_name`,
      [item[0].shop_id, item[0].id, item[0].qty, staff.id, staff.name]
    );

    const round = await closeRoundIfComplete(client, item[0].shop_id);
    res.json({ ok: true, checked: true, roundCompleted: Boolean(round), round: round || null });
  } catch (err) {
    logger.error('stockcheck.mark.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  } finally {
    client.release();
  }
});

app.delete('/api/stock-check/:itemId', auth, scopedItem, async (req, res) => {
  try {
    const { rows } = await pool.query(
      'DELETE FROM stock_check_marks WHERE item_id = $1 RETURNING shop_id', [req.scopedItemId]
    );
    // Unticking reopens the round: a finished round that is no longer
    // finished should not still be counting down to its reset.
    if (rows.length) {
      await pool.query(
        `DELETE FROM stock_check_rounds
         WHERE shop_id = $1 AND clears_at > NOW()`,
        [rows[0].shop_id]
      );
    }
    res.json({ ok: true, checked: false });
  } catch (err) {
    logger.error('stockcheck.unmark.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ═══════════════════════════════════════════════════════════
// IMPORT STOCK
// ═══════════════════════════════════════════════════════════
// Loads a catalogue from the shop's own spreadsheet. Keyed on the code, so
// running it twice updates rather than duplicating — which matters, because
// the first run of an import of this size is rarely the last.
//
// Quantity comes from SALDO AKHIR alone. The sheet also carries SALDO AWAL,
// BRG MASUK and BRG KELUAR, and the identity
//     saldo awal + brg masuk − brg keluar = saldo akhir
// holds, so the closing figure is the only one that needs reading.
const FABRICS = require('./fabrics.js');
const importRowSchema = z.object({
  sku: z.string().trim().min(1).max(100),
  name: z.string().trim().min(1).max(200),
  style: z.string().trim().max(100).optional().default(''),
  fabric: z.string().trim().max(100).optional().default(''),
  color: z.string().trim().max(50).optional().default(''),
  size: z.string().trim().max(50).optional().default(''),
  price: z.coerce.number().min(0).max(1e12).optional().default(0),
  qty: z.coerce.number().int().min(0).max(1e6),
});
const importSchema = z.object({
  shopId: z.coerce.number().int().positive(),
  rows: z.array(importRowSchema).min(1).max(20000),
});

app.post('/api/admin/import-stock', auth, requireAdmin, validate(importSchema), async (req, res) => {
  const client = await pool.connect();
  try {
    const { shopId, rows } = req.body;

    const { rows: shop } = await client.query(
      'SELECT id, name FROM shops WHERE id = $1 AND business_id = $2',
      [shopId, req.user.businessId]
    );
    if (!shop.length) return res.status(404).json({ error: 'Shop not found' });

    // Last row wins on a repeated code, so a sheet with an accidental
    // duplicate lands one item rather than two fighting over the same code.
    const byCode = new Map();
    for (const r of rows) byCode.set(r.sku.toUpperCase(), r);
    const deduped = [...byCode.values()];

    await client.query('BEGIN');

    const { rows: existing } = await client.query(
      'SELECT id, sku FROM stock_items WHERE shop_id = $1', [shopId]
    );
    const idByCode = new Map(existing.map(e => [String(e.sku || '').toUpperCase(), e.id]));

    const { rows: posRows } = await client.query(
      'SELECT COALESCE(MAX(position), -1) + 1 AS p FROM stock_items WHERE shop_id = $1', [shopId]
    );
    let position = posRows[0].p;

    // A code another shop already stocks keeps that shop's spelling. The
    // sheets were written by different hands — "LADY DIANA'S DRESS" in one
    // and "LADY DIANA DRESS" in the shop's own list — and Quick check puts a
    // garment's sizes together by style, fabric and colour, so a differently
    // spelled copy lands on a card of its own and reads as stock that is
    // missing. The code is what the sheets agree on, so the catalogue decides
    // what the garment is called; the sheet decides how many and the price.
    const { rows: known } = await client.query(
      `SELECT DISTINCT ON (UPPER(si.sku))
              UPPER(si.sku) AS sku, si.name, si.category, si.fabric, si.color, si.size
         FROM stock_items si JOIN shops sh ON sh.id = si.shop_id
        WHERE sh.business_id = $1 AND si.shop_id <> $2 AND COALESCE(si.sku,'') <> ''
        ORDER BY UPPER(si.sku), si.shop_id`,
      [req.user.businessId, shopId]
    );
    const catalogue = new Map(known.map(k => [k.sku, k]));

    let created = 0, updated = 0;
    for (const sheetRow of deduped) {
      const cat = catalogue.get(sheetRow.sku.toUpperCase());
      const r = cat
        ? { ...sheetRow, name: cat.name || sheetRow.name, style: cat.category || sheetRow.style,
            fabric: cat.fabric || sheetRow.fabric, color: cat.color || sheetRow.color,
            size: cat.size || sheetRow.size }
        : sheetRow;
      const id = idByCode.get(r.sku.toUpperCase());
      // STYLE is the grouping the shop reads by — "all the Agustine dresses"
      // — and it fills the category. FABRIC is what the garment is made of,
      // and it must never be filled with the style: the shop browses by
      // fabric first, and a style name in that slot makes the fabric list
      // meaningless. A sheet without a fabric column leaves it blank, and
      // fabrics.js fills it in from the master workbook on the next boot.
      const style = r.style || '';
      const fabric = r.fabric || FABRICS[r.sku.toUpperCase()] || '';
      if (id) {
        await client.query(
          `UPDATE stock_items
             SET name=$1, category=$2, fabric=$3, color=$4, size=$5,
                 price=$6, qty=$7, updated_at=NOW()
           WHERE id=$8`,
          [r.name, style, fabric, r.color, r.size, r.price, r.qty, id]
        );
        updated++;
      } else {
        await client.query(
          `INSERT INTO stock_items
             (shop_id, name, category, fabric, print, size, color, sku, brand,
              qty, threshold, supplier, notes, position, image_url, price, cost)
           VALUES ($1,$2,$3,$4,'',$5,$6,$7,'',$8,3,'','',$9,'',$10,0)`,
          [shopId, r.name, style, fabric, r.size, r.color, r.sku, r.qty, position++, r.price]
        );
        created++;
      }
    }

    const inStock = deduped.filter(r => r.qty > 0).length;
    const pieces = deduped.reduce((n, r) => n + r.qty, 0);

    await client.query('COMMIT');

    await audit(req, {
      action: 'import', entity: 'stock_item',
      summary: `Imported ${deduped.length} products into ${shop[0].name}: `
        + `${created} new, ${updated} updated, ${pieces} pieces in stock`,
      after: { shop: shop[0].name, rows: deduped.length, created, updated, inStock, pieces },
    });
    logger.warn('stock.imported', { shopId, rows: deduped.length, created, updated, pieces });

    res.json({
      ok: true,
      shop: shop[0].name,
      received: rows.length,
      imported: deduped.length,
      duplicateCodes: rows.length - deduped.length,
      created,
      updated,
      inStock,
      pieces,
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    logger.error('stock.import.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  } finally {
    client.release();
  }
});

// ═══════════════════════════════════════════════════════════
// RESET STOCK DATA
// ═══════════════════════════════════════════════════════════
// Clears every product, every movement and every grouping, leaving the shops
// and the staff list standing. Meant for the point where trial data has to
// go before the real catalogue is loaded.
//
// This is not undoable and there is no soft-delete behind it, so it is gated
// three ways: the manager code, an exact confirmation phrase in the body, and
// a backup the browser downloads before it will call this at all.
const RESET_PHRASE = 'DELETE ALL STOCK';

// What is actually there, so the confirmation screen states real numbers
// rather than asking someone to destroy an unknown quantity.
app.get('/api/admin/data-counts', auth, requireAdmin, async (req, res) => {
  try {
    const businessId = req.user.businessId;
    // Optionally for one shop only, so the confirmation screen for clearing a
    // single shop states that shop's numbers, not the whole business's.
    const shopId = parseInt(req.query.shopId, 10);
    const scoped = Number.isInteger(shopId);
    const one = async (sql) => Number((await pool.query(
      sql + (scoped ? ' AND sh.id = $2' : ''),
      scoped ? [businessId, shopId] : [businessId]
    )).rows[0].n);
    res.json({
      items: await one(
        `SELECT COUNT(*)::int AS n FROM stock_items si
         JOIN shops sh ON sh.id = si.shop_id WHERE sh.business_id = $1`),
      movements: await one(
        `SELECT COUNT(*)::int AS n FROM stock_movements m
         JOIN shops sh ON sh.id = m.shop_id WHERE sh.business_id = $1`),
      groups: await one(
        `SELECT COUNT(*)::int AS n FROM item_groups g
         JOIN shops sh ON sh.id = g.shop_id WHERE sh.business_id = $1`),
      // The shop's own sales book, which a one-shop clear removes as well.
      sales: await one(
        `SELECT COUNT(*)::int AS n FROM imported_sales i
         JOIN shops sh ON sh.id = i.shop_id WHERE sh.business_id = $1`),
      // Kept by the reset — shown so it is clear what survives.
      shops: Number((await pool.query(`SELECT COUNT(*)::int AS n FROM shops WHERE business_id = $1`, [businessId])).rows[0].n),
      staff: Number((await pool.query(`SELECT COUNT(*)::int AS n FROM staff WHERE business_id = $1 AND active = TRUE`, [businessId])).rows[0].n),
    });
  } catch (err) {
    logger.error('admin.counts.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/admin/reset-stock', auth, requireAdmin, async (req, res) => {
  if (String(req.body && req.body.confirm) !== RESET_PHRASE) {
    return res.status(400).json({ error: `Type "${RESET_PHRASE}" to confirm` });
  }
  const client = await pool.connect();
  try {
    const businessId = req.user.businessId;
    await client.query('BEGIN');

    // Count before deleting, so the audit entry left behind can say how much
    // went. Afterwards there is nothing left to count.
    const count = async (sql) => Number((await client.query(sql, [businessId])).rows[0].n);
    const before = {
      items: await count(
        `SELECT COUNT(*)::int AS n FROM stock_items si
         JOIN shops sh ON sh.id = si.shop_id WHERE sh.business_id = $1`),
      movements: await count(
        `SELECT COUNT(*)::int AS n FROM stock_movements m
         JOIN shops sh ON sh.id = m.shop_id WHERE sh.business_id = $1`),
      groups: await count(
        `SELECT COUNT(*)::int AS n FROM item_groups g
         JOIN shops sh ON sh.id = g.shop_id WHERE sh.business_id = $1`),
    };

    // Movements first. They cascade from stock_items anyway, but deleting
    // them explicitly keeps the order obvious and the counts honest.
    await client.query(
      `DELETE FROM stock_movements WHERE shop_id IN (SELECT id FROM shops WHERE business_id = $1)`,
      [businessId]
    );
    await client.query(
      `DELETE FROM stock_items WHERE shop_id IN (SELECT id FROM shops WHERE business_id = $1)`,
      [businessId]
    );
    await client.query(
      `DELETE FROM item_groups WHERE shop_id IN (SELECT id FROM shops WHERE business_id = $1)`,
      [businessId]
    );

    // The old audit entries all point at items that no longer exist, so they
    // are cleared too — but the reset itself is recorded, because "where did
    // everything go" must always have an answer.
    await client.query(`DELETE FROM audit_log WHERE business_id = $1`, [businessId]);
    await client.query(
      `INSERT INTO audit_log (business_id, action, entity, summary, before_val, actor_role)
       VALUES ($1, 'reset', 'stock', $2, $3, $4)`,
      [businessId,
       `Cleared all stock: ${before.items} products, ${before.movements} movements, ${before.groups} groups. Shops and staff kept.`,
       JSON.stringify(before), req.accessRole]
    );

    await client.query('COMMIT');
    logger.warn('admin.reset_stock', { businessId, ...before });
    res.json({ ok: true, removed: before });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    logger.error('admin.reset.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  } finally {
    client.release();
  }
});

// ── Clear one shop's stock ────────────────────────────────
// For when a shop's list has to be rebuilt from its workbook: the stock, every
// movement, the groups, the shop's sales book, and any transfer that touches
// it. The other shops, the staff list and the audit trail are left alone, and
// the clear itself is recorded. Same confirmation phrase as the full reset.
app.post('/api/admin/reset-shop-stock', auth, requireAdmin, async (req, res) => {
  if (String(req.body && req.body.confirm) !== RESET_PHRASE) {
    return res.status(400).json({ error: `Type "${RESET_PHRASE}" to confirm` });
  }
  const shopId = parseInt(req.body && req.body.shopId, 10);
  if (!Number.isInteger(shopId)) return res.status(400).json({ error: 'Pick a shop' });
  const client = await pool.connect();
  try {
    const businessId = req.user.businessId;
    const { rows: shop } = await client.query(
      'SELECT id, name FROM shops WHERE id = $1 AND business_id = $2', [shopId, businessId]
    );
    if (!shop.length) return res.status(404).json({ error: 'Shop not found' });

    await client.query('BEGIN');
    const n = async (sql) => Number((await client.query(sql, [shopId])).rows[0].n);
    const before = {
      items: await n(`SELECT COUNT(*)::int AS n FROM stock_items WHERE shop_id = $1`),
      movements: await n(`SELECT COUNT(*)::int AS n FROM stock_movements WHERE shop_id = $1`),
      groups: await n(`SELECT COUNT(*)::int AS n FROM item_groups WHERE shop_id = $1`),
      sales: await n(`SELECT COUNT(*)::int AS n FROM imported_sales WHERE shop_id = $1`),
    };

    // Children before parents, so the order can be read and checked.
    await client.query(
      `DELETE FROM stock_transfers WHERE business_id = $2 AND (from_shop_id = $1 OR to_shop_id = $1)`,
      [shopId, businessId]);
    await client.query(`DELETE FROM stock_check_marks WHERE shop_id = $1`, [shopId]);
    await client.query(`DELETE FROM stock_check_rounds WHERE shop_id = $1`, [shopId]);
    await client.query(`DELETE FROM imported_sales WHERE shop_id = $1`, [shopId]);
    await client.query(`DELETE FROM stock_movements WHERE shop_id = $1`, [shopId]);
    await client.query(`DELETE FROM stock_items WHERE shop_id = $1`, [shopId]);
    await client.query(`DELETE FROM item_groups WHERE shop_id = $1`, [shopId]);

    await client.query(
      `INSERT INTO audit_log (business_id, action, entity, summary, before_val, actor_role)
       VALUES ($1, 'reset', 'stock', $2, $3, $4)`,
      [businessId,
       `Cleared ${shop[0].name}: ${before.items} products, ${before.movements} movements, ${before.groups} groups, ${before.sales} book sales. Other shops and staff kept.`,
       JSON.stringify({ shop: shop[0].name, ...before }), req.accessRole]
    );
    await client.query('COMMIT');
    logger.warn('admin.reset_shop_stock', { businessId, shopId, ...before });
    res.json({ ok: true, shop: shop[0].name, removed: before });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    logger.error('admin.reset_shop.error', { err: err.message });
    res.status(500).json({ error: 'Internal server error' });
  } finally {
    client.release();
  }
});

const PORT = process.env.PORT || 3000;
initDB()
  .then(() => app.listen(PORT, () => logger.info('server.started', { port: PORT, app: 'mitrasamadi' })))
  .catch(err => { logger.error('db.init.failed', { err: err.message, stack: err.stack }); process.exit(1); });
