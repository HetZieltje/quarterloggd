// Creates a test-only copy of the extension with file:// + localhost matches added,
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
  cs.matches = [...new Set([...(cs.matches || []), 'file:///*', 'http://127.0.0.1/*', 'http://localhost/*'])];
}
fs.writeFileSync(path.join(DST, 'manifest.json'), JSON.stringify(manifest, null, 2));
console.log('test extension written to', DST);
