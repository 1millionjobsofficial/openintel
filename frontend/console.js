"use strict";
const $ = id => document.getElementById(id);
const el = (tag, text = "") => Object.assign(document.createElement(tag), {textContent: text});
const TABS = ["Smart search", "Sources", "Statements", "Connections", "Deep research", "Company check", "Document", "Claims and studies", "Places", "Verify claim", "Project"];
const state = Object.fromEntries(TABS.map(t => [t, {cols: [], rows: [], report: "", note: "Enter a subject and select Run."}]));
let tab = TABS[0];

async function api(path, body) {
  const r = await fetch(path, body ? {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(body)} : {});
  const data = await r.json().catch(() => ({}));
  if (r.status === 401) show(false);
  if (!r.ok) throw new Error(typeof data.detail === "string" ? data.detail : `Request failed (${r.status})`);
  return data;
}
function show(signedIn) {
  $("app").hidden = !signedIn;
  $("login").hidden = signedIn;
  if (signedIn) loadProjects().catch(() => {});
}

function visible() {
  const q = $("filter").value.toLowerCase();
  return state[tab].rows.filter(r => r.cells.join(" ").toLowerCase().includes(q));
}
function draw() {
  const s = state[tab], head = el("tr"), body = [];
  s.cols.forEach((c, i) => {
    const th = el("th", c);
    th.onclick = () => { s.rows.sort((a, b) => String(a.cells[i]).localeCompare(String(b.cells[i]))); draw(); };
    head.append(th);
  });
  if (s.cols.length) head.append(el("th", "Source link"));
  for (const r of visible()) {
    const tr = el("tr"), cell = el("td");
    tr.append(...r.cells.map(c => el("td", c)));
    if (/^https?:\/\//.test(r.url)) cell.append(Object.assign(el("a", "Open"), {href: r.url, target: "_blank", rel: "noopener noreferrer"}));
    tr.append(cell);
    body.push(tr);
  }
  $("head").replaceChildren(head);
  $("body").replaceChildren(...body);
  $("status").textContent = s.note;
  $("report").textContent = s.report;
  [...$("tabs").children].forEach(b => b.className = b.textContent === tab ? "on" : "");
}

// A government address is labelled official; otherwise the search source's own type is shown.
function sourceKind(x) {
  try {
    if (/(^|\.)(gov|gob|gouv)(\.[a-z]{2})?$/.test(new URL(x.url).hostname)) return "Government site";
  } catch { /* keep the source type */ }
  return x.type || "";
}
const sourceTable = rows => ({cols: ["Published", "Title", "Source", "Excerpt", "Kind"],
  rows: rows.map(x => ({url: x.url, cells: [x.published || "", x.title, x.source, (x.excerpt || "").slice(0, 300), sourceKind(x)]}))});

async function loadProjects(selected = $("project").value) {
  const list = await api("/api/cases");
  $("project").replaceChildren(new Option("New project", ""), ...list.map(c => new Option(c.title, c.id)));
  $("project").value = String(selected);
}
function projectTable(p) {
  return {cols: ["No.", "Title", "Found with", "Detail"], name: p.title,
    rows: p.results.map((x, i) => ({url: x.url, cells: [String(i + 1).padStart(3, "0"), x.title, x.source, (x.excerpt || "").slice(0, 400)]}))};
}
async function openProject() {
  const id = $("project").value;
  const p = id && await api(`/api/cases/${id}`);
  state.Project = p ? {...projectTable(p), report: "", note: `${p.results.length} of 100 sources. Type a question above and select Run (AI, paid).`}
    : {cols: [], rows: [], report: "", note: "Add rows from any tab, or choose a saved project."};
  draw();
}

const RUN = {
  async "Verify claim"(claim) {
    const d = await api("/api/verify", {claim});
    return {cols: ["Stance", "Quote on page", "Title"], name: claim,
      rows: d.evidence.map(e => ({url: e.url, cells: [e.stance, e.quote, e.title]})),
      report: `${d.verdict}\n${d.explanation}`, note: ["AI assessment. Check the sources.", ...d.warnings].join(" ")};
  },
  async "Project"(question) {
    const id = $("project").value;
    if (!id) throw new Error("Choose a project first.");
    const d = await api(`/api/cases/${id}/ask`, {question});
    const sources = d.sources.map((s, i) => `[${i + 1}] ${s.title} - ${s.url}`).join("\n");
    return {...state.Project, report: `${question}\n\n${d.answer}\n\nSources\n${sources}`, note: "Check each citation against its source."};
  },
  async "Company check"(name) {
    // Only names found in the company register are searched.
    const found = await api("/api/records", {query: name});
    const company = found.companies[0];
    if (!company) return {cols: [], rows: [], note: ["No registered company found. Smaller firms may be missing; try the official business register.", ...found.warnings].join(" ")};
    const d = await api("/api/search", {person: company.name, topic: "", limit: 20, sources: ["web", "news", "wikipedia"]});
    const legal = await api("/api/search", {person: company.name, topic: "court lawsuit judgment fraud", limit: 15, sources: ["web", "news"]});
    const table = sourceTable([
      ...found.companies.map(c => ({url: c.url, title: c.name, source: "GLEIF register", type: "Company register", excerpt: c.description || ""})),
      ...d.results, ...legal.results]);
    return {...table, note: [`Checked: ${company.name}. Confirm this is the company you mean. A mention of a dispute is not a finding.`,
      ...found.warnings, ...d.warnings, ...legal.warnings].join(" ")};
  },
  async "Document"(url) {
    const d = await api("/api/read", {url});
    const parts = d.content.split("\n").filter(p => p.trim());
    return {cols: ["No.", "Passage"], rows: parts.map((p, i) => ({url, cells: [String(i + 1).padStart(4, "0"), p]})),
      note: `${parts.length} passages. Long documents are cut off; check the original. Use the filter to find words.`};
  },
  async "Claims and studies"(name, focus) {
    const d = await api("/api/search", {person: name, topic: focus, limit: 20, sources: ["factchecks", "openalex", "academic"]});
    return {...sourceTable(d.results), note: [`${d.count} results.`, ...d.warnings].join(" ")};
  },
  async "Places"(query) {
    const d = await api("/api/places", {query});
    return {cols: ["Place", "Kind", "Latitude", "Longitude"],
      rows: d.places.map(x => ({url: `https://www.openstreetmap.org/?mlat=${x.lat}&mlon=${x.lon}`,
        cells: [x.name, x.kind, String(x.lat), String(x.lon)]})),
      note: `${d.places.length} places. Map data © OpenStreetMap contributors.`};
  },
  async "Smart search"(name, focus) {
    const d = await api("/api/smart", {subject: name, focus});
    return {...sourceTable(d.results), report: d.queries.length ? `Also searched: ${d.queries.join("; ")}` : "",
      note: [`${d.results.length} results. Name matches are leads, not proof.`, ...d.warnings].join(" ")};
  },
  async "Sources"(name, focus) {
    const d = await api("/api/search", {person: name, topic: focus, limit: 20, sources: ["web", "news", "wikipedia", "youtube", "academic"]});
    return {...sourceTable(d.results), note: [`${d.count} results. Name matches are leads, not proof.`, ...d.warnings].join(" ")};
  },
  async "Statements"(name, focus) {
    const d = await api("/api/statements", {name, topic: focus});
    return {cols: ["Date", "Verified quote", "Summary", "Source"],
      rows: d.statements.map(x => ({url: x.url, cells: [x.date, x.quote, x.summary, x.title]})),
      report: d.conflicts.map(c => `Possible change: ${c.why}\n  ${c.earlier.date}: “${c.earlier.quote}”\n  ${c.later.date}: “${c.later.quote}”`).join("\n\n"),
      note: [`${d.statements.length} statements. ${d.read} of ${d.pages} pages read.`, ...d.warnings].join(" ")};
  },
  async "Connections"(name) {
    const found = await api("/api/records", {query: name});
    const rows = [...found.entries, ...found.companies];
    return {cols: ["Name", "Relationship", "Detail"],
      rows: rows.map(x => ({url: x.url, id: x.id, cells: [x.name, "Name match", x.description || ""]})),
      note: ["Select a name to load its connections.", ...found.warnings].join(" ")};
  },
  async "Deep research"(name, focus) {
    const {id} = await api("/api/deep", {subject: name, focus, kind: $("kind").value});
    for (;;) {
      await new Promise(done => setTimeout(done, 3000));
      const job = await api(`/api/deep/${id}`);
      if (job.error) throw new Error(job.error);
      if (job.done) return {...sourceTable(job.result.results), report: job.result.brief, note: job.result.warnings.join(" ")};
      $("status").textContent = job.stage;
    }
  }
};

$("body").onclick = async e => {
  const tr = e.target.closest("tr");
  const row = tr && visible()[tr.sectionRowIndex];
  if (tab !== "Connections" || !row || !row.id || e.target.closest("a")) return;
  const s = state.Connections;
  try {
    const g = await api("/api/graph", {id: row.id});
    s.rows = g.edges.map(x => ({url: x.url, id: x.id, cells: [x.name, x.relation, x.source]}));
    s.note = `${g.edges.length} connections for ${g.centre.name}.`;
  } catch (err) { s.note = err.message; }
  draw();
};

$("query").onsubmit = async e => {
  e.preventDefault();
  const name = $("subject").value.trim(), focus = $("focus").value.trim(), target = tab;
  if (target === "Statements" && focus.length < 2) { $("status").textContent = "Enter a topic for statements."; return; }
  $("run").disabled = true;
  $("status").textContent = "Working. This can take a few minutes.";
  try {
    state[target] = {report: "", name, focus, ...await RUN[target](name, focus)};
  } catch (err) {
    state[target].note = err.message;
  }
  $("run").disabled = false;
  draw();
};

$("filter").oninput = draw;
$("analyse").onclick = () => {
  $("subject").value = "Where do the sources agree, where do they conflict, what is missing, and what should be checked next?";
  $("query").requestSubmit();
};
$("csv").onclick = () => {
  const cell = v => `"${String(v ?? "").replace(/^([=+\-@])/, "'$1").replaceAll('"', '""')}"`;
  const lines = [[...state[tab].cols, "Link"], ...visible().map(r => [...r.cells, r.url])];
  const a = Object.assign(el("a"), {download: "openintel.csv",
    href: URL.createObjectURL(new Blob(["\ufeff" + lines.map(l => l.map(cell).join(",")).join("\r\n")], {type: "text/csv"}))});
  a.click();
};
$("save").onclick = async () => {
  const s = state[tab], rows = visible();
  if (!rows.length || tab === "Project") return;
  const at = s.cols.findIndex(c => ["Title", "Name", "Place"].includes(c));
  try {
    const id = $("project").value;
    const old = id && await api(`/api/cases/${id}`);
    const byUrl = new Map((old ? old.results : []).map(x => [x.url, x]));
    for (const r of rows) {
      const text = r.cells.join(" | "), had = byUrl.get(r.url);
      const item = had || {url: r.url, title: at >= 0 ? r.cells[at] : `${tab}: ${s.name}`, source: tab, excerpt: "", content: ""};
      if (!item.excerpt.includes(text)) {
        item.excerpt = `${item.excerpt} ${text}`.trim().slice(0, 3000);
        if (item.content || tab === "Document") item.content = `${item.content || ""} ${text}`.trim().slice(0, 8000);
      }
      byUrl.set(r.url, item);
    }
    if (byUrl.size > 100) throw new Error("A project holds 100 sources. Filter the rows or start a new project.");
    const body = {title: old ? old.title : `${s.name}`.slice(0, 160), notes: old ? old.notes : s.report.slice(0, 20000),
      results: [...byUrl.values()], every_hours: old ? old.every_hours : 0};
    let saved = id;
    if (id) {
      const r = await fetch(`/api/cases/${id}`, {method: "PUT", headers: {"Content-Type": "application/json"}, body: JSON.stringify(body)});
      if (!r.ok) throw new Error("The project could not be saved.");
    } else saved = (await api("/api/cases", body)).id;
    await loadProjects(saved);
    $("status").textContent = `Project now has ${byUrl.size} sources.`;
  } catch (err) { $("status").textContent = err.message; }
};
$("project").onchange = () => openProject().catch(err => $("status").textContent = err.message);
$("download").onclick = () => {
  const s = state[tab];
  if (!s.rows.length) return;
  const text = [s.name, s.report, "Collected sources", ...visible().map((r, i) => `${i + 1}. ${r.cells.join(" | ")}\n${r.url}`)].join("\n\n");
  Object.assign(el("a"), {download: "openintel-report.txt",
    href: URL.createObjectURL(new Blob([text], {type: "text/plain"}))}).click();
};

for (const t of TABS) {
  const b = Object.assign(el("button", t), {type: "button", onclick: () => {
    tab = t;
    $("subject").maxLength = t === "Document" ? 2000 : ["Project", "Verify claim"].includes(t) ? 500 : 120;
    $("analyse").hidden = t !== "Project";
    $("subject").placeholder = t === "Document" ? "Paste the address of a public web page or PDF"
      : t === "Company check" ? "Registered company name" : t === "Project" ? "Ask a question about this project" : t === "Verify claim" ? "Type the claim to check" : t === "Places" ? "Town, business or landmark" : "Organisation, public figure or topic";
    if (t === "Project") openProject().catch(err => $("status").textContent = err.message);
    else draw();
  }});
  $("tabs").append(b);
}
$("login").onsubmit = async e => {
  e.preventDefault();
  try {
    await api("/api/login", {username: $("user").value, password: $("pass").value});
    show(true);
  } catch (err) { alert(err.message); }
};
draw();
api("/api/me").then(() => show(true), () => show(false));
