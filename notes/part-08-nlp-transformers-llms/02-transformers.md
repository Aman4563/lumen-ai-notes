# Chapter 2 — Transformer Architecture

This lesson explains how a transformer lets the words of a text change each other's meaning,
and how it writes the next word. You follow three words through self-attention by hand. Then
you run two short programs: one repeats your calculation, and the other learns two sentences
and writes them.

You need two ideas from [Part 2](../part-02-mathematics/02-linear-algebra.md): a **vector**
is a list of numbers, and a **matrix** is a table of numbers that turns one vector into
another.

**Your way through:** the core is sections 1 to 5, about 13 minutes of reading plus your
time to calculate and to run the programs. Sections 6 to 10 go deeper. Read section 6 first,
because the others use its symbols.

## 1. Why a word needs its neighbors

Read "the river bank" and then "the money bank". The word "bank" is the same, but its
neighbor tells you which bank is meant.

A language model reads text as **tokens**, which are words or parts of words. Here every
word is one token. The model looks up a vector for each token in the **embedding table**,
which has one row per token. At this point "bank" has the same vector in both sentences.

**Attention** is the step that changes this. For each word, it decides how much every word
matters, itself included, and it adds some of their numbers to the word's own. When the
words of one text do this with each other, it is called **self-attention**.

```mermaid
flowchart LR
    T["the"] -->|"almost nothing"| M["Mix"]
    R["river"] -->|"a lot"| M
    B["bank"] -->|"a lot"| M
    M --> N["bank, closer to water"]
```

A **transformer** is a
[neural network](../part-07-deep-learning/01-neural-networks-and-backprop.md) that repeats
attention many times, with simpler steps in between. Sections 2 to 5 use attention alone,
and section 6 adds the rest.

## 2. Query, key and value

Attention works like a search in which every word asks and every word can be found. For
this, each word gets three vectors:

- The **query** says what the word is looking for.
- The **key** says what the word can be found by.
- The **value** is what the word hands over when it is found.

Each query is compared with the keys of all words. The better a key fits, the more is taken
of its value.

We describe each word by three **features**: how much it is about water, how much it is
about money, and whether it is a grammar word such as "the". These numbers are invented, so
that you can calculate along. A real model learns hundreds or thousands of numbers for each
token, and they have no names.

| Word | Water, money, grammar | Query | Key | Value |
|---|---|---|---|---|
| the | [0, 0, 1] | [1, 0] | [0, 1] | [0, 0, 1] |
| river | [2, 0, 0] | [2, 0] | [2, 0] | [2, 0, 0] |
| money | [0, 2, 0] | [2, 0] | [2, 0] | [0, 2, 0] |
| bank | [1, 1, 0] | [2, 0] | [2, 0] | [1, 1, 0] |

"bank" has 1 for water and 1 for money, so it is undecided.

A query and a key have two numbers here. The left one stands for things, the right one for
grammar words. "the" shows why a word needs both vectors. It looks for a thing, because it
belongs to a noun: its query is [1, 0]. But others find it as a grammar word: its key is
[0, 1].

Each of the three vectors is the word's vector multiplied by a matrix: W<sub>Q</sub> makes
the query, W<sub>K</sub> the key and W<sub>V</sub> the value. Every word uses the same three
matrices. Written as lists of rows, the first two are:

> W<sub>Q</sub> = [[1, 0], [1, 0], [1, 0]]  
> W<sub>K</sub> = [[1, 0], [1, 0], [0, 1]]

To multiply, take each row as many times as the vector says, and add up. For "the", which is
[0, 0, 1]:

> query: 0 · [1, 0] + 0 · [1, 0] + 1 · [1, 0] = [1, 0]  
> key: 0 · [1, 0] + 0 · [1, 0] + 1 · [0, 1] = [0, 1]

W<sub>V</sub> changes nothing here. In a real model, training finds all these numbers. They
are called **parameters**.

## 3. Self-attention by hand, step by step

We calculate the new vector of "bank" in "the river bank". The other words get theirs in the
same way.

### Step 1: compare the query with every key

The comparison is a **dot product**: multiply the numbers at the same place, then add the
results. It is large when both vectors point the same way, and larger still when they are
long. The query of "bank" is [2, 0], and the keys are in the table above:

> the: 2 · 0 + 0 · 1 = 0  
> river: 2 · 2 + 0 · 0 = 4  
> bank: 2 · 2 + 0 · 0 = 4

"river" fits what "bank" is looking for, and "the" doesn't. "bank" also fits itself.

### Step 2: scale the results down

Divide by the square root of how many numbers a query has. Here it has 2, so we divide by
√2. The results are called **scores**:

> [0, 4, 4] / √2 = [0, 2.828, 2.828]

The division keeps the scores closer together, because step 4 would give nearly everything
to one that is far ahead.

<details>
<summary>Why the square root?</summary>

