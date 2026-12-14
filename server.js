const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = __dirname;
loadEnvFile(path.join(ROOT, '.env'));
const DATA_DIR = path.join(ROOT, 'data');
const UPLOAD_DIR = path.join(ROOT, 'uploads');
const CONTENT_FILE = path.join(DATA_DIR, 'content.json');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const AUDIT_FILE = path.join(DATA_DIR, 'audit-log.json');
const SECRET_FILE = path.join(DATA_DIR, 'server-secret.txt');
const PORT = Number(process.env.PORT || 3000);
const SESSION_COOKIE = 'menu_admin_session';
const SESSION_AGE_SECONDS = 60 * 60 * 8;
const IS_PRODUCTION = process.env.NODE_ENV === 'production';
const LOGIN_RATE_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_RATE_MAX = 8;
const SERVICE_TEXT_LIMITS = {
  title: 140,
  heroTitle: 160,
  category: 80,
  summary: 500,
  sideSummary: 320,
  description: 8000
};
const IMAGE_TEXT_LIMITS = {
  alt: 180,
  caption: 240,
  src: 2048,
  heroImage: 2048
};
const PARTNER_TEXT_LIMITS = {
  name: 100,
  role: 100,
  image: 2048
};
const DISPLAY_NAME_MAX = 80;
const IMGBB_API_KEY = process.env.IMGBB_API_KEY || '';
const IMGBB_EXPIRATION_SECONDS = Number(process.env.IMGBB_EXPIRATION_SECONDS || 0);
const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const SUPABASE_CONTENT_TABLE = process.env.SUPABASE_CONTENT_TABLE || 'site_content';
const SUPABASE_AUDIT_TABLE = process.env.SUPABASE_AUDIT_TABLE || 'audit_log';
const SUPABASE_CONTENT_KEY = process.env.SUPABASE_CONTENT_KEY || 'menu-real-estate-content';
const SUPABASE_USERS_KEY = process.env.SUPABASE_USERS_KEY || 'menu-real-estate-users';
const SUPABASE_AUDIT_KEY = process.env.SUPABASE_AUDIT_KEY || 'menu-real-estate-audit';
let supabaseHydrationPromise = null;
let supabaseHydrated = false;
let supabaseUsersHydrationPromise = null;
let supabaseUsersHydrated = false;
let supabaseAuditHydrationPromise = null;
let supabaseAuditHydrated = false;
let supabaseAuditUsesTable = true;
const loginAttempts = new Map();
const serviceRequestAttempts = new Map();
const supabaseState = {
  contentReady: false,
  usersReady: false,
  auditReady: false,
  contentError: '',
  usersError: '',
  auditError: ''
};

const ROLE_DEFS = {
  admin: {
    label: 'Admin',
    permissions: ['content:edit', 'images:manage', 'partners:manage', 'team:manage', 'users:manage', 'audit:view']
  },
  editor: {
    label: 'Content Editor',
    permissions: ['content:edit', 'images:manage', 'partners:manage', 'team:manage']
  },
  image_editor: {
    label: 'Image Only Partner',
    permissions: ['images:manage']
  }
};

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml'
};

ensureSetup();

const server = http.createServer(async (req, res) => {
  try {
    const requestUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = decodeURIComponent(requestUrl.pathname);

    if (pathname === '/healthz' || pathname === '/health') {
      await sendHealth(res);
      return;
    }

    if (pathname.startsWith('/api/')) {
      await handleApi(req, res, pathname);
      return;
    }

    if (pathname === '/favicon.ico') {
      res.writeHead(302, { Location: '/assets/favicon.png', 'Cache-Control': 'public, max-age=86400' });
      res.end();
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 405, { error: 'Method not allowed' });
      return;
    }

    if (pathname === '/data/content.json') {
      await hydrateContentFromSupabaseOnce();
    }

    const dynamic = pathname.match(/^\/services\/([a-z0-9-]+)\.html$/);
    if (dynamic && !fs.existsSync(path.join(ROOT,'services',dynamic[1]+'.html'))) {
      const content = await getManagedContent();
      if (!Object.hasOwn(content.services,dynamic[1])) return sendText(res,404,'Not found');
      const template = fs.readFileSync(path.join(ROOT,'services','real-estate-consultation.html'),'utf8');
      const service = content.services[dynamic[1]];
      const safe = value => String(value || '').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
      const html = renderServiceNavigation(template).replace(/<title>[\s\S]*?<\/title>/i,()=>'<title>'+safe(service.title)+' | MENU Real Estate Group</title>');
      res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});
      return res.end(req.method === 'HEAD' ? undefined : html);
    }
    serveStatic(res, pathname, req.method === 'HEAD');
  } catch (error) {
    console.error(error);
    sendJson(res, error.statusCode || 500, { error: error.publicMessage || error.message || 'Server error' });
  }
});

server.listen(PORT, () => {
  const users = readJson(USERS_FILE, []);
  const defaultNote = path.join(DATA_DIR, 'initial-admin.txt');
  console.log(`MENU Real Estate admin server running at http://localhost:${PORT}`);
  console.log(`Admin panel: http://localhost:${PORT}/admin`);
  if (fs.existsSync(defaultNote) && users.length === 1 && users[0].username === 'admin') {
    console.log(`Initial admin credentials are saved in: ${defaultNote}`);
  }
});


function escapeEmailHtml(value) {
  return String(value || '').replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
}
function brandedEmail(title, message, detailLines) {
  const logo = 'https://realestate-4ztv.onrender.com/assets/logo.jpg';
  const website = 'https://realestate-4ztv.onrender.com/';
  return '<!doctype html><html><body style="margin:0;background:#f5f5f3;font-family:Arial,sans-serif;color:#071d33">' +
    '<div style="max-width:620px;margin:24px auto;background:#fff;border-radius:18px;overflow:hidden;border:1px solid #e5e5e5">' +
    '<header style="padding:26px;text-align:center;background:#fff"><img src="' + logo + '" width="105" alt="MENU Real Estate Group" style="max-width:100%;height:auto">' +
    '<p style="color:#9a682b;font-size:13px;font-weight:bold">Complete Property Solutions in Rwanda</p></header>' +
    '<main style="padding:8px 30px 30px"><h2>' + escapeEmailHtml(title) + '</h2><p>' + escapeEmailHtml(message) + '</p>' +
    (detailLines || []).map(line => '<p style="padding:9px 0;border-bottom:1px solid #eee">' + escapeEmailHtml(line) + '</p>').join('') +
    '</main><footer style="padding:20px 30px;background:#071d33;color:#fff;text-align:center;font-size:13px">' +
    'MENU Real Estate Group<br>+250 782 616 150<br><a style="color:#f0c37b" href="' + website + '">Visit our website</a></footer></div></body></html>';
}

async function handleServiceRequest(req, res) {
  const key = process.env.RESEND_API_KEY;
  const from = process.env.REQUEST_FROM_EMAIL;
  const to = process.env.REQUEST_TO_EMAIL || 'menurealestategroup@gmail.com';
  if (!key || !from) return sendJson(res, 503, { error: 'Email delivery is not configured yet.' });
  const ip = req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  const attempts = (serviceRequestAttempts.get(ip) || []).filter(t => now - t < 3600000);
  if (attempts.length >= 5) return sendJson(res, 429, { error: 'Too many requests. Try again later.' });
  let body;
  try { body = await readBody(req, 12000); }
  catch { return sendJson(res, 400, { error: 'Invalid request.' }); }
  if (body.website) return sendJson(res, 200, { ok: true });
  const limits = { name: 100, phone: 30, email: 160, service: 160, message: 2500 };
  const values = {};
  for (const [field, max] of Object.entries(limits)) {
    if (typeof body[field] !== 'string') return sendJson(res, 400, { error: 'Complete all fields.' });
    values[field] = body[field].trim();
    if (!values[field] || values[field].length > max || (field !== 'message' && /[\r\n]/.test(values[field]))) {
      return sendJson(res, 400, { error: 'Invalid ' + field + '.' });
    }
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(values.email)) return sendJson(res, 400, { error: 'Invalid email address.' });
  serviceRequestAttempts.set(ip, [...attempts, now]);
  if (serviceRequestAttempts.size > 1000) {
    for (const [address, times] of serviceRequestAttempts) {
      if (!times.some(t => now - t < 3600000)) serviceRequestAttempts.delete(address);
    }
  }
  const send = async payload => {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, ...payload }),
      signal: AbortSignal.timeout(12000)
    });
    if (!response.ok) throw new Error('Email provider HTTP ' + response.status);
  };
  try {
    await send({
      to: [to], reply_to: values.email, subject: 'Service request: ' + values.service,
      text: ['New website service request', 'Name: ' + values.name, 'Phone: ' + values.phone,
        'Email: ' + values.email, 'Service: ' + values.service, 'Message:', values.message, 'Website: https://realestate-4ztv.onrender.com/'].join('\n'),
      html: brandedEmail('New client request', 'A customer contacted MENU Real Estate Group.', ['Name: ' + values.name, 'Phone: ' + values.phone, 'Email: ' + values.email, 'Service: ' + values.service, 'Message: ' + values.message])
    });
  } catch (error) {
    console.error('Service request failed:', error.message);
    return sendJson(res, 502, { error: 'Could not send the request. Please try again.' });
  }
  let confirmationSent = true;
  try {
    await send({
      to: [values.email], subject: 'Your request was received - MENU Real Estate Group',
      text: 'Hello ' + values.name + ',\n\nWe received your request for ' + values.service +
        '. Our team will contact you soon.\n\nMENU Real Estate Group\n+250 782 616 150\nhttps://realestate-4ztv.onrender.com/',
      html: brandedEmail('Thank you, ' + values.name, 'We received your request for ' + values.service + '. Our team will contact you soon.', ['Contact: +250 782 616 150'])
    });
  } catch (error) {
    confirmationSent = false;
    console.error('Confirmation email failed:', error.message);
  }
  sendJson(res, 200, { ok: true, confirmationSent });
}

