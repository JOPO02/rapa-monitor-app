# 라파 모니터 (RapaMonitor)

라즈베리파이 홈서버 상태를 윈도우 작업표시줄 트레이에서 보는 앱.

- 트레이 아이콘 색: 초록 정상 / 주황 경고 / 빨강 문제 / 회색 연결 끊김
- 15초마다 확인, 서비스 중지·응답 없음·백업 실패·온도·디스크·메모리 문제 시 윈도우 알림 (복구되면 다시 알림)
- 팝업: CPU·온도·메모리 30분 그래프, 백업 상태, 서비스별 열기·로그·재시작(두 번 눌러 확인), Docker
- SSH 열기 (Windows Terminal 있으면 새 탭), 윈도우 시작 시 자동 실행, 자동 업데이트

## 라파 쪽: rapa-agent
`~/rapa-agent/agent.js` (systemd `rapa-agent`, 포트 7070). 의존성 없음.
토큰: `cat ~/rapa-agent/token` → 앱 설정에 붙여넣기.
ufw 가 tailscale0 의 본인 PC 만 허용하므로 바깥에서는 접근 불가.

## 배포
- main 푸시 = Windows 설치 파일 빌드 (Actions 아티팩트)
- `v*` 태그 푸시 = Release 생성 → 설치된 앱 자동 업데이트 (태그 = package.json 버전)

## 로컬 테스트 (라파)
```
env -u ELECTRON_RUN_AS_NODE xvfb-run -a npx electron . --no-sandbox
```
`RAPA_QA_SHOT=폴더` 를 주면 팝업 스크린샷을 찍고 종료.
