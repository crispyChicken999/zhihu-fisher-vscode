import { AuthorProfile, LinkItem } from "../../types";
import { DisguiseManager } from "../../utils/disguise-manager";
import { ThemeTokenColors } from "../../utils/theme-token-colors";
import { disguiseCss } from "../webview/styles/disguise";
import { disguiseScript } from "../webview/templates/scripts/disguise";

/** 下发到前端的一张卡片（只含展示用字段，点击回传的是下标） */
export interface AuthorItemPayload {
  title: string;
  excerpt: string;
  kind: "answer" | "article";
  voteup: number;
  comments: number;
  createdTime: number;
  imgUrl?: string;
}

/** 页面初始化数据 */
export interface AuthorPageInit {
  profile: AuthorProfile;
  tab: "answer" | "article";
  items: AuthorItemPayload[];
  isEnd: boolean;
  totals: number;
  /** 媒体显示模式（与正文页共用同一个设置） */
  mediaMode: "normal" | "mini" | "none";
  /** 迷你模式下缩略图的缩放比例（1-100） */
  miniScale: number;
}

/** 把一个 LinkItem 转成卡片数据 */
export function toItemPayload(item: LinkItem, kind: "answer" | "article"): AuthorItemPayload {
  return {
    title: item.title || "",
    excerpt: (item.excerpt || "").replace(/\s+/g, " ").trim(),
    kind,
    voteup: item.voteupCount ?? 0,
    comments: item.commentCount ?? 0,
    createdTime: item.createdTime ?? 0,
    imgUrl: item.imgUrl,
  };
}

