/* =====================================================
   VALUATUM AI EQUITY REPORTS — Main Script
===================================================== */

// ── Un-stick checkout buttons after a bfcache restore ──────────────────
// When a customer hits "back" from Stripe Checkout, browsers often restore
// this page from the back/forward cache instead of reloading it. That
// restores the DOM exactly as it was when they left — still showing
// "Redirecting to secure checkout..." with the button disabled — because no
// script re-runs on a bfcache restore. `pageshow` with `persisted: true`
// fires in that case (unlike a normal load), so use it to reset anything
// still marked as loading.
window.addEventListener('pageshow', function (event) {
  if (!event.persisted) return;
  document.querySelectorAll('[data-loading="1"]').forEach(function (el) {
    el.dataset.loading = '';
    el.style.pointerEvents = '';
    el.style.opacity = '';
    el.disabled = false;
    if (el.dataset.originalLabel) el.textContent = el.dataset.originalLabel;
  });
});

// ── Test site: report pages from the test catalog ──────────────────────
// test.aiequityreports.com serves the same files as production, so its
// /reports/<slug>.html is production's page. Where the test catalog has a
// report for the company, the sync baked a test page under /test-site/reports/
// (scripts/report-pages/sync.mjs, REPORT_PAGES_STAGE=test); send the reader
// there. Production hosts never ask.
(function testSiteReportPage() {
  if (!/^test\./.test(window.location.hostname)) return;
  const m = window.location.pathname.match(/^\/reports\/([^/]+)\.html$/);
  if (!m) return;
  fetch('/test-site/reports/index.json', { cache: 'no-store' })
    .then(function (res) { return res.ok ? res.json() : null; })
    .then(function (index) {
      const page = index && (index.pages || []).find(function (p) { return p.slug === m[1]; });
      if (page) window.location.replace('/test-site/reports/' + page.slug + '.html' + window.location.search + window.location.hash);
    })
    .catch(function () { /* production's page stays */ });
})();

// ── Nav scroll ──────────────────────────────────────
(function initNav() {
  const nav = document.getElementById('nav');
  if (!nav) return;
  if (!nav.classList.contains('nav--over-hero')) { nav.classList.add('scrolled'); return; }
  const sync = () => nav.classList.toggle('scrolled', window.scrollY > 24);
  sync();
  window.addEventListener('scroll', sync, { passive: true });
})();

// ── Nav sign-in link ────────────────────────────────
// A signed-in member was still being invited to sign in. The token is the
// only site-wide signal we have; the member area itself owns signing out.
(function initNavAccountLink() {
  if (!localStorage.memberToken) return;
  // Pages whose CTA is already the member area do not need a second link to it.
  const hasMemberCta = document.querySelector('[href="members.html"].nav-cta, [href="members.html"].nav-mobile-cta');
  document.querySelectorAll('.nav-signin, .nav-mobile-link:not(.nav-mobile-cta)[href="members.html"]')
    .forEach(link => {
      if (hasMemberCta) link.remove();
      else link.textContent = 'Member area';
    });
})();

// ── Button press ────────────────────────────────────
// A ripple from where the button was actually pressed. Delegated, so it covers
// every button on the page including the ones rendered later.
(function initButtonRipple() {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  document.addEventListener('pointerdown', (event) => {
    if (!event.isPrimary) return;
    const button = event.target.closest('.btn, .nav-cta, .search-btn');
    if (!button || button.disabled) return;
    const box = button.getBoundingClientRect();
    const x = event.clientX - box.left;
    const y = event.clientY - box.top;
    // Reach the farthest corner, so the ripple always fills the button.
    const size = Math.hypot(Math.max(x, box.width - x), Math.max(y, box.height - y)) * 2;
    const ripple = document.createElement('span');
    ripple.className = 'btn-ripple';
    ripple.style.width = ripple.style.height = size + 'px';
    ripple.style.left = (x - size / 2) + 'px';
    ripple.style.top = (y - size / 2) + 'px';
    ripple.addEventListener('animationend', () => ripple.remove());
    button.appendChild(ripple);
  });
})();

// ── Mobile menu ─────────────────────────────────────
(function initMobileMenu() {
  const btn = document.querySelector('.nav-hamburger');
  const menu = document.getElementById('mobileMenu');
  if (!btn || !menu) return;
  btn.addEventListener('click', () => {
    const open = menu.style.display === 'flex';
    menu.style.display = open ? 'none' : 'flex';
    btn.setAttribute('aria-expanded', !open);
  });
})();

// ── Reveal on scroll ────────────────────────────────
(function initReveal() {
  const io = new IntersectionObserver(
    (entries) => entries.forEach(e => {
      if (e.isIntersecting) { e.target.classList.add('is-visible'); io.unobserve(e.target); }
    }),
    { threshold: 0.1, rootMargin: '0px 0px -40px 0px' }
  );
  document.querySelectorAll('.reveal').forEach(el => io.observe(el));
})();

// ── Hero loaded animation ────────────────────────────
(function initHeroLoaded() {
  const hero = document.querySelector('.hero');
  if (!hero) return;
  requestAnimationFrame(() => setTimeout(() => hero.classList.add('hero-loaded'), 100));
})();

// ── FAQ accordion ───────────────────────────────────
(function initFAQ() {
  document.querySelectorAll('.faq-question').forEach(btn => {
    btn.addEventListener('click', () => {
      const item = btn.closest('.faq-item');
      const isOpen = item.classList.contains('open');
      document.querySelectorAll('.faq-item.open').forEach(i => i.classList.remove('open'));
      if (!isOpen) item.classList.add('open');
    });
  });
})();

