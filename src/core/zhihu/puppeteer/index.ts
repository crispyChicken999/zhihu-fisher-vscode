import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { Store } from "../../stores";
import * as Puppeteer from "puppeteer";
import puppeteer from "puppeteer";
import {
  Browser,
  Cache,
  detectBrowserPlatform,
  install,
} from "@puppeteer/browsers";
import { CookieManager } from "../cookie";

interface ChromePathExample {
  /** Puppeteer安装的浏览器位置 */
  default: string;
  /** 用户自定义的Chrome路径 */
  custom: string;
}

export interface ExpectedBrowserInfo {
  /** 当前插件内置 Puppeteer 要求的 Chrome for Testing 版本号 */
  buildId: string;
  /** 该版本浏览器在当前机器上的可执行文件路径 */
  executablePath: string;
  /** Puppeteer 使用的浏览器缓存目录 */
  cacheDir: string;
  /** 自定义下载源（如果配置了的话） */
  downloadBaseUrl?: string;
}

/**
 * 从 Puppeteer 计算出的浏览器可执行文件路径中解析 Chrome 版本号。
 * 路径形如：
 * - Windows: .../chrome/win64-150.0.7871.24/chrome-win64/chrome.exe
 * - macOS: .../chrome/mac_arm-150.0.7871.24/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing
 * - Linux: .../chrome/linux-150.0.7871.24/chrome-linux64/chrome
 */
function parseBuildIdFromExecutablePath(
  executablePath: string,
): string | undefined {
  const match = executablePath.match(/[\\/]chrome[\\/][^\\/]+-(\d+(?:\.\d+)+)[\\/]/);
  return match?.[1];
}

