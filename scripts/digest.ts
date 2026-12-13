import { writeFile, mkdir, readFile, readdir, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { homedir } from 'node:os';
import process from 'node:process';

// ============================================================================
// Constants
// ============================================================================

const GEMINI_API_URL = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent';
const OPENAI_DEFAULT_API_BASE = 'https://api.openai.com/v1';
const OPENAI_DEFAULT_MODEL = 'gpt-5.6-luna';
const FEED_FETCH_TIMEOUT_MS = 15_000;
const FEED_CONCURRENCY = 10;
const GEMINI_BATCH_SIZE = 20;
const MAX_CONCURRENT_GEMINI = 5;

// ============================================================================
// Domain Profile
// ============================================================================

export interface DomainProfile {
  id: string;
  name: string;
  description: string;

  feeds: Array<{ name: string; xmlUrl: string; htmlUrl: string }>;

  categories: Record<string, { emoji: string; label: string }>;

  prompts: {
    curatorRole: string;
    audience: string;
    relevanceRubric: {
      score10: string;
      score7to9: string;
      score4to6: string;
      score1to3: string;
    };
    categoryDescriptions: Record<string, string>;
    keywordInstruction: string;
    summaryRole: string;
    summaryDomainHint: string;
    highlightsDomain: string;
  };

  report: {
    skipMarketSnapshot?: boolean;
    skipTradingAnalysis?: boolean;
    title: string;
    subtitle: string;
    footerLines: string[];
  };
}

export async function loadProfile(profileName: string): Promise<DomainProfile> {
  const scriptDir = dirname(new URL(import.meta.url).pathname);
  const profilePath = `${scriptDir}/../profiles/${profileName}.json`;
  try {
    const raw = await readFile(profilePath, 'utf-8');
    return JSON.parse(raw) as DomainProfile;
  } catch (error) {
    const available = await listProfiles();
    throw new Error(
      `Profile "${profileName}" not found at ${profilePath}.\nAvailable profiles: ${available.join(', ') || 'none'}`
    );
  }
}

export async function listProfiles(): Promise<string[]> {
  const scriptDir = dirname(new URL(import.meta.url).pathname);
  const profilesDir = `${scriptDir}/../profiles`;
  try {
    const files = await readdir(profilesDir);
    return files
      .filter(f => f.endsWith('.json'))
      .map(f => f.replace(/\.json$/, ''));
  } catch {
    return [];
  }
}

// ============================================================================
// Types
// ============================================================================

interface Article {
  title: string;
  link: string;
  pubDate: Date;
  description: string;
  sourceName: string;
  sourceUrl: string;
}

interface TradingStrategy {
  stars: number;           // 0-5 actionability rating
  direction: string;       // 做多/做空/觀望/套利
  instruments: string;     // 現貨、永續合約、選擇權等
  timeframe: string;       // 短線(1-3天)/中線(1-2週)/長線(1月+)
  trigger: string;         // 進場觸發條件
  riskControl: string;     // 風控建議
  model: string;           // 量化模型/公式（可為空）
  historicalRef: string;   // 歷史事件對比（可為空）
}

interface ScoredArticle extends Article {
  score: number;
  scoreBreakdown: {
    relevance: number;
    quality: number;
    timeliness: number;
  };
  category: string;
  keywords: string[];
  titleZh: string;
  summary: string;
  reason: string;
  trading: TradingStrategy;
}

interface GeminiScoringResult {
  results: Array<{
    index: number;
    relevance: number;
    quality: number;
    timeliness: number;
    category: string;
    keywords: string[];
  }>;
}

interface GeminiSummaryResult {
  results: Array<{
    index: number;
    titleZh: string;
    summary: string;
    reason: string;
  }>;
}

interface FeedError {
  feedName: string;
  feedUrl: string;
  message: string;
}

interface FeedResult {
  articles: Article[];
  error?: FeedError;
}

interface FetchAllResult {
  articles: Article[];
  errors: FeedError[];
}

interface AIClient {
  call(prompt: string): Promise<string>;
}

// ============================================================================
// RSS/Atom Parsing (using Bun's built-in HTMLRewriter or manual XML parsing)
// ============================================================================

export function stripHtml(html: string): string {
  return html
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/<[^>]*>/g, '')
    .replace(/\s+/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(parseInt(code)))
    .trim();
}

export function extractCDATA(text: string): string {
  const cdataMatch = text.match(/<!\[CDATA\[([\s\S]*?)\]\]>/);
  return cdataMatch ? cdataMatch[1] : text;
}

export function getTagContent(xml: string, tagName: string): string {
  // Handle namespaced and non-namespaced tags
  const patterns = [
    new RegExp(`<${tagName}[^>]*>([\\s\\S]*?)</${tagName}>`, 'i'),
    new RegExp(`<${tagName}[^>]*/>`, 'i'), // self-closing
  ];
  
  for (const pattern of patterns) {
    const match = xml.match(pattern);
    if (match?.[1]) {
      return extractCDATA(match[1]).trim();
    }
  }
  return '';
}

export function getAttrValue(xml: string, tagName: string, attrName: string): string {
  const pattern = new RegExp(`<${tagName}[^>]*\\s${attrName}=["']([^"']*)["'][^>]*/?>`, 'i');
  const match = xml.match(pattern);
  return match?.[1] || '';
}

export function parseDate(dateStr: string): Date | null {
  if (!dateStr) return null;
  
  const d = new Date(dateStr);
  if (!isNaN(d.getTime())) return d;
  
  // Try common RSS date formats
  // RFC 822: "Mon, 01 Jan 2024 00:00:00 GMT"
  const rfc822 = dateStr.match(/(\d{1,2})\s+(\w{3})\s+(\d{4})\s+(\d{2}):(\d{2}):(\d{2})/);
  if (rfc822) {
    const parsed = new Date(dateStr);
    if (!isNaN(parsed.getTime())) return parsed;
  }
  
  return null;
}

export function parseRSSItems(xml: string): Array<{ title: string; link: string; pubDate: string; description: string }> {
  const items: Array<{ title: string; link: string; pubDate: string; description: string }> = [];
  
  // Detect format: Atom vs RSS
  const isAtom = xml.includes('<feed') && xml.includes('xmlns="http://www.w3.org/2005/Atom"') || xml.includes('<feed ');
  
  if (isAtom) {
    // Atom format: <entry>
    const entryPattern = /<entry[\s>]([\s\S]*?)<\/entry>/gi;
    let entryMatch;
    while ((entryMatch = entryPattern.exec(xml)) !== null) {
      const entryXml = entryMatch[1];
      const title = stripHtml(getTagContent(entryXml, 'title'));
      
      // Atom link: <link href="..." rel="alternate"/>
      let link = getAttrValue(entryXml, 'link[^>]*rel="alternate"', 'href');
      if (!link) {
        link = getAttrValue(entryXml, 'link', 'href');
      }
      
      const pubDate = getTagContent(entryXml, 'published') 
        || getTagContent(entryXml, 'updated');
      
      const description = stripHtml(
        getTagContent(entryXml, 'summary') 
        || getTagContent(entryXml, 'content')
      );
      
      if (title || link) {
        items.push({ title, link, pubDate, description: description.slice(0, 500) });
      }
    }
  } else {
    // RSS format: <item>
    const itemPattern = /<item[\s>]([\s\S]*?)<\/item>/gi;
    let itemMatch;
    while ((itemMatch = itemPattern.exec(xml)) !== null) {
      const itemXml = itemMatch[1];
      const title = stripHtml(getTagContent(itemXml, 'title'));
      const link = getTagContent(itemXml, 'link') || getTagContent(itemXml, 'guid');
      const pubDate = getTagContent(itemXml, 'pubDate') 
        || getTagContent(itemXml, 'dc:date')
        || getTagContent(itemXml, 'date');
      const description = stripHtml(
        getTagContent(itemXml, 'description') 
        || getTagContent(itemXml, 'content:encoded')
      );
      
      if (title || link) {
        items.push({ title, link, pubDate, description: description.slice(0, 500) });
      }
    }
  }
  
  return items;
}

// ============================================================================
// Feed Fetching
// ============================================================================

async function fetchFeed(feed: { name: string; xmlUrl: string; htmlUrl: string }): Promise<FeedResult> {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), FEED_FETCH_TIMEOUT_MS);

    // SEC.gov requires User-Agent with contact email per their fair-access policy
    const isSEC = /(^|\.)sec\.gov$/i.test(new URL(feed.xmlUrl).hostname);
    const userAgent = isSEC
      ? 'QuantRadar john@bincentive.com'
      : 'Mozilla/5.0 (compatible; AI-Daily-Digest/1.0)';

    const response = await fetch(feed.xmlUrl, {
      signal: controller.signal,
      headers: {
        'User-Agent': userAgent,
        'Accept': 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*',
      },
    });

    clearTimeout(timeout);

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    const xml = await response.text();
    const items = parseRSSItems(xml);

    return {
      articles: items.map(item => ({
        title: item.title,
        link: item.link,
        pubDate: parseDate(item.pubDate) || new Date(0),
        description: item.description,
        sourceName: feed.name,
        sourceUrl: feed.htmlUrl,
      })),
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    const displayMsg = msg.includes('abort') ? 'timeout' : msg;
    console.warn(`[digest] ✗ ${feed.name}: ${displayMsg}`);
    return {
      articles: [],
      error: { feedName: feed.name, feedUrl: feed.xmlUrl, message: displayMsg },
    };
  }
}

