# Calculates the numbers of the backpropagation lesson that its own programs don't print.
# audit_lesson_code.mjs runs this and compares the lesson with what it prints.
# It is written differently from the lesson's programs on purpose: the slopes of sections 5
# and 7 come from nudging here, and only learn() uses the chain rule.
from math import exp, log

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
    return [forward(hidden, output, x, bend)[2] for x, y in CASES]

def moved(hidden, output, slopes, rate):
    rows = [[number - rate * slope for number, slope in zip(*pair)] for pair in zip([*hidden, output], slopes)]
    return rows[:-1], rows[-1]

START = [[1, 0.5, 0], [0.5, 1, 0]], [1, -1, 0]

# Section 1: one neuron with the weights 1 and 1 and the bias -0.5.
show("one neuron", [1 * x[0] + 1 * x[1] - 0.5 for x, y in CASES])

# Section 2: the three neurons without ReLU are one neuron with these two weights.
show("without ReLU", [1 * 1 - 1 * 0.5, 1 * 0.5 - 1 * 1])

# Section 3: e, e to the power of -0.5, and p.
show("e", [exp(1)])
show("sigmoid", [exp(-0.5), sigmoid(0.5)], digits=5)

# Section 4: what a probability for the right answer costs.
for p in 0.99, 0.9, 0.5, 0.01:
    show("costs", [p, -log(p)])

# Section 5: from z to p and from p to the loss.
p = sigmoid(0.5)
show("p", [p])
show("p (1 - p)", [p * (1 - p)])
show("-1 / p", [-1 / p])
show("both", [p * (1 - p) * (-1 / p)])

# Section 5: the slopes for both switches up.
for label, slopes in zip(("hidden one", "hidden two", "output"), nudged_slopes(*START, [1, 1], 0)):
    show(label, slopes)

# Section 6: w21 raised by 0.1.
raised = [[1, 0.5, 0], [0.5 + 0.1, 1, 0]], [1, -1, 0]
sums, results, p = forward(*raised, [1, 0])
losses = [loss(*START, [1, 0], 1), loss(*raised, [1, 0], 1)]
show("raised", [*sums, log(p / (1 - p))])
show("p", [p], digits=5)
show("losses", [*losses, losses[1] - losses[0]], digits=4)
show("slope", [(losses[1] - losses[0]) / 0.1])

# Section 7: one step for switch 1 up, seen in all four cases.
after = moved(*START, nudged_slopes(*START, [1, 0], 1), 0.5)
for x, y in CASES:
    show("switches, before, after", [*x, forward(*START, x)[2], forward(*after, x)[2]])

# Section 8: the changes to the program.
show("no bend", learn(*START, 2000, 0.5, bend=False))
show("small rate", learn(*START, 2000, 0.01))
show("large rate", learn(*START, 2000, 2))
