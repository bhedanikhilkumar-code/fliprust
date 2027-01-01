/* High-performance photorealistic WebGL 3D flipbook renderer.
   Features natural angled reading camera, striped stacked-paper volume edges,
   matte cover backing board, baked spine gutter shading, dual warm/cool paper lighting,
   moving curl shadow & sheen, zero per-frame allocations, and on-demand 60 FPS rendering. */

export class Book3DEngine {
  constructor(THREE, container, callbacks) {
    this.THREE = THREE;
    this.container = container;
    this.cb = callbacks || {};

    this.resX = 20;
    this.resZ = 10;
    this.wave = 0.68;
    this.cornerFlex = 0.52;
    this.cornerBend = 10.5;
    this.cornerDev = 0.30;

    this.bookW = 0.21;
    this.bookH = 0.297;
    this.thickness = 0.011;
    this.aspect = 0.21 / 0.297;

    this.totalPages = 1;
    this.page = 1;
    this.singleMode = false;
    this.rtl = false;
    this.lightLevel = 1.0;

    this.texLoader = new THREE.TextureLoader();
    this.texLoader.setCrossOrigin('anonymous');
    this.texCache = new Map();
    this.whiteTex = this.makeWhiteTexture();

    // Reusable scratch buffers (zero heap allocations per frame)
    this._profX = new Float32Array(this.resX);
    this._profY = new Float32Array(this.resX);
    this._lrX = new Float32Array(this.resX);
    this._lrY = new Float32Array(this.resX);
    this._cpX = new Float32Array(5);
    this._cpY = new Float32Array(5);
    this._tmpVec = new THREE.Vector3();
    this._axisVec = new THREE.Vector3();

    this.anim = null;
    this.hoverSide = 0;
    this.hoverHeight = 0;
    this.hoverTarget = 0;
    this.dragState = null;

    this.scale = 0.95;
    this.panX = 0;
    this.panY = 0;
    this._dirty = true;

    this.initScene();
    this.buildControlSplines();
    this.buildMeshes();
    this.bindEvents();
    this.startLoop();
  }

  markDirty() { this._dirty = true; }

  makeWhiteTexture() {
    const c = document.createElement('canvas');
    c.width = 2; c.height = 2;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fcfbf8';
    ctx.fillRect(0, 0, 2, 2);
    const t = new this.THREE.CanvasTexture(c);
    t.colorSpace = this.THREE.SRGBColorSpace;
    return t;
  }

  // Realistic horizontally-lined stacked paper edge texture
  makePaperEdgeTexture() {
    const c = document.createElement('canvas');
    c.width = 64; c.height = 64;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#f4f2ec';
    ctx.fillRect(0, 0, 64, 64);
    for (let y = 0; y < 64; y += 2) {
      const tone = y % 6 === 0 ? '#ccc8be' : (y % 4 === 0 ? '#dedbd3' : '#e8e5de');
      ctx.fillStyle = tone;
      ctx.fillRect(0, y, 64, 1);
    }
    const t = new this.THREE.CanvasTexture(c);
    t.wrapS = this.THREE.RepeatWrapping;
    t.wrapT = this.THREE.RepeatWrapping;
    t.colorSpace = this.THREE.SRGBColorSpace;
    return t;
  }

