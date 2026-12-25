import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { Store } from "../../stores";
import * as Puppeteer from "puppeteer";
import { CookieManager } from "../cookie";
import {
  CooldownActionDeduplicator,
  parseCookieString,
  TaskSemaphore,
} from "../../utils/concurrency";

interface ChromePathExample {
  /** Puppeteer安装的浏览器位置 */
  default: string;
  /** 用户自定义的Chrome路径 */
  custom: string;
}

export class PuppeteerManager {
  private static browserLaunchPromise: Promise<Puppeteer.Browser> | null = null;
  private static browserLaunchGeneration = 0;
  private static syncedBrowser: Puppeteer.Browser | null = null;
  private static syncedCookieVersion = -1;
  private static cookieSyncPromise: Promise<void> | null = null;
  private static readonly scrapeSemaphore = new TaskSemaphore(3);
  private static readonly clearCookieDeduplicator =
    new CooldownActionDeduplicator(5000);
  // 受保护的非 Webview 受管页面键（例如关注列表为“加载更多”复用的长驻页面），清理孤立页面时跳过
  private static readonly PROTECTED_PAGE_KEYS = new Set<string>(["follow"]);

  private static resetBrowserState(): void {
    PuppeteerManager.browserLaunchGeneration += 1;
    PuppeteerManager.browserLaunchPromise = null;
    Store.browserInstance = null;
    PuppeteerManager.syncedBrowser = null;
    PuppeteerManager.syncedCookieVersion = -1;
    PuppeteerManager.cookieSyncPromise = null;
    PuppeteerManager.clearCookieDeduplicator.reset();
  }

  /**
   * 在并发限流保护下执行短生命周期页面抓取任务（最多 3 个并行）。
   * 仅适用于用完即关闭的短期抓取页，禁止用于长驻 Webview 或 follow 页面。
   */
  static runScrapeTask<T>(task: () => Promise<T>): Promise<T> {
    return PuppeteerManager.scrapeSemaphore.run(task);
  }
  /**
   * 获取当前操作系统类型
   * @returns 操作系统类型："Windows" | "MacOS" | "Linux" | "unsupported"
   */
  static getOSType(): "Windows" | "MacOS" | "Linux" | "unsupported" {
    const platform = os.platform();

    switch (platform) {
      case "win32":
        return "Windows";
      case "darwin":
        return "MacOS";
      case "linux":
        return "Linux";
      default:
        return "unsupported";
    }
  }

  /**
   * 获取Chrome浏览器路径示例
   * @returns {default: string, custom: string}
   * - default: Puppeteer安装的浏览器位置
   * - custom: 用户自定义的Chrome路径
   */
  static getChromeExamplePath(): ChromePathExample {
    const osType = PuppeteerManager.getOSType();

    switch (osType) {
      case "Windows":
        return {
          default:
            "C:\\Users\\[用户名]\\.cache\\puppeteer\\chrome\\win64-[版本号]\\chrome-win64\\chrome.exe",
          custom: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
        };
      case "MacOS":
        return {
          default:
            "/Users/[用户名]/Library/Caches/puppeteer/chrome/mac-x64-[版本号]/chrome-mac-x64/Google Chrome.app/Contents/MacOS/Google Chrome",
          custom:
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        };
      case "Linux":
        return {
          default:
            "/home/[用户名]/.cache/puppeteer/chrome/linux-[版本号]/chrome-linux64/chrome【我猜的，我也不知道是不是这个路径，有问题请反馈😂】",
          custom: "/usr/bin/google-chrome",
        };
      default:
        return {
          default: "unsupported",
          custom: "unsupported",
        };
    }
  }

  /**
   * 获取用户配置的Chrome浏览器路径
   */
  static getUserChromePath(): string {
    const config = vscode.workspace.getConfiguration("zhihu-fisher");
    return config.get<string>("customChromePath", "");
  }

  /**
   * 设置用户自定义Chrome路径
   * @param path Chrome可执行文件的绝对路径
   */
  static async setUserChromePath(path: string): Promise<void> {
    const config = vscode.workspace.getConfiguration("zhihu-fisher");
    await config.update(
      "customChromePath",
      path,
      vscode.ConfigurationTarget.Global,
    );
    if (!path) {
      console.log("已清除自定义Chrome路径设置");
    } else {
      console.log("已设置自定义Chrome路径:", path);
    }
  }

