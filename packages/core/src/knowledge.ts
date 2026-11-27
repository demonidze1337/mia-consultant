/**
 * Knowledge base loader + local BM25 retrieval.
 *
 * Deep-dive (MASTER_PROMPT §0):
 * 1. Reference: knowledge was one big Markdown blob injected into the prompt, so long files blew
 *    the context window and answers were not grounded in a specific passage.
 * 2. Integration: the `search_kb` tool returns citations to the engine, which renders them in the
 *    widget (`citation` stream event) while the system prompt stays cheap.
 * 3. Weaknesses: no chunking, no ranking, English-only tokenisation, and reloads that could serve
 *    a half-built index (or crash on a malformed file).
 * 4. Design: recursive `.md`/`.txt`/`.json` loader, Markdown split by heading hierarchy with
 *    breadcrumb headings and paragraph overlap, Unicode-aware tokenizer, in-memory inverted index
 *    with BM25 (k1=1.5, b=0.75), heading/title weighted terms, and a build-then-swap `hotReload`.
 * 5. Extras: CJK unigram+bigram tokens, diacritic-insensitive matching, per-file warning reports
 *    instead of hard failures, phrase bonus for exact query matches, and deterministic ordering.
 */

import { readFile, readdir, stat } from 'node:fs/promises';
import type { Dirent, Stats } from 'node:fs';
import path from 'node:path';
import type { KnowledgeChunk, KnowledgeCitation } from './contracts.js';

export interface KnowledgeBaseOptions {
  /** Directory with Markdown/TXT/JSON knowledge files (or a single file). */
  rootDir: string;
  /** Maximum characters per chunk (default: 900). */
  maxChunkChars?: number;
  /** Characters of trailing context repeated at the start of the next chunk (default: 120). */
  overlapChars?: number;
  /** Default number of citations returned by `search()` (default: 4). */
  topK?: number;
  /** File extensions to load (default: `.md`, `.markdown`, `.txt`, `.json`). */
  extensions?: readonly string[];
  /** BM25 heading term weight (default: 2). */
  headingWeight?: number;
  /** BM25 document-title term weight (default: 1.5). */
  titleWeight?: number;
}

export interface KnowledgeSourceWarning {
  source: string;
  reason: string;
}

export interface KnowledgeStats {
  rootDir: string;
  /** Number of supported files discovered on disk. */
  files: number;
  /** Number of semantic chunks in the active index. */
  chunks: number;
  /** Total characters across chunks. */
  totalChars: number;
  byExtension: Record<string, number>;
  /** Files that could not be read/parsed; the rest of the index is still usable. */
  skipped: KnowledgeSourceWarning[];
  loadedAt: string;
}

export interface KnowledgeSearchOptions {
  topK?: number;
  /** Optional language hint used as a small ranking boost for matching entries. */
  langHint?: string;
  /** Minimum BM25 score to include (default: unlimited, but always > 0). */
  minScore?: number;
}

interface ParsedChunk {
  title: string;
  heading: string;
  content: string;
  langHint?: string;
}

interface KnowledgeIndex {
  chunks: KnowledgeChunk[];
  postings: Map<string, Map<number, number>>;
  docLengths: number[];
  avgDocLength: number;
  stats: KnowledgeStats;
}

const DEFAULT_EXTENSIONS = ['.md', '.markdown', '.txt', '.json'] as const;
const BM25_K1 = 1.5;
const BM25_B = 0.75;
const DEFAULT_MAX_CHUNK_CHARS = 900;
const DEFAULT_OVERLAP_CHARS = 120;
const DEFAULT_TOP_K = 4;
const EXCERPT_MAX_CHARS = 280;

const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

/** Unicode-aware tokenizer; CJK runs get unigrams + bigrams for usable recall. */
export function tokenize(text: string): string[] {
  if (typeof text !== 'string' || text.length === 0) return [];
  const normalized = text
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .replace(/ß/gu, 'ss')
    .toLowerCase();
  const rawTokens = normalized.match(/[\p{L}\p{N}]+/gu) ?? [];
  const tokens: string[] = [];

  for (const token of rawTokens) {
    if (CJK_RE.test(token)) {
      const chars = Array.from(token);
      for (let index = 0; index < chars.length; index += 1) {
        tokens.push(chars[index]!);
        if (index + 1 < chars.length) {
          tokens.push(chars[index]! + chars[index + 1]!);
        }
      }
      continue;
    }
    if (token.length >= 2 || /\p{N}/u.test(token)) {
      tokens.push(token);
    }
  }

  return tokens;
}

