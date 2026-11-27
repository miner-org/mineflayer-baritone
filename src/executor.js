const Vec3 = require("vec3").Vec3;
const { Goal } = require("./goal");
const { Cell, posHash } = require("./pathfinder");
const {
  getController,
  simulateUntil,
  getControlState,
  placeBlock,
  autoTool,
  getLookAngles,
  angleDiff,
} = require("./utils");
const { PlayerState } = require("prismarine-physics");
const { isWaterLikeBlock } = require("./water");

const ALL_CONTROLS = [
  "forward",
  "back",
  "left",
  "right",
  "jump",
  "sprint",
  "sneak",
];

class PathExecutor {
  /**
   * @param {import("mineflayer").Bot} bot
   * @param {import("./AshFinder").AshFinderPlugin} ashfinder
   */
  constructor(bot, ashfinder) {
    this.bot = bot;
    /** @type {import("./AshFinder").AshFinderPlugin} */
    this.ashfinder = ashfinder;

    /** @type {Cell[]} */
    this.path = [];
    this.currentIndex = 0;
    this.jumpState = null;
    this.toweringState = { active: false, phase: 0 };
    this.swimmingState = { active: false, sinking: false, floating: false };
    /** @type {false | { phase: string, target: Vec3 }} */
    this.climbingState = false;
    this.interactingDoorState = false;
    this.interactingTrapdoorState = false;
    this.elytraFlyingState = { active: false, gliding: false, liftoff: false };
    this.bridgingState = { active: false, positioning: false, placing: false };
    this.stuckState = { stuck: false, lastNodeTime: Date.now() };

    this.placedNodes = new Set();

    this.executing = false;
    this.partial = false;
    this.goal = null;
    this.pathOptions = null;
    this.segmentType = "GOAL";
    this.segmentReason = null;
    this.frontierChunks = new Set();
    this.frontierWaitingNode = null;
    this.frontierState = null;
    this.frontierTimer = null;
    this.frontierRetryPromise = null;
    this.stalledCycles = 0;
    this.frontierCorrectionPromise = null;
    this.nextPlanPromise = null;
    this.nextPlanResult = null;
    this.nextPlanController = null;

    this.placingState = false;
    this.placing = false;
    this.breakingState = null;
    this.digging = false;
    this.config = bot.ashfinder.config || {};
    this.comingFromSJ = false;

    this.currentPromise = null;
    this.resolveCurrentPromise = null;
    this.rejectCurrentPromise = null;

    this.completionPromise = null;
    this.resolveCompletion = null;
    this.rejectCompletion = null;

    this.movePromise = null;
    this.finalGoal = null;
    this.previousNode = null;
    this.previousGravity = bot.physics.gravity;

    this.isFlying = false;
    this.flyingInterval = null;

    this.closingDoorState = false;
    this.currentWaypoint = null;
    this.waypointTolerance = 3;

    /** Tracks visited positions to help detect stuck state. */
    this.visitedPositions = new Set();

    this.params = {};
    this.handlingEnd = false;
    this.handlingStuck = false;
    this.pathGeneration = 0;

    this.paused = false;
    this.running = false;

    this._startLoop();
  }

  _startLoop() {
    if (this.running) return;
    this.running = true;

    const loop = async () => {
      if (!this.running) return;
      if (!this.paused && !this._ticking) {
        this._ticking = true;
        try {
          await this.tick();
        } catch (error) {
          this._failExecution(error);
        } finally {
          this._ticking = false;
        }
      }
      setTimeout(loop, 15);
    };

    loop();
  }

  _startCompletionPromiseIfNeeded() {
    if (!this.completionPromise) {
      this.completionPromise = new Promise((resolve, reject) => {
        this.resolveCompletion = () => {
          if (this.ashfinder.debug)
            console.log("[PathExecutor] Resolving completion promise");
          resolve();
        };
        this.rejectCompletion = (err) => {
          if (this.ashfinder.debug)
            console.log(
              "[PathExecutor] Rejecting completion promise:",
              err?.message,
            );
          reject(err);
        };
      });
    }
  }

  /**
   * @param {Cell[]} path
   * @param {{
   *   partial?: boolean,
   *   targetGoal?: Goal,
   *   bestNode?: Cell,
   *   pathOptions?: object,
   *   type?: "GOAL" | "SEGMENT" | "FAILURE" | "CANCELLED",
   *   reason?: string,
   *   frontierChunks?: Set<string>,
   * }} [options={}]
   * @returns {Promise<void>} Resolves when the full journey (including replans) completes.
   */
  setPath(path, options = {}) {
    if (!Array.isArray(path)) {
      throw new TypeError("Path must be an array.");
    }

    const {
      partial = false,
      targetGoal = null,
      bestNode = null,
      pathOptions = null,
      type = null,
      reason = null,
      frontierChunks = new Set(),
    } = options;

    this._startCompletionPromiseIfNeeded();

    this._clearFrontierTimer();
    this.nextPlanController?.abort();
    this.nextPlanController = null;
    this.nextPlanPromise = null;
    this.nextPlanResult = null;
    this.frontierCorrectionPromise = null;
    this.pathGeneration++;
    this.path = path;
    this.currentIndex = 0;
    if (this.frontierWaitingNode) {
      this.frontierWaitingNode = null;
      this._setControlState("forward", false);
      this._setControlState("jump", false);
    }
    this.climbingState = false;
    this.segmentType = type ?? (partial ? "SEGMENT" : "GOAL");
    this.segmentReason = reason;
    this.partial = this.segmentType === "SEGMENT";
    this.goal = targetGoal;
    this.params.bestNode = bestNode;
    this.pathOptions = pathOptions;
    this.frontierChunks = frontierChunks;
    this.frontierState = null;
    this.stalledCycles = 0;
    this.executing = true;
    this.handlingEnd = false;
    this.handlingStuck = false;
    this.stuckState = { stuck: false, lastNodeTime: Date.now() };
    this.placedNodes.clear();

    if (this.ashfinder.debug) {
      console.log(
        `[PathExecutor] ${partial ? "Partial" : "Full"} path set (${path.length} nodes) → ${targetGoal}`,
      );
    }

    return this.completionPromise;
  }

  async tick() {
    if (!this.executing) return;
    if (this.frontierWaitingNode) {
      this._maintainFrontierWait();
      return;
    }
    if (this.frontierState) return;
    if (this.handlingEnd) return;
    if (this.handlingStuck) return;
    if (this.closingDoorState) return;

    //some how is is true???
    if (!this.path) {
      this.handlingEnd = true;
      this._onPathEnd();
      return;
    }

    if (this.currentIndex >= this.path.length) {
      this.handlingEnd = true;
      this._onPathEnd();
      return;
    }

    if (this.stuckState.stuck) {
      this.handlingStuck = true;
      this.handleStuck();
      return;
    }

    const node = this.path[this.currentIndex];

    if (this.segmentType === "SEGMENT") this._maybeStartPlanAhead();

    if (this._isActionBusy()) {
      this.stuckState.lastNodeTime = Date.now();
      return;
    }

    if (this._hasReachedNode(node)) {
      this.currentIndex++;
      this.jumpState = false;
      this.toweringState.active = false;
      this.comingFromSJ = false;
      this._clearAllControls();
      this.interactingDoorState = false;
      this.interactingState = { active: false, block: null, oppened: false };
      const nextNode = this.path[this.currentIndex];
      if (!node.attributes?.ladder || !nextNode?.attributes?.ladder) {
        this.climbingState = false;
      }

      // Close doors/gates we just passed through.
      if (
        this.previousNode?.attributes.interact &&
        this.ashfinder.config.closeInteractables &&
        !this.closingDoorState
      ) {
        const block = this.bot.blockAt(this.previousNode.worldPos);
        await this.bot.lookAt(node.worldPos, true);
        this.closingDoorState = true;

        if (block.getProperties().open) {
          await this.bot.activateBlock(block);
          await this.bot.waitForTicks(1);
        }

        this.closingDoorState = false;
      }

      this.previousNode = node;
      this.stuckState.lastNodeTime = Date.now();

      if (this.currentIndex >= this.path.length) {
        this.handlingEnd = true;
        this._onPathEnd();
      }
      return;
    }

    if (this.bot.blockAt(node.worldPos) === null) {
      this._clearAllControls();
      this._enterFrontierWait(
        new Set([
          `${Math.floor(node.worldPos.x / 16)},${Math.floor(
            node.worldPos.z / 16,
          )}`,
        ]),
      );
      return;
    }

    this.updateStuckState();
    await this._executeMove(node);
  }