// ── Search functionality ─────────────────────────────
(function exposeWisdomCompanySearch() {
  const endpoint = '/api/search-companies';
  // One search at a time: a new one cancels the request still on its way, so a
  // burst of typing does not leave a queue of searches running on the server.
  let inFlight = null;
  window.searchWisdomCompanies = async function searchWisdomCompanies(rawQuery) {
    const query = String(rawQuery || '').trim();
    if (inFlight) inFlight.abort();
    if (!query) return [];
    const controller = new AbortController();
    inFlight = controller;
    const response = await fetch(endpoint + '?q=' + encodeURIComponent(query), { signal: controller.signal })
      .finally(() => { if (inFlight === controller) inFlight = null; });
    if (!response.ok) throw new Error('Company search returned ' + response.status);
    const data = await response.json();
    return Array.isArray(data.results) ? data.results : [];
  };
})();

// The last row of a company search menu: still looking, failed, or nothing found.
// `state`: 'searching' | 'done' | 'error'; `shown`: how many results are above it.
// The worldwide part of the search can take seconds, so silence reads as "no results".
function companySearchStatusHtml(state, shown) {
  if (state === 'searching') {
    return '<div class="search-status" role="status"><span class="search-spinner" aria-hidden="true"></span>'
      + (shown ? 'Searching for more companies…' : 'Searching listed companies…') + '</div>';
  }
  if (state === 'error') return '<div class="search-status" role="status">Company search is temporarily unavailable. Please try again.</div>';
  if (state === 'done' && !shown) return '<div class="search-status" role="status">No listed company found. Check the spelling, or try the ticker.</div>';
  return '';
}

(function initSearch() {
  const inputs = document.querySelectorAll('.search-input');
  inputs.forEach(input => {
    const wrap = input.closest('.search-field-wrap') || input.parentElement;
    const autocomplete = wrap?.parentElement?.querySelector('.search-autocomplete');
    let wisdomMatches = [];
    let debounceTimer = null;
    // Searches start once typing pauses for this long, not on every letter.
    const SEARCH_PAUSE_MS = 500;
    let requestSequence = 0;

    if (autocomplete) {
      input.addEventListener('input', () => {
        const q = input.value.trim().toLowerCase();
        const sequence = ++requestSequence;
        clearTimeout(debounceTimer);
        wisdomMatches = [];
        if (q.length < 1) {
          autocomplete.innerHTML = '';
          autocomplete.classList.remove('open');
          return;
        }
        const localMatches = searchableCompanyPages().filter(c =>
          c.ticker.toLowerCase().includes(q) ||
          c.name.toLowerCase().includes(q)
        ).slice(0, 6);
        renderAutocomplete(autocomplete, localMatches, wisdomMatches, 'searching');

        debounceTimer = setTimeout(async () => {
          let state = 'done';
          try {
            const results = await window.searchWisdomCompanies(input.value);
            if (sequence !== requestSequence) return;
            wisdomMatches = results;
          } catch {
            if (sequence !== requestSequence) return;
            wisdomMatches = [];
            state = 'error';
          }
          const currentQuery = input.value.trim().toLowerCase();
          const currentLocalMatches = searchableCompanyPages().filter(c =>
            c.ticker.toLowerCase().includes(currentQuery) ||
            c.name.toLowerCase().includes(currentQuery)
          ).slice(0, 6);
          renderAutocomplete(autocomplete, currentLocalMatches, wisdomMatches, state);
        }, SEARCH_PAUSE_MS);
      });

      input.addEventListener('keydown', e => {
        if (e.key === 'Enter') {
          const q = input.value.trim();
          if (q) handleSearch(q);
        }
      });

      document.addEventListener('click', e => {
        if (!wrap?.contains(e.target) && !autocomplete.contains(e.target)) {
          autocomplete.classList.remove('open');
        }
      });

      autocomplete.addEventListener('pointerdown', e => {
        const item = e.target.closest('.autocomplete-item');
        if (!item) return;
        e.preventDefault();
        if (item.dataset.url) {
          openCompanyPage(item.dataset.url);
          return;
        }
        if (item.dataset.freshTicker) {
          openFreshReportCompany({
            companyName: item.dataset.freshName,
            ticker: item.dataset.freshTicker,
            industry: item.dataset.freshIndustry,
            exchange: item.dataset.freshExchange,
          });
        }
      });
    }
  });

  document.querySelectorAll('.search-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const input = btn.closest('.search-field-wrap, .hero-search-wrap')
        ?.querySelector('.search-input');
      if (input) handleSearch(input.value.trim());
    });
  });
})();

function renderAutocomplete(container, companies, wisdomCompanies = [], state = 'done') {
  const localTickers = new Set(companies.map(c => String(c.ticker || '').toLowerCase()));
  const freshCompanies = wisdomCompanies
    .filter(c => !localTickers.has(String(c.ticker || '').toLowerCase()))
    .slice(0, Math.max(0, 6 - companies.length));
  const localHtml = companies.map(c => `
    <button class="autocomplete-item" type="button" data-url="${escapeAttr(c.url)}" role="option">
      <span class="autocomplete-ticker">${escapeHtml(c.ticker)}</span>
      <span class="autocomplete-name">${escapeHtml(c.name)}</span>
      <span class="autocomplete-exchange">Open company page</span>
    </button>
  `).join('');
  const freshHtml = freshCompanies.map(c => `
    <button class="autocomplete-item autocomplete-item-fresh" type="button" data-fresh-name="${escapeAttr(c.companyName)}" data-fresh-ticker="${escapeAttr(c.ticker)}" data-fresh-industry="${escapeAttr(c.industry)}" data-fresh-exchange="${escapeAttr(c.exchange)}" role="option">
      <span class="autocomplete-ticker">${escapeHtml(c.ticker)}</span>
      <span class="autocomplete-name">${escapeHtml(c.companyName)}</span>
      <span class="autocomplete-exchange">Generate fresh report</span>
    </button>
  `).join('');
  container.innerHTML = localHtml + freshHtml
    + companySearchStatusHtml(state, companies.length + freshCompanies.length);
  container.classList.toggle('open', container.innerHTML !== '');
}

