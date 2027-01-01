# Chapter 4 — Evaluation and Metrics

## 1. Evaluation is a claim with conditions

“The model scored 0.91” is incomplete. A meaningful result states:

- metric and exact definition;
- dataset, time range, split, sampling, and prevalence;
- decision threshold or top-K;
- baseline and uncertainty;
- important segment/slice results;
- operational constraints such as latency and cost;
- whether the result is offline, shadow, experimental, or fully online.

Evaluation should answer a decision: whether to continue, select a model, choose
a threshold, launch, ramp, or roll back.

## 2. From score to decision

A binary classifier often emits a continuous score s(x) or probability p(x).
A threshold t creates a hard decision:

> ŷ = 1 if s(x) ≥ t;  
> ŷ = 0 if s(x) &lt; t.

Changing t changes the errors without retraining the model. A model, a threshold,
and an action policy are distinct artifacts.

```mermaid
flowchart LR
    X[Input] --> M[Model]
    M --> S[Risk score]
    S --> T{Policy thresholds}
    T -->|low| A[Approve]
    T -->|medium| B[Extra verification]
    T -->|high| C[Review or block]
```

## 3. Binary classification: confusion matrix

| Actual / predicted |  Predicted positive |  Predicted negative |
|--------------------|--------------------:|--------------------:|
| Actual positive    |  True Positive (TP) | False Negative (FN) |
| Actual negative    | False Positive (FP) |  True Negative (TN) |

- **TP:** correctly detected positive.
- **FP:** false alarm; Type I error in a classical testing context.
- **FN:** missed positive; Type II error in a classical testing context.
- **TN:** correctly rejected negative.

Always define “positive.” For disease screening, disease is usually positive. For
spam filtering, spam may be positive. The positive class need not be “good.”

### 3.1 Accuracy and error rate

> Accuracy = (TP + TN) / (TP + TN + FP + FN),

> Error rate = 1 − Accuracy = (FP + FN) / N.

Accuracy treats all examples and mistakes equally. It is interpretable when
classes and error costs are reasonably balanced. It is misleading with rare
events or asymmetric harm.

### 3.2 Precision / positive predictive value

> Precision = TP / (TP + FP).

Of predicted positives, how many truly are positive? Use when false alarms are
costly—for example, automatic content removal or legitimate-email quarantine.

### 3.3 Recall / sensitivity / true positive rate

> Recall = TPR = TP / (TP + FN).

Of actual positives, how many were detected? Use when missed positives are costly,
as in serious-disease screening or fraud detection.

### 3.4 Specificity / true negative rate

> Specificity = TNR = TN / (TN + FP).

Of actual negatives, how many were correctly rejected?

### 3.5 False positive and false negative rates

> FPR = FP / (FP + TN) = 1 − specificity,

> FNR = FN / (FN + TP) = 1 − recall.

Do not confuse FPR with 1 − precision. The denominators differ:

- FPR is among actual negatives.
- false discovery proportion FP/(TP + FP) is among predicted positives.

### 3.6 Negative predictive value

> NPV = TN / (TN + FN).

Of predicted negatives, how many truly are negative?

### 3.7 F-score

The F1 score is the harmonic mean of precision and recall:

> F<sub>1</sub> = 2(precision · recall) / (precision + recall) = 2TP / (2TP + FP + FN).

The harmonic mean becomes low if either component is low. Generalized F<sub>β</sub>:

> F<sub>β</sub> = (1 + β²)(precision · recall) / (β² · precision + recall).

β > 1 emphasizes recall; β &lt; 1 emphasizes precision. F-scores ignore TN
and do not encode real monetary or safety costs. They are summaries, not universal
utility functions.

### 3.8 Balanced accuracy

> Balanced accuracy = (TPR + TNR) / 2.

This gives the two classes equal weight despite prevalence, but a product's actual
cost structure may still differ.

## 4. Worked confusion-matrix example

Suppose 10,000 messages contain 200 spam messages. At one threshold:

- TP = 180,
- FN = 20,
- FP = 98,
- TN = 9,702.

Then:

> Accuracy = (180 + 9702) / 10000 = 98.82%,

> Precision = 180 / (180 + 98) ≈ 64.75%,

> Recall = 180 / 200 = 90%,

> FPR = 98 / 9800 = 1%.

Despite 98.82% accuracy, more than one third of quarantined messages are
legitimate. Whether that is acceptable depends on the action. A warning label may
tolerate it; irreversible deletion probably cannot.

The always-not-spam classifier has 98% accuracy but 0% spam recall. This shows
why a baseline and the full error structure matter.

## 5. Threshold curves

Lowering the positive threshold usually predicts more positives:

