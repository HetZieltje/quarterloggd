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

const ROOT = path.join(__dirname, '..');
const RELEASE_ROOT = path.join(ROOT, 'release');

// Root-level files that ship alongside their folders.
const ROOT_FILES = [
  'manifest.json',
  'popup.html',
  'popup.js',
  'options.html',
  'options.js',
];
// Hand-picked files inside folders that also hold non-shipping files.
// options/popup.css is shipped because popup.html links it.
const EXTRA_FILES = [
  'options/options.css',
  'options/popup.css',
  'options/export-core.js',
  'options/connect-flow.js',
  'options/error-copy.js',
];
// Folders that ship, with the only file types allowed inside them.
const FOLDERS = [
  { dir: 'content', exts: ['.js', '.css'] },
  { dir: 'background', exts: ['.js'] },
  { dir: 'icons', exts: ['.png'] },
];
// Never allowed in a release, even if a copy rule ever changed.
const FORBIDDEN = [
  /(^|\/)(test|server|dev|node_modules|\.git)(\/|$)/,
  /\.md$/i,
];

function rel(abs) {
  return path.relative(ROOT, abs).split(path.sep).join('/');
}

// Recursively list files under absDir (absolute paths), sorted for stable output.
function walkFiles(absDir) {
  const out = [];
  const entries = fs.readdirSync(absDir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const abs = path.join(absDir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(abs));
    else if (entry.isFile()) out.push(abs);
  }
  return out;
}

// The exact set of repo-relative paths that ship, e.g. "content/foreign.js".
function collectShipped() {
  const shipped = new Set();
  for (const file of [...ROOT_FILES, ...EXTRA_FILES]) {
    const abs = path.join(ROOT, file);
    if (!fs.existsSync(abs)) throw new Error(`shipping file is missing: ${file}`);
    shipped.add(file);
  }
  for (const { dir, exts } of FOLDERS) {
    const absDir = path.join(ROOT, dir);
    if (!fs.existsSync(absDir)) throw new Error(`shipping folder is missing: ${dir}/`);
    for (const abs of walkFiles(absDir)) {
      if (!exts.includes(path.extname(abs).toLowerCase())) {
        throw new Error(`unsupported file type in shipping folder: ${rel(abs)}`);
      }
      shipped.add(rel(abs));
    }
  }
  return shipped;
}

// Every local path the manifest points at (content scripts, service worker,
// popup, options page, icons, web-accessible resources, ...).
function manifestRefs(manifest) {
  const refs = [];
  const push = (value) => {
    if (typeof value === 'string' && value) refs.push(value);
  };
  for (const script of manifest.content_scripts || []) {
    (script.js || []).forEach(push);
    (script.css || []).forEach(push);
  }
  if (manifest.background) push(manifest.background.service_worker);
  if (manifest.action) push(manifest.action.default_popup);
  if (manifest.options_ui) push(manifest.options_ui.page);
  if (manifest.side_panel) push(manifest.side_panel.default_path);
  if (manifest.devtools_page) push(manifest.devtools_page);
  if (manifest.icons) Object.values(manifest.icons).forEach(push);
  if (manifest.action && manifest.action.default_icon) {
    const icon = manifest.action.default_icon;
    if (typeof icon === 'string') push(icon);
    else Object.values(icon).forEach(push);
  }
  for (const entry of manifest.web_accessible_resources || []) {
    if (typeof entry === 'string') push(entry);
    else (entry.resources || []).forEach(push);
  }
  return refs;
}

// Local src/href targets inside an HTML file (skips "#", data:, http(s): ...).
function htmlRefs(htmlAbs) {
  const text = fs.readFileSync(htmlAbs, 'utf8');
  const refs = [];
  const re = /\b(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
  let match;
  while ((match = re.exec(text)) !== null) {
    const value = (match[1] !== undefined ? match[1] : match[2]).trim();
    if (!value || value.startsWith('#') || value.startsWith('//')) continue;
    if (/^(?:[a-z][a-z0-9+.-]*:|\/)/i.test(value)) continue;
    refs.push(value.split(/[?#]/)[0]);
  }
  return refs;
}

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
  for (const ref of manifestRefs(copy)) {
    const abs = path.join(releaseDir, ref.replace(/\\/g, '/'));
    if (!fs.existsSync(abs)) errors.push(`manifest references missing file: ${ref}`);
  }

  // 3. Every path referenced by the shipped HTML pages exists too.
  for (const page of ['popup.html', 'options.html']) {
    const pageAbs = path.join(releaseDir, page);
    if (!fs.existsSync(pageAbs)) continue;
    for (const ref of htmlRefs(pageAbs)) {
      const abs = path.resolve(path.dirname(pageAbs), ref);
      if (!fs.existsSync(abs)) errors.push(`${page} references missing file: ${ref}`);
    }
  }

  // 4. Every expected file arrived, and nothing else did.
  const actual = walkFiles(releaseDir).map((abs) => path.relative(releaseDir, abs).split(path.sep).join('/'));
  for (const file of shipped) {
    if (!actual.includes(file)) errors.push(`shipping file was not copied: ${file}`);
  }
  for (const file of actual) {
    if (!shipped.has(file)) errors.push(`unexpected file in release: ${file}`);
    if (FORBIDDEN.some((re) => re.test(file))) errors.push(`forbidden file in release: ${file}`);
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
  const files = walkFiles(releaseDir).map((abs) => ({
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
  const zipPath = path.join(RELEASE_ROOT, `bgd-qs-v${version}.zip`);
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
  console.log(`zip: release/bgd-qs-v${version}.zip  ${fs.statSync(zipPath).size} bytes`);
}

// Prune every release older than the one just built so the disk only ever
// holds the current version. Removes the other release/v<version>/ trees,
// their release/bgd-qs-v<version>.zip files, and the older
// dist/quarterloggd-<version>.zip store copies. The version just built, and
// its dist copy when present, are kept. The unpacked dist/quarterloggd/
// folder is not versioned and is never touched here.
function pruneOldReleases(version) {
  const removed = [];
  if (fs.existsSync(RELEASE_ROOT)) {
    for (const entry of fs.readdirSync(RELEASE_ROOT, { withFileTypes: true })) {
      if (entry.isDirectory() && /^v\d+\.\d+\.\d+$/.test(entry.name) && entry.name !== 'v' + version) {
        fs.rmSync(path.join(RELEASE_ROOT, entry.name), { recursive: true, force: true });
        removed.push('release/' + entry.name + '/');
      } else if (entry.isFile() && /^bgd-qs-v\d+\.\d+\.\d+\.zip$/.test(entry.name) && entry.name !== 'bgd-qs-v' + version + '.zip') {
        fs.rmSync(path.join(RELEASE_ROOT, entry.name), { force: true });
        removed.push('release/' + entry.name);
      }
    }
  }
  const distRoot = path.join(ROOT, 'dist');
  if (fs.existsSync(distRoot)) {
    for (const entry of fs.readdirSync(distRoot, { withFileTypes: true })) {
      if (entry.isFile() && /^quarterloggd-\d+\.\d+\.\d+\.zip$/.test(entry.name) && entry.name !== 'quarterloggd-' + version + '.zip') {
        fs.rmSync(path.join(distRoot, entry.name), { force: true });
        removed.push('dist/' + entry.name);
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

  const shipped = collectShipped();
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
