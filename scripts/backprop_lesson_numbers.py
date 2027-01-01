# Calculates the numbers of the backpropagation lesson that its own programs don't print.
# audit_lesson_code.mjs runs this and compares the lesson with what it prints.
# It is written differently from the lesson's programs on purpose: the slopes of sections 5,
# 7, 13 and 14 come from nudging here, and only learn() uses the chain rule.
from math import exp, log, prod, tanh
from struct import calcsize

CASES = [([0, 0], 0), ([0, 1], 1), ([1, 0], 1), ([1, 1], 0)]

def show(label, numbers, digits=3):  # adding 0.0 turns -0.0 into 0.0
    print(label, *(f"{round(number, digits) + 0.0:.{digits}f}" for number in numbers))

def sigmoid(z):
    return 1 / (1 + exp(-z))

# A network: a row [weight, weight, bias] for each hidden neuron, then the weights and the
# bias of the output neuron.
def forward(hidden, output, x, bend=True):
    sums = [w * x[0] + u * x[1] + b for w, u, b in hidden]
    results = [max(0, s) if bend else s for s in sums]
    return sums, results, sigmoid(sum(v * h for v, h in zip(output, results)) + output[-1])

def loss(hidden, output, x, y):
    p = forward(hidden, output, x)[2]
    return -log(p) if y else -log(1 - p)

def nudged_slopes(hidden, output, x, y, size=1e-6):
    slopes = []
    for row in range(len(hidden) + 1):
        slopes.append([])
        for place in range(len([*hidden, output][row])):
            losses = []
            for change in size, -size:
                changed = [list(numbers) for numbers in [*hidden, output]]
                changed[row][place] += change
                losses.append(loss(changed[:-1], changed[-1], x, y))
            slopes[-1].append((losses[0] - losses[1]) / (2 * size))
    return slopes

def learn(hidden, output, rounds, rate, bend=True):
    for _ in range(rounds):
        moves = [[0] * len(numbers) for numbers in [*hidden, output]]
        for x, y in CASES:
            sums, results, p = forward(hidden, output, x, bend)
            for row, s in enumerate(sums):
                back = (p - y) * output[row] * (s > 0 or not bend)
                for place, factor in enumerate([*x, 1]):
                    moves[row][place] += back * factor
            for place, factor in enumerate([*results, 1]):
                moves[-1][place] += (p - y) * factor
        hidden, output = moved(hidden, output, moves, rate / len(CASES))
    return hidden, output

def moved(hidden, output, slopes, rate):
    rows = [[number - rate * slope for number, slope in zip(*pair)] for pair in zip([*hidden, output], slopes)]
    return rows[:-1], rows[-1]

def show_loss(label, hidden, output, bend=True):
    answers = [forward(hidden, output, x, bend)[2] for x, y in CASES]
    show(label, [-sum(log(p if y else 1 - p) for p, (x, y) in zip(answers, CASES)) / len(CASES)])
    return answers

def show_learned(label, *start, bend=True):
    show(label, show_loss("average loss", *learn(*start, bend=bend), bend=bend))

START = [[1, 1, 1], [2, 1, -0.5]], [0.5, -1, 0]

# Section 1: one neuron with the weights 1 and 1 and the bias -0.5.
show("one neuron", [1 * x[0] + 1 * x[1] - 0.5 for x, y in CASES])

# Section 2: without ReLU, the three neurons are one neuron with these two weights and this bias.
def straight(x):
    return 0.5 * (x[0] + x[1] + 1) - 1 * (2 * x[0] + x[1] - 0.5)
show("without ReLU", [straight([1, 0]) - straight([0, 0]), straight([0, 1]) - straight([0, 0]), straight([0, 0])])

# Section 2: a hidden neuron with the weights 4 and 4 and the bias -4, before and after ReLU.
for x in [0, 0], [1, 0], [1, 1]:
    total = 4 * x[0] + 4 * x[1] - 4
    show("before and after ReLU", [total, max(0, total)])

