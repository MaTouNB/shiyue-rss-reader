import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import DOMPurify from "dompurify";
import { save } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  Archive,
  Bookmark,
  Check,
  ChevronDown,
  Circle,
  ExternalLink,
  FileInput,
  FileOutput,
  Folder,
  Inbox,
  LoaderCircle,
  Menu,
  Moon,
  MoreHorizontal,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Star,
  Sun,
  Trash2,
  X,
} from "lucide-react";
import { api } from "./api";
import appIcon from "./assets/app-icon.png";
import type { Article, ArticleFilter, Feed, View } from "./types";

type Theme = "system" | "light" | "dark";
type ReaderFontSize = "small" | "medium" | "large";
type ImageMode = "auto" | "hidden";

const READER_FONT_SIZES = ["small", "medium", "large"] as const;
const IMAGE_MODES = ["auto", "hidden"] as const;
const IMAGE_PAYLOAD_HEADER_BYTES = 9;
const IMAGE_MEMORY_BUDGET_BYTES = 40 * 1024 * 1024;
const IMAGE_OBJECT_OVERHEAD_BYTES = 256 * 1024;
const ESTIMATED_DECODE_BYTES_PER_PIXEL = 8;
const IMAGE_MIME_TYPES = ["application/octet-stream", "image/png", "image/jpeg", "image/gif", "image/webp"];

const estimatedImageMemory = (compressedBytes: number, width: number, height: number) =>
  compressedBytes + width * height * ESTIMATED_DECODE_BYTES_PER_PIXEL + IMAGE_OBJECT_OVERHEAD_BYTES;

const storedChoice = <T extends string>(key: string, choices: readonly T[], fallback: T): T => {
  try {
    const value = localStorage.getItem(key);
    return value && (choices as readonly string[]).includes(value) ? value as T : fallback;
  } catch {
    return fallback;
  }
};

const readableError = (error: unknown) =>
  typeof error === "string" ? error : error instanceof Error ? error.message : "发生了未知错误";

const formatDate = (value: string | null) => {
  if (!value) return "日期未知";
  const date = new Date(value);
  const today = new Date();
  const elapsed = today.getTime() - date.getTime();
  if (elapsed >= 0 && elapsed < 60 * 60 * 1000) return `${Math.max(1, Math.floor(elapsed / 60000))} 分钟前`;
  if (elapsed >= 0 && elapsed < 24 * 60 * 60 * 1000) return `${Math.floor(elapsed / 3600000)} 小时前`;
  return new Intl.DateTimeFormat("zh-CN", {
    month: "short",
    day: "numeric",
    year: date.getFullYear() === today.getFullYear() ? undefined : "numeric",
  }).format(date);
};

const stripHtml = (value?: string | null) => {
  if (!value) return "";
  const document = new DOMParser().parseFromString(value, "text/html");
  return document.body.textContent?.replace(/\s+/g, " ").trim() ?? "";
};

const prepareArticleHtml = (value: string, baseUrl: string, imageMode: ImageMode) => {
  const sanitized = DOMPurify.sanitize(value, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ["style"],
    FORBID_ATTR: ["style"],
  });
  const parsed = new DOMParser().parseFromString(sanitized, "text/html");
  for (const selector of [
    ".article__main__content",
    ".post-content",
    ".entry-content",
    ".article-content",
    ".article-body",
    ".story-body",
    ".c-entry-content",
  ]) {
    const readable = parsed.querySelector<HTMLElement>(selector);
    if ((readable?.textContent?.trim().length ?? 0) >= 200) {
      parsed.body.innerHTML = readable!.innerHTML;
      break;
    }
  }
  parsed.querySelectorAll("video, audio, iframe, object, embed").forEach((element) => element.remove());
  parsed.querySelectorAll<HTMLElement>("[href], [src]").forEach((element) => {
    for (const attribute of ["href", "src"]) {
      const current = element.getAttribute(attribute);
      if (!current || current.startsWith("data:") || current.startsWith("#")) continue;
      try { element.setAttribute(attribute, new URL(current, baseUrl).toString()); } catch { /* keep original */ }
    }
  });
  parsed.querySelectorAll("a").forEach((anchor) => {
    const destination = anchor.getAttribute("href") || "";
    anchor.setAttribute("rel", "noreferrer");
    if (READ_MORE_PATTERN.test(anchor.textContent || "")) {
      anchor.dataset.readerFull = "true";
      anchor.setAttribute("href", "#reader-full");
    } else if (destination) {
      anchor.dataset.externalUrl = destination;
      anchor.setAttribute("href", "#external-link");
    }
  });
  parsed.querySelectorAll("picture source").forEach((source) => source.remove());
  parsed.querySelectorAll("img").forEach((image) => {
    let source = image.getAttribute("src") || "";
    if (!source) {
      const firstCandidate = image.getAttribute("srcset")?.split(",")[0]?.trim().split(/\s+/)[0];
      if (firstCandidate) {
        try { source = new URL(firstCandidate, baseUrl).toString(); } catch { /* keep empty */ }
      }
    }
    image.removeAttribute("src");
    image.removeAttribute("srcset");
    image.removeAttribute("sizes");
    if (imageMode === "hidden") {
      image.setAttribute("aria-hidden", "true");
      return;
    }
    if (!source.startsWith("http://") && !source.startsWith("https://")) {
      image.setAttribute("aria-hidden", "true");
      image.classList.add("image-load-failed");
      return;
    }
    image.dataset.readerImageUrl = source;
    image.classList.add("reader-image", "reader-image--pending");
  });
  return parsed.body.innerHTML;
};