More numbers in a query tend to push dot products further apart. If the numbers vary at
random around 0, positive and negative products partly cancel. So four times as many numbers
typically make a dot product only twice as large, just like the root. And when one word gets
nearly everything, small changes of the parameters hardly change the result, and the model
learns slowly (section 5).

</details>

### Step 3: hide the words that come later

We want a model that writes. Such a model reads from left to right and predicts the next
word, so each word may use only itself and the words before it. This rule is the **causal
mask**: the score of every later word is replaced by −∞.

For "bank", the last word, this changes nothing. For "river", it hides "bank":

> river, before the mask: [0, 2.828, 2.828]  
> river, after the mask: [0, 2.828, −∞]

Why may "river" not see "bank"? In training, the model gets the whole sentence at once, and
at "river" its task is to predict "bank". Without the mask it could simply read the answer.

### Step 4: turn the scores into weights

**Softmax** turns scores into shares: numbers from 0 to 1 that add up to 1. It raises the
number e, about 2.718, to the power of each score, which a calculator or `exp` in Python
does. Then it divides each result by the sum of all of them. For "bank":

> powers of e: [1, 16.919, 16.919]  
> the: 1 / (1 + 16.919 + 16.919) = 0.029  
> river, and also bank: 16.919 / (1 + 16.919 + 16.919) = 0.486

These shares are the **attention weights**: [0.029, 0.486, 0.486]. "bank" takes nearly half
from "river", nearly half from itself and almost nothing from "the".

And e to the power of −∞ is 0, so a hidden word gets the weight 0. For "river" the weights
are [0.056, 0.944, 0].

### Step 5: mix the values

Multiply the value of each word by its weight, and add everything up:

> 0.029 · [0, 0, 1] + 0.486 · [2, 0, 0] + 0.486 · [1, 1, 0] = [1.457, 0.486, 0.029]

Now the water of "river" has arrived at "bank". (With the rounded weights, your last digit
can differ by one.)

### Step 6: add the mixture to the word

> [1, 1, 0] + [1.457, 0.486, 0.029] = [2.457, 1.486, 0.029]

The mixture doesn't replace the old vector, so the word keeps what it was. This addition is
called a **residual connection**.

"bank" began with 1 for water and 1 for money. Now it has 2.457 for water and 1.486 for
money: it leans towards the river.

### The same with "the money bank"

"money" has the same key as "river", [2, 0], because water plus money is 2 again. So the
attention weights of "bank" are the same as well: [0.029, 0.486, 0.486]. But the value is
different, and the result is [1.486, 2.457, 0.029]. Now "bank" leans towards money.

So query and key decide **how much** is taken from each word, and the value decides **what**
is taken.

### The steps as one formula

These are the scores when every word of "the river bank" asks, with the mask:

| Asking | the | river | bank |
|---|---:|---:|---:|
| the | 0 | −∞ | −∞ |
| river | 0 | 2.828 | −∞ |
| bank | 0 | 2.828 | 2.828 |

To get them all at once, write the vectors of the words below each other, as the rows of a
matrix X:

> Q = XW<sub>Q</sub>, K = XW<sub>K</sub>, V = XW<sub>V</sub>  
> mixture = softmax(QKᵀ / √d<sub>head</sub> + mask) V  
> new X = X + mixture

Kᵀ is K with its rows and columns swapped, so QKᵀ holds the dot product of every query with
every key. One set of W<sub>Q</sub>, W<sub>K</sub> and W<sub>V</sub> is called a **head**,
and d<sub>head</sub> says how many numbers its queries have. The mask is a table with 0
where a word may look and −∞ where it may not, and softmax works on each row. No row waits
for another, so a graphics processor can calculate them at the same time.

## 4. The same steps as a program

The program needs Python 3 and no packages. Save it as `attention.py` and run
`python3 attention.py`.

```python
# attention.py: one attention head, one word at a time. All numbers are invented.
from math import exp, inf, sqrt

FEATURES = ["water", "money", "grammar"]
WORDS = {"the": [0, 0, 1], "river": [2, 0, 0], "money": [0, 2, 0], "bank": [1, 1, 0]}
W_Q = [[1, 0], [1, 0], [1, 0]]  # every word looks for a thing
W_K = [[1, 0], [1, 0], [0, 1]]  # and is found as a thing or as a grammar word
W_V = [[1, 0, 0], [0, 1, 0], [0, 0, 1]]  # changes nothing: the value is the word

def multiply(row, matrix):  # adds up the rows, one column at a time
    return [sum(a * b for a, b in zip(row, column)) for column in zip(*matrix)]

def show(label, cells, style="8.3f"):
    print(f"{label:16}" + "".join(f"{cell:{style}}" for cell in cells))

def attend(sentence, here):  # here: the position of the word, counted from 0
    names = sentence.split()
    words = [WORDS[name] for name in names]
    query, keys = multiply(words[here], W_Q), [multiply(word, W_K) for word in words]
    dots = [sum(q * k for q, k in zip(query, key)) for key in keys]
    scores = [dot / sqrt(len(query)) for dot in dots]
    masked = [score if i <= here else -inf for i, score in enumerate(scores)]
    powers = [exp(score) for score in masked]  # exp(1) is e, about 2.718
    weights = [power / sum(powers) for power in powers]
    mixture = multiply(weights, [multiply(word, W_V) for word in words])  # step 5
    show(f"query of {names[here]}", query)
    show(f"{names[here]} looks at", names, ">8")
    show("dot products", dots)
    show("scores", scores)
    show("after the mask", masked)
    show("powers of e", powers)
    show("weights", weights)
    show(f"{names[here]} becomes", FEATURES, ">8")
    show("mixture", mixture)
    show("word + mixture", [old + new for old, new in zip(words[here], mixture)])
    print()

for here in 2, 1, 0:
    attend("the river bank", here)
attend("the money bank", 2)
```