async function handleApi(req, res, pathname) {
  if (!isSafeMethod(req.method) && !isSameOriginRequest(req)) {
    sendJson(res, 403, { error: 'Request origin is not allowed.' });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/health') {
    await sendHealth(res);
    return;
  }

  if (req.method === 'POST' && pathname === '/api/service-requests') {
    await handleServiceRequest(req, res);
    return;
  }
  if (req.method === 'POST' && pathname === '/api/login') {
    const body = await readBody(req);
    const rateKey = loginRateKey(req, body.username);
    if (isLoginRateLimited(rateKey)) {
      sendJson(res, 429, { error: 'Too many login attempts. Try again in a few minutes.' });
      return;
    }
    await hydrateUsersFromSupabaseOnce();
    const users = readUsers();
    const user = users.find(item => item.username.toLowerCase() === String(body.username || '').toLowerCase());
    if (!user || !user.active || !verifyPassword(String(body.password || ''), user.password)) {
      recordLoginFailure(rateKey);
      sendJson(res, 401, { error: 'Invalid username or password' });
      return;
    }

    clearLoginFailures(rateKey);
    const session = createSession(user);
    audit(user, 'login', { username: user.username });
    res.setHeader('Set-Cookie', sessionCookie(session, SESSION_AGE_SECONDS));
    sendJson(res, 200, { user: publicUser(user), roles: publicRoles() });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/logout') {
    const user = getUserFromRequest(req);
    if (user) audit(user, 'logout', {});
    res.setHeader('Set-Cookie', sessionCookie('', 0));
    sendJson(res, 200, { ok: true });
    return;
  }

  await hydrateUsersFromSupabaseOnce();
  const user = requireUser(req, res);
  if (!user) return;

  if (req.method === 'GET' && pathname === '/api/session') {
    sendJson(res, 200, { user: publicUser(user), roles: publicRoles() });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/content') {
    sendJson(res, 200, await getManagedContent());
    return;
  }

  if (req.method === 'GET' && pathname === '/api/admin/status') {
    sendJson(res, 200, await getAdminStatus());
    return;
  }

  if (req.method === 'GET' && pathname === '/api/export') {
    if (!requirePermission(user, res, 'content:edit')) return;
    await exportContent(res, user);
    return;
  }

  if (pathname === '/api/services' && req.method === 'POST') {
    if (!requirePermission(user, res, 'content:edit')) return;
    const body = await readBody(req);
    const content = await getManagedContent();
    const service = {};
    for (const field of ['title','category','summary','description','heroTitle','sideSummary']) {
      const cleaned = ['title','category','summary','description'].includes(field)
        ? cleanRequiredText(body[field], serviceFieldLabel(field), SERVICE_TEXT_LIMITS[field])
        : cleanOptionalText(body[field], serviceFieldLabel(field), SERVICE_TEXT_LIMITS[field]);
      if (cleaned.error) return sendJson(res, 400, {error:cleaned.error});
      service[field] = cleaned.value;
    }
    if (!['Core Service','Specialized Solution'].includes(service.category)) return sendJson(res,400,{error:'Select Services or Solutions.'});
    const base = service.title.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'').slice(0,80) || 'service';
    let id = base, suffix = 2;
    while (Object.hasOwn(content.services,id) || fs.existsSync(path.join(ROOT,'services',id+'.html'))) id = base+'-'+suffix++;
    Object.assign(service,{id,page:'services/'+id+'.html',images:[],heroImage:'',updatedAt:new Date().toISOString(),updatedBy:user.username});
    content.services[id]=service;
    content.updatedAt=service.updatedAt;
    await saveContent(content);
    audit(user,'service:create',{serviceId:id});
    return sendJson(res,201,{service});
  }

  const serviceMatch = pathname.match(/^\/api\/services\/([^/]+)$/);
  if (serviceMatch && req.method === 'PUT') {
    const serviceId = serviceMatch[1];
    const body = await readBody(req);
    await updateService(res, user, serviceId, body);
    return;
  }

  const uploadMatch = pathname.match(/^\/api\/services\/([^/]+)\/upload$/);
  if (uploadMatch && req.method === 'POST') {
    requirePermission(user, res, 'images:manage') && await uploadImage(res, user, uploadMatch[1], await readBody(req, 18 * 1024 * 1024));
    return;
  }

  const imageMatch = pathname.match(/^\/api\/services\/([^/]+)\/images\/([^/]+)$/);
  if (imageMatch && req.method === 'PATCH') {
    if (requirePermission(user, res, 'images:manage')) await updateImage(res, user, imageMatch[1], imageMatch[2], await readBody(req));
    return;
  }

  if (imageMatch && req.method === 'DELETE') {
    if (requirePermission(user, res, 'images:manage')) await deleteImage(res, user, imageMatch[1], imageMatch[2]);
    return;
  }

  if ((pathname === '/api/listings/upload' || pathname === '/api/events/upload') && req.method === 'POST') {
    if (!requirePermission(user,res,'content:edit')) return;
    if (!requirePermission(user,res,'images:manage')) return;
    const image = await storeUploadedImage(res,pathname.includes('/events/')?'event':'property',await readBody(req,18*1024*1024));
    if (image) sendJson(res,201,{src:image.src});
    return;
  }
  const collectionRoot = pathname.match(/^\/api\/(listings|events)$/);
  const collectionItem = pathname.match(/^\/api\/(listings|events)\/([a-f0-9-]{36})$/);
  if (collectionRoot && req.method === 'POST') {
    if (!requirePermission(user, res, 'content:edit')) return;
    await savePublicCollectionItem(res, user, collectionRoot[1], await readBody(req, 32000));
    return;
  }
  if (collectionItem && req.method === 'PUT') {
    if (!requirePermission(user,res,'content:edit')) return;
    await savePublicCollectionItem(res,user,collectionItem[1],await readBody(req,32000),collectionItem[2]);
    return;
  }
  if (collectionItem && req.method === 'DELETE') {
    if (!requirePermission(user, res, 'content:edit')) return;
    await removePublicCollectionItem(res, user, collectionItem[1], collectionItem[2]);
    return;
  }

  if (pathname === '/api/partners' && req.method === 'POST') {
    if (!requirePermission(user, res, 'partners:manage')) return;
    await createPartner(res, user, await readBody(req, 18 * 1024 * 1024));
    return;
  }

  if (pathname === '/api/team' && req.method === 'POST') {
    if (!requirePermission(user, res, 'team:manage')) return;
    await createTeamMember(res, user, await readBody(req, 18 * 1024 * 1024));
    return;
  }
  const teamMatch = pathname.match(/^\/api\/team\/([^/]+)$/);
  if (teamMatch && req.method === 'DELETE') {
    if (!requirePermission(user, res, 'team:manage')) return;
    await deleteTeamMember(res, user, teamMatch[1]);
    return;
  }

  const partnerMatch = pathname.match(/^\/api\/partners\/([^/]+)$/);
  if (partnerMatch && req.method === 'DELETE') {
    if (!requirePermission(user, res, 'partners:manage')) return;
    await deletePartner(res, user, partnerMatch[1]);
    return;
  }

  if (pathname === '/api/users' && req.method === 'GET') {
    if (!requirePermission(user, res, 'users:manage')) return;
    sendJson(res, 200, { users: readUsers().map(publicUser) });
    return;
  }

  if (pathname === '/api/users' && req.method === 'POST') {
    if (!requirePermission(user, res, 'users:manage')) return;
    await createUser(res, user, await readBody(req));
    return;
  }

  const userMatch = pathname.match(/^\/api\/users\/([^/]+)$/);
  if (userMatch && req.method === 'PATCH') {
    if (!requirePermission(user, res, 'users:manage')) return;
    await updateUser(res, user, userMatch[1], await readBody(req));
    return;
  }

  if (pathname === '/api/me/password' && req.method === 'POST') {
    await updateOwnPassword(res, user, await readBody(req));
    return;
  }

  if (pathname === '/api/audit' && req.method === 'GET') {
    if (!requirePermission(user, res, 'audit:view')) return;
    await hydrateAuditFromSupabaseOnce();
    const records = readJson(AUDIT_FILE, []).slice(-300).reverse();
    sendJson(res, 200, { records });
    return;
  }

  sendJson(res, 404, { error: 'API route not found' });
}

