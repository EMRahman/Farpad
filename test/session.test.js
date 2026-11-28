/*
 * Encryption and handshake tests. Run with: npm test
 * (or: node test/session.test.js). Needs Node 20+ for Web Crypto.
 *
 * Two PadSessions are wired together through a fake relay that can also
 * record, replay, bounce back or rewrite frames, which is everything a
 * hostile relay could do.
 */
var assert = require('assert');
var C = require('../public/js/padcrypto.js');
var PadSession = require('../public/js/session.js');

var passed = 0;
var failed = 0;
var queue = [];

function test(name, fn) {
  queue.push({ name: name, fn: fn });
}

function section(title) {
  queue.push({ heading: title });
}

function run() {
  return queue.reduce(function (chain, entry) {
    return chain.then(function () {
      if (entry.heading) return console.log('\n' + entry.heading);
      return Promise.resolve()
        .then(entry.fn)
        .then(
          function () {
            passed++;
            console.log('  ok   ' + entry.name);
          },
          function (err) {
            failed++;
            console.log('  FAIL ' + entry.name);
            console.log('       ' + (err && err.stack ? err.stack.split('\n').slice(0, 3).join('\n       ') : err));
          }
        );
    });
  }, Promise.resolve());
}

function rejects(promise) {
  return promise.then(
    function () {
      throw new Error('expected a rejection');
    },
    function () {}
  );
}

function tick(ms) {
  return new Promise(function (resolve) {
    setTimeout(resolve, ms || 30);
  });
}

/*
 * A pair of sessions joined by a relay. `tap(from, frame)` may return a frame
 * to deliver instead, or null to drop it; every frame is recorded in `log`.
 */
function pair(secret, options) {
  options = options || {};
  return C.deriveRoom(secret).then(function (room) {
    var log = [];
    var sides = {};
    var events = { host: [], guest: [] };
    ['host', 'guest'].forEach(function (role) {
      var other = role === 'host' ? 'guest' : 'host';
      sides[role] = new PadSession({
        room: room,
        role: role,
        name: role === 'host' ? 'Ana' : 'Ben',
        send: function (frame) {
          log.push({ from: role, frame: frame });
          var out = options.tap ? options.tap(role, frame) : frame;
          if (out) setTimeout(function () {
            sides[other].receive(out);
          }, 1);
          return true;
        },
        on: {
          secure: function (info) {
            events[role].push({ t: 'secure', info: info });
          },
          message: function (body) {
            events[role].push({ t: 'message', body: body });
          },
          peerName: function (name) {
            events[role].push({ t: 'name', name: name });
          },
          warning: function (text) {
            events[role].push({ t: 'warning', text: text });
          }
        }
      });
    });
    return { room: room, host: sides.host, guest: sides.guest, log: log, events: events };
  });
}

function connect(p) {
  p.host.peerOnline();
  p.guest.peerOnline();
  return tick(80);
}

function last(events, type) {
  var found = events.filter(function (e) {
    return e.t === type;
  });
  return found[found.length - 1];
}

function messages(events) {
  return events
    .filter(function (e) {
      return e.t === 'message';
    })
    .map(function (e) {
      return e.body;
    });
}

var SECRET = C.newSecret();

section('invite secret');

test('a new secret is 128 bits of base64url', function () {
  var secret = C.newSecret();
  assert.ok(C.isSecret(secret));
  assert.strictEqual(C.fromBase64Url(secret).length, 16);
  assert.notStrictEqual(C.newSecret(), secret);
});

test('the same secret gives the same room; another gives another', function () {
  return Promise.all([C.deriveRoom(SECRET), C.deriveRoom(SECRET), C.deriveRoom(C.newSecret())]).then(
    function (rooms) {
      assert.strictEqual(rooms[0].roomId, rooms[1].roomId);
      assert.notStrictEqual(rooms[0].roomId, rooms[2].roomId);
      assert.ok(/^[A-Za-z0-9_-]{43}$/.test(rooms[0].roomId), 'what the relay accepts');
    }
  );
});

test('the room id does not reveal the secret or the link key', function () {
  return C.deriveRoom(SECRET).then(function (room) {
    assert.ok(room.roomId.indexOf(SECRET) === -1);
    assert.strictEqual(room.linkKey.extractable, false);
  });
});

test('a malformed secret is refused', function () {
  return rejects(C.deriveRoom('too-short'));
});

section('sealing');

test('a value survives sealing and opening', function () {
  return C.deriveRoom(SECRET).then(function (room) {
    var value = { t: 'chat', text: 'héllo 👋' };
    return C.seal(room.linkKey, value)
      .then(function (frame) {
        return C.open(room.linkKey, frame);
      })
      .then(function (back) {
        assert.deepStrictEqual(back, value);
      });
  });
});

