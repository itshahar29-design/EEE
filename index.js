require('dotenv').config();
const crypto = require('crypto');
const path = require('path');
const express = require('express');
const { Telegraf } = require('telegraf');
const cron = require('node-cron');
const multer = require('multer');
const xlsx = require('xlsx');
const db = require('./db.js');

const app = express();
app.set('trust proxy', 1);
const PORT = process.env.PORT || 3000;
const BOT_TOKEN = (process.env.BOT_TOKEN || '').trim();
if (!BOT_TOKEN) {
  console.warn('⚠️ BOT_TOKEN muhit o‘zgaruvchisida topilmadi! Telegram bot ishga tushirilmaydi.');
}

const OFFICIAL_WEBAPP_URL = 'https://eee-w2yj.onrender.com';
let effectiveWebAppUrl = OFFICIAL_WEBAPP_URL;
if (process.env.WEBAPP_URL && !process.env.WEBAPP_URL.includes('edumemory-65') && process.env.WEBAPP_URL.startsWith('http')) {
  effectiveWebAppUrl = process.env.WEBAPP_URL.trim();
}
const WEBAPP_URL = effectiveWebAppUrl;
const SCHOOL_NAME = process.env.SCHOOL_NAME || "65-umumiy o'rta ta'lim maktabi";
const ADMIN_PHONE = process.env.ADMIN_PHONE || '+998996893228';
const MESSAGE_DELAY_MS = parseInt(process.env.MESSAGE_DELAY_MS || '50', 10);

// ==========================================
// 0. XAVFSIZLIK: TELEGRAM INITDATA VA PIN SESSIYA
// ==========================================
function getSessionSecret() {
  const seed = `${BOT_TOKEN}|${process.env.ADMIN_PIN || ''}|edumemory-session-v1`;
  return crypto.createHash('sha256').update(seed).digest();
}

function verifyTelegramInitData(initDataRaw) {
  if (!BOT_TOKEN || !initDataRaw || typeof initDataRaw !== 'string') return null;
  try {
    const params = new URLSearchParams(initDataRaw);
    const hash = params.get('hash');
    if (!hash || !/^[0-9a-f]{64}$/i.test(hash)) return null;
    params.delete('hash');

    const entries = Array.from(params.entries()).sort(([a], [b]) => a.localeCompare(b));
    const dataCheckString = entries.map(([k, v]) => `${k}=${v}`).join('\n');

    const secretKey = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
    const computedHex = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');

    const hashBuf = Buffer.from(hash, 'hex');
    const computedBuf = Buffer.from(computedHex, 'hex');
    if (hashBuf.length !== computedBuf.length || !crypto.timingSafeEqual(hashBuf, computedBuf)) {
      return null;
    }

    const authDate = parseInt(params.get('auth_date') || '0', 10);
    const nowSec = Math.floor(Date.now() / 1000);
    if (!authDate || Math.abs(nowSec - authDate) > 86400) {
      return null;
    }

    const userRaw = params.get('user');
    if (!userRaw) return null;
    const user = JSON.parse(userRaw);
    if (!user || !user.id) return null;
    return user;
  } catch (e) {
    return null;
  }
}

function createSessionToken(payload) {
  const data = {
    ...payload,
    exp: Date.now() + 12 * 60 * 60 * 1000
  };
  const encoded = Buffer.from(JSON.stringify(data), 'utf-8').toString('base64url');
  const sig = crypto.createHmac('sha256', getSessionSecret()).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

function verifySessionToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  try {
    const expectedSig = crypto.createHmac('sha256', getSessionSecret()).update(encoded).digest('base64url');
    const sigBuf = Buffer.from(sig);
    const expBuf = Buffer.from(expectedSig);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return null;
    }
    const data = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf-8'));
    if (!data || !data.exp || Date.now() > data.exp) return null;
    return data;
  } catch (e) {
    return null;
  }
}

async function resolveRequestAuth(req) {
  const initData = req.headers['x-telegram-init-data'];
  if (initData) {
    const tgUser = verifyTelegramInitData(initData);
    if (tgUser) {
      const staff = await db.getStaffByChatId(tgUser.id);
      if (staff) {
        return {
          authenticated: true,
          via: 'telegram',
          role: staff.role,
          fullName: staff.full_name,
          classId: staff.class_id || null,
          className: staff.class_name || null,
          chatId: tgUser.id
        };
      }
      return {
        authenticated: false,
        reason: 'Sizning Telegram profilingiz maktab xodimi sifatida ro‘yxatga olinmagan.'
      };
    }
    return {
      authenticated: false,
      reason: 'Telegram sessiyasi yaroqsiz yoki eskirgan. Botdan qayta oching.'
    };
  }

  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    const session = verifySessionToken(token);
    if (session && session.role) {
      return {
        authenticated: true,
        via: 'pin',
        role: session.role,
        fullName: session.fullName || 'Bosh Administrator',
        classId: session.classId || null,
        className: session.className || null
      };
    }
  }

  return {
    authenticated: false,
    reason: 'Avtorizatsiya talab qilinadi'
  };
}

async function requireStaff(req, res, next) {
  try {
    const auth = await resolveRequestAuth(req);
    if (!auth.authenticated) {
      return res.status(401).json({ success: false, error: auth.reason || 'Kirish taqiqlangan', requiresAuth: true });
    }
    req.auth = auth;
    return next();
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
}

async function requireAdmin(req, res, next) {
  return requireStaff(req, res, () => {
    if (req.auth.role !== 'admin') {
      return res.status(403).json({ success: false, error: 'Ushbu amal faqat maktab ma‘muriyati (Zavuch/Admin) uchun ruxsat etilgan.' });
    }
    return next();
  });
}

const pinFailTracker = new Map();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }
});

app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

const WEBHOOK_SECRET = BOT_TOKEN
  ? crypto.createHash('sha256').update(`${BOT_TOKEN}|edumemory-webhook`).digest('hex').slice(0, 32)
  : null;

// Webhook endpoint for Telegram updates
app.post('/telegram-webhook', async (req, res) => {
  try {
    if (WEBHOOK_SECRET && req.headers['x-telegram-bot-api-secret-token'] !== WEBHOOK_SECRET) {
      return res.status(403).send('Forbidden');
    }
    if (bot && req.body) {
      await bot.handleUpdate(req.body, res);
    }
    if (!res.headersSent) {
      res.status(200).send('OK');
    }
  } catch (err) {
    console.error('Webhook error:', err);
    if (!res.headersSent) {
      res.status(200).send('OK');
    }
  }
});

