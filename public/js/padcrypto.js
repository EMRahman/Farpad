/*
 * padcrypto.js — the cryptography behind a pad. No sockets, no DOM.
 *
 * Two layers, so that a leaked invite link is worth much less than a key:
 *
 * 1. The invite secret (128 random bits, carried only in the link's
 *    #fragment, which browsers never send to a server) gives:
 *      - the room id the relay knows the pad by,
 *      - a "link key" that seals the handshake, so the relay cannot even see
 *        the public keys being exchanged,
 *      - a salt mixed into every session key, so nobody without the link can
 *        take part in, or sit in the middle of, a handshake.
 *
 * 2. Each time the two devices meet, both make a fresh ECDH (P-256) key pair
 *    and agree a session key from them. The private halves never leave
 *    memory and are thrown away with the page, so recorded traffic stays
 *    unreadable even to someone who later learns the invite link (forward
 *    secrecy). The guest commits to its public key (sends its hash) before
 *    seeing the host's, so nobody in the middle can try key after key until
 *    the two safety codes happen to match.
 *
 * Both devices then show the same 5-emoji safety code (30 bits). If the two
 * people compare it over a call or in person and it matches, nobody was in
 * the middle, even someone who had the link and controlled the relay.
 *
 * Messages are sealed with AES-256-GCM, one key per direction, and padded to
 * a few fixed sizes first so the relay cannot tell an 8-character password
 * from a 30-character one.
 *
 * Works in the browser and in Node (both expose Web Crypto on globalThis).
 */
