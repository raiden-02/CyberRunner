import type RAPIER from "@dimforge/rapier3d-compat";
import type { BreakableCover as BreakableBox } from "@shared/world/map-types.js";

type Vec3 = { x: number; y: number; z: number };
type Breakable = { box: BreakableBox; collider: RAPIER.Collider; hp: number };

/** The synced list of destroyed breakable indexes. A Colyseus ArraySchema in a room, an array in tests. */
export type DestroyedIds = { push(id: number): unknown; clear(): void };

function distanceToBox(p: Vec3, box: BreakableBox): number {
  return Math.hypot(
    Math.max(0, Math.abs(p.x - box.x) - box.hx),
    Math.max(0, Math.abs(p.y - box.y) - box.hy),
    Math.max(0, Math.abs(p.z - box.z) - box.hz),
  );
}

/**
 * Cover that shots and explosions can destroy.
 * Destroyed pieces have their collider disabled, not removed, so `reset` can bring them back.
 */
export class BreakableCoverField {
  private readonly items: Breakable[];

  constructor(
    boxes: BreakableBox[],
    colliders: RAPIER.Collider[],
    private readonly destroyedIds: DestroyedIds,
  ) {
    this.items = boxes.map((box, id) => ({ box, collider: colliders[id], hp: box.hp }));
  }

  /** No-op when the collider is not a standing breakable, so callers can pass any world hit. */
  damageCollider(colliderHandle: number, damage: number): void {
    const id = this.items.findIndex((item) => item.collider.handle === colliderHandle);
    if (id !== -1) this.damage(id, damage);
  }

  /** `damageAt` maps distance from the blast to the nearest face of the box to damage. */
  damageArea(center: Vec3, damageAt: (distance: number) => number): void {
    this.items.forEach((item, id) => this.damage(id, damageAt(distanceToBox(center, item.box))));
  }

  reset(): void {
    for (const item of this.items) {
      item.hp = item.box.hp;
      item.collider.setEnabled(true);
    }
    this.destroyedIds.clear();
  }

  private damage(id: number, amount: number): void {
    const item = this.items[id];
    if (item.hp <= 0 || amount <= 0) return;
    item.hp -= amount;
    if (item.hp > 0) return;
    item.collider.setEnabled(false);
    this.destroyedIds.push(id);
  }
}
