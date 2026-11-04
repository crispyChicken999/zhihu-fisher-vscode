import * as vscode from "vscode";
import { Store } from "../../stores";
import { AuthorListPage, AuthorStoreEntry, LinkItem } from "../../types";
import { DisguiseManager } from "../../utils/disguise-manager";
import { SidebarDisguiseManager } from "../../utils/sidebar-disguise-manager";
import { ThemeTokenColors } from "../../utils/theme-token-colors";
import { ZhihuApiService } from "../api";
import { WebviewManager } from "../webview";
import { AuthorApi, AuthorApiError, AuthorTab, extractAuthorToken } from "./api";
import {
  renderAuthorErrorHtml,
  renderAuthorLoadingHtml,
  renderAuthorPage,
  toItemPayload,
} from "./template";

/** 每页拉多少条 */
const PAGE_SIZE = 20;

function createPage(): AuthorListPage {
  return { list: [], offset: 0, isEnd: false, isLoading: false, totals: 0 };
}

/**
 * 作者主页面板管理器
 *
 * 数据走 AuthorApi（接口分页），拿到的条目同时存进 `Store.Zhihu.author`，
 * 这样从作者页点开的正文也能用 Ctrl+↑/↓ 在这个作者的列表里翻上下篇。
 */
export class AuthorWebviewManager {
  /** 作者 token -> 面板 */
  private static panels = new Map<string, vscode.WebviewPanel>();

  /** 处于伪装状态的面板 id 集合 */
  private static disguised = new Set<string>();

  /** 媒体显示模式设置的监听，用来实时推给已打开的作者页 */
  private static configWatcher: vscode.Disposable | null = null;

  private static webviewIdOf(token: string): string {
    return `author-${token}`;
  }

  private static realIconPath(): vscode.Uri {
    return vscode.Uri.joinPath(Store.context!.extensionUri, "resources", "icon.svg");
  }

  /** 面板的真实标题（考虑「标签页标题始终伪装」开关） */
  private static realTitleOf(token: string): string {
    const entry = Store.Zhihu.author.get(token);
    const name = entry?.profile?.name || token;
    const title = `作者：${name}`;
    const config = vscode.workspace.getConfiguration("zhihu-fisher");
    const alwaysDisguise = config.get<boolean>("alwaysDisguiseTabTitle", false);

    if (DisguiseManager.isDisguiseEnabled() && alwaysDisguise) {
      return DisguiseManager.getDisguiseOrDefault(this.webviewIdOf(token), title).title;
    }
    return title;
  }

  /** 面板真实图标（考虑「标签页标题始终伪装」开关） */
  private static realIconOf(token: string): vscode.Uri {
    const config = vscode.workspace.getConfiguration("zhihu-fisher");
    const alwaysDisguise = config.get<boolean>("alwaysDisguiseTabTitle", false);

    if (DisguiseManager.isDisguiseEnabled() && alwaysDisguise) {
      return DisguiseManager.getDisguiseOrDefault(
        this.webviewIdOf(token),
        this.realTitleOf(token),
      ).iconPath;
    }
    return this.realIconPath();
  }

  private static getOrCreateEntry(token: string): AuthorStoreEntry {
    let entry = Store.Zhihu.author.get(token);
    if (!entry) {
      entry = {
        token,
        profile: null,
        answers: createPage(),
        articles: createPage(),
      };
      Store.Zhihu.author.set(token, entry);
    }
    return entry;
  }

  private static pageOf(entry: AuthorStoreEntry, tab: AuthorTab): AuthorListPage {
    return tab === "article" ? entry.articles : entry.answers;
  }

  /** 媒体显示模式 / 缩放比例变化时，实时同步给已经打开的作者页 */
  private static ensureConfigWatcher(): void {
    if (this.configWatcher) {
      return;
    }

    this.configWatcher = vscode.workspace.onDidChangeConfiguration((event) => {
      if (
        !event.affectsConfiguration("zhihu-fisher.mediaDisplayMode") &&
        !event.affectsConfiguration("zhihu-fisher.miniMediaScale")
      ) {
        return;
      }

      const config = vscode.workspace.getConfiguration("zhihu-fisher");
      const mode = config.get<string>("mediaDisplayMode", "normal");
      const scale = config.get<number>("miniMediaScale", 50);

      for (const panel of this.panels.values()) {
        panel.webview.postMessage({ command: "setMediaMode", mode, scale });
      }
    });
  }