It prints:

```text
query of bank      2.000   0.000
bank looks at        the   river    bank
dot products       0.000   4.000   4.000
scores             0.000   2.828   2.828
after the mask     0.000   2.828   2.828
powers of e        1.000  16.919  16.919
weights            0.029   0.486   0.486
bank becomes       water   money grammar
mixture            1.457   0.486   0.029
word + mixture     2.457   1.486   0.029

query of river     2.000   0.000
river looks at       the   river    bank
dot products       0.000   4.000   4.000
scores             0.000   2.828   2.828
after the mask     0.000   2.828    -inf
powers of e        1.000  16.919   0.000
weights            0.056   0.944   0.000
river becomes      water   money grammar
mixture            1.888   0.000   0.056
word + mixture     3.888   0.000   0.056

query of the       1.000   0.000
the looks at         the   river    bank
dot products       0.000   2.000   2.000
scores             0.000   1.414   1.414
after the mask     0.000    -inf    -inf
powers of e        1.000   0.000   0.000
weights            1.000   0.000   0.000
the becomes        water   money grammar
mixture            0.000   0.000   1.000
word + mixture     0.000   0.000   2.000

query of bank      2.000   0.000
bank looks at        the   money    bank
dot products       0.000   4.000   4.000
scores             0.000   2.828   2.828
after the mask     0.000   2.828   2.828
powers of e        1.000  16.919  16.919
weights            0.029   0.486   0.486
bank becomes       water   money grammar
mixture            0.486   1.457   0.029
word + mixture     1.486   2.457   0.029
```

The top block holds the numbers of section 3. The next two blocks show the mask: "river"
can't see "bank", and "the" sees only itself. It gets the weight 1, although its dot product
with itself is 0, because the shares must add up to 1. The last block is the other sentence.

Now change the program, and say what you expect before you run it.

1. **Remove the mask.** Change the line that begins with `masked =` to `masked = scores`.
   "river" now takes as much from "bank" as from itself, although "bank" comes later. And
   "the" takes most from the two things that it is looking for.
2. **Take the neighbor away.** Add the line `attend("the bank", 1)` at the end. Water and
   money stay equal, because nothing in the sentence decides between them.
3. **Leave out the division.** Change the line that begins with `scores =` to
   `scores = dots`. The weight of "the" for "bank" falls to less than a third of what it
   was, because softmax becomes more one-sided.

## 5. How attention writes the next word

Now "bank" has a new vector, but how does a word come out of it? The next program uses the
same attention step, but its numbers are not chosen by hand. They start at random, and the
program learns them from two sentences: "the river bank was wet" and "the money bank was
closed".

### From a vector to the next word

To write, the program needs a new vector only for the last word. After "the river bank was",
that is "was", and it has to fetch from "river" which bank is meant.

We call this new vector z. Another matrix, the **output matrix**, turns it into one number
for each word that the program knows. These 7 words are its **vocabulary**. The matrix holds
3 numbers for each of them, as many as z has, and their dot product with z is the **logit**
of the word. (In the embedding table a word is a row, here it is a column.) Softmax turns
the logits into probabilities.

The program picks the word with the highest probability and puts it at the end of the text.
Then it starts again with the longer text.

Why does the vector of "bank" not simply lead to "bank" again? Because all numbers of the
program, also those that make z, are learned for the question "What comes next?".

### How it learns

A text holds its own answers, because each word is the right answer to the words before it:

| The program sees | It has to predict |
|---|---|
| the | river |
| the river | bank |
| the river bank | was |
| the river bank was | wet |

With the other sentence this makes 8 tasks. The **loss** says how wrong the program is on
them. Each task costs the negative natural logarithm of the probability that the right word
got: with 1 it costs 0, and with 0.5 it costs 0.69. The loss is the average of the 8 costs.

