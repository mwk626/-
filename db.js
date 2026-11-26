// DB 연결 (SQLite, 설치 없이 data/app.db 파일 하나로 동작)
// 테이블 구조: db/schema.sql

const fs = require("fs");
const path = require("path");
const initSqlJs = require("sql.js");

const DATA_DIR = path.join(__dirname, "data");
const DB_FILE = path.join(DATA_DIR, "app.db");

let db = null;
let inTransaction = false;

async function openDb() {
  const SQL = await initSqlJs();
  fs.mkdirSync(DATA_DIR, { recursive: true });

  db = fs.existsSync(DB_FILE)
    ? new SQL.Database(fs.readFileSync(DB_FILE))
    : new SQL.Database();

  db.exec(fs.readFileSync(path.join(__dirname, "db", "schema.sql"), "utf-8"));
  db.exec("PRAGMA foreign_keys = ON;");
  save();
}

// 바뀐 내용을 파일에 저장
// (sql.js는 export할 때 설정이 초기화되므로 외래키 설정을 다시 켠다)
function save() {
  if (inTransaction) return;
  fs.writeFileSync(DB_FILE, Buffer.from(db.export()));
  db.exec("PRAGMA foreign_keys = ON;");
}

// SELECT 한 줄
function get(sql, params = []) {
  const stmt = db.prepare(sql);
  try {
    stmt.bind(params);
    return stmt.step() ? stmt.getAsObject() : null;
  } finally {
    stmt.free();
  }
}

// INSERT / UPDATE / DELETE
function run(sql, params = []) {
  db.run(sql, params);
  const changes = db.getRowsModified();
  const lastId = get("SELECT last_insert_rowid() AS id").id;
  save();
  return { changes, lastId };
}

// 여러 문장을 한 번에 (중간에 실패하면 전부 취소)
function transaction(fn) {
  db.exec("BEGIN");
  inTransaction = true;
  try {
    const result = fn();
    db.exec("COMMIT");
    inTransaction = false;
    save();
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    inTransaction = false;
    throw error;
  }
}

module.exports = { openDb, get, run, transaction };
