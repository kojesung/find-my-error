import type { BrowserContext, Request, Route } from 'playwright';
import { matchesRule, type FindConfig } from './config.ts';

const REQUEST_INTERVAL = 150;

interface SavedResponse {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}

interface SavedEntry {
  response: Promise<SavedResponse>;
  /** 요청을 실제로 보낸 때. 아직 순서를 기다리면 undefined */
  getSentAt: () => number | undefined;
}

/** 배포된 사이트에 보내도 되는 요청인지 판단하고, 안 되면 이유를 돌려준다. */
export function getBlockReason(
  { method, url, type }: { method: string; url: URL; type: string },
  siteHost: string,
  { live, loginPaths }: Pick<FindConfig, 'live' | 'loginPaths'>,
) {
  const isSite = url.hostname === siteHost || url.hostname.endsWith(`.${siteHost}`);
  const matches = (rules: string[]) =>
    rules.some((rule) => matchesRule(rule, method, url.pathname));
  if (isSite && matches(live.block)) return '설정에서 막음';
  if (isSite && matches(live.allow)) return undefined;
  if (method !== 'GET') return `쓰기 요청 ${method}`;
  // 이미지는 다른 저장소에 있을 수 있어 받는다. 분석 도구 등 나머지 외부 주소는 막는다.
  if (
    !isSite &&
    live.hosts?.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`))
  )
    return undefined;
  if (!isSite) return type === 'image' ? undefined : `외부 주소 ${url.hostname}`;
  if (loginPaths.some((prefix) => url.pathname.startsWith(prefix))) return '로그인';
  return undefined;
}

/**
 * 브라우저 대신 운영 사이트에서 파일과 API 응답을 받아 온다. 브라우저의 네트워크는 끊겨 있어
 * 여기를 거치지 않은 요청은 나갈 수 없다. 같은 주소는 한 번만 요청하므로 조회수도 한 번만 오른다.
 */
export function createLiveSite(origin: string, config: FindConfig) {
  // `www.example.com`을 볼 때도 `api.example.com`은 같은 서비스다.
  const siteHost = new URL(origin).hostname.replace(/^www\./, '');
  const saved = new Map<string, SavedEntry>();
  const blocked = new Map<string, number>();
  const cookies = new Map<string, string>();
  let requests = 0;
  let files = 0;
  let limited = false;
  let nextSlot = 0;
  const closing = new AbortController();

  const toId = (request: Request) =>
    `${request.method()} ${new URL(request.url()).href} ${request.postData() ?? ''}`;

  async function send(source: Request, onSent: () => void): Promise<SavedResponse> {
    const url = source.url();
    const body = source.postData();
    const counted = ['document', 'fetch', 'xhr'].includes(source.resourceType());
    if (counted && requests >= config.live.requestLimit) {
      limited = true;
      throw new Error('운영 요청 한도를 넘음');
    }
    if (counted) requests += 1;
    else files += 1;
    // 이미지와 JS·CSS까지 줄을 세우면 파일이 많은 페이지는 제한 시간 안에 열리지 않는다.
    if (counted) {
      const wait = Math.max(0, nextSlot - Date.now());
      nextSlot = Date.now() + wait + REQUEST_INTERVAL;
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
    onSent();
    const { hostname } = new URL(url);
    const isSite = hostname === siteHost || hostname.endsWith(`.${siteHost}`);
    // 방문자 번호처럼 앱이 붙인 헤더가 빠지면 서버가 거절할 수 있어 그대로 보낸다.
    // 쿠키는 아래에서 따로 넣고, 나머지는 fetch가 직접 정한다.
    const forwardedHeaders = Object.fromEntries(
      Object.entries(source.headers()).filter(
        ([name]) => !/^(?::|cookie$|host$|connection$|content-length$|accept-encoding$)/.test(name),
      ),
    );
    const response = await fetch(url, {
      method: source.method(),
      ...(body === null ? {} : { body }),
      headers: {
        ...forwardedHeaders,
        origin,
        // 방문자 쿠키를 이어 보내 탐색 전체가 방문자 한 명으로 집계되게 한다.
        ...(isSite ? { cookie: [...cookies].map((pair) => pair.join('=')).join('; ') } : {}),
      },
      signal: AbortSignal.any([
        closing.signal,
        AbortSignal.timeout(Math.max(20_000, config.loadingTimeout * 2)),
      ]),
    });
    for (const cookie of isSite ? response.headers.getSetCookie() : []) {
      const [name, ...value] = cookie.split(';')[0]!.split('=');
      cookies.set(name!, value.join('='));
    }
    const headers = Object.fromEntries(response.headers);
    // fetch가 압축을 이미 풀었다.
    for (const name of ['content-encoding', 'content-length', 'transfer-encoding', 'set-cookie']) {
      delete headers[name];
    }
    return { status: response.status, headers, body: Buffer.from(await response.arrayBuffer()) };
  }

  async function handle(route: Route) {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const reason = getBlockReason({ method, url, type: request.resourceType() }, siteHost, config);
    if (reason) {
      const key = `${reason}: ${url.hostname}${url.pathname}`;
      blocked.set(key, (blocked.get(key) ?? 0) + 1);
      return route.abort('blockedbyclient');
    }
    const id = toId(request);
    let entry = saved.get(id);
    if (!entry) {
      let sentAt: number | undefined;
      // 파일은 기다리지 않고 바로 보내므로, send가 끝나기 전에 불려도 되게 값만 적어 둔다.
      const response = send(request, () => {
        sentAt = Date.now();
      });
      const created: SavedEntry = { response, getSentAt: () => sentAt };
      entry = created;
      saved.set(id, created);
      // 일시적인 실패가 끝까지 남지 않게 다음에는 다시 받는다.
      // 늦게 실패한 옛 요청이 그사이 새로 보낸 같은 주소의 기록을 지우지 않게 한다.
      const forgetThis = () => saved.get(id) === created && saved.delete(id);
      created.response.then(({ status }) => status >= 500 && forgetThis(), forgetThis);
    }
    try {
      return await route.fulfill(await entry.response);
    } catch {
      return route.abort('failed').catch(() => undefined);
    }
  }

  return {
    install: (context: BrowserContext) => context.route('**/*', handle),
    /** 실제로 보낸 때. 요청 간격을 두느라 아직 기다리는 중이면 undefined */
    getSentAt: (request: Request) => saved.get(toId(request))?.getSentAt(),
    /** 재현을 확인할 때 저장해 둔 응답 대신 새로 받게 한다. */
    forget: () => saved.clear(),
    /** 응답이 오지 않은 요청을 끊는다. 남아 있으면 프로세스가 끝나지 않는다. */
    close: () => closing.abort(),
    /** 한도를 넘으면 모든 요청이 실패해 가짜 문제가 쌓이므로 탐색을 멈춰야 한다. */
    isLimited: () => limited,
    getSummary: () => ({
      requests,
      files,
      blocked: Object.fromEntries([...blocked].sort((a, b) => b[1] - a[1])),
    }),
  };
}
