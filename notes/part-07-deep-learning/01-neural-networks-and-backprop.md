# Chapter 1 — Neural Networks and Backpropagation

This lesson shows how a neural network learns. A very small one, with nine numbers in it, has
to control a staircase lamp. You calculate its guess by hand, find out which way each of the
nine numbers should move, and take one step. Then you run a program that repeats this until
the lamp is right.

You need a calculator with e and ln. Slopes and the chain rule are explained here with
numbers, and in general in [Part 2](../part-02-mathematics/03-calculus-and-optimization.md).

**Your way through:** the core is sections 1 to 8, about 12 minutes of reading plus your time
to calculate and to run the program. The sections after it are short notes to look things up.

## 1. A lamp that one neuron can't control

A staircase has one lamp and two switches, one downstairs and one upstairs. Whenever somebody
flips a switch, the lamp changes. So the lamp is on when exactly one switch is up:

| Switch 1 | Switch 2 | Lamp |
|---|---|---|
| down | down | off |
| down | up | on |
| up | down | on |
| up | up | off |

You could write this rule in one line of code. (It is the XOR of the two switches.) But we
pretend that nobody knows the rule, only these four cases. Machine learning usually begins like
this: there are examples, and the program has to find numbers that fit them.

The smallest part of a neural network is a **neuron**. It multiplies each input by a number,
the **weight** of this input. It adds up the results, and then it adds one more number, its
**bias**. Our inputs are the switches: up is 1, down is 0. Let us say that the lamp is on when
the neuron's sum is above 0.

Try the weights 1 and 1 and the bias −0.5. With both switches down the sum is −0.5, so the
lamp is off. With one switch up it is 0.5, so the lamp is on. Three cases are right. But with
both switches up the sum is 1.5, and the lamp is on when it should be off.

Could other numbers do it? Write down what each case asks for:

- Both down: the bias alone must **not** be above 0.
- Only switch 1 up: weight 1 + bias must be above 0.
- Only switch 2 up: weight 2 + bias must be above 0.
- Both up: weight 1 + weight 2 + bias must **not** be above 0.

Add the two lines in the middle: weight 1 + weight 2 + bias + bias is above 0. Now leave out
one bias. It was not above 0, so without it the sum can't get smaller, and
weight 1 + weight 2 + bias is above 0 too. The last line asks for the opposite. So no numbers
fit all four cases, and one neuron can't control this lamp.

## 2. Three neurons and nine numbers

We take three neurons. Two of them look at the switches. They are called **hidden neurons**,
because what they calculate is not the answer yet, and together they form a **layer**. The
third one, the **output neuron**, looks at their results and gives the answer. All three are a
small **neural network**.

```mermaid
flowchart LR
    X1["switch 1: x₁"] -->|"w₁₁"| A["hidden neuron 1: h₁"]
    X1 -->|"w₂₁"| B["hidden neuron 2: h₂"]
    X2["switch 2: x₂"] -->|"w₁₂"| A
    X2 -->|"w₂₂"| B
    A -->|"v₁"| O["output neuron: p"]
    B -->|"v₂"| O
```

Each neuron has two weights and a bias, which makes nine numbers:

| Neuron | Weights | Bias |
|---|---|---|
| hidden neuron 1 | w₁₁ = 1, w₁₂ = 0.5 | b₁ = 0 |
| hidden neuron 2 | w₂₁ = 0.5, w₂₂ = 1 | b₂ = 0 |
| output neuron | v₁ = 1, v₂ = −1 | c = 0 |

In w₁₂, the first digit names the neuron and the second digit the switch. These nine numbers
are the **parameters** of the network, and learning changes nothing else. We chose the start
numbers by hand, so that you can calculate easily and so that the learning works. They don't
control the lamp yet.

After its sum, each neuron does one more thing, its **activation function**:

- A hidden neuron uses **ReLU**: it turns a negative sum into 0 and keeps any other sum.
- The output neuron uses **sigmoid**, which turns any sum into a number between 0 and 1. We
  read this number as the probability that the lamp should be on.

Why do the hidden neurons need ReLU? Without it, the output neuron would calculate:

> 1 · (1 · x₁ + 0.5 · x₂) − 1 · (0.5 · x₁ + 1 · x₂) = 0.5 · x₁ − 0.5 · x₂

