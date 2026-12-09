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

  // Polyfill Element.prototype.requestFullscreen for iPadOS / iOS Safari (webkitRequestFullscreen + video/viewport fallback)
  (function installSafariFullscreenPolyfill() {
    if (typeof Element === 'undefined' || !/\/stream\.html$/i.test(window.location.pathname)) {
      return;
    }

    var proto = Element.prototype;
    if (!proto.requestFullscreen) {
      proto.requestFullscreen = function (opts) {
        var el = this;
        var webkitReq = el.webkitRequestFullscreen || el.webkitRequestFullScreen;
        if (typeof webkitReq === 'function') {
          try {
            var res = webkitReq.call(el, opts);
            return Promise.resolve(res);
          } catch (e) {}
        }
        // Fallback: use native iOS video fullscreen if a <video> element exists, otherwise CSS edge-to-edge immersive mode
        var videoEl = document.querySelector('video');
        if (videoEl && typeof videoEl.webkitEnterFullscreen === 'function') {
          try {
            videoEl.webkitEnterFullscreen();
            return Promise.resolve();
          } catch (e) {}
        }
        document.documentElement.classList.toggle('pc-css-fullscreen');
        try { window.scrollTo(0, 1); } catch (e) {}
        return Promise.resolve();
      };
    }

    if (!document.exitFullscreen) {
      document.exitFullscreen = function () {
        var webkitExit = document.webkitExitFullscreen || document.webkitCancelFullScreen;
        if (typeof webkitExit === 'function') {
          try { return Promise.resolve(webkitExit.call(document)); } catch (e) {}
        }
        document.documentElement.classList.remove('pc-css-fullscreen');
        return Promise.resolve();
      };
    }
  })();

  // Keep controller & keyboard focus locked inside the game stream on iPad Safari,
  // map Share+Options -> PS/Guide button (bypassing iPadOS PS button hijack), and add sidebar helper
  function setupStreamControllerSafeguards() {
    if (!/\/stream\.html$/i.test(window.location.pathname)) {
      return;
    }

    var virtualPsPulseUntil = 0;

    // Wrap navigator.getGamepads so Share (8) + Options (9) or clicking "PS Button" triggers Xbox/PlayStation Guide (16)
    if (typeof navigator !== 'undefined' && typeof navigator.getGamepads === 'function') {
      var origGetGamepads = navigator.getGamepads.bind(navigator);
      try {
        Object.defineProperty(navigator, 'getGamepads', {
          configurable: true,
          value: function () {
            var list = origGetGamepads();
            if (!list) return list;
            var now = Date.now();
            var patched = [];
            for (var i = 0; i < list.length; i++) {
              var gp = list[i];
              if (!gp) {
                patched.push(gp);
                continue;
              }
              var shareDown = gp.buttons && gp.buttons[8] && gp.buttons[8].pressed;
              var optDown = gp.buttons && gp.buttons[9] && gp.buttons[9].pressed;
              var comboActive = Boolean(shareDown && optDown);
              var pulseActive = now < virtualPsPulseUntil;
              if (!comboActive && !pulseActive) {
                patched.push(gp);
                continue;
              }

              var nextButtons = [];
              for (var b = 0; b < Math.max(gp.buttons.length, 17); b++) {
                var srcBtn = gp.buttons[b] || { pressed: false, touched: false, value: 0 };
                if (comboActive && (b === 8 || b === 9)) {
                  nextButtons.push({ pressed: false, touched: false, value: 0 });
                } else if (b === 16) {
                  nextButtons.push({ pressed: true, touched: true, value: 1 });
                } else {
                  nextButtons.push(srcBtn);
                }
              }

              patched.push({
                id: gp.id,
                index: gp.index,
                connected: gp.connected,
                timestamp: gp.timestamp,
                mapping: gp.mapping,
                axes: gp.axes,
                buttons: nextButtons,
                vibrationActuator: gp.vibrationActuator,
                hapticActuators: gp.hapticActuators,
              });
            }
            return patched;
          },
        });
      } catch (e) {}
    }

    // Add CSS for edge-to-edge fallback + prevent accidental iOS text selection / highlight
    var style = document.createElement('style');
    style.textContent =
      'html.stream, body.stream { height: 100dvh !important; width: 100vw !important; overflow: hidden !important; -webkit-user-select: none; user-select: none; touch-action: none; }' +
      'html.pc-css-fullscreen #root, html.pc-css-fullscreen canvas, html.pc-css-fullscreen video { position: fixed !important; inset: 0 !important; width: 100vw !important; height: 100dvh !important; object-fit: contain; }' +
      '#pc-ps-guide-btn { width: 100%; margin-top: 6px; padding: 8px 10px; border-radius: 6px; border: 1px solid rgba(56,189,248,0.45); background: rgba(14,165,233,0.22); color: #e0f2fe; font-weight: 600; cursor: pointer; }';
    document.head.appendChild(style);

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

    function syncSidebarTabIndex() {
      var sidebarRoot = document.getElementById('sidebar-root');
      var sidebarBtn = document.getElementById('sidebar-button');
      if (sidebarBtn) sidebarBtn.setAttribute('tabindex', '-1');
      if (!sidebarRoot) return;
      var open = sidebarRoot.classList.contains('sidebar-show');
      var buttons = sidebarRoot.querySelectorAll('button, a, select, input');
      for (var i = 0; i < buttons.length; i++) {
        buttons[i].setAttribute('tabindex', open ? '0' : '-1');
      }
    }

    function injectSidebarHelpers() {
      var parent = document.getElementById('sidebar-parent');
      if (!parent || document.getElementById('pc-ps-guide-btn')) return;

      var psBtn = document.createElement('button');
      psBtn.id = 'pc-ps-guide-btn';
      psBtn.type = 'button';
      psBtn.textContent = 'PS / Steam Guide (or Share+Options)';
      psBtn.onclick = function () {
        virtualPsPulseUntil = Date.now() + 220;
        var sidebarRoot = document.getElementById('sidebar-root');
        if (sidebarRoot) sidebarRoot.classList.remove('sidebar-show');
        setTimeout(keepFocusInGame, 30);
      };
      parent.appendChild(psBtn);
    }

    function keepFocusInGame() {
      syncSidebarTabIndex();
      injectSidebarHelpers();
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

    // Return focus to game canvas immediately after tapping buttons + collapse Safari address bar
    document.addEventListener(
      'pointerup',
      function () {
        setTimeout(keepFocusInGame, 50);
        try { window.scrollTo(0, 1); } catch (e) {}
      },
      true
    );

    window.addEventListener('gamepadconnected', keepFocusInGame);
    setInterval(keepFocusInGame, 800);

    var isIPad = /iPad|Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1;
    var isStandalonePwa =
      window.navigator.standalone === true ||
      (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches);
    if (isIPad && !isStandalonePwa) {
      var tip = document.createElement('div');
      tip.textContent = 'PS Button combo: Share + Options  |  If L1/R1 switch tabs, close other Safari tabs in this window.';
      tip.style.cssText =
        'position:fixed;top:10px;left:50%;transform:translateX(-50%);z-index:99998;max-width:94vw;text-align:center;' +
        'padding:8px 14px;border-radius:999px;background:rgba(15,23,42,0.9);border:1px solid rgba(56,189,248,0.45);' +
        'color:#e2e8f0;font:500 12px/1.3 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;' +
        'pointer-events:none;transition:opacity 0.5s ease;';
      document.body.appendChild(tip);
      setTimeout(function () {
        tip.style.opacity = '0';
        setTimeout(function () {
          if (tip.parentNode) tip.parentNode.removeChild(tip);
        }, 600);
      }, 6500);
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