const READ_MORE_PATTERN = /(查看全文|查看原文|阅读全文|阅读原文|继续阅读|展开全文|read\s*(more|full)|continue\s*reading)/i;

function App() {
  const [feeds, setFeeds] = useState<Feed[]>([]);
  const [articles, setArticles] = useState<Article[]>([]);
  const [view, setView] = useState<View>({ kind: "all" });
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [search, setSearch] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [modal, setModal] = useState<"add" | "settings" | null>(null);
  const [editingFeed, setEditingFeed] = useState<Feed | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [theme, setTheme] = useState<Theme>(() => (localStorage.getItem("theme") as Theme) || "system");
  const [refreshMinutes, setRefreshMinutes] = useState(() => Number(localStorage.getItem("refreshMinutes") || 30));
  const [readerFontSize, setReaderFontSize] = useState<ReaderFontSize>(() => storedChoice("reader.fontSize.v1", READER_FONT_SIZES, "medium"));
  const [imageMode, setImageMode] = useState<ImageMode>(() => storedChoice("reader.imageMode.v1", IMAGE_MODES, "auto"));
  const searchRef = useRef<HTMLInputElement>(null);

  const selected = useMemo(
    () => articles.find((article) => article.id === selectedId) ?? null,
    [articles, selectedId],
  );

  const filter = useMemo<ArticleFilter>(() => {
    const next: ArticleFilter = {};
    if (view.kind === "feed") next.feed_id = view.id;
    if (view.kind === "category") next.category = view.label;
    if (view.kind === "unread") next.unread_only = true;
    if (view.kind === "starred") next.starred_only = true;
    if (search.trim()) next.search = search.trim();
    return next;
  }, [view, search]);

  const refreshLists = useCallback(async (nextFilter = filter) => {
    const [nextFeeds, nextArticles] = await Promise.all([api.listFeeds(), api.listArticles(nextFilter)]);
    setFeeds(nextFeeds);
    setArticles(nextArticles);
    setSelectedId((id) => (id && nextArticles.some((article) => article.id === id) ? id : nextArticles[0]?.id ?? null));
  }, [filter]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    refreshLists()
      .catch((error) => active && setToast(readableError(error)))
      .finally(() => active && setLoading(false));
    return () => { active = false; };
  }, [refreshLists]);

  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = theme;
    localStorage.setItem("theme", theme);
  }, [theme]);

  const refreshAll = useCallback(async (quiet = false) => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      const result = await api.refreshAll();
      await refreshLists();
      if (!quiet) {
        if (result.failed) {
          const update = result.inserted ? `已获取 ${result.inserted} 篇新文章，` : "";
          setToast(`${update}${result.failed} 个订阅刷新失败`);
        } else {
          setToast(result.inserted ? `已获取 ${result.inserted} 篇新文章` : "已经是最新内容");
        }
      }
    } catch (error) {
      if (!quiet) setToast(readableError(error));
    } finally {
      setRefreshing(false);
    }
  }, [refreshLists, refreshing]);

  useEffect(() => {
    if (!refreshMinutes) return;
    const timer = window.setInterval(() => void refreshAll(true), refreshMinutes * 60_000);
    return () => window.clearInterval(timer);
  }, [refreshMinutes, refreshAll]);

  const selectArticle = useCallback(async (article: Article) => {
    setSelectedId(article.id);
    if (!article.is_read) {
      setArticles((items) => items.map((item) => item.id === article.id ? { ...item, is_read: true } : item));
      setFeeds((items) => items.map((feed) => feed.id === article.feed_id ? { ...feed, unread_count: Math.max(0, feed.unread_count - 1) } : feed));
      try { await api.setRead(article.id, true); } catch (error) { setToast(readableError(error)); }
    }
  }, []);

  const toggleStar = useCallback(async (article: Article) => {
    const value = !article.is_starred;
    setArticles((items) => items.map((item) => item.id === article.id ? { ...item, is_starred: value } : item));
    try { await api.setStarred(article.id, value); } catch (error) { setToast(readableError(error)); }
  }, []);

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      const tag = (event.target as HTMLElement).tagName;
      if (["INPUT", "TEXTAREA", "SELECT"].includes(tag)) return;
      if (event.key === "/") {
        event.preventDefault(); setSearchOpen(true); requestAnimationFrame(() => searchRef.current?.focus());
      } else if (event.key.toLowerCase() === "r") {
        event.preventDefault(); void refreshAll();
      } else if (event.key.toLowerCase() === "s" && selected) {
        event.preventDefault(); void toggleStar(selected);
      } else if (["j", "ArrowDown", "k", "ArrowUp"].includes(event.key) && articles.length) {
        event.preventDefault();
        const index = Math.max(0, articles.findIndex((article) => article.id === selectedId));
        const direction = event.key === "j" || event.key === "ArrowDown" ? 1 : -1;
        void selectArticle(articles[Math.min(articles.length - 1, Math.max(0, index + direction))]);
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [articles, refreshAll, selectArticle, selected, selectedId, toggleStar]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 3600);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const categories = useMemo(() => {
    const groups = new Map<string, Feed[]>();
    feeds.forEach((feed) => groups.set(feed.category, [...(groups.get(feed.category) || []), feed]));
    return [...groups.entries()];
  }, [feeds]);

  const title = view.kind === "all" ? "全部文章" : view.kind === "unread" ? "未读" : view.kind === "starred" ? "收藏" : view.label;
  const unreadTotal = feeds.reduce((sum, feed) => sum + feed.unread_count, 0);

  const chooseView = (next: View) => {
    setView(next); setSelectedId(null); setSidebarOpen(false);
  };

  const markAllRead = async () => {
    try {
      await api.markAllRead(view.kind === "feed" ? view.id : undefined);
      await refreshLists();
      setToast("已全部标记为已读");
    } catch (error) { setToast(readableError(error)); }
  };

  return (
    <main className="app-shell">
      <aside className={`sidebar ${sidebarOpen ? "sidebar--open" : ""}`} aria-label="订阅导航">
        <div className="window-drag" data-tauri-drag-region />
        <div className="brand-row">
          <div className="brand-mark"><img src={appIcon} alt="" /></div>
          <span>拾阅</span>
          <button className="icon-button sidebar-close" onClick={() => setSidebarOpen(false)} aria-label="关闭导航"><X size={18} /></button>
        </div>
        <nav className="nav-scroll">
          <NavButton active={view.kind === "all"} icon={<Inbox />} label="全部文章" count={articles.length} onClick={() => chooseView({ kind: "all" })} />
          <NavButton active={view.kind === "unread"} icon={<Circle />} label="未读" count={unreadTotal} onClick={() => chooseView({ kind: "unread" })} />
          <NavButton active={view.kind === "starred"} icon={<Star />} label="收藏" onClick={() => chooseView({ kind: "starred" })} />

          <div className="section-label"><span>订阅源</span><button className="mini-button" onClick={() => setModal("add")} aria-label="添加订阅"><Plus size={15} /></button></div>
          {categories.map(([category, categoryFeeds]) => (
            <FeedGroup
              key={category}
              category={category}
              feeds={categoryFeeds}
              view={view}
              onSelectCategory={() => chooseView({ kind: "category", label: category })}
              onSelectFeed={(feed) => chooseView({ kind: "feed", id: feed.id, label: feed.title })}
              onEdit={setEditingFeed}
            />
          ))}
          {!feeds.length && !loading && (
            <button className="empty-feeds" onClick={() => setModal("add")}>
              <Plus size={18} /> 添加第一个订阅
            </button>
          )}
        </nav>
        <div className="sidebar-footer">
          <button className="nav-button" onClick={() => setModal("settings")}><Settings size={17} /><span>设置</span></button>
        </div>
      </aside>

      <section className="article-list-panel">
        <header className="panel-toolbar" data-tauri-drag-region>
          <button className="icon-button menu-button" onClick={() => setSidebarOpen(true)} aria-label="打开导航"><Menu size={19} /></button>
          <div className="toolbar-title">
            <h1>{title}</h1><span>{articles.length} 篇</span>
          </div>
          <div className="toolbar-actions">
            {searchOpen ? (
              <label className="search-box">
                <Search size={15} />
                <input ref={searchRef} value={search} onChange={(event) => setSearch(event.target.value)} placeholder="搜索文章" autoFocus />
                <button onClick={() => { setSearch(""); setSearchOpen(false); }} aria-label="关闭搜索"><X size={14} /></button>
              </label>
            ) : <button className="icon-button" onClick={() => setSearchOpen(true)} aria-label="搜索"><Search size={17} /></button>}
            <button className="icon-button" onClick={() => void refreshAll()} aria-label="刷新全部订阅" disabled={refreshing}>
              <RefreshCw size={17} className={refreshing ? "spin" : ""} />
            </button>
            <button className="icon-button" onClick={() => void markAllRead()} aria-label="全部标记为已读"><Check size={18} /></button>
          </div>
        </header>
        <div className="article-list" role="listbox" aria-label="文章列表">
          {loading ? <ListSkeleton /> : articles.length ? articles.map((article) => (
            <ArticleRow key={article.id} article={article} active={article.id === selectedId} onSelect={() => void selectArticle(article)} onStar={() => void toggleStar(article)} />
          )) : <EmptyState search={search} hasFeeds={!!feeds.length} onAdd={() => setModal("add")} />}
        </div>
      </section>

      <article className="reader-panel">
        {selected ? <Reader article={selected} fontSize={readerFontSize} imageMode={imageMode} onStar={() => void toggleStar(selected)} onContent={(content) => setArticles((items) => items.map((item) => item.id === selected.id ? { ...item, content } : item))} /> : <ReaderWelcome onAdd={() => setModal("add")} />}
      </article>

      {(modal === "add" || editingFeed) && (
        <FeedModal
          feed={editingFeed}
          categories={categories.map(([category]) => category)}
          onClose={() => { setModal(null); setEditingFeed(null); }}
          onSaved={async (message) => { setModal(null); setEditingFeed(null); await refreshLists(); setToast(message); }}
          onDeleted={async () => { setEditingFeed(null); await refreshLists(); setToast("订阅已删除"); }}
        />
      )}
      {modal === "settings" && (
        <SettingsModal
          theme={theme}
          refreshMinutes={refreshMinutes}
          readerFontSize={readerFontSize}
          imageMode={imageMode}
          onTheme={setTheme}
          onRefreshMinutes={(value) => { setRefreshMinutes(value); localStorage.setItem("refreshMinutes", String(value)); }}
          onReaderFontSize={(value) => { setReaderFontSize(value); localStorage.setItem("reader.fontSize.v1", value); }}
          onImageMode={(value) => { setImageMode(value); localStorage.setItem("reader.imageMode.v1", value); }}
          onImported={async (count) => { await refreshLists(); setToast(`已导入 ${count} 个订阅`); }}
          onToast={setToast}
          onClose={() => setModal(null)}
        />
      )}
      {toast && <div className="toast" role="status"><Check size={16} />{toast}</div>}
      {sidebarOpen && <button className="sidebar-backdrop" onClick={() => setSidebarOpen(false)} aria-label="关闭导航" />}
    </main>
  );
}