function searchableCompanyPages() {
  if (Array.isArray(window.COMPANY_PAGE_CATALOG)) return window.COMPANY_PAGE_CATALOG;
  return [];
}

function handleSearch(query) {
  if (!query) {
    window.location.href = 'reports.html';
    return;
  }
  const normalized = query.trim().toLowerCase();
  const pages = searchableCompanyPages();
  const exact = pages.find(c =>
    c.ticker.toLowerCase() === normalized ||
    c.name.toLowerCase() === normalized
  );
  const partial = exact || pages.find(c =>
    c.ticker.toLowerCase().includes(normalized) ||
    c.name.toLowerCase().includes(normalized)
  );
  if (partial) {
    openCompanyPage(partial.url);
    return;
  }
  window.location.href = `reports.html?search=${encodeURIComponent(query)}&source=homepage#order-fresh`;
}

function openCompanyPage(url) {
  if (!url) return;
  window.location.href = url;
}

// The picked company's details, carried to the reports page so its card is complete at once.
function rememberPickedCompany(company) {
  try { sessionStorage.setItem('pickedCompany', JSON.stringify(company)); } catch { /* the URL carries the name and ticker */ }
}
function recallPickedCompany(ticker) {
  try {
    const company = JSON.parse(sessionStorage.getItem('pickedCompany'));
    return company && company.ticker === ticker && company.companyName ? company : null;
  } catch { return null; }
}

function openFreshReportCompany(company) {
  rememberPickedCompany(company);
  const params = new URLSearchParams({
    search: company.companyName || company.ticker,
    freshTicker: company.ticker,
    source: 'homepage',
  });
  window.location.href = `reports.html?${params.toString()}#order-fresh`;
}

