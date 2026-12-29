// DMARC aggregate report parser. Runs in the browser and in Node (no DOM needed).
// Files are parsed locally; nothing is uploaded.

class ReportError extends Error {}

const MAX_XML_CHARS = 40 * 1024 * 1024;
const MAX_DEPTH = 64;

function decodeEntities(s) {
  if (s.indexOf("&") === -1) return s;
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (m, e) => {
    if (e[0] === "#") {
      const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return m;
      try { return String.fromCodePoint(code); } catch { return m; }
    }
    return { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }[e] ?? m;
  });
}

// Minimal XML parser: elements, attributes, text, comments, CDATA, processing instructions, DOCTYPE (ignored).
function parseXml(input) {
  let s = String(input);
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
  if (s.length > MAX_XML_CHARS) throw new ReportError("The XML file is too large to read in the browser.");
  const root = { name: "#document", children: [], text: "" };
  const stack = [root];
  let i = 0;
  const n = s.length;
  const top = () => stack[stack.length - 1];
  while (i < n) {
    const lt = s.indexOf("<", i);
    if (lt === -1) { top().text += decodeEntities(s.slice(i)); break; }
    if (lt > i) top().text += decodeEntities(s.slice(i, lt));
    if (s.startsWith("<!--", lt)) {
      const end = s.indexOf("-->", lt + 4);
      if (end === -1) throw new ReportError("The XML has an unclosed comment.");
      i = end + 3; continue;
    }
    if (s.startsWith("<![CDATA[", lt)) {
      const end = s.indexOf("]]>", lt + 9);
      if (end === -1) throw new ReportError("The XML has an unclosed CDATA section.");
      top().text += s.slice(lt + 9, end);
      i = end + 3; continue;
    }
    if (s.startsWith("<?", lt)) {
      const end = s.indexOf("?>", lt + 2);
      if (end === -1) throw new ReportError("The XML has an unclosed processing instruction.");
      i = end + 2; continue;
    }
    if (s.startsWith("<!", lt)) {
      // DOCTYPE, possibly with an internal subset. Skip it; entities are never resolved.
      let j = lt + 2, depth = 0;
      while (j < n) {
        const c = s[j];
        if (c === "[") depth++;
        else if (c === "]") depth--;
        else if (c === ">" && depth <= 0) break;
        j++;
      }
      if (j >= n) throw new ReportError("The XML has an unclosed declaration.");
      i = j + 1; continue;
    }
    if (s.startsWith("</", lt)) {
      const end = s.indexOf(">", lt + 2);
      if (end === -1) throw new ReportError("The XML has an unclosed closing tag.");
      const name = s.slice(lt + 2, end).trim();
      if (stack.length === 1) throw new ReportError("The XML has an unexpected closing tag </" + name + ">.");
      const el = stack.pop();
      if (el.name !== name) throw new ReportError("The XML closes <" + el.name + "> with </" + name + ">.");
      i = end + 1; continue;
    }
    // Opening tag
    let j = lt + 1;
    let quote = null;
    while (j < n) {
      const c = s[j];
      if (quote) { if (c === quote) quote = null; }
      else if (c === '"' || c === "'") quote = c;
      else if (c === ">") break;
      j++;
    }
    if (j >= n) throw new ReportError("The XML has an unclosed tag.");
    let inner = s.slice(lt + 1, j);
    const selfClosing = inner.endsWith("/");
    if (selfClosing) inner = inner.slice(0, -1);
    const nameMatch = /^\s*([^\s/>]+)/.exec(inner);
    if (!nameMatch) throw new ReportError("The XML has an invalid tag.");
    const el = { name: nameMatch[1], children: [], text: "" };
    top().children.push(el);
    if (!selfClosing) {
      stack.push(el);
      if (stack.length > MAX_DEPTH) throw new ReportError("The XML is nested too deeply.");
    }
    i = j + 1;
  }
  if (stack.length !== 1) throw new ReportError("The XML ends before <" + top().name + "> is closed.");
  return root;
}

const local = (name) => { const k = name.indexOf(":"); return (k === -1 ? name : name.slice(k + 1)).toLowerCase(); };
function kids(el, name) { return el ? el.children.filter((c) => local(c.name) === name) : []; }
function kid(el, name) { return kids(el, name)[0] || null; }
function txt(el, name) { const k = kid(el, name); return k ? k.text.trim() : ""; }
function findAll(el, name, out = []) {
  for (const c of el.children) { if (local(c.name) === name) out.push(c); findAll(c, name, out); }
  return out;
}

