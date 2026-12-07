// mulyono-warden — original Armor controller for battle.training (Season 3, s3.0.1)
//
// Doctrine: "hold the ground, spend the shells".
//   * Draft: 2x MBT + scout + drone (12 pts). MBTs are the anvil, the scout is the
//     eyes and the flank harasser, the drone is a flying spotter / bullet magnet.
//   * MBTs advance to the best objective, then fight from a hull-down-ish stand-off:
//     they stop at ~70% of gun range from the nearest enemy and only fire when the
//     turret is truly on target and no friendly hull sits in the firing lane
//     (Season 3 friendly fire is real). A hurt MBT (hp < 45%) backs away while
//     keeping its turret on the enemy instead of dying in place.
//   * The scout never sits still in a gunfight: it orbits the objective at speed,
//     peeks, and runs when hp < 30%.
//   * The drone stays high-value: it keeps ~14 tiles from the nearest enemy so
//     scout/APC/missile AA cannot easily swat it, and it shadows the objective
//     the MBTs are heading for, feeding contacts.
//   * Objectives: flanks first (centre unlocks at tick 500 in s3); the APC-less
//     squad wins by kills + holding, not by capture multipliers.
//   * Movement: fan-out obstacle probe with a 2-tile lookahead and a stuck
//     detector (blocked 3 ticks in a row -> reverse + hard turn).
// All numbers are read from h.rules at runtime; nothing about the map is
// hard-coded except the doctrine above.

const FP = 65536;
const FULL = 4096;

let rules, map, side, W, H;
let spawn = [0, 0];
let centre = [0, 0];
let pass = null; // Uint8 passability grid, built once in hello()

function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) {
  return Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1);
}
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function tilePassable(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= W || ty >= H) return false;
  return pass[ty * W + tx] === 1;
}
function pointPassable(x, y) {
  return tilePassable(Math.floor(x / FP), Math.floor(y / FP));
}
// Is tile (tx,ty) passable AND all 4 neighbours passable? (room to manoeuvre)
function roomy(tx, ty) {
  return tilePassable(tx, ty) && tilePassable(tx + 1, ty) && tilePassable(tx - 1, ty)
    && tilePassable(tx, ty + 1) && tilePassable(tx, ty - 1);
}

// nearest point on segment AB to P, squared distance in tiles^2 (FP units)
function segDist2(ax, ay, bx, by, px, py) {
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / len2;
  if (t < 0) t = 0; else if (t > 1) t = 1;
  const cx = ax + dx * t, cy = ay + dy * t;
  const ex = px - cx, ey = py - cy;
  return ex * ex + ey * ey;
}

// pick the objective to fight over: weight per tile, flanks before centre opens
function pickObjective(o, x, y) {
  let best = null, bestScore = -1;
  const centreOpen = !rules.centreOpensAt || o.tick >= rules.centreOpensAt;
  for (const ob of o.objectives || []) {
    if (ob.owner === side && ob.state === "held") continue;
    const isCentre = Math.abs(ob.x - centre[0]) < 2 * FP && Math.abs(ob.y - centre[1]) < 2 * FP;
    if (isCentre && !centreOpen) continue;
    const dTiles = dist(x, y, ob.x, ob.y) / FP;
    const s = ob.weight / (1 + dTiles * 0.6);
    if (s > bestScore) { bestScore = s; best = ob; }
  }
  return best;
}

