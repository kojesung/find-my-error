import type { FindConfig } from './src/config.ts';

// https://shout-ou.tz 용 설정
export default {
  routes: [
    '/',
    '/about',
    '/admin',
    '/community',
    '/community/$feedId',
    '/community/$feedId/edit',
    '/community/new',
    '/community/recommendations',
    '/job-postings/$jobPostingId',
    '/magazines',
    '/magazines/$magazineId',
    '/materials/$materialId',
    '/mypage/verification',
    '/news',
    '/news/$newsId',
    '/projects',
    '/projects/$slug',
    '/projects/$slug/edit',
    '/projects/$slug/experiences/$cardId',
    '/projects/$slug/intro',
    '/projects/$slug/materials',
    '/projects/new',
    '/signup',
    '/users/$handle',
  ],
  app: {
    build: 'npm run predev',
    dist: 'dist',
    routesDir: 'src/routes',
    mocked: true,
    envFile: '.env.example',
    env: {
      // 실제 API·PostHog·Sentry로 나가지 않게 비운다. API_ORIGIN이 비면 MSW가 응답한다.
      API_ORIGIN: '',
      POSTHOG_KEY: '',
      POSTHOG_HOST: '',
      SENTRY_DSN: '',
      // 비어 있으면 webpack이 치환하지 않아 브라우저에서 `process is not defined`가 난다.
      SENTRY_RELEASE: 'find-my-error',
      SENTRY_ENVIRONMENT: 'find-my-error',
      NODE_ENV: 'development',
    },
    files: { '/mockServiceWorker.js': 'public/mockServiceWorker.js' },
  },
  apiPrefix: '/api/',
  loginPaths: ['/oauth2/'],
  // JS 에러와 API 실패로 충분히 잡히고, 문구로 찾으면 글 본문을 에러로 착각할 수 있어 비워 둔다.
  errorTexts: [],
  loadingTexts: ['불러오는 중', '확인하는 중'],
  loadingTimeout: 8_000,
  ignoreSelector: '.TanStackRouterDevtools',

  live: {
    requestLimit: 10_000,
    allow: [],
    block: [],
  },

  // 같은 화면을 역할마다 반복하지 않도록 관리자와 첫 방문자는 필요한 곳만 본다.
  personas: [
    {
      name: '로그인 사용자',
      localStorage: { 'shoutoutz:about-guide-seen': 'true' },
    },
    {
      name: '비로그인 사용자',
      live: true,
      localStorage: { 'shoutoutz:about-guide-seen': 'true' },
      sessionStorage: { 'shoutoutz:mock-logged-out': 'true' },
      exclude: ['/admin'],
    },
    {
      name: '관리자',
      localStorage: { 'shoutoutz:about-guide-seen': 'true' },
      // 목 세션은 role이 USER라, 관리자 화면을 보려고 응답의 role만 바꾼다.
      patchResponse: { path: '/api/v1/auth/session', data: { role: 'ADMIN' } },
      include: ['/admin'],
    },
    {
      name: '첫 방문자',
      live: true,
      sessionStorage: { 'shoutoutz:mock-logged-out': 'true' },
      only: '/',
    },
  ],
} satisfies FindConfig;
