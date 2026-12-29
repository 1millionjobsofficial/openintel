const $ = id => document.getElementById(id);
const HISTORY_KEY = "openintel_search_history_v2";
let last = [], lastAnalysis = null, lastComparison = null, lastQuery = null, caseId = null, aiReady = false, lastBrief = "", me = null, reviewed = [];

const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const link = (url, text) => `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(text)}</a>`;
const checked = () => [...document.querySelectorAll('[name=src]:checked')].map(x => x.value);

async function api(path, method = "GET", body) {
  const r = await fetch(path, {method, headers: body ? {"Content-Type": "application/json"} : {}, body: body && JSON.stringify(body)});
  const data = await r.json().catch(() => ({}));
  if (r.status === 401 && path !== "/api/login") signedOut();
  if (!r.ok) throw new Error(typeof data.detail === "string" ? data.detail : `Request failed (${r.status})`);
  return data;
}

function signedOut() {
  me = null; aiReady = false; last = []; lastQuery = null; caseId = null; reviewed = [];
  document.querySelector("main").hidden = $("account").hidden = $("accountBtn").hidden = true;
  $("login").hidden = false; $("apiState").textContent = "Signed out";
  for (const id of ["results", "warnings", "cases", "history", "userList", "brief", "places", "records"]) $(id).innerHTML = "";
  $("casePanel").hidden = $("insights").hidden = $("tools").hidden = $("brief").hidden = $("places").hidden = $("records").hidden = true;
  $("recordQuery").value = ""; graph = null;
  $("placeQuery").value = $("photo").value = "";
  $("form").reset(); $("summary").textContent = "Ready to search";
}
async function signedIn() {
  me = await api("/api/me");
  $("passForm").hidden = $("logout").hidden = !me.login;
  $("login").hidden = true; document.querySelector("main").hidden = $("accountBtn").hidden = false;
  $("apiState").textContent = `${Object.values(me.sources).filter(Boolean).length} of ${Object.keys(me.sources).length} sources ready`;
  aiReady = me.ai_brief; renderResults();
  $("who").textContent = `${me.username} (${me.role})`;
  $("chat").value = me.telegram_chat; $("telegramBox").hidden = !me.telegram;
  $("admin").hidden = !me.login || me.role !== "admin";
}
async function listUsers() {
  const rows = await api("/api/users");
  $("userList").innerHTML = rows.map(u => `<div class="case-row"><span>${esc(u.username)} · ${esc(u.role)}</span>${u.id !== me.id ? `<button class="secondary" data-user="${u.id}">Delete</button>` : ""}</div>`).join("");
}
$("login").addEventListener("submit", async e => {
  e.preventDefault(); $("loginError").hidden = true;
  try { await api("/api/login", "POST", {username: $("user").value, password: $("pass").value}); $("pass").value = ""; await signedIn(); }
  catch (err) { $("loginError").textContent = err.message; $("loginError").hidden = false; }
});
$("accountBtn").addEventListener("click", () => { $("account").hidden = !$("account").hidden; if (!$("account").hidden && me.login && me.role === "admin") listUsers().catch(fail); });
$("logout").addEventListener("click", async () => { await api("/api/logout", "POST").catch(() => {}); try { localStorage.removeItem(HISTORY_KEY); } catch {} signedOut(); });
$("chatSave").addEventListener("click", () => api("/api/me", "PUT", {telegram_chat: $("chat").value.trim()}).then(() => alert("Saved"), fail));
$("passForm").addEventListener("submit", async e => {
  e.preventDefault();
  try { await api("/api/me/password", "POST", {current: $("oldPass").value, new: $("newPass").value}); e.target.reset(); signedOut(); alert("Password changed. Sign in again."); } catch (err) { fail(err); }
});
$("userForm").addEventListener("submit", async e => {
  e.preventDefault();
  try { await api("/api/users", "POST", {username: $("newName").value.trim(), password: $("newUserPass").value}); e.target.reset(); await listUsers(); } catch (err) { fail(err); }
});
$("userList").addEventListener("click", async e => {
  if (!e.target.dataset.user || !confirm("Delete this user and all their cases?")) return;
  try { await api("/api/users/" + e.target.dataset.user, "DELETE"); await listUsers(); } catch (err) { fail(err); }
});