// Server va Bot salomatlik holatini tekshirish
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    botInitialized: !!bot,
    botUsername: botUsername || null,
    tokenPrefix: BOT_TOKEN ? BOT_TOKEN.slice(0, 10) : null,
    mode: (WEBAPP_URL && WEBAPP_URL.startsWith('https://')) ? 'webhook' : 'polling',
    uptime: Math.floor(process.uptime()),
    timestamp: new Date().toISOString()
  });
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function escapeHtml(text) {
  if (!text) return '';
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function getStatusDisplay(status) {
  switch (status) {
    case 'keldi':
      return { emoji: '✅', label: 'Keldi' };
    case 'kelmadi':
      return { emoji: '❌', label: 'Kelmadi' };
    case 'kechikdi':
      return { emoji: '⏱', label: 'Kechikdi' };
    case 'sababli':
      return { emoji: '📋', label: 'Sababli' };
    default:
      return { emoji: '❓', label: 'Belgilanmagan' };
  }
}

function formatUzbekDate(dateStr) {
  if (!dateStr) return '';
  const [y, m, d] = dateStr.split('-');
  const months = [
    'yanvar', 'fevral', 'mart', 'aprel', 'may', 'iyun',
    'iyul', 'avgust', 'sentabr', 'oktabr', 'noyabr', 'dekabr'
  ];
  const monthName = months[parseInt(m, 10) - 1] || m;
  return `${parseInt(d, 10)}-${monthName}, ${y}-yil`;
}

// ==========================================
// 1. TELEGRAM BOT INTEGRATSIYASI
// ==========================================
let bot = null;
let botUsername = '';

if (BOT_TOKEN && BOT_TOKEN.trim() !== '') {
  try {
    bot = new Telegraf(BOT_TOKEN);

    bot.telegram.getMe().then((me) => {
      botUsername = me.username;
      console.log(`🤖 Telegram Bot faol: @${botUsername}`);

      bot.telegram.setChatMenuButton({
        menu_button: {
          type: 'web_app',
          text: 'EduMemory',
          web_app: { url: WEBAPP_URL }
        }
      }).catch((e) => console.warn('setChatMenuButton xatosi:', e.message));

      bot.telegram.setMyCommands([
        { command: 'start', description: 'Tizimni ishga tushirish / Yangilash' },
        { command: 'jadval', description: '9-A dars jadvali (raspisaniya)' },
        { command: 'holat', description: 'Bugungi davomat ko‘rsatkichi' },
        { command: 'admin', description: 'Boshqaruv paneli' },
        { command: 'yordam', description: 'Qo‘llanma va yordam' }
      ]).catch((e) => console.warn('setMyCommands xatosi:', e.message));
    }).catch((err) => {
      console.warn('⚠️ Bot getMe xatosi:', err.message);
    });

    // ==========================================
    // MENYU TUGMALARI (REPLY KEYBOARDS)
    // ==========================================
    // 1. Hali raqami tasdiqlanmagan foydalanuvchi uchun
    function getUnverifiedKeyboard() {
      return {
        keyboard: [
          [{ text: '📱 Telefon raqamimni tasdiqlash', request_contact: true }]
        ],
        resize_keyboard: true,
        one_time_keyboard: false
      };
    }

    // 2. Raqami tasdiqlangan ota-ona uchun
    function getParentKeyboard() {
      return {
        keyboard: [
          [{ text: '📊 Farzandim davomati' }, { text: '📅 Dars jadvali' }],
          [{ text: '📱 Raqamni yangilash', request_contact: true }]
        ],
        resize_keyboard: true,
        one_time_keyboard: false
      };
    }

    // 3. O'qituvchi uchun (faqat o'z biriktirilgan sinfi)
    function getTeacherKeyboard(webAppUrl, classId, className) {
      const clsName = className || '9-A';
      const url = `${webAppUrl}?role=teacher&classId=${classId || ''}&class=${encodeURIComponent(clsName)}`;
      return {
        keyboard: [
          [{ text: `📝 Fan davomatini kiritish (${clsName})`, web_app: { url } }],
          [{ text: '📊 Bugungi monitoring' }, { text: '📥 Oylik Excel hisobot' }],
          [{ text: '📢 Ota-onalarga taklifnoma' }, { text: '📅 Dars jadvali' }]
        ],
        resize_keyboard: true,
        one_time_keyboard: false
      };
    }

    // 4. Bosh Administrator / Zavuch uchun (monitoring va dars jadvali)
    function getAdminKeyboard(webAppUrl) {
      const url = `${webAppUrl}?role=admin`;
      return {
        keyboard: [
          [{ text: '👁️ Zavuch nazorati (Faqat ko‘rish)', web_app: { url } }],
          [{ text: '📊 Bugungi monitoring' }, { text: '📥 Oylik Excel hisobot' }],
          [{ text: '📢 Ota-onalarga taklifnoma' }, { text: '💾 Baza zaxirasi' }],
          [{ text: '⏸️ Pauza / Qayta yoqish' }, { text: '📅 Dars jadvali' }],
          [{ text: 'ℹ️ Yordam' }]
        ],
        resize_keyboard: true,
        one_time_keyboard: false
      };
    }

    // ==========================================
    // 0. TIZIM PAUZA HOLATIDA BO'LSA XABARLARNI FILTRLASH
    // ==========================================
    bot.use(async (ctx, next) => {
      const text = ctx.message?.text || '';
      // Admin va boshqaruv buyruqlari har doim ishlaydi
      if (text.startsWith('/resume') || text.startsWith('/pause') || text.startsWith('/admin') || text === '⏸️ Pauza / Qayta yoqish') {
        return next();
      }

      if (db.isSystemPaused()) {
        const staff = await db.getStaffByChatId(ctx.chat.id);
        if (staff && staff.role === 'admin') {
          return next(); // Zavuch/Admin uchun cheklov yo'q
        }

        return ctx.replyWithHTML(
          `⏸️ <b>EduMemory — 65-maktab Davomat Tizimi</b>\n\n` +
          `Tizim ma'muriyat tomonidan <b>vaqtincha to‘xtatilgan (pauza holatida)</b>.\n\n` +
          `Davomat kiritish va xabarnomalar vaqtincha to‘xtatib turilibdi. Tizim qayta faollashtirilganda xabar beriladi.`
        );
      }

      return next();
    });

    // ==========================================
    // 1. /START BUYRUG'I: FOYDALANUVCHI HOLATIGA KO'RA 3 XIL MENYU
    // ==========================================
    bot.start(async (ctx) => {
      try {
        const chatId = ctx.chat.id;
        const today = db.getTodayString();
        const webAppUrl = WEBAPP_URL;

        // 1. Bosh Admin yoki Sinf rahbari tekshiruvi
        const staff = await db.getStaffByChatId(chatId);
        if (staff) {
          if (staff.role === 'admin') {
            const adminTitle = staff.full_name ? escapeHtml(staff.full_name) : 'Bosh Administrator';
            return ctx.replyWithHTML(
              `🎓 <b>Assalomu alaykum, ${adminTitle}!</b>\n\n` +
              `Siz 65-maktab Zavuchi sifatida <b>9-A</b> sinfi davomatini va dars jarayonini to‘liq nazorat qilasiz.\n\n` +
              `📌 <b>Muhim eslatma:</b> Davomatni faqat sinf rahbari (Muhammadiyeva X.) kiritadi. Siz bu yerda ma'lumotlarni real vaqtda kuzatasiz.\n\n` +
              `👇 Quyidagi menyu orqali nazorat panelini yoki dars jadvalini oching:`,
              { reply_markup: getAdminKeyboard(webAppUrl) }
            );
          } else {
            return ctx.replyWithHTML(
              `👨‍🏫 <b>Assalomu alaykum, ${escapeHtml(staff.full_name)}!</b>\n\n` +
              `Siz <b>${escapeHtml(staff.class_name || '9-A sinf')}</b> rahbari/o‘qituvchisi sifatida tizimga ulangansiz.\n` +
              `Dars kunlari soat 08:00 dan 18:30 gacha davomatni kiritishingiz mumkin.\n\n` +
              `👇 Quyidagi tugma orqali davomatni oching:`,
              { reply_markup: getTeacherKeyboard(webAppUrl, staff.class_id, staff.class_name) }
            );
          }
        }

        // 2. Raqami tasdiqlangan Ota-ona tekshiruvi
        const students = await db.getStudentsByParentChatId(chatId, today);
        if (students && students.length > 0) {
          let msg = `✅ <b>Assalomu alaykum!</b>\n\n` +
            `Siz quyidagi o‘quvchi(lar)ning ota-onasi sifatida tizimga ulangansiz:\n\n`;

          for (const s of students) {
            msg += `▫️ <b>${escapeHtml(s.full_name)}</b> (${escapeHtml(s.class_name)})\n`;
          }

          msg += `\n🔔 Har kuni darslar tugagach (soat 18:30 da) davomat shaxsiy profilingizga avtomatik yuboriladi.\n` +
            `Farzandingizning bugungi davomatini bilish uchun pastdagi <b>"📊 Farzandim davomati"</b> tugmasini bosing:`;

          return ctx.replyWithHTML(msg, {
            reply_markup: getParentKeyboard()
          });
        }

        // 3. Hali raqami tasdiqlanmagan foydalanuvchi uchun
        const welcomeText =
          `Assalomu alaykum! <b>65-maktabning "EduMemory"</b> ` +
          `(9-A sinfi davomat tizimi) botiga xush kelibsiz.\n\n` +
          `Farzandingizning kunlik maktab davomati haqida shaxsiy Telegram profilingizga ` +
          `avtomatik xabarnomalar olish uchun quyidagi tugmani bosing va <b>telefon raqamingizni tasdiqlang</b>:`;

        return ctx.replyWithHTML(welcomeText, {
          reply_markup: getUnverifiedKeyboard()
        });
      } catch (err) {
        console.error('/start xatosi:', err);
        return ctx.reply('Xatolik yuz berdi. Iltimos, qayta /start buyrug‘ini yuboring.');
      }
    });

    // ==========================================
    // 2. KONTAKT QABUL QILISH (TASDIQLASH VA RAQAMNI YANGILASH)
    // ==========================================
    bot.on('contact', async (ctx) => {
      try {
        const contact = ctx.message.contact;
        if (!contact || !contact.phone_number) {
          return ctx.reply('Telefon raqami aniqlanmadi.');
        }

        // Xavfsizlik: Faqat foydalanuvchining o'z Telegram raqamini qabul qilish
        if (!contact.user_id || Number(contact.user_id) !== Number(ctx.from?.id)) {
          return ctx.replyWithHTML(
            `⛔ <b>Faqat o‘zingizning shaxsiy Telegram raqamingizni yuborishingiz mumkin!</b>\n\n` +
            `Boshqa odamning kontaktini uzatish taqiqlanadi. Pastdagi <b>"📱 Telefon raqamimni tasdiqlash"</b> tugmasini bosing.`
          );
        }

        const rawPhone = contact.phone_number;
        const chatId = ctx.chat.id;
        const webAppUrl = WEBAPP_URL;

        // 1. Xodimlar (Bosh Admin yoki Sinf rahbari) va ota-ona tekshiruvi
        const staffMember = await db.getStaffByPhone(rawPhone);
        const linkedStudents = await db.linkParentByPhone(rawPhone, chatId);

        if (staffMember) {
          await db.linkStaffByPhone(rawPhone, chatId);

          const parentNote = (linkedStudents && linkedStudents.length > 0)
            ? `\n\n👨‍👩‍👧 <i>Shuningdek, siz farzandingiz (${linkedStudents.map(s => escapeHtml(s.full_name)).join(', ')}) uchun ota-ona bildirishnomalariga ham ulandingiz.</i>`
            : '';

          if (staffMember.role === 'admin') {
            const adminTitle = staffMember.full_name ? escapeHtml(staffMember.full_name) : 'Bosh Administrator';
            return ctx.replyWithHTML(
              `👑 <b>Assalomu alaykum, ${adminTitle}!</b>\n\n` +
              `Sizning Telegram profilingiz tizimga muvaffaqiyatli biriktirildi.\n` +
              `Siz davomatni to‘liq boshqarish va monitoring qilish huquqiga egasiz.` +
              parentNote +
              `\n\n👇 Quyidagi menyudan foydalanishingiz mumkin:`,
              { reply_markup: getAdminKeyboard(webAppUrl) }
            );
          } else {
            return ctx.replyWithHTML(
              `👨‍🏫 <b>Assalomu alaykum, ${escapeHtml(staffMember.full_name)}!</b>\n\n` +
              `Siz <b>${escapeHtml(staffMember.class_name || '9-A sinf')}</b> o‘qituvchisi/rahbari sifatida tizimga muvaffaqiyatli ulandingiz.\n` +
              `Dars kunlari soat 08:00 dan 18:30 gacha davomatni belgilashingiz mumkin.` +
              parentNote +
              `\n\n👇 Quyidagi tugma orqali davomatni oching:`,
              { reply_markup: getTeacherKeyboard(webAppUrl, staffMember.class_id, staffMember.class_name) }
            );
          }
        }

        // 2. Faqat ota-onalar tekshiruvi
        if (linkedStudents && linkedStudents.length > 0) {
          let msg = `✅ <b>Tabriklaymiz! Telefon raqamingiz muvaffaqiyatli tasdiqlandi.</b>\n\n` +
                    `Siz quyidagi o‘quvchi(lar)ning ota-onasi sifatida tizimga biriktirildingiz:\n\n`;

          for (const s of linkedStudents) {
            msg += `▫️ <b>${escapeHtml(s.full_name)}</b> (${escapeHtml(s.class_name)})\n`;
          }

          msg += `\n🔔 Har kuni darslar tugagach (soat 18:30 da) davomat shaxsiy profilingizga avtomatik yuboriladi.\n` +
                 `Quyidagi menyu orqali istalgan vaqtda farzandingiz davomatini tekshirishingiz mumkin:`;

          return ctx.replyWithHTML(msg, {
            reply_markup: getParentKeyboard()
          });
        } else {
          return ctx.replyWithHTML(
            `❌ <b>Siz yuborgan telefon raqami maktab ro‘yxatida topilmadi.</b>\n\n` +
            `Raqam: <b>${escapeHtml(rawPhone)}</b>\n\n` +
            `Iltimos, farzandingizning <b>sinf rahbariga</b> murojaat qiling va telefon raqamingiz to‘g‘ri kiritilganligini tekshirtiring. ` +
            `O‘qituvchi raqamingizni tizimga kiritgach, qayta kontakt yuborsangiz darhol ulanasiz.`,
            {
              reply_markup: getUnverifiedKeyboard()
            }
          );
        }
      } catch (err) {
        console.error('Contact error:', err);
        ctx.reply('Kontaktni tekshirishda xatolik yuz berdi. Qayta urinib ko‘ring.');
      }
    });

    // ==========================================
    // 3. TUGMALAR VA BUYRUQLAR HANDLERLARI
    // ==========================================

    // A. DAVOMAT VA MONITORING HOLATI (/holat va tugmalar)
    function formatParentLessonsHtml(lessons) {
      if (!lessons || lessons.length === 0) return '';
      let out = '';
      for (const l of lessons) {
        const stInfo = getStatusDisplay(l.status);
        const title = l.lesson_order > 0
          ? `${l.lesson_order}-dars${l.subject ? ` (${escapeHtml(l.subject)})` : ''}`
          : 'Umumiy davomat';
        out += `   • ${title}: ${stInfo.emoji} <b>${stInfo.label}</b>${l.reason ? ` — <i>${escapeHtml(l.reason)}</i>` : ''}\n`;
      }
      return out;
    }

    async function handleHolat(ctx) {
      try {
        const today = db.getTodayString();
        const webAppUrl = WEBAPP_URL;
        const staff = await db.getStaffByChatId(ctx.chat.id);
        const students = await db.getStudentsByParentChatId(ctx.chat.id, today);

        // 1. Agar xodim (Admin yoki Sinf rahbari) bo'lsa
        if (staff) {
          const summary = await db.getClassAttendanceSummary(today);
          const windowInfo = db.checkAttendanceWindow(today);

          let text = `📊 <b>65-MAKTAB | BUGUNGI DAVOMAT MONITORINGI</b>\n`;
          text += `📅 <b>Sana:</b> ${formatUzbekDate(today)}\n`;
          text += `⏱ <b>Vaqt rejimi:</b> ${windowInfo.isFrozen ? `🔒 Muzlatilgan (${escapeHtml(windowInfo.reason || '18:30 yakunlangan')})` : '🔓 Ochiq (08:00 - 18:30)'}\n`;
          text += `━━━━━━━━━━━━━━━━━━━━\n\n`;

          let totalStudents = 0;
          let totalMarked = 0;

          for (const c of summary) {
            totalStudents += c.student_count;
            totalMarked += c.marked_count;

            let statusBadge = '';
            if (c.status === 'completed') {
              statusBadge = '✅ To‘liq kiritilgan';
            } else if (c.status === 'partial') {
              statusBadge = '⏱ Qisman kiritilgan';
            } else {
              statusBadge = '❌ Kiritilmagan';
            }

            text += `🏫 <b>${escapeHtml(c.name)}-sinf:</b> ${statusBadge}\n`;
            text += `   👥 O‘quvchilar: <b>${c.student_count}</b> ta | Belgilandi: <b>${c.marked_count}</b> ta\n\n`;
          }

          text += `━━━━━━━━━━━━━━━━━━━━\n`;
          text += `📈 <b>Jami ko‘rsatkich:</b> ${totalMarked} / ${totalStudents} o‘quvchi belgilandi\n`;
          text += `📤 <b>Avtomat xabarnoma:</b> Soat 18:30 da avtomatik yuboriladi`;

          if (students && students.length > 0) {
            text += `\n\n👨‍👩‍👧 <b>Farzandingiz davomati:</b>\n`;
            for (const s of students) {
              const stInfo = s.status ? getStatusDisplay(s.status) : null;
              text += `▫️ <b>${escapeHtml(s.full_name)}</b> (${escapeHtml(s.class_name)}): ${stInfo ? `${stInfo.emoji} ${stInfo.label}` : '⏳ Kiritilmagan'}\n`;
            }
          }

          const keyboard = staff.role === 'admin'
            ? getAdminKeyboard(webAppUrl)
            : getTeacherKeyboard(webAppUrl, staff.class_id, staff.class_name);

          return ctx.replyWithHTML(text, { reply_markup: keyboard });
        }

        // 2. Agar ota-ona bo'lsa
        if (students && students.length > 0) {
          let message = `🔔 <b>65-MAKTAB | FARZANDINGIZ DAVOMATI</b>\n`;
          message += `📅 <b>Sana:</b> ${formatUzbekDate(today)}\n`;
          message += `━━━━━━━━━━━━━━━━━━━━\n\n`;

          for (const s of students) {
            message += `👤 <b>O‘quvchi:</b> ${escapeHtml(s.full_name)}\n`;
            message += `🏫 <b>Sinf:</b> ${escapeHtml(s.class_name)}\n`;

            if (s.status) {
              const statusInfo = getStatusDisplay(s.status);
              message += `📊 <b>Umumiy holat:</b> ${statusInfo.emoji} <b>${statusInfo.label}</b>\n`;
              if (s.lessons && s.lessons.length > 0 && (s.lessons.length > 1 || s.lessons[0].lesson_order > 0)) {
                message += formatParentLessonsHtml(s.lessons);
              } else if (s.reason) {
                message += `📝 <b>Izoh:</b> <i>${escapeHtml(s.reason)}</i>\n`;
              }
            } else {
              message += `📊 <b>Holat:</b> ⏳ <i>Bugungi davomat hali o‘qituvchi tomonidan kiritilmadi (soat 18:30 gacha kiritiladi, 18:30 da esa hisobot yuboriladi)</i>\n`;
            }
            message += `\n`;
          }

          message += `━━━━━━━━━━━━━━━━━━━━\n`;
          message += `<i>Farzandingiz ta'lim-tarbiyasiga befarq bo'lmaganingiz uchun tashakkur!</i>`;

          return ctx.replyWithHTML(message, { reply_markup: getParentKeyboard() });
        }

        // 3. Hali tasdiqlanmagan foydalanuvchi
        return ctx.replyWithHTML(
          `ℹ️ <b>Siz hali tizimda tasdiqlanmagansiz.</b>\n\n` +
          `Iltimos, pastdagi <b>"📱 Telefon raqamimni tasdiqlash"</b> tugmasini bosing:`,
          { reply_markup: getUnverifiedKeyboard() }
        );
      } catch (err) {
        console.error('Holat error:', err);
        ctx.reply('Ma\'lumotlarni olishda xatolik yuz berdi.');
      }
    }

    bot.command('holat', handleHolat);
    bot.hears(['📊 Farzandim davomati', '📊 Bugungi monitoring', '📊 Bugungi holat'], handleHolat);

    // B. QO'LLANMA VA YORDAM (/yordam va 'ℹ️ Yordam')
    async function handleYordam(ctx) {
      try {
        const today = db.getTodayString();
        const webAppUrl = WEBAPP_URL;
        const staff = await db.getStaffByChatId(ctx.chat.id);

        if (staff) {
          const isBoss = staff.role === 'admin';
          const helpText =
            `ℹ️ <b>EduMemory — 65-maktab Davomat Tizimi</b>\n\n` +
            `📌 <b>Qoidalar va vaqt tartibi (Abetdan keyingi 2-smena):</b>\n` +
            `• <b>08:00 - 18:30</b>: Sinf rahbarlari davomatni kiritish va saqlash oynasi.\n` +
            `• <b>18:30</b>: Tizim davomatni avtomatik muzlatadi (tahrirlash qulflanadi).\n` +
            `• <b>18:30</b>: Ulangan barcha ota-onalar profiliga kunlik hisobot avtomat yuboriladi.\n\n` +
            `🔐 <b>Avtomatik kirish:</b> Hech qanday PIN-kod kiritish shart emas, tizim sizni Telegram orqali taniydi.\n\n` +
            `📞 <b>Bosh Administrator:</b> ${escapeHtml(ADMIN_PHONE)}\n` +
            `🌐 <b>Mini App manzili:</b> ${webAppUrl}`;

          const keyboard = isBoss
            ? getAdminKeyboard(webAppUrl)
            : getTeacherKeyboard(webAppUrl, staff.class_id, staff.class_name);

          return ctx.replyWithHTML(helpText, { reply_markup: keyboard });
        }

        const students = await db.getStudentsByParentChatId(ctx.chat.id, today);
        if (students && students.length > 0) {
          const parentHelp =
            `ℹ️ <b>EduMemory — Ota-onalar uchun ma‘lumot</b>\n\n` +
            `• Farzandingizning davomati har kuni darslar tugagach, soat <b>18:30 da</b> shaxsiy profilingizga avtomatik yuboriladi.\n` +
            `• Kun davomida istalgan vaqtda <b>"📊 Farzandim davomati"</b> tugmasi orqali joriy holatni tekshirishingiz mumkin.\n` +
            `• Agar telefon raqamingiz o‘zgarsa, <b>"📱 Raqamni yangilash"</b> tugmasini bosing.\n\n` +
            `📞 Savollar bo‘yicha sinf rahbariga yoki maktab ma‘muriyatiga murojaat qiling.`;

          return ctx.replyWithHTML(parentHelp, { reply_markup: getParentKeyboard() });
        }

        return ctx.replyWithHTML(
          `ℹ️ <b>EduMemory — 65-maktab Davomat Tizimi</b>\n\n` +
          `Farzandingiz davomati haqida xabardor bo‘lish uchun iltimos, pastdagi tugma orqali telefon raqamingizni tasdiqlang:`,
          { reply_markup: getUnverifiedKeyboard() }
        );
      } catch (err) {
        console.error('Yordam error:', err);
        ctx.reply('Ma\'lumotni olishda xatolik yuz berdi.');
      }
    }

    bot.command('yordam', handleYordam);
    bot.hears('ℹ️ Yordam', handleYordam);

    // C. DARS JADVALI (RASPISANIYA) — /jadval VA '📅 Dars jadvali'
    async function resolveChatClassId(chatId) {
      const staff = await db.getStaffByChatId(chatId);
      if (staff && staff.class_id) return staff.class_id;
      const students = await db.getStudentsByParentChatId(chatId, db.getTodayString());
      if (students && students.length > 0 && students[0].class_id) return students[0].class_id;
      const classes = await db.getAllClasses();
      return classes[0]?.id || 1;
    }

    async function sendOrEditTimetable(ctx, dayNum, isEdit = false, targetClassId = null) {
      const classId = targetClassId || await resolveChatClassId(ctx.chat.id);
      const clsObj = await db.getClassById(classId);
      const className = clsObj ? clsObj.name : '9-A';
      const lessons = await db.getTimetable(classId, dayNum);
      const dayName = db.DAY_NAMES_UZ[dayNum] || 'Dushanba';

      let text = `📅 <b>65-MAKTAB | ${escapeHtml(className)} SINFI DARS JADVALI</b>\n`;
      text += `📆 <b>Kun:</b> ${dayName.toUpperCase()}\n`;
      text += `⏰ <b>Dars vaqtlari (2-smena):</b> 13:15 - 18:15\n`;
      text += `━━━━━━━━━━━━━━━━━━━━\n\n`;

      if (!lessons || lessons.length === 0) {
        text += `<i>Bu kunga darslar belgilanmagan.</i>\n`;
      } else {
        const orderEmojis = { 1: '1️⃣', 2: '2️⃣', 3: '3️⃣', 4: '4️⃣', 5: '5️⃣', 6: '6️⃣' };
        for (const item of lessons) {
          const emo = orderEmojis[item.lesson_order] || '🔹';
          const timeStr = (item.start_time && item.end_time) ? `${item.start_time} - ${item.end_time}` : '';
          text += `${emo} <b>${item.lesson_order}-dars: ${escapeHtml(item.subject)}</b>\n`;
          if (timeStr) text += `   ⏰ <i>${timeStr}</i>\n`;
          if (item.teacher_name) text += `   👤 <i>${escapeHtml(item.teacher_name)}</i>\n`;
          text += `\n`;
        }
      }

      text += `━━━━━━━━━━━━━━━━━━━━\n`;
      text += `👇 Kerakli kunni tanlang yoki to‘liq haftani ko‘ring:`;

      const daysShort = [
        { id: 1, name: 'Du' },
        { id: 2, name: 'Se' },
        { id: 3, name: 'Chor' },
        { id: 4, name: 'Pay' },
        { id: 5, name: 'Jum' },
        { id: 6, name: 'Shan' }
      ];

      const row1 = daysShort.slice(0, 3).map(d => ({
        text: (d.id === dayNum ? `📍 ${d.name}` : d.name),
        callback_data: `jadval_${classId}_${d.id}`
      }));
      const row2 = daysShort.slice(3, 6).map(d => ({
        text: (d.id === dayNum ? `📍 ${d.name}` : d.name),
        callback_data: `jadval_${classId}_${d.id}`
      }));
      const row3 = [
        { text: '📋 Haftalik to‘liq jadval', callback_data: `jadval_week_${classId}` }
      ];

      const extra = {
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [row1, row2, row3]
        }
      };

      if (isEdit && ctx.callbackQuery) {
        try {
          return await ctx.editMessageText(text, extra);
        } catch (e) {
          return await ctx.replyWithHTML(text, extra);
        }
      } else {
        return await ctx.replyWithHTML(text, extra);
      }
    }

    async function sendOrEditWeekTimetable(ctx, isEdit = false, targetClassId = null) {
      const classId = targetClassId || await resolveChatClassId(ctx.chat.id);
      const clsObj = await db.getClassById(classId);
      const className = clsObj ? clsObj.name : '9-A';
      const allLessons = await db.getTimetable(classId);

      let text = `📋 <b>65-MAKTAB | ${escapeHtml(className)} HAFTALIK DARS JADVALI (2-SMENA)</b>\n`;
      text += `⏰ Darslar boshlanishi: <b>13:15</b> | Yakunlanishi: <b>18:15</b>\n`;
      text += `━━━━━━━━━━━━━━━━━━━━\n\n`;

      for (let d = 1; d <= 6; d++) {
        const dayLessons = allLessons.filter(l => l.day_of_week === d);
        const dayName = db.DAY_NAMES_UZ[d];
        text += `🔹 <b>${dayName.toUpperCase()}:</b>\n`;
        if (dayLessons.length === 0) {
          text += `   <i>Darslar yo‘q</i>\n\n`;
          continue;
        }
        for (const l of dayLessons) {
          const time = l.start_time ? `(${l.start_time}) ` : '';
          text += `   <b>${l.lesson_order}.</b> ${time}${escapeHtml(l.subject)} — <i>${escapeHtml(l.teacher_name || '')}</i>\n`;
        }
        text += `\n`;
      }

      text += `━━━━━━━━━━━━━━━━━━━━\n`;
      text += `👇 Kunbay ko‘rishga o‘tish:`;

      const daysShort = [
        { id: 1, name: 'Du' },
        { id: 2, name: 'Se' },
        { id: 3, name: 'Chor' },
        { id: 4, name: 'Pay' },
        { id: 5, name: 'Jum' },
        { id: 6, name: 'Shan' }
      ];

      const row1 = daysShort.slice(0, 3).map(d => ({ text: d.name, callback_data: `jadval_${classId}_${d.id}` }));
      const row2 = daysShort.slice(3, 6).map(d => ({ text: d.name, callback_data: `jadval_${classId}_${d.id}` }));

      const extra = {
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [row1, row2]
        }
      };

      if (isEdit && ctx.callbackQuery) {
        try {
          return await ctx.editMessageText(text, extra);
        } catch (e) {
          return await ctx.replyWithHTML(text, extra);
        }
      } else {
        return await ctx.replyWithHTML(text, extra);
      }
    }

    async function handleJadval(ctx) {
      try {
        const dayNow = db.getTashkentTimeParts().dayOfWeek;
        const currentDay = (dayNow >= 1 && dayNow <= 6) ? dayNow : 1;
        await sendOrEditTimetable(ctx, currentDay, false);
      } catch (err) {
        console.error('handleJadval xatosi:', err);
        ctx.reply('Dars jadvalini olishda xatolik yuz berdi.');
      }
    }

    bot.command('jadval', handleJadval);
    bot.hears('📅 Dars jadvali', handleJadval);

    bot.action(/^jadval_(\d+)_(\d)$/, async (ctx) => {
      try {
        await ctx.answerCbQuery().catch(() => {});
        const classId = parseInt(ctx.match[1], 10);
        const day = parseInt(ctx.match[2], 10);
        await sendOrEditTimetable(ctx, day, true, classId);
      } catch (err) {
        console.error('bot.action jadval error:', err);
      }
    });

    bot.action(/^jadval_(\d)$/, async (ctx) => {
      try {
        await ctx.answerCbQuery().catch(() => {});
        const day = parseInt(ctx.match[1], 10);
        await sendOrEditTimetable(ctx, day, true);
      } catch (err) {
        console.error('bot.action jadval error:', err);
      }
    });

    bot.action(/^jadval_week(?:_(\d+))?$/, async (ctx) => {
      try {
        await ctx.answerCbQuery().catch(() => {});
        const classId = ctx.match[1] ? parseInt(ctx.match[1], 10) : null;
        await sendOrEditWeekTimetable(ctx, true, classId);
      } catch (err) {
        console.error('bot.action jadval_week error:', err);
      }
    });

    // D. ADMIN BOSHQARUV PANEL BUYRUG'I
    bot.command('admin', async (ctx) => {
      const chatId = ctx.chat.id;
      const webAppUrl = process.env.WEBAPP_URL || WEBAPP_URL;

      const staff = await db.getStaffByChatId(chatId);
      if (staff && staff.role === 'admin') {
        const adminTitle = staff.full_name ? escapeHtml(staff.full_name) : 'Bosh Administrator';
        return ctx.replyWithHTML(
          `👑 <b>${adminTitle} — Boshqaruv Paneli</b>\n\n` +
          `Sizga barcha boshqaruv va monitoring tugmalari faol:\n` +
          `• 9-A sinfi davomati\n` +
          `• O‘qituvchilar va sinf rahbarlari\n` +
          `• Ota-onalar xabarnomalari`,
          { reply_markup: getAdminKeyboard(webAppUrl) }
        );
      }

      if (staff && staff.role === 'teacher') {
        return ctx.replyWithHTML(
          `👨‍🏫 <b>Assalomu alaykum, ${escapeHtml(staff.full_name)}!</b>\n\n` +
          `Siz <b>${escapeHtml(staff.class_name || '9-sinf')}</b> rahbari sifatida tizimga ulangansiz:`,
          { reply_markup: getTeacherKeyboard(webAppUrl, staff.class_id, staff.class_name) }
        );
      }

      return ctx.replyWithHTML(
        `👑 <b>EduMemory — Administrator / Zavuch Paneli</b>\n\n` +
        `Tizimga Ma‘muriyat (Bosh Admin yoki Zavuch) sifatida ulanish uchun pastdagi <b>"📱 Telefon raqamimni tasdiqlash"</b> tugmasini bosing.\n\n` +
        `<i>Telefon raqamingiz tizimda Bosh Administrator yoki Zavuch sifatida ro‘yxatga olingan bo‘lishi lozim.</i>`,
        { reply_markup: getUnverifiedKeyboard() }
      );
    });

    // E. OYLIK EXCEL HISOBOTNI TELEGRAMDA TO'G'RIDAN-TO'G'RI YUKLAB OLISH
    async function handleExcelExport(ctx) {
      try {
        const staff = await db.getStaffByChatId(ctx.chat.id);
        if (!staff) {
          return ctx.reply('Kechirasiz, ushbu amal faqat maktab xodimlari (o‘qituvchilar va zavuch) uchun.');
        }

        const classes = await db.getAllClasses();
        const targetClass = classes.find(c => c.id === staff.class_id) || classes[0];
        if (!targetClass) {
          return ctx.reply('Hech qanday sinf topilmadi.');
        }

        const month = db.getTodayString().slice(0, 7);
        const exportData = await db.getMonthAttendanceForExport(targetClass.id, month);

        if (!exportData || !exportData.students || exportData.students.length === 0) {
          return ctx.reply(`"${targetClass.name}" sinfida hozircha o‘quvchilar ro‘yxati mavjud emas.`);
        }

        const { buffer, filename } = buildMonthlyExcelBuffer(exportData, month);

        await ctx.replyWithDocument(
          { source: buffer, filename: filename },
          { caption: `📊 <b>65-MAKTAB | OYLIK DAVOMAT JURNALI</b>\n\n🏫 Sinf: <b>${escapeHtml(exportData.class.name)}</b>\n📅 Oy: <b>${escapeHtml(month)}</b>\n👥 O‘quvchilar soni: <b>${exportData.students.length}</b> ta\n\n<i>Faylni Excel orqali ochib ko‘rishingiz yoki chop etishingiz mumkin.</i>`, parse_mode: 'HTML' }
        );
      } catch (err) {
        console.error('Bot Excel export error:', err);
        ctx.reply('Excel tayyorlashda xatolik: ' + err.message);
      }
    }

    bot.command('excel', handleExcelExport);
    bot.hears(['📥 Oylik Excel hisobot', '📊 Excel hisobot', '/excel'], handleExcelExport);

    // F. OTA-ONALARGA GURUHGA YUBORISH UCHUN TAYYOR TAKLIFNOMA
    async function handleTaklif(ctx) {
      try {
        const botUser = botUsername || 'EduMemorBot';
        const msg = 
          `📢 <b>65-MAKTAB | OTA-ONALAR GURUHIGA YUBORISH UCHUN RASMIY XABAR:</b>\n` +
          `━━━━━━━━━━━━━━━━━━━━\n\n` +
          `<b>Hurmatli ota-onalar!</b>\n\n` +
          `Maktabimizda o‘quvchilarning har bir darsdagi davomatini real vaqtda kuzatish tizimi ishga tushirildi.\n\n` +
          `Farzandingiz darslarga kirdi-kirmaganini har kuni avtomatik bilib turish uchun quyidagi 3 ta amalni bajaring:\n\n` +
          `1️⃣ Botga kiring 👉 @${botUser}\n` +
          `2️⃣ Pastdagi <b>/start</b> tugmasini bosing\n` +
          `3️⃣ Chiqadigan <b>«📱 Telefon raqamimni tasdiqlash»</b> tugmasini bosing\n\n` +
          `<i>(Eslatma: Botga sinf rahbariga bergan o‘z telefon raqamingiz orqali kiring. Tizim sizni avtomatik taniydi va farzandingizga ulaydi!)</i>\n\n` +
          `━━━━━━━━━━━━━━━━━━━━\n` +
          `👉 <i>Ushbu xabarni nusxalab (yoki Uzatish / Forward orqali) sinf ota-onalar guruhiga yuboring!</i>`;

        await ctx.replyWithHTML(msg);
      } catch (err) {
        console.error('Taklif error:', err);
      }
    }

    bot.command('taklif', handleTaklif);
    bot.hears('📢 Ota-onalarga taklifnoma', handleTaklif);

    // G. BAZA ZAXIRASI (BACKUP JSON)
    async function handleBackup(ctx) {
      try {
        const staff = await db.getStaffByChatId(ctx.chat.id);
        if (!staff || staff.role !== 'admin') {
          return ctx.reply('Kechirasiz, baza zaxirasini olish faqat Bosh Administrator / Zavuchga ruxsat etilgan.');
        }

        const data = await db.exportBackup();
        const dateStr = db.getTodayString();
        const buffer = Buffer.from(JSON.stringify(data, null, 2), 'utf-8');
        const filename = `edumemory_backup_${dateStr}.json`;

        await ctx.replyWithDocument(
          { source: buffer, filename: filename },
          { caption: `💾 <b>65-MAKTAB | BAZA ZAXIRA NUSXASI</b>\n\n📅 Sana: <b>${dateStr}</b>\n📦 Barcha o‘quvchilar, o‘qituvchilar va dars jadvali to‘liq saqlandi.`, parse_mode: 'HTML' }
        );
      } catch (err) {
        console.error('Backup error:', err);
        ctx.reply('Zaxira olishda xatolik: ' + err.message);
      }
    }

    bot.command('backup', handleBackup);
    bot.hears('💾 Baza zaxirasi', handleBackup);

    // H. TIZIMNI PAUZA VA QAYTA ISHGA TUSHIRISH
    async function toggleSystemPause(ctx, targetState = null) {
      const staff = await db.getStaffByChatId(ctx.chat.id);
      if (!staff || staff.role !== 'admin') {
        return ctx.reply('Faqat Bosh Administrator yoki Zavuch bu amalni bajara oladi.');
      }
      const newState = (targetState !== null) ? targetState : !db.isSystemPaused();
      await db.setSystemPaused(newState);

      if (newState) {
        return ctx.replyWithHTML(
          `⏸️ <b>Tizim muvaffaqiyatli PAUZA holatiga o‘tkazildi!</b>\n\n` +
          `• Telegram boti vaqtinchalik pauza rejimida.\n` +
          `• Ota-onalarga avtomat xabarlar yuborilishi to‘xtatildi.\n` +
          `• Veb-dasturda davomat kiritish vaqtincha muzlatildi.\n\n` +
          `▶️ <i>Qayta yoqish uchun:</i> /resume <i>buyrug‘ini yoki «⏸️ Pauza / Qayta yoqish» tugmasini bosing.</i>`
        );
      } else {
        return ctx.replyWithHTML(
          `▶️ <b>Tizim qayta ISHGA TUSHIRILDI va faollashtirildi!</b>\n\n` +
          `• Telegram boti yana to‘liq ishlamoqda.\n` +
          `• Davomat kiritish va xabarnomalar faol.`
        );
      }
    }

    bot.command('pause', (ctx) => toggleSystemPause(ctx, true));
    bot.command('resume', (ctx) => toggleSystemPause(ctx, false));
    bot.hears('⏸️ Pauza / Qayta yoqish', (ctx) => toggleSystemPause(ctx));

    // ==========================================
    // 4. BOTNI ISHGA TUSHIRISH (WEBHOOK / POLLING)
    // ==========================================
    if (WEBAPP_URL && WEBAPP_URL.startsWith('https://')) {
      const webhookUrl = `${WEBAPP_URL}/telegram-webhook`;
      bot.telegram.setWebhook(webhookUrl, { drop_pending_updates: false })
        .then(() => {
          console.log(`🚀 Telegram Webhook muvaffaqiyatli ulandi: ${webhookUrl}`);
        })
        .catch((err) => {
          console.warn(`⚠️ Webhook o'rnatishda xatolik (${err.message}), polling ga o'tilmoqda...`);
          bot.launch().catch((e) => console.error('❌ Bot launch xatosi:', e.message));
        });
    } else {
      bot.telegram.deleteWebhook().catch(() => {}).then(() => {
        bot.launch().catch((err) => {
          console.error('❌ Bot launch xatosi:', err.message);
        });
      });
    }

    process.once('SIGINT', () => bot && bot.stop('SIGINT'));
    process.once('SIGTERM', () => bot && bot.stop('SIGTERM'));

  } catch (err) {
    console.error('⚠️ Telegraf xatosi:', err.message);
  }
}

