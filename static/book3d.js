/* Crisp, responsive WebGL 3D curved-sheet flipbook engine.
   Always maintains the full open 2-page book geometry:
   - Desktop / Landscape: centers full spread (closed front/back covers centered).
   - Mobile / Portrait: camera smoothly glides across the active left/right page,
     peeking adjacent page edges, sliding between facing pages and curling 3D leaves across spreads.
   Zero per-frame allocations, closed-form spline math, high-res CanvasTexture, on-demand 60 FPS. */

export class Book3DEngine {
  constructor(THREE, container, callbacks) {
    this.THREE = THREE;
    this.container = container;
    this.cb = callbacks || {};

    this.lowMem = Boolean(
      (typeof navigator !== 'undefined' && navigator.deviceMemory && navigator.deviceMemory <= 4) ||
      (typeof window !== 'undefined' && Math.min(window.screen?.width || 999, window.screen?.height || 999) <= 500)
    );
    this.resX = this.lowMem ? 14 : 20;
    this.resZ = this.lowMem ? 6 : 10;
    this.wave = 0.55;
    this.cornerFlex = 0.5;
    this.cornerBend = 11;
    this.cornerDev = 0.25;

    this.bookW = 0.21;
    this.bookH = 0.297;
    this.thickness = 0.008;
    this.aspect = 0.21 / 0.297;

    this.totalPages = 1;
    this.page = 1;
    this.singleMode = false;
    this.rtl = false;
    this.lightLevel = 1.0;

    this.texCache = new Map();
    this.maxCachedTex = this.lowMem ? 6 : 12;
    this.whiteTex = this.makeWhiteTexture();

    // Scratch buffers (zero GC pauses during animation)
    this._profX = new Float32Array(this.resX);
    this._profY = new Float32Array(this.resX);
    this._lrX = new Float32Array(this.resX);
    this._lrY = new Float32Array(this.resX);
    this._cpX = new Float32Array(5);
    this._cpY = new Float32Array(5);
    this._tmpVec = new THREE.Vector3();
    this._axisVec = new THREE.Vector3();

    this.anim = null;      // { mode: 'flip' | 'slide', ... }
    this.hoverSide = 0;
    this.hoverHeight = 0;
    this.hoverTarget = 0;
    this.dragState = null;

    this.scale = 1.0;
    this.panX = 0;
    this.panY = 0;
    this._dirty = true;
    this._refreshSeq = 0;
    this._camX = 0;
    this._lastW = 0;
    this._lastH = 0;
    this._lastCamKey = '';
    this._raf = 0;
    this._lastLoopTs = 0;

    this.initScene();
    this.buildControlSplines();
    this.buildMeshes();
    this.bindEvents();
    this.markDirty();
  }

  markDirty() {
    if (this._lost) return;
    this._dirty = true;
    this.ensureLoop();
  }

  ensureLoop() {
    if (this._lost || this._raf) return;
    this._lastLoopTs = performance.now();
    this._raf = requestAnimationFrame(this._loopFn);
  }

  releaseTex(tex) {
    if (!tex || tex === this.whiteTex) return;
    const img = tex.image;
    tex.dispose();
    if (img && typeof img.width === 'number' && typeof img.getContext === 'function') {
      img.width = 0;
      img.height = 0;
    }
  }

