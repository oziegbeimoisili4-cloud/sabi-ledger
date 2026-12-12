// sabi-ledger — an original battle.training Armor controller (Season 3 aware).
//
// Idea: win the centre fight with accurate, focused heavy fire, bank a flank
// with the fast hull, and never waste a shot.
//   Draft (12 pts): MBT + MBT + missile carrier.
//   - Heavy hulls are the damage dealers. Light guns do almost nothing
//     against MBT frontal armour, so the draft spends every point on guns
//     that hurt tanks: two MBTs contest the point, and the missile carrier
//     locks targets from standoff range behind them. (The logic also handles
//     scout/APC/artillery/engineer/drone hulls if the draft ever changes:
//     they spot, capture, shell, smoke/mine and kill soft targets.)
//   - The centre objective (weight 3-4, opens at 25 s in Season 3) is the
//     main effort: the MBTs pre-position inside it before it opens so it is
//     contested from the first scoring tick, and the squad stays concentrated
//     there rather than splitting for the lighter flank objectives.
//   - Direct-fire heavies halt before firing (Season 3 move dispersion makes
//     firing on the move wasteful), keep their hull facing the threat for
//     frontal armour, lead targets by shell flight time, check line of
//     sight (ruins, buildings/heights, forest) and friendly-fire lanes, and
//     focus one squad target: the most threatening / weakest reachable enemy.
//   - Movement uses BFS distance fields precomputed in hello() over tiles
//     the rules say a hull can enter (h.rules.terrainSpeed[class] > 0), so
//     buildings (terrain class 8), water, rock and ruins are routed around.
//   - No move orders are sent during startup (they are refused), incoming
//     artillery is dodged, empty missile/artillery/MBT magazines resupply at
//     spawn when the fight allows, and badly hurt hulls fall back if a
//     teammate still contests the point.
// No network, no clock, no randomness: pure logic over the observation.

const FP = 65536;
const TURN = 4096;

let R = null;           // rules
let MAP = null;         // map
let SIDE = 0;
let SPAWN = [0, 0];     // own spawn, fixed-point
let ESPAWN = [0, 0];    // enemy spawn, fixed-point
let FIELDS = [];        // BFS distance field per objective index
let HOME_FIELD = null;  // BFS distance field back to own spawn
let CENTRE = 0;         // index of centre (heaviest / map-centre) objective
let OWN_FLANK = -1;     // flank objective nearer own spawn
let FAR_FLANK = -1;
let SLOTS = [];         // per objective: formation slot points (fixed-point)
let MEMORY = new Map(); // enemy id -> last seen contact + tick
let USTATE = new Map(); // unit id -> {stuck, backoffUntil, backoffSteer, smokeAt, mineAt}
let LOCK_ID = 0;        // sticky missile lock target id

function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
function dist(ax, ay, bx, by) { const dx = bx - ax, dy = by - ay; return Math.sqrt(dx * dx + dy * dy); }
function angleTo(ax, ay, bx, by) {
  return Math.round(Math.atan2(by - ay, bx - ax) / (2 * Math.PI) * TURN) & (TURN - 1);
}
function angDiff(a, b) { const d = (b - a) & (TURN - 1); return d > TURN / 2 ? d - TURN : d; }
function tileOf(v) { return Math.floor(v / FP); }
function heightAtPt(x, y) {
  const tx = clamp(tileOf(x), 0, MAP.width - 1), ty = clamp(tileOf(y), 0, MAP.height - 1);
  return MAP.heights[ty * MAP.width + tx] || 0;
}
function terrainAtPt(x, y) {
  const tx = tileOf(x), ty = tileOf(y);
  if (tx < 0 || ty < 0 || tx >= MAP.width || ty >= MAP.height) return 4;
  return MAP.terrain[ty * MAP.width + tx];
}
function passableTile(tx, ty) {
  if (!MAP || tx < 0 || ty < 0 || tx >= MAP.width || ty >= MAP.height) return false;
  return (R.terrainSpeed[MAP.terrain[ty * MAP.width + tx]] ?? 0) > 0;
}