// ==========================================
// 2. QAT'IY 18:30 CRON JOB VA AVTOMAT DISPATCH
// ==========================================
async function runDailyAttendanceDispatch() {
  if (db.isSystemPaused()) {
    console.log('⏸️ [PAUSED] Tizim pauzada bo‘lgani sababli 18:30 avtomat xabarnomasi yuborilmadi.');
    return;
  }

  const today = db.getTodayString();
  console.log(`⏰ [CRON 18:30] ${today} sanasi uchun 9-A xabarnomasi boshlandi.`);

  // 1. TAKRORIY XABARLARNI BLOKLASH
  const alreadyDispatched = await db.isDailyDispatched(today);
  if (alreadyDispatched) {
    console.log(`⚠️ [CRON 18:30] ${today} sanasi uchun xabarlar allaqachon yuborilgan! Qayta yuborish to‘xtatildi.`);
    return;
  }

  // 2. DAVOMAT QILINMAGAN SINFLAR NAZORATI (9-A)
  const unmarkedClasses = await db.getUnmarkedClassesToday(today);
  const unmarkedNames = unmarkedClasses.map(c => c.name);

  if (unmarkedClasses.length > 0) {
    console.warn(`⚠️ [CRON 18:30] Bugun davomat kiritilmagan sinflar:`, unmarkedNames.join(', '));

    // Bosh Administratorga ogohlantirish yuborish
    const adminChatIds = await db.getAdminChatIds();
    if (bot && adminChatIds.length > 0) {
      for (const cls of unmarkedClasses) {
        const adminAlert = 
          `⚠️ <b>DIQQAT! 65-MAKTAB MA'MURIYATI NAZORATIGA:</b>\n\n` +
          `Bugun <b>${escapeHtml(cls.name)}</b> sinfi davomati o‘qituvchi tomonidan kiritilmadi!\n` +
          `❌ Ota-onalarga xabar bormadi.\n\n` +
          `📅 Sana: ${today}\n` +
          `⏱ Dedlayn: 18:30 da yakunlangan.`;

        for (const chatId of adminChatIds) {
          try {
            await bot.telegram.sendMessage(chatId, adminAlert, { parse_mode: 'HTML' });
            await sleep(MESSAGE_DELAY_MS);
          } catch (err) {
            console.error(`❌ Admin alert xatosi (${chatId}):`, err.message);
          }
        }
      }
    }
  }

  // 3. OTA-ONALARGA BUGUNGI DAVOMAT XABARNOMASINI YUBORISH
  if (!bot) {
    console.warn('⚠️ Telegram bot mavjud emas.');
    await db.recordDailyDispatch({
      date: today,
      total_sent: 0,
      total_failed: 0,
      unmarked_classes: unmarkedNames,
      status: 'completed'
    });
    return;
  }

  const pendingList = await db.getPendingNotifications(today);
  console.log(`📤 [CRON 18:30] ${today} bo‘yicha yuboriladigan xabarlar soni: ${pendingList.length} ta.`);

  let sent = 0;
  let failed = 0;
  const notifiedIds = [];

  for (const item of pendingList) {
    const statusInfo = getStatusDisplay(item.status);
    let lessonsBlock = '';
    if (item.lessons && item.lessons.length > 0 && (item.lessons.length > 1 || item.lessons[0].lesson_order > 0)) {
      lessonsBlock = '\n📚 <b>Darslar kesimida:</b>\n';
      for (const l of item.lessons) {
        const lInfo = getStatusDisplay(l.status);
        const title = l.lesson_order > 0
          ? `${l.lesson_order}-dars${l.subject ? ` (${escapeHtml(l.subject)})` : ''}`
          : 'Umumiy';
        lessonsBlock += `   • ${title}: ${lInfo.emoji} ${lInfo.label}${l.reason ? ` — <i>${escapeHtml(l.reason)}</i>` : ''}\n`;
      }
    }

    const messageText = 
      `🔔 <b>65-MAKTAB | DAVOMAT HISOBOTI</b>\n\n` +
      `👤 <b>O'quvchi:</b> ${escapeHtml(item.full_name)}\n` +
      `🏫 <b>Sinf:</b> ${escapeHtml(item.class_name)}\n` +
      `📅 <b>Sana:</b> ${formatUzbekDate(item.date)}\n` +
      `📊 <b>Umumiy holat:</b> ${statusInfo.emoji} <b>${statusInfo.label}</b>\n` +
      (item.reason && !lessonsBlock ? `📝 <b>Izoh:</b> <i>${escapeHtml(item.reason)}</i>\n` : '') +
      lessonsBlock +
      `━━━━━━━━━━━━━━━━━━━━\n` +
      `<i>Farzandingiz ta'lim-tarbiyasiga befarq bo'lmaganingiz uchun tashakkur!</i>`;

    try {
      await bot.telegram.sendMessage(item.parent_chat_id, messageText, {
        parse_mode: 'HTML'
      });
      sent++;
      if (Array.isArray(item.attendance_ids)) {
        notifiedIds.push(...item.attendance_ids);
      } else if (item.attendance_id) {
        notifiedIds.push(item.attendance_id);
      }
    } catch (err) {
      failed++;
      console.error(`❌ Xabar yuborilmadi (Chat ID: ${item.parent_chat_id}):`, err.message);
    }

    if (MESSAGE_DELAY_MS > 0) {
      await sleep(MESSAGE_DELAY_MS);
    }
  }

  if (notifiedIds.length > 0) {
    await db.markAttendanceAsNotified(notifiedIds);
  }

  // 4. daily_dispatches jadvaliga qayd etish
  await db.recordDailyDispatch({
    date: today,
    total_sent: sent,
    total_failed: failed,
    unmarked_classes: unmarkedNames,
    status: 'completed'
  });

  console.log(`✅ [CRON 18:30] ${today} sanasi uchun xabarlar yakunlandi. Yuborildi: ${sent}, Xato: ${failed}.`);
}

