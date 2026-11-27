const { Move, registerMoves, DirectionalVec3 } = require("./");

class MoveForwardParkour extends Move {
  generate(cardinalDirections, origin, neighbors) {
    if (!this.config.parkour) return;
    if (this.config.fly) return;

    for (const dir of cardinalDirections) {
      const originVec = new DirectionalVec3(origin.x, origin.y, origin.z, dir);

      if (this.isWater(originVec)) continue;

      this.addNeighbors(neighbors, originVec);
    }
  }

  /**
   *
   * @param {DirectionalVec3[]} neighbors
   * @param {DirectionalVec3} originVec
   */
  addNeighbors(neighbors, originVec) {
    if (!this.isStandable(originVec)) return;

    const maxDistance = 3;
    const minDistance = 1;

    const start = originVec.forward(1);

    if (!this.isWalkable(start)) return;

    for (let distance = minDistance; distance <= maxDistance; distance++) {
      const landingNode = start.forward(distance);
      const canPlace = this.config.placeBlocks && this.hasScaffoldingBlocks();

      // Broken or unsafe landing
      let placeBlock = null;
      if (!this.isStandable(landingNode)) {
        let canScaffold = false;
        if (canPlace) {
          const down = landingNode.down(1);

          canScaffold =
            this.isAir(down) &&
            this.isAir(down.down(1)) &&
            canPlace &&
            this.canPlaceBlock(down) &&
            !this.manager.isAreaMarkedNode(down) &&
            this.canAffordPlacement(1) &&
            distance > 2;
        }

        if (!canScaffold) return;

        placeBlock = landingNode.down(1);
      }

      // Check gap clearance — verify every point along the path;
      // fail this distance entirely if any step is blocked or if
      // there's actually solid ground the whole way (no real gap).
      let pathBlocked = false;
      let hasRealGap = false;
      let last = originVec;

      for (let i = 1; i <= distance; i++) {
        const forward = last.forward(1);

        if (forward.y !== originVec.y) {
          pathBlocked = true;
          break;
        }

        const feet = forward;

        if (!this.isWalkable(feet)) {
          pathBlocked = true;
          break;
        }

        // The ground beneath this step must actually be missing —
        // otherwise this is just flat ground and walking is better.
        if (!this.hasSupport(forward)) {
          hasRealGap = true;
        }

        last = forward;
      }

      if (pathBlocked) continue;
      if (!hasRealGap) continue; // no actual gap, walking would suffice

      // Valid Parkour
      const parkourNode = landingNode.clone();
      parkourNode.attributes = {
        name: this.name,
        cost: this.COST_PARKOUR * distance,
        nJump: distance === 1,
        sJump: distance >= 2,
        dist: distance,
        canStandOnTop: true,
        parkour: true,
        originVec,
      };

      if (placeBlock) {
        parkourNode.attributes.place = [placeBlock.clone()];
        parkourNode.attributes.cost += this.COST_PLACE;
      }

      neighbors.push(
        this.makeMovement(parkourNode, parkourNode.attributes.cost),
      );

      break; // only add the shortest valid parkour move
    }
  }
}

class MoveForwardParkourUp extends Move {
  generate(cardinalDirections, origin, neighbors) {
    if (!this.config.parkour) return;
    if (this.config.fly) return;

    for (const dir of cardinalDirections) {
      const originVec = new DirectionalVec3(origin.x, origin.y, origin.z, dir);

      if (!this.isWalkable(originVec)) break; //dont fucknig know hwy this happens
      if (!this.isCellClear(originVec.up(2))) break;

      if (this.isWater(originVec)) continue;
      this.addNeighbors(neighbors, originVec);
    }
  }

