import path from 'node:path';
import type { Browser, BrowserContext, ElementHandle, Page, Request } from 'playwright';
import { covers, matchesFailure, type FindConfig, type Persona } from './config.ts';
import { collectElements, inspectScreen, installHooks, waitForQuietDom } from './page-script.ts';
import {
  pickCauses,
  toApiProblem,
  toFindingId,
  type Observation,
  type Occurrence,
  type Skipped,
} from './report.ts';
import { matchRoutePattern } from './routes.ts';
import {
  classifyRepeat,
  findActionTarget,
  getSelfChange,
  listActions,
  listRepeated,
  toLabel,
  toScreenKey,
  type Action,
  type ScreenElement,
} from './screen.ts';

/** 데이터가 늘어도 탐색이 끝나도록 두는 한도 */
const LIMITS = {
  /** 재현에 필요한 동작 수 */
  depth: 6,
  /** 역할·라우트 하나에서 동작한 뒤 새로 나온 화면(모달 등) 수. 주소로 연 첫 화면은 세지 않는다. */
  screensPerRoute: 25,
  /** `/magazines/1`, `/magazines/2`처럼 같은 라우트에서 볼 실제 주소 수 */
  pathsPerRoute: 30,
  /** 같은 라우트의 여러 화면에 나오는 같은 버튼을 누를 횟수 */
  sameAction: 2,
  /** 자신만 바뀌는 버튼(좋아요, +1)을 이어서 누를 횟수 */
  repeatClicks: 5,
};

const STEP_TIMEOUT = 10_000;
/** 안내 창처럼 화면이 멎은 뒤에 뜨는 것을 기다리는 시간 */
const LATE_CHANGE = 1_000;
/** 탐색이 끝난 뒤 문제를 다시 재현해 보는 데 쓰는 최대 시간. 시간 제한과 별도로 더한다. */
const RECHECK_TIMEOUT = 5 * 60_000;
/** 동작 하나(앞 동작 재현 포함)의 제한 시간. 화면이 무한 루프에 빠져도 탐색기는 넘어간다. */
const TASK_TIMEOUT = 90_000;
const FILL_VALUES: Record<string, string> = {
  email: 'find-my-error@example.com',
  url: 'https://example.com',
  number: '1',
  tel: '01000000000',
  date: '2026-01-01',
};

interface Task {
  persona: Persona;
  /** 처음 여는 주소. 경로와 쿼리만 적는다. */
  url: string;
  /** 주소를 연 뒤 이 화면까지 오는 동작 */
  steps: Action[];
  /** 이 화면에서 새로 해 볼 동작. 없으면 주소만 열어 본다. */
  action?: Action;
  /** 재현을 확인하는 중이면 찾은 문제를 여기에 모으고, 새 화면은 탐색하지 않는다. */
  recheck?: Occurrence[];
}

interface Session {
  page: Page;
  observations: Observation[];
  /** 동작하기 전부터 깨져 있던 상태. 새 동작의 문제로 다시 세지 않는다. */
  brokenBefore: Observation[];
  /** 끝나지 않은 요청과 시작한 때 */
  pendingRequests: Map<Request, number>;
}

export interface CrawlOptions {
  browser: Browser;
  origin: string;
  config: FindConfig;
  routePatterns: string[];
  only?: string;
  workers: number;
  deadline: number;
  screenshotDir: string;
  onProgress: (message: string) => void;
  /** 운영 사이트를 볼 때 요청을 대신 처리한다. 있으면 로그인이 필요 없는 역할만 탐색한다. */
  installNetwork?: (context: BrowserContext) => Promise<unknown>;
  /** 요청을 실제로 보낸 때. 순서를 기다리는 시간을 응답 시간에서 뺀다. */
  getSentAt?: (request: Request) => number | undefined;
  /** 재현을 확인하기 전에 부른다. */
  onRecheck?: () => void;
  /** API를 목 데이터로 응답하는지 */
  mocked: boolean;
  /** true가 되면 진행 중이던 동작의 결과를 버리고 끝낸다. */
  shouldStop?: () => boolean;
}