That is one neuron with the weights 0.5 and −0.5, and one neuron is not enough. The same
happens with any other numbers. ReLU prevents it, because its curve has a bend: it is flat
below 0 and rises above 0.

## 3. Forward: from the switches to a guess

We follow one case: switch 1 is up and switch 2 is down, so x = [1, 0]. The lamp should be on.
What does the network say with its start numbers? Calculating from the inputs to the answer is
called the **forward pass**.

### Step 1: the sums of the hidden neurons

> s₁ = w₁₁ · x₁ + w₁₂ · x₂ + b₁ = 1 · 1 + 0.5 · 0 + 0 = 1  
> s₂ = w₂₁ · x₁ + w₂₂ · x₂ + b₂ = 0.5 · 1 + 1 · 0 + 0 = 0.5

Each neuron weighs the same switches in its own way.

### Step 2: ReLU

> h₁ = s₁ = 1  
> h₂ = s₂ = 0.5

Both sums are above 0, so ReLU keeps them. In section 8 you will see a case where it matters.

### Step 3: the sum of the output neuron

> z = v₁ · h₁ + v₂ · h₂ + c = 1 · 1 + (−1) · 0.5 + 0 = 0.5

The first hidden neuron speaks for the lamp. The second one speaks against it, because its
weight v₂ is negative. The sum z is called the **logit**.

### Step 4: from the sum to a probability

Sigmoid is 1 / (1 + e⁻ᶻ), where e is about 2.718 (`math.exp` in Python). A z of 0 gives 0.5, a
larger z gives more and a smaller z gives less. Here e to the power of −0.5 is 0.60653:

> p = 1 / (1 + 0.60653) = 0.62246

Above 0.5 means "on", as a sum above 0 did in section 1. So the network says "on", but it is
not sure.

From here on we write most results with three digits, so this p becomes 0.622. If you
calculate with the rounded numbers, your last digit can differ by one or two.

## 4. The loss: how wrong the guess is

To improve the network, we need one number that says how wrong it is, the **loss**. Call the
answer that we want y: 1 for on, 0 for off. Take the probability that the network gave to this
answer, and then its negative natural logarithm:

> if y = 1: loss = −ln p  
> if y = 0: loss = −ln(1 − p)

In our case y is 1, so the loss is −ln 0.62246 = 0.474. (In Python, ln is `math.log`.)

Why a logarithm? The loss should be 0 for a sure and right answer, and very large for a sure
and wrong one:

| Probability given to the right answer | Loss |
|---:|---:|
| 0.99 | 0.010 |
| 0.9 | 0.105 |
| 0.5 | 0.693 |
| 0.01 | 4.605 |

This loss is called **binary cross-entropy**, binary because there are two possible answers.

## 5. Backward: which way each number should move

The loss should get smaller. So we ask the same question about each of the nine numbers:
**if this number grows a little, how does the loss change?** The answer is called the
**slope** of the number. With a slope of 2, the loss grows twice as much as the number. With a
negative slope, the loss falls when the number grows.

All nine numbers reach the loss only through z. So we begin at the end, with z, and go
backward.

### Step 1: the slope of z

> slope of z = p − y = 0.622 − 1 = −0.378

If z grows a little, the loss falls 0.378 times as much. That fits: the lamp should be on, and
a larger z says "on" more clearly. The closer p is to y, the smaller is this slope. A network
that is nearly right has little to change.

<details>
<summary>Why is it p − y?</summary>

There are two small steps from z to the loss. If z grows a little, p grows p · (1 − p) = 0.235
times as much. If p grows a little, the loss −ln p changes −1 / p = −1.607 times as much.
([Part 2](../part-02-mathematics/03-calculus-and-optimization.md) derives both in sections 4
and 9.) One after the other, they make 0.235 · (−1.607) = −0.378. In letters:

> p · (1 − p) · (−1 / p) = −(1 − p) = p − 1

Here y is 1, so this is p − y. For y = 0 the same calculation gives p, which is p − y again.

</details>

### Step 2: the output neuron

Look at z = v₁ · h₁ + v₂ · h₂ + c. If v₁ grows a little, z grows h₁ times as much. And from z
to the loss we know the way already. So we multiply:

