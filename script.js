"use strict";

/* =========================================================
   듀오 잔소리 감지 - script.js

   딴짓 = (1) 졸음  OR  (2) 고개 숙임(폰 보기)  →  하나의 신호로 합쳐 판정
   - 졸음      : EAR(눈 뜬 정도)이 기준값 이하로 유지되면 확정   (project 방식)
   - 고개 숙임 : 눈꼬리+이마 각도 지표, baseline 대비 각도로 판정
                 (gaze-lockin 모델을 그대로 브라우저로 옮김)
   확정되면 듀오링고 이미지가 뜨고 BGM 이 반복 재생되며 점점 커진다.
   ========================================================= */

/* =========================================================
   ⚙️ 설정값 - 여기 숫자만 바꾸면 감도/연출이 조정됩니다
   ========================================================= */
const CONFIG = {
  // --- 캘리브레이션 ---
  CALIB_SECONDS: 3, // 정면 기준값을 측정하는 시간(초)

  // --- 졸음(EAR) : project 방식 ---
  DROWSY_RATIO: 0.75, // EAR 이 기준값의 이 비율 이하이면 "눈 감김"
  DROWSY_HOLD_MS: 1200, // 눈 감김이 이 시간(ms) 유지되면 졸음 확정

  // --- 고개 숙임 : gaze-lockin 모델 (도 단위) ---
  HEAD_ENTER_DEG: 13, // 기준보다 이 각도(°) 이상 숙이면 "숙임" 진입 (작을수록 민감)
  HEAD_EXIT_DEG: 9, // 이 각도(°) 이내로 들어와야 "정상"으로 복귀 (히스테리시스)
  HEAD_GRACE_MS: 1500, // 숙임이 이 시간(ms) 유지돼야 확정 (gaze의 grace_seconds)
  HEAD_RECOVER_MS: 600, // 이 시간(ms) 이하의 순간 흔들림/가림은 무시 (recover_seconds)
  HEAD_SMOOTH_FRAMES: 5, // 지표 중앙값 스무딩에 쓰는 최근 프레임 수

  // --- 연출 ---
  FINAL_AT: 3, // 누적 감지 이 횟수부터 '마지막 사진 + 자막' 을 띄움
  IMG_START_VMIN: 30, // 이미지 시작 크기 (화면 짧은 변의 %)
  IMG_MAX_VMIN: 100, // 이미지 최대 크기
  IMG_GROW_VMIN_PER_SEC: 14, // 초당 커지는 크기 (클수록 빨리 커짐)
  FINAL_MAX_VMIN: 135, // 3회차(final) 최대 크기 (더 크게)
  FINAL_GROW_VMIN_PER_SEC: 22, // 3회차(final) 커지는 속도 (더 빠르게)

  // --- 감지 횟수별 사진 (1회 / 2회 / 3회 이상) : 각각 다른 사진 ---
  DUO_IMAGES: [
    "images/듀오링고1.jpg", // 1회차
    "images/듀오링고2.jpeg", // 2회차
    "images/듀오링고3.jpeg", // 3회차 이상 (final)
  ],
  // 3회 이상일 때 사진과 함께 뜨는 자막
  FINAL_SUBTITLE: "지금 당장 듀오링고를 공부하지 않으면 듀오가 당신을 찾아갑니다.",

  BGM: "sound/bgm.mp3", // 감지 시 재생되는 BGM
};

/* =========================================================
   FaceMesh 랜드마크 인덱스
   ========================================================= */
// 졸음 EAR 계산용 (6점): [좌끝, 윗1, 윗2, 우끝, 아랫2, 아랫1]
const RIGHT_EYE_EAR = [33, 160, 158, 133, 153, 144];
const LEFT_EYE_EAR = [362, 385, 387, 263, 373, 380];

// 눈 박스(초록/빨강) 그리기용 외곽 점
const RIGHT_EYE_BOX = [33, 246, 161, 160, 159, 158, 157, 173, 133, 155, 154, 153, 145, 144, 163, 7];
const LEFT_EYE_BOX = [362, 398, 384, 385, 386, 387, 388, 466, 263, 249, 390, 373, 374, 380, 381, 382];