  /**
   * 打开作者主页
   * @param input 主页 URL（https://www.zhihu.com/people/xxx）或纯 token
   */
  public static async open(input: string): Promise<void> {
    const token = extractAuthorToken(input);
    if (!token) {
      vscode.window.showErrorMessage("没法识别作者主页链接");
      return;
    }

    // 已经开着就直接切过去
    const existing = this.panels.get(token);
    if (existing) {
      existing.reveal();
      return;
    }

    const webviewId = this.webviewIdOf(token);
    const panel = vscode.window.createWebviewPanel(
      "zhihu-fisher-author-viewer",
      this.realTitleOf(token),
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
      },
    );
    panel.iconPath = this.realIconOf(token);

    this.panels.set(token, panel);

    // 失焦自动伪装（和正文页一致的行为）
    panel.onDidChangeViewState((event) => {
      if (event.webviewPanel.active) {
        if (vscode.window.state.focused) {
          this.restoreAppearance(panel, token);
        }
      } else {
        this.applyDisguise(panel, token);
      }
    });

    panel.onDidDispose(() => {
      this.panels.delete(token);
      this.disguised.delete(webviewId);
      DisguiseManager.clearDisguiseCache(webviewId);
      SidebarDisguiseManager.getInstance()
        .onWebViewClosed()
        .catch((error) => console.error("作者页关闭后恢复侧边栏失败:", error));
    });

    this.setupMessageHandling(panel, token);
    this.ensureConfigWatcher();

    try {
      const sidebarManager = SidebarDisguiseManager.getInstance();
      await sidebarManager.onWebViewCreated();
    } catch (error) {
      console.error("作者页打开时触发侧边栏伪装失败:", error);
    }