> slope of v₁ = slope of z · h₁ = −0.378 · 1 = −0.378  
> slope of v₂ = slope of z · h₂ = −0.378 · 0.5 = −0.189  
> slope of c = slope of z · 1 = −0.378 · 1 = −0.378

v₂ was multiplied by 0.5 only, so it has half the influence. The bias c is added as it is, and
that is a factor of 1.

### Step 3: back into the hidden neurons

In z, the result h₁ is multiplied by v₁, and h₂ by v₂. So now these weights are the factors:

> slope of h₁ = slope of z · v₁ = −0.378 · 1 = −0.378  
> slope of h₂ = slope of z · v₂ = −0.378 · (−1) = 0.378

The second sign turns around: this neuron speaks against the lamp, so if its result grows, the
loss grows too.

One step further back is ReLU. Where a sum is above 0, its result grows with it, and the slope
stays the same. Where a sum is below 0, its result stays 0, and the slope is 0. (At exactly 0,
at the bend, programs usually take 0 too.) Here both sums are above 0:

> slope of s₁ = −0.378, slope of s₂ = 0.378

### Step 4: the weights of the hidden neurons

Look at s₁ = w₁₁ · x₁ + w₁₂ · x₂ + b₁. It is built like z, so we do the same as in step 2:

> slope of w₁₁ = slope of s₁ · x₁ = −0.378 · 1 = −0.378  
> slope of w₁₂ = slope of s₁ · x₂ = −0.378 · 0 = 0  
> slope of b₁ = slope of s₁ · 1 = −0.378 · 1 = −0.378

And for the second hidden neuron:

> slope of w₂₁ = slope of s₂ · x₁ = 0.378 · 1 = 0.378  
> slope of w₂₂ = slope of s₂ · x₂ = 0.378 · 0 = 0  
> slope of b₂ = slope of s₂ · 1 = 0.378 · 1 = 0.378

Why are two slopes 0? Switch 2 was down, so w₁₂ and w₂₂ were multiplied by 0. They had no part
in this guess, and changing them a little would not change it.

### What you have used

You used one rule again and again: the slope of a number is the slope of what it goes into,
times the factor it goes in with. This is the **chain rule**. Using it from the loss back to
the first weights, and keeping each slope for the next step, is called **backpropagation** or
the **backward pass**. All nine slopes together are the **gradient**.

Keeping the slopes is what makes it fast. One forward pass and one backward pass give the
slope of every number, whether there are nine of them or a billion.

**Your turn:** both switches are up, so x = [1, 1], and the lamp should be off. Calculate z, p
and the nine slopes, with the start numbers of section 2.

<details>
<summary>Answer</summary>

Forward: s₁ = 1.5 and s₂ = 1.5, so h₁ = 1.5 and h₂ = 1.5. Then z = 1.5 − 1.5 = 0 and p = 0.5.

Backward: y is 0, so the slope of z is 0.5 − 0 = 0.5.

| Neuron | Slope of its first weight | Slope of its second weight | Slope of its bias |
|---|---:|---:|---:|
| hidden neuron 1 | 0.5 | 0.5 | 0.5 |
| hidden neuron 2 | −0.5 | −0.5 | −0.5 |
| output neuron | 0.75 | 0.75 | 0.5 |

Nothing is 0 this time, because both switches were up.

</details>

## 6. Check the slopes by nudging

Are these slopes right? You can test each one without the chain rule: change one number a
little, calculate the loss again, and compare. Take w₂₁ and raise it from 0.5 to 0.6:

> s₂ = 0.6 · 1 + 1 · 0 + 0 = 0.6, so h₂ = 0.6  
> z = 1 · 1 + (−1) · 0.6 + 0 = 0.4  
> p = 0.59869, loss = −ln 0.59869 = 0.5130

The old loss, with four digits, was 0.4741. So while the number grew by 0.1, the loss grew by
0.0389:

> (0.5130 − 0.4741) / 0.1 = 0.389

That is close to the slope 0.378, but not equal. A nudge of 0.1 is not small, and the slope
changes on the way. The smaller the nudge, the closer the result. The program in section 8 adds
0.00001 to each of the nine numbers, and all nine slopes agree in three digits.

This test is called a **gradient check**. It is slow, because each number needs its own
forward pass. But a mistake in a backward pass raises no error, and this test finds it.

