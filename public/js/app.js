/*
 * app.js — the page: screens, the pad's three tools, and the wiring between
 * the relay connection, the secure session and the shared document.
 *
 *   RelayClient  moves opaque frames to and from the room (relayclient.js)
 *   PadSession   turns them into a secure channel (session.js, padcrypto.js)
 *   Y.Doc        the shared chat, sketch board and text box (Yjs)
 *
 * Nothing about a pad's content is ever written to storage. The document
 * lives in this tab's memory; if the page reloads, it is fetched back from
 * the other device if that one is still open. What is stored:
 *   sessionStorage  the invite secret and names for this tab, so a reload
 *                   rejoins (gone when the tab closes)
 *   localStorage    your name, the relay owner key if you entered one, and
 *                   a seat token per room for a day, so reopening the
 *                   invite link gets you your seat back
 */
(function () {
  'use strict';

  var C = window.PadCrypto;
  var R = window.PadRules;
  var Y = window.Y;

  // The relay is this site, unless the page names another one (as the GitHub
  // Pages copy does, since GitHub can only serve the static files).
  var RELAY = relayAddress();
  var NAME_KEY = 'farpad-name';
  var OWNER_KEY = 'farpad-owner-key';
  var SEATS_KEY = 'farpad-seats';
  var CURRENT_KEY = 'farpad-current';
  var SEAT_DAYS_MS = 24 * 60 * 60 * 1000;

  var FLUSH_MS = 300; // how often typing and finished strokes are sent
  var INK_MS = 300; // how often a stroke in progress is shown to the other side
  var ACK_MS = 400;
  var SECRET_LIFE_MS = 60 * 1000;

  // Transaction origins, so our own edits are not echoed back to us.
  var REMOTE = 'remote';
  var LOCAL = 'local';
  var LOCAL_STROKE = 'local-stroke';

  function relayAddress() {
    var meta = document.querySelector('meta[name="farpad-relay"]');
    var named = meta ? meta.getAttribute('content').trim().replace(/\/+$/, '') : '';
    return /^https:\/\/[^/]+$/.test(named) ? named : location.origin;
  }

  function $(id) {
    return document.getElementById(id);
  }

  /* ------------------------------------------------------------- storage */

  function readJson(store, key, fallback) {
    try {
      var value = JSON.parse(store.getItem(key));
      return value === null || value === undefined ? fallback : value;
    } catch (err) {
      return fallback;
    }
  }

  function writeJson(store, key, value) {
    try {
      if (value === null) store.removeItem(key);
      else store.setItem(key, JSON.stringify(value));
    } catch (err) {
      /* private mode or full: carry on without */
    }
  }

  function seats() {
    var all = readJson(localStorage, SEATS_KEY, {});
    var now = Date.now();
    Object.keys(all).forEach(function (roomId) {
      if (!all[roomId] || now - all[roomId].at > SEAT_DAYS_MS) delete all[roomId];
    });
    return all;
  }

  function saveSeat(roomId, token) {
    var all = seats();
    all[roomId] = { token: token, at: Date.now() };
    writeJson(localStorage, SEATS_KEY, all);
  }

  function dropSeat(roomId) {
    var all = seats();
    delete all[roomId];
    writeJson(localStorage, SEATS_KEY, all);
  }

  /* -------------------------------------------------------------- screens */

  var SCREENS = ['home', 'invite', 'join', 'ended', 'pad'];

  function show(name) {
    SCREENS.forEach(function (id) {
      $(id).hidden = id !== name;
    });
    document.body.classList.toggle('in-pad', name === 'pad');
    window.scrollTo(0, 0);
  }

  var toastTimer = null;
  function toast(text) {
    var el = $('toast');
    el.textContent = text;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      el.hidden = true;
    }, 3500);
  }

  function ended(title, text) {
    $('endedTitle').textContent = title;
    $('endedText').textContent = text || '';
    show('ended');
  }

  /* `copied` runs only once the clipboard really holds the text. */
  function copyText(text, done, copied) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(
        function () {
          toast(done || 'Copied');
          if (copied) copied();
        },
        function () {
          toast('Could not copy: select it and copy by hand');
        }
      );
    } else {
      toast('Could not copy: select it and copy by hand');
    }
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  /* ------------------------------------------------------------------ QR */

  var SVG_NS = 'http://www.w3.org/2000/svg';

  function drawQr(container, text, label) {
    var qr = window.qrcode(0, 'M');
    qr.addData(text);
    qr.make();
    var count = qr.getModuleCount();
    var quiet = 4; // the blank margin scanners need
    var size = count + quiet * 2;
    var d = '';
    for (var row = 0; row < count; row++) {
      for (var col = 0; col < count; col++) {
        if (qr.isDark(row, col)) d += 'M' + (col + quiet) + ' ' + (row + quiet) + 'h1v1h-1z';
      }
    }
    var svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 ' + size + ' ' + size);
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', label);
    svg.setAttribute('shape-rendering', 'crispEdges');
    var background = document.createElementNS(SVG_NS, 'rect');
    background.setAttribute('width', size);
    background.setAttribute('height', size);
    background.setAttribute('class', 'qr-light');
    svg.appendChild(background);
    var modules = document.createElementNS(SVG_NS, 'path');
    modules.setAttribute('d', d);
    modules.setAttribute('class', 'qr-dark');
    svg.appendChild(modules);
    container.replaceChildren(svg);
  }

  /* ----------------------------------------------------------- the links */

  function baseUrl() {
    return location.origin + location.pathname;
  }

  function inviteLink(secret, name) {
    var link = baseUrl() + '#join=' + secret;
    return name ? link + '&name=' + encodeURIComponent(name) : link;
  }

  /* { secret, name } from an invite link or the address bar, or null. */
  function parseInvite(text) {
    var at = String(text || '').indexOf('#');
    if (at === -1) return null;
    var params = new URLSearchParams(String(text).slice(at + 1));
    var secret = params.get('join');
    if (!C.isSecret(secret)) return null;
    return { secret: secret, name: R.cleanName(params.get('name') || '') };
  }

  /* ------------------------------------------------------------------ home */

  function openHome() {
    stopPad();
    writeJson(sessionStorage, CURRENT_KEY, null);
    $('hostName').value = readJson(localStorage, NAME_KEY, '');
    $('ownerKey').value = readJson(localStorage, OWNER_KEY, '');
    show('home');
    loadQuota();
  }

  function loadQuota() {
    var quota = $('quota');
    quota.textContent = '';
    delete quota.dataset.refused;
    fetch(RELAY + '/v1/stats')
      .then(function (r) {
        return r.json();
      })
      .then(function (stats) {
        if (quota.dataset.refused) return;
        var owner = !!readJson(localStorage, OWNER_KEY, '');
        if (!stats.publicHosting) {
          quota.textContent = owner
            ? 'This copy is private; your owner key lets you start pads.'
            : 'This copy is private: only its owner can start pads (see "Running your own copy?" below). Anyone can join one.';
          return;
        }
        if (stats.remaining > 0 || owner) {
          quota.textContent = stats.remaining + ' of ' + stats.dailyLimit + ' new pads left today on this site.';
        } else {
          quota.textContent =
            'Today\'s ' + stats.dailyLimit + ' new pads are used up; more at ' + localTime(stats.resetsAt) +
            '. Pads already open keep working, or host your own copy for free.';
        }
      })
      .catch(function () {
        quota.textContent = 'Could not reach this site\'s relay. Is it running?';
      });
    // A relay elsewhere only accepts pads from the addresses it lists.
    if (RELAY !== location.origin) {
      fetch(RELAY + '/v1/info')
        .then(function (r) {
          return r.json();
        })
        .then(function (info) {
          if (info.originAllowed === false) {
            quota.dataset.refused = '1';
            quota.textContent =
              'The relay at ' + RELAY + ' does not accept pads from ' + location.origin +
              ' yet: add it to the relay\'s ALLOWED_ORIGINS setting.';
          }
        })
        .catch(function () {});
    }
  }

  function localTime(iso) {
    try {
      return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    } catch (err) {
      return 'midnight UTC';
    }
  }

  function startPad() {
    var name = R.cleanName($('hostName').value);
    writeJson(localStorage, NAME_KEY, name);
    var secret = C.newSecret();
    enterPad({ secret: secret, name: name, peerName: '', create: true, mine: [] }, 'invite');
  }

  function openPasted() {
    var invite = parseInvite($('pasteLink').value.trim());
    if (!invite) {
      toast('That does not look like a Farpad invite link');
      return;
    }
    $('pasteLink').value = '';
    offerJoin(invite);
  }

  /* ------------------------------------------------------------------ join */

  var offered = null;

  function offerJoin(invite) {
    C.deriveRoom(invite.secret).then(function (room) {
      // Reopening a link you already hold a seat for takes you straight back in.
      if (seats()[room.roomId]) {
        enterPad({ secret: invite.secret, name: readJson(localStorage, NAME_KEY, ''), peerName: invite.name, mine: [] });
        return;
      }
      offered = invite;
      $('joinTitle').textContent = invite.name
        ? invite.name + ' invited you to a Farpad'
        : 'You\'re invited to a Farpad';
      $('guestName').value = readJson(localStorage, NAME_KEY, '');
      show('join');
    });
  }

  function acceptJoin() {
    if (!offered) return;
    var name = R.cleanName($('guestName').value);
    writeJson(localStorage, NAME_KEY, name);
    enterPad({ secret: offered.secret, name: name, peerName: offered.name, mine: [] });
    offered = null;
  }

  /* ------------------------------------------------------------------- pad */

  var pad = null;

  /*
   * current: { secret, name, peerName, mine, create? } — what this tab needs
   * to rejoin after a reload. `then` is the screen to show first.
   */
  function enterPad(current, then) {
    stopPad();
    C.deriveRoom(current.secret).then(function (room) {
      var held = seats()[room.roomId];
      var token = held ? held.token : C.randomToken(18);
      saveSeat(room.roomId, token);

      var doc = new Y.Doc();
      pad = {
        current: current,
        room: room,
        doc: doc,
        chat: doc.getArray('chat'),
        strokes: doc.getArray('strokes'),
        text: doc.getText('text'),
        mine: new Set(current.mine || []),
        role: null,
        peerOnline: false,
        secure: null,
        verifiedSid: null,
        everVerified: false,
        outbox: [],
        flushTimer: null,
        sentId: 0,
        ackedId: 0,
        ackTimer: null,
        lastSeenId: 0,
        reassembler: new R.Reassembler(),
        live: {},
        secrets: {},
        unread: 0
      };
      saveCurrent();
      buildPad();

      pad.client = new window.RelayClient({
        relay: RELAY,
        roomId: room.roomId,
        seatToken: token,
        create: !!current.create,
        ownerKey: readJson(localStorage, OWNER_KEY, '') || undefined,
        onStatus: onStatus,
        onPeer: onPeer,
        onFrame: function (frame) {
          if (pad && pad.session) pad.session.receive(frame);
        }
      });
      pad.client.connect();

      if (then === 'invite') showInvite();
      else show('pad');
      renderHeader();
    });
  }

  function saveCurrent() {
    if (!pad) return;
    var c = pad.current;
    writeJson(sessionStorage, CURRENT_KEY, {
      secret: c.secret,
      name: c.name,
      peerName: c.peerName,
      mine: Array.from(pad.mine).slice(-500)
    });
  }

  function stopPad() {
    if (!pad) return;
    if (pad.client) pad.client.stop();
    if (pad.session) pad.session.close();
    clearTimeout(pad.flushTimer);
    clearTimeout(pad.ackTimer);
    Object.keys(pad.secrets).forEach(function (id) {
      clearTimeout(pad.secrets[id].timer);
    });
    pad.doc.destroy();
    pad = null;
    $('messages').replaceChildren();
    $('sharedText').value = '';
    document.title = 'Farpad — a private pad for two';
  }

  /* The relay told us our seat (0 = started the pad, 1 = opened the invite). */
  function onStatus(status, detail) {
    if (!pad) return;
    if (status === 'connected') pad.role = pad.client.seat === 1 ? 'guest' : 'host';
    if (status === 'stopped') return onStopped(detail);
    pad.connection = status;
    renderHeader();
    renderInviteStatus();
  }

  function onStopped(reason) {
    var host = pad && pad.current.create;
    var roomId = pad && pad.room.roomId;
    var messages = {
      full: ['This pad already has two people', 'Someone else opened the invite first. If that was not meant to happen, tell whoever invited you; they should leave and start a new pad.'],
      'no-pad': host
        ? ['This site is private', 'Only its owner can start pads here. If that is you, enter your owner key under "Running your own copy?".']
        : ['This pad has ended', 'It was closed, or the link is wrong. Ask for a new one.'],
      expired: ['This pad has expired', 'Pads are removed a day after they go quiet.'],
      left: ['You left this pad', 'Nothing from it is kept on this device.'],
      ended: ['This pad has ended', 'Both people left. Nothing from it is kept.'],
      replaced: ['Opened somewhere else', 'This pad was opened in another tab or window, which has taken over.'],
      'daily-limit': ['No new pads left today', 'This site allows a set number of new pads a day, to stay within Cloudflare\'s free plan. Try again after midnight UTC, or host your own copy for free.'],
      'network-limit': ['Too many new pads from your network', 'Please wait an hour and try again.'],
      'room-limit': ['This pad has sent its daily maximum', 'To keep the site free, each pad has a daily limit on messages. Start a new pad, or wait until midnight UTC.'],
      'bad-request': ['Something went wrong', 'The relay did not understand this page. Try reloading it.']
    };
    var m = messages[reason] || messages['bad-request'];
    if (reason !== 'replaced' && roomId) dropSeat(roomId);
    stopPad();
    writeJson(sessionStorage, CURRENT_KEY, null);
    ended(m[0], m[1]);
  }

  function onPeer(online, left) {
    if (!pad) return;
    ensureSession();
    var was = pad.peerOnline;
    pad.peerOnline = online;
    pad.peerLeft = !online && !!left;
    if (online) {
      pad.session.peerOnline();
      if (!was) {
        var here = addNote(peerLabel() + ' is here');
        pad.hereNote = pad.current.peerName ? null : here;
      }
      if (!$('invite').hidden) show('pad');
    } else {
      pad.session.peerOffline();
      pad.live = {};
      if (left) addNote(peerLabel() + ' left and wiped their copy. Yours stays on this screen until you leave.');
      else if (was) addNote(peerLabel() + ' is offline. Changes will sync if they come back while this page is open.');
    }
    renderHeader();
    renderInviteStatus();
  }

  /* The seat decides the role, so the session is made once the relay has said which. */
  function ensureSession() {
    if (pad.session) return;
    pad.session = new window.PadSession({
      room: pad.room,
      role: pad.role,
      name: pad.current.name,
      send: function (frame) {
        return pad && pad.client ? pad.client.send(frame) : false;
      },
      on: {
        secure: onSecure,
        message: onMessage,
        peerName: function (name) {
          var clean = R.cleanName(name);
          if (clean !== pad.current.peerName) {
            pad.current.peerName = clean;
            if (pad.hereNote && clean) pad.hereNote.textContent = clean + ' is here';
            pad.hereNote = null;
            saveCurrent();
            renderHeader();
          }
        },
        warning: function (text) {
          addNote(text);
        }
      }
    });
  }

  /* The other person's name, for sentences ("Sam is here", "The other person left"). */
  function peerLabel() {
    return (pad && pad.current.peerName) || 'The other person';
  }

  /* --------------------------------------------------------- the session */

  function onSecure(info) {
    if (!pad) return;
    var changed = pad.secure && pad.secure.sid !== info.sid;
    pad.secure = info;
    pad.reassembler = new R.Reassembler();
    if (info.fresh) {
      if (changed && pad.everVerified) {
        showBanner('The safety code changed because one of you reloaded or reconnected. Compare the new one before sending anything sensitive.');
      } else if (!pad.everVerified) {
        showBanner('Connected and encrypted. Compare the safety code to be sure nobody is in the middle.');
      }
    }
    renderHeader();
    // Bring the two documents together: each side sends what it has seen.
    pad.session.send({ t: 'sv', sv: C.toBase64Url(Y.encodeStateVector(pad.doc)) });
  }

  function verified() {
    return !!(pad && pad.secure && pad.verifiedSid === pad.secure.sid);
  }

  function onMessage(body) {
    if (!pad || !body || typeof body !== 'object') return;
    try {
      switch (body.t) {
        case 'sv':
          sendUpdate(Y.encodeStateAsUpdate(pad.doc, C.fromBase64Url(body.sv)));
          break;
        case 'u':
          receiveUpdate(body);
          break;
        case 'ack':
          if (typeof body.id === 'number' && body.id <= pad.sentId) pad.ackedId = Math.max(pad.ackedId, body.id);
          renderSync();
          break;
        case 'ink':
          receiveInk(body);
          break;
        case 'secret':
          receiveSecret(body);
          break;
        case 'secret-got':
        case 'secret-open':
        case 'secret-gone':
          secretNews(body);
          break;
      }
    } catch (err) {
      /* a malformed message from the other side is ignored */
    }
  }

  /* --------------------------------------------- keeping the doc in step */

  function onDocUpdate(update, origin) {
    if (origin === REMOTE || !pad) return;
    pad.outbox.push(update);
    if (!pad.flushTimer) pad.flushTimer = setTimeout(flush, FLUSH_MS);
  }

  function flushNow() {
    clearTimeout(pad.flushTimer);
    flush();
  }

  function flush() {
    if (!pad) return;
    pad.flushTimer = null;
    if (!pad.outbox.length) return;
    // If the other side is away, the state-vector swap on reconnect catches it up.
    if (pad.session && pad.session.ready()) sendUpdate(Y.mergeUpdates(pad.outbox));
    pad.outbox = [];
  }

  function sendUpdate(bytes) {
    if (!pad.session || !pad.session.ready()) return;
    var id = ++pad.sentId;
    var parts = R.chunk(bytes, R.LIMITS.chunkBytes);
    parts.forEach(function (part, i) {
      pad.session.send({ t: 'u', id: id, i: i, of: parts.length, d: C.toBase64Url(part) });
    });
    renderSync();
  }

  function receiveUpdate(body) {
    if (typeof body.id !== 'number' || typeof body.d !== 'string') return;
    var whole = pad.reassembler.add(body.id, body.i, body.of, C.fromBase64Url(body.d));
    if (!whole) return;
    try {
      Y.applyUpdate(pad.doc, whole, REMOTE);
    } catch (err) {
      return;
    }
    pad.lastSeenId = body.id;
    clearTimeout(pad.ackTimer);
    pad.ackTimer = setTimeout(function () {
      if (pad && pad.session) pad.session.send({ t: 'ack', id: pad.lastSeenId });
    }, ACK_MS);
  }

  /* --------------------------------------------------------------- header */

  function renderHeader() {
    if (!pad) return;
    var online = pad.peerOnline;
    var ready = online && pad.session && pad.session.ready();
    $('peerName').textContent = pad.current.peerName || (online ? 'Connected' : 'Waiting for them…');
    $('peerDot').className = 'dot ' + (ready ? 'on' : online ? 'mid' : 'off');
    var chip = $('codeChip');
    var btn = $('codeBtn');
    if (pad.secure && ready) {
      var pics = C.safetyCode(pad.secure.code)
        .map(function (p) {
          return p.emoji;
        })
        .join('');
      chip.textContent = verified() ? '✓ ' + pics : pics + ' Compare';
      btn.className = 'code-chip ' + (verified() ? 'ok' : 'todo');
      btn.disabled = false;
    } else if (!online && pad.role === 'host' && !pad.secure && !pad.peerLeft) {
      chip.textContent = 'Show invite';
      btn.className = 'code-chip';
      btn.disabled = false;
    } else {
      chip.textContent = online ? 'Securing…' : 'Offline';
      btn.className = 'code-chip';
      btn.disabled = true;
    }
    renderVerify();
    renderSync();
  }

  function renderSync() {
    if (!pad) return;
    var text = '';
    if (pad.connection === 'reconnecting') text = 'reconnecting…';
    else if (pad.peerOnline && pad.session && pad.session.ready()) {
      text = pad.ackedId >= pad.sentId ? 'encrypted · in sync' : 'encrypted · sending…';
    } else if (pad.peerOnline) text = 'securing…';
    else if (pad.peerLeft) text = 'left the pad';
    else if (pad.connection === 'connected') text = pad.secure ? 'offline' : 'not here yet';
    $('syncState').textContent = text;
  }

  function renderVerify() {
    if (!pad || !pad.secure) {
      $('verify').hidden = true;
      return;
    }
    var pics = C.safetyCode(pad.secure.code);
    $('codeBig').textContent = pics
      .map(function (p) {
        return p.emoji;
      })
      .join(' ');
    $('codeWords').textContent = pics
      .map(function (p) {
        return p.name;
      })
      .join(' · ');
    $('matchBtn').textContent = verified() ? 'Matched ✓' : 'They match';
  }

  function toggleVerify(open) {
    if (!pad) return;
    if (!pad.secure && pad.role === 'host' && !pad.peerLeft) {
      showInvite();
      return;
    }
    var panel = $('verify');
    panel.hidden = open === undefined ? !panel.hidden : !open;
    $('codeBtn').setAttribute('aria-expanded', String(!panel.hidden));
    // The panel says everything the banner does.
    if (!panel.hidden) $('banner').hidden = true;
    renderVerify();
  }

  function showBanner(text) {
    $('bannerText').textContent = text;
    $('banner').hidden = false;
  }

  /*
   * A button that needs a second tap within 3 s, for things that can't be
   * undone. Returns true on the second tap.
   */
  function armed(btn, label, prompt) {
    if (btn.armedAt && Date.now() - btn.armedAt < 3000) {
      clearTimeout(btn.armTimer);
      btn.armedAt = 0;
      btn.textContent = label;
      btn.classList.remove('armed');
      return true;
    }
    btn.armedAt = Date.now();
    btn.textContent = prompt;
    btn.classList.add('armed');
    clearTimeout(btn.armTimer);
    btn.armTimer = setTimeout(function () {
      btn.armedAt = 0;
      btn.textContent = label;
      btn.classList.remove('armed');
    }, 3000);
    return false;
  }

  /* --------------------------------------------------------------- invite */

  function showInvite() {
    if (!pad) return;
    var link = inviteLink(pad.current.secret, pad.current.name);
    $('inviteLink').value = link;
    drawQr($('qr'), link, 'QR code for the invite link');
    $('shareLinkBtn').hidden = !navigator.share;
    renderInviteStatus();
    show('invite');
  }

  function renderInviteStatus() {
    if (!pad || $('invite').hidden) return;
    var s = $('inviteStatus');
    if (pad.connection === 'connecting' || pad.connection === 'reconnecting') s.textContent = 'Connecting to the relay…';
    else if (pad.peerOnline) s.textContent = 'They are here.';
    else s.textContent = 'Waiting for them to open it…';
  }

  /* ----------------------------------------------------------------- leave */

  function leave() {
    if (!pad) return;
    if (!armed($('leaveBtn'), 'Leave', 'Tap again to leave')) return;
    var roomId = pad.room.roomId;
    if (pad.client) pad.client.leave();
    dropSeat(roomId);
    stopPad();
    writeJson(sessionStorage, CURRENT_KEY, null);
    ended('You left the pad', 'Its contents were wiped from this device. Nothing was stored anywhere else.');
  }

  /* ----------------------------------------------------------------- tabs */

  var wide = window.matchMedia('(min-width: 900px)');
  var activeTab = 'chat';

  function selectTab(tab) {
    if (wide.matches && tab === 'chat') tab = activeTab === 'chat' ? 'sketch' : activeTab;
    activeTab = tab;
    document.querySelectorAll('.tab').forEach(function (b) {
      b.setAttribute('aria-selected', String(b.dataset.tab === tab));
      b.tabIndex = b.dataset.tab === tab ? 0 : -1;
    });
    document.querySelectorAll('.pane').forEach(function (p) {
      p.hidden = !(p.dataset.pane === tab || (wide.matches && p.dataset.pane === 'chat'));
    });
    if (chatVisible()) clearUnread();
    if (tab === 'sketch') resizeBoard();
  }

  function chatVisible() {
    return !$('chatPane').hidden && !$('pad').hidden;
  }

  function clearUnread() {
    if (!pad) return;
    pad.unread = 0;
    $('unread').hidden = true;
    document.title = 'Farpad — a private pad for two';
  }

  function bumpUnread() {
    if (chatVisible() && document.visibilityState === 'visible') return;
    pad.unread++;
    $('unread').textContent = String(pad.unread);
    $('unread').hidden = false;
    document.title = '(' + pad.unread + ') Farpad';
  }

  /* ---------------------------------------------------------- build a pad */

  function buildPad() {
    pad.doc.on('update', onDocUpdate);
    pad.chat.observe(onChat);
    pad.strokes.observe(onStrokes);
    pad.text.observe(onText);
    pad.undo = new Y.UndoManager(pad.strokes, { trackedOrigins: new Set([LOCAL_STROKE]), captureTimeout: 0 });
    ['stack-item-added', 'stack-item-popped', 'stack-cleared'].forEach(function (name) {
      pad.undo.on(name, renderUndo);
    });
    renderUndo();
    $('messages').replaceChildren();
    $('banner').hidden = true;
    $('verify').hidden = true;
    $('sharedText').value = '';
    textValue = '';
    renderTextCount();
    selectTab(wide.matches ? 'sketch' : 'chat');
    redraw();
  }

  /* ----------------------------------------------------------------- chat */

  function onChat(event) {
    event.changes.delta.forEach(function (d) {
      if (!d.insert) return;
      d.insert.forEach(function (item) {
        if (!item || !R.isId(item.id)) return;
        var text = R.cleanMessage(item.text);
        if (!text) return;
        var mine = pad.mine.has(item.id);
        addBubble(mine, text);
        if (!mine && event.transaction.origin === REMOTE) bumpUnread();
      });
    });
    // Keep the shared history bounded; either side may trim it.
    if (pad.chat.length > R.LIMITS.chatKept + 50) {
      pad.doc.transact(function () {
        pad.chat.delete(0, pad.chat.length - R.LIMITS.chatKept);
      }, LOCAL);
    }
  }

  function atBottom(list) {
    return list.scrollHeight - list.scrollTop - list.clientHeight < 40;
  }

  function append(node) {
    var list = $('messages');
    var stick = atBottom(list);
    list.appendChild(node);
    while (list.children.length > R.LIMITS.chatKept + 100) list.removeChild(list.firstChild);
    if (stick) list.scrollTop = list.scrollHeight;
  }

  function addBubble(mine, text) {
    var side = mine ? 'me' : 'them';
    var li = el('li', 'msg ' + side);
    // Consecutive messages from one side share a single name label.
    var last = $('messages').lastElementChild;
    if (last && last.classList.contains('msg') && last.classList.contains(side)) li.classList.add('cont');
    li.appendChild(el('span', 'from', mine ? 'You' : pad.current.peerName || 'Them'));
    li.appendChild(el('span', 'body', text));
    append(li);
  }

  function addNote(text) {
    var li = el('li', 'note', text);
    append(li);
    return li;
  }

  function sendChat(event) {
    event.preventDefault();
    if (!pad) return;
    var input = $('chatInput');
    var text = R.cleanMessage(input.value);
    if (!text) return;
    var id = C.randomToken(9);
    pad.mine.add(id);
    saveCurrent();
    pad.doc.transact(function () {
      pad.chat.push([{ id: id, text: text }]);
    }, LOCAL);
    input.value = '';
    autosize(input);
    if (!pad.peerOnline) toast('Sent to the pad: they will get it when they open it, if this page is still open.');
  }

  function autosize(input) {
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 160) + 'px';
  }

  /* --------------------------------------------------------------- secrets */

  function openSecretComposer(open) {
    $('secretForm').hidden = !open;
    $('chatForm').hidden = open;
    if (open) {
      selectTab('chat');
      var warn = $('secretForm').querySelector('.secret-warn');
      if (warn) warn.remove();
      if (!verified()) {
        var p = el('p', 'secret-warn', 'You have not compared the safety code yet. Do that first if this matters. ');
        var link = el('button', 'linklike', 'Compare now');
        link.type = 'button';
        link.addEventListener('click', function () {
          toggleVerify(true);
        });
        p.appendChild(link);
        $('secretForm').insertBefore(p, $('secretForm').querySelector('textarea'));
      }
      $('secretInput').focus();
    } else {
      $('secretInput').value = '';
    }
  }

  function sendSecret(event) {
    event.preventDefault();
    if (!pad) return;
    var text = R.cleanSecret($('secretInput').value);
    if (!text) return;
    if (!pad.session || !pad.session.ready()) {
      toast('They are not connected. Secrets are only sent live, never left waiting.');
      return;
    }
    var id = C.randomToken(9);
    flushNow(); // anything typed before the secret arrives before it
    pad.session.send({ t: 'secret', id: id, text: text });
    $('secretInput').value = '';
    openSecretComposer(false);

    var li = el('li', 'secret me');
    li.appendChild(el('span', 'from', 'You'));
    var status = el('span', 'body', '🔒 Secret sent · not yet delivered');
    li.appendChild(status);
    append(li);
    pad.secrets[id] = { mine: true, status: status };
    setTimeout(function () {
      var s = pad && pad.secrets[id];
      if (s && s.mine && !s.got) s.status.textContent = '🔒 Secret sent · no reply yet; it may not have arrived';
    }, 10000);
  }

  function receiveSecret(body) {
    if (!R.isId(body.id) || pad.secrets[body.id]) return;
    var text = R.cleanSecret(body.text);
    if (!text) return;
    pad.session.send({ t: 'secret-got', id: body.id });
    bumpUnread();

    var li = el('li', 'secret them');
    li.appendChild(el('span', 'from', pad.current.peerName || 'Them'));
    var box = el('div', 'body');
    var reveal = el('button', 'btn small', '🔒 Secret · tap to reveal');
    reveal.type = 'button';
    box.appendChild(reveal);
    li.appendChild(box);
    append(li);

    var entry = { mine: false, text: text, box: box, timer: null };
    pad.secrets[body.id] = entry;

    reveal.addEventListener('click', function () {
      if (entry.text === null) return;
      box.replaceChildren();
      var code = el('code', 'secret-text', entry.text);
      var row = el('div', 'row');
      var copy = el('button', 'btn small', 'Copy');
      copy.type = 'button';
      copy.addEventListener('click', function () {
        copyText(entry.text || '', 'Copied. Your clipboard (and any clipboard history) now holds it.');
      });
      var burn = el('button', 'btn small ghost', 'Delete now');
      burn.type = 'button';
      burn.addEventListener('click', function () {
        destroySecret(body.id);
      });
      var left = el('span', 'hint small', 'Deleted in 60 s');
      row.appendChild(copy);
      row.appendChild(burn);
      row.appendChild(left);
      box.appendChild(code);
      box.appendChild(row);
      if (pad.session) pad.session.send({ t: 'secret-open', id: body.id });
      var until = Date.now() + SECRET_LIFE_MS;
      entry.timer = setInterval(function () {
        var s = Math.max(0, Math.ceil((until - Date.now()) / 1000));
        left.textContent = 'Deleted in ' + s + ' s';
        if (s <= 0) destroySecret(body.id);
      }, 1000);
    });
  }

  function destroySecret(id) {
    var entry = pad && pad.secrets[id];
    if (!entry || entry.text === null) return;
    clearInterval(entry.timer);
    entry.text = null;
    entry.box.replaceChildren(el('span', 'gone', '🔒 Secret deleted'));
    if (pad.session) pad.session.send({ t: 'secret-gone', id: id });
  }

  function secretNews(body) {
    var entry = pad.secrets[body.id];
    if (!entry || !entry.mine) return;
    if (body.t === 'secret-got') {
      entry.got = true;
      if (!entry.opened) entry.status.textContent = '🔒 Secret delivered · waiting for them to open it';
    } else if (body.t === 'secret-open') {
      entry.got = entry.opened = true;
      entry.status.textContent = '🔒 Secret opened · deleted from their screen within a minute';
    } else if (body.t === 'secret-gone') {
      entry.got = entry.opened = true;
      entry.status.textContent = '🔒 Secret opened and deleted';
    }
  }

  /* --------------------------------------------------------------- sketch */

  var board = { scale: 1, color: 0, width: 1, eraser: false, drawing: null, needs: false };

  function setupTools() {
    var swatches = $('swatches');
    R.COLORS.slice(0, R.ERASER).forEach(function (color, i) {
      var b = el('button', 'swatch');
      b.type = 'button';
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-label', ['Black', 'Red', 'Blue', 'Green', 'Orange', 'Purple'][i] || 'Colour');
      b.title = b.getAttribute('aria-label');
      b.dataset.color = String(i);
      b.style.background = color;
      b.addEventListener('click', function () {
        board.color = i;
        board.eraser = false;
        renderTools();
      });
      swatches.appendChild(b);
    });
    var widths = $('widths');
    R.WIDTHS.forEach(function (w, i) {
      var b = el('button', 'width');
      b.type = 'button';
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-label', ['Fine', 'Medium', 'Thick', 'Very thick'][i]);
      b.title = b.getAttribute('aria-label') + ' pen';
      var dotEl = el('span', 'width-dot');
      dotEl.style.width = dotEl.style.height = Math.max(4, Math.min(22, w * 0.6)) + 'px';
      b.appendChild(dotEl);
      b.addEventListener('click', function () {
        board.width = i;
        renderTools();
      });
      widths.appendChild(b);
    });
    renderTools();
  }

  function renderTools() {
    document.querySelectorAll('.swatch').forEach(function (b) {
      b.setAttribute('aria-checked', String(!board.eraser && Number(b.dataset.color) === board.color));
    });
    document.querySelectorAll('.width').forEach(function (b, i) {
      b.setAttribute('aria-checked', String(i === board.width));
    });
    $('eraserBtn').setAttribute('aria-pressed', String(board.eraser));
    $('board').classList.toggle('erasing', board.eraser);
  }

  function renderUndo() {
    var u = pad && pad.undo;
    $('undoBtn').disabled = !u || !u.undoStack.length;
    $('redoBtn').disabled = !u || !u.redoStack.length;
  }

  function resizeBoard() {
    var wrap = $('boardWrap');
    var canvas = $('board');
    if (!wrap.clientWidth) return;
    // clientWidth/Height include the padding; the board has to fit inside it.
    var style = getComputedStyle(wrap);
    var maxW = wrap.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    var maxH = wrap.clientHeight
      ? wrap.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)
      : maxW;
    if (maxW <= 0 || maxH <= 0) return;
    var scale = Math.min(maxW / R.BOARD.width, maxH / R.BOARD.height);
    var w = Math.floor(R.BOARD.width * scale);
    var h = Math.floor(R.BOARD.height * scale);
    var dpr = window.devicePixelRatio || 1;
    canvas.style.width = w + 'px';
    canvas.style.height = h + 'px';
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    board.scale = scale;
    board.dpr = dpr;
    redraw();
  }

  function strokePath(ctx, s, k) {
    var p = s.p;
    ctx.strokeStyle = R.COLORS[s.c];
    ctx.fillStyle = R.COLORS[s.c];
    ctx.lineWidth = R.WIDTHS[s.w] * k;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    if (p.length === 2) {
      ctx.beginPath();
      ctx.arc(p[0] * k, p[1] * k, (R.WIDTHS[s.w] * k) / 2, 0, Math.PI * 2);
      ctx.fill();
      return;
    }
    ctx.beginPath();
    ctx.moveTo(p[0] * k, p[1] * k);
    for (var i = 2; i < p.length - 2; i += 2) {
      var mx = ((p[i] + p[i + 2]) / 2) * k;
      var my = ((p[i + 1] + p[i + 3]) / 2) * k;
      ctx.quadraticCurveTo(p[i] * k, p[i + 1] * k, mx, my);
    }
    ctx.lineTo(p[p.length - 2] * k, p[p.length - 1] * k);
    ctx.stroke();
  }

  function paint(ctx, k, includeLive) {
    ctx.fillStyle = R.COLORS[R.ERASER];
    ctx.fillRect(0, 0, R.BOARD.width * k, R.BOARD.height * k);
    var drawn = 0;
    pad.strokes.forEach(function (s) {
      if (drawn >= R.LIMITS.strokesMax) return;
      if (R.validStroke(s)) {
        strokePath(ctx, s, k);
        drawn++;
      }
    });
    if (!includeLive) return;
    Object.keys(pad.live).forEach(function (id) {
      var s = pad.live[id];
      if (s.p.length >= 2) strokePath(ctx, s, k);
    });
    if (board.drawing && board.drawing.p.length >= 2) strokePath(ctx, board.drawing, k);
  }

  function redraw() {
    if (board.needs) return;
    board.needs = true;
    requestAnimationFrame(function () {
      board.needs = false;
      if (!pad) return;
      var canvas = $('board');
      var ctx = canvas.getContext('2d');
      ctx.setTransform(board.dpr || 1, 0, 0, board.dpr || 1, 0, 0);
      paint(ctx, board.scale, true);
    });
  }

  function onStrokes(event) {
    // A finished stroke replaces its live preview.
    event.changes.added.forEach(function (item) {
      item.content.getContent().forEach(function (s) {
        if (s && pad.live[s.id]) delete pad.live[s.id];
      });
    });
    if (event.transaction.origin === REMOTE && pad.strokes.length === 0 && event.changes.deleted.size > 0) {
      addNote(peerLabel() + ' cleared the sketch board');
    }
    redraw();
  }

  function boardCoords(e) {
    var rect = $('board').getBoundingClientRect();
    return R.boardPoint((e.clientX - rect.left) / board.scale, (e.clientY - rect.top) / board.scale);
  }

  function penDown(e) {
    if (!pad || e.button > 0) return;
    if (pad.strokes.length >= R.LIMITS.strokesMax) {
      toast('The board is full. Clear it to keep drawing.');
      return;
    }
    e.preventDefault();
    $('board').setPointerCapture(e.pointerId);
    var pt = boardCoords(e);
    board.drawing = {
      id: C.randomToken(9),
      c: board.eraser ? R.ERASER : board.color,
      w: board.eraser ? Math.max(2, board.width) : board.width,
      p: pt.slice(),
      sent: 0,
      pointer: e.pointerId
    };
    board.inkTimer = setInterval(sendInk, INK_MS);
    redraw();
  }

  function penMove(e) {
    var d = board.drawing;
    if (!d || e.pointerId !== d.pointer) return;
    e.preventDefault();
    var events = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
    if (!events.length) events = [e];
    events.forEach(function (ev) {
      var pt = boardCoords(ev);
      var lx = d.p[d.p.length - 2];
      var ly = d.p[d.p.length - 1];
      if (Math.abs(pt[0] - lx) + Math.abs(pt[1] - ly) < 3) return;
      d.p.push(pt[0], pt[1]);
    });
    if (d.p.length >= R.LIMITS.pointsMax - 2) {
      // A very long stroke is saved in pieces.
      var tail = d.p.slice(-2);
      penUp(e, true);
      board.drawing = { id: C.randomToken(9), c: d.c, w: d.w, p: tail, sent: 0, pointer: d.pointer };
      board.inkTimer = setInterval(sendInk, INK_MS);
    }
    redraw();
  }

  function penUp(e, keepCapture) {
    var d = board.drawing;
    if (!d || (e && e.pointerId !== d.pointer)) return;
    clearInterval(board.inkTimer);
    board.drawing = null;
    var stroke = { id: d.id, c: d.c, w: d.w, p: d.p };
    if (R.validStroke(stroke)) {
      pad.doc.transact(function () {
        pad.strokes.push([stroke]);
      }, LOCAL_STROKE);
    }
    if (!keepCapture) redraw();
  }

  /* Show the other side a stroke as it is drawn, before it is finished. */
  function sendInk() {
    var d = board.drawing;
    if (!d || !pad.session || !pad.session.ready() || d.sent >= d.p.length) return;
    pad.session.send({ t: 'ink', id: d.id, c: d.c, w: d.w, from: d.sent, p: d.p.slice(d.sent) });
    d.sent = d.p.length;
  }

  function receiveInk(body) {
    if (!R.isId(body.id) || typeof body.from !== 'number') return;
    var s = pad.live[body.id];
    if (!s) {
      if (body.from !== 0) return;
      s = pad.live[body.id] = { id: body.id, c: body.c, w: body.w, p: [] };
    }
    if (body.from !== s.p.length) return;
    var next = { id: s.id, c: s.c, w: s.w, p: s.p.concat(body.p) };
    if (!R.validStroke(next)) return;
    pad.live[body.id] = next;
    var ids = Object.keys(pad.live);
    if (ids.length > 8) delete pad.live[ids[0]];
    redraw();
  }

  function clearBoard() {
    if (!pad || !pad.strokes.length) return;
    if (!armed($('clearBtn'), 'Clear', 'Tap again to clear for both')) return;
    pad.doc.transact(function () {
      pad.strokes.delete(0, pad.strokes.length);
    }, LOCAL);
  }

  function saveImage() {
    if (!pad) return;
    var canvas = document.createElement('canvas');
    canvas.width = R.BOARD.width;
    canvas.height = R.BOARD.height;
    paint(canvas.getContext('2d'), 1, false);
    canvas.toBlob(function (blob) {
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'farpad-sketch.png';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(function () {
        URL.revokeObjectURL(a.href);
      }, 1000);
    }, 'image/png');
  }

  /* ------------------------------------------------------------ text box */

  var textValue = '';
  var composing = false;
  var remoteWhileComposing = false;

  function onTextInput() {
    if (!pad || composing) return;
    var area = $('sharedText');
    var next = area.value;
    if (next.length > R.LIMITS.textMax) {
      area.value = textValue;
      toast('The shared text is limited to ' + R.LIMITS.textMax.toLocaleString() + ' characters');
      return;
    }
    var d = R.textDiff(textValue, next);
    textValue = next;
    if (!d.remove && !d.insert) return;
    pad.doc.transact(function () {
      if (d.remove) pad.text.delete(d.at, d.remove);
      if (d.insert) pad.text.insert(d.at, d.insert);
    }, LOCAL);
    renderTextCount();
  }

  function onText(event) {
    if (event.transaction.origin === LOCAL) return;
    if (composing) {
      remoteWhileComposing = true;
      return;
    }
    var area = $('sharedText');
    var focused = document.activeElement === area;
    var start = R.moveCursor(area.selectionStart, event.delta);
    var end = R.moveCursor(area.selectionEnd, event.delta);
    var top = area.scrollTop;
    textValue = pad.text.toString();
    area.value = textValue;
    area.scrollTop = top;
    if (focused) area.setSelectionRange(start, end);
    renderTextCount();
  }

  function renderTextCount() {
    var n = $('sharedText').value.length;
    $('textCount').textContent = n ? n.toLocaleString() + ' characters' : '';
  }

  /* --------------------------------------------------------------- wiring */

  function wire() {
    $('startBtn').addEventListener('click', startPad);
    $('hostName').addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.isComposing) startPad();
    });
    $('openLinkBtn').addEventListener('click', openPasted);
    $('pasteLink').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') openPasted();
    });
    $('ownerSaveBtn').addEventListener('click', function () {
      var key = $('ownerKey').value.trim();
      writeJson(localStorage, OWNER_KEY, key || null);
      toast(key ? 'Owner key saved on this device' : 'Owner key removed from this device');
      loadQuota();
    });

    $('copyLinkBtn').addEventListener('click', function () {
      var btn = $('copyLinkBtn');
      copyText($('inviteLink').value, 'Link copied. Send it only to the person you mean.', function () {
        btn.textContent = 'Copied ✓';
        clearTimeout(btn.resetTimer);
        btn.resetTimer = setTimeout(function () {
          btn.textContent = 'Copy';
        }, 2000);
      });
    });
    $('inviteLink').addEventListener('focus', function () {
      $('inviteLink').select();
    });
    $('shareLinkBtn').addEventListener('click', function () {
      navigator.share({ title: 'Farpad', text: 'Join my Farpad', url: $('inviteLink').value }).catch(function () {});
    });
    $('openPadBtn').addEventListener('click', function () {
      show('pad');
      selectTab(activeTab);
    });
    $('cancelInviteBtn').addEventListener('click', function () {
      if (!pad) return openHome();
      var roomId = pad.room.roomId;
      if (pad.client) pad.client.leave();
      dropSeat(roomId);
      openHome();
    });

    $('joinBtn').addEventListener('click', acceptJoin);
    $('guestName').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') acceptJoin();
    });
    $('declineBtn').addEventListener('click', function () {
      offered = null;
      openHome();
    });
    $('homeBtn').addEventListener('click', openHome);

    $('leaveBtn').addEventListener('click', leave);
    $('codeBtn').addEventListener('click', function () {
      toggleVerify();
    });
    $('matchBtn').addEventListener('click', function () {
      if (!pad || !pad.secure) return;
      pad.verifiedSid = pad.secure.sid;
      pad.everVerified = true;
      $('banner').hidden = true;
      toggleVerify(false);
      renderHeader();
      addNote('You confirmed the safety code matches.');
    });
    $('mismatchBtn').addEventListener('click', function () {
      if (!pad) return;
      var roomId = pad.room.roomId;
      if (pad.client) pad.client.leave();
      dropSeat(roomId);
      stopPad();
      writeJson(sessionStorage, CURRENT_KEY, null);
      ended(
        'You left: the codes did not match',
        'Someone may have been in the middle, most likely because they saw the invite link. Nothing more will be sent. Start a new pad and send the link by a different route, or show the QR code in person.'
      );
    });
    $('laterBtn').addEventListener('click', function () {
      toggleVerify(false);
    });
    $('bannerAction').addEventListener('click', function () {
      $('banner').hidden = true;
      if (pad && pad.secure) toggleVerify(true);
    });
    $('bannerClose').addEventListener('click', function () {
      $('banner').hidden = true;
    });

    document.querySelectorAll('.tab').forEach(function (b) {
      b.addEventListener('click', function () {
        selectTab(b.dataset.tab);
      });
    });
    // Arrow keys move between the tabs that are showing, as in any tab list.
    document.querySelector('.tabs').addEventListener('keydown', function (e) {
      var step = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
      var shown = Array.prototype.filter.call(document.querySelectorAll('.tab'), function (b) {
        return b.offsetParent !== null;
      });
      var at = shown.indexOf(document.activeElement);
      var next = null;
      if (step && at !== -1) next = shown[(at + step + shown.length) % shown.length];
      else if (e.key === 'Home') next = shown[0];
      else if (e.key === 'End') next = shown[shown.length - 1];
      if (!next) return;
      e.preventDefault();
      selectTab(next.dataset.tab);
      next.focus();
    });
    wide.addEventListener('change', function () {
      selectTab(activeTab);
    });

    $('chatForm').addEventListener('submit', sendChat);
    $('chatInput').addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) sendChat(e);
    });
    $('chatInput').addEventListener('input', function () {
      autosize($('chatInput'));
    });
    $('secretBtn').addEventListener('click', function () {
      openSecretComposer(true);
    });
    $('secretCancel').addEventListener('click', function () {
      openSecretComposer(false);
    });
    $('secretForm').addEventListener('submit', sendSecret);
    $('secretInput').addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) sendSecret(e);
    });

    var canvas = $('board');
    canvas.addEventListener('pointerdown', penDown);
    canvas.addEventListener('pointermove', penMove);
    canvas.addEventListener('pointerup', function (e) {
      penUp(e);
    });
    canvas.addEventListener('pointercancel', function (e) {
      penUp(e);
    });
    $('eraserBtn').addEventListener('click', function () {
      board.eraser = !board.eraser;
      renderTools();
    });
    $('undoBtn').addEventListener('click', function () {
      if (pad) pad.undo.undo();
    });
    $('redoBtn').addEventListener('click', function () {
      if (pad) pad.undo.redo();
    });
    $('clearBtn').addEventListener('click', clearBoard);
    $('saveImgBtn').addEventListener('click', saveImage);
    if (window.ResizeObserver) new ResizeObserver(resizeBoard).observe($('boardWrap'));
    else window.addEventListener('resize', resizeBoard);
    setupTools();

    var area = $('sharedText');
    area.addEventListener('input', onTextInput);
    area.addEventListener('compositionstart', function () {
      composing = true;
    });
    area.addEventListener('compositionend', function () {
      composing = false;
      onTextInput();
      if (remoteWhileComposing && pad) {
        remoteWhileComposing = false;
        textValue = pad.text.toString();
        area.value = textValue;
      }
    });
    $('copyTextBtn').addEventListener('click', function () {
      copyText(area.value, 'Copied');
    });
    $('wrapToggle').addEventListener('change', function () {
      area.classList.toggle('nowrap', !$('wrapToggle').checked);
    });

    document.addEventListener('keydown', onKey);

    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible' && chatVisible()) clearUnread();
    });

    // A link opened while the page is already up (pasted into the address bar).
    window.addEventListener('hashchange', readAddressBar);
  }

  /* Shortcuts inside the pad. Typing in a field is never intercepted. */
  function onKey(e) {
    if (!pad || $('pad').hidden || e.defaultPrevented || e.isComposing) return;
    if (e.key === 'Escape') {
      if (!$('secretForm').hidden) {
        openSecretComposer(false);
        $('chatInput').focus();
      } else if (!$('verify').hidden) {
        toggleVerify(false);
        $('codeBtn').focus();
      }
      return;
    }
    var target = e.target;
    if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
    if ($('sketchPane').hidden) return;
    var key = (e.key || '').toLowerCase();
    var mod = e.metaKey || e.ctrlKey;
    if (mod && !e.altKey && (key === 'z' || key === 'y')) {
      e.preventDefault();
      if (key === 'y' || e.shiftKey) pad.undo.redo();
      else pad.undo.undo();
    } else if (!mod && !e.altKey && key === 'e') {
      board.eraser = !board.eraser;
      renderTools();
    }
  }

  /* Pick up an invite link, then wipe it from the address bar and history. */
  function readAddressBar() {
    var invite = parseInvite(location.hash);
    if (!invite) return false;
    history.replaceState(null, '', location.pathname + location.search);
    var current = readJson(sessionStorage, CURRENT_KEY, null);
    if (pad && pad.current.secret === invite.secret) return true;
    if (current && current.secret === invite.secret) {
      enterPad(current);
      return true;
    }
    offerJoin(invite);
    return true;
  }

  function boot() {
    // _headers forbids framing, but GitHub Pages ignores that file, so refuse
    // here too: a page inside someone else's frame could be overlaid.
    if (window.top !== window.self) {
      ended('Open Farpad in its own tab', 'This page does not work inside another website.');
      return;
    }
    if (!window.crypto || !window.crypto.subtle) {
      ended('This page needs a secure connection', 'Open it over https:// so your browser can do the encryption.');
      return;
    }
    wire();
    if (readAddressBar()) return;
    var current = readJson(sessionStorage, CURRENT_KEY, null);
    if (current && C.isSecret(current.secret)) {
      enterPad(current);
      return;
    }
    openHome();
  }

  boot();
})();
