/**
 * 滚动导航脚本 - 滚动到页面边界后继续滚动切换回答
 */
export const scrollNavigationScript = `
// 滚动导航状态机
const ScrollNavState = { IDLE: 'idle', SHOWING: 'showing', ARMED: 'armed' };
let scrollNavState = ScrollNavState.IDLE;
let scrollNavAccumulatedDelta = 0;
let scrollNavDirection = 0; // 1: 向下, -1: 向上, 0: 无
let scrollNavIdleTimer = null;
let scrollNavToastEl = null;
let scrollNavRingProgress = null;
let scrollNavToastText = null;
let scrollNavArrowEl = null;
let scrollNavSuppressUntil = 0; // 这个时间点之前不响应滚动（切换后等用户停手）
let scrollNavSuppressStart = 0; // 这一轮「等手停」从什么时候开始的（用来卡硬上限）
let scrollNavLastWheelTs = 0;   // 上一次滚动事件的时间，用来判断是不是还在喷
let scrollNavArmedTimestamp = 0;
let scrollNavInputKind = 'unknown'; // 'unknown' | 'mouse' | 'trackpad'
let scrollNavLastGuess = '';        // 上一条事件的判定结果
let scrollNavGuessRun = 0;          // 连续几条事件判定一致

const SCROLL_NAV_RING_CIRCUMFERENCE = 44; // 2 * Math.PI * 7 (r=7)
const SCROLL_NAV_SHOW_THRESHOLD = 100;
const SCROLL_NAV_TRIGGER_THRESHOLD = 350;
const SCROLL_NAV_IDLE_TIMEOUT = 3000;
const SCROLL_NAV_BOUNDARY_TOLERANCE = 5;
// 鼠标没有惯性：armed 之后隔这么久再来一格就直接切（原版手感）
const SCROLL_NAV_ARMED_DELAY = 300;
// 触控板惯性会「喷」出一长串滚动事件。
// 出现「确认切换」之后，必须等这串事件彻底停下来满这么久，用户再滚一下才算确认；
// 切换完成后也要等这么久才重新响应，避免一记惯性连翻好几个回答。
const SCROLL_NAV_QUIET_MS = 300;

function scrollNavIsAtTop() {
  return window.scrollY <= SCROLL_NAV_BOUNDARY_TOLERANCE;
}

function scrollNavIsAtBottom() {
  return window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - SCROLL_NAV_BOUNDARY_TOLERANCE;
}

function scrollNavIsCommentsScrolledToBottom() {
  var commentsList = document.querySelector('.zhihu-comments-list');
  if (commentsList && commentsList.offsetParent !== null && commentsList.scrollHeight > commentsList.clientHeight) {
    var atBottom = commentsList.scrollTop + commentsList.clientHeight >= commentsList.scrollHeight - SCROLL_NAV_BOUNDARY_TOLERANCE;
    if (!atBottom) return false;
  }
  var commentsContainer = document.querySelector('.comments-container');
  if (commentsContainer && commentsContainer.offsetParent !== null && commentsContainer.scrollHeight > commentsContainer.clientHeight) {
    var containerAtBottom = commentsContainer.scrollTop + commentsContainer.clientHeight >= commentsContainer.scrollHeight - SCROLL_NAV_BOUNDARY_TOLERANCE;
    if (!containerAtBottom) return false;
  }
  return true;
}

function scrollNavShouldDisable() {
  if (localStorage.getItem('zhihu-fisher-scroll-navigation-enabled') === 'false') return true;
  if (typeof sourceType !== 'undefined' && (sourceType === 'article' || sourceType === 'thought')) return true;
  var di = document.getElementById('disguise-interface');
  if (di && di.style.display !== 'none') return true;
  var dci = document.querySelector('.disguise-code-interface');
  if (dci && dci.style.display !== 'none') return true;
  if (document.querySelector('.fancybox__container')) return true;
  var sp = document.getElementById('style-panel');
  if (sp && sp.classList.contains('visible')) return true;
  var cm = document.querySelector('.comments-modal-container');
  if (cm && cm.innerHTML.trim() !== '') return true;
  var zm = document.getElementById('zhidaModal');
  if (zm && zm.classList.contains('is-open')) return true;
  if (document.querySelector('.related-questions-modal')) return true;
  var qdm = document.getElementById('questionDetailModal');
  if (qdm && qdm.style.display === 'flex') return true;
  var asp = document.getElementById('answerSortPopover');
  if (asp && asp.classList.contains('show')) return true;
  var iap = document.querySelector('.immersive-author-popover');
  if (iap && iap.classList.contains('show')) return true;
  return false;
}

// ===== 「等手停」状态 =====
// 切换回答会把整个页面重建，内存里的状态活不过去，但触控板的惯性还在喷事件，
// 所以要把「到什么时间为止先别响应滚动」持久化下来。
//
// 注意：webview 的 sessionStorage / localStorage 在多个面板之间是共享的（同源），
// 所以不能用一个平铺对象（两个页面会互相覆盖），要按面板 id 存成一张表：
//   { "<webviewId>": { until: 时间戳, kind: 'mouse' | 'trackpad' } }
// 表里全是几秒内就失效的临时数据，每次读写顺手把过期的条目删掉，不会越积越多。
const SCROLL_NAV_QUIET_KEY = 'scroll-nav-quiet'; // 故意不加 zhihu-fisher- 前缀，避免被同步进 VSCode 设置
// 一条「等手停」最长能延续多久：触控板惯性一般 1 秒多就停了，
// 留个硬上限，万一状态被写坏也不会让某个页面一直不响应滚动。
const SCROLL_NAV_QUIET_MAX_MS = 2000;

function scrollNavQuietId() {
  return typeof articleId !== 'undefined' ? articleId : 'default';
}

function scrollNavLoadQuietMap() {
  try {
    var raw = localStorage.getItem(SCROLL_NAV_QUIET_KEY);
    if (!raw) return {};
    var data = JSON.parse(raw);
    return data && typeof data === 'object' ? data : {};
  } catch (e) {
    return {};
  }
}

/** 删掉已经过期的条目，返回是否有改动 */
function scrollNavPruneQuietMap(map, now) {
  var changed = false;
  for (var key in map) {
    if (!Object.prototype.hasOwnProperty.call(map, key)) continue;
    var entry = map[key];
    if (!entry || !(parseInt(entry.until, 10) > now)) {
      delete map[key];
      changed = true;
    }
  }
  return changed;
}

function scrollNavSaveQuietMap(map) {
  try {
    localStorage.setItem(SCROLL_NAV_QUIET_KEY, JSON.stringify(map));
  } catch (e) {
    // localStorage 不可用时退化成只在当前页面内生效
  }
}

/** 页面加载时把自己的那条读回来（顺带清掉别人的过期条目） */
function scrollNavRestoreQuiet() {
  var now = Date.now();
  var map = scrollNavLoadQuietMap();
  if (scrollNavPruneQuietMap(map, now)) scrollNavSaveQuietMap(map);

  var entry = map[scrollNavQuietId()];
  if (!entry) return 0;
  if (entry.kind === 'mouse' || entry.kind === 'trackpad') scrollNavInputKind = entry.kind;
  var until = parseInt(entry.until, 10) || 0;
  // 正常只可能比现在晚几百毫秒；超出硬上限说明数据被写坏了，直接忽略，别把页面卡死
  if (until > now && until - now <= SCROLL_NAV_QUIET_MAX_MS) return until;
  return 0;
}

/** 把「再等一会儿」写进去：连续喷事件会不断往后推，但有硬上限 */
function scrollNavMarkQuiet(now) {
  if (!scrollNavSuppressStart) scrollNavSuppressStart = now;
  var capped = scrollNavSuppressStart + SCROLL_NAV_QUIET_MAX_MS;
  scrollNavSuppressUntil = Math.min(now + SCROLL_NAV_QUIET_MS, capped);

  var map = scrollNavLoadQuietMap();
  scrollNavPruneQuietMap(map, now);
  map[scrollNavQuietId()] = { until: scrollNavSuppressUntil, kind: scrollNavInputKind };
  scrollNavSaveQuietMap(map);
}

/** 删掉自己这条（一般用不到：条目过期后会在下次读写时被自动清理） */
function scrollNavClearQuiet() {
  var map = scrollNavLoadQuietMap();
  if (map[scrollNavQuietId()]) {
    delete map[scrollNavQuietId()];
    scrollNavSaveQuietMap(map);
  }
}

// ===== 判断这一下是鼠标滚轮还是触控板 =====
// 浏览器没给「输入设备」字段，只能看特征：
//   鼠标一格在 Chromium 里固定是 100px 的整数倍，且没有横向分量；
//   触控板是任意数值，常带一点横向分量。
// 单条可能偶尔撞上，所以连续两条一致才定性，改判要连续三条。
function scrollNavDetectInput(e) {
  var guess;
  if (e.deltaMode === 1) {
    guess = 'mouse';                       // 行模式，基本只有鼠标滚轮
  } else if (e.deltaX !== 0) {
    guess = 'trackpad';                    // 有横向分量
  } else {
    var d = Math.abs(e.deltaY);
    guess = d >= 100 && d % 100 === 0 ? 'mouse' : 'trackpad';
  }

  if (guess === scrollNavLastGuess) {
    scrollNavGuessRun++;
  } else {
    scrollNavLastGuess = guess;
    scrollNavGuessRun = 1;
  }

  if (scrollNavInputKind === 'unknown') {
    if (scrollNavGuessRun >= 2) scrollNavInputKind = guess;
  } else if (guess !== scrollNavInputKind && scrollNavGuessRun >= 3) {
    scrollNavInputKind = guess;
  }
}

function scrollNavCreateToast() {
  if (scrollNavToastEl) return;

  scrollNavToastEl = document.createElement('div');
  scrollNavToastEl.id = 'scroll-nav-toast';
  scrollNavToastEl.className = 'scroll-nav-toast';

  // 环形进度条 SVG（小巧圆圈）
  var ringSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  ringSvg.setAttribute('class', 'scroll-nav-toast-ring');
  ringSvg.setAttribute('width', '18');
  ringSvg.setAttribute('height', '18');
  ringSvg.setAttribute('viewBox', '0 0 18 18');

  var ringBg = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
  ringBg.setAttribute('class', 'scroll-nav-toast-ring-bg');
  ringBg.setAttribute('cx', '9');
  ringBg.setAttribute('cy', '9');
  ringBg.setAttribute('r', '7');
  ringSvg.appendChild(ringBg);

  scrollNavRingProgress = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
  scrollNavRingProgress.setAttribute('class', 'scroll-nav-toast-ring-progress');
  scrollNavRingProgress.setAttribute('cx', '9');
  scrollNavRingProgress.setAttribute('cy', '9');
  scrollNavRingProgress.setAttribute('r', '7');
  scrollNavRingProgress.setAttribute('stroke-dasharray', SCROLL_NAV_RING_CIRCUMFERENCE);
  scrollNavRingProgress.setAttribute('stroke-dashoffset', SCROLL_NAV_RING_CIRCUMFERENCE);
  ringSvg.appendChild(scrollNavRingProgress);

  scrollNavToastEl.appendChild(ringSvg);

  // 箭头
  scrollNavArrowEl = document.createElement('span');
  scrollNavArrowEl.className = 'scroll-nav-toast-arrow';
  scrollNavToastEl.appendChild(scrollNavArrowEl);

  // 文字
  scrollNavToastText = document.createElement('span');
  scrollNavToastText.className = 'scroll-nav-toast-text';
  scrollNavToastEl.appendChild(scrollNavToastText);

  document.body.appendChild(scrollNavToastEl);

  scrollNavToastEl.addEventListener('click', function() {
    if (scrollNavState === ScrollNavState.SHOWING || scrollNavState === ScrollNavState.ARMED) {
      scrollNavTriggerSwitch();
    }
  });
}

function scrollNavShowToast(direction) {
  if (!scrollNavToastEl) return;
  scrollNavToastEl.classList.remove('visible', 'bottom', 'top');
  void scrollNavToastEl.offsetHeight;

  if (direction === 1) {
    scrollNavToastEl.classList.add('bottom');
    scrollNavToastEl.setAttribute('tooltip', '滚动切换回答\\n可在 设置 → 功能增强 中关闭');
    scrollNavToastEl.setAttribute('placement', 'top');
    scrollNavArrowEl.textContent = '↓';
    scrollNavToastText.textContent = '滚动切换 · 下一个回答';
  } else {
    scrollNavToastEl.classList.add('top');
    scrollNavToastEl.setAttribute('tooltip', '滚动切换回答\\n可在 设置 → 功能增强 中关闭');
    scrollNavToastEl.setAttribute('placement', 'bottom');
    scrollNavArrowEl.textContent = '↑';
    scrollNavToastText.textContent = '滚动切换 · 上一个回答';
  }
  scrollNavToastEl.classList.add('visible');
}

function scrollNavHideToast() {
  if (!scrollNavToastEl) return;
  scrollNavToastEl.classList.remove('visible', 'armed', 'bottom', 'top');
  setTimeout(function() {
    if (scrollNavState === ScrollNavState.IDLE && scrollNavRingProgress) {
      scrollNavRingProgress.setAttribute('stroke-dashoffset', SCROLL_NAV_RING_CIRCUMFERENCE);
    }
  }, 300);
}

function scrollNavUpdateProgress(delta) {
  if (!scrollNavRingProgress) return;
  var progress = Math.min(delta / SCROLL_NAV_TRIGGER_THRESHOLD, 1);
  var offset = SCROLL_NAV_RING_CIRCUMFERENCE * (1 - progress);
  scrollNavRingProgress.setAttribute('stroke-dashoffset', offset);

  if (progress >= 1 && scrollNavState !== ScrollNavState.ARMED) {
    scrollNavState = ScrollNavState.ARMED;
    scrollNavArmedTimestamp = Date.now();
    scrollNavToastEl.classList.add('armed');
    if (scrollNavDirection === 1) {
      scrollNavToastText.textContent = '确认切换 · 下一个回答';
    } else {
      scrollNavToastText.textContent = '确认切换 · 上一个回答';
    }
  }
}

function scrollNavTriggerSwitch() {
  // 触控板：先记下「等手停」，让惯性尾巴落到新页面上也不会接着触发。
  // 鼠标没有惯性，不需要这道闸，保持原版「armed 后直接切」的手感。
  if (scrollNavInputKind !== 'mouse') {
    scrollNavMarkQuiet(Date.now());
  }
  if (scrollNavDirection === 1) {
    if (typeof loadNextAnswer === 'function') loadNextAnswer();
  } else if (scrollNavDirection === -1) {
    if (typeof loadPreviousAnswer === 'function') loadPreviousAnswer();
  }
  scrollNavResetAll();
}

function scrollNavResetAll() {
  scrollNavState = ScrollNavState.IDLE;
  scrollNavAccumulatedDelta = 0;
  scrollNavDirection = 0;
  scrollNavArmedTimestamp = 0;
  if (scrollNavIdleTimer) {
    clearTimeout(scrollNavIdleTimer);
    scrollNavIdleTimer = null;
  }
  scrollNavHideToast();
  if (scrollNavRingProgress) {
    scrollNavRingProgress.setAttribute('stroke-dashoffset', SCROLL_NAV_RING_CIRCUMFERENCE);
  }
}

function setupScrollNavigation() {
  if (localStorage.getItem('zhihu-fisher-scroll-navigation-enabled') === null) {
    localStorage.setItem('zhihu-fisher-scroll-navigation-enabled', 'true');
  }
  if (scrollNavShouldDisable()) return;
  scrollNavSuppressUntil = scrollNavRestoreQuiet();
  scrollNavCreateToast();

  window.addEventListener('wheel', function(e) {
    if (scrollNavShouldDisable()) { scrollNavResetAll(); return; }
    if (!scrollNavToastEl) scrollNavCreateToast();

    var nowTs = Date.now();
    // 距上一个滚动事件隔了多久 —— 用来判断这条事件是惯性尾巴，还是用户重新开始滚
    var gapFromLast = scrollNavLastWheelTs > 0 ? nowTs - scrollNavLastWheelTs : Infinity;
    scrollNavLastWheelTs = nowTs;

    // 先判断这次是鼠标滚轮还是触控板（决定后面用哪套确认规则）
    scrollNavDetectInput(e);

    // 刚切换完：只要还在喷事件，就把「等手停」的计时一路往后推，
    // 直到用户真的停下来满一下，才重新开始响应
    if (nowTs < scrollNavSuppressUntil) {
      scrollNavMarkQuiet(nowTs);
      scrollNavResetAll();
      return;
    }
    // 冷却已经结束，下一轮重新计时
    scrollNavSuppressStart = 0;

    var newDirection = e.deltaY > 0 ? 1 : (e.deltaY < 0 ? -1 : 0);
    if (newDirection === 0) return;

    if (scrollNavDirection !== 0 && newDirection !== scrollNavDirection) {
      scrollNavResetAll();
      return;
    }

    var atTop = scrollNavIsAtTop();
    var atBottom = scrollNavIsAtBottom();

    if (scrollNavState === ScrollNavState.IDLE) {
      if (newDirection === 1 && atBottom) {
        if (typeof loadedAnswerCount === 'undefined' || typeof currentAnswerIndex === 'undefined') return;
        if (currentAnswerIndex + 1 >= loadedAnswerCount) return;
        if (!scrollNavIsCommentsScrolledToBottom()) return;
        if (scrollNavDirection === 1) {
          scrollNavAccumulatedDelta += Math.abs(e.deltaY);
        } else {
          scrollNavDirection = 1;
          scrollNavAccumulatedDelta = Math.abs(e.deltaY);
        }
        if (scrollNavAccumulatedDelta >= SCROLL_NAV_SHOW_THRESHOLD) {
          scrollNavState = ScrollNavState.SHOWING;
          scrollNavShowToast(1);
          scrollNavUpdateProgress(scrollNavAccumulatedDelta);
        }
        scrollNavResetIdleTimer();
        return;
      }
      if (newDirection === -1 && atTop) {
        if (typeof currentAnswerIndex === 'undefined') return;
        if (currentAnswerIndex <= 0) return;
        if (scrollNavDirection === -1) {
          scrollNavAccumulatedDelta += Math.abs(e.deltaY);
        } else {
          scrollNavDirection = -1;
          scrollNavAccumulatedDelta = Math.abs(e.deltaY);
        }
        if (scrollNavAccumulatedDelta >= SCROLL_NAV_SHOW_THRESHOLD) {
          scrollNavState = ScrollNavState.SHOWING;
          scrollNavShowToast(-1);
          scrollNavUpdateProgress(scrollNavAccumulatedDelta);
        }
        scrollNavResetIdleTimer();
        return;
      }
    }

    if (scrollNavState === ScrollNavState.SHOWING || scrollNavState === ScrollNavState.ARMED) {
      if ((scrollNavDirection === 1 && !scrollNavIsAtBottom()) ||
          (scrollNavDirection === -1 && !scrollNavIsAtTop())) {
        scrollNavResetAll();
        return;
      }
      if (scrollNavDirection === 1 && !scrollNavIsCommentsScrolledToBottom()) {
        scrollNavResetAll();
        return;
      }

      // 已经提示「确认切换」了，接下来怎么确认取决于输入设备：
      //   鼠标没有惯性 → 原版手感：隔一会儿再来一格就切；
      //   触控板会喷惯性 → 必须等这串事件彻底停下来，用户再滚一下才切。
      if (scrollNavState === ScrollNavState.ARMED) {
        var isMouse = scrollNavInputKind === 'mouse';
        var confirmed = isMouse
          ? nowTs - scrollNavArmedTimestamp >= SCROLL_NAV_ARMED_DELAY
          : gapFromLast >= SCROLL_NAV_QUIET_MS;

        if (confirmed) {
          scrollNavTriggerSwitch();
          return;
        }

        scrollNavAccumulatedDelta += Math.abs(e.deltaY);
        scrollNavUpdateProgress(scrollNavAccumulatedDelta);
        scrollNavResetIdleTimer();
        return;
      }

      scrollNavAccumulatedDelta += Math.abs(e.deltaY);
      scrollNavUpdateProgress(scrollNavAccumulatedDelta);
      scrollNavResetIdleTimer();
    }
  }, { passive: true });

  document.addEventListener('mouseleave', function() { scrollNavResetAll(); });
}

function scrollNavResetIdleTimer() {
  if (scrollNavIdleTimer) clearTimeout(scrollNavIdleTimer);
  scrollNavIdleTimer = setTimeout(function() { scrollNavResetAll(); }, SCROLL_NAV_IDLE_TIMEOUT);
}
`;