function toInt(v) { const x = parseInt(String(v).trim(), 10); return Number.isFinite(x) ? x : null; }
function isoDate(sec) { return sec == null ? "" : new Date(sec * 1000).toISOString().slice(0, 10); }

function parseAggregateXml(xml, fileName = "") {
  let doc;
  try {
    doc = parseXml(xml);
  } catch (e) {
    // Tolerate junk around the report, such as a stray schema declaration before <feedback>.
    const start = xml.search(/<\s*(?:[\w.-]+:)?feedback[\s>]/i);
    const endMatch = /<\/\s*(?:[\w.-]+:)?feedback\s*>/gi;
    let end = -1, mm;
    while ((mm = endMatch.exec(xml))) end = mm.index + mm[0].length;
    if (start === -1 || end <= start) throw e;
    doc = parseXml(xml.slice(start, end));
  }
  let feedback = doc.children.find((c) => local(c.name) === "feedback");
  if (!feedback) {
    // Some reporters wrap the report; look one level down.
    for (const c of doc.children) { const f = c.children.find((k) => local(k.name) === "feedback"); if (f) { feedback = f; break; } }
  }
  if (!feedback) throw new ReportError("This is not a DMARC aggregate report: no <feedback> element was found.");
  const meta = kid(feedback, "report_metadata");
  const pol = kid(feedback, "policy_published");
  const range = kid(meta, "date_range");
  const begin = toInt(txt(range, "begin"));
  const end = toInt(txt(range, "end"));
  const report = {
    fileName,
    org: txt(meta, "org_name") || "Unknown reporter",
    reportId: txt(meta, "report_id"),
    begin, end,
    beginDate: isoDate(begin), endDate: isoDate(end),
    domain: txt(pol, "domain").toLowerCase(),
    policy: txt(pol, "p").toLowerCase(),
    subdomainPolicy: txt(pol, "sp").toLowerCase(),
    pct: txt(pol, "pct"),
    adkim: txt(pol, "adkim").toLowerCase(),
    aspf: txt(pol, "aspf").toLowerCase(),
    records: [],
  };
  for (const rec of kids(feedback, "record")) {
    const row = kid(rec, "row");
    const pe = kid(row, "policy_evaluated");
    const ids = kid(rec, "identifiers");
    const ar = kid(rec, "auth_results");
    const count = toInt(txt(row, "count"));
    const reasons = kids(pe, "reason").map((r) => txt(r, "type").toLowerCase()).filter(Boolean);
    const dkim = kids(ar, "dkim").map((d) => ({ domain: txt(d, "domain").toLowerCase(), selector: txt(d, "selector"), result: txt(d, "result").toLowerCase() }));
    const spf = kids(ar, "spf").map((d) => ({ domain: txt(d, "domain").toLowerCase(), scope: txt(d, "scope").toLowerCase(), result: txt(d, "result").toLowerCase() }));
    report.records.push({
      sourceIp: txt(row, "source_ip"),
      count: count == null || count < 0 ? 0 : count,
      disposition: txt(pe, "disposition").toLowerCase(),
      dkimAligned: txt(pe, "dkim").toLowerCase() === "pass",
      spfAligned: txt(pe, "spf").toLowerCase() === "pass",
      reasons,
      headerFrom: txt(ids, "header_from").toLowerCase(),
      envelopeFrom: txt(ids, "envelope_from").toLowerCase(),
      dkim, spf,
    });
  }
  return report;
}

function recordPasses(r) { return r.dkimAligned || r.spfAligned; }