  updateStuckState() {
    if (this.climbingState?.phase === "climbing") return;
    if (this.climbingState?.phase === "descending") {
      const state = this.climbingState;
      const y = this.bot.entity.position.y;
      if (Math.abs(y - state.lastY) >= 0.05) {
        state.lastY = y;
        this.stuckState.lastNodeTime = Date.now();
      }
    }
    if (this.breakingState?.active) return;
    if (this._isMinorBusy()) return;

    const elapsed = Date.now() - this.stuckState.lastNodeTime;
    if (elapsed >= this.ashfinder.config.stuckTimeout) {
      if (this.ashfinder.debug)
        console.log("[PathExecutor] Stuck detected — replanning");
      this.stuckState.stuck = true;
    }
  }

  triggerReplan(columnCorner) {
    if (this.frontierState !== "WAIT_FRONTIER" || !columnCorner) return false;
    const key = `${Math.floor(columnCorner.x / 16)},${Math.floor(
      columnCorner.z / 16,
    )}`;
    if (!this.frontierChunks.has(key)) return false;

    this._clearFrontierTimer();
    this.stalledCycles = 0;
    this._retryFrontier("chunk");
    return true;
  }

  async handleStuck() {
    const generation = this.pathGeneration;
    this.nextPlanController?.abort();
    this._clearAllControls();
    try {
      const result = await this._generateNextPath();
      if (!this.executing || generation !== this.pathGeneration) return;
      if (result.type === "CANCELLED") {
        this._failExecution(new Error("Path search was cancelled."));
        return;
      }
      if (this._resultMakesProgress(result, this.bot.entity.position)) {
        this._setSearchResult(result);
      } else {
        this._enterFrontierWait(result.frontierChunks);
      }
    } catch (error) {
      console.error("[PathExecutor] Replan failed:", error);
      this._failExecution(error);
    } finally {
      if (generation === this.pathGeneration) this.handlingStuck = false;
    }
  }

  async _onPathEnd() {
    const generation = this.pathGeneration;
    try {
      if (this.segmentType === "GOAL") {
        this._clearAllControls();
        this.resetStates();
        this._resolveCompletion();
        this.executing = false;
        return;
      }

      if (this.nextPlanPromise) {
        this._holdAtCurrentPosition();
        await this.nextPlanPromise;
        if (!this.executing || generation !== this.pathGeneration) return;
      }

      if (
        this.segmentType === "SEGMENT" &&
        !this.nextPlanPromise &&
        !this.nextPlanResult &&
        this.segmentReason === "TIMEOUT"
      ) {
        this._holdAtCurrentPosition();
        const continuation = await this._generateNextPath();
        if (!this.executing || generation !== this.pathGeneration) return;
        if (continuation.type === "CANCELLED") {
          throw new Error("Continuation search was cancelled.");
        }
        if (
          this._resultMakesProgress(continuation, this.bot.entity.position) &&
          this._resultStartsAt(continuation, this.bot.entity.position)
        ) {
          this._setSearchResult(continuation);
          return;
        }
        this._enterFrontierWait(continuation.frontierChunks);
        return;
      }

      const result = this.nextPlanResult;
      this.nextPlanResult = null;
      if (result?.error) throw result.error;
      if (result?.type === "CANCELLED") {
        throw new Error("Plan-ahead search was cancelled.");
      }
      if (
        result &&
        this._resultMakesProgress(result, this.bot.entity.position) &&
        this._resultStartsAt(result, this.bot.entity.position)
      ) {
        this._setSearchResult(result);
        return;
      }

      this._enterFrontierWait(result?.frontierChunks ?? this.frontierChunks);
    } catch (error) {
      console.error("[PathExecutor] Path completion failed:", error);
      this._failExecution(error);
    } finally {
      if (generation === this.pathGeneration) this.handlingEnd = false;
    }
  }

  async _generateNextPath(options = {}) {
    return this.ashfinder.generatePath(this.goal, {
      ...this.pathOptions,
      ...options,
    });
  }

  _maybeStartPlanAhead() {
    if (
      this.nextPlanPromise ||
      this.nextPlanResult ||
      this.segmentType !== "SEGMENT" ||
      !this.path.length
    ) {
      return;
    }

    const remainingTicks = (this.path.length - this.currentIndex) * 10;
    if (remainingTicks > (this.ashfinder.config.planAheadTicks ?? 150)) return;

    const startNode = this.path[this.path.length - 1];
    const controller = new AbortController();
    const generation = this.pathGeneration;
    const promise = this._generateNextPath({
      startNode,
      preferredPath: this.path,
      signal: controller.signal,
    });
    this.nextPlanController = controller;
    this.nextPlanPromise = promise;

    promise
      .then((result) => {
        if (
          !this.executing ||
          generation !== this.pathGeneration ||
          this.nextPlanPromise !== promise
        ) {
          return;
        }
        this.nextPlanPromise = null;
        this.nextPlanController = null;
        this.nextPlanResult = result;
        this._trySplicePlan(result);
      })
      .catch((error) => {
        if (!this.executing || generation !== this.pathGeneration) return;
        console.error("[PathExecutor] Plan-ahead search failed:", error);
        this.nextPlanPromise = null;
        this.nextPlanController = null;
        this.nextPlanResult = {
          type: "FAILURE",
          reason: "SEARCH_ERROR",
          error,
          path: [],
          frontierChunks: this.frontierChunks,
        };
      });
  }

  _trySplicePlan(result) {
    if (
      !["GOAL", "SEGMENT"].includes(result.type) ||
      !this._resultMakesProgress(result, result.path[0]?.worldPos)
    ) {
      return false;
    }

    const nextPath = result.path ?? [];
    if (!nextPath.length) return false;

    if (this.currentIndex >= this.path.length) {
      if (!this._resultStartsAt(result, this.bot.entity.position)) return false;
      this._setSearchResult(result);
      return true;
    }

    const currentIndexes = new Map();
    for (let index = this.currentIndex; index < this.path.length; index++) {
      const key = posHash(this.path[index].worldPos);
      if (!currentIndexes.has(key)) currentIndexes.set(key, index);
    }

    for (let nextIndex = 1; nextIndex < nextPath.length; nextIndex++) {
      const currentIndex = currentIndexes.get(posHash(nextPath[nextIndex].worldPos));
      if (currentIndex === undefined) continue;

      this.path = [
        ...this.path.slice(0, currentIndex + 1),
        ...nextPath.slice(nextIndex + 1),
      ];
      this._adoptResultMetadata(result);
      this.nextPlanResult = null;
      return true;
    }

    const oldEnd = this.path[this.path.length - 1];
    if (posHash(nextPath[0].worldPos) !== posHash(oldEnd.worldPos)) return false;
    const oldEndIndex = this.path.length - 1;
    if (oldEndIndex < this.currentIndex) return false;

    this.path = [...this.path, ...nextPath.slice(1)];
    this._adoptResultMetadata(result);
    this.nextPlanResult = null;
    return true;
  }

  _adoptResultMetadata(result) {
    this.segmentType = result.type;
    this.segmentReason = result.reason ?? null;
    this.partial = result.type === "SEGMENT";
    this.frontierChunks = result.frontierChunks ?? new Set();
    this.stalledCycles = 0;
  }

  _setSearchResult(result) {
    this.setPath(result.path, {
      type: result.type,
      reason: result.reason,
      targetGoal: this.goal,
      pathOptions: this.pathOptions,
      frontierChunks: result.frontierChunks,
    });
  }

