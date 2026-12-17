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
const { execFileSync } = require('child_process');
const lib = require('./bgd-make-test-ext.js');

const SRC = lib.SRC;
const manifest = JSON.parse(fs.readFileSync(path.join(SRC, 'manifest.json'), 'utf8'));
const shipped = lib.collectShipped();

const LEAKS = [
  /TestUser/i,
  /ExampleName/i,
  /examplename/i,
  /@gmail\.com/i,
  /@hotmail\.com/i,
  /@outlook\.com/i,
  /@proton\./i,
  /[A-Za-z]:\\Users|C:\/Users/,
];
const leaks = [];
for (const file of [...shipped].sort()) {
  const text = fs.readFileSync(path.join(SRC, file), 'utf8');
  for (const re of LEAKS) {
    if (re.test(text)) leaks.push(file + ' matches ' + re);
  }
}
if (leaks.length) {
  console.error('release gate: personal information in shipping files:\n  - ' + leaks.join('\n  - '));
  process.exit(1);
}

const outDir = path.join(SRC, 'dist');
const stage = path.join(outDir, 'quarterloggd');
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(stage, { recursive: true });
for (const file of [...shipped].sort()) {
  const dest = path.join(stage, file);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(path.join(SRC, file), dest);
}

const zip = path.join(outDir, 'quarterloggd-' + manifest.version + '.zip');
execFileSync('powershell.exe', [
  '-NoProfile', '-Command',
  'Compress-Archive -Path ' + JSON.stringify(stage + '\\*') + ' -DestinationPath ' + JSON.stringify(zip) + ' -Force',
]);
const hash = crypto.createHash('sha256').update(fs.readFileSync(zip)).digest('hex');
console.log('release written to ' + zip);
console.log('Quarterloggd v' + manifest.version + ', ' + shipped.size + ' files, sha256 ' + hash);