function NavButton({ active, icon, label, count, onClick }: { active: boolean; icon: React.ReactNode; label: string; count?: number; onClick: () => void }) {
  return <button className={`nav-button ${active ? "active" : ""}`} onClick={onClick}>{icon}<span>{label}</span>{count !== undefined && <small>{count}</small>}</button>;
}

function FeedGroup({ category, feeds, view, onSelectCategory, onSelectFeed, onEdit }: { category: string; feeds: Feed[]; view: View; onSelectCategory: () => void; onSelectFeed: (feed: Feed) => void; onEdit: (feed: Feed) => void }) {
  const [open, setOpen] = useState(true);
  const count = feeds.reduce((sum, feed) => sum + feed.unread_count, 0);
  return <div className="feed-group">
    <div className="feed-category-row">
      <button className="category-toggle" onClick={() => setOpen((value) => !value)} aria-label={`${open ? "收起" : "展开"}${category}`}><ChevronDown size={14} className={open ? "" : "rotated"} /></button>
      <button className={`category-name ${view.kind === "category" && view.label === category ? "active" : ""}`} onClick={onSelectCategory}><Folder size={15} /><span>{category}</span>{count > 0 && <small>{count}</small>}</button>
    </div>
    {open && <div className="feed-items">{feeds.map((feed) => (
      <div className="feed-row" key={feed.id}>
        <button className={`feed-button ${view.kind === "feed" && view.id === feed.id ? "active" : ""}`} onClick={() => onSelectFeed(feed)}>
          <span className="feed-favicon">{feed.title.slice(0, 1).toUpperCase()}</span><span>{feed.title}</span>{feed.unread_count > 0 && <small>{feed.unread_count}</small>}
        </button>
        <button className="feed-more" onClick={() => onEdit(feed)} aria-label={`编辑 ${feed.title}`}><MoreHorizontal size={14} /></button>
      </div>
    ))}</div>}
  </div>;
}