function summarize(reports) {
  const totals = { messages: 0, pass: 0, fail: 0, dkimAligned: 0, spfAligned: 0, quarantined: 0, rejected: 0, forwarded: 0 };
  const sources = new Map();
  const domains = new Map();
  const reporters = new Map();
  let minBegin = null, maxEnd = null;
  for (const rep of reports) {
    if (rep.begin != null) minBegin = minBegin == null ? rep.begin : Math.min(minBegin, rep.begin);
    if (rep.end != null) maxEnd = maxEnd == null ? rep.end : Math.max(maxEnd, rep.end);
    reporters.set(rep.org, (reporters.get(rep.org) || 0) + 1);
    const dk = rep.domain || "(unknown domain)";
    if (!domains.has(dk)) domains.set(dk, { domain: dk, messages: 0, pass: 0, fail: 0, policies: new Set(), reports: 0 });
    const dd = domains.get(dk);
    dd.reports++;
    if (rep.policy) dd.policies.add(rep.policy);
    for (const r of rep.records) {
      const pass = recordPasses(r);
      totals.messages += r.count;
      if (pass) totals.pass += r.count; else totals.fail += r.count;
      if (r.dkimAligned) totals.dkimAligned += r.count;
      if (r.spfAligned) totals.spfAligned += r.count;
      if (!pass && r.disposition === "quarantine") totals.quarantined += r.count;
      if (!pass && r.disposition === "reject") totals.rejected += r.count;
      if (r.reasons.includes("forwarded")) totals.forwarded += r.count;
      dd.messages += r.count;
      if (pass) dd.pass += r.count; else dd.fail += r.count;
      const key = r.sourceIp + "|" + dk;
      if (!sources.has(key)) sources.set(key, { sourceIp: r.sourceIp, domain: dk, messages: 0, pass: 0, fail: 0, dkimAligned: 0, spfAligned: 0, dispositions: new Set(), reasons: new Set(), headerFrom: new Set(), envelopeFrom: new Set(), dkimDomains: new Set(), spfDomains: new Set(), reporters: new Set() });
      const s = sources.get(key);
      s.messages += r.count;
      if (pass) s.pass += r.count; else s.fail += r.count;
      if (r.dkimAligned) s.dkimAligned += r.count;
      if (r.spfAligned) s.spfAligned += r.count;
      if (r.disposition) s.dispositions.add(r.disposition);
      for (const x of r.reasons) s.reasons.add(x);
      if (r.headerFrom) s.headerFrom.add(r.headerFrom);
      if (r.envelopeFrom) s.envelopeFrom.add(r.envelopeFrom);
      for (const d of r.dkim) d.domain && s.dkimDomains.add(d.domain + (d.result ? " (" + d.result + ")" : ""));
      for (const d of r.spf) d.domain && s.spfDomains.add(d.domain + (d.result ? " (" + d.result + ")" : ""));
      s.reporters.add(rep.org);
    }
  }
  const list = [...sources.values()].map((s) => ({
    ...s,
    dispositions: [...s.dispositions], reasons: [...s.reasons], headerFrom: [...s.headerFrom], envelopeFrom: [...s.envelopeFrom],
    dkimDomains: [...s.dkimDomains], spfDomains: [...s.spfDomains], reporters: [...s.reporters],
    status: s.fail === 0 ? "pass" : s.pass === 0 ? "fail" : "mixed",
  })).sort((a, b) => b.fail - a.fail || b.messages - a.messages || a.sourceIp.localeCompare(b.sourceIp));
  return {
    totals,
    passRate: totals.messages ? totals.pass / totals.messages : null,
    sources: list,
    failingSources: list.filter((s) => s.fail > 0),
    domains: [...domains.values()].map((d) => ({ ...d, policies: [...d.policies] })).sort((a, b) => b.messages - a.messages),
    reporters: [...reporters.entries()].map(([org, reports]) => ({ org, reports })).sort((a, b) => b.reports - a.reports),
    reportCount: reports.length,
    period: { begin: isoDate(minBegin), end: isoDate(maxEnd) },
  };
}

