// 성분표 사진 → 구글 Vision OCR → 알레르기 분석
//
// 터미널에서 실행:
//   node ocr_test.js              (food.png 분석)
//   node ocr_test.js 라면.png      (다른 사진 분석)
//
// 다른 파일(서버)에서 사용:
//   const { analyzeImage } = require("./ocr_test");
//   const result = await analyzeImage("사진경로 또는 Buffer", ["마늘", "토마토"]);
//
// 필요한 환경변수: GOOGLE_VISION_API_KEY

const sharp = require("sharp");
const { analyzeText } = require("./allergy_analyzer");

// 서버 메모리를 아끼기 위한 설정
sharp.cache(false);
sharp.concurrency(1);

const DEFAULT_ALLERGIES = ["마늘", "토마토"];
const MAX_SIDE = 1600; // 긴 변 최대 픽셀 (성분표 글씨는 이 정도면 충분히 읽힘)

// 예전 코드와의 호환용 (이제 켜 둘 엔진이 없어서 아무 일도 하지 않음)
async function getWorker() {
  return null;
}
async function closeWorker() {}

// ========================================
// 사진 줄이기: 휴대폰 방향(EXIF) 바로잡고, 크기를 줄여 JPG로 만든다
// ========================================

async function prepareImage(image) {
  return sharp(image, { limitInputPixels: 100000000 })
    .rotate()
    .resize({ width: MAX_SIDE, height: MAX_SIDE, fit: "inside", withoutEnlargement: true })
    .removeAlpha()
    .jpeg({ quality: 85 })
    .toBuffer();
}

// ========================================
// 구글 Vision OCR 호출
// ========================================

async function callVision(imageBuffer) {
  const key = process.env.GOOGLE_VISION_API_KEY;
  if (!key) throw new Error("GOOGLE_VISION_API_KEY 환경변수가 없어요");

  const res = await fetch("https://vision.googleapis.com/v1/images:annotate?key=" + key, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal: AbortSignal.timeout(30000),
    body: JSON.stringify({
      requests: [
        {
          image: { content: imageBuffer.toString("base64") },
          features: [{ type: "DOCUMENT_TEXT_DETECTION" }],
          imageContext: { languageHints: ["ko", "en"] }
        }
      ]
    })
  });

  if (!res.ok) {
    const msg = await res.text();
    throw new Error("Vision API 오류 " + res.status + ": " + msg.slice(0, 500));
  }

  const data = await res.json();
  const result = data.responses && data.responses[0];
  if (!result) throw new Error("Vision API 응답이 비어 있어요");
  if (result.error) throw new Error("Vision API 응답 오류: " + JSON.stringify(result.error));

  return result.fullTextAnnotation || null;
}

// ========================================
// 사진 → OCR 글자 + 신뢰도(0~100)
// ========================================

async function readImage(image) {
  const prepared = await prepareImage(image);
  const annotation = await callVision(prepared);

  if (!annotation || !annotation.text) return { text: "", confidence: 0 };

  const confidences = [];
  for (const page of annotation.pages || []) {
    for (const block of page.blocks || []) {
      if (typeof block.confidence === "number") confidences.push(block.confidence);
    }
  }
  const avg = confidences.length ? confidences.reduce((a, b) => a + b, 0) / confidences.length : 0;

  return { text: annotation.text.trim(), confidence: Math.round(avg * 100) };
}

// ========================================
// 사진 한 장 분석
// 반환: { ocrText, confidence, status, statusText, directMatches, facilityMatches }
// ========================================

// 성분표라면 보통 들어 있는 단어. 하나도 없으면 성분표를 제대로 못 읽은 것으로 본다.
const LABEL_WORDS = ["원재료", "원료", "알레르기", "알러지", "함유", "제조", "성분", "혼입"];
const MIN_CONFIDENCE = 55;

async function analyzeImage(image, allergies = DEFAULT_ALLERGIES) {
  const { text: ocrText, confidence } = await readImage(image);
  const result = analyzeText(ocrText, allergies);

  // 알레르기를 못 찾았더라도, 글씨를 제대로 못 읽었으면 "안전"이라고 하지 않는다.
  // (못 읽어서 못 찾은 것일 수 있으므로 다시 찍도록 안내)
  const compact = ocrText.replace(/\s+/g, "");
  const looksLikeLabel = LABEL_WORDS.some(word => compact.includes(word));
  if (result.status === "none" && (confidence < MIN_CONFIDENCE || !looksLikeLabel)) {
    result.status = "retry";
    result.statusText = "성분표 글씨를 충분히 읽지 못했습니다. 원재료·알레르기 표시 부분을 가까이, 밝은 곳에서 다시 찍어 주세요.";
  }

  return { ocrText, confidence, ...result };
}

// ========================================
// 결과 출력
// ========================================

function printResult(result, allergies) {
  console.log("\n================================");
  console.log("           OCR 결과");
  console.log("================================\n");
  console.log(result.ocrText);

  console.log("\n================================");
  console.log("      최종 알레르기 분석 결과");
  console.log("================================");

  for (const allergy of allergies) {
    console.log(`\n[${allergy}]`);

    if (result.directMatches.includes(allergy)) {
      console.log(`🔴 위험: 원재료에 ${allergy} 성분이 들어 있습니다.`);
    } else if (result.facilityMatches.includes(allergy)) {
      console.log(`🟡 주의: ${allergy} 사용 제품과 같은 제조시설에서 제조됩니다.`);
    } else {
      console.log(`✅ OCR 결과에서 ${allergy} 성분이 확인되지 않았습니다.`);
    }
  }

  console.log(`\nOCR 신뢰도: ${result.confidence}점`);
  console.log(`종합 판정: ${result.status}`);
  console.log(result.statusText);
}

// ========================================
// 프로그램 실행
// ========================================

if (require.main === module) {
  require("dotenv").config();
  const imagePath = process.argv[2] || "./food.png";

  console.log(`OCR 시작... (${imagePath})`);

  analyzeImage(imagePath, DEFAULT_ALLERGIES)
    .then(result => {
      printResult(result, DEFAULT_ALLERGIES);
      console.log("\n================================");
      console.log("OCR + 알레르기 분석 완료");
      console.log("================================");
    })
    .catch(error => {
      console.error("분석 중 오류가 발생했습니다:", error.message);
      process.exitCode = 1;
    })
    .finally(closeWorker);
}

module.exports = { analyzeImage, readImage, closeWorker, getWorker };
