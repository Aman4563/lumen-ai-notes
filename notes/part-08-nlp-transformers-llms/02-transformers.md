# Chapter 2 — Transformer Architecture

This lesson explains how a transformer lets the words of a text change each other's
meaning. You follow three words through self-attention by hand, and then you run the
same steps as a short program.

You need two ideas from [Part 2](../part-02-mathematics/02-linear-algebra.md): a
**vector** is a list of numbers, and a **matrix** is a table of numbers that turns one
vector into another.

## 1. Why a word needs its neighbors

Read "the river bank" and then "the money bank". The word "bank" is the same, but its
neighbor tells you which bank is meant.

A language model reads text as **tokens**, which are words or parts of words. Here every
word is one token. The model looks up a vector for each token in the **embedding table**,
which has one row per token. At this point "bank" has the same vector in both sentences.

**Attention** is the step that changes this. For each word, it decides how much the other
words matter, and it adds some of their numbers to the word's own. When the words of one
text do this with each other, it is called **self-attention**.

```mermaid
flowchart LR
    T["the"] -->|"almost nothing"| M["Mix"]
    R["river"] -->|"a lot"| M
    B["bank"] -->|"a lot"| M
    M --> N["bank, closer to water"]
```

A **transformer** is a [neural network](../part-07-deep-learning/01-neural-networks-and-backprop.md)
that repeats attention many times, with simpler steps in between. Sections 2 to 4 are about
attention alone, and section 5 adds the rest.

## 2. Query, key and value

Attention works like a search in which every word asks and every word can be found. For
this, each word gets three vectors:

- The **query** says what the word is looking for.
- The **key** says what the word can be found by.
- The **value** is what the word hands over when it is found.

The query of one word is compared with the keys of all words. The better a key fits, the
more is taken of its value.

Now with numbers. We describe each word by three **features**: how much it is about water,
how much it is about money, and whether it is a grammar word such as "the". These numbers
are invented, so that you can calculate along. A real model learns hundreds or thousands
of numbers for each token, and they have no names.

| Word | Water, money, grammar | Query | Key | Value |
|---|---|---|---|---|
| the | [0, 0, 1] | [0, 1] | [0, 1] | [0, 0, 1] |
| river | [2, 0, 0] | [2, 0] | [2, 0] | [2, 0, 0] |
| money | [0, 2, 0] | [2, 0] | [2, 0] | [0, 2, 0] |
| bank | [1, 1, 0] | [2, 0] | [2, 0] | [1, 1, 0] |

"bank" has 1 for water and 1 for money, so it is undecided.

A query and a key have two numbers here: how much the word is about a thing, which is
water plus money, and the grammar number. So the query [2, 0] of "bank" means: "I am
looking for words about things, not for grammar words."

Each of the three vectors is the word's vector multiplied by a matrix: W<sub>Q</sub>
makes the query, W<sub>K</sub> the key and W<sub>V</sub> the value. Every word uses the
same three matrices. Here W<sub>Q</sub> and W<sub>K</sub> are equal and only add water and
money, and W<sub>V</sub> changes nothing. In a real model the three are different, and
training finds their numbers. Such learned numbers are called **parameters**.

## 3. Self-attention by hand, step by step

We calculate the new vector of "bank" in "the river bank". The other words get theirs in
the same way.

### Step 1: compare the query with every key

The comparison is a **dot product**: multiply the numbers at the same place, then add the
results. It is large when both vectors have large numbers at the same places. The query of
"bank" is [2, 0], and the keys are in the table above:

> the: 2 · 0 + 0 · 1 = 0  
> river: 2 · 2 + 0 · 0 = 4  
> bank: 2 · 2 + 0 · 0 = 4

"river" fits what "bank" is looking for, and "the" doesn't. "bank" is also compared with
itself, so it can keep a share of its own value.

### Step 2: scale the results down

Divide by the square root of how many numbers a query has. Here it has 2, so we divide by
√2. The results are called **scores**:

> [0, 4, 4] / √2 = [0, 2.828, 2.828]

Vectors with more numbers tend to give larger dot products, because more is added up. With
very large scores, step 4 would give nearly everything to one word. Then small changes of
the parameters hardly change the result, and the model learns slowly. The division prevents
this.

### Step 3: hide the words that come later

