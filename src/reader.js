'use strict';
/**
 * Streaming reader for V8 .heapsnapshot files.
 *
 * JSON.parse(readFileSync(...)) stops working once a snapshot is bigger than the largest
 * string V8 can make (about 512 MB), and real production snapshots often are. This reader
 * walks the file byte by byte instead, and stores the big number arrays (nodes, edges, ...)
 * in typed arrays, so memory use stays close to the size of the data itself.
 *
 * The format is a JSON object with these keys (V8 writes them in this order):
 *   snapshot              { meta, node_count, edge_count, trace_function_count }
 *   nodes, edges          flat arrays of numbers, node_fields / edge_fields numbers per entry
 *   trace_function_infos  flat array of numbers (allocation tracking only)
 *   trace_tree            nested arrays (allocation tracking only)
 *   samples, locations    flat arrays of numbers
 *   strings               array of strings, referenced by index
 */
const fs = require('node:fs');

const NUMBER_ARRAYS = new Set(['nodes', 'edges', 'trace_function_infos', 'samples', 'locations']);

// parser states
const TOP = 0, KEY = 1, COLON = 2, VALUE = 3, NUMBERS = 4, STRINGS = 5, STRING = 6, RAW = 7, DONE = 8;

const QUOTE = 0x22, BACKSLASH = 0x5c, COMMA = 0x2c, COLON_CH = 0x3a;
const LBRACKET = 0x5b, RBRACKET = 0x5d, LBRACE = 0x7b, RBRACE = 0x7d, MINUS = 0x2d;
const isSpace = (c) => c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09;

class GrowableArray {
  constructor(capacity, Type) {
    this.Type = Type;
    this.data = new Type(Math.max(16, capacity));
    this.length = 0;
  }
  push(value) {
    if (this.length === this.data.length) {
      const bigger = new this.Type(this.data.length * 2);
      bigger.set(this.data);
      this.data = bigger;
    }
    this.data[this.length++] = value;
  }
  result() {
    return this.length === this.data.length ? this.data : this.data.slice(0, this.length);
  }
}

class SnapshotParser {
  /** @param {{ keys?: string[] }} options keys to keep; the rest is parsed and dropped */
  constructor(options = {}) {
    this.keep = options.keys ? new Set(options.keys) : null;
    this.state = TOP;
    this.started = false;
    this.result = {};
    this.key = '';
    this.parts = []; // byte pieces of the token being read, across chunks
    this.escaped = false;
    this.sawEscape = false;
    this.depth = 0;
    this.inString = false;
    this.numbers = null;
    this.num = 0;
    this.inNum = false;
    this.neg = false;
    this.slowNum = null; // text of a number with a fraction or exponent
    this.strings = null;
    this.stringTarget = null; // 'key' | 'string'
  }

  keeping(key) {
    return !this.keep || this.keep.has(key);
  }