// Breadth-first distance field (in tiles) from a goal point, 4-connected so
// hulls never cut corners between two blocking tiles.
function bfsField(gx, gy) {
  const W = MAP.width, H = MAP.height;
  const field = new Int32Array(W * H).fill(-1);
  const queue = new Int32Array(W * H);
  let head = 0, tail = 0;
  const sx = clamp(tileOf(gx), 0, W - 1), sy = clamp(tileOf(gy), 0, H - 1);
  const seeds = [[sx, sy], [sx + 1, sy], [sx - 1, sy], [sx, sy + 1], [sx, sy - 1]];
  for (const [x, y] of seeds) {
    if (x < 0 || y < 0 || x >= W || y >= H) continue;
    if (!passableTile(x, y) && !(x === sx && y === sy)) continue;
    const i = y * W + x;
    if (field[i] === -1) { field[i] = 0; queue[tail++] = i; }
  }
  while (head < tail) {
    const i = queue[head++];
    const x = i % W, y = (i / W) | 0, d = field[i] + 1;
    if (x > 0 && field[i - 1] === -1 && passableTile(x - 1, y)) { field[i - 1] = d; queue[tail++] = i - 1; }
    if (x < W - 1 && field[i + 1] === -1 && passableTile(x + 1, y)) { field[i + 1] = d; queue[tail++] = i + 1; }
    if (y > 0 && field[i - W] === -1 && passableTile(x, y - 1)) { field[i - W] = d; queue[tail++] = i - W; }
    if (y < H - 1 && field[i + W] === -1 && passableTile(x, y + 1)) { field[i + W] = d; queue[tail++] = i + W; }
  }
  return field;
}

function fieldAt(field, x, y) {
  if (!field) return -1;
  const tx = clamp(tileOf(x), 0, MAP.width - 1), ty = clamp(tileOf(y), 0, MAP.height - 1);
  return field[ty * MAP.width + tx];
}

// One descending step (tile coords) on a distance field from tile (tx,ty).
function descendTile(field, tx, ty) {
  const W = MAP.width, H = MAP.height;
  const here = field[ty * W + tx];
  if (here <= 0) return null;
  let best = null, bestD = here;
  const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
  for (const [dx, dy] of dirs) {
    const nx = tx + dx, ny = ty + dy;
    if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
    if (!passableTile(nx, ny)) continue;
    if (dx !== 0 && dy !== 0 && (!passableTile(tx + dx, ty) || !passableTile(tx, ty + dy))) continue;
    const d = field[ny * W + nx];
    // Diagonal steps cover more ground: prefer them slightly at equal depth.
    const score = d - ((dx !== 0 && dy !== 0) ? 0.4 : 0);
    if (d !== -1 && score < bestD) { bestD = score; best = [nx, ny]; }
  }
  return best;
}

// Is the straight segment (x,y)->(gx,gy) over passable tiles throughout?
function segmentPassable(x, y, gx, gy) {
  const d = dist(x, y, gx, gy);
  const steps = Math.max(1, Math.ceil(d / (FP * 0.45)));
  for (let i = 1; i < steps; i++) {
    const t = i / steps;
    if (!passableTile(tileOf(x + (gx - x) * t), tileOf(y + (gy - y) * t))) return false;
  }
  return passableTile(tileOf(gx), tileOf(gy));
}

// Waypoint toward goal point (gx,gy) using the goal's BFS field, with
// lookahead along the descending path for smooth driving.
function waypointTo(field, u, gx, gy) {
  const dGoal = dist(u.x, u.y, gx, gy);
  if (dGoal < FP * 0.7) return null; // arrived
  if (!field || dGoal < FP * 5) {
    if (segmentPassable(u.x, u.y, gx, gy)) return [gx, gy];
    if (!field) return [gx, gy];
  }
  let tx = clamp(tileOf(u.x), 0, MAP.width - 1), ty = clamp(tileOf(u.y), 0, MAP.height - 1);
  const path = [];
  for (let i = 0; i < 8; i++) {
    const nxt = descendTile(field, tx, ty);
    if (!nxt) break;
    path.push([nxt[0] * FP + FP / 2, nxt[1] * FP + FP / 2]);
    tx = nxt[0]; ty = nxt[1];
    if (field[ty * MAP.width + tx] <= 0) break;
  }
  if (!path.length) return segmentPassable(u.x, u.y, gx, gy) ? [gx, gy] : null;
  // Farthest path point we can drive to in a straight passable line.
  for (let i = path.length - 1; i >= 1; i--) {
    if (segmentPassable(u.x, u.y, path[i][0], path[i][1])) return path[i];
  }
  return path[0];
}

// Steer/throttle driving unit u toward a fixed-point waypoint.
// Returns true if a move order was written.
function driveTo(order, u, wx, wy, speedFrac) {
  const spec = R.units[u.kind];
  const want = angleTo(u.x, u.y, wx, wy);
  const d = angDiff(u.heading, want);
  const ad = Math.abs(d);
  order.steer = clamp(Math.round(d / Math.max(1, spec.turnRate) * FP), -FP, FP);
  if (ad > 1150 && !spec.air) {
    order.throttle = 0; // turn in place rather than carving a wide arc
  } else {
    const align = 1 - Math.min(1, ad / 900);
    order.throttle = Math.round(FP * speedFrac * (0.3 + 0.7 * align));
  }
  return true;
}

