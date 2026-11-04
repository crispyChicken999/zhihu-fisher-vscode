import { Store } from "../../stores";
import { AuthorProfile, LinkItem } from "../../types";

/** 作者主页里的内容类型 */
export type AuthorTab = "answer" | "article";

/** 作者主页列表接口的返回 */
export interface AuthorListResult {
  /** 这一页的内容 */
  items: LinkItem[];
  /** 是否已经到底 */
  isEnd: boolean;
  /** 总条数 */
  totals: number;
}

/** 作者接口的错误类型码 */
export type AuthorApiErrorCode = "unauthorized" | "forbidden" | "network" | "unknown";

/** 作者接口的错误类型，便于界面给出准确提示 */
export class AuthorApiError extends Error {
  code: AuthorApiErrorCode;

  constructor(code: AuthorApiErrorCode, message: string) {
    super(message);
    this.name = "AuthorApiError";
    this.code = code;
  }
}

const API_BASE = "https://www.zhihu.com/api/v4/members";
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.6261.95 Safari/537.36";

/** 列表卡片需要的字段（赞同数走默认返回里的 reaction.statistics.like_count） */
const LIST_INCLUDE = "data[*].excerpt,data[*].comment_count";

/** 资料页需要的字段 */
const PROFILE_INCLUDE = [
  "name",
  "url_token",
  "avatar_url",
  "headline",
  "description",
  "answer_count",
  "articles_count",
  "follower_count",
  "following_count",
  "is_following",
].join(",");