function escapeAttr(value) {
  return String(value || '').replace(/'/g, '&#39;').replace(/"/g, '&quot;');
}

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ── Value driver bars animation ──────────────────────
(function initValuePools() {
  const bars = document.querySelectorAll('.pool-fill[data-pct]');
  if (!bars.length) return;
  const io = new IntersectionObserver(entries => {
    entries.forEach(e => {
      if (e.isIntersecting) {
        const pct = e.target.dataset.pct;
        e.target.style.width = pct + '%';
        io.unobserve(e.target);
      }
    });
  }, { threshold: 0.3 });
  bars.forEach(b => { b.style.width = '0%'; io.observe(b); });
})();

// ── Locked section click ─────────────────────────────
(function initLockedSections() {
  document.querySelectorAll('.locked-cta, .locked-section').forEach(el => {
    el.addEventListener('click', () => openEmailOrCheckout());
  });
  document.querySelectorAll('[data-unlock]').forEach(el => {
    el.addEventListener('click', () => openEmailOrCheckout());
  });
})();

function openEmailOrCheckout() {
  const modal = document.getElementById('emailModal');
  if (modal) {
    modal.classList.add('open');
    trackEvent('locked_section_clicked');
  } else {
    const pricingCard = document.querySelector('.sticky-cta-btn, .pricing-card-cta');
    if (pricingCard) pricingCard.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
}

function getCurrentTicker() {
  const params = new URLSearchParams(window.location.search);
  const fromUrl = params.get('ticker');
  if (fromUrl) return fromUrl.toUpperCase();

  const fromPage = document.querySelector('[data-company-ticker]')?.textContent?.trim();
  return fromPage || 'TSLA';
}

function getCheckoutUrl(plan = 'single') {
  const pathPrefix = window.location.pathname.includes('/checkout/') ? '' : 'checkout/';
  const params = new URLSearchParams({
    plan,
    ticker: getCurrentTicker(),
  });
  return `${pathPrefix}success.html?${params.toString()}`;
}

function startCheckout(plan = 'single', props = {}) {
  const ticker = getCurrentTicker();
  trackEvent('checkout_started', { plan, ticker, ...props });
  showToast('Opening secure checkout...');
  window.setTimeout(() => {
    window.location.href = getCheckoutUrl(plan);
  }, 450);
}

// ── Email capture modal ─────────────────────────────
(function initEmailModal() {
  const modal = document.getElementById('emailModal');
  if (!modal) return;
  const form = modal.querySelector('.modal-form');
  const closeBtn = modal.querySelector('.modal-close');
  const skipBtn = modal.querySelector('.modal-skip button');

  const close = () => modal.classList.remove('open');

  modal.addEventListener('click', e => { if (e.target === modal) close(); });
  closeBtn?.addEventListener('click', close);
  skipBtn?.addEventListener('click', () => {
    close();
    trackEvent('email_capture_skipped');
  });

  form?.addEventListener('submit', e => {
    e.preventDefault();
    const email = form.querySelector('input[type="email"]')?.value;
    if (email) {
      const purpose = modal.dataset.modalPurpose || 'save_report';
      trackEvent('email_submitted', { email, purpose });
      close();
      if (purpose === 'checkout') {
        startCheckout('single', { source: 'email_modal', email });
      } else {
        showToast('Report saved! We\'ll email you updates.');
      }
    }
  });

  document.querySelectorAll('[data-email-trigger]').forEach(el => {
    el.addEventListener('click', () => modal.classList.add('open'));
  });
})();

// ── Toast notification ───────────────────────────────
function showToast(message) {
  const existing = document.getElementById('toast');
  if (existing) existing.remove();
  const toast = document.createElement('div');
  toast.id = 'toast';
  toast.style.cssText = `
    position:fixed; bottom:2rem; left:50%; transform:translateX(-50%);
    background:var(--charcoal); color:white; padding:0.85rem 1.5rem;
    border-radius:var(--r-pill); font-size:0.875rem; z-index:500;
    box-shadow:0 8px 24px rgba(0,0,0,0.2); max-width:90vw; text-align:center;
    animation: toastIn 0.3s ease;
  `;
  const style = document.createElement('style');
  style.textContent = '@keyframes toastIn { from { opacity:0; transform:translateX(-50%) translateY(8px); } to { opacity:1; transform:translateX(-50%); } }';
  document.head.appendChild(style);
  toast.textContent = message;
  document.body.appendChild(toast);
  setTimeout(() => toast.remove(), 4000);
}

// ── Analytics stub ────────────────────────────────────
function trackEvent(event, props = {}) {
  console.log('[Analytics]', event, props);
  // TODO: replace with real analytics (GA4, Mixpanel, etc.)
  // gtag('event', event, props);
}

// ── Report nav active link ─────────────────────────
(function initReportNav() {
  const links = document.querySelectorAll('.sidebar-nav-link, .report-nav-link');
  if (!links.length) return;
  const sections = [];
  links.forEach(link => {
    const id = link.getAttribute('href')?.replace('#', '');
    if (id) {
      const el = document.getElementById(id);
      if (el) sections.push({ el, link });
    }
  });
  const io = new IntersectionObserver(entries => {
    entries.forEach(e => {
      if (e.isIntersecting) {
        links.forEach(l => l.classList.remove('active'));
        const found = sections.find(s => s.el === e.target);
        if (found) found.link.classList.add('active');
      }
    });
  }, { rootMargin: '-20% 0px -70% 0px' });
  sections.forEach(s => io.observe(s.el));
})();

// ── Checkout button placeholder ───────────────────
// Pricing config hydration
(function initPricingFromConfig() {
  if (typeof PRICING_CONFIG === 'undefined') return;

  const formatPrice = (value) => {
    if (value === null || value === undefined) return 'Custom';
    const digits = Number.isInteger(value) ? 0 : 2;
    return PRICING_CONFIG.currencySymbol + Number(value).toLocaleString('en-US', {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    });
  };

  document.querySelectorAll('.pricing-card').forEach(card => {
    const nameEl = card.querySelector('.pricing-name');
    if (!nameEl) return;

    const tier = PRICING_CONFIG.tiers.find(t => t.name === nameEl.textContent.trim());
    if (!tier) return;

    const displayPrice = PRICING_CONFIG.launchMode && tier.launchPrice != null
      ? tier.launchPrice
      : tier.price;

    const priceEl = card.querySelector('.pricing-price-main');
    if (priceEl) priceEl.textContent = formatPrice(displayPrice);

    const launchEl = card.querySelector('.pricing-price-launch');
    if (launchEl && tier.launchPrice != null) launchEl.textContent = formatPrice(tier.price);

    const descEl = card.querySelector('.pricing-desc');
    if (descEl) descEl.textContent = tier.description;

    const featureList = card.querySelector('.pricing-features-list');
    if (featureList) {
      featureList.innerHTML = tier.features.map(feature => `<li>${feature}</li>`).join('');
    }

    const cta = card.querySelector('.pricing-card-cta');
    if (cta) {
      cta.textContent = tier.comingSoon ? 'Coming soon' : tier.cta;
      if (tier.comingSoon) {
        cta.setAttribute('disabled', '');
        cta.removeAttribute('data-checkout');
      } else if (tier.ctaHref === '#checkout') {
        cta.setAttribute('data-checkout', tier.id);
      } else if (cta.tagName === 'A') {
        cta.setAttribute('href', tier.ctaHref);
      }
    }
  });
})();

(function initCheckout() {
  document.querySelectorAll('[data-checkout]').forEach(btn => {
    btn.addEventListener('click', () => {
      const plan = btn.dataset.checkout;
      startCheckout(plan);
    });
  });
})();

// ── Report page: load company from URL ─────────────
(function initReportPage() {
  const isPreviewPage = document.getElementById('report-preview-page');
  if (!isPreviewPage || typeof TESLA_PREVIEW === 'undefined') return;

  const params = new URLSearchParams(window.location.search);
  const ticker = params.get('ticker') || 'TSLA';
  const company = COMPANIES.find(c => c.ticker.toLowerCase() === ticker.toLowerCase())
    || COMPANIES.find(c => c.id === 'tsla');

  if (!company) return;

  // Update company name/ticker displays
  document.querySelectorAll('[data-company-name]').forEach(el => el.textContent = company.name);
  document.querySelectorAll('[data-company-ticker]').forEach(el => el.textContent = company.ticker);
  document.querySelectorAll('[data-company-exchange]').forEach(el => el.textContent = company.exchange);
  document.querySelectorAll('[data-company-country]').forEach(el => el.textContent = company.country);
  document.querySelectorAll('[data-company-sector]').forEach(el => el.textContent = company.sector);
  document.querySelectorAll('[data-company-price]').forEach(el => el.textContent = `${company.currency === 'EUR' ? '€' : '$'}${company.sharePrice.toFixed(2)}`);

  // Update page title
  document.title = `${company.name} (${company.ticker}) AI Equity Report | Valuatum`;

  trackEvent('preview_viewed', { ticker: company.ticker, exchange: company.exchange });
})();

// ── Revisions choice modal (shared by every "buy report" entry point below) ──
// Lets a buyer pick standard vs. "+ Revisions" before checkout starts. Built
// lazily as a single reused overlay, since it needs to appear on 1000+
// generated pages with per-trigger pricing rather than being baked into
// every page's markup.
function formatEurAmount(cents) {
  var amount = cents / 100;
  return '€' + amount.toFixed(Number.isInteger(amount) ? 0 : 2);
}

// kind: 'ready' | 'fresh' | 'free'. A free report has no base price — the
// buyer pays for the revisions alone — so its tier is the whole purchase.
function getRevisionsChoice(kind, revisable) {
  var pricing = window.SITE_PUBLIC_PRICING;
  var unavailable = { available: false };
  if (!pricing || !pricing.revisionsEnabled) return unavailable;
  if ((kind === 'ready' || kind === 'free') && revisable === false) return unavailable;
  var base = kind === 'fresh' ? pricing.fresh : kind === 'free' ? { unitAmount: 0 } : pricing.ready;
  var tier = kind === 'fresh' ? pricing.freshRevisions : kind === 'free' ? pricing.freeRevisions : pricing.readyRevisions;
  if (!base || !tier) return unavailable;
  return {
    available: true,
    basePrice: base.unitAmount,
    revisionsPrice: tier.unitAmount,
    revisionsCount: tier.included || pricing.revisionsIncluded || 2,
  };
}

function closeRevisionsModal() {
  var modal = document.getElementById('revisionsModal');
  if (modal) modal.classList.remove('open');
}

function openRevisionsModal(choice, onChoose) {
  var modal = document.getElementById('revisionsModal');
  if (!modal) {
    modal = document.createElement('div');
    modal.className = 'modal-overlay';
    modal.id = 'revisionsModal';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-labelledby', 'revisionsModalTitle');
    modal.innerHTML =
      '<div class="modal">' +
        '<div class="modal-close" id="revisionsModalClose">&times;</div>' +
        '<div class="modal-title" id="revisionsModalTitle">Choose your report</div>' +
        '<div class="modal-body" id="revisionsModalBody">Buy the standard report, or add report revisions now.</div>' +
        '<div class="modal-options">' +
          '<label class="modal-option"><input type="radio" name="revisionsChoice" value="0">' +
            '<span class="modal-option-text"><span class="modal-option-title"><span>Standard</span><span id="revisionsModalBasePrice"></span></span>' +
            '<span class="modal-option-desc">The complete AI equity report, delivered by email.</span></span></label>' +
          '<label class="modal-option"><input type="radio" name="revisionsChoice" value="1">' +
            '<span class="modal-option-text"><span class="modal-option-title"><span>+ Revisions</span><span id="revisionsModalRevisionsPrice"></span></span>' +
            '<span class="modal-option-desc" id="revisionsModalRevisionsDesc"></span></span></label>' +
        '</div>' +
        '<button type="button" class="btn btn-primary modal-submit" id="revisionsModalContinue">Continue to checkout</button>' +
      '</div>';
    document.body.appendChild(modal);

    modal.addEventListener('click', function (e) { if (e.target === modal) closeRevisionsModal(); });
    modal.querySelector('#revisionsModalClose').addEventListener('click', closeRevisionsModal);
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && modal.classList.contains('open')) closeRevisionsModal();
    });
    modal.querySelectorAll('.modal-option').forEach(function (option) {
      option.addEventListener('click', function () {
        modal.querySelectorAll('.modal-option').forEach(function (o) { o.classList.remove('selected'); });
        option.classList.add('selected');
      });
    });
  }

  // Two buttons on a catalog page open the same modal, so without the company in
  // it there is nothing on screen saying which report is about to be bought.
  modal.querySelector('#revisionsModalTitle').textContent =
    choice.company ? 'Choose your ' + choice.company + ' report' : 'Choose your report';
  modal.querySelector('#revisionsModalBody').textContent = choice.company
    ? 'Buy the standard ' + choice.company + ' report, or add report revisions now.'
    : 'Buy the standard report, or add report revisions now.';
  modal.querySelector('#revisionsModalBasePrice').textContent = formatEurAmount(choice.basePrice);
  modal.querySelector('#revisionsModalRevisionsPrice').textContent = formatEurAmount(choice.revisionsPrice);
  modal.querySelector('#revisionsModalRevisionsDesc').textContent =
    'Includes ' + choice.revisionsCount + ' report-revision requests after delivery. Describe a change in plain ' +
    'language and we\'ll update the forecast and regenerate the report.';

  modal.querySelectorAll('.modal-option').forEach(function (option, i) {
    option.classList.toggle('selected', i === 0);
    option.querySelector('input').checked = i === 0;
  });

  // Overwriting .onclick (rather than addEventListener) keeps this a single
  // handler even though the same modal element is reused across many opens.
  modal.querySelector('#revisionsModalContinue').onclick = function () {
    var checked = modal.querySelector('input[name="revisionsChoice"]:checked');
    closeRevisionsModal();
    onChoose(checked && checked.value === '1');
  };

  modal.classList.add('open');
}

