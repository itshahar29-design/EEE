const path = require('path');

// 1. DRAYVERNI ANIQLASH (PostgreSQL yoki SQLite)
const hasPostgres = Boolean(process.env.DATABASE_URL && process.env.DATABASE_URL.trim() !== '');

let pgPool = null;
let sqliteDb = null;
let isNodeSqlite = false;

if (hasPostgres) {
  const { Pool } = require('pg');
  pgPool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.DATABASE_URL.includes('localhost') ? false : { rejectUnauthorized: false }
  });
  console.log('🐘 PostgreSQL drayveri faollashtirildi (DATABASE_URL)');
} else {
  const dbPath = path.join(__dirname, 'edumemory.db');
  try {
    const Database = require('better-sqlite3');
    sqliteDb = new Database(dbPath);
    sqliteDb.pragma('journal_mode = WAL');
    sqliteDb.pragma('foreign_keys = ON');
    console.log('📦 SQLite drayveri (better-sqlite3) faollashtirildi');
  } catch (err) {
    try {
      const { DatabaseSync } = require('node:sqlite');
      sqliteDb = new DatabaseSync(dbPath);
      sqliteDb.exec('PRAGMA journal_mode = WAL;');
      sqliteDb.exec('PRAGMA foreign_keys = ON;');
      isNodeSqlite = true;
      console.log('📦 SQLite drayveri (node:sqlite) faollashtirildi');
    } catch (innerErr) {
      console.error('❌ SQLite drayverini yuklab bo‘lmadi:', innerErr);
      throw innerErr;
    }
  }
}

/**
 * Universal SQL so'rov bajaruvchisi
 * ? belgilarini PostgreSQL uchun $1, $2, ... ga o'giradi
 */
async function queryAll(sql, params = []) {
  if (hasPostgres) {
    let pIdx = 1;
    const pgSql = sql.replace(/\?/g, () => `$${pIdx++}`);
    const res = await pgPool.query(pgSql, params);
    return res.rows;
  } else {
    const stmt = sqliteDb.prepare(sql);
    return stmt.all(...params);
  }
}

async function queryOne(sql, params = []) {
  if (hasPostgres) {
    let pIdx = 1;
    const pgSql = sql.replace(/\?/g, () => `$${pIdx++}`);
    const res = await pgPool.query(pgSql, params);
    return res.rows[0] || null;
  } else {
    const stmt = sqliteDb.prepare(sql);
    return stmt.get(...params) || null;
  }
}

async function execute(sql, params = []) {
  if (hasPostgres) {
    let pIdx = 1;
    const pgSql = sql.replace(/\?/g, () => `$${pIdx++}`);
    const res = await pgPool.query(pgSql, params);
    return { changes: res.rowCount, lastInsertRowid: res.rows[0]?.id || null };
  } else {
    const stmt = sqliteDb.prepare(sql);
    const res = stmt.run(...params);
    return { changes: res.changes, lastInsertRowid: res.lastInsertRowid };
  }
}

/**
 * 2. VAQT VA SANA BOSHQARUVI (Asia/Tashkent - UTC+5)
 */
function getTashkentTimeParts() {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Tashkent',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  });
  
  const parts = formatter.formatToParts(new Date());
  const map = {};
  parts.forEach(p => { map[p.type] = p.value; });

  const year = map.year;
  const month = map.month;
  const day = map.day;
  const hour = parseInt(map.hour, 10);
  const minute = parseInt(map.minute, 10);
  const second = parseInt(map.second, 10);
  const dateStr = `${year}-${month}-${day}`;
  const timeStr = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  
  const d = new Date(`${dateStr}T12:00:00+05:00`);
  const dayOfWeek = d.getDay(); // 0 = Yakshanba, 1..6 = Dushanba-Shanba

  return {
    year,
    month,
    day,
    hour,
    minute,
    second,
    dateStr,
    timeStr,
    dayOfWeek
  };
}

function getTodayString() {
  return getTashkentTimeParts().dateStr;
}

let systemPaused = (process.env.IS_PAUSED === 'true'); // Pauza rejimi (sukut bo'yicha faol)

function isSystemPaused() {
  return systemPaused;
}

