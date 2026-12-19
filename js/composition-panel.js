// ─────────────────────────────────────────────────────────────────────────────
// Composition maker (3D Editor → icon button under Faces).
//
// Frames the posed 3D model inside a fixed-aspect "canvas" (default A4) using
// a set of options: canvas size, 2D canvas rotation, fit-to-canvas, body-part
// aim (1–2 parts), zoom, pan and model rotation. Generate applies the draft
// settings; Randomise rolls every UNLOCKED option and then generates.
// Pan X / Pan Y and model rotation X / Y / Z each have their own lock. "Must include both parts" (aimMust)
// keeps the whole aim span (e.g. head → waist) in view, so zoom/pan can never crop it down to e.g. head + shoulder.
//
// How it works (nothing in the body/pose code is touched):
//  • The scene is rendered only inside a letterboxed frame (scissor + viewport)
//    with camera.aspect = canvas breadth / canvas height. hook: compositionRender3D()
//    is called from animate3D() in body-scene.js, which also skips
//    controls3D.update() while composition is open (OrbitControls would undo roll).
//  • "Model rotation" X/Y/Z is done as the equivalent camera orbit around the
//    framed area (Euler order YXZ: Y = turn, X = tilt, Z = lean). The model
//    never moves, so grounding, pins and joint edits are untouched.
//  • "Canvas rotation" is a roll of the camera about its view axis, i.e. the
//    model rotates in 2D inside the canvas (positive = clockwise).
//  • Framing is solved from the REAL posed geometry every time (after the pose
//    is applied, rotation is applied, roll is applied): the points of the
//    chosen body parts (or the whole body) are projected and the camera
//    distance + shift are solved so they fill the canvas with a small margin.
//    That is why it keeps working for any pose (standing, squatting, lying…).
//  • Zoom: 0% = the fitted framing; +N% dollies the camera closer (÷ 1+N/100).
//  • Pan: moves the view across the framed area (aim region, or the full body
//    if no aim). Travel grows with zoom: none at 0%, the whole region by ~100%.
//  • Presets: Save/Load a named .json (all options + locks) in presets/composition on GitHub, like Height/Faces.
//  • Closing keeps whatever pose Randomise Pose picked (it is a real pose
//    change, not just a preview). The editor camera is restored if the pose
//    did not change, otherwise re-framed to the new pose like a normal pose pick.
// ─────────────────────────────────────────────────────────────────────────────

const COMP_MARGIN_3D = 0.06; // default empty border (fraction of the half-canvas); the panel's Padding % replaces it
const compMargin3D = (s) => { const p = Number(s && s.pad); return Math.min(0.8, Math.max(0, 2 * (isFinite(p) ? p : 3) / 100)); };
const COMP_EULER_ORDER_3D = 'YXZ'; // model rotation order: Y turn, then X tilt, then Z lean

const COMP_SIZE_PRESETS_3D = [
  { id: 'a4p',  label: 'A4 portrait',  h: 3508, b: 2480 },
  { id: 'a4l',  label: 'A4 landscape', h: 2480, b: 3508 },
  { id: 'sq',   label: 'Square 1:1',   h: 2048, b: 2048 },
  { id: 'p45',  label: 'Portrait 4:5', h: 2560, b: 2048 },
  { id: 'wide', label: 'Wide 16:9',    h: 1080, b: 1920 },
  { id: 'tall', label: 'Tall 9:16',    h: 1920, b: 1080 },
];

// Body-part aim options. Order is head → toe.
const COMP_AIM_PARTS_3D = [
  { id: 'head',      label: 'Head' },
  { id: 'neck',      label: 'Neck' },
  { id: 'shoulder',  label: 'Shoulder' },
  { id: 'upperarm',  label: 'Upperarm' },
  { id: 'lowerarm',  label: 'Lowerarm' },
  { id: 'wrist',     label: 'Wrist' },
  { id: 'handbot',   label: 'Bottom Face of Hand' },
  { id: 'waistline', label: 'Waistline' },
  { id: 'hip',       label: 'Hip' },
  { id: 'butt',      label: 'Butt' },
  { id: 'knee',      label: 'Knee' },
  { id: 'footbot',   label: 'Bottom of Foot' },
  { id: 'footfront', label: 'Front of Foot' },
];

let compActive3D = false;
let compUIBuilt3D = false;
let compCollapsed3D = false;
let compPoseChanged3D = false;
let compSaved3D = null;      // editor camera saved while composition is open
let compApplied3D = null;    // settings snapshot the camera is currently framed with
const compExport3D = { fmt: 'png', transparent: true, grid: false }; // image export options (png | jpg; transparent applies to png only; grid = draw the perspective grid into the saved image)

// Draft settings (what the panel shows). Only Generate/Randomise apply them.
const compState3D = {
  h: 3508, b: 2480,          // canvas height × breadth, px (default A4 @300dpi)
  rot: 0,                    // canvas rotation 0..360 (2D, clockwise)
  fits: true,                // model fits to canvas
  aim: ['', ''],             // up to two body-part ids (only when fits = false)
  aimMust: false,            // true = the view must always contain the whole aim span (e.g. head AND waist); false = zoom/pan may land anywhere within it
  zoom: 0,                   // % closer than the fitted framing
  pad: 3,                    // empty border kept on every side of the framing, % of the canvas (0..40)
  panX: 0, panY: 0,          // -100..100 across the available travel
  mrx: 0, mry: 0, mrz: 0,    // model rotation X/Y/Z, degrees
  randPose: false,           // Randomise Pose on Generate/Randomise
  gridShow: false,           // perspective grid visible while composing
  horizonShow: false,        // red horizon (eye-level) line
  gridLines: 12,             // gridlines per direction on each plane (2..60)
  gridFloor: true, gridBack: true, gridSide: true, // which planes of the grid "room" are drawn
};
// Locks stop Randomise from changing an option. Canvas size starts locked so
// the A4 default isn't thrown away on the first Randomise — unlock it to
// randomise between the size presets.
// Pan X/Y and model rotation X/Y/Z each have their own lock.
const compLocks3D = { size: true, rot: false, fits: false, aim: false, zoom: false, panX: false, panY: false, mrx: false, mry: false, mrz: false };

// ── Geometry helpers ────────────────────────────────────────────────────────

// World-space corner points of (part of) a box-ish mesh, from its geometry
// bounds + current world matrix. face: all | top | bottom | front | back | backLow
function compMeshPts3D(mesh, face) {
  if (!mesh || !mesh.geometry) return [];
  if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
  const bb = mesh.geometry.boundingBox;
  let xs = [bb.min.x, bb.max.x], ys = [bb.min.y, bb.max.y], zs = [bb.min.z, bb.max.z];
  if (face === 'bottom') ys = [bb.min.y];
  else if (face === 'top') ys = [bb.max.y];
  else if (face === 'front') zs = [bb.max.z];
  else if (face === 'back') zs = [bb.min.z];
  else if (face === 'backLow') { zs = [bb.min.z]; ys = [bb.min.y, (bb.min.y + bb.max.y) / 2]; }
  mesh.updateWorldMatrix(true, false);
  const out = [];
  xs.forEach(x => ys.forEach(y => zs.forEach(z => out.push(new THREE.Vector3(x, y, z).applyMatrix4(mesh.matrixWorld)))));
  return out;
}

const COMP_SPHERE_DIRS_3D = (() => {
  const d = [];
  for (let x = -1; x <= 1; x++) for (let y = -1; y <= 1; y++) for (let z = -1; z <= 1; z++) {
    if (x || y || z) d.push(new THREE.Vector3(x, y, z).normalize());
  }
  return d; // 26 directions: rotation-agnostic enough for a ball
})();
function compSpherePts3D(center, r) {
  return COMP_SPHERE_DIRS_3D.map(dir => center.clone().addScaledVector(dir, r));
}
// A joint ball mesh (hip/knee/wrist…) → points around it.
function compJointPts3D(mesh, fallbackGroup, fallbackR) {
  if (mesh) {
    mesh.updateWorldMatrix(true, false);
    const c = new THREE.Vector3().setFromMatrixPosition(mesh.matrixWorld);
    const sc = new THREE.Vector3().setFromMatrixScale(mesh.matrixWorld);
    const gr = mesh.geometry && mesh.geometry.parameters && mesh.geometry.parameters.radius;
    return compSpherePts3D(c, (gr || fallbackR) * Math.max(sc.x, sc.y, sc.z));
  }
  if (fallbackGroup) {
    fallbackGroup.updateWorldMatrix(true, false);
    return compSpherePts3D(new THREE.Vector3().setFromMatrixPosition(fallbackGroup.matrixWorld), fallbackR);
  }
  return [];
}
const compRecs3D = (group) => (meshRecords3D || []).filter(r => r.group === group);

function compFullPoints3D() {
  const pts = [];
  (meshRecords3D || []).forEach(r => compMeshPts3D(r.mesh, 'all').forEach(p => pts.push(p)));
  if (typeof compCharPoints3D === 'function' && compCharsRoot3D && compCharsRoot3D.visible) compCharPoints3D().forEach(p => pts.push(p));
  return pts;
}

// World points for one aim option (both sides where it is a pair).
function compAimPoints3D(id) {
  const out = [];
  const add = (a) => a.forEach(p => out.push(p));
  const sides = ['left', 'right'];
  switch (id) {
    case 'head': compRecs3D('head').forEach(r => add(compMeshPts3D(r.mesh, 'all'))); break;
    case 'neck': compRecs3D('neck').forEach(r => add(compMeshPts3D(r.mesh, 'all'))); break;
    case 'shoulder':
      sides.forEach(s => {
        const g = rig3D[s + 'Shoulder']; if (!g) return;
        let ball = null;
        g.children.forEach(ch => { if (!ball && ch.geometry && ch.geometry.type === 'SphereGeometry') ball = ch; });
        const armRec = compRecs3D(s + 'Arm')[0];
        add(compJointPts3D(ball, g, armRec ? armRec.wCm * 0.75 : 4));
      });
      break;
    case 'upperarm':
      sides.forEach(s => {
        const fore = rig3D[s + 'ForearmMesh'];
        const rec = compRecs3D(s + 'Arm').find(r => r.mesh !== fore);
        if (rec) add(compMeshPts3D(rec.mesh, 'all'));
      });
      break;
    case 'lowerarm':
      sides.forEach(s => {
        const fore = rig3D[s + 'ForearmMesh'];
        if (fore) add(compMeshPts3D(fore, 'all'));
      });
      break;
    case 'wrist':
      sides.forEach(s => add(compJointPts3D(rig3D[s + 'WristJointMesh'], rig3D[s + 'Wrist'], 2)));
      break;
    case 'handbot':
      sides.forEach(s => { const r = compRecs3D(s + 'Hand')[0]; if (r) add(compMeshPts3D(r.mesh, 'bottom')); });
      break;
    case 'waistline': {
      // The spine pivot is the waistline; give it a little band so it isn't a zero-height line.
      const g = rig3D.spine; if (!g) break;
      g.updateWorldMatrix(true, false);
      const hw = Math.max(torsoHalfWidthCm3D || 10, 5), band = hw * 0.3, dp = hw * 0.5;
      [-1, 1].forEach(sx => [-1, 1].forEach(sy => [-1, 1].forEach(sz => {
        out.push(new THREE.Vector3(sx * hw, sy * band, sz * dp).applyMatrix4(g.matrixWorld));
      })));
      break;
    }
    case 'hip':
      sides.forEach(s => add(compJointPts3D(rig3D[s + 'HipJointMesh'], rig3D[s + 'Hip'], 4)));
      break;
    case 'butt': {
      // Back face of the waist/hip box (lower half). Hourglass build = two meshes: the first is the lower one.
      const recs = compRecs3D('waistbox');
      if (recs.length > 1) add(compMeshPts3D(recs[0].mesh, 'back'));
      else if (recs.length) add(compMeshPts3D(recs[0].mesh, 'backLow'));
      break;
    }
    case 'knee':
      sides.forEach(s => add(compJointPts3D(rig3D[s + 'KneeJointMesh'], rig3D[s + 'Knee'], 3)));
      break;
    case 'footbot':
      sides.forEach(s => { const r = compRecs3D(s + 'Foot')[0]; if (r) add(compMeshPts3D(r.mesh, 'bottom')); });
      break;
    case 'footfront':
      sides.forEach(s => { const r = compRecs3D(s + 'Foot')[0]; if (r) add(compMeshPts3D(r.mesh, 'front')); });
      break;
  }
  return out;
}

// Solve camera distance + in-plane shift so `points` fill the canvas (aspect = b/h) for a camera of
// orientation `q`. Returns the fitted view axis point A, distance d, and the region's half extents.
function compFit3D(points, q, aspect, margin) {
  const V = THREE.Vector3;
  const r = new V(1, 0, 0).applyQuaternion(q);
  const u = new V(0, 1, 0).applyQuaternion(q);
  const f = new V(0, 0, -1).applyQuaternion(q);
  const tanH = Math.tan(THREE.MathUtils.degToRad(camera3D.fov / 2));
  const kx = tanH * aspect * (1 - margin), ky = tanH * (1 - margin);
  const T = new THREE.Box3().setFromPoints(points).getCenter(new V());
  const rel = new V();
  let px = 0, py = 0;
  const pass = () => {
    const A = T.clone().addScaledVector(r, px).addScaledVector(u, py);
    const c = points.map(P => { rel.subVectors(P, A); return [rel.dot(r), rel.dot(u), rel.dot(f)]; });
    let need = 0, minF = Infinity;
    c.forEach(([x, y, z]) => { need = Math.max(need, Math.abs(x) / kx - z, Math.abs(y) / ky - z); minF = Math.min(minF, z); });
    const d = Math.max(need, -minF + 1, 1);
    let mnx = Infinity, mxx = -Infinity, mny = Infinity, mxy = -Infinity;
    c.forEach(([x, y, z]) => {
      const zz = z + d, nx = x / (zz * tanH * aspect), ny = y / (zz * tanH);
      if (nx < mnx) mnx = nx; if (nx > mxx) mxx = nx; if (ny < mny) mny = ny; if (ny > mxy) mxy = ny;
    });
    return { A, d, cx: (mnx + mxx) / 2, cy: (mny + mxy) / 2, hx: (mxx - mnx) / 2, hy: (mxy - mny) / 2 };
  };
  let res = pass();
  for (let i = 0; i < 40 && (Math.abs(res.cx) > 1e-5 || Math.abs(res.cy) > 1e-5); i++) {
    px += res.cx * res.d * tanH * aspect;
    py += res.cy * res.d * tanH;
    res = pass();
  }
  return { A: res.A, d: res.d, r, u, f, tanH, aspect,
           Hx: res.hx * res.d * tanH * aspect, Hy: res.hy * res.d * tanH };
}

