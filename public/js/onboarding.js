/**
 * First-visit guided tour (v15.4) + replay via [data-open-tour] buttons.
 *
 * Steps are defined per page (landing / room / server) with plain selectors;
 * steps whose target is missing or hidden are skipped, so the tour never
 * points at thin air. The final step offers the comfortable settings
 * (large text) in one tap. All copy is bilingual inline — the steps follow
 * the visitor's browser language like the rest of the UI.
 */

import { getLanguage } from './i18n.js';
import { updateSettings } from './settings.js';

const SEEN_KEY = 'hush:onboarded:v1';

const STEPS = Object.freeze({
  landing: [
    {
      selector: '[data-create-room]',
      enTitle: 'Start here',
      arTitle: 'ابدأ من هنا',
      en: 'Tap "Open a room" to create a room instantly, or create a permanent server below. No account needed.',
      ar: 'اضغط «افتح غرفة» لإنشاء غرفة فورًا، أو أنشئ سيرفرًا دائمًا بالأسفل. لا حاجة لأي حساب.'
    },
    {
      selector: '[data-open-join]',
      enTitle: 'Have a code?',
      arTitle: 'عندك رمز؟',
      en: 'If a friend shared a room code or a server invite, join with it here.',
      ar: 'إذا شاركك صديق رمز غرفة أو دعوة سيرفر، انضم به من هنا.'
    },
    {
      selector: '#open-server-btn',
      enTitle: 'Servers stay forever',
      arTitle: 'السيرفرات تبقى للأبد',
      en: 'Servers keep their text and voice channels and history, unlike quick rooms.',
      ar: 'السيرفرات تحفظ قنواتها النصية والصوتية وسجلها، عكس الغرف السريعة.'
    },
    {
      selector: '[data-pwa-install]',
      enTitle: 'Install Hush like an app',
      arTitle: 'ثبّت Hush كتطبيق',
      en: 'Add Hush to this device and open room links right in the app. On desktop there is also the light native app (no Electron).',
      ar: 'أضف Hush إلى جهازك وافتح روابط الغرف مباشرة داخل التطبيق. وعلى سطح المكتب يوجد أيضًا التطبيق الأصلي الخفيف (بدون Electron).'
    }
  ],
  room: [
    {
      selector: '#mic-btn',
      enTitle: 'Talk with one tap',
      arTitle: 'تحدث بضغطة واحدة',
      en: 'Microphone, camera, screen sharing and hand raise live here. Keyboard: M, V, S, H.',
      ar: 'الميكروفون والكاميرا ومشاركة الشاشة ورفع اليد هنا. الاختصارات: M وV وS وH.'
    },
    {
      selector: '#commands-btn',
      enTitle: 'Hush Commander: no memorizing',
      arTitle: 'قائد أوامر Hush: بدون حفظ',
      en: 'This button opens Hush Commander — every /command grouped, filterable and searchable. You can also type / and pick.',
      ar: 'هذا الزر يفتح قائد أوامر Hush — كل الأوامر / مجمعة وقابلة للفلترة والبحث. ويمكنك كتابة / واختيار الأمر.'
    },
    {
      selector: '#message-input',
      enTitle: 'Type, paste, attach',
      arTitle: 'اكتب والصق وأرفق',
      en: 'Send text, paste images with Ctrl+V, or attach files. Reply to any message to quote it.',
      ar: 'أرسل نصوصًا، الصق صورًا بـ Ctrl+V، أو أرفق ملفات. ورد على أي رسالة لاقتباسها.'
    },
    {
      selector: '#invite-copy',
      enTitle: 'Invite people',
      arTitle: 'ادعُ الأشخاص',
      en: 'Copy the invite link (or open it in the desktop app when installed) and share it.',
      ar: 'انسخ رابط الدعوة (أو افتحه في تطبيق سطح المكتب عند تثبيته) وشاركه.'
    }
  ],
  server: [
    {
      selector: '#message-input',
      enTitle: 'Chat in channels',
      arTitle: 'دردش في القنوات',
      en: 'Each text channel keeps its own saved history. Type / to see every command.',
      ar: 'كل قناة نصية تحفظ سجلها الخاص. اكتب / لرؤية كل الأوامر.'
    },
    {
      selector: '#commands-btn',
      enTitle: 'Hush Commander: no memorizing',
      arTitle: 'قائد أوامر Hush: بدون حفظ',
      en: 'This button opens Hush Commander — every /command grouped, filterable and searchable: calls, theme, search, export and more.',
      ar: 'هذا الزر يفتح قائد أوامر Hush — كل الأوامر / مجمعة وقابلة للفلترة والبحث: مكالمات ومظهر وبحث وتصدير وغيرها.'
    },
    {
      selector: '#emoji-btn',
      enTitle: 'Emoji, GIFs & stickers',
      arTitle: 'إيموجي وGIF وستيكرات',
      en: 'Reactions and stickers live next to the composer.',
      ar: 'التفاعلات والستيكرات بجانب مربع الكتابة.'
    }
  ]
});

