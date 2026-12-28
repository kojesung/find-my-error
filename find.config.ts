import type { FindConfig } from './src/config.ts';

// 기본 설정. 복사해서 내 서비스에 맞게 고치고 --config로 넘긴다.
export default {
  routes: ['/'],
  apiPrefix: '/api/',
  loginPaths: ['/oauth2/', '/login/oauth/'],
  errorTexts: [],
  loadingTexts: [],
  loadingTimeout: 8_000,
  live: { requestLimit: 10_000, allow: [], block: [] },
  personas: [{ name: '방문자', live: true }],
} satisfies FindConfig;
