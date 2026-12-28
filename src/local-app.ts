import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { parseEnv } from 'node:util';
import type { AppConfig } from './config.ts';

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
};

/** 앱 폴더의 .env는 읽지 않는다. 다만 빌드 도구가 .env를 직접 읽을 수 있어, 비울 값은 `env`에 적는다. */
export function createBuildEnv(processEnv: NodeJS.ProcessEnv, envFile = '', env = {}) {
  return { ...processEnv, ...parseEnv(envFile), ...env };
}

export function buildApp(root: string, app: AppConfig) {
  const envFile = app.envFile ? readFileSync(path.join(root, app.envFile), 'utf8') : '';
  const { status, stdout, stderr } = spawnSync(app.build, {
    cwd: root,
    env: createBuildEnv(process.env, envFile, app.env),
    encoding: 'utf8',
    shell: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (status !== 0) throw new Error(`앱 빌드 실패\n${`${stdout}${stderr}`.slice(-3000)}`);
}

/**
 * 빌드 결과를 메모리에 올려 서빙한다. 탐색 중에 빌드 결과가 바뀌어도 영향이 없다.
 * 목에 없는 API에 index.html을 200으로 주면 문제가 숨으므로, 501을 줘서 드러낸다.
 */
export async function serveApp(root: string, app: AppConfig, apiPrefix: string) {
  const dist = path.join(root, app.dist);
  const files = new Map<string, Buffer>();
  for (const entry of readdirSync(dist, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    files.set(`/${path.relative(dist, file).split(path.sep).join('/')}`, readFileSync(file));
  }
  for (const [url, file] of Object.entries(app.files ?? {})) {
    files.set(url, readFileSync(path.join(root, file)));
  }
  if (!files.has('/index.html')) throw new Error(`${dist}에 index.html이 없습니다.`);

  const server = createServer((request, response) => {
    const { pathname } = new URL(request.url ?? '/', 'http://localhost');
    if (pathname.startsWith(apiPrefix)) {
      response.writeHead(501, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ message: 'MSW 핸들러가 없는 API' }));
      return;
    }
    const file = files.get(decodeURI(pathname));
    const isAsset = path.extname(pathname) !== '';
    if (!file && isAsset) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, {
      'Content-Type':
        CONTENT_TYPES[file ? path.extname(pathname) : '.html'] ?? 'application/octet-stream',
    });
    response.end(file ?? files.get('/index.html'));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    origin: `http://localhost:${(server.address() as AddressInfo).port}`,
    close: () => server.close(),
  };
}