function pick(en, ar) {
  return getLanguage() === 'ar' ? ar : en;
}

function visibleSteps(page) {
  return (STEPS[page] || []).filter((step) => {
    try {
      const node = document.querySelector(step.selector);
      if (!node) return false;
      const rect = node.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && !node.hidden;
    } catch {
      return false;
    }
  });
}

let activeCard = null;
let highlightNode = null;

function clearHighlight() {
  highlightNode?.classList.remove('tour-highlight');
  highlightNode = null;
}

function closeTour({ markSeen = true } = {}) {
  clearHighlight();
  activeCard?.remove();
  activeCard = null;
  if (markSeen) {
    try { localStorage.setItem(SEEN_KEY, '1'); } catch { /* ignore */ }
  }
}

function startTour(page) {
  if (typeof document === 'undefined') return;
  const steps = visibleSteps(page);
  if (!steps.length) return;
  closeTour({ markSeen: false });
  let index = 0;

  const card = document.createElement('div');
  card.className = 'tour-card';
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-label', pick('Hush tour', 'جولة Hush'));
  activeCard = card;

  const title = document.createElement('h3');
  const text = document.createElement('p');
  const counter = document.createElement('span');
  counter.className = 'tour-counter';
  const actions = document.createElement('div');
  actions.className = 'tour-actions';
  const skip = document.createElement('button');
  skip.type = 'button';
  skip.className = 'btn btn-quiet btn-sm';
  const extra = document.createElement('button');
  extra.type = 'button';
  extra.className = 'btn btn-quiet btn-sm';
  const back = document.createElement('button');
  back.type = 'button';
  back.className = 'btn btn-quiet btn-sm';
  const next = document.createElement('button');
  next.type = 'button';
  next.className = 'btn btn-primary btn-sm';
  actions.append(skip, extra, back, next);
  card.append(title, text, counter, actions);
  document.body.append(card);

  function render() {
    const step = steps[index];
    clearHighlight();
    const node = document.querySelector(step.selector);
    if (node) {
      highlightNode = node;
      node.classList.add('tour-highlight');
      try { node.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch { /* ignore */ }
    }
    title.textContent = pick(step.enTitle, step.arTitle);
    text.textContent = pick(step.en, step.ar);
    counter.textContent = `${index + 1} / ${steps.length}`;
    skip.textContent = pick('Skip tour', 'تخطي الجولة');
    back.textContent = pick('Back', 'السابق');
    const last = index === steps.length - 1;
    next.textContent = last ? pick('Done', 'تم') : pick('Next', 'التالي');
    back.hidden = index === 0;
    extra.hidden = !last;
    extra.textContent = pick('Use large text', 'استخدم خطًا كبيرًا');
  }

  skip.addEventListener('click', () => closeTour());
  back.addEventListener('click', () => { if (index > 0) { index -= 1; render(); } });
  next.addEventListener('click', () => {
    if (index >= steps.length - 1) closeTour();
    else { index += 1; render(); }
  });
  extra.addEventListener('click', () => {
    try { updateSettings({ fontsize: 'large', density: 'comfortable' }); } catch { /* ignore */ }
    extra.textContent = pick('Large text is on', 'الخط الكبير مفعّل');
  });

  render();
}

/**
 * Start the tour on first visit for this page, and wire any
 * [data-open-tour] replay buttons to restart it.
 */
export function initOnboarding(page) {
  if (typeof document === 'undefined') return;
  document.addEventListener('click', (event) => {
    if (event.target?.closest?.('[data-open-tour]')) startTour(page);
  });
  let seen = false;
  try { seen = localStorage.getItem(SEEN_KEY) === '1'; } catch { /* storage blocked: still offer the tour once */ }
  if (seen) return;
  setTimeout(() => startTour(page), 700);
}

export { startTour };

export default initOnboarding;
