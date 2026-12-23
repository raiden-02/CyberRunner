import { beforeAll, describe, expect, it } from "vitest";
import RAPIER from "@dimforge/rapier3d-compat";
import { getWeaponConfig } from "../../shared/weapons/weapon-config.js";
import { HITBOX } from "../../shared/physics/constants.js";
import { getGameplayMap } from "../../shared/world/map-registry.js";
import { createWeapon } from "../../client/src/weapons/weapon-logic.ts";
import { CLIENT_INTERP_DELAY_TICKS, TICK_TIME_MS } from "../src/systems/lag-compensation.js";
import { makeCombatWorld } from "./combat-test-harness.js";

beforeAll(async () => {
  await RAPIER.init();
});

const openMap = { ...getGameplayMap("shoot-house-neon"), obstacles: [], occluders: [], breakables: [] };
const SPRINT_PER_TICK = 7 / 60;
const CHEST_Y = 1 + HITBOX.UpperTorso.offsetY;

describe("hit registration under latency", () => {
  it.each([0, 50, 100, 200])("hits a sprinting target where the shooter saw it at %i ms RTT", (rttMs) => {
    const combat = makeCombatWorld(openMap);
    combat.addPlayer("shooter", { x: 0, y: 1, z: 0 }, "SNIPER_1");
    const target = combat.addPlayer("target", { x: 0, y: 1, z: 15 }, "AR_1");
    for (let i = 0; i < 20; i++) combat.lag.recordRtt({ sessionId: "shooter" }, rttMs);

    const fireTick = 40;
    const targetX = (tick: number) => -3 + tick * SPRINT_PER_TICK;
    combat.run(fireTick, (tick) => {
      combat.move("target", { x: targetX(tick), y: 1, z: 15 });
      if (tick !== fireTick) return;
      // The snapshot took half the round trip to arrive, and the shot took the other half.
      const seenTick = tick - rttMs / TICK_TIME_MS - CLIENT_INTERP_DELAY_TICKS;
      combat.aim("shooter", { x: targetX(seenTick), y: CHEST_Y, z: 15 });
    });
    expect(target.schema.health).toBeLessThan(100);
  });

  it("fires from where a strafing shooter is, not where they were", () => {
    const combat = makeCombatWorld(openMap);
    combat.addPlayer("shooter", { x: 0, y: 1, z: 0 }, "SNIPER_1");
    const target = combat.addPlayer("target", { x: 4, y: 1, z: 15 }, "AR_1");
    for (let i = 0; i < 20; i++) combat.lag.recordRtt({ sessionId: "shooter" }, 100);
    combat.run(40, (tick) => {
      combat.move("shooter", { x: tick * SPRINT_PER_TICK, y: 1, z: 0 });
      if (tick === 40) combat.aim("shooter", { x: 4, y: CHEST_Y, z: 15 });
    });
    expect(target.schema.health).toBeLessThan(100);
  });
});

describe("fire rate", () => {
  const SECONDS = 2;
  const expectedShots = (weapon: string) => (getWeaponConfig(weapon)!.roundsPerMinute / 60) * SECONDS;

  it.each(["AR_1", "SMG_1", "LMG_1", "PISTOL_1"])("%s fires at its configured RPM on the server", (weapon) => {
    const combat = makeCombatWorld(openMap);
    const shooter = combat.addPlayer("shooter", { x: 0, y: 1, z: 0 }, weapon);
    combat.aim("shooter", { x: 0, y: 1, z: 15 });
    let shots = 0;
    let lastMag = shooter.schema.ammoInMag;
    combat.run(SECONDS * 60, () => {
      shots += lastMag - shooter.schema.ammoInMag;
      shooter.schema.ammoInMag = lastMag = getWeaponConfig(weapon)!.magazineSize;
    });
    expect(Math.abs(shots - expectedShots(weapon))).toBeLessThanOrEqual(1);
  });

  it.each([60, 144])("predicts the same RPM on a %i fps client", (fps) => {
    const weapon = createWeapon("AR_1")!;
    let shots = 0;
    for (let frame = 0; frame < SECONDS * fps; frame++) {
      weapon.ammoInMag = 30;
      if (weapon.tryShoot(10 + frame / fps)) shots++;
    }
    expect(Math.abs(shots - expectedShots("AR_1"))).toBeLessThanOrEqual(1);
  });

  it("gives no bonus shots after a pause", () => {
    const combat = makeCombatWorld(openMap);
    const shooter = combat.addPlayer("shooter", { x: 0, y: 1, z: 0 }, "SNIPER_1");
    combat.run(300);
    combat.aim("shooter", { x: 0, y: 1, z: 15 });
    combat.run(60);
    expect(shooter.schema.ammoInMag).toBe(getWeaponConfig("SNIPER_1")!.magazineSize - 1);
  });
});