// steer toward a point with obstacle fan; returns {steer, throttle} or null.
// If the unit is wall-following a detour, keep that heading until it expires.
function driveTo(u, gx, gy, speedFrac, tick) {
  const spec = rules.units[u.kind];
  const want0 = angleTo(u.x, u.y, gx, gy);
  const dGoal = dist(u.x, u.y, gx, gy);
  if (dGoal < 1.2 * FP) return { steer: 0, throttle: 0 };
  // start a detour when blocked: pick the passable side (left first)
  if (u.blocked && (!detour[u.id] || detour[u.id].until < tick)) {
    for (const s of [1024, -1024]) {
      const a = (u.heading + s) & (FULL - 1);
      const rad = (a / FULL) * 2 * Math.PI;
      if (pointPassable(u.x + Math.cos(rad) * FP * 2, u.y + Math.sin(rad) * FP * 2)) {
        detour[u.id] = { angle: a, until: tick + 60 };
        break;
      }
    }
  }
  let want = want0;
  if (detour[u.id] && detour[u.id].until >= tick) {
    want = detour[u.id].angle;
    // detour over once the goal is roughly ahead and the way is clear
    const rad = (want0 / FULL) * 2 * Math.PI;
    if (Math.abs(angDiff(want0, detour[u.id].angle)) < 512
      && pointPassable(u.x + Math.cos(rad) * FP * 2, u.y + Math.sin(rad) * FP * 2)) {
      delete detour[u.id];
      want = want0;
    }
  }
  if (!detour[u.id]) {
    const offsets = [0, 256, -256, 512, -512, 853, -853, 1280, -1280, 2048];
    let found = false;
    for (const off of offsets) {
      const a = (want0 + off) & (FULL - 1);
      const rad = (a / FULL) * 2 * Math.PI;
      const px = u.x + Math.cos(rad) * FP * 2, py = u.y + Math.sin(rad) * FP * 2;
      if (pointPassable(px, py)) { want = a; found = true; break; }
    }
    if (!found) return { steer: FP, throttle: -Math.round(FP * 0.5) };
  }
  const d = angDiff(u.heading, want);
  const steer = Math.max(-FP, Math.min(FP, Math.round((d / Math.max(1, spec.turnRate)) * FP)));
  const throttle = Math.abs(d) > 700 ? Math.round(FP * 0.25)
    : Math.abs(d) > 300 ? Math.round(FP * 0.55)
    : Math.round(FP * speedFrac);
  return { steer, throttle };
}

// reverse away from a point while keeping the hull roughly facing it
function backAway(u, fx, fy) {
  const spec = rules.units[u.kind];
  const away = angleTo(fx, fy, u.x, u.y);
  const d = angDiff(u.heading, away);
  const steer = Math.max(-FP, Math.min(FP, Math.round((d / Math.max(1, spec.turnRate)) * FP)));
  return { steer, throttle: -Math.round(FP * 0.8) };
}

