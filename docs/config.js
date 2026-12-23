// 매장 설정 — 보통은 비워 둬도 됩니다.
window.KIOSK_CONFIG = {
  // Google Cloud에서 만든 OAuth 클라이언트 ID. 넣어 두면 설치 페이지에서 따로 입력하지 않아도 됨.
  googleClientId: "353139930976-hlkfjse4b6lk9ro1ht58vc4eg9b5t95l.apps.googleusercontent.com",

  // 설치가 끝나면 나오는 서버(웹 앱) 주소. 넣어 두면 좌석 주소에 &api=... 를 붙이지 않아도 됨.
  apiUrl: "https://script.google.com/macros/s/AKfycbyfrsg1OXMvz6w3kRbPNabChCEC6Mt2YzXq2kGcGkfPQvIp-Vm0tVc6LgXGlWbWPo0Q/exec",
};
