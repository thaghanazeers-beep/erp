require('dotenv').config({ quiet: true });
const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const nodemailer = require('nodemailer');
const fs = require('fs');
const crypto = require('crypto');
const { Readable } = require('stream');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');

const User = require('./models/User');
const { Task, PropertyDefinition } = require('./models/Task');
const Project = require('./models/Project');
const Sprint = require('./models/Sprint');
const Teamspace = require('./models/Teamspace');
const Page = require('./models/Page');
const { Workflow, WorkflowLog } = require('./models/Workflow');
const Notification = require('./models/Notification');
const OrgChart = require('./models/OrgChart');
const workflowEngine = require('./workflowEngine');
const { requireAuth, requireAdmin, issueToken } = require('./middleware/auth');
const microsoftAuth = require('./services/microsoftAuth');
const fileStore = require('./services/storage'); // S3-compatible bucket, or disk fallback
const notionFiles = require('./services/notionFiles'); // mirror in-app uploads to the Notion page
const access = require('./services/teamAccess'); // team (teamspace) membership: see / edit / approve rules

if (!process.env.JWT_SECRET) {
  console.error('FATAL: JWT_SECRET is not set in .env — refusing to start.');
  process.exit(1);
}

const app = express();
app.set('trust proxy', 1); // behind Hostinger/reverse-proxy TLS termination

// ==================== SECURITY MIDDLEWARE ====================
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
      fontSrc: ["'self'", 'data:', 'https://fonts.gstatic.com'],
      imgSrc: ["'self'", 'data:', 'blob:', 'https:'], // avatars + blob: for attachment previews
      mediaSrc: ["'self'", 'blob:'],                  // video/audio attachment previews
      connectSrc: ["'self'", 'https://login.microsoftonline.com'], // MSAL token endpoint
      // MSAL silent renew + blob: PDF previews + Office attachment viewer
      frameSrc: ['https://login.microsoftonline.com', 'blob:', 'https://view.officeapps.live.com'],
    },
  },
  // MSAL sign-in popup must be able to talk back to the opener window
  crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
  crossOriginResourcePolicy: { policy: 'cross-origin' }, // allow avatar images cross-origin
}));
const allowedOrigins = (process.env.CORS_ORIGIN || 'http://localhost:5173').split(',').map(s => s.trim());
app.use(cors({ origin: allowedOrigins }));
app.use(express.json({ limit: '1mb' }));

const globalLimiter = rateLimit({ windowMs: 60 * 1000, max: 600, standardHeaders: true, legacyHeaders: false });
const authLimiter = rateLimit({ windowMs: 10 * 60 * 1000, max: 30, standardHeaders: true, legacyHeaders: false,
  message: { message: 'Too many sign-in attempts, try again later.' } });
app.use('/api', globalLimiter);

// ==================== HELPERS ====================
/** Pick only allowed fields from a request body (mass-assignment protection). */
const pick = (obj, fields) => {
  const out = {};
  for (const f of fields) if (obj[f] !== undefined) out[f] = obj[f];
  return out;
};
/** Escape user input before embedding in a RegExp. */
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Only accept plain strings from query params (NoSQL-injection guard). */
const str = (v) => (typeof v === 'string' ? v : undefined);

// The MSAL popup navigates itself to /blank.html after Microsoft redirects back.
// The main window then needs a live reference into that popup's browsing context
// to read the auth response and close it — our COOP header (needed for the rest
// of the app) breaks exactly that link if applied here, leaving the popup stuck
// showing the response instead of closing. Strip it for this one static file only.
app.use((req, res, next) => {
  if (req.path === '/blank.html') {
    res.removeHeader('Cross-Origin-Opener-Policy');
    res.setHeader('Cache-Control', 'no-store'); // never cache the auth redirect landing page
  }
  next();
});

// Serve uploaded files. Non-image files are forced to download rather than
// render inline, so nothing user-uploaded can ever execute in our origin.
const uploadsDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });
app.use('/uploads', (req, res, next) => {
  if (!/\.(jpe?g|png|webp|gif)$/i.test(req.path)) res.setHeader('Content-Disposition', 'attachment');
  next();
});
app.use('/uploads', express.static(uploadsDir, { maxAge: '7d' }));

// File upload config — files buffer in memory, then go to the file store
// (S3-compatible bucket when configured, backend/uploads/ on disk otherwise).
const ALLOWED_IMAGE_TYPES = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
};
const avatarUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(null, !!ALLOWED_IMAGE_TYPES[file.mimetype]),
});

// Task attachments — broader types than avatars, still an allowlist.
// Deliberately excludes html/svg/js/executables: nothing uploaded may ever
// execute when served back from our origin.
const ALLOWED_ATTACHMENT_EXTS = new Set([
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.csv', '.txt', '.md',
  '.zip', '.jpg', '.jpeg', '.png', '.webp', '.gif', '.mp4', '.mov', '.json',
]);
const attachmentUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 10 },
  fileFilter: (req, file, cb) =>
    cb(null, ALLOWED_ATTACHMENT_EXTS.has(path.extname(file.originalname || '').toLowerCase())),
});

// Public avatar streaming (<img> tags can't send auth headers). Keys are
// random hex — unguessable — and only ever images.
app.get('/files/avatars/:key', async (req, res) => {
  try {
    if (!/^[a-f0-9]{32}\.(jpg|jpeg|png|webp|gif)$/.test(req.params.key)) return res.status(400).end();
    const f = await fileStore.getFile(`avatars/${req.params.key}`);
    if (!f) return res.status(404).end();
    if (f.contentType) res.setHeader('Content-Type', f.contentType);
    res.setHeader('Cache-Control', 'public, max-age=604800');
    f.body.pipe(res);
  } catch {
    res.status(500).end();
  }
});

// Attachment preview streaming via signed, expiring links — <img>/<video>/
// <iframe> tags and the Microsoft Office viewer can't send auth headers.
// Links are minted by GET /api/files/attachments/:key/signed-url (auth'd).
const signPreviewToken = (key, exp) =>
  crypto.createHmac('sha256', process.env.JWT_SECRET).update(`att-preview:${key}:${exp}`).digest('hex');

// ==================== ATTACHMENT RESOLUTION (storage → Notion fallback) ====================
// Notion-imported attachments keep their source block id. When the stored copy
// is gone (it lived on a server disk that was wiped on redeploy), fetch the file
// from Notion again on demand — Notion is the durable source of truth for those
// files — and, when a durable storage backend is configured, write it back so
// the next request is served locally. App-uploaded files have no Notion source
// and still 404 if their bytes are lost.
const ATTACHMENT_MIME = {
  '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.mp4': 'video/mp4', '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg', '.zip': 'application/zip', '.csv': 'text/csv', '.txt': 'text/plain',
  '.json': 'application/json', '.md': 'text/markdown',
  '.doc': 'application/msword', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint', '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
const NOTION_URL_TTL_MS = 50 * 60 * 1000; // Notion's signed URLs last ~1h; reuse within 50 min
const notionUrlCache = new Map();          // notionBlockId -> { url, until }

async function notionFileUrl(notionBlockId) {
  if (!process.env.NOTION_TOKEN) return null;
  const hit = notionUrlCache.get(notionBlockId);
  if (hit && hit.until > Date.now()) return hit.url;
  const { Client } = require('@notionhq/client');
  const notion = new Client({ auth: process.env.NOTION_TOKEN });
  let url = null;
  const prop = notionBlockId.match(/^(.+?):prop:(.+):(\d+)$/); // "<pageId>:prop:<property>:<index>"
  if (prop) {
    const page = await notion.pages.retrieve({ page_id: prop[1] });
    const f = page.properties?.[prop[2]]?.files?.[Number(prop[3])];
    url = f?.file?.url || f?.external?.url || null;
  } else {
    const block = await notion.blocks.retrieve({ block_id: notionBlockId });
    const data = block?.[block.type];
    url = data?.file?.url || data?.external?.url || null;
  }
  if (url) notionUrlCache.set(notionBlockId, { url, until: Date.now() + NOTION_URL_TTL_MS });
  return url;
}

async function getAttachmentFile(key) {
  const stored = await fileStore.getFile(`attachments/${key}`);
  if (stored) return stored;

  const apiPath = `/api/files/attachments/${key}`;
  const task = await Task.findOne({ 'attachments.path': apiPath }, 'attachments').lean();
  const att = task?.attachments?.find(a => a.path === apiPath);
  if (!att?.notionBlockId) return null;

  let url;
  try { url = await notionFileUrl(att.notionBlockId); }
  catch (err) { console.warn(`Notion lookup failed for ${key}: ${err.message}`); return null; }
  if (!url) return null;

  const upstream = await fetch(url);
  if (!upstream.ok || !upstream.body) return null;
  const contentType = upstream.headers.get('content-type') || ATTACHMENT_MIME[path.extname(key).toLowerCase()];
  const contentLength = Number(upstream.headers.get('content-length')) || undefined;

  // Copy-to-storage is ON whenever a durable backend is configured (opt out with
  // ATTACHMENT_WRITEBACK=false), so each Notion file is fetched once and every
  // later preview is served from our own storage instead of Notion's expiring links.
  // Not into GridFS by default: ~625 MB of Notion files would eat a small Atlas tier. Set
  // ATTACHMENT_WRITEBACK=true to force it; FTP / S3 storage copies automatically.
  const onGridfs = process.env.FILE_STORAGE === 'gridfs' && !process.env.S3_BUCKET;
  const wb = process.env.ATTACHMENT_WRITEBACK;
  const writeBack = fileStore.isConfigured() && (wb === 'true' || (wb !== 'false' && !onGridfs));
  const maxBytes = Number(process.env.ATTACHMENT_WRITEBACK_MAX_MB || 25) * 1024 * 1024;
  if (writeBack && contentLength && contentLength <= maxBytes) {
    const buffer = Buffer.from(await upstream.arrayBuffer());
    try { await fileStore.putFile(`attachments/${key}`, buffer, contentType); }
    catch (err) { console.warn(`Write-back to storage failed for ${key}: ${err.message}`); }
    return { body: Readable.from(buffer), contentType, contentLength: buffer.length };
  }
  return { body: Readable.fromWeb(upstream.body), contentType, contentLength };
}

app.get('/files/att-preview/:key', async (req, res) => {
  try {
    if (!/^[a-f0-9]{32}\.[a-z0-9]{2,5}$/.test(req.params.key)) return res.status(400).end();
    const { exp, sig } = req.query;
    if (!exp || !sig || !/^\d+$/.test(exp) || Number(exp) < Math.floor(Date.now() / 1000)) {
      return res.status(403).end();
    }
    const expected = signPreviewToken(req.params.key, exp);
    const sigBuf = Buffer.from(String(sig));
    const expBuf = Buffer.from(expected);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return res.status(403).end();
    }
    const f = await getAttachmentFile(req.params.key);
    if (!f) return res.status(404).end();
    const PREVIEW_MIME = {
      '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
      '.webp': 'image/webp', '.svg': 'image/svg+xml', '.pdf': 'application/pdf',
      '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
      '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg',
      '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      '.doc': 'application/msword',
      '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      '.ppt': 'application/vnd.ms-powerpoint',
      '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      '.xls': 'application/vnd.ms-excel',
    };
    const mime = f.contentType || PREVIEW_MIME[path.extname(req.params.key)] || 'application/octet-stream';
    res.setHeader('Content-Type', mime);
    if (f.contentLength) res.setHeader('Content-Length', f.contentLength);
    res.setHeader('Content-Disposition', 'inline');
    res.setHeader('Cache-Control', 'private, max-age=21600, immutable');
    f.body.pipe(res);
  } catch {
    res.status(500).end();
  }
});

