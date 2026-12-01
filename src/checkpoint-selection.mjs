const isSha256 = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const isLabel = value => typeof value === 'string' && value.trim().length > 0;

function reviewTotals(reviews) {
  const totals = new Map();
  if (!Array.isArray(reviews)) return totals;
  for (const review of reviews) {
    if (!isLabel(review?.reviewer) || !Array.isArray(review.scores) || review.scores.length !== 4) continue;
    const reviewer = review.reviewer.trim();
    if (totals.has(reviewer)) continue;
    let total = 0;
    for (const score of review.scores) {
      if (!Number.isInteger(score) || score < 0 || score > 2) { total = null; break; }
      total += score;
    }
    if (total !== null) totals.set(reviewer, total);
  }
  return totals;
}

function technicalVariant(candidate) {
  let corrected = null;
  if (!Array.isArray(candidate.variants)) return corrected;
  for (const variant of candidate.variants) {
    if (variant?.status !== 'pass' || !isLabel(variant.name) || !isSha256(variant.sha256)) continue;
    if (variant.name === 'original') {
      if (variant.sha256 === candidate.sha256) return variant;
    } else corrected ??= variant;
  }
  return corrected;
}

// Decisions are based on the valid prefix and compare each eligible stage to the current winner.
export function selectCheckpoint(candidates) {
  if (!Array.isArray(candidates)) throw new TypeError('Checkpoint candidates must be an array.');
  const decisions = [], ids = new Set();
  let selected = null, selectedReviews, parent = null, broken = false;
  for (const candidate of candidates) {
    const id = isLabel(candidate?.id) ? candidate.id : null;
    const decision = { id, reason: null, variant: null, reviewerCount: 0, comparedTo: null, commonReviewerCount: 0, medianDelta: null };
    decisions.push(decision);
    if (broken) { decision.reason = 'after-broken-lineage'; continue; }
    if (id === null || ids.has(id) || !isSha256(candidate.sha256) || candidate.parentSha256 !== parent) {
      broken = true;
      decision.reason = 'broken-lineage';
      continue;
    }
    parent = candidate.sha256;
    ids.add(id);
    const variant = technicalVariant(candidate), reviews = reviewTotals(candidate.reviews);
    decision.variant = variant?.name ?? null;
    decision.reviewerCount = reviews.size;
    if (!variant) { decision.reason = 'no-technical-pass'; continue; }
    if (reviews.size < 2) { decision.reason = 'insufficient-reviews'; continue; }
    if (selected) {
      const deltas = [];
      for (const [reviewer, total] of reviews) {
        if (selectedReviews.has(reviewer)) deltas.push(total - selectedReviews.get(reviewer));
      }
      decision.comparedTo = selected.id;
      decision.commonReviewerCount = deltas.length;
      if (deltas.length < 2) { decision.reason = 'insufficient-common-reviews'; continue; }
      deltas.sort((a, b) => a - b);
      const middle = Math.floor(deltas.length / 2);
      decision.medianDelta = deltas.length % 2 ? deltas[middle] : (deltas[middle - 1] + deltas[middle]) / 2;
      if (decision.medianDelta <= 0) {
        decision.reason = decision.medianDelta === 0 ? 'tie' : 'regressed';
        continue;
      }
    }
    decision.reason = selected ? 'improved' : 'first-eligible';
    selected = { id, variant: variant.name, sha256: variant.sha256 };
    selectedReviews = reviews;
  }
  return { status: selected ? 'selected' : 'no-eligible', selected, decisions };
}