async function fetchAllFeeds(feeds: Array<{ name: string; xmlUrl: string; htmlUrl: string }>): Promise<FetchAllResult> {
  const allArticles: Article[] = [];
  const allErrors: FeedError[] = [];
  let successCount = 0;
  let failCount = 0;

  for (let i = 0; i < feeds.length; i += FEED_CONCURRENCY) {
    const batch = feeds.slice(i, i + FEED_CONCURRENCY);
    const results = await Promise.allSettled(batch.map(fetchFeed));

    for (const result of results) {
      if (result.status === 'fulfilled') {
        const { articles, error } = result.value;
        if (articles.length > 0) {
          allArticles.push(...articles);
          successCount++;
        } else if (error) {
          allErrors.push(error);
          failCount++;
        } else {
          failCount++;
        }
      } else {
        failCount++;
      }
    }

    const progress = Math.min(i + FEED_CONCURRENCY, feeds.length);
    console.log(`[digest] Progress: ${progress}/${feeds.length} feeds processed (${successCount} ok, ${failCount} failed)`);
  }

  console.log(`[digest] Fetched ${allArticles.length} articles from ${successCount} feeds (${failCount} failed)`);
  return { articles: allArticles, errors: allErrors };
}

// ============================================================================
// AI Providers (Gemini + OpenAI-compatible fallback)
// ============================================================================

async function callGemini(prompt: string, apiKey: string): Promise<string> {
  const response = await fetch(`${GEMINI_API_URL}?key=${apiKey}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.3,
        topP: 0.8,
        topK: 40,
      },
    }),
  });
  
  if (!response.ok) {
    const errorText = await response.text().catch(() => 'Unknown error');
    throw new Error(`Gemini API error (${response.status}): ${errorText}`);
  }
  
  const data = await response.json() as {
    candidates?: Array<{
      content?: { parts?: Array<{ text?: string }> };
    }>;
  };
  
  return data.candidates?.[0]?.content?.parts?.[0]?.text || '';
}

async function callOpenAICompatible(
  prompt: string,
  apiKey: string,
  apiBase: string,
  model: string
): Promise<string> {
  const normalizedBase = apiBase.replace(/\/+$/, '');
  // Models like gpt-5-mini, o1, o3 series don't support temperature or max_tokens
  const isNewModel = /^(o[0-9]|gpt-5)/.test(model);
  const body: Record<string, unknown> = {
    model,
    messages: [{ role: 'user', content: prompt }],
    [isNewModel ? 'max_completion_tokens' : 'max_tokens']: 16384,
  };
  if (!isNewModel) {
    body.temperature = 0.3;
    body.top_p = 0.8;
  }
  const response = await fetch(`${normalizedBase}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const errorText = await response.text().catch(() => 'Unknown error');
    throw new Error(`OpenAI-compatible API error (${response.status}): ${errorText}`);
  }

  const data = await response.json() as {
    choices?: Array<{
      message?: {
        content?: string | Array<{ type?: string; text?: string }>;
      };
    }>;
  };

  const content = data.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter(item => item.type === 'text' && typeof item.text === 'string')
      .map(item => item.text)
      .join('\n');
  }
  return '';
}

const ANTHROPIC_API_URL = 'https://api.anthropic.com/v1/messages';
const ANTHROPIC_DEFAULT_MODEL = 'claude-sonnet-5-5';

async function callAnthropic(prompt: string, apiKey: string, model?: string): Promise<string> {
  const response = await fetch(ANTHROPIC_API_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: model || ANTHROPIC_DEFAULT_MODEL,
      // 15-article summary+trading batches exceed 4096 output tokens and get
      // truncated → JSON parse fails → the whole batch defaults to stars:0.
      // Thinking tokens count toward this too. Sonnet 5.5 rejects temperature
      // and top_p, so depth is set through effort alone.
      max_tokens: 32000,
      output_config: { effort: 'medium' },
      messages: [{ role: 'user', content: prompt }],
    }),
  });

  if (!response.ok) {
    const errorText = await response.text().catch(() => 'Unknown error');
    throw new Error(`Anthropic API error (${response.status}): ${errorText}`);
  }

  const data = await response.json() as {
    content?: Array<{ type: string; text: string }>;
    stop_reason?: string;
  };

  const text = data.content?.filter(c => c.type === 'text').map(c => c.text).join('') || '';
  if (!text || data.stop_reason === 'refusal') {
    throw new Error(`Anthropic returned no usable text (stop_reason=${data.stop_reason})`);
  }
  return text;
}

// Last resort once every paid API is out of credit: the claude CLI on this
// machine's subscription, the same login the deep analyses already run on. On
// 2026-10-08 Anthropic and OpenAI were both empty and every report went out as
// an unscored list of articles with 0 stars across the board.
const CLAUDE_CLI_TIMEOUT_MS = 600_000;

async function callClaudeCli(prompt: string): Promise<string> {
  const env = { ...process.env };
  // With ANTHROPIC_API_KEY set the CLI bills that key instead of the
  // subscription, and that key is exactly the one with no credit left.
  delete env.ANTHROPIC_API_KEY;
  const proc = Bun.spawn(['claude', '-p', '--safe-mode', '--permission-mode', 'default', '--output-format', 'text'], {
    stdin: new Blob([prompt]),
    stdout: 'pipe',
    stderr: 'pipe',
    env,
  });
  const timer = setTimeout(() => proc.kill(), CLAUDE_CLI_TIMEOUT_MS);
  const [out, err] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const code = await proc.exited;
  clearTimeout(timer);
  if (code !== 0 || !out.trim()) {
    throw new Error(`claude CLI failed (exit ${code}): ${(err.trim() || out.trim()).slice(0, 300)}`);
  }
  return out;
}

// Out of credit, locked out, or the model was retired, as opposed to a transient
// error the caller's own retry should handle. Only these switch the run to the
// CLI for good. Both paid models were retired by 2026-12-11 and their 404s were
// not recognised here, so every report went out with 0 stars again.
function isExhausted(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return /insufficient_quota|credit_balance|credit balance|no credits|model_not_found|\(401\)|\(402\)|\(404\)/i.test(msg);
}

function inferOpenAIModel(apiBase: string): string {
  const base = apiBase.toLowerCase();
  if (base.includes('deepseek')) return 'deepseek-chat';
  return OPENAI_DEFAULT_MODEL;
}

function createAIClient(config: {
  anthropicApiKey?: string;
  anthropicModel?: string;
  geminiApiKey?: string;
  openaiApiKey?: string;
  openaiApiBase?: string;
  openaiModel?: string;
}): AIClient {
  const state = {
    anthropicApiKey: config.anthropicApiKey?.trim() || '',
    anthropicModel: config.anthropicModel?.trim() || '',
    anthropicEnabled: Boolean(config.anthropicApiKey?.trim()),
    geminiApiKey: config.geminiApiKey?.trim() || '',
    openaiApiKey: config.openaiApiKey?.trim() || '',
    openaiApiBase: (config.openaiApiBase?.trim() || OPENAI_DEFAULT_API_BASE).replace(/\/+$/, ''),
    openaiModel: config.openaiModel?.trim() || '',
    geminiEnabled: Boolean(config.geminiApiKey?.trim()),
    fallbackLogged: false,
    useCli: false,
    cliLogged: false,
  };

  if (!state.openaiModel) {
    state.openaiModel = inferOpenAIModel(state.openaiApiBase);
  }

  return {
    async call(prompt: string): Promise<string> {
      const toCli = (from: string, error: unknown): Promise<string> => {
        if (!state.cliLogged) {
          const reason = error instanceof Error ? error.message : String(error);
          console.warn(`[digest] ${from} unavailable, falling back to claude CLI (subscription). Reason: ${reason.slice(0, 300)}`);
          state.cliLogged = true;
        }
        state.useCli = true;
        return callClaudeCli(prompt);
      };
      if (state.useCli) return callClaudeCli(prompt);

      // 1. Try Anthropic first (highest priority)
      if (state.anthropicEnabled && state.anthropicApiKey) {
        try {
          return await callAnthropic(prompt, state.anthropicApiKey, state.anthropicModel || undefined);
        } catch (error) {
          if (!state.geminiApiKey && !state.openaiApiKey) return toCli('Anthropic', error);
          if (!state.fallbackLogged) {
            console.warn(`[digest] Anthropic failed, falling back. Reason: ${error instanceof Error ? error.message : String(error)}`);
            state.fallbackLogged = true;
          }
          state.anthropicEnabled = false;
          // fall through to Gemini or OpenAI
        }
      }

      // 2. Try Gemini
      if (state.geminiEnabled && state.geminiApiKey) {
        try {
          return await callGemini(prompt, state.geminiApiKey);
        } catch (error) {
          if (!state.openaiApiKey) return toCli('Gemini', error);
          if (!state.fallbackLogged) {
            const reason = error instanceof Error ? error.message : String(error);
            console.warn(`[digest] Gemini failed, switching to OpenAI-compatible fallback (${state.openaiApiBase}, model=${state.openaiModel}). Reason: ${reason}`);
            state.fallbackLogged = true;
          }
          state.geminiEnabled = false;
        }
      }

      // 3. Try OpenAI-compatible
      if (state.openaiApiKey) {
        try {
          return await callOpenAICompatible(prompt, state.openaiApiKey, state.openaiApiBase, state.openaiModel);
        } catch (error) {
          if (isExhausted(error)) return toCli('OpenAI-compatible', error);
          throw error;
        }
      }

      // 4. No paid key at all
      return toCli('Paid APIs', new Error('no API key configured'));
    },
  };
}

function parseJsonResponse<T>(text: string): T {
  let jsonText = text.trim();
  // Strip markdown code blocks if present
  if (jsonText.startsWith('```')) {
    jsonText = jsonText.replace(/^```(?:json)?\n?/, '').replace(/\n?```$/, '');
  }
  return JSON.parse(jsonText) as T;
}

// ============================================================================
// AI Scoring
// ============================================================================

