use chrono::{DateTime, Utc};
use feed_rs::model::{Entry, Feed as ParsedFeed};
use quick_xml::{events::Event, Reader};
use reqwest::Client;
use rusqlite::{params, params_from_iter, types::Value, Connection};
use scraper::{Html, Selector};
use serde::{Deserialize, Serialize};
use std::{path::PathBuf, sync::Mutex};
use tauri::{Manager, State};
use thiserror::Error;

struct AppState {
    db: Mutex<Connection>,
    client: Client,
    image_download_gate: tokio::sync::Semaphore,
}

const MAX_ARTICLE_IMAGE_BYTES: usize = 3 * 1024 * 1024;
const MAX_ARTICLE_IMAGE_EDGE: usize = 4096;
const MAX_ARTICLE_IMAGE_PIXELS: usize = 4 * 1024 * 1024;

#[derive(Debug, Error)]
enum AppError {
    #[error("数据库错误：{0}")]
    Database(#[from] rusqlite::Error),
    #[error("网络请求失败：{0}")]
    Network(#[from] reqwest::Error),
    #[error("无法解析这个订阅地址：{0}")]
    Feed(#[from] feed_rs::parser::ParseFeedError),
    #[error("文件操作失败：{0}")]
    Io(#[from] std::io::Error),
    #[error("地址格式不正确：{0}")]
    Url(#[from] url::ParseError),
    #[error("{0}")]
    Message(String),
}

impl Serialize for AppError {
    fn serialize<S>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        serializer.serialize_str(&self.to_string())
    }
}

type Result<T> = std::result::Result<T, AppError>;

#[derive(Debug, Serialize)]
struct Feed {
    id: i64,
    title: String,
    url: String,
    site_url: Option<String>,
    category: String,
    description: Option<String>,
    last_fetched_at: Option<String>,
    unread_count: i64,
}

#[derive(Debug, Serialize)]
struct Article {
    id: i64,
    feed_id: i64,
    feed_title: String,
    title: String,
    url: String,
    author: Option<String>,
    summary: Option<String>,
    content: Option<String>,
    published_at: Option<String>,
    is_read: bool,
    is_starred: bool,
}

#[derive(Debug, Serialize)]
struct RefreshResult {
    inserted: usize,
    succeeded: usize,
    failed: usize,
    errors: Vec<String>,
}

#[derive(Debug, Default, Deserialize)]
struct ArticleFilter {
    feed_id: Option<i64>,
    category: Option<String>,
    unread_only: Option<bool>,
    starred_only: Option<bool>,
    search: Option<String>,
}

fn database_path(app: &tauri::App) -> Result<PathBuf> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| AppError::Message(format!("无法确定数据目录：{e}")))?;
    std::fs::create_dir_all(&dir)?;
    Ok(dir.join("warm-reader.sqlite3"))
}

fn init_database(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "PRAGMA journal_mode=WAL;
         PRAGMA foreign_keys=ON;
         CREATE TABLE IF NOT EXISTS feeds (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           title TEXT NOT NULL,
           url TEXT NOT NULL UNIQUE,
           site_url TEXT,
           category TEXT NOT NULL DEFAULT '未分类',
           description TEXT,
           last_fetched_at TEXT,
           created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
         );
         CREATE TABLE IF NOT EXISTS articles (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           feed_id INTEGER NOT NULL REFERENCES feeds(id) ON DELETE CASCADE,
           guid TEXT NOT NULL,
           title TEXT NOT NULL,
           url TEXT NOT NULL,
           author TEXT,
           summary TEXT,
           content TEXT,
           published_at TEXT,
           is_read INTEGER NOT NULL DEFAULT 0,
           is_starred INTEGER NOT NULL DEFAULT 0,
           created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
           UNIQUE(feed_id, guid)
         );
         CREATE INDEX IF NOT EXISTS idx_articles_feed ON articles(feed_id);
         CREATE INDEX IF NOT EXISTS idx_articles_date ON articles(published_at DESC);
         CREATE INDEX IF NOT EXISTS idx_articles_state ON articles(is_read, is_starred);",
    )?;
    Ok(())
}

async fn download_feed(client: &Client, address: &str) -> Result<ParsedFeed> {
    let parsed = url::Url::parse(address)?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(AppError::Message(
            "订阅地址必须以 http:// 或 https:// 开头".into(),
        ));
    }
    let bytes = client
        .get(parsed)
        .header("User-Agent", "WarmReader/0.1 (+desktop RSS reader)")
        .send()
        .await?
        .error_for_status()?
        .bytes()
        .await?;
    Ok(feed_rs::parser::parse(bytes.as_ref())?)
}

