import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import Exa from "exa-js";
import { Type } from "typebox";

const SearchType = StringEnum(["auto", "keyword", "neural"] as const, {
  description: "Exa search type. Use auto unless you need keyword or neural search.",
  default: "auto",
});

const WebSearchParams = Type.Object({
  query: Type.String({ description: "Search query" }),
  numResults: Type.Optional(
    Type.Integer({ description: "Number of results to return (default 10, max 20)", minimum: 1, maximum: 20 }),
  ),
  type: Type.Optional(SearchType),
});

const FetchWebpageParams = Type.Object({
  url: Type.String({ description: "URL to fetch" }),
  maxCharacters: Type.Optional(
    Type.Integer({
      description: "Maximum text characters to return (default 50000). Increase if you need more content.",
      minimum: 1000,
      maximum: 200000,
    }),
  ),
});

const FETCH_TIMEOUT_MS = 30_000;

function decodeHtmlEntities(text: string): string {
  const named: Record<string, string> = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: " ",
  };

  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]+);/g, (_match, entity: string) => {
    if (entity.startsWith("#x") || entity.startsWith("#X")) {
      const code = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : _match;
    }
    if (entity.startsWith("#")) {
      const code = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : _match;
    }
    return named[entity] ?? _match;
  });
}

function htmlToText(html: string): { title?: string; text: string } {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1].replace(/\s+/g, " ").trim()) : undefined;

  const text = decodeHtmlEntities(
    html
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
      .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, " ")
      .replace(/<\/?(p|div|section|article|header|footer|main|aside|nav|h[1-6]|li|ul|ol|pre|blockquote|table|tr|br)\b[^>]*>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
      .replace(/[ \t\f\v]+/g, " ")
      .replace(/\n[ \t]+/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim(),
  );

  return { title, text };
}

function titleFromText(text: string): string | undefined {
  const firstLine = text.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
  return firstLine ? firstLine.slice(0, 120) : undefined;
}

function getExa(): Exa {
  if (!process.env.EXA_API_KEY) {
    throw new Error("EXA_API_KEY is not set. Set it in your environment before using Exa web tools.");
  }
  return new Exa();
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

const MAX_HIGHLIGHTS_PER_RESULT = 3;
const MAX_HIGHLIGHT_CHARACTERS = 500;

function truncateText(text: string, maxCharacters: number): string {
  return text.length > maxCharacters ? `${text.slice(0, maxCharacters).trimEnd()}…` : text;
}

function normalizeHighlights(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((highlight): highlight is string => typeof highlight === "string" && highlight.trim().length > 0)
    .slice(0, MAX_HIGHLIGHTS_PER_RESULT)
    .map((highlight) => truncateText(highlight.replace(/\s+/g, " ").trim(), MAX_HIGHLIGHT_CHARACTERS));
}

function formatSearchResults(results: any[]): string {
  if (results.length === 0) return "No results.";

  return results
    .map((result, index) => {
      const title = result.title || "Untitled";
      const url = result.url || result.id || "";
      const score = asNumber(result.score);
      const metadata = [
        result.publishedDate ? `published=${result.publishedDate}` : undefined,
        result.author ? `author=${result.author}` : undefined,
        score === undefined ? undefined : `score=${score.toFixed(3)}`,
      ].filter(Boolean);
      const metadataText = metadata.length ? `\nMetadata: ${metadata.join(", ")}` : "";
      const highlights = normalizeHighlights(result.highlights);
      const highlightText = highlights.length
        ? highlights.map((highlight: string) => `  - ${highlight}`).join("\n")
        : "  - No highlights returned.";

      return `${index + 1}. ${title}\n${url}${metadataText}\nHighlights:\n${highlightText}`;
    })
    .join("\n\n");
}

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "web_search",
    label: "Web Search",
    description:
      "Search the web with Exa and return a small set of results with highlights. Requires EXA_API_KEY.",
    parameters: WebSearchParams,

    async execute(_toolCallId, params) {
      const exa = getExa();
      const numResults = Math.min(Math.max(params.numResults ?? 10, 1), 20);
      const type = params.type ?? "auto";

      const result = await exa.search(params.query, {
        type,
        numResults,
        contents: {
          highlights: {
            query: params.query,
            maxCharacters: MAX_HIGHLIGHT_CHARACTERS,
          },
        },
      });

      const results = (result.results ?? []).map((item: any) => ({
        title: item.title,
        id: item.id,
        url: item.url,
        publishedDate: item.publishedDate,
        author: item.author,
        score: item.score,
        highlights: normalizeHighlights(item.highlights),
        highlightScores: Array.isArray(item.highlightScores)
          ? item.highlightScores.slice(0, MAX_HIGHLIGHTS_PER_RESULT)
          : [],
      }));

      return {
        content: [{ type: "text", text: formatSearchResults(results) }],
        details: {
          query: params.query,
          type,
          numResults,
          requestId: (result as any).requestId,
          statuses: (result as any).statuses,
          results,
        },
      };
    },

    renderCall(args, theme) {
      return new Text(`🔎 ${theme.fg("toolTitle", "web_search")} ${theme.fg("accent", String(args.query ?? ""))}`, 0, 0);
    },
  });

  pi.registerTool({
    name: "fetch_webpage",
    label: "Fetch Webpage",
    description:
      "Fetch the full text content for one webpage using native Node fetch. Use after web_search when deeper page content is needed.",
    parameters: FetchWebpageParams,

    async execute(_toolCallId, params) {
      const maxCharacters = params.maxCharacters ?? 50000;

      const response = await fetch(params.url, {
        redirect: "follow",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        headers: {
          "user-agent": "pi-coding-agent/1.0 (+https://pi.dev)",
          accept: "text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.8",
        },
      });

      if (!response.ok) {
        throw new Error(`Fetch failed for ${params.url}: HTTP ${response.status} ${response.statusText}`);
      }

      const contentType = response.headers.get("content-type") ?? "";
      const raw = await response.text();
      const parsed = /html|xml/i.test(contentType) ? htmlToText(raw) : { title: titleFromText(raw), text: raw };
      const fullText = parsed.text;
      const truncated = fullText.length > maxCharacters;
      const text = truncated ? `${fullText.slice(0, maxCharacters)}\n\n[Truncated at ${maxCharacters} characters]` : fullText;
      const title = parsed.title ?? "Untitled";
      const url = response.url || params.url;

      return {
        content: [{ type: "text", text: `# ${title}\n${url}\n\n${text}` }],
        details: {
          title,
          url,
          contentType,
          textCharacters: fullText.length,
          returnedCharacters: text.length,
          truncated,
        },
      };
    },

    renderCall(args, theme) {
      return new Text(`🌐 ${theme.fg("toolTitle", "fetch_webpage")} ${theme.fg("accent", String(args.url ?? ""))}`, 0, 0);
    },
  });
}