  _resultMakesProgress(result, startPosition) {
    if (result.type === "GOAL") return result.path?.length > 0;
    if (result.type !== "SEGMENT" || !result.path?.length || !startPosition) {
      return false;
    }
    const endPosition = result.path[result.path.length - 1].worldPos;
    return (
      endPosition.distanceTo(this.goal.getPosition()) + 0.25 <
      startPosition.distanceTo(this.goal.getPosition())
    );
  }

  _resultStartsAt(result, position) {
    const startNode = result.path?.[0];
    return Boolean(
      startNode &&
        startNode.worldPos.distanceTo(position) <= 1.5,
    );
  }

  _enterFrontierWait(frontierChunks = new Set()) {
    this.nextPlanController?.abort();
    this.nextPlanController = null;
    this.nextPlanPromise = null;
    this.nextPlanResult = null;
    this.frontierChunks = new Set(frontierChunks ?? []);
    this.frontierState = "WAIT_FRONTIER";
    this.handlingEnd = false;
    this.handlingStuck = false;
    this.frontierCorrectionPromise = null;
    this._holdAtCurrentPosition();
    this._scheduleFrontierWatchdog();

    if ([...this.frontierChunks].some((key) => this._isChunkLoaded(key))) {
      this._clearFrontierTimer();
      this._retryFrontier("already-loaded");
    }
  }

  _holdAtCurrentPosition() {
    this._clearAllControls();
    const position = this.bot.entity.position.clone();
    const surfaceNode = {
      worldPos: position,
      attributes: { safeToHold: true, swim: true },
    };
    if (this._isSafeSurfaceHandoff(surfaceNode, position)) {
      this.frontierWaitingNode = surfaceNode;
      this._setControlState("jump", true);
    } else {
      this.frontierWaitingNode = null;
    }
  }

  _scheduleFrontierWatchdog() {
    this._clearFrontierTimer();
    this.frontierTimer = setTimeout(() => {
      if (this.frontierState !== "WAIT_FRONTIER") return;
      this.stalledCycles++;
      if (this.stalledCycles >= (this.ashfinder.config.maxStalledCycles ?? 5)) {
        this._failExecution(new Error("FRONTIER_STALLED"));
        return;
      }
      this._retryFrontier("watchdog");
    }, this.ashfinder.config.frontierWatchdogMs ?? 10_000);
  }

  _clearFrontierTimer() {
    if (this.frontierTimer) clearTimeout(this.frontierTimer);
    this.frontierTimer = null;
  }

  _isChunkLoaded(key) {
    const [chunkX, chunkZ] = key.split(",").map(Number);
    return (
      this.bot.blockAt(
        new Vec3(
          chunkX * 16,
          Math.floor(this.bot.entity.position.y),
          chunkZ * 16,
        ),
      ) !== null
    );
  }

  async _retryFrontier(trigger) {
    if (
      this.frontierState !== "WAIT_FRONTIER" ||
      this.frontierRetryPromise ||
      !this.executing
    ) {
      return;
    }

    this._clearFrontierTimer();
    this.frontierState = "PLANNING";
    const startPosition = this.bot.entity.position.clone();
    const promise = this._generateNextPath();
    this.frontierRetryPromise = promise;
    try {
      const result = await promise;
      if (!this.executing || this.frontierRetryPromise !== promise) return;
      this.frontierRetryPromise = null;
      if (result.type === "CANCELLED") {
        this._failExecution(new Error("Frontier search was cancelled."));
        return;
      }

      this.frontierChunks = result.frontierChunks ?? new Set();
      if (this._resultMakesProgress(result, startPosition)) {
        this.stalledCycles = 0;
        this._setSearchResult(result);
        return;
      }

      if (this.ashfinder.debug) {
        console.log(
          `[PathExecutor] Frontier retry (${trigger}) made no progress`,
        );
      }
      this._enterFrontierWait(this.frontierChunks);
    } catch (error) {
      if (!this.executing || this.frontierRetryPromise !== promise) return;
      this.frontierRetryPromise = null;
      this._failExecution(error);
    }
  }

  _isSafeSurfaceHandoff(node, position = node?.worldPos) {
    if (!position) return false;
    const feet = this.bot.blockAt(position);
    const below = this.bot.blockAt(position.offset(0, -1, 0));
    const head = this.bot.blockAt(position.offset(0, 1, 0));
    if (!(
      feet?.boundingBox === "empty" &&
      below?.name === "water" &&
      (below.getProperties?.()?.level ?? 0) === 0 &&
      feet.name !== "bubble_column" &&
      below.name !== "bubble_column" &&
      head?.boundingBox !== "block" &&
      head &&
      head.name !== "bubble_column" &&
      !isWaterLikeBlock(head)
    )) {
      return false;
    }

    return [
      position.offset(1, 0, 0),
      position.offset(-1, 0, 0),
      position.offset(0, 0, 1),
      position.offset(0, 0, -1),
    ].every((adjacent) => {
      const block = this.bot.blockAt(adjacent);
      return block && !block.name?.includes("lava");
    });
  }

  _maintainFrontierWait() {
    const position = this.bot.entity.position;
    if (
      position.distanceTo(this.frontierWaitingNode.worldPos) > 1.5 ||
      !this._isSafeSurfaceHandoff(this.frontierWaitingNode, position)
    ) {
      this._failExecution(
        new Error("Surface handoff became unsafe while waiting for chunks."),
      );
      return;
    }

    const dx = this.frontierWaitingNode.worldPos.x - position.x;
    const dz = this.frontierWaitingNode.worldPos.z - position.z;
    if (Math.hypot(dx, dz) > 0.15) {
      if (!this.frontierCorrectionPromise) {
        const generation = this.pathGeneration;
        const waitingNode = this.frontierWaitingNode;
        const correction = this.bot
          .lookAt(
            new Vec3(
              this.frontierWaitingNode.worldPos.x,
              position.y,
              this.frontierWaitingNode.worldPos.z,
            ),
            true,
          )
          .then(() => {
            if (
              generation === this.pathGeneration &&
              this.frontierState === "WAIT_FRONTIER" &&
              this.frontierWaitingNode === waitingNode
            ) {
              this._setControlState("forward", true);
            }
          })
          .catch((error) => {
            if (
              generation === this.pathGeneration &&
              this.frontierState === "WAIT_FRONTIER" &&
              this.frontierWaitingNode === waitingNode
            ) {
              this._failExecution(error);
            }
          })
          .finally(() => {
            if (this.frontierCorrectionPromise === correction) {
              this.frontierCorrectionPromise = null;
            }
          });
        this.frontierCorrectionPromise = correction;
      }
    } else {
      this._setControlState("forward", false);
    }
    this._setControlState("jump", true);
  }

  _resolveCompletion() {
    if (this.resolveCompletion) {
      try {
        this.resolveCompletion();
      } finally {
        this._clearCompletion();
      }
    }
  }

  _rejectCompletion(err) {
    if (this.rejectCompletion) {
      try {
        this.rejectCompletion(err);
      } finally {
        this._clearCompletion();
      }
    }
  }

  _failExecution(error) {
    this._clearFrontierTimer();
    this.nextPlanController?.abort();
    this.frontierWaitingNode = null;
    this.frontierState = null;
    this.frontierRetryPromise = null;
    this.frontierCorrectionPromise = null;
    const failure = error instanceof Error ? error : new Error(String(error));
    this.executing = false;
    this.handlingEnd = false;
    this.handlingStuck = false;
    this.pathGeneration++;
    this._rejectCompletion(failure);
    this._clearAllControls();
    this.resetStates();
  }

  _clearCompletion() {
    this.completionPromise = null;
    this.resolveCompletion = null;
    this.rejectCompletion = null;
  }

  /** @param {object} config */
  setConfig(config) {
    this.config = config;
  }