export function buildScoringPrompt(
  articles: Array<{ index: number; title: string; description: string; sourceName: string }>,
  profile: DomainProfile
): string {
  const articlesList = articles.map(a =>
    `Index ${a.index}: [${a.sourceName}] ${a.title}\n${a.description.slice(0, 300)}`
  ).join('\n\n---\n\n');

  const p = profile.prompts;
  const categoryList = Object.entries(profile.prompts.categoryDescriptions)
    .map(([id, desc]) => `- ${id}: ${desc}`)
    .join('\n');

  return `${p.curatorRole}

請對以下文章進行三個維度的評分（1-10 整數，10 分最高），並為每篇文章分配一個分類標籤和提取 2-4 個關鍵詞。

## 評分維度

### 1. 相關性 (relevance) - ${p.audience}
- 10: ${p.relevanceRubric.score10}
- 7-9: ${p.relevanceRubric.score7to9}
- 4-6: ${p.relevanceRubric.score4to6}
- 1-3: ${p.relevanceRubric.score1to3}

### 2. 品質 (quality) - 文章本身的深度和寫作品質
- 10: 深度分析，原創洞見，引用豐富
- 7-9: 有深度，觀點獨到
- 4-6: 資訊準確，表達清晰
- 1-3: 淺嘗輒止或純轉述

### 3. 時效性 (timeliness) - 當前是否值得閱讀
- 10: 正在發生的重大事件/剛發佈的重要工具
- 7-9: 近期熱點相關
- 4-6: 常青內容，不過時
- 1-3: 過時或無時效價值

## 分類標籤（必須從以下選一個）
${categoryList}

## 關鍵詞提取
提取 2-4 個最能代表文章主題的關鍵詞（${p.keywordInstruction}）

## 待評分文章

${articlesList}

請嚴格按 JSON 格式返回，不要包含 markdown 程式碼區塊或其他文字：
{
  "results": [
    {
      "index": 0,
      "relevance": 8,
      "quality": 7,
      "timeliness": 9,
      "category": "${Object.keys(profile.categories)[0] || 'other'}",
      "keywords": ["keyword1", "keyword2", "keyword3"]
    }
  ]
}`;
}

async function scoreArticlesWithAI(
  articles: Article[],
  aiClient: AIClient,
  profile: DomainProfile
): Promise<Map<number, { relevance: number; quality: number; timeliness: number; category: string; keywords: string[] }>> {
  const allScores = new Map<number, { relevance: number; quality: number; timeliness: number; category: string; keywords: string[] }>();
  
  const indexed = articles.map((article, index) => ({
    index,
    title: article.title,
    description: article.description,
    sourceName: article.sourceName,
  }));
  
  const batches: typeof indexed[] = [];
  for (let i = 0; i < indexed.length; i += GEMINI_BATCH_SIZE) {
    batches.push(indexed.slice(i, i + GEMINI_BATCH_SIZE));
  }
  
  console.log(`[digest] AI scoring: ${articles.length} articles in ${batches.length} batches`);
  
  const validCategories = new Set<string>(Object.keys(profile.categories));

  for (let i = 0; i < batches.length; i += MAX_CONCURRENT_GEMINI) {
    const batchGroup = batches.slice(i, i + MAX_CONCURRENT_GEMINI);
    const promises = batchGroup.map(async (batch) => {
      try {
        const prompt = buildScoringPrompt(batch, profile);
        const responseText = await aiClient.call(prompt);
        const parsed = parseJsonResponse<GeminiScoringResult>(responseText);

        if (parsed.results && Array.isArray(parsed.results)) {
          for (const result of parsed.results) {
            const clamp = (v: number) => Math.min(10, Math.max(1, Math.round(v)));
            const cat = validCategories.has(result.category) ? result.category : 'other';
            allScores.set(result.index, {
              relevance: clamp(result.relevance),
              quality: clamp(result.quality),
              timeliness: clamp(result.timeliness),
              category: cat,
              keywords: Array.isArray(result.keywords) ? result.keywords.slice(0, 4) : [],
            });
          }
        }
      } catch (error) {
        console.warn(`[digest] Scoring batch failed: ${error instanceof Error ? error.message : String(error)}`);
        for (const item of batch) {
          allScores.set(item.index, { relevance: 5, quality: 5, timeliness: 5, category: 'other', keywords: [] });
        }
      }
    });
    
    await Promise.all(promises);
    console.log(`[digest] Scoring progress: ${Math.min(i + MAX_CONCURRENT_GEMINI, batches.length)}/${batches.length} batches`);
  }
  
  return allScores;
}

// ============================================================================
// AI Summarization
// ============================================================================

// ── Real-time market data for trading strategy context ──

interface MarketSnapshot {
  btc: string;
  eth: string;
  sp500: string;
  vix: string;
  dxy: string;
  fearGreed: string;
  btcFundingRate: string;
  ethFundingRate: string;
  btcOpenInterest: string;
}

async function fetchMarketSnapshot(): Promise<MarketSnapshot> {
  const snapshot: MarketSnapshot = {
    btc: 'N/A', eth: 'N/A', sp500: 'N/A', vix: 'N/A', dxy: 'N/A',
    fearGreed: 'N/A', btcFundingRate: 'N/A', ethFundingRate: 'N/A', btcOpenInterest: 'N/A',
  };
  const timeout = 8000;

  try {
    // CoinGecko: BTC + ETH
    const cgRes = await fetch(
      'https://api.coingecko.com/api/v3/simple/price?ids=bitcoin,ethereum&vs_currencies=usd&include_24hr_change=true',
      { signal: AbortSignal.timeout(timeout) }
    );
    if (cgRes.ok) {
      const cg = await cgRes.json() as any;
      if (cg.bitcoin) snapshot.btc = `$${cg.bitcoin.usd?.toLocaleString()} (${cg.bitcoin.usd_24h_change?.toFixed(1)}%)`;
      if (cg.ethereum) snapshot.eth = `$${cg.ethereum.usd?.toLocaleString()} (${cg.ethereum.usd_24h_change?.toFixed(1)}%)`;
    }
  } catch { /* ignore */ }

  try {
    // Fear & Greed Index
    const fgRes = await fetch('https://api.alternative.me/fng/?limit=1', { signal: AbortSignal.timeout(timeout) });
    if (fgRes.ok) {
      const fg = await fgRes.json() as any;
      if (fg.data?.[0]) snapshot.fearGreed = `${fg.data[0].value} (${fg.data[0].value_classification})`;
    }
  } catch { /* ignore */ }

  try {
    // Binance BTC funding rate
    const frRes = await fetch('https://fapi.binance.com/fapi/v1/fundingRate?symbol=BTCUSDT&limit=1', { signal: AbortSignal.timeout(timeout) });
    if (frRes.ok) {
      const fr = await frRes.json() as any;
      if (fr[0]) {
        const rate = (parseFloat(fr[0].fundingRate) * 100).toFixed(4);
        const annualized = (parseFloat(fr[0].fundingRate) * 3 * 365 * 100).toFixed(1);
        snapshot.btcFundingRate = `${rate}% (年化 ${annualized}%)`;
      }
    }
  } catch { /* ignore */ }

  try {
    // Binance ETH funding rate
    const ethFrRes = await fetch('https://fapi.binance.com/fapi/v1/fundingRate?symbol=ETHUSDT&limit=1', { signal: AbortSignal.timeout(timeout) });
    if (ethFrRes.ok) {
      const efr = await ethFrRes.json() as any;
      if (efr[0]) {
        const rate = (parseFloat(efr[0].fundingRate) * 100).toFixed(4);
        const annualized = (parseFloat(efr[0].fundingRate) * 3 * 365 * 100).toFixed(1);
        snapshot.ethFundingRate = `${rate}% (年化 ${annualized}%)`;
      }
    }
  } catch { /* ignore */ }

  try {
    // Binance BTC open interest
    const oiRes = await fetch('https://fapi.binance.com/fapi/v1/openInterest?symbol=BTCUSDT', { signal: AbortSignal.timeout(timeout) });
    if (oiRes.ok) {
      const oi = await oiRes.json() as any;
      if (oi.openInterest) {
        const btcOI = parseFloat(oi.openInterest);
        snapshot.btcOpenInterest = `${btcOI.toLocaleString()} BTC`;
      }
    }
  } catch { /* ignore */ }

  // Yahoo Finance v8 chart API: S&P 500, VIX, DXY
  const yfSymbols = [
    { symbol: '%5EGSPC', key: 'sp500' as const },
    { symbol: '%5EVIX', key: 'vix' as const },
    { symbol: 'DX-Y.NYB', key: 'dxy' as const },
  ];
  for (const { symbol, key } of yfSymbols) {
    try {
      const res = await fetch(
        `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?range=1d&interval=1d`,
        { signal: AbortSignal.timeout(timeout), headers: { 'User-Agent': 'Mozilla/5.0' } }
      );
      if (res.ok) {
        const data = await res.json() as any;
        const meta = data.chart?.result?.[0]?.meta;
        if (meta) {
          const price = meta.regularMarketPrice;
          const prev = meta.chartPreviousClose || meta.previousClose || 0;
          const pct = prev ? ((price - prev) / prev * 100).toFixed(1) : '0';
          if (key === 'vix') {
            snapshot.vix = `${price}`;
          } else {
            snapshot[key] = `${price.toLocaleString()} (${pct}%)`;
          }
        }
      }
    } catch { /* ignore */ }
  }

  return snapshot;
}

let cachedMarketSnapshot: { data: MarketSnapshot; time: number } | null = null;

async function getMarketSnapshot(): Promise<MarketSnapshot> {
  const now = Date.now();
  if (cachedMarketSnapshot && now - cachedMarketSnapshot.time < 300_000) {
    return cachedMarketSnapshot.data;
  }
  const data = await fetchMarketSnapshot();
  cachedMarketSnapshot = { data, time: now };
  const available = Object.entries(data).filter(([, v]) => v !== 'N/A').length;
  console.log(`[digest] Market snapshot: ${available}/9 data points fetched`);
  return data;
}

// ── Summary prompt builder ──

