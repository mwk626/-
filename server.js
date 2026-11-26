// 먹어보안 서버
// 휴대폰 화면(public/index.html) ↔ 회원/로그인(DB) ↔ OCR·알레르기 분석을 연결
//
// 실행:  npm start
// 접속:  PC → http://localhost:3000
//        휴대폰 → 터미널에 뜨는 QR 코드를 카메라로 찍기 (PC와 같은 와이파이여야 함)

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

// ----------------------------------------
// 비밀 키 준비 (.env)
// 처음 실행할 때 자동으로 만들고, 깃허브에는 올라가지 않는다(.gitignore).
// HEALTH_KEY: 알레르기 정보 암호화 키 / JWT_SECRET: 로그인 토큰 서명 키
// ----------------------------------------
const ENV_FILE = path.join(__dirname, ".env");
if (!fs.existsSync(ENV_FILE)) {
  fs.writeFileSync(
    ENV_FILE,
    `HEALTH_KEY=${crypto.randomBytes(32).toString("hex")}\nJWT_SECRET=${crypto.randomBytes(32).toString("hex")}\n`
  );
  console.log(".env 파일을 새로 만들었습니다 (암호화 키). 이 파일은 지우거나 공유하지 마세요.");
}
require("dotenv").config({ path: ENV_FILE });

const express = require("express");
const multer = require("multer");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const qrcode = require("qrcode-terminal");

const db = require("./db");
const { encrypt, decrypt } = require("./crypto_util");
const { ALIAS } = require("./allergy_analyzer");
const { analyzeImage, getWorker } = require("./ocr_test");

const PORT = process.env.PORT || 3000;
const TOKEN_EXPIRES = "7d";
const app = express();

// 업로드 사진은 디스크에 저장하지 않고 메모리에서만 분석 후 버린다 (이미지 보관 정책: 분석 후 즉시 삭제)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(null, file.mimetype.startsWith("image/"))
});

app.use(express.json({ limit: "100kb" }));
app.use(express.static(path.join(__dirname, "public")));

// ========================================
// 공통 도구
// ========================================

function parseAllergies(value) {
  if (!value) return [];
  const list = Array.isArray(value) ? value : String(value).split(",");
  return [...new Set(list.map(v => String(v).trim().slice(0, 20)).filter(Boolean))].slice(0, 20);
}

function fail(res, status, message) {
  return res.status(status).json({ error: message });
}

function makeToken(user) {
  return jwt.sign({ uid: user.id }, process.env.JWT_SECRET, { expiresIn: TOKEN_EXPIRES });
}

// 로그인한 사용자만 통과 (요청 헤더: Authorization: Bearer <토큰>)
function requireLogin(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  try {
    const { uid } = jwt.verify(token, process.env.JWT_SECRET);
    const user = db.get("SELECT id, email, nickname FROM users WHERE id = ?", [uid]);
    if (!user) return fail(res, 401, "다시 로그인해 주세요.");
    req.user = user;
    next();
  } catch (error) {
    return fail(res, 401, "다시 로그인해 주세요.");
  }
}

// 가장 최근의 동의 상태
function hasConsent(userId, type) {
  const row = db.get(
    "SELECT agreed FROM consents WHERE user_id = ? AND type = ? ORDER BY id DESC LIMIT 1",
    [userId, type]
  );
  return !!(row && row.agreed);
}

// 서버에 저장된 알레르기 (건강정보 동의한 사람만, 복호화해서)
function loadAllergies(userId) {
  const row = db.get("SELECT allergies_enc FROM user_health WHERE user_id = ?", [userId]);
  return row ? JSON.parse(decrypt(row.allergies_enc)) : [];
}

function profile(user) {
  const healthConsent = hasConsent(user.id, "HEALTH");
  return {
    email: user.email,
    nickname: user.nickname,
    healthConsent,
    // 동의했으면 서버 저장값, 아니면 null (휴대폰에만 저장)
    allergies: healthConsent ? loadAllergies(user.id) : null
  };
}

// ========================================
// 회원가입 / 로그인
// ========================================

app.post("/api/auth/signup", async (req, res) => {
  const email = String(req.body.email || "").trim().toLowerCase();
  const password = String(req.body.password || "");
  const nickname = String(req.body.nickname || "").trim().slice(0, 50);
  const agreeBasic = req.body.agreeBasic === true;
  const agreeHealth = req.body.agreeHealth === true;

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail(res, 400, "이메일 형식이 올바르지 않습니다.");
  if (password.length < 8) return fail(res, 400, "비밀번호는 8자 이상이어야 합니다.");
  if (!agreeBasic) return fail(res, 400, "필수 개인정보 수집·이용에 동의해 주세요.");
  if (db.get("SELECT id FROM users WHERE email = ?", [email])) return fail(res, 409, "이미 가입된 이메일입니다.");

  const passwordHash = await bcrypt.hash(password, 10);

  const userId = db.transaction(() => {
    const { lastId } = db.run(
      "INSERT INTO users (email, password_hash, nickname) VALUES (?, ?, ?)",
      [email, passwordHash, nickname || email.split("@")[0]]
    );
    db.run("INSERT INTO consents (user_id, type, agreed) VALUES (?, 'BASIC', 1)", [lastId]);
    db.run("INSERT INTO consents (user_id, type, agreed) VALUES (?, 'HEALTH', ?)", [lastId, agreeHealth ? 1 : 0]);
    return lastId;
  });

  const user = db.get("SELECT id, email, nickname FROM users WHERE id = ?", [userId]);
  res.status(201).json({ token: makeToken(user), user: profile(user) });
});