fn extract_readable_html(source: &str) -> Option<String> {
    let document = Html::parse_document(source);
    let paragraph_selector = Selector::parse("p").ok()?;
    let candidates = [
        ".article__main__content",
        ".post-content, .entry-content, .article-content, .article-body, .story-body, .c-entry-content",
        "article",
        "main, [role='main']",
    ];

    for candidate in candidates {
        let selector = Selector::parse(candidate).ok()?;
        let best = document
            .select(&selector)
            .filter_map(|element| {
                let text_length = element.text().map(str::trim).map(str::len).sum::<usize>();
                if text_length < 200 {
                    return None;
                }
                let paragraphs = element.select(&paragraph_selector).count();
                Some((text_length + paragraphs * 120, element.inner_html()))
            })
            .max_by_key(|(score, _)| *score);
        if let Some((_, html)) = best {
            return Some(html);
        }
    }
    None
}

#[tauri::command]
async fn fetch_full_article(state: State<'_, AppState>, id: i64) -> Result<String> {
    let address: String = {
        let conn = state.db.lock().unwrap();
        conn.query_row("SELECT url FROM articles WHERE id = ?1", [id], |row| {
            row.get(0)
        })?
    };
    if address.trim().is_empty() {
        return Err(AppError::Message("这篇文章没有原文地址".into()));
    }
    let parsed = url::Url::parse(&address)?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(AppError::Message("文章地址不是可读取的网页".into()));
    }
    let response = state
        .client
        .get(parsed)
        .header(
            "User-Agent",
            "Mozilla/5.0 (Macintosh; Intel Mac OS X) AppleWebKit/537.36 WarmReader/0.1",
        )
        .send()
        .await?
        .error_for_status()?;
    if response.content_length().unwrap_or(0) > 5 * 1024 * 1024 {
        return Err(AppError::Message("原网页过大，建议在浏览器中阅读".into()));
    }
    let source = response.text().await?;
    if source.len() > 5 * 1024 * 1024 {
        return Err(AppError::Message("原网页过大，建议在浏览器中阅读".into()));
    }
    let content = extract_readable_html(&source).ok_or_else(|| {
        AppError::Message("没有识别到清晰的文章正文，可以改用“打开原网站”".into())
    })?;
    state.db.lock().unwrap().execute(
        "UPDATE articles SET content = ?1 WHERE id = ?2",
        params![content, id],
    )?;
    Ok(content)
}

fn blocks_local_network(target: &url::Url) -> bool {
    let raw_host = target.host_str().unwrap_or_default().to_ascii_lowercase();
    let host = raw_host.trim_start_matches('[').trim_end_matches(']');
    if host == "localhost" || host.ends_with(".localhost") {
        return true;
    }
    match host.parse::<std::net::IpAddr>() {
        Ok(std::net::IpAddr::V4(ip)) => {
            ip.is_private() || ip.is_loopback() || ip.is_link_local() || ip.is_unspecified()
        }
        Ok(std::net::IpAddr::V6(ip)) => {
            ip.is_loopback()
                || ip.is_unspecified()
                || (ip.segments()[0] & 0xfe00) == 0xfc00
                || (ip.segments()[0] & 0xffc0) == 0xfe80
        }
        Err(_) => false,
    }
}

