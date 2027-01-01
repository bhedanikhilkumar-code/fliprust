/* Real-time WebGL 3D curved-sheet flipbook renderer.
   Uses Catmull-Rom spline deformation, diagonal corner curl, RK4 spring physics,
   volumetric paper stack blocks, and smooth overhead lighting. */

export class Book3DEngine {
  constructor(THREE, container, callbacks) {
    this.THREE = THREE;
    this.container = container;
    this.cb = callbacks || {};

    this.resX = 24;
    this.resZ = 16;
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

    // Animation & interaction state
    this.anim = null;
    this.hoverSide = 0; // -1 left, 0 none, +1 right
    this.hoverHeight = 0;
    this.hoverTarget = 0;
    this.dragState = null;

    this.scale = 0.95;
    this.panX = 0;
    this.panY = 0;

    this.initScene();
    this.buildControlSplines();
    this.buildMeshes();
    this.bindEvents();
    this.startLoop();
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

  initScene() {
    const THREE = this.THREE;
    this.scene = new THREE.Scene();

    const w = this.container.clientWidth || window.innerWidth;
    const h = this.container.clientHeight || window.innerHeight;
    this.camera = new THREE.PerspectiveCamera(28, w / h, 0.05, 20);
    this.camera.position.set(0, 1.35, 0.06);
    this.camera.up.set(0, 0, -1);
    this.camera.lookAt(0, 0, 0);

    this.renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(w, h);
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;

    this.canvas = this.renderer.domElement;
    this.canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:block;touch-action:none;';
    this.container.appendChild(this.canvas);

    // Bright overhead editorial lighting
    this.ambient = new THREE.AmbientLight(0xf2f2f0, 0.92);
    this.scene.add(this.ambient);

    this.dirLight = new THREE.DirectionalLight(0xffffff, 0.42);
    this.dirLight.position.set(0.18, 2.2, 0.28);
    this.dirLight.castShadow = true;
    this.dirLight.shadow.mapSize.set(1024, 1024);
    this.dirLight.shadow.camera.near = 0.5;
    this.dirLight.shadow.camera.far = 4.0;
    const d = 0.55;
    this.dirLight.shadow.camera.left = -d;
    this.dirLight.shadow.camera.right = d;
    this.dirLight.shadow.camera.top = d;
    this.dirLight.shadow.camera.bottom = -d;
    this.dirLight.shadow.bias = -0.0005;
    this.dirLight.shadow.radius = 4;
    this.scene.add(this.dirLight);

    // Grounded transparent shadow catcher on desk
    const groundGeo = new THREE.PlaneGeometry(4, 4);
    const groundMat = new THREE.ShadowMaterial({ opacity: 0.22 });
    this.ground = new THREE.Mesh(groundGeo, groundMat);
    this.ground.rotation.x = -Math.PI / 2;
    this.ground.position.y = -0.004;
    this.ground.receiveShadow = true;
    this.scene.add(this.ground);

    this.bookGroup = new THREE.Group();
    this.scene.add(this.bookGroup);

    this.raycaster = new THREE.Raycaster();
    this.ndc = new THREE.Vector2();
  }

  buildControlSplines() {
    // Control curve keyframes (x, y normalized by page width)
    // Index 0: flat closed cover
    // Index 1-2: natural arched resting page wave near spine
    // Index 3: mid-turn flexible arch
    // Index 4: vertical midpoint (pi / 2)
    this.keyframes = [
      { x: [0, 0.25, 0.5, 0.75, 1.0], y: [0, 0, 0, 0, 0] },
      { x: [0, 0.2482, 0.4997, 0.75, 1.0], y: [0, 0.03, 0.0166, 0.0033, 0.0001] },
      { x: [0, 0.2428, 0.4989, 0.75, 1.0], y: [0, 0.0596, 0.0331, 0.0065, 0.0002] },
      { x: [0, 0.125, 0.3214, 0.566, 0.8192], y: [0, 0.2165, 0.383, 0.492, 0.5736] },
      { x: [0, 0, 0, 0, 0], y: [0, 0.25, 0.5, 0.75, 1.0] },
    ];
    this.aSplinePts = [0, 0, 0].map(() => new this.THREE.Vector3());
    this.aSpline = new this.THREE.CatmullRomCurve3(this.aSplinePts);
    this.pSpline = new this.THREE.CatmullRomCurve3(
      [0, 0, 0, 0, 0].map(() => new this.THREE.Vector3())
    );
  }

  // Evaluate normalized (x, y) sheet profile along u in [0..1] for turn angle in [0..pi]
  sampleProfile(angle, state, hOffset) {
    const mirror = angle > Math.PI / 2;
    const localAngle = mirror ? Math.PI - angle : angle;
    const wv = this.wave;

    let idxs;
    if (state === 'closed') idxs = [0, 1, 2];
    else idxs = [2, 3, 4];

    const uAngle = Math.max(0, Math.min(1, localAngle / (Math.PI / 2)));

    // Interpolate the 5 spline control points across the 3 angle keyframes
    for (let s = 0; s < 5; s++) {
      // X
      for (let k = 0; k < 3; k++) {
        this.aSplinePts[k].set(k / 2, this.keyframes[idxs[k]].x[s], 0);
      }
      this.aSpline.updateArcLengths();
      const px = this.aSpline.getPoint(uAngle).y;

      // Y (scaled by wave on resting indices 0,1,2)
      for (let k = 0; k < 3; k++) {
        const ki = idxs[k];
        const ym = ki <= 2 ? wv : 1.0;
        this.aSplinePts[k].set(k / 2, this.keyframes[ki].y[s] * ym, 0);
      }
      this.aSpline.updateArcLengths();
      const py = this.aSpline.getPoint(uAngle).y;

      this.pSpline.points[s].set(px, py, 0);
    }

    const pts = [];
    for (let i = 0; i < this.resX; i++) {
      const u = i / (this.resX - 1);
      const p = this.pSpline.getPoint(u);
      // Offset normal for page height on resting stack
      const pPrev = this.pSpline.getPoint(Math.max(0, u - 0.02));
      const pNext = this.pSpline.getPoint(Math.min(1, u + 0.02));
      let nx = -(pNext.y - pPrev.y);
      let ny = pNext.x - pPrev.x;
      const len = Math.hypot(nx, ny) || 1;
      nx /= len; ny /= len;

      const x = (p.x + nx * hOffset) * this.bookW;
      const y = (p.y + ny * hOffset) * this.bookW;
      pts.push({ x: mirror ? -x : x, y });
    }
    return pts;
  }

  createSheetGeometry(flipU = false) {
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
        uvs[idx * 2] = flipU ? 1 - u : u;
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

  createPaperMaterial(map) {
    return new this.THREE.MeshStandardMaterial({
      map: map || this.whiteTex,
      roughness: 0.78,
      metalness: 0.0,
      side: this.THREE.FrontSide,
    });
  }

  createDoubleSheet() {
    const THREE = this.THREE;
    const group = new THREE.Group();

    const frontGeo = this.createSheetGeometry(false);
    const backGeo = this.createSheetGeometry(true);
    // Reverse triangle winding on back face so normals point outward
    const bIdx = backGeo.index.array;
    for (let i = 0; i < bIdx.length; i += 3) {
      const tmp = bIdx[i + 1];
      bIdx[i + 1] = bIdx[i + 2];
      bIdx[i + 2] = tmp;
    }
    backGeo.index.needsUpdate = true;

    const frontMat = this.createPaperMaterial(this.whiteTex);
    const backMat = this.createPaperMaterial(this.whiteTex);

    const frontMesh = new THREE.Mesh(frontGeo, frontMat);
    const backMesh = new THREE.Mesh(backGeo, backMat);
    frontMesh.castShadow = true;
    frontMesh.receiveShadow = true;
    backMesh.castShadow = true;
    backMesh.receiveShadow = true;

    group.add(frontMesh, backMesh);
    return { group, frontGeo, backGeo, frontMat, backMat, frontMesh, backMesh };
  }

  updateSheetMesh(sheet, angle, mode, hFront, hBack, cornerLift = 0, cornerSign = 1) {
    const cols = this.resX;
    const rows = this.resZ;
    const h = this.bookH;
    const w = this.bookW;

    const fPts = this.sampleProfile(angle, mode, hFront);
    const bPts = this.sampleProfile(angle, mode, hBack);

    const applyVerts = (geo, pts, isBack) => {
      const pos = geo.attributes.position.array;
      const flexDist = (1 - this.cornerFlex) * Math.min(w, h);
      const axis = new this.THREE.Vector3(-1, 0, 1).normalize();
      if (cornerSign < 0) axis.set(1, 0, 1).normalize();
      const tmp = new this.THREE.Vector3();

      for (let r = 0; r < rows; r++) {
        const z = (r / (rows - 1) - 0.5) * h;
        for (let c = 0; c < cols; c++) {
          const i = (r * cols + c) * 3;
          let x = pts[c].x;
          let y = pts[c].y + (isBack ? -0.00018 : 0.00018);

          // Apply smooth diagonal corner curl on outer resting corner
          if (Math.abs(cornerLift) > 0.002) {
            const distFromEdge = cornerSign > 0
              ? (w - x) + (h * 0.5 - z)
              : (w + x) + (h * 0.5 - z);
            if (distFromEdge < flexDist * 1.45) {
              const k = Math.max(0, 1 - distFromEdge / (flexDist * 1.45));
              const theta = this.cornerDev * cornerLift / (1 + Math.exp(-this.cornerBend * (k - 0.42)));
              const px = cornerSign > 0 ? w : -w;
              tmp.set(x - px, y, z - h * 0.5);
              tmp.applyAxisAngle(axis, cornerSign * theta);
              x = tmp.x + px;
              y = tmp.y;
              pos[i + 2] = tmp.z + h * 0.5;
              pos[i] = x;
              pos[i + 1] = y;
              continue;
            }
          }
          pos[i] = x;
          pos[i + 1] = y;
          pos[i + 2] = z;
        }
      }
      geo.attributes.position.needsUpdate = true;
      geo.computeVertexNormals();
    };

    applyVerts(sheet.frontGeo, fPts, false);
    applyVerts(sheet.backGeo, bPts, true);
  }

  buildMeshes() {
    const THREE = this.THREE;
    this.leftSheet = this.createDoubleSheet();
    this.rightSheet = this.createDoubleSheet();
    this.turnSheet = this.createDoubleSheet();
    this.turnSheet.group.visible = false;

    this.bookGroup.add(this.leftSheet.group, this.rightSheet.group, this.turnSheet.group);

    // Volume paper stack blocks under left & right resting pages
    const edgeMat = new THREE.MeshStandardMaterial({ color: 0xedece8, roughness: 0.92, metalness: 0 });
    const stackGeo = new THREE.BoxGeometry(1, 1, 1);
    this.leftStack = new THREE.Mesh(stackGeo, edgeMat);
    this.rightStack = new THREE.Mesh(stackGeo, edgeMat);
    this.leftStack.castShadow = true;
    this.rightStack.castShadow = true;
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
    this.turnSheet.group.visible = false;

    this.applyDimensions();
    this.refreshRestPages();
  }

  applyDimensions() {
    const w = this.bookW;
    const h = this.bookH;
    this.leftStack.scale.set(w * 0.996, this.thickness * 0.5, h * 0.996);
    this.rightStack.scale.set(w * 0.996, this.thickness * 0.5, h * 0.996);
    this.fitCamera();
  }

  setLayout(singleMode, rtl = false) {
    this.singleMode = singleMode;
    this.rtl = rtl;
    this.fitCamera();
    this.refreshRestPages();
  }

  setLighting(val) {
    this.lightLevel = val;
    this.ambient.intensity = 0.62 + 0.42 * val;
    this.dirLight.intensity = 0.22 + 0.34 * val;
  }

  setZoomPan(scale, panX, panY) {
    this.scale = scale;
    this.panX = panX;
    this.panY = panY;
    this.fitCamera();
  }

  isClosedCover(p = this.page) {
    if (p === 1) return true;
    if (this.totalPages % 2 === 0 && p === this.totalPages) return true;
    return false;
  }

  getSpreadPages(p = this.page) {
    if (this.singleMode || this.isClosedCover(p)) return [null, p];
    if (p % 2 === 0) {
      const right = p + 1 <= this.totalPages ? p + 1 : null;
      return this.rtl ? [right, p] : [p, right];
    }
    const left = p - 1 >= 1 ? p - 1 : null;
    return this.rtl ? [p, left] : [left, p];
  }

  getTargetCenterX(p = this.page) {
    if (this.singleMode) return -this.bookW * 0.5;
    if (p === 1) return -this.bookW * 0.5;
    if (this.totalPages % 2 === 0 && p === this.totalPages) return this.bookW * 0.5;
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
    const visW = isVisSingle ? this.bookW * 1.12 : this.bookW * 2.12;
    const visH = this.bookH * 1.18;

    const fovRad = (this.camera.fov * Math.PI) / 180;
    const availH = Math.max(0.1, 1 - 110 / Math.max(300, h));
    const availW = w < 500 ? 0.92 : 0.86;

    const distH = (visH / 2) / (Math.tan(fovRad / 2) * availH);
    const distW = (visW / 2) / (Math.tan(fovRad / 2) * this.camera.aspect * availW);
    const baseDist = Math.max(distH, distW);
    const dist = baseDist / this.scale;

    const worldPerPx = (2 * dist * Math.tan(fovRad / 2)) / h;
    this.camera.position.set(
      -this.panX * worldPerPx,
      dist,
      0.03 * dist - this.panY * worldPerPx
    );
    this.camera.lookAt(-this.panX * worldPerPx, 0, -this.panY * worldPerPx);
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
          tex.anisotropy = Math.min(8, this.renderer.capabilities.getMaxAnisotropy());
          tex.needsUpdate = true;
          this.texCache.set(pageNum, tex);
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
    const isSingle = this.singleMode || this.isClosedCover(p);
    const progress = (p - 1) / Math.max(1, this.totalPages - 1);
    const hLeft = Math.max(0.0005, progress * this.thickness);
    const hRight = Math.max(0.0005, (1 - progress) * this.thickness);

    if (isSingle) {
      const showOnRight = p !== this.totalPages || this.singleMode || this.totalPages % 2 !== 0;
      const tex = await this.loadTexture(p);
      this.leftSheet.group.visible = !showOnRight;
      this.rightSheet.group.visible = showOnRight;
      this.leftStack.visible = !showOnRight;
      this.rightStack.visible = showOnRight;

      if (showOnRight) {
        this.rightSheet.frontMat.map = tex;
        this.rightSheet.frontMat.needsUpdate = true;
        this.updateSheetMesh(this.rightSheet, 0.04, 'closed', 0, -0.001, 0, 1);
        this.rightStack.scale.y = hRight;
        this.rightStack.position.set(this.bookW * 0.5, -hRight * 0.5, 0);
      } else {
        this.leftSheet.frontMat.map = tex;
        this.leftSheet.frontMat.needsUpdate = true;
        this.updateSheetMesh(this.leftSheet, Math.PI - 0.04, 'closed', 0, -0.001, 0, -1);
        this.leftStack.scale.y = hLeft;
        this.leftStack.position.set(-this.bookW * 0.5, -hLeft * 0.5, 0);
      }
    } else {
      const [lNum, rNum] = this.getSpreadPages(p);
      const [lTex, rTex] = await Promise.all([this.loadTexture(lNum), this.loadTexture(rNum)]);

      this.leftSheet.group.visible = !!lNum;
      this.rightSheet.group.visible = !!rNum;
      this.leftStack.visible = !!lNum;
      this.rightStack.visible = !!rNum;

      this.leftSheet.frontMat.map = lTex;
      this.leftSheet.frontMat.needsUpdate = true;
      this.rightSheet.frontMat.map = rTex;
      this.rightSheet.frontMat.needsUpdate = true;

      this.updateSheetMesh(this.leftSheet, Math.PI - 0.02, 'closed', 0.0005, -0.0005, 0, -1);
      this.updateSheetMesh(this.rightSheet, 0.02, 'closed', 0.0005, -0.0005, 0, 1);

      this.leftStack.scale.y = hLeft;
      this.leftStack.position.set(-this.bookW * 0.5, -hLeft * 0.5, 0);
      this.rightStack.scale.y = hRight;
      this.rightStack.position.set(this.bookW * 0.5, -hRight * 0.5, 0);
    }

    if (!this.anim && !this.dragState) {
      this.bookGroup.position.x = this.getTargetCenterX(p);
    }
  }

  // RK4 critically damped spring-sigmoid integrator
  stepSpring(pos, vel, target, dt) {
    const accel = (p, v) => {
      const diff = Math.max(-2.2, Math.min(2.2, 10 * (p - target)));
      return 28 * (2 / (1 + Math.exp(diff)) - 1) - 8.4 * v;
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

    const frontNum = isFwd ? (curR || this.page) : (curL || this.page);
    const backNum = isFwd ? (nxtL || targetPage) : (nxtR || targetPage);

    const [frontTex, backTex, underL, underR] = await Promise.all([
      this.loadTexture(frontNum),
      this.loadTexture(backNum),
      this.loadTexture(isFwd ? curL : nxtL),
      this.loadTexture(isFwd ? nxtR : curR),
    ]);

    // Reveal destination beneath turning leaf
    this.leftSheet.frontMat.map = underL;
    this.leftSheet.frontMat.needsUpdate = true;
    this.rightSheet.frontMat.map = underR;
    this.rightSheet.frontMat.needsUpdate = true;
    this.leftSheet.group.visible = !!(isFwd ? curL : nxtL);
    this.rightSheet.group.visible = !!(isFwd ? nxtR : curR);
    this.leftStack.visible = this.leftSheet.group.visible;
    this.rightStack.visible = this.rightSheet.group.visible;

    this.turnSheet.frontMat.map = isFwd ? frontTex : backTex;
    this.turnSheet.backMat.map = isFwd ? backTex : frontTex;
    this.turnSheet.frontMat.needsUpdate = true;
    this.turnSheet.backMat.needsUpdate = true;
    this.turnSheet.group.visible = true;

    const startAngle = isFwd ? 0.02 : Math.PI - 0.02;
    this.updateSheetMesh(this.turnSheet, startAngle, 'opened', 0.002, 0.001, 0, isFwd ? 1 : -1);

    return {
      targetPage,
      isFwd,
      t: isFwd ? 0 : 1,
      v: 0,
      fromX: this.getTargetCenterX(this.page),
      toX: this.getTargetCenterX(targetPage),
    };
  }

  async flipTo(targetPage, isFwd) {
    if (!this.meta || this.anim || this.dragState) return;
    targetPage = Math.max(1, Math.min(this.totalPages, targetPage));
    if (targetPage === this.page) return;
    if (isFwd === undefined) isFwd = targetPage > this.page;

    if (this.cb.onFlipStart) this.cb.onFlipStart(targetPage);
    const session = await this.prepareFlip(targetPage, isFwd);
    this.anim = {
      ...session,
      targetT: isFwd ? 1 : 0,
      v: isFwd ? 1.4 : -1.4,
      commit: true,
    };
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
      if (this.rightSheet.group.visible) targets.push(this.rightSheet.frontMesh);
      if (this.leftSheet.group.visible) targets.push(this.leftSheet.frontMesh);
      const hits = this.raycaster.intersectObjects(targets, false);
      return hits[0] || null;
    };

    this.canvas.addEventListener('pointermove', async (e) => {
      // Live interactive drag-to-curl
      if (this.dragState && pointerDown) {
        const dx = e.clientX - pointerDown.x;
        const span = Math.max(180, (this.canvas.clientWidth || 600) * 0.42);
        const frac = this.dragState.isFwd
          ? Math.max(0.01, Math.min(0.99, -dx / span))
          : Math.max(0.01, Math.min(0.99, 1 - dx / span));
        this.dragState.t = frac;
        this.dragState.lastVx = (e.clientX - pointerDown.lastX) / Math.max(8, performance.now() - pointerDown.lastT);
        pointerDown.lastX = e.clientX;
        pointerDown.lastT = performance.now();

        const angle = frac * Math.PI;
        this.updateSheetMesh(this.turnSheet, angle, 'opened', 0.002, 0.001, Math.sin(frac * Math.PI) * 0.25, this.dragState.isFwd ? 1 : -1);
        const pCenter = this.dragState.isFwd ? frac : 1 - frac;
        this.bookGroup.position.x = this.dragState.fromX + (this.dragState.toX - this.dragState.fromX) * pCenter;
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
            this.dragState = { pending: true, isFwd, target, t: isFwd ? 0.01 : 0.99, fromX: this.getTargetCenterX(this.page), toX: this.getTargetCenterX(target), lastVx: 0 };
            const session = await this.prepareFlip(target, isFwd);
            if (this.dragState) Object.assign(this.dragState, session, { pending: false });
          }
        }
        return;
      }

      // Interactive hover corner lift
      if (!this.anim && !this.dragState && this.scale <= 1.02) {
        const hit = getHit(e.clientX, e.clientY);
        if (hit) {
          const lx = hit.point.x - this.bookGroup.position.x;
          const lz = hit.point.z;
          const isRightCorner = lx > this.bookW * 0.42 && lz > this.bookH * 0.1;
          const isLeftCorner = lx < -this.bookW * 0.42 && lz > this.bookH * 0.1;
          if (isRightCorner && this.nextTarget() !== this.page) {
            this.hoverSide = 1; this.hoverTarget = 0.72;
            this.canvas.style.cursor = 'grab';
          } else if (isLeftCorner && this.prevTarget() !== this.page) {
            this.hoverSide = -1; this.hoverTarget = 0.72;
            this.canvas.style.cursor = 'grab';
          } else {
            this.hoverTarget = 0;
            this.canvas.style.cursor = 'default';
          }
        } else {
          this.hoverTarget = 0;
          this.canvas.style.cursor = 'default';
        }
      }
    });

    this.canvas.addEventListener('pointerdown', (e) => {
      if (this.scale > 1.02 || this.anim) return;
      pointerDown = { x: e.clientX, y: e.clientY, lastX: e.clientX, lastT: performance.now() };
      moved = false;
      this.hoverTarget = 0;
    });

    const endDrag = () => {
      if (this.dragState) {
        const ds = this.dragState;
        this.dragState = null;
        if (!ds.pending) {
          const fast = ds.isFwd ? ds.lastVx < -0.45 : ds.lastVx > 0.45;
          const commit = ds.isFwd ? (ds.t > 0.34 || fast) : (ds.t < 0.66 || fast);
          const targetT = commit ? (ds.isFwd ? 1 : 0) : (ds.isFwd ? 0 : 1);
          this.anim = {
            ...ds,
            targetT,
            v: targetT > ds.t ? 1.2 : -1.2,
            commit,
          };
        }
      } else if (pointerDown && !moved && this.scale <= 1.02 && !this.anim) {
        const hit = getHit(pointerDown.x, pointerDown.y);
        if (hit) {
          const lx = hit.point.x - this.bookGroup.position.x;
          if (lx > this.bookW * 0.15) {
            const t = this.rtl ? this.prevTarget() : this.nextTarget();
            if (t !== this.page) this.flipTo(t, !this.rtl);
          } else if (lx < -this.bookW * 0.15) {
            const t = this.rtl ? this.nextTarget() : this.prevTarget();
            if (t !== this.page) this.flipTo(t, this.rtl);
          }
        }
      }
      pointerDown = null;
    };
    this.canvas.addEventListener('pointerup', endDrag);
    this.canvas.addEventListener('pointercancel', endDrag);
    this.canvas.addEventListener('pointerleave', () => { this.hoverTarget = 0; });
  }

