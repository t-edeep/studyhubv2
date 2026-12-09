(function () {
  var BACKEND_KEY = 'pc_stream_backend_url';
  var SESSION_KEY = 'pc_stream_ml_session';

  var basePath = (window.location.pathname || '/').replace(/\/(?:index\.html|stream\.html|admin\.html)?$/, '');
  if (basePath === '/') basePath = '';

  function normalizeOrigin(raw) {
    if (!raw || typeof raw !== 'string') return '';
    var cleaned = raw.trim().replace(/\/+$/, '').replace(/\/api$/i, '');
    if (!/^https?:\/\//i.test(cleaned)) return '';
    return cleaned;
  }

  // Capture ?backend=https://... if opened via magic link, clean URL without leaving site
  try {
    var search = new URLSearchParams(window.location.search);
    var fromQuery = normalizeOrigin(search.get('backend') || search.get('server') || '');
    if (fromQuery) {
      localStorage.setItem(BACKEND_KEY, fromQuery);
      search.delete('backend');
      search.delete('server');
      var nextQs = search.toString();
      var nextUrl = window.location.pathname + (nextQs ? '?' + nextQs : '') + window.location.hash;
      window.history.replaceState({}, '', nextUrl);
    }
  } catch (e) {}

  var activeBackendOrigin = normalizeOrigin(localStorage.getItem(BACKEND_KEY) || '');
  var isSameOriginHosted = /^(127\.0\.0\.1|localhost|192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(window.location.hostname) ||
    window.location.hostname.endsWith('.trycloudflare.com');

  var originalFetch = window.fetch.bind(window);
  var OriginalWebSocket = window.WebSocket;

  function resolveLiveJson() {
    if (isSameOriginHosted) {
      activeBackendOrigin = window.location.origin;
      return Promise.resolve(activeBackendOrigin);
    }
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, 2500) : null;
    return originalFetch('./live-server.json?t=' + Date.now(), {
      cache: 'no-store',
      signal: ctrl ? ctrl.signal : undefined,
    })
      .then(function (res) {
        if (timer) clearTimeout(timer);
        if (!res.ok) return activeBackendOrigin;
        return res.json();
      })
      .then(function (data) {
        if (data && data.tunnelUrl) {
          var liveUrl = normalizeOrigin(data.tunnelUrl);
          if (liveUrl) {
            activeBackendOrigin = liveUrl;
            localStorage.setItem(BACKEND_KEY, liveUrl);
          }
        }
        return activeBackendOrigin;
      })
      .catch(function () {
        if (timer) clearTimeout(timer);
        return activeBackendOrigin;
      });
  }

  var backendReadyPromise = resolveLiveJson();

  function rewriteApiUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return null;
    var parsed;
    try {
      parsed = new URL(rawUrl, window.location.href);
    } catch (e) {
      return null;
    }

    var p = parsed.pathname || '';
    var apiPrefix = basePath + '/api';
    var rest = null;
    if (p === apiPrefix || p.indexOf(apiPrefix + '/') === 0) {
      rest = '/api' + p.slice(apiPrefix.length);
    } else if (p === '/api' || p.indexOf('/api/') === 0) {
      rest = p;
    } else if (p.indexOf('/host/') === 0) {
      rest = p;
    }
    if (!rest) return null;

    var targetBase = activeBackendOrigin || window.location.origin;
    return targetBase + rest + (parsed.search || '') + (parsed.hash || '');
  }

  window.fetch = function (input, init) {
    var rawUrl = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);

    return backendReadyPromise.then(function () {
      var rewritten = rewriteApiUrl(rawUrl);
      if (!rewritten) {
        return originalFetch(input, init);
      }

      var nextInit = Object.assign({}, init || {});
      var headers = new Headers(
        (init && init.headers) || (input instanceof Request ? input.headers : undefined)
      );
      var savedSession = '';
      try { savedSession = localStorage.getItem(SESSION_KEY) || ''; } catch (e) {}
      if (savedSession && !headers.has('X-Ml-Session')) {
        headers.set('X-Ml-Session', savedSession);
      }
      nextInit.headers = headers;

      if (!isSameOriginHosted) {
        nextInit.credentials = 'include';
      }

      var finalInput = input instanceof Request ? new Request(rewritten, nextInit) : rewritten;
      return originalFetch(finalInput, input instanceof Request ? undefined : nextInit).then(function (resp) {
        try {
          var returnedSession = resp.headers.get('X-Ml-Session');
          if (returnedSession) {
            localStorage.setItem(SESSION_KEY, returnedSession);
          }
          if (rewritten.indexOf('/api/logout') !== -1 && resp.ok) {
            localStorage.removeItem(SESSION_KEY);
          }
        } catch (e) {}
        return resp;
      });
    });
  };

  // Patch WebSocket so wss://<github.io>/pc-stream/api/host/stream/web_socket routes cleanly to PC tunnel
  function BridgedWebSocket(url, protocols) {
    var targetUrl = String(url);
    try {
      var wsParsed = new URL(targetUrl, window.location.href);
      var p = wsParsed.pathname || '';
      var apiPrefix = basePath + '/api';
      var rest = null;
      if (p.indexOf(apiPrefix + '/') === 0 || p === apiPrefix) {
        rest = '/api' + p.slice(apiPrefix.length);
      } else if (p.indexOf('/api/') === 0 || p.indexOf('/host/') === 0) {
        rest = p;
      }

      if (rest && activeBackendOrigin && !isSameOriginHosted) {
        var wsOrigin = activeBackendOrigin.replace(/^http(s)?:/i, 'ws$1:');
        var finalParsed = new URL(wsOrigin + rest + (wsParsed.search || ''));
        var savedSession = '';
        try { savedSession = localStorage.getItem(SESSION_KEY) || ''; } catch (e) {}
        if (savedSession) {
          finalParsed.searchParams.set('ml_session', savedSession);
        }
        targetUrl = finalParsed.toString();
      }
    } catch (e) {}

    return protocols !== undefined
      ? new OriginalWebSocket(targetUrl, protocols)
      : new OriginalWebSocket(targetUrl);
  }
  BridgedWebSocket.prototype = OriginalWebSocket.prototype;
  BridgedWebSocket.CONNECTING = OriginalWebSocket.CONNECTING;
  BridgedWebSocket.OPEN = OriginalWebSocket.OPEN;
  BridgedWebSocket.CLOSING = OriginalWebSocket.CLOSING;
  BridgedWebSocket.CLOSED = OriginalWebSocket.CLOSED;
  window.WebSocket = BridgedWebSocket;

  // Compact bottom/top PC Backend Status Bar on non-streaming pages (mirrors PS5 Remote Play UX)
  function mountServerBar() {
    if (isSameOriginHosted || /\/stream\.html$/i.test(window.location.pathname)) {
      return;
    }

    var bar = document.createElement('div');
    bar.id = 'pc-bridge-bar';
    bar.style.cssText =
      'position:fixed;right:12px;bottom:12px;z-index:99999;display:flex;align-items:center;gap:8px;' +
      'padding:8px 12px;border-radius:999px;background:rgba(15,23,42,0.92);border:1px solid rgba(148,163,184,0.28);' +
      'color:#f8fafc;font:500 12px/1 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;' +
      'backdrop-filter:blur(10px);box-shadow:0 8px 28px rgba(0,0,0,0.45);';

    var dot = document.createElement('span');
    dot.style.cssText = 'width:8px;height:8px;border-radius:50%;background:#f59e0b;display:inline-block;';

    var label = document.createElement('span');
    label.textContent = 'Checking PC...';

    var editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.textContent = 'PC URL';
    editBtn.style.cssText =
      'background:rgba(56,189,248,0.18);border:1px solid rgba(56,189,248,0.4);color:#7dd3fc;' +
      'border-radius:999px;padding:4px 9px;font-size:11px;cursor:pointer;';

    editBtn.onclick = function () {
      var entered = window.prompt(
        'Enter your PC Cloudflare HTTPS or LAN URL (leave blank to reload live-server.json):',
        activeBackendOrigin || ''
      );
      if (entered === null) return;
      var norm = normalizeOrigin(entered);
      if (entered.trim() === '') {
        localStorage.removeItem(BACKEND_KEY);
        activeBackendOrigin = '';
        window.location.reload();
        return;
      }
      if (!norm) {
        alert('Invalid URL. Example: https://xxxx.trycloudflare.com');
        return;
      }
      localStorage.setItem(BACKEND_KEY, norm);
      window.location.reload();
    };

    bar.appendChild(dot);
    bar.appendChild(label);
    bar.appendChild(editBtn);
    document.body.appendChild(bar);

    backendReadyPromise.then(function () {
      if (!activeBackendOrigin) {
        dot.style.background = '#ef4444';
        label.textContent = 'PC URL Missing';
        return;
      }
      originalFetch(activeBackendOrigin + '/api/user', {
        headers: localStorage.getItem(SESSION_KEY) ? { 'X-Ml-Session': localStorage.getItem(SESSION_KEY) } : {},
      })
        .then(function (r) {
          if (r.status === 200 || r.status === 401 || r.status === 403) {
            dot.style.background = '#22c55e';
            label.textContent = 'PC Online';
          } else {
            dot.style.background = '#f59e0b';
            label.textContent = 'PC Offline (' + r.status + ')';
          }
        })
        .catch(function () {
          dot.style.background = '#ef4444';
          label.textContent = 'PC Offline';
        });
    });
  }

  // Keep controller & keyboard focus locked inside the game stream on iPad Safari
  function setupStreamControllerSafeguards() {
    if (!/\/stream\.html$/i.test(window.location.pathname)) {
      return;
    }

    function isInteractiveControlFocused() {
      var el = document.activeElement;
      if (!el) return false;
      var tag = el.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
      var modal = document.getElementById('modal-overlay');
      if (modal && !modal.classList.contains('modal-disabled')) return true;
      var sidebar = document.getElementById('sidebar-root');
      if (sidebar && sidebar.classList.contains('sidebar-show') && sidebar.contains(el)) return true;
      return false;
    }

    function keepFocusInGame() {
      if (isInteractiveControlFocused()) return;
      var inputEl = document.getElementById('input');
      if (inputEl && document.activeElement !== inputEl) {
        try {
          inputEl.focus({ preventScroll: true });
        } catch (e) {}
      }
    }

    // Prevent browser tab switching / back shortcuts when streaming
    window.addEventListener(
      'keydown',
      function (e) {
        if (isInteractiveControlFocused()) return;
        if (
          e.key === 'Tab' ||
          ((e.metaKey || e.ctrlKey) && (e.key === '[' || e.key === ']' || e.key === 'Tab' || e.key === 'w')) ||
          (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight'))
        ) {
          e.preventDefault();
          e.stopPropagation();
          keepFocusInGame();
        }
      },
      true
    );

    // Return focus to game canvas immediately after clicking sidebar or stream buttons
    document.addEventListener(
      'pointerup',
      function () {
        setTimeout(keepFocusInGame, 50);
      },
      true
    );

    window.addEventListener('gamepadconnected', keepFocusInGame);
    setInterval(keepFocusInGame, 1000);

    // Non-intrusive 5-second tip if opened in multi-tab Safari instead of Standalone PWA / Fullscreen
    var isStandalonePwa =
      window.navigator.standalone === true ||
      (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches);
    var isIPad = /iPad|Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1;
    if (isIPad && !isStandalonePwa) {
      var tip = document.createElement('div');
      tip.textContent = 'Tip: Open from Home Screen App (Share -> Add to Home Screen) so L1/R1 never switch Safari tabs.';
      tip.style.cssText =
        'position:fixed;top:12px;left:50%;transform:translateX(-50%);z-index:99998;max-width:92vw;' +
        'padding:8px 14px;border-radius:999px;background:rgba(15,23,42,0.88);border:1px solid rgba(56,189,248,0.45);' +
        'color:#e2e8f0;font:500 12px/1.3 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;' +
        'pointer-events:none;transition:opacity 0.5s ease;';
      document.body.appendChild(tip);
      setTimeout(function () {
        tip.style.opacity = '0';
        setTimeout(function () {
          if (tip.parentNode) tip.parentNode.removeChild(tip);
        }, 600);
      }, 5000);
    }
  }

  function onDomReady() {
    mountServerBar();
    setupStreamControllerSafeguards();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', onDomReady);
  } else {
    onDomReady();
  }
})();