  resetStates() {
    this.placingState = false;
    this.placing = false;
    this.breakingState = null;
    this.digging = false;
    this.isFlying = false;
    this.toweringState = { active: false, phase: 0 };
    this.swimmingState = { active: false, sinking: false, floating: false };
    this.elytraFlyingState = { active: false, gliding: false };
    this.stuckState = { stuck: false, stuckTimer: 0, lastNodeTime: 0 };
    this.climbingState = {};
    this.climbingTarget = null;
    this.interactingState = { active: false, block: null, openned: false };
    this.jumpState = null;
  }

  /**
   * Dispatch the correct movement sub-routine for `node`.
   * @param {Cell} node
   */
  async _executeMove(node) {
    if (this._isActionBusy()) return;

    if (this.ashfinder.debug) {
      showPathParticleEffect(this.bot, node.worldPos, {
        r: 0.1,
        g: 0.5,
        b: 0.4,
      });
      console.log(
        `[PathExecutor] Move: ${node.attributes.name} (cost:${node.attributes.cost})` +
          ` at ${node.worldPos}` +
          ` (places:${node.attributes.place?.length ?? 0}, breaks:${node.attributes.break?.length ?? 0})`,
      );
    }

    const attr = node.attributes;

    // Water takes priority.
    if (this._isInWater() || (attr.swim && !attr.dive)) {
      this._swimTo(node);
      return;
    }

    if (attr.sJump) {
      if (
        attr.place?.length > 0 &&
        !this.placedNodes.has(node.worldPos.toString())
      ) {
        await this._placeBlock(node);
        this.placedNodes.add(node.worldPos.toString());
      }
      if (this.ashfinder.debug) console.log("Sprint jump!");
      await this._sprintJump(node);
    } else if (attr.nJump) {
      if (
        attr.place?.length > 0 &&
        !this.placedNodes.has(node.worldPos.toString())
      ) {
        await this._placeBlock(node);
        this.placedNodes.add(node.worldPos.toString());
      }
      if (attr.break?.length > 0) await this._handleBreakingBlocks(node);

      if (this.breakingState?.active) return;

      if (attr.stair) this._walkTo(node.worldPos);
      if (this.ashfinder.debug) console.log("walk jump!");
      await this._simpleJump(node);
    } else if (attr.ladder) {
      if (attr.descend) await this._startClimbDown(node);
      else if (attr.enter) this._walkTo(node.worldPos);
      else await this._startClimb(node);
    } else if (
      attr.interact &&
      !this.interactingTrapdoorState &&
      attr.interactBlock &&
      attr.isCrawling
    ) {
      await this._handleInteract(node);
    } else if (attr.ascend) {
      if (attr.break?.length > 0) await this._handleBreakingBlocks(node);

      if (
        !this.toweringState.active &&
        !this.placedNodes.has(node.worldPos.toString())
      ) {
        this._clearAllControls();
        await this.jumpAndPlaceBlock(node);
        this._clearAllControls();
      }
    } else if (attr.isFlying) {
      // if (!this.isFlying) await this._startPacketFly();
      await this._flyTo(node);
    } else if (attr.scaffoldingEnter) {
      await this._enterScaffolding(node);
    } else if (attr.scaffoldingUp) {
      if (!this._isCenteredTight(node.worldPos)) {
        this._setControlState("jump", false);
        this._setControlState("sneak", false);
        this._walkTo(node.worldPos);
        return;
      }

      this._setControlState("forward", false);
      this._setControlState("sneak", false);
      this._setControlState("jump", true);
      this.jumpState = true;
    } else if (attr.scaffoldingDown) {
      if (!this._isCenteredTight(node.worldPos)) {
        this._setControlState("sneak", false);
        this._walkTo(node.worldPos);
        return;
      }

      this._setControlState("forward", false);
      this._setControlState("sprint", false);
      this._setControlState("jump", false);
      this._setControlState("sneak", true);
    } else {
      if (
        attr.place?.length > 0 &&
        !this.placedNodes.has(node.worldPos.toString())
      ) {
        if (this._isBridgingMove(node)) {
          await this._safeBridge(node);
        } else {
          await this._placeBlock(node);
        }
        this.placedNodes.add(node.worldPos.toString());
      }

      if (attr.interact && !this.interactingDoorState && attr.interactBlock) {
        // await this._handleInteract(node);
        const block = this.bot.blockAt(node.attributes.interactBlock);
        this.interactingDoorState = true;

        await this.bot.lookAt(block.position, true);
        await this.bot.waitForTicks(1);

        await this.bot.activateBlock(block);
        await this.bot.waitForTicks(2);
      }

      if (attr.break?.length > 0) {
        await this._handleBreakingBlocks(node);
      }
      if (attr.crouch) this._setControlState("sneak", true);
      if (this.breakingState?.active) return;
      if (this.isFlying) this._stopPacketFly();

      this._walkTo(node.worldPos);
    }
  }

  /**
   * Handle trapdoor / door interaction for a node.
   * @param {Cell} node
   */
  async _handleInteract(node) {
    const block = this.bot.blockAt(node.attributes.interactBlock);
    this.interactingTrapdoorState = true;

    try {
      await this.bot.lookAt(block.position, true);
      await this.bot.waitForTicks(1);

      await this.bot.activateBlock(block);
      await this.bot.waitForTicks(2);

      const updated = this.bot.blockAt(block.position);
      const isOpen = updated?.getProperties()?.open;

      if (isOpen) {
        // Horizontal trapdoor — walk under then close.
        this._walkTo(node.worldPos);
        await this.bot.waitForTicks(5);
        this._clearAllControls();
        await this.bot.waitForTicks(2);

        await this.bot.lookAt(block.position, true);
        await this.bot.activateBlock(block);
        await this.bot.waitForTicks(8);
      }
    } catch (err) {
      if (this.ashfinder.debug)
        console.warn("[PathExecutor] Interact failed:", err);
    } finally {
      this.interactingTrapdoorState = false;
    }
  }

  /** @param {Vec3} pos @returns {boolean} */
  _isCentered(pos) {
    const { x, z } = this.bot.entity.position;
    return Math.abs(x - pos.x) <= 0.6 && Math.abs(z - pos.z) <= 0.6;
  }

  /**
   * @param {Vec3} pos @returns {boolean}
   */
  _isCenteredTight(pos) {
    const { x, z } = this.bot.entity.position;
    return Math.abs(x - pos.x) <= 0.3 && Math.abs(z - pos.z) <= 0.3;
  }

  /**
   * @param {Cell} node
   */
  async _enterScaffolding(node) {
    const bot = this.bot;
    const target = node.worldPos;

    if (this._isCenteredTight(target)) {
      this._clearAllControls();
      return;
    }

    bot.lookAt(target.offset(0, 1.6, 0), true);

    this._setControlState("sprint", false);
    this._setControlState("sneak", false);
    this._setControlState("jump", false);
    this._setControlState("forward", true);
  }

  _isActionBusy() {
    if (this.climbingState && typeof this.climbingState === "object") {
      // Positioning phase should keep running; climbing/descending is not "busy".
      return false;
    }
    if (this.climbingState === true) return true;

    return (
      this.placingState ||
      this.breakingState?.active ||
      this.digging ||
      this.toweringState.active ||
      this.interactingTrapdoorState
    );
  }

  _isMinorBusy() {
    const current = this.path[this.currentIndex];
    return current && current.attributes.dive;
  }

  /**
   * @param {Cell} node
   * @param {boolean} [clearStates=true]
   */
  async _placeBlock(node, clearStates = true) {
    const bot = this.bot;
    const blockPlace = getBlockToPlace(bot);

    if (clearStates) this._clearAllControls();
    await bot.waitForTicks(5);

    if (this.placingState) {
      if (this.ashfinder.debug)
        console.warn("[PathExecutor] Already placing blocks — skipping");
      return;
    }

    this.placingState = true;

    for (const poss of node.attributes.place) {
      const vec3 = new Vec3(poss.x, poss.y, poss.z);
      const block = bot.blockAt(vec3);
      if (!block || block.boundingBox !== "empty") continue;

      try {
        // Step back if bot is inside the target space.
        const p = bot.entity.position;
        const inTarget =
          p.x > block.position.x &&
          p.x < block.position.x + 1 &&
          p.y > block.position.y - 0.1 &&
          p.y < block.position.y + 2 &&
          p.z > block.position.z &&
          p.z < block.position.z + 1;

        if (inTarget) {
          this._setControlState("back", true);
          await bot.waitForTicks(2);
          this._setControlState("back", false);
        }

        await equipBlockIfNeeded(bot, blockPlace);
        await placeBlockAtTarget(bot, poss, poss.dir, blockPlace);
      } catch (error) {
        console.error(`[PathExecutor] Error placing block at ${vec3}:`, error);
      }
    }

    this.placingState = false;
  }