test('short secrets of different lengths seal to the same size', function () {
  return C.deriveRoom(SECRET).then(function (room) {
    return Promise.all([
      C.seal(room.linkKey, { text: 'hunter2' }),
      C.seal(room.linkKey, { text: 'correct horse battery staple, 2026!' })
    ]).then(function (frames) {
      assert.strictEqual(frames[0].length, frames[1].length);
    });
  });
});

test('sealed frames always fit the relay limit, and oversize values are refused', function () {
  return C.deriveRoom(SECRET).then(function (room) {
    var big = 'x'.repeat(C.MAX_PLAINTEXT - 20);
    return C.seal(room.linkKey, big).then(function (frame) {
      assert.ok(frame.length + 1 <= 64 * 1024, 'frame of ' + frame.length);
      return rejects(C.seal(room.linkKey, 'x'.repeat(C.MAX_PLAINTEXT + 1)));
    });
  });
});

test('a frame changed in transit is rejected', function () {
  return C.deriveRoom(SECRET).then(function (room) {
    return C.seal(room.linkKey, { a: 1 }).then(function (frame) {
      var flipped = frame.slice(0, 20) + (frame[20] === 'A' ? 'B' : 'A') + frame.slice(21);
      return rejects(C.open(room.linkKey, flipped));
    });
  });
});

test('the safety code takes 5 pictures from 64', function () {
  assert.strictEqual(C.SAFETY.length, 64);
  var code = C.codeFromBits(new Uint8Array([255, 255, 255, 255]));
  assert.deepStrictEqual(code, [63, 63, 63, 63, 63]);
  assert.strictEqual(C.safetyCode([0, 1, 2, 3, 4]).map((p) => p.name).join(' '), 'dog cat fox bear panda');
  var emoji = C.SAFETY.map((p) => p[0]);
  assert.strictEqual(new Set(emoji).size, 64, 'no picture twice');
});

section('handshake');

test('both sides agree a session and show the same safety code', function () {
  return pair(SECRET).then(function (p) {
    return connect(p).then(function () {
      var a = last(p.events.host, 'secure');
      var b = last(p.events.guest, 'secure');
      assert.ok(a && b, 'both secure');
      assert.deepStrictEqual(a.info.code, b.info.code);
      assert.strictEqual(a.info.sid, b.info.sid);
      assert.ok(a.info.fresh && b.info.fresh);
      assert.strictEqual(last(p.events.host, 'name').name, 'Ben');
      assert.strictEqual(last(p.events.guest, 'name').name, 'Ana');
    });
  });
});

test('messages flow both ways, in order', function () {
  return pair(SECRET).then(function (p) {
    return connect(p)
      .then(function () {
        assert.ok(p.host.ready() && p.guest.ready());
        p.host.send({ text: 'one' });
        p.host.send({ text: 'two' });
        p.guest.send({ text: 'back' });
        return tick(80);
      })
      .then(function () {
        assert.deepStrictEqual(messages(p.events.guest), [{ text: 'one' }, { text: 'two' }]);
        assert.deepStrictEqual(messages(p.events.host), [{ text: 'back' }]);
      });
  });
});

test('every handshake makes new keys and a new code', function () {
  return Promise.all([pair(SECRET), pair(SECRET)]).then(function (ps) {
    return Promise.all([connect(ps[0]), connect(ps[1])]).then(function () {
      var a = last(ps[0].events.host, 'secure').info;
      var b = last(ps[1].events.host, 'secure').info;
      assert.notStrictEqual(a.sid, b.sid, 'same link, different sessions');
    });
  });
});

test('a dropped connection resumes the same session and code', function () {
  return pair(SECRET).then(function (p) {
    var first;
    return connect(p)
      .then(function () {
        first = last(p.events.host, 'secure').info;
        p.host.peerOffline();
        p.guest.peerOffline();
        return connect(p);
      })
      .then(function () {
        var again = last(p.events.host, 'secure').info;
        assert.strictEqual(again.sid, first.sid);
        assert.strictEqual(again.fresh, false);
        assert.strictEqual(last(p.events.guest, 'secure').info.fresh, false);
        p.guest.send({ text: 'still here' });
        return tick(50);
      })
      .then(function () {
        assert.deepStrictEqual(messages(p.events.host), [{ text: 'still here' }]);
      });
  });
});

test('a reload (lost keys) on one side makes a fresh session', function () {
  return pair(SECRET).then(function (p) {
    var first;
    return connect(p)
      .then(function () {
        first = last(p.events.guest, 'secure').info;
        p.host.close(); // the host's page reloaded: its keys are gone
        return connect(p);
      })
      .then(function () {
        var host = last(p.events.host, 'secure').info;
        var guest = last(p.events.guest, 'secure').info;
        assert.notStrictEqual(guest.sid, first.sid);
        assert.ok(guest.fresh && host.fresh);
        assert.deepStrictEqual(host.code, guest.code);
      });
  });
});