function fileTitle(relativePath: string): string {
  const base = path.posix.basename(relativePath);
  const withoutExt = base.replace(/\.[^.]+$/u, '');
  const spaced = withoutExt.replace(/[-_]+/gu, ' ').trim();
  return spaced === '' ? base : spaced;
}

function toPosixPath(value: string): string {
  return value.split(path.sep).join('/');
}

function normalizeNewlines(value: string): string {
  return value.replace(/\r\n?/gu, '\n');
}

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/gu, ' ').trim();
}

/**
 * Splits a section into chunks of at most `maxChars`, repeating up to `overlapChars` of trailing
 * context at the start of the next chunk so sentences cut by a boundary stay retrievable.
 */
export function splitIntoChunks(
  content: string,
  maxChars: number = DEFAULT_MAX_CHUNK_CHARS,
  overlapChars: number = DEFAULT_OVERLAP_CHARS,
): string[] {
  const normalized = normalizeNewlines(content).trim();
  if (normalized === '') return [];

  const paragraphs = normalized
    .split(/\n{2,}/u)
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph.length > 0);

  const chunks: string[] = [];
  let current = '';

  const flush = (): void => {
    const value = current.trim();
    if (value !== '') chunks.push(value);
    current = '';
  };

  const takeOverlap = (text: string, budget: number): string => {
    if (budget <= 0) return '';
    const tail = text.slice(Math.max(0, text.length - budget)).trim();
    if (tail === '') return '';
    const firstSpace = tail.search(/\s/u);
    if (firstSpace > 0 && firstSpace < tail.length - 1) return tail.slice(firstSpace + 1).trim();
    return tail;
  };

  for (const paragraph of paragraphs) {
    if (paragraph.length > maxChars) {
      flush();
      // Long paragraph (e.g. a wall of text): split by sentences, then hard windows.
      const sentences = paragraph.split(/(?<=[.!?。！？；;])\s+/u);
      let currentSentence = '';
      for (const sentence of sentences) {
        if (sentence.length > maxChars) {
          if (currentSentence !== '') {
            chunks.push(currentSentence.trim());
            currentSentence = '';
          }
          // Unicode-safe hard windows: slice by code points so surrogate pairs (emoji, some CJK)
          // are never split across chunks.
          const characters = Array.from(sentence);
          let offset = 0;
          while (offset < characters.length) {
            const end = Math.min(characters.length, offset + maxChars);
            chunks.push(characters.slice(offset, end).join('').trim());
            if (end >= characters.length) break;
            offset = Math.max(offset + 1, end - Math.min(overlapChars, maxChars - 1));
          }
          continue;
        }
        if (currentSentence !== '' && currentSentence.length + sentence.length + 1 > maxChars) {
          chunks.push(currentSentence.trim());
          const overlap = takeOverlap(currentSentence, Math.min(overlapChars, Math.max(0, maxChars - sentence.length - 1)));
          currentSentence = overlap === '' ? sentence : `${overlap} ${sentence}`;
        } else {
          currentSentence = currentSentence === '' ? sentence : `${currentSentence} ${sentence}`;
        }
      }
      if (currentSentence.trim() !== '') {
        chunks.push(currentSentence.trim());
      }
      continue;
    }

    if (current !== '' && current.length + paragraph.length + 2 > maxChars) {
      const previous = current;
      flush();
      const overlapBudget = Math.min(overlapChars, Math.max(0, maxChars - paragraph.length - 2));
      const overlap = takeOverlap(previous, overlapBudget);
      current = overlap === '' ? paragraph : `${overlap}\n\n${paragraph}`;
    } else {
      current = current === '' ? paragraph : `${current}\n\n${paragraph}`;
    }
  }

  flush();
  return chunks;
}