function ArticleRow({ article, active, onSelect, onStar }: { article: Article; active: boolean; onSelect: () => void; onStar: () => void }) {
  const summary = stripHtml(article.summary || article.content).slice(0, 130);
  return <div className={`article-row ${active ? "active" : ""} ${article.is_read ? "read" : ""}`} role="option" aria-selected={active}>
    <button className="article-row-main" onClick={onSelect}>
      <div className="article-meta"><span className="source-name">{article.feed_title}</span><time>{formatDate(article.published_at)}</time></div>
      <h2>{!article.is_read && <i aria-label="未读" />}{article.title}</h2>
      {summary && <p>{summary}</p>}
    </button>
    <button className={`row-star ${article.is_starred ? "selected" : ""}`} onClick={onStar} aria-label={article.is_starred ? "取消收藏" : "收藏"}><Star size={15} fill={article.is_starred ? "currentColor" : "none"} /></button>
  </div>;
}

function Reader({ article, fontSize, imageMode, onStar, onContent }: { article: Article; fontSize: ReaderFontSize; imageMode: ImageMode; onStar: () => void; onContent: (content: string) => void }) {
  const [loadingFull, setLoadingFull] = useState(false);
  const [loadedFull, setLoadedFull] = useState(false);
  const [fullError, setFullError] = useState("");
  const readerScrollRef = useRef<HTMLDivElement>(null);
  const progressRef = useRef<HTMLDivElement>(null);
  const proseRef = useRef<HTMLDivElement>(null);
  const progressFrameRef = useRef<number | null>(null);
  const sourceHtml = article.content || article.summary || "<p>该文章没有提供正文摘要。</p>";
  const cleanHtml = useMemo(() => prepareArticleHtml(sourceHtml, article.url, imageMode), [sourceHtml, article.url, imageMode]);
  const plainText = useMemo(() => stripHtml(sourceHtml), [sourceHtml]);
  const isExcerpt = plainText.length < 2500;
  const readingMinutes = useMemo(() => {
    const hanCharacters = plainText.match(/[\u3400-\u9fff]/g)?.length ?? 0;
    const latinWords = plainText.match(/[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*/g)?.length ?? 0;
    return Math.max(1, Math.ceil(hanCharacters / 400 + latinWords / 220));
  }, [plainText]);

  const updateReadingProgress = useCallback(() => {
    const scroll = readerScrollRef.current;
    const progress = progressRef.current;
    if (!scroll || !progress) return;
    const available = scroll.scrollHeight - scroll.clientHeight;
    const value = available > 0 ? Math.min(1, Math.max(0, scroll.scrollTop / available)) : 0;
    progress.style.transform = `scaleX(${value})`;
    progress.setAttribute("aria-valuenow", String(Math.round(value * 100)));
  }, []);

  const scheduleProgressUpdate = useCallback(() => {
    if (progressFrameRef.current !== null) return;
    progressFrameRef.current = window.requestAnimationFrame(() => {
      progressFrameRef.current = null;
      updateReadingProgress();
    });
  }, [updateReadingProgress]);

  useLayoutEffect(() => {
    if (progressFrameRef.current !== null) window.cancelAnimationFrame(progressFrameRef.current);
    progressFrameRef.current = null;
    if (readerScrollRef.current) readerScrollRef.current.scrollTop = 0;
    updateReadingProgress();
  }, [article.id, updateReadingProgress]);

  useEffect(() => {
    scheduleProgressUpdate();
  }, [cleanHtml, scheduleProgressUpdate]);

  useEffect(() => () => {
    if (progressFrameRef.current !== null) window.cancelAnimationFrame(progressFrameRef.current);
  }, []);

  useEffect(() => {
    setLoadingFull(false); setLoadedFull(false); setFullError("");
  }, [article.id]);

  useEffect(() => {
    const root = proseRef.current;
    const scrollRoot = readerScrollRef.current;
    if (!root || !scrollRoot || imageMode === "hidden") return;
    let cancelled = false;
    let activeLoad: ManagedImage | null = null;
    let residentMemoryBytes = 0;
    let rebalanceFrame: number | null = null;

    type ManagedImage = {
      image: HTMLImageElement;
      source: string;
      nearby: boolean;
      status: "idle" | "loading" | "loaded" | "deferred" | "failed";
      objectUrl?: string;
      memoryBytes: number;
      estimatedMemoryBytes: number;
      generation: number;
    };

    const records = new Map<HTMLImageElement, ManagedImage>();

    const setVisualState = (record: ManagedImage, state: "pending" | "loading" | "loaded" | "deferred" | "failed") => {
      record.image.classList.remove("reader-image--pending", "reader-image--loading", "reader-image--loaded", "reader-image--deferred", "image-load-failed");
      if (state === "pending") record.image.classList.add("reader-image--pending");
      if (state === "loading") record.image.classList.add("reader-image--loading");
      if (state === "loaded") record.image.classList.add("reader-image--loaded");
      if (state === "deferred") record.image.classList.add("reader-image--deferred");
      if (state === "failed") record.image.classList.add("image-load-failed");
      if (state === "loading") record.image.setAttribute("aria-busy", "true");
      else record.image.removeAttribute("aria-busy");
    };

    const release = (record: ManagedImage, nextStatus: "idle" | "failed" = "idle") => {
      if (record.objectUrl) {
        record.generation += 1;
        record.image.removeAttribute("src");
        URL.revokeObjectURL(record.objectUrl);
        residentMemoryBytes = Math.max(0, residentMemoryBytes - record.memoryBytes);
        record.objectUrl = undefined;
        record.memoryBytes = 0;
      }
      record.status = nextStatus;
      setVisualState(record, nextStatus === "failed" ? "failed" : record.estimatedMemoryBytes ? "deferred" : "pending");
    };

    const distanceFromViewport = (record: ManagedImage) => {
      const viewport = scrollRoot.getBoundingClientRect();
      const bounds = record.image.getBoundingClientRect();
      const overlap = Math.max(0, Math.min(bounds.bottom, viewport.bottom) - Math.max(bounds.top, viewport.top));
      if (overlap > 0) {
        const centerOffset = Math.abs((bounds.top + bounds.bottom - viewport.top - viewport.bottom) / 2);
        return -overlap + centerOffset / 100_000;
      }
      if (bounds.bottom < viewport.top) return viewport.top - bounds.bottom;
      return bounds.top - viewport.bottom;
    };

    const evictionCandidates = (candidate: ManagedImage) => {
      const candidateDistance = distanceFromViewport(candidate);
      return [...records.values()]
        .filter((record) => record !== candidate && record.status === "loaded" && record.memoryBytes > 0)
        .map((record) => ({ record, distance: distanceFromViewport(record) }))
        .filter(({ record, distance }) => !record.nearby || distance > candidateDistance)
        .sort((left, right) => right.distance - left.distance);
    };

    const canMakeRoom = (candidate: ManagedImage, memoryBytes: number) => {
      if (memoryBytes > IMAGE_MEMORY_BUDGET_BYTES) return false;
      let available = IMAGE_MEMORY_BUDGET_BYTES - residentMemoryBytes;
      if (available >= memoryBytes) return true;
      for (const { record } of evictionCandidates(candidate)) {
        available += record.memoryBytes;
        if (available >= memoryBytes) return true;
      }
      return false;
    };

    const makeRoom = (candidate: ManagedImage, memoryBytes: number) => {
      if (!canMakeRoom(candidate, memoryBytes)) return false;
      for (const { record } of evictionCandidates(candidate)) {
        if (residentMemoryBytes + memoryBytes <= IMAGE_MEMORY_BUDGET_BYTES) break;
        release(record);
      }
      return residentMemoryBytes + memoryBytes <= IMAGE_MEMORY_BUDGET_BYTES;
    };

    const nextCandidate = () => {
      const candidates = [...records.values()]
        .filter((record) => record.nearby && (record.status === "idle" || record.status === "deferred"))
        .sort((left, right) => distanceFromViewport(left) - distanceFromViewport(right));
      const candidate = candidates[0];
      if (!candidate) return null;
      const provisionalBytes = candidate.estimatedMemoryBytes || IMAGE_OBJECT_OVERHEAD_BYTES;
      return canMakeRoom(candidate, provisionalBytes) ? candidate : null;
    };

    const pump = () => {
      if (cancelled || activeLoad) return;
      const record = nextCandidate();
      if (!record) return;
      activeLoad = record;
      record.status = "loading";
      setVisualState(record, "loading");
      void (async () => {
        if (cancelled || !record.nearby) {
          if (!cancelled) release(record);
          return;
        }
        try {
          const raw = await api.fetchArticleImage(article.id, record.source);
          if (cancelled || !record.nearby) {
            if (!cancelled) release(record);
            return;
          }
          if (raw.byteLength <= IMAGE_PAYLOAD_HEADER_BYTES) throw new Error("图片数据不完整");
          const header = new DataView(raw, 0, IMAGE_PAYLOAD_HEADER_BYTES);
          const mime = IMAGE_MIME_TYPES[header.getUint8(0)];
          const width = header.getUint32(1, true);
          const height = header.getUint32(5, true);
          const compressedBytes = raw.byteLength - IMAGE_PAYLOAD_HEADER_BYTES;
          const memoryBytes = estimatedImageMemory(compressedBytes, width, height);
          if (!mime || !width || !height || !Number.isSafeInteger(memoryBytes)) throw new Error("图片元数据异常");
          record.estimatedMemoryBytes = memoryBytes;
          if (!makeRoom(record, memoryBytes)) {
            record.status = "deferred";
            setVisualState(record, "deferred");
            return;
          }

          if (!record.image.hasAttribute("width")) record.image.setAttribute("width", String(width));
          if (!record.image.hasAttribute("height")) record.image.setAttribute("height", String(height));

          const objectUrl = URL.createObjectURL(new Blob(
            [new Uint8Array(raw, IMAGE_PAYLOAD_HEADER_BYTES)],
            { type: mime },
          ));
          if (cancelled || !record.nearby) {
            URL.revokeObjectURL(objectUrl);
            record.status = "idle";
            return;
          }

          record.objectUrl = objectUrl;
          record.memoryBytes = memoryBytes;
          record.generation += 1;
          const generation = record.generation;
          residentMemoryBytes += memoryBytes;
          await new Promise<void>((resolve, reject) => {
            record.image.addEventListener("load", () => resolve(), { once: true });
            record.image.addEventListener("error", () => reject(new Error("图片解码失败")), { once: true });
            record.image.src = objectUrl;
          });
          if (cancelled || record.generation !== generation) return;
          if (!record.nearby) {
            release(record);
            return;
          }
          record.status = "loaded";
          setVisualState(record, "loaded");
        } catch {
          if (!cancelled) {
            release(record, "failed");
            record.image.alt = record.image.alt || "图片已跳过";
          }
        } finally {
          if (activeLoad === record) activeLoad = null;
          pump();
        }
      })();
    };

    const images = root.querySelectorAll<HTMLImageElement>("img[data-reader-image-url]");
    images.forEach((image) => {
      const source = image.dataset.readerImageUrl;
      if (!source) return;
      records.set(image, {
        image,
        source,
        nearby: false,
        status: "idle",
        memoryBytes: 0,
        estimatedMemoryBytes: 0,
        generation: 0,
      });
    });

    const observer = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        const record = records.get(entry.target as HTMLImageElement);
        if (!record) return;
        record.nearby = entry.isIntersecting;
        if (!record.nearby && record.status === "loaded") release(record);
      });
      pump();
    }, { root: scrollRoot, rootMargin: "600px 0px", threshold: 0.01 });

    records.forEach((record) => observer.observe(record.image));

    const scheduleRebalance = () => {
      if (rebalanceFrame !== null) return;
      rebalanceFrame = window.requestAnimationFrame(() => {
        rebalanceFrame = null;
        pump();
      });
    };
    scrollRoot.addEventListener("scroll", scheduleRebalance, { passive: true });
    window.addEventListener("resize", scheduleRebalance);

    return () => {
      cancelled = true;
      observer.disconnect();
      scrollRoot.removeEventListener("scroll", scheduleRebalance);
      window.removeEventListener("resize", scheduleRebalance);
      if (rebalanceFrame !== null) window.cancelAnimationFrame(rebalanceFrame);
      records.forEach((record) => {
        if (record.objectUrl) {
          record.image.removeAttribute("src");
          URL.revokeObjectURL(record.objectUrl);
          record.objectUrl = undefined;
        }
      });
    };
  }, [article.id, cleanHtml, imageMode]);

  const loadFull = async () => {
    if (loadingFull || !article.url) return;
    setLoadingFull(true); setFullError("");
    try {
      const content = await api.fetchFullArticle(article.id);
      onContent(content); setLoadedFull(true);
    } catch (error) {
      setFullError(readableError(error));
    } finally { setLoadingFull(false); }
  };

  const openExternal = async (url: string) => {
    try { await openUrl(url); } catch (error) { setFullError(readableError(error)); }
  };

  const handleProseClick = (event: React.MouseEvent<HTMLDivElement>) => {
    const anchor = (event.target as HTMLElement).closest("a");
    if (!anchor) return;
    event.preventDefault();
    if (!loadedFull && anchor.dataset.readerFull === "true") void loadFull();
    else if (anchor.dataset.externalUrl) void openExternal(anchor.dataset.externalUrl);
  };

  return <div ref={readerScrollRef} className="reader-scroll" data-reader-font={fontSize} data-image-mode={imageMode} onScroll={scheduleProgressUpdate}>
    <header className="reader-toolbar" data-tauri-drag-region>
      <span className="reader-source">{article.feed_title}</span>
      <div className="reader-toolbar-actions">
        <button className={`icon-button ${article.is_starred ? "selected" : ""}`} onClick={onStar} aria-label={article.is_starred ? "取消收藏" : "收藏"}><Bookmark size={17} fill={article.is_starred ? "currentColor" : "none"} /></button>
        {article.url && <button className="icon-button" onClick={() => void openExternal(article.url)} aria-label="在原网站打开"><ExternalLink size={17} /></button>}
      </div>
      <div ref={progressRef} className="reading-progress" role="progressbar" aria-label="阅读进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={0} />
    </header>
    <div className="reader-content">
      <p className="reader-kicker">{article.feed_title}</p>
      <h1>{article.title}</h1>
      <div className="reader-byline">
        {article.author && <span>{article.author}</span>}<time>{formatDate(article.published_at)}</time><span>约 {readingMinutes} 分钟</span>
      </div>
      <div className="reader-divider" />
      <div ref={proseRef} className="prose" onClick={handleProseClick} dangerouslySetInnerHTML={{ __html: cleanHtml }} />
      {fullError && <p className="full-article-error">{fullError}</p>}
      {article.url && <div className="reader-actions">
        {isExcerpt && !loadedFull && <button className="primary-button" onClick={() => void loadFull()} disabled={loadingFull}>{loadingFull ? <LoaderCircle size={16} className="spin" /> : <Archive size={16} />}{loadingFull ? "正在提取正文…" : "在应用内展开全文"}</button>}
        <button className="original-link" onClick={() => void openExternal(article.url)}>打开原网站 <ExternalLink size={15} /></button>
      </div>}
    </div>
  </div>;
}