function renderResults() {
  const needle = $("filter").value.trim().toLowerCase(), order = $("sort").value;
  let rows = last.map((x, i) => [x, i]).filter(([x]) => `${x.title} ${x.excerpt} ${x.source}`.toLowerCase().includes(needle));
  if (order) rows.sort(([a], [b]) => {
    if (!a.published || !b.published) return !a.published - !b.published; // undated last
    return (order === "new" ? -1 : 1) * a.published.localeCompare(b.published);
  });
  $("results").className = rows.length ? "" : "empty";
  $("results").innerHTML = rows.length ? rows.map(([x, i]) => `<article class="result">
    <div class="source">[${i + 1}] ${esc(x.source)} · ${esc(x.type)}${x.isNew ? " · NEW" : ""}</div><h3>${link(x.url, x.title || "Untitled result")}</h3>
    <p>${esc(x.excerpt || "No preview available.")}</p>
    ${x.content ? `<details><summary>Full text</summary><div class="fulltext">${esc(x.content)}</div></details>` : ""}
    <div class="meta">${x.content ? "" : `<button class="secondary" data-read="${i}">Read page</button>`}<span>Published: ${esc(x.published || "Not provided")}</span><span>Retrieved: ${esc(x.retrieved)}</span>
    <span>${link("https://web.archive.org/web/*/" + x.url, "Archived copies")}</span>
    ${caseId ? `<button class="secondary" data-remove="${i}">Remove from case</button>` : ""}</div></article>`).join("")
    : "No results.";
  for (const id of ["export", "report", "saveBtn", "printBtn"]) $(id).disabled = !last.length;
  $("briefBtn").disabled = !aiReady || !last.length;
  $("tools").hidden = !last.length;
}
function clearBrief() { lastBrief = ""; $("brief").hidden = true; }

async function analyse() {
  lastAnalysis = lastComparison = null;
  $("insights").hidden = true;
  if (!last.length) return;
  const items = last;
  try {
    const [a, c] = await Promise.all([api("/api/analyze", "POST", {results: items}), api("/api/compare", "POST", {results: items})]);
    if (items !== last) return;
    lastAnalysis = a; lastComparison = c;
    $("analysis").innerHTML = `<b>Research pattern analysis</b><p class="muted">Recurring terms (frequency is not proof)</p>
      <div>${a.top_terms.map(t => `<span class="term">${esc(t.term)} <b>${t.count}</b></span>`).join("")}</div>
      <p class="muted">Source distribution</p><ul>${a.domains.map(d => `<li>${esc(d.domain)} — ${d.count}</li>`).join("")}</ul>
      <p class="muted">Publication timeline</p><ul>${a.timeline.map(t => `<li><b>${esc(t.date)}</b> · ${link(t.url, t.title || "Open source")}</li>`).join("") || "<li>No dates supplied.</li>"}</ul>`;
    $("comparison").innerHTML = `<b>Cross-source comparison</b>${c.candidate_pairs.slice(0, 5).map(p => `<p>${p.similarity_percent}% overlap<br>${link(p.left.url, p.left.title)}<br>${link(p.right.url, p.right.title)}</p>`).join("") || '<p class="muted">No cross-domain overlaps met the threshold.</p>'}
      <div class="warning">Similar wording is not corroboration.</div>`;
    $("insights").hidden = false;
  } catch (e) { $("warnings").insertAdjacentHTML("beforeend", `<div class="warning">Analysis unavailable: ${esc(e.message)}</div>`); }
}

function closeCase() { $("question").value = ""; $("answer").hidden = true; caseId = null; reviewed = []; $("casePanel").hidden = true; renderResults(); }

$("form").addEventListener("submit", async e => {
  e.preventDefault();
  const q = {person: $("person").value.trim(), topic: $("topic").value.trim(), date_filter: $("date").value, limit: Number($("limit").value), sources: checked()};
  if (!q.person && !q.topic) return alert("Enter a person, organisation or topic.");
  if (!q.sources.length) return alert("Choose at least one source.");
  $("submit").disabled = true; $("summary").textContent = "Searching…"; $("warnings").innerHTML = "";
  try {
    const j = await api("/api/search", "POST", q);
    last = j.results; lastQuery = q; $("filter").value = ""; clearBrief(); closeCase(); analyse(); saveHistory({...q, count: j.count, at: new Date().toISOString()});
    $("summary").textContent = `${j.count} result(s)`;
    $("warnings").innerHTML = j.warnings.map(w => `<div class="warning">${esc(w)}</div>`).join("") + `<div class="status">${esc(j.identity_notice)}</div>`;
  } catch (err) { $("summary").textContent = "Search error: " + err.message; }
  finally { $("submit").disabled = false; }
});

