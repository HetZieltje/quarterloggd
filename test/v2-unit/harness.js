// Minimal zero-dependency test harness for the V2 unit tests (repo style:
// PASS/FAIL lines and a final `RESULT: N passed, M failed` summary).
'use strict';

const tests = [];

// Per-test cap: one hung promise must not hang the whole suite forever.
// Override with QS_TEST_TIMEOUT=<ms>.
const TEST_TIMEOUT_MS = Number(process.env.QS_TEST_TIMEOUT || 10000);

function test(name, fn) {
  tests.push({ name: name, fn: fn });
}

async function run() {
  let pass = 0;
  let fail = 0;
  for (const t of tests) {
    let timer = null;
    try {
      await Promise.race([
        Promise.resolve().then(function () { return t.fn(); }),
        new Promise(function (_, reject) {
          timer = setTimeout(function () {
            reject(new Error('test timed out after ' + TEST_TIMEOUT_MS + 'ms (pending timers/promises)'));
          }, TEST_TIMEOUT_MS);
        }),
      ]);
      pass++;
      console.log('PASS ' + t.name);
    } catch (err) {
      fail++;
      console.log('FAIL ' + t.name);
      const detail = String(err && err.stack || err);
      detail.split('\n').forEach(function (line) { console.log('    ' + line); });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  console.log('\nRESULT: ' + pass + ' passed, ' + fail + ' failed');
  if (fail) process.exitCode = 1;
  return { pass: pass, fail: fail };
}

module.exports = { test: test, run: run };