This model reads from left to right and learns to predict the next word. So each word may
use only itself and the words before it. This rule is the **causal mask**: the score of
every later word is replaced by −∞.

"bank" is the last word, so nothing is hidden from it. The mask shows at "river", because
"bank" comes after it:

> river, before the mask: [0, 2.828, 2.828]  
> river, after the mask: [0, 2.828, −∞]

Why may "river" not see "bank"? In training, the model gets the whole sentence at once,
and at "river" its task is to predict "bank". Without the mask it could read the answer
instead of learning to predict it. Later, when the model writes a text, there is no next
word to read.

### Step 4: turn the scores into weights

We want shares: numbers from 0 to 1 that add up to 1. **Softmax** makes them. It raises
the number e to the power of each score, and then it divides each result by the sum of
all of them. For "bank":

> powers of e: [1, 16.919, 16.919]  
> the: 1 / (1 + 16.919 + 16.919) = 0.029  
> river, and also bank: 16.919 / (1 + 16.919 + 16.919) = 0.486

These shares are the **attention weights**: [0.029, 0.486, 0.486]. "bank" takes nearly
half from "river", nearly half from itself and almost nothing from "the".

Here you also see why the mask uses −∞: e to the power of −∞ is 0, so a hidden word gets
the weight 0. For "river" the weights are [0.056, 0.944, 0].

### Step 5: mix the values

Multiply the value of each word by its weight, and add everything up:

> 0.029 · [0, 0, 1] + 0.486 · [2, 0, 0] + 0.486 · [1, 1, 0] = [1.457, 0.486, 0.029]

In this step something moves from one word to another: the water of "river" arrives at
"bank". (With the rounded weights your last digit can differ by one. The program
calculates with all digits.)

### Step 6: add the mixture to the word

> [1, 1, 0] + [1.457, 0.486, 0.029] = [2.457, 1.486, 0.029]

The mixture doesn't replace the old vector. So the word keeps what it was, and attention
only has to supply the change. This addition is called a **residual connection**.

"bank" began with 1 for water and 1 for money. Now it has 2.457 for water and 1.486 for
money: it leans towards the river.

### The same with "the money bank"

"money" has the same key as "river", [2, 0], because water plus money is 2 again. So the
attention weights of "bank" are the same as well: [0.029, 0.486, 0.486]. But the value is
different, and the result is [1.486, 2.457, 0.029]. Now "bank" leans towards money.

So query and key decide **how much** is taken from each word, and the value decides
**what** is taken.

### The steps as one formula

Write the vectors of all words below each other, as the rows of a matrix X. Then the steps
for all words at once are:

> Q = XW<sub>Q</sub>, K = XW<sub>K</sub>, V = XW<sub>V</sub>  
> mixture = softmax(QKᵀ / √d<sub>head</sub> + mask) V  
> new X = X + mixture

Kᵀ is K with its rows and columns swapped, so QKᵀ holds the dot product of every query
with every key. d<sub>head</sub> says how many numbers a query has. The mask is a table with 0
where a word may look and −∞ where it may not. No row has to wait for another one, so a
graphics processor can calculate them at the same time.

## 4. The same steps as a program

The program needs Python 3 and no packages. Save it as `attention.py` and run
`python3 attention.py`.

