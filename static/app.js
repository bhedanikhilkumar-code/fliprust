/* FlipBook — Responsive 3D Flipbook Viewer Engine
   - Centered closed front/back cover with smooth open spread transitions
   - 12-strip curved 3D page-turn animation with specular curl lighting & cast shadows
   - Drag/swipe gestures, pinch-zoom, smart pan clamping, and adaptive mobile layout */

(() => {
  'use strict';

  const MOBILE_DIAG_IN = 11.0;
  const SCALE_LEVELS = [0.95, 1.2, 1.45, 1.75, 2.0, 2.25, 2.5];
  const LIGHT_LEVELS = [0.65, 0.76, 0.86, 0.94, 1.0, 1.05, 1.12];
  const THEMES = ['wood', 'warm', 'studio', 'dark'];
  const THEME_LABELS = { wood: 'White Wood', warm: 'Warm Wood', studio: 'Studio', dark: 'Dark' };
  const IS_LOW_MEM = Boolean(
    (typeof navigator !== 'undefined' && navigator.deviceMemory && navigator.deviceMemory <= 4) ||
    (window.screen && Math.min(window.screen.width || 999, window.screen.height || 999) <= 500)
  );
  if (IS_LOW_MEM && document.documentElement?.dataset) {
    document.documentElement.dataset.lowMem = '1';
  }
  const CURVE_STRIPS = IS_LOW_MEM ? 9 : 14;
  const MAX_URL_CACHE = IS_LOW_MEM ? 8 : 14;
  const MAX_THUMB_CACHE = IS_LOW_MEM ? 24 : 60;

  const ARROW_SVGS = {
    chevron: {
      l: '<polyline points="15.5 5 8.5 12 15.5 19" stroke="currentColor" stroke-width="2.8" stroke-linecap="butt" stroke-linejoin="miter" fill="none"/>',
      r: '<polyline points="8.5 5 15.5 12 8.5 19" stroke="currentColor" stroke-width="2.8" stroke-linecap="butt" stroke-linejoin="miter" fill="none"/>',
    },
    triangle: {
      l: '<path d="M16 4 L7 12 L16 20 Z" fill="currentColor"/>',
      r: '<path d="M8 4 L17 12 L8 20 Z" fill="currentColor"/>',
    },
    circle: {
      l: '<circle cx="12" cy="12" r="9.2" stroke="currentColor" stroke-width="1.6" fill="none"/><path d="M13.4 8 L9.6 12 L13.4 16" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
      r: '<circle cx="12" cy="12" r="9.2" stroke="currentColor" stroke-width="1.6" fill="none"/><path d="M10.6 8 L14.4 12 L10.6 16" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
    },
    line: {
      l: '<path d="M20 12 H5 M11 6 L5 12 L11 18" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
      r: '<path d="M4 12 H19 M13 6 L19 12 L13 18" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
    },
    double: {
      l: '<path d="M12 5 L5.5 12 L12 19 M19 5 L12.5 12 L19 19" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
      r: '<path d="M5 5 L11.5 12 L5 19 M12 5 L18.5 12 L12 19" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
    },
  };

  const $ = (id) => document.getElementById(id);

  const state = {
    books: [],
    book: null,
    pdfDoc: null,
    book3d: null,
    webglDisabled: false,
    pageUrlCache: new Map(),
    thumbCache: new Map(),
    page: 1,
    singleMode: false,
    manualModeOverride: null,
    viewportSim: 'auto',
    scaleIdx: 0,
    lightIdx: 4,
    panX: 0,
    panY: 0,
    rtl: false,
    sound: true,
    wheelMode: 'zoom',
    smartPan: true,
    showNotes: false,
    arrowStyle: 'chevron',
    themeIdx: 0,
    flipping: false,
    autoPlayTimer: null,
    timerStart: Date.now(),
    audioCtx: null,
    pageW: 400,
    pageH: 560,
    bookW: 400,
    bookH: 560,
    thumbsLoadedFor: null,
    thumbsSeq: 0,
    preloadTimer: null,
    flipGen: 0,
  };

  function clearUrlCache(cache) {
    cache.forEach((u) => {
      if (typeof u === 'string' && u.startsWith('blob:') && typeof URL !== 'undefined' && URL.revokeObjectURL) {
        try { URL.revokeObjectURL(u); } catch (_) {}
      }
    });
    cache.clear();
  }

  function setUrlCache(cache, key, val, limit) {
    if (cache.has(key)) {
      const prev = cache.get(key);
      if (prev !== val && typeof prev === 'string' && prev.startsWith('blob:') && URL.revokeObjectURL) {
        try { URL.revokeObjectURL(prev); } catch (_) {}
      }
      cache.delete(key);
    }
    cache.set(key, val);
    while (cache.size > limit) {
      const oldest = cache.keys().next().value;
      const oldVal = cache.get(oldest);
      if (typeof oldVal === 'string' && oldVal.startsWith('blob:') && URL.revokeObjectURL) {
        try { URL.revokeObjectURL(oldVal); } catch (_) {}
      }
      cache.delete(oldest);
    }
  }

  function getScreenDiagInches() {
    const p = document.createElement('div');
    p.style.cssText = 'position:fixed;width:1in;height:1in;left:-200vw;top:-200vh;pointer-events:none;';
    document.body.appendChild(p);
    const dx = p.offsetWidth || 96;
    const dy = p.offsetHeight || 96;
    p.remove();
    return Math.hypot(window.screen.width / dx, window.screen.height / dy);
  }

  function isForcedSingleViewport() {
    if (state.manualModeOverride !== null) return state.manualModeOverride;
    if (state.book && state.book.page_count <= 1) return true;
    const stage = $('stage');
    const w = stage.clientWidth || window.innerWidth;
    const h = stage.clientHeight || window.innerHeight;
    if (state.viewportSim === 'mobile' || state.viewportSim === 'tablet') return true;
    if (state.viewportSim === 'desktop') return false;
    const isPortrait = h > w;
    return (getScreenDiagInches() < MOBILE_DIAG_IN && isPortrait) || w < 700 || isPortrait;
  }

  function isClosedCoverPage(p) {
    if (!state.book) return true;
    if (p === 1) return true;
    if (state.book.page_count % 2 === 0 && p === state.book.page_count) return true;
    return false;
  }

  function isBookVisuallySingle(p = state.page) {
    return state.singleMode || isClosedCoverPage(p);
  }

  function getVisiblePages(p) {
    const total = state.book ? state.book.page_count : 1;
    if (state.singleMode || isClosedCoverPage(p)) return [p, null];
    if (p % 2 === 0) {
      const right = p + 1 <= total ? p + 1 : null;
      return state.rtl ? [right, p] : [p, right];
    }
    const left = p - 1 >= 1 ? p - 1 : null;
    return state.rtl ? [p, left] : [left, p];
  }

  // Dual paper-turn audio: crisp lift rustle (start) + soft muted settle (end)
  function playFlipSound(kind = 'start') {
    if (!state.sound) return;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!state.audioCtx) state.audioCtx = new AC();
      const ctx = state.audioCtx;
      if (ctx.state === 'suspended') ctx.resume().catch(() => {});

      const isEnd = kind === 'end';
      const dur = isEnd ? 0.12 : 0.23;
      const buf = ctx.createBuffer(1, Math.floor(ctx.sampleRate * dur), ctx.sampleRate);
      const d = buf.getChannelData(0);
      for (let i = 0; i < d.length; i++) {
        const t = i / d.length;
        const env = isEnd
          ? Math.sin(t * Math.PI) * Math.pow(1 - t, 2.2) * 0.14
          : Math.sin(t * Math.PI) * Math.pow(1 - t, 1.3) * 0.22;
        d[i] = (Math.random() * 2 - 1) * env;
      }
      const src = ctx.createBufferSource();
      src.buffer = buf;
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      if (isEnd) {
        bp.frequency.setValueAtTime(520, ctx.currentTime);
        bp.frequency.exponentialRampToValueAtTime(280, ctx.currentTime + dur);
        bp.Q.value = 0.85;
      } else {
        bp.frequency.setValueAtTime(1050, ctx.currentTime);
        bp.frequency.exponentialRampToValueAtTime(2550, ctx.currentTime + 0.08);
        bp.frequency.exponentialRampToValueAtTime(720, ctx.currentTime + dur);
        bp.Q.value = 1.05;
      }
      const g = ctx.createGain();
      g.gain.value = isEnd ? 0.3 : 0.34;
      src.connect(bp).connect(g).connect(ctx.destination);
      src.start();
    } catch (_) {}
  }

  let toastTimer = null;
  function showToast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 2200);
  }
  function showLoading(txt) { $('loadingText').textContent = txt; $('loadingPill').classList.remove('hidden'); }
  function hideLoading() { $('loadingPill').classList.add('hidden'); }

  async function fetchBooks() {
    const res = await fetch('/api/books');
    state.books = await res.json();
    renderLibraryGrid();
    return state.books;
  }

  async function openBook(bookId, initialPage = 1) {
    showLoading('Loading publication…');
    try {
      const res = await fetch(`/api/books/${encodeURIComponent(bookId)}`);
      if (!res.ok) throw new Error('Book not found');
      const meta = await res.json();

      flushAnalytics();
      if (state.autoPlayTimer) {
        clearInterval(state.autoPlayTimer);
        state.autoPlayTimer = null;
        $('stPlay').textContent = 'OFF';
      }
      if (state.flipping) cancelCssFlip();
      state.book = meta;
      state.pdfDoc = null;
      clearUrlCache(state.pageUrlCache);
      clearUrlCache(state.thumbCache);
      state.thumbsLoadedFor = null;
      state.thumbsSeq++;
      clearTimeout(state.preloadTimer);
      $('searchInput').value = '';
      $('searchResults').innerHTML = '';
      state.page = Math.max(1, Math.min(initialPage, meta.page_count));
      state.panX = 0;
      state.panY = 0;
      state.scaleIdx = 0;
      state.timerStart = Date.now();

      $('bookTitle').textContent = meta.title;
      document.title = `${meta.title} — FlipBook`;
      $('inpPages').value = String(meta.page_count);
      $('cmdSave').disabled = false;

      fetch(`/api/books/${encodeURIComponent(meta.id)}/analytics`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event: 'view' }),
      }).catch(() => {});

      if (meta.format === 'pdf') {
        if (!window.pdfjsLib && window.ensurePdfJs) {
          showLoading('Loading PDF reader…');
          await window.ensurePdfJs().catch(() => {});
        }
        if (window.pdfjsLib) {
          try {
            showLoading('Loading PDF…');
            state.pdfDoc = await window.pdfjsLib.getDocument({
              url: `/api/books/${encodeURIComponent(meta.id)}/file`,
              rangeChunkSize: 65536,
            }).promise;
          } catch (err) {
            console.warn('PDF.js failed, using built-in SVG preview:', err);
            state.pdfDoc = null;
          }
        }
      }

      buildBookmarks();
      buildThumbnails();
      state.singleMode = isForcedSingleViewport();
      const b3d = ensureBook3D();
      if (b3d) {
        b3d.singleMode = state.singleMode;
        b3d.rtl = state.rtl;
        b3d.setBook(meta, state.page, true);
      }
      await updateLayoutAndRender();
    } catch (err) {
      showToast(`Error: ${err.message}`);
    } finally {
      hideLoading();
    }
  }

  function flushAnalytics() {
    if (!state.book) return;
    const secs = Math.floor((Date.now() - state.timerStart) / 1000);
    state.timerStart = Date.now();
    if (secs < 1) return;
    const pages = getVisiblePages(state.page).filter(Boolean);
    if (!pages.length) return;
    fetch(`/api/books/${encodeURIComponent(state.book.id)}/analytics`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: 'time', pages, seconds: secs }),
      keepalive: true,
    }).catch(() => {});
  }

  async function getPageImageUrl(pageNum, isThumb = false) {
    if (!pageNum || !state.book || pageNum < 1 || pageNum > state.book.page_count) return null;
    const bookId = state.book.id;
    const pdfDoc = state.pdfDoc;
    if (state.book.format === 'pdf' && pdfDoc) {
      const cache = isThumb ? state.thumbCache : state.pageUrlCache;
      if (cache.has(pageNum)) {
        const hit = cache.get(pageNum);
        cache.delete(pageNum);
        cache.set(pageNum, hit);
        return hit;
      }
      try {
        const pg = await pdfDoc.getPage(pageNum);
        if (!state.book || state.book.id !== bookId || state.pdfDoc !== pdfDoc) return null;
        const vp1 = pg.getViewport({ scale: 1 });
        const dpr = Math.min(IS_LOW_MEM ? 1.5 : 2, window.devicePixelRatio || 1);
        const targetW = isThumb
          ? (IS_LOW_MEM ? 140 : 180)
          : IS_LOW_MEM
            ? (state.scaleIdx > 0 ? 1280 : 900)
            : Math.min(1800, Math.round(1050 * dpr));
        const sc = Math.max(0.25, targetW / vp1.width);
        const vp = pg.getViewport({ scale: sc });
        const canvas = document.createElement('canvas');
        canvas.width = Math.ceil(vp.width);
        canvas.height = Math.ceil(vp.height);
        const ctx = canvas.getContext('2d', { alpha: false });
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        await pg.render({ canvasContext: ctx, viewport: vp }).promise;
        let url;
        if (canvas.toBlob && typeof URL !== 'undefined' && URL.createObjectURL) {
          const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', isThumb ? 0.7 : 0.9));
          url = blob ? URL.createObjectURL(blob) : canvas.toDataURL('image/jpeg', isThumb ? 0.7 : 0.9);
        } else {
          url = canvas.toDataURL('image/jpeg', isThumb ? 0.7 : 0.9);
        }
        canvas.width = 0;
        canvas.height = 0;
        if (!state.book || state.book.id !== bookId || state.pdfDoc !== pdfDoc) {
          if (typeof url === 'string' && url.startsWith('blob:') && URL.revokeObjectURL) {
            try { URL.revokeObjectURL(url); } catch (_) {}
          }
          return null;
        }
        setUrlCache(cache, pageNum, url, isThumb ? MAX_THUMB_CACHE : MAX_URL_CACHE);
        return url;
      } catch (_) {}
    }
    return `/api/books/${encodeURIComponent(bookId)}/page/${pageNum}.svg`;
  }

  function updateBookSize(targetPage = state.page) {
    if (!state.book) return;
    const stage = $('stage');
    const vw = stage.clientWidth || window.innerWidth;
    const vh = (stage.clientHeight || window.innerHeight) - 96;
    const sidePad = vw < 500 ? 20 : 148;
    const availW = Math.max(220, vw - sidePad);
    const availH = Math.max(260, vh - 20);

    const ar = Math.max(0.42, Math.min(2.4, state.book.aspect_ratio || 0.707));
    const singleVisual = isBookVisuallySingle(targetPage);
    const spreadAr = state.singleMode ? ar : ar * 2;
    let spreadW, spreadH;
    if (availW / availH > spreadAr) {
      spreadH = availH;
      spreadW = spreadH * spreadAr;
    } else {
      spreadW = availW;
      spreadH = spreadW / spreadAr;
    }

    const pageW = state.singleMode ? spreadW : spreadW / 2;
    const pageH = spreadH;
    state.pageW = Math.round(pageW);
    state.pageH = Math.round(pageH);
    state.bookW = Math.round(singleVisual ? pageW : spreadW);
    state.bookH = Math.round(pageH);

    const bookEl = $('book');
    bookEl.style.width = `${state.bookW}px`;
    bookEl.style.height = `${state.bookH}px`;
    bookEl.classList.toggle('is-single', singleVisual);

    const total = Math.max(1, state.book.page_count);
    const progress = (targetPage - 1) / Math.max(1, total - 1);
    const maxEdge = Math.min(12, Math.max(4, Math.round(total * 0.5)));
    const lw = singleVisual ? (targetPage === total && total % 2 === 0 ? maxEdge : 0) : Math.round(progress * maxEdge);
    const rw = singleVisual ? (targetPage === 1 ? maxEdge : 0) : Math.round((1 - progress) * maxEdge);

    $('stackLeft').style.width = `${lw}px`;
    $('stackLeft').style.left = `-${lw}px`;
    $('stackRight').style.width = `${rw}px`;
    $('stackRight').style.right = `-${rw}px`;

    applyCameraTransform();
  }

  function ensureBook3D() {
    if (state.webglDisabled) return null;
    if (state.book3d) return state.book3d;
    if (!window.THREE || !window.Book3DEngine) return null;
    try {
      const container = $('webglStage');
      state.book3d = new window.Book3DEngine(window.THREE, container, {
        getPageUrl: (pg) => getPageImageUrl(pg, false),
        onContextLost: () => {
          console.info('WebGL context lost — switching smoothly to standard 3D viewer.');
          state.webglDisabled = true;
          const old = state.book3d;
          state.book3d = null;
          if (old) { try { old.dispose(); } catch (_) {} }
          $('webglStage').classList.add('hidden');
          $('bookViewport').classList.remove('hidden');
          renderCurrentSpread();
        },
        onFlipStart: () => {
          flushAnalytics();
          playFlipSound('start');
        },
        onFlipEnd: (newPage) => {
          playFlipSound('end');
          state.page = newPage;
          updateControlsUI();
          updateNotesBanner();
          highlightActiveThumb();
          preloadNeighbors(newPage);
        },
        onPan: (nx, ny) => {
          state.panX = nx;
          state.panY = ny;
          applyCameraTransform();
        },
        onPinchZoom: (nextScale) => {
          let best = 0, bestD = Infinity;
          SCALE_LEVELS.forEach((sv, idx) => {
            const d = Math.abs(sv - nextScale);
            if (d < bestD) { bestD = d; best = idx; }
          });
          if (best !== state.scaleIdx) {
            state.scaleIdx = best;
            applyCameraTransform();
            updateControlsUI();
          }
        },
      });
      container.classList.remove('hidden');
      $('bookViewport').classList.add('hidden');
      return state.book3d;
    } catch (err) {
      console.warn('WebGL unavailable, using standard viewer:', err);
      return null;
    }
  }

  function syncBook3DState(skipRefresh = false) {
    if (!state.book3d || !state.book) return;
    state.book3d.setLayout(state.singleMode, state.rtl, skipRefresh);
    state.book3d.setLighting(LIGHT_LEVELS[state.lightIdx] || 1.0);
    state.book3d.setZoomPan(SCALE_LEVELS[state.scaleIdx] || 0.95, state.panX, state.panY);
  }

  function applyCameraTransform() {
    const scale = SCALE_LEVELS[state.scaleIdx] || 0.95;
    if (state.smartPan) {
      const vp = state.book3d ? $('webglStage') : $('bookViewport');
      const vw = vp.clientWidth || window.innerWidth;
      const vh = vp.clientHeight || window.innerHeight;
      if (scale <= 1.02) { state.panX = 0; state.panY = 0; }
      else {
        const maxX = Math.max(0, (vw * scale - vw) / 2 + 60);
        const maxY = Math.max(0, (vh * scale - vh) / 2 + 60);
        state.panX = Math.max(-maxX, Math.min(maxX, state.panX));
        state.panY = Math.max(-maxY, Math.min(maxY, state.panY));
      }
    }
    if (state.book3d) {
      state.book3d.setZoomPan(scale, state.panX, state.panY);
    } else {
      $('bookCamera').style.transform = `translate3d(${state.panX}px, ${state.panY}px, 0) scale(${scale})`;
    }
  }

  async function renderSlot(innerEl, pageNum) {
    const slotEl = innerEl.parentElement;
    if (!pageNum) {
      innerEl.innerHTML = '';
      if (slotEl) slotEl.classList.add('is-empty');
      return;
    }
    if (slotEl) slotEl.classList.remove('is-empty');
    const url = await getPageImageUrl(pageNum, false);
    if (!url) { innerEl.innerHTML = ''; return; }
    let img = innerEl.querySelector('img');
    if (!img) {
      img = document.createElement('img');
      img.draggable = false;
      innerEl.innerHTML = '';
      innerEl.appendChild(img);
    }
    if ((img.src || '') !== url && !(img.src || '').endsWith(url)) img.src = url;
    img.alt = `Page ${pageNum}`;
  }

  async function renderCurrentSpread() {
    if (!state.book) return;
    if (state.book3d) {
      state.book3d.page = state.page;
      syncBook3DState(true);
      await state.book3d.refreshRestPages();
      updateControlsUI();
      updateNotesBanner();
      highlightActiveThumb();
      preloadNeighbors(state.page);
      return;
    }
    const singleVisual = isBookVisuallySingle(state.page);
    updateBookSize(state.page);
    if (singleVisual) {
      await renderSlot($('pageRight'), state.page);
    } else {
      const [leftP, rightP] = getVisiblePages(state.page);
      await Promise.all([renderSlot($('pageLeft'), leftP), renderSlot($('pageRight'), rightP)]);
    }
    updateControlsUI();
    updateNotesBanner();
    highlightActiveThumb();
    preloadNeighbors(state.page);
  }

  function preloadNeighbors(center) {
    if (!state.book) return;
    clearTimeout(state.preloadTimer);
    const back = IS_LOW_MEM ? 1 : 2;
    const ahead = IS_LOW_MEM ? 2 : 4;
    const start = Math.max(1, center - back);
    const end = Math.min(state.book.page_count, center + ahead);
    const bookId = state.book.id;

    state.preloadTimer = setTimeout(() => {
      if (!state.book || state.book.id !== bookId) return;
      if (state.book.format === 'pdf' && state.pdfDoc) {
        let i = start;
        const run = () => {
          if (i > end || !state.pdfDoc || !state.book || state.book.id !== bookId) return;
          const p = i++;
          if (!state.pageUrlCache.has(p)) {
            getPageImageUrl(p, false).then(() => {
              state.preloadTimer = setTimeout(run, IS_LOW_MEM ? 220 : 90);
            });
          } else {
            run();
          }
        };
        run();
      } else {
        let i = start;
        const run = () => {
          if (i > end || !state.book || state.book.id !== bookId) return;
          const p = i++;
          const im = new Image();
          im.src = `/api/books/${encodeURIComponent(bookId)}/page/${p}.svg`;
          state.preloadTimer = setTimeout(run, IS_LOW_MEM ? 140 : 40);
        };
        run();
      }
    }, IS_LOW_MEM ? 450 : 180);
  }

  function cancelCssFlip() {
    state.flipGen++;
    state.flipping = false;
    const cs = $('curveStage');
    if (cs) {
      cs.classList.add('hidden');
      cs.innerHTML = '';
    }
    clearCastShadows();
  }

  async function updateLayoutAndRender() {
    if (state.flipping) cancelCssFlip();
    state.singleMode = isForcedSingleViewport();
    $('stSingle').textContent = state.manualModeOverride === null ? 'AUTO' : (state.singleMode ? 'ON' : 'OFF');
    await renderCurrentSpread();
  }

  function updateControlsUI() {
    if (!state.book) return;
    const total = state.book.page_count;
    $('inpPage').value = String(state.page);
    const canPrev = state.page > 1;
    const canNext = state.singleMode
      ? state.page < total
      : (state.page === 1 ? total > 1 : (state.page % 2 === 0 ? state.page + 1 < total : state.page < total));

    $('btnSidePrev').disabled = state.rtl ? !canNext : !canPrev;
    $('btnSideNext').disabled = state.rtl ? !canPrev : !canNext;
    $('cornerPrev').classList.toggle('is-disabled', state.rtl ? !canNext : !canPrev);
    $('cornerNext').classList.toggle('is-disabled', state.rtl ? !canPrev : !canNext);
    $('cmdBackward').disabled = !canPrev;
    $('cmdForward').disabled = !canNext;
    $('cmdZoomOut').disabled = state.scaleIdx <= 0;
    $('cmdZoomIn').disabled = state.scaleIdx >= SCALE_LEVELS.length - 1;

    const t = document.getElementById('cmdDefaultZoom');
    if (t) t.classList.toggle('active', state.scaleIdx === 0);
    const url = new URL(window.location.href);
    url.searchParams.set('page', String(state.page));
    window.history.replaceState(null, '', url.toString());
  }

  function updateNotesBanner() {
    const banner = $('notesBanner');
    if (!state.showNotes || !state.book) { banner.classList.add('hidden'); return; }
    const info = state.book.pages[state.page - 1];
    if (info && info.notes) { $('notesContent').textContent = info.notes; banner.classList.remove('hidden'); }
    else banner.classList.add('hidden');
  }

  // ---------- Silky 12-Strip Curved 3D Page-Turn Mesh ----------
  function buildCurvedLeaf(frontUrl, backUrl, leafW, leafH, isFwd, spineX) {
    const stage = $('curveStage');
    stage.innerHTML = '';
    const stripW = leafW / CURVE_STRIPS;
    const strips = [];

    let parent = stage;
    for (let i = 0; i < CURVE_STRIPS; i++) {
      const strip = document.createElement('div');
      strip.className = 'curve-strip';
      strip.style.width = `${stripW + 0.7}px`;
      strip.style.height = `${leafH}px`;
      strip.style.left = i === 0 ? (isFwd ? `${spineX}px` : `${spineX - stripW}px`) : (isFwd ? `${stripW}px` : `${-stripW}px`);
      strip.style.transformOrigin = isFwd ? 'left center' : 'right center';

      const ff = document.createElement('div');
      ff.className = 'strip-face';
      if (frontUrl) {
        const fs = document.createElement('div');
        fs.className = 'strip-slice';
        fs.style.width = `${stripW + 0.8}px`;
        fs.style.backgroundImage = `url("${frontUrl}")`;
        fs.style.backgroundSize = `${leafW}px ${leafH}px`;
        fs.style.backgroundPosition = `${isFwd ? -i * stripW : -(leafW - (i + 1) * stripW)}px 0`;
        ff.appendChild(fs);
      }
      const fl = document.createElement('div');
      fl.className = 'strip-light';
      ff.appendChild(fl);

      const bf = document.createElement('div');
      bf.className = 'strip-face strip-back';
      if (backUrl) {
        const bs = document.createElement('div');
        bs.className = 'strip-slice';
        bs.style.width = `${stripW + 0.8}px`;
        bs.style.backgroundImage = `url("${backUrl}")`;
        bs.style.backgroundSize = `${leafW}px ${leafH}px`;
        bs.style.backgroundPosition = `${isFwd ? -(leafW - (i + 1) * stripW) : -i * stripW}px 0`;
        bf.appendChild(bs);
      }
      const bl = document.createElement('div');
      bl.className = 'strip-light';
      bf.appendChild(bl);

      strip.appendChild(ff);
      strip.appendChild(bf);
      parent.appendChild(strip);
      strips.push({ strip, fl, bl });
      parent = strip;
    }
    return strips;
  }

  function applyCurveProgress(strips, t, isFwd) {
    const arch = Math.sin(t * Math.PI);
    const baseAngle = isFwd ? -180 * t : 180 * t;
    const n = strips.length;

    const shadeAt = (u) => {
      const cu = Math.max(0, Math.min(1, u));
      return Math.max(0, Math.min(0.24, arch * (0.03 + 0.18 * Math.sin(cu * Math.PI))));
    };
    const shineAt = (u) => {
      const cu = Math.max(0, Math.min(1, u));
      return Math.max(0, Math.min(0.16, arch * Math.sin(Math.min(1, cu * 1.45) * Math.PI) * 0.16));
    };

    for (let i = 0; i < n; i++) {
      const f0 = i / n;
      const f1 = (i + 1) / n;
      const angle = i === 0
        ? baseAngle * (0.94 + 0.06 * t) + (isFwd ? -1 : 1) * arch * 14
        : (isFwd ? 1 : -1) * arch * (3.6 * (1 - f0 * 0.6) - 1.2 * f0);
      strips[i].strip.style.transform = `rotateY(${angle.toFixed(2)}deg)`;

      // Continuous shade across adjacent strip boundaries (zero vertical striping)
      const s0 = shadeAt(f0) - shineAt(f0) * 0.5;
      const s1 = shadeAt(f1) - shineAt(f1) * 0.5;
      const c0 = s0 >= 0 ? `rgba(0,0,0,${s0.toFixed(3)})` : `rgba(255,255,255,${(-s0).toFixed(3)})`;
      const c1 = s1 >= 0 ? `rgba(0,0,0,${s1.toFixed(3)})` : `rgba(255,255,255,${(-s1).toFixed(3)})`;
      const dir = isFwd ? '90deg' : '270deg';
      strips[i].fl.style.background = `linear-gradient(${dir}, ${c0}, ${c1})`;
      strips[i].bl.style.background = `linear-gradient(${isFwd ? '270deg' : '90deg'}, ${c0}, ${c1})`;
    }

    const castL = $('castLeft');
    const castR = $('castRight');
    const strength = (arch * 0.26).toFixed(3);
    if (isFwd) {
      castR.style.opacity = '1';
      castR.style.background = `linear-gradient(90deg, rgba(0,0,0,${strength}) 0%, transparent ${Math.round(35 + t * 50)}%)`;
      castL.style.opacity = String((Math.max(0, t - 0.35) * 0.6).toFixed(2));
      castL.style.background = `linear-gradient(270deg, rgba(0,0,0,${strength}) 0%, transparent 55%)`;
    } else {
      castL.style.opacity = '1';
      castL.style.background = `linear-gradient(270deg, rgba(0,0,0,${strength}) 0%, transparent ${Math.round(35 + t * 50)}%)`;
      castR.style.opacity = String((Math.max(0, t - 0.35) * 0.6).toFixed(2));
      castR.style.background = `linear-gradient(90deg, rgba(0,0,0,${strength}) 0%, transparent 55%)`;
    }
  }

  function clearCastShadows() { $('castLeft').style.opacity = '0'; $('castRight').style.opacity = '0'; }

  function nextTargetPage() {
    const total = state.book.page_count;
    if (state.singleMode) return Math.min(total, state.page + 1);
    if (state.page === 1) return Math.min(total, 2);
    const even = state.page % 2 === 0 ? state.page : state.page - 1;
    return even + 2 <= total ? even + 2 : state.page;
  }
  function prevTargetPage() {
    if (state.singleMode) return Math.max(1, state.page - 1);
    if (state.page <= 2) return 1;
    const even = state.page % 2 === 0 ? state.page : state.page - 1;
    return Math.max(1, even - 2);
  }

  // Critically damped spring-sigmoid physics solver (RK4 step)
  function stepFlipSpring(pos, vel, target, dt) {
    const accel = (p, v) => {
      const clampedDiff = Math.max(-2.2, Math.min(2.2, 10.5 * (p - target)));
      const force = 44 * (2 / (1 + Math.exp(clampedDiff)) - 1);
      return force - 10.2 * v;
    };
    const k1v = accel(pos, vel);
    const k1x = vel;
    const k2v = accel(pos + 0.5 * dt * k1x, vel + 0.5 * dt * k1v);
    const k2x = vel + 0.5 * dt * k1v;
    const k3v = accel(pos + 0.5 * dt * k2x, vel + 0.5 * dt * k2v);
    const k3x = vel + 0.5 * dt * k2v;
    const k4v = accel(pos + dt * k3x, vel + dt * k3v);
    const k4x = vel + dt * k3v;
    return [
      pos + (dt / 6) * (k1x + 2 * k2x + 2 * k3x + k4x),
      vel + (dt / 6) * (k1v + 2 * k2v + 2 * k3v + k4v),
    ];
  }

  async function animateSpringFlip(strips, startT, startVel, targetT, isFwd, gen = state.flipGen) {
    let t = startT;
    let v = startVel;
    let last = performance.now();
    return new Promise((resolve) => {
      function tick(now) {
        if (gen !== state.flipGen) { resolve(false); return; }
        const dt = Math.min(0.032, (now - last) / 1000);
        last = now;
        const subSteps = 3;
        const sdt = dt / subSteps;
        for (let s = 0; s < subSteps; s++) {
          [t, v] = stepFlipSpring(t, v, targetT, sdt);
        }
        const clamped = Math.max(0, Math.min(1, t));
        applyCurveProgress(strips, clamped, isFwd);
        if (Math.abs(targetT - t) < 0.006 && Math.abs(v) < 0.08) {
          applyCurveProgress(strips, targetT, isFwd);
          resolve(true);
        } else {
          requestAnimationFrame(tick);
        }
      }
      requestAnimationFrame(tick);
    });
  }

  async function prepareTurnSession(targetPage, isFwd) {
    const fromSingle = isBookVisuallySingle(state.page);
    const toSingle = isBookVisuallySingle(targetPage);

    if (!state.singleMode && (!fromSingle || !toSingle)) {
      const bookEl = $('book');
      bookEl.classList.remove('is-single');
      bookEl.style.width = `${state.pageW * 2}px`;
      state.bookW = state.pageW * 2;
    }

    const [curL, curR] = fromSingle ? [null, state.page] : getVisiblePages(state.page);
    const [nxtL, nxtR] = toSingle ? [null, targetPage] : getVisiblePages(targetPage);

    const frontPage = state.singleMode ? state.page : (isFwd ? curR : curL);
    const backPage = state.singleMode ? targetPage : (isFwd ? nxtL : nxtR);

    const [frontUrl, backUrl] = await Promise.all([
      getPageImageUrl(frontPage, false),
      getPageImageUrl(backPage, false),
    ]);

    if (state.singleMode) {
      if (isFwd) await renderSlot($('pageRight'), targetPage);
    } else if (!fromSingle && !toSingle) {
      if (isFwd) await renderSlot($('pageRight'), nxtR);
      else await renderSlot($('pageLeft'), nxtL);
    } else if (fromSingle && !toSingle) {
      await Promise.all([renderSlot($('pageLeft'), null), renderSlot($('pageRight'), nxtR)]);
    } else if (!fromSingle && toSingle) {
      if (targetPage === 1) await Promise.all([renderSlot($('pageLeft'), null), renderSlot($('pageRight'), 1)]);
      else await Promise.all([renderSlot($('pageLeft'), targetPage), renderSlot($('pageRight'), null)]);
    }

    const leafW = state.pageW;
    const leafH = state.pageH;
    const spineX = state.singleMode ? (isFwd ? 0 : leafW) : leafW;
    const strips = buildCurvedLeaf(frontUrl, backUrl, leafW, leafH, isFwd, spineX);
    $('curveStage').classList.remove('hidden');
    return { strips, targetPage, isFwd };
  }

  async function finishTurnSession(session, commit, gen = state.flipGen) {
    if (gen !== state.flipGen) return;
    if (commit) {
      playFlipSound('end');
      state.page = session.targetPage;
    }
    $('curveStage').classList.add('hidden');
    $('curveStage').innerHTML = '';
    clearCastShadows();
    await renderCurrentSpread();
    state.flipping = false;
  }

  async function flipTo(targetPage, direction = 'forward') {
    if (!state.book || state.flipping) return;
    targetPage = Math.max(1, Math.min(state.book.page_count, targetPage));
    if (targetPage === state.page) return;
    if (state.book3d) {
      await state.book3d.flipTo(targetPage, direction === 'forward');
      return;
    }

    const gen = ++state.flipGen;
    state.flipping = true;
    flushAnalytics();
    playFlipSound('start');

    const isFwd = direction === 'forward';
    const session = await prepareTurnSession(targetPage, isFwd);
    if (gen !== state.flipGen) return;
    const ok = await animateSpringFlip(session.strips, 0, 2.0, 1, isFwd, gen);
    if (ok) await finishTurnSession(session, true, gen);
  }

  function stepNext() { if (!state.book) return; const t = nextTargetPage(); if (t !== state.page) flipTo(t, 'forward'); }
  function stepPrev() { if (!state.book) return; const t = prevTargetPage(); if (t !== state.page) flipTo(t, 'backward'); }

  function buildBookmarks() {
    const el = $('panelBookmarks');
    const tabLi = $('tabBookmarksLi');
    el.innerHTML = '';
    const bms = state.book?.bookmarks || [];
    if (!bms.length) {
      if (tabLi) tabLi.classList.add('hidden');
      el.innerHTML = '';
      return;
    }
    if (tabLi) tabLi.classList.remove('hidden');
    bms.forEach((b) => {
      const btn = document.createElement('button');
      btn.className = 'bm-item';
      btn.style.paddingLeft = `${6 + (b.level || 0) * 12}px`;
      btn.innerHTML = `<span>${escapeHtml(b.title)}</span><span class="bm-pg">p.${b.page}</span>`;
      btn.addEventListener('click', () => {
        flipTo(b.page, b.page >= state.page ? 'forward' : 'backward');
        if ($('stage').clientWidth <= 500) {
          $('tocDrawer').classList.add('hidden');
          $('cmdToc').classList.remove('active');
        }
      });
      el.appendChild(btn);
    });
  }

  function buildThumbnails() {
    const el = $('panelThumbnails');
    el.innerHTML = '';
    if (!state.book) return;
    const grid = document.createElement('div');
    grid.className = 'thumb-grid';
    for (let p = 1; p <= state.book.page_count; p++) {
      const card = document.createElement('button');
      card.className = 'thumb-card';
      card.dataset.page = String(p);
      card.innerHTML = `<div style="min-height:80px"></div><span>${p}</span>`;
      card.addEventListener('click', () => {
        flipTo(p, p >= state.page ? 'forward' : 'backward');
        if ($('stage').clientWidth <= 500) {
          $('tocDrawer').classList.add('hidden');
          $('cmdToc').classList.remove('active');
        }
      });
      grid.appendChild(card);
    }
    el.appendChild(grid);
    highlightActiveThumb();
  }

  async function ensureThumbnailsRendered() {
    if (!state.book || state.thumbsLoadedFor === state.book.id) return;
    const seq = ++state.thumbsSeq;
    const bookId = state.book.id;
    state.thumbsLoadedFor = bookId;
    const cards = Array.from($('panelThumbnails').querySelectorAll('.thumb-card'));
    for (const card of cards) {
      if (seq !== state.thumbsSeq || !state.book || state.book.id !== bookId) return;
      if ($('tocDrawer').classList.contains('hidden')) {
        // Resume cleanly next time TOC opens
        state.thumbsLoadedFor = null;
        return;
      }
      if (card.firstChild && card.firstChild.querySelector && card.firstChild.querySelector('img')) continue;
      const p = Number(card.dataset.page);
      const url = await getPageImageUrl(p, true);
      if (seq !== state.thumbsSeq || !state.book || state.book.id !== bookId) return;
      if (url && card.firstChild) {
        card.firstChild.innerHTML = `<img src="${url}" alt="Page ${p}" loading="lazy" />`;
      }
      await new Promise((r) => setTimeout(r, IS_LOW_MEM ? 28 : 10));
    }
  }

  function highlightActiveThumb() {
    const vis = getVisiblePages(state.page);
    $('panelThumbnails').querySelectorAll('.thumb-card').forEach((card) => {
      card.classList.toggle('active', vis.includes(Number(card.dataset.page)));
    });
  }

  let searchDebounce = null;
  let searchSeq = 0;
  function handleSearchInput() {
    clearTimeout(searchDebounce);
    searchDebounce = setTimeout(async () => {
      const seq = ++searchSeq;
      const q = $('searchInput').value.trim();
      const box = $('searchResults');
      if (!q || !state.book) { box.innerHTML = '<p class="muted" style="padding:6px">Enter text to search.</p>'; return; }
      const bookId = state.book.id;
      box.innerHTML = '<p class="muted" style="padding:6px">Searching…</p>';
      try {
        const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/search?q=${encodeURIComponent(q)}`);
        const hits = res.ok ? await res.json() : [];
        if (seq !== searchSeq || !state.book || state.book.id !== bookId) return;
        if (!hits.length) { box.innerHTML = `<p class="muted" style="padding:6px">No results for "${escapeHtml(q)}".</p>`; return; }
        box.innerHTML = '';
        hits.forEach((h) => {
          const item = document.createElement('div');
          item.className = 'search-hit';
          item.innerHTML = `<strong>Page ${h.page}</strong> <span class="muted">(${h.count})</span><p>${escapeHtml(h.snippet)}</p>`;
          item.addEventListener('click', () => {
            flipTo(h.page, h.page >= state.page ? 'forward' : 'backward');
            if ($('stage').clientWidth <= 500) {
              $('tocDrawer').classList.add('hidden');
              $('cmdToc').classList.remove('active');
            }
          });
          box.appendChild(item);
        });
      } catch (_) {
        if (seq === searchSeq) box.innerHTML = '<p class="muted" style="padding:6px">Search failed.</p>';
      }
    }, 180);
  }

  function renderLibraryGrid() {
    const grid = $('libraryGrid');
    grid.innerHTML = '';
    state.books.forEach((b) => {
      const card = document.createElement('div');
      card.className = 'lib-card';
      const isCur = state.book && state.book.id === b.id;
      card.innerHTML = `
        <div class="lib-cover">${b.has_server_svg ? `<img src="/api/books/${encodeURIComponent(b.id)}/page/1.svg" alt="" loading="lazy"/>` : ''}</div>
        <div class="lib-info">
          <strong title="${escapeHtml(b.title)}">${escapeHtml(b.title)}</strong>
          <span>${b.format.toUpperCase()} · ${b.page_count} pages · ${formatBytes(b.file_size)}</span>
          <div class="lib-actions">
            <span style="font-size:11px;font-weight:700;color:${isCur ? '#000' : '#777'}">${isCur ? 'OPEN' : 'Open →'}</span>
            ${b.format !== 'demo' ? `<button class="del-btn" data-del="${escapeHtml(b.id)}">Delete</button>` : ''}
          </div>
        </div>`;
      card.addEventListener('click', (e) => {
        if (e.target.dataset.del) { e.stopPropagation(); deleteBook(e.target.dataset.del); return; }
        $('libraryModal').classList.add('hidden');
        openBook(b.id, 1);
      });
      grid.appendChild(card);
    });
  }

  async function deleteBook(id) {
    try {
      const res = await fetch(`/api/books/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        showToast(err.error || 'Delete failed');
        return;
      }
      showToast('Deleted');
      await fetchBooks();
      if (state.book && state.book.id === id) {
        if (state.autoPlayTimer) {
          clearInterval(state.autoPlayTimer);
          state.autoPlayTimer = null;
          $('stPlay').textContent = 'OFF';
        }
        if (state.books.length) openBook(state.books[0].id, 1);
      }
    } catch (_) {
      showToast('Delete failed');
    }
  }

  async function uploadFile(file) {
    if (!file) return;
    const status = $('uploadStatus');
    status.classList.remove('hidden', 'err');
    status.textContent = `Processing ${file.name}…`;
    $('libraryModal').classList.remove('hidden');
    try {
      const form = new FormData();
      form.append('file', file);
      const res = await fetch('/api/upload', { method: 'POST', body: form });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Upload failed (${res.status})`);
      status.textContent = `Ready: ${data.title} (${data.page_count} pages)`;
      await fetchBooks();
      setTimeout(() => {
        $('libraryModal').classList.add('hidden');
        status.classList.add('hidden');
        openBook(data.id, 1);
      }, 380);
    } catch (err) {
      status.classList.add('err');
      status.textContent = `Error: ${err.message}`;
    }
  }

  function applyArrowStyle() {
    const set = ARROW_SVGS[state.arrowStyle] || ARROW_SVGS.chevron;
    $('btnSidePrev').innerHTML = `<svg viewBox="0 0 24 24" width="44" height="44">${set.l}</svg>`;
    $('btnSideNext').innerHTML = `<svg viewBox="0 0 24 24" width="44" height="44">${set.r}</svg>`;
  }

  function bindStageGestures() {
    const stage = $('stage');
    const cam = $('bookCamera');
    let pStart = null;
    let panOrigin = { x: 0, y: 0 };
    let pinchDist = 0;
    let pinchScale = 0;
    let dragTurn = null; // live interactive corner/page drag session
    let dragMoved = false;
    const pts = new Map();

    stage.addEventListener('pointerdown', (e) => {
      if (e.target.closest('.tbox, .float-wnd, .hbtn, .corner-tools, .notes-banner')) return;
      if (state.book3d && e.target.closest('#webglStage')) return;
      pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pts.size === 2) {
        const [a, b] = Array.from(pts.values());
        pinchDist = Math.hypot(a.x - b.x, a.y - b.y);
        pinchScale = state.scaleIdx;
        pStart = null;
        if (dragTurn) {
          dragTurn = null;
          cancelCssFlip();
          renderCurrentSpread();
        }
        return;
      }
      pStart = { x: e.clientX, y: e.clientY, t: Date.now(), lastX: e.clientX, lastT: Date.now(), vx: 0 };
      dragMoved = false;
      panOrigin = { x: state.panX, y: state.panY };
      if (state.scaleIdx > 0) cam.classList.add('dragging');
    });

    stage.addEventListener('pointermove', async (e) => {
      if (!pts.has(e.pointerId)) return;
      pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pts.size === 2 && pinchDist > 0) {
        const [a, b] = Array.from(pts.values());
        const d = Math.hypot(a.x - b.x, a.y - b.y);
        const next = Math.max(0, Math.min(SCALE_LEVELS.length - 1, pinchScale + Math.round((d / pinchDist - 1) * 4)));
        if (next !== state.scaleIdx) { state.scaleIdx = next; applyCameraTransform(); updateControlsUI(); }
        return;
      }
      if (!pStart) return;

      const dx = e.clientX - pStart.x;
      const dy = e.clientY - pStart.y;
      const now = Date.now();
      const ddt = Math.max(8, now - pStart.lastT);
      pStart.vx = (e.clientX - pStart.lastX) / ddt;
      pStart.lastX = e.clientX;
      pStart.lastT = now;

      if (Math.abs(dx) > 6 || Math.abs(dy) > 6) dragMoved = true;

      // Pan when zoomed in
      if (state.scaleIdx > 0) {
        state.panX = panOrigin.x + dx;
        state.panY = panOrigin.y + dy;
        applyCameraTransform();
        return;
      }

      // Real-time interactive drag-to-curl page turning (CSS fallback only; WebGL handles its own)
      if (!state.book || state.book3d || !dragMoved) return;
      if (!dragTurn && !state.flipping && Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy)) {
        const wantFwd = state.rtl ? dx > 0 : dx < 0;
        const target = wantFwd ? nextTargetPage() : prevTargetPage();
        if (target !== state.page) {
          const gen = ++state.flipGen;
          state.flipping = true;
          flushAnalytics();
          playFlipSound('start');
          dragTurn = { pending: true, progress: 0, isFwd: wantFwd, target, gen };
          const session = await prepareTurnSession(target, wantFwd);
          if (gen !== state.flipGen) return;
          if (dragTurn && dragTurn.gen === gen) {
            dragTurn.session = session;
            dragTurn.pending = false;
            applyCurveProgress(session.strips, dragTurn.progress, wantFwd);
          } else {
            // Pointer already lifted before async prep finished
            const ok = await animateSpringFlip(session.strips, 0, 2.0, 1, wantFwd, gen);
            if (ok) await finishTurnSession(session, true, gen);
          }
        }
      }
      if (dragTurn && !dragTurn.pending && dragTurn.session) {
        const span = Math.max(160, state.pageW * 1.15);
        const dirSign = state.rtl ? 1 : -1;
        const signed = (dragTurn.isFwd ? dx : -dx) * dirSign;
        const t = Math.max(0.01, Math.min(0.99, signed / span));
        dragTurn.progress = t;
        applyCurveProgress(dragTurn.session.strips, t, dragTurn.isFwd);
      }
    });

    const endPtr = async (e) => {
      if (!pts.has(e.pointerId)) return;
      if (dragTurn) {
        const active = dragTurn;
        dragTurn = null;
        const dirSign = state.rtl ? 1 : -1;
        const fwdVx = pStart ? pStart.vx * dirSign : 0;
        const fastFlick = active.isFwd ? fwdVx > 0.45 : fwdVx < -0.45;
        if (!active.pending && active.session) {
          const commit = active.progress > 0.36 || fastFlick;
          const curT = active.progress;
          const ok = await animateSpringFlip(active.session.strips, curT, commit ? 1.8 : -1.8, commit ? 1 : 0, active.isFwd, active.gen);
          if (ok) await finishTurnSession(active.session, commit, active.gen);
        }
      } else if (pStart && !dragMoved && state.scaleIdx === 0) {
        // Simple tap/click on outer edge zones turns page
        if (e.target.closest('#cornerPrev')) (state.rtl ? stepNext() : stepPrev());
        else if (e.target.closest('#cornerNext')) (state.rtl ? stepPrev() : stepNext());
      } else if (pStart && pts.size === 1 && state.scaleIdx === 0) {
        const dx = e.clientX - pStart.x;
        const dy = e.clientY - pStart.y;
        const dt = Date.now() - pStart.t;
        if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.25 && dt < 650) {
          if (dx < 0) (state.rtl ? stepPrev() : stepNext());
          else (state.rtl ? stepNext() : stepPrev());
        }
      }
      pts.delete(e.pointerId);
      if (pts.size < 2) pinchDist = 0;
      pStart = null;
      cam.classList.remove('dragging');
    };
    stage.addEventListener('pointerup', endPtr);
    stage.addEventListener('pointercancel', endPtr);

    $('bookViewport').addEventListener('dblclick', (e) => {
      if (e.target.closest('.edge-hit')) return;
      state.scaleIdx = state.scaleIdx === 0 ? 2 : 0;
      if (state.scaleIdx === 0) { state.panX = 0; state.panY = 0; }
      applyCameraTransform();
      updateControlsUI();
    });

    stage.addEventListener('wheel', (e) => {
      if (e.target.closest('.float-wnd, .notes-banner')) return;
      e.preventDefault();
      if (state.wheelMode === 'zoom') {
        if (e.deltaY < 0 && state.scaleIdx < SCALE_LEVELS.length - 1) state.scaleIdx++;
        else if (e.deltaY > 0 && state.scaleIdx > 0) state.scaleIdx--;
        applyCameraTransform();
        updateControlsUI();
      } else {
        if (e.deltaY > 0) stepNext();
        else stepPrev();
      }
    }, { passive: false });

    let dc = 0;
    window.addEventListener('dragenter', (e) => { if (e.dataTransfer?.types?.includes('Files')) { dc++; $('dropOverlay').classList.remove('hidden'); } });
    window.addEventListener('dragleave', () => { dc = Math.max(0, dc - 1); if (!dc) $('dropOverlay').classList.add('hidden'); });
    window.addEventListener('dragover', (e) => e.preventDefault());
    window.addEventListener('drop', (e) => {
      e.preventDefault(); dc = 0; $('dropOverlay').classList.add('hidden');
      const f = e.dataTransfer?.files?.[0];
      if (f) uploadFile(f);
    });
  }

  function bindTocDrag() {
    const h = $('tocDragHandle');
    const w = $('tocDrawer');
    let d = null;
    h.addEventListener('mousedown', (e) => {
      if (e.target.closest('button') || $('stage').clientWidth <= 500) return;
      const r = w.getBoundingClientRect();
      const s = $('stage').getBoundingClientRect();
      d = { ox: e.clientX - r.left, oy: e.clientY - r.top, sx: s.left, sy: s.top };
    });
    window.addEventListener('mousemove', (e) => {
      if (!d) return;
      w.style.left = `${Math.max(4, e.clientX - d.sx - d.ox)}px`;
      w.style.top = `${Math.max(4, e.clientY - d.sy - d.oy)}px`;
    });
    window.addEventListener('mouseup', () => { d = null; });
  }

  function bindUI() {
    applyArrowStyle();

    // Prevent stage gesture handlers from ever swallowing toolbar taps/clicks
    const tb = $('toolbar');
    if (tb) {
      tb.addEventListener('pointerdown', (e) => e.stopPropagation());
      tb.addEventListener('touchstart', (e) => e.stopPropagation(), { passive: true });
      tb.addEventListener('mousedown', (e) => e.stopPropagation());
    }

    $('btnSidePrev').addEventListener('click', () => (state.rtl ? stepNext() : stepPrev()));
    $('btnSideNext').addEventListener('click', () => (state.rtl ? stepPrev() : stepNext()));
    $('cmdBackward').addEventListener('click', stepPrev);
    $('cmdForward').addEventListener('click', stepNext);
    const setSettingsOpen = (open) => {
      $('settingsMenu').classList.toggle('hidden', !open);
      $('cornerTools').classList.toggle('menu-open', open);
    };
    $('cmdFastBackward').addEventListener('click', () => { setSettingsOpen(false); flipTo(1, 'backward'); });
    $('cmdFastForward').addEventListener('click', () => { setSettingsOpen(false); state.book && flipTo(state.book.page_count, 'forward'); });

    let lastInpJump = { page: -1, at: 0 };
    const jumpFromInput = (raw) => {
      const n = parseInt(raw, 10);
      if (Number.isNaN(n) || !state.book) {
        if (state.book) $('inpPage').value = String(state.page);
        return;
      }
      const clamped = Math.max(1, Math.min(state.book.page_count, n));
      if (clamped === state.page) {
        $('inpPage').value = String(state.page);
        return;
      }
      const now = Date.now();
      if (clamped === lastInpJump.page && now - lastInpJump.at < 200) return;
      lastInpJump = { page: clamped, at: now };
      flipTo(clamped, clamped >= state.page ? 'forward' : 'backward');
    };
    $('inpPage').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        jumpFromInput(e.target.value);
        e.target.blur();
      }
    });
    $('inpPage').addEventListener('change', (e) => {
      jumpFromInput(e.target.value);
    });

    $('cmdZoomIn').addEventListener('click', () => { if (state.scaleIdx < SCALE_LEVELS.length - 1) { state.scaleIdx++; applyCameraTransform(); updateControlsUI(); } });
    $('cmdZoomOut').addEventListener('click', () => { if (state.scaleIdx > 0) { state.scaleIdx--; applyCameraTransform(); updateControlsUI(); } });
    $('cmdDefaultZoom').addEventListener('click', () => { state.scaleIdx = 0; state.panX = 0; state.panY = 0; applyCameraTransform(); updateControlsUI(); });

    $('cmdSave').addEventListener('click', () => {
      if (!state.book) return;
      if (state.book.format === 'demo') {
        showToast('Upload a PDF or PPTX to download');
        return;
      }
      const a = document.createElement('a');
      a.href = `/api/books/${encodeURIComponent(state.book.id)}/file`;
      a.download = state.book.filename;
      a.click();
    });
    $('cmdPrint').addEventListener('click', () => { setSettingsOpen(false); window.print(); });
    $('cmdFullScreen').addEventListener('click', () => {
      try {
        if (!document.fullscreenElement) {
          const fn = document.documentElement.requestFullscreen || document.documentElement.webkitRequestFullscreen;
          if (fn) {
            const res = fn.call(document.documentElement);
            if (res && res.catch) res.catch(() => showToast('Fullscreen not available here'));
          } else {
            showToast('Fullscreen not supported');
          }
        } else {
          const ex = document.exitFullscreen || document.webkitExitFullscreen;
          if (ex) ex.call(document).catch(() => {});
        }
      } catch (_) {
        showToast('Fullscreen not available here');
      }
    });

    const switchTocTab = (tab) => {
      document.querySelectorAll('.toc-tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === tab));
      $('panelBookmarks').classList.toggle('hidden', tab !== 'bookmarks');
      $('panelThumbnails').classList.toggle('hidden', tab !== 'thumbnails');
      $('panelSearch').classList.toggle('hidden', tab !== 'search');
      if (tab === 'thumbnails') ensureThumbnailsRendered();
      if (tab === 'search') setTimeout(() => $('searchInput').focus(), 60);
    };
    const toggleToc = (tab) => {
      const d = $('tocDrawer');
      const hasBookmarks = (state.book?.bookmarks || []).length > 0;
      const defaultTab = hasBookmarks ? 'bookmarks' : 'thumbnails';
      if (tab) {
        d.classList.remove('hidden');
        switchTocTab(tab);
      } else {
        const opening = d.classList.contains('hidden');
        d.classList.toggle('hidden');
        if (opening) switchTocTab(defaultTab);
      }
      $('cmdToc').classList.toggle('active', !d.classList.contains('hidden'));
    };
    $('cmdToc').addEventListener('click', () => toggleToc());
    $('cmdSearchIcon').addEventListener('click', () => { setSettingsOpen(false); toggleToc('search'); });
    $('cmdCloseToc').addEventListener('click', () => {
      $('tocDrawer').classList.add('hidden');
      $('cmdToc').classList.remove('active');
    });
    document.querySelectorAll('.toc-tab').forEach((t) => t.addEventListener('click', () => switchTocTab(t.dataset.tab)));
    $('searchInput').addEventListener('input', handleSearchInput);

    $('cmdSettings').addEventListener('click', (e) => {
      e.stopPropagation();
      setSettingsOpen($('settingsMenu').classList.contains('hidden'));
    });
    document.addEventListener('click', (e) => { if (!e.target.closest('.dropup-top, .dropup')) setSettingsOpen(false); });

    $('cmdSinglePage').addEventListener('click', () => { state.manualModeOverride = !state.singleMode; updateLayoutAndRender(); showToast(state.singleMode ? 'Single page' : 'Double spread'); });
    $('cmdAutoPlay').addEventListener('click', () => {
      if (state.autoPlayTimer) { clearInterval(state.autoPlayTimer); state.autoPlayTimer = null; $('stPlay').textContent = 'OFF'; }
      else {
        $('stPlay').textContent = 'ON';
        state.autoPlayTimer = setInterval(() => {
          if (!state.book || state.book.page_count <= 1) return;
          if (nextTargetPage() === state.page) flipTo(1, 'backward');
          else stepNext();
        }, 3500);
      }
    });
    $('optSound').addEventListener('click', () => { state.sound = !state.sound; $('stSound').textContent = state.sound ? 'ON' : 'OFF'; });
    $('optWheelMode').addEventListener('click', () => { state.wheelMode = state.wheelMode === 'zoom' ? 'flip' : 'zoom'; $('stWheel').textContent = state.wheelMode === 'zoom' ? 'Zoom' : 'Flip'; });
    $('optRtl').addEventListener('click', () => { state.rtl = !state.rtl; $('stRtl').textContent = state.rtl ? 'ON' : 'OFF'; renderCurrentSpread(); });
    $('optSmartPan').addEventListener('click', () => { state.smartPan = !state.smartPan; $('stPan').textContent = state.smartPan ? 'ON' : 'OFF'; applyCameraTransform(); });
    $('optNotes').addEventListener('click', () => { state.showNotes = !state.showNotes; $('stNotes').textContent = state.showNotes ? 'ON' : 'OFF'; updateNotesBanner(); });
    $('btnCloseNotes').addEventListener('click', () => { state.showNotes = false; $('stNotes').textContent = 'OFF'; updateNotesBanner(); });

    $('cmdLightingUp').addEventListener('click', () => {
      state.lightIdx = Math.min(LIGHT_LEVELS.length - 1, state.lightIdx + 1);
      const v = LIGHT_LEVELS[state.lightIdx];
      const bookEl = $('book');
      if (bookEl) bookEl.style.filter = Math.abs(v - 1) < 0.01 ? '' : `brightness(${v})`;
      if (state.book3d) state.book3d.setLighting(v);
      $('stLight').textContent = `${Math.round(v * 100)}%`;
    });
    $('cmdLightingDown').addEventListener('click', () => {
      state.lightIdx = Math.max(0, state.lightIdx - 1);
      const v = LIGHT_LEVELS[state.lightIdx];
      const bookEl = $('book');
      if (bookEl) bookEl.style.filter = Math.abs(v - 1) < 0.01 ? '' : `brightness(${v})`;
      if (state.book3d) state.book3d.setLighting(v);
      $('stLight').textContent = `${Math.round(v * 100)}%`;
    });
    $('selArrowStyle').addEventListener('change', (e) => { state.arrowStyle = e.target.value; applyArrowStyle(); });
    $('optTheme').addEventListener('click', () => {
      state.themeIdx = (state.themeIdx + 1) % THEMES.length;
      const t = THEMES[state.themeIdx];
      document.body.className = `bg-${t}`;
      $('stTheme').textContent = THEME_LABELS[t];
    });

    $('optShare').addEventListener('click', () => {
      setSettingsOpen(false);
      $('shareLinkInput').value = window.location.href;
      $('shareWnd').classList.remove('hidden');
    });
    $('btnCloseShare').addEventListener('click', () => $('shareWnd').classList.add('hidden'));
    $('btnCopyShare').addEventListener('click', async () => {
      try { await navigator.clipboard.writeText($('shareLinkInput').value); }
      catch { $('shareLinkInput').select(); document.execCommand('copy'); }
      showToast('Link copied');
    });
    $('btnShareWhatsapp').addEventListener('click', () => {
      const u = encodeURIComponent($('shareLinkInput').value);
      window.open(`https://wa.me/?text=${u}`, '_blank', 'noopener');
    });
    $('btnShareEmail').addEventListener('click', () => {
      const subj = encodeURIComponent(state.book?.title || 'FlipBook');
      const body = encodeURIComponent($('shareLinkInput').value);
      window.location.href = `mailto:?subject=${subj}&body=${body}`;
    });

    $('optStats').addEventListener('click', async () => {
      setSettingsOpen(false);
      if (!state.book) return;
      flushAnalytics();
      try {
        const res = await fetch(`/api/books/${encodeURIComponent(state.book.id)}/analytics`);
        if (!res.ok) throw new Error('Failed to load stats');
        const s = await res.json();
        const rows = Object.entries(s.page_time_seconds || {}).sort((a, b) => Number(a[0]) - Number(b[0]));
        const total = rows.reduce((a, [, v]) => a + Number(v), 0);
        const maxS = Math.max(1, ...rows.map(([, v]) => Number(v)));
        $('statsBody').innerHTML = `
          <div class="stat-grid">
            <div class="stat-box"><strong>${s.total_views || 0}</strong><span>Views</span></div>
            <div class="stat-box"><strong>${total}s</strong><span>Read Time</span></div>
          </div>
          <div class="stat-bars">
            ${rows.length ? rows.map(([p, v]) => `
              <div class="stat-row">
                <span style="width:48px">Page ${p}</span>
                <div class="stat-bar-bg"><div class="stat-bar-fill" style="width:${Math.round((v / maxS) * 100)}%"></div></div>
                <span style="width:32px;text-align:right">${v}s</span>
              </div>`).join('') : '<p class="muted">Flip pages to track reading time.</p>'}
          </div>`;
        $('statsModal').classList.remove('hidden');
      } catch (_) {
        showToast('Stats unavailable');
      }
    });
    $('btnCloseStats').addEventListener('click', () => $('statsModal').classList.add('hidden'));

    const openLib = () => { fetchBooks(); $('libraryModal').classList.remove('hidden'); };
    $('btnLibrary').addEventListener('click', openLib);
    $('btnUploadTop').addEventListener('click', openLib);
    $('btnCloseLibrary').addEventListener('click', () => $('libraryModal').classList.add('hidden'));
    $('fileInput').addEventListener('change', (e) => uploadFile(e.target.files?.[0]));
    document.querySelectorAll('.modal-backdrop').forEach((m) => m.addEventListener('click', (e) => { if (e.target === m) m.classList.add('hidden'); }));

    document.querySelectorAll('.vp-chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.vp-chip').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        state.viewportSim = btn.dataset.vp;
        state.manualModeOverride = null;
        $('simFrame').setAttribute('data-vp', state.viewportSim);
        setTimeout(() => updateLayoutAndRender(), 260);
      });
    });

    window.addEventListener('keydown', (e) => {
      if (e.target.matches('input, textarea, select')) return;
      if (e.key === 'ArrowRight') state.rtl ? stepPrev() : stepNext();
      else if (e.key === 'ArrowLeft') state.rtl ? stepNext() : stepPrev();
      else if (e.key === 'Home') flipTo(1, 'backward');
      else if (e.key === 'End' && state.book) flipTo(state.book.page_count, 'forward');
      else if (e.key === '+' || e.key === '=') $('cmdZoomIn').click();
      else if (e.key === '-') $('cmdZoomOut').click();
      else if (e.key === '0') $('cmdDefaultZoom').click();
      else if (e.key.toLowerCase() === 'f') $('cmdFullScreen').click();
      else if (e.key.toLowerCase() === 's') $('cmdSinglePage').click();
      else if (e.key === '/') { e.preventDefault(); toggleToc('search'); }
      else if (e.key === 'Escape') {
        $('tocDrawer').classList.add('hidden');
        $('cmdToc').classList.remove('active');
        $('shareWnd').classList.add('hidden');
        setSettingsOpen(false);
        document.querySelectorAll('.modal-backdrop').forEach((m) => m.classList.add('hidden'));
      }
    });

    let rz;
    window.addEventListener('resize', () => { clearTimeout(rz); rz = setTimeout(() => updateLayoutAndRender(), 90); });
    window.addEventListener('orientationchange', () => setTimeout(() => updateLayoutAndRender(), 180));
    window.addEventListener('beforeunload', flushAnalytics);

    window.addEventListener('book3d-ready', () => {
      if (state.book && !state.book3d) {
        const b3d = ensureBook3D();
        if (b3d) {
          state.singleMode = isForcedSingleViewport();
          b3d.singleMode = state.singleMode;
          b3d.rtl = state.rtl;
          b3d.setBook(state.book, state.page);
          b3d.setLighting(LIGHT_LEVELS[state.lightIdx] || 1.0);
          b3d.setZoomPan(SCALE_LEVELS[state.scaleIdx] || 0.95, state.panX, state.panY);
        }
      }
    });

    window.addEventListener('pdfjs-ready', async () => {
      if (state.book && state.book.format === 'pdf' && !state.pdfDoc) {
        try {
          state.pdfDoc = await window.pdfjsLib.getDocument({
            url: `/api/books/${encodeURIComponent(state.book.id)}/file`,
            rangeChunkSize: 65536,
          }).promise;
          clearUrlCache(state.pageUrlCache);
          clearUrlCache(state.thumbCache);
          state.thumbsLoadedFor = null;
          state.thumbsSeq++;
          if (state.book3d) state.book3d.clearTexCache();
          renderCurrentSpread();
        } catch (_) {}
      }
    });

    bindStageGestures();
    bindTocDrag();
  }

  function escapeHtml(s) {
    return String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function formatBytes(n) {
    if (!n) return '0 B';
    const u = ['B', 'KB', 'MB', 'GB'];
    let i = 0, v = n;
    while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
    return `${v.toFixed(v >= 10 || i === 0 ? 0 : 1)} ${u[i]}`;
  }

  async function init() {
    bindUI();
    await fetchBooks();
    const m = window.location.pathname.match(/^\/view\/([^/?#]+)/);
    const pg = parseInt(new URLSearchParams(window.location.search).get('page') || '1', 10) || 1;
    let reqId = null;
    if (m) {
      try { reqId = decodeURIComponent(m[1]); } catch (_) {}
    }
    const start = (reqId && state.books.find((b) => b.id === reqId)) || state.books[0];
    if (start) await openBook(start.id, pg);
  }

  init();
})();