- TP tends to increase and FN decrease: recall rises;
- FP tends to increase and TN decrease: precision often falls and FPR rises.

The exact behavior depends on tied scores and data, but the trade-off is central.

### ROC curve and ROC-AUC

The receiver operating characteristic curve plots:

> y = TPR, x = FPR

over thresholds. ROC-AUC has a ranking interpretation: the probability that a
random positive receives a higher score than a random negative, with handling
for ties.

Advantages:

- threshold-independent ranking summary;
- not directly changed by class prevalence under stable class-conditional scores;
- useful for comparing discrimination.

Limitations:

- can look impressive with extremely rare positives even when precision is poor;
- weights threshold regions the product may never use;
- says nothing about probability calibration;
- aggregate AUC can hide segment failures.

### Precision–recall curve and average precision/PR-AUC

Plot precision versus recall over thresholds. It focuses on positive-class
retrieval and is often more informative for rare events. Its baseline depends on
positive prevalence: a random ranking has expected precision approximately equal
to prevalence.

Be precise about “PR-AUC”: software libraries may compute trapezoidal area or
average precision differently. Record the implementation.

### Partial and operating-point metrics

A product may care only about a narrow region, such as recall subject to
precision ≥ 99.9%, or TPR when FPR ≤ 0.1%. Report that constraint directly
rather than choosing by global AUC.

## 6. Probabilistic evaluation and calibration

Discrimination asks whether positives rank above negatives. **Calibration** asks
whether predicted probabilities match observed frequencies.

For a calibrated model, among cases predicted near 0.7, about 70% should be
positive (under the evaluated distribution and grouping).

Two models can have equal ROC-AUC but different calibration. Cost-based threshold
formulas require probabilities that are reasonably calibrated.

### Log loss

For binary labels:

> LogLoss = −(1/n) Σ<sub>i=1</sub><sup>n</sup> [y<sub>i</sub> log p<sub>i</sub> + (1 − y<sub>i</sub>) log(1 − p<sub>i</sub>)].

It is a **proper scoring rule**: in expectation, honest probabilities minimize
the score. It strongly punishes confident mistakes.

### Brier score

> Brier = (1/n) Σ<sub>i=1</sub><sup>n</sup> (p<sub>i</sub> − y<sub>i</sub>)².

Lower is better. It measures probability error and has useful calibration/
refinement decompositions, though scale depends on prevalence.

### Reliability diagram

Group predictions into bins and compare average predicted probability with actual
positive fraction. Caveats: result depends on binning and sparse bins have large
uncertainty. Also inspect calibration by important segment and time.

### Calibration methods

Platt/sigmoid scaling, isotonic regression, and temperature scaling learn a
mapping from raw scores/logits to probabilities. Fit this mapping on held-out
calibration data, not on the final test set. Calibration can drift when prevalence
or relationships change.

## 7. Multiclass and multilabel evaluation

### Multiclass

Exactly one of K classes is correct. A confusion matrix is K × K.

- top-1 accuracy: highest-scored class is correct;
- top-k accuracy: true class appears among k highest scores;
- multiclass cross-entropy:

> CE = −(1/n) Σ<sub>i=1</sub><sup>n</sup> Σ<sub>k=1</sub><sup>K</sup> y<sub>ik</sub> log p<sub>ik</sub>,

where y<sub>ik</sub> is 1 only for the true class.

### Multilabel

An example can have several labels (an image can contain “dog,” “person,” and
“car”). Each label may have its own threshold. Exact-match accuracy is very harsh;
per-label, example-based, and micro/macro metrics expose different behavior.

### Micro, macro, and weighted averaging

- **Micro:** pool all TP/FP/FN counts; frequent classes dominate.
- **Macro:** compute metric per class and average equally; exposes rare-class
  weakness but can be noisy.
- **Weighted macro:** class metric weighted by support; between the two but can
  again hide minority classes.

Report class-level results for high-impact categories rather than relying only on
one average.

## 8. Regression metrics

Let residual/error be e<sub>i</sub> = y<sub>i</sub> − ŷ<sub>i</sub>.

### Mean absolute error (MAE)

> MAE = (1/n) Σ<sub>i=1</sub><sup>n</sup> |e<sub>i</sub>|.

- same units as the target;
- each unit of error contributes linearly;
- more robust to outliers than RMSE;
- the conditional median minimizes expected absolute error.

### Mean squared error (MSE) and root MSE

> MSE = (1/n) Σ<sub>i=1</sub><sup>n</sup> e<sub>i</sub>²,  
> RMSE = √(MSE).

- RMSE returns to target units;
- large errors are penalized strongly;
- sensitive to outliers;
- the conditional mean minimizes expected squared error.

