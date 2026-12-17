# 실서비스 운영 구성

TabCloud 서버는 이제 두 가지 방식으로 실행할 수 있습니다.

| 방식 | 방·영상 저장 | 서버 수 | 용도 |
| --- | --- | --- | --- |
| 기본(기존과 동일) | 서버 메모리 + OS 임시 폴더 | 1대 | 로컬 개발, Render 무료 시연 |
| 실서비스 구성 | Redis(방 상태) + S3 호환 저장소(영상) | 여러 대 | 재시작·확장이 필요한 운영 |

환경변수가 없으면 기본 방식으로 동작하므로 기존 배포(Vercel + Render)는 그대로 유지됩니다.

## 구성도

```
                      ┌────────────── 운영자 전용(127.0.0.1) ──────────────┐
                      │  Grafana :3000  ◀──  Prometheus :9090              │
                      └──────────────────────────┬─────────────────────────┘
                                                 │ /metrics (내부망)
 브라우저 ──HTTP/WS──▶ nginx :8080 ──┬──▶ app1 (INSTANCE_ID=app1) ──┐
                       (방 ID로 라우팅)  └──▶ app2 (INSTANCE_ID=app2) ──┤
                                                                    ├──▶ Redis      방 상태·참가자(토큰은 해시)
                                                                    └──▶ SeaweedFS  원본·오디오·완성 MP4 (S3 API)
```

## 빠른 시작

```sh
cp .env.example .env
# .env에서 S3_SECRET_ACCESS_KEY, GRAFANA_ADMIN_PASSWORD 등 change-me 값을 바꿉니다.
docker compose -f compose.prod.yaml up --build -d
docker compose -f compose.prod.yaml ps
```

| 주소 | 내용 |
| --- | --- |
| http://localhost:8080 | TabCloud (외부 공개 포트는 이것 하나) |
| http://localhost:8080/readyz | 저장소까지 포함한 준비 상태 |
| http://127.0.0.1:3000 | Grafana 대시보드 「TabCloud 운영 현황」 |
| http://127.0.0.1:9090 | Prometheus (수집 대상·경보 규칙) |

HTTPS로 공개할 때는 이 스택 앞에 TLS 프록시(예: [배포 가이드](DEPLOYMENT.md)의 Caddy)를 두고 `PUBLIC_ORIGIN=https://실제도메인`을 설정합니다.

## 1. 영속 저장 — 서버가 재시작돼도 방이 남습니다

`REDIS_URL`과 `S3_BUCKET`(또는 `OBJECT_STORE_DIR`)을 함께 설정하면 켜집니다.

| 저장되는 것 | 위치 | 재시작 후 |
| --- | --- | --- |
| 방, 참가자, 기여 통계, 원본 정보, 작업 결과 정보 | Redis `tabcloud:video:room:<방 ID>` (방 만료 시각에 자동 삭제) | 그대로 복구. 기존 초대 링크·참가 토큰이 계속 동작 |
| 업로드 원본·오디오·미리보기 | `rooms/<방>/sources/<원본>/` | 복구. 새 작업을 시작할 때 서버로 다시 내려받음 |
| 완성 MP4 | `rooms/<방>/jobs/<작업>/video.mp4` | 복구. 저장소에서 바로 스트리밍 |
| 처리 중이던 프레임·구간 | 각 서버의 임시 디스크 | 복구하지 않음. 작업은 "서버가 다시 시작되어 중단" 실패로 표시되고, 같은 원본으로 바로 다시 시작 가능 |

- **비밀값은 해시로만 저장합니다.** 초대·방장·참가자 토큰은 SHA-256 해시로 메모리와 Redis에 보관하며, 비교에는 상수 시간 비교를 씁니다. Redis가 유출돼도 방에 접근할 수 없습니다.
- **정상 종료(SIGTERM)** 시 진행 중 작업을 중단 상태로 기록하고, 업로드 중인 보관 파일을 마저 올린 뒤 상태를 저장하고 끝납니다(`SHUTDOWN_TIMEOUT_MS`, 기본 30초).
- **방이 만료되거나 교체되면** Redis 기록과 저장소 파일도 함께 지웁니다.
- 저장소는 S3 API만 쓰므로 AWS S3, Cloudflare R2, Backblaze B2, SeaweedFS, Garage 등 어느 것이든 `S3_ENDPOINT`만 바꿔 연결합니다. Compose 예시는 SeaweedFS(Apache-2.0)를 사용합니다. MinIO는 공식 Docker 이미지 배포가 중단되어 쓰지 않았습니다.

## 2. 수평 확장 — 서버 여러 대

영상 작업은 디코더(FFmpeg)와 프레임 구간이 한 서버의 디스크에 있어야 하므로 **방 하나는 서버 한 대가 맡습니다.** 대신 방 ID 앞에 담당 서버 이름을 붙여(`app2.Xk3…`) nginx가 그 방의 모든 요청과 WebSocket을 같은 서버로 보냅니다.

