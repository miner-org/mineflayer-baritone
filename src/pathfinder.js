const { Vec3 } = require("vec3");
const { getNeighbors2, digTimeCache } = require("./movement");
const { MinHeap } = require("./heap");
const { PathCache } = require("./pathCache");
const { isWaterLikeBlock } = require("./water");

const H_TIE_EPSILON = 0.05;
const SEGMENT_COEFFICIENTS = [1.5, 2, 2.5, 3, 4, 5, 10];

/**
 * @param {{ x: number, y: number, z: number }} node
 * @returns {string}
 */
function posHash(node) {
  const x = Math.round(node.x * 2);
  const y = Math.round(node.y * 16);
  const z = Math.round(node.z * 2);
  return `${x},${y},${z}`;
}

/**
 * Search states at the same position can have different available moves.
 * @param {object} node
 * @param {number} [scaffoldingUsed=node.scaffoldingUsed]
 * @returns {string}
 */
function searchHash(node, scaffoldingUsed = node.scaffoldingUsed ?? 0) {
  const virtualBlocks = node.virtualBlocks;
  const overlay = virtualBlocks?.size
    ? JSON.stringify(
        [...virtualBlocks.entries()].sort(([a], [b]) => a.localeCompare(b)),
      )
    : "";
  const canStandOnTop =
    node.canStandOnTop ?? node.attributes?.canStandOnTop ?? true;
  const isCrawling = Boolean(node.attributes?.isCrawling);

  return `${posHash(node)}|${scaffoldingUsed}|${canStandOnTop ? 1 : 0}|${isCrawling ? 1 : 0}|${overlay}`;
}
/**
 * @param {{ x: number, y: number, z: number, dir?: { x: number, z: number } }} node
 * @returns {string}
 */
function defaultHash(node) {
  const x = node.x | 0;
  const y = node.y | 0;
  const z = node.z | 0;
  const dx = node.dir?.x ?? 0;
  const dz = node.dir?.z ?? 0;
  // Map dir component (-1..1) to 0..2, then encode as a single digit 0..8
  const dirKey = (dx + 1) * 3 + (dz + 1);
  return `${x},${y},${z},${dirKey}`;
}

class NodeManager {
  constructor() {
    /** @type {Map<string, string>} posHash → attribute */
    this.markedNodes = new Map();
  }

  /** @param {{ x:number, y:number, z:number }} node @param {string} attribute */
  markNode(node, attribute) {
    this.markedNodes.set(posHash(node), attribute);
  }

  /** @param {Array<{ x:number, y:number, z:number }>} nodes @param {string} attribute */
  markNodes(nodes, attribute) {
    for (const node of nodes) this.markNode(node, attribute);
  }

  /** @param {{ x:number, y:number, z:number }} node */
  unmarkNode(node) {
    this.markedNodes.delete(posHash(node));
  }

  /** @param {{ x:number, y:number, z:number }} node @returns {boolean} */
  isNodeMarked(node) {
    return this.markedNodes.has(posHash(node));
  }

  /** @param {{ x:number, y:number, z:number }} node @returns {string | undefined} */
  getNodeAttribute(node) {
    return this.markedNodes.get(posHash(node));
  }

  /** @param {{ x:number, y:number, z:number }} node @returns {boolean} */
  isNodeBroken(node) {
    return this.getNodeAttribute(node) === "broken";
  }

  /** @param {{ x:number, y:number, z:number }} node @returns {boolean} */
  isNodePlaced(node) {
    return this.getNodeAttribute(node) === "placed";
  }

  /** @param {{ x:number, y:number, z:number }} node @returns {boolean} */
  isAreaMarkedNode(node) {
    return this.getNodeAttribute(node) === "areaMarked";
  }
}

class Cell {
  /**
   * @param {Vec3 | null} [worldPos]
   * @param {number} [cost=0]
   */
  constructor(worldPos, cost = 0) {
    /** @type {Vec3 | null} */
    this.worldPos = worldPos ?? null;
    this.direction = { x: 0, z: 0 };
    this.gCost = 0;
    this.hCost = 0;
    this.fCost = 0;
    /** @type {number} */
    this.cost = cost;
    /** @type {Cell | null} */
    this.parent = null;
    /** @type {Object} */
    this.attributes = {};
    /**
     * Name of the move class that produced this node.
     * @type {string}
     */
    this.moveName = "";
  }