function csvCell(v) {
  let s = Array.isArray(v) ? v.join("; ") : String(v ?? "");
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function sourcesToCsv(summary) {
  const head = ["source_ip", "domain", "messages", "dmarc_pass", "dmarc_fail", "dkim_aligned", "spf_aligned", "dispositions", "override_reasons", "header_from", "envelope_from", "dkim_domains", "spf_domains", "reporters"];
  const rows = summary.sources.map((s) => [s.sourceIp, s.domain, s.messages, s.pass, s.fail, s.dkimAligned, s.spfAligned, s.dispositions, s.reasons, s.headerFrom, s.envelopeFrom, s.dkimDomains, s.spfDomains, s.reporters]);
  return [head, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

// Turns uploaded files (.xml, .xml.gz, .gz, .zip, .eml) into XML strings. Everything runs locally.

const MAX_INPUT_BYTES = 25 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 60 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 200;

const latin1 = (bytes) => { let s = ""; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000)); return s; };

async function inflate(bytes, format) {
  if (typeof DecompressionStream === "undefined") throw new ReportError("This browser cannot decompress files. Try a current version of Chrome, Edge, Firefox or Safari.");
  const ds = new DecompressionStream(format);
  const stream = new Blob([bytes]).stream().pipeThrough(ds);
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      let done, value;
      try {
        ({ done, value } = await reader.read());
      } catch (e) {
        // Some reporters append trailing bytes (e.g. CRLF) after the gzip member. Keep what was decoded.
        if (total > 0 && /trailing junk/i.test(String(e && e.message))) break;
        throw e;
      }
      if (done) break;
      total += value.byteLength;
      if (total > MAX_OUTPUT_BYTES) { try { await reader.cancel(); } catch {} throw new ReportError("The decompressed report is too large."); }
      chunks.push(value);
    }
  } catch (e) {
    if (e instanceof ReportError) throw e;
    throw new ReportError("The compressed file could not be decompressed. It may be damaged.");
  }
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.byteLength; }
  return out;
}

function decodeXmlBytes(bytes) {
  let text;
  if (bytes[0] === 0xff && bytes[1] === 0xfe) text = new TextDecoder("utf-16le").decode(bytes.subarray(2));
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) text = new TextDecoder("utf-16be").decode(bytes.subarray(2));
  else text = new TextDecoder("utf-8").decode(bytes);
  const m = /<\?xml[^>]*encoding\s*=\s*["']([^"']+)["']/i.exec(text.slice(0, 200));
  if (m && !/^utf-?8$/i.test(m[1])) {
    try { text = new TextDecoder(m[1]).decode(bytes); } catch { text = new TextDecoder("windows-1252").decode(bytes); }
  }
  return text;
}

const isGzip = (b) => b.length > 2 && b[0] === 0x1f && b[1] === 0x8b;
const isZip = (b) => b.length > 4 && b[0] === 0x50 && b[1] === 0x4b && (b[2] === 0x03 || b[2] === 0x05 || b[2] === 0x07);

async function unzip(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Find End Of Central Directory
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 65535); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd === -1) throw new ReportError("The ZIP file is damaged (no directory found).");
  const count = dv.getUint16(eocd + 10, true);
  let off = dv.getUint32(eocd + 16, true);
  if (count > MAX_ZIP_ENTRIES) throw new ReportError("The ZIP file contains too many files.");
  const out = [];
  for (let k = 0; k < count; k++) {
    if (off + 46 > bytes.length || dv.getUint32(off, true) !== 0x02014b50) throw new ReportError("The ZIP directory is damaged.");
    const flags = dv.getUint16(off + 8, true);
    const method = dv.getUint16(off + 10, true);
    const csize = dv.getUint32(off + 20, true);
    const usize = dv.getUint32(off + 24, true);
    const nameLen = dv.getUint16(off + 28, true);
    const extraLen = dv.getUint16(off + 30, true);
    const commentLen = dv.getUint16(off + 32, true);
    const localOff = dv.getUint32(off + 42, true);
    const name = new TextDecoder(flags & 0x800 ? "utf-8" : "utf-8").decode(bytes.subarray(off + 46, off + 46 + nameLen));
    off += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith("/")) continue;
    if (flags & 0x1) throw new ReportError("Encrypted ZIP files are not supported.");
    if (usize > MAX_OUTPUT_BYTES) throw new ReportError("A file inside the ZIP is too large.");
    if (localOff + 30 > bytes.length || dv.getUint32(localOff, true) !== 0x04034b50) throw new ReportError("The ZIP file is damaged.");
    const lNameLen = dv.getUint16(localOff + 26, true);
    const lExtraLen = dv.getUint16(localOff + 28, true);
    const start = localOff + 30 + lNameLen + lExtraLen;
    const data = bytes.subarray(start, start + csize);
    let content;
    if (method === 0) content = data;
    else if (method === 8) content = await inflate(data, "deflate-raw");
    else throw new ReportError("The ZIP uses an unsupported compression method (" + method + ").");
    out.push({ name, bytes: content });
  }
  return out;
}

