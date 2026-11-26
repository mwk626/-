-- 먹어보안 DB 스키마 (SQLite 버전)
-- 원본: db/schema.postgres.sql (팀원 설계, PostgreSQL)
-- 시연용으로 따로 설치가 필요 없는 SQLite로 옮김. 테이블 구조와 의미는 동일.

PRAGMA foreign_keys = ON;

-- 회원
CREATE TABLE IF NOT EXISTS users (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    email         VARCHAR(255) UNIQUE NOT NULL,
    password_hash VARCHAR(100) NOT NULL,   -- bcrypt 해시 저장 (비밀번호 원문은 저장하지 않음)
    nickname      VARCHAR(50),
    created_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- 건강정보(민감정보)는 따로 두고, 암호화한 문자열만 저장
-- 건강정보 수집에 동의한 회원만 행이 생긴다.
CREATE TABLE IF NOT EXISTS user_health (
    user_id       INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    allergies_enc TEXT NOT NULL            -- AES-256-GCM으로 암호화한 알레르기 목록
);

-- 동의 이력 (동의/철회할 때마다 한 줄씩 쌓임)
CREATE TABLE IF NOT EXISTS consents (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    type      VARCHAR(20) NOT NULL,        -- 'BASIC' 또는 'HEALTH'
    agreed    BOOLEAN NOT NULL,
    agreed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
