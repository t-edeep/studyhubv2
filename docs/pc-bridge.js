(function () {
  var BACKEND_KEY = 'pc_stream_backend_url';
  var BACKEND_MANUAL_KEY = 'pc_stream_backend_manual';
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
  var hasQueryBackend = false;
  try {
    var search = new URLSearchParams(window.location.search);
    var fromQuery = normalizeOrigin(search.get('backend') || search.get('server') || '');
    if (fromQuery) {
      hasQueryBackend = true;
      localStorage.setItem(BACKEND_KEY, fromQuery);
      localStorage.setItem(BACKEND_MANUAL_KEY, '1');
      search.delete('backend');
      search.delete('server');
      var nextQs = search.toString();
      var nextUrl = window.location.pathname + (nextQs ? '?' + nextQs : '') + window.location.hash;
      window.history.replaceState({}, '', nextUrl);
    }
  } catch (e) {}

  var activeBackendOrigin = normalizeOrigin(localStorage.getItem(BACKEND_KEY) || '');
  var isManualBackend = hasQueryBackend || (function () {
    try { return localStorage.getItem(BACKEND_MANUAL_KEY) === '1'; } catch (e) { return false; }
  })();
  var isSameOriginHosted = /^(127\.0\.0\.1|localhost|192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(window.location.hostname) ||
    window.location.hostname.endsWith('.trycloudflare.com');

  var originalFetch = window.fetch.bind(window);
  var OriginalWebSocket = window.WebSocket;

  function probeBackendAlive(origin) {
    if (!origin) return Promise.resolve(false);
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, 2500) : null;
    var headers = {};
    try {
      var s = localStorage.getItem(SESSION_KEY);
      if (s) headers['X-Ml-Session'] = s;
    } catch (e) {}
    return originalFetch(origin + '/api/user', {
      headers: headers,
      signal: ctrl ? ctrl.signal : undefined,
    })
      .then(function (r) {
        if (timer) clearTimeout(timer);
        return r.status === 200 || r.status === 401 || r.status === 403;
      })
      .catch(function () {
        if (timer) clearTimeout(timer);
        return false;
      });
  }

  function fetchLiveJsonUrl() {
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, 2500) : null;
    return originalFetch('./live-server.json?t=' + Date.now(), {
      cache: 'no-store',
      signal: ctrl ? ctrl.signal : undefined,
    })
      .then(function (res) {
        if (timer) clearTimeout(timer);
        if (!res.ok) return '';
        return res.json();
      })
      .then(function (data) {
        return data && data.tunnelUrl ? normalizeOrigin(data.tunnelUrl) : '';
      })
      .catch(function () {
        if (timer) clearTimeout(timer);
        return '';
      });
  }

  function resolveLiveJson() {
    if (isSameOriginHosted) {
      activeBackendOrigin = window.location.origin;
      return Promise.resolve(activeBackendOrigin);
    }
    if (hasQueryBackend && activeBackendOrigin) {
      return Promise.resolve(activeBackendOrigin);
    }
    if (isManualBackend && activeBackendOrigin) {
      return probeBackendAlive(activeBackendOrigin).then(function (alive) {
        if (alive) return activeBackendOrigin;
        return fetchLiveJsonUrl().then(function (liveUrl) {
          if (!liveUrl || liveUrl === activeBackendOrigin) return activeBackendOrigin;
          return probeBackendAlive(liveUrl).then(function (liveAlive) {
            if (liveAlive) {
              activeBackendOrigin = liveUrl;
              try {
                localStorage.setItem(BACKEND_KEY, liveUrl);
                localStorage.removeItem(BACKEND_MANUAL_KEY);
              } catch (e) {}
            }
            return activeBackendOrigin;
          });
        });
      });
    }
    return fetchLiveJsonUrl().then(function (liveUrl) {
      if (!liveUrl) return activeBackendOrigin;
      if (!activeBackendOrigin || liveUrl === activeBackendOrigin) {
        activeBackendOrigin = liveUrl;
        try { localStorage.setItem(BACKEND_KEY, liveUrl); } catch (e) {}
        return activeBackendOrigin;
      }
      return Promise.all([probeBackendAlive(liveUrl), probeBackendAlive(activeBackendOrigin)]).then(function (res) {
        var liveAlive = res[0];
        var savedAlive = res[1];
        if (liveAlive || !savedAlive) {
          activeBackendOrigin = liveUrl;
          try { localStorage.setItem(BACKEND_KEY, liveUrl); } catch (e) {}
        }
        return activeBackendOrigin;
      });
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

  var SITE_SETTINGS_KEY = 'pc_stream_site_settings';
  var CTRL_LOG_KEY = 'pc_stream_ctrl_logs';
  var MAX_CTRL_LOGS = 200;
  var ML_SETTINGS_KEY = 'mlSettings';
  var DEFAULT_SITE_SETTINGS = {
    safariScrollMode: true,    // Allows native Safari swipe-down scroll to collapse tab strip to compact site pill
    psCombo: 'share_options',  // 'share_options' | 'l3_r3' | 'both' | 'off'
    showFloatingHud: true,
    preventTabShortcuts: true,
    recordControllerLogs: false, // Off by default for zero 60fps gameplay overhead; enable when debugging
  };
  var isStreamPage = /\/stream\.html$/i.test(window.location.pathname);
  var origGetGamepads =
    typeof navigator !== 'undefined' && typeof navigator.getGamepads === 'function'
      ? navigator.getGamepads.bind(navigator)
      : null;
  var virtualPsPulseUntil = 0;
  var bypassKeyGuardUntil = 0;

  var NETWORK_PRESETS = {
    home: { label: 'Home Wi-Fi', detail: '1080p • 60 FPS • 15 Mbps', videoSize: '1080p', width: 1920, height: 1080, fps: 60, bitrate: 15000 },
    outside: { label: 'Outside / Hotspot', detail: '720p • 60 FPS • 6 Mbps', videoSize: '720p', width: 1280, height: 720, fps: 60, bitrate: 6000 },
    slow: { label: 'Slow Wi-Fi', detail: '720p • 30 FPS • 3 Mbps', videoSize: '720p', width: 1280, height: 720, fps: 30, bitrate: 3000 },
  };

  function readMlSettings() {
    try {
      var raw = localStorage.getItem(ML_SETTINGS_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch (e) {
      return {};
    }
  }

  function detectNetworkPreset() {
    var ml = readMlSettings();
    var br = Number(ml.bitrate || 10000);
    var fps = Number(ml.fps || 60);
    var sz = ml.videoSize || 'custom';
    if (br >= 12000 && fps >= 60 && (sz === '1080p' || (ml.videoSizeCustom && ml.videoSizeCustom.height >= 1080))) return 'home';
    if (br <= 3500 || fps <= 30) return 'slow';
    if (br >= 5000 && br <= 8000 && sz === '720p') return 'outside';
    return 'custom';
  }

  function applyNetworkPreset(presetId) {
    var preset = NETWORK_PRESETS[presetId];
    if (!preset) return;
    try {
      var ml = readMlSettings();
      if (!ml || typeof ml !== 'object') ml = {};
      ml.videoSize = preset.videoSize;
      ml.videoSizeCustom = { width: preset.width, height: preset.height };
      ml.fps = preset.fps;
      ml.bitrate = preset.bitrate;
      ml.videoCodec = 'h264';
      ml.dataTransport = 'auto';
      localStorage.setItem(ML_SETTINGS_KEY, JSON.stringify(ml));
    } catch (e) {}
  }

  var PC_SHORTCUTS = [
    { id: 'esc', label: 'Esc', code: 'Escape', key: 'Escape' },
    { id: 'enter', label: 'Enter', code: 'Enter', key: 'Enter' },
    { id: 'alttab', label: 'Alt+Tab', code: 'Tab', key: 'Tab', altKey: true },
    { id: 'wind', label: 'Win+D', code: 'KeyD', key: 'd', metaKey: true },
  ];

  function dispatchPcShortcut(sc) {
    var target = document.getElementById('input') || document;
    bypassKeyGuardUntil = Date.now() + 220;
    try {
      if (target && typeof target.focus === 'function') target.focus({ preventScroll: true });
    } catch (e) {}
    var init = {
      key: sc.key,
      code: sc.code,
      altKey: Boolean(sc.altKey),
      ctrlKey: Boolean(sc.ctrlKey),
      metaKey: Boolean(sc.metaKey),
      shiftKey: Boolean(sc.shiftKey),
      bubbles: true,
      cancelable: true,
    };
    try {
      target.dispatchEvent(new KeyboardEvent('keydown', init));
      setTimeout(function () {
        bypassKeyGuardUntil = Date.now() + 120;
        try { target.dispatchEvent(new KeyboardEvent('keyup', init)); } catch (e) {}
      }, 65);
    } catch (e) {}
  }

  var PAD_BTN_NAMES = [
    'Cross/A', 'Circle/B', 'Square/X', 'Triangle/Y',
    'L1', 'R1', 'L2', 'R2',
    'Share', 'Options', 'L3', 'R3',
    'Up', 'Down', 'Left', 'Right',
    'PS/Guide', 'Touchpad'
  ];
  var ctrlLogs = (function () {
    try {
      var raw = typeof sessionStorage !== 'undefined' && sessionStorage.getItem(CTRL_LOG_KEY);
      if (raw) {
        var arr = JSON.parse(raw);
        if (Array.isArray(arr)) return arr.slice(-MAX_CTRL_LOGS);
      }
    } catch (e) {}
    return [];
  })();
  var ctrlLogsVersion = 1;
  var ctrlLogFlushTimer = 0;
  var prevPadStates = {};

  function describeActiveEl() {
    var el = document.activeElement;
    if (!el) return 'none';
    var desc = (el.tagName || 'EL').toLowerCase();
    if (el.id) desc += '#' + el.id;
    return desc;
  }

  function flushCtrlLogsNow() {
    if (ctrlLogFlushTimer) {
      clearTimeout(ctrlLogFlushTimer);
      ctrlLogFlushTimer = 0;
    }
    try {
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.setItem(CTRL_LOG_KEY, JSON.stringify(ctrlLogs));
      }
    } catch (e) {}
  }

  function scheduleCtrlLogFlush() {
    if (ctrlLogFlushTimer) return;
    ctrlLogFlushTimer = setTimeout(flushCtrlLogsNow, 350);
  }

  function appendCtrlLog(cat, msg) {
    if (!cachedSiteSettings.recordControllerLogs) return;
    var ts = new Date().toISOString().slice(11, 23);
    ctrlLogs.push('[' + ts + '] [' + cat + '] ' + msg);
    if (ctrlLogs.length > MAX_CTRL_LOGS) {
      ctrlLogs.splice(0, ctrlLogs.length - MAX_CTRL_LOGS);
    }
    ctrlLogsVersion++;
    scheduleCtrlLogFlush();
  }

  function clearCtrlLogs() {
    ctrlLogs = [];
    ctrlLogsVersion++;
    flushCtrlLogsNow();
  }

  function formatCtrlLogExport() {
    var padsDesc = 'none';
    if (origGetGamepads) {
      try {
        var list = origGetGamepads();
        var names = [];
        for (var i = 0; list && i < list.length; i++) {
          if (list[i]) names.push('#' + list[i].index + ' ' + list[i].id + ' (mapping:' + (list[i].mapping || 'none') + ')');
        }
        if (names.length) padsDesc = names.join('; ');
      } catch (e) {}
    }
    var header = [
      '=== PC Game Stream Controller Diagnostic Logs ===',
      'Page: ' + window.location.href,
      'UA: ' + navigator.userAgent + ' | touchPts=' + navigator.maxTouchPoints + ' | standalone=' + Boolean(window.navigator.standalone),
      'Settings: scrollMode=' + cachedSiteSettings.safariScrollMode + ' scrollY=' + Math.round(window.scrollY || 0) +
        ' psCombo=' + cachedSiteSettings.psCombo + ' focusLock=' + cachedSiteSettings.preventTabShortcuts,
      'ActiveGamepads: ' + padsDesc,
      'Events (' + ctrlLogs.length + '):',
    ];
    return header.concat(ctrlLogs.length ? ctrlLogs : ['(no events recorded yet)']).join('\n');
  }

  function inspectGamepadsAndLog(list) {
    if (!cachedSiteSettings.recordControllerLogs || !list) return;
    for (var i = 0; i < list.length; i++) {
      var gp = list[i];
      if (!gp) {
        if (prevPadStates[i]) {
          appendCtrlLog('PAD', 'slot #' + i + ' cleared (' + prevPadStates[i].id + ')');
          delete prevPadStates[i];
        }
        continue;
      }
      var st = prevPadStates[gp.index];
      if (!st || st.id !== gp.id) {
        st = { id: gp.id, pressed: [], trig6Bucket: 0, trig7Bucket: 0 };
        prevPadStates[gp.index] = st;
        appendCtrlLog(
          'PAD_SEEN',
          '#' + gp.index + ' "' + gp.id + '" mapping=' + (gp.mapping || 'none') +
            ' btns=' + (gp.buttons ? gp.buttons.length : 0) + ' axes=' + (gp.axes ? gp.axes.length : 0)
        );
      }
      var btns = gp.buttons || [];
      var maxB = Math.min(btns.length, 20);
      for (var b = 0; b < maxB; b++) {
        var btn = btns[b];
        var isDown = Boolean(btn && (btn.pressed || btn.value > 0.15));
        var wasDown = Boolean(st.pressed[b]);
        if (isDown !== wasDown) {
          st.pressed[b] = isDown;
          var bName = PAD_BTN_NAMES[b] || ('Btn' + b);
          var valStr = btn && typeof btn.value === 'number' ? btn.value.toFixed(2) : (isDown ? '1.00' : '0.00');
          appendCtrlLog(
            'BTN',
            '#' + gp.index + ' ' + bName + '(' + b + ') ' + (isDown ? 'DOWN' : 'UP') +
              ' val=' + valStr + ' active=' + describeActiveEl() +
              ' focus=' + (typeof document.hasFocus === 'function' ? document.hasFocus() : '?') +
              ' scrollY=' + Math.round(window.scrollY || 0)
          );
        } else if (b === 6 || b === 7) {
          var v = btn && typeof btn.value === 'number' ? btn.value : 0;
          var bucket = v <= 0.05 ? 0 : Math.ceil(v * 4);
          var prevBucket = b === 6 ? st.trig6Bucket : st.trig7Bucket;
          if (bucket !== prevBucket) {
            if (b === 6) st.trig6Bucket = bucket; else st.trig7Bucket = bucket;
            if (bucket > 0) {
              appendCtrlLog('ANALOG', '#' + gp.index + ' ' + PAD_BTN_NAMES[b] + '(' + b + ') val=' + v.toFixed(2));
            }
          }
        }
      }
    }
  }

  function loadSiteSettings() {
    var out = Object.assign({}, DEFAULT_SITE_SETTINGS);
    try {
      var raw = localStorage.getItem(SITE_SETTINGS_KEY);
      if (raw) {
        var parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          if (typeof parsed.safariScrollMode === 'boolean') out.safariScrollMode = parsed.safariScrollMode;
          if (
            parsed.psCombo === 'share_options' ||
            parsed.psCombo === 'l3_r3' ||
            parsed.psCombo === 'both' ||
            parsed.psCombo === 'off'
          ) {
            out.psCombo = parsed.psCombo;
          }
          if (typeof parsed.showFloatingHud === 'boolean') out.showFloatingHud = parsed.showFloatingHud;
          if (typeof parsed.preventTabShortcuts === 'boolean') out.preventTabShortcuts = parsed.preventTabShortcuts;
          if (typeof parsed.recordControllerLogs === 'boolean') out.recordControllerLogs = parsed.recordControllerLogs;
        }
      }
    } catch (e) {}
    return out;
  }

  var cachedSiteSettings = loadSiteSettings();

  function applyScrollModeClass(enabled) {
    if (!isStreamPage || !document.documentElement) return;
    document.documentElement.classList.toggle('pc-scroll-mode', Boolean(enabled));
  }

  function saveSiteSettings(next) {
    cachedSiteSettings = Object.assign({}, DEFAULT_SITE_SETTINGS, next);
    try {
      localStorage.setItem(SITE_SETTINGS_KEY, JSON.stringify(cachedSiteSettings));
    } catch (e) {}
    applyScrollModeClass(cachedSiteSettings.safariScrollMode);
    document.dispatchEvent(new CustomEvent('pc-site-settings-changed', { detail: cachedSiteSettings }));
  }

  function showBriefNotice(text, durationMs) {
    var old = document.getElementById('pc-stream-toast');
    if (old && old.parentNode) old.parentNode.removeChild(old);
    var tip = document.createElement('div');
    tip.id = 'pc-stream-toast';
    tip.textContent = text;
    tip.style.cssText =
      'position:fixed;top:12px;left:50%;transform:translateX(-50%);z-index:99998;max-width:92vw;text-align:center;' +
      'padding:9px 14px;border-radius:999px;background:rgba(15,23,42,0.92);border:1px solid rgba(56,189,248,0.45);' +
      'color:#e2e8f0;font:500 12px/1.35 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;' +
      'pointer-events:none;transition:opacity 0.4s ease;box-shadow:0 8px 24px rgba(0,0,0,0.45);';
    document.body.appendChild(tip);
    setTimeout(function () {
      tip.style.opacity = '0';
      setTimeout(function () {
        if (tip.parentNode) tip.parentNode.removeChild(tip);
      }, 450);
    }, durationMs || 4500);
  }

  // Native <dialog> Site Settings + Live Controller Tester (works on both index.html and stream.html)
  var controllerDiagRaf = 0;

  var OVERLAY_ISOLATE_EVENTS = [
    'pointerdown',
    'pointerup',
    'mousedown',
    'mouseup',
    'touchstart',
    'touchmove',
    'touchend',
    'touchcancel',
    'wheel',
  ];

  function stopEventPropagation(ev) {
    ev.stopPropagation();
  }

  function isolateInteractiveOverlay(el) {
    if (!el || el.dataset && el.dataset.pcIsolated) return;
    if (el.dataset) el.dataset.pcIsolated = '1';
    for (var i = 0; i < OVERLAY_ISOLATE_EVENTS.length; i++) {
      var evName = OVERLAY_ISOLATE_EVENTS[i];
      if (evName === 'touchstart' || evName === 'touchmove' || evName === 'wheel') {
        el.addEventListener(evName, stopEventPropagation, { passive: true });
      } else {
        el.addEventListener(evName, stopEventPropagation);
      }
    }
  }

  function isDialogActive(dlg) {
    return Boolean(dlg && (dlg.open || (typeof dlg.hasAttribute === 'function' && dlg.hasAttribute('open'))));
  }

  function ensureSiteSettingsStyles() {
    if (document.getElementById('pc-site-settings-styles')) return;
    var style = document.createElement('style');
    style.id = 'pc-site-settings-styles';
    style.textContent =
      /* Dark Liquid Glass Portal Theme (active on index.html menus only; never blurs 60fps video during stream) */
      'html:not(.stream) { background:#040710 radial-gradient(120% 80% at 18% 0%, rgba(56,189,248,0.16), transparent 52%), radial-gradient(90% 70% at 88% 12%, rgba(99,102,241,0.15), transparent 55%) fixed !important; color-scheme:dark; }' +
      'html:not(.stream) body { background:transparent !important; color:#f1f5f9; font-family:-apple-system,BlinkMacSystemFont,"SF Pro Display","Segoe UI",Roboto,sans-serif; }' +
      'html:not(.stream) .top-line { background:linear-gradient(180deg, rgba(15,23,42,0.72), rgba(9,13,25,0.62)) !important; border-bottom:1px solid rgba(255,255,255,0.12) !important; box-shadow:inset 0 1px 0 rgba(255,255,255,0.14), 0 8px 30px rgba(0,0,0,0.45) !important; -webkit-backdrop-filter:blur(14px) saturate(135%); backdrop-filter:blur(14px) saturate(135%); }' +
      'html:not(.stream) .host-element, html:not(.stream) .app-element, html:not(.stream) .settings, html:not(.stream) .modal-content, html:not(.stream) .context-menu-list {' +
      '  background:linear-gradient(155deg, rgba(255,255,255,0.09), rgba(15,23,42,0.68) 42%, rgba(6,10,20,0.84)) !important;' +
      '  border:1px solid rgba(255,255,255,0.14) !important;' +
      '  box-shadow:inset 0 1px 0 rgba(255,255,255,0.18), 0 14px 34px rgba(0,0,0,0.5) !important;' +
      '  border-radius:16px !important;' +
      '  -webkit-backdrop-filter:blur(14px) saturate(130%); backdrop-filter:blur(14px) saturate(130%);' +
      '}' +
      'html:not(.stream) button, html:not(.stream) select, html:not(.stream) input[type="text"], html:not(.stream) input[type="password"], html:not(.stream) input[type="number"] {' +
      '  background:linear-gradient(180deg, rgba(255,255,255,0.11), rgba(15,23,42,0.78)) !important;' +
      '  border:1px solid rgba(255,255,255,0.18) !important; color:#f8fafc !important; border-radius:10px !important;' +
      '  box-shadow:inset 0 1px 0 rgba(255,255,255,0.16) !important;' +
      '}' +
      'html:not(.stream) button:active { opacity:0.85; }' +
      /* Strip costly GPU backdrop-filter over active 60fps stream video on iPad Safari */
      'html.stream .toast, html.stream .video-stats, html.stream .sidebar-background, html.stream .modal-background, html.stream .modal-content { -webkit-backdrop-filter:none !important; backdrop-filter:none !important; }' +
      'html.stream .sidebar-background, html.stream .modal-content { background:linear-gradient(160deg, rgba(30,41,59,0.92), rgba(7,11,22,0.96)) !important; border:1px solid rgba(255,255,255,0.16) !important; box-shadow:inset 0 1px 0 rgba(255,255,255,0.18), 0 16px 40px rgba(0,0,0,0.65) !important; }' +
      /* Pure-CSS Dark Liquid Glass for Site Settings Modal & Top-Right Stream Pills (zero live video blur cost) */
      '#pc-site-settings-backdrop { position:fixed; inset:0; z-index:2147483646; background:rgba(2,6,23,0.78); }' +
      'dialog#pc-site-settings-dialog { position:fixed; inset:0; margin:auto; z-index:2147483647; padding:0; max-width:min(92vw, 490px); width:100%; max-height:88dvh; height:fit-content; ' +
      'border:1px solid rgba(255,255,255,0.18); border-radius:18px; color:#f8fafc; ' +
      'background:linear-gradient(155deg, rgba(255,255,255,0.11) 0%, rgba(17,24,39,0.94) 26%, rgba(6,10,20,0.98) 100%); ' +
      'box-shadow:inset 0 1px 0 rgba(255,255,255,0.22), 0 24px 64px rgba(0,0,0,0.75); font:400 13px/1.45 -apple-system,BlinkMacSystemFont,"SF Pro Display","Segoe UI",Roboto,sans-serif; }' +
      'dialog#pc-site-settings-dialog[open] { display:flex; flex-direction:column; }' +
      'dialog#pc-site-settings-dialog:modal { overscroll-behavior:contain; }' +
      'dialog#pc-site-settings-dialog::backdrop { background:rgba(2,6,23,0.78); overflow:hidden; overscroll-behavior:contain; }' +
      '#pc-site-settings-dialog .pc-dlg-head { display:flex; align-items:center; justify-content:space-between; gap:12px; padding:14px 16px; border-bottom:1px solid rgba(255,255,255,0.1); }' +
      '#pc-site-settings-dialog .pc-dlg-head h1 { margin:0; font-size:16px; font-weight:700; color:#f8fafc; }' +
      '#pc-site-settings-dialog .pc-dlg-body { padding:14px 16px; overflow:auto; display:flex; flex-direction:column; gap:12px; }' +
      '#pc-site-settings-dialog .pc-card { background:linear-gradient(160deg, rgba(255,255,255,0.07), rgba(15,23,42,0.72)); border:1px solid rgba(255,255,255,0.12); box-shadow:inset 0 1px 0 rgba(255,255,255,0.12); border-radius:14px; padding:12px; display:flex; flex-direction:column; gap:8px; }' +
      '#pc-site-settings-dialog .pc-card-title { font-size:13px; font-weight:700; color:#e2e8f0; }' +
      '#pc-site-settings-dialog .pc-opt { display:flex; align-items:flex-start; gap:9px; padding:8px 10px; border-radius:10px; border:1px solid rgba(255,255,255,0.12); background:rgba(6,10,20,0.62); cursor:pointer; }' +
      '#pc-site-settings-dialog .pc-opt strong { display:block; color:#f1f5f9; font-size:12.5px; }' +
      '#pc-site-settings-dialog .pc-opt small { display:block; color:#94a3b8; font-size:11px; margin-top:2px; }' +
      '#pc-site-settings-dialog .pc-row { display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap; }' +
      '#pc-site-settings-dialog .pc-preset-grid, #pc-site-settings-dialog .pc-key-grid { display:flex; flex-wrap:wrap; gap:6px; }' +
      '#pc-site-settings-dialog select, #pc-site-settings-dialog button { font:inherit; }' +
      '#pc-site-settings-dialog select { background:#050914; color:#f8fafc; border:1px solid rgba(255,255,255,0.2); border-radius:9px; padding:6px 8px; }' +
      '#pc-site-settings-dialog .pc-btn { background:linear-gradient(180deg, rgba(56,189,248,0.28), rgba(14,165,233,0.18)); border:1px solid rgba(56,189,248,0.48); box-shadow:inset 0 1px 0 rgba(255,255,255,0.22); color:#e0f2fe; border-radius:9px; padding:7px 11px; font-weight:600; cursor:pointer; }' +
      '#pc-site-settings-dialog .pc-btn.pc-active { background:linear-gradient(180deg, rgba(34,197,94,0.32), rgba(22,163,74,0.22)); border-color:rgba(74,222,128,0.65); color:#dcfce7; }' +
      '#pc-site-settings-dialog .pc-btn-close { background:rgba(255,255,255,0.09); border:1px solid rgba(255,255,255,0.2); box-shadow:inset 0 1px 0 rgba(255,255,255,0.14); color:#f8fafc; border-radius:9px; padding:6px 12px; font-weight:600; cursor:pointer; }' +
      '#pc-site-settings-dialog .pc-diag-grid { display:flex; flex-wrap:wrap; gap:6px; }' +
      '#pc-site-settings-dialog .pc-pad-chip { padding:4px 8px; border-radius:7px; font-size:11px; font-weight:600; background:rgba(6,10,20,0.8); border:1px solid rgba(255,255,255,0.14); color:#94a3b8; }' +
      '#pc-site-settings-dialog .pc-pad-chip.active { background:rgba(34,197,94,0.28); border-color:#22c55e; color:#dcfce7; }' +
      '#pc-log-view { margin:0; padding:8px; max-height:150px; overflow:auto; border-radius:9px; background:#030610; ' +
      'border:1px solid rgba(255,255,255,0.12); color:#cbd5e1; font:11px/1.38 ui-monospace,SFMono-Regular,Menlo,monospace; ' +
      'white-space:pre-wrap; word-break:break-word; -webkit-user-select:text; user-select:text; }' +
      '#pc-stream-hud { position:fixed; top:10px; right:10px; z-index:99997; display:flex; align-items:center; gap:6px; opacity:1; }' +
      '@media (prefers-reduced-motion: no-preference) { #pc-stream-hud { transition:opacity 0.25s ease; } }' +
      '#pc-stream-hud.pc-hud-idle { opacity:0.15; }' +
      '#pc-stream-hud button { padding:7px 11px; border-radius:999px; background:linear-gradient(155deg, rgba(255,255,255,0.14), rgba(15,23,42,0.82) 55%, rgba(4,7,16,0.92)); border:1px solid rgba(255,255,255,0.22); box-shadow:inset 0 1px 0 rgba(255,255,255,0.22), 0 6px 18px rgba(0,0,0,0.45); color:#f8fafc; ' +
      'font:600 12px/1 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; cursor:pointer; touch-action:manipulation; }' +
      '#pc-stream-hud button.pc-mode-collapsed { border-color:rgba(74,222,128,0.65); color:#bbf7d0; }' +
      'html.stream.pc-scroll-mode, html.stream.pc-scroll-mode body { height:auto !important; min-height:185vh !important; width:100vw !important; overflow-y:auto !important; overflow-x:hidden !important; touch-action:pan-y !important; -webkit-overflow-scrolling:touch; overscroll-behavior:none !important; -webkit-user-select:none; user-select:none; }' +
      'html.stream:not(.pc-scroll-mode), html.stream:not(.pc-scroll-mode) body { height:100dvh !important; width:100vw !important; overflow:hidden !important; touch-action:none !important; overscroll-behavior:none !important; -webkit-user-select:none; user-select:none; }' +
      'html.stream #input { position:fixed !important; inset:0 !important; width:100vw !important; height:100dvh !important; z-index:0; }' +
      '#pc-scroll-spacer { display:none; width:1px; height:85vh; pointer-events:none; opacity:0; }' +
      'html.pc-scroll-mode #pc-scroll-spacer { display:block; }' +
      '#pc-ps-guide-btn, #pc-sidebar-settings-btn, .pc-sidebar-key-btn { width:100%; margin-top:6px; padding:8px 10px; border-radius:8px; border:1px solid rgba(56,189,248,0.45); background:linear-gradient(180deg, rgba(56,189,248,0.24), rgba(14,165,233,0.16)); box-shadow:inset 0 1px 0 rgba(255,255,255,0.18); color:#e0f2fe; font-weight:600; cursor:pointer; }';
    document.head.appendChild(style);
  }

  function isComboActive(gp, comboMode) {
    if (!gp || !gp.buttons) return false;
    var shareOpt = Boolean(gp.buttons[8] && gp.buttons[8].pressed && gp.buttons[9] && gp.buttons[9].pressed);
    var l3r3 = Boolean(gp.buttons[10] && gp.buttons[10].pressed && gp.buttons[11] && gp.buttons[11].pressed);
    if (comboMode === 'share_options') return shareOpt;
    if (comboMode === 'l3_r3') return l3r3;
    if (comboMode === 'both') return shareOpt || l3r3;
    return false;
  }

  function openSiteSettingsDialog() {
    ensureSiteSettingsStyles();
    var existing = document.getElementById('pc-site-settings-dialog');
    if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
    var oldBackdrop = document.getElementById('pc-site-settings-backdrop');
    if (oldBackdrop && oldBackdrop.parentNode) oldBackdrop.parentNode.removeChild(oldBackdrop);

    var settings = loadSiteSettings();
    var dialog = document.createElement('dialog');
    dialog.id = 'pc-site-settings-dialog';
    dialog.setAttribute('aria-labelledby', 'pc-settings-title');
    if (typeof HTMLDialogElement !== 'undefined' && HTMLDialogElement.prototype && 'closedBy' in HTMLDialogElement.prototype) {
      dialog.setAttribute('closedby', 'any');
    }

    function cleanupFallbackBackdrop() {
      var bd = document.getElementById('pc-site-settings-backdrop');
      if (bd && bd.parentNode) bd.parentNode.removeChild(bd);
    }

    function closeSettingsModal() {
      if (typeof dialog.close === 'function' && dialog.open) {
        try {
          dialog.close();
          return;
        } catch (e) {}
      }
      if (typeof dialog.removeAttribute === 'function') dialog.removeAttribute('open');
      dialog.open = false;
      cleanupFallbackBackdrop();
      dialog.dispatchEvent(new CustomEvent('close'));
    }

    dialog.innerHTML =
      '<div class="pc-dlg-head">' +
        '<h1 id="pc-settings-title">iPad &amp; Controller Site Settings</h1>' +
        '<button type="button" class="pc-btn-close" autofocus>Done</button>' +
      '</div>' +
      '<div class="pc-dlg-body">' +
        '<div class="pc-card">' +
          '<div class="pc-card-title">1. Network Quality Preset (Applies on Stream Start)</div>' +
          '<div class="pc-preset-grid" id="pc-preset-grid">' +
            '<button type="button" class="pc-btn" data-preset="home">Home Wi-Fi (1080p 15M)</button>' +
            '<button type="button" class="pc-btn" data-preset="outside">Outside (720p 6M)</button>' +
            '<button type="button" class="pc-btn" data-preset="slow">Slow Wi-Fi (720p 3M)</button>' +
          '</div>' +
          '<small id="pc-preset-status" style="color:#94a3b8"></small>' +
        '</div>' +
        (isStreamPage ?
        '<div class="pc-card">' +
          '<div class="pc-card-title">2. Quick PC Shortcuts</div>' +
          '<div class="pc-key-grid" id="pc-shortcut-grid">' +
            '<button type="button" class="pc-btn" data-pc-key="esc">Esc</button>' +
            '<button type="button" class="pc-btn" data-pc-key="enter">Enter</button>' +
            '<button type="button" class="pc-btn" data-pc-key="alttab">Alt+Tab</button>' +
            '<button type="button" class="pc-btn" data-pc-key="wind">Win+D</button>' +
            '<button type="button" id="pc-dlg-send-ps" class="pc-btn">PS / Guide</button>' +
          '</div>' +
        '</div>' : '') +
        '<div class="pc-card">' +
          '<div class="pc-card-title">' + (isStreamPage ? '3' : '2') + '. Safari Compact Scroll Mode</div>' +
          '<label class="pc-opt">' +
            '<input type="radio" name="pc-scroll-mode" value="scroll">' +
            '<span><strong>Allow Page Scroll to Hide Safari Tabs (Recommended)</strong>' +
            '<small>Lets you swipe down/up on the screen so Safari shrinks to only the site name pill (fixing L1/R1/L2/R2 controller glitches) while keeping the stream pinned.</small></span>' +
          '</label>' +
          '<label class="pc-opt">' +
            '<input type="radio" name="pc-scroll-mode" value="touch">' +
            '<span><strong>Game Touch / Mouse Mode (Locks Scroll)</strong>' +
            '<small>Locks page scrolling so finger drags move the PC mouse cursor instead.</small></span>' +
          '</label>' +
          '<small id="pc-scroll-status" style="color:#94a3b8"></small>' +
        '</div>' +
        '<div class="pc-card">' +
          '<div class="pc-card-title">' + (isStreamPage ? '4' : '3') + '. Controller &amp; Safari Protection</div>' +
          '<div class="pc-row">' +
            '<label for="pc-ps-combo"><strong>PS / Guide Button Combo</strong></label>' +
            '<select id="pc-ps-combo">' +
              '<option value="share_options">Share + Options</option>' +
              '<option value="l3_r3">L3 + R3 (Click Both Sticks)</option>' +
              '<option value="both">Both Combos</option>' +
              '<option value="off">Off</option>' +
            '</select>' +
          '</div>' +
          '<label class="pc-row" style="cursor:pointer">' +
            '<span><strong>Show Top-Right Scroll &amp; Settings Pills</strong></span>' +
            '<input type="checkbox" id="pc-hud-toggle">' +
          '</label>' +
          '<label class="pc-row" style="cursor:pointer">' +
            '<span><strong>Block Safari Tab Shortcuts &amp; Lock Input Focus</strong></span>' +
            '<input type="checkbox" id="pc-focus-lock-toggle">' +
          '</label>' +
        '</div>' +
        '<div class="pc-card">' +
          '<div class="pc-card-title">' + (isStreamPage ? '5' : '4') + '. Live Controller Diagnostic &amp; Logs (Debug Only)</div>' +
          '<div id="pc-diag-summary" style="font-size:11.5px;color:#cbd5e1">Press any controller button so Safari wakes the gamepad...</div>' +
          '<div class="pc-diag-grid" id="pc-diag-chips"></div>' +
          '<div id="pc-diag-axes" style="font-size:11px;color:#94a3b8"></div>' +
          '<label class="pc-row" style="cursor:pointer">' +
            '<span><strong>Record Controller &amp; Focus Logs (Off = Best Performance)</strong></span>' +
            '<input type="checkbox" id="pc-log-record-toggle">' +
          '</label>' +
          '<div class="pc-row">' +
            '<small id="pc-log-count" style="color:#94a3b8">0 events</small>' +
            '<div style="display:flex;gap:6px">' +
              '<button type="button" id="pc-dlg-clear-logs" class="pc-btn-close">Clear</button>' +
              '<button type="button" id="pc-dlg-copy-logs" class="pc-btn">Copy Logs</button>' +
            '</div>' +
          '</div>' +
          '<pre id="pc-log-view" role="region" aria-label="Controller diagnostic logs"></pre>' +
        '</div>' +
      '</div>';

    document.body.appendChild(dialog);

    // Wire Network Quality Presets
    var presetBtns = dialog.querySelectorAll('[data-preset]');
    function refreshPresetUi() {
      var activeId = detectNetworkPreset();
      var ml = readMlSettings();
      for (var pIdx = 0; pIdx < presetBtns.length; pIdx++) {
        var b = presetBtns[pIdx];
        b.classList.toggle('pc-active', b.getAttribute('data-preset') === activeId);
      }
      var ps = dialog.querySelector('#pc-preset-status');
      if (ps) {
        var curMbps = ((Number(ml.bitrate || 10000)) / 1000).toFixed(1).replace(/\.0$/, '');
        var curRes = ml.videoSize === 'custom' && ml.videoSizeCustom
          ? (ml.videoSizeCustom.width + 'x' + ml.videoSizeCustom.height)
          : (ml.videoSize || '1080p');
        ps.textContent = 'Current stream profile: ' + curRes + ' • ' + (ml.fps || 60) + ' FPS • ' + curMbps + ' Mbps';
      }
    }
    for (var pIdx = 0; pIdx < presetBtns.length; pIdx++) {
      presetBtns[pIdx].addEventListener('click', function () {
        applyNetworkPreset(this.getAttribute('data-preset'));
        refreshPresetUi();
      });
    }
    refreshPresetUi();

    // Wire Quick PC Shortcut buttons (stream.html)
    var keyBtns = dialog.querySelectorAll('[data-pc-key]');
    for (var kIdx = 0; kIdx < keyBtns.length; kIdx++) {
      keyBtns[kIdx].addEventListener('click', function () {
        var id = this.getAttribute('data-pc-key');
        for (var sIdx = 0; sIdx < PC_SHORTCUTS.length; sIdx++) {
          if (PC_SHORTCUTS[sIdx].id === id) {
            closeSettingsModal();
            dispatchPcShortcut(PC_SHORTCUTS[sIdx]);
            break;
          }
        }
      });
    }

    // Initialize control values
    var radios = dialog.querySelectorAll('input[name="pc-scroll-mode"]');
    for (var i = 0; i < radios.length; i++) {
      radios[i].checked = (radios[i].value === 'scroll') === Boolean(settings.safariScrollMode);
      radios[i].addEventListener('change', function () {
        if (!this.checked) return;
        settings.safariScrollMode = this.value === 'scroll';
        saveSiteSettings(settings);
        updateScrollStatusText();
      });
    }

    var comboSelect = dialog.querySelector('#pc-ps-combo');
    comboSelect.value = settings.psCombo;
    comboSelect.addEventListener('change', function () {
      settings.psCombo = this.value;
      saveSiteSettings(settings);
    });

    var hudCheck = dialog.querySelector('#pc-hud-toggle');
    hudCheck.checked = settings.showFloatingHud;
    hudCheck.addEventListener('change', function () {
      settings.showFloatingHud = this.checked;
      saveSiteSettings(settings);
    });

    var focusCheck = dialog.querySelector('#pc-focus-lock-toggle');
    focusCheck.checked = settings.preventTabShortcuts;
    focusCheck.addEventListener('change', function () {
      settings.preventTabShortcuts = this.checked;
      saveSiteSettings(settings);
    });

    var logToggle = dialog.querySelector('#pc-log-record-toggle');
    logToggle.checked = settings.recordControllerLogs;
    logToggle.addEventListener('change', function () {
      settings.recordControllerLogs = this.checked;
      saveSiteSettings(settings);
      if (this.checked) appendCtrlLog('INFO', 'Controller logging enabled');
    });

    var renderedLogVersion = -1;
    function refreshLogViewer() {
      var logView = dialog.querySelector('#pc-log-view');
      var logCount = dialog.querySelector('#pc-log-count');
      if (!logView || !logCount || renderedLogVersion === ctrlLogsVersion) return;
      renderedLogVersion = ctrlLogsVersion;
      logCount.textContent = ctrlLogs.length + ' event' + (ctrlLogs.length === 1 ? '' : 's') + ' recorded';
      logView.textContent = ctrlLogs.length
        ? ctrlLogs.join('\n')
        : 'No controller/focus events yet — play a bit or press L1/R1/L2/R2/PS and reopen to inspect.';
      logView.scrollTop = logView.scrollHeight;
    }
    refreshLogViewer();

    var clearLogsBtn = dialog.querySelector('#pc-dlg-clear-logs');
    if (clearLogsBtn) {
      clearLogsBtn.addEventListener('click', function () {
        clearCtrlLogs();
        refreshLogViewer();
      });
    }

    var copyLogsBtn = dialog.querySelector('#pc-dlg-copy-logs');
    if (copyLogsBtn) {
      copyLogsBtn.addEventListener('click', function () {
        var payload = formatCtrlLogExport();
        var doneCopy = function (ok) {
          copyLogsBtn.textContent = ok ? 'Copied!' : 'Copy Failed';
          setTimeout(function () {
            if (dialog.parentNode) copyLogsBtn.textContent = 'Copy Logs';
          }, 1800);
        };
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          navigator.clipboard.writeText(payload).then(
            function () { doneCopy(true); },
            function () { doneCopy(fallbackCopyText(payload)); }
          );
        } else {
          doneCopy(fallbackCopyText(payload));
        }
      });
    }

    function fallbackCopyText(text) {
      try {
        var ta = document.createElement('textarea');
        ta.value = text;
        ta.style.cssText = 'position:fixed;left:-9999px;top:0;';
        dialog.appendChild(ta);
        ta.focus();
        ta.select();
        var ok = document.execCommand && document.execCommand('copy');
        dialog.removeChild(ta);
        return Boolean(ok);
      } catch (e) {
        return false;
      }
    }

    function updateScrollStatusText() {
      var st = dialog.querySelector('#pc-scroll-status');
      if (!st) return;
      var sy = Math.round(window.scrollY || 0);
      st.textContent =
        'Scroll Position: ' + sy + 'px' +
        (sy > 20 ? ' (Scrolled — Safari tabs should stay hidden)' : ' (At top — swipe down/up on stream to hide Safari tabs)');
    }
    updateScrollStatusText();

    var sendPsBtn = dialog.querySelector('#pc-dlg-send-ps');
    if (sendPsBtn) {
      sendPsBtn.addEventListener('click', function () {
        virtualPsPulseUntil = Date.now() + 260;
        closeSettingsModal();
      });
    }

    var doneBtn = dialog.querySelector('.pc-btn-close');
    if (doneBtn) {
      doneBtn.addEventListener('click', closeSettingsModal);
    }

    isolateInteractiveOverlay(dialog);
    dialog.addEventListener('keydown', function (e) { e.stopPropagation(); });
    dialog.addEventListener('keyup', function (e) { e.stopPropagation(); });

    // Light dismiss polyfill for Safari where HTMLDialogElement.closedBy is unsupported
    if (typeof HTMLDialogElement === 'undefined' || !HTMLDialogElement.prototype || !('closedBy' in HTMLDialogElement.prototype)) {
      var outside = function (e) {
        var r = dialog.getBoundingClientRect();
        return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
      };
      var pressedOutside = false;
      dialog.addEventListener('pointerdown', function (e) { pressedOutside = outside(e); });
      dialog.addEventListener('pointerup', function (e) {
        if (pressedOutside && outside(e)) closeSettingsModal();
      });
    }

    // Build diagnostic chips
    var chipSpecs = [
      { idx: 4, name: 'L1' },
      { idx: 5, name: 'R1' },
      { idx: 6, name: 'L2', analog: true },
      { idx: 7, name: 'R2', analog: true },
      { idx: 8, name: 'Share' },
      { idx: 9, name: 'Options' },
      { idx: 10, name: 'L3' },
      { idx: 11, name: 'R3' },
      { idx: 16, name: 'PS/Guide' },
      { idx: 0, name: 'X / A' },
      { idx: 1, name: 'O / B' },
      { idx: 2, name: 'Sq / X' },
      { idx: 3, name: 'Tri / Y' },
    ];
    var chipsContainer = dialog.querySelector('#pc-diag-chips');
    var chipEls = {};
    for (var c = 0; c < chipSpecs.length; c++) {
      var spec = chipSpecs[c];
      var el = document.createElement('span');
      el.className = 'pc-pad-chip';
      el.textContent = spec.name;
      chipsContainer.appendChild(el);
      chipEls[spec.idx] = { el: el, spec: spec };
    }

    function pollDiag() {
      if (!isDialogActive(dialog)) return;
      var summary = dialog.querySelector('#pc-diag-summary');
      var axesEl = dialog.querySelector('#pc-diag-axes');
      if (!origGetGamepads) {
        summary.textContent = 'Gamepad API unavailable (requires HTTPS).';
        return;
      }
      var pads = origGetGamepads();
      inspectGamepadsAndLog(pads);
      refreshLogViewer();
      var activePad = null;
      if (pads) {
        for (var p = 0; p < pads.length; p++) {
          if (pads[p]) { activePad = pads[p]; break; }
        }
      }
      if (!activePad) {
        summary.textContent = 'No controller active yet in Safari — press X/Cross or any trigger on your controller.';
        axesEl.textContent = '';
      } else {
        summary.textContent =
          'Detected #' + activePad.index + ': ' + activePad.id + ' (mapping: ' + (activePad.mapping || 'none') + ')';
        var comboHit = isComboActive(activePad, settings.psCombo);
        for (var c2 = 0; c2 < chipSpecs.length; c2++) {
          var sp = chipSpecs[c2];
          var btn = activePad.buttons && activePad.buttons[sp.idx];
          var pressed = Boolean(btn && (btn.pressed || btn.value > 0.1));
          if (sp.idx === 16 && (comboHit || Date.now() < virtualPsPulseUntil)) pressed = true;
          var item = chipEls[sp.idx];
          item.el.classList.toggle('active', pressed);
          if (sp.analog) {
            var val = btn ? Number(btn.value || 0).toFixed(2) : '0.00';
            item.el.textContent = sp.name + ' ' + val;
          }
        }
        var ax = activePad.axes || [];
        axesEl.textContent =
          'Sticks: LS(' +
          Number(ax[0] || 0).toFixed(2) + ', ' + Number(ax[1] || 0).toFixed(2) +
          ')  RS(' +
          Number(ax[2] || 0).toFixed(2) + ', ' + Number(ax[3] || 0).toFixed(2) +
          ')  — If pressing L1/R1 switches Safari tabs without lighting up green here, iPadOS intercepted it before Safari.';
      }
      controllerDiagRaf = window.requestAnimationFrame(pollDiag);
    }

    dialog.addEventListener('close', function () {
      if (controllerDiagRaf) {
        window.cancelAnimationFrame(controllerDiagRaf);
        controllerDiagRaf = 0;
      }
      cleanupFallbackBackdrop();
      if (dialog.parentNode) dialog.parentNode.removeChild(dialog);
      if (isStreamPage) {
        var inputEl = document.getElementById('input');
        if (inputEl) {
          try { inputEl.focus({ preventScroll: true }); } catch (e) {}
        }
      }
    });

    var openedNative = false;
    if (typeof dialog.showModal === 'function') {
      try {
        dialog.showModal();
        openedNative = Boolean(dialog.open);
      } catch (e) {}
    }
    if (!openedNative) {
      var bd = document.createElement('div');
      bd.id = 'pc-site-settings-backdrop';
      isolateInteractiveOverlay(bd);
      bd.addEventListener('click', closeSettingsModal);
      document.body.insertBefore(bd, dialog);
      dialog.setAttribute('open', '');
      dialog.open = true;
    }
    pollDiag();
  }

  // Compact bottom-right PC Backend Status Bar on non-streaming pages (mirrors PS5 Remote Play UX)
  function mountServerBar() {
    if (isStreamPage) {
      return;
    }
    ensureSiteSettingsStyles();

    var bar = document.createElement('div');
    bar.id = 'pc-bridge-bar';
    isolateInteractiveOverlay(bar);
    bar.style.cssText =
      'position:fixed;right:12px;bottom:12px;z-index:99999;display:flex;align-items:center;gap:8px;' +
      'padding:8px 12px;border-radius:999px;background:linear-gradient(155deg,rgba(255,255,255,0.12),rgba(15,23,42,0.88) 45%,rgba(5,9,20,0.94));border:1px solid rgba(255,255,255,0.18);' +
      'color:#f8fafc;font:500 12px/1 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;' +
      'backdrop-filter:blur(12px);box-shadow:inset 0 1px 0 rgba(255,255,255,0.2),0 10px 30px rgba(0,0,0,0.5);';

    var btnStyle =
      'background:rgba(56,189,248,0.18);border:1px solid rgba(56,189,248,0.4);color:#7dd3fc;' +
      'border-radius:999px;padding:4px 9px;font-size:11px;cursor:pointer;';

    var settingsBtn = document.createElement('button');
    settingsBtn.type = 'button';
    settingsBtn.textContent = 'Site Settings';
    settingsBtn.style.cssText = btnStyle;
    settingsBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      openSiteSettingsDialog();
    });

    if (isSameOriginHosted) {
      bar.appendChild(settingsBtn);
      document.body.appendChild(bar);
      return;
    }

    var dot = document.createElement('span');
    dot.style.cssText = 'width:8px;height:8px;border-radius:50%;background:#f59e0b;display:inline-block;';

    var label = document.createElement('span');
    label.textContent = 'Checking PC...';

    var editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.textContent = 'PC URL';
    editBtn.style.cssText = btnStyle;

    editBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      var entered = window.prompt(
        'Enter your PC Cloudflare HTTPS or LAN URL (leave blank to reload live-server.json):',
        activeBackendOrigin || ''
      );
      if (entered === null) return;
      var norm = normalizeOrigin(entered);
      if (entered.trim() === '') {
        localStorage.removeItem(BACKEND_KEY);
        localStorage.removeItem(BACKEND_MANUAL_KEY);
        activeBackendOrigin = '';
        window.location.reload();
        return;
      }
      if (!norm) {
        alert('Invalid URL. Example: https://xxxx.trycloudflare.com');
        return;
      }
      localStorage.setItem(BACKEND_KEY, norm);
      localStorage.setItem(BACKEND_MANUAL_KEY, '1');
      window.location.reload();
    });

    bar.appendChild(dot);
    bar.appendChild(label);
    bar.appendChild(editBtn);
    bar.appendChild(settingsBtn);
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

  // Keep controller & keyboard focus locked inside the game stream on iPad Safari,
  // expose visible Full Screen + Site Settings controls, and patch PS/Guide button combo
  function setupStreamControllerSafeguards() {
    if (!isStreamPage) {
      return;
    }

    ensureSiteSettingsStyles();

    // Wrap navigator.getGamepads using the active Site Settings combo ('share_options' | 'l3_r3' | 'both' | 'off')
    var wasComboLogged = false;
    if (origGetGamepads) {
      try {
        Object.defineProperty(navigator, 'getGamepads', {
          configurable: true,
          value: function () {
            var list = origGetGamepads();
            if (!list) return list;
            inspectGamepadsAndLog(list);
            var settings = cachedSiteSettings;
            var now = Date.now();
            var anyCombo = false;
            var patched = [];
            for (var i = 0; i < list.length; i++) {
              var gp = list[i];
              if (!gp) {
                patched.push(gp);
                continue;
              }
              var comboActive = isComboActive(gp, settings.psCombo);
              if (comboActive) anyCombo = true;
              var pulseActive = now < virtualPsPulseUntil;
              if (!comboActive && !pulseActive) {
                patched.push(gp);
                continue;
              }

              var nextButtons = [];
              var sup89 = comboActive && (settings.psCombo === 'share_options' || settings.psCombo === 'both') &&
                gp.buttons && gp.buttons[8] && gp.buttons[8].pressed && gp.buttons[9] && gp.buttons[9].pressed;
              var sup1011 = comboActive && (settings.psCombo === 'l3_r3' || settings.psCombo === 'both') &&
                gp.buttons && gp.buttons[10] && gp.buttons[10].pressed && gp.buttons[11] && gp.buttons[11].pressed;

              for (var b = 0; b < Math.max(gp.buttons.length, 17); b++) {
                var srcBtn = gp.buttons[b] || { pressed: false, touched: false, value: 0 };
                if ((sup89 && (b === 8 || b === 9)) || (sup1011 && (b === 10 || b === 11))) {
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
            if (anyCombo && !wasComboLogged) {
              wasComboLogged = true;
              appendCtrlLog('COMBO', 'PS/Guide(16) triggered via ' + settings.psCombo);
            } else if (!anyCombo) {
              wasComboLogged = false;
            }
            return patched;
          },
        });
      } catch (e) {}
    }

    function isUiOverlayTarget(t) {
      while (t) {
        if (
          t.id === 'pc-stream-hud' ||
          t.id === 'pc-site-settings-dialog' ||
          t.id === 'pc-site-settings-backdrop' ||
          t.id === 'sidebar-root' ||
          (t.id === 'modal-overlay' && !t.classList.contains('modal-disabled'))
        ) {
          return true;
        }
        t = t.parentNode;
      }
      return false;
    }

    function ensureScrollSpacer() {
      if (!document.getElementById('pc-scroll-spacer')) {
        var sp = document.createElement('div');
        sp.id = 'pc-scroll-spacer';
        sp.setAttribute('aria-hidden', 'true');
        document.body.appendChild(sp);
      }
      applyScrollModeClass(cachedSiteSettings.safariScrollMode);
    }

    // In Scroll Mode, block stream.js document/input touch listeners from calling e.preventDefault()
    // so dragging vertically triggers iPadOS Safari's native tab-bar collapse into compact site pill.
    function allowNativeSafariScrollCapture(ev) {
      if (!cachedSiteSettings.safariScrollMode || isInteractiveControlFocused() || isUiOverlayTarget(ev.target)) {
        return;
      }
      ev.stopPropagation();
    }
    window.addEventListener('touchstart', allowNativeSafariScrollCapture, { capture: true, passive: true });
    window.addEventListener('touchmove', allowNativeSafariScrollCapture, { capture: true, passive: true });
    window.addEventListener('touchend', allowNativeSafariScrollCapture, { capture: true, passive: true });
    window.addEventListener('touchcancel', allowNativeSafariScrollCapture, { capture: true, passive: true });

    var hudIdleTimer = 0;
    function wakeFloatingHud() {
      var hud = document.getElementById('pc-stream-hud');
      if (!hud) return;
      hud.classList.remove('pc-hud-idle');
      if (hudIdleTimer) clearTimeout(hudIdleTimer);
      hudIdleTimer = setTimeout(function () {
        var h = document.getElementById('pc-stream-hud');
        if (h && !isInteractiveControlFocused()) h.classList.add('pc-hud-idle');
      }, 4000);
    }

    function mountFloatingHud() {
      ensureScrollSpacer();
      var hud = document.getElementById('pc-stream-hud');
      if (!hud) {
        hud = document.createElement('div');
        hud.id = 'pc-stream-hud';
        isolateInteractiveOverlay(hud);

        var scrollBtn = document.createElement('button');
        scrollBtn.id = 'pc-hud-scroll-btn';
        scrollBtn.type = 'button';
        scrollBtn.textContent = 'Swipe ↑ Hide Tabs';
        scrollBtn.addEventListener('click', function (e) {
          e.stopPropagation();
          wakeFloatingHud();
          var next = loadSiteSettings();
          next.safariScrollMode = !next.safariScrollMode;
          saveSiteSettings(next);
          appendCtrlLog('SCROLL_MODE', 'safariScrollMode=' + next.safariScrollMode + ' scrollY=' + Math.round(window.scrollY || 0));
          refreshHudState();
        });

        var stBtn = document.createElement('button');
        stBtn.id = 'pc-hud-settings-btn';
        stBtn.type = 'button';
        stBtn.textContent = 'Site Settings';
        stBtn.addEventListener('click', function (e) {
          e.stopPropagation();
          wakeFloatingHud();
          openSiteSettingsDialog();
        });

        hud.appendChild(scrollBtn);
        hud.appendChild(stBtn);
        document.body.appendChild(hud);
        wakeFloatingHud();
      }
      refreshHudState();
    }

    function refreshHudState() {
      var hud = document.getElementById('pc-stream-hud');
      if (!hud) return;
      var s = loadSiteSettings();
      applyScrollModeClass(s.safariScrollMode);
      hud.style.display = s.showFloatingHud ? 'flex' : 'none';
      var scrollBtn = document.getElementById('pc-hud-scroll-btn');
      if (scrollBtn) {
        var scrolledDown = (window.scrollY || 0) > 20;
        if (s.safariScrollMode) {
          scrollBtn.textContent = scrolledDown ? 'Tabs Hidden ✓' : 'Swipe ↑ Hide Tabs';
          scrollBtn.classList.toggle('pc-mode-collapsed', scrolledDown);
        } else {
          scrollBtn.textContent = 'Touch: Mouse';
          scrollBtn.classList.remove('pc-mode-collapsed');
        }
      }
    }

    window.addEventListener('scroll', refreshHudState, { passive: true });
    document.addEventListener('pc-site-settings-changed', refreshHudState);

    function isInteractiveControlFocused() {
      var dlg = document.getElementById('pc-site-settings-dialog');
      if (isDialogActive(dlg)) return true;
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
      if (!parent) return;

      if (!document.getElementById('pc-ps-guide-btn')) {
        var psBtn = document.createElement('button');
        psBtn.id = 'pc-ps-guide-btn';
        psBtn.type = 'button';
        psBtn.textContent = 'PS / Steam Guide';
        isolateInteractiveOverlay(psBtn);
        psBtn.addEventListener('click', function (e) {
          e.stopPropagation();
          virtualPsPulseUntil = Date.now() + 260;
          var sidebarRoot = document.getElementById('sidebar-root');
          if (sidebarRoot) sidebarRoot.classList.remove('sidebar-show');
          setTimeout(keepFocusInGame, 30);
        });
        parent.appendChild(psBtn);
      }

      if (!document.getElementById('pc-sidebar-settings-btn')) {
        var stBtn = document.createElement('button');
        stBtn.id = 'pc-sidebar-settings-btn';
        stBtn.type = 'button';
        stBtn.textContent = 'Site Settings & Presets';
        isolateInteractiveOverlay(stBtn);
        stBtn.addEventListener('click', function (e) {
          e.stopPropagation();
          var sidebarRoot = document.getElementById('sidebar-root');
          if (sidebarRoot) sidebarRoot.classList.remove('sidebar-show');
          openSiteSettingsDialog();
        });
        parent.appendChild(stBtn);

        for (var kIdx = 0; kIdx < PC_SHORTCUTS.length; kIdx++) {
          (function (sc) {
            var kb = document.createElement('button');
            kb.className = 'pc-sidebar-key-btn';
            kb.type = 'button';
            kb.textContent = 'Key: ' + sc.label;
            isolateInteractiveOverlay(kb);
            kb.addEventListener('click', function (e) {
              e.stopPropagation();
              var sidebarRoot = document.getElementById('sidebar-root');
              if (sidebarRoot) sidebarRoot.classList.remove('sidebar-show');
              dispatchPcShortcut(sc);
            });
            parent.appendChild(kb);
          })(PC_SHORTCUTS[kIdx]);
        }
      }
    }

    function keepFocusInGame() {
      syncSidebarTabIndex();
      if (!cachedSiteSettings.preventTabShortcuts) return;
      if (isInteractiveControlFocused()) return;
      var inputEl = document.getElementById('input');
      if (inputEl && document.activeElement !== inputEl) {
        try {
          inputEl.focus({ preventScroll: true });
        } catch (e) {}
      }
    }

    // Prevent browser tab switching / back shortcuts when streaming (allowing our own Quick PC Shortcuts)
    window.addEventListener(
      'keydown',
      function (e) {
        if (Date.now() < bypassKeyGuardUntil) return;
        if (!cachedSiteSettings.preventTabShortcuts || isInteractiveControlFocused()) return;
        if (
          e.key === 'Tab' ||
          ((e.metaKey || e.ctrlKey) && (e.key === '[' || e.key === ']' || e.key === 'Tab' || e.key === 'w')) ||
          (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight'))
        ) {
          appendCtrlLog('KEY_BLOCKED', 'key=' + e.key + ' meta=' + e.metaKey + ' ctrl=' + e.ctrlKey + ' alt=' + e.altKey);
          e.preventDefault();
          e.stopPropagation();
          keepFocusInGame();
        }
      },
      true
    );

    // Event-driven focus & HUD maintenance (zero polling interval during 60fps gameplay)
    var inputElInit = document.getElementById('input');
    if (inputElInit) {
      inputElInit.addEventListener('blur', function () {
        setTimeout(keepFocusInGame, 40);
      });
    }
    var sidebarBtnEl = document.getElementById('sidebar-button');
    if (sidebarBtnEl) {
      sidebarBtnEl.addEventListener('click', function () {
        setTimeout(function () {
          injectSidebarHelpers();
          syncSidebarTabIndex();
        }, 20);
      });
    }
    document.addEventListener(
      'pointerup',
      function () {
        wakeFloatingHud();
        if (isInteractiveControlFocused()) return;
        setTimeout(keepFocusInGame, 50);
      },
      true
    );

    window.addEventListener('gamepadconnected', keepFocusInGame);
    syncSidebarTabIndex();
    injectSidebarHelpers();
    mountFloatingHud();

    var isIPad = /iPad|Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1;
    var isStandalonePwa =
      window.navigator.standalone === true ||
      (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches);
    if (isIPad && !isStandalonePwa) {
      showBriefNotice('Swipe up/down on the stream to shrink Safari into the compact site bar (fixes L1/R1/triggers)!', 6500);
    }
  }

  function installGlobalDiagnosticObservers() {
    var lastFocusedDesc = describeActiveEl();
    appendCtrlLog('INIT', 'page=' + window.location.pathname + ' active=' + lastFocusedDesc);

    window.addEventListener('gamepadconnected', function (e) {
      var gp = e && e.gamepad;
      appendCtrlLog(
        'PAD_CONN',
        gp ? '#' + gp.index + ' "' + gp.id + '" mapping=' + (gp.mapping || 'none') : 'unknown'
      );
      flushCtrlLogsNow();
    });
    window.addEventListener('gamepaddisconnected', function (e) {
      var gp = e && e.gamepad;
      appendCtrlLog('PAD_DISC', gp ? '#' + gp.index + ' "' + gp.id + '"' : 'unknown');
      flushCtrlLogsNow();
    });
    window.addEventListener('blur', function () {
      appendCtrlLog('WIN_BLUR', 'active=' + describeActiveEl() + ' vis=' + document.visibilityState);
      flushCtrlLogsNow();
    });
    window.addEventListener('focus', function () {
      appendCtrlLog('WIN_FOCUS', 'active=' + describeActiveEl() + ' vis=' + document.visibilityState);
    });
    document.addEventListener('visibilitychange', function () {
      appendCtrlLog('VIS', 'state=' + document.visibilityState + ' active=' + describeActiveEl());
      if (document.visibilityState === 'hidden') flushCtrlLogsNow();
    });
    document.addEventListener('focusin', function () {
      var desc = describeActiveEl();
      if (desc !== lastFocusedDesc) {
        lastFocusedDesc = desc;
        appendCtrlLog('FOCUS', '-> ' + desc);
      }
    }, true);
    document.addEventListener('fullscreenchange', function () {
      appendCtrlLog('FS_CHG', 'el=' + (document.fullscreenElement ? document.fullscreenElement.tagName : 'none'));
    });
    document.addEventListener('webkitfullscreenchange', function () {
      appendCtrlLog('FS_WEBKIT', 'el=' + (document.webkitFullscreenElement ? document.webkitFullscreenElement.tagName : 'none'));
    });
    document.addEventListener('webkitbeginfullscreen', function () {
      appendCtrlLog('FS_VIDEO', 'webkitbeginfullscreen');
    }, true);
    document.addEventListener('webkitendfullscreen', function () {
      appendCtrlLog('FS_VIDEO', 'webkitendfullscreen');
    }, true);
    document.addEventListener('fullscreenerror', function () {
      appendCtrlLog('FS_ERR', 'fullscreenerror');
    });
    window.addEventListener('pagehide', flushCtrlLogsNow);
    window.addEventListener('keydown', function (e) {
      if (e.key === 'Tab' || e.metaKey || e.ctrlKey || e.altKey || e.key === 'Escape' || /^Arrow/.test(e.key) || /^Gamepad/.test(e.key)) {
        appendCtrlLog(
          'KEY',
          'key=' + e.key + ' code=' + e.code + ' meta=' + e.metaKey + ' ctrl=' + e.ctrlKey +
            ' alt=' + e.altKey + ' prevented=' + e.defaultPrevented + ' active=' + describeActiveEl()
        );
      }
    });
  }

  function onDomReady() {
    installGlobalDiagnosticObservers();
    mountServerBar();
    setupStreamControllerSafeguards();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', onDomReady);
  } else {
    onDomReady();
  }
})();
