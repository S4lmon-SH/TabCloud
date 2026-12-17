# 실행과 배포

## 로컬 프로덕션 실행

Node.js 24 LTS 및 pnpm 9.15.9를 사용합니다. 실제 검증한 의존성 조합은 lockfile에 고정됩니다. React 19, Vite 6.4.4, Fastify 5, Zod 3, TypeScript 5, Vitest 3 조합을 채택했으며 메이저 버전 일괄 최신화보다 현재 빌드·테스트 호환성을 기준으로 삼았습니다.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm start
```

정적 웹·API·WebSocket을 한 Fastify 프로세스가 제공합니다. `/healthz`는 `{"status":"ok"}`를 반환합니다. `pnpm start`는 루트 `.env`를 읽으며, 파일이 없으면 기본값으로 실행합니다. 개발용 `pnpm dev`는 API와 Vite를 함께 시작하고 Vite가 같은 경로를 API 포트로 프록시합니다.

Docker 배포는 Alpine의 FFmpeg 패키지를 설치하고 `FFMPEG_PATH=/usr/bin/ffmpeg`로 사용합니다. Linux에서 직접 실행할 때도 배포판 FFmpeg를 설치하고 이 경로를 지정하세요. CI는 Ubuntu 패키지로 모든 포맷 테스트를 실행합니다. `ffmpeg-static`의 Linux 번들에서 일반 TS 영상 처리가 중단되는 문제가 확인되어, Windows 기본 실행에만 해당 번들을 사용합니다. 플랫폼별 번들 버전 차이는 [의존성 저장소의 보고](https://github.com/eugeneware/ffmpeg-static/issues/151)에서도 확인할 수 있습니다.

서버의 OS 임시 디렉터리에 쓰기 권한과 최소 4.5 GiB 여유 공간이 필요합니다. 업로드 영상 작업은 한 번에 하나이며, 원본 준비와 다른 영상 처리도 겹치지 않습니다. 최대 24프레임씩 처리·인코딩한 뒤 원시 프레임을 삭제합니다. 완성 MP4와 작은 미리보기도 저장 예산을 차지합니다. 기본 구성에서는 방 상태가 인메모리이고 영상 파일도 임시 보관입니다. Redis와 S3 호환 저장소를 연결하면 방과 영상이 재시작 후에도 남고 서버를 여러 대로 늘릴 수 있습니다([실서비스 운영 구성](PRODUCTION.md)). 자세한 처리 범위는 [영상 가이드](VIDEO.md)에 있습니다.

## Vercel + Render

Vercel은 React 정적 화면을 제공하고, Render의 단일 Docker 인스턴스가 방·작업·FFmpeg를 관리합니다. 웹의 `VITE_API_ORIGIN`은 서버 주소이고 서버의 `PUBLIC_ORIGIN`은 허용할 웹 주소입니다. 둘 다 경로·끝 슬래시 없는 정확한 HTTPS origin을 사용합니다. 초대 링크는 웹 주소를 유지합니다.

현재 구현의 방 상태는 프로세스 메모리에, 영상 프레임은 해당 인스턴스의 임시 디스크에 있습니다. Vercel은 WebSocket과 컨테이너를 지원하지만, 여러 요청이나 참가자가 동일 인스턴스로 연결되는 것을 보장하지 않습니다. 따라서 이 서버를 그대로 Vercel Functions에 옮기지 않습니다. 참고: [Vercel 상태 관리](https://vercel.com/docs/functions/websockets#manage-persistent-state), [컨테이너 런타임](https://vercel.com/docs/functions/runtimes/container).

1. [Render Blueprint 배포](https://dashboard.render.com/select-repo?type=blueprint&repo=https%3A%2F%2Fgithub.com%2FS4lmon-SH%2FTabCloud)를 열고 로그인한 후 저장소의 `render.yaml`을 사용합니다. `tabcloud-api` 웹 서비스 1개, Docker, Singapore, **Free** 설정입니다. 결제 수단·유료 업그레이드가 필요한 화면이면 먼저 중단하고 비용을 확인하세요.
2. Blueprint의 `PUBLIC_ORIGIN` 기본값은 이 프로젝트의 Vercel 도메인 `https://tabcloud-silk.vercel.app`입니다. 다른 Vercel 프로젝트에서는 실제 도메인으로 바꿉니다. 미리보기 배포까지 허용하려면 그 주소를 쉼표로 추가합니다. `*.vercel.app` 같은 와일드카드는 사용하지 않습니다.
3. 서버 배포 완료 후 `https://실제서버.onrender.com/healthz`의 `{"status":"ok"}`를 확인합니다. Render가 배정한 실제 URL을 사용하며 `tabcloud-api.onrender.com`이라고 추측하지 않습니다.
4. Vercel 프로젝트를 저장소 루트에 연결하고 Production 환경변수 `VITE_API_ORIGIN=https://실제서버.onrender.com`을 설정합니다. `vercel.json`에 Vite, pnpm 설치, 웹 빌드, 출력 경로 `apps/web/dist`, 방 URL 새로고침 rewrite가 정의돼 있습니다.
5. Vercel CLI로 `pnpm dlx vercel@63.1.2 --prod`를 실행하거나 대시보드에서 배포합니다. 배포 빌드는 서버 주소와 `/healthz`를 먼저 검증합니다. 서버 미연결 상태를 배포 성공으로 처리하지 않습니다.
6. Vercel 주소에서 방 생성→다른 브라우저 초대→연산 참여→미리보기 렌더→MP4 재생을 확인합니다. 프랙털의 WebSocket도 `wss://실제서버/ws`로 연결합니다. 한 대의 Render 서버만 실행하며 수평 확장은 지원하지 않습니다.

