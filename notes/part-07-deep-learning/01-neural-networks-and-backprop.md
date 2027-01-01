# Chapter 1 — Neural Networks and Backpropagation

This lesson shows how a neural network learns. A very small one, with nine numbers in it, has
to control a staircase lamp. You calculate its guess by hand, find out which way each of the
nine numbers should move, and take one step. Then you run a program that repeats this until
the lamp is right.

You need a calculator with e and ln. Slopes and the chain rule are explained here with
numbers, and in general in [Part 2](../part-02-mathematics/03-calculus-and-optimization.md).

**Your way through:** the core is sections 1 to 8, about 13 minutes of reading plus your time
to calculate. Read sections 9 to 12 too if you want to train networks. Section 13 is for the
day when you open real code, and section 15 only for looking things up.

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
pretend that nobody knows it, only these four cases. The program has to find numbers that fit.

The smallest part of a neural network is a **neuron**. It multiplies each input by a number,
the **weight** of this input. It adds up the results, and then it adds one more number, its
**bias**. Our inputs are the switches: up is 1, down is 0. Let us say that the lamp is on when
the neuron's sum is above 0.

Try the weights 1 and 1 and the bias −0.5. The sum is −0.5 with no switch up, 0.5 with one and
1.5 with both. So three cases are right, but with both switches up the lamp is on when it
should be off.

Could other numbers do it? Call the weights w₁ and w₂ and the bias b. Each case asks for
something:

- Both down: b must be 0 or less.
- Only switch 1 up: w₁ + b must be above 0.
- Only switch 2 up: w₂ + b must be above 0.
- Both up: w₁ + w₂ + b must be 0 or less.

Add the two lines in the middle, and then move one b to the other side:

> w₁ + w₂ + b + b > 0, so w₁ + w₂ + b > −b

Because b is 0 or less, −b is 0 or more. So w₁ + w₂ + b is above 0, but the last line asks for 0
or less. No numbers fit all four cases.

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
is silent until both switches are up. With a negative weight in the output neuron, it can turn
the lamp off in exactly the case that the neuron in section 1 got wrong.

## 3. Forward: from the switches to a guess

We follow one case: switch 1 is up and switch 2 is down, so x = [1, 0]. The lamp should be on.
Calculating from the inputs to the answer is called the **forward pass**.

### Step 1: the sums of the hidden neurons

> s₁ = w₁₁ · x₁ + w₁₂ · x₂ + b₁ = 1 · 1 + 1 · 0 + 1 = 2  
> s₂ = w₂₁ · x₁ + w₂₂ · x₂ + b₂ = 2 · 1 + 1 · 0 − 0.5 = 1.5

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

From here on, most results have three digits (this p is 0.378). So your last digit can differ by
one or two.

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

This loss is called **binary cross-entropy**. (Binary means two possible answers.)

## 5. Backward: which way each number should move

The loss should get smaller. So we ask the same question about each of the nine numbers:
**if this number grows a little, how does the loss change?** The answer is called the
**slope** of the number. With a slope of 2, the loss grows twice as much as the number. With a
negative slope, the loss falls when the number grows.

All nine numbers reach the loss only through z. So we begin at the end, with z, and go
backward.

### Step 1: the slope of z

Let z grow by 0.1, from −0.5 to −0.4, and calculate the loss again:

> p = 1 / (1 + 1.49182) = 0.40131, loss = −ln 0.40131 = 0.9130

With four digits, the old loss was 0.9741. So for each unit of z the loss changes by:

> (0.9130 − 0.9741) / 0.1 = −0.611

The loss falls, because the lamp should be on and a larger z says "on" more clearly. With
smaller and smaller changes of z, the result comes closer to −0.622. For this loss, a short
rule gives this number at once. It is the guess minus the answer that we want:

> slope of z = p − y = 0.37754 − 1 = −0.62246

So the further the guess is from the answer, the larger is the slope.

<details>
<summary>Why is it exactly p − y?</summary>

