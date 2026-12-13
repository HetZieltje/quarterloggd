/* Quarterloggd — shared static-row geometry (V2 wave 2A)
 *
 * The static-row painting/geometry path extracted from content/quarter-stars.js
 *: the pixel-exact clip
 * rewrite for the site's .star-ratings-static rows plus the row -> game-id
 * resolver. Loaded as the FIRST file of the isolated-world content_scripts
 * array so both quarter-stars.js (own-profile V1 rendering) and v2-client.js
 * (foreign-profile V2 rendering) call the SAME renderer through
 * window.__bgdQSGeometry.
 *
 * Plain IIFE with its own load guard and no closure state: every function here
 * is pure DOM geometry over its arguments, so the extraction is
 * behavior-preserving. The own-profile surface gate (isOwnProfileSurface)
 * deliberately stays in quarter-stars.js — this file only ever paints what its
 * callers point it at.
 *
 * CHROME GOTCHA: a JS file listed in two content_scripts entries is
 * injected only once, into the first matching world. This file is listed ONCE,
 * in the isolated-world entry only — never share it across worlds.
 */
(() => {
  'use strict';
  if (window.__bgdQSGeometryLoaded) return;
  window.__bgdQSGeometryLoaded = true;

  // Pixel-exact clip rewrite for the site's STATIC star rows (.star-ratings-static):
  // a gray base row (.stars-bottom) plus an absolutely-positioned pink clip layer
  // (.stars-top) whose inline width is a percentage — server-floored on listing pages
  // (3.75 stars -> "width:70%"), or set by tippy's onShow from data-rating as raw
  // "10*e" percent. Even with a correct value two failure modes render the fill thin/
  // misaligned: (1) the % resolves against a box wider than the glyph row, (2) .stars-top
  // is flex and its spans shrink when the width is set. This helper pins each pink span
  // to its gray twin's box and sets the clip width in PIXELS at the exact quarter
  // boundary — same math as paintWidget, so 0.25 stars looks like a quarter everywhere.
  // Remember an element's original inline value the first time we write a
  // property, so restoreStaticRow can put the native look back exactly.
  function remember(el, prop) {
    if (!el.__qsGeomSaved) el.__qsGeomSaved = {};
    if (!(prop in el.__qsGeomSaved)) el.__qsGeomSaved[prop] = el.style[prop] || '';
  }
  // Compare-before-write: an unchanged value performs no CSSOM write, so the
  // style observer that feeds mutations back into this helper settles instead
  // of re-entering forever (browsers only drop same-value writes, not the
  // mutation records an observer may still see).
  function setStyle(el, prop, value) {
    remember(el, prop);
    if (el.style[prop] !== value) el.style[prop] = value;
  }

  // Idempotent: unchanged geometry performs no writes (no mutation churn).
  function fixStaticRow(rowEl, stars) {
    const v = Number(stars);
    // 0 is valid (clearing a rating zeroes the clip layer like the site does).
    if (!rowEl || !Number.isFinite(v) || v < 0) return false;
    const bottom = rowEl.querySelector('.stars-bottom');
    if (!bottom) return false;
    const baseSpans = [...bottom.querySelectorAll('.star')];
    if (baseSpans.length < 5) return false;
    const top = rowEl.querySelector('.stars-top');
    if (!top) return false;
    // Force border-box so the width we compute below maps 1:1 onto the clip box
    // regardless of the page's default sizing (the site resets to border-box, but
    // tippy clones / other contexts may not).
    setStyle(top, 'boxSizing', 'border-box');
    const topSpans = [...top.querySelectorAll('.star')];
    for (let i = 0; i < topSpans.length && i < baseSpans.length; i++) {
      const bw = baseSpans[i].getBoundingClientRect().width;
      if (bw > 0) {
        // border-box so the pinned width equals the gray twin's FULL box: with
        // content-box the padding would make the pink glyph sit ~padding narrower
        // than its twin, misaligning the clip boundary in flex layouts.
        setStyle(topSpans[i], 'boxSizing', 'border-box');
        setStyle(topSpans[i], 'width', bw + 'px');
        setStyle(topSpans[i], 'flexShrink', '0');
      }
    }
    // Measure the pink row AFTER pinning so the clip boundary follows where the
    // glyphs actually render (origin offsets and prior compression included).
    const rects = topSpans.map(s => s.getBoundingClientRect());
    if (!rects.length || rects.some(r => r.width <= 0)) return false;
    const k = Math.min(4, Math.floor(v));
    // A partially hydrated clip layer (fewer spans than floor(v)+1) must not
    // index past its own rects: bail and leave the row to the site's value
    // instead of throwing out of the caller's whole paint pass.
    if (k >= rects.length) return false;
    const frac = Math.max(0, Math.min(1, v - k));
    // CLIP ORIGIN: .stars-top clips at its padding box (overflow), and with the
    // border-box width set above the visible right edge sits at topRect.left + W
    // minus any right border. The boundary MUST be measured from .stars-top's own
    // left edge — NOT from the first span's left: listing rows give every .star a
    // margin (site CSS `margin: 0 var(--star-padding)` ≈ 2px), so measuring from
    // rects[0] loses that inset and swallows whole quarter slices. That was the
    // user-reported 2026-12-07 bug: on a 10.4px star a 25% fill (2.6px) rendered
    // as ~0.6px (~6%), 50% as ~31%, 75% as ~56%.
    const tr = top.getBoundingClientRect();
    const borderR = parseFloat(getComputedStyle(top).borderRightWidth) || 0;
    const x = v <= 0 ? 0 : rects[k].left + frac * rects[k].width - tr.left + borderR;
    const px = Math.max(0, x).toFixed(2) + 'px';
    if (top.style.width === px) return true; // already exact: no write, no mutation record
    top.style.width = px;
    return true;
  }

  // Undo the inline styles fixStaticRow wrote (box-sizing, pinned span widths,
  // flex-shrink) back to whatever the site had. The caller restores the clip
  // width itself (it is a percentage it preserved separately). Idempotent:
  // a row with nothing recorded performs no writes.
  function restoreStaticRow(rowEl) {
    if (!rowEl) return;
    const top = rowEl.querySelector('.stars-top');
    const els = top ? [top, ...top.querySelectorAll('.star')] : [];
    els.forEach(el => {
      const saved = el.__qsGeomSaved;
      if (!saved) return;
      Object.keys(saved).forEach(prop => { el.style[prop] = saved[prop]; });
      delete el.__qsGeomSaved;
    });
  }

  // Which game owns a .star-ratings-static row? On game pages the row lives
  // inside a [game_id] element, but on listing/sorted views there is NO
  // game_id on any ancestor: the row is a sibling of the cover card inside a
  // per-game column (.col-cus-user-games). Walk up a bounded number of levels
  // and accept a scope that contains exactly one game card; ambiguous or
  // game-less scopes are left untouched (server truth). The hidden
  // #tippy-ratings-display template and tippy poppers are never real rows.
  // Every game id that leaves this resolver is numeric and bounded (the read
  // tier and the storage keys use the same shape): a non-numeric attribute is
  // not a game and must not flow into map lookups or sort keys.
  const GAME_ID_RE = /^\d{1,12}$/;

  function rowGameId(row) {
    if (!row || row.closest('.tippy-box, [data-tippy-root], #tippy-ratings-display')) return null;
    const direct = row.closest('[game_id]');
    if (direct) {
      const id = direct.getAttribute('game_id');
      if (id && GAME_ID_RE.test(id)) return id;
    }
    let node = row.parentElement;
    for (let depth = 0; node && depth < 7; depth++, node = node.parentElement) {
      const ids = new Set();
      node.querySelectorAll('.game-cover[game_id], .quick-access-bar[game_id], .card[game_id], .user-rating[game_id]')
        .forEach(el => {
          const v = el.getAttribute('game_id');
          if (v && GAME_ID_RE.test(v)) ids.add(v);
        });
      if (ids.size === 1) return [...ids][0];
      if (ids.size > 1) return null;
    }
    return null;
  }

  window.__bgdQSGeometry = { fixStaticRow: fixStaticRow, restoreStaticRow: restoreStaticRow, rowGameId: rowGameId };
})();