fn validate_article_image(mime: &str, bytes: &[u8]) -> Result<(u8, u32, u32)> {
    if bytes.len() > MAX_ARTICLE_IMAGE_BYTES {
        return Err(AppError::Message("图片超过 3 MB，已跳过".into()));
    }
    let mime_tag = match mime {
        "image/png" => 1,
        "image/jpeg" | "image/jpg" => 2,
        "image/webp" => 4,
        _ => {
            return Err(AppError::Message(
                "为控制内存，仅加载 PNG、JPEG 和静态 WebP 图片".into(),
            ))
        }
    };

    if (mime == "image/png" && bytes.windows(4).any(|chunk| chunk == b"acTL"))
        || (mime == "image/webp" && bytes.windows(4).any(|chunk| chunk == b"ANIM"))
    {
        return Err(AppError::Message("为控制内存，已跳过动画图片".into()));
    }

    let dimensions = imagesize::blob_size(bytes)
        .map_err(|_| AppError::Message("无法安全读取图片尺寸，已跳过".into()))?;
    let pixels = dimensions
        .width
        .checked_mul(dimensions.height)
        .ok_or_else(|| AppError::Message("图片尺寸异常，已跳过".into()))?;
    if dimensions.width == 0
        || dimensions.height == 0
        || dimensions.width > MAX_ARTICLE_IMAGE_EDGE
        || dimensions.height > MAX_ARTICLE_IMAGE_EDGE
        || pixels > MAX_ARTICLE_IMAGE_PIXELS
    {
        return Err(AppError::Message("图片像素尺寸过大，已跳过".into()));
    }

    let width = u32::try_from(dimensions.width)
        .map_err(|_| AppError::Message("图片宽度异常，已跳过".into()))?;
    let height = u32::try_from(dimensions.height)
        .map_err(|_| AppError::Message("图片高度异常，已跳过".into()))?;
    Ok((mime_tag, width, height))
}

#[tauri::command]
async fn fetch_article_image(
    state: State<'_, AppState>,
    id: i64,
    url: String,
) -> Result<tauri::ipc::Response> {
    let referer: String = {
        let conn = state.db.lock().unwrap();
        conn.query_row("SELECT url FROM articles WHERE id = ?1", [id], |row| {
            row.get(0)
        })?
    };
    let target = url::Url::parse(&url)?;
    if !matches!(target.scheme(), "http" | "https") || blocks_local_network(&target) {
        return Err(AppError::Message("已阻止不安全的图片地址".into()));
    }
    let _download_permit = state
        .image_download_gate
        .try_acquire()
        .map_err(|_| AppError::Message("图片加载正忙，已跳过".into()))?;
    let mut response = state
        .client
        .get(target)
        .header(reqwest::header::REFERER, referer)
        .header(
            "User-Agent",
            "Mozilla/5.0 (Macintosh; Intel Mac OS X) AppleWebKit/537.36 WarmReader/0.1",
        )
        .send()
        .await?
        .error_for_status()?;
    if response.content_length().unwrap_or(0) > MAX_ARTICLE_IMAGE_BYTES as u64 {
        return Err(AppError::Message("图片超过 3 MB，已跳过".into()));
    }
    let mime = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if !mime.starts_with("image/") {
        return Err(AppError::Message("远端返回的不是图片".into()));
    }
    let mut bytes = Vec::with_capacity(
        response
            .content_length()
            .unwrap_or(0)
            .min(MAX_ARTICLE_IMAGE_BYTES as u64) as usize,
    );
    while let Some(chunk) = response.chunk().await? {
        if bytes.len().saturating_add(chunk.len()) > MAX_ARTICLE_IMAGE_BYTES {
            return Err(AppError::Message("图片超过 3 MB，已跳过".into()));
        }
        bytes.extend_from_slice(&chunk);
    }
    let (mime_tag, width, height) = validate_article_image(&mime, &bytes)?;
    let mut payload = Vec::with_capacity(bytes.len() + 9);
    payload.push(mime_tag);
    payload.extend_from_slice(&width.to_le_bytes());
    payload.extend_from_slice(&height.to_le_bytes());
    payload.extend_from_slice(&bytes);
    Ok(tauri::ipc::Response::new(payload))
}