export function buildSummaryPrompt(
  articles: Array<{ index: number; title: string; description: string; sourceName: string; link: string }>,
  lang: 'zh' | 'en',
  profile: DomainProfile,
  marketData?: MarketSnapshot,
): string {
  const articlesList = articles.map(a =>
    `Index ${a.index}: [${a.sourceName}] ${a.title}\nURL: ${a.link}\n${a.description.slice(0, 800)}`
  ).join('\n\n---\n\n');

  const langInstruction = lang === 'zh'
    ? '請用繁體中文撰寫摘要和推薦理由。如果原文是英文，請翻譯為繁體中文。標題翻譯也用繁體中文。'
    : 'Write summaries, reasons, and title translations in English.';

  const p = profile.prompts;

  let marketContext = '';
  if (marketData) {
    const lines = [];
    if (marketData.btc !== 'N/A') lines.push(`BTC: ${marketData.btc}`);
    if (marketData.eth !== 'N/A') lines.push(`ETH: ${marketData.eth}`);
    if (marketData.sp500 !== 'N/A') lines.push(`S&P 500: ${marketData.sp500}`);
    if (marketData.vix !== 'N/A') lines.push(`VIX: ${marketData.vix}`);
    if (marketData.dxy !== 'N/A') lines.push(`美元指數 DXY: ${marketData.dxy}`);
    if (marketData.fearGreed !== 'N/A') lines.push(`恐懼與貪婪指數: ${marketData.fearGreed}`);
    if (marketData.btcFundingRate !== 'N/A') lines.push(`BTC 資金費率: ${marketData.btcFundingRate}`);
    if (marketData.ethFundingRate !== 'N/A') lines.push(`ETH 資金費率: ${marketData.ethFundingRate}`);
    if (marketData.btcOpenInterest !== 'N/A') lines.push(`BTC 未平倉量: ${marketData.btcOpenInterest}`);
    if (lines.length > 0) {
      marketContext = `\n## 即時市場數據（請參考以下數據來制定更精確的交易策略建議）\n${lines.join('\n')}\n`;
    }
  }

  return `${p.summaryRole}請為以下文章完成四件事：

1. **中文標題** (titleZh): 必須將英文標題翻譯成自然的繁體中文，不可直接回傳英文原標題。如果原標題已經是中文則保持不變。翻譯時保留專有名詞（如 Bitcoin、Solana、DeFi）但句子結構必須是中文。
2. **摘要** (summary): 4-6 句話的結構化摘要，讓讀者不點進原文也能了解核心內容。包含：
   - 文章討論的核心問題或主題（1 句）
   - 關鍵論點、技術方案或發現（2-3 句）
   - 結論或作者的核心觀點（1 句）
3. **推薦理由** (reason): 1 句話說明「為什麼值得讀」，區別於摘要（摘要說「是什麼」，推薦理由說「為什麼」）。
4. **交易策略分析** (trading): 基於文章內容，從交易員角度分析是否存在可操作的交易機會。
   - stars (0-5): 交易可行性評分。0=無交易機會，1=僅供參考，2=有潛在機會但不確定性高，3=有明確方向中等可行性，4=強信號高可行性，5=極度明確建議立即關注。
   - direction: 交易方向（做多/做空/觀望/套利/對沖）
   - instruments: 建議交易工具（現貨、永續合約、選擇權 call/put、ETF 等）
   - timeframe: 時間框架（短線 1-3 天 / 中線 1-2 週 / 長線 1 月+）
   - trigger: 具體的進場觸發條件（價格水位、事件確認、指標信號等）
   - riskControl: 風控建議（止損位、倉位比例、對沖方式）
   - model: 盡量提供量化模型、公式或具體數字幫助讀者評估。根據文章場景選擇最適合的框架：
     【倉位管理】Kelly Criterion: "f* = (bp - q) / b，b=賠率 p=勝率 q=1-p。例: 賠率2:1 勝率55% → f*=0.325，建議倉位32.5%"
     【選擇權-看跌】Put Spread: "買 P@{現價×0.95} 賣 P@{現價×0.90}，最大虧損=權利金差，最大獲利=行權價差-權利金差"
     【選擇權-看漲】Call Spread: "買 C@{現價×1.05} 賣 C@{現價×1.10}，最大虧損=權利金差"
     【選擇權-中性】Iron Condor: "賣 C@上軌 買 C@更上 + 賣 P@下軌 買 P@更下，賺取時間價值衰減"
     【選擇權-波動率】Straddle: "同時買 C+P@ATM，需要波動率 > 隱含波動率才有利可圖"
     【資金費率套利】"年化 = funding_rate × 3 × 365。現貨做多+永續做空，鎖定費率收益"
     【基差套利】"basis = (期貨-現貨)/現貨 × 100%。年化 = basis/到期天數×365。當年化>15%可參與"
     【風險報酬比】"R:R = 潛在獲利/潛在虧損。至少>2:1才值得進場。EV = 勝率×獲利 - 敗率×虧損"
     【技術面】乖離率: "乖離率 = (現價-MA)/MA×100%。>10%超買考慮減倉，<-10%超賣考慮建倉"
     【穩定幣脫鉤】"折價率 = (1-現價)/1×100%。歷史恢復率、恢復時間、協議TVL/儲備比率判斷恢復可能性"
     【清算風險】"清算價 = 進場價 × (1 - 1/槓桿倍數)。維持保證金率低於X%時追加或減倉"
     * 如果不適用任何量化模型，填空字串 ""
     * 盡量帶入文章中提到的具體數字（價格、金額、比率）讓公式更實用
   - historicalRef (可選): 如果這類事件在歷史上有先例，提供簡短的歷史對比。例如：
     * "2024年3月 SEC 批准 BTC ETF 後，BTC 在 2 週內從 42K 漲至 52K (+24%)"
     * "2022年5月 UST 脫鉤事件中，LUNA 從 $80 跌至 $0.01，但 USDC/USDT 在 3 天內恢復錨定"
     * "歷史上 VIX 突破 30 後，S&P 500 在 3 個月內平均反彈 12%"
     * 如果沒有明確的歷史先例，填空字串 ""

${langInstruction}

摘要要求：
- 直接說重點，不要用「本文討論了...」、「這篇文章介紹了...」這種開頭
- 包含具體的${p.summaryDomainHint}
- 保留關鍵數字和指標（如效能提升百分比、使用者數、版本號等）
- 如果文章涉及對比或選型，要點出比較對象和結論
- 目標：讀者花 30 秒讀完摘要，就能決定是否值得花 10 分鐘讀原文

${marketContext}
## 待摘要文章

${articlesList}

請嚴格按 JSON 格式返回：
{
  "results": [
    {
      "index": 0,
      "titleZh": "繁體中文翻譯的標題",
      "summary": "摘要內容...",
      "reason": "推薦理由...",
      "trading": {
        "stars": 3,
        "direction": "做多/做空/觀望",
        "instruments": "現貨、永續合約",
        "timeframe": "短線 1-3 天",
        "trigger": "當價格突破 X 時進場",
        "riskControl": "止損設在 Y，倉位不超過 Z%",
        "model": "公式或模型描述（無則填空字串）",
        "historicalRef": "歷史事件對比（無則填空字串）"
      }
    }
  ]
}`;
}

async function summarizeArticles(
  articles: Array<Article & { index: number }>,
  aiClient: AIClient,
  lang: 'zh' | 'en',
  profile: DomainProfile
): Promise<Map<number, { titleZh: string; summary: string; reason: string; trading: TradingStrategy }>> {
  const defaultTrading: TradingStrategy = { stars: 0, direction: '觀望', instruments: '', timeframe: '', trigger: '', riskControl: '', model: '', historicalRef: '' };
  const summaries = new Map<number, { titleZh: string; summary: string; reason: string; trading: TradingStrategy }>();
  
  const indexed = articles.map(a => ({
    index: a.index,
    title: a.title,
    description: a.description,
    sourceName: a.sourceName,
    link: a.link,
  }));
  
  const batches: typeof indexed[] = [];
  for (let i = 0; i < indexed.length; i += GEMINI_BATCH_SIZE) {
    batches.push(indexed.slice(i, i + GEMINI_BATCH_SIZE));
  }
  
  console.log(`[digest] Generating summaries for ${articles.length} articles in ${batches.length} batches`);

  // Fetch market data once for all batches
  const marketData = await getMarketSnapshot();

  // Summarize one article on its own. Single-article prompts are small enough
  // that the response never truncates, so this is the reliable recovery path —
  // used both to fill indices a batch dropped and to rescue a whole batch whose
  // JSON failed to parse, instead of silently defaulting everything to 0 stars.
  const summarizeOne = async (item: (typeof indexed)[number]) => {
    try {
      const retryPrompt = buildSummaryPrompt([item], lang, profile, marketData);
      const retryText = await aiClient.call(retryPrompt);
      const retryParsed = parseJsonResponse<GeminiSummaryResult>(retryText);
      if (retryParsed.results?.[0]) {
        const r = retryParsed.results[0];
        const rt = r.trading || {};
        summaries.set(item.index, {
          titleZh: r.titleZh || '',
          summary: r.summary || '',
          reason: r.reason || '',
          trading: { stars: rt.stars || 0, direction: rt.direction || '觀望', instruments: rt.instruments || '', timeframe: rt.timeframe || '', trigger: rt.trigger || '', riskControl: rt.riskControl || '', model: rt.model || '', historicalRef: rt.historicalRef || '' },
        });
        return;
      }
    } catch {
      // fall through to the default below
    }
    summaries.set(item.index, { titleZh: item.title, summary: item.title, reason: '', trading: { ...defaultTrading } });
  };

  for (let i = 0; i < batches.length; i += MAX_CONCURRENT_GEMINI) {
    const batchGroup = batches.slice(i, i + MAX_CONCURRENT_GEMINI);
    const promises = batchGroup.map(async (batch) => {
      try {
        const prompt = buildSummaryPrompt(batch, lang, profile, marketData);
        const responseText = await aiClient.call(prompt);
        const parsed = parseJsonResponse<GeminiSummaryResult>(responseText);

        if (parsed.results && Array.isArray(parsed.results)) {
          for (const result of parsed.results) {
            const t = result.trading || {};
            summaries.set(result.index, {
              titleZh: result.titleZh || '',
              summary: result.summary || '',
              reason: result.reason || '',
              trading: {
                stars: typeof t.stars === 'number' ? t.stars : 0,
                direction: t.direction || '觀望',
                instruments: t.instruments || '',
                timeframe: t.timeframe || '',
                trigger: t.trigger || '',
                riskControl: t.riskControl || '',
                model: t.model || '',
                historicalRef: t.historicalRef || '',
              },
            });
          }

          // Fill any indices the batch dropped, one at a time.
          const missingItems = batch.filter(item => !summaries.has(item.index));
          if (missingItems.length > 0) {
            console.warn(`[digest] Summary batch incomplete: got ${parsed.results.length}/${batch.length}, retrying ${missingItems.length} missing`);
            for (const item of missingItems) {
              await summarizeOne(item);
            }
          }
        } else {
          // Parsed but no results array — recover per-item so the whole batch
          // doesn't silently fall back to 0 stars.
          console.warn(`[digest] Summary batch returned no results — retrying ${batch.length} items individually`);
          for (const item of batch) {
            await summarizeOne(item);
          }
        }
      } catch (error) {
        // A whole-batch parse failure (e.g. truncated JSON) used to zero every
        // article here; retry each one individually before giving up instead.
        console.warn(`[digest] Summary batch failed: ${error instanceof Error ? error.message : String(error)} — retrying ${batch.length} items individually`);
        for (const item of batch) {
          await summarizeOne(item);
        }
      }
    });
    
    await Promise.all(promises);
    console.log(`[digest] Summary progress: ${Math.min(i + MAX_CONCURRENT_GEMINI, batches.length)}/${batches.length} batches`);
  }
  
  return summaries;
}