// Poses the camera for the given settings. Always works from the CURRENT pose's real geometry.
function compPositionCamera3D(s) {
  if (!camera3D || !poseRootGroup3D || !(meshRecords3D || []).length) return false;
  compLayoutChars3D();
  poseRootGroup3D.updateMatrixWorld(true);
  const margin = compMargin3D(s);
  const aspect = Math.max(0.05, s.b / s.h);
  const rad = THREE.MathUtils.degToRad;

  let pts = [];
  if (!s.fits) s.aim.filter(Boolean).forEach(id => compAimPoints3D(id).forEach(p => pts.push(p)));
  if (!pts.length) pts = compFullPoints3D(); // fits = Yes, or no aim chosen → whole body
  if (!pts.length) return false;

  // Model rotation == camera orbit by the inverse; canvas rotation == roll about the view axis.
  const qModel = new THREE.Quaternion().setFromEuler(new THREE.Euler(rad(s.mrx), rad(s.mry), rad(s.mrz), COMP_EULER_ORDER_3D));
  const qRoll = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), rad(s.rot));
  const qCam = qModel.clone().invert().multiply(qRoll);

  const fit = compFit3D(pts, qCam, aspect, margin);
  // aimMust: the whole aim span stays in view, so zoom can't crop it (no closer than the fitted framing).
  const must = !s.fits && !!s.aimMust && s.aim.some(Boolean);
  const zoom = (s.fits || must) ? 0 : Math.max(0, s.zoom);
  const dz = Math.max(fit.d / (1 + zoom / 100), 0.5);
  const A = fit.A.clone();
  if (!s.fits) {
    // Travel per axis = the larger of (a) how much bigger the framed region is than the zoomed view and
    // (b) a share of the region that grows with zoom. (b) keeps the slider alive on an axis where the
    // region is narrower than the view (e.g. a standing body in a wide canvas); at 0% zoom both are 0.
    // In aimMust mode pan only uses the spare room (view bigger than the span), so the span never leaves the view.
    const share = Math.min(1, zoom / 100);
    const slackX = must ? Math.max(0, dz * fit.tanH * aspect * (1 - margin) - fit.Hx)
                        : Math.max(0, fit.Hx - dz * fit.tanH * aspect, fit.Hx * share);
    const slackY = must ? Math.max(0, dz * fit.tanH * (1 - margin) - fit.Hy)
                        : Math.max(0, fit.Hy - dz * fit.tanH, fit.Hy * share);
    A.addScaledVector(fit.r, (s.panX / 100) * slackX).addScaledVector(fit.u, (s.panY / 100) * slackY);
  }
  camera3D.aspect = aspect;
  camera3D.position.copy(A).addScaledVector(fit.f, -dz);
  camera3D.quaternion.copy(qCam);
  camera3D.updateProjectionMatrix();
  camera3D.updateMatrixWorld(true);
  return true;
}

// ── Frame / render hook ─────────────────────────────────────────────────────

function compFrameRect3D() {
  const cont = document.getElementById('preview3D');
  const W = cont.clientWidth, H = cont.clientHeight;
  const cr = cont.getBoundingClientRect();
  // Bottom edge of the usable area: the real top of the settings sheet (so the canvas can never slip under it,
  // whatever its height / bottom offset), and never lower than what a mobile browser actually shows
  // (visualViewport excludes the collapsing URL bar / on-screen toolbars that 100dvh can still overlap).
  let limit = H;
  const vv = window.visualViewport;
  if (vv) limit = Math.min(limit, vv.offsetTop + vv.height - cr.top);
  const sheet = document.getElementById('jeCompSheet');
  if (sheet && sheet.offsetParent !== null) limit = Math.min(limit, sheet.getBoundingClientRect().top - cr.top);
  const pad = 12, gap = 12, topPad = 24; // topPad leaves room for the size label above the frame
  // When the horizon is off the canvas, an arrow button sits OUTSIDE that edge, so that side of the available
  // area is reduced and the canvas is pushed away from it (down for an arrow above, up for an arrow below...).
  const hDir = (compState3D.horizonShow && compHorizonInfo3D && compHorizonInfo3D.outside) ? compHorizonInfo3D.dir : '';
  const bandU = hDir === 'up' ? COMP_HORIZON_BAND_3D : 0, bandD = hDir === 'down' ? COMP_HORIZON_BAND_3D : 0;
  const bandL = hDir === 'left' ? COMP_HORIZON_BAND_3D : 0, bandR = hDir === 'right' ? COMP_HORIZON_BAND_3D : 0;
  const aw = Math.max(40, W - pad * 2 - bandL - bandR), ah = Math.max(40, limit - topPad - gap - bandU - bandD);
  const aspect = (compApplied3D ? compApplied3D.b / compApplied3D.h : compState3D.b / compState3D.h) || 1;
  let w = aw, h = w / aspect;
  if (h > ah) { h = ah; w = h * aspect; }
  w = Math.max(1, Math.floor(w)); h = Math.max(1, Math.floor(h));
  return { W, H, x: Math.round(pad + bandL + (aw - w) / 2), y: Math.round(topPad + bandU + (ah - h) / 2), w, h };
}

// ── Perspective grid ────────────────────────────────────────────────────────
// A "room" of grid-paper lines in WORLD space (floor + the two walls behind the model), drawn with the same
// camera as the model, so the lines converge exactly like the character's own perspective. Lines are thin flat
// ribbons (a plain GL line is always 1px, which vanishes at print resolution); their width is a fixed fraction
// of the visible height at the model, so a screen preview and a 3508px export look alike.
// Back / Side only draw the wall on the far side of the model from the camera (never in front of it).

const COMP_GRID_COLOR_3D = 0x7aa2ff;
const COMP_GRID_THICKNESS_3D = 0.002; // line width as a fraction of the visible height at the model
let compGridGroup3D = null;
let compGridKey3D = '';

let compGridMesh3D = null, compHorizonMesh3D = null;
const COMP_HORIZON_BAND_3D = 46; // px reserved beside the canvas for the off-canvas horizon arrow
let compHorizonPopOpen3D = false; // description popup open
let compHorizonInfo3D = null; // { outside, dir: up|down|left|right, dist } while the horizon is shown; else null

function compGridUpdate3D(showGrid, showHorizon) {
  compHorizonInfo3D = null;
  if (!compGridGroup3D) {
    compGridGroup3D = new THREE.Group();
    compGridGroup3D.name = 'compPerspectiveGrid';
    scene3D.add(compGridGroup3D);
  }
  const g = compGridGroup3D;
  if (!bodyGroup3D || (!showGrid && !showHorizon)) { g.visible = false; return; }
  const S = compState3D;
  poseRootGroup3D.updateMatrixWorld(true);
  const box = compSceneBox3D();
  if (!isFinite(box.min.y) || !isFinite(box.max.y)) { g.visible = false; return; }
  const cx = (box.min.x + box.max.x) / 2, cz = (box.min.z + box.max.z) / 2;
  const Hm = Math.max(10, box.max.y);   // character height (cm); the floor is y = 0
  const E = Math.max(Hm * 2, box.max.x - box.min.x, box.max.z - box.min.z); // half size of the room (grows with a spread-out group)
  const mid = box.getCenter(new THREE.Vector3());
  const dist = camera3D.position.distanceTo(mid);
  const w = 2 * dist * Math.tan(THREE.MathUtils.degToRad(camera3D.fov) / 2) * COMP_GRID_THICKNESS_3D;
  const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(camera3D.quaternion);
  g.visible = true;

  // ── Horizon = eye level, drawn in front of the picture. It is the line of view directions that are exactly
  // level with the camera, so it is always perpendicular to how "up" (the model's / world's vertical) appears
  // on the canvas: level when the picture is upright, tilting with the canvas rotation and the model's roll.
  // Its height comes from how far the camera looks up / down (looking down pushes it up the canvas, off the top
  // when steep). It is a ribbon fixed to the camera, drawn on top of everything like a guide over the picture.
  if (!compHorizonMesh3D) {
    const hg = new THREE.BufferGeometry();
    hg.setAttribute('position', new THREE.BufferAttribute(new Float32Array(12), 3));
    hg.setIndex([0, 1, 2, 0, 2, 3]);
    // transparent:true puts it in the last render pass (the body is semi-transparent), so renderOrder can really put it on top
    compHorizonMesh3D = new THREE.Mesh(hg, new THREE.MeshBasicMaterial({ color: 0xff2d2d, side: THREE.DoubleSide, fog: false, toneMapped: false, transparent: true, depthTest: false, depthWrite: false }));
    compHorizonMesh3D.frustumCulled = false;
    compHorizonMesh3D.renderOrder = 1000;
    g.add(compHorizonMesh3D);
  }
  if (showHorizon) {
    camera3D.updateMatrixWorld(true);
    const tanH = Math.tan(THREE.MathUtils.degToRad(camera3D.fov) / 2);
    // World "up" in camera space (x right, y up, z back). A view ray (u*tanH, v*tanH, -1) is level when
    // ray · up = 0  →  u·ux + v·uy = uz / tanH   (u, v in half-canvas-heights).
    const uc = new THREE.Vector3(0, 1, 0).applyQuaternion(camera3D.quaternion.clone().invert());
    const nl = Math.hypot(uc.x, uc.y);
    if (nl < 1e-4) { // looking straight up / down: the horizon is not on the picture
      compHorizonInfo3D = { outside: true, dir: uc.z > 0 ? 'up' : 'down', dist: 99 };
      compHorizonMesh3D.visible = false;
    } else {
      const nx = uc.x / nl, ny = uc.y / nl;                                 // line normal (points toward "up" on the canvas)
      const v0 = Math.max(-50, Math.min(50, uc.z / tanH / nl));             // signed offset of the line from the centre
      const dx = -ny, dy = nx;                                              // line direction
      const cxs = v0 * nx, cys = v0 * ny;                                   // closest point of the line to the centre
      const reach = camera3D.aspect * Math.abs(nx) + Math.abs(ny);          // canvas rectangle's reach along the normal
      compHorizonInfo3D = {
        outside: Math.abs(v0) > reach + 1e-4,
        dir: Math.abs(cys) >= Math.abs(cxs) ? (cys > 0 ? 'up' : 'down') : (cxs > 0 ? 'right' : 'left'),
        dist: Math.max(0, (Math.abs(v0) - reach) / 2),                      // how far past the edge, in canvas heights
      };
      const Lh = (camera3D.aspect + 1) * 4;
      const ht = COMP_GRID_THICKNESS_3D * 1.5;                              // half thickness, same units
      const D = 3000, hh = D * tanH;
      const corner = (u, v) => new THREE.Vector3(u * hh, v * hh, -D).applyMatrix4(camera3D.matrixWorld);
      const q = [
        corner(cxs - dx * Lh - nx * ht, cys - dy * Lh - ny * ht), corner(cxs + dx * Lh - nx * ht, cys + dy * Lh - ny * ht),
        corner(cxs + dx * Lh + nx * ht, cys + dy * Lh + ny * ht), corner(cxs - dx * Lh + nx * ht, cys - dy * Lh + ny * ht),
      ];
      const pa = compHorizonMesh3D.geometry.attributes.position;
      q.forEach((p, i) => pa.setXYZ(i, p.x, p.y, p.z));
      pa.needsUpdate = true;
      compHorizonMesh3D.visible = true;
    }
  } else compHorizonMesh3D.visible = false;

  // ── Grid
  if (!showGrid) { if (compGridMesh3D) compGridMesh3D.visible = false; return; }
  const N = Math.min(60, Math.max(2, Math.round(Number(S.gridLines) || 12)));
  const zw = cz + (fwd.z < 0 ? -E : E);   // wall behind the model, as seen from the camera
  const xw = cx + (fwd.x < 0 ? -E : E);
  const key = [N, S.gridFloor, S.gridBack, S.gridSide, zw.toFixed(1), xw.toFixed(1), E.toFixed(1), w.toFixed(3), cx.toFixed(1), cz.toFixed(1)].join('|');
  if (key === compGridKey3D && compGridMesh3D) { compGridMesh3D.visible = true; return; }
  compGridKey3D = key;

  const pos = [], idx = [];
  // A flat ribbon from a to b, widened by `wd` (unit vector in the plane, perpendicular to the line).
  const ribbon = (ax, ay, az, bx, by, bz, wx, wy, wz) => {
    const h = w / 2, i = pos.length / 3;
    pos.push(ax - wx * h, ay - wy * h, az - wz * h, ax + wx * h, ay + wy * h, az + wz * h,
             bx + wx * h, by + wy * h, bz + wz * h, bx - wx * h, by - wy * h, bz - wz * h);
    idx.push(i, i + 1, i + 2, i, i + 2, i + 3);
  };
  const t = (i) => -E + (2 * E * i) / (N - 1);
  const up = (i) => (2 * E * i) / (N - 1);
  for (let i = 0; i < N; i++) {
    if (S.gridFloor) {
      ribbon(cx - E, 0, cz + t(i), cx + E, 0, cz + t(i), 0, 0, 1);
      ribbon(cx + t(i), 0, cz - E, cx + t(i), 0, cz + E, 1, 0, 0);
    }
    if (S.gridBack) {
      ribbon(cx + t(i), 0, zw, cx + t(i), 2 * E, zw, 1, 0, 0);
      ribbon(cx - E, up(i), zw, cx + E, up(i), zw, 0, 1, 0);
    }
    if (S.gridSide) {
      ribbon(xw, 0, cz + t(i), xw, 2 * E, cz + t(i), 0, 0, 1);
      ribbon(xw, up(i), cz - E, xw, up(i), cz + E, 0, 1, 0);
    }
  }
  if (compGridMesh3D) { g.remove(compGridMesh3D); compGridMesh3D.geometry.dispose(); compGridMesh3D.material.dispose(); compGridMesh3D = null; }
  if (!pos.length) return;
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setIndex(idx);
  compGridMesh3D = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({
    color: COMP_GRID_COLOR_3D, side: THREE.DoubleSide, fog: false, toneMapped: false,
    polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1, // sit just behind the model, no z-fighting at the feet
  }));
  g.add(compGridMesh3D);
}

// On-screen hint (not part of any export): when the horizon is off the canvas, a small arrow button sits on the
// canvas edge it is past; tapping it opens a short description in the middle of the canvas (with a Close button).
function compHorizonTagUpdate3D(r) {
  const tag = document.getElementById('cpHorizonTag'), pop = document.getElementById('cpHorizonPop');
  if (!tag || !pop) return;
  const info = compHorizonInfo3D;
  if (!compActive3D || !compState3D.horizonShow || !info || !info.outside) {
    tag.style.display = 'none'; pop.style.display = 'none'; compHorizonPopOpen3D = false; return;
  }
  const M = { up: ['▲', 'above the top of'], down: ['▼', 'below the bottom of'], left: ['◀', 'past the left side of'], right: ['▶', 'past the right side of'] }[info.dir];
  tag.textContent = M[0];
  const st = tag.style, gap = 6, sz = 34;
  st.display = 'block'; st.left = st.top = st.right = st.bottom = 'auto';
  // Just outside the edge the horizon is past (up: right end, clear of the size label; others: centred).
  if (info.dir === 'up') { st.left = Math.round(r.x + r.w - sz) + 'px'; st.top = Math.round(r.y - gap - sz) + 'px'; }
  else if (info.dir === 'down') { st.left = Math.round(r.x + r.w / 2 - sz / 2) + 'px'; st.top = Math.round(r.y + r.h + gap) + 'px'; }
  else if (info.dir === 'left') { st.left = Math.round(r.x - gap - sz) + 'px'; st.top = Math.round(r.y + r.h / 2 - sz / 2) + 'px'; }
  else { st.left = Math.round(r.x + r.w + gap) + 'px'; st.top = Math.round(r.y + r.h / 2 - sz / 2) + 'px'; }

  if (!compHorizonPopOpen3D) { pop.style.display = 'none'; return; }
  const view = info.dir === 'up' ? ' You are looking down on everything in the picture.' : info.dir === 'down' ? ' You are looking up at everything in the picture.' : '';
  document.getElementById('cpHorizonPopText').textContent =
    'The horizon line (eye level) is ' + M[1] + ' the canvas, about ' + info.dist.toFixed(1) + '× the canvas height away.' + view;
  const ps = pop.style;
  ps.display = 'block'; ps.width = Math.max(120, Math.min(260, r.w - 24)) + 'px';
  ps.left = Math.round(r.x + r.w / 2) + 'px'; ps.top = Math.round(r.y + r.h / 2) + 'px'; ps.transform = 'translate(-50%,-50%)';
}

