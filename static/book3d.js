/* Real-time WebGL 3D curved-sheet flipbook renderer.
   Guaranteed right-handed orientation: every visible resting and turning page
   keeps +Y upward normals, L->R horizontal UVs, and top->bottom vertical UVs. */

export class Book3DEngine {
  constructor(THREE, container, callbacks) {
    this.THREE = THREE;
    this.container = container;
    this.cb = callbacks || {};

    this.resX = 28;
    this.resZ = 18;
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

    this.anim = null;
    this.hoverSide = 0;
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
    this.camera.position.set(0, 1.35, 0.05);
    this.camera.up.set(0, 0, -1); // -Z is top of screen, +Z is bottom of screen, +X is right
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
    this.ambient = new THREE.AmbientLight(0xf6f6f4, 0.94);
    this.scene.add(this.ambient);

    this.dirLight = new THREE.DirectionalLight(0xffffff, 0.42);
    this.dirLight.position.set(0.16, 2.2, 0.24);
    this.dirLight.castShadow = true;
    this.dirLight.shadow.mapSize.set(1024, 1024);
    this.dirLight.shadow.camera.near = 0.5;
    this.dirLight.shadow.camera.far = 4.0;
    const d = 0.58;
    this.dirLight.shadow.camera.left = -d;
    this.dirLight.shadow.camera.right = d;
    this.dirLight.shadow.camera.top = d;
    this.dirLight.shadow.camera.bottom = -d;
    this.dirLight.shadow.bias = -0.0005;
    this.dirLight.shadow.radius = 4;
    this.scene.add(this.dirLight);

    // Grounded soft shadow catcher on desk
    const groundGeo = new THREE.PlaneGeometry(4, 4);
    const groundMat = new THREE.ShadowMaterial({ opacity: 0.22 });
    this.ground = new THREE.Mesh(groundGeo, groundMat);
    this.ground.rotation.x = -Math.PI / 2;
    this.ground.position.y = -0.006;
    this.ground.receiveShadow = true;
    this.scene.add(this.ground);

    this.bookGroup = new THREE.Group();
    this.scene.add(this.bookGroup);

    this.raycaster = new THREE.Raycaster();
    this.ndc = new THREE.Vector2();
  }