  /**
   * @param {Vec3} offset
   * @returns {Cell}
   */
  add(offset) {
    return new Cell(this.worldPos.add(offset), this.cost);
  }

  /**
   * @param {Cell} other
   * @returns {boolean}
   */
  equals(other) {
    if (!(other instanceof Cell)) return false;
    if (!this.worldPos || !other.worldPos) return false;
    return (
      this.worldPos.x === other.worldPos.x &&
      this.worldPos.y === other.worldPos.y &&
      this.worldPos.z === other.worldPos.z
    );
  }
}

/**
 * @param {{ x:number, y:number, z:number }} a
 * @param {{ x:number, y:number, z:number }} b
 * @returns {number}
 */
function manhattanDistance(a, b) {
  const dx = Math.abs(a.x - b.x);
  const dy = Math.abs(a.y - b.y);
  const dz = Math.abs(a.z - b.z);
  return dx + dz + dy * 0.95;
}

/**
 * @param {{ x:number, y:number, z:number }} a
 * @param {{ x:number, y:number, z:number }} b
 * @returns {number}
 */
function euclideanDistance(a, b) {
  const dx = Math.abs(a.x - b.x);
  const dy = Math.abs(a.y - b.y);
  const dz = Math.abs(a.z - b.z);
  return Math.sqrt(dx * dx + dz * dz) + dy;
}

function someHcost(a, b) {
  const dx = Math.abs(a.x - b.x);
  const dy = Math.abs(a.y - b.y);
  const dz = Math.abs(a.z - b.z);

  const COST_ORTHO = 1;
  const COST_DIAG_2D = Math.SQRT2;
  const COST_VERT = 1.5;
  const COST_DIAG_3D = Math.sqrt(1 + 1 + COST_VERT ** 2);

  const flatDiag = Math.min(dx, dz);
  const flatStraight = Math.max(dx, dz) - flatDiag;

  const diag3D = Math.min(flatDiag, dy);
  const diag2DOnly = flatDiag - diag3D;
  const vertOnly = dy - diag3D;

  return (
    diag3D * COST_DIAG_3D +
    diag2DOnly * COST_DIAG_2D +
    flatStraight * COST_ORTHO +
    vertOnly * COST_VERT
  );
}

function someHcost2(a, b) {
  const dx = Math.abs(a.x - b.x);
  const dz = Math.abs(a.z - b.z);
  const dy = b.y - a.y; // signed: direction matters if up/fall costs ever diverge

  const COST_ORTHO = 1;
  const COST_DIAGONAL = Math.SQRT2;
  const COST_VERT = 1.5;

  const V = Math.abs(dy);
  const D = Math.min(dx, dz); // horizontal units coverable diagonally
  const S = Math.max(dx, dz) - D; // leftover straight-only horizontal units

  // Pair vertical moves with diagonal horizontal first (most expensive to "save"),
  // then with straight horizontal, then whatever's left is pure vertical.
  const vertWithDiag = Math.min(D, V);
  const vertLeft = V - vertWithDiag;
  const vertWithStraight = Math.min(S, vertLeft);

  const remainingD = D - vertWithDiag;
  const remainingS = S - vertWithStraight;

  return V * COST_VERT + remainingD * COST_DIAGONAL + remainingS * COST_ORTHO;
}

/**
 * @param {{ x:number, y:number, z:number }} a
 * @param {{ x:number, y:number, z:number }} b
 * @returns {number}
 */
function hCost(a, b) {
  // return manhattanDistance(a, b);
  return someHcost2(a, b);
}

/**
 * @param {{ x:number, y:number, z:number }} a
 * @param {{ x:number, y:number, z:number }} b
 * @param {object} config
 * @returns {number}
 */
function distanceToSegment(point, start, end) {
  const lineX = end.x - start.x;
  const lineY = end.y - start.y;
  const lineZ = end.z - start.z;
  const lengthSquared = lineX ** 2 + lineY ** 2 + lineZ ** 2;

  if (lengthSquared === 0) return euclideanDistance(point, start);

  const projection =
    ((point.x - start.x) * lineX +
      (point.y - start.y) * lineY +
      (point.z - start.z) * lineZ) /
    lengthSquared;
  const t = Math.max(0, Math.min(1, projection));
  const nearest = {
    x: start.x + t * lineX,
    y: start.y + t * lineY,
    z: start.z + t * lineZ,
  };

  return Math.hypot(
    point.x - nearest.x,
    point.y - nearest.y,
    point.z - nearest.z,
  );
}