function extractJsonEntries(data: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(data)) {
    return data.map((item) => (typeof item === 'string' ? { content: item } : (item as Record<string, unknown>)));
  }
  if (data !== null && typeof data === 'object') {
    const record = data as Record<string, unknown>;
    if (Array.isArray(record.entries)) return extractJsonEntries(record.entries);
    if (Array.isArray(record.items)) return extractJsonEntries(record.items);
    if (typeof record.content === 'string' || typeof record.text === 'string' || typeof record.answer === 'string') {
      return [record];
    }
    const mapped = Object.entries(record)
      .filter(([, value]) => typeof value === 'string' || (value !== null && typeof value === 'object'))
      .map(([key, value]) =>
        typeof value === 'string' ? { title: key, content: value } : { title: key, ...(value as Record<string, unknown>) },
      );
    if (mapped.length > 0) return mapped;
  }
  throw new Error('unsupported JSON knowledge shape: expected an array, an "entries"/"items" array or an object map');
}

/**
 * Loads knowledge files and serves BM25-ranked citations.
 *
 * A build never mutates the active index: `hotReload()` constructs the complete index first and
 * swaps the reference only when every readable file has been processed.
 */
export class KnowledgeBase {
  private readonly rootDir: string;
  private readonly maxChunkChars: number;
  private readonly overlapChars: number;
  private readonly topK: number;
  private readonly extensions: readonly string[];
  private readonly headingWeight: number;
  private readonly titleWeight: number;

  private active: KnowledgeIndex | null = null;
  private buildQueue: Promise<void> = Promise.resolve();
  private initialLoad: Promise<KnowledgeStats> | null = null;

  constructor(options: KnowledgeBaseOptions) {
    if (!options || typeof options.rootDir !== 'string' || options.rootDir.trim() === '') {
      throw new TypeError('KnowledgeBase requires a non-empty rootDir.');
    }
    this.rootDir = path.resolve(options.rootDir);
    this.maxChunkChars = options.maxChunkChars ?? DEFAULT_MAX_CHUNK_CHARS;
    this.overlapChars = options.overlapChars ?? DEFAULT_OVERLAP_CHARS;
    this.topK = options.topK ?? DEFAULT_TOP_K;
    this.extensions = (options.extensions ?? DEFAULT_EXTENSIONS).map((ext) => ext.toLowerCase());
    this.headingWeight = options.headingWeight ?? 2;
    this.titleWeight = options.titleWeight ?? 1.5;

    if (!Number.isInteger(this.maxChunkChars) || this.maxChunkChars < 80) {
      throw new TypeError('KnowledgeBase.maxChunkChars must be an integer >= 80.');
    }
    if (!Number.isInteger(this.overlapChars) || this.overlapChars < 0 || this.overlapChars >= this.maxChunkChars) {
      throw new TypeError('KnowledgeBase.overlapChars must be a non-negative integer < maxChunkChars.');
    }
    if (!Number.isInteger(this.topK) || this.topK < 1) {
      throw new TypeError('KnowledgeBase.topK must be a positive integer.');
    }
  }

  get isLoaded(): boolean {
    return this.active !== null;
  }

  /** Initial load. Subsequent calls return the cached stats without rebuilding. */
  async load(): Promise<KnowledgeStats> {
    if (this.active) return this.active.stats;
    if (this.initialLoad) return this.initialLoad;
    const promise = this.enqueueBuild().finally(() => {
      this.initialLoad = null;
    });
    this.initialLoad = promise;
    return promise;
  }

  /** Rebuilds the index off to the side, then swaps it in atomically. */
  async hotReload(): Promise<KnowledgeStats> {
    return this.enqueueBuild();
  }

  getStats(): KnowledgeStats | null {
    return this.active?.stats ?? null;
  }

  getChunk(chunkId: string): KnowledgeChunk | null {
    if (!this.active) return null;
    return this.active.chunks.find((chunk) => chunk.id === chunkId) ?? null;
  }

  /** Snapshot of the active chunks (for the Studio knowledge inspector). */
  getChunks(): readonly KnowledgeChunk[] {
    return this.active ? [...this.active.chunks] : [];
  }

