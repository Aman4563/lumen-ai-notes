# Chapter 1 — The AI/ML Mental Model

## 1. Intelligence as a system property

An intelligent product observes some context, produces an output or action, and
is judged by its consequences. The implementation might use rules, search,
optimization, statistics, machine learning, or several of them together.

```
context/state -> computation -> prediction/decision/content -> consequence
```

“Uses AI” says little about how the system works. A route planner may use graph
search, a fraud product may combine rules with a learned risk score, and a coding
assistant may combine an LLM with retrieval, parsers, permission checks, and
ordinary software.

### Artificial intelligence (AI)

AI is the broad field of building machines that perform tasks associated with
perception, reasoning, language, planning, decision-making, or learning. AI
includes machine learning but is not limited to it.

### Machine learning (ML)

ML constructs behavior from data or experience instead of specifying every
case manually. A model learns a mapping, representation, probability
distribution, or policy that performs well according to an objective.

### Deep learning (DL)

Deep learning is ML using neural networks with multiple representation-learning
layers. “Deep” refers to the composition of transformations, not to the model
possessing deep human understanding.

### Generative AI

Generative AI produces new content—text, images, audio, video, code, structured
data—typically by learning aspects of a data distribution. It contrasts with a
purely discriminative system that only chooses a label or predicts a value,
although one model can support both behaviors.

```mermaid
flowchart TD
    AI[Artificial Intelligence]
    ML[Machine Learning]
    DL[Deep Learning]
    GEN[Modern Generative AI]
    SEARCH[Search, planning, rules,<br/>constraint solving]
    AI --> ML
    AI --> SEARCH
    ML --> DL
    DL --> GEN
```

The nesting is useful but simplified: not every generative model must be a deep
network, and AI systems commonly combine boxes from multiple branches.

## 2. Programmed rules versus learned behavior

Traditional software encodes the mapping explicitly:

> rules + input → output.

Supervised ML uses examples to infer a useful mapping:

> inputs + desired outputs + learning algorithm → model.

At inference time:

> model + new input → prediction.

Example: a manual spam filter can flag a message containing a fixed phrase. A
learned classifier can combine thousands of weak signals. Rules are transparent
and deterministic but brittle under complex variation. ML adapts to patterns but
can inherit bias, exploit unintended correlations, drift, and fail probabilistically.

Most production systems are **hybrids**:

```
hard safety rules -> learned score -> policy/threshold -> business rules
                  -> human review for uncertain/high-impact cases
```

Use deterministic code for inviolable constraints (“never transfer more than the
account limit”) and models for uncertain pattern recognition (“how suspicious is
this transfer?”).

## 3. The basic objects of supervised ML

Suppose we predict whether an email is spam.

| Object | Meaning | Spam example |
|----|----|----|
| Example/instance | one unit about which a prediction is made | one email at its arrival time |
| Feature x<sub>j</sub> | a measured input available to the model | sender age, token counts |
| Feature vector x | all input features for one example | numeric representation of the email |
| Label/target y | desired truth | spam = 1, legitimate = 0 |
| Model f<sub>θ</sub> | parameterized mapping | classifier producing spam probability |
| Prediction ŷ | output for an example | P(y = 1 ∣ x) = 0.92 |
| Loss ℓ(y, ŷ) | training-time error for one example | log loss |
| Metric | evaluation summary | recall at 99.9% legitimate-mail precision |

A model can be written:

> ŷ = f<sub>θ</sub>(x).

- f is a family of functions, such as linear models or decision trees.
- θ contains **parameters** learned from data, such as weights.
- x contains information available at prediction time.
- ŷ may be a value, probability, score, ranking, sequence, or action.

### Parameter versus hyperparameter

A **parameter** is learned by the training algorithm: a regression weight, tree
split, or neural-network weight. A **hyperparameter** configures the training or
model family: tree depth, regularization strength, learning rate, or number of
layers. Hyperparameters are chosen using training/validation procedures, never by
repeatedly optimizing against the final test set.

The boundary can depend on the method. A Bayesian method may treat a value as a
random variable to infer, whereas another pipeline may configure it manually.
The useful question is: *which process chooses this value and from which data?*

### Training versus inference

**Training** estimates parameters from data, usually by reducing an objective.
**Inference** uses the fitted model on a new input. In deep learning, “inference”
usually means prediction/serving; in statistics, the word can also mean drawing
conclusions about an unknown population. Clarify the context.

## 4. Learning as objective optimization