async function updateService(res, user, serviceId, body) {
  const content = await getManagedContent();
  const service = content.services[serviceId];
  if (!service) {
    sendJson(res, 404, { error: 'Service not found' });
    return;
  }

  const requiredTextFields = ['title', 'category', 'summary', 'description'];
  const optionalTextFields = ['heroTitle', 'sideSummary'];
  const textFields = [...requiredTextFields, ...optionalTextFields];
  const imageFields = ['heroImage', 'images'];
  const wantsTextEdit = textFields.some(field => Object.prototype.hasOwnProperty.call(body, field));
  const wantsImageEdit = imageFields.some(field => Object.prototype.hasOwnProperty.call(body, field));

  if (wantsTextEdit && !hasPermission(user, 'content:edit')) {
    sendJson(res, 403, { error: 'You do not have permission to edit text content.' });
    return;
  }

  if (wantsImageEdit && !hasPermission(user, 'images:manage')) {
    sendJson(res, 403, { error: 'You do not have permission to manage images.' });
    return;
  }

  for (const field of requiredTextFields) {
    if (!Object.prototype.hasOwnProperty.call(body, field)) continue;
    const cleaned = cleanRequiredText(body[field], serviceFieldLabel(field), SERVICE_TEXT_LIMITS[field]);
    if (cleaned.error) {
      sendJson(res, 400, { error: cleaned.error });
      return;
    }
    service[field] = cleaned.value;
  }

  for (const field of optionalTextFields) {
    if (!Object.prototype.hasOwnProperty.call(body, field)) continue;
    const cleaned = cleanOptionalText(body[field], serviceFieldLabel(field), SERVICE_TEXT_LIMITS[field]);
    if (cleaned.error) {
      sendJson(res, 400, { error: cleaned.error });
      return;
    }
    service[field] = cleaned.value;
  }

  if (Object.prototype.hasOwnProperty.call(body, 'heroImage')) {
    const cleaned = cleanOptionalText(body.heroImage, 'Hero image', IMAGE_TEXT_LIMITS.heroImage);
    if (cleaned.error) {
      sendJson(res, 400, { error: cleaned.error });
      return;
    }
    service.heroImage = cleaned.value;
  }
  if (Array.isArray(body.images)) service.images = normalizeImages(body.images);

  service.updatedAt = new Date().toISOString();
  service.updatedBy = user.username;
  content.updatedAt = service.updatedAt;
  await saveContent(content);
  audit(user, 'service:update', { serviceId, fields: Object.keys(body).filter(field => field !== 'images') });
  sendJson(res, 200, { service });
}

async function uploadImage(res, user, serviceId, body) {
  const content = await getManagedContent();
  const service = content.services[serviceId];
  if (!service) {
    sendJson(res, 404, { error: 'Service not found' });
    return;
  }

  const storedImage = await storeUploadedImage(res, serviceId, body);
  if (!storedImage) return;
  const alt = cleanOptionalText(body.alt, 'Alt text', IMAGE_TEXT_LIMITS.alt);
  const caption = cleanOptionalText(body.caption, 'Caption', IMAGE_TEXT_LIMITS.caption);
  if (alt.error || caption.error) {
    sendJson(res, 400, { error: alt.error || caption.error });
    return;
  }

  const image = {
    id: crypto.randomUUID(),
    src: storedImage.src,
    provider: storedImage.provider,
    hostedId: storedImage.hostedId || '',
    alt: alt.value || service.title || 'Service image',
    caption: caption.value,
    uploadedBy: user.username,
    uploadedAt: new Date().toISOString()
  };

  service.images = Array.isArray(service.images) ? service.images : [];
  service.images.unshift(image);
  if (body.setAsHero || !service.heroImage) service.heroImage = image.src;
  service.updatedAt = new Date().toISOString();
  service.updatedBy = user.username;
  content.updatedAt = service.updatedAt;
  await saveContent(content);
  audit(user, 'image:upload', { serviceId, imageId: image.id, src: image.src });
  sendJson(res, 201, { image, service });
}

async function updateImage(res, user, serviceId, imageId, body) {
  const content = await getManagedContent();
  const service = content.services[serviceId];
  if (!service || !Array.isArray(service.images)) {
    sendJson(res, 404, { error: 'Image not found' });
    return;
  }
  const image = service.images.find(item => item.id === imageId);
  if (!image) {
    sendJson(res, 404, { error: 'Image not found' });
    return;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'alt')) {
    const cleaned = cleanOptionalText(body.alt, 'Alt text', IMAGE_TEXT_LIMITS.alt);
    if (cleaned.error) {
      sendJson(res, 400, { error: cleaned.error });
      return;
    }
    image.alt = cleaned.value;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'caption')) {
    const cleaned = cleanOptionalText(body.caption, 'Caption', IMAGE_TEXT_LIMITS.caption);
    if (cleaned.error) {
      sendJson(res, 400, { error: cleaned.error });
      return;
    }
    image.caption = cleaned.value;
  }
  if (body.setAsHero) service.heroImage = image.src;
  service.updatedAt = new Date().toISOString();
  service.updatedBy = user.username;
  content.updatedAt = service.updatedAt;
  await saveContent(content);
  audit(user, 'image:update', { serviceId, imageId });
  sendJson(res, 200, { image, service });
}

async function deleteImage(res, user, serviceId, imageId) {
  const content = await getManagedContent();
  const service = content.services[serviceId];
  if (!service || !Array.isArray(service.images)) {
    sendJson(res, 404, { error: 'Image not found' });
    return;
  }
  const index = service.images.findIndex(item => item.id === imageId);
  if (index === -1) {
    sendJson(res, 404, { error: 'Image not found' });
    return;
  }
  const [removed] = service.images.splice(index, 1);
  if (service.heroImage === removed.src) service.heroImage = service.images[0]?.src || '';
  if (removed.src && removed.src.startsWith('/uploads/')) {
    const full = path.resolve(ROOT, `.${removed.src}`);
    if (isPathInside(UPLOAD_DIR, full) && fs.existsSync(full)) fs.unlinkSync(full);
  }
  service.updatedAt = new Date().toISOString();
  service.updatedBy = user.username;
  content.updatedAt = service.updatedAt;
  await saveContent(content);
  audit(user, 'image:delete', { serviceId, imageId });
  sendJson(res, 200, { service });
}

async function savePublicCollectionItem(res, user, kind, body, id = null) {
  const content = await getManagedContent();
  const items = Array.isArray(content[kind]) ? content[kind] : [];
  const previous = id ? items.find(entry => entry.id === id) : null;
  if (id && !previous) return sendJson(res,404,{error:'Entry not found.'});
  const fields = kind === 'listings'
    ? { title: 120, location: 120, type: 40, image: 2048, price: 20 }
    : { title: 120, date: 80, description: 1000 };
  const record = {};
  for (const [field, max] of Object.entries(fields)) {
    const value = typeof body[field] === 'string' ? body[field].trim() : '';
    if (value.length > max) return sendJson(res, 400, { error: field + ' is too long.' });
    record[field] = value;
  }
  if (!record.title) return sendJson(res, 400, { error: 'Title is required.' });
  if (kind === 'listings') {
    const images = body.images === undefined ? (record.image ? [record.image] : previous?.images || (previous?.image ? [previous.image] : [])) : body.images;
    if (!Array.isArray(images) || images.length < 1 || images.length > 10 || images.some(v=>typeof v !== 'string' || v.length > 2048 || !/^https:\/\/[^\s]+$/i.test(v))) return sendJson(res,400,{error:'Provide 1–10 valid HTTPS photos.'});
    record.images = [...new Set(images)];
    record.image = record.images[0];
    record.status = body.status ?? previous?.status ?? 'unconfirmed';
    if (!['unconfirmed','for-sale','sold','reserved','for-rent','rented'].includes(record.status)) return sendJson(res,400,{error:'Invalid property status.'});
    if (!['house','land','commercial','apartment','other'].includes(record.type))
      return sendJson(res, 400, { error: 'Select a property type.' });
    if (record.price && (!/^\d+$/.test(record.price) || Number(record.price) > 1e15))
      return sendJson(res, 400, { error: 'Enter a valid RWF price, or leave it blank.' });
    record.price = record.price ? Number(record.price) : 0;
  }
  if (kind === 'events') {
    const images = body.images ?? previous?.images ?? (previous?.image ? [previous.image] : []);
    if (!Array.isArray(images) || images.length > 5 || images.some(v=>typeof v !== 'string' || v.length > 2048 || !/^https:\/\/[^\s]+$/i.test(v))) return sendJson(res,400,{error:'Provide up to five valid HTTPS photos.'});
    record.images = [...new Set(images)]; record.image = record.images[0] || '';
    record.link = typeof body.link === 'string' ? body.link.trim() : previous?.link || '';
    record.linkLabel = typeof body.linkLabel === 'string' ? body.linkLabel.trim() : previous?.linkLabel || '';
    if (record.link && (record.link.length > 2048 || !/^https:\/\/[^\s]+$/i.test(record.link))) return sendJson(res,400,{error:'Enter a valid HTTPS destination.'});
    if (record.linkLabel.length > 60) return sendJson(res,400,{error:'Link label is too long.'});
    if (!record.description && !previous) return sendJson(res,400,{error:'Description is required.'});
  }
  const item = { id: id || crypto.randomUUID(), ...record };
  content[kind] = id ? items.map(entry => entry.id === id ? {...entry,...item} : entry) : [item, ...items];
  content.updatedAt = new Date().toISOString();
  await saveContent(content);
  audit(user, kind + (id ? ':update' : ':create'), { id: item.id, title: item.title });
  sendJson(res, 201, { items: content[kind], updatedAt: content.updatedAt });
}

async function removePublicCollectionItem(res, user, kind, id) {
  const content = await getManagedContent();
  const items = Array.isArray(content[kind]) ? content[kind] : [];
  const item = items.find(entry => entry.id === id);
  if (!item) return sendJson(res, 404, { error: 'Entry not found.' });
  content[kind] = items.filter(entry => entry.id !== id);
  content.updatedAt = new Date().toISOString();
  await saveContent(content);
  audit(user, kind + ':delete', { id, title: item.title });
  sendJson(res, 200, { items: content[kind], updatedAt: content.updatedAt });
}

