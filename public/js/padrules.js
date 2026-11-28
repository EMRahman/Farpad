/*
 * padrules.js — pure rules for what goes on a pad: cleaning text and names,
 * checking strokes, keeping a shared text box and its cursor in step, and
 * splitting big updates into frames. No DOM, so all of it runs in Node.
 *
 * Everything that arrives from the other device is untrusted, even though it
 * was decrypted: it came from whoever holds the other seat. So it is checked
 * here before anything shows it.
 */
(function (root) {
  'use strict';

  var LIMITS = {
    nameMax: 24, // characters in a name
    chatMax: 2000, // characters in one chat message
    chatLines: 40, // lines in one chat message
    chatKept: 300, // chat messages shown (the newest)
    secretMax: 4000, // characters in one secret (long enough for a private key)
    textMax: 200000, // characters in the shared text box
    strokesMax: 4000, // strokes on the sketch board
    pointsMax: 4000, // numbers in one stroke (x, y pairs)
    chunkBytes: 32 * 1024, // bytes of a document update per frame
    updateMax: 8 * 1024 * 1024 // bytes of one reassembled update
  };

  /* The sketch board: a fixed drawing space every device scales to fit. */
  var BOARD = { width: 1600, height: 1000 };
  var COLORS = ['#1d1d1f', '#d93025', '#1a73e8', '#188038', '#f29900', '#9334e6', '#ffffff'];
  var ERASER = COLORS.length - 1; // paints with the board colour
  var WIDTHS = [3, 8, 18, 40];

  var CONTROLS = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u2028\u2029]/g;
  // Zero-width and direction-changing characters; joiners for emoji are kept.
  var INVISIBLES = /[\u00AD\u200B\u200C\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;
  var RESERVED = ['you', 'me', 'system', 'farpad', 'admin'];

  function cut(text, max) {
    var list = Array.from(text);
    return list.length > max ? list.slice(0, max).join('') : text;
  }

  /* One line, no hidden characters, cut to `max`. */
  function cleanLine(value, max) {
    if (typeof value !== 'string') return '';
    var text = value.normalize('NFC').replace(CONTROLS, ' ').replace(/\n/g, ' ').replace(INVISIBLES, '');
    return cut(text.replace(/\s+/g, ' ').trim(), max).trim();
  }

  /* A name, or '' if there is nothing usable (the caller then says "Them"). */
  function cleanName(value) {
    var name = cleanLine(value, LIMITS.nameMax);
    return RESERVED.indexOf(name.toLowerCase()) !== -1 ? '' : name;
  }

  /*
   * A chat message: line breaks kept (up to a limit), everything else that
   * could hide or reorder text removed. Shown with textContent, never HTML.
   */
  function cleanMessage(value) {
    if (typeof value !== 'string') return '';
    var text = value.normalize('NFC').replace(/\r\n?/g, '\n').replace(CONTROLS, ' ').replace(INVISIBLES, '');
    var lines = text.split('\n').map(function (line) {
      return line.replace(/[ \t]+$/g, '');
    });
    if (lines.length > LIMITS.chatLines) lines = lines.slice(0, LIMITS.chatLines);
    return cut(lines.join('\n').replace(/^\n+|\n+$/g, ''), LIMITS.chatMax);
  }

  /* A secret is shown exactly as sent, apart from hidden direction tricks. */
  function cleanSecret(value) {
    if (typeof value !== 'string') return '';
    return cut(value.replace(/[\u202A-\u202E\u2066-\u2069]/g, ''), LIMITS.secretMax);
  }

  function isId(value) {
    return typeof value === 'string' && /^[A-Za-z0-9_-]{6,32}$/.test(value);
  }

  /* --------------------------------------------------------------- strokes */

  /*
   * A stroke: { id, c, w, p } — colour index, width index, and points as a
   * flat list [x0, y0, x1, y1, …] of whole numbers inside the board.
   */
  function validStroke(s) {
    if (!s || typeof s !== 'object' || !isId(s.id)) return false;
    if (!(s.c >= 0 && s.c < COLORS.length && s.c % 1 === 0)) return false;
    if (!(s.w >= 0 && s.w < WIDTHS.length && s.w % 1 === 0)) return false;
    if (!Array.isArray(s.p) || s.p.length < 2 || s.p.length > LIMITS.pointsMax || s.p.length % 2) return false;
    for (var i = 0; i < s.p.length; i += 2) {
      var x = s.p[i];
      var y = s.p[i + 1];
      if (x % 1 !== 0 || y % 1 !== 0 || x < 0 || y < 0 || x > BOARD.width || y > BOARD.height) return false;
    }
    return true;
  }

  /* A point in board units, clamped and rounded. */
  function boardPoint(x, y) {
    return [
      Math.max(0, Math.min(BOARD.width, Math.round(x))),
      Math.max(0, Math.min(BOARD.height, Math.round(y)))
    ];
  }

  /* ------------------------------------------------------------ text box */

  function isHigh(code) {
    return code >= 0xd800 && code <= 0xdbff;
  }

  function isLow(code) {
    return code >= 0xdc00 && code <= 0xdfff;
  }

  /*
   * The single edit that turns `before` into `after`:
   * { at, remove, insert }, in UTF-16 units as both the text box and the
   * shared document count them. Never splits an emoji's surrogate pair.
   */
  function textDiff(before, after) {
    var start = 0;
    var max = Math.min(before.length, after.length);
    while (start < max && before.charCodeAt(start) === after.charCodeAt(start)) start++;
    if (start > 0 && isHigh(before.charCodeAt(start - 1))) start--;

    var endBefore = before.length;
    var endAfter = after.length;
    while (
      endBefore > start &&
      endAfter > start &&
      before.charCodeAt(endBefore - 1) === after.charCodeAt(endAfter - 1)
    ) {
      endBefore--;
      endAfter--;
    }
    if (endBefore < before.length && isLow(before.charCodeAt(endBefore))) {
      endBefore++;
      endAfter++;
    }
    return { at: start, remove: endBefore - start, insert: after.slice(start, endAfter) };
  }

  /*
   * Where a cursor at `index` ends up after someone else's edit, given as a
   * Yjs delta: [{ retain: n } | { insert: 'text' } | { delete: n }, …].
   * Text inserted exactly at the cursor goes before it, the way it feels
   * when someone types just ahead of you.
   */
  function moveCursor(index, delta) {
    var pos = 0; // in the text as it was before the edit
    var result = index;
    for (var i = 0; i < delta.length && pos <= index; i++) {
      var op = delta[i];
      if (op.retain) {
        pos += op.retain;
      } else if (typeof op.insert === 'string') {
        result += op.insert.length;
      } else if (op.delete) {
        if (pos < index) result -= Math.min(op.delete, index - pos);
        pos += op.delete;
      }
    }
    return Math.max(0, result);
  }

  /* ------------------------------------------------------------- chunking */

  function chunk(bytes, size) {
    var parts = [];
    for (var at = 0; at < bytes.length; at += size) parts.push(bytes.subarray(at, at + size));
    if (!parts.length) parts.push(bytes.subarray(0, 0));
    return parts;
  }

  /*
   * Collects the parts of updates split by the other side. add() returns the
   * whole update once its last part arrives, otherwise null. Anything that
   * does not add up (wrong count, too big, parts out of order) is dropped.
   */
  function Reassembler() {
    this.current = null;
  }

  Reassembler.prototype.add = function (id, index, of, bytes) {
    if (!(of >= 1 && of <= Math.ceil(LIMITS.updateMax / LIMITS.chunkBytes) && index >= 0 && index < of)) {
      this.current = null;
      return null;
    }
    if (index === 0) this.current = { id: id, of: of, parts: [], size: 0 };
    var c = this.current;
    if (!c || c.id !== id || c.of !== of || c.parts.length !== index) {
      this.current = null;
      return null;
    }
    c.parts.push(bytes);
    c.size += bytes.length;
    if (c.size > LIMITS.updateMax) {
      this.current = null;
      return null;
    }
    if (c.parts.length < of) return null;
    this.current = null;
    var out = new Uint8Array(c.size);
    var at = 0;
    c.parts.forEach(function (part) {
      out.set(part, at);
      at += part.length;
    });
    return out;
  };

  var api = {
    LIMITS: LIMITS,
    BOARD: BOARD,
    COLORS: COLORS,
    ERASER: ERASER,
    WIDTHS: WIDTHS,
    cleanLine: cleanLine,
    cleanName: cleanName,
    cleanMessage: cleanMessage,
    cleanSecret: cleanSecret,
    isId: isId,
    validStroke: validStroke,
    boardPoint: boardPoint,
    textDiff: textDiff,
    moveCursor: moveCursor,
    chunk: chunk,
    Reassembler: Reassembler
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  root.PadRules = api;
})(typeof window !== 'undefined' ? window : globalThis);
