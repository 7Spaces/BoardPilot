'use strict';

const DEFAULT_CAPACITY = 10000;

class RingBuffer {
  constructor(capacity = DEFAULT_CAPACITY) {
    this.capacity = Math.max(16, Number(capacity) || DEFAULT_CAPACITY);
    this._buf = new Array(this.capacity);
    this._head = 0;
    this._size = 0;
  }

  get length() {
    return this._size;
  }

  setCapacity(cap) {
    const nextCap = Math.max(16, Number(cap) || DEFAULT_CAPACITY);
    if (nextCap === this.capacity) return;
    const keep = Math.min(this._size, nextCap);
    const startOffset = this._size - keep;
    const nextBuf = new Array(nextCap);
    for (let i = 0; i < keep; i++) {
      nextBuf[i] = this._buf[(this._head + startOffset + i) % this.capacity];
    }
    this.capacity = nextCap;
    this._buf = nextBuf;
    this._head = 0;
    this._size = keep;
  }

  push(item) {
    const idx = (this._head + this._size) % this.capacity;
    this._buf[idx] = item;
    if (this._size < this.capacity) {
      this._size += 1;
    } else {
      this._head = (this._head + 1) % this.capacity;
    }
  }

  get(i) {
    if (i < 0 || i >= this._size) return undefined;
    return this._buf[(this._head + i) % this.capacity];
  }

  first() {
    return this._size > 0 ? this._buf[this._head] : undefined;
  }

  last() {
    return this._size > 0 ? this._buf[(this._head + this._size - 1) % this.capacity] : undefined;
  }

  clear() {
    this._buf = new Array(this.capacity);
    this._head = 0;
    this._size = 0;
  }

  slice(start = 0, end = this._size) {
    const len = this._size;
    const s = start < 0 ? Math.max(0, len + start) : Math.min(len, start);
    const e = end === undefined ? len : (end < 0 ? Math.max(0, len + end) : Math.min(len, end));
    if (e <= s) return [];
    const out = new Array(e - s);
    for (let i = s; i < e; i++) {
      out[i - s] = this._buf[(this._head + i) % this.capacity];
    }
    return out;
  }

  toArray() {
    return this.slice(0, this._size);
  }

  findIndexAfterSeq(sinceSeq) {
    if (this._size === 0) return 0;
    if (!sinceSeq || sinceSeq <= 0) return 0;
    const firstSeq = this.first().seq;
    const lastSeq = this.last().seq;
    if (sinceSeq >= lastSeq) return this._size;
    const approxIdx = Math.max(0, sinceSeq - firstSeq + 1);
    if (
      approxIdx < this._size &&
      this.get(approxIdx).seq > sinceSeq &&
      (approxIdx === 0 || this.get(approxIdx - 1).seq <= sinceSeq)
    ) {
      return approxIdx;
    }
    let lo = 0;
    let hi = this._size;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.get(mid).seq <= sinceSeq) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  countAfterSeq(sinceSeq) {
    return Math.max(0, this._size - this.findIndexAfterSeq(sinceSeq));
  }

  sliceAfterSeq(sinceSeq, limit = Infinity) {
    if (this._size === 0) return [];
    const start = this.findIndexAfterSeq(sinceSeq);
    if (start >= this._size) return [];
    const end = Number.isFinite(limit) ? Math.min(this._size, start + Math.max(0, limit)) : this._size;
    return this.slice(start, end);
  }
}

module.exports = { RingBuffer };
