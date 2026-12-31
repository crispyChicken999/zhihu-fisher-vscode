import * as Puppeteer from "puppeteer";
import { CookieManager } from "../cookie";
import { PuppeteerManager } from "../puppeteer";

/** 知乎 EdgeOne 下发的 zse-ck JS 人机验证页特征 */
const ZSE_CK_CHALLENGE_MARKERS = ["zh-zse-ck", "zse-ck/v4"];

/** 知乎风控返回的错误码：40362 - 当前请求存在异常，暂时限制本次访问 */
const RISK_CONTROL_ERROR_CODES = new Set([40362]);

/** 扩展宿主 fetch 默认 UA，与 Puppeteer 页面保持一致，避免 __zse_ck 与 UA 不匹配 */
const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.6261.95 Safari/537.36";

export interface ZhihuRequestOptions {
  method?: "GET" | "POST" | "DELETE";
  headers?: Record<string, string>;
  body?: string;
  /** 优先复用的浏览器页面（通常是当前 webview 对应的 Puppeteer 页面） */
  page?: Puppeteer.Page | null;
  /** 是否先走扩展宿主 fetch 快路径，默认 true */
  useExtensionFetch?: boolean;
  /** 快路径被拦截时是否自动回退到浏览器上下文，默认 true */
  allowBrowserFallback?: boolean;
  /** 扩展宿主 fetch 超时时间（毫秒），默认 20000 */
  timeoutMs?: number;
}

export interface ZhihuResponse {
  status: number;
  ok: boolean;
  text: string;
  /** 是否命中 zse-ck JS 人机验证页 */
  isChallenge: boolean;
  /** 是否命中知乎风控（如 40362） */
  isRiskControl: boolean;
  /** 请求是否在浏览器页面上下文中完成 */
  viaPage: boolean;
}

export interface BrowserPageFetchResult {
  html: string;
  /** ready: 页面就绪；login: 登录墙；unhuman: 需要人工安全验证；timeout: 超时 */
  state: "ready" | "login" | "unhuman" | "timeout";
}

/**
 * 知乎人机验证 / 风控拦截错误
 * 与「Cookie 失效」区分开，避免把 EdgeOne 的 zse-ck 挑战误报成需要重新登录。
 */
export class ZhihuChallengeError extends Error {
  readonly isZhihuChallenge = true;

  constructor(message = "知乎触发了人机验证（zse-ck），浏览器未能自动通过") {
    super(message);
    this.name = "ZhihuChallengeError";
  }
}

/**
 * 扩展宿主 fetch 超时错误
 */
export class ZhihuRequestTimeoutError extends Error {
  readonly timeoutMs: number;

