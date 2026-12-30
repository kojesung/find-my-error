import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Report } from '../src/report.ts';

const root = path.resolve(import.meta.dirname, '..');
const HOME = `<!doctype html><meta charset="utf-8"><title>home</title>
<button onclick="fetch('/api/always')">항상 실패</button>
<button onclick="fetch('/api/once')">한 번만 실패</button>
<button onclick="fetch('/api/never')">응답 없음</button>
<button>삭제</button><button>삭제</button>
<button onclick="fetch('/api/guest', { headers: { 'x-guest-id': 'a' } })">방문자 번호</button>
<a href="/gallery">사진</a>
<button onclick="fetch('/api/me')">내 정보</button>
<button onclick="fetch('/api/empty'); document.body.innerHTML = ''">화면 비우기</button>
<div title="핀"><img src="/pin.svg" width="20" height="20" style="cursor: pointer" onclick="fetch('/api/pin')"></div>
${Array.from({ length: 32 }, (_, id) => `<a href="/posts/${id}">글 ${id}</a>`).join('\n')}`;

// 추천 검색어처럼 열 때마다 버튼 이름이 바뀐다.
const RANDOM = `<!doctype html><meta charset="utf-8"><button></button>
<script>document.querySelector('button').textContent = '추천 ' + Array.from({ length: 8 }, () => String.fromCharCode(97 + Math.random() * 26)).join('')</script>`;

// 조금 뒤에 안내 창이 떠서 원래 버튼을 가린다.
const LATE = `<!doctype html><meta charset="utf-8"><button onclick="fetch('/api/behind')">창 뒤의 버튼</button>
<script>setTimeout(() => document.body.insertAdjacentHTML('beforeend',
  '<div style="position:fixed;inset:0;background:#fff"><button onclick="this.parentElement.remove()">안내 닫기</button></div>'), 700)</script>`;

const GALLERY = `<!doctype html><script src="/app.js"></script><p>사진</p>${Array.from({ length: 80 }, (_, i) => `<img src="/${i}.png">`).join('')}`;

let server: Server;
let origin: string;
let out: string;
const received = new Set<string>();

beforeAll(async () => {
  let onceCalls = 0;
  server = createServer(({ url, headers }, response) => {
    received.add(url!);
    if (url === '/api/never') return;
    if (
      url === '/api/always' ||
      url === '/api/pin' ||
      url === '/api/empty' ||
      url === '/api/behind'
    )
      response.writeHead(500);
    if (url === '/api/me') response.writeHead(401);
    if (url === '/api/guest') response.writeHead(headers['x-guest-id'] ? 200 : 400);
    if (url === '/api/once') response.writeHead(onceCalls++ === 0 ? 500 : 200);
    const pages: Record<string, string> = {
      '/': HOME,
      '/gallery': GALLERY,
      '/late': LATE,
      '/random': RANDOM,
      '/app.js': "throw new Error('app.js loaded')",
    };
    response.end(pages[url!] ?? `<!doctype html><p>${url}</p>`);
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  origin = `http://localhost:${(server.address() as AddressInfo).port}`;
  out = mkdtempSync(path.join(tmpdir(), 'find-my-error-'));
});

afterAll(() => {
  server.closeAllConnections();
  server.close();
  rmSync(out, { recursive: true });
});

function run(args: string[], env = {}) {
  const child = spawn(
    process.execPath,
    ['src/find.ts', '--config', 'e2e/find.config.ts', '--out', out, ...args],
    { cwd: root, env: { ...process.env, ...env } },
  );
  return new Promise<number | null>((resolve) => child.on('exit', resolve));
}

function readLatest() {
  const dir = path.join(out, 'localhost');
  const latest = readdirSync(dir).sort().at(-1)!;
  return JSON.parse(readFileSync(path.join(dir, latest, 'report.json'), 'utf8')) as Report;
}

it('문제를 다시 해 보고, 멈춘 API와 건너뛴 것을 적고, 지난 전체 실행과 비교한다', async () => {
  expect(await run(['--url', origin])).toBe(0);
  const first = readLatest();
  const find = (report: Report, text: string) =>
    report.findings.find(({ message }) => message.includes(text));

  expect(first.complete).toBe(true);
  // 이미지가 많은 페이지도 제한 시간 안에 열려야 한다.
  expect(first.stats.explorerFailures).toBe(0);
  expect(first.routes.visited).toContain('/gallery');
  expect([...received].filter((url) => url.endsWith('.png'))).toHaveLength(80);
  expect(find(first, 'app.js loaded')).toMatchObject({ kind: 'uncaught-error' });
  expect(find(first, '/api/always')).toMatchObject({ kind: 'server-error', reproduced: true });
  expect(find(first, '/api/pin')?.steps.at(-1)).toBe('버튼 "핀" 누르기');
  // 설정에서 정상이라고 적은 실패는 빼고, API가 실패해도 빈 화면은 따로 적는다.
  expect(received).toContain('/api/me');
  expect(find(first, '/api/me')).toBeUndefined();
  expect(first.findings.map(({ kind }) => kind)).toContain('blank-screen');
  // 앱이 붙인 헤더도 그대로 보내야 한다.
  expect(received).toContain('/api/guest');
  expect(find(first, '/api/guest')).toBeUndefined();
  expect(find(first, '/api/once')).toMatchObject({ kind: 'server-error', reproduced: false });
  expect(find(first, '/api/never')).toMatchObject({ kind: 'slow-api', reproduced: true });
  expect(find(first, '/api/behind')?.steps.slice(1)).toEqual([
    '버튼 "안내 닫기" 누르기',
    '버튼 "창 뒤의 버튼" 누르기',
  ]);
  expect(first.missed).toEqual([
    expect.objectContaining({ reason: '다시 열었을 때 없음', path: '/random', count: 1 }),
  ]);
  expect(first.skipped).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ reason: '같은 종류의 페이지', path: '/posts/$id', count: 2 }),
      expect.objectContaining({ reason: '한 화면의 같은 이름 버튼', path: '/', count: 1 }),
    ]),
  );

  // 일부만 본 실행이 사이에 끼어도 전체 실행끼리 비교한다.
  expect(await run(['--url', origin, '--only', '/other'])).toBe(0);
  expect(readLatest()).toMatchObject({ complete: false, resolved: [] });

  expect(await run(['--url', origin])).toBe(0);
  const last = readLatest();
  expect(find(last, '/api/always')?.status).toBe('known');
  expect(last.resolved.map(({ message }) => message)).toEqual(['GET /api/once → 500']);
}, 90_000);

it('브라우저를 띄우지 못하면 서버를 닫고 종료 코드 1로 끝난다', async () => {
  const code = await run(['--app', 'e2e/app'], { PLAYWRIGHT_BROWSERS_PATH: '/nonexistent' });
  expect(code).toBe(1);
}, 15_000);