// Called from animate3D() instead of the normal full-canvas render while composition is open.
// The WebGL <canvas> element itself is resized + moved to become the composition canvas, so nothing can
// ever be drawn outside it (no scissor / viewport maths that could disagree with the DOM frame).
function compositionRender3D() {
  if (!compActive3D || !compApplied3D) return false;
  const cont = document.getElementById('preview3D');
  const cv = renderer3D.domElement;
  // An overflow:hidden box can still be scrolled by focus / selection, which would shove everything down.
  if (cont.scrollTop || cont.scrollLeft) { cont.scrollTop = 0; cont.scrollLeft = 0; }
  // The canvas aspect is fixed by the composition, so the horizon can be evaluated before the frame is placed.
  camera3D.aspect = compApplied3D.b / compApplied3D.h; camera3D.updateProjectionMatrix();
  compGridUpdate3D(compState3D.gridShow, compState3D.horizonShow);
  const r = compFrameRect3D();
  if (cv.style.position !== 'absolute') cv.style.position = 'absolute';
  cv.style.left = r.x + 'px'; cv.style.top = r.y + 'px';
  const cur = renderer3D.getSize(new THREE.Vector2());
  if (cur.x !== r.w || cur.y !== r.h) renderer3D.setSize(r.w, r.h); // also sets the canvas CSS size
  const aspect = r.w / r.h;
  if (Math.abs(camera3D.aspect - aspect) > 1e-6) { camera3D.aspect = aspect; camera3D.updateProjectionMatrix(); }
  renderer3D.setScissorTest(false);
  renderer3D.render(scene3D, camera3D);
  compHorizonTagUpdate3D(r);

  const fr = document.getElementById('jeCompFrame');
  if (fr) {
    fr.style.left = r.x + 'px'; fr.style.top = r.y + 'px'; fr.style.width = r.w + 'px'; fr.style.height = r.h + 'px';
    const lab = fr.firstElementChild;
    if (lab) lab.textContent = compApplied3D.b + ' × ' + compApplied3D.h + ' px · ' + compApplied3D.rot + '°';
  }
  return true;
}

// ── Pose randomising ────────────────────────────────────────────────────────

function compRandomPose3D() {
  if (typeof POSES3D === 'undefined') return;
  const keys = Object.keys(POSES3D).filter(k => k !== currentPose3D);
  if (!keys.length) return;
  const key = keys[Math.floor(Math.random() * keys.length)];
  // Same call the Pose panel uses, so per-pose joint edits / pins / hand overrides all swap in.
  setPose3D(key);
  compPoseChanged3D = true;
  compUpdatePoseLabel3D();
}
function compUpdatePoseLabel3D() {
  const el = document.getElementById('cpPoseName');
  if (!el || typeof POSES3D === 'undefined') return;
  const p = POSES3D[currentPose3D];
  el.textContent = 'Pose: ' + (p ? (p.label || currentPose3D) : currentPose3D);
}

// ── Generate / Randomise ────────────────────────────────────────────────────

function compClean3D() {
  const s = compState3D;
  const num = (v, lo, hi, dflt) => { v = Number(v); return isFinite(v) ? Math.min(hi, Math.max(lo, v)) : dflt; };
  s.h = Math.round(num(s.h, 64, 10000, 3508));
  s.b = Math.round(num(s.b, 64, 10000, 2480));
  s.rot = Math.round(((num(s.rot, -3600, 3600, 0) % 360) + 360) % 360);
  s.zoom = Math.round(num(s.zoom, 0, 1000, 0));
  s.pad = Math.round(num(s.pad, 0, 40, 3) * 10) / 10;
  s.panX = Math.round(num(s.panX, -100, 100, 0)); s.panY = Math.round(num(s.panY, -100, 100, 0));
  s.mrx = Math.round(num(s.mrx, -180, 180, 0)); s.mry = Math.round(num(s.mry, -180, 180, 0)); s.mrz = Math.round(num(s.mrz, -180, 180, 0));
  s.gridLines = Math.round(num(s.gridLines, 2, 60, 12));
  if (s.aim[0] && s.aim[0] === s.aim[1]) s.aim[1] = '';
}

function generateComposition3D(opts) {
  if (!compActive3D) return;
  compClean3D();
  if (compState3D.randPose && !(opts && opts.skipPose)) compRandomPose3D();
  compRefreshMatchPoseChars3D();
  compApplied3D = JSON.parse(JSON.stringify(compState3D));
  compSyncUI3D();
  compPositionCamera3D(compApplied3D);
  requestRender3D(6);
}

function randomiseComposition3D() {
  if (!compActive3D) return;
  const S = compState3D, L = compLocks3D;
  const rnd = (a, b) => Math.round(a + Math.random() * (b - a));
  // Fully random: every unlocked option is rolled uniformly across its whole range (no weighting).
  if (!L.size) { const p = COMP_SIZE_PRESETS_3D[rnd(0, COMP_SIZE_PRESETS_3D.length - 1)]; S.h = p.h; S.b = p.b; }
  if (!L.rot) S.rot = rnd(0, 359);
  if (!L.fits) S.fits = rnd(0, 1) === 1;
  if (!S.fits) {
    if (!L.aim) {
      const ids = COMP_AIM_PARTS_3D.map(p => p.id);
      const a = ids[rnd(0, ids.length - 1)];
      let b = '';
      // Must-span mode needs two parts (a span), otherwise it is a coin flip like before.
      if (S.aimMust || rnd(0, 1) === 1) { do { b = ids[rnd(0, ids.length - 1)]; } while (b === a); }
      S.aim = [a, b];
    }
    // Must-span mode never zooms in past the fitted framing, so zoom stays 0 there.
    if (!L.zoom) S.zoom = (S.aimMust && S.aim.some(Boolean)) ? 0 : rnd(0, 500);
    if (!L.panX) S.panX = rnd(-100, 100);
    if (!L.panY) S.panY = rnd(-100, 100);
  }
  if (!L.mrx) S.mrx = rnd(-180, 180);
  if (!L.mry) S.mry = rnd(-180, 180);
  if (!L.mrz) S.mrz = rnd(-180, 180);
  generateComposition3D();
}

// ── Extra characters (multi-character scenes) ──────────────────────────────
// The sheet always has ONE live "main" character (the one the whole editor works on). Extra characters are
// frozen, posed copies built from other Height presets (presets/body/*.json) and parked in compCharsRoot3D.
// How an extra is made: swap that preset into the sheet, let the normal builder make the body, pose it, MOVE the
// finished meshes into their own group, then swap the main character back. Nothing else in the editor knows
// the extras exist, so the main character stays fully editable.
// Layout is relative to the main character (which never moves): left/right slot order sets X, front/back
// order sets Z. Each extra then has its own fine X / Y / Z offsets and a Turn (degrees about its own up axis).
const compChars3D = [];                                   // extras: { id, name, state, pose, turn, x, y, z, builtPose, holder }
const compLayout3D = { sideGap: 70, depthGap: 30, xOrder: ['main'], zOrder: ['main'] }; // zOrder: front → back
let compCharsRoot3D = null;
let compCharSeq3D = 0;
let compCharBusy3D = false;
let compCharFiles3D = null;                               // cached Height preset list [{ name, path }]

