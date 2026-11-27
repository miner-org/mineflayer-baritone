const requireDir = require("require-dir");
const { Vec3 } = require("vec3");
const nbt = require("prismarine-nbt");
const { isWaterLikeBlock } = require("../water");

const cardinalDirections = [
  { x: 1, z: 0 },
  { x: -1, z: 0 },
  { x: 0, z: 1 },
  { x: 0, z: -1 },
];

class DirectionalVec3 extends Vec3 {
  constructor(x, y, z, direction, attributes = {}) {
    super(x, y, z);
    this.dir = direction;
    this.attributes = attributes;
    this.cost = 0;
  }

  forward(amount = 1, attributes = {}) {
    return new DirectionalVec3(
      this.x + this.dir.x * amount,
      this.y,
      this.z + this.dir.z * amount,
      this.dir,
      attributes,
    );
  }

  right(amount = 1, attributes = {}) {
    return new DirectionalVec3(
      this.x - this.dir.z * amount,
      this.y,
      this.z + this.dir.x * amount,
      this.dir,
      attributes,
    );
  }

  left(amount = 1, attributes = {}) {
    return new DirectionalVec3(
      this.x + this.dir.z * amount,
      this.y,
      this.z - this.dir.x * amount,
      this.dir,
      attributes,
    );
  }

  up(amount = 1, attributes = {}) {
    return new DirectionalVec3(
      this.x,
      this.y + amount,
      this.z,
      this.dir,
      attributes,
    );
  }

  down(amount = 1, attributes = {}) {
    return new DirectionalVec3(
      this.x,
      this.y - amount,
      this.z,
      this.dir,
      attributes,
    );
  }

  offset(dx, dy, dz, attributes = {}) {
    return new DirectionalVec3(
      this.x + dx,
      this.y + dy,
      this.z + dz,
      this.dir,
      attributes,
    );
  }

  clone() {
    return new DirectionalVec3(
      this.x,
      this.y,
      this.z,
      this.dir,
      this.attributes,
    );
  }

  plus(vec) {
    return new DirectionalVec3(
      this.x + vec.x,
      this.y + vec.y,
      this.z + vec.z,
      this.dir,
      this.attributes,
    );
  }

  equals(other) {
    return (
      this.x === other.x &&
      this.y === other.y &&
      this.z === other.z &&
      this.dir.x === other.dir.x &&
      this.dir.z === other.dir.z
    );
  }

  toString() {
    return `(${this.x}, ${this.y}, ${this.z}) dir: (${this.dir.x}, ${this.dir.z})`;
  }

  toStringNoDir() {
    return `${this.x}, ${this.y}, ${this.z}`;
  }

  detailsString() {
    return `(${this.x}, ${this.y}, ${this.z}) dir: (${this.dir.x}, ${this.dir.z}) cost: ${this.cost}`;
  }
}

class Vec3WithAttr extends Vec3 {
  constructor(x, y, z, attributes = {}) {
    super(x, y, z);
    this.attributes = attributes;
    this.cost = 0;
  }
}

/**
 * @type {Array<Move>}
 */
const moveClasses = [];

/**
 * Enhanced move registry with metadata
 * @type {Map<string, {instance: Move, metadata: MoveMetadata}>}
 */
const moveRegistry = new Map();

/**
 * @type {Map<string, Record<import("prismarine-item").Item, number>>}
 */
const digTimeCache = new Map();

/**
 * Move metadata for testing and introspection
 * @typedef {Object} MoveMetadata
 * @property {string} name - Move class name
 * @property {string} category - Movement category (basic, parkour, breaking, etc.)
 * @property {Array<string>} tags - Tags for filtering
 * @property {string} description - Human readable description
 * @property {Object} testConfig - Default test configuration
 */

class Move {
  constructor(priority = 50, metadata = {}) {
    this.name = this.constructor.name;
    this.priority = priority; // Lower number = higher priority

    // Enhanced metadata for testing and introspection
    this.metadata = {
      name: this.name,
      category: metadata.category || "basic",
      tags: metadata.tags || [],
      description: metadata.description || `${this.name} movement`,
      testConfig: metadata.testConfig || {},
      ...metadata,
    };

    /**
     * @type {Map<string, string>}
     */
    this.virtualBlocks = null;

    // Movement costs
    this.COST_NORMAL = 1;
    this.COST_FLY = 1;
    this.COST_UP = 1.5;
    this.COST_FALL = 1.5;
    this.COST_BREAK = 3.5;
    this.COST_PLACE = 3.5;
    this.COST_SWIM = 1;
    this.COST_SWIM_START = 2.5;
    this.COST_SWIM_EXIT = 2.5;
    this.COST_CLIMB = 1;
    this.COST_CRAWL = 1.6;
    this.COST_LADDER = 2;
    this.COST_PARKOUR = 2.5; // ian
    this.COST_DIAGONAL = Math.SQRT2;
  }

