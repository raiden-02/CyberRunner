import type { CharacterController } from "@shared/movement/character-controller.js";
import { ServerInputQueue } from "./net/server-input-queue.js";
import type { PlayerState } from "./PlayerState.js";
import type { Hitbox } from "./physics/hitbox-system.js";
import { getWeaponConfig } from "@shared/weapons/weapon-config.js";

type AimDir = { x: number; y: number; z: number };
type HolsteredWeapon = { mag: number; reserve: number; nextFireTime: number };

export type PlayerRuntime = {
  ctrl: CharacterController;
  schema: PlayerState;
  hitboxes: Hitbox[];
  inputQueue: ServerInputQueue;
  aimDir: AimDir | null;
  godMode: boolean;
  unlimitedAmmo: boolean;
  /** Ammo and fire cooldown of loadout weapons the player is not holding. */
  holstered: Map<string, HolsteredWeapon>;
};

export function createPlayerRuntime(
  ctrl: CharacterController,
  schema: PlayerState,
  hitboxes: Hitbox[],
): PlayerRuntime {
  return {
    ctrl,
    schema,
    hitboxes,
    inputQueue: new ServerInputQueue(),
    aimDir: null,
    godMode: false,
    unlimitedAmmo: false,
    holstered: new Map(),
  };
}

/**
 * Swaps weapons, cancelling any reload. The outgoing weapon keeps its ammo and
 * cooldown for when it comes back, so switching neither refills nor skips a slow shot.
 */
export function equipWeapon(player: PlayerRuntime, weaponId: string, slot: number): void {
  const { schema } = player;
  player.holstered.set(schema.equippedWeapon, {
    mag: schema.ammoInMag,
    reserve: schema.ammoReserve,
    nextFireTime: schema.nextFireTime,
  });
  schema.reloading = false;
  schema.reloadEndTime = 0;

  schema.activeSlot = slot;
  schema.equippedWeapon = weaponId;
  const held = player.holstered.get(weaponId);
  const config = getWeaponConfig(weaponId);
  schema.ammoInMag = held?.mag ?? config?.magazineSize ?? 0;
  schema.ammoReserve = held?.reserve ?? config?.reserveMax ?? 0;
  schema.nextFireTime = held?.nextFireTime ?? 0;
  player.holstered.delete(weaponId);
}

/** Full ammo for every loadout weapon. Used on join, respawn, and round start. */
export function refillAmmo(player: PlayerRuntime): void {
  player.holstered.clear();
  const config = getWeaponConfig(player.schema.equippedWeapon);
  player.schema.ammoInMag = config?.magazineSize ?? 0;
  player.schema.ammoReserve = config?.reserveMax ?? 0;
  player.schema.reloading = false;
  player.schema.reloadEndTime = 0;
}
