# find-my-error

모든 버튼을 눌러 보고, 사용자보다 먼저 에러를 찾습니다.

화면에서 누를 수 있는 것을 찾아 너비 우선(BFS)으로 하나씩 눌러 보고, 에러를 재현 순서와 함께 보고서로 남깁니다. 테스트 코드를 쓸 필요가 없고 AI도 쓰지 않습니다.

## 시작하기

Node 24 이상이 필요합니다.

```bash
npm install
npx playwright install chromium
npm run find -- --url https://example.com
```

결과는 `reports/<사이트>/<시각>/report.md`에 나옵니다. 다른 도구와 연동할 때는 `report.json`을 쓰세요. 같은 에러는 날이 바뀌어도 `id`가 같습니다.

## 찾는 것

- 처리되지 않은 JS 에러, Sentry로 보낸 에러, 콘솔 에러
- 버튼을 누른 뒤 실패한 API (4xx, 5xx)
- 제한 시간(`loadingTimeout`, 예시 설정은 8초) 안에 끝나지 않는 API
- 빈 화면, 멈춘 화면, 끝나지 않는 로딩

찾은 문제는 처음부터 한 번 더 해 보고, 다시 나지 않으면 "재현 안 됨"으로 표시합니다. 비슷한 화면이나 버튼은 일부만 누르고, 건너뛴 것은 보고서에 적습니다.

에러 없이 결과만 틀린 문제는 찾지 못합니다.

## 서버에 남는 것

`--url`로 볼 때는 **GET 요청만 보냅니다.** 글 등록 같은 저장 요청, 로그인, 외부 분석 도구는 브라우저에서 나가기 전에 막습니다. GET만으로도 조회수나 검색 기록은 남을 수 있으니 필요하면 설정의 `live.block`에 적으세요. 지도처럼 화면에 꼭 필요한 외부 서비스는 `live.hosts`에 적으면 받아 옵니다.

직접 운영하거나 허락받은 사이트에만 사용하세요.

## 설정

`find.config.ts`를 복사해 고치고 `--config`로 넘깁니다. 각 값의 뜻은 `src/config.ts`에 있습니다.

```bash
npm run find -- --config shout-outz.config.ts --url https://shout-ou.tz
```

목 데이터로 도는 앱을 직접 빌드해서 볼 수도 있습니다. 실제 예시는 `shout-outz.config.ts`에 있습니다.

```bash
npm run find -- --config shout-outz.config.ts --app ../2026-shout-outz/frontend
```

나머지 옵션은 `npm run find -- --help`로 확인하세요.

## 매일 실행하기

```cron
PATH=/home/me/.nvm/versions/node/v24.20.0/bin:/usr/bin:/bin
0 4 * * * cd /home/me/find-my-error && npm run find -- --url https://example.com >> find.log 2>&1
```
