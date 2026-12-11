/**
 * EduMemory — 65-maktab Davomat Tizimi
 * Frontend: Telegram WebApp initData HMAC / Admin PIN Sessiya
 * 1. O'qituvchi Menyusi: O'z sinfi, darslar kesimida davomat kiritish
 * 2. Admin (Zavuch) Menyusi: Nazorat, O'quvchilar va O'qituvchilar CRUD, Zaxira
 * Qat'iy Time-Lock: 08:00 - 18:30 (18:30 da muzlatiladi)
 */

// ==========================================
// 1. TELEGRAM WEBAPP VA HAPTIC INTEGRATSIYASI
// ==========================================
const tg = window.Telegram?.WebApp;
if (tg) {
  tg.ready();
  tg.expand();

  if (tg.colorScheme === 'dark') {
    document.body.classList.add('telegram-dark');
  }

  try {
    tg.setHeaderColor?.('#ffffff');
    tg.setBackgroundColor?.('#f8fafc');
  } catch (e) {}
}

function triggerHaptic(type = 'light') {
  try {
    if (tg?.HapticFeedback) {
      if (type === 'success' || type === 'error' || type === 'warning') {
        tg.HapticFeedback.notificationOccurred(type);
      } else {
        tg.HapticFeedback.impactOccurred(type);
      }
    }
  } catch (e) {}
}

function formatPhoneDisplay(raw) {
  if (!raw) return 'Raqam kiritilmagan';
  const digits = String(raw).replace(/\D/g, '');
  if (digits.length >= 9) {
    const n = digits.slice(-9);
    return `+998 (${n.slice(0, 2)}) ${n.slice(2, 5)}-${n.slice(5, 7)}-${n.slice(7, 9)}`;
  }
  return raw;
}

function escapeHtmlApp(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function cyrillicToLatin(text) {
  if (!text) return '';
  const map = {
    'а': 'a', 'б': 'b', 'в': 'v', 'г': 'g', 'д': 'd', 'е': 'e', 'ё': 'yo', 'ж': 'j', 'з': 'z',
    'и': 'i', 'й': 'y', 'к': 'k', 'л': 'l', 'м': 'm', 'н': 'n', 'о': 'o', 'п': 'p', 'р': 'r',
    'с': 's', 'т': 't', 'у': 'u', 'ф': 'f', 'х': 'x', 'ҳ': 'h', 'ц': 'ts', 'ч': 'ch', 'ш': 'sh',
    'щ': 'sh', 'ъ': "'", 'ы': 'i', 'ь': '', 'э': 'e', 'ю': 'yu', 'я': 'ya', 'ў': "o'", 'ғ': "g'", 'қ': 'q'
  };
  return text.toLowerCase().split('').map(char => map[char] || char).join('');
}

function getTashkentTodayStr() {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Tashkent',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(new Date());
  } catch (e) {
    return new Date().toISOString().split('T')[0];
  }
}

function getTashkentNowParts() {
  try {
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Tashkent',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23'
    });
    const parts = formatter.formatToParts(new Date());
    const map = {};
    parts.forEach(p => { map[p.type] = p.value; });
    const dateStr = `${map.year}-${map.month}-${map.day}`;
    const dayOfWeek = new Date(`${dateStr}T12:00:00+05:00`).getDay();
    return {
      dateStr,
      hour: parseInt(map.hour, 10),
      minute: parseInt(map.minute, 10),
      dayOfWeek
    };
  } catch (e) {
    const now = new Date();
    return {
      dateStr: now.toISOString().split('T')[0],
      hour: now.getHours(),
      minute: now.getMinutes(),
      dayOfWeek: now.getDay()
    };
  }
}

// ==========================================
// 2. DASTUR HOLATI (STATE)
// ==========================================
const state = {
  classes: [],
  currentClassId: null,
  currentClassName: '',
  currentDate: getTashkentTodayStr(),
  students: [],
  attendanceMap: {},
  botUsername: '',
  schoolName: "65-umumiy o'rta ta'lim maktabi",
  searchQuery: '',
  userRole: 'teacher', // 'teacher' yoki 'admin'
  teacherClassId: null,
  teacherClassName: null,
  userName: '',
  authenticated: false,
  authToken: sessionStorage.getItem('edumemory_auth_token') || '',
  isFrozen: false,
  freezeReason: null,
  selectedExcelFile: null,
  timetableData: [],
  timetableClassId: null,
  timetableDays: {},
  timetableTimes: {},
  selectedTimetableDay: 1,
  selectedLessonOrder: null,
  selectedSubject: '',
  selectedTeacher: ''
};

async function apiFetch(url, options = {}) {
  const headers = new Headers(options.headers || {});
  if (tg?.initData) {
    headers.set('X-Telegram-Init-Data', tg.initData);
  }
  if (state.authToken) {
    headers.set('Authorization', `Bearer ${state.authToken}`);
  }
  const res = await fetch(url, { ...options, headers });
  if (res.status === 401 && url !== '/api/auth/me' && url !== '/api/auth/pin') {
    state.authToken = '';
    sessionStorage.removeItem('edumemory_auth_token');
    state.authenticated = false;
    showAuthModal(true, 'Sessiya muddati tugadi. Qayta kiring.');
  }
  return res;
}

// ==========================================
// 3. DOM ELEMENTLARI
// ==========================================
const roleBadge = document.getElementById('roleBadge');
const schoolSubtitleEl = document.getElementById('schoolSubtitle');
const datePicker = document.getElementById('datePicker');
const refreshBtn = document.getElementById('refreshBtn');

// Dars jadvali (Raspisaniya)
const openTimetableBtn = document.getElementById('openTimetableBtn');
const adminTimetableBtn = document.getElementById('adminTimetableBtn');
const timetableModal = document.getElementById('timetableModal');
const timetableDayTabs = document.getElementById('timetableDayTabs');
const timetableCurrentDayTitle = document.getElementById('timetableCurrentDayTitle');
const timetableLessonCountBadge = document.getElementById('timetableLessonCountBadge');
const timetableCardsContainer = document.getElementById('timetableCardsContainer');

// Rol va Dars jadvali bannerlari
const roleNoticeBanner = document.getElementById('roleNoticeBanner');
const roleNoticeIcon = document.getElementById('roleNoticeIcon');
const roleNoticeTitle = document.getElementById('roleNoticeTitle');
const roleNoticeSub = document.getElementById('roleNoticeSub');
const roleNoticeTag = document.getElementById('roleNoticeTag');
const todayLessonsList = document.getElementById('todayLessonsList');
const todayScheduleSubtitle = document.getElementById('todayScheduleSubtitle');
const todayOpenFullTimetableBtn = document.getElementById('todayOpenFullTimetableBtn');

// Admin bloklari (Faqat Adminga ko'rinadi)
const adminToolbar = document.getElementById('adminToolbar');
const classSwitcherSection = document.getElementById('classSwitcherSection');
const classesList = document.getElementById('classesList');
const openAddClassBtn = document.getElementById('openAddClassBtn');
const openAddStudentBtn = document.getElementById('openAddStudentBtn');
const openAdminSummaryBtn = document.getElementById('openAdminSummaryBtn');
const openExcelImportBtn = document.getElementById('openExcelImportBtn');
const openExcelExportBtn = document.getElementById('openExcelExportBtn');
const openTeachersBtn = document.getElementById('openTeachersBtn');
const teachersModal = document.getElementById('teachersModal');
const teachersListContainer = document.getElementById('teachersListContainer');
const teacherFormTitle = document.getElementById('teacherFormTitle');
const cancelTeacherEditBtn = document.getElementById('cancelTeacherEditBtn');
const teacherIdInput = document.getElementById('teacherIdInput');
const teacherClassSelect = document.getElementById('teacherClassSelect');
const teacherNameInput = document.getElementById('teacherNameInput');
const teacherPhoneInput = document.getElementById('teacherPhoneInput');
const saveTeacherBtn = document.getElementById('saveTeacherBtn');

const openBackupBtn = document.getElementById('openBackupBtn');
const backupModal = document.getElementById('backupModal');
const backupModalDbType = document.getElementById('backupModalDbType');
const downloadBackupBtn = document.getElementById('downloadBackupBtn');
const triggerRestoreBtn = document.getElementById('triggerRestoreBtn');
const restoreBackupFileInput = document.getElementById('restoreBackupFileInput');

// Auth / PIN modal
const authModal = document.getElementById('authModal');
const authPinSection = document.getElementById('authPinSection');
const authBlockedSection = document.getElementById('authBlockedSection');
const authBlockedMessage = document.getElementById('authBlockedMessage');
const authPinInput = document.getElementById('authPinInput');
const authErrorText = document.getElementById('authErrorText');
const submitAuthPinBtn = document.getElementById('submitAuthPinBtn');

// Muzlatish holati banneri (Time-Lock)
const freezeBanner = document.getElementById('freezeBanner');
const freezeBannerText = document.getElementById('freezeBannerText');

// Asosiy kontent
const studentsContainer = document.getElementById('studentsContainer');
const currentClassNameEl = document.getElementById('currentClassName');
const totalStudentsBadge = document.getElementById('totalStudentsBadge');
const searchInput = document.getElementById('searchInput');

// Statistika
const statKeldiEl = document.getElementById('statKeldi');
const statKelmadiEl = document.getElementById('statKelmadi');
const statKechikdiEl = document.getElementById('statKechikdi');
const statSababliEl = document.getElementById('statSababli');
const statLinkedParentsEl = document.getElementById('statLinkedParents');
const statPendingParentsEl = document.getElementById('statPendingParents');
const markedCountEl = document.getElementById('markedCount');
const totalCountEl = document.getElementById('totalCount');

// Tugmalar
const markAllPresentBtn = document.getElementById('markAllPresentBtn');
const saveAttendanceBtn = document.getElementById('saveAttendanceBtn');
const saveBtnText = document.getElementById('saveBtnText');

// Modallar
const adminSummaryModal = document.getElementById('adminSummaryModal');
const summaryModalDate = document.getElementById('summaryModalDate');
const summaryDoneCount = document.getElementById('summaryDoneCount');
const summaryPartialCount = document.getElementById('summaryPartialCount');
const summaryUnmarkedCount = document.getElementById('summaryUnmarkedCount');
const summaryClassesList = document.getElementById('summaryClassesList');
const summaryDispatchStatus = document.getElementById('summaryDispatchStatus');

const studentFormModal = document.getElementById('studentFormModal');
const studentModalTitle = document.getElementById('studentModalTitle');
const editStudentId = document.getElementById('editStudentId');
const studentFullNameInput = document.getElementById('studentFullNameInput');
const studentClassSelect = document.getElementById('studentClassSelect');
const studentPhoneInput = document.getElementById('studentPhoneInput');
const saveStudentFormBtn = document.getElementById('saveStudentFormBtn');

const excelImportModal = document.getElementById('excelImportModal');
const dropZone = document.getElementById('dropZone');
const fileNameLabel = document.getElementById('fileNameLabel');
const excelFileInput = document.getElementById('excelFileInput');
const submitExcelImportBtn = document.getElementById('submitExcelImportBtn');

const excelExportModal = document.getElementById('excelExportModal');
const exportClassSelect = document.getElementById('exportClassSelect');
const exportMonthInput = document.getElementById('exportMonthInput');
const submitExcelExportBtn = document.getElementById('submitExcelExportBtn');