  addNeighbors(neighbors, originVec) {
    if (!this.isStandable(originVec)) return;
    const minDistance = 1;
    const maxDistance = 2; // small parkour forward
    const start = originVec.forward(1);
    if (!this.isWalkable(start)) return;

    for (let distance = minDistance; distance <= maxDistance; distance++) {
      const landingNode = start.forward(distance).up(1); // step up 1
      const standingNode = landingNode.down(1); // block under feet

      if (!this.isStandable(landingNode)) {
        if (!this.isWalkable(landingNode)) continue;
        const canPlace =
          this.config.placeBlocks &&
          this.hasScaffoldingBlocks() &&
          this.canAffordPlacement(1);

        const down = landingNode.down(1);

        const canScaffold =
          this.isAir(down) &&
          canPlace &&
          this.canPlaceBlock(down) &&
          !this.manager.isAreaMarkedNode(down);

        if (!canScaffold) continue;
      }

      const bodyClear = [];
      const feetGap = [];
      let last = originVec;

      for (let i = 1; i <= distance; i++) {
        const forward = last.forward(1);

        bodyClear.push(forward);
        feetGap.push(forward.down(1)); // gap under feet
        last = forward;
      }

      // must have actual gap
      if (!feetGap.every((n) => this.isAir(n) || this.isWater(n))) continue;
      if (!bodyClear.every((n) => this.isWalkable(n))) continue;

      // ✅ Valid parkour up move
      const parkourNode = landingNode.clone();
      parkourNode.attributes = {
        name: this.name,
        cost: this.COST_PARKOUR * distance + this.COST_UP,
        nJump: distance === 1,
        sJump: distance >= 2,
        dist: distance,
        canStandOnTop: true,
        up: true, // mark as upward jump
        parkour: true, // mark as parkour
        originVec,
      };

      if (!this.isStandable(landingNode)) {
        parkourNode.attributes.place = [landingNode.clone().down(1)];
        parkourNode.attributes.cost += this.COST_PLACE;
      }

      neighbors.push(
        this.makeMovement(parkourNode, parkourNode.attributes.cost),
      );
      break; // only add shortest valid jump
    }
  }
}

class MoveForwardParkourDown extends Move {
  generate(cardinalDirections, origin, neighbors) {
    if (!this.config.parkour) return;
    if (this.config.fly) return;

    for (const dir of cardinalDirections) {
      const originVec = new DirectionalVec3(origin.x, origin.y, origin.z, dir);

      if (this.isWater(originVec)) continue;
      this.addNeighbors(neighbors, originVec);
    }
  }

  addNeighbors(neighbors, originVec) {
    if (!this.isStandable(originVec)) return;
    const minDistance = 1;
    const maxDistance = 4; // small parkour forward

    const start = originVec.forward(1);
    if (!this.isWalkable(start)) return;

    for (let distance = minDistance; distance <= maxDistance; distance++) {
      const landingXZ = start.forward(distance);

      if (!this.isWalkable(landingXZ)) continue;

      // Scan downward from the landing column to find where we'd land,
      // same maxFallDist approach as MoveForwardDown.
      const maxFall = this.config.maxFallDist ?? 3;
      let landingNode = this.findStandablePosition(
        landingXZ,
        originVec.y - maxFall,
        originVec.y,
      );
      let fallDistance = landingNode ? originVec.y - landingNode.y : 0;
      let below = null;
      let willPlace = false;

      if (!landingNode) {
        below = landingXZ.down(1);
        while (fallDistance < maxFall && this.isAir(below)) {
          fallDistance++;
          below = below.down(1);
        }

        const canPlace = this.config.placeBlocks && this.hasScaffoldingBlocks();
        if (
          this.isAir(below) &&
          canPlace &&
          this.canPlaceBlock(below) &&
          this.canAffordPlacement(1)
        ) {
          willPlace = true;
          landingNode = below.up(1);
        } else {
          continue;
        }
      }

      if (fallDistance < 1) continue;

      // Validate the flat horizontal sweep before the drop.
      let pathBlocked = false;
      let last = originVec;

      for (let i = 1; i <= distance; i++) {
        const forward = last.forward(1);

        if (forward.y !== originVec.y) {
          pathBlocked = true;
          break;
        }

        if (!this.isWalkable(forward)) {
          pathBlocked = true;
          break;
        }

        last = forward;
      }

      if (pathBlocked) continue;

      const parkourNode = landingNode.clone();
      parkourNode.attributes = {
        name: this.name,
        cost:
          this.COST_PARKOUR * distance +
          this.COST_FALL +
          (fallDistance > 1 ? fallDistance : 0) +
          (willPlace ? this.COST_PLACE : 0),
        nJump: distance <= 2,
        sJump: distance >= 3,
        dist: distance,
        fallDistance,
        canStandOnTop: true,
        down: true,
        parkour: true,
        originVec,
        place: willPlace && below ? [below.clone()] : [],
      };

      neighbors.push(
        this.makeMovement(parkourNode, parkourNode.attributes.cost),
      );
      break; // only add shortest valid jump
    }
  }
}

