// Minimal zero-dependency test harness for the V2 unit tests (repo style:
// PASS/FAIL lines and a final `RESULT: N passed, M failed` summary).
'use strict';

const tests = [];

function test(name, fn) {
  tests.push({ name: name, fn: fn });
}

async function run() {
  let pass = 0;
  let fail = 0;
  for (const t of tests) {
    try {
      await t.fn();
      pass++;
      console.log('PASS ' + t.name);
    } catch (err) {
      fail++;
      console.log('FAIL ' + t.name);
      const detail = String(err && err.stack || err);
      detail.split('\n').forEach(function (line) { console.log('    ' + line); });
    }
  }
  console.log('\nRESULT: ' + pass + ' passed, ' + fail + ' failed');
  if (fail) process.exitCode = 1;
  return { pass: pass, fail: fail };
}

module.exports = { test: test, run: run };
