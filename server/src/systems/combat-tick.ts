import type RAPIER from "@dimforge/rapier3d-compat";
import { sanitizeAimDir, shotOriginFromBody } from "../net/shot-origin.js";
import type { PlayerRuntime } from "../player-runtime.js";
import { HealthSystem } from "./health-system.js";
import { WeaponSystem } from "./weapon-system.js";
import { calculateExplosionDamage, getWeaponConfig } from "@shared/weapons/weapon-config.js";
import type { BreakableCoverField } from "./breakable-cover.js";
import type { LagCompensation } from "./lag-compensation.js";
import type { ProjectileManager } from "./projectile-system.js";
import type { BodyPart } from "../physics/hitbox-system.js";

export type CombatBroadcast = (type: string, message?: unknown) => void;

function applyCombatHit(
  players: Map<string, PlayerRuntime>,
  victimId: string,
  attackerId: string,
  damage: number,
  broadcast: CombatBroadcast,
  onPlayerKill: (victimId: string, killerId: string) => void,
  bodyPart?: BodyPart,
): void {
  const hitPlayer = players.get(victimId);
  if (!hitPlayer) return;

  const isGodMode = hitPlayer.godMode;
  const dmgResult = HealthSystem.applyDamage(hitPlayer.schema, damage);

  if (isGodMode) {
    hitPlayer.schema.health = hitPlayer.schema.maxHealth;
    hitPlayer.schema.isDead = false;
  }

  if (dmgResult.damaged) {
    const healthMsg = HealthSystem.createHealthChangeMessage(
      victimId,
      hitPlayer.schema,
      bodyPart,
      attackerId,
      damage,
    );
    broadcast("health_change", healthMsg);
  }

  if (dmgResult.killed && !isGodMode) {
    onPlayerKill(victimId, attackerId);
  }
}

export function processFiringPlayers(
  players: Map<string, PlayerRuntime>,
  world: RAPIER.World,
  now: number,
  lagCompensation: LagCompensation,
  projectileManager: ProjectileManager,
  breakables: BreakableCoverField,
  broadcast: CombatBroadcast,
  onPlayerKill: (victimId: string, killerId: string) => void,
): void {
  for (const [sessionId, player] of players) {
    if (player.schema.isDead || !player.schema.firing || player.schema.reloading) continue;
    if (!WeaponSystem.canFire(player.schema, now)) continue;

    const aim = sanitizeAimDir(player.aimDir ?? undefined);
    if (!aim) continue;

    const rewindClient = { sessionId };
    // Only targets are rewound. The shooter predicts their own movement, so the
    // server reaches the pose they fired from just as the shot arrives.
    const origin = shotOriginFromBody(player.ctrl.body.translation(), aim);

    const shotResult = lagCompensation.withRewoundWorld(
      players,
      sessionId,
      rewindClient,
      world,
      () => WeaponSystem.processShot(
        world,
        player.schema,
        sessionId,
        origin,
        aim,
        players,
        now,
      ),
    );

    if (player.unlimitedAmmo && shotResult.shotFired) {
      const weaponCfg = getWeaponConfig(player.schema.equippedWeapon);
      player.schema.ammoInMag = weaponCfg?.magazineSize ?? 30;
    }

    if (!shotResult.shotFired) continue;

    player.schema.nextFireTime = WeaponSystem.computeNextFireTime(
      player.schema.equippedWeapon,
      now,
      player.schema.nextFireTime,
    );

    if (shotResult.shotMsg) {
      broadcast("shot_fired", shotResult.shotMsg);
    }

    const weaponConfig = getWeaponConfig(player.schema.equippedWeapon);
    if (weaponConfig?.type === "projectile" && weaponConfig.projectileSpeed) {
      const projectileId = projectileManager.spawnProjectile(origin, aim, {
        speed: weaponConfig.projectileSpeed,
        lifetime: weaponConfig.range / weaponConfig.projectileSpeed,
        ownerId: sessionId,
        weaponId: weaponConfig.id,
      });
      broadcast("projectile_spawned", {
        id: projectileId,
        origin,
        direction: aim,
        speed: weaponConfig.projectileSpeed,
        weaponId: weaponConfig.id,
      });
    }

    if (shotResult.multiHits && shotResult.multiHits.length > 0) {
      for (const hit of shotResult.multiHits) {
        applyCombatHit(
          players,
          hit.playerId,
          sessionId,
          hit.damage,
          broadcast,
          onPlayerKill,
          hit.bodyPart,
        );
      }
    } else if (shotResult.hitPlayerId && shotResult.damage !== undefined) {
      applyCombatHit(
        players,
        shotResult.hitPlayerId,
        sessionId,
        shotResult.damage,
        broadcast,
        onPlayerKill,
        shotResult.bodyPart,
      );
    }

    for (const hit of shotResult.worldHits ?? []) {
      breakables.damageCollider(hit.colliderHandle, hit.damage);
    }
  }
}

export function updateProjectiles(
  dt: number,
  world: RAPIER.World,
  players: Map<string, PlayerRuntime>,
  projectileManager: ProjectileManager,
  breakables: BreakableCoverField,
  broadcast: CombatBroadcast,
  onPlayerKill: (victimId: string, killerId: string) => void,
): void {
  const targets = [...players].map(([id, p]) => [id, p.schema] as [string, PlayerRuntime["schema"]]);
  const { impacts, expired } = projectileManager.step(dt, world, targets);

  for (const id of expired) {
    broadcast("projectile_destroyed", { id, reason: "expired" });
  }

  for (const { id, config, position } of impacts) {
    const weaponConfig = getWeaponConfig(config.weaponId);
    if (weaponConfig?.explosionRadius) {
      const explosionHits = WeaponSystem.processExplosion(position, config.weaponId, players);
      for (const hit of explosionHits) {
        applyCombatHit(
          players,
          hit.playerId,
          config.ownerId,
          hit.damage,
          broadcast,
          onPlayerKill,
        );
      }
      const { damage, explosionRadius, explosionMinDamage } = weaponConfig;
      breakables.damageArea(position, (distance) =>
        calculateExplosionDamage(damage, distance, explosionRadius, explosionMinDamage),
      );
      broadcast("explosion", {
        position,
        radius: weaponConfig.explosionRadius,
        weaponId: config.weaponId,
      });
    }
    broadcast("projectile_destroyed", { id, reason: "impact", position });
  }
}