```python
# attention.py: one attention head, one word at a time. All numbers are invented.
from math import exp, inf, sqrt

FEATURES = ["water", "money", "grammar"]
WORDS = {"the": [0, 0, 1], "river": [2, 0, 0], "money": [0, 2, 0], "bank": [1, 1, 0]}
W_Q = W_K = [[1, 0], [1, 0], [0, 1]]  # three numbers in, two out: thing, grammar
W_V = [[1, 0, 0], [0, 1, 0], [0, 0, 1]]  # changes nothing: the value is the word

def multiply(row, matrix):
    return [sum(a * b for a, b in zip(row, column)) for column in zip(*matrix)]

def show(label, cells, style="8.3f"):
    print(f"{label:16}" + "".join(f"{cell:{style}}" for cell in cells))

def attend(sentence, here):  # here: the position of the word, counted from 0
    names = sentence.split()
    words = [WORDS[name] for name in names]
    query = multiply(words[here], W_Q)
    keys = [multiply(word, W_K) for word in words]
    values = [multiply(word, W_V) for word in words]
    dots = [sum(q * k for q, k in zip(query, key)) for key in keys]
    scores = [dot / sqrt(len(query)) for dot in dots]
    masked = [score if i <= here else -inf for i, score in enumerate(scores)]
    powers = [exp(score) for score in masked]
    weights = [power / sum(powers) for power in powers]
    mixture = multiply(weights, values)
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

for case in ("the river bank", 2), ("the river bank", 1), ("the money bank", 2):
    attend(*case)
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

The top block holds the numbers of section 3, the middle block shows the mask at "river",
and the last block is the other sentence.

Now change the program, and say what you expect before you run it.

1. **Remove the mask.** Change the line that begins with `masked =` to `masked = scores`.
   "river" now takes as much from "bank" as from itself, although "bank" comes later.
2. **Take the neighbor away.** Add the line `attend("the bank", 1)` at the end. Water and
   money stay equal, because nothing in the sentence decides between them.
3. **Leave out the division.** Change the line that begins with `scores =` to
   `scores = dots`. The weight of "the" falls to less than a third of what it was, because
   larger scores make softmax more one-sided.

This is a simplified model. In a real one, the numbers are learned, and this step is
repeated many times. Real models also run several such attention steps side by side and keep
the numbers in a similar range; section 5 explains both.

## 5. From one head to the transformer block

A transformer repeats one unit many times, the **block**, which is also called a **layer**.
A block has two parts: attention with several heads, and a small network for each token.

### Several heads

One set of W<sub>Q</sub>, W<sub>K</sub> and W<sub>V</sub> is called a **head**. Our head
looks for words about things, but language has many other relations, for example between a
verb and its subject. So **multi-head attention** runs several heads side by side, each
with its own matrices. What a head looks for comes out of training, and often we can't
name it.

The results of all heads are put end to end and multiplied by one more learned matrix,
W<sub>O</sub>, which mixes them.

| Symbol | Meaning | In the example |
|---|---|---:|
| B | texts calculated together, the **batch** | 1 |
| T | tokens in a text, its length | 3 |
| d | numbers in the vector of a token, its width (also d<sub>model</sub>) | 3 |
| h | heads | 1 |
| d<sub>head</sub> | numbers in a query or a key, usually d / h | 2 |

With these symbols you can follow the shape of the data:

| Data | Shape |
|---|---|
| X, the vectors of the tokens | (B, T, d) |
| Q, K and V | (B, h, T, d<sub>head</sub>) |
| scores and attention weights | (B, h, T, T) |
| mixture of each head | (B, h, T, d<sub>head</sub>) |
| all heads, end to end and multiplied by W<sub>O</sub> | (B, T, d) |

Softmax runs along the last T, so the weights of each query add up to 1. Our example kept
all three numbers in the value and had no W<sub>O</sub>. The raised ᵀ in Kᵀ only means
"swapped" and has nothing to do with the length T. Part 7 writes L for the length, and
Part 17 writes L for the number of layers.

### The feed-forward network

The second part of a block works on each token alone. It is called the **feed-forward
network** (FFN):

> FFN(x) = φ(xW₁ + b₁)W₂ + b₂

x is the vector of one token. W₁ and W₂ are learned matrices, and b₁ and b₂ are learned
numbers that are added, called offsets or biases. φ is a simple function that is not a
straight line, for example one that turns negative numbers into 0. W₁ makes
the vector wider, often about four times, and W₂ brings it back to the width d. In short:
attention mixes tokens, and the feed-forward network mixes the features of one token.

### Skip connections and normalization

Two helpers make it possible to train many blocks on top of each other:

- The **residual connection** from step 6 goes around both parts. In training, the signal
  that corrects the parameters, the **gradient**, also runs back through this addition. So
  it reaches the lower blocks more easily
  ([Part 7](../part-07-deep-learning/01-neural-networks-and-backprop.md)).
- **Normalization** brings the numbers of each token to a similar size. The usual form,
  layer normalization, gives them the average 0 and always the same spread (variance 1).
  Then it applies a learned scale and shift.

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
    L --> O["Scores for the next token"]
```

The two arrows marked "skip" are the residual connections. As formulas, one block is:

> x ← x + Attention(Norm(x))  
> x ← x + FFN(Norm(x))