For supervised learning, the ideal goal is small error on future data from the
real environment. Let (X, Y) be a random future example drawn from distribution
P. The **population risk** is:

> R(θ) = E<sub>(X,Y)∼P</sub>[ℓ(Y, f<sub>θ</sub>(X))].

We do not know the full population distribution, so we minimize an estimate on
the training sample, called **empirical risk**:

> R̂<sub>n</sub>(θ) = (1/n) Σ<sub>i=1</sub><sup>n</sup> ℓ(y<sub>i</sub>, f<sub>θ</sub>(x<sub>i</sub>)).

Often we add regularization Ω(θ):

> θ* = arg min<sub>θ</sub> [(1/n) Σ<sub>i=1</sub><sup>n</sup> ℓ(y<sub>i</sub>, f<sub>θ</sub>(x<sub>i</sub>)) + λΩ(θ)].

Read arg min as “the parameter value that makes the expression smallest.”
λ controls how much the learning process prefers simpler or otherwise
constrained parameters. Training loss is a proxy; the real goal is useful,
safe performance on future product outcomes.

## 5. Learning paradigms

### 5.1 Supervised learning

Training data contains input–target pairs (x, y). Learn to predict y for new
x.

- Classification: choose a discrete category.
- Regression: predict a continuous quantity.
- Ranking: order candidates by relevance or utility.
- Structured prediction: predict related outputs, such as a tag per token.

Examples: spam classification, delivery-time prediction, search ranking.

### 5.2 Unsupervised learning

No ordinary target label is provided. The algorithm seeks structure in inputs:
clusters, low-dimensional representations, densities, or unusual observations.

Examples: compress high-dimensional measurements; group similar usage patterns;
identify outliers. A discovered cluster is a mathematical grouping, not proof of
a meaningful human category.

### 5.3 Semi-supervised learning

Use a small labeled set plus a larger unlabeled set. This is valuable when raw
examples are abundant but expert labels are expensive. Pseudo-labeling and
consistency regularization are common ideas. Incorrect pseudo-labels can reinforce
errors.

### 5.4 Self-supervised learning

Create a training signal from the data itself. A language model predicts hidden
or next tokens; a vision system may learn whether transformed views originate
from the same image. The “labels” are automatically constructed rather than
human-annotated. It is often used for pretraining representations, followed by
fine-tuning or prompting.

### 5.5 Reinforcement learning (RL)

An agent interacts with an environment. At state s<sub>t</sub>, it chooses action a<sub>t</sub>,
receives reward r<sub>t+1</sub>, and moves to a new state. It learns a **policy** that aims
to maximize expected cumulative reward, often discounted:

> G<sub>t</sub> = Σ<sub>k=0</sub><sup>∞</sup> γᵏ r<sub>t+k+1</sub>,  
> 0 ≤ γ ≤ 1.

With γ = 1 nothing is discounted. That needs episodes that end; otherwise the sum
may grow without limit.

RL differs from ordinary supervised learning because actions affect future data,
rewards may be delayed, and exploration can be costly or unsafe.

### 5.6 Active learning

The learner selects which examples should be labeled, often targeting uncertain
or representative cases. It can reduce labeling cost, but naïve uncertainty
sampling may overfocus on outliers or miss unknown regions.

### 5.7 Online, batch, and continual learning

- **Batch/offline learning:** train periodically on a collected dataset.
- **Online learning:** update parameters incrementally as observations arrive.
- **Continual learning:** retain and expand capabilities across changing tasks or
  distributions while avoiding catastrophic forgetting.

Online **inference** and online **learning** are different. A service can produce
predictions instantly while its model is retrained only weekly.

## 6. Task taxonomy

| Task | Output | Example | Typical metric family |
|----|----|----|----|
| Binary classification | one of two classes or a score | fraud/not fraud | precision, recall, PR-AUC, log loss |
| Multiclass classification | one of K classes | document topic | accuracy, macro-F1, cross-entropy |
| Multilabel classification | any subset of labels | image tags | per-label/micro/macro F1 |
| Regression | continuous value | delivery minutes | MAE, RMSE, quantile loss |
| Ranking | ordered candidates | search results | NDCG, MRR, recall@K |
| Recommendation | items or ranking | movies/products | recall@K, NDCG, online engagement |
| Forecasting | future sequence/value | next week's demand | backtested MAE/WAPE/quantile loss |
| Clustering | group assignment | behavior segments | stability, silhouette plus domain validation |
| Dimensionality reduction | compact representation | 500 features to 20 | reconstruction or downstream quality |
| Anomaly detection | unusualness score | equipment fault | precision/recall under sparse labels |
| Generation | new sequence/content | summary or code | task-specific quality, factuality, human rubric |
| Policy learning | action distribution | resource allocation | expected reward plus safety constraints |

