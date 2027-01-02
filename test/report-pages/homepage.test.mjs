import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveState } from '../../scripts/report-pages/owners.mjs';
import { selectHomepage, renderHomepage, readHomepageContents, parseContents, refreshHomepageContents } from '../../scripts/report-pages/homepage.mjs';

const template = ['TILES','SPLIT','CONTENTS','MODEL'].map(k => '<!-- HOME_REPORT_'+k+':START -->\n<!-- HOME_REPORT_'+k+':END -->').join('\n');
const make = (slug, id, date, free = true, name = slug) => {
  const cat = { id, companyName:name, reportDate:date, isFree:free, price:free?0:20,
    availability:'available', publicationStatus:'ready',
    pdfUrl:'https://files.aiequityreports.com/reports/pdfs/'+id+'.pdf' };
  const doc = { id, slug, companyName:name, ticker:id, reportDate:date, reportKind:'market-first',currency:'USD',
    headline:{currentPrice:'100 USD'}, valuePools:[{name:'Business',share:'105 USD per share'}],
    otherClaims:{label:'Claims',value:'-5 USD per share'},
    financials:{note:'USD millions.',incomeStatement:{columns:['2025A','2026E'],rows:[{label:'Net Sales',values:['99','101']}]}}};
  return {cat,doc};
};
const select = pairs => selectHomepage(resolveState(pairs.map(p=>p.cat),new Map(pairs.map(p=>[p.doc.id,p.doc]))).companies);
const emptyToc = c => c && {id:c.doc.id,pdfUrl:c.cat.pdfUrl,date:c.date,toc:null};

test('same free owner version as report page, never a newer paid version',()=>{
  const old=make('tesla-equity-report','old','2026-10-29');
  const current=make('tesla-equity-report','current','2026-12-10');
  const paid=make('tesla-equity-report','paid','2026-12-31',false);
  current.doc.headline.currentPrice='349 USD';
  const s=select([old,current,paid]);
  assert.deepEqual(s.tiles.map(x=>x.doc.id),['current']);
  const html=renderHomepage(template,s,emptyToc(s.contents));
  assert.match(html,/\$349/);assert.match(html,/10 December 2026/);
  assert.match(html,/−5/);assert.doesNotMatch(html,/data-homepage-report-id="(?:old|paid)"/);
  assert.equal(renderHomepage(html,s,emptyToc(s.contents)),html);
  assert.deepEqual(readHomepageContents(html),emptyToc(s.contents));
});

test('hidden, paid, unavailable and non-public PDF entries never enter homepage',()=>{
  const a=make('tesla-equity-report','a','2026-12-10');a.cat.publicationStatus='hidden';
  const b=make('stora-enso-equity-report','b','2026-12-08',false);
  const c=make('upm-equity-report','c','2026-12-09');c.cat.availability='unavailable';
  const d=make('other-equity-report','d','2026-12-11');
  const e=make('private-equity-report','e','2026-12-12');e.cat.pdfUrl='https://private.example.com/a.pdf';
  const s=select([a,b,c,d,e]);
  assert.deepEqual(s.tiles.map(x=>x.doc.id),['d']);
  const h=renderHomepage(template,s,emptyToc(s.contents));
  assert.match(h,/One full report, free/);assert.doesNotMatch(h,/data-homepage-report-id="[abce]"/);
  const none=select([a,b,c,e]);
  assert.match(renderHomepage(template,none,null),/No verified free example/);
  assert.doesNotMatch(renderHomepage(template,none,null),/data-homepage-report-id=/);
});

test('reject mismatched dates, prices and IDs, escape all report text',()=>{
  const a=make('tesla-equity-report','a','2026-12-10'); a.doc.reportDate='2026-10-29';
  const b=make('other-equity-report','b','2026-12-11',true,'<script>alert(1)</script>');
  const c=make('bad-equity-report','c','2026-12-12'); c.cat.price=20;
  const s=select([a,b,c]);
  assert.deepEqual(s.tiles.map(x=>x.doc.id),['b']);
  const h=renderHomepage(template,s,emptyToc(s.contents));
  assert.doesNotMatch(h,/<script>/); assert.match(h,/&lt;script&gt;/);
  assert.throws(()=>renderHomepage(template,s,{id:'old',date:s.contents.date,pdfUrl:s.contents.cat.pdfUrl,toc:null}),/stale/);
  assert.throws(()=>renderHomepage('no markers',s,emptyToc(s.contents)),/missing/);
});

const pdfText='Cover\fContents\n02  The share price  3\n03  Management guidance against outcome  4\n04  Forecasts versus actual figures  5\n05  Businesses  6\n  05.1  Business A  6\nHOW THIS REPORT WORKS\n\fPage 3\fPage 4\fPage 5\fPage 6\f';
test('exact PDF contents, not a hardcoded section list; rejects bad page references',()=>{
  const toc=parseContents(pdfText);
  assert.equal(toc.pageCount,6);
  assert.deepEqual(toc.entries.map(e=>e.page),[1,3,4,5,6,6]);
  assert.equal(toc.entries[2].title,'Management guidance against outcome');
  assert.equal(parseContents(pdfText.replace('figures  5','figures  99')),null);
  assert.equal(parseContents(pdfText.replace('04  Forecasts versus actual figures  5','')),null);
  assert.equal(parseContents('unrecognized'),null);
});
test('new free report refreshes contents, outage only shows link rather than stale metadata',async()=>{
  let reads=0;
  const old=make('stora-enso-equity-report','old','2026-10-29');
  const next=make('stora-enso-equity-report','new','2026-12-08');
  const opts={fetchImpl:async(url,params)=>{reads++;assert.equal(params.redirect,'error');return new Response('%PDF-test');},readPdf:async()=>pdfText};
  const s1=select([old]);const c1=await refreshHomepageContents(s1.contents,null,opts);
  assert.equal(reads,1);
  assert.equal(await refreshHomepageContents(s1.contents,c1,opts),c1);
  const s2=select([old,next]);const c2=await refreshHomepageContents(s2.contents,c1,opts);
  assert.equal(reads,2);assert.equal(c2.id,'new');
  assert.match(renderHomepage(template,s2,c2),/Forecasts versus actual figures/);
  const failed=await refreshHomepageContents(s2.contents,c1,{fetchImpl:async()=>new Response('',{status:404})});
  assert.equal(failed.id,'new');assert.equal(failed.toc,null);
  assert.doesNotMatch(renderHomepage(template,s2,failed),/Forecasts versus actual figures/);
});