function searchHeuristic(a, b, config, start) {
  if (!config.greedy) return hCost(a, b);
  return euclideanDistance(a, b) + 4 * distanceToSegment(a, start, b);
}

/**
 * @param {number} gCost
 * @param {number} hCost
 * @param {object} config
 * @returns {number}
 */
function scoreNode(gCost, hCost, config) {
  if (config.greedy) return hCost;
  return gCost + (config.hWeight ?? 1.0) * hCost;
}

/**
 * @param {Cell} a
 * @param {Cell} b
 * @returns {number}
 */
function compare(a, b, greedy = false) {
  if (greedy) {
    if (a.hCost !== b.hCost) return a.hCost - b.hCost;
    return b.gCost - a.gCost;
  }

  if (Math.abs(a.fCost - b.fCost) <= H_TIE_EPSILON) {
    return a.hCost - b.hCost;
  }
  return a.fCost - b.fCost;
}

/**
 * @param {Cell} node
 * @returns {Cell[]}
 */
function reconstructPath(node, config, bot) {
  const path = [];
  while (node) {
    path.push(node);
    node = node.parent;
  }
  path.reverse();
  return path;
}

function isWithinWorldHeight(pos, bot) {
  const minY = bot.game?.minY;
  const height = bot.game?.height;
  return (
    !Number.isFinite(minY) ||
    !Number.isFinite(height) ||
    (pos.y >= minY && pos.y < minY + height)
  );
}

function isFlowingWater(block) {
  if (block?.name === "flowing_water") return true;
  return (
    block?.name === "water" &&
    (block.getProperties?.()?.level ?? 0) > 0
  );
}

function isSafeSegmentEndpoint(node, bot, recordUnknown) {
  const pos = node.worldPos;
  const feet = bot.blockAt(pos);
  const headPos = pos.offset(0, 1, 0);
  const head = bot.blockAt(headPos);
  if (!feet || !head) {
    if (!feet) recordUnknown(pos);
    if (!head) recordUnknown(headPos);
    return false;
  }
  if (isWaterLikeBlock(head)) return false;
  if (isFlowingWater(feet) || isFlowingWater(head)) return false;

  const belowPos = pos.offset(0, -1, 0);
  const below = isWithinWorldHeight(belowPos, bot)
    ? bot.blockAt(belowPos)
    : null;
  if (
    isWithinWorldHeight(belowPos, bot) &&
    !below
  ) {
    recordUnknown(belowPos);
    return false;
  }
  if (isFlowingWater(below) || below?.name === "bubble_column") {
    return false;
  }
  if (
    feet.name === "bubble_column" ||
    head.name === "bubble_column" ||
    below?.name === "bubble_column"
  ) {
    return false;
  }

  for (const [dx, dy, dz] of [
    [1, 0, 0],
    [-1, 0, 0],
    [0, 0, 1],
    [0, 0, -1],
    [0, 1, 0],
    [0, -1, 0],
  ]) {
    const adjacent = pos.offset(dx, dy, dz);
    if (!isWithinWorldHeight(adjacent, bot)) continue;
    const block = bot.blockAt(adjacent);
    if (!block) {
      recordUnknown(adjacent);
      return false;
    }
    if (
      block.name?.includes("lava") ||
      block.name === "bubble_column"
    ) {
      return false;
    }
  }

  return true;
}

function makeSearchResult(type, path, details = {}) {
  return {
    type,
    path,
    frontierChunks: details.frontierChunks ?? new Set(),
    ...details,
  };
}

