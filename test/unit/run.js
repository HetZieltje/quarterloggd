// Runs the unit suite:  node test/unit/run.js
'use strict';

const path = require('path');
const { spawnSync } = require('child_process');
const harness = require('./harness.js');

require('./identity.test.js');
require('./store.test.js');
require('./scope.test.js');
require('./delete-data.test.js');
require('./sync.test.js');
require('./session.test.js');
require('./router.test.js');
require('./picker.test.js');
require('./connect-flow.test.js');
require('./pow.test.js');
require('./connect.test.js');
require('./router-pow.test.js');
require('./render-safety.test.js');
require('./dead-context.test.js');
require('./options-popup.test.js');
require('./fake-timers.test.js');
require('./storage-race.test.js');
require('./geometry.test.js');
require('./content-normal.test.js');

harness.run().then(function () {
  // export-core.test.js is written for node:test, so it runs as its own
  // process; one documented command still covers the whole suite.
  const child = spawnSync(process.execPath, ['--test', path.join(__dirname, 'export-core.test.js')],
    { stdio: 'inherit' });
  if (child.status !== 0) process.exitCode = 1;
});
