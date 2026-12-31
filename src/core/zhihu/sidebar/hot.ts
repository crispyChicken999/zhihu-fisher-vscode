import * as vscode from "vscode";
import * as cheerio from "cheerio";
import { Store } from "../../stores";
import { CookieManager } from "../cookie";
import { PuppeteerManager } from "../puppeteer";
import {
  ZhihuChallengeError,
  ZhihuRequest,
  ZhihuRequestTimeoutError,
} from "../request";
import { StatusTreeItem, TreeItem, LinkItem } from "../../types";
import { TooltipContents } from "../../utils/tooltip-contents";

/**
 * 侧边栏的知乎热榜-树数据提供者
 * 提供知乎热榜的数据，用于在侧边栏的树视图中显示
 */
export class sidebarHotListDataProvider
  implements vscode.TreeDataProvider<TreeItem>
{
  private _onDidChangeTreeData: vscode.EventEmitter<
    TreeItem | undefined | null | void
  > = new vscode.EventEmitter<TreeItem | undefined | null | void>();
  readonly onDidChangeTreeData: vscode.Event<
    TreeItem | undefined | null | void
  > = this._onDidChangeTreeData.event;

  private loadingStatusItem: vscode.StatusBarItem;
  private canCreateBrowser: boolean = false; // 是否可以创建浏览器实例
  private treeView?: vscode.TreeView<TreeItem>; // TreeView 引用，用于更新标题

  constructor() {
    this.loadingStatusItem = vscode.window.createStatusBarItem(
      vscode.StatusBarAlignment.Left,
      100
    );
    this.loadingStatusItem.text = "$(sync~spin) 加载知乎热榜中...";

    // 初始加载
    this.getSideBarHotList();
  }

  // 设置 TreeView 引用
  setTreeView(treeView: vscode.TreeView<TreeItem>): void {
    this.treeView = treeView;
  }

  // 更新侧边栏标题
  private updateTitle(): void {
    if (this.treeView) {
      const isLoading = Store.Zhihu.hot.isLoading;
      const list = Store.Zhihu.hot.list;

      if (isLoading) {
        this.treeView.title = "热榜(加载中...)";
      } else if (list.length > 0) {
        this.treeView.title = `热榜(${list.length}条)`;
      } else {
        this.treeView.title = "热榜";
      }
    }
  }

  // 刷新树视图
  refresh(): void {
    console.log("触发知乎热榜刷新...");
    this.getSideBarHotList();
  }

  // 重置热榜列表
  reset(): void {
    console.log("重置知乎热榜列表...");
    Store.Zhihu.hot.list = []; // 清空热榜列表
    Store.Zhihu.hot.isLoading = false; // 重置加载状态
    this.updateTitle(); // 更新标题
    this._onDidChangeTreeData.fire(); // 触发更新UI
  }

  // 仅刷新视图显示（不重新加载数据）
  refreshView(): void {
    console.log("刷新热榜视图显示...");
    this._onDidChangeTreeData.fire();
  }

  // 加载热榜内容
  private async getSideBarHotList(): Promise<void> {
    /**
     * 虽然热榜是用 fetch + cheerio 来加载列表的，但最好还是等待 puppeteer 能正常启动再去加载。
     * 不然就容易出现困惑，明明热榜加载出来了，但是点不开文章啥的。
     * 因为加载文章也需要 puppeteer，只加载了热榜列表却点不开，加载列表就没意义了。
     * 那么这里也做一下判断。
     */
    this.canCreateBrowser = await PuppeteerManager.canCreateBrowser();
    if (!this.canCreateBrowser) {
      console.log("无法创建浏览器实例，热榜加载失败");
      Store.Zhihu.hot.isLoading = false; // 重置加载状态
      Store.Zhihu.hot.list = []; // 清空热榜列表
      this.updateTitle(); // 更新标题
      vscode.window.showErrorMessage(
        "无法创建浏览器实例，热榜加载失败，请检查浏览器配置情况。"
      );
      this._onDidChangeTreeData.fire(); // 触发更新UI，显示加载状态
      return;
    }

    // 避免重复加载
    if (Store.Zhihu.hot.isLoading) {
      console.log("正在加载中热榜，请稍候...");
      vscode.window.showInformationMessage("正在加载知乎热榜，请稍候...");
      return;
    }
    try {
      console.log("开始加载知乎热榜数据");
      this.loadingStatusItem.show();
      this.updateTitle(); // 开始加载时更新标题为加载中
      this._onDidChangeTreeData.fire(); // 触发更新UI，显示加载状态

      await this.getHotList();
      const list = Store.Zhihu.hot.list;
      console.log(`加载完成，获取到${list.length}个热榜项目`);

      this.loadingStatusItem.hide();
      this.updateTitle(); // 加载完成后更新标题显示条数
      this._onDidChangeTreeData.fire(); // 再次触发更新UI，显示加载结果

      if (list.length > 0) {
        vscode.window.showInformationMessage(
          `已更新知乎热榜，共${list.length}个热门话题`
        );
      }
    } catch (error) {
      Store.Zhihu.hot.isLoading = false;
      this.loadingStatusItem.hide();
      this.updateTitle(); // 出错时也要更新标题
      this._onDidChangeTreeData.fire(); // 触发更新UI，显示错误状态

      const errorMsg = error instanceof Error ? error.message : String(error);
      console.error("加载知乎热榜失败:", errorMsg);
      if (error instanceof ZhihuChallengeError) {
        // 人机验证/风控拦截：给出可操作的提示，而不是静默失败
        vscode.window.showErrorMessage(`加载知乎热榜失败: ${errorMsg}`);
      }
    } finally {
      this.updateTitle(); // 更新侧边栏标题
    }
  }

  /** 实际获取热榜的方法（fetch 快路径 + Puppeteer 整页回退，兼顾速度与 403 容错） */
  async getHotList() {
    // 设置加载状态
    Store.Zhihu.hot.isLoading = true;
    this.updateTitle(); // 设置加载状态后更新标题

    const cookie = Store.Zhihu.cookie;
    if (!cookie) {
      CookieManager.promptForNewCookie("需要知乎Cookie才能获取热榜，请设置");
      throw new Error("需要设置知乎Cookie才能访问");
    }

    // 过滤掉第三方cookie（百度统计等），避免发送到知乎导致403
    const cleanCookie = CookieManager.filterZhihuOnlyCookies(
      CookieManager.removeBECFromCookie(cookie)
    );

    // 如果过滤后cookie有变化，自动更新存储的cookie
    if (cleanCookie !== cookie) {
      console.log("检测到cookie中含有第三方cookie，自动清洗并更新");
      Store.Zhihu.cookie = cleanCookie;
      await CookieManager.saveCookie();
    }

    try {
      console.log("通过 fetch 请求加载热榜页面...（15 秒超时后回退浏览器）");
      let responseData: string;
      try {
        const response = await ZhihuRequest.fetch("https://www.zhihu.com/hot", {
          method: "GET",
          headers: {
            Accept:
              "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8",
            "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
            "Cache-Control": "no-cache",
            Cookie: cleanCookie,
            DNT: "1",
            Pragma: "no-cache",
            Referer: "https://www.zhihu.com/",
            "Sec-Ch-Ua":
              '"Chromium";v="122", "Not(A:Brand";v="24", "Google Chrome";v="122"',
            "Sec-Ch-Ua-Mobile": "?0",
            "Sec-Ch-Ua-Platform": '"Windows"',
            "Sec-Fetch-Dest": "document",
            "Sec-Fetch-Mode": "navigate",
            "Sec-Fetch-Site": "same-origin",
            "User-Agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.6261.95 Safari/537.36",
          },
          // 热榜需要整页渲染，命中挑战时用下面的 Puppeteer 回退，而不是临时页面 fetch
          allowBrowserFallback: false,
          timeoutMs: 15000,
        });

        console.log(
          `热榜页面请求状态: ${response.status}${
            response.viaPage ? "（浏览器上下文）" : ""
          }`
        );

        responseData = response.text;

        // 命中 EdgeOne 的 zse-ck 人机验证或风控时，回退到 Puppeteer 让浏览器自己完成挑战
        if (response.isChallenge || response.status === 403) {
          console.log(
            "热榜请求命中知乎人机验证/风控，回退到 Puppeteer 浏览器加载热榜页面..."
          );
          responseData = await this.fetchHotPageViaBrowser();
        } else if (!response.ok) {
          throw new Error(`请求热榜页面失败: ${response.status}`);
        }
      } catch (error) {
        if (error instanceof ZhihuRequestTimeoutError) {
          console.warn(
            `热榜 fetch 请求超时（${error.timeoutMs}ms），回退到 Puppeteer 浏览器加载热榜页面...`
          );
          responseData = await this.fetchHotPageViaBrowser();
        } else {
          throw error;
        }
      }

      const $ = cheerio.load(responseData);

      // 登录墙：只有明确是登录/验证码页面时才提示更新 Cookie，避免把风控误报成 Cookie 失效
      if ($(".SignFlow-submitButton").length > 0) {
        console.log("检测到登录墙或验证码");
        if (cookie) {
          console.log("Cookie可能已失效，需要更新");
          CookieManager.promptForNewCookie("您的知乎Cookie可能已过期，请更新");
          throw new Error("知乎Cookie已失效，请更新");
        } else {
          console.log("需要设置Cookie才能访问");
          CookieManager.promptForNewCookie("需要知乎Cookie才能获取热榜，请设置");
          throw new Error("需要设置知乎Cookie才能访问");
        }
      }

      const hotList: LinkItem[] = [];

      try {
        console.log("尝试定位热榜列表容器 HotList-list...");
        const hotListContainer = $(".HotList-list");

        if (hotListContainer.length > 0) {
          console.log("找到热榜列表容器，开始解析热榜项...");
          const items = hotListContainer.find("section.HotItem");
          console.log(`找到${items.length}个热榜项目`);

          items.each((index, element) => {
            try {
              const titleElement = $(element).find(".HotItem-title");
              const linkElement = $(element).find(".HotItem-content a");

              const title = titleElement.text().trim();
              const url = linkElement.attr("href") || "";
              const id = `hot-${url.split("/").pop()}` || `hot-${index}`;

              const excerpt = `${
                $(element).find(".HotItem-excerpt").text().trim()
                  ? $(element).find(".HotItem-excerpt").text().trim()
                  : "🐟无摘要🐟"
              }`;
              const hotValue = $(element).find(".HotItem-metrics").text().trim();
              let imgUrl = $(element).find(".HotItem-img img").attr("src") || "";

              // 确保图片 URL 是完整的 HTTPS URL
              if (imgUrl && !imgUrl.startsWith("http")) {
                if (imgUrl.startsWith("//")) {
                  imgUrl = "https:" + imgUrl;
                } else if (imgUrl.startsWith("/")) {
                  imgUrl = "https://www.zhihu.com" + imgUrl;
                }
              }

              if (title && url) {
                hotList.push({
                  id,
                  title,
                  url: url.startsWith("http")
                    ? url
                    : `https://www.zhihu.com${url}`,
                  excerpt,
                  hotValue: hotValue
                    ? hotValue.includes("}")
                      ? hotValue.split("}")[1]
                      : hotValue
                    : undefined,
                  imgUrl: imgUrl || undefined,
                });
                console.log(
                  `成功解析热榜项 #${index + 1}: ${title}${
                    hotValue ? ` (${hotValue})` : ""
                  }${imgUrl ? " [有图]" : ""}`
                );
              }
            } catch (itemError) {
              console.error(`解析第${index + 1}个热榜项目失败:`, itemError);
            }
          });
        } else {
          console.log("未找到热榜列表容器");
          throw new Error("未找到热榜列表容器");
        }

        console.log(`成功解析出${hotList.length}个热榜项目`);

        Store.Zhihu.hot.list = hotList;
      } catch (error) {
        Store.Zhihu.hot.list = [];
        console.error("获取知乎热榜失败:", error);
        throw new Error(
          `获取知乎热榜失败: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
      } finally {
        Store.Zhihu.hot.isLoading = false;
      }
    } catch (error) {
      Store.Zhihu.hot.list = [];
      Store.Zhihu.hot.isLoading = false;
      throw error;
    }
  }

  /**
   * 回退方案：用 Puppeteer 打开热榜页，让浏览器自己完成 zse-ck 人机验证。
   * 0.7.6 及之前的实现就是这种方式，对 403 有天然的容错能力。
   * @returns 热榜页面 HTML
   */
  private async fetchHotPageViaBrowser(): Promise<string> {
    // 调试模式下浏览器可见，给用户留出完成安全验证（滑块）的时间
    const isDebugMode = PuppeteerManager.isDebugModeEnabled();
    const result = await ZhihuRequest.fetchHtmlPageViaBrowser(
      "https://www.zhihu.com/hot",
      {
        readySelector: ".HotList-list, section.HotItem",
        timeoutMs: isDebugMode ? 60000 : 20000,
      }
    );

    if (result.state === "login") {
      console.log("浏览器加载热榜时检测到登录墙");
      CookieManager.promptForNewCookie("您的知乎Cookie可能已过期，请更新");
      throw new Error("知乎Cookie已失效，请更新");
    }
    if (result.state === "unhuman") {
      throw new ZhihuChallengeError(
        "知乎要求完成安全验证（滑块/人机验证）。请开启调试模式（zhihu-fisher.debugMode）后重试，并在弹出的浏览器窗口中完成验证。"
      );
    }
    if (result.state !== "ready") {
      throw new ZhihuChallengeError(
        "知乎热榜触发了人机验证（zse-ck），浏览器未能自动通过。请检查代理/VPN 设置，或开启调试模式后重试。"
      );
    }
    if (ZhihuRequest.isZseCkChallenge(result.html)) {
      throw new ZhihuChallengeError(
        "知乎热榜仍在人机验证中，请稍后重试；若持续失败，请检查代理/VPN 设置。"
      );
    }
    return result.html;
  }

  // 清空热榜列表
  clearList() {
    console.log("清空知乎热榜列表");
    Store.Zhihu.hot.list = []; // 清空热榜列表
    Store.Zhihu.hot.isLoading = false; // 重置加载状态
    this.updateTitle(); // 清空时更新标题
  }

  // 获取树项
  getTreeItem(element: TreeItem): vscode.TreeItem {
    return element;
  }

  // 获取子项
  async getChildren(element?: TreeItem): Promise<TreeItem[]> {
    if (element) {
      return []; // 热榜项没有子项
    }

    const isUserSetCustomPath = PuppeteerManager.isUserSetCustomPath();
    const isUserChromePathValid = PuppeteerManager.isUserChromePathValid();
    if (isUserSetCustomPath && !isUserChromePathValid) {
      // 如果用户设置了自定义路径，并且路径无效，显示提示
      return [
        new StatusTreeItem(
          "自定义浏览器路径无效，请重新设置",
          new vscode.ThemeIcon("error"),
          {
            command: "zhihu-fisher.setCustomChromePath",
            title: "设置自定义浏览器路径",
          },
          TooltipContents.getInvalidBrowserPathTooltip()
        ),
      ];
    }

    if (!this.canCreateBrowser) {
      // 如果不能创建浏览器，显示提示
      return [
        new StatusTreeItem(
          "点我配置爬虫浏览器",
          new vscode.ThemeIcon("error"),
          {
            command: "zhihu-fisher.configureBrowser",
            title: "配置浏览器",
          },
          TooltipContents.getBrowserUnavailableTooltip()
        ),
      ];
    }

    const isCookieSet = CookieManager.isCookieSet();
    if (!isCookieSet) {
      // 如果没有设置cookie，显示需要设置cookie的提示
      return [
        new StatusTreeItem(
          "扫码登录知乎（推荐）",
          new vscode.ThemeIcon("device-mobile"),
          {
            command: "zhihu-fisher.loginViaQRCode",
            title: "扫码登录知乎",
          },
          TooltipContents.getCookieRequiredTooltip()
        ),
        new StatusTreeItem(
          "手动设置Cookie",
          new vscode.ThemeIcon("key"),
          {
            command: "zhihu-fisher.setCookie",
            title: "设置知乎Cookie",
          },
          TooltipContents.getCookieRequiredTooltip()
        ),
      ];
    }

    // 如果正在加载，显示一个加载项
    if (Store.Zhihu.hot.isLoading) {
      return [
        new StatusTreeItem(
          "正在加载知乎热榜...",
          new vscode.ThemeIcon("loading~spin"),
          null,
          TooltipContents.getHotLoadingTooltip()
        ),
      ];
    }
    const list = Store.Zhihu.hot.list;

    // 在顶部添加打赏入口
    const sponsorItem = new StatusTreeItem(
      "请我喝杯咖啡吧~ 支持插件持续更新~(￣▽￣)ノ",
      new vscode.ThemeIcon("coffee"),
      {
        command: "zhihu-fisher.buyMeCoffee",
        title: "查看详情",
      },
      TooltipContents.getSponsorTooltip()
    );

    // 如果有缓存的热榜项目，返回打赏入口 + 热榜列表
    if (list.length > 0) {
      const hotItems = list.map(
        (item) => new TreeItem(item, vscode.TreeItemCollapsibleState.None)
      );
      return [sponsorItem, ...hotItems];
    }

    return [
      new StatusTreeItem(
        "获取热榜失败，点击刷新按钮重试",
        new vscode.ThemeIcon("error"),
        {
          command: "zhihu-fisher.refreshHotList",
          title: "刷新知乎热榜",
        },
        TooltipContents.getRetryTooltip("hot")
      ),
    ];
  }
}
