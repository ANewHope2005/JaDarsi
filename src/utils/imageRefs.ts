import { ArticleSection } from '../types/study';

export interface ParsedImageRef {
  src: string;
  alt: string;
  title?: string;
  widthHint?: number;
}

export interface ReferencedImageInfo {
  normalizedKey: string;
  displayName: string;
  rawSrc: string;
}

const IMAGE_EXTENSION_REGEX = /\.(png|jpe?g|webp|gif|svg|bmp|avif|ico)$/i;

export function isSupportedImageFile(file: File): boolean {
  if (file.type && file.type.toLowerCase().startsWith('image/')) {
    return true;
  }
  return IMAGE_EXTENSION_REGEX.test(file.name);
}

export function inferMimeTypeFromFilename(filename: string): string {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  if (lower.endsWith('.bmp')) return 'image/bmp';
  if (lower.endsWith('.avif')) return 'image/avif';
  if (lower.endsWith('.ico')) return 'image/x-icon';
  return 'application/octet-stream';
}

export function isExternalImageUrl(rawSrc: string): boolean {
  const clean = rawSrc.trim();
  return /^(https?:\/\/|data:image\/)/i.test(clean);
}

export function getDisplayBasename(rawSrc: string): string {
  let clean = rawSrc.trim();
  if (!clean) return '';

  if (clean.startsWith('<') && clean.endsWith('>')) {
    clean = clean.slice(1, -1).trim();
  }

  const qIdx = clean.indexOf('?');
  if (qIdx !== -1) clean = clean.slice(0, qIdx);
  const hIdx = clean.indexOf('#');
  if (hIdx !== -1) clean = clean.slice(0, hIdx);

  clean = clean.replace(/\\/g, '/');
  const segments = clean.split('/').filter(Boolean);
  const basename = segments.length > 0 ? segments[segments.length - 1] : clean;

  try {
    return decodeURIComponent(basename).trim();
  } catch {
    return basename.trim();
  }
}

export function normalizeImageFilename(rawSrc: string): string {
  return getDisplayBasename(rawSrc).toLowerCase();
}

/**
 * Parses either `![[filename.png|caption|400]]` or `![alt](src "title")` starting at `startIndex`.
 */
export function parseMarkdownImageAt(
  input: string,
  startIndex: number
): (ParsedImageRef & { endIndex: number }) | null {
  if (!input.startsWith('![', startIndex)) return null;

  // 1. Shorthand Wikilink / Obsidian image embed: ![[filename.png]] or ![[./assets/pic.png|caption|400]]
  if (input.startsWith('![[', startIndex)) {
    const lineEnd = input.indexOf('\n', startIndex + 3);
    const closeIdx = input.indexOf(']]', startIndex + 3);
    if (closeIdx === -1 || (lineEnd !== -1 && closeIdx > lineEnd)) {
      return null;
    }

    const inner = input.slice(startIndex + 3, closeIdx);
    const parts = inner.split('|').map((p) => p.trim());
    const src = parts[0] ?? '';
    if (!src) return null;

    let widthHint: number | undefined;
    const altParts: string[] = [];

    for (const part of parts.slice(1)) {
      if (!part) continue;
      const sizeMatch = part.match(/^(\d{2,4})(?:x\d{2,4})?$/i);
      if (sizeMatch) {
        const parsed = parseInt(sizeMatch[1], 10);
        if (parsed >= 60 && parsed <= 1600) {
          widthHint = parsed;
        }
      } else {
        altParts.push(part);
      }
    }

    const alt = altParts.join(' · ').trim();
    return {
      endIndex: closeIdx + 2,
      src,
      alt,
      widthHint,
    };
  }

  // 2. Standard Markdown image: ![alt](src "optional title")
  let i = startIndex + 2;
  let altRaw = '';
  let foundAltEnd = -1;

  while (i < input.length && input[i] !== '\n') {
    if (input[i] === '\\' && i + 1 < input.length) {
      altRaw += input[i + 1];
      i += 2;
      continue;
    }
    if (input[i] === ']') {
      foundAltEnd = i;
      break;
    }
    altRaw += input[i];
    i++;
  }

  if (foundAltEnd === -1 || input[foundAltEnd + 1] !== '(') {
    return null;
  }

  let p = foundAltEnd + 2;
  while (p < input.length && (input[p] === ' ' || input[p] === '\t')) {
    p++;
  }

  let src = '';
  if (input[p] === '<') {
    const gtIdx = input.indexOf('>', p + 1);
    const nlIdx = input.indexOf('\n', p + 1);
    if (gtIdx === -1 || (nlIdx !== -1 && gtIdx > nlIdx)) {
      return null;
    }
    src = input.slice(p + 1, gtIdx).trim();
    p = gtIdx + 1;
  } else {
    const srcStart = p;
    let parenDepth = 0;
    while (p < input.length && input[p] !== '\n') {
      const ch = input[p];
      if (ch === '\\' && p + 1 < input.length) {
        p += 2;
        continue;
      }
      if (ch === '(') {
        parenDepth++;
        p++;
        continue;
      }
      if (ch === ')') {
        if (parenDepth === 0) break;
        parenDepth--;
        p++;
        continue;
      }
      if (parenDepth === 0 && (ch === ' ' || ch === '\t')) {
        break;
      }
      p++;
    }
    src = input.slice(srcStart, p).trim();
  }

  if (!src) return null;

  while (p < input.length && (input[p] === ' ' || input[p] === '\t')) {
    p++;
  }

  let title: string | undefined;
  if (input[p] === '"' || input[p] === "'") {
    const quote = input[p];
    p++;
    const titleStart = p;
    while (p < input.length && input[p] !== '\n' && input[p] !== quote) {
      if (input[p] === '\\' && p + 1 < input.length) {
        p += 2;
        continue;
      }
      p++;
    }
    if (input[p] !== quote) return null;
    title = input.slice(titleStart, p).trim();
    p++;
    while (p < input.length && (input[p] === ' ' || input[p] === '\t')) {
      p++;
    }
  }

  if (input[p] !== ')') {
    return null;
  }

  return {
    endIndex: p + 1,
    src,
    alt: altRaw.trim(),
    title: title || undefined,
  };
}

