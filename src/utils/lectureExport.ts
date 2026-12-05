import {
  AlignmentType,
  BorderStyle,
  Document as DocxDocument,
  HeadingLevel,
  ImageRun,
  LevelFormat,
  Packer,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
} from 'docx';
import katexCssRaw from 'katex/dist/katex.min.css?inline';
import { ArticleSection, Lesson } from '../types/study';
import {
  getDisplayBasename,
  isExternalImageUrl,
  normalizeImageFilename,
  parseStandaloneImageLine,
} from './imageRefs';
import { getSessionImages, SessionImageRecord } from './imageStore';
import {
  formatSectionHeading,
  InlineAstNode,
  isTableSeparator,
  parseInlineAst,
  persianDigitsToAscii,
  plainScientificToLatex,
  renderKatexSafe,
  splitEdgeBalancedInlineMath,
  splitTableRow,
  stripInvisibleBidi,
} from './latexText';

export interface ExportResult {
  fileName?: string;
  warnings: string[];
  missingImages: string[];
}

export function validateLessonForExport(lesson: Lesson | null): Lesson {
  if (!lesson) {
    throw new Error('هیچ جلسه‌ای برای خروجی گرفتن انتخاب نشده است.');
  }
  const hasSummary = Boolean(lesson.summary && lesson.summary.trim().length > 0);
  const hasSectionContent = lesson.sections.some(
    (s) =>
      Boolean(s.title?.trim()) ||
      Boolean(s.markdownBody?.trim()) ||
      s.paragraphs.some((p) => p.trim().length > 0) ||
      Boolean(s.callouts?.length) ||
      Boolean(s.codeBlock) ||
      Boolean(s.table) ||
      Boolean(s.keyPoints?.length)
  );
  if (!hasSummary && !hasSectionContent) {
    throw new Error(
      'این جلسه هنوز محتوای جزوه‌ای برای خروجی گرفتن ندارد. ابتدا متن یا بخش‌هایی به جزوه اضافه کنید.'
    );
  }
  return lesson;
}

function sanitizeDownloadFilename(raw: string, ext: string): string {
  const cleaned = raw
    .trim()
    .replace(/[\\/:*?"<>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 70);
  return `${cleaned || 'lecture-notes'}.${ext}`;
}

/* ============================================================================
 * 1. Isolated Print / PDF Document Export (Hidden Same-Origin Iframe)
 * ==========================================================================*/
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('خواندن تصویر ناموفق بود.'));
      }
    };
    reader.onerror = () => reject(reader.error ?? new Error('خطا در خواندن بایت‌های تصویر.'));
    reader.readAsDataURL(blob);
  });
}

function collectKatexStylesCss(): string {
  // Prefer the full bundled KaTeX stylesheet imported via Vite (?inline)
  let css = typeof katexCssRaw === 'string' ? katexCssRaw : '';

  // Also check live document.styleSheets for resolved font URLs (e.g. dev /node_modules or prod /assets)
  let liveKatexFontBase: string | null = null;
  const liveChunks: string[] = [];
  if (typeof document !== 'undefined') {
    for (const sheet of Array.from(document.styleSheets)) {
      try {
        const rules = sheet.cssRules;
        if (!rules) continue;
        for (const rule of Array.from(rules)) {
          const text = rule.cssText;
          if (!liveKatexFontBase) {
            const fontMatch = text.match(/url\((["']?)([^"')\s]*KaTeX_[^"')\s]+)\1\)/i);
            if (fontMatch && fontMatch[2]) {
              const fullUrl = fontMatch[2];
              const idx = fullUrl.lastIndexOf('KaTeX_');
              if (idx !== -1) {
                liveKatexFontBase = fullUrl.slice(0, idx);
              }
            }
          }
          if (!css && (text.includes('katex') || text.includes('@font-face'))) {
            liveChunks.push(text);
          }
        }
      } catch {
        // Ignore cross-origin stylesheet restrictions
      }
    }
  }

  if (!css) {
    css = liveChunks.join('\n');
  }

  // Rebase relative `url(fonts/KaTeX_...)` so fonts never 404 against `<base href="${origin}/" />`
  if (css && /url\((["']?)fonts\/KaTeX_/i.test(css)) {
    const resolvedBase = liveKatexFontBase || '/node_modules/katex/dist/fonts/';
    css = css.replace(
      /url\((["']?)fonts\/(KaTeX_[^"')\s]+)\1\)/gi,
      (_, q: string, file: string) => `url(${q}${resolvedBase}${file}${q})`
    );
  }

  return css;
}

interface PrintHtmlRenderContext {
  imagesByKey: Map<string, { dataUrl: string; filename: string }>;
  missingImages: Set<string>;
}

function renderInlineImageHtml(
  src: string,
  alt: string,
  title: string | undefined,
  widthHint: number | undefined,
  ctx: PrintHtmlRenderContext
): string {
  const normalizedKey = normalizeImageFilename(src);
  const displayBasename = getDisplayBasename(src) || src.trim();
  const matched = normalizedKey ? ctx.imagesByKey.get(normalizedKey) : undefined;
  const resolvedSrc = matched?.dataUrl ?? (isExternalImageUrl(src) ? src.trim() : null);
  const caption = (alt || title || '').trim();

  if (!resolvedSrc) {
    if (displayBasename) ctx.missingImages.add(displayBasename);
    return `
      <figure class="print-figure print-figure-missing">
        <div class="print-missing-box">
          <strong>تصویر در فایل‌های این جلسه یافت نشد:</strong>
          <span class="ltr-inline mono">${escapeHtml(displayBasename)}</span>
          ${caption ? `<div class="print-caption">${escapeHtml(caption)}</div>` : ''}
        </div>
      </figure>
    `;
  }

  const maxWidthStyle = widthHint ? ` style="max-width: min(100%, ${widthHint}px);"` : '';
  return `
    <figure class="print-figure">
      <img src="${escapeHtml(resolvedSrc)}" alt="${escapeHtml(caption || displayBasename)}"${maxWidthStyle} />
      ${caption ? `<figcaption class="print-caption">${escapeHtml(caption)}</figcaption>` : ''}
    </figure>
  `;
}

const BARE_LATEX_CMD =
  'text|textrm|mathrm|mathbf|mathit|mathsf|times|cdot|div|pm|mp|approx|leq|le|geq|ge|neq|ne|rightarrow|to|leftarrow|leftrightarrow|rightleftharpoons|Rightarrow|frac|dfrac|tfrac|sqrt|alpha|beta|gamma|delta|Delta|Sigma|Omega|Theta|eta|mu|nu|lambda|sigma|pi|rho|tau|phi|psi|omega|prime|ce';
const BARE_LATEX_SUP = "(?:\\^|_)(?:\\{[^{}]*\\}|[A-Za-z0-9\\\\']+)";
const BARE_LATEX_UNIT = `(?:\\\\(?:${BARE_LATEX_CMD})(?![A-Za-z])(?:\\s*(?:\\{[^{}]*\\}|\\[[^\\[\\]]*\\]))*|[A-Za-z0-9()]+${BARE_LATEX_SUP})`;
const BARE_LATEX_FRAGMENT_REGEX = new RegExp(
  `(?:[<>≤≥≈]\\s*)?(?:\\d+(?:[.,]\\d+)?(?:\\s*[-–—]\\s*\\d+(?:[.,]\\d+)?)?\\s*)?${BARE_LATEX_UNIT}(?:[\\s0-9A-Za-z+\\-*/=<>().,]*${BARE_LATEX_UNIT})*(?:\\s*[-+]\\s*[A-Za-z0-9()]+)?\\)?`,
  'g'
);

function renderPlainTextWithBareLatexFallback(rawText: string): string {
  if (!rawText.includes('\\') && !rawText.includes('^{') && !rawText.includes('_{')) {
    return escapeHtml(rawText);
  }
  let out = '';
  let last = 0;
  BARE_LATEX_FRAGMENT_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = BARE_LATEX_FRAGMENT_REGEX.exec(rawText)) !== null) {
    const token = match[0];
    const trimmedToken = token.trim();
    const hasExplicitLatex =
      /\\[A-Za-z]+/.test(trimmedToken) ||
      /[A-Za-z0-9)]\s*(?:\^|_)\{[^{}]+\}/.test(trimmedToken);
    if (!trimmedToken || !hasExplicitLatex) continue;

    const leadingWs = token.slice(0, token.length - token.trimStart().length);
    const trailingWs = token.slice(token.trimEnd().length);
    const balanced = splitEdgeBalancedInlineMath(trimmedToken);
    if (!balanced.inner) continue;

    if (match.index > last) {
      out += escapeHtml(rawText.slice(last, match.index));
    }
    out += escapeHtml(leadingWs + balanced.leadingOutside);
    const tex = plainScientificToLatex(balanced.inner);
    out += `<span class="ltr-inline math-inline">${renderKatexSafe(tex, false, 'html')}</span>`;
    out += escapeHtml(balanced.trailingOutside + trailingWs);
    last = match.index + token.length;
  }

  if (last < rawText.length) {
    out += escapeHtml(rawText.slice(last));
  }
  return out;
}

function renderInlineAstToHtml(
  nodes: InlineAstNode[],
  ctx: PrintHtmlRenderContext
): string {
  return nodes
    .map((node) => {
      switch (node.type) {
        case 'text':
          return renderPlainTextWithBareLatexFallback(node.value);
        case 'strong':
          return `<strong>${renderInlineAstToHtml(node.children, ctx)}</strong>`;
        case 'em':
          return `<em>${renderInlineAstToHtml(node.children, ctx)}</em>`;
        case 'code':
          return `<code dir="ltr" class="inline-code">${escapeHtml(node.value)}</code>`;
        case 'inline-math':
        case 'sci-math': {
          const tex = plainScientificToLatex(node.value);
          return `<span class="ltr-inline math-inline">${renderKatexSafe(tex, false, 'html')}</span>`;
        }
        case 'display-math': {
          const tex = plainScientificToLatex(node.value);
          return `<div class="print-formula-block"><div class="ltr-isolate">${renderKatexSafe(tex, true, 'html')}</div></div>`;
        }
        case 'image':
          return renderInlineImageHtml(node.src, node.alt, node.title, node.widthHint, ctx);
      }
    })
    .join('');
}

function renderRichTextToHtml(
  text: string,
  allowMarkdown: boolean,
  ctx: PrintHtmlRenderContext
): string {
  if (!text) return '';
  return renderInlineAstToHtml(parseInlineAst(text, allowMarkdown), ctx);
}

function renderMarkdownBodyToHtml(
  markdown: string,
  ctx: PrintHtmlRenderContext
): string {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const trimmed = lines[i].trim();
    if (!trimmed) {
      i++;
      continue;
    }

    // Fenced code block
    if (trimmed.startsWith('```')) {
      const lang = trimmed.slice(3).trim();
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i++;
      }
      i++;
      out.push(`
        <div class="print-code-block">
          ${lang ? `<div class="print-code-header"><span class="ltr-inline mono">${escapeHtml(lang)}</span></div>` : ''}
          <pre class="ltr-isolate"><code>${escapeHtml(codeLines.join('\n'))}</code></pre>
        </div>
      `);
      continue;
    }

    // Display LaTeX block $$ ... $$ or \[ ... \]
    if (trimmed.startsWith('$$') || trimmed.startsWith('\\[')) {
      const closing = trimmed.startsWith('$$') ? '$$' : '\\]';
      const openingLen = 2;
      const sameLineCloseIdx = trimmed.indexOf(closing, openingLen);

      if (sameLineCloseIdx !== -1 && sameLineCloseIdx === trimmed.length - openingLen && trimmed.length > 4) {
        const inner = plainScientificToLatex(trimmed.slice(openingLen, -openingLen).trim());
        out.push(
          `<div class="print-formula-block"><div class="ltr-isolate">${renderKatexSafe(inner, true, 'html')}</div></div>`
        );
        i++;
        continue;
      }

      if (sameLineCloseIdx === -1) {
        const mathLines: string[] = [trimmed.slice(openingLen)];
        i++;
        while (i < lines.length && !lines[i].trim().endsWith(closing)) {
          mathLines.push(lines[i]);
          i++;
        }
        if (i < lines.length) {
          const lastLine = lines[i].trim();
          const withoutEnd = lastLine.slice(0, -closing.length);
          if (withoutEnd) mathLines.push(withoutEnd);
          i++;
        }
        const inner = plainScientificToLatex(mathLines.join('\n').trim());
        out.push(
          `<div class="print-formula-block"><div class="ltr-isolate">${renderKatexSafe(inner, true, 'html')}</div></div>`
        );
        continue;
      }
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      out.push('<hr class="print-hr" />');
      i++;
      continue;
    }

    // Subheadings (### or ####)
    const headingMatch = trimmed.match(/^(#{3,6})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const text = headingMatch[2].trim();
      const tag = level === 3 ? 'h3' : 'h4';
      out.push(`<${tag}>${renderRichTextToHtml(text, true, ctx)}</${tag}>`);
      i++;
      continue;
    }

    // GFM Table
    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(lines[i]);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        rows.push(splitTableRow(lines[i]));
        i++;
      }
      out.push(`
        <div class="print-table-wrap">
          <table>
            <thead>
              <tr>${headers.map((h) => `<th>${renderRichTextToHtml(h, true, ctx)}</th>`).join('')}</tr>
            </thead>
            <tbody>
              ${rows
                .map(
                  (r) =>
                    `<tr>${headers.map((_, cIdx) => `<td>${renderRichTextToHtml(r[cIdx] ?? '', true, ctx)}</td>`).join('')}</tr>`
                )
                .join('')}
            </tbody>
          </table>
        </div>
      `);
      continue;
    }

    // Blockquote / Callout (supports nested multi-line math, lists, and paragraphs)
    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i++;
      }
      out.push(`
        <blockquote class="print-callout">
          ${renderMarkdownBodyToHtml(quoteLines.join('\n'), ctx)}
        </blockquote>
      `);
      continue;
    }

    // Unordered list
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*+]\s+/, '').trim());
        i++;
      }
      out.push(
        `<ul class="print-ul">${items.map((item) => `<li>${renderRichTextToHtml(item, true, ctx)}</li>`).join('')}</ul>`
      );
      continue;
    }

    // Ordered list
    if (/^\d+[.)]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+[.)]\s+/, '').trim());
        i++;
      }
      out.push(
        `<ol class="print-ol">${items.map((item) => `<li>${renderRichTextToHtml(item, true, ctx)}</li>`).join('')}</ol>`
      );
      continue;
    }

    // Standalone image
    const standaloneImage = parseStandaloneImageLine(trimmed);
    if (standaloneImage) {
      out.push(
        renderInlineImageHtml(
          standaloneImage.src,
          standaloneImage.alt,
          standaloneImage.title,
          standaloneImage.widthHint,
          ctx
        )
      );
      i++;
      continue;
    }

    // Regular paragraph
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !lines[i].trim().startsWith('```') &&
      !(
        (lines[i].trim().startsWith('$$') && lines[i].trim().indexOf('$$', 2) === -1) ||
        (lines[i].trim().startsWith('$$') &&
          lines[i].trim().indexOf('$$', 2) === lines[i].trim().length - 2 &&
          lines[i].trim().length > 4) ||
        (lines[i].trim().startsWith('\\[') && lines[i].trim().indexOf('\\]', 2) === -1) ||
        (lines[i].trim().startsWith('\\[') &&
          lines[i].trim().indexOf('\\]', 2) === lines[i].trim().length - 2 &&
          lines[i].trim().length > 4)
      ) &&
      !lines[i].trim().startsWith('>') &&
      !/^#{1,6}\s+/.test(lines[i].trim()) &&
      !/^[-*+]\s+/.test(lines[i].trim()) &&
      !/^\d+[.)]\s+/.test(lines[i].trim()) &&
      !/^(-{3,}|\*{3,}|_{3,})$/.test(lines[i].trim()) &&
      !parseStandaloneImageLine(lines[i].trim()) &&
      !(lines[i].includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
    ) {
      paraLines.push(lines[i].trim());
      i++;
    }

    if (paraLines.length > 0) {
      out.push(`<p class="print-p">${renderRichTextToHtml(paraLines.join(' '), true, ctx)}</p>`);
    } else {
      i++;
    }
  }

  return out.join('\n');
}