  /**
   * BM25 search over the active index. Requires `await load()` first; throws otherwise so a
   * misconfigured server fails loudly instead of silently returning "no knowledge".
   */
  search(query: string, options: KnowledgeSearchOptions = {}): KnowledgeCitation[] {
    const index = this.active;
    if (!index) {
      throw new Error('KnowledgeBase.search() called before load(); await load() or hotReload() first.');
    }
    if (typeof query !== 'string') {
      throw new TypeError('KnowledgeBase.search() expects a string query.');
    }
    const trimmed = query.trim();
    if (trimmed === '') return [];

    const topK = options.topK ?? this.topK;
    if (!Number.isInteger(topK) || topK < 1) {
      throw new TypeError('KnowledgeBase.search() topK must be a positive integer.');
    }

    const terms = [...new Set(tokenize(trimmed))];
    if (terms.length === 0) return [];

    const scores = new Map<number, number>();

    for (const term of terms) {
      const posting = index.postings.get(term);
      if (!posting) continue;
      const documentCount = index.chunks.length;
      const documentFrequency = posting.size;
      const idf = Math.log(1 + (documentCount - documentFrequency + 0.5) / (documentFrequency + 0.5));

      for (const [chunkIdx, termFrequency] of posting) {
        const docLength = index.docLengths[chunkIdx] ?? 0;
        const denominator = termFrequency + BM25_K1 * (1 - BM25_B + (BM25_B * docLength) / index.avgDocLength);
        const contribution = (idf * (termFrequency * (BM25_K1 + 1))) / denominator;
        scores.set(chunkIdx, (scores.get(chunkIdx) ?? 0) + contribution);
      }
    }

    if (scores.size === 0) return [];

    // Exact phrase bonus keeps "volume discount" above documents that merely share both words.
    const phrase = collapseWhitespace(trimmed.toLowerCase());
    if (phrase.length >= 4) {
      for (const [chunkIdx, score] of scores) {
        const content = index.chunks[chunkIdx]?.content.toLowerCase() ?? '';
        if (content.includes(phrase)) scores.set(chunkIdx, score + 1.5);
      }
    }

    if (options.langHint) {
      const hint = options.langHint.slice(0, 2).toLowerCase();
      for (const [chunkIdx, score] of scores) {
        if (index.chunks[chunkIdx]?.langHint?.slice(0, 2).toLowerCase() === hint) {
          scores.set(chunkIdx, score * 1.05);
        }
      }
    }

    const minScore = options.minScore ?? 0;
    const rawQueryWords = trimmed.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

    return [...scores.entries()]
      .filter(([, score]) => score > minScore)
      .sort((a, b) => b[1] - a[1] || a[0] - b[0])
      .slice(0, topK)
      .map(([chunkIdx, score]) => {
        const chunk = index.chunks[chunkIdx]!;
        return {
          chunkId: chunk.id,
          source: chunk.source,
          heading: chunk.heading,
          excerpt: buildExcerpt(chunk.content, rawQueryWords),
          score: Math.round(score * 1e6) / 1e6,
        };
      });
  }