  /**
   * 用户是否设置了自定义Chrome路径
   * @returns 是否设置了自定义路径
   */
  static isUserSetCustomPath(): boolean {
    const userChromePath = PuppeteerManager.getUserChromePath();
    return userChromePath !== undefined && userChromePath !== "";
  }

  /**
   * 用户自定义的Chrome路径是否合法
   * @returns 是否存在
   */
  static isUserChromePathValid(): boolean {
    const userChromePath = PuppeteerManager.getUserChromePath();
    if (userChromePath) {
      return fs.existsSync(userChromePath);
    }
    return false;
  }

  /**
   * 获取调试模式设置
   * @returns 是否启用调试模式
   */
  static isDebugModeEnabled(): boolean {
    const config = vscode.workspace.getConfiguration("zhihu-fisher");
    return config.get<boolean>("debugMode", false);
  }

  /**
   * 获取或创建浏览器实例（并发安全的单例模式）
   */
  static async getBrowserInstance(): Promise<Puppeteer.Browser> {
    if (Store.browserInstance?.connected) {
      return Store.browserInstance;
    }

    if (Store.browserInstance && !Store.browserInstance.connected) {
      PuppeteerManager.resetBrowserState();
    }

    if (PuppeteerManager.browserLaunchPromise) {
      return PuppeteerManager.browserLaunchPromise;
    }

    const launchGeneration = PuppeteerManager.browserLaunchGeneration;
    const launchPromise = PuppeteerManager.launchBrowserInstance(
      launchGeneration,
    ).finally(() => {
      if (PuppeteerManager.browserLaunchPromise === launchPromise) {
        PuppeteerManager.browserLaunchPromise = null;
      }
    });
    PuppeteerManager.browserLaunchPromise = launchPromise;
    return launchPromise;
  }