Two facts about slopes are enough. The slope of ln t is 1 / t. And e to the power of t has
itself as its slope, so the slope of e⁻ᶻ is −e⁻ᶻ. (−z falls when z grows.)

For y = 1, the loss is −ln p with p = 1 / (1 + e⁻ᶻ), which is ln(1 + e⁻ᶻ). If z grows a little,
1 + e⁻ᶻ changes −e⁻ᶻ times as much, and its logarithm 1 / (1 + e⁻ᶻ) times as much as that:

> slope of z = −e⁻ᶻ / (1 + e⁻ᶻ) = −1.64872 / 2.64872 = −0.62246

Because 1 − p is e⁻ᶻ / (1 + e⁻ᶻ), this slope is −(1 − p) = p − 1, and here y is 1. This
p − 1 is −1 / p, the slope of −ln p, times the slope of p. So the slope of p is p · (1 − p).

For y = 0, the loss is −ln(1 − p). Because ln(e⁻ᶻ) is −z, the logarithm of the fraction 1 − p is
−z − ln(1 + e⁻ᶻ), and the loss is z + ln(1 + e⁻ᶻ). The first part has the slope 1, and the second
has −(1 − p), as above. Together that is p, which is p − y again.

</details>

### Step 2: the output neuron

Look at z = v₁ · h₁ + v₂ · h₂ + c. If v₁ grows a little, z grows h₁ times as much. From z to the
loss we know the way already. So we multiply:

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

Why are two slopes 0? Switch 2 was down, so w₁₂ and w₂₂ were multiplied by 0. Changing them a
little would not change this guess.

This is the picture of section 2 on the way back, with slopes on the arrows:

```mermaid
flowchart LR
    L["loss"] -->|"z: −0.622"| O["output neuron"]
    O -->|"h₁: −0.311"| A["hidden neuron 1"]
    O -->|"h₂: 0.622"| B["hidden neuron 2"]
    A -->|"w₁₁: −0.311"| X1["switch 1"]
    A -->|"w₁₂: 0"| X2["switch 2"]
    B -->|"w₂₁: 0.622"| X1
    B -->|"w₂₂: 0"| X2
```

### What you have used

You used one rule again and again: the slope of a number is the slope of what it goes into,
times the factor it goes in with. This is the **chain rule**. In larger networks, a result goes
into many neurons of the next layer. Then you use the rule once for each of them and add up what
you get.

Using the chain rule from the loss back to the first weights, and keeping each slope for the
next step, is called **backpropagation** or the **backward pass**. All nine slopes together
are the **gradient**. One forward pass and one backward pass give the slope of every number,
whether there are nine of them or a billion.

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
case is not enough, though. With [1, 0], switch 2 is down, so a mistake in the slopes of w₁₂ and
w₂₂ stays hidden. Therefore the program compares all nine slopes in all four cases and prints
the largest gap.

## 7. One step of learning

Now each number moves against its slope. Where the slope is negative, the number grows. Where
it is positive, the number shrinks:

> new number = old number − learning rate · slope

The **learning rate** decides how large the step is. We take 0.5. Section 8 shows how to find a
good rate by trying.

Why not use only the sign of the slope? A number with a large slope has much influence on the
loss, so it moves further. And near the right answer, the steps get small.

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