function renderSectionToHtml(section: ArticleSection, ctx: PrintHtmlRenderContext): string {
  const { displayNumber, cleanTitle } = formatSectionHeading(section.number, section.title);
  const parts: string[] = [];

  parts.push(`
    <h2 class="print-h2">
      ${displayNumber ? `<span class="sec-num mono">${escapeHtml(displayNumber)}</span>` : ''}
      <span>${renderRichTextToHtml(cleanTitle, true, ctx)}</span>
    </h2>
  `);

  if (section.markdownBody) {
    parts.push(renderMarkdownBodyToHtml(section.markdownBody, ctx));
  }

  if (section.paragraphs.length > 0) {
    for (const p of section.paragraphs) {
      if (p.trim()) {
        parts.push(`<p class="print-p">${renderRichTextToHtml(p, true, ctx)}</p>`);
      }
    }
  }

  if (section.callouts && section.callouts.length > 0) {
    for (const c of section.callouts) {
      parts.push(`
        <div class="print-callout">
          <div class="print-callout-title">${escapeHtml(c.title)}</div>
          ${c.content ? `<p class="print-p">${renderRichTextToHtml(c.content, true, ctx)}</p>` : ''}
          ${
            c.formula
              ? `<div class="print-formula-block"><div class="ltr-isolate">${renderKatexSafe(
                  plainScientificToLatex(c.formula),
                  true,
                  'html'
                )}</div></div>`
              : ''
          }
          ${c.formulaCaption ? `<p class="print-caption">${renderRichTextToHtml(c.formulaCaption, true, ctx)}</p>` : ''}
        </div>
      `);
    }
  }

  if (section.table) {
    parts.push(`
      <div class="print-table-wrap">
        ${section.table.caption ? `<div class="print-table-caption">${escapeHtml(section.table.caption)}</div>` : ''}
        <table>
          <thead>
            <tr>${section.table.headers.map((h) => `<th>${renderRichTextToHtml(h, true, ctx)}</th>`).join('')}</tr>
          </thead>
          <tbody>
            ${section.table.rows
              .map(
                (row) =>
                  `<tr>${row
                    .map((cell, cIdx) => {
                      const isLtr = section.table?.ltrColumns?.includes(cIdx);
                      if (isLtr) {
                        const tex = plainScientificToLatex(cell);
                        return `<td class="ltr-cell"><span class="ltr-inline">${renderKatexSafe(tex, false, 'html')}</span></td>`;
                      }
                      return `<td>${renderRichTextToHtml(cell, true, ctx)}</td>`;
                    })
                    .join('')}</tr>`
              )
              .join('')}
          </tbody>
        </table>
      </div>
    `);
  }

  if (section.codeBlock) {
    parts.push(`
      <div class="print-code-block">
        <div class="print-code-header">
          <span>${escapeHtml(section.codeBlock.caption)}</span>
          <span class="ltr-inline mono">${escapeHtml(section.codeBlock.language)}</span>
        </div>
        <pre class="ltr-isolate"><code>${escapeHtml(section.codeBlock.code)}</code></pre>
      </div>
    `);
  }

  if (section.keyPoints && section.keyPoints.length > 0) {
    parts.push(`
      <div class="print-keypoints">
        <div class="print-keypoints-title">جمع‌بندی کلیدی این بخش</div>
        <ul class="print-ul">
          ${section.keyPoints.map((pt) => `<li>${renderRichTextToHtml(pt, true, ctx)}</li>`).join('')}
        </ul>
      </div>
    `);
  }

  return `<section class="print-section">${parts.join('\n')}</section>`;
}