- 새 방 만들기와 정적 파일은 무작위로 분산됩니다(`random`: nginx 워커가 여러 개여도 고르게 나뉨).
- 서버를 늘리려면 `INSTANCE_ID`가 다른 서비스를 추가하고 `deploy/nginx/nginx.conf`에 `upstream`과 `map` 한 줄을 추가합니다.
- 서버마다 자기 방만 복구합니다(Redis 집합 `tabcloud:video:instance:<ID>:rooms`). 같은 `INSTANCE_ID`로 다시 켜면 이어집니다.
- 기존 프랙털·3D 데모(`/fractal`, `/animation`)는 메모리 방식 그대로이며 nginx가 app1로 고정합니다.
- `TRUST_PROXY=1`로 nginx가 넘긴 실제 접속 IP를 사용합니다. 그렇지 않으면 모든 사용자가 nginx IP 하나로 보여 IP별 방 생성 제한이 전체에 걸립니다. nginx는 `X-Forwarded-For`를 덧붙이지 않고 덮어써서 클라이언트가 위조할 수 없습니다.

## 3. 실시간 알림 — 폴링 대신 서버가 알려 줍니다

영상 모드 참여 기기는 `wss://…/api/video/rooms/<방>/events`에 연결하고, 첫 메시지로 참가 토큰을 보냅니다(URL에 토큰을 넣지 않아 로그에 남지 않음). 방에 변화가 생기면 서버가 `{"type":"changed"}`를 보내고, 기기는 즉시 상태를 다시 읽고 새 프레임을 요청합니다.

- 연결되어 있으면 안전용 폴링만 4초 간격으로 하고(기존 0.9초), 끊기면 0.9초 폴링으로 돌아가며 1초→30초 간격으로 재연결합니다.
- 10초마다 보내는 `ping`이 접속 유지(heartbeat) 역할도 합니다.
- 같은 방의 연속 변경은 100ms 단위로 묶어 한 번만 알립니다.

## 4. 모니터링

`METRICS_ENABLED=1`(또는 `METRICS_TOKEN`)이면 `/metrics`를 제공합니다. 토큰을 설정하면 `Authorization: Bearer <토큰>`이 필요합니다. Compose에서는 nginx가 `/metrics`를 외부에 막고 Prometheus가 내부망에서 수집합니다.

| 지표 | 의미 |
| --- | --- |
| `tabcloud_video_rooms`, `tabcloud_video_participants{state}` | 열린 방, 연결·참여 기기 |
| `tabcloud_video_jobs{status}`, `tabcloud_video_job_duration_seconds` | 상태별 작업 수, 완료 시간 분포 |
| `tabcloud_video_frames_accepted_total{engine}` | CPU/GPU/혼합으로 처리된 프레임 |
| `tabcloud_video_frames_rejected_total{reason}` | 서버 표본 검증에 실패한 결과(오작동·악의적 참가자 신호) |
| `tabcloud_video_frame_reassignments_total` | 이탈·시간 초과로 재배정된 프레임 |
| `tabcloud_http_request_duration_seconds{route,status}` | 경로 패턴별 응답 시간(방 ID 대신 패턴을 써서 라벨 수가 늘지 않음) |
| `tabcloud_internal_errors_total{context}` | 저장 실패, FFmpeg 실패 등 내부 오류 |
| `tabcloud_websocket_connections{channel}`, `tabcloud_process_*` | 연결 수, 메모리·CPU·이벤트 루프 지연 |

경보 규칙(`deploy/prometheus/alerts.yml`): 인스턴스 다운, 5xx 비율 5% 초과, 검증 실패 급증, 저장 오류, FFmpeg 연속 실패. 알림 채널(Alertmanager, Slack 등)은 운영 환경에 맞게 연결하세요.

`/healthz`는 프로세스 생존 확인(liveness), `/readyz`는 Redis·저장소까지 응답하는지 확인(readiness)합니다. Compose 헬스체크와 nginx 기동 순서가 `/readyz`를 기준으로 합니다. 영상 작업이 실패하면 사용자에게는 짧은 안내를, 로그에는 FFmpeg 출력 등 실제 원인을 남깁니다.

## 5. CI/CD

`.github/workflows/ci.yml`:

1. **verify** — 린트·타입 검사, 단위 테스트, 실제 Redis·S3(SeaweedFS) 통합 테스트, 빌드, Chromium E2E
2. **stack** — 운영용 이미지를 `compose.prod.yaml` 구성(서버 2대 + nginx + Redis + S3)으로 띄우고 nginx를 통해 영상 E2E 실행. 개발 PC와 컨테이너의 FFmpeg 버전 차이 같은 문제를 잡습니다.
3. **publish** — `main` 푸시이고 위 두 단계가 통과했을 때만 `ghcr.io/<owner>/tabcloud:sha-<커밋>`과 `:latest`를 GitHub Container Registry에 올립니다.
4. **deploy** — 이미지 게시 후 배포. 저장소 Settings → Secrets에 값이 있을 때만 실행됩니다.