The program has 63 numbers to learn: 7 · 3 in the embedding table, 3 · 2 in W<sub>Q</sub>,
3 · 2 in W<sub>K</sub>, 3 · 3 in W<sub>V</sub> and 3 · 7 in the output matrix. It learns
them in 100 rounds. In each round:

1. It adds 0.00001 to one number and looks at how the loss changes. This change, divided by
   0.00001, is very nearly the **slope** of the number. Then it undoes this and goes on to
   the next number.
2. It subtracts from every number its slope times the **learning rate**, which is 1 here. A
   positive slope makes the number smaller and a negative one makes it larger, so the loss
   falls. The learning rate is found by trying and is usually much smaller. If it is too
   large, the loss can rise.

All slopes together are called the **gradient**. Real training doesn't try out one number
after another. It calculates all slopes in one backward pass through the model
([Part 7](../part-07-deep-learning/01-neural-networks-and-backprop.md)).

Save this program as `writer.py` and run it. It learns twice, first with attention and then
without.

```python
# writer.py: one attention head learns two sentences and then writes them.
import random
from math import exp, log, sqrt

TEXTS = ["the river bank was wet".split(), "the money bank was closed".split()]
TASKS = [(text[:i], text[i]) for text in TEXTS for i in range(1, 5)]  # words seen, next word
VOCABULARY = ["the", "river", "money", "bank", "was", "wet", "closed"]
SIZES = [(7, 3), (3, 2), (3, 2), (3, 3), (3, 7)]  # rows and columns of the five matrices

def multiply(row, matrix):  # as in attention.py
    return [sum(a * b for a, b in zip(row, column)) for column in zip(*matrix)]

def softmax(scores):
    powers = [exp(score) for score in scores]
    return [power / sum(powers) for power in powers]

def next_word(seen, numbers):  # a probability for each word, and the attention weights
    rest = iter(numbers)
    E, W_Q, W_K, W_V, OUTPUT = [[[next(rest) for _ in range(b)] for _ in range(a)] for a, b in SIZES]
    words = [E[VOCABULARY.index(name)] for name in seen]
    z, weights = words[-1], []  # only the last word gets a new vector
    if attention:  # True or False, set further down
        query, keys = multiply(z, W_Q), [multiply(word, W_K) for word in words]
        weights = softmax([sum(q * k for q, k in zip(query, key)) / sqrt(2) for key in keys])
        mixture = multiply(weights, [multiply(word, W_V) for word in words])
        z = [old + new for old, new in zip(z, mixture)]
    return dict(zip(VOCABULARY, softmax(multiply(z, OUTPUT)))), weights

def loss(numbers):  # a right word with the probability 1 costs 0, with 0.5 it costs 0.69
    return -sum(log(next_word(seen, numbers)[0][right]) for seen, right in TASKS) / 8

for attention in True, False:  # the switch
    random.seed(3)  # also try 1, and 24, which gets stuck
    numbers = [random.uniform(-1, 1) for _ in range(63)]
    print(f"attention = {attention}: loss {loss(numbers):.2f} before learning", end="")
    for step in range(100):
        now = loss(numbers)
        nudged = [numbers[:i] + [numbers[i] + 0.00001] + numbers[i + 1:] for i in range(63)]
        slopes = [(loss(changed) - now) / 0.00001 for changed in nudged]
        numbers = [number - 1 * slope for number, slope in zip(numbers, slopes)]
    print(f", {loss(numbers):.2f} after")
    for seen in ["the"], TEXTS[0][:4], TEXTS[1][:4]:
        chances, weights = next_word(seen, numbers)
        print(*seen, "...", *(f"{word} {p:.2f}" for word, p in chances.items() if p > 0.05),
              *(f"(looks at {word} {share:.2f})" for word, share in zip(seen, weights) if share > 0.05))
    for seen in ["the", "river"], ["the", "money"]:
        while len(seen) < 5:
            chances, weights = next_word(seen, numbers)
            seen.append(max(chances, key=chances.get))
        print("writes:", *seen)
```

It prints:

```text
attention = True: loss 1.88 before learning, 0.18 after
the ... river 0.55 money 0.45 (looks at the 1.00)
the river bank was ... wet 1.00 (looks at river 0.99)
the money bank was ... closed 1.00 (looks at money 0.99)
writes: the river bank was wet
writes: the money bank was closed
attention = False: loss 1.75 before learning, 0.35 after
the ... river 0.50 money 0.50
the river bank was ... wet 0.50 closed 0.50
the money bank was ... wet 0.50 closed 0.50
writes: the river bank was closed
writes: the money bank was closed
```

### What you see

**With attention**, the loss falls from 1.88 to 0.18, and the program completes both
sentences from their first two words. "was" gives 0.99 of its weight to "river" or to
"money". It has learned to look at the word that decides. After "the", "river" gets 0.55 and
"money" 0.45. Both are right, so here the program should not be sure, and the loss can't
fall to 0.