fn text_content(text: &Option<feed_rs::model::Text>) -> Option<String> {
    text.as_ref().map(|value| value.content.clone())
}

fn entry_date(entry: &Entry) -> Option<DateTime<Utc>> {
    entry.published.or(entry.updated)
}

fn store_entries(conn: &mut Connection, feed_id: i64, entries: &[Entry]) -> Result<usize> {
    let tx = conn.transaction()?;
    let mut inserted = 0;
    for entry in entries {
        let link = entry
            .links
            .iter()
            .find(|link| link.rel.as_deref().unwrap_or("alternate") == "alternate")
            .or_else(|| entry.links.first())
            .map(|link| link.href.clone())
            .unwrap_or_default();
        let guid = if entry.id.trim().is_empty() {
            if link.is_empty() {
                format!(
                    "{}-{:?}",
                    text_content(&entry.title).unwrap_or_default(),
                    entry_date(entry)
                )
            } else {
                link.clone()
            }
        } else {
            entry.id.clone()
        };
        let title = text_content(&entry.title).unwrap_or_else(|| "无标题".into());
        let author = entry.authors.first().map(|person| person.name.clone());
        let summary = text_content(&entry.summary);
        let content = entry
            .content
            .as_ref()
            .and_then(|content| content.body.clone());
        let published_at = entry_date(entry).map(|date| date.to_rfc3339());
        inserted += tx.execute(
            "INSERT OR IGNORE INTO articles
             (feed_id, guid, title, url, author, summary, content, published_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                feed_id,
                guid,
                title,
                link,
                author,
                summary,
                content,
                published_at
            ],
        )?;
    }
    tx.commit()?;
    Ok(inserted)
}

fn parsed_title(feed: &ParsedFeed, fallback: &str) -> String {
    text_content(&feed.title)
        .filter(|title| !title.trim().is_empty())
        .unwrap_or_else(|| fallback.to_string())
}

fn parsed_site_url(feed: &ParsedFeed) -> Option<String> {
    feed.links
        .iter()
        .find(|link| link.rel.as_deref().unwrap_or("alternate") == "alternate")
        .or_else(|| feed.links.first())
        .map(|link| link.href.clone())
}

#[tauri::command]
fn list_feeds(state: State<'_, AppState>) -> Result<Vec<Feed>> {
    let conn = state.db.lock().unwrap();
    let mut stmt = conn.prepare(
        "SELECT f.id, f.title, f.url, f.site_url, f.category, f.description,
                f.last_fetched_at, COALESCE(SUM(CASE WHEN a.is_read = 0 THEN 1 ELSE 0 END), 0)
         FROM feeds f LEFT JOIN articles a ON a.feed_id = f.id
         GROUP BY f.id ORDER BY f.category COLLATE NOCASE, f.title COLLATE NOCASE",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok(Feed {
            id: row.get(0)?,
            title: row.get(1)?,
            url: row.get(2)?,
            site_url: row.get(3)?,
            category: row.get(4)?,
            description: row.get(5)?,
            last_fetched_at: row.get(6)?,
            unread_count: row.get(7)?,
        })
    })?;
    Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
}

