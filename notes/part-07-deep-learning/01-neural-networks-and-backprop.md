# Chapter 1 — Neural Networks and Backpropagation

This lesson shows how a neural network learns. A very small one, with nine numbers in it, has
to control a staircase lamp. You calculate its guess by hand, find out which way each of the
nine numbers should move, and take one step. Then you run a program that repeats this until
the lamp is right.

You need a calculator with e and ln. Slopes and the chain rule are explained here with
numbers, and in general in [Part 2](../part-02-mathematics/03-calculus-and-optimization.md).

**Your way through:** the core is sections 1 to 8, about 13 minutes of reading plus your time
to calculate and to run the program. After it come a program that finds the slopes by itself
(section 9), start numbers and networks that get stuck (section 10), whole batches (section
11), questions (section 12) and a reference.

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
pretend that nobody knows the rule, only these four cases. The program has to find numbers that
fit them.

The smallest part of a neural network is a **neuron**. It multiplies each input by a number,
the **weight** of this input. It adds up the results, and then it adds one more number, its
**bias**. Our inputs are the switches: up is 1, down is 0. Let us say that the lamp is on when
the neuron's sum is above 0.

Try the weights 1 and 1 and the bias −0.5. The sum is −0.5 with no switch up, 0.5 with one and
1.5 with both. So three cases are right, but with both switches up the lamp is on when it
should be off.

Could other numbers do it? Call the weights w₁ and w₂ and the bias b. Each case asks for
something:

- Both down: b must **not** be above 0.
- Only switch 1 up: w₁ + b must be above 0.
- Only switch 2 up: w₂ + b must be above 0.
- Both up: w₁ + w₂ + b must **not** be above 0.

Add the two lines in the middle, and then move one b to the other side:

> w₁ + w₂ + b + b > 0, so w₁ + w₂ + b > −b

Because b is not above 0, −b is not below 0. So w₁ + w₂ + b is above 0, and the last line asks
for the opposite. No numbers fit all four cases.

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
| hidden neuron 1 | w₁₁ = 1, w₁₂ = 1 | b₁ = 1 |
| hidden neuron 2 | w₂₁ = 2, w₂₂ = 1 | b₂ = −0.5 |
| output neuron | v₁ = 0.5, v₂ = −1 | c = 0 |

The two digits of a weight mean "to, from": w₁₂ goes to hidden neuron 1 and comes from
switch 2. These nine numbers are the **parameters** of the network, and learning changes
nothing else. We chose the start numbers by hand, so that the calculation is short and the
learning works. They don't control the lamp yet.

After its sum, each neuron does one more thing, its **activation function**:

- A hidden neuron uses **ReLU**: it turns a negative sum into 0 and keeps any other sum.
- The output neuron uses **sigmoid**, which turns any sum into a number between 0 and 1. We
  read this number as the probability that the lamp should be on.

Why do the hidden neurons need ReLU? Without it, the output neuron would calculate:

> 0.5 · (x₁ + x₂ + 1) − 1 · (2 · x₁ + x₂ − 0.5) = −1.5 · x₁ − 0.5 · x₂ + 1

That is one neuron with the weights −1.5 and −0.5 and the bias 1, and one neuron is not
enough. The same happens with any other numbers. Now see what ReLU does in a hidden neuron
with the weights 4 and 4 and the bias −4:

| Switches up | Sum | After ReLU |
|---|---:|---:|
| none | −4 | 0 |
| one | 0 | 0 |
| both | 4 | 4 |

The sum grows by 4 with each switch, whatever the other switch does. But after ReLU, the neuron
is silent until both switches are up. So it can turn the lamp off in exactly the case that the
neuron in section 1 got wrong.

## 3. Forward: from the switches to a guess

We follow one case: switch 1 is up and switch 2 is down, so x = [1, 0]. The lamp should be on.
What does the network say with its start numbers? Calculating from the inputs to the answer is
called the **forward pass**.

### Step 1: the sums of the hidden neurons

> s₁ = w₁₁ · x₁ + w₁₂ · x₂ + b₁ = 1 · 1 + 1 · 0 + 1 = 2  
> s₂ = w₂₁ · x₁ + w₂₂ · x₂ + b₂ = 2 · 1 + 1 · 0 − 0.5 = 1.5

Each neuron weighs the same switches in its own way.

### Step 2: ReLU

> h₁ = s₁ = 2  
> h₂ = s₂ = 1.5

Both sums are above 0, so ReLU keeps them. With both switches down, s₂ would be −0.5, and h₂
would be 0.

### Step 3: the sum of the output neuron

> z = v₁ · h₁ + v₂ · h₂ + c = 0.5 · 2 + (−1) · 1.5 + 0 = −0.5

The first hidden neuron speaks for the lamp. The second one speaks against it, because its
weight v₂ is negative.

### Step 4: from the sum to a probability

Sigmoid is 1 / (1 + e⁻ᶻ), where e is about 2.718 (`math.exp` in Python). A z of 0 gives 0.5, a
larger z gives more and a smaller z gives less. Here −z is 0.5, and e to the power of 0.5 is
1.64872:

> p = 1 / (1 + 1.64872) = 0.37754

Above 0.5 means "on", as a sum above 0 did in section 1. So the network says "off", and that
is wrong.

From here on we write most results with three digits, so this p becomes 0.378. If you
calculate with the rounded numbers, your last digit can differ by one or two.

## 4. The loss: how wrong the guess is