app.post("/api/auth/login", async (req, res) => {
  const email = String(req.body.email || "").trim().toLowerCase();
  const password = String(req.body.password || "");
  const row = db.get("SELECT id, email, nickname, password_hash FROM users WHERE email = ?", [email]);

  // 이메일이 없는지 비밀번호가 틀린지 구분해서 알려주지 않는다 (계정 존재 여부 노출 방지)
  if (!row || !(await bcrypt.compare(password, row.password_hash))) {
    return fail(res, 401, "이메일 또는 비밀번호가 올바르지 않습니다.");
  }

  const user = { id: row.id, email: row.email, nickname: row.nickname };
  res.json({ token: makeToken(user), user: profile(user) });
});

// ========================================
// 내 정보
// ========================================

app.get("/api/me", requireLogin, (req, res) => {
  res.json({ user: profile(req.user) });
});

// 알레르기 저장 (건강정보 동의한 경우만 서버에 암호화 저장)
app.put("/api/me/allergies", requireLogin, (req, res) => {
  if (!hasConsent(req.user.id, "HEALTH")) {
    return fail(res, 403, "건강정보 수집에 동의하지 않아 서버에 저장할 수 없습니다. (휴대폰에만 저장됩니다)");
  }
  const allergies = parseAllergies(req.body.allergies);
  const enc = encrypt(JSON.stringify(allergies));

  db.run(
    "INSERT INTO user_health (user_id, allergies_enc) VALUES (?, ?) " +
      "ON CONFLICT(user_id) DO UPDATE SET allergies_enc = excluded.allergies_enc",
    [req.user.id, enc]
  );
  res.json({ user: profile(req.user) });
});

// 건강정보 동의 / 철회 (철회하면 서버에 저장된 알레르기 정보를 바로 삭제)
app.put("/api/me/consent", requireLogin, (req, res) => {
  const agree = req.body.health === true;

  db.transaction(() => {
    db.run("INSERT INTO consents (user_id, type, agreed) VALUES (?, 'HEALTH', ?)", [req.user.id, agree ? 1 : 0]);
    if (agree) {
      const allergies = parseAllergies(req.body.allergies);
      db.run(
        "INSERT INTO user_health (user_id, allergies_enc) VALUES (?, ?) " +
          "ON CONFLICT(user_id) DO UPDATE SET allergies_enc = excluded.allergies_enc",
        [req.user.id, encrypt(JSON.stringify(allergies))]
      );
    } else {
      db.run("DELETE FROM user_health WHERE user_id = ?", [req.user.id]);
    }
  });

  res.json({ user: profile(req.user) });
});

// 회원 탈퇴 (회원 정보, 알레르기, 동의 이력 모두 삭제)
app.delete("/api/me", requireLogin, (req, res) => {
  db.transaction(() => {
    db.run("DELETE FROM user_health WHERE user_id = ?", [req.user.id]);
    db.run("DELETE FROM consents WHERE user_id = ?", [req.user.id]);
    db.run("DELETE FROM users WHERE id = ?", [req.user.id]);
  });
  res.json({ ok: true });
});

// ========================================
// 알레르기 / 성분표 분석
// ========================================

app.get("/api/allergies", (req, res) => {
  res.json({ allergies: Object.keys(ALIAS) });
});

app.post("/api/analyze", requireLogin, upload.single("photo"), async (req, res) => {
  if (!req.file) return fail(res, 400, "사진 파일을 올려 주세요.");

  const allergies = parseAllergies(req.body.allergies);
  if (allergies.length === 0) return fail(res, 400, "알레르기를 하나 이상 설정해 주세요.");

  try {
    const started = Date.now();
    const result = await analyzeImage(req.file.buffer, allergies);
    res.json({ allergies, ...result, elapsedMs: Date.now() - started });
  } catch (error) {
    console.error("분석 오류:", error.message);
    fail(res, 500, "사진을 분석하지 못했습니다. JPG나 PNG 사진으로 다시 시도해 주세요.");
  }
});

// ========================================
// 서버 시작
// ========================================

function getLocalAddress() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const net of list || []) {
      if (net.family === "IPv4" && !net.internal) return net.address;
    }
  }
  return "localhost";
}

db.openDb().then(() => {
  getWorker(); // OCR 엔진을 미리 켜 둬서 첫 분석도 빠르게

  app.listen(PORT, "0.0.0.0", () => {
    const url = `http://${getLocalAddress()}:${PORT}`;
    console.log("\n================================");
    console.log(" 먹어보안 서버 실행 중");
    console.log("================================");
    console.log(` PC에서 열기:     http://localhost:${PORT}`);
    console.log(` 휴대폰에서 열기: ${url}`);
    console.log(" (휴대폰은 PC와 같은 와이파이에 연결되어 있어야 합니다)\n");
    qrcode.generate(url, { small: true });
    console.log("\n 끄려면 Ctrl + C");
  });
});
