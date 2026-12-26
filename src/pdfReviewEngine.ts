import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export type PdfFitMode = 'fit-width' | 'fit-page' | 'custom';

export interface PdfSearchMatch {
  pageNum: number;
  /** Normalized [0..1] bounding box relative to unscaled page viewport */
  nx: number;
  ny: number;
  nw: number;
  nh: number;
  snippet: string;
}

export interface PdfReviewOptions {
  initialPage?: number;
  initialFitMode?: PdfFitMode;
  initialShowThumbs?: boolean;
  initialSearchQuery?: string;
  /** Called whenever a page finishes rendering so external annotation overlays can mount/re-sync */
  onPageRender?: (info: {
    pageNum: number;
    numPages: number;
    overlayHost: HTMLElement;
    width: number;
    height: number;
  }) => void;
  /** Optional extra buttons injected on right side of toolbar (e.g. annotation mode toggle) */
  toolbarExtraHtml?: string;
  onToolbarReady?: (toolbarEl: HTMLElement) => void;
}

export interface PdfReviewController {
  goToPage: (pageNum: number) => Promise<void>;
  setFitMode: (mode: PdfFitMode, customScale?: number) => Promise<void>;
  zoomIn: () => Promise<void>;
  zoomOut: () => Promise<void>;
  search: (query: string) => Promise<number>;
  focusSearch: () => void;
  nextMatch: () => void;
  prevMatch: () => void;
  toggleThumbs: (open?: boolean) => void;
  getState: () => {
    pageNum: number;
    numPages: number;
    fitMode: PdfFitMode;
    scale: number;
    showThumbs: boolean;
    searchQuery: string;
  };
  destroy: () => void;
}

interface CachedPageTextItem {
  str: string;
  /** Viewport-space normalized rect [0..1] at scale=1 */
  nx: number;
  ny: number;
  nw: number;
  nh: number;
}

interface SharedPdfEntry {
  key: string;
  loadingTask: pdfjsLib.PDFDocumentLoadingTask;
  pdfPromise: Promise<pdfjsLib.PDFDocumentProxy>;
  pdfDoc: pdfjsLib.PDFDocumentProxy | null;
  pageTextCache: Map<number, CachedPageTextItem[]>;
  thumbCache: Map<number, { dataUrl: string; cssW: number; cssH: number }>;
  lastUsed: number;
}

const MAX_SHARED_PDF_DOCS = 6;
const sharedPdfCache = new Map<string, SharedPdfEntry>();

function getPdfCacheKey(source: File | string): string {
  if (typeof source === 'string') return `url:${source}`;
  return `file:${source.name}:${source.size}:${source.lastModified || 0}`;
}

async function getOrCreateSharedPdf(source: File | string): Promise<SharedPdfEntry> {
  const key = getPdfCacheKey(source);
  const existing = sharedPdfCache.get(key);
  if (existing) {
    existing.lastUsed = Date.now();
    // Refresh LRU order
    sharedPdfCache.delete(key);
    sharedPdfCache.set(key, existing);
    return existing;
  }

  let loadingTask: pdfjsLib.PDFDocumentLoadingTask;
  if (typeof source === 'string') {
    loadingTask = pdfjsLib.getDocument({ url: source });
  } else {
    const data = new Uint8Array(await source.arrayBuffer());
    loadingTask = pdfjsLib.getDocument({ data });
  }

  const entry: SharedPdfEntry = {
    key,
    loadingTask,
    pdfPromise: loadingTask.promise,
    pdfDoc: null,
    pageTextCache: new Map(),
    thumbCache: new Map(),
    lastUsed: Date.now(),
  };

  entry.pdfPromise
    .then((doc) => {
      entry.pdfDoc = doc;
    })
    .catch(() => {
      if (sharedPdfCache.get(key) === entry) {
        sharedPdfCache.delete(key);
      }
    });

  sharedPdfCache.set(key, entry);
  while (sharedPdfCache.size > MAX_SHARED_PDF_DOCS) {
    const oldestKey = sharedPdfCache.keys().next().value;
    if (!oldestKey || oldestKey === key) break;
    const oldest = sharedPdfCache.get(oldestKey);
    sharedPdfCache.delete(oldestKey);
    if (oldest) {
      void oldest.loadingTask.destroy().catch(() => {});
    }
  }

  return entry;
}