/* Deep research */
const pause = ms => new Promise(done => setTimeout(done, ms));
$("digBtn").addEventListener("click", async () => {
  const person = $("person").value.trim(), topic = $("topic").value.trim(), subject = person || topic;
  const languages = [...document.querySelectorAll('[name=lang]:checked')].map(x => x.value);
  if (subject.length < 2) return alert("Enter a name or topic first.");
  if (languages.length > 2) return alert("Choose up to two languages.");
  if (!confirm("Start deep research? It can take several minutes and uses your paid AI credit.")) return;
  const user = me;
  $("digBtn").disabled = true; $("summary").textContent = "Starting…"; $("warnings").innerHTML = "";
  try {
    const {id} = await api("/api/deep", "POST", {subject, focus: person ? topic : "", kind: $("kind").value, rounds: Number($("rounds").value), languages});
    let job, missed = 0;
    while (me === user) {
      await pause(2000);
      try { job = await api("/api/deep/" + id); missed = 0; }
      catch (e) { if (++missed > 4) throw e; continue; }
      $("summary").textContent = job.stage + "…";
      if (job.done) break;
    }
    if (me !== user) return;
    if (job.error) throw new Error(job.error);
    const j = job.result;
    last = j.results; lastQuery = {person, topic, date_filter: "any", limit: 20, sources: ["web", "news", "wikipedia"]};
    $("filter").value = ""; clearBrief(); closeCase(); analyse();
    lastBrief = j.brief;
    if (j.brief) { $("brief").hidden = false; $("brief").textContent = "AI report — check each [number] against its source.\n\n" + j.brief; }
    // Keep the report's numbering: show results in the order it cites them.
    $("sort").value = ""; renderResults();
    if (j.record) { graph = j.record; $("records").hidden = false; drawGraph(); }
    $("summary").textContent = `Done · ${last.length} sources. Save case to keep the report.`;
    $("warnings").innerHTML = j.warnings.map(w => `<div class="warning">${esc(w)}</div>`).join("") + (j.queries.length ? `<div class="status">Also searched: ${j.queries.map(esc).join(" · ")}</div>` : "");
  } catch (e) { $("summary").textContent = e.message; }
  finally { $("digBtn").disabled = false; }
});

/* Ask a saved case */
$("askBtn").addEventListener("click", async () => {
  const id = caseId, question = $("question").value.trim();
  if (question.length < 3) return;
  $("askBtn").disabled = true; $("answer").hidden = false; $("answer").textContent = "Reading the case…";
  try {
    const j = await api(`/api/cases/${id}/ask`, "POST", {question});
    if (id !== caseId) return;
    const cited = new Set([...j.answer.matchAll(/\[(\d+)\]/g)].map(m => Number(m[1])));
    $("answer").innerHTML = esc(j.answer) + [...cited].filter(n => j.sources[n - 1]).map(n => `\n[${n}] ${link(j.sources[n - 1].url, j.sources[n - 1].title)}`).join("");
  } catch (e) { $("answer").textContent = e.message; }
  finally { $("askBtn").disabled = false; }
});