CLI로 프로젝트 환경변수를 설정할 때는 `pnpm dlx vercel@63.1.2 env add VITE_API_ORIGIN production`의 입력란에 서버 origin을 넣습니다. 주소 변경은 웹 재빌드가 필요합니다. 로컬에서 분리 배포를 점검할 때도 루트 `.env`의 `VITE_API_ORIGIN`을 사용할 수 있으며, 값을 없애면 기존 동일 출처 실행을 유지합니다.

Render Free는 시연용입니다. 15분간 유입 트래픽이 없으면 절전되며 다음 접속에 약 1분이 걸릴 수 있습니다. 재시작·재배포·절전 시 방과 결과가 사라지고, 무료 서비스는 예고 없이 재시작될 수도 있습니다. 이 경우 새 방을 만드세요. 무료 한도와 결제 수단 유무에 따라 초과 사용 시 정지 또는 추가 요금이 적용됩니다. 자세한 제한은 [Render 공식 문서](https://render.com/docs/free)를 확인하세요. 운영용 상시 가동·무중단·영속 저장을 보장하는 구성은 아닙니다.

Render 자동 재배포는 진행 중인 방을 끊지 않도록 꺼 두었습니다. 변경 반영 시 대시보드에서 수동 배포합니다. Vercel과 Render 계정의 인증정보는 소스나 환경 예시에 넣지 않습니다. `.vercel/`, `.env.local`은 Git과 Docker 빌드 컨텍스트에서 제외됩니다.

현재 연결한 주소는 웹 `https://tabcloud-silk.vercel.app`, 서버 `https://tabcloud-api.onrender.com`입니다. Vercel 프로젝트는 GitHub 저장소와 연결되어 `main` 푸시 시 웹을 다시 배포합니다. `.vercelignore`는 CLI 업로드에서도 환경 파일·QA·빌드 산출물을 제외합니다. 별도 서버에 처음 접속할 때는 브라우저가 `/healthz`를 최대 90초 기다린 뒤 방 생성/최초 참여 POST를 한 번 전송합니다. 대기 중 페이지를 떠나면 요청을 취소합니다.

## Docker / Compose

Docker Desktop에서는 Linux 컨테이너 엔진을 켜세요. Compose 2.24 이상을 사용합니다.

```sh
docker compose config --quiet
docker compose up --build -d
docker compose ps
docker compose logs -f tabcloud
```

`http://localhost:3001`로 접속합니다. 포트 변경은 루트 `.env`의 `PORT=4000`처럼 설정합니다. 외부 포트만 바뀌며 컨테이너 내부 포트는 3001로 유지됩니다. `.env`의 `PUBLIC_ORIGIN`을 실제 접속 origin과 일치시키세요. 여러 origin은 쉼표로 구분하며 경로나 끝의 `/`를 붙이지 않습니다. 다른 운영 제한도 `.env.example`에서 복사해 조절합니다.

```sh
docker compose down
```

볼륨에 결과를 저장하지 않습니다. 종료·재배포·재시작은 진행 중인 방과 결과를 없애므로 완료 이미지를 먼저 다운로드하세요. 컨테이너는 일반 `node` 사용자로 실행합니다. 기본 Compose 제한은 메모리 768MiB, CPU 2개이며 실제 서버 사양과 사용량에 맞춰 조정합니다. 서버가 고비용 전체 픽셀을 계산하는 구조는 아닙니다.

## HTTPS/WSS — 호스트 Caddy 예시

다음은 이미 보유한 도메인과 서버에서 운영자가 직접 실행할 예시입니다. 공개 도메인·클라우드 VM·유료 API는 프로젝트에서 생성하지 않습니다. 도메인 및 서버 비용은 공급자 요금에 따라 발생할 수 있습니다.

1. 도메인의 DNS를 서버에 연결합니다.
2. 외부에는 80/443만 공개하고 앱은 loopback에 바인딩합니다.
3. 실제 도메인으로 `PUBLIC_ORIGIN`을 설정하고 HTTPS 리버스 프록시를 사용합니다.

```sh
docker build -t tabcloud:mvp .
docker run -d --name tabcloud --restart unless-stopped --init \
  -p 127.0.0.1:3001:3001 --memory=768m --cpus=2 \
  -e PUBLIC_ORIGIN=https://tabcloud.example.com \
  tabcloud:mvp
```

위 명령은 POSIX shell 문법입니다. PowerShell에서는 한 줄로 실행하거나 줄 끝을 PowerShell의 줄 연속 문법으로 바꾸세요.

호스트에서 실행하는 Caddy의 `Caddyfile`:

```caddyfile
tabcloud.example.com {
    encode zstd gzip
    reverse_proxy 127.0.0.1:3001
    header Strict-Transport-Security "max-age=31536000"
}
```

Caddy가 HTTPS와 WebSocket upgrade를 처리합니다([공식 reverse_proxy 문서](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy)). 브라우저는 페이지가 HTTPS이면 자동으로 `wss://같은호스트/ws`를 사용합니다. 앱의 출처 검사에서는 요청 Host 또는 명시된 `PUBLIC_ORIGIN`만 허용합니다. 백엔드 포트를 외부에 직접 열지 말고 프록시 자체의 연결·IP별 요청 제한을 구성하세요. 앱은 기본적으로 전달된 IP 헤더를 신뢰하지 않습니다.

## 환경변수와 유지관리

전체 예시는 루트 `.env.example`, 실제 기본값과 검사 로직은 `apps/server/src/config.ts`에 있습니다. 타이머는 유효한 Node 타이머 범위 안이어야 하고 참가자 기록은 256명을 넘을 수 없습니다. `MAX_RETRIES=0`은 재시도를 끕니다. `STATIC_DIR`로 정적 웹 빌드 경로를 별도로 지정할 수 있습니다.

- 방 수명·빈 방 정리: `ROOM_TTL_MS`, `IDLE_ROOM_TTL_MS`
- 계산/연결 수명: `HEARTBEAT_TIMEOUT_MS`, `LEASE_MS`, `MAX_ATTEMPT_MS`, `MAX_JOB_MS`, `SWEEP_INTERVAL_MS`
- 참여자/접속 수: `MAX_ROOMS`, `MAX_PARTICIPANTS`, `MAX_PARTICIPANT_HISTORY`, `MAX_CONNECTIONS`
- 크기/속도 예산: `MAX_JOB_BYTES`, `MAX_TOTAL_RESULT_BYTES`, `MAX_BUFFERED_BYTES`, `MAX_MESSAGES_PER_SECOND`, `ROOM_CREATES_PER_MINUTE`

256명 프로토콜 한도는 작은 서버가 그 규모를 충분히 지원한다는 성능 보장이 아닙니다. 기본 24명 범위에서 계측하고 조정하세요. 결과 broadcast는 참여자 수와 이미지 크기에 따라 트래픽이 증가합니다. 저장 예산은 결과 데이터 중심의 예약치여서 프로세스 RSS는 그보다 클 수 있습니다.

GitHub Actions는 설치→정적 검사→단위/통합→빌드→Chromium E2E→Docker 빌드로 구성되어 있습니다. 저장소를 GitHub에 올린 후 실제 원격 실행 결과를 확인해야 합니다. 의존성 업데이트 시 lockfile과 전체 검증을 함께 갱신하세요.

## 문제 해결

- `docker ... pipe/dockerDesktopLinuxEngine` 연결 실패: Docker Desktop의 Linux 엔진을 시작합니다.
- `EADDRINUSE`: 기존 프로세스를 확인하거나 `PORT`를 바꿉니다. Vite 개발 포트 기본값은 5173입니다.
- 방 생성/WS 출처 거절: 프록시 Host 보존과 정확한 `PUBLIC_ORIGIN`을 확인합니다.
- 다른 기기에서 초대 링크 접속 실패: `localhost`를 공유하지 말고 LAN IP/실제 HTTPS 도메인으로 방을 만듭니다.
- 기존 링크에 만료/재시작 안내: 인메모리 데이터가 사라진 정상 제한입니다. 새 방을 만듭니다.
- lease가 반복 만료: 탭을 전면에 두고 타일 크기·반복 횟수를 줄입니다. 장시간 모든 픽셀이 집합 내부에 있는 확대 영역은 특히 계산량이 큽니다.
- 완성된 이미지는 보이지만 비교 비율이 없음: 현재 페이지에서 작업 시작을 측정하지 않았거나 재연결되었습니다. 새 작업으로 다시 비교합니다.
