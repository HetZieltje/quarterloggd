/* Quarterloggd - shared Personal Ratings histogram treatment
 *
 * The quarter-bar painting pass both histogram callers used to carry
 * separately: content/own-profile.js refinePersonalRatings (own profile,
 * counts parsed from the page and moved by local exact values) and
 * content/foreign.js renderGraph (foreign profile, counts moved by the
 * fetched exact-quarter map). Each caller keeps its data preparation, its
 * bail-outs and its console lines; this module only treats the columns it
 * is pointed at: the nineteen one-bar quarter columns, their per-quarter
 * heights, whole-column hover/click wiring, the axis-legend rewrite, and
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
 * once, in the isolated-world entry only - never share it across worlds.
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


  // lastLayout records the histogram host so the resize listener can confirm it
  // is still on screen before re-placing the legend. The bars and columns carry
  // no inline geometry - the site's own CSS lays them out - so there is nothing
  // pixel-level to re-apply. rewriteAxis hangs the legend row off lastLayout.
  let lastLayout = null; // { host, axisRow }

  // Every host this document treated, in treatment order. undo() restores
  // exactly these hosts instead of scanning hard-coded element ids: a chart can
  // be treated on any host (the site's markup varies by surface).
  const treatedHosts = [];
  function rememberTreatedHost(host) {
    if (!host) return;
    for (let i = treatedHosts.length - 1; i >= 0; i--) {
      if (treatedHosts[i].isConnected === false) treatedHosts.splice(i, 1);
    }
    if (treatedHosts.indexOf(host) === -1) treatedHosts.push(host);
  }

  function layoutHistogram(cols) {
    cols = (cols || []).filter(Boolean);
    if (!cols.length) return;
    const host = cols[0].parentElement;
    if (!host) return;
    lastLayout = { host: host };
  }

  if (typeof window !== 'undefined') {
    window.addEventListener('resize', () => {
      // A visible native tooltip was placed against the old column rects.
      hideNativeTip(false);
      // The legend is a flex row that reflows on its own; rebuild it only when
      // it is the native quarter legend so any carried-over labels move with
      // the columns.
      if (lastLayout && lastLayout.host && lastLayout.host.isConnected &&
          lastLayout.axisRow && lastLayout.axisRow.__qsNativeAxis) {
        rewriteAxis(lastLayout.axisRow);
      }
    });
  }

  // ---- native quarter columns (one bar per column) -----------------------
  // The shape the site would ship natively for quarter stars: nineteen equal
  // columns, one bar each, buckets 0.5..5.0 step 0.25. buildNativeColumns
  // replaces the site's ten half-star columns with nineteen one-bar columns;
  // treatNativeColumn paints the single bar and wires whole-column hover and
  // click for that quarter. The columns are plain equal-share flex columns the
  // site's own CSS lays out, each holding a single bar.
  function quarterHref(href, qi) {
    const v = qi / 4;
    const bin = Math.max(1, Math.min(10, Math.floor(v * 2)));
    let out = href.replace(/rating:\d+/, 'rating:' + bin);
    // A quarter that is not a half star carries its exact value in the URL, so
    // the rating view it lands on narrows to that quarter: both filter refines
    // read ?qs, and the foreign columns navigate through this href because
    // renderGraph passes no click intent. Without it the foreign quarter bar
    // landed on the floored half bin with no quarter parameter (user report:
    // pressing the 4.75 bar on a friend's page added nothing to the URL).
    if (qi % 2 === 1) out += (out.indexOf('?') >= 0 ? '&' : '?') + 'qs=' + v;
    return out;
  }

  // Native-column tooltip. The site attaches one tippy instance per ORIGINAL
  // column (col._tippy, trigger "mouseenter focus", theme "backloggd"), and
  // the rebuild replaces those columns, so the new quarter columns carry
  // their own popper that mirrors the site's markup and theme exactly: a
  // [data-tippy-root] wrapper holding .tippy-box with data-theme="backloggd",
  // data-animation="shift-away", data-placement="top", plus .tippy-backdrop
  // and .tippy-content, so the site's own tippy CSS styles it identically.
  // The wrapper is fixed-positioned and translated above the column centre,
  // like the site's fixed-strategy popper with its [0, 5] offset. The box is
  // created in the hidden state at 0ms, painted, then flipped to visible at
  // the site's 300ms show duration so the shift-away entrance animation plays.
  // Entering another column cross-fades: the old tip runs the site's 250ms
  // hide while the new one fades in; leaving fades the tip out and removes it
  // when the transition ends. Clicking hides it (the site's hideOnClick).
  let nativeTipRoot = null;
  let nativeTipSeq = 0;

  // Drop a root now; each hidden root owns its removal timer, so a fast sweep
  // never piles dead roots up behind the live one.
  function removeNativeTip(root) {
    if (root.__qsTimer) { clearTimeout(root.__qsTimer); root.__qsTimer = 0; }
    const ref = root.__qsRef;
    if (ref && ref.getAttribute && ref.getAttribute('aria-describedby') === root.id) {
      ref.removeAttribute('aria-describedby');
    }
    root.__qsRef = null;
    if (root.parentNode) root.parentNode.removeChild(root);
  }

  // The site's own hide state machine: the root goes visibility:hidden while
  // the box, backdrop and content transition to data-state=hidden over the
  // site's 250ms hide duration. The box's transition-property includes
  // visibility, so it stays painted for the duration and then flips, which is
  // what makes the shift-away fade-out visible. The root is removed once the
  // transition has run.
  function fadeOutTip(root) {
    if (!root) return;
    const ref = root.__qsRef;
    if (ref && ref.getAttribute && ref.getAttribute('aria-describedby') === root.id) {
      ref.removeAttribute('aria-describedby');
    }
    root.__qsRef = null;
    if (root.__qsTimer) clearTimeout(root.__qsTimer);
    root.style.visibility = 'hidden';
    const box = root.querySelector('.tippy-box');
    if (box) {
      box.style.transitionDuration = '250ms';
      box.setAttribute('data-state', 'hidden');
      const bd = box.querySelector('.tippy-backdrop');
      if (bd) { bd.style.transitionDuration = '250ms'; bd.setAttribute('data-state', 'hidden'); }
      const ct = box.querySelector('.tippy-content');
      if (ct) { ct.style.transitionDuration = '250ms'; ct.setAttribute('data-state', 'hidden'); }
    }
    root.__qsTimer = setTimeout(() => removeNativeTip(root), 280);
  }

  // fade=false drops the tip at once (resize, undo, rebuild); fade=true runs
  // the site's own shift-away fade-out and removes the root when it ends.
  function hideNativeTip(fade) {
    const root = nativeTipRoot;
    nativeTipRoot = null;
    if (!root) return;
    if (!fade) { removeNativeTip(root); return; }
    fadeOutTip(root);
  }

  function showNativeTip(col, text) {
    const prev = nativeTipRoot;
    // Same column re-entered (focus right after mouseenter): keep the one live
    // tip and refresh its text instead of fading and re-creating it.
    if (prev && prev.__qsRef === col) {
      const live = prev.querySelector('.tippy-content');
      if (live) live.textContent = text;
      return;
    }
    // The pointer moved to another column: the site fades the old tip out on
    // its own hide while the new one fades in, so the two cross-fade rather
    // than hard-swap.
    if (prev) fadeOutTip(prev);
    const root = document.createElement('div');
    root.id = 'qs-native-tippy-' + (++nativeTipSeq);
    root.setAttribute('data-tippy-root', '');
    // The site creates the popper with the root transition off and the box in
    // the hidden state at 0ms, so nothing animates on creation.
    root.style.cssText = 'pointer-events:none;z-index:9999;visibility:visible;' +
      'transition:none;position:fixed;left:0;top:0;margin:0;';
    const box = document.createElement('div');
    box.className = 'tippy-box';
    box.setAttribute('data-state', 'hidden');
    box.setAttribute('tabindex', '-1');
    box.setAttribute('data-theme', 'backloggd');
    box.setAttribute('data-animation', 'shift-away');
    box.setAttribute('role', 'tooltip');
    box.setAttribute('data-animatefill', '');
    box.setAttribute('data-placement', 'top');
    box.style.cssText = 'max-width:350px;overflow:hidden;transition-duration:0ms;';
    const bd = document.createElement('div');
    bd.className = 'tippy-backdrop';
    bd.setAttribute('data-state', 'hidden');
    bd.style.transitionDuration = '0ms';
    const ct = document.createElement('div');
    ct.className = 'tippy-content';
    ct.setAttribute('data-state', 'hidden');
    ct.style.transitionDuration = '0ms';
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
    root.style.transition = '';
    // Paint the hidden state, then flip to visible at the site's 300ms show
    // duration so the shift-away entrance animation plays (box fades and slides
    // up, backdrop scales in, content fades after its 30ms delay).
    void box.offsetWidth;
    box.style.transitionDuration = '300ms';
    bd.style.transitionDuration = '300ms';
    ct.style.transitionDuration = '300ms';
    box.setAttribute('data-state', 'visible');
    bd.setAttribute('data-state', 'visible');
    ct.setAttribute('data-state', 'visible');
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
    // A native column is one quarter: the site's own column-hover rule lights
    // its single bar at any height, so we only show the quarter tooltip here.
    const onEnter = () => {
      showNativeTip(col, tipText());
    };
    const onLeave = () => {
      hideNativeTip(true);
    };
    const onClick = ev => {
      if (ev.detail === 0) return;
      if (ev.defaultPrevented || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
      // The site's tippy runs hideOnClick:true, so clicking a column drops its
      // tooltip before the navigation that follows.
      hideNativeTip(true);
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
    const max = Math.max(1, ...qc.slice(1)); // index 0 is the empty/no-rating bucket (always 0): intentionally excluded
    const c = qc[qi] || 0;
    setBarStyle(bar, 'height', (c === 0 ? 1 : Math.max(1, c / max * 100)).toFixed(1) + '%');
    bar.classList.toggle('empty', c === 0);
    if (!a.__qsTipWired) wireNativeHover(a, n.col, qc, opts);
    return c > 0 ? 1 : 0;
  }

  // Treat every column; returns the total painted (non-zero) quarters. The
  // site's half-star columns are rebuilt into nineteen one-bar quarter columns
  // first, then each column's single bar is painted to its quarter height.
  function treatColumns(cols, qc, opts) {
    opts = opts || {};
    cols = (cols || []).filter(Boolean);
    if (!cols.length) return 0;
    const host = cols[0].parentElement;
    if (!host) return 0;
    // Which surface owns this chart. The own-profile surface paints the same
    // native host from local storage, so undo() must not tear its columns out
    // when the foreign surface's show-others toggle flips off. A caller that
    // passes no owner is the foreign surface (the only pre-existing caller).
    host.__qsOwner = opts.owner === 'own' ? 'own' : 'foreign';
    rememberTreatedHost(host);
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

  // Count-source selection shared by the histogram callers: given the
  // currently live column list, decide where its counts come from - the
  // saved native columns (originals), the already-built quarter columns
  // (quarterDirect), or the live list as-is (neither). The idempotence rule
  // treatColumns owns (the a[data-qs-native] marker lives on the anchor
  // inside each column) is decided here once, so callers no longer
  // duplicate it.
  function countSource(cols) {
    const out = { originals: null, quarterDirect: false };
    if (!cols || !cols.length || !cols[0] || !cols[0].querySelector) return out;
    if (!cols[0].querySelector('a[data-qs-native]')) return out;
    const host = cols[0].parentElement;
    if (host && host.__qsOriginalCols && host.__qsOriginalCols.length) {
      out.originals = host.__qsOriginalCols;
      return out;
    }
    if (cols.every(c => c && c.querySelector && c.querySelector('a[data-qs-native]'))) {
      out.quarterDirect = true;
    }
    return out;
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
      // The site's native legend is a plain row with two subtitle-text columns:
      // the minimum at the left and the maximum pushed to the right. Mirror that
      // structure with quarter-resolution text instead of absolute spans.
      [...axisRow.children].forEach(el => el.remove());
      const left = document.createElement('div');
      left.className = 'col subtitle-text';
      left.textContent = '0.5★';
      const right = document.createElement('div');
      right.className = 'col ml-auto text-right subtitle-text';
      right.textContent = '5★';
      axisRow.appendChild(left);
      axisRow.appendChild(right);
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
      delete axisRow.__qsNativeAxis;
      delete axisRow.__qsOriginalAxis;
      return;
    }
    [...axisRow.querySelectorAll('.subtitle-text')].forEach(el => {
      if (/^\s*0\.5\s*★\s*$/.test(el.textContent || '')) el.textContent = '1★';
    });
  }

  // The axis row associated with a host: the host's next or previous element
  // sibling carrying a .subtitle-text (the site's legend row sits beside the
  // histogram host; the same sibling search the own-profile restore uses).
  function axisRowForHost(host) {
    if (!host) return null;
    for (const sib of [host.nextElementSibling, host.previousElementSibling]) {
      if (sib && sib.querySelector && sib.querySelector('.subtitle-text')) return sib;
    }
    return null;
  }

  // Undo the histogram treatment. While the host still carries its saved native
  // columns they go back and the generated quarter columns are dropped. When
  // the host carries no saved originals (the columns were never treated, or a
  // Turbo restore lost the saved set) there is nothing to put back, so the
  // columns are left exactly as the site left them and only the axis legend is
  // restored. A host stamped by the own-profile surface (owner 'own') is never
  // touched, columns or legend. Every foreign-owned host is restored (a page
  // can carry several treated foreign charts), and each restored host's axis
  // row goes back. axisRow is the caller's located legend row, or null/undefined
  // to skip that row.
  function undo(axisRow) {
    const foreignHosts = [];
    let ownHost = null;
    treatedHosts.forEach(h => {
      if (!h || !h.__qsOriginalCols) return;
      // Only a foreign-owned chart is the foreign surface's to undo: an
      // own-profile chart (owner 'own') renders from local storage and survives
      // a show-others flip. A host with no owner stamp (a saved column set from
      // before the stamp existed) is treated as foreign.
      if (h.__qsOwner && h.__qsOwner !== 'foreign') { ownHost = h; return; }
      foreignHosts.push(h);
    });
    if (!foreignHosts.length) {
      // Nothing to put back; an own-only page keeps its chart and legend.
      if (ownHost) return;
      restoreAxis(axisRow);
      return;
    }
    // Every foreign-owned host goes back, not only the last one.
    hideNativeTip(false);
    foreignHosts.forEach(h => {
      const orig = h.__qsOriginalCols;
      [...h.children].forEach(c => { if (orig.indexOf(c) === -1) c.remove(); });
      orig.forEach(c => h.appendChild(c));
      delete h.__qsOriginalCols;
      delete h.__qsOwner;
    });
    // Restore the axis of every restored host (each host owns its legend row),
    // plus the caller's row when it is not one of them.
    const rows = [];
    if (axisRow && rows.indexOf(axisRow) === -1) rows.push(axisRow);
    foreignHosts.forEach(h => {
      const r = axisRowForHost(h);
      if (r && rows.indexOf(r) === -1) rows.push(r);
    });
    rows.forEach(r => restoreAxis(r));
  }

  window.__bgdQSHistogram = {
    treatColumns: treatColumns,
    rewriteAxis: rewriteAxis, restoreAxis: restoreAxis, undo: undo,
    countSource: countSource
  };
})();
