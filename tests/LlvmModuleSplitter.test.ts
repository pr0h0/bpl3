import { describe, expect, test } from "bun:test";
import { splitLlvmModule } from "../compiler/backend/LlvmModuleSplitter";

const PROGRAM = `target triple = "x86_64-unknown-linux-gnu"
source_filename = "main.bpl"
@.str.0 = private unnamed_addr constant [12 x i8] c"say @.str.1\\00", align 1
@.str.1 = private unnamed_addr constant [3 x i8] c"b;\\00", align 1

%struct.Unused = type { i8* }
%struct.Pair = type { i32, %struct.Inner }
%struct.Inner = type { i32 }
declare i32 @printf(i8*, ...)
declare i32 @unused()
@top = external thread_local global i8*
@COUNT = global { i32, [2 x i8*] } {
  i32 3, [2 x i8*] zeroinitializer
}, !dbg !4
@hook = internal global void (i8*)* null
@table = linkonce_odr constant [1 x i8*] [i8* bitcast (i32 (%struct.Pair*, i32)* @left to i8*)]

define dso_local i32 @left(%struct.Pair* %pair, i32 %n) #0 align 64 !dbg !2 {
entry:
  %a = load i32, i32* getelementptr ({ i32, [2 x i8*] }, { i32, [2 x i8*] }* @COUNT, i32 0, i32 0)
  %b = call i32 (i8*, ...) @printf(i8* getelementptr ([12 x i8], [12 x i8]* @.str.0, i32 0, i32 0)) ; "left
  ret i32 %a
}

define { i8*, i32 } @right(i8* %x) #1 !dbg !3 {
entry:
  %c = call i32 (i8*, ...) @printf(i8* getelementptr ([3 x i8], [3 x i8]* @.str.1, i32 0, i32 0))
  %d = call i32 @left(%struct.Pair* null, i32 1)
  call void @thunk(i8* bitcast ([1 x i8*]* @table to i8*))
  call void @helper()
  ret { i8*, i32 } zeroinitializer
}

define internal void @thunk(i8* %ctx) noinline cold {
  ret void
}

define linkonce_odr void @helper() {
  ret void
}

@exported = alias i32 (%struct.Pair*, i32), i32 (%struct.Pair*, i32)* @left

attributes #0 = { nounwind }
attributes #1 = { cold }
!llvm.dbg.cu = !{!0}
!0 = distinct !DICompileUnit(language: DW_LANG_C99, file: !1, globals: !5)
!1 = !DIFile(filename: "a!2.bpl", directory: "/")
!2 = distinct !DISubprogram(name: "left", unit: !0)
!3 = distinct !DISubprogram(name: "right", unit: !0)
!4 = !DIGlobalVariableExpression(var: !1, expr: !DIExpression())
!5 = !{!4}
`;

function split(source = PROGRAM): Map<string, string> {
  const units = splitLlvmModule(source, {
    definitionFiles: new Map([
      ["left", "left.bpl"],
      ["right", "right.bpl"],
      ["helper", "left.bpl"],
    ]),
    files: ["types.bpl", "left.bpl", "right.bpl"],
    sharedKey: "shared",
  });
  return new Map(units.map(({ key, llvmIR }) => [key, llvmIR]));
}

describe("splitting a program into objects", () => {
  test("a file without definitions gets no unit", () => {
    expect([...split().keys()]).toEqual(["left.bpl", "right.bpl", "shared"]);
  });

  test("a function is defined once and declared where it is used", () => {
    const units = split();
    const definition = "define dso_local i32 @left(";
    expect(units.get("left.bpl")).toContain(definition);
    expect(units.get("right.bpl")).not.toContain(definition);
    expect(units.get("right.bpl")).toContain(
      "declare dso_local i32 @left(%struct.Pair* %pair, i32 %n) #0\n",
    );
    expect(units.get("shared")).not.toContain("@left(");
  });

  test("an alias is defined beside the function it names", () => {
    const units = split();
    expect(units.get("left.bpl")).toContain("@exported = alias ");
    expect(units.get("right.bpl")).not.toContain("@exported");
    expect(units.get("shared")).not.toContain("@exported");
  });

  test("variables and file-local definitions live in the shared unit", () => {
    const units = split();
    expect(units.get("shared")).toContain(
      "@COUNT = global { i32, [2 x i8*] } {\n",
    );
    expect(units.get("shared")).toContain(
      "@hook = hidden global void (i8*)* null\n",
    );
    expect(units.get("shared")).toContain("define hidden void @thunk(");
    expect(units.get("left.bpl")).toContain(
      "@COUNT = external global { i32, [2 x i8*] }\n",
    );
    expect(units.get("right.bpl")).toContain(
      "declare hidden void @thunk(i8* %ctx) noinline cold\n",
    );
  });

  test("mergeable definitions are copied with what they need", () => {
    const right = split().get("right.bpl")!;
    expect(right).toContain("define linkonce_odr void @helper()");
    expect(right).toContain("@table = linkonce_odr constant");
    expect(split().get("left.bpl")).not.toContain("@helper");
  });

  test("a unit holds only the types and declarations it uses, in order", () => {
    const left = split().get("left.bpl")!;
    expect(left).not.toContain("Unused");
    expect(left).not.toContain("@unused");
    expect(left).not.toContain("@top");
    expect(left.indexOf("%struct.Pair = ")).toBeLessThan(
      left.indexOf("%struct.Inner = "),
    );
  });

  test("local names are renumbered, but not inside strings", () => {
    const right = split().get("right.bpl")!;
    expect(right).toContain("@.str.0 = private unnamed_addr constant [3 x i8]");
    expect(right).toContain("[3 x i8]* @.str.0,");
    expect(split().get("left.bpl")).toContain('c"say @.str.1\\00"');
    expect(right).toContain('!DIFile(filename: "a!2.bpl"');
    expect(right).toContain("#1 !dbg !0 {");
  });

  test("only the unit with the variables lists them for debuggers", () => {
    const units = split();
    expect(units.get("shared")).toContain(", globals: !");
    expect(units.get("left.bpl")).not.toContain("globals:");
    expect(units.get("left.bpl")).not.toContain("DIGlobalVariableExpression");
  });

  test("a change in one file leaves the other units alone", () => {
    const changed = split(
      PROGRAM.replace(
        "@.str.1 = private",
        '@.str.7 = private unnamed_addr constant [2 x i8] c"n\\00", align 1\n@.str.1 = private',
      ).replace(
        "  ret i32 %a",
        "  %z = bitcast [2 x i8]* @.str.7 to i8*\n  ret i32 %a",
      ),
    );
    expect(changed.get("left.bpl")).not.toBe(split().get("left.bpl"));
    expect(changed.get("right.bpl")).toBe(split().get("right.bpl"));
    expect(changed.get("shared")).toBe(split().get("shared"));
  });

  test("unknown top-level IR is an error, not silently dropped", () => {
    expect(() => split(`${PROGRAM}module asm "nop"\n`)).toThrow(
      "Cannot split LLVM IR",
    );
  });
});