  buildControlSplines() {
    // 0: flat closed cover
    // 1-2: natural arched resting page near spine
    // 3: mid-turn flexible arch
    // 4: vertical midpoint (pi / 2)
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

  // Returns profile points ordered spine -> outer edge for angle in [0..pi/2] on +X side.
  // When mirrored to -X (left side), caller negates x explicitly.
  samplePositiveProfile(localAngle, mode, hOffset) {
    const idxs = mode === 'closed' ? [0, 1, 2] : [2, 3, 4];
    const uAngle = Math.max(0, Math.min(1, localAngle / (Math.PI / 2)));
    const wv = this.wave;

    for (let s = 0; s < 5; s++) {
      for (let k = 0; k < 3; k++) this.aSplinePts[k].set(k / 2, this.keyframes[idxs[k]].x[s], 0);
      this.aSpline.updateArcLengths();
      const px = this.aSpline.getPoint(uAngle).y;

      for (let k = 0; k < 3; k++) {
        const ki = idxs[k];
        this.aSplinePts[k].set(k / 2, this.keyframes[ki].y[s] * (ki <= 2 ? wv : 1.0), 0);
      }
      this.aSpline.updateArcLengths();
      const py = this.aSpline.getPoint(uAngle).y;
      this.pSpline.points[s].set(px, py, 0);
    }

    const pts = [];
    for (let i = 0; i < this.resX; i++) {
      const u = i / (this.resX - 1);
      const p = this.pSpline.getPoint(u);
      const pPrev = this.pSpline.getPoint(Math.max(0, u - 0.02));
      const pNext = this.pSpline.getPoint(Math.min(1, u + 0.02));
      let nx = -(pNext.y - pPrev.y);
      let ny = pNext.x - pPrev.x;
      const len = Math.hypot(nx, ny) || 1;
      nx /= len; ny /= len;
      pts.push({
        x: (p.x + nx * hOffset) * this.bookW,
        y: (p.y + ny * hOffset) * this.bookW,
      });
    }
    return pts;
  }

  // Create a single-sided grid mesh where:
  //   c = 0 is ALWAYS the leftmost vertex on screen (-X)
  //   c = cols-1 is ALWAYS the rightmost vertex on screen (+X)
  //   r = 0 is ALWAYS the top vertex on screen (-Z)
  //   r = rows-1 is ALWAYS the bottom vertex on screen (+Z)
  // Therefore:
  //   uv.x = c / (cols - 1)  (0 left -> 1 right: NEVER backwards!)
  //   uv.y = 1 - r / (rows - 1) (1 top -> 0 bottom: NEVER upside-down!)
  //   triangle winding (a, d, b) has cross(d-a, b-a) = (0, +1, 0) = ALWAYS facing camera (+Y)!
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
      roughness: 0.82,
      metalness: 0.0,
      side: this.THREE.FrontSide,
    });
  }

  // Write vertices from left-to-right profile array `lrPts` (length = resX).
  // `cornerLift` bends the bottom-right (cornerSide=+1) or bottom-left (cornerSide=-1) diagonally upward.
  writeSheetVerts(geo, lrPts, yBias = 0, cornerLift = 0, cornerSide = 1) {
    const pos = geo.attributes.position.array;
    const cols = this.resX;
    const rows = this.resZ;
    const w = this.bookW;
    const h = this.bookH;
    const flexDist = (1 - this.cornerFlex) * Math.min(w, h);
    const axis = new this.THREE.Vector3(cornerSide > 0 ? -1 : 1, 0, 1).normalize();
    const tmp = new this.THREE.Vector3();

    for (let r = 0; r < rows; r++) {
      const z = (r / (rows - 1) - 0.5) * h;
      for (let c = 0; c < cols; c++) {
        const i = (r * cols + c) * 3;
        let x = lrPts[c].x;
        let y = lrPts[c].y + yBias;
        let zp = z;

        if (Math.abs(cornerLift) > 0.002) {
          const outerX = cornerSide > 0 ? lrPts[cols - 1].x : lrPts[0].x;
          const distFromCorner = Math.abs(outerX - x) + (h * 0.5 - z);
          if (distFromCorner < flexDist * 1.35) {
            const k = Math.max(0, 1 - distFromCorner / (flexDist * 1.35));
            const theta = this.cornerDev * cornerLift / (1 + Math.exp(-this.cornerBend * (k - 0.44)));
            tmp.set(x - outerX, y, z - h * 0.5);
            tmp.applyAxisAngle(axis, cornerSide * theta);
            x = tmp.x + outerX;
            y = tmp.y;
            zp = tmp.z + h * 0.5;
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

  // Convert spine->outer profile into guaranteed screen Left->Right order
  leftRightProfile(side, localAngle, mode, hOffset) {
    const raw = this.samplePositiveProfile(localAngle, mode, hOffset);
    if (side === 'right') {
      return raw; // x goes 0 -> +w (left to right)
    }
    // left side: negate x AND reverse array so x goes -w -> 0 (left to right!)
    const out = new Array(raw.length);
    for (let i = 0; i < raw.length; i++) {
      const p = raw[raw.length - 1 - i];
      out[i] = { x: -p.x, y: p.y };
    }
    return out;
  }

  buildMeshes() {
    const THREE = this.THREE;
    // Resting left & right pages
    this.leftGeo = this.createScreenOrientedGeo();
    this.leftMat = this.createPaperMat(this.whiteTex);
    this.leftMesh = new THREE.Mesh(this.leftGeo, this.leftMat);
    this.leftMesh.castShadow = true;
    this.leftMesh.receiveShadow = true;

    this.rightGeo = this.createScreenOrientedGeo();
    this.rightMat = this.createPaperMat(this.whiteTex);
    this.rightMesh = new THREE.Mesh(this.rightGeo, this.rightMat);
    this.rightMesh.castShadow = true;
    this.rightMesh.receiveShadow = true;

    // Active turning sheet — uses a single screen-oriented mesh that swaps texture
    // cleanly at the exact vertical midpoint (pi/2) where the sheet crosses 90 degrees.
    // Because both sides are drawn strictly Left->Right with +Y normals, text is
    // ALWAYS crisp, upright, properly lit, and NEVER mirrored or culled!
    this.turnGeo = this.createScreenOrientedGeo();
    this.turnMat = this.createPaperMat(this.whiteTex);
    this.turnMesh = new THREE.Mesh(this.turnGeo, this.turnMat);
    this.turnMesh.castShadow = true;
    this.turnMesh.receiveShadow = true;
    this.turnMesh.visible = false;

    this.bookGroup.add(this.leftMesh, this.rightMesh, this.turnMesh);

    // Paper volume stack blocks beneath left & right sides
    const edgeMat = new THREE.MeshStandardMaterial({ color: 0xeae8e3, roughness: 0.92, metalness: 0 });
    const box = new THREE.BoxGeometry(1, 1, 1);
    this.leftStack = new THREE.Mesh(box, edgeMat);
    this.rightStack = new THREE.Mesh(box, edgeMat);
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
    this.turnMesh.visible = false;

    this.applyDimensions();
    this.refreshRestPages();
  }

  applyDimensions() {
    this.leftStack.scale.set(this.bookW * 0.996, this.thickness * 0.5, this.bookH * 0.996);
    this.rightStack.scale.set(this.bookW * 0.996, this.thickness * 0.5, this.bookH * 0.996);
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
    this.ambient.intensity = 0.62 + 0.44 * val;
    this.dirLight.intensity = 0.20 + 0.36 * val;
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

  // Exact left/right page assignment for every page number!
  //   p=1            -> [null, 1]   (front cover rests on RIGHT side, centered)
  //   p=2,3          -> [2, 3]      (open spread)
  //   ...
  //   p=total (even) -> [total, null] (back cover rests on LEFT side, centered!)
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

  // Center the closed front cover, open spread, and closed back cover dead-center!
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
    const [lNum, rNum] = this.getSpreadPages(p);
    const [lTex, rTex] = await Promise.all([this.loadTexture(lNum), this.loadTexture(rNum)]);

    const progress = (p - 1) / Math.max(1, this.totalPages - 1);
    const hLeft = Math.max(0.0008, progress * this.thickness);
    const hRight = Math.max(0.0008, (1 - progress) * this.thickness);
    const isOpen = !!lNum && !!rNum;
    const restMode = isOpen ? 'closed' : 'closed';
    const restAngle = isOpen ? 0.045 : 0.0; // flat on closed cover, gentle spine arch when open!

    this.leftMesh.visible = !!lNum;
    this.rightMesh.visible = !!rNum;
    this.leftStack.visible = !!lNum;
    this.rightStack.visible = !!rNum;

    if (lNum) {
      this.leftMat.map = lTex;
      this.leftMat.needsUpdate = true;
      const lr = this.leftRightProfile('left', isOpen ? Math.PI / 2 * 0.45 : 0, restMode, 0);
      this.writeSheetVerts(this.leftGeo, lr, 0, 0, -1);
      this.leftStack.scale.y = hLeft;
      this.leftStack.position.set(-this.bookW * 0.5, -hLeft * 0.5 - 0.0003, 0);
    }
    if (rNum) {
      this.rightMat.map = rTex;
      this.rightMat.needsUpdate = true;
      const rr = this.leftRightProfile('right', isOpen ? Math.PI / 2 * 0.45 : 0, restMode, 0);
      this.writeSheetVerts(this.rightGeo, rr, 0, 0, 1);
      this.rightStack.scale.y = hRight;
      this.rightStack.position.set(this.bookW * 0.5, -hRight * 0.5 - 0.0003, 0);
    }

    if (!this.anim && !this.dragState) {
      this.bookGroup.position.x = this.getTargetCenterX(p);
    }
  }

  // Update the active turning sheet at progress t in [0..1] (0 = right edge, 1 = left edge)
  renderTurnSheetAt(t, frontTex, backTex, cornerLift = 0) {
    const ct = Math.max(0.001, Math.min(0.999, t));
    const angle = ct * Math.PI;
    const onLeft = angle > Math.PI / 2;
    const localAngle = onLeft ? Math.PI - angle : angle;

    // Seamlessly swap from front-page texture to back-page texture right at 90 degrees!
    const wantTex = onLeft ? backTex : frontTex;
    if (this.turnMat.map !== wantTex) {
      this.turnMat.map = wantTex;
      this.turnMat.needsUpdate = true;
    }

    const lr = this.leftRightProfile(onLeft ? 'left' : 'right', localAngle, 'opened', 0.002);
    this.writeSheetVerts(this.turnGeo, lr, 0.0012, cornerLift, onLeft ? -1 : 1);
  }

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

    // Exact front (on RIGHT side before flip) & back (on LEFT side after flip)
    let frontNum, backNum, underL, underR;
    if (this.singleMode) {
      frontNum = isFwd ? this.page : targetPage;
      backNum = isFwd ? targetPage : this.page;
      underL = null;
      underR = isFwd ? targetPage : this.page;
    } else if (isFwd) {
      frontNum = curR;
      backNum = nxtL;
      underL = curL;
      underR = nxtR;
    } else {
      frontNum = nxtR;
      backNum = curL;
      underL = nxtL;
      underR = curR;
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
      const lr = this.leftRightProfile('left', Math.PI / 2 * 0.45, 'closed', 0);
      this.writeSheetVerts(this.leftGeo, lr, 0, 0, -1);
    }
    if (underR) {
      this.rightMat.map = uRTex;
      this.rightMat.needsUpdate = true;
      const rr = this.leftRightProfile('right', Math.PI / 2 * 0.45, 'closed', 0);
      this.writeSheetVerts(this.rightGeo, rr, 0, 0, 1);
    }

    this.turnMesh.visible = true;
    const startT = isFwd ? 0.01 : 0.99;
    this.renderTurnSheetAt(startT, frontTex, backTex, 0);

    return {
      targetPage,
      isFwd,
      t: startT,
      v: 0,
      frontTex,
      backTex,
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
      v: isFwd ? 1.45 : -1.45,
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
          this.renderTurnSheetAt(frac, this.dragState.frontTex, this.dragState.backTex, Math.sin(frac * Math.PI) * 0.2);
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
              pending: true, isFwd, target,
              t: isFwd ? 0.01 : 0.99,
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

      // Hover diagonal corner curl hint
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
          this.anim = { ...ds, targetT, v: targetT > ds.t ? 1.25 : -1.25, commit };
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
    this.canvas.addEventListener('pointerleave', () => { this.hoverTarget = 0; });
  }

  startLoop() {
    let last = performance.now();
    const loop = (now) => {
      this._raf = requestAnimationFrame(loop);
      const dt = Math.min(0.032, (now - last) / 1000);
      last = now;

      if (this.anim) {
        const a = this.anim;
        const steps = 3;
        for (let s = 0; s < steps; s++) {
          [a.t, a.v] = this.stepSpring(a.t, a.v, a.targetT, dt / steps);
        }
        const ct = Math.max(0.001, Math.min(0.999, a.t));
        this.renderTurnSheetAt(ct, a.frontTex, a.backTex, Math.sin(ct * Math.PI) * 0.16);
        const prog = a.isFwd ? ct : 1 - ct;
        this.bookGroup.position.x = a.fromX + (a.toX - a.fromX) * prog;

        if (Math.abs(a.targetT - a.t) < 0.005 && Math.abs(a.v) < 0.06) {
          const finished = this.anim;
          this.anim = null;
          this.turnMesh.visible = false;
          if (finished.commit) {
            this.page = finished.targetPage;
            if (this.cb.onFlipEnd) this.cb.onFlipEnd(this.page);
          }
          this.fitCamera();
          this.refreshRestPages();
        }
      } else if (!this.dragState && this.meta) {
        this.hoverHeight += (this.hoverTarget - this.hoverHeight) * Math.min(1, dt * 10);
        if (Math.abs(this.hoverHeight) > 0.003) {
          const isOpen = this.leftMesh.visible && this.rightMesh.visible;
          const restA = isOpen ? Math.PI / 2 * 0.45 : 0;
          if (this.hoverSide > 0 && this.rightMesh.visible) {
            const rr = this.leftRightProfile('right', restA, 'closed', 0);
            this.writeSheetVerts(this.rightGeo, rr, 0, this.hoverHeight, 1);
          } else if (this.hoverSide < 0 && this.leftMesh.visible) {
            const lr = this.leftRightProfile('left', restA, 'closed', 0);
            this.writeSheetVerts(this.leftGeo, lr, 0, this.hoverHeight, -1);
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