To improve the network, we need one number that says how wrong it is, the **loss**. Call the
answer that we want y: 1 for on, 0 for off. Take the probability that the network gave to this
answer, and then its negative natural logarithm:

> if y = 1: loss = −ln p  
> if y = 0: loss = −ln(1 − p)

In our case y is 1, so the loss is −ln 0.37754 = 0.974. (In Python, ln is `math.log`.)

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

Try it. Let z grow by 0.1, from −0.5 to −0.4, and calculate the loss again:

> p = 1 / (1 + 1.49182) = 0.40131, loss = −ln 0.40131 = 0.9130

With four digits, the old loss was 0.9741. So for each unit of z the loss changes by:

> (0.9130 − 0.9741) / 0.1 = −0.611

The loss falls, because the lamp should be on and a larger z says "on" more clearly. With
smaller and smaller changes of z, the result comes closer to −0.622. For this loss, a short
rule gives this number at once. It is the guess minus the answer that we want:

> slope of z = p − y = 0.37754 − 1 = −0.62246

So a guess far from the answer has a large slope, and a guess that is nearly right has a small
one.

<details>
<summary>Why is it exactly p − y?</summary>

Two facts about slopes are enough. The slope of ln t is 1 / t. And e to the power of t has
itself as its slope, so the slope of e⁻ᶻ is −e⁻ᶻ. (The minus is there because −z falls when z
grows.)

For y = 1, the loss is −ln p with p = 1 / (1 + e⁻ᶻ), and that is the same as ln(1 + e⁻ᶻ). If z
grows a little, 1 + e⁻ᶻ changes −e⁻ᶻ times as much, and its logarithm changes 1 / (1 + e⁻ᶻ)
times as much as that:

> slope of z = −e⁻ᶻ / (1 + e⁻ᶻ) = −1.64872 / 2.64872 = −0.62246

Because 1 − p is e⁻ᶻ / (1 + e⁻ᶻ), this slope is −(1 − p) = p − 1, and here y is 1.

For y = 0 the loss is −ln(1 − p), which is z + ln(1 + e⁻ᶻ), so its slope is
1 − (1 − p) = p, and that is p − y again.

</details>

### Step 2: the output neuron

Look at z = v₁ · h₁ + v₂ · h₂ + c. If v₁ grows a little, z grows h₁ times as much. And from z
to the loss we know the way already. So we multiply:

> slope of v₁ = slope of z · h₁ = −0.62246 · 2 = −1.245  
> slope of v₂ = slope of z · h₂ = −0.62246 · 1.5 = −0.934  
> slope of c = slope of z · 1 = −0.62246 · 1 = −0.622

v₁ is multiplied by the largest number, so it has the most influence on this guess. The bias c
is added as it is, and that is a factor of 1.

### Step 3: back into the hidden neurons

In z, the result h₁ is multiplied by v₁, and h₂ by v₂. So now these weights are the factors:

> slope of h₁ = slope of z · v₁ = −0.62246 · 0.5 = −0.311  
> slope of h₂ = slope of z · v₂ = −0.62246 · (−1) = 0.622

The slope of h₂ is positive, because the second hidden neuron speaks against the lamp: if h₂
grows, the loss grows.

One step further back is ReLU. Where a sum is above 0, its result grows by the same amount, so
the factor is 1. Where a sum is below 0, its result stays 0, so the factor is 0. (At exactly 0,
at the bend, programs usually take 0 too.) Here both sums are above 0:

> slope of s₁ = slope of h₁ · 1 = −0.311 · 1 = −0.311  
> slope of s₂ = slope of h₂ · 1 = 0.622 · 1 = 0.622

### Step 4: the weights of the hidden neurons

Look at s₁ = w₁₁ · x₁ + w₁₂ · x₂ + b₁. It is built like z, so we do the same as in step 2:

> slope of w₁₁ = slope of s₁ · x₁ = −0.311 · 1 = −0.311  
> slope of w₁₂ = slope of s₁ · x₂ = −0.311 · 0 = 0  
> slope of b₁ = slope of s₁ · 1 = −0.311 · 1 = −0.311

And for the second hidden neuron:

> slope of w₂₁ = slope of s₂ · x₁ = 0.622 · 1 = 0.622  
> slope of w₂₂ = slope of s₂ · x₂ = 0.622 · 0 = 0  
> slope of b₂ = slope of s₂ · 1 = 0.622 · 1 = 0.622

Why are two slopes 0? Switch 2 was down, so w₁₂ and w₂₂ were multiplied by 0. They had no part
in this guess, and changing them a little would not change it.

### What you have used

You used one rule again and again: the slope of a number is the slope of what it goes into,
times the factor it goes in with. This is the **chain rule**. In our network, each weight and
each result goes into one place. In larger networks, a result goes into many neurons of the next
layer. Then you use the rule once for each of them and add up what you get.

Using the chain rule from the loss back to the first weights, and keeping each slope for the
next step, is called **backpropagation** or the **backward pass**. All nine slopes together
are the **gradient**. Keeping the slopes is what makes it fast: one forward pass and one
backward pass give the slope of every number, whether there are nine of them or a billion.

**Your turn:** both switches are up, so x = [1, 1], and the lamp should be off. Calculate z, p
and the nine slopes, with the start numbers of section 2.

<details>
<summary>Answer</summary>

Forward: s₁ = 3 and s₂ = 2.5, so h₁ = 3 and h₂ = 2.5. Then z = 0.5 · 3 − 2.5 = −1 and
p = 1 / (1 + 2.71828) = 0.26894.