/* Records and connections */
let graph = null;
function drawGraph() {
  const {centre, edges} = graph;
  const ids = [...new Set(edges.map(e => e.id))].filter(id => id !== centre.id);
  const short = s => s.length > 16 ? s.slice(0, 15) + "…" : s;
  const spots = ids.map((id, i) => {
    const angle = 2 * Math.PI * i / ids.length - Math.PI / 2, radius = ids.length > 10 && i % 2 ? 100 : 145;
    return {id, n: i + 1, x: 200 + radius * Math.cos(angle), y: 185 + radius * Math.sin(angle), name: edges.find(e => e.id === id).name};
  });
  const number = Object.fromEntries(spots.map(s => [s.id, s.n]));
  $("records").innerHTML = `<b>${esc(centre.name)}</b><p class="muted">${esc(centre.description)} · ${link(centre.url, "Source record")}</p>
    ${spots.length ? `<svg viewBox="0 0 400 375" role="img" aria-label="Connections of ${esc(centre.name)}">
      ${spots.map(s => `<line x1="200" y1="185" x2="${s.x}" y2="${s.y}"/>`).join("")}
      <circle class="mid" cx="200" cy="185" r="16"/><text x="200" y="213">${esc(short(centre.name))}</text>
      ${spots.map(s => `<circle data-node="${esc(s.id)}" cx="${s.x}" cy="${s.y}" r="11"><title>${esc(s.name)}</title></circle><text x="${s.x}" y="${s.y + 4}">${s.n}</text>`).join("")}
    </svg><p class="muted">Tap a circle or name to follow the connection.</p>` : '<p class="muted">No connections recorded.</p>'}
    ${edges.map(e => `<div class="case-row"><span>${number[e.id] || ""}. ${esc(e.name)}<br><small class="muted">${esc(e.relation)} · ${link(e.url, e.source)}</small></span><button class="secondary" data-node="${esc(e.id)}">Follow</button></div>`).join("")}
    <div class="warning">Records can be incomplete or out of date. A missing link does not mean there is none.</div>
    <div class="actions"><button class="secondary" id="addRecord">Add to results</button></div>`;
}
async function openNode(id) {
  const user = me;
  try {
    const j = await api("/api/graph", "POST", {id});
    if (me !== user) return;
    graph = j; drawGraph(); $("records").scrollIntoView({behavior: "smooth"});
  } catch (e) { alert(e.message); }
}
$("recordBtn").addEventListener("click", async () => {
  const query = $("recordQuery").value.trim();
  if (query.length < 2) return;
  const box = $("records"), user = me;
  $("recordBtn").disabled = true; box.hidden = false; box.textContent = "Searching records…";
  try {
    const j = await api("/api/records", "POST", {query});
    if (me !== user) return;
    const pick = (x, detail) => `<button class="secondary pick" data-node="${esc(x.id)}">${esc(x.name)}<br><small class="muted">${esc(detail)}</small></button>`;
    box.innerHTML = j.warnings.map(w => `<div class="warning">${esc(w)}</div>`).join("") +
      "<b>Wikidata</b>" + (j.entries.map(x => pick(x, x.description)).join("") || '<p class="muted">No match.</p>') +
      "<b>Company register (GLEIF)</b>" + (j.companies.map(x => pick(x, `${x.place} · ${x.status}`)).join("") || '<p class="muted">No match. Many companies have no LEI.</p>');
  } catch (e) { box.textContent = e.message; }
  finally { $("recordBtn").disabled = false; }
});
$("records").addEventListener("click", e => {
  const node = e.target.closest("[data-node]");
  if (node) return openNode(node.getAttribute("data-node"));
  if (e.target.id !== "addRecord" || !graph) return;
  const {centre, edges} = graph;
  if (last.some(x => x.url === centre.url)) return alert("Already in the results.");
  if (last.length >= 100) return alert("Results are full (100).");
  last = [...last, {source: centre.id.startsWith("wd:") ? "Wikidata" : "GLEIF", type: "Record", title: centre.name,
    excerpt: [centre.description, ...edges.map(x => `${x.relation}: ${x.name}`)].join("; ").slice(0, 3000),
    url: centre.url, published: "", retrieved: new Date().toISOString(), note: "Structured record; verify at source."}];
  clearBrief(); renderResults(); analyse();
  $("summary").textContent = caseId ? "Added. Press Save changes to keep it." : "Added to results.";
});

/* Places */
let found = [];
function showPlace(i) {
  const p = found[i], d = 0.02;
  const src = `https://www.openstreetmap.org/export/embed.html?bbox=${p.lon - d},${p.lat - d},${p.lon + d},${p.lat + d}&layer=mapnik&marker=${p.lat},${p.lon}`;
  $("places").innerHTML = `<iframe title="Map" referrerpolicy="origin" src="${esc(src)}"></iframe>
    <p>${link(`https://www.openstreetmap.org/?mlat=${p.lat}&mlon=${p.lon}#map=15/${p.lat}/${p.lon}`, "Open larger map")} · ${p.lat.toFixed(5)}, ${p.lon.toFixed(5)}</p>` +
    found.map((x, n) => `<button class="secondary" data-place="${n}">${n === i ? "● " : ""}${esc(x.name)}</button>`).join("") +
    '<p class="muted">Place data © OpenStreetMap contributors</p>';
}
$("placeBtn").addEventListener("click", async () => {
  const query = $("placeQuery").value.trim();
  if (query.length < 2) return;
  $("placeBtn").disabled = true; $("places").hidden = false; $("places").textContent = "Looking…";
  try {
    found = (await api("/api/places", "POST", {query})).places;
    if (found.length) showPlace(0); else $("places").textContent = "No town, business or landmark found. Home addresses are not shown.";
  } catch (e) { $("places").textContent = e.message; }
  finally { $("placeBtn").disabled = false; }
});
$("places").addEventListener("click", e => { if (e.target.dataset.place) showPlace(Number(e.target.dataset.place)); });

