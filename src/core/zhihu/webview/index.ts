import { marked } from "marked";
import * as vscode from "vscode";
import * as cheerio from "cheerio";
import { Store } from "../../stores";
import { HtmlRenderer } from "./html";
import * as Puppeteer from "puppeteer";
import { CookieManager } from "../cookie";
import { ZhihuApiService } from "../api/index";
import { PuppeteerManager } from "../puppeteer";
import { CommentsManager } from "./components/comments";
import { DisguiseManager } from "../../utils/disguise-manager";
import { ThemeTokenColors } from "../../utils/theme-token-colors";
import { LinkItem, WebViewItem, AnswerItem } from "../../types";
import { ContentProcessor } from "./components/content-processor";
import { WebViewUtils, CollectionPickerUtils } from "../../utils";
import { RelatedQuestionsManager } from "./components/related-questions";
import { SidebarDisguiseManager } from "../../utils/sidebar-disguise-manager";
import { ZhidaManager } from "../zhida";

export class WebviewManager {
  /** 在vscode编辑器中打开页面（新建一个窗口） */
  static async openWebview(
    item: LinkItem,
    sourceType:
      | "collection"
      | "recommend"
      | "hot"
      | "search"
      | "inner-link"
      | "follow"
      | "thought"
      | "author" = "recommend",
    collectionId?: string,
  ): Promise<void> {
    // 提取基础ID和内容类型
    let baseId = item.id;
    let itemContentType: "article" | "answer" =
      item.type === "article" ? "article" : "answer";
    let answerId: string | undefined;
    let targetUrl = item.url;
    let isSpecificAnswer = false; // 是否是特定回答

    // 检查是否是特定回答（有answerUrl的情况）
    if (item.answerUrl) {
      const extractedAnswerId = WebViewUtils.extractAnswerIdFromUrl(
        item.answerUrl,
      );
      if (extractedAnswerId) {
        answerId = extractedAnswerId;
        isSpecificAnswer = true;

        // 提取问题ID，后续导航到全部回答页面时使用
        const questionId = WebViewUtils.extractQuestionIdFromUrl(
          item.answerUrl,
        );
        if (questionId) {
          // 直接使用特定回答URL，后续在同一Puppeteer页面中点击"查看全部"跳转到问题页面，避免创建额外页面
          targetUrl = item.answerUrl;
          console.log(`特定回答模式，将直接加载回答页面: ${targetUrl}`);
        }
      }
    }

    // 生成唯一的webview ID（包含排序类型信息）
    const webviewId = WebViewUtils.generateUniqueWebViewId(
      baseId,
      sourceType,
      itemContentType,
      answerId,
      collectionId,
      item.sortType, // 传递排序类型
    );

    // 检查是否已经打开了这个特定的内容
    const existingView = Store.webviewMap.get(webviewId);
    if (existingView) {
      // 如果已打开，激活对应的面板
      existingView.webviewPanel.reveal();
      return;
    }

    // 获取短标题
    const shortTitle = this.getShortTitle(item.title);
    const initialAppearance = this.computeTabAppearance(webviewId, shortTitle);

    // 创建并配置WebView面板
    const panel = vscode.window.createWebviewPanel(
      "zhihu-fisher-content-viewer", // 使用固定的panel类型，避免localstorage失效
      initialAppearance.title,
      vscode.ViewColumn.Active, // 修改为在当前编辑组显示
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [
          vscode.Uri.joinPath(Store.context!.extensionUri, "resources"),
        ],
      },
    );

    panel.iconPath = initialAppearance.iconPath;

    // 当面板失去焦点的时候，使用智能伪装系统
    // 具体的伪装逻辑抽成静态方法，供 onDidChangeWindowState
    // （Alt+Tab 切到其他应用时）复用，避免两处重复实现
    panel.onDidChangeViewState((e) => {
      if (e.webviewPanel.active) {
        // 变为 active 且 VSCode 窗口处于聚焦状态时，说明用户只是在 VSCode
        // 内部切换标签页，恢复真实标题/图标和界面，保持原有的"切回后自动
        // 恢复"体验。窗口本身失焦（Alt+Tab 切到其他应用）后重新聚焦不会
        // 触发本事件，因此不会出现切回来的瞬间自动摘除伪装暴露内容的情况
        if (vscode.window.state.focused) {
          WebviewManager.restoreWebviewAppearance(webviewId);
        }
      } else {
        // 失去焦点时使用智能伪装
        WebviewManager.disguiseWebviewAppearance(webviewId);
      }

      // 触发侧边栏伪装状态评估
      console.log("WebView状态变化，已触发相关处理");
    });

    // 获取配置中的每批回答数量
    const config = vscode.workspace.getConfiguration("zhihu-fisher");
    const limitPerBatch = config.get<number>("answersPerBatch", 10);

    const webviewItem: WebViewItem = {
      id: webviewId, // 使用生成的唯一ID
      url: targetUrl, // 使用处理后的目标URL
      webviewPanel: panel,
      sourceType: sourceType, // 保存来源类型
      originalItem: item, // 保存原始链接项数据
      collectionId: collectionId, // 保存收藏夹ID（仅当sourceType为collection时有效）
      article: {
        title: item.title,
        excerpt: item.excerpt,
        answerList: [],
        currentAnswerIndex: 0,
        loadedAnswerCount: 0,
        totalAnswerCount: 0,
        loadComplete: false,
        isLoading: false,
        // 保存目标回答ID，用于在加载过程中进行特殊处理
        targetAnswerId: answerId,
        // 标记是否是特定回答模式
        isSpecificAnswer: isSpecificAnswer,
        // 保存原始特定回答URL
        specificAnswerUrl: item.answerUrl,
      },
      batchConfig: {
        beforeLoadCount: 0,
        afterLoadCount: 0,
        limitPerBatch,
        isLoadingBatch: false,
      },
      isLoading: false,
      isLoaded: false,
    };

    // 将WebView项存储到Store中
    Store.webviewMap.set(webviewId, webviewItem);

    // 在WebView中显示正在加载状态
    // 根据URL判断内容类型
    let loadingContentType: "article" | "question" | "thought" = "question";
    if (targetUrl.includes("zhuanlan.zhihu.com")) {
      loadingContentType = "article";
    } else if (sourceType === "thought" || targetUrl.includes("/pin/")) {
      loadingContentType = "thought";
    }

    panel.webview.html = HtmlRenderer.getLoadingHtml(
      item.title,
      item.excerpt,
      item.imgUrl,
      loadingContentType,
      this.isDisguised(webviewId),
    );

    // 设置消息处理
    this.setupMessageHandling(webviewId);

    // 设置面板关闭处理
    this.setupPanelCloseHandler(webviewId);

    // 设置视图状态变化处理（监听标签页切换）
    this.setupViewStateChangeHandler(webviewId);

    // 触发侧边栏伪装（WebView创建时）
    try {
      const sidebarManager = SidebarDisguiseManager.getInstance();
      await sidebarManager.onWebViewCreated();
    } catch (error) {
      console.error("触发侧边栏伪装失败:", error);
    }