async function createTeamMember(res, user, body) {
  const name = cleanRequiredText(body.name, 'Team member name', 100);
  const role = cleanRequiredText(body.role, 'Job title', 100);
  const description = cleanRequiredText(body.description, 'Description', 1200);
  if (name.error || role.error || description.error) {
    return sendJson(res, 400, { error: name.error || role.error || description.error });
  }
  // Read the authoritative content before storing the image to avoid orphaned files on fetch failures.
  const content = await getManagedContent();
  const image = await storeUploadedImage(res, 'team-' + safeFilePart(name.value), body);
  if (!image) return;
  const member = {
    id: crypto.randomUUID(), name: name.value, role: role.value,
    description: description.value, image: image.src,
    provider: image.provider, hostedId: image.hostedId || '',
    createdAt: new Date().toISOString()
  };
  content.team = normalizeTeam(content.team);
  content.team.push(member);
  content.updatedAt = new Date().toISOString();
  await saveContent(content);
  audit(user, 'team:create', { memberId: member.id, name: member.name });
  sendJson(res, 201, { member, team: content.team, updatedAt: content.updatedAt });
}

async function deleteTeamMember(res, user, memberId) {
  const content = await getManagedContent();
  content.team = normalizeTeam(content.team);
  const index = content.team.findIndex(member => member.id === memberId);
  if (index < 0) return sendJson(res, 404, { error: 'Team member not found.' });
  const removed = content.team.splice(index, 1)[0];
  content.updatedAt = new Date().toISOString();
  await saveContent(content);
  if (removed.image && removed.image.startsWith('/uploads/')) {
    const full = path.resolve(ROOT, '.' + removed.image);
    if (isPathInside(UPLOAD_DIR, full) && fs.existsSync(full)) fs.unlinkSync(full);
  }
  audit(user, 'team:delete', { memberId, name: removed.name });
  sendJson(res, 200, { team: content.team, updatedAt: content.updatedAt });
}

function normalizeTeam(team) {
  return (Array.isArray(team) ? team : []).map(member => ({
    id: String(member.id || crypto.randomUUID()),
    name: boundedText(member.name, 100),
    role: boundedText(member.role, 100),
    description: boundedText(member.description, 1200),
    image: boundedText(member.image, 2048),
    provider: boundedText(member.provider, 40),
    hostedId: boundedText(member.hostedId, 160),
    createdAt: boundedText(member.createdAt, 80)
  })).filter(member => member.name && member.role && member.description && member.image);
}

async function createPartner(res, user, body) {
  const name = cleanRequiredText(body.name, 'Partner name', PARTNER_TEXT_LIMITS.name);
  const role = cleanRequiredText(body.role, 'Partner role', PARTNER_TEXT_LIMITS.role);
  if (name.error || role.error) {
    sendJson(res, 400, { error: name.error || role.error });
    return;
  }

  const storedImage = await storeUploadedImage(res, `partner-${safeFilePart(name.value) || 'profile'}`, body);
  if (!storedImage) return;

  const content = await getManagedContent();
  const partner = {
    id: crypto.randomUUID(),
    name: name.value,
    role: role.value,
    image: storedImage.src,
    provider: storedImage.provider,
    hostedId: storedImage.hostedId || '',
    createdBy: user.username,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };

  content.partners = normalizePartners(content.partners);
  content.partners.unshift(partner);
  content.updatedAt = partner.updatedAt;
  await saveContent(content);
  audit(user, 'partner:create', { partnerId: partner.id, name: partner.name, role: partner.role });
  sendJson(res, 201, { partner, partners: content.partners, updatedAt: content.updatedAt });
}

async function deletePartner(res, user, partnerId) {
  const content = await getManagedContent();
  content.partners = normalizePartners(content.partners);
  const index = content.partners.findIndex(partner => partner.id === partnerId);
  if (index === -1) {
    sendJson(res, 404, { error: 'Partner not found.' });
    return;
  }

  const [removed] = content.partners.splice(index, 1);
  if (removed.image && removed.image.startsWith('/uploads/')) {
    const full = path.resolve(ROOT, `.${removed.image}`);
    if (isPathInside(UPLOAD_DIR, full) && fs.existsSync(full)) fs.unlinkSync(full);
  }

  content.updatedAt = new Date().toISOString();
  await saveContent(content);
  audit(user, 'partner:delete', { partnerId, name: removed.name || '' });
  sendJson(res, 200, { partners: content.partners, updatedAt: content.updatedAt });
}

async function createUser(res, actor, body) {
  const username = String(body.username || '').trim();
  const password = String(body.password || '');
  const role = String(body.role || 'image_editor');
  const displayName = cleanOptionalText(body.displayName || username, 'Display name', DISPLAY_NAME_MAX);
  if (!/^[a-z0-9_.-]{3,32}$/i.test(username)) {
    sendJson(res, 400, { error: 'Username must be 3-32 characters and use letters, numbers, dots, dashes, or underscores.' });
    return;
  }
  if (displayName.error) {
    sendJson(res, 400, { error: displayName.error });
    return;
  }
  if (password.length < 8) {
    sendJson(res, 400, { error: 'Password must be at least 8 characters.' });
    return;
  }
  if (!ROLE_DEFS[role]) {
    sendJson(res, 400, { error: 'Unknown role.' });
    return;
  }
  const users = readUsers();
  if (users.some(item => item.username.toLowerCase() === username.toLowerCase())) {
    sendJson(res, 409, { error: 'Username already exists.' });
    return;
  }
  const user = {
    id: crypto.randomUUID(),
    username,
    displayName: displayName.value || username,
    role,
    active: body.active !== false,
    password: hashPassword(password),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
  users.push(user);
  await saveUsers(users);
  audit(actor, 'user:create', { username, role });
  sendJson(res, 201, { user: publicUser(user) });
}

async function updateUser(res, actor, userId, body) {
  const users = readUsers();
  const user = users.find(item => item.id === userId);
  if (!user) {
    sendJson(res, 404, { error: 'User not found.' });
    return;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'displayName')) {
    const displayName = cleanOptionalText(body.displayName || user.username, 'Display name', DISPLAY_NAME_MAX);
    if (displayName.error) {
      sendJson(res, 400, { error: displayName.error });
      return;
    }
    user.displayName = displayName.value || user.username;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'role')) {
    if (!ROLE_DEFS[body.role]) {
      sendJson(res, 400, { error: 'Unknown role.' });
      return;
    }
    user.role = body.role;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'active')) user.active = Boolean(body.active);
  if (!hasAtLeastOneActiveAdmin(users)) {
    sendJson(res, 400, { error: 'At least one active admin account is required.' });
    return;
  }
  if (body.password) {
    if (String(body.password).length < 8) {
      sendJson(res, 400, { error: 'Password must be at least 8 characters.' });
      return;
    }
    user.password = hashPassword(String(body.password));
  }
  user.updatedAt = new Date().toISOString();
  await saveUsers(users);
  audit(actor, 'user:update', { username: user.username, role: user.role, active: user.active });
  sendJson(res, 200, { user: publicUser(user) });
}

async function updateOwnPassword(res, user, body) {
  const oldPassword = String(body.oldPassword || '');
  const newPassword = String(body.newPassword || '');
  if (!verifyPassword(oldPassword, user.password)) {
    sendJson(res, 400, { error: 'Current password is incorrect.' });
    return;
  }
  if (newPassword.length < 8) {
    sendJson(res, 400, { error: 'New password must be at least 8 characters.' });
    return;
  }
  const users = readUsers();
  const saved = users.find(item => item.id === user.id);
  if (!saved) {
    sendJson(res, 404, { error: 'User not found.' });
    return;
  }
  saved.password = hashPassword(newPassword);
  saved.updatedAt = new Date().toISOString();
  await saveUsers(users);
  audit(user, 'password:update', {});
  sendJson(res, 200, { ok: true });
}

async function exportContent(res, user) {
  const content = await getManagedContent();
  const body = JSON.stringify(content, null, 2);
  const date = new Date().toISOString().slice(0, 10);
  audit(user, 'content:export', {});
  res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Disposition': `attachment; filename="menu-real-estate-content-${date}.json"`,
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

async function getManagedContent() {
  await hydrateContentFromSupabaseOnce();
  return readContent();
}

async function saveContent(content) {
  if (supabaseEnabled()) {
    await syncContentToSupabase(content);
    if (!supabaseState.contentReady) throw Object.assign(new Error('Content could not be saved to Supabase. Please retry.'),{statusCode:503});
  }
  writeJson(CONTENT_FILE, content);
}

async function saveUsers(users) {
  writeJson(USERS_FILE, users);
  await syncUsersToSupabase(users);
}

async function storeUploadedImage(res, serviceId, body) {
  const parsed = parseDataImage(String(body.dataUrl || ''));
  if (!parsed) {
    sendJson(res, 400, { error: 'Upload must be a PNG, JPG, WEBP, or GIF image.' });
    return null;
  }

  if (!parsed.buffer.length || parsed.buffer.length > 8 * 1024 * 1024) {
    sendJson(res, 400, { error: 'Image must be smaller than 8 MB.' });
    return null;
  }

  if (!hasValidImageSignature(parsed)) {
    sendJson(res, 400, { error: 'Uploaded file content does not match a supported image type.' });
    return null;
  }

  try {
    if (!supabaseEnabled()) throw new Error('Supabase Storage is not configured. Contact the website administrator.');
    return await uploadImageToSupabase(parsed, serviceId, body.fileName);
  } catch (error) {
    console.error('Image upload failed:', error);
    sendJson(res, 502, { error: error.message || 'Image upload failed.' });
    return null;
  }
}

function parseDataImage(dataUrl) {
  const match = dataUrl.match(/^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=]+)$/);
  if (!match) return null;
  const mime = match[1] === 'image/jpg' ? 'image/jpeg' : match[1];
  const ext = mime === 'image/png' ? '.png' : mime === 'image/webp' ? '.webp' : mime === 'image/gif' ? '.gif' : '.jpg';
  const base64 = match[2];
  return { mime, ext, base64, buffer: Buffer.from(base64, 'base64') };
}

