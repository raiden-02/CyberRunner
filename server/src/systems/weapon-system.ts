import * as RAPIER from '@dimforge/rapier3d-compat';
import { PlayerState } from '../PlayerState.js';
import { 
  getWeaponConfig, 
  calculateDamageFalloff, 
  calculateExplosionDamage,
  generatePelletSpread,
  type WeaponConfig,
} from '@shared/weapons/weapon-config.js';
import { FIXED_DT } from '@shared/net/fixed-tick.js';
import { ShotFiredMsg } from '../net/messages.js';
import { COLLISION_GROUPS } from '@shared/physics/collision-groups.js';
import { getDamageMultiplier, type BodyPart } from '../physics/hitbox-system.js';
import type { PlayerRuntime } from '../player-runtime.js';

export interface HitResult {
  hit: boolean;
  playerId?: string;
  bodyPart?: BodyPart;
  damageMultiplier?: number;
  distance?: number;
  point?: { x: number; y: number; z: number };
  normal?: { x: number; y: number; z: number };
  colliderHandle?: number;
}

type HitboxHit = {
  playerId: string;
  bodyPart: BodyPart;
  collider: RAPIER.Collider;
  distance: number;
  normal: { x: number; y: number; z: number };
};

/** A head this close behind the first hitbox struck still counts as a headshot. */
const HEADSHOT_PRIORITY_DEPTH = 0.3;

/** A ray that stopped on world geometry instead of a player. */
export interface WorldHit {
  colliderHandle: number;
  damage: number;
}

function worldHitOf(hit: HitResult, config: WeaponConfig): WorldHit | null {
  if (hit.playerId || hit.colliderHandle === undefined) return null;
  return {
    colliderHandle: hit.colliderHandle,
    damage: config.damage * calculateDamageFalloff(hit.distance ?? 0, config.damageFalloff),
  };
}

export class WeaponSystem {
  static canFire(player: PlayerState, serverTime: number): boolean {
    if (player.isDead) return false;
    if (player.reloading) return false;
    if (player.ammoInMag <= 0) return false;
    if (serverTime < player.nextFireTime) return false;
    return true;
  }

  /**
   * A shot fires on the first tick at or after it is due. Scheduling the next one
   * from the due time, not the tick, keeps the average at the configured RPM
   * instead of rounding every interval up to a whole tick.
   */
  static computeNextFireTime(weaponId: string, currentTime: number, dueTime: number): number {
    const config = getWeaponConfig(weaponId);
    if (!config) return currentTime;
    const heldSinceLastShot = currentTime - dueTime < FIXED_DT;
    return (heldSinceLastShot ? dueTime : currentTime) + 60 / config.roundsPerMinute;
  }

  /**
   * Nearest thing along the ray: map geometry or a live player's hitbox.
   *
   * Hitboxes are cast one by one, not through a world query. World queries use an
   * index that only refreshes on `world.step()`, so they miss players that lag
   * compensation has just moved.
   */
  static performHitscan(
    world: RAPIER.World,
    origin: { x: number; y: number; z: number },
    direction: { x: number; y: number; z: number },
    maxDistance: number,
    players: Map<string, PlayerRuntime>,
    shooterId: string,
  ): HitResult {
    const len = Math.hypot(direction.x, direction.y, direction.z);
    if (len === 0) return { hit: false };
    const ray = new RAPIER.Ray(origin, { x: direction.x / len, y: direction.y / len, z: direction.z / len });

    const wall = world.castRayAndGetNormal(ray, maxDistance, false, undefined, COLLISION_GROUPS.PROJECTILE);
    const reach = wall?.timeOfImpact ?? maxDistance;

    let nearest: HitboxHit | null = null;
    let nearestHead: HitboxHit | null = null;
    for (const [playerId, player] of players) {
      if (playerId === shooterId || player.schema.isDead) continue;
      for (const { collider, bodyPart } of player.hitboxes) {
        const hit = collider.castRayAndGetNormal(ray, reach, false);
        if (!hit) continue;
        const candidate = { playerId, bodyPart, collider, distance: hit.timeOfImpact, normal: hit.normal };
        if (!nearest || candidate.distance < nearest.distance) nearest = candidate;
        if (bodyPart === "head" && (!nearestHead || candidate.distance < nearestHead.distance)) {
          nearestHead = candidate;
        }
      }
    }

    if (nearest) {
      const hit = nearestHead && nearestHead.distance <= nearest.distance + HEADSHOT_PRIORITY_DEPTH
        ? nearestHead
        : nearest;
      return {
        hit: true,
        playerId: hit.playerId,
        bodyPart: hit.bodyPart,
        damageMultiplier: getDamageMultiplier(hit.bodyPart),
        distance: hit.distance,
        point: ray.pointAt(hit.distance),
        normal: hit.normal,
        colliderHandle: hit.collider.handle,
      };
    }

    if (!wall) return { hit: false };
    return {
      hit: true,
      distance: wall.timeOfImpact,
      point: ray.pointAt(wall.timeOfImpact),
      normal: wall.normal,
      colliderHandle: wall.collider.handle,
    };
  }