  /**
   * Returns true if this node requires bridging over a gap.
   * @param {Cell} node
   * @returns {boolean}
   */
  _isBridgingMove(node) {
    if (!node.attributes.place?.length) return false;

    for (const placePos of node.attributes.place) {
      const blockBelow = this.bot.blockAt(placePos.offset(0, -1, 0));
      if (!blockBelow || blockBelow.boundingBox === "empty") return true;
    }

    return false;
  }

  /**
   * @param {Cell} node
   */
  async _safeBridge(node) {
    const bot = this.bot;
    const blockPlace = getBlockToPlace(bot);

    if (!blockPlace) {
      console.warn("[PathExecutor] No blocks available for bridging");
      return;
    }

    this._clearAllControls();
    await bot.waitForTicks(3);

    if (this.placingState) return;
    this.placingState = true;

    try {
      await equipBlockIfNeeded(bot, blockPlace);

      for (const placePos of node.attributes.place) {
        const targetPos = new Vec3(placePos.x, placePos.y, placePos.z);
        const block = bot.blockAt(targetPos);
        if (!block || block.boundingBox !== "empty") continue;

        const targetBlock = await this._positionAtEdge(
          targetPos,
          node.direction || placePos.dir,
        );

        if (!targetBlock) break;

        // Sneak while placing to avoid falling.
        this._setControlState("sneak", true);
        await bot.waitForTicks(2);

        // Pick best face toward parent.
        const placeDir = node.parent.worldPos
          .clone()
          .minus(targetBlock.position.clone())
          .normalize();

        const faces = [
          { normal: new Vec3(1, 0, 0), offset: new Vec3(1, -0.5, 0.5) },
          { normal: new Vec3(-1, 0, 0), offset: new Vec3(0, -0.5, 0.5) },
          { normal: new Vec3(0, 1, 0), offset: new Vec3(0.5, 1, 0.5) },
          { normal: new Vec3(0, -1, 0), offset: new Vec3(0.5, 0, 0.5) },
          { normal: new Vec3(0, 0, 1), offset: new Vec3(0.5, -0.5, 1) },
          { normal: new Vec3(0, 0, -1), offset: new Vec3(0.5, -0.5, 0) },
        ];

        const bestFace = faces.reduce(
          (best, face) => {
            const dot = placeDir.dot(face.normal);
            return dot > best.dot ? { face, dot } : best;
          },
          { face: faces[3], dot: -Infinity },
        ).face;

        await bot.lookAt(targetPos.clone().add(bestFace.offset), true);
        await bot.waitForTicks(1);

        try {
          await placeBlock(bot, bot.heldItem?.name, targetPos.floored());
          if (this.ashfinder.debug)
            console.log(`[PathExecutor] Bridged at ${targetPos}`);
          await bot.waitForTicks(2);
        } catch (error) {
          console.error(
            `[PathExecutor] Bridge placement error at ${targetPos}:`,
            error,
          );
        }

        this._setControlState("forward", true);
        await bot.waitForTicks(3);
        this._setControlState("forward", false);
      }

      this._setControlState("sneak", false);
    } finally {
      this.placingState = false;
      this._setControlState("sneak", false);
    }
  }

  /**
   * @param {Vec3} targetBlock
   * @param {object} _direction
   * @returns {Promise<object>} The block at the bot's feet after positioning.
   */
  async _positionAtEdge(targetBlock, _direction) {
    const bot = this.bot;

    await bot.lookAt(targetBlock.offset(0, 1.5, 0));

    this._setControlState("sneak", true);
    this._setControlState("forward", true);

    let blockAtFeet;
    do {
      const pos = bot.entity.position;
      blockAtFeet = bot.blockAt(pos.floored().offset(0, -1, 0));
      await bot.waitForTicks(1);
    } while (blockAtFeet?.boundingBox !== "empty");

    return blockAtFeet;
  }

  async _handleBreakingBlocks(node) {
    if (this.breakingState?.active) return;

    const bot = this.bot;
    const breakNodes = node.attributes.break;
    if (!breakNodes?.length) return;

    this._clearAllControls();

    this.breakingState = {
      active: true,
      toBreak: breakNodes.length,
      broken: 0,
    };

    try {
      for (const pos of breakNodes) {
        const block = bot.blockAt(pos);
        if (!block || block.boundingBox !== "block") continue;

        if (this.ashfinder.debug) {
          showPathParticleEffect(bot, block.position, {
            r: 0.11,
            g: 0.11,
            b: 0.11,
          });
        }

        await autoTool(bot, block);
        await bot.lookAt(block.position.offset(0.5, 0.5, 0.5), true);

        // Re-check after looking — block may have changed.
        if (bot.blockAt(pos)?.boundingBox === "block") {
          await bot.ashDig(block, { faceMode: "auto", autoTool: false });
          this.breakingState.broken++;
        }
      }
    } catch (err) {
      console.error("[PathExecutor] Block breaking failed:", err);
    } finally {
      this.breakingState = null;
    }
  }

  /** @returns {boolean} */
  _isInWater() {
    const pos = this.bot.entity.position;
    const headBlock = this.bot.blockAt(pos.offset(0, 1, 0));
    const bodyBlock = this.bot.blockAt(pos);
    return isWaterLikeBlock(headBlock) || isWaterLikeBlock(bodyBlock);
  }

  /** @param {Cell} node */
  _swimTo(node) {
    const bot = this.bot;
    const target = node.attributes.enterTarget ?? node.worldPos;
    const pos = bot.entity.position;
    const attr = node.attributes;
    const yDiff = target.y - pos.y;

    if (!this.swimmingState.active) {
      this.swimmingState = { active: true, sinking: false, floating: false };
    }

    const hDist = Math.sqrt((target.x - pos.x) ** 2 + (target.z - pos.z) ** 2);

    if (hDist > 0.3) {
      bot.lookAt(target, true);
      this._setControlState("forward", true);
    } else {
      this._setControlState("forward", false);
    }

    this._setControlState("jump", false);
    this._setControlState("sneak", false);

    const headBlock = bot.blockAt(pos.offset(0, 1, 0));
    const bodyBlock = bot.blockAt(pos);
    const atSurface =
      headBlock?.name === "air" && isWaterLikeBlock(bodyBlock);

    if (attr.up || yDiff > 0.3) {
      this._setControlState("jump", true);
      this.swimmingState.floating = true;
      this.swimmingState.sinking = false;
    } else if (attr.down || yDiff < -0.3) {
      this._setControlState("sneak", true);
      this.swimmingState.sinking = true;
      this.swimmingState.floating = false;
    } else if (!atSurface) {
      const vy = bot.entity.velocity.y;
      if (vy < -0.01) this._setControlState("jump", true);
      else if (vy > 0.05) this._setControlState("sneak", true);
    }

    if (attr.exitWater) {
      this._setControlState("forward", true);
      if (attr.climbOut) this._setControlState("jump", true);
    }
  }

  /** @param {Vec3} target */
  _walkTo(target) {
    this.bot.lookAt(target.offset(0, 1.6, 0), true);
    if (this.config.allowSprinting) this._setControlState("sprint", true);
    this._setControlState("forward", true);
  }

