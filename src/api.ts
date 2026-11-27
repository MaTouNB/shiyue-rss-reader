import { invoke } from "@tauri-apps/api/core";
import type { Article, ArticleFilter, Feed, RefreshResult } from "./types";

export const api = {
  listFeeds: () => invoke<Feed[]>("list_feeds"),
  listArticles: (filter: ArticleFilter) =>
    invoke<Article[]>("list_articles", { filter }),
  addFeed: (url: string, category: string) =>
    invoke<Feed>("add_feed", { url, category }),
  updateFeed: (id: number, title: string, category: string) =>
    invoke<void>("update_feed", { id, title, category }),
  deleteFeed: (id: number) => invoke<void>("delete_feed", { id }),
  refreshAll: () => invoke<RefreshResult>("refresh_all"),
  refreshFeed: (id: number) => invoke<number>("refresh_feed", { id }),
  setRead: (id: number, isRead: boolean) =>
    invoke<void>("set_article_read", { id, isRead }),
  setStarred: (id: number, isStarred: boolean) =>
    invoke<void>("set_article_starred", { id, isStarred }),
  markAllRead: (feedId?: number) =>
    invoke<void>("mark_all_read", { feedId: feedId ?? null }),
  importOpml: (xml: string) => invoke<number>("import_opml", { xml }),
  exportOpml: () => invoke<string>("export_opml"),
  writeTextFile: (path: string, content: string) =>
    invoke<void>("write_text_file", { path, content }),
  fetchFullArticle: (id: number) => invoke<string>("fetch_full_article", { id }),
  fetchArticleImage: (id: number, url: string) =>
    invoke<ArrayBuffer>("fetch_article_image", { id, url }),
};