// Toast
const toastEl = document.getElementById('toast');
const toastMessageEl = document.getElementById('toastMessage');
const toastIconEl = document.getElementById('toastIcon');

let toastTimeout = null;
function showToast(message, type = 'success') {
  if (!toastEl) return;
  if (toastTimeout) clearTimeout(toastTimeout);

  toastMessageEl.textContent = message;
  if (type === 'success') {
    toastIconEl.className = 'fa-solid fa-circle-check text-emerald-400';
  } else if (type === 'error') {
    toastIconEl.className = 'fa-solid fa-circle-xmark text-rose-400';
  } else if (type === 'warning') {
    toastIconEl.className = 'fa-solid fa-triangle-exclamation text-amber-400';
  } else {
    toastIconEl.className = 'fa-solid fa-circle-info text-blue-400';
  }

  toastEl.classList.remove('opacity-0', 'pointer-events-none', 'translate-y-[-20px]');
  toastEl.classList.add('opacity-100', 'translate-y-0');

  toastTimeout = setTimeout(() => {
    toastEl.classList.remove('opacity-100', 'translate-y-0');
    toastEl.classList.add('opacity-0', 'pointer-events-none', 'translate-y-[-20px]');
  }, 3000);
}

// ==========================================
// 4. AVTOMATIK ROL VA FOYDALANUVCHI ANIQLASH (TELEGRAM INITDATA / PIN)
// ==========================================
function showAuthModal(requiresPin, errorMsg = '') {
  if (!authModal) return;
  authModal.classList.remove('hidden');

  if (tg?.initData) {
    if (authPinSection) authPinSection.classList.add('hidden');
    if (authBlockedSection) authBlockedSection.classList.remove('hidden');
    if (authBlockedMessage) {
      authBlockedMessage.textContent = errorMsg || 'Sizning Telegram akkauntingiz maktab xodimi sifatida ro‘yxatga olinmagan. Botda /start bosib telefon raqamingizni tasdiqlang.';
    }
  } else if (requiresPin) {
    if (authPinSection) authPinSection.classList.remove('hidden');
    if (authBlockedSection) authBlockedSection.classList.add('hidden');
    if (authErrorText) {
      if (errorMsg) {
        authErrorText.textContent = errorMsg;
        authErrorText.classList.remove('hidden');
      } else {
        authErrorText.classList.add('hidden');
      }
    }
    setTimeout(() => authPinInput?.focus(), 50);
  } else {
    if (authPinSection) authPinSection.classList.add('hidden');
    if (authBlockedSection) authBlockedSection.classList.remove('hidden');
    if (authBlockedMessage) {
      authBlockedMessage.textContent = errorMsg || 'Tizimga kirish faqat Telegram bot (@EduMemorBot) orqali ruxsat etilgan.';
    }
  }
}

async function resolveAuthAndRole() {
  try {
    const res = await apiFetch('/api/auth/me');
    const data = await res.json();

    if (data.success && data.authenticated) {
      state.authenticated = true;
      state.userRole = data.role || 'teacher';
      state.teacherClassId = data.classId ? parseInt(data.classId, 10) : null;
      state.teacherClassName = data.className || null;
      state.userName = data.fullName || '';
      if (authModal) authModal.classList.add('hidden');
      applyRoleUI();
      return true;
    }

    state.authenticated = false;
    showAuthModal(Boolean(data.requiresPin), data.error || '');
    return false;
  } catch (err) {
    console.warn('Auth tekshiruvida xatolik:', err);
    state.authenticated = false;
    showAuthModal(true, 'Server bilan aloqa o‘rnatilmadi.');
    return false;
  }
}

async function handlePinLogin() {
  const pin = authPinInput?.value.trim() || '';
  if (!pin) {
    if (authErrorText) {
      authErrorText.textContent = 'PIN-kodni kiriting';
      authErrorText.classList.remove('hidden');
    }
    return;
  }
  if (submitAuthPinBtn) {
    submitAuthPinBtn.disabled = true;
    submitAuthPinBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Tekshirilmoqda...';
  }
  try {
    const res = await fetch('/api/auth/pin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin })
    });
    const data = await res.json();
    if (res.ok && data.success && data.token) {
      state.authToken = data.token;
      sessionStorage.setItem('edumemory_auth_token', data.token);
      if (authPinInput) authPinInput.value = '';
      if (authModal) authModal.classList.add('hidden');
      await resolveAuthAndRole();
      await fetchClasses();
    } else {
      if (authErrorText) {
        authErrorText.textContent = data.error || 'PIN-kod noto‘g‘ri!';
        authErrorText.classList.remove('hidden');
      }
      triggerHaptic('error');
    }
  } catch (err) {
    if (authErrorText) {
      authErrorText.textContent = 'Server bilan bog‘lanishda xatolik';
      authErrorText.classList.remove('hidden');
    }
  } finally {
    if (submitAuthPinBtn) {
      submitAuthPinBtn.disabled = false;
      submitAuthPinBtn.innerHTML = '<i class="fa-solid fa-right-to-bracket"></i> Tizimga kirish';
    }
  }
}

if (submitAuthPinBtn) submitAuthPinBtn.onclick = handlePinLogin;
if (authPinInput) {
  authPinInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') handlePinLogin();
  });
}

function updateSaveBtnLabel() {
  if (!saveAttendanceBtn) return;
  const iconEl = saveAttendanceBtn.querySelector('i');
  if (iconEl) iconEl.className = 'fa-solid fa-floppy-disk';
  const isAdmin = state.userRole === 'admin';
  if (isAdmin) {
    saveAttendanceBtn.disabled = true;
    saveAttendanceBtn.classList.add('opacity-60', 'pointer-events-none');
    if (saveBtnText) saveBtnText.textContent = '👁️ Zavuch nazorati (Faqat ko‘rish)';
    return;
  }
  if (state.isFrozen) {
    saveAttendanceBtn.disabled = true;
    saveAttendanceBtn.classList.add('opacity-60', 'pointer-events-none');
    if (saveBtnText) saveBtnText.textContent = 'Muzlatilgan (18:30 yakunlangan)';
    return;
  }
  saveAttendanceBtn.disabled = false;
  saveAttendanceBtn.classList.remove('opacity-60', 'pointer-events-none');
  const subjectSuffix = state.selectedSubject ? ` (${state.selectedLessonOrder}-dars: ${state.selectedSubject})` : '';
  if (saveBtnText) {
    saveBtnText.textContent = `Davomatni saqlash${subjectSuffix}`;
  }
}

function applyRoleUI() {
  const isAdmin = state.userRole === 'admin';

  if (isAdmin) {
    // 🎓 ZAVUCH / ADMIN REJIMI:
    const adminName = state.userName || '';
    const isZavuch = adminName.toLowerCase().includes('zavuch') || adminName.toLowerCase().includes('bekmurodov');
    const displayAdminTitle = isZavuch ? '🎓 D.Bekmurodov (Zavuch)' : (adminName || '👑 Bosh Administrator');

    if (roleBadge) {
      roleBadge.textContent = displayAdminTitle;
      roleBadge.className = 'text-[10px] font-bold px-2 py-0.5 rounded-full bg-indigo-100 text-indigo-800 border border-indigo-200';
    }
    if (schoolSubtitleEl) {
      schoolSubtitleEl.textContent = '65-maktab — Zavuch Nazorat Paneli';
    }

    if (roleNoticeBanner) {
      roleNoticeBanner.className = 'mb-3 p-3 rounded-2xl border border-indigo-200 bg-indigo-50/90 shadow-xs flex items-center justify-between';
    }
    if (roleNoticeIcon) {
      roleNoticeIcon.className = 'w-8 h-8 rounded-xl bg-indigo-600 text-white flex items-center justify-center font-bold text-sm shrink-0';
      roleNoticeIcon.innerHTML = '🎓';
    }
    if (roleNoticeTitle) {
      roleNoticeTitle.className = 'text-xs font-bold text-indigo-950';
      roleNoticeTitle.textContent = 'Zavuch Nazorati (D.Bekmurodov)';
    }
    if (roleNoticeSub) {
      roleNoticeSub.className = 'text-[11px] text-indigo-700';
      roleNoticeSub.textContent = 'Davomatni har bir dars bo‘yicha fan o‘qituvchilari kiritadi. Siz bu yerda real vaqtda kuzatasiz.';
    }
    if (roleNoticeTag) {
      roleNoticeTag.className = 'text-[10px] font-bold px-2 py-0.5 rounded-full bg-indigo-100 text-indigo-800 border border-indigo-200 shrink-0';
      roleNoticeTag.textContent = 'Faqat ko‘rish';
    }

    if (markAllPresentBtn) {
      markAllPresentBtn.disabled = true;
      markAllPresentBtn.classList.add('opacity-50', 'pointer-events-none');
      markAllPresentBtn.title = 'Davomatni fan o‘qituvchilari belgilaydi';
    }

    updateSaveBtnLabel();

    // Admin uskunalarini ko'rsatish
    if (adminToolbar) adminToolbar.classList.remove('hidden');
    if (classSwitcherSection) classSwitcherSection.classList.remove('hidden');
  } else {
    // 👨‍🏫 O'QITUVCHI REJIMI (9-A FAN O'QITUVCHILARI):
    const currentClass = state.teacherClassName || state.currentClassName || '9-A';
    const teacherName = state.userName || '';
    if (roleBadge) {
      roleBadge.textContent = teacherName ? `👨‍🏫 ${teacherName}` : `👨‍🏫 ${currentClass} Fan O‘qituvchisi`;
      roleBadge.className = 'text-[10px] font-bold px-2 py-0.5 rounded-full bg-blue-100 text-blue-800 border border-blue-200';
    }
    if (schoolSubtitleEl) {
      schoolSubtitleEl.textContent = `65-maktab — ${currentClass} sinf dars davomati`;
    }

    if (roleNoticeBanner) {
      roleNoticeBanner.className = 'mb-3 p-3 rounded-2xl border border-blue-200 bg-blue-50/90 shadow-xs flex items-center justify-between';
    }
    if (roleNoticeIcon) {
      roleNoticeIcon.className = 'w-8 h-8 rounded-xl bg-blue-600 text-white flex items-center justify-center font-bold text-sm shrink-0';
      roleNoticeIcon.innerHTML = '👨‍🏫';
    }
    if (roleNoticeTitle) {
      roleNoticeTitle.className = 'text-xs font-bold text-blue-950';
      roleNoticeTitle.textContent = teacherName ? `👨‍🏫 ${teacherName}` : '9-A Fan O‘qituvchisi';
    }
    if (roleNoticeSub) {
      roleNoticeSub.className = 'text-[11px] text-blue-700';
      roleNoticeSub.textContent = 'O‘z faningiz darsida davomatni belgilang (2-smena: 13:15 – 18:15)';
    }
    if (roleNoticeTag) {
      roleNoticeTag.className = 'text-[10px] font-bold px-2 py-0.5 rounded-full bg-blue-100 text-blue-800 border border-blue-200 shrink-0';
      roleNoticeTag.textContent = 'Davomat kiritish';
    }

    if (markAllPresentBtn && !state.isFrozen) {
      markAllPresentBtn.disabled = false;
      markAllPresentBtn.classList.remove('opacity-50', 'pointer-events-none');
    }

    updateSaveBtnLabel();

    // Boshqa sinflar va admin panellarini yashirish (Maksimal sodda interfeys)
    if (adminToolbar) adminToolbar.classList.add('hidden');
    if (classSwitcherSection) classSwitcherSection.classList.add('hidden');
  }
}

