// Packages the shipping browser extension into release/v<version>/:
//   node dev/package-release.js
// The version comes from manifest.json (never hardcoded). Only files the
// extension actually ships are copied; test/, server/, dev/, docs and
// node_modules never make it in. The assembled copy is validated (every
// manifest/HTML reference resolves, every JS file passes `node --check`, no
// stray files) and, when PowerShell's Compress-Archive is available, zipped
// next to the folder. The folder itself is the deliverable.
// Pure Node, no dependencies, same style as dev/make-icons.js.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
// The shipping file set lives in exactly one place: the same module the test
// mirror and the other packager use, so the three builds can never drift.
const lib = require('../test/bgd-make-test-ext.js');

const ROOT = lib.SRC;
const RELEASE_ROOT = path.join(ROOT, 'release');
const rel = (abs) => lib.rel(abs, ROOT);

function validate(releaseDir, manifest, shipped) {
  const errors = [];

  // 1. The shipping manifest must parse and keep its identity.
  const manifestAbs = path.join(releaseDir, 'manifest.json');
  let copy;
  try {
    copy = JSON.parse(fs.readFileSync(manifestAbs, 'utf8'));
  } catch (err) {
    throw new Error(`release manifest.json does not parse: ${err.message}`);
  }
  if (copy.manifest_version !== 3) errors.push(`manifest_version must be 3, got ${copy.manifest_version}`);
  if (!copy.version) errors.push('manifest.json has no version');
  if (copy.version !== manifest.version) errors.push(`release version ${copy.version} != source version ${manifest.version}`);

  // 2. Every path referenced by the manifest exists in the release.
  for (const ref of lib.manifestRefs(copy)) {
    const abs = path.join(releaseDir, ref.replace(/\\/g, '/'));
    if (!fs.existsSync(abs)) errors.push(`manifest references missing file: ${ref}`);
  }

  // 3. Every path referenced by the shipped HTML pages exists too.
  for (const page of ['popup.html', 'options.html']) {
    const pageAbs = path.join(releaseDir, page);
    if (!fs.existsSync(pageAbs)) continue;
    for (const ref of lib.htmlRefs(pageAbs)) {
      const abs = path.resolve(path.dirname(pageAbs), ref);
      if (!fs.existsSync(abs)) errors.push(`${page} references missing file: ${ref}`);
    }
  }

  // 4. Every expected file arrived, and nothing else did.
  const actual = lib.walkFiles(releaseDir).map((abs) => lib.rel(abs, releaseDir));
  for (const file of shipped) {
    if (!actual.includes(file)) errors.push(`shipping file was not copied: ${file}`);
  }
  for (const file of actual) {
    if (!shipped.has(file)) errors.push(`unexpected file in release: ${file}`);
    if (lib.FORBIDDEN.some((re) => re.test(file))) errors.push(`forbidden file in release: ${file}`);
  }

  // 5. Every shipped .js file must be syntactically valid.
  const jsFiles = actual.filter((file) => file.endsWith('.js')).sort();
  for (const file of jsFiles) {
    const abs = path.join(releaseDir, file);
    const res = spawnSync(process.execPath, ['--check', abs], { encoding: 'utf8' });
    if (res.error) {
      errors.push(`${file}: node --check could not run: ${res.error.message}`);
    } else if (res.status !== 0) {
      const detail = (res.stderr || '').trim().split(/\r?\n/).slice(0, 4).join(' ');
      errors.push(`${file}: node --check failed: ${detail}`);
    }
  }

  if (errors.length) {
    throw new Error(`release validation failed (${errors.length} problem${errors.length === 1 ? '' : 's'}):\n  - ${errors.join('\n  - ')}`);
  }
  console.log(`validated: ${actual.length} files, ${jsFiles.length} JS files passed node --check`);
}

function printSummary(releaseDir, version) {
  const files = lib.walkFiles(releaseDir).map((abs) => ({
    rel: path.relative(releaseDir, abs).split(path.sep).join('/'),
    size: fs.statSync(abs).size,
  }));
  files.sort((a, b) => b.size - a.size || a.rel.localeCompare(b.rel));
  const total = files.reduce((sum, file) => sum + file.size, 0);
  const width = Math.max(...files.map((file) => file.rel.length));

  console.log('');
  console.log(`release/v${version}  (extension version ${version})`);
  console.log(`${files.length} files, ${total} bytes total`);
  for (const file of files) {
    console.log(`  ${file.rel.padEnd(width)}  ${String(file.size).padStart(8)} bytes`);
  }
}

