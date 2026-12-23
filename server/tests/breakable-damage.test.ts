import { beforeAll, describe, expect, it } from "vitest";
import RAPIER from "@dimforge/rapier3d-compat";
import { PhysicsWorld } from "../../client/src/physics/PhysicsWorld.ts";
import { HITBOX } from "../../shared/physics/constants.js";
import { getGameplayMap } from "../../shared/world/map-registry.js";
import { makeCombatWorld } from "./combat-test-harness.js";

beforeAll(async () => {
  await RAPIER.init();
});

const map = getGameplayMap("shoot-house-neon");
const cover = map.breakables[0];

describe("breakable cover", () => {
  it.each(["AR_1", "SHOTGUN_1", "ROCKET_1"])("is destroyed by %s", (weapon) => {
    const combat = makeCombatWorld(map);
    combat.addPlayer("shooter", { x: cover.x, y: 1, z: cover.z - 8 }, weapon);
    combat.aim("shooter", { x: cover.x, y: cover.y, z: cover.z });
    combat.run(120);
    expect(combat.destroyed).toEqual([0]);
  });

  it("stops bullets until it is destroyed, then lets them through", () => {
    const combat = makeCombatWorld(map);
    combat.addPlayer("shooter", { x: cover.x, y: 1, z: cover.z - 5 }, "AR_1");
    const target = combat.addPlayer("target", { x: cover.x, y: 0.5, z: cover.z + 2 }, "AR_1");
    combat.aim("shooter", { x: cover.x, y: 0.5 + HITBOX.UpperTorso.offsetY, z: cover.z + 2 });

    combat.run(1);
    expect(target.schema.health).toBe(100);
    combat.run(60);
    expect(combat.destroyed).toEqual([0]);
    expect(target.schema.health).toBeLessThan(100);
  });

  it("comes back at full strength on reset", () => {
    const combat = makeCombatWorld(map);
    const shooter = combat.addPlayer("shooter", { x: cover.x, y: 1, z: cover.z - 8 }, "AR_1");
    combat.aim("shooter", { x: cover.x, y: cover.y, z: cover.z });
    combat.run(30);
    expect(combat.destroyed).toEqual([0]);

    combat.breakables.reset();
    expect(combat.destroyed).toEqual([]);
    shooter.schema.nextFireTime = 0;
    combat.run(1);
    expect(combat.destroyed).toEqual([]);
    combat.run(30);
    expect(combat.destroyed).toEqual([0]);
  });

  it("stops blocking predicted movement on the client once destroyed", () => {
    const walkThrough = (destroyed: ReadonlySet<number>) => {
      const world = new PhysicsWorld(map);
      world.setDestroyedBreakables(destroyed);
      world.hardResetTo(cover.x, 1, cover.z - 3);
      for (let seq = 1; seq <= 90; seq++) {
        world.simulateTick({
          seq, moveX: 0, moveZ: 1, lookYaw: Math.PI, lookPitch: 0, sprint: false, aiming: false,
          crouchPressed: false, crouchReleased: false, crouchHeld: false, jumpPressed: false,
        }, seq / 60);
      }
      const z = world.getPosition().z;
      world.dispose();
      return z;
    };
    expect(walkThrough(new Set())).toBeLessThan(cover.z - cover.hz);
    expect(walkThrough(new Set([0]))).toBeGreaterThan(cover.z);
  });
});