/**
 * @param {Vec3} start - Bot's current world position
 * @param {Vec3} endPos - Resolved goal position (used for heuristic)
 * @param {import("./goal").Goal} goal - Goal object
 * @param {import("mineflayer").Bot} bot
 * @param {(pos: Vec3) => boolean} endFunc - Returns true when a position satisfies the goal
 * @param {object} config - AshFinderConfig instance
 * @param {{
 *   excludedPositions?: Vec3[],
 *   primaryTimeoutMs?: number,
 *   failureTimeoutMs?: number,
 *   maxFrontierHits?: number,
 *   minSegmentBlocks?: number,
 *   startNode?: Cell,
 *   preferredPath?: Cell[],
 *   signal?: AbortSignal,
 * }} [options={}]
 * @param {boolean} [debug=false]
 * @param {object | null} [searchController=null]
 * @returns {Promise<
 *   | { type: "GOAL", path: Cell[], frontierChunks: Set<string> }
 *   | { type: "SEGMENT", reason: "TIMEOUT" | "LOAD_BOUNDARY", path: Cell[], frontierChunks: Set<string> }
 *   | { type: "FAILURE", reason: string, path: [], frontierChunks: Set<string> }
 *   | { type: "CANCELLED", path: [], frontierChunks: Set<string> }
 * >}
 */