  /** @param {Cell} node */
  async _simpleJump(node) {
    if (!node.parent?.worldPos) {
      return;
    }
    const bot = this.bot;
    const from = node.parent.worldPos;
    const to = node.worldPos;

    const eyePos = bot.entity.position.offset(0, bot.entity.eyeHeight, 0);
    const { yaw } = getLookAngles(eyePos, to.offset(0, 1.5, 0));
    await bot.look(yaw, 0, true);

    if (Math.abs(angleDiff(bot.entity.yaw, yaw)) > 0.01) {
      this._clearAllControls();
      return;
    }

    if (!this.jumpState) {
      this._clearAllControls();
      this.jumpState = {
        jumped: false,
        timer: 0,
        isAutoJump: false,
        forwardTicks: 0,
      };
    }

    this._setControlState("sprint", false);
    this._setControlState("forward", true);
    this.jumpState.forwardTicks++;

    if (node.attributes.up && this.jumpState.forwardTicks < 8) return;

    if (!this.jumpState.jumped) {
      const isDiagonal = node.attributes?.diagonal ?? false;

      const shouldJump = this._shouldJumpNow(
        from.floored(),
        to.floored(),
        bot,
        node.attributes?.up ?? node.attributes?.down ?? false,
        isDiagonal,
      );

      const shouldAutoJump = !isDiagonal && this._shouldAutoJump(to, bot);

      if (shouldJump || shouldAutoJump) {
        this._setControlState("jump", true);
        this.jumpState.jumped = true;
        this.jumpState.timer = 0;
        this.jumpState.isAutoJump = shouldAutoJump;
        this.jumpState.up = node.attributes?.up ?? false;
        this.jumpState.down = node.attributes?.down ?? false;
        this.jumpState.diagonal = isDiagonal;

        if (this.ashfinder.debug)
          console.log(
            `[PathExecutor] Simple jump (auto:${shouldAutoJump}, shouldJumpNow:${shouldJump})`,
          );
      }
    }

    if (this.jumpState.jumped) {
      this.jumpState.timer++;

      let maxTimer = this.jumpState.isAutoJump ? 3 : 10;

      if (
        !this.jumpState.diagonal &&
        (this.jumpState.up || this.jumpState.down)
      ) {
        maxTimer = 8;
      }

      if (this.jumpState.timer > maxTimer) {
        this._setControlState("jump", false);
        this.jumpState = null;
      }
    }
  }

  /** @param {Cell} node */
  async _sprintJump(node) {
    const bot = this.bot;
    const from = node.parent.worldPos;
    const to = node.worldPos;

    const eyePos = bot.entity.position.offset(0, bot.entity.eyeHeight, 0);
    const { yaw } = getLookAngles(eyePos, to.offset(0, 1.5, 0));
    bot.look(yaw, 0, true);

    if (Math.abs(angleDiff(bot.entity.yaw, yaw)) > 0.01) {
      this._clearAllControls();
      bot.look(yaw, 0, true);
      return;
    }

    if (this.jumpState?.jumped && this.jumpState?.done) {
      this._clearAllControls();
      return;
    }

    if (!this.jumpState) {
      if (this.ashfinder.debug && !this._canReachJumpTarget(from, to, true)) {
        console.warn("[PathExecutor] Sprint jump sim failed — we do not ball");
        this._clearAllControls();
        this.jumpState = null;
        return;
      }

      this._clearAllControls();
      this.jumpState = {
        jumped: false,
        timer: 0,
        forwardTicks: 0,
        isAutoJump: false,
        done: false,
      };

      this._setControlState("sprint", true);
      this._setControlState("forward", true);
    }

    // if (node.attributes?.up && this.jumpState.forwardTicks < 6) return;

    if (!this.jumpState.jumped) {
      if (
        this._shouldJumpNow(
          from.floored(),
          to.floored(),
          bot,
          node.attributes?.up ?? false,
          node.attributes?.diagonal ?? false,
        )
      ) {
        this.jumpState.jumped = true;
        this.jumpState.timer = 0;
        this._setControlState("jump", true);

        if (this.ashfinder.debug)
          console.log("[PathExecutor] Sprint jump triggered");
      } else {
        this.jumpState = null;
        return;
      }
    }

    if (this.jumpState.jumped) {
      this.jumpState.timer++;

      const maxTimer = node.attributes?.place ? 13 : 7;

      if (this.jumpState && this.jumpState.timer >= maxTimer) {
        this._clearAllControls();
        this.jumpState = null;
        this.comingFromSJ = true;
      }
    }
  }

  /** @param {Cell} node */
  async _startClimb(node) {
    const bot = this.bot;
    const target = this._getLadderLookAtPos(node);

    let state = this.climbingState;
    if (
      !state ||
      state.direction !== "up" ||
      state.target?.x !== target.x ||
      state.target?.z !== target.z
    ) {
      state = {
        phase: "aligning",
        direction: "up",
        target: target.clone(),
      };
      this.climbingState = state;
      this._clearAllControls();
      await bot.lookAt(target.offset(0, 1, 0), true);
      if (this.climbingState !== state) return;
      state.phase = "climbing";
    }

    this._setControlState("jump", true);
  }

  /** @param {Cell} node @returns {Vec3} */
  _getLadderLookAtPos(node) {
    const pos = node.worldPos;
    const block = this.bot.blockAt(pos);
    if (!block || block.name !== "ladder") return pos;

    const oppositeOffset = {
      north: { x: 0, z: 1 },
      south: { x: 0, z: -1 },
      west: { x: 1, z: 0 },
      east: { x: -1, z: 0 },
    };

    const off = oppositeOffset[block.getProperties().facing];
    return off ? pos.offset(off.x, 0, off.z) : pos;
  }

  /** @param {Cell} node */
  async _startClimbDown(node) {
    const bot = this.bot;
    const target = node.attributes.enterTarget ?? node.worldPos;
    let state = this.climbingState;
    if (
      !state ||
      state.direction !== "down" ||
      state.target?.x !== target.x ||
      state.target?.y !== target.y ||
      state.target?.z !== target.z
    ) {
      state = {
        phase: "positioning",
        direction: "down",
        target: target.clone(),
        lookedAtPosition: false,
      };
      this.climbingState = state;
      this._clearAllControls();
    }

    const pos = bot.entity.position;
    const dx = Math.abs(pos.x - target.x);
    const dz = Math.abs(pos.z - target.z);

    if (state.phase === "positioning") {
      if (dx > 0.25 || dz > 0.25) {
        if (!state.lookedAtPosition) {
          await bot.lookAt(target.offset(0, 1, 0), true);
          if (this.climbingState !== state) return;
          state.lookedAtPosition = true;
        }
        this._setControlState("sneak", false);
        this._setControlState("forward", true);
        return;
      }

      state.phase = "descending";
      state.lastY = pos.y;
      this.stuckState.lastNodeTime = Date.now();
    }

    if (state.phase === "descending") {
      this._clearAllControls();
    }
  }

  /**
   * @param {Vec3} target
   * @param {{ stiffness?: number, damping?: number, maxCorrection?: number, tolerance?: number }} [options={}]
   * @returns {boolean} True if within tolerance.
   */
  _hoverAt(target, options = {}) {
    const bot = this.bot;
    const {
      stiffness = 0.3,
      damping = 0.7,
      maxCorrection = 0.5,
      tolerance = 0.1,
    } = options;

    const pos = bot.entity.position;
    const vel = bot.entity.velocity;
    const dx = target.x - pos.x;
    const dy = target.y - pos.y;
    const dz = target.z - pos.z;
    const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);

    /** @param {number} val @param {number} max */
    const clamp = (val, max) => Math.max(-max, Math.min(max, val));

    if (dist < tolerance) {
      bot.entity.velocity.set(
        vel.x * damping,
        vel.y * damping,
        vel.z * damping,
      );
      return true;
    }

    const cx = clamp(dx * stiffness - vel.x, maxCorrection);
    const cy = clamp(dy * stiffness - vel.y, maxCorrection);
    const cz = clamp(dz * stiffness - vel.z, maxCorrection);

    const GRAVITY = 0.08;