**Without attention**, the program sees only the last word. After "was", it can't know
whether "river" or "money" came before, so "wet" and "closed" get 0.50 each. Now half of the
8 tasks cost 0.69, and the loss stays at 0.35. The random start decides which word wins.
Here it is "closed", so the program writes "the river bank was closed". This is why a word
needs its neighbors.

This program has learned two sentences by heart, with one head and one attention step. It
needs no mask, because it only ever gets the words seen so far. Positions, the feed-forward
network and normalization are still missing (sections 6 and 7). Large models write in the
same loop, but with many more numbers and texts, and they often draw the next word at random
by its probability ([Chapter 3](03-training-and-inference.md), section 13).

Change this program too:

1. **Learn longer.** Let it learn for four times as many rounds. After "the", both
   probabilities come closer to 0.50.
2. **Start from other random numbers.** With `random.seed(1)`, both sentences are right
   again. But now "was" looks mostly at "money" in one and at itself in the other. The
   program has learned "wet, unless there was money". So be careful with explanations by
   attention weights (section 10). Most starts lead to both sentences, but with 24 the
   program gets stuck and writes the same ending twice.

### Where you are now

This is the end of the core. You can calculate attention by hand and explain how a model
gets from a text to its next word: vectors, attention, a logit for each word of the
vocabulary, softmax, and then again with one word more.

Go on with section 6, which builds many such steps on top of each other. Then choose: the
order of words (section 7), training and kinds of models (section 8), speed (section 9),
misconceptions (section 10) or questions to test yourself (section 11).

## 6. From one head to the transformer block

A transformer repeats one unit many times, the **block** or **layer**. All blocks are built
alike, but each has its own parameters. A block has two parts: attention with several heads,
and a small network for each token.

### Several heads

Our head looks for things, but language has many other relations, for example between a verb
and its subject. So **multi-head attention** runs several heads side by side. What each one
looks for comes out of training, and often we can't name it.

| Symbol | Meaning |
|---|---|
| B | texts calculated together, the **batch** |
| T | tokens in a text, its length |
| d | numbers in the vector of a token, its width (also d<sub>model</sub>) |
| h | heads |
| d<sub>head</sub> | numbers in a query or a key, usually d / h |

Take one text of 3 tokens, with d = 8 and h = 2. Then d<sub>head</sub> is 8 / 2 = 4:

| Data | Shape | Here |
|---|---|---|
| X, the vectors of the tokens | (B, T, d) | (1, 3, 8) |
| Q, K and V | (B, h, T, d<sub>head</sub>) | (1, 2, 3, 4) |
| scores and attention weights | (B, h, T, T) | your turn |
| mixture of each head | (B, h, T, d<sub>head</sub>) | (1, 2, 3, 4) |
| all heads, end to end and multiplied by W<sub>O</sub> | (B, T, d) | (1, 3, 8) |

<details>
<summary>The missing shape</summary>

It is (1, 2, 3, 3): each of the 2 heads has a table like the one in section 3, 3 rows by 3
columns.

</details>

To get from X to Q, W<sub>Q</sub> turns the 8 numbers of a token into 8 new ones, and these
are cut into 2 pieces of 4, one for each head. K and V are made in the same way. At the end,
one more learned matrix, W<sub>O</sub>, mixes the heads. Our example in section 3 was
simpler: one head, values with 3 numbers, and no W<sub>O</sub>.

### The feed-forward network

The second part of a block, the **feed-forward network** (FFN), works on each token alone:

> FFN(x) = φ(xW₁ + b₁)W₂ + b₂

x is the vector of one token. W₁ and W₂ are learned matrices, and b₁ and b₂ are learned
numbers that are added, called offsets or biases. φ is a simple function that is not a
straight line. Here it turns negative numbers into 0.

Take a very small network, without b₁ and b₂. W₁ takes water minus money, and W₂ puts the
result in the place of water:

> W₁ = [[1], [−1], [0]], W₂ = [[1, 0, 0]]

It gets "bank" as attention left it in section 3:

> after "river": 2.457 − 1.486 = 0.971, φ keeps it, FFN(x) = [0.971, 0, 0]  
> after "money": 1.486 − 2.457 = −0.971, φ makes it 0, FFN(x) = [0, 0, 0]

Attention brought the water, and this network turns it into a clear sign that is there in
one case only. Added to x, as in step 6, it turns "bank" after "river" into
[3.428, 1.486, 0.029].

In real networks, W₁ makes the vector wider, often about four times, and W₂ brings it back
to the width d. So attention mixes tokens, and the feed-forward network mixes the features
of one token.

### Skip connections and normalization

Two helpers make it possible to train many blocks:

- The **residual connection** from step 6 goes around both parts ("skip" in the diagram). In
  training, the gradient (section 5) is calculated from the output back to the input. The
  addition gives it a direct way, so it reaches the lower blocks more easily
  ([Part 7](../part-07-deep-learning/01-neural-networks-and-backprop.md)).