class MoveDiagonalParkour extends Move {
  generate(cardinalDirections, origin, neighbors) {
    if (!this.config.parkour) return;
    if (this.config.fly) return;

    const maxJump = this.config.maxDiagonalParkourDistance ?? 2;
    const diagonalDirections = this.getDiagonalDirections(maxJump);

    for (const dir of diagonalDirections) {
      const originVec = new DirectionalVec3(origin.x, origin.y, origin.z, dir);

      if (!this.isWalkable(originVec)) continue;
      if (this.isWater(originVec)) continue;

      this.addNeighbors(neighbors, originVec, dir);
    }
  }

  getDiagonalDirections(max) {
    const dirs = [];
    for (let x = -max; x <= max; x++) {
      for (let z = -max; z <= max; z++) {
        if (x === 0 || z === 0) continue;
        dirs.push({ x, z });
      }
    }
    return dirs;
  }

  addNeighbors(neighbors, originVec, dir) {
    if (!this.isStandable(originVec)) return;

    const landingNode = new DirectionalVec3(
      originVec.x + dir.x,
      originVec.y,
      originVec.z + dir.z,
      dir,
    );

    if (!this.isStandable(landingNode)) return;

    const cells = this.getLineCells(
      originVec.x,
      originVec.z,
      landingNode.x,
      landingNode.z,
    );

    let hasRealGap = false;

    for (let idx = 0; idx < cells.length; idx++) {
      const { x, z } = cells[idx];
      const isOrigin = idx === 0;
      const isLastStep = idx === cells.length - 1;

      const base = new DirectionalVec3(x, originVec.y, z, dir);

      const feet = base;
      const head = base.up(1);
      const aboveHead = base.up(2);
      const below = base.down(1);

      if (!this.isCellClear(feet) && !this.isWater(feet)) return;
      if (!this.isCellClear(head) && !this.isWater(head)) return;
      if (!this.isCellClear(aboveHead) && !this.isWater(aboveHead)) return;

      if (
        !isOrigin &&
        !isLastStep &&
        (this.isAir(below) || this.isWater(below))
      ) {
        hasRealGap = true;
      }

      if (!isOrigin) {
        const sideA = base.offset(dir.x > 0 ? 1 : dir.x < 0 ? -1 : 0, 0, 0);
        const sideB = base.offset(0, 0, dir.z > 0 ? 1 : dir.z < 0 ? -1 : 0);

        if (!this.isWalkable(sideA) || !this.isWalkable(sideB)) return;
      }
    }

    if (!hasRealGap) return;

    const distance = cells.length - 1;
    const parkourNode = landingNode.clone();
    parkourNode.attributes = {
      name: this.name,
      cost: this.COST_PARKOUR * distance + this.COST_DIAGONAL,
      nJump: distance === 2,
      sJump: distance >= 3,
      diagonal: true,
      parkour: true,
      canStandOnTop: true,
      dist: distance,
      originVec,
    };

    neighbors.push(this.makeMovement(parkourNode, parkourNode.attributes.cost));
  }

  getLineCells(x0, z0, x1, z1) {
    const cells = [];
    let x = x0;
    let z = z0;

    const dx = Math.abs(x1 - x0);
    const dz = Math.abs(z1 - z0);
    const sx = x0 < x1 ? 1 : -1;
    const sz = z0 < z1 ? 1 : -1;
    let err = dx - dz;

    while (true) {
      cells.push({ x, z });
      if (x === x1 && z === z1) break;

      const e2 = 2 * err;
      if (e2 > -dz) {
        err -= dz;
        x += sx;
      }
      if (e2 < dx) {
        err += dx;
        z += sz;
      }
    }

    return cells;
  }
}

class MoveDiagonalParkourUp extends Move {
  generate(cardinalDirections, origin, neighbors) {
    if (!this.config.parkour) return;
    if (this.config.fly) return;

    const maxJump = this.config.maxDiagonalParkourDistance ?? 2;
    const diagonalDirections = this.getDiagonalDirections(maxJump);

    for (const dir of diagonalDirections) {
      const originVec = new DirectionalVec3(origin.x, origin.y, origin.z, dir);

      if (!this.isWalkable(originVec)) continue;
      if (this.isWater(originVec)) continue;

      this.addNeighbors(neighbors, originVec, dir);
    }
  }

