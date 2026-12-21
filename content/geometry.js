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
  // class and ONE layout-neutral custom property (--qs-star-w) on the row,
  // consumed by content/quarter-stars.css to size .stars-top and its .star
  // spans. That custom property is the only inline style the uniform path
  // writes; the non-uniform fallback below is an explicit exception that
  // writes per-span inline geometry, and restoreStaticRow cleans it up.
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
    // The family is quoted so a name with spaces or a reserved word still
    // parses as one family token; an unquoted multi-token family makes the
    // canvas reject the whole font string and the raster come back empty,
    // which starved the area curve of its measurement.
    ctx.font = info.weight + ' ' + size + 'px "' + info.family + '"';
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
    const curve = {
      cum: cum, ox: ox, scale: scale, status: status
    };
    glyphCurveCache[key] = curve;
    return curve;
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
  // The star glyph's upper elbow vertices as fractions of its layout box. The
  // site's .star-ratings-static rows and the clone widget both paint the
  // FontAwesome 3.2.1 U+F005 glyph (the site's content: "\f005"), whose outline
  // advances 1664 font units and has its upper elbow vertices at x=558 (left)
  // and x=1106 (right). Anchoring the edge to the measured layout box makes it
  // scale with the glyph at every zoom and need no raster, devicePixelRatio, or
  // font-load state, so the edge cannot go stale between repaints.
  const STAR_ADVANCE_UNITS = 1664;
  const STAR_ELBOW_UNITS = { left: 558, right: 1106 };
  function elbowOffsetForFrac(frac, cellWidth) {
    const units = frac === 0.25 ? STAR_ELBOW_UNITS.left : STAR_ELBOW_UNITS.right;
    return cellWidth * units / STAR_ADVANCE_UNITS;
  }
  // The measured landmark edges: .25 and .75 at the glyph's upper elbows (fixed
  // fractions of the layout box) and .5 at its centre line. The landmark
  // override is intentional — the elbows are where the star's highest pink
  // point must sit exactly on the notch — and holds at every zoom and device
  // scale without a raster measurement.
  function landmarkEdge(lm, cellWidth) {
    if (lm === 0.5) return cellWidth / 2;
    return Math.max(0, Math.min(cellWidth, elbowOffsetForFrac(lm, cellWidth)));
  }
  // The landmarks sit slightly inside the area-curve edge (a fraction of a
  // pixel), so a fraction beside a landmark painted an edge outside it and the
  // fill receded on reaching the landmark. Hold the edge at the landmark it is
  // moving toward (and past the last landmark, never inside it), so the painted
  // edge is monotone non-decreasing for every input in (0,1).
  function clampToLandmark(off, frac, cellWidth) {
    if (frac < 0.25) return Math.min(off, landmarkEdge(0.25, cellWidth));
    if (frac < 0.5) return Math.min(off, landmarkEdge(0.5, cellWidth));
    if (frac < 0.75) return Math.min(off, landmarkEdge(0.75, cellWidth));
    return Math.max(off, landmarkEdge(0.75, cellWidth));
  }
  // Without a measurable glyph the edge interpolates between the same landmark
  // edges: a bare width fraction jumped up at .25/.75 and back down beside
  // them, so it was neither continuous nor monotone there.
  function landmarkOffsetForFrac(frac, cellWidth) {
    let lo = 0, hi = 0.25;
    if (frac > 0.25) { lo = 0.25; hi = 0.5; }
    if (frac > 0.5) { lo = 0.5; hi = 0.75; }
    if (frac > 0.75) { lo = 0.75; hi = 1; }
    const loEdge = lo === 0 ? 0 : landmarkEdge(lo, cellWidth);
    const hiEdge = hi === 1 ? cellWidth : landmarkEdge(hi, cellWidth);
    return loEdge + (hiEdge - loEdge) * (frac - lo) / (hi - lo);
  }
  // The page-exact fractional clip edge for the partial star (2.6.4), as a
  // page-x boundary: the canvas curve's ideal offset plus the measured page
  // correction, clamped to the landmark it approaches. clip-path antialiases
  // this fractional edge, so unlike the old width-clip it needs no integer
  // snapping. The .25/.75 quarter steps clip at the glyph's upper elbow and .5
  // at its centre line (fixed fractions of the layout box); other partial
  // fractions use the area curve plus correction, where a whole-star boundary
  // sits exactly on the star edge and needs none. starLeft is the partial
  // star's glyph origin; its subpixel phase (frac of starLeft) drives the phase
  // term for the area-curve path.
  function pageEdgeForFrac(curve, frac, starLeft, cellWidth, size) {
    // The half step is the symmetric case and needs no area-curve clip: the
    // fill must end on the glyph's vertical centre line (the star's top
    // point), exactly what the site's native half star shows. The area curve's
    // 50% column sits a touch right of that line on the rendered glyph and
    // read as an overfilled half (user-reported 2026-12-17), so the half step
    // clips at the geometric centre and skips the curve and the correction.
    if (frac === 0.5) return starLeft + cellWidth / 2;
    // The quarter steps stop at the star's upper elbow: .25 at the left elbow,
    // .75 at the mirrored right elbow, so the highest pink point sits exactly
    // on the notch.
    if (frac === 0.25 || frac === 0.75) {
      return starLeft + landmarkEdge(frac, cellWidth);
    }
    if (!curve) return starLeft + landmarkOffsetForFrac(frac, cellWidth);
    const ideal = clipOffsetForFrac(curve, frac, cellWidth);
    if (!(frac > 0 && frac < 1)) return starLeft + ideal;
    const phase = starLeft - Math.floor(starLeft);
    const off = ideal + edgeCorrectionForFrac(frac, phase, size);
    return starLeft + clampToLandmark(off, frac, cellWidth);
  }
  // Public entry for both paint paths (static rows and the interactive widget):
  // page-exact clip offset (layout-box landmarks for .25/.5/.75, area-corrected
  // curve otherwise) for the star glyph of `el`, falling back to the plain
  // width fraction when the glyph cannot be measured.
  function clipOffsetForEl(el, frac, cellWidth) {
    if (!(frac > 0)) return 0;
    if (frac >= 1) return cellWidth;
    let curve = null, size = 0;
    if (frac !== 0.25 && frac !== 0.5 && frac !== 0.75) {
      try {
        const info = glyphInfoFor(el);
        curve = info && glyphAreaCurve(info);
        size = info ? info.size : 0;
      } catch (e) { curve = null; }
    }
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
    // read-after-write layout flushes per span. No guard on .stars-top's own
    // width: at the 0.5 minimum (and in the tippy template) it starts at the
    // site's "width:0%" while its spans are fully laid out, and this helper is
    // exactly what rewrites that width - the span checks below already reject
    // a hidden/not-yet-laid-out row.
    const topRects = topSpans.map(s => s.getBoundingClientRect());
    if (topRects.some(r => r.width <= 0)) return false;
    const baseWidths = baseSpans.map(s => s.getBoundingClientRect().width);
    if (baseWidths.some(w => w <= 0)) return false;
    // Pin the pink spans to their gray twins' boxes. When every twin measured
    // one uniform width (within 0.01px; layout snaps widths to the 1/64px grid)
    // the pin is a row marker class plus a single layout-neutral --qs-star-w
    // custom property on the row, and quarter-stars.css forces border-box,
    // flex-shrink 0 and that width on .stars-top and its .star spans — the
    // native markup carries no inline geometry beyond that custom property.
    // Twins that genuinely differ (font fallback, mixed zoom) cannot share one
    // width, so the whole row falls back to the explicit per-span inline pin
    // below, which restoreStaticRow removes again.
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
    // ink to feather. Quarter, half and whole steps need no area curve; other
    // partial fractions fall back to the plain width fraction when the glyph
    // cannot be measured.
    // Fallback widths (no curve / whole stars) snap UP to the same 1/64px
    // layout grid as pinnedW below, so the width-clip and clip-path paths
    // land on one grid instead of differing by a 2dp rounding residue.
    let widthPx, clipPx;
    if (v <= 0) {
      widthPx = '0px';
      clipPx = '';
    } else if (frac > 0 && frac < 1) {
      let curve = null, size = 0;
      if (frac !== 0.25 && frac !== 0.5 && frac !== 0.75) {
        try {
          const info = glyphInfoFor(baseSpans[k]);
          curve = info && glyphAreaCurve(info);
          size = info ? info.size : 0;
        } catch (e) { curve = null; }
      }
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
    elbowOffsetForFrac: elbowOffsetForFrac,
    glyphInfoFor: glyphInfoFor, glyphAreaCurve: glyphAreaCurve
  };
})();
