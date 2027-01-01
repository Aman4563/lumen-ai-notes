# Counts how many random starts learn the lamp of the backpropagation lesson (section 10), and
# at which loss the others end. audit_lesson_code.mjs runs this and compares the lesson with
# what it prints. It takes a few seconds.
from math import exp, log
from random import Random

CASES = [(0, 0, 0), (0, 1, 1), (1, 0, 1), (1, 1, 0)]  # switch 1, switch 2, wanted lamp

def results(hidden, x1, x2):
    return [max(0.0, w1 * x1 + w2 * x2 + b) for w1, w2, b in hidden]

def answer(hidden, weights, c, x1, x2):
    return 1 / (1 + exp(-c - sum(v * h for v, h in zip(weights, results(hidden, x1, x2)))))

def learn(hidden, weights, c, rounds, rate=0.5):
    for _ in range(rounds):
        slopes = [[0.0, 0.0, 0.0, 0.0] for _ in hidden]  # two weights, the bias, the weight after it
        at_c = 0.0
        for x1, x2, y in CASES:
            inside = results(hidden, x1, x2)
            at_z = 1 / (1 + exp(-c - sum(v * h for v, h in zip(weights, inside)))) - y
            at_c += at_z
            for slope, h, v in zip(slopes, inside, weights):
                if h > 0:
                    slope[0] += at_z * v * x1
                    slope[1] += at_z * v * x2
                    slope[2] += at_z * v
                    slope[3] += at_z * h
        hidden = [[number - rate * s / 4 for number, s in zip(neuron, slope)] for neuron, slope in zip(hidden, slopes)]
        weights = [v - rate * slope[3] / 4 for v, slope in zip(weights, slopes)]
        c -= rate * at_c / 4
    return hidden, weights, c

def start(neurons, seed):  # weights between -1 and 1, biases 0
    random = Random(seed)
    hidden = [[random.uniform(-1, 1), random.uniform(-1, 1), 0.0] for _ in range(neurons)]
    return hidden, [random.uniform(-1, 1) for _ in range(neurons)], 0.0

def learned(network):
    return all(abs(answer(*network, x1, x2) - y) < 0.1 for x1, x2, y in CASES)

def average_loss(network):
    return -sum(log(p if y else 1 - p) for p, y in ((answer(*network, x1, x2), y) for x1, x2, y in CASES)) / 4

def silent(network):  # a hidden neuron that gives 0 in all four cases
    return any(not any(each) for each in zip(*(results(network[0], x1, x2) for x1, x2, y in CASES)))

print("rounds 2,000, starts 40, closer than 0.1")
for neurons in 1, 2, 4, 8:
    networks = [learn(*start(neurons, seed), 2000) for seed in range(40)]
    print(neurons, sum(learned(network) for network in networks))
    if neurons == 2:
        stuck = [network for network in networks if not learned(network)]
        print("stuck", len(stuck), "with a silent neuron", sum(silent(network) for network in stuck))
        levels = {}  # how many starts end at each loss, and the answers of the first one
        for network in stuck:
            levels.setdefault(f"{average_loss(network):.2f}", []).append(network)
        for loss, group in sorted(levels.items(), reverse=True):
            print(loss, len(group), *(f"{answer(*group[0], x1, x2):.3f}" for x1, x2, y in CASES))
        assert not any(learned(learn(*network, 8000)) for network in stuck)
        print("none learned in 8,000 more rounds")
