import * as Puppeteer from "puppeteer";
import { PuppeteerManager } from "../puppeteer";

/**
 * 知乎直答 AI 回答结果
 */
export interface ZhidaResult {
  /** 关键词/查询内容 */
  keyword: string;
  /** AI 回答的 HTML 内容（.Render-markdown 的 innerHTML） */
  answerHtml: string;
  /** 是否成功 */
  success: boolean;
  /** 错误信息 */
  error?: string;
}

/**
 * 知乎直答（Zhida）管理器
 */
export class ZhidaManager {
  private static readonly MAX_WAIT_MS = 30000;
  private static readonly POLL_INTERVAL = 500;
  /** 内容稳定性轮询间隔（打字机结束后的检测频率） */
  private static readonly CONTENT_STABLE_POLL_MS = 300;
  /** 连续 N 次长度不变视为内容稳定 */
  private static readonly CONTENT_STABLE_CONFIRM_COUNT = 2;
  /** 等待内容稳定的最大超时 */
  private static readonly CONTENT_STABLE_MAX_MS = 5000;

  // ---- 看山（Kanshan）AI 面板选择器 ----
  /** 面板容器 */
  private static readonly PANEL_SELECTOR = ".KanshanPanel-enter-done";
  /** 面板内回答完成标记：打字机输出结束后才会出现 data-phase="End" */
  private static readonly PANEL_END_SELECTOR = '[data-phase="End"]';
  /** 面板内 AI 回答正文 */
  private static readonly ANSWER_SELECTOR = ".Render-markdown";
  /** 面板关闭按钮 */
  private static readonly PANEL_CLOSE_SELECTORS = [
    '[aria-label="收起对话"]',
    '[aria-label="关闭"]',
    '[data-tooltip="关闭"]',
  ];

  /**
   * 通过模拟点击 zhida 链接获取 AI 解释
   */
  static async fetchZhidaAnswer(
    page: Puppeteer.Page,
    zhidaHref: string,
    sourceUrl?: string,
  ): Promise<ZhidaResult> {
    const keyword = ZhidaManager.parseKeywordFromHref(zhidaHref);

    try {
      const result = await ZhidaManager.fetchZhidaAnswerFromPage(
        page,
        zhidaHref,
        keyword,
      );

      if (
        !result.success &&
        sourceUrl &&
        ZhidaManager.shouldRetryOnSourcePage(result.error)
      ) {
        return await ZhidaManager.withTemporarySourcePage(
          sourceUrl,
          (tempPage) =>
            ZhidaManager.fetchZhidaAnswerFromPage(tempPage, zhidaHref, keyword),
        );
      }

      return result;
    } catch (error: any) {
      return {
        keyword,
        answerHtml: "",
        success: false,
        error: `操作失败：${error?.message || String(error)}`,
      };
    }
  }

  /**
   * 通过模拟点击"解释这篇内容"按钮获取 AI 总结
   */
  static async fetchZhidaSummary(
    page: Puppeteer.Page,
    answerId: string,
    sourceUrl?: string,
  ): Promise<ZhidaResult> {
    const keyword = "这篇内容讲了什么？";
    try {
      const result = await ZhidaManager.fetchZhidaSummaryFromPage(
        page,
        answerId,
        keyword,
      );

      if (
        !result.success &&
        sourceUrl &&
        ZhidaManager.shouldRetryOnSourcePage(result.error)
      ) {
        return await ZhidaManager.withTemporarySourcePage(
          sourceUrl,
          (tempPage) =>
            ZhidaManager.fetchZhidaSummaryFromPage(tempPage, answerId, keyword),
        );
      }

      return result;
    } catch (error: any) {
      return {
        keyword,
        answerHtml: "",
        success: false,
        error: `操作失败：${error?.message || String(error)}`,
      };
    }
  }

  private static parseKeywordFromHref(zhidaHref: string): string {
    try {
      const urlObj = new URL(zhidaHref);
      return decodeURIComponent(urlObj.searchParams.get("q") || "");
    } catch (_) {
      return "";
    }
  }