// ============================================================================
// AI Highlights (Today's Trends)
// ============================================================================

async function generateHighlights(
  articles: ScoredArticle[],
  aiClient: AIClient,
  lang: 'zh' | 'en',
  profile: DomainProfile
): Promise<string> {
  const articleList = articles.slice(0, 10).map((a, i) =>
    `${i + 1}. [${a.category}] ${a.titleZh || a.title} — ${a.summary.slice(0, 100)}`
  ).join('\n');

  const langNote = lang === 'zh' ? '用繁體中文回答。' : 'Write in English.';
  const domain = profile.prompts.highlightsDomain;

  const prompt = `根據以下今日精選文章列表，寫一段 3-5 句話的「今日看點」總結。
要求：
- 提煉出今天${domain}的 2-3 個主要趨勢或話題
- 不要逐篇列舉，要做宏觀歸納
- 風格簡潔有力，像新聞導語
${langNote}

文章列表：
${articleList}

直接返回純文字總結，不要 JSON，不要 markdown 格式。`;

  try {
    const text = await aiClient.call(prompt);
    return text.trim();
  } catch (error) {
    console.warn(`[digest] Highlights generation failed: ${error instanceof Error ? error.message : String(error)}`);
    return '';
  }
}

// ============================================================================
// Visualization Helpers
// ============================================================================

function humanizeTime(pubDate: Date): string {
  const diffMs = Date.now() - pubDate.getTime();
  const diffMins = Math.floor(diffMs / 60_000);
  const diffHours = Math.floor(diffMs / 3_600_000);
  const diffDays = Math.floor(diffMs / 86_400_000);

  if (diffMins < 60) return `${diffMins} 分鐘前`;
  if (diffHours < 24) return `${diffHours} 小時前`;
  if (diffDays < 7) return `${diffDays} 天前`;
  return pubDate.toISOString().slice(0, 10);
}

function generateKeywordBarChart(articles: ScoredArticle[]): string {
  const kwCount = new Map<string, number>();
  for (const a of articles) {
    for (const kw of a.keywords) {
      const normalized = kw.toLowerCase();
      kwCount.set(normalized, (kwCount.get(normalized) || 0) + 1);
    }
  }

  const sorted = Array.from(kwCount.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12);

  if (sorted.length === 0) return '';

  const labels = sorted.map(([k]) => `"${k}"`).join(', ');
  const values = sorted.map(([, v]) => v).join(', ');
  const maxVal = sorted[0][1];

  let chart = '```mermaid\n';
  chart += `xychart-beta\n`;
  chart += `    title "高頻關鍵詞"\n`;
  chart += `    x-axis [${labels}]\n`;
  chart += `    y-axis "出現次數" 0 --> ${maxVal + 2}\n`;
  chart += `    bar [${values}]\n`;
  chart += '```\n';

  return chart;
}

function generateCategoryPieChart(articles: ScoredArticle[], categories: Record<string, { emoji: string; label: string }>): string {
  const catCount = new Map<string, number>();
  for (const a of articles) {
    catCount.set(a.category, (catCount.get(a.category) || 0) + 1);
  }

  if (catCount.size === 0) return '';

  const sorted = Array.from(catCount.entries()).sort((a, b) => b[1] - a[1]);

  let chart = '```mermaid\n';
  chart += `pie showData\n`;
  chart += `    title "文章分類分布"\n`;
  for (const [cat, count] of sorted) {
    const meta = categories[cat] || { emoji: '📝', label: cat };
    chart += `    "${meta.emoji} ${meta.label}" : ${count}\n`;
  }
  chart += '```\n';

  return chart;
}

function generateAsciiBarChart(articles: ScoredArticle[]): string {
  const kwCount = new Map<string, number>();
  for (const a of articles) {
    for (const kw of a.keywords) {
      const normalized = kw.toLowerCase();
      kwCount.set(normalized, (kwCount.get(normalized) || 0) + 1);
    }
  }

  const sorted = Array.from(kwCount.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10);

  if (sorted.length === 0) return '';

  const maxVal = sorted[0][1];
  const maxBarWidth = 20;
  const maxLabelLen = Math.max(...sorted.map(([k]) => k.length));

  let chart = '```\n';
  for (const [label, value] of sorted) {
    const barLen = Math.max(1, Math.round((value / maxVal) * maxBarWidth));
    const bar = '█'.repeat(barLen) + '░'.repeat(maxBarWidth - barLen);
    chart += `${label.padEnd(maxLabelLen)} │ ${bar} ${value}\n`;
  }
  chart += '```\n';

  return chart;
}

function generateTagCloud(articles: ScoredArticle[]): string {
  const kwCount = new Map<string, number>();
  for (const a of articles) {
    for (const kw of a.keywords) {
      const normalized = kw.toLowerCase();
      kwCount.set(normalized, (kwCount.get(normalized) || 0) + 1);
    }
  }

  const sorted = Array.from(kwCount.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20);

  if (sorted.length === 0) return '';

  return sorted
    .map(([word, count], i) => i < 3 ? `**${word}**(${count})` : `${word}(${count})`)
    .join(' · ');
}

// ============================================================================
// Report Generation
// ============================================================================

