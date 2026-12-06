import { createReadStream } from 'node:fs';
import type { HeapSnapshotData, SnapshotHeader } from './types';

export interface ReadOptions {
  keys?: string[];
  chunkSize?: number;
}

const NUMBER_ARRAY_KEYS = new Set(['nodes', 'edges', 'trace_function_infos', 'samples', 'locations']);
const DEFAULT_CHUNK_SIZE = 1 << 20;

const enum State {
  Top,
  Key,
  Colon,
  Value,
  Numbers,
  Strings,
  String,
  Raw,
  Done,
}

const Char = {
  quote: 0x22,
  backslash: 0x5c,
  comma: 0x2c,
  colon: 0x3a,
  openBracket: 0x5b,
  closeBracket: 0x5d,
  openBrace: 0x7b,
  closeBrace: 0x7d,
  minus: 0x2d,
  plus: 0x2b,
  dot: 0x2e,
  lowerE: 0x65,
  upperE: 0x45,
  zero: 0x30,
  nine: 0x39,
} as const;

const isWhitespace = (c: number): boolean => c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09;
const isDigit = (c: number): boolean => c >= Char.zero && c <= Char.nine;
const isNumberSyntax = (c: number): boolean =>
  c === Char.dot || c === Char.lowerE || c === Char.upperE || c === Char.plus || c === Char.minus;
const describe = (c: number): string => String.fromCharCode(c);

type NumberArrayType = Uint32ArrayConstructor | Float64ArrayConstructor;

class GrowableNumberArray {
  private data: Uint32Array | Float64Array;
  private length = 0;

  constructor(capacity: number, private readonly Type: NumberArrayType) {
    this.data = new Type(Math.max(16, capacity));
  }

  push(value: number): void {
    if (this.length === this.data.length) this.grow();
    this.data[this.length++] = value;
  }

  result(): Uint32Array | Float64Array {
    return this.length === this.data.length ? this.data : this.data.slice(0, this.length);
  }

  private grow(): void {
    const bigger = new this.Type(this.data.length * 2);
    bigger.set(this.data);
    this.data = bigger;
  }
}

export class SnapshotParser {
  private readonly keep: Set<string> | null;
  private readonly result: Record<string, unknown> = {};
  private state = State.Top;
  private started = false;
  private key = '';
  private pieces: Buffer[] = [];
  private tokenStart = -1;
  private escaped = false;
  private sawEscape = false;
  private rawDepth = 0;
  private rawInString = false;
  private rawDone = false;
  private numbers: GrowableNumberArray | null = null;
  private integer = 0;
  private inNumber = false;
  private negative = false;
  private numberText: string | null = null;
  private strings: string[] | null = null;

  constructor(options: ReadOptions = {}) {
    this.keep = options.keys ? new Set(options.keys) : null;
  }

  feed(chunk: Buffer): void {
    this.tokenStart = this.isInsideToken() ? 0 : -1;
    let at = 0;
    while (at < chunk.length) at = this.step(chunk, at);
  }

  finish(): HeapSnapshotData {
    if (this.state !== State.Done) throw new Error('heap snapshot ended early: the file is incomplete or truncated');
    const header = this.result.snapshot as SnapshotHeader | undefined;
    if (!header?.meta) throw new Error('not a heap snapshot: no "snapshot.meta"');
    return this.result as unknown as HeapSnapshotData;
  }

  private keeps(key: string): boolean {
    return !this.keep || this.keep.has(key);
  }

  private isInsideToken(): boolean {
    return this.state === State.Key || this.state === State.String || this.state === State.Raw;
  }

  private step(chunk: Buffer, at: number): number {
    switch (this.state) {
      case State.Top:
        return this.readTop(chunk, at);
      case State.Key:
      case State.String:
        return this.readQuoted(chunk, at);
      case State.Colon:
        return this.readColon(chunk, at);
      case State.Value:
        return this.readValueStart(chunk, at);
      case State.Numbers:
        return this.readNumbers(chunk, at);
      case State.Strings:
        return this.readStringsArray(chunk, at);
      case State.Raw:
        return this.readRaw(chunk, at);
      case State.Done:
        return this.readTrailing(chunk, at);
    }
  }