function ReaderWelcome({ onAdd }: { onAdd: () => void }) {
  return <div className="reader-welcome"><div className="welcome-art"><img src={appIcon} alt="拾阅 Logo" /></div><h2>留一点时间，读真正重要的内容。</h2><p>选择左侧文章开始阅读，或者添加一个你喜欢的网站。</p><button className="primary-button" onClick={onAdd}><Plus size={17} />添加订阅</button></div>;
}

function EmptyState({ search, hasFeeds, onAdd }: { search: string; hasFeeds: boolean; onAdd: () => void }) {
  return <div className="empty-state"><Archive size={28} /><h2>{search ? "没有匹配的文章" : hasFeeds ? "这里暂时没有文章" : "从一个订阅开始"}</h2><p>{search ? "试试更短或不同的关键词。" : hasFeeds ? "点击右上角刷新，获取最新内容。" : "粘贴 RSS 地址，文章就会安静地汇集在这里。"}</p>{!hasFeeds && <button className="primary-button" onClick={onAdd}><Plus size={17} />添加订阅</button>}</div>;
}

function ListSkeleton() {
  return <div className="skeleton-list">{Array.from({ length: 6 }, (_, index) => <div className="skeleton-row" key={index}><i /><b /><span /></div>)}</div>;
}

function Modal({ title, subtitle, onClose, children }: { title: string; subtitle?: string; onClose: () => void; children: React.ReactNode }) {
  useEffect(() => {
    const handler = (event: KeyboardEvent) => event.key === "Escape" && onClose();
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [onClose]);
  return <div className="modal-backdrop" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && onClose()}><section className="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title"><button className="modal-close icon-button" onClick={onClose} aria-label="关闭"><X size={18} /></button><h2 id="modal-title">{title}</h2>{subtitle && <p className="modal-subtitle">{subtitle}</p>}{children}</section></div>;
}

