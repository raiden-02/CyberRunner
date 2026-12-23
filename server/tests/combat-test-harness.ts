import RAPIER from "@dimforge/rapier3d-compat";
import { CharacterController } from "@shared/movement/character-controller.js";
import { FIXED_DT, simulationTimeSec } from "@shared/net/fixed-tick.js";
import { CAPSULE } from "@shared/physics/constants.js";
import type { GameplayMapDefinition } from "@shared/world/map-types.js";
import { buildMapColliders, createPlayerPhysics } from "@shared/world/map-physics.js";
import { PlayerState } from "../src/PlayerState.js";
import { EYE_FROM_CENTER } from "../src/net/shot-origin.js";
import { createHitboxes } from "../src/physics/hitbox-system.js";
import { createPlayerRuntime, refillAmmo, type PlayerRuntime } from "../src/player-runtime.js";
import { BreakableCoverField } from "../src/systems/breakable-cover.js";
import { processFiringPlayers, updateProjectiles } from "../src/systems/combat-tick.js";
import { LagCompensation } from "../src/systems/lag-compensation.js";
import { ProjectileManager } from "../src/systems/projectile-system.js";

type Vec3 = { x: number; y: number; z: number };

/** The room's combat tick on a real physics world, without networking or movement. */
export function makeCombatWorld(map: GameplayMapDefinition) {
  const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
  world.timestep = FIXED_DT;
  const { breakableColliders } = buildMapColliders(RAPIER, world, map);
  const destroyed: number[] = [];
  const breakables = new BreakableCoverField(map.breakables, breakableColliders, {
    push: (id) => destroyed.push(id),
    clear: () => { destroyed.length = 0; },
  });
  const players = new Map<string, PlayerRuntime>();
  const lag = new LagCompensation();
  const projectiles = new ProjectileManager();
  let tick = 0;

  const move = (id: string, pos: Vec3) => {
    const player = players.get(id)!;
    player.ctrl.body.setTranslation(pos, true);
    Object.assign(player.schema, pos);
  };

  return {
    breakables,
    destroyed,
    lag,
    move,
    addPlayer(id: string, pos: Vec3, weapon: string): PlayerRuntime {
      const { body, collider, controller } = createPlayerPhysics(
        RAPIER, world, pos.x, pos.y, pos.z, CAPSULE.HalfHeight, CAPSULE.Radius,
      );
      const schema = new PlayerState();
      schema.equippedWeapon = weapon;
      const player = createPlayerRuntime(
        new CharacterController(body, collider, controller), schema, createHitboxes(world, body),
      );
      refillAmmo(player);
      players.set(id, player);
      move(id, pos);
      return player;
    },
    /** Holds the trigger, aimed from the player's current eye at a point. */
    aim(id: string, at: Vec3) {
      const player = players.get(id)!;
      const eye = player.ctrl.body.translation();
      player.aimDir = { x: at.x - eye.x, y: at.y - (eye.y + EYE_FROM_CENTER), z: at.z - eye.z };
      const len = Math.hypot(player.aimDir.x, player.aimDir.y, player.aimDir.z);
      player.aimDir = { x: player.aimDir.x / len, y: player.aimDir.y / len, z: player.aimDir.z / len };
      player.schema.firing = true;
    },
    run(ticks: number, beforeTick?: (tick: number) => void) {
      for (let i = 0; i < ticks; i++) {
        tick++;
        beforeTick?.(tick);
        world.step();
        updateProjectiles(FIXED_DT, world, players, projectiles, breakables, () => {}, () => {});
        lag.recordTick(tick, players);
        processFiringPlayers(
          players, world, simulationTimeSec(tick), lag, projectiles, breakables, () => {}, () => {},
        );
      }
    },
  };
}
