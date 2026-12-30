import type { FindConfig } from '../src/config.ts';

export default {
  routes: ['/', '/posts/$id', '/gallery', '/late', '/random', '/other'],
  app: { build: 'node -v', dist: '.' },
  apiPrefix: '/api/',
  loginPaths: [],
  ignore: ['GET /api/me 401'],
  errorTexts: [],
  loadingTexts: [],
  loadingTimeout: 1_500,
  live: { requestLimit: 500, allow: [], block: [] },
  personas: [{ name: '방문자', live: true }],
} satisfies FindConfig;