function compEsc3D(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function compCharStatus3D(msg, kind) {
  const el = document.getElementById('cpCharStatus'); if (!el) return;
  el.textContent = msg || '';
  el.style.color = kind === 'err' ? '#ff4d4d' : kind === 'ok' ? '#4cd964' : 'var(--muted)';
}
function compEnsureCharsRoot3D() {
  if (!compCharsRoot3D) {
    compCharsRoot3D = new THREE.Group();
    compCharsRoot3D.name = 'compCharacters';
    scene3D.add(compCharsRoot3D);
  }
  compCharsRoot3D.visible = compActive3D;
  return compCharsRoot3D;
}
const compCharById3D = (id) => compChars3D.find(c => c.id === id);

// Union of the main body and every extra (the perspective grid sizes its room from this).
function compSceneBox3D() {
  const box = new THREE.Box3().setFromObject(bodyGroup3D);
  if (compCharsRoot3D && compCharsRoot3D.visible && compCharsRoot3D.children.length) {
    compCharsRoot3D.updateMatrixWorld(true);
    const b2 = new THREE.Box3().setFromObject(compCharsRoot3D);
    if (isFinite(b2.min.y)) { if (isFinite(box.min.y)) box.union(b2); else box.copy(b2); }
  }
  return box;
}
function compCharPoints3D() {
  const pts = [];
  if (!compCharsRoot3D) return pts;
  compCharsRoot3D.updateMatrixWorld(true);
  compCharsRoot3D.traverse(o => { if (o.isMesh && o.geometry) compMeshPts3D(o, 'all').forEach(p => pts.push(p)); });
  return pts;
}

// Places every extra from the slot orders + gaps + its own offsets. The main character stays at the origin.
function compLayoutChars3D() {
  const L = compLayout3D;
  const mx = L.xOrder.indexOf('main'), mz = L.zOrder.indexOf('main');
  compChars3D.forEach(c => {
    if (!c.holder) return;
    const sx = L.xOrder.indexOf(c.id), sz = L.zOrder.indexOf(c.id);
    c.holder.position.set((sx - mx) * L.sideGap + c.x, c.y, (mz - sz) * L.depthGap + c.z);
    c.holder.rotation.y = THREE.MathUtils.degToRad(c.turn || 0);
  });
  if (compCharsRoot3D) compCharsRoot3D.updateMatrixWorld(true);
}

// (Re)builds one extra's body. Synchronous, so the swap is never visible on screen.
function compBuildCharacter3D(c) {
  if (typeof collectBodyState !== 'function' || typeof applyBodyState !== 'function') throw new Error('Height sheet functions not found.');
  const mainState = collectBodyState();
  const mainPose = currentPose3D;
  const poseKey = (c.pose && POSES3D[c.pose]) ? c.pose : mainPose;
  compEnsureCharsRoot3D();
  if (c.holder) { compCharsRoot3D.remove(c.holder); disposeObject3D(c.holder); c.holder = null; }
  compCharBusy3D = true;
  try {
    applyBodyState(c.state);               // rebuilds the 3D body from this preset
    applyPose3D(poseKey);
    const holder = new THREE.Group();
    const snap = new THREE.Group();        // carries the pose's root tilt + floor grounding, exactly like poseRootGroup3D
    snap.position.copy(poseRootGroup3D.position); snap.rotation.copy(poseRootGroup3D.rotation); snap.scale.copy(poseRootGroup3D.scale);
    const inner = new THREE.Group();
    inner.position.copy(bodyGroup3D.position); inner.rotation.copy(bodyGroup3D.rotation); inner.scale.copy(bodyGroup3D.scale);
    while (bodyGroup3D.children.length) inner.add(bodyGroup3D.children[0]); // moved, so the next rebuild can't dispose them
    snap.add(inner); holder.add(snap);
    holder.name = 'compChar:' + c.id;
    compCharsRoot3D.add(holder);
    c.holder = holder; c.builtPose = poseKey;
  } finally {
    try { applyBodyState(mainState); } finally {
      applyPose3D(mainPose);
      compCharBusy3D = false;
    }
  }
}

// Extras set to "match main pose" follow the main character's pose whenever it has changed.
function compRefreshMatchPoseChars3D() {
  if (compCharBusy3D) return;
  compChars3D.forEach(c => {
    if (!c.pose && c.holder && c.builtPose !== currentPose3D) { try { compBuildCharacter3D(c); } catch (e) { console.error(e); } }
  });
}

async function compFetchBodyState3D(path) {
  const s = ghGetSettings();
  const resp = await ghFetch(ghReadUrl(s, path), { headers: ghHeaders(s.token) });
  if (!resp.ok) throw new Error(resp.statusText || ('HTTP ' + resp.status));
  const j = await resp.json();
  return JSON.parse(ghB64ToUtf8(j.content));
}

async function compRefreshCharPresets3D(onlyIfEmpty) {
  const sel = document.getElementById('cpCharPreset'); if (!sel) return;
  if (onlyIfEmpty && compCharFiles3D) return; // already loaded: don't rebuild the list while the dropdown is opening
  const keep = sel.value;
  try {
    const files = await ghListPresets('body');
    compCharFiles3D = files.map(f => ({ name: f.name.replace(/\.json$/i, ''), path: f.path }));
  } catch (e) { compCharStatus3D('Could not load Height presets: ' + e.message, 'err'); }
  compFillCharPresetSelect3D(keep);
}
function compFillCharPresetSelect3D(keep) {
  const sel = document.getElementById('cpCharPreset'); if (!sel) return;
  sel.innerHTML = '<option value="">— Choose Height preset —</option><option value="__sheet__">Copy of this sheet\'s character</option>' +
    (compCharFiles3D || []).map(f => `<option value="${compEsc3D(f.path)}">${compEsc3D(f.name)}</option>`).join('');
  if (keep && Array.from(sel.options).some(o => o.value === keep)) sel.value = keep;
}

function compAddCharacter3D(btn) {
  if (compCharBusy3D || !compActive3D) return;
  const sel = document.getElementById('cpCharPreset');
  const val = sel && sel.value;
  if (!val) { compCharStatus3D('Choose a Height preset first.', 'err'); return; }
  const opt = sel.options[sel.selectedIndex];
  const done = (state, name) => {
    const c = { id: 'c' + (++compCharSeq3D), name, state, pose: '', turn: 0, x: 0, y: 0, z: 0, builtPose: null, holder: null };
    try {
      compBuildCharacter3D(c);
    } catch (e) { compCharStatus3D('Could not build character: ' + e.message, 'err'); return; }
    compChars3D.push(c);
    compLayout3D.xOrder.push(c.id);   // new characters go to the right…
    compLayout3D.zOrder.push(c.id);   // …and behind the ones already there
    compCharsRender3D();
    compCharStatus3D(`Added "${name}".`, 'ok');
    compCharsReframe3D();
  };
  if (val === '__sheet__') { done(collectBodyState(), 'Copy of sheet'); return; }
  if (btn) btn.disabled = true;
  compCharStatus3D('Loading preset…');
  compFetchBodyState3D(val).then(state => done(state, opt ? opt.textContent : 'Character'))
    .catch(e => compCharStatus3D('Could not load preset: ' + e.message, 'err'))
    .finally(() => { if (btn) btn.disabled = false; });
}

function compRemoveCharacter3D(id) {
  const i = compChars3D.findIndex(c => c.id === id); if (i < 0) return;
  const c = compChars3D[i];
  if (c.holder && compCharsRoot3D) { compCharsRoot3D.remove(c.holder); disposeObject3D(c.holder); }
  compChars3D.splice(i, 1);
  compLayout3D.xOrder = compLayout3D.xOrder.filter(x => x !== id);
  compLayout3D.zOrder = compLayout3D.zOrder.filter(x => x !== id);
  compCharsRender3D(); compCharsReframe3D();
}

// axis 'x': swap left/right slot with its neighbour; axis 'z': swap front/back place (dir -1 = closer to camera).
function compCharMove3D(id, axis, dir) {
  const arr = axis === 'x' ? compLayout3D.xOrder : compLayout3D.zOrder;
  const i = arr.indexOf(id), j = i + dir;
  if (i < 0 || j < 0 || j >= arr.length) return;
  [arr[i], arr[j]] = [arr[j], arr[i]];
  compCharsRender3D(); compLayoutChars3D(); requestRender3D(4);
}
function compCharSet3D(id, key, value) {
  const c = compCharById3D(id); if (!c) return;
  if (key === 'pose') {
    c.pose = value || '';
    try { compBuildCharacter3D(c); } catch (e) { compCharStatus3D('Could not pose character: ' + e.message, 'err'); }
  } else {
    const n = Number(value); c[key] = isFinite(n) ? n : 0;
  }
  compLayoutChars3D(); requestRender3D(4);
}
function compCharRebuild3D(id) {
  const c = compCharById3D(id); if (!c || compCharBusy3D) return;
  try { compBuildCharacter3D(c); compLayoutChars3D(); requestRender3D(4); compCharStatus3D('Rebuilt.', 'ok'); }
  catch (e) { compCharStatus3D('Could not rebuild: ' + e.message, 'err'); }
}
function compSetLayout3D(key, value) {
  const n = Number(value); compLayout3D[key] = isFinite(n) ? Math.max(0, n) : 0;
  compLayoutChars3D(); requestRender3D(4);
}
// Re-frames the camera on everything (padding + canvas settings from the panel). Pose is left alone.
function compCharsReframe3D(forceFit) {
  if (!compActive3D) return;
  if (forceFit) compState3D.fits = true;
  generateComposition3D({ skipPose: true });
}

function compPoseOptions3D(selected) {
  const bySection = {};
  Object.keys(POSES3D).forEach(k => { const p = POSES3D[k]; (bySection[p.section || 'Other'] = bySection[p.section || 'Other'] || []).push([k, p.label || k]); });
  return `<option value=""${selected ? '' : ' selected'}>Match main pose</option>` +
    Object.keys(bySection).map(sec => `<optgroup label="${compEsc3D(sec)}">` +
      bySection[sec].map(([k, l]) => `<option value="${compEsc3D(k)}"${k === selected ? ' selected' : ''}>${compEsc3D(l)}</option>`).join('') + '</optgroup>').join('');
}

// Draws the character list (main first in its left/right slot, then the extras) — rebuilt whenever the list changes.
function compCharsRender3D() {
  const box = document.getElementById('cpCharList'); if (!box) return;
  const L = compLayout3D, n = L.xOrder.length;
  const depthRank = (id) => L.zOrder.indexOf(id) + 1;
  const arrow = (id, axis, dir, glyph, tip, disabled) =>
    `<button type="button" class="je-bottom-btn cp-small cp-sq" title="${tip}" aria-label="${tip}" ${disabled ? 'disabled' : ''} onclick="compCharMove3D('${id}','${axis}',${dir})">${glyph}</button>`;
  box.innerHTML = L.xOrder.map((id, i) => {
    const isMain = id === 'main';
    const c = isMain ? null : compCharById3D(id);
    if (!isMain && !c) return '';
    const rank = depthRank(id), zi = L.zOrder.indexOf(id);
    const tag = rank === 1 ? 'Front' : (rank === n ? 'Back' : 'Depth ' + rank);
    const head = `<div class="cp-char-top"><span class="cp-char-name">${isMain ? 'Main (this sheet)' : compEsc3D(c.name)}</span><span class="cp-char-tag">${tag}</span></div>` +
      `<div class="cp-ctl cp-char-btns">` +
        arrow(id, 'x', -1, '◀', 'Move left', i === 0) + arrow(id, 'x', 1, '▶', 'Move right', i === n - 1) +
        arrow(id, 'z', -1, '▲', 'Bring closer to camera', zi === 0) + arrow(id, 'z', 1, '▼', 'Send further back', zi === n - 1) +
        (isMain ? '' : `<button type="button" class="je-bottom-btn cp-small" title="Rebuild this character" onclick="compCharRebuild3D('${id}')">Rebuild</button>` +
                       `<button type="button" class="je-bottom-btn cp-small" title="Remove" onclick="compRemoveCharacter3D('${id}')">Remove</button>`) +
      `</div>`;
    if (isMain) return `<div class="cp-char main">${head}</div>`;
    const num = (key, label, step) => `<label class="cp-char-f"><span>${label}</span><input type="number" step="${step || 1}" value="${c[key]}" oninput="compCharSet3D('${id}','${key}',this.value)"></label>`;
    return `<div class="cp-char">${head}
      <div class="cp-ctl"><select onchange="compCharSet3D('${id}','pose',this.value)">${compPoseOptions3D(c.pose)}</select></div>
      <div class="cp-char-grid">${num('turn', 'Turn °')}${num('x', 'X cm')}${num('y', 'Y cm')}${num('z', 'Z cm')}</div></div>`;
  }).join('');
  const sg = document.getElementById('cpSideGap'), dg = document.getElementById('cpDepthGap');
  if (sg && document.activeElement !== sg) sg.value = L.sideGap;
  if (dg && document.activeElement !== dg) dg.value = L.depthGap;
}

// Saved with composition presets (the body state is stored, so a loaded preset needs no extra downloads).
function compCharsToData3D() {
  const L = compLayout3D;
  return {
    sideGap: L.sideGap, depthGap: L.depthGap,
    xOrder: L.xOrder.map(id => id === 'main' ? 'main' : compChars3D.findIndex(c => c.id === id)),
    zOrder: L.zOrder.map(id => id === 'main' ? 'main' : compChars3D.findIndex(c => c.id === id)),
    list: compChars3D.map(c => ({ name: c.name, state: c.state, pose: c.pose, turn: c.turn, x: c.x, y: c.y, z: c.z })),
  };
}
function compCharsFromData3D(d) {
  while (compChars3D.length) { const c = compChars3D.pop(); if (c.holder && compCharsRoot3D) { compCharsRoot3D.remove(c.holder); disposeObject3D(c.holder); } }
  compLayout3D.xOrder = ['main']; compLayout3D.zOrder = ['main'];
  if (!d || !Array.isArray(d.list)) { compCharsRender3D(); return; }
  if (isFinite(Number(d.sideGap))) compLayout3D.sideGap = Math.max(0, Number(d.sideGap));
  if (isFinite(Number(d.depthGap))) compLayout3D.depthGap = Math.max(0, Number(d.depthGap));
  const ids = [];
  d.list.forEach(item => {
    if (!item || !item.state) { ids.push(null); return; }
    const num = v => (isFinite(Number(v)) ? Number(v) : 0);
    const c = { id: 'c' + (++compCharSeq3D), name: String(item.name || 'Character'), state: item.state, pose: (item.pose && POSES3D[item.pose]) ? item.pose : '',
                turn: num(item.turn), x: num(item.x), y: num(item.y), z: num(item.z), builtPose: null, holder: null };
    try { compBuildCharacter3D(c); compChars3D.push(c); ids.push(c.id); } catch (e) { console.error(e); ids.push(null); }
  });
  const order = (arr) => {
    const out = [], seen = new Set();
    (Array.isArray(arr) ? arr : []).forEach(v => { const id = v === 'main' ? 'main' : ids[v]; if (id && !seen.has(id)) { seen.add(id); out.push(id); } });
    ['main'].concat(ids.filter(Boolean)).forEach(id => { if (!seen.has(id)) { seen.add(id); out.push(id); } });
    return out;
  };
  compLayout3D.xOrder = order(d.xOrder); compLayout3D.zOrder = order(d.zOrder);
  compCharsRender3D();
}

// ── UI ──────────────────────────────────────────────────────────────────────

function compSet3D(key, value) {
  const S = compState3D;
  if (key === 'fits') S.fits = !!value;
  else if (key === 'randPose' || key === 'aimMust') S[key] = !!value;
  else if (key === 'gridShow' || key === 'horizonShow' || key === 'gridFloor' || key === 'gridBack' || key === 'gridSide') S[key] = !!value;
  else if (key === 'aim0') S.aim[0] = value;
  else if (key === 'aim1') S.aim[1] = value;
  else S[key] = (value === '' ? '' : Number(value));
  compSyncUI3D();
}
function compSetPreset3D(id) {
  const p = COMP_SIZE_PRESETS_3D.find(x => x.id === id);
  if (p) { compState3D.h = p.h; compState3D.b = p.b; }
  compSyncUI3D();
}
function compToggleLock3D(k) { compLocks3D[k] = !compLocks3D[k]; compSyncUI3D(); }
function compToggleCollapse3D() {
  compCollapsed3D = !compCollapsed3D;
  const sh = document.getElementById('jeCompSheet');
  if (sh) sh.classList.toggle('collapsed', compCollapsed3D);
  compSyncUI3D();
  requestRender3D(6);
  requestAnimationFrame(() => requestRender3D(6));
}

// Keeps every input in step with compState3D (skipping the one currently being typed in).
function compSyncUI3D() {
  if (!compUIBuilt3D) return;
  const S = compState3D;
  const $ = (id) => document.getElementById(id);
  const setVal = (id, v) => { const el = $(id); if (el && document.activeElement !== el) el.value = v; };
  setVal('cpH', S.h, 'h'); setVal('cpB', S.b, 'b');
  const pre = COMP_SIZE_PRESETS_3D.find(p => p.h === S.h && p.b === S.b);
  if ($('cpPreset')) $('cpPreset').value = pre ? pre.id : 'custom';
  setVal('cpRot', S.rot, 'rot'); setVal('cpRotN', S.rot, 'rot');
  setVal('cpZoom', S.zoom, 'zoom'); setVal('cpZoomN', S.zoom, 'zoom');
  setVal('cpPad', S.pad);
  setVal('cpPanX', S.panX, 'panX'); setVal('cpPanXN', S.panX, 'panX');
  setVal('cpPanY', S.panY, 'panY'); setVal('cpPanYN', S.panY, 'panY');
  ['x', 'y', 'z'].forEach(a => { setVal('cpM' + a, S['mr' + a], 'mr' + a); setVal('cpM' + a + 'N', S['mr' + a], 'mr' + a); });
  $('cpFitsYes').classList.toggle('active', S.fits);
  $('cpFitsNo').classList.toggle('active', !S.fits);
  $('cpPoseYes').classList.toggle('active', S.randPose);
  $('cpPoseNo').classList.toggle('active', !S.randPose);
  $('cpAim0').value = S.aim[0]; $('cpAim1').value = S.aim[1];
  if ($('cpAimMust')) $('cpAimMust').checked = !!S.aimMust;
  setVal('cpGrid', S.gridLines); setVal('cpGridN', S.gridLines);
  $('cpGridOn').classList.toggle('active', S.gridShow); $('cpGridOff').classList.toggle('active', !S.gridShow);
  $('cpHorizOn').classList.toggle('active', S.horizonShow); $('cpHorizOff').classList.toggle('active', !S.horizonShow);
  $('cpGridFloor').classList.toggle('active', S.gridFloor);
  $('cpGridBack').classList.toggle('active', S.gridBack);
  $('cpGridSide').classList.toggle('active', S.gridSide);
  $('cpGridImgYes').classList.toggle('active', compExport3D.grid); $('cpGridImgNo').classList.toggle('active', !compExport3D.grid);
  const E = compExport3D;
  $('cpFmtPng').classList.toggle('active', E.fmt === 'png'); $('cpFmtJpg').classList.toggle('active', E.fmt === 'jpg');
  $('cpTranYes').classList.toggle('active', E.transparent); $('cpTranNo').classList.toggle('active', !E.transparent);
  document.querySelectorAll('#jeCompSheet [data-dep="png"]').forEach(r => r.classList.toggle('dim', E.fmt !== 'png'));
  ['cpTranYes', 'cpTranNo'].forEach(id => { $(id).disabled = E.fmt !== 'png'; });
  // Aim / Zoom / Pan only apply when the model is NOT forced to fit the canvas.
  ['cpAim0', 'cpAim1', 'cpZoom', 'cpZoomN', 'cpPanX', 'cpPanXN', 'cpPanY', 'cpPanYN'].forEach(id => { $(id).disabled = S.fits; });
  document.querySelectorAll('#jeCompSheet .cp-row[data-dep="nofit"]').forEach(r => r.classList.toggle('dim', S.fits));
  // Must-span mode ignores zoom (it can't crop the span), so show that.
  const mustOn = !S.fits && !!S.aimMust && S.aim.some(Boolean);
  ['cpZoom', 'cpZoomN'].forEach(id => { $(id).disabled = S.fits || mustOn; });
  const zr = $('cpZoom') && $('cpZoom').closest('.cp-row'); if (zr) zr.classList.toggle('dim', S.fits || mustOn);
  if ($('cpAimMustLab')) $('cpAimMustLab').classList.toggle('dim', S.fits);
  if ($('cpAimMust')) $('cpAimMust').disabled = S.fits;
  if ($('cpAimMustLab')) $('cpAimMustLab').classList.toggle('on', !!S.aimMust);
  if ($('cpAimMustState')) $('cpAimMustState').textContent = S.aimMust ? 'ON' : 'OFF';
  Object.keys(compLocks3D).forEach(k => {
    const b = $('cpLock_' + k); if (!b) return;
    b.classList.toggle('on', compLocks3D[k]);
    b.setAttribute('aria-pressed', compLocks3D[k] ? 'true' : 'false');
  });
  compUpdatePoseLabel3D();
  requestRender3D(3); // grid options redraw immediately
}

// Inline SVG icons (stroke = currentColor, so CSS colours them). Replaces the emoji/default glyphs.
const COMP_ICONS_3D = {
  locked:   '<svg class="ic-locked" viewBox="0 0 24 24"><rect x="5" y="11" width="14" height="10" rx="2.5"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/><circle cx="12" cy="16" r="1.3" fill="currentColor" stroke="none"/></svg>',
  unlocked: '<svg class="ic-open" viewBox="0 0 24 24"><rect x="5" y="11" width="14" height="10" rx="2.5"/><path d="M8 11V8a4 4 0 0 1 7.4-2.1"/><circle cx="12" cy="16" r="1.3" fill="currentColor" stroke="none"/></svg>',
  chevron:  '<svg viewBox="0 0 24 24"><path d="M6 9l6 6 6-6"/></svg>',
  close:    '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  dice:     '<svg viewBox="0 0 24 24"><rect x="4" y="4" width="16" height="16" rx="3.5"/><circle cx="9" cy="9" r="1.2" fill="currentColor" stroke="none"/><circle cx="15" cy="9" r="1.2" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.2" fill="currentColor" stroke="none"/><circle cx="9" cy="15" r="1.2" fill="currentColor" stroke="none"/><circle cx="15" cy="15" r="1.2" fill="currentColor" stroke="none"/></svg>',
  sparkle:  '<svg viewBox="0 0 24 24"><path d="M12 3l2.2 5.8L20 11l-5.8 2.2L12 19l-2.2-5.8L4 11l5.8-2.2z"/></svg>',
  upload:   '<svg viewBox="0 0 24 24"><path d="M12 16V4M7 9l5-5 5 5M5 20h14"/></svg>',
  download: '<svg viewBox="0 0 24 24"><path d="M12 4v12M7 11l5 5 5-5M5 20h14"/></svg>',
  image:    '<svg viewBox="0 0 24 24"><rect x="4" y="5" width="16" height="14" rx="2.5"/><circle cx="9" cy="10" r="1.6"/><path d="M5 17l4.5-4.5 3 3 2.5-2.5L19 16"/></svg>',
  refresh:  '<svg viewBox="0 0 24 24"><path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7"/></svg>',
};

function compBuildUI3D() {
  if (compUIBuilt3D) return;
  const cont = document.getElementById('preview3D');
  if (!cont) return;
  const IC = COMP_ICONS_3D;
  // A square lock tile (own grid column, right side of its row). Both icons are in the markup; CSS shows the right one.
  const lock = (k) => `<button type="button" class="cp-lock" id="cpLock_${k}" onclick="compToggleLock3D('${k}')" aria-pressed="false" aria-label="Lock ${k}" title="Lock (stops Randomise changing this)">${IC.unlocked}${IC.locked}</button>`;
  const row = (label, lockKey, body, attrs) =>
    `<div class="cp-row${lockKey ? '' : ' cp-wide'}" ${attrs || ''}><div class="cp-body"><div class="cp-lab">${label}</div>${body}</div>${lockKey ? lock(lockKey) : ''}</div>`;
  const slider = (id, key, min, max) =>
    `<input type="range" id="${id}" min="${min}" max="${max}" step="1" oninput="compSet3D('${key}', this.value)">` +
    `<input type="number" id="${id}N" min="${min}" max="${max}" step="1" oninput="compSet3D('${key}', this.value)">`;
  const aimOpts = '<option value="">None</option>' + COMP_AIM_PARTS_3D.map(p => `<option value="${p.id}">${p.label}</option>`).join('');
  const presetOpts = COMP_SIZE_PRESETS_3D.map(p => `<option value="${p.id}">${p.label}</option>`).join('') + '<option value="custom">Custom</option>';

  // Checkbox styling lives here (not in index.html): the page's global `input { width:100%; padding:10px 12px }`
  // rule otherwise stretches a checkbox into a long empty box that doesn't look clickable or show on/off.
  if (!document.getElementById('cpCheckStyle')) {
    const st = document.createElement('style');
    st.id = 'cpCheckStyle';
    st.textContent = `
      #jeCompSheet .cp-check { display: flex; align-items: center; gap: 10px; margin-top: 6px; padding: 8px 10px; min-height: 40px;
        background: var(--surface); border: 1px solid var(--border); border-radius: 8px; cursor: pointer; user-select: none;
        -webkit-tap-highlight-color: transparent; text-transform: none; letter-spacing: 0; font-size: 11px; line-height: 1.35; color: var(--text); }
      #jeCompSheet .cp-check.on { border-color: var(--accent-gold); background: rgba(240,192,64,0.12); }
      #jeCompSheet .cp-check.dim { opacity: 0.45; cursor: not-allowed; }
      #jeCompSheet .cp-check input[type=checkbox] { -webkit-appearance: none; appearance: none; flex: 0 0 22px; width: 22px; height: 22px;
        min-width: 22px; margin: 0; padding: 0; border: 2px solid var(--muted); border-radius: 6px; background: transparent;
        position: relative; cursor: inherit; transition: background 0.12s, border-color 0.12s; }
      #jeCompSheet .cp-check input[type=checkbox]:checked { background: var(--accent-gold); border-color: var(--accent-gold); }
      #jeCompSheet .cp-check input[type=checkbox]:checked::after { content: ''; position: absolute; left: 6px; top: 1px; width: 5px; height: 11px;
        border: solid #0d0d0f; border-width: 0 2.5px 2.5px 0; transform: rotate(45deg); }
      #jeCompSheet .cp-check .cp-check-txt { flex: 1 1 auto; min-width: 0; }
      #jeCompSheet .cp-check .cp-check-state { flex: 0 0 auto; font-size: 9px; font-weight: 700; padding: 2px 6px; border-radius: 4px;
        border: 1px solid var(--border); color: var(--muted); }
      #jeCompSheet .cp-check.on .cp-check-state { border-color: var(--accent-gold); color: var(--accent-gold); }
    `;
    document.head.appendChild(st);
  }

  // Character-list styling (the page's global `input { width:100%; padding:10px 12px }` would otherwise blow these up).
  if (!document.getElementById('cpCharStyle')) {
    const st2 = document.createElement('style');
    st2.id = 'cpCharStyle';
    st2.textContent = `
      #jeCompSheet .cp-char { border: 1px solid var(--border); border-radius: 8px; padding: 8px; margin: 6px 0; background: var(--surface); }
      #jeCompSheet .cp-char.main { border-color: var(--accent-gold); }
      #jeCompSheet .cp-char-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 6px; }
      #jeCompSheet .cp-char-name { font-size: 11px; font-weight: 700; color: var(--text); min-width: 0; overflow-wrap: anywhere; }
      #jeCompSheet .cp-char-tag { flex: 0 0 auto; font-size: 9px; font-weight: 700; padding: 2px 6px; border-radius: 4px; border: 1px solid var(--accent-gold); color: var(--accent-gold); }
      #jeCompSheet .cp-char-btns { flex-wrap: wrap; }
      #jeCompSheet .cp-char-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 6px; margin-top: 6px; }
      #jeCompSheet .cp-char-grid.two { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      #jeCompSheet .cp-char-f { display: flex; flex-direction: column; gap: 2px; font-size: 9px; color: var(--muted); text-transform: none; letter-spacing: 0; }
      #jeCompSheet .cp-char-f input { width: 100%; min-width: 0; padding: 6px 4px; font-size: 11px; text-align: center; box-sizing: border-box; }
      #jeCompSheet .cp-ctl .cp-padin { flex: 0 0 64px; width: 64px; }
    `;
    document.head.appendChild(st2);
  }

  const frame = document.createElement('div');
  frame.id = 'jeCompFrame'; frame.innerHTML = '<span></span>'; frame.style.display = 'none';
  const blocker = document.createElement('div');
  blocker.id = 'jeCompBlocker'; blocker.style.display = 'none';
  const sheet = document.createElement('div');
  sheet.id = 'jeCompSheet'; sheet.style.display = 'none';
  sheet.innerHTML = `
    <div class="cp-head">
      <span class="jec-title">Composition</span>
      <span class="cp-head-btns">
        <button type="button" class="cp-icon-btn" id="cpCollapse" onclick="compToggleCollapse3D()" aria-label="Show or hide settings" title="Show / hide settings">${IC.chevron}</button>
        <button type="button" class="cp-icon-btn" onclick="closeCompositionPanel3D()" aria-label="Close" title="Close">${IC.close}</button>
      </span>
    </div>
    <div class="cp-scroll">
      ${row('Characters (more than one in the scene)', null, `
        <div class="cp-lab" style="margin:0 0 4px">Add a character from a Height preset</div>
        <div class="cp-ctl"><select id="cpCharPreset" onfocus="compRefreshCharPresets3D(true)"></select>
          <button type="button" class="je-bottom-btn cp-small cp-sq" onclick="compRefreshCharPresets3D()" aria-label="Refresh list" title="Refresh list">${IC.refresh}</button>
          <button type="button" class="je-bottom-btn je-apply cp-small" onclick="compAddCharacter3D(this)" title="Add this character to the scene"><span>Add</span></button></div>
        <div id="cpCharList"></div>
        <div class="cp-char-grid two">
          <label class="cp-char-f"><span>Side gap (cm, centre to centre)</span><input type="number" id="cpSideGap" min="0" step="5" oninput="compSetLayout3D('sideGap', this.value)"></label>
          <label class="cp-char-f"><span>Depth gap (cm, front to back)</span><input type="number" id="cpDepthGap" min="0" step="5" oninput="compSetLayout3D('depthGap', this.value)"></label>
        </div>
        <div class="cp-lab" style="margin:8px 0 4px">Padding around everyone (% of canvas, each side)</div>
        <div class="cp-ctl"><input type="number" class="cp-padin" id="cpPad" min="0" max="40" step="0.5" oninput="compSet3D('pad', this.value)">
          <button type="button" class="je-bottom-btn je-apply cp-wide-btn" onclick="compCharsReframe3D(true)" title="Sets Model fits to canvas = Yes and frames every character"><span>Fit all in frame</span></button></div>
        <div class="cp-status" id="cpCharStatus"></div>`)}
      ${row('Canvas size (px)', 'size', `
        <div class="cp-ctl">
          <select id="cpPreset" onchange="compSetPreset3D(this.value)">${presetOpts}</select>
          <span class="cp-mini">H</span><input type="number" id="cpH" min="64" max="10000" oninput="compSet3D('h', this.value)">
          <span class="cp-mini">B</span><input type="number" id="cpB" min="64" max="10000" oninput="compSet3D('b', this.value)">
        </div>`)}
      ${row('Canvas rotation (0–360°)', 'rot', `<div class="cp-ctl">${slider('cpRot', 'rot', 0, 360)}</div>`)}
      ${row('Model fits to canvas', 'fits', `
        <div class="cp-ctl cp-seg"><button type="button" class="je-mode-btn" id="cpFitsYes" onclick="compSet3D('fits', true)">Yes</button><button type="button" class="je-mode-btn" id="cpFitsNo" onclick="compSet3D('fits', false)">No</button></div>`)}
      ${row('Body part aim (up to 2)', 'aim', `
        <div class="cp-ctl"><select id="cpAim0" onchange="compSet3D('aim0', this.value)">${aimOpts}</select><select id="cpAim1" onchange="compSet3D('aim1', this.value)">${aimOpts}</select></div>
        <label class="cp-check" id="cpAimMustLab"><input type="checkbox" id="cpAimMust" onchange="compSet3D('aimMust', this.checked)"><span class="cp-check-txt">Must include both parts (always the full span, e.g. head to waist)</span><span class="cp-check-state" id="cpAimMustState">OFF</span></label>`, 'data-dep="nofit"')}
      ${row('Zoom (%)', 'zoom', `<div class="cp-ctl">${slider('cpZoom', 'zoom', 0, 500)}</div>`, 'data-dep="nofit"')}
      ${row('Pan X', 'panX', `<div class="cp-ctl">${slider('cpPanX', 'panX', -100, 100)}</div>`, 'data-dep="nofit"')}
      ${row('Pan Y', 'panY', `<div class="cp-ctl">${slider('cpPanY', 'panY', -100, 100)}</div>`, 'data-dep="nofit"')}
      ${row('Model rotation X (°)', 'mrx', `<div class="cp-ctl">${slider('cpMx', 'mrx', -180, 180)}</div>`)}
      ${row('Model rotation Y (°)', 'mry', `<div class="cp-ctl">${slider('cpMy', 'mry', -180, 180)}</div>`)}
      ${row('Model rotation Z (°)', 'mrz', `<div class="cp-ctl">${slider('cpMz', 'mrz', -180, 180)}</div>`)}
      ${row('Perspective grid', null, `
        <div class="cp-ctl cp-seg"><button type="button" class="je-mode-btn" id="cpGridOn" onclick="compSet3D('gridShow', true)">Show</button><button type="button" class="je-mode-btn" id="cpGridOff" onclick="compSet3D('gridShow', false)">Hide</button></div>
        <div class="cp-lab" style="margin:6px 0 4px">Horizon line (red, eye level)</div>
        <div class="cp-ctl cp-seg"><button type="button" class="je-mode-btn" id="cpHorizOn" onclick="compSet3D('horizonShow', true)">Show</button><button type="button" class="je-mode-btn" id="cpHorizOff" onclick="compSet3D('horizonShow', false)">Hide</button></div>
        <div class="cp-lab" style="margin:6px 0 4px">Gridlines per side (2–60)</div>
        <div class="cp-ctl">${slider('cpGrid', 'gridLines', 2, 60)}</div>
        <div class="cp-lab" style="margin:6px 0 4px">Planes (back / side = the walls behind the model)</div>
        <div class="cp-ctl cp-seg"><button type="button" class="je-mode-btn" id="cpGridFloor" onclick="compSet3D('gridFloor', !compState3D.gridFloor)">Floor</button><button type="button" class="je-mode-btn" id="cpGridBack" onclick="compSet3D('gridBack', !compState3D.gridBack)">Back</button><button type="button" class="je-mode-btn" id="cpGridSide" onclick="compSet3D('gridSide', !compState3D.gridSide)">Side</button></div>
        <div class="cp-lab" style="margin:6px 0 4px">Grid + horizon in turntable images (single saves ask in the preview)</div>
        <div class="cp-ctl cp-seg"><button type="button" class="je-mode-btn" id="cpGridImgYes" onclick="compSetExport3D('grid', true)">Yes</button><button type="button" class="je-mode-btn" id="cpGridImgNo" onclick="compSetExport3D('grid', false)">No</button></div>
        <div class="cp-ctl"><button type="button" class="je-bottom-btn cp-wide-btn" onclick="exportCompositionImage3D(this, 'grid')">${IC.image}<span>Save grid + horizon only (transparent PNG)</span></button></div>`)}
      ${row('Randomise pose', null, `
        <div class="cp-ctl cp-seg"><button type="button" class="je-mode-btn" id="cpPoseYes" onclick="compSet3D('randPose', true)">Yes</button><button type="button" class="je-mode-btn" id="cpPoseNo" onclick="compSet3D('randPose', false)">No</button></div>
        <div class="cp-pose" id="cpPoseName"></div>`)}
      ${row('Save image', null, `
        <div class="cp-ctl cp-seg"><button type="button" class="je-mode-btn" id="cpFmtPng" onclick="compSetExport3D('fmt', 'png')">PNG</button><button type="button" class="je-mode-btn" id="cpFmtJpg" onclick="compSetExport3D('fmt', 'jpg')">JPG</button></div>
        <div class="cp-lab" data-dep="png" style="margin:6px 0 4px">Transparent background (PNG only)</div>
        <div class="cp-ctl cp-seg" data-dep="png"><button type="button" class="je-mode-btn" id="cpTranYes" onclick="compSetExport3D('transparent', true)">Yes</button><button type="button" class="je-mode-btn" id="cpTranNo" onclick="compSetExport3D('transparent', false)">No</button></div>
        <div class="cp-ctl"><button type="button" class="je-bottom-btn je-apply cp-wide-btn" onclick="exportCompositionImage3D(this)">${IC.image}<span>Save image</span></button></div>
        <div class="cp-lab" style="margin:6px 0 4px">Turntable: Front, Side Left, Side Right, Back (turns Model rotation Y only)</div>
        <div class="cp-ctl"><button type="button" class="je-bottom-btn cp-wide-btn" id="cpTurnBtn" onclick="compTurntableExport3D(this)">${IC.image}<span>Save 4 turntable images (.zip)</span></button></div>
        <div class="cp-status" id="cpExportStatus"></div>
        <div class="cp-status" id="cpAutoStatus"></div>`)}
      <div class="cp-row cp-wide cp-presets"><div class="cp-body"><div class="cp-lab">Presets (GitHub · presets/composition)</div>
        <div class="cp-ctl"><input type="text" id="cpPresetName" placeholder="Preset name, e.g. hero-closeup" maxlength="80">
          <button type="button" class="je-bottom-btn je-apply cp-small" id="cpSaveBtn" onclick="saveCompositionPreset3D()" title="Save preset">${IC.upload}<span>Save</span></button></div>
        <div class="cp-ctl"><select id="cpPresetList" onfocus="refreshCompositionPresets3D()"><option value="">— Choose preset —</option></select>
          <button type="button" class="je-bottom-btn cp-small cp-sq" onclick="refreshCompositionPresets3D()" aria-label="Refresh list" title="Refresh list">${IC.refresh}</button>
          <button type="button" class="je-bottom-btn cp-small" onclick="loadCompositionPreset3D()" title="Load preset">${IC.download}<span>Load</span></button></div>
        <div class="cp-ctl"><button type="button" class="je-bottom-btn cp-small" onclick="compRenamePreset3D()" title="Rename the chosen preset"><span>Rename</span></button>
          <button type="button" class="je-bottom-btn cp-small" onclick="compDeletePreset3D()" title="Delete the chosen preset"><span>Delete</span></button></div>
        <div class="cp-status" id="cpPresetStatus"></div></div></div>
    </div>
    <div class="cp-actions">
      <button type="button" class="je-bottom-btn je-apply" onclick="generateComposition3D()">${IC.sparkle}<span>Generate</span></button>
      <button type="button" class="je-bottom-btn" onclick="randomiseComposition3D()">${IC.dice}<span>Randomise</span></button>
      <button type="button" class="je-bottom-btn cp-act-save" onclick="exportCompositionImage3D(this)" aria-label="Save image" title="Save image (uses the format chosen in Save image)">${IC.image}<span>Save</span></button>
    </div>`;
  cont.appendChild(frame); cont.appendChild(blocker); cont.appendChild(sheet);
  // Off-canvas horizon hint: a small arrow button on the canvas edge + a tap-to-open description popup.
  // They live in the container (not the frame) so they sit above the touch blocker and can be tapped.
  const hTag = document.createElement('button');
  hTag.type = 'button'; hTag.id = 'cpHorizonTag'; hTag.setAttribute('aria-label', 'Horizon line is off the canvas — tap for details');
  hTag.style.cssText = 'position:absolute;display:none;width:34px;height:34px;padding:0;border-radius:50%;z-index:9025;' +
    'background:rgba(0,0,0,0.75);border:2px solid #ff2d2d;color:#ff6b6b;font:700 15px/1 "Space Mono",monospace;cursor:pointer;touch-action:manipulation;';
  hTag.onclick = () => { compHorizonPopOpen3D = !compHorizonPopOpen3D; requestRender3D(2); };
  const hPop = document.createElement('div');
  hPop.id = 'cpHorizonPop';
  hPop.style.cssText = 'position:absolute;display:none;z-index:9026;box-sizing:border-box;padding:12px 14px;border-radius:12px;' +
    'background:rgba(12,12,14,0.94);border:1px solid #ff2d2d;color:#f2f2f2;font:11px/1.5 "Space Mono",monospace;text-align:center;' +
    'overflow-wrap:anywhere;word-wrap:break-word;white-space:normal;box-shadow:0 6px 20px rgba(0,0,0,0.6);';
  hPop.innerHTML = '<div id="cpHorizonPopText"></div><button type="button" id="cpHorizonPopClose" style="margin-top:10px;padding:6px 16px;border-radius:8px;' +
    'background:transparent;border:1px solid #ff2d2d;color:#ff6b6b;font:600 11px \'Space Mono\',monospace;cursor:pointer;">Close</button>';
  hPop.querySelector('#cpHorizonPopClose').onclick = () => { compHorizonPopOpen3D = false; requestRender3D(2); };
  cont.appendChild(hTag); cont.appendChild(hPop);
  // The canvas frame is laid out around the sheet's real height, so redraw whenever the sheet resizes
  // (expand / collapse, wrapped status text, rotating the phone).
  if (typeof ResizeObserver === 'function') { const ro = new ResizeObserver(() => requestRender3D(4)); ro.observe(sheet); ro.observe(cont); }
  if (window.visualViewport) window.visualViewport.addEventListener('resize', () => requestRender3D(4));
  compFillCharPresetSelect3D(); compCharsRender3D();
  compUIBuilt3D = true;
}

// ── Image export (PNG / JPG) ────────────────────────────────────────────────
// Re-renders the CURRENT framing (compApplied3D = what is on screen) off-screen at the canvas size
// (B × H px, scaled down only if the device can't allocate that big a buffer), so the file is exactly the
// framed canvas without the dark letterbox, the gold frame outline or any editor overlay.
// PNG + transparent: scene background is removed and the alpha channel is kept. JPG: the normal dark
// background (JPG has no alpha).

const COMP_EXPORT_MAX_PIXELS_3D = 16777216; // 4096²: safe on phones

function compSetExport3D(key, value) {
  if (key === 'fmt') compExport3D.fmt = value === 'jpg' ? 'jpg' : 'png';
  else if (key === 'transparent') compExport3D.transparent = !!value;
  else if (key === 'grid') compExport3D.grid = !!value;
  compSyncUI3D();
}

function compExportStatus3D(msg, kind) {
  const el = document.getElementById('cpExportStatus'); if (!el) return;
  el.textContent = msg || '';
  el.style.color = kind === 'err' ? '#ff4d4d' : kind === 'ok' ? '#4cd964' : 'var(--muted)';
}

// Renders the framed composition into an RGBA ImageData (top-down). Returns {imageData, w, h, scaled}.
function compRenderToImageData3D(transparent, mode, opts) {
  opts = opts || {}; // { grid, horizon } override the saved-image defaults; maxDim shrinks the render (preview)
  mode = mode || 'model'; // 'model' (posed body, grid optional) | 'grid' (perspective grid only)
  const ap = compApplied3D;
  const maxTex = renderer3D.capabilities.maxTextureSize || 4096;
  let w = ap.b, h = ap.h, k = 1;
  k = Math.min(1, maxTex / Math.max(w, h), Math.sqrt(COMP_EXPORT_MAX_PIXELS_3D / (w * h)));
  if (opts.maxDim) k = Math.min(k, opts.maxDim / Math.max(w, h));
  const scaled = k < 1;
  if (scaled) { w = Math.max(1, Math.floor(w * k)); h = Math.max(1, Math.floor(h * k)); }

  const useMS = renderer3D.capabilities.isWebGL2 && typeof THREE.WebGLMultisampleRenderTarget === 'function';
  const rt = useMS ? new THREE.WebGLMultisampleRenderTarget(w, h, { format: THREE.RGBAFormat }) : new THREE.WebGLRenderTarget(w, h, { format: THREE.RGBAFormat });
  const prevBg = scene3D.background, prevAspect = camera3D.aspect;
  const prevClear = new THREE.Color(); renderer3D.getClearColor(prevClear);
  const prevAlpha = renderer3D.getClearAlpha();
  // Hide everything that is not the posed body or a light (gizmo, puppet lines, markers…).
  const hidden = [];
  scene3D.children.forEach(o => {
    if (o === poseRootGroup3D || o === compCharsRoot3D || o === compGridGroup3D || o.isLight || !o.visible) return;
    o.visible = false; hidden.push(o);
  });
  const wantGrid = mode === 'grid' || (typeof opts.grid === 'boolean' ? opts.grid : compExport3D.grid);
  const wantHorizon = mode === 'grid' ? compState3D.horizonShow
    : (typeof opts.horizon === 'boolean' ? opts.horizon : (compExport3D.grid && compState3D.horizonShow));
  const prevGridVis = compGridGroup3D ? compGridGroup3D.visible : false;
  const prevPoseVis = poseRootGroup3D.visible;
  const prevCharsVis = compCharsRoot3D ? compCharsRoot3D.visible : false;
  if (mode === 'grid') { poseRootGroup3D.visible = false; if (compCharsRoot3D) compCharsRoot3D.visible = false; transparent = true; }
  let pixels;
  try {
    camera3D.aspect = w / h; camera3D.updateProjectionMatrix();
    if (transparent) scene3D.background = null;
    renderer3D.setScissorTest(false);
    compGridUpdate3D(wantGrid, wantHorizon);
    renderer3D.setRenderTarget(rt);
    renderer3D.setClearColor(0x000000, 0);
    renderer3D.clear();
    renderer3D.render(scene3D, camera3D);
    pixels = new Uint8Array(w * h * 4);
    renderer3D.readRenderTargetPixels(rt, 0, 0, w, h, pixels);
  } finally {
    renderer3D.setRenderTarget(null);
    scene3D.background = prevBg;
    renderer3D.setClearColor(prevClear, prevAlpha);
    camera3D.aspect = prevAspect; camera3D.updateProjectionMatrix();
    hidden.forEach(o => { o.visible = true; });
    poseRootGroup3D.visible = prevPoseVis;
    if (compCharsRoot3D) compCharsRoot3D.visible = prevCharsVis;
    if (compGridGroup3D) compGridGroup3D.visible = prevGridVis;
    rt.dispose();
    requestRender3D(4);
  }
  // GL rows are bottom-up; flip. Colour comes out premultiplied by alpha (blending onto a transparent
  // clear), so un-premultiply for a normal straight-alpha PNG.
  const out = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    let si = (h - 1 - y) * w * 4, di = y * w * 4;
    for (let x = 0; x < w; x++, si += 4, di += 4) {
      const a = pixels[si + 3];
      if (a === 0) { out[di] = out[di + 1] = out[di + 2] = 0; out[di + 3] = 0; continue; }
      if (a === 255) { out[di] = pixels[si]; out[di + 1] = pixels[si + 1]; out[di + 2] = pixels[si + 2]; out[di + 3] = 255; continue; }
      const f = 255 / a;
      out[di] = Math.min(255, pixels[si] * f + 0.5); out[di + 1] = Math.min(255, pixels[si + 1] * f + 0.5);
      out[di + 2] = Math.min(255, pixels[si + 2] * f + 0.5); out[di + 3] = a;
    }
  }
  return { imageData: new ImageData(out, w, h), w, h, scaled };
}

