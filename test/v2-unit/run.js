// Runs the V2 unit suite:  node test/v2-unit/run.js
'use strict';

const harness = require('./harness.js');

require('./identity.test.js');
require('./store.test.js');
require('./sync.test.js');
require('./router.test.js');

harness.run();
