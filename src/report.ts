import { createHash } from 'node:crypto';

export type FindingKind =
  | 'uncaught-error'
  | 'captured-error'
  | 'server-error'
  | 'client-error'
  | 'slow-api'
  | 'missing-mock'
  | 'unmocked-api'
  | 'error-screen'
  | 'blank-screen'
  | 'stuck-loading'
  | 'unresponsive'
  | 'console-error';

export type Severity = 'high' | 'medium' | 'low';

const KINDS: Record<FindingKind, { title: string; severity: Severity }> = {
  'uncaught-error': { title: '처리되지 않은 JS 에러', severity: 'high' },
  'captured-error': { title: '앱이 잡아 Sentry로 보낸 에러', severity: 'high' },
  'server-error': { title: 'API 5xx 응답', severity: 'high' },
  'error-screen': { title: '오류 안내 화면', severity: 'high' },
  'blank-screen': { title: '빈 화면', severity: 'high' },
  unresponsive: { title: '화면 멈춤', severity: 'high' },
  'stuck-loading': { title: '로딩이 끝나지 않음', severity: 'medium' },
  'client-error': { title: 'API 4xx 응답', severity: 'medium' },
  'slow-api': { title: 'API 응답이 끝나지 않음', severity: 'medium' },
  'missing-mock': { title: '목 데이터 누락 가능성', severity: 'low' },
  'unmocked-api': { title: 'MSW 핸들러가 없는 API', severity: 'low' },
  'console-error': { title: '콘솔 에러', severity: 'low' },
};

/** 한 번의 동작에서 관찰한 문제 */
export interface Observation {
  kind: FindingKind;
  message: string;
  stack?: string;
}

export interface Occurrence extends Observation {
  persona: string;
  /** 문제가 난 주소. 서버 주소는 뺀 경로다. */
  path: string;
  pathPattern: string;
  steps: string[];
  screenshot?: string;
}

/** 보지 않았거나 누르지 못한 것. 같은 경로와 이유끼리 묶는다. */
export interface Skipped {
  reason: string;
  path: string;
  count: number;
  examples: string[];
}

export interface Finding extends Occurrence {
  /** 같은 문제면 날짜가 달라도 같은 값. 노션 같은 곳에 중복 등록을 막을 때 쓴다. */
  id: string;
  title: string;
  severity: Severity;
  /** 남아 있는 지난 보고서 어디에도 없었으면 new */
  status: 'new' | 'known';
  /** 새 브라우저 저장소로 한 번 더 했을 때 다시 났는지. 확인하지 못했으면 null */
  reproduced: boolean | null;
  firstSeenAt: string;
  occurrences: number;
  affectedPaths: string[];
}

export interface Report {
  schemaVersion: 1;
  startedAt: string;
  finishedAt: string;
  /** 내 컴퓨터의 앱을 봤을 때 그 앱의 커밋 */
  commit?: string;
  /** 다 보지 못하고 멈춘 이유. 끝까지 봤으면 없다. */
  stopReason?: string;
  /** 탐색한 운영 주소와 보낸 요청 수, 막은 요청. 로컬 탐색에는 없다. */
  live?: { url: string; requests: number; files: number; blocked: Record<string, number> };
  /** false면 시간·요청 한도나 --only 때문에 일부만 봤다는 뜻이다. 횟수 한도로 건너뛴 것은 skipped에 적는다. */
  complete: boolean;
  stats: Record<string, number>;
  routes: { visited: string[]; notVisited: string[] };
  skipped: Skipped[];
  /** 누르려고 했지만 누르지 못한 것. 여기 있는 버튼은 확인되지 않았다. */
  missed: Skipped[];
  repeatButtons: { path: string; button: string; behavior: string }[];
  findings: Finding[];
  /** 마지막 전체 실행에는 있었지만 이번에 나오지 않은 문제. 이번에도 전체를 봤을 때만 채운다. */
  resolved: Pick<Finding, 'id' | 'title' | 'message' | 'firstSeenAt'>[];
}

