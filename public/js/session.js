/*
 * session.js — the secure channel between the two devices sharing a pad.
 *
 * It sits between the relay connection (which only moves opaque strings) and
 * the app (which wants to send and receive plain values), and owns the
 * handshake described in padcrypto.js. No sockets and no DOM: it is handed a
 * `send` function and fed incoming frames, so it can be tested in Node by
 * wiring two of them together, or three with someone in the middle.
 *
 * Frames on the wire are one letter and base64url ciphertext:
 *   h…  sealed with the link key: the handshake
 *   s…  sealed with this session's key for the sender's direction
 *
 * Handshake (each message also names its sender's role, so a frame bounced
 * back to its sender is ignored):
 *   both   hello  { name, sid }  sid: the session this side still holds, or null
 *   guest  commit { hs, h }      h: hash of the guest's new public key
 *   host   key    { hs, pub }    the host's new public key
 *   guest  reveal { hs, pub }    the guest's public key; must match h
 * If both hellos name the same sid, the two sides carry on with the keys
 * they already have (a dropped connection, not a reload) and the safety code
 * stays the same. Otherwise the guest starts a fresh handshake, and the
 * safety code changes, so the people must compare it again.
 *
 * Session messages are { n, b }: n counts up per direction, so the relay
 * cannot replay or reorder them, and b is the app's value.
 */
