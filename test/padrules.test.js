/*
 * Pad rules tests: cleaning, strokes, the shared text box, chunking, and two
 * Yjs documents kept in step the way app.js does it. Run with: npm test
 */
var assert = require('assert');
var R = require('../public/js/padrules.js');
require('../public/js/vendor/yjs.js');
var Y = globalThis.Y;

var passed = 0;
var failed = 0;

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log('  ok   ' + name);
  } catch (err) {
    failed++;
    console.log('  FAIL ' + name);
    console.log('       ' + err.message);
  }
}

console.log('\ncleaning');

test('names are one short line, and cannot pose as the app', function () {
  assert.strictEqual(R.cleanName('  Ana\n  Lopez '), 'Ana Lopez');
  assert.strictEqual(R.cleanName('x'.repeat(40)).length, R.LIMITS.nameMax);
  assert.strictEqual(R.cleanName('Farpad'), '');
  assert.strictEqual(R.cleanName('You'), '');
  assert.strictEqual(R.cleanName(42), '');
});

test('chat keeps line breaks but drops hidden and direction-changing characters', function () {
  assert.strictEqual(R.cleanMessage('line one\r\nline two'), 'line one\nline two');
  assert.strictEqual(R.cleanMessage('pay ‮evil‬ now​'), 'pay evil now');
  assert.strictEqual(R.cleanMessage('\n\nhi\n\n'), 'hi');
  assert.strictEqual(R.cleanMessage('a\n'.repeat(100)).split('\n').length, R.LIMITS.chatLines);
  assert.strictEqual(Array.from(R.cleanMessage('é'.repeat(5000))).length, R.LIMITS.chatMax);
});

test('emoji joiners survive cleaning', function () {
  assert.strictEqual(R.cleanMessage('👩‍💻'), '👩‍💻');
});

test('secrets are kept exactly, spaces and all, apart from direction tricks', function () {
  assert.strictEqual(R.cleanSecret('  p@ss word\t'), '  p@ss word\t');
  assert.strictEqual(R.cleanSecret('ab‮cd'), 'abcd');
});

console.log('\nstrokes');

var good = { id: 'abc123', c: 1, w: 0, p: [0, 0, 10, 20, 1600, 1000] };

test('a well-formed stroke passes', function () {
  assert.ok(R.validStroke(good));
});

test('anything off the board, odd, fractional or unknown is refused', function () {
  assert.ok(!R.validStroke(Object.assign({}, good, { p: [0, 0, 1601, 0] })));
  assert.ok(!R.validStroke(Object.assign({}, good, { p: [0, 0, 1] })));
  assert.ok(!R.validStroke(Object.assign({}, good, { p: [0.5, 0] })));
  assert.ok(!R.validStroke(Object.assign({}, good, { c: 99 })));
  assert.ok(!R.validStroke(Object.assign({}, good, { w: -1 })));
  assert.ok(!R.validStroke(Object.assign({}, good, { id: '<img>' })));
  assert.ok(!R.validStroke(Object.assign({}, good, { p: new Array(R.LIMITS.pointsMax + 2).fill(1) })));
  assert.ok(!R.validStroke(null));
});

test('points are rounded and kept on the board', function () {
  assert.deepStrictEqual(R.boardPoint(-5, 2000.4), [0, 1000]);
  assert.deepStrictEqual(R.boardPoint(10.6, 20.2), [11, 20]);
});

console.log('\ntext box');

function apply(before, d) {
  return before.slice(0, d.at) + d.insert + before.slice(d.at + d.remove);
}

test('a diff is the one edit between two versions', function () {
  [
    ['hello', 'help'],
    ['', 'abc'],
    ['abc', ''],
    ['aaa', 'aaaa'],
    ['the cat', 'the black cat'],
    ['x😀y', 'x😃y'],
    ['😀', '😀😀']
  ].forEach(function (pair) {
    var d = R.textDiff(pair[0], pair[1]);
    assert.strictEqual(apply(pair[0], d), pair[1], JSON.stringify(pair));
  });
});