  private static async launchBrowserInstance(
    launchGeneration: number,
  ): Promise<Puppeteer.Browser> {
    console.log("创建新的浏览器实例...");

    // 优先获取用户配置的Chrome路径
    const userChromePath = PuppeteerManager.getUserChromePath();
    let executablePath = userChromePath;

    if (!executablePath) {
      executablePath = await Puppeteer.executablePath();
      // 如果 chrome.exe 不存在，判断是未下载还是下载未完全
      if (
        os.platform() === "win32" &&
        executablePath.toLowerCase().endsWith("chrome.exe") &&
        !fs.existsSync(executablePath)
      ) {
        // executablePath 形如: C:\Users\xxx\.cache\puppeteer\chrome\win64-xxx\chrome-win64\chrome.exe
        // versionDir 为版本目录: C:\Users\xxx\.cache\puppeteer\chrome\win64-xxx
        const versionDir = path.dirname(path.dirname(executablePath));
        if (fs.existsSync(versionDir)) {
          // 版本目录存在但缺少 chrome.exe → 下载未完全
          const openFolder = "打开文件夹删除";
          const reinstall = "重新安装";
          const selection = await vscode.window.showErrorMessage(
            `Puppeteer 自带的Bundled 浏览器下载不完整；\n缺少必需的浏览器可执行文件。\n请删除以下目录后重新安装：\n${versionDir}`,
            { modal: false },
            openFolder,
            reinstall,
          );
          if (selection === openFolder) {
            await vscode.env.openExternal(vscode.Uri.file(versionDir));
          } else if (selection === reinstall) {
            vscode.commands.executeCommand("zhihu-fisher.configureBrowser");
          }
          throw new Error("浏览器下载不完整，请删除版本目录后重新安装");
        } else {
          // 版本目录不存在 → 未下载
          const installAction = "配置浏览器";
          const selection = await vscode.window.showErrorMessage(
            "浏览器尚未下载，请先安装浏览器，或指定自定义浏览器路径后重试。",
            { modal: false },
            installAction,
          );
          if (selection === installAction) {
            vscode.commands.executeCommand("zhihu-fisher.configureBrowser");
          }
          throw new Error("浏览器尚未下载，请先安装浏览器，或指定自定义浏览器路径后重试。");
        }
      }
    }

    try {
      // 检查自定义路径是否存在
      if (userChromePath && !fs.existsSync(userChromePath)) {
        throw new Error(`自定义Chrome路径不存在: ${userChromePath}`);
      }

      const browserStartAttempts = 5;
      let launchedBrowser: Puppeteer.Browser | null = null;
      for (let i = 0; i < browserStartAttempts; i++) {
        if (PuppeteerManager.browserLaunchGeneration !== launchGeneration) {
          throw new Error("浏览器实例在启动过程中已被关闭");
        }

        let attemptBrowser: Puppeteer.Browser | null = null;
        try {
          console.log(`尝试启动浏览器，第${i + 1}次尝试...`);

          // 检查是否启用调试模式
          const isDebugMode = PuppeteerManager.isDebugModeEnabled();
          const headlessMode = !isDebugMode;

          // 根据是否调试模式构建不同的启动参数
          const puppeteerArgs = [
            "--no-sandbox",
            "--window-size=800,600", // 还是限制一下window的大小，因为createPage的时候，已经设置了viewPort为800x600，如果不限制的话，会有一大段空白不好看。
            "--disable-setuid-sandbox",
            // 禁用后台标签页节流，防止多标签并行抓取时被 Chromium 降频挂起
            "--disable-background-timer-throttling",
            "--disable-backgrounding-occluded-windows",
            "--disable-renderer-backgrounding",
            // 1. 禁用效能模式，确保在win11系统中流畅运行（todo: test needed）
            // 2. 禁用 Private Network Access / Local Network Access 检查（BlockInsecurePrivateNetworkRequests、
            //    PrivateNetworkAccessSendPreflights、PrivateNetworkAccessPermissionPrompt 为旧版Chrome的feature名，
            //    LocalNetworkAccessChecks 为2025+新版Chrome的feature名）。
            //    开启代理/VPN（如Clash等fake-ip模式）时，static.zhihu.com 等资源会被解析到本地地址空间，
            //    新版Chrome会拦截这些跨域请求（CORS policy: Permission was denied ... 'local' address space），
            //    导致 __zse_ck 等签名cookie无法生成、登录流程失败。
            //    注：--disable-features 支持逗号分隔多个feature，Chrome会自动忽略不存在的feature名。
            "--disable-features=UseEcoQoSForBackgroundProcess,BlockInsecurePrivateNetworkRequests,PrivateNetworkAccessSendPreflights,PrivateNetworkAccessPermissionPrompt,LocalNetworkAccessChecks",
          ];

          if (isDebugMode) {
            // 调试模式（有头）：窗口默认大小即可，不需要指定尺寸
            console.log("调试模式已启用，浏览器将以可见模式运行");
          } else {
            // 无头模式：指定窗口尺寸用于视口，并用窗口位置 hack 兜底隐藏可能的窗口
            puppeteerArgs.push("--window-position=-10000,-10000"); // 将窗口移动到屏幕外，避免干扰用户
            console.log("浏览器将在后台运行（headless模式）");
          }

          // 尝试启动浏览器
          attemptBrowser = await Puppeteer.launch({
            executablePath: executablePath,
            headless: headlessMode,
            args: puppeteerArgs,
            pipe: true,
            protocolTimeout: 240000, // 设置协议超时时间为240秒 / 4分钟
          });
          await new Promise((resolve) => setTimeout(resolve, 1000)); // 等待1秒钟

          if (PuppeteerManager.browserLaunchGeneration !== launchGeneration) {
            await attemptBrowser.close().catch(() => undefined);
            throw new Error("浏览器实例在启动过程中已被关闭");
          }

          launchedBrowser = attemptBrowser;
          console.log(
            `第${i + 1}次尝试后，成功启动浏览器！${
              isDebugMode ? "（调试模式）" : "（后台模式）"
            }`,
          );
          break; // 成功启动后跳出循环
        } catch (error) {
          if (PuppeteerManager.browserLaunchGeneration !== launchGeneration) {
            if (attemptBrowser) {
              await attemptBrowser.close().catch(() => undefined);
            }
            throw error;
          }

          console.error("尝试启动浏览器失败:", error);

          if (attemptBrowser) {
            try {
              console.error("正在关闭已启动的浏览器...");
              await attemptBrowser.close();
            } catch {
              // 浏览器可能已经关闭，忽略错误
            }
          }

          if (i === browserStartAttempts - 1) {
            console.error("5次尝试启动浏览器均失败，请稍候重试");
            throw new Error(
              "5次尝试启动浏览器均失败，请稍候重试，可能是网络问题",
            );
          }
          console.log("等待5秒后重试...");
          await new Promise((resolve) => setTimeout(resolve, 5000)); // 等待5秒钟
        }
      }

      if (!launchedBrowser) {
        throw new Error("未能成功创建浏览器实例");
      }

      if (PuppeteerManager.browserLaunchGeneration !== launchGeneration) {
        await launchedBrowser.close().catch(() => undefined);
        throw new Error("浏览器实例在启动过程中已被关闭");
      }

      Store.browserInstance = launchedBrowser;
      const currentBrowser = launchedBrowser;
      currentBrowser.once("disconnected", () => {
        if (Store.browserInstance === currentBrowser) {
          console.warn("浏览器实例已断开连接，重置状态");
          PuppeteerManager.resetBrowserState();
          Store.pagesInstance.clear();
        }
      });

      return currentBrowser;
    } catch (error) {
      if (PuppeteerManager.browserLaunchGeneration !== launchGeneration) {
        throw error;
      }

      console.error("创建浏览器实例失败:", error);

      // 获取用户当前的自定义路径设置
      const userChromePath = PuppeteerManager.getUserChromePath();

      // 如果是自定义路径导致的错误，显示特定错误消息
      if (userChromePath) {
        const message = `您的自定义Chrome浏览器 "${userChromePath}" 无法正常工作。`;
        const useDefault = "安装默认浏览器";
        const changeCustomPath = "更改浏览器路径";

        const selection = await vscode.window.showErrorMessage(
          message,
          { modal: true },
          useDefault,
          changeCustomPath,
        );

        if (selection === useDefault) {
          // 清除自定义路径设置
          await PuppeteerManager.setUserChromePath("");
          vscode.commands.executeCommand("zhihu-fisher.configureBrowser");
        } else if (selection === changeCustomPath) {
          vscode.commands.executeCommand("zhihu-fisher.setCustomChromePath");
        }
      } else {
        const message =
          "无法创建爬虫浏览器，浏览器文件可能尚未下载或下载不完整。请尝试重装默认浏览器。";
        const installAction = "安装默认浏览器";
        const useCustomAction = "自定义浏览器路径";

        const selection = await vscode.window.showErrorMessage(
          message,
          { modal: true },
          installAction,
          useCustomAction,
        );

        // 根据用户选择执行操作
        if (selection === installAction) {
          vscode.commands.executeCommand("zhihu-fisher.configureBrowser");
        } else if (selection === useCustomAction) {
          vscode.commands.executeCommand("zhihu-fisher.setCustomChromePath");
        }
      }

      throw new Error(
        "无法创建浏览器实例，请设置有效的Chrome浏览器路径或安装Puppeteer浏览器",
      );
    }
  }