async function uploadImageToSupabase(parsed, serviceId, originalFileName) {
  const bucket = 'menu-public-images';
  const safeName = safeFilePart(path.basename(String(originalFileName || 'image'), path.extname(String(originalFileName || 'image'))));
  const fileKey = safeFilePart(serviceId) + '/' + crypto.randomUUID() + '-' + (safeName || 'photo') + parsed.ext;
  const target = SUPABASE_URL + '/storage/v1/object/' + bucket + '/' + fileKey;
  const response = await fetch(target, {
    method: 'POST',
    headers: {
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      Authorization: 'Bearer ' + SUPABASE_SERVICE_ROLE_KEY,
      'Content-Type': parsed.mime,
      'Cache-Control': '3600',
      'x-upsert': 'false'
    },
    body: parsed.buffer,
    signal: AbortSignal.timeout(20000)
  });
  if (!response.ok) {
    const error = await response.text().catch(() => '');
    throw new Error('Persistent image upload failed (' + response.status + '): ' + error.slice(0, 160));
  }
  return {
    src: SUPABASE_URL + '/storage/v1/object/public/' + bucket + '/' + fileKey,
    provider: 'supabase',
    hostedId: fileKey
  };
}

async function uploadImageToImgBB(parsed, serviceId, originalFileName) {
  const safeBase = safeFilePart(path.basename(String(originalFileName || 'image'), path.extname(String(originalFileName || 'image'))));
  const name = safeFilePart(serviceId) + '-' + Date.now() + '-' + (safeBase || 'image');
  const form = new URLSearchParams({ image: parsed.base64, name });
  if (IMGBB_EXPIRATION_SECONDS > 0) {
    form.set('expiration', String(Math.max(60, Math.floor(IMGBB_EXPIRATION_SECONDS))));
  }
  const response = await fetch('https://api.imgbb.com/1/upload?key=' + encodeURIComponent(IMGBB_API_KEY), {
    method: 'POST',
    body: form
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.success || !data.data?.url) {
    throw new Error(data?.error?.message || ('Image host returned ' + response.status));
  }
  return {
    src: data.data.display_url || data.data.url,
    provider: 'imgbb',
    hostedId: data.data.id || ''
  };
}

function saveLocalImage(parsed, serviceId, originalFileName) {
  const safeBase = safeFilePart(path.basename(String(originalFileName || 'image'), path.extname(String(originalFileName || 'image'))));
  const filename = safeFilePart(serviceId) + '-' + Date.now() + '-' + (safeBase || 'image') + parsed.ext;
  const filePath = path.join(UPLOAD_DIR, filename);
  fs.writeFileSync(filePath, parsed.buffer);
  return { src: '/uploads/' + filename, provider: 'local', hostedId: '' };
}

function supabaseEnabled() {
  return Boolean(SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY);
}

async function hydrateContentFromSupabaseOnce() {
  if (!supabaseEnabled() || supabaseHydrated) return;
  if (!supabaseHydrationPromise) {
    supabaseHydrationPromise = (async () => {
      try {
        const rows = await supabaseRest(SUPABASE_CONTENT_TABLE, '?key=eq.' + encodeURIComponent(SUPABASE_CONTENT_KEY) + '&select=value');
        const remoteContent = Array.isArray(rows) ? rows[0]?.value : null;
        if (remoteContent && remoteContent.services) writeJson(CONTENT_FILE, remoteContent);
        else await syncContentToSupabase(readContent());
        supabaseState.contentReady = true;
        supabaseState.contentError = '';
      } catch (error) {
        supabaseState.contentReady = false;
        supabaseState.contentError = error.message;
        console.warn('Supabase content hydration skipped:', error.message);
      } finally {
        supabaseHydrated = true;
      }
    })();
  }
  await supabaseHydrationPromise;
}

async function hydrateUsersFromSupabaseOnce() {
  if (!supabaseEnabled() || supabaseUsersHydrated) return;
  if (!supabaseUsersHydrationPromise) {
    supabaseUsersHydrationPromise = (async () => {
      try {
        const rows = await supabaseRest(SUPABASE_CONTENT_TABLE, '?key=eq.' + encodeURIComponent(SUPABASE_USERS_KEY) + '&select=value');
        const remoteUsers = Array.isArray(rows) ? rows[0]?.value : null;
        if (Array.isArray(remoteUsers) && remoteUsers.length) writeJson(USERS_FILE, remoteUsers);
        else await syncUsersToSupabase(readUsers());
        supabaseState.usersReady = true;
        supabaseState.usersError = '';
      } catch (error) {
        supabaseState.usersReady = false;
        supabaseState.usersError = error.message;
        console.warn('Supabase user hydration skipped:', error.message);
      } finally {
        supabaseUsersHydrated = true;
      }
    })();
  }
  await supabaseUsersHydrationPromise;
}

async function hydrateAuditFromSupabaseOnce() {
  if (!supabaseEnabled() || supabaseAuditHydrated) return;
  if (!supabaseAuditHydrationPromise) {
    supabaseAuditHydrationPromise = (async () => {
      try {
        const rows = await supabaseRest(SUPABASE_CONTENT_TABLE, '?key=eq.' + encodeURIComponent(SUPABASE_AUDIT_KEY) + '&select=value');
        const remoteAudit = Array.isArray(rows) ? rows[0]?.value : null;
        if (Array.isArray(remoteAudit)) writeJson(AUDIT_FILE, remoteAudit);
        else await syncAuditSnapshotToSupabase();
        supabaseState.auditReady = true;
        supabaseState.auditError = '';
      } catch (error) {
        supabaseState.auditReady = false;
        supabaseState.auditError = error.message;
        console.warn('Supabase audit hydration skipped:', error.message);
      } finally {
        supabaseAuditHydrated = true;
      }
    })();
  }
  await supabaseAuditHydrationPromise;
}

async function syncContentToSupabase(content) {
  if (!supabaseEnabled()) return;
  const updatedAt = new Date().toISOString();
  try {
    const patched = await supabaseRest(SUPABASE_CONTENT_TABLE, '?key=eq.' + encodeURIComponent(SUPABASE_CONTENT_KEY), {
      method: 'PATCH',
      prefer: 'return=representation',
      body: { value: content, updated_at: updatedAt }
    });
    if (!Array.isArray(patched) || !patched.length) {
      await supabaseRest(SUPABASE_CONTENT_TABLE, '', {
        method: 'POST',
        prefer: 'return=minimal',
        body: { key: SUPABASE_CONTENT_KEY, value: content, updated_at: updatedAt }
      });
    }
    supabaseState.contentReady = true;
    supabaseState.contentError = '';
  } catch (error) {
    supabaseState.contentReady = false;
    supabaseState.contentError = error.message;
    console.warn('Supabase content sync skipped:', error.message);
  }
}

function syncAuditToSupabase(record) {
  if (!supabaseEnabled()) return;
  if (!supabaseAuditUsesTable) {
    syncAuditSnapshotToSupabase();
    return;
  }
  supabaseRest(SUPABASE_AUDIT_TABLE, '', {
    method: 'POST',
    prefer: 'return=minimal',
    body: {
      id: record.id,
      at: record.at,
      user_id: record.userId,
      username: record.username,
      action: record.action,
      details: record.details || {}
    }
  })
    .then(() => {
      supabaseState.auditReady = true;
      supabaseState.auditError = '';
    })
    .catch(error => {
      supabaseAuditUsesTable = false;
      console.warn('Supabase audit table sync skipped, using content-table audit fallback:', error.message);
      syncAuditSnapshotToSupabase();
    });
}

async function syncAuditSnapshotToSupabase() {
  if (!supabaseEnabled()) return;
  const records = readJson(AUDIT_FILE, []);
  const updatedAt = new Date().toISOString();
  try {
    const patched = await supabaseRest(SUPABASE_CONTENT_TABLE, '?key=eq.' + encodeURIComponent(SUPABASE_AUDIT_KEY), {
      method: 'PATCH',
      prefer: 'return=representation',
      body: { value: records, updated_at: updatedAt }
    });
    if (!Array.isArray(patched) || !patched.length) {
      await supabaseRest(SUPABASE_CONTENT_TABLE, '', {
        method: 'POST',
        prefer: 'return=minimal',
        body: { key: SUPABASE_AUDIT_KEY, value: records, updated_at: updatedAt }
      });
    }
    supabaseState.auditReady = true;
    supabaseState.auditError = '';
  } catch (error) {
    supabaseState.auditReady = false;
    supabaseState.auditError = error.message;
    console.warn('Supabase audit fallback sync skipped:', error.message);
  }
}

async function syncUsersToSupabase(users) {
  if (!supabaseEnabled()) return;
  const updatedAt = new Date().toISOString();
  try {
    const patched = await supabaseRest(SUPABASE_CONTENT_TABLE, '?key=eq.' + encodeURIComponent(SUPABASE_USERS_KEY), {
      method: 'PATCH',
      prefer: 'return=representation',
      body: { value: users, updated_at: updatedAt }
    });
    if (!Array.isArray(patched) || !patched.length) {
      await supabaseRest(SUPABASE_CONTENT_TABLE, '', {
        method: 'POST',
        prefer: 'return=minimal',
        body: { key: SUPABASE_USERS_KEY, value: users, updated_at: updatedAt }
      });
    }
    supabaseState.usersReady = true;
    supabaseState.usersError = '';
  } catch (error) {
    supabaseState.usersReady = false;
    supabaseState.usersError = error.message;
    console.warn('Supabase user sync skipped:', error.message);
  }
}

async function sendHealth(res) {
  const content = await getManagedContent();
  await hydrateUsersFromSupabaseOnce();
  await hydrateAuditFromSupabaseOnce();
  const services = Object.values(content.services || {});
  const partners = normalizePartners(content.partners);
  sendJson(res, 200, {
    ok: true,
    siteName: content.siteName || 'MENU Real Estate Group',
    updatedAt: content.updatedAt || null,
    services: services.length,
    partners: partners.length,
    storage: {
      content: supabaseEnabled() && supabaseState.contentReady ? 'supabase' : 'local-json',
      images: IMGBB_API_KEY ? 'imgbb' : 'local-uploads'
    },
    supabase: {
      configured: supabaseEnabled(),
      contentReady: supabaseState.contentReady,
      usersReady: supabaseState.usersReady,
      auditReady: supabaseState.auditReady
    }
  });
}

async function getAdminStatus() {
  const content = await getManagedContent();
  await hydrateAuditFromSupabaseOnce();
  const users = readUsers();
  const auditRecords = readJson(AUDIT_FILE, []);
  const services = Object.values(content.services || {});
  const partners = normalizePartners(content.partners);
  const servicesWithHero = services.filter(service => Boolean(service.heroImage)).length;
  const imageCount = services.reduce((sum, service) => sum + (Array.isArray(service.images) ? service.images.length : 0), 0);
  const incompleteServices = services
    .filter(service => !service.summary || !service.description || !service.heroImage || !Array.isArray(service.images) || !service.images.length)
    .map(service => ({
      id: service.id,
      title: service.title || service.id,
      missing: [
        !service.summary ? 'summary' : '',
        !service.description ? 'description' : '',
        !service.heroImage ? 'hero image' : '',
        !Array.isArray(service.images) || !service.images.length ? 'gallery images' : ''
      ].filter(Boolean)
    }));

  return {
    ok: true,
    generatedAt: new Date().toISOString(),
    content: {
      siteName: content.siteName || 'MENU Real Estate Group',
      updatedAt: content.updatedAt || null,
      serviceCount: services.length,
      partnerCount: partners.length,
      imageCount,
      servicesWithHero,
      incompleteServices,
      recentServices: services
        .slice()
        .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
        .slice(0, 5)
        .map(service => ({
          id: service.id,
          title: service.title || service.id,
          category: service.category || '',
          page: service.page || '',
          updatedAt: service.updatedAt || null,
          updatedBy: service.updatedBy || ''
        }))
    },
    users: {
      total: users.length,
      active: users.filter(user => user.active).length,
      roles: users.reduce((roles, user) => {
        roles[user.role] = (roles[user.role] || 0) + 1;
        return roles;
      }, {})
    },
    audit: {
      total: auditRecords.length,
      recent: auditRecords.slice(-5).reverse()
    },
    hosting: {
      nodeEnv: process.env.NODE_ENV || 'development',
      port: PORT,
      contentStorage: supabaseEnabled() && supabaseState.contentReady ? 'Supabase with local JSON fallback' : 'Local JSON only',
      imageStorage: IMGBB_API_KEY ? 'ImgBB hosted images' : 'Local uploads folder',
      supabaseConfigured: supabaseEnabled(),
      supabaseContentReady: supabaseState.contentReady,
      supabaseUsersReady: supabaseState.usersReady,
      supabaseAuditReady: supabaseState.auditReady,
      persistentContent: supabaseEnabled() && supabaseState.contentReady,
      persistentUsers: supabaseEnabled() && supabaseState.usersReady,
      persistentImages: Boolean(IMGBB_API_KEY),
      warnings: [
        !supabaseEnabled() ? 'Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY before hosting if the host has ephemeral storage.' : '',
        supabaseEnabled() && !supabaseState.contentReady ? 'Create the Supabase site_content table before hosting persistent service content.' : '',
        supabaseEnabled() && !supabaseState.usersReady ? 'Create the Supabase site_content table before hosting persistent admin users.' : '',
        supabaseEnabled() && !supabaseState.auditReady ? 'Create the Supabase audit_log table before hosting persistent audit logs.' : '',
        !IMGBB_API_KEY ? 'Set IMGBB_API_KEY before hosting if uploaded images must survive redeploys.' : '',
        process.env.NODE_ENV === 'production' && !process.env.ADMIN_PASSWORD ? 'Set ADMIN_PASSWORD for the first production deploy.' : ''
      ].filter(Boolean)
    }
  };
}

async function supabaseRest(table, query = '', options = {}) {
  const headers = {
    apikey: SUPABASE_SERVICE_ROLE_KEY,
    Authorization: 'Bearer ' + SUPABASE_SERVICE_ROLE_KEY,
    'Content-Type': 'application/json'
  };
  if (options.prefer) headers.Prefer = options.prefer;
  const response = await fetch(SUPABASE_URL + '/rest/v1/' + encodeURIComponent(table) + query, {
    method: options.method || 'GET',
    headers,
    body: options.body ? JSON.stringify(options.body) : undefined
  });
  const text = await response.text();
  const data = text ? JSON.parse(text) : null;
  if (!response.ok) {
    const message = data?.message || data?.hint || text || ('Supabase returned ' + response.status);
    throw new Error(message);
  }
  return data;
}


// Use the homepage as the canonical public navigation on every service page.
function renderServiceNavigation(html) {
  const home = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const match = home.match(/<header\b[^>]*class="topbar"[^>]*>[\s\S]*?<\/header>/i);
  if (!match || !/<header\b[\s\S]*?<\/header>/i.test(html)) return html;
  const header = match[0].replace(/href="index\.html"/g, 'href="/"').replace(/href="#/g, 'href="/#').replace(/href="services\//g, 'href="/services/');
  const legacy = !/<header\b[^>]*class="topbar"/i.test(html);
  html = html.replace(/<header\b[\s\S]*?<\/header>/i, () => header);
  if (legacy) {
    html = html.replace(/<\/head>/i, () => "<style>body{--navy:#071d33;--gold:#c8922f;--white:#fff;--text:#263344;--transition:.35s ease}     .topbar {\n      position: fixed;\n      top: 0;\n      width: 100%;\n      z-index: 100;\n      background: rgba(255, 255, 255, 0.82);\n      backdrop-filter: blur(22px);\n      -webkit-backdrop-filter: blur(22px);\n      border-bottom: 1px solid rgba(7, 29, 51, 0.05);\n      transition: var(--transition);\n    }\n    \n    .nav {\n      height: 132px; /* Give the branding appropriate visual weight */\n      display: flex;\n      align-items: center;\n      justify-content: space-between;\n      gap: 28px;\n    }\n    \n    .brand {\n      display: flex;\n      align-items: center;\n      gap: 14px;\n      font-weight: 900;\n      color: var(--navy);\n      transition: 0.2s ease;\n    }\n    \n    .brand:hover { transform: scale(1.01); }\n    .brand .nav-logo { animation: menu-logo-pulse 5s ease-in-out infinite; transform-origin: center; }\n    @keyframes menu-logo-pulse {\n      0%, 76%, 100% { transform: scale(1); }\n      83% { transform: scale(1.065); }\n      90% { transform: scale(1); }\n      95% { transform: scale(1.035); }\n    }\n    @media (prefers-reduced-motion: reduce) { .brand .nav-logo { animation: none; } }\n\n    .nav-logo {\n      height: 120px;\n      width: auto;\n      max-width: 240px;\n      object-fit: contain;\n      display: block;\n      border-radius: 10px;\n      transition: transform 0.3s ease;\n    }\n    \n    .mark {\n      width: 54px;\n      height: 54px;\n      border-radius: 18px;\n      display: grid;\n      place-items: center;\n      color: var(--white);\n      background: linear-gradient(135deg, var(--navy) 0%, #1a3a5c 100%);\n      box-shadow: 0 14px 25px rgba(200, 146, 47, 0.25);\n      font-size: 30px;\n      font-weight: 900;\n      letter-spacing: -4px;\n      transition: 0.3s;\n    }\n    \n    .brand:hover .mark { transform: rotate(-2deg) scale(1.03); }\n    .brand small { display: block; color: var(--gold); font-size: 11px; letter-spacing: 3.5px; font-weight: 600; }\n    \n    .links { display: flex; gap: 26px; align-items: center; color: var(--navy); font-weight: 700; font-size: 14px; }\n    .links a:not(.btn) {\n      position: relative;\n      padding: 6px 2px;\n      transition: color 0.2s;\n    }\n    \n    .links a:not(.btn)::after {\n      content: \"\";\n      position: absolute;\n      bottom: -2px;\n      left: 0;\n      width: 0%;\n      height: 2px;\n      background: var(--gold);\n      transition: 0.25s ease;\n    }\n    .links a:not(.btn):hover { color: var(--gold); }\n    .links a:not(.btn):hover::after { width: 100%; }\n    \n    .dropdown { position: relative; }\n    .dropdown-menu {\n      position: absolute;\n      top: calc(100% + 15px);\n      left: -20px;\n      background: var(--white);\n      box-shadow: 0 15px 40px rgba(7, 29, 51, 0.12);\n      border-radius: 16px;\n      padding: 10px 0;\n      min-width: 260px;\n      opacity: 0;\n      visibility: hidden;\n      transform: translateY(10px);\n      transition: all 0.3s cubic-bezier(0.25, 0.46, 0.45, 0.94);\n      display: flex;\n      flex-direction: column;\n      border: 1px solid rgba(7, 29, 51, 0.05);\n    }\n    .dropdown-menu::before {\n      content: \"\";\n      position: absolute;\n      top: -20px;\n      left: 0;\n      width: 100%;\n      height: 20px;\n    }\n    .dropdown:hover .dropdown-menu,\n    .dropdown:focus-within .dropdown-menu {\n      opacity: 1;\n      visibility: visible;\n      transform: translateY(0);\n    }\n    .links a.dropdown-item {\n      padding: 12px 20px;\n      font-size: 14px;\n      font-weight: 600;\n      color: var(--text);\n      transition: 0.2s ease;\n      border-radius: 8px;\n      margin: 0 10px;\n      display: flex;\n      align-items: center;\n      gap: 10px;\n    }\n    .links a.dropdown-item::after { display: none; }\n    .links a.dropdown-item:hover {\n      background: rgba(200, 146, 47, 0.08);\n      color: var(--navy);\n      transform: translateX(4px);\n    }\n    \n    .btn {\n      display: inline-flex;\n      align-items: center;\n      justify-content: center;\n      gap: 10px;\n      border: none;\n      cursor: pointer;\n      padding: 14px 24px;\n      border-radius: 999px;\n      font-weight: 700;\n      letter-spacing: 0.3px;\n      transition: var(--transition);\n      position: relative;\n      overflow: hidden;\n      background: transparent;\n      color: inherit;\n      font-size: 14px;\n    }\n    \n    .btn-primary { background: var(--gold); color: var(--white); box-shadow: 0 14px 32px rgba(200, 146, 47, 0.45); }\n    .btn-dark { background: var(--navy); color: var(--white); box-shadow: 0 12px 28px rgba(7, 29, 51, 0.35); }\n    .btn:hover { transform: translateY(-4px); filter: brightness(1.08); }\n    .btn:active { transform: translateY(-1px); }\n\n    .menu-toggle {\n      display: none;\n      width: 48px;\n      height: 48px;\n      border: 1px solid rgba(7, 29, 51, 0.12);\n      border-radius: 14px;\n      background: var(--white);\n      cursor: pointer;\n      align-items: center;\n      justify-content: center;\n      flex-direction: column;\n      gap: 5px;\n      box-shadow: 0 12px 26px rgba(7,29,51,0.08);\n    }\n\n    .menu-toggle span {\n      width: 22px;\n      height: 2px;\n      border-radius: 999px;\n      background: var(--navy);\n      transition: 0.25s ease;\n    }\n\n    .menu-toggle[aria-expanded=\"true\"] span:nth-child(1) { transform: translateY(7px) rotate(45deg); }\n    .menu-toggle[aria-expanded=\"true\"] span:nth-child(2) { opacity: 0; }\n    .menu-toggle[aria-expanded=\"true\"] span:nth-child(3) { transform: translateY(-7px) rotate(-45deg); }\n    \n @media (max-width: 980px) {\n      .nav { height: 108px; position: relative; }\n      .nav-logo { height: 100px; max-width: 190px; }\n      .menu-toggle { display: inline-flex; }\n      .links {\n        position: absolute;\n        top: calc(100% + 12px);\n        left: 4%;\n        right: 4%;\n        display: flex;\n        flex-direction: column;\n        align-items: stretch;\n        gap: 10px;\n        padding: 18px;\n        background: rgba(255,255,255,0.97);\n        border: 1px solid rgba(7,29,51,0.08);\n        border-radius: 22px;\n        box-shadow: 0 22px 55px rgba(7,29,51,0.18);\n        max-height: calc(100vh - 120px);\n        overflow-y: auto;\n        opacity: 0;\n        visibility: hidden;\n        transform: translateY(-10px);\n        pointer-events: none;\n      }\n      .links.open {\n        opacity: 1;\n        visibility: visible;\n        transform: translateY(0);\n        pointer-events: auto;\n      }\n      .dropdown-menu,\n      .dropdown-menu[style] {\n        position: static;\n        min-width: 0 !important;\n        max-height: none !important;\n        overflow: visible !important;\n        opacity: 1;\n        visibility: visible;\n        transform: none;\n        box-shadow: none;\n        border: 0;\n        background: transparent;\n        padding: 4px 0 0 10px;\n        display: flex;\n      }\n      .links .btn { width: 100%; }\n} header.topbar{padding:0;left:0;box-shadow:none} header.topbar .container.nav{width:min(1200px,92%);margin:0 auto;padding:0;flex-direction:row;align-items:center;min-height:0} header.topbar a{margin:0;text-decoration:none;color:inherit} header.topbar .btn-primary{color:white;margin:0} header.topbar .nav-logo{height:120px;max-width:240px} header.topbar nav.links{flex-wrap:nowrap} header.topbar *{box-sizing:border-box} body{padding-top:132px} @media(max-width:980px){body{padding-top:108px}header.topbar .nav-logo{height:100px;max-width:190px}}</style>" + '</head>');
    html = html.replace(/<\/body>/i, () => "<script>(()=>{const b=document.querySelector('.topbar .menu-toggle'),n=document.getElementById('primary-navigation');if(!b||!n)return;function set(v){b.setAttribute('aria-expanded',String(v));b.setAttribute('aria-label',v?'Close navigation menu':'Open navigation menu');n.classList.toggle('open',v)}b.addEventListener('click',()=>set(!n.classList.contains('open')));n.addEventListener('click',e=>{if(e.target.closest('a'))set(false)});document.addEventListener('click',e=>{if(!n.contains(e.target)&&!b.contains(e.target))set(false)});document.addEventListener('keydown',e=>{if(e.key==='Escape'&&n.classList.contains('open')){set(false);b.focus()}});window.addEventListener('resize',()=>{if(innerWidth>980)set(false)})})();</script>" + '</body>');
  }
  return html;
}

function serveStatic(res, pathname, headOnly = false) {
  let requested = pathname === '/' ? '/index.html' : pathname;
  if (requested === '/admin') requested = '/admin.html';

  const fullPath = path.resolve(ROOT, `.${requested}`);
  if (!isPathInside(ROOT, fullPath)) {
    sendText(res, 403, 'Forbidden');
    return;
  }

  // Only explicitly public documents and assets may be served over HTTP.
  const publicPaths = new Set(['/index.html', '/admin.html', '/data/content.json']);
  const publicDirs = [path.join(ROOT, 'assets'), path.join(ROOT, 'services'), UPLOAD_DIR];
  const isPublicFile = publicPaths.has(requested) || publicDirs.some(dir => isPathInside(dir, fullPath));
  if (!isPublicFile || requested.split('/').some(part => part.startsWith('.') && part !== '..')) {
    sendText(res, 404, 'Not found');
    return;
  }

  if (isPathInside(DATA_DIR, fullPath) && path.basename(fullPath) !== 'content.json') {
    sendText(res, 404, 'Not found');
    return;
  }

  if (!fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
    sendText(res, 404, 'Not found');
    return;
  }

  const ext = path.extname(fullPath).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': ext === '.json' ? 'no-store' : 'public, max-age=60',
    'X-Content-Type-Options': 'nosniff'
  });
  if (headOnly) return res.end();
  if (ext === '.html' && isPathInside(path.join(ROOT, 'services'), fullPath)) {
    return res.end(renderServiceNavigation(fs.readFileSync(fullPath, 'utf8')));
  }
  fs.createReadStream(fullPath).pipe(res);
}