// Normal save buttons open the preview first; the grid-only button still saves straight away.
function exportCompositionImage3D(btn, mode) {
  mode = mode === 'grid' ? 'grid' : 'model';
  if (!compActive3D || !compApplied3D) return;
  if (mode === 'model') { compOpenPreview3D(); return; }
  compSaveImage3D(btn, mode);
}

function compSaveImage3D(btn, mode, opts) {
  mode = mode === 'grid' ? 'grid' : 'model';
  if (!compActive3D || !compApplied3D) return;
  const label = btn && btn.querySelector('span');
  const origLabel = label ? label.textContent : '';
  const flash = (t) => { if (label) { label.textContent = t; setTimeout(() => { label.textContent = origLabel; if (btn) btn.disabled = false; }, 1600); } };
  const isPng = mode === 'grid' ? true : compExport3D.fmt === 'png';
  const wantTransparent = mode === 'grid' ? true : (isPng && compExport3D.transparent);
  if (btn) btn.disabled = true;
  if (label) label.textContent = 'Saving…';
  compExportStatus3D('Rendering…');
  // Let the "Saving…" label paint before the heavy render.
  setTimeout(() => {
    try {
      const r = compRenderToImageData3D(wantTransparent, mode, opts);
      const cv = document.createElement('canvas'); cv.width = r.w; cv.height = r.h;
      cv.getContext('2d').putImageData(r.imageData, 0, 0);
      cv.toBlob(blob => {
        if (!blob) { compExportStatus3D('Could not create the image (too large for this device?).', 'err'); flash('Failed'); return; }
        const pose = String(typeof currentPose3D === 'string' ? currentPose3D : 'pose').replace(/[^\w\-]+/g, '_');
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = (mode === 'grid' ? 'perspective-grid_' + pose : 'composition_' + pose) + '_' + r.w + 'x' + r.h + (isPng ? '.png' : '.jpg');
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 30000);
        compExportStatus3D('Saved ' + r.w + ' × ' + r.h + ' px ' + (mode === 'grid' ? 'grid PNG (transparent)' : isPng ? 'PNG' + (compExport3D.transparent ? ' (transparent)' : '') : 'JPG') + (r.scaled ? ' — scaled down to fit this device' : ''), 'ok');
        flash('Saved');
        if (mode === 'model' && opts) compAutoSave3D({ grid: !!opts.grid, horizon: !!opts.horizon }); // keep a preset of what was just saved
        if (opts && typeof opts.onDone === 'function') opts.onDone();
      }, isPng ? 'image/png' : 'image/jpeg', 0.95);
    } catch (e) {
      console.error('Composition export failed', e);
      compExportStatus3D('Export failed: ' + (e && e.message ? e.message : e), 'err');
      flash('Failed');
    }
  }, 60);
}

