# Constructors and Destructors

While BPL is not a fully object-oriented language like C++, it supports patterns for object lifecycle management.

## Constructors

Constructors are typically static methods that return a new instance of a struct.

```bpl
struct String {
    data: *char,
    len: int,

    frame new(s: *char) ret String {
        local str: String;
        str.data = s; # Simplified
        str.len = 0;  # Simplified
        return str;
    }
}
```

## Implicit Constructors

BPL supports implicit constructor calls for local variables. If a struct defines a method named `new` that takes a pointer to the instance (`this`) as its first argument, the compiler will automatically call this method when a variable of that struct type is declared without an explicit initializer.

### Concrete Structs

For regular structs, simply define a `new` method.

```bpl
import printf from "std/c.bpl";
struct Point {
    x: int,
    y: int,

    frame new(this: *Point) {
        this.x = 0;
        this.y = 0;
        printf("Point initialized\n");
    }
}

frame main() {
    local _p: Point; # Implicitly calls p.new()
}
```

### Generic Structs

Implicit constructors also work with generic structs. This example initializes
container bookkeeping without constructing an arbitrary value of `T`:

```bpl
import printf from "std/c.bpl";

struct Buffer<T> {
    data: *T,
    length: int,
    frame new(this: *Buffer<T>) {
        this.data = nullptr;
        this.length = 0;
    }
}

frame main() ret int {
    local buffer: Buffer<int>;
    printf("Length: %d\n", buffer.length);
    return 0;
}
```

## Destructors

Destructors are methods that clean up resources. By default, a `destroy(this: *T)` method is just an ordinary method and must be called manually. If it is marked with `@[auto_destroy]`, BPL automatically calls it for value locals when their scope exits, including early returns. Returned locals are treated as moved and are not destroyed before the caller receives them.

Ownership is followed into the value. A local destroys the marked types it holds
in fixed-size array elements and in struct fields, at any depth, even when the
local's own type declares no destructor:

```bpl
local items: Resource[2];   # both elements destroyed at scope exit
local holder: Holder;       # holder.inner destroyed if Resource is marked
```

The order is the reverse of construction: a value's own destructor runs first,
then the elements and fields it owns, each in reverse declaration order. Moving
a local moves everything it owns, so returning or throwing it destroys none of
its elements or fields in that frame. A local that a destructor will read is
zeroed at its declaration, so an unassigned one is destroyed as a zeroed value
rather than as whatever the stack held.

Generic type arguments are followed too: `Box<Resource>` destroys the
`Resource` it holds, and a local declared as a generic function's type
parameter is destroyed when that instance's argument owns a destructor.

Tuple elements are followed like struct fields, and a local bound by tuple
destructuring is an ordinary local that destroys what it holds.

A built-in dereference reads existing pointee storage even when its pointer
comes from a call, conditional, cast or address expression. The no-copy rule
applies to that read just as it does to reading a local binding. An overloaded
`*` or index getter is a method call rather than built-in pointee access, and
its returned value follows the same transfer rules as other fresh call results.
If a getter returns a pointer instead, dereferencing it still reads existing
pointee storage. Fresh owning values can initialize a new binding or be passed to a value parameter. Owning
replacement assignments are unsupported because they do not release the previous
value; use declaration initializers instead. This restriction also applies when
the new value comes from an ordinary call, conditional, match or aggregate.

A value with an `@[auto_destroy]` destructor cannot be copied
(`BPL_OWNING_VALUE_COPIED`). Copying is what reading one out of existing
storage does, so these are all rejected:

```bpl
local copy: Resource = original;          # into a new variable
existing = original;                      # on the right of an assignment
use(original);                            # into an argument
local held: Holder = Holder { inner: r }; # into a struct field
local pair: (Resource, int) = (r, 1);     # into a tuple element
local (part: Resource) = ownedTuple;      # out of a destructured value
```

Handing ownership over is allowed, because it leaves one owner rather than two:
producing a value fresh from a call or a literal, returning a local or a
parameter, and throwing one. So `local r: Resource = make();`, `use(make())`,
and `return r;` are all valid, and passing a pointer copies nothing.

Generic code is checked for each set of type arguments it is built with, because
only then is it known whether a `T` owns anything. `local copy: T = value;` is
fine in `twice<int>` and an error in `twice<Resource>`. `bpl check` does not
build generic code, so `bpl build` and `bpl run` report such a copy.

Converting a child struct to its parent by value keeps only the parent part. If
the part cut off owns a destructor, nothing would run it, so the conversion is
an error; use a pointer to the parent.