// ==========================================
// 5. TIME-LOCK (MUZLATISH: 18:30 DEDLAYN)
// ==========================================
function updateFreezeUI() {
  if (state.isFrozen) {
    if (freezeBanner) {
      freezeBanner.classList.remove('hidden');
      if (freezeBannerText) {
        freezeBannerText.textContent = state.freezeReason || 'Bugungi davomat kiritish vaqti (08:00 - 18:30) yakunlangan. Tizim muzlatilgan.';
      }
    }

    // Tugmalarni nofaol qilish
    if (markAllPresentBtn) {
      markAllPresentBtn.disabled = true;
      markAllPresentBtn.classList.add('opacity-50', 'pointer-events-none');
    }

    if (saveAttendanceBtn) {
      saveAttendanceBtn.disabled = true;
      saveAttendanceBtn.classList.add('opacity-50', 'pointer-events-none');
    }
    if (saveBtnText) saveBtnText.textContent = 'Muzlatilgan (18:30 yakunlangan)';

    if (tg?.MainButton) {
      tg.MainButton.hide();
    }
  } else {
    if (freezeBanner) freezeBanner.classList.add('hidden');
    const isAdmin = state.userRole === 'admin';
    if (markAllPresentBtn && !isAdmin) {
      markAllPresentBtn.disabled = false;
      markAllPresentBtn.classList.remove('opacity-50', 'pointer-events-none');
    }

    if (saveAttendanceBtn && !isAdmin) {
      saveAttendanceBtn.disabled = false;
      saveAttendanceBtn.classList.remove('opacity-50', 'opacity-60', 'pointer-events-none');
    }
    updateSaveBtnLabel();
  }
}

async function fetchConfig() {
  try {
    const res = await fetch('/api/config');
    const data = await res.json();

    if (data.schoolName) {
      state.schoolName = data.schoolName;
    }
    if (data.botUsername) {
      state.botUsername = data.botUsername;
    }
    if (data.today) {
      state.currentDate = data.today;
      if (datePicker) datePicker.value = data.today;
    }

    state.isFrozen = Boolean(data.isFrozen);
    state.freezeReason = data.freezeReason || null;
    updateFreezeUI();
  } catch (err) {
    if (datePicker) datePicker.value = state.currentDate;
  }
}

// ==========================================
// 6. SINFLAR VA ROLGA KO'RA TANLASH
// ==========================================
async function fetchClasses() {
  if (!state.authenticated) return;
  try {
    const res = await apiFetch('/api/classes');
    const result = await res.json();

    if (!result.success || !result.data || result.data.length === 0) {
      if (classesList) classesList.innerHTML = '<span class="text-xs text-slate-400">Sinflar topilmadi</span>';
      state.classes = [];
      return;
    }

    state.classes = result.data;

    // Rolga ko'ra boshlang'ich sinfni tanlash:
    if (state.userRole === 'teacher') {
      let teacherTarget = null;
      if (state.teacherClassId) {
        teacherTarget = state.classes.find(c => c.id === state.teacherClassId);
      } else if (state.teacherClassName) {
        teacherTarget = state.classes.find(c => c.name.toLowerCase() === state.teacherClassName.toLowerCase());
      }
      if (!teacherTarget) {
        teacherTarget = state.classes[0];
      }
      await selectClass(teacherTarget.id, teacherTarget.name);
    } else {
      renderClassesTabs();
      const currentStillExists = state.classes.some((c) => c.id === state.currentClassId);
      if (!state.currentClassId || !currentStillExists) {
        await selectClass(state.classes[0].id, state.classes[0].name);
      }
    }
  } catch (err) {
    showToast('Sinflarni yuklab bo‘lmadi', 'error');
  }
}

function renderClassesTabs() {
  if (!classesList || state.userRole === 'teacher') return;
  classesList.innerHTML = '';

  state.classes.forEach((cls) => {
    const btn = document.createElement('button');
    const isActive = cls.id === state.currentClassId;

    btn.type = 'button';
    btn.className = `p-3 rounded-2xl text-xs font-black transition-all flex items-center justify-between select-none shadow-xs active:scale-98 ${
      isActive
        ? 'bg-gradient-to-r from-blue-600 to-indigo-600 text-white shadow-md shadow-blue-500/25 ring-2 ring-blue-500/30'
        : 'bg-white border border-slate-200 text-slate-700 hover:bg-slate-50'
    }`;
    btn.innerHTML = `
      <div class="flex items-center gap-2">
        <span class="w-7 h-7 rounded-xl ${isActive ? 'bg-white/20 text-white' : 'bg-blue-50 text-blue-600'} flex items-center justify-center text-xs font-bold">
          <i class="fa-solid fa-graduation-cap"></i>
        </span>
        <span class="text-sm font-black tracking-wide">${escapeHtmlApp(cls.name)}</span>
      </div>
      <span class="text-[11px] font-bold px-2 py-0.5 rounded-full ${
        isActive ? 'bg-white/25 text-white' : 'bg-slate-100 text-slate-600'
      }">${cls.student_count || 0} o‘quvchi</span>
    `;

    btn.onclick = () => {
      triggerHaptic('light');
      selectClass(cls.id, cls.name);
    };

    classesList.appendChild(btn);
  });
}

async function selectClass(classId, className) {
  const classChanged = state.currentClassId !== classId;
  state.currentClassId = classId;
  state.currentClassName = className;
  if (classChanged) {
    state.selectedLessonOrder = null;
    state.selectedSubject = '';
    state.selectedTeacher = '';
  }
  if (currentClassNameEl) currentClassNameEl.textContent = className;
  applyRoleUI();
  renderClassesTabs();
  await fetchTimetableData(classChanged);
  renderTodayLessonsWidget();
  await fetchStudents();
}

if (openAddClassBtn) {
  openAddClassBtn.onclick = async () => {
    triggerHaptic('light');
    const name = prompt('Yangi sinf nomini kiriting:\n(Masalan: 9-B, 10-A, 11-B)');
    if (!name || !name.trim()) return;

    try {
      const res = await apiFetch('/api/classes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: name.trim().toUpperCase() })
      });
      const result = await res.json();
      if (result.success && result.data) {
        triggerHaptic('success');
        showToast(`"${result.data.name}" sinfi muvaffaqiyatli qo‘shildi!`, 'success');
        await fetchClasses();
        await selectClass(result.data.id, result.data.name);
      } else {
        throw new Error(result.error || 'Qo‘shib bo‘lmadi');
      }
    } catch (err) {
      showToast(err.message || 'Xatolik yuz berdi', 'error');
    }
  };
}

// ==========================================
// 7. O'QUVCHILAR RO'YXATI VA DAVOMATNI BELGILASH
// ==========================================
async function fetchStudents() {
  if (!state.currentClassId || !state.authenticated) return;

  if (studentsContainer) {
    studentsContainer.innerHTML = `
      <div class="text-center py-12 text-slate-400 text-sm">
        <i class="fa-solid fa-spinner fa-spin text-2xl mb-2 text-blue-500"></i>
        <p>${escapeHtmlApp(state.currentClassName)} sinfi o‘quvchilari yuklanmoqda...</p>
      </div>
    `;
  }

  try {
    const lessonOrder = state.selectedLessonOrder || 0;
    const url = `/api/classes/${state.currentClassId}/students?date=${encodeURIComponent(state.currentDate)}&lessonOrder=${lessonOrder}`;
    const res = await apiFetch(url);
    const result = await res.json();

    if (!result.success || !result.data) {
      throw new Error(result.error || 'Yuklab bo‘lmadi');
    }

    state.students = result.data.students || [];
    state.attendanceMap = {};

    state.isFrozen = Boolean(result.data.isFrozen);
    state.freezeReason = result.data.freezeReason || null;
    updateFreezeUI();

    state.students.forEach((s) => {
      state.attendanceMap[s.id] = {
        status: s.status || null,
        reason: s.reason || ''
      };
    });

    renderStudentsList();
    updateStats();
  } catch (err) {
    console.error('Fetch students error:', err);
    if (studentsContainer) {
      studentsContainer.innerHTML = `
        <div class="text-center py-8 text-rose-500 text-xs">
          <i class="fa-solid fa-triangle-exclamation text-xl mb-1"></i>
          <p>O‘quvchilarni yuklashda xatolik yuz berdi.</p>
        </div>
      `;
    }
    showToast('O‘quvchilarni yuklab bo‘lmadi', 'error');
  }
}