async function Astar(
  start,
  endPos,
  goal,
  bot,
  endFunc,
  config,
  options = {},
  debug = false,
  searchController = null,
) {
  const optionsSignal = options.signal ?? searchController?.signal;
  const primaryTimeoutMs = Math.max(
    0,
    options.primaryTimeoutMs ??
      config.primaryTimeoutMs ??
      config.thinkTimeout ??
      30_000,
  );
  const failureTimeoutMs = Math.max(
    0,
    options.failureTimeoutMs ??
      config.failureTimeoutMs ??
      config.thinkTimeout ??
      30_000,
  );
  const maxFrontierHits = Math.max(
    0,
    options.maxFrontierHits ?? config.maxFrontierHits ?? 50,
  );
  const minSegmentBlocks = Math.max(
    0,
    options.minSegmentBlocks ?? config.minSegmentBlocks ?? 5,
  );
  const segmentCoefficients =
    options.segmentCoefficients ?? SEGMENT_COEFFICIENTS;
  const preferredPathHashes = new Set(
    (options.preferredPath ?? []).map((node) =>
      posHash(node.worldPos ?? node),
    ),
  );
  const frontierChunks = new Set();
  const searchContext = { currentNode: null };
  searchContext.recordUnknown = (pos) => {
    if (!isWithinWorldHeight(pos, bot)) return;
    if (searchContext.currentNode) {
      searchContext.currentNode.touchesUnloaded = true;
    }
    frontierChunks.add(
      `${Math.floor(pos.x / 16)},${Math.floor(pos.z / 16)}`,
    );
  };

  const startSource = options.startNode?.worldPos ?? start;
  const startPos = new Vec3(
    Math.floor(startSource.x) + 0.5,
    Math.round(startSource.y * 16) / 16,
    Math.floor(startSource.z) + 0.5,
  );

  const excludedPositions = (options?.excludedPositions ?? []).map((pos) =>
    pos.floored().offset(0.5, 0, 0.5),
  );

  /** @type {Map<string, Cell>} posHash → Cell */
  const openMap = new Map();
  /** @type {Set<string>} */
  const closedSet = new Set();
  const closedNodes = new Map();
  const nodemanager = new NodeManager();

  digTimeCache.clear();

  nodemanager.markNodes(excludedPositions, "areaMarked");

  const startNode = new Cell(startPos);
  startNode.gCost = 0;
  startNode.hCost = searchHeuristic(startPos, endPos, config, startPos);
  startNode.fCost = scoreNode(startNode.gCost, startNode.hCost, config);
  startNode.virtualBlocks = new Map(options.startNode?.virtualBlocks ?? []);
  startNode.scaffoldingUsed = options.startNode?.scaffoldingUsed ?? 0;
  startNode.attributes = { ...(options.startNode?.attributes ?? {}) };
  startNode.canStandOnTop = options.startNode?.canStandOnTop ?? true;

  const startHash = posHash(startNode);
  openMap.set(startHash, startNode);

  const openHeap = new MinHeap((a, b) => compare(a, b, config.greedy));
  const queueVersions = new WeakMap();
  const enqueueOpen = (node, hash) => {
    const version = (queueVersions.get(node) ?? 0) + 1;
    queueVersions.set(node, version);
    openHeap.push({
      node,
      hash,
      version,
      gCost: node.gCost,
      hCost: node.hCost,
      fCost: node.fCost,
    });
  };
  enqueueOpen(startNode, startHash);

  // const { checkHeuristicConsistency } = require("./checkHeuristicConsistency");

  // const report = checkHeuristicConsistency({
  //   hCost,
  //   getNeighbors2,
  //   startPos,
  //   endPos,
  //   config,
  //   nodemanager,
  //   bot,
  //   samples: 2000,
  // });
  // console.log(report.summary());

  // if (options.warmNodes) {
  //   const warmed = reattachWarmNodes(
  //     options.warmNodes,
  //     startPos,
  //     config,
  //     nodemanager,
  //     bot,
  //     endPos,
  //   );
  //   for (const [hash, cell] of warmed) {
  //     if (closedSet.has(hash)) continue;
  //     openMap.set(hash, cell);
  //     openHeap.push(cell);
  //   }
  // }

  const bestSegmentByCoefficient = new Map(
    segmentCoefficients.map((coefficient) => [
      coefficient,
      { node: null, score: Infinity },
    ]),
  );
  let hasUsableSegment = false;
  let primaryStartTime = null;
  let frontierHits = 0;

  let iteration = 0;
  /** "cx,cz" keys for every chunk that was expanded during this search. */
  const visitedChunks = new Set();

  if (searchController) {
    searchController.openMap = openMap;
    searchController.nodemanager = nodemanager;
    searchController.active = true;
    searchController.prunedHashes = new Set();

    searchController.applyVirtual = (posKey, state) => {
      const openNodes = [...openMap.values()];
      openMap.clear();
      for (const cell of openNodes) {
        cell.virtualBlocks = cell.virtualBlocks || new Map();
        cell.virtualBlocks.set(posKey, state);

        const hash = posHash(cell);
        const existing = openMap.get(hash);
        if (existing && existing.gCost <= cell.gCost) continue;

        openMap.set(hash, cell);
        enqueueOpen(cell, hash);
      }
    };

    searchController.prune = (positions) => {
      for (const pos of positions) {
        searchController.prunedHashes.add(posHash(pos));
      }
    };
  }

  const startTime = performance.now();
  let lastYield = performance.now();
  const collectSegmentCandidate = (node) => {
    if (
      node === startNode ||
      node.worldPos.distanceTo(startPos) < minSegmentBlocks ||
      !isSafeSegmentEndpoint(node, bot, searchContext.recordUnknown)
    ) {
      return;
    }

    if (!hasUsableSegment) primaryStartTime = performance.now();
    hasUsableSegment = true;
    for (const coefficient of segmentCoefficients) {
      const score =
        node.hCost + node.gCost / coefficient;
      const best = bestSegmentByCoefficient.get(coefficient);
      if (best && score < best.score) {
        bestSegmentByCoefficient.set(coefficient, { node, score });
      }
    }
  };
  const finishSegment = (reason) => {
    for (const coefficient of segmentCoefficients) {
      const node = bestSegmentByCoefficient.get(coefficient)?.node;
      if (!node) continue;
      return makeSearchResult(
        "SEGMENT",
        reconstructPath(node, config, bot),
        {
          reason,
          bestNode: node,
          frontierChunks: new Set(frontierChunks),
          frontierHits,
          iterations: iteration,
          exploredNodes: closedSet.size,
          remainingNodes: openMap.size,
          cost: node.gCost,
        },
      );
    }

    return makeSearchResult("FAILURE", [], {
      reason: "NO_USABLE_SEGMENT",
      frontierChunks: new Set(frontierChunks),
      frontierHits,
      iterations: iteration,
      exploredNodes: closedSet.size,
      remainingNodes: openMap.size,
    });
  };

  try {
    while (openHeap.size() > 0) {
      if (optionsSignal?.aborted || searchController?.cancelled) {
        return makeSearchResult("CANCELLED", [], {
          reason: "ABORTED",
          frontierChunks: new Set(frontierChunks),
        });
      }

      iteration++;

      if (performance.now() - lastYield >= 16) {
        await new Promise((r) => setTimeout(r, 0));
        lastYield = performance.now();
      }

      // Pop the lowest-f node, discarding stale heap entries.
      let currentNode = null;
      let currentHash = null;
      while (true) {
        const popped = openHeap.pop();
        if (!popped) break;
        if (
          openMap.get(popped.hash) === popped.node &&
          queueVersions.get(popped.node) === popped.version
        ) {
          currentNode = popped.node;
          currentHash = popped.hash;
          break;
        }
        // Stale entry — skip.
      }

      if (!currentNode) break;

      openMap.delete(currentHash);
      closedSet.add(currentHash);
      closedNodes.set(currentHash, currentNode);
      searchContext.currentNode = currentNode;
      visitedChunks.add(
        `${currentNode.worldPos.x >> 4},${currentNode.worldPos.z >> 4}`,
      );

      if (debug) {
        const distToGoal = currentNode.worldPos.distanceTo(endPos);
        const focusPhase = Math.min(1, Math.max(0, 1 - distToGoal / 15));
        const color = focusPhase < 0.5 ? "0.0,0.6,1.0" : "0.6,1.0,0.0";

        bot.chat(
          `/particle dust{color:[${color}],scale:1} ` +
            `${currentNode.worldPos.x} ${currentNode.worldPos.y} ${currentNode.worldPos.z} 0.1 0.1 0.1 1 4 force`,
        );
      }

      if (currentNode.canStandOnTop && endFunc(currentNode.worldPos)) {
        return makeSearchResult(
          "GOAL",
          reconstructPath(currentNode, config, bot),
          {
            cost: currentNode.gCost,
            frontierChunks: new Set(frontierChunks),
            openMap,
            visitedChunks,
            closedNodes,
            iterations: iteration,
          },
        );
      }

      collectSegmentCandidate(currentNode);

      const neighbors = getNeighbors2(
        currentNode,
        config,
        nodemanager,
        bot,
        endPos,
        searchContext,
      );

      for (const n of neighbors) {
        const neighborPos = new Vec3(n.x, n.y, n.z);
        if (!isWithinWorldHeight(neighborPos, bot)) continue;
        if (!bot.blockAt(neighborPos)) {
          searchContext.recordUnknown(neighborPos);
          continue;
        }

        _processNeighbor(
          currentNode,
          n,
          openMap,
          openHeap,
          closedSet,
          closedNodes,
          endPos,
          startPos,
          config,
          enqueueOpen,
          preferredPathHashes,
        );
      }

      if (currentNode.touchesUnloaded) {
        frontierHits++;
        if (frontierHits > maxFrontierHits) {
          return finishSegment("LOAD_BOUNDARY");
        }
      }

      const timeoutMs = hasUsableSegment
        ? primaryTimeoutMs
        : failureTimeoutMs;
      const timeoutStartTime = hasUsableSegment
        ? primaryStartTime
        : startTime;
      if (performance.now() - timeoutStartTime >= timeoutMs) {
        return hasUsableSegment
          ? finishSegment("TIMEOUT")
          : makeSearchResult("FAILURE", [], {
              reason: "TIMEOUT",
              frontierChunks: new Set(frontierChunks),
              frontierHits,
              iterations: iteration,
              exploredNodes: closedSet.size,
              remainingNodes: openMap.size,
            });
      }
    }

    if (optionsSignal?.aborted || searchController?.cancelled) {
      return makeSearchResult("CANCELLED", [], {
        reason: "ABORTED",
        frontierChunks: new Set(frontierChunks),
      });
    }

    if (frontierChunks.size > 0) {
      if (hasUsableSegment) return finishSegment("LOAD_BOUNDARY");
      return makeSearchResult("FAILURE", [], {
        reason: "NO_USABLE_SEGMENT",
        frontierChunks: new Set(frontierChunks),
        frontierHits,
        iterations: iteration,
        exploredNodes: closedSet.size,
        remainingNodes: openMap.size,
      });
    }

    return makeSearchResult("FAILURE", [], {
      reason: "NO_PATH",
      frontierChunks: new Set(),
      exploredNodes: closedSet.size,
      remainingNodes: openMap.size,
      iterations: iteration,
    });
  } finally {
    if (searchController) searchController.active = false;
  }
}

