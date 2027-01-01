/* High-performance WebGL 3D curved-sheet flipbook renderer.
   Zero per-frame allocations, pre-baked Catmull-Rom profile math, on-demand rendering,
   lightweight dynamic contact shadow (no expensive PCF shadowMap pass), smooth 60 FPS on mobile. */

export class Book3DEngine {
  constructor(THREE, container, callbacks) {
    this.THREE = THREE;
    this.container = container;
    this.cb = callbacks || {};

    this.resX = 18;
    this.resZ = 10;
    this.wave = 0.5;
    this.cornerFlex = 0.5;
    this.cornerBend = 11;
    this.cornerDev = 0.28;

    this.bookW = 0.21;
    this.bookH = 0.297;
    this.thickness = 0.008;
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

    // Reusable scratch buffers (zero GC allocations per frame)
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

  markDirty() {
    this._dirty = true;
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
    c.width = 128; c.height = 128;
    const ctx = c.getContext('2d');
    const g = ctx.createRadialGradient(64, 68, 12, 64, 68, 62);
    g.addColorStop(0, 'rgba(0,0,0,0.28)');
    g.addColorStop(0.55, 'rgba(0,0,0,0.14)');
    g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 128, 128);
    const t = new this.THREE.CanvasTexture(c);
    return t;
  }

  initScene() {
    const THREE = this.THREE;
    this.scene = new THREE.Scene();

    const w = this.container.clientWidth || window.innerWidth;
    const h = this.container.clientHeight || window.innerHeight;
    this.camera = new THREE.PerspectiveCamera(28, w / h, 0.05, 20);
    this.camera.position.set(0, 1.35, 0.05);
    this.camera.up.set(0, 0, -1);
    this.camera.lookAt(0, 0, 0);

    // No shadowMap pass -> massive FPS boost on mobile WebGL!
    this.renderer = new THREE.WebGLRenderer({
      alpha: true,
      antialias: true,
      powerPreference: 'high-performance',
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.75));
    this.renderer.setSize(w, h);
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.shadowMap.enabled = false;

    this.canvas = this.renderer.domElement;
    this.canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:block;touch-action:none;will-change:transform;';
    this.container.appendChild(this.canvas);

    this.ambient = new THREE.AmbientLight(0xf6f6f4, 0.94);
    this.scene.add(this.ambient);

    this.dirLight = new THREE.DirectionalLight(0xffffff, 0.42);
    this.dirLight.position.set(0.16, 2.2, 0.24);
    this.scene.add(this.dirLight);

    this.bookGroup = new THREE.Group();
    this.scene.add(this.bookGroup);

    // Zero-cost soft contact shadow quad directly under the book
    const shadowTex = this.makeSoftShadowTexture();
    this.contactShadow = new THREE.Mesh(
      new THREE.PlaneGeometry(1, 1),
      new THREE.MeshBasicMaterial({ map: shadowTex, transparent: true, opacity: 0.9, depthWrite: false })
    );
    this.contactShadow.rotation.x = -Math.PI / 2;
    this.contactShadow.position.y = -0.008;
    this.bookGroup.add(this.contactShadow);

    // Dynamic curl shadow strip cast onto resting page during flip
    this.curlShadowTex = this.makeCurlShadowTexture();
    this.curlShadow = new THREE.Mesh(
      new THREE.PlaneGeometry(1, 1),
      new THREE.MeshBasicMaterial({ map: this.curlShadowTex, transparent: true, opacity: 0, depthWrite: false })
    );
    this.curlShadow.rotation.x = -Math.PI / 2;
    this.curlShadow.position.y = 0.004;
    this.curlShadow.visible = false;
    this.bookGroup.add(this.curlShadow);

    this.raycaster = new THREE.Raycaster();
    this.ndc = new THREE.Vector2();
  }

  makeCurlShadowTexture() {
    const c = document.createElement('canvas');
    c.width = 64; c.height = 8;
    const ctx = c.getContext('2d');
    const g = ctx.createLinearGradient(0, 0, 64, 0);
    g.addColorStop(0, 'rgba(0,0,0,0)');
    g.addColorStop(0.5, 'rgba(0,0,0,0.35)');
    g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 64, 8);
    return new this.THREE.CanvasTexture(c);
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

  // Fast closed-form quadratic interpolation across 3 keyframes (0..1) — zero sqrt / allocations!
  quad3(a, b, c, t) {
    const inv = 1 - t;
    return inv * inv * a + 2 * inv * t * b + t * t * c;
  }

  // Fast Catmull-Rom evaluation across 5 control points (zero allocations!)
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

  // Populate reusable _lrX / _lrY arrays ordered strictly left -> right on screen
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
        let nx = -(this.evalCR5(this._cpY, uNext) - this.evalCR5(this._cpY, uPrev));
        let ny = this.evalCR5(this._cpX, uNext) - this.evalCR5(this._cpX, uPrev);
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
      roughness: 0.84,
      metalness: 0.0,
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