- **Normalization** brings the numbers of each token to a similar size. The usual form,
  layer normalization, gives them the average 0 and always the same spread (variance 1).
  Then it applies a learned scale and shift.

The diagram shows one block. Section 7 explains the positions at its top.

```mermaid
flowchart TD
    A["Token vectors with positions"] --> N1["Normalization"]
    N1 --> ATT["Multi-head attention"]
    ATT --> S1(("+"))
    A -->|"skip"| S1
    S1 --> N2["Normalization"]
    N2 --> F["Feed-forward network"]
    F --> S2(("+"))
    S1 -->|"skip"| S2
    S2 --> M["More blocks, built the same way"]
    M --> L["Last normalization"]
    L --> O["Logits for the next token"]
```

As formulas, one block is:

> X ← X + Attention(Norm(X))  
> X ← X + FFN(Norm(X))

X holds all tokens, and the FFN treats each row of X alone. Our examples left out the
normalization. This order is called **pre-norm**. What runs along the skip arrows is never
normalized, so one last normalization stands before the output. The original design,
**post-norm**, normalized after each addition. Xiong and colleagues showed that pre-norm has
well-behaved gradients when training begins, and that it can do without the warm-up, a phase
of small training steps at the start.

## 7. Where word order comes from

Only the causal mask looks at where a word stands, and it only asks which words come before:

- Without a mask, "dog" gets the same new vector in "dog bites man" and "man bites dog".
- With the mask, "bites" still gets the same new vector in "big dog bites" and "dog big
  bites". One layer can't tell in which order the earlier words stand.

Later layers can pick up some of the order from the mask, but transformers usually put the
position into the numbers as well. **Rotary positions** (RoPE) do it by turning each query
and each key. The later a word stands, the more they are turned. Take [2, 0] as query and as
key, and 30 degrees for each place:

> place 1, 30 degrees: [1.732, 1]  
> place 2, 60 degrees: [1, 1.732]  
> dot product: 1.732 · 1 + 1 · 1.732 = 3.464

(Turning [2, 0] by an angle gives [2 · cos, 2 · sin] of this angle.) Places 5 and 6 give
3.464 as well. Places 1 and 3 give 2, and so do places 5 and 7. So for the same query and
key, the dot product depends only on how far apart the words are and which comes first.
Longer vectors are turned in pairs, each by its own angle. For texts longer than in training
the angles can be rescaled, with side effects that must be measured.

Three other ways:

- **Sinusoidal positions** add a fixed pattern of sine and cosine waves to each token
  vector. Nothing is learned, and the pattern never ends. But the model knows only the part
  that training used, so longer texts must be tested. Each step in the text turns a pair of
  sine and cosine by a fixed angle, as above.
- **Learned positions** add a row from a learned table. The table ends, so longer texts need
  more training or rows calculated from their neighbors (interpolation).
- **Relative position bias** adds to each score a number for the distance between the two
  words. Similar distances often share one number.

## 8. From the small program to a large language model

### The output

A large model gets its logits like the program in section 5, with z from its last block:

> logits = zEᵀ + b

E is the embedding table, and b is one learned offset per token. Here E serves the input and
the output. This **weight tying** saves parameters and makes both ends share their vectors.
Other models learn a separate output matrix, as our program does.

### The loss

In training, a transformer doesn't calculate one prediction at a time, as our program does.
It gets those for all words of a text in one pass. This works because of the causal mask: at
"the", it can't see the answer "river".

The average cost from section 5 is called **cross-entropy**. For three right tokens with the
invented probabilities 0.5, 0.25 and 0.125:

> loss = −(ln 0.5 + ln 0.25 + ln 0.125) / 3 = (0.693 + 1.386 + 2.079) / 3 = 1.386

ln is the natural logarithm. In general:

> loss = −Σ<sub>t</sub> ln P(token<sub>t</sub> ∣ token<sub>&lt;t</sub>)

This is a sum over all positions t, and P is the probability of the token at t, given all
tokens before it. Usually it is divided by the number of predictions, as above.

### Three shapes of transformers

- **Decoder-only** models (GPT) use the causal mask and write token by token, as in this
  lesson.
- **Encoder-only** models have no causal mask, so every token sees the whole text in both
  directions. They suit complete texts, as in classification or search (BERT).
- **Encoder–decoder** models have two stacks of blocks. The encoder reads the source text in
  both directions, and the decoder writes the result with a causal mask. In the
  **cross-attention** between them, the decoder gives the queries, and the encoder gives the
  keys and values. This suits translation (T5).

Decoder-only models can also classify texts or make vectors for search, but how efficiently
they do so depends on shape and training.

### Other training goals

- **Masked language modeling** hides some tokens, and the model predicts them from both
  sides. Real texts never hold the placeholder `[MASK]`. To prepare the model for them, some
  of the chosen tokens are replaced by random ones or stay as they are.
