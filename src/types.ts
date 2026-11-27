export interface Feed {
  id: number;
  title: string;
  url: string;
  site_url: string | null;
  category: string;
  description: string | null;
  last_fetched_at: string | null;
  unread_count: number;
}

export interface Article {
  id: number;
  feed_id: number;
  feed_title: string;
  title: string;
  url: string;
  author: string | null;
  summary: string | null;
  content: string | null;
  published_at: string | null;
  is_read: boolean;
  is_starred: boolean;
}

export interface ArticleFilter {
  feed_id?: number;
  category?: string;
  unread_only?: boolean;
  starred_only?: boolean;
  search?: string;
}

export interface RefreshResult {
  inserted: number;
  succeeded: number;
  failed: number;
  errors: string[];
}

export type View =
  | { kind: "all" }
  | { kind: "unread" }
  | { kind: "starred" }
  | { kind: "feed"; id: number; label: string }
  | { kind: "category"; label: string };
