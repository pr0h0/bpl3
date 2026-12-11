import { expect, test } from "bun:test";
import { CodeGenerator } from "../compiler/backend/CodeGenerator";
import { Parser } from "../compiler/frontend/Parser";
import type { CompilerError } from "../compiler/common/CompilerError";
import { TypeChecker } from "../compiler/middleend/TypeChecker";

const declarations = `struct Owner{value:int,@[auto_destroy]frame destroy(this:*Owner){this.value=0;}}
struct Source<T>{value:T,frame __get__(this:*Source<T>,index:int)ret T{index;return this.value;}}
struct Maker<T>{value:T,frame __mul__(this:*Maker<T>)ret T{return this.value;}}
struct MethodMaker{frame __mul__<T>(this:*MethodMaker)ret Owner{this;return Owner{value:7};}}
struct GenericFresh<T>{value:T,frame __get__(this:*GenericFresh<T>,index:int)ret Owner{this;index;return Owner{value:7};}}
struct Borrowed<T>{value:*T,frame __get__(this:*Borrowed<T>,index:int)ret *T{index;return this.value;}}
type Alias=Source<Owner>;`;
/** Errors of checking, or else of building, one generic receiver use. */
function errors(body: string) {
  const checker = new TypeChecker({ collectAllErrors: true });
  const program = new Parser(
    `${declarations}frame main(){${body}}`,
    "generic-overload-ownership.bpl",
  ).parse();
  checker.checkProgram(program);
  expect(checker.getErrors()).toEqual([]);
  try {
    new CodeGenerator().generate(program);
    return [];
  } catch (error) {
    return [error as CompilerError];
  }
}
// The body of a generic operator copies a `T`. That is found when the body is
// built for a type argument that owns something.
for (const [name, body] of [
  [
    "getter field return",
    "local source:Source<Owner>=Source<Owner>{value:Owner{value:7}};local copy:Owner=source[0];copy.value;",
  ],
  [
    "star field return",
    "local source:Maker<Owner>=Maker<Owner>{value:Owner{value:7}};local copy:Owner=*source;copy.value;",
  ],
  [
    "aliased getter owner",
    "local source:Alias=Source<Owner>{value:Owner{value:7}};local copy:Owner=source[0];copy.value;",
  ],
] as const) {
  // spec: R-DTOR-3
  test(`generic overloads may not copy an owning value: ${name}`, () => {
    expect(errors(body).map((error) => error.code)).toEqual([
      "BPL_OWNING_VALUE_COPIED",
    ]);
  });
}
for (const [name, body] of [
  [
    "method-level generic operator",
    "local maker:MethodMaker=MethodMaker{};local value:Owner=*maker;value.value;",
  ],
  [
    "fresh result of a generic receiver",
    "local source:GenericFresh<int>=GenericFresh<int>{value:1};local copy:Owner=source[0];copy.value;",
  ],
  [
    "nonowning generic result",
    "local source:Source<int>=Source<int>{value:7};local value:int=source[0];value;",
  ],
  [
    "generic borrowed pointer result",
    "local owner:Owner=Owner{value:7};local source:Borrowed<Owner>=Borrowed<Owner>{value:&owner};local value:*Owner=source[0];value.value;",
  ],
] as const) {
  test(`generic overload restrictions retain ${name}`, () => {
    expect(errors(body)).toEqual([]);
  });
}