  /**
   * 可以创建浏览器，说明系统中有安装浏览器，那么就继续执行下一步操作
   * @returns 是否可以创建浏览器实例
   */
  static async canCreateBrowser(): Promise<boolean> {
    // 优先检查用户配置的Chrome路径
    const userChromePath = PuppeteerManager.getUserChromePath();
    if (userChromePath) {
      console.log("用户设置了自定义Chrome浏览器路径:", userChromePath);
      if (fs.existsSync(userChromePath)) {
        console.log("可以创建浏览器实例");
        return true;
      } else {
        console.error("无法创建浏览器实例，浏览器路径不存在:", userChromePath);
        return false;
      }
    }

    // 如果没有自定义路径，检查Puppeteer默认路径
    try {
      const executablePath = await Puppeteer.executablePath();

      // 如果 chrome.exe 不存在，判断是未下载还是下载未完全
      if (
        os.platform() === "win32" &&
        executablePath.toLowerCase().endsWith("chrome.exe") &&
        !fs.existsSync(executablePath)
      ) {
        // executablePath 形如: C:\Users\xxx\.cache\puppeteer\chrome\win64-xxx\chrome-win64\chrome.exe
        // versionDir 为版本目录: C:\Users\xxx\.cache\puppeteer\chrome\win64-xxx
        const versionDir = path.dirname(path.dirname(executablePath));
        if (fs.existsSync(versionDir)) {
          // 版本目录存在但缺少 chrome.exe → 下载未完全
          console.error(
            "浏览器下载不完整，版本目录存在但缺少可执行文件:",
            versionDir,
          );
          const openFolder = "打开文件夹删除";
          const reinstall = "重新安装";
          const selection = await vscode.window.showErrorMessage(
            `Puppeteer 自带的Bundled 浏览器下载不完整；\n缺少必需的浏览器可执行文件。\n请删除以下目录后重新安装：\n${versionDir}`,
            { modal: false },
            openFolder,
            reinstall,
          );
          if (selection === openFolder) {
            const lastDir = path.dirname(versionDir);
            await vscode.env.openExternal(vscode.Uri.file(lastDir));
          } else if (selection === reinstall) {
            vscode.commands.executeCommand("zhihu-fisher.configureBrowser");
          }
        } else {
          // 版本目录不存在 → 未下载
          console.error("浏览器尚未下载，请先安装浏览器，或指定自定义浏览器路径后重试。");
          const installAction = "配置浏览器";
          const selection = await vscode.window.showErrorMessage(
            "浏览器尚未下载，请先安装浏览器，或指定自定义浏览器路径后重试。",
            { modal: false },
            installAction,
          );
          if (selection === installAction) {
            vscode.commands.executeCommand("zhihu-fisher.configureBrowser");
          }
        }
        return false;
      }

      if (!fs.existsSync(executablePath)) {
        console.error("浏览器尚未下载，请先安装浏览器，或指定自定义浏览器路径后重试。");
        return false;
      }

      console.log("可以创建浏览器实例");
      return true;
    } catch (e) {
      console.error("获取 Puppeteer 浏览器路径失败，浏览器可能尚未下载:", e);
      return false;
    }
  }