// Optional zip: only when PowerShell's Compress-Archive is reachable, and a
// failure never fails the release (the folder is the deliverable).
function tryZip(releaseDir, version) {
  const zipPath = path.join(RELEASE_ROOT, `quarterloggd-${version}.zip`);
  const quote = (value) => `'${value.replace(/'/g, "''")}'`;
  const powershell = (command) => spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', command], { encoding: 'utf8' });

  const probe = powershell('if (Get-Command Compress-Archive -ErrorAction SilentlyContinue) { "yes" } else { "no" }');
  if (probe.error || probe.status !== 0 || (probe.stdout || '').trim() !== 'yes') {
    console.log('zip: PowerShell Compress-Archive is not available - skipping');
    return;
  }

  if (fs.existsSync(zipPath)) fs.rmSync(zipPath, { force: true });
  console.log(`zip: compressing ${rel(releaseDir)} with Compress-Archive ...`);
  const cmd = `Compress-Archive -Path ${quote(path.join(releaseDir, '*'))} -DestinationPath ${quote(zipPath)} -Force`;
  const res = powershell(cmd);
  if (res.error || res.status !== 0 || !fs.existsSync(zipPath)) {
    const detail = ((res.stderr || '').trim() || (res.error && res.error.message) || 'unknown error').split(/\r?\n/)[0];
    console.log(`zip: failed - skipping (${detail})`);
    if (fs.existsSync(zipPath)) fs.rmSync(zipPath, { force: true });
    return;
  }
  console.log(`zip: release/quarterloggd-${version}.zip  ${fs.statSync(zipPath).size} bytes`);
}

// Prune every release older than the one just built so the disk only ever
// holds the current version. Removes the other release/v<version>/ trees and
// their release/quarterloggd-<version>.zip store zips. The version just
// built and its zip are kept.
function pruneOldReleases(version) {
  const removed = [];
  if (fs.existsSync(RELEASE_ROOT)) {
    for (const entry of fs.readdirSync(RELEASE_ROOT, { withFileTypes: true })) {
      if (entry.isDirectory() && /^v\d+\.\d+\.\d+$/.test(entry.name) && entry.name !== 'v' + version) {
        fs.rmSync(path.join(RELEASE_ROOT, entry.name), { recursive: true, force: true });
        removed.push('release/' + entry.name + '/');
      } else if (entry.isFile() && /^quarterloggd-\d+\.\d+\.\d+\.zip$/.test(entry.name) && entry.name !== 'quarterloggd-' + version + '.zip') {
        fs.rmSync(path.join(RELEASE_ROOT, entry.name), { force: true });
        removed.push('release/' + entry.name);
      }
    }
  }
  if (removed.length) {
    console.log('pruned ' + removed.length + ' old release artifact' + (removed.length === 1 ? '' : 's') + ': ' + removed.join(', '));
  }
}

function main() {
  const manifestPath = path.join(ROOT, 'manifest.json');
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    throw new Error(`cannot read manifest.json: ${err.message}`);
  }
  const version = manifest.version;
  if (!version) throw new Error('manifest.json has no version field');

  console.log(`package-release: Quarterloggd v${version}`);
  const releaseDir = path.join(RELEASE_ROOT, `v${version}`);
  if (fs.existsSync(releaseDir)) {
    console.log(`cleaning ${rel(releaseDir)}`);
    fs.rmSync(releaseDir, { recursive: true, force: true });
  }
  fs.mkdirSync(releaseDir, { recursive: true });

  const shipped = lib.collectShipped();
  // Release gate: no username, real name, email or machine path may ship. The
  // patterns are shared with test/bgd-make-release.js so both packagers agree.
  const leaks = lib.findLeaks(shipped);
  if (leaks.length) {
    throw new Error(`personal information in shipping files:\n  - ${leaks.join('\n  - ')}`);
  }
  console.log(`copying ${shipped.size} shipping files ...`);
  for (const file of [...shipped].sort()) {
    const dest = path.join(releaseDir, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.cpSync(path.join(ROOT, file), dest);
  }

  console.log('validating release ...');
  validate(releaseDir, manifest, shipped);
  printSummary(releaseDir, version);
  tryZip(releaseDir, version);
  pruneOldReleases(version);
  console.log('package-release: OK');
}

try {
  main();
} catch (err) {
  console.error(`package-release: FAILED - ${err.message}`);
  process.exitCode = 1;
}