function renderStudentsList() {
  if (!studentsContainer) return;

  const query = state.searchQuery.toLowerCase().trim();
  const queryLatin = cyrillicToLatin(query);
  const filteredStudents = state.students.filter((s) => {
    const nameLower = s.full_name.toLowerCase();
    const nameMatch = nameLower.includes(query) || nameLower.includes(queryLatin);
    const phoneMatch = s.parent_phone && s.parent_phone.includes(query);
    return nameMatch || phoneMatch;
  });

  if (totalStudentsBadge) totalStudentsBadge.textContent = `${state.students.length} o‘quvchi`;
  if (totalCountEl) totalCountEl.textContent = state.students.length;

  const isAdmin = state.userRole === 'admin';
  const isFrozen = state.isFrozen;

  if (filteredStudents.length === 0) {
    studentsContainer.innerHTML = `
      <div class="text-center py-12 bg-white rounded-2xl border border-dashed border-slate-300 p-6">
        <i class="fa-regular fa-folder-open text-3xl text-slate-300 mb-2"></i>
        <p class="text-xs text-slate-600 font-semibold mb-3">
          ${query ? 'Qidiruv bo‘yicha o‘quvchi topilmadi' : `"${escapeHtmlApp(state.currentClassName)}" sinfida hozircha o‘quvchilar mavjud emas.`}
        </p>
        ${isAdmin ? `
          <button 
            type="button" 
            onclick="openAddStudentModal()" 
            class="bg-blue-600 hover:bg-blue-700 text-white px-4 py-2 rounded-xl text-xs font-bold inline-flex items-center gap-1.5 transition shadow-xs active:scale-95"
          >
            <i class="fa-solid fa-user-plus text-[10px]"></i> + Birinchi o‘quvchini qo‘shish
          </button>
        ` : ''}
      </div>
    `;
    return;
  }

  studentsContainer.innerHTML = '';

  filteredStudents.forEach((student, index) => {
    const currentAtt = state.attendanceMap[student.id] || { status: null, reason: '' };
    const card = document.createElement('div');
    card.className = 'student-card bg-white rounded-2xl p-3.5 border border-slate-200/90 shadow-2xs transition-all';
    card.id = `student-card-${student.id}`;

    // Telegram profil holati nishoni (🟢 Ulangan / 🟡 Kutilmoqda / ⚪ Raqam yo'q)
    let statusBadgeHtml = '';
    if (student.parent_status === 'linked') {
      statusBadgeHtml = `
        <span class="inline-flex items-center gap-1 text-[10px] font-bold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded-full border border-emerald-200/70 shrink-0" title="Telegram xabarlari ulandi">
          <i class="fa-solid fa-circle text-[6px] text-emerald-500"></i> Ulangan
        </span>
      `;
    } else if (student.parent_status === 'pending') {
      statusBadgeHtml = `
        <span class="inline-flex items-center gap-1 text-[10px] font-bold text-amber-700 bg-amber-50 px-2 py-0.5 rounded-full border border-amber-200/70 shrink-0" title="Botda kontakt yuborishi kutilmoqda">
          <i class="fa-solid fa-clock text-[8px] text-amber-500"></i> Kutilmoqda
        </span>
      `;
    } else {
      statusBadgeHtml = `
        <span class="inline-flex items-center gap-1 text-[10px] font-semibold text-slate-500 bg-slate-100 px-2 py-0.5 rounded-full border border-slate-200 shrink-0">
          <i class="fa-solid fa-minus text-[8px]"></i> Raqam yo‘q
        </span>
      `;
    }

    const showReason = currentAtt.status === 'kechikdi' || currentAtt.status === 'sababli';
    const isMarkingDisabled = isFrozen || isAdmin;
    const disabledAttr = isMarkingDisabled ? 'disabled' : '';
    const disabledClass = isMarkingDisabled ? 'cursor-default pointer-events-none opacity-90' : '';

    // Admin tahrirlash va o'chirish tugmalari (Faqat adminga ko'rinadi)
    let adminButtonsHtml = '';
    if (isAdmin) {
      adminButtonsHtml = `
        <button 
          type="button" 
          class="edit-student-btn w-6 h-6 rounded-lg bg-slate-100 hover:bg-blue-50 hover:text-blue-600 text-slate-500 flex items-center justify-center text-[10px] transition"
          data-id="${student.id}"
          data-name="${escapeQuotes(student.full_name)}"
          data-class-id="${student.class_id}"
          data-phone="${escapeQuotes(student.parent_phone || '')}"
          title="O‘quvchini tahrirlash"
        >
          <i class="fa-solid fa-gear"></i>
        </button>
        <button 
          type="button" 
          class="delete-student-btn w-6 h-6 rounded-lg bg-slate-100 hover:bg-rose-50 hover:text-rose-600 text-slate-500 flex items-center justify-center text-[10px] transition"
          data-id="${student.id}"
          data-name="${escapeQuotes(student.full_name)}"
          title="O‘quvchini o‘chirish"
        >
          <i class="fa-solid fa-trash-can"></i>
        </button>
      `;
    }

    card.innerHTML = `
      <div class="flex items-start justify-between gap-2 mb-2">
        <div class="flex items-start gap-2.5">
          <span class="w-6 h-6 rounded-lg bg-slate-100 text-slate-700 font-bold text-xs flex items-center justify-center shrink-0 mt-0.5">
            ${index + 1}
          </span>
          <div>
            <h3 class="text-xs font-bold text-slate-900 leading-tight">${escapeHtmlApp(student.full_name)}</h3>
            <div class="flex items-center gap-2 mt-1">
              <span class="text-[11px] font-medium text-slate-600 flex items-center gap-1">
                <i class="fa-solid fa-phone text-[9px] text-slate-400"></i>
                <span>${escapeHtmlApp(formatPhoneDisplay(student.parent_phone))}</span>
              </span>
              ${isAdmin ? `
              <!-- Telefonni tezkor to'g'rilash (Qalamcha ✏️) -->
              <button 
                type="button" 
                class="quick-edit-phone-btn text-blue-600 hover:text-blue-800 p-0.5 transition"
                data-id="${student.id}"
                data-name="${escapeQuotes(student.full_name)}"
                data-phone="${escapeQuotes(student.parent_phone || '')}"
                title="Ota-ona telefon raqamini to‘g‘rilash"
              >
                <i class="fa-solid fa-pen text-[10px]"></i>
              </button>
              ` : ''}
            </div>
          </div>
        </div>

        <div class="flex items-center gap-1.5 shrink-0">
          ${statusBadgeHtml}
          ${adminButtonsHtml}
        </div>
      </div>

      <!-- Davomat 4 ta holat tugmalari: [Keldi], [Kelmadi], [Kechikdi], [Sababli] -->
      <div class="grid grid-cols-4 gap-1.5 mt-2.5">
        <button 
          type="button" 
          class="status-btn status-btn-keldi py-2 px-1 text-center rounded-xl text-xs font-bold border transition ${disabledClass} ${
            currentAtt.status === 'keldi'
              ? 'active'
              : 'bg-slate-50 border-slate-200 text-slate-700 hover:bg-emerald-50/60'
          }"
          data-student-id="${student.id}" 
          data-status="keldi"
          ${disabledAttr}
        >
          <div class="text-[11px]">✅ Keldi</div>
        </button>

        <button 
          type="button" 
          class="status-btn status-btn-kelmadi py-2 px-1 text-center rounded-xl text-xs font-bold border transition ${disabledClass} ${
            currentAtt.status === 'kelmadi'
              ? 'active'
              : 'bg-slate-50 border-slate-200 text-slate-700 hover:bg-rose-50/60'
          }"
          data-student-id="${student.id}" 
          data-status="kelmadi"
          ${disabledAttr}
        >
          <div class="text-[11px]">❌ Kelmadi</div>
        </button>

        <button 
          type="button" 
          class="status-btn status-btn-kechikdi py-2 px-1 text-center rounded-xl text-xs font-bold border transition ${disabledClass} ${
            currentAtt.status === 'kechikdi'
              ? 'active'
              : 'bg-slate-50 border-slate-200 text-slate-700 hover:bg-amber-50/60'
          }"
          data-student-id="${student.id}" 
          data-status="kechikdi"
          ${disabledAttr}
        >
          <div class="text-[11px]">⏱ Kechikdi</div>
        </button>

        <button 
          type="button" 
          class="status-btn status-btn-sababli py-2 px-1 text-center rounded-xl text-xs font-bold border transition ${disabledClass} ${
            currentAtt.status === 'sababli'
              ? 'active'
              : 'bg-slate-50 border-slate-200 text-slate-700 hover:bg-sky-50/60'
          }"
          data-student-id="${student.id}" 
          data-status="sababli"
          ${disabledAttr}
        >
          <div class="text-[11px]">📋 Sababli</div>
        </button>
      </div>

      ${isAdmin ? `
        <div class="text-[10px] text-indigo-700/80 font-medium mt-1.5 text-center flex items-center justify-center gap-1 bg-indigo-50/50 py-1 rounded-lg border border-indigo-100">
          <i class="fa-solid fa-eye text-[9px]"></i> Zavuch nazorati: Davomatni darsdagi fan o‘qituvchilari belgilaydi (Faqat ko‘rish)
        </div>
      ` : ''}

      <!-- Izoh maydoni (Kechikdi yoki Sababli holatida ochiladi) -->
      <div 
        id="reason-box-${student.id}" 
        class="mt-2.5 pt-2 border-t border-slate-100 ${showReason ? 'block' : 'hidden'}"
      >
        <input 
          type="text" 
          placeholder="Sabab yoki kechikish izohi (ixtiyoriy)..." 
          value="${studentEscape(currentAtt.reason || '')}"
          class="reason-input w-full bg-slate-50 border border-slate-200 rounded-lg px-2.5 py-1.5 text-xs text-slate-800 placeholder-slate-400 focus:bg-white focus:outline-none focus:ring-1 focus:ring-blue-500 transition ${disabledClass}"
          data-student-id="${student.id}"
          ${disabledAttr}
        />
      </div>
    `;

    studentsContainer.appendChild(card);
  });

  attachStudentCardListeners();
}

function escapeQuotes(str) {
  if (!str) return '';
  return String(str).replace(/"/g, '&quot;');
}

function studentEscape(str) {
  if (!str) return '';
  return String(str).replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function attachStudentCardListeners() {
  // Davomat holatini o'zgartirish
  const statusButtons = studentsContainer.querySelectorAll('.status-btn');
  statusButtons.forEach((btn) => {
    btn.onclick = () => {
      if (state.userRole === 'admin') {
        triggerHaptic('warning');
        showToast('Zavuch nazorati: Davomatni darsdagi fan o‘qituvchilari belgilaydi!', 'info');
        return;
      }
      if (state.isFrozen) {
        triggerHaptic('warning');
        showToast('Davomat kiritish vaqti (08:00 - 18:30) yakunlangan! Tizim muzlatilgan.', 'warning');
        return;
      }
      const studentId = parseInt(btn.getAttribute('data-student-id'), 10);
      const newStatus = btn.getAttribute('data-status');
      setStatus(studentId, newStatus);
    };
  });

  // Izoh yozish
  const reasonInputs = studentsContainer.querySelectorAll('.reason-input');
  reasonInputs.forEach((input) => {
    input.oninput = () => {
      if (state.isFrozen) return;
      const studentId = parseInt(input.getAttribute('data-student-id'), 10);
      if (state.attendanceMap[studentId]) {
        state.attendanceMap[studentId].reason = input.value;
      }
    };
  });

  // Qalamcha ✏️ orqali tezkor telefon o'zgartirish
  const quickPhoneButtons = studentsContainer.querySelectorAll('.quick-edit-phone-btn');
  quickPhoneButtons.forEach((btn) => {
    btn.onclick = async () => {
      triggerHaptic('light');
      const id = btn.getAttribute('data-id');
      const name = btn.getAttribute('data-name');
      const currentPhone = btn.getAttribute('data-phone') || '';

      const newPhone = prompt(`"${name}" o‘quvchisining ota-onasi telefon raqamini kiriting:\n(Masalan: +998901234567)`, currentPhone);
      if (newPhone === null) return; // Bekor qilindi

      try {
        const res = await apiFetch(`/api/students/${id}/phone`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ phone: newPhone.trim() })
        });
        const result = await res.json();
        if (result.success) {
          triggerHaptic('success');
          showToast(`"${name}" telefon raqami yangilandi!`);
          fetchStudents();
        } else {
          throw new Error(result.error || 'Yangilab bo‘lmadi');
        }
      } catch (err) {
        showToast(err.message || 'Xatolik yuz berdi', 'error');
      }
    };
  });

  // To'liq tahrirlash (Ism, sinf, telefon) - Admin uchun
  const editButtons = studentsContainer.querySelectorAll('.edit-student-btn');
  editButtons.forEach((btn) => {
    btn.onclick = () => {
      const id = btn.getAttribute('data-id');
      const name = btn.getAttribute('data-name');
      const classId = btn.getAttribute('data-class-id');
      const phone = btn.getAttribute('data-phone');
      openEditStudentModal(id, name, classId, phone);
    };
  });

  // O'chirish - Admin uchun
  const deleteButtons = studentsContainer.querySelectorAll('.delete-student-btn');
  deleteButtons.forEach((btn) => {
    btn.onclick = async () => {
      const id = btn.getAttribute('data-id');
      const name = btn.getAttribute('data-name');
      await deleteStudentAction(id, name);
    };
  });
}