# Section 3: e, e to the power of 0.5, and p.
show("e", [exp(1)])
show("sigmoid", [exp(0.5), sigmoid(-0.5)], digits=5)

# Section 4: what a probability for the right answer costs.
for p in 0.99, 0.9, 0.5, 0.01:
    show("costs", [p, -log(p)])

# Section 5: z raised by 0.1, and the slope of z in two ways.
show("z raised", [exp(0.4), sigmoid(-0.4)], digits=5)
losses = [-log(sigmoid(-0.5)), -log(sigmoid(-0.4))]
show("losses", losses, digits=4)
show("slope", [(losses[1] - losses[0]) / 0.1])
show("slope of z", [sigmoid(-0.5) - 1, -exp(0.5) / (1 + exp(0.5))], digits=5)
show("its two parts", [-exp(0.5), 1 + exp(0.5)], digits=5)

# Section 5: both switches up.
show("sigmoid", [exp(1), sigmoid(-1)], digits=5)
both_up = nudged_slopes(*START, [1, 1], 0)
for label, slopes in zip(("hidden one", "hidden two", "output"), both_up):
    show(label, slopes)

# Section 6: w21 raised by 0.1.
raised = [[1, 1, 1], [2 + 0.1, 1, -0.5]], [0.5, -1, 0]
sums, results, p = forward(*raised, [1, 0])
losses = [loss(*START, [1, 0], 1), loss(*raised, [1, 0], 1)]
show("raised", [2 + 0.1, *sums, log(p / (1 - p))])
show("p", [p], digits=5)
show("losses", losses, digits=4)
show("slope", [(losses[1] - losses[0]) / 0.1])

# Section 7: one step for switch 1 up, seen in all four cases.
after = moved(*START, nudged_slopes(*START, [1, 0], 1), 0.5)
for x, y in CASES:
    show("switches, before, after", [*x, forward(*START, x)[2], forward(*after, x)[2]])

# Section 8: the average loss after 50 rounds with other learning rates, and how it jumps with 2.
for rate in 0.01, 0.1, 0.5, 1:
    show_loss(f"rate {rate}", *learn(*START, 50, rate))
for rounds in 0, 1, 2:
    show_loss(f"rate 2, rounds {rounds}", *learn(*START, rounds, 2))

# Section 8: the learned network with no switch, one switch and both switches up.
hidden, output = learn(*START, 2000, 0.5)
for x in [0, 0], [1, 0], [1, 1]:
    sums, results, p = forward(hidden, output, x)
    show("h1, h2, z, p", [*results, log(p / (1 - p)), p])
show("z from rounded numbers", [3.988 * 6.121 - 6.607 * 4.025 - 5.187])

# Section 8: the same network, if ReLU were left out afterwards, with both switches down.
p = forward(hidden, output, [0, 0], bend=False)[2]
print(f"about {log(p / (1 - p)):.0f}")

# Section 8: the changes to the program.
show_learned("no bend", *START, 2000, 0.5, bend=False)
show_learned("small rate", *START, 2000, 0.01)
show_learned("large rate, one round", *START, 1, 3)
show_learned("large rate", *START, 2000, 3)

# Section 8: the gap at w21 if its slope is calculated with v1 and not with v2.
show("gap", [abs((sigmoid(-0.5) - 1) * 0.5 - nudged_slopes(*START, [1, 0], 1)[1][0])])

# Section 10: nine equal start numbers.
equal = [0.5] * 9
hidden, output = learn([equal[:3], equal[3:6]], equal[6:], 2000, 0.5)
assert hidden[0] == hidden[1]
show("equal neurons", [forward(hidden, output, x)[2] for x, y in CASES])

# Section 11: the cost of the best answer that ignores the inputs, if 10% of the cases are "yes".
def cost_of_ignoring(share):
    return share * -log(share) + (1 - share) * -log(1 - share)