function b64ToBytes(s) {
  const clean = s.replace(/[^A-Za-z0-9+/=]/g, "");
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function qpDecode(s) {
  const t = s.replace(/=\r?\n/g, "");
  const bytes = [];
  for (let i = 0; i < t.length; i++) {
    if (t[i] === "=" && /^[0-9A-Fa-f]{2}$/.test(t.slice(i + 1, i + 3))) { bytes.push(parseInt(t.slice(i + 1, i + 3), 16)); i += 2; }
    else bytes.push(t.charCodeAt(i) & 0xff);
  }
  return new Uint8Array(bytes);
}

function parseHeaders(block) {
  const headers = {};
  const unfolded = block.replace(/\r?\n[ \t]+/g, " ");
  for (const line of unfolded.split(/\r?\n/)) {
    const k = line.indexOf(":");
    if (k > 0) headers[line.slice(0, k).trim().toLowerCase()] = line.slice(k + 1).trim();
  }
  return headers;
}

async function fromEmail(bytes, fileName, depth, results) {
  if (depth > 4) return;
  const raw = latin1(bytes);
  const sep = /\r?\n\r?\n/.exec(raw);
  const headerBlock = sep ? raw.slice(0, sep.index) : raw;
  const body = sep ? raw.slice(sep.index + sep[0].length) : "";
  const headers = parseHeaders(headerBlock);
  const ct = headers["content-type"] || "text/plain";
  const boundaryMatch = /boundary\s*=\s*"?([^";]+)"?/i.exec(ct);
  if (/^multipart\//i.test(ct) && boundaryMatch) {
    const parts = body.split("--" + boundaryMatch[1]);
    for (const p of parts.slice(1)) {
      if (p.startsWith("--")) break;
      const partBytes = Uint8Array.from(p.replace(/^\r?\n/, "").replace(/\r?\n$/, ""), (c) => c.charCodeAt(0) & 0xff);
      await fromEmail(partBytes, fileName, depth + 1, results);
    }
    return;
  }
  const enc = (headers["content-transfer-encoding"] || "").toLowerCase();
  let payload;
  if (enc === "base64") payload = b64ToBytes(body);
  else if (enc === "quoted-printable") payload = qpDecode(body);
  else payload = Uint8Array.from(body, (c) => c.charCodeAt(0) & 0xff);
  const looksLikeReport = isGzip(payload) || isZip(payload) || /^\s*(<\?xml|<feedback)/i.test(latin1(payload.subarray(0, 300)));
  if (looksLikeReport) {
    const disp = headers["content-disposition"] || "";
    const nm = /(?:filename|name)\s*=\s*"?([^";]+)"?/i.exec(disp + ";" + ct);
    const inner = await extractReports(payload, nm ? nm[1].trim() : fileName, depth + 1);
    results.push(...inner);
  } else if (/^message\//i.test(ct)) {
    await fromEmail(payload, fileName, depth + 1, results);
  }
}

function looksLikeEmail(bytes, fileName) {
  if (/\.eml$/i.test(fileName)) return true;
  const head = latin1(bytes.subarray(0, 4000));
  return /^(?:[\w-]+:[^\n]*\r?\n)*?(?:content-type|subject|from|received|mime-version|return-path):/i.test(head) && !/^\s*</.test(head);
}

// Returns [{ name, xml }]
async function extractReports(input, fileName = "report", depth = 0) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (depth === 0 && bytes.byteLength > MAX_INPUT_BYTES) throw new ReportError(fileName + " is larger than 25 MB.");
  if (bytes.byteLength === 0) throw new ReportError(fileName + " is empty.");
  if (isGzip(bytes)) {
    const inner = await inflate(bytes, "gzip");
    return extractReports(inner, fileName.replace(/\.(gz|gzip)$/i, ""), depth + 1);
  }
  if (isZip(bytes)) {
    const entries = await unzip(bytes);
    const results = [];
    for (const e of entries) {
      if (/__MACOSX|\.DS_Store$/i.test(e.name)) continue;
      try { results.push(...await extractReports(e.bytes, e.name, depth + 1)); }
      catch (err) { if (entries.length === 1) throw err; }
    }
    if (!results.length) throw new ReportError(fileName + " does not contain a DMARC report.");
    return results;
  }
  if (looksLikeEmail(bytes, fileName)) {
    const results = [];
    await fromEmail(bytes, fileName, depth, results);
    if (!results.length) throw new ReportError(fileName + " does not contain a DMARC report attachment.");
    return results;
  }
  const xml = decodeXmlBytes(bytes);
  if (!/<\s*(\w+:)?feedback[\s>]/i.test(xml)) throw new ReportError(fileName + " is not a DMARC aggregate report (XML, .gz, .zip or .eml).");
  return [{ name: fileName, xml }];
}