test('a diff never cuts an emoji in half', function () {
  var d = R.textDiff('a😀b', 'a😃b'); // same high surrogate, different low
  assert.strictEqual(d.at, 1);
  assert.strictEqual(d.remove, 2);
  assert.strictEqual(d.insert, '😃');
});

test('the cursor moves with the other person\'s edits', function () {
  // "hello world", cursor after "world" (11)
  assert.strictEqual(R.moveCursor(11, [{ insert: 'oh, ' }]), 15, 'text added before');
  assert.strictEqual(R.moveCursor(3, [{ retain: 5 }, { insert: '!!' }]), 3, 'text added after');
  assert.strictEqual(R.moveCursor(11, [{ retain: 2 }, { delete: 3 }]), 8, 'text removed before');
  assert.strictEqual(R.moveCursor(4, [{ retain: 2 }, { delete: 5 }]), 2, 'the cursor\'s own text removed');
  assert.strictEqual(R.moveCursor(5, [{ retain: 5 }, { insert: 'x' }]), 6, 'typed right at the cursor');
});

console.log('\nchunking');

test('a big update is split and put back together', function () {
  var bytes = new Uint8Array(R.LIMITS.chunkBytes * 2 + 7).map(function (_, i) {
    return i % 251;
  });
  var parts = R.chunk(bytes, R.LIMITS.chunkBytes);
  assert.strictEqual(parts.length, 3);
  var r = new R.Reassembler();
  assert.strictEqual(r.add('u1', 0, 3, parts[0]), null);
  assert.strictEqual(r.add('u1', 1, 3, parts[1]), null);
  var whole = r.add('u1', 2, 3, parts[2]);
  assert.deepStrictEqual(Array.from(whole), Array.from(bytes));
});

test('parts that do not add up are dropped', function () {
  var r = new R.Reassembler();
  var part = new Uint8Array(4);
  assert.strictEqual(r.add('u1', 1, 3, part), null, 'no start');
  r.add('u1', 0, 3, part);
  assert.strictEqual(r.add('u2', 1, 3, part), null, 'another update');
  assert.strictEqual(r.add('u1', 2, 3, part), null, 'the first was abandoned');
  assert.strictEqual(r.add('u3', 0, 100000, part), null, 'more parts than allowed');
});

console.log('\ntwo documents in step');

test('state vectors and updates bring two pads together', function () {
  var a = new Y.Doc();
  var b = new Y.Doc();
  a.getText('text').insert(0, 'from a');
  a.getArray('strokes').push([good]);
  b.getArray('chat').push([{ id: 'm1abcd', text: 'hi' }]);
  // What app.js does when a session starts: swap state vectors, send the difference.
  var forB = Y.encodeStateAsUpdate(a, Y.encodeStateVector(b));
  var forA = Y.encodeStateAsUpdate(b, Y.encodeStateVector(a));
  Y.applyUpdate(b, forB);
  Y.applyUpdate(a, forA);
  assert.strictEqual(b.getText('text').toString(), 'from a');
  assert.deepStrictEqual(a.getArray('chat').toJSON(), [{ id: 'm1abcd', text: 'hi' }]);
  assert.deepStrictEqual(Y.encodeStateVector(a), Y.encodeStateVector(b));
});

test('typing at the same time merges instead of overwriting', function () {
  var a = new Y.Doc();
  var b = new Y.Doc();
  a.getText('text').insert(0, 'ab');
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
  a.getText('text').insert(0, 'X');
  b.getText('text').insert(2, 'Y');
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a, Y.encodeStateVector(b)));
  Y.applyUpdate(a, Y.encodeStateAsUpdate(b, Y.encodeStateVector(a)));
  assert.strictEqual(a.getText('text').toString(), 'XabY');
  assert.strictEqual(b.getText('text').toString(), 'XabY');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed\n');
process.exit(failed ? 1 : 0);