  generate(cardinalDirections, origin, neighbors, end = null) {
    // To be implemented in subclasses
  }

  log(...args) {
    if (this.config.debugMoves) console.log(`[Move:${this.name}]`, ...args);
  }

  setValues(bot, config, manager, node = null, searchContext = null) {
    this._blockCache = new Map(); // Reset cache for new move generation
    this.bot = bot;
    this.mcData = bot.registry;
    this.manager = manager;
    this.config = config;
    this.node = node; // keep the Cell (or null).
    this.virtualBlocks = new Map();
    this.searchContext = searchContext;
  }

  bestHarvestTool(node) {
    const block = this.getBlock(node);
    if (!block) return null;
    if (digTimeCache.has(block.name)) return digTimeCache.get(block.name);

    const toolAndTime = bestHarvestTool(this.bot, block);
    if (!toolAndTime) return null;
    digTimeCache.set(block.name, toolAndTime);
    return toolAndTime;
  }

  // === Inventory / Block Checks ===

  hasScaffoldingBlocks() {
    const blocks = this.config.disposableBlocks;
    return this.bot.inventory
      .items()
      .some((item) => blocks.includes(item.name));
  }

  scaffoldingLeft() {
    const blocks = this.config.disposableBlocks;
    return this.bot.inventory
      .items()
      .reduce(
        (sum, item) => sum + (blocks.includes(item.name) ? item.count : 0),
        0,
      );
  }

  hasPickaxe() {
    return this.bot.inventory
      .items()
      .some((item) => item.name.includes("pickaxe"));
  }

  canAffordPlacement(placementCount = 1) {
    if (!this.node) return true; // No tracking yet, allow it

    const totalUsed = (this.node.scaffoldingUsed || 0) + placementCount;
    const available = this.scaffoldingLeft();

    return totalUsed <= available;
  }

  getBlock(pos) {
    // Check virtual blocks first - use node's overlay if available
    const virtuals = this.node?.virtualBlocks || this.virtualBlocks;
    // console.log(pos);
    if (virtuals && virtuals.has(pos.toStringNoDir())) {
      const state = virtuals.get(pos.toStringNoDir());
      if (state === "air") return this.mcData.blocksByName["air"];
      if (state === "placed") return this.mcData.blocksByName["stone"];
    }

    const block = this.bot.blockAt(pos);
    if (!block) this.searchContext?.recordUnknown(pos);
    return block;
  }

  canPlaceBlock(pos) {
    const offsets = [
      [0, -1, 0],
      [1, 0, 0],
      [-1, 0, 0],
      [0, 0, 1],
      [0, 0, -1],
    ];
    return offsets.some(([dx, dy, dz]) => this.isSolid(pos.offset(dx, dy, dz)));
  }

  getCollisionShapes(block) {
    if (Array.isArray(block?.shapes)) {
      return block.shapes.filter(
        (shape) => Array.isArray(shape) && shape.length >= 6,
      );
    }

    return block?.boundingBox === "block" ? [[0, 0, 0, 1, 1, 1]] : [];
  }

  getMaxY(node) {
    const block = this.getBlock(node);
    return this.getCollisionShapes(block).reduce(
      (maxY, shape) => Math.max(maxY, shape[4]),
      0,
    );
  }

  isAir(pos) {
    const block = this.getBlock(pos);
    if (!block) return false;
    return (
      block.boundingBox === "empty" &&
      !this.isWater(pos) &&
      !this.isLava(pos) &&
      !this.isScaffolding(pos)
    );
  }

  isSolid(pos) {
    const block = this.getBlock(pos);
    return (
      !!block &&
      block.boundingBox === "block" &&
      this.getCollisionShapes(block).length > 0
    );
  }