  private static calculateFinalDamage(
    baseDamage: number,
    distance: number,
    bodyPart: BodyPart | undefined,
    headshotMultiplier: number,
    bodyPartMultiplier: number,
    damageFalloff?: { startRange: number; endRange: number; minDamagePercent: number }
  ): number {
    const multiplier = bodyPart === "head" ? headshotMultiplier : bodyPartMultiplier;
    const falloffMultiplier = calculateDamageFalloff(distance, damageFalloff);
    return Math.max(1, Math.round(baseDamage * multiplier * falloffMultiplier));
  }

  static processShot(
    world: RAPIER.World,
    shooter: PlayerState,
    shooterId: string,
    origin: { x: number; y: number; z: number },
    direction: { x: number; y: number; z: number },
    players: Map<string, PlayerRuntime>,
    serverTime: number,
  ): {
    shotFired: boolean;
    hitPlayerId?: string;
    damage?: number;
    bodyPart?: BodyPart;
    worldHits?: WorldHit[];
    shotMsg?: ShotFiredMsg;
    // Multi-hit support for shotguns
    multiHits?: Array<{ playerId: string; damage: number; bodyPart?: BodyPart }>;
  } {
    const config = getWeaponConfig(shooter.equippedWeapon);
    if (!config) {
      console.error(`Unknown weapon: ${shooter.equippedWeapon}`);
      return { shotFired: false };
    }

    if (shooter.ammoInMag <= 0) {
      return { shotFired: false };
    }

    shooter.ammoInMag--;

    if (config.type === "hitscan") {
      if (config.pelletCount && config.pelletCount > 1) {
        return WeaponSystem.processShotgunShot(
          world, shooterId, origin, direction, players, serverTime, config
        );
      }
      
      const hitResult = WeaponSystem.performHitscan(
        world, origin, direction, config.range, players, shooterId
      );

      if (hitResult.hit && hitResult.playerId) {
        const targetPlayer = players.get(hitResult.playerId);
        if (!targetPlayer || targetPlayer.schema.isDead) {
          return {
            shotFired: true,
            shotMsg: { shooterId, weaponId: config.id, origin, direction, timestamp: serverTime }
          };
        }
        
        const damage = WeaponSystem.calculateFinalDamage(
          config.damage,
          hitResult.distance || 0,
          hitResult.bodyPart,
          config.headshotMultiplier,
          hitResult.damageMultiplier ?? 1.0,
          config.damageFalloff
        );

        return {
          shotFired: true,
          hitPlayerId: hitResult.playerId,
          damage,
          bodyPart: hitResult.bodyPart,
          shotMsg: {
            shooterId,
            weaponId: config.id,
            origin,
            direction,
            timestamp: serverTime,
            bodyPart: hitResult.bodyPart
          }
        };
      }

      const worldHit = worldHitOf(hitResult, config);
      return {
        shotFired: true,
        worldHits: worldHit ? [worldHit] : undefined,
        shotMsg: { shooterId, weaponId: config.id, origin, direction, timestamp: serverTime }
      };
    }

    if (config.type === "projectile") {
      return {
        shotFired: true,
        shotMsg: {
          shooterId,
          weaponId: config.id,
          origin,
          direction,
          timestamp: serverTime
        }
      };
    }

    return { shotFired: false };
  }