section('a hostile relay');

test('it cannot read anything: it never has a key that opens a session frame', function () {
  return pair(SECRET).then(function (p) {
    return connect(p)
      .then(function () {
        p.host.send({ secret: 'hunter2' });
        return tick(30);
      })
      .then(function () {
        var frame = p.log.filter((l) => l.frame[0] === 's').pop().frame;
        assert.ok(frame.indexOf('hunter2') === -1);
        // Even with the invite link, the session key is out of reach.
        return rejects(C.open(p.room.linkKey, frame.slice(1)));
      });
  });
});

test('replayed and bounced-back frames are ignored', function () {
  var recorded = [];
  return pair(SECRET, {
    tap: function (from, frame) {
      recorded.push({ from: from, frame: frame });
      return frame;
    }
  }).then(function (p) {
    return connect(p)
      .then(function () {
        p.host.send({ text: 'pay Ben 10' });
        return tick(30);
      })
      .then(function () {
        var sent = recorded.filter((r) => r.from === 'host' && r.frame[0] === 's').pop().frame;
        p.guest.receive(sent); // replay
        p.host.receive(sent); // reflect back to the sender
        return tick(30);
      })
      .then(function () {
        assert.deepStrictEqual(messages(p.events.guest), [{ text: 'pay Ben 10' }]);
        assert.deepStrictEqual(messages(p.events.host), []);
      });
  });
});

test('someone with the link who sits in the middle gets a different safety code on each side', function () {
  // Two genuine sides; the attacker runs its own guest towards the host and
  // its own host towards the guest, and passes messages between them.
  return C.deriveRoom(SECRET).then(function (room) {
    var codes = {};
    var make = function (role, label, deliver) {
      return new PadSession({
        room: room,
        role: role,
        name: label,
        send: function (frame) {
          setTimeout(function () {
            deliver(frame);
          }, 1);
          return true;
        },
        on: {
          secure: function (info) {
            codes[label] = info.code.join(',');
          }
        }
      });
    };
    var host, guest, fakeGuest, fakeHost;
    host = make('host', 'host', (f) => fakeGuest.receive(f));
    fakeGuest = make('guest', 'mitm-to-host', (f) => host.receive(f));
    guest = make('guest', 'guest', (f) => fakeHost.receive(f));
    fakeHost = make('host', 'mitm-to-guest', (f) => guest.receive(f));
    [host, fakeGuest, guest, fakeHost].forEach((s) => s.peerOnline());
    return tick(120).then(function () {
      assert.ok(codes.host && codes.guest, 'both real sides finished a handshake');
      assert.strictEqual(codes.host, codes['mitm-to-host']);
      assert.strictEqual(codes.guest, codes['mitm-to-guest']);
      assert.notStrictEqual(codes.host, codes.guest, 'comparing codes exposes the attacker');
    });
  });
});

test('without the link nobody can take part in a handshake', function () {
  return Promise.all([C.deriveRoom(SECRET), C.deriveRoom(C.newSecret())]).then(function (rooms) {
    var secured = false;
    var host = new PadSession({
      room: rooms[0],
      role: 'host',
      send: function () {
        return true;
      },
      on: {
        secure: function () {
          secured = true;
        }
      }
    });
    var outsider = new PadSession({
      room: rooms[1],
      role: 'guest',
      send: function (frame) {
        host.receive(frame);
        return true;
      }
    });
    host.peerOnline();
    outsider.peerOnline();
    outsider.startHandshake();
    return tick(60).then(function () {
      assert.strictEqual(secured, false);
    });
  });
});

test('a reveal that does not match its commitment is refused', function () {
  return pair(SECRET, {
    tap: function (from, frame) {
      return frame;
    }
  }).then(function (p) {
    // Swap the guest's key pair after it has committed, as an attacker would
    // if it could choose its key after seeing the host's.
    var original = p.guest.handshake.bind(p.guest);
    p.guest.handshake = function (message) {
      if (message.t === 'key' && p.guest.pending) {
        return C.newKeyPair().then(function (pairKeys) {
          return C.exportPublic(pairKeys.publicKey).then(function (pub) {
            p.guest.pending.pair = pairKeys;
            p.guest.pending.pub = pub;
            return original(message);
          });
        });
      }
      return original(message);
    };
    return connect(p).then(function () {
      assert.ok(!last(p.events.host, 'secure'), 'the host never accepted the session');
      assert.ok(last(p.events.host, 'warning'));
    });
  });
});

run().then(function () {
  console.log('\n' + passed + ' passed, ' + failed + ' failed\n');
  process.exit(failed ? 1 : 0);
});
