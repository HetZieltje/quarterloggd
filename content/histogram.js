/* Quarterloggd — shared Personal Ratings histogram treatment
 *
 * The quarter-bar painting pass both histogram callers used to carry
 * separately: content/own-profile.js refinePersonalRatings (own profile,
 * counts parsed from the page and moved by local exact values) and
 * content/foreign.js renderGraph (foreign profile, counts moved by the
 * fetched exact-quarter map). Each caller keeps its data preparation, its
 * bail-outs and its console lines; this module only treats the columns it
 * is pointed at: second native bar, per-quarter heights, the pixel-exact
 * geometry, full-height hover/click wiring, the axis-legend rewrite, and
 * the undo that restores the native shape.
 *
 * Loaded after content/geometry.js and before the content layer
 * (content/client.js, content/own-profile.js, content/foreign.js)
 * in the isolated-world content_scripts array, exposing
 * window.__bgdQSHistogram. Plain IIFE with its own load guard, mirroring
 * content/geometry.js.
 *
 * CHROME GOTCHA: a JS file listed in two content_scripts entries is
 * injected only once, into the first matching world. This file is listed
 * ONCE, in the isolated-world entry only — never share it across worlds.
 */
(() => {
  'use strict';
  if (window.__bgdQSHistogramFileLoaded) return;
  window.__bgdQSHistogramFileLoaded = true;
  try { if (globalThis.QS2Debug) globalThis.QS2Debug.log('histogram.load', { url: location.href }); } catch (_) { /* debug hook is best-effort */ }

  // Compare-before-write for bar styles: an unchanged value performs no
  // CSSOM write, so the style observer settles instead of seeing our own
  // repaint as a fresh mutation batch (the foreign renderGraph rule,
  // applied to both callers).
  function setBarStyle(el, prop, value) {
    if (el.style[prop] !== value) el.style[prop] = value;
  }

  // Hover fallback cache (opt-in per caller via opts.cacheTip): the visible
  // tippy content node found by the last full-document scan, reused for
  // 250 ms so a drag across the chart costs one scan per tooltip settle
  // instead of one per mousemove. Only a found, still-connected node is
  // cached; a miss always rescans.
  let tipContentCache = null;
  let tipContentCacheAt = 0;

  // Full-height anchor hover/click wiring. The hitbox is the anchor, like
  // the native bars, not the painted bar height: the pointer's x position
  // picks the quarter (left half = lower), so hovering anywhere in the
  // column always matches a bar and stale text cannot stick. The site can
  // re-render the anchor's bars/href after this wiring ran, so every event
  // re-reads the CURRENT column bin and bar nodes, never the closure's.
  // opts.onClickIntent (own-profile caller only) receives the clicked
  // quarter value after the href rewrite; opts.cacheTip enables the
  // bounded tippy-content fallback scan above.
  function wireHover(a, col, qc, opts) {
    // A node PROPERTY, not a data attribute: Turbo's page cache restores
    // attributes but not listeners, so an attribute guard would leave
    // restored anchors permanently unwired.
    a.__qsTipWired = true;
    const onMove = ev => {
      const rect = a.getBoundingClientRect();
      if (rect.width <= 0) return;
      const mNow = /rating:(\d+)/.exec(a.getAttribute('href') || '');
      const nNow = mNow ? parseInt(mNow[1], 10) : 0;
      const barsNow = [...a.querySelectorAll('.bar-h')];
      if (!nNow || !barsNow[0] || !barsNow[1]) return;
      const qiRaw = (ev.clientX - rect.left) >= rect.width / 2 ? 2 * nNow : 2 * nNow - 1;
      // 0.25 is no longer a rating - the lowest slot reads 0.5.
      const qi = Math.max(2, qiRaw);
      // The hover colour follows the pointer's x (which half of the column)
      // at ANY y - stock lights the bar from the column hover, not just
      // over the painted rectangle, so a short bar lights up anywhere in
      // its half-column. The lowest column's single 0.5 bar lives on the
      // LEFT half, so any pointer x in that column lights barsNow[0].
      const hoverIdx = nNow === 1 ? 0 : Math.min(1, Math.max(0, qi - (2 * nNow - 1)));
      barsNow[0].classList.toggle('qs-hover', hoverIdx === 0);
      barsNow[1].classList.toggle('qs-hover', hoverIdx === 1);
      // Read the CURRENT snapshot from the anchor - the closure's qc is
      // stale after an in-page re-rating / re-render pass.
      const qcNow = a.__qsQc || qc;
      // Resolve the popper robustly: the reference's own aria-describedby
      // link first (per tippy's wiring), then any actually-visible tippy
      // box (computed style, not an inline regex).
      const findContent = () => {
        for (const ref of [a, col]) {
          const pid = ref.getAttribute('aria-describedby');
          const popper = pid && document.getElementById(pid);
          const c = popper && popper.querySelector('.tippy-content');
          if (c) return c;
        }
        if (opts.cacheTip) {
          const now = Date.now();
          if (tipContentCache && tipContentCache.isConnected && now - tipContentCacheAt <= 250) {
            return tipContentCache;
          }
          const box = [...document.querySelectorAll('.tippy-box')].find(b => {
            const cs = getComputedStyle(b);
            const root = b.parentElement;
            const rcs = root ? getComputedStyle(root) : null;
            return cs.visibility !== 'hidden' && cs.display !== 'none' &&
              (!rcs || (rcs.visibility !== 'hidden' && rcs.display !== 'none'));
          });
          const found = box ? box.querySelector('.tippy-content') : null;
          if (found) { tipContentCache = found; tipContentCacheAt = now; }
          return found;
        }
        const box = [...document.querySelectorAll('.tippy-box')].find(b => {
          const cs = getComputedStyle(b);
          const root = b.parentElement;
          const rcs = root ? getComputedStyle(root) : null;
          return cs.visibility !== 'hidden' && cs.display !== 'none' &&
            (!rcs || (rcs.visibility !== 'hidden' && rcs.display !== 'none'));
        });
        return box ? box.querySelector('.tippy-content') : null;
      };
      const content = findContent();
      if (!content) return;
      const cnt = qcNow[qi] || 0;
      const total = qcNow.reduce((x, y) => x + y, 0) || 1;
      const stars = qi / 4;
      const shown = qi % 2 === 0 ? stars.toFixed(1) : stars.toFixed(2);
      content.textContent = cnt + ' | ' + shown + ' \u2605 Ratings (' + (cnt / total * 100).toFixed(1) + '%)';
    };
    // A click on a quarter bar is the quarter-capable filter request: the
    // anchor still navigates to the native rating view; point it at the
    // clicked quarter's own server bin carrying the exact quarter in the
    // URL (?qs=), so the view survives reload/share. The native href is
    // restored when no navigation follows (the click was intercepted).
    const onClick = ev => {
      // Keyboard activation (detail 0, clientX 0) has no pointer position -
      // never guess a quarter from it. Only a plain primary click navigates
      // this tab; modified clicks open elsewhere and must not poison it.
      if (ev.detail === 0) return;
      if (ev.defaultPrevented || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
      const rect = a.getBoundingClientRect();
      if (rect.width <= 0) return;
      const mNow = /rating:(\d+)/.exec(a.getAttribute('href') || '');
      const nNow = mNow ? parseInt(mNow[1], 10) : 0;
      if (!nNow) return;
      const qiClick = (ev.clientX - rect.left) >= rect.width / 2 ? 2 * nNow : 2 * nNow - 1;
      const v = Math.max(2, qiClick) / 4;
      // The left quarter of column n has bin n-1, but the anchor targets
      // rating:n. Point the (existing) link at the clicked quarter's own
      // server bin so the intent can actually match on arrival.
      const bin = Math.max(1, Math.min(10, Math.floor(v * 2)));
      const href = a.getAttribute('href') || '';
      if (/rating:\d+/.test(href)) {
        const u = new URL(href.replace(/rating:\d+/, 'rating:' + bin), location.origin);
        u.searchParams.set('qs', String(v));
        const rewritten = u.pathname + u.search + u.hash; // keep the fragment
        a.setAttribute('href', rewritten);
        setTimeout(() => {
          if (a.isConnected && a.getAttribute('href') === rewritten) a.setAttribute('href', href);
        }, 0);
      }
      // Own-profile caller only: record the intent for the picker path
      // (the site builds the URL from the form there).
      if (opts.onClickIntent) opts.onClickIntent(v);
    };
    // Clear the hover colour when the pointer leaves the column so a bar
    // never stays lit after the mouse moves off it.
    const onLeave = () => {
      a.querySelectorAll('.bar-h').forEach(b => b.classList.remove('qs-hover'));
    };
    a.addEventListener('mousemove', onMove);
    a.addEventListener('click', onClick);
    a.addEventListener('mouseleave', onLeave);
    // Keep the handler references on the anchor keyed by event name: undo
    // removes exactly these listeners, so a toggle off/on cycle cannot stack
    // a fresh handler set (the old ones closed over bars undo already removed).
    a.__qsTipHandlers = { mousemove: onMove, click: onClick, mouseleave: onLeave };
  }

  // Treat one histogram column against the prepared quarter counts qc
  // (index 1..20 = 0.25-star..5-star). Returns the number of painted
  // (non-zero) quarters, 0 when the column is skipped or malformed.
  // opts.fillBars: create bars until the column holds two (own-profile
  // caller); without it, add one bar if needed. If a column still lacks two,
  // remove only the bars this pass added and leave the column untouched.
  // opts.cacheTip / opts.onClickIntent: see wireHover.
  function treatColumn(col, qc, opts) {
    opts = opts || {};
    const a = col.querySelector('a[href]');
    if (!a) return 0;
    const m = /rating:(\d+)/.exec(a.getAttribute('href') || '');
    const n = m ? parseInt(m[1], 10) : 0;
    if (n < 1 || n > 10) return 0;
    a.__qsQc = qc; // current snapshot for the hover handler
    if (a.getAttribute('data-qs-quarters') !== '1') a.setAttribute('data-qs-quarters', '1');
    let bars = [...a.querySelectorAll('.bar-h')];
    const initialBarCount = bars.length;
    // Undo contract: preserve the native first-bar shape before the first
    // treatment write. Node properties - the nodes live and die with the
    // document and Turbo restores neither properties nor listeners.
    if (!a.__qsGraphSeed) {
      a.__qsGraphSeed = {
        synthetic: bars.length === 0,
        height: bars[0] ? bars[0].style.height || '' : '',
        empty: bars[0] ? bars[0].classList.contains('empty') : false,
        width: bars[0] ? bars[0].style.width || '' : '',
        left: bars[0] ? bars[0].style.left || '' : '',
        colFlex: col.style.flex || '',
      };
    }
    if (opts.fillBars) {
      // An anchor with ZERO native bars ends up with exactly two here.
      while (bars.length < 2) {
        const b2 = document.createElement('div');
        b2.className = 'bar-h empty';
        a.appendChild(b2);
        bars = [...a.querySelectorAll('.bar-h')];
      }
    } else if (bars.length < 2) {
      // Second bar in the SAME native style (same class, same look).
      const b2 = document.createElement('div');
      b2.className = 'bar-h empty';
      a.appendChild(b2);
      bars = [...a.querySelectorAll('.bar-h')];
    }
    if (!bars[0] || !bars[1]) {
      // Malformed column: remove any synthetic bar added above and leave the
      // column untouched instead of throwing out of the whole pass.
      bars.slice(initialBarCount).forEach(b => b.remove());
      a.removeAttribute('data-qs-quarters');
      delete a.__qsQc;
      delete a.__qsGraphSeed;
      return 0;
    }
    // Scale by the largest DISPLAYED quarter count, i.e. after the
    // caller's count moves: the peak quarter bar then fills the widget
    // exactly like the native single-bar histogram (scaling by the
    // pre-split column max left the split peak at a fraction of the
    // height). No bar can overflow: max is taken over the same qc the
    // bars below read.
    const max = Math.max(1, ...qc.slice(1));
    // The lowest column holds only ONE real quarter (0.5): its lower slot
    // (0.25) is never a rating. Put the 0.5 bar on the LEFT half so it sits
    // flush at the column's left edge like stock's first bar, and leave the
    // dead 0.25 slot on the right - the user caught the empty space to the
    // LEFT of the 0.5 bar while it sat on the right half.
    const qis = n === 1 ? [2, 1] : [2 * n - 1, 2 * n];
    let painted = 0;
    qis.forEach((qi, idx) => {
      const bar = bars[idx];
      if (!bar) return;
      const c = qc[qi] || 0;
      if (c > 0) painted++;
      setBarStyle(bar, 'height', (c === 0 ? 1 : Math.max(1, c / max * 100)).toFixed(1) + '%');
      bar.classList.toggle('empty', c === 0);
    });
    // Geometry (bar width/left, column width) lives in layoutHistogram below:
    // it needs the whole column set and the host width to compute one shared
    // integer bar width, so treatColumn only paints heights and wires hover.
    if (!a.__qsTipWired) wireHover(a, col, qc, opts);
    return painted;
  }

  // ---- deterministic integer-pixel layout -------------------------------
  // The host width, the number of bars and the seam are all known, so every
  // bar gets a whole-pixel width and every seam exactly SEAM pixels, computed
  // from the width with plain maths. The old model used percentages
  // (calc(50% - 2px)), which the browser resolves against the device pixel
  // grid at layout time, so the same page rounded differently on every monitor
  // and scaling. Whole CSS pixels computed here render identically on every
  // monitor and device pixel ratio for a given width. Re-applied on resize.
  const SEAM = 2; // the stock seam, in whole CSS pixels
  let lastLayout = null; // { host, cols } so the resize listener can re-apply

  // Bar slots a column paints: the lowest column (rating 1 = 0.5 star) holds
  // ONE real quarter, every other column holds two.
  function columnSlots(col) {
    const a = col.querySelector('a[href]');
    // A native quarter column always holds exactly one bar.
    if (a && a.getAttribute('data-qs-native')) return 1;
    const m = a && /rating:(\d+)/.exec(a.getAttribute('href') || '');
    const n = m ? parseInt(m[1], 10) : 0;
    return n === 1 ? 1 : 2;
  }

  function applyLayout(host, cols) {
    const cs = getComputedStyle(host);
    const hostW = host.clientWidth -
      (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
    if (hostW <= 0) return;
    // Contiguous columns: the whole seam lives in the bar insets below.
    host.style.columnGap = '0';
    host.style.gap = '0';
    const slots = cols.map(columnSlots);
    const totalSlots = slots.reduce((x, y) => x + y, 0);
    if (totalSlots <= 0) return;
    const totalSeams = totalSlots - 1;
    // One shared integer bar width for every bar. The leftover pixels (fewer
    // than one per bar) go to the first bars one pixel wider each, so the row
    // fills the host exactly while every seam stays the same SEAM pixels.
    const b = Math.max(1, Math.floor((hostW - totalSeams * SEAM) / totalSlots));
    const rem = hostW - (totalSlots * b + totalSeams * SEAM);
    const last = cols.length - 1;
    let unit = 0;
    cols.forEach((col, ci) => {
      const sc = slots[ci];
      let sumBar = 0;
      for (let s = 0; s < sc; s++) sumBar += b + (unit + s < rem ? 1 : 0);
      // Column width = its bars + the seams it owns: one between its bars and
      // one trailing seam to the next column (the last column has none).
      const colW = sumBar + sc * SEAM - (ci === last ? SEAM : 0);
      const a = col.querySelector('a[href]');
      const bars = a ? [...a.querySelectorAll('.bar-h')] : [];
      if (a) setBarStyle(a, 'position', 'relative');
      let off = 0;
      for (let s = 0; s < sc; s++) {
        const w = b + (unit + s < rem ? 1 : 0);
        const bar = bars[s];
        if (bar) {
          setBarStyle(bar, 'position', 'absolute');
          setBarStyle(bar, 'bottom', '0');
          setBarStyle(bar, 'left', off + 'px');
          setBarStyle(bar, 'width', w + 'px');
          setBarStyle(bar, 'display', '');
          setBarStyle(bar, 'flex', '');
        }
        off += w + SEAM;
      }
      // The lowest column's dead second slot takes no space.
      if (sc === 1 && bars[1]) {
        setBarStyle(bars[1], 'position', 'absolute');
        setBarStyle(bars[1], 'bottom', '0');
        setBarStyle(bars[1], 'left', '0');
        setBarStyle(bars[1], 'width', '0');
        setBarStyle(bars[1], 'flex', '0 0 0');
      }
      col.style.flex = '0 0 ' + colW + 'px';
      if (!col.classList.contains('qs-eq-col')) col.classList.add('qs-eq-col');
      unit += sc;
    });
  }

  function layoutHistogram(cols) {
    cols = (cols || []).filter(Boolean);
    if (!cols.length) return;
    const host = cols[0].parentElement;
    if (!host) return;
    lastLayout = { host: host, cols: cols };
    applyLayout(host, cols);
  }

  if (typeof window !== 'undefined') {
    window.addEventListener('resize', () => {
      // A visible native tooltip was placed against the old column rects.
      hideNativeTip(false);
      if (lastLayout && lastLayout.host && lastLayout.host.isConnected) {
        applyLayout(lastLayout.host, lastLayout.cols);
        // The native axis labels are placed in pixels against the column
        // rects, so they move with the columns.
        if (lastLayout.axisRow && lastLayout.axisRow.__qsNativeAxis) {
          rewriteAxis(lastLayout.axisRow);
        }
      }
    });
  }

  // ---- native quarter columns (one bar per column) -----------------------
  // The shape the site would ship natively for quarter stars: nineteen equal
  // columns, one bar each, buckets 0.5..5.0 step 0.25. buildNativeColumns
  // replaces the site's ten half-star columns with nineteen one-bar columns;
  // treatNativeColumn paints the single bar and wires whole-column hover and
  // click for that quarter. The integer layout below then gives each column a
  // fixed whole-pixel width with the shared 2px seams.
  function quarterHref(href, qi) {
    const v = qi / 4;
    const bin = Math.max(1, Math.min(10, Math.floor(v * 2)));
    return href.replace(/rating:\d+/, 'rating:' + bin);
  }

  // Native-column tooltip. The site attaches one tippy instance per ORIGINAL
  // column (col._tippy, trigger "mouseenter focus", theme "backloggd"), and
  // the rebuild replaces those columns, so the new quarter columns carry
  // their own popper that mirrors the site's markup and theme exactly: a
  // [data-tippy-root] wrapper holding .tippy-box with data-theme="backloggd",
  // data-animation="shift-away", data-placement="top", plus .tippy-backdrop
  // and .tippy-content, so the site's own tippy CSS styles it identically.
  // The wrapper is fixed-positioned and translated above the column centre,
  // like the site's fixed-strategy popper with its [0, 5] offset. One root
  // lives at a time: entering another column drops the old one at once, and
  // leaving fades it out through the site's own shift-away states and removes
  // it when the transition ends.
  let nativeTipRoot = null;
  let nativeTipSeq = 0;

  // Drop a root now; each hidden root owns its removal timer, so a fast sweep
  // never piles dead roots up behind the live one.
  function removeNativeTip(root) {
    if (root.__qsTimer) { clearTimeout(root.__qsTimer); root.__qsTimer = 0; }
    if (root.parentNode) root.parentNode.removeChild(root);
  }

  // fade=false drops the tip at once (enter on another column, resize, undo,
  // rebuild); fade=true runs the site's own shift-away fade-out and removes
  // the root when the transition ends (leave).
  function hideNativeTip(fade) {
    const root = nativeTipRoot;
    nativeTipRoot = null;
    if (!root) return;
    const ref = root.__qsRef;
    if (ref && ref.getAttribute && ref.getAttribute('aria-describedby') === root.id) {
      ref.removeAttribute('aria-describedby');
    }
    root.__qsRef = null;
    if (!fade) { removeNativeTip(root); return; }
    const box = root.querySelector('.tippy-box');
    if (box) {
      box.setAttribute('data-state', 'hidden');
      const bd = box.querySelector('.tippy-backdrop');
      if (bd) bd.setAttribute('data-state', 'hidden');
      const ct = box.querySelector('.tippy-content');
      if (ct) ct.setAttribute('data-state', 'hidden');
    }
    root.__qsTimer = setTimeout(() => removeNativeTip(root), 320);
  }

  function showNativeTip(col, text) {
    // The pointer moved to another column: the previous tip goes now, not
    // after a fade, so only one tooltip is ever on screen.
    const prev = nativeTipRoot;
    nativeTipRoot = null;
    if (prev) removeNativeTip(prev);
    const root = document.createElement('div');
    root.id = 'qs-native-tippy-' + (++nativeTipSeq);
    root.setAttribute('data-tippy-root', '');
    root.style.cssText = 'pointer-events:none;z-index:9999;visibility:visible;' +
      'position:fixed;left:0;top:0;margin:0;';
    const box = document.createElement('div');
    box.className = 'tippy-box';
    box.setAttribute('data-state', 'visible');
    box.setAttribute('tabindex', '-1');
    box.setAttribute('data-theme', 'backloggd');
    box.setAttribute('data-animation', 'shift-away');
    box.setAttribute('role', 'tooltip');
    box.setAttribute('data-animatefill', '');
    box.setAttribute('data-placement', 'top');
    box.style.cssText = 'max-width:350px;overflow:hidden;transition-duration:300ms;';
    const bd = document.createElement('div');
    bd.className = 'tippy-backdrop';
    bd.setAttribute('data-state', 'visible');
    bd.style.transitionDuration = '300ms';
    const ct = document.createElement('div');
    ct.className = 'tippy-content';
    ct.setAttribute('data-state', 'visible');
    ct.style.transitionDuration = '300ms';
    ct.style.transitionDelay = '30ms';
    ct.textContent = text;
    box.appendChild(bd);
    box.appendChild(ct);
    root.appendChild(box);
    document.body.appendChild(root);
    root.__qsRef = col;
    col.setAttribute('aria-describedby', root.id);
    // Above the column centre, clamped into the viewport.
    const r = col.getBoundingClientRect();
    const bw = box.offsetWidth || 1;
    const bh = box.offsetHeight || 1;
    let bx = r.left + r.width / 2 - bw / 2;
    bx = Math.max(8, Math.min(bx, window.innerWidth - bw - 8));
    const by = r.top - bh - 5;
    root.style.transform = 'translate(' + Math.round(bx) + 'px, ' + Math.round(by) + 'px)';
    nativeTipRoot = root;
  }

  function wireNativeHover(a, col, qc, opts) {
    a.__qsTipWired = true;
    const qi = parseInt(a.getAttribute('data-qs-qi'), 10) || 0;
    // The quarter text for this column, in the site's tooltip format.
    const tipText = () => {
      const cnt = qc[qi] || 0;
      const total = qc.reduce((x, y) => x + y, 0) || 1;
      const stars = qi / 4;
      const shown = qi % 2 === 0 ? stars.toFixed(1) : stars.toFixed(2);
      return cnt + ' | ' + shown + ' ★ Ratings (' + (cnt / total * 100).toFixed(1) + '%)';
    };
    // A native column is one quarter: the whole column lights its single bar
    // at any height and shows the quarter tooltip on enter/focus.
    const onEnter = () => {
      const bar = a.querySelector('.bar-h');
      if (bar) bar.classList.add('qs-hover');
      showNativeTip(col, tipText());
    };
    const onLeave = () => {
      const bar = a.querySelector('.bar-h');
      if (bar) bar.classList.remove('qs-hover');
      hideNativeTip(true);
    };
    const onClick = ev => {
      if (ev.detail === 0) return;
      if (ev.defaultPrevented || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
      if (opts.onClickIntent) opts.onClickIntent(qi / 4);
    };
    a.addEventListener('mouseenter', onEnter);
    a.addEventListener('mouseleave', onLeave);
    a.addEventListener('focus', onEnter);
    a.addEventListener('blur', onLeave);
    a.addEventListener('click', onClick);
    a.__qsTipHandlers = {
      mouseenter: onEnter, mouseleave: onLeave,
      focus: onEnter, blur: onLeave, click: onClick
    };
  }

  function buildNativeColumns(host, cols, qc, opts) {
    const native = [];
    cols.forEach(col => {
      const a = col.querySelector('a[href]');
      if (!a) return;
      const m = /rating:(\d+)/.exec(a.getAttribute('href') || '');
      const n = m ? parseInt(m[1], 10) : 0;
      if (n < 1 || n > 10) return;
      const qis = n === 1 ? [2] : [2 * n - 1, 2 * n];
      qis.forEach(qi => {
        const nc = document.createElement('div');
        nc.className = 'col px-0 top-tooltip';
        const na = a.cloneNode(false);
        [...na.querySelectorAll('.bar-h')].forEach(b => b.remove());
        na.setAttribute('href', quarterHref(a.getAttribute('href') || '', qi));
        na.setAttribute('data-qs-quarters', '1');
        na.setAttribute('data-qs-native', '1');
        na.setAttribute('data-qs-qi', String(qi));
        const bar = document.createElement('div');
        bar.className = 'bar-h empty';
        na.appendChild(bar);
        nc.appendChild(na);
        // The site carries the tooltip text on the column div; the quarter
        // column gets its own quarter text there too.
        const cnt = qc[qi] || 0;
        const total = qc.reduce((x, y) => x + y, 0) || 1;
        const stars = qi / 4;
        const shown = qi % 2 === 0 ? stars.toFixed(1) : stars.toFixed(2);
        nc.setAttribute('data-tippy-content',
          cnt + ' | ' + shown + ' ★ Ratings (' + (cnt / total * 100).toFixed(1) + '%)');
        native.push({ col: nc, a: na, qi: qi, bar: bar });
      });
    });
    if (!native.length) return null;
    // Keep the site's original columns for the undo path.
    host.__qsOriginalCols = cols.slice();
    native.forEach(n => host.appendChild(n.col));
    cols.forEach(c => c.remove());
    return native;
  }

  function treatNativeColumn(n, qc, opts) {
    const a = n.a, bar = n.bar, qi = n.qi;
    a.__qsQc = qc;
    const max = Math.max(1, ...qc.slice(1));
    const c = qc[qi] || 0;
    setBarStyle(bar, 'height', (c === 0 ? 1 : Math.max(1, c / max * 100)).toFixed(1) + '%');
    bar.classList.toggle('empty', c === 0);
    if (!a.__qsTipWired) wireNativeHover(a, n.col, qc, opts);
    return c > 0 ? 1 : 0;
  }

  // Treat every column; returns the total painted (non-zero) quarters. The
  // site's half-star columns are rebuilt into nineteen one-bar quarter columns
  // first, then laid out with the shared integer geometry.
  function treatColumns(cols, qc, opts) {
    cols = (cols || []).filter(Boolean);
    if (!cols.length) return 0;
    const host = cols[0].parentElement;
    if (!host) return 0;
    // Idempotence: a re-treat (the done-guard resets on storage/scope changes
    // and on Turbo navigation back to the page) would otherwise capture the
    // native columns as the "originals" and build on top of them. The native
    // marker lives on the anchor inside each column, so detect it there, drop
    // the previously built columns, and re-treat from the saved site columns.
    const firstNative = cols[0].querySelector && cols[0].querySelector('a[data-qs-native]');
    if (firstNative) {
      if (host.__qsOriginalCols && host.__qsOriginalCols.length) {
        cols.forEach(c => c.remove());
        cols = host.__qsOriginalCols;
      } else if (cols.every(c => c.querySelector && c.querySelector('a[data-qs-native]'))) {
        // Turbo back/forward carried the built shape over without the saved
        // originals (a restored node loses the JS property). Re-paint the
        // existing columns instead of rebuilding a second row on top.
        const repainted = cols.map(c => {
          const a = c.querySelector('a[data-qs-native]');
          return { col: c, a: a, qi: parseInt(a.getAttribute('data-qs-qi'), 10), bar: c.querySelector('.bar-h') };
        });
        let painted = 0;
        repainted.forEach(n => { painted += treatNativeColumn(n, qc, opts); });
        layoutHistogram(repainted.map(n => n.col));
        return painted;
      }
    }
    // A rebuild replaces the columns under any visible native tooltip.
    hideNativeTip(false);
    const native = buildNativeColumns(host, cols, qc, opts) || [];
    let painted = 0;
    native.forEach(n => { painted += treatNativeColumn(n, qc, opts); });
    layoutHistogram(native.map(n => n.col));
    return painted;
  }

  // The axis legend must match the columns. With native quarter columns the
  // legend is rebuilt to one quarter label per column, placed under that
  // column; without them it only rewrites the site's minimum label to 0.5.
  // The caller locates the legend row (its sibling search differs per
  // surface); the host is derived from the row's parent.
  function rewriteAxis(axisRow) {
    if (!axisRow) return;
    // The native columns live in their host; group them by host so two
    // treated histograms on one page never mix their columns, and prefer the
    // host that shares the axis row's parent (the axis row is the host's
    // sibling, so that parent is the shared container).
    const allNative = [...document.querySelectorAll('.top-tooltip')]
      .filter(c => c.querySelector('a[data-qs-native]'));
    let host = null;
    let nativeCols = [];
    if (allNative.length) {
      const groups = new Map();
      allNative.forEach(c => {
        const h = c.parentElement;
        if (!h) return;
        if (!groups.has(h)) groups.set(h, []);
        groups.get(h).push(c);
      });
      let chosen = null;
      groups.forEach((cols, h) => {
        if (chosen) return;
        if (axisRow.parentElement && h.parentElement === axisRow.parentElement) chosen = h;
      });
      if (!chosen) chosen = groups.keys().next().value || null;
      host = chosen;
      nativeCols = (host && groups.get(host)) || [];
    }
    if (nativeCols.length) {
      if (!axisRow.__qsNativeAxis) axisRow.__qsOriginalAxis = [...axisRow.children];
      axisRow.style.position = 'relative';
      axisRow.style.display = 'block';
      // The native widget vertically centres the bars+legend inside its column
      // when that column holds only the histogram (the heading lives outside).
      // Mirror that with a centred flex column; shared columns are left alone.
      const centCol = host && host.parentElement;
      if (centCol) {
        const histKids = [...centCol.children].filter(k => k === host || k === axisRow).length;
        if (histKids > 0 && centCol.children.length === histKids) {
          centCol.style.display = 'flex';
          centCol.style.flexDirection = 'column';
          centCol.style.justifyContent = 'center';
          centCol.__qsCentred = true;
        }
      }
      [...axisRow.children].forEach(el => el.remove());
      // Absolute children position against the axis row's own box, which can
      // start left of the host, so the column offsets are measured from the
      // row's rect, not the host's.
      const axisRect = axisRow.getBoundingClientRect();
      // One label per column when the columns are wide enough to hold one;
      // the site's own axis only carries the two end labels at narrow widths,
      // so fall back to that shape (0.5 at the left end, 5.0 at the right)
      // instead of squeezing nineteen unreadable labels together.
      const rects = nativeCols.map(c => c.getBoundingClientRect());
      const wide = rects.map(r => r.width >= 24);
      const anyWide = wide.some(Boolean);
      const place = (left, width, align, text, flip) => {
        const s = document.createElement('span');
        s.className = 'subtitle-text';
        s.style.position = 'absolute';
        s.style.top = '0';
        s.style.left = (left - axisRect.left) + 'px';
        if (width != null) s.style.width = width + 'px';
        s.style.textAlign = align;
        if (flip) s.style.transform = 'translateX(-100%)';
        // The site's own legend spans carry no inline size; they inherit the
        // .subtitle-text 0.9rem. Match that instead of forcing a smaller size.
        s.style.fontSize = '.9rem';
        s.style.lineHeight = 'normal';
        s.style.whiteSpace = 'nowrap';
        if (width != null) s.style.overflow = 'hidden';
        s.textContent = text;
        axisRow.appendChild(s);
      };
      if (anyWide) {
        rects.forEach((r, i) => {
          if (!wide[i]) return;
          const v = 0.5 + i * 0.25;
          place(r.left, r.width, 'center',
            (v % 1 === 0 ? v.toFixed(1) : v.toFixed(2)) + '★');
        });
      } else if (rects.length) {
        // The site's own axis carries only the two end labels at narrow
        // widths; mirror that shape at quarter resolution, auto-width so the
        // text is never clipped, the max right-aligned to the last column.
        const first = rects[0], last = rects[rects.length - 1];
        place(first.left, null, 'left', '0.5★');
        place(last.left + last.width, null, 'left', '5★', true);
      }
      // The site's native legend row sits in normal flow directly under the
      // host with its labels pinned to the row's top, so the legend's top lands
      // exactly on the bars' baseline. Mirror that with no extra margin.
      axisRow.__qsNativeAxis = true;
      if (lastLayout) lastLayout.axisRow = axisRow;
      return;
    }
    [...axisRow.querySelectorAll('.subtitle-text')].forEach(el => {
      if (/^\s*1\s*★\s*$/.test(el.textContent || '')) el.textContent = '0.5★';
    });
  }

  // Put the site's legend back (the undo path): the saved original children
  // for a native axis, otherwise the site's 1-star minimum label.
  function restoreAxis(axisRow) {
    if (!axisRow) return;
    if (axisRow.__qsNativeAxis) {
      const orig = axisRow.__qsOriginalAxis || [];
      orig.forEach(el => axisRow.appendChild(el));
      [...axisRow.children].forEach(el => { if (orig.indexOf(el) === -1) el.remove(); });
      axisRow.style.position = '';
      axisRow.style.display = '';
      axisRow.style.marginTop = '';
      const centCol = axisRow.parentElement;
      if (centCol && centCol.__qsCentred) {
        centCol.style.display = '';
        centCol.style.flexDirection = '';
        centCol.style.justifyContent = '';
        delete centCol.__qsCentred;
      }
      delete axisRow.__qsNativeAxis;
      delete axisRow.__qsOriginalAxis;
      return;
    }
    [...axisRow.querySelectorAll('.subtitle-text')].forEach(el => {
      if (/^\s*0\.5\s*★\s*$/.test(el.textContent || '')) el.textContent = '1★';
    });
  }  // Undo is optionally scoped to the caller's own histogram columns. When
  // scopes are supplied, only those anchors are restored; otherwise the legacy
  // document-wide sweep remains available to existing callers. This prevents
  // foreign toggle-off from undoing a separate own-profile histogram.
  // Remove added bars and
  // restore the native first-bar height/empty class/width/left (display
  // cleared, as the native inline shape carries none), the column marks
  // and node guards dropped with their listeners, and the axis legend
  // back to the site's 1-star minimum. axisRow is the caller's located
  // legend row, or null/undefined to skip the axis restore.
  function undo(axisRow, scope) {
    // Native quarter columns: put the site's original half-star columns back
    // and drop the generated ones, then restore the axis minimum.
    let hostEl = null;
    [document.getElementById('ratings-bars-height'),
     document.getElementById('ratings-bars-height-global')].forEach(h => {
      if (h && h.__qsOriginalCols) hostEl = h;
    });
    if (hostEl) {
      hideNativeTip(false);
      const orig = hostEl.__qsOriginalCols;
      orig.forEach(c => { if (c.parentElement !== hostEl) hostEl.insertBefore(c, hostEl.firstChild); });
      [...hostEl.children].forEach(c => { if (orig.indexOf(c) === -1) c.remove(); });
      delete hostEl.__qsOriginalCols;
      restoreAxis(axisRow);
      return;
    }
    let targets;
    if (Array.isArray(scope)) {
      targets = scope.map(item => item && item.matches && item.matches('a[href]')
        ? item
        : (item && item.querySelector ? item.querySelector('a[href]') : null)).filter(Boolean);
    } else {
      targets = [...document.querySelectorAll('[data-qs-quarters="1"]')];
    }
    targets.forEach(a => {
      const seed = a.__qsGraphSeed;
      const bars = [...a.querySelectorAll('.bar-h')];
      // Drop the flex-row geometry so the anchor and bars return to the site's
      // own block/absolute shape before the native shape is restored.
      a.style.removeProperty('display');
      a.style.position = '';
      a.style.alignItems = '';
      a.style.boxSizing = '';
      a.style.gap = '';
      a.style.paddingRight = '';
      bars.forEach(b => {
        b.style.position = '';
        b.style.bottom = '';
        b.style.flex = '';
        b.style.width = '';
        b.style.left = '';
        b.style.display = '';
      });
      if (seed && seed.synthetic) bars.forEach(b => b.remove());
      else bars.slice(1).forEach(b => b.remove());
      const bar = seed && seed.synthetic ? null : bars[0];
      if (bar) {
        bar.style.height = seed ? seed.height : '1%';
        bar.classList.toggle('empty', seed ? seed.empty : true);
        bar.classList.remove('qs-hover');
        bar.style.display = '';
        bar.style.width = seed && seed.width ? seed.width : '';
        bar.style.left = seed && seed.left ? seed.left : '';
      }
      // The half-width lowest column goes back to a full column; the
      // inline fixed share and the equal-share mark go with it.
      const col = a.closest('.top-tooltip');
      if (col) {
        const originalFlex = seed ? seed.colFlex : '';
        if (col.style.flex !== originalFlex) col.style.flex = originalFlex;
        col.classList.remove('qs-eq-col');
        if (col.parentElement) { col.parentElement.style.columnGap = ''; col.parentElement.style.gap = ''; }
      }
      // Drop the listeners with the guard: re-wiring on the next treatment
      // pass must not leave the previous closures attached (each closed
      // over bars this undo just removed).
      const handlers = a.__qsTipHandlers;
      if (handlers) {
        Object.keys(handlers).forEach(ev => a.removeEventListener(ev, handlers[ev]));
      }
      delete a.__qsTipHandlers;
      a.removeAttribute('data-qs-quarters');
      delete a.__qsQc;
      delete a.__qsTipWired;
      delete a.__qsGraphSeed;
    });
    restoreAxis(axisRow);
  }

  window.__bgdQSHistogram = {
    treatColumn: treatColumn, treatColumns: treatColumns,
    layoutHistogram: layoutHistogram,
    rewriteAxis: rewriteAxis, restoreAxis: restoreAxis, undo: undo
  };
})();