/** 从主页 URL 或纯 token 里抠出作者 token */
export function extractAuthorToken(input: string): string {
  if (!input) {
    return "";
  }

  const text = input.trim();
  try {
    const url = new URL(text);
    const match = url.pathname.match(/\/people\/([^/?#]+)/);
    if (match) {
      return decodeURIComponent(match[1]);
    }
  } catch {
    // 不是 URL，当成纯 token 处理
  }

  // 允许用户直接粘 "tongsanpang" 或 "https://www.zhihu.com/people/xxx"
  const tail = text.split("/").filter(Boolean).pop() || "";
  return tail.replace(/[?#].*$/, "").trim();
}

function buildHeaders(token: string): Record<string, string> {
  return {
    Accept: "application/json, text/plain, */*",
    "Accept-Language": "zh-CN,zh;q=0.9",
    Referer: `https://www.zhihu.com/people/${token}`,
    Origin: "https://www.zhihu.com",
    "X-Requested-With": "XMLHttpRequest",
    "User-Agent": USER_AGENT,
    "Cache-Control": "no-cache",
    Pragma: "no-cache",
    Cookie: Store.Zhihu.cookie || "",
  };
}

async function requestJson(url: string, token: string, what: string): Promise<any> {
  if (!Store.Zhihu.cookie) {
    throw new AuthorApiError("unauthorized", "还没有设置知乎 Cookie，无法加载作者主页");
  }

  let response: Response;
  try {
    response = await fetch(url, { headers: buildHeaders(token) });
  } catch (error) {
    console.error(`获取${what}失败:`, error);
    throw new AuthorApiError("network", `获取${what}失败，请检查网络连接`);
  }

  if (response.status === 401) {
    throw new AuthorApiError("unauthorized", "登录状态好像失效了，重新扫码登录后再试");
  }

  if (response.status === 403) {
    // 知乎风控偶尔会拦一下，继续滑动/等一会儿通常就能加载出来，不需要重新登录
    throw new AuthorApiError("forbidden", "知乎这次没放行（403），继续往下滑一下就会重试");
  }

  if (response.status === 429) {
    throw new AuthorApiError("forbidden", "请求太频繁了，停一下再往下滑就会重试");
  }

  if (!response.ok) {
    throw new AuthorApiError("unknown", `获取${what}失败（HTTP ${response.status}）`);
  }

  try {
    return await response.json();
  } catch {
    throw new AuthorApiError("unknown", `获取${what}失败：返回内容不是 JSON`);
  }
}

function toHttps(url: string | undefined, fallback: string): string {
  const value = url || fallback;
  return value.replace(/^http:\/\//i, "https://");
}

/** 把接口里的回答转成列表卡片用的 LinkItem */
function mapAnswer(item: any): LinkItem {
  const answerId = String(item?.id ?? "");
  const questionId = String(item?.question?.id ?? "");
  const answerUrl = questionId
    ? `https://www.zhihu.com/question/${questionId}/answer/${answerId}`
    : `https://www.zhihu.com/answer/${answerId}`;

  return {
    id: answerId,
    url: questionId ? `https://www.zhihu.com/question/${questionId}` : answerUrl,
    answerUrl,
    title: item?.question?.title || `回答 ${answerId}`,
    excerpt: item?.excerpt || "",
    type: "question",
    imgUrl: item?.thumbnail || undefined,
    voteupCount: item?.reaction?.statistics?.like_count ?? item?.voteup_count ?? 0,
    commentCount: item?.comment_count ?? 0,
    createdTime: item?.created_time ?? item?.created ?? 0,
  };
}

/** 把接口里的文章转成列表卡片用的 LinkItem */
function mapArticle(item: any): LinkItem {
  const articleId = String(item?.id ?? "");

  return {
    id: articleId,
    url: toHttps(item?.url, `https://zhuanlan.zhihu.com/p/${articleId}`),
    title: item?.title || `文章 ${articleId}`,
    excerpt: item?.excerpt || "",
    type: "article",
    imgUrl: item?.image_url || undefined,
    voteupCount: item?.reaction?.statistics?.like_count ?? item?.voteup_count ?? 0,
    commentCount: item?.comment_count ?? 0,
    createdTime: item?.created_time ?? item?.created ?? 0,
  };
}

/**
 * 知乎作者主页数据接口
 *
 * 走网页端同款 JSON 接口（`/api/v4/members/...`），分页用 offset / limit，
 * 只要带上 Cookie + 指向作者主页的 Referer 就能正常返回，不需要额外签名。
 */
export class AuthorApi {
  /** 获取作者资料 */
  static async fetchProfile(token: string): Promise<AuthorProfile> {
    const url = `${API_BASE}/${encodeURIComponent(token)}?include=${encodeURIComponent(PROFILE_INCLUDE)}`;
    const data = await requestJson(url, token, "作者资料");

    return {
      token: data?.url_token || token,
      name: data?.name || token,
      avatar: data?.avatar_url || "",
      signature: data?.headline || data?.description || "",
      isFollowing: data?.is_following === true,
      answerCount: data?.answer_count ?? 0,
      articleCount: data?.articles_count ?? 0,
      followerCount: data?.follower_count ?? 0,
      followingCount: data?.following_count ?? 0,
      url: `https://www.zhihu.com/people/${data?.url_token || token}`,
    };
  }

  /** 获取作者的回答/文章列表（按发布时间倒序，分页） */
  static async fetchList(
    token: string,
    tab: AuthorTab,
    offset: number,
    limit: number,
  ): Promise<AuthorListResult> {
    const path = tab === "article" ? "articles" : "answers";
    const order = tab === "article" ? "" : "&order_by=created";
    const url =
      `${API_BASE}/${encodeURIComponent(token)}/${path}` +
      `?offset=${offset}&limit=${limit}${order}` +
      `&include=${encodeURIComponent(LIST_INCLUDE)}`;

    const data = await requestJson(url, token, tab === "article" ? "文章列表" : "回答列表");
    const rawItems: any[] = Array.isArray(data?.data) ? data.data : [];
    const items = rawItems.map((item) => (tab === "article" ? mapArticle(item) : mapAnswer(item)));

    // 给每个条目打上来源标记，正文页的上下篇切换靠它找回列表
    for (const item of items) {
      item.authorToken = token;
      item.authorTab = tab;
    }

    return {
      items,
      isEnd: data?.paging?.is_end === true,
      totals: data?.paging?.totals ?? 0,
    };
  }
}