export function parseStandaloneImageLine(line: string): ParsedImageRef | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('![')) return null;
  const parsed = parseMarkdownImageAt(trimmed, 0);
  if (!parsed || parsed.endIndex !== trimmed.length) return null;
  return {
    src: parsed.src,
    alt: parsed.alt,
    title: parsed.title,
    widthHint: parsed.widthHint,
  };
}

/**
 * Extracts all unique local image references from a lesson's Markdown sections,
 * skipping fenced code blocks, inline code spans, and display math blocks.
 */
export function extractReferencedImagesFromSections(
  sections: ArticleSection[]
): ReferencedImageInfo[] {
  const seen = new Map<string, ReferencedImageInfo>();

  for (const section of sections) {
    const md = section.markdownBody;
    if (!md) continue;

    const lines = md.replace(/\r\n/g, '\n').split('\n');
    let i = 0;
    while (i < lines.length) {
      const trimmed = lines[i].trim();

      if (trimmed.startsWith('```')) {
        i++;
        while (i < lines.length && !lines[i].trim().startsWith('```')) {
          i++;
        }
        i++;
        continue;
      }

      if (trimmed.startsWith('$$') || trimmed.startsWith('\\[')) {
        const closing = trimmed.startsWith('$$') ? '$$' : '\\]';
        if (!(trimmed.length > 4 && trimmed.endsWith(closing))) {
          i++;
          while (i < lines.length && !lines[i].trim().endsWith(closing)) {
            i++;
          }
        }
        i++;
        continue;
      }

      const line = lines[i];
      let pos = 0;
      while (pos < line.length) {
        if (line[pos] === '`') {
          const endTick = line.indexOf('`', pos + 1);
          if (endTick !== -1) {
            pos = endTick + 1;
            continue;
          }
        }
        if (line[pos] === '\\' && pos + 1 < line.length) {
          pos += 2;
          continue;
        }
        if (line.startsWith('![', pos)) {
          const parsed = parseMarkdownImageAt(line, pos);
          if (parsed) {
            if (!isExternalImageUrl(parsed.src)) {
              const normalizedKey = normalizeImageFilename(parsed.src);
              if (normalizedKey && !seen.has(normalizedKey)) {
                seen.set(normalizedKey, {
                  normalizedKey,
                  displayName: getDisplayBasename(parsed.src) || parsed.src,
                  rawSrc: parsed.src,
                });
              }
            }
            pos = parsed.endIndex;
            continue;
          }
        }
        pos++;
      }

      i++;
    }
  }

  return Array.from(seen.values());
}

export function formatBytesCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