function setStatus(studentId, status) {
  triggerHaptic('light');

  if (!state.attendanceMap[studentId]) {
    state.attendanceMap[studentId] = { status: null, reason: '' };
  }

  if (state.attendanceMap[studentId].status === status) {
    state.attendanceMap[studentId].status = null;
  } else {
    state.attendanceMap[studentId].status = status;
  }

  const card = document.getElementById(`student-card-${studentId}`);
  if (card) {
    const buttons = card.querySelectorAll('.status-btn');
    buttons.forEach((btn) => {
      const bStatus = btn.getAttribute('data-status');
      if (bStatus === state.attendanceMap[studentId].status) {
        btn.classList.add('active');
        btn.classList.remove('bg-slate-50', 'text-slate-700');
      } else {
        btn.classList.remove('active');
        btn.classList.add('bg-slate-50', 'text-slate-700');
      }
    });

    const reasonBox = document.getElementById(`reason-box-${studentId}`);
    if (reasonBox) {
      const currentSt = state.attendanceMap[studentId].status;
      if (currentSt === 'kechikdi' || currentSt === 'sababli') {
        reasonBox.classList.remove('hidden');
      } else {
        reasonBox.classList.add('hidden');
      }
    }
  }

  updateStats();
}

function updateStats() {
  let keldi = 0;
  let kelmadi = 0;
  let kechikdi = 0;
  let sababli = 0;
  let marked = 0;

  Object.values(state.attendanceMap).forEach((item) => {
    if (item.status) {
      marked++;
      if (item.status === 'keldi') keldi++;
      else if (item.status === 'kelmadi') kelmadi++;
      else if (item.status === 'kechikdi') kechikdi++;
      else if (item.status === 'sababli') sababli++;
    }
  });

  if (statKeldiEl) statKeldiEl.textContent = keldi;
  if (statKelmadiEl) statKelmadiEl.textContent = kelmadi;
  if (statKechikdiEl) statKechikdiEl.textContent = kechikdi;
  if (statSababliEl) statSababliEl.textContent = sababli;
  if (markedCountEl) markedCountEl.textContent = marked;

  let linked = 0;
  let pending = 0;
  state.students.forEach((s) => {
    if (s.parent_status === 'linked') linked++;
    else if (s.parent_status === 'pending') pending++;
  });
  if (statLinkedParentsEl) statLinkedParentsEl.textContent = linked;
  if (statPendingParentsEl) statPendingParentsEl.textContent = pending;

  if (tg?.MainButton) {
    if (marked > 0 && !state.isFrozen) {
      tg.MainButton.setText(`💾 DAVOMATNI SAQLASH (${marked}/${state.students.length})`);
      tg.MainButton.show();
    } else {
      tg.MainButton.hide();
    }
  }
}

// Barchasini "Keldi" qilish
if (markAllPresentBtn) {
  markAllPresentBtn.onclick = () => {
    if (state.userRole === 'admin') {
      showToast('Zavuch nazorati: Davomatni darsdagi fan o‘qituvchilari belgilaydi!', 'info');
      triggerHaptic('warning');
      return;
    }
    if (state.isFrozen) {
      showToast('Davomat kiritish vaqti (08:00 - 18:30) yakunlangan!', 'warning');
      return;
    }
    triggerHaptic('medium');
    if (state.students.length === 0) return;

    state.students.forEach((s) => {
      if (!state.attendanceMap[s.id]) {
        state.attendanceMap[s.id] = { status: 'keldi', reason: '' };
      } else {
        state.attendanceMap[s.id].status = 'keldi';
      }
    });

    renderStudentsList();
    updateStats();
    showToast('Barcha o‘quvchilar "Keldi" deb belgilandi');
  };
}

// Davomatni saqlash
async function saveAttendance() {
  if (state.userRole === 'admin') {
    showToast('Zavuch nazorati: Davomatni darsdagi fan o‘qituvchilari saqlaydi!', 'info');
    triggerHaptic('warning');
    return;
  }

  if (state.isFrozen) {
    showToast('Davomat kiritish vaqti (08:00 - 18:30) yakunlangan! Saqlash taqiqlanadi.', 'warning');
    triggerHaptic('warning');
    return;
  }

  if (!state.currentClassId) return;

  const records = Object.entries(state.attendanceMap)
    .filter(([_, data]) => data.status !== null)
    .map(([studentId, data]) => ({
      student_id: parseInt(studentId, 10),
      status: data.status,
      reason: data.reason || null
    }));

  if (records.length === 0) {
    showToast('Hech bo‘lmasa bitta o‘quvchi davomatini belgilang!', 'warning');
    triggerHaptic('warning');
    return;
  }

  // 1. Agar "Kelmadi" (❌) bo'lgan o'quvchilar bo'lsa, o'qituvchini 2-marta ogohlantirib amin bo'lish
  const absentStudents = records
    .filter(r => r.status === 'kelmadi')
    .map(r => state.students.find(s => s.id === r.student_id))
    .filter(Boolean);

  if (absentStudents.length > 0) {
    triggerHaptic('warning');
    const namesList = absentStudents.map((s, idx) => `${idx + 1}. ${s.full_name}`).join('\n');
    const confirmText = 
      `⚠️ DIQQAT! (2-marta amin bo'ling)\n\n` +
      `Quyidagi ${absentStudents.length} nafar o‘quvchi darsda YO‘Q (kelmadi) deb belgilandi:\n\n` +
      `${namesList}\n\n` +
      `"OK" ni bossangiz, ularning ota-onalariga Telegram orqali DARHOL ogohlantirish xabari yuboriladi.\n\n` +
      `Rostdan ham tasdiqlaysizmi?\n` +
      `(Eslatma: Agar o‘quvchi 15 daqiqa ichida yetib kelsa, uni "Kechikdi" deb o‘zgartirishingiz mumkin — ota-onasiga to‘g‘rilash xabari boradi)`;

    const isConfirmed = confirm(confirmText);
    if (!isConfirmed) {
      return; // O'qituvchi bekor qildi, saqlanmaydi va xabar ketmaydi
    }
  }

  if (saveAttendanceBtn) {
    saveAttendanceBtn.disabled = true;
    const iconEl = saveAttendanceBtn.querySelector('i');
    if (iconEl) iconEl.className = 'fa-solid fa-spinner fa-spin';
    if (saveBtnText) saveBtnText.textContent = 'Saqlanmoqda...';
  }

  try {
    const res = await apiFetch('/api/attendance', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        classId: state.currentClassId,
        date: state.currentDate,
        lessonOrder: state.selectedLessonOrder || 0,
        subject: state.selectedSubject || '',
        records: records
      })
    });

    const result = await res.json();

    if (res.ok && result.success) {
      triggerHaptic('success');
      const subjectInfo = state.selectedSubject ? `"${state.selectedSubject}" (${state.selectedLessonOrder}-dars) bo‘yicha ` : '';
      const msg = absentStudents.length > 0 
        ? `✅ ${subjectInfo}saqlandi! ${absentStudents.length} ta o‘quvchi ota-onasiga tezkor xabar yuborildi.` 
        : `✅ ${subjectInfo}${result.savedCount} ta o‘quvchi davomati saqlandi!`;
      showToast(msg, 'success');
      if (tg?.showAlert) {
        tg.showAlert(`${state.currentClassName} sinfi ${subjectInfo}davomati saqlandi!`);
      }
      fetchStudents();
    } else {
      if (res.status === 403 || result.isFrozen) {
        state.isFrozen = true;
        state.freezeReason = result.error;
        updateFreezeUI();
      }
      throw new Error(result.error || 'Saqlashda xatolik');
    }
  } catch (err) {
    console.error('Save attendance error:', err);
    triggerHaptic('error');
    showToast(err.message || 'Saqlashda xatolik yuz berdi', 'error');
  } finally {
    updateSaveBtnLabel();
  }
}

if (saveAttendanceBtn) saveAttendanceBtn.onclick = saveAttendance;
if (tg?.MainButton) tg.MainButton.onClick(saveAttendance);

// ==========================================
// 8. MA'MURIYAT MONITORINGI (9-A SINF NAZORATI)
// ==========================================
if (openAdminSummaryBtn) {
  openAdminSummaryBtn.onclick = async () => {
    triggerHaptic('light');
    if (summaryModalDate) summaryModalDate.textContent = `${state.currentDate} sanasidagi 9-A sinf nazorati`;
    if (summaryClassesList) summaryClassesList.innerHTML = '<div class="text-center py-6 text-slate-400 text-xs"><i class="fa-solid fa-spinner fa-spin mr-1"></i> Ma‘lumotlar tahlil qilinmoqda...</div>';
    if (adminSummaryModal) adminSummaryModal.classList.remove('hidden');

    try {
      const res = await apiFetch(`/api/admin/summary?date=${encodeURIComponent(state.currentDate)}`);
      const data = await res.json();

      if (!data.success) {
        throw new Error(data.error || 'Yuklab bo‘lmadi');
      }

      let done = 0;
      let partial = 0;
      let unmarked = 0;

      if (summaryClassesList) summaryClassesList.innerHTML = '';
      data.summary.forEach((item) => {
        if (item.status === 'completed') done++;
        else if (item.status === 'partial') partial++;
        else unmarked++;

        const div = document.createElement('div');
        div.className = 'p-3 rounded-xl border border-slate-200/90 bg-slate-50 flex items-center justify-between text-xs';

        let statusBadge = '';
        if (item.status === 'completed') {
          statusBadge = '<span class="text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800">✅ To‘liq</span>';
        } else if (item.status === 'partial') {
          statusBadge = '<span class="text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-100 text-amber-800">⏱ Qisman</span>';
        } else {
          statusBadge = '<span class="text-[10px] font-bold px-2 py-0.5 rounded-full bg-rose-100 text-rose-800">❌ Kiritilmagan</span>';
        }

        div.innerHTML = `
          <div>
            <div class="font-bold text-slate-900 text-xs">${escapeHtmlApp(item.name)}-sinf</div>
            <div class="text-[10px] text-slate-500 mt-0.5">
              O‘quvchilar: <b>${item.student_count}</b> | Belgilandi: <b>${item.marked_count}</b>
            </div>
          </div>
          <div class="text-right">
            ${statusBadge}
          </div>
        `;
        if (summaryClassesList) summaryClassesList.appendChild(div);
      });

      if (summaryDoneCount) summaryDoneCount.textContent = done;
      if (summaryPartialCount) summaryPartialCount.textContent = partial;
      if (summaryUnmarkedCount) summaryUnmarkedCount.textContent = unmarked;

      if (summaryDispatchStatus) {
        if (data.isDispatched) {
          summaryDispatchStatus.innerHTML = '<span class="text-emerald-600 font-bold"><i class="fa-solid fa-circle-check"></i> Bugungi hisobot ota-onalarga yuborilgan va qulflangan</span>';
        } else {
          summaryDispatchStatus.innerHTML = '<span class="text-slate-500"><i class="fa-solid fa-clock"></i> Soat 18:30 da avtomat yuboriladi</span>';
        }
      }
    } catch (err) {
      if (summaryClassesList) summaryClassesList.innerHTML = `<div class="text-center py-6 text-rose-500 text-xs">${escapeHtmlApp(err.message)}</div>`;
    }
  };
}

// ==========================================
// 9. O'QUVCHI CRUD BOSHQARUVI (ADMIN)
// ==========================================
function populateClassDropdown(selectEl, selectedId = null) {
  if (!selectEl) return;
  selectEl.innerHTML = '';
  state.classes.forEach((c) => {
    const opt = document.createElement('option');
    opt.value = c.id;
    opt.textContent = `${c.name}-sinf`;
    if (selectedId && c.id === parseInt(selectedId, 10)) {
      opt.selected = true;
    }
    selectEl.appendChild(opt);
  });
}

