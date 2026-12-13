/**
 * Spreads the declarations of a generated program over several modules.
 *
 * A declaration goes into a module at or after those of the declarations it
 * names, and together with those that name it back, so imports never form a
 * cycle, and `main` stays in the last file.
 * Every module reaches the others' declarations through a random import form
 * (named, aliased, namespace, whole-module or re-exported), and modules may
 * declare different things under one name: nothing may be identified by its
 * name alone.
 */
import { composeFuzzModules } from "./moduleProgramGenerator";

interface Declaration {
  readonly original: string;
  readonly text: string;
  readonly dependencies: readonly string[];
  module: number;
  /** The name it is declared and exported under. */
  name: string;
}

const DECLARED_NAME =
  /^(?:@\[[^\]]*\]\s*)?(?:spec|struct|frame|enum|type|global(?: const)?) (\w+)/;

export function splitIntoModules(
  /** `main` included; every name is unique and used for nothing else. */
  texts: readonly string[],
  expectations: string,
  rng: () => number,
  mainHeader: readonly string[],
): string {
  const int = (min: number, max: number) =>
    min + Math.floor(rng() * (max - min + 1));
  const chance = (probability: number) => rng() < probability;

  const names = texts.map((text) => DECLARED_NAME.exec(text)![1]!);
  const known = new Set(names);
  const declarations = new Map<string, Declaration>(
    texts.map((text, index) => [
      names[index]!,
      {
        original: names[index]!,
        text,
        dependencies: [...new Set(text.match(/\b\w+\b/g))].filter(
          (word) => known.has(word) && word !== names[index],
        ),
        module: -1,
        name: names[index]!,
      },
    ]),
  );

  const reachable = new Map(
    names.map((name) => {
      const found = new Set<string>();
      const visit = (from: string) => {
        for (const next of declarations.get(from)!.dependencies)
          if (!found.has(next)) {
            found.add(next);
            visit(next);
          }
      };
      visit(name);
      return [name, found];
    }),
  );
  const last = int(1, 4);
  const place = (declaration: Declaration): number => {
    if (declaration.module < 0) {
      const { original } = declaration;
      const needed = [...reachable.get(original)!];
      const together = needed.filter((name) =>
        reachable.get(name)!.has(original),
      );
      const earliest = Math.max(
        0,
        ...needed
          .filter((name) => !together.includes(name))
          .map((name) => place(declarations.get(name)!)),
      );
      declaration.module =
        original === "main"
          ? last
          : chance(0.5)
            ? earliest
            : int(earliest, last);
      for (const name of together)
        declarations.get(name)!.module = declaration.module;
    }
    return declaration.module;
  };
  const modules = Array.from({ length: last + 1 }, () => [] as Declaration[]);
  for (const declaration of declarations.values())
    modules[place(declaration)]!.push(declaration);

  // One naming scheme per module: `S0` of two modules are different specs.
  if (chance(0.6))
    for (const members of modules) {
      const counts = new Map<string, number>();
      for (const declaration of members) {
        const [, prefix, number] = /^(\D+)(\d*)$/.exec(declaration.original)!;
        if (!number) continue;
        const count = counts.get(prefix!) ?? 0;
        counts.set(prefix!, count + 1);
        declaration.name = `${prefix}${count}`;
      }
    }

  /** What each module exports: exported name to original name. */
  const exported = modules.map(
    (members) =>
      new Map(
        members
          .filter(({ original }) => original !== "main")
          .map(({ name, original }) => [name, original]),
      ),
  );
  const fileName = (index: number) =>
    index === last ? "main.bpl" : `part${index}.bpl`;

  const files = modules.map((members, index): [string, string] => {
    const own = new Set(members.map(({ name }) => name));
    const spelling = new Map(
      members.map(({ original, name }) => [original, name]),
    );
    const imports: string[] = [];
    const exports = members
      .filter(({ original }) => original !== "main")
      .map(({ name, original }) =>
        /^[A-Z]/.test(original) ? `export [${name}];` : `export ${name};`,
      );
    const namespaces = new Set<number>();
    const whole = new Set<number>();
    // A whole-module import binds every export of that module here.
    for (let source = 0; source < index; source++) {
      const entries = [...exported[source]!];
      if (
        entries.length > 0 &&
        chance(0.15) &&
        entries.every(([name]) => !own.has(name))
      ) {
        whole.add(source);
        imports.push(`import "./${fileName(source)}";`);
        for (const [name, original] of entries) {
          own.add(name);
          if (!spelling.has(original)) spelling.set(original, name);
        }
      }
    }
    const needed = new Set(members.flatMap(({ dependencies }) => dependencies));
    for (const original of needed) {
      if (spelling.has(original)) continue;
      const providers = exported.flatMap((entries, source) =>
        source < index
          ? [...entries]
              .filter(([, exportedAs]) => exportedAs === original)
              .map(([name]) => ({ source, name }))
          : [],
      );
      const { source, name } = providers[int(0, providers.length - 1)]!;
      const path = `"./${fileName(source)}"`;
      if (chance(0.35)) {
        if (!namespaces.has(source)) {
          namespaces.add(source);
          imports.push(`import * as part${source} from ${path};`);
        }
        spelling.set(original, `part${source}.${name}`);
        continue;
      }
      if (own.has(name) || chance(0.25)) {
        const alias = `${/^[A-Z]/.test(name) ? "Other" : "other"}${original}`;
        imports.push(`import ${name} as ${alias} from ${path};`);
        spelling.set(original, alias);
        continue;
      }
      own.add(name);
      spelling.set(original, name);
      const isType = /^[A-Z]/.test(name);
      imports.push(`import ${isType ? `[${name}]` : name} from ${path};`);
      if (index < last && chance(0.4)) {
        exported[index]!.set(name, original);
        exports.push(`export ${isType ? `[${name}]` : name};`);
      }
    }
    const body = members.map(({ text }) =>
      text.replace(/\b\w+\b/g, (word) => spelling.get(word) ?? word),
    );
    return [
      fileName(index),
      [
        ...(index === last
          ? mainHeader
          : [
              ...(members.some(({ text }) => /\bprintf\(/.test(text))
                ? ["extern printf(fmt: string, ...);"]
                : []),
              // Library imports go to the modules that use what they bring.
              ...mainHeader.filter((line) => {
                const imported = /^import \[(\w+)\] from "std\//.exec(line);
                return (
                  imported &&
                  members.some(({ text }) =>
                    new RegExp(`\\b${imported[1]}\\b`).test(text),
                  )
                );
              }),
            ]),
        ...imports,
        ...body,
        ...exports,
      ].join("\n"),
    ];
  });
  return composeFuzzModules(
    [files[last]!, ...files.slice(0, last)],
    expectations,
  );
}