## 7. One step of learning

Now each number moves against its slope. Where the slope is negative, the number grows. Where
it is positive, the number shrinks:

> new number = old number − learning rate · slope

The **learning rate** decides how large the step is. We chose 0.5 by trying. Section 8 shows
what happens if it is much smaller or larger.

> w₁₁ = 1 − 0.5 · (−0.378) = 1.189  
> w₂₁ = 0.5 − 0.5 · 0.378 = 0.311  
> v₂ = −1 − 0.5 · (−0.189) = −0.906

w₁₂ and w₂₂ stay as they are, because their slopes are 0. The others move in the same way:
b₁ = 0.189, b₂ = −0.189, v₁ = 1.189 and c = 0.189. Go forward again with the new numbers:

> h₁ = 1.378, h₂ = 0.122, z = 1.715, p = 0.848, loss = 0.165

The loss fell from 0.474 to 0.165, so the guess for this case is better. But look at all four:

| Lamp should be | Switch 1 | Switch 2 | p before | p after | Guess |
|---|---:|---:|---:|---:|---|
| off | 0 | 0 | 0.500 | 0.602 | worse |
| on | 0 | 1 | 0.378 | 0.568 | better |
| on | 1 | 0 | 0.622 | 0.848 | better |
| off | 1 | 1 | 0.500 | 0.803 | worse |

The step knew only one case, and it learned "more light". So a program calculates the slopes
for several cases, a **batch**, and makes one step with their average. Our batch holds all
four cases. Large data sets are cut into many batches.

## 8. The same steps as a program

The program needs Python 3 and no packages. Save it as `lamp.py` and run `python3 lamp.py`. In
the code, `at_z` is the slope of z.

```python
# lamp.py: three neurons learn a staircase lamp. The start numbers are chosen by hand.
from math import exp, log

CASES = [([0, 0], 0), ([0, 1], 1), ([1, 0], 1), ([1, 1], 0)]  # switches x, wanted lamp y
NAMES = ["w11", "w12", "b1", "w21", "w22", "b2", "v1", "v2", "c"]
START = [1, 0.5, 0] + [0.5, 1, 0] + [1, -1, 0]  # two weights and a bias for each neuron

def forward(numbers, x):
    w11, w12, b1, w21, w22, b2, v1, v2, c = numbers
    s1 = w11 * x[0] + w12 * x[1] + b1
    s2 = w21 * x[0] + w22 * x[1] + b2
    h1, h2 = max(0, s1), max(0, s2)  # ReLU
    z = v1 * h1 + v2 * h2 + c
    return s1, s2, h1, h2, z, 1 / (1 + exp(-z))  # the last one is p

def loss(numbers, x, y):
    p = forward(numbers, x)[-1]
    return -log(p if y == 1 else 1 - p)

def backward(numbers, x, y):  # the nine slopes, in the order of NAMES
    s1, s2, h1, h2, z, p = forward(numbers, x)
    at_z = p - y
    at_s1 = at_z * numbers[6] if s1 > 0 else 0  # numbers[6] is v1
    at_s2 = at_z * numbers[7] if s2 > 0 else 0  # numbers[7] is v2
    return [at_s1 * x[0], at_s1 * x[1], at_s1, at_s2 * x[0], at_s2 * x[1], at_s2,
            at_z * h1, at_z * h2, at_z]

def nudge(numbers, i, size, x, y):  # the slope of one number, without the chain rule
    nudged = numbers[:i] + [numbers[i] + size] + numbers[i + 1:]
    return (loss(nudged, x, y) - loss(numbers, x, y)) / size

def step(numbers, cases):  # the learning rate is 0.5
    slopes = zip(*[backward(numbers, x, y) for x, y in cases])
    return [number - 0.5 * sum(each) / len(cases) for number, each in zip(numbers, slopes)]

def show(label, cells):  # adding 0.0 turns -0.0 into 0.0
    print(f"{label:12}" + "".join(f"{round(cell, 3) + 0.0:7.3f}" for cell in cells))

def show_cases(title, numbers):
    print(f"{title:12}     s1     s2     h1     h2      z      p   loss")
    for x, y in CASES:
        show(str(x), [*forward(numbers, x), loss(numbers, x, y)])

x, y = [1, 0], 1  # switch 1 is up, so the lamp should be on
slopes, after = backward(START, x, y), step(START, [(x, y)])
show_cases("before", START)
print("number        start  slope nudged  after")
for i, name in enumerate(NAMES):
    show(name, [START[i], slopes[i], nudge(START, i, 0.00001, x, y), after[i]])
show_cases("after a step", after)
numbers = START
for done in range(1, 2001):
    numbers = step(numbers, CASES)
    if done in (10, 100, 2000):
        show(f"{done} rounds", [forward(numbers, x)[-1] for x, y in CASES])
show_cases("learned", numbers)
```