One product can contain several tasks. Search commonly uses retrieval to get a
few hundred candidates and ranking to order the final list. A support assistant
may classify intent, retrieve documents, generate a response, and classify its
safety before display.

## 7. Discriminative versus generative modeling

A discriminative model learns a boundary or conditional relationship such as:

> P(Y ∣ X).

A generative probabilistic model learns how observed data could be produced,
such as P(X, Y) or P(X), enabling sampling or conditional generation.

Via Bayes' theorem:

> P(Y ∣ X) = [P(X ∣ Y) P(Y)] / P(X).

Naive Bayes is a classic generative classifier because it models P(X ∣ Y)
and P(Y). Logistic regression directly models P(Y ∣ X) and is
discriminative. Modern language models learn a factorization of sequence
probability:

> P(x<sub>1</sub>, …, x<sub>T</sub>) = ∏<sub>t=1</sub><sup>T</sup> P(x<sub>t</sub> ∣ x<sub>1</sub>, …, x<sub>t−1</sub>).

This equation says the probability of a sequence can be decomposed into a
product of next-token probabilities conditioned on previous tokens.

## 8. Prediction, decision, and policy are not the same

A model may estimate risk:

> s(x) = P(Y = 1 ∣ X = x).

A product then chooses an action using that score, costs, constraints, and rules:

> a = π(s(x), context, constraints).

For fraud, the same score may lead to:

- approve when risk is low;
- request extra authentication when risk is moderate;
- queue human review for high-value ambiguous transactions;
- decline when risk and expected cost are sufficiently high.

Keeping score and policy separate makes thresholds easier to update, lets policy
use context not allowed in model training, and supports differentiated actions.

## 9. Correlation, prediction, and causation

- **Correlation:** variables move together statistically.
- **Prediction:** one set of observations helps estimate another on unseen cases.
- **Causation:** changing one factor would change the outcome, all else suitably
  controlled.

A feature can be predictive without being causal. Umbrella use predicts rain but
does not cause it. This is acceptable for some stable predictive tasks, but a
policy intervention needs causal reasoning. For example, customers receiving
retention calls may churn more because high-risk customers were selected for the
call; observational data does not prove calls cause churn.

## 10. Common misconceptions

### “More data always beats a better algorithm”

Only if the data is relevant, sufficiently representative, correctly labeled,
legal to use, and adds signal. More duplicated, biased, stale, or leaky data can
make a model worse or merely increase cost.

### “A 95% accurate model is good”

Not enough information. If only 1% of cases are positive, always predicting
negative is 99% accurate. Utility depends on the confusion costs, threshold,
segments, calibration, and product outcome.

### “The model learns facts”

A model fits statistical structure encoded in its training process. Its output
may be uncertain, stale, context-sensitive, or unsupported. A fluent generated
answer is not evidence of truth.

### “Unsupervised means there is no supervision”

The training signal may be implicit or constructed. Model selection still uses
human choices, objectives, preprocessing, and evaluation criteria.

### “The most complex model is best”

The best choice satisfies quality, latency, cost, interpretability, data, safety,
and maintenance requirements. A calibrated logistic regression can be superior
to a large neural network in a low-data, high-governance setting.

## 11. Interview-ready summary

When asked “What is machine learning?” a strong answer has three layers:

1.  **Definition:** ML learns useful behavior or structure from data rather than
    explicitly programming every case.
2.  **Mathematical view:** select a function f<sub>θ</sub> and learn parameters by
    minimizing an empirical objective that should generalize to future data.
3.  **Engineering qualification:** the model is one component; problem framing,
    data validity, decision policy, evaluation, deployment, monitoring, and safety
    determine whether the product succeeds.

## 12. Check your understanding

1.  Is a shortest-path algorithm ML? Why or why not?
2.  Give a product that combines rules, optimization, and ML.
3.  In a credit-risk system, identify x, y, f<sub>θ</sub>, ŷ, a parameter,
    a hyperparameter, and the final decision policy.
4.  Why can low training loss coexist with a bad product?
5.  Explain self-supervision without saying “the data labels itself.”
6.  Why is an online prediction service not necessarily an online learner?
7.  Give a predictive feature that should not be interpreted causally.
8.  When might a simple rule be preferable to ML?
