const $ = s => document.querySelector(s);
// Text is always added as text, never as HTML, because applicants type it
function el(tag, props = {}, ...kids) { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; }
const API = window.API_URL || '';
async function api(url, method = 'GET', body) {
  const r = await fetch(API + '/api/admin/' + url, { method, credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (r.status === 401 && url !== 'login') login();
  if (!r.ok) throw new Error(j.error || 'Request failed (error ' + r.status + ')');
  return j;
}
let data, tab = 'home';
const act = fn => async e => { e.preventDefault(); try { await fn(e); } catch (x) { alert(x.message); } };
function login() {
  data = null; openId = null; tab = 'home'; picked.clear();
  $('#bar').replaceChildren(el('b', {}, 'Admin login'));
  const email = el('input', { type: 'email', placeholder: 'Email', required: true }), pw = el('input', { type: 'password', placeholder: 'Password', required: true });
  $('#main').replaceChildren(el('form', { className: 'card', onsubmit: act(async () => { await api('login', 'POST', { email: email.value, password: pw.value }); await load(); }) }, email, pw, el('button', {}, 'Log in')));
}
async function load() {
  const o = await api('overview');
  const [site, userList, staff] = o.owner ? await Promise.all([api('settings'), api('users'), api('staff')]) : [{}, [], []];
  const shop = o.owner ? await api('shop') : null;
  const visits = o.owner ? await api('visits') : null;
  const extras = o.owner ? await api('extras') : null;
  data = { ...o, site, userList, staff, shop, visits, extras }; show();
}
const button = (label, fn) => el('button', { type: 'button', className: label === 'Delete' ? 'danger' : '', onclick: act(fn) }, label);
const badge = (text, kind = '') => el('span', { className: 'badge ' + kind }, text);
const remove = (what, url) => button('Delete', async () => { if (confirm(`Delete ${what} permanently?`)) { await api(url, 'DELETE'); await load(); } });
let query = '', only = '';
function searchable(items, text, card) {
  const list = el('div', { className: 'grid' }), box = el('input', { type: 'search', placeholder: 'Search', value: query });
  const draw = () => { const found = items.filter(i => text(i).toLowerCase().includes(query.toLowerCase())); list.replaceChildren(...(found.length ? found.map(card) : [el('p', {}, 'Nothing found.')])); };
  box.oninput = () => { query = box.value; draw(); }; draw();
  return [el('div', { className: 'search' }, box), list];
}
function userCard(u) {
  return el('div', { className: 'card' }, el('b', {}, u.login + (u.blocked ? ' (blocked)' : '')), el('div', {}, `Paid applications: ${u.apps}`),
    el('div', { className: 'row' }, button(u.blocked ? 'Unblock' : 'Block', async () => { await api('users/' + u.id, 'PATCH', { blocked: !u.blocked }); await load(); }),
      button('Set new password', async () => { const password = prompt('New password (8 or more characters)'); if (password) { await api('users/' + u.id, 'PATCH', { password }); alert('Password changed.'); } }),
      remove('this user with their applications and CVs', 'users/' + u.id)));
}
function exportCsv() {
  const cols = ['created', 'name', 'email', 'phone', 'address', 'job', 'status', 'fee', 'paid'];
  const cell = v => { let s = String(v ?? ''); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return '"' + s.replace(/"/g, '""') + '"'; };
  const csv = [cols, ...data.apps.map(a => cols.map(c => a[c]))].map(r => r.map(cell).join(',')).join('\n');
  el('a', { href: URL.createObjectURL(new Blob([csv], { type: 'text/csv' })), download: 'applications.csv' }).click();
}
function settingsForm() {
  const labels = { banner: 'Announcement at the top of the website (empty = none)', whatsapp: 'WhatsApp number with country code (empty = no button)',
    approveLocal: 'Approval fee for local jobs (GH₵, 0 = none)', approveIntl: 'Approval fee for international jobs (GH₵, 0 = none)', payLater: 'If online payment is not set up, still receive applications (marked Not paid)', signups: 'Allow new sign-ups', applications: 'Accept applications',
    maintenance: 'Maintenance mode (covers the whole website)', maintenanceText: 'Maintenance message' };
  const inp = {}, rows = Object.entries(labels).map(([k, label]) => {
    const v = data.site[k];
    if (typeof v === 'boolean') { inp[k] = el('input', { type: 'checkbox', checked: v }); inp[k].style.width = 'auto'; return el('p', {}, el('label', {}, inp[k], ' ' + label)); }
    inp[k] = el('input', { type: typeof v === 'number' ? 'number' : 'text', value: v, maxLength: 500 }); return el('label', {}, label, inp[k]);
  });
  return el('form', { className: 'card', onsubmit: act(async () => {
    const body = {};
    for (const k in inp) body[k] = typeof data.site[k] === 'boolean' ? inp[k].checked : typeof data.site[k] === 'number' ? Number(inp[k].value) : inp[k].value.trim();
    await api('settings', 'PUT', body); await load(); alert('Saved. Visitors see it when they reload the website.');
  }) }, el('b', {}, 'Website controls'), ...rows, el('div', { className: 'row' }, el('button', {}, 'Save settings')));
}
function show() {
  const fresh = data.apps.filter(a => !a.seen).length;
  document.title = (fresh ? `(${fresh}) ` : '') + 'Admin – 2 Million Jobs';
  const nav = (name, label) => el('button', { className: name === tab ? 'on' : '', onclick: () => { openId = null; query = ''; tab = name; show(); } }, label);
  $('#bar').replaceChildren(el('b', {}, '2 Million Jobs Admin'), nav('home', 'Dashboard'), nav('apps', 'Applications' + (fresh ? ` (${fresh} new)` : '')),
    ...(data.owner ? [nav('jobs', 'Jobs'), nav('users', 'Users'), nav('site', 'Website'), nav('visits', 'Visitors'), nav('staff', 'Staff'), nav('orders', 'Orders' + (data.shop.orders.some(o => o.status === 'New') ? ` (${data.shop.orders.filter(o => o.status === 'New').length} new)` : '')), nav('shop', 'Shop products'), nav('delivery', 'Delivery'),
      nav('reviews', 'Reviews' + (data.extras.reviews.some(r => !r.approved) ? ` (${data.extras.reviews.filter(r => !r.approved).length} waiting)` : '')), nav('sales', 'Sales'),
      el('a', { className: 'btn', href: API + '/api/admin/backup' }, 'Backup')] : []),
    el('button', { onclick: act(async () => { await api('logout', 'POST'); login(); }) }, 'Log out'));
  const tile = (label, value) => el('div', { className: 'stat' }, el('strong', {}, String(value)), label);
  const stats = el('div', { className: 'stats' }, ...(data.owner ? [tile('Visitors today', data.visits.days[0].visitors)] : []), tile('Applications', data.apps.length), tile('New', fresh), tile('Paid', data.apps.filter(a => a.paid).length), tile('Users', data.users),
    ...(data.owner ? [tile('Fees collected', 'GH₵' + data.revenue), tile('Approval fees received', 'GH₵' + data.apps.filter(a => a.due_paid).reduce((t, a) => t + a.due_amount, 0)),
      tile('Approval fees owing', 'GH₵' + data.apps.filter(a => a.agreed && !a.due_paid && !a.withdrawn && a.status === 'Offer').reduce((t, a) => t + a.due_amount, 0))] : []));
  let list;
  if (tab === 'site') list = [settingsForm()];
  else if (tab === 'staff') list = staffView();
  else if (tab === 'shop') list = shopView();
  else if (tab === 'orders') list = ordersView();
  else if (tab === 'delivery') list = deliveryView();
  else if (tab === 'reviews') list = reviewsView();
  else if (tab === 'sales') list = salesView();
  else if (tab === 'visits') list = visitsView();
  else if (tab === 'users') list = searchable(data.userList, u => u.login, userCard);
  else if (tab === 'jobs') list = [jobForm(), ...data.jobs.map(jobCard)];
  else if (data.apps.some(a => a.id === openId)) list = [detail(data.apps.find(a => a.id === openId))];
  else {
    const filter = el('select', { onchange: () => { only = filter.value; show(); } }, el('option', { value: '' }, 'All statuses'), ...data.statuses.map(s => el('option', {}, s)));
    filter.value = only;
    list = [el('div', { className: 'row' }, filter, button('Export to CSV', async () => exportCsv()), button('Refresh', load)), bulkBar(),
      ...searchable(data.apps.filter(a => !only || a.status === only), a => `${a.name} ${a.email} ${a.phone} ${a.job}`, appCard)];
  }
  const titles = { apps: 'Applications', jobs: 'Jobs', users: 'Users', site: 'Website settings', visits: 'Visitors', staff: 'Staff', orders: 'Orders', shop: 'Shop products', delivery: 'Delivery towns', reviews: 'Reviews', sales: 'Sales' };
  if (tab === 'home') return $('#main').replaceChildren(el('h1', {}, 'Dashboard'), stats, el('h2', {}, 'Manage'), featureGrid(fresh));
  $('#main').replaceChildren(el('h1', {}, titles[tab]), ...inGrid(list));
}
// Neighbouring cards share a grid. Forms and the open application stay full width.
function inGrid(nodes) {
  const out = []; let grid = null;
  for (const n of nodes) {
    if (n.tagName === 'DIV' && n.classList.contains('card') && !n.classList.contains('detail')) {
      if (!grid) out.push(grid = el('div', { className: 'grid' }));
      grid.append(n);
    } else { grid = null; out.push(n); }
  }
  return out;
}
function featureGrid(fresh) {
  const open = name => () => { openId = null; query = ''; tab = name; show(); scrollTo(0, 0); };
  const box = (name, title, info, count) => el('button', { type: 'button', className: 'feature', onclick: open(name) },
    el('strong', {}, title), el('span', {}, info), ...(count ? [el('em', {}, count)] : []));
  const list = [box('apps', 'Applications', 'Open, update and message applicants', fresh ? fresh + ' new' : '')];
  if (data.owner) {
    const orders = data.shop.orders.filter(o => o.status === 'New').length, waiting = data.extras.reviews.filter(r => !r.approved).length;
    list.push(box('jobs', 'Jobs', 'Add jobs, pictures and application fees', data.jobs.length + ' jobs'),
      box('orders', 'Orders', 'Follow and update shop orders', orders ? orders + ' new' : ''),
      box('shop', 'Shop products', 'Add and edit what you sell', data.shop.products.length + ' items'),
      box('delivery', 'Delivery', 'Towns and delivery fees'), box('reviews', 'Reviews', 'Approve customer reviews', waiting ? waiting + ' waiting' : ''),
      box('sales', 'Sales', 'Daily sales and follow-ups'), box('users', 'Users', 'Block, reset or remove accounts'),
      box('visits', 'Visitors', 'Daily visitor statistics', data.visits.days[0].visitors + ' today'),
      box('site', 'Website', 'Approval fees, announcements, controls'), box('staff', 'Staff', 'Give helpers their own login'),
      el('a', { className: 'feature', href: API + '/api/admin/backup' }, el('strong', {}, 'Backup'), el('span', {}, 'Download your data and CVs')));
  }
  return el('div', { className: 'features' }, ...list);
}
let openId = null;
const picked = new Set();
// Check for new applications, without redrawing while you are typing or reading one
setInterval(() => { if (data && (tab === 'home' || tab === 'apps') && openId === null && !document.hidden && !/INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName)) load().catch(() => {}); }, 30000);
function bulkBar() {
  const status = el('select', {}, ...data.statuses.map(s => el('option', {}, s)));
  return el('div', { className: 'row' }, el('span', {}, 'Move ticked to'), status, button('Apply', async () => {
    const ids = data.apps.filter(a => picked.has(a.id)).map(a => a.id);
    if (!ids.length) return alert('Tick at least one application.');
    if (confirm(`Move ${ids.length} application(s) to ${status.value}?`)) { await api('applications', 'PATCH', { ids, status: status.value }); picked.clear(); await load(); }
  }));
}
function productForm(p = {}) {
  const name = el('input', { placeholder: 'Product name', value: p.name || '', required: true, maxLength: 100 });
  const price = el('input', { type: 'number', step: '0.01', min: '0.01', placeholder: 'Price (GH₵)', value: p.price || '', required: true });
  const info = el('textarea', { placeholder: 'Description', value: p.info || '', maxLength: 1000 });
  const category = el('input', { placeholder: 'Category (optional, e.g. Stationery)', value: p.category || '', maxLength: 40 });
  const unit = el('input', { placeholder: 'Sold per (optional, e.g. m²)', value: p.unit || '', maxLength: 10 });
  const oldprice = el('input', { type: 'number', step: '0.01', min: '0', placeholder: 'Old price, to show a sale (optional)', value: p.oldprice || '' });
  const image = el('input', { type: 'file', accept: '.jpg,.jpeg,.png,.webp' });
  return el('form', { className: 'card', id: 'product', onsubmit: act(async () => {
    const f = new FormData(); if (p.id) f.append('id', p.id);
    f.append('name', name.value); f.append('price', price.value); f.append('info', info.value); f.append('category', category.value); f.append('unit', unit.value); f.append('oldprice', oldprice.value); if (image.files[0]) f.append('image', image.files[0]);
    const r = await fetch(API + '/api/admin/products', { method: 'POST', credentials: 'include', body: f });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'Could not save the product.');
    await load();
  }) }, el('b', {}, p.id ? 'Edit product' : 'Add a product'), name, price, unit, oldprice, category, info, el('label', {}, 'Picture (JPG, PNG or WebP, up to 2 MB)', image), el('button', {}, 'Save product'));
}
function orderCard(o) {
    const change = async body => { await api('orders/' + o.id, 'PATCH', body); await load(); };
    const status = el('select', { onchange: act(() => change({ status: status.value })) }, ...data.shop.statuses.map(s => el('option', {}, s))); status.value = o.status;
    return el('div', { className: 'card' }, el('b', {}, `#${o.id} · ${o.item.includes('×') ? o.item : o.qty + ' × ' + o.item} — GH₵${o.total}`), el('div', {}, `${o.name} · ${o.phone} · ${o.email} · ${o.address}${o.town ? ` · ${o.town} (delivery GH₵${o.fee})` : ''}`),
      el('div', { className: 'row' }, o.paid ? badge('Paid', 'good') : badge('NOT PAID', 'warn'), status,
        ...(o.paid ? [] : [button('Mark as paid', async () => { if (confirm('Confirm you received the money?')) await change({ paid: true }); })])),
      button(o.note ? 'Change message to buyer' : 'Send message to buyer', async () => { const note = prompt('Message the buyer will see with this order', o.note || ''); if (note !== null) await change({ note }); }),
      ...(o.note ? [el('p', {}, 'Message: ' + o.note)] : []));
  }
function deliveryView() {
  const name = el('input', { placeholder: 'Town', required: true, maxLength: 60 }), fee = el('input', { type: 'number', min: 0, step: '0.01', placeholder: 'Delivery fee (GH₵)', required: true });
  return [el('form', { className: 'card', onsubmit: act(async () => { await api('towns', 'POST', { name: name.value, fee: fee.value }); await load(); }) },
      el('b', {}, 'Add or update a delivery town'), el('p', {}, 'Customers must choose one of these towns at checkout. With no towns listed, no delivery fee is charged.'), name, fee, el('button', {}, 'Save')),
    ...data.extras.towns.map(t => el('div', { className: 'card' }, el('b', {}, `${t.name} — GH₵${t.fee}`), el('div', { className: 'row' }, remove('this town', 'towns/' + t.id))))];
}
function reviewsView() {
  if (!data.extras.reviews.length) return [el('p', {}, 'No reviews yet.')];
  return data.extras.reviews.map(r => el('div', { className: 'card' }, el('b', {}, `${'★'.repeat(r.rating)} ${r.name} on ${r.product || 'a removed product'}`), el('div', {}, r.body),
    el('div', { className: 'row' }, badge(r.approved ? 'Showing' : 'Waiting', r.approved ? 'good' : 'warn'),
      button(r.approved ? 'Hide' : 'Approve', async () => { await api('reviews/' + r.id, 'PATCH', { approved: !r.approved }); await load(); }), remove('this review', 'reviews/' + r.id))));
}
function salesView() {
  const live = data.shop.orders.filter(o => o.status !== 'Cancelled'), paid = live.filter(o => o.paid);
  const days = {}, items = {};
  for (const o of paid) {
    const day = o.created.slice(0, 10); days[day] ||= { n: 0, sum: 0 }; days[day].n++; days[day].sum += o.total;
    for (const l of JSON.parse(o.lines || '[]')) { items[l.name] ||= { qty: 0, sum: 0 }; items[l.name].qty += l.qty; items[l.name].sum += l.qty * l.price; }
  }
  const table = (title, lines) => el('div', { className: 'card' }, el('b', {}, title), ...(lines.length ? lines.map(t => el('div', {}, t)) : [el('p', {}, 'Nothing yet.')]));
  const follow = live.filter(o => !o.paid || o.status === 'New');
  return [table('Daily sales (paid orders, by order date)', Object.keys(days).sort().reverse().slice(0, 30).map(d => `${d}: ${days[d].n} order(s), GH₵${days[d].sum.toFixed(2)}`)),
    table('Best sellers', Object.entries(items).sort((a, b) => b[1].sum - a[1].sum).slice(0, 10).map(([name, i]) => `${name}: ${i.qty} sold, GH₵${i.sum.toFixed(2)}`)),
    el('div', { className: 'card' }, el('b', {}, 'Customers to follow up (unpaid or not started)'), ...(follow.length ? follow.map(o => el('div', { className: 'row' },
      el('span', {}, `#${o.id} ${o.name} · ${o.phone} · GH₵${o.total} · ${o.paid ? 'Paid, not started' : 'Not paid'}`),
      el('a', { className: 'btn', href: 'https://wa.me/' + o.phone.replace(/\D/g, '').replace(/^0/, '233'), target: '_blank', rel: 'noopener' }, 'WhatsApp'))) : [el('p', {}, 'No one waiting.')]))];
}
let orderStage = '';
function ordersView() {
  const filter = el('select', { onchange: () => { orderStage = filter.value; show(); } }, el('option', { value: '' }, 'All orders'), ...data.shop.statuses.map(s => el('option', {}, s)));
  filter.value = orderStage;
  return [el('div', { className: 'row' }, filter, button('Refresh', load)),
    ...searchable(data.shop.orders.filter(o => !orderStage || o.status === orderStage), o => `#${o.id} ${o.name} ${o.phone} ${o.email} ${o.item}`, orderCard)];
}
function shopView() {
  const products = data.shop.products.map(p => el('div', { className: 'card' }, el('b', {}, `${p.name} — GH₵${p.price}`), p.active ? '' : ' (hidden)', p.soldout ? ' (sold out)' : '', el('div', {}, p.info),
    el('div', { className: 'row' }, button('Edit', async () => { const f = productForm(p); $('#product').replaceWith(f); f.scrollIntoView(); }),
      button(p.active ? 'Hide' : 'Show', async () => { await api('products/' + p.id, 'PATCH', { active: !p.active }); await load(); }), button(p.soldout ? 'Back in stock' : 'Mark sold out', async () => { await api('products/' + p.id, 'PATCH', { soldout: !p.soldout }); await load(); }), remove('this product', 'products/' + p.id))));
  return [productForm(), el('h3', {}, 'Products'), ...products];
}
function visitsView() {
  const v = data.visits, top = Math.max(1, ...v.days.map(d => d.visitors));
  const tile = (label, n) => el('div', { className: 'stat' }, el('strong', {}, String(n)), label);
  const name = (d, i) => i === 0 ? 'Today' : i === 1 ? 'Yesterday' : new Date(d.day).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
  return [el('div', { className: 'stats' }, tile('Visitors today', v.days[0].visitors), tile('Yesterday', v.days[1].visitors), tile('Last 7 days', v.week), tile('Last 30 days', v.month)),
    el('div', { className: 'card' }, el('b', {}, 'Daily visitors'), ...v.days.map((d, i) => {
      const bar = el('span'); bar.style.cssText = `display:block;height:10px;border-radius:4px;background:#1d5fd1;width:${100 * d.visitors / top}%`;
      const row = el('div', {}, el('span', {}, name(d, i)), bar, el('span', {}, `${d.visitors} · ${d.views} page views`));
      row.style.cssText = 'display:grid;grid-template-columns:100px 1fr 150px;gap:10px;align-items:center;padding:5px 0;border-bottom:1px solid #e3e9f2;font-size:13px';
      return row;
    })), el('div', { className: 'card' }, el('b', {}, 'Full record'), el('div', { className: 'row' }, button('Download all days (CSV)', async () => {
      const csv = ['date,visitors,page views', ...v.history.map(d => `${d.day},${d.visitors},${d.views}`)].join('\n');
      el('a', { href: URL.createObjectURL(new Blob([csv], { type: 'text/csv' })), download: 'visitors.csv' }).click();
    })), ...v.history.map(d => el('div', {}, `${d.day}: ${d.visitors} visitor(s), ${d.views} page views`))),
    el('p', {}, 'A visitor is one browser. Someone using two devices counts twice.')];
}
function staffView() {
  const email = el('input', { type: 'email', placeholder: 'Staff email', required: true }), pw = el('input', { type: 'password', placeholder: 'Password (10 or more characters)', required: true, autocomplete: 'new-password' });
  return [el('form', { className: 'card', onsubmit: act(async () => { await api('staff', 'POST', { email: email.value, password: pw.value }); await load(); }) },
      el('b', {}, 'Add a staff account'), el('p', {}, 'Staff can view applications and CVs, and update status, messages and notes. Nothing else.'), email, pw, el('button', {}, 'Add')),
    ...data.staff.map(s => el('div', { className: 'card' }, el('b', {}, s.email), el('div', { className: 'row' }, remove('this staff account', 'staff/' + s.id))))];
}
function appCard(a) {
  const tick = el('input', { type: 'checkbox', checked: picked.has(a.id), ariaLabel: 'Select ' + a.name, onchange: () => tick.checked ? picked.add(a.id) : picked.delete(a.id) });
  const card = el('div', { className: 'card' }, tick, ' ', el('b', {}, `${a.seen ? '' : 'NEW · '}${a.name} — ${a.job}`),
    el('div', { className: 'row' }, badge(a.status, a.status === 'Rejected' ? 'bad' : a.status === 'Offer' ? 'good' : ''), a.paid ? badge('Paid', 'good') : badge('NOT PAID', 'warn'),
      ...(a.agreed && a.status === 'Offer' ? [a.due_paid ? badge(`GH₵${a.due_amount} paid`, 'good') : badge(`GH₵${a.due_amount} owing`, 'bad')] : []),
      ...(a.withdrawn ? [badge('Withdrawn', 'bad')] : []), el('span', {}, a.created.slice(0, 10))),
    el('div', { className: 'row' }, button('Open', async () => { openId = a.id; if (!a.seen) { await api('applications/' + a.id, 'PATCH', { seen: true }); a.seen = 1; } show(); scrollTo(0, 0); })));
  if (!a.seen) card.style.cssText = 'border-left:6px solid #e8a000;background:#fff8e6';
  return card;
}
function detail(a) {
  const change = async body => { await api('applications/' + a.id, 'PATCH', body); await load(); };
  const status = el('select', { onchange: act(() => change({ status: status.value })) }, ...data.statuses.map(s => el('option', {}, s)));
  status.value = a.status;
  const note = el('textarea', { value: a.adminNote || '', rows: 4, maxLength: 2000 }); note.style.cssText = 'width:100%;box-sizing:border-box';
  const message = el('textarea', { value: a.msg || '', rows: 3, maxLength: 500, placeholder: 'Example: Your documents are being processed.' }); message.style.cssText = 'width:100%;box-sizing:border-box';
  const line = (label, value) => el('p', {}, el('b', {}, label + ': '), value || '—');
  const link = (label, href) => el('a', { className: 'btn', href, target: '_blank', rel: 'noopener' }, label);
  const cv = `${API}/api/admin/applications/${a.id}/cv`, phone = a.phone.replace(/\D/g, '').replace(/^0/, '233');
  return el('div', { className: 'card detail' }, button('← Back to list', async () => { openId = null; show(); }),
    el('h2', {}, a.name), line('Job', a.job), line('Sent', a.created), line('Email', a.email), line('Phone', a.phone), line('Address', a.address),
    line('Gender', a.gender), line('Extra answer', a.extra), line('Message', a.note), line('CV', a.cv_name),
    line('Payment', (a.paid ? 'Paid' : 'Not paid') + ` (GH₵${a.fee})`), line('Withdrawn by applicant', a.withdrawn ? 'Yes' : 'No'),
    line(a.agreed ? `Approval fee (GH₵${a.due_amount})` : 'Approval fee', !a.agreed ? 'Applicant was not asked to agree to it' : a.due_paid ? 'Paid' : a.status === 'Offer' ? 'Owing' : 'Due when the stage is Offer'),
    ...(data.owner && a.agreed && !a.due_paid && a.status === 'Offer' ? [button(`Mark GH₵${a.due_amount} received`, async () => { if (confirm(`Confirm you received GH₵${a.due_amount}?`)) await change({ duePaid: true }); })] : []),
    el('div', { className: 'row' }, ...(/\.pdf$/i.test(a.cv_name) ? [link('View CV', cv + '?view=1')] : []), link('Download CV', cv),
      link('Email applicant', 'mailto:' + encodeURIComponent(a.email)), link('WhatsApp', 'https://wa.me/' + phone)),
    el('p', {}, el('b', {}, 'Status (the applicant sees this in their account)')), status,
    el('p', {}, el('b', {}, 'Message to the applicant (they can read this)')), message,
    el('div', { className: 'row' }, button('Send update', async () => { await change({ msg: message.value }); alert('Update sent.'); })),
    el('p', {}, el('b', {}, 'Private note (only admins see this)')), note,
    el('div', { className: 'row' }, button('Save note', async () => { await change({ note: note.value }); alert('Note saved.'); }),
      ...(a.paid || !data.owner ? [] : [button('Mark as paid', async () => { if (confirm('Confirm you received the money?')) await change({ paid: true }); })]),
      ...(data.owner ? [remove('this application and its CV', 'applications/' + a.id)] : [])));
}
function jobCard(j) {
  const feeLine = el('div', {}, `Application fee: GH₵${j.appFee || (j.id[0] === 'i' ? data.site.feeIntl : data.site.feeLocal)}`);
  const thumb = j.image ? [el('img', { src: `${API}/api/jobs/${j.id}/image?v=${j.image}`, alt: '', width: 120 }), el('br')] : [];
  return el('div', { className: 'card' }, ...thumb, el('b', {}, j.t + (j.closed ? ' (closed)' : '')), feeLine, el('div', {}, `${j.co} · ${j.loc} · ${j.pay}`),
    el('div', { className: 'row' }, el('button', { onclick: () => { const f = jobForm(j); $('#main form').replaceWith(f); f.scrollIntoView(); } }, 'Edit'),
      el('button', { onclick: act(async () => { await api('jobs/' + j.id, 'PUT', { closed: !j.closed }); await load(); }) }, j.closed ? 'Reopen' : 'Close'),
      button(j.featured ? 'Unpin' : 'Pin to top', async () => { await api('jobs/' + j.id, 'PUT', { featured: j.featured ? 0 : 1 }); await load(); }),
      remove('this job', 'jobs/' + j.id)));
}
function jobForm(j = {}) {
  const fields = { t: 'Job title', co: 'Company', loc: 'Location', area: 'City (local jobs)', cat: 'Category', pay: 'Pay', exp: 'Expiry date', d: 'Description' }, inp = {};
  for (const k in fields) inp[k] = el(k === 'd' ? 'textarea' : 'input', { placeholder: fields[k], value: j[k] || '', required: k !== 'area' && k !== 'exp' });
  inp.exp.type = 'date';
  const grp = el('select', { disabled: !!j.id }, el('option', { value: 'i' }, 'International'), el('option', { value: 'l' }, 'Local'));
  grp.value = j.id ? j.id[0] : 'i';
  const type = el('select', {}, ...['Full-time', 'Part-time', 'Contract', 'Remote'].map(t => el('option', {}, t))); type.value = j.type || 'Full-time';
  const visa = el('input', { type: 'checkbox', checked: !!j.visa }); visa.style.width = 'auto';
  const appFee = el('input', { type: 'number', min: 1, step: 1, required: true, value: j.appFee || (j.id?.[0] === 'l' ? data.site.feeLocal : j.id ? data.site.feeIntl : '') });
  const image = el('input', { type: 'file', accept: '.jpg,.jpeg,.png,.webp' });
  const drop = el('input', { type: 'checkbox' });
  return el('form', { className: 'card', onsubmit: act(async () => {
    if (image.files[0] && image.files[0].size > 2 * 1024 * 1024) throw new Error('The picture is larger than 2 MB.');
    const id = j.id || grp.value + Date.now().toString(36);
    const body = { type: type.value, visa: visa.checked ? 1 : 0, appFee: Number(appFee.value) };
    for (const k in inp) body[k] = inp[k].value.trim();
    await api('jobs/' + id, 'PUT', body);
    if (image.files[0]) {
      const f = new FormData(); f.append('image', image.files[0]);
      const r = await fetch(`${API}/api/admin/jobs/${id}/image`, { method: 'POST', credentials: 'include', body: f });
      if (!r.ok) { await load(); throw new Error('The job was saved, but the picture was not. Use Edit to try again.'); }
    } else if (drop.checked) await api(`jobs/${id}/image`, 'DELETE');
    await load();
  }) }, el('b', {}, j.id ? 'Edit job' : 'Add a job'), grp, ...Object.values(inp), type, el('label', {}, visa, ' Visa sponsored'),
    el('label', {}, 'Application fee for this job (GH₵)', appFee), el('label', {}, 'Job picture (optional: JPG, PNG or WebP, up to 2 MB)', image), ...(j.image ? [el('label', {}, drop, ' Remove the current picture')] : []), el('div', { className: 'row' }, el('button', {}, 'Save job')));
}
load().catch(() => {});