  private static async fetchZhidaAnswerFromPage(
    page: Puppeteer.Page,
    zhidaHref: string,
    keyword: string,
  ): Promise<ZhidaResult> {
    await ZhidaManager.closeExistingPanel(page);

    const clicked = await ZhidaManager.clickZhidaLink(page, zhidaHref);
    if (!clicked) {
      return {
        keyword,
        answerHtml: "",
        success: false,
        error: "页面中未找到对应的知乎直答链接，请确认页面已完整加载",
      };
    }

    return await ZhidaManager.waitAndExtract(page, keyword);
  }

  private static async fetchZhidaSummaryFromPage(
    page: Puppeteer.Page,
    answerId: string,
    keyword: string,
  ): Promise<ZhidaResult> {
    await ZhidaManager.closeExistingPanel(page);

    const clicked = await ZhidaManager.clickZhidaSummaryButton(page, answerId);
    if (!clicked) {
      return {
        keyword,
        answerHtml: "",
        success: false,
        error: '页面中未找到"解释这篇内容"按钮，请确认页面已完整加载',
      };
    }

    return await ZhidaManager.waitAndExtract(page, keyword);
  }

  private static async clickZhidaLink(
    page: Puppeteer.Page,
    zhidaHref: string,
  ): Promise<boolean> {
    return await page.evaluate((href: string) => {
      const links = Array.from(document.querySelectorAll("a"));

      // 优先精确匹配
      let target = links.find(
        (a) => a.href === href || a.getAttribute("href") === href,
      );

      // 如果没找到，尝试去除 URL 中的随机参数后匹配
      if (!target) {
        try {
          const cleanHref = href.split("&zhida_source=")[0];
          target = links.find((a) => {
            const aHref = a.href || a.getAttribute("href") || "";
            return aHref.includes(cleanHref);
          });
        } catch (_) {}
      }

      // 最后的兜底：通过 textContent 和 q= 匹配
      if (!target && href.includes("q=")) {
        try {
          const qParam = new URL(href).searchParams.get("q");
          if (qParam) {
            target = links.find((a) => {
              const aHref = a.href || a.getAttribute("href") || "";
              return aHref.includes(`q=${qParam}`);
            });
          }
        } catch (_) {}
      }

      if (target) {
        (target as HTMLElement).click();
        return true;
      }
      return false;
    }, zhidaHref);
  }

  private static async clickZhidaSummaryButton(
    page: Puppeteer.Page,
    answerId: string,
  ): Promise<boolean> {
    return await page.evaluate((id: string) => {
      // 兼容新旧版本的按钮选择器
      const buttonSelectors = [
        'button[data-tooltip="解释这篇内容"]',
        'button[aria-label="解释这篇内容"]',
        'button[data-testid="Button:zhida_summarize_btn"]',
      ];

      const clickFirstVisibleButton = () => {
        for (const sel of buttonSelectors) {
          const buttons = Array.from(
            document.querySelectorAll<HTMLElement>(sel),
          );
          const button = buttons.find((btn) => {
            const style = window.getComputedStyle(btn);
            const rect = btn.getBoundingClientRect();
            return (
              style.display !== "none" &&
              style.visibility !== "hidden" &&
              rect.width > 0 &&
              rect.height > 0
            );
          });
          if (button) {
            button.click();
            return true;
          }
        }
        return false;
      };

      // 知乎回答容器用 name="{answerId}" 标识（DOM 分析确认）
      // 同时兼容其他可能的 id/data 属性选择器
      const containerSelectors = [
        `[name="${id}"]`,
        `#answer-${id}`,
        `[data-answer-id="${id}"]`,
        `[data-record-id="${id}"]`,
      ];

      for (const containerSel of containerSelectors) {
        const container = document.querySelector(containerSel);
        if (!container) {
          continue;
        }
        for (const btnSel of buttonSelectors) {
          const button = container.querySelector<HTMLElement>(btnSel);
          if (button) {
            button.click();
            return true;
          }
        }
      }

      if (id && location.href.includes(`/answer/${id}`)) {
        return clickFirstVisibleButton();
      }

      return false;
    }, answerId);
  }

  private static shouldRetryOnSourcePage(error?: string): boolean {
    if (!error) {
      return false;
    }
    return error.includes("未找到") || error.includes("未出现");
  }