This order is called **pre-norm**. What runs along the skip arrows is never normalized, so
one last normalization stands before the output. The original design, **post-norm**,
normalized after each addition. Xiong and colleagues showed that pre-norm has well-behaved
gradients when training begins, and that it can do without the warm-up, a phase of small
training steps at the start.

## 6. Where word order comes from

"dog bites man" and "man bites dog" have the same three words. No step in section 3 asks at
which place a word stands. Without a mask, "dog" would get exactly the same new vector in
both sentences. With a causal mask, a word knows which words come before it, but one layer
still can't tell in which order they stand.

So the position has to be put into the numbers. Four ways are in use:

- **Sinusoidal positions** add a fixed pattern of sine and cosine waves to each token
  vector, a different one for each position. Nothing is learned, and a shift by a fixed
  distance is always the same linear step. Whether a model can read longer texts than in
  its training still has to be tested.
- **Learned positions** add a vector from a table with one learned row per position. This
  is flexible, but the table has an end. Longer texts need interpolation or more training.
- **Relative position bias** adds a number to each score that depends on the distance
  between the two words. Similar distances often share one number.
- **Rotary positions** (RoPE) rotate each query and key by an angle that depends on its
  position, so the dot product changes with the distance between the two words. For longer
  texts the angles can be rescaled, with side effects that must be measured.

## 7. How it becomes a language model

### From a vector to the next word

After the last block, each token has a vector z. To predict the next token, dot products
compare z with the vector of every token that the model knows, its **vocabulary**:

> logits = zEᵀ + b

E is the embedding table from section 1, and b is one learned offset per token.
**Logits** are the scores of all possible next tokens, and softmax turns them into
probabilities. In this formula, the same table E serves the input and the output. This
**weight tying** saves parameters and makes both ends share their vectors. Other models
learn a separate matrix for the output.

### How it learns

The text itself holds the right answers. The target is the same text, shifted by one word:

| The model sees | It has to predict |
|---|---|
| the | river |
| the river | bank |
| the river bank | was |

One pass through the model gives all three predictions. This works because of the causal
mask: at "the", the model can't see "river", which is the answer.

The error is called the **loss**. It is measured by **cross-entropy**: the negative
logarithm of the probability that the model gave to the right token. Let us invent the
probabilities 0.5, 0.25 and 0.125 for the three right tokens:

> loss = −(ln 0.5 + ln 0.25 + ln 0.125) / 3 = (0.693 + 1.386 + 2.079) / 3 = 1.386

ln is the natural logarithm. The surer the model is of the right token, the smaller its
loss. In general:

> loss = −Σ<sub>t</sub> ln P(token<sub>t</sub> ∣ token<sub>&lt;t</sub>)

This is a sum over all positions t. P is the probability of the token at t, given all
tokens before it. The sum is usually divided by the number of predictions, as above.

### Three shapes of transformers

- **Decoder-only** models use the causal mask and write text token by token. This lesson
  describes them.
- **Encoder-only** models have no causal mask, so every token sees the whole text in both
  directions. They suit complete texts, for example in classification or search. BERT is
  one of them.
- **Encoder–decoder** models have two stacks of blocks. The encoder reads the source text
  in both directions, and the decoder writes the result with a causal mask. In the
  **cross-attention** between them, the queries come from the decoder, and the keys and
  values come from the encoder. This suits translation. T5 is one of them.

A decoder-only model can also classify texts or make vectors for search, but shape and
training decide how efficiently it does so.

### Other training goals

- **Masked language modeling** hides some tokens, and the model predicts them from both
  sides. The placeholder `[MASK]` never occurs in real texts. So some of the chosen tokens
  are replaced by random ones or stay as they are.
- **Span corruption** takes out whole pieces of text, and the decoder writes them back. It
  suits encoder–decoder models.
- **Contrastive training** pulls the vectors of matching pairs together, for example a
  picture and its description, and pushes other pairs apart. The result depends on which
  examples share a batch and on the temperature, a number that makes softmax sharper or
  softer.

## 8. Why it is fast or slow

### The cost grows with the length

Every token is compared with every other token. So a text that is twice as long has four
times as many scores.

| Work in one layer | Grows like |
|---|---|
| matrices for Q, K, V and the output, and the feed-forward network | T · d² |
| scores and mixing | T² · d |
| memory for all scores, if they are stored | T² for each head |