  private readTop(chunk: Buffer, at: number): number {
    const c = chunk[at];
    if (isWhitespace(c) || c === Char.comma) return at + 1;
    if (!this.started) return this.readOpeningBrace(c, at);
    if (c === Char.closeBrace) {
      this.state = State.Done;
      return at + 1;
    }
    if (c !== Char.quote) throw new Error(`unexpected character "${describe(c)}" in heap snapshot`);
    this.beginQuoted(State.Key, at + 1);
    return at + 1;
  }

  private readOpeningBrace(c: number, at: number): number {
    if (c !== Char.openBrace) throw new Error('not a heap snapshot: expected "{" at the start of the file');
    this.started = true;
    return at + 1;
  }

  private beginQuoted(state: State.Key | State.String, start: number): void {
    this.state = state;
    this.pieces = [];
    this.sawEscape = false;
    this.escaped = false;
    this.tokenStart = start;
  }

  private readQuoted(chunk: Buffer, at: number): number {
    const end = this.findClosingQuote(chunk, at);
    const keepsText = this.state === State.Key || this.strings !== null;
    if (keepsText) this.pieces.push(chunk.subarray(this.tokenStart, end));
    if (end === chunk.length) return end;
    this.finishQuoted(keepsText);
    return end + 1;
  }

  private findClosingQuote(chunk: Buffer, from: number): number {
    let escaped = this.escaped;
    let at = from;
    for (; at < chunk.length; at++) {
      const c = chunk[at];
      if (escaped) {
        escaped = false;
      } else if (c === Char.backslash) {
        escaped = true;
        this.sawEscape = true;
      } else if (c === Char.quote) {
        break;
      }
    }
    this.escaped = escaped;
    return at;
  }

  private finishQuoted(keepsText: boolean): void {
    const text = keepsText ? this.takeText() : '';
    if (this.state === State.Key) {
      this.key = text;
      this.state = State.Colon;
    } else {
      this.strings?.push(text);
      this.state = State.Strings;
    }
    this.pieces = [];
    this.tokenStart = -1;
  }

  private takeText(): string {
    const bytes = this.pieces.length === 1 ? this.pieces[0] : Buffer.concat(this.pieces);
    const text = bytes.toString('utf8');
    return this.sawEscape ? (JSON.parse(`"${text}"`) as string) : text;
  }

  private readColon(chunk: Buffer, at: number): number {
    const c = chunk[at];
    if (isWhitespace(c)) return at + 1;
    if (c !== Char.colon) throw new Error(`expected ":" after "${this.key}" in heap snapshot`);
    this.state = State.Value;
    return at + 1;
  }

  private readValueStart(chunk: Buffer, at: number): number {
    const c = chunk[at];
    if (isWhitespace(c)) return at + 1;
    if (c === Char.openBracket && NUMBER_ARRAY_KEYS.has(this.key)) {
      this.beginNumbers();
      return at + 1;
    }
    if (c === Char.openBracket && this.key === 'strings') {
      this.beginStringsArray();
      return at + 1;
    }
    this.beginRaw(at);
    return at;
  }

  private beginNumbers(): void {
    this.state = State.Numbers;
    this.numbers = this.keeps(this.key) ? this.newNumberArray(this.key) : null;
    this.resetNumber();
  }

  private beginStringsArray(): void {
    this.state = State.Strings;
    this.strings = this.keeps('strings') ? [] : null;
  }

  private beginRaw(at: number): void {
    this.state = State.Raw;
    this.rawDepth = 0;
    this.rawInString = false;
    this.escaped = false;
    this.pieces = [];
    this.tokenStart = at;
  }

  private readNumbers(chunk: Buffer, from: number): number {
    let at = from;
    while (at < chunk.length && this.state === State.Numbers) {
      const c = chunk[at++];
      if (isDigit(c)) this.addDigit(c);
      else if (c === Char.comma || isWhitespace(c)) this.endNumber();
      else if (c === Char.closeBracket) this.endNumberArray();
      else if (c === Char.minus && !this.inNumber) this.startNegative();
      else if (isNumberSyntax(c)) this.addNumberSyntax(c);
      else throw new Error(`unexpected character "${describe(c)}" in "${this.key}"`);
    }
    return at;
  }

  private addDigit(c: number): void {
    if (this.numberText !== null) this.numberText += describe(c);
    else this.integer = this.integer * 10 + (c - Char.zero);
    this.inNumber = true;
  }