  /**
   * 获取的页面实例
   * @param key 页面唯一标识符
   */
  static getPageInstance(key: string): Puppeteer.Page {
    return Store.pagesInstance.get(key) as Puppeteer.Page;
  }

  /**
   * 设置页面实例
   * @param key 页面唯一标识符
   * @param page 页面实例
   */
  static async setPageInstance(
    key: string,
    page: Puppeteer.Page,
  ): Promise<void> {
    Store.pagesInstance.set(key, page);
  }

  /**
   * 串行同步扩展配置中的 Cookie 到浏览器实例，按 Cookie 版本号去重。
   * 仅当浏览器切换或用户显式更新 Cookie 时重新注入，避免并发建页覆盖浏览器内最新的 __zse_ck 签名。
   */
  private static async ensureCookiesSynced(
    browser: Puppeteer.Browser,
  ): Promise<void> {
    while (true) {
      if (!browser.connected || Store.browserInstance !== browser) {
        throw new Error("浏览器实例已关闭或失效");
      }

      const targetVersion = CookieManager.getCookieVersion();
      if (
        PuppeteerManager.syncedBrowser === browser &&
        PuppeteerManager.syncedCookieVersion === targetVersion
      ) {
        return;
      }

      if (PuppeteerManager.cookieSyncPromise) {
        await PuppeteerManager.cookieSyncPromise;
        continue;
      }

      const cookie = CookieManager.getCookie();
      if (!cookie) {
        console.log("没有找到Cookie，需要设置Cookie");
        throw new Error("没有找到Cookie，需要设置Cookie");
      }

      const cleanedCookie = CookieManager.removeBECFromCookie(cookie);
      const syncPromise = (async () => {
        await PuppeteerManager.addCookiesToPage(
          cleanedCookie,
          "www.zhihu.com",
          browser,
        );
        if (Store.browserInstance === browser && browser.connected) {
          PuppeteerManager.syncedBrowser = browser;
          PuppeteerManager.syncedCookieVersion = targetVersion;
        }
      })().finally(() => {
        if (PuppeteerManager.cookieSyncPromise === syncPromise) {
          PuppeteerManager.cookieSyncPromise = null;
        }
      });

      PuppeteerManager.cookieSyncPromise = syncPromise;
      await syncPromise;
    }
  }