function escapeHtml(s: string): string {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export async function initInteractivePdfViewer(
  container: HTMLElement,
  source: File | string,
  options: PdfReviewOptions = {}
): Promise<PdfReviewController> {
  let destroyed = false;
  let pdfDoc: pdfjsLib.PDFDocumentProxy | null = null;
  let numPages = 1;
  let currentPage = Math.max(1, options.initialPage || 1);
  let fitMode: PdfFitMode = options.initialFitMode || 'fit-width';
  let currentScale = 1.0;
  let showThumbs = options.initialShowThumbs ?? true;
  let currentRenderTask: pdfjsLib.RenderTask | null = null;

  // Search state (reuses shared text index & thumbnails across preview/fullscreen)
  let searchQuery = String(options.initialSearchQuery || '').trim();
  let matches: PdfSearchMatch[] = [];
  let activeMatchIdx = -1;
  let pageTextCache = new Map<number, CachedPageTextItem[]>();
  let thumbBitmapCache = new Map<number, { dataUrl: string; cssW: number; cssH: number }>();
  const renderedThumbs = new Set<number>();

  const preCachedEntry = sharedPdfCache.get(getPdfCacheKey(source));
  const alreadyLoaded = Boolean(preCachedEntry?.pdfDoc);

  container.innerHTML = `
    <div class="pdf-rev-shell">
      <div class="pdf-rev-toolbar" data-pdf-toolbar>
        <div class="pdf-rev-group">
          <button type="button" class="pdf-rev-btn ${showThumbs ? 'active' : ''}" data-pdf-action="thumbs" title="多页缩略图侧栏">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="7" height="18" rx="1"/><rect x="14" y="3" width="7" height="18" rx="1"/></svg>
            <span>缩略图</span>
          </button>
          <span class="pdf-rev-sep"></span>
          <button type="button" class="pdf-rev-btn pdf-rev-icon" data-pdf-action="prev-page" title="上一页">‹</button>
          <div class="pdf-rev-page-jump">
            <input type="text" inputmode="numeric" class="pdf-rev-page-input" data-pdf-page-input value="1" aria-label="跳转页码" />
            <span class="pdf-rev-page-total" data-pdf-page-total>/ 1</span>
          </div>
          <button type="button" class="pdf-rev-btn pdf-rev-icon" data-pdf-action="next-page" title="下一页">›</button>
        </div>

        <div class="pdf-rev-group">
          <button type="button" class="pdf-rev-btn active" data-pdf-fit="fit-width" title="适应容器宽度">适宽</button>
          <button type="button" class="pdf-rev-btn" data-pdf-fit="fit-page" title="完整适应单页">整页</button>
          <button type="button" class="pdf-rev-btn pdf-rev-icon" data-pdf-action="zoom-out" title="缩小">−</button>
          <span class="pdf-rev-zoom-val" data-pdf-zoom-val>100%</span>
          <button type="button" class="pdf-rev-btn pdf-rev-icon" data-pdf-action="zoom-in" title="放大">+</button>
        </div>

        <div class="pdf-rev-group pdf-rev-search-group">
          <div class="pdf-rev-search-box">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
            <input type="text" class="pdf-rev-search-input" data-pdf-search-input placeholder="全文搜索…" />
            <span class="pdf-rev-search-count" data-pdf-search-count></span>
            <button type="button" class="pdf-rev-search-nav" data-pdf-action="prev-hit" title="上一匹配" disabled>↑</button>
            <button type="button" class="pdf-rev-search-nav" data-pdf-action="next-hit" title="下一匹配" disabled>↓</button>
          </div>
          ${options.toolbarExtraHtml || ''}
        </div>
      </div>

      <div class="pdf-rev-body">
        <aside class="pdf-rev-thumbs ${showThumbs ? '' : 'collapsed'}" data-pdf-thumbs></aside>
        <div class="pdf-rev-stage" data-pdf-stage>
          <div class="pdf-rev-loading" data-pdf-loading style="${alreadyLoaded ? 'display:none;' : ''}">正在解析 PDF 页面与文本层…</div>
          <div class="pdf-rev-sheet" data-pdf-sheet style="display:none;">
            <canvas class="pdf-rev-canvas" data-pdf-canvas></canvas>
            <div class="pdf-rev-hits" data-pdf-hits></div>
            <div class="pdf-rev-anno-host" data-pdf-anno-host></div>
          </div>
        </div>
      </div>
    </div>
  `;

  const toolbarEl = container.querySelector('[data-pdf-toolbar]') as HTMLElement;
  const thumbsEl = container.querySelector('[data-pdf-thumbs]') as HTMLElement;
  const stageEl = container.querySelector('[data-pdf-stage]') as HTMLElement;
  const loadingEl = container.querySelector('[data-pdf-loading]') as HTMLElement;
  const sheetEl = container.querySelector('[data-pdf-sheet]') as HTMLElement;
  const canvasEl = container.querySelector('[data-pdf-canvas]') as HTMLCanvasElement;
  const hitsEl = container.querySelector('[data-pdf-hits]') as HTMLElement;
  const annoHostEl = container.querySelector('[data-pdf-anno-host]') as HTMLElement;
  const pageInput = container.querySelector('[data-pdf-page-input]') as HTMLInputElement;
  const pageTotalEl = container.querySelector('[data-pdf-page-total]') as HTMLElement;
  const zoomValEl = container.querySelector('[data-pdf-zoom-val]') as HTMLElement;
  const searchInput = container.querySelector('[data-pdf-search-input]') as HTMLInputElement;
  const searchCountEl = container.querySelector('[data-pdf-search-count]') as HTMLElement;
  const prevHitBtn = container.querySelector('[data-pdf-action="prev-hit"]') as HTMLButtonElement;
  const nextHitBtn = container.querySelector('[data-pdf-action="next-hit"]') as HTMLButtonElement;
  const thumbsBtn = container.querySelector('[data-pdf-action="thumbs"]') as HTMLButtonElement;

  options.onToolbarReady?.(toolbarEl);

  const updateFitButtons = () => {
    toolbarEl.querySelectorAll('[data-pdf-fit]').forEach((el) => {
      el.classList.toggle('active', el.getAttribute('data-pdf-fit') === fitMode);
    });
    zoomValEl.textContent = `${Math.round(currentScale * 100)}%`;
  };

  const renderSearchHitsOverlay = () => {
    hitsEl.innerHTML = '';
    if (!matches.length) return;
    const pageHits = matches
      .map((m, idx) => ({ m, idx }))
      .filter((item) => item.m.pageNum === currentPage);

    for (const { m, idx } of pageHits) {
      const div = document.createElement('div');
      div.className = `pdf-rev-hit${idx === activeMatchIdx ? ' active' : ''}`;
      div.style.left = `${(m.nx * 100).toFixed(3)}%`;
      div.style.top = `${(m.ny * 100).toFixed(3)}%`;
      div.style.width = `${Math.max(0.8, m.nw * 100).toFixed(3)}%`;
      div.style.height = `${Math.max(1.1, m.nh * 100).toFixed(3)}%`;
      div.title = m.snippet;
      hitsEl.appendChild(div);
    }
  };

  const updateThumbHighlight = () => {
    const hitPages = new Map<number, number>();
    matches.forEach((m) => hitPages.set(m.pageNum, (hitPages.get(m.pageNum) || 0) + 1));

    thumbsEl.querySelectorAll<HTMLElement>('[data-thumb-page]').forEach((item) => {
      const p = Number(item.getAttribute('data-thumb-page'));
      item.classList.toggle('active', p === currentPage);
      const badge = item.querySelector<HTMLElement>('[data-thumb-hits]');
      if (badge) {
        const cnt = hitPages.get(p) || 0;
        badge.textContent = cnt > 0 ? `${cnt}` : '';
        badge.style.display = cnt > 0 ? 'inline-flex' : 'none';
      }
      if (p === currentPage) {
        item.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      }
    });
  };

  const renderThumbForPage = async (pageNum: number) => {
    if (destroyed || !pdfDoc || renderedThumbs.has(pageNum)) return;
    const thumbCanvas = thumbsEl.querySelector<HTMLCanvasElement>(`[data-thumb-canvas="${pageNum}"]`);
    if (!thumbCanvas) return;
    renderedThumbs.add(pageNum);

    // Instant repaint from shared thumbnail bitmap cache (zero PDF.js re-render on fullscreen!)
    const cachedThumb = thumbBitmapCache.get(pageNum);
    if (cachedThumb) {
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      thumbCanvas.width = Math.max(1, Math.round(cachedThumb.cssW * dpr));
      thumbCanvas.height = Math.max(1, Math.round(cachedThumb.cssH * dpr));
      thumbCanvas.style.width = `${cachedThumb.cssW}px`;
      thumbCanvas.style.height = `${cachedThumb.cssH}px`;
      const ctx = thumbCanvas.getContext('2d');
      if (ctx) {
        const img = new Image();
        img.onload = () => {
          if (destroyed) return;
          ctx.setTransform(1, 0, 0, 1, 0, 0);
          ctx.drawImage(img, 0, 0, thumbCanvas.width, thumbCanvas.height);
        };
        img.src = cachedThumb.dataUrl;
        return;
      }
    }

    try {
      const page = await pdfDoc.getPage(pageNum);
      if (destroyed) return;
      const baseVp = page.getViewport({ scale: 1 });
      const targetW = 104;
      const scale = targetW / Math.max(1, baseVp.width);
      const vp = page.getViewport({ scale });
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      const cssW = Math.max(1, Math.round(vp.width));
      const cssH = Math.max(1, Math.round(vp.height));
      thumbCanvas.width = Math.max(1, Math.round(cssW * dpr));
      thumbCanvas.height = Math.max(1, Math.round(cssH * dpr));
      thumbCanvas.style.width = `${cssW}px`;
      thumbCanvas.style.height = `${cssH}px`;
      const ctx = thumbCanvas.getContext('2d');
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      await page.render({ canvasContext: ctx, viewport: vp, canvas: thumbCanvas }).promise;
      if (!destroyed && thumbBitmapCache.size < 120) {
        try {
          thumbBitmapCache.set(pageNum, {
            dataUrl: thumbCanvas.toDataURL('image/webp', 0.78),
            cssW,
            cssH,
          });
        } catch {
          // ignore canvas export errors
        }
      }
    } catch {
      renderedThumbs.delete(pageNum);
    }
  };

  const buildThumbnailsStrip = () => {
    const items: string[] = [];
    for (let p = 1; p <= numPages; p++) {
      items.push(`
        <button type="button" class="pdf-rev-thumb-item ${p === currentPage ? 'active' : ''}" data-thumb-page="${p}">
          <div class="pdf-rev-thumb-frame">
            <canvas class="pdf-rev-thumb-canvas" data-thumb-canvas="${p}"></canvas>
            <span class="pdf-rev-thumb-hits" data-thumb-hits style="display:none;"></span>
          </div>
          <span class="pdf-rev-thumb-num">${p}</span>
        </button>
      `);
    }
    thumbsEl.innerHTML = items.join('');

    thumbsEl.querySelectorAll<HTMLElement>('[data-thumb-page]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const p = Number(btn.getAttribute('data-thumb-page'));
        if (p >= 1 && p <= numPages) void goToPage(p);
      });
    });

    // Render first 12 thumbnails immediately; lazy render rest on scroll
    const immediateCount = Math.min(numPages, 12);
    for (let p = 1; p <= immediateCount; p++) {
      void renderThumbForPage(p);
    }
  };

  const renderVisibleThumbsOnScroll = () => {
    if (!showThumbs || !pdfDoc) return;
    const rect = thumbsEl.getBoundingClientRect();
    thumbsEl.querySelectorAll<HTMLElement>('[data-thumb-page]').forEach((el) => {
      const p = Number(el.getAttribute('data-thumb-page'));
      if (renderedThumbs.has(p)) return;
      const r = el.getBoundingClientRect();
      if (r.bottom >= rect.top - 180 && r.top <= rect.bottom + 180) {
        void renderThumbForPage(p);
      }
    });
  };
  thumbsEl.addEventListener('scroll', renderVisibleThumbsOnScroll, { passive: true });

  const renderPage = async (pageNum: number) => {
    if (destroyed || !pdfDoc) return;
    currentPage = Math.max(1, Math.min(numPages, pageNum));
    pageInput.value = String(currentPage);

    if (currentRenderTask) {
      try {
        currentRenderTask.cancel();
      } catch {
        // ignore cancellation errors
      }
      currentRenderTask = null;
    }

    try {
      const page = await pdfDoc.getPage(currentPage);
      if (destroyed) return;

      const baseVp = page.getViewport({ scale: 1 });
      const stageRect = stageEl.getBoundingClientRect();
      const availW = Math.max(260, (stageRect.width || 640) - 36);
      const availH = Math.max(240, (stageRect.height || 480) - 36);

      if (fitMode === 'fit-width') {
        currentScale = Math.max(0.35, Math.min(3.5, availW / Math.max(1, baseVp.width)));
      } else if (fitMode === 'fit-page') {
        currentScale = Math.max(
          0.3,
          Math.min(3.5, Math.min(availW / Math.max(1, baseVp.width), availH / Math.max(1, baseVp.height)))
        );
      }

      const vp = page.getViewport({ scale: currentScale });
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const cssW = Math.max(1, Math.round(vp.width));
      const cssH = Math.max(1, Math.round(vp.height));

      canvasEl.width = Math.max(1, Math.round(cssW * dpr));
      canvasEl.height = Math.max(1, Math.round(cssH * dpr));
      canvasEl.style.width = `${cssW}px`;
      canvasEl.style.height = `${cssH}px`;
      sheetEl.style.width = `${cssW}px`;
      sheetEl.style.height = `${cssH}px`;
      sheetEl.style.display = 'block';
      loadingEl.style.display = 'none';

      const ctx = canvasEl.getContext('2d');
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      const task = page.render({ canvasContext: ctx, viewport: vp, canvas: canvasEl });
      currentRenderTask = task;
      await task.promise;
      if (destroyed) return;
      currentRenderTask = null;

      updateFitButtons();
      renderSearchHitsOverlay();
      updateThumbHighlight();
      void renderThumbForPage(currentPage);

      options.onPageRender?.({
        pageNum: currentPage,
        numPages,
        overlayHost: annoHostEl,
        width: cssW,
        height: cssH,
      });
    } catch (err: unknown) {
      if (err && typeof err === 'object' && 'name' in err && (err as { name: string }).name === 'RenderingCancelledException') {
        return;
      }
      if (!destroyed) {
        loadingEl.style.display = 'flex';
        loadingEl.textContent = '页面渲染遇到异常，请重试或切换页码。';
      }
    }
  };

  const extractPageTextItems = async (pageNum: number): Promise<CachedPageTextItem[]> => {
    const cached = pageTextCache.get(pageNum);
    if (cached) return cached;
    if (!pdfDoc) return [];
    const page = await pdfDoc.getPage(pageNum);
    const vp = page.getViewport({ scale: 1 });
    const textContent = await page.getTextContent();
    const out: CachedPageTextItem[] = [];

    for (const rawItem of textContent.items) {
      if (!('str' in rawItem) || !rawItem.str || !rawItem.str.trim()) continue;
      const item = rawItem as { str: string; transform: number[]; width: number; height: number };
      const tx = pdfjsLib.Util.transform(vp.transform, item.transform);
      const fontH = Math.hypot(tx[2], tx[3]) || Math.abs(item.height) || 12;
      const itemW = Math.max(4, item.width || item.str.length * fontH * 0.55);
      const left = tx[4];
      const top = tx[5] - fontH;
      out.push({
        str: item.str,
        nx: Math.max(0, Math.min(1, left / Math.max(1, vp.width))),
        ny: Math.max(0, Math.min(1, top / Math.max(1, vp.height))),
        nw: Math.max(0.01, Math.min(1, itemW / Math.max(1, vp.width))),
        nh: Math.max(0.012, Math.min(0.2, (fontH * 1.18) / Math.max(1, vp.height))),
      });
    }
    pageTextCache.set(pageNum, out);
    return out;
  };

  const runSearch = async (queryRaw: string): Promise<number> => {
    searchQuery = String(queryRaw || '').trim();
    matches = [];
    activeMatchIdx = -1;

    if (!searchQuery || !pdfDoc) {
      searchCountEl.textContent = '';
      prevHitBtn.disabled = true;
      nextHitBtn.disabled = true;
      renderSearchHitsOverlay();
      updateThumbHighlight();
      return 0;
    }

    const qLower = searchQuery.toLowerCase();
    for (let p = 1; p <= numPages; p++) {
      if (destroyed) return 0;
      const items = await extractPageTextItems(p);
      for (const it of items) {
        const lower = it.str.toLowerCase();
        let idx = lower.indexOf(qLower);
        while (idx !== -1) {
          // Estimate horizontal slice within this text run for sharper highlight
          const len = Math.max(1, it.str.length);
          const fracStart = idx / len;
          const fracWidth = Math.max(0.15, qLower.length / len);
          matches.push({
            pageNum: p,
            nx: it.nx + it.nw * fracStart,
            ny: it.ny,
            nw: Math.min(it.nw * fracWidth + 0.004, 1 - it.nx),
            nh: it.nh,
            snippet: it.str,
          });
          idx = lower.indexOf(qLower, idx + qLower.length);
        }
      }
    }

    if (matches.length > 0) {
      // Jump to first match on or after current page
      const firstFromHere = matches.findIndex((m) => m.pageNum >= currentPage);
      activeMatchIdx = firstFromHere >= 0 ? firstFromHere : 0;
      searchCountEl.textContent = `${activeMatchIdx + 1}/${matches.length}`;
      prevHitBtn.disabled = false;
      nextHitBtn.disabled = false;
      const targetPage = matches[activeMatchIdx].pageNum;
      if (targetPage !== currentPage) {
        await renderPage(targetPage);
      } else {
        renderSearchHitsOverlay();
        updateThumbHighlight();
      }
    } else {
      searchCountEl.textContent = '0/0';
      prevHitBtn.disabled = true;
      nextHitBtn.disabled = true;
      renderSearchHitsOverlay();
      updateThumbHighlight();
    }
    return matches.length;
  };

  const jumpToMatch = async (nextIdx: number) => {
    if (!matches.length) return;
    activeMatchIdx = (nextIdx + matches.length) % matches.length;
    searchCountEl.textContent = `${activeMatchIdx + 1}/${matches.length}`;
    const target = matches[activeMatchIdx];
    if (target.pageNum !== currentPage) {
      await renderPage(target.pageNum);
    } else {
      renderSearchHitsOverlay();
    }
    const activeEl = hitsEl.querySelector('.pdf-rev-hit.active');
    if (activeEl) {
      activeEl.scrollIntoView({ block: 'center', inline: 'center', behavior: 'smooth' });
    }
  };

  const goToPage = async (p: number) => {
    await renderPage(p);
  };

  const setFitMode = async (mode: PdfFitMode, customScale?: number) => {
    fitMode = mode;
    if (mode === 'custom' && typeof customScale === 'number') {
      currentScale = Math.max(0.35, Math.min(3.5, customScale));
    }
    await renderPage(currentPage);
  };

  const toggleThumbs = (open?: boolean) => {
    showThumbs = typeof open === 'boolean' ? open : !showThumbs;
    thumbsEl.classList.toggle('collapsed', !showThumbs);
    thumbsBtn.classList.toggle('active', showThumbs);
    if (showThumbs) renderVisibleThumbsOnScroll();
    if (fitMode !== 'custom') {
      window.setTimeout(() => void renderPage(currentPage), 160);
    }
  };

  // Wire toolbar interactions
  toolbarEl.addEventListener('click', (e) => {
    const target = (e.target as HTMLElement).closest('button');
    if (!target) return;
    const action = target.getAttribute('data-pdf-action');
    const fit = target.getAttribute('data-pdf-fit') as PdfFitMode | null;
    if (fit) {
      void setFitMode(fit);
    } else if (action === 'thumbs') {
      toggleThumbs();
    } else if (action === 'prev-page' && currentPage > 1) {
      void goToPage(currentPage - 1);
    } else if (action === 'next-page' && currentPage < numPages) {
      void goToPage(currentPage + 1);
    } else if (action === 'zoom-in') {
      void setFitMode('custom', currentScale * 1.2);
    } else if (action === 'zoom-out') {
      void setFitMode('custom', currentScale / 1.2);
    } else if (action === 'prev-hit') {
      void jumpToMatch(activeMatchIdx - 1);
    } else if (action === 'next-hit') {
      void jumpToMatch(activeMatchIdx + 1);
    }
  });

  pageInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      const n = parseInt(pageInput.value.trim(), 10);
      if (Number.isFinite(n) && n >= 1 && n <= numPages) {
        void goToPage(n);
      } else {
        pageInput.value = String(currentPage);
      }
      pageInput.blur();
    }
  });
  pageInput.addEventListener('blur', () => {
    const n = parseInt(pageInput.value.trim(), 10);
    if (Number.isFinite(n) && n >= 1 && n <= numPages && n !== currentPage) {
      void goToPage(n);
    } else {
      pageInput.value = String(currentPage);
    }
  });

  let searchTimer = 0;
  searchInput.addEventListener('input', () => {
    if (searchTimer) window.clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => {
      void runSearch(searchInput.value);
    }, 180);
  });
  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (matches.length) {
        void jumpToMatch(e.shiftKey ? activeMatchIdx - 1 : activeMatchIdx + 1);
      } else {
        void runSearch(searchInput.value);
      }
    }
  });

  let resizeTimer = 0;
  const resizeObs = new ResizeObserver(() => {
    if (destroyed || fitMode === 'custom') return;
    if (resizeTimer) window.clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(() => {
      void renderPage(currentPage);
    }, 120);
  });
  resizeObs.observe(stageEl);

  // Load or instantaneously reuse cached PDF document
  try {
    const shared = await getOrCreateSharedPdf(source);
    pageTextCache = shared.pageTextCache;
    thumbBitmapCache = shared.thumbCache;
    pdfDoc = shared.pdfDoc || (await shared.pdfPromise);
    shared.pdfDoc = pdfDoc;
    shared.lastUsed = Date.now();
    if (destroyed) {
      return createNoopController();
    }
    numPages = pdfDoc.numPages || 1;
    pageTotalEl.textContent = `/ ${numPages}`;
    if (numPages <= 1 && options.initialShowThumbs === undefined) {
      showThumbs = false;
      thumbsEl.classList.add('collapsed');
      thumbsBtn.classList.remove('active');
    }
    buildThumbnailsStrip();
    await renderPage(Math.min(currentPage, numPages));
    if (searchQuery) {
      searchInput.value = searchQuery;
      void runSearch(searchQuery);
    }
  } catch (err) {
    if (!destroyed) {
      const msg = err instanceof Error ? err.message : String(err);
      loadingEl.style.display = 'flex';
      loadingEl.innerHTML = `<div style="text-align:center;color:#64748b;padding:24px;">PDF 引擎加载失败：${escapeHtml(msg)}</div>`;
    }
  }

  return {
    goToPage,
    setFitMode,
    zoomIn: async () => {
      await setFitMode('custom', currentScale * 1.2);
    },
    zoomOut: async () => {
      await setFitMode('custom', currentScale / 1.2);
    },
    search: runSearch,
    focusSearch: () => {
      searchInput.focus();
      searchInput.select();
    },
    nextMatch: () => { void jumpToMatch(activeMatchIdx + 1); },
    prevMatch: () => { void jumpToMatch(activeMatchIdx - 1); },
    toggleThumbs,
    getState: () => ({
      pageNum: currentPage,
      numPages,
      fitMode,
      scale: currentScale,
      showThumbs,
      searchQuery,
    }),
    destroy() {
      if (destroyed) return;
      destroyed = true;
      if (searchTimer) window.clearTimeout(searchTimer);
      if (resizeTimer) window.clearTimeout(resizeTimer);
      resizeObs.disconnect();
      if (currentRenderTask) {
        try { currentRenderTask.cancel(); } catch { /* ignore */ }
      }
      // Keep shared PDFDocumentProxy cached for instant fullscreen/re-open; LRU handles cleanup
      pdfDoc = null;
    },
  };
}

function createNoopController(): PdfReviewController {
  return {
    goToPage: async () => {},
    setFitMode: async () => {},
    zoomIn: async () => {},
    zoomOut: async () => {},
    search: async () => 0,
    focusSearch: () => {},
    nextMatch: () => {},
    prevMatch: () => {},
    toggleThumbs: () => {},
    getState: () => ({ pageNum: 1, numPages: 1, fitMode: 'fit-width', scale: 1, showThumbs: false, searchQuery: '' }),
    destroy: () => {},
  };
}