// 고개 숙임 지표용 (gaze-lockin 과 동일): 눈꼬리 + 이마
const EYE_OUTER_L = 33; // 왼쪽 눈 바깥 끝
const EYE_OUTER_R = 263; // 오른쪽 눈 바깥 끝
const EYE_CORNERS = [33, 133, 362, 263]; // 두 눈의 안/바깥 꼬리 4점
const FOREHEAD = 10; // 이마 위쪽(안정적인 기준점)

/* =========================================================
   전역 상태
   ========================================================= */
const App = {
  state: "consent", // consent | calibration | detection

  // 프레임마다 갱신되는 얼굴 인식 결과
  faceDetected: false,
  latestLandmarks: null,
  latestEAR: null,
  latestAngle: null, // 현재 숙인 각도(도) - 표시/튜닝용

  // 졸음 판정
  baselineEAR: null,
  drowsyThreshold: null,
  drowsyStart: null, // 눈 감김 시작 시각(ms)

  // 고개 숙임 판정 (gaze-lockin 상태 그대로)
  headBaseline: null, // 정면 지표 기준값(중앙값)
  metricHist: [], // 최근 지표들(중앙값 스무딩용)
  angleDown: false, // 각도 히스테리시스 순간 판정
  downHeld: false, // 디바운스된 최종 '숙임' 신호
  lastDownTs: null, // 마지막으로 '숙임'이 들어온 시각(ms)
  headState: "IDLE", // IDLE | SUSPECT | DOOMSCROLLING
  suspectSince: null,

  // 딴짓 통합
  distracted: false, // 현재 딴짓 확정 상태
  distractCount: 0, // 누적 감지 횟수(정상→딴짓 전환마다 +1)
};

/* =========================================================
   DOM 참조
   ========================================================= */
const cameraContainer = document.getElementById("cameraContainer");
const sourceVideo = document.getElementById("sourceVideo");
const overlay = document.getElementById("overlay");
const overlayCtx = overlay.getContext("2d");

const consentBtn = document.getElementById("consentBtn");
const consentError = document.getElementById("consentError");
const calibCountEl = document.getElementById("calibCount");

const statusBox = document.getElementById("statusBox");
const statusText = document.getElementById("statusText");
const angleText = document.getElementById("angleText");
const countValue = document.getElementById("countValue");

const duoOverlay = document.getElementById("duoOverlay");
const duoBox = document.getElementById("duoBox");
const duoImg = document.getElementById("duoImg");
const duoFallback = document.getElementById("duoFallback");
const duoFallbackText = document.getElementById("duoFallbackText");
const duoSubtitle = document.getElementById("duoSubtitle");
const audioBtn = document.getElementById("audioBtn");

const screens = {
  consent: document.getElementById("screen-consent"),
  calibration: document.getElementById("screen-calibration"),
  detection: document.getElementById("screen-detection"),
};

/* =========================================================
   유틸
   ========================================================= */