const authorCss = `
body {
  font-family: var(--vscode-font-family);
  font-size: var(--vscode-font-size, 13px);
  color: var(--vscode-foreground);
  background: var(--vscode-editor-background);
  margin: 0;
  padding: 0 0 24px;
  line-height: 1.6;
}

/* ===== 头部 ===== */
.author-header {
  display: flex;
  gap: 18px;
  align-items: flex-start;
  padding: 20px 20px 16px;
  border-bottom: 1px solid var(--vscode-panel-border, rgba(128, 128, 128, 0.25));
}

.author-avatar-media {
  position: relative;
  flex: 0 0 auto;
  width: 72px;
  height: 72px;
  border-radius: 50%;
  overflow: hidden;
  cursor: zoom-in;
  background: var(--vscode-editorWidget-background);
}

.author-avatar {
  display: block;
  width: 100%;
  height: 100%;
  border-radius: 50%;
  object-fit: cover;
}

.author-avatar-placeholder {
  display: none;
  position: absolute;
  inset: 0;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 2px;
  font-size: 10px;
  line-height: 1.2;
  color: var(--vscode-textLink-foreground);
  background: var(--vscode-editorWidget-background);
  border: 1px dashed var(--vscode-panel-border, rgba(128, 128, 128, 0.5));
  border-radius: 50%;
  box-sizing: border-box;
  user-select: none;
}

.author-avatar-placeholder svg {
  width: 20px;
  height: 20px;
  opacity: 0.75;
}

body.hide-media .author-avatar { display: none; }
body.hide-media .author-avatar-placeholder { display: flex; }

.author-info { flex: 1 1 auto; min-width: 0; }

.author-name {
  font-size: 20px;
  font-weight: 600;
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  word-break: break-word;
}

.author-signature {
  color: var(--vscode-descriptionForeground);
  font-size: 13px;
  margin-top: 4px;
  word-break: break-word;
}

.author-counts {
  display: flex;
  gap: 16px;
  margin-top: 10px;
  font-size: 12px;
  color: var(--vscode-descriptionForeground);
  flex-wrap: wrap;
}

.author-counts b { color: var(--vscode-foreground); font-weight: 600; }

.author-actions {
  display: flex;
  flex-direction: column;
  gap: 8px;
  flex: 0 0 auto;
}

.author-actions button { font-family: inherit; }

.author-actions button {
  cursor: pointer;
  border-radius: 4px;
  border: 1px solid transparent;
  font-size: 13px;
  padding: 5px 14px;
  white-space: nowrap;
}

.author-follow-btn {
  background: var(--vscode-button-background);
  color: var(--vscode-button-foreground);
}

.author-follow-btn:hover { background: var(--vscode-button-hoverBackground); }

.author-follow-btn.following {
  background: var(--vscode-button-secondaryBackground);
  color: var(--vscode-button-secondaryForeground);
}

.author-follow-btn.following:hover { background: var(--vscode-button-secondaryHoverBackground); }

.author-ghost-btn {
  background: var(--vscode-button-secondaryBackground);
  color: var(--vscode-button-secondaryForeground);
}

.author-ghost-btn:hover { background: var(--vscode-button-secondaryHoverBackground); }

/* ===== 标签页 ===== */
.author-tabs {
  display: flex;
  gap: 4px;
  padding: 8px 20px 0;
  border-bottom: 1px solid var(--vscode-panel-border, rgba(128, 128, 128, 0.2));
  position: sticky;
  top: 0;
  z-index: 5;
  background: var(--vscode-editor-background);
}

.author-tab {
  background: transparent;
  color: var(--vscode-descriptionForeground);
  border: none;
  border-bottom: 2px solid transparent;
  border-radius: 0;
  padding: 8px 12px;
  font-size: 14px;
  font-family: inherit;
  cursor: pointer;
}

.author-tab:hover { color: var(--vscode-foreground); }

.author-tab.active {
  color: var(--vscode-foreground);
  border-bottom-color: var(--vscode-focusBorder);
  font-weight: 600;
}

.author-tab .author-tab-count {
  margin-left: 4px;
  font-size: 12px;
  color: var(--vscode-descriptionForeground);
}

/* ===== 列表（参考评论区的卡片样式）===== */
.author-main { padding: 12px 20px 0; }

.author-list {
  display: flex;
  flex-direction: column;
  gap: 1em;
}

.author-item {
  display: flex;
  gap: 4px;
  align-items: flex-start;
  padding: 1em;
  border-radius: max(0.33em, 4px);
  border: 1px solid var(--vscode-panel-border);
  background-color: var(--vscode-editor-background);
  cursor: pointer;
  transition: border-color 0.2s ease, box-shadow 0.25s ease;
}

.author-item:hover {
  border-color: var(--vscode-commandCenter-activeBorder);
  box-shadow: inset 0px 0px 1em 0px var(--vscode-commandCenter-activeBorder);
}

.author-item:focus-visible,
.author-tab:focus-visible,
.author-actions button:focus-visible {
  outline: 1px solid var(--vscode-focusBorder);
  outline-offset: 2px;
}

.author-item-body { flex: 1 1 auto; min-width: 0; }

.author-item-title {
  font-size: 15px;
  font-weight: 600;
  line-height: 1.45;
  color: var(--vscode-foreground);
  word-break: break-word;
  cursor: pointer;
}

.author-item:hover .author-item-title {
  color: var(--vscode-textLink-foreground);
  text-decoration: underline;
}

.author-item-excerpt {
  color: var(--vscode-descriptionForeground);
  font-size: 13px;
  margin-top: 6px;
  line-height: 1.55;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  word-break: break-word;
  text-underline-offset: 2px;
}

/* 摘要被截断、可以 hover 看全文时，给个下划线提示 */
.author-item-excerpt.truncatable:hover {
  text-decoration: underline;
  cursor: help;
}

.author-item-meta {
  display: flex;
  gap: 12px;
  margin-top: 8px;
  font-size: 12px;
  color: var(--vscode-descriptionForeground);
  flex-wrap: wrap;
  align-items: center;
  font-variant-numeric: tabular-nums;
}

.author-item-meta .author-item-kind {
  padding: 1px 7px;
  border-radius: 10px;
  background: var(--vscode-badge-background);
  color: var(--vscode-badge-foreground);
  font-size: 11px;
  line-height: 1.5;
}

/* ===== 缩略图 / 头像：图片 + 隐藏模式下的占位符 ===== */
.author-item-media {
  position: relative;
  flex: 0 0 auto;
  width: 104px;
  height: 78px;
  margin-left: 12px;
  border-radius: 6px;
  overflow: hidden;
  cursor: zoom-in;
  background: var(--vscode-editorWidget-background);
}

.author-item-thumb {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.author-item-media-placeholder,
.author-avatar-placeholder {
  user-select: none;
}

.author-item-media-placeholder {
  display: none;
  position: absolute;
  inset: 0;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 2px;
  font-size: 11px;
  line-height: 1.2;
  color: var(--vscode-textLink-foreground);
  background: var(--vscode-editorWidget-background);
  border: 1px dashed var(--vscode-panel-border, rgba(128, 128, 128, 0.5));
  border-radius: 6px;
  box-sizing: border-box;
}

.author-item-media-placeholder svg {
  width: 16px;
  height: 16px;
  opacity: 0.75;
}

body.mini-media .author-item-media {
  width: calc(104px * var(--author-thumb-scale, 50) / 100);
  height: calc(78px * var(--author-thumb-scale, 50) / 100);
  min-width: 40px;
  min-height: 30px;
}

body.hide-media .author-item-thumb { display: none; }
body.hide-media .author-item-media-placeholder { display: flex; }

/* ===== hover 弹窗（仿正文页的 media-placeholder-popup，操作栏放在图片下方）===== */
.author-popup {
  position: fixed;
  z-index: 10060;
  opacity: 0;
  display: flex;
  flex-direction: column;
  align-items: stretch;
  width: fit-content;
  max-width: min(160px, 70vw);
  transform: translateY(4px);
  transition: opacity 0.15s ease, transform 0.15s ease;
  pointer-events: auto;
}

.author-popup.visible {
  opacity: 1;
  transform: translateY(0);
}

/* 尺寸对齐正文页的 media-placeholder-popup：160×120 */
.author-popup img {
  display: block;
  max-width: 160px;
  max-height: 120px;
  width: auto;
  height: auto;
  border: 2px solid var(--vscode-panel-border);
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.3);
  background-color: var(--vscode-editor-background);
  cursor: pointer;
}

/* 标题：单独一行，压在图片下方、操作栏上方 */
.author-popup-caption {
  margin-top: 6px;
  padding: 3px 6px;
  font-size: 11px;
  line-height: 1.5;
  color: #fff;
  background-color: rgba(0, 0, 0, 0.78);
  border-radius: 4px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  pointer-events: none;
}

/* 操作栏：图片下方的按钮行 */
.author-popup-actions {
  display: flex;
  flex-direction: row;
  justify-content: flex-end;
  gap: 4px;
  margin-top: 4px;
}

.author-popup-action-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 22px;
  padding: 0;
  color: #fff;
  background-color: rgba(0, 0, 0, 0.78);
  border: 1px solid rgba(255, 255, 255, 0.22);
  border-radius: 3px;
  cursor: pointer;
  line-height: 1;
  transition: background-color 0.15s ease;
}

.author-popup-action-btn:hover { background-color: rgba(0, 0, 0, 0.95); }

/* 纯文字弹窗（摘要完整内容）：宽一些，尽量一次显示完，不出滚动条 */
.author-popup.text {
  max-width: min(520px, 90vw);
}

.author-popup .author-popup-text {
  max-width: min(520px, 90vw);
  max-height: 60vh;
  overflow: auto;
  padding: 8px 10px;
  font-size: 12px;
  line-height: 1.65;
  color: #fff;
  background-color: rgba(0, 0, 0, 0.88);
  border-radius: 4px;
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.3);
  white-space: pre-wrap;
  word-break: break-word;
  pointer-events: none;
}

/* ===== 回到顶部（样式对齐正文详情页的 #scroll-to-top） ===== */
.author-back-top {
  position: fixed;
  right: 10px;
  bottom: 10px;
  z-index: 60;
  display: none;
  align-items: center;
  justify-content: center;
  padding: 5px 6px;
  font-size: 1em;
  border: none;
  border-radius: 2px;
  background-color: var(--vscode-button-background);
  color: var(--vscode-button-foreground);
  cursor: pointer;
}

.author-back-top.visible { display: flex; }

.author-back-top:hover { background-color: var(--vscode-button-hoverBackground); }

/* ===== 状态栏 ===== */
.author-sentinel { height: 1px; }

.author-status {
  text-align: center;
  padding: 20px 0 12px;
  font-size: 12px;
  color: var(--vscode-descriptionForeground);
  user-select: none;
}

.author-status.clickable { cursor: pointer; }
.author-status.error { color: var(--vscode-errorForeground); }
.author-status.hidden { display: none; }

/* ===== 小屏适配：改成纵向卡片，缩略图保留在上面 ===== */
@media (max-width: 640px) {
  .author-header {
    padding: 14px 14px 12px;
    gap: 12px;
    align-items: center;
    flex-wrap: wrap;
  }

  .author-avatar-media { width: 56px; height: 56px; }
  .author-name { font-size: 17px; line-height: 1.35; }
  .author-signature { font-size: 12px; margin-top: 2px; }
  .author-counts { gap: 10px; margin-top: 8px; font-size: 11px; }

  .author-actions {
    flex-direction: row;
    flex-wrap: wrap;
    width: 100%;
    gap: 6px;
  }

  .author-actions button {
    flex: 1 1 auto;
    padding: 6px 10px;
  }

  .author-tabs { padding: 6px 14px 0; }
  .author-tab { padding: 7px 10px; font-size: 13px; }

  .author-main { padding: 10px 14px 0; }

  /* 纵向布局：图在上、文字在下，避免窄屏把标题挤成一条 */
  .author-item {
    flex-direction: column-reverse;
    gap: 10px;
    padding: 0.85em;
  }

  .author-item-media {
    width: 100%;
    height: auto;
    aspect-ratio: 16 / 9;
    max-height: 180px;
    margin-left: 0;
    border-radius: 8px;
  }

  body.mini-media .author-item-media {
    width: 100%;
    height: auto;
    aspect-ratio: 16 / 9;
    max-height: 120px;
  }

  /* 隐藏模式：占位符做成一整条细横条，不占太多纵向空间 */
  body.hide-media .author-item-media {
    aspect-ratio: auto;
    height: 54px;
  }

  body.hide-media .author-item-media-placeholder {
    flex-direction: row;
    gap: 6px;
    border-radius: 8px;
  }

  .author-item-title { font-size: 14px; }
  .author-item-excerpt { font-size: 12px; -webkit-line-clamp: 3; margin-top: 4px; }
  .author-item-meta { gap: 10px; margin-top: 6px; font-size: 11px; }

  .author-popup img { max-width: min(160px, 60vw); max-height: 110px; }
  .author-popup .author-popup-text { max-width: min(420px, 92vw); max-height: 50vh; }
  .author-popup.text { max-width: min(420px, 92vw); }
}

@media (max-width: 420px) {
  .author-header { padding: 12px 12px 10px; gap: 10px; }
  .author-name { font-size: 15.5px; }
  .author-signature { font-size: 11.5px; }
  .author-counts { font-size: 10.5px; }
  .author-counts span:nth-child(4) { display: none; } /* 极窄时先省掉"关注"项 */
  .author-tabs { padding: 4px 12px 0; }
  .author-tab { font-size: 12.5px; padding: 6px 8px; }
  .author-main { padding: 8px 12px 0; }
  .author-item { padding: 0.75em; }
  .author-item-media { max-height: 140px; }
  .author-item-title { font-size: 13.5px; }
  .author-item-excerpt { font-size: 11.5px; -webkit-line-clamp: 4; }
  .author-item-meta { font-size: 10.5px; gap: 8px; }
  .author-item-meta .author-item-kind { font-size: 10px; padding: 0 6px; }
}
`;

