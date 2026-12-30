import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import type { FindConfig } from './config.ts';
import { crawl } from './crawl.ts';
import { createLiveSite } from './live-site.ts';
import { buildApp, serveApp } from './local-app.ts';
import {
  collectFirstSeen,
  findResolved,
  groupFindings,
  isConfirmedNew,
  toMarkdown,
  type Report,
} from './report.ts';
import { readRoutePatterns } from './routes.ts';

const HELP = `사용법: npm run find -- (--url <주소> | --app <폴더>) [옵션]

  --url <주소>          배포된 사이트를 탐색. GET 요청만 보낸다
  --app <폴더>          내 컴퓨터의 앱을 빌드해서 탐색. 설정 파일에 app이 있어야 한다
  --config <파일>       설정 파일 (기본 find.config.ts)
  --only <경로>         이 경로로 시작하는 화면만 탐색 (예: --only /community)
  --time-limit <분>     최대 실행 시간 (기본 60)
  --request-limit <수>  --url로 볼 때 보낼 최대 요청 수 (기본은 설정 파일의 값)
  --workers <수>        동시에 띄울 브라우저 탭 수 (기본 4)
  --out <폴더>          보고서를 쌓을 폴더 (기본 reports)
  --skip-build          --app을 다시 빌드하지 않고 그대로 사용
  --headed              브라우저 창을 띄워서 실행`;

const KEPT_REPORTS = 30;
const REPORT_DIR_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}$/;

const { values } = parseArgs({
  options: {
    url: { type: 'string' },
    app: { type: 'string' },
    config: { type: 'string', default: 'find.config.ts' },
    only: { type: 'string' },
    'time-limit': { type: 'string', default: '60' },
    'request-limit': { type: 'string' },
    workers: { type: 'string', default: '4' },
    out: { type: 'string', default: 'reports' },
    'skip-build': { type: 'boolean', default: false },
    headed: { type: 'boolean', default: false },
    help: { type: 'boolean', default: false },
  },
});

const log = (message: string) => console.log(`[find] ${message}`);

function toPositive(name: string, value: string) {
  const number = Number(value);
  if (!(number > 0)) throw new Error(`--${name}에는 0보다 큰 수를 넣어야 합니다: ${value}`);
  return number;
}

function listReportDirs(outDir: string) {
  if (!existsSync(outDir)) return [];
  return readdirSync(outDir)
    .filter((name) => REPORT_DIR_PATTERN.test(name))
    .sort();
}

function readReports(outDir: string) {
  return listReportDirs(outDir)
    .map((name) => ({ name, file: path.join(outDir, name, 'report.json') }))
    .filter(({ file }) => existsSync(file))
    .map(({ name, file }) => ({ name, report: JSON.parse(readFileSync(file, 'utf8')) as Report }));
}

/** 최근 보고서만 남긴다. 사라진 문제를 비교할 마지막 전체 보고서는 오래돼도 지우지 않는다. */
function removeOldReports(outDir: string) {
  const lastComplete = readReports(outDir).findLast(({ report }) => report.complete)?.name;
  for (const name of listReportDirs(outDir).slice(0, -KEPT_REPORTS)) {
    if (name !== lastComplete) rmSync(path.join(outDir, name), { recursive: true });
  }
}

async function readConfig() {
  const file = path.resolve(values.config);
  if (!existsSync(file)) throw new Error(`설정 파일이 없습니다: ${file}`);
  const { default: config } = (await import(pathToFileURL(file).href)) as { default: FindConfig };
  if (!values['request-limit']) return config;
  const requestLimit = toPositive('request-limit', values['request-limit']);
  return { ...config, live: { ...config.live, requestLimit } };
}

function readCommit(root: string) {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return undefined;
  }
}

/** 배포된 사이트나 직접 빌드한 앱 중 하나를 탐색할 준비를 한다. */
async function openTarget(config: FindConfig) {
  if (values.url) {
    const { origin, hostname } = new URL(values.url);
    return {
      origin,
      name: hostname,
      routes: config.routes,
      live: createLiveSite(origin, config),
      close: () => undefined,
    };
  }
  if (!config.app) throw new Error(`--app을 쓰려면 ${values.config}에 app을 적어야 합니다.`);
  const root = path.resolve(values.app!);
  if (!values['skip-build']) {
    log('앱 빌드 중');
    buildApp(root, config.app);
  }
  const { routesDir } = config.app;
  const fileRoutes = routesDir ? readRoutePatterns(path.join(root, routesDir)) : [];
  const commit = readCommit(root);
  return {
    ...(await serveApp(root, config.app, config.apiPrefix)),
    name: 'local',
    routes: [...new Set([...config.routes, ...fileRoutes])],
    ...(commit ? { commit } : {}),
  };
}

