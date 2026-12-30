import {
  collectFirstSeen,
  findResolved,
  groupFindings,
  isConfirmedNew,
  pickCauses,
  toApiProblem,
  toFindingId,
  type Occurrence,
  type Report,
} from './report.ts';

const occurrence = (overrides: Partial<Occurrence> = {}): Occurrence => ({
  kind: 'uncaught-error',
  message: "TypeError: Cannot read properties of undefined (reading 'title')",
  stack: 'at Card (webpack://app/./src/components/Card.tsx?:20:3)',
  persona: '로그인 사용자',
  path: '/magazines/1',
  pathPattern: '/magazines/$magazineId',
  steps: ['열기', '누르기'],
  ...overrides,
});
const reportOf = (firstSeenAt: string, complete: boolean, items = [occurrence()]) =>
  ({ complete, findings: groupFindings(items, new Map(), firstSeenAt) }) as Report;

describe('문제 ID', () => {
  it('줄 번호와 메시지 속 숫자가 달라도 같은 문제로 본다', () => {
    const a = occurrence({ message: 'Error: id 1 없음' });
    const b = occurrence({ message: 'Error: id 27 없음', stack: a.stack!.replace('20:3', '99:1') });
    expect(toFindingId(a)).toBe(toFindingId(b));
  });

  it('메시지가 같아도 난 파일이 다르면 다른 문제로 본다', () => {
    const other = occurrence({ stack: 'at X (webpack://app/./src/pages/NewsPage.tsx?:1:1)' });
    expect(toFindingId(occurrence())).not.toBe(toFindingId(other));
  });
});

it('API 실패로 HTTPError와 오류 화면이 함께 나오면 API 문제만 남긴다', () => {
  const api = { kind: 'server-error', message: 'GET /api/v1/news → 500' } as const;
  expect(
    pickCauses([
      api,
      {
        kind: 'captured-error',
        message:
          'HTTPError: Request failed with status code 500 Internal Server Error: GET http://localhost:5000/api/v1/news',
      },
      { kind: 'error-screen', message: '화면을 불러오지 못했습니다.' },
    ]),
  ).toEqual([api]);
});

it('재시도 뒤에 HTTPError만 늦게 잡혀도 API 문제로 적는다', () => {
  const message =
    'HTTPError: Request failed with status code 404 Not Found: GET http://localhost:5000/api/v1/news/3';
  expect(pickCauses([{ kind: 'captured-error', message, stack: 'at ky' }])).toEqual([
    { kind: 'client-error', message: 'GET /api/v1/news/3 → 404' },
  ]);
});

it('원인을 모르는 오류 화면은 그대로 남긴다', () => {
  const screen = { kind: 'error-screen', message: '화면을 불러오지 못했습니다.' } as const;
  expect(pickCauses([screen])).toEqual([screen]);
});

it('같은 문제는 하나로 묶고 가장 짧은 재현 순서를 남긴다', () => {
  const [finding, ...rest] = groupFindings(
    [occurrence(), occurrence({ steps: ['열기'], pathPattern: '/magazines' })],
    new Map(),
    '2026-12-28T00:00:00.000Z',
  );
  expect(rest).toEqual([]);
  expect(finding).toMatchObject({
    status: 'new',
    occurrences: 2,
    steps: ['열기'],
    affectedPaths: ['/magazines/$magazineId', '/magazines'],
  });
});

describe('지난 보고서와 비교', () => {
  const full = reportOf('2026-12-01', true);
  const partial = reportOf('2026-12-20', false, []);

  it('바로 앞 보고서가 일부만 본 것이어도 예전부터 있던 문제를 신규로 보지 않는다', () => {
    const firstSeen = collectFirstSeen([full, partial]);
    expect(groupFindings([occurrence()], firstSeen, '2026-12-28')[0]).toMatchObject({
      status: 'known',
      firstSeenAt: '2026-12-01',
    });
  });

  it('사라진 문제는 마지막 전체 보고서와 비교한다', () => {
    expect(findResolved([], [full, partial], true)).toHaveLength(1);
    expect(findResolved([], [full, partial], false)).toEqual([]);
    expect(findResolved([], [partial], true)).toEqual([]);
  });
});

it('다시 했을 때 안 난 문제는 남기되 신규로 세지 않는다', () => {
  const id = toFindingId(occurrence());
  const group = (reproduced: Map<string, boolean>) =>
    groupFindings([occurrence()], new Map(), '2026-12-28', reproduced)[0]!;
  expect(isConfirmedNew(group(new Map([[id, true]])))).toBe(true);
  expect(isConfirmedNew(group(new Map([[id, false]])))).toBe(false);
  // 시간이 모자라 확인하지 못한 문제까지 숨기지는 않는다.
  expect(isConfirmedNew(group(new Map()))).toBe(true);
});

it.each([
  ['/api/users/kim', 404, true, 'missing-mock'],
  ['/api/users/undefined', 404, true, 'client-error'],
  ['/api/users/kim', 404, false, 'client-error'],
  ['/api/users/kim', 400, true, 'client-error'],
])('%s %i (목 데이터 %s) → %s', (pathname, status, mocked, kind) => {
  expect(toApiProblem('GET', pathname, status, mocked).kind).toBe(kind);
});

it('API가 실패해도 빈 화면과 끝나지 않는 로딩은 따로 남긴다', () => {
  const api = { kind: 'client-error', message: 'GET /api/users/me → 401' } as const;
  const blank = { kind: 'blank-screen', message: '화면에 아무것도 없음' } as const;
  expect(pickCauses([api, blank])).toEqual([api, blank]);
  expect(pickCauses([api, blank], false, ({ message }) => message.endsWith('401'))).toEqual([
    blank,
  ]);
  expect(pickCauses([{ kind: 'uncaught-error', message: 'TypeError: x' }, blank])).toHaveLength(1);
});