/** 이유와 경로로 묶은 목록. items는 같은 것을 두 번 세지 않으려고 id로 모은다. */
type Groups = Map<string, { reason: string; path: string; items: Map<string, string> }>;

function addTo(groups: Groups, reason: string, path: string, id: string, example: string) {
  const key = `${reason} ${path}`;
  const group = groups.get(key) ?? { reason, path, items: new Map() };
  group.items.set(id, example);
  groups.set(key, group);
}

function toSkipped(groups: Groups) {
  return [...groups.values()]
    .map(({ reason, path, items }): Skipped => ({
      reason,
      path,
      count: items.size,
      examples: [...new Set(items.values())].slice(0, 3),
    }))
    .sort((a, b) => a.reason.localeCompare(b.reason) || b.count - a.count);
}

export async function crawl(options: CrawlOptions) {
  const { browser, origin, config, routePatterns, deadline } = options;
  const queue: Task[] = [];
  const visitedKeys = new Set<string>();
  const queuedUrls = new Set<string>();
  const counts = new Map<string, number>();
  const visitedRoutes = new Set<string>();
  const occurrences: Occurrence[] = [];
  /** 문제마다 가장 짧은 재현 순서 */
  const shortestTasks = new Map<string, Task>();
  const skipped: Groups = new Map();
  const missed: Groups = new Map();
  const shotKinds = new Set<string>();
  const repeatButtons = new Map<string, { path: string; button: string; behavior: string }>();
  const stats = { screens: 0, actions: 0, externalLinks: 0, notReplayed: 0, notClickable: 0 };

  const toPattern = (pathname: string) => matchRoutePattern(pathname, routePatterns);
  /** 한도 안이면 하나를 쓰고 true를 돌려준다. */
  const take = (key: string, limit: number) => {
    const used = counts.get(key) ?? 0;
    if (used >= limit) return false;
    counts.set(key, used + 1);
    return true;
  };

  /** 한도 때문에 보지 않은 것을 적는다. 같은 것을 여러 번 만나도 id가 같으면 한 번만 센다. */
  function skip(reason: string, path: string, id: string, example: string) {
    addTo(skipped, reason, path, id, example);
  }

  function enqueueUrl(persona: Persona, url: URL) {
    const target = url.pathname + url.search;
    const id = `${persona.name} ${target}`;
    if (queuedUrls.has(id) || !covers(persona, url.pathname)) return;
    if (options.only && !url.pathname.startsWith(options.only)) return;
    const pattern = toPattern(url.pathname);
    const pathId = `${persona.name} path ${url.pathname}`;
    if (!counts.has(pathId) && !take(`${persona.name} paths ${pattern}`, LIMITS.pathsPerRoute)) {
      skip('같은 종류의 페이지', pattern, id, url.pathname);
      return;
    }
    counts.set(pathId, 1);
    // 같은 경로에서 쿼리만 다른 주소(필터, 검색어)도 무한히 늘 수 있어 함께 막는다.
    if (!take(`${persona.name} urls ${url.pathname}`, LIMITS.screensPerRoute)) {
      skip('쿼리만 다른 주소', pattern, id, target);
      return;
    }
    queuedUrls.add(id);
    queue.push({ persona, url: target, steps: [] });
  }

  /** 처음 보는 화면이면 등록하고 그 화면의 동작을 큐에 넣는다. */
  async function registerScreen(session: Session, task: Task) {
    const { page } = session;
    const read = async () => ({
      pathname: readPathname(page),
      elements: await page.evaluate(collectElements, config.ignoreSelector),
    });
    const first = await read();
    const isKnown = visitedKeys.has(toScreenKey(task.persona.name, first.pathname, first.elements));
    if (isKnown && !task.recheck) return;
    // 처음 보는 화면이면 늦게 뜨는 창까지 기다렸다가 버튼을 다시 모은다.
    // 재현을 확인할 때도 똑같이 기다려야 늦게 나는 문제를 다시 볼 수 있다.
    await page.waitForTimeout(LATE_CHANGE);
    await settle(session);
    await record(
      page,
      task,
      [],
      pickCauses(session.observations.splice(0), options.mocked, isIgnored),
    );
    if (task.recheck || isOutside(page)) return;
    const { pathname, elements } = await read();
    const { persona, url, steps } = task;
    if (!covers(persona, pathname)) return;
    if (options.only && !pathname.startsWith(options.only)) return;
    const key = toScreenKey(persona.name, pathname, elements);
    if (visitedKeys.has(key)) return;
    const pattern = toPattern(pathname);
    if (steps.length > 0 && !take(`${persona.name} screens ${pattern}`, LIMITS.screensPerRoute)) {
      skip('화면 수 한도', pattern, key, steps.at(-1)?.display ?? url);
      return;
    }
    visitedKeys.add(key);
    visitedRoutes.add(pattern);
    stats.screens += 1;
    for (const [index, label] of listRepeated(elements).entries()) {
      skip('한 화면의 같은 이름 버튼', pattern, `${key} ${index}`, label);
    }
    const actions = listActions(elements);
    if (steps.length >= LIMITS.depth) {
      for (const { label, display } of actions)
        skip('깊이 한도', pattern, `${key} ${label}`, display);
      return;
    }

    for (const action of actions) {
      if (action.href !== undefined) {
        const href = new URL(action.href);
        if (href.origin !== origin) {
          stats.externalLinks += 1;
          continue;
        }
        // GNB 링크는 모든 화면에 나온다. 라우트에서 라우트로 가는 이동마다 한 번이면 충분하다.
        if (!take(`${persona.name} link ${pattern} ${toPattern(href.pathname)}`, 1)) {
          enqueueUrl(persona, href);
          continue;
        }
      } else if (
        !take(`${persona.name} action ${pattern} ${action.type} ${action.label}`, LIMITS.sameAction)
      ) {
        skip('다른 화면에서 이미 누른 버튼', pattern, `${key} ${action.label}`, action.display);
        continue;
      }
      queue.push({ persona, url, steps, action });
    }
  }

  async function openSession(persona: Persona) {
    const context = await browser.newContext({
      locale: 'ko-KR',
      timezoneId: 'Asia/Seoul',
      serviceWorkers: options.installNetwork ? 'block' : 'allow',
    });
    await options.installNetwork?.(context);
    context.setDefaultTimeout(STEP_TIMEOUT);
    const session: Session = {
      page: await context.newPage(),
      observations: [],
      brokenBefore: [],
      pendingRequests: new Map(),
    };
    const { page, observations, pendingRequests } = session;
    await page.exposeFunction(
      '__findCaptured',
      (error: { name: string; message: string; stack: string }) => {
        // 운영에서는 쓰기 요청을 일부러 막으므로 그 실패는 앱 문제가 아니다.
        if (
          options.installNetwork &&
          /^Request failed due to a network error: (?!GET)/.test(error.message)
        )
          return;
        observations.push({
          kind: 'captured-error',
          message: `${error.name}: ${error.message}`,
          stack: error.stack,
        });
      },
    );
    await page.addInitScript(installHooks, persona);
    context.on('page', (popup) => void popup.close().catch(() => undefined));
    page.on('dialog', (dialog) => void dialog.accept().catch(() => undefined));
    page.on('pageerror', (error) =>
      observations.push({
        kind: 'uncaught-error',
        message: `${error.name}: ${error.message}`,
        ...(error.stack ? { stack: error.stack } : {}),
      }),
    );
    page.on('console', (message) => {
      if (message.type() !== 'error') return;
      // 응답 실패는 아래 response에서 따로 기록하고, 외부 주소는 일부러 막아 두었다.
      if (/Failed to load resource|net::ERR_|\[MSW\]/.test(message.text())) return;
      observations.push({ kind: 'console-error', message: message.text() });
    });
    page.on('request', (request) => {
      // 실시간 알림 연결은 원래 끝나지 않는다.
      if (request.resourceType() !== 'eventsource') pendingRequests.set(request, Date.now());
    });
    page.on('requestfinished', (request) => pendingRequests.delete(request));
    page.on('requestfailed', (request) => pendingRequests.delete(request));
    page.on('response', (response) => {
      const url = new URL(response.url());
      const status = response.status();
      if (!url.pathname.startsWith(config.apiPrefix) || status < 400) return;
      observations.push(
        toApiProblem(response.request().method(), url.pathname, status, options.mocked),
      );
    });
    return { session, close: () => context.close() };
  }

  const isApiCall = (request: Request) =>
    ['fetch', 'xhr'].includes(request.resourceType()) &&
    new URL(request.url()).pathname.startsWith(config.apiPrefix);

  /** 요청을 보내고 지난 시간. 탐색기가 요청 간격을 두느라 아직 보내지 않았으면 0이다. */
  function getElapsed(request: Request, startedAt: number) {
    if (!options.getSentAt) return Date.now() - startedAt;
    const sentAt = options.getSentAt(request);
    return sentAt === undefined ? 0 : Date.now() - Math.max(startedAt, sentAt);
  }

  function isWaitingApi({ pendingRequests }: Session) {
    return [...pendingRequests].some(
      ([request, startedAt]) =>
        isApiCall(request) && getElapsed(request, startedAt) < config.loadingTimeout,
    );
  }

  /** 제한 시간을 넘긴 API를 문제로 적고, 다음 동작부터는 기다리지 않는다. */
  function recordSlowApis({ pendingRequests, observations }: Session) {
    for (const [request, startedAt] of pendingRequests) {
      if (!isApiCall(request) || getElapsed(request, startedAt) < config.loadingTimeout) continue;
      pendingRequests.delete(request);
      observations.push({
        kind: 'slow-api',
        message: `${request.method()} ${new URL(request.url()).pathname} → ${config.loadingTimeout / 1000}초 안에 응답 없음`,
      });
    }
  }

  /** 요청과 화면 변화가 멎을 때까지 기다린다. 로딩 문구가 남아 있으면 더 기다린다. */
  async function settle(session: Session) {
    const { page, pendingRequests } = session;
    const until = Date.now() + config.loadingTimeout;
    // 늦게 시작한 요청도 제한 시간만큼 기다리되, 요청이 계속 이어져도 두 배까지만 기다린다.
    const hardUntil = until + config.loadingTimeout;
    for (;;) {
      try {
        await page.evaluate(waitForQuietDom, { quietMs: 120, maxMs: 2_000 });
        const { loading } = await page.evaluate(inspectScreen, config);
        if (!loading && pendingRequests.size === 0) return;
        recordSlowApis(session);
        const now = Date.now();
        if (now > hardUntil || (now > until && !isWaitingApi(session))) return;
      } catch (error) {
        // GitHub 로그인처럼 문서가 통째로 바뀌는 이동 중이면 새 문서에서 다시 기다린다.
        if (!/context was destroyed/.test(String(error)) || Date.now() > until) throw error;
        await page.waitForLoadState();
        pendingRequests.clear();
      }
    }
  }

  /** 설정에 정상이라고 적어 둔 API 실패인지 */
  function isIgnored({ message }: Observation) {
    const [, method, pathname, status] = /^(\w+) (\S+) → (\d+)$/.exec(message) ?? [];
    if (!method || !pathname) return false;
    return (config.ignore ?? []).some((rule) =>
      matchesFailure(rule, method, pathname, Number(status)),
    );
  }

  const readPathname = (page: Page) => new URL(page.url()).pathname;
  const isOutside = (page: Page) =>
    !page.url().startsWith(origin) ||
    config.loginPaths.some((prefix) => readPathname(page).startsWith(prefix));

  async function findBrokenScreen(session: Session) {
    const { page } = session;
    const screen = await page.evaluate(inspectScreen, config);
    const found: Observation[] = [];
    if (screen.blank) found.push({ kind: 'blank-screen', message: '화면에 아무것도 없음' });
    if (screen.errorText) found.push({ kind: 'error-screen', message: screen.errorText });
    // 응답을 아직 기다리는 중이면 로딩 문구가 있는 것이 맞다.
    if (screen.loading && !isWaitingApi(session))
      found.push({ kind: 'stuck-loading', message: '로딩 문구가 계속 남아 있음' });
    return found;
  }

  /** 지금까지 쌓인 문제를 재현 순서와 함께 기록하고 비운다. */
  async function flush(session: Session, task: Task, extraSteps: string[]) {
    const { page, observations, brokenBefore } = session;
    const found = observations.splice(0);
    const wasBroken = (message: string) => brokenBefore.some((item) => item.message === message);
    if (isOutside(page)) return;
    found.push(...(await findBrokenScreen(session)).filter(({ message }) => !wasBroken(message)));
    await record(page, task, extraSteps, pickCauses(found, options.mocked, isIgnored));
  }

  async function record(page: Page, task: Task, extraSteps: string[], found: Observation[]) {
    if (options.shouldStop?.()) return;
    const pathname = readPathname(page);
    for (const observation of found) {
      const shotKey = `${observation.kind} ${observation.message}`;
      let screenshot: string | undefined;
      if (!task.recheck && !shotKinds.has(shotKey)) {
        shotKinds.add(shotKey);
        const file = `${shotKinds.size}.png`;
        const saved = await page
          .screenshot({ path: path.join(options.screenshotDir, file), timeout: 3_000 })
          .catch(() => undefined);
        if (saved) screenshot = `screenshots/${file}`;
      }
      const occurrence: Occurrence = {
        ...observation,
        persona: task.persona.name,
        path: pathname,
        pathPattern: toPattern(pathname),
        steps: [
          `${task.persona.name}로 \`${task.url}\` 열기`,
          ...task.steps.map(({ display }) => display),
          ...extraSteps,
        ],
        ...(screenshot ? { screenshot } : {}),
      };
      if (task.recheck) {
        task.recheck.push(occurrence);
        continue;
      }
      occurrences.push(occurrence);
      const id = toFindingId(occurrence);
      const shortest = shortestTasks.get(id);
      if (!shortest || task.steps.length < shortest.steps.length) shortestTasks.set(id, task);
    }
  }

  async function getElement(page: Page, index: number) {
    const handle = await page.evaluateHandle((i) => window.__findElements?.[i], index);
    return handle.asElement() as ElementHandle<HTMLElement> | null;
  }

  async function perform(session: Session, action: Action) {
    const { page } = session;
    let elements = await page.evaluate(collectElements, config.ignoreSelector);
    if (action.type === 'fill') {
      for (const [index, element] of elements.entries()) {
        if (element.kind !== 'input' || element.state !== 'empty') continue;
        const handle = await getElement(page, index);
        const type = (await handle?.getAttribute('type')) ?? '';
        // readonly 입력칸이나 채우는 도중 사라진 칸은 넘어간다.
        await handle
          ?.fill(FILL_VALUES[type] ?? '탐색 테스트', { timeout: 2_000 })
          .catch(() => undefined);
      }
      await settle(session);
      return { elements, index: -1, isGone: false };
    }
    let index = findActionTarget(elements, action);
    if (index < 0) {
      await page.waitForTimeout(LATE_CHANGE);
      await settle(session);
      elements = await page.evaluate(collectElements, config.ignoreSelector);
      index = findActionTarget(elements, action);
    }
    if (index < 0) return undefined;
    const handle = await getElement(page, index);
    if (elements[index]?.kind === 'select') {
      const values = await handle!.evaluate((node) =>
        [...(node as unknown as HTMLSelectElement).options]
          .filter((option) => !option.selected && !option.disabled)
          .map((option) => option.value),
      );
      if (values[0] !== undefined) await handle!.selectOption(values[0]);
    } else {
      await handle!.click({ timeout: 3_000 });
    }
    await settle(session);
    // 화면이 통째로 바뀌어 확인할 수 없으면 사라진 것으로 본다.
    const isGone = !(await handle!.evaluate((node) => node.isConnected).catch(() => false));
    return { elements, index, isGone };
  }

  /** 자신만 바뀌는 버튼을 이어서 눌러 종류를 정하고, 마지막에 빠르게 두 번 누른다. */
  async function repeat(
    session: Session,
    task: Task,
    action: Action,
    index: number,
    states: string[],
  ) {
    const { page } = session;
    let behavior = classifyRepeat(states, LIMITS.repeatClicks);
    while (!behavior) {
      const before = await page.evaluate(collectElements, config.ignoreSelector);
      const handle = await getElement(page, index);
      if (!handle) return;
      await handle.click({ timeout: 3_000 });
      await settle(session);
      await flush(session, task, [`${action.display} (${states.length}번 연속)`]);
      const after = await page.evaluate(collectElements, config.ignoreSelector);
      if (before.length !== after.length) return;
      states.push(`${after[index]!.name}|${after[index]!.state}`);
      behavior = classifyRepeat(states, LIMITS.repeatClicks);
    }
    const pathPattern = toPattern(readPathname(page));
    const button = action.label;
    repeatButtons.set(`${pathPattern} ${button}`, { path: pathPattern, button, behavior });
    if (behavior === 'one-way') return;
    // 앞 요청이 끝나기 전에 다시 눌렀을 때 나는 문제를 본다.
    await page.evaluate(collectElements, config.ignoreSelector);
    await (await getElement(page, index))?.dblclick({ timeout: 3_000 });
    await settle(session);
    await flush(session, task, [`${action.display} 뒤 빠르게 두 번 더 누르기`]);
  }

  /** 누르지 못한 버튼을 적는다. 재현을 확인하는 중이면 재현 여부를 알 수 없다는 뜻이라 멈춘다. */
  function miss(task: Task, reason: string) {
    if (task.recheck) throw new Error(reason);
    const { persona, url, steps, action } = task;
    if (reason === '누를 수 없음') stats.notClickable += 1;
    else stats.notReplayed += 1;
    const id = [persona.name, url, ...[...steps, action].map((step) => step?.label)].join('\n');
    addTo(missed, reason, toPattern(new URL(url, origin).pathname), id, action?.display ?? url);
  }

  async function explore(session: Session, task: Task) {
    const { persona, url, steps, action } = task;
    const { page, observations } = session;
    const actionSteps = action ? [action.display] : [];
    await page.goto(origin + url);
    await settle(session);
    if (!action) {
      // `/feeds` → `/community`처럼 다른 주소로 넘겨주는 라우트도 가 본 것으로 센다.
      visitedRoutes.add(toPattern(new URL(url, origin).pathname));
      await flush(session, task, []);
      if (isOutside(page)) return;
      await registerScreen(session, task);
      return;
    }
    for (const step of steps) {
      if (await perform(session, step)) continue;
      miss(task, '앞 화면까지 다시 가지 못함');
      return;
    }
    // 여기까지의 문제는 앞 화면을 볼 때 이미 기록했다.
    observations.length = 0;
    session.brokenBefore = await findBrokenScreen(session);

    const pathBefore = readPathname(page);
    const performed = await perform(session, action);
    if (!performed) {
      miss(task, '다시 열었을 때 없음');
      return;
    }
    if (!task.recheck) stats.actions += 1;
    await flush(session, task, actionSteps);
    if (isOutside(page)) return;

    const after = await page.evaluate(collectElements, config.ignoreSelector);
    const pathAfter = readPathname(page);
    if (pathAfter === pathBefore && performed.index >= 0) {
      const change = getSelfChange(performed.elements, after, performed.index);
      // 누른 버튼이 사라지고 그 자리에 다른 이름의 버튼이 나왔으면 상태가 아니라 화면이 바뀐 것이다.
      const isReplaced = () =>
        performed.isGone &&
        toLabel(performed.elements[performed.index]!) !== toLabel(after[performed.index]!);
      if (change && !isReplaced()) {
        await repeat(session, task, action, performed.index, [change.from, change.to]);
        return;
      }
    }
    await registerScreen(session, { ...task, steps: [...steps, action] });
    if (pathAfter !== pathBefore) {
      // 주소로 바로 들어왔을 때도 확인하고, 뒤로가기도 눌러 본다.
      if (!task.recheck) enqueueUrl(persona, new URL(page.url()));
      await page.goBack();
      await settle(session);
      await flush(session, task, [...actionSteps, '뒤로가기']);
    }
  }

  async function run(task: Task) {
    const { session, close } = await openSession(task.persona);
    const { page } = session;
    try {
      await withTimeout(explore(session, task), TASK_TIMEOUT);
    } catch (error) {
      if (!(await isResponsive(page))) {
        await record(page, task, task.action ? [task.action.display] : [], [
          { kind: 'unresponsive', message: '화면이 응답하지 않음' },
        ]);
        return;
      }
      // 누르려던 버튼이 움직이거나 사라진 경우는 앱 문제로 보지 않고 수만 센다.
      if (!/elementHandle\.(?:click|dblclick|selectOption)/.test(String(error))) throw error;
      miss(task, '누를 수 없음');
    } finally {
      await withTimeout(close(), 10_000).catch(() => undefined);
    }
  }

  const personas = options.installNetwork
    ? config.personas.filter(({ live }) => live)
    : config.personas;
  for (const persona of personas) {
    // `--only /community/1102`처럼 상세 주소를 받으면 거기서 바로 시작한다.
    if (options.only) enqueueUrl(persona, new URL(options.only, origin));
    for (const pattern of routePatterns) {
      if (!pattern.includes('$')) enqueueUrl(persona, new URL(pattern, origin));
    }
  }

  let active = 0;
  let failures = 0;
  const work = async () => {
    while (!options.shouldStop?.() && Date.now() < deadline && (queue.length > 0 || active > 0)) {
      const task = queue.shift();
      if (!task) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        continue;
      }
      active += 1;
      try {
        await run(task);
      } catch (error) {
        failures += 1;
        options.onProgress(
          `탐색기 오류 ${task.url} ${task.action?.display ?? ''}: ${String(error)}`,
        );
      } finally {
        active -= 1;
      }
    }
  };
  const progress = setInterval(
    () =>
      options.onProgress(
        `화면 ${stats.screens}개, 동작 ${stats.actions}번, 문제 ${occurrences.length}번, 남은 작업 ${queue.length}개`,
      ),
    15_000,
  );
  await Promise.all(Array.from({ length: options.workers }, work)).finally(() =>
    clearInterval(progress),
  );

  /** 찾은 문제를 새 브라우저 저장소에서 처음부터 다시 해 본다. */
  async function recheck() {
    const reproduced = new Map<string, boolean>();
    const targets = [...shortestTasks];
    if (targets.length === 0 || options.shouldStop?.()) return reproduced;
    options.onProgress(`문제 ${targets.length}건 다시 확인 중`);
    options.onRecheck?.();
    const recheckDeadline = Date.now() + RECHECK_TIMEOUT;
    const next = async () => {
      while (Date.now() < recheckDeadline) {
        const target = targets.shift();
        if (!target) return;
        const [id, task] = target;
        const found: Occurrence[] = [];
        try {
          await run({ ...task, recheck: found });
        } catch {
          // 탐색기 쪽 실패로는 재현 여부를 알 수 없다.
          continue;
        }
        // 도중에 요청 한도에 닿으면 문제가 기록되지 않으므로 재현 안 됨으로 볼 수 없다.
        if (options.shouldStop?.()) return;
        reproduced.set(
          id,
          found.some((occurrence) => toFindingId(occurrence) === id),
        );
      }
    };
    await Promise.all(Array.from({ length: options.workers }, next));
    return reproduced;
  }

  const remaining = queue.length;
  const reproduced = await recheck();

  return {
    occurrences,
    reproduced,
    skipped: toSkipped(skipped),
    missed: toSkipped(missed),
    repeatButtons: [...repeatButtons.values()],
    visitedRoutes: [...visitedRoutes].sort(),
    stats: { ...stats, explorerFailures: failures, remaining },
  };
}

async function withTimeout<T>(promise: Promise<T>, ms: number) {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${ms}ms 안에 끝나지 않음`)), ms);
  });
  // 시간이 지나 버려진 쪽이 나중에 실패해도 프로세스가 죽지 않게 한다.
  promise.catch(() => undefined);
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function isResponsive(page: Page) {
  return withTimeout(
    page.evaluate(() => true).catch(() => true),
    5_000,
  ).catch(() => false);
}