function readContent() {
  return readJson(CONTENT_FILE, { version: 1, services: {} });
}

function readUsers() {
  return readJson(USERS_FILE, []);
}

function readJson(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    console.error(`Failed to read ${file}:`, error);
    return fallback;
  }
}

function writeJson(file, data) {
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function normalizeImages(images) {
  return images.map(item => ({
    id: String(item.id || crypto.randomUUID()),
    src: boundedText(item.src, IMAGE_TEXT_LIMITS.src),
    alt: boundedText(item.alt, IMAGE_TEXT_LIMITS.alt),
    caption: boundedText(item.caption, IMAGE_TEXT_LIMITS.caption),
    uploadedBy: boundedText(item.uploadedBy, 80),
    uploadedAt: boundedText(item.uploadedAt, 80),
    provider: boundedText(item.provider, 40),
    hostedId: boundedText(item.hostedId, 160)
  })).filter(item => item.src);
}

function normalizePartners(partners) {
  return (Array.isArray(partners) ? partners : []).map(item => ({
    id: String(item.id || crypto.randomUUID()),
    name: boundedText(item.name, PARTNER_TEXT_LIMITS.name),
    role: boundedText(item.role, PARTNER_TEXT_LIMITS.role),
    image: boundedText(item.image || item.src, PARTNER_TEXT_LIMITS.image),
    provider: boundedText(item.provider, 40),
    hostedId: boundedText(item.hostedId, 160),
    createdBy: boundedText(item.createdBy, 80),
    createdAt: boundedText(item.createdAt, 80),
    updatedAt: boundedText(item.updatedAt, 80)
  })).filter(item => item.name && item.role && item.image);
}

function ensureSetup() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });

  if (!fs.existsSync(SECRET_FILE)) fs.writeFileSync(SECRET_FILE, crypto.randomBytes(48).toString('hex'), 'utf8');
  if (!fs.existsSync(AUDIT_FILE)) writeJson(AUDIT_FILE, []);

  if (!fs.existsSync(USERS_FILE)) {
    const initialPassword = process.env.ADMIN_PASSWORD || (IS_PRODUCTION ? '' : 'Admin123!');
    if (!initialPassword || (IS_PRODUCTION && initialPassword === 'Admin123!')) {
      throw new Error('Set a unique ADMIN_PASSWORD before initializing production.');
    }
    const admin = {
      id: crypto.randomUUID(),
      username: 'admin',
      displayName: 'Site Admin',
      role: 'admin',
      active: true,
      password: hashPassword(initialPassword),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    writeJson(USERS_FILE, [admin]);
    fs.writeFileSync(path.join(DATA_DIR, 'initial-admin.txt'), `Initial admin login\nUsername: admin\nPassword: ${initialPassword}\n\nChange this password from the admin panel after first login.\n`, 'utf8');
  }

  if (!fs.existsSync(CONTENT_FILE)) writeJson(CONTENT_FILE, { version: 1, siteName: 'MENU Real Estate Group', updatedAt: new Date().toISOString(), services: {} });
}

