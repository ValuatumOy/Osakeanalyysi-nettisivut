// Public homepage examples are baked from the same free page-owner versions as
// reports.html. The guard re-renders these regions, never guesses from filenames.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pdfToText } from './pdf-text.mjs';

const preferred = ['tesla-equity-report', 'stora-enso-equity-report', 'upm-equity-report'];
const esc = value => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const dateLabel = iso => new Date(iso + 'T00:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
const isoOf = cat => String(cat.reportDateIso || cat.reportDate || '').slice(0, 10);

function amount(raw, currency, perShare = false) {
  // Accept only an explicitly currency-labelled, unambiguous per-share amount.
  const text = String(raw ?? '').trim().replace(/−/g, '-');
  const unit = perShare ? ' per share' : '';
  if (!/^[A-Z]{3}$/.test(currency || '')) return null;
  const number = '(-?\\d+(?:\\.\\d+)?)';
  const m = text.match(new RegExp('^' + number + ' ' + currency + unit + '$'));
  return m && Number.isFinite(Number(m[1])) ? { value: Number(m[1]), text: m[1] } : null;
}

function money(value, currency) {
  const sign = { USD: '$', EUR: '€', GBP: '£' }[currency];
  const n = value.text.replace(/^-/, '−');
  return sign ? (n.startsWith('−') ? '−' + sign + n.slice(1) : sign + n) : n + ' ' + currency;
}

function validPdfUrl(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && u.hostname === 'files.aiequityreports.com' &&
      !u.port && !u.username && !u.password && !u.search && !u.hash &&
      /^\/reports\/pdfs\/[^/]+\.pdf$/i.test(u.pathname);
  } catch { return false; }
}

function example(company) {
  if (company.mode !== 'free' || !company.owner || company.owner.cat.isFree !== true) return null;
  const { doc, cat } = company.owner;
  const date = isoOf(cat);
  if (doc.id !== cat.id || doc.reportKind !== 'market-first' ||
      (cat.publicationStatus && cat.publicationStatus !== 'ready') ||
      (cat.availability && cat.availability !== 'available') ||
      (cat.price != null && Number(cat.price) !== 0) ||
      !validPdfUrl(cat.pdfUrl) || !/^[a-z0-9-]+$/.test(company.slug) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(date) || doc.reportDate !== date ||
      !Number.isFinite(Date.parse(date)) ||
      !doc.companyName || !doc.ticker) return null;
  const price = amount(doc.headline?.currentPrice, doc.currency);
  if (!price || price.value <= 0) return null;
  const pools = (doc.valuePools || []).map(p => ({
    name: p.name, value: amount(p.share, doc.currency, true), economics: p.economics,
  }));
  const claims = doc.otherClaims && { name: doc.otherClaims.label, value: amount(doc.otherClaims.value, doc.currency, true) };
  const split = pools.length && pools.every(p => p.name && p.value) && claims?.name && claims.value
    ? [...pools, claims] : [];
  return { slug: company.slug, doc, cat, date, price, pools, split };
}

export function selectHomepage(companies) {
  const eligible = [...companies.values()].map(example).filter(Boolean).sort((a, b) =>
    b.date.localeCompare(a.date) || a.slug.localeCompare(b.slug));
  const ordered = [...preferred.map(slug => eligible.find(c => c.slug === slug)).filter(Boolean),
    ...eligible.filter(c => !preferred.includes(c.slug))];
  const tiles = ordered.slice(0, 3);
  const split = ordered.find(c => c.split.length) || null;
  const contents = ordered.find(c => c.slug === preferred[1]) || ordered[0] || null;
  const model = ordered.find(c => c.slug === preferred[2]) || ordered[0] || null;
  return { tiles, split, contents, model };
}