  isTrapdoor(node) {
    const block = this.getBlock(node);

    if (!block) return false;

    return block.name.includes("trapdoor") && block.name !== "iron_trapdoor";
  }

  isTopTrapdoor(node) {
    const block = this.getBlock(node);

    if (!block) return false;

    return this.isTrapdoor(node) && block.getProperties().half === "top";
  }

  isBottomTrapdoor(node) {
    const block = this.getBlock(node);

    if (!block) return false;

    return this.isTrapdoor(node) && block.getProperties().half === "bottom";
  }

  isSpaceClear(node, height) {
    const halfWidth = this.bot.physics?.playerHalfWidth ?? 0.3;
    const minX = node.x - halfWidth;
    const maxX = node.x + halfWidth;
    const minY = node.y;
    const maxY = node.y + height;
    const minZ = node.z - halfWidth;
    const maxZ = node.z + halfWidth;
    const epsilon = 1e-7;

    for (let x = Math.floor(minX); x <= Math.floor(maxX - epsilon); x++) {
      for (let y = Math.floor(minY); y <= Math.floor(maxY - epsilon); y++) {
        for (let z = Math.floor(minZ); z <= Math.floor(maxZ - epsilon); z++) {
          const blockPos = new DirectionalVec3(x, y, z, { x: 0, z: 0 });
          const block = this.getBlock(blockPos);
          if (!block) return false;
          if (
            this.isWater(blockPos) &&
            block.name?.includes("lava") &&
            block.name?.includes("scaffolding") &&
            block.name?.includes("fire") &&
            this.config.blocksToStayAway?.includes(block.name)
          ) {
            return false;
          }

          for (const shape of this.getCollisionShapes(block)) {
            const [
              shapeMinX,
              shapeMinY,
              shapeMinZ,
              shapeMaxX,
              shapeMaxY,
              shapeMaxZ,
            ] = shape;
            if (
              minX < x + shapeMaxX - epsilon &&
              maxX > x + shapeMinX + epsilon &&
              minY < y + shapeMaxY - epsilon &&
              maxY > y + shapeMinY + epsilon &&
              minZ < z + shapeMaxZ - epsilon &&
              maxZ > z + shapeMinZ + epsilon
            ) {
              return false;
            }
          }
        }
      }
    }

    return true;
  }

  isWalkable(node) {
    const height =
      this.bot.physics?.playerHeight ?? this.bot.entity?.height ?? 1.8;
    return this.isSpaceClear(node, height);
  }

  isCellClear(node) {
    return this.isSpaceClear(node, 1);
  }

  isScaffolding(node) {
    const block = this.getBlock(node);

    if (!block) return false;

    return block.name.includes("scaffolding");
  }

  isStandable(node) {
    return this.hasSupport(node) && this.isWalkable(node);
  }

  hasSupport(node) {
    const halfWidth = this.bot.physics?.playerHalfWidth ?? 0.3;
    const minX = node.x - halfWidth;
    const maxX = node.x + halfWidth;
    const minZ = node.z - halfWidth;
    const maxZ = node.z + halfWidth;
    const epsilon = 1e-7;
    const minBlockY = Math.floor(node.y) - 1;
    const maxBlockY = Math.floor(node.y);

    for (let x = Math.floor(minX); x <= Math.floor(maxX - epsilon); x++) {
      for (let z = Math.floor(minZ); z <= Math.floor(maxZ - epsilon); z++) {
        for (let y = minBlockY; y <= maxBlockY; y++) {
          const block = this.getBlock(
            new DirectionalVec3(x, y, z, { x: 0, z: 0 }),
          );
          if (!block) continue;
          if (
            this.config.blocksToAvoid?.includes(block.name) &&
            this.config.blocksToStayAway?.includes(block.name) &&
            block.name?.includes("lava") &&
            block.boundingBox !== "block"
          ) {
            continue;
          }

          for (const shape of this.getCollisionShapes(block)) {
            const [minShapeX, , minShapeZ, maxShapeX, maxShapeY, maxShapeZ] =
              shape;
            const overlapsX =
              minX < x + maxShapeX - epsilon && maxX > x + minShapeX + epsilon;
            const overlapsZ =
              minZ < z + maxShapeZ - epsilon && maxZ > z + minShapeZ + epsilon;
            const surfaceY = y + maxShapeY;

            if (
              overlapsX &&
              overlapsZ &&
              Math.abs(surfaceY - node.y) <= epsilon
            ) {
              return true;
            }
          }
        }
      }
    }

    return false;
  }