// ── Save preview ────────────────────────────────────────────────────────────
// "Save image" first shows exactly what will be saved, with Grid / Horizon line checkboxes (they start as what the
// composition canvas is showing right now), then Save or Cancel. The preview is rendered smaller so toggling is
// quick; Save re-renders at the full canvas size with the same options.
const COMP_PREVIEW_MAX_DIM_3D = 1100;
let compPreviewOpen3D = false;
let compPreviewToken3D = 0;

function compPreviewBuild3D() {
  if (document.getElementById('jeCompPreview')) return;
  const st = document.createElement('style');
  st.id = 'cpPreviewStyle';
  st.textContent = `
    #jeCompPreview { position: fixed; inset: 0; z-index: 10050; display: none; flex-direction: column; box-sizing: border-box;
      padding: max(10px, env(safe-area-inset-top)) 10px max(10px, env(safe-area-inset-bottom)); background: rgba(8,8,10,0.94); color: var(--text); font-family: 'Space Mono', monospace; }
    #jeCompPreview.open { display: flex; }
    #jeCompPreview .cpv-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px; font-size: 12px; font-weight: 700; letter-spacing: .06em; text-transform: uppercase; }
    #jeCompPreview .cpv-x { width: 36px; height: 36px; padding: 0; border-radius: 8px; border: 1px solid var(--border); background: var(--surface); color: var(--text); font-size: 20px; line-height: 1; cursor: pointer; }
    #jeCompPreview .cpv-stage { position: relative; flex: 1 1 auto; min-height: 0; display: flex; align-items: center; justify-content: center; overflow: hidden; }
    #jeCompPreview canvas { display: block; border: 1px solid var(--border); box-sizing: border-box; }
    #jeCompPreview canvas.checker { background-color: #2a2a2e; background-image: linear-gradient(45deg, #3a3a40 25%, transparent 25%, transparent 75%, #3a3a40 75%), linear-gradient(45deg, #3a3a40 25%, transparent 25%, transparent 75%, #3a3a40 75%); background-size: 16px 16px; background-position: 0 0, 8px 8px; }
    #jeCompPreview .cpv-busy { position: absolute; font-size: 11px; color: var(--muted); display: none; padding: 6px 10px; border-radius: 8px; background: rgba(0,0,0,0.7); }
    #jeCompPreview .cpv-info { font-size: 10px; color: var(--muted); text-align: center; margin: 8px 0 2px; min-height: 14px; }
    #jeCompPreview .cpv-note { font-size: 10px; color: #ffb347; text-align: center; min-height: 14px; margin-bottom: 4px; }
    #jeCompPreview .cpv-opts { display: flex; gap: 8px; margin: 6px 0 8px; }
    #jeCompPreview .cpv-check { flex: 1 1 0; display: flex; align-items: center; gap: 10px; padding: 8px 10px; min-height: 44px; border: 1px solid var(--border); border-radius: 8px;
      background: var(--surface); cursor: pointer; user-select: none; -webkit-tap-highlight-color: transparent; font-size: 11px; color: var(--text); text-transform: none; letter-spacing: 0; }
    #jeCompPreview .cpv-check.on { border-color: var(--accent-gold); background: rgba(240,192,64,0.12); }
    #jeCompPreview .cpv-check input[type=checkbox] { -webkit-appearance: none; appearance: none; flex: 0 0 24px; width: 24px; height: 24px; min-width: 24px; margin: 0; padding: 0;
      border: 2px solid var(--muted); border-radius: 6px; background: transparent; position: relative; cursor: pointer; }
    #jeCompPreview .cpv-check input[type=checkbox]:checked { background: var(--accent-gold); border-color: var(--accent-gold); }
    #jeCompPreview .cpv-check input[type=checkbox]:checked::after { content: ''; position: absolute; left: 7px; top: 2px; width: 5px; height: 11px; border: solid #0d0d0f; border-width: 0 2.5px 2.5px 0; transform: rotate(45deg); }
    #jeCompPreview .cpv-check .cpv-txt { flex: 1 1 auto; }
    #jeCompPreview .cpv-check .cpv-state { font-size: 9px; font-weight: 700; padding: 2px 6px; border-radius: 4px; border: 1px solid var(--border); color: var(--muted); }
    #jeCompPreview .cpv-check.on .cpv-state { border-color: var(--accent-gold); color: var(--accent-gold); }
    #jeCompPreview .cpv-actions { display: flex; gap: 8px; }
    #jeCompPreview .cpv-actions button { flex: 1 1 0; height: 44px; border-radius: 10px; border: 1px solid var(--border); background: var(--surface); color: var(--text); font: 700 12px 'Space Mono', monospace; cursor: pointer; }
    #jeCompPreview .cpv-actions button.primary { background: var(--accent-gold); border-color: var(--accent-gold); color: #0d0d0f; }
    #jeCompPreview .cpv-actions button:disabled { opacity: .5; cursor: default; }
  `;
  document.head.appendChild(st);
  const el = document.createElement('div');
  el.id = 'jeCompPreview'; el.setAttribute('role', 'dialog'); el.setAttribute('aria-modal', 'true'); el.setAttribute('aria-label', 'Image preview');
  el.innerHTML = `
    <div class="cpv-head"><span>Preview</span><button type="button" class="cpv-x" id="cpvX" aria-label="Close preview">×</button></div>
    <div class="cpv-stage" id="cpvStage"><canvas id="cpvCanvas"></canvas><div class="cpv-busy" id="cpvBusy">Rendering…</div></div>
    <div class="cpv-info" id="cpvInfo"></div>
    <div class="cpv-note" id="cpvNote"></div>
    <div class="cpv-opts">
      <label class="cpv-check" id="cpvGridLab"><input type="checkbox" id="cpvGrid"><span class="cpv-txt">Grid</span><span class="cpv-state">OFF</span></label>
      <label class="cpv-check" id="cpvHorLab"><input type="checkbox" id="cpvHorizon"><span class="cpv-txt">Horizon line</span><span class="cpv-state">OFF</span></label>
    </div>
    <div class="cpv-actions"><button type="button" id="cpvCancel">Cancel</button><button type="button" class="primary" id="cpvSave"><span>Save image</span></button></div>`;
  document.body.appendChild(el);
  const $ = (id) => document.getElementById(id);
  $('cpvX').onclick = $('cpvCancel').onclick = compPreviewClose3D;
  $('cpvGrid').onchange = $('cpvHorizon').onchange = () => compPreviewRender3D();
  $('cpvSave').onclick = () => compPreviewSave3D($('cpvSave'));
  window.addEventListener('resize', () => { if (compPreviewOpen3D) compPreviewFit3D(); });
}

function compPreviewOpts3D() {
  return { grid: !!document.getElementById('cpvGrid').checked, horizon: !!document.getElementById('cpvHorizon').checked };
}
function compPreviewFit3D() {
  const cv = document.getElementById('cpvCanvas'), stage = document.getElementById('cpvStage');
  if (!cv || !stage || !cv.width || !cv.height) return;
  const k = Math.min(stage.clientWidth / cv.width, stage.clientHeight / cv.height);
  cv.style.width = Math.max(1, Math.floor(cv.width * k)) + 'px';
  cv.style.height = Math.max(1, Math.floor(cv.height * k)) + 'px';
}
function compPreviewSyncChecks3D() {
  [['cpvGrid', 'cpvGridLab'], ['cpvHorizon', 'cpvHorLab']].forEach(([i, l]) => {
    const inp = document.getElementById(i), lab = document.getElementById(l);
    lab.classList.toggle('on', inp.checked);
    lab.querySelector('.cpv-state').textContent = inp.checked ? 'ON' : 'OFF';
  });
}