(function (root) {
  'use strict';

  var VERSION = 'farpad-v1';
  var IV_BYTES = 12;
  var TAG_BYTES = 16;
  var SECRET_PATTERN = /^[A-Za-z0-9_-]{22}$/;
  var PUBLIC_PATTERN = /^[A-Za-z0-9_-]{87}$/; // 65-byte uncompressed P-256 point

  /*
   * Plaintext sizes a sealed frame can have. Anything smaller is padded up to
   * the next one; the largest still fits the relay's 64 KB frame limit once
   * sealed and base64url-encoded. Bigger things are split by the caller.
   */
  var BUCKETS = [256, 1024, 4096, 16384, 47000];
  var MAX_PLAINTEXT = BUCKETS[BUCKETS.length - 1];

  /* 64 pictures that are easy to tell apart and say out loud: 6 bits each. */
  var SAFETY = [
    ['🐶', 'dog'], ['🐱', 'cat'], ['🦊', 'fox'], ['🐻', 'bear'],
    ['🐼', 'panda'], ['🐨', 'koala'], ['🐯', 'tiger'], ['🦁', 'lion'],
    ['🐮', 'cow'], ['🐷', 'pig'], ['🐸', 'frog'], ['🐵', 'monkey'],
    ['🐔', 'chicken'], ['🐧', 'penguin'], ['🦉', 'owl'], ['🐢', 'turtle'],
    ['🐍', 'snake'], ['🐙', 'octopus'], ['🦀', 'crab'], ['🐳', 'whale'],
    ['🐬', 'dolphin'], ['🦋', 'butterfly'], ['🐝', 'bee'], ['🐌', 'snail'],
    ['🌵', 'cactus'], ['🌻', 'sunflower'], ['🌲', 'tree'], ['🍄', 'mushroom'],
    ['🍎', 'apple'], ['🍌', 'banana'], ['🍇', 'grapes'], ['🍓', 'strawberry'],
    ['🍋', 'lemon'], ['🥕', 'carrot'], ['🌽', 'corn'], ['🍕', 'pizza'],
    ['🍩', 'doughnut'], ['🎂', 'cake'], ['☕', 'coffee'], ['🚗', 'car'],
    ['🚲', 'bicycle'], ['🚀', 'rocket'], ['⛵', 'sailboat'], ['🚂', 'train'],
    ['🏠', 'house'], ['⛺', 'tent'], ['🎈', 'balloon'], ['🎁', 'gift'],
    ['🔑', 'key'], ['🔔', 'bell'], ['📚', 'books'], ['🎸', 'guitar'],
    ['🎺', 'trumpet'], ['🥁', 'drum'], ['⚽', 'football'], ['🎲', 'dice'],
    ['🧩', 'puzzle'], ['🌙', 'moon'], ['⭐', 'star'], ['🌈', 'rainbow'],
    ['🔥', 'fire'], ['🌂', 'umbrella'], ['⚓', 'anchor'], ['💡', 'light bulb']
  ];
  var SAFETY_LENGTH = 5;

  var encoder = new TextEncoder();
  var decoder = new TextDecoder();

  function subtle() {
    if (!root.crypto || !root.crypto.subtle) {
      throw new Error('Web Crypto is not available (the page must be served over HTTPS).');
    }
    return root.crypto.subtle;
  }

  function toBase64Url(bytes) {
    var binary = '';
    for (var i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function fromBase64Url(text) {
    if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/.test(text)) {
      throw new Error('Not base64url');
    }
    var base64 = text.replace(/-/g, '+').replace(/_/g, '/');
    while (base64.length % 4) base64 += '=';
    var binary = atob(base64);
    var bytes = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  /* A random base64url string carrying `bytes` bytes of entropy. */
  function randomToken(bytes) {
    var buffer = new Uint8Array(bytes);
    root.crypto.getRandomValues(buffer);
    return toBase64Url(buffer);
  }

  /* 128 bits: the invite secret. It only ever travels in a URL fragment. */
  function newSecret() {
    return randomToken(16);
  }

  function isSecret(text) {
    return typeof text === 'string' && SECRET_PATTERN.test(text);
  }

  function isPublicKey(text) {
    return typeof text === 'string' && PUBLIC_PATTERN.test(text);
  }

  function hkdf(salt, info) {
    return { name: 'HKDF', hash: 'SHA-256', salt: salt, info: encoder.encode(info) };
  }

  var AES = { name: 'AES-GCM', length: 256 };

  /*
   * Resolves to { roomId, linkKey, salt }. The same secret always gives the
   * same three, which is how two devices that share nothing but the invite
   * end up in the same room, able to start a handshake.
   */
  function deriveRoom(secret) {
    if (!isSecret(secret)) return Promise.reject(new Error('Invalid invite secret'));
    var s = subtle();
    var salt = encoder.encode(VERSION);
    return s
      .importKey('raw', fromBase64Url(secret), 'HKDF', false, ['deriveBits', 'deriveKey'])
      .then(function (base) {
        return Promise.all([
          s.deriveBits(hkdf(salt, 'room'), base, 256),
          s.deriveKey(hkdf(salt, 'link'), base, AES, false, ['encrypt', 'decrypt']),
          s.deriveBits(hkdf(salt, 'session-salt'), base, 256)
        ]);
      })
      .then(function (parts) {
        return {
          roomId: toBase64Url(new Uint8Array(parts[0])),
          linkKey: parts[1],
          salt: new Uint8Array(parts[2])
        };
      });
  }

  /* A fresh key pair for one handshake. The private key cannot be exported. */
  function newKeyPair() {
    return subtle().generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  }

  function exportPublic(publicKey) {
    return subtle()
      .exportKey('raw', publicKey)
      .then(function (raw) {
        return toBase64Url(new Uint8Array(raw));
      });
  }

  function sha256(text) {
    return subtle()
      .digest('SHA-256', encoder.encode(text))
      .then(function (digest) {
        return toBase64Url(new Uint8Array(digest));
      });
  }

  /* The guest's promise of which public key it will reveal. */
  function commitment(publicText) {
    return sha256(VERSION + '|commit|' + publicText);
  }

  /*
   * Agree the session. `role` is 'host' or 'guest'; hostPublic and
   * guestPublic are both sides' exported public keys. Resolves to
   * { sendKey, recvKey, code, sid }:
   *   code  the safety code, SAFETY_LENGTH indexes into SAFETY
   *   sid   a name for this session, so a reconnecting device can tell
   *         whether the other side still holds the same keys
   */
  function deriveSession(privateKey, role, hostPublic, guestPublic, salt) {
    if (!isPublicKey(hostPublic) || !isPublicKey(guestPublic)) {
      return Promise.reject(new Error('Bad public key'));
    }
    var s = subtle();
    var theirs = role === 'host' ? guestPublic : hostPublic;
    var info = VERSION + '|' + hostPublic + '|' + guestPublic + '|';
    return s
      .importKey('raw', fromBase64Url(theirs), { name: 'ECDH', namedCurve: 'P-256' }, false, [])
      .then(function (peerKey) {
        return s.deriveBits({ name: 'ECDH', public: peerKey }, privateKey, 256);
      })
      .then(function (shared) {
        return s.importKey('raw', shared, 'HKDF', false, ['deriveBits', 'deriveKey']);
      })
      .then(function (base) {
        return Promise.all([
          s.deriveKey(hkdf(salt, info + 'host-to-guest'), base, AES, false, ['encrypt', 'decrypt']),
          s.deriveKey(hkdf(salt, info + 'guest-to-host'), base, AES, false, ['encrypt', 'decrypt']),
          s.deriveBits(hkdf(salt, info + 'safety-code'), base, 32),
          s.deriveBits(hkdf(salt, info + 'session-id'), base, 128)
        ]);
      })
      .then(function (parts) {
        return {
          sendKey: role === 'host' ? parts[0] : parts[1],
          recvKey: role === 'host' ? parts[1] : parts[0],
          code: codeFromBits(new Uint8Array(parts[2])),
          sid: toBase64Url(new Uint8Array(parts[3]))
        };
      });
  }

  /* 32 bits in, SAFETY_LENGTH six-bit indexes out (30 bits used). */
  function codeFromBits(bytes) {
    var n = ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0;
    var code = [];
    for (var i = 0; i < SAFETY_LENGTH; i++) {
      code.push(n & 63);
      n = n >>> 6;
    }
    return code;
  }

  function safetyCode(code) {
    return code.map(function (i) {
      return { emoji: SAFETY[i][0], name: SAFETY[i][1] };
    });
  }

  /* JSON bytes padded with spaces up to the next bucket (JSON ignores them). */
  function padded(value) {
    var bytes = encoder.encode(JSON.stringify(value));
    var size = 0;
    for (var i = 0; i < BUCKETS.length; i++) {
      if (bytes.length <= BUCKETS[i]) {
        size = BUCKETS[i];
        break;
      }
    }
    if (!size) throw new Error('Message too large to seal');
    var out = new Uint8Array(size);
    out.fill(0x20);
    out.set(bytes, 0);
    return out;
  }

  /* Encrypt a JSON-able value. Output: base64url(iv | ciphertext+tag). */
  function seal(key, value) {
    var plain;
    try {
      plain = padded(value);
    } catch (err) {
      return Promise.reject(err);
    }
    var iv = new Uint8Array(IV_BYTES);
    root.crypto.getRandomValues(iv);
    return subtle()
      .encrypt({ name: 'AES-GCM', iv: iv }, key, plain)
      .then(function (ciphertext) {
        var out = new Uint8Array(IV_BYTES + ciphertext.byteLength);
        out.set(iv, 0);
        out.set(new Uint8Array(ciphertext), IV_BYTES);
        return toBase64Url(out);
      });
  }

  /* Decrypt and parse; rejects if the frame was altered or sealed with another key. */
  function open(key, frame) {
    var bytes;
    try {
      bytes = fromBase64Url(frame);
    } catch (err) {
      return Promise.reject(err);
    }
    if (bytes.length < IV_BYTES + TAG_BYTES) return Promise.reject(new Error('Frame too short'));
    return subtle()
      .decrypt({ name: 'AES-GCM', iv: bytes.subarray(0, IV_BYTES) }, key, bytes.subarray(IV_BYTES))
      .then(function (plaintext) {
        return JSON.parse(decoder.decode(plaintext));
      });
  }

  var api = {
    VERSION: VERSION,
    BUCKETS: BUCKETS,
    MAX_PLAINTEXT: MAX_PLAINTEXT,
    SAFETY: SAFETY,
    SAFETY_LENGTH: SAFETY_LENGTH,
    newSecret: newSecret,
    isSecret: isSecret,
    isPublicKey: isPublicKey,
    randomToken: randomToken,
    deriveRoom: deriveRoom,
    newKeyPair: newKeyPair,
    exportPublic: exportPublic,
    commitment: commitment,
    deriveSession: deriveSession,
    codeFromBits: codeFromBits,
    safetyCode: safetyCode,
    seal: seal,
    open: open,
    toBase64Url: toBase64Url,
    fromBase64Url: fromBase64Url
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  root.PadCrypto = api;
})(typeof window !== 'undefined' ? window : globalThis);
