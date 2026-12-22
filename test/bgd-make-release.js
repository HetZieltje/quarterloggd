// Builds the web-store release artifact: stages the shipping file set into
// dist/quarterloggd/ and zips it to dist/quarterloggd-<version>.zip with
// manifest.json at the zip root. The repo and the test mirror are not the
// upload; this zip is. The shipping file set comes from bgd-make-test-ext.js
// so the two builds can never drift.
//
// Release gate: no personal information and no dev-only surface may ship.
// The scan fails the build on any username, real name, email, or absolute
// machine path inside a shipping file.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const lib = require('./bgd-make-test-ext.js');

const SRC = lib.SRC;
const manifest = JSON.parse(fs.readFileSync(path.join(SRC, 'manifest.json'), 'utf8'));
const shipped = lib.collectShipped();

const leaks = lib.findLeaks(shipped);
if (leaks.length) {
  console.error('release gate: personal information in shipping files:\n  - ' + leaks.join('\n  - '));
  process.exit(1);
}

const outDir = path.join(SRC, 'dist');
// Stage into its own directory and remove only that: dist/ can hold other
// local artifacts (a previous store zip, another checkout's output) that this
// build has no business deleting.
const stage = path.join(outDir, 'quarterloggd');
fs.rmSync(stage, { recursive: true, force: true });
fs.mkdirSync(stage, { recursive: true });
for (const file of [...shipped].sort()) {
  const dest = path.join(stage, file);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(path.join(SRC, file), dest);
}

// Optional zip, same contract as dev/package-release.js: probe PowerShell
// first and skip with a message instead of failing the release after staging
// (the staged folder is the deliverable).
const zip = path.join(outDir, 'quarterloggd-' + manifest.version + '.zip');
const powershell = (command) => spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { encoding: 'utf8' });
const probe = powershell('if (Get-Command Compress-Archive -ErrorAction SilentlyContinue) { "yes" } else { "no" }');
if (probe.error || probe.status !== 0 || (probe.stdout || '').trim() !== 'yes') {
  console.log('zip skipped: PowerShell Compress-Archive is not available; the staged folder is at ' + stage);
  process.exit(0);
}
if (fs.existsSync(zip)) fs.rmSync(zip, { force: true });
const zipped = powershell('Compress-Archive -Path ' + JSON.stringify(stage + '\\*') + ' -DestinationPath ' + JSON.stringify(zip) + ' -Force');
if (zipped.error || zipped.status !== 0 || !fs.existsSync(zip)) {
  const detail = ((zipped.stderr || '').trim() || (zipped.error && zipped.error.message) || 'unknown error').split(/\r?\n/)[0];
  console.log('zip skipped: Compress-Archive failed (' + detail + '); the staged folder is at ' + stage);
  process.exit(0);
}
const hash = crypto.createHash('sha256').update(fs.readFileSync(zip)).digest('hex');
console.log('release written to ' + zip);
console.log('Quarterloggd v' + manifest.version + ', ' + shipped.size + ' files, sha256 ' + hash);