function buildStandalonePrintHtml(
  lesson: Lesson,
  imagesByKey: Map<string, { dataUrl: string; filename: string }>
): { html: string; missingImages: string[] } {
  const ctx: PrintHtmlRenderContext = {
    imagesByKey,
    missingImages: new Set<string>(),
  };

  const sectionsHtml = lesson.sections.map((sec) => renderSectionToHtml(sec, ctx)).join('\n');
  const katexCss = collectKatexStylesCss();
  const originHref = typeof window !== 'undefined' ? window.location.origin : '';
  const rawBaseUrl = import.meta.env.BASE_URL || '/';
  const normalizedBaseUrl = rawBaseUrl.endsWith('/') ? rawBaseUrl : `${rawBaseUrl}/`;
  const fontsBaseUrl = `${normalizedBaseUrl}fonts/`;

  const html = `<!doctype html>
<html lang="fa" dir="rtl">
<head>
  <meta charset="UTF-8" />
  ${originHref ? `<base href="${escapeHtml(originHref)}/" />` : ''}
  <title>${escapeHtml(lesson.title)}</title>
  <style>
    @font-face {
      font-family: 'Vazirmatn';
      src: url('${fontsBaseUrl}Vazirmatn-Persian.woff2') format('woff2');
      font-style: normal;
      font-weight: 300 800;
      font-display: block;
      unicode-range: U+0600-06FF, U+0750-077F, U+08A0-08FF, U+FB50-FDFF, U+FE70-FEFF;
    }
    @font-face {
      font-family: 'Vazirmatn';
      src: url('${fontsBaseUrl}Vazirmatn-Latin.woff2') format('woff2');
      font-style: normal;
      font-weight: 300 800;
      font-display: block;
      unicode-range: U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD;
    }
    @font-face {
      font-family: 'IBM Plex Mono';
      src: url('${fontsBaseUrl}IBMPlexMono-400.woff2') format('woff2');
      font-style: normal;
      font-weight: 400;
      font-display: block;
    }
    @font-face {
      font-family: 'IBM Plex Mono';
      src: url('${fontsBaseUrl}IBMPlexMono-600.woff2') format('woff2');
      font-style: normal;
      font-weight: 600;
      font-display: block;
    }
    ${katexCss}

    @page {
      size: A4;
      margin: 18mm 16mm;
    }

    *, *::before, *::after {
      box-sizing: border-box;
      color: #000000;
      box-shadow: none !important;
      text-shadow: none !important;
    }

    html, body {
      margin: 0;
      padding: 0;
      background: #ffffff !important;
      color: #000000 !important;
      font-family: 'Vazirmatn', system-ui, -apple-system, sans-serif;
      font-size: 11pt;
      line-height: 1.9;
      direction: rtl;
      text-align: right;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }

    .print-doc {
      width: 100%;
      max-width: 100%;
      background: #ffffff;
    }

    .print-header {
      border-bottom: 1.5pt solid #000000;
      padding-bottom: 10pt;
      margin-bottom: 16pt;
    }

    .print-meta {
      font-size: 9pt;
      color: #222222;
      margin-bottom: 6pt;
    }

    h1 {
      font-size: 17pt;
      font-weight: 800;
      line-height: 1.45;
      margin: 0 0 6pt 0;
      break-after: avoid;
      page-break-after: avoid;
    }

    .print-subtitle {
      font-size: 10.5pt;
      margin: 0 0 8pt 0;
    }

    .print-summary {
      margin-top: 8pt;
      padding: 8pt 10pt;
      border: 0.75pt solid #444444;
      border-right: 3pt solid #000000;
      border-radius: 4pt;
      background: #ffffff;
      font-size: 10pt;
      line-height: 1.8;
      break-inside: avoid;
    }

    .print-section {
      margin-top: 16pt;
    }

    h2.print-h2 {
      font-size: 13.5pt;
      font-weight: 700;
      line-height: 1.5;
      margin: 14pt 0 8pt 0;
      padding-bottom: 4pt;
      border-bottom: 0.75pt solid #888888;
      display: flex;
      align-items: baseline;
      gap: 6pt;
      break-after: avoid;
      page-break-after: avoid;
      break-inside: avoid;
    }

    .sec-num {
      font-size: 10.5pt;
      font-weight: 700;
    }

    h3 {
      font-size: 11.8pt;
      font-weight: 700;
      line-height: 1.55;
      margin: 12pt 0 5pt 0;
      break-after: avoid;
      page-break-after: avoid;
      break-inside: avoid;
    }

    h4 {
      font-size: 11pt;
      font-weight: 700;
      line-height: 1.55;
      margin: 10pt 0 4pt 0;
      break-after: avoid;
      page-break-after: avoid;
      break-inside: avoid;
    }

    p.print-p {
      margin: 0 0 7pt 0;
      text-align: justify;
      text-align-last: right;
      orphans: 3;
      widows: 3;
    }

    ul.print-ul, ol.print-ol {
      margin: 5pt 0 8pt 0;
      padding-right: 16pt;
      padding-left: 0;
    }

    li {
      margin-bottom: 4pt;
      line-height: 1.85;
    }

    .ltr-isolate {
      direction: ltr;
      unicode-bidi: isolate;
      text-align: left;
    }

    .ltr-inline {
      direction: ltr;
      unicode-bidi: isolate;
      display: inline-block;
    }

    .mono, code, pre {
      font-family: 'IBM Plex Mono', ui-monospace, SFMono-Regular, Menlo, monospace;
    }

    code.inline-code {
      font-family: 'IBM Plex Mono', ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 9.2pt;
      padding: 0.5pt 4pt;
      background: #f1f5f9 !important;
      color: #000000 !important;
      border: 0.6pt solid #94a3b8;
      border-radius: 3pt;
      direction: ltr;
      unicode-bidi: isolate;
      display: inline-block;
      max-width: 100%;
    }

    .katex {
      direction: ltr;
      unicode-bidi: isolate;
      display: inline-block;
    }

    .katex, .katex * {
      color: #000000 !important;
    }

    .katex-display {
      direction: ltr;
      unicode-bidi: isolate;
      display: block;
      margin: 0 !important;
    }

    .print-formula-block {
      margin: 8pt 0;
      padding: 7pt 10pt;
      border: 0.75pt solid #444444;
      border-radius: 4pt;
      background: #ffffff;
      text-align: center;
      overflow-x: visible;
      break-inside: avoid;
      page-break-inside: avoid;
    }

    .print-callout {
      margin: 8pt 0;
      padding: 8pt 10pt;
      border: 0.75pt solid #555555;
      border-right: 3pt solid #000000;
      border-radius: 4pt;
      background: #ffffff;
      break-inside: avoid;
      page-break-inside: avoid;
    }

    .print-callout-title {
      font-weight: 700;
      font-size: 10.5pt;
      margin-bottom: 4pt;
    }

    .print-code-block {
      margin: 8pt 0;
      border: 0.75pt solid #444444;
      border-radius: 4pt;
      background: #ffffff;
      break-inside: avoid;
      page-break-inside: avoid;
    }

    .print-code-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 4pt 8pt;
      border-bottom: 0.75pt solid #777777;
      font-size: 9pt;
      font-weight: 600;
    }

    .print-code-block pre {
      margin: 0;
      padding: 7pt 9pt;
      font-size: 8.8pt;
      line-height: 1.5;
      white-space: pre-wrap;
      word-break: break-word;
    }

    .print-table-wrap {
      margin: 9pt 0;
    }

    .print-table-caption {
      font-size: 9.5pt;
      font-weight: 700;
      margin-bottom: 4pt;
      break-after: avoid;
    }

    table {
      width: 100%;
      border-collapse: collapse;
      direction: rtl;
      font-size: 9.5pt;
    }

    thead {
      display: table-header-group;
    }

    tbody {
      display: table-row-group;
    }

    th, td {
      border: 0.7pt solid #475569;
      padding: 5pt 7pt;
      text-align: right;
      vertical-align: top;
      background: #ffffff !important;
    }

    th {
      font-weight: 700;
      background: #f8fafc !important;
      border-bottom: 1.25pt solid #000000;
    }

    tr {
      break-inside: avoid;
      page-break-inside: avoid;
    }

    td.ltr-cell {
      direction: ltr;
      text-align: left;
    }

    .print-keypoints {
      margin: 9pt 0;
      padding: 8pt 10pt;
      border: 0.75pt solid #444444;
      border-radius: 4pt;
      break-inside: avoid;
      page-break-inside: avoid;
    }

    .print-keypoints-title {
      font-size: 10pt;
      font-weight: 700;
      margin-bottom: 4pt;
    }

    figure.print-figure {
      margin: 10pt 0;
      padding: 4pt 0;
      text-align: center;
      break-inside: avoid;
      page-break-inside: avoid;
    }

    figure img,
    figure.print-figure img {
      display: block;
      margin: 0 auto;
      max-width: 100%;
      max-height: 110mm;
      width: auto;
      height: auto;
      object-fit: contain;
    }

    .print-caption {
      margin-top: 4pt;
      font-size: 9pt;
      color: #222222;
      text-align: center;
    }

    .print-missing-box {
      padding: 8pt 10pt;
      border: 0.75pt dashed #444444;
      border-radius: 4pt;
      font-size: 9.5pt;
      text-align: center;
    }

    hr.print-hr {
      border: none;
      border-top: 0.75pt solid #777777;
      margin: 12pt 0;
    }
  </style>
</head>
<body>
  <main class="print-doc">
    <header class="print-header">
      <div class="print-meta">
        <span class="ltr-inline mono">${escapeHtml(lesson.code)}</span>
        <span> · </span>
        <span>${escapeHtml(lesson.course)}</span>
        <span> · </span>
        <span>جلسه ${escapeHtml(String(lesson.chapterNumber))}</span>
      </div>
      <h1>${renderRichTextToHtml(lesson.title, true, ctx)}</h1>
      ${lesson.subtitle ? `<p class="print-subtitle">${renderRichTextToHtml(lesson.subtitle, true, ctx)}</p>` : ''}
      ${
        lesson.summary
          ? `<div class="print-summary"><strong>چکیده فصل: </strong>${renderRichTextToHtml(lesson.summary, true, ctx)}</div>`
          : ''
      }
    </header>
    ${sectionsHtml}
  </main>
</body>
</html>`;

  return { html, missingImages: Array.from(ctx.missingImages) };
}