  getDiagonalDirections(max) {
    const dirs = [];
    for (let x = -max; x <= max; x++) {
      for (let z = -max; z <= max; z++) {
        if (x === 0 || z === 0) continue;
        dirs.push({ x, z });
      }
    }
    return dirs;
  }

  addNeighbors(neighbors, originVec, dir) {
    if (!this.isStandable(originVec)) return;

    const landingNode = new DirectionalVec3(
      originVec.x + dir.x,
      originVec.y + 1,
      originVec.z + dir.z,
      dir,
    );

    if (!this.isStandable(landingNode)) return;

    const cells = this.getLineCells(
      originVec.x,
      originVec.z,
      landingNode.x,
      landingNode.z,
    );
    const distance = cells.length - 1;

    let blocked = false;

    for (let idx = 0; idx < cells.length; idx++) {
      const { x, z } = cells[idx];
      const isOrigin = idx === 0;
      const t = idx / distance;

      // Interpolate height too, since this move rises by 1 block overall.
      const y = originVec.y + (landingNode.y - originVec.y) * t;

      const base = new DirectionalVec3(x, Math.floor(y), z, dir);

      const feet = base;
      const head = base.up(1);
      const aboveHead = base.up(2);

      if (!this.isCellClear(feet) && !this.isWater(feet)) {
        blocked = true;
        break;
      }
      if (!this.isCellClear(head) && !this.isWater(head)) {
        blocked = true;
        break;
      }
      if (!this.isCellClear(aboveHead) && !this.isWater(aboveHead)) {
        blocked = true;
        break;
      }

      if (!isOrigin) {
        const sideA = base.offset(dir.x > 0 ? 1 : dir.x < 0 ? -1 : 0, 0, 0);
        const sideB = base.offset(0, 0, dir.z > 0 ? 1 : dir.z < 0 ? -1 : 0);

        if (!this.isWalkable(sideA) || !this.isWalkable(sideB)) {
          blocked = true;
          break;
        }
      }
    }

    if (blocked) return;

    const parkourNode = landingNode.clone();
    parkourNode.attributes = {
      name: this.name,
      cost: this.COST_PARKOUR * distance + this.COST_UP + this.COST_DIAGONAL,
      sJump: true,
      diagonal: true,
      up: true,
      parkour: true,
      canStandOnTop: true,
      dist: distance,
      originVec,
    };

    neighbors.push(this.makeMovement(parkourNode, parkourNode.attributes.cost));
  }

  getLineCells(x0, z0, x1, z1) {
    const cells = [];
    let x = x0;
    let z = z0;

    const dx = Math.abs(x1 - x0);
    const dz = Math.abs(z1 - z0);
    const sx = x0 < x1 ? 1 : -1;
    const sz = z0 < z1 ? 1 : -1;
    let err = dx - dz;

    while (true) {
      cells.push({ x, z });
      if (x === x1 && z === z1) break;

      const e2 = 2 * err;
      if (e2 > -dz) {
        err -= dz;
        x += sx;
      }
      if (e2 < dx) {
        err += dx;
        z += sz;
      }
    }

    return cells;
  }
}

class MoveDiagonalParkourDown extends Move {
  generate(cardinalDirections, origin, neighbors) {
    if (!this.config.parkour) return;
    if (this.config.fly) return;

    const maxJump = this.config.maxDiagonalParkourDistance ?? 2;
    const diagonalDirections = this.getDiagonalDirections(maxJump);

    for (const dir of diagonalDirections) {
      const originVec = new DirectionalVec3(origin.x, origin.y, origin.z, dir);

      if (!this.isWalkable(originVec)) continue;
      if (this.isWater(originVec)) continue;

      this.addNeighbors(neighbors, originVec, dir);
    }
  }

  getDiagonalDirections(max) {
    const dirs = [];
    for (let x = -max; x <= max; x++) {
      for (let z = -max; z <= max; z++) {
        if (x === 0 || z === 0) continue;
        dirs.push({ x, z });
      }
    }
    return dirs;
  }

