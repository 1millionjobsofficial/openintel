// Connects the page to the server
(function () {
  const API = window.API_URL || '';
  async function api(url, method, body) {
    const form = body instanceof FormData;
    const r = await fetch(API + url, { method, credentials: 'include', body: form ? body : body && JSON.stringify(body), headers: body && !form ? { 'Content-Type': 'application/json' } : {} });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || 'Request failed (error ' + r.status + ' from ' + url + ')');
    return j;
  }
  let logged = false, timer;
  save = function () {
    if (!logged) return;
    clearTimeout(timer);
    timer = setTimeout(() => api('/api/me', 'PUT', { saved: S.saved, p: S.p }).catch(e => toast(e.message)), 500);
  };
  // Settings chosen in the admin dashboard
  function control(s) {
    document.querySelectorAll('.mj-ctl').forEach(e => e.remove());
    const add = (tag, text, css) => { const e = document.createElement(tag); e.className = 'mj-ctl'; e.textContent = text; e.style.cssText = css; document.body.prepend(e); return e; };
    if (s.banner) add('div', s.banner, 'background:#ffd54a;color:#17233b;padding:10px 16px;text-align:center;font-weight:600');
    if (s.whatsapp) { const a = add('a', 'WhatsApp us', 'position:fixed;right:16px;bottom:80px;z-index:50;background:#128c4a;color:#fff;padding:10px 16px;border-radius:99px;text-decoration:none'); a.href = 'https://wa.me/' + s.whatsapp.replace(/\D/g, ''); a.target = '_blank'; a.rel = 'noopener'; }
    if (s.maintenance) add('div', s.maintenanceText, 'position:fixed;inset:0;z-index:9999;background:#102b52;color:#fff;display:flex;align-items:center;justify-content:center;padding:24px;text-align:center;font-size:20px');
  }
  async function sync() {
    const d = await api('/api/jobs');
    JOBS = d.jobs; FEE = i => d.fees[i ? 1 : 0];
    window.SITE = d.site || {};
    control(window.SITE);
    try {
      Object.assign(S, await api('/api/me'));
      logged = true; localStorage.setItem('mj_session', 'server');
    } catch (e) {
      S.apps = []; S.saved = []; S.p = {};
      localStorage.removeItem('mj_session'); localStorage.removeItem('wb2');
    }
    render();
  }

  addEventListener('click', async e => {
    const b = e.target.closest?.('[data-due]'); if (!b) return;
    e.preventDefault(); e.stopPropagation(); b.disabled = true;
    try { location.assign((await api(`/api/applications/${encodeURIComponent(b.dataset.due)}/pay-fee`, 'POST')).url); }
    catch (x) { toast(x.message); b.disabled = false; }
  }, true);

  // Match the phone's top bar to the screen being shown
  const tint = () => document.querySelector('meta[name="theme-color"]')?.setAttribute('content', ['', '#', '#home'].includes(location.hash) ? '#f4f6fa' : '#122f5a');
  addEventListener('hashchange', tint); tint();

  // Pick up status changes made by the admin without reloading the page
  async function refresh() {
    if (!logged || document.hidden || document.querySelector('dialog[open]')) return;
    const d = await api('/api/me').catch(() => null);
    if (d && JSON.stringify(d.apps) !== JSON.stringify(S.apps)) { S.apps = d.apps; render(); }
  }
  setInterval(refresh, 30000); addEventListener('hashchange', refresh);

  // Password recovery without email
  function popup(title, text, fields, label, submit) {
    const make = (tag, props) => Object.assign(document.createElement(tag), props);
    const d = make('dialog', {}), form = make('form', {}), msg = make('p', {});
    d.style.cssText = 'max-width:360px;width:90%;border:0;border-radius:12px;padding:20px'; msg.style.color = '#b42318';
    const inputs = fields.map(([placeholder, type]) => { const i = make('input', { placeholder, type, required: true }); i.style.cssText = 'width:100%;box-sizing:border-box;margin-bottom:8px;padding:10px'; return i; });
    const ok = make('button', { className: 'btn m', textContent: label }), close = make('button', { type: 'button', className: 'btn', textContent: 'Close' });
    close.onclick = () => d.close(); d.onclose = () => d.remove();
    form.onsubmit = async e => { e.preventDefault(); e.stopPropagation(); ok.disabled = true;
      try { const next = await submit(inputs.map(i => i.value)); d.close(); if (next) next(); } catch (x) { msg.textContent = x.message; ok.disabled = false; } };
    form.append(make('h3', { textContent: title }), make('p', { textContent: text }), ...inputs, msg, ok, ' ', ...(fields.length ? [close] : []));
    d.append(form); document.body.append(d); d.showModal();
    if (!fields.length) d.oncancel = e => e.preventDefault();
  }
  const showCode = code => popup('Save your recovery code', code + ' — Write it down or take a screenshot. You need it if you forget your password. It is not shown again.', [], 'I have saved it', () => {});
  const forgot = () => popup('Reset your password', 'Enter your recovery code. No code? Contact support.', [['Email or phone number', 'text'], ['Recovery code', 'text'], ['New password (8 or more characters)', 'password']], 'Reset password', async ([login, code, password]) => {
    const r = await api('/api/reset', 'POST', { login, code, password });
    if (!location.hash || location.hash === '#home') location.hash = 'intl-overview';
    await sync(); return () => showCode(r.code);
  });
  const getCode = () => popup('Recovery code', 'Enter your password to get a new code. Any older code stops working.', [['Password', 'password']], 'Get code', async ([password]) => {
    const r = await api('/api/recovery', 'POST', { password }); return () => showCode(r.code);
  });
  new MutationObserver(() => {
    const add = (id, text, fn, place, where) => { if (document.getElementById(id) || !place) return; const b = document.createElement('button'); b.type = 'button'; b.id = id; b.className = 'btn'; b.textContent = text; b.style.margin = '8px 8px 0 0'; b.onclick = fn; place[where](b); };
    if (document.querySelector('#ap2')?.autocomplete === 'current-password') add('mj-forgot', 'Forgot password?', forgot, document.querySelector('#ae'), 'before');
    add('mj-code', 'Get recovery code', getCode, document.querySelector('#lo2'), 'after');
  }).observe(document.body, { childList: true, subtree: true });

  // The shop is its own page (shop.html). These are only the ways into it.
  V.push(['shop', 'Shop', 'M5 8h14l-1 12H6zM9 8a3 3 0 016 0']);
  const openShop = () => { if (location.hash.endsWith('-shop')) location.replace('/shop.html'); };
  addEventListener('hashchange', openShop); openShop();
  const door = Object.assign(document.createElement('a'), { id: 'mj-door', href: '/shop.html', textContent: 'Visit the Shop' });
  door.style.cssText = 'position:fixed;left:16px;bottom:80px;z-index:50;background:#a87d2f;color:#fff;padding:11px 20px;border-radius:99px;font-weight:700;text-decoration:none';
  document.body.append(door);
  const showDoor = () => { door.hidden = !['', '#', '#home'].includes(location.hash); };
  addEventListener('hashchange', showDoor); showDoor();

  // Sign up and log in (replaces the browser-only accounts)
  document.addEventListener('submit', async e => {
    if (e.target.id !== 'af') return;
    e.preventDefault(); e.stopPropagation();
    const up = $('#ap2').autocomplete === 'new-password';
    try {
      const r = await api(up ? '/api/signup' : '/api/login', 'POST', { login: $('#ai2').value, password: $('#ap2').value });
      if (!location.hash || location.hash === '#home') location.hash = 'intl-overview';
      await sync();
      if (r.code) showCode(r.code);
    } catch (x) { $('#ae').textContent = x.message; }
  }, true);

  document.addEventListener('click', async e => {
    if (e.target.closest('.lo, #lo2')) {
      e.stopPropagation();
      await api('/api/logout', 'POST'); localStorage.removeItem('mj_session'); localStorage.removeItem('wb2');
      location.href = '/';
    }
    const w = e.target.closest('[data-wd]');
    if (w) api('/api/applications/' + w.dataset.wd, 'DELETE').catch(x => toast(x.message));
  }, true);

  const draw = openApply;
  openApply = function (id) {
    draw(id);
    if (!$('#dlg').open) return;
    $('#pm').required = false; $('#pm').hidden = true; $('label[for=pm]').hidden = true; // Paystack asks how to pay
    $('#frm').onsubmit = async ev => {
      if (!ev.submitter || ev.submitter.value !== 'go') return;
      ev.preventDefault();
      const btn = ev.submitter, f = new FormData();
      const vals = { jobId: id, name: '#n', email: '#e', phone: '#ph', address: '#ad', gender: '#g', note: '#c' };
      for (const k in vals) f.append(k, k === 'jobId' ? id : $(vals[k]).value);
      f.append('extra', $('#frm select:not([id])').value);
      f.append('cv', $('#cv').files[0]);
      btn.disabled = true;
      try {
        const r = await api('/api/apply', 'POST', f);
        if (r.url) return location.assign(r.url);
        $('#dlg').close(); await sync(); toast(r.unpaid ? 'Application received. We will contact you about payment.' : 'Test application sent (no money taken)');
      } catch (x) { btn.disabled = false; alert(x.message); }
    };
  };

  sync().then(() => {
    const p = new URLSearchParams(location.search).get('paid');
    if (p) toast(p === '1' ? 'Payment received. Application sent.' : 'Payment not confirmed.');
  }).catch(() => toast('Cannot reach the server'));
})();