  startLoop() {
    let last = performance.now();
    const loop = (now) => {
      this._raf = requestAnimationFrame(loop);
      const dt = Math.min(0.032, (now - last) / 1000);
      last = now;

      // Smooth spring animation for active page turn
      if (this.anim) {
        const a = this.anim;
        const steps = 3;
        for (let s = 0; s < steps; s++) {
          [a.t, a.v] = this.stepSpring(a.t, a.v, a.targetT, dt / steps);
        }
        const ct = Math.max(0, Math.min(1, a.t));
        this.updateSheetMesh(this.turnSheet, ct * Math.PI, 'opened', 0.002, 0.001, Math.sin(ct * Math.PI) * 0.18, a.isFwd ? 1 : -1);
        const prog = a.isFwd ? ct : 1 - ct;
        this.bookGroup.position.x = a.fromX + (a.toX - a.fromX) * prog;

        if (Math.abs(a.targetT - a.t) < 0.004 && Math.abs(a.v) < 0.05) {
          const finished = this.anim;
          this.anim = null;
          this.turnSheet.group.visible = false;
          if (finished.commit) {
            this.page = finished.targetPage;
            if (this.cb.onFlipEnd) this.cb.onFlipEnd(this.page);
          }
          this.fitCamera();
          this.refreshRestPages();
        }
      } else if (!this.dragState && this.meta) {
        // Gentle hover corner curl lift
        this.hoverHeight += (this.hoverTarget - this.hoverHeight) * Math.min(1, dt * 10);
        if (Math.abs(this.hoverHeight) > 0.003) {
          if (this.hoverSide > 0 && this.rightSheet.group.visible) {
            this.updateSheetMesh(this.rightSheet, 0.02, 'closed', 0.0005, -0.0005, this.hoverHeight, 1);
          } else if (this.hoverSide < 0 && this.leftSheet.group.visible) {
            this.updateSheetMesh(this.leftSheet, Math.PI - 0.02, 'closed', 0.0005, -0.0005, this.hoverHeight, -1);
          }
        }
      }

      this.renderer.render(this.scene, this.camera);
    };
    this._raf = requestAnimationFrame(loop);
  }

  dispose() {
    cancelAnimationFrame(this._raf);
    this.renderer.dispose();
    this.canvas.remove();
  }
}