  addNeighbors(neighbors, originVec, dir) {
    if (!this.isStandable(originVec)) return;

    const landingXZ = new DirectionalVec3(
      originVec.x + dir.x,
      originVec.y,
      originVec.z + dir.z,
      dir,
    );

    // Scan downward from the landing column to find where we'd actually land,
    // same approach as MoveForwardDown's maxFallDist logic.
    const maxFall = this.config.maxFallDist ?? 3;
    let landingNode = this.findStandablePosition(
      landingXZ,
      originVec.y - maxFall,
      originVec.y,
    );
    let fallDistance = landingNode ? originVec.y - landingNode.y : 0;
    let below = null;
    let willPlace = false;

    if (!landingNode) {
      below = landingXZ.down(1);
      while (fallDistance < maxFall && this.isAir(below)) {
        fallDistance++;
        below = below.down(1);
      }

      const canPlace = this.config.placeBlocks && this.hasScaffoldingBlocks();
      if (
        this.isAir(below) &&
        canPlace &&
        this.canPlaceBlock(below) &&
        this.canAffordPlacement(1)
      ) {
        willPlace = true;
        landingNode = below.up(1);
      } else {
        return;
      }
    }

    if (fallDistance < 1) return;

    landingNode.dir = dir;

    // Validate every point along the diagonal horizontal sweep at the
    // origin's height (the flat part before the drop), same as before.
    const cells = this.getLineCells(
      originVec.x,
      originVec.z,
      landingXZ.x,
      landingXZ.z,
    );
    const horizDistance = cells.length - 1;

    for (let idx = 0; idx < cells.length; idx++) {
      const { x, z } = cells[idx];
      const isOrigin = idx === 0;

      const base = new DirectionalVec3(x, originVec.y, z, dir);

      if (!this.isWalkable(base)) return;

      if (!isOrigin) {
        const sideA = base.offset(dir.x > 0 ? 1 : dir.x < 0 ? -1 : 0, 0, 0);
        const sideB = base.offset(0, 0, dir.z > 0 ? 1 : dir.z < 0 ? -1 : 0);

        if (!this.isWalkable(sideA) || !this.isWalkable(sideB)) return;
      }
    }

    const parkourNode = landingNode.clone();
    parkourNode.attributes = {
      name: this.name,
      cost:
        this.COST_PARKOUR * horizDistance +
        this.COST_FALL +
        (fallDistance > 1 ? fallDistance : 0) +
        this.COST_DIAGONAL +
        (willPlace ? this.COST_PLACE : 0),
      nJump: true,
      diagonal: true,
      down: true,
      parkour: true,
      canStandOnTop: true,
      dist: horizDistance,
      fallDistance,
      originVec,
      place: willPlace && below ? [below.clone()] : [],
    };

    neighbors.push(this.makeMovement(parkourNode, parkourNode.attributes.cost));
  }

  getLineCells(x0, z0, x1, z1) {
    const cells = [];
    let x = x0;
    let z = z0;

    const dx = Math.abs(x1 - x0);
    const dz = Math.abs(z1 - z0);
    const sx = x0 < x1 ? 1 : -1;
    const sz = z0 < z1 ? 1 : -1;
    let err = dx - dz;

    while (true) {
      cells.push({ x, z });
      if (x === x1 && z === z1) break;

      const e2 = 2 * err;
      if (e2 > -dz) {
        err -= dz;
        x += sx;
      }
      if (e2 < dx) {
        err += dx;
        z += sz;
      }
    }

    return cells;
  }
}

registerMoves([
  new MoveForwardParkour(15, {
    // Was 50
    category: "parkour",
    tags: ["horizontal", "jumping", "gap"],
    description: "Forward parkour jumping across gaps",
    testConfig: { parkour: true, breakBlocks: false, placeBlocks: false },
  }),
  new MoveForwardParkourUp(18, {
    // Was 55
    category: "parkour",
    tags: ["vertical", "up", "jumping", "gap"],
    description: "Forward parkour jumping up across gaps",
    testConfig: { parkour: true, breakBlocks: false, placeBlocks: false },
  }),
  new MoveForwardParkourDown(18, {
    // Was 55
    category: "parkour",
    tags: ["vertical", "down", "jumping", "gap"],
    description: "Forward parkour jumping down across gaps",
    testConfig: { parkour: true, breakBlocks: false, placeBlocks: false },
  }),
  new MoveDiagonalParkour(25, {
    // Was 60
    category: "parkour",
    tags: ["diagonal", "jumping", "gap"],
    description: "Diagonal parkour jumping across gaps",
    testConfig: { parkour: true, breakBlocks: false, placeBlocks: false },
  }),
  new MoveDiagonalParkourUp(25),
  // new MoveDiagonalParkourDown(25),
]);