| Secret | 동작 |
| --- | --- |
| `RENDER_DEPLOY_HOOK_URL` | Render 서비스 Settings의 Deploy Hook 주소. 테스트를 통과한 커밋만 서버에 배포 |
| `VERCEL_TOKEN`, `VERCEL_ORG_ID`, `VERCEL_PROJECT_ID` | Vercel CLI로 웹을 배포. 설정 후에는 Vercel 프로젝트의 Git 자동 배포를 끄세요(그래야 테스트 실패 시 배포되지 않음) |

`production` environment에 승인자(Required reviewers)를 지정하면 배포 전에 사람이 확인하게 할 수 있습니다. `.github/dependabot.yml`이 npm·Actions·Docker 의존성 업데이트 PR을 매주 만듭니다.

## Render 무료 배포에서 영속 저장 쓰기(선택)

Render 서비스 환경변수에 외부 Redis(예: Upstash)와 S3 호환 저장소(예: Cloudflare R2)를 넣으면 절전·재시작 뒤에도 방이 남습니다.

```
REDIS_URL=rediss://default:<비밀번호>@<호스트>:6379
S3_BUCKET=tabcloud
S3_ENDPOINT=https://<계정>.r2.cloudflarestorage.com
S3_REGION=auto
S3_ACCESS_KEY_ID=…
S3_SECRET_ACCESS_KEY=…
```

무료 한도를 넘으면 요금이 붙거나 멈출 수 있으니 각 서비스의 한도를 먼저 확인하세요. Render 무료 인스턴스는 1대이므로 `INSTANCE_ID`는 설정하지 않아도 됩니다.

## 검증 기록 (2026-12-08, macOS · Docker 29.8)

| 항목 | 결과 |
| --- | --- |
| `pnpm lint`, `pnpm test` | 통과 (21개 파일, 322개 + Redis/S3 통합 2개) |
| `compose.prod.yaml` 전체 기동 | 모든 서비스 healthy, `/readyz` → `redis+s3` |
| 방 분산 | 새 방이 app1·app2로 나뉘고, 각 방의 요청·WebSocket이 담당 서버로 감 |
| 전체 E2E (로컬 개발 서버, 실제 Chromium) | 25개 통과 |
| 영상 E2E 9개 (nginx 경유, 실제 Chromium) | 9개 통과 |
| 재시작 복구 | 작업 완료 → 담당 서버 `docker restart` → 방·원본·완료 작업 복구, MP4 바이트 동일, 복구된 원본으로 새 작업 완료 |
| Prometheus·Grafana | 두 서버 수집 `up`, 경보 규칙 5개 로드, 대시보드 프로비저닝 |

검증 중 발견해 고친 기존 문제: Docker 이미지(Alpine)의 FFmpeg 9.1이 `-thread_queue_size`를 입력 옵션으로 받지 않아 **컨테이너에서 모든 영상 작업이 구간 인코딩 단계에서 실패**했습니다. 로컬·CI는 FFmpeg 6.x라 드러나지 않았습니다. 옵션을 제거했고, CI의 stack 단계가 앞으로 같은 종류의 문제를 잡습니다.

함께 고친 문제: 빠른 참가자가 참가자별 요청 한도(초당 250회)에 걸려 `429`를 받으면 클라이언트가 이를 연결 끊김으로 처리해 연산 참여를 해제했고, 작업이 멈췄습니다. 이제 `429`는 잠시 뒤 다시 요청하라는 신호로 처리하고, 변경 알림으로 인한 새로고침은 0.5초에 한 번 이하로 묶습니다.

## 남은 한계와 다음 단계

- **서버 장애 시 방 이관 없음**: 서버 한 대가 영구히 사라지면 그 서버의 방은 다른 서버가 이어받지 않습니다(데이터는 Redis·저장소에 남음). 같은 `INSTANCE_ID`로 새 서버를 띄우면 복구됩니다.
- **전송량**: 프레임을 무손실 RGBA로 주고받는 구조는 그대로입니다. WebCodecs로 압축 영상 조각을 주고받는 것이 가장 큰 다음 개선점입니다.
- **사용자 계정·참가자 차단·DDoS 방어**는 아직 없습니다. 공개 서비스라면 앞단에 CDN·WAF를 두세요.
- Redis·저장소 백업 정책과 Kubernetes 배포(자동 확장)는 운영 환경에 맞게 추가해야 합니다.