  private static async withTemporarySourcePage<T>(
    sourceUrl: string,
    action: (page: Puppeteer.Page) => Promise<T>,
  ): Promise<T> {
    return PuppeteerManager.runScrapeTask(async () => {
      const page = await PuppeteerManager.createPage();
      try {
        await page.goto(sourceUrl, {
          waitUntil: "domcontentloaded",
          timeout: 30000,
        });

        try {
          await page.waitForNetworkIdle({ timeout: 5000 });
        } catch (_) {
          // 知乎页面经常长连接不断，DOM 已加载即可继续尝试点击 AI 入口。
        }

        return await action(page);
      } finally {
        try {
          if (!page.isClosed()) {
            await page.close();
          }
        } catch (_) {}
      }
    });
  }

  /**
   * 等待 AI 面板进入"思考中"状态，再等待"完成回答"，最后提取内容。
   * 分两阶段等待，防止复用旧内容。
   */
  private static async waitAndExtract(
    page: Puppeteer.Page,
    keyword: string,
  ): Promise<ZhidaResult> {
    const startTime = Date.now();

    // 阶段1：等待面板出现（最长 5 秒）
    const panelAppeared = await ZhidaManager.waitForPanel(page, 5000);
    if (!panelAppeared) {
      return {
        keyword,
        answerHtml: "",
        success: false,
        error: "知乎直答面板未出现，请确认页面已完整加载且已登录知乎",
      };
    }

    // 阶段2：等待"思考中"（loading）状态，确认是新一次查询开始了
    // 超时 3 秒，若未出现 loading 也继续（有时候查询很快）
    const loadingAppeared = await ZhidaManager.waitForLoadingState(page, 3000);
    console.log(
      `[ZhidaManager] 思考中状态${loadingAppeared ? "出现" : "未出现（可能已完成）"}`,
    );

    // 阶段3：轮询等待回答完成（面板出现 data-phase="End"）
    while (Date.now() - startTime < ZhidaManager.MAX_WAIT_MS) {
      const result = await ZhidaManager.extractAnswerFromPanel(page);

      if (result !== null && result.trim()) {
        // 完成信号出现后，轮询等待内容稳定（打字机效果彻底结束）
        const settled = await ZhidaManager.waitForContentStable(page, result);
        return {
          keyword,
          answerHtml: settled,
          success: true,
        };
      }

      await new Promise((r) => setTimeout(r, ZhidaManager.POLL_INTERVAL));
    }

    // 超时：尝试返回已有内容
    const partial = await ZhidaManager.extractAnswerFromPanel(page, {
      requireEnd: false,
    }).catch(() => null);

    if (partial) {
      return {
        keyword,
        answerHtml:
          partial +
          '<p style="color:gray;font-size:12px">（以上为超时前的部分内容）</p>',
        success: true,
      };
    }

    return {
      keyword,
      answerHtml: "",
      success: false,
      error: "等待 AI 回答超时（超过 30 秒），请稍后重试",
    };
  }

  /**
   * 从面板中提取 AI 回答正文（.Render-markdown）
   * @param options.requireEnd 是否要求面板已出现 data-phase="End"（回答完成）
   */
  private static async extractAnswerFromPanel(
    page: Puppeteer.Page,
    options: { requireEnd?: boolean } = {},
  ): Promise<string | null> {
    const requireEnd = options.requireEnd !== false;

    return page.evaluate(
      ({
        panelSel,
        endSel,
        answerSel,
        requireEnd,
      }: {
        panelSel: string;
        endSel: string;
        answerSel: string;
        requireEnd: boolean;
      }) => {
        const panel = document.querySelector(panelSel);
        if (!panel) {
          return null;
        }
        if (requireEnd && !panel.querySelector(endSel)) {
          return null;
        }

        // 面板里可能有多条消息，取最后一个非空的 .Render-markdown
        const markdowns = Array.from(
          panel.querySelectorAll<HTMLElement>(answerSel),
        ).filter((el) => el.innerHTML.trim());
        const latest = markdowns[markdowns.length - 1];
        return latest ? latest.innerHTML : null;
      },
      {
        panelSel: ZhidaManager.PANEL_SELECTOR,
        endSel: ZhidaManager.PANEL_END_SELECTOR,
        answerSel: ZhidaManager.ANSWER_SELECTOR,
        requireEnd,
      },
    );
  }