  constructor(timeoutMs: number) {
    super(`请求超时（${timeoutMs}ms）`);
    this.name = "ZhihuRequestTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

/**
 * 知乎请求工具
 *
 * 知乎（EdgeOne）会对热榜页和 /api/v4/* 接口下发 zse-ck JS 挑战，只有执行脚本拿到
 * `__zse_ck` 的客户端才能通过。扩展宿主的 fetch 没有 JS 引擎，在部分网络环境下会稳定 403。
 * 这里提供「扩展宿主快路径 + 浏览器页面上下文回退」：
 * - 快路径：直接用 Node fetch，速度快，绝大多数用户可正常通过；
 * - 回退：在 Puppeteer 页面里发同源请求，自动携带浏览器已通过挑战的 Cookie，并复用浏览器指纹。
 */
export class ZhihuRequest {
  /** 判断响应体是否是 zse-ck 挑战页 */
  static isZseCkChallenge(body: string | undefined): boolean {
    if (!body) {
      return false;
    }
    return ZSE_CK_CHALLENGE_MARKERS.some((marker) => body.includes(marker));
  }

  /** 扩展宿主 fetch（快路径） */
  static async fetchFromExtension(
    url: string,
    options: ZhihuRequestOptions = {},
  ): Promise<ZhihuResponse> {
    const headers: Record<string, string> = {
      Accept: "application/json, text/plain, */*",
      "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
      Referer: "https://www.zhihu.com/",
      ...(options.headers ?? {}),
    };

    if (!headers.Cookie && !headers.cookie) {
      const cookie = CookieManager.getCookie();
      if (cookie) {
        headers.Cookie = cookie;
      }
    }

    if (!headers["User-Agent"] && !headers["user-agent"]) {
      headers["User-Agent"] = DEFAULT_USER_AGENT;
    }

    const timeoutMs = options.timeoutMs ?? 20000;
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        console.warn(
          `[ZhihuRequest] 扩展宿主 fetch 超时（${timeoutMs}ms），中止请求: ${url}`,
        );
        controller.abort();
        reject(new ZhihuRequestTimeoutError(timeoutMs));
      }, timeoutMs);
    });
    try {
      const response = await Promise.race([
        fetch(url, {
          method: options.method ?? "GET",
          headers,
          body: options.body,
          signal: controller.signal,
        }).then(async (res) => ({
          status: res.status,
          ok: res.ok,
          text: await res.text(),
        })),
        timeoutPromise,
      ]);

      return ZhihuRequest.buildResponse(
        response.status,
        response.ok,
        response.text,
        false,
      );
    } catch (error) {
      if (error instanceof ZhihuRequestTimeoutError) {
        throw error;
      }
      if (controller.signal.aborted) {
        throw new ZhihuRequestTimeoutError(timeoutMs);
      }
      throw error;
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  /** 在浏览器页面上下文中发起同源请求 */
  static async fetchViaPage(
    page: Puppeteer.Page,
    url: string,
    options: ZhihuRequestOptions = {},
  ): Promise<ZhihuResponse> {
    const result = await page.evaluate(
      async (
        requestUrl: string,
        init: {
          method: string;
          headers?: Record<string, string>;
          body?: string;
        },
      ) => {
        const response = await fetch(requestUrl, {
          method: init.method,
          headers: init.headers,
          body: init.body,
          credentials: "include",
          cache: "no-store",
        });
        const text = await response.text();
        return { status: response.status, ok: response.ok, text };
      },
      url,
      {
        method: options.method ?? "GET",
        headers: options.headers,
        body: options.body,
      },
    );

    return ZhihuRequest.buildResponse(
      result.status,
      result.ok,
      result.text,
      true,
    );
  }

  /**
   * 带浏览器回退的知乎请求
   * 快路径命中 zse-ck 挑战或风控时，自动在浏览器页面上下文中重试一次。
   */
  static async fetch(
    url: string,
    options: ZhihuRequestOptions = {},
  ): Promise<ZhihuResponse> {
    let direct: ZhihuResponse | undefined;

    if (options.useExtensionFetch !== false) {
      try {
        direct = await ZhihuRequest.fetchFromExtension(url, options);
      } catch (error) {
        if (options.allowBrowserFallback === false) {
          throw error;
        }
        console.warn(
          "[ZhihuRequest] 扩展宿主请求失败，回退到浏览器上下文重试...",
          error,
        );
      }

      if (direct) {
        if (direct.ok && !direct.isChallenge) {
          return direct;
        }
        if (
          options.allowBrowserFallback === false ||
          !ZhihuRequest.shouldRetryInBrowser(direct)
        ) {
          return direct;
        }
        console.log(
          `[ZhihuRequest] 扩展宿主请求被知乎拦截（status=${direct.status}, challenge=${direct.isChallenge}, riskControl=${direct.isRiskControl}），回退到浏览器上下文重试...`,
        );
      }
    }

    const providedPage = options.page;
    const page = await ZhihuRequest.acquirePage(providedPage);
    if (!page) {
      return direct ?? ZhihuRequest.emptyResponse("没有可用的浏览器页面");
    }

    try {
      const viaPage = await ZhihuRequest.fetchViaPage(page, url, options);
      if (viaPage.ok && !viaPage.isChallenge) {
        // 浏览器里拿到了最新签名，顺手同步回配置，让后续快路径也能直接通过
        void CookieManager.syncZseCkFromBrowser();
        return viaPage;
      }

      // 传入的 webview 页面本身被风控时，换一个临时页面（会自动清理失效签名）再试一次
      if (viaPage.isRiskControl && page === providedPage) {
        console.log("[ZhihuRequest] 当前页面被知乎风控，尝试用临时页面重试...");
        const tempPage = await ZhihuRequest.acquirePage(null);
        if (tempPage) {
          try {
            const retry = await ZhihuRequest.fetchViaPage(
              tempPage,
              url,
              options,
            );
            if (retry.ok && !retry.isChallenge) {
              void CookieManager.syncZseCkFromBrowser();
            }
            return retry;
          } finally {
            await tempPage.close().catch(() => undefined);
          }
        }
      }

      return viaPage;
    } catch (error) {
      console.warn("[ZhihuRequest] 浏览器上下文请求失败:", error);
      return direct ?? ZhihuRequest.emptyResponse(String(error));
    } finally {
      if (page !== providedPage) {
        await page.close().catch(() => undefined);
      }
    }
  }

  /**
   * 用 Puppeteer 打开一个 HTML 页面，让浏览器自己完成 zse-ck 人机验证。
   * 适用于热榜这类需要整页渲染、无法用 fetch 直接拿到的页面。
   *
   * @param url 页面地址
   * @param options.readySelector 页面就绪的选择器（出现即认为加载完成）
   * @param options.timeoutMs 等待超时时间
   */
  static async fetchHtmlPageViaBrowser(
    url: string,
    options: { readySelector?: string; timeoutMs?: number } = {},
  ): Promise<BrowserPageFetchResult> {
    const page = await PuppeteerManager.createPage();
    try {
      await page.bringToFront().catch(() => undefined);
      console.log(`[ZhihuRequest] Puppeteer 正在加载页面: ${url}`);
      await page.goto(url, {
        waitUntil: "domcontentloaded",
        timeout: 30000,
      });

      const state = await ZhihuRequest.waitForPageReady(
        page,
        options.readySelector ?? "",
        options.timeoutMs ?? 20000,
      );

      if (state !== "ready") {
        return { html: "", state };
      }

      // 浏览器已经拿到最新签名，同步回配置，后续 fetch 快路径就能直接通过
      await CookieManager.syncZseCkFromBrowser();

      return { html: await page.content(), state };
    } finally {
      if (!page.isClosed()) {
        await page.close().catch(() => undefined);
      }
    }
  }

  /** 快路径结果是否需要回退到浏览器 */
  private static shouldRetryInBrowser(response: ZhihuResponse): boolean {
    return (
      response.isChallenge ||
      (response.status === 403 && response.isRiskControl)
    );
  }

  private static buildResponse(
    status: number,
    ok: boolean,
    text: string,
    viaPage: boolean,
  ): ZhihuResponse {
    const isChallenge = ZhihuRequest.isZseCkChallenge(text);
    return {
      status,
      ok,
      text,
      isChallenge,
      isRiskControl:
        !isChallenge && ZhihuRequest.isRiskControlResponse(status, text),
      viaPage,
    };
  }

  private static isRiskControlResponse(status: number, text: string): boolean {
    if (status !== 403) {
      return false;
    }
    try {
      const data = JSON.parse(text);
      const code = data?.error?.code;
      return typeof code === "number" && RISK_CONTROL_ERROR_CODES.has(code);
    } catch {
      return false;
    }
  }

  private static emptyResponse(message: string): ZhihuResponse {
    return {
      status: 0,
      ok: false,
      text: message,
      isChallenge: false,
      isRiskControl: false,
      viaPage: false,
    };
  }

  /**
   * 获取用于回退请求的页面
   * 优先复用调用方传入的 webview 页面；没有可用页面时创建一个临时页面，
   * 并用热榜页做一次「签名健康检查」：缺少/失效 __zse_ck 时知乎会下发挑战，
   * 浏览器执行挑战脚本后即可拿到新的签名。
   */
  private static async acquirePage(
    preferred?: Puppeteer.Page | null,
  ): Promise<Puppeteer.Page | null> {
    if (preferred && !preferred.isClosed()) {
      return preferred;
    }

    let page: Puppeteer.Page | null = null;
    try {
      console.log("[ZhihuRequest] 创建临时浏览器页面用于回退请求...");
      page = await PuppeteerManager.createPage();
      await page.bringToFront().catch(() => undefined);
      await page.goto("https://www.zhihu.com/hot", {
        waitUntil: "domcontentloaded",
        timeout: 30000,
      });

      const state = await ZhihuRequest.waitForPageReady(
        page,
        ".HotList-list, section.HotItem",
        20000,
      );
      if (state !== "ready") {
        console.warn(
          `[ZhihuRequest] 临时页面未能就绪（${state}），放弃浏览器回退`,
        );
        await page.close().catch(() => undefined);
        return null;
      }
      return page;
    } catch (error) {
      console.warn("[ZhihuRequest] 创建临时浏览器页面失败:", error);
      if (page && !page.isClosed()) {
        await page.close().catch(() => undefined);
      }
      return null;
    }
  }

  /**
   * 等待页面就绪
   *
   * - 挑战脚本会 reload 页面，期间 evaluate 会抛错，忽略后继续轮询；
   * - 命中知乎风控（40362）时，清除失效的 __zse_ck 并 reload 一次，
   *   让知乎重新下发 zse-ck 挑战，浏览器即可拿到新的签名。
   */
  private static async waitForPageReady(
    page: Puppeteer.Page,
    readySelector: string,
    timeoutMs: number,
  ): Promise<"ready" | "login" | "unhuman" | "timeout"> {
    let zseCkCleared = false;
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      try {
        const state = await page.evaluate((selector: string) => {
          const pre = document.querySelector("pre");
          const preText = pre ? pre.textContent || "" : "";
          const bodyText = document.body ? document.body.innerText : "";
          return {
            ready: selector
              ? !!document.querySelector(selector)
              : document.readyState !== "loading",
            challenge: !!document.querySelector("meta#zh-zse-ck"),
            unhuman: location.pathname.includes("/account/unhuman"),
            login: !!document.querySelector(".SignFlow-submitButton"),
            riskControl:
              preText.includes('"code":40362') ||
              (bodyText.trim().startsWith('{"error"') &&
                bodyText.includes('"code":40362')),
          };
        }, readySelector);

        if (state.unhuman) {
          return "unhuman";
        }
        if (state.login) {
          return "login";
        }
        if (state.riskControl) {
          if (!zseCkCleared) {
            zseCkCleared = true;
            console.log(
              "[ZhihuRequest] 命中知乎风控（40362），清除失效的 __zse_ck 后重试...",
            );
            await PuppeteerManager.clearCookieByName("__zse_ck");
            await page
              .reload({ waitUntil: "domcontentloaded", timeout: 30000 })
              .catch(() => undefined);
            continue;
          }
        } else if (state.ready && !state.challenge) {
          return "ready";
        }
      } catch {
        // 页面正在跳转，忽略后继续等待
      }
      await PuppeteerManager.delay(500);
    }
    return "timeout";
  }
}
