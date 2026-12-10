/**
 * ============================================================================
 * Brilina Forge AI — Local / Full-Stack Node HTTP Server (Zero Express)
 * ============================================================================
 * Runs on port 3000 (`npm run dev` / `npm start`) using pure Node `http` +
 * standard Web `Request`/`Response` bridged to `src/server/router.ts`.
 *
 * Keeps full parity with Neon Functions (`neon/functions/api.ts`) while
 * mounting Vite's dev middleware in development or serving `dist/` static
 * assets in production.
 */
import 'dotenv/config';
import fs from 'fs';
import http, { type IncomingMessage, type ServerResponse } from 'http';
import path from 'path';
import { Readable } from 'stream';
import { fileURLToPath } from 'url';
import { handleApiRequest } from './src/server/router';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORT = Number(process.env.PORT || 3000);

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

function readRawRequestBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const MAX_BYTES = 25 * 1024 * 1024;
    req.on('data', (chunk: Buffer) => {
      totalBytes += chunk.byteLength;
      if (totalBytes > MAX_BYTES) {
        reject(new Error('Request payload exceeds 25 MB limit.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function nodeToWebRequest(
  req: IncomingMessage,
  abortController: AbortController,
): Promise<Request> {
  const proto =
    (req.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0] ||
    'http';
  const host = req.headers.host || `127.0.0.1:${PORT}`;
  const url = `${proto}://${host}${req.url || '/'}`;

  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (Array.isArray(v)) {
      for (const item of v) headers.append(k, item);
    } else if (typeof v === 'string') {
      headers.set(k, v);
    }
  }

  const method = (req.method || 'GET').toUpperCase();
  let body: BodyInit | undefined;
  if (method !== 'GET' && method !== 'HEAD') {
    const raw = await readRawRequestBody(req);
    if (raw.byteLength > 0) {
      body = new Uint8Array(raw);
    }
  }

  return new Request(url, {
    method,
    headers,
    body,
    signal: abortController.signal,
  });
}

async function writeWebResponseToNode(
  webRes: Response,
  nodeRes: ServerResponse,
): Promise<void> {
  nodeRes.statusCode = webRes.status;
  webRes.headers.forEach((value, key) => {
    nodeRes.setHeader(key, value);
  });

  if (!webRes.body) {
    nodeRes.end();
    return;
  }

  const readable = Readable.fromWeb(
    webRes.body as unknown as import('stream/web').ReadableStream<Uint8Array>,
  );
  readable.on('error', () => {
    if (!nodeRes.writableEnded) nodeRes.end();
  });
  readable.pipe(nodeRes);
}

function serveStaticDist(reqUrl: string, res: ServerResponse): void {
  const distDir = path.join(__dirname, 'dist');
  const reqPath = (reqUrl.split('?')[0] || '/').replace(/^\/+/, '');
  const candidate = path.normalize(path.join(distDir, reqPath || 'index.html'));

  if (!candidate.startsWith(distDir)) {
    res.statusCode = 403;
    res.end('Forbidden');
    return;
  }

  const filePath =
    fs.existsSync(candidate) && fs.statSync(candidate).isFile()
      ? candidate
      : path.join(distDir, 'index.html');

  if (!fs.existsSync(filePath)) {
    res.statusCode = 404;
    res.end('Build not found. Run npm run build.');
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  res.setHeader('Content-Type', MIME_TYPES[ext] || 'application/octet-stream');
  fs.createReadStream(filePath).pipe(res);
}

async function startServer() {
  const isProd = process.env.NODE_ENV === 'production';
  let viteMiddlewares: ((
    req: IncomingMessage,
    res: ServerResponse,
    next: () => void,
  ) => void) | null = null;

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    viteMiddlewares = vite.middlewares;
  }

  // TODO(architecture): If Express is deliberately adopted later, replace this Node HTTP
  // adapter only. Keep src/server/router.ts and its Web Request/Response contract
  // framework-neutral so Neon Functions and local hosting continue sharing handlers.
  const server = http.createServer(async (req, res) => {
    const reqUrl = req.url || '/';
    const pathname = reqUrl.split('?')[0] || '/';

    if (pathname.startsWith('/api/')) {
      const ac = new AbortController();
      req.on('close', () => {
        if (!res.writableFinished) ac.abort();
      });
      try {
        const webReq = await nodeToWebRequest(req, ac);
        const webRes = await handleApiRequest(webReq);
        await writeWebResponseToNode(webRes, res);
      } catch (err) {
        if (!res.headersSent) {
          res.statusCode = 500;
          res.setHeader('Content-Type', 'application/json');
          res.end(
            JSON.stringify({
              error: err instanceof Error ? err.message : 'Internal server error',
            }),
          );
        }
      }
      return;
    }

    if (viteMiddlewares) {
      viteMiddlewares(req, res, () => {
        res.statusCode = 404;
        res.end('Not found');
      });
      return;
    }

    serveStaticDist(reqUrl, res);
  });

  server.listen(PORT, '0.0.0.0', () => {
    console.log(
      `Brilina Forge AI running on http://localhost:${PORT} (zero-Express Web Fetch router)`,
    );
  });
}

void startServer();
