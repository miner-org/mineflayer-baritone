const waterLikeBlocks = new Set([
  "water",
  "flowing_water",
  "seagrass",
  "tall_seagrass",
  "kelp",
  "kelp_plant",
  "bubble_column",
]);

function isWaterLikeBlock(block) {
  if (!block) return false;
  if (waterLikeBlocks.has(block.name)) return true;

  return Boolean(
    block.isWaterlogged || block.getProperties?.()?.waterlogged,
  );
}

module.exports = { isWaterLikeBlock };