// The server's own reason when it gave one ("Report not found", "This report
// does not support revisions"): the bare apology hid what was actually wrong.
function checkoutFailureMessage(reason) {
  var base = 'Could not start checkout. Please try again or contact contact26@valuatum.com.';
  return reason ? 'Could not start checkout: ' + reason + '\n\nPlease try again or contact contact26@valuatum.com.' : base;
}

// ── "Generate fresh report" button (generated company/coverage pages) ─────────
// Entry point into the fresh-report pipeline. The button carries the covered
// company's real SYMBOL.EXCHANGE ticker; exchange/country are derived server-side
// from the ticker suffix, and Stripe Checkout collects the buyer email. The
// coverage price is set server-side (source: 'coverage'), never from the client.
(function initGenerateReportButton() {
  var buttons = document.querySelectorAll('[data-generate-report]');
  if (!buttons.length) return;

  async function submitFreshReport(btn, company, ticker, withRevisions) {
    var label = btn.textContent;
    btn.dataset.loading = '1';
    btn.dataset.originalLabel = label;
    btn.style.pointerEvents = 'none';
    btn.style.opacity = '0.7';
    btn.textContent = 'Redirecting to secure checkout...';
    trackEvent('fresh_report_order_started', { company: company, ticker: ticker, source: 'coverage', withRevisions: withRevisions });

    try {
      var res = await fetch('/api/create-fresh-checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          company: company, ticker: ticker, source: 'coverage', withRevisions: withRevisions,
          returnTo: location.pathname,
        }),
      });
      var data = await res.json();
      if (data && data.url) {
        trackEvent('stripe_checkout_clicked', { type: 'fresh', company: company, source: 'coverage' });
        window.location.href = data.url;
        return;
      }
      var reason = data && data.error;
    } catch (err) { /* fall through to reset below */ }

    btn.dataset.loading = '';
    btn.style.pointerEvents = '';
    btn.style.opacity = '';
    btn.textContent = label;
    alert(checkoutFailureMessage(reason));
  }

  buttons.forEach(function (btn) {
    btn.addEventListener('click', function (e) {
      e.preventDefault();
      var company = btn.getAttribute('data-company') || '';
      var ticker = btn.getAttribute('data-ticker') || '';
      if (!company || !ticker) return;
      if (btn.dataset.loading === '1') return;

      var choice = getRevisionsChoice('fresh');
      choice.company = company;
      if (choice.available) {
        openRevisionsModal(choice, function (withRevisions) { submitFreshReport(btn, company, ticker, withRevisions); });
      } else {
        submitFreshReport(btn, company, ticker, false);
      }
    });
  });
})();