For short texts and wide vectors the top row costs most, and for very long texts the
middle one does. FlashAttention calculates the same result in small tiles and so moves
less data between slow and fast memory. The number of pairs stays the same.

### Reading the prompt, writing the answer

A model answers in two phases. **Prefill** reads the whole input, which is called the
prompt. All its tokens are known, so they are calculated together in large matrix products.
**Decode** writes the answer, and each new token needs its own pass through the model. Such
a pass calculates little but has to read all the parameters, so the speed of the memory is
often the limit.

### The KV cache

In decode, the keys and values of earlier words never change, because the causal mask
hides new words from them. So the model stores them in the **KV cache**, and for a new
token each head calculates only one query, one key and one value.

> cache in bytes = 2 · layers · T · KV heads · d<sub>head</sub> · bytes per number · B

The 2 stands for keys and values. KV heads are heads with keys and values of their own.
Take an invented model with 32 layers, 32 heads of 128 numbers and 2 bytes per number. One
text of 4,096 tokens then needs:

> 2 · 32 · 4,096 · 32 · 128 · 2 · 1 = 2,147,483,648 bytes = 2 GiB

Two changes make the cache smaller:

- In **multi-query attention**, all heads share one set of keys and values. Our example
  then needs 64 MiB. Shazeer reports much faster decoding and a small loss of quality.
- In **grouped-query attention**, groups of heads share them. With 8 KV heads the example
  needs 512 MiB. Ainslie and colleagues report a quality close to multi-head attention at
  about the speed of multi-query attention.

**Never let one request read the cache of another.** The cache holds the content of a
conversation in another form. It belongs to one request, one customer and one version of
the model, and its positions and mask must fit. Sharing a common beginning on purpose has
its own conditions, which
[Part 21](../part-21-inference-systems/01-inference-systems.md) explains.

## 9. Common misconceptions

### “Attention weights explain the answer”

Jain and Wallace tested this on several language tasks. The weights often didn't agree with
other measures of importance, and very different weights could give the same prediction.
Treat attention weights as a hint and not as an explanation.

### “Attention weights are what the model learns”

The model learns the matrices, such as W<sub>Q</sub>. The attention weights are calculated
anew for each text.

### “More heads means more parameters”

With d<sub>head</sub> = d / h, each of W<sub>Q</sub>, W<sub>K</sub>, W<sub>V</sub> and
W<sub>O</sub> has d · d numbers, all heads together. That makes about 4d² parameters for any
number of heads. For d = 512 this is 1,048,576, with 8 heads as with 16. More heads are not
always better either, because the queries and keys of each one have fewer numbers.

### “A longer context is always used well”

The **context** is the text that the model can see. Liu and colleagues found that models
often use information well at its beginning and end, and clearly worse in the middle. Long
contexts have other risks too:

- The cost, the waiting time and the KV cache grow.
- The positions may be larger than any in training.
- Passages that don't matter distract the model, and a stranger's text can contain
  instructions of its own (prompt injection).
- A test says little if its documents were already in the training data.

## 10. Check your understanding

Answer before you open the solution.

1. What are the query, the key and the value of a word?

<details>
<summary>Answer</summary>

The query says what the word looks for, the key says what it is found by, and the value is
what it hands over.

</details>

2. Calculate the attention weights of "river" in "the river bank", with the mask.

<details>
<summary>Answer</summary>

The query of "river" is [2, 0], so the dot products are [0, 4, 4]. Divided by √2 they are
[0, 2.828, 2.828], and after the mask [0, 2.828, −∞]. The powers of e are [1, 16.919, 0].
The weights are 1 / (1 + 16.919) = 0.056 for "the", 16.919 / (1 + 16.919) = 0.944 for
"river" and 0 for "bank".

</details>

3. "bank" has the same attention weights in "the river bank" and "the money bank". Why is
   the result different?

<details>
<summary>Answer</summary>

"river" and "money" have the same key, so they get the same weight. Their values differ:
one brings water, the other brings money.

</details>

4. What goes wrong if a model learns to predict the next word without the causal mask?

<details>
<summary>Answer</summary>

Each word can see the next word, which is the answer, so the model learns to copy it. When
it writes a text of its own, there is no next word to copy.