const $ = (id) => document.getElementById(id);
const state = { reports: [], errors: [], sample: false };

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
const fmt = (n) => Number(n || 0).toLocaleString("en-US");
const pct = (a, b) => (b ? (Math.round((a / b) * 1000) / 10).toLocaleString("en-US") + "%" : "–");

function setStatus(items) {
  $("status").innerHTML = items.map((m) => '<div class="msg ' + m.kind + '" role="' + (m.kind === "err" ? "alert" : "status") + '">' + esc(m.text) + "</div>").join("");
}

async function addFiles(fileList, { sample = false } = {}) {
  const files = [...fileList];
  if (!files.length) return;
  if (sample) { state.reports = []; state.errors = []; }
  if (state.sample && !sample) { state.reports = []; state.errors = []; }
  state.sample = sample;
  const problems = [];
  let added = 0;
  for (const f of files) {
    try {
      const buf = new Uint8Array(await f.arrayBuffer());
      const xmls = await extractReports(buf, f.name);
      for (const x of xmls) {
        const rep = parseAggregateXml(x.xml, x.name);
        if (!rep.records.length) problems.push(f.name + ": the report contains no records.");
        state.reports.push(rep);
        added++;
      }
    } catch (e) {
      problems.push((f.name || "File") + ": " + (e instanceof ReportError || e?.message ? e.message : "could not be read."));
    }
  }
  state.errors = problems;
  render(added);
}