function compPreviewRender3D() {
  if (!compPreviewOpen3D || !compApplied3D) return;
  compPreviewSyncChecks3D();
  const myToken = ++compPreviewToken3D;
  const busy = document.getElementById('cpvBusy'); busy.style.display = 'block';
  const opts = compPreviewOpts3D();
  const isPng = compExport3D.fmt === 'png';
  const transparent = isPng && compExport3D.transparent;
  // Let the checkbox repaint before the (synchronous) render.
  setTimeout(() => {
    if (myToken !== compPreviewToken3D || !compPreviewOpen3D) return;
    try {
      const r = compRenderToImageData3D(transparent, 'model', { grid: opts.grid, horizon: opts.horizon, maxDim: COMP_PREVIEW_MAX_DIM_3D });
      const cv = document.getElementById('cpvCanvas');
      cv.width = r.w; cv.height = r.h;
      cv.getContext('2d').putImageData(r.imageData, 0, 0);
      cv.classList.toggle('checker', transparent);
      compPreviewFit3D();
      const ap = compApplied3D;
      document.getElementById('cpvInfo').textContent = `${isPng ? 'PNG' : 'JPG'} · ${transparent ? 'transparent' : 'solid background'} · saves at ${ap.b} × ${ap.h} px`;
      const note = (opts.horizon && compHorizonInfo3D && compHorizonInfo3D.outside)
        ? 'The horizon line is outside this framing, so it will not appear in the image.' : '';
      document.getElementById('cpvNote').textContent = note;
    } catch (e) {
      console.error('Preview failed', e);
      document.getElementById('cpvNote').textContent = 'Preview failed: ' + (e && e.message ? e.message : e);
    } finally {
      busy.style.display = 'none';
    }
  }, 30);
}

function compPreviewKey3D(e) { if (e.key === 'Escape') compPreviewClose3D(); }
function compOpenPreview3D() {
  if (!compActive3D || !compApplied3D) return;
  compPreviewBuild3D();
  // Start from what the composition canvas shows right now, so "what you see" is what you get.
  document.getElementById('cpvGrid').checked = !!compState3D.gridShow;
  document.getElementById('cpvHorizon').checked = !!compState3D.horizonShow;
  document.getElementById('cpvSave').disabled = false;
  document.getElementById('cpvNote').textContent = '';
  compPreviewOpen3D = true;
  document.getElementById('jeCompPreview').classList.add('open');
  document.addEventListener('keydown', compPreviewKey3D);
  compPreviewRender3D();
}
function compPreviewClose3D() {
  compPreviewOpen3D = false; compPreviewToken3D++;
  const el = document.getElementById('jeCompPreview'); if (el) el.classList.remove('open');
  document.removeEventListener('keydown', compPreviewKey3D);
  requestRender3D(4);
}
function compPreviewSave3D(btn) {
  if (!compPreviewOpen3D) return;
  const o = compPreviewOpts3D();
  compSaveImage3D(btn, 'model', { grid: o.grid, horizon: o.horizon, onDone: compPreviewClose3D });
}

// ── Minimal ZIP writer (store-only, no library) ─────────────────────────────
// PNG/JPG are already compressed, so files are stored uncompressed. Returns a Blob (application/zip).
let _compCrcTable3D = null;
function compCrc32_3D(u8) {
  if (!_compCrcTable3D) {
    _compCrcTable3D = new Uint32Array(256);
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1); _compCrcTable3D[n] = c >>> 0; }
  }
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < u8.length; i++) crc = _compCrcTable3D[(crc ^ u8[i]) & 0xFF] ^ (crc >>> 8);
  return (crc ^ 0xFFFFFFFF) >>> 0;
}
function compZipBlob3D(files) { // files: [{ name, data: Uint8Array }]
  const enc = new TextEncoder();
  const now = new Date();
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  const parts = [], central = [];
  let offset = 0;
  for (const f of files) {
    const name = enc.encode(f.name), crc = compCrc32_3D(f.data), size = f.data.length;
    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true); // UTF-8 names
    lh.setUint16(8, 0, true); lh.setUint16(10, dosTime, true); lh.setUint16(12, dosDate, true);
    lh.setUint32(14, crc, true); lh.setUint32(18, size, true); lh.setUint32(22, size, true);
    lh.setUint16(26, name.length, true); lh.setUint16(28, 0, true);
    parts.push(lh.buffer, name, f.data);
    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint16(8, 0x0800, true);
    ch.setUint16(10, 0, true); ch.setUint16(12, dosTime, true); ch.setUint16(14, dosDate, true);
    ch.setUint32(16, crc, true); ch.setUint32(20, size, true); ch.setUint32(24, size, true);
    ch.setUint16(28, name.length, true); ch.setUint32(42, offset, true);
    central.push(ch.buffer, name);
    offset += 30 + name.length + size;
  }
  let cdSize = 0; for (let i = 0; i < central.length; i++) cdSize += central[i].byteLength !== undefined ? central[i].byteLength : central[i].length;
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
  end.setUint32(12, cdSize, true); end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end.buffer], { type: 'application/zip' });
}

// ── Turntable export: 4 images in one tap ───────────────────────────────────
// Saves Front / Side Left / Side Right / Back (bundled into ONE .zip so iPad/Safari doesn't drop multiple downloads) using the CURRENT framing and the format + transparency chosen in
// "Save image". Only Model rotation Y changes (same view directions as the Joint Editor's view buttons:
// Side Left = camera on the model's left = rotY +90, Side Right = -90, Back = -180). The panel's own settings
// and the on-screen framing are put back afterwards. Files are named "<Height preset name> Front.png" etc., or
// just "front.png" etc. when no Height preset has been loaded/saved.
const COMP_TURNTABLE_VIEWS_3D = [
  { label: 'Front', mry: 0 },
  { label: 'Side Left', mry: 90 },
  { label: 'Side Right', mry: -90 },
  { label: 'Back', mry: -180 },
];
let compTurntableBusy3D = false;