#[tauri::command]
fn list_articles(state: State<'_, AppState>, filter: ArticleFilter) -> Result<Vec<Article>> {
    let conn = state.db.lock().unwrap();
    let mut sql = String::from(
        "SELECT a.id, a.feed_id, f.title, a.title, a.url, a.author, a.summary,
                a.content, a.published_at, a.is_read, a.is_starred
         FROM articles a JOIN feeds f ON f.id = a.feed_id WHERE 1=1",
    );
    let mut values: Vec<Value> = Vec::new();
    if let Some(feed_id) = filter.feed_id {
        sql.push_str(" AND a.feed_id = ?");
        values.push(feed_id.into());
    }
    if let Some(category) = filter.category {
        sql.push_str(" AND f.category = ?");
        values.push(category.into());
    }
    if filter.unread_only.unwrap_or(false) {
        sql.push_str(" AND a.is_read = 0");
    }
    if filter.starred_only.unwrap_or(false) {
        sql.push_str(" AND a.is_starred = 1");
    }
    if let Some(search) = filter.search.filter(|value| !value.trim().is_empty()) {
        sql.push_str(
            " AND (a.title LIKE ? OR a.summary LIKE ? OR a.content LIKE ? OR f.title LIKE ?)",
        );
        let pattern = format!("%{}%", search.trim());
        values.extend((0..4).map(|_| Value::Text(pattern.clone())));
    }
    sql.push_str(" ORDER BY COALESCE(a.published_at, a.created_at) DESC LIMIT 1000");
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params_from_iter(values), |row| {
        Ok(Article {
            id: row.get(0)?,
            feed_id: row.get(1)?,
            feed_title: row.get(2)?,
            title: row.get(3)?,
            url: row.get(4)?,
            author: row.get(5)?,
            summary: row.get(6)?,
            content: row.get(7)?,
            published_at: row.get(8)?,
            is_read: row.get::<_, i64>(9)? != 0,
            is_starred: row.get::<_, i64>(10)? != 0,
        })
    })?;
    Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
}

#[tauri::command]
async fn add_feed(state: State<'_, AppState>, url: String, category: String) -> Result<Feed> {
    let parsed = download_feed(&state.client, url.trim()).await?;
    let title = parsed_title(&parsed, url.trim());
    let site_url = parsed_site_url(&parsed);
    let description = text_content(&parsed.description);
    let category = if category.trim().is_empty() {
        "未分类"
    } else {
        category.trim()
    };
    let now = Utc::now().to_rfc3339();
    let mut conn = state.db.lock().unwrap();
    conn.execute(
        "INSERT INTO feeds (title, url, site_url, category, description, last_fetched_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![title, url.trim(), site_url, category, description, now],
    )
    .map_err(|error| match error {
        rusqlite::Error::SqliteFailure(_, Some(message)) if message.contains("UNIQUE") => {
            AppError::Message("这个订阅已经添加过了".into())
        }
        other => AppError::Database(other),
    })?;
    let id = conn.last_insert_rowid();
    store_entries(&mut conn, id, &parsed.entries)?;
    drop(conn);
    list_feeds(state)?
        .into_iter()
        .find(|feed| feed.id == id)
        .ok_or_else(|| AppError::Message("订阅已保存，但无法读取".into()))
}

#[tauri::command]
fn update_feed(state: State<'_, AppState>, id: i64, title: String, category: String) -> Result<()> {
    let conn = state.db.lock().unwrap();
    conn.execute(
        "UPDATE feeds SET title = ?1, category = ?2 WHERE id = ?3",
        params![title.trim(), category.trim(), id],
    )?;
    Ok(())
}

#[tauri::command]
fn delete_feed(state: State<'_, AppState>, id: i64) -> Result<()> {
    state
        .db
        .lock()
        .unwrap()
        .execute("DELETE FROM feeds WHERE id = ?1", [id])?;
    Ok(())
}

async fn refresh_by_id(state: &State<'_, AppState>, id: i64) -> Result<usize> {
    let url: String = {
        let conn = state.db.lock().unwrap();
        conn.query_row("SELECT url FROM feeds WHERE id = ?1", [id], |row| {
            row.get(0)
        })?
    };
    let parsed = download_feed(&state.client, &url).await?;
    let title = parsed_title(&parsed, &url);
    let site_url = parsed_site_url(&parsed);
    let description = text_content(&parsed.description);
    let mut conn = state.db.lock().unwrap();
    conn.execute(
        "UPDATE feeds SET title = ?1, site_url = ?2, description = ?3, last_fetched_at = ?4 WHERE id = ?5",
        params![title, site_url, description, Utc::now().to_rfc3339(), id],
    )?;
    store_entries(&mut conn, id, &parsed.entries)
}