app.use((req, res, next) => {
  console.log(`[${new Date().toISOString()}] ${req.method} ${req.url}`);
  next();
});

// Connect to MongoDB
mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/mayvel_task_management')
  .then(() => console.log('Connected to MongoDB (Mayvel Task Management)'))
  .catch(err => console.error('MongoDB connection error:', err));

// Email transporter (configure with your SMTP)
const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST || 'smtp.gmail.com',
  port: process.env.SMTP_PORT || 587,
  secure: false,
  auth: {
    user: process.env.SMTP_USER || '',
    pass: process.env.SMTP_PASS || '',
  },
});

const APP_URL = process.env.APP_URL || 'http://localhost:5173';
const SERVER_URL = process.env.SERVER_URL || `http://127.0.0.1:${process.env.PORT || 3000}`;

// ==================== HELPER: Create Notification ====================
async function createNotification({ type, title, message, taskId, taskTitle, userId, actorName }) {
  try {
    const notif = new Notification({ type, title, message, taskId, taskTitle, userId, actorName });
    await notif.save();
    return notif;
  } catch (err) {
    console.error('Failed to create notification:', err.message);
  }
}

// ==================== HEALTH (public) ====================
app.get('/healthz', async (req, res) => {
  const out = {
    ok: true,
    db: mongoose.connection.readyState === 1 ? 'connected' : 'disconnected',
    storage: fileStore.describeBackend(),
  };
  // ?probe=storage does a tiny write/read roundtrip against the active file
  // backend (fixed key, overwrites itself) so a misconfigured backend shows
  // up here instead of as failing attachment downloads.
  if (req.query.probe === 'storage') {
    try {
      const stamp = String(Date.now());
      await fileStore.putFile('diagnostics/healthcheck.txt', Buffer.from(stamp), 'text/plain');
      const f = await fileStore.getFile('diagnostics/healthcheck.txt');
      if (!f) throw new Error('wrote file but read returned null');
      const chunks = [];
      for await (const c of f.body) chunks.push(c);
      const echoed = Buffer.concat(chunks).toString();
      out.storageProbe = echoed === stamp ? 'ok' : `mismatch (wrote ${stamp}, read ${echoed.slice(0, 32)})`;
    } catch (err) {
      out.storageProbe = `failed: ${err.message}`;
    }
  }
  res.json(out);
});

// ==================== AUTH: MICROSOFT SSO ONLY ====================
app.post('/api/auth/microsoft', authLimiter, async (req, res) => {
  try {
    if (!microsoftAuth.isConfigured()) {
      return res.status(503).json({ message: 'Microsoft SSO is not configured. Set AZURE_TENANT_ID and AZURE_CLIENT_ID in backend/.env (see SSO_SETUP.md).' });
    }
    const { idToken } = req.body;
    if (typeof idToken !== 'string' || !idToken) {
      return res.status(400).json({ message: 'idToken is required' });
    }

    const claims = await microsoftAuth.verifyMicrosoftIdToken(idToken);
    const email = String(claims.preferred_username || claims.email || '').toLowerCase().trim();
    if (!email || !email.includes('@')) {
      return res.status(400).json({ message: 'Microsoft account has no email claim' });
    }

    const allowedDomain = (process.env.ALLOWED_EMAIL_DOMAIN || '').trim().toLowerCase();
    if (allowedDomain && !email.endsWith(`@${allowedDomain}`)) {
      return res.status(403).json({ message: `Only @${allowedDomain} accounts may sign in.` });
    }

    const adminEmails = (process.env.ADMIN_EMAILS || '')
      .toLowerCase().split(',').map(s => s.trim()).filter(Boolean);

    let user = await User.findOne({ email });
    if (!user) {
      user = new User({
        name: claims.name || email.split('@')[0],
        email,
        azureOid: claims.oid,
        role: adminEmails.includes(email) ? 'Admin' : 'Member',
        // no placeholder photo — the app shows its default avatar until the user uploads one
      });
    } else {
      if (user.active === false) return res.status(403).json({ message: 'This account has been deactivated.' });
      user.azureOid = user.azureOid || claims.oid;
      if (adminEmails.includes(email) && user.role !== 'Admin') user.role = 'Admin';
    }
    user.lastLoginAt = new Date();
    await user.save();

    const token = issueToken(user);
    res.json({ token, user });
  } catch (err) {
    console.error('Microsoft SSO failed:', err.message);
    res.status(401).json({ message: 'Microsoft sign-in failed. Please try again.' });
  }
});

// Everything below this line requires a valid session token.
app.use('/api', requireAuth);

// Always the real role, so the Admin view switch stays available while it is off.
app.get('/api/auth/me', (req, res) => res.json({ ...req.user.toObject(), role: req.realRole || req.user.role }));

// ==================== ERP (timesheets, P&L, reports, resources) ====================
app.use('/api/erp', require('./routes/erp'));