Backward: y is 0, so the slope of z is 0.26894 − 0 = 0.26894.

| Neuron | Slope of its first weight | Slope of its second weight | Slope of its bias |
|---|---:|---:|---:|
| hidden neuron 1 | 0.134 | 0.134 | 0.134 |
| hidden neuron 2 | −0.269 | −0.269 | −0.269 |
| output neuron | 0.807 | 0.672 | 0.269 |

No slope is 0 this time, because both switches were up.

</details>

## 6. Check the slopes by nudging

Are these slopes right? You can test each one as we tested z: change one number a little,
calculate the loss again, and compare. Raise w₂₁ from 2 to 2.1. Then s₂ is 1.6, z is −0.6, p
is 0.35434 and the loss is 1.0375:

> (1.0375 − 0.9741) / 0.1 = 0.634

That is close to the slope 0.622, but 0.1 is not a small change. The program in section 8 adds
0.00001, and then the slopes agree in three digits.

This test is called a **gradient check**. It is slow, because each number needs its own
forward pass. But a mistake in a backward pass raises no error, and this test finds it. One
case is not enough, though. With [1, 0], the slopes of w₁₂ and w₂₂ are 0 because switch 2 is
down, so a mistake in them stays hidden. Therefore the program compares all nine slopes in all
four cases and prints the largest gap.

## 7. One step of learning

Now each number moves against its slope. Where the slope is negative, the number grows. Where
it is positive, the number shrinks:

> new number = old number − learning rate · slope

The **learning rate** decides how large the step is. We chose 0.5 by trying. Why multiply by
the slope, and not use only its sign? A number with a large slope has much influence on the
loss, so it is worth moving further. And near the right answer the slopes get small, and so do
the steps.

> w₁₁ = 1 − 0.5 · (−0.311) = 1.156  
> w₂₁ = 2 − 0.5 · 0.622 = 1.689  
> v₁ = 0.5 − 0.5 · (−1.245) = 1.122

w₁₂ and w₂₂ stay as they are, because their slopes are 0. The others move in the same way:
b₁ = 1.156, b₂ = −0.811, v₂ = −0.533 and c = 0.311. Go forward again with the new numbers:

> h₁ = 2.311, h₂ = 0.878, z = 2.438, p = 0.920, loss = 0.084

The loss fell from 0.974 to 0.084, and now the network says "on". But look at all four cases:

| Lamp should be | Switch 1 | Switch 2 | p before | p after | Guess |
|---|---:|---:|---:|---:|---|
| off | 0 | 0 | 0.622 | 0.833 | worse |
| on | 0 | 1 | 0.622 | 0.933 | better |
| on | 1 | 0 | 0.378 | 0.920 | better |
| off | 1 | 1 | 0.269 | 0.954 | worse |

The step knew only one case, and it learned "more light". So a program calculates the slopes
for several cases, a **batch**, and makes one step with their average. Our batch holds all
four cases. Large data sets are cut into many batches.

## 8. The same steps as a program

The program needs Python 3 and no packages. Save it as `lamp.py` and run `python3 lamp.py`.

```python
# lamp.py: three neurons learn a staircase lamp. The start numbers are chosen by hand.
from math import exp, log

CASES = [([0, 0], 0), ([0, 1], 1), ([1, 0], 1), ([1, 1], 0)]  # switches x, wanted lamp y
NAMES = ["w11", "w12", "b1", "w21", "w22", "b2", "v1", "v2", "c"]
START = [1, 1, 1] + [2, 1, -0.5] + [0.5, -1, 0]  # two weights and a bias for each neuron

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
    at_z = p - y  # the slope of z
    at_s1 = at_z * numbers[6] if s1 > 0 else 0  # numbers[6] is v1
    at_s2 = at_z * numbers[7] if s2 > 0 else 0  # numbers[7] is v2
    return [at_s1 * x[0], at_s1 * x[1], at_s1, at_s2 * x[0], at_s2 * x[1], at_s2,
            at_z * h1, at_z * h2, at_z]

def nudge(numbers, i, x, y):  # the slope of one number, without the chain rule
    nudged = numbers[:i] + [numbers[i] + 0.00001] + numbers[i + 1:]
    return (loss(nudged, x, y) - loss(numbers, x, y)) / 0.00001

def step(numbers, cases):  # the learning rate is 0.5
    slopes = zip(*[backward(numbers, x, y) for x, y in cases])  # for each number, one slope per case
    return [number - 0.5 * sum(each) / len(cases) for number, each in zip(numbers, slopes)]

def show(label, cells, width=7):  # adding 0.0 turns -0.0 into 0.0
    print(f"{label:12}" + "".join(f"{round(cell, 3) + 0.0:{width}.3f}" for cell in cells))

def show_cases(title, numbers):
    print(f"{title:12}     s1     s2     h1     h2      z      p   loss")
    for x, y in CASES:
        show(str(x), [*forward(numbers, x), loss(numbers, x, y)])

x, y = [1, 0], 1  # switch 1 is up, so the lamp should be on
slopes, after = backward(START, x, y), step(START, [(x, y)])
show_cases("start", START)
print("number            start        slope   by nudging after a step")
for i, name in enumerate(NAMES):
    show(name, [START[i], slopes[i], nudge(START, i, x, y), after[i]], 13)
show("largest gap", [max(abs(slope - nudge(START, i, x, y)) for x, y in CASES
                         for i, slope in enumerate(backward(START, x, y)))])
show_cases("after a step", after)
print("rounds      " + "".join(f" {x}" for x, y in CASES) + " average loss")
for done in range(2001):
    numbers = step(numbers, CASES) if done else START
    if done in (0, 1, 10, 100, 2000):
        show(str(done), [*(forward(numbers, x)[-1] for x, y in CASES),
                         sum(loss(numbers, x, y) for x, y in CASES) / 4])
for i in 0, 3, 6:
    show(" ".join(NAMES[i:i + 3]), numbers[i:i + 3])
```