#[tauri::command]
async fn refresh_feed(state: State<'_, AppState>, id: i64) -> Result<usize> {
    refresh_by_id(&state, id).await
}

#[tauri::command]
async fn refresh_all(state: State<'_, AppState>) -> Result<RefreshResult> {
    let feeds: Vec<(i64, String)> = {
        let conn = state.db.lock().unwrap();
        let mut stmt = conn.prepare("SELECT id, title FROM feeds ORDER BY id")?;
        let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
        rows.collect::<std::result::Result<Vec<_>, _>>()?
    };
    let mut inserted = 0;
    let mut succeeded = 0;
    let mut failures = Vec::new();
    for (id, title) in feeds {
        match refresh_by_id(&state, id).await {
            Ok(count) => {
                inserted += count;
                succeeded += 1;
            }
            Err(error) => failures.push(format!("{title}：{error}")),
        }
    }
    Ok(RefreshResult {
        inserted,
        succeeded,
        failed: failures.len(),
        errors: failures,
    })
}

#[tauri::command]
fn set_article_read(state: State<'_, AppState>, id: i64, is_read: bool) -> Result<()> {
    state.db.lock().unwrap().execute(
        "UPDATE articles SET is_read = ?1 WHERE id = ?2",
        params![is_read as i64, id],
    )?;
    Ok(())
}

#[tauri::command]
fn set_article_starred(state: State<'_, AppState>, id: i64, is_starred: bool) -> Result<()> {
    state.db.lock().unwrap().execute(
        "UPDATE articles SET is_starred = ?1 WHERE id = ?2",
        params![is_starred as i64, id],
    )?;
    Ok(())
}

#[tauri::command]
fn mark_all_read(state: State<'_, AppState>, feed_id: Option<i64>) -> Result<()> {
    let conn = state.db.lock().unwrap();
    if let Some(feed_id) = feed_id {
        conn.execute(
            "UPDATE articles SET is_read = 1 WHERE feed_id = ?1",
            [feed_id],
        )?;
    } else {
        conn.execute("UPDATE articles SET is_read = 1", [])?;
    }
    Ok(())
}