The step knew only one case, and it learned "more light". So a program makes one step with the
average slopes of several cases, a **batch**. Our batch holds all four cases. Large data sets are
cut into many batches.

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
show_cases("learned", numbers)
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
learned          s1     s2     h1     h2      z      p   loss
[0, 0]        0.000 -4.026  0.000  0.000 -5.187  0.006  0.006
[0, 1]        3.060 -0.001  3.060  0.000  7.019  0.999  0.001
[1, 0]        3.060 -0.001  3.060  0.000  7.019  0.999  0.001
[1, 1]        6.121  4.025  6.121  4.025 -7.365  0.001  0.001
```

### What you see

You find your own results in the line [1, 0] and in the table of the nine numbers. Then the
program begins again with the start numbers. Each round is one step with the average of all four
cases. After 100 rounds, all four probabilities are on the right side of 0.5. After 2,000, the
average loss has fallen from 0.684 to 0.002. These are the nine learned numbers:

- **Hidden neuron 1** has the weights 3.061 and 3.061 and the bias 0.000. It counts the
  switches that are up, with about 3 for each.
- **Hidden neuron 2** has 4.026, 4.026 and −4.026, nearly the neuron from the table in section 2.
  It is silent until both switches are up.
- **The output neuron** has the weights 3.988 and −6.607 and the bias −5.187.

Do they control the lamp? Take the hardest case, both switches up. The hidden neurons give 6.121
and 4.025:

> z = 3.988 · 6.121 − 6.607 · 4.025 − 5.187 = −7.370

(With more digits: −7.365.) That is far below 0, so the lamp is off:

| Switches up | h₁ | h₂ | z | p | Lamp |
|---|---:|---:|---:|---:|---|
| none | 0.000 | 0.000 | −5.187 | 0.006 | off |
| one | 3.060 | 0.000 | 7.019 | 0.999 | on |
| both | 6.121 | 4.025 | −7.365 | 0.001 | off |

Nobody wrote this rule into the program. It came out of four cases and many small steps. And it
needs ReLU. With both switches down, s₂ is −4.026. Without ReLU, this would be multiplied by
−6.607, z would be about 21, and the lamp would be on.

Two limits: the network knows its four cases by heart. Real tasks need a test with cases that it
has never seen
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
   Two cases want the lamp on and two want it off. At 0.500 they pull equally hard, so all
   average slopes are 0 and nothing moves any more.
2. With 0.01 the steps are too small. After 2,000 rounds all four answers are on the right
   side but far from sure: [0.485, 0.741, 0.769, 0.141]. With 3 the steps are too large. After
   one round, the average loss has grown from 0.684 to 0.944. Soon both hidden neurons give 0
   in all four cases, so their slopes are 0 too, and they never change again. Only c is left.
   Two cases pull it up and two down, until c is 0 and all four probabilities are 0.500.
3. The program raises no error. In the table, w₂₁ and b₂ have different slopes in the two
   columns, and the largest gap is 0.934. The slope of w₂₂ is wrong as well, but [1, 0] doesn't
   show it. After 2,000 rounds the probabilities are still about 0.5. That looks like a bad
   start, and only the gradient check tells you that it isn't.

</details>

How do you find a good learning rate? Try some that are far apart, for a few rounds each and from
the same start. After 50 rounds, the average loss is 0.662 with 0.01, 0.576 with 0.1, 0.293 with
our 0.5 and 0.157 with 1. But with 2 it grows at once, from 0.684 to 0.766 and 1.174. So 1 would
be faster here, but 2 is too large.

### Where you are now

You can now calculate a guess, its loss, and which way each number should move. Large networks
learn in the same way, with more neurons, more layers and many more examples. When one of yours
doesn't learn, section 11 has a table of symptoms and what to try.

## 9. A program that finds the slopes by itself

In `lamp.py`, we wrote `backward` by hand, and each change of the network needs a new one.
Libraries such as PyTorch find the slopes themselves. This is called **automatic
differentiation** or **autograd**.

The next program does it with a ledger. While it calculates forward, it writes down each result,
the numbers it was made from, and the factor with which each of them goes in. In a sum, the
factors are 1. In a product, each number has the other one as its factor. ReLU has 1 or 0, and the
loss has p − y.

Then it goes from the last entry to the first and uses the chain rule on each.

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
three * three + Tracked(2) * three  # a small ledger, in which 3 is used three times
find_slopes()
print("entry result  slope made from (entry, factor)")
for entry, number in enumerate(LEDGER):
    made_from = [(LEDGER.index(source), factor) for source, factor in number.made_from]
    print(f"{entry:<5}{number.value:7}{number.slope:7}", *made_from)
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
entry result  slope made from (entry, factor)
0          3      8
1          9      1 (0, 3) (0, 3)
2          2      3
3          6      1 (2, 3) (0, 2)
4         15      1 (1, 1) (3, 1)
-0.311 0.000 -0.311 0.622 0.000 0.622 -1.245 -0.934 -0.622
3.061 3.061 0.000 4.026 4.026 -4.026 3.988 -6.607 -5.187
```