// Face a point with the hull (armour) without moving. Steering spoils a
// shot fired the same tick, so callers skip this when about to fire.
function faceHull(order, u, tx, ty) {
  const spec = R.units[u.kind];
  const d = angDiff(u.heading, angleTo(u.x, u.y, tx, ty));
  if (Math.abs(d) < 24) { order.steer = 0; order.throttle = 0; return; }
  order.steer = clamp(Math.round(d / Math.max(1, spec.turnRate) * FP), -FP, FP);
  order.throttle = 0;
}

// Direct-fire line of sight: ruins block, ground/buildings above the shell
// line block, and four forest tiles stop a shell.
function shotClear(u, tx, ty) {
  const spec = R.units[u.kind];
  const d = dist(u.x, u.y, tx, ty);
  const steps = Math.max(1, Math.ceil(d / (FP * 0.6)));
  const h0 = heightAtPt(u.x, u.y) + (spec.eyeHeight || 5);
  const h1 = heightAtPt(tx, ty) + 3;
  let forest = 0, lastTile = -1;
  for (let i = 1; i < steps; i++) {
    const t = i / steps;
    const px = u.x + (tx - u.x) * t, py = u.y + (ty - u.y) * t;
    const tile = clamp(tileOf(py), 0, MAP.height - 1) * MAP.width + clamp(tileOf(px), 0, MAP.width - 1);
    if (heightAtPt(px, py) > h0 + (h1 - h0) * t + 2) return false;
    if (tile !== lastTile) {
      lastTile = tile;
      const terr = MAP.terrain[tile];
      if (terr === 6) return false; // ruin
      if (terr === 1 && ++forest >= 4) return false;
    }
  }
  return true;
}

// Friendly hull in the firing lane (Season 3 friendly fire)?
function laneBlocked(u, tx, ty, friends) {
  if (!R.friendlyFire) return false;
  const dx = tx - u.x, dy = ty - u.y;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return false;
  for (const f of friends) {
    if (!f.alive || f.id === u.id) continue;
    if (R.units[f.kind] && R.units[f.kind].air) continue;
    const t = ((f.x - u.x) * dx + (f.y - u.y) * dy) / len2;
    if (t < 0.06 || t > 0.94) continue;
    const px = u.x + dx * t, py = u.y + dy * t;
    if (dist(f.x, f.y, px, py) < FP * 0.95) return true;
  }
  return false;
}

const THREAT = { missile: 56, artillery: 52, mbt: 46, engineer: 34, apc: 30, scout: 28, drone: 18 };
const HEAVY = { mbt: 1, missile: 1, artillery: 1 };