// Har kuni Dushanba-Shanba soat 18:30 da (Asia/Tashkent - Abetdan keyingi darslar yakunlangach)
const rawCron = (process.env.CRON_SCHEDULE || '').trim();
const cronSchedule = (rawCron && rawCron !== '0 14 * * 1-6') ? rawCron : '30 18 * * 1-6';

cron.schedule(
  cronSchedule,
  async () => {
    try {
      await runDailyAttendanceDispatch();
    } catch (err) {
      console.error('❌ Cron job bajarilishida xatolik:', err);
    }
  },
  {
    timezone: 'Asia/Tashkent'
  }
);
console.log(`⏱️ Cron avtomat xabarnoma rejalashtirildi: [${cronSchedule}], Timezone: Asia/Tashkent`);

// ==========================================
// 3. REST API ROUTELARI
// ==========================================

app.get('/ping', (req, res) => res.status(200).send('pong'));
app.get('/health', (req, res) => res.status(200).json({
  status: 'ok',
  uptime: Math.floor(process.uptime()),
  db: db.hasPostgres ? 'postgresql' : 'sqlite',
  tashkentTime: db.getTashkentTimeParts()
}));

// Umumiy oylik Excel jurnalini generatsiya qilish yordamchisi
function buildMonthlyExcelBuffer(exportData, month) {
  const [year, monthNum] = month.split('-').map(Number);
  const daysInMonth = new Date(year, monthNum, 0).getDate();

  const dayStatusesMap = new Map();
  for (const a of exportData.attendance) {
    const day = parseInt(a.date.split('-')[2], 10);
    const key = `${a.student_id}_${day}`;
    if (!dayStatusesMap.has(key)) dayStatusesMap.set(key, []);
    if (a.status) dayStatusesMap.get(key).push(a.status);
  }

  const headerRow1 = [
    `65-MAKTAB | "${exportData.class.name}" SINFI OYLIK DAVOMAT JURNALI (${month})`
  ];
  const headerRow2 = ['№', 'O‘quvchi F.I.SH', 'Ota-ona telefoni'];
  for (let d = 1; d <= daysInMonth; d++) {
    headerRow2.push(String(d));
  }
  headerRow2.push('Keldi (+)', 'Kelmadi (-)', 'Kechikdi (K)', 'Sababli (S)', 'Qatnashuv %');

  const aoa = [headerRow1, [], headerRow2];

  exportData.students.forEach((student, index) => {
    let keldi = 0;
    let kelmadi = 0;
    let kechikdi = 0;
    let sababli = 0;
    let markedDays = 0;

    const row = [
      index + 1,
      student.full_name,
      db.formatPhone(student.parent_phone) || 'Yo‘q'
    ];

    for (let d = 1; d <= daysInMonth; d++) {
      const statuses = dayStatusesMap.get(`${student.id}_${d}`);
      const st = statuses && statuses.length > 0 ? db.pickSummaryStatus(statuses) : null;
      if (st) {
        markedDays++;
        if (st === 'keldi') { keldi++; row.push('+'); }
        else if (st === 'kelmadi') { kelmadi++; row.push('-'); }
        else if (st === 'kechikdi') { kechikdi++; row.push('K'); }
        else if (st === 'sababli') { sababli++; row.push('S'); }
        else row.push('');
      } else {
        row.push('');
      }
    }

    const percent = markedDays > 0 ? `${Math.round(((keldi + kechikdi) / markedDays) * 100)}%` : '0%';
    row.push(keldi, kelmadi, kechikdi, sababli, percent);
    aoa.push(row);
  });

  const ws = xlsx.utils.aoa_to_sheet(aoa);
  const cols = [{ wch: 5 }, { wch: 32 }, { wch: 18 }];
  for (let d = 1; d <= daysInMonth; d++) cols.push({ wch: 4 });
  cols.push({ wch: 10 }, { wch: 12 }, { wch: 13 }, { wch: 12 }, { wch: 14 });
  ws['!cols'] = cols;

  const wb = xlsx.utils.book_new();
  xlsx.utils.book_append_sheet(wb, ws, 'Davomat');

  const buffer = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' });
  const filename = `Davomat_${exportData.class.name}_${month}.xlsx`;
  return { buffer, filename };
}

