// Creates a test-only copy of the extension with file:// + localhost matches added,
// so the harness page can be loaded headlessly. Shipping manifest stays clean.
const fs = require('fs');
const path = require('path');

const SRC = 'C:\\Users\\examplename\\.t3\\scratch\\2026-12-04-hey-5c669788\\backloggd-quarter-stars';
const DST = path.join(SRC, 'test', 'extension-test');

fs.rmSync(DST, { recursive: true, force: true });
fs.mkdirSync(DST, { recursive: true });
fs.cpSync(path.join(SRC, 'content'), path.join(DST, 'content'), { recursive: true });
fs.cpSync(path.join(SRC, 'icons'), path.join(DST, 'icons'), { recursive: true });
// V2 files referenced by the manifest must exist or Chrome refuses the unpacked load.
// Guarded so the script also works when run against pre-V2 builds.
for (const p of ['background', 'options']) {
  if (fs.existsSync(path.join(SRC, p))) fs.cpSync(path.join(SRC, p), path.join(DST, p), { recursive: true });
}
for (const p of ['options.html', 'options.js']) {
  if (fs.existsSync(path.join(SRC, p))) fs.cpSync(path.join(SRC, p), path.join(DST, p));
}

const manifest = JSON.parse(fs.readFileSync(path.join(SRC, 'manifest.json'), 'utf8'));
for (const cs of manifest.content_scripts || []) {
  cs.matches = [...new Set([...(cs.matches || []), 'file:///*', 'http://127.0.0.1/*', 'http://localhost/*'])];
}
fs.writeFileSync(path.join(DST, 'manifest.json'), JSON.stringify(manifest, null, 2));
console.log('test extension written to', DST);
