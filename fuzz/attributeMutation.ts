/**
 * Adds function attributes to a valid generated program without changing
 * what it does: `@[inline]`, `@[noinline]`, `@[always_inline]`, `@[hot]`,
 * `@[cold]`, `@[optsize]`, `@[minsize]`, `@[optnone]` and `@[unchecked]`
 * (R-FN-11, R-FN-12)
 * only change how a function is compiled. A program that then prints
 * something else, or no longer compiles, shows a bug in how one of them is
 * lowered.
 */
const ATTRIBUTE_SETS: readonly (readonly string[])[] = [
  ["inline"],
  ["noinline"],
  ["always_inline"],
  ["hot"],
  ["cold"],
  ["optsize"],
  ["minsize"],
  ["unchecked"],
  ["noinline", "cold"],
  ["inline", "hot"],
  ["unchecked", "always_inline"],
  ["optnone"],
  ["optnone", "noinline", "cold"],
  ["minsize", "unchecked", "noinline"],
];

/** Whether the program relies on a runtime check that `unchecked` removes. */
const CHECKED_FAILURE =
  /index out of (range|bounds)|null (pointer )?dereference|stack overflow/i;

export function mutateFunctionAttributes(
  source: string,
  rng: () => number,
): string {
  const pick = <T>(items: readonly T[]): T =>
    items[Math.floor(rng() * items.length)]!;
  const sets = CHECKED_FAILURE.test(source)
    ? ATTRIBUTE_SETS.filter((set) => !set.includes("unchecked"))
    : ATTRIBUTE_SETS;
  const lines = source.split("\n");
  return lines
    .map((line, index) => {
      // A definition with a body; spec and extern declarations have none.
      const definition = /^(\s*)frame \w+.*\{\s*$/.exec(line);
      if (!definition || rng() >= 0.5) return line;
      if (/^\s*@\[/.test(lines[index - 1] ?? "")) return line;
      return `${definition[1]}@[${pick(sets).join(", ")}]\n${line}`;
    })
    .join("\n");
}
