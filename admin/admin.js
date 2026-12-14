/* YWAM San Francisco · site admin
   Content lives in /content/*.json in the GitHub repo; saving it rebuilds the site.

   Two ways to run, chosen by <meta name="admin-service"> in index.html:
   1. Service mode (the meta has the service's address). Everyone signs in with email + password to the
      YWAM SF admin service (a Cloudflare Worker, see /service). The service holds the only GitHub key and
      enforces the three levels: administrators and editors publish, contributors submit changes for
      approval. Invites and "Forgot password?" work by email. Comments, approvals, people and history
      are managed here.
   2. Key mode (the meta is empty; the original setup). Each editor unlocks the site's GitHub key with
      their own password (AES-256-GCM, PBKDF2-SHA256 600,000 rounds, copies in admin/keys.json). Everyone
      can publish everything.

   Everything shown on screen is built with textContent / DOM APIs, never innerHTML with editable values,
   and the page's CSP blocks any other script or connection. */
(function () {
  'use strict';
  if (window.top !== window.self) { document.body.textContent = ''; return; }   // no framing

  var REPO = 'lilbirdlifecoaching/ywamsf-dts', BRANCH = 'main', API = 'https://api.github.com';
  var KEYS_PATH = 'admin/keys.json', ITER = 600000, IDLE_MS = 30 * 60 * 1000, MIN_PW = 14;
  var SITE = (location.origin && /^https:/.test(location.origin) ? location.origin : 'https://ywamembers.org') + '/';   // works on the test domain and the real one
  var SERVICE = ((document.querySelector('meta[name="admin-service"]') || {}).content || '').replace(/\/+$/, '');
  var LS = { get: function (k) { try { return localStorage.getItem('ywamadmin.' + k); } catch (e) { return null; } }, set: function (k, v) { try { localStorage.setItem('ywamadmin.' + k, v); } catch (e) {} } };
  var SS = { get: function (k) { try { return sessionStorage.getItem('ywamadmin.' + k); } catch (e) { return null; } }, set: function (k, v) { try { if (v == null) sessionStorage.removeItem('ywamadmin.' + k); else sessionStorage.setItem('ywamadmin.' + k, v); } catch (e) {} } };

  /* ------------------------------------------------------------------ tiny DOM helper */
  function h(tag, attrs) {
    var el = document.createElement(tag), kids = [].slice.call(arguments, 2);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      var v = attrs[k];
      if (v == null || v === false) return;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k.slice(0, 2) === 'on') el.addEventListener(k.slice(2), v);
      else if (k === 'value') el.value = v;
      else if (k === 'checked') el.checked = !!v;
      else if (k === 'style') el.style.cssText = v;   // CSSOM, allowed by the CSP
      else el.setAttribute(k, v === true ? '' : v);
    });
    kids.forEach(function add(c) { if (c == null || c === false) return; if (Array.isArray(c)) return c.forEach(add); el.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c); });
    return el;
  }
  var app = document.getElementById('app');
  function mount(node) { app.className = ''; app.textContent = ''; app.appendChild(node); }
  var toastEl;
  function toast(msg, bad) {
    if (!toastEl) { toastEl = h('div', { class: 'toast', role: 'status', 'aria-live': 'polite' }); document.body.appendChild(toastEl); }
    toastEl.textContent = msg; toastEl.className = 'toast on' + (bad ? ' bad' : '');
    clearTimeout(toastEl._t); toastEl._t = setTimeout(function () { toastEl.className = 'toast'; }, bad ? 6500 : 3400);
  }

  /* ------------------------------------------------------------------ base64 + crypto (key mode) */
  function b64(buf) { var s = '', b = new Uint8Array(buf); for (var i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000)); return btoa(s); }
  function unb64(s) { var bin = atob(s), b = new Uint8Array(bin.length); for (var i = 0; i < bin.length; i++) b[i] = bin.charCodeAt(i); return b; }
  function utf8b64(str) { return b64(new TextEncoder().encode(str)); }
  function b64utf8(s) { return new TextDecoder().decode(unb64(s.replace(/\s/g, ''))); }
  var enc = new TextEncoder();
  function norm(name) { return String(name || '').trim().replace(/\s+/g, ' ').toLowerCase(); }
  function deriveKey(pw, salt, iter) {
    return crypto.subtle.importKey('raw', enc.encode(pw), 'PBKDF2', false, ['deriveKey']).then(function (base) {
      return crypto.subtle.deriveKey({ name: 'PBKDF2', salt: salt, iterations: iter, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    });
  }
  function sealToken(token, name, pw) {
    var salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
    return deriveKey(pw, salt, ITER).then(function (key) {
      return crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv, additionalData: enc.encode(norm(name)) }, key, enc.encode(token));
    }).then(function (ct) { return { name: String(name).trim(), iter: ITER, salt: b64(salt), iv: b64(iv), ct: b64(ct), added: new Date().toISOString().slice(0, 10) }; });
  }
  function openToken(u, pw) {
    return deriveKey(pw, unb64(u.salt), u.iter || ITER).then(function (key) {
      return crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(u.iv), additionalData: enc.encode(norm(u.name)) }, key, unb64(u.ct));
    }).then(function (pt) { return new TextDecoder().decode(pt); });
  }

  /* ------------------------------------------------------------------ GitHub API (key mode) */
  var TOKEN = null, ME = null, KEYS = null, KEYS_SHA = null, TOKEN_EXPIRES = null, CAN_ACTIONS = true;
  function gh(method, path, body) {
    return fetch(API + path, {
      method: method, cache: 'no-store', referrerPolicy: 'no-referrer',
      headers: { 'Authorization': 'Bearer ' + TOKEN, 'Accept': 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined
    }).then(function (r) {
      var exp = r.headers.get('github-authentication-token-expiration'); if (exp) TOKEN_EXPIRES = exp;
      if (r.status === 204) return null;
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) { var e = new Error((j && j.message) || ('GitHub error ' + r.status)); e.status = r.status; throw e; }
        return j;
      });
    });
  }
  function readFile(path) { return gh('GET', '/repos/' + REPO + '/contents/' + path + '?ref=' + BRANCH + '&t=' + Date.now()).then(function (j) { return { text: b64utf8(j.content || ''), sha: j.sha }; }); }
  function commitFiles(files, message) {   // one commit containing several files: [{path, text} | {path, base64}]
    var base, tree;
    return gh('GET', '/repos/' + REPO + '/git/ref/heads/' + BRANCH).then(function (ref) {
      base = ref.object.sha; return gh('GET', '/repos/' + REPO + '/git/commits/' + base);
    }).then(function (c) {
      tree = c.tree.sha;
      return Promise.all(files.map(function (f) {
        return gh('POST', '/repos/' + REPO + '/git/blobs', { content: f.base64 != null ? f.base64 : utf8b64(f.text), encoding: 'base64' }).then(function (b) { return { path: f.path, mode: '100644', type: 'blob', sha: b.sha }; });
      }));
    }).then(function (entries) { return gh('POST', '/repos/' + REPO + '/git/trees', { base_tree: tree, tree: entries }); })
      .then(function (t) { return gh('POST', '/repos/' + REPO + '/git/commits', { message: message, tree: t.sha, parents: [base] }); })
      .then(function (c) { return gh('PATCH', '/repos/' + REPO + '/git/refs/heads/' + BRANCH, { sha: c.sha, force: false }).then(function () { return c.sha; }); });
  }
  function currentSha(path) { return gh('GET', '/repos/' + REPO + '/contents/' + path + '?ref=' + BRANCH + '&t=' + Date.now()).then(function (j) { return j.sha; }, function (e) { if (e.status === 404) return null; throw e; }); }
  function loadPublicKeys() { return fetch('keys.json?t=' + Date.now(), { cache: 'no-store' }).then(function (r) { return r.ok ? r.json() : { users: [] }; }).catch(function () { return { users: [] }; }); }
  function saveKeys(newKeys, msg) {
    return currentSha(KEYS_PATH).then(function (sha) {
      return gh('PUT', '/repos/' + REPO + '/contents/' + KEYS_PATH, { message: msg, content: utf8b64(JSON.stringify(newKeys, null, 2) + '\n'), sha: sha || undefined, branch: BRANCH });
    }).then(function (r) { KEYS = newKeys; KEYS_SHA = r.content.sha; });
  }
  function loadKeysFresh() { return readFile(KEYS_PATH).then(function (f) { KEYS = JSON.parse(f.text); KEYS_SHA = f.sha; }, function () {}); }

  /* ------------------------------------------------------------------ admin service (service mode) */
  var STOKEN = null, USER = null, WAITING = {};
  function api(method, path, body) {
    var headers = { 'Content-Type': 'application/json' };
    if (STOKEN) headers.Authorization = 'Bearer ' + STOKEN;
    return fetch(SERVICE + path, { method: method, headers: headers, cache: 'no-store', referrerPolicy: 'no-referrer', body: body ? JSON.stringify(body) : undefined })
      .catch(function () { var e = new Error('Couldn’t reach the admin service. Check your internet connection.'); e.status = 0; throw e; })
      .then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (j) {
          if (!r.ok) {
            var e = new Error(j.error || ('Error ' + r.status)); e.status = r.status; e.data = j;
            if (r.status === 401 && STOKEN && path !== '/auth/logout') { STOKEN = null; SS.set('token', null); DIRTY = false; setTimeout(function () { showLogin(e.message); }, 0); }
            throw e;
          }
          return j;
        });
      });
  }
  function startSession(r) { STOKEN = r.token; SS.set('token', STOKEN); USER = r.user; ME = USER.name; touch(); }

  /* One interface for both modes. */
  var PRACTICE = false;
  var store = {
    read: function (path) {
      if (SERVICE) return api('GET', '/content?path=' + encodeURIComponent(path)).then(function (r) { return { text: r.content, sha: r.sha, pending: r.pending }; });
      return readFile(path);
    },
    save: function (path, text, summary, sha, photos) {
      if (PRACTICE) return new Promise(function (res) { setTimeout(function () { res({ published: canPublishFile(path), practice: true }); }, 700); });
      if (SERVICE) {
        var up = Promise.resolve();
        Object.keys(photos).forEach(function (p) { up = up.then(function () { return api('POST', '/upload', { name: p.replace(/^uploads\//, ''), data: photos[p] }).catch(function (e) { if (e.status !== 409) throw e; }); }); });
        return up.then(function () { return api('PUT', '/content', { path: path, content: text, summary: summary, base_sha: sha }); });
      }
      return currentSha(path).then(function (cur) {
        if (cur && sha && cur !== sha) { var e = new Error('Someone else changed this section while you were editing. Copy anything you need, then reload the section.'); e.conflict = true; throw e; }
        var files = [{ path: path, text: text }].concat(Object.keys(photos).map(function (p) { return { path: 'content/' + p, base64: photos[p] }; }));
        return commitFiles(files, summary + ': updated by ' + ME + ' (site admin)');
      }).then(function (commit) { return { published: true, commit: commit }; });
    },
    history: function (path) {
      if (SERVICE) return api('GET', '/history?path=' + encodeURIComponent(path)).then(function (r) { return r.versions; });
      return gh('GET', '/repos/' + REPO + '/commits?sha=' + BRANCH + '&path=' + encodeURIComponent(path) + '&per_page=30').then(function (list) { return list.map(function (c) { return { sha: c.sha, message: c.commit.message.split('\n')[0], who: c.commit.author.name, date: c.commit.author.date }; }); });
    },
    version: function (path, sha) {
      if (SERVICE) return api('GET', '/history?path=' + encodeURIComponent(path) + '&sha=' + sha).then(function (r) { return r.content; });
      return gh('GET', '/repos/' + REPO + '/contents/' + path + '?ref=' + sha).then(function (j) { return b64utf8(j.content || ''); });
    },
    restore: function (path, sha, label) {
      if (PRACTICE) return Promise.resolve();
      if (SERVICE) return api('POST', '/history/restore', { path: path, sha: sha });
      return store.version(path, sha).then(function (text) { return commitFiles([{ path: path, text: text }], label + ': restored an earlier version by ' + ME + ' (site admin)'); });
    },
    recent: function () {
      if (SERVICE) return Promise.resolve(null);
      return gh('GET', '/repos/' + REPO + '/commits?sha=' + BRANCH + '&path=content&per_page=10');
    }
  };
  function ROLE() { return SERVICE ? (USER && USER.role) : 'admin'; }
  function ROLE_LABEL() { return SERVICE ? (USER && USER.roleName) : 'Editor'; }
  function isReviewer() { return SERVICE && USER && USER.role !== 'contributor'; }
  // Editors publish (and approve) the day-to-day sections: blog, dates, events, volunteer shifts, Ellis Room week, announcement bar,
  // Instagram, resources. Approved site copy and design wait for an administrator. Same rule as the service (EDITOR_FILES there).
  var EDITOR_FILES = ['dts.json', 'events.json', 'shifts.json', 'ellis_week.json', 'banner.json', 'instagram.json', 'resources.json'];
  function canPublishFile(file) { file = String(file || '').replace(/^content\//, ''); if (!SERVICE) return true; var r = ROLE(); if (r === 'admin') return true; return r === 'editor' && (/^blog\//.test(file) || EDITOR_FILES.indexOf(file) >= 0); }

  /* ------------------------------------------------------------------ session */
  var idleT;
  function touch() { clearTimeout(idleT); if (TOKEN || STOKEN) idleT = setTimeout(function () { logout('You were signed out after 30 minutes without activity.'); }, IDLE_MS); }
  ['click', 'keydown', 'pointermove', 'scroll'].forEach(function (ev) { document.addEventListener(ev, touch, { passive: true }); });
  function logout(msg) {
    if (SERVICE && STOKEN) api('POST', '/auth/logout').catch(function () {});
    TOKEN = null; STOKEN = null; SS.set('token', null); USER = null; ME = null; DIRTY = false; PRACTICE = false; clearTimeout(idleT); showLogin(msg);
  }
  window.addEventListener('beforeunload', function (e) { if (DIRTY && !PRACTICE) { e.preventDefault(); e.returnValue = ''; } });

  /* ------------------------------------------------------------------ sign-in screens */
  function gate(cardKids, wide) { return h('div', { class: 'gate' }, h('div', { class: 'gate-card' + (wide ? ' wide' : '') }, h('div', { class: 'gate-mark', text: 'YWAM SAN FRANCISCO' }), cardKids)); }
  function field(label, input, hint) { return h('label', { class: 'fld' }, h('span', { text: label }), input, hint ? h('small', { text: hint }) : null); }
  function pwCheck(pw, name, min) {
    min = min || MIN_PW;
    if (pw.length < min) return 'Use at least ' + min + ' characters. A short sentence or four random words works well.';
    if (norm(name) && norm(pw).indexOf(norm(name)) >= 0) return 'Please don’t include your name in the password.';
    if (/^(.)\1+$/.test(pw) || /^(password|ywam|letmein|1234)/i.test(pw)) return 'That password is too easy to guess.';
    return '';
  }
  function busy(btn, on, label) { btn.disabled = on; if (label) btn.textContent = label; }

  // The team's own visits to the website shouldn't count as visitors: opening the admin marks this browser, and the site's
  // pages then skip Google Analytics and Cloudflare (src7/build.py ANALYTICS). Same site, so the mark is shared.
  try { localStorage.setItem('ywamsf.staff', '1'); } catch (e) {}
  function boot() {
    if (!window.crypto || !crypto.subtle) { mount(gate([h('h1', { text: 'Secure connection needed' }), h('p', { text: 'Open this page over https (ywamsanfrancisco.org/admin/) in an up-to-date browser.' })])); return; }
    if (!SERVICE) { loadPublicKeys().then(function (k) { KEYS = k && Array.isArray(k.users) ? k : { version: 1, users: [] }; if (KEYS.users.length) showLogin(); else showSetup(); }); return; }
    var m = /^#(invite|reset)=([A-Za-z0-9_-]{20,})$/.exec(location.hash);
    if (m) { history.replaceState(null, '', location.pathname); return m[1] === 'invite' ? showInvite(m[2]) : showReset(m[2]); }
    var saved = SS.get('token');
    if (saved) { STOKEN = saved; return api('GET', '/me').then(function (r) { USER = r.user; ME = USER.name; WAITING = r.waiting || {}; touch(); showApp('overview'); }).catch(function () { STOKEN = null; SS.set('token', null); boot(); }); }
    api('GET', '/health').then(function (r) { if (r.setup) showServiceSetup(); else showLogin(); }).catch(function (e) { mount(gate([h('h1', { text: 'Can’t reach the admin' }), h('p', { text: e.message + ' If this keeps happening, tell the site manager.' }), h('button', { class: 'btn', type: 'button', text: 'Try again', onclick: boot })])); });
  }

  function showLogin(msg) {
    if (SERVICE) return showServiceLogin(msg);
    var name = h('input', { autocomplete: 'username', required: true, autocapitalize: 'words' });
    var pw = h('input', { type: 'password', autocomplete: 'current-password', required: true });
    var err = h('p', { class: 'err', role: 'alert', text: msg || '' });
    var btn = h('button', { class: 'btn', type: 'submit', text: 'Log in' });
    var form = h('form', { onsubmit: function (e) {
      e.preventDefault(); err.textContent = '';
      var u = KEYS.users.filter(function (x) { return norm(x.name) === norm(name.value); })[0];
      busy(btn, true, 'Checking…');
      var fail = function () { busy(btn, false, 'Log in'); err.textContent = 'That name and password don’t match.'; pw.value = ''; pw.focus(); };
      if (!u) { setTimeout(fail, 900); return; }
      openToken(u, pw.value).then(function (tok) {
        TOKEN = tok; ME = u.name; pw.value = '';
        return gh('GET', '/repos/' + REPO).then(function () { touch(); showApp('overview'); });
      }, fail).catch(function (e) {
        TOKEN = null; busy(btn, false, 'Log in');
        err.textContent = (e.status === 401 || e.status === 403) ? 'The site’s GitHub key has expired or been revoked. Ask whoever set up the admin to replace it.' : 'Couldn’t reach GitHub: ' + e.message;
      });
    } }, field('Your name', name), field('Password', pw), err, btn);
    mount(gate([h('span', { class: 'kick', text: 'Site admin' }), h('h1', { text: 'Welcome back.' }), h('p', { text: 'Log in to update staff, DTS dates, shifts, events and more.' }), form,
      h('p', { class: 'gate-foot', text: 'Forgotten your password? Ask another editor to remove you and add you again.' })]));
    name.focus();
  }
  function showServiceLogin(msg) {
    var email = h('input', { type: 'email', autocomplete: 'username', required: true, autocapitalize: 'off', spellcheck: 'false' });
    var pw = h('input', { type: 'password', autocomplete: 'current-password', required: true });
    var err = h('p', { class: 'err', role: 'alert', text: msg || '' });
    var btn = h('button', { class: 'btn', type: 'submit', text: 'Sign in' });
    var form = h('form', { onsubmit: function (e) {
      e.preventDefault(); err.textContent = ''; busy(btn, true, 'Signing in…');
      api('POST', '/auth/login', { email: email.value, password: pw.value }).then(function (r) { pw.value = ''; startSession(r); return api('GET', '/me'); })
        .then(function (r) { WAITING = r.waiting || {}; showApp('overview'); })
        .catch(function (e) { busy(btn, false, 'Sign in'); err.textContent = e.message; pw.value = ''; pw.focus(); });
    } }, field('Email', email), field('Password', pw), err, btn);
    mount(gate([h('span', { class: 'kick', text: 'Site admin' }), h('h1', { text: 'Welcome back.' }), h('p', { text: 'Sign in to update the YWAM San Francisco website.' }), form,
      h('p', { class: 'gate-foot' }, h('button', { class: 'link', type: 'button', text: 'Forgot password?', onclick: function () { showForgot(email.value); } }))]));
    email.focus();
  }
  function showForgot(prefill) {
    var email = h('input', { type: 'email', autocomplete: 'username', required: true, value: prefill || '' });
    var err = h('p', { class: 'err', role: 'alert' }), btn = h('button', { class: 'btn', type: 'submit', text: 'Email me a reset link' });
    var body = h('div', null, h('form', { onsubmit: function (e) {
      e.preventDefault(); err.textContent = ''; busy(btn, true, 'Sending…');
      api('POST', '/auth/forgot', { email: email.value }).then(function () {
        body.textContent = ''; body.appendChild(h('p', { class: 'okmsg', text: 'Check your email.' })); body.appendChild(h('p', { text: 'If ' + email.value + ' has access, an email called “Reset your YWAM SF admin password” is on its way (or, if you never finished setting up, “Your YWAM SF admin invitation”). Its link works for 2 hours, and only the newest email’s link works. Check your spam folder too.' }));
      }).catch(function (e) { busy(btn, false, 'Email me a reset link'); err.textContent = e.message; });
    } }, field('Your email', email), err, btn));
    mount(gate([h('span', { class: 'kick', text: 'Forgot password' }), h('h1', { text: 'Reset your password.' }), h('p', { text: 'We’ll email you a link to choose a new one.' }), body,
      h('p', { class: 'gate-foot' }, h('button', { class: 'link', type: 'button', text: '← Back to sign in', onclick: function () { showLogin(); } }))]));
    email.focus();
  }
  function newPasswordForm(intro, btnText, submit, withName) {
    var name = withName ? h('input', { autocomplete: 'name', value: withName }) : null;
    var pw = h('input', { type: 'password', autocomplete: 'new-password', required: true }), pw2 = h('input', { type: 'password', autocomplete: 'new-password', required: true });
    var err = h('p', { class: 'err', role: 'alert' }), btn = h('button', { class: 'btn', type: 'submit', text: btnText });
    return h('form', { onsubmit: function (e) {
      e.preventDefault(); err.textContent = '';
      var bad = pwCheck(pw.value, name ? name.value : '', 10); if (bad) { err.textContent = bad; return; }
      if (pw.value !== pw2.value) { err.textContent = 'The two passwords don’t match.'; return; }
      busy(btn, true, 'Saving…');
      submit(pw.value, name ? name.value : '').catch(function (e) { busy(btn, false, btnText); err.textContent = e.message; });
    } }, intro, name ? field('Your name', name, 'Shown on every change you make.') : null, field('New password', pw, 'At least 10 characters. Don’t include your name, and don’t start it with “ywam”, “password”, “letmein” or “1234”. A short sentence or four random words works well.'), field('New password again', pw2), err, btn);
  }
  function afterSignIn(r, msg) { startSession(r); return api('GET', '/me').then(function (m) { WAITING = m.waiting || {}; showApp('overview'); toast(msg); }); }
  function showReset(token) {
    // Check the link first, so nobody types a new password twice only to hear the link has expired.
    mount(gate([h('p', { class: 'loading', text: 'Checking your link…' })]));
    api('POST', '/auth/reset-info', { token: token }).catch(function (e) {
      if (e.status === 404 || e.status === 0) return {};   // service not updated yet, or offline: just show the form
      throw e;
    }).then(function (inf) {
      var first = String(inf.name || '').split(' ')[0];
      var left = inf.minutesLeft >= 60 ? 'about ' + Math.round(inf.minutesLeft / 60) + (Math.round(inf.minutesLeft / 60) === 1 ? ' hour' : ' hours') : inf.minutesLeft + (inf.minutesLeft === 1 ? ' minute' : ' minutes');
      mount(gate([h('span', { class: 'kick', text: 'New password' }), h('h1', { text: 'Choose a new password' + (first ? ', ' + first : '') + '.' }),
        inf.minutesLeft ? h('p', { text: 'This link works for ' + left + ' more.' }) : null,
        newPasswordForm(null, 'Save and sign in', function (pw) { return api('POST', '/auth/reset', { token: token, password: pw }).then(function (r) { return afterSignIn(r, 'Password changed. You’re signed in.'); }); })]));
    }).catch(function (e) {
      mount(gate([h('span', { class: 'kick', text: 'New password' }), h('h1', { text: 'This link doesn’t work' }),
        h('p', { text: e.message }),
        h('p', { text: 'Reset links work for 2 hours, and only the newest one works: asking again turns off the earlier links.' }),
        h('button', { class: 'btn', type: 'button', text: 'Email me a new link', onclick: function () { showForgot(''); } }),
        h('p', { class: 'gate-foot' }, h('button', { class: 'link', type: 'button', text: '← Back to sign in', onclick: function () { showLogin(); } }))]));
    });
  }
  function showInvite(token) {
    mount(gate([h('p', { class: 'loading', text: 'Checking your invitation…' })]));
    api('POST', '/auth/invite-info', { token: token }).then(function (inf) {
      mount(gate([h('span', { class: 'kick', text: 'Welcome' }), h('h1', { text: 'Set up your account.' }),
        h('p', { text: 'You’ve been given ' + inf.roleName + ' access to the YWAM San Francisco website, as ' + inf.email + '. Choose a password to finish.' }),
        newPasswordForm(null, 'Create my account', function (pw, name) { return api('POST', '/auth/accept', { token: token, password: pw, name: name }).then(function (r) { return afterSignIn(r, 'Welcome, ' + r.user.name.split(' ')[0] + '!'); }); }, inf.name)]));
    }).catch(function (e) { mount(gate([h('h1', { text: 'This link doesn’t work' }), h('p', { text: e.message }), h('button', { class: 'btn', type: 'button', text: 'Go to sign in', onclick: function () { showLogin(); } })])); });
  }
  function showServiceSetup() {
    var key = h('input', { type: 'password', autocomplete: 'off', spellcheck: 'false' }), name = h('input', { autocomplete: 'name' }), email = h('input', { type: 'email', autocomplete: 'username' });
    var form = newPasswordForm(h('div', null, field('Setup key', key, 'The SETUP_KEY you saved on Cloudflare.'), field('Your email', email)), 'Finish setup', function (pw, nm) {
      return api('POST', '/setup', { setup_key: key.value, email: email.value, name: nm, password: pw }).then(function (r) { key.value = ''; return afterSignIn(r, 'Setup complete. Welcome, ' + r.user.name.split(' ')[0] + '.'); });
    }, ' ');
    mount(gate([h('span', { class: 'kick', text: 'First-time setup' }), h('h1', { text: 'Create the first administrator.' }), h('p', { text: 'This is a one-time step. After this, invite everyone else from People.' }), form]));
  }
  function showSetup() {   // key mode
    var tok = h('input', { type: 'password', autocomplete: 'off', spellcheck: 'false', placeholder: 'github_pat_…' });
    var name = h('input', { autocomplete: 'name' }), pw = h('input', { type: 'password', autocomplete: 'new-password' }), pw2 = h('input', { type: 'password', autocomplete: 'new-password' });
    var err = h('p', { class: 'err', role: 'alert' }), btn = h('button', { class: 'btn', type: 'submit', text: 'Finish setup' });
    var form = h('form', { onsubmit: function (e) {
      e.preventDefault(); err.textContent = '';
      var t = tok.value.trim();
      if (!/^(github_pat_|ghp_)[A-Za-z0-9_]{20,}$/.test(t)) { err.textContent = 'That doesn’t look like a GitHub token. It should start with github_pat_.'; return; }
      if (!name.value.trim()) { err.textContent = 'Add your name.'; return; }
      var bad = pwCheck(pw.value, name.value); if (bad) { err.textContent = bad; return; }
      if (pw.value !== pw2.value) { err.textContent = 'The two passwords don’t match.'; return; }
      busy(btn, true, 'Encrypting and saving…'); TOKEN = t;
      gh('GET', '/repos/' + REPO + '/contents/content/settings.json?ref=' + BRANCH).then(function () { return sealToken(t, name.value, pw.value); })
        .then(function (u) { return saveKeys({ version: 1, repo: REPO, users: [u] }, 'Admin setup: add editor ' + u.name); })
        .then(function () { ME = name.value.trim(); tok.value = ''; pw.value = ''; pw2.value = ''; touch(); showApp('overview'); toast('Setup complete. Welcome, ' + ME + '.'); })
        .catch(function (e) { TOKEN = null; busy(btn, false, 'Finish setup'); err.textContent = (e.status === 401) ? 'GitHub didn’t accept that token.' : (e.status === 403 || e.status === 404) ? 'That token can’t write to the site. Check it has Contents: Read and write on ' + REPO + '.' : 'Something went wrong: ' + e.message; });
    } },
      field('GitHub token', tok, 'Used once to set things up. It’s stored only in encrypted form.'), field('Your name', name, 'Shown on every change you make.'),
      field('Choose a password', pw, 'At least ' + MIN_PW + ' characters. A short sentence or four random words works well.'), field('Password again', pw2), err, btn);
    mount(gate([h('span', { class: 'kick', text: 'First-time setup' }), h('h1', { text: 'Set up the site admin.' }),
      h('p', { text: 'This is a one-time step for whoever looks after the site. You’ll create a GitHub key that can only edit this one website, then lock it with your password.' }),
      h('ol', null,
        h('li', null, 'On GitHub, open Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token.'),
        h('li', null, 'Resource owner: ', h('code', { text: REPO.split('/')[0] }), '. Repository access: Only select repositories → ', h('code', { text: REPO.split('/')[1] }), '.'),
        h('li', null, 'Permissions: Contents → Read and write. Optionally Actions → Read-only, so the admin can show when changes are live.'),
        h('li', null, 'Set an expiry (up to a year), generate it, and paste it below.')),
      form], true));
  }

  /* ------------------------------------------------------------------ content schemas */
  var DAYS = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'];
  var CATS = [['room', 'Ellis Room'], ['word', 'Church & Bible study'], ['care', 'Showers, haircuts & care'], ['food', 'Food'], ['out', 'Street & SRO outreach']];
  var COLOURS = ['#C99634', '#465361', '#8A5A3C', '#9A1E14', '#2E7D6B', '#95A7AD', '#6E9CBF', '#26313B'];
  var F = {
    text: function (k, l, o) { return Object.assign({ k: k, l: l, t: 'text' }, o); },
    area: function (k, l, o) { return Object.assign({ k: k, l: l, t: 'area', full: true }, o); },
    photo: function (k, l, o) { return Object.assign({ k: k, l: l || 'Photo', t: 'photo', full: true }, o); }
  };
  // Announcement scheduling (banner.json items): times in San Francisco, parts of the day as on the site (src7/build.py ANN_FROM/ANN_TO)
  var ANN_FROM = { '': '00:00', morning: '06:00', afternoon: '12:00', evening: '17:00' }, ANN_TO = { morning: '12:00', afternoon: '17:00', evening: '24:00', '': '24:00' };
  var ANN_PART = { '': 'midnight', morning: 'morning', afternoon: 'afternoon', evening: 'evening' };
  function annRange(x) {
    var a = x.from_date ? x.from_date + 'T' + (ANN_FROM[x.from_part || ''] || '00:00') : '';
    var b = '';
    if (x.to_date) { var hm = ANN_TO[x.to_part || 'evening'] || '24:00'; if (hm === '24:00') { var d = new Date(x.to_date + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + 1); b = d.toISOString().slice(0, 10) + 'T00:00'; } else b = x.to_date + 'T' + hm; }
    return [a, b];
  }
  function annWhen(x) {
    if (x.off) return 'Paused';
    var r = annRange(x), now = todaySF() + 'T' + new Date().toLocaleTimeString('en-GB', { timeZone: 'America/Los_Angeles', hour: '2-digit', minute: '2-digit' });
    var from = x.from_date ? fmtDate(x.from_date) + ', ' + (ANN_PART[x.from_part || ''] || '') : 'now';
    var to = x.to_date ? fmtDate(x.to_date) + ' (' + { morning: 'end of morning', afternoon: 'end of afternoon', evening: 'end of day' }[x.to_part || 'evening'] + ')' : 'until removed';
    var state = r[1] && r[1] <= now ? 'Ended · ' : (!r[0] || r[0] <= now) ? 'Showing now · ' : 'Scheduled · ';
    return state + 'from ' + from + ' to ' + to;
  }
  function annOverlaps(d) {
    var errs = [], items = (d.items || []).filter(function (x) { return !x.off && plainText(x.text); }).map(function (x) { return Object.assign({}, x, { text: plainText(x.text) }); });
    items.forEach(function (x) { var r = annRange(x); if (r[0] && r[1] && r[1] <= r[0]) errs.push('“' + x.text.slice(0, 40) + '” ends before it starts.'); });
    for (var i = 0; i < items.length; i++) for (var j = i + 1; j < items.length; j++) {
      var a = annRange(items[i]), b = annRange(items[j]);
      var aS = a[0] || '0000', aE = a[1] || '9999', bS = b[0] || '0000', bE = b[1] || '9999';
      if (aS < bE && bS < aE) errs.push('“' + items[i].text.slice(0, 40) + '” and “' + items[j].text.slice(0, 40) + '” are scheduled at the same time. Only one announcement can show at a time: change the dates or the part of the day, or pause one.');
    }
    return errs;
  }

  // DTS dates drive "Next DTS" everywhere on the site (home, DTS page, apply, chat, search results). A school whose first day
  // is already past counts as running, so the site keeps saying "new dates coming soon": catch typos in the year.
  function dtsDays(x) { var a = pd(x.start), b = pd(x.end); return a && b ? Math.round((Date.UTC(b.y, b.m - 1, b.d) - Date.UTC(a.y, a.m - 1, a.d)) / 864e5) : null; }
  function dtsCheck(d) {
    var errs = [];
    (d.schools || []).forEach(function (x) { var n = dtsDays(x); if (n != null && n > 270) errs.push('“' + (x.name || 'DTS') + '” runs ' + Math.round(n / 30) + ' months (' + fmtDate(x.start) + ' to ' + fmtDate(x.end) + '). A DTS is about 5 months: check the years.'); });
    return errs;
  }
  function dtsWarn(d) {
    var today = todaySF(), w = [];
    (d.schools || []).forEach(function (x) { if (x.start && x.start <= today && x.end && x.end >= today) w.push('“' + (x.name || 'DTS') + '” starts on ' + fmtDate(x.start) + ', which is today or in the past. The site will show it as already running and keep saying new dates are coming soon.'); });
    return w;
  }

  var SECTIONS = [
    { id: 'overview', grp: '', title: 'Overview' },
    { id: 'dts', grp: 'DTS', file: 'dts.json', title: 'DTS schools', page: 'dts/', check: dtsCheck, warn: dtsWarn,
      intro: 'Add each school once. The site always features the next school to start, everywhere it mentions DTS dates or cost: the cable car on the home page, the DTS page, the departures board and countdown, the check-in quiz and the Pay page. When a school starts, the next one takes over automatically overnight.',
      fields: [
        { k: 'schools', l: 'Schools', t: 'list', add: 'Add a school', title: function (x) { return x.start ? fmtRange(x.start, x.end) : 'New school'; }, sub: function (x) { var t = todaySF(), st = !x.start || !x.end ? '' : x.end < t ? ' · Ended (hidden on the site)' : x.start <= t ? ' · In session (not shown as the next DTS)' : ' · Shown as an upcoming DTS'; return (x.name || 'Discipleship Training School') + (x.status ? ' · ' + x.status : '') + st; },
          blank: { name: 'Discipleship Training School', start: '', end: '', start_time: '09:00', cost: 8000, spots: '', status: 'Applications open', apply_url: '' },
          fields: [F.text('name', 'School name'), { k: 'start', l: 'First day', t: 'date', req: true }, { k: 'end', l: 'Last day', t: 'date', req: true }, { k: 't', l: '', t: 'none' },
            { k: 'start_time', l: 'Start time (for the countdown)', t: 'time' }, { k: 'cost', l: 'Cost (USD)', t: 'number' },
            { k: 'spots', l: 'Spots available', t: 'number', hint: 'Shown as “15 spots” on the DTS page and “15 LEFT” on the departures board. Update it as places fill. Leave blank to hide.' },
            { k: 'status', l: 'Status on the board', t: 'select', opts: ['Applications open', 'Now boarding', 'Almost full', 'Full', 'Waitlist'] },
            { k: 'apply_url', l: 'Application link (optional)', t: 'url', hint: 'Leave blank to use the main DTS application link from Settings.', full: true }] },
        F.area('cost_note', 'Small print under the cost')] },
    { id: 'testimonials', grp: 'DTS', file: 'testimonials.json', title: 'Testimonials', page: 'dts/',
      intro: 'Student stories on the DTS page. Until you add some, three marked placeholders are shown.',
      fields: [{ k: 'testimonials', l: 'Testimonials', t: 'list', add: 'Add a testimonial', title: function (x) { return x.name || 'New testimonial'; }, sub: function (x) { return x.detail || ''; }, blank: { quote: '', name: '', detail: '' }, fields: [F.area('quote', 'Quote', { req: true }), F.text('name', 'Name'), F.text('detail', 'Detail', { hint: 'e.g. DTS 2024' })] }] },
    { id: 'faq', grp: 'DTS', file: 'faq.json', title: 'DTS FAQ', page: 'dts/#cost',
      fields: [{ k: 'questions', l: 'Questions', t: 'list', add: 'Add a question', title: function (x) { return x.question || 'New question'; }, blank: { question: '', answer: '' }, fields: [F.text('question', 'Question', { req: true, full: true }), F.area('answer', 'Answer')] },
        F.area('parents_intro', 'For parents: intro'),
        { k: 'parents', l: 'For parents: questions', t: 'list', add: 'Add a question', title: function (x) { return x.question || 'New question'; }, blank: { question: '', answer: '' }, fields: [F.text('question', 'Question', { req: true, full: true }), F.area('answer', 'Answer')] }] },
    { id: 'dts_life', grp: 'DTS', file: 'dts_life.json', title: 'What it’s like', page: 'dts/#life',
      intro: 'The “What it’s like” cards on the DTS page: the city, the building, where students live, eat and learn.',
      fields: [F.area('intro', 'Intro'), { k: 'places', l: 'Cards', t: 'list', add: 'Add a card', title: function (x) { return x.title || 'New card'; }, blank: { title: '', text: '', photo: '' }, fields: [F.text('title', 'Title', { req: true }), F.area('text', 'Text'), F.photo('photo', 'Photo', { hint: 'Landscape works best. It’s cropped to 4:3.' })] }] },
    { id: 'staff', grp: 'People', file: 'staff.json', title: 'Staff', page: 'about/people/',
      intro: 'Leadership appears first with a large photo. Everyone else is grouped by team; give someone a role (for example “Area director”) and it shows under their name. Without a photo, initials are shown.',
      fields: [
        { k: 'directors', l: 'Leadership', t: 'list', dnd: 'staff', dndLabel: function () { return 'Leadership'; }, add: 'Add a leader', blank: { name: '', role: '', photo: '' }, fields: [F.text('name', 'Name', { req: true }), F.text('role', 'Role'), F.photo('photo', 'Photo', { hint: 'A portrait works best. It’s cropped to 4:5.' })] },
        { k: 'teams', l: 'Teams', t: 'list', drag: true, add: 'Add a team', blank: { name: '', members: [] }, sub: function (x) { return (x.members || []).length + ' people'; },
          fields: [F.text('name', 'Team name', { req: true, full: true }), { k: 'members', l: 'People on this team', t: 'list', dnd: 'staff', dndLabel: function (team) { return 'Team: ' + (team.name || 'unnamed team'); }, add: 'Add a person', blank: { name: '', role: '', photo: '' }, fields: [F.text('name', 'Name', { req: true }), F.text('role', 'Role (optional)', { hint: 'For example “Area director”. Shown under their name.' }), F.photo('photo', 'Photo', { hint: 'Shown as a small circle, so a head-and-shoulders shot is best.' })] }] }] },
    { id: 'board', grp: 'People', file: 'board.json', title: 'Board', page: 'about/people/#board',
      fields: [{ k: 'members', l: 'Board members', t: 'list', add: 'Add a board member', blank: { name: '', role: '', photo: '', bio: '' }, fields: [F.text('name', 'Name', { req: true }), F.text('role', 'Role'), F.photo('photo'), F.area('bio', 'Short bio')] }] },
    { id: 'shifts', grp: 'Serve', file: 'shifts.json', title: 'Volunteer shifts', page: 'volunteer/',
      intro: 'These fill the departures board and the “Pick a shift” carousel on Come Volunteer. Days you tick light up as “Today” on those days.',
      fields: [{ k: 'shifts', l: 'Shifts', t: 'list', add: 'Add a shift', sub: function (x) { return [x.when, x.time].filter(Boolean).join(' · '); },
        blank: { title: '', when: '', time: '', days: [], every: 'every', photo: '', description: '', tags: [], colour: '#465361' },
        fields: [F.text('title', 'Shift name', { req: true }), F.text('when', 'When (shown on the board)', { hint: 'e.g. Thursdays, or Mon, Tue, Wed & Fri' }), F.text('time', 'Time', { hint: 'e.g. 1–4 pm' }),
          { k: 'every', l: 'How often', t: 'select', opts: [['every', 'Every week'], ['2nd & 4th', '2nd & 4th week of the month']] },
          { k: 'days', l: 'Days it runs', t: 'days', full: true }, F.area('description', 'What volunteers do'), { k: 'tags', l: 'Details shown as tags', t: 'tags', full: true, hint: 'Press Enter after each one, e.g. 18+ or Teams welcome.' },
          { k: 'signup_url', l: 'Sign-up link', t: 'url', full: true, hint: 'The Calendly (or other) page where people sign up. Leave empty and the Sign up button emails volunteer@ instead.' },
          { k: 'colour', l: 'Card colour', t: 'colour', full: true }, F.photo('photo')] }] },
    { id: 'ministries', grp: 'Serve', file: 'ministries.json', title: 'Ministries', page: '#',
      intro: 'The “Neighborhood engagement” reel on the home page.',
      fields: [{ k: 'ministries', l: 'Ministries', t: 'list', add: 'Add a ministry', sub: function (x) { return x.when || ''; }, blank: { title: '', when: '', description: '', photo: '' }, fields: [F.text('title', 'Name', { req: true }), F.text('when', 'When', { hint: 'e.g. Thursdays or Friday nights' }), F.area('description', 'One-line description'), F.photo('photo')] }] },
    { id: 'ellis', grp: 'Serve', file: 'ellis_week.json', title: 'Ellis Room week', page: 'ellis-room/',
      intro: 'The weekly calendar on the Ellis Room page. It highlights today and anything happening right now, in San Francisco time.',
      fields: [{ k: 'entries', l: 'Weekly programs', t: 'list', add: 'Add a program', sort: true, title: function (x) { return (x.day || '?') + ' · ' + (x.title || 'New program'); }, sub: function (x) { return x.label || ''; },
        blank: { day: 'Mon', category: 'room', title: '', label: '', start: '10:00', end: '11:00', every: 'every' },
        fields: [{ k: 'day', l: 'Day', t: 'select', opts: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] }, F.text('title', 'Program', { req: true }), { k: 'category', l: 'Type (sets the colour)', t: 'select', opts: CATS },
          { k: 'start', l: 'Starts', t: 'time' }, { k: 'end', l: 'Ends', t: 'time' }, F.text('label', 'Time as shown', { hint: 'e.g. 1:30–4 pm' }), { k: 'every', l: 'How often', t: 'select', opts: [['every', 'Every week'], ['2nd & 4th', '2nd & 4th week only']] }] }] },
    { id: 'blog', grp: 'News', title: 'Blog posts', page: 'blog/' },
    { id: 'events', grp: 'News', file: 'events.json', title: 'Events', page: 'about/news/',
      intro: 'Gatherings on News & Events. Give an event a date and it disappears from the site the day after.',
      fields: [{ k: 'events', l: 'Events', t: 'list', add: 'Add an event', sub: function (x) { return x.date ? 'On ' + fmtDate(x.date) : [x.when, x.when_detail].filter(Boolean).join(' '); }, blank: { title: '', when: '', when_detail: '', date: '', description: '' },
        fields: [F.text('title', 'Event', { req: true }), { k: 'date', l: 'Date (for one-off events)', t: 'date', hint: 'Leave blank for regular events.' }, F.text('when', 'Big label', { hint: 'e.g. Mon, or leave blank to use the date' }), F.text('when_detail', 'Small label', { hint: 'e.g. 5–9 pm' }), F.area('description', 'Description')] }] },
    { id: 'instagram', grp: 'News', file: 'instagram.json', title: 'Instagram cards', page: '#',
      intro: 'The Instagram carousel on the home page. Save a photo from a post, upload it here, and paste the post’s link.',
      fields: [{ k: 'posts', l: 'Posts', t: 'list', add: 'Add a post', title: function (x) { return x.caption || 'New post'; }, blank: { photo: '', caption: '', url: '' }, fields: [F.photo('photo', 'Photo', { req: true }), F.text('caption', 'Short caption', { full: true }), { k: 'url', l: 'Link to the post', t: 'url', full: true }] }] },
    { id: 'resources', grp: 'News', file: 'resources.json', title: 'Resources', page: 'about/resources/',
      intro: 'The resource library on About → Resources. The same groups appear as tabs at the bottom of the DTS page.',
      fields: [{ k: 'youtube_url', l: 'YouTube channel link', t: 'url', full: true },
        { k: 'groups', l: 'Groups', t: 'list', add: 'Add a group', sub: function (x) { return (x.items || []).length + ' links'; }, blank: { title: '', intro: '', items: [] },
          fields: [F.text('title', 'Group title', { req: true, full: true }), F.area('intro', 'One-line introduction'),
            { k: 'items', l: 'Links', t: 'list', add: 'Add a link', title: function (x) { return x.title || 'New link'; }, sub: function (x) { return x.by || ''; }, blank: { title: '', by: '', url: '' },
              fields: [F.text('title', 'Title', { req: true, full: true }), F.text('by', 'By (optional)'), { k: 'url', l: 'Link', t: 'url', req: true, hint: 'YouTube, Vimeo and PDF links are labelled automatically.' }] }] }] },
    { id: 'banner', grp: 'Site', file: 'banner.json', title: 'Announcement bar', page: '#',
      intro: 'The slim bar across the top of every page. Schedule as many announcements as you like: each shows from its start until its end (San Francisco time), one at a time.',
      // the old single announcement becomes the first scheduled one
      migrate: function (d) { if (!Array.isArray(d.items)) { var old = d; d = { items: [] }; if (String(old.text || '').trim()) d.items.push({ text: old.text, link_text: old.link_text || '', link_url: old.link_url || '', from_date: '', from_part: '', to_date: old.hide_after || '', to_part: 'evening', off: !old.show }); } return d; },
      check: annOverlaps,
      fields: [{ k: 'items', l: 'Announcements', t: 'list', add: 'Schedule an announcement', title: function (x) { return plainText(x.text) || 'New announcement'; }, sub: annWhen,
        blank: { text: '', link_text: '', link_url: '', from_date: '', from_part: 'morning', to_date: '', to_part: 'evening', off: false },
        fields: [{ k: 'text', l: 'Message', t: 'line', req: true, full: true, hint: 'Select words and press B, I or U to make them bold, italic or underlined.' }, F.text('link_text', 'Link text (optional)'), { k: 'link_url', l: 'Link (optional)', t: 'url' },
          { k: 'from_date', l: 'Show from (date)', t: 'date', hint: 'Leave blank to show it straight away.' },
          { k: 'from_part', l: 'Starting', t: 'select', opts: [['', 'Midnight (start of the day)'], ['morning', 'Morning (6 am)'], ['afternoon', 'Afternoon (noon)'], ['evening', 'Evening (5 pm)']] },
          { k: 'to_date', l: 'Take down (date)', t: 'date', hint: 'Leave blank to keep it up until you remove it.' },
          { k: 'to_part', l: 'Ending', t: 'select', opts: [['morning', 'End of the morning (noon)'], ['afternoon', 'End of the afternoon (5 pm)'], ['evening', 'End of the day (midnight)']] },
          { k: 'off', l: 'Paused (don’t show this one)', t: 'bool' }] }] },
    { id: 'settings', grp: 'Site', file: 'settings.json', title: 'Settings', page: 'contact/',
      intro: 'Contact details, key links and prices used across the site.',
      fields: [F.text('phone', 'Phone'), { k: 'email', l: 'Main email', t: 'email' }, { k: 'volunteer_email', l: 'Volunteering email', t: 'email' }, { k: 'outreach_email', l: 'Teams & outreach email', t: 'email' }, { k: 'dts_email', l: 'DTS email', t: 'email' }, { k: 'finance_email', l: 'Finance email (Give page: check, ACH, matching, wire, stock)', t: 'email' },
        F.text('address', 'Street address'), F.text('city', 'City, state & ZIP'),
        { k: 'dts_apply_url', l: 'DTS application link', t: 'url', full: true }, { k: 'team_booking_url', l: 'Mission Adventures booking link', t: 'url', full: true }, { k: 'give_online_url', l: 'Online giving link (Click & Pledge)', t: 'url', full: true },
        { k: 'ma_price_per_day', l: 'Mission Adventures price per person per day (USD)', t: 'number' },
        { k: 'analytics_ga4_id', t: 'text', full: true, l: 'Google Analytics 4 measurement ID (optional)', hint: 'Looks like G-ABC123XYZ. Leave empty for no Google Analytics. The privacy page updates itself.' },
        { k: 'analytics_cloudflare_token', t: 'text', full: true, l: 'Cloudflare Web Analytics token (optional, no cookies)', hint: 'The 32-character token from Cloudflare → Web Analytics → Add a site. Leave empty to turn off.' },
        { k: 'google_site_verification', t: 'text', full: true, l: 'Google Search Console verification code (optional)', hint: 'Only if you verify with the “HTML tag” method: paste just the content value. Not needed if you verify by DNS.' },
        { k: 'bing_site_verification', t: 'text', full: true, l: 'Bing Webmaster verification code (optional)', hint: 'The msvalidate.01 value, if you verify Bing with the HTML tag method.' },
        { k: 'hours', l: 'Opening hours (Contact page)', t: 'list', add: 'Add a line', title: function (x) { return x.label || 'New line'; }, sub: function (x) { return x.text || ''; }, blank: { label: '', text: '' }, fields: [F.text('label', 'Label', { req: true }), F.text('text', 'Hours')] }] },
    { id: 'seo', grp: 'Site', file: 'seo.json', title: 'Search & sharing', page: '',
      intro: 'Change the title and description Google shows for a page, and the picture shown when it’s shared. Pages not listed here keep their built-in title and description.',
      fields: [{ k: 'pages', l: 'Pages', t: 'list', add: 'Add a page', title: function (x) { return x.path ? (x.path === '/' ? 'Home page' : x.path) : 'New page'; }, sub: function (x) { return x.title || ''; }, blank: { path: '', title: '', description: '', image: '' },
        fields: [F.text('path', 'Page address', { req: true, hint: 'Everything after the domain, for example dts/ or volunteer/ or blog/2026/1/19/church-that-shows-up/. Use / for the home page.' }),
          F.text('title', 'Search title', { hint: 'About 50–60 characters. Shown as the blue link in Google and as the browser tab name.' }),
          F.area('description', 'Search description', { hint: 'About 120–155 characters: what someone will find on this page.' }),
          F.photo('image', 'Sharing picture', { hint: 'Optional. Shown when the page is shared on social media or in messages. Landscape, about 1200×630.' })] }] },
    { id: 'editors', grp: 'Site', title: 'Editors & security' }
  ];
  // Show or hide whole sections of the website (administrators; others' changes wait for approval).
  SECTIONS.splice(SECTIONS.length - 1, 0, { id: 'switches', grp: 'Site', file: 'settings.json', title: 'Show or hide sections', page: '#',
    intro: 'Turn any section of any page on or off. A hidden section keeps its content, so you can turn it back on any time.',
    fields: [{ k: 'show_testimonial_placeholders', l: 'DTS page: show the student testimonials section even before real testimonials are added', t: 'bool' },
      { k: 'show_ellis_stories', l: 'Ellis Room page: show the example neighbor stories', t: 'bool' },
      { k: 'hide_dts_apply', l: 'DTS application not ready yet: hide the Apply buttons (they point to the inquiry form instead, which stays live) and ask people to email to apply (untick when the application form is working)', t: 'bool' }] });
  SECTIONS.forEach(function (s) { if (s.id === 'settings') s.fields = s.fields.filter(function (f) { return !/^show_/.test(f.k); }); if (s.id === 'banner') s.intro = 'A slim bar that scrolls across the top of every page, for closures, big events or a call for volunteers.'; });
  SECTIONS = SECTIONS.filter(function (s) { return s.id !== 'editors'; });

  /* "How this works" panels: the exact steps for each section. */
  var HOWTO = {
    blog: ["Press “Write a new post”, or click a post to edit it.", "New posts start as drafts: only people in the admin can see them. Choose “Published” when it’s ready.", "A future date schedules the post: it appears on the blog that day.", "Add photos and YouTube videos with the buttons above the text. Pasted text keeps its paragraphs but not its formatting.", "Use Preview to see the post in the site’s style before publishing.", "“Allow comments” is on for new posts. Each comment waits under Blog comments until someone approves it. Every post also has emoji reactions (❤️ 🙏 🙌 😊) that visitors can tap.", "To take a post down, set it back to Draft. Administrators can also Delete a post; if it was published, its address forwards to the blog so old links still work."],
    visual: ["Pick a page at the top. Everything outlined can be changed: click any heading, paragraph, label or button and type.", "While editing text: B and I make words bold or italic, Shift+Enter starts a new line, Enter or Done finishes, Esc undoes. “Reset to original” brings back the first wording.", "Click an outlined photo to replace it. Built-in photos also have “Original photo”.", "The menu and footer are shared by every page, so changes there show everywhere.", "Use Desktop, Tablet and Phone to check how it looks. Your changes are kept as a draft in this browser until you press Publish, and History can undo them afterwards.", "To add or remove items, change links or dates, or hide a whole section, use the sections in the menu."],
    overview: ["Pick what you want to change in the menu on the left. It follows the order of the website.", "For quick word or photo changes, use the Visual editor: click the text right on the page.", "To write or edit a blog post, open Blog posts (under News).", "Make your changes, then press the button at the bottom of the screen. Changes go live about 1–2 minutes after they’re published; refresh the page (Cmd+Shift+R) if you don’t see them."],
    dts: ['To add a school, press “Add a school” and fill in the first and last day. Everything else has a sensible starting value.', 'Update “Spots available” as places fill. Leave it blank to hide the number.', 'The site always features the next school to start. When a school begins, the next one takes over overnight.', 'Remove a school that was cancelled with the ✕ on its row.'],
    testimonials: ['Press “Add a testimonial”, paste the student’s words and add their name and school (for example “DTS 2025”).', 'Ask the student first; their name is shown on the website.', 'Until you add some, this section stays hidden (see Show or hide sections).'],
    faq: ['Each question opens and closes on the DTS page. Keep answers short and friendly.', 'Use the arrows to change the order. The first few are the ones people see first.', 'The “For parents” questions appear in their own tab.'],
    dts_life: ['Each card has a title, a sentence or two and a photo.', 'Landscape photos work best; they’re cropped to 4:3.'],
    staff: ['Leadership appears first with a larger photo. Everyone else is listed under their team, with their role if you add one.', 'To add someone, open their team and press “Add a person”.', 'Photos: a head-and-shoulders shot works best. Without a photo, their initials are shown.', 'To move someone, drag them by the ⠿ handle: into another team’s list, onto a team’s name, or up into Leadership. On a phone, open the person and use “Move to…”. Then press Publish.'],
    board: ['Add each board member with their role and a short bio.'],
    shifts: ["Each shift is a row on the departures board and a card on the Come Volunteer page.", "Tick the days it runs so it lights up as “Today” on those days.", "“Sign-up link”: paste the shift’s Calendly link. It opens as a pop-up on the site. Leave it empty and the button emails the volunteer team instead.", "“Details shown as tags” are the small labels like “18+”. Press Enter after each one."],
    ministries: ['These are the photo cards that scroll across the home page.', 'Keep the description to one line.'],
    ellis: ['Each program is one block in the weekly calendar on the Ellis Room page.', 'Set the start and end times; the page highlights what’s happening right now.', '“Time as shown” is the friendly label, like “1:30–4 pm”.'],
    events: ['For a one-off event, set its date: it disappears from the site the day after.', 'For regular gatherings, leave the date empty and write the day in “Big label”.'],
    instagram: ['Save a photo from an Instagram post, upload it here, and paste the link to the post.', 'Six to eight posts is plenty.'],
    resources: ['Resources are grouped. Each group becomes a tab.', 'Paste the link to a video, PDF or article. YouTube, Vimeo and PDF links are labelled automatically.'],
    banner: ['Press “Schedule an announcement”, write a short message, and add a link if people should click through.', 'Choose when it goes up (a date and morning, afternoon or evening) and when it comes down. Leave the start empty to show it now, or the end empty to keep it up until you remove it.', 'You can line up several announcements ahead of time. Only one shows at a time, so times can’t overlap: the admin tells you if they do.', 'Each one says “Showing now”, “Scheduled” or “Ended”. Tick “Paused” to hold one back without deleting it.'],
    switches: ['Every section of every page is listed here, page by page. Switch one off to hide it from the website; its content is kept, so you can switch it back on any time.', 'Press Publish at the bottom. The page updates in about 1–2 minutes.', 'The header photo at the top of each page always shows.'],
    seo: ["Add a page only if you want to change what Google shows for it. Pages not listed keep their built-in title and description.", "Page address: everything after the domain, for example dts/ or blog/2026/1/19/church-that-shows-up/. Use / for the home page.", "Search title: about 50–60 characters. Search description: about 120–155 characters, saying what someone will find on the page.", "Sharing picture: shown when the page is shared on social media or in messages. Changes can take a few days to show in Google."],
    settings: ["Contact details, key links and prices used all over the site.", "Change these carefully: they appear on many pages.", "Near the bottom: the Cloudflare Web Analytics token (visitor counts, no cookies), and optional Google Analytics and search verification codes. Leave any you don’t use empty."],
    approvals: ['Each card is a change someone submitted. “See what changed” shows the old and new text side by side.', 'Approve it to publish it, or Send back with a short note saying what to change.', 'They get an email either way.'],
    mine: ['Changes you submitted that are waiting for approval, and ones that were sent back with a note.', 'To fix a sent-back change, open that section: your version is still there. Make the change and submit it again.'],
    comments: ["New blog comments wait here until someone approves them. You also get an email when one arrives.", "Approve to show it under the post (about 1–2 minutes later). Remove takes it down, even after it was approved.", "Only posts with “Allow comments” switched on take comments.", "The commenter’s email is only shown here, never on the website."],
    people: ['Invite someone with their name, email and level. They get an email to choose their own password.', 'Administrators: everything, including people. Editors: publish and approve the day-to-day sections (blog, dates, events, volunteer shifts, Ellis Room week, announcement bar, Instagram, resources), moderate comments and invite contributors; their changes to page wording and design go to an administrator. Contributors: everything waits for approval.', 'Turn someone off when they leave; you can turn them back on later.'],
    account: ['Change your password here. Forgot it? Use “Forgot password?” on the sign-in screen.'],
    stats: ['Visitors, the pages they read, how they found the site and what they searched on Google. Pick 7, 30 or 90 days at the top.', '“▲ 12%” compares with the same number of days just before. Hover or tap the chart to see a single day.', 'Numbers come from Google Analytics, Google Search Console and Cloudflare, and refresh about once an hour. Search Console runs about two days behind.', 'Only people signed in to this admin can see this page. Nothing here identifies a visitor.'],
    guide: ['This page lists every “How this works” panel in one place. Press Print to keep a copy.']
  };
  function howto(id, open) {
    var steps = HOWTO[id]; if (!steps) return null;
    var seen = +(LS.get('howto.' + id) || 0); LS.set('howto.' + id, seen + 1);
    var d = h('details', { class: 'howto', 'data-tour': 'howto' }, h('summary', null, h('span', { class: 'q', 'aria-hidden': 'true', text: '?' }), 'How this works'), h('ol', null, steps.map(function (s) { return h('li', { text: s }); })));
    if (open || seen < 2) d.open = true;
    return d;
  }

  /* ------------------------------------------------------------------ formatting */
  var MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  function pd(s) { var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || ''); return m ? { y: +m[1], m: +m[2], d: +m[3] } : null; }
  function fmtDate(s) { var d = pd(s); return d ? MON[d.m - 1] + ' ' + d.d + ', ' + d.y : (s || ''); }
  function fmtRange(a, b) { var x = pd(a), y = pd(b); if (!x) return 'New school'; if (!y) return fmtDate(a); return MON[x.m - 1] + ' ' + x.d + (x.y !== y.y ? ', ' + x.y : '') + ' – ' + MON[y.m - 1] + ' ' + y.d + ', ' + y.y; }
  function todaySF() { try { return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' }); } catch (e) { return new Date().toISOString().slice(0, 10); } }
  function ago(t) { var ms = typeof t === 'number' ? t * 1000 : new Date(t).getTime(), s = (Date.now() - ms) / 1000; if (s < 90) return 'just now'; if (s < 3600) return Math.round(s / 60) + ' min ago'; if (s < 86400) return Math.round(s / 3600) + ' h ago'; return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }); }
  // Long lists (history, activity) show the first few, with a "Show more" button for the rest.
  function showSome(box, items, render, first, step) {
    var n = 0, btn = h('button', { class: 'link show-more', type: 'button' });
    function more() {
      var upto = Math.min(items.length, n + (n ? step || 10 : first || 5));
      for (; n < upto; n++) box.appendChild(render(items[n], n));
      btn.textContent = 'Show more (' + (items.length - n) + ' older)';
      btn.hidden = n >= items.length;
    }
    btn.addEventListener('click', more); more();
    if (box.parentNode) box.parentNode.insertBefore(btn, box.nextSibling); else box.appendChild(btn);
    return btn;
  }
  function chip(status) { var L = { pending: 'Waiting for approval', sent_back: 'Sent back', approved: 'Published', withdrawn: 'Withdrawn', rejected: 'Removed' }; return h('span', { class: 'chip ' + status, text: L[status] || status }); }

  /* ------------------------------------------------------------------ app shell */
  var CUR = null, DATA = null, SHA = null, DIRTY = false, PENDING = {}, PREVIEW = {};
  var shellEls = {};
  function extraNav() {
    var x = [];
    if (SERVICE) {
      if (isReviewer()) x.push({ id: 'approvals', title: 'Waiting for approval', badge: WAITING.changes });
      x.push({ id: 'mine', title: 'My submitted changes', badge: WAITING.sent_back, hide: ROLE() !== 'contributor' && !WAITING.mine });
      if (isReviewer()) x.push({ id: 'comments', title: 'Blog comments', badge: WAITING.comments });
      if (ROLE() === 'admin' || ROLE() === 'editor') x.push({ id: 'people', title: 'People' });
      x.push({ id: 'account', title: 'My account' });
    } else x.push({ id: 'editors', title: 'Editors & security' });
    x.push({ id: 'guide', title: 'Help guide' });
    return x.filter(function (i) { return !i.hide; });
  }
  function showApp(id) {
    var nav = h('nav', { 'aria-label': 'Sections', 'data-tour': 'nav' }), lastGrp = null;
    nav.appendChild(h('button', { class: 'nav', type: 'button', 'data-id': 'overview', onclick: function () { go('overview'); } }, 'Home'));
    if (SERVICE) nav.appendChild(h('button', { class: 'nav', type: 'button', 'data-id': 'stats', onclick: function () { go('stats'); } }, 'How it’s going'));
    nav.appendChild(h('button', { class: 'nav', type: 'button', 'data-id': 'visual', onclick: function () { go('visual'); } }, 'Visual editor'));
    if (SERVICE) {
      var tasks = extraNav().filter(function (i) { return ['approvals', 'mine', 'comments'].indexOf(i.id) >= 0; });
      if (tasks.length) { nav.appendChild(h('div', { class: 'grp', text: 'To do' })); tasks.forEach(navBtn); }
    }
    function navBtn(s) { nav.appendChild(h('button', { class: 'nav', type: 'button', 'data-id': s.id, onclick: function () { go(s.id); } }, s.title, s.badge ? h('span', { class: 'badge', text: String(s.badge), 'aria-label': s.badge + ' waiting' }) : null)); }
    SECTIONS.forEach(function (s) {
      if (s.id === 'overview') return;
      if (s.grp !== lastGrp && s.grp) nav.appendChild(h('div', { class: 'grp', text: s.grp }));
      lastGrp = s.grp; navBtn(s);
    });
    var tail = extraNav().filter(function (i) { return ['approvals', 'mine', 'comments'].indexOf(i.id) < 0; });
    nav.appendChild(h('div', { class: 'grp', text: 'You' })); tail.forEach(navBtn);
    var helpBtn = h('button', { class: 'help-btn', type: 'button', 'data-tour': 'help', onclick: function () { openHelp(helpBtn); } }, h('span', { class: 'q', 'aria-hidden': 'true', text: '?' }), 'Help & tour');
    var side = h('aside', { class: 'side' }, h('div', { class: 'brand' }, 'YWAM SAN FRANCISCO', h('small', { text: 'Site admin' })), nav, helpBtn,
      h('div', { class: 'who' }, 'Signed in as', h('b', { text: ME }), h('small', { class: 'lvl', text: ROLE_LABEL() }), h('button', { class: 'link', type: 'button', text: 'Sign out', onclick: function () { if (!DIRTY || PRACTICE || confirm('You have unsaved changes. Sign out anyway?')) logout('You’ve been signed out.'); } })));
    var main = h('main', { class: 'main', id: 'main' });
    var saveSt = h('span', { class: 'st' }), saveBtn = h('button', { class: 'btn', type: 'button', 'data-tour': 'save', text: 'Publish', onclick: save }), undoBtn = h('button', { class: 'btn ghost', type: 'button', text: 'Discard changes', onclick: function () { if (confirm('Discard your unsaved changes?')) { if (CUR === 'visual' && VE) { try { localStorage.removeItem('ywamadmin.' + veDraftKey(VE.page)); } catch (e) {} } go(CUR, true); } } });
    var bar = h('div', { class: 'savebar', role: 'region', 'aria-label': 'Unsaved changes' }, saveSt, h('div', { class: 'acts' }, undoBtn, saveBtn));
    var practiceBar = h('div', { class: 'practice-bar', role: 'status' }, h('b', { text: 'Practice mode' }), ' Nothing you do here changes the website. ', h('button', { class: 'link', type: 'button', text: 'Leave practice mode', onclick: function () { setPractice(false); } }));
    shellEls = { side: side, nav: nav, main: main, bar: bar, saveSt: saveSt, saveBtn: saveBtn, practiceBar: practiceBar };
    mount(h('div', { class: 'shell' + (PRACTICE ? ' practicing' : '') }, practiceBar, side, main, bar));
    go(id, true);
    var toured = SERVICE ? (USER && USER.toured) : LS.get('toured.' + norm(ME));
    if (!toured) setTimeout(function () { startTour(); }, 600);
  }
  function refreshWaiting() { if (!SERVICE) return; api('GET', '/me').then(function (r) { WAITING = r.waiting || {}; USER = r.user; var keep = CUR; var d = DIRTY; if (!d) showAppKeep(keep); }).catch(function () {}); }
  function showAppKeep(id) { var y = window.scrollY; showApp(id); window.scrollTo(0, y); }
  function setDirty(v) { DIRTY = v; shellEls.bar.classList.toggle('on', v); shellEls.saveSt.textContent = v ? (PRACTICE ? 'Practice: you have unsaved changes.' : 'You have unsaved changes.') : ''; }
  function saveLabel(s) {
    if (!SERVICE) return 'Save & publish';
    var r = ROLE();
    if (r === 'admin') return 'Publish';
    if (s.id !== 'switches' && canPublishFile(s.file)) return 'Publish';
    return 'Submit for approval';
  }
  function go(id, force) {
    if (!force && DIRTY && id !== CUR && !PRACTICE && !confirm('You have unsaved changes on this page. Leave without saving?')) return;
    CUR = id; DATA = null; SHA = null; PENDING = {}; setDirty(false);
    [].forEach.call(shellEls.nav.querySelectorAll('button.nav'), function (b) { if (b.getAttribute('data-id') === id) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); });
    shellEls.side.classList.remove('open');
    var s = SECTIONS.filter(function (x) { return x.id === id; })[0];
    shellEls.main.textContent = '';
    shellEls.main.appendChild(h('p', { class: 'loading', text: 'Loading…' }));
    window.scrollTo(0, 0);
    var screens = { stats: renderStats, blog: renderBlog, visual: renderVisual, overview: renderOverview, editors: renderEditors, approvals: renderApprovals, mine: renderMine, comments: renderComments, people: renderPeople, account: renderAccount, guide: renderGuide };
    if (screens[id]) return screens[id]();
    shellEls.saveBtn.textContent = saveLabel(s);
    store.read('content/' + s.file).then(function (f) {
      DATA = JSON.parse(f.text || '{}'); SHA = f.sha;
      if (s.migrate) DATA = s.migrate(DATA);
      var note = null;
      if (f.pending) {
        try { DATA = JSON.parse(f.pending.content); if (s.migrate) DATA = s.migrate(DATA); } catch (e) {}
        note = f.pending.status === 'sent_back'
          ? h('div', { class: 'notice warn' }, h('b', { text: 'Sent back with a note: ' }), f.pending.note || '', h('br'), 'This is your version. Make the changes and submit it again.')
          : h('div', { class: 'notice' }, h('b', { text: 'Waiting for approval. ' }), 'You’re seeing the version you submitted ' + ago(f.pending.created) + '. Any new changes you submit replace it.');
      }
      renderSection(s, note);
    }).catch(function (e) { shellEls.main.textContent = ''; shellEls.main.appendChild(h('p', { class: 'err', text: 'Couldn’t load this section: ' + e.message })); });
  }
  function top(title, intro, acts) {
    return h('div', { class: 'mtop' }, h('div', null, h('button', { class: 'btn ghost small menu-btn', type: 'button', text: '☰ Menu', onclick: function () { shellEls.side.classList.add('open'); } }), h('h1', { text: title }), intro ? h('p', { text: intro }) : null), acts ? h('div', { class: 'acts' }, acts) : null);
  }


  /* ------------------------------------------------------------------ how it's going (visitor dashboard) */
  var STATS_DAYS = 30;
  function svgEl(tag, attrs) { var el = document.createElementNS('http://www.w3.org/2000/svg', tag); Object.keys(attrs || {}).forEach(function (k) { el.setAttribute(k, attrs[k]); }); return el; }
  function fmtN(n) { n = +n || 0; return n >= 10000 ? (Math.round(n / 100) / 10) + 'k' : n.toLocaleString('en-US'); }
  function fmtDur(s) { s = Math.round(+s || 0); return s < 60 ? s + 's' : Math.floor(s / 60) + 'm ' + (s % 60 ? s % 60 + 's' : ''); }
  function delta(now, before, lowerBetter) {
    if (!before) return now ? h('span', { class: 'st-d up', text: 'new' }) : null;
    var p = Math.round((now - before) / before * 100); if (!p) return h('span', { class: 'st-d', text: 'same as before' });
    var good = lowerBetter ? p < 0 : p > 0;
    return h('span', { class: 'st-d ' + (good ? 'up' : 'down'), text: (p > 0 ? '▲ ' : '▼ ') + Math.abs(p) + '%', title: 'Compared with the ' + STATS_DAYS + ' days before' });
  }
  function kpi(label, value, d, note) { return h('div', { class: 'st-kpi' }, h('small', { class: 'kick', text: label }), h('b', { text: value }), h('div', { class: 'st-sub' }, d, note ? h('span', { text: note }) : null)); }
  function barList(items, opts) {
    opts = opts || {}; items = (items || []).slice(0, opts.max || 8);
    if (!items.length) return h('p', { class: 'empty', text: opts.empty || 'No data yet.' });
    var top = Math.max.apply(null, items.map(function (i) { return i.value; })) || 1;
    return h('ul', { class: 'st-bars' }, items.map(function (i) {
      var bar = h('span', { class: 'st-bar' }); bar.style.width = Math.max(2, Math.round(i.value / top * 100)) + '%';
      return h('li', null, h('div', { class: 'st-row' }, opts.link && i.href ? h('a', { href: i.href, target: '_blank', rel: 'noopener', text: i.name, title: i.title || i.name }) : h('span', { text: i.name, title: i.title || i.name }), h('b', { text: fmtN(i.value) })), bar);
    }));
  }
  function lineChart(series, dates) {
    var W = Math.round(Math.min(720, Math.max(300, (shellEls.main.clientWidth || 720) - 90))), H = W < 500 ? 200 : 220, L = 40, R = 10, T = 12, B = 26, n = dates.length;
    var max = 1; series.forEach(function (s) { s.values.forEach(function (v) { if (v > max) max = v; }); });
    var step = Math.pow(10, Math.floor(Math.log10(max))), nice = Math.ceil(max / step) * step; if (nice / step < 3) { step /= 2; nice = Math.ceil(max / step) * step; }
    var x = function (i) { return L + (n < 2 ? 0 : i * (W - L - R) / (n - 1)); }, y = function (v) { return T + (H - T - B) * (1 - v / nice); };
    var svg = svgEl('svg', { viewBox: '0 0 ' + W + ' ' + H, class: 'st-chart', role: 'img', 'aria-label': series.map(function (s) { return s.name + ': ' + fmtN(s.values.reduce(function (a, b) { return a + b; }, 0)) + ' in total'; }).join('; ') });
    for (var g = 0; g <= nice + 1e-9; g += step) { svg.appendChild(svgEl('line', { x1: L, x2: W - R, y1: y(g), y2: y(g), class: 'st-grid' })); var t = svgEl('text', { x: L - 6, y: y(g) + 4, 'text-anchor': 'end', class: 'st-ax' }); t.textContent = fmtN(g); svg.appendChild(t); }
    var every = Math.max(1, Math.ceil(n / 6));
    dates.forEach(function (d, i) { if (i % every && i !== n - 1) return; var p = pd(d); var t = svgEl('text', { x: x(i), y: H - 6, 'text-anchor': i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle', class: 'st-ax' }); t.textContent = p ? MON[p.m - 1] + ' ' + p.d : d; svg.appendChild(t); });
    series.forEach(function (s, si) {
      if (!s.values.length) return;
      var pts = s.values.map(function (v, i) { return x(i).toFixed(1) + ',' + y(v).toFixed(1); });
      if (si === 0) svg.appendChild(svgEl('path', { d: 'M' + x(0) + ',' + y(0) + ' L' + pts.join(' L') + ' L' + x(s.values.length - 1) + ',' + y(0) + ' Z', class: 'st-area' }));
      svg.appendChild(svgEl('polyline', { points: pts.join(' '), class: 'st-line s' + si }));
    });
    // hover readout
    var tip = h('div', { class: 'st-tip' }), wrap = h('div', { class: 'st-chartwrap' }), cursor = svgEl('line', { y1: T, y2: H - B, class: 'st-cursor' });
    svg.appendChild(cursor); wrap.appendChild(svg); wrap.appendChild(tip);
    function at(ev) {
      var r = svg.getBoundingClientRect(), px = (ev.touches ? ev.touches[0].clientX : ev.clientX) - r.left, sx = px * W / r.width;
      var i = Math.max(0, Math.min(n - 1, Math.round((sx - L) / ((W - L - R) / Math.max(1, n - 1)))));
      cursor.setAttribute('x1', x(i)); cursor.setAttribute('x2', x(i)); wrap.classList.add('on');
      var p = pd(dates[i]); tip.textContent = '';
      tip.appendChild(h('b', { text: p ? MON[p.m - 1] + ' ' + p.d : dates[i] }));
      series.forEach(function (s, si) { if (s.values[i] != null) tip.appendChild(h('div', null, h('i', { class: 's' + si }), s.name + ': ' + fmtN(s.values[i]))); });
      tip.style.left = Math.min(r.width - 160, Math.max(0, x(i) * r.width / W - 80)) + 'px';
    }
    svg.addEventListener('mousemove', at); svg.addEventListener('touchstart', at, { passive: true });
    svg.addEventListener('mouseleave', function () { wrap.classList.remove('on'); });
    var legend = h('div', { class: 'st-legend' }, series.filter(function (s) { return s.values.length; }).map(function (s, si) { return h('span', null, h('i', { class: 's' + si }), s.name); }));
    return h('div', null, wrap, legend);
  }
  var CHANNEL = { 'Organic Search': 'Google & other search', 'Direct': 'Typed the address / bookmarks', 'Organic Social': 'Social media', 'Referral': 'Links on other websites', 'Email': 'Email', 'Paid Search': 'Search ads', 'Unassigned': 'Unknown', 'Organic Video': 'YouTube & video', 'Paid Social': 'Social ads', 'Organic Shopping': 'Shopping' };
  function renderStats() {
    var main = shellEls.main; main.textContent = '';
    var periods = h('div', { class: 'st-periods', role: 'group', 'aria-label': 'Period' }, [7, 30, 90].map(function (d) {
      return h('button', { type: 'button', class: 'btn small ' + (d === STATS_DAYS ? '' : 'ghost'), 'aria-pressed': d === STATS_DAYS ? 'true' : 'false', text: d + ' days', onclick: function () { STATS_DAYS = d; renderStats(); } });
    }));
    main.appendChild(top('How it’s going', 'Who’s visiting the website, what they read, and how they found it. Updated about once an hour.', [periods]));
    main.appendChild(howto('stats'));
    if (!SERVICE) { main.appendChild(h('p', { class: 'notice', text: 'The dashboard needs the sign-in service.' })); return; }
    var body = h('div', { class: 'st' }, h('p', { class: 'loading', text: 'Fetching the numbers…' })); main.appendChild(body);
    load(false);
    function load(fresh) {
      api('GET', '/analytics?days=' + STATS_DAYS + (fresh ? '&fresh=1' : '')).then(function (r) { if (CUR === 'stats') draw(r); })
        .catch(function (e) { body.textContent = ''; body.appendChild(h('p', { class: 'err', text: 'Couldn’t load the numbers: ' + e.message })); });
    }
    function draw(r) {
      body.textContent = '';
      var g = r.ga4, sc = r.gsc, cf = r.cf, st = r.status || {};
      if (r.sample) body.appendChild(h('div', { class: 'notice warn' }, h('b', { text: 'Sample numbers. ' }), 'These are made up, to show what the dashboard will look like. Real numbers appear once Google Analytics, Search Console and Cloudflare are connected to the sign-in service (an administrator does this once in Google and Cloudflare).'));
      var probs = ['ga4', 'gsc', 'cf'].filter(function (k) { return st[k] && st[k] !== 'ok' && !r.sample; });
      if (probs.length) body.appendChild(h('div', { class: 'notice warn' }, h('b', { text: 'Not everything loaded. ' }), h('ul', null, probs.map(function (k) { return h('li', { text: st[k] === 'not set up' ? { ga4: 'Google Analytics', gsc: 'Search Console', cf: 'Cloudflare' }[k] + ' isn’t connected yet.' : st[k] }); }))));
      // headline numbers
      var k = h('div', { class: 'st-kpis' }); body.appendChild(k);
      if (g) {
        k.appendChild(kpi('Visitors', fmtN(g.totals.visitors), delta(g.totals.visitors, g.before.visitors), 'people'));
        k.appendChild(kpi('Pages viewed', fmtN(g.totals.views), delta(g.totals.views, g.before.views)));
        k.appendChild(kpi('Time on the site', fmtDur(g.totals.avg_engaged_sec), delta(g.totals.avg_engaged_sec, g.before.avg_engaged_sec), 'per visitor'));
      } else if (cf) {
        k.appendChild(kpi('Visits', fmtN(cf.totals.visits), null, 'Cloudflare count'));
        k.appendChild(kpi('Pages viewed', fmtN(cf.totals.views), null));
      }
      if (sc) k.appendChild(kpi('Clicks from Google', fmtN(sc.totals.clicks), delta(sc.totals.clicks, sc.before.clicks), 'searches'));
      if (g) {
        var vol = g.actions.filter(function (a) { return a.id === 'volunteer_signup_click'; })[0], give = g.actions.filter(function (a) { return a.id === 'give_click'; })[0];
        if (vol) k.appendChild(kpi('Volunteer sign-ups', fmtN(vol.now), delta(vol.now, vol.before), 'clicks'));
        if (give) k.appendChild(kpi('Give clicks', fmtN(give.now), delta(give.now, give.before)));
      }
      // visitors over time
      var dates = (g ? g.daily : cf ? cf.daily : []).map(function (d) { return d.date; });
      if (dates.length) {
        var cfBy = {}; (cf && cf.daily || []).forEach(function (d) { cfBy[d.date] = d.visits; });
        var series = g ? [{ name: 'Visitors (Google Analytics)', values: g.daily.map(function (d) { return d.visitors; }) }] : [{ name: 'Visits (Cloudflare)', values: cf.daily.map(function (d) { return d.visits; }) }];
        if (g && cf) series.push({ name: 'Visits (Cloudflare)', values: dates.map(function (d) { return cfBy[d] || 0; }) });
        body.appendChild(h('div', { class: 'panel' }, h('h2', { text: 'Visitors per day' }), h('p', { class: 'hint', text: g && cf ? 'Two counts of the same visitors. Google Analytics misses people with ad-blockers, so Cloudflare usually reads a little higher.' : 'Hover or tap the chart to see each day.' }), lineChart(series, dates)));
      }
      var grid = h('div', { class: 'st-grid2' }); body.appendChild(grid);
      function panel(title, hint, content) { grid.appendChild(h('div', { class: 'panel' }, h('h2', { text: title }), hint ? h('p', { class: 'hint', text: hint }) : null, content)); }
      var siteBase = SITE.replace(/\/?$/, '/');
      var pages = g ? g.pages : (cf ? cf.pages.map(function (p) { return { path: p.name, title: p.name, views: p.value }; }) : []);
      var nonBlog = pages.filter(function (p) { return !/^\/blog\/\d{4}\//.test(p.path); }), blog = pages.filter(function (p) { return /^\/blog\/\d{4}\//.test(p.path); });
      var asItem = function (p) { return { name: (p.title || p.path).replace(/\s*[|–—-]\s*YWAM San Francisco\s*$/i, '') || p.path, title: p.path, value: p.views, href: siteBase + p.path.replace(/^\//, '') }; };
      panel('Most-read pages', null, barList(nonBlog.map(asItem), { link: true }));
      if (g) panel('How people find you', 'Where visits started.', barList(g.channels.map(function (c) { return { name: CHANNEL[c.name] || c.name, value: c.value }; })));
      if (sc) {
        var qs = sc.queries || [];
        panel('What people searched on Google', 'Searches that showed the site, ' + fmtDate(sc.from) + ' – ' + fmtDate(sc.to) + ' (Google runs about two days behind). Average spot ' + (sc.totals.position || '–') + ' in the results.',
          qs.length ? h('table', { class: 'st-table' }, h('thead', null, h('tr', null, h('th', { text: 'Search' }), h('th', { text: 'Clicks' }), h('th', { text: 'Seen' }), h('th', { text: 'Spot', title: 'Average position in Google’s results (1 = top)' }))),
            h('tbody', null, qs.slice(0, 12).map(function (q) { return h('tr', null, h('td', { text: q.query }), h('td', { text: fmtN(q.clicks) }), h('td', { text: fmtN(q.impressions) }), h('td', { text: q.position })); }))) : h('p', { class: 'empty', text: 'No searches yet. This fills in after launch, once Google has the new site.' }));
      }
      if (g) panel('Actions that matter', 'Clicks on buttons that lead to a sign-up, a gift or an application, compared with the ' + STATS_DAYS + ' days before.',
        h('table', { class: 'st-table' }, h('tbody', null, g.actions.map(function (a) { return h('tr', null, h('td', { text: a.label }), h('td', null, h('b', { text: fmtN(a.now) })), h('td', null, delta(a.now, a.before))); }))));
      if (blog.length || g) panel('Most-read blog posts', null, barList(blog.map(asItem), { link: true, empty: 'No blog visits in this period.' }));
      var refs = g ? g.sources.map(function (s) { return { name: s.name === '(direct)' ? 'Direct (no link)' : s.name, value: s.value }; }) : (cf ? cf.referrers : []);
      panel('Websites that sent visitors', null, barList(refs));
      if (g) {
        var dev = g.devices, tot = dev.reduce(function (a, b) { return a + b.value; }, 0) || 1, strip = h('div', { class: 'st-strip' });
        dev.forEach(function (d, i) { var s = h('span', { class: 'c' + i, title: d.name + ': ' + Math.round(d.value / tot * 100) + '%' }); s.style.width = (d.value / tot * 100) + '%'; strip.appendChild(s); });
        var ret = {}; (g.returning || []).forEach(function (x) { ret[x.name] = x.value; });
        var rt = (ret['new'] || 0) + (ret.returning || 0);
        panel('Phones and computers', null, h('div', null, strip, h('div', { class: 'st-legend' }, dev.map(function (d, i) { return h('span', null, h('i', { class: 'c' + i }), d.name.charAt(0).toUpperCase() + d.name.slice(1) + ' ' + Math.round(d.value / tot * 100) + '%'); })),
          rt ? h('p', { class: 'hint st-ret', text: Math.round((ret.returning || 0) / rt * 100) + '% of visitors had been before; ' + Math.round((ret['new'] || 0) / rt * 100) + '% were new.' }) : null));
        panel('Where visitors are', null, barList(g.cities.length ? g.cities : g.countries));
      }
      body.appendChild(h('p', { class: 'st-foot' }, (r.sample ? 'Sample data' : 'Updated ' + ago(r.updated)) + '. ', h('button', { class: 'link', type: 'button', text: 'Refresh now', onclick: function () { body.textContent = ''; body.appendChild(h('p', { class: 'loading', text: 'Fetching fresh numbers…' })); load(true); } }),
        ' · Sources: Google Analytics, Google Search Console, Cloudflare Web Analytics. Open ', h('a', { href: 'https://analytics.google.com/', target: '_blank', rel: 'noopener', text: 'Google Analytics ↗' }), ' for more detail.',
        ROLE() === 'admin' && !r.sample ? h('span', null, ' · ', h('button', { class: 'link', type: 'button', text: 'Save a report for the site check now', title: 'A report is saved automatically every Monday morning; Claude’s site check reads it and suggests improvements.', onclick: function (e) { var b = e.target; b.disabled = true; b.textContent = 'Saving…'; api('POST', '/analytics/report').then(function () { b.textContent = 'Report saved ✓'; }).catch(function (err) { b.disabled = false; b.textContent = 'Couldn’t save: ' + err.message; }); } })) : null));
    }
  }

  /* ------------------------------------------------------------------ home */
  function renderOverview() {
    var main = shellEls.main; main.textContent = '';
    main.appendChild(top('Hello, ' + String(ME).split(' ')[0] + '.', SERVICE && ROLE() === 'contributor' ? 'Pick a section on the left. Your changes are sent to an editor or administrator to approve before they go live.' : 'Pick a section on the left to make changes. Published changes go live on the website in about 1–2 minutes.', [h('a', { class: 'btn ghost', href: SITE, target: '_blank', rel: 'noopener', text: 'View the site ↗' })]));
    main.appendChild(howto('overview'));
    var cards = h('div', { class: 'cards' }); main.appendChild(cards);
    cards.appendChild(h('div', { class: 'card' }, h('small', { class: 'kick', text: 'Quick start' }), h('b', { text: 'What would you like to do?' }),
      h('div', { class: 'qs' }, h('button', { class: 'btn small', type: 'button', text: 'Edit a page', onclick: function () { go('visual'); } }), h('button', { class: 'btn ghost small', type: 'button', text: 'Write a blog post', onclick: function () { go('blog'); } }))));
    if (SERVICE) {
      if (isReviewer()) {
        cards.appendChild(h('div', { class: 'card' + (WAITING.changes ? ' alert' : '') }, h('small', { class: 'kick', text: 'Waiting for your approval' }), h('b', { text: String(WAITING.changes || 0) }), h('p', { text: WAITING.changes ? 'Changes from contributors.' : 'Nothing waiting. 🎉' }), WAITING.changes ? h('button', { class: 'link', type: 'button', text: 'Review them', onclick: function () { go('approvals'); } }) : null));
        cards.appendChild(h('div', { class: 'card' + (WAITING.comments ? ' alert' : '') }, h('small', { class: 'kick', text: 'Blog comments' }), h('b', { text: String(WAITING.comments || 0) }), h('p', { text: 'waiting to be approved.' }), WAITING.comments ? h('button', { class: 'link', type: 'button', text: 'Moderate', onclick: function () { go('comments'); } }) : null));
      }
      if (WAITING.mine) cards.appendChild(h('div', { class: 'card' + (WAITING.sent_back ? ' alert' : '') }, h('small', { class: 'kick', text: 'Your submitted changes' }), h('b', { text: String(WAITING.mine) }), h('p', { text: WAITING.sent_back ? WAITING.sent_back + ' sent back with a note.' : 'Waiting for approval.' }), h('button', { class: 'link', type: 'button', text: 'See them', onclick: function () { go('mine'); } })));
    }
    store.read('content/dts.json').then(function (f) {
      var d = JSON.parse(f.text || '{}'), t = todaySF(), up = (d.schools || []).filter(function (x) { return x.start > t; }).sort(function (a, b) { return a.start < b.start ? -1 : 1; });
      var nx = up[0];
      cards.appendChild(h('div', { class: 'card' + (nx ? '' : ' alert') }, h('small', { class: 'kick', text: 'Next DTS' }), h('b', { text: nx ? fmtRange(nx.start, nx.end) : 'No dates yet' }), h('p', { text: nx ? (up.length > 1 ? up.length - 1 + ' more school' + (up.length > 2 ? 's' : '') + ' after this.' : 'Add the following school when you have dates.') : 'The site shows no DTS dates. Add a school.' }), h('button', { class: 'link', type: 'button', text: 'Edit DTS schools', onclick: function () { go('dts'); } })));
    }).catch(function () {});
    store.read('content/banner.json').then(function (f) {
      var b = JSON.parse(f.text || '{}'), on = b.show && b.text && !(b.hide_after && b.hide_after < todaySF());
      cards.appendChild(h('div', { class: 'card' }, h('small', { class: 'kick', text: 'Announcement bar' }), h('b', { text: on ? 'Showing' : 'Off' }), h('p', { text: on ? b.text : 'Turn it on for closures or big news.' }), h('button', { class: 'link', type: 'button', text: 'Edit announcement', onclick: function () { go('banner'); } })));
    }).catch(function () {});
    if (SERVICE && ROLE() === 'admin') {
      var act = h('ul', { class: 'hist' });
      main.appendChild(h('div', { class: 'panel' }, h('h2', { text: 'Recent activity' }), h('p', { class: 'hint', text: 'Who published, approved, invited or deleted what. Every published version can also be put back with the History button on each section.' }), act));
      api('GET', '/audit').then(function (r) {
        var rows = (r.entries || []).slice(0, 60);
        if (!rows.length) act.appendChild(h('li', null, h('span', { class: 'empty', text: 'Nothing yet.' })));
        showSome(act, rows, function (e) { return h('li', null, h('span', { text: (e.name || 'Someone') + ': ' + String(e.action || '').replace(/-/g, ' ') + (e.detail ? ' · ' + e.detail : '') }), h('time', { text: ago(e.at) })); }, 5, 10);
      }).catch(function () { act.appendChild(h('li', null, h('span', { class: 'empty', text: 'Couldn’t load recent activity.' }))); });
    }
    if (!SERVICE) {
      var exp = TOKEN_EXPIRES ? new Date(TOKEN_EXPIRES.replace(' UTC', 'Z').replace(' ', 'T')) : null;
      if (exp && !isNaN(exp)) {
        var days = Math.round((exp - Date.now()) / 864e5);
        cards.appendChild(h('div', { class: 'card' + (days < 30 ? ' alert' : '') }, h('small', { class: 'kick', text: 'GitHub key' }), h('b', { text: days < 0 ? 'Expired' : 'Expires in ' + days + ' days' }), h('p', { text: days < 30 ? 'Replace it soon under Editors & security, or the admin will stop working.' : 'On ' + exp.toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric' }) + '.' })));
      }
      var hist = h('ul', { class: 'hist' });
      main.appendChild(h('div', { class: 'panel' }, h('h2', { text: 'Recent changes' }), h('p', { class: 'hint', text: 'Every save is kept, so anything can be rolled back with the History button on each section.' }), hist));
      store.recent().then(function (list) {
        if (!list.length) hist.appendChild(h('li', null, h('span', { class: 'empty', text: 'No changes yet.' })));
        list.forEach(function (c) { hist.appendChild(h('li', null, h('span', { text: c.commit.message.split('\n')[0] }), h('time', { datetime: c.commit.author.date, text: ago(c.commit.author.date) }))); });
      }).catch(function () { hist.appendChild(h('li', null, h('span', { class: 'empty', text: 'Couldn’t load the history.' }))); });
    }
    main.appendChild(h('div', { class: 'panel tipbox' }, h('h2', { text: 'New here?' }), h('p', { class: 'hint', text: 'Take the two-minute tour, or switch on practice mode to try everything without changing the website.' }),
      h('div', { class: 'row' }, h('button', { class: 'btn slate', type: 'button', text: 'Take the tour', onclick: function () { startTour(); } }), h('button', { class: 'btn ghost', type: 'button', text: PRACTICE ? 'Leave practice mode' : 'Practice mode', onclick: function () { setPractice(!PRACTICE); } }))));
  }

  /* ------------------------------------------------------------------ generic editor */
  function renderSection(s, note) {
    var main = shellEls.main; main.textContent = '';
    var view = h('a', { class: 'btn ghost', href: SITE + (s.page && s.page !== '#' ? s.page : ''), target: '_blank', rel: 'noopener', text: 'View on site ↗' });
    var canHist = !SERVICE || ROLE() !== 'contributor';
    var histBtn = canHist ? h('button', { class: 'btn ghost', type: 'button', 'data-tour': 'history', text: 'History', onclick: function () { showHistory(s); } }) : null;
    main.appendChild(top(s.title, s.intro, [histBtn, view]));
    main.appendChild(howto(s.id));
    if (note) main.appendChild(note);
    main.appendChild(h('div', { id: 'pubstatus' }));
    if (s.id === 'switches') { renderSwitches(s, main); return; }
    var panel = h('div', { class: 'panel', 'data-tour': 'form' });
    panel.appendChild(fieldsFor(s.fields, DATA));
    main.appendChild(panel);
  }
  /* Show or hide sections: one switch per section of every page (the list comes from the site build). */
  function renderSwitches(s, main) {
    if (!Array.isArray(DATA.hidden_sections)) DATA.hidden_sections = [];
    var hidden = DATA.hidden_sections;
    var ph = h('div', { class: 'panel', 'data-tour': 'form' }, h('h2', { text: 'Placeholders' }), h('p', { class: 'hint', text: 'Sections that are hidden until real stories are ready.' }), fieldsFor(s.fields, DATA));
    main.appendChild(ph);
    var box = h('div', null, h('p', { class: 'loading', text: 'Loading the list of sections…' })); main.appendChild(box);
    fetch(SITE.replace(/^https:\/\/[^/]+/, '..') + 'sections.json?t=' + Date.now(), { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (d) {
      box.textContent = '';
      var hiddenCount = 0;
      d.pages.forEach(function (pg) {
        var list = h('div', { class: 'switches' });
        pg.sections.forEach(function (sec) {
          var on = hidden.indexOf(sec.id) < 0; if (!on) hiddenCount++;
          var cb = h('input', { type: 'checkbox', checked: on });
          var row = h('label', { class: 'toggle swrow' + (on ? '' : ' off') }, cb, h('span', { class: 'sw', 'aria-hidden': 'true' }), h('span', { class: 'swl' }, h('span', { text: sec.label }), h('small', { text: on ? 'Showing' : 'Hidden' })));
          cb.addEventListener('change', function () {
            var i = hidden.indexOf(sec.id);
            if (cb.checked && i >= 0) hidden.splice(i, 1);
            if (!cb.checked && i < 0) hidden.push(sec.id);
            row.classList.toggle('off', !cb.checked); row.querySelector('small').textContent = cb.checked ? 'Showing' : 'Hidden';
            changed();
          });
          list.appendChild(row);
        });
        box.appendChild(h('div', { class: 'panel' }, h('div', { class: 'swhead' }, h('h2', { text: pg.page }), h('a', { class: 'link', href: SITE + pg.path, target: '_blank', rel: 'noopener', text: 'View page ↗' })), list));
      });
      if (hiddenCount) box.insertBefore(h('div', { class: 'notice warn' }, hiddenCount + (hiddenCount === 1 ? ' section is' : ' sections are') + ' hidden right now.'), box.firstChild);
      box.appendChild(h('p', { class: 'hint', text: 'The page header (the photo at the top of each page) always shows. If a section’s heading is reworded, its switch starts again as “Showing”.' }));
    }).catch(function () { box.textContent = ''; box.appendChild(h('p', { class: 'err', text: 'Couldn’t load the list of sections. Try again in a minute.' })); });
  }
  function changed() { setDirty(true); }
  function fieldsFor(fields, obj) {
    var wrap = h('div', { class: 'grid' });
    fields.forEach(function (f) { if (f.t === 'none') return; var el = renderField(f, obj); if (f.full || f.t === 'list' || f.t === 'area' || f.t === 'photo' || f.t === 'bool') el.classList.add('full'); wrap.appendChild(el); });
    return wrap;
  }
  function inputFor(f, obj, type) {
    var i = h('input', { type: type, value: obj[f.k] == null ? '' : String(obj[f.k]), required: f.req || null });
    if (type === 'number') { i.min = '0'; i.step = '1'; i.inputMode = 'numeric'; }
    i.addEventListener('input', function () { obj[f.k] = type === 'number' ? (i.value === '' ? '' : +i.value) : i.value; changed(); i.dispatchEvent(new CustomEvent('retitle', { bubbles: true })); });
    return i;
  }
  /* One-line text with bold, italic and underline (announcement bar). Stored as <strong>, <em>, <u> only; the site build
     cleans it again (ann_clean in src7/build.py). Enter is ignored and pasting brings plain text. */
  function plainText(v) { var d = document.createElement('div'); d.innerHTML = String(v || ''); return (d.textContent || '').trim(); }
  function lineClean(root) {
    var out = '';
    (function walk(n) {
      [].forEach.call(n.childNodes, function (c) {
        if (c.nodeType === 3) { out += c.nodeValue.replace(/[&<>]/g, function (x) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;' }[x]; }).replace(/\s*\n\s*/g, ' '); return; }
        if (c.nodeType !== 1) return;
        var tag = c.nodeName.toLowerCase(), st = c.getAttribute('style') || '';
        var w = { b: 'strong', strong: 'strong', i: 'em', em: 'em', u: 'u' }[tag] || (/font-weight:\s*(bold|[6-9]00)/.test(st) ? 'strong' : /font-style:\s*italic/.test(st) ? 'em' : /text-decoration[^;]*underline/.test(st) ? 'u' : '');
        if (w) out += '<' + w + '>'; walk(c); if (w) out += '</' + w + '>';
      });
    })(root);
    return out.replace(/<(strong|em|u)><\/\1>/g, '').trim();
  }
  function lineEditor(f, obj) {
    var ed = h('div', { class: 'line-ed', contenteditable: 'true', role: 'textbox', 'aria-label': f.l, spellcheck: 'true' });
    ed.innerHTML = lineClean((function () { var d = document.createElement('div'); d.innerHTML = String(obj[f.k] || ''); return d; })());
    function sync() { obj[f.k] = lineClean(ed); changed(); ed.dispatchEvent(new CustomEvent('retitle', { bubbles: true })); }
    ed.addEventListener('input', sync);
    ed.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); return; }
      if ((e.metaKey || e.ctrlKey) && /^[biu]$/i.test(e.key)) { e.preventDefault(); document.execCommand({ b: 'bold', i: 'italic', u: 'underline' }[e.key.toLowerCase()]); sync(); }
    });
    ed.addEventListener('paste', function (e) { e.preventDefault(); var txt = (e.clipboardData || window.clipboardData).getData('text/plain').replace(/\s*\n\s*/g, ' '); document.execCommand('insertText', false, txt); });
    function btn(cmd, label, title) { return h('button', { type: 'button', class: 'line-b ' + cmd, title: title, 'aria-label': title, text: label, onmousedown: function (e) { e.preventDefault(); }, onclick: function () { ed.focus(); document.execCommand(cmd); sync(); } }); }
    return h('div', { class: 'line-wrap' }, h('div', { class: 'line-tools' }, btn('bold', 'B', 'Bold (Cmd/Ctrl+B)'), btn('italic', 'I', 'Italic (Cmd/Ctrl+I)'), btn('underline', 'U', 'Underline (Cmd/Ctrl+U)')), ed);
  }
  function renderField(f, obj) {
    var t = f.t;
    if (t === 'text' || t === 'url' || t === 'email' || t === 'date' || t === 'time' || t === 'number') return field(f.l, inputFor(f, obj, t === 'text' ? 'text' : t), f.hint);
    if (t === 'area') { var a = h('textarea', { required: f.req || null }); a.value = obj[f.k] || ''; a.addEventListener('input', function () { obj[f.k] = a.value; changed(); a.dispatchEvent(new CustomEvent('retitle', { bubbles: true })); }); return field(f.l, a, f.hint); }
    if (t === 'line') return field(f.l, lineEditor(f, obj), f.hint);
    if (t === 'select') {
      var sel = h('select'); f.opts.forEach(function (o) { var v = Array.isArray(o) ? o[0] : o, l = Array.isArray(o) ? o[1] : o; sel.appendChild(h('option', { value: v, text: l })); });
      if (obj[f.k] != null) sel.value = obj[f.k]; if (sel.value !== obj[f.k]) obj[f.k] = sel.value;
      sel.addEventListener('change', function () { obj[f.k] = sel.value; changed(); sel.dispatchEvent(new CustomEvent('retitle', { bubbles: true })); });
      return field(f.l, sel, f.hint);
    }
    if (t === 'bool') { var cb = h('input', { type: 'checkbox', checked: !!obj[f.k] }); cb.addEventListener('change', function () { obj[f.k] = cb.checked; changed(); }); return h('label', { class: 'toggle' }, cb, h('span', { class: 'sw', 'aria-hidden': 'true' }), h('span', { text: f.l })); }
    if (t === 'days') {
      var cur = (obj[f.k] || []).map(function (d) { return String(d).toUpperCase().slice(0, 3); });
      var box = h('div', { class: 'days' });
      DAYS.forEach(function (d) { var c = h('input', { type: 'checkbox', checked: cur.indexOf(d) >= 0 }); c.addEventListener('change', function () { obj[f.k] = DAYS.filter(function (x, i) { return box.querySelectorAll('input')[i].checked; }); changed(); }); box.appendChild(h('label', null, c, d.charAt(0) + d.slice(1).toLowerCase())); });
      return h('div', { class: 'fld' }, h('span', { text: f.l }), box, f.hint ? h('small', { text: f.hint }) : null);
    }
    if (t === 'tags') {
      if (!Array.isArray(obj[f.k])) obj[f.k] = [];
      var tw = h('div', { class: 'tags' }), ti = h('input', { placeholder: 'Add a tag…', 'aria-label': f.l });
      var draw = function () { tw.textContent = ''; obj[f.k].forEach(function (v, i) { tw.appendChild(h('span', { class: 'tag' }, v, h('button', { type: 'button', 'aria-label': 'Remove ' + v, text: '×', onclick: function () { obj[f.k].splice(i, 1); changed(); draw(); } }))); }); tw.appendChild(ti); };
      ti.addEventListener('keydown', function (e) { if ((e.key === 'Enter' || e.key === ',') && ti.value.trim()) { e.preventDefault(); obj[f.k].push(ti.value.trim().slice(0, 40)); ti.value = ''; changed(); draw(); ti.focus(); } });
      draw();
      return h('div', { class: 'fld' }, h('span', { text: f.l }), tw, f.hint ? h('small', { text: f.hint }) : null);
    }
    if (t === 'colour') {
      var cw = h('div', { class: 'colors', role: 'group', 'aria-label': f.l });
      COLOURS.forEach(function (c) { var b = h('button', { type: 'button', style: 'background:' + c, 'aria-label': 'Colour ' + c, 'aria-pressed': String(String(obj[f.k]).toUpperCase() === c) }); b.addEventListener('click', function () { obj[f.k] = c; changed(); [].forEach.call(cw.children, function (x) { x.setAttribute('aria-pressed', String(x === b)); }); }); cw.appendChild(b); });
      return h('div', { class: 'fld' }, h('span', { text: f.l }), cw);
    }
    if (t === 'photo') return photoField(f, obj);
    if (t === 'list') return listField(f, obj);
    return h('div');
  }

  function photoSrc(v) {
    if (!v) return '';
    if (PREVIEW[v]) return PREVIEW[v];
    if (/^uploads\/[A-Za-z0-9._-]+$/.test(v)) return '../content/' + v;
    if (/^https:\/\/images\.squarespace-cdn\.com\//.test(v)) return v.replace(/\?.*$/, '') + '?format=300w';
    return '';
  }
  function photoField(f, obj) {
    var pv, file = h('input', { type: 'file', accept: 'image/jpeg,image/png,image/webp,image/heic,image/heif' }), note = h('span', { class: 'new' });
    function draw() { var src = photoSrc(obj[f.k]); var n = src ? h('img', { class: 'pv', src: src, alt: '' }) : h('div', { class: 'pv none', text: 'No photo' }); if (pv) pv.replaceWith(n); pv = n; }
    draw();
    file.addEventListener('change', function () {
      var fl = file.files && file.files[0]; file.value = ''; if (!fl) return;
      note.textContent = 'Preparing photo…';
      resizeImage(fl, 1600).then(function (r) {
        var base = String(obj.name || obj.title || obj.caption || 'photo').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'photo';
        var path = 'uploads/' + base + '-' + todaySF().replace(/-/g, '') + '-' + Math.random().toString(36).slice(2, 6) + '.jpg';
        PENDING[path] = r.base64; PREVIEW[path] = r.dataUrl; obj[f.k] = path; changed(); draw(); note.textContent = 'New photo, saved when you publish.';
        pv.dispatchEvent(new CustomEvent('retitle', { bubbles: true }));
      }).catch(function (e) { note.textContent = ''; toast(e.message, true); });
    });
    var pick = h('button', { class: 'btn slate small', type: 'button', text: obj[f.k] ? 'Replace photo' : 'Upload photo', onclick: function () { file.click(); } });
    var rm = h('button', { class: 'link', type: 'button', text: 'Remove photo', onclick: function () { obj[f.k] = ''; changed(); draw(); note.textContent = ''; pv.dispatchEvent(new CustomEvent('retitle', { bubbles: true })); } });
    return h('div', { class: 'fld' }, h('span', { text: f.l }), h('div', { class: 'photo' }, pv, h('div', { class: 'pa' }, pick, rm, note, file)), f.hint ? h('small', { text: f.hint }) : null);
  }
  function resizeImage(file, max) {
    if (file.size > 25 * 1024 * 1024) return Promise.reject(new Error('That photo is over 25 MB. Please choose a smaller one.'));
    return new Promise(function (res, rej) {
      var url = URL.createObjectURL(file), im = new Image();
      im.onload = function () {
        var w = im.naturalWidth, hh = im.naturalHeight, s = Math.min(1, max / Math.max(w, hh));
        var c = document.createElement('canvas'); c.width = Math.round(w * s); c.height = Math.round(hh * s);
        var ctx = c.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height); ctx.drawImage(im, 0, 0, c.width, c.height);
        URL.revokeObjectURL(url);
        var dataUrl = c.toDataURL('image/jpeg', 0.85);
        res({ dataUrl: dataUrl, base64: dataUrl.split(',')[1] });
      };
      im.onerror = function () { URL.revokeObjectURL(url); rej(new Error('This browser can’t read that photo. Try a JPEG or PNG (on iPhone, Safari can convert HEIC photos).')); };
      im.src = url;
    });
  }

  /* Drag and drop: drag an item by its ⠿ handle to reorder it. Lists that share a "dnd" group (Staff: Leadership and each team)
     also accept items from each other, and dropping a person on a team's heading puts them in that team. Every such item also
     has a "Move to…" menu, which works on phones too. */
  var DRAG = null, DND_LISTS = [];
  function dndTargets(group) { DND_LISTS = DND_LISTS.filter(function (l) { return l.el.isConnected; }); return DND_LISTS.filter(function (l) { return l.group === group; }); }
  function dndMove(from, idx, to, at) {
    var x = from.arr.splice(idx, 1)[0];
    if (from.arr === to.arr && at > idx) at--;
    to.arr.splice(at == null ? to.arr.length : at, 0, x);
    changed();
    var redraw = dndTargets(from.group).concat([from, to]);
    redraw.forEach(function (l) { if (l.el.isConnected) l.draw(); });
    toast('Moved ' + (x.name || 'item') + ' to ' + to.label + '. Publish to update the site.');
  }
  function listField(f, obj) {
    if (!Array.isArray(obj[f.k])) obj[f.k] = [];
    var arr = obj[f.k], list = h('div', { class: 'list' });
    var me = f.dnd ? { group: f.dnd, arr: arr, el: list, label: f.dndLabel ? f.dndLabel(obj) : f.l, draw: function () { draw(); } } : null;
    if (me) DND_LISTS.push(me);
    var canDrag = !!(f.dnd || f.drag);
    if (canDrag) {
      list.addEventListener('dragover', function (e) { if (!DRAG || !(DRAG.list === me || (me && DRAG.group === me.group) || DRAG.arr === arr)) return; e.preventDefault(); list.classList.add('drop-on'); });
      list.addEventListener('dragleave', function (e) { if (!list.contains(e.relatedTarget)) list.classList.remove('drop-on'); });
      list.addEventListener('drop', function (e) {
        list.classList.remove('drop-on'); if (!DRAG) return;
        var it = e.target.closest && e.target.closest('.item'); if (it && it.parentNode !== list) return;   // dropped inside a nested list: that list handles it
        e.preventDefault(); e.stopPropagation();
        var at = arr.length;
        if (it) { var r = it.getBoundingClientRect(); at = +it.dataset.i + (e.clientY > r.top + r.height / 2 ? 1 : 0); }
        var to = me || { arr: arr, draw: function () { draw(); }, el: list, label: f.l, group: null };
        var from = DRAG.list || to; var d = DRAG; DRAG = null;
        if (from.arr === to.arr && (at === d.idx || at === d.idx + 1)) return;
        dndMove(from, d.idx, to, at);
      });
    }
    function itemTitle(x) { return f.title ? f.title(x) : (x.name || x.title || x.question || x.label || 'New item'); }
    function draw(openIdx) {
      list.textContent = '';
      if (!arr.length) list.appendChild(h('p', { class: 'empty', text: 'Nothing here yet.' }));
      arr.forEach(function (x, i) {
        var thumbF = f.fields.filter(function (q) { return q.t === 'photo'; })[0];
        var ttl = h('span', { class: 'ttl' }), thumb = null;
        function retitle() {
          ttl.textContent = ''; ttl.appendChild(document.createTextNode(itemTitle(x) || 'New item'));
          var sb = f.sub ? f.sub(x) : ''; if (sb) ttl.appendChild(h('small', { text: sb }));
          if (thumbF) { var src = photoSrc(x[thumbF.k]); var n = src ? h('img', { class: 'thumb', src: src, alt: '' }) : h('span', { class: 'thumb ini', text: (itemTitle(x) || '?').split(/\s+/).map(function (w) { return w[0] || ''; }).join('').slice(0, 2).toUpperCase() }); if (thumb) thumb.replaceWith(n); thumb = n; }
        }
        var up = h('button', { class: 'ib', type: 'button', 'aria-label': 'Move up', text: '↑', disabled: i === 0 || null, onclick: function (e) { e.stopPropagation(); arr.splice(i - 1, 0, arr.splice(i, 1)[0]); changed(); draw(); } });
        var dn = h('button', { class: 'ib', type: 'button', 'aria-label': 'Move down', text: '↓', disabled: i === arr.length - 1 || null, onclick: function (e) { e.stopPropagation(); arr.splice(i + 1, 0, arr.splice(i, 1)[0]); changed(); draw(); } });
        var del = h('button', { class: 'ib del', type: 'button', 'aria-label': 'Delete', text: '✕', onclick: function (e) { e.stopPropagation(); if (confirm('Delete “' + (itemTitle(x) || 'this item') + '”? It disappears from the site when you publish.')) { arr.splice(i, 1); changed(); draw(); } } });
        var item = h('div', { class: 'item' + (i === openIdx ? '' : ' closed'), 'data-i': String(i) });
        var grip = null;
        if (canDrag) {
          grip = h('span', { class: 'grip', title: 'Drag to move', 'aria-hidden': 'true', text: '⠿', draggable: 'true' });
          grip.addEventListener('dragstart', function (e) { DRAG = { list: me, group: me && me.group, arr: arr, idx: i }; item.classList.add('dragging'); try { e.dataTransfer.setData('text/plain', itemTitle(x) || 'item'); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setDragImage(item, 20, 20); } catch (err) {} });
          grip.addEventListener('dragend', function () { item.classList.remove('dragging'); DRAG = null; document.querySelectorAll('.drop-on').forEach(function (n) { n.classList.remove('drop-on'); }); });
          grip.addEventListener('click', function (e) { e.stopPropagation(); });
        }
        // a team heading accepts people dropped on it (lists nested inside items with a matching group)
        var nested = f.fields.filter(function (q) { return q.t === 'list' && q.dnd; })[0];
        var header = h('header', { role: 'button', tabindex: '0', 'aria-expanded': String(i === openIdx), onclick: function () { var c = item.classList.toggle('closed'); header.setAttribute('aria-expanded', String(!c)); }, onkeydown: function (e) { if (e.target === header && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); header.click(); } } });
        retitle();
        if (nested) {
          header.addEventListener('dragover', function (e) { if (DRAG && DRAG.group === nested.dnd && DRAG.arr !== x[nested.k]) { e.preventDefault(); header.classList.add('drop-on'); } });
          header.addEventListener('dragleave', function () { header.classList.remove('drop-on'); });
          header.addEventListener('drop', function (e) {
            header.classList.remove('drop-on'); if (!DRAG || DRAG.group !== nested.dnd) return; e.preventDefault(); e.stopPropagation();
            if (!Array.isArray(x[nested.k])) x[nested.k] = [];
            var d = DRAG; DRAG = null;
            dndMove(d.list, d.idx, { arr: x[nested.k], el: list, draw: function () { draw(i); }, label: nested.dndLabel ? nested.dndLabel(x) : nested.l, group: nested.dnd }, null);
            draw(i);
          });
        }
        if (grip) header.appendChild(grip);
        header.appendChild(h('span', { class: 'chev', 'aria-hidden': 'true', text: '›' }));
        if (thumb) header.appendChild(thumb);
        header.appendChild(ttl); header.appendChild(h('span', { class: 'tools' }, up, dn, del));
        var body = h('div', { class: 'body' }, fieldsFor(f.fields, x));
        if (me) {   // "Move to…" (also works on phones, where dragging doesn't)
          var mv = h('select', { 'aria-label': 'Move ' + (itemTitle(x) || 'this person') + ' to another group' });
          mv.addEventListener('focus', function () {
            mv.textContent = ''; mv.appendChild(h('option', { value: '', text: 'Move to…' }));
            dndTargets(me.group).forEach(function (l, k) { if (l.arr !== arr) mv.appendChild(h('option', { value: String(k), text: l.label })); });
          });
          mv.appendChild(h('option', { value: '', text: 'Move to…' }));
          mv.addEventListener('change', function () { var t = dndTargets(me.group)[+mv.value]; if (mv.value !== '' && t) dndMove(me, i, t, null); });
          body.appendChild(h('div', { class: 'moveto' }, mv));
        }
        body.addEventListener('retitle', function () { var old = thumb; retitle(); if (old && old !== thumb && !old.parentNode) header.insertBefore(thumb, ttl); });
        item.appendChild(header); item.appendChild(body); list.appendChild(item);
      });
    }
    draw();
    var add = h('button', { class: 'btn ghost small add', type: 'button', 'data-tour': 'add', text: '+ ' + (f.add || 'Add'), onclick: function () { arr.push(JSON.parse(JSON.stringify(f.blank || {}))); changed(); draw(arr.length - 1); var last = list.lastChild; if (last) { var inp = last.querySelector('input,textarea,select'); if (inp) inp.focus(); last.scrollIntoView({ block: 'nearest' }); } } });
    return h('div', { class: ((f.k === 'members' && obj.name !== undefined) || (f.k === 'items' && obj.title !== undefined)) ? 'sublist' : '' }, h('div', { class: 'fld', style: 'margin-bottom:8px' }, h('span', { text: f.l })), list, add);
  }

  /* ------------------------------------------------------------------ validation + save */
  function validate(fields, obj, path, errs) {
    fields.forEach(function (f) {
      var v = obj[f.k];
      if (f.t === 'list') { (v || []).forEach(function (x, i) { validate(f.fields, x, (f.title ? f.title(x) : (x.name || x.title || x.question || x.label || (f.l + ' #' + (i + 1)))), errs); }); return; }
      if (f.req && (v == null || String(v).trim() === '')) errs.push(path + ': “' + f.l + '” is required.');
      if (f.t === 'url' && v && !/^https?:\/\/[^\s<>"]+$/i.test(String(v).trim())) errs.push(path + ': “' + f.l + '” must be a web link starting with https://');
      if (f.t === 'email' && v && !/^[^\s@<>"]+@[^\s@<>"]+\.[a-z]{2,}$/i.test(String(v).trim())) errs.push(path + ': “' + f.l + '” isn’t a valid email address.');
      if (f.t === 'number' && v !== '' && v != null && (isNaN(+v) || +v < 0)) errs.push(path + ': “' + f.l + '” must be a number.');
    });
    if (obj.start && obj.end && /^\d{4}-/.test(obj.start) && obj.end < obj.start && obj.cost !== undefined) errs.push(path + ': the last day is before the first day.');
    return errs;
  }
  function usedPhotos(o, out) { if (Array.isArray(o)) o.forEach(function (x) { usedPhotos(x, out); }); else if (o && typeof o === 'object') Object.keys(o).forEach(function (k) { var v = o[k]; if (typeof v === 'string' && PENDING[v]) out[v] = 1; else usedPhotos(v, out); }); return out; }
  function save() {
    if (CUR === 'visual') return visualPublish();
    if (CUR === 'blog') return blogSave();
    var s = SECTIONS.filter(function (x) { return x.id === CUR; })[0]; if (!s || !s.file) return;
    var errs = validate(s.fields, DATA, s.title, []);
    if (s.check) errs = errs.concat(s.check(DATA));
    if (!errs.length && s.warn) { var w = s.warn(DATA); if (w.length && !confirm(w.join('\n\n') + '\n\nPublish anyway? (Press Cancel to fix the dates.)')) return; }
    if (errs.length) { toast(errs[0], true); return; }
    var btn = shellEls.saveBtn, label = saveLabel(s); busy(btn, true, PRACTICE ? 'Practising…' : (label === 'Submit for approval' ? 'Submitting…' : 'Publishing…'));
    var photos = {}; Object.keys(usedPhotos(DATA, {})).forEach(function (p) { photos[p] = PENDING[p]; });
    store.save('content/' + s.file, JSON.stringify(DATA, null, 2) + '\n', s.title, SHA, photos).then(function (r) {
      PENDING = {}; setDirty(false); busy(btn, false, label);
      if (r.practice) { toast(r.published ? 'Practice: this would now be published.' : 'Practice: this would now be sent for approval.'); return; }
      if (!r.published) { toast('Sent for approval. ' + (r.reviewers ? 'We’ll email ' + r.reviewers + '.' : '')); refreshWaiting(); return; }
      toast('Published. It’ll be live in about 1–2 minutes.');
      return store.read('content/' + s.file).then(function (f) { SHA = f.sha; watchBuild(r.commit); });
    }).catch(function (e) {
      busy(btn, false, label);
      if (!SERVICE && e.status === 401) { logout('The GitHub key was rejected. It may have expired. Log in again, or ask the admin owner to replace the key.'); return; }
      if (e.status === 401) return;
      toast(e.conflict || e.status === 409 ? e.message : 'Couldn’t save: ' + e.message, true);
    });
  }
  function watchBuild(sha) {
    var box = document.getElementById('pubstatus'); if (!box) return;
    var st = h('div', { class: 'status', role: 'status' }, h('span', { class: 'sp' }), h('span', { text: 'Publishing your change… This usually takes 1–2 minutes. You can keep working or leave this page.' }));
    box.textContent = ''; box.appendChild(st);
    var tries = 0, t0 = Date.now();
    function done(ok, msg) { st.className = 'status ' + (ok ? 'done' : 'fail'); st.lastChild.textContent = msg; }
    function poll() {
      var req = SERVICE ? api('GET', '/build?since=' + encodeURIComponent(new Date(t0 - 15000).toISOString())).then(function (r) { var b = r.build; return b && b.unavailable ? 'skip' : (b || null); })
        : (!CAN_ACTIONS ? Promise.resolve('skip') : gh('GET', '/repos/' + REPO + '/actions/runs?head_sha=' + sha + '&per_page=1').then(function (r) { var run = r.workflow_runs && r.workflow_runs[0]; return run ? { status: run.status, conclusion: run.conclusion } : null; }));
      req.then(function (run) {
        if (run === 'skip') { setTimeout(function () { done(true, 'Saved. Your change should be live now. If you don’t see it, refresh the page (Cmd+Shift+R on a Mac, Ctrl+Shift+R on Windows).'); }, 75000); return; }
        if (run && run.status === 'completed') {
          if (run.conclusion === 'success') setTimeout(function () { done(true, 'Live on the site. If you don’t see it yet, refresh the page (Cmd+Shift+R on a Mac, Ctrl+Shift+R on Windows); browsers can show the old version for a few minutes.'); }, 30000);
          else done(false, 'The site couldn’t rebuild with this change. Your edit is saved; let the site manager know.');
          return;
        }
        if (++tries < 40) setTimeout(poll, 6000); else done(true, 'Saved. It’s taking a while to publish; check the site in a few minutes.');
      }).catch(function (e) { if (!SERVICE && (e.status === 403 || e.status === 404)) { CAN_ACTIONS = false; poll(); } else if (++tries < 40) setTimeout(poll, 8000); });
    }
    setTimeout(poll, 8000);
  }


  /* ------------------------------------------------------------------ visual editor
     The real page opens in a frame. Text and photos that come from the admin content are marked by the site build
     (data-edit="file|path", data-edit-img="file|path"). Click one to change it right on the page: the frame is the
     preview. Changes are kept as a draft in this browser (autosave) until you publish; publishing saves them through
     the same route as the forms (history, undo, approvals and practice mode all apply). Layout and navigation can't
     be changed here, only the words and photos. */
  var VE = null, VE_DRAW_ALL = null;   // { page, changes: {key: value}, orig: {key: value}, photos: {path: base64}, frame }
  var VE_FILES = {};
  SECTIONS.forEach(function (s) { if (s.file && !VE_FILES[s.file]) VE_FILES[s.file] = s.title; });
  function veDraftKey(page) { return 'vdraft.' + norm(ME) + '.' + (page || 'home'); }
  function veSaveDraft() {
    if (!VE) return;
    var n = Object.keys(VE.changes).length;
    setDirty(n > 0);
    shellEls.saveSt.textContent = n ? (PRACTICE ? 'Practice: ' : '') + n + (n === 1 ? ' change' : ' changes') + ' on this page, saved as a draft in this browser. Not live until you publish.' : '';
    if (!n) { try { localStorage.removeItem('ywamadmin.' + veDraftKey(VE.page)); } catch (e) {} return; }
    var photos = {}; Object.keys(VE.changes).forEach(function (k) { var v = VE.changes[k]; if (VE.photos[v]) photos[v] = VE.photos[v]; });
    var draft = JSON.stringify({ at: Date.now(), changes: VE.changes, orig: VE.orig, photos: photos });
    try { localStorage.setItem('ywamadmin.' + veDraftKey(VE.page), draft); }
    catch (e) { try { localStorage.setItem('ywamadmin.' + veDraftKey(VE.page), JSON.stringify({ at: Date.now(), changes: VE.changes, orig: VE.orig, photos: {} })); } catch (e2) {} }
  }
  function veLoadDraft(page) { try { return JSON.parse(localStorage.getItem('ywamadmin.' + veDraftKey(page)) || 'null'); } catch (e) { return null; } }
  function veClean(s) { return String(s || '').replace(/\s+/g, ' ').trim(); }

  /* Editable wording: only bold, italic and line breaks are kept (the site build checks again). */
  function veInline(root) {
    var out = '';
    (function walk(n) {
      [].forEach.call(n.childNodes, function (c) {
        if (c.nodeType === 3) { out += c.nodeValue.replace(/[&<>]/g, function (m) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;' }[m]; }); return; }
        if (c.nodeType !== 1) return;
        if (c.tagName === 'BR') { out += '<br>'; return; }
        var w = { B: 'strong', STRONG: 'strong', I: 'em', EM: 'em' }[c.tagName];
        if (w) { out += '<' + w + '>'; walk(c); out += '</' + w + '>'; } else walk(c);
      });
    })(root);
    return out.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').replace(/<(strong|em)>\s*<\/\1>/g, '').replace(/(\s*<br>\s*)+$/, '').trim();
  }
  function veSafe(html) { var d = new DOMParser().parseFromString('<div>' + String(html || '') + '</div>', 'text/html').body.firstChild; return d ? veInline(d) : ''; }
  function renderVisual() {
    var main = shellEls.main; main.textContent = '';
    shellEls.saveBtn.textContent = SERVICE && ROLE() !== 'admin' ? 'Submit for approval' : 'Publish';
    main.appendChild(top('Visual editor', 'Click any outlined text or photo on the page to change it. What you see in the frame is the preview. Nothing goes live until you press Publish.', []));
    main.appendChild(howto('visual'));
    var pages = h('select', { 'aria-label': 'Page' });
    var devs = h('div', { class: 've-devs', role: 'group', 'aria-label': 'Preview size' });
    [['desktop', 'Desktop'], ['tablet', 'Tablet'], ['phone', 'Phone']].forEach(function (d, i) {
      devs.appendChild(h('button', { type: 'button', class: 've-dev', 'aria-pressed': i === 0 ? 'true' : 'false', 'data-dev': d[0], text: d[1], onclick: function (e) {
        [].forEach.call(devs.children, function (b) { b.setAttribute('aria-pressed', b === e.currentTarget ? 'true' : 'false'); });
        wrap.setAttribute('data-dev', d[0]);
      } }));
    });
    var count = h('span', { class: 've-count', role: 'status' });
    var bar = h('div', { class: 've-bar' }, h('label', { class: 've-page' }, h('span', { text: 'Page' }), pages), devs, count);
    var draftBox = h('div', { id: 've-draft' });
    var frame = h('iframe', { class: 've-frame', title: 'Page preview: click outlined text or photos to edit' });
    var wrap = h('div', { class: 've-wrap', 'data-dev': 'desktop' }, frame);
    var file = h('input', { type: 'file', accept: 'image/jpeg,image/png,image/webp,image/heic,image/heif', style: 'display:none' });
    main.appendChild(h('div', { id: 'pubstatus' }));
    main.appendChild(bar); main.appendChild(draftBox); main.appendChild(wrap); main.appendChild(file);
    main.appendChild(h('p', { class: 'hint', text: 'Change any wording or photo on the page here. The menu and footer are shared by every page, so a change there shows everywhere. To add or remove items, change links or dates, or hide a section, use the sections in the menu.' }));
    var allBox = h('details', { class: 'panel ve-all' });
    main.appendChild(allBox);
    function drawAll() {
      allBox.textContent = '';
      var t = (VE && VE.pt && VE.pt.text) || {}, im = (VE && VE.pt && VE.pt.img) || {}, ids = Object.keys(t), iids = Object.keys(im);
      allBox.appendChild(h('summary', { text: 'All wording and photo changes across the site (' + (ids.length + iids.length) + ')' }));
      if (!ids.length && !iids.length) { allBox.appendChild(h('p', { class: 'hint', text: 'Nothing has been changed yet: every page shows its original wording.' })); return; }
      allBox.appendChild(h('p', { class: 'hint', text: 'Reset puts the original back (it goes live when you publish).' }));
      var ul = h('ul', { class: 've-all-list' });
      ids.sort(function (a, b) { return String(t[b].at || '').localeCompare(String(t[a].at || '')); }).forEach(function (id) {
        var e = t[id], pending = VE.changes['pt|' + id] === '__reset__';
        ul.appendChild(h('li', null, h('div', null, h('b', { text: (id.split('|')[0] === 'site' ? 'Every page' : (id.split('|')[0] === 'home' ? 'Home' : id.split('|')[0] + '/')) + ': ' }), String(veSafe(e.v)).replace(/<[^>]+>/g, '').slice(0, 120),
          h('small', { text: ' (was: “' + String(veSafe(e.o)).replace(/<[^>]+>/g, '').slice(0, 80) + '” · ' + (e.by || '') + (e.at ? ', ' + e.at : '') + ')' })),
          h('button', { class: 'btn ghost small', type: 'button', text: pending ? 'Will reset' : 'Reset', disabled: pending || null, onclick: function () { VE.changes['pt|' + id] = '__reset__'; veSaveDraft(); drawAll(); } })));
      });
      iids.forEach(function (id) {
        var e = im[id], pending = VE.changes['ptimg|' + id] === '__reset__';
        ul.appendChild(h('li', null, h('div', null, h('b', { text: (id.split('|')[0] === 'home' ? 'Home' : id.split('|')[0] + '/') + ': ' }), 'photo replaced', h('small', { text: ' (' + (e.by || '') + (e.at ? ', ' + e.at : '') + ')' })),
          h('button', { class: 'btn ghost small', type: 'button', text: pending ? 'Will reset' : 'Original photo', disabled: pending || null, onclick: function () { VE.changes['ptimg|' + id] = '__reset__'; veSaveDraft(); drawAll(); } })));
      });
      allBox.appendChild(ul);
    }
    VE_DRAW_ALL = drawAll;

    fetch(SITE.replace(/^https:\/\/[^/]+/, '..') + 'sections.json?t=' + Date.now(), { cache: 'no-store' }).then(function (r) { return r.json(); }).catch(function () { return { pages: [] }; }).then(function (d) {
      var list = (d.pages || []).map(function (p) { return [p.path, p.page]; });
      if (!list.some(function (p) { return p[0] === ''; })) list.unshift(['', 'Home']);
      [['blog/', 'Blog (list page)'], ['privacy/', 'Privacy']].forEach(function (x) { if (!list.some(function (p) { return p[0] === x[0]; })) list.push(x); });
      list.forEach(function (p) { pages.appendChild(h('option', { value: p[0], text: p[1] })); });
      pages.value = (VE && VE.page != null) ? VE.page : '';
      open(pages.value);
    });
    pages.addEventListener('change', function () {
      if (VE && Object.keys(VE.changes).length && !PRACTICE && !confirm('Your changes on this page are kept as a draft. Switch page? (Come back to this page to publish them.)')) { pages.value = VE.page; return; }
      open(pages.value);
    });

    function open(page) {
      VE = { page: page, changes: {}, orig: {}, photos: {}, frame: frame, pt: { text: {}, img: {} } };
      store.read('content/page_text.json').then(function (f) { try { var d = JSON.parse((f.pending && f.pending.content) || f.text || '{}'); VE.pt = { text: d.text || {}, img: d.img || {} }; } catch (e) {} if (VE_DRAW_ALL) VE_DRAW_ALL(); }).catch(function () { if (VE_DRAW_ALL) VE_DRAW_ALL(); });
      setDirty(false); count.textContent = 'Loading the page…'; draftBox.textContent = '';
      frame.src = SITE.replace(/^https:\/\/[^/]+/, '..') + page + '?edit=' + Date.now();
    }
    frame.addEventListener('load', function () {
      var doc; try { doc = frame.contentDocument; } catch (e) { doc = null; }
      if (!doc || !doc.body) { count.textContent = 'This page can’t be edited here.'; return; }
      var st = doc.createElement('style');
      st.textContent = '[data-edit]{outline:1px dashed rgba(1,188,222,.75)!important;outline-offset:2px;cursor:text!important}' +
        '[data-edit]:hover{outline:2px solid #01BCDE!important}[data-edit]:focus{outline:2px solid #24373D!important;background:rgba(1,188,222,.08)}' +
        '[data-edit].ve-changed,img[data-edit-img].ve-changed{box-shadow:0 0 0 3px #F5B700!important}' +
        'img[data-edit-img]{cursor:pointer!important;outline:2px dashed rgba(1,188,222,.75)!important;outline-offset:-2px}img[data-edit-img]:hover{outline:3px solid #01BCDE!important}' +
        '[data-pt]{outline:1px dashed rgba(1,188,222,.5)!important;outline-offset:2px;cursor:text!important}[data-pt]:hover{outline:2px solid #01BCDE!important}[data-pt]:focus{outline:2px solid #24373D!important;background:rgba(1,188,222,.08)}' +
        '[data-pt].ve-changed,img[data-pt-img].ve-changed{box-shadow:0 0 0 3px #F5B700!important}img[data-pt-img]{cursor:pointer!important;outline:2px dashed rgba(1,188,222,.5)!important;outline-offset:-2px}img[data-pt-img]:hover{outline:3px solid #01BCDE!important}' +
        '.ve-float{position:fixed;z-index:2147483647;display:flex;gap:4px;padding:5px;background:#24373D;border-radius:8px;box-shadow:0 6px 20px rgba(0,0,0,.25);font:500 13px system-ui,sans-serif}' +
        '.ve-float button{border:0;border-radius:5px;background:transparent;color:#fff;padding:6px 10px;font:inherit;cursor:pointer}.ve-float button:hover{background:rgba(255,255,255,.15)}.ve-float button.on{background:#01BCDE;color:#24373D}' +
        '.rv{opacity:1!important;transform:none!important}.chat7,.su-pop{display:none!important}';
      doc.head.appendChild(st);
      var els = doc.querySelectorAll('[data-edit]'), imgs = doc.querySelectorAll('img[data-edit-img]');
      [].forEach.call(els, function (el) { var k = el.getAttribute('data-edit'); if (!(k in VE.orig)) VE.orig[k] = veClean(el.textContent); });
      [].forEach.call(imgs, function (el) { var k = el.getAttribute('data-edit-img'); if (!(k in VE.orig)) VE.orig[k] = 'uploads/' + (el.getAttribute('src') || '').split('/').pop(); });
      var pts = doc.querySelectorAll('[data-pt]'), pimgs = doc.querySelectorAll('img[data-pt-img]');
      [].forEach.call(pts, function (el) { var k = 'pt|' + el.getAttribute('data-pt'); if (!(k in VE.orig)) VE.orig[k] = veInline(el); });
      [].forEach.call(pimgs, function (el) { var k = 'ptimg|' + el.getAttribute('data-pt-img'); if (!(k in VE.orig)) VE.orig[k] = 'current'; });
      var n = els.length + imgs.length + pts.length + pimgs.length;
      count.textContent = n ? n + ' editable items on this page' : 'Nothing on this page comes from the admin yet. Use the sections in the menu.';
      // links and page scripts don't run while editing
      (doc.defaultView || doc).addEventListener('click', function (e) {
        if (e.target.closest && e.target.closest('.ve-float')) return;
        var ed = e.target.closest && e.target.closest('[data-edit]'), im = e.target.closest && e.target.closest('img[data-edit-img]');
        var pt = !ed && e.target.closest && e.target.closest('[data-pt]'), pim = !im && e.target.closest && e.target.closest('img[data-pt-img]');
        if (!ed && !im && !pt && !pim && doc.elementsFromPoint) {      // photos under a shading layer or a link: look beneath the click
          var under = doc.elementsFromPoint(e.clientX, e.clientY);
          for (var u = 0; u < under.length; u++) {
            if (under[u].matches('img[data-edit-img]')) { im = under[u]; break; }
            if (under[u].matches('img[data-pt-img]')) { pim = under[u]; break; }
            if (under[u].matches('img')) break;
          }
        }
        var a = e.target.closest && e.target.closest('a[href]');   // tabs, accordions and flip cards still work, so hidden text can be reached
        if (a || ed || im || pt || pim) { e.preventDefault(); e.stopPropagation(); }
        if (im) return pickPhoto(im);
        if (ed) return startEdit(ed);
        if (pim) return photoMenu(pim);
        if (pt) return startRich(pt);
      }, true);
      doc.addEventListener('submit', function (e) { e.preventDefault(); }, true);
      // restore an autosaved draft
      var dr = veLoadDraft(VE.page);
      if (dr && dr.changes && Object.keys(dr.changes).length) {
        draftBox.textContent = '';
        draftBox.appendChild(h('div', { class: 'notice warn' }, h('b', { text: 'Unsaved draft. ' }), 'You have ' + Object.keys(dr.changes).length + ' change(s) on this page from ' + ago(dr.at) + ' that were never published. ',
          h('button', { class: 'btn small', type: 'button', text: 'Restore them', onclick: function () { applyDraft(dr); draftBox.textContent = ''; } }), ' ',
          h('button', { class: 'btn ghost small', type: 'button', text: 'Throw them away', onclick: function () { try { localStorage.removeItem('ywamadmin.' + veDraftKey(VE.page)); } catch (e) {} draftBox.textContent = ''; } })));
      }
    });
    function sameKey(doc, k) { return doc.querySelectorAll('[data-edit="' + k.replace(/"/g, '') + '"]'); }
    function mark(k, v) {
      if (veClean(v) === VE.orig[k]) delete VE.changes[k]; else VE.changes[k] = v;
      veSaveDraft();
    }
    function startEdit(el) {
      if (el.isContentEditable) return;
      var doc = frame.contentDocument, k = el.getAttribute('data-edit');
      try { el.contentEditable = 'plaintext-only'; } catch (e) { el.contentEditable = 'true'; }
      if (el.contentEditable !== 'plaintext-only') el.contentEditable = 'true';
      el.spellcheck = true; el.focus();
      var r = doc.createRange(); r.selectNodeContents(el); var sel = doc.getSelection(); sel.removeAllRanges(); sel.addRange(r);
      function key(e) { if (e.key === 'Enter') { e.preventDefault(); el.blur(); } if (e.key === 'Escape') { el.textContent = VE.changes[k] != null ? VE.changes[k] : VE.orig[k]; el.blur(); } }
      function input() { var v = veClean(el.textContent); [].forEach.call(sameKey(doc, k), function (x) { if (x !== el) x.textContent = v; }); }
      function done() {
        el.removeEventListener('keydown', key); el.removeEventListener('input', input); el.removeEventListener('blur', done);
        el.contentEditable = 'false'; el.removeAttribute('contenteditable');
        var v = veClean(el.textContent);
        if (!v) { v = VE.changes[k] != null ? VE.changes[k] : VE.orig[k]; toast('That can’t be empty. To remove an item, use its section in the menu.', true); }
        [].forEach.call(sameKey(doc, k), function (x) { x.textContent = v; x.classList.toggle('ve-changed', v !== VE.orig[k]); });
        mark(k, v);
      }
      el.addEventListener('keydown', key); el.addEventListener('input', input); el.addEventListener('blur', done);
    }
    function floatBar(doc, el, buttons) {
      [].forEach.call(doc.querySelectorAll('.ve-float'), function (x) { x.remove(); });
      var bar = doc.createElement('div'); bar.className = 've-float';
      buttons.filter(Boolean).forEach(function (b) {
        var btn = doc.createElement('button'); btn.type = 'button'; btn.textContent = b[0]; btn.title = b[1];
        btn.addEventListener('mousedown', function (e) { e.preventDefault(); });
        btn.addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); b[2](btn); });
        bar.appendChild(btn);
      });
      doc.body.appendChild(bar);
      var r = el.getBoundingClientRect(), vh = doc.defaultView.innerHeight, vw = doc.defaultView.innerWidth;
      var top = r.top - bar.offsetHeight - 8; if (top < 8) top = Math.min(vh - bar.offsetHeight - 8, r.bottom + 8);
      bar.style.top = top + 'px'; bar.style.left = Math.max(8, Math.min(r.left, vw - bar.offsetWidth - 8)) + 'px';
      return bar;
    }
    function samePt(doc, id) { return doc.querySelectorAll('[data-pt="' + id.replace(/"/g, '') + '"]'); }
    function ptOriginal(id) { var e = VE.pt.text[id]; return e && e.o ? veSafe(e.o) : null; }
    function startRich(el) {
      if (el.isContentEditable) return;
      var doc = frame.contentDocument, id = el.getAttribute('data-pt'), k = 'pt|' + id;
      var before = el.innerHTML, overridden = el.hasAttribute('data-pt-o') || !!VE.pt.text[id];
      el.contentEditable = 'true'; el.spellcheck = true; el.focus();
      var r = doc.createRange(); r.selectNodeContents(el); var sel = doc.getSelection(); sel.removeAllRanges(); sel.addRange(r);
      var bar = floatBar(doc, el, [
        ['B', 'Bold', function () { doc.execCommand('bold'); }],
        ['I', 'Italic', function () { doc.execCommand('italic'); }],
        (overridden || VE.changes[k] != null) ? ['Reset to original', 'Put the original wording back', function () { reset(); }] : null,
        ['Done', 'Finish editing', function () { el.blur(); }]]);
      function key(e) {
        if (e.key === 'Enter' && e.shiftKey) { e.preventDefault(); doc.execCommand('insertLineBreak'); return; }
        if (e.key === 'Enter') { e.preventDefault(); el.blur(); }
        if (e.key === 'Escape') { el.innerHTML = before; el.blur(); }
      }
      function input() { var v = el.innerHTML; [].forEach.call(samePt(doc, id), function (x) { if (x !== el) x.innerHTML = v; }); }
      function cleanup() { el.removeEventListener('keydown', key); el.removeEventListener('input', input); el.removeEventListener('blur', done); el.contentEditable = 'false'; el.removeAttribute('contenteditable'); if (bar.parentNode) bar.remove(); }
      function done() {
        cleanup();
        var v = veInline(el);
        if (!v.replace(/<[^>]+>/g, '').trim()) { el.innerHTML = before; [].forEach.call(samePt(doc, id), function (x) { x.innerHTML = before; }); toast('That can’t be empty. To hide a whole section, use Show or hide sections.', true); return; }
        [].forEach.call(samePt(doc, id), function (x) { x.innerHTML = v; x.classList.toggle('ve-changed', v !== VE.orig[k]); });
        if (v === VE.orig[k]) delete VE.changes[k]; else VE.changes[k] = v;
        veSaveDraft();
      }
      function reset() {
        cleanup();
        var o = ptOriginal(id), wasLive = el.hasAttribute('data-pt-o') || !!VE.pt.text[id];
        if (wasLive) {
          VE.changes[k] = '__reset__';
          [].forEach.call(samePt(doc, id), function (x) { if (o != null) x.innerHTML = o; x.classList.add('ve-changed'); });
          toast(o != null ? 'The original wording is back. Publish to make it live.' : 'The original wording comes back when you publish.');
        } else {
          delete VE.changes[k];
          [].forEach.call(samePt(doc, id), function (x) { x.innerHTML = VE.orig[k]; x.classList.remove('ve-changed'); });
        }
        veSaveDraft();
      }
      el.addEventListener('keydown', key); el.addEventListener('input', input); el.addEventListener('blur', done);
    }
    function photoMenu(im) {
      var doc = frame.contentDocument, id = im.getAttribute('data-pt-img'), k = 'ptimg|' + id;
      var changed = !!VE.pt.img[id] || (VE.changes[k] != null && VE.changes[k] !== '__reset__');
      var bar = floatBar(doc, im, [
        ['Replace photo', 'Choose a new photo', function () { bar.remove(); pickPhoto(im); }],
        changed ? ['Original photo', 'Put the original photo back', function () {
          bar.remove();
          var name = id.split('|img:')[1] || '', orig = new URL(SITE.replace(/^https:\/\/[^/]+/, '..') + 'assets/img/' + name, location.href).href;
          [].forEach.call(doc.querySelectorAll('img[data-pt-img="' + id.replace(/"/g, '') + '"]'), function (x) { x.removeAttribute('srcset'); x.removeAttribute('sizes'); x.src = orig; x.classList.add('ve-changed'); });
          if (VE.pt.img[id]) VE.changes[k] = '__reset__'; else delete VE.changes[k];
          veSaveDraft();
        }] : null,
        ['Cancel', 'Close', function () { bar.remove(); }]]);
    }
    var photoTarget = null;
    function pickPhoto(im) { photoTarget = im; file.click(); }
    file.addEventListener('change', function () {
      var fl = file.files && file.files[0]; file.value = ''; if (!fl || !photoTarget) return;
      var im = photoTarget, isPt = !im.hasAttribute('data-edit-img'), id = im.getAttribute(isPt ? 'data-pt-img' : 'data-edit-img'), k = isPt ? 'ptimg|' + id : id, attr = isPt ? 'data-pt-img' : 'data-edit-img';
      toast('Preparing photo…');
      resizeImage(fl, 1600).then(function (r) {
        var path = 'uploads/photo-' + todaySF().replace(/-/g, '') + '-' + Math.random().toString(36).slice(2, 6) + '.jpg';
        VE.photos[path] = r.base64; PENDING[path] = r.base64; PREVIEW[path] = r.dataUrl;
        [].forEach.call(frame.contentDocument.querySelectorAll('img[' + attr + '="' + id.replace(/"/g, '') + '"]'), function (x) { x.removeAttribute('srcset'); x.removeAttribute('sizes'); x.src = r.dataUrl; x.classList.add('ve-changed'); });
        if (isPt) { VE.changes[k] = path; veSaveDraft(); } else mark(k, path); toast('New photo in place. It goes live when you publish.');
      }).catch(function (e) { toast(e.message, true); });
    });
    function applyDraft(dr) {
      var doc = frame.contentDocument;
      Object.keys(dr.photos || {}).forEach(function (p) { VE.photos[p] = dr.photos[p]; PENDING[p] = dr.photos[p]; });
      Object.keys(dr.changes).forEach(function (k) {
        var v = dr.changes[k];
        if (/^pt\|/.test(k)) {
          var pid = k.slice(3), html = v === '__reset__' ? ptOriginal(pid) : veSafe(v);
          if (html != null) [].forEach.call(samePt(doc, pid), function (x) { x.innerHTML = html; x.classList.add('ve-changed'); });
          VE.changes[k] = v; return;
        }
        if (/^ptimg\|/.test(k)) {
          var iid = k.slice(6);
          if (v !== '__reset__') { if (!VE.photos[v]) return; [].forEach.call(doc.querySelectorAll('img[data-pt-img="' + iid.replace(/"/g, '') + '"]'), function (x) { x.removeAttribute('srcset'); x.src = 'data:image/jpeg;base64,' + VE.photos[v]; x.classList.add('ve-changed'); }); }
          VE.changes[k] = v; return;
        }
        if (/^uploads\//.test(v) && v !== VE.orig[k]) {
          if (!VE.photos[v]) return;   // photo too big to keep in the draft: pick it again
          [].forEach.call(doc.querySelectorAll('img[data-edit-img="' + k.replace(/"/g, '') + '"]'), function (x) { x.removeAttribute('srcset'); x.src = 'data:image/jpeg;base64,' + VE.photos[v]; x.classList.add('ve-changed'); });
        } else [].forEach.call(sameKey(doc, k), function (x) { x.textContent = v; x.classList.add('ve-changed'); });
        VE.changes[k] = v;
      });
      veSaveDraft();
    }
  }
  function setPath(obj, path, value) {
    var parts = path.split('.'), o = obj;
    for (var i = 0; i < parts.length - 1; i++) { if (o == null) return false; o = o[parts[i]]; }
    var last = parts[parts.length - 1];
    if (o == null || typeof o[last] !== 'string') return false;
    o[last] = value; return true;
  }
  function getPath(obj, path) { return path.split('.').reduce(function (o, p) { return o == null ? o : o[p]; }, obj); }
  function visualPublish() {
    if (!VE) return;
    var keys = Object.keys(VE.changes); if (!keys.length) return;
    var byFile = {};
    keys.forEach(function (k) { var i = k.indexOf('|'), f = k.slice(0, i), p = k.slice(i + 1); if (!/^[a-z_]+\.json$/.test(f)) return; (byFile[f] = byFile[f] || []).push([k, p]); });
    var ptKeys = keys.filter(function (k) { return /^pt(img)?\|/.test(k); });
    var btn = shellEls.saveBtn, label = btn.textContent; busy(btn, true, PRACTICE ? 'Practising…' : 'Publishing…');
    var chain = Promise.resolve(), lastCommit = null, sent = false, skipped = [];
    if (ptKeys.length) chain = chain.then(function () {
      return store.read('content/page_text.json').then(function (r) {
        var d = {}; try { d = JSON.parse((r.pending && r.pending.content) || r.text || '{}'); } catch (e) {}
        d.text = d.text || {}; d.img = d.img || {};
        var photos = {}, stamp = { page: VE.page || 'home', by: ME || '', at: todaySF() };
        ptKeys.forEach(function (k) {
          var v = VE.changes[k];
          if (/^pt\|/.test(k)) {
            var id = k.slice(3);
            if (v === '__reset__') delete d.text[id];
            else d.text[id] = Object.assign({ v: v, o: (d.text[id] && d.text[id].o) || VE.orig[k] }, stamp);
          } else {
            var iid = k.slice(6);
            if (v === '__reset__') delete d.img[iid];
            else { d.img[iid] = Object.assign({ v: v }, stamp); if (VE.photos[v]) photos[v] = VE.photos[v]; }
          }
        });
        return store.save('content/page_text.json', JSON.stringify(d, null, 2) + '\n', 'Visual editor: page wording', r.sha, photos).then(function (res) {
          if (res.commit) lastCommit = res.commit; if (!res.published) sent = true;
          VE.pt = { text: d.text, img: d.img }; if (VE_DRAW_ALL) setTimeout(VE_DRAW_ALL, 0);
        });
      });
    });
    Object.keys(byFile).forEach(function (f) {
      chain = chain.then(function () {
        return store.read('content/' + f).then(function (r) {
          var obj = JSON.parse((r.pending && r.pending.content) || r.text || '{}'), photos = {};
          byFile[f].forEach(function (kp) {
            var cur = getPath(obj, kp[1]), was = VE.orig[kp[0]];
            var curT = /^uploads\//.test(String(cur)) ? String(cur) : veClean(cur);
            if (was != null && curT !== was && !/^uploads\//.test(was)) { skipped.push(kp[1]); return; }   // changed by someone else meanwhile
            if (setPath(obj, kp[1], VE.changes[kp[0]]) && VE.photos[VE.changes[kp[0]]]) photos[VE.changes[kp[0]]] = VE.photos[VE.changes[kp[0]]];
          });
          return store.save('content/' + f, JSON.stringify(obj, null, 2) + '\n', 'Visual editor: ' + (VE_FILES[f] || f), r.sha, photos).then(function (res) {
            if (res.commit) lastCommit = res.commit; if (!res.published) sent = true;
          });
        });
      });
    });
    chain.then(function () {
      busy(btn, false, label);
      try { localStorage.removeItem('ywamadmin.' + veDraftKey(VE.page)); } catch (e) {}
      keys.forEach(function (k) { if (VE.changes[k] !== '__reset__' && !/^ptimg\|/.test(k)) VE.orig[k] = VE.changes[k]; });
      VE.changes = {}; PENDING = {}; setDirty(false); shellEls.saveSt.textContent = '';
      [].forEach.call(VE.frame.contentDocument.querySelectorAll('.ve-changed'), function (x) { x.classList.remove('ve-changed'); });
      if (skipped.length) toast('Some items were changed by someone else while you were editing, so they were left as they are. Reload and check them.', true);
      else if (PRACTICE) toast('Practice: these changes would now be ' + (sent ? 'sent for approval.' : 'published.'));
      else toast(sent ? 'Sent for approval.' : 'Published. It’ll be live in about 1–2 minutes.');
      if (lastCommit && !PRACTICE) watchBuild(lastCommit);
    }).catch(function (e) {
      busy(btn, false, label);
      if (!SERVICE && e.status === 401) { logout('The GitHub key was rejected. It may have expired. Log in again, or ask the admin owner to replace the key.'); return; }
      toast(e.conflict || e.status === 409 ? e.message : 'Couldn’t publish: ' + e.message + ' Your changes are still saved as a draft.', true);
    });
  }

  // Before email is set up, the service returns the invitation link for the administrator to pass on.
  function showInviteLink(name, link) {
    var box = h('input', { readonly: true, value: link, style: 'width:100%;font-size:13px', onfocus: function () { this.select(); } });
    var copy = h('button', { class: 'btn small', type: 'button', text: 'Copy link', onclick: function () { box.select(); try { navigator.clipboard.writeText(link).then(function () { copy.textContent = 'Copied'; }); } catch (e) { document.execCommand('copy'); copy.textContent = 'Copied'; } } });
    var panel = h('div', { class: 'notice warn', role: 'alert' }, h('b', { text: 'Email isn’t set up yet. ' }), 'Send this link to ' + name + ' yourself (by text or email). It works for 7 days and only once:', h('div', { style: 'display:flex;gap:8px;margin-top:8px' }, box, copy));
    var main = shellEls.main; main.insertBefore(panel, main.children[1] || null); panel.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  /* ------------------------------------------------------------------ blog posts
     Posts are content/blog/<file>.json (title, path, date, author, categories, tags, excerpt, image, seo_title,
     seo_description, body, hidden). The list comes from blog-index.json, written by the site build. The text editor
     keeps to plain formatting (paragraphs, headings, bold, italic, lists, quotes, links, photos, YouTube videos);
     the site build checks the HTML again before it goes on the page. A post's address is set when it is first saved
     and never changes, so links and Google keep working. */
  var BLOG = { index: null, cur: null, file: null, sha: null, editor: null, deleted: {}, added: {} };   // deleted/added: until the site rebuilds
  function blogRel() { return SITE.replace(/^https:\/\/[^/]+/, '..'); }
  function blogSlug(s) { return String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/, '') || 'post'; }
  function blogStatus(p) { return p.hidden ? 'Draft' : (p.date > todaySF() ? 'Scheduled' : 'Live'); }
  function renderBlog() {
    BLOG.cur = null; BLOG.file = null; BLOG.sha = null;
    var main = shellEls.main; main.textContent = '';
    var newBtn = h('button', { class: 'btn', type: 'button', text: 'Write a new post', onclick: function () { openPost(null); } });
    main.appendChild(top('Blog posts', 'Write, edit and schedule posts. A post appears on the blog when it’s published and its date has arrived.', [newBtn]));
    main.appendChild(howto('blog'));
    var q = h('input', { type: 'search', placeholder: 'Search posts…', 'aria-label': 'Search posts', class: 'blog-q' });
    var list = h('div', { class: 'list blog-list' }, h('p', { class: 'loading', text: 'Loading…' }));
    main.appendChild(h('div', { class: 'panel' }, q, list));
    fetch(blogRel() + 'blog-index.json?t=' + Date.now(), { cache: 'no-store' }).then(function (r) { return r.json(); }).catch(function () { return { posts: [] }; }).then(function (d) {
      var have = {}; (d.posts || []).forEach(function (p) { have[p.file] = 1; });
      var posts = (d.posts || []).filter(function (p) { return !BLOG.deleted[p.file]; }).concat(Object.keys(BLOG.added).filter(function (f) { return !have[f] && !BLOG.deleted[f]; }).map(function (f) { return BLOG.added[f]; }));
      BLOG.index = posts.sort(function (a, b) { return a.date < b.date ? 1 : a.date > b.date ? -1 : 0; });
      BLOG.cats = d.categories || [];
      draw();
    });
    q.addEventListener('input', draw);
    function draw() {
      list.textContent = '';
      var term = q.value.trim().toLowerCase();
      var rows = (BLOG.index || []).filter(function (p) { return !term || (p.title + ' ' + p.date).toLowerCase().indexOf(term) >= 0; });
      if (!rows.length) { list.appendChild(h('p', { class: 'hint', text: term ? 'No posts match.' : 'No posts yet.' })); return; }
      rows.slice(0, 200).forEach(function (p) {
        var st = blogStatus(p);
        list.appendChild(h('button', { type: 'button', class: 'blog-row', onclick: function () { openPost(p); } },
          h('span', { class: 'bt', text: p.title || '(untitled)' }), h('span', { class: 'bd', text: p.date }), h('span', { class: 'bs ' + st.toLowerCase(), text: st })));
      });
    }
  }
  function openPost(p) {
    var main = shellEls.main; main.textContent = ''; main.appendChild(h('p', { class: 'loading', text: 'Loading…' }));
    PENDING = {}; setDirty(false);
    var ready = p ? store.read('content/blog/' + p.file).then(function (f) {
      var d = JSON.parse((f.pending && f.pending.content) || f.text || '{}');
      BLOG.file = p.file; BLOG.sha = f.sha; BLOG.pending = f.pending || null; return d;
    }) : Promise.resolve({ title: '', path: '', date: todaySF(), author: ME || '', categories: [], tags: [], excerpt: '', image: '', seo_title: '', seo_description: '', body: '', hidden: true, comments: true });
    ready.then(function (d) { BLOG.cur = d; if (!p) { BLOG.file = null; BLOG.sha = null; BLOG.pending = null; } renderPostEditor(); })
      .catch(function (e) { toast('Couldn’t open that post: ' + e.message, true); renderBlog(); });
  }
  function renderPostEditor() {
    var d = BLOG.cur, main = shellEls.main; main.textContent = '';
    var isNew = !BLOG.file;
    var back = h('button', { class: 'btn ghost', type: 'button', text: '← All posts', onclick: function () { if (!DIRTY || PRACTICE || confirm('Leave without saving your changes?')) { setDirty(false); renderBlog(); } } });
    var prev = h('button', { class: 'btn ghost', type: 'button', text: 'Preview', onclick: previewPost });
    var hist = !isNew && (!SERVICE || ROLE() !== 'contributor') ? h('button', { class: 'btn ghost', type: 'button', text: 'History', onclick: function () { showHistory({ id: 'blog', file: 'blog/' + BLOG.file, title: d.title || 'Blog post' }); } }) : null;
    var view = !isNew && d.path ? h('a', { class: 'btn ghost', href: SITE + d.path, target: '_blank', rel: 'noopener', text: 'View on site ↗' }) : null;
    var del = !isNew && SERVICE && ROLE() === 'admin' ? h('button', { class: 'btn ghost danger', type: 'button', text: 'Delete', onclick: deletePost }) : null;
    main.appendChild(top(isNew ? 'New blog post' : 'Edit blog post', isNew ? 'Write your post, then save it as a draft or publish it.' : 'Changes go live about 1–2 minutes after you publish.', [back, prev, hist, view, del]));
    if (BLOG.pending) main.appendChild(h('div', { class: 'notice' }, h('b', { text: BLOG.pending.status === 'sent_back' ? 'Sent back with a note: ' : 'Waiting for approval. ' }), BLOG.pending.note || 'You’re seeing the version that was submitted.'));
    main.appendChild(h('div', { id: 'pubstatus' }));
    function upd() { setDirty(true); label(); }
    // status
    var stDraft = h('input', { type: 'radio', name: 'bstat', checked: !!d.hidden, onchange: function () { d.hidden = true; upd(); } });
    var stLive = h('input', { type: 'radio', name: 'bstat', checked: !d.hidden, onchange: function () { d.hidden = false; upd(); } });
    var statusBox = h('div', { class: 'panel blog-status' }, h('b', { text: 'Status' }),
      h('label', null, stDraft, ' Draft: only visible here'), h('label', null, stLive, ' Published: on the blog from its date'));
    main.appendChild(statusBox);
    // fields
    var title = h('input', { value: d.title || '', maxlength: 160, oninput: function () { d.title = title.value; upd(); addr(); } });
    var date = h('input', { type: 'date', value: d.date || todaySF(), oninput: function () { d.date = date.value; upd(); addr(); label(); } });
    var author = h('input', { value: d.author || '', maxlength: 80, oninput: function () { d.author = author.value; upd(); } });
    var addrEl = h('small', { class: 'blog-addr' });
    function addr() {
      var p = d.path || blogPathFor(d);
      addrEl.textContent = (d.path ? 'Address (fixed): ' : 'Address when first saved: ') + SITE.replace(/^https:\/\//, '') + p;
    }
    addr();
    var cats = h('div', { class: 'blog-cats' });
    var known = (BLOG.cats || []).slice(); (d.categories || []).forEach(function (c) { if (known.indexOf(c) < 0) known.push(c); });
    known.forEach(function (c) {
      var cb = h('input', { type: 'checkbox', checked: (d.categories || []).indexOf(c) >= 0, onchange: function () { d.categories = (d.categories || []).filter(function (x) { return x !== c; }); if (cb.checked) d.categories.push(c); upd(); } });
      cats.appendChild(h('label', null, cb, ' ' + c));
    });
    var newCat = h('input', { placeholder: 'New category', maxlength: 40, style: 'max-width:180px' });
    var addCat = h('button', { class: 'btn ghost small', type: 'button', text: 'Add', onclick: function () {
      var c = newCat.value.trim().replace(/[^A-Za-z0-9 _-]/g, ''); if (!c) return;
      d.categories = (d.categories || []).concat([c]); if ((BLOG.cats || []).indexOf(c) < 0) (BLOG.cats = BLOG.cats || []).push(c); d.body = blogSerialize(BLOG.editor); renderPostEditor(); setDirty(true); } });
    var tags = h('input', { value: (d.tags || []).join(', '), placeholder: 'For example: tenderloin, ellisroom', oninput: function () { d.tags = tags.value.split(',').map(function (x) { return x.trim().replace(/[^A-Za-z0-9 _-]/g, ''); }).filter(Boolean).slice(0, 12); upd(); } });
    var excerpt = h('textarea', { rows: 3, maxlength: 400, oninput: function () { d.excerpt = excerpt.value; upd(); } }); excerpt.value = d.excerpt || '';
    var cover = photoField({ k: 'image', l: 'Cover photo', hint: 'Shown at the top of the post, on the blog page and when the post is shared. Landscape photos work best.' }, d);
    var panel = h('div', { class: 'panel' },
      h('label', { class: 'fld full' }, h('span', { text: 'Title' }), title, addrEl),
      h('div', { class: 'blog-row3' },
        h('label', { class: 'fld' }, h('span', { text: 'Date' }), date, h('small', { text: 'A future date schedules the post: it appears on that day.' })),
        h('label', { class: 'fld' }, h('span', { text: 'Author' }), author)),
      h('div', { class: 'fld full' }, h('span', { text: 'Categories' }), cats, h('div', { style: 'display:flex;gap:8px;margin-top:6px' }, newCat, addCat)),
      h('label', { class: 'fld full' }, h('span', { text: 'Tags (optional)' }), tags, h('small', { text: 'Separate with commas.' })),
      cover,
      h('label', { class: 'blog-cm' }, h('input', { type: 'checkbox', checked: d.comments === true, onchange: function (e) { d.comments = e.target.checked; upd(); } }), ' Allow comments on this post (each one waits for approval under Blog comments)'),
      h('label', { class: 'fld full' }, h('span', { text: 'Summary' }), excerpt, h('small', { text: 'One or two sentences shown on the blog page and in Google. If empty, the start of the post is used.' })));
    main.appendChild(panel);
    // body editor
    main.appendChild(h('div', { class: 'panel' }, h('span', { class: 'fld-l', text: 'Post' }), blogEditor(d, upd)));
    // search & sharing
    var st = h('input', { value: d.seo_title || '', maxlength: 90, oninput: function () { d.seo_title = st.value; upd(); } });
    var sd = h('textarea', { rows: 2, maxlength: 300, oninput: function () { d.seo_description = sd.value; upd(); } }); sd.value = d.seo_description || '';
    main.appendChild(h('details', { class: 'panel' }, h('summary', { text: 'Search & sharing (optional)' }),
      h('label', { class: 'fld full' }, h('span', { text: 'Search title' }), st, h('small', { text: 'Leave empty to use the post title.' })),
      h('label', { class: 'fld full' }, h('span', { text: 'Search description' }), sd, h('small', { text: 'Leave empty to use the summary.' }))));
    function label() { shellEls.saveBtn.textContent = SERVICE && ROLE() === 'contributor' ? 'Submit for approval' : (d.hidden ? 'Save draft' : (d.date > todaySF() ? 'Schedule' : 'Publish')); }
    label();
  }
  function blogPathFor(d) {
    var dt = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d.date || '') || /^(\d{4})-(\d{2})-(\d{2})$/.exec(todaySF());
    return 'blog/' + dt[1] + '/' + (+dt[2]) + '/' + (+dt[3]) + '/' + blogSlug(d.title) + '/';
  }
  function blogFileFor(path) {
    var base = path.replace(/\/$/, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 76).replace(/-+$/, '');
    var taken = {}; (BLOG.index || []).forEach(function (p) { taken[p.file] = 1; });
    var f = base + '.json', n = 2;
    while (taken[f]) { f = base + '-' + n + '.json'; n++; }
    return f;
  }
  /* the text editor */
  function blogEditor(d, onchange) {
    var ed = h('div', { class: 'blog-ed', contenteditable: 'true', role: 'textbox', 'aria-multiline': 'true', 'aria-label': 'Post text', spellcheck: 'true' });
    try { document.execCommand('defaultParagraphSeparator', false, 'p'); } catch (e) {}
    // load: show photos from the site or from this session's uploads
    var tmp = document.createElement('div'); tmp.innerHTML = '';
    var parsed = new DOMParser().parseFromString('<div>' + (d.body || '<p></p>') + '</div>', 'text/html').body.firstChild;
    [].forEach.call(parsed.querySelectorAll('script,style,iframe,object,embed'), function (x) { x.remove(); });
    [].forEach.call(parsed.querySelectorAll('img'), function (im) { var s = im.getAttribute('src') || ''; im.setAttribute('data-path', s); im.setAttribute('src', PREVIEW[s] || (/^uploads\//.test(s) ? blogRel() + 'assets/' + s : '')); });
    [].forEach.call(parsed.querySelectorAll('div.yt'), function (v) { v.setAttribute('contenteditable', 'false'); v.textContent = '▶ YouTube video ' + (v.getAttribute('data-yt') || ''); });
    [].forEach.call(parsed.querySelectorAll('*'), function (x) { [].slice.call(x.attributes).forEach(function (a) { if (/^on/i.test(a.name) || a.name === 'style') x.removeAttribute(a.name); }); });
    while (parsed.firstChild) ed.appendChild(parsed.firstChild);
    BLOG.editor = ed;
    function cmd(c, v) { ed.focus(); document.execCommand(c, false, v || null); onchange(); }
    function block(tag) { ed.focus(); document.execCommand('formatBlock', false, tag); onchange(); }
    var file = h('input', { type: 'file', accept: 'image/jpeg,image/png,image/webp,image/heic,image/heif', style: 'display:none' });
    var savedRange = null;
    function keepRange() { var s = window.getSelection(); if (s.rangeCount && ed.contains(s.anchorNode)) savedRange = s.getRangeAt(0).cloneRange(); }
    function restoreRange() { ed.focus(); if (savedRange) { var s = window.getSelection(); s.removeAllRanges(); s.addRange(savedRange); } }
    ed.addEventListener('keyup', keepRange); ed.addEventListener('mouseup', keepRange);
    file.addEventListener('change', function () {
      var fl = file.files && file.files[0]; file.value = ''; if (!fl) return;
      toast('Preparing photo…');
      resizeImage(fl, 1600).then(function (r) {
        var path = 'uploads/blog-' + blogSlug(d.title).slice(0, 30) + '-' + todaySF().replace(/-/g, '') + '-' + Math.random().toString(36).slice(2, 6) + '.jpg';
        PENDING[path] = r.base64; PREVIEW[path] = r.dataUrl;
        restoreRange();
        document.execCommand('insertHTML', false, '<p><img src="' + r.dataUrl + '" data-path="' + path + '" alt=""></p><p><br></p>');
        onchange(); toast('Photo added. It goes live when you publish.');
      }).catch(function (e) { toast(e.message, true); });
    });
    function b(label, title, fn) { return h('button', { type: 'button', class: 'tb', title: title, 'aria-label': title, text: label, onmousedown: function (e) { e.preventDefault(); }, onclick: fn }); }
    var bar = h('div', { class: 'blog-tools', role: 'toolbar', 'aria-label': 'Formatting' },
      b('P', 'Normal text', function () { block('p'); }), b('H2', 'Heading', function () { block('h2'); }), b('H3', 'Small heading', function () { block('h3'); }),
      h('span', { class: 'sep' }),
      b('B', 'Bold', function () { cmd('bold'); }), b('I', 'Italic', function () { cmd('italic'); }),
      h('span', { class: 'sep' }),
      b('• List', 'Bulleted list', function () { cmd('insertUnorderedList'); }), b('1. List', 'Numbered list', function () { cmd('insertOrderedList'); }), b('“ Quote', 'Quote', function () { block('blockquote'); }),
      h('span', { class: 'sep' }),
      b('Link', 'Add a link to the selected words', function () {
        keepRange(); var u = prompt('Link address (starting with https://):', 'https://'); if (!u) return;
        u = u.trim(); if (!/^(https?:\/\/|mailto:|tel:|\/)/i.test(u)) { toast('Links must start with https://, mailto: or tel:.', true); return; }
        restoreRange(); if (window.getSelection().isCollapsed) document.execCommand('insertHTML', false, '<a href="' + u.replace(/"/g, '%22') + '">' + u.replace(/[<>&]/g, '') + '</a>'); else document.execCommand('createLink', false, u); onchange(); }),
      b('Unlink', 'Remove the link', function () { cmd('unlink'); }),
      b('Photo', 'Add a photo where the cursor is', function () { keepRange(); file.click(); }),
      b('Video', 'Add a YouTube video', function () {
        keepRange(); var u = prompt('Paste the YouTube link:'); if (!u) return;
        var m = /(?:youtu\.be\/|v=|embed\/|shorts\/)([A-Za-z0-9_-]{6,20})/.exec(u); if (!m) { toast('That doesn’t look like a YouTube link.', true); return; }
        restoreRange(); document.execCommand('insertHTML', false, '<div class="yt" data-yt="' + m[1] + '" contenteditable="false">▶ YouTube video ' + m[1] + '</div><p><br></p>'); onchange(); }),
      b('Clear', 'Remove bold, italic and links from the selection', function () { cmd('removeFormat'); cmd('unlink'); }), file);
    ed.addEventListener('input', onchange);
    // paste as clean text: paragraphs from blank lines, nothing else carried over
    ed.addEventListener('paste', function (e) {
      var t = (e.clipboardData || window.clipboardData).getData('text/plain'); if (t == null) return;
      e.preventDefault();
      var html = t.replace(/\r/g, '').split(/\n{2,}/).map(function (para) { return '<p>' + para.replace(/[&<>]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]; }).replace(/\n/g, '<br>') + '</p>'; }).join('');
      document.execCommand('insertHTML', false, html); onchange();
    });
    return h('div', { class: 'blog-edwrap' }, bar, ed, h('small', { class: 'hint', text: 'Pasted text keeps its paragraphs but not its formatting: add headings, bold and links with the buttons above.' }));
  }
  function blogSerialize(root) {
    var BLOCK = { P: 'p', H1: 'h2', H2: 'h2', H3: 'h3', H4: 'h3', BLOCKQUOTE: 'blockquote', UL: 'ul', OL: 'ol', LI: 'li', FIGURE: 'figure', FIGCAPTION: 'figcaption' };
    var INLINE = { B: 'strong', STRONG: 'strong', I: 'em', EM: 'em', SUP: 'sup', SUB: 'sub' };
    function esc(s) { return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
    function kids(n) { var o = ''; [].forEach.call(n.childNodes, function (c) { o += walk(c); }); return o; }
    function walk(n) {
      if (n.nodeType === 3) return esc(n.nodeValue.replace(/ /g, ' '));
      if (n.nodeType !== 1) return '';
      var t = n.tagName;
      if (t === 'BR') return '<br>';
      if (t === 'HR') return '<hr>';
      if (t === 'IMG') { var p = n.getAttribute('data-path') || ''; return /^uploads\/[A-Za-z0-9][A-Za-z0-9._-]*\.(jpe?g|png|webp)$/.test(p) ? '<img src="' + p + '" alt="' + esc(n.getAttribute('alt') || '').replace(/"/g, '&quot;') + '">' : ''; }
      if (t === 'DIV' && n.classList.contains('gal')) { var g = ''; [].forEach.call(n.querySelectorAll('img'), function (im) { g += walk(im); }); return g ? '<div class="gal">' + g + '</div>' : ''; }
      if (t === 'DIV' && n.classList.contains('yt')) { var y = n.getAttribute('data-yt') || ''; return /^[A-Za-z0-9_-]{6,20}$/.test(y) ? '<div class="yt" data-yt="' + y + '"></div>' : ''; }
      if (t === 'A') { var hr = (n.getAttribute('href') || '').trim(); var inner = kids(n); return /^(https?:\/\/|mailto:|tel:|\/[A-Za-z0-9])/i.test(hr) ? '<a href="' + esc(hr).replace(/"/g, '&quot;') + '"' + (n.classList.contains('btn') ? ' class="btn"' : '') + '>' + inner + '</a>' : inner; }
      if (INLINE[t]) { var x = kids(n); return x.trim() ? '<' + INLINE[t] + '>' + x + '</' + INLINE[t] + '>' : x; }
      if (BLOCK[t]) { var y2 = kids(n); return '<' + BLOCK[t] + '>' + y2 + '</' + BLOCK[t] + '>'; }
      if (t === 'DIV' || t === 'SECTION') { var z = kids(n); return /<(p|h2|h3|ul|ol|blockquote|div|figure)\b/.test(z) ? z : (z.trim() ? '<p>' + z + '</p>' : ''); }
      return kids(n);   // spans, fonts and anything else: keep the words only
    }
    var out = '';
    [].forEach.call(root.childNodes, function (c) {
      if (c.nodeType === 3) { if (c.nodeValue.trim()) out += '<p>' + esc(c.nodeValue) + '</p>'; return; }
      var w = walk(c);
      if (c.nodeType === 1 && !BLOCK[c.tagName] && !/^(DIV|HR)$/.test(c.tagName) && w.trim() && !/^<(p|h2|h3|ul|ol|blockquote|div|figure|hr)\b/.test(w)) w = '<p>' + w + '</p>';
      out += w;
    });
    out = out.replace(/<p>(\s|<br>)*<\/p>/g, '').replace(/<(strong|em)><\/\1>/g, '');
    return out.replace(/(<\/(p|h2|h3|ul|ol|blockquote|figure|div)>|<hr>)/g, '$1\n').trim();
  }
  function previewPost() {
    var d = BLOG.cur; if (!d) return;
    var body = blogSerialize(BLOG.editor).replace(/<img src="(uploads\/[^"]+)"/g, function (m, p) { return '<img src="' + (PREVIEW[p] || (blogRel() + 'assets/' + p)) + '"'; })
      .replace(/<div class="yt" data-yt="([^"]+)"><\/div>/g, '<p><em>[YouTube video $1 plays here]</em></p>');
    var cover = d.image ? (PREVIEW[d.image] || (blogRel() + 'assets/' + d.image)) : '';
    var e = function (s) { return String(s || '').replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); };
    var doc = '<!doctype html><html class="tb"><head><meta charset="utf-8"><link rel="stylesheet" href="' + new URL(blogRel() + 'assets/site5.css', location.href).href + '"></head><body><main><article class="post"><header class="post-head"><div class="wrap narrow"><span class="kick">' + e((d.categories || []).join(' · ') || 'From the blog') + '</span><h1>' + e(d.title || 'Untitled') + '</h1><p class="post-meta">' + e(d.date) + (d.author ? ' · ' + e(d.author) : '') + '</p></div></header>' + (cover ? '<figure class="post-hero"><img src="' + e(cover) + '" alt=""></figure>' : '') + '<div class="wrap narrow post-body">' + body + '</div></article></main></body></html>';
    var fr = h('iframe', { class: 'blog-prev-frame', title: 'Preview' }); fr.srcdoc = doc;
    var devs = h('div', { class: 've-devs' });
    var wrap = h('div', { class: 've-wrap', 'data-dev': 'desktop' }, fr);
    [['desktop', 'Desktop'], ['tablet', 'Tablet'], ['phone', 'Phone']].forEach(function (dv, i) { devs.appendChild(h('button', { type: 'button', class: 've-dev', 'aria-pressed': i ? 'false' : 'true', text: dv[1], onclick: function (ev) { [].forEach.call(devs.children, function (x) { x.setAttribute('aria-pressed', x === ev.currentTarget ? 'true' : 'false'); }); wrap.setAttribute('data-dev', dv[0]); } })); });
    var box = h('div', { class: 'blog-prev', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Preview' },
      h('div', { class: 'blog-prev-bar' }, h('b', { text: 'Preview (not published)' }), devs, h('button', { class: 'btn', type: 'button', text: 'Close preview', onclick: function () { box.remove(); } })), wrap);
    document.body.appendChild(box);
  }
  function deletePost() {
    var d = BLOG.cur; if (!d || !BLOG.file) return;
    var wasLive = !d.hidden && d.date <= todaySF();
    if (!confirm('Delete “' + (d.title || 'this post') + '”?\n\n' + (wasLive ? 'It will disappear from the blog, and its address will forward to the blog page so old links still work. ' : 'It will be removed from the admin. ') + 'It can be brought back from the site’s history if needed.')) return;
    if (PRACTICE) { toast('Practice: this post would now be deleted.'); return; }
    var file = BLOG.file, path = d.path, title = d.title;
    var step = Promise.resolve();
    if (wasLive && path) step = store.read('content/blog_redirects.json').then(function (f) {
      var r = {}; try { r = JSON.parse(f.text || '{}'); } catch (e) {}
      r.redirects = (r.redirects || []).filter(function (x) { return x.from !== path; }).concat([{ from: path, to: 'blog/', title: title, deleted: todaySF() }]);
      return store.save('content/blog_redirects.json', JSON.stringify(r, null, 2) + '\n', 'Forward the address of a deleted post', f.sha, {});
    });
    step.then(function () { return api('POST', '/content/delete', { path: 'content/blog/' + file, summary: 'Blog: ' + title }); }).then(function () {
      setDirty(false); PENDING = {};
      BLOG.deleted[file] = 1; delete BLOG.added[file];
      if (BLOG.index) BLOG.index = BLOG.index.filter(function (p) { return p.file !== file; });
      toast('Deleted. It’ll be gone from the site in about 1–2 minutes.');
      renderBlog();
    }).catch(function (e) { toast('Couldn’t delete: ' + e.message, true); });
  }
  function blogSave() {
    var d = BLOG.cur; if (!d) return;
    d.title = String(d.title || '').trim();
    if (!d.title) { toast('Add a title first.', true); return; }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d.date || '')) { toast('Choose a date.', true); return; }
    d.body = blogSerialize(BLOG.editor);
    if (!d.body.replace(/<[^>]+>/g, '').trim() && !/<img|class="yt"/.test(d.body)) { toast('The post is empty.', true); return; }
    if (!d.path) d.path = blogPathFor(d);
    var file = BLOG.file || blogFileFor(d.path);
    var photos = {};
    Object.keys(PENDING).forEach(function (p) { if (d.body.indexOf(p) >= 0 || d.image === p) photos[p] = PENDING[p]; });
    var btn = shellEls.saveBtn, label = btn.textContent; busy(btn, true, 'Saving…');
    store.save('content/blog/' + file, JSON.stringify(d, null, 2) + '\n', 'Blog: ' + d.title, BLOG.sha, photos).then(function (r) {
      busy(btn, false, label); PENDING = {}; setDirty(false);
      var wasNew = !BLOG.file; BLOG.file = file;
      BLOG.added[file] = { file: file, title: d.title, date: d.date, path: d.path, hidden: !!d.hidden };
      if (BLOG.index) { BLOG.index = BLOG.index.filter(function (p) { return p.file !== file; }); BLOG.index.unshift(BLOG.added[file]); }
      if (r.practice) { toast('Practice: this would now be saved.'); return; }
      if (!r.published) { toast('Sent for approval.'); return; }
      toast(d.hidden ? 'Draft saved. It isn’t on the blog yet.' : (d.date > todaySF() ? 'Scheduled. It appears on the blog on ' + d.date + '.' : 'Published. It’ll be live in about 1–2 minutes.'));
      return store.read('content/blog/' + file).then(function (f) { BLOG.sha = f.sha; renderPostEditor(); if (!d.hidden && r.commit) watchBuild(r.commit); else if (!d.hidden) watchBuild(null); });
    }).catch(function (e) {
      busy(btn, false, label);
      toast(e.conflict || e.status === 409 ? e.message : 'Couldn’t save: ' + e.message, true);
    });
  }

  /* ------------------------------------------------------------------ history and undo */
  function flatten(o, pre, out) {
    out = out || {};
    if (Array.isArray(o)) o.forEach(function (x, i) { flatten(x, pre + ' › ' + (x && (x.name || x.title || x.question || x.label) || '#' + (i + 1)), out); });
    else if (o && typeof o === 'object') Object.keys(o).forEach(function (k) { flatten(o[k], pre ? pre + ' › ' + k : k, out); });
    else out[pre] = o == null ? '' : String(o);
    return out;
  }
  function diffView(oldText, newText) {
    var a = {}, b = {}; try { a = flatten(JSON.parse(oldText || '{}'), ''); } catch (e) {} try { b = flatten(JSON.parse(newText || '{}'), ''); } catch (e) {}
    var keys = Object.keys(Object.assign({}, a, b)).filter(function (k) { return a[k] !== b[k]; });
    if (!keys.length) return h('p', { class: 'empty', text: 'No differences.' });
    var t = h('table', { class: 'diff' }, h('thead', null, h('tr', null, h('th', { text: 'Where' }), h('th', { text: 'Before' }), h('th', { text: 'After' }))));
    var tb = h('tbody'); t.appendChild(tb);
    keys.slice(0, 60).forEach(function (k) { tb.appendChild(h('tr', null, h('td', { class: 'k', text: k }), h('td', { class: 'old', text: a[k] == null ? '—' : a[k] }), h('td', { class: 'new', text: b[k] == null ? '(removed)' : b[k] }))); });
    if (keys.length > 60) tb.appendChild(h('tr', null, h('td', { colspan: '3', class: 'empty', text: '…and ' + (keys.length - 60) + ' more differences.' })));
    return h('div', { class: 'diffwrap' }, t);
  }
  function showHistory(s) {
    var main = shellEls.main; main.textContent = '';
    main.appendChild(top('History: ' + s.title, 'Every published version is kept. Look at what changed, and put an earlier version back if something went wrong.', [h('button', { class: 'btn ghost', type: 'button', text: '← Back to editing', onclick: function () { go(s.id, true); } })]));
    var list = h('div', { class: 'list' }); main.appendChild(h('div', { class: 'panel' }, list));
    list.appendChild(h('p', { class: 'loading', text: 'Loading…' }));
    var path = 'content/' + s.file, canRestore = !SERVICE || ROLE() === 'admin';
    Promise.all([store.history(path), store.read(path)]).then(function (res) {
      var versions = res[0], live = res[1].text; list.textContent = '';
      if (!versions.length) list.appendChild(h('p', { class: 'empty', text: 'No history yet.' }));
      showSome(list, versions, function (v, i) {
        var box = h('div', { class: 'body' }), item = h('div', { class: 'item closed' });
        var header = h('header', { role: 'button', tabindex: '0', onclick: function () {
          var closed = item.classList.toggle('closed'); if (closed || box.childNodes.length) return;
          box.appendChild(h('p', { class: 'loading', text: 'Loading…' }));
          store.version(path, v.sha).then(function (text) {
            box.textContent = '';
            box.appendChild(h('p', { class: 'hint', text: i === 0 ? 'This is the version on the website now.' : 'Differences between this version and the one on the website now:' }));
            if (i) box.appendChild(diffView(live, text));
            if (i && canRestore) box.appendChild(h('button', { class: 'btn slate small', type: 'button', text: 'Put this version back', onclick: function (e) {
              if (!confirm('Put back the version from ' + ago(v.date) + '? The current version stays in the history, so you can undo this too.')) return;
              busy(e.target, true, 'Restoring…');
              store.restore(path, v.sha, s.title).then(function () { toast(PRACTICE ? 'Practice: this version would now be restored.' : 'Restored. It’ll be live in about 1–2 minutes.'); go(s.id, true); }).catch(function (er) { busy(e.target, false, 'Put this version back'); toast(er.message, true); });
            } }));
            if (i && !canRestore) box.appendChild(h('p', { class: 'hint', text: 'Only administrators can put an old version back.' }));
          }).catch(function (e) { box.textContent = ''; box.appendChild(h('p', { class: 'err', text: e.message })); });
        }, onkeydown: function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); header.click(); } } },
          h('span', { class: 'chev', 'aria-hidden': 'true', text: '›' }), h('span', { class: 'ttl' }, v.message.replace(/ \(site admin\)$/, ''), h('small', { text: (v.who ? v.who + ' · ' : '') + ago(v.date) })), i === 0 ? h('span', { class: 'chip approved', text: 'Live now' }) : null);
        item.appendChild(header); item.appendChild(box); return item;
      }, 8, 15);
    }).catch(function (e) { list.textContent = ''; list.appendChild(h('p', { class: 'err', text: 'Couldn’t load the history: ' + e.message })); });
  }

  /* ------------------------------------------------------------------ approvals (service mode) */
  function sectionFor(path) { var f = path.replace(/^content\//, ''); if (/^blog\//.test(f)) return SECTIONS.filter(function (s) { return s.id === 'blog'; })[0]; return SECTIONS.filter(function (s) { return s.file === f; })[0]; }
  function renderApprovals() {
    var main = shellEls.main; main.textContent = '';
    main.appendChild(top('Waiting for approval', ROLE() === 'admin' ? 'Changes from contributors, and editors’ changes to page wording, page photos, FAQs, staff and board, testimonials and settings. Approve to publish, or send back with a note.' : 'Contributors’ blog posts, dates, events, volunteer shifts, announcements, Instagram posts and resources. Approve to publish, or send back with a note.'));
    main.appendChild(howto('approvals'));
    var wrap = h('div'); main.appendChild(wrap); wrap.appendChild(h('p', { class: 'loading', text: 'Loading…' }));
    api('GET', '/changes').then(function (r) {
      wrap.textContent = '';
      var pending = r.changes.filter(function (c) { return c.status === 'pending'; }), done = r.changes.filter(function (c) { return c.status !== 'pending'; });
      if (!pending.length) wrap.appendChild(h('div', { class: 'panel' }, h('p', { class: 'empty', text: 'Nothing is waiting. 🎉' })));
      pending.forEach(function (c) { wrap.appendChild(changeCard(c, true)); });
      if (done.length) { wrap.appendChild(h('h2', { class: 'subhead', text: 'Decided in the last two weeks' })); done.forEach(function (c) { wrap.appendChild(changeCard(c, false)); }); }
    }).catch(function (e) { wrap.textContent = ''; wrap.appendChild(h('p', { class: 'err', text: e.message })); });
  }
  function changeCard(c, actions) {
    var s = sectionFor(c.path), name = c.summary || (s && s.title) || c.path;
    var diffBox = h('div'), note = h('textarea', { placeholder: 'A short note for ' + c.who + ' (required to send back, optional to approve)', 'aria-label': 'Note' });
    var card = h('div', { class: 'panel change' },
      h('div', { class: 'chead' }, h('div', null, h('h3', { text: name }), h('p', { class: 'hint', text: 'From ' + c.who + ' · ' + ago(c.created) + (c.reviewer ? ' · ' + (c.status === 'approved' ? 'approved' : 'reviewed') + ' by ' + c.reviewer : '') })), chip(c.status)),
      c.note && !actions ? h('p', { class: 'cnote', text: '“' + c.note + '”' }) : null,
      h('button', { class: 'link', type: 'button', text: 'See what changed', onclick: function (e) {
        if (diffBox.childNodes.length) { diffBox.textContent = ''; e.target.textContent = 'See what changed'; return; }
        e.target.textContent = 'Hide changes'; diffBox.appendChild(h('p', { class: 'loading', text: 'Loading…' }));
        store.read(c.path).then(function (f) { diffBox.textContent = ''; diffBox.appendChild(diffView(f.text, c.content)); }).catch(function (er) { diffBox.textContent = er.message; });
      } }), diffBox);
    if (actions) {
      var ap = h('button', { class: 'btn', type: 'button', text: 'Approve & publish' }), sb = h('button', { class: 'btn ghost', type: 'button', text: 'Send back' });
      ap.addEventListener('click', function () {
        if (PRACTICE) { toast('Practice: this would be approved and published.'); return; }
        busy(ap, true, 'Publishing…');
        var go_ = function (force) { return api('POST', '/changes/' + c.id + '/approve', { note: note.value, force: force }); };
        go_(false).catch(function (e) {
          if (e.status === 409 && confirm('This section has changed since ' + c.who + ' submitted this. Approving will replace those newer changes with this version. Approve anyway?')) return go_(true);
          throw e;
        }).then(function (r) { if (r) { toast('Approved. It’ll be live in about 1–2 minutes.'); refreshWaiting(); renderApprovals(); } else busy(ap, false, 'Approve & publish'); })
          .catch(function (e) { busy(ap, false, 'Approve & publish'); toast(e.message, true); });
      });
      sb.addEventListener('click', function () {
        if (!note.value.trim()) { note.focus(); toast('Add a short note so ' + c.who + ' knows what to change.', true); return; }
        if (PRACTICE) { toast('Practice: this would be sent back with your note.'); return; }
        busy(sb, true, 'Sending…');
        api('POST', '/changes/' + c.id + '/send-back', { note: note.value }).then(function () { toast('Sent back. ' + c.who + ' will get your note by email.'); refreshWaiting(); renderApprovals(); }).catch(function (e) { busy(sb, false, 'Send back'); toast(e.message, true); });
      });
      card.appendChild(h('div', { class: 'fld' }, note));
      card.appendChild(h('div', { class: 'row' }, ap, sb));
    }
    return card;
  }
  function renderMine() {
    var main = shellEls.main; main.textContent = '';
    main.appendChild(top('My submitted changes', 'What you’ve sent for approval, and what happened to it.'));
    main.appendChild(howto('mine'));
    var wrap = h('div'); main.appendChild(wrap);
    api('GET', '/changes?mine=1').then(function (r) {
      if (!r.changes.length) { wrap.appendChild(h('div', { class: 'panel' }, h('p', { class: 'empty', text: 'You haven’t submitted anything yet.' }))); return; }
      r.changes.forEach(function (c) {
        var s = sectionFor(c.path);
        wrap.appendChild(h('div', { class: 'panel change' }, h('div', { class: 'chead' }, h('div', null, h('h3', { text: c.summary || (s && s.title) || c.path }), h('p', { class: 'hint', text: 'Submitted ' + ago(c.created) + (c.reviewer ? ' · ' + c.reviewer : '') })), chip(c.status)),
          c.note ? h('p', { class: 'cnote', text: '“' + c.note + '”' }) : null,
          h('div', { class: 'row' }, s && (c.status === 'pending' || c.status === 'sent_back') ? h('button', { class: 'btn slate small', type: 'button', text: c.status === 'sent_back' ? 'Fix and resubmit' : 'Open it', onclick: function () { go(s.id); } }) : null,
            (c.status === 'pending' || c.status === 'sent_back') ? h('button', { class: 'link', type: 'button', text: 'Withdraw', onclick: function () { if (!confirm('Withdraw this change? It won’t be published.')) return; api('POST', '/changes/' + c.id + '/withdraw').then(function () { toast('Withdrawn.'); refreshWaiting(); renderMine(); }).catch(function (e) { toast(e.message, true); }); } }) : null)));
      });
    }).catch(function (e) { wrap.appendChild(h('p', { class: 'err', text: e.message })); });
  }

  /* ------------------------------------------------------------------ comments (service mode) */
  function renderComments(status) {
    status = status || 'pending';
    var main = shellEls.main; main.textContent = '';
    main.appendChild(top('Blog comments', 'Comments appear under a post only after someone approves them.'));
    main.appendChild(howto('comments'));
    var tabs = h('div', { class: 'tabs', role: 'tablist' }, [['pending', 'Waiting'], ['approved', 'Approved'], ['rejected', 'Removed']].map(function (t) { return h('button', { type: 'button', role: 'tab', 'aria-selected': String(t[0] === status), onclick: function () { renderComments(t[0]); } }, t[1]); }));
    var wrap = h('div'); main.appendChild(tabs); main.appendChild(wrap);
    api('GET', '/comments?status=' + status).then(function (r) {
      if (!r.comments.length) { wrap.appendChild(h('div', { class: 'panel' }, h('p', { class: 'empty', text: status === 'pending' ? 'No comments waiting.' : 'None.' }))); return; }
      r.comments.forEach(function (c) {
        var ap = status !== 'approved' ? h('button', { class: 'btn small', type: 'button', text: 'Approve', onclick: function () { if (PRACTICE) return toast('Practice: this comment would be approved.'); busy(ap, true); api('POST', '/comments/' + c.id + '/approve').then(function () { toast('Approved. It’ll appear under the post in about 1–2 minutes.'); refreshWaiting(); renderComments(status); }).catch(function (e) { busy(ap, false); toast(e.message, true); }); } }) : null;
        var rm = status !== 'rejected' ? h('button', { class: 'btn ghost small', type: 'button', text: 'Remove', onclick: function () { if (PRACTICE) return toast('Practice: this comment would be removed.'); if (status === 'approved' && !confirm('Take this comment down from the website?')) return; busy(rm, true); api('POST', '/comments/' + c.id + '/reject').then(function () { toast('Removed.'); refreshWaiting(); renderComments(status); }).catch(function (e) { busy(rm, false); toast(e.message, true); }); } }) : null;
        wrap.appendChild(h('div', { class: 'panel change' }, h('div', { class: 'chead' }, h('div', null, h('h3', { text: c.name }), h('p', { class: 'hint' }, 'On “' + c.post + '” · ' + ago(c.created) + ' · ', c.email ? h('a', { href: 'mailto:' + c.email, text: c.email }) : 'no email given'))),
          h('p', { class: 'ctext', text: c.text }), h('div', { class: 'row' }, ap, rm)));
      });
    }).catch(function (e) { wrap.appendChild(h('p', { class: 'err', text: e.message })); });
  }

  /* ------------------------------------------------------------------ people + account (service mode) */
  var LEVELS = [['admin', 'Administrator'], ['editor', 'Editor'], ['contributor', 'Contributor']];
  function renderPeople() {
    var main = shellEls.main; main.textContent = '';
    main.appendChild(top('People', 'Everyone who can sign in to this admin, and what they can do.'));
    main.appendChild(howto('people'));
    var tb = h('tbody'), tbl = h('table', { class: 'users' }, h('thead', null, h('tr', null, h('th', { text: 'Name' }), h('th', { text: 'Level' }), h('th', { text: 'Status' }), h('th', { text: '' }))), tb);
    main.appendChild(h('div', { class: 'panel' }, h('h2', { text: 'Who has access' }), tbl));
    function draw() {
      api('GET', '/users').then(function (r) {
        tb.textContent = '';
        r.users.forEach(function (u) {
          var ed = ROLE() === 'editor', canManage = !ed || u.role === 'contributor';
          var me = u.id === USER.id, sel = h('select', { 'aria-label': 'Level for ' + u.name, disabled: me || ed || null });
          LEVELS.forEach(function (l) { sel.appendChild(h('option', { value: l[0], text: l[1] })); }); sel.value = u.role;
          sel.addEventListener('change', function () { api('PATCH', '/users/' + u.id, { role: sel.value }).then(function () { toast(u.name + ' is now ' + sel.options[sel.selectedIndex].text + '.'); }).catch(function (e) { sel.value = u.role; toast(e.message, true); }); });
          var acts = h('td', { class: 'acts' });
          if (!u.active && !u.disabled && canManage) acts.appendChild(h('button', { class: 'link', type: 'button', text: 'Resend invite', onclick: function () { api('PATCH', '/users/' + u.id, { resend_invite: true }).then(function (r) { if (r && r.invite_link) showInviteLink(u.name, r.invite_link); else toast('Invitation sent again to ' + u.email + '.'); }).catch(function (e) { toast(e.message, true); }); } }));
          if (!canManage) { /* editors manage contributors only */ } else if (!me) acts.appendChild(h('button', { class: 'link', type: 'button', text: u.disabled ? 'Turn on' : 'Turn off', onclick: function () { api('PATCH', '/users/' + u.id, { disabled: !u.disabled }).then(function () { toast(u.name + (u.disabled ? ' can sign in again.' : ' can no longer sign in.')); draw(); }).catch(function (e) { toast(e.message, true); }); } }));
          if (!me && !ed) acts.appendChild(h('button', { class: 'link danger', type: 'button', text: 'Remove', onclick: function () { if (!confirm('Remove ' + u.name + ' completely? (To keep their history but stop them signing in, use Turn off.)')) return; api('DELETE', '/users/' + u.id).then(function () { toast(u.name + ' was removed.'); draw(); }).catch(function (e) { toast(e.message, true); }); } }));
          tb.appendChild(h('tr', null, h('td', null, h('b', { text: u.name }), me ? h('small', { text: ' (you)' }) : null, h('br'), h('small', { class: 'muted', text: u.email })), h('td', null, sel), h('td', null, h('span', { class: 'chip ' + (u.disabled ? 'rejected' : u.active ? 'approved' : 'pending'), text: u.disabled ? 'Off' : u.active ? 'Active' : 'Invited' })), acts));
        });
      }).catch(function (e) { tb.appendChild(h('tr', null, h('td', { colspan: '4', class: 'err', text: e.message }))); });
    }
    draw();
    var nn = h('input', { autocomplete: 'off' }), ne = h('input', { type: 'email', autocomplete: 'off' }), nr = h('select');
    LEVELS.forEach(function (l) { if (ROLE() === 'admin' || l[0] === 'contributor') nr.appendChild(h('option', { value: l[0], text: l[1] })); }); nr.value = 'contributor';
    var err = h('p', { class: 'err', role: 'alert' }), btn = h('button', { class: 'btn', type: 'submit', text: 'Send invitation' });
    main.appendChild(h('div', { class: 'panel' }, h('h2', { text: 'Invite someone' }), h('p', { class: 'hint', text: 'They’ll get an email with a link to choose their own password. The link works for 7 days.' + (ROLE() === 'editor' ? ' Editors can invite contributors; ask an administrator to add an editor or administrator.' : '') }),
      h('form', { onsubmit: function (e) {
        e.preventDefault(); err.textContent = ''; busy(btn, true, 'Sending…');
        api('POST', '/users', { name: nn.value, email: ne.value, role: nr.value }).then(function (r) { if (r && r.invite_link) showInviteLink(nn.value, r.invite_link); else toast('Invitation sent to ' + ne.value + '.'); nn.value = ne.value = ''; busy(btn, false, 'Send invitation'); draw(); })
          .catch(function (e2) { busy(btn, false, 'Send invitation'); err.textContent = e2.message; });
      } }, h('div', { class: 'grid' }, field('Name', nn), field('Email', ne), field('Level', nr)), err, btn),
      h('details', { class: 'levels' }, h('summary', { text: 'What can each level do?' }),
        h('ul', null, h('li', null, h('b', { text: 'Administrator: ' }), 'everything, including inviting people, turning sections on or off, approving page changes and putting old versions back.'),
          h('li', null, h('b', { text: 'Editor: ' }), 'publishes blog posts, DTS dates, events, volunteer shifts, the Ellis Room week, the announcement bar, Instagram posts and resources straight away, approves contributors’ changes to those, invites contributors and moderates comments. Changes to page wording, page photos, FAQs, staff and board, testimonials and settings go to an administrator.'),
          h('li', null, h('b', { text: 'Contributor: ' }), 'can change anything, but nothing goes live until an editor or administrator approves it.')))));
    if (ROLE() !== 'admin') return;
    var log = h('ul', { class: 'hist' });
    main.appendChild(h('details', { class: 'panel' }, h('summary', { class: 'sumh', text: 'Activity log' }), log));
    api('GET', '/audit').then(function (r) { showSome(log, r.entries || [], function (a) { return h('li', null, h('span', { text: (a.name || 'Someone') + ': ' + a.action.replace(/-/g, ' ') + (a.detail ? ' (' + a.detail + ')' : '') }), h('time', { text: ago(a.at) })); }, 15, 25); }).catch(function () {});
  }
  function renderAccount() {
    var main = shellEls.main; main.textContent = '';
    main.appendChild(top('My account', USER.email + ' · ' + USER.roleName));
    main.appendChild(howto('account'));
    var cur = h('input', { type: 'password', autocomplete: 'current-password' }), pw = h('input', { type: 'password', autocomplete: 'new-password' }), pw2 = h('input', { type: 'password', autocomplete: 'new-password' });
    var err = h('p', { class: 'err', role: 'alert' }), btn = h('button', { class: 'btn slate', type: 'submit', text: 'Change my password' });
    main.appendChild(h('div', { class: 'panel' }, h('h2', { text: 'Change your password' }), h('form', { onsubmit: function (e) {
      e.preventDefault(); err.textContent = '';
      var bad = pwCheck(pw.value, ME, 10); if (bad) { err.textContent = bad; return; }
      if (pw.value !== pw2.value) { err.textContent = 'The two new passwords don’t match.'; return; }
      busy(btn, true);
      api('POST', '/me/password', { current: cur.value, password: pw.value }).then(function () { cur.value = pw.value = pw2.value = ''; busy(btn, false); toast('Password changed. You’ve been signed out on your other devices.'); }).catch(function (e2) { busy(btn, false); err.textContent = e2.message; });
    } }, h('div', { class: 'grid' }, field('Current password', cur), field('New password', pw, 'At least 10 characters.'), field('New password again', pw2)), err, btn)));
  }

  /* ------------------------------------------------------------------ editors & security (key mode) */
  function renderEditors() {
    var main = shellEls.main; main.textContent = '';
    main.appendChild(top('Editors & security', 'Everyone who can log in to this admin. Each person has their own password, and every change is saved with their name.'));
    var tbl = h('table', { class: 'users' }, h('thead', null, h('tr', null, h('th', { text: 'Name' }), h('th', { text: 'Added' }), h('th', { text: '' }))));
    var tb = h('tbody'); tbl.appendChild(tb);
    function draw() {
      tb.textContent = '';
      KEYS.users.forEach(function (u, i) {
        var me = norm(u.name) === norm(ME);
        tb.appendChild(h('tr', null, h('td', null, u.name, me ? h('small', { class: 'muted', text: ' (you)' }) : null), h('td', { text: u.added ? fmtDate(u.added) : '' }),
          h('td', { style: 'text-align:right' }, me ? null : h('button', { class: 'link', type: 'button', text: 'Remove', onclick: function () {
            if (!confirm('Remove ' + u.name + '? They won’t be able to log in any more.')) return;
            var nk = JSON.parse(JSON.stringify(KEYS)); nk.users.splice(i, 1);
            saveKeys(nk, 'Admin: remove editor ' + u.name + ' (by ' + ME + ')').then(function () { toast(u.name + ' was removed.'); draw(); }).catch(function (e) { toast('Couldn’t remove: ' + e.message, true); });
          } }))));
      });
    }
    loadKeysFresh().then(draw);
    main.appendChild(h('div', { class: 'panel' }, h('h2', { text: 'Who can log in' }), h('p', { class: 'hint', text: 'Removing someone stops them logging in here. If they might have kept a copy of the site’s key, also replace the key below.' }), tbl));
    var nn = h('input', { autocomplete: 'off' }), np = h('input', { type: 'password', autocomplete: 'new-password' }), np2 = h('input', { type: 'password', autocomplete: 'new-password' }), ne = h('p', { class: 'err', role: 'alert' });
    var nb = h('button', { class: 'btn', type: 'submit', text: 'Add editor' });
    main.appendChild(h('div', { class: 'panel' }, h('h2', { text: 'Add an editor' }), h('p', { class: 'hint', text: 'Choose a starting password together, in person or by phone. Don’t send it by email or text.' }),
      h('form', { onsubmit: function (e) {
        e.preventDefault(); ne.textContent = '';
        var name = nn.value.trim(); if (!name) { ne.textContent = 'Add their name.'; return; }
        if (KEYS.users.some(function (u) { return norm(u.name) === norm(name); })) { ne.textContent = 'There’s already an editor with that name.'; return; }
        var bad = pwCheck(np.value, name); if (bad) { ne.textContent = bad; return; }
        if (np.value !== np2.value) { ne.textContent = 'The two passwords don’t match.'; return; }
        busy(nb, true, 'Encrypting…');
        sealToken(TOKEN, name, np.value).then(function (u) {
          return loadKeysFresh().then(function () { var nk = JSON.parse(JSON.stringify(KEYS)); nk.users.push(u); return saveKeys(nk, 'Admin: add editor ' + name + ' (by ' + ME + ')'); });
        }).then(function () { nn.value = np.value = np2.value = ''; busy(nb, false, 'Add editor'); toast(name + ' can now log in.'); draw(); })
          .catch(function (e) { busy(nb, false, 'Add editor'); ne.textContent = 'Couldn’t add: ' + e.message; });
      } }, h('div', { class: 'grid' }, field('Name', nn), field('Password', np, 'At least ' + MIN_PW + ' characters.'), field('Password again', np2)), ne, nb)));
    var cp = h('input', { type: 'password', autocomplete: 'new-password' }), cp2 = h('input', { type: 'password', autocomplete: 'new-password' }), ce = h('p', { class: 'err', role: 'alert' });
    var cb = h('button', { class: 'btn slate', type: 'submit', text: 'Change my password' });
    main.appendChild(h('div', { class: 'panel' }, h('h2', { text: 'Change your password' }),
      h('form', { onsubmit: function (e) {
        e.preventDefault(); ce.textContent = '';
        var bad = pwCheck(cp.value, ME); if (bad) { ce.textContent = bad; return; }
        if (cp.value !== cp2.value) { ce.textContent = 'The two passwords don’t match.'; return; }
        cb.disabled = true;
        sealToken(TOKEN, ME, cp.value).then(function (u) {
          return loadKeysFresh().then(function () { var nk = JSON.parse(JSON.stringify(KEYS)); var i = nk.users.findIndex(function (x) { return norm(x.name) === norm(ME); }); u.added = (nk.users[i] || {}).added || u.added; if (i >= 0) nk.users[i] = u; else nk.users.push(u); return saveKeys(nk, 'Admin: ' + ME + ' changed their password'); });
        }).then(function () { cp.value = cp2.value = ''; cb.disabled = false; toast('Password changed.'); }).catch(function (e) { cb.disabled = false; ce.textContent = 'Couldn’t change it: ' + e.message; });
      } }, h('div', { class: 'grid' }, field('New password', cp), field('New password again', cp2)), ce, cb)));
    var rk = h('input', { type: 'password', autocomplete: 'off', placeholder: 'github_pat_…' }), rp = h('input', { type: 'password', autocomplete: 'current-password' }), re = h('p', { class: 'err', role: 'alert' });
    var rb = h('button', { class: 'btn ghost', type: 'submit', text: 'Replace the key' });
    var expTxt = TOKEN_EXPIRES ? 'The current key expires on ' + new Date(TOKEN_EXPIRES.replace(' UTC', 'Z').replace(' ', 'T')).toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric' }) + '. ' : '';
    main.appendChild(h('div', { class: 'panel' }, h('h2', { text: 'Replace the GitHub key' }),
      h('p', { class: 'hint', text: expTxt + 'Do this before the key expires, or if someone who left might have a copy. Make the new key the same way as at setup, then delete the old one on GitHub. Because each editor’s copy is locked with their own password, everyone else will need to be added again afterwards.' }),
      h('form', { onsubmit: function (e) {
        e.preventDefault(); re.textContent = '';
        var t = rk.value.trim(); if (!/^(github_pat_|ghp_)[A-Za-z0-9_]{20,}$/.test(t)) { re.textContent = 'That doesn’t look like a GitHub token.'; return; }
        var bad = pwCheck(rp.value, ME); if (bad) { re.textContent = bad; return; }
        if (!confirm('Replace the key? Everyone except you will need to be added again.')) return;
        rb.disabled = true; var old = TOKEN; TOKEN = t;
        gh('GET', '/repos/' + REPO + '/contents/content/settings.json?ref=' + BRANCH).then(function () { return sealToken(t, ME, rp.value); })
          .then(function (u) { return saveKeys({ version: 1, repo: REPO, users: [u] }, 'Admin: key replaced by ' + ME); })
          .then(function () { rk.value = rp.value = ''; rb.disabled = false; toast('Key replaced. Now delete the old key on GitHub, and re-add the other editors.'); renderEditors(); })
          .catch(function (e) { TOKEN = old; rb.disabled = false; re.textContent = 'That key didn’t work: ' + e.message; });
      } }, h('div', { class: 'grid' }, field('New GitHub key', rk), field('Your password (new or current)', rp)), re, rb)));
  }

  /* ------------------------------------------------------------------ help: guide, practice mode, tour */
  function renderGuide() {
    var main = shellEls.main; main.textContent = '';
    main.appendChild(top('Help guide', 'Every “How this works” panel in one place. Print it or save it as a PDF to keep a copy.', [h('button', { class: 'btn ghost', type: 'button', text: 'Print', onclick: function () { window.print(); } }), h('button', { class: 'btn slate', type: 'button', text: 'Take the tour', onclick: function () { startTour(); } })]));
    var levels = SERVICE ? { admin: 'Administrator', editor: 'Editor', contributor: 'Contributor' }[ROLE()] : 'Editor';
    main.appendChild(h('div', { class: 'panel' }, h('h2', { text: 'Your level: ' + levels }), h('p', { class: 'hint', text: SERVICE ? (ROLE() === 'contributor' ? 'Everything you change is sent to an editor or administrator to approve. You’ll get an email when it’s approved or sent back.' : ROLE() === 'editor' ? 'You publish blog posts, DTS dates, events, volunteer shifts, the Ellis Room week, the announcement bar, Instagram posts and resources straight away, approve contributors’ changes to those, invite contributors and moderate comments. Changes to page wording, page photos, FAQs, staff and board, testimonials and settings go to an administrator to approve.' : 'You can do everything, including inviting people, approving changes and putting old versions back.') : 'Every editor can publish every section. Changes go live in about 1–2 minutes.' }),
      h('ol', { class: 'basics' }, h('li', { text: 'Choose a section in the menu (on a phone, tap ☰ Menu).' }), h('li', { text: 'Make your changes. Nothing is saved until you press the button at the bottom.' }), h('li', { text: SERVICE && ROLE() === 'contributor' ? 'Press “Submit for approval”.' : 'Press “Publish”. Watch the message at the top: it tells you when it’s live.' }), h('li', { text: 'Made a mistake? Open the section and press History to see or put back an earlier version.' }))));
    var order = ['overview', 'stats', 'visual'].concat(SECTIONS.map(function (s) { return s.id; }), SERVICE ? ['approvals', 'mine', 'comments', 'people', 'account'] : []);
    order = order.filter(function (id, i) { return order.indexOf(id) === i; });
    order.forEach(function (id) {
      if (!HOWTO[id]) return;
      var s = id === 'overview' ? null : SECTIONS.filter(function (x) { return x.id === id; })[0];
      var title = s ? s.title : { overview: 'Getting started', stats: 'How it’s going (visitor numbers)', visual: 'Visual editor', approvals: 'Approving changes', mine: 'Your submitted changes', comments: 'Blog comments', people: 'People and levels', account: 'Your account' }[id];
      main.appendChild(h('div', { class: 'panel guide-item' }, h('h2', { text: title }), h('ol', null, HOWTO[id].map(function (t) { return h('li', { text: t }); }))));
    });
  }
  function setPractice(on) {
    PRACTICE = on; DIRTY = false;
    showAppKeep(CUR || 'overview');
    toast(on ? 'Practice mode is on. Try anything: nothing will change on the website.' : 'Practice mode is off. Changes now go to the website.');
  }
  function openHelp(anchor) {
    var old = document.querySelector('.help-menu'); if (old) { old.remove(); return; }
    var m = h('div', { class: 'help-menu', role: 'menu' },
      h('button', { type: 'button', role: 'menuitem', text: 'Take the tour', onclick: function () { m.remove(); startTour(); } }),
      h('button', { type: 'button', role: 'menuitem', text: PRACTICE ? 'Leave practice mode' : 'Practice mode (nothing goes live)', onclick: function () { m.remove(); setPractice(!PRACTICE); } }),
      h('button', { type: 'button', role: 'menuitem', text: 'Help guide (printable)', onclick: function () { m.remove(); go('guide'); } }));
    anchor.parentNode.insertBefore(m, anchor);
    setTimeout(function () { document.addEventListener('click', function off(e) { if (!m.contains(e.target)) { m.remove(); document.removeEventListener('click', off); } }); }, 0);
  }

  var TOUR = null;
  function tourSteps() {
    var r = ROLE(), contrib = SERVICE && r === 'contributor';
    var steps = [
      { title: 'Welcome to the site admin 👋', text: 'This is where you keep the YWAM San Francisco website up to date. This quick tour shows you around. It takes about a minute.' },
      { sel: '[data-tour="nav"]', title: 'The menu', text: 'Everything you can change is listed here, grouped the same way as the website: DTS, People, Serve, News and Site.', side: 'right', mobileMenu: true },
      { go: 'dts', sel: '[data-tour="howto"]', title: '“How this works”', text: 'Every section starts with the exact steps for that task. Open it whenever you’re unsure.' },
      { sel: '[data-tour="form"]', title: 'Make your changes', text: 'Edit the text, dates and photos here. Use the arrows to reorder items, ✕ to delete one, and “+ Add” to add a new one. Nothing changes on the website yet.' },
      { sel: '[data-tour="save"]', showBar: true, title: contrib ? 'Submit for approval' : 'Publish', text: contrib ? 'When you’re happy, press “Submit for approval”. An editor or administrator checks it, and you get an email when it’s approved or sent back with a note.' : (r === 'editor' ? 'When you’re happy, press the button at the bottom. Blog posts, dates, events, volunteer shifts, the Ellis Room week, the announcement bar, Instagram and resources are published straight away (live about 1–2 minutes later). Page wording and design say “Submit for approval”: an administrator checks them first.' : 'When you’re happy, press “Publish”. Your change is live on the website about 1–2 minutes later, and a message at the top tells you when.') },
      !contrib ? { sel: '[data-tour="history"]', title: 'History and undo', text: 'Every published version is kept. Press History to see what changed and who changed it' + (r === 'admin' ? ', and to put an earlier version back in one click.' : '. An administrator can put an earlier version back.') } : null,
      SERVICE && r !== 'contributor' ? { go: 'overview', sel: '.side .grp', title: 'Your to-do list', text: 'Changes waiting for your approval and new blog comments appear under “To do”, with a number when something is waiting. You’ll also get an email.', side: 'right', mobileMenu: true } : null,
      { go: 'overview', sel: '.nav[data-id="visual"]', title: 'Visual editor', text: 'The quickest way to change words and photos: open a page, click the outlined text right on it, and type. Check it on Desktop, Tablet and Phone, then publish. Your edits are kept as a draft until you do.', side: 'right', mobileMenu: true },
      { sel: '.nav[data-id="blog"]', title: 'Blog posts', text: 'Write new posts, save drafts, schedule them for a later date and preview them in the site’s style. New posts can take comments, which wait for approval.', side: 'right', mobileMenu: true },
      { sel: '[data-tour="help"]', title: 'Help is always here', text: 'Replay this tour, open the printable guide, or switch on practice mode to try everything without changing the website.', side: 'right', mobileMenu: true },
      { go: 'overview', title: 'You’re ready!', text: 'Tip: start in practice mode if you want to experiment. When you’re ready, pick a section and make your first change.', final: true }
    ];
    return steps.filter(Boolean);
  }
  function startTour() {
    endTour();
    var steps = tourSteps(), i = 0;
    var shade = h('div', { class: 'tour-shade' }), ring = h('div', { class: 'tour-ring' }), card = h('div', { class: 'tour-card', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'tour-t' });
    document.body.appendChild(shade); document.body.appendChild(ring); document.body.appendChild(card);
    TOUR = { shade: shade, ring: ring, card: card };
    function finish() {
      endTour();
      if (SERVICE) { if (USER && !USER.toured) { USER.toured = true; api('POST', '/me/toured').catch(function () {}); } }
      else LS.set('toured.' + norm(ME), '1');
    }
    function show() {
      var st = steps[i];
      shellEls.bar.classList.toggle('tour-show', !!st.showBar);
      var mobile = window.matchMedia('(max-width:860px)').matches;
      shellEls.side.classList.toggle('open', !!(st.mobileMenu && mobile));
      var ready = st.go && st.go !== CUR ? new Promise(function (res) { go(st.go, true); var n = 0; (function wait() { if ((!st.sel || document.querySelector(st.sel)) || n++ > 40) return res(); setTimeout(wait, 100); })(); }) : Promise.resolve();
      ready.then(function () {
        var el = st.sel ? document.querySelector(st.sel) : null;
        card.textContent = '';
        card.appendChild(h('small', { class: 'kick', text: 'Step ' + (i + 1) + ' of ' + steps.length }));
        card.appendChild(h('h2', { id: 'tour-t', text: st.title }));
        card.appendChild(h('p', { text: st.text }));
        var next = h('button', { class: 'btn', type: 'button', text: st.final ? 'Finish' : 'Next', onclick: function () { if (st.final) return finish(); i++; show(); } });
        card.appendChild(h('div', { class: 'row' }, i ? h('button', { class: 'btn ghost small', type: 'button', text: 'Back', onclick: function () { i--; show(); } }) : null, next, !st.final ? h('button', { class: 'link', type: 'button', text: 'Skip tour', onclick: finish }) : null,
          st.final && !PRACTICE ? h('button', { class: 'btn ghost small', type: 'button', text: 'Try practice mode', onclick: function () { finish(); setPractice(true); } }) : null));
        if (el) {
          var tall = el.getBoundingClientRect().height > window.innerHeight * 0.45, docked = mobile || tall;
          el.scrollIntoView({ block: docked ? 'start' : 'center', behavior: 'instant' });
          if (docked && !(st.mobileMenu && mobile)) window.scrollBy(0, -16);
          setTimeout(function () {
            var r = el.getBoundingClientRect(), pad = 6;
            if (docked) {
              var maxH = window.innerHeight - card.offsetHeight - 40;
              ring.style.cssText = 'display:block;top:' + Math.max(4, r.top - pad) + 'px;left:' + (r.left - pad) + 'px;width:' + (r.width + pad * 2) + 'px;height:' + Math.max(40, Math.min(r.height + pad * 2, maxH)) + 'px';
              shade.classList.add('ringed');
              card.style.cssText = mobile ? 'left:12px;right:12px;bottom:12px' : 'right:24px;bottom:24px;width:360px';
              return;
            }
            ring.style.cssText = 'display:block;top:' + (r.top - pad) + 'px;left:' + (r.left - pad) + 'px;width:' + (r.width + pad * 2) + 'px;height:' + Math.min(r.height + pad * 2, window.innerHeight - 20) + 'px';
            shade.classList.add('ringed');
            var cw = Math.min(360, window.innerWidth - 32), ch = card.offsetHeight, x, y;
            if (st.side === 'right' && r.right + cw + 24 < window.innerWidth) { x = r.right + 18; y = Math.max(16, Math.min(r.top, window.innerHeight - ch - 16)); }
            else if (r.bottom + ch + 24 < window.innerHeight) { x = Math.max(16, Math.min(r.left, window.innerWidth - cw - 16)); y = r.bottom + 14; }
            else { x = Math.max(16, Math.min(r.left, window.innerWidth - cw - 16)); y = Math.max(16, r.top - ch - 14); }
            card.style.cssText = 'left:' + x + 'px;top:' + y + 'px;width:' + cw + 'px';
          }, 60);
        } else { ring.style.cssText = 'display:none'; shade.classList.remove('ringed'); card.style.cssText = 'left:50%;top:50%;transform:translate(-50%,-50%);width:' + Math.min(420, window.innerWidth - 32) + 'px'; }
        next.focus();
      });
    }
    card.addEventListener('keydown', function (e) { if (e.key === 'Escape') finish(); });
    show();
  }
  function endTour() {
    if (!TOUR) return;
    TOUR.shade.remove(); TOUR.ring.remove(); TOUR.card.remove(); TOUR = null;
    if (shellEls.bar) shellEls.bar.classList.remove('tour-show');
    if (shellEls.side) shellEls.side.classList.remove('open');
  }
  window.addEventListener('resize', function () { if (TOUR) endTour(); });

  boot();
})();