Do not say RMSE “always penalizes errors more” than MAE by comparing numeric
values across arbitrary units. Its squared objective changes relative weighting.

### Mean absolute percentage error (MAPE)

> MAPE = (100% / n) Σ<sub>i=1</sub><sup>n</sup> |(y<sub>i</sub> − ŷ<sub>i</sub>) / y<sub>i</sub>|.

MAPE is undefined at y<sub>i</sub> = 0, explodes near zero, and is asymmetric. It can bias
forecasts downward. Do not use it mechanically.

### Symmetric MAPE (sMAPE)

A common version is:

> sMAPE = (100% / n) Σ<sub>i=1</sub><sup>n</sup> [2|y<sub>i</sub> − ŷ<sub>i</sub>| / (|y<sub>i</sub>| + |ŷ<sub>i</sub>|)].

Definitions vary, and zero/near-zero behavior remains awkward. State the formula.

### R<sup>2</sup> / coefficient of determination

> R² = 1 − [Σ<sub>i</sub> (y<sub>i</sub> − ŷ<sub>i</sub>)²] / [Σ<sub>i</sub> (y<sub>i</sub> − ȳ)²].

It compares squared error with predicting the evaluation-set mean ȳ.

- R² = 1: perfect predictions;
- R² = 0: equal to that mean baseline on the evaluated data;
- R² &lt; 0: worse than the baseline.

It is not “percentage of each prediction explained,” and out-of-sample R² can
be negative.

### Quantile/pinball loss

For quantile level τ ∈ (0, 1) and residual u = y − ŷ:

> ρ<sub>τ</sub>(u) = τu if u ≥ 0;  
> ρ<sub>τ</sub>(u) = (τ − 1)u if u &lt; 0.

This supports asymmetric costs and prediction intervals. A 0.9-quantile demand
forecast can support inventory decisions where understocking is expensive.

### Always slice regression errors

Report bias (mean signed error), error quantiles, and metrics by target magnitude,
time, geography, product type, or other operational segment. The average can hide
systematic underprediction of high-impact cases.

## 9. Ranking, retrieval, and recommendation metrics

### Precision@K