/**
 * @param {Cell} currentNode
 * @param {object} neighborData - Raw neighbour data from getNeighbors2
 * @param {Map<string, Cell>} openMap
 * @param {MinHeap} openHeap
 * @param {Set<string>} closedSet
 * @param {Map<string, Cell>} closedNodes
 * @param {Vec3} end - Goal position (for heuristic)
 * @param {Vec3} startPos
 */
function _processNeighbor(
  currentNode,
  neighborData,
  openMap,
  openHeap,
  closedSet,
  closedNodes,
  end,
  startPos,
  config,
  enqueueOpen,
  preferredPathHashes = new Set(),
) {
  const placesInMove = neighborData.attributes?.place?.length ?? 0;
  const totalScaffoldingUsed = currentNode.scaffoldingUsed + placesInMove;
  const hash = posHash(neighborData, totalScaffoldingUsed);

  const backtrackFactor = preferredPathHashes.has(posHash(neighborData))
    ? 0.9
    : 1;
  const baseMoveCost = neighborData.cost * backtrackFactor;
  const tempG = currentNode.gCost + baseMoveCost;
  const maxReopens = config.maxReopens ?? 3;

  if (closedSet.has(hash)) {
    const closedNode = closedNodes.get(hash);
    const improved = tempG < closedNode.gCost - 1e-9;

    if (!improved) return;

    if ((closedNode.reopenCount ?? 0) >= maxReopens) {
      return;
    }

    closedSet.delete(hash);
    closedNodes.delete(hash);

    closedNode.reopenCount = (closedNode.reopenCount ?? 0) + 1;
    closedNode.gCost = tempG;
    closedNode.hCost = searchHeuristic(
      closedNode.worldPos,
      end,
      config,
      startPos,
    );
    closedNode.fCost = scoreNode(
      closedNode.gCost,
      closedNode.hCost,
      config,
    );
    closedNode.parent = currentNode;
    closedNode.moveName = neighborData.attributes.name;
    closedNode.direction = neighborData.dir;
    closedNode.attributes = neighborData.attributes;
    closedNode.virtualBlocks = neighborData.virtualBlocks;
    closedNode.scaffoldingUsed = totalScaffoldingUsed;
    closedNode.canStandOnTop = neighborData.attributes.canStandOnTop ?? true;

    openMap.set(hash, closedNode);
    enqueueOpen(closedNode, hash);
    return;
  }

  let neighbor = openMap.get(hash);

  if (!neighbor) {
    neighbor = new Cell();
    neighbor.worldPos = new Vec3(
      neighborData.x,
      neighborData.y,
      neighborData.z,
    );
    neighbor.direction = neighborData.dir;
    neighbor.gCost = tempG;
    neighbor.hCost = searchHeuristic(neighbor.worldPos, end, config, startPos);
    neighbor.fCost = scoreNode(neighbor.gCost, neighbor.hCost, config);
    neighbor.parent = currentNode;
    neighbor.moveName = neighborData.attributes.name;
    neighbor.attributes = neighborData.attributes;
    neighbor.virtualBlocks = neighborData.virtualBlocks;
    neighbor.scaffoldingUsed = totalScaffoldingUsed;
    neighbor.canStandOnTop = neighborData.attributes.canStandOnTop ?? true;
    neighbor.reopenCount = 0;

    openMap.set(hash, neighbor);
    enqueueOpen(neighbor, hash);
  } else if (tempG < neighbor.gCost) {
    // Cheaper route found (still open, not closed — no cap applies here,
    // since this isn't a reopen, just a normal relaxation)
    neighbor.gCost = tempG;
    neighbor.hCost = searchHeuristic(neighbor.worldPos, end, config, startPos);
    neighbor.fCost = scoreNode(neighbor.gCost, neighbor.hCost, config);
    neighbor.parent = currentNode;
    neighbor.moveName = neighborData.attributes.name;
    neighbor.direction = neighborData.dir;
    neighbor.attributes = neighborData.attributes;
    neighbor.virtualBlocks = neighborData.virtualBlocks;
    neighbor.scaffoldingUsed = totalScaffoldingUsed;
    neighbor.canStandOnTop = neighborData.attributes.canStandOnTop ?? true;

    enqueueOpen(neighbor, hash);
  }
}

module.exports = {
  Astar,
  Cell,
  NodeManager,
  defaultHash,
  posHash,
  searchHash,
  reconstructPath,
  manhattanDistance,
  euclideanDistance,
  hCost,
};