async function waitForPrintDocumentReady(doc: Document): Promise<void> {
  const fontPromise = doc.fonts?.ready ? doc.fonts.ready.catch(() => undefined) : Promise.resolve();
  const images = Array.from(doc.querySelectorAll('img'));

  const imagePromises = images.map(
    (img) =>
      new Promise<void>((resolve) => {
        if (img.complete) {
          if (typeof img.decode === 'function') {
            img.decode().then(() => resolve()).catch(() => resolve());
          } else {
            resolve();
          }
          return;
        }
        const done = () => {
          img.removeEventListener('load', done);
          img.removeEventListener('error', done);
          resolve();
        };
        img.addEventListener('load', done);
        img.addEventListener('error', done);
      })
  );

  await Promise.race([
    Promise.all([fontPromise, ...imagePromises]),
    new Promise<void>((resolve) => window.setTimeout(resolve, 4000)),
  ]);
}

export async function exportLectureToPdf(lessonInput: Lesson | null): Promise<ExportResult> {
  const lesson = validateLessonForExport(lessonInput);
  const warnings: string[] = [];

  let records: SessionImageRecord[] = [];
  try {
    records = await getSessionImages(lesson.id);
  } catch {
    warnings.push('خواندن برخی تصاویر ذخیره‌شده جلسه با خطا مواجه شد.');
  }

  const imagesByKey = new Map<string, { dataUrl: string; filename: string }>();
  for (const rec of records) {
    try {
      const dataUrl = await blobToDataUrl(rec.blob);
      imagesByKey.set(rec.normalizedName, { dataUrl, filename: rec.filename });
    } catch {
      warnings.push(`تبدیل تصویر «${rec.filename}» برای چاپ ناموفق بود.`);
    }
  }

  const { html, missingImages } = buildStandalonePrintHtml(lesson, imagesByKey);

  const iframe = document.createElement('iframe');
  iframe.setAttribute('aria-hidden', 'true');
  iframe.title = `چاپ ${lesson.title}`;
  iframe.className = 'pointer-events-none fixed bottom-0 right-0 h-0 w-0 border-0 opacity-0';
  document.body.appendChild(iframe);

  const cleanup = () => {
    window.setTimeout(() => {
      if (iframe.parentNode) {
        iframe.parentNode.removeChild(iframe);
      }
    }, 300);
  };

  try {
    const iframeDoc = iframe.contentDocument ?? iframe.contentWindow?.document;
    const iframeWin = iframe.contentWindow;
    if (!iframeDoc || !iframeWin) {
      cleanup();
      throw new Error('امکان آماده‌سازی سند چاپ در این مرورگر فراهم نشد.');
    }

    iframeDoc.open();
    iframeDoc.write(html);
    iframeDoc.close();

    await waitForPrintDocumentReady(iframeDoc);

    let cleanedUp = false;
    const onceCleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      iframeWin.removeEventListener('afterprint', onceCleanup);
      cleanup();
    };

    iframeWin.addEventListener('afterprint', onceCleanup);
    window.setTimeout(onceCleanup, 60000);

    iframeWin.focus();
    iframeWin.print();

    return {
      warnings,
      missingImages,
    };
  } catch (err) {
    cleanup();
    throw err instanceof Error ? err : new Error('خطا در آماده‌سازی خروجی چاپ و PDF.');
  }
}

/* ============================================================================
 * 2. Client-Side Word (.docx) Export with RTL, Readable Math & Embedded Images
 * ==========================================================================*/
const DOCX_FONT_PERSIAN = 'Vazirmatn';
const DOCX_FONT_MONO = 'Consolas';

const LATEX_COMMAND_SYMBOLS: Record<string, string> = {
  alpha: 'α',
  beta: 'β',
  gamma: 'γ',
  delta: 'δ',
  epsilon: 'ϵ',
  varepsilon: 'ε',
  zeta: 'ζ',
  eta: 'η',
  theta: 'θ',
  vartheta: 'ϑ',
  iota: 'ι',
  kappa: 'κ',
  lambda: 'λ',
  mu: 'μ',
  nu: 'ν',
  xi: 'ξ',
  pi: 'π',
  varpi: 'ϖ',
  rho: 'ρ',
  varrho: 'ϱ',
  sigma: 'σ',
  varsigma: 'ς',
  tau: 'τ',
  upsilon: 'υ',
  phi: 'ϕ',
  varphi: 'φ',
  chi: 'χ',
  psi: 'ψ',
  omega: 'ω',
  Gamma: 'Γ',
  Delta: 'Δ',
  Theta: 'Θ',
  Lambda: 'Λ',
  Xi: 'Ξ',
  Pi: 'Π',
  Sigma: 'Σ',
  Upsilon: 'Υ',
  Phi: 'Φ',
  Psi: 'Ψ',
  Omega: 'Ω',
  times: '×',
  cdot: '·',
  div: '÷',
  pm: '±',
  mp: '∓',
  ast: '∗',
  star: '⋆',
  circ: '°',
  degree: '°',
  bullet: '•',
  le: '≤',
  leq: '≤',
  ge: '≥',
  geq: '≥',
  ne: '≠',
  neq: '≠',
  approx: '≈',
  cong: '≅',
  equiv: '≡',
  sim: '∼',
  simeq: '≃',
  propto: '∝',
  ll: '≪',
  gg: '≫',
  infty: '∞',
  partial: '∂',
  nabla: '∇',
  sum: '∑',
  prod: '∏',
  int: '∫',
  oint: '∮',
  to: '→',
  rightarrow: '→',
  leftarrow: '←',
  leftrightarrow: '↔',
  longleftarrow: '←',
  longrightarrow: '→',
  longleftrightarrow: '↔',
  rightleftharpoons: '⇌',
  Rightarrow: '⇒',
  Leftarrow: '⇐',
  Leftrightarrow: '⇔',
  implies: '⇒',
  iff: '⇔',
  mapsto: '↦',
  in: '∈',
  notin: '∉',
  ni: '∋',
  subset: '⊂',
  subseteq: '⊆',
  supset: '⊃',
  supseteq: '⊇',
  cup: '∪',
  cap: '∩',
  emptyset: '∅',
  varnothing: '∅',
  forall: '∀',
  exists: '∃',
  neg: '¬',
  land: '∧',
  lor: '∨',
  perp: '⊥',
  parallel: '∥',
  angle: '∠',
  triangle: '△',
  therefore: '∴',
  because: '∵',
  dots: '…',
  ldots: '…',
  cdots: '⋯',
  top: 'ᵀ',
  prime: '′',
  hbar: 'ℏ',
  ell: 'ℓ',
  Re: 'ℜ',
  Im: 'ℑ',
  aleph: 'ℵ',
};

const UNICODE_SUPER_OUT: Record<string, string> = {
  '0': '⁰',
  '1': '¹',
  '2': '²',
  '3': '³',
  '4': '⁴',
  '5': '⁵',
  '6': '⁶',
  '7': '⁷',
  '8': '⁸',
  '9': '⁹',
  '+': '⁺',
  '-': '⁻',
  '=': '⁼',
  '(': '⁽',
  ')': '⁾',
  n: 'ⁿ',
  i: 'ⁱ',
};

const UNICODE_SUB_OUT: Record<string, string> = {
  '0': '₀',
  '1': '₁',
  '2': '₂',
  '3': '₃',
  '4': '₄',
  '5': '₅',
  '6': '₆',
  '7': '₇',
  '8': '₈',
  '9': '₉',
  '+': '₊',
  '-': '₋',
  '=': '₌',
  '(': '₍',
  ')': '₎',
};

function tryMapScriptUnicode(
  text: string,
  table: Record<string, string>
): string | null {
  if (!text) return '';
  let out = '';
  for (const ch of text) {
    if (ch === ' ') continue;
    const mapped = table[ch];
    if (!mapped) return null;
    out += mapped;
  }
  return out;
}

interface MathSegment {
  text: string;
  script?: 'sub' | 'super';
}

function readBalancedGroup(input: string, startIdx: number): { value: string; nextIdx: number } {
  let i = startIdx;
  while (i < input.length && input[i] === ' ') i++;
  if (i >= input.length) return { value: '', nextIdx: i };

  if (input[i] === '{') {
    let depth = 1;
    let j = i + 1;
    while (j < input.length && depth > 0) {
      if (input[j] === '\\' && j + 1 < input.length) {
        j += 2;
        continue;
      }
      if (input[j] === '{') depth++;
      else if (input[j] === '}') depth--;
      j++;
    }
    return {
      value: input.slice(i + 1, depth === 0 ? j - 1 : j),
      nextIdx: j,
    };
  }

  if (input[i] === '\\') {
    const cmdMatch = input.slice(i + 1).match(/^[A-Za-z]+/);
    if (cmdMatch) {
      return {
        value: input.slice(i, i + 1 + cmdMatch[0].length),
        nextIdx: i + 1 + cmdMatch[0].length,
      };
    }
    return {
      value: input.slice(i, i + 2),
      nextIdx: i + 2,
    };
  }

  return {
    value: input[i],
    nextIdx: i + 1,
  };
}

function formatChemicalInline(expr: string): string {
  // Format chemical formulas inside \ce{...} like H2O -> H₂O, SO4^2- -> SO₄²⁻
  return expr
    .replace(/([A-Za-z)\]])(\d+)/g, (_, prefix: string, digits: string) => {
      const sub = tryMapScriptUnicode(digits, UNICODE_SUB_OUT) ?? digits;
      return `${prefix}${sub}`;
    })
    .replace(/\s*->\s*/g, ' → ')
    .replace(/\s*<=>\s*/g, ' ⇌ ')
    .replace(/\s*<->\s*/g, ' ↔ ');
}