    bot.entity.velocity.set(vel.x + cx, vel.y + cy + GRAVITY, vel.z + cz);

    return false;
  }

  /** @param {Cell} node */
  async _flyTo(node) {
    const stable = this._hoverAt(node.worldPos.clone(), {
      stiffness: 0.4,
      damping: 0.65,
      maxCorrection: 0.6,
      tolerance: 0.15,
    });

    if (stable && this.ashfinder.debug)
      console.log("[PathExecutor] Stable hover achieved");
  }

  async _startPacketFly() {
    if (this.isFlying) return;
    this.isFlying = true;

    const bot = this.bot;

    // Ensure elytra is equipped.
    const wearing = bot.inventory.slots[bot.getEquipmentDestSlot("torso")];
    if (!wearing?.name.includes("elytra")) {
      const inv = bot.inventory.items().find((i) => i.name.includes("elytra"));
      if (!inv) throw new Error("No elytra found for flight");
      await bot.equip(inv, "torso");
    }

    if (this.ashfinder.debug) console.log("[PathExecutor] Elytra liftoff…");

    this._setControlState("jump", true);

    let attempts = 0;
    while (bot.entity.onGround && attempts++ < 40) await bot.waitForTicks(1);

    if (bot.entity.onGround) {
      this._setControlState("jump", false);
      this.isFlying = false;
      throw new Error("Elytra liftoff failed");
    }

    await bot.waitForTicks(3);
    this._setControlState("jump", false);

    // Wait for downward velocity before deploying.
    let fallTicks = 0;
    while (bot.entity.velocity.y > 0 && fallTicks++ < 20)
      await bot.waitForTicks(1);

    try {
      const sendElytraPacket = () =>
        bot._client.write("entity_action", {
          entityId: bot.entity.id,
          actionId: bot.supportFeature("entityActionUsesStringMapper")
            ? "start_elytra_flying"
            : 8,
          jumpBoost: 0,
        });

      sendElytraPacket();

      let waitTicks = 0;
      while (!bot.entity.elytraFlying && waitTicks++ < 20) {
        await bot.waitForTicks(1);
        if (waitTicks % 5 === 0) sendElytraPacket();
      }

      if (!bot.entity.elytraFlying)
        console.warn("[PathExecutor] Elytra may not have activated");

      this.elytraFlyingState = { active: true, gliding: true, liftoff: true };

      // Initial forward boost.
      const { yaw } = bot.entity;
      bot.entity.velocity.set(
        -Math.sin(yaw) * 0.3,
        Math.max(bot.entity.velocity.y, -0.1),
        -Math.cos(yaw) * 0.3,
      );

      if (this.ashfinder.debug) console.log("[PathExecutor] Elytra active");
    } catch (error) {
      console.error("[PathExecutor] Elytra activation error:", error);
      this.isFlying = false;
      this.elytraFlyingState.active = false;
      throw error;
    }
  }

  async _stopPacketFly() {
    if (!this.isFlying) return;
    if (!this.bot.entity?.elytraFlying) return;
    this.isFlying = false;

    // await this.bot.elytraFly();
    this.elytraFlyingState = { active: false, gliding: false };

    if (this.flyingInterval) {
      clearInterval(this.flyingInterval);
      this.flyingInterval = null;
    }
  }

  /** @param {Cell} node */
  async jumpAndPlaceBlock(node) {
    if (this.toweringState.active)
      return { success: false, reason: "already_active" };

    this.toweringState.active = true;
    this._clearAllControls();

    const bot = this.bot;
    const placePos = node.attributes.place[0];

    const MAX_LIFT_TICKS = 5;
    const MAX_AIRBORNE_TICKS = 40;

    let placed = false;
    let reason = null;

    try {
      const snapped = await this._snapToXZ(placePos);
      await this.bot.waitForTicks(5);
      if (!snapped) {
        reason = "snap_failed";
        return { success: false, reason };
      }

      while (!bot.entity.onGround) await bot.waitForTicks(1);

      const blockPlace = getBlockToPlace(bot);
      if (!blockPlace) {
        reason = "no_block_available";
        return { success: false, reason };
      }
      await equipBlockIfNeeded(bot, blockPlace);

      await bot.waitForTicks(1);
      this._setControlState("jump", true);
      await bot.waitForTicks(1);

      let lifted = false;
      for (let i = 0; i < MAX_LIFT_TICKS; i++) {
        if (bot.entity.velocity.y > 0) {
          lifted = true;
          break;
        }
        await bot.waitForTicks(1);
      }
      if (!lifted) {
        reason = "jump_failed";
        return { success: false, reason };
      }

      bot.look(bot.entity.yaw, 90, true);

      let airborneTicks = 0;
      while (!bot.entity.onGround) {
        if (++airborneTicks > MAX_AIRBORNE_TICKS) {
          reason = "airborne_timeout";
          break;
        }

        const feetY = bot.entity.position.y;
        const targetTopY = placePos.y + 1; // top surface of the block we're placing
        const clearOfHitbox = feetY >= targetTopY - 0.05; // small epsilon, tune as needed

        const footPos = bot.entity.position.floored().offset(0.5, -0.5, 0.5);
        const below = bot.blockAt(footPos);

        if (below?.boundingBox === "empty" && clearOfHitbox && !placed) {
          placed = await this._tryPlace(bot, placePos, blockPlace);
          if (
            !placed &&
            !bot.inventory.items().some((i) => i.type === blockPlace?.type)
          ) {
            reason = "out_of_blocks";
            break;
          }
        }

        await bot.waitForTicks(1);
      }

      // landed but never actually placed
      if (!placed && !reason) reason = "landed_without_placing";

      return { success: placed, reason: placed ? null : reason };
    } finally {
      this._setControlState("jump", false);
      this._clearAllControls();
      this.toweringState.active = false;
      this.toweringState.phase = 0;
    }
  }

  async _tryPlace(bot, placePos, blockPlace) {
    try {
      await placeBlockAtTarget(bot, placePos, { x: 0, z: 0 }, blockPlace);
      return true;
    } catch {
      return false;
    }
  }

  /** @param {Vec3} targetPos */
  async _snapToXZ(targetPos, { timeoutTicks = 100 } = {}) {
    const bot = this.bot;
    this._clearAllControls();

    let ticks = 0;
    let lastDist = Infinity;
    let stuckTicks = 0;

    try {
      while (true) {
        const dx = targetPos.x - bot.entity.position.x;
        const dz = targetPos.z - bot.entity.position.z;
        const dist = Math.sqrt(dx * dx + dz * dz);

        if (dist < 0.15) return true;
        if (++ticks > timeoutTicks) return false;

        if (Math.abs(lastDist - dist) < 0.01) {
          if (++stuckTicks > 10) return false;
        } else {
          stuckTicks = 0;
        }
        lastDist = dist;

        bot.lookAt(
          new Vec3(targetPos.x, bot.entity.position.y, targetPos.z),
          true,
        );
        this._setControlState("forward", true);
        await bot.waitForTicks(1);
      }
    } finally {
      this._clearAllControls();
    }
  }

  /**
   * Simulate a jump and check whether the bot can reach `to`.
   * @param {Vec3} from @param {Vec3} to @param {boolean} [sprint=false]
   * @returns {boolean}
   */
  _canReachJumpTarget(from, to, sprint = false) {
    const control = getControlState(this.bot);
    const state = new PlayerState(this.bot, control);
    state.pos = from.clone();

    const controller = getController(to, true, sprint, 2);
    const result = simulateUntil(
      this.bot,
      (s) => s.pos.distanceTo(to) < 0.5 && s.onGround,
      controller,
      30,
      state,
    );

    return result.pos.distanceTo(to) < 0.5 && result.onGround;
  }

  /**
   * Returns true when the bot is close enough to the edge to jump.
   * @param {Vec3} from @param {Vec3} to @param {object} bot @param {boolean} [up=false] @param {boolean} [diagonal=false]
   * @returns {boolean}
   */
  _shouldJumpNow(from, to, bot, up = false, diagonal = false) {
    const pos = bot.entity.position;

    const dir = to.clone().subtract(from);
    dir.y = 0;
    dir.normalize();

    let edgeThreshold = 0.15;
    if (diagonal) edgeThreshold = 0.4;
    if (up) edgeThreshold = 0.16;
    if (up && diagonal) edgeThreshold = 0.4;

    const minX = from.x;
    const maxX = from.x + 1;
    const minZ = from.z;
    const maxZ = from.z + 1;

    if (diagonal) {
      // Need to be close to BOTH edges before committing to the jump
      let distX = 0;
      let distZ = 0;

      if (dir.x > 0) distX = maxX - pos.x;
      else if (dir.x < 0) distX = pos.x - minX;

      if (dir.z > 0) distZ = maxZ - pos.z;
      else if (dir.z < 0) distZ = pos.z - minZ;

      // Use whichever axis is FARTHER from the edge — the bottleneck axis.
      // This stops the bot from jumping the instant the fast axis clears,
      // while the slow (wall-friction) axis is still lagging behind.
      const distanceToEdge = Math.max(Math.abs(distX), Math.abs(distZ));

      return distanceToEdge <= edgeThreshold;
    }

    // non-diagonal: unchanged single-axis check
    let distanceToEdge = 0;
    if (dir.x > 0) distanceToEdge = maxX - pos.x;
    else if (dir.x < 0) distanceToEdge = pos.x - minX;
    else if (dir.z > 0) distanceToEdge = maxZ - pos.z;
    else if (dir.z < 0) distanceToEdge = pos.z - minZ;

    return Math.abs(distanceToEdge) <= edgeThreshold;
  }

  /**
   * Returns true when there is a climbable ledge directly in front of the bot.
   * @param {Vec3} target @param {object} bot
   * @returns {boolean}
   */
  _shouldAutoJump(target, bot) {
    const pos = bot.entity.position;
    const dir = target.minus(pos).normalize();
    const frontPos = pos.offset(dir.x, 0, dir.z).floored();

    const front = bot.blockAt(frontPos);
    const aboveFront = bot.blockAt(frontPos.offset(0, 1, 0));
    const twoAbove = bot.blockAt(frontPos.offset(0, 2, 0));

    return (
      bot.entity.onGround &&
      front?.boundingBox === "block" &&
      (!aboveFront || aboveFront.boundingBox === "empty") &&
      (!twoAbove || twoAbove.boundingBox === "empty")
    );
  }

  /**
   * @param {Cell} node
   * @param {boolean} [ignoreGround=false]
   * @returns {boolean}
   */
  _hasReachedNode(node, ignoreGround = false) {
    const pos = this.bot.entity.position;
    const target = node.worldPos.clone();

    if (this.ashfinder.debug) {
      const dir = target.minus(pos).normalize();
      const frontPos = pos.offset(dir.x, 0, dir.z).floored();

      const front = this.bot.blockAt(frontPos);
      console.log(`Block in front: ${front.name}:${front.position}`);

      console.log(`[PathExecutor] Reach check → bot:${pos} target:${target}`);
    }

    const block = this.bot.blockAt(node.worldPos);
    const blockName = block?.name ?? "";

    // Ladder descent
    if (node.attributes?.descend && node.attributes?.ladder) {
      const centerTarget = node.attributes.enterTarget ?? target;
      const dx = Math.abs(pos.x - centerTarget.x);
      const dy = Math.abs(pos.y - centerTarget.y);
      const dz = Math.abs(pos.z - centerTarget.z);

      if (node.attributes.name === "MoveLadderEnterDescend")
        return dx < 0.2 && dy < 0.55 && dz < 0.2;

      return dx < 0.45 && dy < 0.55 && dz < 0.45;
    }

    // Swimming
    if (node.attributes?.swim || blockName === "water") {
      const dx = Math.abs(pos.x - target.x);
      const dy = Math.abs(pos.y - target.y);
      const dz = Math.abs(pos.z - target.z);
      return dx < 0.5 && dz < 0.5 && dy < 0.6;
    }

    const topOfBlockY = node.worldPos.y;
    const dx = Math.abs(pos.x - target.x);
    const dy = Math.abs(pos.y - topOfBlockY);
    const dz = Math.abs(pos.z - target.z);
    const jump =
      (node.attributes?.parkour ||
        node.attributes?.nJump ||
        node.attributes?.sJump) ??
      false;

    let hThresh = jump ? 0.6 : 0.2;
    if (node.attributes.scaffolding) hThresh = 0.7;
    // Enter nodes must be tight-centred so the next Up/Down phase starts clean.
    if (node.attributes.scaffoldingEnter) hThresh = 0.3;

    const yThresh = jump ? 1 : 0.67;

    const isCloseEnough = dx < hThresh && dy <= yThresh && dz < hThresh;
    const isOnGround =
      this.bot.entity.onGround ||
      ignoreGround ||
      this._isInWater() ||
      node.attributes.isFlying ||
      node.attributes.ladder;

    return isCloseEnough && isOnGround;
  }

  _clearAllControls() {
    for (const state of ALL_CONTROLS) {
      this._setControlState(state, false);
    }
  }

  _setControlState(control, state) {
    if (this.bot.ashPhysics) this.bot.ashSetControlState(control, state);
    else this.bot.setControlState(control, state);
  }

  /** @param {string} [reason="death"] */
  stop(reason = "death") {
    this.executing = false;
    this._clearFrontierTimer();
    this.nextPlanController?.abort();
    this.frontierWaitingNode = null;
    this.frontierState = null;
    this.frontierRetryPromise = null;
    this.frontierCorrectionPromise = null;
    this.pathGeneration++;
    this._rejectCompletion(
      reason instanceof Error ? reason : new Error(String(reason)),
    );
    this.placedNodes.clear();
    this._clearAllControls();
    this.jumpState = null;
    this.toweringState.active = false;
    this.swimmingState.active = false;
    this.ashfinder.stopped = true;
    this.visitedPositions.clear();

    if (this.rejectCurrentPromise) {
      this.rejectCurrentPromise(reason);
      this.resolveCurrentPromise = null;
      this.rejectCurrentPromise = null;
      this.currentPromise = null;
    }
  }
}