    await this.loadFirstScreen(panel, token);
  }

  /** 加载首屏（资料 + 回答第一页） */
  private static async loadFirstScreen(
    panel: vscode.WebviewPanel,
    token: string,
  ): Promise<void> {
    const webviewId = this.webviewIdOf(token);
    const entry = this.getOrCreateEntry(token);
    const isDisguised = this.disguised.has(webviewId);

    // 已经有缓存就直接渲染，不用再等接口
    if (entry.profile && entry.answers.list.length > 0) {
      this.renderWithCache(panel, token, "answer");
      return;
    }

    panel.webview.html = renderAuthorLoadingHtml(token, isDisguised);

    try {
      const [profile, firstPage] = await Promise.all([
        AuthorApi.fetchProfile(token),
        AuthorApi.fetchList(token, "answer", 0, PAGE_SIZE),
      ]);

      if (this.panels.get(token) !== panel) {
        return; // 面板已经关掉了
      }

      entry.profile = profile;
      entry.answers = {
        list: firstPage.items,
        offset: firstPage.items.length,
        isEnd: firstPage.isEnd || firstPage.items.length === 0,
        isLoading: false,
        totals: firstPage.totals,
      };

      if (!this.disguised.has(webviewId)) {
        panel.title = this.realTitleOf(token);
        panel.iconPath = this.realIconOf(token);
      }

      this.renderWithCache(panel, token, "answer");
    } catch (error) {
      if (this.panels.get(token) !== panel) {
        return;
      }
      const message =
        error instanceof AuthorApiError ? error.message : String(error);
      panel.webview.html = renderAuthorErrorHtml(
        message,
        this.disguised.has(webviewId),
      );
    }
  }

  /** 用缓存里的数据渲染整个页面 */
  private static renderWithCache(
    panel: vscode.WebviewPanel,
    token: string,
    tab: AuthorTab,
  ): void {
    const entry = this.getOrCreateEntry(token);
    if (!entry.profile) {
      return;
    }
    const page = this.pageOf(entry, tab);
    const config = vscode.workspace.getConfiguration("zhihu-fisher");
    const mediaMode = config.get<string>("mediaDisplayMode", "normal");
    const miniScale = config.get<number>("miniMediaScale", 50);

    panel.webview.html = renderAuthorPage({
      webviewId: this.webviewIdOf(token),
      isDisguised: this.disguised.has(this.webviewIdOf(token)),
      init: {
        profile: entry.profile,
        tab,
        items: page.list.map((item) => toItemPayload(item, tab)),
        isEnd: page.isEnd,
        totals: page.totals,
        mediaMode:
          mediaMode === "none" ? "none" : mediaMode === "mini" ? "mini" : "normal",
        miniScale,
      },
    });
  }

  private static setupMessageHandling(
    panel: vscode.WebviewPanel,
    token: string,
  ): void {
    panel.webview.onDidReceiveMessage(async (message) => {
      switch (message.command) {
        case "loadMore":
          await this.loadMore(panel, token, message.tab === "article" ? "article" : "answer");
          break;

        case "switchTab":
          await this.switchTab(panel, token, message.tab === "article" ? "article" : "answer");
          break;

        case "openItem":
          await this.openItem(token, message.tab === "article" ? "article" : "answer", message.index);
          break;

        case "toggleFollow":
          await this.toggleFollow(panel, token, message.following === true);
          break;

        case "openInBrowser":
          vscode.env.openExternal(
            vscode.Uri.parse(this.profileUrl(token)),
          );
          break;

        case "openImage":
          // Fancybox 没加载出来时的兜底：直接把大图丢给系统默认看图器
          if (typeof message.url === "string" && message.url) {
            vscode.env.openExternal(vscode.Uri.parse(message.url));
          }
          break;

        case "copyImage":
          await this.copyImageToClipboard(panel, message.url, message.id);
          break;

        case "imageCopied":
          vscode.window.setStatusBarMessage("图片已复制到剪贴板", 2500);
          break;

        case "imageCopyFallback":
          if (typeof message.url === "string" && message.url) {
            await vscode.env.clipboard.writeText(message.url);
            vscode.window.setStatusBarMessage("当前环境不支持复制图片，已复制图片链接", 3000);
          }
          break;

        case "refresh":
          await this.refresh(panel, token, message.tab === "article" ? "article" : "answer");
          break;

        case "retry":
          await this.loadFirstScreen(panel, token);
          break;

        case "themeTokensRequest":
          // 伪装界面的语法高亮颜色
          panel.webview.postMessage({
            command: "themeTokens",
            css: ThemeTokenColors.getMtkCss(),
          });
          break;
      }
    });
  }

  private static profileUrl(token: string): string {
    const entry = Store.Zhihu.author.get(token);
    return entry?.profile?.url || `https://www.zhihu.com/people/${token}`;
  }

  /**
   * 把网络图片下载下来发给前端，由前端写进系统剪贴板。
   *
   * 图片在知乎 CDN 上，webview 里直接跨域画 canvas 会污染画布、复制不了；
   * 扩展宿主是 Node 环境，没有跨域限制，所以在这里下载再以 base64 转过去。
   * 下载失败就退回「复制图片链接」。
   */
  private static async copyImageToClipboard(
    panel: vscode.WebviewPanel,
    url: unknown,
    id: unknown,
  ): Promise<void> {
    if (typeof url !== "string" || !url) {
      return;
    }

    try {
      const response = await fetch(url, {
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.6261.95 Safari/537.36",
          Referer: "https://www.zhihu.com/",
          Accept: "image/*,*/*;q=0.8",
        },
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }

      const buffer = Buffer.from(await response.arrayBuffer());
      if (!buffer.length) {
        throw new Error("图片内容为空");
      }

      panel.webview.postMessage({
        command: "copyImageData",
        id: typeof id === "string" ? id : "",
        url,
        mime: response.headers.get("content-type") || "image/jpeg",
        base64: buffer.toString("base64"),
      });
    } catch (error) {
      console.error("下载待复制图片失败:", error);
      await vscode.env.clipboard.writeText(url);
      vscode.window.setStatusBarMessage("图片下载失败，已复制图片链接", 3000);
    }
  }

  /** 加下一页 */
  private static async loadMore(
    panel: vscode.WebviewPanel,
    token: string,
    tab: AuthorTab,
  ): Promise<void> {
    const entry = this.getOrCreateEntry(token);
    const page = this.pageOf(entry, tab);

    if (page.isLoading || page.isEnd) {
      return;
    }

    page.isLoading = true;
    try {
      const result = await AuthorApi.fetchList(token, tab, page.offset, PAGE_SIZE);
      page.list = page.list.concat(result.items);
      page.offset = page.list.length;
      page.isEnd = result.isEnd || result.items.length === 0;
      page.totals = result.totals || page.totals;

      panel.webview.postMessage({
        command: "appendItems",
        tab,
        items: result.items.map((item) => toItemPayload(item, tab)),
        isEnd: page.isEnd,
        totals: page.totals,
      });
    } catch (error) {
      const message = error instanceof AuthorApiError ? error.message : "加载失败，点击重试";
      const retryable = !(error instanceof AuthorApiError && error.code === "unauthorized");
      panel.webview.postMessage({ command: "loadFailed", message, retryable });
    } finally {
      page.isLoading = false;
    }
  }

  /** 切换 tab（第一次切过去时才真正拉数据） */
  private static async switchTab(
    panel: vscode.WebviewPanel,
    token: string,
    tab: AuthorTab,
  ): Promise<void> {
    const entry = this.getOrCreateEntry(token);
    const page = this.pageOf(entry, tab);

    if (!page.list.length && !page.isEnd && !page.isLoading) {
      page.isLoading = true;
      try {
        const result = await AuthorApi.fetchList(token, tab, 0, PAGE_SIZE);
        page.list = result.items;
        page.offset = result.items.length;
        page.isEnd = result.isEnd || result.items.length === 0;
        page.totals = result.totals;
      } catch (error) {
        page.isEnd = false;
        const message = error instanceof AuthorApiError ? error.message : "加载失败，点击重试";
        page.isLoading = false;
        panel.webview.postMessage({ command: "loadFailed", message });
        return;
      }
      page.isLoading = false;
    }

    panel.webview.postMessage({
      command: "renderTab",
      tab,
      items: page.list.map((item) => toItemPayload(item, tab)),
      isEnd: page.isEnd,
      totals: page.totals,
    });
  }

  /** 在正文页里打开作者主页里的某一条 */
  private static async openItem(
    token: string,
    tab: AuthorTab,
    index: number,
  ): Promise<void> {
    const entry = Store.Zhihu.author.get(token);
    if (!entry) {
      return;
    }
    const page = this.pageOf(entry, tab);
    const item = page.list[index];
    if (!item) {
      return;
    }

    const linkItem: LinkItem = {
      ...item,
      authorToken: token,
      authorTab: tab,
    };
    await WebviewManager.openWebview(linkItem, "author");
  }

  /** 关注 / 取关 */
  private static async toggleFollow(
    panel: vscode.WebviewPanel,
    token: string,
    following: boolean,
  ): Promise<void> {
    const entry = Store.Zhihu.author.get(token);
    const userToken = entry?.profile?.token || token;

    try {
      if (following) {
        await ZhihuApiService.followUser(userToken);
      } else {
        await ZhihuApiService.unfollowUser(userToken);
      }
      if (entry?.profile) {
        entry.profile.isFollowing = following;
        entry.profile.followerCount = Math.max(
          0,
          entry.profile.followerCount + (following ? 1 : -1),
        );
      }
      panel.webview.postMessage({ command: "setFollow", isFollowing: following });
      if (entry?.profile) {
        panel.webview.postMessage({ command: "setProfile", profile: entry.profile });
      }
    } catch (error) {
      console.error("关注作者失败:", error);
      // 失败就回滚到原来的状态
      panel.webview.postMessage({ command: "setFollow", isFollowing: !following });
    }
  }

  /** 刷新当前 tab 的第一页 */
  private static async refresh(
    panel: vscode.WebviewPanel,
    token: string,
    tab: AuthorTab,
  ): Promise<void> {
    const entry = this.getOrCreateEntry(token);
    const page = this.pageOf(entry, tab);

    try {
      const result = await AuthorApi.fetchList(token, tab, 0, PAGE_SIZE);
      page.list = result.items;
      page.offset = result.items.length;
      page.isEnd = result.isEnd || result.items.length === 0;
      page.totals = result.totals;
      page.isLoading = false;

      panel.webview.postMessage({
        command: "renderTab",
        tab,
        items: page.list.map((item) => toItemPayload(item, tab)),
        isEnd: page.isEnd,
        totals: page.totals,
      });
    } catch (error) {
      page.isLoading = false;
      const message = error instanceof AuthorApiError ? error.message : "刷新失败，点击重试";
      panel.webview.postMessage({ command: "loadFailed", message });
    }
  }

  /** 切到伪装状态 */
  private static applyDisguise(
    panel: vscode.WebviewPanel,
    token: string,
  ): void {
    if (!DisguiseManager.isDisguiseEnabled()) {
      return;
    }

    const webviewId = this.webviewIdOf(token);
    this.disguised.add(webviewId);

    const disguise = DisguiseManager.getDisguiseOrDefault(
      webviewId,
      this.realTitleOf(token),
    );
    panel.title = disguise.title;
    panel.iconPath = disguise.iconPath;
    DisguiseManager.showDisguiseInterface(panel);

    const config = vscode.workspace.getConfiguration("zhihu-fisher");
    if (config.get<boolean>("sidebarDisguiseEnabled", false)) {
      SidebarDisguiseManager.getInstance()
        .onWebViewDisguised()
        .catch((error) => console.error("作者页联动侧边栏伪装失败:", error));
    }
  }

  /** 恢复真实标题和界面 */
  private static restoreAppearance(
    panel: vscode.WebviewPanel,
    token: string,
  ): void {
    const webviewId = this.webviewIdOf(token);
    if (!this.disguised.has(webviewId)) {
      return;
    }
    this.disguised.delete(webviewId);

    panel.title = this.realTitleOf(token);
    panel.iconPath = this.realIconOf(token);
    DisguiseManager.hideDisguiseInterface(panel);
  }

  /** 关闭所有作者面板（扩展停用时清理） */
  public static disposeAll(): void {
    for (const panel of this.panels.values()) {
      try {
        panel.dispose();
      } catch {
        // 忽略已经销毁的面板
      }
    }
    this.panels.clear();
    this.disguised.clear();

    if (this.configWatcher) {
      this.configWatcher.dispose();
      this.configWatcher = null;
    }
  }
}