> Precision@K = (# relevant items in top K) / K.

### Recall@K

> Recall@K = (# relevant items in top K) / (# relevant items available).

### Reciprocal rank and MRR

For query q, reciprocal rank is 1/rank<sub>q</sub> of the first relevant result. Mean
reciprocal rank:

> MRR = (1/Q) Σ<sub>q=1</sub><sup>Q</sup> (1/rank<sub>q</sub>).

It focuses on the first relevant result.

### DCG and NDCG

For graded relevance rel<sub>i</sub> at position i:

> DCG@K = Σ<sub>i=1</sub><sup>K</sup> [(2<sup>rel<sub>i</sub></sup> − 1) / log<sub>2</sub>(i + 1)].

Normalize by ideal ordering:

> NDCG@K = DCG@K / IDCG@K.

NDCG rewards highly relevant items near the top. Its result depends on relevance
labels, candidate set, cutoff, and discount convention.

### Offline recommendation caveat

Logged feedback reflects the old exposure policy. Treating every unclicked or
unshown item as irrelevant introduces exposure and position bias. Offline ranking
improvement must ultimately be validated with a controlled online experiment.

## 10. Forecast evaluation

Forecasting requires backtesting that respects time:

```
train ----> validate horizon 1
train --------> validate horizon 2
train ------------> validate horizon 3
```

Use rolling or expanding windows. Evaluate by forecast horizon, season, item
volume, intermittency, and business cost. Compare against naïve baselines such as
last value and seasonal last value. A random split is generally invalid.

Weighted absolute percentage error is often used at aggregate level:

> WAPE = [Σ<sub>i</sub> |y<sub>i</sub> − ŷ<sub>i</sub>|] / [Σ<sub>i</sub> |y<sub>i</sub>|],

but it can still hide item-level problems and is undefined when total actual is
zero.

## 11. Generative and LLM system evaluation

Open-ended output rarely has one sufficient automatic metric. Evaluate the
**system task**, not only the base model.

### Build a representative evaluation set

Include:

- common tasks weighted like production;
- difficult but important edge cases;
- slices by user, language, document/source, and request type;
- adversarial and safety cases;
- cases requiring refusal or escalation;
- changed/temporal data to test freshness.

Avoid test contamination: do not continuously hand-edit prompts against a small
visible benchmark and then report it as an unbiased result.

### Evaluation dimensions

| Dimension | Example measurement |
|----|----|
| Task success | exact match, executable result, workflow completion |
| Factuality/grounding | claims supported by approved sources |
| Retrieval | answer-bearing document recall@K, ranking NDCG |
| Relevance | rubric-based human or calibrated evaluator judgment |
| Safety | policy violation and over-refusal rates by category |
| Robustness | paraphrases, injection attempts, malformed tool results |
| Tool use | correct tool, arguments, sequencing, and permission handling |
| Reliability | parse errors, timeouts, fallback and retry success |
| Performance | p50/p95/p99 latency, tokens, compute, monetary cost |

LLM-as-judge can scale comparisons but may have position, verbosity, self-
preference, and domain biases. Validate judge agreement against expert human
ratings, randomize answer order, use explicit rubrics, and retain deterministic
task checks wherever possible.

## 12. Offline versus online evaluation

### Offline

Fast, repeatable evaluation on held-out historical/labeled data. Useful for model
selection and catching regressions. It cannot fully reproduce user response,
feedback loops, unseen shift, or operational failures.

### Shadow mode

Run the new system on live inputs without using its decisions. This tests latency,
features, reliability, cost, and score distributions. Because actions do not
change, it cannot measure the causal effect of those actions.

### A/B experiment

Randomly assign eligible units to control and treatment. Compare product outcomes
and guardrails. Choose the randomization unit to avoid interference (user,
session, household, region, etc.), predefine primary metrics, and run long enough
to cover relevant cycles.

### Canary/ramp

Gradually expose a small traffic percentage to manage operational risk. A canary
is a rollout mechanism; randomization and analysis determine whether it is also a
valid experiment.

## 13. Statistical uncertainty

A sample metric is an estimate. Report uncertainty, especially for rare events
and small slices.

For a simple sample proportion p̂ under independent Bernoulli assumptions,
an approximate standard error is:

> SE(p̂) = √[p̂(1 − p̂) / n].

A rough 95% interval is p̂ ± 1.96 SE, but Wilson or exact intervals behave
better for small counts/extreme proportions. Dependencies require grouped or
cluster-aware methods.

Bootstrap intervals resample evaluation units and recompute the metric. Resample
at the independent unit (for example users, not individual events) and preserve
temporal structure when needed.

When comparing models, use **paired** evaluation because both predict the same
examples. Bootstrap metric differences or use appropriate paired tests. A tiny
mean improvement with a wide interval is not established progress.

### Multiple comparisons

Trying hundreds of variants increases the chance of an apparent winner due to
noise. Track experiments, limit unprincipled searching, use a final holdout, and
consider correction or confirmation for high-stakes claims.

## 14. Slice-based evaluation

Aggregate performance can hide large failures. Define slices before launch:

- product-critical segments;
- underrepresented groups;
- geographies/languages/devices;
- new versus returning entities;
- low versus high target magnitude;
- missing-feature patterns;
- traffic source and time;
- known safety or attack categories.

Use both absolute performance and sample size/uncertainty. Avoid drawing sweeping
conclusions from tiny slices. Slice definitions must be lawful, ethical, and tied
to meaningful risk hypotheses.

## 15. Metric selection recipe

1.  Describe the action and cost of each error.
2.  Choose a metric family matching output and product use.
3.  Set an operating constraint: precision, recall, FPR, capacity, or cost.
4.  Include calibration if probabilities feed decisions.
5.  Evaluate on a deployment-simulating split and real prevalence.
6.  Compare against the current and simple baselines.
7.  Add slices, uncertainty, latency, cost, and safety guardrails.
8.  Predefine online KPI and experiment/rollout logic.
9.  Confirm that the metric cannot be trivially gamed.

## 16. Interview traps

- Picking accuracy for rare-event detection without discussing prevalence.
- Saying PR-AUC is always better than ROC-AUC; each answers a different summary
  question and operating-point metrics may be better than both.
- Confusing calibration with discrimination.
- Choosing threshold 0.5 without costs, prevalence, calibration, or capacity.
- Reporting F1 when true negative performance or asymmetric costs matter.
- Using MAPE with zeros/near-zero actuals.
- Treating offline recommendation clicks as unbiased relevance labels.
- Reporting only averages without slices and confidence.
- Assuming improved offline loss guarantees a KPI improvement.

## 17. Check your understanding

1.  Given TP=40, FP=10, FN=60, TN=890, calculate precision, recall, FPR,
    specificity, F1, and accuracy.
2.  Why can ROC-AUC remain high while deployed precision is unacceptable?
3.  Construct two classifiers with the same accuracy but very different harm.
4.  Explain discrimination versus calibration using risk scores.
5.  When would MAE be preferable to RMSE? When would quantile loss be preferable?
6.  Why may a 1% NDCG gain fail in an A/B test?
7.  Design an evaluation suite for a document-grounded support assistant.
8.  What would you report alongside a metric on only 25 positive examples?