/**
 * @param {import("mineflayer").Bot} bot
 * @returns {import("prismarine-item").Item | undefined}
 */
function getBlockToPlace(bot) {
  return bot.inventory
    .items()
    .find((item) => bot.ashfinder.config.disposableBlocks.includes(item.name));
}

/**
 * @param {import("mineflayer").Bot} bot
 * @param {import("prismarine-item").Item | null | undefined} item
 */
async function equipBlockIfNeeded(bot, item) {
  if (!item) {
    console.warn("[PathExecutor] equipBlockIfNeeded: item is null/undefined");
    return;
  }
  await bot.equip(item, "hand");
}

/**
 * @param {import("mineflayer").Bot} bot
 * @param {Vec3} cell
 * @param {object} _dir
 * @param {import("prismarine-item").Item} blockPlace
 */
async function placeBlockAtTarget(bot, cell, _dir, blockPlace) {
  try {
    await equipBlockIfNeeded(bot, blockPlace);
    bot.clearControlStates();
    await placeBlock(bot, bot.heldItem?.name, cell.floored());
  } catch (error) {
    const block = bot.blockAt(cell);
    console.error(
      `[PathExecutor] placeBlockAtTarget failed at ${block?.position}:`,
      error,
    );
  }
}

/**
 * @param {import("mineflayer").Bot} bot
 * @param {Vec3} point
 * @param {{ r: number, g: number, b: number }} [colors]
 */
function showPathParticleEffect(
  bot,
  point,
  colors = { r: 0.2, g: 0.82, b: 0.48 },
) {
  bot.chat(
    `/particle dust{color:[${colors.r}, ${colors.g}, ${colors.b}],scale:1}` +
      ` ${point.x} ${point.y} ${point.z} 0.1 0.1 0.1 1 4 force`,
  );
}

module.exports = PathExecutor;
