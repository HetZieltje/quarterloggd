// Runs the V2 unit suite:  node test/v2-unit/run.js
'use strict';

const harness = require('./harness.js');

require('./identity.test.js');
require('./store.test.js');
require('./sync.test.js');
require('./session.test.js');
require('./router.test.js');
require('./connect-flow.test.js');
require('./pow.test.js');
require('./connect.test.js');
require('./router-pow.test.js');
// Popup connect-flow controller (owned by the popup agent; registered here so
// one `node test/v2-unit/run.js` covers the whole suite).
require('./connect-flow.test.js');

harness.run();
