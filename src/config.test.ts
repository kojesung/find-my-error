import { covers, matchesFailure, matchesRule } from './config.ts';

it.each([
  ['POST /api/search', 'POST', '/api/search', true],
  ['POST /api/search', 'GET', '/api/search', false],
  ['POST /api/search', 'POST', '/api/search/delete', false],
  ['GET /api/magazines/*', 'GET', '/api/magazines/3', true],
  ['GET /api/v1.0/a', 'GET', '/api/v1x0/a', false],
])('규칙 "%s"에 %s %s → %s', (rule, method, pathname, expected) => {
  expect(matchesRule(rule, method, pathname)).toBe(expected);
});

it('역할마다 정한 범위만 탐색한다', () => {
  expect(covers({ name: '관리자', include: ['/admin'] }, '/admin')).toBe(true);
  expect(covers({ name: '관리자', include: ['/admin'] }, '/news')).toBe(false);
  expect(covers({ name: '비로그인', exclude: ['/admin'] }, '/admin')).toBe(false);
  expect(covers({ name: '첫 방문자', only: '/' }, '/news')).toBe(false);
});

it('무시할 API 실패는 응답 코드까지 맞아야 한다', () => {
  const rule = 'GET /api/users/me* 401';
  expect(matchesFailure(rule, 'GET', '/api/users/me/filter', 401)).toBe(true);
  expect(matchesFailure(rule, 'GET', '/api/users/me', 500)).toBe(false);
  expect(matchesFailure('GET /api/users/me', 'GET', '/api/users/me', 500)).toBe(true);
});
