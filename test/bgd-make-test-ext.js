// Creates a test-only copy of the extension with localhost matches added,
// so the harness page can be loaded headlessly. Shipping manifest stays clean.
// Builds from the checkout this script lives in (QS_SRC_DIR overrides), so it
// works identically in the main checkout and in worktrees.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const SRC = process.env.QS_SRC_DIR || path.join(__dirname, '..');
const DST = path.join(__dirname, 'extension-test');

const ROOT_FILES = [
  'manifest.json',
  'popup.html',
  'popup.js',
  'options.html',
  'options.js',
];
const EXTRA_FILES = [
  'options/options.css',
  'options/popup.css',
  'options/export-core.js',
  'options/connect-flow.js',
  'options/error-copy.js',
];
const FOLDERS = [
  { dir: 'content', exts: ['.js', '.css'] },
  { dir: 'background', exts: ['.js'] },
  { dir: 'icons', exts: ['.png'] },
];
const FORBIDDEN = [
  /(^|\/)(test|server|dev|node_modules|\.git)(\/|$)/,
  /\.md$/i,
];

function rel(abs, root) {
  return path.relative(root, abs).split(path.sep).join('/');
}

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

function collectShipped() {
  const shipped = new Set();
  for (const file of [...ROOT_FILES, ...EXTRA_FILES]) {
    const abs = path.join(SRC, file);
    if (!fs.existsSync(abs)) throw new Error(`shipping file is missing: ${file}`);
    shipped.add(file);
  }
  for (const { dir, exts } of FOLDERS) {
    const absDir = path.join(SRC, dir);
    if (!fs.existsSync(absDir)) throw new Error(`shipping folder is missing: ${dir}/`);
    for (const abs of walkFiles(absDir)) {
      if (!exts.includes(path.extname(abs).toLowerCase())) {
        throw new Error(`unsupported file type in shipping folder: ${rel(abs, SRC)}`);
      }
      shipped.add(rel(abs, SRC));
    }
  }
  return shipped;
}

// Release gate: no personal information and no dev-only surface may ship.
// Shared by BOTH packagers (test/bgd-make-release.js and dev/package-release.js)
// so the documented release command cannot bypass the scan.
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

// Scan every shipping file for the leak patterns. Returns "file matches Re"
// strings; an empty array means clean.
function findLeaks(shipped) {
  const leaks = [];
  for (const file of [...shipped].sort()) {
    const text = fs.readFileSync(path.join(SRC, file), 'utf8');
    for (const re of LEAKS) {
      if (re.test(text)) leaks.push(file + ' matches ' + re);
    }
  }
  return leaks;
}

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

function validate(buildDir, manifest, shipped) {
  const errors = [];
  const manifestAbs = path.join(buildDir, 'manifest.json');
  let copy;
  try {
    copy = JSON.parse(fs.readFileSync(manifestAbs, 'utf8'));
  } catch (err) {
    throw new Error(`test manifest.json does not parse: ${err.message}`);
  }
  if (copy.manifest_version !== 3) errors.push(`manifest_version must be 3, got ${copy.manifest_version}`);
  if (copy.version !== manifest.version) errors.push(`test mirror version ${copy.version} != source version ${manifest.version}`);

  // preview-inject.js carries its own copy of the version (the preview browser
  // has no manifest to read at runtime), so the two drift apart whenever a
  // wave forgets to copy the injector. The file is gitignored, so a fresh
  // checkout without it skips the check; the first `version:` inside the CFG
  // literal is the one that matters (the re-entry guard returns its own
  // version string earlier in the file).
  const injectAbs = path.join(__dirname, 'preview-inject.js');
  if (fs.existsSync(injectAbs)) {
    const injectSrc = fs.readFileSync(injectAbs, 'utf8');
    const vm = /var CFG = \{[\s\S]{0,400}?version:\s*'([^']*)'/.exec(injectSrc);
    if (!vm) errors.push('preview-inject.js exposes no CFG.version string');
    else if (vm[1] !== manifest.version) {
      errors.push(`preview-inject.js CFG.version ${vm[1]} != manifest version ${manifest.version}`);
    }
  } else {
    // The file is gitignored, so a fresh checkout or CI has no copy to check.
    // Say so loudly instead of passing silently: the "update the constant in
    // the same release commit" rule is exactly what gets forgotten here.
    console.warn('WARNING: test/preview-inject.js is absent, so its CFG.version was NOT checked ' +
      'against manifest.json (' + manifest.version + '). Restore it before a release.');
  }

  for (const ref of manifestRefs(copy)) {
    if (!fs.existsSync(path.join(buildDir, ref.replace(/\\/g, '/')))) {
      errors.push(`manifest references missing file: ${ref}`);
    }
  }
  for (const page of ['popup.html', 'options.html']) {
    const pageAbs = path.join(buildDir, page);
    if (!fs.existsSync(pageAbs)) continue;
    for (const ref of htmlRefs(pageAbs)) {
      if (!fs.existsSync(path.resolve(path.dirname(pageAbs), ref))) {
        errors.push(`${page} references missing file: ${ref}`);
      }
    }
  }

  const actual = walkFiles(buildDir).map((abs) => rel(abs, buildDir));
  for (const file of shipped) {
    if (!actual.includes(file)) errors.push(`shipping file was not copied: ${file}`);
  }
  for (const file of actual) {
    if (!shipped.has(file)) errors.push(`unexpected file in test mirror: ${file}`);
    if (FORBIDDEN.some((re) => re.test(file))) errors.push(`forbidden file in test mirror: ${file}`);
  }

  const jsFiles = actual.filter((file) => file.endsWith('.js')).sort();
  for (const file of jsFiles) {
    const res = spawnSync(process.execPath, ['--check', path.join(buildDir, file)], { encoding: 'utf8' });
    if (res.error) {
      errors.push(`${file}: node --check could not run: ${res.error.message}`);
    } else if (res.status !== 0) {
      errors.push(`${file}: node --check failed`);
    }
  }
  if (errors.length) {
    throw new Error(`test mirror validation failed (${errors.length} problem${errors.length === 1 ? '' : 's'}):\n  - ${errors.join('\n  - ')}`);
  }
}