show("always 0.5", [cost_of_ignoring(0.5)], digits=2)
show("10% yes", [-0.1, 0.1, 0.9, cost_of_ignoring(0.1)])
show("rounded", [cost_of_ignoring(0.1)], digits=2)
print("percent", *(round(100 * share) for share in (0.1, 1 - 0.1)))

# Section 12: the part of a slope that is left after some layers of one neuron each. The factor
# of each layer comes from nudging its input.
def factors(layer, layers, x=1, size=1e-6):
    for _ in range(layers):
        yield x, (layer(x + size) - layer(x - size)) / (2 * size)
        x = layer(x)

show("sigmoid, input and factor", [cell for pair in factors(sigmoid, 3) for cell in pair])
for name, layer, digits in [
    ("sigmoid", sigmoid, (3, 3, 8)),
    ("ReLU, weight 1", lambda x: max(0, x), (0, 0, 0)),
    ("ReLU, weight 0.5", lambda x: max(0, 0.5 * x), (1, 2, 5)),
    ("ReLU, weight 2", lambda x: max(0, 2 * x), (0, 0, 0)),
]:
    print(*(f"{prod(factor for x, factor in factors(layer, layers)):,.{places}f}" for layers, places in zip((1, 2, 10), digits)))
residual = [factor for x, factor in factors(lambda x: x + sigmoid(x), 10)]
assert residual == sorted(residual, reverse=True) and residual[-1] > 1
show("with a residual connection", [residual[0], prod(residual)])
show("largest slope of sigmoid", [sigmoid(0) * (1 - sigmoid(0))], digits=2)

# Section 13: the hidden layer for the cases [1, 0] and [1, 1], the slopes of its sums, and the
# sums of the slopes of its numbers.
batch = [([1, 0], 1), ([1, 1], 0)]
for row in START[0]:
    show("row of W", row[:2])
show("b", [row[2] for row in START[0]])
for x, y in batch:
    show("row of S", forward(*START, x)[0])
each = [nudged_slopes(*START, x, y) for x, y in batch]
for slopes in each:
    show("row of G", [slopes[0][2], slopes[1][2]], digits=5)
total = [[a + b for a, b in zip(each[0][row], each[1][row])] for row in (0, 1)]
for row in total:
    show("row of the slopes of W", row[:2])
show("slopes of b", [row[2] for row in total])

# Section 13: softmax with cross-entropy, for the logits [2, 1, 0] and the second class.
def class_loss(logits):
    return -log(exp(logits[1]) / sum(exp(logit) for logit in logits))
logits, wanted, size = [2, 1, 0], [0, 1, 0], 1e-6
chances = [exp(logit) / sum(exp(other) for other in logits) for logit in logits]
show("probabilities", chances)
print(f"the right class, with four digits: {chances[1]:.4f}")
show("loss", [class_loss(logits)])
slopes = [(class_loss([v + size * (i == k) for k, v in enumerate(logits)])
           - class_loss([v - size * (i == k) for k, v in enumerate(logits)])) / (2 * size) for i in range(3)]
show("slopes", slopes)
assert all(abs(slope - (p - y)) < 1e-6 for slope, p, y in zip(slopes, chances, wanted))

# Section 14: the questions.
for label, slopes in zip(("hidden one", "hidden two", "output"), nudged_slopes(*START, [0, 0], 0)):
    show(label, slopes)
show("sure and wrong", [0.9, 1 - 0.9, -log(1 - 0.9)])
show("one number in two places", [0.3, 0.1, 0.5 * 0.3 + -2 * 0.1], digits=2)
show("25% yes", [-0.25, 0.25, 0.75], digits=2)
show("cost of ignoring the inputs", [cost_of_ignoring(0.25)])
show("rounded", [cost_of_ignoring(0.25)], digits=2)
for shape in (32, 10), (4, 10), (32, 4):
    print("shape", shape)

# Section 14: the slope of tanh. Section 15: the bits of a number in Python.
assert all(abs(slope - (1 - tanh(z) ** 2)) < 1e-6 for z, slope in factors(tanh, 3))
print("bits", 8 * calcsize("d"))