- **Span corruption** takes out pieces of text, and the decoder of an encoder–decoder model
  writes them back.
- **Contrastive training** pulls the vectors of matching pairs together, such as a picture
  and its description, and pushes others apart. The result depends on the batch and on the
  temperature, a number that makes softmax sharper or softer.

## 9. Why it is fast or slow

### The cost grows with the length

Every token is compared with every token. So a text of 4,096 tokens has
4,096 · 4,096 = 16,777,216 scores in each head. How many does a text of 8,192 tokens have?

<details>
<summary>Answer</summary>

8,192 · 8,192 = 67,108,864. Twice the length makes four times as many scores.

</details>

| Work in one layer | Grows like |
|---|---|
| matrices for Q, K, V and the output, and the feed-forward network | T · d² |
| scores and mixing | T² · d |
| memory for all scores, if they are stored | T² for each head |

For short texts and wide vectors the top row costs most, for very long texts the middle one.
FlashAttention calculates the same result in small tiles, without storing the whole table of
scores. It moves less data between slow and fast memory. The number of pairs stays the same.

### Reading the prompt, writing the answer

A model answers in two phases. **Prefill** reads the whole input, the prompt. All its tokens
are known, so they are calculated together in large matrix products. **Decode** writes the
answer, and each new token needs its own pass through the model. Such a pass calculates
little, but it reads all the parameters and the stored keys and values of the earlier words.
So the speed of the memory is often the limit.

### The KV cache

In decode, the keys and values of earlier words never change, because the causal mask hides
new words from them. So the model stores them in the **KV cache**, and for a new token each
head calculates only one query, one key and one value.

> cache in bytes = 2 · layers · T · KV heads · d<sub>head</sub> · bytes per number · B

The 2 stands for keys and values. KV heads are heads with keys and values of their own. Take
an invented model with 32 layers, 32 heads of 128 numbers and 2 bytes per number. One text
of 4,096 tokens then needs:

> 2 · 32 · 4,096 · 32 · 128 · 2 · 1 = 2,147,483,648 bytes = 2 GiB

1 GiB is 1,024 MiB or 1,024³ bytes. Two changes make the cache smaller, so each step has
less to read:

- In **multi-query attention**, all heads share one set of keys and values. Our example then
  needs 64 MiB. Shazeer reports much faster decoding and a small loss of quality.
- In **grouped-query attention**, groups of heads share them. With 8 KV heads the example
  needs 512 MiB. Ainslie and colleagues report nearly the quality of multi-head attention at
  about the speed of multi-query attention.

**Never let one request read the cache of another.** The cache holds the content of a
conversation in another form. It belongs to one request, one customer and one version of the
model, and its positions and mask must fit.
[Part 21](../part-21-inference-systems/01-inference-systems.md) explains when requests may
share a common beginning.

## 10. Common misconceptions

### “Attention weights explain the answer”

Jain and Wallace tested this on several language tasks. The weights often didn't agree with
other measures of importance, and very different weights could give the same prediction. So
they are a hint and not an explanation.

### “Attention weights are what the model learns”

The model learns the matrices, such as W<sub>Q</sub>. The attention weights are calculated
anew for each text.

### “More heads means more parameters”

With d<sub>head</sub> = d / h, each of W<sub>Q</sub>, W<sub>K</sub>, W<sub>V</sub> and
W<sub>O</sub> has d · d numbers, all heads together. That makes about 4d² parameters for any
number of heads. For d = 512 this is 1,048,576, with 8 heads as with 16. More heads are not
always better either, because each one gets shorter queries and keys.

### “A longer context is always used well”

The **context** is the text that the model can see. Liu and colleagues found that models
often use information best at its beginning or end, and clearly worse in the middle. Long
contexts have other risks too:

- The cost, the waiting time and the KV cache grow.
- The positions may be larger than any in training.
- Passages that don't matter distract the model, and a stranger's text can contain
  instructions of its own (prompt injection).
- A test says little if its documents were already in the training data.

## 11. Check your understanding

Questions 1 and 2 need only the core.

1. Calculate the attention weights of "river" in "the river bank", with the mask.

<details>
<summary>Answer</summary>

The query of "river" is [2, 0], so the dot products are [0, 4, 4]. Divided by √2 they are
[0, 2.828, 2.828], and after the mask [0, 2.828, −∞]. The powers of e are [1, 16.919, 0].
The weights are 1 / (1 + 16.919) = 0.056 for "the", 16.919 / (1 + 16.919) = 0.944 for
"river" and 0 for "bank".

</details>

2. What goes wrong if a model learns to predict the next word without the causal mask?

<details>
<summary>Answer</summary>

Each word can see the next word, which is the answer, so the model learns to copy it. When
it writes a text of its own, there is no next word to copy.

</details>

3. Why can the KV cache (section 9) keep the keys and values of earlier words, and why would
   this fail without the causal mask?