function FeedModal({ feed, categories, onClose, onSaved, onDeleted }: { feed: Feed | null; categories: string[]; onClose: () => void; onSaved: (message: string) => Promise<void>; onDeleted: () => Promise<void> }) {
  const [url, setUrl] = useState(feed?.url || "");
  const [title, setTitle] = useState(feed?.title || "");
  const [category, setCategory] = useState(feed?.category || "未分类");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = async (event: React.FormEvent) => {
    event.preventDefault(); setBusy(true); setError("");
    try {
      if (feed) { await api.updateFeed(feed.id, title, category); await onSaved("订阅信息已更新"); }
      else { await api.addFeed(url, category); await onSaved("订阅已添加"); }
    } catch (reason) { setError(readableError(reason)); setBusy(false); }
  };
  const remove = async () => {
    if (!feed || !window.confirm(`确定删除“${feed.title}”及其本地文章吗？此操作无法撤销。`)) return;
    setBusy(true);
    try { await api.deleteFeed(feed.id); await onDeleted(); } catch (reason) { setError(readableError(reason)); setBusy(false); }
  };
  return <Modal title={feed ? "编辑订阅" : "添加 RSS 订阅"} subtitle={feed ? "修改显示名称或整理到其他分类。" : "粘贴网站的 RSS 或 Atom 地址，我们会读取最近的文章。"} onClose={onClose}>
    <form onSubmit={submit} className="form-stack">
      {!feed && <label><span>订阅地址</span><input type="url" value={url} onChange={(event) => setUrl(event.target.value)} placeholder="https://example.com/feed.xml" required autoFocus /></label>}
      {feed && <label><span>显示名称</span><input value={title} onChange={(event) => setTitle(event.target.value)} required autoFocus /></label>}
      <label><span>分类</span><input list="category-list" value={category} onChange={(event) => setCategory(event.target.value)} placeholder="未分类" /><datalist id="category-list">{categories.map((item) => <option value={item} key={item} />)}</datalist></label>
      {error && <p className="form-error">{error}</p>}
      <div className="modal-actions">{feed && <button type="button" className="danger-button" onClick={() => void remove()} disabled={busy}><Trash2 size={16} />删除</button>}<span /><button type="button" className="secondary-button" onClick={onClose}>取消</button><button className="primary-button" disabled={busy}>{busy && <LoaderCircle className="spin" size={16} />}{feed ? "保存" : "添加订阅"}</button></div>
    </form>
  </Modal>;
}