const authorClientScript = `
(function() {
  const init = window.__AUTHOR_INIT__ || {};
  const state = {
    tab: init.tab || 'answer',
    items: { answer: [], article: [] },
    isEnd: { answer: true, article: true },
    totals: { answer: 0, article: 0 },
    loaded: { answer: false, article: false },
    loading: false,
    lastFailAt: 0,
    scrollTop: { answer: 0, article: 0 },
    profile: init.profile || {}
  };

  const listEl = document.getElementById('author-list');
  const statusEl = document.getElementById('author-status');
  const sentinel = document.getElementById('author-sentinel');

  function escapeHtml(value) {
    return String(value === null || value === undefined ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatNumber(value) {
    const num = Number(value) || 0;
    if (num >= 10000) return (num / 10000).toFixed(1).replace(/\\.0$/, '') + 'w';
    if (num >= 1000) return (num / 1000).toFixed(1).replace(/\\.0$/, '') + 'k';
    return String(num);
  }

  function formatTime(seconds) {
    const ts = Number(seconds) || 0;
    if (!ts) return '';
    const date = new Date(ts * 1000);
    if (isNaN(date.getTime())) return '';
    const pad = function(n) { return n < 10 ? '0' + n : String(n); };
    return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate());
  }

  /* ================= hover 弹窗（仿正文页 media-placeholder-popup） ================= */
  let popupEl = null;
  let popupOpenTimer = null;
  let popupCloseTimer = null;
  let popupHovering = false;

  const ICON_OPEN = '<svg width="14" height="14" viewBox="0 0 24 24"><path fill="currentColor" d="M12 5c-7 0-10 7-10 7s3 7 10 7 10-7 10-7-3-7-10-7zm0 11a4 4 0 1 1 0-8 4 4 0 0 1 0 8zm0-2a2 2 0 1 0 0-4 2 2 0 0 0 0 4z"/></svg>';
  const ICON_COPY = '<svg width="14" height="14" viewBox="0 0 24 24"><path fill="currentColor" d="M9 18q-.825 0-1.412-.587T7 16V4q0-.825.588-1.412T9 2h9q.825 0 1.413.588T20 4v12q0 .825-.587 1.413T18 18zm0-2h9V4H9zm-4 6q-.825 0-1.412-.587T3 20V6h2v14h11v2z"/></svg>';
  const ICON_LINK = '<svg width="14" height="14" viewBox="0 0 24 24"><path fill="currentColor" d="M14 3v2h3.59l-9.83 9.83l1.41 1.41L19 6.41V10h2V3m-2 16H5V5h7V3H5c-1.11 0-2 .89-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7h-2z"/></svg>';

  function cancelPopupClose() {
    if (popupCloseTimer) {
      clearTimeout(popupCloseTimer);
      popupCloseTimer = null;
    }
  }

  function destroyPopup() {
    if (popupOpenTimer) {
      clearTimeout(popupOpenTimer);
      popupOpenTimer = null;
    }
    cancelPopupClose();
    if (popupEl && popupEl.parentNode) {
      popupEl.classList.remove('visible');
      const node = popupEl;
      popupEl = null;
      setTimeout(function() { if (node.parentNode) node.parentNode.removeChild(node); }, 150);
    } else {
      popupEl = null;
    }
    popupHovering = false;
  }

  function scheduleClosePopup() {
    cancelPopupClose();
    popupCloseTimer = setTimeout(function() {
      popupCloseTimer = null;
      if (!popupHovering) destroyPopup();
    }, 120);
  }

  function positionPopup(anchor) {
    if (!popupEl) return;
    const rect = anchor.getBoundingClientRect();
    const popupRect = popupEl.getBoundingClientRect();
    const gap = 8;
    const width = popupRect.width || 160;
    const height = popupRect.height || 150;

    // 上下空间谁大放谁那边，避免压住刚 hover 的那张卡片
    const spaceAbove = rect.top - gap;
    const spaceBelow = window.innerHeight - rect.bottom - gap;
    let top = spaceAbove >= height || spaceAbove >= spaceBelow
      ? rect.top - height - gap
      : rect.bottom + gap;

    if (top < gap) top = rect.bottom + gap;
    if (top + height > window.innerHeight - gap) {
      top = Math.max(gap, window.innerHeight - height - gap);
    }

    let left = rect.left + rect.width / 2 - width / 2;
    if (left + width > window.innerWidth - gap) left = window.innerWidth - width - gap;
    if (left < gap) left = gap;

    popupEl.style.left = left + 'px';
    popupEl.style.top = top + 'px';
  }

  function mountPopup(anchor, html, extraClass) {
    destroyPopup();
    popupEl = document.createElement('div');
    popupEl.className = 'author-popup' + (extraClass ? ' ' + extraClass : '');
    popupEl.innerHTML = html;
    document.body.appendChild(popupEl);

    popupEl.addEventListener('mouseenter', function() {
      popupHovering = true;
      cancelPopupClose();
    });
    popupEl.addEventListener('mouseleave', function() {
      popupHovering = false;
      scheduleClosePopup();
    });

    positionPopup(anchor);
    requestAnimationFrame(function() {
      if (popupEl) popupEl.classList.add('visible');
    });
    return popupEl;
  }

  function showMediaPopup(anchor, src, caption, index, tab) {
    if (!src) return;
    cancelPopupClose();
    if (popupOpenTimer) clearTimeout(popupOpenTimer);
    popupOpenTimer = setTimeout(function() {
      popupOpenTimer = null;
      const html =
        '<img src="' + escapeHtml(src) + '" referrerpolicy="no-referrer" loading="lazy" alt="" />' +
        (caption ? '<div class="author-popup-caption">' + escapeHtml(caption) + '</div>' : '') +
        '<div class="author-popup-actions">' +
        '<button class="author-popup-action-btn" data-act="open" title="查看大图">' + ICON_OPEN + '</button>' +
        '<button class="author-popup-action-btn" data-act="copy" title="复制图片">' + ICON_COPY + '</button>' +
        '<button class="author-popup-action-btn" data-act="browser" title="在浏览器打开">' + ICON_LINK + '</button>' +
        '</div>';

      const isAvatar = typeof tab !== 'number';
      const popup = mountPopup(anchor, html);
      if (!popup) return;

      const img = popup.querySelector('img');
      if (img) {
        // 图片是异步加载的，加载完高度会变，重新量一次位置，避免弹窗后期变高压到列表
        const reposition = function() {
          if (popupEl === popup) positionPopup(anchor);
        };
        if (img.complete) {
          reposition();
        } else {
          img.addEventListener('load', reposition);
          img.addEventListener('error', reposition);
        }

        img.addEventListener('click', function(event) {
          event.stopPropagation();
          destroyPopup();
          if (typeof tab === 'number') {
            openImageGalleryByIndex(tab, index);
          } else {
            openImageSingle(src);
          }
        });
      }

      popup.querySelectorAll('.author-popup-action-btn').forEach(function(btn) {
        btn.addEventListener('click', function(event) {
          event.stopPropagation();
          const act = btn.getAttribute('data-act');
          if (act === 'open') {
            destroyPopup();
            if (typeof tab === 'number') openImageGalleryByIndex(tab, index);
            else openImageSingle(src);
          } else if (act === 'copy') {
            destroyPopup();
            copyImageToClipboard(src);
          } else if (act === 'browser') {
            destroyPopup();
            vscode.postMessage({ command: 'openImage', url: src });
          }
        });
      });
    }, 120);
  }

  function showTextPopup(anchor, text) {
    if (!text) return;
    cancelPopupClose();
    if (popupOpenTimer) clearTimeout(popupOpenTimer);
    popupOpenTimer = setTimeout(function() {
      popupOpenTimer = null;
      mountPopup(anchor, '<div class="author-popup-text">' + escapeHtml(text) + '</div>', 'text');
    }, 200);
  }

  window.addEventListener('scroll', destroyPopup, { passive: true });

  /* ================= 大图（Fancybox） ================= */
  const FANCYBOX_OPTIONS = {
    startIndex: 0,
    Toolbar: {
      display: {
        left: ['infobar'],
        middle: [],
        right: ['slideshow', 'thumbs', 'close']
      }
    },
    Thumbs: { showOnStart: false },
    Images: { zoom: true },
    parentEl: document.body,
    dragToClose: true,
    hideScrollbar: false,
    placeFocusBack: false,
    trapFocus: false
  };

  function openImageSingle(src) {
    if (!src) return;
    if (typeof Fancybox === 'undefined' || typeof Fancybox.show !== 'function') {
      vscode.postMessage({ command: 'openImage', url: src });
      return;
    }
    try {
      Fancybox.show([{ src: src, type: 'image' }], FANCYBOX_OPTIONS);
    } catch (error) {
      vscode.postMessage({ command: 'openImage', url: src });
    }
  }

  function openImageGalleryByIndex(tab, itemIndex) {
    const items = state.items[tab] || [];
    const item = items[itemIndex];
    if (!item || !item.imgUrl) return;

    if (typeof Fancybox === 'undefined' || typeof Fancybox.show !== 'function') {
      vscode.postMessage({ command: 'openImage', url: item.imgUrl });
      return;
    }

    const sources = [];
    for (let i = 0; i < items.length; i++) {
      if (items[i].imgUrl) sources.push(items[i].imgUrl);
    }
    const startIndex = Math.max(0, sources.indexOf(item.imgUrl));
    const options = {};
    for (const key in FANCYBOX_OPTIONS) options[key] = FANCYBOX_OPTIONS[key];
    options.startIndex = startIndex;

    try {
      Fancybox.show(
        sources.map(function(src) { return { src: src, type: 'image' }; }),
        options
      );
    } catch (error) {
      vscode.postMessage({ command: 'openImage', url: item.imgUrl });
    }
  }

  /* ================= 复制图片到剪贴板 ================= */
  // 图片在知乎 CDN 上，webview 直接画 canvas 会被跨域污染，
  // 所以先让扩展把图片下载成 base64 发过来，这里再写进系统剪贴板。
  let copySeq = 0;

  function copyImageToClipboard(src) {
    if (!src) return;
    copySeq += 1;
    vscode.postMessage({ command: 'copyImage', url: src, id: 'c' + copySeq });
  }

  async function handleCopyImageData(message) {
    const url = message.url || '';
    try {
      const dataUrl = 'data:' + (message.mime || 'image/jpeg') + ';base64,' + message.base64;
      const blob = await (await fetch(dataUrl)).blob();
      const bitmap = await createImageBitmap(blob);
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('canvas 不可用');
      ctx.drawImage(bitmap, 0, 0);

      const pngBlob = await new Promise(function(resolve) {
        canvas.toBlob(function(result) { resolve(result); }, 'image/png');
      });
      if (!pngBlob) throw new Error('转 PNG 失败');

      await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
      vscode.postMessage({ command: 'imageCopied' });
    } catch (error) {
      console.warn('复制图片失败，回退复制链接:', error);
      vscode.postMessage({ command: 'imageCopyFallback', url: url });
    }
  }

  /* ================= 列表渲染 ================= */
  function buildItemNode(item, index, tab) {
    const el = document.createElement('article');
    el.className = 'author-item';
    el.dataset.index = String(index);

    let meta = '<span class="author-item-kind">' + (item.kind === 'article' ? '文章' : '回答') + '</span>';
    meta += '<span>赞同 ' + formatNumber(item.voteup) + '</span>';
    meta += '<span>评论 ' + formatNumber(item.comments) + '</span>';
    const time = formatTime(item.createdTime);
    if (time) meta += '<span>' + time + '</span>';

    let html = '<div class="author-item-body">';
    html += '<div class="author-item-title" title="点击查看">' + escapeHtml(item.title) + '</div>';
    if (item.excerpt) {
      const truncatable = item.excerpt.length > 80;
      html += '<div class="author-item-excerpt' + (truncatable ? ' truncatable' : '') + '">' +
        escapeHtml(item.excerpt) + '</div>';
    }
    html += '<div class="author-item-meta">' + meta + '</div>';
    html += '</div>';
    if (item.imgUrl) {
      const src = escapeHtml(item.imgUrl);
      html += '<div class="author-item-media" data-src="' + src + '" title="预览 / 查看大图">' +
        '<img class="author-item-thumb" src="' + src + '" referrerpolicy="no-referrer" loading="lazy" alt="" />' +
        '<span class="author-item-media-placeholder">' +
        '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M21 19V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2zM8.5 13.5l2.5 3.01L14.5 12l4.5 6H5l3.5-4.5z"/></svg>' +
        '[图片]' +
        '</span>' +
        '</div>';
    }
    el.innerHTML = html;

    el.addEventListener('click', function() {
      vscode.postMessage({ command: 'openItem', tab: tab, index: index });
    });

    // 摘要：hover 查看完整内容（只有被截断时才弹）
    const excerptEl = el.querySelector('.author-item-excerpt');
    if (excerptEl && item.excerpt) {
      excerptEl.addEventListener('mouseenter', function() {
        const truncated = excerptEl.scrollHeight > excerptEl.clientHeight + 4 || item.excerpt.length > 80;
        if (truncated) showTextPopup(excerptEl, item.excerpt);
      });
      excerptEl.addEventListener('mouseleave', scheduleClosePopup);
    }

    // 缩略图 / 占位符：hover 弹预览，点击看大图（不触发卡片打开）
    const media = el.querySelector('.author-item-media');
    if (media) {
      media.addEventListener('click', function(event) {
        event.stopPropagation();
        openImageGalleryByIndex(tab, index);
      });
      media.addEventListener('mouseenter', function() {
        showMediaPopup(media, item.imgUrl, '点击查看大图', index, tab);
      });
      media.addEventListener('mouseleave', scheduleClosePopup);
    }

    return el;
  }

  function setStatus(text, kind) {
    statusEl.textContent = text || '';
    statusEl.className = 'author-status';
    if (!text) {
      statusEl.classList.add('hidden');
      return;
    }
    if (kind === 'error') statusEl.classList.add('error');
    if (kind === 'clickable' || kind === 'error') statusEl.classList.add('clickable');
  }

  function updateStatus() {
    const tab = state.tab;
    if (state.loading) {
      setStatus('加载中…');
      return;
    }
    if (!state.items[tab].length) {
      setStatus(state.isEnd[tab] ? '这里还没有内容' : '加载中…');
      return;
    }
    if (state.isEnd[tab]) {
      setStatus('没有更多了 · 共 ' + formatNumber(state.totals[tab] || state.items[tab].length) + ' 条');
      return;
    }
    setStatus('下拉加载更多…');
  }

  function renderCurrentTab(keepScroll) {
    const tab = state.tab;
    if (!keepScroll) {
      state.scrollTop[tab] = window.scrollY;
    }
    listEl.innerHTML = '';
    const items = state.items[tab];
    const fragment = document.createDocumentFragment();
    for (let i = 0; i < items.length; i++) {
      fragment.appendChild(buildItemNode(items[i], i, tab));
    }
    listEl.appendChild(fragment);
    updateStatus();

    const tabs = document.querySelectorAll('.author-tab');
    for (let i = 0; i < tabs.length; i++) {
      tabs[i].classList.toggle('active', tabs[i].dataset.tab === tab);
    }

    if (keepScroll) {
      window.scrollTo(0, state.scrollTop[tab] || 0);
    }
  }

  function appendItems(tab, items, isEnd, totals) {
    state.isEnd[tab] = !!isEnd;
    if (typeof totals === 'number') state.totals[tab] = totals;
    const startIndex = state.items[tab].length;
    for (let i = 0; i < items.length; i++) {
      state.items[tab].push(items[i]);
    }
    if (tab === state.tab) {
      const fragment = document.createDocumentFragment();
      for (let i = 0; i < items.length; i++) {
        fragment.appendChild(buildItemNode(items[i], startIndex + i, tab));
      }
      listEl.appendChild(fragment);
    }
  }

  function requestLoadMore() {
    if (state.loading || state.isEnd[state.tab]) return;
    if (!state.loaded[state.tab]) return;
    state.loading = true;
    updateStatus();
    vscode.postMessage({ command: 'loadMore', tab: state.tab });
  }

  function switchTab(tab) {
    if (!tab || tab === state.tab) return;
    destroyPopup();
    state.scrollTop[state.tab] = window.scrollY;
    state.tab = tab;
    state.loading = false;
    if (state.loaded[tab]) {
      renderCurrentTab(true);
      return;
    }
    listEl.innerHTML = '';
    setStatus('加载中…');
    const tabs = document.querySelectorAll('.author-tab');
    for (let i = 0; i < tabs.length; i++) {
      tabs[i].classList.toggle('active', tabs[i].dataset.tab === tab);
    }
    vscode.postMessage({ command: 'switchTab', tab: tab });
  }

  function updateProfile(profile) {
    if (!profile) return;
    state.profile = profile;
    const nameEl = document.getElementById('author-name');
    if (nameEl) nameEl.textContent = profile.name || '';
    const signatureEl = document.getElementById('author-signature');
    if (signatureEl) {
      signatureEl.textContent = profile.signature || '这个人很神秘，什么都没写';
    }

    const avatarMedia = document.getElementById('author-avatar-media');
    const avatarEl = document.getElementById('author-avatar');
    if (avatarEl && profile.avatar) avatarEl.src = profile.avatar;
    if (avatarMedia && profile.avatar) avatarMedia.setAttribute('data-src', profile.avatar);

    const countsEl = document.getElementById('author-counts');
    if (countsEl) {
      countsEl.innerHTML =
        '<span>回答 <b>' + formatNumber(profile.answerCount) + '</b></span>' +
        '<span>文章 <b>' + formatNumber(profile.articleCount) + '</b></span>' +
        '<span>粉丝 <b>' + formatNumber(profile.followerCount) + '</b></span>' +
        '<span>关注 <b>' + formatNumber(profile.followingCount) + '</b></span>';
    }
    const answerTab = document.getElementById('author-tab-answer-count');
    if (answerTab) answerTab.textContent = formatNumber(profile.answerCount);
    const articleTab = document.getElementById('author-tab-article-count');
    if (articleTab) articleTab.textContent = formatNumber(profile.articleCount);
    updateFollowButton(profile.isFollowing);
  }

  function updateFollowButton(isFollowing) {
    const btn = document.getElementById('author-follow-btn');
    if (!btn) return;
    btn.dataset.following = isFollowing ? 'true' : 'false';
    btn.textContent = isFollowing ? '已关注' : '关注';
    btn.classList.toggle('following', !!isFollowing);
    btn.disabled = false;
  }

  document.getElementById('author-follow-btn').addEventListener('click', function() {
    const btn = document.getElementById('author-follow-btn');
    const following = btn.dataset.following === 'true';
    btn.disabled = true;
    btn.textContent = following ? '取消中…' : '关注中…';
    vscode.postMessage({ command: 'toggleFollow', following: !following });
  });

  document.getElementById('author-browser-btn').addEventListener('click', function() {
    vscode.postMessage({ command: 'openInBrowser' });
  });

  document.getElementById('author-refresh-btn').addEventListener('click', function() {
    state.loading = true;
    state.isEnd[state.tab] = true;
    updateStatus();
    vscode.postMessage({ command: 'refresh', tab: state.tab });
  });

  const tabs = document.querySelectorAll('.author-tab');
  for (let i = 0; i < tabs.length; i++) {
    tabs[i].addEventListener('click', function() {
      switchTab(this.dataset.tab);
    });
  }

  statusEl.addEventListener('click', function() {
    if (statusEl.classList.contains('error') || statusEl.classList.contains('clickable')) {
      if (state.isEnd[state.tab]) return;
      requestLoadMore();
    }
  });

  // 头像：hover 看预览，点击看大图
  const avatarMediaEl = document.getElementById('author-avatar-media');
  if (avatarMediaEl) {
    avatarMediaEl.addEventListener('click', function(event) {
      event.stopPropagation();
      openImageSingle(avatarMediaEl.getAttribute('data-src') || '');
    });
    avatarMediaEl.addEventListener('mouseenter', function() {
      showMediaPopup(
        avatarMediaEl,
        avatarMediaEl.getAttribute('data-src') || '',
        '点击查看头像',
        null,
        null
      );
    });
    avatarMediaEl.addEventListener('mouseleave', scheduleClosePopup);
  }

  // 回到顶部
  const backTopBtn = document.getElementById('author-back-top');
  if (backTopBtn) {
    backTopBtn.addEventListener('click', function() {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
    const updateBackTop = function() {
      // 和正文页一致：滚动超过 100px 就出现
      backTopBtn.classList.toggle('visible', window.scrollY > 100);
    };
    window.addEventListener('scroll', updateBackTop, { passive: true });
    updateBackTop();
  }

  if ('IntersectionObserver' in window) {
    const observer = new IntersectionObserver(function(entries) {
      for (let i = 0; i < entries.length; i++) {
        if (entries[i].isIntersecting) requestLoadMore();
      }
    }, { rootMargin: '600px 0px' });
    observer.observe(sentinel);
  }

  // 失败后继续向下滚动会自动重试（403 之类的偶发拦截，再滑一下通常就能加载出来）
  let scrollRetryAt = 0;
  window.addEventListener('scroll', function() {
    const now = Date.now();
    if (now - scrollRetryAt < 300) return;
    scrollRetryAt = now;
    if (state.loading || state.isEnd[state.tab] || !state.loaded[state.tab]) return;
    if (now - (state.lastFailAt || 0) < 800) return;
    const bottomGap = document.documentElement.scrollHeight - (window.scrollY + window.innerHeight);
    if (bottomGap < 600) requestLoadMore();
  }, { passive: true });

  window.addEventListener('message', function(event) {
    const message = event.data || {};
    switch (message.command) {
      case 'appendItems':
        state.loading = false;
        appendItems(message.tab, message.items || [], message.isEnd, message.totals);
        updateStatus();
        break;
      case 'renderTab':
        state.loading = false;
        state.loaded[message.tab] = true;
        state.items[message.tab] = message.items || [];
        state.isEnd[message.tab] = !!message.isEnd;
        state.totals[message.tab] = message.totals || 0;
        if (message.tab === state.tab) renderCurrentTab(true);
        break;
      case 'loadFailed':
        state.loading = false;
        state.loaded[state.tab] = true;
        state.lastFailAt = Date.now();
        setStatus(message.message || '加载失败，继续往下滑会自动重试', 'error');
        break;
      case 'setProfile':
        updateProfile(message.profile);
        break;
      case 'setFollow':
        updateFollowButton(message.isFollowing);
        break;
      case 'setMediaMode':
        applyMediaMode(message.mode, message.scale);
        break;
      case 'copyImageData':
        handleCopyImageData(message);
        break;
    }
  });

  // ===== 媒体显示模式（与正文页共用设置）=====
  function applyMediaMode(mode, scale) {
    document.body.classList.remove('hide-media', 'mini-media');
    if (mode === 'none') {
      document.body.classList.add('hide-media');
    } else if (mode === 'mini') {
      document.body.classList.add('mini-media');
    }
    if (typeof scale === 'number' && scale > 0) {
      document.body.style.setProperty('--author-thumb-scale', String(scale));
    }
    destroyPopup();
  }

  // 首屏
  state.items[state.tab] = init.items || [];
  state.isEnd[state.tab] = !!init.isEnd;
  state.totals[state.tab] = init.totals || 0;
  state.loaded[state.tab] = true;
  applyMediaMode(init.mediaMode, init.miniScale);
  renderCurrentTab(false);
  updateProfile(init.profile);
})();
`;