function parseLatexToReadableSegments(raw: string): MathSegment[] {
  let expr = persianDigitsToAscii(stripInvisibleBidi(raw)).trim();
  expr = expr
    .replace(/^\$\$([\s\S]*)\$\$$/, '$1')
    .replace(/^\\\[([\s\S]*)\\\]$/, '$1')
    .replace(/^\\\(([\s\S]*)\\\)$/, '$1')
    .replace(/^\$([\s\S]*)\$$/, '$1')
    .trim();

  const normalized = splitEdgeBalancedInlineMath(expr);
  expr = `${normalized.leadingOutside}${normalized.inner}${normalized.trailingOutside}`.trim();
  if (!expr) return [];

  const segments: MathSegment[] = [];
  const pushPlain = (txt: string) => {
    if (!txt) return;
    const prev = segments[segments.length - 1];
    if (prev && !prev.script) {
      prev.text += txt;
    } else {
      segments.push({ text: txt });
    }
  };

  const renderFlat = (inner: string): string =>
    parseLatexToReadableSegments(inner)
      .map((s) => {
        if (s.script === 'super') {
          return tryMapScriptUnicode(s.text, UNICODE_SUPER_OUT) ?? `^(${s.text})`;
        }
        if (s.script === 'sub') {
          return tryMapScriptUnicode(s.text, UNICODE_SUB_OUT) ?? `_${s.text}`;
        }
        return s.text;
      })
      .join('');

  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];

    // Braces grouping
    if (ch === '{' || ch === '}') {
      i++;
      continue;
    }

    // Superscript ^ or Subscript _
    if (ch === '^' || ch === '_') {
      const kind: 'super' | 'sub' = ch === '^' ? 'super' : 'sub';
      const { value, nextIdx } = readBalancedGroup(expr, i + 1);
      const renderedVal = renderFlat(value).trim();
      i = nextIdx;
      if (!renderedVal) continue;

      if (kind === 'super' && (renderedVal === '°' || renderedVal === '\\circ')) {
        pushPlain('°');
        continue;
      }

      const unicodeMapped = tryMapScriptUnicode(
        renderedVal,
        kind === 'super' ? UNICODE_SUPER_OUT : UNICODE_SUB_OUT
      );
      if (unicodeMapped !== null) {
        pushPlain(unicodeMapped);
      } else {
        segments.push({ text: renderedVal, script: kind });
      }
      continue;
    }

    // LaTeX commands \...
    if (ch === '\\') {
      const next = expr[i + 1];
      if (!next) {
        i++;
        continue;
      }
      if (next === '\\') {
        pushPlain(' | ');
        i += 2;
        continue;
      }
      if (next === ',' || next === ';' || next === ':' || next === ' ') {
        pushPlain(' ');
        i += 2;
        continue;
      }
      if (next === '!') {
        i += 2;
        continue;
      }
      if (next === '{' || next === '}' || next === '%' || next === '&' || next === '$' || next === '#') {
        pushPlain(next);
        i += 2;
        continue;
      }

      const cmdMatch = expr.slice(i + 1).match(/^[A-Za-z]+/);
      if (!cmdMatch) {
        pushPlain(next);
        i += 2;
        continue;
      }

      const cmd = cmdMatch[0];
      i += 1 + cmd.length;

      if (cmd === 'left' || cmd === 'right' || cmd === 'big' || cmd === 'Big' || cmd === 'bigg' || cmd === 'Bigg') {
        if (expr[i] === '.') i++;
        continue;
      }
      if (cmd === 'quad') {
        pushPlain('  ');
        continue;
      }
      if (cmd === 'qquad') {
        pushPlain('    ');
        continue;
      }
      if (cmd === 'frac' || cmd === 'dfrac' || cmd === 'tfrac') {
        const num = readBalancedGroup(expr, i);
        const den = readBalancedGroup(expr, num.nextIdx);
        i = den.nextIdx;
        const nStr = renderFlat(num.value).trim();
        const dStr = renderFlat(den.value).trim();
        const needsWrapN = /[+\-\s]/.test(nStr);
        const needsWrapD = /[+\-\s]/.test(dStr);
        pushPlain(`${needsWrapN ? `(${nStr})` : nStr}/${needsWrapD ? `(${dStr})` : dStr}`);
        continue;
      }
      if (cmd === 'sqrt') {
        let rootPrefix = '√';
        if (expr[i] === '[') {
          const closeBracket = expr.indexOf(']', i + 1);
          if (closeBracket !== -1) {
            const deg = renderFlat(expr.slice(i + 1, closeBracket)).trim();
            const supDeg = tryMapScriptUnicode(deg, UNICODE_SUPER_OUT) ?? deg;
            rootPrefix = `${supDeg}√`;
            i = closeBracket + 1;
          }
        }
        const arg = readBalancedGroup(expr, i);
        i = arg.nextIdx;
        const inner = renderFlat(arg.value).trim();
        pushPlain(inner.length <= 2 ? `${rootPrefix}${inner}` : `${rootPrefix}(${inner})`);
        continue;
      }
      if (cmd === 'ce') {
        const arg = readBalancedGroup(expr, i);
        i = arg.nextIdx;
        pushPlain(formatChemicalInline(renderFlat(arg.value)));
        continue;
      }
      if (
        cmd === 'text' ||
        cmd === 'textrm' ||
        cmd === 'mathrm' ||
        cmd === 'mathbf' ||
        cmd === 'mathit' ||
        cmd === 'mathsf' ||
        cmd === 'mathbb' ||
        cmd === 'operatorname'
      ) {
        const arg = readBalancedGroup(expr, i);
        i = arg.nextIdx;
        if (cmd === 'mathbb' && arg.value.trim() === 'R') pushPlain('ℝ');
        else if (cmd === 'mathbb' && arg.value.trim() === 'N') pushPlain('ℕ');
        else if (cmd === 'mathbb' && arg.value.trim() === 'Z') pushPlain('ℤ');
        else if (cmd === 'mathbb' && arg.value.trim() === 'Q') pushPlain('ℚ');
        else if (cmd === 'mathbb' && arg.value.trim() === 'C') pushPlain('ℂ');
        else pushPlain(renderFlat(arg.value));
        continue;
      }
      if (cmd === 'overline' || cmd === 'bar' || cmd === 'hat' || cmd === 'vec') {
        const arg = readBalancedGroup(expr, i);
        i = arg.nextIdx;
        pushPlain(renderFlat(arg.value));
        continue;
      }

      if (cmd in LATEX_COMMAND_SYMBOLS) {
        pushPlain(LATEX_COMMAND_SYMBOLS[cmd]);
        continue;
      }

      // Common math function names (\ln, \log, \sin, \cos, \exp, \lim, \max, \min, etc.)
      pushPlain(cmd);
      continue;
    }

    pushPlain(ch);
    i++;
  }

  return segments;
}

export function latexToReadableUnicode(raw: string): string {
  return parseLatexToReadableSegments(raw)
    .map((s) => s.text)
    .join('')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

interface DocxRunStyle {
  bold?: boolean;
  italics?: boolean;
  sizeHalfPt?: number;
  color?: string;
}

function buildMathTextRuns(rawMath: string, style: DocxRunStyle = {}): TextRun[] {
  const segments = parseLatexToReadableSegments(rawMath);
  const size = style.sizeHalfPt ?? 22;
  return segments.map(
    (seg) =>
      new TextRun({
        text: seg.text,
        bold: style.bold,
        boldComplexScript: style.bold,
        italics: style.italics,
        italicsComplexScript: style.italics,
        size,
        sizeComplexScript: size,
        color: style.color ?? '0F172A',
        font: DOCX_FONT_PERSIAN,
        rightToLeft: false,
        subScript: seg.script === 'sub' ? true : undefined,
        superScript: seg.script === 'super' ? true : undefined,
      })
  );
}

interface DocxImagePayload {
  data: Uint8Array;
  type: 'png' | 'jpg' | 'gif' | 'bmp';
  width: number;
  height: number;
}

function detectDocxNativeImageType(
  mimeType: string,
  filename?: string
): 'png' | 'jpg' | 'gif' | 'bmp' | null {
  const lowerMime = mimeType.toLowerCase();
  const lowerName = (filename ?? '').toLowerCase();
  if (lowerMime.includes('png') || lowerName.endsWith('.png')) return 'png';
  if (lowerMime.includes('jpeg') || lowerMime.includes('jpg') || /\.jpe?g$/i.test(lowerName)) {
    return 'jpg';
  }
  if (lowerMime.includes('gif') || lowerName.endsWith('.gif')) return 'gif';
  if (lowerMime.includes('bmp') || lowerName.endsWith('.bmp')) return 'bmp';
  return null;
}

function fitProportionalSize(
  naturalWidth: number,
  naturalHeight: number,
  maxWidthPx: number,
  maxHeightPx: number
): { width: number; height: number } {
  const w = Math.max(1, naturalWidth || 480);
  const h = Math.max(1, naturalHeight || 320);
  const ratio = Math.min(maxWidthPx / w, maxHeightPx / h, 1);
  return {
    width: Math.max(40, Math.round(w * ratio)),
    height: Math.max(30, Math.round(h * ratio)),
  };
}

async function loadHtmlImageElement(objectUrl: string): Promise<HTMLImageElement> {
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('خطا در خواندن ابعاد تصویر.'));
    img.src = objectUrl;
  });
}

async function blobToDocxImage(
  blob: Blob,
  filename: string | undefined,
  widthHint?: number
): Promise<DocxImagePayload> {
  const maxWidth = widthHint ? Math.min(520, Math.max(120, widthHint)) : 500;
  const maxHeight = 440;
  const objectUrl = URL.createObjectURL(blob);

  try {
    const imgEl = await loadHtmlImageElement(objectUrl);
    const natW = imgEl.naturalWidth || 480;
    const natH = imgEl.naturalHeight || 320;
    const { width, height } = fitProportionalSize(natW, natH, maxWidth, maxHeight);
    const nativeType = detectDocxNativeImageType(blob.type || '', filename);

    if (nativeType) {
      const buffer = await blob.arrayBuffer();
      return {
        data: new Uint8Array(buffer),
        type: nativeType,
        width,
        height,
      };
    }

    // Rasterize WebP / SVG / AVIF to PNG so docx ImageRun embeds cleanly
    const canvas = document.createElement('canvas');
    canvas.width = natW;
    canvas.height = natH;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('مرورگر امکان تبدیل فرمت تصویر را فراهم نکرد.');
    }
    ctx.drawImage(imgEl, 0, 0, natW, natH);

    const pngBlob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((res) => {
        if (res) resolve(res);
        else reject(new Error('تبدیل تصویر به PNG ناموفق بود.'));
      }, 'image/png');
    });

    const buffer = await pngBlob.arrayBuffer();
    return {
      data: new Uint8Array(buffer),
      type: 'png',
      width,
      height,
    };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

