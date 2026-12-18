/* Shared product-family header strip and city picker, v1. Dependency free; no network; no storage.
   One file for the Neighborhood Atlas and Transit Reach: the strip (family mark, product switcher) and the city picker (search,
   grouped by continent, keyboard) behave the same in both. Each app passes its own cities, labels and links.

   Brand.mount(host, {
     product: 'atlas' | 'transit',            which product this page is
     family, labels: {atlas, transit, nav, picker, search, none},
     href: {atlas: () => url|null, transit: () => url|null}    the other product's link for the current place, read when the link is used;
                                                              null hides the link (the city exists in only one product)
     items: [{id, label, sub, group, keys}]   cities (group: English continent name, shown in the page language where Intl can)
     value: id, onPick(id), footer: {label, href} | null, lang
   }) -> { setValue(id), setItems(items), setLabels(labels), setLang(lang), refresh(), close() }
*/
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Brand = api;
})(typeof self !== 'undefined' ? self : typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const VERSION = 1;
  const FAMILY = 'Open City Tools';
  const DEFAULT = { atlas: 'Neighborhoods', transit: 'Transit', nav: 'Product', picker: 'City', search: 'Search cities', none: 'No city matches' };
  // Intl region codes of the continents, so headings follow the page language (UN M49)
  const CONT = { Europe: '150', Asia: '142', Africa: '002', 'North America': '003', 'South America': '005', Oceania: '009' };
  const ORDER = Object.keys(CONT);
  const BY_CONT = {"Europe": ["Austria", "Belarus", "Belgium", "Bulgaria", "Croatia", "Czechia", "Denmark", "Estonia", "Finland", "France", "Germany", "Greece", "Hungary", "Ireland", "Italy", "Latvia", "Lithuania", "Netherlands", "Norway", "Poland", "Portugal", "Romania", "Russia", "Serbia", "Slovakia", "Slovenia", "Spain", "Sweden", "Switzerland", "Ukraine", "United Kingdom"], "Asia": ["Azerbaijan", "Bangladesh", "China", "Georgia", "Hong Kong", "India", "Indonesia", "Iran", "Iraq", "Israel", "Japan", "Kazakhstan", "Malaysia", "Myanmar", "Pakistan", "Philippines", "Qatar", "Saudi Arabia", "Singapore", "South Korea", "Sri Lanka", "Taiwan", "Thailand", "Türkiye", "United Arab Emirates", "Uzbekistan", "Vietnam"], "Africa": ["Algeria", "Angola", "Côte d'Ivoire", "DR Congo", "Egypt", "Ethiopia", "Ghana", "Kenya", "Morocco", "Nigeria", "Senegal", "South Africa", "Tanzania", "Tunisia", "Uganda"], "North America": ["Canada", "Cuba", "Dominican Republic", "Guatemala", "Mexico", "Panama", "United States"], "South America": ["Argentina", "Bolivia", "Brazil", "Chile", "Colombia", "Ecuador", "Peru", "Uruguay", "Venezuela"], "Oceania": ["Australia", "New Zealand"]};
  const COUNTRY = {}; for (const c of Object.keys(BY_CONT)) for (const n of BY_CONT[c]) COUNTRY[n] = c;
  // Istanbul's historic core and most of its people and rail are in Europe; Eastern Thrace is in Europe
  const OVERRIDE = {"istanbul": "Europe", "edirne": "Europe", "kirklareli": "Europe", "tekirdag": "Europe"};
  /** Continent of a city: the same rule Transit Reach used for its picker (src/regions.ts), so both apps group alike. */
  const continentOf = c => OVERRIDE[c.id] || COUNTRY[c.country] || c.region || '';
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  /** Case and accent folding, with Turkish dotless i, so "izmir" finds "İzmir" and "sao" finds "São". */
  const fold = s => String(s).replace(/İ/g, 'i').replace(/ı/g, 'i').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  function groupName(g, lang) {
    try { const n = new Intl.DisplayNames([lang || 'en'], { type: 'region' }).of(CONT[g]); if (n && n !== CONT[g]) return n; } catch (e) { }
    return g;
  }
  /** Items filtered by the query and grouped by continent in a fixed order (a group not in the list goes last); inside a group by country, then city. */
  function group(items, query, lang) {
    const col = new Intl.Collator(lang || 'en');
    const q = fold(query || '').trim();
    const out = new Map();
    for (const it of items) {
      if (q && !fold([it.label, it.sub || '', ...(it.keys || [])].join(' ')).includes(q)) continue;
      const g = it.group || '';
      if (!out.has(g)) out.set(g, []);
      out.get(g).push(it);
    }
    const rank = g => { const i = ORDER.indexOf(g); return i < 0 ? ORDER.length : i; };
    for (const list of out.values()) list.sort((a, b) => col.compare(a.sub || '', b.sub || '') || col.compare(a.label, b.label));
    return [...out.entries()].sort((a, b) => rank(a[0]) - rank(b[0]) || String(a[0]).localeCompare(String(b[0])));
  }

  const MARK = '<svg viewBox="0 0 32 32" aria-hidden="true"><circle cx="16" cy="16" r="11" fill="none" stroke="currentColor" stroke-width="2.6"/><circle cx="16" cy="16" r="4.2" fill="currentColor"/></svg>';
  const CHEV = '<svg viewBox="0 0 10 6" aria-hidden="true"><path d="M1 1l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>';
  let uid = 0;

  function mount(host, cfg) {
    const D = host.ownerDocument;
    let labels = Object.assign({}, DEFAULT, cfg.labels), items = cfg.items || [], value = cfg.value == null ? null : cfg.value, lang = cfg.lang || 'en';
    const id = 'brand-' + (++uid);
    host.classList.add('brand-strip');
    host.setAttribute('role', 'banner');
    host.innerHTML = `<a class="brand-mark" href="${esc(cfg.homeHref || '#')}">${MARK}<b></b></a>
      <nav class="brand-sw"></nav><span class="brand-sp"></span><div class="brand-pick"></div>`;
    const $ = s => host.querySelector(s), nav = $('.brand-sw'), pick = $('.brand-pick');
    $('.brand-mark b').textContent = cfg.family || FAMILY;
    if (!cfg.homeHref) $('.brand-mark').removeAttribute('href');

    /* ---- product switcher: the current product is not a link; the other one only when it has this city ---- */
    const other = cfg.product === 'atlas' ? 'transit' : 'atlas';
    function drawSwitch() {
      nav.setAttribute('aria-label', labels.nav);
      const cur = `<span aria-current="page">${esc(labels[cfg.product])}</span>`;
      const url = cfg.href && cfg.href[other] ? cfg.href[other]() : null;
      const oth = url ? `<a data-p="${other}" href="${esc(url)}">${esc(labels[other])}</a>` : '';
      nav.innerHTML = cfg.product === 'atlas' ? cur + oth : oth + cur;
      // the link is rebuilt from the page's current place when it is about to be used, so it never goes stale
      const a = nav.querySelector('a');
      if (a) for (const ev of ['pointerdown', 'focus', 'mouseenter', 'touchstart', 'contextmenu']) a.addEventListener(ev, () => { const u = cfg.href[other](); if (u) a.href = u; }, { passive: true });
    }

    /* ---- city picker ---- */
    const btn = D.createElement('button'), pop = D.createElement('div'), q = D.createElement('input'), ul = D.createElement('ul'), foot = D.createElement('a');
    btn.type = 'button'; btn.setAttribute('aria-haspopup', 'listbox'); btn.setAttribute('aria-expanded', 'false'); btn.setAttribute('aria-controls', id + '-pop');
    pop.id = id + '-pop'; pop.className = 'brand-pop'; pop.hidden = true;
    q.type = 'search'; q.autocomplete = 'off'; q.spellcheck = false; q.setAttribute('role', 'combobox'); q.setAttribute('aria-expanded', 'true'); q.setAttribute('aria-controls', id + '-list'); q.setAttribute('aria-autocomplete', 'list');
    ul.id = id + '-list'; ul.setAttribute('role', 'listbox');
    foot.className = 'f'; foot.hidden = true; foot.target = '_blank'; foot.rel = 'noopener';
    pop.append(q, ul, foot); pick.append(btn, pop);
    let flat = [], active = -1;
    const cur = () => items.find(i => i.id === value);
    function drawBtn() {
      const c = cur();
      btn.innerHTML = `<span></span>${CHEV}`;
      btn.firstChild.textContent = c ? c.label : labels.picker;
      btn.setAttribute('aria-label', `${labels.picker}: ${c ? c.label : ''}`);
      q.placeholder = labels.search; q.setAttribute('aria-label', labels.search);
      if (cfg.footer) { foot.textContent = cfg.footer.label; foot.href = cfg.footer.href; foot.hidden = false; } else foot.hidden = true;
    }
    function drawList() {
      const groups = group(items, q.value, lang);
      flat = [];
      let h = '';
      for (const [g, list] of groups) {
        if (g) h += `<li class="g" role="presentation">${esc(groupName(g, lang))}</li>`;
        for (const it of list) {
          h += `<li class="o" role="option" id="${id}-o${flat.length}" data-i="${flat.length}"${it.id === value ? ' data-cur="1" aria-current="true"' : ''}><span>${esc(it.label)}</span>${it.sub ? `<small>${esc(it.sub)}</small>` : ''}</li>`;
          flat.push(it);
        }
      }
      ul.innerHTML = flat.length ? h : `<p>${esc(labels.none)}</p>`;
      setActive(flat.length ? Math.max(0, flat.findIndex(i => i.id === value)) : -1, !q.value);
    }
    function setActive(i, scroll) {
      active = i;
      for (const o of ul.querySelectorAll('li.o')) o.setAttribute('aria-selected', String(+o.dataset.i === i));
      const el = i >= 0 ? ul.querySelector(`[data-i="${i}"]`) : null;
      if (el) { q.setAttribute('aria-activedescendant', el.id); if (scroll !== false) el.scrollIntoView({ block: 'nearest' }); } else q.removeAttribute('aria-activedescendant');
    }
    function open() { pop.hidden = false; btn.setAttribute('aria-expanded', 'true'); q.value = ''; drawList(); q.focus(); }
    function close(back) { if (pop.hidden) return; pop.hidden = true; btn.setAttribute('aria-expanded', 'false'); if (back) btn.focus(); }
    function choose(i) { const it = flat[i]; if (!it) return; close(true); if (it.id !== value && cfg.onPick) cfg.onPick(it.id); }
    btn.addEventListener('click', () => (pop.hidden ? open() : close(true)));
    btn.addEventListener('keydown', e => { if (e.key === 'ArrowDown' && pop.hidden) { e.preventDefault(); open(); } });
    q.addEventListener('input', drawList);
    q.addEventListener('keydown', e => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); if (flat.length) setActive((active + (e.key === 'ArrowDown' ? 1 : -1) + flat.length) % flat.length); }
      else if (e.key === 'Home' || e.key === 'End') { if (!q.value) { e.preventDefault(); setActive(e.key === 'Home' ? 0 : flat.length - 1); } }
      else if (e.key === 'Enter') { e.preventDefault(); choose(active); }
      else if (e.key === 'Escape') { e.preventDefault(); close(true); }
      else if (e.key === 'Tab') close(false);
    });
    ul.addEventListener('click', e => { const o = e.target.closest('li.o'); if (o) choose(+o.dataset.i); });
    ul.addEventListener('mousemove', e => { const o = e.target.closest('li.o'); if (o && +o.dataset.i !== active) setActive(+o.dataset.i, false); });
    D.addEventListener('pointerdown', e => { if (!pop.hidden && !pick.contains(e.target)) close(false); });

    function refresh() { drawSwitch(); drawBtn(); if (!pop.hidden) drawList(); }
    refresh();
    return {
      setValue(v) { value = v; refresh(); },
      setItems(v) { items = v; refresh(); },
      setLabels(l) { labels = Object.assign({}, labels, l); refresh(); },
      setLang(l) { lang = l; refresh(); },
      refresh, close: () => close(false),
    };
  }
  return { VERSION, FAMILY, mount, fold, group, groupName, continentOf };
});
