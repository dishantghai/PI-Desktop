"use strict";

/**
 * Bounded, sequence-numbered log of terminal output.
 *
 * Every chunk appended gets the next sequence number (the cumulative character
 * count). A client remembers the last sequence it saw and asks for everything
 * after it. When the client fell so far behind that the oldest chunk it needs
 * was evicted, `since` reports `reset` and the client re-attaches from a full
 * screen snapshot instead of receiving a stream with a hole in it.
 */
class OutputLog {
  /** @param {number} maxChars upper bound on retained characters */
  constructor(maxChars) {
    this.maxChars = maxChars;
    /** @type {{ start: number, data: string }[]} */
    this.chunks = [];
    this.retained = 0;
    this.seq = 0;
  }

  append(data) {
    if (!data) return;
    this.chunks.push({ start: this.seq, data });
    this.seq += data.length;
    this.retained += data.length;
    while (this.retained > this.maxChars) {
      const first = this.chunks[0];
      let excess = this.retained - this.maxChars;
      if (first.data.length <= excess) {
        this.retained -= this.chunks.shift().data.length;
        continue;
      }
      // Trim inside one oversized chunk, without leaving half a surrogate pair.
      const code = first.data.charCodeAt(excess);
      if (code >= 0xdc00 && code <= 0xdfff) excess++;
      first.data = first.data.slice(excess);
      first.start += excess;
      this.retained -= excess;
    }
  }

  /** Oldest sequence number still fully retained. */
  get floor() {
    return this.chunks.length ? this.chunks[0].start : this.seq;
  }

  /**
   * Output after `cursor`, at most `limit` characters.
   * @returns {{ data: string, seq: number } | { reset: true, seq: number } | null}
   *   null when there is nothing new.
   */
  since(cursor, limit) {
    if (!Number.isInteger(cursor) || cursor < 0 || cursor > this.seq) return { reset: true, seq: this.seq };
    if (cursor === this.seq) return null;
    if (cursor < this.floor) return { reset: true, seq: this.seq };
    const parts = [];
    let taken = 0;
    let end = cursor;
    for (const chunk of this.chunks) {
      const chunkEnd = chunk.start + chunk.data.length;
      if (chunkEnd <= cursor) continue;
      const from = Math.max(0, cursor - chunk.start);
      let piece = chunk.data.slice(from);
      if (taken + piece.length > limit) {
        piece = piece.slice(0, Math.max(0, limit - taken));
        // Never split a UTF-16 surrogate pair across responses.
        const last = piece.charCodeAt(piece.length - 1);
        if (last >= 0xd800 && last <= 0xdbff) piece = piece.slice(0, -1);
      }
      if (!piece) break;
      parts.push(piece);
      taken += piece.length;
      end = chunk.start + from + piece.length;
      if (taken >= limit) break;
    }
    return { data: parts.join(""), seq: end };
  }
}

module.exports = { OutputLog };