interface DocxRenderContext {
  sessionImages: Map<string, SessionImageRecord>;
  warnings: Set<string>;
  missingImages: Set<string>;
}

async function resolveDocxImage(
  src: string,
  widthHint: number | undefined,
  ctx: DocxRenderContext
): Promise<DocxImagePayload | null> {
  const normalizedKey = normalizeImageFilename(src);
  const displayName = getDisplayBasename(src) || src.trim();
  const matched = normalizedKey ? ctx.sessionImages.get(normalizedKey) : undefined;

  if (matched) {
    try {
      return await blobToDocxImage(matched.blob, matched.filename, widthHint);
    } catch {
      ctx.warnings.add(`تصویر «${matched.filename}» قابل درج در فایل Word نبود.`);
      return null;
    }
  }

  if (isExternalImageUrl(src)) {
    try {
      const res = await fetch(src.trim());
      if (!res.ok) throw new Error('HTTP error');
      const blob = await res.blob();
      return await blobToDocxImage(blob, displayName, widthHint);
    } catch {
      ctx.warnings.add(`امکان دریافت تصویر خارجی «${displayName}» برای فایل Word وجود نداشت.`);
      return null;
    }
  }

  if (displayName) {
    ctx.missingImages.add(displayName);
  }
  return null;
}

async function buildDocxImageParagraphs(
  src: string,
  alt: string,
  title: string | undefined,
  widthHint: number | undefined,
  ctx: DocxRenderContext
): Promise<Paragraph[]> {
  const caption = (alt || title || '').trim();
  const displayName = getDisplayBasename(src) || src.trim();
  const imgPayload = await resolveDocxImage(src, widthHint, ctx);

  if (!imgPayload) {
    return [
      new Paragraph({
        bidirectional: true,
        alignment: AlignmentType.CENTER,
        spacing: { before: 140, after: 140 },
        border: {
          top: { style: BorderStyle.DASHED, size: 6, color: '94A3B8' },
          bottom: { style: BorderStyle.DASHED, size: 6, color: '94A3B8' },
          left: { style: BorderStyle.DASHED, size: 6, color: '94A3B8' },
          right: { style: BorderStyle.DASHED, size: 6, color: '94A3B8' },
        },
        children: [
          new TextRun({
            text: `[تصویر یافت نشد: ${displayName}${caption ? ` — ${caption}` : ''}]`,
            italics: true,
            italicsComplexScript: true,
            size: 20,
            sizeComplexScript: 20,
            color: '64748B',
            font: DOCX_FONT_PERSIAN,
            rightToLeft: true,
          }),
        ],
      }),
    ];
  }

  const out: Paragraph[] = [
    new Paragraph({
      bidirectional: true,
      alignment: AlignmentType.CENTER,
      keepNext: Boolean(caption),
      spacing: { before: 140, after: caption ? 60 : 140 },
      children: [
        new ImageRun({
          data: imgPayload.data,
          type: imgPayload.type,
          transformation: {
            width: imgPayload.width,
            height: imgPayload.height,
          },
        }),
      ],
    }),
  ];

  if (caption) {
    out.push(
      new Paragraph({
        bidirectional: true,
        alignment: AlignmentType.CENTER,
        spacing: { before: 0, after: 140 },
        children: [
          new TextRun({
            text: caption,
            size: 19,
            sizeComplexScript: 19,
            color: '475569',
            font: DOCX_FONT_PERSIAN,
            rightToLeft: true,
          }),
        ],
      })
    );
  }

  return out;
}

function buildInlineRunsFromAst(
  nodes: InlineAstNode[],
  style: DocxRunStyle = {}
): TextRun[] {
  const runs: TextRun[] = [];
  const size = style.sizeHalfPt ?? 22;

  for (const node of nodes) {
    switch (node.type) {
      case 'text':
        if (node.value) {
          runs.push(
            new TextRun({
              text: node.value,
              bold: style.bold,
              boldComplexScript: style.bold,
              italics: style.italics,
              italicsComplexScript: style.italics,
              size,
              sizeComplexScript: size,
              color: style.color ?? '1E293B',
              font: DOCX_FONT_PERSIAN,
              rightToLeft: true,
            })
          );
        }
        break;
      case 'strong':
        runs.push(...buildInlineRunsFromAst(node.children, { ...style, bold: true }));
        break;
      case 'em':
        runs.push(...buildInlineRunsFromAst(node.children, { ...style, italics: true }));
        break;
      case 'code':
        runs.push(
          new TextRun({
            text: ` ${node.value} `,
            size: Math.max(18, size - 2),
            sizeComplexScript: Math.max(18, size - 2),
            color: '0F766E',
            font: DOCX_FONT_MONO,
            rightToLeft: false,
          })
        );
        break;
      case 'inline-math':
      case 'sci-math':
      case 'display-math':
        runs.push(...buildMathTextRuns(node.value, style));
        break;
      case 'image':
        // Inline images are hoisted to block image paragraphs when present in prose
        break;
    }
  }

  return runs;
}

async function buildRichDocxBlocks(
  text: string,
  allowMarkdown: boolean,
  ctx: DocxRenderContext,
  paragraphOpts: {
    style?: DocxRunStyle;
    bulletLevel?: number;
    orderedList?: boolean;
    callout?: boolean;
    spacingAfter?: number;
    alignment?: (typeof AlignmentType)[keyof typeof AlignmentType];
  } = {}
): Promise<Paragraph[]> {
  const blocks: Paragraph[] = [];
  const paragraphChunks = text
    .replace(/\r\n/g, '\n')
    .split(/\n\s*\n+/)
    .map((chunk) => chunk.replace(/\s*\n+\s*/g, ' ').trim())
    .filter(Boolean);

  if (paragraphChunks.length === 0) {
    return blocks;
  }

  const targetAlignment = paragraphOpts.alignment ?? AlignmentType.JUSTIFIED;

  const makeParagraph = (runs: TextRun[]): Paragraph => {
    const calloutDecorations = paragraphOpts.callout
      ? {
          shading: { type: ShadingType.CLEAR, color: 'auto', fill: 'F0FDFA' },
          border: {
            right: { style: BorderStyle.SINGLE, size: 18, color: '0D9488' },
            top: { style: BorderStyle.SINGLE, size: 4, color: 'CCFBF1' },
            bottom: { style: BorderStyle.SINGLE, size: 4, color: 'CCFBF1' },
            left: { style: BorderStyle.SINGLE, size: 4, color: 'CCFBF1' },
          },
        }
      : {};

    if (typeof paragraphOpts.bulletLevel === 'number') {
      return new Paragraph({
        bidirectional: true,
        alignment: targetAlignment,
        numbering: { reference: 'lecture-bullets', level: paragraphOpts.bulletLevel },
        spacing: { before: 40, after: 80, line: 340 },
        ...calloutDecorations,
        children: runs,
      });
    }

    if (paragraphOpts.orderedList) {
      return new Paragraph({
        bidirectional: true,
        alignment: targetAlignment,
        numbering: { reference: 'lecture-numbered', level: 0 },
        spacing: { before: 40, after: 80, line: 340 },
        ...calloutDecorations,
        children: runs,
      });
    }

    if (paragraphOpts.callout) {
      return new Paragraph({
        bidirectional: true,
        alignment: targetAlignment,
        spacing: { before: 60, after: 80, line: 340 },
        ...calloutDecorations,
        indent: { start: 180, end: 180 },
        children: runs,
      });
    }

    return new Paragraph({
      bidirectional: true,
      alignment: targetAlignment,
      spacing: { before: 60, after: paragraphOpts.spacingAfter ?? 140, line: 360 },
      children: runs,
    });
  };

  for (const chunk of paragraphChunks) {
    const ast = parseInlineAst(chunk, allowMarkdown);
    let inlineBuffer: InlineAstNode[] = [];

    const flushInline = () => {
      if (inlineBuffer.length === 0) return;
      const runs = buildInlineRunsFromAst(inlineBuffer, paragraphOpts.style);
      if (runs.length > 0) {
        blocks.push(makeParagraph(runs));
      }
      inlineBuffer = [];
    };

    for (const node of ast) {
      if (node.type === 'image') {
        flushInline();
        const imgParas = await buildDocxImageParagraphs(
          node.src,
          node.alt,
          node.title,
          node.widthHint,
          ctx
        );
        blocks.push(...imgParas);
      } else if (node.type === 'display-math') {
        flushInline();
        blocks.push(
          new Paragraph({
            bidirectional: false,
            alignment: AlignmentType.CENTER,
            keepLines: true,
            spacing: { before: 120, after: 120 },
            shading: { type: ShadingType.CLEAR, color: 'auto', fill: 'F8FAFC' },
            border: {
              top: { style: BorderStyle.SINGLE, size: 4, color: 'CBD5E1' },
              bottom: { style: BorderStyle.SINGLE, size: 4, color: 'CBD5E1' },
              left: { style: BorderStyle.SINGLE, size: 4, color: 'CBD5E1' },
              right: { style: BorderStyle.SINGLE, size: 4, color: 'CBD5E1' },
            },
            children: buildMathTextRuns(node.value, { sizeHalfPt: 24, color: '0F172A' }),
          })
        );
      } else {
        inlineBuffer.push(node);
      }
    }
    flushInline();
  }

  return blocks;
}