  private static processShotgunShot(
    world: RAPIER.World,
    shooterId: string,
    origin: { x: number; y: number; z: number },
    direction: { x: number; y: number; z: number },
    players: Map<string, PlayerRuntime>,
    serverTime: number,
    config: ReturnType<typeof getWeaponConfig>,
  ): ReturnType<typeof WeaponSystem.processShot> {
    if (!config) return { shotFired: false };
    
    const pelletCount = config.pelletCount || 8;
    const spreadAngle = config.spreadAngle || 5.0;
    const pelletDirs = generatePelletSpread(direction, pelletCount, spreadAngle);
    const worldHits: WorldHit[] = [];
    const playerDamage = new Map<string, { total: number; bodyPart?: BodyPart; hitCount: number }>();
    
    for (const pelletDir of pelletDirs) {
      const hitResult = WeaponSystem.performHitscan(
        world, origin, pelletDir, config.range, players, shooterId
      );
      const worldHit = worldHitOf(hitResult, config);
      if (worldHit) worldHits.push(worldHit);
      
      if (hitResult.hit && hitResult.playerId) {
        const targetPlayer = players.get(hitResult.playerId);
        if (targetPlayer && !targetPlayer.schema.isDead) {
          const pelletDamage = WeaponSystem.calculateFinalDamage(
            config.damage,
            hitResult.distance || 0,
            hitResult.bodyPart,
            config.headshotMultiplier,
            hitResult.damageMultiplier ?? 1.0,
            config.damageFalloff
          );
          
          const existing = playerDamage.get(hitResult.playerId);
          if (existing) {
            existing.total += pelletDamage;
            existing.hitCount++;
            if (hitResult.bodyPart === "head") existing.bodyPart = "head";
          } else {
            playerDamage.set(hitResult.playerId, {
              total: pelletDamage,
              bodyPart: hitResult.bodyPart,
              hitCount: 1
            });
          }
        }
      }
    }
    
    const multiHits: Array<{ playerId: string; damage: number; bodyPart?: BodyPart }> = [];
    for (const [playerId, data] of playerDamage) {
      multiHits.push({ playerId, damage: data.total, bodyPart: data.bodyPart });
    }
    const firstHit = multiHits[0];
    
    return {
      shotFired: true,
      hitPlayerId: firstHit?.playerId,
      damage: firstHit?.damage,
      bodyPart: firstHit?.bodyPart,
      multiHits: multiHits.length > 0 ? multiHits : undefined,
      worldHits,
      shotMsg: {
        shooterId,
        weaponId: config.id,
        origin,
        direction,
        timestamp: serverTime,
        bodyPart: firstHit?.bodyPart
      }
    };
  }

  static processExplosion(
    explosionCenter: { x: number; y: number; z: number },
    weaponId: string,
    players: Map<string, { schema: PlayerState; ctrl: any }>
  ): Array<{ playerId: string; damage: number }> {
    const config = getWeaponConfig(weaponId);
    if (!config || !config.explosionRadius) return [];
    
    const hits: Array<{ playerId: string; damage: number }> = [];
    const radius = config.explosionRadius;
    const minDmgPercent = config.explosionMinDamage ?? 0.2;
    
    for (const [playerId, playerData] of players) {
      if (playerData.schema.isDead) continue;
      
      const dx = playerData.schema.x - explosionCenter.x;
      const dy = playerData.schema.y - explosionCenter.y;
      const dz = playerData.schema.z - explosionCenter.z;
      const distance = Math.sqrt(dx * dx + dy * dy + dz * dz);
      
      if (distance < radius) {
        const damage = calculateExplosionDamage(
          config.damage,
          distance,
          radius,
          minDmgPercent
        );
        
        if (damage > 0) {
          hits.push({ playerId, damage });
        }
      }
    }
    
    return hits;
  }

  static startReload(player: PlayerState, weaponId: string): boolean {
    if (player.reloading || player.isDead) return false;
    const config = getWeaponConfig(weaponId);
    if (!config) return false;
    if (player.ammoInMag >= config.magazineSize) return false;
    if (player.ammoReserve <= 0) return false;
    player.reloading = true;
    return true;
  }

  static completeReload(player: PlayerState, weaponId: string): void {
    const config = getWeaponConfig(weaponId);
    if (!config) return;

    const needed = config.magazineSize - player.ammoInMag;
    const available = Math.min(needed, player.ammoReserve);
    
    player.ammoInMag += available;
    player.ammoReserve -= available;
    player.reloading = false;
  }
}