</details>

5. Why can the KV cache keep the keys and values of earlier words, and why would this fail
   without the causal mask?

<details>
<summary>Answer</summary>

With the mask, an earlier word never uses a later one, so its vectors stay the same.
Without it, each new word would change the vectors of all earlier words, and the stored
keys and values would be wrong from the second layer on.

</details>

### Build it yourself

1. Write the shape of the data next to each step of multi-head attention.
2. Calculate the parameters of a small transformer and the memory for its scores.
3. Build a causal mask together with a padding mask (section 11), and test that no later
   word has an influence.
4. Explain what limits the speed of prefill and of decode, and what the KV cache changes.
5. Compare encoder-only, decoder-only and encoder–decoder models for five tasks.

## 11. Reference

### Masks in practice

- Short texts in a batch are filled up with padding tokens. A **padding mask** sets the
  scores of these keys to −∞. The outputs at padding positions are left out of the loss,
  and sometimes set to zero.
- A score counts only if the causal mask and the padding mask both allow it. With a KV
  cache, positions must be counted from the start of the text and not of the new piece.
- Use −∞ or the lowest value of the number type. A fixed value such as −10⁹ doesn't fit
  into every type with 16 bits. If a whole row is hidden, softmax divides 0 by 0 and
  returns NaN, "not a number". Skip such rows, or leave one position visible.

### Counting parameters

A matrix that turns n numbers into m numbers has n · m parameters. Without the offsets b:

| Part | Parameters |
|---|---|
| embedding table | vocabulary size · d |
| multi-head attention, each layer | about 4d² |
| feed-forward network, each layer | 2 · d · d<sub>ff</sub>, or about 3 · d · d<sub>ff</sub> with a gate |
| normalization | few |

d<sub>ff</sub> is the width inside the feed-forward network. If it is 4d, this network has
twice as many parameters as attention. Training needs a forward pass, a backward pass and an
update of the parameters, and answering needs only forward passes.

### Variants

- **Token vectors:** some models multiply them by a constant before they add the positions.
  Some add a vector that says to which of two texts a token belongs.
- **Gated feed-forward networks** (GLU, SwiGLU) multiply x by two matrices, send one result
  through a function such as φ, and multiply the two results number by number. In Shazeer's
  tests some of them improved the quality.
- **RMSNorm** is a normalization that doesn't shift the average to 0. Its authors report
  comparable quality in less time.
- **Residual scaling** multiplies what a part adds by a factor. **Parallel blocks** run
  attention and the feed-forward network side by side on the same input.
- **Sparse or local attention** lets each token look at only some of the others, such as a
  window around it.
- **Parameter sharing** uses the same matrices in several layers, or in encoder and decoder.
- **Mixture of experts** sends each token to a few of many feed-forward networks. This gives
  more parameters at about the same work per token, but needs load balancing and
  communication between machines.
- **Retrieval memory** fetches passages from a store outside the model.
- **State-space, recurrent and convolutional models** replace attention by a running state
  or by local filters.
- **Multimodal models** bring in pictures or sound through adapters, which are small added
  networks, or through cross-attention.

Compare variants on your own task, context length, speed, memory and hardware, and not by
the name of a benchmark. Part 17 goes deeper into
[variants and costs](../part-17-architectures-scaling/01-model-architectures-and-scaling.md).

## 12. Sources

Each paper supports the statement next to it. The other explanations and the worked example
are this course's own.

- [Attention Is All You Need](https://arxiv.org/abs/1706.03762), Vaswani and others, 2017:
  the transformer, built on attention alone.
- [On Layer Normalization in the Transformer Architecture](https://arxiv.org/abs/2002.04745),
  Xiong and others, 2020: pre-norm, post-norm and the warm-up.
- [Root Mean Square Layer Normalization](https://arxiv.org/abs/1910.07467), Zhang and
  Sennrich, 2019: RMSNorm.
- [GLU Variants Improve Transformer](https://arxiv.org/abs/2002.05202), Shazeer, 2020: gated
  feed-forward networks.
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
- [Switch Transformers: Scaling to Trillion Parameter Models with Simple and Efficient Sparsity](https://arxiv.org/abs/2101.03961),
  Fedus and others, 2021: mixture of experts.