function getSecret() {
  if (process.env.SERVER_SECRET) return process.env.SERVER_SECRET;
  return fs.readFileSync(SECRET_FILE, 'utf8').trim();
}

function createSession(user) {
  const payload = {
    uid: user.id,
    exp: Math.floor(Date.now() / 1000) + SESSION_AGE_SECONDS,
    nonce: crypto.randomBytes(8).toString('hex')
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = crypto.createHmac('sha256', getSecret()).update(encoded).digest('base64url');
  return `${encoded}.${signature}`;
}

function sessionCookie(value, maxAge) {
  const parts = [
    `${SESSION_COOKIE}=${value}`,
    'HttpOnly',
    'Path=/',
    'SameSite=Lax',
    `Max-Age=${maxAge}`
  ];
  if (IS_PRODUCTION) parts.push('Secure');
  return parts.join('; ');
}

function getUserFromRequest(req) {
  try {
    const token = parseCookies(req.headers.cookie || '')[SESSION_COOKIE];
    if (!token || !token.includes('.')) return null;
    const [encoded, signature] = token.split('.');
    const expected = crypto.createHmac('sha256', getSecret()).update(encoded).digest('base64url');
    if (signature.length !== expected.length) return null;
    if (!crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return null;
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
    const user = readUsers().find(item => item.id === payload.uid);
    return user && user.active ? user : null;
  } catch {
    return null;
  }
}

function requireUser(req, res) {
  const user = getUserFromRequest(req);
  if (!user) {
    sendJson(res, 401, { error: 'Login required' });
    return null;
  }
  return user;
}

function hasPermission(user, permission) {
  return ROLE_DEFS[user.role]?.permissions.includes(permission);
}

function requirePermission(user, res, permission) {
  if (!hasPermission(user, permission)) {
    sendJson(res, 403, { error: 'Permission denied' });
    return false;
  }
  return true;
}

function publicUser(user) {
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    role: user.role,
    roleLabel: ROLE_DEFS[user.role]?.label || user.role,
    permissions: ROLE_DEFS[user.role]?.permissions || [],
    active: user.active,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt
  };
}

function publicRoles() {
  return Object.fromEntries(Object.entries(ROLE_DEFS).map(([key, value]) => [key, { label: value.label, permissions: value.permissions }]));
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.pbkdf2Sync(password, salt, 120000, 32, 'sha256').toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, saved) {
  const [salt, hash] = String(saved || '').split(':');
  if (!salt || !hash) return false;
  const candidate = crypto.pbkdf2Sync(password, salt, 120000, 32, 'sha256').toString('hex');
  const candidateBuffer = Buffer.from(candidate, 'hex');
  const savedBuffer = Buffer.from(hash, 'hex');
  if (candidateBuffer.length !== savedBuffer.length) return false;
  return crypto.timingSafeEqual(candidateBuffer, savedBuffer);
}

function parseCookies(header) {
  return Object.fromEntries(header.split(';').map(part => part.trim()).filter(Boolean).map(part => {
    const index = part.indexOf('=');
    if (index === -1) return [part, ''];
    return [part.slice(0, index), decodeURIComponent(part.slice(index + 1))];
  }));
}

function readBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (Buffer.byteLength(body) > maxBytes) {
        const error = new Error('Request body too large');
        error.statusCode = 413;
        error.publicMessage = 'Request body too large.';
        reject(error);
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!body) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(body));
      } catch (error) {
        const invalid = new Error('Invalid JSON body');
        invalid.statusCode = 400;
        invalid.publicMessage = 'Invalid JSON body.';
        reject(invalid);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(JSON.stringify(data));
}

