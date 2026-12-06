'use strict';
/**
 * node-leak-hunter: find Node.js memory leaks with three heap snapshots (the Snip3 method).
 *
 *   const { capture, diff, formatReport } = require('node-leak-hunter');
 */
const { diff } = require('./snip3');
const { capture, takeSnapshot } = require('./capture');
const { readHeapSnapshot } = require('./reader');
const { writeHeapSnapshot } = require('./writer');
const { formatReport } = require('./report');

module.exports = { diff, capture, takeSnapshot, readHeapSnapshot, writeHeapSnapshot, formatReport };
