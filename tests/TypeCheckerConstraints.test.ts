import { describe, expect, it } from "bun:test";
import { lexWithGrammar } from "../compiler/frontend/GrammarLexer";
import { Parser } from "../compiler/frontend/Parser";
import { TypeChecker } from "../compiler/middleend/TypeChecker";

function check(source: string) {
  const tokens = lexWithGrammar(source, "test.bpl");
  const parser = new Parser(source, "test.bpl", tokens);
  const program = parser.parse();
  const typeChecker = new TypeChecker();
  typeChecker.checkProgram(program);
  return typeChecker.getErrors();
}

describe("TypeChecker - Generic Constraints", () => {
  it("should accept generic function call satisfying constraint", () => {
    const source = `
      struct Box<T> { val: T, }
      frame make_box<T>(val: T) ret Box<T> {
          local b: Box<T>;
          b.val = val;
          return b;
      }
      frame process<T: Box<int>>(_val: T) {}
      
      frame main() {
        local b: Box<int> = make_box<int>(10);
        process<Box<int>>(b);
      }
    `;
    const errors = check(source);
    expect(errors).toHaveLength(0);
  });

  it("should reject generic function call violating constraint", () => {
    const source = `
      struct Box<T> { val: T, }
      frame make_box<T>(val: T) ret Box<T> {
          local b: Box<T>;
          b.val = val;
          return b;
      }
      frame process<T: Box<int>>(_val: T) {}
      
      frame main() {
        local b: Box<string> = make_box<string>("hello");
        process<Box<string>>(b);
      }
    `;
    const errors = check(source);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]!.message).toContain("does not satisfy constraint");
  });

  it("should reject generic function call with primitive type violating constraint", () => {
    const source = `
      frame process<T: int>(_val: T) {}
      
      frame main() {
        process<string>("hello");
      }
    `;
    const errors = check(source);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]!.message).toContain("does not satisfy constraint");
  });

  it("should accept generic function call with primitive type satisfying constraint", () => {
    const source = `
      frame process<T: int>(_val: T) {}
      
      frame main() {
        process<int>(10);
      }
    `;
    const errors = check(source);
    expect(errors).toHaveLength(0);
  });

  it("should accept generic function call with subclass satisfying constraint", () => {
    const source = `
      struct Parent { x: int, }
      struct Child : Parent { y: int, }
      
      frame process<T: Parent>(_val: T) {}
      
      frame main() {
        local c: Child = Child{ x: 1, y: 2, };
        process<Child>(c);
      }
    `;
    const errors = check(source);
    expect(errors).toHaveLength(0);
  });

  it("should validate constraints on struct instantiation", () => {
    const source = `
      struct ConstrainedBox<T: int> { val: T, }
      
      frame main() {
        local b: ConstrainedBox<string>;
      }
    `;
    const errors = check(source);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]!.message).toContain("does not satisfy constraint");
  });

  it("should validate constraints on type alias instantiation", () => {
    const source = `
      struct Box<T> { val: T, }
      type IntBox<T: int> = Box<T>;
      
      frame main() {
        local b: IntBox<string>;
      }
    `;
    const errors = check(source);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]!.message).toContain("does not satisfy constraint");
  });

  it("should handle multiple generic parameters with constraints", () => {
    const source = `
      frame func<T: int, U: string>(_a: T, _b: U) {}
      
      frame main() {
        func<int, int>(10, 20);
      }
    `;
    const errors = check(source);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]!.message).toContain("does not satisfy constraint");
  });

  it("should handle nested generic constraints", () => {
    const source = `
      struct Container<T> { val: T, }
      frame process<U: Container<int>>(_val: U) {}
      
      frame main() {
        local c: Container<string>;
        process<Container<string>>(c);
      }
    `;
    const errors = check(source);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]!.message).toContain("does not satisfy constraint");
  });

  it("should allow valid nested generic constraints", () => {
    const source = `
      struct Container<T> { val: T, }
      frame process<U: Container<int>>(_val: U) {}
      
      frame main() {
        local c: Container<int>;
        process<Container<int>>(c);
      }
    `;
    const errors = check(source);
    expect(errors).toHaveLength(0);
  });

  it("should reject generic method in generic struct with same generic parameter name", () => {
    const source = `
      struct X<T> {
        frame y<T>() {}
      }
      
      frame main() {}
    `;
    const errors = check(source);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]!.message).toContain("Shadowing of generic parameter");
  });

  const named = `
    spec Named { frame name(this: *Self) ret string; }
    struct Plain { k: int }
    struct Dog : Named {
      k: int,
      frame name(this: *Dog) ret string { return "dog"; }
    }
  `;

  it("checks constraints on every way to instantiate a function (BUG-878)", () => {
    const declarations = `${named}
      frame free<T: Named>(x: *T) ret string { return x.name(); }
      struct Holder {
        k: int,
        frame method<T: Named>(this: *Holder, x: *T) ret string { return x.name(); }
        frame fixed<T: Named>(x: *T) ret string { return x.name(); }
      }
    `;
    const uses = (type: string) => [
      `local f: Func<string>(*${type}) = free<${type}>; f(&x);`,
      `local h: Holder = Holder { k: 1 }; h.method<${type}>(&x);`,
      `Holder.fixed<${type}>(&x);`,
    ];
    const program = (type: string, use: string) =>
      `${declarations} frame main() { local x: ${type} = ${type} { k: 1 }; ${use} }`;
    for (const use of uses("Plain"))
      expect(check(program("Plain", use)).map((e) => e.message)).toEqual([
        "Type argument 'Plain' does not satisfy constraint 'Named'",
      ]);
    for (const use of uses("Dog"))
      expect(check(program("Dog", use))).toHaveLength(0);
  });

  it("reports unknown constraints on every generic declaration (BUG-878)", () => {
    for (const declaration of [
      "struct Box<T: Nope> { v: T }",
      "enum Opt<T: Nope> { A(T) }",
      "spec Get<T: Nope> { frame get(this: *Self) ret T; }",
      "type Pair<T: Nope> = T[2];",
      "frame f<T: Nope>(_x: T) {}",
    ])
      expect(check(declaration).map((e) => e.message)).toEqual([
        "Unknown constraint 'Nope' on generic parameter 'T'",
      ]);
  });

  it("accepts constrained types in generic and early signatures (BUG-879)", () => {
    const wrap = "enum Wrap<T: Named> { Of(*T), Empty }";
    expect(
      check(`
        frame early(_w: Wrap<Dog>) {}
        frame make<T: Named>(x: *T) ret Wrap<T> { return Wrap<T>.Of(x); }
        struct Holder {
          k: int,
          frame get<U: Named>(this: *Holder, _w: Wrap<U>) ret int { return this.k; }
          frame make<U: Named>(x: *U) ret Wrap<U> { return Wrap<U>.Of(x); }
        }
        ${named} ${wrap}
        frame main() {
          local d: Dog = Dog { k: 1 };
          local h: Holder = Holder { k: 1 };
          early(make<Dog>(&d));
          h.get<Dog>(Holder.make<Dog>(&d));
        }
      `),
    ).toHaveLength(0);
    for (const signature of [
      "frame f(_w: Wrap<Plain>) {}",
      "frame f<T>(_w: Wrap<T>) {}",
      "struct H { k: int, frame f<U>(_w: Wrap<U>) {} }",
    ])
      expect(check(`${signature} ${named} ${wrap}`)[0]?.message).toContain(
        "does not satisfy constraint 'Named'",
      );
  });

  it("picks the generic overload for a value with type arguments (BUG-877)", () => {
    const declarations = `
      frame kind(_x: int) ret int { return 1; }
      frame kind<T>(_x: T) ret int { return 2; }
      frame kind<T>(_x: T, _y: T) ret int { return 3; }
    `;
    expect(
      check(`${declarations}
        frame main() {
          local one: Func<int>(long) = kind<long>;
          local two: Func<int>(long, long) = kind<long>;
          local plain: Func<int>(int) = kind;
          one(1); two(1, 2); plain(1);
        }`),
    ).toHaveLength(0);
  });

  it("matches generic specs by their type arguments through parents (BUG-880)", () => {
    const declarations = `
      spec Getter<T> { frame val(this: *Self) ret T; }
      spec Both : Getter<long> { frame both(this: *Self) ret int; }
      struct Base { id: int }
      struct Ints : Base, Getter<int> { k: int, frame val(this: *Ints) ret int { return this.k; } }
      struct Longs : Both {
        k: long,
        frame val(this: *Longs) ret long { return this.k; }
        frame both(this: *Longs) ret int { return 1; }
      }
      frame readLong<T: Getter<long>>(x: *T) ret long { return x.val(); }
      frame readInt<T: Getter<int>>(x: *T) ret int { return x.val(); }
    `;
    for (const [accepted, rejected] of [
      [
        "frame f(x: *Longs) ret long { return readLong<Longs>(x); }",
        "frame f(x: *Ints) ret long { return readLong<Ints>(x); }",
      ],
      [
        "frame f(x: *Ints) ret int { return readInt<Ints>(x); }",
        "frame f(x: *Longs) ret int { return readInt<Longs>(x); }",
      ],
      [
        "frame f<Q: Both>(x: *Q) ret long { return readLong<Q>(x); }",
        "frame f<Q: Both>(x: *Q) ret int { return readInt<Q>(x); }",
      ],
      [
        "frame f(x: *Both) { local g: *Getter<long> = x; g.val(); }",
        "frame f(x: *Both) { local g: *Getter<int> = x; g.val(); }",
      ],
      [
        "frame f(x: *Ints) { local g: *Getter<int> = x; g.val(); }",
        "frame f(x: *Ints) { local g: *Getter<long> = x; g.val(); }",
      ],
    ]) {
      expect(check(declarations + accepted)).toHaveLength(0);
      expect(check(declarations + rejected)).toHaveLength(1);
    }
  });

  it("binds the receiver's type arguments in a method's constraint", () => {
    const declarations = `
      spec Source<T> { frame next(this: *Self) ret T; }
      struct Number : Source<long> { v: long, frame next(this: *Number) ret long { return this.v; } }
      struct Pair<A, B> {
        a: A, b: B,
        frame fill<C: Source<A>>(this: *Pair<A, B>, source: *C) { this.a = source.next(); }
      }
    `;
    for (const call of ["fill<Number>(n)", "fill(n)"]) {
      expect(
        check(
          `${declarations} frame f(p: *Pair<long, int>, n: *Number) { p.${call}; }`,
        ),
      ).toHaveLength(0);
      // The other receiver argument, and a caller's parameter of that name.
      expect(
        check(
          `${declarations} frame f(p: *Pair<int, long>, n: *Number) { p.${call}; }`,
        ),
      ).toHaveLength(1);
      expect(
        check(
          `${declarations} frame f<A>(p: *Pair<A, long>, n: *Number) { p.${call}; }`,
        ),
      ).toHaveLength(1);
    }
  });

  it("keeps a caller's type parameters apart from the method's", () => {
    const declarations = `
      struct Pair<A, B> {
        a: A, b: B,
        frame mix<C>(this: *Pair<A, B>, a: A, b: B, c: C) ret C { this.a = a; this.b = b; return c; }
      }
    `;
    const swap = (call: string) =>
      check(
        `${declarations} frame f<A, B, C>(p: *Pair<B, C>, a: A, b: B, c: C) ret A { return p.${call}; }`,
      );
    expect(swap("mix<A>(b, c, a)")).toHaveLength(0);
    expect(swap("mix(b, c, a)")).toHaveLength(0);
    expect(swap("mix<A>(a, b, c)")).toHaveLength(1);
  });
});