    // 根据内容类型调用不同的爬取方法
    if (item.type === "article") {
      this.crawlingArticleData(webviewId);
    } else if (item.type === "thought") {
      this.crawlingThoughtData(webviewId);
    } else {
      this.crawlingURLData(webviewId);
    }
  }

  /** 当前处于伪装状态的 webviewId 集合。内容加载/标题更新等逻辑需要
   * 据此判断能否直接写入真实标题和内容，避免覆盖伪装界面暴露真实内容 */
  private static disguisedWebviewIds = new Set<string>();

  /** 判断指定WebView当前是否处于伪装状态 */
  public static isDisguised(webviewId: string): boolean {
    return this.disguisedWebviewIds.has(webviewId);
  }

  /** 真实的标题图标（icon.svg）资源路径 */
  private static getRealIconPath(): vscode.Uri {
    return vscode.Uri.joinPath(
      Store.context!.extensionUri,
      "resources",
      "icon.svg",
    );
  }

  /**
   * 计算标签页当前应该显示的标题和图标。
   * 正在阅读（未被自动伪装）时，默认显示真实标题；但如果用户开启了
   * "标签页标题始终伪装"，即使在阅读也继续显示假文件名，不显示真实标题/图标
   * @param webviewId WebView的唯一标识
   * @param realTitle 真实的短标题（已经过 getShortTitle 处理）
   */
  private static computeTabAppearance(
    webviewId: string,
    realTitle: string,
  ): { title: string; iconPath: vscode.Uri } {
    const config = vscode.workspace.getConfiguration("zhihu-fisher");
    const enableDisguise = config.get<boolean>("enableDisguise", false);
    const alwaysDisguiseTabTitle = config.get<boolean>(
      "alwaysDisguiseTabTitle",
      false,
    );

    if (enableDisguise && alwaysDisguiseTabTitle) {
      return DisguiseManager.getDisguiseOrDefault(webviewId, realTitle);
    }

    return { title: realTitle, iconPath: this.getRealIconPath() };
  }

  /**
   * 恢复WebView面板为正常标题和图标，并取消伪装界面
   * 仅由用户手动摘除伪装触发（空格快捷键/工具栏按钮），面板被激活或
   * VSCode窗口重新获得系统焦点时不会自动调用——避免切回来的瞬间自动暴露真实内容
   * @param webviewId WebView的唯一标识
   */
  public static restoreWebviewAppearance(webviewId: string): void {
    const webviewItem = Store.webviewMap.get(webviewId);
    if (!webviewItem) {
      return;
    }

    this.disguisedWebviewIds.delete(webviewId);

    const panel = webviewItem.webviewPanel;
    const realTitle = this.getShortTitle(webviewItem.article.title);
    const appearance = this.computeTabAppearance(webviewId, realTitle);
    panel.title = appearance.title;
    panel.iconPath = appearance.iconPath;

    DisguiseManager.hideDisguiseInterface(panel);
  }

  /**
   * 将WebView面板切换为智能伪装状态（支持配置开关）
   * 由 panel.onDidChangeViewState（面板失去激活状态）和
   * window.onDidChangeWindowState（VSCode窗口切到系统后台，如Alt+Tab切到其他应用）共同触发
   * @param webviewId WebView的唯一标识
   */
  public static disguiseWebviewAppearance(webviewId: string): void {
    const webviewItem = Store.webviewMap.get(webviewId);
    if (!webviewItem) {
      return;
    }

    const config = vscode.workspace.getConfiguration("zhihu-fisher");
    const enableDisguise = config.get<boolean>("enableDisguise", false);
    if (!enableDisguise) {
      return;
    }

    this.disguisedWebviewIds.add(webviewId);

    const panel = webviewItem.webviewPanel;
    const currentTitle = this.getShortTitle(webviewItem.article.title);
    const disguise = DisguiseManager.getDisguiseOrDefault(
      webviewId,
      currentTitle,
    );
    panel.title = disguise.title;
    panel.iconPath = disguise.iconPath;

    DisguiseManager.showDisguiseInterface(panel);

    const enableSideBarDisguise = config.get<boolean>(
      "sidebarDisguiseEnabled",
      false,
    );
    if (enableSideBarDisguise) {
      // 同时触发侧边栏伪装 if 开启了的话
      const sidebarManager = SidebarDisguiseManager.getInstance();
      sidebarManager.onWebViewDisguised().catch((error) => {
        console.error("触发侧边栏联动伪装失败:", error);
      });
    } else {
      console.log("侧边栏伪装功能未启用，未联动侧边栏");
    }
  }

  /** 更新内容显示 */
  private static updateWebview(webviewId: string): void {
    const webviewItem = Store.webviewMap.get(webviewId);
    if (!webviewItem) {
      return;
    }

    // 更新WebView内容。是否处于伪装状态交给 getArticleHtml 内部判断——
    // 内容仍然正常渲染/加载，只是伪装状态下会直接以伪装遮罩可见的样子生成，
    // 不会因为跳过刷新导致内容永远卡在加载中
    webviewItem.webviewPanel.webview.html = HtmlRenderer.getArticleHtml(
      webviewId,
      this.isDisguised(webviewId),
    );
  }

  /**
   * 更新导航信息
   * 通过 postMessage 部分更新DOM，不用 updateWebview 全刷，体验更好
   */
  private static updateNavInfoViaMessage(
    webviewId: string,
    isLoading: boolean = false,
  ): void {
    const webviewItem = Store.webviewMap.get(webviewId);
    if (!webviewItem) {
      return;
    }

    // 发送消息更新导航信息
    webviewItem.webviewPanel.webview.postMessage({
      command: "updateNavInfo",
      loadedCount: webviewItem.article.loadedAnswerCount,
      totalCount: webviewItem.article.totalAnswerCount,
      isLoading: isLoading,
    });
  }

  /** 从URL中爬取数据 */
  private static async crawlingURLData(webviewId: string): Promise<void> {
    const webviewItem = Store.webviewMap.get(webviewId);
    if (!webviewItem) {
      return;
    }

    try {
      // 已经加载过内容并且正在加载中，避免重复请求
      if (webviewItem.isLoading) {
        return;
      }

      // 检查是否是想法URL，如果是，调用想法爬取逻辑
      if (
        webviewItem.url.includes("/pin/") ||
        webviewItem.sourceType === "thought"
      ) {
        console.log("检测到想法URL，调用想法爬取逻辑");
        await this.crawlingThoughtData(webviewId);
        return;
      }

      webviewItem.isLoading = true;

      // 显示状态栏加载提示
      const statusBarItem = vscode.window.createStatusBarItem(
        vscode.StatusBarAlignment.Right,
        100,
      );
      const shortTitle = this.getShortTitle(webviewItem.article.title);

      // 根据是否是特定回答显示不同的加载文本
      if (webviewItem.article.isSpecificAnswer) {
        statusBarItem.text = `$(sync~spin) 加载回答: ${shortTitle}`;
      } else {
        statusBarItem.text = `$(sync~spin) 加载问题: ${shortTitle}`;
      }
      statusBarItem.show();

      // 保存状态栏项目的引用
      Store.statusBarMap.set(webviewId, statusBarItem);

      // 关键步骤！
      // 创建 Puppeteer 页面（特定回答模式下，复用同一页面提取回答 + 加载全部回答）
      const page = await PuppeteerManager.createPage();
      if (!Store.webviewMap.has(webviewId)) {
        if (!page.isClosed()) {
          await page.close().catch(() => undefined);
        }
        webviewItem.isLoading = false;
        this.hideStatusBarItem(webviewId);
        return;
      }
      await PuppeteerManager.setPageInstance(webviewId, page); // 设置页面实例
      if (!Store.webviewMap.has(webviewId)) {
        await PuppeteerManager.closePage(webviewId).catch(() => undefined);
        webviewItem.isLoading = false;
        this.hideStatusBarItem(webviewId);
        return;
      }

      // 前往页面 - 添加更好的错误处理和超时管理
      console.log(`正在导航到页面: ${webviewItem.url}`);
      try {
        await page.goto(webviewItem.url, {
          waitUntil: "domcontentloaded", // 改为domcontentloaded，更快且更可靠
          timeout: 30000, // 减少到30秒超时，避免长时间等待
        });
        console.log("页面DOM加载完成");

        // 立即检测知乎错误页面并禁用重定向（在5秒自动跳转之前）
        const hasErrorPage = await this.checkAndHandleZhihuErrorPage(
          webviewId,
          page,
          "answer",
        );
        if (hasErrorPage) {
          return;
        }

        // 等待网络空闲，但使用更短的超时和容错处理
        try {
          // 意思是等5s或者是等待网络空闲，知乎估计会发起很多请求，导致可能永远都等待不到网络空闲，那么这里就相当于强制等5s，然后再读取网页内容。
          console.time("waitForNetworkIdle");
          await page.waitForNetworkIdle({ timeout: 5000 });
          console.log("页面网络空闲");
        } catch (networkIdleError) {
          // 网络空闲超时不是致命错误，继续处理
          console.log("等待网络空闲超时，但继续处理页面内容");
        } finally {
          console.timeEnd("waitForNetworkIdle");
        }
      } catch (gotoError: any) {
        console.error("页面导航出错:", gotoError.message);

        // 如果是超时错误，尝试检查页面是否至少部分加载
        if (
          gotoError.message.includes("timeout") ||
          gotoError.message.includes("Navigation")
        ) {
          console.log("导航超时，检查页面是否可用...");

          // 检查页面是否至少部分可用
          try {
            const pageTitle = await page.title();
            console.log(`页面标题: ${pageTitle}`);

            // 如果能获取到标题，说明页面至少部分加载了，继续处理
            if (pageTitle) {
              console.log("页面部分可用，继续处理");
            } else {
              throw new Error("页面完全无法访问");
            }
          } catch (titleError) {
            // 页面完全不可用，抛出错误
            throw new Error(`页面导航失败且无法恢复: ${gotoError.message}`);
          }
        } else {
          // 其他类型的错误，直接抛出
          throw gotoError;
        }
      }

      // 如果是特定回答模式，从当前页面提取特定回答内容（复用同一页面，无需额外创建）
      if (
        webviewItem.article.isSpecificAnswer &&
        webviewItem.article.specificAnswerUrl
      ) {
        console.log(
          `特定回答模式，从当前页面提取回答内容: ${webviewItem.article.specificAnswerUrl}`,
        );
        try {
          const answerData = await page.evaluate(() => {
            const answerElement = document.querySelector(
              ".ContentItem.AnswerItem",
            );
            if (!answerElement) {
              return null;
            }

            // 提取回答ID
            let answerId = answerElement.getAttribute("name");
            if (!answerId) {
              const dataZop = answerElement.getAttribute("data-zop");
              if (dataZop) {
                try {
                  const zopData = JSON.parse(dataZop);
                  answerId = zopData.itemId;
                } catch (e) {
                  console.error("解析data-zop失败:", e);
                }
              }
            }

            // 提取作者信息
            const authorElement = answerElement.querySelector(".AuthorInfo");
            const authorName =
              authorElement
                ?.querySelector("meta[itemprop='name']")
                ?.getAttribute("content") || "匿名用户";
            const authorAvatar =
              authorElement
                ?.querySelector("meta[itemprop='image']")
                ?.getAttribute("content") || "";
            const authorUrl =
              authorElement
                ?.querySelector("meta[itemprop='url']")
                ?.getAttribute("content") || "";
            const authorSignatureElement = authorElement?.querySelector(
              ".AuthorInfo-badgeText",
            );
            const authorHeadline = authorSignatureElement
              ? authorSignatureElement.textContent?.trim() || ""
              : "";

            // 作者的关注数量
            const authorFollowerElement = document.querySelector(
              "meta[itemprop='zhihu:followerCount']",
            );
            let authorFollowerCount = 0;
            if (authorFollowerElement) {
              const followerText =
                authorFollowerElement.getAttribute("content") || "0";
              authorFollowerCount =
                parseInt(followerText.replace(/,/g, "")) || 0;
            }

            // 盐选付费内容的标识，兼容免费用户和付费会员两种DOM结构
            // 免费用户：.KfeCollection-AnswerTopCard-Container
            // 付费会员：.KfeCollection-AnswerTopCard-newContainer
            const isPaidAnswer =
              document.querySelector(
                ".KfeCollection-AnswerTopCard-Container, .KfeCollection-AnswerTopCard-newContainer, .KfeCollection-PaidAnswerFooter",
              ) !== null;

            // 提取回答内容
            const contentElement = answerElement.querySelector(
              ".RichContent .RichContent-inner",
            );

            // 提取回答内容
            const content = isPaidAnswer
              ? '<span class="zhihu-fisher-content-is-paid-needed"></span>' +
                contentElement?.innerHTML
              : contentElement?.innerHTML || "";

            // 提取点赞数（支持"赞同 1 万"等中文单位）
            const voteElement = answerElement.querySelector(".VoteButton");
            let voteCount = 0;
            if (voteElement) {
              const voteText = voteElement.textContent || "";
              const match = voteText.match(/赞同\s*([\d,]+(?:\.\d+)?)\s*(万?)/);
              if (match) {
                voteCount = parseFloat(match[1].replace(/,/g, ""));
                if (match[2] === "万") {
                  voteCount = Math.round(voteCount * 10000);
                }
              }
            }

            // 检测用户的投票状态
            let voteStatus: "up" | "down" | "neutral" = "neutral";
            const contentItemActions = answerElement.querySelector(
              ".ContentItem-actions",
            );
            if (contentItemActions) {
              const upVoteButton = contentItemActions.querySelector(
                ".VoteButton.is-active:not(.VoteButton--down)",
              );
              const downVoteButton = contentItemActions.querySelector(
                ".VoteButton--down.is-active",
              );
              if (upVoteButton) {
                voteStatus = "up";
              } else if (downVoteButton) {
                voteStatus = "down";
              }
            }

            // 提取评论数
            const commentElement = answerElement.querySelector(
              ".ContentItem-action",
            );
            let commentCount = 0;
            if (commentElement) {
              const commentText = commentElement.textContent || "";
              const match = commentText.match(/(\d+)\s*条评论/);
              if (match) {
                commentCount = parseInt(match[1]) || 0;
              }
            }

            // 提取发布时间
            const timeElement = answerElement.querySelector(
              ".ContentItem-time a",
            );
            const publishTime =
              timeElement?.getAttribute("data-tooltip") ||
              timeElement?.textContent ||
              "";

            return {
              id: answerId,
              authorName,
              authorAvatar,
              authorUrl,
              authorHeadline,
              authorFollowerCount,
              content,
              voteCount,
              commentCount,
              publishTime,
              url: window.location.href,
              voteStatus,
            };
          });

          // 检查webview是否在加载过程中被切换/关闭
          if (!webviewItem.isLoading || !Store.webviewMap.has(webviewId)) {
            console.log("WebView在加载特定回答时被关闭，取消继续加载");
            return;
          }

          if (answerData && answerData.id) {
            // 将提取的回答转换为标准AnswerItem格式并放在第一位
            const preloadedAnswerItem: AnswerItem = {
              id: answerData.id,
              url: answerData.url,
              author: {
                id: answerData.authorUrl?.split("/").pop() || "",
                name: answerData.authorName,
                url: answerData.authorUrl,
                signature: answerData.authorHeadline || "",
                avatar: answerData.authorAvatar,
                followersCount: answerData.authorFollowerCount || 0,
              },
              likeCount: answerData.voteCount || 0,
              commentCount: answerData.commentCount || 0,
              voteStatus: answerData.voteStatus || "neutral",
              publishTime: answerData.publishTime,
              updateTime: answerData.publishTime,
              content: marked.parse(answerData.content) as string,
              commentList: [],
              commentStatus: "collapsed",
              commentPaging: {
                current: 0,
                limit: 20,
                is_end: false,
                is_start: true,
                next: null,
                previous: null,
                totals: 0,
                loadedTotals: 0,
              },
            };

            // 将提取的回答放在第一位
            webviewItem.article.answerList.push(preloadedAnswerItem);
            webviewItem.article.loadedAnswerCount = 1;
            webviewItem.article.totalAnswerCount = 1;

            // 更新WebView显示特定回答
            this.updateWebview(webviewId);

            webviewItem.isLoaded = true; // 标记为已加载
            console.log(`成功提取特定回答: ${answerData.id}`);
          } else {
            // 如果没有获取到内容，显示错误页面
            console.error("特定回答内容为空");

            // 隐藏状态栏加载提示
            this.hideStatusBarItem(webviewId);

            // 显示错误页面
            const errorTitle = "特定回答不存在";
            const errorDescription = "无法找到指定的回答内容";
            const errorReasons = [
              "该回答可能已被作者删除",
              "该回答可能已被知乎管理员删除",
              "回答URL可能不正确",
              "该回答可能仅对部分用户可见",
              "网络问题导致无法获取内容",
            ];

            webviewItem.webviewPanel.webview.html = HtmlRenderer.getErrorHtml(
              errorTitle,
              errorDescription,
              webviewItem.article.specificAnswerUrl || webviewItem.url,
              errorReasons,
            );

            webviewItem.isLoading = false;
            webviewItem.isLoaded = true;
            return;
          }
        } catch (error) {
          console.error("提取特定回答失败:", error);

          // 隐藏状态栏加载提示
          this.hideStatusBarItem(webviewId);

          // 显示错误页面
          const errorTitle = "特定回答加载失败";
          const errorDescription = "无法获取指定的回答内容";
          const errorReasons = [
            "该回答可能已被删除或隐藏",
            "回答URL格式不正确",
            "网络连接问题导致内容加载失败",
            "知乎反爬机制阻止了内容获取",
            "Cookie可能已过期，需要重新登录",
          ];

          webviewItem.webviewPanel.webview.html = HtmlRenderer.getErrorHtml(
            errorTitle,
            errorDescription,
            webviewItem.article.specificAnswerUrl || webviewItem.url,
            errorReasons,
          );

          webviewItem.isLoading = false;
          return;
        }

        // 检查webview是否在加载特定回答后被切换/关闭，避免继续导航到问题页面
        if (!webviewItem.isLoading || !Store.webviewMap.has(webviewId)) {
          console.log("WebView在加载特定回答后被关闭，跳过问题页面加载");
          return;
        }

        // 复用当前Puppeteer页面，导航到问题的全部回答页面（不创建额外页面）
        const questionId = WebViewUtils.extractQuestionIdFromUrl(
          webviewItem.article.specificAnswerUrl!,
        );
        const questionUrl = questionId
          ? WebViewUtils.buildQuestionAllAnswersUrl(questionId)
          : webviewItem.article.specificAnswerUrl!;

        console.log(`特定回答模式，导航到全部回答页面: ${questionUrl}`);
        try {
          await page.goto(questionUrl, {
            waitUntil: "domcontentloaded",
            timeout: 30000,
          });
          console.log("问题页面DOM加载完成");
          // 等待网络空闲
          try {
            await page.waitForNetworkIdle({ timeout: 5000 });
            console.log("问题页面网络空闲");
          } catch (_) {
            console.log("问题页等待网络空闲超时，继续处理");
          }
        } catch (gotoError: any) {
          console.error("导航到问题页面失败:", gotoError.message);
          // 不中断，继续使用已有的特定回答内容
        }
      }

      // 到这一步，页面加载完成，开始处理内容
      console.log("页面加载完成，开始读取页面...");
      webviewItem.isLoading = false;

      // 先从页面里取一次真实标题，让标签页尽早从「知乎问题 xxxx」变成真实标题，
      // 不用等到回答解析完才更新
      if (webviewItem.sourceType === "inner-link") {
        const realTitle = await this.extractQuestionTitle(page);
        if (realTitle && realTitle !== webviewItem.article.title) {
          console.log(
            `更新页面标题: ${webviewItem.article.title} -> ${realTitle}`,
          );
          webviewItem.article.title = realTitle;
        }
      }

      if (webviewItem.webviewPanel.active && !this.isDisguised(webviewId)) {
        const appearance = this.computeTabAppearance(
          webviewId,
          this.getShortTitle(webviewItem.article.title),
        );
        webviewItem.webviewPanel.title = appearance.title; // 更新面板标题
      }

      const isCookieExpired =
        await CookieManager.checkIfPageHasLoginElement(page);
      if (isCookieExpired) {
        console.log("Cookie过期，请重新登录！");
        webviewItem.webviewPanel.webview.html =
          HtmlRenderer.getCookieExpiredHtml();
        return;
      }

      // 隐藏状态栏加载提示
      this.hideStatusBarItem(webviewId);

      // 处理问题详情内容（检查并点击"显示全部"按钮）
      try {
        console.log("开始处理问题详情...");
        await this.parseQuestionDetail(webviewId, page);
      } catch (error) {
        console.error("解析问题详情失败:", error);
      }

      // 检测是否支持时间排序（检查排序选项按钮数量）
      const supportTimeSort = await page.evaluate(async () => {
        // 先尝试点击排序按钮展开菜单
        const toggleButton = document.querySelector(
          "button.Select-button",
        ) as HTMLButtonElement;
        if (toggleButton) {
          toggleButton.click();
          // 等待一下让菜单显示出来，其实不等也可以，不过还是等一下哈哈
          await new Promise((resolve) => setTimeout(resolve, 100));
        }

        const sortButtons = document.querySelectorAll(
          ".Select-list.Answers-select .Select-option",
        );
        // 如果有2个或更多排序选项，说明支持时间排序
        return sortButtons.length >= 2;
      });
      webviewItem.article.supportTimeSort = supportTimeSort;
      console.log(`该问题是否支持时间排序: ${supportTimeSort}`);

      // 全部回答的总数量
      const totalAnswerCount = await page.evaluate(() => {
        const answerElements = document.querySelector(
          ".List-header .List-headerText span",
        );
        // 2,437 个回答， 需要去掉逗号、空格和汉字
        const count = answerElements?.textContent?.replace(/[^\d]/g, "");
        return parseInt(count || "0", 10);
      });
      webviewItem.article.totalAnswerCount = totalAnswerCount;
      console.log(`总回答数量: ${totalAnswerCount}`);

      // 初始化批次加载参数
      webviewItem.batchConfig.beforeLoadCount =
        webviewItem.batchConfig.afterLoadCount =
          webviewItem.article.answerList.length;

      // 解析页面中的全部回答
      await this.parseAllAnswers(webviewId, page);

      // 检查是否爬取到了任何回答
      const webviewItemAfterParsing = Store.webviewMap.get(webviewId);
      if (
        webviewItemAfterParsing &&
        webviewItemAfterParsing.article.answerList.length === 0
      ) {
        console.log("未爬取到任何回答，显示错误页面");

        // 隐藏状态栏加载提示
        this.hideStatusBarItem(webviewId);

        // 显示错误页面
        const errorTitle = "未找到任何回答";
        const errorDescription = "该问题下没有可显示的回答内容";
        const errorReasons = [
          "该问题可能已被知乎删除或隐藏",
          "该问题可能没有任何回答",
          "网络连接问题导致内容加载失败",
          "知乎反爬机制阻止了内容获取",
          "Cookie可能已过期，需要重新登录",
        ];

        webviewItemAfterParsing.webviewPanel.webview.html =
          HtmlRenderer.getErrorHtml(
            errorTitle,
            errorDescription,
            webviewItemAfterParsing.url,
            errorReasons,
          );

        webviewItemAfterParsing.isLoading = false;
        return;
      }

      // 解析相关问题
      try {
        console.log("开始解析相关问题...");
        await RelatedQuestionsManager.parseRelatedQuestions(webviewId, page);
      } catch (error) {
        console.error("解析相关问题失败:", error);
      }

      if (!webviewItem.isLoaded) {
        this.updateWebview(webviewId); // 更新WebView内容
        webviewItem.isLoaded = true;
      } else {
        this.updateNavInfoViaMessage(webviewId, true); // 通过消息更新导航信息
      }

      await this.loadMoreAnswers(webviewId, page); // 加载更多回答
    } catch (error) {
      const webviewItem = Store.webviewMap.get(webviewId);
      if (webviewItem) {
        webviewItem.isLoading = false;
      }

      // 隐藏状态栏加载提示，即使出错也应该隐藏
      this.hideStatusBarItem(webviewId);

      console.error("加载内容时出错:", error);
      throw new Error("加载内容时出错:" + error);
    }
  }

  /**
   * 检测知乎错误页面并禁用自动重定向
   * @param webviewId - WebView的ID
   * @param page - Puppeteer的Page实例
   * @param contentType - 内容类型（'question'、'answer' 或 'article'）
   * @returns 如果检测到错误页面返回 true，否则返回 false
   */
  private static async checkAndHandleZhihuErrorPage(
    webviewId: string,
    page: Puppeteer.Page,
    contentType: "question" | "answer" | "article" = "question",
  ): Promise<boolean> {
    const webviewItem = Store.webviewMap.get(webviewId);
    if (!webviewItem) {
      return false;
    }

    // 检测错误页面并禁用重定向
    const isErrorPage = await page.evaluate(() => {
      // 检测错误页面标题
      const errorTitle = document.querySelector("h1.ErrorPage-title");
      const hasErrorPage =
        errorTitle?.textContent?.includes("你似乎来到了没有知识存在的荒原") ||
        false;

      if (hasErrorPage) {
        // 禁用所有定时器，阻止自动重定向
        const highestTimeoutId = Number(setTimeout(() => {}, 0));
        for (let i = 0; i < highestTimeoutId; i++) {
          clearTimeout(i);
        }

        // 禁用所有间隔器
        const highestIntervalId = Number(setInterval(() => {}, 9999));
        for (let i = 0; i < highestIntervalId; i++) {
          clearInterval(i);
        }

        console.log("检测到错误页面，已禁用自动重定向");
      }

      return hasErrorPage;
    });

    // 如果检测到错误页面，显示错误提示
    if (isErrorPage) {
      const contentTypeText = contentType === "article" ? "文章" : "问题或回答";
      console.log(
        `检测到知乎错误页面（${contentTypeText}已被删除），在重定向前拦截`,
      );

      // 隐藏状态栏加载提示
      this.hideStatusBarItem(webviewId);

      const errorTitle = "页面失效";
      const errorDescription = `该${contentTypeText}已被删除或不存在`;
      const errorReasons = [
        `该${contentTypeText}可能已被作者删除`,
        `该${contentTypeText}可能已被知乎管理员删除`,
        `该${contentTypeText}可能违反了知乎社区规范`,
        `该${contentTypeText}的URL可能不正确`,
      ];

      webviewItem.webviewPanel.webview.html = HtmlRenderer.getErrorHtml(
        errorTitle,
        errorDescription,
        webviewItem.url,
        errorReasons,
      );

      webviewItem.isLoading = false;
      webviewItem.isLoaded = true;
      return true;
    }

    return false;
  }

  /** 隐藏状态栏项目 */
  private static hideStatusBarItem(webviewId: string): void {
    const statusBarItem = Store.statusBarMap.get(webviewId);
    if (statusBarItem) {
      statusBarItem.hide();
      statusBarItem.dispose();
      Store.statusBarMap.delete(webviewId);
    }
  }

  /** 从文章URL中爬取数据 */
  private static async crawlingArticleData(webviewId: string): Promise<void> {
    const webviewItem = Store.webviewMap.get(webviewId);
    if (!webviewItem) {
      return;
    }

    try {
      // 已经加载过内容并且正在加载中，避免重复请求
      if (webviewItem.isLoading) {
        return;
      }

      webviewItem.isLoading = true;

      // 显示状态栏加载提示
      const statusBarItem = vscode.window.createStatusBarItem(
        vscode.StatusBarAlignment.Right,
        100,
      );
      const shortTitle = this.getShortTitle(webviewItem.article.title);
      statusBarItem.text = `$(sync~spin) 加载文章: ${shortTitle}`;
      statusBarItem.show();

      // 保存状态栏项目的引用
      Store.statusBarMap.set(webviewId, statusBarItem);

      // 使用 Puppeteer 来获取文章内容
      const page = await PuppeteerManager.createPage();
      if (!Store.webviewMap.has(webviewId)) {
        if (!page.isClosed()) {
          await page.close().catch(() => undefined);
        }
        webviewItem.isLoading = false;
        this.hideStatusBarItem(webviewId);
        return;
      }
      await PuppeteerManager.setPageInstance(webviewId, page);
      if (!Store.webviewMap.has(webviewId)) {
        await PuppeteerManager.closePage(webviewId).catch(() => undefined);
        webviewItem.isLoading = false;
        this.hideStatusBarItem(webviewId);
        return;
      }

      // 前往文章页面
      await page.goto(webviewItem.url, {
        waitUntil: "domcontentloaded",
        timeout: 60000,
      });

      console.log("文章页面加载完成，开始读取页面...");

      // 立即检测知乎错误页面并禁用重定向（在5秒自动跳转之前）
      const hasErrorPage = await this.checkAndHandleZhihuErrorPage(
        webviewId,
        page,
        "article",
      );
      if (hasErrorPage) {
        return;
      }

      // 等待网络空闲，但使用更短的超时和容错处理
      try {
        // 意思是等5s或者是等待网络空闲，知乎估计会发起很多请求，导致可能永远都等待不到网络空闲，那么这里就相当于强制等5s，然后再读取网页内容。
        console.time("waitForNetworkIdle");
        await page.waitForNetworkIdle({ timeout: 5000 });
        console.log("页面网络空闲");
      } catch (networkIdleError) {
        // 网络空闲超时不是致命错误，继续处理
        console.log("等待网络空闲超时，但继续处理页面内容");
      } finally {
        console.timeEnd("waitForNetworkIdle");
      }

      webviewItem.isLoading = false;
      if (!this.isDisguised(webviewId)) {
        webviewItem.webviewPanel.title = this.computeTabAppearance(
          webviewId,
          shortTitle,
        ).title;
      }

      const isCookieExpired =
        await CookieManager.checkIfPageHasLoginElement(page);
      if (isCookieExpired) {
        console.log("Cookie过期，请重新登录！");
        webviewItem.webviewPanel.webview.html =
          HtmlRenderer.getCookieExpiredHtml();
        return;
      }

      // 解析文章内容
      await this.parseArticleContent(webviewId, page);

      // 对于文章，我们可以直接显示内容，不需要分批加载
      webviewItem.article.loadComplete = true;
      webviewItem.isLoaded = true;

      // 更新 webview 内容
      this.updateWebview(webviewId);
    } catch (error) {
      const webviewItem = Store.webviewMap.get(webviewId);
      if (webviewItem) {
        webviewItem.isLoading = false;
      }

      console.error("加载文章内容时出错:", error);
      throw new Error("加载文章内容时出错:" + error);
    } finally {
      // 隐藏状态栏加载提示
      this.hideStatusBarItem(webviewId);
    }
  }

  /** 解析文章内容 */
  private static async parseArticleContent(
    webviewId: string,
    page: Puppeteer.Page,
  ): Promise<void> {
    const webviewItem = Store.webviewMap.get(webviewId);
    if (!webviewItem) {
      return;
    }

    try {
      // 对于inner-link类型，首先提取页面真实标题
      if (webviewItem.sourceType === "inner-link") {
        try {
          const realTitle = await page.evaluate(() => {
            // 专栏文章标题
            const articleTitleElement = document.querySelector("h1.Post-Title");
            if (articleTitleElement) {
              return articleTitleElement.textContent?.trim() || "";
            }
            return "";
          });

          if (realTitle && realTitle !== webviewItem.article.title) {
            console.log(
              `更新专栏文章标题: ${webviewItem.article.title} -> ${realTitle}`,
            );
            webviewItem.article.title = realTitle;
            if (!this.isDisguised(webviewId)) {
              webviewItem.webviewPanel.title = this.computeTabAppearance(
                webviewId,
                this.getShortTitle(realTitle),
              ).title;
            }
            this.updateWebview(webviewId); // 更新WebView内容（伪装状态下会自动跳过）
          }
        } catch (error) {
          console.error("提取专栏文章标题失败:", error);
        }
      }

      const articleData = await page.evaluate(() => {
        // 获取文章主体内容
        const contentElement = document.querySelector(
          ".Post-RichTextContainer .RichText",
        );
        const content = contentElement
          ? contentElement.innerHTML
          : "无法获取文章内容";

        // 获取作者信息
        const authorElement = document.querySelector(".AuthorInfo-name a");

        // 作者名称
        const authorName = authorElement
          ? authorElement.textContent?.trim() || "未知作者"
          : "未知作者";

        // 作者主页链接
        const authorUrl = authorElement
          ? (authorElement as HTMLAnchorElement).href
          : "";

        // 作者头像
        const authorAvatar = document.querySelector(".AuthorInfo-avatar");
        const authorAvatarUrl = authorAvatar
          ? (authorAvatar as HTMLImageElement).src
          : "";

        // 作者签名（简介）
        const authorSignature = document.querySelector(".AuthorInfo-badgeText");
        const authorHeadline = authorSignature
          ? authorSignature.textContent?.trim() || ""
          : "";

        // 检测是否已关注该作者（解析关注按钮）
        let isFollowing = false;
        const followButton = document.querySelector(
          ".AuthorInfo button.FollowButton",
        );
        if (followButton) {
          // 如果按钮文字包含"已关注"，说明已经关注了
          const buttonText = followButton.textContent?.trim() || "";
          isFollowing = buttonText.includes("已关注");
          console.log(
            `作者的关注状态: ${
              isFollowing ? "已关注" : "未关注"
            } (按钮文字: "${buttonText}")`,
          );
        }

        // 作者粉丝数 .NumberBoard-item[data-za-detail-view-element_name='Follower'] .NumberBoard-itemValue
        const authorFollowerElement = document.querySelector(
          ".NumberBoard-item[data-za-detail-view-element_name='Follower'] .NumberBoard-itemValue",
        );
        let authorFollowerCount = 0;
        if (authorFollowerElement) {
          const followerText =
            authorFollowerElement.getAttribute("title") || "0";
          authorFollowerCount = parseInt(followerText) || 0;
        }

        // 获取发布时间
        const timeElement = document.querySelector(".ContentItem-time");
        const publishTime = timeElement
          ? timeElement.textContent?.trim() || ""
          : "";

        // 获取点赞数（支持"赞同 1 万"等中文单位）
        const likeElement = document.querySelector(".VoteButton");
        const likeText = likeElement
          ? likeElement.getAttribute("aria-label") || "0"
          : "0";
        const likeMatch = likeText.match(/赞同\s*([\d,]+(?:\.\d+)?)\s*(万?)/);
        let likeCount = 0;
        if (likeMatch) {
          likeCount = parseFloat(likeMatch[1].replace(/,/g, ""));
          if (likeMatch[2] === "万") {
            likeCount = Math.round(likeCount * 10000);
          }
        }

        // 获取投票状态
        let voteStatus: 1 | -1 | 0 = 0; // 默认为中立

        // 先检查所有投票相关的按钮
        const allVoteButtons = document.querySelectorAll(
          "[class*='VoteButton']",
        );
        console.log(`文章找到 ${allVoteButtons.length} 个投票按钮`);

        // 更精确地查找赞同按钮：VoteButton + is-active，但不包含 VoteButton--down
        const upVoteButton = document.querySelector(
          ".VoteButton.is-active:not(.VoteButton--down)",
        );
        // 查找不赞同按钮：VoteButton--down + is-active
        const downVoteButton = document.querySelector(
          ".VoteButton--down.is-active",
        );

        // 输出调试信息
        if (allVoteButtons.length > 0) {
          allVoteButtons.forEach((btn, index) => {
            console.log(`文章按钮${index}: class="${btn.className}"`);
          });
        }

        if (upVoteButton) {
          voteStatus = 1; // 已赞同
          console.log("文章检测到赞同状态");
        } else if (downVoteButton) {
          voteStatus = -1; // 已不赞同
          console.log("文章检测到不赞同状态");
        } else {
          console.log("文章检测到中立状态");
        }

        // 获取评论数
        const commentElement = document.querySelector(
          ".BottomActions-CommentBtn",
        );
        const commentText = commentElement
          ? commentElement.textContent?.trim() || "0"
          : "0";
        const commentCount = parseInt(
          commentText.replace(/[^\d]/g, "") || "0",
          10,
        );

        return {
          content,
          author: {
            url: authorUrl,
            name: authorName,
            avatar: authorAvatarUrl,
            signature: authorHeadline,
            authorFollowerCount,
            isFollowing, // 添加关注状态
          },
          publishTime,
          likeCount,
          commentCount,
          voteStatus,
        };
      });

      // 从webviewId中提取纯数字的文章ID用于API调用
      let articleId = webviewId;
      if (webviewId.includes("article-")) {
        const parts = webviewId.split("-");
        articleId = parts[parts.length - 1];
      }

      // 创建一个虚拟的 AnswerItem 来存储文章内容
      const articleAnswer: AnswerItem = {
        id: articleId, // 使用纯数字ID，方便评论API使用
        url: webviewItem.url,
        author: {
          id: "article-author",
          url: articleData.author.url,
          name: articleData.author.name,
          avatar: articleData.author.avatar,
          signature: articleData.author.signature,
          followersCount: articleData.author.authorFollowerCount,
          isFollowing: articleData.author.isFollowing, // 添加关注状态
        },
        likeCount: articleData.likeCount,
        commentCount: articleData.commentCount,
        commentList: [],
        commentStatus: "collapsed",
        commentPaging: {
          is_end: true,
          is_start: true,
          next: null,
          previous: null,
          totals: articleData.commentCount,
          loadedTotals: 0,
          current: 1,
          limit: 20,
        },
        publishTime: articleData.publishTime,
        updateTime: articleData.publishTime,
        content: articleData.content,
      };

      // 将文章内容作为单个"回答"存储
      webviewItem.article.answerList = [articleAnswer];
      webviewItem.article.loadedAnswerCount = 1;
      webviewItem.article.totalAnswerCount = 1;
      webviewItem.article.currentAnswerIndex = 0;

      // 保存文章的投票状态
      webviewItem.article.voteStatus = articleData.voteStatus;
      webviewItem.article.likeCount = articleData.likeCount;

      console.log("文章内容解析完成");
    } catch (error) {
      console.error("解析文章内容时出错:", error);
      throw error;
    }
  }

  /**
   * 将时间字符串转换为相对时间格式
   * @param timeStr 时间字符串，格式如 "2026-04-23 11:01" 或 "发布于 2026-04-23 11:01"
   * @returns 相对时间字符串，如 "刚刚"、"5分钟前"、"2小时前"、"3天前"、"2026-04-23"
   */
  private static formatRelativeTime(timeStr: string): string {
    try {
      // 移除"发布于"前缀
      const cleanTimeStr = timeStr.replace(/^发布于\s*/, "").trim();

      // 解析时间字符串
      const publishDate = new Date(cleanTimeStr);

      // 检查日期是否有效
      if (isNaN(publishDate.getTime())) {
        console.warn("无法解析时间字符串:", timeStr);
        return cleanTimeStr;
      }

      // 计算时间差（毫秒）
      const now = new Date();
      const diffMs = now.getTime() - publishDate.getTime();
      const diffSeconds = Math.floor(diffMs / 1000);
      const diffMinutes = Math.floor(diffSeconds / 60);
      const diffHours = Math.floor(diffMinutes / 60);
      const diffDays = Math.floor(diffHours / 24);

      // 根据时间差返回相对时间
      if (diffSeconds < 60) {
        return "刚刚";
      } else if (diffMinutes < 60) {
        return `${diffMinutes}分钟前`;
      } else if (diffHours < 24) {
        return `${diffHours}小时前`;
      } else if (diffDays < 7) {
        return `${diffDays}天前`;
      } else {
        // 超过7天，显示具体日期（不显示时间）
        const year = publishDate.getFullYear();
        const month = String(publishDate.getMonth() + 1).padStart(2, "0");
        const day = String(publishDate.getDate()).padStart(2, "0");

        // 如果是今年，不显示年份
        const currentYear = now.getFullYear();
        if (year === currentYear) {
          return `${month}-${day}`;
        } else {
          return `${year}-${month}-${day}`;
        }
      }
    } catch (error) {
      console.error("格式化相对时间失败:", error);
      return timeStr;
    }
  }

  /** 从想法URL中爬取数据 */
  private static async crawlingThoughtData(webviewId: string): Promise<void> {
    const webviewItem = Store.webviewMap.get(webviewId);
    if (!webviewItem) {
      return;
    }

    try {
      // 已经加载过内容并且正在加载中，避免重复请求
      if (webviewItem.isLoading) {
        return;
      }

      webviewItem.isLoading = true;

      // 显示状态栏加载提示
      const statusBarItem = vscode.window.createStatusBarItem(
        vscode.StatusBarAlignment.Right,
        100,
      );
      const shortTitle = this.getShortTitle(webviewItem.article.title);
      statusBarItem.text = `$(sync~spin) 加载想法: ${shortTitle}`;
      statusBarItem.show();

      // 保存状态栏项目的引用
      Store.statusBarMap.set(webviewId, statusBarItem);

      // 使用 Puppeteer 来获取想法内容
      const page = await PuppeteerManager.createPage();
      if (!Store.webviewMap.has(webviewId)) {
        if (!page.isClosed()) {
          await page.close().catch(() => undefined);
        }
        webviewItem.isLoading = false;
        this.hideStatusBarItem(webviewId);
        return;
      }
      await PuppeteerManager.setPageInstance(webviewId, page);
      if (!Store.webviewMap.has(webviewId)) {
        await PuppeteerManager.closePage(webviewId).catch(() => undefined);
        webviewItem.isLoading = false;
        this.hideStatusBarItem(webviewId);
        return;
      }

      // 前往想法页面
      await page.goto(webviewItem.url, {
        waitUntil: "domcontentloaded",
        timeout: 60000,
      });

      console.log("想法页面加载完成，开始读取页面...");

      // 立即检测知乎错误页面并禁用重定向（在5秒自动跳转之前）
      const hasErrorPage = await this.checkAndHandleZhihuErrorPage(
        webviewId,
        page,
        "article", // 想法页面使用与文章相同的错误检测
      );
      if (hasErrorPage) {
        return;
      }

      // 等待网络空闲，但使用更短的超时和容错处理
      try {
        console.time("waitForNetworkIdle");
        await page.waitForNetworkIdle({ timeout: 5000 });
        console.log("页面网络空闲");
      } catch (networkIdleError) {
        // 网络空闲超时不是致命错误，继续处理
        console.log("等待网络空闲超时，但继续处理页面内容");
      } finally {
        console.timeEnd("waitForNetworkIdle");
      }

      webviewItem.isLoading = false;
      if (!this.isDisguised(webviewId)) {
        webviewItem.webviewPanel.title = this.computeTabAppearance(
          webviewId,
          shortTitle,
        ).title;
      }

      const isCookieExpired =
        await CookieManager.checkIfPageHasLoginElement(page);
      if (isCookieExpired) {
        console.log("Cookie过期，请重新登录！");
        webviewItem.webviewPanel.webview.html =
          HtmlRenderer.getCookieExpiredHtml();
        return;
      }

      // 解析想法内容
      await this.parseThoughtContent(webviewId, page);

      // 对于想法，我们可以直接显示内容，不需要分批加载
      webviewItem.article.loadComplete = true;
      webviewItem.isLoaded = true;

      // 更新 webview 内容
      this.updateWebview(webviewId);
    } catch (error) {
      const webviewItem = Store.webviewMap.get(webviewId);
      if (webviewItem) {
        webviewItem.isLoading = false;
      }

      console.error("加载想法内容时出错:", error);
      throw new Error("加载想法内容时出错:" + error);
    } finally {
      // 隐藏状态栏加载提示
      this.hideStatusBarItem(webviewId);
    }
  }

  /** 解析想法内容 */
  private static async parseThoughtContent(
    webviewId: string,
    page: Puppeteer.Page,
  ): Promise<void> {
    const webviewItem = Store.webviewMap.get(webviewId);
    if (!webviewItem) {
      return;
    }

    try {
      // 从URL中提取pinId
      const pinId =
        webviewItem.url.split("/pin/")[1] ||
        webviewItem.originalItem.thoughtInfo?.pinId;
      if (!pinId) {
        throw new Error("无法从URL中提取想法ID");
      }

      console.log(`开始解析想法内容，pinId: ${pinId}`);

      const thoughtData = await page.evaluate(() => {
        // 获取想法主体内容
        const contentElement = document.querySelector(
          ".RichText.ztext.CopyrightRichText-richText",
        );
        let content = contentElement
          ? contentElement.innerHTML
          : "无法获取想法内容";

        // 获取想法中的额外内容（如图片）
        const remainContentElement = document.querySelector(
          ".RichText.ztext.PinItem-remainContentRichText",
        );
        if (remainContentElement) {
          // 提取图片列表
          const imageElements = remainContentElement.querySelectorAll(
            "img[data-thumbnail-image]",
          );
          if (imageElements.length > 0) {
            let imagesHtml = '<div class="thought-images-container">';
            imageElements.forEach((img) => {
              const imgElement = img as HTMLImageElement;
              const src =
                imgElement.getAttribute("data-actualsrc") || imgElement.src;
              const originalSrc =
                imgElement.getAttribute("data-original") || src;
              const width = imgElement.getAttribute("data-rawwidth") || "800";
              const height = imgElement.getAttribute("data-rawheight") || "600";

              imagesHtml += `<div class="thought-image-item">
                <img src="${src}"
                  data-original="${originalSrc}"
                  data-rawwidth="${width}"
                  data-rawheight="${height}"
                  alt="想法图片"
                  class="thought-image"
                  loading="lazy" />
              </div>`;
            });
            imagesHtml += "</div>";
            content = content + imagesHtml;
            console.log(`已添加 ${imageElements.length} 张图片到想法内容中`);
          }
        }

        // 提取链接卡片信息（如果有）- LinkCard 在 .css-uu354a 容器中，不在 remainContentElement 内
        let linkCardData: {
          url: string;
          title: string;
          desc: string;
          imageSrc: string;
        } | null = null;

        const linkCardContainer = document.querySelector(".css-uu354a");
        if (linkCardContainer) {
          const linkCardElement =
            linkCardContainer.querySelector(".LinkCard.new");
          if (linkCardElement) {
            const cardUrl = (linkCardElement as HTMLAnchorElement).href || "";
            const cardTitle =
              linkCardElement
                .querySelector(".LinkCard-title")
                ?.textContent?.trim() || "";
            const cardDesc =
              linkCardElement
                .querySelector(".LinkCard-desc")
                ?.textContent?.trim() || "";
            const cardImage = linkCardElement.querySelector(
              ".LinkCard-image img",
            );
            const cardImageSrc = cardImage
              ? (cardImage as HTMLImageElement).src
              : "";

            linkCardData = {
              url: cardUrl,
              title: cardTitle,
              desc: cardDesc,
              imageSrc: cardImageSrc,
            };

            console.log("已提取链接卡片信息:", linkCardData);
          }
        }

        // 获取作者信息
        const authorElement = document.querySelector(".AuthorInfo");

        // 作者名称
        const authorNameElement = authorElement?.querySelector(
          "meta[itemprop='name']",
        );
        const authorName = authorNameElement
          ? authorNameElement.getAttribute("content") || "未知作者"
          : "未知作者";

        // 作者头像
        const authorAvatarElement = authorElement?.querySelector(
          "meta[itemprop='image']",
        );
        const authorAvatar = authorAvatarElement
          ? authorAvatarElement.getAttribute("content") || ""
          : "";

        // 作者URL
        const authorUrlElement = authorElement?.querySelector(
          "meta[itemprop='url']",
        );
        const authorUrl = authorUrlElement
          ? authorUrlElement.getAttribute("content") || ""
          : "";

        // 作者签名
        const authorSignatureElement = authorElement?.querySelector(
          ".AuthorInfo-badgeText",
        );
        const authorHeadline = authorSignatureElement
          ? authorSignatureElement.textContent?.trim() || ""
          : "";

        // 检测是否已关注该作者
        let isFollowing = false;
        const followButton = authorElement?.querySelector(
          "button.FollowButton",
        );
        if (followButton) {
          const buttonText = followButton.textContent?.trim() || "";
          isFollowing = buttonText.includes("已关注");
          console.log(
            `作者的关注状态: ${
              isFollowing ? "已关注" : "未关注"
            } (按钮文字: "${buttonText}")`,
          );
        }

        // 作者粉丝数
        const authorFollowerElement = document.querySelector(
          ".NumberBoard-item[data-za-detail-view-element_name='Follower'] .NumberBoard-itemValue",
        );
        let authorFollowerCount = 0;
        if (authorFollowerElement) {
          const followerText =
            authorFollowerElement.getAttribute("title") || "0";
          authorFollowerCount = parseInt(followerText) || 0;
        }

        // 获取发布时间
        const timeElement = document.querySelector(".ContentItem-time a");
        const publishTime = timeElement
          ? timeElement.getAttribute("data-tooltip") ||
            timeElement.textContent?.trim() ||
            ""
          : "";

        // 获取点赞数（支持"赞同 1 万"等中文单位）
        const likeElement = document.querySelector(".VoteButton");
        const likeText = likeElement
          ? likeElement.getAttribute("aria-label") || "0"
          : "0";
        const likeMatch = likeText.match(/赞同\s*([\d,]+(?:\.\d+)?)\s*(万?)/);
        let likeCount = 0;
        if (likeMatch) {
          likeCount = parseFloat(likeMatch[1].replace(/,/g, ""));
          if (likeMatch[2] === "万") {
            likeCount = Math.round(likeCount * 10000);
          }
        }

        // 获取投票状态
        let voteStatus: 1 | -1 | 0 = 0; // 默认为中立

        // 查找投票按钮
        const upVoteButton = document.querySelector(
          ".VoteButton.is-active:not(.VoteButton--down)",
        );
        const downVoteButton = document.querySelector(
          ".VoteButton--down.is-active",
        );

        if (upVoteButton) {
          voteStatus = 1; // 已赞同
          console.log("想法检测到赞同状态");
        } else if (downVoteButton) {
          voteStatus = -1; // 已不赞同
          console.log("想法检测到不赞同状态");
        } else {
          console.log("想法检测到中立状态");
        }

        // 获取评论数 - 评论按钮是 ContentItem-actions 中的第一个 ContentItem-action 按钮
        // 注意：点赞按钮的 class 是 VoteButton，不是 ContentItem-action
        const actionsContainer = document.querySelector(".ContentItem-actions");
        const commentElement = actionsContainer?.querySelector(
          "button.ContentItem-action",
        );
        const commentText = commentElement
          ? commentElement.textContent?.trim() || "0"
          : "0";
        const commentCount = parseInt(
          commentText.replace(/[^\d]/g, "") || "0",
          10,
        );
        console.log(
          "评论按钮文本:",
          commentText,
          "解析出的评论数量:",
          commentCount,
        );

        return {
          content,
          linkCardData,
          author: {
            url: authorUrl,
            name: authorName,
            avatar: authorAvatar,
            signature: authorHeadline,
            authorFollowerCount,
            isFollowing,
          },
          publishTime,
          likeCount,
          commentCount,
          voteStatus,
        };
      });

      // 创建一个虚拟的 AnswerItem 来存储想法内容（复用现有的渲染逻辑）
      const thoughtAnswer: AnswerItem = {
        id: pinId,
        url: webviewItem.url,
        author: {
          id: "thought-author",
          url: thoughtData.author.url,
          name: thoughtData.author.name,
          avatar: thoughtData.author.avatar,
          signature: thoughtData.author.signature,
          followersCount: thoughtData.author.authorFollowerCount,
          isFollowing: thoughtData.author.isFollowing,
          isThoughtAuthor: true, // 标记为想法作者
        },
        likeCount: thoughtData.likeCount,
        commentCount: thoughtData.commentCount,
        voteStatus:
          thoughtData.voteStatus === 1
            ? "up"
            : thoughtData.voteStatus === -1
              ? "down"
              : "neutral",
        commentList: [],
        commentStatus: "collapsed",
        commentPaging: {
          is_end: true,
          is_start: true,
          next: null,
          previous: null,
          totals: thoughtData.commentCount,
          loadedTotals: 0,
          current: 1,
          limit: 20,
        },
        publishTime: thoughtData.publishTime,
        updateTime: thoughtData.publishTime,
        content: marked.parse(thoughtData.content) as string,
      };

      // 如果有链接卡片数据，添加到内容末尾
      if (thoughtData.linkCardData && thoughtData.linkCardData.url) {
        const cardData = thoughtData.linkCardData;
        let linkCardHtml = '<div class="thought-link-card-container">';
        linkCardHtml += `<a href="${cardData.url}" target="_blank" class="LinkCard new">`;

        // 如果有图片，添加图片
        if (cardData.imageSrc) {
          linkCardHtml += `<span class="LinkCard-image" style="height: 66px;">`;
          linkCardHtml += `<img class="thought-linkcard-image" src="${cardData.imageSrc}" alt="">`;
          linkCardHtml += `</span>`;
        }

        // 添加内容区域
        linkCardHtml += `<span class="LinkCard-contents">`;

        // 添加标题
        if (cardData.title) {
          linkCardHtml += `<span class="LinkCard-title two-line">${cardData.title}</span>`;
        }

        // 添加描述
        if (cardData.desc) {
          linkCardHtml += `<span class="LinkCard-desc LinkCard-desc-wrapper">${cardData.desc}</span>`;
        }

        linkCardHtml += `</span>`;
        linkCardHtml += `</a>`;
        linkCardHtml += "</div>";

        // 将链接卡片添加到内容末尾
        thoughtAnswer.content = thoughtAnswer.content + linkCardHtml;

        console.log("已将链接卡片添加到想法内容中");
        console.log(`  - 标题: ${cardData.title}`);
        console.log(`  - 描述: ${cardData.desc}`);
        console.log(`  - URL: ${cardData.url}`);
      }

      // 为想法生成特殊的title：显示作者和发布时间信息
      // 格式：作者名 发布了想法 · 相对时间（去掉闹钟emoji）
      const relativeTime = this.formatRelativeTime(thoughtData.publishTime);
      const thoughtTitle = `${thoughtData.author.name} 发布了想法 · ${relativeTime}`;
      webviewItem.article.title = thoughtTitle;

      // 将想法内容作为单个"回答"存储
      webviewItem.article.answerList = [thoughtAnswer];
      webviewItem.article.loadedAnswerCount = 1;
      webviewItem.article.totalAnswerCount = 1;
      webviewItem.article.currentAnswerIndex = 0;

      // 保存想法的投票状态信息
      webviewItem.article.voteStatus = thoughtData.voteStatus;
      webviewItem.article.likeCount = thoughtData.likeCount;

      console.log("想法内容解析完成");
    } catch (error) {
      console.error("解析想法内容时出错:", error);
      throw error;
    }
  }

  /**
   * 检查是否应该过滤某个回答
   * @param answer 回答项
   * @param hideVotedAnswers 过滤设置 ('all'|'unread'|'read')
   * @returns true 表示应该过滤（隐藏）该回答，false 表示应该显示
   */
  private static shouldFilterAnswer(
    answer: AnswerItem | undefined,
    hideVotedAnswers: string,
  ): boolean {
    if (!answer || hideVotedAnswers === "all") {
      return false; // 不过滤
    }

    const voteStatus = answer.voteStatus || "neutral";
    const isRead = voteStatus !== "neutral"; // 点击过赞同或不赞同按钮就认为已读

    if (hideVotedAnswers === "unread") {
      // 仅展示未读的 - 过滤已读的（已点击过赞同/不赞同的）
      return isRead;
    } else if (hideVotedAnswers === "read") {
      // 仅展示已读的 - 过滤未读的（两个按钮都没点过的）
      return !isRead;
    }

    return false;
  }

  /** 加载上一个回答 */
  public static async loadPreviousAnswer(webviewId: string): Promise<void> {
    const webviewItem = Store.webviewMap.get(webviewId);
    if (!webviewItem) {
      return;
    }

    try {
      const config = vscode.workspace.getConfiguration("zhihu-fisher");
      const hideVotedAnswers = config.get<string>("hideVotedAnswers", "all");

      // 向前查找未被过滤的回答
      let newIndex = webviewItem.article.currentAnswerIndex - 1;
      while (newIndex >= 0) {
        const answer = webviewItem.article.answerList[newIndex];
        if (!this.shouldFilterAnswer(answer, hideVotedAnswers)) {
          // 找到了一个不需要过滤的回答
          webviewItem.article.currentAnswerIndex = newIndex;
          this.updateWebview(webviewId);
          return;
        }
        newIndex--;
      }

      // 没有找到未被过滤的回答
      console.log("没有更多的回答可以加载了！");
    } catch (error) {
      console.error("加载上一个回答时出错:", error);
      vscode.window.showErrorMessage("加载上一个回答时出错:" + error);
    }
  }

  /** 加载下一个回答 */
  public static async loadNextAnswer(webviewId: string): Promise<void> {
    const webviewItem = Store.webviewMap.get(webviewId);
    if (!webviewItem) {
      return;
    }

    try {
      const config = vscode.workspace.getConfiguration("zhihu-fisher");
      const hideVotedAnswers = config.get<string>("hideVotedAnswers", "all");

      // 向后查找未被过滤的回答
      let newIndex = webviewItem.article.currentAnswerIndex + 1;
      while (newIndex < webviewItem.article.answerList.length) {
        const answer = webviewItem.article.answerList[newIndex];
        if (!this.shouldFilterAnswer(answer, hideVotedAnswers)) {
          // 找到了一个不需要过滤的回答
          webviewItem.article.currentAnswerIndex = newIndex;
          // 更新WebView内容
          this.updateWebview(webviewId);

          // 这里的逻辑是：如果当前回答索引大于等于当前批次已加载回答数量-5，则加载更多回答
          if (
            webviewItem.article.currentAnswerIndex >=
            webviewItem.article.loadedAnswerCount - 5
          ) {
            if (webviewItem.batchConfig.isLoadingBatch) {
              console.log("批次正在加载中，跳过...");
              return;
            }

            // 检查页面是否还存在，避免在获取页面实例前就已经被关闭了
            // 这种情况可能发生在用户点击加载下一条回答后立即关闭了页面
            if (!Store.webviewMap.has(webviewId)) {
              console.log("页面已关闭，取消加载更多回答");
              return;
            }

            const page = PuppeteerManager.getPageInstance(webviewId);
            if (!page) {
              console.log("无法获取页面实例，取消加载更多回答");
              return;
            }

            // 初始化批次加载参数
            webviewItem.batchConfig.beforeLoadCount =
              webviewItem.batchConfig.afterLoadCount =
                webviewItem.article.answerList.length;
            webviewItem.batchConfig.isLoadingBatch = true; // 设置为正在加载批次
            this.updateWebview(webviewId); // 更新WebView内容

            // 再次检查页面是否存在
            if (Store.webviewMap.has(webviewId)) {
              await this.loadMoreAnswers(webviewId, page);
            } else {
              console.log("页面已关闭，中断加载更多回答");
            }
          }
          return;
        }
        newIndex++;
      }

      // 没有找到更多的未被过滤的回答，尝试加载更多
      if (
        !webviewItem.batchConfig.isLoadingBatch &&
        !webviewItem.article.loadComplete
      ) {
        const page = PuppeteerManager.getPageInstance(webviewId);
        if (page && Store.webviewMap.has(webviewId)) {
          webviewItem.batchConfig.beforeLoadCount =
            webviewItem.batchConfig.afterLoadCount =
              webviewItem.article.answerList.length;
          webviewItem.batchConfig.isLoadingBatch = true;
          await this.loadMoreAnswers(webviewId, page);

          // 加载后再尝试找未被过滤的回答
          newIndex = webviewItem.article.currentAnswerIndex + 1;
          while (newIndex < webviewItem.article.answerList.length) {
            const answer = webviewItem.article.answerList[newIndex];
            if (!this.shouldFilterAnswer(answer, hideVotedAnswers)) {
              webviewItem.article.currentAnswerIndex = newIndex;
              this.updateWebview(webviewId);
              return;
            }
            newIndex++;
          }
        }
      }

      console.log("没有更多的回答可以加载了！");
    } catch (error) {
      console.error("加载下一个回答时出错:", error);
      // 不显示错误消息，如果是因为页面关闭导致的错误
      if (Store.webviewMap.has(webviewId)) {
        vscode.window.showErrorMessage("加载下一个回答时出错:" + error);
      } else {
        console.log("页面已关闭，忽略加载错误");
      }
    }
  }

  /** 加载上一篇文章/问题 */
  public static async loadPreviousArticle(webviewId: string): Promise<void> {
    const webviewItem = Store.webviewMap.get(webviewId);
    if (!webviewItem) {
      return;
    }

    try {
      // 中断当前正在进行的加载操作
      if (webviewItem.batchConfig.isLoadingBatch || webviewItem.isLoading) {
        webviewItem.batchConfig.isLoadingBatch = false;
        webviewItem.isLoading = false;
        console.log("中断当前加载操作，准备切换上一篇");
      }

      const sourceType = webviewItem.sourceType;
      const originalItem = webviewItem.originalItem;
      const collectionId = webviewItem.collectionId;

      // 根据来源类型获取对应的列表
      const list = this.getListBySourceType(sourceType, collectionId, webviewItem);
      if (!list) {
        vscode.window.showErrorMessage(
          "未找到对应的列表数据，列表可能已经刷新了",
        );
        return;
      }

      // 查找当前项在列表中的位置
      const currentIndex = this.findItemIndexInList(originalItem, list);
      if (currentIndex === -1) {
        vscode.window.showErrorMessage("未找到上一篇内容，列表可能已经刷新了");
        return;
      }

      // 检查是否已是第一篇
      if (currentIndex === 0) {
        vscode.window.showInformationMessage("已经是第一篇了");
        return;
      }

      // 获取上一篇内容
      const previousItem = list[currentIndex - 1];

      // 创建新的webview显示上一篇内容
      await this.openWebview(previousItem, sourceType, collectionId);
    } catch (error) {
      console.error("切换上一篇文章时出错:", error);
      vscode.window.showErrorMessage("切换上一篇文章时出错:" + error);
    }
  }

  /** 加载下一篇文章/问题 */
  public static async loadNextArticle(webviewId: string): Promise<void> {
    const webviewItem = Store.webviewMap.get(webviewId);
    if (!webviewItem) {
      return;
    }

    try {
      // 中断当前正在进行的加载操作
      if (webviewItem.batchConfig.isLoadingBatch || webviewItem.isLoading) {
        webviewItem.batchConfig.isLoadingBatch = false;
        webviewItem.isLoading = false;
        console.log("中断当前加载操作，准备切换下一篇");
      }

      const sourceType = webviewItem.sourceType;
      const originalItem = webviewItem.originalItem;
      const collectionId = webviewItem.collectionId;

      // 根据来源类型获取对应的列表
      const list = this.getListBySourceType(sourceType, collectionId, webviewItem);
      if (!list) {
        vscode.window.showErrorMessage(
          "未找到对应的列表数据，列表可能已经刷新了",
        );
        return;
      }

      // 查找当前项在列表中的位置
      const currentIndex = this.findItemIndexInList(originalItem, list);
      if (currentIndex === -1) {
        vscode.window.showErrorMessage("未找到下一篇内容，列表可能已经刷新了");
        return;
      }

      // 检查是否已是最后一篇
      if (currentIndex === list.length - 1) {
        vscode.window.showInformationMessage("已经是最后一篇了");
        return;
      }

      // 获取下一篇内容
      const nextItem = list[currentIndex + 1];

      // 创建新的webview显示下一篇内容
      await this.openWebview(nextItem, sourceType, collectionId);
    } catch (error) {
      console.error("切换下一篇文章时出错:", error);
      vscode.window.showErrorMessage("切换下一篇文章时出错:" + error);
    }
  }

  /** 根据来源类型获取对应的列表 */
  private static getListBySourceType(
    sourceType:
      | "collection"
      | "recommend"
      | "hot"
      | "search"
      | "inner-link"
      | "follow"
      | "thought"
      | "author",
    collectionId?: string,
    webviewItem?: WebViewItem,
  ): LinkItem[] | null {
    switch (sourceType) {
      case "hot":
        return Store.Zhihu.hot.list;
      case "recommend":
        return Store.Zhihu.recommend.list;
      case "search":
        return Store.Zhihu.search.list;
      case "follow":
        return Store.Zhihu.follow.list;
      case "thought":
        return Store.Zhihu.follow.list; // 想法也来自关注列表
      case "author": {
        // 作者主页来源：用打开时记下的作者 token + tab 找回对应列表
        const authorToken = webviewItem?.originalItem?.authorToken;
        if (!authorToken) {
          return null;
        }
        const entry = Store.Zhihu.author.get(authorToken);
        if (!entry) {
          return null;
        }
        return webviewItem?.originalItem?.authorTab === "article"
          ? entry.articles.list
          : entry.answers.list;
      }
      case "collection":
        // 收藏夹的处理比较复杂，需要特殊处理
        return this.getCollectionItemsList(collectionId);
      default:
        return null;
    }
  }

  /** 获取所有收藏夹的内容列表（转换为LinkItem格式） */
  private static getCollectionItemsList(collectionId?: string): LinkItem[] {
    const allCollections = [
      ...Store.Zhihu.collections.myCollections,
      ...Store.Zhihu.collections.followingCollections,
    ];

    const linkItems: LinkItem[] = [];

    // 如果指定了收藏夹ID，只处理该收藏夹
    const targetCollections = collectionId
      ? allCollections.filter((collection) => collection.id === collectionId)
      : allCollections;

    for (const collection of targetCollections) {
      for (const item of collection.items) {
        // 将CollectionItem转换为LinkItem格式
        let linkItemId = item.id;
        let linkItemType: "question" | "article" = item.type as
          | "question"
          | "article";

        // 对于回答类型，需要特殊处理ID和类型
        if (item.type === "answer") {
          // 回答类型：从URL中提取回答ID作为真实ID
          const answerIdMatch = item.url.match(/\/answer\/(\d+)/);
          if (answerIdMatch) {
            linkItemId = answerIdMatch[1]; // 使用回答的真实ID
          }
          linkItemType = "question"; // 转换为question类型，因为界面上需要这样显示
        }

        const linkItem: LinkItem = {
          id: linkItemId,
          url: item.url,
          title: item.title,
          excerpt: item.excerpt,
          type: linkItemType,
          imgUrl: item.thumbnail,
          // 对于回答类型，保存answerUrl以便匹配
          answerUrl: item.type === "answer" ? item.url : undefined,
        };
        linkItems.push(linkItem);
      }
    }

    return linkItems;
  }

  /** 在列表中查找指定项的索引 */
  private static findItemIndexInList(
    targetItem: LinkItem,
    list: LinkItem[],
  ): number {
    return list.findIndex((item) => {
      // 如果有answerUrl，说明这是一个回答类型的内容
      if (targetItem.answerUrl && item.answerUrl) {
        // 对于回答类型，比较answerUrl是否相同
        return targetItem.answerUrl === item.answerUrl;
      }

      // 对于其他类型，比较ID和URL
      return item.id === targetItem.id && item.url === targetItem.url;
    });
  }

  /**
   * 从加载页面切换文章（关闭当前webview并打开上/下一篇）
   * @param webviewId 当前webview的ID
   * @param direction 切换方向：'prev' 或 'next'
   */
  private static async switchArticleFromLoading(
    webviewId: string,
    direction: "prev" | "next",
  ): Promise<void> {
    const webviewItem = Store.webviewMap.get(webviewId);
    if (!webviewItem) {
      console.log("switchArticleFromLoading: webview not found");
      return;
    }

    try {
      const sourceType = webviewItem.sourceType;

      // inner-link 类型不支持上下篇切换
      if (sourceType === "inner-link") {
        vscode.window.showInformationMessage("内部链接不支持上下篇切换");
        return;
      }

      // 1. 中断当前正在进行的加载操作
      console.log(
        "中断当前加载操作，准备切换" +
          (direction === "prev" ? "上一篇" : "下一篇"),
      );
      webviewItem.isLoading = false;
      webviewItem.batchConfig.isLoadingBatch = false;
      webviewItem.article.isLoading = false;

      // 2. 获取列表和位置信息（在关闭webview之前获取）
      const originalItem = webviewItem.originalItem;
      const collectionId = webviewItem.collectionId;
      const list = this.getListBySourceType(sourceType, collectionId, webviewItem);
      if (!list) {
        vscode.window.showErrorMessage(
          "未找到对应的列表数据，列表可能已经刷新了",
        );
        return;
      }

      const currentIndex = this.findItemIndexInList(originalItem, list);
      if (currentIndex === -1) {
        vscode.window.showErrorMessage("未找到内容位置，列表可能已经刷新了");
        return;
      }

      // 检查边界
      if (direction === "prev" && currentIndex === 0) {
        vscode.window.showInformationMessage("已经是第一篇了");
        return;
      }
      if (direction === "next" && currentIndex === list.length - 1) {
        vscode.window.showInformationMessage("已经是最后一篇了");
        return;
      }

      // 获取目标内容
      const targetItem =
        direction === "prev" ? list[currentIndex - 1] : list[currentIndex + 1];

      // 3. 隐藏状态栏
      this.hideStatusBarItem(webviewId);

      // 4. 清理伪装缓存
      DisguiseManager.clearDisguiseCache(webviewId);
      this.disguisedWebviewIds.delete(webviewId);

      // 5. 关闭Puppeteer页面
      await PuppeteerManager.closePage(webviewId);

      // 6. 关闭webview面板并从Store移除
      Store.webviewMap.delete(webviewId);
      webviewItem.webviewPanel.dispose();

      // 7. 清理孤立页面和空白标签页
      try {
        await PuppeteerManager.cleanupOrphanedPages();
      } catch (cleanupError) {
        console.error("清理孤立页面时出错:", cleanupError);
      }

      // 8. 打开新的webview
      await this.openWebview(targetItem, sourceType, collectionId);
    } catch (error) {
      console.error("从加载页面切换文章时出错:", error);
      vscode.window.showErrorMessage("切换文章时出错: " + error);
    }
  }

  /** 跳转到指定回答 */
  public static async jumpToAnswer(
    webviewId: string,
    answerIndex: number,
  ): Promise<void> {
    const webviewItem = Store.webviewMap.get(webviewId);
    if (!webviewItem) {
      return;
    }

    try {
      // 检查索引是否有效
      if (
        answerIndex >= 0 &&
        answerIndex < webviewItem.article.loadedAnswerCount
      ) {
        // 设置当前回答索引
        webviewItem.article.currentAnswerIndex = answerIndex;

        // 更新webview内容
        this.updateWebview(webviewId);

        // 如果当前回答索引接近已加载回答的末尾，预加载更多回答
        if (
          answerIndex >= webviewItem.article.loadedAnswerCount - 5 &&
          !webviewItem.article.loadComplete &&
          !webviewItem.batchConfig.isLoadingBatch
        ) {
          console.log("当前回答接近末尾，尝试加载更多回答");

          // 检查页面实例是否存在
          const page = PuppeteerManager.getPageInstance(webviewId);
          if (page) {
            // 初始化批次加载参数
            webviewItem.batchConfig.beforeLoadCount =
              webviewItem.batchConfig.afterLoadCount =
                webviewItem.article.answerList.length;
            webviewItem.batchConfig.isLoadingBatch = true; // 设置为正在加载批次
            this.updateWebview(webviewId); // 更新WebView内容

            // 加载更多回答
            await this.loadMoreAnswers(webviewId, page);
          }
        }
      } else {
        console.log(`无效的回答索引: ${answerIndex}`);
      }
    } catch (error) {
      console.error("跳转到指定回答时出错:", error);
      if (Store.webviewMap.has(webviewId)) {
        vscode.window.showErrorMessage("跳转到指定回答时出错:" + error);
      }
    }
  }

  /**
   * 检测并处理回答列表加载失败的情况
   * 当页面出现"加载失败了"提示和"再试试"按钮时，自动点击重试
   * @param page - Puppeteer的Page实例
   */
  private static async handleAnswerLoadFailure(
    page: Puppeteer.Page,
  ): Promise<void> {
    try {
      const hasFailure = await page.evaluate(() => {
        // 在回答列表区域内查找"加载失败了"文本
        const answerArea = document.querySelector(
          ".AnswersNavWrapper, .QuestionAnswers-answers",
        );
        if (!answerArea) {
          return false;
        }

        // 查找包含"加载失败了"的元素
        let foundFailure = false;
        const allTexts = answerArea.querySelectorAll("*");
        allTexts.forEach((el) => {
          if (
            el.textContent?.trim() === "加载失败了" &&
            el.children.length === 0
          ) {
            foundFailure = true;
          }
        });
        return foundFailure;
      });

      if (!hasFailure) {
        return; // 没有检测到加载失败的提示，直接返回
      }

      console.log("检测到回答列表加载失败，尝试点击重试按钮...");

      // 点击"再试试"按钮
      const clicked = await page.evaluate(() => {
        const answerArea = document.querySelector(
          ".AnswersNavWrapper, .QuestionAnswers-answers",
        );
        if (!answerArea) {
          return false;
        }

        // 查找文本为"再试试"的按钮
        let clickedRetry = false;
        const buttons = answerArea.querySelectorAll("button");
        buttons.forEach((btn) => {
          if (btn.textContent?.trim() === "再试试") {
            (btn as HTMLButtonElement).click();
            clickedRetry = true;
          }
        });
        return clickedRetry;
      });

      if (clicked) {
        console.log("已点击重试按钮，等待内容加载...");
        // 等待内容加载（骨架屏消失或新内容出现）
        await PuppeteerManager.delay(3000);
      }
    } catch (error) {
      console.error("处理回答加载失败时出错:", error);
    }
  }

  /**
   * 从问题页面提取问题标题（只适配改版后的新版问题页）
   *
   * 知乎在 2025 年底对问题页做了改版，旧版的 `.QuestionHeader` /
   * `.QuestionHeader-title` 已经不存在，标题改为放在问题描述块的
   * `data-zop-question`（JSON 里的 title）里，同时保留在
   * `.QuestionPage` 的第一个 `meta[itemprop="name"]` 中。
   */
  private static async extractQuestionTitle(
    page: Puppeteer.Page,
  ): Promise<string> {
    try {
      return await page.evaluate(() => {
        const clean = (value: string | null | undefined) =>
          (value || "").replace(/\s+/g, " ").trim();

        // 新版问题页：问题描述块上带 data-zop-question，JSON 里就有 title
        const zopQuestion = document.querySelector("[data-zop-question]");
        if (zopQuestion) {
          try {
            const zopData = JSON.parse(
              zopQuestion.getAttribute("data-zop-question") || "{}",
            );
            const title = clean(zopData?.title);
            if (title) {
              return title;
            }
          } catch {
            // JSON 解析失败就继续走后面的兜底
          }
        }

        // 标题同时保留在 meta[itemprop="name"] 里，问题自身的 meta 是
        // .QuestionPage 的第一个子元素，回答/作者的 meta 都在它后面
        const metaTitle = document.querySelector(
          '.QuestionPage > meta[itemprop="name"]',
        );
        return clean(metaTitle?.getAttribute("content"));
      });
    } catch (error) {
      console.error("提取问题标题失败:", error);
      return "";
    }
  }

  /** 从页面中解析全部的回答 */
  private static async parseAllAnswers(
    webviewId: string,
    page: Puppeteer.Page,
  ): Promise<void> {
    const webviewItem = Store.webviewMap.get(webviewId);
    if (!webviewItem) {
      return;
    }

    if (webviewItem.article.isLoading) {
      console.log("正在解析回答中，请稍候...");
      return;
    }

    try {
      webviewItem.article.isLoading = true;
      this.updateNavInfoViaMessage(webviewId, true); // 通过消息更新导航信息

      console.log("开始解析回答列表...");

      // 对于inner-link类型，首先提取页面真实标题
      if (webviewItem.sourceType === "inner-link") {
        const realTitle = await this.extractQuestionTitle(page);

        if (realTitle && realTitle !== webviewItem.article.title) {
          console.log(
            `更新页面标题: ${webviewItem.article.title} -> ${realTitle}`,
          );
          webviewItem.article.title = realTitle;
          if (!this.isDisguised(webviewId)) {
            webviewItem.webviewPanel.title = this.computeTabAppearance(
              webviewId,
              this.getShortTitle(realTitle),
            ).title;
          }
          this.updateWebview(webviewId); // 更新WebView内容（伪装状态下会自动跳过）
        }
      }

      // 解析回答列表
      const answerList = await page.evaluate(() => {
        // 处理页面内容，获取回答列表
        const answerElements = document.querySelectorAll(
          ".QuestionAnswers-answers .List-item",
        );
        const list: AnswerItem[] = [];

        answerElements.forEach((element, index) => {
          try {
            // 获取回答元素 <div class="ContentItem AnswerItem">...</div>
            const answerElement = element.querySelector(
              ".ContentItem.AnswerItem",
            );

            // 跳过无效的回答元素，例如占位符，或者回答元素不存在
            if (!answerElement || element.classList.contains("PlaceHolder")) {
              return;
            }

            // 获取问题ID https://www.zhihu.com/question/1971269237239691012/answers/updated || https://www.zhihu.com/question/1971269237239691012
            const questionId = location.href
              .replace("/answers/updated", "")
              .split("/")[4];

            // 获取回答ID
            const answerId =
              answerElement?.getAttribute("name") || `answer-${index}`;
            const authorElement = element.querySelector(
              ".ContentItem-meta .AuthorInfo",
            );

            // 获取作者名称 authorElement 里面有 <meta itemprop="name" content="手抓饼熊">
            const authorName = authorElement
              ?.querySelector("meta[itemprop='name']")
              ?.getAttribute("content");

            // 获取作者头像 <meta itemprop="image" content="https://picx.zhimg.com/v2-b5492c22926d93ed35bb69751bd40003_l.jpg?source=1def8aca">
            const authorAvatar = authorElement
              ?.querySelector("meta[itemprop='image']")
              ?.getAttribute("content");

            // 获取作者URL <meta itemprop="url" content="https://www.zhihu.com/people/tongsanpang">
            const authorUrl = authorElement
              ?.querySelector("meta[itemprop='url']")
              ?.getAttribute("content");

            // 获取作者ID https://www.zhihu.com/people/tongsanpang 拿people后面的部分
            const authorId = authorUrl?.split("/").pop() || "";

            // 获取作者粉丝数 <meta itemprop="zhihu:followerCount" content="4987">
            const followersCount = authorElement
              ?.querySelector("meta[itemprop='zhihu:followerCount']")
              ?.getAttribute("content");

            // 获取作者签名 < class="AuthorInfo-badgeText">手抓饼熊</>
            const authorSignature = authorElement?.querySelector(
              ".AuthorInfo-badgeText",
            )?.textContent;

            // 检测是否已关注该作者（解析关注按钮）
            let isFollowing = false;
            const followButton = authorElement?.querySelector(
              "button.FollowButton",
            );
            if (followButton) {
              // 如果按钮文字包含"已关注"，说明已经关注了
              const buttonText = followButton.textContent?.trim() || "";
              isFollowing = buttonText.includes("已关注");
              console.log(
                `作者 ${authorName} 的关注状态: ${
                  isFollowing ? "已关注" : "未关注"
                } (按钮文字: "${buttonText}")`,
              );
            }

            // 获取回答点赞数 answerElement <meta itemprop="upvoteCount" content="648">
            const likeCount = element
              .querySelector("meta[itemprop='upvoteCount']")
              ?.getAttribute("content");

            // 获取回答评论数 <meta itemprop="commentCount" content="11">
            const commentCount = element
              .querySelector("meta[itemprop='commentCount']")
              ?.getAttribute("content");

            // 获取回答发布时间
            // 优先从 ContentItem-time 元素中提取完整时间(包括时和分)
            // <div class="ContentItem-time"><a target="_blank" data-tooltip="发布于 2025-11-09 09:04" ...>发布于 2025-11-09 09:04</a></div>
            let publishTimeStr = "";
            const timeElement = element.querySelector(".ContentItem-time a");
            if (timeElement) {
              const tooltip =
                timeElement.getAttribute("data-tooltip") ||
                timeElement.textContent;
              if (tooltip) {
                // 从 "发布于 2025-11-09 09:04" 提取时间部分
                const match = tooltip.match(
                  /(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})/,
                );
                publishTimeStr = match ? match[1] : "";
              }
            }

            // 如果没有找到,则使用meta标签
            if (!publishTimeStr) {
              // <meta itemprop="dateCreated" content="2024-06-21T03:27:48.000Z">
              const publishTime = element
                .querySelector("meta[itemprop='dateCreated']")
                ?.getAttribute("content");
              publishTimeStr = publishTime
                ? new Date(publishTime).toLocaleString("zh-CN", {
                    timeZone: "Asia/Shanghai",
                  })
                : "";
            }

            // 获取回答更新时间 <meta itemprop="dateModified" content="2024-06-21T03:27:48.000Z">
            let updateTime = element
              .querySelector("meta[itemprop='dateModified']")
              ?.getAttribute("content");
            if (updateTime && updateTime !== publishTimeStr) {
              updateTime = new Date(updateTime).toLocaleString("zh-CN", {
                timeZone: "Asia/Shanghai",
              });
            } else {
              updateTime = "";
            }

            // 获取回答内容 answerElement 里面的.RichContent 的 <div class="RichContent-inner">...</div>
            const contentElement = element.querySelector(
              ".RichContent .RichContent-inner",
            );

            // 盐选付费内容的标识，兼容免费用户和付费会员两种DOM结构
            // 免费用户：.KfeCollection-AnswerTopCard-Container
            // 付费会员：.KfeCollection-AnswerTopCard-newContainer
            const isPaidAnswer =
              document.querySelector(
                ".KfeCollection-AnswerTopCard-Container, .KfeCollection-AnswerTopCard-newContainer, .KfeCollection-PaidAnswerFooter",
              ) !== null;

            // 获取内容的HTML字符串
            const contentHtml = isPaidAnswer
              ? '<span class="zhihu-fisher-content-is-paid-needed"></span>' +
                contentElement?.innerHTML
              : contentElement?.innerHTML || "";

            // 检测用户的投票状态
            let voteStatus: "up" | "down" | "neutral" = "neutral";

            // 查找投票按钮区域，更精确的选择器
            const contentItemActions = element.querySelector(
              ".ContentItem-actions",
            );
            if (contentItemActions) {
              // 先检查所有投票相关的按钮
              const allVoteButtons = contentItemActions.querySelectorAll(
                "[class*='VoteButton']",
              );
              console.log(
                `回答 ${answerId} 找到 ${allVoteButtons.length} 个投票按钮`,
              );

              // 更精确地查找赞同按钮：VoteButton + is-active，但不包含 VoteButton--down
              const upVoteButton = contentItemActions.querySelector(
                ".VoteButton.is-active:not(.VoteButton--down)",
              );
              // 查找不赞同按钮：VoteButton--down + is-active
              const downVoteButton = contentItemActions.querySelector(
                ".VoteButton--down.is-active",
              );

              // 输出调试信息
              if (allVoteButtons.length > 0) {
                allVoteButtons.forEach((btn, index) => {
                  console.log(`按钮${index}: class="${btn.className}"`);
                });
              }

              if (upVoteButton) {
                voteStatus = "up";
                console.log(`回答 ${answerId} 检测到赞同状态`);
              } else if (downVoteButton) {
                voteStatus = "down";
                console.log(`回答 ${answerId} 检测到不赞同状态`);
              } else {
                console.log(`回答 ${answerId} 检测到中立状态`);
              }
            } else {
              console.log(`回答 ${answerId} 未找到投票按钮区域`);
            }

            list.push({
              id: answerId,
              url: `https://www.zhihu.com/question/${questionId}/answer/${answerId}`,
              author: {
                id: authorId || "",
                name: authorName || "",
                url: authorUrl || "",
                signature: authorSignature || "",
                avatar: authorAvatar || "",
                followersCount: parseInt(followersCount || "0", 10) || 0,
                isFollowing: isFollowing, // 添加关注状态
              },
              likeCount: parseInt(likeCount || "0", 10) || 0,
              commentCount: parseInt(commentCount || "0", 10) || 0,
              voteStatus: voteStatus, // 添加投票状态
              publishTime: publishTimeStr,
              commentList: [],
              commentStatus: "collapsed", // 默认收起评论
              commentPaging: {
                current: 0,
                limit: 20,
                is_end: false,
                is_start: true,
                next: null,
                previous: null,
                totals: 0,
                loadedTotals: 0,
              },
              updateTime: updateTime
                ? new Date(updateTime).toLocaleString("zh-CN", {
                    timeZone: "Asia/Shanghai",
                  })
                : "",
              content: contentHtml,
            });
          } catch (error) {
            console.error("解析回答时出错:", error);
            throw new Error("解析回答时出错:" + error);
          }
        });
        return list;
      });

      // 处理回答去重逻辑
      const processedAnswers: AnswerItem[] = [];
      const existingAnswerIds = new Set(
        webviewItem.article.answerList.map((a) => a.id),
      );

      // 获取目标回答ID（用于特定回答模式）
      const targetAnswerId = webviewItem.article.targetAnswerId;

      answerList.forEach((item) => {
        // 解析markdown格式的内容
        item.content = marked.parse(item.content) as string;

        // 特殊处理：如果这是目标回答且已存在预加载版本，更新预加载版本的内容
        if (
          targetAnswerId &&
          item.id === targetAnswerId &&
          existingAnswerIds.has(item.id)
        ) {
          const preloadedAnswerIndex = webviewItem.article.answerList.findIndex(
            (a) => a.id === targetAnswerId,
          );
          if (preloadedAnswerIndex !== -1) {
            // 更新预加载的回答内容（保留原有的评论状态）
            const existingAnswer =
              webviewItem.article.answerList[preloadedAnswerIndex];
            webviewItem.article.answerList[preloadedAnswerIndex] = {
              ...item,
              commentStatus: existingAnswer.commentStatus,
              commentList: existingAnswer.commentList,
              commentPaging: existingAnswer.commentPaging,
            };
            console.log(`更新目标回答内容: ${item.id}`);
          }
          return; // 跳过，因为已经更新了预加载版本
        }

        // 检查是否是重复回答
        if (existingAnswerIds.has(item.id)) {
          // 不用一直提示很烦
          // console.log(`过滤重复回答: ${item.id}`);
          return; // 跳过重复的回答
        }

        // 找到当前已加载的回答（这里主要是恢复评论状态）
        const existingAnswer = webviewItem.article.answerList.find(
          (v) => v.id === item.id,
        );

        // 如果当前回答已经存在，则恢复评论列表和分页参数
        if (existingAnswer) {
          item.commentStatus = existingAnswer.commentStatus;
          item.commentList = existingAnswer.commentList;
          item.commentPaging = existingAnswer.commentPaging;
        }

        processedAnswers.push(item);
      });

      // 追加新解析的回答到现有列表
      webviewItem.article.answerList = [
        ...webviewItem.article.answerList,
        ...processedAnswers,
      ];

      webviewItem.article.isLoading = false;

      // 更新批次加载数量参数，便于中断循环
      webviewItem.batchConfig.afterLoadCount = answerList.length || 0;

      webviewItem.article.loadedAnswerCount =
        webviewItem.article.answerList.length;
      webviewItem.article.loadComplete =
        webviewItem.article.answerList.length >=
        webviewItem.article.totalAnswerCount;

      if (webviewItem.article.relatedQuestions?.length === 0) {
        RelatedQuestionsManager.parseRelatedQuestions(webviewId, page); // 解析相关推荐
      }

      // this.updateWebview(webviewId); // 更新WebView内容
      this.updateNavInfoViaMessage(webviewId, false); // 发送导航信息更新（加载完成）
    } catch (error) {
      console.error("解析内容时出错:", error);
      throw new Error("解析内容时出错:" + error);
    }
  }

  /**
   * 获取更多回答
   * @description 递归加载更多回答，直到达到每批次的限制数量
   * @param webviewId - WebView的ID
   * @param page - Puppeteer的Page实例
   */
  private static async loadMoreAnswers(
    webviewId: string,
    page: Puppeteer.Page,
  ): Promise<void> {
    // 在递归开始时先检查页面是否已经关闭
    if (!Store.webviewMap.has(webviewId)) {
      console.log("页面已关闭，停止加载更多回答。");
      return;
    }

    const webviewItem = Store.webviewMap.get(webviewId);
    if (!webviewItem) {
      return;
    }

    // 发送加载中状态
    this.updateNavInfoViaMessage(webviewId, true);

    if (webviewItem.article.loadComplete) {
      console.log("全部回答已加载完成，停止加载更多。");
      webviewItem.article.isLoading = false; // 设置为加载完成
      webviewItem.batchConfig.isLoadingBatch = false; // 设置为批次加载完成
      this.updateNavInfoViaMessage(webviewId, false); // 发送加载完成状态
      return;
    }

    console.log(
      `当前批次已加载：${
        webviewItem.batchConfig.afterLoadCount -
        webviewItem.batchConfig.beforeLoadCount
      }，批次数量限制为：${webviewItem.batchConfig.limitPerBatch}`,
    );

    // 模拟滚动到底部加载更多回答
    try {
      // 滚动前先拿一下当前的滚动高度
      const scrollHeightBefore = await page.evaluate(() => {
        return document.body.scrollHeight;
      });

      await PuppeteerManager.simulateHumanScroll(page);
      await PuppeteerManager.delay(1000);

      // 滚动后获取新的滚动高度
      const scrollHeightAfter = await page.evaluate(() => {
        return document.body.scrollHeight;
      });

      // 如果滚动高度没有变化，可能是加载完成了，认为是已经触及页面底部，那么应该中断加载
      if (scrollHeightBefore === scrollHeightAfter) {
        console.log(
          "滚动后页面高度没有变化，可能已经加载完成，停止加载更多回答。",
        );
        webviewItem.article.loadComplete = true; // 设置为加载完成
        webviewItem.batchConfig.isLoadingBatch = false; // 设置为批次加载完成
        // 更新已加载的回答数量，因为有时候页面中显示的回答总数和页面回答的实际数量不匹配，如果滚动到底部，数量不一致则以实际数量为准
        webviewItem.article.totalAnswerCount =
          webviewItem.article.loadedAnswerCount;
        this.updateNavInfoViaMessage(webviewId, false); // 发送加载完成状态
        return;
      } else {
        console.log(
          `滚动后页面高度变化：${scrollHeightBefore}px -> ${scrollHeightAfter}px，认为有更多内容`,
        );
      }

      // 检测"加载失败了"状态，点击"再试试"按钮重试
      await this.handleAnswerLoadFailure(page);

      // 滚动后再次检查页面是否已关闭
      if (!Store.webviewMap.has(webviewId)) {
        console.log("页面在滚动加载过程中已关闭，停止加载更多回答。");
        return;
      }

      // 重新解析回答列表
      await this.parseAllAnswers(webviewId, page);

      // 解析后再次检查页面是否已关闭
      if (!Store.webviewMap.has(webviewId)) {
        console.log("页面在解析回答过程中已关闭，停止加载更多回答。");
        return;
      }

      const webviewItemUpdated = Store.webviewMap.get(webviewId); // 重新获取，因为可能已经被更新
      if (!webviewItemUpdated) {
        console.log("页面已关闭或WebView项已被删除，停止加载更多回答。");
        return;
      }

      // 解析后发送导航信息更新（仍在加载中）
      this.updateNavInfoViaMessage(webviewId, true);

      const beforeLoadCount = webviewItemUpdated.batchConfig.beforeLoadCount; // 加载前的回答数量
      const afterLoadCount = webviewItemUpdated.batchConfig.afterLoadCount; // 加载后的回答数量
      const limitPerBatch = webviewItemUpdated.batchConfig.limitPerBatch; // 每批加载的回答数量

      // 如果加载的回答数量超过了配置的每批数量，则停止加载更多
      if (afterLoadCount - beforeLoadCount >= limitPerBatch) {
        console.log(
          `加载了 ${
            afterLoadCount - beforeLoadCount
          } 个新回答，达到每批 ${limitPerBatch} 个回答的限制， 总共已加载${
            webviewItemUpdated.article.loadedAnswerCount
          }，停止加载更多`,
        );
        webviewItemUpdated.batchConfig.isLoadingBatch = false; // 设置为批次加载完成

        // 更新WebView前再次检查页面是否存在
        if (Store.webviewMap.has(webviewId)) {
          this.updateNavInfoViaMessage(webviewId, false); // 发送加载完成状态
        } else {
          console.log("页面已关闭，取消更新WebView");
        }
        return;
      }

      // 递归调用前再次检查页面是否存在
      if (Store.webviewMap.has(webviewId)) {
        await this.loadMoreAnswers(webviewId, page); // 递归调用加载更多回答
      } else {
        console.log("页面已关闭，取消继续加载更多回答");
      }
    } catch (error: any) {
      // 如果是超时错误，直接返回，不啰嗦打印出来咯，看到心烦哈哈哈，timeout？哦！
      console.log("error.message: ", error.message);
      if (
        error.message.includes(
          "ProtocolError: Input.dispatchMouseEvent timed out.",
        ) ||
        error.message.includes("protocolTimeout")
      ) {
        return;
      }

      // 捕获可能的错误，例如页面已关闭导致的错误
      console.error("加载更多回答时出错:", error);

      // 如果页面还存在，则标记批次加载完成，避免继续加载
      const currentWebviewItem = Store.webviewMap.get(webviewId);
      if (currentWebviewItem) {
        currentWebviewItem.batchConfig.isLoadingBatch = false;
        this.updateNavInfoViaMessage(webviewId, false); // 发送加载完成状态
        console.log("发生错误，中断加载过程");
      } else {
        console.log("页面已关闭，忽略加载错误");
      }
    }
  }

  /** 获取短标题，避免文章标题过长，截取前15个字符 */
  private static getShortTitle(title: string): string {
    return title.length > 15 ? `${title.substring(0, 15)}...` : title;
  }

  /** 切换媒体显示模式 */
  private static async toggleMedia(_webviewId: string): Promise<void> {
    // 获取当前配置
    const config = vscode.workspace.getConfiguration("zhihu-fisher");
    const currentMode = config.get<string>("mediaDisplayMode", "normal");

    // 三种模式循环切换：normal -> mini -> none -> normal
    let newMode: string;
    switch (currentMode) {
      case "normal":
        newMode = "mini";
        break;
      case "mini":
        newMode = "none";
        break;
      case "none":
      default:
        newMode = "normal";
        break;
    }

    // 更新配置
    await config.update(
      "mediaDisplayMode",
      newMode,
      vscode.ConfigurationTarget.Global,
    );
  }

  /** 设置媒体显示模式 */
  private static async setMediaMode(
    webviewId: string,
    mode: string,
  ): Promise<void> {
    // 处理直接设置媒体模式的消息
    if (!mode) {
      return;
    }

    const config = vscode.workspace.getConfiguration("zhihu-fisher");
    await config.update(
      "mediaDisplayMode",
      mode,
      vscode.ConfigurationTarget.Global,
    );
  }

  /** 设置问题/文章标题的显示方式 */
  private static async setTitleMode(mode: string): Promise<void> {
    if (!mode) {
      return;
    }

    const config = vscode.workspace.getConfiguration("zhihu-fisher");
    await config.update(
      "titleDisplayMode",
      mode,
      vscode.ConfigurationTarget.Global,
    );
  }

  /** 设置"标签页标题始终伪装"功能，并立即刷新当前标签页的标题/图标 */
  private static async setAlwaysDisguiseTabTitle(
    webviewId: string,
    enabled: boolean,
  ): Promise<void> {
    const config = vscode.workspace.getConfiguration("zhihu-fisher");
    await config.update(
      "alwaysDisguiseTabTitle",
      enabled,
      vscode.ConfigurationTarget.Global,
    );

    // 当前未处于伪装状态时，立即按新设置刷新标题/图标，不用等下一次触发
    if (this.isDisguised(webviewId)) {
      return;
    }
    const webviewItem = Store.webviewMap.get(webviewId);
    if (!webviewItem) {
      return;
    }
    const realTitle = this.getShortTitle(webviewItem.article.title);
    const appearance = this.computeTabAppearance(webviewId, realTitle);
    webviewItem.webviewPanel.title = appearance.title;
    webviewItem.webviewPanel.iconPath = appearance.iconPath;
  }

  /** 设置Mini模式下图片缩放比例 */
  private static async setMiniMediaScale(scale: number): Promise<void> {
    if (!scale || scale < 1 || scale > 100) {
      return;
    }

    const config = vscode.workspace.getConfiguration("zhihu-fisher");
    await config.update(
      "miniMediaScale",
      scale,
      vscode.ConfigurationTarget.Global,
    );
  }

  /**
   * 伪装界面令牌色同步
   *
   * 伪装界面的 .mtk* 颜色来自「当前主题」的解析结果，主题或配色相关设置变化后
   * 需要重新解析并推给所有 webview（webview 内是跨源 iframe，拿不到 VS Code 的
   * token 样式，只能由扩展侧算好送进去）
   */
  public static registerThemeTokenSync(context: vscode.ExtensionContext): void {
    // 主题本身变化（含自动深浅色切换）
    context.subscriptions.push(
      vscode.window.onDidChangeActiveColorTheme(() => {
        ThemeTokenColors.invalidate();
        this.broadcastThemeTokens();
      }),
    );

    // 相关的自定义配置变化
    context.subscriptions.push(
      vscode.workspace.onDidChangeConfiguration((event) => {
        const affected =
          event.affectsConfiguration("editor.tokenColorCustomizations") ||
          event.affectsConfiguration("workbench.colorTheme") ||
          event.affectsConfiguration("window.autoDetectColorScheme") ||
          event.affectsConfiguration("window.autoDetectHighContrast") ||
          event.affectsConfiguration("workbench.preferredDarkColorTheme") ||
          event.affectsConfiguration("workbench.preferredLightColorTheme") ||
          event.affectsConfiguration(
            "workbench.preferredHighContrastColorTheme",
          ) ||
          event.affectsConfiguration(
            "workbench.preferredHighContrastLightColorTheme",
          );
        if (!affected) {
          return;
        }
        ThemeTokenColors.invalidate();
        this.broadcastThemeTokens();
      }),
    );
  }

  /** 向单个 webview 推送当前主题的令牌色 */
  public static sendThemeTokens(webviewId: string, themeIdHint?: string): void {
    const webviewItem = Store.webviewMap.get(webviewId);
    if (!webviewItem) {
      return;
    }
    try {
      // 解析不出来时推空字符串：让 webview 清掉内联样式，
      // 改用 styles/disguise.ts 里按 vscode-light/dark 类名写的兜底调色板
      const css = ThemeTokenColors.getMtkCss(themeIdHint) || "";
      webviewItem.webviewPanel.webview.postMessage({
        command: "themeTokens",
        css,
      });
    } catch (error) {
      console.warn(`[伪装界面] 推送主题令牌色失败 (${webviewId}):`, error);
    }
  }

  /** 向所有 webview 推送当前主题的令牌色 */
  public static broadcastThemeTokens(): void {
    for (const webviewId of Store.webviewMap.keys()) {
      this.sendThemeTokens(webviewId);
    }
  }

  /** 设置WebView消息处理 */
  private static setupMessageHandling(webviewId: string): void {
    const webviewItem = Store.webviewMap.get(webviewId);
    if (!webviewItem) {
      return;
    }

    // 处理WebView消息
    webviewItem.webviewPanel.webview.onDidReceiveMessage(async (message) => {
      switch (message.command) {
        case "themeTokensRequest":
          // webview 用自己从 VS Code 拿到的主题 id 校准一次伪装界面令牌色
          this.sendThemeTokens(webviewId, message.themeId);
          break;

        case "requestContent":
          await this.crawlingURLData(webviewId);
          break;

        case "loginViaQRCode":
          // 处理扫码登录的请求
          await vscode.commands.executeCommand("zhihu-fisher.loginViaQRCode");
          break;

        case "updateCookie":
          // 处理更新Cookie的请求
          await vscode.commands.executeCommand("zhihu-fisher.setCookie"); // 刷新当前页面
          if (webviewItem) {
            // 判断内容类型
            let contentType: "article" | "question" | "thought" = "question";
            if (webviewItem.url.includes("zhuanlan.zhihu.com")) {
              contentType = "article";
            } else if (
              webviewItem.sourceType === "thought" ||
              webviewItem.url.includes("/pin/")
            ) {
              contentType = "thought";
            }
            webviewItem.webviewPanel.webview.html = HtmlRenderer.getLoadingHtml(
              webviewItem.article.title,
              webviewItem.article.excerpt,
              "", // 这里没有缩略图信息，传空字符串
              contentType,
              this.isDisguised(webviewId),
            );
          }
          break;

        case "restartExtension":
          // 处理重启扩展的请求
          await vscode.commands.executeCommand("zhihu-fisher.restartExtension");
          break;

        case "configureBrowser":
          // 处理配置浏览器的请求
          await vscode.commands.executeCommand("zhihu-fisher.configureBrowser");
          break;

        case "showTroubleshootingGuide":
          // 处理故障排除指引的请求
          await vscode.commands.executeCommand(
            "zhihu-fisher.showTroubleshootingGuide",
          );
          break;

        case "restartVSCode":
          // 处理重启VSCode的请求
          await vscode.commands.executeCommand("workbench.action.reloadWindow");
          break;

        case "openInBrowser":
          const webviewItemForBrowser = Store.webviewMap.get(webviewId);
          if (!webviewItemForBrowser) {
            return;
          }
          // 如果提供了特定的URL（如作者页面），则打开该URL，否则打开文章URL
          if (message.url) {
            vscode.env.openExternal(vscode.Uri.parse(message.url));
          } else {
            vscode.env.openExternal(
              vscode.Uri.parse(webviewItemForBrowser.url),
            );
          }
          break;

        case "reloadPage":
          // 处理错误页面的重新加载请求
          const webviewItemForReload = Store.webviewMap.get(webviewId);
          if (webviewItemForReload) {
            // 判断内容类型
            let contentType: "article" | "question" | "thought" = "question";
            if (webviewItemForReload.url.includes("zhuanlan.zhihu.com")) {
              contentType = "article";
            } else if (
              webviewItemForReload.sourceType === "thought" ||
              webviewItemForReload.url.includes("/pin/")
            ) {
              contentType = "thought";
            }
            webviewItemForReload.webviewPanel.webview.html =
              HtmlRenderer.getLoadingHtml(
                webviewItemForReload.article.title,
                webviewItemForReload.article.excerpt || "重新加载中...",
                "",
                contentType,
                this.isDisguised(webviewId),
              );
            // 重新爬取数据
            await this.crawlingURLData(webviewId);
          }
          break;

        case "setCookie":
          // 处理错误页面的设置Cookie请求
          await vscode.commands.executeCommand("zhihu-fisher.setCookie");
          const webviewItemForCookie = Store.webviewMap.get(webviewId);
          if (webviewItemForCookie) {
            // 判断内容类型
            let contentType: "article" | "question" | "thought" = "question";
            if (webviewItemForCookie.url.includes("zhuanlan.zhihu.com")) {
              contentType = "article";
            } else if (
              webviewItemForCookie.sourceType === "thought" ||
              webviewItemForCookie.url.includes("/pin/")
            ) {
              contentType = "thought";
            }
            webviewItemForCookie.webviewPanel.webview.html =
              HtmlRenderer.getLoadingHtml(
                webviewItemForCookie.article.title,
                webviewItemForCookie.article.excerpt || "正在重新加载...",
                "",
                contentType,
                this.isDisguised(webviewId),
              );
          }
          break;

        case "toggleMedia":
          await this.toggleMedia(webviewId);
          break;

        case "setMediaMode":
          await this.setMediaMode(webviewId, message.mode);
          break;

        case "setMiniMediaScale":
          await this.setMiniMediaScale(message.scale);
          break;

        case "setTitleMode":
          await this.setTitleMode(message.mode);
          break;

        case "setAlwaysDisguiseTabTitle":
          await this.setAlwaysDisguiseTabTitle(webviewId, message.enabled);
          break;

        case "loadPreviousAnswer":
          await this.loadPreviousAnswer(webviewId);
          break;

        case "loadNextAnswer":
          await this.loadNextAnswer(webviewId);
          break;

        case "loadPreviousArticle":
          await this.loadPreviousArticle(webviewId);
          break;

        case "loadNextArticle":
          await this.loadNextArticle(webviewId);
          break;

        case "switchToPreviousArticle":
          // 从加载页面触发的切换上一篇（关闭当前webview后打开上一篇）
          await this.switchArticleFromLoading(webviewId, "prev");
          break;

        case "switchToNextArticle":
          // 从加载页面触发的切换下一篇（关闭当前webview后打开下一篇）
          await this.switchArticleFromLoading(webviewId, "next");
          break;

        case "jumpToAnswer":
          // 响应分页器的跳转请求，传入目标回答的索引
          if (typeof message.index === "number") {
            await this.jumpToAnswer(webviewId, message.index);
          }
          break;

        case "loadComments":
          await CommentsManager.loadComments(
            webviewId,
            message.answerId,
            message.page,
          );
          break;

        case "loadChildComments":
          await CommentsManager.loadChildComments(
            webviewId,
            message.commentId,
            message.page,
          );
          break;

        case "toggleCommentStatus":
          CommentsManager.toggleCommentStatus(webviewId, message.answerId);
          break;

        case "loadArticleComments":
          await CommentsManager.loadArticleComments(
            webviewId,
            message.articleId,
            message.direction,
          );
          break;

        case "showNotification":
          // 显示通知消息
          vscode.window.showInformationMessage(message.message);
          break;

        case "favoriteContent":
          // 处理收藏内容请求
          await this.handleFavoriteContent(
            message.contentToken,
            message.contentType,
          );
          break;

        case "toggleDisguise":
          // 处理智能伪装开关切换
          await this.handleToggleDisguise(message.enabled);
          break;

        case "toggleSidebarDisguise":
          // 处理侧边栏伪装开关切换
          await this.handleToggleSidebarDisguise(message.enabled);
          break;

        case "syncSidebarDisguise":
          // 处理侧边栏伪装实时同步
          await this.handleSyncSidebarDisguise(message.enabled);
          break;

        case "toggleHideFollowUpVotes":
          // 处理关注列表过滤赞同内容开关切换
          await this.handleToggleHideFollowUpVotes(message.enabled);
          break;

        case "setAnswersFilter":
          // 处理回答内容过滤设置
          await this.handleSetAnswersFilter(message.filterMode);
          break;

        case "manualDisguiseToggle":
          // 处理手动代码伪装切换
          await this.handleManualDisguiseToggle(webviewId, message.action);
          break;

        case "updateSelectedDisguiseTypes":
          // 处理更新选择的伪装类型
          await this.handleUpdateSelectedDisguiseTypes(message.selectedTypes);
          break;

        case "previewDisguise":
          // 处理预览伪装效果
          await this.handlePreviewDisguise(webviewId, message.selectedTypes);
          break;

        case "voteContent":
          // 处理投票请求
          await this.handleVoteContent(
            webviewId,
            message.contentId,
            message.voteValue,
            message.contentType,
          );
          break;

        case "likeComment":
          // 处理评论点赞请求
          await this.handleLikeComment(
            webviewId,
            message.commentId,
            message.isLike,
          );
          break;

        case "openZhihuLink":
          // 处理在VSCode中打开知乎链接的请求
          await this.handleOpenZhihuLink(message.url);
          break;

        case "openAuthorPage":
          // 处理「在插件内打开作者主页」的请求
          await vscode.commands.executeCommand(
            "zhihu-fisher.openAuthorPage",
            message.url,
          );
          break;

        case "switchAnswerSort":
          // 处理回答排序切换请求
          await this.handleSwitchAnswerSort(
            webviewId,
            message.url,
            message.sortType,
          );
          break;

        case "followAuthor":
          // 处理关注作者请求
          await this.handleFollowAuthor(webviewId, message.authorId);
          break;

        case "unfollowAuthor":
          // 处理取消关注作者请求
          await this.handleUnfollowAuthor(webviewId, message.authorId);
          break;

        case "getExportStats":
          // 处理获取导出统计信息请求
          await this.handleGetExportStats(webviewId);
          break;

        case "exportMarkdown":
          // 处理导出Markdown请求
          await this.handleExportMarkdown(webviewId);
          break;

        case "openZhidaPanel":
          // 处理点击 zhida 星星关键词，在 VSCode 内展示 AI 解释
          await this.handleOpenZhidaPanel(webviewId, message.href);
          break;

        case "zhidaSummarize":
          // 处理点击 AI 总结按钮
          await this.handleZhidaSummarize(webviewId, message.answerId);
          break;

        case "downloadMedia":
          // 处理下载/另存为媒体文件
          await this.handleDownloadMedia(message.url, message.type);
          break;

        case "syncWebviewStorage":
          // 将 webview 的 localStorage 数据同步到 VSCode 用户配置
          if (message.data && typeof message.data === "object") {
            const config = vscode.workspace.getConfiguration("zhihu-fisher");
            await config.update(
              "webviewStorage",
              JSON.stringify(message.data),
              vscode.ConfigurationTarget.Global,
            );
          }
          break;

        case "requestStorageSync":
          // webview 请求恢复已保存的 localStorage 数据
          {
            const config = vscode.workspace.getConfiguration("zhihu-fisher");
            const saved = config.get<string>("webviewStorage", "{}");
            try {
              const data = JSON.parse(saved);
              webviewItem.webviewPanel.webview.postMessage({
                command: "restoreWebviewStorage",
                data: data,
              });
            } catch (e) {
              // JSON 解析失败，忽略
            }
          }
          break;
      }
    });
  }

  /** 设置面板关闭处理 */
  private static setupPanelCloseHandler(webviewId: string): void {
    const webviewItem = Store.webviewMap.get(webviewId);
    if (!webviewItem) {
      return;
    }

    webviewItem.webviewPanel.onDidDispose(
      async () => {
        // 如果是问题页面，关闭对应的浏览器实例
        if (webviewId) {
          try {
            console.log(`视图关闭，关闭问题 ${webviewId} 的浏览器标签页`);

            // 检查是否正在加载回答，如果是则中断加载过程
            if (
              webviewItem.article.isLoading ||
              webviewItem.batchConfig.isLoadingBatch
            ) {
              console.log(`检测到正在加载回答，中断加载过程...`);
              // 将加载标志设置为false，以便中断加载过程
              webviewItem.article.isLoading = false;
              webviewItem.batchConfig.isLoadingBatch = false;
              webviewItem.article.loadComplete = true; // 强制标记为加载完成，以避免继续加载
            }

            // 清理伪装缓存
            DisguiseManager.clearDisguiseCache(webviewId);
            this.disguisedWebviewIds.delete(webviewId);

            Store.webviewMap.delete(webviewId);
            await PuppeteerManager.closePage(webviewId);

            // 定期清理孤立的页面实例，防止资源泄漏
            try {
              await PuppeteerManager.cleanupOrphanedPages();
            } catch (cleanupError) {
              console.error("清理孤立页面时出错:", cleanupError);
            }

            // 检查是否需要恢复侧边栏（延迟执行，确保Store更新完成）
            setTimeout(async () => {
              try {
                const sidebarManager = SidebarDisguiseManager.getInstance();
                await sidebarManager.onWebViewClosed();
              } catch (error) {
                console.error("侧边栏恢复检查失败:", error);
              }
            }, 100);
          } catch (error) {
            console.error("关闭浏览器时出错:", error);
          }
        }

        // 通知外部调用者面板已关闭
        WebviewManager.onDidDisposeCallback?.(webviewId);
      },
      null,
      [],
    );
  }

  /** 设置视图状态变化处理 */
  private static setupViewStateChangeHandler(webviewId: string): void {
    const webviewItem = Store.webviewMap.get(webviewId);
    if (!webviewItem) {
      return;
    }

    webviewItem.webviewPanel.onDidChangeViewState(async (event) => {
      if (event.webviewPanel.active) {
        console.log(`WebView ${webviewId} 被激活`);
        // 当VS Code标签页被激活时，同时激活对应的Puppeteer浏览器页面
        await PuppeteerManager.bringPageToFront(webviewId);
      } else {
        console.log(`WebView ${webviewId} 失去焦点`);
      }
    });
  }

  /** 回调函数，用于通知视图管理器面板已关闭 */
  private static onDidDisposeCallback?: (id: string) => void;

  /** 设置面板关闭回调 */
  public static setOnDidDisposeCallback(callback: (id: string) => void): void {
    WebviewManager.onDidDisposeCallback = callback;
  }

  /** 关闭全部webview */
  public static async closeAllWebviews(): Promise<void> {
    for (const webviewId of Store.webviewMap.keys()) {
      const webviewItem = Store.webviewMap.get(webviewId);
      if (webviewItem) {
        webviewItem.webviewPanel.dispose(); // 关闭WebView面板
        await PuppeteerManager.closePage(webviewId); // 关闭对应的浏览器页面
      }
    }
    Store.webviewMap.clear(); // 清空所有WebView项

    // 清理所有伪装缓存
    DisguiseManager.clearAllDisguiseCache();
    this.disguisedWebviewIds.clear();
  }

  /** 处理收藏内容请求 */
  private static async handleFavoriteContent(
    contentToken: string,
    contentType: "article" | "answer" | "pin",
  ): Promise<void> {
    try {
      if (!contentToken) {
        vscode.window.showErrorMessage("无法获取内容标识，不能收藏");
        return;
      }

      // 使用工具类中的收藏夹选择器
      const selectedCollectionId =
        await CollectionPickerUtils.showCollectionPicker(
          contentToken,
          contentType,
        );

      if (!selectedCollectionId) {
        // 用户取消了选择
        return;
      }

      vscode.window.showInformationMessage("正在收藏...");

      // 调用收藏API
      const success = await ZhihuApiService.addToCollection(
        selectedCollectionId,
        contentToken,
        contentType,
      );

      if (success) {
        const contentTypeText =
          contentType === "article"
            ? "文章"
            : contentType === "pin"
              ? "想法"
              : "回答";
        vscode.window.showInformationMessage(`成功收藏${contentTypeText}！`);
      } else {
        const contentTypeText =
          contentType === "article"
            ? "文章"
            : contentType === "pin"
              ? "想法"
              : "回答";
        vscode.window.showErrorMessage(
          `收藏${contentTypeText}失败，可能是该收藏夹已有相同内容，换个收藏夹试试~`,
        );
      }
    } catch (error) {
      console.error("收藏内容时出错:", error);
      vscode.window.showErrorMessage(
        `收藏失败: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * 处理智能伪装开关切换
   * @param enabled 是否启用智能伪装
   */
  private static async handleToggleDisguise(enabled: boolean): Promise<void> {
    try {
      const config = vscode.workspace.getConfiguration("zhihu-fisher");
      await config.update(
        "enableDisguise",
        enabled,
        vscode.ConfigurationTarget.Global,
      );

      vscode.window.showInformationMessage(
        `智能伪装功能已${enabled ? "启用" : "禁用"}`,
      );
    } catch (error) {
      console.error("切换智能伪装功能时出错:", error);
      vscode.window.showErrorMessage(
        `设置失败: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * 处理侧边栏伪装开关切换
   * @param enabled 是否启用侧边栏伪装
   */
  private static async handleToggleSidebarDisguise(
    enabled: boolean,
  ): Promise<void> {
    try {
      const config = vscode.workspace.getConfiguration("zhihu-fisher");
      await config.update(
        "sidebarDisguiseEnabled",
        enabled,
        vscode.ConfigurationTarget.Global,
      );

      vscode.window.showInformationMessage(
        `侧边栏伪装功能已${enabled ? "启用" : "禁用"}`,
      );
    } catch (error) {
      console.error("切换侧边栏伪装功能时出错:", error);
      vscode.window.showErrorMessage(
        `设置失败: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * 处理关注列表过滤赞同内容开关切换
   * @param enabled 是否隐藏关注列表中的赞同内容
   */
  private static async handleToggleHideFollowUpVotes(
    enabled: boolean,
  ): Promise<void> {
    try {
      const config = vscode.workspace.getConfiguration("zhihu-fisher");
      await config.update(
        "hideFollowUpVotes",
        enabled,
        vscode.ConfigurationTarget.Global,
      );

      vscode.window.showInformationMessage(
        `关注列表已${enabled ? "隐藏" : "显示"}赞同内容，重新加载关注列表后生效`,
      );
    } catch (error) {
      console.error("切换关注列表过滤设置时出错:", error);
      vscode.window.showErrorMessage(
        `设置失败: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * 处理回答内容过滤设置
   * @param filterMode 过滤模式 ('all'|'unread'|'read')
   */
  private static async handleSetAnswersFilter(
    filterMode: string,
  ): Promise<void> {
    try {
      const config = vscode.workspace.getConfiguration("zhihu-fisher");
      await config.update(
        "hideVotedAnswers",
        filterMode,
        vscode.ConfigurationTarget.Global,
      );

      const modeText =
        {
          all: "全部展示",
          unread: "仅展示未读（点赞/点踩都未点击）",
          read: "仅展示已读（点赞或点踩已点击）",
        }[filterMode] || filterMode;

      vscode.window.showInformationMessage(
        `回答内容过滤已设置为：${modeText}。重新打开问题详情页后生效`,
      );
    } catch (error) {
      console.error("设置回答内容过滤时出错:", error);
      vscode.window.showErrorMessage(
        `设置失败: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * 处理侧边栏伪装实时同步
   * @param enabled 是否启用侧边栏伪装
   */
  private static async handleSyncSidebarDisguise(
    enabled: boolean,
  ): Promise<void> {
    try {
      // 直接同步到侧边栏，不保存配置
      const sidebarManager = SidebarDisguiseManager.getInstance();

      if (enabled) {
        await sidebarManager.showDisguiseViews();
      } else {
        await sidebarManager.showNormalViews();
      }

      console.log(`侧边栏伪装状态已同步: ${enabled ? "启用" : "禁用"}`);
    } catch (error) {
      console.error("同步侧边栏伪装状态时出错:", error);
    }
  }

  // 防抖标志：记录正在执行伪装切换的webview ID
  private static togglingDisguiseWebviews = new Set<string>();

  /**
   * 处理手动代码伪装切换（快捷键或工具栏按钮触发）
   * @param webviewId WebView ID
   * @param action 操作类型: 'show' 或 'hide'
   */
  private static async handleManualDisguiseToggle(
    webviewId: string,
    action: "show" | "hide",
  ): Promise<void> {
    const webviewItem = Store.webviewMap.get(webviewId);
    if (!webviewItem) {
      return;
    }

    // 防抖检查：如果该webview正在执行伪装切换，忽略新的请求
    if (this.togglingDisguiseWebviews.has(webviewId)) {
      console.log(`WebView ${webviewId} 正在执行伪装切换，忽略重复请求`);
      return;
    }

    // 标记为正在切换
    this.togglingDisguiseWebviews.add(webviewId);

    // 检查是否开启了智能伪装模式
    const config = vscode.workspace.getConfiguration("zhihu-fisher");
    const enableDisguise = config.get<boolean>("enableDisguise", false);
    const enableSideBarDisguise = config.get<boolean>(
      "sidebarDisguiseEnabled",
      false,
    );

    if (!enableDisguise) {
      // 未开启智能伪装，提示用户
      const result = await vscode.window.showInformationMessage(
        "代码伪装功能需要先开启智能伪装模式，是否现在开启？",
        "开启",
        "取消",
      );

      if (result === "开启") {
        // 开启智能伪装
        await config.update(
          "enableDisguise",
          true,
          vscode.ConfigurationTarget.Global,
        );
        vscode.window.showInformationMessage("已开启智能伪装模式");
        // 继续执行伪装操作
      } else {
        // 用户取消，不执行伪装，解除防抖锁定
        this.togglingDisguiseWebviews.delete(webviewId);
        return;
      }
    }

    const panel = webviewItem.webviewPanel;

    if (action === "show") {
      // 显示伪装前，检查webview是否处于激活状态
      // 如果已经失焦，则不执行手动显示伪装（因为失焦时会自动触发智能伪装）
      if (!panel.active) {
        console.log(`WebView ${webviewId} 已失焦，取消手动显示伪装操作`);
        this.togglingDisguiseWebviews.delete(webviewId);
        return;
      }

      // 显示伪装 - 修改标题、图标并显示伪装界面
      WebviewManager.disguiseWebviewAppearance(webviewId);

      if (enableSideBarDisguise) {
        // 同时触发侧边栏伪装
        try {
          const sidebarManager = SidebarDisguiseManager.getInstance();
          await sidebarManager.onWebViewDisguised();
        } catch (error) {
          console.error("触发侧边栏伪装失败:", error);
        }
      } else {
        console.log(
          `WebView ${webviewId} 手动显示伪装操作取消，侧边栏伪装未触发`,
        );
      }
    } else {
      // 隐藏伪装前，检查webview是否处于激活状态
      // 如果已经失焦，则不执行手动隐藏伪装（因为失焦时会自动触发智能伪装）
      if (!panel.active) {
        console.log(`WebView ${webviewId} 已失焦，取消手动隐藏伪装操作`);
        this.togglingDisguiseWebviews.delete(webviewId);
        return;
      }

      // 隐藏伪装 - 恢复标题和图标，并隐藏伪装界面（这里会发送postMessage给前端）
      WebviewManager.restoreWebviewAppearance(webviewId);
    }

    // 动画完成后解除防抖锁定（总时长：1000ms欢迎消息 + 300ms动画）
    setTimeout(
      () => {
        this.togglingDisguiseWebviews.delete(webviewId);
      },
      action === "hide" ? 1300 : 300,
    );
  }

  /** 处理投票请求 */
  private static async handleVoteContent(
    webviewId: string,
    contentId: string,
    voteValue: string | number,
    contentType: "answer" | "article" | "thought",
  ): Promise<void> {
    const webviewItem = Store.webviewMap.get(webviewId);
    if (!webviewItem) {
      return;
    }

    try {
      if (contentType === "answer") {
        // 处理回答投票
        const voteType = voteValue as "up" | "down" | "neutral";

        // 找到对应的回答
        const currentAnswerIndex = webviewItem.article.currentAnswerIndex;
        const currentAnswer =
          webviewItem.article.answerList[currentAnswerIndex];

        if (!currentAnswer || currentAnswer.id !== contentId) {
          console.error("找不到对应的回答:", contentId);
          return;
        }

        // 设置投票状态
        currentAnswer.isVoting = true;
        this.updateWebview(webviewId);

        // 调用API
        const result = await ZhihuApiService.voteAnswer(contentId, voteType);

        // 更新回答状态
        if (result.success) {
          currentAnswer.voteStatus = voteType;
          currentAnswer.likeCount =
            result.voteup_count || result.up_count || currentAnswer.likeCount;

          vscode.window.showInformationMessage(
            `投票成功: ${
              voteType === "up"
                ? "赞同"
                : voteType === "down"
                  ? "不赞同"
                  : "中立"
            }`,
          );
        } else {
          vscode.window.showErrorMessage("投票失败，请稍后重试");
        }
      } else if (contentType === "article") {
        // 处理文章投票
        const voting = voteValue as 1 | -1 | 0;

        // 设置投票状态
        webviewItem.article.isVoting = true;
        this.updateWebview(webviewId);

        // 调用API
        const result = await ZhihuApiService.voteArticle(contentId, voting);

        // 更新文章状态
        if (result.success) {
          webviewItem.article.voteStatus = voting;
          webviewItem.article.likeCount =
            result.voteup_count ||
            result.up_count ||
            webviewItem.article.likeCount;

          const voteText =
            voting === 1 ? "赞同" : voting === -1 ? "不赞同" : "中立";
          vscode.window.showInformationMessage(`投票成功: ${voteText}`);
        } else {
          vscode.window.showErrorMessage("投票失败，请稍后重试");
        }
      } else if (contentType === "thought") {
        // 处理想法点赞（想法只有点赞和取消点赞，没有不赞同）
        const isLike = voteValue === 1 || voteValue === "up";

        // 设置投票状态
        webviewItem.article.isVoting = true;
        this.updateWebview(webviewId);

        // 调用API
        const result = await ZhihuApiService.voteThought(contentId, isLike);

        // 更新想法状态
        if (result.success || result.reaction_state !== undefined) {
          // 判断是否已点赞
          const isLiked = result.is_liked || result.reaction_state || false;

          // 更新点赞数量
          let newLikeCount = webviewItem.article.likeCount || 0;
          if (result.liked_count !== undefined) {
            newLikeCount = result.liked_count;
          } else if (result.up_count !== undefined) {
            newLikeCount = result.up_count;
          } else if (result.reaction_count !== undefined) {
            newLikeCount = result.reaction_count;
          } else {
            // 如果API没有返回新的点赞数，手动计算
            if (isLike && !isLiked) {
              // 点赞失败，保持原值
            } else if (isLike && isLiked) {
              // 点赞成功，+1
              newLikeCount = Math.max(0, newLikeCount + 1);
            } else if (!isLike && !isLiked) {
              // 取消点赞成功，-1
              newLikeCount = Math.max(0, newLikeCount - 1);
            }
          }

          // 更新投票状态：1表示已点赞，0表示未点赞
          webviewItem.article.voteStatus = isLiked ? 1 : 0;
          webviewItem.article.likeCount = newLikeCount;

          // 同时更新answerList中的想法数据（因为想法被当作answer存储）
          if (webviewItem.article.answerList.length > 0) {
            const thoughtAnswer = webviewItem.article.answerList[0];
            thoughtAnswer.voteStatus = isLiked ? "up" : "neutral";
            thoughtAnswer.likeCount = newLikeCount;
          }

          vscode.window.showInformationMessage(
            `${isLike ? "点赞" : "取消点赞"}成功`,
          );
        } else {
          vscode.window.showErrorMessage("操作失败，请稍后重试");
        }
      }
    } catch (error: any) {
      console.error("投票时出错:", error);

      // 检查是否是评论关闭的错误
      if (error.message?.includes("403")) {
        vscode.window.showErrorMessage("无法投票：可能需要登录或权限不足");
      } else {
        vscode.window.showErrorMessage("投票失败，请检查网络连接和Cookie设置");
      }
    } finally {
      // 重置投票状态
      if (contentType === "answer") {
        const currentAnswerIndex = webviewItem.article.currentAnswerIndex;
        const currentAnswer =
          webviewItem.article.answerList[currentAnswerIndex];
        if (currentAnswer) {
          currentAnswer.isVoting = false;
        }
      } else {
        webviewItem.article.isVoting = false;
      }

      // 更新界面
      this.updateWebview(webviewId);
    }
  }

  /**
   * 处理评论点赞
   * @param webviewId WebView的ID
   * @param commentId 评论ID
   * @param isLike 是否点赞（true=点赞，false=取消点赞）
   */
  private static async handleLikeComment(
    webviewId: string,
    commentId: string,
    isLike: boolean,
  ): Promise<void> {
    const webviewItem = Store.webviewMap.get(webviewId);
    if (!webviewItem) {
      return;
    }

    try {
      console.log(`${isLike ? "点赞" : "取消点赞"}评论: ${commentId}`);

      // 调用API
      const result = await ZhihuApiService.likeComment(commentId, isLike);

      if (result.success || result) {
        // 更新评论的点赞状态
        this.updateCommentLikeStatus(webviewItem, commentId, isLike);

        // 发送成功消息到前端
        webviewItem.webviewPanel.webview.postMessage({
          command: "likeCommentSuccess",
          commentId: commentId,
          isLike: isLike,
        });

        console.log(`评论${isLike ? "点赞" : "取消点赞"}成功`);
      } else {
        throw new Error("点赞失败");
      }
    } catch (error: any) {
      console.error("评论点赞时出错:", error);

      // 发送失败消息到前端
      webviewItem.webviewPanel.webview.postMessage({
        command: "likeCommentFailed",
        commentId: commentId,
        isLike: isLike,
        error: error.message || "点赞失败",
      });

      // 显示错误提示
      if (error.message?.includes("403")) {
        vscode.window.showErrorMessage("无法点赞评论：可能需要登录或权限不足");
      } else {
        vscode.window.showErrorMessage(
          `评论点赞失败: ${error.message || "请检查网络连接和Cookie设置"}`,
        );
      }
    }
  }

  /**
   * 更新评论的点赞状态
   * @param webviewItem WebView项
   * @param commentId 评论ID
   * @param isLike 是否点赞
   */
  private static updateCommentLikeStatus(
    webviewItem: WebViewItem,
    commentId: string,
    isLike: boolean,
  ): void {
    const currentAnswerIndex = webviewItem.article.currentAnswerIndex;
    const currentAnswer = webviewItem.article.answerList[currentAnswerIndex];

    if (!currentAnswer || !currentAnswer.commentList) {
      return;
    }

    // 递归查找并更新评论
    const updateComment = (comments: any[]): boolean => {
      for (const comment of comments) {
        if (Number(comment.id) === Number(commentId)) {
          // 同时更新 liked 和 is_liked 字段
          comment.liked = isLike;
          comment.is_liked = isLike;
          // 更新点赞数
          comment.vote_count = (comment.vote_count || 0) + (isLike ? 1 : -1);
          if (comment.vote_count < 0) {
            comment.vote_count = 0;
          }
          return true;
        }

        // 检查子评论
        if (comment.child_comments && comment.child_comments.length > 0) {
          if (updateComment(comment.child_comments)) {
            return true;
          }
        }

        // 检查所有子评论
        if (
          comment.total_child_comments &&
          comment.total_child_comments.length > 0
        ) {
          if (updateComment(comment.total_child_comments)) {
            return true;
          }
        }
      }
      return false;
    };

    updateComment(currentAnswer.commentList);
  }

  /**
   * 处理回答排序切换
   * 优先切换到已存在的页面，如果不存在则在当前页面刷新
   */
  private static async handleSwitchAnswerSort(
    currentWebviewId: string,
    targetUrl: string,
    targetSortType: "default" | "updated",
  ): Promise<void> {
    try {
      console.log(
        `handleSwitchAnswerSort 调用: targetSortType=${targetSortType}, targetUrl=${targetUrl}`,
      );

      const currentWebview = Store.webviewMap.get(currentWebviewId);
      if (!currentWebview) {
        console.error("当前WebView不存在");
        return;
      }

      const currentWebviewArticle = currentWebview.article;

      // 从URL创建LinkItem
      const linkItem = this.createLinkItemFromUrl(targetUrl);
      if (!linkItem) {
        vscode.window.showErrorMessage("无法解析知乎链接");
        return;
      }

      console.log(
        `linkItem创建成功: id=${linkItem.id}, sortType=${linkItem.sortType}`,
      );

      // 生成目标排序方式的webviewId
      // 注意：这里使用传入的targetSortType参数，而不是linkItem中的sortType
      const sortTypeParam =
        targetSortType === "updated" ? "updated" : undefined;
      console.log(`生成目标webviewId参数: sortTypeParam=${sortTypeParam}`);

      const targetWebviewId = WebViewUtils.generateUniqueWebViewId(
        linkItem.id,
        currentWebview.sourceType,
        linkItem.type === "article" ? "article" : "answer",
        undefined,
        currentWebview.collectionId,
        sortTypeParam,
      );

      console.log(
        `排序切换: 当前=${currentWebviewId}, 目标=${targetWebviewId}, 目标排序=${targetSortType}`,
      );

      // 检查目标排序的页面是否已存在
      const existingView = Store.webviewMap.get(targetWebviewId);

      if (existingView) {
        // 如果已存在，直接切换过去
        console.log("目标排序页面已存在，切换过去");
        existingView.webviewPanel.reveal();
      } else {
        // 如果不存在，创建新页面显示目标排序
        console.log("目标排序页面不存在，创建新页面");

        // 更新linkItem的sortType以匹配目标排序
        linkItem.sortType =
          targetSortType === "updated" ? "updated" : undefined;

        // 设置linkItem的标题和摘要
        linkItem.title = currentWebviewArticle.title;
        linkItem.excerpt = currentWebviewArticle.excerpt;

        // 调用openWebview创建新的webview
        await this.openWebview(
          linkItem,
          currentWebview.sourceType,
          currentWebview.collectionId,
        );
      }
    } catch (error) {
      console.error("切换排序时出错:", error);
      vscode.window.showErrorMessage("切换排序失败");
    }
  }

  /** 处理在VSCode中打开知乎链接的请求 */
  private static async handleOpenZhihuLink(url: string): Promise<void> {
    try {
      // 作者主页走专门的作者页，不要当成内容页处理
      const peopleMatch = url.match(/zhihu\.com\/people\/([^/?#]+)/);
      if (peopleMatch) {
        await vscode.commands.executeCommand(
          "zhihu-fisher.openAuthorPage",
          `https://www.zhihu.com/people/${peopleMatch[1]}`,
        );
        return;
      }

      // 从URL创建LinkItem
      const linkItem = this.createLinkItemFromUrl(url);
      if (linkItem) {
        // 根据URL类型判断sourceType
        let sourceType: "inner-link" | "thought" = "inner-link";

        // 如果是想法链接，使用thought作为sourceType
        if (url.includes("/pin/")) {
          sourceType = "thought";
        }

        // 调用openWebview方法在VSCode中打开
        await this.openWebview(linkItem, sourceType);
      } else {
        vscode.window.showErrorMessage("无法解析知乎链接");
        // 如果无法解析链接，尝试直接在浏览器中打开
        const uri = vscode.Uri.parse(url);
        const success = await vscode.env.openExternal(uri);
        if (!success) {
          vscode.window.showErrorMessage("无法打开知乎链接，请检查链接格式");
        }
      }
    } catch (error) {
      console.error("打开知乎链接时出错:", error);
      vscode.window.showErrorMessage("打开知乎链接失败");
    }
  }

  /** 公共方法：从URL打开知乎链接 */
  static async openZhihuUrlInWebview(url: string): Promise<void> {
    await this.handleOpenZhihuLink(url);
  }

  /** 从URL创建LinkItem */
  private static createLinkItemFromUrl(url: string): LinkItem | null {
    try {
      const urlObj = new URL(url);
      const hostname = urlObj.hostname.toLowerCase();
      const pathname = urlObj.pathname;

      let id = "";
      let title = "知乎内容";
      let type: "question" | "article" = "question";

      if (hostname === "www.zhihu.com") {
        // 处理想法页面
        const pinMatch = pathname.match(/^\/pin\/(\d+)/);
        if (pinMatch) {
          id = pinMatch[1];
          title = `知乎想法 ${id}`;
          type = "question"; // 想法也使用question类型，通过sourceType区分

          return {
            id: `thought-${id}`,
            url: url,
            title: title,
            excerpt: "正在加载想法中，请稍后~",
            type: type,
          };
        }

        // 处理问题页面
        const questionMatch = pathname.match(/^\/question\/(\d+)/);
        const answerMatch = pathname.match(/^\/question\/\d+\/answer\/(\d+)/);

        // 检测是否是按时间排序的URL
        const isTimeSorted = pathname.includes("/answers/updated");

        if (questionMatch) {
          id = questionMatch[1];
          title = `知乎问题 ${id}`;
          type = "question";

          // 如果是特定回答，设置answerUrl
          if (answerMatch) {
            return {
              id: id,
              url: `https://www.zhihu.com/question/${id}`,
              title: `知乎回答 ${answerMatch[1]}`,
              excerpt: "正在加载回答中，请稍后~",
              type: type,
              answerUrl: url, // 保存特定回答的URL
              sortType: isTimeSorted ? "updated" : undefined, // 添加排序类型
            };
          }
        }
      } else if (hostname === "zhuanlan.zhihu.com") {
        // 处理文章页面
        const articleMatch = pathname.match(/^\/p\/(\d+)/);
        if (articleMatch) {
          id = articleMatch[1];
          title = `知乎文章 ${id}`;
          type = "article";
        }
      }

      if (id) {
        // 检测是否是按时间排序的URL（针对问题类型）
        const isTimeSorted =
          type === "question" && pathname.includes("/answers/updated");

        return {
          id: id,
          url: url,
          title: title,
          excerpt: "正在加载中，请稍后~",
          type: type,
          sortType: isTimeSorted ? "updated" : undefined, // 添加排序类型
        };
      }

      return null;
    } catch (error) {
      console.error("解析URL时出错:", error);
      return null;
    }
  }

  /**
   * 处理更新选择的伪装类型
   * @param selectedTypes 用户选择的伪装类型数组
   */
  private static async handleUpdateSelectedDisguiseTypes(
    selectedTypes: string[],
  ): Promise<void> {
    try {
      const config = vscode.workspace.getConfiguration("zhihu-fisher");
      await config.update(
        "selectedDisguiseTypes",
        selectedTypes,
        vscode.ConfigurationTarget.Global,
      );

      console.log(
        `伪装类型已更新: ${
          selectedTypes.length > 0 ? selectedTypes.join(", ") : "使用全部类型"
        }`,
      );
    } catch (error) {
      console.error("更新伪装类型时出错:", error);
      vscode.window.showErrorMessage(
        `设置失败: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * 处理预览伪装效果
   * @param webviewId WebView的ID
   * @param selectedTypes 选择的伪装类型
   */
  private static async handlePreviewDisguise(
    webviewId: string,
    selectedTypes: string[],
  ): Promise<void> {
    try {
      // 临时更新配置以进行预览
      const config = vscode.workspace.getConfiguration("zhihu-fisher");
      const originalTypes = config.get<string[]>("selectedDisguiseTypes", []);

      // 临时设置选择的类型
      await config.update(
        "selectedDisguiseTypes",
        selectedTypes,
        vscode.ConfigurationTarget.Global,
      );

      // 清除当前缓存并生成新的伪装
      DisguiseManager.clearDisguiseCache(webviewId);
      const newDisguise = DisguiseManager.getRandomDisguise(webviewId);

      // 获取WebView面板并更新标题和图标
      const webviewItem = Store.webviewMap.get(webviewId);
      if (webviewItem && webviewItem.webviewPanel) {
        webviewItem.webviewPanel.title = newDisguise.title;
        webviewItem.webviewPanel.iconPath = newDisguise.iconPath;
      }

      // 恢复原始配置
      await config.update(
        "selectedDisguiseTypes",
        originalTypes,
        vscode.ConfigurationTarget.Global,
      );

      vscode.window.showInformationMessage(
        `伪装预览: 当前页面已伪装为"${newDisguise.title}"`,
      );
    } catch (error) {
      console.error("预览伪装效果时出错:", error);
      vscode.window.showErrorMessage(
        `预览失败: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * 解析问题详情内容（点击"显示全部"按钮获取完整内容）
   * @param webviewId WebView的ID
   * @param page Puppeteer页面实例
   */
  private static async parseQuestionDetail(
    webviewId: string,
    page: Puppeteer.Page,
  ): Promise<void> {
    const webviewItem = Store.webviewMap.get(webviewId);
    if (!webviewItem) {
      return;
    }

    try {
      // 检查是否存在"显示全部"按钮并点击
      const expandButtonExists = await page.evaluate(() => {
        const expandButton = document.querySelector(
          ".QuestionRichText-more",
        ) as HTMLButtonElement;

        if (expandButton && expandButton.textContent?.includes("显示全部")) {
          expandButton.click();
          return true;
        }
        return false;
      });

      if (expandButtonExists) {
        console.log('找到"显示全部"按钮，已点击展开');
        // 等待内容加载
        await new Promise((resolve) => setTimeout(resolve, 1000));
      } else {
        console.log('未找到"显示全部"按钮，使用当前显示的内容');
      }

      // 提取问题详情内容
      const questionDetail = await page.evaluate(() => {
        // 优先查找展开后的完整内容
        const expandedContent = document.querySelector(
          ".QuestionRichText .RichText.ztext",
        );

        if (expandedContent) {
          return expandedContent.innerHTML;
        }

        // 如果没有展开内容，使用收缩状态的内容
        const collapsedContent = document.querySelector(
          '.QuestionRichText--collapsed span[itemprop="text"]',
        );

        if (collapsedContent) {
          return collapsedContent.innerHTML;
        }

        // 最后尝试获取任何问题描述内容
        const anyContent = document.querySelector(
          '.QuestionRichText span[itemprop="text"]',
        );

        return anyContent ? anyContent.innerHTML : "";
      });

      if (questionDetail) {
        // 使用 ContentProcessor 统一处理问题详情内容，与 question-detail.ts renderModal() 保持一致
        const config = vscode.workspace.getConfiguration("zhihu-fisher");
        const mediaDisplayMode = config.get<string>(
          "mediaDisplayMode",
          "normal",
        );
        let processedDetail = ContentProcessor.processContent(
          questionDetail,
          { mediaDisplayMode },
          false,
        );

        // 额外的 cheerio 后处理（与 question-detail.ts renderModal() 保持一致）
        const $ = cheerio.load(processedDetail);
        $("a.LinkCard").each((_, elem) => {
          const dataText = $(elem).attr("data-text") || "";
          $(elem).empty().text(dataText);
        });
        $("p").each((_, elem) => {
          const dataText = $(elem).text().trim();
          if (!dataText) {
            $(elem).remove();
          }
        });
        processedDetail = $.html();

        // 存储处理后的内容
        webviewItem.article.questionDetail = processedDetail;
        console.log("成功提取并处理问题详情内容");

        // 通过 postMessage 更新前端的问题详情内容（发送处理后的版本）
        webviewItem.webviewPanel.webview.postMessage({
          command: "updateQuestionDetail",
          data: {
            questionDetail: processedDetail,
          },
        });
      } else {
        console.log("未找到问题详情内容");
      }
    } catch (error) {
      console.error("解析问题详情时出错:", error);
    }
  }

  /**
   * 处理关注作者请求
   * @param webviewId WebView的ID
   * @param authorId 作者ID
   */
  private static async handleFollowAuthor(
    webviewId: string,
    authorId: string,
  ): Promise<void> {
    const webviewItem = Store.webviewMap.get(webviewId);
    if (!webviewItem) {
      return;
    }

    try {
      // 调用API关注用户
      await ZhihuApiService.followUser(authorId);

      // 更新Store中所有回答的作者关注状态
      webviewItem.article.answerList.forEach((answer) => {
        if (answer.author.id === authorId) {
          answer.author.isFollowing = true;
        }
      });

      // 通知前端更新状态
      webviewItem.webviewPanel.webview.postMessage({
        command: "updateAuthorFollowStatus",
        authorId: authorId,
        isFollowing: true,
      });

      vscode.window.showInformationMessage("已关注该作者");
    } catch (error) {
      console.error("关注作者时出错:", error);
      vscode.window.showErrorMessage(
        `关注失败: ${error instanceof Error ? error.message : String(error)}`,
      );

      // 通知前端恢复状态
      webviewItem.webviewPanel.webview.postMessage({
        command: "updateAuthorFollowStatus",
        authorId: authorId,
        isFollowing: false,
      });
    }
  }

  /**
   * 处理获取导出统计信息请求
   * @param webviewId WebView的ID
   */
  private static async handleGetExportStats(webviewId: string): Promise<void> {
    const webviewItem = Store.webviewMap.get(webviewId);
    if (!webviewItem) {
      return;
    }

    try {
      // 统计回答数量
      const answerCount = webviewItem.article.answerList.length;

      // 统计评论数量（从已加载的回答中统计）
      let commentCount = 0;
      webviewItem.article.answerList.forEach((answer) => {
        // commentList包含了已加载的评论
        commentCount += answer.commentList.length;
        // 统计子评论（优先使用 total_child_comments，如果没有则使用 child_comments）
        answer.commentList.forEach((comment) => {
          const childComments =
            comment.total_child_comments &&
            Array.isArray(comment.total_child_comments)
              ? comment.total_child_comments
              : comment.child_comments && Array.isArray(comment.child_comments)
                ? comment.child_comments
                : [];
          commentCount += childComments.length;
        });
      });

      // 发送统计信息到前端
      webviewItem.webviewPanel.webview.postMessage({
        command: "displayExportModal",
        stats: {
          answerCount,
          commentCount,
        },
      });
    } catch (error) {
      console.error("获取导出统计信息失败:", error);
      vscode.window.showErrorMessage(
        `获取统计信息失败: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /**
   * 处理导出Markdown请求
   * @param webviewId WebView的ID
   */
  private static async handleExportMarkdown(webviewId: string): Promise<void> {
    const webviewItem = Store.webviewMap.get(webviewId);
    if (!webviewItem) {
      return;
    }

    try {
      vscode.window.showInformationMessage("正在生成 Markdown 文件...");

      // 生成Markdown内容
      const markdown = this.generateMarkdownContent(webviewItem);

      // 生成文件名（使用标题，移除特殊字符）
      const fileName = webviewItem.article.title
        .replace(/[<>:"/\\|?*]/g, "_")
        .substring(0, 100);

      // 获取工作区路径
      const workspaceFolders = vscode.workspace.workspaceFolders;
      if (!workspaceFolders || workspaceFolders.length === 0) {
        // 如果没有工作区，让用户选择保存位置
        const uri = await vscode.window.showSaveDialog({
          defaultUri: vscode.Uri.file(`${fileName}.md`),
          filters: {
            Markdown: ["md"],
          },
        });

        if (uri) {
          await vscode.workspace.fs.writeFile(
            uri,
            Buffer.from(markdown, "utf8"),
          );
          vscode.window.showInformationMessage(
            `✅ Markdown文件已导出: ${uri.fsPath}`,
          );
          // 打开文件
          await vscode.window.showTextDocument(uri);
        }
      } else {
        // 保存到工作区根目录
        const filePath = vscode.Uri.joinPath(
          workspaceFolders[0].uri,
          `${fileName}.md`,
        );
        await vscode.workspace.fs.writeFile(
          filePath,
          Buffer.from(markdown, "utf8"),
        );
        vscode.window.showInformationMessage(
          `✅ Markdown文件已导出: ${filePath.fsPath}`,
        );
        // 打开文件
        await vscode.window.showTextDocument(filePath);
      }
    } catch (error) {
      console.error("导出Markdown失败:", error);
      vscode.window.showErrorMessage(
        `导出失败: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * 生成Markdown内容
   * @param webviewItem WebView项
   */
  private static generateMarkdownContent(webviewItem: WebViewItem): string {
    let markdown = "";

    // 添加标题
    markdown += `# ${webviewItem.article.title}\n\n`;

    // 添加元信息
    markdown += `> 📅 导出时间: ${new Date().toLocaleString("zh-CN")}\n`;
    markdown += `> 🔗 原文链接: ${webviewItem.url}\n`;
    markdown += `> 📊 已加载回答数: ${webviewItem.article.answerList.length}\n\n`;

    // 添加问题详情（如果有）
    if (webviewItem.article.questionDetail) {
      markdown += "## 问题详情\n\n";
      markdown += this.htmlToMarkdown(webviewItem.article.questionDetail);
      markdown += "\n\n";
    }

    // 添加分隔线
    markdown += "---\n\n";

    // 遍历所有回答
    webviewItem.article.answerList.forEach((answer, index) => {
      // 回答标题和URL
      markdown += `## 回答 ${index + 1}\n\n`;
      if (answer.url) {
        markdown += `> 🔗 回答链接: [${answer.url}](${answer.url})\n\n`;
      }

      // 作者信息
      if (answer.author) {
        markdown += `**👤 作者:** [${answer.author.name || "未知作者"}](${
          answer.author.url || ""
        })\n\n`;
        if (answer.author.signature) {
          markdown += `> ${answer.author.signature}\n\n`;
        }
      }

      // 元信息
      if (answer.likeCount !== undefined || answer.commentCount !== undefined) {
        markdown += "**📊 数据:**\n";
        if (answer.likeCount !== undefined) {
          markdown += `- 👍 点赞: ${answer.likeCount}\n`;
        }
        if (answer.commentCount !== undefined) {
          markdown += `- 💬 评论: ${answer.commentCount}\n`;
        }
        if (answer.publishTime) {
          markdown += `- 📅 发布: ${answer.publishTime}\n`;
        }
        if (answer.updateTime && answer.updateTime !== answer.publishTime) {
          markdown += `- ✏️ 更新: ${answer.updateTime}\n`;
        }
        markdown += "\n";
      }

      // 回答内容
      markdown += "### 回答内容\n\n";
      if (answer.content) {
        markdown += this.htmlToMarkdown(answer.content);
      }
      markdown += "\n\n";

      // 评论（如果已加载）
      if (answer.commentList && answer.commentList.length > 0) {
        markdown += `### 💬 评论区 (${answer.commentList.length}条)\n\n`;

        answer.commentList.forEach((comment, commentIndex) => {
          markdown += `#### 评论 ${commentIndex + 1}\n\n`;
          markdown += `**${comment.author?.name || "匿名用户"}**`;
          if (comment.created_time) {
            const timeStr = new Date(
              comment.created_time * 1000,
            ).toLocaleString("zh-CN");
            markdown += ` · ${timeStr}`;
          }
          if (comment.vote_count) {
            markdown += ` · 👍 ${comment.vote_count}`;
          }
          markdown += "\n\n";
          markdown += `${comment.content || ""}\n\n`;

          // 子评论（回复）
          // 优先使用 total_child_comments（用户手动加载的），如果没有则使用 child_comments（API初始返回的）
          const childComments =
            comment.total_child_comments &&
            comment.total_child_comments.length > 0
              ? comment.total_child_comments
              : comment.child_comments && comment.child_comments.length > 0
                ? comment.child_comments
                : [];

          if (childComments.length > 0) {
            markdown += `**↳ 回复 (${childComments.length}条):**\n\n`;
            childComments.forEach((childComment) => {
              markdown += `  - **${childComment.author?.name || "匿名用户"}**`;
              if (childComment.created_time) {
                const childTimeStr = new Date(
                  childComment.created_time * 1000,
                ).toLocaleString("zh-CN");
                markdown += ` · ${childTimeStr}`;
              }
              if (childComment.vote_count) {
                markdown += ` · 👍 ${childComment.vote_count}`;
              }
              markdown += "\n";
              markdown += `    ${childComment.content || ""}\n\n`;
            });
          }
        });
      }

      // 回答之间的分隔线
      if (index < webviewItem.article.answerList.length - 1) {
        markdown += "---\n\n";
      }
    });

    // 添加页脚
    markdown += "\n---\n\n";
    markdown += `> 📝 本文件由 [知乎摸鱼插件](https://github.com/crispyChicken999/zhihu-fisher-vscode) 导出\n\n`;
    markdown += `> 💡 提示: 您可以将此文件发送给 AI 工具进行分析总结\n\n`;

    // 添加免责声明
    markdown += "## ⚠️ 免责声明\n\n";
    markdown +=
      "1. **内容版权**: 本文件中的所有内容（包括问题、回答、评论等）版权归知乎平台及原作者所有。本工具仅提供技术手段导出您已在知乎平台上可见的公开内容，用于个人学习、研究和备份目的。\n\n";
    markdown +=
      "2. **使用限制**: 导出的内容仅供个人非商业用途使用。未经原作者授权，请勿将导出内容用于任何商业用途、二次发布、转载或其他可能侵犯原作者权益的行为。\n\n";
    markdown +=
      "3. **责任声明**: 使用本工具导出内容的用户应自行承担因使用导出内容而产生的一切法律责任。本工具开发者不对用户使用导出内容的行为承担任何责任，包括但不限于因侵犯知识产权、违反平台规则等引起的任何纠纷或损失。\n\n";
    markdown +=
      "4. **合规使用**: 请遵守知乎平台的用户协议和相关法律法规，尊重原创作者的知识产权。如需引用或转载内容，请务必标注来源并获得原作者授权。\n\n";
    markdown +=
      "5. **数据准确性**: 导出的内容为导出时刻的快照，可能与当前知乎平台上的实际内容存在差异。本工具不保证导出内容的完整性和准确性。\n\n";
    markdown += `6. **开源协议**: 本工具遵循开源协议，使用即表示您同意上述条款。更多信息请访问: https://github.com/crispyChicken999/zhihu-fisher-vscode\n\n`;

    return markdown;
  }

  /**
   * 简单的HTML转Markdown转换
   * @param html HTML内容
   */
  private static htmlToMarkdown(html: string): string {
    if (!html) {
      return "";
    }

    // 使用marked的反向转换，或者简单处理
    let text = html;

    // 移除script、style和noscript标签
    text = text.replace(/<script[^>]*>.*?<\/script>/gi, "");
    text = text.replace(/<style[^>]*>.*?<\/style>/gi, "");
    text = text.replace(/<noscript[^>]*>.*?<\/noscript>/gi, "");
    // 处理图片
    text = text.replace(
      /<img[^>]*src=["']([^"']*)["'][^>]*alt=["']([^"']*)["'][^>]*>/gi,
      "![$2]($1)",
    );
    text = text.replace(
      /<img[^>]*alt=["']([^"']*)["'][^>]*src=["']([^"']*)["'][^>]*>/gi,
      "![$1]($2)",
    );
    text = text.replace(/<img[^>]*src=["']([^"']*)["'][^>]*>/gi, "![图片]($1)");

    // 处理链接
    text = text.replace(
      /<a[^>]*href=["']([^"']*)["'][^>]*>([^<]*)<\/a>/gi,
      "[$2]($1)",
    );

    // 处理代码块
    text = text.replace(
      /<pre[^>]*><code[^>]*>([\s\S]*?)<\/code><\/pre>/gi,
      "\n```\n$1\n```\n",
    );
    text = text.replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, "\n```\n$1\n```\n");

    // 处理行内代码
    text = text.replace(/<code[^>]*>([^<]*)<\/code>/gi, "`$1`");

    // 处理标题
    text = text.replace(/<h1[^>]*>([^<]*)<\/h1>/gi, "\n# $1\n\n");
    text = text.replace(/<h2[^>]*>([^<]*)<\/h2>/gi, "\n## $1\n\n");
    text = text.replace(/<h3[^>]*>([^<]*)<\/h3>/gi, "\n### $1\n\n");
    text = text.replace(/<h4[^>]*>([^<]*)<\/h4>/gi, "\n#### $1\n\n");
    text = text.replace(/<h5[^>]*>([^<]*)<\/h5>/gi, "\n##### $1\n\n");
    text = text.replace(/<h6[^>]*>([^<]*)<\/h6>/gi, "\n###### $1\n\n");

    // 处理粗体和斜体
    text = text.replace(/<strong[^>]*>([^<]*)<\/strong>/gi, "**$1**");
    text = text.replace(/<b[^>]*>([^<]*)<\/b>/gi, "**$1**");
    text = text.replace(/<em[^>]*>([^<]*)<\/em>/gi, "*$1*");
    text = text.replace(/<i[^>]*>([^<]*)<\/i>/gi, "*$1*");

    // 处理列表
    text = text.replace(/<li[^>]*>([^<]*)<\/li>/gi, "- $1\n");
    text = text.replace(/<\/ul>/gi, "\n");
    text = text.replace(/<\/ol>/gi, "\n");
    text = text.replace(/<ul[^>]*>/gi, "\n");
    text = text.replace(/<ol[^>]*>/gi, "\n");

    // 处理段落和换行
    text = text.replace(/<p[^>]*>([\s\S]*?)<\/p>/gi, "$1\n\n");
    text = text.replace(/<br\s*\/?>/gi, "\n");
    text = text.replace(/<div[^>]*>([\s\S]*?)<\/div>/gi, "$1\n");

    // 移除所有剩余的HTML标签
    text = text.replace(/<[^>]+>/g, "");

    // 解码HTML实体
    text = text.replace(/&nbsp;/g, " ");
    text = text.replace(/&lt;/g, "<");
    text = text.replace(/&gt;/g, ">");
    text = text.replace(/&amp;/g, "&");
    text = text.replace(/&quot;/g, '"');
    text = text.replace(/&#39;/g, "'");

    // 清理多余的空行
    text = text.replace(/\n{3,}/g, "\n\n");
    text = text.trim();

    return text;
  }

  /**
   * 处理取消关注作者请求
   * @param webviewId WebView的ID
   * @param authorId 作者ID
   */
  private static async handleUnfollowAuthor(
    webviewId: string,
    authorId: string,
  ): Promise<void> {
    const webviewItem = Store.webviewMap.get(webviewId);
    if (!webviewItem) {
      return;
    }

    try {
      // 调用API取消关注用户
      await ZhihuApiService.unfollowUser(authorId);

      // 更新Store中所有回答的作者关注状态
      webviewItem.article.answerList.forEach((answer) => {
        if (answer.author.id === authorId) {
          answer.author.isFollowing = false;
        }
      });

      // 通知前端更新状态
      webviewItem.webviewPanel.webview.postMessage({
        command: "updateAuthorFollowStatus",
        authorId: authorId,
        isFollowing: false,
      });

      vscode.window.showInformationMessage("已取消关注");
    } catch (error) {
      console.error("取消关注作者时出错:", error);
      vscode.window.showErrorMessage(
        `取消关注失败: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );

      // 通知前端恢复状态
      webviewItem.webviewPanel.webview.postMessage({
        command: "updateAuthorFollowStatus",
        authorId: authorId,
        isFollowing: true,
      });
    }
  }

  /**
   * 处理点击 zhida 星星关键词，在 VSCode 内弹窗显示 AI 解释
   */
  private static async handleOpenZhidaPanel(
    webviewId: string,
    href: string,
  ): Promise<void> {
    const webviewItem = Store.webviewMap.get(webviewId);
    if (!webviewItem) {
      return;
    }

    // 先告诉前端显示加载状态
    webviewItem.webviewPanel.webview.postMessage({
      command: "zhidaResult",
      state: "loading",
      keyword: "",
    });

    // 获取 Puppeteer 页面
    const page = PuppeteerManager.getPageInstance(webviewId);
    if (!page || page.isClosed()) {
      webviewItem.webviewPanel.webview.postMessage({
        command: "zhidaResult",
        state: "error",
        error: "Puppeteer 页面不存在或已关闭，请确认文章页面已加载",
      });
      return;
    }

    try {
      const currentAnswer =
        webviewItem.article.answerList[webviewItem.article.currentAnswerIndex];
      const result = await ZhidaManager.fetchZhidaAnswer(
        page,
        href,
        currentAnswer?.url,
      );
      webviewItem.webviewPanel.webview.postMessage({
        command: "zhidaResult",
        state: result.success ? "success" : "error",
        keyword: result.keyword,
        answerHtml: result.answerHtml,
        error: result.error,
      });
    } catch (error: any) {
      webviewItem.webviewPanel.webview.postMessage({
        command: "zhidaResult",
        state: "error",
        error: `获取 AI 解释失败：${error?.message || String(error)}`,
      });
    }
  }

  /**
   * 处理点击 AI 总结按钮，在 VSCode 内弹窗显示 AI 总结内容
   */
  private static async handleZhidaSummarize(
    webviewId: string,
    answerId: string,
  ): Promise<void> {
    const webviewItem = Store.webviewMap.get(webviewId);
    if (!webviewItem) {
      return;
    }

    // 先告诉前端显示加载状态
    webviewItem.webviewPanel.webview.postMessage({
      command: "zhidaResult",
      state: "loading",
      keyword: "AI 总结",
    });

    const page = PuppeteerManager.getPageInstance(webviewId);
    if (!page || page.isClosed()) {
      webviewItem.webviewPanel.webview.postMessage({
        command: "zhidaResult",
        state: "error",
        keyword: "AI 总结",
        error: "Puppeteer 页面不存在或已关闭，请确认文章页面已加载",
      });
      return;
    }

    try {
      const sourceAnswer =
        webviewItem.article.answerList.find(
          (answer) => answer.id === answerId,
        ) ||
        webviewItem.article.answerList[webviewItem.article.currentAnswerIndex];
      const result = await ZhidaManager.fetchZhidaSummary(
        page,
        answerId,
        sourceAnswer?.url,
      );
      webviewItem.webviewPanel.webview.postMessage({
        command: "zhidaResult",
        state: result.success ? "success" : "error",
        keyword: result.keyword,
        answerHtml: result.answerHtml,
        error: result.error,
      });
    } catch (error: any) {
      webviewItem.webviewPanel.webview.postMessage({
        command: "zhidaResult",
        state: "error",
        keyword: "AI 总结",
        error: `获取 AI 总结失败：${error?.message || String(error)}`,
      });
    }
  }

  /**
   * 处理下载/另存为媒体文件
   */
  private static async handleDownloadMedia(
    url: string,
    type: string,
  ): Promise<void> {
    try {
      if (!url) {
        vscode.window.showErrorMessage("下载失败：无效的文件URL");
        return;
      }
      const uri = vscode.Uri.parse(url);
      const pathParts = uri.path.split("/");
      const rawFilename =
        pathParts[pathParts.length - 1] ||
        `media.${type === "video" ? "mp4" : "png"}`;
      const filename = rawFilename.split("?")[0];
      const defaultUri = vscode.Uri.joinPath(
        vscode.workspace.workspaceFolders?.[0]?.uri || vscode.Uri.file(""),
        filename,
      );
      const saveUri = await vscode.window.showSaveDialog({
        defaultUri,
        filters: { 所有文件: ["*"] },
        title: `保存${type === "video" ? "视频" : "图片"}`,
      });
      if (!saveUri) {
        return;
      }
      const https = await import("https");
      const http = await import("http");
      const httpModule = url.startsWith("https") ? https : http;
      const fileContent = await new Promise<Uint8Array>((resolve, reject) => {
        httpModule
          .get(
            url,
            { headers: { Referer: "https://www.zhihu.com/" } },
            (response) => {
              const chunks: Buffer[] = [];
              response.on("data", (chunk: Buffer) => chunks.push(chunk));
              response.on("end", () =>
                resolve(new Uint8Array(Buffer.concat(chunks))),
              );
              response.on("error", (err: Error) => reject(err));
            },
          )
          .on("error", (err: Error) => reject(err));
      });
      await vscode.workspace.fs.writeFile(saveUri, fileContent);
      vscode.window.showInformationMessage(`文件已保存: ${saveUri.fsPath}`);
    } catch (error: any) {
      console.error("下载文件失败:", error);
      vscode.window.showErrorMessage(
        `下载失败: ${error?.message || String(error)}`,
      );
    }
  }
}
