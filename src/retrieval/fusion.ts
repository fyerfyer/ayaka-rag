export interface RankedItem {
  chunkId: string;
  score: number;
  metadata?: Record<string, unknown>;
}

export interface FusedHit {
  chunkId: string;
  score: number;
  stageScores: Record<string, number>;
  stageRanks: Record<string, number>;
  metadata: Record<string, unknown>;
}

export interface ReciprocalRankFusionOptions {
  k?: number;
  weights?: Record<string, number>;
}

interface Accumulator {
  chunkId: string;
  score: number;
  stageScores: Record<string, number>;
  stageRanks: Record<string, number>;
  metadata: Record<string, unknown>;
  denseRank: number | undefined;
}

export function reciprocalRankFusion(
  lists: Record<string, RankedItem[]>,
  options?: ReciprocalRankFusionOptions,
): FusedHit[] {
  const k = options?.k ?? 60;
  const weights = options?.weights;
  const accumulated = new Map<string, Accumulator>();

  for (const [stage, items] of Object.entries(lists)) {
    const weight = weights?.[stage] ?? 1;
    if (weight === 0) continue;
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index];
      if (item === undefined) continue;
      const rank = index + 1;
      let entry = accumulated.get(item.chunkId);
      if (entry === undefined) {
        entry = {
          chunkId: item.chunkId,
          score: 0,
          stageScores: {},
          stageRanks: {},
          metadata: {},
          denseRank: undefined,
        };
        accumulated.set(item.chunkId, entry);
      }
      entry.score += weight / (k + rank);
      entry.stageRanks[stage] = rank;
      entry.stageScores[stage] = item.score;
      if (item.metadata !== undefined) {
        Object.assign(entry.metadata, item.metadata);
      }
      if (stage === "dense") {
        entry.denseRank = rank;
      }
    }
  }

  const hits: FusedHit[] = [...accumulated.values()].map((entry) => ({
    chunkId: entry.chunkId,
    score: entry.score,
    stageScores: entry.stageScores,
    stageRanks: entry.stageRanks,
    metadata: entry.metadata,
  }));

  hits.sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score;
    const leftDense = accumulated.get(left.chunkId)?.denseRank ?? Infinity;
    const rightDense = accumulated.get(right.chunkId)?.denseRank ?? Infinity;
    if (leftDense !== rightDense) return leftDense - rightDense;
    if (left.chunkId < right.chunkId) return -1;
    if (left.chunkId > right.chunkId) return 1;
    return 0;
  });

  return hits;
}