function compTurntableBaseName3D() {
  let n = '';
  try { if (typeof ghLoadedBodyPresetName === 'string') n = ghLoadedBodyPresetName; } catch (e) { n = ''; }
  return String(n || '').trim().replace(/[\\/:*?"<>|]/g, '_');
}

function compTurntableExport3D(btn) {
  if (!compActive3D || compTurntableBusy3D) return;
  if (!compApplied3D) generateComposition3D({ skipPose: true });
  if (!compApplied3D) return;
  compTurntableBusy3D = true;
  const label = btn && btn.querySelector('span');
  const origLabel = label ? label.textContent : '';
  if (btn) btn.disabled = true;
  const isPng = compExport3D.fmt === 'png';
  const wantTransparent = isPng && compExport3D.transparent;
  const base = compTurntableBaseName3D();
  const prev = compApplied3D;
  const wait = (ms) => new Promise(r => setTimeout(r, ms));
  (async () => {
    let done = 0, scaled = false;
    const zipFiles = [];
    try {
      for (const v of COMP_TURNTABLE_VIEWS_3D) {
        if (label) label.textContent = 'Saving ' + (done + 1) + '/4…';
        compExportStatus3D('Rendering ' + v.label + '…');
        await wait(60); // let the label paint before the heavy render
        const ap = JSON.parse(JSON.stringify(prev));
        ap.mry = v.mry;
        compApplied3D = ap;
        if (!compPositionCamera3D(ap)) throw new Error('Could not frame the ' + v.label + ' view.');
        const r = compRenderToImageData3D(wantTransparent, 'model');
        scaled = scaled || r.scaled;
        const cv = document.createElement('canvas'); cv.width = r.w; cv.height = r.h;
        cv.getContext('2d').putImageData(r.imageData, 0, 0);
        const blob = await new Promise(res => cv.toBlob(res, isPng ? 'image/png' : 'image/jpeg', 0.95));
        if (!blob) throw new Error('Could not create the ' + v.label + ' image (too large for this device?).');
        zipFiles.push({
          name: (base ? base + ' ' + v.label : v.label.toLowerCase()) + (isPng ? '.png' : '.jpg'),
          data: new Uint8Array(await blob.arrayBuffer()),
        });
        done++;
      }
      if (label) label.textContent = 'Zipping…';
      compExportStatus3D('Zipping…');
      const zipBlob = compZipBlob3D(zipFiles);
      const za = document.createElement('a');
      za.href = URL.createObjectURL(zipBlob);
      za.download = (base ? base + ' turntable' : 'turntable') + '.zip';
      document.body.appendChild(za); za.click(); za.remove();
      setTimeout(() => URL.revokeObjectURL(za.href), 60000);
      compExportStatus3D('Saved turntable.zip (4 images)' + (base ? ' for "' + base + '"' : '') + ' — ' + (isPng ? 'PNG' + (wantTransparent ? ' (transparent)' : '') : 'JPG') + (scaled ? ' — scaled down to fit this device' : ''), 'ok');
      if (label) label.textContent = 'Saved';
    } catch (e) {
      console.error('Turntable export failed', e);
      compExportStatus3D('Turntable export failed after ' + done + '/4: ' + (e && e.message ? e.message : e), 'err');
      if (label) label.textContent = 'Failed';
    } finally {
      compApplied3D = prev;
      compPositionCamera3D(prev);
      requestRender3D(6);
      compTurntableBusy3D = false;
      setTimeout(() => { if (label) label.textContent = origLabel; if (btn) btn.disabled = false; }, 1600);
    }
  })();
}

// ── Presets (saved as separate .json files, like Height / Faces) ───────────
// Same GitHub settings (token / owner / repo / branch) as the Height + Faces presets; files live in
// presets/composition/<name>.json (override with localStorage 'ghCompFolder'). Saving needs a token;
// loading works without one on a public repo. A preset stores every option + its lock state, but not
// the pose itself (only the Randomise Pose yes/no).

function compGh3D() {
  if (typeof ghGetSettings !== 'function') return null;
  const s = ghGetSettings();
  s.folder = localStorage.getItem('ghCompFolder') || 'presets/composition';
  return s;
}
const compApiUrl3D = (s, path) =>
  `https://api.github.com/repos/${s.owner}/${s.repo}/contents/${path.split('/').map(encodeURIComponent).join('/')}`;
function compStatus3D(msg, kind) {
  const el = document.getElementById('cpPresetStatus'); if (!el) return;
  el.textContent = msg || '';
  el.style.color = kind === 'err' ? '#ff4d4d' : kind === 'ok' ? '#4cd964' : 'var(--muted)';
}
function compPresetData3D(name) {
  return {
    _type: 'composition', _name: name, version: 1,
    settings: JSON.parse(JSON.stringify(compState3D)),
    locks: JSON.parse(JSON.stringify(compLocks3D)),
    chars: compCharsToData3D(),
  };
}

async function refreshCompositionPresets3D(selectName) {
  const sel = document.getElementById('cpPresetList'); const s = compGh3D();
  if (!sel || !s) return;
  if (!s.owner || !s.repo) { sel.innerHTML = '<option value="">(enter GitHub settings)</option>'; return; }
  const keep = selectName || sel.value;
  sel.innerHTML = '<option value="">Loading…</option>';
  try {
    const resp = await fetch(`${compApiUrl3D(s, s.folder)}?ref=${encodeURIComponent(s.branch)}`, { headers: ghHeaders(s.token) });
    if (resp.status === 404) { sel.innerHTML = '<option value="">(no presets yet)</option>'; return; }
    if (!resp.ok) throw new Error(resp.statusText);
    const files = (await resp.json());
    const jf = (Array.isArray(files) ? files : []).filter(f => f.type === 'file' && /\.json$/i.test(f.name));
    if (!jf.length) { sel.innerHTML = '<option value="">(no presets yet)</option>'; return; }
    sel.innerHTML = '<option value="">— Choose preset —</option>' +
      jf.map(f => `<option value="${f.path}">${f.name.replace(/\.json$/i, '')}</option>`).join('');
    if (keep) sel.value = keep;
  } catch (err) {
    sel.innerHTML = '<option value="">(error loading — check settings)</option>';
    console.error(err);
  }
}

async function saveCompositionPreset3D() {
  const s = compGh3D();
  if (!s || !s.token || !s.owner || !s.repo) { compStatus3D('Enter your GitHub token, owner and repo first (Height / Faces tab → GitHub Presets).', 'err'); return; }
  let name = (document.getElementById('cpPresetName').value || '').trim().replace(/[\\/:*?"<>|]/g, '_');
  if (!name) { compStatus3D('Enter a preset name.', 'err'); return; }
  compClean3D();
  const path = `${s.folder}/${name}.json`;
  const btn = document.getElementById('cpSaveBtn');
  if (btn) { btn.disabled = true; const t = btn.querySelector('span'); if (t) t.textContent = 'Saving…'; }
  try {
    const url = compApiUrl3D(s, path);
    let sha;
    const g = await fetch(`${url}?ref=${encodeURIComponent(s.branch)}`, { headers: ghHeaders(s.token) });
    if (g.ok) {
      sha = (await g.json()).sha;
      if (!confirm(`A composition preset named "${name}" already exists. Overwrite it?`)) { compStatus3D('Save cancelled.'); return; }
    }
    const body = { message: `Save composition preset: ${name}`, content: ghUtf8ToB64(JSON.stringify(compPresetData3D(name), null, 2)), branch: s.branch };
    if (sha) body.sha = sha;
    const put = await fetch(url, { method: 'PUT', headers: ghHeaders(s.token), body: JSON.stringify(body) });
    if (!put.ok) { const ej = await put.json().catch(() => ({})); throw new Error(ej.message || put.statusText); }
    compStatus3D(`Saved "${name}" to ${s.folder}.`, 'ok');
    await refreshCompositionPresets3D(path);
  } catch (err) {
    compStatus3D('GitHub save failed: ' + err.message, 'err');
  } finally {
    if (btn) { btn.disabled = false; const t = btn.querySelector('span'); if (t) t.textContent = 'Save'; }
  }
}

// Copies a loaded preset into the draft settings + locks (ignoring anything unknown/invalid) and applies it.
function compApplyPreset3D(data) {
  const src = (data && data.settings) || data || {};
  const S = compState3D;
  ['h', 'b', 'rot', 'zoom', 'panX', 'panY', 'mrx', 'mry', 'mrz', 'gridLines', 'pad'].forEach(k => { if (isFinite(Number(src[k])) && src[k] !== '' && src[k] !== null) S[k] = Number(src[k]); });
  if (typeof src.fits === 'boolean') S.fits = src.fits;
  if (typeof src.aimMust === 'boolean') S.aimMust = src.aimMust;
  if (typeof src.randPose === 'boolean') S.randPose = src.randPose;
  ['gridShow', 'horizonShow', 'gridFloor', 'gridBack', 'gridSide'].forEach(k => { if (typeof src[k] === 'boolean') S[k] = src[k]; });
  if (Array.isArray(src.aim)) {
    const ok = id => COMP_AIM_PARTS_3D.some(p => p.id === id);
    S.aim = [ok(src.aim[0]) ? src.aim[0] : '', ok(src.aim[1]) ? src.aim[1] : ''];
  }
  if (data && data.locks) {
    Object.keys(compLocks3D).forEach(k => { if (typeof data.locks[k] === 'boolean') compLocks3D[k] = data.locks[k]; });
    // Older presets had one lock for pan (X+Y) and one for model rotation (X+Y+Z).
    if (typeof data.locks.pan === 'boolean') compLocks3D.panX = compLocks3D.panY = data.locks.pan;
    if (typeof data.locks.mrot === 'boolean') compLocks3D.mrx = compLocks3D.mry = compLocks3D.mrz = data.locks.mrot;
  }
  // Auto-saves also remember the main character's Height settings, the pose and the image options.
  if (data && data.body && typeof applyBodyState === 'function') {
    try {
      applyBodyState(data.body);
      if (typeof data.bodyName === 'string' && data.bodyName && typeof ghLoadedBodyPresetName === 'string') ghLoadedBodyPresetName = data.bodyName;
    } catch (e) { console.error(e); }
  }
  if (data && data.pose && typeof POSES3D !== 'undefined' && POSES3D[data.pose] && data.pose !== currentPose3D) {
    setPose3D(data.pose); compPoseChanged3D = true; compUpdatePoseLabel3D();
  }
  if (data && data.export) {
    if (data.export.fmt === 'png' || data.export.fmt === 'jpg') compExport3D.fmt = data.export.fmt;
    if (typeof data.export.transparent === 'boolean') compExport3D.transparent = data.export.transparent;
  }
  if (data && data.chars) compCharsFromData3D(data.chars); // presets saved before multi-character scenes leave the current characters alone
  // Applied as-is: a preset never randomises the pose on load (Randomise Pose only acts on Generate/Randomise).
  generateComposition3D({ skipPose: true });
}

async function loadCompositionPreset3D() {
  const s = compGh3D(); const sel = document.getElementById('cpPresetList');
  const path = sel && sel.value;
  if (!path) { compStatus3D('Choose a preset to load.', 'err'); return; }
  if (!s || !s.owner || !s.repo) { compStatus3D('Enter your GitHub owner and repo first.', 'err'); return; }
  try {
    const resp = await fetch(`${compApiUrl3D(s, path)}?ref=${encodeURIComponent(s.branch)}`, { headers: ghHeaders(s.token) });
    if (!resp.ok) throw new Error(resp.statusText);
    const data = JSON.parse(ghB64ToUtf8((await resp.json()).content));
    compApplyPreset3D(data);
    const nm = (sel.options[sel.selectedIndex] || {}).text || '';
    document.getElementById('cpPresetName').value = data._name || nm;
    compStatus3D(`Loaded "${data._name || nm}".`, 'ok');
  } catch (err) {
    compStatus3D('GitHub load failed: ' + err.message, 'err');
  }
}

// ── Auto-save on every image save + rename / delete presets ─────────────────
// Every image saved from the preview also writes a composition preset ("auto save N - <height sheet name>") into
// the presets folder: canvas + framing settings, the extra characters, the pose, the main character's Height
// settings, and the grid / horizon choices used for the image. Loading it brings that exact scene back.
// A fingerprint of everything that affects the image is stored inside the file, so saving the same thing again
// (same settings, pose and character) never creates a duplicate.
const COMP_FP_CACHE_KEY_3D = 'compAutoFpCache';
let compAutoBusy3D = false;

function compAutoStatus3D(msg, kind) {
  const el = document.getElementById('cpAutoStatus'); if (!el) return;
  el.textContent = msg || '';
  el.style.color = kind === 'err' ? '#ff4d4d' : kind === 'ok' ? '#4cd964' : 'var(--muted)';
}
function compStable3D(v) { // JSON with sorted keys, so equal data always gives equal text
  if (Array.isArray(v)) return '[' + v.map(compStable3D).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + compStable3D(v[k])).join(',') + '}';
  return JSON.stringify(v === undefined ? null : v);
}
function compHash3D(str) { // cyrb53
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0, ch; i < str.length; i++) { ch = str.charCodeAt(i); h1 = Math.imul(h1 ^ ch, 2654435761); h2 = Math.imul(h2 ^ ch, 1597334677); }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16) + '-' + str.length.toString(16);
}
const compCleanName3D = (n) => String(n || '').trim().replace(/\.json$/i, '').replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ');
function compFpCacheLoad3D() { try { return JSON.parse(localStorage.getItem(COMP_FP_CACHE_KEY_3D) || '{}') || {}; } catch (e) { return {}; } }
function compFpCacheSave3D(c) {
  try {
    const keys = Object.keys(c); if (keys.length > 600) keys.slice(0, keys.length - 600).forEach(k => delete c[k]);
    localStorage.setItem(COMP_FP_CACHE_KEY_3D, JSON.stringify(c));
  } catch (e) { /* storage full / blocked: just refetch next time */ }
}

// Everything that decides what the saved image looks like (+ what is needed to get back to it).
function compAutoPayload3D(o) {
  const ap = compApplied3D || compState3D;
  const settings = JSON.parse(JSON.stringify(ap));
  settings.gridShow = !!(o && o.grid); settings.horizonShow = !!(o && o.horizon); // what the saved image actually had
  const body = (typeof collectBodyState === 'function') ? collectBodyState() : null;
  const bodyName = (typeof ghLoadedBodyPresetName === 'string') ? ghLoadedBodyPresetName : '';
  const exp = { fmt: compExport3D.fmt, transparent: !!compExport3D.transparent };
  const chars = compCharsToData3D();
  const pose = (typeof currentPose3D === 'string') ? currentPose3D : '';
  const keySettings = Object.assign({}, settings); delete keySettings.randPose; // doesn't change the image
  const fp = compHash3D(compStable3D({ settings: keySettings, chars, pose, body, exp }));
  return { fp, settings, chars, pose, body, bodyName, exp };
}

async function compFileFp3D(s, f) {
  try {
    const r = await ghFetch(ghReadUrl(s, f.path), { headers: ghHeaders(s.token) });
    if (!r.ok) return '';
    const d = JSON.parse(ghB64ToUtf8((await r.json()).content));
    return (d && d._fingerprint) || '';
  } catch (e) { return ''; }
}

async function compAutoSave3D(o) {
  if (compAutoBusy3D) return;
  compAutoBusy3D = true;
  try {
    const s = compGh3D();
    if (!s || !s.token || !s.owner || !s.repo) { compAutoStatus3D('Auto-save skipped: add your GitHub token (Height / Faces tab → GitHub Presets) to keep a preset of each saved image.'); return; }
    const p = compAutoPayload3D(o); // snapshot now, before anything async
    compAutoStatus3D('Checking auto-saves…');
    const lr = await ghFetch(ghReadUrl(s, s.folder), { headers: ghHeaders(s.token) });
    let files = [];
    if (lr.status !== 404) {
      if (!lr.ok) throw new Error(lr.statusText || ('HTTP ' + lr.status));
      files = (await lr.json()); files = (Array.isArray(files) ? files : []).filter(f => f.type === 'file' && /\.json$/i.test(f.name));
    }
    const cache = compFpCacheLoad3D(); let dirty = false, dup = null, maxN = 0;
    for (const f of files) {
      const m = /^auto save (\d+)/i.exec(f.name); if (m) maxN = Math.max(maxN, parseInt(m[1], 10));
      if (dup) continue;
      let fp = cache[f.sha];
      if (fp === undefined) { fp = await compFileFp3D(s, f); cache[f.sha] = fp; dirty = true; } // each file is read once, ever
      if (fp && fp === p.fp) dup = f;
    }
    if (dirty) compFpCacheSave3D(cache);
    if (dup) { compAutoStatus3D(`Already saved as "${dup.name.replace(/\.json$/i, '')}", so no new auto-save was made.`, 'ok'); return; }

    const lower = new Set(files.map(f => f.name.toLowerCase()));
    const tag = compCleanName3D(p.bodyName);
    let n = maxN + 1, name;
    do { name = 'auto save ' + n + (tag ? ' - ' + tag : ''); n++; } while (lower.has((name + '.json').toLowerCase()));
    const data = {
      _type: 'composition', _name: name, _auto: true, _fingerprint: p.fp, _savedAt: new Date().toISOString(), version: 2,
      settings: p.settings, locks: JSON.parse(JSON.stringify(compLocks3D)), chars: p.chars,
      pose: p.pose, body: p.body, bodyName: p.bodyName, export: p.exp,
    };
    const path = `${s.folder}/${name}.json`;
    const put = await ghFetch(compApiUrl3D(s, path), { method: 'PUT', headers: ghHeaders(s.token),
      body: JSON.stringify({ message: `Auto-save composition: ${name}`, content: ghUtf8ToB64(JSON.stringify(data, null, 2)), branch: s.branch }) });
    if (!put.ok) { const ej = await put.json().catch(() => ({})); throw new Error(ej.message || put.statusText); }
    try { const pj = await put.json(); if (pj && pj.content && pj.content.sha) { cache[pj.content.sha] = p.fp; compFpCacheSave3D(cache); } } catch (e) { /* cache only */ }
    compAutoStatus3D(`Auto-saved as "${name}".`, 'ok');
    refreshCompositionPresets3D(path);
  } catch (e) {
    console.error('Auto-save failed', e);
    compAutoStatus3D('Auto-save failed: ' + (e && e.message ? e.message : e), 'err');
  } finally {
    compAutoBusy3D = false;
  }
}

// ── Rename / delete the preset chosen in the list ───────────────────────────
function compSelectedPreset3D() {
  const sel = document.getElementById('cpPresetList');
  const path = sel && sel.value;
  if (!path) { compStatus3D('Choose a preset first.', 'err'); return null; }
  const s = compGh3D();
  if (!s || !s.token || !s.owner || !s.repo) { compStatus3D('Enter your GitHub token, owner and repo first (Height / Faces tab → GitHub Presets).', 'err'); return null; }
  const opt = sel.options[sel.selectedIndex];
  return { s, path, label: opt ? opt.text : path.split('/').pop().replace(/\.json$/i, '') };
}
async function compGetFile3D(s, path) {
  const r = await ghFetch(ghReadUrl(s, path), { headers: ghHeaders(s.token) });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(r.statusText || ('HTTP ' + r.status));
  return r.json();
}
async function compDeleteFile3D(s, path, sha, message) {
  const r = await ghFetch(compApiUrl3D(s, path), { method: 'DELETE', headers: ghHeaders(s.token), body: JSON.stringify({ message, sha, branch: s.branch }) });
  if (!r.ok) { const ej = await r.json().catch(() => ({})); throw new Error(ej.message || r.statusText); }
}

async function compDeletePreset3D() {
  const t = compSelectedPreset3D(); if (!t) return;
  if (!confirm(`Delete the composition preset "${t.label}" from GitHub?\n\n(It stays in your repo's git history.)`)) return;
  try {
    const f = await compGetFile3D(t.s, t.path);
    if (!f) throw new Error('That preset no longer exists.');
    await compDeleteFile3D(t.s, t.path, f.sha, `Delete composition preset: ${t.label}`);
    compStatus3D(`Deleted "${t.label}".`, 'ok');
    const nm = document.getElementById('cpPresetName'); if (nm && nm.value === t.label) nm.value = '';
    await refreshCompositionPresets3D('');
  } catch (e) { compStatus3D('Delete failed: ' + e.message, 'err'); }
}

async function compRenamePreset3D() {
  const t = compSelectedPreset3D(); if (!t) return;
  const input = prompt('New name for this preset:', t.label);
  if (input === null) return;
  const nn = compCleanName3D(input);
  if (!nn) { compStatus3D('Enter a name.', 'err'); return; }
  if (nn === t.label) return;
  try {
    const lr = await ghFetch(ghReadUrl(t.s, t.s.folder), { headers: ghHeaders(t.s.token) });
    const files = lr.ok ? await lr.json() : [];
    if ((Array.isArray(files) ? files : []).some(f => f.name.toLowerCase() === (nn + '.json').toLowerCase() && f.path !== t.path)) {
      compStatus3D(`A preset named "${nn}" already exists.`, 'err'); return;
    }
    const old = await compGetFile3D(t.s, t.path);
    if (!old) throw new Error('That preset no longer exists.');
    const data = JSON.parse(ghB64ToUtf8(old.content));
    data._name = nn;
    const newPath = `${t.s.folder}/${nn}.json`;
    const put = await ghFetch(compApiUrl3D(t.s, newPath), { method: 'PUT', headers: ghHeaders(t.s.token),
      body: JSON.stringify({ message: `Rename composition preset: ${t.label} → ${nn}`, content: ghUtf8ToB64(JSON.stringify(data, null, 2)), branch: t.s.branch }) });
    if (!put.ok) { const ej = await put.json().catch(() => ({})); throw new Error(ej.message || put.statusText); }
    try { await compDeleteFile3D(t.s, t.path, old.sha, `Rename composition preset: remove old "${t.label}"`); }
    catch (e) { compStatus3D(`Copied to "${nn}" but could not remove the old one: ${e.message}`, 'err'); await refreshCompositionPresets3D(newPath); return; }
    const nmEl = document.getElementById('cpPresetName'); if (nmEl) nmEl.value = nn;
    compStatus3D(`Renamed to "${nn}".`, 'ok');
    await refreshCompositionPresets3D(newPath);
  } catch (e) { compStatus3D('Rename failed: ' + e.message, 'err'); }
}

// ── Open / close ────────────────────────────────────────────────────────────

function openCompositionPanel3D() {
  if (compActive3D) return;
  if (!sceneInited3D || !(meshRecords3D || []).length) return;
  compBuildUI3D();
  compEnsureCharsRoot3D(); compRefreshMatchPoseChars3D(); compCharsRender3D(); compRefreshCharPresets3D();
  // Nothing from the normal editor may stay selected / open while the camera is driven by the composition.
  if (typeof deselectJoint3D === 'function') deselectJoint3D();
  ['closeFacesPopup3D', 'closeJointSettingsPopup3D', 'closeLevelPopup3D', 'closeCopyPopup3D', 'closePosePopup3D'].forEach(fn => { if (typeof window[fn] === 'function') window[fn](); });
  if (typeof resetFacesSelection3D === 'function') resetFacesSelection3D();
  const qo = document.getElementById('jeQoMenu'); if (qo) qo.classList.remove('open');

  compSaved3D = { pos: camera3D.position.clone(), target: controls3D.target.clone(), enabled: controls3D.enabled };
  controls3D.enabled = false;
  compActive3D = true; compPoseChanged3D = false; compCollapsed3D = false;
  document.body.classList.add('je-comp-active');
  ['jeCompFrame', 'jeCompBlocker', 'jeCompSheet'].forEach(id => { const el = document.getElementById(id); if (el) el.style.display = ''; });
  document.getElementById('jeCompSheet').classList.remove('collapsed');
  compSyncUI3D();
  compStatus3D('');
  refreshCompositionPresets3D();
  // Show the default canvas right away, framed with the current (default) settings.
  compClean3D();
  compApplied3D = JSON.parse(JSON.stringify(compState3D));
  compPositionCamera3D(compApplied3D);
  requestRender3D(8);
}

function closeCompositionPanel3D() {
  if (!compActive3D) return;
  compActive3D = false;
  if (compCharsRoot3D) compCharsRoot3D.visible = false; // extra characters only exist inside Composition
  document.body.classList.remove('je-comp-active');
  ['jeCompFrame', 'jeCompBlocker', 'jeCompSheet'].forEach(id => { const el = document.getElementById(id); if (el) el.style.display = 'none'; });
  const cont = document.getElementById('preview3D');
  if (compGridGroup3D) compGridGroup3D.visible = false;
  compHorizonPopOpen3D = false;
  ['cpHorizonTag', 'cpHorizonPop'].forEach(id => { const el = document.getElementById(id); if (el) el.style.display = 'none'; });
  if (renderer3D) {
    renderer3D.setScissorTest(false);
    const cv = renderer3D.domElement; cv.style.position = ''; cv.style.left = ''; cv.style.top = '';
  }

  // Normal editor camera is back in charge.
  camera3D.aspect = cont.clientWidth / Math.max(1, cont.clientHeight);
  camera3D.updateProjectionMatrix();
  controls3D.enabled = compSaved3D ? compSaved3D.enabled : true;
  if (compPoseChanged3D) {
    // The random pose stays. Refresh the editor's pose UI exactly like a normal pose switch does…
    if (typeof refreshHandWristButtons === 'function') refreshHandWristButtons();
    jointEditorCopyLog3D = [];
    updateCopyBadge3D();
    populateCopyPoseSelect3D();
    updatePoseNameLabel3D();
    // …and re-frame the camera for the new silhouette (the old camera spot may not suit it).
    groundBody3D(true);
    if (jointEditorCameraView3D !== 'free') setJointEditorCameraView3D(jointEditorCameraView3D);
  } else if (compSaved3D) {
    camera3D.position.copy(compSaved3D.pos);
    controls3D.target.copy(compSaved3D.target);
  }
  controls3D.update();
  compSaved3D = null; compApplied3D = null;
  resizeBody3D();
  requestRender3D(8);
}
