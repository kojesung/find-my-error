export interface Persona {
  name: string;
  /** 배포된 사이트(--url)에서도 쓸지. 로그인 없이 볼 수 있는 역할만 true로 둔다. */
  live?: boolean;
  /** 앱이 뜨기 전에 넣어 둘 저장소 값 */
  localStorage?: Record<string, string>;
  sessionStorage?: Record<string, string>;
  /** 이 API 응답의 `data`에 값을 덮어쓴다. */
  patchResponse?: { path: string; data: Record<string, unknown> };
  /** 탐색할 범위. 앞부분이 같은 경로를 뜻한다. 비우면 전부 본다. */
  include?: string[];
  exclude?: string[];
  /** 이 경로 하나만 본다. */
  only?: string;
}

/** 내 컴퓨터에 있는 앱을 빌드해서 볼 때(--app) 쓰는 값. 경로는 모두 앱 폴더 기준이다. */
export interface AppConfig {
  build: string;
  /** 빌드 결과 폴더. index.html이 있어야 한다. */
  dist: string;
  /** TanStack Router의 파일 라우트 폴더. 있으면 `routes`에 더한다. */
  routesDir?: string;
  /** 환경변수 이름과 기본값을 읽을 파일. 비밀 값이 없는 예시 파일을 쓴다. */
  envFile?: string;
  /** 셸이나 envFile의 값보다 우선한다. 실제 서버 주소나 키를 비울 때 쓴다. */
  env?: Record<string, string>;
  /** API를 목 데이터로 응답하는 앱인지. true면 404를 앱 버그가 아니라 목 데이터 누락으로 의심한다. */
  mocked?: boolean;
  /** dist에 없지만 함께 서빙할 파일. 주소 → 파일 경로 */
  files?: Record<string, string>;
}

export interface FindConfig {
  /** 주소 패턴. `$`가 없으면 시작 주소로 쓰고, `/posts/$id`처럼 있으면 같은 종류의 페이지를 묶는 데 쓴다. */
  routes: string[];
  app?: AppConfig;
  /** 이 경로로 시작하는 응답이 400 이상이면 문제로 기록한다. */
  apiPrefix: string;
  /** 외부 로그인으로 나가는 경로. 여기로 가면 탐색을 멈추고, 배포된 사이트에서는 요청을 막는다. */
  loginPaths: string[];
  /** 정상이라 보고하지 않을 API 실패. 비로그인일 때의 401 등. 예: `GET /api/users/me* 401` */
  ignore?: string[];
  /** 앱이 에러를 JS 에러나 API 응답으로 드러내지 않고 화면에만 보여 줄 때 찾을 문구. 비워도 된다. */
  errorTexts: string[];
  /** 이 문구가 사라질 때까지 기다리고, 끝까지 남으면 문제로 기록한다. */
  loadingTexts: string[];
  /** API 응답과 로딩 문구를 기다리는 시간(ms). 넘으면 문제로 기록한다. */
  loadingTimeout: number;
  /** 누르지 않을 영역. 개발자 도구 등. */
  ignoreSelector?: string;
  /** 배포된 사이트를 볼 때만 쓰는 값 */
  live: {
    /** 페이지와 API 요청을 합한 수. 이미지와 JS·CSS 파일은 세지 않는다. */
    requestLimit: number;
    /** 기본은 GET만 보낸다. 조회용 POST처럼 보내도 되는 요청을 적는다. 예: `POST /api/search` */
    allow: string[];
    /** 화면에 꼭 필요해 GET을 허용할 외부 주소. 지도 등. 하위 주소도 포함한다. 예: `map.naver.com` */
    hosts?: string[];
    /** GET이지만 서버에 기록이 남아 막을 요청. 예: `GET /api/v1/magazines/*` */
    block: string[];
  };
  personas: Persona[];
}

/** `POST /api/v1/search`, `GET /api/v1/magazines/*` 같은 규칙에 맞는지 본다. `*`는 아무 글자나 뜻한다. */
export function matchesRule(rule: string, method: string, pathname: string) {
  const [ruleMethod, rulePath = ''] = rule.split(' ');
  const pattern = rulePath.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*');
  return ruleMethod === method && new RegExp(`^${pattern}$`).test(pathname);
}

/** `GET /api/users/me* 401`처럼 응답 코드까지 적은 규칙에 맞는지 본다. 코드가 없으면 모든 실패에 맞는다. */
export function matchesFailure(rule: string, method: string, pathname: string, status: number) {
  const ruleStatus = rule.split(' ')[2];
  return matchesRule(rule, method, pathname) && (!ruleStatus || ruleStatus === String(status));
}

export function covers({ include, exclude, only }: Persona, pathname: string) {
  if (only) return pathname === only;
  if (exclude?.some((prefix) => pathname.startsWith(prefix))) return false;
  return !include || include.some((prefix) => pathname.startsWith(prefix));
}