function dist(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

// 배열의 중앙값 (gaze-lockin 의 median)
function median(arr) {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

// EAR = (수직거리 합) / (2 * 수평거리). 가로4:세로3 왜곡을 픽셀로 보정
function eyeAspectRatio(lm, idx) {
  const W = overlay.width || 640;
  const H = overlay.height || 480;
  const p = idx.map((i) => ({ x: lm[i].x * W, y: lm[i].y * H }));
  const vertical = dist(p[1], p[5]) + dist(p[2], p[4]);
  const horizontal = 2 * dist(p[0], p[3]);
  return horizontal === 0 ? 0 : vertical / horizontal;
}

// 고개 숙임 지표 = (눈꼬리 평균 y - 이마 y) / (두 눈꼬리 거리)
// 고개를 숙일수록 원근으로 작아지며 0~90도까지 단조롭게 변한다.
function computeMetric(lm) {
  const interocular = dist(lm[EYE_OUTER_L], lm[EYE_OUTER_R]);
  if (interocular < 1e-6) return null;
  const eyeCy = EYE_CORNERS.reduce((s, i) => s + lm[i].y, 0) / EYE_CORNERS.length;
  const metric = (eyeCy - lm[FOREHEAD].y) / interocular;
  if (metric <= 0) return null;
  return metric;
}

// 지표 → 정면 기준 대비 숙인 각도(0도=정면 ~ 90도)
function bowAngle(metric) {
  if (App.headBaseline == null || metric == null || App.headBaseline <= 1e-6) return null;
  let ratio = metric / App.headBaseline;
  ratio = Math.max(0, Math.min(1, ratio));
  return (Math.acos(ratio) * 180) / Math.PI;
}

/* =========================================================
   화면 전환 & 카메라 배치
   ========================================================= */
function showScreen(name) {
  App.state = name;
  Object.entries(screens).forEach(([key, el]) => {
    el.classList.toggle("active", key === name);
  });
}

function placeCamera(slotId) {
  const slot = document.getElementById(slotId);
  if (slot && cameraContainer.parentElement !== slot) {
    slot.appendChild(cameraContainer);
  }
}

/* =========================================================
   화면 꺼짐 방지 (Wake Lock)
   ========================================================= */
let wakeLock = null;
async function requestWakeLock() {
  if (!("wakeLock" in navigator)) return;
  try {
    wakeLock = await navigator.wakeLock.request("screen");
    wakeLock.addEventListener("release", () => {
      wakeLock = null;
    });
  } catch (err) {
    console.warn("화면 켜짐 유지 실패:", err);
  }
}

/* =========================================================
   1단계: 캘리브레이션 (졸음 기준 + 고개 각도 기준을 동시에 측정)
   ========================================================= */
let calibStart = null;
let calibEar = []; // 졸음 기준값용 EAR 표본
let calibMetric = []; // 고개 각도 기준값용 지표 표본

function startCalibration() {
  resetCalib();
  placeCamera("calibCameraSlot");
  showScreen("calibration");
}

function resetCalib() {
  calibStart = null;
  calibEar = [];
  calibMetric = [];
  calibCountEl.textContent = String(CONFIG.CALIB_SECONDS);
}

function handleCalibration() {
  // 정면 + 얼굴이 보이고, 두 지표가 모두 유효할 때만 표본으로 사용
  const metric = App.faceDetected ? computeMetric(App.latestLandmarks) : null;

  if (App.faceDetected && App.latestEAR != null && metric != null) {
    if (calibStart === null) calibStart = performance.now();
    calibEar.push(App.latestEAR);
    calibMetric.push(metric);

    const elapsed = performance.now() - calibStart;
    const remain = Math.max(Math.ceil((CONFIG.CALIB_SECONDS * 1000 - elapsed) / 1000), 0);
    calibCountEl.textContent = String(remain);

    if (elapsed >= CONFIG.CALIB_SECONDS * 1000 && calibEar.length > 5) {
      finishCalibration();
    }
  } else if (!App.faceDetected) {
    // 얼굴이 사라지면 처음부터 다시
    resetCalib();
  }
  // 얼굴은 있는데 metric 이 잠깐 없으면(고개 숙임 등) 그 프레임만 건너뜀
}

function finishCalibration() {
  const avgEar = calibEar.reduce((a, b) => a + b, 0) / calibEar.length;
  App.baselineEAR = avgEar;
  App.drowsyThreshold = avgEar * CONFIG.DROWSY_RATIO; // 기준의 75% 이하 = 눈 감김
  App.headBaseline = median(calibMetric); // 정면 지표 기준값
  console.log(
    `[캘리브레이션] EAR기준=${avgEar.toFixed(3)} (임계=${App.drowsyThreshold.toFixed(3)}), ` +
      `고개baseline=${App.headBaseline.toFixed(3)}`
  );
  resetCalib();
  startDetection();
}

/* =========================================================
   2단계: 메인 감지
   ========================================================= */
function startDetection() {
  // 고개/졸음 상태 초기화 (누적 횟수 distractCount 는 유지)
  App.metricHist = [];
  App.angleDown = false;
  App.downHeld = false;
  App.lastDownTs = null;
  App.headState = "IDLE";
  App.suspectSince = null;
  App.drowsyStart = null;
  App.distracted = false;

  hideDuo();
  stopBgm();
  updateCount();

  placeCamera("detectCameraSlot");
  showScreen("detection");

  // iOS 대비: 카메라가 멈춰 있으면 다시 재생 (멈추면 인식 루프가 멎음)
  if (sourceVideo.srcObject) sourceVideo.play().catch(() => {});
}

// ---- 고개 숙임 갱신 (gaze-lockin 의 _update 를 그대로 옮김) ----
// 반환값: 고개 숙임이 '확정(DOOMSCROLLING)' 되었는지
function updateHead(now) {
  // 1) 스무딩 히스토리 갱신 (얼굴 없으면 비워서 옛 값이 섞이지 않게)
  if (App.faceDetected) {
    const m = computeMetric(App.latestLandmarks);
    if (m != null) {
      App.metricHist.push(m);
      if (App.metricHist.length > CONFIG.HEAD_SMOOTH_FRAMES) App.metricHist.shift();
    }
  } else {
    App.metricHist = [];
  }
  const metric = median(App.metricHist);
  App.latestAngle = bowAngle(metric);

  // 2) 프레임 신호: true(숙임) / false(정상) / null(판단 보류=현상 유지)
  let signal;
  if (!App.faceDetected) {
    signal = null; // 얼굴 잠깐 미검출 = 보류
  } else if (metric == null || App.headBaseline == null) {
    signal = null; // 지표 불안정/보정 전 = 보류
  } else {
    const angle = App.latestAngle;
    // 히스테리시스: 진입/탈출 각도를 분리해 깜빡임 방지
    if (App.angleDown) App.angleDown = angle > CONFIG.HEAD_EXIT_DEG;
    else App.angleDown = angle > CONFIG.HEAD_ENTER_DEG;
    signal = App.angleDown;
  }

  // 3) 디바운스: 짧은 순간의 흔들림/가림을 무시
  if (signal === true) {
    App.lastDownTs = now;
    App.downHeld = true;
  } else if (signal === false) {
    // 숙임이 사라져도 recover 시간 동안은 유지 (순간 튐 무시)
    if (App.lastDownTs === null || now - App.lastDownTs > CONFIG.HEAD_RECOVER_MS) {
      App.downHeld = false;
    }
  }
  // signal === null 이면 현재 상태 그대로 유지

  // 4) 상태머신: IDLE → SUSPECT → DOOMSCROLLING
  if (App.headState === "IDLE") {
    if (App.downHeld) {
      App.headState = "SUSPECT";
      App.suspectSince = now;
    }
  } else if (App.headState === "SUSPECT") {
    if (!App.downHeld) resetHead();
    else if (now - App.suspectSince >= CONFIG.HEAD_GRACE_MS) App.headState = "DOOMSCROLLING";
  } else if (App.headState === "DOOMSCROLLING") {
    if (!App.downHeld) resetHead();
  }

  return App.headState === "DOOMSCROLLING";
}

function resetHead() {
  App.headState = "IDLE";
  App.suspectSince = null;
}

// ---- 메인 감지 프레임 처리 ----
function handleDetection() {
  const now = performance.now();

  // (1) 고개 숙임: 확정 여부 + 즉각 신호(downHeld)
  const headConfirmed = updateHead(now);

  // (2) 졸음: 눈 감김이 일정 시간 유지되면 확정
  const eyesClosedRaw =
    App.faceDetected &&
    App.drowsyThreshold != null &&
    App.latestEAR != null &&
    App.latestEAR <= App.drowsyThreshold;
  let drowsyConfirmed = false;
  if (eyesClosedRaw) {
    if (App.drowsyStart === null) App.drowsyStart = now;
    drowsyConfirmed = now - App.drowsyStart >= CONFIG.DROWSY_HOLD_MS;
  } else {
    App.drowsyStart = null;
  }

  // warn = 즉각적인 경고(빨간 박스), distracted = 확정된 딴짓
  const warn = eyesClosedRaw || App.downHeld;
  const distracted = headConfirmed || drowsyConfirmed;

  drawOverlay(warn);
  updateStatus(distracted, warn, headConfirmed, drowsyConfirmed);

  // 정상 → 딴짓 전환(rising edge): 횟수 +1, 듀오 등장 + BGM 시작
  if (distracted && !App.distracted) {
    App.distracted = true;
    App.distractCount += 1;
    updateCount();
    startNag();
  } else if (!distracted && App.distracted) {
    // 딴짓 → 정상: 오버레이/소리 즉시 정지
    App.distracted = false;
    stopNag();
  }
}

function updateCount() {
  countValue.textContent = String(App.distractCount);
}

function updateStatus(distracted, warn, head, drowsy) {
  if (distracted) {
    const reason = head && drowsy ? "졸음 + 고개 숙임" : head ? "고개 숙임(폰 보기)" : "졸음";
    statusText.textContent = `딴짓 중! (${reason})`;
    statusBox.className = "detect-status bad";
  } else if (warn) {
    statusText.textContent = "자세 확인 중…";
    statusBox.className = "detect-status warn";
  } else {
    statusText.textContent = "정상";
    statusBox.className = "detect-status ok";
  }
  // 튜닝용 각도 표시
  angleText.textContent = App.latestAngle != null ? `숙임 ${App.latestAngle.toFixed(0)}°` : "";
}

/* =========================================================
   오버레이 눈 박스 (초록=정상 / 빨강=경고)
   ========================================================= */
function drawOverlay(warn) {
  overlayCtx.clearRect(0, 0, overlay.width, overlay.height);
  if (!App.faceDetected || !App.latestLandmarks) return;
  const color = warn ? "#ff3b30" : "#34c759";
  drawEyeBox(App.latestLandmarks, RIGHT_EYE_BOX, color);
  drawEyeBox(App.latestLandmarks, LEFT_EYE_BOX, color);
}

function drawEyeBox(lm, idx, color) {
  let minX = 1,
    minY = 1,
    maxX = 0,
    maxY = 0;
  for (const i of idx) {
    const p = lm[i];
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  const pad = 0.012;
  minX -= pad;
  minY -= pad;
  maxX += pad;
  maxY += pad;

  const x = minX * overlay.width;
  const y = minY * overlay.height;
  const w = (maxX - minX) * overlay.width;
  const h = (maxY - minY) * overlay.height;

  overlayCtx.strokeStyle = color;
  overlayCtx.lineWidth = 3;
  overlayCtx.strokeRect(x, y, w, h);
}

/* =========================================================
   듀오 잔소리 연출 (이미지 등장 + 커지기 + BGM)
   ========================================================= */
let duoRaf = null;
let duoStartTime = 0;
let duoStartVmin = CONFIG.IMG_START_VMIN;
let duoMaxVmin = CONFIG.IMG_MAX_VMIN;
let duoGrowRate = CONFIG.IMG_GROW_VMIN_PER_SEC;

function startNag() {
  const count = App.distractCount;
  const isFinal = count >= CONFIG.FINAL_AT;
  showDuo(count, isFinal);
  startBgm();
}

function stopNag() {
  hideDuo();
  stopBgm();
}

// 감지 횟수에 맞는 사진 경로 (1회→[0], 2회→[1], 3회 이상→마지막)
function pickDuoImage(count) {
  const imgs = CONFIG.DUO_IMAGES;
  const idx = Math.min(Math.max(count, 1), imgs.length) - 1;
  return imgs[idx];
}

function showDuo(count, isFinal) {
  // 3회 이상이면 마지막 사진을 더 크게/빠르게
  duoStartVmin = CONFIG.IMG_START_VMIN;
  duoMaxVmin = isFinal ? CONFIG.FINAL_MAX_VMIN : CONFIG.IMG_MAX_VMIN;
  duoGrowRate = isFinal ? CONFIG.FINAL_GROW_VMIN_PER_SEC : CONFIG.IMG_GROW_VMIN_PER_SEC;

  // 횟수별 사진 준비 (파일이 없으면 onerror 에서 안내 박스로 대체)
  duoImg.hidden = false;
  duoFallback.hidden = true;
  duoImg.src = pickDuoImage(count);

  // 3회 이상이면 자막 표시
  if (isFinal) {
    duoSubtitle.textContent = CONFIG.FINAL_SUBTITLE;
    duoSubtitle.hidden = false;
  } else {
    duoSubtitle.hidden = true;
  }

  duoOverlay.classList.toggle("final", isFinal);
  duoBox.style.width = duoStartVmin + "vmin";
  duoBox.style.transform = "scale(1)";
  duoOverlay.hidden = false;

  // 커지는 애니메이션 시작
  duoStartTime = performance.now();
  cancelAnimationFrame(duoRaf);
  growDuo();
}

// requestAnimationFrame 으로 부드럽게 scale 을 키운다
function growDuo() {
  const elapsed = (performance.now() - duoStartTime) / 1000;
  const size = Math.min(duoStartVmin + elapsed * duoGrowRate, duoMaxVmin);
  const scale = size / duoStartVmin;
  duoBox.style.transform = `scale(${scale})`;
  duoRaf = requestAnimationFrame(growDuo);
}

function hideDuo() {
  cancelAnimationFrame(duoRaf);
  duoRaf = null;
  duoOverlay.hidden = true;
  duoOverlay.classList.remove("final");
  duoBox.style.transform = "scale(1)";
  duoSubtitle.hidden = true;
  audioBtn.hidden = true;
}

// 이미지 파일이 없을 때: 안내 박스로 대체 (앱이 죽지 않게)
function onDuoImgError() {
  duoImg.hidden = true;
  duoFallback.hidden = false;
  duoFallbackText.textContent = `${duoImg.getAttribute("src")} 파일을 넣어주세요`;
}

/* =========================================================
   BGM (자동재생 잠금 해제 + 폴백 버튼)
   ========================================================= */
const bgm = new Audio();
bgm.loop = true;
bgm.preload = "auto";
let bgmSrcSet = false;

function loadBgm() {
  if (bgmSrcSet) return;
  bgm.src = CONFIG.BGM;
  bgmSrcSet = true;
  // 파일이 없어도 앱이 죽지 않게 오류만 조용히 기록
  bgm.addEventListener("error", () => {
    console.warn("BGM 파일을 불러오지 못했습니다:", CONFIG.BGM);
  });
}

// 사용자 제스처(동의 버튼) 안에서 호출 → 브라우저 자동재생 잠금 해제
function primeAudio() {
  bgm.muted = true;
  const p = bgm.play();
  if (p && p.then) {
    p.then(() => {
      bgm.pause();
      bgm.currentTime = 0;
      bgm.muted = false; // 이후 실제 재생 땐 소리 나게
    }).catch(() => {
      bgm.muted = false; // 잠금 해제 실패해도 나중에 폴백 버튼으로 처리
    });
  }
}

function startBgm() {
  bgm.muted = false;
  try {
    bgm.currentTime = 0;
  } catch (e) {}
  const p = bgm.play();
  if (p && p.then) {
    p.then(() => {
      audioBtn.hidden = true; // 정상 재생
    }).catch(() => {
      audioBtn.hidden = false; // 자동재생 차단 → 소리 켜기 버튼 노출
    });
  }
}

function stopBgm() {
  bgm.pause();
  try {
    bgm.currentTime = 0;
  } catch (e) {}
  audioBtn.hidden = true;
}

// 폴백 버튼/오버레이 클릭 시 소리 켜기
function enableAudio() {
  bgm.muted = false;
  bgm.play().catch(() => {});
  audioBtn.hidden = true;
}

/* =========================================================
   MediaPipe 콜백
   ========================================================= */
function onResults(results) {
  const lm =
    results.multiFaceLandmarks && results.multiFaceLandmarks.length > 0
      ? results.multiFaceLandmarks[0]
      : null;

  if (lm) {
    App.faceDetected = true;
    App.latestLandmarks = lm;
    const earR = eyeAspectRatio(lm, RIGHT_EYE_EAR);
    const earL = eyeAspectRatio(lm, LEFT_EYE_EAR);
    App.latestEAR = (earR + earL) / 2;
  } else {
    App.faceDetected = false;
    App.latestLandmarks = null;
    App.latestEAR = null;
  }

  if (App.state === "calibration") {
    handleCalibration();
  } else if (App.state === "detection") {
    handleDetection();
  } else {
    overlayCtx.clearRect(0, 0, overlay.width, overlay.height);
  }
}

/* =========================================================
   카메라 & 얼굴 인식 초기화
   ========================================================= */
function showCamError(msg) {
  consentError.textContent = msg;
  consentError.hidden = false;
}

async function initCamera() {
  // 1) 보안 컨텍스트 / API 확인 (https 또는 localhost 필요)
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showCamError(
      "이 환경에서는 카메라를 사용할 수 없습니다. https 주소 또는 localhost 로 접속했는지, " +
        "카카오톡 등 인앱 브라우저가 아닌 크롬/삼성인터넷/사파리에서 직접 열었는지 확인해 주세요."
    );
    return false;
  }

  // 2) 카메라 권한 요청 (사용자 탭 직후 호출 → 권한창 표시)
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: "user" },
      audio: false,
    });
  } catch (err) {
    const name = err && err.name ? err.name : String(err);
    showCamError("카메라를 시작할 수 없습니다: " + name + " (권한 허용 후 다시 눌러 주세요)");
    return false;
  }

  // 3) 영상 연결 후 재생
  sourceVideo.srcObject = stream;
  try {
    await sourceVideo.play();
  } catch (e) {
    /* autoplay/muted 속성으로 보통 자동 재생됨 */
  }

  // 4) 얼굴 인식 모듈 준비
  if (typeof FaceMesh === "undefined") {
    showCamError("얼굴 인식 모듈을 불러오지 못했습니다. 네트워크 연결을 확인한 뒤 다시 눌러 주세요.");
    return false;
  }

  const faceMesh = new FaceMesh({
    locateFile: (file) => `https://cdn.jsdelivr.net/npm/@mediapipe/face_mesh/${file}`,
  });
  faceMesh.setOptions({
    maxNumFaces: 1,
    refineLandmarks: false, // iris 불필요 (고개 숙임 지표는 눈꼬리+이마만 사용)
    minDetectionConfidence: 0.5,
    minTrackingConfidence: 0.5,
  });
  faceMesh.onResults(onResults);

  // 5) 프레임 루프 (requestAnimationFrame 으로 직접 구동)
  const pump = async () => {
    if (!sourceVideo.paused && sourceVideo.readyState >= 2) {
      try {
        await faceMesh.send({ image: sourceVideo });
      } catch (e) {
        /* 일시적 오류 무시 */
      }
    }
    requestAnimationFrame(pump);
  };
  requestAnimationFrame(pump);

  consentError.hidden = true;
  return true;
}