  findStandablePosition(node, minY, maxY) {
    const halfWidth = this.bot.physics?.playerHalfWidth ?? 0.3;
    const minX = node.x - halfWidth;
    const maxX = node.x + halfWidth;
    const minZ = node.z - halfWidth;
    const maxZ = node.z + halfWidth;
    const epsilon = 1e-7;
    const heights = new Set();
    const minBlockY = Math.floor(minY) - 2;
    const maxBlockY = Math.floor(maxY);

    for (let x = Math.floor(minX); x <= Math.floor(maxX - epsilon); x++) {
      for (let z = Math.floor(minZ); z <= Math.floor(maxZ - epsilon); z++) {
        for (let y = minBlockY; y <= maxBlockY; y++) {
          const block = this.getBlock(
            new DirectionalVec3(x, y, z, { x: 0, z: 0 }),
          );
          for (const shape of this.getCollisionShapes(block)) {
            const shapeMaxY = shape[4];
            const surfaceY = y + shapeMaxY;
            if (surfaceY >= minY - epsilon && surfaceY <= maxY + epsilon) {
              heights.add(surfaceY);
            }
          }
        }
      }
    }

    for (const y of [...heights].sort((a, b) => b - a)) {
      const position = new DirectionalVec3(
        node.x,
        y,
        node.z,
        node.dir ?? { x: 0, z: 0 },
      );
      if (this.isStandable(position)) return position;
    }

    return null;
  }

  isJumpable(node) {
    const block = this.getBlock(node);
    if (!block) return false;
    const above = this.getBlock(node.offset(0, 1, 0));
    const above2 = this.getBlock(node.offset(0, 2, 0));
    return (
      block.boundingBox === "empty" &&
      above.boundingBox === "empty" &&
      above2.boundingBox === "empty" &&
      block.name !== "water" &&
      !this.config.blocksToStayAway.includes(block.name) &&
      !this.isStair(node) &&
      !this.isSlab(node) &&
      !this.isFence(node)
    );
  }

  isBreakable(node) {
    const block = this.getBlock(node);
    if (!block) return false;

    // areaMarked check should still use NodeManager
    if (this.manager.isAreaMarkedNode(node)) return false;

    // Check if block is absolutely unbreakable (bedrock, barriers, etc.)
    if (this.config.unbreakableBlocks?.includes(block.name)) return false;

    // Check if block should be avoided breaking (chests, valuable blocks, etc.)
    if (this.config.blocksToAvoid?.includes(block.name)) return false;

    //Check if the block is soft enough to break with fists if we dont have a pickaxe
    //Most soft blocks have .harvestTools = undefined
    //i feel like just adding breakTime to the cost would be better lwk
    // if (!this.hasPickaxe() && block.harvestTools !== undefined) return false

    // breakable if block is solid and passed all other checks
    return this.isSolid(node);
  }

  // === Block Types ===

  isStair(node) {
    const block = this.getBlock(node);
    return block?.name.includes("stairs");
  }

  isTopStair(node) {
    const block = this.getBlock(node);
    if (!this.isStair(node)) return false;

    return block?.getProperties()?.half === "top";
  }

  isSlab(node) {
    const block = this.getBlock(node);
    return block?.name.includes("slab");
  }

  isHalfSlab(node) {
    const block = this.getBlock(node);
    if (!block?.name.includes("slab")) return false;
    if (!block.shapes) return false;

    if (block?.shapes?.length === 0) return false;

    const shapes = block.shapes;

    for (const shape of shapes) {
      const [minX, minY, minZ, maxX, maxY, maxZ] = shape;

      if (maxY === 0.5) return true;
    }

    return false;
  }

  isFence(node) {
    const block = this.getBlock(node);
    if (!block) return false;
    if (this.isInteractable(node)) return false;
    return ["fence", "wall", "cobblestone_wall"].some((n) =>
      block.name.includes(n),
    );
  }

  isFullBlock(node) {
    const block = this.getBlock(node);
    return this.getCollisionShapes(block).some(
      ([minX, minY, minZ, maxX, maxY, maxZ]) =>
        minX <= 0 &&
        minY <= 0 &&
        minZ <= 0 &&
        maxX >= 1 &&
        maxY >= 1 &&
        maxZ >= 1,
    );
  }