async function main() {
  if (values.help || Boolean(values.url) === Boolean(values.app)) {
    console.log(HELP);
    if (!values.help) process.exitCode = 1;
    return;
  }
  const timeLimit = toPositive('time-limit', values['time-limit']);
  const workers = Math.ceil(toPositive('workers', values.workers));
  const config = await readConfig();
  const target = await openTarget(config);
  const live = 'live' in target ? target.live : undefined;
  const commit = 'commit' in target ? target.commit : undefined;

  const started = new Date();
  const outDir = path.resolve(values.out, target.name);
  const reportDir = path.join(outDir, started.toISOString().slice(0, 19).replaceAll(':', '-'));
  const previous = readReports(outDir).map(({ report }) => report);
  try {
    // 브라우저가 직접 외부로 보내는 요청은 모두 막는다. 배포된 사이트의 응답은 live-site.ts가 대신 받아 온다.
    const browser = await chromium.launch({
      headless: !values.headed,
      args: [`--host-resolver-rules=MAP * ~NOTFOUND${live ? '' : ' , EXCLUDE localhost'}`],
    });
    try {
      mkdirSync(path.join(reportDir, 'screenshots'), { recursive: true });
      log(`탐색 시작: ${values.url ?? values.app} (최대 ${timeLimit}분)`);
      const result = await crawl({
        browser,
        origin: target.origin,
        config,
        routePatterns: target.routes,
        workers,
        mocked: !live && config.app?.mocked === true,
        deadline: Date.now() + timeLimit * 60_000,
        screenshotDir: path.join(reportDir, 'screenshots'),
        onProgress: log,
        ...(live
          ? {
              installNetwork: live.install,
              shouldStop: live.isLimited,
              getSentAt: live.getSentAt,
              onRecheck: live.forget,
            }
          : {}),
        ...(values.only ? { only: values.only } : {}),
      });
      if (result.stats.screens === 0) {
        throw new Error('화면을 하나도 열지 못했습니다. 주소와 --only 경로를 확인하세요.');
      }

      const finished = new Date();
      const stopReason = live?.isLimited()
        ? `요청 한도 ${config.live.requestLimit}번에 도달. --request-limit을 늘리세요`
        : result.stats.remaining > 0
          ? `시간 제한 ${timeLimit}분에 도달. --time-limit을 늘리세요`
          : undefined;
      const complete = !values.only && !stopReason;
      const findings = groupFindings(
        result.occurrences,
        collectFirstSeen(previous),
        started.toISOString(),
        result.reproduced,
      );
      const report: Report = {
        schemaVersion: 1,
        startedAt: started.toISOString(),
        finishedAt: finished.toISOString(),
        ...(commit ? { commit } : {}),
        complete,
        ...(stopReason ? { stopReason } : {}),
        ...(live ? { live: { url: target.origin, ...live.getSummary() } } : {}),
        stats: { ...result.stats, seconds: Math.round((+finished - +started) / 1000) },
        routes: {
          visited: result.visitedRoutes,
          notVisited: target.routes.filter((route) => !result.visitedRoutes.includes(route)),
        },
        skipped: result.skipped,
        missed: result.missed,
        repeatButtons: result.repeatButtons,
        findings,
        resolved: findResolved(findings, previous, complete),
      };
      writeFileSync(path.join(reportDir, 'report.json'), JSON.stringify(report, null, 2));
      writeFileSync(path.join(reportDir, 'report.md'), toMarkdown(report));
      removeOldReports(outDir);

      const newCount = findings.filter(isConfirmedNew).length;
      const { screens, actions, seconds, remaining } = report.stats;
      log(`화면 ${screens}개, 동작 ${actions}번, ${seconds}초`);
      log(`문제 ${findings.length}건 (새로 나온 것 ${newCount}건)`);
      const missedCount = report.missed.reduce((sum, { count }) => sum + count, 0);
      if (missedCount > 0) log(`⚠️ 누르지 못한 버튼 ${missedCount}개. 보고서에서 확인하세요`);
      if (stopReason) log(`⚠️ 일부만 탐색함: ${stopReason} (남은 동작 ${remaining}개)`);
      log(`보고서: ${path.join(reportDir, 'report.md')}`);
    } finally {
      await browser.close();
      live?.close();
    }
  } finally {
    target.close();
  }
}

// 문제를 찾아도 0으로 끝난다. 1은 탐색 자체를 못 했다는 뜻이다.
main().catch((error: unknown) => {
  console.error('[find] 실패:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