function openAddStudentModal() {
  triggerHaptic('light');
  if (studentModalTitle) studentModalTitle.textContent = 'Yangi o‘quvchi qo‘shish';
  if (editStudentId) editStudentId.value = '';
  if (studentFullNameInput) studentFullNameInput.value = '';
  if (studentPhoneInput) studentPhoneInput.value = '';

  populateClassDropdown(studentClassSelect, state.currentClassId);
  if (studentFormModal) studentFormModal.classList.remove('hidden');
  if (studentFullNameInput) studentFullNameInput.focus();
}

if (openAddStudentBtn) openAddStudentBtn.onclick = openAddStudentModal;

function openEditStudentModal(id, fullName, classId, phone) {
  triggerHaptic('light');
  if (studentModalTitle) studentModalTitle.textContent = 'O‘quvchini tahrirlash';
  if (editStudentId) editStudentId.value = id;
  if (studentFullNameInput) studentFullNameInput.value = fullName || '';
  if (studentPhoneInput) studentPhoneInput.value = phone || '';

  populateClassDropdown(studentClassSelect, classId || state.currentClassId);
  if (studentFormModal) studentFormModal.classList.remove('hidden');
  if (studentFullNameInput) studentFullNameInput.focus();
}

if (saveStudentFormBtn) {
  saveStudentFormBtn.onclick = async () => {
    const fullName = studentFullNameInput?.value.trim();
    const classId = studentClassSelect?.value;
    const phone = studentPhoneInput?.value.trim();
    const studentId = editStudentId?.value;

    if (!fullName) {
      showToast('O‘quvchi F.I.SH kiritilishi shart!', 'warning');
      studentFullNameInput?.focus();
      return;
    }

    if (!classId) {
      showToast('Sinfni tanlang!', 'warning');
      return;
    }

    saveStudentFormBtn.disabled = true;
    saveStudentFormBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Saqlanmoqda...';

    try {
      let res;
      if (studentId) {
        res = await apiFetch(`/api/students/${studentId}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            full_name: fullName,
            class_id: parseInt(classId, 10),
            parent_phone: phone
          })
        });
      } else {
        res = await apiFetch('/api/students', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            full_name: fullName,
            class_id: parseInt(classId, 10),
            parent_phone: phone
          })
        });
      }

      const result = await res.json();
      if (result.success) {
        triggerHaptic('success');
        showToast(studentId ? 'O‘quvchi muvaffaqiyatli yangilandi!' : 'Yangi o‘quvchi qo‘shildi!');
        if (studentFormModal) studentFormModal.classList.add('hidden');
        await fetchClasses();
        if (parseInt(classId, 10) === state.currentClassId) {
          fetchStudents();
        } else {
          const targetClass = state.classes.find((c) => c.id === parseInt(classId, 10));
          if (targetClass) {
            selectClass(targetClass.id, targetClass.name);
          }
        }
      } else {
        throw new Error(result.error || 'Xatolik yuz berdi');
      }
    } catch (err) {
      console.error('Student save error:', err);
      showToast(err.message || 'Saqlashda xatolik', 'error');
    } finally {
      saveStudentFormBtn.disabled = false;
      saveStudentFormBtn.innerHTML = '<i class="fa-solid fa-check"></i> Saqlash';
    }
  };
}

async function deleteStudentAction(id, name) {
  const proceed = confirm(`Haqiqatan ham "${name}" o‘quvchisini o‘chirmoqchimisiz?\nUning barcha davomat yozuvlari ham o‘chiriladi.`);
  if (!proceed) return;

  try {
    const res = await apiFetch(`/api/students/${id}`, {
      method: 'DELETE'
    });
    const result = await res.json();
    if (result.success) {
      triggerHaptic('success');
      showToast('O‘quvchi muvaffaqiyatli o‘chirildi!');
      await fetchClasses();
      fetchStudents();
    } else {
      throw new Error(result.error || 'O‘chirib bo‘lmadi');
    }
  } catch (err) {
    console.error('Delete student error:', err);
    showToast(err.message || 'O‘chirishda xatolik', 'error');
  }
}

// ==========================================
// 10. EXCEL IMPORT (OMMAVIY YUKLASH - ADMIN)
// ==========================================
if (openExcelImportBtn) {
  openExcelImportBtn.onclick = () => {
    triggerHaptic('light');
    state.selectedExcelFile = null;
    if (excelFileInput) excelFileInput.value = '';
    if (fileNameLabel) fileNameLabel.textContent = '.xlsx yoki .xls faylni tanlang';
    if (excelImportModal) excelImportModal.classList.remove('hidden');
  };
}

if (dropZone) {
  dropZone.onclick = () => {
    excelFileInput?.click();
  };

  dropZone.ondragover = (e) => {
    e.preventDefault();
    dropZone.classList.add('bg-blue-50', 'border-blue-400');
  };
  dropZone.ondragleave = () => {
    dropZone.classList.remove('bg-blue-50', 'border-blue-400');
  };
  dropZone.ondrop = (e) => {
    e.preventDefault();
    dropZone.classList.remove('bg-blue-50', 'border-blue-400');
    if (e.dataTransfer.files && e.dataTransfer.files[0]) {
      const file = e.dataTransfer.files[0];
      state.selectedExcelFile = file;
      if (fileNameLabel) fileNameLabel.innerHTML = `Tanlandi: <b>${escapeHtmlApp(file.name)}</b> (${Math.round(file.size / 1024)} KB)`;
      triggerHaptic('light');
    }
  };
}

if (excelFileInput) {
  excelFileInput.onchange = (e) => {
    const file = e.target.files[0];
    if (file) {
      state.selectedExcelFile = file;
      if (fileNameLabel) fileNameLabel.innerHTML = `Tanlandi: <b>${escapeHtmlApp(file.name)}</b> (${Math.round(file.size / 1024)} KB)`;
      triggerHaptic('light');
    }
  };
}

if (submitExcelImportBtn) {
  submitExcelImportBtn.onclick = async () => {
    if (!state.selectedExcelFile) {
      showToast('Iltimos, avval Excel (.xlsx) faylini tanlang!', 'warning');
      return;
    }

    const formData = new FormData();
    formData.append('file', state.selectedExcelFile);

    submitExcelImportBtn.disabled = true;
    submitExcelImportBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Yuklanmoqda...';

    try {
      const res = await apiFetch('/api/import/excel', {
        method: 'POST',
        body: formData
      });
      const result = await res.json();

      if (result.success) {
        triggerHaptic('success');
        showToast(result.message || 'Excel muvaffaqiyatli yuklandi!');
        if (excelImportModal) excelImportModal.classList.add('hidden');
        await fetchClasses();
        fetchStudents();
      } else {
        throw new Error(result.error || 'Yuklashda xatolik');
      }
    } catch (err) {
      console.error('Excel import error:', err);
      showToast(err.message || 'Excel yuklashda xatolik', 'error');
    } finally {
      submitExcelImportBtn.disabled = false;
      submitExcelImportBtn.innerHTML = '<i class="fa-solid fa-upload"></i> Faylni yuklash';
    }
  };
}

// ==========================================
// 11. EXCEL EXPORT (OYLIK DAVOMAT JURNALI - ADMIN)
// ==========================================
if (openExcelExportBtn) {
  openExcelExportBtn.onclick = () => {
    triggerHaptic('light');
    populateClassDropdown(exportClassSelect, state.currentClassId);
    const currentMonthStr = getTashkentTodayStr().slice(0, 7);
    if (exportMonthInput) exportMonthInput.value = currentMonthStr;
    if (excelExportModal) excelExportModal.classList.remove('hidden');
  };
}

if (submitExcelExportBtn) {
  submitExcelExportBtn.onclick = async () => {
    const classId = exportClassSelect?.value;
    const month = exportMonthInput?.value;

    if (!classId) {
      showToast('Sinfni tanlang!', 'warning');
      return;
    }
    if (!month) {
      showToast('Oyni tanlang!', 'warning');
      return;
    }

    triggerHaptic('success');
    showToast('Oylik jurnal shakllanmoqda, yuklab olish boshlandi...');
    if (excelExportModal) excelExportModal.classList.add('hidden');

    try {
      const downloadUrl = `/api/export/excel?classId=${encodeURIComponent(classId)}&month=${encodeURIComponent(month)}`;
      const res = await apiFetch(downloadUrl);
      if (!res.ok) {
        const errText = await res.text();
        throw new Error(errText || 'Yuklab olishda xatolik');
      }
      const blob = await res.blob();
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = `Davomat_${month}.xlsx`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
    } catch (err) {
      showToast(err.message || 'Excel yuklab olishda xatolik', 'error');
    }
  };
}

// ==========================================
// 11.1 O'QITUVCHILAR VA SINF RAHBARLARI BOSHQARUVI
// ==========================================
async function fetchTeachers() {
  if (!teachersListContainer) return;
  teachersListContainer.innerHTML = `
    <div class="p-4 text-center text-slate-400 text-xs">
      <i class="fa-solid fa-spinner fa-spin text-base mb-1 block text-purple-600"></i>
      O‘qituvchilar ro‘yxati yuklanmoqda...
    </div>
  `;

  try {
    const res = await apiFetch('/api/teachers');
    const data = await res.json();

    if (!data.success || !Array.isArray(data.data)) {
      teachersListContainer.innerHTML = `<div class="p-3 text-center text-rose-500 text-xs font-semibold">Yuklab bo‘lmadi: ${escapeHtmlApp(data.error || 'Noma‘lum xato')}</div>`;
      return;
    }

    const teachers = data.data;
    if (teachers.length === 0) {
      teachersListContainer.innerHTML = `
        <div class="p-4 text-center text-slate-400 text-xs">
          Biriktirilgan o‘qituvchilar topilmadi. Pastdagi forma orqali sinf rahbarini qo‘shing.
        </div>
      `;
      return;
    }

    teachersListContainer.innerHTML = teachers.map((t) => {
      const isLinked = Boolean(t.chat_id);
      const isPlaceholder = !t.phone || t.phone_norm?.startsWith('teacher_');
      const displayPhone = isPlaceholder ? 'Telefon kiritilmagan' : formatPhoneDisplay(t.phone);
      const statusHtml = isLinked
        ? `<span class="inline-flex items-center gap-1 text-[10px] text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-full font-bold"><i class="fa-solid fa-circle-check"></i> Telegram: Ulangan</span>`
        : `<span class="inline-flex items-center gap-1 text-[10px] text-slate-500 bg-slate-100 border border-slate-200 px-2 py-0.5 rounded-full font-semibold"><i class="fa-regular fa-clock"></i> Telegram: Kutilmoqda</span>`;

      const isAdmin = t.role === 'admin';
      const roleBadge = isAdmin
        ? `<span class="bg-indigo-100 text-indigo-800 text-[10px] font-black px-2 py-0.5 rounded-md border border-indigo-200 uppercase">${escapeHtmlApp(t.full_name?.includes('Zavuch') ? 'Zavuch' : 'Ma‘muriyat')}</span>`
        : `<span class="bg-purple-100 text-purple-800 text-[10px] font-black px-2 py-0.5 rounded-md border border-purple-200 uppercase">${escapeHtmlApp(t.class_name || '9-sinf')}</span>`;

      const deleteBtn = isAdmin
        ? ''
        : `<button class="delete-teacher-btn p-1.5 text-slate-400 hover:text-rose-600 hover:bg-rose-50 rounded-lg transition" 
              data-id="${t.id}" 
              data-name="${escapeHtmlApp(t.full_name)}"
              title="O‘chirish">
              <i class="fa-solid fa-trash-can"></i>
            </button>`;

      return `
        <div class="bg-white border ${isAdmin ? 'border-indigo-200 bg-indigo-50/20' : 'border-slate-200'} rounded-xl p-3 flex items-center justify-between gap-2 shadow-2xs hover:border-purple-200 transition">
          <div class="min-w-0 flex-1">
            <div class="flex items-center gap-2 mb-1">
              ${roleBadge}
              <span class="font-bold text-xs text-slate-900 truncate">${escapeHtmlApp(t.full_name)}</span>
            </div>
            <div class="text-[11px] text-slate-600 flex items-center gap-1.5 flex-wrap">
              <span class="font-medium"><i class="fa-solid fa-phone text-[10px] text-slate-400"></i> ${escapeHtmlApp(displayPhone)}</span>
              ${statusHtml}
            </div>
          </div>
          <div class="flex items-center gap-1 shrink-0">
            <button class="edit-teacher-btn p-1.5 text-slate-500 hover:text-purple-600 hover:bg-purple-50 rounded-lg transition" 
              data-id="${t.id}" 
              data-name="${escapeHtmlApp(t.full_name)}" 
              data-phone="${escapeHtmlApp(t.phone || '')}" 
              data-class="${t.class_id || 1}"
              title="Tahrirlash">
              <i class="fa-solid fa-pen-to-square"></i>
            </button>
            ${deleteBtn}
          </div>
        </div>
      `;
    }).join('');

    // Tahrirlash tugmalari
    teachersListContainer.querySelectorAll('.edit-teacher-btn').forEach((btn) => {
      btn.onclick = () => {
        triggerHaptic('light');
        const id = btn.dataset.id;
        const name = btn.dataset.name;
        const phone = btn.dataset.phone;
        const classId = btn.dataset.class;

        if (teacherIdInput) teacherIdInput.value = id;
        if (teacherNameInput) teacherNameInput.value = name;
        if (teacherPhoneInput) teacherPhoneInput.value = phone;
        if (teacherClassSelect) teacherClassSelect.value = classId;
        if (teacherFormTitle) teacherFormTitle.textContent = 'O‘qituvchini tahrirlash';
        if (cancelTeacherEditBtn) cancelTeacherEditBtn.classList.remove('hidden');
        if (teacherNameInput) teacherNameInput.focus();
      };
    });

    // O'chirish tugmalari
    teachersListContainer.querySelectorAll('.delete-teacher-btn').forEach((btn) => {
      btn.onclick = async () => {
        const id = btn.dataset.id;
        const name = btn.dataset.name;
        if (!confirm(`Haqiqatan ham "${name}" o‘qituvchisini ro‘yxatdan o‘chirmoqchimisiz?`)) return;

        triggerHaptic('warning');
        try {
          const res = await apiFetch(`/api/teachers/${id}`, { method: 'DELETE' });
          const resData = await res.json();
          if (resData.success) {
            showToast('O‘qituvchi muvaffaqiyatli o‘chirildi', 'success');
            fetchTeachers();
          } else {
            showToast(resData.error || 'O‘chirishda xatolik', 'error');
          }
        } catch (err) {
          showToast('Server bilan bog‘lanishda xatolik', 'error');
        }
      };
    });

  } catch (err) {
    console.error('fetchTeachers xatosi:', err);
    teachersListContainer.innerHTML = `<div class="p-3 text-center text-rose-500 text-xs">Yuklashda xatolik yuz berdi.</div>`;
  }
}

function resetTeacherForm() {
  if (teacherIdInput) teacherIdInput.value = '';
  if (teacherNameInput) teacherNameInput.value = '';
  if (teacherPhoneInput) teacherPhoneInput.value = '';
  if (teacherClassSelect) teacherClassSelect.value = String(state.currentClassId || state.classes[0]?.id || '1');
  if (teacherFormTitle) teacherFormTitle.textContent = 'Rahbar biriktirish / o‘zgartirish';
  if (cancelTeacherEditBtn) cancelTeacherEditBtn.classList.add('hidden');
}

if (cancelTeacherEditBtn) {
  cancelTeacherEditBtn.onclick = () => {
    resetTeacherForm();
  };
}

if (openTeachersBtn) {
  openTeachersBtn.onclick = () => {
    triggerHaptic('light');
    populateClassDropdown(teacherClassSelect, state.currentClassId);
    resetTeacherForm();
    if (teachersModal) teachersModal.classList.remove('hidden');
    fetchTeachers();
  };
}

if (saveTeacherBtn) {
  saveTeacherBtn.onclick = async () => {
    const id = teacherIdInput ? teacherIdInput.value : '';
    const full_name = teacherNameInput ? teacherNameInput.value.trim() : '';
    const phone = teacherPhoneInput ? teacherPhoneInput.value.trim() : '';
    const class_id = teacherClassSelect ? teacherClassSelect.value : (state.currentClassId || '1');

    if (!full_name) {
      showToast('O‘qituvchi F.I.SH ni kiriting', 'error');
      if (teacherNameInput) teacherNameInput.focus();
      return;
    }

    triggerHaptic('medium');
    saveTeacherBtn.disabled = true;
    saveTeacherBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Saqlanmoqda...';

    try {
      const res = await apiFetch('/api/teachers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, full_name, phone, class_id })
      });
      const data = await res.json();

      if (data.success) {
        showToast('O‘qituvchi muvaffaqiyatli saqlandi va sinfga biriktirildi!', 'success');
        resetTeacherForm();
        fetchTeachers();
      } else {
        showToast(data.error || 'Saqlashda xatolik', 'error');
      }
    } catch (err) {
      showToast('Server bilan bog‘lanishda xatolik', 'error');
    } finally {
      saveTeacherBtn.disabled = false;
      saveTeacherBtn.innerHTML = '<i class="fa-solid fa-check"></i> Saqlash va biriktirish';
    }
  };
}

// ==========================================
// 11.2 SERVER VA BAZA ZAXIRASI (BACKUP & RESTORE)
// ==========================================
if (openBackupBtn) {
  openBackupBtn.onclick = async () => {
    triggerHaptic('light');
    if (backupModal) backupModal.classList.remove('hidden');
    if (backupModalDbType) {
      backupModalDbType.textContent = 'Tekshirilmoqda...';
      try {
        const res = await fetch('/health');
        const data = await res.json();
        if (data && data.db === 'postgresql') {
          backupModalDbType.innerHTML = '<span class="text-purple-600 font-bold">🐘 PostgreSQL (Doimiy bulutli)</span>';
        } else {
          backupModalDbType.innerHTML = '<span class="text-amber-600 font-bold">📦 SQLite (Lokal xotira)</span>';
        }
      } catch (e) {
        backupModalDbType.textContent = 'SQLite / Server faol';
      }
    }
  };
}

if (downloadBackupBtn) {
  downloadBackupBtn.onclick = async () => {
    triggerHaptic('light');
    downloadBackupBtn.disabled = true;
    try {
      const res = await apiFetch('/api/backup/export');
      if (!res.ok) throw new Error('Zaxirani yuklab bo‘lmadi');
      const blob = await res.blob();
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = `edumemory_backup_${state.currentDate}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
      showToast('Zaxira fayli yuklab olindi!', 'success');
    } catch (err) {
      showToast(err.message || 'Zaxira olishda xatolik', 'error');
    } finally {
      downloadBackupBtn.disabled = false;
    }
  };
}

if (triggerRestoreBtn && restoreBackupFileInput) {
  triggerRestoreBtn.onclick = () => {
    triggerHaptic('light');
    restoreBackupFileInput.value = '';
    restoreBackupFileInput.click();
  };

  restoreBackupFileInput.onchange = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (!confirm('Haqiqatan ham ushbu zaxira faylidan barcha ma‘lumotlarni bazaga tiklamoqchimisiz?')) {
      return;
    }

    triggerHaptic('medium');
    triggerRestoreBtn.disabled = true;
    triggerRestoreBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Tiklanmoqda...';

    try {
      const text = await file.text();
      const backupData = JSON.parse(text);

      const res = await apiFetch('/api/backup/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(backupData)
      });
      const data = await res.json();

      if (data.success) {
        showToast('Baza ma‘lumotlari muvaffaqiyatli tiklandi!', 'success');
        if (backupModal) backupModal.classList.add('hidden');
        fetchClasses();
        fetchStudents();
      } else {
        showToast(data.error || 'Tiklashda xatolik', 'error');
      }
    } catch (err) {
      showToast('Noto‘g‘ri JSON fayl yoki server xatosi: ' + err.message, 'error');
    } finally {
      triggerRestoreBtn.disabled = false;
      triggerRestoreBtn.innerHTML = '<i class="fa-solid fa-upload"></i> Faylni tanlash va Tiklash';
    }
  };
}

