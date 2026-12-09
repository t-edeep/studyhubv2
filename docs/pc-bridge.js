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

  var SITE_SETTINGS_KEY = 'pc_stream_site_settings';
  var CTRL_LOG_KEY = 'pc_stream_ctrl_logs';
  var MAX_CTRL_LOGS = 200;
  var ML_SETTINGS_KEY = 'mlSettings';
  var DEFAULT_SITE_SETTINGS = {
    fullscreenMode: 'element', // 'element' (document.documentElement) | 'video' (iPad native <video>)
    psCombo: 'share_options',  // 'share_options' | 'l3_r3' | 'both' | 'off'
    showFloatingHud: true,
    preventTabShortcuts: true,
    recordControllerLogs: true,
  };
  var isStreamPage = /\/stream\.html$/i.test(window.location.pathname);
  var origGetGamepads =
    typeof navigator !== 'undefined' && typeof navigator.getGamepads === 'function'
      ? navigator.getGamepads.bind(navigator)
      : null;
  var virtualPsPulseUntil = 0;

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
      'Settings: fsMode=' + cachedSiteSettings.fullscreenMode + ' forceVideo=' + readMlForceVideoRenderer() +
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
              ' fs=' + (isAnyFullscreenActive() ? '1' : '0')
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
          if (parsed.fullscreenMode === 'element' || parsed.fullscreenMode === 'video') {
            out.fullscreenMode = parsed.fullscreenMode;
          }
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

  function saveSiteSettings(next) {
    cachedSiteSettings = Object.assign({}, DEFAULT_SITE_SETTINGS, next);
    try {
      localStorage.setItem(SITE_SETTINGS_KEY, JSON.stringify(cachedSiteSettings));
    } catch (e) {}
    syncMlVideoRendererPreference(cachedSiteSettings.fullscreenMode === 'video');
    document.dispatchEvent(new CustomEvent('pc-site-settings-changed', { detail: cachedSiteSettings }));
  }

  function readMlForceVideoRenderer() {
    try {
      var raw = localStorage.getItem(ML_SETTINGS_KEY);
      if (!raw) return false;
      return Boolean(JSON.parse(raw).forceVideoElementRenderer);
    } catch (e) {
      return false;
    }
  }

  function syncMlVideoRendererPreference(enable) {
    try {
      var raw = localStorage.getItem(ML_SETTINGS_KEY);
      var parsed = raw ? JSON.parse(raw) : {};
      if (!parsed || typeof parsed !== 'object') parsed = {};
      if (Boolean(parsed.forceVideoElementRenderer) !== Boolean(enable)) {
        parsed.forceVideoElementRenderer = Boolean(enable);
        localStorage.setItem(ML_SETTINGS_KEY, JSON.stringify(parsed));
      }
    } catch (e) {}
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

  // Wrap Element.prototype.requestFullscreen so both our button and Moonlight Web's sidebar button
  // use document.documentElement.requestFullscreen() (PS5 site behavior) or iPad Native <video> fullscreen
  var origElementRequestFullscreen =
    typeof Element !== 'undefined' && Element.prototype.requestFullscreen
      ? Element.prototype.requestFullscreen
      : null;
  var origDocumentExitFullscreen =
    typeof document !== 'undefined' && document.exitFullscreen ? document.exitFullscreen.bind(document) : null;
  var insideSiteFullscreenCall = false;

  function isVideoFullscreenActive(videoEl) {
    return Boolean(videoEl && videoEl.webkitDisplayingFullscreen);
  }

  function isAnyFullscreenActive() {
    var videoEl = document.querySelector('video.video-stream, video');
    return Boolean(
      document.fullscreenElement ||
        document.webkitFullscreenElement ||
        isVideoFullscreenActive(videoEl) ||
        document.documentElement.classList.contains('pc-css-fullscreen')
    );
  }

  function requestElementFullscreen(targetEl) {
    if (origElementRequestFullscreen) {
      // Call with no arguments first (mirrors PS5 site; avoids iPadOS issues with { navigationUI: "hide" })
      try {
        var res = origElementRequestFullscreen.call(targetEl);
        if (res && typeof res.then === 'function') {
          return res.catch(function () {
            var webkitReq = targetEl.webkitRequestFullscreen || targetEl.webkitRequestFullScreen;
            if (typeof webkitReq === 'function') return Promise.resolve(webkitReq.call(targetEl));
            document.documentElement.classList.add('pc-css-fullscreen');
          });
        }
        return Promise.resolve(res);
      } catch (e) {}
    }
    var webkitReq = targetEl.webkitRequestFullscreen || targetEl.webkitRequestFullScreen;
    if (typeof webkitReq === 'function') {
      try {
        return Promise.resolve(webkitReq.call(targetEl));
      } catch (e) {}
    }
    document.documentElement.classList.toggle('pc-css-fullscreen');
    try { window.scrollTo(0, 1); } catch (e) {}
    return Promise.resolve();
  }

  function enterSiteFullscreen(preferredMode) {
    var mode = preferredMode || loadSiteSettings().fullscreenMode;
    if (insideSiteFullscreenCall) return Promise.resolve();
    insideSiteFullscreenCall = true;
    appendCtrlLog('FS', 'enterSiteFullscreen mode=' + mode);
    try {
      if (mode === 'video') {
        var videoEl = document.querySelector('video.video-stream, video');
        if (videoEl && typeof videoEl.webkitEnterFullscreen === 'function') {
          try {
            videoEl.webkitEnterFullscreen();
            return Promise.resolve();
          } catch (e) {
            appendCtrlLog('FS_ERR', 'video.webkitEnterFullscreen threw: ' + (e && e.message ? e.message : e));
          }
        }
        syncMlVideoRendererPreference(true);
        appendCtrlLog('FS', 'no <video> yet, enabled forceVideoElementRenderer & fell back to element fullscreen');
        showBriefNotice(
          'Native Video Fullscreen enabled for next stream — using standard full screen for now (reconnect stream once for <video> player).',
          5200
        );
      }
      return requestElementFullscreen(document.documentElement);
    } finally {
      insideSiteFullscreenCall = false;
    }
  }

  function exitSiteFullscreen() {
    appendCtrlLog('FS', 'exitSiteFullscreen');
    document.documentElement.classList.remove('pc-css-fullscreen');
    var videoEl = document.querySelector('video.video-stream, video');
    if (isVideoFullscreenActive(videoEl) && typeof videoEl.webkitExitFullscreen === 'function') {
      try { videoEl.webkitExitFullscreen(); } catch (e) {}
    }
    if (origDocumentExitFullscreen && document.fullscreenElement) {
      try { return origDocumentExitFullscreen(); } catch (e) {}
    }
    var webkitExit = document.webkitExitFullscreen || document.webkitCancelFullScreen;
    if (typeof webkitExit === 'function' && document.webkitFullscreenElement) {
      try { return Promise.resolve(webkitExit.call(document)); } catch (e) {}
    }
    return Promise.resolve();
  }

  (function installSafariFullscreenHooks() {
    if (typeof Element === 'undefined' || !isStreamPage) {
      return;
    }
    Element.prototype.requestFullscreen = function () {
      if (this === document.body && !insideSiteFullscreenCall) {
        return enterSiteFullscreen();
      }
      return requestElementFullscreen(this);
    };
    if (!document.exitFullscreen) {
      document.exitFullscreen = exitSiteFullscreen;
    }
  })();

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
      '#pc-site-settings-backdrop { position:fixed; inset:0; z-index:2147483646; background:rgba(2,6,23,0.72); backdrop-filter:blur(6px); }' +
      'dialog#pc-site-settings-dialog { position:fixed; inset:0; margin:auto; z-index:2147483647; padding:0; max-width:min(92vw, 480px); width:100%; max-height:88dvh; height:fit-content; ' +
      'border:1px solid rgba(148,163,184,0.32); border-radius:16px; background:#0f172a; color:#f8fafc; ' +
      'box-shadow:0 24px 60px rgba(0,0,0,0.65); font:400 13px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; }' +
      'dialog#pc-site-settings-dialog[open] { display:flex; flex-direction:column; }' +
      'dialog#pc-site-settings-dialog:modal { overscroll-behavior:contain; }' +
      'dialog#pc-site-settings-dialog::backdrop { background:rgba(2,6,23,0.72); backdrop-filter:blur(6px); overflow:hidden; overscroll-behavior:contain; }' +
      '#pc-site-settings-dialog .pc-dlg-head { display:flex; align-items:center; justify-content:space-between; gap:12px; padding:14px 16px; border-bottom:1px solid rgba(148,163,184,0.18); }' +
      '#pc-site-settings-dialog .pc-dlg-head h1 { margin:0; font-size:16px; font-weight:700; color:#f8fafc; }' +
      '#pc-site-settings-dialog .pc-dlg-body { padding:14px 16px; overflow:auto; display:flex; flex-direction:column; gap:14px; }' +
      '#pc-site-settings-dialog .pc-card { background:rgba(30,41,59,0.72); border:1px solid rgba(148,163,184,0.2); border-radius:12px; padding:12px; display:flex; flex-direction:column; gap:8px; }' +
      '#pc-site-settings-dialog .pc-card-title { font-size:13px; font-weight:700; color:#e2e8f0; }' +
      '#pc-site-settings-dialog .pc-opt { display:flex; align-items:flex-start; gap:9px; padding:8px 10px; border-radius:9px; border:1px solid rgba(148,163,184,0.18); background:rgba(15,23,42,0.55); cursor:pointer; }' +
      '#pc-site-settings-dialog .pc-opt strong { display:block; color:#f1f5f9; font-size:12.5px; }' +
      '#pc-site-settings-dialog .pc-opt small { display:block; color:#94a3b8; font-size:11px; margin-top:2px; }' +
      '#pc-site-settings-dialog .pc-row { display:flex; align-items:center; justify-content:space-between; gap:10px; }' +
      '#pc-site-settings-dialog select, #pc-site-settings-dialog button { font:inherit; }' +
      '#pc-site-settings-dialog select { background:#020617; color:#f8fafc; border:1px solid rgba(148,163,184,0.35); border-radius:8px; padding:6px 8px; }' +
      '#pc-site-settings-dialog .pc-btn { background:rgba(56,189,248,0.2); border:1px solid rgba(56,189,248,0.45); color:#e0f2fe; border-radius:8px; padding:7px 11px; font-weight:600; cursor:pointer; }' +
      '#pc-site-settings-dialog .pc-btn-close { background:rgba(148,163,184,0.16); border:1px solid rgba(148,163,184,0.35); color:#f8fafc; border-radius:8px; padding:6px 12px; font-weight:600; cursor:pointer; }' +
      '#pc-site-settings-dialog .pc-diag-grid { display:flex; flex-wrap:wrap; gap:6px; }' +
      '#pc-site-settings-dialog .pc-pad-chip { padding:4px 8px; border-radius:7px; font-size:11px; font-weight:600; background:rgba(15,23,42,0.8); border:1px solid rgba(148,163,184,0.25); color:#94a3b8; }' +
      '#pc-site-settings-dialog .pc-pad-chip.active { background:rgba(34,197,94,0.25); border-color:#22c55e; color:#dcfce7; }' +
      '#pc-log-view { margin:0; padding:8px; max-height:150px; overflow:auto; border-radius:8px; background:#020617; ' +
      'border:1px solid rgba(148,163,184,0.22); color:#cbd5e1; font:11px/1.38 ui-monospace,SFMono-Regular,Menlo,monospace; ' +
      'white-space:pre-wrap; word-break:break-word; -webkit-user-select:text; user-select:text; }' +
      '#pc-stream-hud { position:fixed; top:10px; right:10px; z-index:99997; display:flex; align-items:center; gap:6px; }' +
      '#pc-stream-hud button { padding:7px 11px; border-radius:999px; background:rgba(15,23,42,0.78); border:1px solid rgba(148,163,184,0.36); color:#f8fafc; ' +
      'font:600 12px/1 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; backdrop-filter:blur(8px); cursor:pointer; touch-action:manipulation; }' +
      '#pc-stream-hud button.pc-fs-active { border-color:rgba(34,197,94,0.65); color:#bbf7d0; }' +
      'html.stream, body.stream { height:100dvh !important; width:100vw !important; overflow:hidden !important; -webkit-user-select:none; user-select:none; touch-action:none; }' +
      'html.pc-css-fullscreen #root, html.pc-css-fullscreen canvas, html.pc-css-fullscreen video { position:fixed !important; inset:0 !important; width:100vw !important; height:100dvh !important; object-fit:contain; }' +
      '#pc-ps-guide-btn, #pc-sidebar-settings-btn { width:100%; margin-top:6px; padding:8px 10px; border-radius:6px; border:1px solid rgba(56,189,248,0.45); background:rgba(14,165,233,0.22); color:#e0f2fe; font-weight:600; cursor:pointer; }';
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

    var videoCount = document.querySelectorAll('video.video-stream, video').length;
    var forceVideoOn = readMlForceVideoRenderer();

    dialog.innerHTML =
      '<div class="pc-dlg-head">' +
        '<h1 id="pc-settings-title">iPad &amp; Controller Site Settings</h1>' +
        '<button type="button" class="pc-btn-close" autofocus>Done</button>' +
      '</div>' +
      '<div class="pc-dlg-body">' +
        '<div class="pc-card">' +
          '<div class="pc-card-title">1. Full Screen Mode</div>' +
          '<label class="pc-opt">' +
            '<input type="radio" name="pc-fs-mode" value="element">' +
            '<span><strong>Standard Web Full Screen (Recommended Default)</strong>' +
            '<small>Uses document.documentElement.requestFullscreen() (same as PS5 site). Hides Safari bars while keeping controls &amp; lowest latency.</small></span>' +
          '</label>' +
          '<label class="pc-opt">' +
            '<input type="radio" name="pc-fs-mode" value="video">' +
            '<span><strong>iPad Native Video Full Screen (&lt;video&gt; Player)</strong>' +
            '<small>Strongest block against Safari L1/R1 tab-switching &amp; UI focus glitches. Automatically turns on Force Video Element Renderer.</small></span>' +
          '</label>' +
          '<div class="pc-row">' +
            '<small id="pc-video-status" style="color:#94a3b8"></small>' +
            (isStreamPage ? '<button type="button" id="pc-dlg-enter-fs" class="pc-btn">Enter Full Screen Now</button>' : '') +
          '</div>' +
        '</div>' +
        '<div class="pc-card">' +
          '<div class="pc-card-title">2. Controller &amp; Safari Protection</div>' +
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
            '<span><strong>Show Top-Right Full Screen &amp; Settings Pills</strong></span>' +
            '<input type="checkbox" id="pc-hud-toggle">' +
          '</label>' +
          '<label class="pc-row" style="cursor:pointer">' +
            '<span><strong>Block Safari Tab Shortcuts &amp; Lock Input Focus</strong></span>' +
            '<input type="checkbox" id="pc-focus-lock-toggle">' +
          '</label>' +
          (isStreamPage ? '<div class="pc-row"><span style="color:#94a3b8;font-size:11px">Stuck menu? Send Guide directly:</span><button type="button" id="pc-dlg-send-ps" class="pc-btn">Send PS / Guide</button></div>' : '') +
        '</div>' +
        '<div class="pc-card">' +
          '<div class="pc-card-title">3. Live Controller Diagnostic (Tests iPadOS vs Site)</div>' +
          '<div id="pc-diag-summary" style="font-size:11.5px;color:#cbd5e1">Press any controller button so Safari wakes the gamepad...</div>' +
          '<div class="pc-diag-grid" id="pc-diag-chips"></div>' +
          '<div id="pc-diag-axes" style="font-size:11px;color:#94a3b8"></div>' +
        '</div>' +
        '<div class="pc-card">' +
          '<div class="pc-card-title">4. Active Controller &amp; Focus Logs</div>' +
          '<label class="pc-row" style="cursor:pointer">' +
            '<span><strong>Record Controller, Key &amp; Tab-Focus Events</strong></span>' +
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

    // Initialize control values
    var radios = dialog.querySelectorAll('input[name="pc-fs-mode"]');
    for (var i = 0; i < radios.length; i++) {
      radios[i].checked = radios[i].value === settings.fullscreenMode;
      radios[i].addEventListener('change', function () {
        if (!this.checked) return;
        settings.fullscreenMode = this.value;
        saveSiteSettings(settings);
        updateVideoStatusText();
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

    function updateVideoStatusText() {
      var st = dialog.querySelector('#pc-video-status');
      if (!st) return;
      var fv = readMlForceVideoRenderer();
      st.textContent =
        'Force Video Renderer: ' + (fv ? 'ON' : 'OFF') +
        (isStreamPage ? ' | Active <video>: ' + (videoCount > 0 ? 'Yes' : 'No (Canvas/WebCodecs)') : '');
    }
    updateVideoStatusText();

    var enterFsBtn = dialog.querySelector('#pc-dlg-enter-fs');
    if (enterFsBtn) {
      enterFsBtn.addEventListener('click', function () {
        var mode = settings.fullscreenMode;
        closeSettingsModal();
        enterSiteFullscreen(mode);
      });
    }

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

    var bar = document.createElement('div');
    bar.id = 'pc-bridge-bar';
    isolateInteractiveOverlay(bar);
    bar.style.cssText =
      'position:fixed;right:12px;bottom:12px;z-index:99999;display:flex;align-items:center;gap:8px;' +
      'padding:8px 12px;border-radius:999px;background:rgba(15,23,42,0.92);border:1px solid rgba(148,163,184,0.28);' +
      'color:#f8fafc;font:500 12px/1 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;' +
      'backdrop-filter:blur(10px);box-shadow:0 8px 28px rgba(0,0,0,0.45);';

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

    function mountFloatingHud() {
      var hud = document.getElementById('pc-stream-hud');
      if (!hud) {
        hud = document.createElement('div');
        hud.id = 'pc-stream-hud';
        isolateInteractiveOverlay(hud);

        var fsBtn = document.createElement('button');
        fsBtn.id = 'pc-hud-fs-btn';
        fsBtn.type = 'button';
        fsBtn.textContent = 'Full Screen';
        fsBtn.addEventListener('click', function (e) {
          e.stopPropagation();
          if (isAnyFullscreenActive()) {
            exitSiteFullscreen();
          } else {
            enterSiteFullscreen();
          }
          setTimeout(refreshHudState, 120);
        });

        var stBtn = document.createElement('button');
        stBtn.id = 'pc-hud-settings-btn';
        stBtn.type = 'button';
        stBtn.textContent = 'Site Settings';
        stBtn.addEventListener('click', function (e) {
          e.stopPropagation();
          openSiteSettingsDialog();
        });

        hud.appendChild(fsBtn);
        hud.appendChild(stBtn);
        document.body.appendChild(hud);
      }
      refreshHudState();
    }

    function refreshHudState() {
      var hud = document.getElementById('pc-stream-hud');
      if (!hud) return;
      var s = loadSiteSettings();
      hud.style.display = s.showFloatingHud ? 'flex' : 'none';
      var fsBtn = document.getElementById('pc-hud-fs-btn');
      if (fsBtn) {
        var active = isAnyFullscreenActive();
        fsBtn.textContent = active ? 'Exit Full' : 'Full Screen';
        fsBtn.classList.toggle('pc-fs-active', active);
      }
    }

    document.addEventListener('fullscreenchange', refreshHudState);
    document.addEventListener('webkitfullscreenchange', refreshHudState);
    document.addEventListener('webkitbeginfullscreen', refreshHudState, true);
    document.addEventListener('webkitendfullscreen', refreshHudState, true);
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
        stBtn.textContent = 'Site Settings & Pad Tester';
        isolateInteractiveOverlay(stBtn);
        stBtn.addEventListener('click', function (e) {
          e.stopPropagation();
          var sidebarRoot = document.getElementById('sidebar-root');
          if (sidebarRoot) sidebarRoot.classList.remove('sidebar-show');
          openSiteSettingsDialog();
        });
        parent.appendChild(stBtn);
      }
    }

    function keepFocusInGame() {
      syncSidebarTabIndex();
      injectSidebarHelpers();
      mountFloatingHud();
      if (!loadSiteSettings().preventTabShortcuts) return;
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
        if (!loadSiteSettings().preventTabShortcuts || isInteractiveControlFocused()) return;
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

    // Return focus to game canvas immediately after tapping buttons + collapse Safari address bar
    document.addEventListener(
      'pointerup',
      function () {
        if (isInteractiveControlFocused()) return;
        setTimeout(keepFocusInGame, 50);
        try { window.scrollTo(0, 1); } catch (e) {}
      },
      true
    );

    window.addEventListener('gamepadconnected', keepFocusInGame);
    setInterval(keepFocusInGame, 800);
    syncSidebarTabIndex();
    injectSidebarHelpers();
    mountFloatingHud();

    var isIPad = /iPad|Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1;
    var isStandalonePwa =
      window.navigator.standalone === true ||
      (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches);
    if (isIPad && !isStandalonePwa) {
      showBriefNotice('Tap Full Screen (top-right) for edge-to-edge play  •  Site Settings has Native Video & Pad Tester', 6000);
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