// Existing PDFs expose the actual contents on page 2. Parse only the numbered
// index, never the running prose or a guessed chapter list. Unknown layouts
// return null and become an honest "open the report" fallback.
export function parseContents(text) {
  const pages = String(text).split('\f');
  if (!pages.at(-1)?.trim()) pages.pop();
  const page = pages[1];
  if (!page || !/^\s*Contents\s*$/m.test(page)) return null;
  const body = page.slice(page.search(/^\s*Contents\s*$/m)).split(/\bHOW THIS REPORT WORKS\b/)[0];
  const entries = [];
  for (const line of body.split('\n')) {
    const m = line.match(/^\s*(\d{2}(?:\.\d+)?)\s{2,}(.+?)\s{2,}(\d+)\s*$/);
    if (!m) {
      if (/^\s*\d{2}(?:\.\d+)?\s{2,}/.test(line)) return null;
      continue;
    }
    const [, number, title, rawPage] = m;
    const pageNumber = Number(rawPage);
    if (pageNumber < 2 || pageNumber > pages.length || entries.some(e => e.number === number) ||
        (entries.length && pageNumber < entries.at(-1).page)) return null;
    entries.push({ number, title: title.trim(), page: pageNumber });
  }
  if (entries.length < 3 || !entries.some(e => !e.number.includes('.'))) return null;
  const main = entries.filter(e => !e.number.includes('.'));
  if (main.some((e, i) => i > 0 && Number(e.number) !== Number(main[i-1].number) + 1)) return null;
  if (main[0].number === '02' && main[0].page >= 3) entries.unshift({ number: '01', title: 'Cover', page: 1 });
  if (entries.some(e => e.number.includes('.') && !entries.some(p => p.number === e.number.split('.')[0]))) return null;
  return { pageCount: pages.length, entries };
}

function validToc(toc) {
  return toc === null || (Number.isInteger(toc?.pageCount) && toc.pageCount > 2 &&
    Array.isArray(toc.entries) && toc.entries.length >= 3 &&
    toc.entries.every(e => /^\d{2}(?:\.\d+)?$/.test(e.number) && typeof e.title === 'string' &&
      e.title.trim() && Number.isInteger(e.page) && e.page >= 1 && e.page <= toc.pageCount));
}

function cacheMatches(cache, selected) {
  if (!selected) return cache == null;
  return cache && cache.id === selected.doc.id && cache.pdfUrl === selected.cat.pdfUrl &&
    cache.date === selected.date && validToc(cache.toc);
}

export async function refreshHomepageContents(selected, previous, { fetchImpl = fetch, readPdf = pdfToText } = {}) {
  if (!selected) return null;
  if (cacheMatches(previous, selected) && previous.toc) return previous;
  const base = { id: selected.doc.id, pdfUrl: selected.cat.pdfUrl, date: selected.date, toc: null };
  let dir;
  try {
    if (!validPdfUrl(base.pdfUrl)) throw new Error('not a public report PDF');
    // Do not follow redirects to arbitrary hosts. Only this verified public free PDF is read.
    const response = await fetchImpl(base.pdfUrl, { redirect: 'error', signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw new Error('PDF HTTP ' + response.status);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > 32 * 1024 * 1024 || bytes.subarray(0, 5).toString() !== '%PDF-') throw new Error('invalid PDF');
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'homepage-pdf-'));
    const file = path.join(dir, 'report.pdf');
    await fs.writeFile(file, bytes);
    base.toc = parseContents(await readPdf(file));
    if (!base.toc) console.warn('Homepage: no parseable contents for ' + base.id);
  } catch (error) {
    console.warn('Homepage: contents not available for ' + base.id + ': ' + (error?.name || 'Error'));
  } finally {
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
  return base;
}

const reportHref = x => 'reports/' + x.slug + '.html';
const identity = x => 'data-homepage-report-id="' + esc(x.doc.id) + '"';
const link = x => '<a href="' + esc(reportHref(x)) + '">Open the report →</a>';
const noExample = '<p class="section-sub">No verified free example is currently available. <a href="reports.html">Browse reports →</a></p>';