function escapeForScript(json: string): string {
  return json.replace(/</g, "\\u003c").replace(/>/g, "\\u003e");
}

function renderDisguise(webviewId: string, isDisguised: boolean): {
  html: string;
  /** 只放令牌色（.mtk*），这个 style 会被伪装脚本整体替换 */
  tokenCss: string;
  /** 伪装界面的布局样式，必须放在单独的 style 里，不能被替换 */
  layoutCss: string;
  script: string;
} {
  const enabled = DisguiseManager.isDisguiseEnabled();
  if (!enabled) {
    return { html: "", tokenCss: "", layoutCss: "", script: "" };
  }
  return {
    html: DisguiseManager.generateDisguiseCodeInterface(webviewId, isDisguised),
    tokenCss: ThemeTokenColors.getMtkCss(),
    layoutCss: disguiseCss,
    script: disguiseScript,
  };
}

/** 极简 HTML 转义（模板里拼文本用） */
function escapeHtmlText(value: string): string {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

/** 渲染作者主页 */
export function renderAuthorPage(options: {
  webviewId: string;
  init: AuthorPageInit;
  isDisguised: boolean;
}): string {
  const { webviewId, init, isDisguised } = options;
  const profile = init.profile;
  const disguise = renderDisguise(webviewId, isDisguised);
  const initJson = escapeForScript(JSON.stringify(init));
  const modeClass =
    init.mediaMode === "none" ? "hide-media" : init.mediaMode === "mini" ? "mini-media" : "";

  return `<!DOCTYPE html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${escapeHtmlText(profile.name)} - 知乎摸鱼</title>

    <!-- FancyBox：点击缩略图看大图（和正文页一致） -->
    <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/@fancyapps/ui@6.1/dist/fancybox/fancybox.css" />
    <script src="https://cdn.jsdelivr.net/npm/@fancyapps/ui@6.1/dist/fancybox/fancybox.umd.js" defer></script>

    <style>${authorCss}</style>
    <style>${disguise.layoutCss}</style>
    <style id="fisher-theme-tokens">${disguise.tokenCss}</style>
  </head>
  <body class="${modeClass}" style="--author-thumb-scale: ${init.miniScale}">
    <header class="author-header">
      <div
        id="author-avatar-media"
        class="author-avatar-media"
        data-src="${escapeHtmlText(profile.avatar)}"
        title="预览 / 查看大图"
      >
        <img
          id="author-avatar"
          class="author-avatar"
          src="${escapeHtmlText(profile.avatar)}"
          alt="${escapeHtmlText(profile.name)}"
          referrerpolicy="no-referrer"
        />
        <span class="author-avatar-placeholder">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 12a5 5 0 1 0 0-10 5 5 0 0 0 0 10zm0 2c-4.42 0-8 2.24-8 5v1h16v-1c0-2.76-3.58-5-8-5z"/></svg>
          [头像]
        </span>
      </div>
      <div class="author-info">
        <div class="author-name" id="author-name">${escapeHtmlText(profile.name)}</div>
        <div class="author-signature" id="author-signature">${escapeHtmlText(
          profile.signature || "这个人很神秘，什么都没写",
        )}</div>
        <div class="author-counts" id="author-counts">
          <span>回答 <b>${profile.answerCount}</b></span>
          <span>文章 <b>${profile.articleCount}</b></span>
          <span>粉丝 <b>${profile.followerCount}</b></span>
          <span>关注 <b>${profile.followingCount}</b></span>
        </div>
      </div>
      <div class="author-actions">
        <button
          id="author-follow-btn"
          class="author-follow-btn${profile.isFollowing ? " following" : ""}"
          data-following="${profile.isFollowing ? "true" : "false"}"
        >${profile.isFollowing ? "已关注" : "关注"}</button>
        <button id="author-browser-btn" class="author-ghost-btn">浏览器打开</button>
        <button id="author-refresh-btn" class="author-ghost-btn">刷新</button>
      </div>
    </header>

    <nav class="author-tabs">
      <button class="author-tab${init.tab === "answer" ? " active" : ""}" data-tab="answer">
        回答<span class="author-tab-count" id="author-tab-answer-count">${profile.answerCount}</span>
      </button>
      <button class="author-tab${init.tab === "article" ? " active" : ""}" data-tab="article">
        文章<span class="author-tab-count" id="author-tab-article-count">${profile.articleCount}</span>
      </button>
    </nav>

    <main class="author-main">
      <div id="author-list" class="author-list"></div>
      <div id="author-sentinel" class="author-sentinel"></div>
      <div id="author-status" class="author-status">加载中…</div>
    </main>

    <button id="author-back-top" class="author-back-top" title="回到顶部" aria-label="回到顶部">
      <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24">
        <path
          fill="currentColor"
          d="M4.08 11.92L12 4l7.92 7.92l-1.42 1.41l-5.5-5.5V22h-2V7.83l-5.5 5.5zM12 4h10V2H2v2z"
        />
      </svg>
    </button>

    ${disguise.html}

    <script>const vscode = acquireVsCodeApi();</script>
    <script>window.__AUTHOR_INIT__ = ${initJson};</script>
    <script>${authorClientScript}</script>
    <script>${disguise.script}</script>
  </body>
</html>`;
}

/** 渲染作者主页的加载页 */
export function renderAuthorLoadingHtml(title: string, isDisguised: boolean): string {
  const disguise = renderDisguise(`author-loading`, isDisguised);
  const displayTitle = isDisguised ? "加载中…" : title;
  const hint = isDisguised
    ? "加载中…"
    : `正在加载${title ? `「${escapeHtmlText(title)}」` : ""}的主页…`;

  return `<!DOCTYPE html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${escapeHtmlText(displayTitle)}</title>
    <style>${authorCss}
      .author-loading {
        min-height: 72vh;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: 20px;
        /* 左右留白随窗口宽度伸缩，窄面板也不会贴边 */
        padding: 24px clamp(20px, 8vw, 56px);
        box-sizing: border-box;
      }

      .author-loading-card {
        display: flex;
        align-items: center;
        gap: 16px;
        width: min(520px, 100%);
        max-width: 100%;
        box-sizing: border-box;
        padding: 18px 22px;
        border: 1px solid var(--vscode-panel-border);
        border-radius: 8px;
        background: var(--vscode-editorWidget-background, rgba(128, 128, 128, 0.08));
      }

      .author-loading-avatar {
        width: 56px;
        height: 56px;
        flex: 0 0 auto;
        border-radius: 50%;
      }

      .author-loading-lines {
        flex: 1 1 auto;
        display: flex;
        flex-direction: column;
        gap: 10px;
        min-width: 0;
      }

      .skeleton {
        height: 12px;
        border-radius: 4px;
        background-image: linear-gradient(
          90deg,
          rgba(128, 128, 128, 0.16) 25%,
          rgba(128, 128, 128, 0.34) 37%,
          rgba(128, 128, 128, 0.16) 63%
        );
        background-size: 400% 100%;
        animation: author-shimmer 1.4s ease infinite;
      }

      .skeleton-title { height: 18px; width: 42%; }
      .skeleton-sub { width: 78%; }
      .skeleton-meta { width: 58%; }

      @keyframes author-shimmer {
        0% { background-position: 100% 50%; }
        100% { background-position: 0 50%; }
      }

      .author-loading-hint {
        display: flex;
        align-items: center;
        gap: 8px;
        font-size: 13px;
        color: var(--vscode-descriptionForeground);
        user-select: none;
      }

      .author-loading-spinner {
        width: 14px;
        height: 14px;
        border: 2px solid currentColor;
        border-top-color: transparent;
        border-radius: 50%;
        opacity: 0.75;
        animation: author-spin 0.8s linear infinite;
      }

      @keyframes author-spin {
        to { transform: rotate(360deg); }
      }

      @media (prefers-reduced-motion: reduce) {
        .skeleton, .author-loading-spinner { animation: none; }
      }
    </style>
    <style>${disguise.layoutCss}</style>
    <style id="fisher-theme-tokens">${disguise.tokenCss}</style>
  </head>
  <body>
    <div class="author-loading">
      <div class="author-loading-card">
        <div class="skeleton author-loading-avatar"></div>
        <div class="author-loading-lines">
          <div class="skeleton skeleton-title"></div>
          <div class="skeleton skeleton-sub"></div>
          <div class="skeleton skeleton-meta"></div>
        </div>
      </div>
      <div class="author-loading-hint">
        <span class="author-loading-spinner"></span>
        <span>${hint}</span>
      </div>
    </div>
    ${disguise.html}
    <script>const vscode = acquireVsCodeApi();</script>
    <script>${disguise.script}</script>
  </body>
</html>`;
}

/** 渲染作者主页的错误页 */
export function renderAuthorErrorHtml(message: string, isDisguised: boolean): string {
  const disguise = renderDisguise(`author-error`, isDisguised);
  const displayMessage = isDisguised ? "加载失败" : message;
  return `<!DOCTYPE html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${escapeHtmlText(isDisguised ? "加载中…" : "作者主页")}</title>
    <style>${authorCss}
      .author-error { max-width: 520px; margin: 12vh auto 0; padding: 0 24px; text-align: center; }
      .author-error h2 { font-size: 16px; margin-bottom: 12px; }
      .author-error p { color: var(--vscode-descriptionForeground); font-size: 13px; word-break: break-word; }
      .author-error button { margin-top: 16px; }
    </style>
    <style>${disguise.layoutCss}</style>
    <style id="fisher-theme-tokens">${disguise.tokenCss}</style>
  </head>
  <body>
    <div class="author-error">
      <h2>作者主页加载失败</h2>
      <p>${escapeHtmlText(displayMessage)}</p>
      <button id="author-error-retry" class="author-follow-btn">重新加载</button>
    </div>
    ${disguise.html}
    <script>const vscode = acquireVsCodeApi();</script>
    <script>
      (function() {
        var btn = document.getElementById('author-error-retry');
        if (btn) {
          btn.addEventListener('click', function() {
            vscode.postMessage({ command: 'retry' });
          });
        }
      })();
    </script>
    <script>${disguise.script}</script>
  </body>
</html>`;
}
