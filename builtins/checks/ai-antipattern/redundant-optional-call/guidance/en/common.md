## Redundant conditional calls

When a condition only changes the arguments to the same call, assemble the arguments and call once. Preserve evaluation order, argument omission, defaults, overloads and behavior that depends on argument count.

Review early-return patterns, branches with preprocessing or multiple statements, and changes beyond a trailing options object by reading the code. Check branch-specific side effects and return values.