  // === Liquids & Misc ===

  isWater(node) {
    return isWaterLikeBlock(this.getBlock(node));
  }

  isLava(node) {
    return this.getBlock(node)?.name.includes("lava");
  }

  isLeaf(node) {
    return this.getBlock(node)?.name.includes("leaves");
  }

  isSafeLeaf(node) {
    const block = this.getBlock(node);

    if (!block) return false;

    return this.isLeaf(node) && block?.getProperties()?.persistent;
  }

  isClimbable(node) {
    return this.config.climbableBlocks.includes(this.getBlock(node)?.name);
  }

  isInteractable(node) {
    return this.config.interactableBlocks.includes(this.getBlock(node)?.name);
  }

  // === Helpers ===

  makeMovement(position, cost) {
    const pos = new Vec3WithAttr(
      position.x,
      position.y,
      position.z,
      position.attributes,
    );
    pos.cost = cost;
    return pos;
  }

  forward(amount = 1, node = null, attributes) {
    return (node ?? this.origin).forward(amount, attributes);
  }

  right(amount = 1, node = null, attributes) {
    return (node ?? this.origin).right(amount, attributes);
  }

  left(amount = 1, node = null, attributes) {
    return (node ?? this.origin).left(amount, attributes);
  }

  up(amount = 1, node = null, attributes) {
    return (node ?? this.origin).up(amount, attributes);
  }

  down(amount = 1, node = null, attributes) {
    return (node ?? this.origin).down(amount, attributes);
  }

  offset(dx, dy, dz, node = null) {
    return (node ?? this.origin).offset(dx, dy, dz);
  }

  // === Testing and Introspection Methods ===

  /**
   * Get all cost constants as an object
   * @returns {Object} All cost constants
   */
  getCostConstants() {
    const constants = {};
    for (const key in this) {
      if (key.startsWith("COST_")) {
        constants[key] = this[key];
      }
    }
    return constants;
  }

  /**
   * Get current move state for testing
   * @returns {Object} Current state including config, bot, manager
   */
  getCurrentState() {
    return {
      name: this.name,
      priority: this.priority,
      metadata: this.metadata,
      costs: this.getCostConstants(),
      hasBot: !!this.bot,
      hasConfig: !!this.config,
      hasManager: !!this.manager,
      currentNode: this.node,
      origin: this.origin,
    };
  }

  /**
   * Get move configuration requirements
   * @returns {Object} Required configuration flags
   */
  getConfigRequirements() {
    const requirements = {};
    const methodString = this.generate.toString();

    // Detect common config requirements from method body
    if (methodString.includes("breakBlocks")) requirements.breakBlocks = true;
    if (methodString.includes("placeBlocks")) requirements.placeBlocks = true;
    if (methodString.includes("parkour")) requirements.parkour = true;
    if (methodString.includes("swimming")) requirements.swimming = true;
    if (methodString.includes("fly")) requirements.fly = true;

    return requirements;
  }

  /**
   * Check if this move can run with given configuration
   * @param {Object} config - Test configuration
   * @returns {boolean} Whether move can run
   */
  canRunWithConfig(config) {
    const requirements = this.getConfigRequirements();

    for (const [requirement, needed] of Object.entries(requirements)) {
      if (needed && !config[requirement]) {
        return false;
      }
    }

    return true;
  }
}

function bestHarvestTool(bot, block) {
  if (!block?.digTime) return null;

  const availableTools = bot.inventory.items();
  const effects = bot.entity.effects;

  let fastest = Number.MAX_VALUE;
  let bestTool = null;
  for (const tool of availableTools) {
    const enchants =
      tool && tool.nbt ? nbt.simplify(tool.nbt).Enchantments : [];
    const digTime = block.digTime(
      tool ? tool.type : null,
      false,
      false,
      false,
      enchants,
      effects,
    );
    if (digTime < fastest) {
      fastest = digTime;
      bestTool = tool;
    }
  }

  return { bestTool, digTime: fastest };
}

/**
 * Register moves with enhanced metadata support
 * @param {Array<Move>} moves - Array of move instances
 */
function registerMoves(moves) {
  moveClasses.push(...moves);

  // Enhanced registry with metadata
  for (const move of moves) {
    moveRegistry.set(move.name, {
      instance: move,
      metadata: move.metadata,
    });
  }
}