function renderTiles(tiles) {
  if (!tiles.length) return '<h2 class="section-headline">Explore equity reports.</h2>' + noExample;
  const count = ['','One','Two','Three'][tiles.length];
  const cards = tiles.map(x => {
    const positives = x.split.length ? x.pools.filter(p => p.value.value > 0) : [];
    const total = positives.reduce((s,p) => s + p.value.value, 0);
    const bars = total > 0 ? '<div class="tile-stack" aria-hidden="true">' + positives.map((p,i) =>
      '<i style="--w:' + (100*p.value.value/total).toFixed(2) + '%;--i:' + i + ';--o:' + Math.max(.28, 1-i*.15).toFixed(2) + '"></i>').join('') + '</div>' : '';
    const top = [...positives].sort((a,b) => b.value.value-a.value.value)[0];
    const note = top ? 'Price split: ' + top.name + ' · ' + money(top.value,x.doc.currency) + ' per share.' :
      'Read the full report, including the financial analysis and sources.';
    return '<a class="tile" href="' + esc(reportHref(x)) + '" ' + identity(x) + '>\n' +
      '  <div class="tile-head"><span class="tile-name">' + esc(x.cat.companyName || x.doc.companyName) + '</span><span class="tile-ticker">' + esc(x.doc.ticker) + '</span></div>\n' +
      '  <div class="tile-price">' + esc(money(x.price,x.doc.currency)) + '</div>\n' +
      '  <div class="tile-date">' + esc(dateLabel(x.date)) + '</div>\n  ' + bars +
      '\n  <p class="tile-note">' + esc(note) + '</p>\n  <span class="tile-link">Read the report →</span>\n</a>';
  });
  return '<div class="tiles-head reveal"><h2 class="section-headline" style="margin-bottom:0.75rem;">' +
    count + (tiles.length === 1 ? ' full report, free.' : ' full reports, free.') + '</h2>' +
    '<p class="section-sub" style="margin-bottom:0;">No card, no account. Bars show the relative positive business values before deductions.</p></div>\n' +
    '<div class="tiles reveal">\n' + cards.join('\n') + '\n</div>';
}

function renderSplit(x) {
  if (!x) return noExample;
  const max = Math.max(...x.split.map(p=>Math.abs(p.value.value)), 1);
  const rows = x.split.map((p,i) =>
    '<div class="split-row' + (i===x.split.length-1 ? ' split-row--claims' : '') + '">' +
    '<span class="split-name">' + esc(p.name) + (p.economics ? '<small>' + esc(String(p.economics).split(' · ')[0]) + '</small>' : '') + '</span>' +
    '<span class="split-bar"><i style="--w:' + (100*Math.abs(p.value.value)/max).toFixed(2) + '%"></i></span>' +
    '<span class="split-val">' + esc(p.value.text.replace(/^-/, '−')) + '</span></div>');
  return '<figure class="split reveal" ' + identity(x) + '>\n' +
    '<figcaption class="split-head"><span class="split-title">What the ' + esc(money(x.price,x.doc.currency)) +
    ' is made of</span><span class="split-meta">' + esc(x.cat.companyName || x.doc.companyName) + ' · ' +
    esc(dateLabel(x.date)) + ' · ' + esc(x.doc.currency) + ' per share</span></figcaption>\n<div class="split-body">\n' +
    rows.join('\n') + '\n<div class="split-total"><span>Share price</span><strong>' + esc(money(x.price,x.doc.currency)) +
    '</strong></div></div>\n<p class="split-foot">From the same free report. Amounts are shown as reported and may be rounded. ' + link(x) + '</p></figure>';
}

function renderContents(x, cache) {
  if (!x) return noExample;
  if (!cacheMatches(cache,x) || !cache.toc) return '<p class="section-sub" ' + identity(x) +
    '>See the contents in the ' + esc(x.doc.companyName) + ' report of ' + esc(dateLabel(x.date)) + '. ' + link(x) + '</p>';
  const { entries, pageCount } = cache.toc;
  const main = entries.filter(e=>!e.number.includes('.'));
  const chapters = main.map((e,i) => {
    const sub = entries.filter(s=>s.number.startsWith(e.number+'.'));
    return '<details class="chapter" name="report-chapter"' + (!i ? ' open' : '') + '>' +
      '<summary class="chapter-row"><span class="chapter-num">' + esc(e.number) + '</span><span class="chapter-name">' + esc(e.title) + '</span></summary>' +
      '<div class="chapter-panel"><h3 class="chapter-panel-title">' + esc(e.title) + '</h3>' +
      '<p class="chapter-panel-lead">PDF page ' + esc(e.page) + '.</p>' +
      (sub.length ? '<ul class="chapter-fields">' + sub.map(s=>'<li>' + esc(s.title) + ' · p. ' + esc(s.page) + '</li>').join('') + '</ul>' : '') +
      '</div></details>';
  });
  return '<div ' + identity(x) + '><p class="section-sub reveal">Contents of the ' + esc(x.doc.companyName) + ' report of ' +
    esc(dateLabel(x.date)) + ', ' + esc(pageCount) + ' pages. ' + link(x) + '</p>' +
    '<div class="report-index reveal"><div class="chapter-list"><p class="report-index-caption">Contents · ' + main.length +
    ' parts</p>\n' + chapters.join('\n') + '\n</div></div></div>';
}