  makeWhiteTexture() {
    const c = document.createElement('canvas');
    c.width = 2; c.height = 2;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, 2, 2);
    const t = new this.THREE.CanvasTexture(c);
    t.colorSpace = this.THREE.SRGBColorSpace;
    return t;
  }

  makeSoftShadowTexture() {
    const c = document.createElement('canvas');
    c.width = 256; c.height = 256;
    const ctx = c.getContext('2d');
    const g = ctx.createRadialGradient(128, 128, 42, 128, 128, 124);
    g.addColorStop(0, 'rgba(0,0,0,0.18)');
    g.addColorStop(0.65, 'rgba(0,0,0,0.08)');
    g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 256, 256);
    return new this.THREE.CanvasTexture(c);
  }

  makePaperEdgeTexture() {
    const c = document.createElement('canvas');
    c.width = 64; c.height = 32;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#f5f4f1';
    ctx.fillRect(0, 0, 64, 32);
    for (let y = 0; y < 32; y += 2) {
      ctx.fillStyle = y % 4 === 0 ? '#dbd8d0' : '#eceae4';
      ctx.fillRect(0, y, 64, 1);
    }
    const t = new this.THREE.CanvasTexture(c);
    t.colorSpace = this.THREE.SRGBColorSpace;
    return t;
  }

  makeCurlShadowTexture() {
    const c = document.createElement('canvas');
    c.width = 128; c.height = 8;
    const ctx = c.getContext('2d');
    const g = ctx.createLinearGradient(0, 0, 128, 0);
    g.addColorStop(0.0, 'rgba(0,0,0,0)');
    g.addColorStop(0.35, 'rgba(0,0,0,0.08)');
    g.addColorStop(0.50, 'rgba(0,0,0,0.22)');
    g.addColorStop(0.65, 'rgba(0,0,0,0.08)');
    g.addColorStop(1.0, 'rgba(0,0,0,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 128, 8);
    return new this.THREE.CanvasTexture(c);
  }

  initScene() {
    const THREE = this.THREE;
    this.scene = new THREE.Scene();

    const w = this.container.clientWidth || window.innerWidth;
    const h = this.container.clientHeight || window.innerHeight;
    this._lastW = w;
    this._lastH = h;
    this.camera = new THREE.PerspectiveCamera(30, w / h, 0.02, 20);
    this.camera.up.set(0, 0, -1);

    this.renderer = new THREE.WebGLRenderer({
      alpha: true,
      antialias: !this.lowMem,
      powerPreference: 'default',
      failIfMajorPerformanceCaveat: false,
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, this.lowMem ? 1.5 : 2.0));
    this.renderer.setSize(w, h);
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.shadowMap.enabled = false;

    this.canvas = this.renderer.domElement;
    this.canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:block;touch-action:none;';
    this._onContextLost = (e) => {
      e.preventDefault();
      this._lost = true;
      cancelAnimationFrame(this._raf);
      this._raf = 0;
      if (this.cb.onContextLost) this.cb.onContextLost();
    };
    this.canvas.addEventListener('webglcontextlost', this._onContextLost, false);
    this.container.appendChild(this.canvas);

    // Bright, crisp editorial lighting (preserves exact PDF/brochure colors!)
    this.ambient = new THREE.AmbientLight(0xffffff, 0.96);
    this.scene.add(this.ambient);

    this.keyLight = new THREE.DirectionalLight(0xffffff, 0.28);
    this.keyLight.position.set(-0.2, 2.4, 0.35);
    this.scene.add(this.keyLight);

    this.bookGroup = new THREE.Group();
    this.scene.add(this.bookGroup);

    // Subtle soft desk contact shadow (no ugly black hardcover rim)
    this.contactShadow = new THREE.Mesh(
      new THREE.PlaneGeometry(1, 1),
      new THREE.MeshBasicMaterial({ map: this.makeSoftShadowTexture(), transparent: true, opacity: 0.78, depthWrite: false })
    );
    this.contactShadow.rotation.x = -Math.PI / 2;
    this.contactShadow.position.set(0, -0.009, 0.008);
    this.contactShadow.renderOrder = 0;
    this.bookGroup.add(this.contactShadow);

    this.curlShadow = new THREE.Mesh(
      new THREE.PlaneGeometry(1, 1),
      new THREE.MeshBasicMaterial({ map: this.makeCurlShadowTexture(), transparent: true, opacity: 0, depthWrite: false })
    );
    this.curlShadow.rotation.x = -Math.PI / 2;
    this.curlShadow.position.y = 0.006;
    this.curlShadow.renderOrder = 3;
    this.curlShadow.visible = false;
    this.bookGroup.add(this.curlShadow);

    this.raycaster = new THREE.Raycaster();
    this.ndc = new THREE.Vector2();
  }

  buildControlSplines() {
    this.kfX = [
      [0, 0.25, 0.5, 0.75, 1.0],
      [0, 0.2482, 0.4997, 0.75, 1.0],
      [0, 0.2428, 0.4989, 0.75, 1.0],
      [0, 0.125, 0.3214, 0.566, 0.8192],
      [0, 0, 0, 0, 0],
    ];
    this.kfY = [
      [0, 0, 0, 0, 0],
      [0, 0.03, 0.0166, 0.0033, 0.0001],
      [0, 0.0596, 0.0331, 0.0065, 0.0002],
      [0, 0.2165, 0.383, 0.492, 0.5736],
      [0, 0.25, 0.5, 0.75, 1.0],
    ];
  }

  quad3(a, b, c, t) {
    const inv = 1 - t;
    return inv * inv * a + 2 * inv * t * b + t * t * c;
  }

  evalCR5(arr, u) {
    const s = u * 4;
    const i = Math.min(3, Math.floor(s));
    const t = s - i;
    const p0 = arr[Math.max(0, i - 1)];
    const p1 = arr[i];
    const p2 = arr[i + 1];
    const p3 = arr[Math.min(4, i + 2)];
    const t2 = t * t;
    const t3 = t2 * t;
    return 0.5 * (
      (2 * p1) +
      (-p0 + p2) * t +
      (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 +
      (-p0 + 3 * p1 - 3 * p2 + p3) * t3
    );
  }

  fillLeftRightProfile(side, localAngle, mode, hOffset) {
    const i0 = mode === 'closed' ? 0 : 2;
    const i1 = i0 + 1;
    const i2 = i0 + 2;
    const uAngle = Math.max(0, Math.min(1, localAngle / (Math.PI * 0.5)));
    const wv = this.wave;

    const kX0 = this.kfX[i0], kX1 = this.kfX[i1], kX2 = this.kfX[i2];
    const kY0 = this.kfY[i0], kY1 = this.kfY[i1], kY2 = this.kfY[i2];
    const m0 = i0 <= 2 ? wv : 1.0;
    const m1 = i1 <= 2 ? wv : 1.0;
    const m2 = i2 <= 2 ? wv : 1.0;

    for (let s = 0; s < 5; s++) {
      this._cpX[s] = this.quad3(kX0[s], kX1[s], kX2[s], uAngle);
      this._cpY[s] = this.quad3(kY0[s] * m0, kY1[s] * m1, kY2[s] * m2, uAngle);
    }

    const cols = this.resX;
    const w = this.bookW;
    for (let i = 0; i < cols; i++) {
      const u = i / (cols - 1);
      const px = this.evalCR5(this._cpX, u);
      const py = this.evalCR5(this._cpY, u);
      if (hOffset !== 0) {
        const uPrev = Math.max(0, u - 0.04);
        const uNext = Math.min(1, u + 0.04);
        const nx = -(this.evalCR5(this._cpY, uNext) - this.evalCR5(this._cpY, uPrev));
        const ny = this.evalCR5(this._cpX, uNext) - this.evalCR5(this._cpX, uPrev);
        const len = Math.hypot(nx, ny) || 1;
        this._profX[i] = (px + (nx / len) * hOffset) * w;
        this._profY[i] = (py + (ny / len) * hOffset) * w;
      } else {
        this._profX[i] = px * w;
        this._profY[i] = py * w;
      }
    }

    if (side === 'right') {
      this._lrX.set(this._profX);
      this._lrY.set(this._profY);
    } else {
      for (let i = 0; i < cols; i++) {
        const j = cols - 1 - i;
        this._lrX[i] = -this._profX[j];
        this._lrY[i] = this._profY[j];
      }
    }
  }

  createScreenOrientedGeo(withColors = false) {
    const THREE = this.THREE;
    const cols = this.resX;
    const rows = this.resZ;
    const positions = new Float32Array(cols * rows * 3);
    const uvs = new Float32Array(cols * rows * 2);
    const indices = [];

    for (let r = 0; r < rows; r++) {
      const v = r / (rows - 1);
      for (let c = 0; c < cols; c++) {
        const u = c / (cols - 1);
        const idx = r * cols + c;
        uvs[idx * 2] = u;
        uvs[idx * 2 + 1] = 1 - v;
      }
    }
    for (let r = 0; r < rows - 1; r++) {
      for (let c = 0; c < cols - 1; c++) {
        const a = r * cols + c;
        const b = a + 1;
        const d = (r + 1) * cols + c;
        const e = d + 1;
        indices.push(a, d, b, b, d, e);
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    if (withColors) {
      const colors = new Float32Array(cols * rows * 3);
      colors.fill(1.0);
      geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    }
    geo.setIndex(indices);
    return geo;
  }

  applySpineShading(geo, side, isOpen) {
    const attr = geo.attributes.color;
    if (!attr) return;
    const arr = attr.array;
    const cols = this.resX;
    const rows = this.resZ;
    for (let c = 0; c < cols; c++) {
      const u = c / (cols - 1);
      let shade = 1.0;
      if (isOpen) {
        const distFromSpine = side === 'left' ? (1 - u) : u;
        if (distFromSpine < 0.24) {
          const k = 1 - distFromSpine / 0.24;
          shade = 1.0 - 0.22 * k * k;
        }
      }
      for (let r = 0; r < rows; r++) {
        const i = (r * cols + c) * 3;
        arr[i] = shade;
        arr[i + 1] = shade;
        arr[i + 2] = shade;
      }
    }
    attr.needsUpdate = true;
  }

  createPaperMat(map, useVertexColors = false) {
    if (this.lowMem && this.THREE.MeshLambertMaterial) {
      return new this.THREE.MeshLambertMaterial({
        map: map || this.whiteTex,
        vertexColors: useVertexColors,
        side: this.THREE.FrontSide,
      });
    }
    return new this.THREE.MeshStandardMaterial({
      map: map || this.whiteTex,
      roughness: 0.88,
      metalness: 0.0,
      vertexColors: useVertexColors,
      side: this.THREE.FrontSide,
    });
  }

  writeSheetVerts(geo, yBias = 0, cornerLift = 0, cornerSide = 1) {
    const pos = geo.attributes.position.array;
    const cols = this.resX;
    const rows = this.resZ;
    const w = this.bookW;
    const h = this.bookH;
    const halfH = h * 0.5;
    const useCurl = Math.abs(cornerLift) > 0.002;
    const maxDist = (1 - this.cornerFlex) * Math.min(w, h) * 1.35;
    const outerX = cornerSide > 0 ? this._lrX[cols - 1] : this._lrX[0];
    if (useCurl) this._axisVec.set(cornerSide > 0 ? -1 : 1, 0, 1).normalize();

    for (let r = 0; r < rows; r++) {
      const z = (r / (rows - 1) - 0.5) * h;
      const dz = halfH - z;
      for (let c = 0; c < cols; c++) {
        const i = (r * cols + c) * 3;
        let x = this._lrX[c];
        let y = this._lrY[c] + yBias;
        let zp = z;

        if (useCurl) {
          const distFromCorner = Math.abs(outerX - x) + dz;
          if (distFromCorner < maxDist) {
            const k = 1 - distFromCorner / maxDist;
            const theta = this.cornerDev * cornerLift / (1 + Math.exp(-this.cornerBend * (k - 0.44)));
            this._tmpVec.set(x - outerX, y, z - halfH);
            this._tmpVec.applyAxisAngle(this._axisVec, cornerSide * theta);
            x = this._tmpVec.x + outerX;
            y = this._tmpVec.y;
            zp = this._tmpVec.z + halfH;
          }
        }
        pos[i] = x;
        pos[i + 1] = y;
        pos[i + 2] = zp;
      }
    }
    geo.attributes.position.needsUpdate = true;
    geo.computeVertexNormals();
  }

  buildMeshes() {
    const THREE = this.THREE;
    this.leftGeo = this.createScreenOrientedGeo(true);
    this.leftMat = this.createPaperMat(this.whiteTex, true);
    this.leftMesh = new THREE.Mesh(this.leftGeo, this.leftMat);

    this.rightGeo = this.createScreenOrientedGeo(true);
    this.rightMat = this.createPaperMat(this.whiteTex, true);
    this.rightMesh = new THREE.Mesh(this.rightGeo, this.rightMat);

    this.turnGeo = this.createScreenOrientedGeo(false);
    this.turnMat = this.createPaperMat(this.whiteTex, false);
    this.turnMesh = new THREE.Mesh(this.turnGeo, this.turnMat);
    this.turnMesh.renderOrder = 5;
    this.turnMesh.visible = false;

    this.bookGroup.add(this.leftMesh, this.rightMesh, this.turnMesh);

    const edgeTex = this.makePaperEdgeTexture();
    const edgeMat = this.lowMem && THREE.MeshLambertMaterial
      ? new THREE.MeshLambertMaterial({ map: edgeTex })
      : new THREE.MeshStandardMaterial({ map: edgeTex, roughness: 0.92, metalness: 0 });
    const topMat = this.lowMem && THREE.MeshLambertMaterial
      ? new THREE.MeshLambertMaterial({ color: 0xfaf9f7 })
      : new THREE.MeshStandardMaterial({ color: 0xfaf9f7, roughness: 0.92, metalness: 0 });
    const stackMats = [edgeMat, edgeMat, topMat, topMat, edgeMat, edgeMat];
    const box = new THREE.BoxGeometry(1, 1, 1);
    this.leftStack = new THREE.Mesh(box, stackMats);
    this.rightStack = new THREE.Mesh(box, stackMats);
    this.bookGroup.add(this.leftStack, this.rightStack);
  }

  setBook(meta, initialPage = 1, skipRefresh = false) {
    this.meta = meta;
    this.totalPages = meta.page_count;
    this.aspect = Math.max(0.45, Math.min(2.2, meta.aspect_ratio || 0.707));
    this.bookH = 0.297;
    this.bookW = this.bookH * this.aspect;
    this.thickness = Math.min(0.014, Math.max(0.004, this.totalPages * 0.0007));

    this.clearTexCache();
    this.page = Math.max(1, Math.min(initialPage, this.totalPages));
    this.anim = null;
    this.dragState = null;
    this.hoverHeight = 0;
    this.hoverTarget = 0;
    this.turnMesh.visible = false;
    this.curlShadow.visible = false;
    this._camX = this.getTargetCenterX(this.page);
    this._lastCamKey = '';

    this.applyDimensions();
    if (!skipRefresh) this.refreshRestPages();
  }

  clearTexCache() {
    this.texCache.forEach((t) => this.releaseTex(t));
    this.texCache.clear();
    this._refreshSeq++;
  }

  applyDimensions() {
    this.leftStack.scale.set(this.bookW * 0.996, this.thickness * 0.5, this.bookH * 0.996);
    this.rightStack.scale.set(this.bookW * 0.996, this.thickness * 0.5, this.bookH * 0.996);
    this.curlShadow.scale.set(this.bookW * 0.5, this.bookH * 1.01, 1);
    this.contactShadow.position.y = -this.thickness - 0.0018;
    this.updateFrameChrome(this.page);
    this.fitCamera();
  }

  isBackCoverPage(p = this.page) {
    return this.totalPages > 1 && this.totalPages % 2 === 0 && p === this.totalPages;
  }
  isClosedCover(p = this.page) {
    return p === 1 || this.isBackCoverPage(p);
  }

  // Always compute the TRUE open 2-page spread even on mobile!
  // On mobile, `getTargetCenterX()` slides the camera over the active page so the
  // adjacent facing page peeks naturally at the screen edge!
  getTrueSpread(p = this.page) {
    if (p === 1) return this.rtl ? [1, null] : [null, 1];
    if (this.isBackCoverPage(p)) return this.rtl ? [null, p] : [p, null];
    if (p % 2 === 0) {
      const right = p + 1 <= this.totalPages ? p + 1 : null;
      return this.rtl ? [right, p] : [p, right];
    }
    const left = p - 1 >= 1 ? p - 1 : null;
    return this.rtl ? [p, left] : [left, p];
  }

  // Returns bookGroup.position.x so the active page / spread is centered cleanly
  getTargetCenterX(p = this.page) {
    if (p === 1) return this.rtl ? this.bookW * 0.5 : -this.bookW * 0.5;
    if (this.isBackCoverPage(p)) return this.rtl ? -this.bookW * 0.5 : this.bookW * 0.5;
    if (this.singleMode) {
      // Shift active page straight to center while adjacent page peeks slightly on the edge
      const isLeft = this.rtl ? (p % 2 !== 0) : (p % 2 === 0);
      return isLeft ? this.bookW * 0.5 : -this.bookW * 0.5;
    }
    return 0;
  }

  isSameSpread(a, b) {
    const sa = this.getTrueSpread(a);
    const sb = this.getTrueSpread(b);
    return sa[0] === sb[0] && sa[1] === sb[1];
  }

  updateFrameChrome(p = this.page) {
    const [lNum, rNum] = this.getTrueSpread(p);
    const isOpen = !!lNum && !!rNum;
    if (!isOpen) {
      const cx = lNum ? -this.bookW * 0.5 : this.bookW * 0.5;
      this.contactShadow.scale.set(this.bookW * 1.18, this.bookH * 1.12, 1);
      this.contactShadow.position.x = cx;
    } else {
      this.contactShadow.scale.set(this.bookW * 2.16, this.bookH * 1.12, 1);
      this.contactShadow.position.x = 0;
    }
  }

  setLayout(singleMode, rtl = false, skipRefresh = false) {
    this.singleMode = singleMode;
    this.rtl = rtl;
    this._camX = this.getTargetCenterX(this.page);
    this.bookGroup.position.x = this._camX;
    this.updateFrameChrome(this.page);
    this.fitCamera();
    if (!skipRefresh) this.refreshRestPages();
  }

  setLighting(val) {
    this.lightLevel = val;
    this.ambient.intensity = 0.72 + 0.34 * val;
    this.keyLight.intensity = 0.14 + 0.24 * val;
    this.markDirty();
  }

  setZoomPan(scale, panX, panY) {
    this.scale = scale;
    this.panX = panX;
    this.panY = panY;
    this.fitCamera();
  }

  fitCamera() {
    if (this._lost) return;
    const w = this.container.clientWidth || window.innerWidth;
    const h = this.container.clientHeight || window.innerHeight;
    if (w < 10 || h < 10) return;

    if (w !== this._lastW || h !== this._lastH) {
      this._lastW = w;
      this._lastH = h;
      this.camera.aspect = w / h;
      this.camera.updateProjectionMatrix();
      this.renderer.setSize(w, h);
    }

    // Frame active page on mobile (peeking facing page), full spread on desktop
    // (keep spread framing when animating desktop cover <-> spread so pages never clip)
    let visW;
    if (this.singleMode) {
      visW = this.bookW * 1.10;
    } else if (this.anim && this.anim.mode === 'flip') {
      const fromW = this.isClosedCover(this.page) ? this.bookW * 1.14 : this.bookW * 2.12;
      const toW = this.isClosedCover(this.anim.targetPage) ? this.bookW * 1.14 : this.bookW * 2.12;
      visW = Math.max(fromW, toW);
    } else {
      visW = this.isClosedCover(this.page) ? this.bookW * 1.14 : this.bookW * 2.12;
    }
    const visH = this.bookH * 1.12;

    const fovRad = (this.camera.fov * Math.PI) / 180;
    // webglStage is already inset for top clearance & bottom toolbar; keep crisp wood margin
    const availH = h < 340 ? 0.88 : 0.90;
    const availW = w < 500 ? 0.94 : 0.88;

    const distH = (visH / 2) / (Math.tan(fovRad / 2) * availH);
    const distW = (visW / 2) / (Math.tan(fovRad / 2) * this.camera.aspect * availW);
    let dist = Math.max(distH, distW) / this.scale;

    // Prevent turning-sheet arch from ever clipping the camera lens when zoomed in
    if (this.anim && this.anim.mode === 'flip') {
      const minFlipDist = this.bookW + 0.14;
      if (dist < minFlipDist) dist = minFlipDist;
    }

    // Clean, ultra-subtle reading perspective (3.5 deg — crisp, readable, natural 3D depth)
    const tiltRad = (3.5 * Math.PI) / 180;
    const camY = Math.cos(tiltRad) * dist;
    const camZ = Math.sin(tiltRad) * dist;

    const camKey = `${w}|${h}|${visW.toFixed(4)}|${this.scale.toFixed(3)}|${this.panX.toFixed(1)}|${this.panY.toFixed(1)}|${this.anim?.mode || ''}`;
    if (camKey === this._lastCamKey) return;
    this._lastCamKey = camKey;

    const worldPerPx = (2 * dist * Math.tan(fovRad / 2)) / h;
    const offX = -this.panX * worldPerPx;
    const offZ = -this.panY * worldPerPx;
    this.camera.position.set(offX, camY, camZ + offZ);
    this.camera.lookAt(offX, 0, offZ);
    this.markDirty();
  }

  async loadTexture(pageNum) {
    if (!pageNum || pageNum < 1 || pageNum > this.totalPages || this._lost) return this.whiteTex;
    if (this.texCache.has(pageNum)) {
      const hit = this.texCache.get(pageNum);
      this.texCache.delete(pageNum);
      this.texCache.set(pageNum, hit);
      return hit;
    }
    const bookId = this.meta?.id;
    const url = this.cb.getPageUrl ? await this.cb.getPageUrl(pageNum) : null;
    if (!url || this._lost || this.meta?.id !== bookId) return this.whiteTex;

    return new Promise((resolve) => {
      const img = new Image();
      if (/^https?:\/\//i.test(url) && !url.startsWith(window.location.origin)) {
        img.crossOrigin = 'anonymous';
      }
      img.onload = async () => {
        try {
          if (img.decode) await img.decode().catch(() => {});
          if (this._lost || this.meta?.id !== bookId) {
            resolve(this.whiteTex);
            return;
          }
          const natW = img.naturalWidth || 1000;
          const natH = img.naturalHeight || Math.round(natW / this.aspect);
          const isCompact = (this.container.clientWidth || window.innerWidth) < 600;
          const targetW = this.lowMem
            ? (isCompact ? Math.min(840, Math.max(720, natW)) : Math.min(1080, Math.max(840, natW)))
            : (isCompact ? Math.min(1080, Math.max(800, natW)) : Math.min(1600, Math.max(1080, natW)));
          const targetH = Math.round(targetW * (natH / Math.max(1, natW)));
          const canvas = document.createElement('canvas');
          canvas.width = targetW;
          canvas.height = targetH;
          const ctx = canvas.getContext('2d', { alpha: false });
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, targetW, targetH);
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = this.lowMem ? 'medium' : 'high';
          ctx.drawImage(img, 0, 0, targetW, targetH);

          const tex = new this.THREE.CanvasTexture(canvas);
          tex.colorSpace = this.THREE.SRGBColorSpace;
          tex.generateMipmaps = !this.lowMem;
          tex.minFilter = this.lowMem ? this.THREE.LinearFilter : this.THREE.LinearMipmapLinearFilter;
          tex.magFilter = this.THREE.LinearFilter;
          tex.anisotropy = this.lowMem ? 1 : Math.min(4, this.renderer.capabilities.getMaxAnisotropy() || 1);
          tex.needsUpdate = true;
          if (this.texCache.has(pageNum)) {
            this.releaseTex(this.texCache.get(pageNum));
            this.texCache.delete(pageNum);
          }
          this.texCache.set(pageNum, tex);
          this.pruneTexCache();
          this.markDirty();
          resolve(tex);
        } catch (_) {
          resolve(this.whiteTex);
        }
      };
      img.onerror = () => resolve(this.whiteTex);
      img.src = url;
    });
  }

  pruneTexCache() {
    if (this.texCache.size <= this.maxCachedTex) return;
    const [curL, curR] = this.getTrueSpread(this.page);
    const keep = new Set([curL, curR].filter(Boolean));
    if (this.anim && this.anim.targetPage) {
      const [nxtL, nxtR] = this.getTrueSpread(this.anim.targetPage);
      if (nxtL) keep.add(nxtL);
      if (nxtR) keep.add(nxtR);
    }
    for (const [k, tex] of this.texCache) {
      if (this.texCache.size <= this.maxCachedTex) break;
      if (keep.has(k)) continue;
      if (this.turnMat.map === tex || this.leftMat.map === tex || this.rightMat.map === tex) continue;
      this.releaseTex(tex);
      this.texCache.delete(k);
    }
  }

  async refreshRestPages() {
    if (!this.meta) return;
    const seq = ++this._refreshSeq;
    const p = this.page;
    const [lNum, rNum] = this.getTrueSpread(p);
    const [lTex, rTex] = await Promise.all([
      lNum ? this.loadTexture(lNum) : Promise.resolve(null),
      rNum ? this.loadTexture(rNum) : Promise.resolve(null),
    ]);
    if (seq !== this._refreshSeq) return;

    const progress = (p - 1) / Math.max(1, this.totalPages - 1);
    const hLeft = Math.max(0.0018, progress * this.thickness);
    const hRight = Math.max(0.0018, (1 - progress) * this.thickness);
    const isOpen = !!lNum && !!rNum;
    const restA = isOpen ? Math.PI * 0.22 : 0.0;

    if (lNum && lTex) {
      this.leftMat.map = lTex;
      this.leftMat.needsUpdate = true;
      this.fillLeftRightProfile('left', restA, 'closed', 0);
      this.writeSheetVerts(this.leftGeo, 0, 0, -1);
      this.applySpineShading(this.leftGeo, 'left', isOpen);
      this.leftStack.scale.y = hLeft;
      this.leftStack.position.set(-this.bookW * 0.5 - (isOpen ? 0 : 0.0018), -hLeft * 0.5 - 0.0004, 0);
      this.leftMesh.visible = true;
      this.leftStack.visible = true;
    } else {
      this.leftMesh.visible = false;
      this.leftStack.visible = false;
    }

    if (rNum && rTex) {
      this.rightMat.map = rTex;
      this.rightMat.needsUpdate = true;
      this.fillLeftRightProfile('right', restA, 'closed', 0);
      this.writeSheetVerts(this.rightGeo, 0, 0, 1);
      this.applySpineShading(this.rightGeo, 'right', isOpen);
      this.rightStack.scale.y = hRight;
      this.rightStack.position.set(this.bookW * 0.5 + (isOpen ? 0 : 0.0018), -hRight * 0.5 - 0.0004, 0);
      this.rightMesh.visible = true;
      this.rightStack.visible = true;
    } else {
      this.rightMesh.visible = false;
      this.rightStack.visible = false;
    }

    if (!this.anim && !this.dragState) {
      this._camX = this.getTargetCenterX(p);
      this.bookGroup.position.x = this._camX;
      this.updateFrameChrome(p);
    }
    this.markDirty();
  }

  renderTurnSheetAt(t, frontTex, backTex, cornerLift = 0) {
    const ct = Math.max(0.001, Math.min(0.999, t));
    const angle = ct * Math.PI;
    const onLeft = angle > Math.PI * 0.5;
    const localAngle = onLeft ? Math.PI - angle : angle;

    const wantTex = onLeft ? backTex : frontTex;
    if (this.turnMat.map !== wantTex) {
      this.turnMat.map = wantTex;
      this.turnMat.needsUpdate = true;
    }

    this.fillLeftRightProfile(onLeft ? 'left' : 'right', localAngle, 'opened', 0.0022);
    this.writeSheetVerts(this.turnGeo, 0.002, cornerLift, onLeft ? -1 : 1);

    const arch = Math.sin(ct * Math.PI);
    this.curlShadow.visible = arch > 0.03;
    if (this.curlShadow.visible) {
      this.curlShadow.material.opacity = arch * 0.52;
      this.curlShadow.position.x = Math.cos(angle) * this.bookW * 0.44;
    }
    this.markDirty();
  }

  stepSpring(pos, vel, target, dt) {
    const accel = (p, v) => {
      const diff = Math.max(-2.2, Math.min(2.2, 10.5 * (p - target)));
      return 44 * (2 / (1 + Math.exp(diff)) - 1) - 10.2 * v;
    };
    const k1v = accel(pos, vel), k1x = vel;
    const k2v = accel(pos + 0.5 * dt * k1x, vel + 0.5 * dt * k1v), k2x = vel + 0.5 * dt * k1v;
    const k3v = accel(pos + 0.5 * dt * k2x, vel + 0.5 * dt * k2v), k3x = vel + 0.5 * dt * k2v;
    const k4v = accel(pos + dt * k3x, vel + dt * k3v), k4x = vel + dt * k3v;
    return [
      pos + (dt / 6) * (k1x + 2 * k2x + 2 * k3x + k4x),
      vel + (dt / 6) * (k1v + 2 * k2v + 2 * k3v + k4v),
    ];
  }

  nextTarget(p = this.page) {
    if (this.singleMode) return Math.min(this.totalPages, p + 1);
    if (p === 1) return Math.min(this.totalPages, 2);
    const even = p % 2 === 0 ? p : p - 1;
    return even + 2 <= this.totalPages ? even + 2 : p;
  }
  prevTarget(p = this.page) {
    if (this.singleMode) return Math.max(1, p - 1);
    if (p <= 2) return 1;
    const even = p % 2 === 0 ? p : p - 1;
    return Math.max(1, even - 2);
  }

  async prepareFlip(targetPage, isFwd) {
    const seq = ++this._refreshSeq;
    const [curL, curR] = this.getTrueSpread(this.page);
    const [nxtL, nxtR] = this.getTrueSpread(targetPage);

    const frontNum = isFwd ? curR : nxtR;
    const backNum = isFwd ? nxtL : curL;
    const underL = isFwd ? curL : nxtL;
    const underR = isFwd ? nxtR : curR;

    const [frontTex, backTex, uLTex, uRTex] = await Promise.all([
      frontNum ? this.loadTexture(frontNum) : Promise.resolve(this.whiteTex),
      backNum ? this.loadTexture(backNum) : Promise.resolve(this.whiteTex),
      underL ? this.loadTexture(underL) : Promise.resolve(null),
      underR ? this.loadTexture(underR) : Promise.resolve(null),
    ]);
    if (seq !== this._refreshSeq) return null;

    const shadeOpen = !!(underL && underR) || !!(nxtL && nxtR);
    const progress = (this.page - 1) / Math.max(1, this.totalPages - 1);
    const hLeft = Math.max(0.0018, progress * this.thickness);
    const hRight = Math.max(0.0018, (1 - progress) * this.thickness);
    if (underL && uLTex) {
      this.leftMat.map = uLTex;
      this.leftMat.needsUpdate = true;
      this.fillLeftRightProfile('left', Math.PI * 0.22, 'closed', 0);
      this.writeSheetVerts(this.leftGeo, 0, 0, -1);
      this.applySpineShading(this.leftGeo, 'left', shadeOpen);
      this.leftStack.scale.y = hLeft;
      this.leftStack.position.set(-this.bookW * 0.5, -hLeft * 0.5 - 0.0004, 0);
      this.leftMesh.visible = true;
      this.leftStack.visible = true;
    } else {
      this.leftMesh.visible = false;
      this.leftStack.visible = false;
    }
    if (underR && uRTex) {
      this.rightMat.map = uRTex;
      this.rightMat.needsUpdate = true;
      this.fillLeftRightProfile('right', Math.PI * 0.22, 'closed', 0);
      this.writeSheetVerts(this.rightGeo, 0, 0, 1);
      this.applySpineShading(this.rightGeo, 'right', shadeOpen);
      this.rightStack.scale.y = hRight;
      this.rightStack.position.set(this.bookW * 0.5, -hRight * 0.5 - 0.0004, 0);
      this.rightMesh.visible = true;
      this.rightStack.visible = true;
    } else {
      this.rightMesh.visible = false;
      this.rightStack.visible = false;
    }

    this.turnMesh.visible = true;
    this.contactShadow.scale.set(this.bookW * 2.16, this.bookH * 1.12, 1);
    this.contactShadow.position.x = 0;

    const startT = isFwd ? 0.01 : 0.99;
    this.renderTurnSheetAt(startT, frontTex, backTex, 0);

    return {
      mode: 'flip', targetPage, isFwd, t: startT, v: 0, frontTex, backTex,
      fromX: this._camX, toX: this.getTargetCenterX(targetPage),
    };
  }

  async flipTo(targetPage, isFwd) {
    if (!this.meta || this.dragState) return;
    if (this.anim) {
      const prev = this.anim;
      this.anim = null;
      this.turnMesh.visible = false;
      this.curlShadow.visible = false;
      if (prev.commit) {
        this.page = prev.targetPage;
        this._camX = this.getTargetCenterX(this.page);
        this.bookGroup.position.x = this._camX;
        if (this.cb.onFlipEnd) this.cb.onFlipEnd(this.page);
      }
      if (!(this.singleMode && this.isSameSpread(this.page, targetPage))) {
        await this.refreshRestPages();
      }
    }
    targetPage = Math.max(1, Math.min(this.totalPages, targetPage));
    if (targetPage === this.page) return;
    if (isFwd === undefined) isFwd = targetPage > this.page;

    // On mobile singleMode, moving between facing pages of the SAME spread glides smoothly!
    if (this.singleMode && this.isSameSpread(this.page, targetPage)) {
      if (this.cb.onFlipStart) this.cb.onFlipStart(targetPage);
      this.anim = {
        mode: 'slide',
        targetPage,
        t: 0,
        v: 2.8,
        targetT: 1,
        fromX: this._camX,
        toX: this.getTargetCenterX(targetPage),
        commit: true,
      };
      this.markDirty();
      return;
    }

    if (this.cb.onFlipStart) this.cb.onFlipStart(targetPage);
    const session = await this.prepareFlip(targetPage, isFwd);
    if (!session) return;
    this.anim = {
      ...session,
      targetT: isFwd ? 1 : 0,
      v: isFwd ? 2.0 : -2.0,
      commit: true,
    };
    this.fitCamera();
    this.markDirty();
  }

  bindEvents() {
    let pointerDown = null;
    let moved = false;
    let panOrigin = { x: 0, y: 0 };
    const activePtrs = new Map();
    let pinchDist = 0;
    let pinchScale = 1;

    const getHit = (clientX, clientY) => {
      const rect = this.canvas.getBoundingClientRect();
      this.ndc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
      this.ndc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
      this.raycaster.setFromCamera(this.ndc, this.camera);
      const targets = [];
      if (this.rightMesh.visible) targets.push(this.rightMesh);
      if (this.leftMesh.visible) targets.push(this.leftMesh);
      return this.raycaster.intersectObjects(targets, false)[0] || null;
    };

    this.canvas.addEventListener('pointermove', async (e) => {
      if (activePtrs.has(e.pointerId)) {
        activePtrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
      }
      // 2-finger pinch zoom inside WebGL canvas
      if (activePtrs.size === 2 && pinchDist > 0) {
        const [a, b] = Array.from(activePtrs.values());
        const d = Math.hypot(a.x - b.x, a.y - b.y);
        const nextScale = Math.max(0.95, Math.min(2.5, pinchScale * (d / pinchDist)));
        if (this.cb.onPinchZoom) this.cb.onPinchZoom(nextScale);
        else this.setZoomPan(nextScale, this.panX, this.panY);
        return;
      }

      // 1-finger pan when zoomed in!
      if (pointerDown && this.scale > 1.02) {
        const dx = e.clientX - pointerDown.x;
        const dy = e.clientY - pointerDown.y;
        const nextX = panOrigin.x + dx;
        const nextY = panOrigin.y + dy;
        if (this.cb.onPan) this.cb.onPan(nextX, nextY);
        else this.setZoomPan(this.scale, nextX, nextY);
        return;
      }

      if (this.dragState && pointerDown) {
        const dx = e.clientX - pointerDown.x;
        const span = Math.max(150, (this.canvas.clientWidth || 600) * 0.45);
        this.dragState.lastVx = (e.clientX - pointerDown.lastX) / Math.max(8, performance.now() - pointerDown.lastT);
        pointerDown.lastX = e.clientX;
        pointerDown.lastT = performance.now();

        const dirSign = this.rtl ? 1 : -1;
        if (this.dragState.mode === 'slide') {
          // Signed drag direction (RTL-aware): never slide forward if user drags backward!
          const signed = (this.dragState.isFwd ? dx : -dx) * dirSign;
          const frac = Math.max(0, Math.min(1, signed / span));
          this.dragState.t = frac;
          this._camX = this.dragState.fromX + (this.dragState.toX - this.dragState.fromX) * frac;
          this.bookGroup.position.x = this._camX;
          this.markDirty();
          return;
        }

        const fwdDx = dx * dirSign;
        const frac = this.dragState.isFwd
          ? Math.max(0.01, Math.min(0.99, fwdDx / span))
          : Math.max(0.01, Math.min(0.99, 1 + fwdDx / span));
        this.dragState.t = frac;
        if (!this.dragState.pending) {
          this.renderTurnSheetAt(frac, this.dragState.frontTex, this.dragState.backTex, Math.sin(frac * Math.PI) * 0.18);
          const pCenter = this.dragState.isFwd ? frac : 1 - frac;
          this._camX = this.dragState.fromX + (this.dragState.toX - this.dragState.fromX) * pCenter;
          this.bookGroup.position.x = this._camX;
        }
        return;
      }

      if (pointerDown && this.scale <= 1.02 && !this.anim) {
        const dx = e.clientX - pointerDown.x;
        const dy = e.clientY - pointerDown.y;
        if (Math.abs(dx) > 8 && Math.abs(dx) > Math.abs(dy)) {
          moved = true;
          const isFwd = this.rtl ? dx > 0 : dx < 0;
          const target = isFwd ? this.nextTarget() : this.prevTarget();
          if (target !== this.page) {
            if (this.cb.onFlipStart) this.cb.onFlipStart(target);
            if (this.singleMode && this.isSameSpread(this.page, target)) {
              this.dragState = {
                mode: 'slide', pending: false, isFwd, target, t: 0,
                fromX: this._camX, toX: this.getTargetCenterX(target), lastVx: 0,
              };
            } else {
              const dsRef = {
                mode: 'flip', pending: true, released: false, isFwd, target, t: isFwd ? 0.01 : 0.99,
                fromX: this._camX, toX: this.getTargetCenterX(target), lastVx: 0,
              };
              this.dragState = dsRef;
              const session = await this.prepareFlip(target, isFwd);
              if (!session) {
                if (this.dragState === dsRef) this.dragState = null;
                return;
              }
              if (this.dragState === dsRef && !dsRef.released) {
                Object.assign(dsRef, session, { pending: false });
              } else if (dsRef.released && !dsRef.canceled) {
                // Quick flick lifted before async prepareFlip finished — complete it smoothly
                const fwdVx = dsRef.lastVx * (this.rtl ? 1 : -1);
                const fast = isFwd ? fwdVx > 0.3 : fwdVx < -0.3;
                const commit = fast || Math.abs(dsRef.t - (isFwd ? 0.01 : 0.99)) > 0.12;
                const targetT = commit ? (isFwd ? 1 : 0) : (isFwd ? 0 : 1);
                this.anim = { ...session, targetT, v: targetT > session.t ? 1.5 : -1.5, commit };
                this.fitCamera();
                this.markDirty();
              } else {
                this.turnMesh.visible = false;
                this.curlShadow.visible = false;
                this.refreshRestPages();
              }
            }
          }
        }
        return;
      }

      if (e.pointerType !== 'touch' && !this.anim && !this.dragState && this.scale <= 1.02) {
        const hit = getHit(e.clientX, e.clientY);
        if (hit) {
          const lx = hit.point.x - this.bookGroup.position.x;
          const lz = hit.point.z;
          const isRC = lx > this.bookW * 0.42 && lz > this.bookH * 0.1;
          const isLC = lx < -this.bookW * 0.42 && lz > this.bookH * 0.1;
          if (isRC && this.nextTarget() !== this.page) {
            this.hoverSide = 1; this.hoverTarget = 0.65;
            this.canvas.style.cursor = 'grab';
          } else if (isLC && this.prevTarget() !== this.page) {
            this.hoverSide = -1; this.hoverTarget = 0.65;
            this.canvas.style.cursor = 'grab';
          } else {
            this.hoverTarget = 0;
            this.canvas.style.cursor = 'default';
          }
        } else {
          this.hoverTarget = 0;
          this.canvas.style.cursor = 'default';
        }
        if (Math.abs(this.hoverTarget - this.hoverHeight) > 0.004) this.markDirty();
      }
    });

    this.canvas.addEventListener('pointerdown', (e) => {
      activePtrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (activePtrs.size === 2) {
        const [a, b] = Array.from(activePtrs.values());
        pinchDist = Math.hypot(a.x - b.x, a.y - b.y);
        pinchScale = this.scale;
        pointerDown = null;
        if (this.dragState) {
          this.dragState.canceled = true;
          this.dragState = null;
          this._refreshSeq++;
          this.turnMesh.visible = false;
          this.curlShadow.visible = false;
          this.refreshRestPages();
        }
        return;
      }
      if (this.anim) return;
      pointerDown = { x: e.clientX, y: e.clientY, lastX: e.clientX, lastT: performance.now() };
      panOrigin = { x: this.panX, y: this.panY };
      moved = false;
      this.hoverTarget = 0;
      this.markDirty();
    });

    const endDrag = (e) => {
      if (e) activePtrs.delete(e.pointerId);
      if (activePtrs.size < 2) pinchDist = 0;
      if (this.dragState) {
        const ds = this.dragState;
        this.dragState = null;
        if (ds.pending) {
          ds.released = true;
        } else {
          const fwdVx = ds.lastVx * (this.rtl ? 1 : -1);
          if (ds.mode === 'slide') {
            const fast = ds.isFwd ? fwdVx > 0.35 : fwdVx < -0.35;
            const commit = ds.t > 0.28 || fast;
            this.anim = { ...ds, targetT: commit ? 1 : 0, v: commit ? 2.0 : -2.0, commit };
          } else {
            const fast = ds.isFwd ? fwdVx > 0.4 : fwdVx < -0.4;
            const commit = ds.isFwd ? (ds.t > 0.32 || fast) : (ds.t < 0.68 || fast);
            const targetT = commit ? (ds.isFwd ? 1 : 0) : (ds.isFwd ? 0 : 1);
            this.anim = { ...ds, targetT, v: targetT > ds.t ? 1.5 : -1.5, commit };
            this.fitCamera();
          }
          this.markDirty();
        }
      } else if (pointerDown && !moved && this.scale <= 1.02 && !this.anim) {
        const hit = getHit(pointerDown.x, pointerDown.y);
        if (hit) {
          const lx = hit.point.x;
          if (lx > 0.04) {
            const t = this.rtl ? this.prevTarget() : this.nextTarget();
            if (t !== this.page) this.flipTo(t, !this.rtl);
          } else if (lx < -0.04) {
            const t = this.rtl ? this.nextTarget() : this.prevTarget();
            if (t !== this.page) this.flipTo(t, this.rtl);
          }
        }
      }
      if (activePtrs.size === 0) pointerDown = null;
    };
    this._onWinPtrUp = endDrag;
    this._onWinPtrCancel = endDrag;
    window.addEventListener('pointerup', this._onWinPtrUp);
    window.addEventListener('pointercancel', this._onWinPtrCancel);
    this.canvas.addEventListener('pointerleave', () => { this.hoverTarget = 0; this.markDirty(); });

    if (typeof ResizeObserver !== 'undefined') {
      this._resizeObserver = new ResizeObserver(() => this.fitCamera());
      this._resizeObserver.observe(this.container);
    }

    this._loopFn = (now) => {
      this._raf = 0;
      if (this._lost) return;
      const dt = Math.min(0.032, Math.max(0.001, (now - this._lastLoopTs) / 1000));
      this._lastLoopTs = now;

      let needsRender = this._dirty;
      let keepRunning = false;

      if (this.anim) {
        const a = this.anim;
        for (let s = 0; s < 2; s++) {
          [a.t, a.v] = this.stepSpring(a.t, a.v, a.targetT, dt * 0.5);
        }
        const ct = Math.max(0.001, Math.min(0.999, a.t));

        if (a.mode === 'slide') {
          this._camX = a.fromX + (a.toX - a.fromX) * ct;
          this.bookGroup.position.x = this._camX;
        } else {
          this.renderTurnSheetAt(ct, a.frontTex, a.backTex, Math.sin(ct * Math.PI) * 0.14);
          const prog = a.isFwd ? ct : 1 - ct;
          this._camX = a.fromX + (a.toX - a.fromX) * prog;
          this.bookGroup.position.x = this._camX;
        }
        needsRender = true;
        keepRunning = true;

        if (Math.abs(a.targetT - a.t) < 0.006 && Math.abs(a.v) < 0.08) {
          const finished = this.anim;
          this.anim = null;
          this.curlShadow.visible = false;
          if (finished.commit) {
            this.page = finished.targetPage;
            this._camX = this.getTargetCenterX(this.page);
            this.bookGroup.position.x = this._camX;
            if (this.cb.onFlipEnd) this.cb.onFlipEnd(this.page);
          }
          this.fitCamera();
          this.refreshRestPages().finally(() => {
            if (!this.anim && !this.dragState) {
              this.turnMesh.visible = false;
              this.markDirty();
            }
          });
        }
      } else if (!this.dragState && this.meta) {
        const diff = this.hoverTarget - this.hoverHeight;
        if (Math.abs(diff) > 0.004) {
          this.hoverHeight += diff * Math.min(1, dt * 11);
          const isOpen = this.leftMesh.visible && this.rightMesh.visible;
          const restA = isOpen ? Math.PI * 0.22 : 0;
          if (this.hoverSide > 0 && this.rightMesh.visible) {
            this.fillLeftRightProfile('right', restA, 'closed', 0);
            this.writeSheetVerts(this.rightGeo, 0, this.hoverHeight, 1);
            needsRender = true;
            keepRunning = true;
          } else if (this.hoverSide < 0 && this.leftMesh.visible) {
            this.fillLeftRightProfile('left', restA, 'closed', 0);
            this.writeSheetVerts(this.leftGeo, 0, this.hoverHeight, -1);
            needsRender = true;
            keepRunning = true;
          }
        }
      }

      if (needsRender) {
        this._dirty = false;
        this.renderer.render(this.scene, this.camera);
      }
      if (keepRunning || this._dirty) {
        this._raf = requestAnimationFrame(this._loopFn);
      }
    };
  }

  dispose() {
    cancelAnimationFrame(this._raf);
    this._raf = 0;
    if (this._onContextLost && this.canvas) {
      this.canvas.removeEventListener('webglcontextlost', this._onContextLost);
    }
    if (this._onWinPtrUp) window.removeEventListener('pointerup', this._onWinPtrUp);
    if (this._onWinPtrCancel) window.removeEventListener('pointercancel', this._onWinPtrCancel);
    if (this._resizeObserver) {
      this._resizeObserver.disconnect();
      this._resizeObserver = null;
    }
    this.texCache.forEach((t) => this.releaseTex(t));
    this.texCache.clear();
    const wt = this.whiteTex;
    this.whiteTex = null;
    [this.leftGeo, this.rightGeo, this.turnGeo, this.leftStack?.geometry, this.contactShadow?.geometry, this.curlShadow?.geometry]
      .forEach((g) => { if (g && g.dispose) g.dispose(); });
    const mats = [this.leftMat, this.rightMat, this.turnMat, this.contactShadow?.material, this.curlShadow?.material];
    if (Array.isArray(this.leftStack?.material)) mats.push(...this.leftStack.material);
    new Set(mats).forEach((m) => {
      if (!m) return;
      if (m.map && m.map !== wt && m.map.dispose) m.map.dispose();
      if (m.dispose) m.dispose();
    });
    if (wt) wt.dispose();
    this.renderer.dispose();
    this.canvas.remove();
  }
}