It prints:

```text
start            s1     s2     h1     h2      z      p   loss
[0, 0]        1.000 -0.500  1.000  0.000  0.500  0.622  0.974
[0, 1]        2.000  0.500  2.000  0.500  0.500  0.622  0.474
[1, 0]        2.000  1.500  2.000  1.500 -0.500  0.378  0.974
[1, 1]        3.000  2.500  3.000  2.500 -1.000  0.269  0.313
number            start        slope   by nudging after a step
w11                 1.000       -0.311       -0.311        1.156
w12                 1.000        0.000        0.000        1.000
b1                  1.000       -0.311       -0.311        1.156
w21                 2.000        0.622        0.622        1.689
w22                 1.000        0.000        0.000        1.000
b2                 -0.500        0.622        0.622       -0.811
v1                  0.500       -1.245       -1.245        1.122
v2                 -1.000       -0.934       -0.934       -0.533
c                   0.000       -0.622       -0.622        0.311
largest gap   0.000
after a step     s1     s2     h1     h2      z      p   loss
[0, 0]        1.156 -0.811  1.156  0.000  1.608  0.833  1.791
[0, 1]        2.156  0.189  2.156  0.189  2.630  0.933  0.070
[1, 0]        2.311  0.878  2.311  0.878  2.438  0.920  0.084
[1, 1]        3.311  1.878  3.311  1.878  3.027  0.954  3.074
rounds       [0, 0] [0, 1] [1, 0] [1, 1] average loss
0             0.622  0.622  0.378  0.269  0.684
1             0.643  0.688  0.471  0.384  0.660
10            0.575  0.688  0.520  0.352  0.579
100           0.204  0.925  0.927  0.047  0.108
2000          0.006  0.999  0.999  0.001  0.002
w11 w12 b1    3.061  3.061  0.000
w21 w22 b2    4.026  4.026 -4.026
v1 v2 c       3.988 -6.607 -5.187
```

### What you see

You find your own results in the line [1, 0] and in the table of the nine numbers. For the
rounds, the program begins again with the start numbers. Each round is one step with the
average of all four cases. After 100 rounds, all four probabilities are on the right side of
0.5. After 2,000, the average loss has fallen from 0.684 to 0.002.

The last three lines are the nine numbers that the program has found:

- **Hidden neuron 1** has the weights 3.061 and 3.061 and the bias 0.000. It counts the
  switches that are up, with about 3 for each.
- **Hidden neuron 2** has 4.026, 4.026 and −4.026. That is nearly the neuron from the table in
  section 2: it is silent until both switches are up.
- **The output neuron** has the bias −5.187, so without a switch the lamp is off. Its weights
  are 3.988 for h₁ and −6.607 for h₂.

In words: on if a switch is up, but not if both are. Nobody wrote this rule into the program.
It came out of four cases and many small steps. And it needs ReLU. With both switches down, s₂
is −4.026. Without ReLU, this would be multiplied by −6.607, z would be about 21, and the lamp
would be on.

Two limits: the network knows its four cases by heart, and there is no fifth case. In real
tasks, it has to be tested with cases that it has never seen
([Part 1](../part-01-foundations/05-generalization-and-model-behavior.md)). And we chose start
numbers that work. Section 10 shows how often random ones do.

### Change the program

Before you run it, say what you expect. Undo each change before the next one.

1. **Take out ReLU.** Write `h1, h2 = s1, s2`, and delete `if s1 > 0 else 0` and
   `if s2 > 0 else 0`.
2. **Change the learning rate.** In `step`, write 0.01 instead of 0.5. Then write 3.
3. **Make a mistake on purpose.** In `backward`, write `numbers[6]` in the line of `at_s2` too.
   Which lines of the output show the mistake?

<details>
<summary>What happens</summary>

1. All four probabilities end at 0.500, because without ReLU the network is one neuron again.
   Two cases want the lamp on and two want it off. At 0.500 they pull each number equally hard
   in both directions, so all average slopes are 0 and nothing moves any more.
2. With 0.01 the steps are too small. After 2,000 rounds all four answers are on the right
   side but far from sure: [0.485, 0.741, 0.769, 0.141]. With 3 the steps are too large. After
   one round, the average loss has grown from 0.684 to 0.944. Soon both hidden neurons give 0
   in all four cases. Then their slopes are 0 too, so they never change again. Only c is left,
   one number for all cases. Two cases pull it up and two down, and it ends at 0.500.
3. The program raises no error. In the table, w₂₁ and b₂ have different slopes in the two
   columns, and the largest gap is 0.934. The slope of w₂₂ is wrong as well, but [1, 0] doesn't
   show it. After 2,000 rounds the probabilities are still about 0.5. That looks like a bad
   start, and only the gradient check tells you that it isn't.

</details>

### Where you are now

This is the end of the core. You can calculate what a small network says, how wrong it is, and
which way each of its numbers should move. Large networks learn in the same way, with more
neurons, more layers and many more examples.