const stuck = {}; // unit id -> consecutive blocked ticks
const detour = {}; // unit id -> {angle, untilTick}: wall-follow heading
const lastFired = {}; // unit id -> tick of our last fire order (obs reload lags a tick)

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const pick = ["mbt", "mbt", "scout", "drone"];
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && pick.every(k => d.roster.includes(k)) ? pick : undefined;
  },

  hello(h) {
    rules = h.rules; map = h.map; side = h.side;
    W = map.width; H = map.height;
    const sp = map.spawns[side];
    spawn = [sp[0] * FP + FP / 2, sp[1] * FP + FP / 2];
    centre = [Math.floor(W / 2) * FP + FP / 2, Math.floor(H / 2) * FP + FP / 2];
    pass = new Uint8Array(W * H);
    for (let i = 0; i < W * H; i++) {
      pass[i] = (rules.terrainSpeed[map.terrain[i]] ?? 0) > 0 ? 1 : 0;
    }
    for (const k in stuck) delete stuck[k];
  },

  tick(o) {
    const orders = [];
    const alive = o.units.filter(u => u.alive);
    const obj = pickObjective(o, centre[0], centre[1]);

    // Focus fire: the weakest visible ground enemy (focus fire kills one
    // hull fast); drones only when nothing is on the ground — flat MBT
    // shells pass underneath them anyway.
    let focus = null, focusDrone = null;
    for (const c of o.contacts) {
      if (c.kind === "drone") {
        if (!focusDrone || c.hpFrac < focusDrone.hpFrac) focusDrone = c;
      } else if (!focus || c.hpFrac < focus.hpFrac) focus = c;
    }
    if (!focus) focus = focusDrone;

    for (const u of alive) {
      const spec = rules.units[u.kind];
      const order = { id: u.id };
      stuck[u.id] = u.blocked ? (stuck[u.id] || 0) + 1 : 0;

      // nearest contact to this unit
      let near = null, nearD = Infinity;
      for (const c of o.contacts) {
        const d = dist(u.x, u.y, c.x, c.y);
        if (d < nearD) { nearD = d; near = c; }
      }

      if (u.kind === "drone") {
        // spotter: hover near the contested objective, keep AA at arm's length
        let gx = obj ? obj.x : centre[0], gy = obj ? obj.y : centre[1];
        if (near && nearD < 14 * FP) { gx = u.x * 2 - near.x; gy = u.y * 2 - near.y; }
        if (o.canMove) {
          const mv = driveTo(u, gx, gy, 1, o.tick);
          order.steer = mv.steer; order.throttle = mv.throttle;
        }
        orders.push(order);
        continue;
      }

      if (u.kind === "scout") {
        // orbit the objective at speed; flee when hurt
        if (u.hp < u.maxHp * 0.3 && near) {
          const mv = backAway(u, near.x, near.y);
          order.steer = mv.steer; order.throttle = mv.throttle;
        } else if (obj && o.canMove) {
          // orbit: aim at a point 90 degrees around the objective from us
          const a = angleTo(obj.x, obj.y, u.x, u.y) + 1024;
          const rad = (a / FULL) * 2 * Math.PI;
          const gx = obj.x + Math.cos(rad) * 8 * FP, gy = obj.y + Math.sin(rad) * 8 * FP;
          const mv = driveTo(u, gx, gy, 1, o.tick);
          order.steer = mv.steer; order.throttle = mv.throttle;
        }
        // scout gun: fixed to hull, so point hull at target when in range
        if (near && nearD <= spec.gun.maxRange) {
          const want = angleTo(u.x, u.y, near.x, near.y);
          const d = angDiff(u.heading, want);
          if (Math.abs(d) < 200) {
            order.aimAt = [near.x, near.y];
            if (u.reload === 0 && o.tick - (lastFired[u.id] || -1e9) >= (spec.gun.reload || 20)) {
              order.fire = true; lastFired[u.id] = o.tick;
            }
          } else if (!obj || u.hp < u.maxHp * 0.3) {
            order.steer = Math.max(-FP, Math.min(FP, Math.round((d / Math.max(1, spec.turnRate)) * FP)));
          }
        }
        orders.push(order);
        continue;
      }

      // ---- MBTs: the anvil ----
      // Stand and fight when the enemy is in gun range; only a hurt MBT
      // gives ground, backing away with its turret still on the enemy.
      const hurt = u.hp < u.maxHp * 0.45;
      const gunRange = spec.gun.maxRange;
      const standOff = Math.round(gunRange * 0.7);

      if (stuck[u.id] >= 3 && o.canMove) {
        order.throttle = -FP; order.steer = FP;
        stuck[u.id] = 0;
      } else if (hurt && near && o.canMove) {
        const mv = backAway(u, near.x, near.y);
        order.steer = mv.steer; order.throttle = mv.throttle;
      } else if (near && nearD <= gunRange && near.kind !== "drone") {
        // in range of a ground target: hold position, let the turret work
        order.throttle = 0;
      } else if (obj && o.canMove) {
        const mv = driveTo(u, obj.x, obj.y, 1, o.tick);
        order.steer = mv.steer; order.throttle = mv.throttle;
      } else if (near && nearD > standOff && o.canMove) {
        // close the distance but stop at stand-off
        const mv = driveTo(u, near.x, near.y, 0.7, o.tick);
        order.steer = mv.steer; order.throttle = mv.throttle;
      }

      // gunnery: focus-fire the weakest ground contact, but never through a
      // friendly hull (Season 3 friendly fire) and never at a drone — flat
      // MBT shells pass underneath airborne drones.
      if (focus && focus.kind !== "drone") {
        const fd = dist(u.x, u.y, focus.x, focus.y);
        order.aimAt = [focus.x, focus.y];
        const aimed = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, focus.x, focus.y))) <= spec.gun.aimTolerance;
        let laneClear = true;
        if (fd <= gunRange) {
          for (const a of alive) {
            if (a.id === u.id) continue;
            const d2 = segDist2(u.x, u.y, focus.x, focus.y, a.x, a.y);
            if (d2 < (1.5 * FP) * (1.5 * FP)) { laneClear = false; break; }
          }
        }
        if (u.reload === 0 && aimed && fd <= gunRange && laneClear
          && o.tick - (lastFired[u.id] || -1e9) >= (spec.gun.reload || 80)) {
          order.fire = true; lastFired[u.id] = o.tick;
        }
        // conserve MBT ammo late: don't waste shells on a full-hp target beyond 24 tiles
        if (u.ammo >= 0 && u.ammo <= 4 && fd > 24 * FP) delete order.fire;
      }
      orders.push(order);
    }
    return { units: orders };
  },
};