async function setSystemPaused(val) {
  systemPaused = Boolean(val);
  const strVal = systemPaused ? 'true' : 'false';
  try {
    if (hasPostgres) {
      await pgPool.query(
        `INSERT INTO settings (key, value) VALUES ('system_paused', $1)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [strVal]
      );
    } else if (sqliteDb) {
      sqliteDb.prepare(
        `INSERT INTO settings (key, value) VALUES ('system_paused', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      ).run(strVal);
    }
  } catch (err) {
    console.error('setSystemPaused DB xatosi:', err.message);
  }
  console.log(`[PAUSE] Tizim holati o‘zgartirildi: ${systemPaused ? 'PAUZA' : 'FAOL'}`);
}

/**
 * Qat'iy vaqt rejimi (Time-Lock):
 * Davomat faqat dars vaqtida — soat 08:00 dan 18:30 gacha (Asia/Tashkent) kiritilishi va tahrirlanishi mumkin.
 * Soat 18:30 da tizim bugungi kun davomatini avtomatik "MUZLATADI" (FREEZE).
 */
function checkAttendanceWindow(targetDate = null) {
  const t = getTashkentTimeParts();
  const todayStr = t.dateStr;
  const checkDate = targetDate || todayStr;

  if (isSystemPaused()) {
    return {
      allowed: false,
      reason: '⏸️ Tizim vaqtincha to‘xtatilgan (pauza holatida). Davomat va xabarnomalar to‘xtatib turilibdi.',
      isFrozen: true,
      isPaused: true,
      serverTime: t.timeStr,
      today: todayStr
    };
  }

  if (checkDate !== todayStr) {
    return {
      allowed: false,
      reason: 'Faqat bugungi sana davomati kiritilishi mumkin. O‘tgan yoki kelajak kunlar qat’iy muzlatilgan.',
      isFrozen: true,
      serverTime: t.timeStr,
      today: todayStr
    };
  }

  // Yakshanba kuni dars bo'lmaydi
  if (t.dayOfWeek === 0) {
    return {
      allowed: false,
      reason: 'Bugun yakshanba — dam olish kuni. Davomat kiritish tizim tomonidan to‘xtatilgan.',
      isFrozen: true,
      serverTime: t.timeStr,
      today: todayStr
    };
  }

  const currentMinutes = t.hour * 60 + t.minute;
  const startMinutes = 8 * 60; // 08:00 -> 480 daqiqa
  const endMinutes = 18 * 60 + 30; // 18:30 -> 1110 daqiqa (Abetdan keyingi 2-smena darslari uchun)

  if (currentMinutes < startMinutes) {
    return {
      allowed: false,
      reason: 'Davomat kiritish vaqti hali boshlanmadi. Qabul vaqti: soat 08:00 dan 18:30 gacha.',
      isFrozen: true,
      serverTime: t.timeStr,
      today: todayStr
    };
  }

  if (currentMinutes >= endMinutes) {
    return {
      allowed: false,
      reason: 'Bugungi davomat qulflangan, tahrirlash vaqti 18:30 da yakunlangan!',
      isFrozen: true,
      serverTime: t.timeStr,
      today: todayStr
    };
  }

  return {
    allowed: true,
    reason: null,
    isFrozen: false,
    serverTime: t.timeStr,
    today: todayStr
  };
}

/**
 * Telefon raqamini normalizatsiya qilish (oxirgi 9 ta raqam: masalan, 996893228)
 */
function normalizePhone(raw) {
  if (!raw) return '';
  const digits = String(raw).replace(/\D/g, '');
  if (digits.length >= 9) {
    return digits.slice(-9);
  }
  return digits;
}

/**
 * Telefon raqamini chiroyli formatlash (+998 (99) 689-32-28)
 */
function formatPhone(raw) {
  const norm = normalizePhone(raw);
  if (norm.length === 9) {
    return `+998 (${norm.slice(0, 2)}) ${norm.slice(2, 5)}-${norm.slice(5, 7)}-${norm.slice(7, 9)}`;
  }
  return raw || '';
}

let initDbPromise = null;
async function initDatabase() {
  if (initDbPromise) return initDbPromise;
  initDbPromise = (async () => {
    if (hasPostgres) {

    await pgPool.query(`
      CREATE TABLE IF NOT EXISTS classes (
        id SERIAL PRIMARY KEY,
        name VARCHAR(100) UNIQUE NOT NULL
      );

      CREATE TABLE IF NOT EXISTS students (
        id SERIAL PRIMARY KEY,
        full_name VARCHAR(255) NOT NULL,
        class_id INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
        parent_chat_id BIGINT DEFAULT NULL,
        parent_phone VARCHAR(50),
        parent_phone_norm VARCHAR(20)
      );

      CREATE TABLE IF NOT EXISTS attendance (
        id SERIAL PRIMARY KEY,
        student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
        date VARCHAR(10) NOT NULL,
        lesson_order INTEGER NOT NULL DEFAULT 0,
        subject VARCHAR(150) DEFAULT '',
        marked_by VARCHAR(255) DEFAULT '',
        status VARCHAR(20),
        reason TEXT,
        notified INTEGER DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(student_id, date, lesson_order)
      );

      CREATE TABLE IF NOT EXISTS settings (
        key VARCHAR(100) PRIMARY KEY,
        value TEXT
      );

      CREATE TABLE IF NOT EXISTS daily_dispatches (
        id SERIAL PRIMARY KEY,
        date VARCHAR(10) UNIQUE NOT NULL,
        dispatched_at TIMESTAMPTZ NOT NULL,
        total_sent INTEGER DEFAULT 0,
        total_failed INTEGER DEFAULT 0,
        unmarked_classes TEXT,
        status VARCHAR(20) NOT NULL
      );

      -- Xodimlar (Admin va O'qituvchilar) jadvali
      CREATE TABLE IF NOT EXISTS staff (
        id SERIAL PRIMARY KEY,
        full_name VARCHAR(255) NOT NULL,
        phone VARCHAR(50),
        phone_norm VARCHAR(20) UNIQUE NOT NULL,
        role VARCHAR(30) NOT NULL, -- 'admin', 'teacher'
        class_id INTEGER REFERENCES classes(id) ON DELETE SET NULL,
        chat_id BIGINT DEFAULT NULL
      );

      -- Dars jadvali (Raspisaniya) jadvali
      CREATE TABLE IF NOT EXISTS timetable (
        id SERIAL PRIMARY KEY,
        class_id INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
        day_of_week INTEGER NOT NULL,
        lesson_order INTEGER NOT NULL,
        subject VARCHAR(150) NOT NULL,
        teacher_name VARCHAR(255),
        room VARCHAR(50),
        start_time VARCHAR(20),
        end_time VARCHAR(20),
        UNIQUE(class_id, day_of_week, lesson_order)
      );

      CREATE INDEX IF NOT EXISTS idx_pg_students_class ON students(class_id);
      CREATE INDEX IF NOT EXISTS idx_pg_students_phone_norm ON students(parent_phone_norm);
      CREATE INDEX IF NOT EXISTS idx_pg_attendance_date ON attendance(date);
      CREATE INDEX IF NOT EXISTS idx_pg_attendance_date_lesson ON attendance(date, lesson_order);
      CREATE INDEX IF NOT EXISTS idx_pg_daily_dispatches_date ON daily_dispatches(date);
      CREATE INDEX IF NOT EXISTS idx_pg_staff_phone_norm ON staff(phone_norm);
      CREATE INDEX IF NOT EXISTS idx_pg_timetable_class_day ON timetable(class_id, day_of_week);
    `);

    // PostgreSQL mavjud jadvalni lesson_order ustuniga migratsiya qilish
    const pgColCheck = await pgPool.query(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'attendance' AND column_name = 'lesson_order'`
    );
    if (pgColCheck.rows.length === 0) {
      await pgPool.query(`
        ALTER TABLE attendance ADD COLUMN IF NOT EXISTS lesson_order INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE attendance ADD COLUMN IF NOT EXISTS subject VARCHAR(150) DEFAULT '';
        ALTER TABLE attendance ADD COLUMN IF NOT EXISTS marked_by VARCHAR(255) DEFAULT '';
        ALTER TABLE attendance DROP CONSTRAINT IF EXISTS attendance_student_id_date_key;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_pg_attendance_student_date_lesson ON attendance(student_id, date, lesson_order);
      `);
      console.log('🔄 PostgreSQL attendance jadvali darslar kesimiga migratsiya qilindi');
    }
  } else {
    sqliteDb.exec(`
      CREATE TABLE IF NOT EXISTS classes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE
      );

      CREATE TABLE IF NOT EXISTS students (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        full_name TEXT NOT NULL,
        class_id INTEGER NOT NULL,
        parent_chat_id INTEGER DEFAULT NULL,
        parent_phone TEXT,
        parent_phone_norm TEXT,
        FOREIGN KEY (class_id) REFERENCES classes(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS attendance (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        student_id INTEGER NOT NULL,
        date TEXT NOT NULL,
        lesson_order INTEGER NOT NULL DEFAULT 0,
        subject TEXT DEFAULT '',
        marked_by TEXT DEFAULT '',
        status TEXT,
        reason TEXT,
        notified INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(student_id, date, lesson_order),
        FOREIGN KEY (student_id) REFERENCES students(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT
      );

      CREATE TABLE IF NOT EXISTS daily_dispatches (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        date TEXT UNIQUE NOT NULL,
        dispatched_at TEXT NOT NULL,
        total_sent INTEGER DEFAULT 0,
        total_failed INTEGER DEFAULT 0,
        unmarked_classes TEXT,
        status TEXT NOT NULL
      );

      -- Xodimlar (Admin va O'qituvchilar) jadvali
      CREATE TABLE IF NOT EXISTS staff (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        full_name TEXT NOT NULL,
        phone TEXT,
        phone_norm TEXT UNIQUE NOT NULL,
        role TEXT NOT NULL,
        class_id INTEGER DEFAULT NULL,
        chat_id INTEGER DEFAULT NULL,
        FOREIGN KEY (class_id) REFERENCES classes(id) ON DELETE SET NULL
      );

      -- Dars jadvali (Raspisaniya) jadvali
      CREATE TABLE IF NOT EXISTS timetable (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        class_id INTEGER NOT NULL,
        day_of_week INTEGER NOT NULL,
        lesson_order INTEGER NOT NULL,
        subject TEXT NOT NULL,
        teacher_name TEXT,
        room TEXT,
        start_time TEXT,
        end_time TEXT,
        UNIQUE(class_id, day_of_week, lesson_order),
        FOREIGN KEY (class_id) REFERENCES classes(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_sqlite_students_class ON students(class_id);
      CREATE INDEX IF NOT EXISTS idx_sqlite_students_phone_norm ON students(parent_phone_norm);
      CREATE INDEX IF NOT EXISTS idx_sqlite_attendance_date ON attendance(date);
      CREATE INDEX IF NOT EXISTS idx_sqlite_daily_dispatches_date ON daily_dispatches(date);
      CREATE INDEX IF NOT EXISTS idx_sqlite_staff_phone_norm ON staff(phone_norm);
      CREATE INDEX IF NOT EXISTS idx_sqlite_timetable_class_day ON timetable(class_id, day_of_week);
    `);

    // SQLite mavjud jadvalni lesson_order ustuniga xavfsiz migratsiya qilish
    const sqliteCols = sqliteDb.prepare("PRAGMA table_info(attendance)").all();
    const hasLessonOrder = sqliteCols.some(c => c.name === 'lesson_order');
    if (!hasLessonOrder) {
      sqliteDb.exec('BEGIN IMMEDIATE');
      try {
        sqliteDb.exec(`
          CREATE TABLE attendance_new (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            student_id INTEGER NOT NULL,
            date TEXT NOT NULL,
            lesson_order INTEGER NOT NULL DEFAULT 0,
            subject TEXT DEFAULT '',
            marked_by TEXT DEFAULT '',
            status TEXT,
            reason TEXT,
            notified INTEGER DEFAULT 0,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(student_id, date, lesson_order),
            FOREIGN KEY (student_id) REFERENCES students(id) ON DELETE CASCADE
          );
          INSERT INTO attendance_new (id, student_id, date, lesson_order, subject, marked_by, status, reason, notified, created_at, updated_at)
          SELECT id, student_id, date, 0, '', '', status, reason, notified, created_at, updated_at FROM attendance;
          DROP TABLE attendance;
          ALTER TABLE attendance_new RENAME TO attendance;
          CREATE INDEX IF NOT EXISTS idx_sqlite_attendance_date ON attendance(date);
          CREATE INDEX IF NOT EXISTS idx_sqlite_attendance_date_lesson ON attendance(date, lesson_order);
        `);
        sqliteDb.exec('COMMIT');
      } catch (migErr) {
        try { sqliteDb.exec('ROLLBACK'); } catch (_) {}
        throw migErr;
      }
      console.log('🔄 SQLite attendance jadvali darslar kesimiga migratsiya qilindi');
    } else {
      sqliteDb.exec('CREATE INDEX IF NOT EXISTS idx_sqlite_attendance_date_lesson ON attendance(date, lesson_order);');
    }
  }

  // Pauza holatini bazadan yuklash (agar saqlangan bo'lsa)
  const savedPause = await queryOne("SELECT value FROM settings WHERE key = 'system_paused'");
  if (savedPause) {
    systemPaused = (savedPause.value === 'true');
  } else {
    await execute("INSERT INTO settings (key, value) VALUES ('system_paused', ?)", [systemPaused ? 'true' : 'false']);
  }

  // Boshlang'ich sozlash (mavjud foydalanuvchi o'zgarishlarini ustidan yozmaydi)
  await cleanAndSetupProduction();
  })();
  return initDbPromise;
}

/**
 * 9-A sinfining barcha fan o'qituvchilari va sinf rahbari ro'yxati (22 nafar)
 */
const TEACHERS_9A = [
  { full_name: 'Muhammadiyeva X. (Sinf rahbari)', phone: '+998 94 484 84 12' },
  { full_name: 'Asatova M. (Ingliz tili)', phone: '+998 95 711 59 19' },
  { full_name: 'Murotqobilova B. (Ingliz tili)', phone: '+998 88 373 07 05' },
  { full_name: 'Rustamova S. (Geografiya)', phone: '+998 93 282 07 82' },
  { full_name: 'Jamolov Sh. (Rus tili)', phone: '+998 87 053 13 67' },
  { full_name: 'Ismoilova O. (Rus tili)', phone: '+998 77 150 16 25' },
  { full_name: 'Ergashov R. (Jismoniy tarbiya)', phone: '+998 91 333 23 65' },
  { full_name: 'Davronov B. (Jismoniy tarbiya)', phone: '+998 93 468 88 01' },
  { full_name: 'Raxmonov F. (Algebra)', phone: '+998 94 222 37 75' },
  { full_name: 'Jo‘raqulova X. (Biologiya)', phone: '+998 99 239 72 09' },
  { full_name: 'Asadova D. (O‘zbekiston tarixi)', phone: '+998 93 312 09 67' },
  { full_name: 'Qozoyeva Z. (Kimyo)', phone: '+998 91 254 08 02' },
  { full_name: 'Jumayeva U. (Informatika)', phone: '+998 91 251 26 27' },
  { full_name: 'Norxolova G. (Informatika)', phone: '+998 91 085 80 83' },
  { full_name: 'Xolmurodova L. (Geometriya)', phone: '+998 93 708 82 20' },
  { full_name: 'Sobirova S. (Ona tili)', phone: '+998 99 310 00 35' },
  { full_name: 'Mehriddinova E. (Huquq)', phone: '+998 93 965 68 08' },
  { full_name: 'Xolmirzayeva D. (Adabiyot)', phone: '+998 91 988 36 37' },
  { full_name: 'Boymurodova N. (Chizmachilik)', phone: '+998 94 893 89 99' },
  { full_name: 'Norova A. (Tarbiya)', phone: '+998 95 336 88 14' },
  { full_name: 'Xolmatova Z. (Texnologiya)', phone: '+998 93 258 71 01' },
  { full_name: 'Boliyeva M. (Texnologiya)', phone: '+998 93 258 71 02' }
];

/**
 * Dars qo‘ng‘iroqlari jadvali (Abetdan keyingi 2-smena dars vaqtlari)
 */
const LESSON_TIMES = {
  1: { start: '13:15', end: '14:00' },
  2: { start: '14:05', end: '14:50' },
  3: { start: '14:55', end: '15:40' },
  4: { start: '15:50', end: '16:35' },
  5: { start: '16:40', end: '17:25' },
  6: { start: '17:30', end: '18:15' }
};

/**
 * 9-A sinfining rasmiy o‘quvchilari va ota-onalar kontaktlari (17 nafar)
 */
const STUDENTS_9A = [
  { full_name: 'Abdusodiqov Shahzod', parent_phone: '+998 99 311 85 02' },
  { full_name: 'Shermamatova Malika', parent_phone: '+998 99 143 72 00' },
  { full_name: 'Jaloliddinova E’zoza', parent_phone: '+998 99 739 74 03' },
  { full_name: 'Bo‘riyev Sardor', parent_phone: '+998 93 305 18 34' },
  { full_name: 'Salohiddinov Azimjon', parent_phone: '+998 94 403 31 63' },
  { full_name: 'Sag‘dullayeva Madina', parent_phone: '+998 99 689 13 12' },
  { full_name: 'Ahmedova Bahora', parent_phone: '+998 90 646 23 34' },
  { full_name: 'Otamurodov Odilbek', parent_phone: '+998 94 801 85 88' },
  { full_name: 'Jaloliddinov Ibrohim', parent_phone: '+998 94 186 06 81' },
  { full_name: 'Toshmuhammadova Ozoda', parent_phone: '+998 99 666 78 09' },
  { full_name: 'Jumayeva Shabnam', parent_phone: '+998 97 191 30 04' },
  { full_name: 'Abdukarimov Kamron', parent_phone: '+998 90 739 82 89' },
  { full_name: 'Komilov Kamron', parent_phone: '+998 91 988 36 37' },
  { full_name: 'Egamberdiyev Farrux', parent_phone: '+998 90 500 19 06' },
  { full_name: 'Turdimurodov Xondamir', parent_phone: '+998 93 468 88 00' },
  { full_name: 'Hamdullayev Behruzjon', parent_phone: '+998 93 662 88 01' },
  { full_name: 'Sag‘dullayeva Xursanoy', parent_phone: '+998 93 258 71 05' }
];

const DAY_NAMES_UZ = {
  1: 'Dushanba',
  2: 'Seshanba',
  3: 'Chorshanba',
  4: 'Payshanba',
  5: 'Juma',
  6: 'Shanba'
};

/**
 * 9-A sinfining to‘liq haftalik dars jadvali (Raspisaniya)
 */
const TIMETABLE_9A = [
  // 1. DUSHANBA
  { day: 1, order: 1, subject: 'Kelajak soati', teacher: 'Muhammadiyeva X. (Sinf rahbari)' },
  { day: 1, order: 2, subject: 'Ingliz tili', teacher: 'Asatova M. / Murotqobilova B.' },
  { day: 1, order: 3, subject: 'Geografiya / IBA', teacher: 'Rustamova S.' },
  { day: 1, order: 4, subject: 'Rus tili', teacher: 'Jamolov Sh. / Ismoilova O.' },
  { day: 1, order: 5, subject: 'Fizika', teacher: 'Muhammadiyeva X.' },
  { day: 1, order: 6, subject: 'Jismoniy tarbiya', teacher: 'Davronov B. / Ergashov R.' },

  // 2. SESHANBA
  { day: 2, order: 1, subject: 'Algebra', teacher: 'Raxmonov F.' },
  { day: 2, order: 2, subject: 'Algebra', teacher: 'Raxmonov F.' },
  { day: 2, order: 3, subject: 'Biologiya', teacher: 'Jo‘raqulova X.' },
  { day: 2, order: 4, subject: 'O‘zbekiston tarixi', teacher: 'Asadova D.' },
  { day: 2, order: 5, subject: 'Jahon tarixi', teacher: 'Asadova D.' },
  { day: 2, order: 6, subject: 'Kimyo', teacher: 'Qozoyeva Z.' },

  // 3. CHORSHANBA
  { day: 3, order: 1, subject: 'Informatika', teacher: 'Jumayeva U. / Norxolova G.' },
  { day: 3, order: 2, subject: 'Rus tili', teacher: 'Jamolov Sh. / Ismoilova O.' },
  { day: 3, order: 3, subject: 'Ingliz tili', teacher: 'Asatova M. / Murotqobilova B.' },
  { day: 3, order: 4, subject: 'Geometriya', teacher: 'Xolmurodova L.' },
  { day: 3, order: 5, subject: 'Ona tili', teacher: 'Sobirova S.' },

  // 4. PAYSHANBA
  { day: 4, order: 1, subject: 'Huquq', teacher: 'Mehriddinova E.' },
  { day: 4, order: 2, subject: 'Adabiyot', teacher: 'Xolmirzayeva D.' },
  { day: 4, order: 3, subject: 'Ingliz tili', teacher: 'Asatova M. / Murotqobilova B.' },
  { day: 4, order: 4, subject: 'Geografiya', teacher: 'Rustamova S.' },
  { day: 4, order: 5, subject: 'Chizmachilik', teacher: 'Boymurodova N.' },
  { day: 4, order: 6, subject: 'Jismoniy tarbiya', teacher: 'Davronov B. / Ergashov R.' },

  // 5. JUMA
  { day: 5, order: 1, subject: 'Fizika', teacher: 'Muhammadiyeva X.' },
  { day: 5, order: 2, subject: 'Informatika', teacher: 'Jumayeva U. / Norxolova G.' },
  { day: 5, order: 3, subject: 'Algebra', teacher: 'Raxmonov F.' },
  { day: 5, order: 4, subject: 'Ona tili', teacher: 'Sobirova S.' },
  { day: 5, order: 5, subject: 'O‘zbekiston tarixi', teacher: 'Asadova D.' },
  { day: 5, order: 6, subject: 'Texnologiya', teacher: 'Xolmatova Z. / Boliyeva M.' },

  // 6. SHANBA
  { day: 6, order: 1, subject: 'Kimyo', teacher: 'Qozoyeva Z.' },
  { day: 6, order: 2, subject: 'Geometriya', teacher: 'Xolmurodova L.' },
  { day: 6, order: 3, subject: 'Tarbiya', teacher: 'Norova A.' },
  { day: 6, order: 4, subject: 'Adabiyot', teacher: 'Xolmirzayeva D.' },
  { day: 6, order: 5, subject: 'Biologiya', teacher: 'Jo‘raqulova X.' },
  { day: 6, order: 6, subject: 'Ona tili', teacher: 'Sobirova S.' }
];

/**
 * Haqiqiy ishchi holat (Production setup)
 */
async function cleanAndSetupProduction() {
  console.log('🧹 Baza sozlanmoqda: 9-A sinfi va o‘qituvchilar tayyorlanmoqda...');

  // 1. 9-A sinfini bazaga kiritish (agar yo'q bo'lsa)
  let cls9A = await queryOne('SELECT id FROM classes WHERE name = ?', ['9-A']);
  if (!cls9A) {
    await execute('INSERT INTO classes (name) VALUES (?)', ['9-A']);
    cls9A = await queryOne('SELECT id FROM classes WHERE name = ?', ['9-A']);
  }

  // 2. Eski placeholder o‘qituvchilarni tozalash
  await execute(
    "DELETE FROM staff WHERE role = 'teacher' AND phone_norm LIKE 'teacher_%'"
  );

  // 4. Bosh Adminni kiritish yoki yangilash
  const adminPhone = process.env.ADMIN_PHONE || '+998996893228';
  const adminNorm = normalizePhone(adminPhone) || '996893228';

  const existingAdmin = await queryOne('SELECT id FROM staff WHERE phone_norm = ?', [adminNorm]);
  if (!existingAdmin) {
    await execute(
      'INSERT INTO staff (full_name, phone, phone_norm, role, class_id) VALUES (?, ?, ?, ?, ?)',
      ['Bosh Administrator', adminPhone, adminNorm, 'admin', null]
    );
  }

  // 4.1 Zavuch D.Bekmurodov (+998944822717) ni kiritish (agar mavjud bo'lmasa)
  const zavuchPhone = '+998 94 482 27 17';
  const zavuchNorm = normalizePhone(zavuchPhone); // '944822717'
  const existingZavuch = await queryOne('SELECT id FROM staff WHERE phone_norm = ?', [zavuchNorm]);
  if (!existingZavuch) {
    await execute(
      "INSERT INTO staff (full_name, phone, phone_norm, role, class_id) VALUES (?, ?, ?, 'admin', NULL)",
      ['D.Bekmurodov (Zavuch)', zavuchPhone, zavuchNorm]
    );
  }

  // 5. 9-A sinfining 22 nafar fan o'qituvchilarini kiritish (faqat baza bo'sh bo'lsa)
  const teacherCountRow = await queryOne("SELECT COUNT(*) as cnt FROM staff WHERE role = 'teacher'");
  if (Number(teacherCountRow?.cnt || 0) === 0) {
    for (const t of TEACHERS_9A) {
      const norm = normalizePhone(t.phone);
      const existing = await queryOne('SELECT id FROM staff WHERE phone_norm = ?', [norm]);
      if (!existing) {
        await execute(
          "INSERT INTO staff (full_name, phone, phone_norm, role, class_id) VALUES (?, ?, ?, 'teacher', ?)",
          [t.full_name, t.phone, norm, cls9A.id]
        );
      }
    }
  }

  // 6. 9-A sinfining dars jadvalini kiritish (faqat jadval bo'sh bo'lsa)
  const ttCountRow = await queryOne('SELECT COUNT(*) as cnt FROM timetable WHERE class_id = ?', [cls9A.id]);
  if (Number(ttCountRow?.cnt || 0) === 0) {
    for (const item of TIMETABLE_9A) {
      const times = LESSON_TIMES[item.order] || { start: '', end: '' };
      await execute(
        `INSERT INTO timetable (class_id, day_of_week, lesson_order, subject, teacher_name, start_time, end_time)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [cls9A.id, item.day, item.order, item.subject, item.teacher, times.start, times.end]
      );
    }
  }

  // 7. 9-A sinfining 17 nafar rasmiy o‘quvchilarini kiritish (faqat sinf bo'sh bo'lsa)
  const studentCountRow = await queryOne('SELECT COUNT(*) as cnt FROM students WHERE class_id = ?', [cls9A.id]);
  if (Number(studentCountRow?.cnt || 0) === 0) {
    for (const s of STUDENTS_9A) {
      const norm = normalizePhone(s.parent_phone);
      await execute(
        'INSERT INTO students (full_name, class_id, parent_phone, parent_phone_norm) VALUES (?, ?, ?, ?)',
        [s.full_name, cls9A.id, s.parent_phone, norm]
      );
    }
  }

  console.log('✅ Baza jadvallari va boshlang‘ich ma‘lumotlar tekshirildi.');
}

// ==========================================
// 4. STAFF (ADMIN VA SINF RAHBARLARI) BOSHQARUVI
// ==========================================
async function getStaffByPhone(rawPhone) {
  const norm = normalizePhone(rawPhone);
  if (!norm) return null;
  const sql = `
    SELECT s.*, c.name as class_name 
    FROM staff s 
    LEFT JOIN classes c ON s.class_id = c.id 
    WHERE s.phone_norm = ? 
    LIMIT 1
  `;
  return await queryOne(sql, [norm]);
}

async function linkStaffByPhone(rawPhone, chatId) {
  const norm = normalizePhone(rawPhone);
  if (!norm) return null;
  await execute('UPDATE staff SET chat_id = ? WHERE phone_norm = ?', [chatId, norm]);
  return await getStaffByPhone(rawPhone);
}

async function getStaffByChatId(chatId) {
  if (!chatId) return null;
  const sql = `
    SELECT s.*, c.name as class_name 
    FROM staff s 
    LEFT JOIN classes c ON s.class_id = c.id 
    WHERE s.chat_id = ? 
    LIMIT 1
  `;
  const staff = await queryOne(sql, [chatId]);
  if (staff) return staff;

  if (process.env.ADMIN_CHAT_ID && String(process.env.ADMIN_CHAT_ID) === String(chatId)) {
    return {
      id: 0,
      full_name: 'Bosh Administrator',
      phone: process.env.ADMIN_PHONE || '+998996893228',
      phone_norm: '996893228',
      role: 'admin',
      class_id: null,
      chat_id: chatId,
      class_name: null
    };
  }
  return null;
}

async function getAdminChatIds() {
  const rows = await queryAll(`SELECT chat_id FROM staff WHERE role = 'admin' AND chat_id IS NOT NULL`);
  const ids = rows.map(r => r.chat_id);
  if (process.env.ADMIN_CHAT_ID && !ids.includes(Number(process.env.ADMIN_CHAT_ID))) {
    ids.push(Number(process.env.ADMIN_CHAT_ID));
  }
  return ids;
}

async function getAllStaff() {
  const sql = `
    SELECT s.id, s.full_name, s.phone, s.phone_norm, s.role, s.class_id, s.chat_id, c.name as class_name
    FROM staff s
    LEFT JOIN classes c ON s.class_id = c.id
    ORDER BY s.role ASC, s.id ASC
  `;
  return await queryAll(sql);
}

async function getTeachers() {
  const sql = `
    SELECT s.id, s.full_name, s.phone, s.phone_norm, s.role, s.class_id, s.chat_id, c.name as class_name
    FROM staff s
    LEFT JOIN classes c ON s.class_id = c.id
    WHERE s.role IN ('admin', 'teacher')
    ORDER BY CASE WHEN s.role = 'admin' THEN 1 ELSE 2 END, c.name ASC, s.id ASC
  `;
  return await queryAll(sql);
}

async function saveTeacher({ id, full_name, phone, class_id }) {
  const norm = normalizePhone(phone) || (id ? null : `teacher_${Date.now()}`);
  const targetClassId = class_id ? parseInt(class_id, 10) : null;
  const name = full_name ? full_name.trim() : 'Sinf Rahbari';
  const cleanPhone = phone ? phone.trim() : '';

  if (id) {
    const updateSql = norm 
      ? `UPDATE staff SET full_name = ?, phone = ?, phone_norm = ?, class_id = ? WHERE id = ?`
      : `UPDATE staff SET full_name = ?, phone = ?, class_id = ? WHERE id = ?`;
    const params = norm ? [name, cleanPhone, norm, targetClassId, id] : [name, cleanPhone, targetClassId, id];
    await execute(updateSql, params);
    return await queryOne('SELECT s.*, c.name as class_name FROM staff s LEFT JOIN classes c ON s.class_id = c.id WHERE s.id = ?', [id]);
  } else {
    // 1. Agar sinfda placeholder yoki eski rahbar bo'lsa, o'shani yangilaymiz
    if (targetClassId) {
      const existingInClass = await queryOne(
        "SELECT id, phone_norm FROM staff WHERE class_id = ? AND role = 'teacher'",
        [targetClassId]
      );
      if (existingInClass && (!existingInClass.phone_norm || existingInClass.phone_norm.startsWith('teacher_'))) {
        const updateParams = norm
          ? [name, cleanPhone, norm, targetClassId, existingInClass.id]
          : [name, cleanPhone, targetClassId, existingInClass.id];
        const updateSql = norm
          ? "UPDATE staff SET full_name = ?, phone = ?, phone_norm = ?, class_id = ? WHERE id = ?"
          : "UPDATE staff SET full_name = ?, phone = ?, class_id = ? WHERE id = ?";
        await execute(updateSql, updateParams);
        return await queryOne('SELECT s.*, c.name as class_name FROM staff s LEFT JOIN classes c ON s.class_id = c.id WHERE s.id = ?', [existingInClass.id]);
      }
    }

    // 2. Telefon raqami bo'yicha mavjud bo'lsa yangilaymiz
    if (norm) {
      const existing = await queryOne('SELECT id FROM staff WHERE phone_norm = ?', [norm]);
      if (existing) {
        await execute(
          "UPDATE staff SET full_name = ?, phone = ?, role = 'teacher', class_id = ? WHERE id = ?",
          [name, cleanPhone, targetClassId, existing.id]
        );
        return await queryOne('SELECT s.*, c.name as class_name FROM staff s LEFT JOIN classes c ON s.class_id = c.id WHERE s.id = ?', [existing.id]);
      }
    }

    // 3. Yangi qilib kiritamiz
    await execute(
      'INSERT INTO staff (full_name, phone, phone_norm, role, class_id) VALUES (?, ?, ?, ?, ?)',
      [name, cleanPhone, norm, 'teacher', targetClassId]
    );
    return await queryOne('SELECT s.*, c.name as class_name FROM staff s LEFT JOIN classes c ON s.class_id = c.id WHERE phone_norm = ?', [norm]);
  }
}

async function deleteTeacher(id) {
  return await execute("DELETE FROM staff WHERE id = ? AND role = 'teacher'", [id]);
}

// ==========================================
// 4.1 BAZA ZAXIRASI VA QAYTA TIKLASH (BACKUP & RESTORE)
// ==========================================
async function exportBackup() {
  const classes = await queryAll('SELECT id, name FROM classes ORDER BY id ASC');
  const students = await queryAll('SELECT id, full_name, class_id, parent_chat_id, parent_phone, parent_phone_norm FROM students ORDER BY id ASC');
  const staff = await queryAll('SELECT id, full_name, phone, phone_norm, role, class_id, chat_id FROM staff ORDER BY id ASC');
  const attendance = await queryAll('SELECT id, student_id, date, lesson_order, subject, marked_by, status, reason, notified FROM attendance ORDER BY date DESC, lesson_order ASC, id ASC');
  const timetable = await queryAll('SELECT id, class_id, day_of_week, lesson_order, subject, teacher_name, room, start_time, end_time FROM timetable ORDER BY class_id ASC, day_of_week ASC, lesson_order ASC');
  const settings = await queryAll('SELECT key, value FROM settings ORDER BY key ASC');

  return {
    version: '1.1',
    exported_at: new Date().toISOString(),
    system: 'EduMemory 65-maktab Davomat Tizimi',
    classes,
    students,
    staff,
    attendance,
    timetable,
    settings
  };
}

async function restoreBackup(backupData) {
  if (!backupData || !Array.isArray(backupData.classes) || !Array.isArray(backupData.students)) {
    throw new Error('Noto‘g‘ri zaxira fayli formati. Zaxirada classes va students bo‘lishi shart.');
  }

  const runRestore = async (qOne, exec) => {
    // 1. Sinflarni tiklash va xarita hosil qilish
    const classMap = {};
    for (const c of backupData.classes) {
      let existing = await qOne('SELECT id FROM classes WHERE name = ?', [c.name]);
      if (!existing) {
        await exec('INSERT INTO classes (name) VALUES (?)', [c.name]);
        existing = await qOne('SELECT id FROM classes WHERE name = ?', [c.name]);
      }
      if (existing) {
        classMap[c.id] = existing.id;
        classMap[c.name] = existing.id;
      }
    }

    const fallbackClass = await qOne('SELECT id FROM classes ORDER BY id ASC LIMIT 1');

    // 2. O'quvchilarni tiklash va xarita
    const studentMap = {};
    for (const s of backupData.students) {
      const targetClassId = classMap[s.class_id] || fallbackClass?.id;
      if (!targetClassId) continue;
      const normPhone = s.parent_phone_norm || normalizePhone(s.parent_phone);

      let existing = await qOne(
        'SELECT id FROM students WHERE full_name = ? AND class_id = ?',
        [s.full_name, targetClassId]
      );

      if (existing) {
        await exec(
          'UPDATE students SET parent_chat_id = ?, parent_phone = ?, parent_phone_norm = ? WHERE id = ?',
          [s.parent_chat_id || null, s.parent_phone || '', normPhone, existing.id]
        );
        studentMap[s.id] = existing.id;
      } else {
        await exec(
          'INSERT INTO students (full_name, class_id, parent_chat_id, parent_phone, parent_phone_norm) VALUES (?, ?, ?, ?, ?)',
          [s.full_name, targetClassId, s.parent_chat_id || null, s.parent_phone || '', normPhone]
        );
        const inserted = await qOne(
          'SELECT id FROM students WHERE full_name = ? AND class_id = ?',
          [s.full_name, targetClassId]
        );
        if (inserted) {
          studentMap[s.id] = inserted.id;
        }
      }
    }

    // 3. Xodimlarni tiklash
    if (Array.isArray(backupData.staff)) {
      for (const st of backupData.staff) {
        if (st.phone_norm) {
          const targetClassId = st.class_id ? (classMap[st.class_id] || null) : null;
          const existing = await qOne('SELECT id FROM staff WHERE phone_norm = ?', [st.phone_norm]);
          if (existing) {
            await exec(
              'UPDATE staff SET full_name = ?, phone = ?, role = ?, class_id = ?, chat_id = ? WHERE id = ?',
              [st.full_name, st.phone || '', st.role, targetClassId, st.chat_id || null, existing.id]
            );
          } else {
            await exec(
              'INSERT INTO staff (full_name, phone, phone_norm, role, class_id, chat_id) VALUES (?, ?, ?, ?, ?, ?)',
              [st.full_name, st.phone || '', st.phone_norm, st.role, targetClassId, st.chat_id || null]
            );
          }
        }
      }
    }

    // 4. Dars jadvalini tiklash
    if (Array.isArray(backupData.timetable)) {
      for (const tt of backupData.timetable) {
        const targetClassId = classMap[tt.class_id];
        if (!targetClassId) continue;
        const existingTt = await qOne(
          'SELECT id FROM timetable WHERE class_id = ? AND day_of_week = ? AND lesson_order = ?',
          [targetClassId, tt.day_of_week, tt.lesson_order]
        );
        if (existingTt) {
          await exec(
            'UPDATE timetable SET subject = ?, teacher_name = ?, room = ?, start_time = ?, end_time = ? WHERE id = ?',
            [tt.subject, tt.teacher_name || null, tt.room || null, tt.start_time || '', tt.end_time || '', existingTt.id]
          );
        } else {
          await exec(
            'INSERT INTO timetable (class_id, day_of_week, lesson_order, subject, teacher_name, room, start_time, end_time) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            [targetClassId, tt.day_of_week, tt.lesson_order, tt.subject, tt.teacher_name || null, tt.room || null, tt.start_time || '', tt.end_time || '']
          );
        }
      }
    }

    // 5. Davomat yozuvlarini tiklash (faqat xaritada mavjud student_id lar)
    if (Array.isArray(backupData.attendance)) {
      for (const att of backupData.attendance) {
        const newStudentId = studentMap[att.student_id];
        if (!newStudentId) continue;
        const lessonOrder = Number(att.lesson_order || 0);
        const existingAtt = await qOne(
          'SELECT id FROM attendance WHERE student_id = ? AND date = ? AND lesson_order = ?',
          [newStudentId, att.date, lessonOrder]
        );
        if (existingAtt) {
          await exec(
            'UPDATE attendance SET status = ?, reason = ?, subject = ?, marked_by = ?, notified = ? WHERE id = ?',
            [att.status, att.reason || '', att.subject || '', att.marked_by || '', att.notified || 0, existingAtt.id]
          );
        } else {
          await exec(
            'INSERT INTO attendance (student_id, date, lesson_order, subject, marked_by, status, reason, notified) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            [newStudentId, att.date, lessonOrder, att.subject || '', att.marked_by || '', att.status, att.reason || '', att.notified || 0]
          );
        }
      }
    }

    // 6. Sozlamalarni tiklash
    if (Array.isArray(backupData.settings)) {
      for (const s of backupData.settings) {
        const existingSetting = await qOne('SELECT key FROM settings WHERE key = ?', [s.key]);
        if (existingSetting) {
          await exec('UPDATE settings SET value = ? WHERE key = ?', [s.value, s.key]);
        } else {
          await exec('INSERT INTO settings (key, value) VALUES (?, ?)', [s.key, s.value]);
        }
        if (s.key === 'system_paused') {
          systemPaused = (s.value === 'true');
        }
      }
    }
  };

  if (hasPostgres) {
    const client = await pgPool.connect();
    try {
      await client.query('BEGIN');
      const pgQOne = async (sql, params = []) => {
        let pIdx = 1;
        const pgSql = sql.replace(/\?/g, () => `$${pIdx++}`);
        const res = await client.query(pgSql, params);
        return res.rows[0] || null;
      };
      const pgExec = async (sql, params = []) => {
        let pIdx = 1;
        const pgSql = sql.replace(/\?/g, () => `$${pIdx++}`);
        const res = await client.query(pgSql, params);
        return { changes: res.rowCount };
      };
      await runRestore(pgQOne, pgExec);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  } else {
    const syncQOne = (sql, params = []) => sqliteDb.prepare(sql).get(...params) || null;
    const syncExec = (sql, params = []) => sqliteDb.prepare(sql).run(...params);
    sqliteDb.exec('BEGIN IMMEDIATE');
    try {
      await runRestore(syncQOne, syncExec);
      sqliteDb.exec('COMMIT');
    } catch (err) {
      sqliteDb.exec('ROLLBACK');
      throw err;
    }
  }

  return { success: true };
}

// ==========================================
// 5. SINFLAR BOSHQARUVI
// ==========================================
async function getAllClasses() {
  const sql = `
    SELECT c.id, c.name, COUNT(s.id) as student_count
    FROM classes c
    LEFT JOIN students s ON s.class_id = c.id
    GROUP BY c.id, c.name
    ORDER BY c.name ASC
  `;
  const rows = await queryAll(sql);
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    student_count: Number(r.student_count || 0)
  }));
}

async function createClass(name) {
  const trimmed = String(name || '').trim();
  if (!trimmed) throw new Error('Sinf nomi kiritilishi shart');
  const existing = await getClassByName(trimmed);
  if (existing) return existing;
  await execute('INSERT INTO classes (name) VALUES (?)', [trimmed]);
  return await getClassByName(trimmed);
}

async function getClassById(classId) {
  return await queryOne('SELECT * FROM classes WHERE id = ?', [classId]);
}

async function getClassByName(name) {
  return await queryOne('SELECT * FROM classes WHERE LOWER(TRIM(name)) = LOWER(TRIM(?))', [name]);
}

// ==========================================
// 6. O'QUVCHILAR BOSHQARUVI (CRUD)
// ==========================================
const STATUS_PRIORITY = { kelmadi: 4, sababli: 3, kechikdi: 2, keldi: 1 };

function pickSummaryStatus(statuses) {
  let best = null;
  let bestScore = 0;
  for (const st of statuses) {
    const score = STATUS_PRIORITY[st] || 0;
    if (score > bestScore) {
      bestScore = score;
      best = st;
    }
  }
  return best;
}

async function getStudentsWithAttendance(classId, date, lessonOrder = 0) {
  const targetLesson = Number(lessonOrder || 0);
  const sql = `
    SELECT 
      s.id,
      s.full_name,
      s.class_id,
      s.parent_chat_id,
      s.parent_phone,
      s.parent_phone_norm,
      a.status,
      a.reason,
      a.notified,
      a.lesson_order,
      a.subject,
      CASE 
        WHEN s.parent_chat_id IS NOT NULL THEN 'linked'
        WHEN s.parent_phone IS NOT NULL AND s.parent_phone != '' THEN 'pending'
        ELSE 'no_phone'
      END as parent_status
    FROM students s
    LEFT JOIN attendance a ON a.student_id = s.id AND a.date = ? AND a.lesson_order = ?
    WHERE s.class_id = ?
    ORDER BY s.full_name ASC
  `;
  return await queryAll(sql, [date, targetLesson, classId]);
}

async function getStudentById(studentId) {
  return await queryOne(
    `SELECT s.*, c.name as class_name 
     FROM students s 
     JOIN classes c ON s.class_id = c.id 
     WHERE s.id = ?`,
    [studentId]
  );
}

async function createStudent({ full_name, class_id, parent_phone }) {
  const norm = normalizePhone(parent_phone);
  
  // Agar ushbu telefon raqam orqali ota-onaning chat_id si mavjud bo'lsa, avtomatik biriktiriladi
  let existingChatId = null;
  if (norm) {
    const matched = await queryOne(
      'SELECT parent_chat_id FROM students WHERE parent_phone_norm = ? AND parent_chat_id IS NOT NULL LIMIT 1',
      [norm]
    );
    if (matched) {
      existingChatId = matched.parent_chat_id;
    }
  }

  await execute(
    'INSERT INTO students (full_name, class_id, parent_phone, parent_phone_norm, parent_chat_id) VALUES (?, ?, ?, ?, ?)',
    [full_name.trim(), class_id, parent_phone ? parent_phone.trim() : null, norm, existingChatId]
  );

  return await queryOne(
    'SELECT * FROM students WHERE full_name = ? AND class_id = ? ORDER BY id DESC LIMIT 1',
    [full_name.trim(), class_id]
  );
}

async function updateStudent(studentId, { full_name, class_id, parent_phone }) {
  const norm = normalizePhone(parent_phone);
  
  let existingChatId = null;
  if (norm) {
    const matched = await queryOne(
      'SELECT parent_chat_id FROM students WHERE parent_phone_norm = ? AND parent_chat_id IS NOT NULL LIMIT 1',
      [norm]
    );
    if (matched) {
      existingChatId = matched.parent_chat_id;
    }
  }

  await execute(
    `UPDATE students 
     SET full_name = ?, class_id = ?, parent_phone = ?, parent_phone_norm = ?,
         parent_chat_id = COALESCE(?, parent_chat_id)
     WHERE id = ?`,
    [full_name.trim(), class_id, parent_phone ? parent_phone.trim() : null, norm, existingChatId, studentId]
  );

  return await getStudentById(studentId);
}

async function deleteStudent(studentId) {
  return await execute('DELETE FROM students WHERE id = ?', [studentId]);
}

async function updateStudentParentPhone(studentId, rawPhone) {
  const norm = normalizePhone(rawPhone);
  
  let existingChatId = null;
  if (norm) {
    const matched = await queryOne(
      'SELECT parent_chat_id FROM students WHERE parent_phone_norm = ? AND parent_chat_id IS NOT NULL LIMIT 1',
      [norm]
    );
    if (matched) {
      existingChatId = matched.parent_chat_id;
    }
  }

  await execute(
    `UPDATE students 
     SET parent_phone = ?, parent_phone_norm = ?, parent_chat_id = COALESCE(?, parent_chat_id)
     WHERE id = ?`,
    [rawPhone ? rawPhone.trim() : null, norm, existingChatId, studentId]
  );

  return await getStudentById(studentId);
}

// ==========================================
// 7. TELEGRAM KONTAKT VA PROFIL BIRIKTIRISH
// ==========================================
async function linkParentByPhone(rawPhone, chatId) {
  const norm = normalizePhone(rawPhone);
  if (!norm) return [];

  const students = await queryAll(
    `SELECT s.id, s.full_name, s.class_id, c.name as class_name 
     FROM students s 
     JOIN classes c ON s.class_id = c.id 
     WHERE s.parent_phone_norm = ?`,
    [norm]
  );

  if (students.length > 0) {
    await execute('UPDATE students SET parent_chat_id = ? WHERE parent_phone_norm = ?', [chatId, norm]);
  }

  return students;
}

async function getStudentsByParentChatId(chatId, date) {
  const sql = `
    SELECT 
      s.id,
      s.full_name,
      s.class_id,
      c.name as class_name,
      a.lesson_order,
      a.subject,
      a.status,
      a.reason
    FROM students s
    JOIN classes c ON s.class_id = c.id
    LEFT JOIN attendance a ON a.student_id = s.id AND a.date = ?
    WHERE s.parent_chat_id = ?
    ORDER BY s.full_name ASC, a.lesson_order ASC
  `;
  const rows = await queryAll(sql, [date, chatId]);
  const byStudent = new Map();

  for (const r of rows) {
    if (!byStudent.has(r.id)) {
      byStudent.set(r.id, {
        id: r.id,
        full_name: r.full_name,
        class_id: r.class_id,
        class_name: r.class_name,
        status: null,
        reason: null,
        lessons: []
      });
    }
    const entry = byStudent.get(r.id);
    if (r.status) {
      entry.lessons.push({
        lesson_order: Number(r.lesson_order || 0),
        subject: r.subject || '',
        status: r.status,
        reason: r.reason || ''
      });
    }
  }

  for (const entry of byStudent.values()) {
    if (entry.lessons.length > 0) {
      entry.status = pickSummaryStatus(entry.lessons.map(l => l.status));
      const reasons = entry.lessons.map(l => l.reason).filter(Boolean);
      entry.reason = reasons.join('; ') || null;
    }
  }

  return Array.from(byStudent.values());
}

// ==========================================
// 8. DAVOMATNI SAQLASH (TIME-LOCK 08:00 - 18:30)
// ==========================================
async function saveAttendanceBatch(records, date, lessonOrder = 0, subject = '', markedBy = '') {
  const windowCheck = checkAttendanceWindow(date);
  if (!windowCheck.allowed) {
    const err = new Error(windowCheck.reason);
    err.status = 403;
    throw err;
  }

  const targetLesson = Number(lessonOrder || 0);
  const cleanSubject = subject ? String(subject).trim() : '';
  const cleanMarkedBy = markedBy ? String(markedBy).trim() : '';

  let count = 0;
  for (const record of records) {
    const { student_id, status, reason } = record;
    if (!student_id || !status) continue;

    if (hasPostgres) {
      await pgPool.query(
        `INSERT INTO attendance (student_id, date, lesson_order, subject, marked_by, status, reason, notified, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 0, CURRENT_TIMESTAMP)
         ON CONFLICT (student_id, date, lesson_order) 
         DO UPDATE SET status = EXCLUDED.status, reason = EXCLUDED.reason,
                       subject = EXCLUDED.subject, marked_by = EXCLUDED.marked_by,
                       notified = 0, updated_at = CURRENT_TIMESTAMP`,
        [student_id, date, targetLesson, cleanSubject, cleanMarkedBy, status, reason || null]
      );
    } else {
      sqliteDb.prepare(
        `INSERT INTO attendance (student_id, date, lesson_order, subject, marked_by, status, reason, notified, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, CURRENT_TIMESTAMP)
         ON CONFLICT(student_id, date, lesson_order) 
         DO UPDATE SET status = excluded.status, reason = excluded.reason,
                       subject = excluded.subject, marked_by = excluded.marked_by,
                       notified = 0, updated_at = CURRENT_TIMESTAMP`
      ).run(student_id, date, targetLesson, cleanSubject, cleanMarkedBy, status, reason || null);
    }
    count++;
  }
  return count;
}

async function getPreviousAttendanceMap(studentIds, date, lessonOrder = 0) {
  if (!studentIds || studentIds.length === 0) return {};
  const targetLesson = Number(lessonOrder || 0);
  const placeholders = studentIds.map(() => '?').join(',');
  const rows = await queryAll(
    `SELECT student_id, status, reason, updated_at FROM attendance WHERE date = ? AND lesson_order = ? AND student_id IN (${placeholders})`,
    [date, targetLesson, ...studentIds]
  );
  const map = {};
  for (const r of rows) {
    map[r.student_id] = r;
  }
  return map;
}

// ==========================================
// 9. CRON VA AVTOMAT DISPATCH (DAILY_DISPATCHES)
// ==========================================
async function isDailyDispatched(date) {
  const row = await queryOne(
    `SELECT * FROM daily_dispatches WHERE date = ? AND status = 'completed'`,
    [date]
  );
  return Boolean(row);
}

async function recordDailyDispatch({ date, total_sent, total_failed, unmarked_classes, status }) {
  const unmarkedStr = Array.isArray(unmarked_classes) ? unmarked_classes.join(', ') : (unmarked_classes || '');
  const now = new Date().toISOString();

  if (hasPostgres) {
    await pgPool.query(
      `INSERT INTO daily_dispatches (date, dispatched_at, total_sent, total_failed, unmarked_classes, status)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (date)
       DO UPDATE SET dispatched_at = EXCLUDED.dispatched_at, total_sent = EXCLUDED.total_sent,
                     total_failed = EXCLUDED.total_failed, unmarked_classes = EXCLUDED.unmarked_classes,
                     status = EXCLUDED.status`,
      [date, now, total_sent, total_failed, unmarkedStr, status]
    );
  } else {
    sqliteDb.prepare(
      `INSERT INTO daily_dispatches (date, dispatched_at, total_sent, total_failed, unmarked_classes, status)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (date)
       DO UPDATE SET dispatched_at = excluded.dispatched_at, total_sent = excluded.total_sent,
                     total_failed = excluded.total_failed, unmarked_classes = excluded.unmarked_classes,
                     status = excluded.status`
    ).run(date, now, total_sent, total_failed, unmarkedStr, status);
  }
}

async function getUnmarkedClassesToday(date) {
  const sql = `
    SELECT 
      c.id, 
      c.name, 
      COUNT(DISTINCT s.id) as student_count,
      COUNT(DISTINCT CASE WHEN a.status IS NOT NULL THEN s.id END) as marked_count
    FROM classes c
    LEFT JOIN students s ON s.class_id = c.id
    LEFT JOIN attendance a ON a.student_id = s.id AND a.date = ?
    GROUP BY c.id, c.name
    HAVING COUNT(DISTINCT CASE WHEN a.status IS NOT NULL THEN s.id END) = 0 AND COUNT(DISTINCT s.id) > 0
    ORDER BY c.name ASC
  `;
  const rows = await queryAll(sql, [date]);
  return rows.map(r => ({
    id: r.id,
    name: r.name,
    student_count: Number(r.student_count || 0),
    marked_count: Number(r.marked_count || 0)
  }));
}

async function getClassAttendanceSummary(date) {
  const sql = `
    SELECT 
      c.id, 
      c.name, 
      COUNT(DISTINCT s.id) as student_count,
      COUNT(DISTINCT CASE WHEN a.status IS NOT NULL THEN s.id END) as marked_count,
      MAX(a.updated_at) as last_marked_at
    FROM classes c
    LEFT JOIN students s ON s.class_id = c.id
    LEFT JOIN attendance a ON a.student_id = s.id AND a.date = ?
    GROUP BY c.id, c.name
    ORDER BY c.name ASC
  `;
  const rows = await queryAll(sql, [date]);
  return rows.map(r => {
    const studentCount = Number(r.student_count || 0);
    const markedCount = Number(r.marked_count || 0);
    let status = 'unmarked';
    if (markedCount > 0 && markedCount >= studentCount) {
      status = 'completed';
    } else if (markedCount > 0) {
      status = 'partial';
    }
    return {
      id: r.id,
      name: r.name,
      student_count: studentCount,
      marked_count: markedCount,
      last_marked_at: r.last_marked_at || null,
      status
    };
  });
}

async function getPendingNotifications(date) {
  const sql = `
    SELECT 
      a.id as attendance_id,
      a.date,
      a.lesson_order,
      a.subject,
      a.status,
      a.reason,
      s.id as student_id,
      s.full_name,
      s.parent_chat_id,
      s.parent_phone,
      c.name as class_name
    FROM attendance a
    JOIN students s ON a.student_id = s.id
    JOIN classes c ON s.class_id = c.id
    WHERE a.date = ? 
      AND a.notified = 0 
      AND a.status IS NOT NULL
      AND s.parent_chat_id IS NOT NULL
    ORDER BY c.name ASC, s.full_name ASC, a.lesson_order ASC
  `;
  const rows = await queryAll(sql, [date]);
  const grouped = new Map();

  for (const r of rows) {
    if (!grouped.has(r.student_id)) {
      grouped.set(r.student_id, {
        student_id: r.student_id,
        full_name: r.full_name,
        parent_chat_id: r.parent_chat_id,
        parent_phone: r.parent_phone,
        class_name: r.class_name,
        date: r.date,
        status: r.status,
        reason: r.reason || '',
        attendance_ids: [],
        lessons: []
      });
    }
    const item = grouped.get(r.student_id);
    item.attendance_ids.push(r.attendance_id);
    item.lessons.push({
      lesson_order: Number(r.lesson_order || 0),
      subject: r.subject || '',
      status: r.status,
      reason: r.reason || ''
    });
  }

  for (const item of grouped.values()) {
    item.status = pickSummaryStatus(item.lessons.map(l => l.status));
    item.reason = item.lessons.map(l => l.reason).filter(Boolean).join('; ');
  }

  return Array.from(grouped.values());
}

async function markAttendanceAsNotified(attendanceIds) {
  if (!attendanceIds || attendanceIds.length === 0) return;

  if (hasPostgres) {
    const placeholders = attendanceIds.map((_, i) => `$${i + 1}`).join(',');
    await pgPool.query(
      `UPDATE attendance SET notified = 1, updated_at = CURRENT_TIMESTAMP WHERE id IN (${placeholders})`,
      attendanceIds
    );
  } else {
    const placeholders = attendanceIds.map(() => '?').join(',');
    sqliteDb.prepare(
      `UPDATE attendance SET notified = 1, updated_at = CURRENT_TIMESTAMP WHERE id IN (${placeholders})`
    ).run(...attendanceIds);
  }
}

// ==========================================
// 10. STATISTIKA VA EXCEL OYLIK JURNAL
// ==========================================
async function getAttendanceStats(date, classId = null, lessonOrder = null) {
  let studentSql = `
    SELECT s.id, s.parent_chat_id, s.parent_phone
    FROM students s
    WHERE 1=1
  `;
  const studentParams = [];
  if (classId) {
    studentSql += ' AND s.class_id = ?';
    studentParams.push(classId);
  }
  const students = await queryAll(studentSql, studentParams);

  let attSql = `
    SELECT a.student_id, a.status
    FROM attendance a
    JOIN students s ON a.student_id = s.id
    WHERE a.date = ? AND a.status IS NOT NULL
  `;
  const attParams = [date];
  if (classId) {
    attSql += ' AND s.class_id = ?';
    attParams.push(classId);
  }
  if (lessonOrder !== null && lessonOrder !== undefined) {
    attSql += ' AND a.lesson_order = ?';
    attParams.push(Number(lessonOrder));
  }
  const attRows = await queryAll(attSql, attParams);

  const byStudent = new Map();
  for (const r of attRows) {
    if (!byStudent.has(r.student_id)) byStudent.set(r.student_id, []);
    byStudent.get(r.student_id).push(r.status);
  }

  let count_keldi = 0;
  let count_kelmadi = 0;
  let count_kechikdi = 0;
  let count_sababli = 0;
  let total_marked = 0;

  for (const statuses of byStudent.values()) {
    const st = pickSummaryStatus(statuses);
    if (!st) continue;
    total_marked++;
    if (st === 'keldi') count_keldi++;
    else if (st === 'kelmadi') count_kelmadi++;
    else if (st === 'kechikdi') count_kechikdi++;
    else if (st === 'sababli') count_sababli++;
  }

  let parents_linked = 0;
  let parents_pending = 0;
  for (const s of students) {
    if (s.parent_chat_id) parents_linked++;
    else if (s.parent_phone && String(s.parent_phone).trim() !== '') parents_pending++;
  }

  return {
    total_students: students.length,
    count_keldi,
    count_kelmadi,
    count_kechikdi,
    count_sababli,
    total_marked,
    parents_linked,
    parents_pending
  };
}

async function getMonthAttendanceForExport(classId, yearMonth) {
  const classInfo = await getClassById(classId);
  if (!classInfo) return null;

  const students = await queryAll(
    'SELECT id, full_name, parent_phone FROM students WHERE class_id = ? ORDER BY full_name ASC',
    [classId]
  );

  const attendanceRows = await queryAll(
    `SELECT a.student_id, a.date, a.lesson_order, a.subject, a.status, a.reason
     FROM attendance a
     JOIN students s ON a.student_id = s.id
     WHERE s.class_id = ? AND a.date LIKE ?
     ORDER BY a.date ASC, a.lesson_order ASC`,
    [classId, `${yearMonth}%`]
  );

  return {
    class: classInfo,
    yearMonth,
    students,
    attendance: attendanceRows
  };
}

/**
 * Sinf dars jadvalini olish
 */
async function getTimetable(classId, dayOfWeek = null) {
  let sql = `
    SELECT id, class_id, day_of_week, lesson_order, subject, teacher_name, room, start_time, end_time
    FROM timetable
    WHERE class_id = ?
  `;
  const params = [classId];
  if (dayOfWeek !== null && dayOfWeek !== undefined && Number(dayOfWeek) > 0) {
    sql += ' AND day_of_week = ?';
    params.push(Number(dayOfWeek));
  }
  sql += ' ORDER BY day_of_week ASC, lesson_order ASC';
  return await queryAll(sql, params);
}

initDatabase().catch((e) => console.error('initDatabase error:', e));

module.exports = {
  hasPostgres,
  getTashkentTimeParts,
  getTodayString,
  checkAttendanceWindow,
  isSystemPaused,
  setSystemPaused,
  normalizePhone,
  formatPhone,
  initDatabase,
  getStaffByPhone,
  getStaffByChatId,
  linkStaffByPhone,
  getAdminChatIds,
  getAllStaff,
  getTeachers,
  saveTeacher,
  deleteTeacher,
  exportBackup,
  restoreBackup,
  getAllClasses,
  createClass,
  getClassById,
  getClassByName,
  getStudentsWithAttendance,
  getStudentById,
  createStudent,
  updateStudent,
  deleteStudent,
  updateStudentParentPhone,
  linkParentByPhone,
  getStudentsByParentChatId,
  saveAttendanceBatch,
  getPreviousAttendanceMap,
  isDailyDispatched,
  recordDailyDispatch,
  getUnmarkedClassesToday,
  getClassAttendanceSummary,
  getPendingNotifications,
  markAttendanceAsNotified,
  getAttendanceStats,
  getMonthAttendanceForExport,
  getTimetable,
  pickSummaryStatus,
  TIMETABLE_9A,
  STUDENTS_9A,
  LESSON_TIMES,
  DAY_NAMES_UZ,
  execute
};