It prints:

```text
before           s1     s2     h1     h2      z      p   loss
[0, 0]        0.000  0.000  0.000  0.000  0.000  0.500  0.693
[0, 1]        0.500  1.000  0.500  1.000 -0.500  0.378  0.974
[1, 0]        1.000  0.500  1.000  0.500  0.500  0.622  0.474
[1, 1]        1.500  1.500  1.500  1.500  0.000  0.500  0.693
number        start  slope nudged  after
w11           1.000 -0.378 -0.378  1.189
w12           0.500  0.000  0.000  0.500
b1            0.000 -0.378 -0.378  0.189
w21           0.500  0.378  0.378  0.311
w22           1.000  0.000  0.000  1.000
b2            0.000  0.378  0.378 -0.189
v1            1.000 -0.378 -0.378  1.189
v2           -1.000 -0.189 -0.189 -0.906
c             0.000 -0.378 -0.378  0.189
after a step     s1     s2     h1     h2      z      p   loss
[0, 0]        0.189 -0.189  0.189  0.000  0.413  0.602  0.921
[0, 1]        0.689  0.811  0.689  0.811  0.273  0.568  0.566
[1, 0]        1.378  0.122  1.378  0.122  1.715  0.848  0.165
[1, 1]        1.878  1.122  1.878  1.122  1.404  0.803  1.624
10 rounds     0.484  0.497  0.630  0.486
100 rounds    0.254  0.919  0.920  0.084
2000 rounds   0.006  0.999  0.999  0.001
learned          s1     s2     h1     h2      z      p   loss
[0, 0]       -0.002 -3.949  0.000  0.000 -5.179  0.006  0.006
[0, 1]        2.954 -0.001  2.954  0.000  7.003  0.999  0.001
[1, 0]        2.954 -0.001  2.954  0.000  7.003  0.999  0.001
[1, 1]        5.911  3.947  5.911  3.947 -7.362  0.001  0.001
```

### What you see

In the table "before", the line for [1, 0] holds sections 3 and 4. The next table holds
sections 5 to 7. The slopes of the backward pass and those found by nudging agree.

Then the program begins again with the start numbers and makes 2,000 steps, each with the
average of all four cases. After 100 of these rounds, all four probabilities are on the right
side of 0.5. After 2,000, they are close to 0 or 1.

The last table shows what the network has found:

- h₁ is 0 with no switch up, 2.954 with one and 5.911 with two. The first hidden neuron counts
  the switches that are up.
- h₂ is 0 until both switches are up, and then it is 3.947. Here ReLU matters: with no switch
  up, the sum s₂ is −3.949, and ReLU makes it 0.
- z is −5.179 with no switch up, so the lamp is off. One switch brings it to 7.003. With both,
  h₂ pulls it down to −7.362.

In words: on if a switch is up, but not if both are. Nobody wrote this rule into the program.
It came out of four cases and many small steps.

This success has two limits. The network knows its four cases by heart, and there is no fifth
case. In real tasks, it has to be tested with cases that it has never seen
([Part 1](../part-01-foundations/05-generalization-and-model-behavior.md)). And we chose start
numbers that work. From others, the same network can get stuck.

Now change the program, and say what you expect before you run it.

1. **Take out ReLU.** Write `h1, h2 = s1, s2`, and delete `if s1 > 0 else 0` and
   `if s2 > 0 else 0`. Now the three neurons can do no more than one. All four probabilities
   end at 0.500.
