/** The index after the comment starting at `start`, or -1 if unterminated. */
export function commentEnd(source: string, start: number): number {
  if (source[start] === "#") {
    let end = start;
    while (end < source.length && source[end] !== "\n" && source[end] !== "\r")
      end++;
    return end;
  }
  let end = start + 2;
  let depth = 1;
  while (end < source.length && depth > 0) {
    if (source.startsWith("/#", end)) {
      depth++;
      end += 2;
    } else if (source.startsWith("#/", end)) {
      depth--;
      end += 2;
    } else end++;
  }
  return depth === 0 ? end : -1;
}

/**
 * The index after the interpolated string starting at `start`, or -1 if it is
 * unterminated. The source text of each of its `${...}` expressions is added
 * to `expressions`; a string nested in one stays part of that text.
 */
export function interpolatedStringEnd(
  source: string,
  start: number,
  expressions?: string[],
): number {
  let index = start + 1; // Skip `
  let depth = 0; // Brace depth inside ${...}
  let expressionStart = 0;

  while (index < source.length) {
    const ch = source[index];
    if (depth === 0) {
      if (ch === "`") return index + 1;
      if (ch === "\\") {
        index += 2;
      } else if (ch === "$" && source[index + 1] === "{") {
        depth++;
        index += 2;
        expressionStart = index;
      } else {
        index++;
      }
    } else if (ch === "}") {
      depth--;
      if (depth === 0) expressions?.push(source.slice(expressionStart, index));
      index++;
    } else if (ch === "{") {
      depth++;
      index++;
    } else if (ch === "#" || (ch === "/" && source[index + 1] === "#")) {
      index = commentEnd(source, index);
      if (index === -1) return -1;
    } else if (ch === '"' || ch === "'") {
      // String or character literal
      index++;
      while (index < source.length && source[index] !== ch) {
        index += source[index] === "\\" ? 2 : 1;
      }
      index++;
    } else if (ch === "`") {
      // Nested interpolated string `...`
      index = interpolatedStringEnd(source, index);
      if (index === -1) return -1;
    } else {
      index += ch === "\\" ? 2 : 1;
    }
  }
  return -1;
}