  /**
   * 创建新的页面
   */
  static async createPage(): Promise<Puppeteer.Page> {
    // 创建页面前先看看能不能创建浏览器实例
    const canCreateBrowser = await PuppeteerManager.canCreateBrowser();
    if (!canCreateBrowser) {
      console.error("无法创建浏览器实例，无法创建页面");
      throw new Error("无法创建浏览器实例，无法创建页面");
    }

    // 先检查 Cookie，避免打开空白页后再抛错导致标签页泄漏
    const cookie = CookieManager.getCookie();
    if (!cookie) {
      console.log("没有找到Cookie，需要设置Cookie");
      throw new Error("没有找到Cookie，需要设置Cookie");
    }

    const browser = await PuppeteerManager.getBrowserInstance();
    await PuppeteerManager.ensureCookiesSynced(browser);

    console.log("打开新页面...");
    const page = await browser.newPage();

    try {
      // 设置浏览器视窗大小
      await page.setViewport({ width: 800, height: 600 });

      // 设置User-Agent
      await page.setUserAgent(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.6261.95 Safari/537.36",
      );

      // 防反爬虫设置
      await page.evaluateOnNewDocument(() => {
        Object.defineProperty(navigator, "webdriver", {
          get: () => undefined,
        });
      });

      return page;
    } catch (error) {
      if (!page.isClosed()) {
        await page.close().catch(() => undefined);
      }
      throw error;
    }
  }

  /**
   * 添加Cookies到页面
   */
  static async addCookiesToPage(
    cookiesStr: string,
    domain: string = "www.zhihu.com",
    browser: Puppeteer.Browser | null = Store.browserInstance,
  ): Promise<void> {
    if (!browser || !cookiesStr) {
      return;
    }

    const cookies = parseCookieString(cookiesStr).map(({ name, value }) => ({
      name,
      value,
      domain,
    }));

    if (cookies.length === 0) {
      return;
    }

    await Promise.all(
      cookies.map((pair) => {
        return browser.setCookie(pair);
      }),
    );
  }

  /**
   * 删除浏览器中指定名称的 Cookie
   * 用于清理失效的 __zse_ck 签名，让知乎重新下发挑战并生成新签名。
   * 并发命中风控时会合并并在冷却窗口内去重，避免多次清掉刚刷出的有效签名。
   * @param name Cookie 名称
   */
  static async clearCookieByName(name: string): Promise<void> {
    const browser = Store.browserInstance;
    if (!browser || !browser.connected) {
      return;
    }
    try {
      const executed = await PuppeteerManager.clearCookieDeduplicator.run(
        name,
        async () => {
          const activeBrowser = Store.browserInstance;
          if (!activeBrowser || !activeBrowser.connected) {
            return;
          }
          await activeBrowser.deleteMatchingCookies({ name });
          console.log(`已清除浏览器 Cookie: ${name}`);
        },
      );
      if (!executed) {
        console.log(`Cookie ${name} 近期已清除，跳过重复清理`);
      }
    } catch (error) {
      console.warn(`清除浏览器 Cookie ${name} 失败:`, error);
    }
  }

  /**
   * 创建延时Promise
   */
  static delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * 模拟自然滚动行为
   * @todo 可以使用scrollIntoView()方法来模拟滚动到某个元素
   */
  static async simulateHumanScroll(page: Puppeteer.Page): Promise<void> {
    await page.evaluate(() => {
      window.scrollTo(0, document.body.scrollHeight); // 滚动到底部
    });
    await PuppeteerManager.delay(1000 + Math.random() * 500);

    await page.mouse.wheel({ deltaY: 1000 }); // 快速滚到底部
    await PuppeteerManager.delay(1000 + Math.random() * 500);

    // 2. 上移 200px 制造滚动空间
    await page.mouse.wheel({ deltaY: -200 });
    await PuppeteerManager.delay(1000 + Math.random() * 500);

    // 3. 再次下滚触发加载
    await page.mouse.wheel({ deltaY: 1000 });
    await PuppeteerManager.delay(1000 + Math.random() * 500);
  }