function generateDigestReport(articles: ScoredArticle[], highlights: string, stats: {
  totalFeeds: number;
  successFeeds: number;
  totalArticles: number;
  filteredArticles: number;
  hours: number;
  lang: string;
}, profile: DomainProfile, marketData?: MarketSnapshot): string {
  const now = new Date();
  const dateStr = now.toLocaleDateString('sv-SE');

  const subtitle = profile.report.subtitle
    .replace('{totalFeeds}', String(stats.totalFeeds))
    .replace('{topN}', String(articles.length));

  let report = `${profile.report.title} — ${dateStr}\n\n`;
  report += `${subtitle}\n\n`;

  // ── Market Snapshot ──
  if (marketData && !profile.report.skipMarketSnapshot) {
    const lines = [];
    if (marketData.btc !== 'N/A') lines.push(`| BTC | ${marketData.btc} |`);
    if (marketData.eth !== 'N/A') lines.push(`| ETH | ${marketData.eth} |`);
    if (marketData.sp500 !== 'N/A') lines.push(`| S&P 500 | ${marketData.sp500} |`);
    if (marketData.vix !== 'N/A') lines.push(`| VIX | ${marketData.vix} |`);
    if (marketData.dxy !== 'N/A') lines.push(`| 美元指數 DXY | ${marketData.dxy} |`);
    if (marketData.fearGreed !== 'N/A') lines.push(`| 恐懼與貪婪指數 | ${marketData.fearGreed} |`);
    if (marketData.btcFundingRate !== 'N/A') lines.push(`| BTC 資金費率 | ${marketData.btcFundingRate} |`);
    if (marketData.ethFundingRate !== 'N/A') lines.push(`| ETH 資金費率 | ${marketData.ethFundingRate} |`);
    if (marketData.btcOpenInterest !== 'N/A') lines.push(`| BTC 未平倉量 | ${marketData.btcOpenInterest} |`);
    if (lines.length > 0) {
      report += `## 📈 即時市場快照\n\n`;
      report += `| 指標 | 數值 |\n|------|------|\n`;
      report += lines.join('\n') + '\n\n';
    }
  }

  // ── Today's Highlights ──
  if (highlights) {
    report += `## 📝 今日看點\n\n`;
    report += `${highlights}\n\n`;
    report += `---\n\n`;
  }

  // ── Top 3 Deep Showcase ──
  if (articles.length >= 3) {
    report += `## 🏆 今日必讀\n\n`;
    for (let i = 0; i < Math.min(3, articles.length); i++) {
      const a = articles[i];
      const medal = ['🥇', '🥈', '🥉'][i];
      const catMeta = profile.categories[a.category] || { emoji: '📝', label: a.category };

      const titleDisplay = (a.titleZh && a.titleZh !== a.title) ? a.titleZh : a.title;
      report += `${medal} **${titleDisplay}**\n\n`;
      const linkLabel = (a.titleZh && a.titleZh !== a.title) ? a.title : '';
      report += linkLabel
        ? `[${linkLabel}](${a.link}) — ${a.sourceName} · ${humanizeTime(a.pubDate)} · ${catMeta.emoji} ${catMeta.label}\n\n`
        : `[🔗 原文連結](${a.link}) — ${a.sourceName} · ${humanizeTime(a.pubDate)} · ${catMeta.emoji} ${catMeta.label}\n\n`;
      report += `> ${a.summary}\n\n`;
      if (a.reason) {
        report += `💡 **為什麼值得讀**: ${a.reason}\n\n`;
      }
      if (a.keywords.length > 0) {
        report += `🏷️ ${a.keywords.join(', ')}\n\n`;
      }
      report += `---\n\n`;
    }
  }

  // ── Visual Statistics ──
  report += `## 📊 數據概覽\n\n`;

  report += `| 掃描源 | 抓取文章 | 時間範圍 | 精選 |\n`;
  report += `|:---:|:---:|:---:|:---:|\n`;
  report += `| ${stats.successFeeds}/${stats.totalFeeds} | ${stats.totalArticles} 篇 → ${stats.filteredArticles} 篇 | ${stats.hours}h | **${articles.length} 篇** |\n\n`;

  const pieChart = generateCategoryPieChart(articles, profile.categories);
  if (pieChart) {
    report += `### 分類分布\n\n${pieChart}\n`;
  }

  const asciiChart = generateAsciiBarChart(articles);
  if (asciiChart) {
    report += `### 高頻關鍵詞\n\n${asciiChart}\n`;
  }

  const tagCloud = generateTagCloud(articles);
  if (tagCloud) {
    report += `### 🏷️ 話題標籤\n\n${tagCloud}\n\n`;
  }

  report += `---\n\n`;

  // ── Category-Grouped Articles ──
  const categoryGroups = new Map<string, ScoredArticle[]>();
  for (const a of articles) {
    const list = categoryGroups.get(a.category) || [];
    list.push(a);
    categoryGroups.set(a.category, list);
  }

  const sortedCategories = Array.from(categoryGroups.entries())
    .sort((a, b) => b[1].length - a[1].length);

  let globalIndex = 0;
  for (const [catId, catArticles] of sortedCategories) {
    const catMeta = profile.categories[catId] || { emoji: '📝', label: catId };
    report += `## ${catMeta.emoji} ${catMeta.label}\n\n`;

    for (const a of catArticles) {
      globalIndex++;
      const scoreTotal = a.scoreBreakdown.relevance + a.scoreBreakdown.quality + a.scoreBreakdown.timeliness;

      const catTitleDisplay = (a.titleZh && a.titleZh !== a.title) ? a.titleZh : a.title;
      report += `### ${globalIndex}. ${catTitleDisplay}\n\n`;
      const catLinkLabel = (a.titleZh && a.titleZh !== a.title) ? a.title : '';
      report += catLinkLabel
        ? `[${catLinkLabel}](${a.link}) — **${a.sourceName}** · ${humanizeTime(a.pubDate)} · ⭐ ${scoreTotal}/30\n\n`
        : `[🔗 原文連結](${a.link}) — **${a.sourceName}** · ${humanizeTime(a.pubDate)} · ⭐ ${scoreTotal}/30\n\n`;
      report += `> ${a.summary}\n\n`;
      if (a.keywords.length > 0) {
        report += `🏷️ ${a.keywords.join(', ')}\n\n`;
      }
      // Trading strategy section - star rating + link to deep analysis
      if (!profile.report.skipTradingAnalysis && a.trading && a.trading.stars >= 0) {
        const stars = a.trading.stars;
        const starDisplay = stars === 0 ? '☆☆☆☆☆ (0/5)' : '★'.repeat(stars) + '☆'.repeat(5 - stars) + ` (${stars}/5)`;
        const analysisLink = `/analysis/${profile.id}/${dateStr.replace(/-/g, '')}/${globalIndex}`;
        report += `**交易可行性** ${starDisplay} 📊 [查看深度分析 →](${analysisLink})\n\n`;
      }
      report += `---\n\n`;
    }
  }

  // ── Footer ──
  if (!profile.report.skipTradingAnalysis) {
    report += `> **⚠️ 免責聲明**：本報告中的交易策略建議由 AI 自動生成，僅供參考，不構成任何投資建議。交易加密貨幣、美股及衍生品具有高風險，可能導致全部本金損失。請讀者自行評估風險承受能力，並在做出任何交易決策前諮詢專業財務顧問。\n\n`;
  }
  report += `*產生於 ${dateStr} ${now.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })} | 掃描 ${stats.successFeeds} 源 → 取得 ${stats.totalArticles} 篇 → 精選 ${articles.length} 篇*\n`;
  for (const line of profile.report.footerLines) {
    report += `${line}\n`;
  }

  return report;
}

// ============================================================================
// Heptabase Integration
// ============================================================================