function buildDocxFormulaBlock(rawFormula: string): Paragraph {
  return new Paragraph({
    bidirectional: false,
    alignment: AlignmentType.CENTER,
    keepLines: true,
    spacing: { before: 120, after: 120 },
    shading: { type: ShadingType.CLEAR, color: 'auto', fill: 'F8FAFC' },
    border: {
      top: { style: BorderStyle.SINGLE, size: 4, color: 'CBD5E1' },
      bottom: { style: BorderStyle.SINGLE, size: 4, color: 'CBD5E1' },
      left: { style: BorderStyle.SINGLE, size: 4, color: 'CBD5E1' },
      right: { style: BorderStyle.SINGLE, size: 4, color: 'CBD5E1' },
    },
    children: buildMathTextRuns(rawFormula, { sizeHalfPt: 24, color: '0F172A' }),
  });
}

function buildDocxCodeBlock(code: string, caption?: string, language?: string): Paragraph[] {
  const paras: Paragraph[] = [];
  if (caption || language) {
    paras.push(
      new Paragraph({
        bidirectional: true,
        alignment: AlignmentType.RIGHT,
        keepNext: true,
        spacing: { before: 120, after: 40 },
        children: [
          new TextRun({
            text: [caption, language ? `(${language})` : ''].filter(Boolean).join(' '),
            bold: true,
            boldComplexScript: true,
            size: 20,
            sizeComplexScript: 20,
            color: '475569',
            font: DOCX_FONT_PERSIAN,
            rightToLeft: true,
          }),
        ],
      })
    );
  }

  const codeLines = code.replace(/\r\n/g, '\n').split('\n');
  const runs: TextRun[] = [];
  codeLines.forEach((line, idx) => {
    runs.push(
      new TextRun({
        text: line,
        size: 19,
        sizeComplexScript: 19,
        color: '0F172A',
        font: DOCX_FONT_MONO,
        rightToLeft: false,
        break: idx > 0 ? 1 : undefined,
      })
    );
  });

  paras.push(
    new Paragraph({
      bidirectional: false,
      alignment: AlignmentType.LEFT,
      keepLines: true,
      spacing: { before: 40, after: 140, line: 280 },
      shading: { type: ShadingType.CLEAR, color: 'auto', fill: 'F8FAFC' },
      border: {
        top: { style: BorderStyle.SINGLE, size: 4, color: 'CBD5E1' },
        bottom: { style: BorderStyle.SINGLE, size: 4, color: 'CBD5E1' },
        left: { style: BorderStyle.SINGLE, size: 4, color: 'CBD5E1' },
        right: { style: BorderStyle.SINGLE, size: 4, color: 'CBD5E1' },
      },
      children: runs,
    })
  );

  return paras;
}

function buildDocxTable(
  headers: string[],
  rows: string[][],
  ltrColumns?: number[]
): Table {
  const colCount = Math.max(1, headers.length);
  const cellMargins = { top: 90, bottom: 90, left: 120, right: 120 };

  const headerRow = new TableRow({
    tableHeader: true,
    children: headers.map(
      (h) =>
        new TableCell({
          margins: cellMargins,
          shading: { type: ShadingType.CLEAR, color: 'auto', fill: 'F1F5F9' },
          children: [
            new Paragraph({
              bidirectional: true,
              alignment: AlignmentType.RIGHT,
              children: buildInlineRunsFromAst(parseInlineAst(h, true), {
                bold: true,
                sizeHalfPt: 20,
                color: '0F172A',
              }),
            }),
          ],
        })
    ),
  });

  const bodyRows = rows.map(
    (row) =>
      new TableRow({
        cantSplit: true,
        children: Array.from({ length: colCount }, (_, cIdx) => {
          const cellText = row[cIdx] ?? '';
          const isLtr = ltrColumns?.includes(cIdx) ?? false;
          return new TableCell({
            margins: cellMargins,
            children: [
              new Paragraph({
                bidirectional: !isLtr,
                alignment: isLtr ? AlignmentType.LEFT : AlignmentType.RIGHT,
                children: isLtr
                  ? buildMathTextRuns(cellText, { sizeHalfPt: 20, color: '0F172A' })
                  : buildInlineRunsFromAst(parseInlineAst(cellText, true), {
                      sizeHalfPt: 20,
                      color: '1E293B',
                    }),
              }),
            ],
          });
        }),
      })
  );

  return new Table({
    visuallyRightToLeft: true,
    width: { size: 100, type: WidthType.PERCENTAGE },
    borders: {
      top: { style: BorderStyle.SINGLE, size: 6, color: '94A3B8' },
      bottom: { style: BorderStyle.SINGLE, size: 6, color: '94A3B8' },
      left: { style: BorderStyle.SINGLE, size: 6, color: '94A3B8' },
      right: { style: BorderStyle.SINGLE, size: 6, color: '94A3B8' },
      insideHorizontal: { style: BorderStyle.SINGLE, size: 4, color: 'CBD5E1' },
      insideVertical: { style: BorderStyle.SINGLE, size: 4, color: 'CBD5E1' },
    },
    rows: [headerRow, ...bodyRows],
  });
}

function isStandaloneDisplayMathBoundary(trimmed: string): boolean {
  if (trimmed.startsWith('$$')) {
    const closeIdx = trimmed.indexOf('$$', 2);
    return closeIdx === -1 || (closeIdx === trimmed.length - 2 && trimmed.length > 4);
  }
  if (trimmed.startsWith('\\[')) {
    const closeIdx = trimmed.indexOf('\\]', 2);
    return closeIdx === -1 || (closeIdx === trimmed.length - 2 && trimmed.length > 4);
  }
  return false;
}

function isDocxMarkdownBlockBoundary(lines: string[], idx: number): boolean {
  const raw = lines[idx];
  const t = raw.trim();
  if (!t) return true;
  if (t.startsWith('```')) return true;
  if (isStandaloneDisplayMathBoundary(t)) return true;
  if (t.startsWith('>')) return true;
  if (/^#{1,6}\s+/.test(t)) return true;
  if (/^[-*+]\s+/.test(t)) return true;
  if (/^\d+[.)]\s+/.test(t)) return true;
  if (/^(-{3,}|\*{3,}|_{3,})$/.test(t)) return true;
  if (parseStandaloneImageLine(t)) return true;
  if (raw.includes('|') && idx + 1 < lines.length && isTableSeparator(lines[idx + 1])) return true;
  return false;
}

async function renderMarkdownBodyToDocx(
  markdown: string,
  ctx: DocxRenderContext,
  options: { callout?: boolean } = {}
): Promise<(Paragraph | Table)[]> {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const out: (Paragraph | Table)[] = [];
  let i = 0;

  while (i < lines.length) {
    const trimmed = lines[i].trim();
    if (!trimmed) {
      i++;
      continue;
    }

    // Fenced code block
    if (trimmed.startsWith('```')) {
      const lang = trimmed.slice(3).trim();
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i++;
      }
      i++;
      out.push(...buildDocxCodeBlock(codeLines.join('\n'), undefined, lang));
      continue;
    }

    // Display math block $$...$$ or \[...\]
    if (trimmed.startsWith('$$') || trimmed.startsWith('\\[')) {
      const closing = trimmed.startsWith('$$') ? '$$' : '\\]';
      const openingLen = 2;
      const sameLineCloseIdx = trimmed.indexOf(closing, openingLen);

      if (sameLineCloseIdx !== -1 && sameLineCloseIdx === trimmed.length - openingLen && trimmed.length > 4) {
        out.push(buildDocxFormulaBlock(trimmed.slice(openingLen, -openingLen).trim()));
        i++;
        continue;
      }

      if (sameLineCloseIdx === -1) {
        const mathLines: string[] = [trimmed.slice(openingLen)];
        i++;
        while (i < lines.length && !lines[i].trim().endsWith(closing)) {
          mathLines.push(lines[i]);
          i++;
        }
        if (i < lines.length) {
          const lastLine = lines[i].trim();
          const withoutEnd = lastLine.slice(0, -closing.length);
          if (withoutEnd) mathLines.push(withoutEnd);
          i++;
        }
        out.push(buildDocxFormulaBlock(mathLines.join('\n').trim()));
        continue;
      }
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      out.push(
        new Paragraph({
          bidirectional: true,
          spacing: { before: 100, after: 100 },
          border: { bottom: { style: BorderStyle.SINGLE, size: 4, color: 'CBD5E1' } },
          children: [],
        })
      );
      i++;
      continue;
    }

    // Headings (h1–h4+)
    const headingMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const text = headingMatch[2].trim();
      const headingLevel =
        level === 1
          ? HeadingLevel.HEADING_1
          : level === 2
          ? HeadingLevel.HEADING_2
          : level === 3
          ? HeadingLevel.HEADING_3
          : HeadingLevel.HEADING_4;
      const sizeHalfPt = level === 1 ? 32 : level === 2 ? 28 : level === 3 ? 25 : 23;

      out.push(
        new Paragraph({
          bidirectional: true,
          alignment: AlignmentType.RIGHT,
          heading: headingLevel,
          keepNext: true,
          spacing: { before: 180, after: 80 },
          children: buildInlineRunsFromAst(parseInlineAst(text, true), {
            bold: true,
            sizeHalfPt,
            color: '0F172A',
          }),
        })
      );
      i++;
      continue;
    }

    // GFM Table
    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(lines[i]);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        rows.push(splitTableRow(lines[i]));
        i++;
      }
      out.push(buildDocxTable(headers, rows));
      out.push(new Paragraph({ bidirectional: true, spacing: { before: 0, after: 100 }, children: [] }));
      continue;
    }

    // Blockquote / Callout (merges soft-wrapped lines into one justified paragraph; splits only on blank lines or block boundaries)
    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i++;
      }
      if (quoteLines.some((q) => q.trim().length > 0)) {
        out.push(...(await renderMarkdownBodyToDocx(quoteLines.join('\n'), ctx, { callout: true })));
      }
      continue;
    }

    // Unordered list (supports soft-wrapped continuation lines inside a list item)
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        const itemLines = [lines[i].replace(/^\s*[-*+]\s+/, '').trim()];
        i++;
        while (i < lines.length && !isDocxMarkdownBlockBoundary(lines, i)) {
          itemLines.push(lines[i].trim());
          i++;
        }
        items.push(itemLines.join(' '));
      }
      for (const item of items) {
        const blocks = await buildRichDocxBlocks(item, true, ctx, {
          bulletLevel: 0,
          callout: options.callout,
        });
        out.push(...blocks);
      }
      continue;
    }

    // Ordered list (supports soft-wrapped continuation lines inside a list item)
    if (/^\d+[.)]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
        const itemLines = [lines[i].replace(/^\s*\d+[.)]\s+/, '').trim()];
        i++;
        while (i < lines.length && !isDocxMarkdownBlockBoundary(lines, i)) {
          itemLines.push(lines[i].trim());
          i++;
        }
        items.push(itemLines.join(' '));
      }
      for (const item of items) {
        const blocks = await buildRichDocxBlocks(item, true, ctx, {
          orderedList: true,
          callout: options.callout,
        });
        out.push(...blocks);
      }
      continue;
    }

    // Standalone image
    const standaloneImg = parseStandaloneImageLine(trimmed);
    if (standaloneImg) {
      const imgParas = await buildDocxImageParagraphs(
        standaloneImg.src,
        standaloneImg.alt,
        standaloneImg.title,
        standaloneImg.widthHint,
        ctx
      );
      out.push(...imgParas);
      i++;
      continue;
    }

    // Regular paragraph (never split at soft line wraps; only at blank lines or block boundaries)
    const paraLines: string[] = [];
    while (i < lines.length && !isDocxMarkdownBlockBoundary(lines, i)) {
      paraLines.push(lines[i].trim());
      i++;
    }

    if (paraLines.length > 0) {
      const blocks = await buildRichDocxBlocks(paraLines.join(' '), true, ctx, {
        callout: options.callout,
      });
      out.push(...blocks);
    } else {
      i++;
    }
  }

  return out;
}