2. **Change the learning rate.** In `step`, write 0.01 instead of 0.5. After 2,000 rounds the
   probabilities are [0.449, 0.691, 0.718, 0.200]: right, but far from sure. Then write 2. Now
   the steps are so large that the loss goes up and down. Soon the second hidden neuron gives
   0 in all four cases. Then its slopes are 0 as well, so it can't learn any more, and all
   four probabilities end at 0.500.
3. **Make a mistake on purpose.** In `backward`, write `numbers[6]` in the line of `at_s2` too.
   In the second table, the two columns of slopes now differ for w₂₁ and b₂. But the program
   raises no error, and in the end even the lamp is right. So a good result doesn't prove that
   the slopes are right.

### Where you are now

This is the end of the core. You can calculate what a small network says, how wrong it is, and
which way each of its numbers should move. Large networks learn in the same way: forward, loss,
backward, step. They have more neurons, more layers and many more examples.

## 9. From linear model to multilayer network

One dense layer:

> z = Wx + b  
> a = φ(z)

For batch X shape (B, d<sub>in</sub>) and W shape (d<sub>out</sub>, d<sub>in</sub>):

> Z = XWᵀ + b, shape (B, d<sub>out</sub>)

An L-layer multilayer perceptron (MLP):

> a⁰ = x  
> zˡ = Wˡaˡ⁻¹ + bˡ  
> aˡ = φˡ(zˡ)

Without nonlinear φ, composition of linear/affine layers collapses to one affine
transformation. Nonlinearity creates expressive decision surfaces.

## 10. Neuron intuition and limits

A neuron computes weighted evidence plus bias, then activation. Do not interpret
ordinary hidden neurons as human concepts automatically. Representations are
distributed and basis-dependent; individual activation correlation is not causal
semantic proof.

Universal approximation results say sufficiently wide networks can approximate
continuous functions under conditions. They do not guarantee learnability,
efficient size, optimization, generalization, or safety.

## 11. Activations

### Sigmoid

> σ(z) = 1/(1 + e⁻ᶻ)  
> σ′(z) = σ(z)(1 − σ(z))

Good for binary/multilabel output probabilities. Hidden-layer problems: saturates,
gradient ≤ 0.25, non-zero-centered.

### tanh

Range (−1,1), zero-centered, but saturates. Used in recurrent gates/state.

### ReLU

> max(0, z)

Cheap, nonsaturating positive side, sparse activation. Dead ReLU when inputs stay
negative and gradient zero.

### Leaky/PReLU

Small learned/fixed negative slope reduces dead units, changes invariance.

### GELU/SiLU

Smooth gating-like activations common in transformers/modern nets. Slight compute
cost; selection often architecture-established and empirical.

### Softmax/output

Mutually exclusive K-class probabilities. Subtract max logit for stability. Use
framework cross-entropy from logits.

## 12. Losses

Match output/task:

- regression: MSE/MAE/Huber/quantile/distributional NLL;
- binary/multilabel: sigmoid binary cross-entropy per label;
- multiclass: softmax cross-entropy;
- ranking: pairwise/listwise losses;
- metric learning: contrastive/triplet/InfoNCE-like;
- sequence: token cross-entropy with masks;
- segmentation: pixel CE/Dice/focal combinations.

Loss reduction matters: mean per token/example versus sum changes gradient scale
with batch/sequence length. Mask padding correctly and define class weights.

## 13. Computational graph

For ŷ = σ(w x + b), L = BCE(y, ŷ):

```mermaid
flowchart LR
    X[x] --> M[multiply by w]
    W[w] --> M
    M --> A[add b]
    B[b] --> A
    A --> S[sigmoid]
    S --> L[loss with y]
    Y[y] --> L
```

Forward computes values. Backward computes local derivatives and combines via
chain rule. Shared values accumulate gradient contributions.

## 14. Reverse-mode backpropagation

If scalar L depends on intermediate z and parameter θ:

> dL/dθ = (dL/dz)(dz/dθ)

For a node feeding multiple paths, derivatives add.

Reverse algorithm:

1. topologically execute forward and store required intermediates;
2. seed dL/dL = 1;
3. traverse graph reverse topological order;
4. multiply upstream gradient by local Jacobian;
5. sum into each parent gradient.

Time is usually comparable constant factor of forward; memory stores activations.

## 15. Dense layer backward

Batch convention:

> Z = XWᵀ + b

Shapes:

