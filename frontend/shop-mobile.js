// Phone layout controls. They drive the same search, cart and account as the computer layout.
(function () {
  const $ = s => document.querySelector(s), main = $('#products');
  function search(text) { const i = $('#mj-shop .sh-tools input'); if (i) { i.value = text; i.oninput(); } }
  $('#m-search').addEventListener('input', e => { search(e.target.value); });
  $('#m-menu').onclick = () => { const d = $('#m-drop'); d.hidden = !d.hidden; $('#m-menu').setAttribute('aria-expanded', String(!d.hidden)); };
  $('#m-drop').onclick = () => { $('#m-drop').hidden = true; };
  $('#m-log').onclick = e => { e.preventDefault(); $('#account').click(); };
  $('#m-all').onclick = () => {
    if (location.hash === '#orders') location.hash = 'products';
    $('#m-search').value = ''; search(''); $('#mj-shop .sh-tabs button')?.click(); main.scrollIntoView({ behavior: 'smooth' });
  };
  for (const b of document.querySelectorAll('.m-cart')) b.onclick = () => $('#sh-cart').click();
  const count = () => { for (const b of document.querySelectorAll('.m-cart b')) b.textContent = $('#sh-cart').textContent.replace(/\D/g, '') || '0'; };
  new MutationObserver(count).observe($('#sh-cart'), { childList: true }); count();
})();