export class PuppeteerManager {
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
        // Puppeteer 在 macOS 上统一使用 ~/.cache/puppeteer，Apple Silicon 与 Intel 的目录名不同
        if (process.arch === "arm64") {
          return {
            default:
              "/Users/[用户名]/.cache/puppeteer/chrome/mac_arm-[版本号]/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
            custom:
              "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          };
        }
        return {
          default:
            "/Users/[用户名]/.cache/puppeteer/chrome/mac-x64-[版本号]/chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
          custom:
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        };
      case "Linux":
        return {
          default:
            "/home/[用户名]/.cache/puppeteer/chrome/linux-[版本号]/chrome-linux64/chrome",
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
   * 获取当前插件内置 Puppeteer 所要求的 Chrome for Testing 版本及路径。
   * 即使浏览器尚未下载，也可以根据 Puppeteer 的版本清单计算出期望的版本和路径。
   */
  static async getExpectedBrowserInfo(): Promise<ExpectedBrowserInfo> {
    const config = await puppeteer.configuration();
    const cacheDir =
      config.cacheDirectory ?? path.join(os.homedir(), ".cache", "puppeteer");

    let executablePath = await Puppeteer.executablePath({ browser: "chrome" });
    let buildId = parseBuildIdFromExecutablePath(executablePath);

    if (!buildId) {
      // 用户可能通过 PUPPETEER_EXECUTABLE_PATH 指定了其他浏览器，
      // 此时路径中不含版本号，回退到 Puppeteer 内置的版本清单。
      const defaultBrowser = await puppeteer.defaultBrowser();
      const browserVersion = (
        puppeteer as unknown as { browserVersion?: () => Promise<string> }
      ).browserVersion;
      if (defaultBrowser === "chrome" && typeof browserVersion === "function") {
        buildId = await browserVersion.call(puppeteer);
      }
      if (buildId) {
        const platform = detectBrowserPlatform();
        if (platform) {
          executablePath = new Cache(cacheDir).computeExecutablePath({
            browser: Browser.CHROME,
            buildId,
            platform,
          });
        }
      }
    }

    if (!buildId) {
      throw new Error(
        `无法确定 Puppeteer 要求的 Chrome 版本（浏览器路径：${executablePath}）`,
      );
    }

    return {
      buildId,
      executablePath,
      cacheDir,
      downloadBaseUrl: config.chrome?.downloadBaseUrl,
    };
  }

  /**
   * 安装与当前插件内置 Puppeteer 版本严格匹配的 Chrome for Testing。
   * 直接调用 @puppeteer/browsers 的安装 API，避免 npx 拉取到不匹配的 Puppeteer 版本。
   * @param onProgress 下载进度回调（已下载字节数、总字节数）
   */
  static async installDefaultBrowser(
    onProgress?: (downloadedBytes: number, totalBytes: number) => void,
  ): Promise<ExpectedBrowserInfo> {
    const info = await PuppeteerManager.getExpectedBrowserInfo();

    // 已经安装且可执行文件存在，直接复用
    if (fs.existsSync(info.executablePath)) {
      return info;
    }

    const platform = detectBrowserPlatform();
    if (!platform) {
      throw new Error(
        `当前平台暂不支持自动安装浏览器：${os.platform()} (${os.arch()})`,
      );
    }

    const cache = new Cache(info.cacheDir);
    const installDir = cache.installationDir(
      Browser.CHROME,
      platform,
      info.buildId,
    );
    let backupDir: string | undefined;
    if (fs.existsSync(installDir)) {
      // 版本目录存在但可执行文件缺失 → 上次下载/解压不完整。
      // 不要同步递归删除：Chrome 目录文件很多，在 Windows 上会长时间阻塞扩展宿主。
      // 先异步重命名到同目录下的备份路径，让 install 能创建全新的安装目录。
      backupDir = `${installDir}.incomplete-${Date.now()}`;
      console.warn(
        `检测到不完整的浏览器安装目录，正在移动到备份目录: ${installDir} -> ${backupDir}`,
      );
      try {
        await fs.promises.rename(installDir, backupDir);
      } catch (error) {
        throw new Error(
          `无法清理不完整的浏览器目录：${installDir}\n` +
            `该目录可能正被其他进程占用（例如正在运行的 Chrome for Testing）。请关闭相关进程后重试，或手动删除该目录。\n` +
            `原始错误：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    try {
      await install({
        browser: Browser.CHROME,
        buildId: info.buildId,
        cacheDir: info.cacheDir,
        platform,
        baseUrl: info.downloadBaseUrl,
        downloadProgressCallback: onProgress,
      });

      // 安装完成后再次校验，确认插件真正需要的可执行文件存在
      if (!fs.existsSync(info.executablePath)) {
        throw new Error(
          `浏览器安装完成，但未找到可执行文件：${info.executablePath}`,
        );
      }

      return info;
    } finally {
      if (backupDir) {
        // 后台清理备份目录，不阻塞安装流程和扩展宿主事件循环
        void fs.promises
          .rm(backupDir, {
            recursive: true,
            force: true,
            maxRetries: 3,
            retryDelay: 200,
          })
          .catch((error) => {
            console.warn(
              `清理备份浏览器目录失败，可手动删除: ${backupDir}`,
              error,
            );
          });
      }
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
   * 获取或创建浏览器实例（单例模式）
   */
  static async getBrowserInstance(): Promise<Puppeteer.Browser> {
    if (!Store.browserInstance) {
      console.log("创建新的浏览器实例...");

      // 优先获取用户配置的Chrome路径
      const userChromePath = PuppeteerManager.getUserChromePath();
      let executablePath = userChromePath;

      if (!executablePath) {
        const expectedBrowser = await PuppeteerManager.getExpectedBrowserInfo();
        executablePath = expectedBrowser.executablePath;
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
              `Puppeteer 自带的Bundled 浏览器下载不完整；\n缺少必需的浏览器可执行文件。\n期望版本：${expectedBrowser.buildId}\n请删除以下目录后重新安装：\n${versionDir}`,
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
              `浏览器尚未下载，请先安装浏览器，或指定自定义浏览器路径后重试。\n期望版本：${expectedBrowser.buildId}\n查找路径：${executablePath}`,
              { modal: false },
              installAction,
            );
            if (selection === installAction) {
              vscode.commands.executeCommand("zhihu-fisher.configureBrowser");
            }
            throw new Error(
              `浏览器尚未下载，请先安装浏览器，或指定自定义浏览器路径后重试。期望版本：${expectedBrowser.buildId}，查找路径：${executablePath}`,
            );
          }
        }
      }

      try {
        // 检查自定义路径是否存在
        if (userChromePath && !fs.existsSync(userChromePath)) {
          throw new Error(`自定义Chrome路径不存在: ${userChromePath}`);
        }

        const browserStartAttempts = 5;
        for (let i = 0; i < browserStartAttempts; i++) {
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
            Store.browserInstance = await Puppeteer.launch({
              executablePath: executablePath,
              headless: headlessMode,
              args: puppeteerArgs,
              pipe: true,
              protocolTimeout: 240000, // 设置协议超时时间为240秒 / 4分钟
            });
            await new Promise((resolve) => setTimeout(resolve, 1000)); // 等待1秒钟
            // console.log("浏览器实例创建成功！")
            console.log(
              `第${i + 1}次尝试后，成功启动浏览器！${
                isDebugMode ? "（调试模式）" : "（后台模式）"
              }`,
            );
            break; // 成功启动后跳出循环
          } catch (error) {
            console.error("尝试启动浏览器失败:", error);

            const browser = Store.browserInstance;
            if (browser) {
              try {
                console.error("正在关闭已启动的浏览器...");
                await browser.close();
              } catch {
                // 浏览器可能已经关闭，忽略错误
              }
            }

            Store.browserInstance = null;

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
      } catch (error) {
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
          let expectedBrowser: ExpectedBrowserInfo | undefined;
          try {
            expectedBrowser = await PuppeteerManager.getExpectedBrowserInfo();
          } catch {
            // 获取诊断信息失败时忽略
          }
          const diagnostic = expectedBrowser
            ? `\n期望版本：${expectedBrowser.buildId}\n查找路径：${expectedBrowser.executablePath}`
            : "";
          const message = `无法创建爬虫浏览器，浏览器文件可能尚未下载或下载不完整。请尝试重装默认浏览器。${diagnostic}`;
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

    // @ts-ignore
    return Store.browserInstance;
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
      const expectedBrowser = await PuppeteerManager.getExpectedBrowserInfo();
      const executablePath = expectedBrowser.executablePath;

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
            `Puppeteer 自带的Bundled 浏览器下载不完整；\n缺少必需的浏览器可执行文件。\n期望版本：${expectedBrowser.buildId}\n请删除以下目录后重新安装：\n${versionDir}`,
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
          console.error(
            `浏览器尚未下载，请先安装浏览器，或指定自定义浏览器路径后重试。期望版本：${expectedBrowser.buildId}，查找路径：${executablePath}`,
          );
          const installAction = "配置浏览器";
          const selection = await vscode.window.showErrorMessage(
            `浏览器尚未下载，请先安装浏览器，或指定自定义浏览器路径后重试。\n期望版本：${expectedBrowser.buildId}\n查找路径：${executablePath}`,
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
        console.error(
          `浏览器尚未下载，请先安装浏览器，或指定自定义浏览器路径后重试。期望版本：${expectedBrowser.buildId}，查找路径：${executablePath}`,
        );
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
   * 创建新的页面
   */
  static async createPage(): Promise<Puppeteer.Page> {
    // 创建页面前先看看能不能创建浏览器实例
    const canCreateBrowser = await PuppeteerManager.canCreateBrowser();
    if (!canCreateBrowser) {
      console.error("无法创建浏览器实例，无法创建页面");
      throw new Error("无法创建浏览器实例，无法创建页面");
    }

    const browser = await PuppeteerManager.getBrowserInstance();

    console.log("打开新页面...");
    const page = await browser.newPage();

    // 设置浏览器视窗大小
    await page.setViewport({ width: 800, height: 600 });

    // 设置User-Agent
    await page.setUserAgent(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.6261.95 Safari/537.36",
    );

    // 如果有cookie，设置到页面，并去除BEC参数
    const cookie = CookieManager.getCookie();
    if (cookie) {
      // 去除cookie中的BEC参数，避免重定向到热榜页面
      const cleanedCookie = CookieManager.removeBECFromCookie(cookie);
      await PuppeteerManager.addCookiesToPage(cleanedCookie);
    } else {
      console.log("没有找到Cookie，需要设置Cookie");
      throw new Error("没有找到Cookie，需要设置Cookie");
    }

    // 防反爬虫设置
    await page.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator, "webdriver", {
        get: () => undefined,
      });
    });

    return page;
  }

  /**
   * 添加Cookies到页面
   */
  static async addCookiesToPage(
    cookiesStr: string,
    domain: string = "www.zhihu.com",
  ): Promise<void> {
    const cookies = cookiesStr.split(";").map((pair) => {
      let name = pair.trim().slice(0, pair.trim().indexOf("="));
      let value = pair.trim().slice(pair.trim().indexOf("=") + 1);
      return { name, value, domain };
    });

    await Promise.all(
      cookies.map((pair) => {
        return Store.browserInstance!.setCookie(pair);
      }),
    );
  }

  /**
   * 删除浏览器中指定名称的 Cookie
   * 用于清理失效的 __zse_ck 签名，让知乎重新下发挑战并生成新签名。
   * @param name Cookie 名称
   */
  static async clearCookieByName(name: string): Promise<void> {
    const browser = Store.browserInstance;
    if (!browser) {
      return;
    }
    try {
      await browser.deleteMatchingCookies({ name });
      console.log(`已清除浏览器 Cookie: ${name}`);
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
    if (page) {
      console.log(`激活页面: ${key}`);
      await page.bringToFront();
    } else {
      // console.log(`页面不存在，无法激活: ${key}，可能是新创建的页面`);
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
    if (Store.browserInstance) {
      console.log("关闭浏览器实例...");
      await Store.browserInstance.close();
      Store.browserInstance = null;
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
      // 检查页面是否已关闭或没有对应的webview
      if (!Store.webviewMap.has(key)) {
        // 只添加未关闭的页面到清理列表
        if (!page.isClosed()) {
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