  /**
   * 轮询等待面板内的 .Render-markdown 内容稳定（打字机效果结束）
   * 当连续 CONTENT_STABLE_CONFIRM_COUNT 次内容长度不变时，视为稳定。
   * @param page 页面
   * @param fallback 首次提取的内容，超时时降级使用
   */
  private static async waitForContentStable(
    page: Puppeteer.Page,
    fallback: string,
  ): Promise<string> {
    const start = Date.now();
    let lastLength = -1;
    let stableCount = 0;
    let lastContent = fallback;

    while (Date.now() - start < ZhidaManager.CONTENT_STABLE_MAX_MS) {
      const content = await ZhidaManager.extractAnswerFromPanel(page, {
        requireEnd: false,
      });
      if (!content) {
        return fallback;
      }
      lastContent = content;

      const currentLength = content.length;
      if (currentLength === lastLength) {
        stableCount++;
        if (stableCount >= ZhidaManager.CONTENT_STABLE_CONFIRM_COUNT) {
          return content;
        }
      } else {
        stableCount = 0;
      }
      lastLength = currentLength;

      await new Promise((r) =>
        setTimeout(r, ZhidaManager.CONTENT_STABLE_POLL_MS),
      );
    }

    // 超时：返回循环中最后一次提取的内容
    return lastContent;
  }

  /**
   * 等待看山面板出现
   */
  private static async waitForPanel(
    page: Puppeteer.Page,
    timeoutMs: number,
  ): Promise<boolean> {
    const start = Date.now();

    // 优先使用 Puppeteer 的 waitForSelector（最快）
    try {
      await page.waitForSelector(ZhidaManager.PANEL_SELECTOR, {
        timeout: Math.min(timeoutMs, 3000),
      });
      return true;
    } catch (_) {
      // 继续尝试轮询
    }

    // 轮询检测面板是否出现
    while (Date.now() - start < timeoutMs) {
      const hasPanel = await page.evaluate(
        (panelSel: string) => !!document.querySelector(panelSel),
        ZhidaManager.PANEL_SELECTOR,
      );
      if (hasPanel) {
        return true;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    return false;
  }

  /**
   * 等待面板进入"思考中"（加载）状态
   * 面板已出现但还没打出 data-phase="End"，说明回答仍在生成
   * @param page 页面
   * @param timeoutMs 超时时间
   * @returns 是否出现了 loading 状态
   */
  private static async waitForLoadingState(
    page: Puppeteer.Page,
    timeoutMs: number,
  ): Promise<boolean> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const isLoading = await page.evaluate(
        ({ panelSel, endSel }: { panelSel: string; endSel: string }) => {
          const panel = document.querySelector(panelSel);
          if (!panel) {
            return false;
          }
          return !panel.querySelector(endSel);
        },
        {
          panelSel: ZhidaManager.PANEL_SELECTOR,
          endSel: ZhidaManager.PANEL_END_SELECTOR,
        },
      );
      if (isLoading) {
        return true;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    return false;
  }

  /**
   * 关闭已有的知乎直答面板，等待其完全从 DOM 消失
   */
  private static async closeExistingPanel(page: Puppeteer.Page): Promise<void> {
    try {
      const existed = await page.evaluate(
        ({
          panelSel,
          closeSels,
        }: {
          panelSel: string;
          closeSels: string[];
        }) => {
          const panel = document.querySelector(panelSel);
          if (!panel) {
            return false;
          }

          // 看山面板的关闭按钮：aria-label="收起对话"
          const closeBtn = closeSels
            .map((sel) => panel.querySelector<HTMLElement>(sel))
            .find(Boolean);
          if (!closeBtn) {
            return false;
          }
          closeBtn.click();
          return true;
        },
        {
          panelSel: ZhidaManager.PANEL_SELECTOR,
          closeSels: ZhidaManager.PANEL_CLOSE_SELECTORS,
        },
      );

      if (!existed) {
        return;
      }

      // 等待面板彻底消失（最多 2 秒）
      const waitStart = Date.now();
      while (Date.now() - waitStart < 2000) {
        const stillHere = await page.evaluate(
          (panelSel: string) => !!document.querySelector(panelSel),
          ZhidaManager.PANEL_SELECTOR,
        );
        if (!stillHere) {
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
    } catch (_) {
      // 忽略
    }
  }
}