function sendText(res, status, text) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
  res.end(text);
}

function isSafeMethod(method) {
  return method === 'GET' || method === 'HEAD' || method === 'OPTIONS';
}

function isSameOriginRequest(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

function loginRateKey(req, username) {
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  const ip = forwarded || req.socket.remoteAddress || 'unknown';
  const name = String(username || '').trim().toLowerCase().slice(0, 80);
  return `${ip}:${name}`;
}

function currentLoginAttempt(key) {
  const attempt = loginAttempts.get(key);
  if (!attempt) return null;
  if (attempt.resetAt <= Date.now()) {
    loginAttempts.delete(key);
    return null;
  }
  return attempt;
}

function isLoginRateLimited(key) {
  const attempt = currentLoginAttempt(key);
  return Boolean(attempt && attempt.count >= LOGIN_RATE_MAX);
}

function recordLoginFailure(key) {
  pruneLoginAttempts();
  const attempt = currentLoginAttempt(key) || { count: 0, resetAt: Date.now() + LOGIN_RATE_WINDOW_MS };
  attempt.count += 1;
  loginAttempts.set(key, attempt);
}

function clearLoginFailures(key) {
  loginAttempts.delete(key);
}

function pruneLoginAttempts() {
  if (loginAttempts.size < 500) return;
  const now = Date.now();
  for (const [key, attempt] of loginAttempts.entries()) {
    if (attempt.resetAt <= now) loginAttempts.delete(key);
  }
}

function cleanRequiredText(value, label, max) {
  const text = cleanString(value);
  if (!text) return { error: `${label} is required.` };
  if (text.length > max) return { error: `${label} must be ${max} characters or less.` };
  return { value: text };
}

function cleanOptionalText(value, label, max) {
  const text = cleanString(value);
  if (text.length > max) return { error: `${label} must be ${max} characters or less.` };
  return { value: text };
}

function cleanString(value) {
  return String(value || '').replace(/\u0000/g, '').trim();
}

function boundedText(value, max) {
  return cleanString(value).slice(0, max);
}

function serviceFieldLabel(field) {
  return {
    title: 'Title',
    heroTitle: 'Page headline',
    category: 'Category',
    summary: 'Short summary',
    sideSummary: 'Booking card summary',
    description: 'Page description'
  }[field] || field;
}

function hasAtLeastOneActiveAdmin(users) {
  return users.some(item => item.active && item.role === 'admin');
}

function hasValidImageSignature(parsed) {
  const buffer = parsed.buffer;
  if (parsed.mime === 'image/png') {
    return buffer.length > 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
  }
  if (parsed.mime === 'image/jpeg') {
    return buffer.length > 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  if (parsed.mime === 'image/gif') {
    const signature = buffer.slice(0, 6).toString('ascii');
    return signature === 'GIF87a' || signature === 'GIF89a';
  }
  if (parsed.mime === 'image/webp') {
    return buffer.length > 12 && buffer.slice(0, 4).toString('ascii') === 'RIFF' && buffer.slice(8, 12).toString('ascii') === 'WEBP';
  }
  return false;
}

function isPathInside(parent, target) {
  const relative = path.relative(path.resolve(parent), path.resolve(target));
  return relative === '' || (relative && !relative.startsWith('..') && !path.isAbsolute(relative));
}

function audit(user, action, details) {
  const records = readJson(AUDIT_FILE, []);
  const record = {
    id: crypto.randomUUID(),
    at: new Date().toISOString(),
    userId: user.id,
    username: user.username,
    action,
    details
  };
  records.push(record);
  writeJson(AUDIT_FILE, records.slice(-1000));
  syncAuditToSupabase(record);
}

function loadEnvFile(file) {
  try {
    if (!fs.existsSync(file)) return;
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const index = trimmed.indexOf('=');
      if (index === -1) continue;
      const key = trimmed.slice(0, index).trim();
      let value = trimmed.slice(index + 1).trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
      if (key && process.env[key] === undefined) process.env[key] = value;
    }
  } catch (error) {
    console.warn('Could not load .env file:', error.message);
  }
}

function safeFilePart(value) {
  return String(value || '').replace(/[^a-z0-9_.-]+/gi, '-').replace(/^-+|-+$/g, '').slice(0, 60).toLowerCase();
}