  private startNegative(): void {
    this.negative = true;
    this.inNumber = true;
  }

  private addNumberSyntax(c: number): void {
    if (this.numberText === null) {
      this.numberText = (this.negative ? '-' : '') + (this.inNumber ? String(this.integer) : '');
    }
    this.numberText += describe(c);
    this.inNumber = true;
  }

  private endNumber(): void {
    if (!this.inNumber) return;
    this.numbers?.push(this.currentNumber());
    this.resetNumber();
  }

  private currentNumber(): number {
    if (this.numberText !== null) return Number(this.numberText);
    return this.negative ? -this.integer : this.integer;
  }

  private resetNumber(): void {
    this.integer = 0;
    this.inNumber = false;
    this.negative = false;
    this.numberText = null;
  }

  private endNumberArray(): void {
    this.endNumber();
    if (this.numbers) this.result[this.key] = this.numbers.result();
    this.numbers = null;
    this.state = State.Top;
  }

  private newNumberArray(key: string): GrowableNumberArray {
    const header = this.result.snapshot as SnapshotHeader | undefined;
    if (header && key === 'nodes') return new GrowableNumberArray(header.node_count * header.meta.node_fields.length, Uint32Array);
    if (header && key === 'edges') return new GrowableNumberArray(header.edge_count * header.meta.edge_fields.length, Uint32Array);
    return new GrowableNumberArray(1024, Float64Array);
  }

  private readStringsArray(chunk: Buffer, at: number): number {
    const c = chunk[at];
    if (isWhitespace(c) || c === Char.comma) return at + 1;
    if (c === Char.closeBracket) {
      this.endStringsArray();
      return at + 1;
    }
    if (c !== Char.quote) throw new Error('expected a string in "strings"');
    this.beginQuoted(State.String, at + 1);
    return at + 1;
  }

  private endStringsArray(): void {
    if (this.strings) this.result.strings = this.strings;
    this.strings = null;
    this.state = State.Top;
  }

  private readRaw(chunk: Buffer, from: number): number {
    const end = this.scanRawValue(chunk, from);
    const keeping = this.keeps(this.key);
    if (keeping) this.pieces.push(chunk.subarray(this.tokenStart, end));
    if (!this.rawDone) return end;
    if (keeping) this.result[this.key] = JSON.parse(Buffer.concat(this.pieces).toString('utf8'));
    this.pieces = [];
    this.tokenStart = -1;
    this.state = State.Top;
    return end;
  }

  private scanRawValue(chunk: Buffer, from: number): number {
    this.rawDone = false;
    for (let at = from; at < chunk.length; at++) {
      const c = chunk[at];
      if (this.rawInString) {
        this.trackRawString(c);
        continue;
      }
      const end = this.rawValueEndAt(c, at);
      if (end >= 0) {
        this.rawDone = true;
        return end;
      }
    }
    return chunk.length;
  }

  private rawValueEndAt(c: number, at: number): number {
    if (c === Char.quote) {
      this.rawInString = true;
    } else if (c === Char.openBrace || c === Char.openBracket) {
      this.rawDepth++;
    } else if (c === Char.closeBrace || c === Char.closeBracket) {
      if (this.rawDepth === 0) return at;
      this.rawDepth--;
      if (this.rawDepth === 0) return at + 1;
    } else if (c === Char.comma && this.rawDepth === 0) {
      return at;
    }
    return -1;
  }

  private trackRawString(c: number): void {
    if (this.escaped) this.escaped = false;
    else if (c === Char.backslash) this.escaped = true;
    else if (c === Char.quote) this.rawInString = false;
  }

  private readTrailing(chunk: Buffer, at: number): number {
    if (!isWhitespace(chunk[at])) throw new Error('unexpected data after the end of the heap snapshot');
    return at + 1;
  }
}

export async function readHeapSnapshot(file: string, options: ReadOptions = {}): Promise<HeapSnapshotData> {
  const parser = new SnapshotParser(options);
  const stream = createReadStream(file, { highWaterMark: options.chunkSize ?? DEFAULT_CHUNK_SIZE });
  for await (const chunk of stream) parser.feed(chunk as Buffer);
  return parser.finish();
}