/**
 * Get all registered moves
 * @returns {Array<Move>} All registered move instances
 */
function getAllMoves() {
  return [...moveClasses];
}

/**
 * Get registered moves by category
 * @param {string} category - Category to filter by
 * @returns {Array<Move>} Moves in the specified category
 */
function getMovesByCategory(category) {
  return [...moveRegistry.values()]
    .filter((entry) => entry.metadata.category === category)
    .map((entry) => entry.instance);
}

/**
 * Get registered moves by tag
 * @param {string} tag - Tag to filter by
 * @returns {Array<Move>} Moves with the specified tag
 */
function getMovesByTag(tag) {
  return [...moveRegistry.values()]
    .filter((entry) => entry.metadata.tags.includes(tag))
    .map((entry) => entry.instance);
}

/**
 * Get move metadata by name
 * @param {string} name - Move class name
 * @returns {MoveMetadata|null} Move metadata or null if not found
 */
function getMoveMetadata(name) {
  const entry = moveRegistry.get(name);
  return entry ? entry.metadata : null;
}

/**
 * Get all move names
 * @returns {Array<string>} All registered move names
 */
function getAllMoveNames() {
  return [...moveRegistry.keys()];
}

/**
 * Get moves that can run with given configuration
 * @param {Object} config - Configuration to check against
 * @returns {Array<Move>} Moves compatible with the configuration
 */
function getCompatibleMoves(config) {
  return [...moveClasses].filter((move) => move.canRunWithConfig(config));
}

function getNeighbors2(node, config, nodemanager, bot, end, searchContext = null) {
  const neighborMap = new Map();

  for (const move of moveClasses) {
    move.setValues(bot, config, nodemanager, node, searchContext);

    move.virtualBlocks = new Map(node.virtualBlocks || []);

    const origin = node.worldPos;
    const generatedNeighbors = [];
    try {
      move.generate(cardinalDirections, origin, generatedNeighbors, end, node);
    } finally {
      move.searchContext = null;
    }

    for (const neighbor of generatedNeighbors) {
      if (
        config.swimming &&
        !neighbor.attributes?.swim &&
        move.isWater(
          new DirectionalVec3(neighbor.x, neighbor.y, neighbor.z, {
            x: 0,
            z: 0,
          }),
        )
      ) {
        continue;
      }

      const hasBreaks = neighbor.attributes?.break?.length > 0;
      const hasPlaces = neighbor.attributes?.place?.length > 0;

      if (hasBreaks || hasPlaces) {
        // Clone parent's overlay and apply changes
        neighbor.virtualBlocks = new Map(node.virtualBlocks || []);

        if (hasBreaks) {
          for (const b of neighbor.attributes.break) {
            neighbor.virtualBlocks.set(b.toStringNoDir(), "air");
          }
        }

        if (hasPlaces) {
          for (const p of neighbor.attributes.place) {
            neighbor.virtualBlocks.set(p.toStringNoDir(), "placed");
          }
        }
      } else {
        // Just reference parent's overlay if no changes
        neighbor.virtualBlocks = new Map(node.virtualBlocks || []);
      }

      const overlay = neighbor.virtualBlocks?.size
        ? JSON.stringify(
            [...neighbor.virtualBlocks.entries()].sort(([a], [b]) =>
              a.localeCompare(b),
            ),
          )
        : "";
      const key = [
        neighbor.x,
        neighbor.y,
        neighbor.z,
        neighbor.attributes?.canStandOnTop ?? true,
        Boolean(neighbor.attributes?.isCrawling),
        neighbor.attributes?.place?.length ?? 0,
        overlay,
      ].join("|");
      const existing = neighborMap.get(key);

      if (!existing || neighbor.cost < existing.cost) {
        neighborMap.set(key, neighbor);
      }
    }
  }

  return Array.from(neighborMap.values());
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

module.exports = {
  getNeighbors2,
  Move,
  digTimeCache,
  registerMoves,
  DirectionalVec3,
  clamp,
  getAllMoves,
  getMovesByCategory,
  getMovesByTag,
  getMoveMetadata,
  getAllMoveNames,
  getCompatibleMoves,
  moveRegistry,
  moveClasses,
  Vec3WithAttr,
};

requireDir("./");
