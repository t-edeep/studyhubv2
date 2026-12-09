// Lightweight local HTTP + WebSocket CORS & Safari cross-origin cookie-bridge proxy
// Listens on PORT (default 8080) and forwards to Moonlight Web on TARGET_PORT (default 8081)
const http = require('node:http');
const net = require('node:net');

const LISTEN_PORT = Number(process.env.PROXY_PORT || 8080);
const LISTEN_HOST = process.env.PROXY_HOST || '0.0.0.0';
const TARGET_HOST = process.env.TARGET_HOST || '127.0.0.1';
const TARGET_PORT = Number(process.env.TARGET_PORT || 8081);

function buildCorsHeaders(req) {
  const origin = req.headers.origin;
  const headers = {
    'Access-Control-Allow-Origin': origin || '*',
    'Vary': 'Origin',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Ml-Session, X-Requested-With',
    'Access-Control-Expose-Headers': 'X-Ml-Session',
    'Access-Control-Allow-Private-Network': 'true',
  };
  if (origin) {
    headers['Access-Control-Allow-Credentials'] = 'true';
  }
  return headers;
}

function extractSessionPairs(setCookieHeader) {
  if (!setCookieHeader) return '';
  const list = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
  const pairs = [];
  for (const item of list) {
    const first = String(item).split(';')[0].trim();
    if (first && first.includes('=')) {
      pairs.push(first);
    }
  }
  return pairs.join('; ');
}

function mergeCookieHeader(existingCookie, mlSession) {
  if (!mlSession) return existingCookie;
  if (!existingCookie) return mlSession;
  return `${existingCookie}; ${mlSession}`;
}

const server = http.createServer((req, res) => {
  const corsHeaders = buildCorsHeaders(req);

  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders);
    res.end();
    return;
  }

  const headers = { ...req.headers };
  const mlSession = headers['x-ml-session'];
  if (mlSession) {
    headers.cookie = mergeCookieHeader(headers.cookie, Array.isArray(mlSession) ? mlSession[0] : mlSession);
    delete headers['x-ml-session'];
  }
  headers.host = `${TARGET_HOST}:${TARGET_PORT}`;

  const proxyReq = http.request(
    {
      hostname: TARGET_HOST,
      port: TARGET_PORT,
      path: req.url,
      method: req.method,
      headers,
    },
    (proxyRes) => {
      const outHeaders = { ...proxyRes.headers };
      const sessionPair = extractSessionPairs(proxyRes.headers['set-cookie']);
      if (sessionPair) {
        outHeaders['x-ml-session'] = sessionPair;
      }
      Object.entries(corsHeaders).forEach(([k, v]) => {
        outHeaders[k] = v;
      });
      res.writeHead(proxyRes.statusCode || 502, outHeaders);
      proxyRes.pipe(res);
    }
  );

  proxyReq.on('error', (err) => {
    if (!res.headersSent) {
      res.writeHead(502, { ...corsHeaders, 'Content-Type': 'application/json' });
    }
    res.end(JSON.stringify({ error: 'Moonlight Web backend unavailable', detail: err.message }));
  });

  req.pipe(proxyReq);
});

server.on('upgrade', (req, clientSocket, head) => {
  const parsed = new URL(req.url || '/', 'http://localhost');
  const tokenFromQuery = parsed.searchParams.get('ml_session');
  if (tokenFromQuery) {
    parsed.searchParams.delete('ml_session');
  }

  const forwardedPath = parsed.pathname + parsed.search;
  const upstreamSocket = net.connect(TARGET_PORT, TARGET_HOST, () => {
    const outLines = [`${req.method} ${forwardedPath} HTTP/${req.httpVersion}`];
    let hasCookie = false;

    for (const [rawKey, rawVal] of Object.entries(req.headers)) {
      const lower = rawKey.toLowerCase();
      if (lower === 'x-ml-session') continue;
      if (lower === 'host') {
        outLines.push(`Host: ${TARGET_HOST}:${TARGET_PORT}`);
        continue;
      }
      if (lower === 'origin') {
        outLines.push(`Origin: http://${TARGET_HOST}:${TARGET_PORT}`);
        continue;
      }
      if (lower === 'cookie') {
        hasCookie = true;
        const val = Array.isArray(rawVal) ? rawVal.join('; ') : rawVal;
        outLines.push(`Cookie: ${mergeCookieHeader(val, tokenFromQuery)}`);
        continue;
      }
      if (Array.isArray(rawVal)) {
        for (const v of rawVal) outLines.push(`${rawKey}: ${v}`);
      } else if (rawVal !== undefined) {
        outLines.push(`${rawKey}: ${rawVal}`);
      }
    }

    if (!hasCookie && tokenFromQuery) {
      outLines.push(`Cookie: ${tokenFromQuery}`);
    }

    upstreamSocket.write(outLines.join('\r\n') + '\r\n\r\n');
    if (head && head.length > 0) {
      upstreamSocket.write(head);
    }
    clientSocket.pipe(upstreamSocket);
    upstreamSocket.pipe(clientSocket);
  });

  upstreamSocket.on('error', () => {
    clientSocket.destroy();
  });
  clientSocket.on('error', () => {
    upstreamSocket.destroy();
  });
});

server.listen(LISTEN_PORT, LISTEN_HOST, () => {
  console.log(`CORS + Session Proxy listening on http://${LISTEN_HOST}:${LISTEN_PORT} -> http://${TARGET_HOST}:${TARGET_PORT}`);
});