  private enqueueBuild(): Promise<KnowledgeStats> {
    const run = this.buildQueue.then(async () => {
      const index = await this.buildIndex();
      this.active = index;
      return index.stats;
    });
    this.buildQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async collectFiles(): Promise<{ files: string[]; skipped: KnowledgeSourceWarning[] }> {
    const skipped: KnowledgeSourceWarning[] = [];
    let rootStat: Stats;
    try {
      rootStat = await stat(this.rootDir);
    } catch (error) {
      if (isNotFound(error)) return { files: [], skipped };
      throw error;
    }

    if (rootStat.isFile()) {
      const ext = path.extname(this.rootDir).toLowerCase();
      return this.extensions.includes(ext) ? { files: [this.rootDir], skipped } : { files: [], skipped };
    }
    if (!rootStat.isDirectory()) return { files: [], skipped };

    const files: string[] = [];

    const walk = async (directory: string): Promise<void> => {
      let entries: Dirent[];
      try {
        entries = await readdir(directory, { withFileTypes: true });
      } catch (error) {
        skipped.push({
          source: toPosixPath(path.relative(this.rootDir, directory)) || '.',
          reason: error instanceof Error ? error.message : String(error),
        });
        return;
      }

      entries.sort((a, b) => a.name.localeCompare(b.name));

      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        const fullPath = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'build') continue;
          await walk(fullPath);
          continue;
        }
        if (!entry.isFile()) continue; // symlinks and sockets are ignored to avoid cycles
        const ext = path.extname(entry.name).toLowerCase();
        if (this.extensions.includes(ext)) files.push(fullPath);
      }
    };

    await walk(this.rootDir);
    files.sort((a, b) => a.localeCompare(b));
    return { files, skipped };
  }

  private async buildIndex(): Promise<KnowledgeIndex> {
    const { files, skipped } = await this.collectFiles();
    const chunks: KnowledgeChunk[] = [];
    const byExtension: Record<string, number> = {};

    for (const file of files) {
      const relative = toPosixPath(path.relative(this.rootDir, file)) || path.posix.basename(file);
      const extension = path.extname(file).toLowerCase();
      byExtension[extension] = (byExtension[extension] ?? 0) + 1;

      let raw: string;
      try {
        raw = await readFile(file, 'utf8');
      } catch (error) {
        skipped.push({ source: relative, reason: error instanceof Error ? error.message : String(error) });
        continue;
      }
      if (raw.trim() === '') {
        skipped.push({ source: relative, reason: 'file is empty' });
        continue;
      }

      let parsed: ParsedChunk[];
      try {
        parsed = this.parseFile(relative, raw, extension);
      } catch (error) {
        skipped.push({
          source: relative,
          reason: error instanceof Error ? error.message : String(error),
        });
        continue;
      }

      for (const [index, part] of parsed.entries()) {
        chunks.push({
          id: `${relative}#${index}`,
          source: relative,
          title: part.title,
          heading: part.heading,
          content: part.content,
          ...(part.langHint ? { langHint: part.langHint } : {}),
          tokens: tokenize(`${part.heading} ${part.content}`),
        });
      }
    }

    const postings = new Map<string, Map<number, number>>();
    const docLengths: number[] = new Array(chunks.length).fill(0);

    for (const [chunkIdx, chunk] of chunks.entries()) {
      const termFrequency = new Map<string, number>();
      const addTokens = (tokens: string[], weight: number): void => {
        for (const token of tokens) {
          termFrequency.set(token, (termFrequency.get(token) ?? 0) + weight);
        }
      };

      addTokens(tokenize(chunk.content), 1);
      addTokens(tokenize(chunk.heading), this.headingWeight);
      addTokens(tokenize(chunk.title), this.titleWeight);

      let docLength = 0;
      for (const [term, frequency] of termFrequency) {
        docLength += frequency;
        const posting = postings.get(term) ?? new Map<number, number>();
        posting.set(chunkIdx, frequency);
        postings.set(term, posting);
      }
      docLengths[chunkIdx] = docLength;
    }

    const totalLength = docLengths.reduce((sum, length) => sum + length, 0);

    return {
      chunks,
      postings,
      docLengths,
      avgDocLength: chunks.length === 0 ? 1 : Math.max(1, totalLength / chunks.length),
      stats: {
        rootDir: this.rootDir,
        files: files.length,
        chunks: chunks.length,
        totalChars: chunks.reduce((sum, chunk) => sum + chunk.content.length, 0),
        byExtension,
        skipped,
        loadedAt: new Date().toISOString(),
      },
    };
  }

  private parseFile(relative: string, raw: string, extension: string): ParsedChunk[] {
    switch (extension) {
      case '.md':
      case '.markdown':
        return this.parseMarkdown(relative, raw);
      case '.txt':
        return this.parseText(relative, raw);
      case '.json':
        return this.parseJson(relative, raw);
      default:
        return [];
    }
  }

  private parseMarkdown(relative: string, raw: string): ParsedChunk[] {
    const lines = normalizeNewlines(raw).split('\n');
    const fallbackTitle = fileTitle(relative);
    const sections: Array<{ heading: string; content: string }> = [];
    const stack: Array<{ level: number; text: string }> = [];
    let buffer: string[] = [];
    let fence: string | null = null;
    let title = fallbackTitle;
    let sawH1 = false;
    let sawHeading = false;

    const currentHeading = (): string => stack.map((item) => item.text).join(' > ') || fallbackTitle;

    const flush = (): void => {
      const content = buffer.join('\n').trim();
      if (content !== '') sections.push({ heading: currentHeading(), content });
      buffer = [];
    };

    for (const line of lines) {
      const fenceMatch = /^\s*(```+|~~~+)/u.exec(line);
      if (fenceMatch) {
        const marker = fenceMatch[1]![0]!;
        if (fence === null) {
          fence = marker;
        } else if (fence === marker) {
          fence = null;
        }
        buffer.push(line);
        continue;
      }

      if (fence === null) {
        const headingMatch = /^(#{1,6})\s+(.+?)\s*#*\s*$/u.exec(line);
        if (headingMatch) {
          flush();
          sawHeading = true;
          const level = headingMatch[1]!.length;
          const text = headingMatch[2]!.trim();
          if (!sawH1 && level === 1) {
            title = text;
            sawH1 = true;
          }
          while (stack.length > 0 && stack[stack.length - 1]!.level >= level) stack.pop();
          stack.push({ level, text });
          continue;
        }
      }

      buffer.push(line);
    }
    flush();

    if (sections.length === 0) {
      if (sawHeading) return [];
      const content = normalizeNewlines(raw).trim();
      return content === '' ? [] : [{ title, heading: title, content }];
    }

    const result: ParsedChunk[] = [];
    for (const section of sections) {
      for (const content of splitIntoChunks(section.content, this.maxChunkChars, this.overlapChars)) {
        result.push({ title, heading: section.heading, content });
      }
    }
    return result;
  }

  private parseText(relative: string, raw: string): ParsedChunk[] {
    const title = fileTitle(relative);
    return splitIntoChunks(normalizeNewlines(raw), this.maxChunkChars, this.overlapChars).map((content) => ({
      title,
      heading: title,
      content,
    }));
  }

  private parseJson(relative: string, raw: string): ParsedChunk[] {
    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch (error) {
      throw new Error(`invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
    }

    const entries = extractJsonEntries(data);
    const result: ParsedChunk[] = [];
    const fallbackTitle = fileTitle(relative);

    for (const [index, entry] of entries.entries()) {
      const contentCandidates = [entry.content, entry.text, entry.answer, entry.body];
      const rawContent = contentCandidates.find((value) => typeof value === 'string' && value.trim() !== '');
      if (typeof rawContent !== 'string') {
        throw new Error(`JSON entry #${index + 1} has no string "content"/"text"/"answer"`);
      }
      const titleCandidates = [entry.title, entry.heading, entry.question, entry.name];
      const rawTitle = titleCandidates.find((value) => typeof value === 'string' && value.trim() !== '');
      const title = typeof rawTitle === 'string' ? rawTitle.trim() : `${fallbackTitle} #${index + 1}`;
      const rawLang = entry.lang ?? entry.language;
      const langHint = typeof rawLang === 'string' && rawLang.trim() !== '' ? rawLang.trim() : undefined;

      for (const content of splitIntoChunks(rawContent, this.maxChunkChars, this.overlapChars)) {
        result.push({ title, heading: title, content, ...(langHint ? { langHint } : {}) });
      }
    }

    return result;
  }
}

function buildExcerpt(content: string, queryWords: readonly string[]): string {
  const flattened = collapseWhitespace(content);
  if (flattened.length <= EXCERPT_MAX_CHARS) return flattened;

  const lowered = flattened.toLowerCase();
  let matchIndex = -1;
  for (const word of queryWords) {
    if (word.length < 2) continue;
    const index = lowered.indexOf(word);
    if (index >= 0 && (matchIndex < 0 || index < matchIndex)) matchIndex = index;
  }

  const start = matchIndex <= 0 ? 0 : Math.max(0, matchIndex - Math.floor(EXCERPT_MAX_CHARS * 0.3));
  const end = Math.min(flattened.length, start + EXCERPT_MAX_CHARS);
  let excerpt = flattened.slice(start, end).trim();
  if (start > 0) excerpt = `…${excerpt}`;
  if (end < flattened.length) excerpt = `${excerpt}…`;
  return excerpt;
}

function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code?: unknown }).code === 'ENOENT';
}
