/**
 * Mabiu Schedule Web App
 * Features:
 * - 26-cohort filter
 * - Live status countdown ticker (ongoing lesson, break, tomorrow start time, weekend)
 * - Swipeable day carousel with "Сегодня" jump
 * - Joint groups ("Совместно с: ...")
 * - Client-side .xlsx manual upload & parsing with auto-date correction
 * - Auto-sync with Yandex.Disk (/api/schedule or CORS fallback)
 * - PWA offline support
 */

// Configuration & State
const CURRENT_DATA_VERSION = 'v17';
const IS_GITHUB_PAGES = location.hostname.endsWith('.github.io');
const PUBLISHED_SCHEDULE_URL = './data/schedule.json';
const CONFIG = {
  yandexPublicKey: 'https://disk.yandex.ru/d/7XafcYMVe1ec7g',
  yandexKeyId: '7XafcYMVe1ec7g',
  corsProxy: 'https://api.allorigins.win/raw?url='
};

const LESSON_TYPE_REGEX = /\(\s*(практическ(?:ое|ие)\s+заняти[ея]|практ\.?\s*заняти[ея]|практик[аи]|практ|пр\.?\s*з|пр|лекци[яи]|лекц|лек|семинарск(?:ое|ие)\s+заняти[ея]|семинары|семинар|сем|лабораторн(?:ая|ые)\s+работ[аы]|лабораторн(?:ая|ые)|лаб|дифференцированн(?:ый)?\s*зач[её]т|диф\.?\s*зач[её]т|зач[её]т|экзамен|экз|консультаци[яи]|конс)\.?\s*\)/gi;
const TEACHER_END_REGEX = /([А-ЯЁа-яё][а-яё]{1,}\s+[А-ЯЁ]\.+\s*[А-ЯЁ]\.*)\s*$/;

function normalizeLessonTypeLabel(rawType) {
  if (!rawType) return '';
  const t = String(rawType).trim().toLowerCase();
  if (t.startsWith('лек')) return 'Лекция';
  if (t.startsWith('пр')) return 'Практическое занятие';
  if (t.startsWith('сем')) return 'Семинар';
  if (t.startsWith('лаб')) return 'Лабораторная';
  if (t.includes('зач')) return 'Зачёт';
  if (t.startsWith('экз')) return 'Экзамен';
  if (t.startsWith('конс')) return 'Консультация';
  return String(rawType).trim();
}

function cleanSubjectTextClient(text) {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .replace(/\s+([,.;:!?])/g, '$1')
    .replace(/^[,.;:\s-]+|[,;\s-]+$/g, '')
    .trim();
}

function normalizeLessonRecord(lesson) {
  if (!lesson || typeof lesson !== 'object') return lesson;
  let lessonType = normalizeLessonTypeLabel(lesson.lessonType || '');
  let clean = String(lesson.cleanSubject || lesson.subject || '').trim();

  clean = clean.replace(LESSON_TYPE_REGEX, (_, rawType) => {
    if (!lessonType) lessonType = normalizeLessonTypeLabel(rawType);
    return ' ';
  });

  if (!lessonType && lesson.subject) {
    String(lesson.subject).replace(LESSON_TYPE_REGEX, (_, rawType) => {
      if (!lessonType) lessonType = normalizeLessonTypeLabel(rawType);
      return ' ';
    });
  }

  clean = cleanSubjectTextClient(clean);

  let teacher = lesson.teacher || '';
  if (!teacher) {
    const tm = clean.match(TEACHER_END_REGEX);
    if (tm) {
      teacher = tm[1].trim();
      clean = cleanSubjectTextClient(clean.substring(0, clean.length - tm[0].length));
    }
  }

  return {
    ...lesson,
    cleanSubject: clean || String(lesson.subject || '').trim(),
    lessonType,
    teacher
  };
}

function normalizeScheduleData(data) {
  if (!data || typeof data !== 'object' || !data.schedules) return data;
  for (const grp of Object.keys(data.schedules)) {
    const days = data.schedules[grp]?.days;
    if (!days || typeof days !== 'object') continue;
    for (const dateStr of Object.keys(days)) {
      if (Array.isArray(days[dateStr])) {
        days[dateStr] = days[dateStr].map(normalizeLessonRecord);
      }
    }
  }
  return data;
}

const SCHEDULE_HISTORY_DAYS = 7;

function shiftDateStr(dateStr, deltaDays) {
  const [y, m, d] = String(dateStr).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return dt.toISOString().slice(0, 10);
}

function collectCoveredDates(data) {
  const dates = new Set();
  if (!data || typeof data !== 'object') return dates;
  if (Array.isArray(data.coveredDates)) {
    for (const d of data.coveredDates) {
      if (d) dates.add(d);
    }
  }
  if (data.schedules && typeof data.schedules === 'object') {
    for (const gdata of Object.values(data.schedules)) {
      if (gdata && typeof gdata === 'object' && gdata.days && typeof gdata.days === 'object') {
        for (const d of Object.keys(gdata.days)) {
          if (d) dates.add(d);
        }
      }
    }
  }
  return dates;
}

function pruneScheduleData(data, retainDays = SCHEDULE_HISTORY_DAYS, refTodayStr = getTodayDateStr()) {
  if (!data || typeof data !== 'object') return data;
  const cutoffStr = shiftDateStr(refTodayStr, -retainDays);
  const prunedSchedules = {};
  const srcSchedules = data.schedules || {};

  for (const grp of Object.keys(srcSchedules)) {
    const gdata = srcSchedules[grp];
    if (!gdata || typeof gdata !== 'object') continue;
    const days = gdata.days || {};
    const keptDays = {};
    for (const d of Object.keys(days).sort()) {
      if (d >= cutoffStr) {
        keptDays[d] = days[d];
      }
    }
    const nextGroupObj = { ...gdata, days: keptDays };
    if (Array.isArray(gdata.availableDates)) {
      nextGroupObj.availableDates = Object.keys(keptDays).sort();
    }
    prunedSchedules[grp] = nextGroupObj;
  }

  const covered = Array.from(collectCoveredDates(data))
    .filter(d => d >= cutoffStr)
    .sort();

  return {
    ...data,
    coveredDates: covered,
    schedules: prunedSchedules
  };
}

function mergeScheduleData(baseData, incomingData, options = {}) {
  const retainDays = options.retainDays !== undefined ? options.retainDays : SCHEDULE_HISTORY_DAYS;
  const refTodayStr = options.todayStr || getTodayDateStr();
  const cutoffStr = shiftDateStr(refTodayStr, -retainDays);

  if (!incomingData || !incomingData.schedules || Object.keys(incomingData.schedules).length === 0) {
    return baseData ? pruneScheduleData(baseData, retainDays, refTodayStr) : incomingData;
  }
  if (!baseData || !baseData.schedules || Object.keys(baseData.schedules).length === 0) {
    return pruneScheduleData(incomingData, retainDays, refTodayStr);
  }

  const incomingCovered = collectCoveredDates(incomingData);
  const baseCovered = collectCoveredDates(baseData);

  const mergedSchedules = {};
  const baseScheds = baseData.schedules || {};
  const incScheds = incomingData.schedules || {};
  const incomingGroups = Array.isArray(incomingData.groups) ? [...incomingData.groups] : [];
  const mergedGroups = [...incomingGroups];

  if (Array.isArray(baseData.groups)) {
    for (const g of baseData.groups) {
      if (!mergedGroups.includes(g)) {
        const hasRetained = Object.keys(baseScheds[g]?.days || {}).some(d => d >= cutoffStr);
        if (hasRetained) mergedGroups.push(g);
      }
    }
  }

  const allGroupKeys = new Set([
    ...mergedGroups,
    ...Object.keys(baseScheds),
    ...Object.keys(incScheds)
  ]);

  for (const g of allGroupKeys) {
    const mergedDays = {};
    const baseDays = baseScheds[g]?.days || {};
    const incDays = incScheds[g]?.days || {};

    for (const d of Object.keys(baseDays)) {
      if (d >= cutoffStr) {
        mergedDays[d] = baseDays[d];
      }
    }
    for (const d of Object.keys(incDays)) {
      if (d >= cutoffStr) {
        mergedDays[d] = incDays[d];
      }
    }

    const sortedDays = {};
    for (const d of Object.keys(mergedDays).sort()) {
      sortedDays[d] = mergedDays[d];
    }
    if (incomingGroups.includes(g) || Object.keys(sortedDays).length > 0) {
      mergedSchedules[g] = { days: sortedDays };
    }
  }

  const mergedCovered = Array.from(new Set([...baseCovered, ...incomingCovered]))
    .filter(d => d >= cutoffStr)
    .sort();

  const mergedSourceSignature = incomingData.sourceSignature !== undefined
    ? incomingData.sourceSignature
    : baseData.sourceSignature;

  const mergedLastUpdated = incomingData.lastUpdated
    ? incomingData.lastUpdated
    : Math.max(baseData.lastUpdated || 0, Date.now());

  return {
    ...baseData,
    ...incomingData,
    lastUpdated: mergedLastUpdated,
    groups: mergedGroups,
    coveredDates: mergedCovered,
    sourceSignature: mergedSourceSignature,
    schedules: mergedSchedules
  };
}

