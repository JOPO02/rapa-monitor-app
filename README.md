# 라파 모니터 (RapaMonitor)

라즈베리파이 홈서버 상태를 윈도우 작업표시줄 트레이에서 보는 앱.

- 트레이 아이콘 색: 초록 정상 / 주황 경고 / 빨강 문제 / 회색 연결 끊김
- 15초마다 확인, 서비스 중지·응답 없음·백업 실패·온도·디스크·메모리 문제 시 윈도우 알림 (복구되면 다시 알림)
- 팝업: CPU·온도·메모리 30분 그래프, 백업 상태, 서비스별 열기·로그·재시작(두 번 눌러 확인), Docker
- 원격 화면: 라파 데스크톱을 앱 창으로 (트레이 더블클릭 / 팝업 '원격 화면')
- SSH 열기 (Windows Terminal 있으면 새 탭), 윈도우 시작 시 자동 실행, 자동 업데이트

## 라파 쪽: rapa-agent
`~/rapa-agent/agent.js` (systemd `rapa-agent`, 포트 7070). 의존성 없음.
토큰: `cat ~/rapa-agent/token` → 앱 설정에 붙여넣기.
ufw 가 tailscale0 의 본인 PC 만 허용하므로 바깥에서는 접근 불가.

원격 화면:
- `rapa-vnc` : wayvnc 를 127.0.0.1:5901 에만 (인증 없음, 외부 노출 X). 공식 wayvnc.service(5900, TLS)는 noVNC 1.3 과 호환 안 돼서 따로 둠.
- `rapa-novnc` : websockify :6080, `~/rapa-agent/vnc-tokens` 의 토큰이 맞아야 5901 로 연결. 토큰 = 에이전트 토큰 (토큰 바꾸면 두 파일 모두 수정).

## 배포
- main 푸시 = Windows 설치 파일 빌드 (Actions 아티팩트)
- `v*` 태그 푸시 = Release 생성 → 설치된 앱 자동 업데이트 (태그 = package.json 버전)

## 로컬 테스트 (라파)
```
env -u ELECTRON_RUN_AS_NODE xvfb-run -a npx electron . --no-sandbox --password-store=basic
```
(`--password-store=basic` 없으면 라파 데스크톱에 키링 암호 창이 뜸)
`RAPA_QA_SHOT=폴더` 를 주면 팝업 스크린샷을 찍고 종료.