A value-producing `match` checks each arm's owning value. Fresh results can
transfer, and an explicit arm-block return can transfer an arm-local value.
Fields and outer locals whose scopes remain live cannot be copied into the
match result.

Conditional branch values follow the same no-copy rule: choose a fresh value
or a borrowed pointer rather than copying existing owning storage through the
conditional result. Casting existing owning storage to an owning value is also
rejected with either `cast<Owner>(value)` or `value as Owner`; conversions of
fresh values and borrowed pointers follow their normal rules.

A by-value parameter is therefore always a transfer, and the callee destroys it
when it returns, including when it leaves through a `throw`. Returning the
parameter hands it on instead. A pointer receiver (`this: *T`) borrows the
value it was called on. A value receiver (`this: T`) follows the same
owning-copy and cleanup rules as other value parameters: `make().consume()`
hands the new value over, while `existing.consume()` would copy it and is an
error, as is binding `existing.consume` as a `Lambda`.

One consequence is worth knowing: a tuple holding owning values cannot be
destructured, because that would copy the elements out. Read the elements in
place, as in `pair.0.id`.

A `catch` binding owns the value it caught and destroys it when the handler
exits, including when the handler itself throws. A `catch` without a binding
destroys the value before its body runs. Throwing a local hands it over, so a
`try` can only throw locals declared inside it: one declared outside is still in
use after the handler.

A new value that nothing takes over is a temporary. It is destroyed at the end
of the statement that made it, in reverse order with the other temporaries of
that statement:

```bpl
makeResource();                       # destroyed right away
printf("%d\n", makeResource().id);    # destroyed after printf returns
if (makeResource().ready()) { }       # destroyed before the branch runs
use(makeResource(), mayThrow());      # destroyed if mayThrow() throws
```

When a declaration or an assignment keeps a view of a temporary, such as
`local items: Resource[] = [makeResource(), makeResource()];` or
`local shape: Shape = makeSquare();`, the temporaries of that statement live
until the end of the block instead. Binding a method of a temporary does not
extend its life: `local f: Lambda<int>() = makeResource().get;` leaves `f` with
a destroyed receiver.

A global is never destroyed, since program exit does not run cleanup.

Only fixed array dimensions are walked. Values reached through a pointer or a
slice are not owned by the local, so they are not destroyed; free those
explicitly or with `defer`.

An enum payload cannot hold a type with `@[auto_destroy]`
(`BPL_AUTO_DESTROY_ENUM_PAYLOAD`), whether it names that type directly, reaches
it through an alias or a generic wrapper such as `Box<Box<Resource>>`, or
receives it as a type argument, as in `Slot<Resource>`. A generic payload is
checked at each instantiation, because the declaration alone cannot show what a
type parameter stands for, and instantiations are told apart by their full
types: `Slot<*Resource>` and `Slot<Box<int>>` are accepted while
`Slot<Resource>` and `Slot<Box<Resource>>` are not.

A payload that only borrows is allowed: a pointer owns nothing, and neither
does a slice, so `Has(*Resource)` and `Has(Resource[])` are both valid. A fixed
array is storage of its own, so `Has(Resource[2])` is rejected. Which payload is present is only known at
run time, so cleanup would have to choose a destructor from the tag, which is
not implemented. Rather than skip it silently and leak, the enum declaration is
rejected. Hold a pointer in the payload and free it explicitly, or drop the
attribute and call `destroy` yourself.

A `throw` also destroys the live locals of every frame it leaves, up to the
`try` that handles it, before the handler runs. Destructors and `defer` blocks
run in one last-in, first-out order, so a `defer` block still sees the locals
declared before it. A local moved into the thrown value is not destroyed. Each
owning local registers a stack-allocated node with the same runtime list that
`defer` uses, so this costs a few stores per declaration and no allocation.
Cleanup may throw and catch exceptions of its own without disturbing the one on
its way. One that leaves the cleanup replaces it, and the value of the replaced
exception is not destroyed. An exception that nobody catches runs the cleanup of all frames before
it is reported.

A struct inherits its parent's destructor, and destroying a value runs the
destructors of its whole parent chain, the child's first. A `destroy` that
overrides an inherited destructor takes part in this with or without the
attribute.

```bpl
extern free(ptr: *void);

struct String {
    data: *char,
    len: int,

    @[auto_destroy]
    frame destroy(this: *String) ret void {
        free(cast<*void>(this.data));
    }
}
```
