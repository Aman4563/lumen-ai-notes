# Calculates the numbers of the transformer lesson that its own programs don't print:
# sections 6, 7 and 9, and the questions about them in section 11.
# audit_lesson_code.mjs runs this and compares the lesson with what it prints.
from math import cos, exp, radians, sin, sqrt

def multiply(row, matrix):
    return [sum(a * b for a, b in zip(row, column)) for column in zip(*matrix)]

def show(label, numbers):
    print(label, *(f"{number:.3f}" for number in numbers))

# Section 6: the smallest feed-forward network, for "bank" as section 3 left it.
power = exp(4 / sqrt(2))
weight = power / (1 + power + power)
after = {"river": [1 + 3 * weight, 1 + weight, 1 - 2 * weight], "money": [1 + weight, 1 + 3 * weight, 1 - 2 * weight]}
networks = {
    "water minus money": ([[1], [-1], [0]], [[1, 0, 0]]),
    "money minus water": ([[-1], [1], [0]], [[0, 1, 0]]),
}
for name, (w1, w2) in networks.items():
    for neighbor, x in after.items():
        inside = multiply(x, w1)
        result = multiply([max(0, number) for number in inside], w2)
        print(name, "after", neighbor)
        show("x", x)
        show("x W1", inside)
        show("FFN(x)", result)
        show("x + FFN(x)", [a + b for a, b in zip(x, result)])

# Section 6: the shapes, for one text of 3 tokens.
B, T, d, h = 1, 3, 8, 2
print("tokens", (B, T, d))
print("Q, K, V and mixtures", (B, h, T, d // h))
print("weights", (B, h, T, T))

# Section 7: the query or key [2, 0], turned by 30 degrees for each place.
def turned(place):
    return [2 * cos(radians(30 * place)), 2 * sin(radians(30 * place))]

for here, there in (1, 2), (5, 6), (1, 3), (5, 7), (1, 4):
    print("places", here, there, "degrees", 30 * here, 30 * there)
    show("here", turned(here))
    show("there", turned(there))
    show("dot product", [sum(a * b for a, b in zip(turned(here), turned(there)))])

# Section 9: scores in one head, and the cache of 32 layers with heads of 128 numbers in 2 bytes each.
for tokens in 4096, 8192:
    print(f"{tokens:,} tokens, {tokens * tokens:,} scores")
for tokens, kv_heads in (4096, 32), (4096, 1), (4096, 8), (8192, 8):
    size = 2 * 32 * tokens * kv_heads * 128 * 2 * 1
    print(f"{tokens:,} tokens, {kv_heads} KV heads, {size:,} bytes, {size // 1024 ** 2} MiB, {size // 1024 ** 3} GiB")
print(f"1 GiB is {1024 ** 3 // 1024 ** 2:,} MiB")