  /** @param {Buffer} buf */
  feed(buf) {
    const len = buf.length;
    let i = 0;
    let tokenStart = -1; // where the current token started in this chunk
    if (this.state === STRING || this.state === KEY || this.state === RAW) tokenStart = 0;

    while (i < len) {
      switch (this.state) {
        case TOP: {
          const c = buf[i++];
          if (isSpace(c) || c === COMMA) break;
          if (!this.started) {
            if (c !== LBRACE) throw new Error('not a heap snapshot: expected "{" at the start of the file');
            this.started = true;
            break;
          }
          if (c === RBRACE) { this.state = DONE; break; }
          if (c !== QUOTE) throw new Error(`unexpected character "${String.fromCharCode(c)}" in heap snapshot`);
          this.state = KEY;
          this.parts = [];
          this.sawEscape = false;
          this.escaped = false;
          tokenStart = i;
          break;
        }
        case KEY:
        case STRING: {
          // scan to the closing quote
          let j = i;
          let esc = this.escaped;
          for (; j < len; j++) {
            const c = buf[j];
            if (esc) { esc = false; continue; }
            if (c === BACKSLASH) { esc = true; this.sawEscape = true; continue; }
            if (c === QUOTE) break;
          }
          this.escaped = esc;
          const store = this.state === KEY || this.strings !== null;
          if (j === len) {
            if (store) this.parts.push(buf.subarray(tokenStart, len));
            i = len;
            break;
          }
          if (store) {
            this.parts.push(buf.subarray(tokenStart, j));
            const bytes = this.parts.length === 1 ? this.parts[0] : Buffer.concat(this.parts);
            const text = this.sawEscape ? JSON.parse(`"${bytes.toString('utf8')}"`) : bytes.toString('utf8');
            if (this.state === KEY) { this.key = text; this.state = COLON; }
            else { this.strings.push(text); this.state = STRINGS; }
          } else {
            this.state = STRINGS;
          }
          this.parts = [];
          tokenStart = -1;
          i = j + 1;
          break;
        }
        case COLON: {
          const c = buf[i++];
          if (isSpace(c)) break;
          if (c !== COLON_CH) throw new Error(`expected ":" after "${this.key}" in heap snapshot`);
          this.state = VALUE;
          break;
        }
        case VALUE: {
          const c = buf[i];
          if (isSpace(c)) { i++; break; }
          if (NUMBER_ARRAYS.has(this.key) && c === LBRACKET) {
            i++;
            this.state = NUMBERS;
            this.numbers = this.keeping(this.key) ? this.newNumberArray(this.key) : null;
            this.inNum = false;
            break;
          }
          if (this.key === 'strings' && c === LBRACKET) {
            i++;
            this.state = STRINGS;
            this.strings = this.keeping('strings') ? [] : null;
            break;
          }
          // anything else (snapshot meta, trace_tree): collect the raw JSON and parse it at the end
          this.state = RAW;
          this.depth = 0;
          this.inString = false;
          this.escaped = false;
          this.parts = [];
          tokenStart = i;
          break;
        }
        case NUMBERS: {
          // hot loop: plain non-negative integers separated by commas and newlines
          const arr = this.numbers;
          let num = this.num, inNum = this.inNum;
          while (i < len) {
            const c = buf[i];
            if (c >= 0x30 && c <= 0x39) {
              if (this.slowNum !== null) this.slowNum += String.fromCharCode(c);
              else num = num * 10 + (c - 0x30);
              inNum = true;
              i++;
            } else if (c === COMMA || c === RBRACKET || isSpace(c)) {
              if (inNum) {
                let v = this.slowNum !== null ? Number(this.slowNum) : num;
                if (this.neg && this.slowNum === null) v = -v;
                if (arr) arr.push(v);
                num = 0; inNum = false; this.neg = false; this.slowNum = null;
              }
              i++;
              if (c === RBRACKET) {
                if (arr) this.result[this.key] = arr.result();
                this.numbers = null;
                this.state = TOP;
                break;
              }
            } else if (c === MINUS && !inNum) {
              this.neg = true; inNum = true; i++;
            } else if (c === 0x2e || c === 0x65 || c === 0x45 || c === 0x2b || c === MINUS) {
              // fraction or exponent: switch this number to the slow path
              if (this.slowNum === null) this.slowNum = (this.neg ? '-' : '') + (inNum ? String(num) : '');
              this.slowNum += String.fromCharCode(c);
              inNum = true;
              i++;
            } else {
              throw new Error(`unexpected character "${String.fromCharCode(c)}" in "${this.key}"`);
            }
          }
          this.num = num; this.inNum = inNum;
          break;
        }
        case STRINGS: {
          const c = buf[i++];
          if (isSpace(c) || c === COMMA) break;
          if (c === RBRACKET) {
            if (this.strings) this.result.strings = this.strings;
            this.strings = null;
            this.state = TOP;
            break;
          }
          if (c !== QUOTE) throw new Error('expected a string in "strings"');
          this.state = STRING;
          this.parts = [];
          this.sawEscape = false;
          this.escaped = false;
          tokenStart = i;
          break;
        }
        case RAW: {
          let j = i;
          let done = false;
          for (; j < len; j++) {
            const c = buf[j];
            if (this.inString) {
              if (this.escaped) this.escaped = false;
              else if (c === BACKSLASH) this.escaped = true;
              else if (c === QUOTE) this.inString = false;
              continue;
            }
            if (c === QUOTE) this.inString = true;
            else if (c === LBRACE || c === LBRACKET) this.depth++;
            else if (c === RBRACE || c === RBRACKET) {
              if (this.depth === 0) { done = true; break; } // end of the top-level object: a bare value ended
              this.depth--;
              if (this.depth === 0) { j++; done = true; break; }
            } else if (c === COMMA && this.depth === 0) { done = true; break; }
          }
          if (this.keeping(this.key)) this.parts.push(buf.subarray(tokenStart, j));
          i = j;
          if (!done) break;
          if (this.keeping(this.key)) {
            const text = Buffer.concat(this.parts).toString('utf8');
            this.result[this.key] = JSON.parse(text);
          }
          this.parts = [];
          tokenStart = -1;
          this.state = TOP;
          break;
        }
        case DONE: {
          const c = buf[i++];
          if (!isSpace(c)) throw new Error('unexpected data after the end of the heap snapshot');
          break;
        }
        default:
          throw new Error(`bad parser state ${this.state}`);
      }
    }
  }

  newNumberArray(key) {
    const s = this.result.snapshot;
    let capacity = 1024;
    if (s && key === 'nodes') capacity = s.node_count * s.meta.node_fields.length;
    if (s && key === 'edges') capacity = s.edge_count * s.meta.edge_fields.length;
    // Node and edge fields are 32-bit in V8; samples hold microsecond timestamps, so use doubles there.
    const Type = key === 'nodes' || key === 'edges' ? Uint32Array : Float64Array;
    return new GrowableArray(capacity, Type);
  }

  finish() {
    if (this.state !== DONE) throw new Error('heap snapshot ended early: the file is incomplete or truncated');
    if (!this.result.snapshot || !this.result.snapshot.meta) throw new Error('not a heap snapshot: no "snapshot.meta"');
    return this.result;
  }
}

/**
 * Reads a .heapsnapshot file.
 * @param {string} file
 * @param {{ keys?: string[], chunkSize?: number }} [options] keys: only keep these top-level keys
 */
async function readHeapSnapshot(file, options = {}) {
  const parser = new SnapshotParser(options);
  const stream = fs.createReadStream(file, { highWaterMark: options.chunkSize || 1 << 20 });
  for await (const chunk of stream) parser.feed(chunk);
  return parser.finish();
}

module.exports = { readHeapSnapshot, SnapshotParser };