fn escape_xml(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

#[tauri::command]
fn export_opml(state: State<'_, AppState>) -> Result<String> {
    let feeds = list_feeds(state)?;
    let mut xml = String::from("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<opml version=\"2.0\"><head><title>拾阅订阅</title></head><body>\n");
    let mut current = String::new();
    for feed in feeds {
        if feed.category != current {
            if !current.is_empty() {
                xml.push_str("  </outline>\n");
            }
            current = feed.category.clone();
            xml.push_str(&format!(
                "  <outline text=\"{}\" title=\"{}\">\n",
                escape_xml(&current),
                escape_xml(&current)
            ));
        }
        xml.push_str(&format!(
            "    <outline type=\"rss\" text=\"{}\" title=\"{}\" xmlUrl=\"{}\"{} />\n",
            escape_xml(&feed.title),
            escape_xml(&feed.title),
            escape_xml(&feed.url),
            feed.site_url
                .as_ref()
                .map(|url| format!(" htmlUrl=\"{}\"", escape_xml(url)))
                .unwrap_or_default()
        ));
    }
    if !current.is_empty() {
        xml.push_str("  </outline>\n");
    }
    xml.push_str("</body></opml>\n");
    Ok(xml)
}

#[tauri::command]
async fn import_opml(state: State<'_, AppState>, xml: String) -> Result<usize> {
    let mut reader = Reader::from_str(&xml);
    reader.config_mut().trim_text(true);
    let mut stack: Vec<String> = Vec::new();
    let mut items: Vec<(String, String)> = Vec::new();
    loop {
        match reader.read_event() {
            Ok(Event::Start(event)) if event.name().as_ref() == b"outline" => {
                let mut url = None;
                let mut label = None;
                for attr in event.attributes().flatten() {
                    let value = attr
                        .decode_and_unescape_value(reader.decoder())
                        .unwrap_or_default()
                        .to_string();
                    match attr.key.as_ref() {
                        b"xmlUrl" => url = Some(value),
                        b"text" | b"title" if label.is_none() => label = Some(value),
                        _ => {}
                    }
                }
                if let Some(url) = url {
                    items.push((
                        url,
                        stack.last().cloned().unwrap_or_else(|| "未分类".into()),
                    ));
                } else {
                    stack.push(label.unwrap_or_else(|| "未分类".into()));
                }
            }
            Ok(Event::Empty(event)) if event.name().as_ref() == b"outline" => {
                let mut url = None;
                for attr in event.attributes().flatten() {
                    if attr.key.as_ref() == b"xmlUrl" {
                        url = Some(
                            attr.decode_and_unescape_value(reader.decoder())
                                .unwrap_or_default()
                                .to_string(),
                        );
                    }
                }
                if let Some(url) = url {
                    items.push((
                        url,
                        stack.last().cloned().unwrap_or_else(|| "未分类".into()),
                    ));
                }
            }
            Ok(Event::End(event)) if event.name().as_ref() == b"outline" => {
                stack.pop();
            }
            Ok(Event::Eof) => break,
            Err(error) => return Err(AppError::Message(format!("OPML 文件格式不正确：{error}"))),
            _ => {}
        }
    }
    let mut imported = 0;
    for (url, category) in items {
        if add_feed(state.clone(), url, category).await.is_ok() {
            imported += 1;
        }
    }
    Ok(imported)
}

#[tauri::command]
fn write_text_file(path: String, content: String) -> Result<()> {
    std::fs::write(path, content)?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let conn = Connection::open(database_path(app)?)?;
            init_database(&conn)?;
            let client = Client::builder()
                .timeout(std::time::Duration::from_secs(25))
                .build()?;
            app.manage(AppState {
                db: Mutex::new(conn),
                client,
                image_download_gate: tokio::sync::Semaphore::new(1),
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            list_feeds,
            list_articles,
            add_feed,
            update_feed,
            delete_feed,
            refresh_feed,
            refresh_all,
            set_article_read,
            set_article_starred,
            mark_all_read,
            import_opml,
            export_opml,
            write_text_file,
            fetch_full_article,
            fetch_article_image
        ])
        .run(tauri::generate_context!())
        .expect("failed to run Warm Reader");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_and_stores_atom_entries_without_duplicates() {
        let xml = r#"<?xml version="1.0" encoding="utf-8"?>
          <feed xmlns="http://www.w3.org/2005/Atom">
            <title>测试订阅</title>
            <link href="https://example.com"/>
            <updated>2026-08-20T10:00:00Z</updated>
            <entry>
              <title>第一篇文章</title>
              <id>article-1</id>
              <link href="https://example.com/article-1"/>
              <updated>2026-08-20T10:00:00Z</updated>
              <summary>文章摘要</summary>
            </entry>
          </feed>"#;
        let parsed = feed_rs::parser::parse(xml.as_bytes()).expect("sample feed should parse");
        let mut conn = Connection::open_in_memory().expect("in-memory database should open");
        init_database(&conn).expect("schema should initialize");
        conn.execute(
            "INSERT INTO feeds (title, url) VALUES (?1, ?2)",
            params!["测试订阅", "https://example.com/feed.xml"],
        )
        .expect("feed should insert");

        assert_eq!(store_entries(&mut conn, 1, &parsed.entries).unwrap(), 1);
        assert_eq!(store_entries(&mut conn, 1, &parsed.entries).unwrap(), 0);
        let stored: (String, String) = conn
            .query_row("SELECT title, url FROM articles", [], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .unwrap();
        assert_eq!(
            stored,
            ("第一篇文章".into(), "https://example.com/article-1".into())
        );
    }

    #[test]
    fn escapes_opml_attribute_values() {
        assert_eq!(
            escape_xml("A & <B> \"C\""),
            "A &amp; &lt;B&gt; &quot;C&quot;"
        );
    }

    #[test]
    fn extracts_the_article_instead_of_page_navigation() {
        let html = r#"<html><body><nav>很多导航链接</nav><main><article>
          <h1>文章标题</h1><p>这是第一段足够长的正文内容，用来验证阅读器能够识别网页中的主体文章。</p>
          <p>这是第二段正文内容。提取后不应该包含页面顶部的导航区域，并且应保留段落标签。</p>
          <p>这是第三段正文内容，为正文候选提供足够的文本长度，使其超过最低识别阈值。</p>
        </article></main></body></html>"#;
        let result = extract_readable_html(html).expect("article should be extracted");
        assert!(result.contains("第一段"));
        assert!(!result.contains("很多导航链接"));
    }

    #[test]
    fn prefers_a_specific_article_body_over_page_chrome() {
        let html = r#"<html><body><article>
          <header><p>这是页面顶栏的隐藏操作区域，不应该混入正文内容。</p></header>
          <div class="article__main__content">
            <p>这是第一段真正的正文内容，用来验证阅读器优先选择站点提供的正文容器，并保留文章本身需要表达的完整信息。</p>
            <p>这是第二段真正的正文内容，正文容器应当优先于包住作者资料和分享菜单的 article 元素，避免把网页操作界面错误地带入阅读视图。</p>
            <p>这是第三段真正的正文内容，为候选正文提供足够的文本长度以通过识别门槛，同时继续验证段落结构能够被完整保留。</p>
            <p>这是第四段真正的正文内容，用于确保测试样本达到与真实长文章相近的正文识别条件。</p>
          </div>
        </article></body></html>"#;
        let result = extract_readable_html(html).expect("specific body should be extracted");
        assert!(result.contains("真正的正文"));
        assert!(!result.contains("页面顶栏的隐藏操作区域"));
    }

    #[test]
    fn blocks_literal_local_network_image_addresses() {
        for address in [
            "http://localhost/image.png",
            "http://127.0.0.1/image.png",
            "http://10.0.0.8/image.png",
            "http://192.168.1.8/image.png",
            "http://[::1]/image.png",
            "http://[fe80::1]/image.png",
        ] {
            assert!(
                blocks_local_network(&url::Url::parse(address).unwrap()),
                "{address}"
            );
        }
        assert!(!blocks_local_network(
            &url::Url::parse("https://cdn.example.com/image.png").unwrap()
        ));
    }

    fn png_header(width: u32, height: u32) -> Vec<u8> {
        let mut bytes = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR".to_vec();
        bytes.extend_from_slice(&width.to_be_bytes());
        bytes.extend_from_slice(&height.to_be_bytes());
        bytes.extend_from_slice(&[8, 6, 0, 0, 0, 0, 0, 0, 0]);
        bytes
    }

    #[test]
    fn enforces_image_dimension_and_animation_limits() {
        assert_eq!(
            validate_article_image("image/png", &png_header(1200, 800)).unwrap(),
            (1, 1200, 800)
        );
        assert!(validate_article_image(
            "image/png",
            &png_header((MAX_ARTICLE_IMAGE_EDGE + 1) as u32, 1)
        )
        .is_err());

        let mut animated = png_header(320, 240);
        animated.extend_from_slice(b"acTL");
        assert!(validate_article_image("image/png", &animated).is_err());
        assert!(validate_article_image("image/gif", &png_header(1, 1)).is_err());
    }
}