First comes a small ledger, for 3 · 3 + 2 · 3. Entry 0 is the 3, and entry 4 is the result, with
the slope 1. Now go up. Entry 4 gives 1 to entries 3 and 1. Entry 3 gives 3 to entry 2 and 2 to
entry 0. Entry 1 gives 3 to entry 0, twice. So the slope of the 3 is 2 + 3 + 3 = 8. Each entry
uses only entries above it, so its slope is complete before it is passed on.

Then come the nine slopes of section 5 and the nine learned numbers of section 8.

As in libraries, new slopes are added to old ones, so each round first sets them to 0 (in
PyTorch `optimizer.zero_grad()`). The way back takes only a few times as long as the way
forward. But the ledger keeps all results, so training needs much more memory than answering.

Drawn as a picture, a ledger is a **computational graph**, here of one neuron:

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

## 10. Random start numbers

Nobody can choose the start numbers of a large network by hand, so its weights begin with random
numbers. We tried this with the lamp, from 40 starts
([`backprop_lesson_starts.py`](https://github.com/Aman4563/lumen-ai-notes/blob/main/scripts/backprop_lesson_starts.py)):
each weight between −1 and 1, the biases 0, and 2,000 rounds with the learning rate 0.5. A start
counts if all four probabilities end closer than 0.1 to the right answer:

| Hidden neurons | Learned the lamp, of 40 |
|---:|---:|
| 1 | 0 |
| 2 | 12 |
| 4 | 19 |
| 8 | 39 |

Two hidden neurons are enough for this lamp, but only 12 starts found such numbers. With more
neurons, some of them begin in a useful place more often, at least in this small task.

Why random? Set `START` in `lamp.py` to `[0.5] * 9`. Both hidden neurons now give the same h.
Because v₁ and v₂ are equal too, they get the same slopes and stay equal for ever. And
v₁ · h + v₂ · h is (v₁ + v₂) · h, the work of one neuron. All four probabilities end at 0.500.
Different weights prevent this, which is called **breaking the symmetry**. The biases can then
often begin with 0.

How large? The results and the slopes should stay about equally large from layer to layer. The
common rules of Glorot (or Xavier) and of He (or Kaiming) choose the size by the number of
inputs and outputs of a layer ([Chapter 2](02-training-neural-networks.md)).

## 11. When your network is stuck

### Compare the loss with ignoring the inputs

Is a loss of 0.33 good? The cheapest answer that ignores the inputs is the share of "yes" in your
data. For the lamp this is 0.5, and it costs 0.69. But with only 10% "yes", it is 0.1, and it
costs much less. This is the loss of section 4, averaged over 10% "yes" and 90% "no":

> −0.1 · ln 0.1 − 0.9 · ln 0.9 = 0.325

So here 0.33 is no better than ignoring the inputs, although saying "no" is right in nine of ten
cases. Does the network really ignore them? Only if all its probabilities are near 0.1.

### Look at single cases

An average hides which cases are wrong. Of the 40 starts with two hidden neurons, 28 didn't
learn the lamp, and another 8,000 rounds helped none of them. They ended at three levels, here
with the first start at each:

| Average loss | Starts | [0, 0] | [0, 1] | [1, 0] | [1, 1] |
|---:|---:|---:|---:|---:|---:|
| 0.69 | 8 | 0.500 | 0.500 | 0.500 | 0.500 |
| 0.48 | 17 | 0.333 | 1.000 | 0.333 | 0.333 |
| 0.35 | 3 | 0.500 | 0.500 | 1.000 | 0.001 |

The first network tells nothing apart, the second knows one case, and the third knows two.

In 21 of the 28 networks, at least one hidden neuron gives 0 in every case. Then its slopes are
0, and here it stays silent. This is a **dead ReLU**.

### What to check, and what to try

| What you see | What it means | Check first | Then try |
|---|---|---|---|
| The loss stays at the cost of ignoring the inputs | The inputs don't help yet | Are the slopes right (section 6)? Do inputs and answers belong together? Are all hidden neurons dead? | another start, more hidden neurons, a smaller learning rate |
| It stays lower, but too high | Some cases look the same to the network | Which cases are wrong? Which neurons are dead? | the same, or an activation function that is not flat below 0 (section 15) |
| It jumps, grows or becomes NaN, "not a number" | Usually, the steps are too large | Which slopes are the largest? Is there a NaN in the data? | a smaller learning rate, section 12 |
| It falls very slowly | The steps are too small | Are the slopes of the first layers much smaller than those of the last? | if not, a larger learning rate; if so, section 12 |

Always do two tests. Check the slopes by nudging the numbers, because a mistake in the backward
pass looks like a bad start. And let the network learn a few cases by heart, with plenty of hidden
neurons and from several starts: with only two, 28 of 40 starts failed. If all fail, look
for a mistake in the code or the data. Report all starts that you tried, not only the one that
worked.

## 12. Many layers: slopes that vanish or explode

On its way back, a slope passes every layer, and each one multiplies it by a factor. Take one
neuron in each layer, the weight 1, no bias, and the input 1. With sigmoid, the factor of a
layer is its result times (1 − its result): see the box in section 5. By hand, for two layers:

> layer 1: 1 becomes 0.731, factor 0.731 · (1 − 0.731) = 0.197  
> layer 2: 0.731 becomes 0.675, factor 0.675 · (1 − 0.675) = 0.219  
> both: 0.197 · 0.219 = 0.043

The factors differ, because each layer gets another input. But none can be above 0.25. After more
layers, this is left of a slope of 1:

| Each layer | 1 layer | 2 layers | 10 layers |
|---|---:|---:|---:|
| sigmoid, weight 1 | 0.197 | 0.043 | 0.00000028 |
| ReLU, weight 1 | 1 | 1 | 1 |
| ReLU, weight 0.5 | 0.5 | 0.25 | 0.00098 |
| ReLU, weight 2 | 2 | 4 | 1,024 |

With ten sigmoid layers almost nothing is left, so the early layers hardly learn: the **vanishing
gradient**. In the last row, each layer doubles the slope: the **exploding gradient**. It makes
the steps too large.

A **residual connection** helps. It adds the input of a layer to its result:

> r = F(x) + x

If x grows a little, r grows through F, and once more by the same amount through the second x.
So the factor is the slope of F plus 1. With it, the first of the ten sigmoid layers has the
factor 1.197. The later ones come closer to 1, because x grows and sigmoid gets flatter. Together
they are 1.505.

F then has to learn only the change from x to r. Both need the same shape, or a further matrix
(a projection) changes that of x. But the slopes can still grow. So the results are also kept at
a similar size, by scaling or **normalization**
([Chapter 2](02-training-neural-networks.md)).

Other help: start numbers of the right size, activation functions like ReLU, shorter paths, a
smaller learning rate, and **gradient clipping**, which shortens a gradient that is too long.

## 13. A whole batch with matrices

Real programs calculate a layer for a whole batch at once, with products of matrices
([Part 2](../part-02-mathematics/02-linear-algebra.md), section 4). B is the number of cases,
d<sub>in</sub> the number of inputs of the layer, and d<sub>out</sub> the number of its neurons:

| Name | What it holds | Shape |
|---|---|---|
| X | the inputs, one row for each case | (B, d<sub>in</sub>) |
| W | the weights, one row for each neuron | (d<sub>out</sub>, d<sub>in</sub>) |
| b | the biases | (d<sub>out</sub>) |
| S | the sums, one row for each case | (B, d<sub>out</sub>) |
| G | the slopes of these sums | (B, d<sub>out</sub>) |

Forward and backward, a layer is then (Wᵀ is W with rows and columns swapped):

> S = XWᵀ + b  
> slopes of W = GᵀX  
> slopes of b = the rows of G, added up  
> slopes of X = GW, for the layer before

Slopes have the shape of the numbers they belong to, which is a quick test for your code. Take
our hidden layer with the cases [1, 0] and [1, 1]. G holds the slopes of s₁ and s₂ from section 5,
with five digits:

> X = [[1, 0], [1, 1]], W = [[1, 1], [2, 1]], b = [1, −0.5]  
> S = [[2, 1.5], [3, 2.5]]  
> G = [[−0.31123, 0.62246], [0.13447, −0.26894]]

For GᵀX, multiply each row of X by the neuron's number in the same row of G, and add up:

> hidden neuron 1: −0.31123 · [1, 0] + 0.13447 · [1, 1] = [−0.177, 0.134]  
> hidden neuron 2: 0.62246 · [1, 0] − 0.26894 · [1, 1] = [0.354, −0.269]

This adds up both cases. For the average, divide by B, here 2, unless G is already divided.

ReLU works on each number alone. So with φ for such a function, φ′ for its slope, and H for the
results φ(S), the slopes are multiplied number by number (⊙):

> slopes of S = (slopes of H) ⊙ φ′(S)

For ReLU, φ′(S) has a 1 where S is above 0 and a 0 elsewhere.

### More than two answers

With several classes, the output layer has one sum for each class, the **logit** of this class.
**Softmax** makes probabilities from the logits: it raises e to the power of each one and
divides by the sum of all. The loss is −ln of the probability of the right class. Take the
logits [2, 1, 0], and let the second class be right, so y = [0, 1, 0]:

> p = [0.665, 0.245, 0.090], loss = −ln 0.2447 = 1.408  
> slopes of the logits = p − y = [0.665, −0.755, 0.090]

It is the rule of section 5 again, for any number of classes. Nobody needs the slope of every
probability for every logit. Libraries have one faster and safer function for softmax and loss.
Give it the logits: with probabilities, it applies softmax twice, without an error.

## 14. Check your understanding

1. Both switches are down, and the network has its start numbers. Which of the nine slopes are
   0, and why?

<details>
<summary>Answer</summary>

The four weights of the hidden neurons, because both switches are 0. And v₂ and b₂, because s₂
is −0.5: ReLU makes h₂ = 0, and its factor is 0. Three slopes are left: b₁ with 0.311, v₁ with
0.622 and c with 0.622.

</details>

2. A network says 0.9 for a lamp that should be off. How large are the loss and the slope of z?

<details>
<summary>Answer</summary>

The right answer got the probability 1 − 0.9 = 0.1, so the loss is −ln 0.1 = 2.303. The slope
of z is 0.9 − 0 = 0.9.

</details>

3. A result h goes into two neurons of the next layer, with the weights 0.5 and −2. The slopes
   of their sums are 0.3 and 0.1. What is the slope of h?

<details>
<summary>Answer</summary>

0.5 · 0.3 + (−2) · 0.1 = −0.05. Each place gives one part.

</details>

4. In your data, one of four cases is "yes". For hours, the loss has been 0.56. What has the
   network learned?

<details>
<summary>Answer</summary>

−0.25 · ln 0.25 − 0.75 · ln 0.75 = 0.562, the cost of always saying 0.25. So it is no better
than ignoring the inputs. If it says about 0.25 in every case, it has learned only how often "yes"
comes (section 11).

</details>

5. A layer turns 10 numbers into 4, and the batch has 32 cases. What are the shapes of X, W, S,
   G and the slopes of W?

<details>
<summary>Answer</summary>

X is (32, 10), W is (4, 10), S is (32, 4) and G is (32, 4). The slopes of W have the shape of
W, (4, 10).

</details>

### Build it yourself

1. Derive the slopes of section 13 for one number of W, of b and of X.
2. Derive p − y for sigmoid and for softmax.
3. Draw the computational graph of the lamp network, and write the values and the slopes for
   [0, 1] on it. To compare, change `loss(network(numbers, [1, 0]), 1)` to
   `loss(network(numbers, [0, 1]), 1)` in `ledger.py`.
4. Prove that two hidden neurons with equal start numbers stay equal if v₁ and v₂ are equal too.
5. Give `ledger.py` power, exp and tanh(z) = (eᶻ − e⁻ᶻ) / (eᶻ + e⁻ᶻ), whose slope is
   1 − tanh(z)². Test each by nudging, also with a number that is used twice. Decide and test what
   a second `find_slopes` without a reset does. Then learn the lamp with tanh in place of ReLU.

## 15. Reference

### The formulas in general

For one layer, a batch, and layer l of a network, with the activation function φ and its result a:

> z = Wx + b, a = φ(z)  
> Z = XWᵀ + b  
> a⁰ = x, zˡ = Wˡaˡ⁻¹ + bˡ, aˡ = φˡ(zˡ)

Such a network is a **multilayer perceptron** (MLP). A layer without φ is called **dense** or
**linear**, and several of them in a row are one such layer. With the loss L and a parameter θ,
the chain rule is dL/dθ = (dL/dz)(dz/dθ).

### What a network can and can't tell you

- In a larger network, one hidden neuron seldom stands for one idea that a human would name. Ideas
  are usually spread over many neurons, and what you find depends on which mixtures you look at. A
  neuron that is often active together with something need not mean or cause it.
- **Universal approximation:** with suitable activation functions, a wide enough network can
  come as close as you like to a continuous function, under certain conditions. This doesn't
  promise that training finds the numbers, or that the network is small, safe, or right for new
  cases.

### Activation functions

Most people take what a known architecture uses, or try.

| Function | Where it is used | What to know |
|---|---|---|
| sigmoid, σ(z) = 1 / (1 + e⁻ᶻ) | outputs, gates of recurrent networks | Slope σ(z)(1 − σ(z)), at most 0.25. Nearly flat far from 0 (it **saturates**), not centered at 0: bad for the hidden layers of deep networks. |
| tanh | states of recurrent networks | From −1 to 1, centered at 0, saturates too. |
| ReLU, max(0, z) | hidden layers | Cheap, doesn't saturate above 0, gives many zeros (sparse results). Its neurons can die (section 11). |
| leaky ReLU, PReLU | hidden layers | A small slope below 0, fixed (leaky) or learned (PReLU). Fewer neurons die, but the result also depends on how negative a sum is. |
| GELU, z · Φ(z); SiLU, z · σ(z) | transformers, other modern networks | ReLU with a smooth bend, costs a little more. Φ is the distribution function of the normal distribution. |
| softmax | outputs | It subtracts the largest logit first, so that the powers of e can't overflow. |

### Loss functions

| Task | Loss |
|---|---|
| a number | squared or absolute error, Huber or quantile loss ([Part 5](../part-05-supervised-learning/01-linear-regression.md)), or −ln of the probability in an assumed distribution |
| yes or no, or several labels at once | sigmoid and binary cross-entropy for each label |
| exactly one of several classes | softmax and cross-entropy |
| ranking | losses on pairs or whole lists |
| similarity of vectors | contrastive, triplet or InfoNCE loss ([Chapter 4](04-sequences-attention-embeddings.md)) |
| text | cross-entropy for each token (a word or a piece of one) |
| areas in pictures | cross-entropy for each pixel, Dice loss (1 − Dice, [Chapter 3](03-cnns.md)), focal loss ([Chapter 2](02-training-neural-networks.md)), or a mixture |

- If you add up the losses without taking their mean, the slopes grow with the batch and the
  length of the texts.
- **Padding** fills short texts up to the same length, and a **mask** keeps it out of the loss.
- If classes have different weights, write these down.
- **Label smoothing** mixes y with equal shares for all classes, by a small ε whose definition
  varies. The slope becomes p − y<sub>smooth</sub>, and the network less sure. This changes what y
  means, and the **calibration**: how well a probability fits how often the answer is right.

### Slopes in large networks

- With many neurons in a layer, the factor becomes a matrix, the **Jacobian**, with one slope for
  each pair of a result and an input. Its singular values say how much it stretches
  ([Part 2](../part-02-mathematics/02-linear-algebra.md)). If they are typically below 1, the
  slopes vanish, and above 1 they explode.
- For a residual connection, the Jacobian is ∂r/∂x = ∂F/∂x + I, with the identity matrix I, the 1
  among the matrices.
- A recurrent network uses the same layer for every word, so slopes also vanish or explode over a
  long text. If they vanish, it hardly connects late words with early ones. **Gates**, small layers
  that decide what is kept, help ([Chapter 4](04-sequences-attention-embeddings.md)).

### Parameters, state and modes

- **Learned by slopes:** weights, biases, and the scale and shift of normalization layers.
- **Kept, but not learned by slopes:** the averages that batch normalization collects, the
  vocabulary, masks and settings.
- **Modes:** dropout (sets random results to 0) and batch normalization (uses the average of the
  batch) work differently in a test ([Chapter 2](02-training-neural-networks.md)). In PyTorch,
  `eval()` switches to the test and `train()` back. Without `eval()`, test results are random or
  wrong. Without `train()`, training goes on in test mode.
- **Shared parameters** are used in several places, and their slopes are added: a convolution at
  every place of a picture, a recurrent network at every word, one table of word vectors
  (**embeddings**) for input and output, a Siamese network for the two inputs it compares. This
  saves parameters and assumes the same rule everywhere. What one place learns changes the others.

### Mistakes with autograd

PyTorch ([Chapter 5](05-pytorch-and-systems.md)) keeps numbers in **tensors**, tables with any
number of dimensions. Typical mistakes:

- The ledger is interrupted: by `detach`, which cuts a tensor out, by an operation outside the
  library, or by turning a tensor into a Python or NumPy number.
- An operation in place, such as an in-place ReLU, overwrites a value that the backward pass
  needs. Often a kept mask or the result is enough. If not, PyTorch usually stops with an error.
- Slopes are not reset, or padding without a mask gets slopes.
- The ledger is used again after the backward pass freed it, or kept for no reason, which fills
  the memory.
- The result is not one number, and the backward pass gets no slopes to begin with.
- A parameter is not registered in its module (a part of the network), or the optimizer (which
  makes the step) holds another object than the one with the slopes.

### Gradient checks in practice

Nudge by δ in both directions, which is more exact than one. "Analytic" is the slope from the
backward pass:

> numeric slope = [L(θ + δ) − L(θ − δ)] / (2δ)  
> relative gap = |analytic − numeric| / max(1, |analytic|, |numeric|)

Use a tiny network, 64-bit numbers and no randomness: no dropout, no updates of batch
normalization. With δ too large, the slope changes on the way, and with δ too small, rounding
hides the difference. Stay away from the bend of ReLU, where the slope jumps. In a large network,
check some random parameters or one random direction.

## 16. Sources

The lamp, both programs and all measured numbers are this course's own.

- [Glorot and Bengio, 2010](https://proceedings.mlr.press/v9/glorot10a.html): sigmoid in
  deep networks, and a rule for start numbers.
- [He and others, 2015](https://arxiv.org/abs/1502.01852): PReLU, and start numbers for networks
  with ReLU.
- [He and others, 2015](https://arxiv.org/abs/1512.03385): networks with residual connections
  are easier to train.
- [Ioffe and Szegedy, 2015](https://arxiv.org/abs/1502.03167): batch normalization allows larger
  learning rates and less careful start numbers.
- [Pascanu and others, 2012](https://arxiv.org/abs/1211.5063): vanishing and exploding slopes in
  recurrent networks, and gradient clipping.
- [Hendrycks and Gimpel, 2016](https://arxiv.org/abs/1606.08415): GELU.
- [Lu and others, 2017](https://arxiv.org/abs/1709.02540): universal approximation.
- [Müller and others, 2019](https://arxiv.org/abs/1906.02629): label smoothing and calibration.