<details>
<summary>Answer</summary>

With the mask, an earlier word never uses a later one, so its vectors stay the same. Without
it, each new word would change the vectors of all earlier words, and the stored keys and
values would be wrong from the second layer on.

</details>

4. Turn the small network of section 6 around: it takes money minus water and adds the
   result to money. What becomes of "bank" after "money"?

<details>
<summary>Answer</summary>

2.457 − 1.486 = 0.971, and φ keeps it. Added to money, this gives [1.486, 3.428, 0.029].

</details>

5. The query [2, 0] stands at place 4, and the key [2, 0] at place 1. What is their dot
   product with the rotary positions of section 7?

<details>
<summary>Answer</summary>

The query is turned by 120 degrees to [−1, 1.732], and the key by 30 degrees to [1.732, 1].
The dot product is −1.732 + 1.732 = 0.

</details>

6. How large is the KV cache of section 9 for 8,192 tokens and 8 KV heads?

<details>
<summary>Answer</summary>

2 · 32 · 8,192 · 8 · 128 · 2 · 1 = 1,073,741,824 bytes = 1 GiB.

</details>

### Build it yourself

1. Calculate the parameters of a small transformer and the memory for its scores.
2. Build a causal mask together with a padding mask (section 12), and test that no later
   word has an influence.
3. Compare encoder-only, decoder-only and encoder–decoder models for five tasks.

## 12. Reference

### Symbols in other parts

Part 7 writes L for the length of a text, and Part 17 for the number of layers. The raised ᵀ
in Kᵀ is not the length T.

### Masks in practice

- Short texts in a batch are filled up with padding tokens. A **padding mask** sets the
  scores of these keys to −∞. The outputs at these positions are left out of the loss, and
  sometimes set to zero.
- A score counts only if both masks allow it. With a KV cache, positions must be counted
  from the start of the text and not of the new piece.
- Use −∞ or the lowest value of the number type. A fixed value such as −10⁹ doesn't fit
  every 16-bit type.
- If a whole row is hidden with −∞, softmax divides 0 by 0 and returns NaN, "not a number".
  With the lowest value, the hidden words usually get equal weights, and nothing warns you.
  Skip such rows, or leave one position visible.

### Counting parameters

A matrix that turns n numbers into m numbers has n · m parameters. Without the offsets b:

| Part | Parameters |
|---|---|
| embedding table | vocabulary size · d |
| multi-head attention, each layer | about 4d² |
| feed-forward network, each layer | 2 · d · d<sub>ff</sub>, or about 3 · d · d<sub>ff</sub> with a gate (Variants, below) |
| normalization | few |

d<sub>ff</sub> is the width inside the feed-forward network. At 4d, this network has twice
as many parameters as attention. Training needs a forward pass, a backward pass and an
update of the parameters. Answering needs only forward passes.

### Variants

[Part 17](../part-17-architectures-scaling/01-model-architectures-and-scaling.md) describes
variants, such as the common feed-forward network with a gate (GLU, SwiGLU), other
normalizations, sparse attention, mixture of experts and multimodal models.

## 13. Sources

Each paper supports the statement next to it. The rest, with both programs, is
this course's own.

- [Attention Is All You Need](https://arxiv.org/abs/1706.03762), Vaswani and others, 2017:
  the transformer, built on attention alone.
- [On Layer Normalization in the Transformer Architecture](https://arxiv.org/abs/2002.04745),
  Xiong and others, 2020: pre-norm, post-norm and the warm-up.
- [RoFormer: Enhanced Transformer with Rotary Position Embedding](https://arxiv.org/abs/2104.09864),
  Su and others, 2021: rotary positions.
- [Fast Transformer Decoding: One Write-Head is All You Need](https://arxiv.org/abs/1911.02150),
  Shazeer, 2019: multi-query attention.
- [GQA: Training Generalized Multi-Query Transformer Models from Multi-Head Checkpoints](https://arxiv.org/abs/2305.13245),
  Ainslie and others, 2023: grouped-query attention.
- [FlashAttention: Fast and Memory-Efficient Exact Attention with IO-Awareness](https://arxiv.org/abs/2205.14135),
  Dao and others, 2022: the quadratic cost, and the same result with less memory traffic.
- [Attention is not Explanation](https://arxiv.org/abs/1902.10186), Jain and Wallace, 2019:
  attention weights as explanations.
- [Lost in the Middle: How Language Models Use Long Contexts](https://arxiv.org/abs/2307.03172),
  Liu and others, 2023: information in the middle of a long context.
- [BERT: Pre-training of Deep Bidirectional Transformers for Language Understanding](https://arxiv.org/abs/1810.04805),
  Devlin and others, 2018: training with the context on both sides.
- [Exploring the Limits of Transfer Learning with a Unified Text-to-Text Transformer](https://arxiv.org/abs/1910.10683),
  Raffel and others, 2019: T5, and a comparison of training goals.