/* Photo: resized in the browser, which also strips location metadata */
$("photo").addEventListener("change", async () => {
  const file = $("photo").files[0];
  if (!file) return;
  if (!confirm("Send this photo to the Anthropic API to identify the object? This uses paid credit.")) { $("photo").value = ""; return; }
  $("summary").textContent = "Looking at the photo…";
  try {
    const bitmap = await createImageBitmap(file), scale = Math.min(1, 1280 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bitmap.width * scale); canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const j = await api("/api/identify", "POST", {image: canvas.toDataURL("image/jpeg", 0.8).split(",")[1]});
    $("person").value = ""; $("topic").value = j.query; $("kind").value = "product";
    $("summary").textContent = "Photo described. Press Search to look it up.";
    $("warnings").innerHTML = `<div class="status">${esc(j.description)}</div>`;
  } catch (e) { $("summary").textContent = e.message; }
  finally { $("photo").value = ""; }
});

/* History (this browser only) */
function getHistory() { try { return JSON.parse(localStorage.getItem(HISTORY_KEY)) || []; } catch { return []; } }
function saveHistory(item) {
  const key = x => JSON.stringify([x.person, x.topic, x.sources]);
  try { localStorage.setItem(HISTORY_KEY, JSON.stringify([item, ...getHistory().filter(x => key(x) !== key(item))].slice(0, 20))); } catch {}
}
$("historyBtn").addEventListener("click", () => {
  const box = $("history"), h = getHistory();
  box.hidden = !box.hidden;
  box.innerHTML = h.map((x, i) => `<div class="case-row"><span>${esc(x.person)} ${esc(x.topic)}<br><small>${esc(new Date(x.at).toLocaleString())}</small></span><button class="secondary" data-history="${i}">Run again</button></div>`).join("") || "No saved searches.";
});
$("history").addEventListener("click", e => {
  const x = getHistory()[e.target.dataset.history];
  if (!x) return;
  $("person").value = x.person; $("topic").value = x.topic; $("date").value = x.date_filter; $("limit").value = x.limit;
  document.querySelectorAll('[name=src]').forEach(b => b.checked = x.sources.includes(b.value));
  $("history").hidden = true; $("form").requestSubmit();
});

/* Cases (stored on the server) */
const caseBody = () => ({title: $("caseTitle").value.trim(), notes: $("caseNotes").value, results: last.map(({isNew, ...x}) => x), every_hours: Number($("every").value), reviewed});
const fail = e => alert(e.message);

async function listCases() {
  const rows = await api("/api/cases");
  $("cases").innerHTML = rows.map(c => `<div class="case-row"><span>${esc(c.title)}<br><small>${c.count} results${c.new ? ` · <b>${c.new} new</b>` : ""}${c.every_hours ? " · monitored" : ""} · ${esc(c.updated)}</small></span><button class="secondary" data-case="${c.id}">Open</button></div>`).join("") || "No saved cases yet. Run a search, then Save case.";
}
function showCase(id, title, notes, every = 0) { $("question").value = ""; $("answer").hidden = true; caseId = id; $("every").value = every; $("caseTitle").value = title; $("caseNotes").value = notes; $("casePanel").hidden = false; renderResults(); }

$("casesBtn").addEventListener("click", () => { $("cases").hidden = !$("cases").hidden; if (!$("cases").hidden) listCases().catch(fail); });
$("cases").addEventListener("click", async e => {
  if (!e.target.dataset.case) return;
  try {
    const c = await api("/api/cases/" + e.target.dataset.case);
    last = c.results; lastQuery = c.query; $("filter").value = ""; clearBrief(); $("cases").hidden = true; $("warnings").innerHTML = "";
    $("summary").textContent = `Saved case · ${last.length} result(s)`; addPending(c.pending); showCase(c.id, c.title, c.notes, c.every_hours); analyse();
    if (reviewed.length) $("summary").textContent = `${reviewed.length} new result(s). Press Save changes to keep them.`;
  } catch (err) { fail(err); }
});
$("saveBtn").addEventListener("click", async () => {
  if (caseId) return $("caseSave").click();
  const title = prompt("Case title", [lastQuery?.person, lastQuery?.topic].filter(Boolean).join(" · "));
  if (!title?.trim()) return;
  try { const {id} = await api("/api/cases", "POST", {title: title.trim(), results: last, query: lastQuery, notes: lastBrief.slice(0, 20000)}); showCase(id, title.trim(), lastBrief.slice(0, 20000)); } catch (e) { fail(e); }
});
$("caseSave").addEventListener("click", async () => {
  try { await api("/api/cases/" + caseId, "PUT", caseBody()); $("summary").textContent = "Case saved"; } catch (e) { fail(e); }
});
$("caseDelete").addEventListener("click", async () => {
  if (!confirm("Delete this case permanently?")) return;
  try { await api("/api/cases/" + caseId, "DELETE"); closeCase(); $("summary").textContent = "Case deleted"; } catch (e) { fail(e); }
});
$("caseClose").addEventListener("click", closeCase);
$("results").addEventListener("click", e => {
  if (e.target.dataset.remove === undefined) return;
  last = last.filter((_, i) => i !== Number(e.target.dataset.remove)); clearBrief(); renderResults(); analyse();
  $("summary").textContent = "Removed. Press Save changes to keep it.";
});