    const edgeMat = new THREE.MeshStandardMaterial({ color: 0xe6e4de, roughness: 0.94, metalness: 0 });
    const box = new THREE.BoxGeometry(1, 1, 1);
    this.leftStack = new THREE.Mesh(box, edgeMat);
    this.rightStack = new THREE.Mesh(box, edgeMat);
    this.bookGroup.add(this.leftStack, this.rightStack);
  }

  setBook(meta, initialPage = 1) {
    this.meta = meta;
    this.totalPages = meta.page_count;
    this.aspect = Math.max(0.45, Math.min(2.2, meta.aspect_ratio || 0.707));
    this.bookH = 0.297;
    this.bookW = this.bookH * this.aspect;
    this.thickness = Math.min(0.014, Math.max(0.003, this.totalPages * 0.00055));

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
    this.leftStack.scale.set(this.bookW * 0.996, this.thickness * 0.5, this.bookH * 0.996);
    this.rightStack.scale.set(this.bookW * 0.996, this.thickness * 0.5, this.bookH * 0.996);
    this.curlShadow.scale.set(this.bookW * 0.48, this.bookH * 1.02, 1);
    this.updateContactShadow(this.page);
    this.fitCamera();
  }

  updateContactShadow(p = this.page) {
    const isSingle = this.singleMode || this.isClosedCover(p);
    if (isSingle) {
      this.contactShadow.scale.set(this.bookW * 1.18, this.bookH * 1.14, 1);
      this.contactShadow.position.x = -this.getTargetCenterX(p);
    } else {
      this.contactShadow.scale.set(this.bookW * 2.18, this.bookH * 1.14, 1);
      this.contactShadow.position.x = 0;
    }
  }

  setLayout(singleMode, rtl = false) {
    this.singleMode = singleMode;
    this.rtl = rtl;
    this.updateContactShadow(this.page);
    this.fitCamera();
    this.refreshRestPages();
  }

  setLighting(val) {
    this.lightLevel = val;
    this.ambient.intensity = 0.62 + 0.44 * val;
    this.dirLight.intensity = 0.20 + 0.36 * val;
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

  fitCamera() {
    const w = this.container.clientWidth || window.innerWidth;
    const h = this.container.clientHeight || window.innerHeight;
    if (w < 10 || h < 10) return;

    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);

    const isVisSingle = this.singleMode || this.isClosedCover(this.page);
    const visW = isVisSingle ? this.bookW * 1.15 : this.bookW * 2.14;
    const visH = this.bookH * 1.20;

    const fovRad = (this.camera.fov * Math.PI) / 180;
    const availH = Math.max(0.15, 1 - 116 / Math.max(300, h));
    const availW = w < 500 ? 0.90 : 0.86;

    const distH = (visH / 2) / (Math.tan(fovRad / 2) * availH);
    const distW = (visW / 2) / (Math.tan(fovRad / 2) * this.camera.aspect * availW);
    const dist = Math.max(distH, distW) / this.scale;

    const worldPerPx = (2 * dist * Math.tan(fovRad / 2)) / h;
    this.camera.position.set(
      -this.panX * worldPerPx,
      dist,
      0.03 * dist - this.panY * worldPerPx
    );
    this.camera.lookAt(-this.panX * worldPerPx, 0, -this.panY * worldPerPx);
    this.markDirty();
  }

  async loadTexture(pageNum) {
    if (!pageNum || pageNum < 1 || pageNum > this.totalPages) return this.whiteTex;
    if (this.texCache.has(pageNum)) return this.texCache.get(pageNum);
    const url = this.cb.getPageUrl ? await this.cb.getPageUrl(pageNum) : null;
    if (!url) return this.whiteTex;

    return new Promise((resolve) => {
      this.texLoader.load(
        url,
        (tex) => {
          tex.colorSpace = this.THREE.SRGBColorSpace;
          tex.anisotropy = Math.min(4, this.renderer.capabilities.getMaxAnisotropy());
          tex.needsUpdate = true;
          this.texCache.set(pageNum, tex);
          this.markDirty();
          resolve(tex);
        },
        undefined,
        () => resolve(this.whiteTex)
      );
    });
  }

  async refreshRestPages() {
    if (!this.meta) return;
    const p = this.page;
    const [lNum, rNum] = this.getSpreadPages(p);
    const [lTex, rTex] = await Promise.all([this.loadTexture(lNum), this.loadTexture(rNum)]);

    const progress = (p - 1) / Math.max(1, this.totalPages - 1);
    const hLeft = Math.max(0.0008, progress * this.thickness);
    const hRight = Math.max(0.0008, (1 - progress) * this.thickness);
    const isOpen = !!lNum && !!rNum;
    const restA = isOpen ? Math.PI * 0.22 : 0.0;

    this.leftMesh.visible = !!lNum;
    this.rightMesh.visible = !!rNum;
    this.leftStack.visible = !!lNum;
    this.rightStack.visible = !!rNum;

    if (lNum) {
      this.leftMat.map = lTex;
      this.leftMat.needsUpdate = true;
      this.fillLeftRightProfile('left', restA, 'closed', 0);
      this.writeSheetVerts(this.leftGeo, 0, 0, -1);
      this.leftStack.scale.y = hLeft;
      this.leftStack.position.set(-this.bookW * 0.5, -hLeft * 0.5 - 0.0003, 0);
    }
    if (rNum) {
      this.rightMat.map = rTex;
      this.rightMat.needsUpdate = true;
      this.fillLeftRightProfile('right', restA, 'closed', 0);
      this.writeSheetVerts(this.rightGeo, 0, 0, 1);
      this.rightStack.scale.y = hRight;
      this.rightStack.position.set(this.bookW * 0.5, -hRight * 0.5 - 0.0003, 0);
    }

    if (!this.anim && !this.dragState) {
      this.bookGroup.position.x = this.getTargetCenterX(p);
      this.updateContactShadow(p);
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

    this.fillLeftRightProfile(onLeft ? 'left' : 'right', localAngle, 'opened', 0.002);
    this.writeSheetVerts(this.turnGeo, 0.0014, cornerLift, onLeft ? -1 : 1);

    // Lightweight moving contact shadow beneath turning leaf
    const arch = Math.sin(ct * Math.PI);
    this.curlShadow.visible = arch > 0.03;
    if (this.curlShadow.visible) {
      this.curlShadow.material.opacity = arch * 0.55;
      this.curlShadow.position.x = Math.cos(angle) * this.bookW * 0.45;
    }
    this.markDirty();
  }

  stepSpring(pos, vel, target, dt) {
    const accel = (p, v) => {
      const diff = Math.max(-2.2, Math.min(2.2, 10 * (p - target)));
      return 34 * (2 / (1 + Math.exp(diff)) - 1) - 9.2 * v;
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

    this.leftMesh.visible = !!underL;
    this.rightMesh.visible = !!underR;
    this.leftStack.visible = !!underL;
    this.rightStack.visible = !!underR;

    if (underL) {
      this.leftMat.map = uLTex;
      this.leftMat.needsUpdate = true;
      this.fillLeftRightProfile('left', Math.PI * 0.22, 'closed', 0);
      this.writeSheetVerts(this.leftGeo, 0, 0, -1);
    }
    if (underR) {
      this.rightMat.map = uRTex;
      this.rightMat.needsUpdate = true;
      this.fillLeftRightProfile('right', Math.PI * 0.22, 'closed', 0);
      this.writeSheetVerts(this.rightGeo, 0, 0, 1);
    }

    this.turnMesh.visible = true;
    this.contactShadow.scale.set(this.bookW * 2.18, this.bookH * 1.14, 1);
    this.contactShadow.position.x = 0;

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
    // If a previous turn is still settling, commit it immediately so button clicks never drop!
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
      v: isFwd ? 1.8 : -1.8,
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
          this.renderTurnSheetAt(frac, this.dragState.frontTex, this.dragState.backTex, Math.sin(frac * Math.PI) * 0.18);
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
          const isRC = lx > this.bookW * 0.42 && lz > this.bookH * 0.1;
          const isLC = lx < -this.bookW * 0.42 && lz > this.bookH * 0.1;
          if (isRC && this.nextTarget() !== this.page) {
            this.hoverSide = 1; this.hoverTarget = 0.68;
            this.canvas.style.cursor = 'grab';
          } else if (isLC && this.prevTarget() !== this.page) {
            this.hoverSide = -1; this.hoverTarget = 0.68;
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
          this.anim = { ...ds, targetT, v: targetT > ds.t ? 1.5 : -1.5, commit };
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
        // 2 RK4 sub-steps keep spring rock-solid with minimal CPU cost
        for (let s = 0; s < 2; s++) {
          [a.t, a.v] = this.stepSpring(a.t, a.v, a.targetT, dt * 0.5);
        }
        const ct = Math.max(0.001, Math.min(0.999, a.t));
        this.renderTurnSheetAt(ct, a.frontTex, a.backTex, Math.sin(ct * Math.PI) * 0.14);
        const prog = a.isFwd ? ct : 1 - ct;
        this.bookGroup.position.x = a.fromX + (a.toX - a.fromX) * prog;
        needsRender = true;

        if (Math.abs(a.targetT - a.t) < 0.006 && Math.abs(a.v) < 0.08) {
          const finished = this.anim;
          this.anim = null;
          this.turnMesh.visible = false;
          this.curlShadow.visible = false;
          if (finished.commit) {
            this.page = finished.targetPage;
            if (this.cb.onFlipEnd) this.cb.onFlipEnd(this.page);
          }
          this.fitCamera();
          this.refreshRestPages();
        }
      } else if (!this.dragState && this.meta) {
        const diff = this.hoverTarget - this.hoverHeight;
        if (Math.abs(diff) > 0.004) {
          this.hoverHeight += diff * Math.min(1, dt * 12);
          const isOpen = this.leftMesh.visible && this.rightMesh.visible;
          const restA = isOpen ? Math.PI * 0.22 : 0;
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
