// Creates a test-only copy of the extension with localhost matches added,
// so the harness page can be loaded headlessly. Shipping manifest stays clean.
// Builds from the checkout this script lives in (QS_SRC_DIR overrides), so it
// works identically in the main checkout and in worktrees.
const fs = require('fs');
const path = require('path');

const SRC = process.env.QS_SRC_DIR || path.join(__dirname, '..');
const DST = path.join(__dirname, 'extension-test');

fs.rmSync(DST, { recursive: true, force: true });
fs.mkdirSync(DST, { recursive: true });
fs.cpSync(path.join(SRC, 'content'), path.join(DST, 'content'), { recursive: true });
fs.cpSync(path.join(SRC, 'icons'), path.join(DST, 'icons'), { recursive: true });
// V2 files referenced by the manifest must exist or Chrome refuses the unpacked load.
// Guarded so the script also works when run against pre-V2 builds.
for (const p of ['background', 'options']) {
  if (fs.existsSync(path.join(SRC, p))) fs.cpSync(path.join(SRC, p), path.join(DST, p), { recursive: true });
}
for (const p of ['options.html', 'options.js', 'popup.html', 'popup.js']) {
  if (fs.existsSync(path.join(SRC, p))) fs.cpSync(path.join(SRC, p), path.join(DST, p));
}

const manifest = JSON.parse(fs.readFileSync(path.join(SRC, 'manifest.json'), 'utf8'));
for (const cs of manifest.content_scripts || []) {
  // The harness page (http://127.0.0.1:8765) needs BOTH worlds injected: the
  // MAIN-world bridge (window.__bgdQS, driven by the V1 suite) AND the
  // isolated-world content scripts. file:// is not used by any test, so it is
  // not added - the bridge never lands on file pages.
  cs.matches = [...new Set([...(cs.matches || []), 'http://127.0.0.1/*', 'http://localhost/*'])];
  // The shipping manifest gates content/v2-autobind.js out of static injection
  // (the SW injects it programmatically for legacy-marker self-heal). The test
  // mirror re-adds it to the isolated-world entry so the abandoned-flow /
  // self-heal CDP section exercises the content script across page reloads
  // exactly as it did before the gate; the file is copied above and validated below.
  if (cs.world !== 'MAIN' && Array.isArray(cs.js) && !cs.js.includes('content/v2-autobind.js')) {
    cs.js.push('content/v2-autobind.js');
  }
}
// The dev API origin ships only in the mirror - never in the real extension.
manifest.host_permissions = [...new Set([...(manifest.host_permissions || []), 'http://localhost:8787/*'])];

// Every path the manifest references must exist in the mirror: Chrome refuses
// the whole unpacked load (opaque error) when one is missing, so fail loudly here.
const refs = [];
for (const cs of manifest.content_scripts || []) {
  for (const f of cs.js || []) refs.push(f);
  for (const f of cs.css || []) refs.push(f);
}
if (manifest.background && manifest.background.service_worker) refs.push(manifest.background.service_worker);
if (manifest.action && manifest.action.default_popup) refs.push(manifest.action.default_popup);
if (manifest.options_ui && manifest.options_ui.page) refs.push(manifest.options_ui.page);
for (const f of Object.values(manifest.icons || {})) refs.push(f);
const missing = refs.filter(f => !fs.existsSync(path.join(DST, f)));
if (missing.length) {
  console.error('test extension is incomplete - manifest references missing from the build:');
  for (const f of missing) console.error('  ' + f);
  process.exit(1);
}

fs.writeFileSync(path.join(DST, 'manifest.json'), JSON.stringify(manifest, null, 2));
console.log('test extension written to', DST);
