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
    // Keep the handler references on the anchor: undo removes exactly
    // these listeners, so a toggle off/on cycle cannot stack a fresh
    // handler set (the old ones closed over bars undo already removed).
    a.__qsTipHandlers = { move: onMove, click: onClick, leave: onLeave };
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
    // Side-by-side geometry: the site's .bar-h is absolutely positioned at
    // the full column width, so two bars left at the native shape stack on
    // top of each other and the column reads as ONE bar. Split the column
    // in half - left quarter on the left half, right quarter on the right
    // half - matching the hover hitbox's half split.
    setBarStyle(bars[0], 'display', '');
    setBarStyle(bars[1], 'display', '');
    // Flex row instead of percentage left/width. Percentage positions round
    // independently per column at fractional column widths, so one seam could
    // land a pixel wider than its neighbour (the user caught blue at 1.5x red).
    // A flex row with a fixed 2px gap and a 2px right pad gives every column
    // the same internal and external seam at every window width while the two
    // bars split the column equally and still scale to fill the axis. The pad
    // is border-box so it sits INSIDE the column width instead of overflowing
    // into the neighbour (content-box made every anchor 2px wider than its
    // slot and collapsed the between-column seam to zero).
    // The site stylesheet forces display:block !important on these anchors,
    // so the flex row only wins with an inline important flag (compare first:
    // an unchanged value performs no CSSOM write, keeping the style observer
    // settled like every other bar write here).
    if (a.style.getPropertyValue('display') !== 'flex' ||
        a.style.getPropertyPriority('display') !== 'important') {
      a.style.setProperty('display', 'flex', 'important');
    }
    setBarStyle(a, 'align-items', 'flex-end');
    setBarStyle(a, 'box-sizing', 'border-box');
    setBarStyle(a, 'gap', '2px');
    setBarStyle(a, 'padding-right', '2px');
    bars.forEach(b => {
      setBarStyle(b, 'position', 'static');
      setBarStyle(b, 'flex', '1 1 0');
      setBarStyle(b, 'width', 'auto');
      setBarStyle(b, 'left', 'auto');
    });
    // The lowest column holds ONE real quarter (0.5 - the 0.25 slot is
    // never a rating). Its dead half used to reserve a whole half-column
    // of empty space beside the 0.5 bar, so the 0.5-1.0 span showed three
    // bars with a hole between them. The lowest column now shrinks to HALF a
    // column through the stock flex model (grow 0.5 instead of 1, same basis):
    // its single 0.5 bar fills the half column and the dead second bar takes
    // none, so 0.5, 0.75 and 1.0 read as contiguous bars with the normal seams.
    // The half grow is written INLINE so it beats every site rule on every
    // surface (the home widget included). Full columns keep their native flex.
    const hasHalfFlex = col.style.flexGrow === '0.5' &&
      col.style.flexShrink === '1' &&
      (col.style.flexBasis === '0px' || col.style.flexBasis === '0');
    if (n === 1) {
      if (!hasHalfFlex) col.style.flex = '0.5 1 0';
    } else if (hasHalfFlex) {
      const originalFlex = a.__qsGraphSeed ? a.__qsGraphSeed.colFlex : '';
      if (col.style.flex !== originalFlex) col.style.flex = originalFlex;
    }
    if (!col.classList.contains('qs-eq-col')) col.classList.add('qs-eq-col');
    if (n === 1) {
      // The single real quarter fills the half column; the dead 0.25 slot
      // takes no space, keeping the seam to the next column at the stock 2 px.
      // The flex gap would still bill the dead slot its 2 px, so the half
      // column drops the gap entirely (one visible bar needs no inner seam).
      setBarStyle(a, 'gap', '0');
      setBarStyle(bars[1], 'flex', '0 0 0');
      setBarStyle(bars[1], 'width', '0');
    }
    if (!a.__qsTipWired) wireHover(a, col, qc, opts);
    return painted;
  }

  // Treat every column; returns the total painted (non-zero) quarters.
  function treatColumns(cols, qc, opts) {
    let painted = 0;
    (cols || []).forEach(col => { painted += treatColumn(col, qc, opts); });
    return painted;
  }

  // The axis legend must start at the real minimum (0.5-star), not 1-star.
  // The caller locates the legend row (its sibling search differs per
  // surface); this only rewrites the minimum label.
  function rewriteAxis(axisRow) {
    if (!axisRow) return;
    [...axisRow.querySelectorAll('.subtitle-text')].forEach(el => {
      if (/^\s*1\s*\u2605\s*$/.test(el.textContent || '')) el.textContent = '0.5\u2605';
    });
  }

  // Put the site's minimum label back (the undo path).
  function restoreAxis(axisRow) {
    if (!axisRow) return;
    [...axisRow.querySelectorAll('.subtitle-text')].forEach(el => {
      if (/^\s*0\.5\s*\u2605\s*$/.test(el.textContent || '')) el.textContent = '1\u2605';
    });
  }

  // Undo is optionally scoped to the caller's own histogram columns. When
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
      a.style.display = '';
      a.style.alignItems = '';
      a.style.boxSizing = '';
      a.style.gap = '';
      a.style.paddingRight = '';
      bars.forEach(b => {
        b.style.position = '';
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
      }
      // Drop the listeners with the guard: re-wiring on the next treatment
      // pass must not leave the previous closures attached (each closed
      // over bars this undo just removed).
      const handlers = a.__qsTipHandlers;
      if (handlers) {
        a.removeEventListener('mousemove', handlers.move);
        a.removeEventListener('click', handlers.click);
        a.removeEventListener('mouseleave', handlers.leave);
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
    rewriteAxis: rewriteAxis, restoreAxis: restoreAxis, undo: undo
  };
})();