// Direct Stripe checkout entry points on generated company pages.
async function submitReadyReportCheckout(link, reportId, withRevisions) {
  var label = link.textContent;
  link.dataset.loading = '1';
  link.dataset.originalLabel = label;
  link.style.pointerEvents = 'none';
  link.style.opacity = '0.7';
  link.textContent = 'Redirecting to secure checkout...';
  trackEvent('ready_report_checkout_started', { reportId: reportId, source: 'company_page', withRevisions: withRevisions });

  try {
    // A signed-in member's revisions go through the members API, which ties the
    // purchase to their account. If that door is shut the sale still goes through.
    var res = withRevisions && localStorage.memberToken
      ? await fetch(
        (/^(www\.)?aiequityreports\.com$/.test(location.hostname) ? 'https://members.aiequityreports.com' : 'https://members-test.aiequityreports.com')
          + '/billing/report-revisions-checkout', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', authorization: 'Bearer ' + localStorage.memberToken },
          body: JSON.stringify({ reportId: reportId }),
        }).catch(function () { return null; })
      : null;
    if (!res || res.status === 401 || res.status === 404) {
      res = await fetch('/api/create-checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reportId: reportId, withRevisions: withRevisions }),
      });
    }
    var data = await res.json();
    if (data && data.url) {
      trackEvent('stripe_checkout_clicked', { type: 'ready', reportId: reportId, source: 'company_page' });
      window.location.href = data.url;
      return;
    }
    var reason = data && data.error;
  } catch (err) { /* fall through to reset below */ }

  link.dataset.loading = '';
  link.style.pointerEvents = '';
  link.style.opacity = '';
  link.textContent = label;
  alert(checkoutFailureMessage(reason));
}