## 9. A program that finds the slopes by itself

In `lamp.py`, we wrote `backward` by hand, and each change of the network needs a new one.
Libraries such as PyTorch find the slopes themselves. This is called **automatic
differentiation** or **autograd**.

The next program does it with a ledger. While it calculates forward, it writes down every
calculation: the result, the numbers it was made from, and the factor with which each of them
goes in. Four kinds of calculation are enough for the lamp:

| Calculation | Factors |
|---|---|
| m + n | 1 for m, 1 for n |
| m · n | n for m, m for n |
| ReLU of s | 1 if s is above 0, otherwise 0 |
| loss of z | p − y |

Then it reads the ledger from the last entry to the first and uses the chain rule on each. A
number that was used in several places gets a part of its slope from each of them.

```python
# ledger.py: the same lamp, but the program finds all slopes by itself.
from math import exp, log

LEDGER = []  # every calculation, in the order in which it was made

class Tracked:  # a number that knows what it was made from, and with which factors
    def __init__(self, value, *made_from):
        self.value, self.made_from, self.slope = value, made_from, 0
        LEDGER.append(self)

    def __add__(self, other):
        return Tracked(self.value + other.value, (self, 1), (other, 1))

    def __mul__(self, other):
        return Tracked(self.value * other.value, (self, other.value), (other, self.value))

def relu(s):
    return Tracked(max(0, s.value), (s, 1 if s.value > 0 else 0))

def loss(z, y):  # sigmoid and cross-entropy in one step
    p = 1 / (1 + exp(-z.value))
    return Tracked(-log(p if y == 1 else 1 - p), (z, p - y))

def find_slopes():
    LEDGER[-1].slope = 1  # the last entry is the loss, and it grows like itself
    for number in reversed(LEDGER):
        for source, factor in number.made_from:
            source.slope += number.slope * factor  # the chain rule

def network(numbers, x):  # only the way forward
    w11, w12, b1, w21, w22, b2, v1, v2, c = numbers
    x1, x2 = Tracked(x[0]), Tracked(x[1])
    h1 = relu(w11 * x1 + w12 * x2 + b1)
    h2 = relu(w21 * x1 + w22 * x2 + b2)
    return v1 * h1 + v2 * h2 + c

def show(numbers):
    print(*(f"{round(number, 3) + 0.0:.3f}" for number in numbers))

three = Tracked(3)
square = three * three  # one number, used twice
find_slopes()
show([square.value, three.slope])
LEDGER.clear()

numbers = [Tracked(start) for start in [1, 1, 1, 2, 1, -0.5, 0.5, -1, 0]]
loss(network(numbers, [1, 0]), 1)
find_slopes()
show(number.slope for number in numbers)

for done in range(2000):
    LEDGER.clear()  # forgets the calculations, not the nine numbers
    for number in numbers:
        number.slope = 0
    total = Tracked(0)
    for x, y in ([0, 0], 0), ([0, 1], 1), ([1, 0], 1), ([1, 1], 0):
        total = total + loss(network(numbers, x), y)
    find_slopes()
    for number in numbers:
        number.value -= 0.5 * number.slope / 4
show(number.value for number in numbers)
```

It prints:

```text
9.000 6.000
-0.311 0.000 -0.311 0.622 0.000 0.622 -1.245 -0.934 -0.622
3.061 3.061 0.000 4.026 4.026 -4.026 3.988 -6.607 -5.187
```

The first line is a small test: 3 · 3 is 9, and the 3 goes in twice, each time with the factor
3, so its slope is 6. The second line holds the nine slopes of section 5, although nobody wrote
a backward pass for this network. The last line holds the nine learned numbers of section 8.

Libraries work in the same way:

- **The order.** An entry uses only earlier entries. So on the way back, a slope is complete
  before it is passed on.
- **The reset.** New slopes are added to old ones, so each round first sets them to 0. In
  PyTorch this is `optimizer.zero_grad()`.
- **The cost.** The way back takes only a few times as long as the way forward. But the ledger
  keeps the results of the forward pass, so training needs much more memory than answering.

Drawn as a picture, a ledger is a **computational graph**. This is the one of a single neuron
with one input:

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

## 10. Start numbers, and how learning gets stuck

### Random start numbers

Nobody can choose the start numbers of a large network by hand. So its weights begin with
random numbers. Does this work for the lamp? We drew each weight between −1 and 1, set the
biases to 0, and ran 2,000 rounds with the learning rate 0.5, from 40 different starts. A start
counts if all four probabilities end closer than 0.1 to the right answer:

| Hidden neurons | Starts of 40 that learned the lamp |
|---:|---:|
| 1 | 0 |
| 2 | 12 |
| 4 | 19 |
| 8 | 39 |

Two hidden neurons are enough for this lamp, but only 12 starts found such numbers. With more
neurons, there are more chances that some of them begin in a useful place. (These counts hold
for this small task only.)

The size of the random numbers matters too. It should keep the results and the slopes about
equally large from layer to layer. The common rules of Glorot (also called Xavier) and of He
(also called Kaiming) choose it by the number of inputs and outputs of a layer.
[Chapter 2](02-training-neural-networks.md) gives the formulas.

### How to notice that a network is stuck

The other 28 starts with two hidden neurons ended at only three values of the average loss:

| Average loss | Starts | What the network tells apart |
|---:|---:|---|
| 0.69 | 8 | nothing, it says 0.5 in every case |
| 0.48 | 17 | one case from the other three |
| 0.35 | 3 | two cases, and it says 0.5 in the others |