(function (root) {
  'use strict';

  var C = root.PadCrypto || require('./padcrypto.js');

  var HS_PATTERN = /^[A-Za-z0-9_-]{12}$/;
  var SID_PATTERN = /^[A-Za-z0-9_-]{22}$/;

  /*
   * options:
   *   room     { linkKey, salt } from PadCrypto.deriveRoom
   *   role     'host' | 'guest'
   *   name     this person's name, shown to the other side ('' for none)
   *   send     function (frame) → true if it went out
   *   on       { secure(info), message(body), peerName(name), warning(text) }
   *            secure info: { code, sid, fresh } — fresh means a new key
   *            exchange, so any earlier code check no longer counts
   */
  function PadSession(options) {
    this.room = options.room;
    this.role = options.role;
    this.peerRole = options.role === 'host' ? 'guest' : 'host';
    this.name = options.name || '';
    this.rawSend = options.send;
    this.on = options.on || {};
    this.session = null;
    this.pending = null;
    this.online = false;
    this.incoming = Promise.resolve();
    this.outgoing = Promise.resolve();
  }

  /* The relay says the other device is connected (again): say hello. */
  PadSession.prototype.peerOnline = function () {
    this.online = true;
    this.pending = null;
    // Until the other side confirms it still holds these keys, send nothing with them.
    if (this.session) this.session.live = false;
    this.sendLink({ t: 'hello', name: this.name, sid: this.session ? this.session.sid : null });
  };

  PadSession.prototype.peerOffline = function () {
    this.online = false;
    this.pending = null;
  };

  /* True when a message sent now would be readable by the other device. */
  PadSession.prototype.ready = function () {
    return !!(this.session && this.online && this.session.live);
  };

  /* Send an app value over the session. Resolves to true if it went out. */
  PadSession.prototype.send = function (body) {
    var session = this.session;
    if (!this.ready()) return Promise.resolve(false);
    var n = ++session.sentN;
    var self = this;
    return this.queueSend(function () {
      if (self.session !== session) return null;
      return C.seal(session.sendKey, { n: n, b: body }).then(function (sealed) {
        return 's' + sealed;
      });
    });
  };

  /* Seal a handshake message with the link key and send it. */
  PadSession.prototype.sendLink = function (message) {
    message.role = this.role;
    var key = this.room.linkKey;
    return this.queueSend(function () {
      return C.seal(key, message).then(function (sealed) {
        return 'h' + sealed;
      });
    });
  };

  /* Frames leave in the order they were asked for, whatever sealing takes. */
  PadSession.prototype.queueSend = function (make) {
    var self = this;
    var result = this.outgoing.then(make).then(
      function (frame) {
        return frame ? !!self.rawSend(frame) : false;
      },
      function () {
        return false;
      }
    );
    this.outgoing = result;
    return result;
  };

  /* A frame from the relay. Processed strictly one after another. */
  PadSession.prototype.receive = function (frame) {
    var self = this;
    this.incoming = this.incoming
      .then(function () {
        return self.handle(frame);
      })
      .catch(function () {
        /* a frame we cannot read is dropped; nothing more to do */
      });
    return this.incoming;
  };

  PadSession.prototype.handle = function (frame) {
    if (typeof frame !== 'string' || frame.length < 2) return null;
    var kind = frame.charAt(0);
    var body = frame.slice(1);
    var self = this;
    if (kind === 'h') {
      return C.open(this.room.linkKey, body).then(function (message) {
        return self.handshake(message);
      });
    }
    if (kind === 's' && this.session) {
      var session = this.session;
      return C.open(session.recvKey, body).then(function (message) {
        if (self.session !== session || !message || typeof message.n !== 'number') return;
        if (!(message.n > session.recvN)) return; // replayed or reordered
        session.recvN = message.n;
        if (self.on.message) self.on.message(message.b);
      });
    }
    return null;
  };

  PadSession.prototype.handshake = function (message) {
    if (!message || typeof message !== 'object' || message.role !== this.peerRole) return null;
    var self = this;

    if (message.t === 'hello') {
      if (typeof message.name === 'string' && this.on.peerName) this.on.peerName(message.name);
      var theirs = typeof message.sid === 'string' && SID_PATTERN.test(message.sid) ? message.sid : null;
      if (this.session && theirs === this.session.sid) {
        this.session.live = true;
        this.emitSecure(false);
        return null;
      }
      // The guest leads every new key exchange; the host waits for it.
      if (this.role === 'guest') return this.startHandshake();
      return null;
    }

    if (message.t === 'commit' && this.role === 'host') {
      if (!HS_PATTERN.test(message.hs) || typeof message.h !== 'string') return null;
      var pending = { hs: message.hs, h: message.h };
      this.pending = pending;
      return C.newKeyPair().then(function (pair) {
        return C.exportPublic(pair.publicKey).then(function (pub) {
          if (self.pending !== pending) return;
          pending.pair = pair;
          pending.pub = pub;
          self.sendLink({ t: 'key', hs: pending.hs, pub: pub });
        });
      });
    }

    if (message.t === 'key' && this.role === 'guest') {
      var mine = this.pending;
      if (!mine || !mine.pub || message.hs !== mine.hs || !C.isPublicKey(message.pub)) return null;
      return C.deriveSession(mine.pair.privateKey, 'guest', message.pub, mine.pub, this.room.salt).then(
        function (keys) {
          if (self.pending !== mine) return;
          // The reveal is queued before anything sealed with the new keys.
          self.sendLink({ t: 'reveal', hs: mine.hs, pub: mine.pub });
          self.install(keys);
        }
      );
    }

    if (message.t === 'reveal' && this.role === 'host') {
      var held = this.pending;
      if (!held || !held.pub || message.hs !== held.hs || !C.isPublicKey(message.pub)) return null;
      return C.commitment(message.pub).then(function (h) {
        if (self.pending !== held) return null;
        if (h !== held.h) {
          self.pending = null;
          if (self.on.warning) self.on.warning('A key exchange did not match its promise and was refused.');
          return null;
        }
        return C.deriveSession(held.pair.privateKey, 'host', held.pub, message.pub, self.room.salt).then(
          function (keys) {
            if (self.pending !== held) return;
            self.install(keys);
          }
        );
      });
    }
    return null;
  };

  /* Guest: a new key pair, and a promise of it to the host. */
  PadSession.prototype.startHandshake = function () {
    var self = this;
    var mine = { hs: C.randomToken(9) };
    this.pending = mine;
    return C.newKeyPair().then(function (pair) {
      return C.exportPublic(pair.publicKey).then(function (pub) {
        return C.commitment(pub).then(function (h) {
          if (self.pending !== mine) return;
          mine.pair = pair;
          mine.pub = pub;
          self.sendLink({ t: 'commit', hs: mine.hs, h: h });
        });
      });
    });
  };

  PadSession.prototype.install = function (keys) {
    this.pending = null;
    this.session = {
      sendKey: keys.sendKey,
      recvKey: keys.recvKey,
      code: keys.code,
      sid: keys.sid,
      sentN: 0,
      recvN: 0,
      live: true
    };
    this.emitSecure(true);
  };

  PadSession.prototype.emitSecure = function (fresh) {
    if (this.on.secure) {
      this.on.secure({ code: this.session.code.slice(), sid: this.session.sid, fresh: fresh });
    }
  };

  /* Forget the keys (leaving the pad). */
  PadSession.prototype.close = function () {
    this.session = null;
    this.pending = null;
    this.online = false;
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = PadSession;
  }
  root.PadSession = PadSession;
})(typeof window !== 'undefined' ? window : globalThis);