function bindReadyReportCheckoutLink(link) {
  var href = link.getAttribute('href') || '';
  var match = href.match(/#report-([^#?&]+)/);
  if (!match) return;
  var reportId = match[1];
  var revisable = link.getAttribute('data-revisable') === '1';

  link.addEventListener('click', function (e) {
    e.preventDefault();
    if (link.dataset.loading === '1') return;

    var choice = getRevisionsChoice('ready', revisable);
    choice.company = link.getAttribute('data-company') || (document.querySelector('[data-generate-report]') || {}).getAttribute?.('data-company') || '';
    if (choice.available) {
      openRevisionsModal(choice, function (withRevisions) { submitReadyReportCheckout(link, reportId, withRevisions); });
    } else {
      submitReadyReportCheckout(link, reportId, false);
    }
  });
}

// "Add revisions" on a free report (report page and catalog card). There is
// no standard/plus choice to make: the report is already free, so the button
// is the whole offer and goes straight to checkout. Buttons are baked hidden
// and only appear once live pricing confirms the tier is on sale.
(function initFreeReportRevisionsButtons() {
  var buttons = document.querySelectorAll('[data-buy-revisions]');
  if (!buttons.length) return;

  function reveal() {
    var choice = getRevisionsChoice('free', true);
    buttons.forEach(function (btn) {
      if (!choice.available) { btn.hidden = true; return; }
      if (btn.dataset.loading !== '1') {
        btn.textContent = 'Create a revision \u2014 ' + formatEurAmount(choice.revisionsPrice);
      }
      btn.hidden = false;
    });
  }

  buttons.forEach(function (btn) {
    btn.addEventListener('click', function (e) {
      e.preventDefault();
      if (btn.dataset.loading === '1') return;
      submitReadyReportCheckout(btn, btn.getAttribute('data-buy-revisions'), true);
    });
  });

  reveal();
  window.addEventListener('site:pricing', reveal);
})();

(function initCompanyPageCheckoutLinks() {
  document.querySelectorAll('a[href*="/reports.html#report-"], a[href^="reports.html#report-"]')
    .forEach(bindReadyReportCheckoutLink);

  document.querySelectorAll('a[href="#generate"]').forEach(function (link) {
    if (!/generate/i.test(link.textContent || '')) return;
    link.addEventListener('click', function (e) {
      var checkoutButton = document.querySelector('[data-generate-report]');
      if (!checkoutButton) return;
      e.preventDefault();
      checkoutButton.click();
    });
  });
})();

// Keep visible sales-page prices in sync with Stripe product default prices.
(function initStripeBackedPublicPricing() {
  var fallbackPricing = {
    ready: { label: '\u20ac20.00', shortLabel: '\u20ac20' },
    fresh: { label: '\u20ac50.00', shortLabel: '\u20ac50' },
  };
  window.SITE_PUBLIC_PRICING = fallbackPricing;

  function replacePriceText(text, pricing) {
    return String(text || '')
      .replace(/\u20ac20\.00/g, pricing.ready.label)
      .replace(/\u20ac20(?![\d.])/g, pricing.ready.shortLabel)
      .replace(/\u20ac50\.00/g, pricing.fresh.label)
      .replace(/\u20ac50(?![\d.])/g, pricing.fresh.shortLabel);
  }

  function applyPricing(pricing) {
    if (!pricing || !pricing.ready || !pricing.fresh) return;
    window.SITE_PUBLIC_PRICING = pricing;

    var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode: function (node) {
        var parent = node.parentElement;
        if (!parent || ['SCRIPT', 'STYLE', 'NOSCRIPT'].includes(parent.tagName)) {
          return NodeFilter.FILTER_REJECT;
        }
        return /(\u20ac20|\u20ac50)/.test(node.nodeValue)
          ? NodeFilter.FILTER_ACCEPT
          : NodeFilter.FILTER_SKIP;
      },
    });

    var nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    nodes.forEach(function (node) {
      node.nodeValue = replacePriceText(node.nodeValue, pricing);
    });

    // The "+ Revisions" prices and round counts: <span data-price="freshRevisions">
    // and <span data-included="freshRevisions"> carry the kind they show.
    document.querySelectorAll('[data-price]').forEach(function (el) {
      var p = pricing[el.getAttribute('data-price')];
      if (p && p.shortLabel) el.textContent = p.shortLabel;
    });
    document.querySelectorAll('[data-included]').forEach(function (el) {
      var p = pricing[el.getAttribute('data-included')];
      if (p && p.included) el.textContent = String(p.included);
    });

    window.dispatchEvent(new CustomEvent('site:pricing', { detail: pricing }));
  }

  window.applyStripeBackedPricing = applyPricing;
  window.SITE_PUBLIC_PRICING_PROMISE = fetch('/api/pricing')
    .then(function (res) { return res.ok ? res.json() : null; })
    .then(function (pricing) {
      if (pricing) applyPricing(pricing);
      return pricing || fallbackPricing;
    })
    .catch(function () { return fallbackPricing; });
})();

// ── Story: one real revision, step by step ──────────────────────────
// Figures from UPM's base report of 28 October 2026 (UPM_28102026_2.pdf, the
// free UPM report) and the revision delivered on 29 October 2026
// (UPM_29102026_rev-6Bj2EZE5.pdf). Each step sets the headline figure, the
// caption and every row; the bars scale to the largest value in that step.
const STORIES = {
  upm: {
    rows: ['Pulp and timber', 'Adhesive materials', 'Electricity', 'Forestry and renewables',
      'Specialty papers', 'Graphic paper', 'Biochemicals', 'Debt and other claims, less cash'],
    claims: 7,
    focus: 2,
    quote: 'Update the report so Electricity is valued against generation peers only: drop E.ON (mostly regulated networks) and use the Verbund–Fortum median, 15.7x 2028 EBIT. Carry the change through the rest of the report.',
    cite: 'The analyst’s instruction, 29 October 2026',
    steps: [
      { tab: 'Price', label: 'UPM share price, 28 October 2026', num: '€23.0',
        caption: 'The report starts from what investors pay for UPM today.',
        muted: true },
      { tab: 'Model', label: 'UPM share price, 28 October 2026', num: '€23.0',
        caption: 'Valuatum’s model holds UPM’s reported figures and analysts’ forecasts. Each business gets its share of the 2028 operating profit.',
        values: [410, 196, 172, 71, 195, 288, null, null],
        text: ['€410m', '€196m', '€172m', '€71m', '€195m', '€288m', '–', ''],
        subs: ['', '', '', '', '', '', 'barely sells anything yet', ''],
        hide: [7] },
      { tab: 'Base report', label: 'UPM share price, 28 October 2026', num: '€23.0',
        caption: 'The AI report values each business at its peers’ multiple. The parts add up to today’s price. No target, no rating.',
        values: [7.0, 4.9, 4.0, 3.8, 3.7, 3.3, 1.8, 5.5],
        text: ['7.0', '4.9', '4.0', '3.8', '3.7', '3.3', '1.8', '−5.5'],
        subs: ['9× 2028 profit', '13× 2028 profit', '12× 2028 profit', 'the €2bn the company reports',
          '10× 2028 profit', '6× 2028 profit', 'needs €1.1bn of sales by 2035', 'end of 2026, as forecast'] },
      { tab: 'Instruction', analyst: true, label: 'UPM share price, 28 October 2026', num: '€23.0',
        caption: 'An analyst disagrees with one multiple and writes the change down in plain language.',
        quote: true, focus: true },
      { tab: 'Revised report', result: true, label: '12-month target, 28 October 2027', num: '€24.3',
        delta: '+5.5% on the €23.0 share price',
        caption: 'The model runs again. Electricity rises to €5.1 a share, and the businesses the analyst left alone keep the market’s view.',
        quote: true, changed: [2, 6],
        values: [7.0, 4.9, 5.1, 3.8, 3.7, 3.3, 2.0, 5.5],
        text: ['7.0', '4.9', '5.1', '3.8', '3.7', '3.3', '2.0', '−5.5'],
        subs: ['9× 2028 profit', '13× 2028 profit', '15.7× 2028 profit', 'the €2bn the company reports',
          '10× 2028 profit', '6× 2028 profit', 'needs €1.1bn of sales by 2035', 'end of 2026, as forecast'] },
    ],
  },
};