async function renderSectionToDocx(
  section: ArticleSection,
  ctx: DocxRenderContext
): Promise<(Paragraph | Table)[]> {
  const out: (Paragraph | Table)[] = [];
  const { displayNumber, cleanTitle } = formatSectionHeading(section.number, section.title);

  const headingRuns: TextRun[] = [];
  if (displayNumber) {
    headingRuns.push(
      new TextRun({
        text: `${displayNumber} `,
        bold: true,
        boldComplexScript: true,
        size: 28,
        sizeComplexScript: 28,
        color: '0D9488',
        font: DOCX_FONT_PERSIAN,
        rightToLeft: false,
      })
    );
  }
  headingRuns.push(
    ...buildInlineRunsFromAst(parseInlineAst(cleanTitle, true), {
      bold: true,
      sizeHalfPt: 28,
      color: '0F172A',
    })
  );

  out.push(
    new Paragraph({
      bidirectional: true,
      alignment: AlignmentType.RIGHT,
      heading: HeadingLevel.HEADING_2,
      keepNext: true,
      spacing: { before: 280, after: 120 },
      border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: 'CBD5E1' } },
      children: headingRuns,
    })
  );

  if (section.markdownBody) {
    out.push(...(await renderMarkdownBodyToDocx(section.markdownBody, ctx)));
  }

  for (const para of section.paragraphs) {
    if (!para.trim()) continue;
    out.push(...(await buildRichDocxBlocks(para, true, ctx)));
  }

  if (section.callouts && section.callouts.length > 0) {
    for (const c of section.callouts) {
      out.push(
        new Paragraph({
          bidirectional: true,
          alignment: AlignmentType.RIGHT,
          keepNext: true,
          spacing: { before: 100, after: 40 },
          shading: { type: ShadingType.CLEAR, color: 'auto', fill: 'F0FDFA' },
          border: {
            right: { style: BorderStyle.SINGLE, size: 18, color: '0D9488' },
            top: { style: BorderStyle.SINGLE, size: 4, color: 'CCFBF1' },
            left: { style: BorderStyle.SINGLE, size: 4, color: 'CCFBF1' },
          },
          indent: { start: 180, end: 180 },
          children: [
            new TextRun({
              text: c.title,
              bold: true,
              boldComplexScript: true,
              size: 22,
              sizeComplexScript: 22,
              color: '0F766E',
              font: DOCX_FONT_PERSIAN,
              rightToLeft: true,
            }),
          ],
        })
      );

      if (c.content) {
        out.push(...(await buildRichDocxBlocks(c.content, true, ctx, { callout: true })));
      }
      if (c.formula) {
        out.push(buildDocxFormulaBlock(c.formula));
      }
      if (c.formulaCaption) {
        out.push(
          ...(await buildRichDocxBlocks(c.formulaCaption, true, ctx, {
            callout: true,
            style: { sizeHalfPt: 19, color: '475569' },
          }))
        );
      }
    }
  }

  if (section.table) {
    if (section.table.caption) {
      out.push(
        new Paragraph({
          bidirectional: true,
          alignment: AlignmentType.RIGHT,
          keepNext: true,
          spacing: { before: 100, after: 60 },
          children: [
            new TextRun({
              text: section.table.caption,
              bold: true,
              boldComplexScript: true,
              size: 20,
              sizeComplexScript: 20,
              color: '475569',
              font: DOCX_FONT_PERSIAN,
              rightToLeft: true,
            }),
          ],
        })
      );
    }
    out.push(
      buildDocxTable(section.table.headers, section.table.rows, section.table.ltrColumns)
    );
    out.push(new Paragraph({ bidirectional: true, spacing: { before: 0, after: 100 }, children: [] }));
  }

  if (section.codeBlock) {
    out.push(
      ...buildDocxCodeBlock(
        section.codeBlock.code,
        section.codeBlock.caption,
        section.codeBlock.language
      )
    );
  }

  if (section.keyPoints && section.keyPoints.length > 0) {
    out.push(
      new Paragraph({
        bidirectional: true,
        alignment: AlignmentType.RIGHT,
        keepNext: true,
        spacing: { before: 140, after: 60 },
        children: [
          new TextRun({
            text: 'جمع‌بندی کلیدی این بخش',
            bold: true,
            boldComplexScript: true,
            size: 21,
            sizeComplexScript: 21,
            color: '0F766E',
            font: DOCX_FONT_PERSIAN,
            rightToLeft: true,
          }),
        ],
      })
    );
    for (const pt of section.keyPoints) {
      out.push(...(await buildRichDocxBlocks(pt, true, ctx, { bulletLevel: 0 })));
    }
  }

  return out;
}

export async function exportLectureToDocx(lessonInput: Lesson | null): Promise<ExportResult> {
  const lesson = validateLessonForExport(lessonInput);
  const warnings = new Set<string>();

  let records: SessionImageRecord[] = [];
  try {
    records = await getSessionImages(lesson.id);
  } catch {
    warnings.add('خواندن برخی تصاویر ذخیره‌شده جلسه با خطا مواجه شد.');
  }

  const sessionImages = new Map<string, SessionImageRecord>();
  for (const rec of records) {
    sessionImages.set(rec.normalizedName, rec);
  }

  const ctx: DocxRenderContext = {
    sessionImages,
    warnings,
    missingImages: new Set<string>(),
  };

  const children: (Paragraph | Table)[] = [];

  // Metadata header
  children.push(
    new Paragraph({
      bidirectional: true,
      alignment: AlignmentType.RIGHT,
      spacing: { before: 0, after: 80 },
      children: [
        new TextRun({
          text: `${lesson.code}  ·  ${lesson.course}  ·  جلسه ${lesson.chapterNumber}`,
          size: 19,
          sizeComplexScript: 19,
          color: '0F766E',
          font: DOCX_FONT_PERSIAN,
          rightToLeft: true,
        }),
      ],
    })
  );

  // Document Title
  children.push(
    new Paragraph({
      bidirectional: true,
      alignment: AlignmentType.RIGHT,
      heading: HeadingLevel.HEADING_1,
      keepNext: true,
      spacing: { before: 40, after: 100 },
      children: buildInlineRunsFromAst(parseInlineAst(lesson.title, true), {
        bold: true,
        sizeHalfPt: 34,
        color: '0F172A',
      }),
    })
  );

  if (lesson.subtitle) {
    children.push(
      ...(await buildRichDocxBlocks(lesson.subtitle, true, ctx, {
        style: { sizeHalfPt: 23, color: '475569' },
        spacingAfter: 120,
        alignment: AlignmentType.RIGHT,
      }))
    );
  }

  if (lesson.summary) {
    children.push(
      ...(await buildRichDocxBlocks(`**چکیده فصل:** ${lesson.summary}`, true, ctx, {
        callout: true,
      }))
    );
  }

  children.push(
    new Paragraph({
      bidirectional: true,
      spacing: { before: 60, after: 120 },
      border: { bottom: { style: BorderStyle.SINGLE, size: 10, color: '0F172A' } },
      children: [],
    })
  );

  for (const section of lesson.sections) {
    const secElements = await renderSectionToDocx(section, ctx);
    children.push(...secElements);
  }

  const doc = new DocxDocument({
    creator: 'جادرسی',
    title: lesson.title,
    description: lesson.subtitle || lesson.summary || lesson.course,
    numbering: {
      config: [
        {
          reference: 'lecture-bullets',
          levels: [
            {
              level: 0,
              format: LevelFormat.BULLET,
              text: '•',
              alignment: AlignmentType.RIGHT,
              style: {
                paragraph: {
                  indent: { start: 420, hanging: 240 },
                },
              },
            },
          ],
        },
        {
          reference: 'lecture-numbered',
          levels: [
            {
              level: 0,
              format: LevelFormat.DECIMAL,
              text: '%1.',
              alignment: AlignmentType.RIGHT,
              style: {
                paragraph: {
                  indent: { start: 420, hanging: 240 },
                },
              },
            },
          ],
        },
      ],
    },
    sections: [
      {
        properties: {
          page: {
            margin: {
              top: 1020, // ~18mm
              bottom: 1020,
              left: 907, // ~16mm
              right: 907,
            },
          },
        },
        children,
      },
    ],
  });

  const blob = await Packer.toBlob(doc);
  const fileName = sanitizeDownloadFilename(`${lesson.course}-${lesson.title}`, 'docx');
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);

  return {
    fileName,
    warnings: Array.from(ctx.warnings),
    missingImages: Array.from(ctx.missingImages),
  };
}