function renderModel(x) {
  if (!x) return noExample;
  const t = x.doc.financials?.incomeStatement;
  const wanted = /^(net sales|ebitda|operating profit(?: \(ebit\))?|net earnings)$/i;
  const rows = (t?.rows || []).filter(r=>wanted.test(r.label) && r.values?.length === t.columns?.length);
  if (!rows.length || !t.columns?.length) return '<p ' + identity(x) + '>See the financial statements in the ' +
    esc(x.doc.companyName) + ' report of ' + esc(dateLabel(x.date)) + '. ' + link(x) + '</p>';
  const columns = t.columns.slice(-4);
  return '<div ' + identity(x) + '><h3>' + esc(x.cat.companyName || x.doc.companyName) + ' in the model</h3>' +
    '<p class="model-tile-sub">' + esc(dateLabel(x.date)) + ' · ' + esc(String(x.doc.financials.note || x.doc.currency).replace(/\.$/, '')) +
    ' · A = reported, E = forecast</p><div class="model-table-wrap"><table class="model-table"><thead><tr><th></th>' +
    columns.map(c=>'<th' + (/E$/.test(c) ? ' class="is-est"' : '') + '>' + esc(c) + '</th>').join('') +
    '</tr></thead><tbody>' + rows.map(r=>'<tr><td>' + esc(r.label) + '</td>' + r.values.slice(-4).map(v=>'<td>'+esc(v)+'</td>').join('') + '</tr>').join('') +
    '</tbody></table></div><p class="model-more">Behind these rows sit the income statement, balance sheet and cash flow. ' + link(x) + '</p></div>';
}

function replaceRegion(html, key, content) {
  const start = '<!-- HOME_REPORT_' + key + ':START -->';
  const end = '<!-- HOME_REPORT_' + key + ':END -->';
  if (html.split(start).length !== 2 || html.split(end).length !== 2 || html.indexOf(start) >= html.indexOf(end))
    throw new Error('index.html: missing or duplicate homepage region ' + key);
  return html.slice(0, html.indexOf(start)+start.length) + '\n' + content + '\n' + html.slice(html.indexOf(end));
}

// The guard reads only this public display cache. Keeping it inside the generated
// homepage avoids treating metadata as an extra report-content document.
export function readHomepageContents(html) {
  const pattern = /<script type="application\/json" id="homepage-report-contents-data">([\s\S]*?)<\/script>/g;
  const matches = [...html.matchAll(pattern)];
  if (matches.length !== 1) throw new Error('index.html: missing or duplicate homepage contents data');
  return JSON.parse(matches[0][1]);
}

export function renderHomepage(html, selection, cache) {
  if (!cacheMatches(cache, selection.contents)) throw new Error('index.html: stale homepage contents metadata');
  const data = '<script type="application/json" id="homepage-report-contents-data">' + JSON.stringify(cache).replace(/</g, '\\u003c') + '</script>';
  const sections = { TILES: renderTiles(selection.tiles), SPLIT: renderSplit(selection.split), CONTENTS: renderContents(selection.contents,cache) + '\n' + data, MODEL: renderModel(selection.model) };
  for (const [key, htmlPart] of Object.entries(sections)) html = replaceRegion(html, key, htmlPart);
  return html;
}
