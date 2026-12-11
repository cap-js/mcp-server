# Evaluation metrics

## External definitions

- [Recall](https://en.wikipedia.org/wiki/Evaluation_measures_(information_retrieval)#Recall)
- [Mean reciprocal rank](https://en.wikipedia.org/wiki/Mean_reciprocal_rank)
- [Hit rate at K](https://lightning.ai/docs/torchmetrics/stable/retrieval/hit_rate#functional-interface)
- [Normalized discounted cumulative gain](https://en.wikipedia.org/wiki/Discounted_cumulative_gain#Normalized_DCG)

## Implementation details

The implementation is in `evals/lib/metrics.js` and `evals/lib/report.js`.

- All metrics use the first `K` retrieved chunks, with binary relevance labels.
- Each entry in `relevant_doc_ids` is one relevance group. An array lists
  alternatives; any member satisfies the group.
- Recall and nDCG count each group once. nDCG uses its earliest matching rank.
- Hit rate is 1 when any relevant group is retrieved, otherwise 0.
- A chunk can contain multiple source IDs. One chunk can satisfy multiple groups.
- Aggregate values are arithmetic means over questions. The report uses native
  `Number.toFixed`: three decimal places per question and two for aggregates
  and aggregate deltas. Binary floating-point values affect rounding at boundaries.

## Gates and diagnosis

Gates compare aggregate values with configured thresholds, independently of the
baseline. A failed gate produces exit code 1. Operational errors also use code 1.

Diagnosis compares aggregate values with the baseline. It is advisory and does
not affect pass/fail. A decrease greater than 0.02 produces a diagnostic:

- Recall decrease: `recall_down → chunking/embedding regression`.
- Otherwise, an MRR or nDCG decrease: `recall_stable_mrr_down → ranking/scoring regression`.
- Otherwise: `no_regression`.

These labels are heuristics, not proof of a cause. A ranking change can also
reduce recall within the first `K` results.