// ==================== NOTION LIVE SYNC (header button) ====================
// Runs in the background; the client polls /status. One run at a time, and a
// short cool-down so a burst of clicks cannot hammer Notion's rate limit.
const notionSync = require('./services/notionSync');
const NOTION_SYNC_COOLDOWN_MS = 30 * 1000;
app.get('/api/notion/sync/status', (req, res) => res.json(notionSync.status()));
app.post('/api/notion/sync', async (req, res) => {
  try {
    const st = notionSync.status();
    if (!st.configured) return res.status(503).json({ message: 'Notion is not configured on the server (NOTION_TOKEN / NOTION_TASKS_DB)' });
    if (st.running) return res.status(409).json({ message: `A sync started by ${st.startedBy} is already running`, status: st });
    if (st.finishedAt && Date.now() - new Date(st.finishedAt).getTime() < NOTION_SYNC_COOLDOWN_MS && !req.user.role.match(/Admin/)) {
      return res.status(429).json({ message: 'Notion was synced less than a minute ago; try again shortly', status: st });
    }
    notionSync.runNotionSync({ startedBy: req.user.name, log: (m) => console.log(`[notion-sync] ${m}`) })
      .then(r => console.log(`[notion-sync] done in ${Math.round(r.durationMs / 1000)}s: ${JSON.stringify(r)}`))
      .catch(e => console.error('[notion-sync] failed:', e.message));
    res.status(202).json({ message: 'Sync started', status: notionSync.status() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==================== TEAMSPACE ROUTES ====================
// `members` is changed only through PUT /api/teamspaces/:id/members (Leader/Admin).
const TEAMSPACE_FIELDS = ['name', 'description', 'icon', 'isPersonal', 'defaultTaskFilters'];

app.get('/api/teamspaces', async (req, res) => {
  try {
    // Admins see every team; everyone else only the teams they belong to.
    // Each team carries `myLevel` (Leader / Member / Viewer) for the caller.
    const teams = await access.myTeams(req.user);
    const filter = access.isAdmin(req.user) ? {} : { _id: { $in: [...teams.keys()] } };
    const teamspaces = await Teamspace.find(filter).populate('members.userId', 'name email profilePictureUrl').sort('name');
    res.json(teamspaces.map(ts => ({
      ...ts.toObject(),
      members: ts.members.map(m => ({ ...m.toObject(), role: access.normLevel(m.role) })),
      myLevel: teams.get(String(ts._id)) || (access.isAdmin(req.user) ? 'Admin' : null),
    })));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/teamspaces', requireAdmin, async (req, res) => {
  try {
    const { name, description, icon, isPersonal } = pick(req.body, TEAMSPACE_FIELDS);
    const ownerId = req.user._id; // owner is always the authenticated caller
    const ts = new Teamspace({
      name, description, icon,
      ownerId,
      isPersonal: !!isPersonal,
      members: [{ userId: ownerId, role: 'Leader' }],
    });
    await ts.save();
    res.status(201).json(ts);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/teamspaces/:id', async (req, res) => {
  try {
    const ts = await Teamspace.findById(req.params.id);
    if (!ts) return res.status(404).json({ message: 'Teamspace not found' });
    if (!(await access.isLeaderOf(req.user, ts._id))) {
      return res.status(403).json({ message: 'Only a team Leader or an Admin can edit this team' });
    }
    Object.assign(ts, pick(req.body, TEAMSPACE_FIELDS));
    await ts.save();
    res.json(ts);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Replace a team's member list: [{ userId, role: 'Leader' | 'Member' | 'Viewer' }].
// Team Leaders and Admins only. A Leader cannot leave the team without a Leader.
app.put('/api/teamspaces/:id/members', async (req, res) => {
  try {
    const ts = await Teamspace.findById(req.params.id);
    if (!ts) return res.status(404).json({ message: 'Teamspace not found' });
    if (!(await access.isLeaderOf(req.user, ts._id))) {
      return res.status(403).json({ message: 'Only a team Leader or an Admin can change team members' });
    }
    if (!Array.isArray(req.body.members)) return res.status(400).json({ message: 'members must be an array' });
    const seen = new Set(); const members = [];
    for (const m of req.body.members) {
      const userId = String(m?.userId?._id || m?.userId || '');
      if (!mongoose.isValidObjectId(userId) || seen.has(userId)) continue;
      if (!access.LEVELS.includes(m.role)) return res.status(400).json({ message: `Invalid access level "${m.role}"` });
      seen.add(userId); members.push({ userId, role: m.role });
    }
    const found = await User.countDocuments({ _id: { $in: members.map(m => m.userId) } });
    if (found !== members.length) return res.status(400).json({ message: 'Some people were not found' });
    if (!access.isAdmin(req.user) && !members.some(m => m.role === 'Leader')) {
      return res.status(400).json({ message: 'A team needs at least one Leader' });
    }
    ts.members = members;
    await ts.save();
    await ts.populate('members.userId', 'name email profilePictureUrl');
    res.json(ts);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Views are editable by every member of the teamspace (Notion semantics:
// anyone with access can adjust shared views), not just the owner.
app.put('/api/teamspaces/:id/views', async (req, res) => {
  try {
    const ts = await Teamspace.findById(req.params.id);
    if (!ts) return res.status(404).json({ message: 'Teamspace not found' });
    const isMember = req.user.role === 'Admin'
      || (ts.ownerId && ts.ownerId.equals(req.user._id))
      || ts.members.some(m => m.userId && m.userId.equals(req.user._id));
    if (!isMember) return res.status(403).json({ message: 'Not a member of this teamspace' });
    if (!Array.isArray(req.body.views)) return res.status(400).json({ message: 'views must be an array' });
    ts.views = req.body.views;
    await ts.save();
    res.json(ts.views);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/teamspaces/:id', requireAdmin, async (req, res) => {
  try {
    await Teamspace.findByIdAndDelete(req.params.id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==================== TEAM ROUTES ====================
app.get('/api/team', async (req, res) => {
  try {
    // ?all=1 (Admins only) includes deactivated accounts, so they can be reactivated.
    const all = req.query.all === '1' && req.user.role === 'Admin';
    const team = await User.find(all ? {} : { active: { $ne: false } });
    res.json(team);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/team/:id', requireAdmin, async (req, res) => {
  try {
    if (req.params.id === req.user._id.toString()) {
      return res.status(400).json({ message: 'You cannot remove yourself' });
    }
    // Deactivate rather than hard-delete (preserves task/notification history)
    const user = await User.findByIdAndUpdate(req.params.id, { active: false }, { new: true });
    if (!user) return res.status(404).json({ message: 'User not found' });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==================== EMAIL INVITE (SSO — no passwords) ====================
app.post('/api/team/invite', requireAdmin, async (req, res) => {
  try {
    const email = String(req.body.email || '').toLowerCase().trim();
    const role = ['Admin', 'Team Owner', 'Member'].includes(req.body.role) ? req.body.role : 'Member';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ message: 'A valid email is required' });
    }

    const existing = await User.findOne({ email });
    if (existing) return res.status(400).json({ message: 'User already exists' });

    const name = email.split('@')[0];
    const user = new User({
      name,
      email,
      role,
      // no placeholder photo — the app shows its default avatar until the user uploads one
    });
    await user.save();

    let emailSent = false;
    if (process.env.SMTP_USER) {
      try {
        await transporter.sendMail({
          from: `"Mayvel Task" <${process.env.SMTP_USER}>`,
          to: email,
          subject: `${req.user.name} invited you to Mayvel Task`,
          html: `
            <div style="font-family: 'Inter', sans-serif; max-width: 480px; margin: 0 auto; padding: 32px;">
              <h2 style="color: #6c5ce7;">You're invited to Mayvel Task!</h2>
              <p>${req.user.name} has invited you to join the workspace as <strong>${role}</strong>.</p>
              <p>Sign in with your Microsoft work account — no password needed.</p>
              <a href="${APP_URL}" style="display: inline-block; background: #6c5ce7; color: white; padding: 12px 24px; border-radius: 8px; text-decoration: none; font-weight: 600;">Open Mayvel Task</a>
            </div>
          `,
        });
        emailSent = true;
      } catch (emailErr) {
        console.log('Email send failed:', emailErr.message);
      }
    }

    res.status(201).json({
      user,
      emailSent,
      message: emailSent
        ? `Invitation sent to ${email}. They sign in with their Microsoft account.`
        : `User added. Tell them to sign in with their Microsoft account (${email}).`,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==================== MERGE DUPLICATE USERS ====================
// Duplicates happen two ways: a second User account for the same person
// (e.g. a pre-SSO invite plus the real SSO login), or an orphan assignee
// name string on tasks (e.g. Notion-imported "Thahanazeer") that matches
// no account. Both merge into one target account.

// Candidates for the admin merge dialog: every account (active or not)
// plus every distinct task-assignee name, with task counts and whether
// the name resolves to an account.
app.get('/api/team/merge-candidates', requireAdmin, async (req, res) => {
  try {
    const [users, assigneeCounts] = await Promise.all([
      User.find({}, 'name email role active profilePictureUrl').sort({ name: 1 }),
      Task.aggregate([
        { $match: { assignee: { $nin: ['', null] } } },
        { $group: { _id: '$assignee', taskCount: { $sum: 1 } } },
        { $sort: { _id: 1 } },
      ]),
    ]);
    const userNames = new Set(users.map(u => u.name));
    const counts = Object.fromEntries(assigneeCounts.map(a => [a._id, a.taskCount]));
    const orphans = assigneeCounts
      .filter(a => !userNames.has(a._id))
      .map(a => ({ name: a._id, taskCount: a.taskCount }));
    res.json({
      users: users.map(u => ({ ...u.toObject(), taskCount: counts[u.name] || 0 })),
      orphans,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Merge `source` (a duplicate account OR a bare assignee name) into the
// `target` account: every reference moves to the target's name/id, then a
// duplicate account is deleted.
app.post('/api/team/merge', requireAdmin, async (req, res) => {
  try {
    const { sourceUserId, sourceName: rawSourceName, targetUserId } = req.body;

    const target = await User.findById(targetUserId);
    if (!target) return res.status(404).json({ message: 'Target user not found' });

    let source = null;
    let sourceName = String(rawSourceName || '').trim();
    if (sourceUserId) {
      if (sourceUserId === targetUserId) {
        return res.status(400).json({ message: 'Source and target are the same user' });
      }
      source = await User.findById(sourceUserId);
      if (!source) return res.status(404).json({ message: 'Source user not found' });
      sourceName = source.name;
    }
    if (!sourceName) return res.status(400).json({ message: 'A source user or name is required' });
    if (sourceName === target.name) {
      return res.status(400).json({ message: 'Source name already matches the target user' });
    }

    const stats = {};

    // Name-string references
    stats.tasksReassigned = (await Task.updateMany({ assignee: sourceName }, { assignee: target.name })).modifiedCount;
    stats.tasksUpdatedBy = (await Task.updateMany({ updatedBy: sourceName }, { updatedBy: target.name })).modifiedCount;
    stats.notifications = (await Notification.updateMany({ userId: sourceName }, { userId: target.name })).modifiedCount
      + (await Notification.updateMany({ actorName: sourceName }, { actorName: target.name })).modifiedCount;
    stats.projects = (await Project.updateMany({ createdBy: sourceName }, { createdBy: target.name })).modifiedCount;
    stats.sprints = (await Sprint.updateMany({ createdBy: sourceName }, { createdBy: target.name })).modifiedCount;
    stats.pages = (await Page.updateMany({ createdBy: sourceName }, { createdBy: target.name })).modifiedCount;
    stats.workflows = (await Workflow.updateMany({ createdBy: sourceName }, { createdBy: target.name })).modifiedCount;

    // Org chart nodes match by name or by linked member id
    const orgFilter = source
      ? { $or: [{ 'n.name': sourceName }, { 'n.memberId': source._id.toString() }] }
      : { 'n.name': sourceName };
    stats.orgChartNodes = (await OrgChart.updateMany(
      {},
      { $set: { 'nodes.$[n].name': target.name, 'nodes.$[n].memberId': target._id.toString() } },
      { arrayFilters: [orgFilter] }
    )).modifiedCount;

    // Account-level references, then remove the duplicate account
    if (source) {
      const spaces = await Teamspace.find({
        $or: [{ 'members.userId': source._id }, { ownerId: source._id }],
      });
      for (const ts of spaces) {
        if (ts.ownerId && ts.ownerId.equals(source._id)) ts.ownerId = target._id;
        const targetIsMember = ts.members.some(m => m.userId && m.userId.equals(target._id));
        if (targetIsMember) {
          ts.members = ts.members.filter(m => !(m.userId && m.userId.equals(source._id)));
        } else {
          const entry = ts.members.find(m => m.userId && m.userId.equals(source._id));
          if (entry) entry.userId = target._id;
        }
        await ts.save();
      }
      stats.teamspaces = spaces.length;

      // Fill profile gaps on the surviving account
      const fills = {};
      if (!target.profilePictureUrl && source.profilePictureUrl) fills.profilePictureUrl = source.profilePictureUrl;
      if (!target.azureOid && source.azureOid) fills.azureOid = source.azureOid;
      if (Object.keys(fills).length) await User.updateOne({ _id: target._id }, fills);

      await User.deleteOne({ _id: source._id });
      stats.accountDeleted = true;
    }

    // Remember the merged name so future Notion imports keep mapping it to the target
    const aliasNames = [sourceName, ...(source?.aliases || [])].filter(n => n && n !== target.name);
    if (aliasNames.length) {
      await User.updateOne({ _id: target._id }, { $addToSet: { aliases: { $each: aliasNames } } });
    }
    stats.aliasesRecorded = aliasNames.length;

    res.json({ merged: true, source: sourceName, target: target.name, stats });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==================== PROFILE PICTURE UPLOAD ====================
app.post('/api/users/:id/avatar', avatarUpload.single('avatar'), async (req, res) => {
  try {
    const isSelf = req.params.id === req.user._id.toString();
    if (!isSelf && req.user.role !== 'Admin') {
      return res.status(403).json({ message: 'You can only change your own avatar' });
    }
    if (!req.file) return res.status(400).json({ message: 'No file uploaded (images only: jpg, png, webp, gif; max 5MB)' });

    const ext = ALLOWED_IMAGE_TYPES[req.file.mimetype];
    const filename = `${crypto.randomBytes(16).toString('hex')}${ext}`;
    await fileStore.putFile(`avatars/${filename}`, req.file.buffer, req.file.mimetype);
    // Relative URL: resolves against whatever host serves the app (local, Hostinger,
    // a custom domain) instead of freezing the dev SERVER_URL into the database.
    const avatarUrl = `/files/avatars/${filename}`;
    const user = await User.findByIdAndUpdate(
      req.params.id,
      { profilePictureUrl: avatarUrl },
      { new: true }
    );

    if (!user) return res.status(404).json({ message: 'User not found' });
    res.json({ profilePictureUrl: avatarUrl, user });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Update user profile — self can edit name/avatar; only Admin can edit email/role/active
app.put('/api/users/:id', async (req, res) => {
  try {
    const isSelf = req.params.id === req.user._id.toString();
    const isAdmin = req.user.role === 'Admin';
    if (!isSelf && !isAdmin) return res.status(403).json({ message: 'Not allowed' });

    const updates = pick(req.body, ['name', 'profilePictureUrl']);
    if (isAdmin) Object.assign(updates, pick(req.body, ['email', 'role', 'active']));
    if (updates.role && !['Admin', 'Team Owner', 'Member'].includes(updates.role)) delete updates.role;
    if (isSelf && isAdmin && updates.role && updates.role !== 'Admin') {
      return res.status(400).json({ message: 'You cannot demote yourself' });
    }

    const user = await User.findByIdAndUpdate(req.params.id, updates, { new: true, runValidators: true });
    if (!user) return res.status(404).json({ message: 'User not found' });
    res.json(user);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==================== PROJECT ROUTES ====================
const PROJECT_FIELDS = ['name', 'description', 'color', 'icon', 'teamspaceId', 'client', 'type', 'status', 'startDate', 'endDate', 'managerId', 'memberIds', 'budget', 'categories', 'billable'];

app.get('/api/projects', async (req, res) => {
  try {
    const parts = [];
    const tsId = str(req.query.teamspaceId);
    if (tsId) parts.push({ $or: [{ teamspaceId: tsId }, { teamspaceId: null }] });
    const scope = await access.projectScope(req.user);
    if (scope) parts.push(scope);
    const projects = await Project.find(parts.length ? { $and: parts } : {}).sort({ createdDate: -1 });
    // Single aggregation for counts (was N+1)
    const counts = await Task.aggregate([
      { $match: { projectId: { $in: projects.map(p => p._id.toString()) } } },
      { $group: { _id: '$projectId', count: { $sum: 1 } } },
    ]);
    const countMap = Object.fromEntries(counts.map(c => [c._id, c.count]));
    res.json(projects.map(p => ({ ...p.toObject(), taskCount: countMap[p._id.toString()] || 0 })));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/projects', async (req, res) => {
  try {
    const data = pick(req.body, PROJECT_FIELDS);
    // A project is created in a team you can work in (Leader/Member); none = Personal.
    data.teamspaceId = mongoose.isValidObjectId(data.teamspaceId) ? data.teamspaceId : null;
    // In a team: its Leader or an Admin. (No team = your own Personal space.)
    if (data.teamspaceId && !(await canManageTeam(req.user, data.teamspaceId))) return res.status(403).json({ message: MANAGE_MSG });
    const project = new Project({ ...data, createdBy: req.user.name });
    await project.save();
    res.status(201).json(project);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/projects/:id', async (req, res) => {
  try {
    const updates = pick(req.body, PROJECT_FIELDS);
    // Moving a project to another team moves its tasks with it — Admin only.
    if ('teamspaceId' in updates && !access.isAdmin(req.user)) delete updates.teamspaceId;
    if (updates.teamspaceId === '') updates.teamspaceId = null;
    const before = await Project.findById(req.params.id, 'teamspaceId');
    if (!before) return res.status(404).json({ message: 'Project not found' });
    if (before.teamspaceId && !(await canManageTeam(req.user, before.teamspaceId))) return res.status(403).json({ message: MANAGE_MSG });
    const project = await Project.findByIdAndUpdate(req.params.id, updates, { new: true, runValidators: true });
    if ('teamspaceId' in updates && String(before.teamspaceId || '') !== String(project.teamspaceId || '')) {
      await Task.updateMany({ projectId: project._id.toString() }, { teamspaceId: project.teamspaceId || null });
    }
    res.json(project);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/projects/:id', requireAdmin, async (req, res) => {
  try {
    await Project.findByIdAndDelete(req.params.id);
    await Task.updateMany({ projectId: req.params.id }, { $unset: { projectId: '' } });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Team of a project: its teamspaceId (or null), or undefined when the task has
// no project / the project has no team — then the task keeps its own team.
async function teamForProject(projectId) {
  if (!projectId || !mongoose.isValidObjectId(projectId)) return undefined;
  const p = await Project.findById(projectId, 'teamspaceId').lean();
  return p?.teamspaceId ? p.teamspaceId : undefined;
}

// ==================== TASK ROUTES ====================
const TASK_FIELDS = [
  'id', 'title', 'description', 'status', 'priority', 'assignee', 'dueDate', 'startDate',
  'projectId', 'sprintId', 'pageId', 'parentId', 'estimatedHours', 'actualHours',
  'taskType', 'customProperties', 'attachments', 'teamspaceId', 'progress',
];
// Manual progress: '' / null clears it (back to automatic); numbers are clamped to 0–100.
const normProgress = (v) => (v === null || v === '' || v === undefined || Number.isNaN(Number(v)) ? null : Math.max(0, Math.min(100, Math.round(Number(v)))));
const MAX_TASK_LIMIT = 5000;

// One task by id — used to open a task from a notification, whatever team or filter is active.
app.get('/api/tasks/:id', async (req, res) => {
  try {
    const task = await Task.findOne({ id: str(req.params.id) });
    if (!task) return res.status(404).json({ error: 'Task not found' });
    if (!(await access.canSeeTask(req.user, task))) return res.status(403).json({ error: 'You do not have access to this task' });
    res.json(task);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/tasks', async (req, res) => {
  try {
    const { status, assignee, projectId, pageId, priority, sprintId, teamspaceId, search, limit, skip } = req.query;
    const filter = {};
    if (str(status))    filter.status = status;
    if (str(assignee))  filter.assignee = { $regex: escapeRegex(assignee), $options: 'i' };
    if (str(projectId)) filter.projectId = projectId;
    if (str(pageId))    filter.pageId = pageId;
    if (str(priority))  filter.priority = priority;
    if (str(sprintId))  filter.sprintId = sprintId;
    if (str(teamspaceId)) {
      if (!mongoose.isValidObjectId(teamspaceId)) return res.json([]);
      filter.teamspaceId = teamspaceId;
    }
    if (str(search))    filter.title = { $regex: escapeRegex(search), $options: 'i' };
    // People see only the tasks of their teams (plus their own tasks without a team).
    const scope = await access.taskScope(req.user);
    if (scope) Object.assign(filter, { $and: [scope] });

    const lim = Math.min(parseInt(limit) || MAX_TASK_LIMIT, MAX_TASK_LIMIT);
    const query = Task.find(filter).sort({ createdDate: -1 }).limit(lim);
    if (str(skip)) query.skip(parseInt(skip) || 0);

    const tasks = await query;
    res.json(tasks);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==================== TASK COMMENTS (discussion thread) ====================
// Comments are appended server-side (not via PUT /tasks) so two people
// commenting at once can't overwrite each other's thread.
async function notifyCommentTargets(task, author, text) {
  const targets = new Set();
  if (task.assignee && task.assignee !== author) targets.add(task.assignee);
  // "@Full Name" mentions, matched against real user names
  try {
    const users = await User.find({ active: { $ne: false } }, 'name');
    for (const u of users) {
      if (u.name && u.name !== author && text.includes(`@${u.name}`)) targets.add(u.name);
    }
  } catch { /* mentions are best-effort */ }
  for (const userId of targets) {
    createNotification({
      type: 'task_comment',
      title: 'New comment',
      message: `${author} commented on "${task.title}"`,
      taskId: task.id, taskTitle: task.title, userId, actorName: author,
    });
  }
}

app.post('/api/tasks/:id/comments', async (req, res) => {
  try {
    const text = String(req.body?.text || '').trim();
    if (!text) return res.status(400).json({ message: 'Comment text is required' });
    if (text.length > 5000) return res.status(400).json({ message: 'Comment is too long (max 5000 characters)' });
    const task = await Task.findOne({ id: req.params.id });
    if (!task || !(await access.canSeeTask(req.user, task))) return res.status(404).json({ message: 'Task not found' });
    task.comments.push({ id: `c_${crypto.randomUUID()}`, author: req.user.name, text, createdAt: new Date(), reactions: [] });
    await task.save();
    notifyCommentTargets(task, req.user.name, text);
    res.status(201).json(task.comments);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Toggle the caller's reaction (emoji) on a comment
app.post('/api/tasks/:id/comments/:cid/react', async (req, res) => {
  try {
    const emoji = String(req.body?.emoji || '').slice(0, 8);
    if (!emoji) return res.status(400).json({ message: 'emoji is required' });
    const task = await Task.findOne({ id: req.params.id });
    if (!task || !(await access.canSeeTask(req.user, task))) return res.status(404).json({ message: 'Task not found' });
    const comment = task.comments.find(c => c.id === req.params.cid);
    if (!comment) return res.status(404).json({ message: 'Comment not found' });
    const existing = comment.reactions.find(r => r.emoji === emoji);
    if (!existing) {
      comment.reactions.push({ emoji, users: [req.user.name] });
    } else {
      const i = existing.users.indexOf(req.user.name);
      if (i >= 0) existing.users.splice(i, 1); else existing.users.push(req.user.name);
      if (existing.users.length === 0) comment.reactions = comment.reactions.filter(r => r.emoji !== emoji);
    }
    task.markModified('comments');
    await task.save();
    res.json(task.comments);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/tasks/:id/comments/:cid', async (req, res) => {
  try {
    const task = await Task.findOne({ id: req.params.id });
    if (!task || !(await access.canSeeTask(req.user, task))) return res.status(404).json({ message: 'Task not found' });
    const comment = task.comments.find(c => c.id === req.params.cid);
    if (!comment) return res.status(404).json({ message: 'Comment not found' });
    const isAdmin = req.user.role === 'Admin' || req.user.role === 'Team Owner';
    if (comment.author !== req.user.name && !isAdmin) {
      return res.status(403).json({ message: 'Only the comment author or an admin can delete it' });
    }
    task.comments = task.comments.filter(c => c.id !== req.params.cid);
    await task.save();
    res.json(task.comments);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/tasks', async (req, res) => {
  try {
    const data = pick(req.body, TASK_FIELDS);
    if (!data.id) data.id = `task_${crypto.randomUUID()}`;
    if ('progress' in data) data.progress = normProgress(data.progress);
    // A task belongs to its project's team; otherwise to the team it was created in.
    const team = await teamForProject(data.projectId);
    data.teamspaceId = team !== undefined ? team : (data.teamspaceId || null);
    // Subtasks stay in their parent's team.
    if (!data.teamspaceId && data.parentId) {
      const parent = await Task.findOne({ id: str(data.parentId) }, 'teamspaceId').lean();
      if (parent?.teamspaceId) data.teamspaceId = parent.teamspaceId;
    }
    if (data.teamspaceId && !(await access.canContribute(req.user, data.teamspaceId))) {
      return res.status(403).json({ message: 'You can only create tasks in teams where you are a Leader or Member' });
    }
    if (!data.teamspaceId && !access.isAdmin(req.user) && !data.assignee) data.assignee = req.user.name; // keep it visible to its creator
    if (data.status === 'Completed' && !(await access.canApprove(req.user, data))) data.status = 'In Review';
    const task = new Task({ ...data, updatedBy: req.user.name });
    await task.save();
    // Fire workflow trigger (no broadcast notification for create)
    workflowEngine.fire('task_created', task.toObject());
    res.status(201).json(task);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Duplicate one or more tasks (and their subtasks). The copy keeps the details
// (description, assignee, dates, project, sprint, team, tags, custom fields,
// estimate) and starts fresh: status "Not Yet Started", no progress, hours
// logged, comments, attachments or Notion link.
app.post('/api/tasks/duplicate', async (req, res) => {
  try {
    const ids = [...new Set((Array.isArray(req.body.ids) ? req.body.ids : []).map(str).filter(Boolean))].slice(0, 200);
    if (!ids.length) return res.status(400).json({ message: 'Select at least one task to duplicate' });
    const picked = await Task.find({ id: { $in: ids } });
    const pickedIds = new Set(picked.map(t => t.id));
    const created = [];
    let skipped = ids.length - picked.length;

    const allowed = async (t) => (await access.canSeeTask(req.user, t))
      && (t.teamspaceId ? await access.canContribute(req.user, t.teamspaceId) : await access.canEditTask(req.user, t));

    const copyOf = (t, parentId, isRoot) => new Task({
      id: `task_${crypto.randomUUID()}`,
      title: isRoot ? `${t.title || 'Untitled'} (copy)` : t.title,
      description: t.description || '',
      status: 'Not Yet Started',
      priority: t.priority || '',
      assignee: t.assignee || '',
      dueDate: t.dueDate, startDate: t.startDate,
      projectId: t.projectId, sprintId: t.sprintId, pageId: t.pageId,
      teamspaceId: t.teamspaceId,
      parentId,
      estimatedHours: t.estimatedHours || 0, actualHours: 0, progress: null,
      taskType: (t.taskType || []).filter(x => x !== 'Notion'), // "Notion" marks imported tasks only
      customProperties: (t.customProperties || []).map(p => ({ definitionId: p.definitionId, value: p.value })),
      createdDate: new Date(), updatedBy: req.user.name,
    });

    for (const t of picked) {
      // A subtask whose parent is also selected is copied together with that parent.
      if (t.parentId && pickedIds.has(t.parentId)) continue;
      if (!(await allowed(t))) { skipped++; continue; }
      const root = copyOf(t, t.parentId, true);
      await root.save(); created.push(root);
      // subtasks, level by level
      let level = [[t.id, root.id]];
      for (let depth = 0; level.length && depth < 5; depth++) {
        const next = [];
        for (const [oldId, newId] of level) {
          for (const child of await Task.find({ parentId: oldId })) {
            const c = copyOf(child, newId, false);
            await c.save(); created.push(c); next.push([child.id, c.id]);
          }
        }
        level = next;
      }
    }
    res.status(201).json({ created, skipped });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/tasks/:id', async (req, res) => {
  try {
    const updates = { ...pick(req.body, TASK_FIELDS.filter(f => f !== 'id')), updatedBy: req.user.name };
    if ('progress' in updates) updates.progress = normProgress(updates.progress);
    const actorName = req.user.name;

    const oldTask = await Task.findOne({ id: req.params.id });
    if (!oldTask || !(await access.canSeeTask(req.user, oldTask))) return res.status(404).json({ message: 'Task not found' });
    if (!(await access.canEditTask(req.user, oldTask))) {
      return res.status(403).json({ message: 'You do not have edit access to this task' });
    }

    // Team placement: a task follows its project's team; moving it to another
    // team needs Leader/Member access there.
    if ('projectId' in updates && updates.projectId !== oldTask.projectId) {
      const team = await teamForProject(updates.projectId);
      if (team !== undefined) updates.teamspaceId = team;
    }
    if ('teamspaceId' in updates) {
      updates.teamspaceId = updates.teamspaceId || null;
      if (String(updates.teamspaceId || '') === String(oldTask.teamspaceId || '')) delete updates.teamspaceId;
      else if (updates.teamspaceId && !(await access.canContribute(req.user, updates.teamspaceId))) {
        return res.status(403).json({ message: 'You can only move tasks into teams where you are a Leader or Member' });
      }
    }

    // Review: only an approver (team Leader who is not the assignee, or an Admin)
    // completes or rejects a task. Anyone else marking it Completed submits it
    // for review instead.
    const reviewNote = String(req.body.reviewNote || '').trim().slice(0, 2000);
    if (updates.status && updates.status !== oldTask.status) {
      const approver = await access.canApprove(req.user, { ...oldTask.toObject(), ...updates });
      if (updates.status === 'Completed' && !approver) updates.status = oldTask.status === 'In Review' ? undefined : 'In Review';
      if (updates.status === 'Rejected' && !approver) {
        return res.status(403).json({ message: 'Only a team Leader (not the assignee) or an Admin can reject a task' });
      }
      if (!updates.status) delete updates.status;
    }
    if (updates.status === 'Rejected' && reviewNote) {
      updates.$push = { comments: { id: `c_${crypto.randomUUID()}`, author: actorName, text: `Rejected — please redo: ${reviewNote}`, createdAt: new Date(), reactions: [] } };
    }

    // Completion stamp for the employee KPI dashboard (on-time delivery).
    if (updates.status === 'Completed' && oldTask.status !== 'Completed') updates.completedAt = new Date();
    else if (updates.status && updates.status !== 'Completed' && oldTask.status === 'Completed') updates.completedAt = null;
    const task = await Task.findOneAndUpdate({ id: req.params.id }, updates, { new: true, runValidators: true });
    if (!task) return res.status(404).json({ message: 'Task not found' });

    // An attachment we mirrored to Notion was removed here: remove the Notion
    // block too, or the next sync would find it on the page and re-add it.
    if (Array.isArray(updates.attachments)) {
      const kept = new Set(updates.attachments.map(a => a?.id).filter(Boolean));
      for (const a of oldTask.attachments || []) {
        if (a.notionMirrored && a.notionBlockId && !kept.has(a.id)) {
          notionFiles.removeMirroredBlock(a.notionBlockId)
            .catch(err => console.warn(`Notion block delete failed for ${a.notionBlockId}: ${err.message}`));
        }
      }
    }

    if (oldTask) {
      // Status changed
      if (updates.status && oldTask.status !== updates.status) {
        const ctx = { fromStatus: oldTask.status, toStatus: updates.status };

        // Task submitted for review → notify the team's Leaders (Admins if it has none)
        if (updates.status === 'In Review') {
          for (const reviewer of await access.reviewersFor(task)) {
            createNotification({
              type: 'review_requested',
              title: 'Review Requested',
              message: `"${task.title}" submitted for review by ${task.assignee || 'a team member'}`,
              taskId: task.id,
              taskTitle: task.title,
              userId: reviewer,
              actorName: task.assignee || actorName,
            });
          }
        }

        // Task approved → notify the assignee
        if (updates.status === 'Completed' && oldTask.status === 'In Review') {
          if (task.assignee) {
            createNotification({
              type: 'task_completed',
              title: 'Task Approved ✅',
              message: `"${task.title}" has been approved by ${actorName}`,
              taskId: task.id,
              taskTitle: task.title,
              userId: task.assignee,
              actorName,
            });
          }
        }

        // Task rejected → notify the assignee
        if (updates.status === 'Rejected') {
          if (task.assignee) {
            createNotification({
              type: 'task_rejected',
              title: 'Task Rejected ❌',
              message: `"${task.title}" was rejected by ${actorName}. Please redo it.${reviewNote ? ` Reason: ${reviewNote}` : ''}`,
              taskId: task.id,
              taskTitle: task.title,
              userId: task.assignee,
              actorName,
            });
          }
        }

        workflowEngine.fire('status_changed', task.toObject(), ctx);
      }

      // Assignee changed → notify the new assignee
      if (updates.assignee && oldTask.assignee !== updates.assignee) {
        createNotification({
          type: 'task_assigned',
          title: 'Task Assigned',
          message: `"${task.title}" has been assigned to you by ${actorName}`,
          taskId: task.id,
          taskTitle: task.title,
          userId: updates.assignee,
          actorName,
        });
        workflowEngine.fire('assignee_changed', task.toObject(), { oldAssignee: oldTask.assignee, newAssignee: updates.assignee });
      }

      if (updates.projectId && oldTask.projectId !== updates.projectId) {
        workflowEngine.fire('task_moved_to_project', task.toObject());
      }
      workflowEngine.fire('task_updated', task.toObject());
    }

    res.json(task);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/tasks/:id', async (req, res) => {
  try {
    const task = await Task.findOne({ id: req.params.id });
    if (!task || !(await access.canSeeTask(req.user, task))) return res.status(404).json({ message: 'Task not found' });
    if (!(await access.canDeleteTask(req.user, task))) return res.status(403).json({ message: 'You do not have access to delete this task' });
    await Task.findOneAndDelete({ id: req.params.id });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Upload files to a task. Stored under random keys in the file store; the
// path saved on the task is our authenticated download route (below), so
// attachments are only reachable by signed-in users.
app.post('/api/tasks/:id/attachments', attachmentUpload.array('attachments', 10), async (req, res) => {
  try {
    const task = await Task.findOne({ id: req.params.id });
    if (!task || !(await access.canSeeTask(req.user, task))) return res.status(404).json({ message: 'Task not found' });
    if (!(await access.canEditTask(req.user, task))) return res.status(403).json({ message: 'You do not have edit access to this task' });
    if (!req.files || req.files.length === 0) {
      return res.status(400).json({
        message: 'No valid files uploaded (allowed: pdf, office docs, csv, txt, md, zip, images, mp4/mov, json; max 10MB each)',
      });
    }
    const added = [];
    for (const f of req.files) {
      // multer decodes multipart filenames as latin1; browsers send UTF-8, so
      // "3.48.09 PM" (narrow no-break space) arrived as "3.48.09â¯PM".
      const name = Buffer.from(f.originalname || '', 'latin1').toString('utf8');
      const ext = path.extname(name).toLowerCase();
      const filename = `${crypto.randomBytes(16).toString('hex')}${ext}`;
      await fileStore.putFile(`attachments/${filename}`, f.buffer, f.mimetype);
      // Mirror to the task's Notion page so the file has a durable copy: if our
      // stored bytes are ever lost, the download route re-fetches from Notion.
      let notionBlockId;
      if (task.notionId) {
        try { notionBlockId = await notionFiles.mirrorUpload(task.notionId, f.buffer, name, f.mimetype); }
        catch (err) { console.warn(`Notion mirror failed for ${filename}: ${err.message}`); }
      }
      added.push({
        id: crypto.randomUUID(),
        name,
        path: `/api/files/attachments/${filename}`,
        sizeBytes: f.size,
        addedAt: new Date(),
        ...(notionBlockId ? { notionBlockId, notionMirrored: true } : {}),
      });
    }
    task.attachments.push(...added);
    task.updatedBy = req.user.name;
    await task.save();
    res.status(201).json({ attachments: task.attachments });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Authenticated attachment download — streams from the file store.
// Mint a signed, expiring preview link for an attachment (1 hour). Used by
// the in-app preview modal and passed to the Microsoft Office viewer for
// doc/ppt/xls rendering.
app.get('/api/files/attachments/:key/signed-url', async (req, res) => {
  try {
    if (!/^[a-f0-9]{32}\.[a-z0-9]{2,5}$/.test(req.params.key)) {
      return res.status(400).json({ message: 'Bad key' });
    }
    // Expiry snaps to 6h buckets so the URL is identical for every request in a
    // bucket — that lets the browser cache the file (cache is keyed on full URL).
    const BUCKET = 6 * 3600;
    const exp = (Math.floor(Date.now() / 1000 / BUCKET) + 1) * BUCKET + 3600;
    const sig = signPreviewToken(req.params.key, exp);
    // `path` is same-origin (used by the app itself); `url` is absolute for the
    // Office viewer. Trailing slashes are stripped: "https://host/" + "/files/…"
    // would give "//files/…", which the SPA fallback answers with index.html.
    const base = (process.env.SERVER_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
    const rel = `/files/att-preview/${req.params.key}?exp=${exp}&sig=${sig}`;
    res.json({ url: `${base}${rel}`, path: rel, expiresAt: exp });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/files/attachments/:key', async (req, res) => {
  try {
    if (!/^[a-f0-9]{32}\.[a-z0-9]{2,5}$/.test(req.params.key)) return res.status(400).end();
    const f = await getAttachmentFile(req.params.key);
    if (!f) return res.status(404).json({ message: 'File not found' });
    if (f.contentType) res.setHeader('Content-Type', f.contentType);
    if (f.contentLength) res.setHeader('Content-Length', f.contentLength);
    res.setHeader('Content-Disposition', 'attachment');
    f.body.pipe(res);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==================== NOTIFICATION ROUTES ====================
// Notifications are always scoped to the authenticated user (no ?user= spoofing).
app.get('/api/notifications', async (req, res) => {
  try {
    const notifications = await Notification.find({ userId: req.user.name })
      .sort({ createdAt: -1 })
      .limit(50);
    res.json(notifications);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/notifications/unread-count', async (req, res) => {
  try {
    const count = await Notification.countDocuments({ read: false, userId: req.user.name });
    res.json({ count });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/notifications/:id/read', async (req, res) => {
  try {
    await Notification.findOneAndUpdate({ _id: req.params.id, userId: req.user.name }, { read: true });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/notifications/mark-all-read', async (req, res) => {
  try {
    await Notification.updateMany({ read: false, userId: req.user.name }, { read: true });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/notifications/:id', async (req, res) => {
  try {
    await Notification.findOneAndDelete({ _id: req.params.id, userId: req.user.name });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==================== PROPERTY DEFINITIONS ====================
app.get('/api/properties', async (req, res) => {
  try {
    const props = await PropertyDefinition.find();
    res.json(props);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/properties', async (req, res) => {
  try {
    const prop = new PropertyDefinition(pick(req.body, ['id', 'name', 'type', 'options']));
    await prop.save();
    res.status(201).json(prop);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Deleting a property definition also strips its values from every task
app.delete('/api/properties/:id', requireAdmin, async (req, res) => {
  try {
    const prop = await PropertyDefinition.findOneAndDelete({ id: req.params.id });
    if (!prop) return res.status(404).json({ message: 'Property not found' });
    await Task.updateMany({}, { $pull: { customProperties: { definitionId: req.params.id } } });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==================== WORKFLOW ROUTES ====================
// Every workflow belongs to one team and runs only on that team's tasks.
// Reading: members of the team. Writing: the team's Leaders and Admins.
const WORKFLOW_FIELDS = ['name', 'description', 'icon', 'color', 'enabled', 'trigger', 'conditions', 'actions'];

async function workflowForLeader(req, res) {
  const wf = await Workflow.findById(req.params.id);
  if (!wf) { res.status(404).json({ message: 'Workflow not found' }); return null; }
  if (!(await access.isLeaderOf(req.user, wf.teamspaceId))) {
    res.status(403).json({ message: 'Only this team\'s Leaders or an Admin can change its workflows' });
    return null;
  }
  return wf;
}

app.get('/api/workflows', async (req, res) => {
  try {
    const tsId = str(req.query.teamspaceId);
    const teams = await access.myTeams(req.user);
    let filter;
    if (tsId) {
      if (!access.isAdmin(req.user) && !teams.has(tsId)) return res.json([]);
      filter = { teamspaceId: tsId };
    } else {
      filter = access.isAdmin(req.user) ? {} : { teamspaceId: { $in: [...teams.keys()] } };
    }
    const workflows = await Workflow.find(filter).sort({ createdDate: -1 });
    res.json(workflows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/workflows', async (req, res) => {
  try {
    const teamspaceId = str(req.body.teamspaceId);
    if (!teamspaceId || !mongoose.isValidObjectId(teamspaceId)) return res.status(400).json({ message: 'Pick a team: workflows run inside one team' });
    if (!(await access.isLeaderOf(req.user, teamspaceId))) return res.status(403).json({ message: 'Only this team\'s Leaders or an Admin can add workflows' });
    const workflow = new Workflow({ ...pick(req.body, WORKFLOW_FIELDS), teamspaceId, createdBy: req.user.name });
    await workflow.save();
    res.status(201).json(workflow);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/workflows/:id', async (req, res) => {
  try {
    if (!(await workflowForLeader(req, res))) return;
    const workflow = await Workflow.findByIdAndUpdate(req.params.id, pick(req.body, WORKFLOW_FIELDS), { new: true, runValidators: true });
    res.json(workflow);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/workflows/:id', async (req, res) => {
  try {
    if (!(await workflowForLeader(req, res))) return;
    await Workflow.findByIdAndDelete(req.params.id);
    await WorkflowLog.deleteMany({ workflowId: req.params.id });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/workflows/:id/toggle', async (req, res) => {
  try {
    const wf = await workflowForLeader(req, res);
    if (!wf) return;
    wf.enabled = !wf.enabled;
    await wf.save();
    res.json(wf);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/workflows/:id/logs', async (req, res) => {
  try {
    const logs = await WorkflowLog.find({ workflowId: req.params.id })
      .sort({ executedAt: -1 })
      .limit(50);
    res.json(logs);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/workflow-logs', async (req, res) => {
  try {
    const logs = await WorkflowLog.find().sort({ executedAt: -1 }).limit(100);
    res.json(logs);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/workflows/:id/run', async (req, res) => {
  try {
    const workflow = await workflowForLeader(req, res);
    if (!workflow) return;
    const task = await Task.findOne({ id: str(req.body.taskId) });
    if (!task) return res.status(404).json({ message: 'Task not found' });
    if (String(task.teamspaceId || '') !== String(workflow.teamspaceId || '')) {
      return res.status(400).json({ message: 'This workflow only runs on tasks of its own team' });
    }
    await workflowEngine.fire(workflow.trigger.type, task.toObject());
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==================== SPRINT ROUTES ====================
const SPRINT_FIELDS = ['name', 'goal', 'projectId', 'status', 'startDate', 'endDate', 'teamspaceId'];

// GET all sprints (optionally filter by projectId)
// Creating and managing sprints/projects is for the team's Leaders and the Admin.
const MANAGE_MSG = 'Only this team\'s Leaders or an Admin can do that';
async function canManageTeam(user, teamspaceId) {
  if (!teamspaceId) return access.isAdmin(user);
  return access.isLeaderOf(user, teamspaceId);
}

app.get('/api/sprints', async (req, res) => {
  try {
    const filter = {};
    if (str(req.query.projectId)) filter.projectId = req.query.projectId;
    // Sprints belong to one team and show only there.
    const tsId = str(req.query.teamspaceId);
    if (tsId) {
      if (!mongoose.isValidObjectId(tsId)) return res.json([]); // e.g. the Personal space
      if (!access.isAdmin(req.user) && !(await access.levelFor(req.user, tsId))) return res.json([]);
      filter.teamspaceId = tsId;
    } else if (!access.isAdmin(req.user)) {
      filter.teamspaceId = { $in: [...(await access.myTeams(req.user)).keys()] };
    }
    const sprints = await Sprint.find(filter).sort({ startDate: -1 });
    // Single aggregation for counts/points (was N+1)
    const sprintIds = sprints.map(s => s._id.toString());
    const agg = await Task.aggregate([
      { $match: { sprintId: { $in: sprintIds } } },
      { $group: {
          _id: '$sprintId',
          taskCount: { $sum: 1 },
          doneCount: { $sum: { $cond: [{ $eq: ['$status', 'Completed'] }, 1, 0] } },
          totalPoints: { $sum: { $ifNull: ['$estimatedHours', 0] } },
      } },
    ]);
    const aggMap = Object.fromEntries(agg.map(a => [a._id, a]));
    res.json(sprints.map(s => {
      const a = aggMap[s._id.toString()] || {};
      return { ...s.toObject(), taskCount: a.taskCount || 0, doneCount: a.doneCount || 0, totalPoints: a.totalPoints || 0 };
    }));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET single sprint + its tasks
app.get('/api/sprints/:id', async (req, res) => {
  try {
    const sprint = await Sprint.findById(req.params.id);
    if (!sprint) return res.status(404).json({ message: 'Sprint not found' });
    const scope = await access.taskScope(req.user);
    const tasks = await Task.find(scope ? { $and: [{ sprintId: req.params.id }, scope] } : { sprintId: req.params.id }).sort({ createdDate: -1 });
    res.json({ ...sprint.toObject(), tasks });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// NOTION SYNC (Admin-only; token comes from server env, never from the browser)
app.post('/api/sprints/notion/sync', requireAdmin, async (req, res) => {
  try {
    const token = process.env.NOTION_TOKEN || str(req.body.token);
    const databaseId = str(req.body.databaseId);
    const teamspaceId = str(req.body.teamspaceId);
    if (!token || !databaseId) return res.status(400).json({ error: 'Notion token (server env) and Database ID are required' });

    const { Client } = require('@notionhq/client');
    const notion = new Client({ auth: token });
    const response = await notion.databases.query({ database_id: databaseId });

    const sprintsToInsert = [];
    for (const page of response.results) {
      const nameProp = Object.values(page.properties).find(p => p.type === 'title');
      const name = nameProp && nameProp.title[0] ? nameProp.title[0].plain_text : 'Untitled Sprint';

      const statusProp = Object.values(page.properties).find(p => p.type === 'select' || p.type === 'status');
      const statusStr = statusProp?.select?.name || statusProp?.status?.name || 'planned';
      const status = statusStr.toLowerCase() === 'active' || statusStr.toLowerCase() === 'in progress' ? 'active'
                   : statusStr.toLowerCase() === 'completed' || statusStr.toLowerCase() === 'done' ? 'completed' : 'planned';

      const dateProp = Object.values(page.properties).find(p => p.type === 'date');
      const startDate = dateProp?.date?.start || new Date();
      const endDate = dateProp?.date?.end || null;

      sprintsToInsert.push({
        name,
        status,
        startDate,
        endDate,
        goal: 'Imported from Notion',
        teamspaceId: teamspaceId || undefined
      });
    }

    if (sprintsToInsert.length > 0) {
      await Sprint.insertMany(sprintsToInsert);
    }

    res.json({ message: `Successfully imported ${sprintsToInsert.length} sprints from Notion`, count: sprintsToInsert.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// CREATE sprint
app.post('/api/sprints', async (req, res) => {
  try {
    const data = pick(req.body, SPRINT_FIELDS);
    // A sprint is created inside a team, by that team's Leader or an Admin.
    if (!mongoose.isValidObjectId(data.teamspaceId)) return res.status(400).json({ message: 'Open a team to create a sprint in it' });
    if (!(await canManageTeam(req.user, data.teamspaceId))) return res.status(403).json({ message: MANAGE_MSG });
    const sprint = new Sprint({ ...data, createdBy: req.user.name });
    await sprint.save();
    res.status(201).json(sprint);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// UPDATE sprint metadata
app.put('/api/sprints/:id', async (req, res) => {
  try {
    const current = await Sprint.findById(req.params.id, 'teamspaceId');
    if (!current) return res.status(404).json({ message: 'Sprint not found' });
    if (!(await canManageTeam(req.user, current.teamspaceId))) return res.status(403).json({ message: MANAGE_MSG });
    const updates = pick(req.body, SPRINT_FIELDS);
    // Moving a sprint to another team needs Leader access there too.
    if ('teamspaceId' in updates && String(updates.teamspaceId || '') !== String(current.teamspaceId || '')
        && !(await canManageTeam(req.user, updates.teamspaceId))) return res.status(403).json({ message: MANAGE_MSG });
    const sprint = await Sprint.findByIdAndUpdate(req.params.id, updates, { new: true, runValidators: true });
    res.json(sprint);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE sprint (tasks become unassigned)
app.delete('/api/sprints/:id', requireAdmin, async (req, res) => {
  try {
    await Sprint.findByIdAndDelete(req.params.id);
    await Task.updateMany({ sprintId: req.params.id }, { $unset: { sprintId: '' } });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// START sprint (set status = active, only one active at a time per project)
app.post('/api/sprints/:id/start', async (req, res) => {
  try {
    const sprint = await Sprint.findById(req.params.id);
    if (!sprint) return res.status(404).json({ message: 'Sprint not found' });
    if (!(await canManageTeam(req.user, sprint.teamspaceId))) return res.status(403).json({ message: MANAGE_MSG });
    // Deactivate any other active sprint in this project
    if (sprint.projectId) {
      await Sprint.updateMany({ projectId: sprint.projectId, status: 'active' }, { status: 'completed', completedAt: new Date() });
    }
    sprint.status = 'active';
    if (!sprint.startDate) sprint.startDate = new Date();
    await sprint.save();
    res.json(sprint);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// COMPLETE sprint — roll unfinished tasks to a target sprint
app.post('/api/sprints/:id/complete', async (req, res) => {
  try {
    const sprint = await Sprint.findById(req.params.id);
    if (!sprint) return res.status(404).json({ message: 'Sprint not found' });
    if (!(await canManageTeam(req.user, sprint.teamspaceId))) return res.status(403).json({ message: MANAGE_MSG });

    const rolloverSprintId = str(req.body.rolloverSprintId); // optional target sprint for unfinished tasks

    if (rolloverSprintId) {
      // Move incomplete tasks to the next sprint
      await Task.updateMany(
        { sprintId: req.params.id, status: { $nin: ['Completed', 'Rejected'] } },
        { sprintId: rolloverSprintId }
      );
    } else {
      // Unassign unfinished tasks from sprint
      await Task.updateMany(
        { sprintId: req.params.id, status: { $nin: ['Completed', 'Rejected'] } },
        { $unset: { sprintId: '' } }
      );
    }

    sprint.status = 'completed';
    sprint.completedAt = new Date();
    await sprint.save();
    res.json(sprint);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ADD task to sprint
app.post('/api/sprints/:id/tasks', async (req, res) => {
  try {
    const taskId = str(req.body.taskId);
    const existing = await Task.findOne({ id: taskId });
    if (!existing || !(await access.canSeeTask(req.user, existing))) return res.status(404).json({ message: 'Task not found' });
    if (!(await access.canEditTask(req.user, existing))) return res.status(403).json({ message: 'You do not have edit access to this task' });
    const task = await Task.findOneAndUpdate({ id: taskId }, { sprintId: req.params.id }, { new: true });
    res.json(task);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// REMOVE task from sprint
app.delete('/api/sprints/:id/tasks/:taskId', async (req, res) => {
  try {
    const existing = await Task.findOne({ id: req.params.taskId });
    if (!existing || !(await access.canSeeTask(req.user, existing))) return res.status(404).json({ message: 'Task not found' });
    if (!(await access.canEditTask(req.user, existing))) return res.status(403).json({ message: 'You do not have edit access to this task' });
    await Task.findOneAndUpdate({ id: req.params.taskId }, { $unset: { sprintId: '' } });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==================== PAGE ROUTES ====================
const PAGE_FIELDS = ['title', 'icon', 'content', 'hasDatabase'];

app.get('/api/pages', async (req, res) => {
  try {
    const pages = await Page.find().sort({ updatedDate: -1 });
    res.json(pages);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/pages/:id', async (req, res) => {
  try {
    const page = await Page.findById(req.params.id);
    if (!page) return res.status(404).json({ message: 'Page not found' });
    res.json(page);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/pages', async (req, res) => {
  try {
    const page = new Page({ ...pick(req.body, PAGE_FIELDS), createdBy: req.user.name });
    await page.save();
    res.status(201).json(page);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/pages/:id', async (req, res) => {
  try {
    const page = await Page.findByIdAndUpdate(req.params.id, { ...pick(req.body, PAGE_FIELDS), updatedDate: new Date() }, { new: true, runValidators: true });
    if (!page) return res.status(404).json({ message: 'Page not found' });
    res.json(page);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Deleting a page cascades to its tasks — restricted to Admin or the page creator
app.delete('/api/pages/:id', async (req, res) => {
  try {
    const page = await Page.findById(req.params.id);
    if (!page) return res.status(404).json({ message: 'Page not found' });
    if (req.user.role !== 'Admin' && page.createdBy !== req.user.name) {
      return res.status(403).json({ message: 'Only an Admin or the page creator can delete this page' });
    }
    await Page.findByIdAndDelete(req.params.id);
    // Delete all tasks associated with this page
    await Task.deleteMany({ pageId: req.params.id });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==================== ORG CHART ROUTES ====================

// GET org chart (optionally filter by teamspaceId)
app.get('/api/orgchart', async (req, res) => {
  try {
    const filter = {};
    if (str(req.query.teamspaceId)) {
      filter.teamspaceId = req.query.teamspaceId;
    } else {
      filter.teamspaceId = null;
    }
    const chart = await OrgChart.findOne(filter);
    if (!chart) return res.json({ nodes: [], edges: [] });
    res.json(chart);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT (upsert) org chart — Admin-only: this drives approval hierarchies
app.put('/api/orgchart', requireAdmin, async (req, res) => {
  try {
    const { nodes, edges, teamspaceId } = req.body;
    const filter = { teamspaceId: str(teamspaceId) || null };
    const chart = await OrgChart.findOneAndUpdate(
      filter,
      { nodes, edges, updatedBy: req.user.name, updatedAt: new Date() },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
    res.json(chart);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET hierarchy info for a specific member
// Returns: the node, its parent chain (managers), and direct reports
app.get('/api/orgchart/hierarchy/:memberId', async (req, res) => {
  try {
    const { memberId } = req.params;
    const tsId = str(req.query.teamspaceId) || null;
    const filter = tsId ? { teamspaceId: tsId } : { teamspaceId: null };
    const chart = await OrgChart.findOne(filter);
    if (!chart) return res.json({ node: null, managers: [], directReports: [] });

    // Find the node for this member
    const node = chart.nodes.find(n => n.memberId === memberId);
    if (!node) return res.json({ node: null, managers: [], directReports: [] });

    // Build adjacency
    const parentMap = {};
    const childMap = {};
    chart.edges.forEach(e => {
      parentMap[e.to] = e.from;
      if (!childMap[e.from]) childMap[e.from] = [];
      childMap[e.from].push(e.to);
    });

    // Walk up to find all managers
    const managers = [];
    let current = node.id;
    while (parentMap[current]) {
      const parentNode = chart.nodes.find(n => n.id === parentMap[current]);
      if (parentNode) managers.push({ id: parentNode.id, name: parentNode.name, orgRole: parentNode.orgRole, memberId: parentNode.memberId });
      current = parentMap[current];
    }

    // Direct reports
    const directReportIds = childMap[node.id] || [];
    const directReports = directReportIds
      .map(rid => chart.nodes.find(n => n.id === rid))
      .filter(Boolean)
      .map(n => ({ id: n.id, name: n.name, orgRole: n.orgRole, memberId: n.memberId }));

    // All subordinates (recursive)
    const allSubordinates = [];
    const queue = [...directReportIds];
    while (queue.length) {
      const cid = queue.shift();
      const cNode = chart.nodes.find(n => n.id === cid);
      if (cNode) allSubordinates.push({ id: cNode.id, name: cNode.name, orgRole: cNode.orgRole, memberId: cNode.memberId });
      (childMap[cid] || []).forEach(sub => queue.push(sub));
    }

    res.json({
      node: { id: node.id, name: node.name, orgRole: node.orgRole, department: node.department, memberId: node.memberId },
      managers,
      directReports,
      allSubordinates,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==================== PRODUCTION: SERVE FRONTEND ====================
// In production the built SPA (frontend/dist) is served by this same process,
// so erp.mayvel.ai is one service: / -> app, /api -> API, /uploads -> files.
const distDir = path.join(__dirname, '../frontend/dist');
if (fs.existsSync(path.join(distDir, 'index.html'))) {
  // Cache policy: Vite's hashed /assets are immutable, so cache them for a year;
  // the HTML shell must NEVER be cached — otherwise an edge/proxy (Hostinger's
  // LiteSpeed honoured the old 1h max-age) keeps serving stale bundle references
  // for up to an hour after every deploy.
  const spaCacheHeaders = (res, filePath) => {
    if (filePath.endsWith('index.html')) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    } else if (filePath.includes(`${path.sep}assets${path.sep}`)) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    }
  };
  app.use(express.static(distDir, { maxAge: '1h', index: 'index.html', setHeaders: spaCacheHeaders }));
  // SPA fallback for anything that isn't API/uploads/health
  // Only real page routes fall back to the shell. Built assets and file routes
  // must 404 when missing — answering them with index.html (HTTP 200) makes a
  // stale/absent bundle look "deployed" and turns a missing script into a
  // white screen instead of an obvious error.
  app.get(/^(?!\/api\/|\/uploads\/|\/healthz|\/assets\/|\/files\/).*/, (req, res) => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.sendFile(path.join(distDir, 'index.html'));
  });
  console.log('Serving frontend from', distDir);
}

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
  console.log(`SSO configured: ${microsoftAuth.isConfigured() ? 'yes' : 'NO — set AZURE_TENANT_ID / AZURE_CLIENT_ID in .env'}`);
  console.log(`File storage: ${fileStore.describeBackend()}`);

  // Schedule due-date-approaching checks every hour
  setInterval(() => {
    workflowEngine.runScheduledChecks();
  }, 60 * 60 * 1000);
  setTimeout(() => workflowEngine.runScheduledChecks(), 5000);

  // Notion auto-sync: every hour on the hour (incl. the 8 AM morning sync)
  require('./services/notionSyncScheduler').start();
});