function addPending(pending) {
  const have = new Set(last.map(x => x.url));
  const add = pending.filter(x => !have.has(x.url)).slice(0, 100 - last.length).map(x => ({...x, isNew: true}));
  reviewed.push(...add.map(x => x.url));
  last = [...add, ...last];
  return add.length;
}
$("caseCheck").addEventListener("click", async () => {
  const id = caseId;
  $("caseCheck").disabled = true; $("summary").textContent = "Checking for new results…";
  try {
    const j = await api(`/api/cases/${id}/check`, "POST");
    if (id !== caseId) return;
    const added = addPending(j.pending);
    clearBrief(); renderResults(); analyse();
    $("warnings").innerHTML = j.warnings.map(w => `<div class="warning">${esc(w)}</div>`).join("");
    $("summary").textContent = added ? `${added} new. Press Save changes to keep them.` : "Nothing new.";
  } catch (e) { $("summary").textContent = e.message; }
  finally { $("caseCheck").disabled = false; }
});
$("results").addEventListener("click", async e => {
  const item = last[e.target.dataset.read];
  if (!item) return;
  e.target.disabled = true; e.target.textContent = "Reading…";
  try {
    item.content = (await api("/api/read", "POST", {url: item.url})).content;
    clearBrief(); renderResults(); analyse();
    if (caseId) $("summary").textContent = "Text added. Press Save changes to keep it.";
  } catch (err) { e.target.textContent = "Read page"; e.target.disabled = false; alert(err.message); }
});
$("filter").addEventListener("input", renderResults);
$("sort").addEventListener("change", renderResults);

$("briefBtn").addEventListener("click", async () => {
  const items = last.slice(0, 40);
  if (!confirm(`Send ${items.length} result(s) to the Anthropic API? This uses your paid credit.`)) return;
  const current = last;
  $("briefBtn").disabled = true; $("brief").hidden = false; $("brief").textContent = "Writing brief…";
  try {
    const {brief} = await api("/api/brief", "POST", {results: items});
    if (current !== last) return;
    lastBrief = brief;
    $("brief").textContent = "AI brief — check each [number] against its source.\n\n" + brief;
  } catch (e) { $("brief").textContent = e.message; }
  finally { $("briefBtn").disabled = !aiReady || !last.length; }
});
$("printBtn").addEventListener("click", () => { $("filter").value = ""; $("sort").value = ""; renderResults(); window.print(); });

/* Exports */
function download(name, text, type) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], {type})); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
// A leading =, +, -, @ would run as a formula in spreadsheet apps, so neutralise it.
const csvCell = v => { let s = String(v ?? ""); if (/^\s*[=+\-@]/.test(s)) s = "'" + s; return '"' + s.replace(/"/g, '""') + '"'; };
$("export").addEventListener("click", () => {
  const keys = ["source", "type", "title", "excerpt", "url", "published", "retrieved"];
  download("openintel-results.csv", "\ufeff" + [keys, ...last.map(x => keys.map(k => x[k]))].map(r => r.map(csvCell).join(",")).join("\r\n"), "text/csv");
});
$("report").addEventListener("click", () => download("openintel-report.json", JSON.stringify({
  product: "OPENINTEL", version: "1.1.0", created_at: new Date().toISOString(), query: lastQuery,
  case: caseId ? {title: $("caseTitle").value, notes: $("caseNotes").value} : null,
  results: last, ai_brief: lastBrief || null, pattern_analysis: lastAnalysis, cross_source_comparison: lastComparison,
  disclaimer: "Search leads and automated text patterns, not verified facts or identity confirmation."
}, null, 2), "application/json"));

signedIn().catch(signedOut);
