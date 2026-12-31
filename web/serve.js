// Runs the Frontend or Admin service: node web/serve.js frontend|admin
const express = require('express'), path = require('node:path'), http = require('node:http'), https = require('node:https');
const { pipeline } = require('node:stream');

const site = process.argv[2];
if (!['frontend', 'admin'].includes(site)) throw new Error('Use: node web/serve.js frontend|admin');
const { API_URL, API_PROXY, PROXY_SECRET, PORT = 3000 } = process.env;
if (!API_URL) throw new Error('Set API_URL to the address of the Backend service.');
let api;
try { api = new URL(/^https?:\/\//.test(API_URL) ? API_URL : 'https://' + API_URL).origin; }
catch { throw new Error('API_URL is not a valid web address: ' + API_URL); }
const proxy = API_PROXY === '1';

const app = express();
app.get('/config.js', (req, res) => res.type('js').set('Cache-Control', 'no-store')
  .send('window.API_URL=' + JSON.stringify(proxy ? '' : api) + ';'));

if (proxy) app.use(['/api', '/pay'], (req, res) => {
  const url = new URL(api + req.originalUrl);
  const headers = { ...req.headers, host: url.host };
  delete headers['x-proxy-secret']; delete headers['x-client-ip'];
  if (PROXY_SECRET) {
    headers['x-proxy-secret'] = PROXY_SECRET;
    headers['x-client-ip'] = req.headers['x-real-ip'] || req.headers['x-forwarded-for']?.split(',').pop().trim() || req.socket.remoteAddress;
  }
  const out = (url.protocol === 'https:' ? https : http).request(url, { method: req.method, headers }, r => {
    res.writeHead(r.statusCode, r.headers); pipeline(r, res, () => {});
  });
  out.on('error', e => {
    console.error(e.message);
    if (res.headersSent) return res.destroy();
    res.status(502).json({ error: 'Cannot reach the server. Try again shortly.' });
  });
  res.on('close', () => { if (!res.writableFinished) out.destroy(); }); // visitor left mid-request
  req.pipe(out);
});
else app.use('/api', (req, res) => res.status(404).json({ error: 'The API is at ' + api }));

if (site === 'admin') app.get(/^\/admin\/?$/, (req, res) => res.redirect('/'));
app.use(express.static(path.join(__dirname, '..', site)));
app.listen(PORT, '0.0.0.0', () => console.log(site + ' on port ' + PORT + (proxy ? ', forwarding to ' : ', API at ') + api));
