/* Quarterloggd — shared static-row geometry
 *
 * The static-row painting/geometry path (ARCHITECTURE.md section 8,
 * cross-user display): the pixel-exact clip rewrite for the site's
 * .star-ratings-static rows plus the row -> game-id resolver. Loaded as the
 * FIRST file of the isolated-world content_scripts array so both the
 * own-profile surface (content/own-profile.js, local-storage rendering) and
 * the foreign surfaces (content/foreign.js, server rendering) call the SAME
 * renderer through window.__bgdQSGeometry.
 *
 * Plain IIFE with its own load guard and no closure state: every function here
 * is pure DOM geometry over its arguments, so the extraction is
 * behavior-preserving. The own-profile surface gate (isOwnProfileSurface)
 * deliberately stays in the shared client (content/client.js) — this file
 * only ever paints what its callers point it at.
 *
 * CHROME GOTCHA: a JS file listed in two content_scripts entries is
 * injected only once, into the first matching world. This file is listed ONCE,
 * in the isolated-world entry only — never share it across worlds.
 */
(() => {
  'use strict';
  if (window.__bgdQSGeometryFileLoaded) return;
  window.__bgdQSGeometryFileLoaded = true;
  try { if (globalThis.QS2Debug) globalThis.QS2Debug.log('geometry.load', { url: location.href }); } catch (_) { /* debug hook is best-effort */ }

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
  function restoreSavedStyles(el, props) {
    const saved = el.__qsGeomSaved;
    if (!saved) return;
    props.forEach(prop => {
      if (!(prop in saved)) return;
      if (el.style[prop] !== saved[prop]) el.style[prop] = saved[prop];
      delete saved[prop];
    });
    if (!Object.keys(saved).length) delete el.__qsGeomSaved;
  }
  // The stylesheet-driven glyph pin (v2.8.61): a pinned row carries one marker
  // class and ONE uniform star width as a row custom property, and
  // content/quarter-stars.css sizes .stars-top and its .star spans from them —
  // the native markup keeps no inline styles of its own. Per-span inline
  // properties belong to the non-uniform fallback only.
  const GLYPH_PIN_CLASS = 'qs-glyph-pinned';
  const PIN_PROPS = ['boxSizing', 'width', 'flexShrink'];
  function clearGlyphPin(rowEl) {
    if (rowEl.classList.contains(GLYPH_PIN_CLASS)) rowEl.classList.remove(GLYPH_PIN_CLASS);
    if (rowEl.style.getPropertyValue('--qs-star-w')) rowEl.style.removeProperty('--qs-star-w');
    // The custom property was the row's only inline style: drop the emptied
    // attribute too so the row ends with the native markup (no style attr).
    if (rowEl.style.length === 0 && rowEl.hasAttribute('style')) rowEl.removeAttribute('style');
    delete rowEl.__qsGlyphPinW;
  }
  // Blink serializes CSS numbers to six significant digits and compacts
  // inset(), so a wanted value must be normalized through a detached probe
  // before it is compared against an inline-style readback: 126.046875px
  // reads back as 126.047px, and comparing the raw wanted string against
  // that readback never matches, so every repaint rewrites the property.
  let cssProbe;
  const cssom = (prop, val) => {
    if (!cssProbe) cssProbe = document.createElement('div');
    cssProbe.style[prop] = '';
    cssProbe.style[prop] = val;
    return cssProbe.style[prop];
  };

  // Star-glyph area calibration (2.6.3): the visible star is a font glyph whose
  // ink is a star shape, not a rectangle. Clipping the pink row at a plain width
  // fraction therefore over-reads high fractions and under-reads low ones
  // (user-reported: .75 reads ~.9, .25 ~.05 on the when-added tooltip; measured
  // on the live site glyph a plain 0.75-width clip shows ~88% of the coverage).
  // Measure the glyph's cumulative coverage-area-vs-x curve once per
  // (font, size, char) on an offscreen canvas and clip at the boundary whose
  // visible area equals the rating fraction, so the ink that shows matches the
  // value. The canvas draws the glyph at origin ox; the page renders the same
  // glyph with its origin at the cell's content edge, so canvas column c maps
  // to page offset (c - ox) from that edge — the boundary is measured from ox,
  // NOT from the ink's first column (the left side bearing would be swallowed).
  const glyphCurveCache = {};
  // Cache invalidation beyond the (family|size|weight|char) key and the
  // document.fonts.status check in glyphAreaCurve: a font-weight/size change
  // mid-session creates a NEW key and re-measures automatically, while a
  // same-key webfont arriving late is caught by the status check and cleared
  // here when the FontFaceSet finishes loading a batch.
  if (document.fonts && typeof document.fonts.addEventListener === 'function') {
    document.fonts.addEventListener('loadingdone', () => {
      Object.keys(glyphCurveCache).forEach(k => { delete glyphCurveCache[k]; });
    });
  }
  // The star glyph lives either in the element's text (widget .qs-base spans)
  // or in its ::before content (static-row .star spans). Read whichever exists.
  function glyphInfoFor(el) {
    if (!el) return null;
    const cs = getComputedStyle(el);
    const txt = (el.textContent || '').trim();
    if (txt) {
      return { char: txt.charAt(0), family: cs.fontFamily, size: parseFloat(cs.fontSize) || 12, weight: cs.fontWeight || '400' };
    }
    const b = getComputedStyle(el, '::before');
    const content = (b.content || '').replace(/^["']|["']$/g, '');
    if (!content) return null;
    return {
      char: content,
      family: b.fontFamily || cs.fontFamily,
      size: parseFloat(b.fontSize || cs.fontSize) || 12,
      weight: b.fontWeight || cs.fontWeight || '400'
    };
  }
  // The page paints the glyph hinted at font-size x devicePixelRatio device
  // pixels, and an 8x raster describes a smoother, narrower star than the page
  // actually shows (measured 2026-12-14 against the rendered site glyph: the
  // 8x curve over-read the middle region by ~11 points of area, and its ideal
  // offsets landed ~0.4px short of the hinted ink). Rasterizing at the page's
  // device scale captures the hinted distribution the eye compares against;
  // coverage-weighting each pixel (alpha/255) makes the area sum independent of
  // the surface colour the glyph is painted over.
  // v2.8.59: zoom-aware raster. Under browser zoom (or on a HiDPI display) the
  // hinted shape the eye sees is the one rasterized at font-size x zoom, not at
  // scale 1, so the canvas rasterizes at the page's device scale and every
  // column offset comes back divided by that scale (user-reported 2026-12-18:
  // the fill edge moved with the zoom level).
  function glyphAreaCurve(info) {
    const scale = (typeof window !== 'undefined' && window.devicePixelRatio > 0) ? window.devicePixelRatio : 1;
    const key = info.family + '|' + info.size + '|' + info.weight + '|' + info.char + '|' + scale;
    // Re-measure when the font set settles: a curve rasterized while the page's
    // webfont was still loading describes the fallback glyph, and the next paint
    // after the swap must see the real one (healRecentRows re-runs fixStaticRow).
    const status = (document.fonts && document.fonts.status) || 'n/a';
    const hit = glyphCurveCache[key];
    if (hit && hit.status === status) return hit;
    const size = info.size * scale;
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(size * 3);
    canvas.height = canvas.width;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.font = info.weight + ' ' + size + 'px ' + info.family;
    if (ctx.font.indexOf(size + 'px') === -1) return null; // font string rejected: plain fraction
    ctx.textBaseline = 'alphabetic';
    const ox = size * 0.6, oy = size * 1.6;
    ctx.fillText(info.char, ox, oy);
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    const col = new Array(canvas.width).fill(0);
    let total = 0;
    for (let x = 0; x < canvas.width; x++) {
      let w = 0;
      for (let y = 0; y < canvas.height; y++) w += data[(y * canvas.width + x) * 4 + 3] / 255;
      col[x] = w;
      total += w;
    }
    if (!total) return null;
    const cum = new Array(canvas.width).fill(0);
    let run = 0;
    for (let x = 0; x < canvas.width; x++) { run += col[x]; cum[x] = run / total; }
    // v2.8.52: also record the topmost inked row per column (canvas y, -1 when the
    // column has no solid ink). The quarter fill must stop at the star's upper
    // elbow (the notch between an outer point and the top point), which is a
    // feature of the top boundary, not of the area curve, so the boundary has to
    // be measured too. Alpha >= 128 keeps antialiased fringe from shifting it.
    const topY = new Array(canvas.width).fill(-1);
    let sumX = 0, sumY = 0, inkN = 0;
    for (let x = 0; x < canvas.width; x++) {
      for (let y = 0; y < canvas.height; y++) {
        if (data[(y * canvas.width + x) * 4 + 3] >= 128) {
          if (topY[x] < 0) topY[x] = y;
          sumX += x; sumY += y; inkN++;
        }
      }
    }
    // v2.8.54: ink centroid, used to locate the elbows as the nearest
    // top-boundary points to the star's centre.
    const curve = {
      cum: cum, ox: ox, scale: scale, status: status, topY: topY,
      cx: inkN ? sumX / inkN : canvas.width / 2,
      cy: inkN ? sumY / inkN : canvas.height / 2
    };
    glyphCurveCache[key] = curve;
    return curve;
  }
  // v2.8.54: canvas columns of the star's two upper elbows. The elbow is the
  // inner vertex between the top point and a side point, i.e. the top-boundary
  // point closest to the star's centre (the outer tips and the side tips are all
  // much farther out). The earlier direction-reversal scan was wrong: on a real
  // star the top boundary descends monotonically from the top point to the side
  // point with only a slope kink at the elbow, so it never reversed and the
  // scan always returned null, falling back to the over-wide area curve (the
  // user-reported 2026-12-17 "nothing has changed"). Measure the centroid of the
  // ink and take, per side, the top-boundary column nearest it. The glyph is
  // symmetric about its vertical centre, so a side that fails is derived from
  // the other as (left+right) - elbow. Returns null only when neither side can
  // be located.
  function elbowColumnsForCurve(curve) {
    const topY = curve && curve.topY;
    if (!topY) return null;
    let left = -1, right = -1;
    for (let x = 0; x < topY.length; x++) {
      if (topY[x] >= 0) { if (left < 0) left = x; right = x; }
    }
    if (left < 0 || right - left < 2) return null;
    let xTop = left;
    for (let x = left; x <= right; x++) if (topY[x] >= 0 && topY[x] < topY[xTop]) xTop = x;
    const cx = curve.cx, cy = curve.cy;
    const near = function (step) {
      let best = -1, bd = Infinity;
      for (let x = xTop + step; x >= 0 && x < topY.length; x += step) {
        if (topY[x] < 0) continue;
        const d = (x - cx) * (x - cx) + (topY[x] - cy) * (topY[x] - cy);
        if (d < bd) { bd = d; best = x; }
      }
      return best;
    };
    let le = near(-1), re = near(1);
    const sum = left + right;
    if (le >= 0 && re < 0) re = sum - le; // symmetry fallback for the right elbow
    if (re >= 0 && le < 0) le = sum - re; // symmetry fallback for the left elbow
    // v2.8.58: subpixel elbow vertex. At listing sizes the glyph is only a few
    // columns wide and the nearest-boundary pick lands a column off the notch
    // the eye sees (user-reported 2026-12-18: on the user-rating sorted view
    // the quarter fill stopped short of the elbow). The notch is the kink
    // where the steep apex edge meets the flat top edge of the side point:
    // walk outward from the top point and take the midpoint between the last
    // steep column and the first flat column of the side point's top edge.
    // The result is fractional, which the clip-path antialiases like the rest
    // of the edge; when the boundary has no flat run the pick stands.
    const vertex = function (step, pick) {
      for (let x = xTop + step; x >= 0 && x < topY.length; x += step) {
        if (topY[x] < 0) continue;
        const towardSide = topY[x + step] - topY[x];
        // v2.8.61: the kink test demands a CLEAN steep entry, not merely a
        // nonzero approach. The apex edge drops about two rows per column;
        // the column entering the side point's flat top must drop at least
        // two rows itself, and the three columns before the run must drop at
        // least three rows in aggregate. A quantized gentle slope produces
        // plateaus whose approach is zero or one row — those are not the
        // elbow, and the old test accepted them whenever they sat within a
        // column of the nearest-boundary pick. The pick window widens to two
        // columns: a genuine coarse/hinted kink can sit two columns from the
        // pick, and the entry test — not the window — is what rejects the
        // smeared bends of an unhinted raster (the flat run of a 12.8px star
        // starts two columns early with a one-row entry at both device
        // scales, while the pick lands on the geometric elbow).
        if (towardSide !== 0) continue;
        if (topY[x + step] < 0 || topY[x + 2 * step] < 0) continue;
        if (topY[x + step] !== topY[x + 2 * step]) continue;
        const xb = x - step, xf = x - 4 * step;
        if (xb < 0 || xb >= topY.length || xf < 0 || xf >= topY.length) continue;
        if (topY[xb] < 0 || topY[xf] < 0) continue;
        const entry = topY[x] - topY[xb];
        const approach = topY[xb] - topY[xf];
        if (entry >= 2 && approach >= 3 && Math.abs(x - pick) <= 2) return x - step * 0.5;
      }
      return pick;
    };
    if (le >= 0) le = vertex(-1, le);
    if (re >= 0) re = vertex(1, re);
    // v2.8.55: geometric last resort. A noisy hinted glyph can defeat the
    // nearest-boundary scan; before this the fill then fell back to the
    // over-wide area curve and the elbow fix appeared to vanish (user-reported
    // 2026-12-18). A five-point star's elbow sits at a near-fixed fraction of
    // the ink width (~0.34 / ~0.66), so place the missing elbow there instead
    // of giving up.
    const width = right - left;
    if (le < 0) le = left + Math.round(0.344 * width);
    if (re < 0) re = left + Math.round(0.656 * width);
    return { left: le, right: re, ox: curve.ox };
  }
  // v2.8.52: page-x offset (from the glyph origin) of the star's elbow on one
  // side. Null when the boundary is too thin to locate either notch, so callers
  // fall back to the area curve.
  function elbowOffsetForSide(curve, side) {
    const e = elbowColumnsForCurve(curve);
    if (!e) return null;
    const col = side === 'left' ? e.left : e.right;
    if (col < 0) return null;
    return (col - e.ox) / (curve.scale || 1);
  }
  // Page-px offset from the glyph's origin (the cell's content edge) to the clip
  // boundary whose visible coverage area equals frac. The curve is piecewise
  // linear between column edges, so the inverse interpolates inside the column
  // that crosses frac — the ideal offset is subpixel.
  function clipOffsetForFrac(curve, frac, cellWidth) {
    const cum = curve.cum, ox = curve.ox;
    for (let x = 0; x < cum.length; x++) {
      if (cum[x] >= frac) {
        const prev = x > 0 ? cum[x - 1] : 0;
        const span = cum[x] - prev;
        const f = span > 0 ? (frac - prev) / span : 0;
        return Math.max(0, Math.min(cellWidth, ((x - ox) + f) / (curve.scale || 1)));
      }
    }
    return cellWidth;
  }
  // Page-exact edge shift for the partial star (2.6.4). The canvas curve
  // under-reads the page glyph's trailing ink, and the page glyph's hinted
  // raster lands subpixel-shifted by the star's subpixel phase, so the
  // canvas-computed boundary misses the page-exact one by a fraction of a
  // column. Measured live against the rendered site glyph (fill sweeps at
  // quarter fractions across stars 0/1/3, 2026-12-14): the shift is a smooth
  // function of the fraction and of phase = frac(starLeft). Calibrated at
  // 12.8px; scales linearly with glyph size. 2.8.48 refit the base term to
  // zero at frac=0.5: the half star is the symmetric case where the area
  // curve already lands the boundary on the glyph's centre, so the nine-point
  // fit's positive base there (+0.20px) overfilled it (user-reported
  // 2026-12-17, a half star reading ~52% of the glyph). The base is now an
  // upward parabola pinned to the same 0.25/0.75 values and crossing zero at
  // 0.5; only frac=0.5 moves, the quarter fills are untouched, and the
  // phase term is unchanged. Bound: the linear scaling to
  // other sizes is asserted, not re-measured per size, and there is no
  // in-extension recalibration path (the constants come from a live-site
  // measurement sweep). The correction itself is <~0.35px at 12.8px, so any
  // mis-scaling error stays a fraction of that at ordinary sizes and grows
  // only linearly with the glyph itself; tab/window zoom scales the CSS-px
  // size the caller passes (re-measured per paint), it does not change the
  // fitted shape. A non-positive/non-finite size falls back to the 12.8px
  // calibration scale rather than poisoning the edge.
  function edgeCorrectionForFrac(frac, phase, size) {
    const base = 0.57198 - 2.61486 * frac + 2.9418 * frac * frac;
    const slope = 0.14958 - 0.02522 * frac;
    const scale = Number.isFinite(size) && size > 0 ? size / 12.8 : 1;
    return (base + slope * phase) * scale;
  }
  // The page-exact fractional clip edge for the partial star (2.6.4), as a
  // page-x boundary: the canvas curve's ideal offset plus the measured page
  // correction. clip-path antialiases this fractional edge, so unlike the old
  // width-clip it needs no integer snapping. Only the fractional case is
  // corrected — a whole-star boundary sits exactly on the star edge, where the
  // correction would be meaningless. starLeft is the partial star's glyph
  // origin; its subpixel phase (frac of starLeft) drives the phase term.
  function pageEdgeForFrac(curve, frac, starLeft, cellWidth, size) {
    // The half step is the symmetric case and needs no area-curve clip: the
    // fill must end on the glyph's vertical centre line (the star's top
    // point), exactly what the site's native half star shows. The area curve's
    // 50% column sits a touch right of that line on the rendered glyph and
    // read as an overfilled half (user-reported 2026-12-17), so the half step
    // clips at the geometric centre and skips the curve and the correction.
    // Whole and quarter steps are unaffected: whole stars already use the
    // integer width-clip and .25/.75 keep the area-curve clip.
    if (frac === 0.5) return starLeft + cellWidth / 2;
    // v2.8.52: the quarter steps stop at the star's upper elbow, not at the
    // area-curve column. Past the elbow the top boundary climbs the top point's
    // edge faster (the user's "growth rate increases"), which read as an
    // overfilled quarter. .25 clips at the left elbow, .75 at the mirrored
    // right elbow, so the highest pink point sits exactly on the notch. Falls
    // back to the area curve when the boundary is too thin to locate it.
    if (frac === 0.25 || frac === 0.75) {
      const elbow = elbowOffsetForSide(curve, frac === 0.25 ? 'left' : 'right');
      if (elbow != null) return starLeft + Math.max(0, Math.min(cellWidth, elbow));
    }
    const ideal = clipOffsetForFrac(curve, frac, cellWidth);
    if (!(frac > 0 && frac < 1)) return starLeft + ideal;
    const phase = starLeft - Math.floor(starLeft);
    return starLeft + ideal + edgeCorrectionForFrac(frac, phase, size);
  }
  // Public entry for both paint paths (static rows and the interactive widget):
  // area-corrected clip offset for the star glyph of `el`, falling back to the
  // plain width fraction when the glyph cannot be measured.
  function clipOffsetForEl(el, frac, cellWidth) {
    if (!(frac > 0)) return 0;
    if (frac >= 1) return cellWidth;
    let curve = null, size = 0;
    try {
      const info = glyphInfoFor(el);
      curve = info && glyphAreaCurve(info);
      size = info ? info.size : 0;
    } catch (e) { curve = null; }
    if (!curve) return frac * cellWidth;
    // v2.8.61: same landmarks as the static fill. The widget used to clip on
    // the bare area curve, so its .25/.75 missed the elbow and its .5 missed
    // the glyph centre line while the static row beside it stopped on the
    // elbow and the centre. Route through pageEdgeForFrac and express the
    // page-exact edge back as an offset inside the cell, clamped like the
    // curve path always was.
    const rect = el.getBoundingClientRect();
    const edge = pageEdgeForFrac(curve, frac, rect.left, cellWidth, size);
    return Math.max(0, Math.min(cellWidth, edge - rect.left));
  }

  // Idempotent: unchanged geometry performs no writes (no mutation churn).
  function fixStaticRow(rowEl, stars) {
    const v = typeof stars === 'number' ? stars : NaN;
    // 0 is valid (clearing a rating zeroes the clip layer like the site does).
    if (!rowEl || !Number.isFinite(v) || v < 0 || v > 5) return false;
    const bottom = rowEl.querySelector('.stars-bottom');
    if (!bottom) return false;
    const baseSpans = [...bottom.querySelectorAll('.star')];
    if (baseSpans.length < 5) return false;
    const top = rowEl.querySelector('.stars-top');
    if (!top) return false;
    const topSpans = [...top.querySelectorAll('.star')];
    const k = Math.min(4, Math.floor(v));
    // Bail-out BEFORE any write: callers treat false as "untouched", so a
    // hidden/not-yet-laid-out row (zero-width spans) or a partially hydrated
    // clip layer (no span at index k to clip against) must leave the row
    // exactly as found instead of half-pinned with no clip write.
    if (topSpans.length <= k) return false;
    // Measure everything first, then write (the paintWidget pattern): every
    // pin width is read here so the pin loop below performs no
    // read-after-write layout flushes per span.
    const topRect = top.getBoundingClientRect();
    if (topRect.width <= 0) return false;
    const topRects = topSpans.map(s => s.getBoundingClientRect());
    if (topRects.some(r => r.width <= 0)) return false;
    const baseWidths = baseSpans.map(s => s.getBoundingClientRect().width);
    if (baseWidths.some(w => w <= 0)) return false;
    // Pin the pink spans to their gray twins' boxes. When every twin measured
    // one uniform width (within 0.01px; layout snaps widths to the 1/64px grid)
    // the pin is a row marker class plus a single --qs-star-w custom property,
    // and quarter-stars.css forces border-box, flex-shrink 0 and that width on
    // .stars-top and its .star spans — no inline style on the native markup.
    // Twins that genuinely differ (font fallback, mixed zoom) cannot share one
    // width, so the whole row falls back to the per-span inline pin below.
    const maxBaseW = Math.max(...baseWidths);
    const minBaseW = Math.min(...baseWidths);
    if (maxBaseW - minBaseW <= 0.01) {
      // Shed any inline pin a previous fallback paint left before the
      // stylesheet rules take over; no-op on a clean or already-uniform row.
      topSpans.forEach(span => restoreSavedStyles(span, PIN_PROPS));
      restoreSavedStyles(top, ['boxSizing']);
      if (!rowEl.classList.contains(GLYPH_PIN_CLASS)) rowEl.classList.add(GLYPH_PIN_CLASS);
      const starW = maxBaseW + 'px';
      if (rowEl.__qsGlyphPinW !== starW) {
        rowEl.style.setProperty('--qs-star-w', starW);
        rowEl.__qsGlyphPinW = starW;
      }
    } else {
      clearGlyphPin(rowEl);
      // Force border-box so the width we compute below maps 1:1 onto the clip
      // box regardless of the page's default sizing (the site resets to
      // border-box, but tippy clones / other contexts may not).
      setStyle(top, 'boxSizing', 'border-box');
      for (let i = 0; i < topSpans.length && i < baseSpans.length; i++) {
        // border-box so the pinned width equals the gray twin's FULL box: with
        // content-box the padding would make the pink glyph sit ~padding
        // narrower than its twin, misaligning the clip boundary in flex layouts.
        setStyle(topSpans[i], 'boxSizing', 'border-box');
        setStyle(topSpans[i], 'width', baseWidths[i] + 'px');
        setStyle(topSpans[i], 'flexShrink', '0');
      }
    }
    // Measure the pink row AFTER pinning so the clip boundary follows where the
    // glyphs actually render (origin offsets and prior compression included).
    // Defensive backstop: the pre-write base reads already reject the
    // hidden/not-laid-out row, and pinning to those positive widths cannot
    // re-zero a span — this only fires when the clip layer itself is
    // unpaintable (e.g. display:none), and the next pass retries it then.
    const rects = topSpans.map(s => s.getBoundingClientRect());
    if (!rects.length || rects.some(r => r.width <= 0)) {
      restoreStaticRow(rowEl);
      return false;
    }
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
    // Page-exact fractional clip (2.6.4). The partial star's boundary is a
    // FRACTIONAL page-x — the canvas curve's ideal offset plus the measured
    // page correction (edgeCorrectionForFrac) — and clip-path antialiases that
    // edge instead of snapping it to the column grid the way the old width-clip
    // did (2.6.3 snapped to the nearest integer boundary, missing the target
    // area by up to a whole column). The row's width is pinned to the FULL glyph
    // extent so the overflow clip never cuts before the fractional edge: the
    // clip-path is the only clip. Whole-star and zero ratings keep the integer
    // width-clip — their boundary sits exactly on a star edge, where there is no
    // ink to feather. Falls back to the plain width fraction when the glyph
    // cannot be measured.
    // Fallback widths (no curve / whole stars) snap UP to the same 1/64px
    // layout grid as pinnedW below, so the width-clip and clip-path paths
    // land on one grid instead of differing by a 2dp rounding residue.
    let widthPx, clipPx;
    // v2.8.60: the quarter steps need the glyph's area curve, which needs the
    // webfont. A paint that lands before the font set settles is wrong in one of
    // two ways: the curve is null (the private-use star renders blank, so the
    // painter falls back to a plain width fraction) or the curve was measured
    // off the fallback glyph and describes the wrong shape. Both are "painted
    // before the glyph was real", and both survived on the sorted views because
    // the paint counted as success and was never re-queued. Mark the row whenever
    // the paint landed before the font set settled so the caller re-invokes the
    // painter once the glyph is real; the mark clears on the next paint that
    // lands the real clip. Whole-star and zero rows never need the curve, so
    // they clear it too.
    const fontsSettled = !(document.fonts && document.fonts.status && document.fonts.status !== 'loaded');
    let stopgap = false;
    if (v <= 0) {
      widthPx = '0px';
      clipPx = '';
    } else if (frac > 0 && frac < 1) {
      let curve = null, size = 0;
      try {
        const info = glyphInfoFor(baseSpans[k]);
        curve = info && glyphAreaCurve(info);
        size = info ? info.size : 0;
      } catch (e) { curve = null; }
      if (curve) {
        const edge = pageEdgeForFrac(curve, frac, rects[k].left, rects[k].width, size);
        const fullW = rects[rects.length - 1].right - tr.left + borderR;
        // Layout snaps widths to the 1/64px grid: a width rounded to 2dp here
        // can render up to ~1/64px under fullW, and the inset below is measured
        // from the box's right edge, so the painted clip edge would shift left
        // by the shortfall. Snap the pinned width UP to the layout grid (never
        // under the full glyph extent) and derive the inset from that snapped
        // width, so the rendered right edge and the inset agree exactly.
        const pinnedW = Math.max(0, Math.ceil(fullW * 64) / 64);
        widthPx = pinnedW + 'px';
        clipPx = 'inset(0px ' + Math.max(0, tr.left + pinnedW - edge).toFixed(4) + 'px 0px 0px)';
        // A curve measured while the font set was still loading describes the
        // fallback glyph, not the star the page is about to paint.
        if (!fontsSettled) stopgap = true;
      } else {
        widthPx = (Math.ceil(Math.max(0, rects[k].left + frac * rects[k].width - tr.left + borderR) * 64) / 64) + 'px';
        clipPx = '';
        stopgap = true;
      }
    } else {
      // frac === 0 (whole stars): boundary at the partial star's left edge;
      // frac >= 1 (all five): boundary at its right edge.
      const off = frac >= 1 ? rects[k].width : 0;
      widthPx = (Math.ceil(Math.max(0, rects[k].left + off - tr.left + borderR) * 64) / 64) + 'px';
      clipPx = '';
    }
    // Compare-before-write on BOTH properties: an unchanged value performs no
    // CSSOM write, so the style observer that feeds mutations back into this
    // helper settles instead of re-entering forever. setStyle records the
    // original width and clip-path so restoreStaticRow can put the site back.
    // The wanted values go through the cssom probe first so the comparison is
    // against the exact string CSSOM echoes back (v2.8.61: trailing-zero cases
    // like 110.0670px vs the readback 110.067px used to mismatch forever and
    // rewrite both properties on every repaint).
    if ((top.style.width || '') !== cssom('width', widthPx)) setStyle(top, 'width', widthPx);
    if ((top.style.clipPath || '') !== cssom('clipPath', clipPx)) setStyle(top, 'clipPath', clipPx);
    rowEl.__qsGeomStopgap = stopgap;
    return true;
  }

  // Undo the pin: drop the stylesheet marker class and --qs-star-w first, then
  // restore the saved inline width/clip-path on .stars-top and any per-span
  // inline box-sizing/width/flex-shrink a non-uniform fallback paint wrote
  // back to whatever the site had. The caller restores the clip width itself
  // (it is a percentage it preserved separately). Idempotent: a row with
  // nothing recorded performs no writes.
  function restoreStaticRow(rowEl) {
    if (!rowEl) return;
    rowEl.__qsGeomStopgap = false;
    clearGlyphPin(rowEl);
    const top = rowEl.querySelector('.stars-top');
    if (!top) return;
    restoreSavedStyles(top, ['width', 'clipPath', 'boxSizing']);
    [...top.querySelectorAll('.star')].forEach(span => restoreSavedStyles(span, PIN_PROPS));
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
      if (id && GAME_ID_RE.test(id)) {
        row.__qsGeomGameId = id;
        row.__qsGeomGameNode = direct;
        return id;
      }
      row.__qsGeomGameId = null;
      row.__qsGeomGameNode = null;
      return null;
    }
    // Slow-path cache on the row itself: listing/sorted views have no
    // game_id ancestor, so without this every paint re-ran up to 7 subtree
    // queries per row. Only POSITIVE resolutions are cached — a null here
    // may just mean the owning card has not been inserted yet, and the next
    // paint must re-resolve. The direct-ancestor check above still runs
    // first on every call, so a row that gains a game_id ancestor (or is
    // re-homed under one) refreshes the cache instead of serving it stale.
    if (row.__qsGeomGameId && GAME_ID_RE.test(row.__qsGeomGameId) &&
        row.__qsGeomGameNode && row.__qsGeomGameNode.contains(row)) {
      // v2.8.61: re-validate the cached scope before serving it. A second game
      // card inserted into the same scope, or the owning card's game_id being
      // rewritten, must not serve the stale id; one subtree query per cached
      // row is still far cheaper than the seven-level slow path.
      const ids = new Set();
      row.__qsGeomGameNode.querySelectorAll('.game-cover[game_id], .quick-access-bar[game_id], .card[game_id], .user-rating[game_id]')
        .forEach(el => {
          const v = el.getAttribute('game_id');
          if (v && GAME_ID_RE.test(v)) ids.add(v);
        });
      if (ids.size === 1 && ids.has(row.__qsGeomGameId)) return row.__qsGeomGameId;
    }
    row.__qsGeomGameId = null;
    row.__qsGeomGameNode = null;
    let node = row.parentElement;
    for (let depth = 0; node && depth < 7; depth++, node = node.parentElement) {
      const ids = new Set();
      node.querySelectorAll('.game-cover[game_id], .quick-access-bar[game_id], .card[game_id], .user-rating[game_id]')
        .forEach(el => {
          const v = el.getAttribute('game_id');
          if (v && GAME_ID_RE.test(v)) ids.add(v);
        });
      if (ids.size === 1) {
        row.__qsGeomGameId = [...ids][0];
        row.__qsGeomGameNode = node;
        return row.__qsGeomGameId;
      }
      if (ids.size > 1) return null;
    }
    return null;
  }

  window.__bgdQSGeometry = {
    fixStaticRow: fixStaticRow, restoreStaticRow: restoreStaticRow, rowGameId: rowGameId,
    clipOffsetForEl: clipOffsetForEl, clipOffsetForFrac: clipOffsetForFrac,
    pageEdgeForFrac: pageEdgeForFrac, edgeCorrectionForFrac: edgeCorrectionForFrac,
    glyphInfoFor: glyphInfoFor, glyphAreaCurve: glyphAreaCurve
  };
})();