(function initStory() {
  document.querySelectorAll('[data-story]').forEach(root => {
    const story = STORIES[root.dataset.story];
    if (!story) return;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;');

    root.innerHTML = `
      <div class="story-tabs" role="tablist" aria-label="Steps">${story.steps.map((s, i) => `
        <button type="button" role="tab" class="story-tab${s.analyst ? ' is-analyst' : ''}${s.result ? ' is-result' : ''}" aria-selected="false" data-i="${i}"><span class="story-tab-n">${i + 1}</span>${esc(s.tab)}</button>`).join('')}
      </div>
      <div class="story-body">
        <div>
          <div class="story-swap" data-swap>
            <span class="story-label" data-k="label"></span>
            <strong class="story-num" data-k="num"></strong>
            <span class="story-delta" data-k="delta"></span>
            <p class="story-caption" data-k="caption"></p>
          </div>
          <blockquote class="story-quote">“${esc(story.quote)}”<cite>${esc(story.cite)}</cite></blockquote>
        </div>
        <ul class="story-rows">${story.rows.map((name, i) => `
          <li class="story-row${i === story.claims ? ' is-claims' : ''}" style="--i:${i}">
            <span class="story-name">${esc(name)}<span class="story-sub"></span></span>
            <span class="story-bar"><i></i></span>
            <span class="story-val"></span>
          </li>`).join('')}
        </ul>
      </div>`;

    const tabs = [...root.querySelectorAll('.story-tab')];
    const rows = [...root.querySelectorAll('.story-row')];
    const swap = root.querySelector('[data-swap]');
    const field = (k) => root.querySelector(`[data-k="${k}"]`);
    let current = -1;
    let last = {};

    function show(i) {
      if (i === current) return;
      current = i;
      // A step without its own figures keeps the previous step's rows.
      const s = story.steps[i];
      for (let j = i; j >= 0; j--) if (story.steps[j].values) { last = story.steps[j]; break; }
      if (s.muted) last = {};
      tabs.forEach((t, j) => t.setAttribute('aria-selected', String(j === i)));
      // On a narrow screen the tab row scrolls; keep the current step in view.
      const bar = tabs[i].parentElement;
      bar.scrollTo({ left: tabs[i].offsetLeft - (bar.clientWidth - tabs[i].offsetWidth) / 2, behavior: reduce ? 'auto' : 'smooth' });

      swap.classList.add('is-out');
      setTimeout(() => {
        field('label').textContent = s.label;
        field('num').textContent = s.num;
        field('delta').textContent = s.delta || '';
        field('caption').textContent = s.caption;
        swap.classList.remove('is-out');
      }, reduce ? 0 : 180);

      root.classList.toggle('show-quote', Boolean(s.quote));
      const values = last.values || [];
      const max = Math.max(...values.filter(v => v != null), 1);
      rows.forEach((row, j) => {
        const v = values[j];
        row.querySelector('.story-bar i').style.setProperty('--s', v == null ? 0 : (v / max).toFixed(3));
        row.querySelector('.story-val').textContent = (last.text || [])[j] || '';
        row.querySelector('.story-sub').textContent = (last.subs || [])[j] || '';
        row.classList.toggle('is-muted', Boolean(s.muted));
        row.classList.toggle('is-hidden', (last.hide || []).includes(j));
        row.classList.toggle('is-focus', Boolean(s.focus) && j === story.focus);
        row.classList.toggle('is-changed', (s.changed || []).includes(j));
      });
    }

    let timer = null;
    const stop = () => { clearInterval(timer); timer = null; };
    tabs.forEach((t, i) => t.addEventListener('click', () => { stop(); show(i); }));
    root.addEventListener('keydown', (e) => {
      if (!['ArrowRight', 'ArrowLeft'].includes(e.key) || !e.target.classList.contains('story-tab')) return;
      const n = (current + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
      stop(); show(n); tabs[n].focus();
    });
    show(0);

    if (reduce) return;
    // Play through once when the story first comes into view.
    const io = new IntersectionObserver((entries) => {
      if (!entries[0].isIntersecting) return;
      io.disconnect();
      timer = setInterval(() => {
        if (current >= story.steps.length - 1) return stop();
        show(current + 1);
      }, 3400);
    }, { threshold: 0.35 });
    io.observe(root);
  });
})();
