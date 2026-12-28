import { createBuildEnv } from './local-app.ts';

it('설정한 env가 셸과 예시 파일의 값보다 우선한다', () => {
  const shell = { API_ORIGIN: 'https://api.example.com', PATH: '/usr/bin' };
  expect(createBuildEnv(shell, 'API_ORIGIN=\nCOHORT=8\n', { API_ORIGIN: '' })).toEqual({
    API_ORIGIN: '',
    COHORT: '8',
    PATH: '/usr/bin',
  });
});