async function saveToHeptabase(reportPath: string): Promise<void> {
  // 1. Check CLI exists
  const which = Bun.which('heptabase');
  if (!which) {
    console.warn('[digest] Heptabase CLI not found, skipping.');
    return;
  }

  // 2. Check auth status
  const authProc = Bun.spawn(['heptabase', 'auth', 'status'], {
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const authOut = await new Response(authProc.stdout).text();
  const authExit = await authProc.exited;

  if (authExit !== 0) {
    console.warn('[digest] Heptabase auth invalid (not logged in), skipping.');
    return;
  }

  try {
    const parsed = JSON.parse(authOut) as { hasToken?: boolean; isValid?: boolean };
    if (!parsed.hasToken || !parsed.isValid) {
      console.warn('[digest] Heptabase token expired or missing, skipping. Run: heptabase auth login');
      return;
    }
  } catch {
    // If stdout is not JSON, check exit code was 0 (already verified above)
  }

  // 3. Save card — read file content and pass as argument
  const reportContent = await Bun.file(reportPath).text();
  const saveProc = Bun.spawn(['heptabase', 'save', reportContent], {
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const timeoutMs = 30_000;
  const exitCode = await Promise.race([
    saveProc.exited,
    new Promise<number>(resolve => setTimeout(() => { saveProc.kill(); resolve(-1); }, timeoutMs)),
  ]);
  const saveOut = await new Response(saveProc.stdout).text();

  if (saveOut.includes('Card created successfully')) {
    console.log('[digest] ✅ Saved digest to Heptabase card');
  } else if (exitCode !== 0) {
    const errText = await new Response(saveProc.stderr).text();
    console.warn(`[digest] Failed to save to Heptabase: ${errText || saveOut}`);
  } else {
    console.log('[digest] ✅ Saved digest to Heptabase card');
  }
}

// ============================================================================
// CLI
// ============================================================================

function printUsage(): never {
  console.log(`AI Daily Digest - AI-powered RSS digest with multi-domain profiles

Usage:
  bun scripts/digest.ts [options]

Options:
  --profile <name>  Domain profile to use (default: ai). Available: ai, quant
  --hours <n>       Time range in hours (default: 48)
  --top-n <n>       Number of top articles to include (default: 15)
  --feeds <n>       Limit number of RSS feeds to fetch (default: all)
  --lang <lang>     Summary language: zh or en (default: zh)
  --output <path>   Output file path (default: ./digest-{profile}-YYYYMMDD.md)
  --heptabase       Save digest to Heptabase as a note card (requires heptabase CLI)
  --help            Show this help

Environment:
  ANTHROPIC_API_KEY Anthropic Claude API key (highest priority)
  GEMINI_API_KEY   Gemini API key. Get one at https://aistudio.google.com/apikey
  OPENAI_API_KEY   Optional fallback key for OpenAI-compatible APIs
  OPENAI_API_BASE  Optional fallback base URL (default: https://api.openai.com/v1)
  OPENAI_MODEL     Optional fallback model (default: deepseek-chat for DeepSeek base, else gpt-5.6-luna)

  API keys can also be set in ~/.hn-daily-digest/config.json (env vars take priority).

Examples:
  bun scripts/digest.ts --profile ai --hours 24 --top-n 10 --lang zh
  bun scripts/digest.ts --profile quant --hours 72 --top-n 10
  bun scripts/digest.ts --feeds 3 --hours 72 --top-n 3
  bun scripts/digest.ts --hours 72 --top-n 20 --lang en --output ./my-digest.md
`);
  process.exit(0);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) printUsage();
  
  let profileName = 'ai';
  let hours = 48;
  let topN = 15;
  let feedLimit = 0;
  let lang: 'zh' | 'en' = 'zh';
  let outputPath = '';
  let heptabaseEnabled = false;
  let forceRegen = false;
  let filterKeywords: string[] = [];
  let excludeKeywords: string[] = [];
  const RADAR_PROJECT = '/Users/inezmac/Codes/break/quant-radar';
  const SEMI_PROJECT = '/Users/inezmac/Codes/break/semi-radar';
  const PROFILE_PROJECT_ROOTS: Record<string, string> = {
    'quant-radar': RADAR_PROJECT,
    'quant-factor': RADAR_PROJECT,
    'semi-radar': SEMI_PROJECT,
    'asic-radar': SEMI_PROJECT,
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--profile' && args[i + 1]) {
      profileName = args[++i]!;
    } else if (arg === '--hours' && args[i + 1]) {
      hours = parseInt(args[++i]!, 10);
    } else if (arg === '--top-n' && args[i + 1]) {
      topN = parseInt(args[++i]!, 10);
    } else if (arg === '--feeds' && args[i + 1]) {
      feedLimit = parseInt(args[++i]!, 10);
    } else if (arg === '--lang' && args[i + 1]) {
      lang = args[++i] as 'zh' | 'en';
    } else if (arg === '--output' && args[i + 1]) {
      outputPath = args[++i]!;
    } else if (arg === '--heptabase') {
      heptabaseEnabled = true;
    } else if (arg === '--force') {
      forceRegen = true;
    } else if (arg === '--filter' && args[i + 1]) {
      filterKeywords = args[++i]!.split(',').map(k => k.trim().toLowerCase());
    } else if (arg === '--exclude' && args[i + 1]) {
      excludeKeywords = args[++i]!.split(',').map(k => k.trim().toLowerCase());
    } else if (arg === '--profile-file' && args[i + 1]) {
      profileName = `__file__:${args[++i]!}`;
    }
  }

  // ── Load profile ──
  let profile: DomainProfile;
  if (profileName.startsWith('__file__:')) {
    const filePath = profileName.replace('__file__:', '');
    const raw = await readFile(filePath, 'utf-8');
    profile = JSON.parse(raw) as DomainProfile;
  } else {
    profile = await loadProfile(profileName);
  }
  
  // ── Load config.json ──
  const CONFIG_PATH = `${homedir()}/.hn-daily-digest/config.json`;

  interface DigestConfig {
    anthropicApiKey?: string;
    geminiApiKey?: string;
    openaiApiKey?: string;
    openaiApiBase?: string;
    openaiModel?: string;
    timeRange?: number;
    topN?: number;
    language?: string;
    lastUsed?: string;
  }

  let savedConfig: DigestConfig = {};
  try {
    const raw = await readFile(CONFIG_PATH, 'utf-8');
    savedConfig = JSON.parse(raw) as DigestConfig;
    console.log(`[digest] Loaded config from ${CONFIG_PATH}`);
  } catch {
    // config doesn't exist or unreadable, continue with env vars
  }

  // Load API keys from profile's project .env, falling back to quant-radar's
  // for shared keys (OPENAI/ANTHROPIC/GEMINI). Profile-specific .env wins.
  const profileProjectRoot = PROFILE_PROJECT_ROOTS[profileName];
  let radarEnv: Record<string, string> = {};
  const readEnvInto = async (path: string) => {
    try {
      const envContent = await readFile(path, 'utf-8');
      for (const line of envContent.split('\n')) {
        const match = line.match(/^([A-Z_]+)=["']?(.+?)["']?\s*$/);
        if (match && !radarEnv[match[1]!]) radarEnv[match[1]!] = match[2]!;
      }
    } catch { /* .env not found, skip */ }
  };
  if (profileProjectRoot) {
    await readEnvInto(`${profileProjectRoot}/.env`);
    if (profileProjectRoot !== RADAR_PROJECT) {
      await readEnvInto(`${RADAR_PROJECT}/.env`);
    }
  }

  // Priority: env vars > config.json > quant-radar .env
  const anthropicApiKey = process.env.ANTHROPIC_API_KEY || savedConfig.anthropicApiKey || radarEnv.ANTHROPIC_API_KEY || '';
  const geminiApiKey = process.env.GEMINI_API_KEY || savedConfig.geminiApiKey || radarEnv.GEMINI_API_KEY || '';
  const openaiApiKey = process.env.OPENAI_API_KEY || savedConfig.openaiApiKey || radarEnv.OPENAI_API_KEY || '';
  const openaiApiBase = process.env.OPENAI_API_BASE || savedConfig.openaiApiBase || radarEnv.OPENAI_API_BASE || '';
  const openaiModel = process.env.OPENAI_MODEL || savedConfig.openaiModel || radarEnv.OPENAI_MODEL || '';

  if (!anthropicApiKey && !geminiApiKey && !openaiApiKey) {
    console.error('[digest] Error: Missing API key. Set ANTHROPIC_API_KEY, GEMINI_API_KEY, and/or OPENAI_API_KEY.');
    console.error('[digest] Gemini key: https://aistudio.google.com/apikey');
    process.exit(1);
  }

  const aiClient = createAIClient({
    anthropicApiKey,
    geminiApiKey,
    openaiApiKey,
    openaiApiBase,
    openaiModel,
  });
  
  if (!outputPath) {
    const dateStr = new Date().toLocaleDateString('sv-SE').replace(/-/g, '');
    const filterSuffix = filterKeywords.length > 0 ? `-${filterKeywords.join('+')}` : '';
    if (profileProjectRoot) {
      outputPath = `${profileProjectRoot}/output/digest-${profileName}-${dateStr}${filterSuffix}.md`;
    } else {
      outputPath = `./digest-${profileName}-${dateStr}${filterSuffix}.md`;
    }
  }

  // ── Cache check: skip if today's report already exists ──
  if (!forceRegen) {
    try {
      const fileStat = await stat(outputPath);
      if (fileStat.isFile() && fileStat.size > 0) {
        console.log(`[digest] ⚡ Report already exists: ${outputPath}`);
        console.log(`[digest] Generated at: ${fileStat.mtime.toLocaleString()}`);
        console.log(`[digest] Use --force to regenerate.`);
        return;
      }
    } catch {
      // File doesn't exist, proceed normally
    }
  }

  console.log(`[digest] === ${profile.name} ===`);
  console.log(`[digest] Profile: ${profileName}`);
  console.log(`[digest] Time range: ${hours} hours`);
  console.log(`[digest] Top N: ${topN}`);
  console.log(`[digest] Language: ${lang}`);
  if (filterKeywords.length > 0) console.log(`[digest] Filter: ${filterKeywords.join(', ')}`);
  if (excludeKeywords.length > 0) console.log(`[digest] Exclude: ${excludeKeywords.join(', ')}`);
  console.log(`[digest] Output: ${outputPath}`);
  console.log(`[digest] AI provider: ${anthropicApiKey ? 'Anthropic (primary)' : geminiApiKey ? 'Gemini (primary)' : 'OpenAI-compatible (primary)'}`);
  if (openaiApiKey) {
    const resolvedBase = (openaiApiBase?.trim() || OPENAI_DEFAULT_API_BASE).replace(/\/+$/, '');
    const resolvedModel = openaiModel?.trim() || inferOpenAIModel(resolvedBase);
    console.log(`[digest] Fallback: ${resolvedBase} (model=${resolvedModel})`);
  }
  console.log('');
  
  const feeds = feedLimit > 0 ? profile.feeds.slice(0, feedLimit) : profile.feeds;
  if (feedLimit > 0) {
    console.log(`[digest] Feed limit: ${feedLimit} (of ${profile.feeds.length} total)`);
  }
  console.log(`[digest] Step 1/5: Fetching ${feeds.length} RSS feeds...`);
  const { articles: allArticles, errors: feedErrors } = await fetchAllFeeds(feeds);

  // Auto-export and load daemon-enhanced data from the profile's project if available
  const daemonProject = profileProjectRoot || RADAR_PROJECT;
  const radarFeedPath = `${daemonProject}/output/radar-feed.json`;
  const venvPython = `${daemonProject}/.venv/bin/python`;
  try {
    // Auto-run export-digest to get fresh data from DB
    const { execSync } = await import('node:child_process');
    execSync(`${venvPython} main.py --export-digest --hours ${hours}`, {
      cwd: daemonProject,
      stdio: 'pipe',
    });
    console.log(`[digest] Auto-exported daemon DB from ${daemonProject} (${hours}h)`);
  } catch {
    // python/venv not available or main.py not found — skip
  }
  try {
    const radarRaw = await readFile(radarFeedPath, 'utf-8');
    const radarItems: Array<{title: string; link: string; pubDate: string; description: string; sourceName: string; sourceUrl: string}> = JSON.parse(radarRaw);
    const radarArticles: Article[] = radarItems.map(item => ({
      title: item.title,
      link: item.link,
      pubDate: new Date(item.pubDate),
      description: item.description,
      sourceName: item.sourceName,
      sourceUrl: item.sourceUrl || item.link,
    }));
    allArticles.push(...radarArticles);
    console.log(`[digest] Loaded ${radarArticles.length} articles from daemon (${radarFeedPath})`);
  } catch {
    // radar-feed.json not found — that's fine, skip silently
  }

  if (allArticles.length === 0) {
    console.error('[digest] Error: No articles fetched from any feed. Check network connection.');
    process.exit(1);
  }
  
  console.log(`[digest] Step 2/5: Filtering by time range (${hours} hours)...`);
  const cutoffTime = new Date(Date.now() - hours * 60 * 60 * 1000);
  const recentArticles = allArticles.filter(a => a.pubDate.getTime() > cutoffTime.getTime());
  
  console.log(`[digest] Found ${recentArticles.length} articles within last ${hours} hours`);

  // ── Keyword filtering ──
  let filteredArticles = recentArticles;
  if (filterKeywords.length > 0) {
    filteredArticles = filteredArticles.filter(a => {
      const text = `${a.title} ${a.description}`.toLowerCase();
      return filterKeywords.some(k => text.includes(k));
    });
    console.log(`[digest] Filter --filter "${filterKeywords.join(',')}" → ${filteredArticles.length} articles`);
  }
  if (excludeKeywords.length > 0) {
    filteredArticles = filteredArticles.filter(a => {
      const text = `${a.title} ${a.description}`.toLowerCase();
      return !excludeKeywords.some(k => text.includes(k));
    });
    console.log(`[digest] Filter --exclude "${excludeKeywords.join(',')}" → ${filteredArticles.length} articles`);
  }

  // ── Deduplication ──
  const beforeDedup = filteredArticles.length;

  // Phase 1: URL dedup — keep earliest by pubDate
  const urlMap = new Map<string, typeof filteredArticles[0]>();
  for (const a of filteredArticles) {
    const normalizedUrl = a.link.replace(/[?#].*$/, '').replace(/\/+$/, '').toLowerCase();
    const existing = urlMap.get(normalizedUrl);
    if (!existing || a.pubDate.getTime() < existing.pubDate.getTime()) {
      urlMap.set(normalizedUrl, a);
    }
  }
  filteredArticles = Array.from(urlMap.values());

  // Phase 2: Title similarity dedup — extract keywords and compare overlap
  function titleKeywords(title: string): Set<string> {
    return new Set(
      title.toLowerCase()
        .replace(/[^\w\u4e00-\u9fff\s]/g, ' ')
        .split(/\s+/)
        .filter(w => w.length > 1)
    );
  }
  function titleSimilarity(a: string, b: string): number {
    const kwA = titleKeywords(a);
    const kwB = titleKeywords(b);
    if (kwA.size === 0 || kwB.size === 0) return 0;
    let overlap = 0;
    for (const w of kwA) if (kwB.has(w)) overlap++;
    return overlap / Math.min(kwA.size, kwB.size);
  }
  const dedupedArticles: typeof filteredArticles = [];
  for (const article of filteredArticles) {
    const isDuplicate = dedupedArticles.some(
      existing => titleSimilarity(existing.title, article.title) > 0.6
    );
    if (!isDuplicate) {
      dedupedArticles.push(article);
    }
  }
  filteredArticles = dedupedArticles;

  if (beforeDedup !== filteredArticles.length) {
    console.log(`[digest] Dedup: ${beforeDedup} → ${filteredArticles.length} articles (removed ${beforeDedup - filteredArticles.length} duplicates)`);
  }

  if (filteredArticles.length === 0) {
    console.error(`[digest] Error: No articles found within the last ${hours} hours.`);
    console.error(`[digest] Try increasing --hours (e.g., --hours 168 for one week)`);
    process.exit(1);
  }

  console.log(`[digest] Step 3/5: AI scoring ${filteredArticles.length} articles...`);
  const scores = await scoreArticlesWithAI(filteredArticles, aiClient, profile);
  
  const scoredArticles = filteredArticles.map((article, index) => {
    const score = scores.get(index) || { relevance: 5, quality: 5, timeliness: 5, category: 'other', keywords: [] };
    return {
      ...article,
      totalScore: score.relevance + score.quality + score.timeliness,
      breakdown: score,
    };
  });
  
  scoredArticles.sort((a, b) => b.totalScore - a.totalScore);

  // Final dedup: cross-language entity matching + title similarity
  function extractEntities(text: string): Set<string> {
    const entities = new Set<string>();
    // English proper nouns & acronyms (2+ chars)
    for (const m of text.matchAll(/[A-Z][a-zA-Z]+/g)) entities.add(m[0].toLowerCase());
    // English words inside Chinese text (e.g. "Aave" in "Aave社區通過")
    for (const m of text.matchAll(/[a-zA-Z]{3,}/g)) entities.add(m[0].toLowerCase());
    // $TICKER patterns
    for (const m of text.matchAll(/\$[A-Z]{2,}/g)) entities.add(m[0].toLowerCase());
    // Numbers with units (e.g. "$80 million", "420億", "2700萬")
    for (const m of text.matchAll(/\d+[\.\d]*\s*(million|billion|萬|億|美元)/gi)) entities.add(m[0].toLowerCase().replace(/\s+/g, ''));
    return entities;
  }
  function entityOverlap(a: typeof scoredArticles[0], b: typeof scoredArticles[0]): number {
    // Use title + longer description slice for better cross-language matching
    const entA = extractEntities(`${a.title} ${a.description.slice(0, 500)}`);
    const entB = extractEntities(`${b.title} ${b.description.slice(0, 500)}`);
    if (entA.size === 0 || entB.size === 0) return 0;
    let overlap = 0;
    for (const e of entA) if (entB.has(e)) overlap++;
    return overlap / Math.min(entA.size, entB.size);
  }
  // Also compare titleZh if available (post-summary dedup uses this)
  function combinedSimilarity(a: typeof scoredArticles[0], b: typeof scoredArticles[0]): boolean {
    // Title similarity (original language)
    if (titleSimilarity(a.title, b.title) > 0.4) return true;
    // Entity overlap (cross-language)
    if (entityOverlap(a, b) > 0.4) return true;
    // Keywords from AI scoring overlap (same topic = same keywords)
    if (a.breakdown?.keywords && b.breakdown?.keywords) {
      const kwA = new Set(a.breakdown.keywords.map((k: string) => k.toLowerCase()));
      const kwB = new Set(b.breakdown.keywords.map((k: string) => k.toLowerCase()));
      if (kwA.size > 0 && kwB.size > 0) {
        let kwOverlap = 0;
        for (const k of kwA) if (kwB.has(k)) kwOverlap++;
        if (kwOverlap / Math.min(kwA.size, kwB.size) > 0.6) return true;
      }
    }
    return false;
  }
  // Extract primary subject from title (capitalized proper nouns 3+ chars)
  function primarySubject(title: string): string[] {
    const subjects: string[] = [];
    // Match English proper nouns (capitalized, 3+ chars)
    for (const m of title.matchAll(/[A-Z][a-zA-Z]{2,}/g)) {
      const w = m[0].toLowerCase();
      // Skip common words
      if (!['the', 'and', 'for', 'with', 'from', 'that', 'this', 'has', 'was', 'are', 'not', 'but'].includes(w)) {
        subjects.push(w);
      }
    }
    // Also extract from Chinese text: English words embedded in Chinese
    for (const m of title.matchAll(/[a-zA-Z]{3,}/g)) {
      subjects.push(m[0].toLowerCase());
    }
    return [...new Set(subjects)];
  }

  const topArticles: typeof scoredArticles = [];
  const subjectCount = new Map<string, number>();
  const MAX_PER_SUBJECT = 2;

  for (const article of scoredArticles) {
    if (topArticles.length >= topN) break;
    // Check combined similarity
    if (topArticles.some(existing => combinedSimilarity(existing, article))) continue;
    // Check subject frequency: max 2 articles per primary subject
    const subjects = primarySubject(article.title);
    const overRepresented = subjects.some(s => (subjectCount.get(s) || 0) >= MAX_PER_SUBJECT);
    if (overRepresented) continue;
    // Accept article
    topArticles.push(article);
    for (const s of subjects) {
      subjectCount.set(s, (subjectCount.get(s) || 0) + 1);
    }
  }
  
  console.log(`[digest] Top ${topN} articles selected (score range: ${topArticles[topArticles.length - 1]?.totalScore || 0} - ${topArticles[0]?.totalScore || 0})`);
  
  console.log(`[digest] Step 4/5: Generating AI summaries...`);
  const indexedTopArticles = topArticles.map((a, i) => ({ ...a, index: i }));
  const summaries = await summarizeArticles(indexedTopArticles, aiClient, lang, profile);
  
  const defaultTradingFallback: TradingStrategy = { stars: 0, direction: '觀望', instruments: '', timeframe: '', trigger: '', riskControl: '', model: '', historicalRef: '' };
  const finalArticles: ScoredArticle[] = topArticles.map((a, i) => {
    const sm = summaries.get(i) || { titleZh: a.title, summary: a.description.slice(0, 200), reason: '', trading: { ...defaultTradingFallback } };
    return {
      title: a.title,
      link: a.link,
      pubDate: a.pubDate,
      description: a.description,
      sourceName: a.sourceName,
      sourceUrl: a.sourceUrl,
      score: a.totalScore,
      scoreBreakdown: {
        relevance: a.breakdown.relevance,
        quality: a.breakdown.quality,
        timeliness: a.breakdown.timeliness,
      },
      category: a.breakdown.category,
      keywords: a.breakdown.keywords,
      titleZh: sm.titleZh,
      summary: sm.summary,
      reason: sm.reason,
      trading: sm.trading || { ...defaultTradingFallback },
    };
  });
  
  console.log(`[digest] Step 5/5: Generating today's highlights...`);
  const highlights = await generateHighlights(finalArticles, aiClient, lang, profile);
  
  const successfulSources = new Set(allArticles.map(a => a.sourceName));
  
  // Fetch fresh market data for report header (or re-use cache if recent)
  const reportMarketData = await getMarketSnapshot();
  const report = generateDigestReport(finalArticles, highlights, {
    totalFeeds: feeds.length,
    successFeeds: successfulSources.size,
    totalArticles: allArticles.length,
    filteredArticles: recentArticles.length,
    hours,
    lang,
  }, profile, reportMarketData);
  
  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(outputPath, report);

  // ── Error log ──
  if (feedErrors.length > 0) {
    // Derive from outputPath, not profileName: when --profile-file is used,
    // profileName becomes "__file__:/abs/path/to/tmp.json" and embeds slashes,
    // which would make writeFile ENOENT and crash the whole run.
    const errorLogPath = `${outputPath.replace(/\.md$/, '')}-errors.log`;
    const errorLogContent = feedErrors
      .map(e => `[${e.feedName}] ${e.feedUrl} — ${e.message}`)
      .join('\n');
    await writeFile(errorLogPath, errorLogContent + '\n');
    console.log(`[digest] ⚠ ${feedErrors.length} feeds failed. Error log: ${errorLogPath}`);
  }

  // ── Heptabase integration ──
  if (heptabaseEnabled) {
    try {
      await saveToHeptabase(outputPath);
    } catch (error) {
      console.warn(`[digest] Heptabase integration error: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  console.log('');
  console.log(`[digest] ✅ Done!`);
  console.log(`[digest] 📁 Report: ${outputPath}`);
  console.log(`[digest] 📊 Stats: ${successfulSources.size} sources → ${allArticles.length} articles → ${recentArticles.length} recent → ${finalArticles.length} selected`);

  if (finalArticles.length > 0) {
    console.log('');
    console.log(`[digest] 🏆 Top 3 Preview:`);
    for (let i = 0; i < Math.min(3, finalArticles.length); i++) {
      const a = finalArticles[i];
      console.log(`  ${i + 1}. ${a.titleZh || a.title}`);
      console.log(`     ${a.summary.slice(0, 80)}...`);
    }
  }
}

if (import.meta.main) {
  await main().catch((err) => {
    console.error(`[digest] Fatal error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