// ==========================================
// 11.3 DARS JADVALI (RASPISANIYA) BOSHQARUVI
// ==========================================
async function openTimetableModal() {
  triggerHaptic('light');
  if (timetableModal) timetableModal.classList.remove('hidden');

  // Bugungi hafta kunini aniqlash (Asia/Tashkent, 1=Du, ..., 6=Shan)
  const todayDay = getTashkentNowParts().dayOfWeek;
  state.selectedTimetableDay = (todayDay >= 1 && todayDay <= 6) ? todayDay : 1;

  await fetchTimetableData();
  renderTimetableTabs();
  renderTimetableLessons();
}

if (openTimetableBtn) {
  openTimetableBtn.onclick = openTimetableModal;
}

if (adminTimetableBtn) {
  adminTimetableBtn.onclick = openTimetableModal;
}

async function fetchTimetableData(force = false) {
  if (!state.authenticated) return;
  const classId = state.currentClassId || 1;
  if (!force && state.timetableData && state.timetableData.length > 0 && state.timetableClassId === classId) return;

  if (timetableCardsContainer) {
    timetableCardsContainer.innerHTML = `
      <div class="text-center py-8 text-slate-400 text-xs">
        <i class="fa-solid fa-spinner fa-spin text-xl mb-1 text-blue-500"></i>
        <p>Dars jadvali yuklanmoqda...</p>
      </div>
    `;
  }

  try {
    const res = await apiFetch(`/api/classes/${classId}/timetable`);
    const result = await res.json();
    if (result.success) {
      state.timetableClassId = classId;
      state.timetableData = result.data || [];
      state.timetableDays = result.days || {
        1: 'Dushanba', 2: 'Seshanba', 3: 'Chorshanba', 4: 'Payshanba', 5: 'Juma', 6: 'Shanba'
      };
      state.timetableTimes = result.times || {};
    } else {
      showToast('Dars jadvalini yuklashda xatolik', 'error');
    }
  } catch (err) {
    showToast('Server bilan bog‘lanishda xatolik', 'error');
  }
}