function hasBetterRoomCoverage(existingData, freshData) {
  if (!freshData || !freshData.schedules) return false;
  if (!existingData || !existingData.schedules) return true;
  for (const grp of Object.keys(freshData.schedules)) {
    const fDays = freshData.schedules[grp]?.days || {};
    const eDays = existingData.schedules[grp]?.days || {};
    for (const d of Object.keys(fDays)) {
      const fLessons = fDays[d] || [];
      const eLessons = eDays[d] || [];
      for (let i = 0; i < fLessons.length; i++) {
        const fRoom = String(fLessons[i]?.room || '').trim();
        const eRoom = String(eLessons[i]?.room || '').trim();
        if (fRoom && !/^(?:Ауд\.?|АУд\.?)\s*$/i.test(fRoom)) {
          if (!eRoom || /^(?:Ауд\.?|АУд\.?)\s*$/i.test(eRoom)) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

function countRecentWorkdays(data, refTodayStr = getTodayDateStr()) {
  const covered = collectCoveredDates(data);
  const [y, m, d] = String(refTodayStr).split('-').map(Number);
  const todayUtc = new Date(Date.UTC(y, m - 1, d));
  let recentWorkdays = 0;
  for (let offset = 0; offset < 7; offset++) {
    const dt = new Date(todayUtc);
    dt.setUTCDate(dt.getUTCDate() - offset);
    if (dt.getUTCDay() !== 0 && covered.has(dt.toISOString().slice(0, 10))) {
      recentWorkdays += 1;
    }
  }
  return recentWorkdays;
}

function needsRecentCoverage(data, refTodayStr = getTodayDateStr()) {
  const covered = collectCoveredDates(data);
  const [y, m, d] = String(refTodayStr).split('-').map(Number);
  const todayUtc = new Date(Date.UTC(y, m - 1, d));
  const todayDow = todayUtc.getUTCDay();
  if (todayDow !== 0 && !covered.has(refTodayStr)) {
    return true;
  }
  return countRecentWorkdays(data, refTodayStr) < 3;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 10000) {
  if (typeof AbortController === 'undefined') {
    return fetch(url, options);
  }
  const controller = new AbortController();
  const timerId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timerId);
  }
}

function saveScheduleDataSafe(data) {
  const trySave = (obj) => {
    localStorage.setItem('mabiu_schedule_data', JSON.stringify(obj));
    return obj;
  };
  try {
    return trySave(data);
  } catch (err) {
    for (const days of [3, 1, 0]) {
      try {
        const trimmed = pruneScheduleData(data, days);
        return trySave(trimmed);
      } catch (_) {}
    }
    console.warn('Unable to cache schedule in localStorage:', err);
    return data;
  }
}

const THEMES = [
  {
    id: 'blue',
    name: 'Океан',
    emoji: '🌊',
    color: '#2563eb',
    desc: 'Глубокий океан и морской бриз',
    floatingEmojis: ['🌊', '🫧', '🐚', '🐬', '🐳', '💧'],
    burstColors: ['#3b82f6', '#38bdf8', '#93c5fd', '#2563eb'],
    sparkEmoji: '🫧'
  },
  {
    id: 'emerald',
    name: 'Изумруд',
    emoji: '🌿',
    color: '#059669',
    desc: 'Свежая лесная листва и природа',
    floatingEmojis: ['🌿', '🍃', '🍀', '🌱', '🪴', '🪷'],
    burstColors: ['#10b981', '#34d399', '#6ee7b7', '#059669'],
    sparkEmoji: '🍃'
  },
  {
    id: 'violet',
    name: 'Аметист',
    emoji: '🔮',
    color: '#7c3aed',
    desc: 'Ночной космос, звёзды и кристаллы',
    floatingEmojis: ['🔮', '✨', '🪐', '🌙', '⭐', '💎'],
    burstColors: ['#8b5cf6', '#c084fc', '#a78bfa', '#7c3aed'],
    sparkEmoji: '✨'
  },
  {
    id: 'rose',
    name: 'Сакура',
    emoji: '🌸',
    color: '#e11d48',
    desc: 'Весенние лепестки и бабочки',
    floatingEmojis: ['🌸', '🌺', '🌷', '🦋', '💮', '🎀'],
    burstColors: ['#f43f5e', '#fb7185', '#fda4af', '#e11d48'],
    sparkEmoji: '🌸'
  },
  {
    id: 'amber',
    name: 'Осень',
    emoji: '🍁',
    color: '#d97706',
    desc: 'Тёплый янтарь, листопад и уют',
    floatingEmojis: ['🍁', '🍂', '☕', '🧣', '🌰', '✨'],
    burstColors: ['#f59e0b', '#fbbf24', '#ea580c', '#d97706'],
    sparkEmoji: '🍂'
  },
  {
    id: 'arctic',
    name: 'Арктика',
    emoji: '❄️',
    color: '#0284c7',
    desc: 'Снежинки, лёд и зимняя свежесть',
    floatingEmojis: ['❄️', '🧊', '⛄', '🌬️', '💎', '✨'],
    burstColors: ['#0ea5e9', '#38bdf8', '#bae6fd', '#0284c7'],
    sparkEmoji: '❄️'
  },
  {
    id: 'planner',
    name: 'Тестовая тема',
    emoji: '📓',
    color: '#253d33',
    desc: 'Бумажный ежедневник с отдельной панелью дат на широком экране',
    floatingEmojis: ['📓', '✏️', '🍃'],
    burstColors: ['#253d33', '#a13d2a', '#d2ad71']
  }
];

function getValidThemeId(themeId) {
  return THEMES.some(t => t.id === themeId) ? themeId : 'blue';
}

const storedGroupRaw = (localStorage.getItem('mabiu_group') || '').trim();
let scheduleData = null;
let currentGroup = storedGroupRaw || null;
let currentTheme = getValidThemeId(localStorage.getItem('mabiu_theme'));
let emojisEnabled = localStorage.getItem('mabiu_emojis_enabled') !== '0';
const savedScheduleView = localStorage.getItem('mabiu_schedule_view');
let scheduleView = ['day', 'week', 'exams'].includes(savedScheduleView) ? savedScheduleView : 'day';
let examData = null;
let examStatus = 'loading';
let examRequest = null;
try {
  const cachedExams = JSON.parse(localStorage.getItem('mabiu_exams'));
  if (cachedExams?.groups && cachedExams.sourceSignature) examData = cachedExams;
} catch (_) {}
const holidayDate = '2027-01-01';
let selectedDateStr = getTodayDateStr();
let tickerTimerId = null;

document.documentElement.setAttribute('data-emojis', emojisEnabled ? 'on' : 'off');

// Floating emojis runtime state
let activeFloatingEmojis = [];
const emojiSpawnTimers = new Set();
let emojiGeneration = 0;
let appliedDecorationTheme = null;

// DOM Elements
const currentGroupLabel = document.getElementById('currentGroupLabel');
const groupSelectorBtn = document.getElementById('groupSelectorBtn');
const refreshBtn = document.getElementById('refreshBtn');
const settingsBtn = document.getElementById('settingsBtn');
const themeBtn = document.getElementById('themeBtn');
const headerThemeEmoji = document.getElementById('headerThemeEmoji');
const statusThemeEmoji = document.getElementById('statusThemeEmoji');
const themeColorMeta = document.getElementById('themeColorMeta');
const themeDecorations = document.getElementById('themeDecorations');
const themeGrid = document.getElementById('themeGrid');
const emojisToggle = document.getElementById('emojisToggle');

const themeModal = document.getElementById('themeModal');
const closeThemeModalBtn = document.getElementById('closeThemeModalBtn');
const themeSelectList = document.getElementById('themeSelectList');

const statusBanner = document.getElementById('statusBanner');
const statusIconBox = document.getElementById('statusIconBox');
const statusBadge = document.getElementById('statusBadge');
const statusTitle = document.getElementById('statusTitle');
const statusSubtitle = document.getElementById('statusSubtitle');

const monthLabel = document.getElementById('monthLabel');
const todayJumpBtn = document.getElementById('todayJumpBtn');
const daysCarousel = document.getElementById('daysCarousel');

const dayViewBtn = document.getElementById('dayViewBtn');
const examViewBtn = document.getElementById('examViewBtn');
const examGroupSelect = document.getElementById('examGroupSelect');
const examGroupFilter = document.getElementById('examGroupFilter');
const daysSection = document.querySelector('.days-section');
const weekViewBtn = document.getElementById('weekViewBtn');
const weekNavigation = document.getElementById('weekNavigation');
const previousWeekBtn = document.getElementById('previousWeekBtn');
const nextWeekBtn = document.getElementById('nextWeekBtn');
const dayHeadingText = document.getElementById('dayHeadingText');
const dayBadgeToday = document.getElementById('dayBadgeToday');
const lessonsList = document.getElementById('lessonsList');
const scheduleContainer = document.getElementById('scheduleContainer');

const groupModal = document.getElementById('groupModal');
const closeGroupModalBtn = document.getElementById('closeGroupModalBtn');
const groupSearchInput = document.getElementById('groupSearchInput');
const groupList = document.getElementById('groupList');

const settingsModal = document.getElementById('settingsModal');
const closeSettingsModalBtn = document.getElementById('closeSettingsModalBtn');
const syncNowBtn = document.getElementById('syncNowBtn');
const resetScheduleBtn = document.getElementById('resetScheduleBtn');
const currentFileNameLabel = document.getElementById('currentFileName');
const lastUpdatedLabel = document.getElementById('lastUpdatedLabel');
const diskSourceLabel = document.getElementById('diskSourceLabel');
const toastEl = document.getElementById('toast');

// --- Helper Functions ---

function getTodayDateStr() {
  const d = new Date();
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function formatDateToRu(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const date = new Date(y, m - 1, d);
  const daysOfWeek = ['Воскресенье', 'Понедельник', 'Вторник', 'Среда', 'Четверг', 'Пятница', 'Суббота'];
  const months = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
  return `${daysOfWeek[date.getDay()]}, ${d} ${months[m - 1]}`;
}

function getMonthNameRu(monthIndex, year) {
  const months = ['Январь', 'Февраль', 'Март', 'Апрель', 'Май', 'Июнь', 'Июль', 'Август', 'Сентябрь', 'Октябрь', 'Ноябрь', 'Декабрь'];
  return `${months[monthIndex]} ${year}`;
}

function showToast(message, duration = 3000) {
  if (!toastEl) return;
  toastEl.textContent = message;
  toastEl.classList.add('show');
  setTimeout(() => {
    toastEl.classList.remove('show');
  }, duration);
}

function timeStringToMinutes(timeStr) {
  if (!timeStr) return 0;
  const parts = timeStr.replace('.', ':').split(':');
  return parseInt(parts[0], 10) * 60 + parseInt(parts[1], 10);
}

function formatMinutesToTime(totalMin) {
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function formatDuration(diffMs) {
  if (diffMs <= 0) return '00:00';
  const totalSeconds = Math.floor(diffMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) {
    return `${hours} ч ${minutes} мин`;
  }
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

// --- Themes Management & Interactive Floating Emojis ---

function getThemeById(themeId) {
  return THEMES.find(t => t.id === themeId) || THEMES[0];
}

function getEmojiCandidateZones() {
  const w = window.innerWidth || 390;
  let leftMax = 12;
  let rightMin = 88;
  if (w >= 760) {
    const gutterPct = Math.floor((((w - 520) / 2) / w) * 100);
    leftMax = Math.min(26, Math.max(12, gutterPct - 2));
    rightMin = 100 - leftMax;
  }

  return [
    { xMin: rightMin, xMax: 95, yMin: 13, yMax: 21 },
    { xMin: 4, xMax: leftMax, yMin: 15, yMax: 24 },
    { xMin: rightMin, xMax: 96, yMin: 27, yMax: 38 },
    { xMin: 4, xMax: leftMax, yMin: 33, yMax: 45 },
    { xMin: rightMin, xMax: 95, yMin: 44, yMax: 56 },
    { xMin: 4, xMax: leftMax, yMin: 52, yMax: 64 },
    { xMin: rightMin, xMax: 96, yMin: 63, yMax: 74 },
    { xMin: 5, xMax: leftMax, yMin: 70, yMax: 81 },
    { xMin: rightMin - 4, xMax: 94, yMin: 80, yMax: 90 },
    { xMin: 5, xMax: leftMax + 4, yMin: 82, yMax: 91 }
  ];
}

function pickFloatingSlot(avoidSlotIndex = -1, avoidPos = null) {
  const zones = getEmojiCandidateZones();
  const occupiedIndices = new Set(activeFloatingEmojis.map(item => item.slotIndex));

  let candidates = [];
  for (let i = 0; i < zones.length; i++) {
    if (i === avoidSlotIndex || occupiedIndices.has(i)) continue;
    const z = zones[i];
    const x = z.xMin + Math.random() * Math.max(2, z.xMax - z.xMin);
    const y = z.yMin + Math.random() * Math.max(2, z.yMax - z.yMin);

    let tooClose = false;
    for (const active of activeFloatingEmojis) {
      const dx = x - active.x;
      const dy = y - active.y;
      if (Math.hypot(dx, dy) < 18) {
        tooClose = true;
        break;
      }
    }
    if (!tooClose && avoidPos) {
      if (Math.hypot(x - avoidPos.x, y - avoidPos.y) < 20) {
        tooClose = true;
      }
    }
    if (!tooClose) {
      candidates.push({ slotIndex: i, x, y });
    }
  }

  if (candidates.length === 0) {
    for (let i = 0; i < zones.length; i++) {
      if (i !== avoidSlotIndex && !occupiedIndices.has(i)) {
        const z = zones[i];
        candidates.push({
          slotIndex: i,
          x: (z.xMin + z.xMax) / 2,
          y: (z.yMin + z.yMax) / 2
        });
      }
    }
  }

  if (candidates.length === 0) {
    const fallbackIdx = (avoidSlotIndex + 3) % zones.length;
    const z = zones[fallbackIdx];
    return {
      slotIndex: fallbackIdx,
      x: (z.xMin + z.xMax) / 2,
      y: (z.yMin + z.yMax) / 2
    };
  }

  return candidates[Math.floor(Math.random() * candidates.length)];
}

function pickThemeEmojiGlyph(theme, avoidEmoji = null) {
  const pool = theme.floatingEmojis && theme.floatingEmojis.length > 0 ? theme.floatingEmojis : [theme.emoji];
  const activeGlyphs = new Set(activeFloatingEmojis.map(item => item.emoji));

  let fresh = pool.filter(e => e !== avoidEmoji && !activeGlyphs.has(e));
  if (fresh.length === 0) {
    fresh = pool.filter(e => e !== avoidEmoji);
  }
  if (fresh.length === 0) {
    fresh = pool;
  }
  return fresh[Math.floor(Math.random() * fresh.length)];
}

function spawnPopParticles(cx, cy, theme) {
  if (!themeDecorations) return;
  const colors = theme.burstColors || [theme.color];
  const count = 8;

  // Expanding ring
  const ring = document.createElement('div');
  ring.className = 'emoji-pop-ring';
  ring.style.left = `${cx}px`;
  ring.style.top = `${cy}px`;
  ring.style.setProperty('--ring-color', theme.color);
  themeDecorations.appendChild(ring);
  setTimeout(() => ring.remove(), 460);

  for (let i = 0; i < count; i++) {
    const angle = (Math.PI * 2 * i) / count + (Math.random() - 0.5) * 0.4;
    const distance = 26 + Math.random() * 28;
    const tx = Math.cos(angle) * distance;
    const ty = Math.sin(angle) * distance;
    const p = document.createElement('div');
    const isSpark = i % 3 === 0;

    p.className = `emoji-burst-particle${isSpark ? ' spark' : ''}`;
    p.style.left = `${cx}px`;
    p.style.top = `${cy}px`;
    p.style.setProperty('--tx', `${tx.toFixed(1)}px`);
    p.style.setProperty('--ty', `${ty.toFixed(1)}px`);
    p.style.setProperty('--trot', `${Math.round((Math.random() - 0.5) * 180)}deg`);

    if (isSpark) {
      p.textContent = theme.sparkEmoji || '✨';
    } else {
      const size = 6 + Math.random() * 5;
      p.style.width = `${size.toFixed(1)}px`;
      p.style.height = `${size.toFixed(1)}px`;
      p.style.backgroundColor = colors[i % colors.length];
    }

    themeDecorations.appendChild(p);
    setTimeout(() => p.remove(), 520);
  }
}

function popFloatingEmoji(item, theme, gen) {
  if (!item || !item.el || item.el.dataset.popping === '1') return;
  item.el.dataset.popping = '1';

  const rect = item.el.getBoundingClientRect();
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;

  item.el.classList.remove('spawning');
  item.el.classList.add('popping');
  spawnPopParticles(cx, cy, theme);

  activeFloatingEmojis = activeFloatingEmojis.filter(a => a !== item);

  setTimeout(() => {
    if (item.el && item.el.parentNode) {
      item.el.remove();
    }
  }, 270);

  // Schedule respawn in a different spot with another theme emoji
  const respawnDelay = 1100 + Math.random() * 1400;
  const timerId = setTimeout(() => {
    emojiSpawnTimers.delete(timerId);
    if (gen !== emojiGeneration) return;
    spawnSingleFloatingEmoji(theme, gen, {
      avoidSlotIndex: item.slotIndex,
      avoidPos: { x: item.x, y: item.y },
      avoidEmoji: item.emoji
    });
  }, respawnDelay);
  emojiSpawnTimers.add(timerId);
}

function spawnSingleFloatingEmoji(theme, gen, opts = {}) {
  if (!themeDecorations || !emojisEnabled || gen !== emojiGeneration) return;

  const slot = pickFloatingSlot(
    opts.avoidSlotIndex !== undefined ? opts.avoidSlotIndex : -1,
    opts.avoidPos || null
  );
  const emojiChar = pickThemeEmojiGlyph(theme, opts.avoidEmoji || null);

  const el = document.createElement('div');
  el.className = 'floating-emoji spawning';
  el.style.left = `${slot.x.toFixed(2)}%`;
  el.style.top = `${slot.y.toFixed(2)}%`;

  const glyph = document.createElement('span');
  glyph.className = 'floating-emoji-glyph';
  glyph.textContent = emojiChar;

  const fontSize = Math.round(23 + Math.random() * 7);
  const floatDur = (4.2 + Math.random() * 2.4).toFixed(2);
  const floatDelay = (-Math.random() * 3).toFixed(2);
  const floatX = `${Math.round((Math.random() - 0.5) * 14)}px`;
  const floatY = `${Math.round(-8 - Math.random() * 8)}px`;
  const floatRot = `${Math.round((Math.random() - 0.5) * 16)}deg`;
  const opacity = (0.64 + Math.random() * 0.22).toFixed(2);

  glyph.style.setProperty('--emoji-size', `${fontSize}px`);
  glyph.style.setProperty('--float-dur', `${floatDur}s`);
  glyph.style.setProperty('--float-delay', `${floatDelay}s`);
  glyph.style.setProperty('--float-x', floatX);
  glyph.style.setProperty('--float-y', floatY);
  glyph.style.setProperty('--float-rot', floatRot);
  glyph.style.setProperty('--emoji-opacity', opacity);

  el.appendChild(glyph);

  const item = {
    el,
    slotIndex: slot.slotIndex,
    x: slot.x,
    y: slot.y,
    emoji: emojiChar
  };

  const cleanSpawningClass = () => el.classList.remove('spawning');
  el.addEventListener('animationend', cleanSpawningClass, { once: true });
  setTimeout(cleanSpawningClass, 480);

  el.addEventListener('click', (e) => {
    e.stopPropagation();
    popFloatingEmoji(item, theme, gen);
  });

  el.addEventListener('touchstart', (e) => {
    e.stopPropagation();
    e.preventDefault();
    popFloatingEmoji(item, theme, gen);
  }, { passive: false });

  activeFloatingEmojis.push(item);
  themeDecorations.appendChild(el);
}

function clearFloatingEmojis() {
  emojiGeneration += 1;
  appliedDecorationTheme = null;
  emojiSpawnTimers.forEach((id) => clearTimeout(id));
  emojiSpawnTimers.clear();
  activeFloatingEmojis = [];
  if (themeDecorations) {
    themeDecorations.innerHTML = '';
  }
}

function renderFloatingEmojisForTheme(theme) {
  clearFloatingEmojis();
  if (!themeDecorations || !emojisEnabled) return;
  appliedDecorationTheme = theme.id;
  const gen = emojiGeneration;
  const targetCount = (window.innerWidth || 390) >= 600 ? 5 : 4;

  for (let i = 0; i < targetCount; i++) {
    const tId = setTimeout(() => {
      emojiSpawnTimers.delete(tId);
      if (gen !== emojiGeneration || !emojisEnabled) return;
      spawnSingleFloatingEmoji(theme, gen);
    }, i * 90);
    emojiSpawnTimers.add(tId);
  }
}

function setEmojisEnabled(enabled, notify = true) {
  emojisEnabled = Boolean(enabled);
  localStorage.setItem('mabiu_emojis_enabled', emojisEnabled ? '1' : '0');
  document.documentElement.setAttribute('data-emojis', emojisEnabled ? 'on' : 'off');
  if (emojisToggle) {
    emojisToggle.checked = emojisEnabled;
  }

  if (emojisEnabled) {
    renderFloatingEmojisForTheme(getThemeById(currentTheme));
  } else {
    clearFloatingEmojis();
  }

  if (typeof renderLessons === 'function' && lessonsList) {
    renderLessons();
  }
  if (typeof updateTickerOnce === 'function') {
    updateTickerOnce();
  }

  if (notify) {
    showToast(emojisEnabled ? 'Смайлики включены' : 'Смайлики отключены');
  }
}

function renderThemeGrid() {
  if (!themeGrid) return;
  themeGrid.innerHTML = '';

  THEMES.forEach((theme) => {
    const btn = document.createElement('button');
    btn.className = `theme-btn ${theme.id === currentTheme ? 'active' : ''}`;
    btn.dataset.theme = theme.id;
    btn.type = 'button';
    btn.title = theme.name;

    btn.innerHTML = `
      <span class="theme-swatch" style="background: ${theme.color}22; border: 1.5px solid ${theme.color}66;">
        ${theme.emoji}
      </span>
      <span class="theme-name">${theme.name}</span>
    `;

    btn.addEventListener('click', () => {
      applyTheme(theme.id, true);
    });

    themeGrid.appendChild(btn);
  });
}

function applyTheme(themeId, notify = false) {
  const safeId = getValidThemeId(themeId);
  const theme = getThemeById(safeId);
  currentTheme = safeId;
  localStorage.setItem('mabiu_theme', safeId);
  document.documentElement.setAttribute('data-theme', safeId);

  if (themeColorMeta) {
    themeColorMeta.setAttribute('content', theme.color);
  }

  // Update theme buttons in settings
  if (themeGrid) {
    themeGrid.querySelectorAll('.theme-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.theme === safeId);
    });
  }

  // Update theme choice items in theme modal
  if (themeSelectList) {
    themeSelectList.querySelectorAll('.theme-choice-item').forEach((item) => {
      item.classList.toggle('active', item.dataset.theme === safeId);
    });
  }

  // Header theme badge emoji
  if (headerThemeEmoji) {
    headerThemeEmoji.textContent = theme.emoji;
  }

  // Status banner icon emoji matching theme
  if (statusThemeEmoji) {
    statusThemeEmoji.textContent = theme.emoji;
  }

  if (emojisEnabled) {
    if (appliedDecorationTheme !== safeId) {
      renderFloatingEmojisForTheme(theme);
    }
  } else {
    clearFloatingEmojis();
  }

  if (notify) {
    showToast(emojisEnabled ? `Тема: ${theme.emoji} ${theme.name}` : `Тема: ${theme.name}`);
  }
}

function openThemeModal() {
  renderThemeSelectList();
  if (themeModal) themeModal.classList.add('open');
}

function closeThemeModal() {
  if (themeModal) themeModal.classList.remove('open');
}

function renderThemeSelectList() {
  if (!themeSelectList) return;
  themeSelectList.innerHTML = '';

  THEMES.forEach((theme) => {
    const isActive = (theme.id === currentTheme);
    const item = document.createElement('div');
    item.className = `theme-choice-item ${isActive ? 'active' : ''}`;
    item.dataset.theme = theme.id;

    item.innerHTML = `
      <div class="theme-choice-left">
        <span class="theme-choice-swatch" style="background: ${theme.color}22; border: 1px solid ${theme.color}44;">
          ${theme.emoji}
        </span>
        <div class="theme-choice-info">
          <div class="theme-choice-title">${theme.name}</div>
          <div class="theme-choice-desc">${theme.desc}</div>
        </div>
      </div>
      <svg class="theme-choice-check" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
        <polyline points="20 6 9 17 4 12"></polyline>
      </svg>
    `;

    item.addEventListener('click', () => {
      applyTheme(theme.id, true);
      closeThemeModal();
    });

    themeSelectList.appendChild(item);
  });
}

function cycleTheme() {
  const currentIndex = THEMES.findIndex(t => t.id === currentTheme);
  const nextIndex = (currentIndex + 1) % THEMES.length;
  applyTheme(THEMES[nextIndex].id, true);
}

// --- Data Loading & Persistence ---

function updateGroupLabelUI() {
  if (currentGroupLabel) {
    currentGroupLabel.textContent = currentGroup || 'Выбрать направление';
  }
}

async function initApp() {
  renderThemeGrid();
  setEmojisEnabled(emojisEnabled, false);
  applyTheme(currentTheme, false);
  updateGroupLabelUI();
  if (diskSourceLabel) diskSourceLabel.textContent = CONFIG.yandexKeyId;

  // Cache version migration: force purge stale localStorage schedule data from older versions
  if (localStorage.getItem('mabiu_data_version') !== CURRENT_DATA_VERSION) {
    localStorage.removeItem('mabiu_schedule_data');
    localStorage.setItem('mabiu_data_version', CURRENT_DATA_VERSION);
    scheduleData = null;
  }

  // 1. Try loading cached schedule from localStorage (preserving 7-day rolling history)
  const cachedJson = localStorage.getItem('mabiu_schedule_data');
  if (cachedJson) {
    try {
      const parsed = JSON.parse(cachedJson);
      if (parsed && parsed.fileName && parsed.schedules && Object.keys(parsed.schedules).length > 0) {
        scheduleData = pruneScheduleData(normalizeScheduleData(parsed));
        saveScheduleDataSafe(scheduleData);
      } else {
        localStorage.removeItem('mabiu_schedule_data');
      }
    } catch (e) {
      console.warn('Failed to parse cached schedule data, resetting:', e);
      localStorage.removeItem('mabiu_schedule_data');
    }
  }

  const hadCachedSchedule = Boolean(scheduleData);
  if (!scheduleData) {
    try {
      scheduleData = await loadPublishedSchedule();
      saveScheduleDataSafe(scheduleData);
    } catch (err) {
      console.error('Failed to load published schedule:', err);
    }
  }

  // 3. Fallback structure if both failed
  if (!scheduleData) {
    scheduleData = {
      groups: currentGroup ? [currentGroup] : [],
      schedules: {},
      fileName: 'default',
      lastUpdated: Date.now()
    };
  }

  // Validate previously saved group against loaded groups (never auto-select if unset)
  if (currentGroup && scheduleData.groups && scheduleData.groups.length > 0 && !scheduleData.groups.includes(currentGroup)) {
    currentGroup = null;
    localStorage.removeItem('mabiu_group');
  }
  updateGroupLabelUI();

  updateSettingsLabels();
  selectedDateStr = getTodayDateStr();
  setupDaysCarousel(true);
  renderLessons();
  if (location.hash === '#new-year') {
    scheduleView = 'day';
    selectDay(holidayDate);
  }
  startLiveTicker();

  // Prompt user to pick direction immediately if not saved yet
  if (!currentGroup && scheduleView !== 'exams' && selectedDateStr !== holidayDate) {
    openGroupModal({ autoFocus: false });
  }

  refreshExams();
  if (hadCachedSchedule || !IS_GITHUB_PAGES || scheduleData.fileName === 'default') {
    checkYandexDiskUpdates(false);
  }
}

async function loadPublishedSchedule() {
  const response = await fetchWithTimeout(PUBLISHED_SCHEDULE_URL, { cache: 'no-cache' });
  if (!response.ok) throw new Error('Schedule HTTP ' + response.status);
  const data = await response.json();
  if (!Array.isArray(data.groups) || !data.groups.length || !data.schedules ||
      !data.groups.every(group => typeof group === 'string' && data.schedules[group]?.days)) {
    throw new Error('Invalid published schedule');
  }
  return pruneScheduleData(normalizeScheduleData(data));
}


function updateSettingsLabels() {
  if (currentFileNameLabel && scheduleData) {
    currentFileNameLabel.textContent = scheduleData.fileName || 'Не загружено';
  }
  if (lastUpdatedLabel && scheduleData && scheduleData.lastUpdated) {
    const d = new Date(scheduleData.lastUpdated);
    lastUpdatedLabel.textContent = d.toLocaleString('ru-RU', {
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit'
    });
  }
}

// --- Days Navigation & Carousel ---

function findClosestDate(dates, targetDateStr) {
  if (!dates || dates.length === 0) return targetDateStr;
  if (dates.includes(targetDateStr)) return targetDateStr;
  let closest = dates[0];
  let minDiff = Math.abs(new Date(targetDateStr).getTime() - new Date(closest).getTime());
  for (let i = 1; i < dates.length; i++) {
    const diff = Math.abs(new Date(targetDateStr).getTime() - new Date(dates[i]).getTime());
    if (diff < minDiff) {
      minDiff = diff;
      closest = dates[i];
    }
  }
  return closest;
}

function getSortedAvailableDates() {
  const todayStr = getTodayDateStr();
  const dateSet = new Set();
  dateSet.add(todayStr);
  if (todayStr <= shiftDateStr(holidayDate, 7)) dateSet.add(holidayDate);

  const groupSchedule = currentGroup ? scheduleData?.schedules?.[currentGroup] : null;

  // Include dates that have lessons or are in schedules
  if (groupSchedule && groupSchedule.days) {
    for (const d of Object.keys(groupSchedule.days)) {
      dateSet.add(d);
    }
  }

  for (const exam of examsForGroup(currentGroup)) dateSet.add(exam.date);

  // Also include the surrounding days of current week (Monday to Sunday - full 7 days)
  const today = new Date();
  const currentDow = today.getDay() === 0 ? 7 : today.getDay();
  const monday = new Date(today);
  monday.setDate(today.getDate() - (currentDow - 1));

  for (let i = 0; i < 7; i++) {
    const d = new Date(monday);
    d.setDate(monday.getDate() + i);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    dateSet.add(`${y}-${m}-${day}`);
  }

  // Convert to sorted array
  return Array.from(dateSet).sort();
}

function setupDaysCarousel(preferToday = false) {
  const dates = getSortedAvailableDates();
  const todayStr = getTodayDateStr();

  // If preferToday is requested (app launch, group switch) or selectedDateStr is unset or invalid:
  const invalidDate = !selectedDateStr || (scheduleView === 'day' ? !dates.includes(selectedDateStr) :
    getWeekStart(selectedDateStr) < getWeekStart(dates[0]) ||
    getWeekStart(selectedDateStr) > getWeekStart(dates[dates.length - 1]));
  if (preferToday || invalidDate) {
    if (dates.includes(todayStr)) {
      selectedDateStr = todayStr;
    } else {
      selectedDateStr = findClosestDate(dates, todayStr);
    }
  }

  daysCarousel.innerHTML = '';
  const dayNamesShort = ['ВС', 'ПН', 'ВТ', 'СР', 'ЧТ', 'ПТ', 'СБ'];

  // Track month for header
  const [sy, sm] = selectedDateStr.split('-').map(Number);
  monthLabel.textContent = getMonthNameRu(sm - 1, sy);

  dates.forEach((dStr) => {
    const [y, m, d] = dStr.split('-').map(Number);
    const dateObj = new Date(y, m - 1, d);
    const dow = dateObj.getDay();
    const isWeekend = (dow === 0 || dow === 6);
    const isToday = (dStr === todayStr);
    const isActive = (dStr === selectedDateStr);

    const pill = document.createElement('div');
    pill.className = `day-pill ${isWeekend ? 'weekend' : ''} ${isActive ? 'active' : ''}`;
    pill.dataset.date = dStr;
    if (dStr === holidayDate) pill.classList.add("holiday-date");
    const hasChanges = Boolean(getDayChanges(dStr));
    if (hasChanges) pill.title = formatDateToRu(dStr) + ' · есть изменения';

    pill.innerHTML = `
      <span class="day-name">${dStr === holidayDate ? "🎁 Янв" : dayNamesShort[dow]}</span>
      <span class="day-number">${d}</span>
      ${isToday ? '<span class="today-dot"></span>' : ''}
      ${hasChanges ? '<span class="day-change-dot" aria-label="Есть изменения"></span>' : ''}
    `;

    pill.addEventListener('click', () => {
      selectDay(dStr);
    });

    daysCarousel.appendChild(pill);
  });

  // Scroll active pill into view smoothly with a layout fallback
  const scrollActiveIntoView = () => {
    const activePill = daysCarousel.querySelector('.day-pill.active');
    if (activePill) {
      activePill.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
    }
  };
  requestAnimationFrame(scrollActiveIntoView);
  setTimeout(scrollActiveIntoView, 80);
}

function selectDay(dateStr) {
  selectedDateStr = dateStr;

  // Update pills UI
  const pills = daysCarousel.querySelectorAll('.day-pill');
  pills.forEach((p) => {
    p.classList.toggle('active', p.dataset.date === dateStr);
  });

  const activePill = daysCarousel.querySelector('.day-pill.active');
  if (activePill) {
    activePill.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
  }

  // Update month label
  const [y, m] = dateStr.split('-').map(Number);
  monthLabel.textContent = getMonthNameRu(m - 1, y);

  renderLessons();
}

function getWeekStart(dateStr) {
  const weekday = new Date(dateStr + 'T00:00:00Z').getUTCDay();
  return shiftDateStr(dateStr, -((weekday + 6) % 7));
}

function navigateWeek(direction) {
  const start = shiftDateStr(getWeekStart(selectedDateStr), direction * 7);
  const end = shiftDateStr(start, 6);
  const dates = getSortedAvailableDates();
  const target = dates.find(date => date >= start && date <= end);
  if (target) {
    selectDay(target);
  } else if (direction < 0 ? dates[0] < start : dates[dates.length - 1] > end) {
    selectDay(start);
  }
}

function setScheduleView(view) {
  if (view === scheduleView) return;
  scheduleView = view;
  localStorage.setItem('mabiu_schedule_view', view);
  renderLessons();
}

function lessonSubject(lesson) {
  return lesson.cleanSubject || lesson.subject || 'Занятие';
}

function comparableText(value) {
  return String(value || '').trim().toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ');
}

function comparableTime(value) {
  const interval = parseLessonTimeInterval(value);
  return interval ? interval.startTimeStr + '–' + interval.endTimeStr : comparableText(value);
}

function lessonChangeKey(lesson) {
  return JSON.stringify([lessonSubject(lesson), lesson.time, lesson.room, lesson.teacher, lesson.lessonType]);
}

function compareGroupSchedules(before, after, today) {
  const dates = Object.keys(after).filter(date => date >= today && Object.hasOwn(before, date));
  const flatten = days => dates.flatMap(date => days[date].map(lesson => ({
    date, lesson, subject: comparableText(lessonSubject(lesson)), time: comparableTime(lesson.time)
  })));
  const previous = flatten(before);
  const next = flatten(after);
  const changes = {};
  const forDate = date => changes[date] ||= { lessons: {}, removed: [] };

  function pair(oldEntry, newEntry) {
    oldEntry.matched = newEntry.matched = true;
    const { lesson: oldLesson } = oldEntry;
    const { date, lesson } = newEntry;
    const messages = [];
    if (oldEntry.date !== date) {
      messages.push('Перенесена с ' + formatDateToRu(oldEntry.date).toLowerCase() + ' · ' + oldLesson.time);
      forDate(oldEntry.date).removed.push(lessonSubject(oldLesson) + ' · ' + oldLesson.time + ' — перенесена: ' + formatDateToRu(date).toLowerCase());
    } else if (oldEntry.time !== newEntry.time) {
      messages.push('Время изменилось: ' + (oldLesson.time || 'не указано') + ' → ' + (lesson.time || 'не указано'));
    }
    if (comparableText(oldLesson.room) !== comparableText(lesson.room)) {
      messages.push('Аудитория изменилась: ' + (oldLesson.room || 'не указана') + ' → ' + (lesson.room || 'не указана'));
    }
    if (comparableText(oldLesson.teacher) !== comparableText(lesson.teacher)) {
      messages.push('Преподаватель изменился: ' + (oldLesson.teacher || 'не указан') + ' → ' + (lesson.teacher || 'не указан'));
    }
    if (comparableText(oldLesson.lessonType) !== comparableText(lesson.lessonType)) {
      messages.push('Тип занятия изменился: ' + (oldLesson.lessonType || 'не указан') + ' → ' + (lesson.lessonType || 'не указан'));
    }
    if (messages.length) forDate(date).lessons[lessonChangeKey(lesson)] = messages;
  }

  for (const entry of next) {
    const match = previous.find(old => !old.matched && old.subject === entry.subject &&
      old.date === entry.date && old.time === entry.time);
    if (match) pair(match, entry);
  }

  // Only infer a move if the remaining candidates are unambiguous in both versions.
  const sameDay = (a, b) => a.subject === b.subject && a.date === b.date;
  const nearbyDay = (a, b) => a.subject === b.subject &&
    a.date >= shiftDateStr(b.date, -7) && a.date <= shiftDateStr(b.date, 7);
  for (const matches of [sameDay, nearbyDay]) {
    for (const entry of next.filter(item => !item.matched)) {
      const candidates = previous.filter(old => !old.matched && matches(old, entry));
      if (candidates.length !== 1) continue;
      const match = candidates[0];
      if (next.filter(item => !item.matched && matches(match, item)).length === 1) pair(match, entry);
    }
  }

  for (const entry of previous.filter(item => !item.matched)) {
    forDate(entry.date).removed.push(lessonSubject(entry.lesson) + ' · ' + entry.lesson.time + ' — отменена');
  }
  for (const entry of next.filter(item => !item.matched)) {
    forDate(entry.date).lessons[lessonChangeKey(entry.lesson)] = ['Добавлена пара'];
  }
  return changes;
}

function trackScheduleChanges(before, after, today = getTodayDateStr()) {
  const changes = {};
  for (const group of after.groups) {
    const previousDays = before?.schedules?.[group]?.days;
    if (!previousDays) continue;
    const nextDays = after.schedules[group].days;
    const updates = compareGroupSchedules(previousDays, nextDays, today);
    if (Object.keys(updates).length) {
      changes[group] = updates;
      continue;
    }
    const retained = Object.entries(before.scheduleChanges?.[group] || {})
      .filter(([date]) => date >= today && Object.hasOwn(nextDays, date));
    if (retained.length) changes[group] = Object.fromEntries(retained);
  }
  return changes;
}

function getDayChanges(date) {
  if (date < getTodayDateStr()) return null;
  return scheduleData?.scheduleChanges?.[currentGroup]?.[date];
}

function renderChangeMessages(messages) {
  if (!messages?.length) return '';
  return '<ul class="schedule-change-list">' +
    messages.map(message => '<li>' + escapeHtml(message) + '</li>').join('') + '</ul>';
}

function refreshExams() {
  if (examRequest) return examRequest;
  examRequest = (async () => {
    try {
      const response = await fetchWithTimeout('./data/exams.json', { cache: 'no-cache' });
      if (!response.ok) throw new Error('Exams HTTP ' + response.status);
      const data = await response.json();
      if (!data.sourceSignature || !data.groups || !Object.values(data.groups).every(Array.isArray)) {
        throw new Error('Invalid exam schedule');
      }
      if (examData?.sourceSignature === data.sourceSignature) {
        examStatus = 'ready';
        return;
      }
      examData = data;
      examStatus = 'ready';
      try {
        localStorage.setItem('mabiu_exams', JSON.stringify(data));
      } catch (_) {}
      if (scheduleData) {
        setupDaysCarousel();
        renderLessons();
        updateTickerOnce();
      }
    } catch (error) {
      examStatus = examData ? 'ready' : 'error';
      if (scheduleView === 'exams') renderLessons();
      console.warn('Could not refresh exam schedule:', error);
    } finally {
      examRequest = null;
    }
  })();
  return examRequest;
}

function isExamGroup26(group) {
  return /(?:^|[^0-9])26\s*\//.test(group);
}

function examGroupParts(group) {
  const name = String(group || '').trim();
  const part = name.match(/^(.*?)(?:,\s*подгруппа\s*(\d+)|\s+(\d+)\s+подгруппа)$/i);
  return part ? [comparableText(part[1]), part[2] || part[3]] : [comparableText(name), ''];
}

function examsForGroup(group) {
  if (!group || !examData?.groups) return [];
  const targets = /,\s*подгруппа\s*\d+$/i.test(group) ? [group] : group.split(/[,;]/);
  const parts = targets.map(examGroupParts);
  return Object.entries(examData.groups).flatMap(([sourceGroup, exams]) => {
    if (!isExamGroup26(sourceGroup)) return [];
    const [base, subgroup] = examGroupParts(sourceGroup);
    if (!parts.some(([target, targetSubgroup]) => base === target && (!subgroup || subgroup === targetSubgroup))) return [];
    return exams.map(exam => ({ ...exam, sourceGroup, isExam: true, pairNumber: exam.lessonType }));
  }).sort((a, b) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time));
}

function lessonStart(lesson) {
  return parseLessonTimeInterval(lesson.time)?.startTimeStr || lesson.time || '';
}

function dayWithExams(groupDays, date, exams) {
  const regular = groupDays[date] || [];
  const onDate = exams.filter(exam => exam.date === date);
  if (!onDate.length) return regular;
  const normalizeSubject = value => comparableText(value).replace(/[.,;:!?]+$/, '');
  const remaining = regular.filter(lesson => !onDate.some(exam =>
    lessonStart(lesson) === exam.time &&
    normalizeSubject(lessonSubject(lesson)) === normalizeSubject(exam.subject)));
  return [...remaining, ...onDate].sort((a, b) => lessonStart(a).localeCompare(lessonStart(b)));
}

function renderExams() {
  if (!examData) {
    lessonsList.innerHTML = '<div class="empty-card"><div class="empty-title">' +
      (examStatus === 'error' ? 'Не удалось загрузить зачёты' : 'Загружаем зачёты…') + '</div></div>';
    return;
  }
  if (examGroupSelect.dataset.signature !== examData.sourceSignature) {
    const selected = examGroupSelect.value;
    examGroupSelect.replaceChildren(new Option('Моя группа', ''));
    for (const group of Object.keys(examData.groups).filter(isExamGroup26)) {
      examGroupSelect.add(new Option(group, group));
    }
    examGroupSelect.value = Object.hasOwn(examData.groups, selected) && isExamGroup26(selected) ? selected : '';
    examGroupSelect.dataset.signature = examData.sourceSignature;
  }
  examGroupSelect.options[0].textContent = currentGroup ? 'Моя группа · ' + currentGroup : 'Выберите группу';
  const group = examGroupSelect.value || currentGroup;
  const exams = examsForGroup(group);
  if (!exams.length) {
    lessonsList.innerHTML = '<div class="empty-card"><div class="empty-title">' +
      (group ? 'Для этой группы зачётов в файле нет' : 'Выберите группу для просмотра зачётов') +
      '</div></div>';
    return;
  }
  const dates = [...new Set(exams.map(exam => exam.date))];
  lessonsList.innerHTML = '<div class="week-days exams-list">' + dates.map(date =>
    '<section class="week-day"><h3 class="exam-date">' + escapeHtml(formatDateToRu(date)) +
    '</h3><ul class="week-lessons">' + exams.filter(exam => exam.date === date).map(exam =>
      '<li class="week-lesson"><span class="week-time exam-time">' + escapeHtml(exam.time) +
      '</span><div class="week-lesson-detail"><strong>' + escapeHtml(exam.subject) + '</strong>' +
      '<span class="exam-type">' + escapeHtml(exam.lessonType) + '</span>' +
      (exam.room ? '<span class="week-room">' + escapeHtml(exam.room) + '</span>' : '') +
      (exam.teacher ? '<span class="week-room">' + escapeHtml(exam.teacher) + '</span>' : '') +
      (exam.sourceGroup !== group ? '<span class="week-room">' + escapeHtml(exam.sourceGroup) + '</span>' : '') +
      '</div></li>').join('') + '</ul></section>').join('') + '</div>';
}

function renderWeek(groupDays, start, exams) {
  const days = Array.from({ length: 7 }, (_, index) => shiftDateStr(start, index));
  const today = getTodayDateStr();
  lessonsList.innerHTML = '<div class="week-days">' + days.map(date => {
    const lessons = dayWithExams(groupDays, date, exams);
    const changes = getDayChanges(date);
    const entries = lessons.map((lesson, index) => {
      const previous = parseLessonTimeInterval(lessons[index - 1]?.time);
      const current = parseLessonTimeInterval(lesson.time);
      const gapMinutes = previous && current ? Math.floor((current.startSec - previous.endSec) / 60) : 0;
      const gap = gapMinutes >= 30 ? '<li class="week-gap">Окно · ' + gapMinutes + ' мин</li>' : '';
      const messages = changes?.lessons[lessonChangeKey(lesson)];
      return gap + '<li class="week-lesson">' +
        '<span class="week-time">' + escapeHtml(lesson.time) + '</span>' +
        '<div class="week-lesson-detail"><strong>' + escapeHtml(lessonSubject(lesson)) + '</strong>' +
        (lesson.isExam ? '<span class="exam-type">' + escapeHtml(lesson.lessonType) + '</span>' : '') +
        (lesson.room ? '<span class="week-room">' + escapeHtml(lesson.room) + '</span>' : '') +
        renderChangeMessages(messages) + '</div></li>';
    }).join('');
    return '<section class="week-day' + (date === today ? ' week-day-today' : '') + '">' +
      '<button class="week-day-link" type="button" data-open-date="' + date + '">' +
      escapeHtml(formatDateToRu(date)) + (date === today ? '<span>Сегодня</span>' : '') + '</button>' +
      (date === holidayDate ? holidayCard() : "") +
      renderChangeMessages(changes?.removed) +
      (date === holidayDate && !entries ? '' : entries ? '<ul class="week-lessons">' + entries + '</ul>' :
        '<p class="week-empty">' + (Object.hasOwn(groupDays, date) ? 'Пар нет' : 'Нет данных') + '</p>') +
      '</section>';
  }).join('') + '</div>';
}

// --- Schedule Lessons Rendering ---

function renderLessons() {
  const showWeek = scheduleView === 'week';
  const showExams = scheduleView === 'exams';
  const weekStart = getWeekStart(selectedDateStr);
  const weekEnd = shiftDateStr(weekStart, 6);
  dayViewBtn.setAttribute('aria-pressed', String(scheduleView === 'day'));
  examViewBtn.setAttribute('aria-pressed', String(showExams));
  examGroupFilter.hidden = !showExams;
  daysSection.hidden = showExams;
  weekViewBtn.setAttribute('aria-pressed', String(showWeek));
  weekNavigation.hidden = !showWeek;
  if (showWeek) {
    const dates = getSortedAvailableDates();
    previousWeekBtn.disabled = dates[0] >= weekStart;
    nextWeekBtn.disabled = dates[dates.length - 1] <= weekEnd;
  }
  const shortDate = new Intl.DateTimeFormat('ru', { day: 'numeric', month: 'short', timeZone: 'UTC' });
  dayHeadingText.textContent = showExams ? 'Расписание зачётов' : showWeek
    ? shortDate.format(new Date(weekStart)) + ' — ' + shortDate.format(new Date(weekEnd))
    : formatDateToRu(selectedDateStr);
  dayBadgeToday.style.display = !showWeek && !showExams && selectedDateStr === getTodayDateStr() ? 'inline-block' : 'none';

  lessonsList.innerHTML = '';

  if (showExams) {
    renderExams();
    return;
  }
  if (!showWeek && selectedDateStr === holidayDate) {
    lessonsList.innerHTML = holidayCard();
    if (!currentGroup) return;
  }
  if (!currentGroup) {
    lessonsList.innerHTML = `
      <div class="empty-card">
        <svg class="empty-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"></path>
          <circle cx="9" cy="7" r="4"></circle>
          <path d="M23 21v-2a4 4 0 0 0-3-3.87"></path>
          <path d="M16 3.13a4 4 0 0 1 0 7.75"></path>
        </svg>
        <div class="empty-title">Направление не выбрано</div>
        <div class="empty-desc">Укажите вашу группу из списка, чтобы открыть расписание пар и таймер.</div>
        <button id="selectGroupPromptBtn" class="select-group-cta" type="button">Выбрать направление</button>
      </div>
    `;
    const promptBtn = document.getElementById('selectGroupPromptBtn');
    if (promptBtn) {
      promptBtn.addEventListener('click', () => openGroupModal());
    }
    return;
  }

  const groupSchedule = scheduleData?.schedules?.[currentGroup];
  const groupDays = groupSchedule?.days || {};
  const exams = examsForGroup(currentGroup);
  if (showWeek) {
    renderWeek(groupDays, weekStart, exams);
    return;
  }
  const lessons = dayWithExams(groupDays, selectedDateStr, exams);
  const changes = getDayChanges(selectedDateStr);
  const removed = renderChangeMessages(changes?.removed);
  if (selectedDateStr === holidayDate && !lessons.length) return;

  if (lessons.length === 0) {
    // Empty state
    const [y, m, d] = selectedDateStr.split('-').map(Number);
    const dateObj = new Date(y, m - 1, d);
    const isWeekend = (dateObj.getDay() === 0 || dateObj.getDay() === 6);

    const nextLessonsInfo = findNextDayWithLessons(selectedDateStr);

    lessonsList.innerHTML = removed + `
      <div class="empty-card">
        <svg class="empty-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          ${isWeekend ?
            '<circle cx="12" cy="12" r="10"></circle><path d="M8 14s1.5 2 4 2 4-2 4-2"></path><line x1="9" y1="9" x2="9.01" y2="9"></line><line x1="15" y1="9" x2="15.01" y2="9"></line>' :
            '<rect x="3" y="4" width="18" height="18" rx="2" ry="2"></rect><line x1="16" y1="2" x2="16" y2="6"></line><line x1="8" y1="2" x2="8" y2="6"></line><line x1="3" y1="10" x2="21" y2="10"></line>'
          }
        </svg>
        <div class="empty-title">${isWeekend ? (emojisEnabled ? 'Выходной день 🌴' : 'Выходной день') : (emojisEnabled ? 'Пар нет 🎉' : 'Пар нет')}</div>
        <div class="empty-desc">${isWeekend ? 'В этот день занятий нет, можно отдохнуть!' : 'На этот день занятий не запланировано.'}</div>
        ${nextLessonsInfo ? `<div class="next-lessons-pill">${nextLessonsInfo}</div>` : ''}
      </div>
    `;
    return;
  }

  lessonsList.insertAdjacentHTML("beforeend", removed);
  // Render Lesson Cards
  lessons.forEach((lesson) => {
    const card = document.createElement('div');
    card.className = 'lesson-card';
    const messages = changes?.lessons[lessonChangeKey(lesson)];
    if (messages?.length) card.classList.add('lesson-changed');
    if (lesson.isExam) card.classList.add('lesson-exam');

    const interval = parseLessonTimeInterval(lesson.time);
    if (interval) {
      card.dataset.startSec = String(interval.startSec);
      card.dataset.endSec = String(interval.endSec);
    }

    // Lesson type badge styling
    let typeClass = 'type-practice';
    const typeLower = (lesson.lessonType || '').toLowerCase();
    if (typeLower.includes('лекц') || typeLower.includes('лек')) {
      typeClass = 'type-lecture';
    } else if (typeLower.includes('лаб')) {
      typeClass = 'type-lab';
    } else if (typeLower.includes('семинар')) {
      typeClass = 'type-seminar';
    }

    // Joint groups text
    const hasJoint = lesson.jointGroups && lesson.jointGroups.length > 0;
    const jointText = hasJoint ? lesson.jointGroups.join(', ') : '';

    card.innerHTML = `
      ${renderChangeMessages(messages)}
      <div class="lesson-top-row">
        <div class="pair-time-group">
          <span class="pair-badge">${escapeHtml(lesson.pairNumber || 'Пара')}</span>
          <span class="pair-time">${escapeHtml(lesson.time || '')}</span>
        </div>
        ${lesson.room && !/^(?:Ауд\.?|АУд\.?)\s*$/i.test(lesson.room) ? `<span class="room-badge">${escapeHtml(lesson.room)}</span>` : ''}
      </div>
      <div class="lesson-subject-row">
        <div class="lesson-subject">${escapeHtml(lesson.cleanSubject || lesson.subject || 'Занятие')}</div>
      </div>
      <div class="lesson-badges-row">
        ${lesson.lessonType && !lesson.isExam ? `<span class="type-chip ${typeClass}">${escapeHtml(lesson.lessonType)}</span>` : ''}
        ${lesson.isExam && lesson.sourceGroup !== currentGroup ? `<span class="type-chip type-practice">${escapeHtml(lesson.sourceGroup)}</span>` : ''}
      </div>
      ${lesson.teacher ? `
        <div class="lesson-teacher">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"></path>
            <circle cx="12" cy="7" r="4"></circle>
          </svg>
          <span>${escapeHtml(lesson.teacher)}</span>
        </div>
      ` : ''}
      ${hasJoint ? `
        <div class="joint-groups-badge" title="Совместное занятие">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"></path>
            <circle cx="9" cy="7" r="4"></circle>
            <path d="M23 21v-2a4 4 0 0 0-3-3.87"></path>
            <path d="M16 3.13a4 4 0 0 1 0 7.75"></path>
          </svg>
          <span>Совместно с: ${escapeHtml(jointText)}</span>
        </div>
      ` : ''}
      ${interval ? `
        <div class="lesson-progress">
          <div class="lesson-progress-meta">
            <span class="lesson-progress-status">
              <span class="lesson-live-dot" aria-hidden="true"></span>
              <span class="lesson-progress-status-text">Идёт сейчас · 0%</span>
            </span>
            <span class="lesson-progress-remaining">Осталось 00:00</span>
          </div>
          <div class="lesson-progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
            <div class="lesson-progress-fill"></div>
          </div>
        </div>
      ` : ''}
    `;

    lessonsList.appendChild(card);
  });

  updateLessonCardsProgress();
}

function findNextDayWithLessons(fromDateStr) {
  if (!currentGroup) return null;
  const groupDays = scheduleData?.schedules?.[currentGroup]?.days || {};
  const exams = examsForGroup(currentGroup);
  const dates = [...new Set([...Object.keys(groupDays), ...exams.map(exam => exam.date)])].sort();
  for (const date of dates) {
    if (date <= fromDateStr) continue;
    const [first] = dayWithExams(groupDays, date, exams);
    if (!first) continue;
    const day = new Date(date + 'T00:00:00Z').getUTCDay();
    const weekdays = ['воскресенье', 'понедельник', 'вторник', 'среду', 'четверг', 'пятницу', 'субботу'];
    const label = first.isExam ? 'Следующий зачёт' : 'Следующие пары';
    return label + ' в ' + weekdays[day] + ' (' + date.slice(8) + '.' + date.slice(5, 7) + ') к ' + lessonStart(first);
  }
  return null;
}

function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// --- Live Countdown Ticker & Active Lesson Progress (Real-Time 1s Tick) ---

function parseLessonTimeInterval(timeStr) {
  const rawTime = String(timeStr || '').replace(/\s+/g, '');
  const m = rawTime.match(/(\d{1,2})[.:](\d{2})[-–—](\d{1,2})[.:](\d{2})/);
  if (!m) return null;

  const sh = parseInt(m[1], 10);
  const sm = parseInt(m[2], 10);
  const eh = parseInt(m[3], 10);
  const em = parseInt(m[4], 10);
  const startSec = (sh * 60 + sm) * 60;
  const endSec = (eh * 60 + em) * 60;
  if (endSec <= startSec) return null;

  return {
    startSec,
    endSec,
    startTimeStr: `${String(sh).padStart(2, '0')}:${String(sm).padStart(2, '0')}`,
    endTimeStr: `${String(eh).padStart(2, '0')}:${String(em).padStart(2, '0')}`
  };
}

function updateLessonCardsProgress(now = new Date()) {
  if (!lessonsList) return;
  const cards = lessonsList.querySelectorAll('.lesson-card');
  if (cards.length === 0) return;

  const todayStr = getTodayDateStr();
  const isPastDay = selectedDateStr < todayStr;
  const isViewingToday = (selectedDateStr === todayStr);
  const currentTimeInSec = now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();

  cards.forEach((card) => {
    if (isPastDay) {
      card.classList.remove('lesson-active');
      card.classList.add('lesson-finished');
      return;
    }

    const startSec = parseInt(card.dataset.startSec || '', 10);
    const endSec = parseInt(card.dataset.endSec || '', 10);

    if (!isViewingToday || isNaN(startSec) || isNaN(endSec) || endSec <= startSec) {
      card.classList.remove('lesson-active', 'lesson-finished');
      return;
    }

    if (currentTimeInSec >= startSec && currentTimeInSec <= endSec) {
      card.classList.add('lesson-active');
      card.classList.remove('lesson-finished');

      const totalSec = endSec - startSec;
      const elapsedSec = currentTimeInSec - startSec;
      const remainingSec = endSec - currentTimeInSec;
      const percent = Math.min(100, Math.max(0, (elapsedSec / totalSec) * 100));
      const percentRounded = Math.round(percent);

      const statusTextEl = card.querySelector('.lesson-progress-status-text');
      const remainingEl = card.querySelector('.lesson-progress-remaining');
      const trackEl = card.querySelector('.lesson-progress-track');
      const fillEl = card.querySelector('.lesson-progress-fill');

      if (statusTextEl) statusTextEl.textContent = `Идёт сейчас · ${percentRounded}%`;
      if (remainingEl) remainingEl.textContent = `Осталось ${formatDuration(remainingSec * 1000)}`;
      if (trackEl) trackEl.setAttribute('aria-valuenow', String(percentRounded));
      if (fillEl) fillEl.style.width = `${percent.toFixed(2)}%`;
    } else if (currentTimeInSec > endSec) {
      card.classList.remove('lesson-active');
      card.classList.add('lesson-finished');
    } else {
      card.classList.remove('lesson-active', 'lesson-finished');
    }
  });
}

function startLiveTicker() {
  if (tickerTimerId) clearInterval(tickerTimerId);
  updateTickerOnce();
  tickerTimerId = setInterval(updateTickerOnce, 1000);
}

function updateTickerOnce() {
  if (!currentGroup) {
    if (statusBanner) statusBanner.classList.add('clickable');
    statusBadge.textContent = 'Начало работы';
    statusBadge.style.color = 'var(--primary)';
    statusBadge.style.backgroundColor = 'var(--primary-light)';
    statusTitle.textContent = 'Выберите направление';
    statusSubtitle.textContent = 'Нажмите сюда, чтобы указать вашу группу';
    return;
  }

  if (statusBanner) statusBanner.classList.remove('clickable');
  const now = new Date();
  updateLessonCardsProgress(now);

  const todayStr = getTodayDateStr();
  const groupDays = scheduleData?.schedules?.[currentGroup]?.days || {};
  const groupExams = examsForGroup(currentGroup);
  const todayLessons = dayWithExams(groupDays, todayStr, groupExams).filter(lesson => !lesson.isExam);

  if (todayLessons.length === 0) {
    const exams = groupExams.filter(exam => exam.date === todayStr);
    if (exams.length) {
      statusBadge.textContent = 'Зачёты';
      statusBadge.style.color = 'var(--primary)';
      statusBadge.style.backgroundColor = 'var(--primary-light)';
      statusTitle.textContent = 'Сегодня зачёты';
      statusSubtitle.textContent = exams[0].time + ' — ' + exams[0].subject;
      return;
    }
    // No lessons today. Find next lesson day!
    const nextInfo = findNextDayWithLessons(todayStr);
    statusBadge.textContent = 'Выходной';
    statusBadge.style.color = 'var(--text-muted)';
    statusBadge.style.backgroundColor = 'var(--surface-variant)';
    statusTitle.textContent = emojisEnabled ? 'Сегодня занятий нет 🎉' : 'Сегодня занятий нет';
    statusSubtitle.textContent = nextInfo || 'Расписание на следующие дни пока не загружено';
    return;
  }

  // Parse lesson intervals for today
  const currentTimeInSec = now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();

  const parsedLessons = todayLessons.map((l) => {
    const interval = parseLessonTimeInterval(l.time);
    if (!interval) return null;
    return {
      lesson: l,
      startSec: interval.startSec,
      endSec: interval.endSec,
      startTimeStr: interval.startTimeStr,
      endTimeStr: interval.endTimeStr
    };
  }).filter(Boolean);

  if (parsedLessons.length === 0) {
    statusBadge.textContent = 'Расписание';
    statusTitle.textContent = `${todayLessons.length} пар(ы) сегодня`;
    statusSubtitle.textContent = 'Проверьте список занятий ниже';
    return;
  }

  const firstLesson = parsedLessons[0];
  const lastLesson = parsedLessons[parsedLessons.length - 1];

  // 1. Before first lesson
  if (currentTimeInSec < firstLesson.startSec) {
    const diffSec = firstLesson.startSec - currentTimeInSec;
    const diffMs = diffSec * 1000;
    statusBadge.textContent = 'Скоро начнётся';
    statusBadge.style.color = 'var(--primary)';
    statusBadge.style.backgroundColor = 'var(--primary-light)';
    statusTitle.textContent = `До 1-й пары: ${formatDuration(diffMs)}`;
    statusSubtitle.textContent = `В ${firstLesson.startTimeStr} — ${firstLesson.lesson.cleanSubject || firstLesson.lesson.subject}`;
    return;
  }

  // 2. Check if currently inside a lesson
  for (let i = 0; i < parsedLessons.length; i++) {
    const p = parsedLessons[i];
    if (currentTimeInSec >= p.startSec && currentTimeInSec <= p.endSec) {
      const diffSec = p.endSec - currentTimeInSec;
      const diffMs = diffSec * 1000;
      statusBadge.textContent = 'Идёт пара';
      statusBadge.style.color = '#16a34a';
      statusBadge.style.backgroundColor = 'rgba(22, 163, 74, 0.14)';
      statusTitle.textContent = `Осталось ${formatDuration(diffMs)} (до ${p.endTimeStr})`;
      statusSubtitle.textContent = `${p.lesson.pairNumber || 'Пара'}: ${p.lesson.cleanSubject || p.lesson.subject}${p.lesson.room && !/^(?:Ауд\.?|АУд\.?)\s*$/i.test(p.lesson.room) ? ` (${p.lesson.room})` : ''}`;
      return;
    }
  }

  // 3. Check if in break between lessons
  for (let i = 0; i < parsedLessons.length - 1; i++) {
    const currentP = parsedLessons[i];
    const nextP = parsedLessons[i + 1];
    if (currentTimeInSec > currentP.endSec && currentTimeInSec < nextP.startSec) {
      const diffSec = nextP.startSec - currentTimeInSec;
      const diffMs = diffSec * 1000;
      statusBadge.textContent = 'Перерыв';
      statusBadge.style.color = '#d97706';
      statusBadge.style.backgroundColor = 'rgba(217, 119, 6, 0.14)';
      statusTitle.textContent = `Перерыв: до пары ${formatDuration(diffMs)}`;
      statusSubtitle.textContent = `Далее в ${nextP.startTimeStr}: ${nextP.lesson.cleanSubject || nextP.lesson.subject}`;
      return;
    }
  }

  // 4. Lessons for today are completely finished!
  if (currentTimeInSec > lastLesson.endSec) {
    statusBadge.textContent = 'Завершено';
    statusBadge.style.color = 'var(--text-muted)';
    statusBadge.style.backgroundColor = 'var(--surface-variant)';
    statusTitle.textContent = 'Пары на сегодня закончились!';

    // Calculate tomorrow's start time as requested by user
    const tomorrow = new Date(now);
    tomorrow.setDate(now.getDate() + 1);
    const ty = tomorrow.getFullYear();
    const tm = String(tomorrow.getMonth() + 1).padStart(2, '0');
    const td = String(tomorrow.getDate()).padStart(2, '0');
    const tomorrowStr = `${ty}-${tm}-${td}`;

    const tomorrowLessons = dayWithExams(groupDays, tomorrowStr, groupExams);
    if (tomorrowLessons.length > 0) {
      const firstT = tomorrowLessons[0];
      const rawTTime = (firstT.time || '').split(/[-–—]/)[0].trim().replace('.', ':');
      statusSubtitle.textContent = `Завтра ко стольки: к ${rawTTime} (${firstT.pairNumber || '1 пара'}, ${firstT.cleanSubject || firstT.subject})`;
    } else {
      // Find next day
      const nextInfo = findNextDayWithLessons(todayStr);
      statusSubtitle.textContent = nextInfo || 'Завтра пар нет, приятного отдыха!';
    }
  }
}

// --- Group Selector Modal ---

function openGroupModal(options = {}) {
  const autoFocus = !(options && options.autoFocus === false);
  groupSearchInput.value = '';
  renderGroupList('');
  groupModal.classList.add('open');
  if (autoFocus) {
    setTimeout(() => groupSearchInput.focus(), 150);
  }
}

function closeGroupModal() {
  groupModal.classList.remove('open');
}

function renderGroupList(query) {
  groupList.innerHTML = '';
  const q = query.trim().toLowerCase();
  const allGroups = (scheduleData?.groups && scheduleData.groups.length > 0)
    ? scheduleData.groups
    : (currentGroup ? [currentGroup] : []);

  const filtered = allGroups.filter((g) => {
    return g.toLowerCase().includes(q);
  });

  if (filtered.length === 0) {
    groupList.innerHTML = '<div style="text-align: center; padding: 24px; color: var(--text-muted); font-size: 14px;">Направления не найдены</div>';
    return;
  }

  filtered.forEach((grp) => {
    const item = document.createElement('div');
    const isActive = (grp === currentGroup);
    item.className = `group-item ${isActive ? 'active' : ''}`;
    item.textContent = grp;

    item.addEventListener('click', () => {
      setGroup(grp);
      closeGroupModal();
    });

    groupList.appendChild(item);
  });
}

function setGroup(groupName) {
  if (!groupName || currentGroup === groupName) return;
  currentGroup = groupName;
  examGroupSelect.value = '';
  localStorage.setItem('mabiu_group', currentGroup);
  updateGroupLabelUI();

  selectedDateStr = getTodayDateStr();
  setupDaysCarousel(true);
  renderLessons();
  updateTickerOnce();
  showToast(`Выбрано направление: ${groupName}`);
}

// --- Settings ---

function openSettingsModal() {
  updateSettingsLabels();
  settingsModal.classList.add('open');
}

function closeSettingsModal() {
  settingsModal.classList.remove('open');
}

// Client-Side SheetJS Parser with Auto Date Correction
function parseWorkbookClient(arrayBuffer, fileName) {
  if (typeof XLSX === 'undefined') {
    throw new Error('Библиотека XLSX не загружена');
  }

  const wb = XLSX.read(arrayBuffer, { type: 'array', cellDates: true });
  const activeTab = wb.Workbook?.Views?.[0]?.activeTab;
  const sheet = wb.Sheets[wb.SheetNames[activeTab] || wb.SheetNames[0]];
  const range = XLSX.utils.decode_range(sheet['!ref'] || 'A1:Z100');

  // Groups in row 2 (index 1)
  const groupsByCol = {};
  const allGroups = [];
  for (let c = range.s.c; c <= range.e.c; c++) {
    const cell = sheet[XLSX.utils.encode_cell({ r: 1, c })];
    if (cell && cell.v && String(cell.v).includes('26')) {
      const g = String(cell.v).trim();
      groupsByCol[c] = g;
      if (!allGroups.includes(g)) allGroups.push(g);
    }
  }

  if (allGroups.length === 0) {
    throw new Error('Не найдено столбцов с группами 26 набора в строке 2');
  }

  const firstGroupColumn = Math.min(4, Number(Object.keys(groupsByCol)[0]));

  // Row scan for dates & days of week
  const detectedDates = [];
  for (let r = Math.max(3, range.s.r); r <= range.e.r; r++) {
    let foundDate = null;
    let foundDow = null;
    let foundDowText = '';

    for (let c = 0; c < firstGroupColumn; c++) {
      const cell = sheet[XLSX.utils.encode_cell({ r, c })];
      if (!cell || cell.v === undefined || cell.v === null) continue;

      if (!foundDate) {
        foundDate = parseDateFromCellClient(cell);
      }
      if (!foundDow) {
        const dow = parseDayOfWeekClient(cell.w || cell.v);
        if (dow) {
          foundDow = dow;
          foundDowText = String(cell.w || cell.v).trim();
        }
      }
    }

    if (foundDate || foundDow) {
      detectedDates.push({ r, date: foundDate, dow: foundDow, dowText: foundDowText });
    }
  }

  // Auto-correct dates using day-of-week context
  const rowDateMap = {};
  let lastGoodDateObj = null;

  for (let i = 0; i < detectedDates.length; i++) {
    const cur = detectedDates[i];
    let resolvedDateStr = cur.date;

    if (resolvedDateStr && cur.dow) {
      const [y, m, d] = resolvedDateStr.split('-').map(Number);
      const testD = new Date(Date.UTC(y, m - 1, d));
      const actualDow = testD.getUTCDay() === 0 ? 7 : testD.getUTCDay();

      if (actualDow !== cur.dow) {
        // Date typo detected in file! Correct based on dow
        if (lastGoodDateObj) {
          const expectedD = new Date(lastGoodDateObj);
          let diffDays = cur.dow - (expectedD.getUTCDay() === 0 ? 7 : expectedD.getUTCDay());
          if (diffDays <= 0) diffDays += 7;
          expectedD.setUTCDate(expectedD.getUTCDate() + diffDays);
          resolvedDateStr = expectedD.toISOString().split('T')[0];
        } else {
          // Adjust testD by offset
          let diff = cur.dow - actualDow;
          testD.setUTCDate(testD.getUTCDate() + diff);
          resolvedDateStr = testD.toISOString().split('T')[0];
        }
      }
    } else if (!resolvedDateStr && cur.dow && lastGoodDateObj) {
      const expectedD = new Date(lastGoodDateObj);
      let diffDays = cur.dow - (expectedD.getUTCDay() === 0 ? 7 : expectedD.getUTCDay());
      if (diffDays <= 0) diffDays += 7;
      expectedD.setUTCDate(expectedD.getUTCDate() + diffDays);
      resolvedDateStr = expectedD.toISOString().split('T')[0];
    }

    if (resolvedDateStr) {
      const [y, m, d] = resolvedDateStr.split('-').map(Number);
      lastGoodDateObj = new Date(Date.UTC(y, m - 1, d));
    }

    // Fill rows up to next detected date
    const nextR = (i + 1 < detectedDates.length) ? detectedDates[i + 1].r : (range.e.r + 1);
    for (let row = cur.r; row < nextR; row++) {
      if (resolvedDateStr) rowDateMap[row] = resolvedDateStr;
    }
  }

  // Parse schedules per group
  const schedules = {};
  allGroups.forEach(g => { schedules[g] = { days: {} }; });

  const rawRowsByDate = {};
  for (let r = 2; r <= range.e.r; r++) {
    const dateStr = rowDateMap[r];
    if (!dateStr) continue;

    // Time cell in column 0 or 1
    let timeStr = '';
    for (let c = 0; c < firstGroupColumn; c++) {
      const cell = sheet[XLSX.utils.encode_cell({ r, c })];
      if (cell && cell.v) {
        const text = String(cell.w || cell.v).trim();
        const m = text.match(/(\d{1,2}[:.]\d{2})\s*[-–—]\s*(\d{1,2}[:.]\d{2})/);
        if (m) {
          timeStr = `${m[1]} – ${m[2]}`;
          break;
        }
      }
    }

    if (!timeStr) continue;
    const pairNum = getPairNumberClient(timeStr);

    if (!rawRowsByDate[dateStr]) rawRowsByDate[dateStr] = [];

    const cellsInRow = {};
    for (const [col, group] of Object.entries(groupsByCol)) {
      const cell = sheet[XLSX.utils.encode_cell({ r, c: parseInt(col, 10) })];
      const val = cell && cell.v ? String(cell.w || cell.v).trim() : '';
      if (val) cellsInRow[group] = val;
    }

    rawRowsByDate[dateStr].push({ pairNum, timeStr, cellsInRow });
  }

  for (const group of allGroups) {
    for (const date of Object.keys(rawRowsByDate)) schedules[group].days[date] = [];
  }

  if (!Object.keys(rawRowsByDate).length) throw new Error('В таблице нет пар с датой и временем');

  // Populate lessons and joint groups
  for (const [dateStr, entries] of Object.entries(rawRowsByDate)) {
    for (const entry of entries) {
      const contentToGroups = {};
      for (const [group, content] of Object.entries(entry.cellsInRow)) {
        const norm = content.toLowerCase().replace(/[^a-zа-яё0-9]/g, '');
        if (!norm) continue;
        if (!contentToGroups[norm]) contentToGroups[norm] = [];
        contentToGroups[norm].push(group);
      }

      for (const [group, content] of Object.entries(entry.cellsInRow)) {
        if (!content) continue;
        const norm = content.toLowerCase().replace(/[^a-zа-яё0-9]/g, '');
        const joint = (contentToGroups[norm] || []).filter(g => g !== group);

        const parsed = parseLessonContentClient(content);
        if (!schedules[group].days[dateStr]) schedules[group].days[dateStr] = [];

        schedules[group].days[dateStr].push({
          pairNumber: entry.pairNum,
          time: entry.timeStr,
          subject: content,
          cleanSubject: parsed.cleanSubject,
          lessonType: parsed.lessonType,
          room: parsed.room,
          teacher: parsed.teacher,
          jointGroups: joint
        });
      }
    }
  }

  return {
    lastUpdated: Date.now(),
    fileName: fileName,
    yandexDiskUrl: CONFIG.yandexPublicKey,
    groups: allGroups,
    coveredDates: Object.keys(rawRowsByDate).sort(),
    schedules: schedules
  };
}

function parseDayOfWeekClient(text) {
  if (!text) return null;
  const clean = String(text).trim().toLowerCase();
  if (clean === 'пн' || clean.startsWith('понед')) return 1;
  if (clean === 'вт' || clean.startsWith('втор')) return 2;
  if (clean === 'ср' || clean.startsWith('сред')) return 3;
  if (clean === 'чт' || clean.startsWith('четв')) return 4;
  if (clean === 'пт' || clean.startsWith('пятн')) return 5;
  if (clean === 'сб' || clean.startsWith('субб')) return 6;
  if (clean === 'вс' || clean.startsWith('воскр')) return 7;
  return null;
}

function parseDateFromCellClient(cell) {
  if (!cell || cell.v === undefined || cell.v === null) return null;
  if (cell.t === 'd' || cell.v instanceof Date) {
    const d = cell.v instanceof Date ? cell.v : new Date(cell.w || cell.v);
    return d.toISOString().split('T')[0];
  }
  if (typeof cell.v === 'number' && cell.v > 40000 && cell.v < 60000) {
    const excelEpoch = new Date(Date.UTC(1899, 11, 30));
    excelEpoch.setUTCDate(excelEpoch.getUTCDate() + Math.floor(cell.v));
    return excelEpoch.toISOString().split('T')[0];
  }
  const text = String(cell.w || cell.v || '').trim();
  const m1 = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m1) return `${m1[1]}-${m1[2].padStart(2, '0')}-${m1[3].padStart(2, '0')}`;
  const m2 = text.match(/^(\d{1,2})\.(\d{1,2})\.(\d{2,4})/);
  if (m2) {
    let y = parseInt(m2[3], 10);
    if (y < 100) y += 2000;
    return `${y}-${m2[2].padStart(2, '0')}-${m2[1].padStart(2, '0')}`;
  }
  return null;
}

function getPairNumberClient(timeStr) {
  const clean = String(timeStr).replace(/:/g, '.').replace(/\s+/g, '');
  if (clean.startsWith('9.00') || clean.startsWith('09.00')) return '1 пара';
  if (clean.startsWith('10.30')) return '2 пара';
  if (clean.startsWith('12.05')) return '3 пара';
  if (clean.startsWith('13.45')) return '4 пара';
  if (clean.startsWith('15.20')) return '5 пара';
  if (clean.startsWith('16.55')) return '6 пара';
  if (clean.startsWith('18.30')) return '7 пара';
  if (clean.startsWith('20.00')) return '8 пара';
  return '';
}

function parseLessonContentClient(rawText) {
  let text = String(rawText || '').trim();
  let room = '';
  let teacher = '';
  let lessonType = '';

  // Extract room from end first (supports alphanumeric, Cyrillic, slashes, trailing dots like "Ауд 117.")
  const roomMatch = text.match(/(?:,\s*)?(?:(?:Ауд\.?|АУд\.?)\s*[\w\d/а-яёА-ЯЁ.-]*\s*(?:\([^)]+\))?|(?:Актовый\s*зал|Конференц[- ]*зал|Спорт\.?\s*зал|Он[- ]*лайн|ДО)(?:\s*\([^)]+\))?|\((?:Конференц[- ]*зал|Актовый\s*зал)\))\s*$/i);
  if (roomMatch) {
    room = roomMatch[0].replace(/^,\s*/, '').trim();
    text = text.substring(0, text.length - roomMatch[0].length).trim();
    // Strip trailing period after digits (e.g. "Ауд 117." -> "Ауд 117")
    room = room.replace(/(\d+)\.+$/, '$1').trim();
    if (/^(?:Ауд\.?|АУд\.?)\s*$/i.test(room)) {
      room = '';
    }
  }

  // Extract and strip lesson-type parentheticals (e.g. "(Лекция)", "(Практическое занятие)")
  text = text.replace(LESSON_TYPE_REGEX, (_, rawType) => {
    if (!lessonType) lessonType = normalizeLessonTypeLabel(rawType);
    return ' ';
  });
  text = cleanSubjectTextClient(text);

  // Extract teacher
  const teacherMatch = text.match(TEACHER_END_REGEX);
  if (teacherMatch) {
    teacher = teacherMatch[1].trim();
    text = text.substring(0, text.length - teacherMatch[0].length).trim();
    // Normalize excessive dots at end of teacher (e.g. "Синкина Е.В.." -> "Синкина Е.В.")
    teacher = teacher.replace(/\.{2,}$/, '.').trim();
  }

  // Subject is cleaned remainder
  let cleanSubject = cleanSubjectTextClient(text);
  if (!cleanSubject) cleanSubject = String(rawText || '').trim();

  return { cleanSubject, room, teacher, lessonType };
}

// --- Sync with Yandex.Disk ---

let isYandexSyncRunning = false;

async function downloadAndParseXlsxClient(fileItem) {
  if (!fileItem || !fileItem.file) return null;

  let arrayBuffer = null;
  try {
    const fileResp = await fetchWithTimeout(fileItem.file, { referrerPolicy: 'no-referrer', cache: 'no-store' }, 12000);
    if (fileResp.ok) {
      arrayBuffer = await fileResp.arrayBuffer();
    }
  } catch (_) {}

  if (!arrayBuffer || arrayBuffer.byteLength === 0) {
    const proxies = [
      `https://api.allorigins.win/raw?url=${encodeURIComponent(fileItem.file)}`,
      `https://corsproxy.org/?${encodeURIComponent(fileItem.file)}`
    ];
    for (const pUrl of proxies) {
      try {
        const fileResp = await fetchWithTimeout(pUrl, { referrerPolicy: 'no-referrer' }, 7000);
        if (fileResp.ok) {
          arrayBuffer = await fileResp.arrayBuffer();
          if (arrayBuffer && arrayBuffer.byteLength > 0) break;
        }
      } catch (_) {}
    }
  }

  if (!arrayBuffer || arrayBuffer.byteLength === 0) return null;

  try {
    const parsed = parseWorkbookClient(arrayBuffer, fileItem.name || 'schedule.xlsx');
    if (parsed && parsed.groups && parsed.groups.length > 0) {
      return normalizeScheduleData(parsed);
    }
  } catch (err) {
    console.warn(`Failed to parse workbook ${fileItem.name}:`, err);
  }
  return null;
}

async function checkYandexDiskUpdates(isManual = false) {
  if (isYandexSyncRunning) {
    if (isManual) showToast('Синхронизация уже выполняется...');
    return;
  }

  isYandexSyncRunning = true;
  if (refreshBtn) refreshBtn.classList.add('spinning');
  if (isManual) showToast('Проверка обновлений расписания...');
  refreshExams();

  try {
    const nextSchedule = IS_GITHUB_PAGES ? await loadPublishedSchedule() : await loadLiveSchedule();
    if (IS_GITHUB_PAGES && nextSchedule.lastUpdated === scheduleData?.lastUpdated &&
        nextSchedule.sourceSignature === scheduleData?.sourceSignature) {
      if (isManual) showToast('Расписание уже актуально');
      return;
    }

    if (nextSchedule && nextSchedule.groups && nextSchedule.groups.length > 0) {
      const updated = pruneScheduleData(normalizeScheduleData(nextSchedule));
      updated.scheduleChanges = trackScheduleChanges(scheduleData, updated);
      scheduleData = updated;
      saveScheduleDataSafe(scheduleData);
      if (currentGroup && !scheduleData.groups.includes(currentGroup)) {
        currentGroup = null;
        localStorage.removeItem('mabiu_group');
        updateGroupLabelUI();
      }
      updateSettingsLabels();
      setupDaysCarousel();
      renderLessons();
      updateTickerOnce();
      if (groupModal && groupModal.classList.contains('open')) {
        renderGroupList(groupSearchInput ? groupSearchInput.value : '');
      }

      if (isManual) showToast('Расписание успешно обновлено!');
    } else {
      if (isManual) showToast('Расписание актуально.');
    }
  } catch (err) {
    console.warn('Sync attempt finished:', err);
    if (isManual) showToast('Не удалось проверить обновления расписания');
  } finally {
    isYandexSyncRunning = false;
    if (refreshBtn) refreshBtn.classList.remove('spinning');
  }
}

async function loadLiveSchedule() {
  let apiData = null;
  // 1. First try Vercel Serverless API (/api/schedule)
  try {
    const resp = await fetchWithTimeout('./api/schedule', {}, 4000);
    const contentType = resp.headers.get('content-type') || '';
    if (resp.ok && contentType.includes('json')) {
      const raw = await resp.json();
      if (raw && raw.groups && raw.groups.length > 0 && raw.schedules) {
        apiData = pruneScheduleData(normalizeScheduleData(raw));
      }
    }
  } catch (e) {
    // Local or static GitHub Pages fallback
  }

  let nextSchedule = null;
  const baseBeforeSync = apiData ? mergeScheduleData(scheduleData, apiData) : scheduleData;

  if (apiData && !needsRecentCoverage(baseBeforeSync)) {
    nextSchedule = baseBeforeSync;
  }

  // 2. Direct Yandex API fetch or fallback to CORS proxy
  if (!nextSchedule) {
    const yandexApi = `https://cloud-api.yandex.net/v1/disk/public/resources?public_key=${encodeURIComponent(CONFIG.yandexPublicKey)}&limit=100`;
    let diskJson = null;

    try {
      const resp = await fetchWithTimeout(yandexApi, { referrerPolicy: 'no-referrer' }, 10000);
      if (resp.ok) {
        diskJson = await resp.json();
      }
    } catch (e) {
      // Direct fetch failed, try cors proxy
    }

    if (!diskJson) {
      try {
        const proxyResp = await fetchWithTimeout(CONFIG.corsProxy + encodeURIComponent(yandexApi), {}, 7000);
        if (proxyResp.ok) {
          const rawJson = await proxyResp.json();
          diskJson = typeof rawJson.contents === 'string' ? JSON.parse(rawJson.contents) : rawJson;
        }
      } catch (_) {}
    }

    if (diskJson) {
      const items = diskJson._embedded?.items || [];
      const xlsxFiles = items.filter(it => it.name && it.name.match(/\.(xlsx|xls)$/i) && it.file);
      if (xlsxFiles.length > 0) {
        xlsxFiles.sort((a, b) => new Date(b.modified || 0) - new Date(a.modified || 0));
        const latestFile = xlsxFiles[0];
        const latestSig = `${latestFile.name}|${latestFile.modified || ''}`;

        const alreadyUpToDate = (
          !isManual &&
          baseBeforeSync &&
          baseBeforeSync.sourceSignature === latestSig &&
          !needsRecentCoverage(baseBeforeSync)
        );

        if (alreadyUpToDate) {
          if (apiData) nextSchedule = baseBeforeSync;
        } else {
          const latestParsed = await downloadAndParseXlsxClient(latestFile);
          if (latestParsed) {
            latestParsed.sourceSignature = latestSig;
            let mergedCandidate = mergeScheduleData(baseBeforeSync, latestParsed);

            const todayStr = getTodayDateStr();
            const [ty, tm, td] = todayStr.split('-').map(Number);
            const isTodaySunday = new Date(Date.UTC(ty, tm - 1, td)).getUTCDay() === 0;
            const latestMissesToday = !isTodaySunday && !collectCoveredDates(latestParsed).has(todayStr);
            const prevFile = xlsxFiles[1];
            const prevModMs = prevFile ? (new Date(prevFile.modified || 0).getTime() || 0) : 0;
            const baseUpdatedMs = baseBeforeSync?.lastUpdated || 0;

            const shouldBackfill = xlsxFiles.length > 1 && (
              needsRecentCoverage(mergedCandidate, todayStr) ||
              (latestMissesToday && prevModMs > baseUpdatedMs && baseBeforeSync?.sourceSignature !== latestSig)
            );

            if (shouldBackfill) {
              const maxAgeMs = 30 * 24 * 60 * 60 * 1000;
              const recentFallbacks = xlsxFiles
                .slice(1, 4)
                .filter(it => !it.modified || (Date.now() - new Date(it.modified).getTime()) <= maxAgeMs);

              const olderParsedList = [];
              for (const fbItem of recentFallbacks) {
                const fbParsed = await downloadAndParseXlsxClient(fbItem);
                if (fbParsed) {
                  olderParsedList.push(fbParsed);
                  let rebuilt = baseBeforeSync;
                  for (let idx = olderParsedList.length - 1; idx >= 0; idx--) {
                    rebuilt = mergeScheduleData(rebuilt, olderParsedList[idx]);
                  }
                  mergedCandidate = mergeScheduleData(rebuilt, latestParsed);
                  const curMissesToday = !isTodaySunday && !collectCoveredDates(mergedCandidate).has(todayStr);
                  if (!curMissesToday && countRecentWorkdays(mergedCandidate, todayStr) >= 5) {
                    break;
                  }
                }
              }
            }

            mergedCandidate.fileName = latestParsed.fileName;
            mergedCandidate.sourceSignature = latestSig;
            mergedCandidate.lastUpdated = Date.now();
            nextSchedule = mergedCandidate;
          } else if (apiData) {
            nextSchedule = baseBeforeSync;
          }
        }
      }
    } else if (apiData) {
      nextSchedule = baseBeforeSync;
    }
  }

  // 3. Fallback: check and reload bundled schedule.json from repository if direct Yandex Disk check didn't produce updates
  if (!nextSchedule) {
    try {
      let repoResp = await fetch(`./schedule.json?_t=${Date.now()}`);
      if (!repoResp.ok) repoResp = await fetch(`./data/schedule.json?_t=${Date.now()}`);
      if (repoResp.ok) {
        const repoData = await repoResp.json();
        if (repoData && repoData.groups && repoData.schedules) {
          const hasBetter = hasBetterRoomCoverage(scheduleData, repoData);
          const isNewer = Boolean(repoData.lastUpdated && repoData.lastUpdated > (scheduleData?.lastUpdated || 0));
          const isDiffFile = Boolean(repoData.fileName && repoData.fileName !== scheduleData?.fileName);
          const isDiffSig = Boolean(repoData.sourceSignature && repoData.sourceSignature !== scheduleData?.sourceSignature);
          if (hasBetter || isNewer || isDiffFile || isDiffSig || isManual) {
            const prunedRepo = pruneScheduleData(normalizeScheduleData(repoData));
            nextSchedule = mergeScheduleData(scheduleData, prunedRepo);
          }
        }
      }
    } catch (_) {}
  }

  return nextSchedule;
}

// Reset schedule to bundled defaults
async function resetSchedule() {
  showToast('Сброс к исходному расписанию...');
  try {
    scheduleData = await loadPublishedSchedule();
    saveScheduleDataSafe(scheduleData);
    if (currentGroup && scheduleData.groups && !scheduleData.groups.includes(currentGroup)) {
      currentGroup = null;
      localStorage.removeItem('mabiu_group');
      updateGroupLabelUI();
    }
    updateSettingsLabels();
    selectedDateStr = getTodayDateStr();
    setupDaysCarousel(true);
    renderLessons();
    updateTickerOnce();
    closeSettingsModal();
    showToast('Расписание успешно сброшено!');
    if (!currentGroup) {
      openGroupModal({ autoFocus: false });
    }
  } catch (err) {
    showToast('Не удалось загрузить исходное расписание');
  }
}

// --- Touch Swiping Gestures on Schedule List ---

function setupSwipeGestures() {
  let touchStartX = 0;
  let touchStartY = 0;
  let touchEndX = 0;
  let touchEndY = 0;

  scheduleContainer.addEventListener('touchstart', (e) => {
    touchStartX = e.changedTouches[0].screenX;
    touchStartY = e.changedTouches[0].screenY;
  }, { passive: true });

  scheduleContainer.addEventListener('touchend', (e) => {
    touchEndX = e.changedTouches[0].screenX;
    touchEndY = e.changedTouches[0].screenY;
    handleSwipe();
  }, { passive: true });

  function handleSwipe() {
    const deltaX = touchEndX - touchStartX;
    const deltaY = touchEndY - touchStartY;

    // Only horizontal swipe (not scrolling vertically)
    if (Math.abs(deltaX) > 55 && Math.abs(deltaX) > Math.abs(deltaY) * 1.5) {
      if (scheduleView === 'exams') return;
      if (scheduleView === 'week') {
        navigateWeek(deltaX < 0 ? 1 : -1);
        return;
      }
      const dates = getSortedAvailableDates();
      const currentIndex = dates.indexOf(selectedDateStr);
      if (currentIndex === -1) return;

      if (deltaX < 0 && currentIndex < dates.length - 1) {
        // Swiped left -> next day
        selectDay(dates[currentIndex + 1]);
      } else if (deltaX > 0 && currentIndex > 0) {
        // Swiped right -> previous day
        selectDay(dates[currentIndex - 1]);
      }
    }
  }
}

// --- Event Listeners Setup ---

function setupEventListeners() {
  // Group modal
  groupSelectorBtn.addEventListener('click', openGroupModal);
  closeGroupModalBtn.addEventListener('click', closeGroupModal);
  groupModal.addEventListener('click', (e) => {
    if (e.target === groupModal) closeGroupModal();
  });
  groupSearchInput.addEventListener('input', (e) => {
    renderGroupList(e.target.value);
  });

  // Settings modal
  settingsBtn.addEventListener('click', openSettingsModal);
  closeSettingsModalBtn.addEventListener('click', closeSettingsModal);
  settingsModal.addEventListener('click', (e) => {
    if (e.target === settingsModal) closeSettingsModal();
  });
  if (emojisToggle) {
    emojisToggle.addEventListener('change', (e) => {
      setEmojisEnabled(e.target.checked, true);
    });
  }

  dayViewBtn.addEventListener('click', () => setScheduleView('day'));
  weekViewBtn.addEventListener('click', () => setScheduleView('week'));
  examViewBtn.addEventListener('click', () => setScheduleView('exams'));
  examGroupSelect.addEventListener('change', renderExams);
  previousWeekBtn.addEventListener('click', () => navigateWeek(-1));
  nextWeekBtn.addEventListener('click', () => navigateWeek(1));
  lessonsList.addEventListener('click', event => {
    if (event.target.closest('.holiday-play')) {
      openSnowMail();
      return;
    }
    const date = event.target.closest('[data-open-date]')?.dataset.openDate;
    if (!date) return;
    scheduleView = 'day';
    localStorage.setItem('mabiu_schedule_view', scheduleView);
    selectDay(date);
    dayViewBtn.focus({ preventScroll: true });
  });

  // Action buttons
  refreshBtn.addEventListener('click', () => checkYandexDiskUpdates(true));
  syncNowBtn.addEventListener('click', () => checkYandexDiskUpdates(true));
  resetScheduleBtn.addEventListener('click', resetSchedule);

  todayJumpBtn.addEventListener('click', () => {
    selectDay(getTodayDateStr());
  });

  // Themes Modal & Clickable Banner Prompt
  if (statusBanner) {
    statusBanner.addEventListener('click', () => {
      if (!currentGroup) openGroupModal();
    });
  }
  if (themeBtn) {
    themeBtn.addEventListener('click', openThemeModal);
  }
  if (closeThemeModalBtn) {
    closeThemeModalBtn.addEventListener('click', closeThemeModal);
  }
  if (themeModal) {
    themeModal.addEventListener('click', (e) => {
      if (e.target === themeModal) closeThemeModal();
    });
  }

  // Re-layout floating emojis smoothly across orientation/width mode changes
  let lastWideViewport = (window.innerWidth || 390) >= 760;
  let resizeEmojiTimer = null;
  window.addEventListener('resize', () => {
    const isWide = (window.innerWidth || 390) >= 760;
    if (isWide !== lastWideViewport) {
      lastWideViewport = isWide;
      clearTimeout(resizeEmojiTimer);
      resizeEmojiTimer = setTimeout(() => {
        renderFloatingEmojisForTheme(getThemeById(currentTheme));
      }, 200);
    }
  });

  setupSwipeGestures();

  // Auto-check for updates when tab becomes visible or app is unlocked
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      checkYandexDiskUpdates(false);
    }
  });
  window.addEventListener('focus', () => {
    checkYandexDiskUpdates(false);
  });

  // Background auto-check every 15 minutes
  setInterval(() => {
    checkYandexDiskUpdates(false);
  }, 15 * 60 * 1000);

  // Register PWA Service Worker
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./service-worker.js')
        .then((reg) => console.log('ServiceWorker registered:', reg.scope))
        .catch((err) => console.log('ServiceWorker registration skipped:', err));
    });
  }
}