  // Soft wide ambient shadow on desk surface beneath book
  makeSoftShadowTexture() {
    const c = document.createElement('canvas');
    c.width = 256; c.height = 256;
    const ctx = c.getContext('2d');
    const g = ctx.createRadialGradient(128, 134, 34, 128, 134, 124);
    g.addColorStop(0, 'rgba(0,0,0,0.34)');
    g.addColorStop(0.55, 'rgba(0,0,0,0.19)');
    g.addColorStop(0.82, 'rgba(0,0,0,0.06)');
    g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 256, 256);
    return new this.THREE.CanvasTexture(c);
  }

  // Baked spine crease + warm crest highlight overlay for open spreads
  makeGutterTexture() {
    const c = document.createElement('canvas');
    c.width = 128; c.height = 8;
    const ctx = c.getContext('2d');
    const g = ctx.createLinearGradient(0, 0, 128, 0);
    g.addColorStop(0.0, 'rgba(0,0,0,0)');
    g.addColorStop(0.28, 'rgba(0,0,0,0.03)');
    g.addColorStop(0.45, 'rgba(0,0,0,0.16)');
    g.addColorStop(0.50, 'rgba(0,0,0,0.34)');
    g.addColorStop(0.55, 'rgba(0,0,0,0.15)');
    g.addColorStop(0.72, 'rgba(0,0,0,0.025)');
    g.addColorStop(1.0, 'rgba(0,0,0,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 128, 8);
    return new this.THREE.CanvasTexture(c);
  }

  // Dynamic soft shadow cast by the turning sheet onto the opposite page
  makeCurlShadowTexture() {
    const c = document.createElement('canvas');
    c.width = 128; c.height = 8;
    const ctx = c.getContext('2d');
    const g = ctx.createLinearGradient(0, 0, 128, 0);
    g.addColorStop(0.0, 'rgba(0,0,0,0)');
    g.addColorStop(0.32, 'rgba(0,0,0,0.14)');
    g.addColorStop(0.50, 'rgba(0,0,0,0.36)');
    g.addColorStop(0.68, 'rgba(0,0,0,0.12)');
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
    // Slightly wider 32deg FOV accentuates realistic 3D depth on open pages and flying turns!
    this.camera = new THREE.PerspectiveCamera(32, w / h, 0.05, 20);
    this.camera.up.set(0, 0, -1);

    this.renderer = new THREE.WebGLRenderer({
      alpha: true,
      antialias: true,
      powerPreference: 'high-performance',
    });
    // Full crisp DPR (up to 2.5x) so zoomed text stays razor-sharp!
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2.5));
    this.renderer.setSize(w, h);
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.shadowMap.enabled = false;

    this.canvas = this.renderer.domElement;
    this.canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:block;touch-action:none;will-change:transform;';
    this.container.appendChild(this.canvas);

    // Three-point editorial lighting for silky curved paper highlights
    this.ambient = new THREE.AmbientLight(0xf6f4f0, 0.78);
    this.scene.add(this.ambient);

    // Warm key light from top-left creates glossy gradient across arched pages
    this.keyLight = new THREE.DirectionalLight(0xfffaf0, 0.52);
    this.keyLight.position.set(-0.55, 1.75, 0.65);
    this.scene.add(this.keyLight);

    // Subtle cool rim/fill light from right balances dark inner curve
    this.fillLight = new THREE.DirectionalLight(0xeef4ff, 0.24);
    this.fillLight.position.set(0.75, 1.25, -0.35);
    this.scene.add(this.fillLight);

    this.bookGroup = new THREE.Group();
    this.scene.add(this.bookGroup);

    // Grounded soft desk shadow
    this.contactShadow = new THREE.Mesh(
      new THREE.PlaneGeometry(1, 1),
      new THREE.MeshBasicMaterial({ map: this.makeSoftShadowTexture(), transparent: true, opacity: 0.92, depthWrite: false })
    );
    this.contactShadow.rotation.x = -Math.PI / 2;
    this.contactShadow.position.set(0.004, -0.011, 0.012);
    this.bookGroup.add(this.contactShadow);

    // Slim hardcover backing board (subtle dark matte rim peeking slightly around book)
    const coverMat = new THREE.MeshStandardMaterial({ color: 0x262930, roughness: 0.85, metalness: 0.04 });
    this.coverBoard = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), coverMat);
    this.coverBoard.position.y = -0.009;
    this.bookGroup.add(this.coverBoard);

    // Dynamic curl shadow strip cast onto resting page during flip
    this.curlShadow = new THREE.Mesh(
      new THREE.PlaneGeometry(1, 1),
      new THREE.MeshBasicMaterial({ map: this.makeCurlShadowTexture(), transparent: true, opacity: 0, depthWrite: false })
    );
    this.curlShadow.rotation.x = -Math.PI / 2;
    this.curlShadow.position.y = 0.007;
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
      [0, 0.032, 0.019, 0.004, 0.0002],
      [0, 0.068, 0.039, 0.0085, 0.0004],
      [0, 0.228, 0.398, 0.506, 0.584],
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

  createScreenOrientedGeo() {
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
    geo.setIndex(indices);
    return geo;
  }

  createPaperMat(map) {
    return new this.THREE.MeshStandardMaterial({
      map: map || this.whiteTex,
      roughness: 0.72,
      metalness: 0.01,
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
    const maxDist = (1 - this.cornerFlex) * Math.min(w, h) * 1.4;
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
            const theta = this.cornerDev * cornerLift / (1 + Math.exp(-this.cornerBend * (k - 0.42)));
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
    this.leftGeo = this.createScreenOrientedGeo();
    this.leftMat = this.createPaperMat(this.whiteTex);
    this.leftMesh = new THREE.Mesh(this.leftGeo, this.leftMat);

    this.rightGeo = this.createScreenOrientedGeo();
    this.rightMat = this.createPaperMat(this.whiteTex);
    this.rightMesh = new THREE.Mesh(this.rightGeo, this.rightMat);

    this.turnGeo = this.createScreenOrientedGeo();
    this.turnMat = this.createPaperMat(this.whiteTex);
    this.turnMesh = new THREE.Mesh(this.turnGeo, this.turnMat);
    this.turnMesh.visible = false;

    this.bookGroup.add(this.leftMesh, this.rightMesh, this.turnMesh);

    // Striped stacked-paper volume blocks beneath left & right sides
    const paperEdgeTex = this.makePaperEdgeTexture();
    const edgeMat = new THREE.MeshStandardMaterial({
      map: paperEdgeTex,
      roughness: 0.9,
      metalness: 0,
    });
    const topMat = new THREE.MeshStandardMaterial({ color: 0xfaf9f5, roughness: 0.9, metalness: 0 });
    const stackMats = [edgeMat, edgeMat, topMat, topMat, edgeMat, edgeMat];
    const box = new THREE.BoxGeometry(1, 1, 1);
    this.leftStack = new THREE.Mesh(box, stackMats);
    this.rightStack = new THREE.Mesh(box, stackMats);
    this.bookGroup.add(this.leftStack, this.rightStack);

    // Soft center spine gutter crease overlay (placed just above resting spine peak so it never clips pages)
    this.gutterOverlay = new THREE.Mesh(
      new THREE.PlaneGeometry(1, 1),
      new THREE.MeshBasicMaterial({ map: this.makeGutterTexture(), transparent: true, opacity: 0.78, depthWrite: false })
    );
    this.gutterOverlay.rotation.x = -Math.PI / 2;
    this.gutterOverlay.position.y = 0.012;
    this.bookGroup.add(this.gutterOverlay);
    this._refreshSeq = 0;
  }

  setBook(meta, initialPage = 1) {
    this.meta = meta;
    this.totalPages = meta.page_count;
    this.aspect = Math.max(0.45, Math.min(2.2, meta.aspect_ratio || 0.707));
    this.bookH = 0.297;
    this.bookW = this.bookH * this.aspect;
    this.thickness = Math.min(0.018, Math.max(0.005, this.totalPages * 0.0008));

    this.texCache.forEach((t) => t.dispose());
    this.texCache.clear();
    this.page = Math.max(1, Math.min(initialPage, this.totalPages));
    this.anim = null;
    this.dragState = null;
    this.turnMesh.visible = false;
    this.curlShadow.visible = false;

    this.applyDimensions();
    this.refreshRestPages();
  }

  applyDimensions() {
    this.leftStack.scale.set(this.bookW * 0.994, this.thickness * 0.5, this.bookH * 0.994);
    this.rightStack.scale.set(this.bookW * 0.994, this.thickness * 0.5, this.bookH * 0.994);
    this.curlShadow.scale.set(this.bookW * 0.56, this.bookH * 1.02, 1);
    this.gutterOverlay.scale.set(this.bookW * 0.42, this.bookH * 0.996, 1);
    this.updateFrameChrome(this.page);
    this.fitCamera();
  }

  updateFrameChrome(p = this.page) {
    const isSingle = this.singleMode || this.isClosedCover(p);
    const padX = 0.007;
    const padZ = 0.008;
    const boardH = 0.0024;
    if (isSingle) {
      const cx = -this.getTargetCenterX(p);
      this.contactShadow.scale.set(this.bookW * 1.24, this.bookH * 1.18, 1);
      this.contactShadow.position.x = cx + 0.004;
      this.coverBoard.scale.set(this.bookW + padX, boardH, this.bookH + padZ);
      this.coverBoard.position.set(cx, -this.thickness * 0.65 - boardH, 0);
      this.gutterOverlay.visible = false;
    } else {
      this.contactShadow.scale.set(this.bookW * 2.24, this.bookH * 1.18, 1);
      this.contactShadow.position.x = 0.004;
      this.coverBoard.scale.set(this.bookW * 2 + padX * 1.6, boardH, this.bookH + padZ);
      this.coverBoard.position.set(0, -this.thickness * 0.65 - boardH, 0);
      this.gutterOverlay.visible = true;
    }
  }

  setLayout(singleMode, rtl = false) {
    this.singleMode = singleMode;
    this.rtl = rtl;
    this.updateFrameChrome(this.page);
    this.fitCamera();
    this.refreshRestPages();
  }

  setLighting(val) {
    this.lightLevel = val;
    this.ambient.intensity = 0.56 + 0.34 * val;
    this.keyLight.intensity = 0.30 + 0.32 * val;
    this.fillLight.intensity = 0.14 + 0.18 * val;
    this.markDirty();
  }

  setZoomPan(scale, panX, panY) {
    this.scale = scale;
    this.panX = panX;
    this.panY = panY;
    this.fitCamera();
  }

  isBackCoverPage(p = this.page) {
    return this.totalPages > 1 && this.totalPages % 2 === 0 && p === this.totalPages;
  }

  isClosedCover(p = this.page) {
    return p === 1 || this.isBackCoverPage(p);
  }

  getSpreadPages(p = this.page) {
    if (this.singleMode) return [null, p];
    if (p === 1) return this.rtl ? [1, null] : [null, 1];
    if (this.isBackCoverPage(p)) return this.rtl ? [null, p] : [p, null];
    if (p % 2 === 0) {
      const right = p + 1 <= this.totalPages ? p + 1 : null;
      return this.rtl ? [right, p] : [p, right];
    }
    const left = p - 1 >= 1 ? p - 1 : null;
    return this.rtl ? [p, left] : [left, p];
  }

  getTargetCenterX(p = this.page) {
    if (this.singleMode) return -this.bookW * 0.5;
    if (p === 1) return this.rtl ? this.bookW * 0.5 : -this.bookW * 0.5;
    if (this.isBackCoverPage(p)) return this.rtl ? -this.bookW * 0.5 : this.bookW * 0.5;
    return 0;
  }

  // Natural 14° editorial reading camera angle! Flattens gently when zoomed in for sharp reading.
  fitCamera() {
    const w = this.container.clientWidth || window.innerWidth;
    const h = this.container.clientHeight || window.innerHeight;
    if (w < 10 || h < 10) return;

    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);

    const isVisSingle = this.singleMode || this.isClosedCover(this.page);
    const visW = isVisSingle ? this.bookW * 1.18 : this.bookW * 2.16;
    const visH = this.bookH * 1.24;

    const fovRad = (this.camera.fov * Math.PI) / 180;
    const availH = Math.max(0.15, 1 - 116 / Math.max(300, h));
    const availW = w < 500 ? 0.90 : 0.86;

    const distH = (visH / 2) / (Math.tan(fovRad / 2) * availH);
    const distW = (visW / 2) / (Math.tan(fovRad / 2) * this.camera.aspect * availW);
    const dist = Math.max(distH, distW) / this.scale;

    // 14.5 deg reading tilt on default view, flattening toward 4 deg when zoomed in
    const zoomFlatten = Math.max(0.25, 1 - (this.scale - 0.95) * 0.48);
    const tiltRad = (14.5 * Math.PI / 180) * zoomFlatten;
    const camY = Math.cos(tiltRad) * dist;
    const camZ = Math.sin(tiltRad) * dist;

    const worldPerPx = (2 * dist * Math.tan(fovRad / 2)) / h;
    const offX = -this.panX * worldPerPx;
    const offZ = -this.panY * worldPerPx;
    this.camera.position.set(offX, camY, camZ + offZ);
    this.camera.lookAt(offX, -0.004, offZ - 0.008 * zoomFlatten);
    this.markDirty();
  }

  // Pre-rasterize SVG & image pages onto a high-res CanvasTexture (up to 1600px wide)
  // so zoomed text stays razor-sharp AND never disappears from incomplete SVG decode!
  async loadTexture(pageNum) {
    if (!pageNum || pageNum < 1 || pageNum > this.totalPages) return this.whiteTex;
    if (this.texCache.has(pageNum)) return this.texCache.get(pageNum);
    const url = this.cb.getPageUrl ? await this.cb.getPageUrl(pageNum) : null;
    if (!url) return this.whiteTex;

    return new Promise((resolve) => {
      const img = new Image();
      if (/^https?:\/\//i.test(url) && !url.startsWith(window.location.origin)) {
        img.crossOrigin = 'anonymous';
      }
      img.onload = async () => {
        try {
          if (img.decode) await img.decode().catch(() => {});
          const natW = img.naturalWidth || 1000;
          const natH = img.naturalHeight || Math.round(natW / this.aspect);
          // Upscale SVGs/small pages cleanly for razor-sharp zoomed text (capped at 1800px for mobile VRAM)
          const targetW = Math.min(1800, Math.max(1280, natW));
          const targetH = Math.round(targetW * (natH / Math.max(1, natW)));
          const canvas = document.createElement('canvas');
          canvas.width = targetW;
          canvas.height = targetH;
          const ctx = canvas.getContext('2d', { alpha: false });
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, targetW, targetH);
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = 'high';
          ctx.drawImage(img, 0, 0, targetW, targetH);

          const tex = new this.THREE.CanvasTexture(canvas);
          tex.colorSpace = this.THREE.SRGBColorSpace;
          tex.generateMipmaps = true;
          tex.minFilter = this.THREE.LinearMipmapLinearFilter;
          tex.magFilter = this.THREE.LinearFilter;
          tex.anisotropy = this.renderer.capabilities.getMaxAnisotropy();
          tex.needsUpdate = true;
          this.texCache.set(pageNum, tex);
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

  async refreshRestPages() {
    if (!this.meta) return;
    const seq = ++this._refreshSeq;
    const p = this.page;
    const [lNum, rNum] = this.getSpreadPages(p);
    const [lTex, rTex] = await Promise.all([
      lNum ? this.loadTexture(lNum) : Promise.resolve(null),
      rNum ? this.loadTexture(rNum) : Promise.resolve(null),
    ]);
    // Ignore stale async completions so rapid page flips never overwrite or hide current pages!
    if (seq !== this._refreshSeq) return;

    const progress = (p - 1) / Math.max(1, this.totalPages - 1);
    const hLeft = Math.max(0.0022, progress * this.thickness);
    const hRight = Math.max(0.0022, (1 - progress) * this.thickness);
    const isOpen = !!lNum && !!rNum;
    const restA = isOpen ? Math.PI * 0.24 : 0.0;

    if (lNum && lTex) {
      this.leftMat.map = lTex;
      this.leftMat.needsUpdate = true;
      this.fillLeftRightProfile('left', restA, 'closed', 0);
      this.writeSheetVerts(this.leftGeo, 0, 0, -1);
      this.leftStack.scale.y = hLeft;
      this.leftStack.position.set(-this.bookW * 0.5, -hLeft * 0.5 - 0.0005, 0);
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
      this.rightStack.scale.y = hRight;
      this.rightStack.position.set(this.bookW * 0.5, -hRight * 0.5 - 0.0005, 0);
      this.rightMesh.visible = true;
      this.rightStack.visible = true;
    } else {
      this.rightMesh.visible = false;
      this.rightStack.visible = false;
    }

    // Keep gutter overlay cleanly above resting arch peak (never slices through pages)
    this.gutterOverlay.position.y = isOpen ? 0.014 : 0.001;

    if (!this.anim && !this.dragState) {
      this.bookGroup.position.x = this.getTargetCenterX(p);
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

    this.fillLeftRightProfile(onLeft ? 'left' : 'right', localAngle, 'opened', 0.0025);
    this.writeSheetVerts(this.turnGeo, 0.0022, cornerLift, onLeft ? -1 : 1);

    const arch = Math.sin(ct * Math.PI);
    this.curlShadow.visible = arch > 0.02;
    if (this.curlShadow.visible) {
      this.curlShadow.material.opacity = arch * 0.62;
      this.curlShadow.position.x = Math.cos(angle) * this.bookW * 0.42;
    }
    this.markDirty();
  }

  // Buttery critically-damped RK4 spring-sigmoid (silky lift -> wide arch -> soft cushion settle)
  stepSpring(pos, vel, target, dt) {
    const accel = (p, v) => {
      const diff = Math.max(-2.0, Math.min(2.0, 9.0 * (p - target)));
      return 26 * (2 / (1 + Math.exp(diff)) - 1) - 8.6 * v;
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

  nextTarget(p = this.page) {
    if (this.singleMode) return Math.min(this.totalPages, p + 1);
    if (p === 1) return Math.min(this.totalPages, 2);
    const even = p % 2 === 0 ? p : p - 1;
    return Math.min(this.totalPages, even + 2);
  }
  prevTarget(p = this.page) {
    if (this.singleMode) return Math.max(1, p - 1);
    if (p <= 2) return 1;
    const even = p % 2 === 0 ? p : p - 1;
    return Math.max(1, even - 2);
  }

  async prepareFlip(targetPage, isFwd) {
    const [curL, curR] = this.getSpreadPages(this.page);
    const [nxtL, nxtR] = this.getSpreadPages(targetPage);

    let frontNum, backNum, underL, underR;
    if (this.singleMode) {
      frontNum = isFwd ? this.page : targetPage;
      backNum = isFwd ? targetPage : this.page;
      underL = null;
      underR = isFwd ? targetPage : this.page;
    } else if (isFwd) {
      frontNum = curR; backNum = nxtL; underL = curL; underR = nxtR;
    } else {
      frontNum = nxtR; backNum = curL; underL = nxtL; underR = curR;
    }

    const [frontTex, backTex, uLTex, uRTex] = await Promise.all([
      this.loadTexture(frontNum),
      this.loadTexture(backNum),
      this.loadTexture(underL),
      this.loadTexture(underR),
    ]);

    // Keep current meshes visible until all textures are decoded; update atomically!
    if (underL) {
      this.leftMat.map = uLTex;
      this.leftMat.needsUpdate = true;
      this.fillLeftRightProfile('left', Math.PI * 0.24, 'closed', 0);
      this.writeSheetVerts(this.leftGeo, 0, 0, -1);
      this.leftMesh.visible = true;
      this.leftStack.visible = true;
    } else {
      this.leftMesh.visible = false;
      this.leftStack.visible = false;
    }
    if (underR) {
      this.rightMat.map = uRTex;
      this.rightMat.needsUpdate = true;
      this.fillLeftRightProfile('right', Math.PI * 0.24, 'closed', 0);
      this.writeSheetVerts(this.rightGeo, 0, 0, 1);
      this.rightMesh.visible = true;
      this.rightStack.visible = true;
    } else {
      this.rightMesh.visible = false;
      this.rightStack.visible = false;
    }

    this.turnMesh.visible = true;
    this.gutterOverlay.visible = !!(underL && underR);
    this.contactShadow.scale.set(this.bookW * 2.24, this.bookH * 1.18, 1);
    this.contactShadow.position.x = 0.004;
    this.coverBoard.scale.set(this.bookW * 2 + 0.011, 0.0024, this.bookH + 0.008);
    this.coverBoard.position.set(0, -this.thickness * 0.65 - 0.0024, 0);

    const startT = isFwd ? 0.01 : 0.99;
    this.renderTurnSheetAt(startT, frontTex, backTex, 0);

    return {
      targetPage, isFwd, t: startT, v: 0, frontTex, backTex,
      fromX: this.getTargetCenterX(this.page),
      toX: this.getTargetCenterX(targetPage),
    };
  }

  async flipTo(targetPage, isFwd) {
    if (!this.meta || this.dragState) return;
    if (this.anim) {
      const prev = this.anim;
      this.anim = null;
      this.turnMesh.visible = false;
      this.curlShadow.visible = false;
      if (prev.commit) this.page = prev.targetPage;
      await this.refreshRestPages();
    }
    targetPage = Math.max(1, Math.min(this.totalPages, targetPage));
    if (targetPage === this.page) return;
    if (isFwd === undefined) isFwd = targetPage > this.page;

    if (this.cb.onFlipStart) this.cb.onFlipStart(targetPage);
    const session = await this.prepareFlip(targetPage, isFwd);
    this.anim = {
      ...session,
      targetT: isFwd ? 1 : 0,
      v: isFwd ? 1.5 : -1.5,
      commit: true,
    };
    this.markDirty();
  }

  bindEvents() {
    let pointerDown = null;
    let moved = false;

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
      if (this.dragState && pointerDown) {
        const dx = e.clientX - pointerDown.x;
        const span = Math.max(160, (this.canvas.clientWidth || 600) * 0.42);
        const frac = this.dragState.isFwd
          ? Math.max(0.01, Math.min(0.99, -dx / span))
          : Math.max(0.01, Math.min(0.99, 1 - dx / span));
        this.dragState.t = frac;
        this.dragState.lastVx = (e.clientX - pointerDown.lastX) / Math.max(8, performance.now() - pointerDown.lastT);
        pointerDown.lastX = e.clientX;
        pointerDown.lastT = performance.now();

        if (!this.dragState.pending) {
          this.renderTurnSheetAt(frac, this.dragState.frontTex, this.dragState.backTex, Math.sin(frac * Math.PI) * 0.22);
          const pCenter = this.dragState.isFwd ? frac : 1 - frac;
          this.bookGroup.position.x = this.dragState.fromX + (this.dragState.toX - this.dragState.fromX) * pCenter;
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
            this.dragState = {
              pending: true, isFwd, target, t: isFwd ? 0.01 : 0.99,
              fromX: this.getTargetCenterX(this.page),
              toX: this.getTargetCenterX(target),
              lastVx: 0,
            };
            const session = await this.prepareFlip(target, isFwd);
            if (this.dragState) Object.assign(this.dragState, session, { pending: false });
          }
        }
        return;
      }

      if (!this.anim && !this.dragState && this.scale <= 1.02) {
        const hit = getHit(e.clientX, e.clientY);
        if (hit) {
          const lx = hit.point.x - this.bookGroup.position.x;
          const lz = hit.point.z;
          const isRC = lx > this.bookW * 0.42 && lz > this.bookH * 0.08;
          const isLC = lx < -this.bookW * 0.42 && lz > this.bookH * 0.08;
          if (isRC && this.nextTarget() !== this.page) {
            this.hoverSide = 1; this.hoverTarget = 0.78;
            this.canvas.style.cursor = 'grab';
          } else if (isLC && this.prevTarget() !== this.page) {
            this.hoverSide = -1; this.hoverTarget = 0.78;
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
      if (this.scale > 1.02 || this.anim) return;
      pointerDown = { x: e.clientX, y: e.clientY, lastX: e.clientX, lastT: performance.now() };
      moved = false;
      this.hoverTarget = 0;
      this.markDirty();
    });

    const endDrag = () => {
      if (this.dragState) {
        const ds = this.dragState;
        this.dragState = null;
        if (!ds.pending) {
          const fast = ds.isFwd ? ds.lastVx < -0.45 : ds.lastVx > 0.45;
          const commit = ds.isFwd ? (ds.t > 0.34 || fast) : (ds.t < 0.66 || fast);
          const targetT = commit ? (ds.isFwd ? 1 : 0) : (ds.isFwd ? 0 : 1);
          this.anim = { ...ds, targetT, v: targetT > ds.t ? 1.3 : -1.3, commit };
          this.markDirty();
        }
      } else if (pointerDown && !moved && this.scale <= 1.02 && !this.anim) {
        const hit = getHit(pointerDown.x, pointerDown.y);
        if (hit) {
          const lx = hit.point.x - this.bookGroup.position.x;
          if (lx > this.bookW * 0.14) {
            const t = this.rtl ? this.prevTarget() : this.nextTarget();
            if (t !== this.page) this.flipTo(t, !this.rtl);
          } else if (lx < -this.bookW * 0.14) {
            const t = this.rtl ? this.nextTarget() : this.prevTarget();
            if (t !== this.page) this.flipTo(t, this.rtl);
          }
        }
      }
      pointerDown = null;
    };
    this.canvas.addEventListener('pointerup', endDrag);
    this.canvas.addEventListener('pointercancel', endDrag);
    this.canvas.addEventListener('pointerleave', () => { this.hoverTarget = 0; this.markDirty(); });
  }

  startLoop() {
    let last = performance.now();
    const loop = (now) => {
      this._raf = requestAnimationFrame(loop);
      const dt = Math.min(0.032, (now - last) / 1000);
      last = now;

      let needsRender = this._dirty;

      if (this.anim) {
        const a = this.anim;
        for (let s = 0; s < 2; s++) {
          [a.t, a.v] = this.stepSpring(a.t, a.v, a.targetT, dt * 0.5);
        }
        const ct = Math.max(0.001, Math.min(0.999, a.t));
        this.renderTurnSheetAt(ct, a.frontTex, a.backTex, Math.sin(ct * Math.PI) * 0.16);
        const prog = a.isFwd ? ct : 1 - ct;
        this.bookGroup.position.x = a.fromX + (a.toX - a.fromX) * prog;
        needsRender = true;

        if (Math.abs(a.targetT - a.t) < 0.005 && Math.abs(a.v) < 0.07) {
          const finished = this.anim;
          this.anim = null;
          this.curlShadow.visible = false;
          if (finished.commit) {
            this.page = finished.targetPage;
            if (this.cb.onFlipEnd) this.cb.onFlipEnd(this.page);
          }
          // Swap resting pages FIRST, only hide turning sheet AFTER resting spread is updated (zero blank flash!)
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
          const restA = isOpen ? Math.PI * 0.24 : 0;
          if (this.hoverSide > 0 && this.rightMesh.visible) {
            this.fillLeftRightProfile('right', restA, 'closed', 0);
            this.writeSheetVerts(this.rightGeo, 0, this.hoverHeight, 1);
            needsRender = true;
          } else if (this.hoverSide < 0 && this.leftMesh.visible) {
            this.fillLeftRightProfile('left', restA, 'closed', 0);
            this.writeSheetVerts(this.leftGeo, 0, this.hoverHeight, -1);
            needsRender = true;
          }
        }
      }

      if (needsRender) {
        this._dirty = false;
        this.renderer.render(this.scene, this.camera);
      }
    };
    this._raf = requestAnimationFrame(loop);
  }

  dispose() {
    cancelAnimationFrame(this._raf);
    this.renderer.dispose();
    this.canvas.remove();
  }
}
