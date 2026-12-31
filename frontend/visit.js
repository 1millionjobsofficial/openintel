// Counts one page view. The random id only tells repeat visits apart; it says nothing about the person.
(function () {
  let id;
  try { id = localStorage.getItem('mj_vid'); if (!id) localStorage.setItem('mj_vid', id = Math.random().toString(36).slice(2) + Date.now().toString(36)); }
  catch { return; }
  fetch((window.API_URL || '') + '/api/visit', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }) }).catch(() => {});
})();
