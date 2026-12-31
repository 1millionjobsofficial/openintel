const express = require('express'), multer = require('multer'), cors = require('cors');
const { DatabaseSync } = require('node:sqlite');
const zlib = require('node:zlib'), { Readable, pipeline } = require('node:stream');
const crypto = require('node:crypto'), fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');

const { PAYSTACK_SECRET_KEY: PSK, ADMIN_EMAIL, ADMIN_PASSWORD, BASE_URL: URL_SET, RAILWAY_PUBLIC_DOMAIN: RD, DATA_DIR, RAILWAY_VOLUME_MOUNT_PATH: VOL, RAILWAY_ENVIRONMENT, PORT = 3000, DEV_FAKE_PAY, NODE_ENV } = process.env;
const BASE_URL = (URL_SET || (RD ? 'https://' + RD : 'http://localhost:' + PORT)).replace(/\/$/, '');
const PROD = NODE_ENV === 'production' || !!RAILWAY_ENVIRONMENT;
if (RAILWAY_ENVIRONMENT && !DATA_DIR && !VOL) throw new Error('Add a Railway volume first, or your data is lost on every deploy.');
const DATA = DATA_DIR || VOL || __dirname;
// Separate Frontend and Admin services. Each variable may list several addresses, comma separated.
const origins = v => String(v || '').split(',').map(s => s.trim()).filter(Boolean)
  .map(s => { try { return new URL(/^https?:\/\//.test(s) ? s : 'https://' + s).origin; }
    catch { throw new Error('FRONTEND_URL / ADMIN_URL is not a valid web address: ' + s); } });
const FRONTENDS = origins(process.env.FRONTEND_URL), ADMINS = origins(process.env.ADMIN_URL);
const PROXY_SECRET = process.env.PROXY_SECRET;
if (PROD && (!FRONTENDS.length || !ADMINS.length)) console.warn('FRONTEND_URL or ADMIN_URL is not set: that site cannot call this API from another address.');
if (RAILWAY_ENVIRONMENT && DATA_DIR && VOL && !path.resolve(DATA_DIR).startsWith(path.resolve(VOL))) console.warn('WARNING: DATA_DIR is outside the volume. Data will be lost on redeploy.');
const FEES = [20, 50]; // GH₵: local, international
const STATUSES = ['Submitted', 'Under review', 'Processing', 'Shortlisted', 'Interview', 'Offer', 'Rejected'];
const UP = path.join(DATA, 'uploads'); fs.mkdirSync(UP, { recursive: true });

const db = new DatabaseSync(path.join(DATA, 'data.db'));
db.exec(`
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, login TEXT UNIQUE, salt TEXT, hash TEXT, data TEXT DEFAULT '{}');
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user_id INTEGER, expires INTEGER);
CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY, grp TEXT, body TEXT);
CREATE TABLE IF NOT EXISTS apps(id INTEGER PRIMARY KEY, user_id INTEGER, job_id TEXT, form TEXT, cv_file TEXT, cv_name TEXT,
  fee INTEGER, paid INTEGER DEFAULT 0, withdrawn INTEGER DEFAULT 0, status TEXT DEFAULT 'Submitted', created TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS payments(ref TEXT PRIMARY KEY, app_id INTEGER);`);
const get = (q, ...a) => db.prepare(q).get(...a), all = (q, ...a) => db.prepare(q).all(...a), run = (q, ...a) => db.prepare(q).run(...a);

db.exec('CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY, v TEXT)');
if (!all('PRAGMA table_info(users)').some(c => c.name === 'blocked')) db.exec('ALTER TABLE users ADD COLUMN blocked INTEGER DEFAULT 0');
if (!all('PRAGMA table_info(apps)').some(c => c.name === 'note')) db.exec("ALTER TABLE apps ADD COLUMN note TEXT DEFAULT ''");
if (!all('PRAGMA table_info(users)').some(c => c.name === 'rhash')) db.exec('ALTER TABLE users ADD COLUMN rhash TEXT');
db.exec("UPDATE apps SET status='Under review' WHERE status='In review'");
if (!all('PRAGMA table_info(apps)').some(c => c.name === 'msg')) db.exec("ALTER TABLE apps ADD COLUMN msg TEXT DEFAULT ''");
if (!all('PRAGMA table_info(apps)').some(c => c.name === 'shown')) {
  db.exec('ALTER TABLE apps ADD COLUMN shown INTEGER DEFAULT 0'); // unpaid but visible to the applicant
  if (!PSK) db.exec('UPDATE apps SET shown=1');
}
// Fee on job approval: only for applications sent after applicants were asked to agree to it
for (const col of ['agreed', 'due_paid'])
  if (!all('PRAGMA table_info(apps)').some(c => c.name === col)) db.exec(`ALTER TABLE apps ADD COLUMN ${col} INTEGER DEFAULT 0`);
if (!all('PRAGMA table_info(apps)').some(c => c.name === 'due_amount')) // earlier applicants agreed to GH₵250
  db.exec('ALTER TABLE apps ADD COLUMN due_amount REAL DEFAULT 0; UPDATE apps SET due_amount=250 WHERE agreed=1');
const DEFAULTS = { approveLocal: 250, approveIntl: 250, payLater: false, banner: '', maintenance: false, maintenanceText: 'We are updating the site. Please come back soon.', signups: true, applications: true, feeLocal: FEES[0], feeIntl: FEES[1], whatsapp: '233539071126' };
const settings = () => ({ ...DEFAULTS, ...JSON.parse(get("SELECT v FROM settings WHERE k='site'")?.v || '{}') });

// Seed once with the jobs already written in the page
if (!get('SELECT 1 FROM jobs') && !get("SELECT 1 FROM settings WHERE k='seeded'")) {
  const src = fs.readFileSync(path.join(__dirname, '../frontend/index.html'), 'utf8').match(/var JOBS=(\{intl:\[[\s\S]*?\]\});/)[1];
  const seed = vm.runInNewContext('(' + src + ')');
  for (const grp of ['intl', 'local']) for (const j of seed[grp])
    run('INSERT INTO jobs VALUES(?,?,?)', j.id, grp, JSON.stringify({ pub: '2026-12-21', exp: '2027-01-31', ...j }));
}
run("INSERT OR IGNORE INTO settings VALUES('seeded','1')");
const job = id => { const r = get('SELECT body FROM jobs WHERE id=?', String(id)); return r && JSON.parse(r.body); };
const isLive = j => { const d = new Date().toISOString().slice(0, 10); return j && !j.closed && !(j.pub > d) && !(j.exp && j.exp < d); };

const app = express();
app.set('trust proxy', 1);

app.get('/api/health', (req, res) => res.json({ ok: true, status: 'API is running' }));

// CORS. Requests with no Origin (Paystack, curl, link clicks) pass. Unknown browser origins are refused,
// which also blocks cross-site form posts now that cookies can be SameSite=None.
app.use((req, res, next) => {
  const o = req.get('origin');
  const list = req.path.toLowerCase().startsWith('/api/admin') ? ADMINS : FRONTENDS;
  const self = req.protocol + '://' + req.get('host');
  if (o && o !== self && !list.includes(o)) return res.status(403).json({ error: 'This website address is not allowed to use the API: ' + o });
  cors({ origin: o || false, credentials: true, methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'], allowedHeaders: ['Content-Type'] })(req, res, next);
});

// Paystack webhook needs the raw body, so it comes before express.json()
app.post('/api/paystack/webhook', express.raw({ type: '*/*' }), async (req, res) => {
  if (!PSK) return res.sendStatus(503);
  const sig = crypto.createHmac('sha512', PSK).update(req.body).digest('hex');
  if (sig !== req.get('x-paystack-signature')) return res.sendStatus(401);
  const e = JSON.parse(req.body);
  if (e.event === 'charge.success') await verify(e.data.reference);
  res.sendStatus(200);
});
app.use(express.json({ limit: '50kb' }));
app.use((req, res, next) => { req.body ||= {}; next(); });

async function paystack(url, body) {
  const r = await fetch('https://api.paystack.co' + url, { method: body ? 'POST' : 'GET',
    headers: { Authorization: 'Bearer ' + PSK, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  const j = await r.json();
  if (!j.status) throw new Error(j.message);
  return j.data;
}
async function verify(ref) {
  if (String(ref).startsWith('due-')) {
    const id = Number(String(ref).split('-')[1]);
    const due = get('SELECT due_amount FROM apps WHERE id=?', id);
    if (!due) return false;
    const t = await paystack('/transaction/verify/' + encodeURIComponent(ref));
    if (t.status !== 'success' || t.currency !== 'GHS' || t.amount < Math.round(due.due_amount * 100)) return false;
    run('UPDATE apps SET due_paid=1 WHERE id=?', id); return true;
  }
  if (String(ref).startsWith('shop-')) {
    const o = get('SELECT * FROM orders WHERE ref=?', String(ref));
    if (!o) return false;
    const t = await paystack('/transaction/verify/' + encodeURIComponent(ref));
    if (t.status !== 'success' || t.currency !== 'GHS' || t.amount < Math.round(o.total * 100)) return false;
    run('UPDATE orders SET paid=1 WHERE id=?', o.id); return true;
  }
  const a = get('SELECT a.* FROM payments p JOIN apps a ON a.id=p.app_id WHERE p.ref=?', String(ref));
  if (!a) return false;
  const d = await paystack('/transaction/verify/' + encodeURIComponent(ref));
  if (d.status !== 'success' || d.currency !== 'GHS' || d.amount < a.fee * 100) return false;
  run('UPDATE apps SET paid=1, withdrawn=0 WHERE id=?', a.id);
  return true;
}

// Sessions
const cookie = (split, fallback) => ({ httpOnly: true, secure: PROD, sameSite: PROD && split.length ? 'none' : fallback, path: '/' });
const userCookie = cookie(FRONTENDS, 'lax'), adminCookie = cookie(ADMINS, 'strict');
function startSession(res, id) {
  const token = crypto.randomBytes(32).toString('hex');
  run('INSERT INTO sessions VALUES(?,?,?)', token, id, Date.now() + 7 * 864e5);
  res.cookie('sid', token, { ...userCookie, maxAge: 7 * 864e5 });
}
const token = req => (req.headers.cookie || '').match(/(?:^|; )sid=([a-f0-9]{64})/)?.[1] || '';
function auth(req, res, next) {
  const s = get('SELECT user_id FROM sessions WHERE token=? AND expires>?', token(req), Date.now());
  if (!s) return res.status(401).json({ error: 'Please log in.' });
  req.uid = s.user_id; next();
}
const tries = new Map();
function limit(req, res, next) {
  const ip = PROXY_SECRET && req.get('x-proxy-secret') === PROXY_SECRET ? req.get('x-client-ip') || req.ip : req.ip;
  const now = Date.now(), t = tries.get(ip);
  if (!t || t.until < now) tries.set(ip, { n: 1, until: now + 9e5 });
  else if (++t.n > 20) return res.status(429).json({ error: 'Too many attempts. Try again later.' });
  next();
}
const clean = v => String(v || '').trim().toLowerCase().replace(/[\s()-]/g, '').replace(/^\+?233(?=\d{9}$)/, '0');
const scrypt = (pw, salt) => new Promise((ok, no) => crypto.scrypt(pw, salt, 64, (e, k) => e ? no(e) : ok(k)));

// Recovery codes: shown once, only a fingerprint is stored, replaced after each use
const codeHash = c => crypto.createHash('sha256').update(String(c || '').toUpperCase().replace(/[^A-F0-9]/g, '')).digest('hex');
function newCode(uid) {
  const code = crypto.randomBytes(8).toString('hex').toUpperCase().match(/.{4}/g).join('-');
  run('UPDATE users SET rhash=? WHERE id=?', codeHash(code), uid);
  return code;
}
app.post('/api/recovery', limit, auth, async (req, res) => {
  const u = get('SELECT * FROM users WHERE id=?', req.uid), pw = String(req.body.password || '');
  const ok = pw.length <= 200 && crypto.timingSafeEqual(await scrypt(pw, u.salt), Buffer.from(u.hash, 'hex'));
  if (!ok) return res.status(400).json({ error: 'Wrong password.' });
  res.json({ code: newCode(u.id) });
});
app.post('/api/reset', limit, async (req, res) => {
  const pw = String(req.body.password || '');
  if (pw.length < 8 || pw.length > 200) return res.status(400).json({ error: 'Password must be at least 8 characters.' });
  const u = get('SELECT * FROM users WHERE login=?', clean(req.body.login));
  if (!u || u.blocked || u.rhash !== codeHash(req.body.code)) return res.status(400).json({ error: 'That login and recovery code do not match.' });
  const salt = crypto.randomBytes(16).toString('hex'), hash = (await scrypt(pw, salt)).toString('hex');
  // The old code is checked again here so it cannot be used twice at once
  if (!run('UPDATE users SET salt=?, hash=?, rhash=NULL WHERE id=? AND rhash=?', salt, hash, u.id, u.rhash).changes) return res.status(400).json({ error: 'That code was already used.' });
  run('DELETE FROM sessions WHERE user_id=?', u.id);
  startSession(res, u.id);
  res.json({ ok: true, code: newCode(u.id) });
});

app.post('/api/signup', limit, async (req, res) => {
  const site = settings();
  if (site.maintenance || !site.signups) return res.status(403).json({ error: 'New sign-ups are closed for now.' });
  const login = clean(req.body.login), pw = String(req.body.password || '');
  if (!/^(\S+@\S+\.\S+|\+?\d{9,15})$/.test(login)) return res.status(400).json({ error: 'Enter a valid email or phone number.' });
  if (pw.length < 8 || pw.length > 200) return res.status(400).json({ error: 'Password must be at least 8 characters.' });
  const salt = crypto.randomBytes(16).toString('hex'), hash = (await scrypt(pw, salt)).toString('hex');
  if (get('SELECT 1 FROM users WHERE login=?', login)) return res.status(409).json({ error: 'Account already exists. Log in instead.' });
  const uid = run('INSERT INTO users(login,salt,hash) VALUES(?,?,?)', login, salt, hash).lastInsertRowid;
  startSession(res, uid);
  res.json({ ok: true, code: newCode(uid) });
});
app.post('/api/login', limit, async (req, res) => {
  const pwIn = String(req.body.password || '');
  if (!clean(req.body.login) || !pwIn || pwIn.length > 200) return res.status(400).json({ error: 'Enter your email or phone number and password.' });
  const u = get('SELECT * FROM users WHERE login=?', clean(req.body.login));
  const ok = u && crypto.timingSafeEqual(await scrypt(String(req.body.password || ''), u.salt), Buffer.from(u.hash, 'hex'));
  if (!ok) return res.status(401).json({ error: 'Wrong login or password.' });
  if (u.blocked) return res.status(403).json({ error: 'This account is blocked. Contact support.' });
  startSession(res, u.id); res.json({ ok: true });
});
app.post('/api/logout', (req, res) => { run('DELETE FROM sessions WHERE token=?', token(req)); res.clearCookie('sid', userCookie).json({ ok: true }); });

app.get('/api/jobs', (req, res) => {
  const out = { intl: [], local: [] };
  for (const r of all('SELECT grp, body FROM jobs')) out[r.grp].push(JSON.parse(r.body));
  for (const g in out) out[g].sort((a, b) => (b.featured || 0) - (a.featured || 0));
  const site = settings();
  res.json({ jobs: out, fees: [site.feeLocal, site.feeIntl], site });
});
app.get('/api/me', auth, (req, res) => {
  const data = JSON.parse(get('SELECT data FROM users WHERE id=?', req.uid).data);
  const apps = all('SELECT * FROM apps WHERE user_id=? AND (paid=1 OR shown=1) AND withdrawn=0 ORDER BY id DESC', req.uid)
    .map(a => ({ key: String(a.id), id: a.job_id, status: a.status, msg: a.msg, dueAmount: a.due_amount, due: a.agreed && a.status === 'Offer' ? (a.due_paid ? 'paid' : 'due') : '', cv: a.cv_name,
      at: new Date(a.created + 'Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) }));
  res.json({ saved: data.saved || [], p: data.p || {}, apps });
});
app.put('/api/me', auth, (req, res) => {
  run('UPDATE users SET data=? WHERE id=?', JSON.stringify({ saved: req.body.saved, p: req.body.p }), req.uid);
  res.json({ ok: true });
});

// Apply and pay
const upload = multer({
  storage: multer.diskStorage({ destination: UP, filename: (q, f, cb) => cb(null, crypto.randomUUID() + path.extname(f.originalname).toLowerCase()) }),
  limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 20 },
  fileFilter: (q, f, cb) => cb(null, /\.(pdf|docx?)$/i.test(f.originalname))
});
app.post('/api/apply', auth, upload.single('cv'), async (req, res) => {
  const drop = () => req.file && fs.rmSync(req.file.path, { force: true });
  const fail = (code, error) => { drop(); res.status(code).json({ error }); };
  const { jobId, name, email, phone, address, gender, note, extra } = req.body;
  const site = settings();
  if (site.maintenance || !site.applications) return fail(403, 'Applications are closed for now.');
  const j = job(jobId);
  if (!isLive(j)) return fail(400, 'This job is closed.');
  if (!req.file || !name || !phone || !address || !/^\S+@\S+\.\S+$/.test(email || '')) return fail(400, 'Fill in every field and attach a PDF or Word CV.');
  const fake = !PSK && !PROD && DEV_FAKE_PAY === '1';
  if (!PSK && !fake && !site.payLater) return fail(503, 'Payments are not set up yet.');
  let a = get('SELECT * FROM apps WHERE user_id=? AND job_id=? AND (withdrawn=0 OR paid=1)', req.uid, jobId);
  if (a?.paid) return fail(409, a.withdrawn ? 'You withdrew this application. Contact support.' : 'You already applied.');
  const fee = j.appFee || (jobId[0] === 'i' ? site.feeIntl : site.feeLocal);
  const vals = [JSON.stringify({ name, email, phone, address, gender, note, extra }), req.file.filename, req.file.originalname, fee];
  if (a) { run('UPDATE apps SET form=?, cv_file=?, cv_name=?, fee=? WHERE id=?', ...vals, a.id); fs.rmSync(path.join(UP, a.cv_file), { force: true }); }
  else a = { id: run('INSERT INTO apps(form,cv_file,cv_name,fee,user_id,job_id) VALUES(?,?,?,?,?,?)', ...vals, req.uid, jobId).lastInsertRowid };
  const approval = jobId[0] === 'i' ? site.approveIntl : site.approveLocal; // fixed at the amount shown when applying
  run('UPDATE apps SET agreed=?, due_amount=? WHERE id=?', approval > 0 ? 1 : 0, approval, a.id);
  if (!PSK && !fake) { run('UPDATE apps SET shown=1 WHERE id=?', a.id); return res.json({ url: null, unpaid: true }); }
  if (!PSK) { run('UPDATE apps SET paid=1 WHERE id=?', a.id); return res.json({ url: null }); }
  const reference = 'mj-' + a.id + '-' + crypto.randomBytes(6).toString('hex');
  run('INSERT INTO payments VALUES(?,?)', reference, a.id);
  let d;
  try { d = await paystack('/transaction/initialize', { email, amount: fee * 100, currency: 'GHS', reference, callback_url: BASE_URL + '/pay/callback' }); }
  catch (e) { console.error(e); return res.status(502).json({ error: 'Could not start the payment. Please try again.' }); }
  res.json({ url: d.authorization_url });
});
app.get('/pay/callback', async (req, res) => {
  const ok = await verify(req.query.reference);
  const shop = String(req.query.reference).startsWith('shop-');
  const shopPage = String(req.query.reference).startsWith('shop-') ? '/shop.html' : '/';
  res.redirect((FRONTENDS[0] || '') + shopPage + '?paid=' + (ok ? 1 : 0) + (shop ? '#orders' : '#intl-apps'));
});
app.delete('/api/applications/:jobId', auth, (req, res) => {
  run('UPDATE apps SET withdrawn=1 WHERE user_id=? AND job_id=?', req.uid, req.params.jobId); res.json({ ok: true });
});

// Admin: own login, own cookie, own session table
db.exec('CREATE TABLE IF NOT EXISTS admin_sessions(token TEXT PRIMARY KEY, expires INTEGER)');
const has = (t, col) => all(`PRAGMA table_info(${t})`).some(c => c.name === col);
db.exec('CREATE TABLE IF NOT EXISTS staff(id INTEGER PRIMARY KEY, email TEXT UNIQUE, salt TEXT, hash TEXT)');
if (!has('admin_sessions', 'staff_id')) db.exec('ALTER TABLE admin_sessions ADD COLUMN staff_id INTEGER');
if (!has('apps', 'seen')) db.exec('ALTER TABLE apps ADD COLUMN seen INTEGER DEFAULT 0; UPDATE apps SET seen=1');
const same = (x, y) => crypto.timingSafeEqual(...[x, y].map(v => crypto.createHash('sha256').update(String(v || '')).digest()));
const adminToken = req => (req.headers.cookie || '').match(/(?:^|; )asid=([a-f0-9]{64})/)?.[1] || '';
app.post('/api/admin/login', limit, async (req, res) => {
  const okEmail = same(req.body.email, ADMIN_EMAIL), okPw = same(req.body.password, ADMIN_PASSWORD);
  let staffId = null;
  if (!ADMIN_EMAIL || !ADMIN_PASSWORD || !okEmail || !okPw) {
    const s = get('SELECT * FROM staff WHERE email=?', String(req.body.email || '').trim().toLowerCase()), pw = String(req.body.password || '');
    if (!s || pw.length > 200 || !crypto.timingSafeEqual(await scrypt(pw, s.salt), Buffer.from(s.hash, 'hex'))) return res.status(401).json({ error: 'Wrong email or password.' });
    staffId = s.id;
  }
  const t = crypto.randomBytes(32).toString('hex');
  run('INSERT INTO admin_sessions(token,expires,staff_id) VALUES(?,?,?)', t, Date.now() + 8 * 36e5, staffId);
  res.cookie('asid', t, { ...adminCookie, maxAge: 8 * 36e5 }).json({ ok: true });
});
// Staff may only work on applications. Anything not listed here is for the owner.
const STAFF_MAY = [/^GET \/overview$/, /^GET \/applications\/\d+\/cv$/, /^PATCH \/applications(\/\d+)?$/, /^POST \/logout$/];
app.use('/api/admin', (req, res, next) => {
  const s = get('SELECT staff_id FROM admin_sessions WHERE token=? AND expires>?', adminToken(req), Date.now());
  if (!s) return res.status(401).json({ error: 'Please log in.' });
  req.staff = s.staff_id !== null;
  if (req.staff && !STAFF_MAY.some(r => r.test(req.method + ' ' + req.path))) return res.status(403).json({ error: 'Only the owner can do this.' });
  next();
});
app.post('/api/admin/logout', (req, res) => { run('DELETE FROM admin_sessions WHERE token=?', adminToken(req)); res.clearCookie('asid', adminCookie).json({ ok: true }); });
app.get('/api/admin/overview', (req, res) => res.json({
  statuses: STATUSES,
  owner: !req.staff,
  users: get('SELECT COUNT(*) n FROM users').n,
  revenue: req.staff ? null : get('SELECT COALESCE(SUM(fee),0) n FROM apps WHERE paid=1').n,
  jobs: all('SELECT body FROM jobs').map(r => JSON.parse(r.body)),
  apps: all('SELECT id, job_id, form, fee, status, withdrawn, created, paid, note AS adminNote, msg, seen, agreed, due_paid, due_amount, cv_name FROM apps ORDER BY id DESC')
    .map(({ form, ...a }) => ({ ...a, ...JSON.parse(form), job: job(a.job_id)?.t || a.job_id }))
}));
app.get('/api/admin/applications/:id/cv', (req, res) => {
  const a = get('SELECT * FROM apps WHERE id=?', req.params.id);
  if (!a) return res.sendStatus(404);
  const file = path.join(UP, a.cv_file);
  if (req.query.view && a.cv_file.endsWith('.pdf')) return res.type('pdf').set('Content-Disposition', 'inline').sendFile(path.resolve(file));
  res.download(file, a.cv_name);
});
app.patch('/api/admin/applications/:id', (req, res) => {
  const { status, note, paid, msg, seen } = req.body;
  if (paid !== undefined && req.staff) return res.status(403).json({ error: 'Only the owner can mark payments.' });
  if (seen === true) run('UPDATE apps SET seen=1 WHERE id=?', req.params.id);
  if (msg !== undefined) run('UPDATE apps SET msg=? WHERE id=?', String(msg).trim().slice(0, 500), req.params.id);
  if (status !== undefined && !STATUSES.includes(status)) return res.status(400).json({ error: 'Unknown status.' });
  if (status !== undefined) run('UPDATE apps SET status=? WHERE id=?', status, req.params.id);
  if (note !== undefined) run('UPDATE apps SET note=? WHERE id=?', String(note).slice(0, 2000), req.params.id);
  if (paid === true) run('UPDATE apps SET paid=1 WHERE id=?', req.params.id);
  if (req.body.duePaid === true) {
    if (req.staff) return res.status(403).json({ error: 'Only the owner can mark payments.' });
    run('UPDATE apps SET due_paid=1 WHERE id=? AND agreed=1', req.params.id);
  }
  res.json({ ok: true });
});
app.put('/api/admin/jobs/:id', (req, res) => {
  const id = req.params.id;
  if (!/^[il][\w]{1,20}$/.test(id)) return res.status(400).json({ error: 'Id must start with i or l' });
  if ('appFee' in req.body && !(Number.isInteger(req.body.appFee) && req.body.appFee >= 1 && req.body.appFee <= 100000)) return res.status(400).json({ error: 'Enter the application fee as a whole number of at least 1.' });
  delete req.body.image; // pictures are set only by the upload route
  const j = { pub: new Date().toISOString().slice(0, 10), ...job(id), ...req.body, id };
  if (['t', 'co', 'loc', 'cat', 'type', 'pay', 'd'].some(k => typeof j[k] !== 'string' || !j[k].trim())) return res.status(400).json({ error: 'Fill in all job fields.' });
  run('INSERT OR REPLACE INTO jobs VALUES(?,?,?)', id, id[0] === 'i' ? 'intl' : 'local', JSON.stringify(j));
  res.json({ ok: true });
});

app.get('/api/admin/settings', (req, res) => res.json(settings()));
app.put('/api/admin/settings', (req, res) => {
  const next = settings();
  for (const k in DEFAULTS) {
    if (!(k in req.body)) continue;
    const v = req.body[k], type = typeof DEFAULTS[k];
    if (type === 'number' && !(Number.isInteger(v) && v >= (k.startsWith('approve') ? 0 : 1) && v <= 100000)) return res.status(400).json({ error: 'Enter fees as whole numbers.' });
    if (typeof v !== type || String(v).length > 500) return res.status(400).json({ error: 'Invalid value for ' + k });
    next[k] = v;
  }
  run("INSERT OR REPLACE INTO settings VALUES('site',?)", JSON.stringify(next));
  res.json(next);
});
app.get('/api/admin/users', (req, res) => res.json(all('SELECT id, login, blocked, (SELECT COUNT(*) FROM apps a WHERE a.user_id=users.id AND paid=1) apps FROM users ORDER BY id DESC')));
app.patch('/api/admin/users/:id', async (req, res) => {
  const id = Number(req.params.id), { blocked, password } = req.body;
  if (password !== undefined) {
    const pw = String(password);
    if (pw.length < 8 || pw.length > 200) return res.status(400).json({ error: 'Password must be at least 8 characters.' });
    const salt = crypto.randomBytes(16).toString('hex');
    run('UPDATE users SET salt=?, hash=? WHERE id=?', salt, (await scrypt(pw, salt)).toString('hex'), id);
  }
  if (blocked !== undefined) run('UPDATE users SET blocked=? WHERE id=?', blocked ? 1 : 0, id);
  run('DELETE FROM sessions WHERE user_id=?', id); res.json({ ok: true });
});
function removeApps(where, value) {
  for (const a of all('SELECT id, cv_file FROM apps WHERE ' + where, value)) {
    fs.rmSync(path.join(UP, a.cv_file), { force: true });
    run('DELETE FROM payments WHERE app_id=?', a.id); run('DELETE FROM apps WHERE id=?', a.id);
  }
}
app.delete('/api/admin/users/:id', (req, res) => {
  const id = Number(req.params.id);
  run('DELETE FROM reviews WHERE user_id=?', id); run('DELETE FROM orders WHERE user_id=?', id); removeApps('user_id=?', id); run('DELETE FROM sessions WHERE user_id=?', id); run('DELETE FROM users WHERE id=?', id);
  res.json({ ok: true });
});
app.delete('/api/admin/applications/:id', (req, res) => { removeApps('id=?', Number(req.params.id)); res.json({ ok: true }); });
app.delete('/api/admin/jobs/:id', (req, res) => { const old = job(req.params.id); if (old?.image) fs.rmSync(path.join(UP, path.basename(old.image)), { force: true }); run('DELETE FROM jobs WHERE id=?', req.params.id); res.json({ ok: true }); });

app.patch('/api/admin/applications', (req, res) => {
  const { ids, status } = req.body;
  if (!STATUSES.includes(status) || !Array.isArray(ids) || !ids.length || ids.length > 500 || !ids.every(Number.isInteger)) return res.status(400).json({ error: 'Choose applications and a status.' });
  for (const id of ids) run('UPDATE apps SET status=?, seen=1 WHERE id=?', status, id);
  res.json({ ok: true });
});
app.get('/api/admin/staff', (req, res) => res.json(all('SELECT id, email FROM staff')));
app.post('/api/admin/staff', async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase(), pw = String(req.body.password || '');
  if (!/^\S+@\S+\.\S+$/.test(email) || pw.length < 10 || pw.length > 200) return res.status(400).json({ error: 'Enter an email and a password of 10 or more characters.' });
  const salt = crypto.randomBytes(16).toString('hex'), hash = (await scrypt(pw, salt)).toString('hex');
  if (email === String(ADMIN_EMAIL).toLowerCase() || get('SELECT 1 FROM staff WHERE email=?', email)) return res.status(409).json({ error: 'That email is already in use.' });
  run('INSERT INTO staff(email,salt,hash) VALUES(?,?,?)', email, salt, hash); res.json({ ok: true });
});
app.delete('/api/admin/staff/:id', (req, res) => {
  run('DELETE FROM admin_sessions WHERE staff_id=?', Number(req.params.id)); run('DELETE FROM staff WHERE id=?', Number(req.params.id)); res.json({ ok: true });
});
// Backup: a zip (no compression) of a clean database copy plus every CV
app.get('/api/admin/backup', async (req, res) => {
  const copy = path.join(DATA, 'backup-' + crypto.randomUUID() + '.db');
  db.prepare('VACUUM INTO ?').run(copy);
  const files = [['data.db', copy], ...fs.readdirSync(UP).map(f => ['uploads/' + f, path.join(UP, f)])];
  const u16 = n => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; }, u32 = n => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; };
  async function* zip() {
    const index = []; let offset = 0;
    for (const [name, file] of files) {
      const body = await fs.promises.readFile(file).catch(() => null); if (!body) continue;
      const n = Buffer.from(name), meta = Buffer.concat([u16(20), u16(0), u16(0), u32(0x00210000), u32(zlib.crc32(body)), u32(body.length), u32(body.length), u16(n.length), u16(0)]);
      index.push(Buffer.concat([u32(0x02014b50), u16(20), meta, u16(0), u16(0), u16(0), u32(0), u32(offset), n]));
      yield Buffer.concat([u32(0x04034b50), meta, n]); yield body;
      offset += 30 + n.length + body.length;
    }
    const dir = Buffer.concat(index);
    yield Buffer.concat([dir, u32(0x06054b50), u32(0), u16(index.length), u16(index.length), u32(dir.length), u32(offset), u16(0)]);
  }
  res.attachment('backup-' + new Date().toISOString().slice(0, 10) + '.zip');
  pipeline(Readable.from(zip()), res, () => fs.rmSync(copy, { force: true }));
});

// Shop
const ORDER_STATUSES = ['New', 'Processing', 'On the way', 'Delivered', 'Cancelled'];
db.exec(`CREATE TABLE IF NOT EXISTS products(id INTEGER PRIMARY KEY, name TEXT, info TEXT, price REAL, image TEXT, active INTEGER DEFAULT 1);
CREATE TABLE IF NOT EXISTS orders(id INTEGER PRIMARY KEY, user_id INTEGER, item TEXT, qty INTEGER, total REAL, name TEXT, phone TEXT, email TEXT, address TEXT,
  ref TEXT, paid INTEGER DEFAULT 0, status TEXT DEFAULT 'New', created TEXT DEFAULT CURRENT_TIMESTAMP);`);
for (const [col, type] of [['category', "TEXT DEFAULT ''"], ['oldprice', 'REAL'], ['soldout', 'INTEGER DEFAULT 0']])
  if (!has('products', col)) db.exec(`ALTER TABLE products ADD COLUMN ${col} ${type}`);
if (!has('orders', 'note')) db.exec("ALTER TABLE orders ADD COLUMN note TEXT DEFAULT ''");
if (!has('products', 'unit')) db.exec("ALTER TABLE products ADD COLUMN unit TEXT DEFAULT ''");
// The shop is general. Hide (not delete) the flooring samples an earlier version added; "Show" in the admin brings one back.
if (!get("SELECT 1 FROM settings WHERE k='samplesHidden'")) {
  for (const [name, price] of [['Epoxy Flooring', 350], ['Self-Leveling Epoxy', 400], ['Roller Epoxy', 300], ['Tiles (Normal)', 120], ['Wooden Flooring', 180], ['SPS Tiles', 150]])
    run("UPDATE products SET active=0 WHERE name=? AND price=? AND unit='m²' AND info=''", name, price);
  run("INSERT INTO settings VALUES('samplesHidden','1')");
}
const picture = multer({ storage: multer.diskStorage({ destination: UP, filename: (q, f, cb) => cb(null, crypto.randomUUID() + path.extname(f.originalname).toLowerCase()) }),
  limits: { fileSize: 2 * 1024 * 1024, files: 1, fields: 10 }, fileFilter: (q, f, cb) => cb(null, /\.(jpe?g|png|webp)$/i.test(f.originalname)) });
app.get('/api/shop', (req, res) => res.json(all('SELECT id, name, info, price, unit, category, oldprice, soldout, image IS NOT NULL AS hasImage FROM products WHERE active=1 ORDER BY id DESC')));
app.get('/api/shop/image/:id', (req, res) => {
  const p = get('SELECT image FROM products WHERE id=?', req.params.id);
  p?.image ? res.sendFile(path.resolve(UP, p.image)) : res.sendStatus(404);
});
app.get('/api/shop/orders', auth, (req, res) => res.json(all('SELECT id, item, qty, total, paid, status, note, created, name, phone, address, town, fee, lines FROM orders WHERE user_id=? ORDER BY id DESC', req.uid)));
app.post('/api/shop/orders/:id/cancel', auth, (req, res) => {
  const done = run("UPDATE orders SET status='Cancelled' WHERE id=? AND user_id=? AND status='New' AND paid=0", req.params.id, req.uid);
  done.changes ? res.json({ ok: true }) : res.status(400).json({ error: 'This order can no longer be cancelled. Please contact us.' });
});
app.post('/api/shop/order', auth, async (req, res) => {
  if (settings().maintenance) return res.status(403).json({ error: 'The shop is closed for now.' });
  const wanted = Array.isArray(req.body.items) ? req.body.items : [];
  const [name, phone, email, address] = ['name', 'phone', 'email', 'address'].map(k => String(req.body[k] || '').trim().slice(0, 300));
  if (!wanted.length || wanted.length > 30) return res.status(400).json({ error: 'Your cart is empty.' });
  const lines = [];
  for (const w of wanted) {
    const p = get('SELECT * FROM products WHERE id=? AND active=1 AND soldout=0', Number(w?.id)), n = Number(w?.qty);
    if (!p || !Number.isInteger(n) || n < 1 || n > 2000) return res.status(400).json({ error: 'Something in your cart is no longer available. Go back and check it.' });
    lines.push({ p, n });
  }
  if (!name || !phone || !address || !/^\S+@\S+\.\S+$/.test(email)) return res.status(400).json({ error: 'Fill in every field.' });
  const item = lines.map(l => `${l.n} × ${l.p.name}${l.p.unit ? ' (per ' + l.p.unit + ')' : ''}`).join(', '), qty = lines.reduce((t, l) => t + l.n, 0);
  let town = null;
  if (get('SELECT 1 FROM towns')) {
    town = get('SELECT * FROM towns WHERE id=?', Number(req.body.town));
    if (!town) return res.status(400).json({ error: 'Choose your delivery town.' });
  }
  const total = Math.round((lines.reduce((t, l) => t + l.p.price * l.n, 0) + (town?.fee || 0)) * 100) / 100;
  const id = run('INSERT INTO orders(user_id,item,qty,total,name,phone,email,address) VALUES(?,?,?,?,?,?,?,?)', req.uid, item, qty, total, name, phone, email, address).lastInsertRowid;
  run('UPDATE orders SET town=?, fee=?, lines=? WHERE id=?', town?.name || '', town?.fee || 0, JSON.stringify(lines.map(l => ({ id: l.p.id, name: l.p.name, qty: l.n, price: l.p.price }))), id);
  if (!PSK) return res.json({ url: null });
  const reference = 'shop-' + id + '-' + crypto.randomBytes(6).toString('hex');
  run('UPDATE orders SET ref=? WHERE id=?', reference, id);
  try { res.json({ url: (await paystack('/transaction/initialize', { email, amount: Math.round(total * 100), currency: 'GHS', reference, callback_url: BASE_URL + '/pay/callback' })).authorization_url }); }
  catch (e) { console.error(e); res.status(502).json({ error: 'Your order was saved, but payment could not start. We will contact you.' }); }
});
// Admin side of the shop (owner only)
app.get('/api/admin/shop', (req, res) => res.json({ statuses: ORDER_STATUSES,
  products: all('SELECT id, name, info, price, unit, category, oldprice, soldout, active FROM products ORDER BY id DESC'), orders: all('SELECT * FROM orders ORDER BY id DESC') }));
app.post('/api/admin/products', picture.single('image'), (req, res) => {
  const { id, name, info = '' } = req.body, price = Number(req.body.price), image = req.file?.filename;
  const old = id && get('SELECT * FROM products WHERE id=?', Number(id));
  if (!String(name || '').trim() || !(price > 0 && price <= 1e6) || (id && !old)) { if (image) fs.rmSync(req.file.path, { force: true }); return res.status(400).json({ error: 'Enter a name and a price.' }); }
  const values = [String(name).trim().slice(0, 100), String(info).slice(0, 1000), price];
  if (!old) run('INSERT INTO products(name,info,price,image) VALUES(?,?,?,?)', ...values, image || null);
  else { run('UPDATE products SET name=?, info=?, price=?, image=? WHERE id=?', ...values, image || old.image, old.id); if (image && old.image) fs.rmSync(path.join(UP, old.image), { force: true }); }
  const was = Number(req.body.oldprice);
  if ('unit' in req.body) run('UPDATE products SET unit=? WHERE id=?', String(req.body.unit).trim().slice(0, 10), old ? old.id : get('SELECT MAX(id) id FROM products').id);
  run('UPDATE products SET category=?, oldprice=? WHERE id=?', String(req.body.category || '').trim().slice(0, 40), was > price && was <= 1e6 ? was : null, old ? old.id : get('SELECT MAX(id) id FROM products').id);
  res.json({ ok: true });
});
app.patch('/api/admin/products/:id', (req, res) => {
  for (const k of ['active', 'soldout']) if (k in req.body) run(`UPDATE products SET ${k}=? WHERE id=?`, req.body[k] ? 1 : 0, req.params.id); res.json({ ok: true }); });
app.delete('/api/admin/products/:id', (req, res) => {
  const p = get('SELECT image FROM products WHERE id=?', req.params.id);
  if (p?.image) fs.rmSync(path.join(UP, p.image), { force: true });
  run('DELETE FROM reviews WHERE product_id=?', req.params.id); run('DELETE FROM products WHERE id=?', req.params.id); res.json({ ok: true });
});
app.patch('/api/admin/orders/:id', (req, res) => {
  const { status, paid, note } = req.body;
  if (note !== undefined) run('UPDATE orders SET note=? WHERE id=?', String(note).trim().slice(0, 500), req.params.id);
  if (status !== undefined && !ORDER_STATUSES.includes(status)) return res.status(400).json({ error: 'Unknown status.' });
  if (status !== undefined) run('UPDATE orders SET status=? WHERE id=?', status, req.params.id);
  if (paid === true) run('UPDATE orders SET paid=1 WHERE id=?', req.params.id);
  res.json({ ok: true });
});

// Job pictures
function setJobImage(id, file) {
  const j = job(id);
  if (j.image) fs.rmSync(path.join(UP, path.basename(j.image)), { force: true });
  if (file) j.image = file; else delete j.image;
  run('UPDATE jobs SET body=? WHERE id=?', JSON.stringify(j), id);
}
app.get('/api/jobs/:id/image', (req, res) => {
  const image = job(req.params.id)?.image;
  image ? res.sendFile(path.resolve(UP, path.basename(image))) : res.sendStatus(404);
});
app.post('/api/admin/jobs/:id/image', picture.single('image'), (req, res) => {
  if (!req.file || !job(req.params.id)) { if (req.file) fs.rmSync(req.file.path, { force: true }); return res.status(400).json({ error: 'Choose a JPG, PNG or WebP picture.' }); }
  setJobImage(req.params.id, req.file.filename); res.json({ ok: true });
});
app.delete('/api/admin/jobs/:id/image', (req, res) => { if (job(req.params.id)) setJobImage(req.params.id); res.json({ ok: true }); });

app.post('/api/applications/:job/pay-fee', auth, async (req, res) => {
  const a = get("SELECT id, form, due_amount FROM apps WHERE user_id=? AND job_id=? AND withdrawn=0 AND agreed=1 AND due_paid=0 AND status='Offer' ORDER BY id DESC", req.uid, req.params.job);
  if (!a) return res.status(400).json({ error: 'There is nothing to pay on this application.' });
  if (!PSK) return res.status(503).json({ error: 'Online payment is not ready. Please contact us to pay.' });
  const reference = 'due-' + a.id + '-' + crypto.randomBytes(6).toString('hex');
  try { res.json({ url: (await paystack('/transaction/initialize', { email: JSON.parse(a.form).email, amount: Math.round(a.due_amount * 100), currency: 'GHS', reference, callback_url: BASE_URL + '/pay/callback' })).authorization_url }); }
  catch (e) { console.error(e); res.status(502).json({ error: 'Could not start the payment. Please try again.' }); }
});

// Visitor statistics (days are in UTC, which is Ghana time)
db.exec('CREATE TABLE IF NOT EXISTS visits(day TEXT, visitor TEXT, views INTEGER DEFAULT 1, PRIMARY KEY(day, visitor))');
const dayAgo = n => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);
app.post('/api/visit', (req, res) => {
  const id = String(req.body.id || ''), bot = /bot|crawl|spider|preview/i.test(req.get('user-agent') || '');
  if (/^[a-z0-9]{8,40}$/.test(id) && !bot) run('INSERT INTO visits(day, visitor) VALUES(?,?) ON CONFLICT(day, visitor) DO UPDATE SET views=views+1', dayAgo(0), id);
  res.sendStatus(204);
});
app.get('/api/admin/visits', (req, res) => {
  const rows = new Map(all('SELECT day, COUNT(*) visitors, SUM(views) views FROM visits WHERE day>=? GROUP BY day', dayAgo(29)).map(r => [r.day, r]));
  res.json({
    history: all('SELECT day, COUNT(*) visitors, SUM(views) views FROM visits GROUP BY day ORDER BY day DESC'),
    days: Array.from({ length: 30 }, (_, i) => rows.get(dayAgo(i)) || { day: dayAgo(i), visitors: 0, views: 0 }),
    month: get('SELECT COUNT(DISTINCT visitor) n FROM visits WHERE day>=?', dayAgo(29)).n,
    week: get('SELECT COUNT(DISTINCT visitor) n FROM visits WHERE day>=?', dayAgo(6)).n,
  });
});

// Delivery towns, reviews and sales reports
app.get('/api/shop/extras', (req, res) => res.json({
  towns: all('SELECT id, name, fee FROM towns ORDER BY name'),
  reviews: all('SELECT product_id, name, rating, body FROM reviews WHERE approved=1 ORDER BY id DESC'),
}));
app.post('/api/shop/review', auth, (req, res) => {
  const product = Number(req.body.product), rating = Number(req.body.rating), body = String(req.body.body || '').trim().slice(0, 500);
  const order = all("SELECT name, lines FROM orders WHERE user_id=? AND status='Delivered'", req.uid).find(o => JSON.parse(o.lines).some(l => l.id === product));
  if (!order) return res.status(403).json({ error: 'You can review an item after it has been delivered to you.' });
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) return res.status(400).json({ error: 'Choose 1 to 5 stars.' });
  run('INSERT INTO reviews(product_id,user_id,name,rating,body) VALUES(?,?,?,?,?) ON CONFLICT(product_id,user_id) DO UPDATE SET rating=excluded.rating, body=excluded.body, approved=0',
    product, req.uid, order.name.split(' ')[0].slice(0, 30), rating, body);
  res.json({ ok: true });
});
app.get('/api/admin/extras', (req, res) => res.json({
  towns: all('SELECT id, name, fee FROM towns ORDER BY name'),
  reviews: all('SELECT r.id, r.name, r.rating, r.body, r.approved, p.name AS product FROM reviews r LEFT JOIN products p ON p.id=r.product_id ORDER BY r.approved, r.id DESC'),
}));
app.post('/api/admin/towns', (req, res) => {
  const name = String(req.body.name || '').trim().slice(0, 60), fee = Number(req.body.fee);
  if (!name || !(fee >= 0 && fee <= 100000) || req.body.fee === '') return res.status(400).json({ error: 'Enter a town and its delivery fee.' });
  run('INSERT INTO towns(name,fee) VALUES(?,?) ON CONFLICT(name) DO UPDATE SET fee=excluded.fee', name, fee); res.json({ ok: true });
});
app.delete('/api/admin/towns/:id', (req, res) => { run('DELETE FROM towns WHERE id=?', req.params.id); res.json({ ok: true }); });
app.patch('/api/admin/reviews/:id', (req, res) => { run('UPDATE reviews SET approved=? WHERE id=?', req.body.approved ? 1 : 0, req.params.id); res.json({ ok: true }); });
app.delete('/api/admin/reviews/:id', (req, res) => { run('DELETE FROM reviews WHERE id=?', req.params.id); res.json({ ok: true }); });

app.use('/api', (req, res) => res.status(404).json({ error: 'No such API endpoint.' }));
// Serve the pages from here only when they have no service of their own (local development)
if (!PROD && !ADMINS.length) app.use('/admin', express.static(path.join(__dirname, '../admin')));
if (!PROD && !FRONTENDS.length) app.use(express.static(path.join(__dirname, '../frontend')));
else app.get('/', (req, res) => res.json({ service: '2 Million Jobs API', health: '/api/health' }));
app.use((err, req, res, next) => { console.error(err); const status = err.name === 'MulterError' ? 400 : err.status || 500;
  res.status(status).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'CV is larger than 5 MB.' : status < 500 ? 'The request was not valid.' : 'Something went wrong. Please try again.' }); });
app.listen(PORT, '0.0.0.0', () => console.log('Running on ' + BASE_URL));