function renderTimetableTabs() {
  if (!timetableDayTabs) return;
  timetableDayTabs.innerHTML = '';

  const dayList = [
    { id: 1, name: 'Dushanba', short: 'Du' },
    { id: 2, name: 'Seshanba', short: 'Se' },
    { id: 3, name: 'Chorshanba', short: 'Chor' },
    { id: 4, name: 'Payshanba', short: 'Pay' },
    { id: 5, name: 'Juma', short: 'Jum' },
    { id: 6, name: 'Shanba', short: 'Shan' }
  ];

  dayList.forEach(day => {
    const isSelected = state.selectedTimetableDay === day.id;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `px-3 py-1.5 rounded-xl text-xs font-bold shrink-0 transition active:scale-95 ${
      isSelected
        ? 'bg-blue-600 text-white shadow-xs'
        : 'bg-slate-100 hover:bg-slate-200 text-slate-700'
    }`;
    btn.innerHTML = `<span>${day.short}</span> <span class="hidden sm:inline">${day.name.slice(2)}</span>`;
    btn.onclick = () => {
      triggerHaptic('light');
      state.selectedTimetableDay = day.id;
      renderTimetableTabs();
      renderTimetableLessons();
    };
    timetableDayTabs.appendChild(btn);
  });
}

function renderTimetableLessons() {
  if (!timetableCardsContainer) return;
  const dayId = state.selectedTimetableDay;
  const dayName = state.timetableDays[dayId] || 'Dushanba';

  if (timetableCurrentDayTitle) {
    timetableCurrentDayTitle.textContent = dayName;
  }

  const dayLessons = (state.timetableData || []).filter(item => item.day_of_week === dayId);

  if (timetableLessonCountBadge) {
    timetableLessonCountBadge.textContent = `${dayLessons.length} ta dars`;
  }

  if (dayLessons.length === 0) {
    timetableCardsContainer.innerHTML = `
      <div class="text-center py-8 text-slate-400 text-xs">
        <i class="fa-regular fa-calendar-xmark text-2xl mb-1 text-slate-300"></i>
        <p>Bu kunga darslar belgilanmagan</p>
      </div>
    `;
    return;
  }

  let html = '';
  dayLessons.forEach(lesson => {
    const timeStr = (lesson.start_time && lesson.end_time)
      ? `${lesson.start_time} - ${lesson.end_time}`
      : (state.timetableTimes[lesson.lesson_order]
          ? `${state.timetableTimes[lesson.lesson_order].start} - ${state.timetableTimes[lesson.lesson_order].end}`
          : '');

    html += `
      <div class="bg-slate-50 hover:bg-white border border-slate-200 hover:border-blue-300 rounded-xl p-3 transition shadow-2xs flex items-center gap-3">
        <div class="w-9 h-9 rounded-xl bg-gradient-to-tr from-blue-600 to-indigo-600 text-white font-black text-sm flex items-center justify-center shrink-0 shadow-xs">
          ${lesson.lesson_order}
        </div>
        <div class="flex-1 min-w-0">
          <div class="flex items-center justify-between gap-2">
            <h4 class="font-bold text-slate-900 text-xs sm:text-sm truncate leading-snug">
              ${escapeHtmlApp(lesson.subject)}
            </h4>
            ${timeStr ? `
              <span class="text-[10px] font-semibold text-blue-700 bg-blue-100/70 border border-blue-200/60 px-1.5 py-0.5 rounded-md shrink-0">
                ${timeStr}
              </span>
            ` : ''}
          </div>
          <div class="text-[11px] text-slate-500 flex items-center gap-1.5 mt-0.5 truncate">
            <i class="fa-solid fa-chalkboard-user text-purple-500 text-[10px]"></i>
            <span class="truncate">${escapeHtmlApp(lesson.teacher_name || 'Biriktirilmagan')}</span>
          </div>
        </div>
      </div>
    `;
  });

  timetableCardsContainer.innerHTML = html;
}

function renderTodayLessonsWidget() {
  if (!todayLessonsList) return;

  const d = new Date(state.currentDate + 'T12:00:00+05:00');
  let dayOfWeek = d.getDay(); // 0 = Yakshanba, 1..6 = Dushanba..Shanba
  const dayName = state.timetableDays[dayOfWeek] || (dayOfWeek === 0 ? 'Yakshanba' : 'Dushanba');

  if (todayScheduleSubtitle) {
    todayScheduleSubtitle.textContent = `${dayName} — 2-smena darslari va o‘qituvchilar`;
  }

  if (dayOfWeek === 0) {
    todayLessonsList.innerHTML = `
      <div class="text-center py-3 px-2 bg-slate-50 rounded-xl text-slate-500 text-xs">
        <i class="fa-regular fa-sun text-amber-500 mr-1"></i> Bugun yakshanba — dam olish kuni. Darslar dushanbadan shanbagacha 13:15 – 18:15 da bo‘lib o‘tadi.
      </div>
    `;
    return;
  }

  const lessons = (state.timetableData || []).filter(item => item.day_of_week === dayOfWeek);

  if (lessons.length === 0) {
    todayLessonsList.innerHTML = `
      <div class="text-center py-3 px-2 bg-slate-50 rounded-xl text-slate-500 text-xs">
        <i class="fa-regular fa-calendar-xmark text-slate-400 mr-1"></i> Bugungi kunga darslar belgilanmagan.
      </div>
    `;
    return;
  }

  lessons.sort((a, b) => a.lesson_order - b.lesson_order);

  // Agar dars tanlanmagan bo'lsa yoki mavjud bo'lmasa, Toshkent vaqtiga qarab yoki 1-darsni avtomatik tanlash
  const orderExists = lessons.some(l => l.lesson_order === state.selectedLessonOrder);
  if (!orderExists && lessons.length > 0) {
    const tNow = getTashkentNowParts();
    const currentMinutes = tNow.hour * 60 + tNow.minute;
    let autoLesson = lessons[0];
    for (const l of lessons) {
      const times = state.timetableTimes[l.lesson_order];
      if (times && times.start && times.end) {
        const [sh, sm] = times.start.split(':').map(Number);
        const [eh, em] = times.end.split(':').map(Number);
        const startM = sh * 60 + sm;
        const endM = eh * 60 + em;
        if (currentMinutes >= startM && currentMinutes <= endM) {
          autoLesson = l;
          break;
        }
      }
    }
    state.selectedLessonOrder = autoLesson.lesson_order;
    state.selectedSubject = autoLesson.subject;
    state.selectedTeacher = autoLesson.teacher_name || '';
    updateSaveBtnLabel();
  }

  let html = '';
  lessons.forEach(l => {
    const isSelected = state.selectedLessonOrder === l.lesson_order;
    const timeStr = (l.start_time && l.end_time)
      ? `${l.start_time} - ${l.end_time}`
      : (state.timetableTimes[l.lesson_order]
          ? `${state.timetableTimes[l.lesson_order].start} - ${state.timetableTimes[l.lesson_order].end}`
          : '');

    html += `
      <div 
        class="today-lesson-card cursor-pointer p-2.5 rounded-xl transition flex items-center justify-between gap-2 border select-none ${
          isSelected 
            ? 'bg-blue-50/95 border-blue-500 shadow-xs ring-1 ring-blue-400' 
            : 'bg-slate-50/90 hover:bg-slate-100 border-slate-200/70 hover:border-slate-300'
        }"
        data-order="${l.lesson_order}"
        data-subject="${escapeQuotes(l.subject)}"
        data-teacher="${escapeQuotes(l.teacher_name || '')}"
      >
        <div class="flex items-center gap-2.5 min-w-0">
          <span class="w-7 h-7 rounded-lg ${isSelected ? 'bg-blue-600 text-white' : 'bg-slate-200 text-slate-700'} font-bold text-xs flex items-center justify-center shrink-0 shadow-2xs">
            ${isSelected ? '<i class="fa-solid fa-check text-[11px]"></i>' : l.lesson_order}
          </span>
          <div class="min-w-0">
            <div class="text-xs font-bold ${isSelected ? 'text-blue-950 font-extrabold' : 'text-slate-900'} truncate leading-snug flex items-center gap-1.5">
              <span>${escapeHtmlApp(l.subject)}</span>
              ${isSelected ? '<span class="text-[9px] bg-blue-600 text-white px-1.5 py-0.5 rounded font-semibold shrink-0">Hozirgi dars</span>' : ''}
            </div>
            <div class="text-[10px] ${isSelected ? 'text-blue-700 font-medium' : 'text-slate-500'} truncate flex items-center gap-1 mt-0.5">
              <i class="fa-solid fa-chalkboard-user text-purple-600 text-[9px]"></i>
              <span class="truncate">${escapeHtmlApp(l.teacher_name || 'Fan o‘qituvchisi')}</span>
            </div>
          </div>
        </div>
        <div class="flex items-center gap-1.5 shrink-0">
          ${timeStr ? `
            <span class="text-[10px] font-semibold ${isSelected ? 'text-blue-800 bg-blue-200/80 border-blue-300' : 'text-blue-700 bg-blue-100/80 border-blue-200/50'} px-2 py-0.5 rounded-md border">
              ${timeStr}
            </span>
          ` : ''}
          <i class="fa-solid fa-chevron-right text-[10px] ${isSelected ? 'text-blue-600' : 'text-slate-300'}"></i>
        </div>
      </div>
    `;
  });

  todayLessonsList.innerHTML = html;

  todayLessonsList.querySelectorAll('.today-lesson-card').forEach(card => {
    card.onclick = () => {
      const order = parseInt(card.getAttribute('data-order'), 10);
      const subject = card.getAttribute('data-subject');
      const teacher = card.getAttribute('data-teacher');

      state.selectedLessonOrder = order;
      state.selectedSubject = subject;
      state.selectedTeacher = teacher;

      triggerHaptic('medium');
      showToast(`Tanlandi: ${order}-dars — "${subject}" (${teacher || 'Fan o‘qituvchisi'})`, 'info');
      renderTodayLessonsWidget();
      updateSaveBtnLabel();
      fetchStudents();
    };
  });
}

if (todayOpenFullTimetableBtn) {
  todayOpenFullTimetableBtn.onclick = openTimetableModal;
}

// ==========================================
// 12. MODALLARNI YOPISH
// ==========================================
document.querySelectorAll('.close-modal-btn').forEach((btn) => {
  btn.onclick = () => {
    const modalId = btn.getAttribute('data-modal');
    const modal = document.getElementById(modalId);
    if (modal) modal.classList.add('hidden');
  };
});

[adminSummaryModal, studentFormModal, excelImportModal, excelExportModal, teachersModal, backupModal, timetableModal].forEach((modal) => {
  if (modal) {
    modal.onclick = (e) => {
      if (e.target === modal) {
        modal.classList.add('hidden');
      }
    };
  }
});

// ==========================================
// 13. SANA VA QIDIRUV
// ==========================================
if (datePicker) {
  datePicker.onchange = () => {
    state.currentDate = datePicker.value;
    triggerHaptic('light');
    renderTodayLessonsWidget();
    fetchStudents();
  };
}

if (refreshBtn) {
  refreshBtn.onclick = async () => {
    triggerHaptic('light');
    await fetchConfig();
    await fetchClasses();
    await fetchTimetableData(true);
    renderTodayLessonsWidget();
    await fetchStudents();
  };
}

if (searchInput) {
  searchInput.oninput = (e) => {
    state.searchQuery = e.target.value;
    renderStudentsList();
  };
}

// ==========================================
// 14. INITALIZATSIYA
// ==========================================
(async function init() {
  await fetchConfig();
  const ok = await resolveAuthAndRole();
  if (ok) {
    await fetchClasses();
  }
})();