Another 8,000 rounds helped none of them. Look for these signs:

- **The loss stays on a level.** Compare it with an answer that ignores the inputs. Here half
  of the cases are "on", so always saying 0.5 costs 0.69. A network at this level has learned
  nothing from its inputs.
- **A hidden neuron gives 0 in every case.** Then its slopes are 0, and it stays silent. This
  is a **dead ReLU**. In 21 of the 28 stuck networks at least one neuron was silent.
- **Another random start ends somewhere else.** So try several, and report all of them, not
  only the one that worked.

What can help: more hidden neurons, a smaller learning rate, or an activation function that is
not flat below 0 (section 13). But check the slopes first, because a mistake in the backward
pass looks the same.

### Why the start must be random

Set `START` in `lamp.py` to `[0.5, 0.5, 0] * 3`. Both hidden neurons now calculate the same, get
the same slopes and take the same steps. So they stay equal for ever and do the work of one,
and all four probabilities end at 0.500. Random weights prevent this, which is called
**breaking the symmetry**. The biases can often begin with 0, because different weights already
make the neurons different.

### Many layers: slopes that vanish or explode

On its way back, a slope passes every layer, and each one multiplies it by a factor. Take the
smallest deep network: one neuron in each layer, no bias, and the input 1. This is what a slope
of 1 at the end has become at the start:

| Each layer | 1 layer | 5 layers | 10 layers |
|---|---:|---:|---:|
| sigmoid, weight 1 | 0.197 | 0.000486 | 0.00000028 |
| ReLU, weight 1 | 1 | 1 | 1 |
| ReLU, weight 0.5 | 0.5 | 0.031 | 0.00098 |
| ReLU, weight 2 | 2 | 32 | 1,024 |

The slope of sigmoid is never above 0.25. So after ten layers almost nothing is left, and the
early layers hardly learn. This is the **vanishing gradient**. In the last row, the slope grows
with each layer. This is the **exploding gradient**: the steps become too large, and the loss
jumps or becomes NaN, "not a number".

In real layers with many neurons, a matrix takes the place of each factor (the **Jacobian**).
If its singular values, which say how much it stretches, are typically below 1, the slopes
vanish, and above 1 they explode. A recurrent network uses the same layer again for every word
of a text, so the same happens with long texts. When the slopes vanish, it hardly learns what a
late word has to do with an early one.

### The residual connection

A **residual connection** adds the input of a layer to its result:

> r = F(x) + x

If x grows a little, r grows through F, and once more by the same amount through the second x.
So the factor is the slope of F plus 1. With this connection around each of the ten sigmoid
layers, 1.505 arrives at the start, and not 0.00000028. For vectors, the 1 becomes the identity
matrix I:

> ∂r/∂x = ∂F/∂x + I

F then has to learn only the change from x to r. Both need the same shape, or a further matrix
(a projection) brings x into the shape of F(x). The connection alone doesn't make training
stable, because the slopes can still grow. So the results are also kept at a similar size, by
making them smaller or by **normalization** ([Chapter 2](02-training-neural-networks.md)).

Other help against vanishing and exploding slopes: start numbers of the right size, activation
functions like ReLU, shorter paths through the network, a smaller learning rate, and **gradient
clipping**, which shortens a gradient that is too long. Recurrent networks use **gates**, small
layers that decide what is kept ([Chapter 4](04-sequences-attention-embeddings.md)).

## 11. A whole batch with matrices

Real programs calculate a whole layer for a whole batch at once. B is the number of cases,
d<sub>in</sub> the number of inputs of the layer, and d<sub>out</sub> the number of its neurons:

| Name | What it holds | Shape |
|---|---|---|
| X | the inputs, one row for each case | (B, d<sub>in</sub>) |
| W | the weights, one row for each neuron | (d<sub>out</sub>, d<sub>in</sub>) |
| b | the biases | (d<sub>out</sub>) |
| S | the sums, one row for each case | (B, d<sub>out</sub>) |
| G | the slopes of these sums | (B, d<sub>out</sub>) |

Forward and backward, a layer is then:

> S = XWᵀ + b  
> slopes of W = GᵀX  
> slopes of b = the rows of G, added up  
> slopes of X = GW

Wᵀ is W with its rows and columns swapped. The slopes of X go on to the layer before. Slopes
always have the same shape as the numbers they belong to, which is a quick test for your code.

Take our hidden layer with the cases [1, 0] and [1, 1]. You know all the numbers already:

> X = [[1, 0], [1, 1]], W = [[1, 1], [2, 1]], b = [1, −0.5]  
> S = [[2, 1.5], [3, 2.5]]  
> G = [[−0.311, 0.622], [0.134, −0.269]]

G holds the slopes of s₁ and s₂, from section 5 and from "Your turn". For GᵀX, each neuron
takes the rows of X as many times as its column of G says:

> hidden neuron 1: −0.311 · [1, 0] + 0.134 · [1, 1] = [−0.177, 0.134]  
> hidden neuron 2: 0.622 · [1, 0] − 0.269 · [1, 1] = [0.354, −0.269]  
> slopes of b: [−0.311 + 0.134, 0.622 − 0.269] = [−0.177, 0.354]

These are the slopes of both cases, added up. For the average, divide by B, which is 2 here.
Some programs have already done this in G, so check yours.

An activation function works on each number alone, so its slopes are multiplied number by
number. ⊙ stands for this, H holds the results, and φ′ is the slope of the function φ:

> slopes of S = (slopes of H) ⊙ φ′(S)

For ReLU, φ′(S) has a 1 where S is above 0 and a 0 elsewhere.

### More than two answers

With several classes, the output layer has one sum for each class. These sums are called
**logits**, and z in the lamp network is one too. **Softmax** turns them into probabilities that
add up to 1: it raises e to the power of each logit and divides by the sum of all. The loss is
−ln of the probability of the right class. Take the logits [2, 1, 0], and let the second class
be right, so y = [0, 1, 0]:

> p = [0.665, 0.245, 0.090], loss = 1.408  
> slopes of the logits = p − y = [0.665, −0.755, 0.090]

It is the rule of section 5 again, for any number of classes. So nobody has to calculate the
slope of every probability for every logit. Libraries put softmax and the loss into one
function that takes the logits. This is faster, and large logits don't overflow.

## 12. Check your understanding

1. Both switches are down, and the network has its start numbers. Which of the nine slopes are
   0, and why?

<details>
<summary>Answer</summary>

The four weights of the hidden neurons, because both switches are 0. Then v₂, because s₂ is
−0.5 and ReLU makes h₂ = 0. And b₂, because the factor of ReLU is 0 there. Three slopes are
left: b₁ with 0.311, v₁ with 0.622 and c with 0.622.

</details>

2. A network says 0.9 for a lamp that should be off. How large are the loss and the slope of z?

<details>
<summary>Answer</summary>

The right answer got the probability 1 − 0.9 = 0.1, so the loss is −ln 0.1 = 2.303. The slope
of z is 0.9 − 0 = 0.9. It is positive, so z should get smaller.

</details>

3. A result h goes into two neurons of the next layer, with the weights 0.5 and −2. The slopes
   of their sums are 0.3 and 0.1. What is the slope of h?

<details>
<summary>Answer</summary>

0.5 · 0.3 + (−2) · 0.1 = −0.05. Each place gives one part, and the parts are added.

</details>

4. Two hidden neurons have the same start numbers, v₁ and v₂ included. Show why they are never
   better than one.

<details>
<summary>Answer</summary>

They calculate the same result, get the same slopes and take the same step. This repeats in
every round, so they never become different.

</details>

5. For hours, the loss of your network has been 0.69 on a yes-or-no task with as many "yes" as
   "no". What do you look at?

<details>
<summary>Answer</summary>

Always saying 0.5 costs 0.69, so the network ignores its inputs. Check the slopes by nudging.
Look for hidden neurons that are always 0. Try another start and a smaller learning rate. And
check that inputs and answers still belong together.

</details>

6. A layer turns 10 numbers into 4, and the batch has 32 cases. What are the shapes of X, W, S,
   G and the slopes of W?

<details>
<summary>Answer</summary>

X is (32, 10), W is (4, 10), S is (32, 4) and G is (32, 4). The slopes of W have the shape of
W, (4, 10).

</details>

### Build it yourself

1. Derive the slopes of section 11 for one number of W, of b and of X, and compare the shapes.
2. Derive p − y for sigmoid, and then for softmax, without looking at section 5.
3. Draw the computational graph of the lamp network. Write the values and the slopes for
   [0, 1] on it, and compare them with `ledger.py`.
4. Give `ledger.py` three more calculations: power, exp and tanh. Test each by nudging, also
   with a number that is used twice. Decide what should happen when `find_slopes` runs twice
   without a reset, and test that. Then learn the lamp with tanh in place of ReLU.

## 13. Reference

This part is for looking things up. It also names ideas from later chapters, with a link or a
few words on each.

### The formulas in general

For one layer, for a batch, and for layer number l of a network, other chapters write (φ is the
activation function and a its result):

> z = Wx + b, a = φ(z)  
> Z = XWᵀ + b  
> a⁰ = x, zˡ = Wˡaˡ⁻¹ + bˡ, aˡ = φˡ(zˡ)

Such a network is a **multilayer perceptron** (MLP). A **dense** or **linear** layer is the
part without φ. Several of them without φ between them are one such layer. With L for the loss
and θ for a parameter, the chain rule is dL/dθ = (dL/dz)(dz/dθ).

### What a network can and can't tell you

- A neuron adds up weighted evidence. But a hidden neuron of a larger network seldom stands for
  one idea that a human would name. Ideas are spread over many neurons, and how they are spread
  depends on the axes you choose to look along. If a neuron is often active together with
  something, that doesn't prove that it means this or causes it.
- **Universal approximation:** with suitable activation functions, a wide enough network can
  come as close as you like to a continuous function, under certain conditions. This doesn't
  say that training finds the numbers, that the network is small, that it is right for new
  cases, or that it is safe.

### Activation functions

| Function | What it does | Where it is used |
|---|---|---|
| sigmoid | σ(z) = 1 / (1 + e⁻ᶻ) | outputs: yes or no, or several labels at once |
| tanh | gives −1 to 1, centered at 0 | gates and states of recurrent networks |
| ReLU | max(0, z) | hidden layers |
| leaky ReLU, PReLU | a small slope below 0 | hidden layers |
| GELU, SiLU | ReLU with a smooth bend | transformers and other modern networks |
| softmax | shares that add up to 1 | outputs: exactly one class is right |

- **Sigmoid** has the slope σ(z)(1 − σ(z)), at most 0.25. Far from 0 it is nearly flat (it
  **saturates**), and its results are not centered at 0. This makes it a bad choice for the
  hidden layers of deep networks. **tanh** saturates too.