  /**
   * 将页面带到前台(激活页面)
   * @param key 页面唯一标识符
   */
  static async bringPageToFront(key: string): Promise<void> {
    const page = Store.pagesInstance.get(key);
    if (!page) {
      return;
    }
    if (page.isClosed()) {
      Store.pagesInstance.delete(key);
      return;
    }
    try {
      console.log(`激活页面: ${key}`);
      await page.bringToFront();
    } catch (error: any) {
      if (
        error?.message?.includes("Target closed") ||
        error?.message?.includes("No target with given id")
      ) {
        Store.pagesInstance.delete(key);
      } else {
        console.warn(`激活页面 ${key} 失败:`, error);
      }
    }
  }

  /**
   * 关闭页面
   * @param key 页面唯一标识符
   */
  static async closePage(key: string): Promise<void> {
    const page = Store.pagesInstance.get(key);
    if (page) {
      try {
        // 检查页面是否已经关闭
        if (page.isClosed()) {
          console.log(`页面 ${key} 已经关闭，跳过关闭操作`);
          Store.pagesInstance.delete(key);
          return;
        }

        console.log(`关闭${key}页面`);
        await page.close();
        Store.pagesInstance.delete(key);
      } catch (error: any) {
        // 如果页面已经被关闭，忽略错误
        if (
          error.message?.includes("Target closed") ||
          error.message?.includes("No target with given id")
        ) {
          console.log(`页面 ${key} 已被关闭，清理引用`);
          Store.pagesInstance.delete(key);
        } else {
          console.error(`关闭页面 ${key} 时出错:`, error);
          throw error;
        }
      }
    } else {
      console.log(`页面不存在: ${key}`);
    }
  }

  /**
   * 关闭浏览器实例
   * 其实关闭浏览器，页面也会一起关闭的，无需手动关闭页面
   */
  static async closeBrowserInstance(): Promise<void> {
    const browser = Store.browserInstance;
    PuppeteerManager.resetBrowserState();
    Store.pagesInstance.clear();

    if (browser) {
      console.log("关闭浏览器实例...");
      try {
        await browser.close();
      } catch (error) {
        console.warn("关闭浏览器实例时出错:", error);
      }
    }
  }

  /**
   * 清理孤立的页面实例
   * 关闭那些没有对应webview的页面，防止资源泄漏
   */
  static async cleanupOrphanedPages(): Promise<void> {
    console.log("开始清理孤立的页面实例...");
    const orphanedKeys: string[] = [];

    // 找出所有没有对应webview的页面
    for (const [key, page] of Store.pagesInstance.entries()) {
      if (PuppeteerManager.PROTECTED_PAGE_KEYS.has(key)) {
        if (!page || page.isClosed()) {
          Store.pagesInstance.delete(key);
        }
        continue;
      }

      // 检查页面是否已关闭或没有对应的webview
      if (!Store.webviewMap.has(key)) {
        // 只添加未关闭的页面到清理列表
        if (page && !page.isClosed()) {
          orphanedKeys.push(key);
        } else {
          // 如果页面已关闭，直接从Map中删除引用
          console.log(`页面 ${key} 已关闭，清理引用`);
          Store.pagesInstance.delete(key);
        }
      }
    }

    if (orphanedKeys.length > 0) {
      console.log(`发现 ${orphanedKeys.length} 个孤立页面，正在清理...`);
      for (const key of orphanedKeys) {
        try {
          await this.closePage(key);
        } catch (error) {
          console.error(`清理孤立页面 ${key} 时出错:`, error);
          // 即使出错也要清理引用，避免内存泄漏
          Store.pagesInstance.delete(key);
        }
      }
      console.log("孤立页面清理完成");
    } else {
      console.log("没有发现孤立页面");
    }
  }
}