function SettingsModal({ theme, refreshMinutes, readerFontSize, imageMode, onTheme, onRefreshMinutes, onReaderFontSize, onImageMode, onImported, onToast, onClose }: { theme: Theme; refreshMinutes: number; readerFontSize: ReaderFontSize; imageMode: ImageMode; onTheme: (theme: Theme) => void; onRefreshMinutes: (value: number) => void; onReaderFontSize: (value: ReaderFontSize) => void; onImageMode: (value: ImageMode) => void; onImported: (count: number) => Promise<void>; onToast: (message: string) => void; onClose: () => void }) {
  const importInput = useRef<HTMLInputElement>(null);
  const importFile = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]; if (!file) return;
    try { const count = await api.importOpml(await file.text()); await onImported(count); } catch (error) { onToast(readableError(error)); }
    event.target.value = "";
  };
  const exportFile = async () => {
    try {
      const path = await save({ defaultPath: "拾阅订阅.opml", filters: [{ name: "OPML", extensions: ["opml", "xml"] }] });
      if (!path) return;
      await api.writeTextFile(path, await api.exportOpml());
      onToast("OPML 已导出");
    } catch (error) { onToast(readableError(error)); }
  };
  return <Modal title="设置" subtitle="偏好设置只保存在这台设备上。" onClose={onClose}>
    <div className="settings-section"><h3>外观</h3><div className="segmented">
      <button type="button" className={theme === "system" ? "active" : ""} aria-pressed={theme === "system"} onClick={() => onTheme("system")}><Settings size={15} />跟随系统</button>
      <button type="button" className={theme === "light" ? "active" : ""} aria-pressed={theme === "light"} onClick={() => onTheme("light")}><Sun size={15} />浅色</button>
      <button type="button" className={theme === "dark" ? "active" : ""} aria-pressed={theme === "dark"} onClick={() => onTheme("dark")}><Moon size={15} />深色</button>
    </div></div>
    <div className="settings-section"><h3>阅读</h3><p>调整正文显示，修改后立即生效。</p>
      <div className="settings-row settings-row--reading"><div><h4>正文字号</h4><p>标题和界面尺寸保持不变</p></div><div className="segmented segmented--compact">
        <button type="button" className={readerFontSize === "small" ? "active" : ""} aria-pressed={readerFontSize === "small"} onClick={() => onReaderFontSize("small")}>小</button>
        <button type="button" className={readerFontSize === "medium" ? "active" : ""} aria-pressed={readerFontSize === "medium"} onClick={() => onReaderFontSize("medium")}>标准</button>
        <button type="button" className={readerFontSize === "large" ? "active" : ""} aria-pressed={readerFontSize === "large"} onClick={() => onReaderFontSize("large")}>大</button>
      </div></div>
      <div className="settings-row settings-row--reading"><div><h4>文章图片</h4><p>按实际像素动态管理，内存预算 40 MB；不写入磁盘</p></div><select value={imageMode} onChange={(event) => onImageMode(event.target.value as ImageMode)} aria-label="文章图片加载方式"><option value="auto">按需加载</option><option value="hidden">不加载</option></select></div>
    </div>
    <div className="settings-section settings-row"><div><h3>自动刷新</h3><p>应用打开时定期获取新文章</p></div><select value={refreshMinutes} onChange={(event) => onRefreshMinutes(Number(event.target.value))}><option value={0}>关闭</option><option value={15}>每 15 分钟</option><option value={30}>每 30 分钟</option><option value={60}>每小时</option><option value={180}>每 3 小时</option></select></div>
    <div className="settings-section"><h3>订阅迁移</h3><p>OPML 是 RSS 阅读器通用的订阅清单格式，不包含你的已读与收藏状态。</p><div className="settings-actions"><input ref={importInput} className="visually-hidden" type="file" accept=".opml,.xml,text/xml" onChange={(event) => void importFile(event)} /><button className="secondary-button" onClick={() => importInput.current?.click()}><FileInput size={16} />导入 OPML</button><button className="secondary-button" onClick={() => void exportFile()}><FileOutput size={16} />导出 OPML</button></div></div>
    <div className="shortcut-note"><span>快捷键</span><kbd>/</kbd> 搜索 <kbd>J/K</kbd> 切换文章 <kbd>S</kbd> 收藏 <kbd>R</kbd> 刷新</div>
  </Modal>;
}

export default App;