- **ReLU** is cheap, doesn't saturate above 0, and gives many zeros (sparse results). Its
  weakness is the dead ReLU of section 10.
- **Leaky ReLU** has a fixed slope below 0, and **PReLU** learns it. Fewer neurons die, but the
  result now also depends on how negative a sum is.
- **GELU** is z · Φ(z), where Φ is the distribution function of the normal distribution, and
  **SiLU** is z · σ(z). They cost a little more. Which one to take is mostly found by trying, or
  taken over from a known architecture.
- **Softmax** subtracts the largest logit first, so that the powers of e can't overflow.

### Loss functions

| Task | Loss |
|---|---|
| a number | mean squared or absolute error, Huber or quantile loss ([Part 5](../part-05-supervised-learning/01-linear-regression.md)), or −ln of the probability under an assumed distribution |
| yes or no, or several labels at once | sigmoid and binary cross-entropy for each label |
| one of several classes | softmax and cross-entropy |
| ranking | losses on pairs or on whole lists |
| vectors that show what is similar | contrastive, triplet or InfoNCE loss ([Chapter 4](04-sequences-attention-embeddings.md)) |
| text | cross-entropy for each token (a word or a piece of one) |
| marking areas in pictures | cross-entropy for each pixel, Dice loss ([Chapter 3](03-cnns.md)), focal loss ([Chapter 2](02-training-neural-networks.md)), or a mixture |

With the sum of the losses in place of their mean, the slopes grow with the batch and the
length of the texts. Short texts are filled up to the same length, which is called **padding**.
A **mask** says which places these are, so that the loss leaves them out. If some classes count
more than others, write down their weights.

**Label smoothing** mixes y with equal shares for all classes, by a small ε whose definition
varies. The slope becomes p − y<sub>smooth</sub>. The network becomes less sure of itself. This
changes what the targets mean, and also the **calibration**: how well a probability fits how
often the answer is right.

### Parameters, state and modes

- **Learned by slopes:** weights, biases, and the scale and shift of normalization layers.
- **Kept, but not learned by slopes:** the averages that batch normalization collects, the
  vocabulary, masks and settings.
- **Modes:** dropout (it sets random results to 0) and batch normalization (it uses the average
  of the batch) work differently in training and in a test
  ([Chapter 2](02-training-neural-networks.md)). In PyTorch, `eval()` switches to the test and
  `train()` back. Without `eval()`, test results are random or wrong. Without `train()`, the
  training goes on in test mode.
- **Shared parameters** are used in several places, and their slopes are added. A convolution
  uses the same weights at every place of a picture, and a recurrent network at every word. Text
  models often share one table of word vectors (**embeddings**) between input and output. A
  Siamese network runs two inputs through the same weights to compare them. Sharing saves parameters and assumes that
  the same rule holds in each place. What is learned in one place changes the others.

### Mistakes with autograd

These are typical in PyTorch ([Chapter 5](05-pytorch-and-systems.md)), where numbers are kept in
**tensors**, tables with any number of dimensions:

- The ledger is interrupted: by `detach`, which cuts a tensor out of it, by an operation outside
  the library, or by turning a tensor into a Python or NumPy number on the way.
- An operation in place, such as an in-place ReLU, overwrites a value that the backward pass
  needs. The library has to notice this or keep a copy or a mask.
- The slopes are not reset before the next step.
- The ledger is used again although the first backward pass freed it, or it is kept for no
  reason and fills the memory.
- The result is not one number. Then the backward pass needs a slope for each of its numbers to
  begin with.
- Padding has no mask and gets slopes.
- A parameter is not registered in its module, the object that holds a part of the network. Or
  the optimizer, which makes the step, holds another object than the one that gets the slopes.

### Gradient checks in practice

Nudge in both directions, which is more exact than one:

> numeric slope = [L(θ + δ) − L(θ − δ)] / (2δ)  
> relative gap = |analytic − numeric| / max(1, |analytic|, |numeric|)

Use a tiny network, 64-bit numbers and no randomness: no dropout, and no updates of batch
normalization. If δ is too large, the slope changes on the way. If it is too small, the
difference is lost in rounding. Stay away from the bend of ReLU, because the two sides have
different slopes there. With very many parameters, check some at random, or the slope in one
random direction.

## 14. Sources

Each paper supports the statement next to it. The lamp, both programs and all measured numbers
are this course's own.

- [Glorot and Bengio, 2010](https://proceedings.mlr.press/v9/glorot10a.html): sigmoid doesn't
  suit deep networks with random start numbers, and a better rule for these numbers.
- [He and others, 2015](https://arxiv.org/abs/1502.01852): PReLU, and start numbers for networks
  with ReLU.
- [He and others, 2015](https://arxiv.org/abs/1512.03385): networks with residual connections
  are easier to train and gain from more depth.
- [Ioffe and Szegedy, 2015](https://arxiv.org/abs/1502.03167): batch normalization allows larger
  learning rates and less careful start numbers.
- [Pascanu and others, 2012](https://arxiv.org/abs/1211.5063): vanishing and exploding slopes in
  recurrent networks, and gradient clipping.
- [Hendrycks and Gimpel, 2016](https://arxiv.org/abs/1606.08415): GELU.
- [Lu and others, 2017](https://arxiv.org/abs/1709.02540): universal approximation, the classical
  results and one for the width of a network.
- [Müller and others, 2019](https://arxiv.org/abs/1906.02629): label smoothing and calibration.
