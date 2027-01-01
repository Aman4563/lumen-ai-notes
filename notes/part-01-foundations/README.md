# Part 1 — AI/ML Foundations and Problem Framing

## Purpose

This part builds the mental model used by every later algorithm and system.
After completing it, you should be able to look at a vague request such as
“use AI to reduce payment fraud” and turn it into a measurable, testable, safe
engineering proposal.

No prior ML knowledge is assumed. Small amounts of algebra appear, but every
symbol is explained. The full mathematical treatment comes in Part 2.

## Three reading depths

The same notes support different starting points:

| Reader | First pass | Second pass | Evidence of mastery |
|---|---|---|---|
| Complete beginner | Read intuition, examples, diagrams, and “why it matters” sections | Learn notation and calculate small examples | Explain each idea in ordinary language and finish Level 1 questions |
| Intermediate learner | Read every section and reproduce formulas/metrics | Perform leakage audits and error analysis | Complete calculation drills and the capstone without copying |
| Advanced/interview reader | Skim definitions; focus on assumptions, failure modes, trade-offs, and production sections | Challenge each design under scale, shift, safety, and cost | Defend alternatives and Level 3 prompts aloud |

Do not skip the beginner explanation merely because you have used an API. Senior
interviews often expose gaps in definitions, assumptions, and measurement.

## Portable formula format

Equations are written in Unicode, with raised and lowered signs where they are
needed, rather than in extension-dependent math delimiters. They read the same
on GitHub, in ordinary Markdown previews and in the app. Each formula is
followed by a verbal interpretation and, where useful, a numerical example.

## Learning objectives

By the end, you should be able to:

1.  distinguish AI, ML, deep learning, and generative AI;
2.  identify the learning paradigm and task type in a product scenario;
3.  define examples, features, labels, predictions, parameters, and objectives;
4.  decide whether ML is appropriate and propose a non-ML baseline;
5.  transform a business goal into a target, dataset, loss, metric, and constraint;
6.  design train/validation/test splits without common forms of leakage;
7.  calculate and select classification and regression metrics;
8.  explain generalization, overfitting, bias/variance, regularization, and shift;
9.  describe training, serving, monitoring, retraining, and feedback loops; and
10. give structured, senior-level answers to foundation interview questions.

## Chapter map

| Order | Chapter | Core question |
|---:|----|----|
| 1 | [The AI/ML mental model](01-ai-ml-mental-model.md) | What exactly is being learned? |
| 2 | [Problem framing and objectives](02-problem-framing-and-objectives.md) | What should the system predict or decide? |
| 3 | [Data, splitting, leakage, and shift](03-data-splits-leakage-and-shift.md) | What evidence may the model legitimately learn from? |
| 4 | [Evaluation and metrics](04-evaluation-and-metrics.md) | How will we know whether it is useful? |
| 5 | [Generalization and model behavior](05-generalization-and-model-behavior.md) | Why does a model fail on unseen data? |
| 6 | [Production lifecycle and responsible AI](06-production-lifecycle-and-responsible-ai.md) | What surrounds the model in a real system? |
| 7 | [Interview workbook and capstone](07-interview-workbook.md) | Can you apply and communicate the foundation? |
| Appendix | [Glossary](08-glossary.md) | What does each foundational term mean? |

## The unifying picture

```mermaid
flowchart TD
    A[User or business need] --> B[Decision to improve]
    B --> C[ML formulation<br/>example, inputs, target, output]
    C --> D[Data generation and labeling]
    D --> E[Train and validate]
    E --> F[Offline evaluation]
    F -->|passes gates| G[Controlled deployment]
    F -->|fails| C
    G --> H[Prediction or generated output]
    H --> I[Product action]
    I --> J[Outcome and feedback]
    J --> K[Monitoring and new data]
    K --> D
    L[Safety, privacy, fairness, cost, latency] -. constrain .-> C
    L -. constrain .-> G
    L -. constrain .-> I
```

The important insight is that the model is only one box. A perfect model inside
a poorly framed, leaky, unsafe, or unreliable system is a failed product.

## Suggested study plan

Use 10–14 days at 1.5–2 hours per day, or move faster if you already have an
engineering background.

| Session | Work                                                       |
|--------:|------------------------------------------------------------|
|     1–2 | Chapter 1; build a one-page vocabulary map from memory     |
|     3–4 | Chapter 2; frame three ordinary products as ML problems    |
|     5–6 | Chapter 3; audit example datasets for leakage              |
|     7–8 | Chapter 4; calculate metrics by hand and choose thresholds |
|       9 | Chapter 5; interpret learning curves and failure modes     |
|      10 | Chapter 6; sketch a training/serving architecture          |
|   11–12 | Workbook questions without notes                           |
|   13–14 | Capstone, review, and repair weak areas                    |

## Conventions used in formulas

| Symbol | Meaning |
|----|----|
| x | one input/example, usually a vector of features |
| x<sub>j</sub> | the j-th feature of an example |
| y | true target/label |
| ŷ | model prediction, read “y-hat” |
| f<sub>θ</sub> | model/function controlled by parameters θ |
| n | number of examples |
| d | number of features/dimensions |
| 𝒟 | dataset or data-generating distribution, depending on context |
| L or ℓ | loss function |
| E | expectation, a probability-weighted average |
| Σ | summation |

For a supervised dataset with n examples and d features:

> 𝒟 = {(x<sub>i</sub>, y<sub>i</sub>)}<sub>i=1</sub><sup>n</sup>,  
> x<sub>i</sub> ∈ ℝᵈ.

Read this as: “the dataset contains pairs (x<sub>i</sub>, y<sub>i</sub>) indexed from 1 through
n; each input x<sub>i</sub> is a d-dimensional real-valued vector.” Categorical or
text features need not literally begin as real numbers; the mathematical model
eventually represents them numerically.

## Mastery rule

Before moving to Part 2, complete the capstone and answer at least 80% of the
Level 1/2 interview questions without notes. Do not memorize exact wording.
Explain the causal chain behind each answer.