export function normalizeMessage(message: string) {
  return message
    .replace(/https?:\/\/localhost:\d+/g, '')
    .replace(/(?<!error #\d*)\d+/g, '#') // `Minified React error #418`의 번호는 에러 종류라 남긴다.
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

/** 스택에서 우리 코드의 첫 파일을 찾는다. */
export function findSource(stack = '') {
  return /\.\/((?!node_modules)[^?:)\s]+\.[jt]sx?)/.exec(stack)?.[1];
}

export function toFindingId({ kind, message, stack, pathPattern }: Occurrence) {
  // 화면 문제는 어느 페이지인지로, 코드 에러는 메시지와 파일로 구분한다.
  const isScreenProblem = ['error-screen', 'blank-screen', 'stuck-loading', 'unresponsive'];
  const place = isScreenProblem.includes(kind) ? pathPattern : (findSource(stack) ?? '');
  return createHash('sha256')
    .update([kind, normalizeMessage(message), place].join('\n'))
    .digest('hex')
    .slice(0, 12);
}

/**
 * 앱이 Sentry로 보낸 HTTPError를 API 문제로 바꾼다. React Query가 재시도한 뒤에야 에러를 보내
 * 응답과 다른 동작에서 잡히기도 하므로, 응답을 직접 봤을 때와 같은 메시지로 맞춰 하나로 묶이게 한다.
 */
function toApiObservation(observation: Observation, mocked: boolean): Observation {
  const match = /^HTTPError: .*status code (\d+).*?: (\w+) (\S+)/.exec(observation.message);
  if (observation.kind !== 'captured-error' || !match) return observation;
  const [, status, method, url] = match;
  return toApiProblem(method!, new URL(url!).pathname, Number(status), mocked);
}

export function toApiProblem(
  method: string,
  pathname: string,
  status: number,
  mocked: boolean,
): Observation {
  // `/users/undefined`는 목 데이터가 아니라 앱이 주소를 잘못 만든 것이다.
  const isBadUrl = /\/(?:undefined|null|NaN)(?:\/|$)/.test(pathname);
  // 501은 local-app.ts가 준다. MSW에 핸들러가 없어 서버까지 온 요청이다.
  const kind =
    status === 501
      ? 'unmocked-api'
      : status >= 500
        ? 'server-error'
        : status === 404 && mocked && !isBadUrl
          ? 'missing-mock'
          : 'client-error';
  return { kind, message: `${method} ${pathname} → ${status}` };
}

/**
 * 한 동작에서 에러와 그 때문에 깨진 화면이 함께 잡히면 원인인 에러만 남긴다.
 * 단, API가 실패했다고 화면이 비거나 로딩이 안 끝나면 안 되므로 그때는 둘 다 남긴다.
 */
export function pickCauses(
  observations: Observation[],
  mocked = false,
  isIgnored: (observation: Observation) => boolean = () => false,
) {
  const unique = new Map(
    observations
      .map((item) => toApiObservation(item, mocked))
      .filter((item) => !isIgnored(item))
      .map((item) => [`${item.kind} ${item.message}`, item]),
  );
  const items = [...unique.values()];
  const has = (...kinds: FindingKind[]) => items.some(({ kind }) => kinds.includes(kind));
  const hasJsError = has('uncaught-error', 'captured-error');
  const hasApiError = has('server-error', 'client-error', 'unmocked-api', 'missing-mock');
  const isSlow = has('slow-api');
  return items.filter(({ kind }) => {
    if (kind === 'error-screen') return !(hasJsError || hasApiError || isSlow);
    if (kind === 'blank-screen' || kind === 'stuck-loading') return !(hasJsError || isSlow);
    return true;
  });
}

/** 지난 보고서 전체에서 문제마다 처음 발견한 때를 모은다. 일부만 본 보고서도 포함한다. */
export function collectFirstSeen(reports: Report[]) {
  const firstSeen = new Map<string, string>();
  for (const { id, firstSeenAt } of reports.flatMap(({ findings }) => findings)) {
    const before = firstSeen.get(id);
    if (!before || firstSeenAt < before) firstSeen.set(id, firstSeenAt);
  }
  return firstSeen;
}

export function groupFindings(
  occurrences: Occurrence[],
  firstSeen: Map<string, string>,
  now: string,
  reproduced = new Map<string, boolean>(),
) {
  const findings = new Map<string, Finding>();
  for (const occurrence of occurrences) {
    const id = toFindingId(occurrence);
    const existing = findings.get(id);
    if (existing) {
      existing.occurrences += 1;
      if (!existing.affectedPaths.includes(occurrence.pathPattern)) {
        existing.affectedPaths.push(occurrence.pathPattern);
      }
      // 가장 짧은 재현 순서를 남긴다.
      if (occurrence.steps.length < existing.steps.length) Object.assign(existing, occurrence);
      continue;
    }
    findings.set(id, {
      ...occurrence,
      ...KINDS[occurrence.kind],
      id,
      status: firstSeen.has(id) ? 'known' : 'new',
      reproduced: reproduced.get(id) ?? null,
      firstSeenAt: firstSeen.get(id) ?? now,
      occurrences: 1,
      affectedPaths: [occurrence.pathPattern],
    });
  }
  const order: Severity[] = ['high', 'medium', 'low'];
  return [...findings.values()].sort(
    (a, b) =>
      order.indexOf(a.severity) - order.indexOf(b.severity) || b.occurrences - a.occurrences,
  );
}

export function findResolved(findings: Finding[], reports: Report[], complete: boolean) {
  const previous = reports.findLast((report) => report.complete);
  if (!complete || !previous) return [];
  const ids = new Set(findings.map(({ id }) => id));
  return previous.findings
    .filter(({ id }) => !ids.has(id))
    .map(({ id, title, message, firstSeenAt }) => ({ id, title, message, firstSeenAt }));
}

const SEVERITY_LABEL: Record<Severity, string> = { high: '높음', medium: '중간', low: '낮음' };

/** 재현되지 않은 문제는 우연히 났을 수 있어 신규로 세지 않는다. */
export function isConfirmedNew({ status, reproduced }: Finding) {
  return status === 'new' && reproduced !== false;
}

function toBadge(finding: Finding) {
  const badges = [SEVERITY_LABEL[finding.severity]];
  if (isConfirmedNew(finding)) badges.push('신규');
  if (finding.reproduced === false) badges.push('재현 안 됨');
  return badges.join('·');
}

function toTable(title: string, groups: Skipped[]) {
  if (groups.length === 0) return [];
  return [
    `## ${title}`,
    '',
    '| 이유 | 경로 | 개수 | 예 |',
    '| --- | --- | --- | --- |',
    ...groups.map(
      ({ reason, path, count, examples }) =>
        `| ${reason} | \`${path}\` | ${count} | ${examples.join(', ').replaceAll('|', '\\|')} |`,
    ),
    '',
  ];
}

export function toMarkdown(report: Report) {
  const { findings, resolved, stats, routes, skipped, missed } = report;
  const newCount = findings.filter(isConfirmedNew).length;
  const flakyCount = findings.filter(({ reproduced }) => reproduced === false).length;
  const sum = (groups: Skipped[]) => groups.reduce((total, { count }) => total + count, 0);
  const skippedCount = sum(skipped);
  const missedCount = sum(missed);
  const lines = [
    `# 화면 탐색 보고서 (${report.startedAt.slice(0, 10)})`,
    '',
    `- 문제 ${findings.length}건 (새로 나온 것 ${newCount}건, 재현 안 됨 ${flakyCount}건, 사라진 것 ${resolved.length}건)`,
    `- 화면 ${stats.screens}개, 동작 ${stats.actions}번, ${Math.round((stats.seconds ?? 0) / 60)}분`,
    report.live
      ? `- 대상 ${report.live.url} (페이지·API 요청 ${report.live.requests}번, 이미지·JS 등 파일 ${report.live.files}개)`
      : `- 커밋 ${report.commit ?? '알 수 없음'}`,
    ...(missedCount > 0
      ? [`- ⚠️ **누르지 못한 버튼 ${missedCount}개**: 확인되지 않은 버튼입니다 (아래 목록 참고)`]
      : []),
    ...(skippedCount > 0 ? [`- 횟수 한도로 건너뛴 것 ${skippedCount}개 (아래 목록 참고)`] : []),
    ...(report.complete
      ? []
      : [
          `- ⚠️ **일부만 탐색함**: ${report.stopReason ?? '--only로 범위를 좁힘'} (남은 동작 ${stats.remaining}개)`,
        ]),
    '',
  ];
  for (const finding of findings) {
    lines.push(
      `## [${toBadge(finding)}] ${finding.title}: ${finding.message.split('\n')[0]?.slice(0, 120)}`,
      '',
      `- ID: \`${finding.id}\` (처음 발견 ${finding.firstSeenAt.slice(0, 10)}, 이번에 ${finding.occurrences}번)`,
      `- 화면: \`${finding.path}\` (${finding.persona}), 영향받는 경로: ${finding.affectedPaths.map((path) => `\`${path}\``).join(', ')}`,
      ...(findSource(finding.stack) ? [`- 코드: \`${findSource(finding.stack)}\``] : []),
      '',
      '재현 순서',
      '',
      ...finding.steps.map((step, index) => `${index + 1}. ${step}`),
      '',
      ...(finding.stack
        ? ['```', finding.stack.split('\n').slice(0, 8).join('\n'), '```', '']
        : []),
      ...(finding.screenshot ? [`![화면](${finding.screenshot})`, ''] : []),
    );
  }
  if (resolved.length > 0) {
    lines.push(
      '## 이번에 나오지 않은 문제',
      '',
      ...resolved.map(
        ({ id, title, message }) => `- \`${id}\` ${title}: ${message.split('\n')[0]}`,
      ),
      '',
    );
  }
  lines.push(...toTable('누르지 못한 버튼', missed), ...toTable('한도 때문에 건너뛴 것', skipped));
  if (routes.notVisited.length > 0) {
    lines.push(
      '## 가 보지 못한 경로',
      '',
      ...routes.notVisited.map((pattern) => `- \`${pattern}\``),
      '',
    );
  }
  return lines.join('\n');
}