globalThis.controller = {
  draft(h) {
    const d = h && h.draft;
    if (!d) return undefined;
    const pick = ["mbt", "mbt", "missile"];
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    const legal = pick.length >= (d.min ?? 3) && pick.length <= (d.max ?? 5)
      && cost <= d.budget && pick.every(k => d.roster.includes(k));
    return legal ? pick : undefined;
  },

  hello(h) {
    R = h.rules; MAP = h.map; SIDE = h.side;
    MEMORY = new Map(); USTATE = new Map(); LOCK_ID = 0;
    const spawns = MAP.spawns || [[MAP.width >> 2, MAP.height >> 1], [MAP.width * 3 >> 2, MAP.height >> 1]];
    const sp = spawns[SIDE], ep = spawns[1 - SIDE];
    SPAWN = [sp[0] * FP + FP / 2, sp[1] * FP + FP / 2];
    ESPAWN = [ep[0] * FP + FP / 2, ep[1] * FP + FP / 2];
    const objs = h.objectives || [];
    FIELDS = objs.map(o => bfsField(o.x, o.y));
    HOME_FIELD = bfsField(SPAWN[0], SPAWN[1]);
    // Centre = heaviest objective (ties: nearest map centre).
    CENTRE = 0;
    let bestScore = -Infinity;
    objs.forEach((o, i) => {
      const dc = dist(o.x, o.y, MAP.width * FP / 2, MAP.height * FP / 2) / FP;
      const s = o.weight * 100 - dc;
      if (s > bestScore) { bestScore = s; CENTRE = i; }
    });
    const flanks = objs.map((o, i) => i).filter(i => i !== CENTRE)
      .sort((a, b) => dist(SPAWN[0], SPAWN[1], objs[a].x, objs[a].y)
                    - dist(SPAWN[0], SPAWN[1], objs[b].x, objs[b].y));
    OWN_FLANK = flanks.length ? flanks[0] : -1;
    FAR_FLANK = flanks.length > 1 ? flanks[1] : -1;
    // Formation slots inside each objective, biased to our approach side so
    // hulls spread out instead of colliding on the exact centre point.
    SLOTS = objs.map(o => {
      const r = Math.max(FP * 1.6, (o.radius || FP * 5) - FP * 1.8);
      let ux = SPAWN[0] - o.x, uy = SPAWN[1] - o.y;
      const ul = Math.sqrt(ux * ux + uy * uy) || 1; ux /= ul; uy /= ul;
      const px = -uy, py = ux;
      const offs = [
        [ux * 0.45, uy * 0.45],
        [ux * 0.45 + px * 0.75, uy * 0.45 + py * 0.75],
        [ux * 0.45 - px * 0.75, uy * 0.45 - py * 0.75],
        [-ux * 0.35 + px * 0.55, -uy * 0.35 + py * 0.55],
        [-ux * 0.35 - px * 0.55, -uy * 0.35 - py * 0.55],
        [px * 0.9, py * 0.9],
      ];
      return offs.map(([ox, oy]) => [Math.round(o.x + ox * r), Math.round(o.y + oy * r)]);
    });
  },

  tick(o) {
    const orders = [];
    if (!R || !MAP) return { units: orders };
    const friends = o.units.filter(u => u.alive);
    const contacts = o.contacts || [];
    const objectives = o.objectives || [];
    const opensAt = (R.objectives && R.objectives.centreOpensAt) || 0;
    const scoreDiff = o.score ? o.score[SIDE] - o.score[1 - SIDE] : 0;

    for (const c of contacts) MEMORY.set(c.id, { ...c, seen: o.tick });
    for (const [id, m] of MEMORY) if (o.tick - m.seen > 300) MEMORY.delete(id);

    const centre = objectives[CENTRE] || null;
    const ownFlank = OWN_FLANK >= 0 ? objectives[OWN_FLANK] : null;
    const farFlank = FAR_FLANK >= 0 ? objectives[FAR_FLANK] : null;
    const centreHeldByUs = centre && centre.owner === SIDE && centre.state === "held";
    const centreHeldByEnemy = centre && centre.owner === (1 - SIDE) && centre.state === "held";
    const enemyNearCentre = centre && contacts.some(c =>
      dist(c.x, c.y, centre.x, centre.y) < FP * 34);
    const rememberedNearCentre = centre && [...MEMORY.values()].some(m =>
      o.tick - m.seen < 200 && dist(m.x, m.y, centre.x, centre.y) < FP * 30);

    // Squad centroid (ground) for focus scoring.
    let cx = 0, cy = 0, cn = 0;
    for (const u of friends) { if (!R.units[u.kind].air) { cx += u.x; cy += u.y; cn++; } }
    if (cn) { cx /= cn; cy /= cn; } else if (centre) { cx = centre.x; cy = centre.y; }

    // Can this unit's gun actually hurt that target kind?
    const canHurt = (u, c) => {
      const spec = R.units[u.kind], ts = R.units[c.kind];
      if (!spec || !ts) return false;
      if (ts.air && !(spec.gun && spec.gun.antiAir) && !(spec.secondary && spec.secondary.antiAir)) return false;
      return true;
    };
    const effDamage = (u, c) => {
      const spec = R.units[u.kind], ts = R.units[c.kind];
      const gun = (ts.air && spec.secondary && spec.secondary.antiAir && !(spec.gun && spec.gun.antiAir))
        ? spec.secondary : spec.gun;
      if (!gun || gun.mode === "none") return 0;
      let dmg = gun.damage - (ts.armor ? ts.armor[1] : 0);
      if (ts.damageTaken) dmg = gun.damage * ts.damageTaken / FP - (ts.armor ? ts.armor[1] : 0);
      return Math.max(1, dmg);
    };

    // Squad focus target: threatening, weak, near the squad, on the point.
    let focus = null, focusScore = -Infinity;
    for (const c of contacts) {
      const dTiles = dist(cx, cy, c.x, c.y) / FP;
      let s = (THREAT[c.kind] ?? 20)
        + (1 - (c.hpFrac ?? FP) / FP) * 55
        - dTiles * 0.55;
      if (centre && dist(c.x, c.y, centre.x, centre.y) <= centre.radius) s += 14;
      if (c.kind === "drone") s -= 26; // spotters matter, but hulls first
      if (s > focusScore) { focusScore = s; focus = c; }
    }

    // ---- role assignment -------------------------------------------------
    // Fast capture hull banks the home flank early; everyone else centre.
    // Once centre is ours and quiet, spare hulls take flanks.
    const byKind = k => friends.filter(u => u.kind === k);
    const heavies = friends.filter(u => HEAVY[u.kind]);
    const fast = friends.filter(u => u.kind === "apc" || u.kind === "scout");
    let flankRunner = null;
    if (ownFlank && fast.length && !(ownFlank.owner === SIDE && ownFlank.state === "held")) {
      // APC (double capture) preferred, else a scout — but keep one scout
      // spotting for the heavies when we have two.
      flankRunner = byKind("apc")[0] || (byKind("scout").length > 1 ? byKind("scout")[1] : byKind("scout")[0]) || null;
      if (o.tick > opensAt + 500 && centreHeldByEnemy) flankRunner = null; // all hands contest
    }
    const centreQuiet = centreHeldByUs && !enemyNearCentre && !rememberedNearCentre && o.tick > opensAt + 120;
    // Slot index per unit: order within its assignment group.
    const slotIdx = new Map();
    {
      let i = 0;
      const ordered = [...heavies, ...friends.filter(u => !HEAVY[u.kind])];
      for (const u of ordered) slotIdx.set(u.id, i++);
    }

    for (const u of o.units) {
      if (!u.alive) continue;
      const spec = R.units[u.kind];
      if (!spec) continue;
      const order = { id: u.id };
      const hpFrac = u.maxHp ? u.hp / u.maxHp : 1;
      let st = USTATE.get(u.id);
      if (!st) { st = { stuck: 0, backoffUntil: -1, backoffSteer: FP, smokeAt: -999, mineAt: -999 }; USTATE.set(u.id, st); }

      // Nearest threat that can hurt us / nearest contact.
      let near = null, nearD = Infinity;
      for (const c of contacts) {
        const d = dist(u.x, u.y, c.x, c.y);
        if (d < nearD) { nearD = d; near = c; }
      }
      // This unit's target: squad focus if usable, else best own option.
      let target = null, targetScore = -Infinity;
      for (const c of contacts) {
        if (!canHurt(u, c)) continue;
        const d = dist(u.x, u.y, c.x, c.y);
        const gun = spec.gun || {};
        let s = (THREAT[c.kind] ?? 20) + (1 - (c.hpFrac ?? FP) / FP) * 55 - d / FP * 0.8;
        if (focus && c.id === focus.id) s += 22;
        if (d <= (gun.maxRange || 0)) s += 12;
        if (effDamage(u, c) <= 2 && (c.hpFrac ?? FP) > FP * 0.35) s -= 45; // plinking armour
        if (c.kind === "drone" && gun.antiAir) s += 18;
        if (s > targetScore) { targetScore = s; target = c; }
      }
      const targetD = target ? dist(u.x, u.y, target.x, target.y) : Infinity;
      const gun = spec.gun || {};
      const inRange = target && targetD <= (gun.maxRange || 0) && targetD >= (gun.minRange || 0);
      const targetLOS = target && gun.mode === "direct" ? shotClear(u, target.x, target.y) : !!target;

      // ---- decide a movement goal ---------------------------------------
      let goal = null;        // fixed-point point to drive to
      let goalField = null;   // BFS field for that goal's objective
      let hold = false;       // stay put (brake, no steer unless facing)
      let speedFrac = 1;
      const slot = (objIdx) => {
        const slots = SLOTS[objIdx] || [];
        return slots.length ? slots[(slotIdx.get(u.id) || 0) % slots.length] : null;
      };
      const goObjective = (objIdx) => {
        const ob = objectives[objIdx];
        if (!ob) { hold = true; return; }
        goal = slot(objIdx) || [ob.x, ob.y];
        goalField = FIELDS[objIdx];
        if (dist(u.x, u.y, goal[0], goal[1]) < FP * 1.1) { goal = null; hold = true; }
      };

      // Dodge incoming artillery first.
      let dodging = false;
      for (const inc of o.incoming || []) {
        if (dist(u.x, u.y, inc.x, inc.y) < FP * 3.4 && inc.ticks < 30) {
          const away = angleTo(inc.x, inc.y, u.x, u.y) + (u.id % 2 ? 700 : -700);
          const rad = away / TURN * 2 * Math.PI;
          goal = [clamp(Math.round(u.x + Math.cos(rad) * FP * 5), FP, MAP.width * FP - FP),
                  clamp(Math.round(u.y + Math.sin(rad) * FP * 5), FP, MAP.height * FP - FP)];
          goalField = null;
          dodging = true;
          break;
        }
      }

      const contesting = centre && dist(u.x, u.y, centre.x, centre.y) <= centre.radius;
      const quietHere = !near || nearD > FP * 30;
      // An empty missile/artillery carrier is dead weight: send it home to
      // resupply even mid-fight (the trip doubles as fleeing). An empty MBT
      // still contests by presence, so it only leaves if not on the point.
      // Low-but-nonzero magazines wait for a quiet moment. Late game, stay.
      const needsResupply = o.tick < 3700 && (
        ((u.kind === "missile" || u.kind === "artillery") && u.ammo === 0)
        || (u.kind === "mbt" && u.ammo === 0 && !contesting)
        || (quietHere && u.ammo > 0 && u.ammo <= 2
            && (u.kind === "mbt" || u.kind === "missile" || u.kind === "artillery")));
      const teammatesContesting = centre && friends.some(f => f.id !== u.id && !R.units[f.kind].air
        && dist(f.x, f.y, centre.x, centre.y) <= centre.radius);
      const badlyHurt = hpFrac < 0.22 && near && nearD < FP * 26
        && (!contesting || teammatesContesting || scoreDiff > 1500);

      if (!dodging) {
        if (needsResupply) {
          goal = SPAWN; goalField = HOME_FIELD;
          if (dist(u.x, u.y, SPAWN[0], SPAWN[1]) < FP * 2.2) { goal = null; hold = true; }
        } else if (badlyHurt) {
          goal = SPAWN; goalField = HOME_FIELD;
        } else if (u.kind === "drone") {
          // Spot from ahead of the heavies, flee anti-air hulls.
          const aa = contacts.filter(c => c.kind === "scout" || c.kind === "apc")
            .sort((a, b) => dist(u.x, u.y, a.x, a.y) - dist(u.x, u.y, b.x, b.y))[0];
          if (aa && dist(u.x, u.y, aa.x, aa.y) < FP * 22) {
            goal = [clamp(Math.round(u.x + (u.x - aa.x) * 0.8), FP, MAP.width * FP - FP),
                    clamp(Math.round(u.y + (u.y - aa.y) * 0.8), FP, MAP.height * FP - FP)];
          } else if (centre) {
            const t = 0.38;
            goal = [Math.round(centre.x + (ESPAWN[0] - centre.x) * t),
                    Math.round(centre.y + (ESPAWN[1] - centre.y) * t)];
          } else hold = true;
        } else if (u.kind === "artillery" || u.kind === "missile") {
          // Standoff behind the centre fight, toward our spawn.
          const anchor = target || centre;
          if (anchor) {
            const want = u.kind === "artillery" ? FP * 30 : FP * 27;
            const dA = dist(u.x, u.y, anchor.x, anchor.y);
            let ux = SPAWN[0] - anchor.x, uy = SPAWN[1] - anchor.y;
            const ul = Math.sqrt(ux * ux + uy * uy) || 1; ux /= ul; uy /= ul;
            const px = -uy, py = ux;
            const lat = ((slotIdx.get(u.id) || 0) % 2 ? 1 : -1) * FP * 4;
            const post = [Math.round(anchor.x + ux * want + px * lat),
                          Math.round(anchor.y + uy * want + py * lat)];
            if (near && nearD < FP * 13) { goal = SPAWN; goalField = HOME_FIELD; }
            else if (dist(u.x, u.y, post[0], post[1]) > FP * 3.5) { goal = post; goalField = centre ? FIELDS[CENTRE] : null; }
            else hold = true;
            if (u.kind === "missile" && target && dA > FP * 38) { goal = [target.x, target.y]; goalField = null; }
          } else hold = true;
        } else if (flankRunner && u.id === flankRunner.id && ownFlank
                   && !(ownFlank.owner === SIDE && ownFlank.state === "held" && o.tick > opensAt)) {
          goObjective(OWN_FLANK);
          // Banked it: after centre opens, rejoin the centre fight unless
          // we are winning the flank trade and centre is already ours.
          if (ownFlank.owner === SIDE && ownFlank.state === "held"
              && o.tick > opensAt - 60 && !centreHeldByUs) goObjective(CENTRE);
        } else if (centreQuiet && (u.kind === "scout" || u.kind === "apc")
                   && ownFlank && !(ownFlank.owner === SIDE && ownFlank.state === "held")) {
          goObjective(OWN_FLANK);
        } else if (centreQuiet && heavies.length > 1 && u.id === heavies[heavies.length - 1].id
                   && farFlank && !(farFlank.owner === SIDE && farFlank.state === "held")
                   && scoreDiff < 2500) {
          // Centre held and quiet: the spare heavy (e.g. an MBT whose
          // missile carrier is gone) banks the far flank.
          goObjective(FAR_FLANK);
        } else if (u.kind === "scout" && !contesting && centre && o.tick > opensAt
                   && centreHeldByUs && ownFlank && ownFlank.owner !== SIDE) {
          goObjective(OWN_FLANK);
        } else {
          // Main effort: centre. Scouts spot from just outside the radius
          // on our side unless needed to contest.
          if (u.kind === "scout" && centre && teammatesContesting && !centreHeldByEnemy) {
            let ux = SPAWN[0] - centre.x, uy = SPAWN[1] - centre.y;
            const ul = Math.sqrt(ux * ux + uy * uy) || 1; ux /= ul; uy /= ul;
            const lat = ((slotIdx.get(u.id) || 0) % 2 ? 1 : -1) * FP * 6;
            goal = [Math.round(centre.x + ux * FP * 11 - uy * lat),
                    Math.round(centre.y + uy * FP * 11 + ux * lat)];
            goalField = FIELDS[CENTRE];
            if (dist(u.x, u.y, goal[0], goal[1]) < FP * 1.6) { goal = null; hold = true; }
          } else {
            goObjective(CENTRE);
          }
        }
      }

      // Combat positioning overrides for direct-fire hulls in contact.
      const heavyDirect = u.kind === "mbt";
      if (!dodging && target && o.canMove) {
        if (heavyDirect) {
          if (inRange && targetLOS && targetD <= FP * 27) {
            // Good firing position: halt and shoot, unless we must enter
            // the centre radius to contest and are still outside it.
            if (centre && !contesting && !centreHeldByUs && o.tick > opensAt - 120
                && dist(u.x, u.y, centre.x, centre.y) > centre.radius + FP * 2) {
              goObjective(CENTRE);
            } else { goal = null; hold = true; }
          } else if (targetD > FP * 27 && centre && contesting) {
            goal = null; hold = true; // hold the point, let them come
          }
        } else if (u.kind === "scout") {
          const threat = contacts.filter(c => HEAVY[c.kind] || c.kind === "apc")
            .sort((a, b) => dist(u.x, u.y, a.x, a.y) - dist(u.x, u.y, b.x, b.y))[0];
          if (threat && dist(u.x, u.y, threat.x, threat.y) < FP * 21 && threat.kind === "mbt") {
            // Kite away from MBTs, strafing sideways to spoil their lead.
            const awayA = angleTo(threat.x, threat.y, u.x, u.y)
              + (((o.tick >> 5) + u.id) % 2 ? 620 : -620);
            const rad = awayA / TURN * 2 * Math.PI;
            goal = [clamp(Math.round(u.x + Math.cos(rad) * FP * 7), FP, MAP.width * FP - FP),
                    clamp(Math.round(u.y + Math.sin(rad) * FP * 7), FP, MAP.height * FP - FP)];
            goalField = null; hold = false;
          }
        }
      }

      // Brake early so a heavy is actually stopped when its gun reloads.
      const willFireSoon = target && gun.mode === "direct" && u.reload <= 26 && inRange && targetLOS;
      if (heavyDirect && willFireSoon && !dodging && contesting) { goal = null; hold = true; }

      // ---- write movement ----------------------------------------------
      // Never send steer/throttle during startup: the engine refuses them.
      if (o.canMove) {
        if (o.tick < st.backoffUntil) {
          order.throttle = -Math.round(FP * 0.65);
          order.steer = st.backoffSteer;
        } else if (goal) {
          // Yield to a friendly hull directly ahead instead of shoving.
          let blockedByFriend = false;
          for (const f of friends) {
            if (f.id === u.id || R.units[f.kind].air || spec.air) continue;
            const d = dist(u.x, u.y, f.x, f.y);
            if (d < FP * 1.7 && Math.abs(angDiff(u.heading, angleTo(u.x, u.y, f.x, f.y))) < 420
                && Math.abs(f.speed) < Math.abs(u.speed)) { blockedByFriend = true; break; }
          }
          const wp = waypointTo(goalField, u, goal[0], goal[1]);
          if (blockedByFriend && !dodging) { order.throttle = 0; order.steer = 0; }
          else if (wp) {
            const dGoal = dist(u.x, u.y, goal[0], goal[1]);
            const frac = dGoal < FP * 3 ? Math.max(0.35, dGoal / (FP * 3)) : speedFrac;
            driveTo(order, u, wp[0], wp[1], frac);
          } else { order.throttle = 0; order.steer = 0; }
        } else if (hold) {
          order.throttle = 0;
          order.steer = 0;
          // Face the threat / approach for frontal armour, except on the
          // tick we fire (steering spoils the shot).
          const firingNow = target && u.reload === 0 && inRange && targetLOS;
          if (!firingNow && !spec.air && u.kind !== "scout") {
            const face = target || near;
            if (face) faceHull(order, u, face.x, face.y);
            else if (centre && !contesting) faceHull(order, u, centre.x, centre.y);
            else faceHull(order, u, ESPAWN[0], ESPAWN[1]);
          }
        }
        // Stuck detection -> short reverse-and-turn backoff.
        if (u.blocked && goal && o.tick >= st.backoffUntil) {
          if (++st.stuck > 9) {
            st.backoffUntil = o.tick + 12;
            st.backoffSteer = (u.id + (o.tick >> 4)) % 2 ? FP : -FP;
            st.stuck = 0;
          }
        } else if (!u.blocked) st.stuck = 0;
      }

      // ---- engineer abilities -------------------------------------------
      if (spec.abilities && o.canMove) {
        const charges = u.charges || {};
        if (spec.abilities.smoke && charges.smoke > 0 && near && nearD < FP * 19
            && contesting && o.tick - st.smokeAt > 260 && hpFrac < 0.85) {
          order.ability = "smoke"; st.smokeAt = o.tick;
        } else if (spec.abilities.mine && charges.mine > 0 && centre
            && dist(u.x, u.y, centre.x, centre.y) < centre.radius + FP * 2
            && o.tick - st.mineAt > 150
            && !(o.mines || []).some(m => dist(m.x, m.y, u.x, u.y) < FP * 3)) {
          order.ability = "mine"; st.mineAt = o.tick;
        }
      }

      // ---- weapons --------------------------------------------------------
      if (target) {
        const d = targetD;
        const shellSpeed = gun.shellSpeed || FP * 2;
        const flightTicks = gun.mode === "indirect"
          ? 40 + d / FP
          : d / Math.max(1, shellSpeed);
        const trad = (target.heading || 0) / TURN * 2 * Math.PI;
        const leadX = Math.round(target.x + Math.cos(trad) * (target.speed || 0) * flightTicks);
        const leadY = Math.round(target.y + Math.sin(trad) * (target.speed || 0) * flightTicks);

        if (gun.lockTicks) {
          // Missile: keep one lock until it dies or leaves range for good.
          const sticky = contacts.find(c => c.id === LOCK_ID);
          const lockTarget = (sticky && dist(u.x, u.y, sticky.x, sticky.y) <= gun.maxRange + FP * 6)
            ? sticky : target;
          LOCK_ID = lockTarget.id;
          order.target = lockTarget.id;
          order.aimAt = [lockTarget.x, lockTarget.y];
          const ld = dist(u.x, u.y, lockTarget.x, lockTarget.y);
          if (u.reload === 0 && u.ammo !== 0 && ld >= gun.minRange && ld <= gun.maxRange
              && (u.lockTicks || 0) >= gun.lockTicks && u.lockTarget === lockTarget.id) {
            order.fire = true;
          }
        } else if (gun.mode === "direct") {
          order.aimAt = [leadX, leadY];
          // Turret rotates toward aimAt before the shot this tick.
          const diff = angDiff(u.turret, angleTo(u.x, u.y, leadX, leadY));
          const rate = spec.turretRate || 0;
          const diffAfter = diff - clamp(diff, -rate, rate);
          const angSize = Math.atan2((R.units[target.kind].radius || FP * 0.55) + FP * 0.1, Math.max(d, FP))
            / (2 * Math.PI) * TURN;
          const alignOk = Math.abs(diffAfter) <= Math.max(5, Math.min(gun.aimTolerance ?? 128, angSize * 0.75));
          const speedFracNow = Math.abs(u.speed) / Math.max(1, spec.maxSpeed);
          const steadyOk = u.kind === "scout" || u.kind === "apc"
            ? speedFracNow < 0.85
            : speedFracNow < 0.22 || d < FP * 9;
          const antiAirOk = target.kind !== "drone" || gun.antiAir;
          if (u.reload === 0 && u.ammo !== 0 && alignOk && steadyOk && antiAirOk
              && d <= gun.maxRange && targetLOS
              && !laneBlocked(u, leadX, leadY, friends)) {
            order.fire = true;
            order.steer = 0; // steering this tick would spread the shot
          }
        } else if (gun.mode === "indirect") {
          let splashRisk = false;
          for (const f of friends) {
            if (!R.units[f.kind].air && dist(f.x, f.y, leadX, leadY) < FP * 3.4) { splashRisk = true; break; }
          }
          const targetSlow = Math.abs(target.speed || 0) < FP * 0.09;
          if (u.reload === 0 && u.ammo !== 0 && !splashRisk
              && d >= (gun.minRange || 0) && d <= gun.maxRange
              && (targetSlow || d < FP * 34)) {
            order.fire = [leadX, leadY];
          } else if (spec.secondary && u.reload2 === 0 && near && nearD <= spec.secondary.maxRange) {
            order.aimAt = [near.x, near.y];
            if (Math.abs(angDiff(u.heading, angleTo(u.x, u.y, near.x, near.y)))
                <= (spec.secondary.aimTolerance ?? 128)) order.fire = true;
          }
        } else if (spec.secondary && u.reload2 === 0 && d <= spec.secondary.maxRange) {
          order.aimAt = [leadX, leadY];
          const want = spec.fixedGun ? u.heading : u.turret;
          if (Math.abs(angDiff(want, angleTo(u.x, u.y, leadX, leadY)))
              <= (spec.secondary.aimTolerance ?? 128)
              && (target.kind !== "drone" || spec.secondary.antiAir)) {
            order.fire = true;
          }
        }
      } else if (u.kind === "artillery" && centreHeldByEnemy && centre
                 && u.reload === 0 && u.ammo !== 0 && !teammatesContesting) {
        // No contact but the enemy is scoring the centre: shell the point.
        const d = dist(u.x, u.y, centre.x, centre.y);
        if (d >= (gun.minRange || 0) && d <= gun.maxRange) order.fire = [centre.x, centre.y];
      } else if (centre) {
        order.aimAt = [centre.x, centre.y];
      }

      orders.push(order);
    }
    return { units: orders };
  },
};