/* =========================================================
   동의 버튼 → 카메라 시작
   ========================================================= */
let cameraStarted = false;
async function onConsent() {
  requestWakeLock(); // 제스처 안에서 화면 켜짐 유지 요청
  loadBgm(); // BGM src 지정
  primeAudio(); // 자동재생 잠금 해제 (사용자 제스처 시점)

  if (cameraStarted) {
    startCalibration();
    return;
  }

  consentBtn.disabled = true;
  consentBtn.textContent = "카메라 준비 중…";
  consentError.hidden = true;

  // 영상 요소를 먼저 보이게 한 뒤 카메라 시작 (모바일은 숨겨진 video 재생이 막힘)
  startCalibration();
  const ok = await initCamera();

  consentBtn.disabled = false;
  consentBtn.textContent = "동의합니다 (카메라 시작)";

  if (ok) {
    cameraStarted = true;
  } else {
    showScreen("consent"); // 권한 거부/오류 시 동의 화면으로 복귀
    consentError.hidden = false;
  }
}

/* =========================================================
   초기화
   ========================================================= */
function initEvents() {
  consentBtn.addEventListener("click", onConsent);
  duoImg.addEventListener("error", onDuoImgError);
  audioBtn.addEventListener("click", enableAudio);
  duoOverlay.addEventListener("click", enableAudio); // 오버레이 아무 곳이나 탭해도 소리 켜짐

  // 카메라 해상도에 맞춰 오버레이 캔버스 크기 지정
  sourceVideo.addEventListener("loadedmetadata", () => {
    overlay.width = sourceVideo.videoWidth || 640;
    overlay.height = sourceVideo.videoHeight || 480;
  });

  // 탭이 다시 보이면 화면 켜짐 유지 재요청
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && wakeLock === null) {
      requestWakeLock();
    }
  });
}

window.addEventListener("DOMContentLoaded", () => {
  initEvents();
  showScreen("consent"); // 동의 화면부터 시작 (카메라는 동의 탭 시 시작)
});
