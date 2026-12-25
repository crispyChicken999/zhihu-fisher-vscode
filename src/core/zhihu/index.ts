import { Store } from "../stores";
import { LinkItem } from "../types";
import { CookieManager } from "./cookie";
import { PuppeteerManager } from "./puppeteer";
import { WebviewManager } from "./webview";
import { AuthorWebviewManager } from "./author";

export class ZhihuService {
  constructor() {
    CookieManager.loadCookie(); // 初始化时加载cookie
  }

  /** 设置Cookie */
  async setCookie(): Promise<boolean> {
    return CookieManager.setCookie();
  }

  /** 清空Cookie */
  clearCookie(): void {
    CookieManager.clearCookie();
  }

  /** 加载文章内容 */
  async getArticleContent(item: LinkItem) {
    WebviewManager.openWebview(item);
  }

  /** 清理知乎服务资源 */
  static async cleanup() {
    try {
      // 先关闭所有webview，确保正确dispose
      await WebviewManager.closeAllWebviews();
    } catch (error) {
      console.error("清理webviews时出错:", error);
    }

    try {
      // 关闭所有作者主页面板
      AuthorWebviewManager.disposeAll();
    } catch (error) {
      console.error("清理作者主页时出错:", error);
    }

    Store.webviewMap.clear(); // 清理Webview映射
    Store.Zhihu.hot.list = []; // 清空热榜列表
    Store.Zhihu.recommend.list = []; // 清空推荐列表
    Store.Zhihu.search.list = []; // 清空搜索列表
    Store.Zhihu.collections.myCollections = []; // 清空收藏列表
    Store.Zhihu.collections.followingCollections = []; // 清空关注的收藏列表
    Store.Zhihu.author.clear(); // 清空作者主页缓存
    Store.statusBarMap.clear(); // 清理状态栏映射
    
    try {
      await PuppeteerManager.closeBrowserInstance(); // 关闭浏览器实例并重置并发状态
    } catch (error) {
      console.error("关闭浏览器实例时出错:", error);
    }

    Store.context = null; // 清空上下文
  }
}
