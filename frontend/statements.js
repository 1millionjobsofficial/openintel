"use strict";
document.querySelector("#stForm").addEventListener("submit", async e => {
  e.preventDefault();
  const $ = s => document.querySelector(s), btn = $("#stBtn"), out = $("#stOut");
  const node = (tag, text, cls) => Object.assign(document.createElement(tag), {textContent: text, className: cls || ""});
  btn.disabled = true;
  out.replaceChildren(node("p", "Searching and reading pages. This can take a few minutes.", "status"));
  try {
    const d = await api("/api/statements", "POST", {name: $("#stName").value, topic: $("#stTopic").value});
    out.replaceChildren(node("p", `${d.statements.length} statements found. ${d.read} of ${d.pages} pages read in full. Check each source before relying on it.`, "status"),
      ...d.warnings.map(w => node("p", w, "warning")));
    if (d.statements.length) {
      const save = node("button", "Save as case and check daily", "secondary");
      save.type = "button";
      save.onclick = async () => {
        save.disabled = true;
        const byUrl = new Map();
        for (const s of d.statements) {
          const line = `${s.date || "Undated"}: ${s.quote ? `“${s.quote}” ` : ""}${s.summary}`;
          const row = byUrl.get(s.url) || {url: s.url, title: s.title, source: "Statement Finder", excerpt: ""};
          row.excerpt = `${row.excerpt} ${line}`.trim();
          byUrl.set(s.url, row);
        }
        const person = $("#stName").value, topic = $("#stTopic").value;
        try {
          await api("/api/cases", "POST", {title: `${person}: ${topic}`.slice(0, 160), results: [...byUrl.values()],
            query: {person, topic, sources: ["web", "news", "youtube"]}, every_hours: 24});
          save.textContent = "Saved. Open it under Cases.";
        } catch (err) {
          save.disabled = false;
          out.prepend(node("p", err.message, "warning"));
        }
      };
      out.append(save);
      const download = node("button", "Download timeline (CSV)", "secondary");
      download.type = "button";
      download.onclick = () => {
        // The leading apostrophe stops spreadsheets running page text as a formula.
        const cell = v => `"${String(v).replace(/^([=+\-@])/, "'$1").replaceAll('"', '""')}"`;
        const rows = [["Date", "Quote", "Summary", "Source", "Link"],
          ...d.statements.map(s => [s.date, s.quote, s.summary, s.title, s.url])];
        const csv = "\ufeff" + rows.map(r => r.map(cell).join(",")).join("\r\n");
        const link = Object.assign(document.createElement("a"), {
          href: URL.createObjectURL(new Blob([csv], {type: "text/csv"})), download: "statements.csv"});
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 1000);
      };
      out.append(download);
    }
    for (const c of d.conflicts) {
      const card = node("article", "", "result");
      card.append(node("h3", "Possible change of position"), node("p", c.why));
      for (const s of [c.earlier, c.later]) {
        const link = node("a", s.title || s.url);
        Object.assign(link, {href: s.url, target: "_blank", rel: "noopener noreferrer"});
        card.append(node("p", `${s.date || "Date not shown"}: “${s.quote}”`), link);
      }
      out.append(card);
    }
    for (const s of d.statements) {
      const card = node("article", "", "result");
      card.append(node("h3", s.date || "Date not shown"));
      if (s.quote) card.append(node("blockquote", `“${s.quote}”`));
      card.append(node("p", (s.quote ? "" : "Reported, no verified quote: ") + s.summary));
      const link = node("a", s.title || s.url);
      Object.assign(link, {href: s.url, target: "_blank", rel: "noopener noreferrer"});
      card.append(link);
      if (!s.full_page) card.append(node("p", "Only the search excerpt could be read.", "muted"));
      out.append(card);
    }
  } catch (err) {
    out.replaceChildren(node("p", err.message, "warning"));
  } finally {
    btn.disabled = false;
  }
});