function mirrorHash(buildDir, shipped) {
  const hash = crypto.createHash('sha256');
  for (const file of [...shipped].sort()) {
    hash.update(file);
    hash.update('\0');
    hash.update(fs.readFileSync(path.join(buildDir, file)));
  }
  return hash.digest('hex');
}

function build(buildDir, manifest, shipped) {
  fs.rmSync(buildDir, { recursive: true, force: true });
  fs.mkdirSync(buildDir, { recursive: true });
  for (const file of [...shipped].sort()) {
    const dest = path.join(buildDir, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(SRC, file), dest);
  }

  const mirrorManifest = JSON.parse(JSON.stringify(manifest));
  for (const cs of mirrorManifest.content_scripts || []) {
    cs.matches = [...new Set([...(cs.matches || []), 'http://127.0.0.1/*', 'http://localhost/*'])];
  }
  // The shipping manifest carries no loopback permissions (the web store would
  // show them); the mirror adds the full dev set the suites need: harness 8765,
  // rating mock 8766, PoW proxy 8767, stub 8787, TLS fixture 8443.
  mirrorManifest.host_permissions = [...new Set([
    ...(mirrorManifest.host_permissions || []),
    'http://localhost/*',
    'https://localhost/*',
    'http://127.0.0.1/*',
    'https://127.0.0.1/*',
    'http://localhost:8787/*',
  ])];
  fs.writeFileSync(path.join(buildDir, 'manifest.json'), JSON.stringify(mirrorManifest, null, 2));
  validate(buildDir, manifest, shipped);

  fs.writeFileSync(path.join(buildDir, '.mirror-manifest.json'), JSON.stringify({
    version: manifest.version,
    fileCount: shipped.size,
    sha256: mirrorHash(buildDir, shipped),
  }, null, 2) + '\n');
}

function compareBuild(buildDir, checkDir) {
  const left = walkFiles(buildDir)
    .map((abs) => rel(abs, buildDir))
    .filter((file) => file !== '.mirror-manifest.json')
    .sort();
  const right = walkFiles(checkDir)
    .map((abs) => rel(abs, checkDir))
    .filter((file) => file !== '.mirror-manifest.json')
    .sort();
  if (JSON.stringify(left) !== JSON.stringify(right)) return false;
  for (const file of left) {
    if (!fs.readFileSync(path.join(buildDir, file)).equals(fs.readFileSync(path.join(checkDir, file)))) {
      return false;
    }
  }
  return true;
}

// Reusable by the release packager (test/bgd-make-release.js) so the shipping
// file set lives in exactly one place.
module.exports = {
  SRC, ROOT_FILES, EXTRA_FILES, FOLDERS, FORBIDDEN, LEAKS, collectShipped,
  findLeaks, walkFiles, rel, manifestRefs, htmlRefs,
};

if (require.main === module) {
const manifestPath = path.join(SRC, 'manifest.json');
let manifest;
try {
  manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
} catch (err) {
  console.error(`cannot read manifest.json: ${err.message}`);
  process.exit(1);
}
if (!manifest.version) {
  console.error('manifest.json has no version field');
  process.exit(1);
}

try {
  const shipped = collectShipped();
  if (process.argv.includes('--check')) {
    if (!fs.existsSync(DST)) throw new Error(`test mirror is missing at ${DST}`);
    const checkDir = path.join(__dirname, '.extension-test-check');
    build(checkDir, manifest, shipped);
    const fresh = compareBuild(DST, checkDir);
    fs.rmSync(checkDir, { recursive: true, force: true });
    if (!fresh) throw new Error('test mirror is stale - run node test/bgd-make-test-ext.js');
    console.log(`test mirror is fresh: Quarterloggd v${manifest.version}, ${shipped.size} shipping files`);
  } else {
    build(DST, manifest, shipped);
    const stamp = JSON.parse(fs.readFileSync(path.join(DST, '.mirror-manifest.json'), 'utf8'));
    console.log(`test extension written to ${DST}`);
    console.log(`Quarterloggd v${manifest.version}, ${stamp.fileCount} shipping files, sha256 ${stamp.sha256}`);
  }
} catch (err) {
  console.error(`test mirror: FAILED - ${err.message}`);
  process.exitCode = 1;
}
}
