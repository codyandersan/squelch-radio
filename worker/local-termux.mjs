/**
 * Pure-Node local Worker runner for Termux / Android (no workerd binary needed).
 * Reads optional GEMINI_API_KEY from environment or project-root .env file.
 * Run with: node worker/local-termux.mjs
 */

import dns from 'node:dns';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import worker from './src/index.js';

// Avoid Android/Termux mobile IPv6 stalls on outbound fetch()
dns.setDefaultResultOrder('ipv4first');

// Load optional .env file in project root without external dependencies
function loadDotEnv() {
  const envPath = path.resolve(process.cwd(), '.env');
  if (!fs.existsSync(envPath)) return {};
  const out = {};
  const lines = fs.readFileSync(envPath, 'utf-8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const k = trimmed.slice(0, eq).trim();
    let v = trimmed.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    out[k] = v;
  }
  return out;
}

const dotEnv = loadDotEnv();

// Simple bounded in-memory edge cache shim for local Node execution
const MAX_MEM_CACHE_ENTRIES = 500;
const memCache = new Map();
globalThis.caches = {
  default: {
    async match(req) {
      const key = typeof req === 'string' ? req : req.url;
      const hit = memCache.get(key);
      if (!hit) return undefined;
      if (Date.now() > hit.expiresAt) {
        memCache.delete(key);
        return undefined;
      }
      return new Response(hit.body.slice(0), { status: hit.status, headers: hit.headers });
    },
    async put(req, res) {
      const key = typeof req === 'string' ? req : req.url;
      const cc = res.headers.get('cache-control') || '';
      const m = cc.match(/max-age=(\d+)/i);
      const ttlSec = m ? Number(m[1]) : 15;
      const body = await res.arrayBuffer();
      if (memCache.size >= MAX_MEM_CACHE_ENTRIES && !memCache.has(key)) {
        const oldest = memCache.keys().next().value;
        if (oldest !== undefined) memCache.delete(oldest);
      }
      memCache.set(key, {
        status: res.status,
        headers: Object.fromEntries(res.headers.entries()),
        body,
        expiresAt: Date.now() + ttlSec * 1000,
      });
    },
  },
};

const env = {
  ALLOWED_ORIGINS: 'http://localhost:5173,http://127.0.0.1:5173',
  ICY_CACHE_TTL: '12',
  ARTWORK_CACHE_TTL: '86400',
  FAVICON_CACHE_TTL: '86400',
  AI_CACHE_TTL: '604800',
  ICY_TIMEOUT_MS: '6000',
  API_TIMEOUT_MS: '5000',
  FAVICON_TIMEOUT_MS: '5000',
  AI_TIMEOUT_MS: '12000',
  GEMINI_API_KEY: process.env.GEMINI_API_KEY || dotEnv.GEMINI_API_KEY || '',
  GEMINI_MODEL: process.env.GEMINI_MODEL || dotEnv.GEMINI_MODEL || '',
};

const PORT = Number(process.env.WORKER_PORT || 8787);

const server = http.createServer(async (req, res) => {
  try {
    const url = `http://127.0.0.1:${PORT}${req.url}`;
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
    let bodyBuf = undefined;
    if (hasBody) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      bodyBuf = Buffer.concat(chunks);
    }
    const webReq = new Request(url, {
      method: req.method,
      headers: req.headers,
      body: hasBody && bodyBuf.length > 0 ? bodyBuf : undefined,
    });
    const webRes = await worker.fetch(webReq, env, {
      waitUntil(p) {
        Promise.resolve(p).catch(() => {});
      },
    });

    if (req.url && req.url.startsWith('/api/classify')) {
      const cloned = webRes.clone();
      const cacheHdr = webRes.headers.get('x-signal-cache') || 'MISS';
      cloned.json().then((d) => {
        console.log(`[AI ${cacheHdr}] provider=${d.provider || 'none'} kind=${d.kind || 'err'} title=${JSON.stringify(d.title || '')}`);
      }).catch(() => {});
    }

    res.writeHead(webRes.status, Object.fromEntries(webRes.headers.entries()));
    if (webRes.body) {
      const nodeStream = Readable.fromWeb(webRes.body);
      req.on('close', () => nodeStream.destroy());
      nodeStream.pipe(res);
    } else {
      res.end();
    }
  } catch (err) {
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: String(err?.message || err) }));
    }
  }
});

server.listen(PORT, '127.0.0.1', () => {
  const aiNote = env.GEMINI_API_KEY ? 'Gemini AI: configured' : 'Gemini AI: no key (set GEMINI_API_KEY in .env)';
  console.log(`Squelch local Worker ready on http://127.0.0.1:${PORT} (${aiNote})`);
});