// --- Initialize App on Load ---
document.addEventListener('DOMContentLoaded', () => {
  setupEventListeners();
  initApp();
});

function holidayCard() {
  return `<section class="snow-invite">
    <strong>Снежная почта</strong>
    <p>Лови подарки, прокачивай санки и одолей пятерых боссов. В финале ждёт Ректор Метель!</p>
    <button class="holiday-play" type="button">Играть</button>
  </section>`;
}

function openSnowMail() {
  const dialog = document.createElement('dialog');
  dialog.className = 'snow-mail';
  dialog.setAttribute('aria-label', 'Снежная почта');
  dialog.innerHTML = `<div class="snow-bar"><b>Снежная почта</b>
    <output></output><button type="button" aria-label="Закрыть игру">×</button></div>
    <div class="snow-stage">
      <canvas width="720" height="840" tabindex="0" aria-label="Управляй санками пальцем или стрелками"></canvas>
      <div class="snow-panel">
        <h2></h2><p></p><div class="snow-upgrades"></div>
        <button class="holiday-play">Начать</button>
      </div>
    </div>
    <div class="snow-footer"><span></span><button class="snow-shop">Магазин</button></div>`;
  document.body.append(dialog);
  const panel = dialog.querySelector('.snow-panel');
  const shop = dialog.querySelector('.snow-shop');
  const upgrades = dialog.querySelector('.snow-upgrades');
  const canvas = dialog.querySelector('canvas');

  const ctx = canvas.getContext('2d');
  ctx.scale(2, 2);
  const output = dialog.querySelector('output');
  const caption = dialog.querySelector('.snow-footer span');
  const start = dialog.querySelector('.holiday-play');
  const keys = new Set();
  const flakes = Array.from({ length: 68 }, () => ({
    x: Math.random() * 360, y: Math.random() * 420, size: 0.6 + Math.random() * 1.5
  }));
  const sky = ctx.createLinearGradient(0, 0, 0, 420);
  sky.addColorStop(0, '#101e48');
  sky.addColorStop(0.65, '#176b82');
  sky.addColorStop(1, '#81dcd5');
  let score = 0;
  let best = Number(localStorage.getItem('snow-mail-best')) || 0;
  let elapsed = 0;
  let previous = 0;
  let nextDrop = 0;
  let frame;
  let sled = 180;
  let drops = [];

  const bosses = [
    ['Декан Мороз', '⛄', '#bc3155', 8, 2.05],
    ['Ёлка-двоечница', '🎄', '#08745d', 11, 1.8],
    ['Пингвин-завхоз', '🐧', '#365abd', 14, 1.6],
    ['Мандаринатор', '🍊', '#bc500c', 18, 1.45],
    ['Ректор Метель', '🌪️', '#7329a6', 25, 1.2]
  ];
  const items = [
    { name: 'Золотая лихорадка', hint: '+3 п. п. к шансу золота за уровень', cost: 15, max: 2 },
    { name: 'Заморозка', hint: 'Золото замедляет снег на 30% на 0,7 / 1,4 с', cost: 20, max: 2 },
    { name: 'Хлопушка', hint: 'Убирает ближайший снежок каждые 8 / 6 подарков', cost: 24, max: 2 }
  ];
  const saveKey = 'snow-mail-progress';
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(saveKey)) || {}; } catch {}
  const levels = items.map(() => 0);
  let coins = 0;
  best = Math.max(best, Number(saved.best) || 0);
  let mode = 'ready';
  let hearts = 3;
  let combo = 0;
  let wave = 1;
  let boss = null;
  let bossAt = 10;
  let slowUntil = 0, charge = 0, clearSnow = false;
  let effects = [];

  function save() {
    best = Math.max(score, best);
    try {
      localStorage.setItem(saveKey, JSON.stringify({ best }));
    } catch {}
  }

  function showPanel(state) {
    mode = state;
    cancelAnimationFrame(frame);
    keys.clear();
    panel.hidden = false;
    shop.hidden = true;
    dialog.querySelector('h2').textContent = state === 'won' ? 'Сессия закрыта!' : state === 'over' ? 'Санки в сугробе!' :
      state === 'paused' ? 'Пит-стоп' : 'Ночная смена';
    dialog.querySelector('p').textContent = ['over', 'won'].includes(state)
      ? 'Очки ' + score + ' · Рекорд ' + best + ' · Боссов побеждено ' + (wave - 1)
      : state === 'paused' ? 'Покупки действуют до конца забега. После боссов лечения нет.'
      : 'Пальцем или стрелками лови подарки. Урон 1, золотой — 3. Каждый снежок −1 ♥. Монеты и покупки сгорают при рестарте.';
    start.textContent = state === 'paused' ? 'Продолжить' : state !== 'ready' ? 'Ещё раз' : 'Поехали!';
    upgrades.replaceChildren();
    upgrades.hidden = state !== "paused";
    if (state === "paused") items.forEach((item, i) => {
      const button = document.createElement('button');
      const price = item.cost * (levels[i] + 1);
      const full = levels[i] >= item.max;
      button.disabled = full || coins < price;
      button.innerHTML = '<span>' + item.name + ' · ' + levels[i] + '/' + item.max +
        '<small>' + item.hint + '</small></span><b>' + (full ? 'Макс.' : price + ' 🪙') + '</b>';
      button.onclick = () => {
        if (levels[i] >= item.max || coins < price) return;
        coins -= price;
        levels[i]++;

        save();
        showPanel(state);
      };
      upgrades.append(button);
    });
    paint();
    start.focus();
  }

  function pop(text, x, y, color = '#ffdf74') {
    effects.push({ text, x, y, color, until: elapsed + 0.75 });
  }

  function drawBoss() {
    const x = boss.x;
    ctx.fillStyle = '#091d38';
    ctx.fillRect(22, 12, 316, 27);
    const [name, icon, color] = bosses[wave - 1];
    ctx.fillStyle = color;
    ctx.fillRect(22, 12, 316 * boss.hp / boss.max, 27);
    ctx.textAlign = 'center';
    ctx.font = 'bold 14px system-ui';
    ctx.fillStyle = 'white';
    ctx.fillText(name + '  ·  ' + boss.hp + ' / ' + boss.max, 180, 31);
    circle(x, 81, 37, color);
    circle(x, 81, 33, '#e8faff');
    ctx.font = '50px "Segoe UI Emoji", sans-serif';
    ctx.fillText(icon, x, 99);
    if (wave === 5) {
      ctx.font = '24px "Segoe UI Emoji", sans-serif';
      ctx.fillText('👑', x, 61);
    }
    ctx.font = 'bold 18px system-ui';
    for (const target of boss.targets) {
      ctx.fillStyle = '#ff567c44';
      ctx.fillRect(target - 16, 123, 32, 257);
      ctx.fillStyle = '#fff';
      ctx.fillText('!', target, 330);
    }
  }

  function aim() {
    const pattern = wave === 5 ? boss.shots % 4 + 1 : wave;
    if (pattern === 1) return [sled];
    if (pattern === 2) return [sled, sled < 180 ? sled + 110 : sled - 110];
    if (pattern === 3) return (wave === 5 ? Math.floor(boss.shots / 4) : boss.shots) % 2 ? [42, 180, 318] : [110, 250];
    const center = Math.max(100, Math.min(260, sled));
    return [center - 86, center, center + 86];
  }

  function circle(x, y, radius, color) {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fill();
  }

  function paint() {
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, 360, 420);
    circle(290, 66, 42, '#fff3bc19');
    circle(290, 66, 29, '#ffefbf');
    for (const f of flakes) circle(f.x, (f.y + elapsed * 14 * f.size) % 420, f.size, '#ffffffaa');
    for (let i = 0; i < 13; i++) {
      const x = i * 31;
      const height = 50 + (i * 43) % 82;
      ctx.fillStyle = i % 2 ? '#0c4856' : '#103952';
      for (let j = 0; j < 3; j++) {
        const top = 371 - height + j * height / 4;
        ctx.beginPath();
        ctx.moveTo(x, top);
        ctx.lineTo(x - 15 - j * 6, top + height / 2);
        ctx.lineTo(x + 15 + j * 6, top + height / 2);
        ctx.fill();
        circle(x + (j % 2 ? 8 : -6), top + height / 3, 2, '#ffd980');
      }
    }
    circle(60, 780, 422, '#cef0fb');
    circle(296, 836, 464, '#edfaff');
    if (boss) drawBoss();
    for (const drop of drops) {
      const { x, y } = drop;
      if (drop.snow) {
        circle(x, y, 13, '#bbe5ff');
        circle(x - 2, y - 2, 10, 'white');
      } else {
        ctx.fillStyle = drop.gold ? '#ffc934' : '#ef4057';
        ctx.fillRect(x - 12, y - 10, 24, 22);
        ctx.fillRect(x - 14, y - 12, 28, 6);
        ctx.fillStyle = drop.gold ? '#af421f' : '#ffe499';
        ctx.fillRect(x - 2, y - 12, 5, 24);
        circle(x - 4, y - 14, 4, ctx.fillStyle);
        circle(x + 4, y - 14, 4, ctx.fillStyle);
      }
    }
    ctx.lineWidth = 4;
    ctx.strokeStyle = '#84342a';
    ctx.beginPath();
    ctx.moveTo(sled - 31, 384);
    ctx.lineTo(sled + 26, 384);
    ctx.quadraticCurveTo(sled + 38, 384, sled + 36, 372);
    ctx.stroke();
    ctx.fillStyle = '#864334';
    ctx.fillRect(sled - 20, 373, 5, 10);
    ctx.fillRect(sled + 15, 373, 5, 10);
    ctx.fillStyle = '#d52e42';
    ctx.fillRect(sled - 29, 355, 58, 21);
    ctx.fillStyle = '#ffd36e';
    ctx.fillRect(sled - 31, 355, 62, 5);
    ctx.fillRect(sled - 3, 355, 6, 21);
    if (elapsed < slowUntil) {
      ctx.strokeStyle = '#62ebf8';
      ctx.beginPath();
      ctx.arc(sled, 368, 39, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.textAlign = 'center';
    ctx.font = 'bold 17px system-ui';
    for (const effect of effects) {
      ctx.fillStyle = effect.color;
      ctx.fillText(effect.text, effect.x, effect.y - (elapsed + 0.75 - effect.until) * 60);
    }
    output.textContent = score + ' ★ · ' + coins + ' 🪙';
    caption.textContent = mode === 'playing'
      ? '♥ ' + hearts + '  ·  ×' + multiplier() + '  ·  ' + (boss ? 'Босс ' + wave + '/5' : 'Босс через ' + Math.ceil(bossAt - elapsed) + ' с')
      : 'Рекорд ' + best + ' · Покупки на забег';
  }

  function multiplier() {
    return 1 + Math.min(4, Math.floor(combo / 5));
  }

  function collect(drop) {
    if (drop.snow) {
      hearts--;
      combo = 0;
      pop('−1 ♥', sled, 330, '#ffb9c9');
      return;
    }
    if (drop.gold && levels[1]) slowUntil = elapsed + 0.7 * levels[1];
    if (levels[2] && ++charge >= 10 - 2 * levels[2]) {
      const distance = d => Math.hypot(d.x - sled, d.y - 360);
      let nearest = null;
      for (const d of drops) {
        if (d.snow && !d.popped && d.y < 343 && (!nearest || distance(d) < distance(nearest))) nearest = d;
      }
      if (nearest) {
        charge = 0;
        nearest.popped = true;
        pop('ХЛОП!', nearest.x, nearest.y);
      }
    }
    const value = drop.gold ? 3 : 1;
    combo++;
    coins += value;
    score += value * multiplier();
    pop('+' + value * multiplier(), sled, 330);
    if (boss) {
      boss.hp -= value;
      if (boss.hp <= 0) {
        coins += 4;
        score += 50 * wave;
        pop('Зачёт автоматом! +4 🪙', 180, 190);
        boss = null;
        wave++;
        clearSnow = true;
        bossAt = elapsed + 5;
      }
    }
    save();
  }

  function tick(now) {
    if (!dialog.open || mode !== 'playing') return;
    const dt = previous ? Math.min((now - previous) / 1000, 0.08) : 0;
    previous = now;
    elapsed += dt;
    move(sled + (Number(keys.has('ArrowRight')) - Number(keys.has('ArrowLeft'))) * 365 * dt);
    if (!boss && elapsed >= bossAt) {
      const hp = bosses[wave - 1][3];
      boss = { hp, max: hp, x: 180, targets: [], shots: 0, fireAt: elapsed + 1.6 };
      pop(bosses[wave - 1][0], 180, 200);
    }
    if (boss) {
      boss.x = 180 + Math.sin(elapsed * 1.9) * 124;
      if (elapsed >= boss.fireAt) {
        for (const x of boss.targets) {
          drops.push({ x, y: 120, snow: true, speed: 310 + wave * 22 });
        }
        boss.shots++;
        boss.targets = [];
        boss.fireAt = elapsed + bosses[wave - 1][4];
      } else if (!boss.targets.length && elapsed >= boss.fireAt - 0.75) {
        boss.targets = aim();
      }
    }
    if (elapsed >= nextDrop) {
      const roll = Math.random();
      drops.push({ x: 28 + Math.random() * 304, y: boss ? 122 : -15,
        snow: roll < (boss ? 0.16 + wave * 0.02 : 0.30), gold: roll > 0.91 - levels[0] * 0.03,
        speed: Math.min(335, 195 + elapsed * 1.4) });
      nextDrop = elapsed + Math.max(0.36, 0.58 - elapsed * 0.002);
    }
    drops = drops.filter(drop => {
      if (drop.popped || wave > bosses.length || (clearSnow && drop.snow)) return false;
      drop.y += drop.speed * dt * (drop.snow && elapsed < slowUntil ? 0.7 : 1);
      const reach = drop.snow ? 35 : 40;
      if (hearts && drop.y >= 343 && drop.y <= 375 && Math.abs(drop.x - sled) <= reach) {
        collect(drop);
        return false;
      }
      if (drop.y < 440) return true;
      if (!drop.snow) combo = 0;
      return false;
    });
    if (clearSnow || levels[2]) drops = drops.filter(d => !d.popped && !(clearSnow && d.snow));
    clearSnow = false;
    if (wave > bosses.length) return showPanel('won');
    effects = effects.filter(effect => effect.until > elapsed);
    if (!hearts) {
      save();
      showPanel('over');
      return;
    }
    paint();
    frame = requestAnimationFrame(tick);
  }


  function move(x) {
    sled = Math.max(36, Math.min(324, x));
  }

  function steer(event) {
    const rect = canvas.getBoundingClientRect();
    move((event.clientX - rect.left) * 360 / rect.width);
  }
  canvas.onpointerdown = event => {
    canvas.setPointerCapture(event.pointerId);
    steer(event);
  };
  canvas.onpointermove = event => {
    if (event.buttons || event.pointerType === 'mouse') steer(event);
  };
  canvas.onkeydown = event => {
    if (['ArrowLeft', 'ArrowRight'].includes(event.key)) {
      event.preventDefault();
      keys.add(event.key);
    }
  };
  canvas.onkeyup = event => keys.delete(event.key);
  canvas.onblur = () => keys.clear();
  start.onclick = () => {
    if (mode !== 'paused') {
      levels.fill(0);
      clearSnow = false;
      coins = score = elapsed = nextDrop = combo = charge = slowUntil = 0;
      hearts = 3;
      bossAt = 10;
      wave = 1;
      boss = null;
      drops = [];
      effects = [];
      sled = 180;
    }
    previous = 0;
    mode = 'playing';
    panel.hidden = true;
    shop.hidden = false;
    canvas.focus();
    frame = requestAnimationFrame(tick);
  };
  shop.onclick = () => showPanel('paused');
  function pauseHiddenGame() {
    if (document.hidden && mode === 'playing') showPanel('paused');
  }
  document.addEventListener('visibilitychange', pauseHiddenGame);
  dialog.querySelector('.snow-bar button').onclick = () => dialog.close();
  dialog.onclose = () => {
    document.removeEventListener('visibilitychange', pauseHiddenGame);
    cancelAnimationFrame(frame);
    dialog.remove();
  };
  save();
  dialog.showModal();
  showPanel('ready');
}