// 1. Avtomatik foydalanuvchi va rol aniqlash (Telegram initData yoki PIN sessiya)
app.get('/api/auth/me', async (req, res) => {
  try {
    const auth = await resolveRequestAuth(req);
    if (auth.authenticated) {
      return res.json({
        success: true,
        authenticated: true,
        via: auth.via,
        role: auth.role,
        fullName: auth.fullName,
        classId: auth.classId,
        className: auth.className
      });
    }

    return res.json({
      success: true,
      authenticated: false,
      requiresPin: Boolean(process.env.ADMIN_PIN && process.env.ADMIN_PIN.trim() !== ''),
      error: auth.reason || 'Avtorizatsiya talab qilinadi'
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 1.1 Brauzer orqali Admin PIN bilan kirish (faqat ADMIN_PIN o'rnatilgan bo'lsa)
app.post('/api/auth/pin', async (req, res) => {
  try {
    const ip = req.ip || 'unknown';
    const tracker = pinFailTracker.get(ip) || { count: 0, lockedUntil: 0 };
    if (tracker.lockedUntil && Date.now() < tracker.lockedUntil) {
      return res.status(429).json({
        success: false,
        error: 'Juda ko‘p noto‘g‘ri urinish. 5 daqiqadan so‘ng qayta urinib ko‘ring.'
      });
    }

    const expectedPin = (process.env.ADMIN_PIN || '').trim();
    if (!expectedPin) {
      return res.status(403).json({ success: false, error: 'PIN-kod orqali kirish o‘chirilgan. Iltimos, Telegram bot orqali kiring.' });
    }

    const providedPin = String(req.body?.pin || '').trim();
    const expBuf = Buffer.from(expectedPin, 'utf-8');
    const provBuf = Buffer.from(providedPin, 'utf-8');
    const isMatch = expBuf.length === provBuf.length && crypto.timingSafeEqual(expBuf, provBuf);

    if (!isMatch) {
      tracker.count += 1;
      if (tracker.count >= 5) {
        tracker.lockedUntil = Date.now() + 5 * 60 * 1000;
        tracker.count = 0;
      }
      pinFailTracker.set(ip, tracker);
      return res.status(401).json({ success: false, error: 'PIN-kod noto‘g‘ri!' });
    }

    pinFailTracker.delete(ip);
    const token = createSessionToken({
      role: 'admin',
      fullName: 'Bosh Administrator',
      classId: null,
      className: null
    });

    return res.json({
      success: true,
      authenticated: true,
      token,
      role: 'admin',
      fullName: 'Bosh Administrator'
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 2. Config va Time-Lock holati
app.get('/api/config', (req, res) => {
  const today = db.getTodayString();
  const timeInfo = db.checkAttendanceWindow(today);

  res.json({
    schoolName: SCHOOL_NAME,
    botUsername: botUsername,
    today: today,
    serverTime: timeInfo.serverTime,
    isFrozen: timeInfo.isFrozen,
    isPaused: db.isSystemPaused(),
    freezeReason: timeInfo.reason,
    editWindow: { start: '08:00', end: '18:30' },
    hasPostgres: db.hasPostgres
  });
});

// 3. Sinflar ro'yxati
app.get('/api/classes', requireStaff, async (req, res) => {
  try {
    const classes = await db.getAllClasses();
    if (req.auth.role === 'teacher' && req.auth.classId) {
      const own = classes.filter(c => c.id === req.auth.classId);
      return res.json({ success: true, data: own.length > 0 ? own : classes });
    }
    res.json({ success: true, data: classes });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 3.1 Yangi sinf qo'shish
app.post('/api/classes', requireAdmin, async (req, res) => {
  try {
    const { name } = req.body;
    if (!name || !name.trim()) {
      return res.status(400).json({ success: false, error: 'Sinf nomi kiritilishi shart (masalan: 9-B, 10-A)' });
    }
    const cls = await db.createClass(name.trim());
    res.json({ success: true, data: cls });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 4. O'quvchilar va davomat (Dars kesimida)
app.get('/api/classes/:id/students', requireStaff, async (req, res) => {
  try {
    const classId = parseInt(req.params.id, 10);
    if (isNaN(classId)) {
      return res.status(400).json({ success: false, error: 'Noto‘g‘ri sinf ID' });
    }
    if (req.auth.role === 'teacher' && req.auth.classId && req.auth.classId !== classId) {
      return res.status(403).json({ success: false, error: 'Siz faqat o‘zingizga biriktirilgan sinfni ko‘rishingiz mumkin.' });
    }
    const date = req.query.date || db.getTodayString();
    const lessonOrder = req.query.lessonOrder ? parseInt(req.query.lessonOrder, 10) : 0;

    const students = await db.getStudentsWithAttendance(classId, date, isNaN(lessonOrder) ? 0 : lessonOrder);
    const classInfo = await db.getClassById(classId);
    const windowInfo = db.checkAttendanceWindow(date);

    res.json({
      success: true,
      data: {
        class: classInfo,
        date: date,
        lessonOrder: isNaN(lessonOrder) ? 0 : lessonOrder,
        students: students,
        isFrozen: windowInfo.isFrozen,
        freezeReason: windowInfo.reason
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 5. O'quvchi qo'shish (Real o'quvchi)
app.post('/api/students', requireAdmin, async (req, res) => {
  try {
    const { full_name, class_id, parent_phone } = req.body;
    const parsedClassId = parseInt(class_id, 10);
    if (!full_name || isNaN(parsedClassId)) {
      return res.status(400).json({ success: false, error: 'F.I.SH va sinf tanlanishi shart' });
    }
    const newStudent = await db.createStudent({ full_name, class_id: parsedClassId, parent_phone });
    res.json({ success: true, data: newStudent });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 6. O'quvchini tahrirlash
app.put('/api/students/:id', requireAdmin, async (req, res) => {
  try {
    const studentId = parseInt(req.params.id, 10);
    const { full_name, class_id, parent_phone } = req.body;
    const parsedClassId = parseInt(class_id, 10);
    if (isNaN(studentId) || !full_name || isNaN(parsedClassId)) {
      return res.status(400).json({ success: false, error: 'Noto‘g‘ri o‘quvchi yoki sinf ma‘lumoti' });
    }
    const updated = await db.updateStudent(studentId, { full_name, class_id: parsedClassId, parent_phone });
    res.json({ success: true, data: updated });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 7. O'quvchini o'chirish
app.delete('/api/students/:id', requireAdmin, async (req, res) => {
  try {
    const studentId = parseInt(req.params.id, 10);
    if (isNaN(studentId)) {
      return res.status(400).json({ success: false, error: 'Noto‘g‘ri o‘quvchi ID' });
    }
    await db.deleteStudent(studentId);
    res.json({ success: true, message: 'O‘quvchi o‘chirildi' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 8. Ota-ona telefon raqamini tezkor yangilash
app.post('/api/students/:id/phone', requireAdmin, async (req, res) => {
  try {
    const studentId = parseInt(req.params.id, 10);
    if (isNaN(studentId)) {
      return res.status(400).json({ success: false, error: 'Noto‘g‘ri o‘quvchi ID' });
    }
    const { phone } = req.body;
    const updated = await db.updateStudentParentPhone(studentId, phone);
    res.json({ success: true, data: updated });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 8.1 O'qituvchilar va sinf rahbarlari boshqaruvi
app.get('/api/teachers', requireAdmin, async (req, res) => {
  try {
    const teachers = await db.getTeachers();
    res.json({ success: true, data: teachers });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/teachers', requireAdmin, async (req, res) => {
  try {
    const { id, full_name, phone, class_id } = req.body;
    const parsedClassId = parseInt(class_id, 10);
    const parsedId = id !== undefined && id !== null && id !== '' ? parseInt(id, 10) : null;
    if (!full_name || isNaN(parsedClassId) || (parsedId !== null && isNaN(parsedId))) {
      return res.status(400).json({ success: false, error: 'O‘qituvchi F.I.SH va biriktiriladigan sinf to‘g‘ri tanlanishi shart' });
    }
    const saved = await db.saveTeacher({ id: parsedId, full_name, phone, class_id: parsedClassId });
    res.json({ success: true, data: saved });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.delete('/api/teachers/:id', requireAdmin, async (req, res) => {
  try {
    const teacherId = parseInt(req.params.id, 10);
    if (isNaN(teacherId)) {
      return res.status(400).json({ success: false, error: 'Noto‘g‘ri o‘qituvchi ID' });
    }
    await db.deleteTeacher(teacherId);
    res.json({ success: true, message: 'O‘qituvchi o‘chirildi' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 8.2 Baza zaxirasi (Backup) va qayta tiklash (Restore)
app.get('/api/backup/export', requireAdmin, async (req, res) => {
  try {
    const data = await db.exportBackup();
    const dateStr = db.getTodayString();
    res.setHeader('Content-Disposition', `attachment; filename="edumemory_backup_${dateStr}.json"`);
    res.setHeader('Content-Type', 'application/json');
    res.send(JSON.stringify(data, null, 2));
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/backup/restore', requireAdmin, async (req, res) => {
  try {
    const backupData = req.body;
    await db.restoreBackup(backupData);
    res.json({ success: true, message: 'Baza ma‘lumotlari muvaffaqiyatli tiklandi!' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 8.3 Dars jadvali (Raspisaniya)
app.get('/api/classes/:id/timetable', requireStaff, async (req, res) => {
  try {
    const classId = parseInt(req.params.id, 10);
    if (isNaN(classId)) {
      return res.status(400).json({ success: false, error: 'Noto‘g‘ri sinf ID' });
    }
    if (req.auth.role === 'teacher' && req.auth.classId && req.auth.classId !== classId) {
      return res.status(403).json({ success: false, error: 'Siz faqat o‘z sinfingiz dars jadvalini ko‘rishingiz mumkin.' });
    }
    const day = req.query.day ? parseInt(req.query.day, 10) : null;
    const data = await db.getTimetable(classId, day);
    res.json({
      success: true,
      data,
      days: db.DAY_NAMES_UZ,
      times: db.LESSON_TIMES
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Kelmaganlarga tezkor ogohlantirish va kechikib kelganlarga to'g'rilash xabari
async function handleInstantAttendanceAlerts(records, prevMap, targetDate, lessonOrder = 0, subject = '') {
  if (!bot) return;
  if (db.isSystemPaused()) {
    console.log('⏸️ [PAUSED] Tizim pauzada bo‘lgani sababli tezkor ogohlantirish xabari yuborilmadi.');
    return;
  }

  const lessonLabel = lessonOrder > 0
    ? `${lessonOrder}-dars${subject ? ` (${escapeHtml(subject)})` : ''}`
    : '';

  for (const rec of records) {
    const studentId = rec.student_id;
    const newStatus = rec.status;
    const prev = prevMap[studentId];
    const prevStatus = prev ? prev.status : null;

    // 1. Yangi holat "KELMADI" bo'lsa va avval "kelmadi" deb xabar ketmagan bo'lsa:
    if (newStatus === 'kelmadi' && prevStatus !== 'kelmadi') {
      try {
        const student = await db.getStudentById(studentId);
        if (student && student.parent_chat_id) {
          const alertText =
            `🚨 <b>65-MAKTAB | TEZKOR OGOHLANTIRISH</b>\n\n` +
            `Hurmatli ota-ona!\n` +
            `Farzandingiz <b>${escapeHtml(student.full_name)}</b> bugun (${formatUzbekDate(targetDate)}) <b>${escapeHtml(student.class_name || '9-sinf')}</b>da ` +
            (lessonLabel ? `<b>${lessonLabel}</b> ga ` : `darsga `) +
            `<b>kirmadi (yo‘q)</b> deb qayd etildi.\n\n` +
            (rec.reason ? `📝 <i>Sababi: ${escapeHtml(rec.reason)}</i>\n\n` : '') +
            `⚠️ <i>Agar farzandingiz sababli bormagan bo‘lsa yoki yo‘lda bo‘lsa, zudlik bilan sinf rahbariga xabar bering!</i>`;

          await bot.telegram.sendMessage(student.parent_chat_id, alertText, { parse_mode: 'HTML' });
          console.log(`📤 [Tezkor Ogohlantirish] ${student.full_name} kelmadi deb ota-onasiga yuborildi.`);
          await sleep(MESSAGE_DELAY_MS);
        }
      } catch (err) {
        console.error(`Tezkor ogohlantirish xatosi (student ${studentId}):`, err.message);
      }
    }

    // 2. Avval "KELMADI" bo'lib, o'quvchi kechikib kelsa va "KECHIKDI" yoki "KELDI" deb o'zgartirilsa:
    else if ((newStatus === 'kechikdi' || newStatus === 'keldi') && prevStatus === 'kelmadi') {
      try {
        const student = await db.getStudentById(studentId);
        if (student && student.parent_chat_id) {
          const statusText = newStatus === 'kechikdi' ? 'kechikib yetib keldi' : 'darsga yetib keldi';
          const correctionText =
            `✅ <b>65-MAKTAB | XABAR TO‘G‘RILANDI</b>\n\n` +
            `Hurmatli ota-ona!\n` +
            `Farzandingiz <b>${escapeHtml(student.full_name)}</b> ` +
            (lessonLabel ? `<b>${lessonLabel}</b> ga ` : `darsga `) +
            `<b>${statusText}</b> va hozirda <b>${escapeHtml(student.class_name || '9-sinf')}</b> sinfida darsda qatnashmoqda.\n\n` +
            `⏱ <i>Holat yangilandi: ${newStatus === 'kechikdi' ? '⏱ Kechikdi' : '✅ Keldi'}. Xavotirga o‘rin yo‘q!</i>`;

          await bot.telegram.sendMessage(student.parent_chat_id, correctionText, { parse_mode: 'HTML' });
          console.log(`📤 [Xabar To‘g‘rilandi] ${student.full_name} kechikdi/keldi deb ota-onasiga yuborildi.`);
          await sleep(MESSAGE_DELAY_MS);
        }
      } catch (err) {
        console.error(`Xabar to'g'rilash xatosi (student ${studentId}):`, err.message);
      }
    }
  }
}

// 9. Davomat saqlash (Qat'iy 08:00 - 18:30 Time-Lock, Darslar kesimida)
app.post('/api/attendance', requireStaff, async (req, res) => {
  try {
    if (req.auth.role === 'admin') {
      return res.status(403).json({
        success: false,
        error: 'Zavuch nazorati: Davomatni faqat darsdagi fan o‘qituvchilari kiritadi.'
      });
    }

    const { date, records, lessonOrder, subject, classId } = req.body;
    const targetDate = date || db.getTodayString();
    const targetLesson = lessonOrder ? parseInt(lessonOrder, 10) : 0;
    const safeLesson = isNaN(targetLesson) ? 0 : targetLesson;

    if (req.auth.classId && classId && parseInt(classId, 10) !== req.auth.classId) {
      return res.status(403).json({ success: false, error: 'Siz faqat o‘z sinfingiz davomatini saqlashingiz mumkin.' });
    }

    const windowCheck = db.checkAttendanceWindow(targetDate);
    if (!windowCheck.allowed) {
      return res.status(403).json({
        success: false,
        error: windowCheck.reason,
        isFrozen: true
      });
    }

    if (!Array.isArray(records) || records.length === 0) {
      return res.status(400).json({ success: false, error: 'Ma\'lumotlar to‘liq emas' });
    }

    const ALLOWED_STATUSES = new Set(['keldi', 'kelmadi', 'kechikdi', 'sababli']);
    for (const r of records) {
      if (!r || !r.student_id || !ALLOWED_STATUSES.has(r.status)) {
        return res.status(400).json({ success: false, error: 'Noto‘g‘ri davomat holati yoki o‘quvchi ID' });
      }
    }

    if (req.auth.classId) {
      const classStudents = await db.getStudentsByClass(req.auth.classId);
      const allowedIds = new Set(classStudents.map(s => Number(s.id)));
      const unauthorized = records.some(r => !allowedIds.has(Number(r.student_id)));
      if (unauthorized) {
        return res.status(403).json({ success: false, error: 'Siz faqat o‘z sinfingiz o‘quvchilari davomatini saqlashingiz mumkin.' });
      }
    }

    const studentIds = records.map(r => r.student_id);
    const prevMap = await db.getPreviousAttendanceMap(studentIds, targetDate, safeLesson);

    const savedCount = await db.saveAttendanceBatch(
      records,
      targetDate,
      safeLesson,
      subject || '',
      req.auth.fullName || ''
    );

    // Kelmaganlarga darhol ogohlantirish yoki kechikib kelganlarga to'g'rilash xabarini yuborish
    handleInstantAttendanceAlerts(records, prevMap, targetDate, safeLesson, subject || '').catch(err => {
      console.error('Instant attendance alert xatosi:', err.message);
    });

    res.json({ success: true, message: 'Davomat muvaffaqiyatli saqlandi', savedCount, lessonOrder: safeLesson });
  } catch (err) {
    const status = err.status || 500;
    res.status(status).json({ success: false, error: err.message });
  }
});

// 10. Ma'muriyat monitoringi
app.get('/api/admin/summary', requireAdmin, async (req, res) => {
  try {
    const date = req.query.date || db.getTodayString();
    const summary = await db.getClassAttendanceSummary(date);
    const isDispatched = await db.isDailyDispatched(date);
    const timeInfo = db.checkAttendanceWindow(date);

    res.json({
      success: true,
      date,
      isDispatched,
      isFrozen: timeInfo.isFrozen,
      freezeReason: timeInfo.reason,
      summary
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 11. Statistika
app.get('/api/stats', requireStaff, async (req, res) => {
  try {
    const date = req.query.date || db.getTodayString();
    let classId = req.query.classId ? parseInt(req.query.classId, 10) : null;
    if (req.auth.role === 'teacher' && req.auth.classId) {
      classId = req.auth.classId;
    }
    const lessonOrder = req.query.lessonOrder !== undefined ? parseInt(req.query.lessonOrder, 10) : null;
    const stats = await db.getAttendanceStats(date, classId, isNaN(lessonOrder) ? null : lessonOrder);
    res.json({ success: true, data: stats, date });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});


// 12. Excel Import (Real o'quvchilarni ommaviy yuklash)
app.post('/api/import/excel', requireAdmin, upload.single('file'), async (req, res) => {
  try {
    if (!req.file || !req.file.buffer) {
      return res.status(400).json({ success: false, error: 'Excel fayl tanlanmagan!' });
    }

    const workbook = xlsx.read(req.file.buffer, { type: 'buffer' });
    const firstSheetName = workbook.SheetNames[0];
    const worksheet = workbook.Sheets[firstSheetName];
    const rawRows = xlsx.utils.sheet_to_json(worksheet);

    if (!rawRows || rawRows.length === 0) {
      return res.status(400).json({ success: false, error: 'Excel faylda ma\'lumotlar topilmadi!' });
    }

    let importedCount = 0;
    const classesMap = {};

    const existingClasses = await db.getAllClasses();
    for (const c of existingClasses) {
      classesMap[c.name.toUpperCase().trim()] = c.id;
    }

    for (const row of rawRows) {
      const classNameRaw = row['Sinf'] || row['sinf'] || row['Class'] || row['class'];
      const fullNameRaw = row['O‘quvchi F.I.SH'] || row['O\'quvchi F.I.SH'] || row['F.I.SH'] || row['Ism'] || row['Full Name'];
      const phoneRaw = row['Ota-ona telefoni'] || row['Telefon'] || row['Phone'] || row['Tel'];

      if (!classNameRaw || !fullNameRaw) continue;

      const className = String(classNameRaw).toUpperCase().trim();
      const fullName = String(fullNameRaw).trim();
      const phone = phoneRaw ? String(phoneRaw).trim() : '';

      let classId = classesMap[className];
      if (!classId) {
        const createdCls = await db.createClass(className);
        classId = createdCls.id;
        classesMap[className] = classId;
      }

      await db.createStudent({
        full_name: fullName,
        class_id: classId,
        parent_phone: phone
      });
      importedCount++;
    }

    res.json({
      success: true,
      message: `${importedCount} ta o‘quvchi ro‘yxatga muvaffaqiyatli yuklandi!`,
      count: importedCount
    });
  } catch (err) {
    console.error('Excel import error:', err);
    res.status(500).json({ success: false, error: 'Excel faylni qayta ishlashda xatolik: ' + err.message });
  }
});

// 13. Excel Export (Oylik Davomat Jurnali)
app.get('/api/export/excel', requireStaff, async (req, res) => {
  try {
    const classId = parseInt(req.query.classId, 10);
    const month = req.query.month || db.getTodayString().slice(0, 7);

    if (isNaN(classId)) {
      return res.status(400).send('Sinf tanlanishi shart');
    }

    if (req.auth.role === 'teacher' && req.auth.classId && req.auth.classId !== classId) {
      return res.status(403).send('Siz faqat o‘z sinfingiz hisobotini yuklab olishingiz mumkin');
    }

    const exportData = await db.getMonthAttendanceForExport(classId, month);
    if (!exportData || !exportData.class) {
      return res.status(404).send('Sinf ma\'lumotlari topilmadi');
    }

    const { buffer, filename } = buildMonthlyExcelBuffer(exportData, month);

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(filename)}"`);
    res.send(buffer);
  } catch (err) {
    console.error('Export error:', err);
    res.status(500).send('Excel generatsiyasida xatolik: ' + err.message);
  }
});

// ==========================================
// 4. SERVERNI ISHGA TUSHIRISH VA SELF-PING
// ==========================================
function startSelfPing() {
  if (!WEBAPP_URL || !WEBAPP_URL.startsWith('https://')) return;
  const pingUrl = `${WEBAPP_URL}/ping`;
  const PING_INTERVAL_MS = 10 * 60 * 1000; // Har 10 daqiqada (Render 15 daqiqada uxlaydi)

  // 1 daqiqadan keyin birinchi sinov signali
  setTimeout(() => {
    try {
      const client = require('https');
      client.get(pingUrl, (res) => res.resume()).on('error', () => {});
    } catch (e) {}
  }, 60 * 1000);

  // Har 10 daqiqada doimiy uyg'otish
  setInterval(() => {
    try {
      const client = require('https');
      client.get(pingUrl, (res) => {
        res.resume();
        if (res.statusCode === 200) {
          console.log(`💓 [Self-Ping] Server faol va uyg‘oq: ${new Date().toLocaleTimeString('uz-UZ', { timeZone: 'Asia/Tashkent' })}`);
        }
      }).on('error', (err) => {
        console.warn('⚠️ [Self-Ping] Aloqa xatosi:', err.message);
      });
    } catch (e) {
      console.warn('⚠️ [Self-Ping] Xatolik:', e.message);
    }
  }, PING_INTERVAL_MS);

  console.log(`💓 Self-Ping faollashtirildi: Har 10 daqiqada (${pingUrl})`);
}

async function startServer() {
  try {
    await db.initDatabase();
  } catch (err) {
    console.error('❌ Baza ishga tushirishda xatolik:', err);
  }

  app.listen(PORT, () => {
    console.log(`====================================================`);
    console.log(`🚀 "EduMemory" — 65-maktab Davomat Tizimi`);
    console.log(`🌐 Server manzili: http://localhost:${PORT}`);
    console.log(`👑 Bosh Administrator: ${ADMIN_PHONE}`);
    console.log(`🔐 Kirish tizimi: Telegram initData HMAC + Admin PIN`);
    console.log(`📊 Baza turi: ${db.hasPostgres ? 'PostgreSQL' : 'SQLite'}`);
    console.log(`⏱️ Dars davomat vaqti: 08:00 - 18:30 (Asia/Tashkent)`);
    console.log(`🤖 Avtomat xabarnoma: 18:30 (Dushanba-Shanba)`);
    console.log(`====================================================`);

    startSelfPing();
  });
}

startServer();