- X: B × d<sub>in</sub>
- W: d<sub>out</sub> × d<sub>in</sub>
- Z and upstream G = ∂L/∂Z: B × d<sub>out</sub>

Gradients:

> ∂L/∂X = GW  
> ∂L/∂W = GᵀX  
> ∂L/∂b = row-sum of G

If loss mean over batch, upstream G already contains 1/B depending implementation.
Shape-check every gradient.

## 16. Activation backward

Elementwise A = φ(Z):

> ∂L/∂Z = (∂L/∂A) ⊙ φ′(Z)

For ReLU, mask Z > 0. In-place ReLU can destroy Z needed for backward unless
autograd/framework manages saved mask/version.

## 17. Softmax cross-entropy gradient

For one-hot y and probability p:

> ∂L/∂z = p − y

This compact derivative comes from softmax Jacobian plus CE. Do not explicitly
form K × K Jacobian; fused kernels are stable/efficient.

For label smoothing ε, target becomes mixture with uniform (definition varies),
so gradient p − y<sub>smooth</sub>. It regularizes confidence but changes calibration
and target semantics.

## 18. Parameters, state, and modes

Trainable parameters: weights/biases/norm affine values.

Non-trainable state: BatchNorm running statistics, vocabulary, masks/config.

Training/evaluation modes change dropout and BatchNorm. Forgetting `eval()` makes
evaluation stochastic/mismatched; forgetting `train()` after validation disables
training behavior.

## 19. Parameter sharing

Same parameter used multiple times accumulates gradients. Examples:

- convolution kernel across spatial locations;
- recurrent cell across time;
- tied input/output embeddings;
- Siamese encoder branches.

Sharing encodes invariance, reduces parameters, and couples learning.

## 20. Initialization symmetry

If all hidden weights initialized identically, units receive identical gradients
and remain identical. Random initialization breaks symmetry. Biases can often start
zero because random incoming weights already differentiate units.

Initialization scale must preserve forward activation and backward gradient
variance across depth.

## 21. Vanishing and exploding gradients

Backprop multiplies Jacobians across layers/time. If typical singular values/
derivatives < 1, gradients vanish; > 1, explode.

Consequences:

- early layers learn slowly;
- unstable loss/NaNs;
- long-range RNN dependence fails;
- optimization sensitive to depth.

Mitigations:

- Xavier/He initialization;
- ReLU-like/non-saturating activations;
- normalization;
- residual connections;
- gated recurrence;
- gradient clipping;
- learning-rate control;
- shorter paths/architecture.

## 22. Residual connections

> y = F(x) + x

Gradient includes identity path:

> ∂y/∂x = ∂F/∂x + I

This improves gradient/information flow and lets layers learn residual changes.
Shapes must match or projection used. Residuals do not guarantee stability without
normalization/scaling.

## 23. Autograd pitfalls

- detaching tensor/using non-autograd operations;
- converting to Python/NumPy in graph;
- in-place mutation of saved values;
- forgetting zero gradients (frameworks accumulate by default);
- backward through freed graph repeatedly;
- retaining graph unnecessarily and leaking memory;
- non-scalar backward without upstream vector;
- missing mask causing padding gradient;
- parameters not registered in module/container;
- gradient computed but optimizer references different parameter object.

## 24. Gradient checking

Central difference per parameter:

> numeric ≈ [L(θ + h) − L(θ − h)]/(2h)

Relative difference:

> |analytic − numeric| / max(1, |analytic|, |numeric|)

Use tiny deterministic network, float64, no dropout/BatchNorm update, moderate h,
and avoid nondifferentiable points. Check random coordinates/directional derivative
for large parameter arrays.

## 25. Tiny autograd design exercise

Implement scalar `Value` containing:

- numeric data;
- gradient;
- parents;
- operation/local backward closure;
- topological backward.

Then implement +, ×, power, exp, tanh/ReLU and train a 2-layer MLP on XOR. Tests:
finite differences, shared-node accumulation, repeated backward policy, zeroing.

## 26. Exercises

1. Derive dense-layer gradients with dimensions.
2. Derive sigmoid + BCE simplification.
3. Draw graph for two-layer MLP and backprop one example numerically.
4. Show why identical initialization preserves symmetry.
5. Build tiny autograd and gradient-check it.