function render(added) {
  const msgs = [];
  if (added) msgs.push({ kind: "ok", text: "Read " + added + " report" + (added === 1 ? "" : "s") + ". " + state.reports.length + " report" + (state.reports.length === 1 ? "" : "s") + " loaded in total." });
  for (const p of state.errors) msgs.push({ kind: "err", text: p });
  setStatus(msgs);
  const has = state.reports.length > 0;
  $("results").hidden = !has;
  if (!has) return;
  const s = summarize(state.reports);
  $("sampleBanner").hidden = !state.sample;
  const t = s.totals;
  $("kpis").innerHTML = [
    ["", fmt(t.messages), "Messages reported"],
    ["pass", pct(t.pass, t.messages), "Passed DMARC"],
    ["fail", fmt(t.fail), "Failed DMARC"],
    ["", fmt(s.sources.length), "Sending sources (IPs)"],
    ["fail", fmt(s.failingSources.length), "Sources with failures"],
    ["", fmt(s.reportCount), "Reports loaded"],
  ].map(([k, v, l]) => '<div class="kpi ' + k + '"><div class="v">' + esc(v) + '</div><div class="l">' + esc(l) + "</div></div>").join("");
  $("passbar").style.width = (t.messages ? (t.pass / t.messages) * 100 : 0) + "%";
  const period = s.period.begin ? (s.period.begin === s.period.end ? s.period.begin : s.period.begin + " to " + s.period.end) : "not stated";
  $("meta").textContent = "Domains: " + (s.domains.map((d) => d.domain).join(", ") || "unknown") + " · Report period (UTC): " + period + " · Reporters: " + s.reporters.map((r) => r.org + " (" + r.reports + ")").join(", ");

  $("domainRows").innerHTML = s.domains.map((d) => "<tr><td class=\"mono\">" + esc(d.domain) + "</td><td>" + esc(d.policies.join(", ") || "not stated") + "</td><td class=\"num\">" + fmt(d.reports) + "</td><td class=\"num\">" + fmt(d.messages) + "</td><td class=\"num\">" + pct(d.pass, d.messages) + "</td><td class=\"num\">" + fmt(d.fail) + "</td></tr>").join("");

  $("sourceRows").innerHTML = s.sources.map((x) => {
    const label = x.status === "pass" ? "Pass" : x.status === "fail" ? "Fail" : "Mixed";
    const auth = [];
    if (x.dkimDomains.length) auth.push("DKIM: " + x.dkimDomains.join(", "));
    if (x.spfDomains.length) auth.push("SPF: " + x.spfDomains.join(", "));
    return "<tr><td class=\"mono\">" + esc(x.sourceIp) + "</td><td class=\"mono\">" + esc(x.domain) + "</td><td><span class=\"pill " + x.status + "\">" + label + "</span></td>" +
      "<td class=\"num\">" + fmt(x.messages) + "</td><td class=\"num\">" + fmt(x.pass) + "</td><td class=\"num\">" + fmt(x.fail) + "</td>" +
      "<td class=\"num\">" + fmt(x.dkimAligned) + "</td><td class=\"num\">" + fmt(x.spfAligned) + "</td>" +
      "<td>" + esc(x.dispositions.join(", ")) + (x.reasons.length ? '<div class="small">Override: ' + esc(x.reasons.join(", ")) + "</div>" : "") + "</td>" +
      "<td class=\"small\">" + esc(auth.join(" · ")) + (x.headerFrom.length ? '<div>Header From: ' + esc(x.headerFrom.join(", ")) + "</div>" : "") + "</td>" +
      "<td class=\"small\">" + esc(x.reporters.join(", ")) + "</td></tr>";
  }).join("");

  const next = [];
  if (t.fail === 0) {
    next.push("Every reported message passed DMARC. Keep the reports coming and watch for new sending sources.");
  } else {
    next.push(fmt(t.fail) + " message" + (t.fail === 1 ? "" : "s") + " from " + fmt(s.failingSources.length) + " source" + (s.failingSources.length === 1 ? "" : "s") + " failed DMARC. Sources are sorted with failures first.");
    next.push("For each failing source, decide whether it is a service you use. If it is, set up DKIM or SPF for that service so it aligns with your From domain. If it is not, it may be someone spoofing your domain.");
    const pol = new Set(s.domains.flatMap((d) => d.policies));
    if (pol.has("none")) next.push("At least one domain publishes p=none, so failing messages are still delivered. Move to quarantine or reject only after your legitimate sources pass.");
    if (t.forwarded) next.push(fmt(t.forwarded) + " message" + (t.forwarded === 1 ? " was" : "s were") + " marked as forwarded. Forwarding often breaks SPF, so DKIM is what keeps forwarded mail passing.");
  }
  next.push("This viewer reads the reports you already receive. It does not receive reports for you or watch your DNS records between reports.");
  $("nextSteps").innerHTML = next.map((n) => "<li>" + esc(n) + "</li>").join("");
  $("results").scrollIntoView({ behavior: "smooth", block: "start" });
}

function downloadCsv() {
  if (!state.reports.length) return;
  const csv = sourcesToCsv(summarize(state.reports));
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "dmarc-report-sources.csv";
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

function clearAll() {
  state.reports = []; state.errors = []; state.sample = false;
  $("results").hidden = true;
  setStatus([]);
  $("fileInput").value = "";
}

async function loadSample() {
  const xml = $("sampleReport").textContent;
  const file = new File([xml], "sample-dmarc-report.xml", { type: "application/xml" });
  await addFiles([file], { sample: true });
}

function init() {
  const drop = $("drop");
  const input = $("fileInput");
  $("pickBtn").addEventListener("click", () => input.click());
  input.addEventListener("change", () => addFiles(input.files));
  for (const ev of ["dragenter", "dragover"]) drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add("over"); });
  for (const ev of ["dragleave", "drop"]) drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove("over"); });
  drop.addEventListener("drop", (e) => { if (e.dataTransfer?.files?.length) addFiles(e.dataTransfer.files); });
  window.addEventListener("dragover", (e) => e.preventDefault());
  window.addEventListener("drop", (e) => e.preventDefault());
  $("sampleBtn").addEventListener("click", loadSample);
  $("csvBtn").addEventListener("click", downloadCsv);
  $("clearBtn").addEventListener("click", clearAll);
  $("moreBtn").addEventListener("click", () => input.click());
  document.documentElement.dataset.ready = "1";
}
init();
